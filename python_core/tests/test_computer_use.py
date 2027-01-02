"""Tests for Python Core Computer Use bridge, tool dispatch, scoped cancel, WS disconnect, and port policy."""
from __future__ import annotations

import ast
import base64
import http.server
import json
import os
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import pytest

from python_core.portfwd import policy as portfwd_policy
from python_core.shared.service import computer_use_bridge as cu_bridge


def _load_runtime_methods(method_names: List[str], *, extra_scope: Dict[str, Any]) -> Dict[str, Any]:
    """Extract specific RuntimeService methods cleanly without booting full Core."""
    rt_path = Path(__file__).resolve().parents[1] / "shared" / "service" / "runtime_service.py"
    source = rt_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    wanted = set(method_names)
    nodes = [
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef) and node.name in wanted
    ]
    assert {n.name for n in nodes} == wanted
    mod = ast.Module(body=nodes, type_ignores=[])
    scope: Dict[str, Any] = {
        "Any": Any,
        "Dict": Dict,
        "Optional": Optional,
        "Path": Path,
        "base64": base64,
        "os": os,
        "threading": threading,
        **extra_scope,
    }
    exec(compile(mod, str(rt_path), "exec"), scope)  # noqa: S102
    return {name: scope[name] for name in method_names}


def test_computer_use_bridge_roundtrip_and_auth():
    received: List[Dict[str, Any]] = []
    expected_token = "a" * 64

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_GET(self) -> None:
            if self.path == "/health":
                body = json.dumps({"ok": True, "supported": True, "platform": "darwin"}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(404)
            self.end_headers()

        def do_POST(self) -> None:
            if self.headers.get("X-Flops-Computer-Use-Token") != expected_token:
                self.send_response(403)
                self.end_headers()
                self.wfile.write(b'{"ok":false,"error":"forbidden"}')
                return
            if self.path == "/cancel":
                length = int(self.headers.get("Content-Length") or 0)
                payload = json.loads(self.rfile.read(length).decode("utf-8"))
                received.append({"cancel": payload})
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(
                    json.dumps({"ok": True, "result": {"ok": True, "matched": True, "released_inputs": ["mouse:left"]}}).encode()
                )
                return
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            received.append(payload)
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps({"ok": True, "result": {"ok": True, "echo": payload["command"]}}).encode()
            )

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    try:
        cu_bridge.update_computer_use_bridge(f"http://127.0.0.1:{port}", expected_token)
        assert cu_bridge.computer_use_bridge_available() is True
        assert cu_bridge.computer_use_bridge_health_ok(force=True) is True
        assert port in portfwd_policy.core_internal_ports(18300)

        res = cu_bridge.call_computer_use("screen_info", {}, task_id="task-1")
        assert res == {"ok": True, "echo": "screen_info"}
        assert received == [{"command": "screen_info", "args": {}, "task_id": "task-1"}]

        cancel_res = cu_bridge.cancel_computer_use("task-1", reason="cancel_tool")
        assert cancel_res["ok"] is True
        assert cancel_res["released_inputs"] == ["mouse:left"]
        assert received[-1] == {"cancel": {"task_id": "task-1", "reason": "cancel_tool"}}

        # Bad token fails cleanly with HTTP 403
        cu_bridge.update_computer_use_bridge(f"http://127.0.0.1:{port}", "wrong-token")
        bad = cu_bridge.call_computer_use("screen_info", {})
        assert bad["ok"] is False
        assert "403" in bad["error"]
    finally:
        cu_bridge.update_computer_use_bridge("", "")
        server.shutdown()
        server.server_close()


