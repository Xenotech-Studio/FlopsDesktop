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
    fake_png = base64.b64encode(b"\x89PNG\r\n\x1a\nfake").decode("ascii")

    def fake_call(command: str, args: Dict[str, Any], timeout: float = 30.0, task_id: str = "") -> Dict[str, Any]:
        calls.append((command, args, timeout, task_id))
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
    runner = lambda name, args, task_id="": methods["_run_local_computer_tool"](svc, name, args, task_id=task_id)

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


def test_scoped_cancel_and_ws_disconnect_cancellation():
    cancel_calls: List[Any] = []
    cancel_ev = threading.Event()
    disconnect_ev = threading.Event()

    def fake_cancel(tid: str = "", reason: str = "cancelled") -> Dict[str, Any]:
        cancel_calls.append((tid, reason))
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

    # 2. Cancelling an active local_computer_* task MUST call cancel_computer_use with its task_id
    svc._active_computer_use_task_ids.add("cu-drag-1")
    methods["cancel_executor_tool_task"](svc, "cu-drag-1")
    assert cancel_ev.wait(timeout=2.0)
    assert ("cu-drag-1", "cancel_tool") in cancel_calls

    # 3. WS disconnect MUST immediately trigger global cancel_computer_use("", "ws_disconnected")
    methods["_on_executor_disconnected"](svc, "socket dropped")
    assert disconnect_ev.wait(timeout=2.0)
    assert ("", "ws_disconnected") in cancel_calls
    assert svc.executor_states[-1] == (False, "socket dropped")


def test_run_local_computer_tool_refuses_when_bridge_unavailable():
    class DummySvc:
        def __init__(self) -> None:
            self._active_process_lock = threading.Lock()
            self._cancelled_tool_task_ids: set[str] = set()
            self._active_computer_use_task_ids: set[str] = set()

    methods = _load_runtime_methods(
        ["_run_local_computer_tool"],
        extra_scope={"computer_use_bridge_available": lambda: False, "call_computer_use": lambda *_a, **_kw: {"ok": True}},
    )
    res = methods["_run_local_computer_tool"](DummySvc(), "local_computer_screen_info", {}, task_id="t-unavail")
    assert res["ok"] is False
    assert res["error_code"] == "computer_use_bridge_unavailable"
