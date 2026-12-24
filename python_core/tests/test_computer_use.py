"""Tests for Python Core Computer Use bridge, tool dispatch, and port policy."""
from __future__ import annotations

import ast
import base64
import http.server
import json
import os
import threading
from pathlib import Path
from typing import Any, Dict, List

import pytest

from python_core.portfwd import policy as portfwd_policy
from python_core.shared.service import computer_use_bridge as cu_bridge


def _load_run_local_computer_tool(service_stub: Any, *, available: bool, call_fn: Any):
    """Extract RuntimeService._run_local_computer_tool cleanly without booting full Core."""
    rt_path = Path(__file__).resolve().parents[1] / "shared" / "service" / "runtime_service.py"
    source = rt_path.read_text(encoding="utf-8")
    tree = ast.parse(source)
    method_node = next(
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.FunctionDef) and node.name == "_run_local_computer_tool"
    )
    mod = ast.Module(body=[method_node], type_ignores=[])
    scope: Dict[str, Any] = {
        "Any": Any,
        "Dict": Dict,
        "Path": Path,
        "base64": base64,
        "os": os,
        "computer_use_bridge_available": lambda: available,
        "call_computer_use": call_fn,
    }
    exec(compile(mod, str(rt_path), "exec"), scope)  # noqa: S102
    fn = scope["_run_local_computer_tool"]
    return lambda name, args: fn(service_stub, name, args)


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

        res = cu_bridge.call_computer_use("screen_info", {})
        assert res == {"ok": True, "echo": "screen_info"}
        assert received == [{"command": "screen_info", "args": {}}]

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

    def fake_call(command: str, args: Dict[str, Any], timeout: float = 30.0) -> Dict[str, Any]:
        calls.append((command, args, timeout))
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
            }
        return {"ok": True, "command": command, "args": args}

    class FakeService:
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

    runner = _load_run_local_computer_tool(FakeService(), available=True, call_fn=fake_call)
    shot = runner("local_computer_screenshot", {"display_id": "1001"})
    assert shot["ok"] is True
    assert shot["kind"] == "image"
    assert shot["display_id"] == "1001"
    assert shot["logical_width"] == 1512
    assert shot["logical_height"] == 982
    assert shot["image_width"] == 756
    assert shot["image_height"] == 491
    assert shot["coord_scale_x"] == pytest.approx(2.0)
    assert shot["coord_scale_y"] == pytest.approx(2.0)

    click = runner("local_computer_mouse_click", {"x": 100, "y": 200, "button": "right", "click_count": 2, "modifiers": ["primary"]})
    assert click["ok"] is True
    assert calls[-1][0] == "mouse_click"
    assert calls[-1][1]["button"] == "right"
    assert calls[-1][1]["click_count"] == 2
    assert calls[-1][1]["modifiers"] == ["primary"]

    scroll = runner("local_computer_mouse_scroll", {"x": 10, "y": 20, "delta_x": 0, "delta_y": 120})
    assert scroll["ok"] is True
    assert calls[-1][0] == "mouse_scroll"

    typed = runner("local_computer_type", {"text": "hello 世界"})
    assert typed["ok"] is True
    assert calls[-1][0] == "type"

    pressed = runner("local_computer_press_key", {"key": "enter", "modifiers": ["primary"]})
    assert pressed["ok"] is True
    assert calls[-1][0] == "press_key"


def test_run_local_computer_tool_refuses_when_bridge_unavailable():
    runner = _load_run_local_computer_tool(object(), available=False, call_fn=lambda *_a, **_kw: {"ok": True})
    res = runner("local_computer_screen_info", {})
    assert res["ok"] is False
    assert res["error_code"] == "computer_use_bridge_unavailable"