def test_run_local_computer_tool_screenshot_attaches_vision_and_coordinates():
    calls: List[Any] = []
    call_kwargs: List[Dict[str, Any]] = []
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")

    def fake_call(
        command: str,
        args: Dict[str, Any],
        timeout: float = 30.0,
        task_id: str = "",
        conversation_id: str = "",
        user_id: str = "",
        run_id: str = "",
        computer_use_visual_id: str = "",
    ) -> Dict[str, Any]:
        calls.append((command, args, timeout, task_id))
        call_kwargs.append({
            "conversation_id": conversation_id,
            "user_id": user_id,
            "run_id": run_id,
            "computer_use_visual_id": computer_use_visual_id,
        })
        if command == "screenshot":
            return {
                "ok": True,
                "base64": fake_png,
                "display_id": "1001",
                "origin_x": 0,
                "origin_y": 0,
                "logical_width": 1512,
                "logical_height": 982,
                "scale_factor": 2,
                "image_width": 1512,
                "image_height": 982,
                "coordinate_space": "display_logical",
                "frame_generation": "abcd1234:7",
                "display_topology_hash": "hash9999",
                "foreground_window": {"pid": 4242, "app_name": "Notes"},
            }
        return {"ok": True, "command": command, "args": args}

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}
            self._active_processes: Dict[str, Any] = {}
            self._codex_sessions = None
            self._claude_sessions = None

        def cancel_search(self, _tid: str) -> None:
            return None

        def _read_image_for_agent_vision(self, target_path: Path) -> Dict[str, Any]:
            assert target_path.exists()
            assert target_path.read_bytes().startswith(b"\x89PNG")
            return {
                "ok": True,
                "success": True,
                "kind": "image",
                "url": "https://cos.example/agent-vision/shot.png",
                "width": 756,
                "height": 491,
                "resized": True,
                "original_width": 1512,
                "original_height": 982,
            }

    svc = FakeService()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: True, "call_computer_use": fake_call},
    )
    runner = lambda name, args, task_id="", **kw: methods["_run_local_computer_tool"](svc, name, args, task_id=task_id, **kw)

    shot = runner("local_computer_screenshot", {"display_id": "1001"}, task_id="t-shot")
    assert shot["ok"] is True
    assert shot["kind"] == "image"
    assert shot["display_id"] == "1001"
    assert shot["logical_width"] == 1512
    assert shot["logical_height"] == 982
    assert shot["image_width"] == 756
    assert shot["image_height"] == 491
    assert shot["frame_generation"] == "abcd1234:7"
    assert shot["display_topology_hash"] == "hash9999"
    assert shot["foreground_window"] == {"pid": 4242, "app_name": "Notes"}
    assert shot["coord_scale_x"] == pytest.approx(2.0)
    assert shot["coord_scale_y"] == pytest.approx(2.0)
    assert "t-shot" not in svc._active_computer_use_task_ids
    assert "t-shot" not in svc._active_computer_use_task_owners

    click = runner(
        "local_computer_mouse_click",
        {
            "x": 100,
            "y": 200,
            "button": "right",
            "click_count": 2,
            "modifiers": ["primary"],
            "expected_frame_generation": "abcd1234:7",
            "expected_foreground_pid": 4242,
            "restore_cursor": True,
        },
        task_id="t-click",
    )
    assert click["ok"] is True
    assert calls[-1][0] == "mouse_click"
    assert calls[-1][1]["restore_cursor"] is True
    assert calls[-1][3] == "t-click"

    drag = runner(
        "local_computer_mouse_drag",
        {
            "from_x": 10,
            "from_y": 20,
            "to_x": 300,
            "to_y": 400,
            "duration_ms": 500,
            "restore_cursor": True,
            "expected_frame_generation": "abcd1234:7",
        },
        task_id="t-drag",
    )
    assert drag["ok"] is True
    assert calls[-1][0] == "mouse_drag"
    assert calls[-1][1]["restore_cursor"] is True

    # Pre-cancelled task must short-circuit without hitting bridge
    svc._cancelled_tool_task_ids.add("t-cancelled")
    cancelled_res = runner("local_computer_type", {"text": "never"}, task_id="t-cancelled")
    assert cancelled_res["ok"] is False
    assert cancelled_res["error_code"] == "cancelled"
    assert "t-cancelled" not in svc._cancelled_tool_task_ids

    scroll = runner("local_computer_mouse_scroll", {"x": 10, "y": 20, "delta_x": 0, "delta_y": 120})
    assert scroll["ok"] is True
    assert calls[-1][0] == "mouse_scroll"

    typed = runner("local_computer_type", {"text": "hello 世界"})
    assert typed["ok"] is True
    assert calls[-1][0] == "type"

    pressed = runner("local_computer_press_key", {"key": "enter", "modifiers": ["primary"]})
    assert pressed["ok"] is True
    assert calls[-1][0] == "press_key"

    # Trusted identity & 256-char run_id / 32-hex visual_id forwarding and post-run owner cleanup
    run_id_256 = "r" * 256
    vid_32 = "0123456789abcdef0123456789abcdef"
    fwd = runner(
        "local_computer_mouse_move",
        {"x": 12, "y": 34},
        task_id="t-fwd",
        conversation_id="conv-fwd",
        user_id="acct-fwd",
        run_id=run_id_256,
        computer_use_visual_id=vid_32,
    )
    assert fwd["ok"] is True
    assert call_kwargs[-1] == {
        "conversation_id": "conv-fwd",
        "user_id": "acct-fwd",
        "run_id": run_id_256,
        "computer_use_visual_id": vid_32,
    }
    assert "t-fwd" not in svc._active_computer_use_task_ids
    assert "t-fwd" not in svc._active_computer_use_task_owners

    # 257-char run_id is dropped without breaking tool execution
    fwd_over = runner(
        "local_computer_screen_info",
        {},
        task_id="t-over",
        conversation_id="conv-fwd",
        user_id="acct-fwd",
        run_id="r" * 257,
        computer_use_visual_id=vid_32,
    )
    assert fwd_over["ok"] is True
    assert call_kwargs[-1]["run_id"] == ""
    assert call_kwargs[-1]["computer_use_visual_id"] == vid_32
    assert "t-over" not in svc._active_computer_use_task_owners


