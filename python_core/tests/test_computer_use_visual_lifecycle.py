"""Isolated headless unit tests for Computer Use visual lifecycle in Python Core.

Covers:
1. Trusted top-level WS run_tool propagation of run_id & 32-char lowercase hex
   computer_use_visual_id strictly for local_computer_* -> POST /exec top-level.
2. Rejection/ignoring of forged model arguments and malformed IDs; zero log/result pollution.
3. Legacy backend (missing run_id / computer_use_visual_id) & legacy 6-arg callback compatibility.
4. Non-local_computer_* tools (e.g. local_browser_*) remain completely untouched.
5. WS computer_use_visual_clear -> POST /visual-clear with existing token & pinned
   connection account_id (never message user_id or post-switch account).
6. Strict HTTP 200 {ok:true,result:{ok:true,cleared:boolean}} ACK contract
   (idempotent cleared=false succeeds; all bad HTTP/JSON/schema/unmounted fail without fake ACK).
7. Non-blocking dispatch: stalled /visual-clear never blocks cancel_tool on the WS loop.
8. Disconnect still triggers global cancel_computer_use("", "ws_disconnected");
   no new experimental capabilities added.
"""

from __future__ import annotations

import http.server
import io
import json
import sys
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

DESKTOP_ROOT = Path(__file__).resolve().parents[2]
if str(DESKTOP_ROOT) not in sys.path:
    sys.path.insert(0, str(DESKTOP_ROOT))

from python_core.executor import remote as executor_remote  # noqa: E402
from python_core.shared.service import computer_use_bridge  # noqa: E402
from python_core.shared.service.runtime_service import RuntimeService  # noqa: E402

VALID_VISUAL_ID = "0123456789abcdef0123456789abcdef"
VALID_VISUAL_ID_2 = "fedcba9876543210fedcba9876543210"


class _FakeWs:
    """In-memory mock WebSocket avoiding any real network socket for WS-loop tests."""

    def __init__(self, incoming_frames: list[dict | None]) -> None:
        self._incoming = list(incoming_frames)
        self._cond = threading.Condition()
        self.sent: list[dict] = []
        self.closed = False
        self.aborted = False
        self._auth_sent = False

    def settimeout(self, _timeout: float) -> None:
        return

    def send(self, payload: str) -> None:
        parsed = json.loads(payload)
        with self._cond:
            self.sent.append(parsed)
            if parsed.get("type") == "auth":
                self._auth_sent = True
            self._cond.notify_all()

    def recv(self) -> str:
        return json.dumps({"type": "auth_ok", "device_id": "dev-mock"})

    def push_frame(self, frame: dict) -> None:
        with self._cond:
            self._incoming.append(frame)
            self._cond.notify_all()

    def recv_data(self, control_frame: bool = True):  # noqa: ARG002
        with self._cond:
            deadline = time.monotonic() + 0.05
            while not self._incoming:
                if self.closed or self.aborted:
                    return (executor_remote.websocket.ABNF.OPCODE_CLOSE, b"")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise executor_remote.websocket.WebSocketTimeoutException("timeout")
                self._cond.wait(timeout=remaining)
            item = self._incoming.pop(0)
            self._cond.notify_all()
            if item is None:
                return (executor_remote.websocket.ABNF.OPCODE_CLOSE, b"")
            return (executor_remote.websocket.ABNF.OPCODE_TEXT, json.dumps(item))

    def wait_incoming_drained(self, timeout: float = 5.0) -> bool:
        with self._cond:
            deadline = time.monotonic() + timeout
            while self._incoming:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self._cond.wait(timeout=remaining)
            return True

    def ping(self, _payload: bytes) -> None:
        return

    def close(self) -> None:
        with self._cond:
            self.closed = True
            self._cond.notify_all()

    def abort(self) -> None:
        with self._cond:
            self.aborted = True
            self._cond.notify_all()


