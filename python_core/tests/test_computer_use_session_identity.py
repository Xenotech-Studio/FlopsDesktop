"""Unit tests for trusted session identity propagation in Computer Use bridge & runtime."""

from __future__ import annotations

import http.server
import json
import os
import sys
import threading
import unittest
from pathlib import Path
from unittest import mock

DESKTOP_ROOT = Path(__file__).resolve().parents[2]
if str(DESKTOP_ROOT) not in sys.path:
    sys.path.insert(0, str(DESKTOP_ROOT))

from python_core.shared.service import computer_use_bridge  # noqa: E402
from python_core.shared.service.runtime_service import RuntimeService  # noqa: E402


class _CapturingHandler(http.server.BaseHTTPRequestHandler):
    captured: list[dict] = []

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        return

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length") or "0")
        raw = self.rfile.read(length).decode("utf-8")
        body = json.loads(raw or "{}")
        self.__class__.captured.append({
            "path": self.path,
            "token": self.headers.get("X-Flops-Computer-Use-Token"),
            "body": body,
        })
        resp = json.dumps({"ok": True, "result": {"ok": True}}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(resp)))
        self.end_headers()
        self.wfile.write(resp)


class ComputerUseSessionIdentityTests(unittest.TestCase):
    def setUp(self) -> None:
        _CapturingHandler.captured = []
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _CapturingHandler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        computer_use_bridge.update_computer_use_bridge(f"http://127.0.0.1:{self.port}", "test-secret-token")

    def tearDown(self) -> None:
        computer_use_bridge.update_computer_use_bridge("", "")
        self.server.shutdown()
        self.server.server_close()

    def _make_stub_runtime(self) -> RuntimeService:
        rt = RuntimeService.__new__(RuntimeService)
        rt._active_process_lock = threading.Lock()
        rt._active_processes = {}
        rt._cancelled_tool_task_ids = set()
        rt._active_computer_use_task_ids = set()
        rt._active_computer_use_task_owners = {}
        rt._codex_sessions = None
        rt._claude_sessions = None
        rt.cancel_search = lambda _tid: None
        return rt

    def test_authenticated_envelope_forwarded_as_top_level_session_owner_ignoring_model_args(self) -> None:
        rt = self._make_stub_runtime()
        spoofed_args = {
            "x": 120,
            "y": 240,
            "conversation_id": "forged-conv-from-llm",
            "user_id": "forged-user-from-llm",
            "account_id": "forged-account-from-llm",
            "session_owner": {"account_id": "evil", "conversation_id": "evil-conv"},
        }
        auth_task = {
            "task_id": "task-real-1",
            "user_id": "acct-alpha",
            "conversation_id": "conv-alpha-1",
        }

        res = rt._run_local_tool_task("local_computer_mouse_click", spoofed_args, task=auth_task)
        self.assertTrue(res.get("ok"))
        self.assertEqual(len(_CapturingHandler.captured), 1)
        req = _CapturingHandler.captured[0]
        self.assertEqual(req["path"], "/exec")
        self.assertEqual(req["body"]["command"], "mouse_click")
        self.assertEqual(req["body"]["task_id"], "task-real-1")
        # Top-level session_owner strictly from authenticated task envelope, NOT model args!
        self.assertEqual(
            req["body"]["session_owner"],
            {"account_id": "acct-alpha", "conversation_id": "conv-alpha-1"},
        )
        # Spoofed identity keys never leaked into forwarded command args
        self.assertNotIn("conversation_id", req["body"]["args"])
        self.assertNotIn("user_id", req["body"]["args"])
        self.assertNotIn("account_id", req["body"]["args"])
        self.assertNotIn("session_owner", req["body"]["args"])

    def test_legacy_task_without_identity_omits_session_owner_and_preserves_shared_behavior(self) -> None:
        rt = self._make_stub_runtime()
        legacy_task = {"task_id": "task-legacy-9"}
        res = rt._run_local_tool_task("local_computer_screen_info", {"conversation_id": "spoof"}, task=legacy_task)
        self.assertTrue(res.get("ok"))
        self.assertEqual(len(_CapturingHandler.captured), 1)
        body = _CapturingHandler.captured[0]["body"]
        self.assertEqual(body["command"], "screen_info")
        self.assertEqual(body["task_id"], "task-legacy-9")
        self.assertNotIn("session_owner", body)

    def test_per_task_cancel_keeps_task_id_and_attaches_owner_metadata(self) -> None:
        rt = self._make_stub_runtime()
        with rt._active_process_lock:
            rt._active_computer_use_task_ids.add("task-cancel-7")
            rt._active_computer_use_task_owners["task-cancel-7"] = ("acct-beta", "conv-beta-2")

        done_ev = threading.Event()
        orig_cancel = computer_use_bridge.cancel_computer_use

        def _wrapped_cancel(*args, **kwargs):
            try:
                return orig_cancel(*args, **kwargs)
            finally:
                done_ev.set()

        with mock.patch("python_core.shared.service.runtime_service.cancel_computer_use", side_effect=_wrapped_cancel):
            rt.cancel_executor_tool_task("task-cancel-7")
            self.assertTrue(done_ev.wait(timeout=3.0))

        self.assertEqual(len(_CapturingHandler.captured), 1)
        req = _CapturingHandler.captured[0]
        self.assertEqual(req["path"], "/cancel")
        self.assertEqual(req["body"]["task_id"], "task-cancel-7")
        self.assertEqual(req["body"]["reason"], "cancel_tool")
        self.assertEqual(
            req["body"]["session_owner"],
            {"account_id": "acct-beta", "conversation_id": "conv-beta-2"},
        )


if __name__ == "__main__":
    unittest.main()