def test_scoped_cancel_and_ws_disconnect_cancellation():
    cancel_calls: List[Any] = []
    cancel_owners: List[Any] = []
    cancel_ev = threading.Event()
    disconnect_ev = threading.Event()

    def fake_cancel(
        tid: str = "",
        reason: str = "cancelled",
        conversation_id: str = "",
        user_id: str = "",
    ) -> Dict[str, Any]:
        cancel_calls.append((tid, reason))
        cancel_owners.append((tid, reason, user_id, conversation_id))
        if reason == "cancel_tool":
            cancel_ev.set()
        if reason == "ws_disconnected":
            disconnect_ev.set()
        return {"ok": True}

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._active_processes: Dict[str, Any] = {}
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}
            self._codex_sessions = None
            self._claude_sessions = None
            self.executor_states: List[Any] = []

        def cancel_search(self, _tid: str) -> None:
            return None

        def _set_executor_state(self, registered: bool, last_error: Optional[str]) -> None:
            self.executor_states.append((registered, last_error))

    svc = FakeService()
    methods = _load_runtime_methods(
        ["cancel_executor_tool_task", "_on_executor_disconnected"],
        extra_scope={
            "computer_use_bridge_available": lambda: True,
            "cancel_computer_use": fake_cancel,
        },
    )

    # 1. Cancelling an unrelated tool (e.g. local_git_query) MUST NOT call cancel_computer_use!
    methods["cancel_executor_tool_task"](svc, "git-query-999")
    time.sleep(0.05)
    assert cancel_calls == []
    assert "git-query-999" in svc._cancelled_tool_task_ids

    # 2. Cancelling an active local_computer_* task MUST call cancel_computer_use with its task_id & owner metadata
    svc._active_computer_use_task_ids.add("cu-drag-1")
    svc._active_computer_use_task_owners["cu-drag-1"] = ("acct-cancel", "conv-cancel")
    methods["cancel_executor_tool_task"](svc, "cu-drag-1")
    assert cancel_ev.wait(timeout=2.0)
    assert ("cu-drag-1", "cancel_tool") in cancel_calls
    assert ("cu-drag-1", "cancel_tool", "acct-cancel", "conv-cancel") in cancel_owners

    # 3. WS disconnect MUST immediately trigger global cancel_computer_use("", "ws_disconnected")
    methods["_on_executor_disconnected"](svc, "socket dropped")
    assert disconnect_ev.wait(timeout=2.0)
    assert ("", "ws_disconnected") in cancel_calls
    assert ("", "ws_disconnected", "", "") in cancel_owners
    assert svc.executor_states[-1] == (False, "socket dropped")


def test_run_local_computer_tool_refuses_when_bridge_unavailable():
    class DummySvc:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

    svc = DummySvc()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: False, "call_computer_use": lambda *_a, **_kw: {"ok": True}},
    )
    res = methods["_run_local_computer_tool"](
        svc,
        "local_computer_screen_info",
        {},
        task_id="t-unavail",
        conversation_id="conv-u",
        user_id="acct-u",
    )
    assert res["ok"] is False
    assert res["error_code"] == "computer_use_bridge_unavailable"
    assert "t-unavail" not in svc._active_computer_use_task_ids
    assert "t-unavail" not in svc._active_computer_use_task_owners