class _MockBridgeServer:
    """Ephemeral 127.0.0.1:0 HTTP stub for /exec, /cancel, /visual-clear, /health."""

    def __init__(self) -> None:
        self.captured: list[dict] = []
        self.visual_clear_responder = None
        self.exec_responder = None
        parent = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args) -> None:  # noqa: A002
                return

            def do_GET(self) -> None:  # noqa: N802
                if self.path == "/health":
                    body = json.dumps({"ok": True, "supported": True}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length).decode("utf-8")
                body = json.loads(raw or "{}")
                req = {
                    "path": self.path,
                    "token": self.headers.get("X-Flops-Computer-Use-Token"),
                    "body": body,
                }
                parent.captured.append(req)

                if self.path == "/visual-clear" and callable(parent.visual_clear_responder):
                    status, resp_bytes = parent.visual_clear_responder(req)
                elif self.path == "/exec" and callable(parent.exec_responder):
                    status, resp_bytes = parent.exec_responder(req)
                elif self.path == "/visual-clear":
                    status = 200
                    resp_bytes = json.dumps(
                        {"ok": True, "result": {"ok": True, "cleared": True}}
                    ).encode("utf-8")
                else:
                    status = 200
                    resp_bytes = json.dumps({"ok": True, "result": {"ok": True}}).encode("utf-8")

                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(resp_bytes)))
                self.end_headers()
                self.wfile.write(resp_bytes)

        class _LoopbackServer(http.server.ThreadingHTTPServer):
            request_queue_size = 64

        self.server = _LoopbackServer(("127.0.0.1", 0), _Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


def _wait_until(predicate, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.01)
    return bool(predicate())


class ComputerUseVisualLifecycleTests(unittest.TestCase):
    def setUp(self) -> None:
        self.bridge = _MockBridgeServer()
        computer_use_bridge.update_computer_use_bridge(self.bridge.url, "cu-bridge-secret")

    def tearDown(self) -> None:
        computer_use_bridge.update_computer_use_bridge("", "")
        self.bridge.close()

    def _make_stub_runtime(self, initial_user_id: str = "acct-alpha") -> tuple[RuntimeService, dict]:
        rt = RuntimeService.__new__(RuntimeService)
        state = {"user_id": initial_user_id}
        rt.store = SimpleNamespace(
            load=lambda: SimpleNamespace(
                user_id=state["user_id"],
                access_token="tok-1",
                server_base_url="http://127.0.0.1:9999",
            )
        )
        rt.config_store = SimpleNamespace(
            load=lambda: {
                "device_id": "dev-1",
                "device_name": "TestMac",
                "workspace_root": "/tmp/nonexistent-test-ws",
            }
        )
        rt._active_process_lock = threading.Lock()
        rt._active_processes = {}
        rt._cancelled_tool_task_ids = set()
        rt._active_computer_use_task_ids = set()
        rt._active_computer_use_task_owners = {}
        rt._executor_lock = threading.Lock()
        rt._executor_state = {}
        rt._codex_sessions = None
        rt._claude_sessions = None
        rt.cancel_search = lambda _tid: None
        return rt, state

    def _run_ws_once(self, fake_ws: _FakeWs, **run_kwargs) -> threading.Thread:
        stop = run_kwargs.pop("stop_event", threading.Event())
        rem = executor_remote.ExecutorRemote()
        fake_outbox = mock.MagicMock()
        fake_outbox.list_pending.return_value = []

        def _target():
            with (
                mock.patch("python_core.shared.network_policy.connect_websocket", return_value=fake_ws),
                mock.patch.object(executor_remote, "get_outbox", return_value=fake_outbox),
            ):
                rem.run_ws_loop(
                    base_url="http://127.0.0.1:1",
                    access_token="ws-tok",
                    device_id="dev-mock",
                    device_name="Mock",
                    workspace_root="",
                    capabilities=[],
                    stop_event=stop,
                    **run_kwargs,
                )

        t = threading.Thread(target=_target, daemon=True)
        t.start()
        return t

    def test_top_level_run_id_and_visual_id_forwarded_to_exec_and_spoofed_args_ignored(self) -> None:
        rt, _ = self._make_stub_runtime("acct-alpha")
        stop = threading.Event()
        fake_ws = _FakeWs([
            {
                "type": "run_tool",
                "task_id": "task-cu-1",
                "tool_name": "local_computer_mouse_click",
                "conversation_id": "conv-alpha-1",
                "run_id": "run-trusted-1",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "arguments": {
                    "x": 100,
                    "y": 200,
                    "run_id": "forged-run-from-llm",
                    "_agent_run_id": "forged-agent-run",
                    "computer_use_visual_id": VALID_VISUAL_ID_2,
                    "user_id": "evil-user",
                    "account_id": "evil-acct",
                    "conversation_id": "evil-conv",
                    "session_owner": {"account_id": "evil", "conversation_id": "evil"},
                },
            },
            {
                "type": "run_tool",
                "task_id": "task-cu-info",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-alpha-1",
                "run_id": "run-trusted-1",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "arguments": {"run_id": "forged", "computer_use_visual_id": VALID_VISUAL_ID_2},
            },
        ])
        outbox = mock.MagicMock()
        stderr_buf = io.StringIO()
        with mock.patch.object(executor_remote, "get_outbox", return_value=outbox), mock.patch("sys.stderr", stderr_buf):
            t = self._run_ws_once(
                fake_ws,
                user_id="acct-alpha",
                on_run_tool=rt._handle_ws_run_tool,
                on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
                stop_event=stop,
            )
            ok = _wait_until(
                lambda: len([m for m in fake_ws.sent if m.get("type") == "result"]) >= 2
            )
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)

        self.assertTrue(ok)
        self.assertEqual(len(self.bridge.captured), 2)
        by_cmd = {r["body"]["command"]: r for r in self.bridge.captured}

        click_req = by_cmd["mouse_click"]
        self.assertEqual(click_req["path"], "/exec")
        self.assertEqual(click_req["token"], "cu-bridge-secret")
        self.assertEqual(click_req["body"]["task_id"], "task-cu-1")
        self.assertEqual(
            click_req["body"]["session_owner"],
            {"account_id": "acct-alpha", "conversation_id": "conv-alpha-1"},
        )
        self.assertEqual(click_req["body"]["run_id"], "run-trusted-1")
        self.assertEqual(click_req["body"]["computer_use_visual_id"], VALID_VISUAL_ID)
        self.assertNotIn("run_id", click_req["body"]["args"])
        self.assertNotIn("computer_use_visual_id", click_req["body"]["args"])
        self.assertNotIn("_agent_run_id", click_req["body"]["args"])

        info_req = by_cmd["screen_info"]
        self.assertEqual(info_req["body"]["run_id"], "run-trusted-1")
        self.assertEqual(info_req["body"]["computer_use_visual_id"], VALID_VISUAL_ID)
        self.assertEqual(info_req["body"]["args"], {})

        # Result payload and logs must not be polluted with visual/run ids
        for msg in fake_ws.sent:
            if msg.get("type") == "result":
                self.assertNotIn("computer_use_visual_id", msg["result"])
                self.assertNotIn("run_id", msg["result"])
        self.assertNotIn(VALID_VISUAL_ID, stderr_buf.getvalue())

    def test_legacy_backend_missing_ids_and_invalid_visual_id_and_legacy_6arg_callback(self) -> None:
        # 1. Legacy backend without run_id / computer_use_visual_id + malformed visual_id in WS
        rt, _ = self._make_stub_runtime("acct-legacy")
        stop = threading.Event()
        fake_ws = _FakeWs([
            {
                "type": "run_tool",
                "task_id": "task-legacy-1",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-legacy",
                "arguments": {"run_id": "spoof-run", "computer_use_visual_id": VALID_VISUAL_ID},
            },
            {
                "type": "run_tool",
                "task_id": "task-bad-vid",
                "tool_name": "local_computer_mouse_move",
                "conversation_id": "conv-legacy",
                "run_id": "run-ok",
                "computer_use_visual_id": "0123456789ABCDEF0123456789ABCDEF",  # uppercase -> invalid!
                "arguments": {"x": 10, "y": 20},
            },
        ])
        outbox = mock.MagicMock()
        with mock.patch.object(executor_remote, "get_outbox", return_value=outbox):
            t = self._run_ws_once(
                fake_ws,
                user_id="acct-legacy",
                on_run_tool=rt._handle_ws_run_tool,
                stop_event=stop,
            )
            ok = _wait_until(
                lambda: len([m for m in fake_ws.sent if m.get("type") == "result"]) >= 2
            )
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)

        self.assertTrue(ok)
        by_tid = {r["body"]["task_id"]: r["body"] for r in self.bridge.captured}
        self.assertNotIn("run_id", by_tid["task-legacy-1"])
        self.assertNotIn("computer_use_visual_id", by_tid["task-legacy-1"])
        self.assertEqual(by_tid["task-bad-vid"]["run_id"], "run-ok")
        self.assertNotIn("computer_use_visual_id", by_tid["task-bad-vid"])

        # 2. Legacy 6-arg on_run_tool callback (no **kwargs) works without TypeError
        legacy_calls: list[tuple] = []

        def legacy_6arg_callback(send_chunk, tid, tname, args, send_meta, conv_id):
            legacy_calls.append((tid, tname, dict(args), conv_id))
            return {"ok": True}

        stop2 = threading.Event()
        fake_ws2 = _FakeWs([
            {
                "type": "run_tool",
                "task_id": "task-legacy-cb",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-6arg",
                "run_id": "run-6arg",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "owner_dispatched": True,
                "arguments": {},
            },
            {
                "type": "run_tool",
                "task_id": "task-browser-unchanged",
                "tool_name": "local_browser_click",
                "conversation_id": "conv-6arg",
                "run_id": "run-browser",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "owner_dispatched": True,
                "arguments": {"ref": "g1:1"},
            },
        ])
        with mock.patch.object(executor_remote, "get_outbox", return_value=outbox):
            t2 = self._run_ws_once(
                fake_ws2,
                user_id="acct-6arg",
                on_run_tool=legacy_6arg_callback,
                stop_event=stop2,
            )
            ok2 = _wait_until(
                lambda: len([m for m in fake_ws2.sent if m.get("type") == "result"]) >= 2
            )
            stop2.set()
            fake_ws2.close()
            t2.join(timeout=3.0)

        self.assertTrue(ok2)
        by_name = {c[1]: c for c in legacy_calls}
        # local_computer_* did NOT pollute arguments with _agent_run_id or visual_id
        self.assertEqual(by_name["local_computer_screen_info"][2], {})
        # local_browser_* preserves its original _agent_run_id behavior untouched
        self.assertEqual(by_name["local_browser_click"][2], {"ref": "g1:1", "_agent_run_id": "run-browser"})

    def test_visual_clear_strict_ack_idempotent_false_and_bad_ack_rejected(self) -> None:
        rt, _ = self._make_stub_runtime("acct-clear")

        responses = {
            "clear-ok-true": (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": True}}).encode()),
            "clear-ok-false": (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": False}}).encode()),
            "clear-http-201": (201, json.dumps({"ok": True, "result": {"ok": True, "cleared": True}}).encode()),
            "clear-http-401": (401, json.dumps({"ok": False, "error": "unauthorized"}).encode()),
            "clear-http-500": (500, json.dumps({"ok": False, "error": "boom"}).encode()),
            "clear-bad-json": (200, b"not-json"),
            "clear-outer-false": (200, json.dumps({"ok": False, "result": {"ok": True, "cleared": True}}).encode()),
            "clear-inner-false": (200, json.dumps({"ok": True, "result": {"ok": False, "cleared": True}}).encode()),
            "clear-missing-cleared": (200, json.dumps({"ok": True, "result": {"ok": True}}).encode()),
            "clear-int-cleared": (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": 1}}).encode()),
            "clear-str-cleared": (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": "true"}}).encode()),
        }

        def responder(req: dict):
            rid = req["body"].get("run_id", "")
            return responses[rid]

        self.bridge.visual_clear_responder = responder

        frames = [
            {
                "type": "computer_use_visual_clear",
                "clear_id": name,
                "conversation_id": "conv-clear-1",
                "run_id": name,
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "run_done",
            }
            for name in responses
        ]
        # Also include malformed visual_id & missing conversation_id (must fail BEFORE hitting HTTP!)
        frames.append({
            "type": "computer_use_visual_clear",
            "clear_id": "clear-bad-vid",
            "conversation_id": "conv-clear-1",
            "run_id": "run-bad-vid",
            "computer_use_visual_id": "not-32-hex",
            "reason": "run_done",
        })
        frames.append({
            "type": "computer_use_visual_clear",
            "clear_id": "clear-no-conv",
            "conversation_id": "",
            "run_id": "run-no-conv",
            "computer_use_visual_id": VALID_VISUAL_ID,
            "reason": "run_done",
        })

        stop = threading.Event()
        fake_ws = _FakeWs(frames)
        stderr_buf = io.StringIO()
        with mock.patch("sys.stderr", stderr_buf):
            t = self._run_ws_once(
                fake_ws,
                user_id="acct-clear",
                on_run_tool=rt._handle_ws_run_tool,
                on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
                stop_event=stop,
            )
            ok = _wait_until(
                lambda: len([m for m in fake_ws.sent if m.get("type") == "computer_use_visual_clear_ack"])
                >= len(frames)
            )
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)

        self.assertTrue(ok)
        acks = {
            m["clear_id"]: m["ok"]
            for m in fake_ws.sent
            if m.get("type") == "computer_use_visual_clear_ack"
        }
        self.assertEqual(acks["clear-ok-true"], True)
        self.assertEqual(acks["clear-ok-false"], True)  # idempotent cleared=False succeeds!
        for bad_id in (
            "clear-http-201",
            "clear-http-401",
            "clear-http-500",
            "clear-bad-json",
            "clear-outer-false",
            "clear-inner-false",
            "clear-missing-cleared",
            "clear-int-cleared",
            "clear-str-cleared",
            "clear-bad-vid",
            "clear-no-conv",
        ):
            self.assertIs(acks[bad_id], False, f"{bad_id} must NOT receive fake ok=True ACK")

        # Malformed clear-bad-vid and clear-no-conv must not have made HTTP calls
        sent_rids = {r["body"].get("run_id") for r in self.bridge.captured}
        self.assertNotIn("run-bad-vid", sent_rids)
        self.assertNotIn("run-no-conv", sent_rids)
        # Logs must not leak visual_id
        self.assertNotIn(VALID_VISUAL_ID, stderr_buf.getvalue())

    def test_account_isolation_ignores_message_user_and_account_switch_mid_connection(self) -> None:
        rt, state = self._make_stub_runtime("acct-original")
        stop = threading.Event()
        fake_ws = _FakeWs([])
        connected = threading.Event()
        outbox = mock.MagicMock()

        with mock.patch.object(executor_remote, "get_outbox", return_value=outbox):
            t = self._run_ws_once(
                fake_ws,
                user_id="acct-original",
                get_connection_config=rt._executor_connection_config,
                on_connected=connected.set,
                on_run_tool=rt._handle_ws_run_tool,
                on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
                stop_event=stop,
            )
            self.assertTrue(connected.wait(timeout=3.0))

            # Simulate user switching accounts in local store while OLD WS connection is still open!
            state["user_id"] = "acct-switched-new"

            # 1. Send computer_use_visual_clear with forged user_id / account_id / session_owner in WS message
            fake_ws.push_frame({
                "type": "computer_use_visual_clear",
                "clear_id": "clear-iso-1",
                "conversation_id": "conv-orig-1",
                "run_id": "run-orig-1",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "other_tool",
                "user_id": "acct-forged-msg",
                "account_id": "acct-forged-msg",
                "session_owner": {"account_id": "acct-forged-msg", "conversation_id": "conv-forged"},
            })
            # 2. Also send a local_computer_* run_tool on the same connection
            fake_ws.push_frame({
                "type": "run_tool",
                "task_id": "task-iso-1",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-orig-1",
                "run_id": "run-orig-1",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "arguments": {},
            })

            ok = _wait_until(
                lambda: (
                    any(m.get("type") == "computer_use_visual_clear_ack" for m in fake_ws.sent)
                    and any(m.get("type") == "result" and m.get("task_id") == "task-iso-1" for m in fake_ws.sent)
                )
            )
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)

        self.assertTrue(ok)
        clear_reqs = [r for r in self.bridge.captured if r["path"] == "/visual-clear"]
        exec_reqs = [r for r in self.bridge.captured if r["path"] == "/exec"]
        self.assertEqual(len(clear_reqs), 1)
        self.assertEqual(len(exec_reqs), 1)

        # BOTH /visual-clear and /exec MUST use acct-original (the connection's authenticated account),
        # NEVER acct-forged-msg and NEVER acct-switched-new!
        self.assertEqual(
            clear_reqs[0]["body"]["session_owner"],
            {"account_id": "acct-original", "conversation_id": "conv-orig-1"},
        )
        self.assertEqual(clear_reqs[0]["body"]["run_id"], "run-orig-1")
        self.assertEqual(clear_reqs[0]["body"]["computer_use_visual_id"], VALID_VISUAL_ID)
        self.assertEqual(
            exec_reqs[0]["body"]["session_owner"],
            {"account_id": "acct-original", "conversation_id": "conv-orig-1"},
        )

    def test_stalled_visual_clear_does_not_block_cancel_tool(self) -> None:
        rt, _ = self._make_stub_runtime("acct-nonblock")
        release_clear = threading.Event()
        clear_entered = threading.Event()
        cancelled_tasks: list[str] = []
        cancel_seen = threading.Event()

        def slow_clear_responder(_req: dict):
            clear_entered.set()
            release_clear.wait(timeout=5.0)
            return (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": True}}).encode())

        self.bridge.visual_clear_responder = slow_clear_responder

        def on_cancel(tid: str) -> None:
            cancelled_tasks.append(tid)
            cancel_seen.set()

        stop = threading.Event()
        fake_ws = _FakeWs([
            {
                "type": "computer_use_visual_clear",
                "clear_id": "clear-slow-1",
                "conversation_id": "conv-nb",
                "run_id": "run-nb",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "run_done",
            },
            {
                "type": "cancel_tool",
                "task_id": "task-urgent-cancel",
            },
        ])
        t = self._run_ws_once(
            fake_ws,
            user_id="acct-nonblock",
            on_run_tool=rt._handle_ws_run_tool,
            on_cancel_tool=on_cancel,
            on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
            stop_event=stop,
        )
        try:
            self.assertTrue(clear_entered.wait(timeout=3.0))
            # cancel_tool MUST execute immediately while /visual-clear is still blocked!
            self.assertTrue(cancel_seen.wait(timeout=1.5), "stalled /visual-clear blocked cancel_tool!")
            self.assertEqual(cancelled_tasks, ["task-urgent-cancel"])
            release_clear.set()
            self.assertTrue(
                _wait_until(
                    lambda: any(
                        m.get("type") == "computer_use_visual_clear_ack" and m.get("clear_id") == "clear-slow-1" and m.get("ok") is True
                        for m in fake_ws.sent
                    )
                )
            )
        finally:
            release_clear.set()
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)

    def test_unmounted_handler_and_disconnect_global_cancel_and_no_experimental_caps(self) -> None:
        # 1. Unmounted on_computer_use_visual_clear returns ok=False (never fake ACK)
        stop = threading.Event()
        fake_ws = _FakeWs([
            {
                "type": "computer_use_visual_clear",
                "clear_id": "clear-unmounted",
                "conversation_id": "conv-1",
                "run_id": "run-1",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "run_done",
            },
        ])
        stderr_buf = io.StringIO()
        with mock.patch("sys.stderr", stderr_buf):
            t = self._run_ws_once(
                fake_ws,
                user_id="acct-1",
                on_run_tool=lambda *a: {},
                stop_event=stop,
            )
            ok = _wait_until(
                lambda: any(m.get("type") == "computer_use_visual_clear_ack" for m in fake_ws.sent)
            )
            stop.set()
            fake_ws.close()
            t.join(timeout=3.0)
        self.assertTrue(ok)
        ack = next(m for m in fake_ws.sent if m.get("type") == "computer_use_visual_clear_ack")
        self.assertEqual(ack, {"type": "computer_use_visual_clear_ack", "clear_id": "clear-unmounted", "ok": False})

        # 2. Disconnect still invokes global cancel_computer_use("", "ws_disconnected")
        rt, _ = self._make_stub_runtime("acct-dc")
        rt._on_executor_disconnected("ws_closed")
        self.assertTrue(_wait_until(lambda: any(r["path"] == "/cancel" for r in self.bridge.captured)))
        cancel_req = next(r for r in self.bridge.captured if r["path"] == "/cancel")
        self.assertEqual(cancel_req["body"], {"task_id": "", "reason": "ws_disconnected"})

        # 3. Capabilities list contains NO new experimental computer_use capability
        with (
            mock.patch("python_core.shared.service.runtime_service.codex_cli.codex_cli_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service.claude_cli.claude_cli_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service.cursor_cli.cursor_cli_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service.agy_cli.agy_cli_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service._detect_conda_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service._detect_wsl_available", return_value=False),
            mock.patch("python_core.shared.service.runtime_service.bridge_health_ok", return_value=False),
            mock.patch("python_core.shared.service.runtime_service.computer_use_bridge_health_ok", return_value=True),
        ):
            caps = rt._base_executor_capabilities()
        cu_caps = [c for c in caps if "computer_use" in c]
        self.assertEqual(cu_caps, ["executor.computer_use", "executor.computer_use.v1", "executor.computer_use.v2"])

    def _make_fast_reconnect_stop_event(self) -> threading.Event:
        """Event whose wait() returns immediately while unset so reconnect tests never sleep 1s."""

        class _FastWaitEvent(threading.Event):
            def wait(self, timeout=None) -> bool:  # noqa: ARG002
                return self.is_set()

        return _FastWaitEvent()

    def _run_ws_sequence(self, fake_ws_list: list[_FakeWs], **run_kwargs) -> tuple[threading.Thread, list]:
        stop = run_kwargs.pop("stop_event", self._make_fast_reconnect_stop_event())
        rem = executor_remote.ExecutorRemote()
        fake_outbox = run_kwargs.pop("fake_outbox", None)
        if fake_outbox is None:
            fake_outbox = mock.MagicMock()
            fake_outbox.iter_pending.return_value = []
            fake_outbox.prune_old.return_value = 0

        ws_iter = iter(fake_ws_list)
        created_pools: list = []
        real_tpe = executor_remote.ThreadPoolExecutor

        def _connect_ws(*_args, **_kwargs):
            try:
                return next(ws_iter)
            except StopIteration:
                stop.set()
                raise ConnectionError("no more mock websockets")

        def _spy_tpe(*args, **kwargs):
            p = real_tpe(*args, **kwargs)
            created_pools.append(p)
            return p

        def _target():
            with (
                mock.patch("python_core.shared.network_policy.connect_websocket", side_effect=_connect_ws),
                mock.patch.object(executor_remote, "get_outbox", return_value=fake_outbox),
                mock.patch.object(executor_remote, "ThreadPoolExecutor", side_effect=_spy_tpe),
            ):
                rem.run_ws_loop(
                    base_url="http://127.0.0.1:1",
                    access_token="ws-tok",
                    device_id="dev-mock",
                    device_name="Mock",
                    workspace_root="",
                    capabilities=[],
                    stop_event=stop,
                    **run_kwargs,
                )

        t = threading.Thread(target=_target, daemon=True)
        t.start()
        return t, created_pools

    def test_visual_clear_bridge_requires_both_run_id_and_visual_id_fail_closed_no_http(self) -> None:
        # Missing only run_id -> fail closed locally, zero HTTP
        res_no_run = computer_use_bridge.clear_computer_use_visual(
            conversation_id="conv-1",
            user_id="acct-1",
            run_id="",
            computer_use_visual_id=VALID_VISUAL_ID,
            reason="run_done",
        )
        self.assertIs(res_no_run.get("ok"), False)
        self.assertEqual(res_no_run.get("error_code"), "invalid_run_id")

        # Missing only computer_use_visual_id -> fail closed locally, zero HTTP
        res_no_vid = computer_use_bridge.clear_computer_use_visual(
            conversation_id="conv-1",
            user_id="acct-1",
            run_id="run-1",
            computer_use_visual_id="",
            reason="run_done",
        )
        self.assertIs(res_no_vid.get("ok"), False)
        self.assertEqual(res_no_vid.get("error_code"), "invalid_computer_use_visual_id")
        self.assertEqual(self.bridge.captured, [], "missing run_id or visual_id must fail closed before HTTP")

        # End-to-end WS frames missing only run_id or only visual_id -> ok=False ACK, zero HTTP
        rt, _ = self._make_stub_runtime("acct-strict")
        stop = threading.Event()
        fake_ws = _FakeWs([
            {
                "type": "computer_use_visual_clear",
                "clear_id": "clear-missing-run",
                "conversation_id": "conv-1",
                "run_id": "",
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "run_done",
            },
            {
                "type": "computer_use_visual_clear",
                "clear_id": "clear-missing-vid",
                "conversation_id": "conv-1",
                "run_id": "run-1",
                "computer_use_visual_id": "",
                "reason": "run_done",
            },
        ])
        t = self._run_ws_once(
            fake_ws,
            user_id="acct-strict",
            on_run_tool=rt._handle_ws_run_tool,
            on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
            stop_event=stop,
        )
        ok = _wait_until(
            lambda: len([m for m in fake_ws.sent if m.get("type") == "computer_use_visual_clear_ack"]) >= 2
        )
        stop.set()
        fake_ws.close()
        t.join(timeout=3.0)
        self.assertTrue(ok)
        acks = {m["clear_id"]: m["ok"] for m in fake_ws.sent if m.get("type") == "computer_use_visual_clear_ack"}
        self.assertIs(acks["clear-missing-run"], False)
        self.assertIs(acks["clear-missing-vid"], False)
        self.assertEqual(self.bridge.captured, [])

        # Legacy /exec compatibility remains intact when run_id and computer_use_visual_id are omitted
        exec_res = computer_use_bridge.call_computer_use(
            "screen_info",
            {},
            task_id="legacy-exec-1",
            conversation_id="conv-1",
            user_id="acct-strict",
        )
        self.assertTrue(exec_res.get("ok"))
        self.assertEqual(len(self.bridge.captured), 1)
        self.assertEqual(self.bridge.captured[0]["path"], "/exec")
        self.assertNotIn("run_id", self.bridge.captured[0]["body"])
        self.assertNotIn("computer_use_visual_id", self.bridge.captured[0]["body"])

    def test_reconnect_stale_visual_clear_never_sends_ack_to_new_ws_same_and_switched_account(self) -> None:
        for scenario, next_acct in (("same_account", "acct-alpha"), ("switched_account", "acct-beta")):
            with self.subTest(scenario=scenario):
                self.bridge.captured.clear()
                rt, state = self._make_stub_runtime("acct-alpha")
                stop = self._make_fast_reconnect_stop_event()

                old_clear_entered = threading.Event()
                release_old_clear = threading.Event()
                ws1_connected = threading.Event()
                ws2_connected = threading.Event()
                conn_count = {"n": 0}

                def on_connected() -> None:
                    conn_count["n"] += 1
                    if conn_count["n"] == 1:
                        ws1_connected.set()
                    elif conn_count["n"] == 2:
                        ws2_connected.set()

                def responder(req: dict):
                    if req["body"].get("run_id") == "run-old-1":
                        old_clear_entered.set()
                        release_old_clear.wait(timeout=5.0)
                    return (200, json.dumps({"ok": True, "result": {"ok": True, "cleared": True}}).encode())

                self.bridge.visual_clear_responder = responder

                ws1 = _FakeWs([
                    {
                        "type": "computer_use_visual_clear",
                        "clear_id": "clear-old-1",
                        "conversation_id": "conv-old-1",
                        "run_id": "run-old-1",
                        "computer_use_visual_id": VALID_VISUAL_ID,
                        "reason": "run_done",
                    },
                ])
                ws2 = _FakeWs([])

                t, pools = self._run_ws_sequence(
                    [ws1, ws2],
                    user_id="acct-alpha",
                    get_connection_config=rt._executor_connection_config,
                    on_connected=on_connected,
                    on_run_tool=rt._handle_ws_run_tool,
                    on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
                    stop_event=stop,
                )
                try:
                    self.assertTrue(ws1_connected.wait(timeout=3.0))
                    self.assertTrue(old_clear_entered.wait(timeout=3.0))
                    ws1_pools = list(pools)

                    # Switch account (if applicable) and close ws1 -> loop reconnects to ws2 while old clear is blocked
                    state["user_id"] = next_acct
                    ws1.push_frame(None)
                    self.assertTrue(ws2_connected.wait(timeout=3.0))

                    # Release old blocked clear and wait deterministically for ws1's worker pools to finish
                    release_old_clear.set()
                    for p in ws1_pools:
                        p.shutdown(wait=True)

                    # Verify ws2 is untouched and still healthy by processing a fresh clear on ws2
                    ws2.push_frame({
                        "type": "computer_use_visual_clear",
                        "clear_id": "clear-new-2",
                        "conversation_id": "conv-new-2",
                        "run_id": "run-new-2",
                        "computer_use_visual_id": VALID_VISUAL_ID_2,
                        "reason": "run_done",
                    })
                    self.assertTrue(
                        _wait_until(
                            lambda: any(
                                m.get("type") == "computer_use_visual_clear_ack" and m.get("clear_id") == "clear-new-2"
                                for m in ws2.sent
                            )
                        )
                    )
                finally:
                    release_old_clear.set()
                    stop.set()
                    ws1.close()
                    ws2.close()
                    t.join(timeout=3.0)

                ws2_acks = [m for m in ws2.sent if m.get("type") == "computer_use_visual_clear_ack"]
                self.assertNotIn(
                    "clear-old-1",
                    [m.get("clear_id") for m in ws2_acks],
                    f"{scenario}: stale clear ACK leaked onto ws2!",
                )
                self.assertIn(
                    {"type": "computer_use_visual_clear_ack", "clear_id": "clear-new-2", "ok": True},
                    ws2_acks,
                )
                self.assertFalse(ws2.aborted)
                clear_reqs = {r["body"]["run_id"]: r["body"] for r in self.bridge.captured if r["path"] == "/visual-clear"}
                self.assertEqual(clear_reqs["run-old-1"]["session_owner"]["account_id"], "acct-alpha")
                self.assertEqual(clear_reqs["run-new-2"]["session_owner"]["account_id"], next_acct)

    def test_reconnect_queued_cu_never_executes_and_inflight_never_writes_or_aborts_new_ws(self) -> None:
        for scenario, next_acct in (("same_account", "acct-alpha"), ("switched_account", "acct-beta")):
            with self.subTest(scenario=scenario):
                self.bridge.captured.clear()
                rt, state = self._make_stub_runtime("acct-alpha")
                stop = self._make_fast_reconnect_stop_event()

                inflight_entered = threading.Event()
                release_inflight = threading.Event()
                ws1_connected = threading.Event()
                ws2_connected = threading.Event()
                ws1_disconnected = threading.Event()
                conn_count = {"n": 0}
                executed_tasks: list[tuple[str, str, str]] = []

                def on_connected() -> None:
                    conn_count["n"] += 1
                    if conn_count["n"] == 1:
                        ws1_connected.set()
                    elif conn_count["n"] == 2:
                        ws2_connected.set()

                def on_disconnected(reason: str) -> None:
                    rt._on_executor_disconnected(reason)
                    ws1_disconnected.set()

                def wrapped_run_tool(
                    send_chunk,
                    tid,
                    tname,
                    args,
                    send_meta=None,
                    conv_id="",
                    *,
                    run_id="",
                    computer_use_visual_id="",
                    authenticated_user_id="",
                ):
                    executed_tasks.append((tid, tname, authenticated_user_id))
                    if tid == "task-inflight-1":
                        inflight_entered.set()
                        release_inflight.wait(timeout=5.0)
                        send_chunk("stale-chunk-from-ws1")
                        if send_meta:
                            send_meta({"stale_meta": True})
                    return rt._handle_ws_run_tool(
                        send_chunk,
                        tid,
                        tname,
                        args,
                        send_meta,
                        conv_id,
                        run_id=run_id,
                        computer_use_visual_id=computer_use_visual_id,
                        authenticated_user_id=authenticated_user_id,
                    )

                ws1 = _FakeWs([
                    {
                        "type": "run_tool",
                        "task_id": "task-inflight-1",
                        "tool_name": "local_computer_mouse_move",
                        "conversation_id": "conv-old",
                        "run_id": "run-old",
                        "computer_use_visual_id": VALID_VISUAL_ID,
                        "arguments": {"x": 10, "y": 20},
                    },
                    {
                        "type": "run_tool",
                        "task_id": "task-queued-cu-2",
                        "tool_name": "local_computer_mouse_click",
                        "conversation_id": "conv-old",
                        "run_id": "run-old",
                        "computer_use_visual_id": VALID_VISUAL_ID,
                        "arguments": {"x": 30, "y": 40},
                    },
                ])
                ws2 = _FakeWs([])

                # Force 1 worker per pool so task-queued-cu-2 deterministically waits in ws1's pool queue
                with mock.patch.object(executor_remote, "_EXECUTOR_POOL_MAX_WORKERS", 1):
                    t, pools = self._run_ws_sequence(
                        [ws1, ws2],
                        user_id="acct-alpha",
                        get_connection_config=rt._executor_connection_config,
                        on_connected=on_connected,
                        on_disconnected=on_disconnected,
                        on_run_tool=wrapped_run_tool,
                        stop_event=stop,
                    )
                    try:
                        self.assertTrue(ws1_connected.wait(timeout=3.0))
                        self.assertTrue(inflight_entered.wait(timeout=3.0))
                        self.assertTrue(ws1.wait_incoming_drained(timeout=3.0))
                        ws1_pools = list(pools)

                        # Switch account (if applicable) and close ws1 -> global cancel fires and ws2 connects
                        state["user_id"] = next_acct
                        ws1.push_frame(None)
                        self.assertTrue(ws1_disconnected.wait(timeout=3.0))
                        self.assertTrue(ws2_connected.wait(timeout=3.0))

                        # Make ws1.send raise if any late worker tries to write to ws1, to verify ws2 is never aborted
                        def _boom_send(_payload: str) -> None:
                            raise OSError("ws1 already closed")

                        ws1.send = _boom_send  # type: ignore[method-assign]

                        # Release old in-flight task and drain ws1's pools deterministically
                        release_inflight.set()
                        for p in ws1_pools:
                            p.shutdown(wait=True)

                        # Verify ws2 is still alive and executes a fresh CU tool under next_acct
                        ws2.push_frame({
                            "type": "run_tool",
                            "task_id": "task-new-ws2",
                            "tool_name": "local_computer_screen_info",
                            "conversation_id": "conv-new",
                            "run_id": "run-new",
                            "computer_use_visual_id": VALID_VISUAL_ID_2,
                            "arguments": {},
                        })
                        self.assertTrue(
                            _wait_until(
                                lambda: any(
                                    m.get("type") == "result" and m.get("task_id") == "task-new-ws2"
                                    for m in ws2.sent
                                )
                            )
                        )
                    finally:
                        release_inflight.set()
                        stop.set()
                        ws1.close()
                        ws2.close()
                        t.join(timeout=3.0)

                # 1. Queued CU task from ws1 MUST NEVER have executed after disconnect
                exec_tids = [tid for tid, _, _ in executed_tasks]
                self.assertNotIn(
                    "task-queued-cu-2",
                    exec_tids,
                    f"{scenario}: queued CU task executed after ws1 disconnect!",
                )
                bridge_exec_tids = [r["body"].get("task_id") for r in self.bridge.captured if r["path"] == "/exec"]
                self.assertNotIn("task-queued-cu-2", bridge_exec_tids)

                # 2. In-flight task from ws1 MUST have used acct-alpha and NEVER sent anything to ws2
                inflight_record = next(item for item in executed_tasks if item[0] == "task-inflight-1")
                self.assertEqual(inflight_record[2], "acct-alpha")
                ws2_stale_msgs = [
                    m
                    for m in ws2.sent
                    if m.get("task_id") in ("task-inflight-1", "task-queued-cu-2")
                ]
                self.assertEqual(
                    ws2_stale_msgs,
                    [],
                    f"{scenario}: stale ws1 task frames leaked onto ws2: {ws2_stale_msgs}",
                )
                self.assertFalse(ws2.aborted)

                # 3. Fresh task on ws2 used next_acct and global disconnect cancel still ran
                new_exec = next(
                    r["body"] for r in self.bridge.captured if r["path"] == "/exec" and r["body"].get("task_id") == "task-new-ws2"
                )
                self.assertEqual(new_exec["session_owner"]["account_id"], next_acct)
                self.assertTrue(
                    _wait_until(
                        lambda: any(
                            r["path"] == "/cancel" and r["body"] == {"task_id": "", "reason": "ws_disconnected"}
                            for r in self.bridge.captured
                        )
                    )
                )

    def test_reconnect_inflight_durable_non_cu_preserves_outbox_without_polluting_new_ws(self) -> None:
        rt, _ = self._make_stub_runtime("acct-durable")
        stop = self._make_fast_reconnect_stop_event()

        inflight_entered = threading.Event()
        release_inflight = threading.Event()
        ws1_connected = threading.Event()
        ws2_connected = threading.Event()
        conn_count = {"n": 0}

        def on_connected() -> None:
            conn_count["n"] += 1
            if conn_count["n"] == 1:
                ws1_connected.set()
            elif conn_count["n"] == 2:
                ws2_connected.set()

        def fake_non_cu_tool(send_chunk, tid, _tname, _args, send_meta=None, _conv_id=""):
            if tid == "task-durable-1":
                inflight_entered.set()
                release_inflight.wait(timeout=5.0)
                send_chunk("late-stdout")
                if send_meta:
                    send_meta({"elapsed": 1})
                return {"ok": True, "stdout": "done"}
            return {"ok": True, "fresh": True}

        fake_outbox = mock.MagicMock()
        fake_outbox.iter_pending.return_value = []
        fake_outbox.prune_old.return_value = 0

        ws1 = _FakeWs([
            {
                "type": "run_tool",
                "task_id": "task-durable-1",
                "tool_name": "local_exec_command",
                "conversation_id": "conv-dur",
                "arguments": {"command": "echo hi"},
            },
        ])
        ws2 = _FakeWs([])

        t, pools = self._run_ws_sequence(
            [ws1, ws2],
            user_id="acct-durable",
            get_connection_config=rt._executor_connection_config,
            on_connected=on_connected,
            on_run_tool=fake_non_cu_tool,
            fake_outbox=fake_outbox,
            stop_event=stop,
        )
        try:
            self.assertTrue(ws1_connected.wait(timeout=3.0))
            self.assertTrue(inflight_entered.wait(timeout=3.0))
            ws1_pools = list(pools)

            ws1.push_frame(None)
            self.assertTrue(ws2_connected.wait(timeout=3.0))

            release_inflight.set()
            for p in ws1_pools:
                p.shutdown(wait=True)

            ws2.push_frame({
                "type": "run_tool",
                "task_id": "task-durable-2",
                "tool_name": "local_exec_command",
                "conversation_id": "conv-dur",
                "arguments": {"command": "echo ok"},
            })
            self.assertTrue(
                _wait_until(
                    lambda: any(m.get("type") == "result" and m.get("task_id") == "task-durable-2" for m in ws2.sent)
                )
            )
        finally:
            release_inflight.set()
            stop.set()
            ws1.close()
            ws2.close()
            t.join(timeout=3.0)

        # Durable outbox contract preserved: task-durable-1 was persisted via outbox.put, NOT marked sent,
        # and NONE of its late stream/result frames leaked onto ws2.
        put_tids = [call.args[0] for call in fake_outbox.put.call_args_list]
        mark_sent_tids = [call.args[0] for call in fake_outbox.mark_sent.call_args_list]
        self.assertIn("task-durable-1", put_tids)
        self.assertNotIn("task-durable-1", mark_sent_tids)
        self.assertEqual([m for m in ws2.sent if m.get("task_id") == "task-durable-1"], [])
        self.assertFalse(ws2.aborted)

    def test_run_id_length_boundaries_and_owner_and_visual_id_strictness(self) -> None:
        rt, _ = self._make_stub_runtime("acct-bound")
        rid_128 = "a" * 128
        rid_129 = "b" * 129
        rid_256 = "c" * 256
        rid_257 = "d" * 257

        # 1. End-to-end via real ExecutorRemote.run_ws_loop -> RuntimeService -> computer_use_bridge (/exec & /visual-clear)
        frames: list[dict] = []
        for label, rid in (
            ("len128", rid_128),
            ("len129", rid_129),
            ("len256", rid_256),
            ("len257", rid_257),
            ("cr", "run\rbad"),
            ("lf", "run\nbad"),
            ("nul", "run\x00bad"),
        ):
            frames.append({
                "type": "run_tool",
                "task_id": f"exec-{label}",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-bound",
                "run_id": rid,
                "computer_use_visual_id": VALID_VISUAL_ID,
                "arguments": {"run_id": "forged-from-args"},
            })
            frames.append({
                "type": "computer_use_visual_clear",
                "clear_id": f"clear-{label}",
                "conversation_id": "conv-bound",
                "run_id": rid,
                "computer_use_visual_id": VALID_VISUAL_ID,
                "reason": "run_done",
            })

        # Also verify session_owner (129 chars) and visual_id format restrictions remain strict (zero HTTP on clear)
        frames.append({
            "type": "computer_use_visual_clear",
            "clear_id": "clear-conv-129",
            "conversation_id": "c" * 129,
            "run_id": rid_129,
            "computer_use_visual_id": VALID_VISUAL_ID,
            "reason": "run_done",
        })
        for bad_label, bad_vid in (
            ("upper", VALID_VISUAL_ID.upper()),
            ("short31", "a" * 31),
            ("long33", "a" * 33),
            ("nonhex", "g" * 32),
            ("padded", f" {VALID_VISUAL_ID}"),
        ):
            frames.append({
                "type": "run_tool",
                "task_id": f"exec-vid-{bad_label}",
                "tool_name": "local_computer_screen_info",
                "conversation_id": "conv-bound",
                "run_id": rid_129,
                "computer_use_visual_id": bad_vid,
                "arguments": {},
            })
            frames.append({
                "type": "computer_use_visual_clear",
                "clear_id": f"clear-vid-{bad_label}",
                "conversation_id": "conv-bound",
                "run_id": rid_129,
                "computer_use_visual_id": bad_vid,
                "reason": "run_done",
            })

        expected_results = sum(1 for f in frames if f["type"] == "run_tool")
        expected_acks = sum(1 for f in frames if f["type"] == "computer_use_visual_clear")

        stop = threading.Event()
        fake_ws = _FakeWs(frames)
        t = self._run_ws_once(
            fake_ws,
            user_id="acct-bound",
            on_run_tool=rt._handle_ws_run_tool,
            on_computer_use_visual_clear=rt._handle_ws_computer_use_visual_clear,
            stop_event=stop,
        )
        ok = _wait_until(
            lambda: (
                len([m for m in fake_ws.sent if m.get("type") == "result"]) >= expected_results
                and len([m for m in fake_ws.sent if m.get("type") == "computer_use_visual_clear_ack"]) >= expected_acks
            )
        )
        stop.set()
        fake_ws.close()
        t.join(timeout=3.0)
        self.assertTrue(ok)

        exec_by_tid = {
            r["body"]["task_id"]: r["body"]
            for r in self.bridge.captured
            if r["path"] == "/exec"
        }
        clear_reqs = [r["body"] for r in self.bridge.captured if r["path"] == "/visual-clear"]
        acks = {
            m["clear_id"]: m["ok"]
            for m in fake_ws.sent
            if m.get("type") == "computer_use_visual_clear_ack"
        }

        # Accepted run_id lengths: 128, 129, 256 -> present on BOTH /exec and /visual-clear
        for label, rid in (("len128", rid_128), ("len129", rid_129), ("len256", rid_256)):
            self.assertEqual(exec_by_tid[f"exec-{label}"].get("run_id"), rid)
            self.assertEqual(exec_by_tid[f"exec-{label}"].get("computer_use_visual_id"), VALID_VISUAL_ID)
            self.assertIs(acks[f"clear-{label}"], True)

        # Rejected run_id: 257 and CR/LF/NUL -> omitted on /exec, fail-closed zero-HTTP on /visual-clear
        for label in ("len257", "cr", "lf", "nul"):
            self.assertNotIn("run_id", exec_by_tid[f"exec-{label}"])
            self.assertEqual(exec_by_tid[f"exec-{label}"].get("computer_use_visual_id"), VALID_VISUAL_ID)
            self.assertIs(acks[f"clear-{label}"], False)

        # Malformed visual_ids -> omitted on /exec (while valid 129-char run_id still forwarded), fail-closed on clear
        for bad_label in ("upper", "short31", "long33", "nonhex", "padded"):
            self.assertEqual(exec_by_tid[f"exec-vid-{bad_label}"].get("run_id"), rid_129)
            self.assertNotIn("computer_use_visual_id", exec_by_tid[f"exec-vid-{bad_label}"])
            self.assertIs(acks[f"clear-vid-{bad_label}"], False)

        # Oversized conversation_id (129) rejected on clear with zero HTTP
        self.assertIs(acks["clear-conv-129"], False)
        self.assertEqual({r["run_id"] for r in clear_reqs}, {rid_128, rid_129, rid_256})
        self.assertEqual(len(clear_reqs), 3)

        # 2. Direct bridge assertions: user_id 129 rejected (zero HTTP), reason 129 dropped (not widened)
        before_count = len(self.bridge.captured)
        res_u129 = computer_use_bridge.clear_computer_use_visual(
            conversation_id="conv-bound",
            user_id="u" * 129,
            run_id=rid_256,
            computer_use_visual_id=VALID_VISUAL_ID,
            reason="run_done",
        )
        self.assertEqual(res_u129, {"ok": False, "error_code": "invalid_session_owner"})
        self.assertEqual(len(self.bridge.captured), before_count)

        res_r129 = computer_use_bridge.clear_computer_use_visual(
            conversation_id="conv-bound",
            user_id="acct-bound",
            run_id=rid_256,
            computer_use_visual_id=VALID_VISUAL_ID,
            reason="x" * 129,
        )
        self.assertEqual(res_r129, {"ok": True, "cleared": True})
        self.assertNotIn("reason", self.bridge.captured[-1]["body"])
        self.assertEqual(self.bridge.captured[-1]["body"]["run_id"], rid_256)


if __name__ == "__main__":
    unittest.main()