def test_run_local_computer_window_independent_tools_and_explicit_shared_passthrough():
    calls: List[Any] = []
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\nwinshot").decode("ascii")

    def fake_call(
        command: str,
        args: Dict[str, Any],
        timeout: float = 30.0,
        task_id: str = "",
        conversation_id: str = "",
        user_id: str = "",
        run_id: str = "",
        computer_use_visual_id: str = "",
    ) -> Dict[str, Any]:
        calls.append((command, args, user_id, conversation_id))
        if command == "window_observe":
            return {
                "ok": True,
                "mode": "independent_window",
                "binding_id": args["binding_id"],
                "session_frame_generation": "s1:b1:2",
                "window": {"pid": 777, "window_id": 888, "app_name": "Notes", "title": "Scratch"},
                "screenshot": {
                    "ok": True,
                    "base64": fake_png,
                    "logical_width": 600,
                    "logical_height": 400,
                    "image_width": 1200,
                    "image_height": 800,
                    "scale_factor": 2,
                    "coordinate_space": "window_logical",
                },
                "ui_tree": {"ok": True, "direct_ui_capable": True, "nodes": [{"element_ref": "el_1", "role": "AXButton"}]},
            }
        return {"ok": True, "command": command, "args": args}

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

        def _read_image_for_agent_vision(self, target_path: Path) -> Dict[str, Any]:
            assert target_path.exists()
            assert target_path.read_bytes().startswith(b"\x89PNG")
            return {"ok": True, "attachment_url": "https://example.invalid/win.png", "width": 1200, "height": 800}

    svc = FakeService()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: True, "call_computer_use": fake_call},
    )
    run_tool = methods["_run_local_computer_tool"]

    assert run_tool(svc, "local_computer_list_windows", {"max_windows": 12}, task_id="t1", conversation_id="c1", user_id="u1")["ok"] is True
    assert run_tool(svc, "local_computer_bind_window", {"pid": 777, "window_id": 888}, task_id="t2", conversation_id="c1", user_id="u1")["ok"] is True

    obs = run_tool(svc, "local_computer_window_observe", {"binding_id": "b1"}, task_id="t3", conversation_id="c1", user_id="u1")
    assert obs["ok"] is True
    assert obs["mode"] == "independent_window"
    assert obs["attachment_url"] == "https://example.invalid/win.png"
    assert obs["session_frame_generation"] == "s1:b1:2"
    assert obs["ui_tree"]["direct_ui_capable"] is True
    assert "base64" not in obs

    act = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:2",
            "element_ref": "el_1",
            "action": "press",
        },
        task_id="t4",
        conversation_id="c1",
        user_id="u1",
    )
    assert act["ok"] is True

    # Independent window-local coordinate click & drag forward without element_ref
    coord_click = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:3",
            "action": "click",
            "x": 120,
            "y": 84,
        },
        task_id="t4b",
        conversation_id="c1",
        user_id="u1",
    )
    assert coord_click["ok"] is True
    assert calls[-1][0] == "window_action"
    assert calls[-1][1] == {
        "binding_id": "b1",
        "expected_session_frame_generation": "s1:b1:3",
        "action": "click",
        "x": 120,
        "y": 84,
    }
    assert "element_ref" not in calls[-1][1]

    coord_click_non_act = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:3",
            "action": "click",
            "x": 120,
            "y": 84,
            "click_delivery": "non_activating",
        },
        task_id="t4b2",
        conversation_id="c1",
        user_id="u1",
    )
    assert coord_click_non_act["ok"] is True
    assert calls[-1][1]["click_delivery"] == "non_activating"

    coord_drag = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:4",
            "action": "drag",
            "from_x": 30,
            "from_y": 40,
            "to_x": 220,
            "to_y": 140,
            "duration_ms": 350,
            "steps": 10,
        },
        task_id="t4c",
        conversation_id="c1",
        user_id="u1",
    )
    assert coord_drag["ok"] is True
    assert calls[-1][1]["from_x"] == 30
    assert calls[-1][1]["to_x"] == 220
    assert calls[-1][1]["duration_ms"] == 350
    assert calls[-1][1]["steps"] == 10

    # Independent bound-window keyboard type (with optional click x,y) and press_key forward without element_ref
    kbd_type = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:5",
            "action": "type",
            "x": 140,
            "y": 95,
            "text": "你好 world",
        },
        task_id="t4d",
        conversation_id="c1",
        user_id="u1",
    )
    assert kbd_type["ok"] is True
    assert calls[-1][0] == "window_action"
    assert calls[-1][1] == {
        "binding_id": "b1",
        "expected_session_frame_generation": "s1:b1:5",
        "action": "type",
        "x": 140,
        "y": 95,
        "text": "你好 world",
    }
    assert "element_ref" not in calls[-1][1]

    kbd_key = run_tool(
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b1",
            "expected_session_frame_generation": "s1:b1:6",
            "action": "press_key",
            "key": "a",
            "modifiers": ["primary"],
        },
        task_id="t4e",
        conversation_id="c1",
        user_id="u1",
    )
    assert kbd_key["ok"] is True
    assert calls[-1][1]["key"] == "a"
    assert calls[-1][1]["modifiers"] == ["primary"]
    assert "element_ref" not in calls[-1][1]

    assert run_tool(svc, "local_computer_unbind_window", {"binding_id": "b1"}, task_id="t5", conversation_id="c1", user_id="u1")["ok"] is True

    # Shared pointer tool WITHOUT control_mode MUST NOT inject default control_mode='shared_hardware'!
    run_tool(svc, "local_computer_mouse_click", {"x": 10, "y": 20}, task_id="t6", conversation_id="c1", user_id="u1")
    assert "control_mode" not in calls[-1][1]

    # Shared pointer tool WITH explicit control_mode='shared_hardware' forwards it cleanly
    run_tool(
        svc,
        "local_computer_mouse_click",
        {"x": 10, "y": 20, "control_mode": "shared_hardware", "shared_reason": "canvas draw"},
        task_id="t7",
        conversation_id="c1",
        user_id="u1",
    )
    assert calls[-1][1]["control_mode"] == "shared_hardware"
    assert calls[-1][1]["shared_reason"] == "canvas draw"


def test_computer_use_bridge_non_returning_timeout_and_active_cancel():
    """When Electron loopback /exec hangs without replying, bridge must bound timeout and immediately abort on cancel."""
    release_server = threading.Event()
    entered_exec = threading.Event()

    class HangingHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            _ = self.rfile.read(length)
            entered_exec.set()
            # Never respond until test teardown
            release_server.wait(timeout=15.0)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), HangingHandler)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        cu_bridge.update_computer_use_bridge(f"http://127.0.0.1:{port}", "t" * 32)

        # 1. Bounded socket timeout returns operation_timeout
        t0 = time.monotonic()
        res_to = cu_bridge.call_computer_use("window_observe", {"binding_id": "b1"}, timeout=0.6, task_id="hang-to-1")
        dt_to = time.monotonic() - t0
        assert res_to["ok"] is False
        assert res_to["error_code"] == "operation_timeout"
        assert dt_to < 2.5

        # 2. Active cancel unblocks hung /exec immediately (<0.5s even with 10s timeout) and leaks zero conns!
        entered_exec.clear()
        cancel_out: Dict[str, Any] = {}

        def _run_call() -> None:
            cancel_out["res"] = cu_bridge.call_computer_use(
                "window_observe",
                {"binding_id": "b1"},
                timeout=10.0,
                task_id="hang-cancel-2",
            )

        worker = threading.Thread(target=_run_call, daemon=True)
        t1 = time.monotonic()
        worker.start()
        assert entered_exec.wait(timeout=2.0)
        closed = cu_bridge.abort_active_computer_use_call("hang-cancel-2")
        assert closed == 1
        worker.join(timeout=2.0)
        dt_cancel = time.monotonic() - t1
        assert not worker.is_alive()
        assert cancel_out["res"]["ok"] is False
        assert cancel_out["res"]["cancelled"] is True
        assert cancel_out["res"]["error_code"] == "cancelled"
        assert dt_cancel < 1.5
        assert "hang-cancel-2" not in cu_bridge._active_exec_conns
    finally:
        release_server.set()
        cu_bridge.update_computer_use_bridge("", "")
        server.shutdown()
        server.server_close()


def test_window_observe_bounded_bridge_and_vision_upload_timeout_and_cancel():
    """Verify window_observe bounds both bridge timeout and vision upload timeout, supports cancel, and never leaks temp PNGs."""
    from python_core.shared.service.runtime_service import _UploadCancelled, _http_post_chunks_streaming

    # 1. _http_post_chunks_streaming against a TCP HTTP server that accepts POST body and NEVER replies
    release_upload = threading.Event()
    body_received = threading.Event()

    class HangingUploadHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            if length > 0:
                _ = self.rfile.read(length)
            body_received.set()
            release_upload.wait(timeout=15.0)

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), HangingUploadHandler)
    port = srv.server_address[1]
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    try:
        # 1a. Wall-clock timeout aborts blocked getresponse() cleanly (not 7200s!)
        t0 = time.monotonic()
        with pytest.raises((TimeoutError, OSError)):
            _http_post_chunks_streaming(
                f"http://127.0.0.1:{port}/api/file_to_url",
                [b"abc123"],
                6,
                {"Content-Type": "application/octet-stream"},
                0.5,
                None,
                should_stop=lambda: False,
            )
        assert (time.monotonic() - t0) < 2.0

        # 1b. should_stop becoming True mid-getresponse() immediately closes socket and raises _UploadCancelled
        body_received.clear()
        stop_flag = threading.Event()
        err_box: List[BaseException] = []

        def _do_upload() -> None:
            try:
                _http_post_chunks_streaming(
                    f"http://127.0.0.1:{port}/api/file_to_url",
                    [b"abc123"],
                    6,
                    {"Content-Type": "application/octet-stream"},
                    15.0,
                    None,
                    should_stop=stop_flag.is_set,
                )
            except BaseException as exc:  # noqa: BLE001
                err_box.append(exc)

        up_thread = threading.Thread(target=_do_upload, daemon=True)
        t1 = time.monotonic()
        up_thread.start()
        assert body_received.wait(timeout=2.0)
        stop_flag.set()
        up_thread.join(timeout=2.0)
        assert not up_thread.is_alive()
        assert len(err_box) == 1 and isinstance(err_box[0], _UploadCancelled)
        assert (time.monotonic() - t1) < 1.5
    finally:
        release_upload.set()
        srv.shutdown()
        srv.server_close()

    # 2. _run_local_computer_tool for local_computer_window_observe bounds bridge timeout from timeout_ms,
    #    passes task_id + bounded upload_timeout_seconds=15.0 to _read_image_for_agent_vision, and deletes temp PNG!
    seen_bridge_timeouts: List[float] = []
    seen_vision_kwargs: List[Dict[str, Any]] = []
    seen_tmp_paths: List[Path] = []
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\nwinshot").decode("ascii")

    def fake_call(command: str, args: Dict[str, Any], timeout: float = 30.0, **_kw: Any) -> Dict[str, Any]:
        seen_bridge_timeouts.append(timeout)
        return {
            "ok": True,
            "mode": "independent_window",
            "binding_id": args["binding_id"],
            "session_frame_generation": "s1:b1:9",
            "window": {"pid": 29481, "window_id": 8467, "app_name": "Device Hub"},
            "screenshot": {
                "ok": True,
                "base64": fake_png,
                "logical_width": 800,
                "logical_height": 600,
                "image_width": 1600,
                "image_height": 1200,
                "scale_factor": 2,
                "coordinate_space": "window_logical",
            },
        }

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

        def _read_image_for_agent_vision(
            self,
            target_path: Path,
            *,
            task_id: Optional[str] = None,
            upload_timeout_seconds: Optional[float] = None,
        ) -> Dict[str, Any]:
            seen_tmp_paths.append(target_path)
            seen_vision_kwargs.append({"task_id": task_id, "upload_timeout_seconds": upload_timeout_seconds})
            return {"ok": False, "error_code": "upload_timeout", "error": "Upload failed: upload timed out after 15.0s"}

    svc = FakeService()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: True, "call_computer_use": fake_call},
    )
    res = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_observe",
        {"binding_id": "cb998cb1d705c55b", "include_screenshot": True, "include_ui_tree": False, "timeout_ms": 2000},
        task_id="t-obs-timeout",
        conversation_id="c1",
        user_id="u1",
    )
    assert seen_bridge_timeouts == [6.0], f"Expected bridge timeout 6.0s for timeout_ms=2000, got {seen_bridge_timeouts}"
    assert seen_vision_kwargs == [{"task_id": "t-obs-timeout", "upload_timeout_seconds": 15.0}]
    assert res["ok"] is False
    assert res["error_code"] == "upload_timeout"
    assert len(seen_tmp_paths) == 1 and not seen_tmp_paths[0].exists(), "Temp PNG must be cleaned up on upload failure"


def test_window_observe_forwards_collaboration_and_preserves_state_in_merged_vision():
    seen_calls: List[Dict[str, Any]] = []
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\ncollabshot").decode("ascii")

    def fake_call(command: str, args: Dict[str, Any], timeout: float = 30.0, **_kw: Any) -> Dict[str, Any]:
        seen_calls.append({"command": command, "args": dict(args), "timeout": timeout})
        return {
            "ok": True,
            "mode": "independent_window",
            "binding_id": args["binding_id"],
            "session_frame_generation": "s1:b1:12",
            "human_control_state": "collaborating",
            "collaboration_active": True,
            "requires_user_choice": False,
            "human_released": True,
            "human_yield_remaining_ms": 0,
            "previous_interrupted_dispatched": True,
            "window": {"pid": 29481, "window_id": 8467, "app_name": "Device Hub"},
            "screenshot": {
                "ok": True,
                "base64": fake_png,
                "logical_width": 800,
                "logical_height": 600,
                "image_width": 1600,
                "image_height": 1200,
                "scale_factor": 2,
                "coordinate_space": "window_logical",
            },
        }

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

        def _read_image_for_agent_vision(
            self,
            target_path: Path,
            *,
            task_id: Optional[str] = None,
            upload_timeout_seconds: Optional[float] = None,
        ) -> Dict[str, Any]:
            return {"ok": True, "url": "https://example.invalid/shot.png", "width": 1600, "height": 1200}

    svc = FakeService()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: True, "call_computer_use": fake_call},
    )
    res = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_observe",
        {
            "binding_id": "b_collab_1",
            "include_screenshot": True,
            "include_ui_tree": False,
            "timeout_ms": 2000,
            "collaboration_decision": "allow_for_binding",
            "wait_for_human_release": True,
            "wait_timeout_ms": 6000,
        },
        task_id="t-collab-1",
        conversation_id="c1",
        user_id="u1",
    )
    assert len(seen_calls) == 1
    assert seen_calls[0]["command"] == "window_observe"
    assert seen_calls[0]["args"]["collaboration_decision"] == "allow_for_binding"
    assert seen_calls[0]["args"]["wait_for_human_release"] is True
    assert seen_calls[0]["args"]["wait_timeout_ms"] == 6000
    assert seen_calls[0]["timeout"] == 12.0
    assert res["ok"] is True
    assert res["human_control_state"] == "collaborating"
    assert res["collaboration_active"] is True
    assert res["requires_user_choice"] is False
    assert res["human_released"] is True
    assert res["previous_interrupted_dispatched"] is True


def test_window_action_post_observe_passthrough_timeout_and_vision_upload():
    seen_calls: List[Dict[str, Any]] = []
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\npostact").decode("ascii")
    uploaded_paths: List[Path] = []
    fail_upload = {"flag": False}
    cancel_during_call = {"task_id": ""}

    def fake_call(
        command: str,
        args: Dict[str, Any],
        timeout: float = 30.0,
        task_id: str = "",
        conversation_id: str = "",
        user_id: str = "",
        run_id: str = "",
        computer_use_visual_id: str = "",
    ) -> Dict[str, Any]:
        seen_calls.append({"command": command, "args": dict(args), "timeout": timeout})
        if cancel_during_call["task_id"] and cancel_during_call["task_id"] == task_id:
            svc._cancelled_tool_task_ids.add(task_id)
        return {
            "ok": True,
            "dispatched": True,
            "outcome_state": "dispatched_coord",
            "binding_id": args["binding_id"],
            "session_frame_generation": "s1:b1:5",
            "post_observe": {"ok": True, "status": "observed", "delay_ms": args.get("observe_after_ms", 500)},
            "screenshot": {
                "ok": True,
                "base64": fake_png,
                "logical_width": 640,
                "logical_height": 480,
                "image_width": 1280,
                "image_height": 960,
                "scale_factor": 2,
                "coordinate_space": "window_logical",
            },
        }

    class FakeService:
        """Intentionally mirrors real RuntimeService attributes (NO fake _is_task_cancelled!)."""
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

        def _read_image_for_agent_vision(
            self,
            target_path: Path,
            *,
            task_id: Optional[str] = None,
            upload_timeout_seconds: Optional[float] = None,
        ) -> Dict[str, Any]:
            uploaded_paths.append(target_path)
            assert target_path.exists()
            if fail_upload["flag"] == "raise":
                raise RuntimeError("simulated upload crash")
            if fail_upload["flag"]:
                return {"ok": False, "error": "cos upload timeout", "error_code": "upload_timeout"}
            return {
                "ok": True,
                "kind": "image",
                "url": "https://example.invalid/post-action-shot.png",
                "width": 1280,
                "height": 960,
            }

    svc = FakeService()
    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: True, "call_computer_use": fake_call},
    )

    # 1. Custom observe_after_ms=3000 expands bridge timeout and injects uploaded screenshot without raw base64
    res = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b_act_1",
            "expected_session_frame_generation": "s1:b1:4",
            "action": "click",
            "x": 100,
            "y": 120,
            "timeout_ms": 5000,
            "observe_after_ms": 3000,
            "observe_include_screenshot": True,
            "observe_include_ui_tree": False,
        },
        task_id="t-act-1",
        conversation_id="c1",
        user_id="u1",
    )
    assert seen_calls[0]["command"] == "window_action"
    assert seen_calls[0]["args"]["observe_after_ms"] == 3000
    assert seen_calls[0]["args"]["observe_include_screenshot"] is True
    assert seen_calls[0]["args"]["observe_include_ui_tree"] is False
    assert seen_calls[0]["timeout"] >= 15.0
    assert res["ok"] is True
    assert res["dispatched"] is True
    assert res["screenshot"]["url"] == "https://example.invalid/post-action-shot.png"
    assert res["screenshot"]["logical_width"] == 640
    assert res["screenshot"]["coordinate_space"] == "window_logical"
    assert "base64" not in res["screenshot"]
    assert not uploaded_paths[-1].exists(), "Temp PNG file must be deleted after upload"

    # 2. Upload failure after dispatch MUST keep ok=True, dispatched=True, retry_safe=False and report separately
    fail_upload["flag"] = True
    res_fail = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b_act_1",
            "expected_session_frame_generation": "s1:b1:5",
            "action": "click",
            "x": 110,
            "y": 130,
            "observe_after_ms": 500,
        },
        task_id="t-act-2",
        conversation_id="c1",
        user_id="u1",
    )
    assert res_fail["ok"] is True
    assert res_fail["dispatched"] is True
    assert res_fail["retry_safe"] is False
    assert res_fail["post_observe"]["ok"] is False
    assert res_fail["post_observe"]["status"] == "upload_failed"
    assert res_fail["post_observe"]["action_already_dispatched"] is True
    assert "base64" not in res_fail["screenshot"]

    # 3. Unexpected exception during post-observe upload MUST NOT escape or flip ok=False after dispatch!
    fail_upload["flag"] = "raise"
    calls_before_crash = len(seen_calls)
    res_crash = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b_act_1",
            "expected_session_frame_generation": "s1:b1:6",
            "action": "click",
            "x": 115,
            "y": 135,
            "observe_after_ms": 500,
        },
        task_id="t-act-3",
        conversation_id="c1",
        user_id="u1",
    )
    assert len(seen_calls) == calls_before_crash + 1, "Must NEVER replay already-dispatched action"
    assert res_crash["ok"] is True
    assert res_crash["dispatched"] is True
    assert res_crash["retry_safe"] is False
    assert res_crash["post_observe"]["ok"] is False
    assert res_crash["post_observe"]["status"] == "upload_failed"
    assert res_crash["post_observe"]["action_already_dispatched"] is True
    assert "base64" not in res_crash["screenshot"]

    # 4a. Pre-dispatch cancellation refuses cleanly with zero bridge dispatch
    fail_upload["flag"] = False
    calls_before_pre_cancel = len(seen_calls)
    svc._cancelled_tool_task_ids.add("t-act-pre-cancel")
    res_pre_cancel = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b_act_1",
            "expected_session_frame_generation": "s1:b1:7",
            "action": "click",
            "x": 120,
            "y": 140,
            "observe_after_ms": 500,
        },
        task_id="t-act-pre-cancel",
        conversation_id="c1",
        user_id="u1",
    )
    assert len(seen_calls) == calls_before_pre_cancel
    assert res_pre_cancel["ok"] is False
    assert res_pre_cancel["cancelled"] is True
    assert res_pre_cancel["error_code"] == "cancelled"

    # 4b. Mid-flight cancellation (after dispatch, before post-observe upload) uses real _cancelled_tool_task_ids
    #     (NO AttributeError!) and preserves ok=True, dispatched=True, retry_safe=False without replaying!
    cancel_during_call["task_id"] = "t-act-cancel"
    calls_before_mid_cancel = len(seen_calls)
    res_cancel = methods["_run_local_computer_tool"](
        svc,
        "local_computer_window_action",
        {
            "binding_id": "b_act_1",
            "expected_session_frame_generation": "s1:b1:7",
            "action": "click",
            "x": 120,
            "y": 140,
            "observe_after_ms": 500,
        },
        task_id="t-act-cancel",
        conversation_id="c1",
        user_id="u1",
    )
    cancel_during_call["task_id"] = ""
    assert len(seen_calls) == calls_before_mid_cancel + 1
    assert res_cancel["ok"] is True
    assert res_cancel["dispatched"] is True
    assert res_cancel["retry_safe"] is False
    assert res_cancel["post_observe"]["ok"] is False
    assert res_cancel["post_observe"]["status"] == "interrupted"
    assert res_cancel["post_observe"]["error_code"] == "cancelled"
    assert res_cancel["post_observe"]["action_already_dispatched"] is True
    assert "base64" not in res_cancel["screenshot"]


def test_real_runtime_service_has_every_self_attribute_used_by_computer_use_methods():
    """Guard against real-machine AttributeError (e.g. missing _is_task_cancelled on RuntimeService)."""
    import ast

    src_path = Path(__file__).resolve().parents[1] / "shared" / "service" / "runtime_service.py"
    tree = ast.parse(src_path.read_text(encoding="utf-8"))
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "RuntimeService")
    defined_methods = {n.name for n in cls.body if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
    init_attrs: set[str] = set()
    for n in cls.body:
        if isinstance(n, ast.FunctionDef) and n.name == "__init__":
            for sub in ast.walk(n):
                if isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name) and sub.value.id == "self":
                    init_attrs.add(sub.attr)
    known = defined_methods | init_attrs
    for fn_name in ("_run_local_computer_tool", "submit_computer_use_collaboration_decision"):
        fn = next(n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == fn_name)
        used = {
            sub.attr
            for sub in ast.walk(fn)
            if isinstance(sub, ast.Attribute) and isinstance(sub.value, ast.Name) and sub.value.id == "self"
        }
        missing = sorted(used - known)
        assert missing == [], f"RuntimeService.{fn_name} references undefined self attributes: {missing}"


def test_submit_computer_use_collaboration_decision_cross_device_kconv_and_account_check():
    remote_calls: List[Dict[str, Any]] = []

    class FakeSession:
        server_base_url = "https://api.example.invalid"
        access_token = "tok_123"
        device_id = "dev_mac_1"
        user_id = "acct_1"

    class FakeRemote:
        def submit_computer_use_collaboration_decision(self, **kwargs: Any) -> Dict[str, Any]:
            remote_calls.append(kwargs)
            return {"ok": True, "state": "resumed", "resumed": True}

    class FakeService:
        def __init__(self) -> None:
            self.client_remote = FakeRemote()

        def _load_session_or_raise(self) -> Any:
            return FakeSession()

        def _resolve_kconv_for_conv(self, session: Any, conversation_id: str) -> Optional[bytes]:
            assert conversation_id == "conv_web_99"
            return b"k_conv_32_bytes_0000000000000000"

        def _resolve_kagent_for_conv(self, session: Any, conversation_id: str) -> Optional[bytes]:
            return b"k_agent_32_bytes_000000000000000"

    methods = _load_runtime_methods(["submit_computer_use_collaboration_decision"], extra_scope={})
    svc = FakeService()

    # Account mismatch is refused locally before network
    mismatch = methods["submit_computer_use_collaboration_decision"](
        svc,
        {
            "conversation_id": "conv_web_99",
            "account_id": "acct_other",
            "binding_id": "b1",
            "decision": "allow_for_binding",
        },
    )
    assert mismatch["ok"] is False
    assert mismatch["error_code"] == "account_mismatch"
    assert remote_calls == []

    # Matching account resolves K_conv & K_agent (even for cross-device conv) and posts decision
    ok_res = methods["submit_computer_use_collaboration_decision"](
        svc,
        {
            "conversation_id": "conv_web_99",
            "account_id": "acct_1",
            "binding_id": "b1",
            "decision": "allow_for_binding",
            "interrupted_dispatched": True,
            "source": "window_overlay",
        },
    )
    assert ok_res["ok"] is True
    assert len(remote_calls) == 1
    assert remote_calls[0]["conversation_id"] == "conv_web_99"
    assert remote_calls[0]["binding_id"] == "b1"
    assert remote_calls[0]["interrupted_dispatched"] is True
    assert remote_calls[0]["k_conv_bytes"] == b"k_conv_32_bytes_0000000000000000"
    assert remote_calls[0]["k_agent_bytes"] == b"k_agent_32_bytes_000000000000000"

    # Backward-compatible camelCase payload (e.g. older Electron main.js) MUST also succeed!
    camel_res = methods["submit_computer_use_collaboration_decision"](
        svc,
        {
            "conversationId": "conv_web_99",
            "accountId": "acct_1",
            "bindingId": "b_camel_2",
            "decision": "allow_for_binding",
            "interruptedDispatched": True,
            "source": "window_overlay",
        },
    )
    assert camel_res["ok"] is True
    assert len(remote_calls) == 2
    assert remote_calls[1]["conversation_id"] == "conv_web_99"
    assert remote_calls[1]["binding_id"] == "b_camel_2"
    assert remote_calls[1]["interrupted_dispatched"] is True

    # Real main.js wiring contract: emits canonical snake_case keys to /core/chat/computer_use/collaboration_decision
    main_js_src = (Path(__file__).resolve().parents[2] / "main.js").read_text(encoding="utf-8")
    assert "/core/chat/computer_use/collaboration_decision" in main_js_src
    assert "conversation_id: p.conversation_id || p.conversationId" in main_js_src
    assert "binding_id: p.binding_id || p.bindingId" in main_js_src


def test_window_observe_normalizes_neutral_collaboration_decision_and_forwards_non_neutral():
    captured: List[Dict[str, Any]] = []

    def fake_call(command: str, args: Dict[str, Any], **kwargs: Any) -> Dict[str, Any]:
        captured.append({"command": command, "args": dict(args), "kwargs": dict(kwargs)})
        return {"ok": True, "binding_id": args.get("binding_id"), "human_control_state": "active"}

    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={
            "computer_use_bridge_available": lambda: True,
            "call_computer_use": fake_call,
        },
    )

    class FakeService:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()
            self._active_computer_use_task_owners: Dict[str, Any] = {}

    svc = FakeService()
    run_cu = methods["_run_local_computer_tool"]

    for neutral in (None, "", "   ", "none", " none "):
        args_in: Dict[str, Any] = {"binding_id": "b1"}
        if neutral is not None:
            args_in["collaboration_decision"] = neutral
        res = run_cu(svc, "local_computer_window_observe", args_in, task_id="t1")
        assert res["ok"] is True
        assert "collaboration_decision" not in captured[-1]["args"]

    # Explicit omitted key
    run_cu(svc, "local_computer_window_observe", {"binding_id": "b1"}, task_id="t2")
    assert "collaboration_decision" not in captured[-1]["args"]

    # Valid non-neutral and invalid values are forwarded verbatim so Electron fails closed
    for raw_val, expected in (
        (" allow_for_binding ", "allow_for_binding"),
        ("keep_paused", "keep_paused"),
        ("forever_ignore_human", "forever_ignore_human"),
        (123, 123),
    ):
        run_cu(
            svc,
            "local_computer_window_observe",
            {"binding_id": "b1", "collaboration_decision": raw_val},
            task_id="t3",
        )
        assert captured[-1]["args"]["collaboration_decision"] == expected
