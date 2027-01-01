import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from threading import Thread
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import pytest

from python_core.client.remote import ClientRemote
from python_core.shared import http
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.service.server import build_handler


@pytest.mark.parametrize(
    ("method", "timed", "recover", "expected_requests"),
    [
        ("GET", False, True, 2),
        ("GET", True, True, 2),
        ("GET", False, False, 2),
        ("POST", False, False, 1),
    ],
)
def test_truncated_json_response(monkeypatch, method, timed, recover, expected_requests):
    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: timed)
    monkeypatch.setattr(http, "open", lambda *args, **kwargs: StringIO(), raising=False)
    payload = {"value": "x" * 150_000}
    body = json.dumps(payload).encode("utf-8")
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def reply(self):
            requests.append(self.command)
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body if recover and len(requests) == 2 else body[:65_351])

        do_GET = do_POST = reply

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            kwargs = {"method": method, "base_url": f"http://127.0.0.1:{server.server_port}", "path": "/fixture"}
            if recover:
                assert http.request_json(**kwargs) == payload
            else:
                with pytest.raises(RuntimeErrorResponse, match="Remote server response ended early") as error:
                    http.request_json(**kwargs)
                assert error.value.status_code == 502
            assert requests == [method] * expected_requests
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("mark_read", [True, False])
@pytest.mark.parametrize("fault", ["disconnect", "incomplete", "timeout", "401", "403", "404", "429", "503"])
def test_get_conversation_never_implicitly_retries_in_core_http(monkeypatch, mark_read, fault):
    """Core HTTP layer must make strictly 1 upstream attempt for get_conversation:
    - mark_read=True has side effects (clears unread) and must NEVER be replayed;
    - mark_read=False retries are owned exclusively by the caller (no 3x2=6 amplification)."""
    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: False)
    requests = []

    class FaultHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.path)
            if fault == "disconnect":
                self.close_connection = True
                return
            if fault == "incomplete":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "100")
                self.end_headers()
                self.wfile.write(b'{"trunc')
                return
            if fault == "timeout":
                time.sleep(1.3)
                return
            code = int(fault)
            body = json.dumps({"detail": f"err-{code}"}).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            return

    remote = ClientRemote()
    with ThreadingHTTPServer(("127.0.0.1", 0), FaultHandler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            call = lambda: remote.get_conversation(
                base_url=f"http://127.0.0.1:{server.server_port}",
                access_token="tok-fixture",
                device_id="dev-1",
                conversation_id="conv-1",
                messages_limit=60,
                mark_read=mark_read,
                timeout=1.0,
            )
            if fault == "disconnect":
                with pytest.raises(ConnectionError):
                    call()
            elif fault == "incomplete":
                with pytest.raises(RuntimeErrorResponse) as exc:
                    call()
                assert exc.value.status_code == 502
            elif fault == "timeout":
                with pytest.raises(RuntimeErrorResponse, match="Remote server timed out") as exc:
                    call()
                assert exc.value.status_code == 504
            else:
                with pytest.raises(RuntimeErrorResponse) as exc:
                    call()
                assert exc.value.status_code == int(fault)
            assert len(requests) == 1, f"Expected strictly 1 upstream attempt for mark_read={mark_read} fault={fault}"
        finally:
            server.shutdown()
            thread.join(timeout=2.0)


def test_core_server_maps_remote_disconnected_to_502_for_get_and_post_and_forwards_timeout_ms(monkeypatch):
    """Real server.py handler must map upstream RemoteDisconnected to 502 (not 500 or silent drop)
    on both GET and POST, and forward ?timeout_ms= into service.get_conversation."""
    import http.client as hc

    seen = []

    class FakeService:
        def get_conversation(self, conv_id, messages_limit=None, mark_read=True, timeout=None):
            seen.append(("get", conv_id, messages_limit, mark_read, timeout))
            if conv_id == "conv-disconnect":
                raise hc.RemoteDisconnected("Remote end closed connection without response")
            return {"ok": True, "conversation": {"id": conv_id, "messages": []}, "timeout_seen": timeout}

        def set_conversation_title(self, payload):
            seen.append(("post", payload))
            raise hc.RemoteDisconnected("Remote end closed connection without response")

    direct_open = build_opener(ProxyHandler({})).open
    handler_cls = build_handler(FakeService(), request_shutdown=lambda: None, identity={"pid": 1})
    with ThreadingHTTPServer(("127.0.0.1", 0), handler_cls) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            # 1. GET forwards timeout_ms=11000 -> timeout=11.0
            with direct_open(f"{base}/core/chat/conversations/conv-ok?messages_limit=60&mark_read=false&timeout_ms=11000", timeout=2.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                assert resp.status == 200
                assert data["timeout_seen"] == 11.0
            assert seen[0] == ("get", "conv-ok", 60, False, 11.0)

            # 2. GET RemoteDisconnected -> clean 502 JSON (not 500)
            with pytest.raises(HTTPError) as get_err:
                direct_open(f"{base}/core/chat/conversations/conv-disconnect?mark_read=false", timeout=2.0)
            assert get_err.value.code == 502
            get_body = json.loads(get_err.value.read().decode("utf-8"))
            assert "Remote server connection interrupted" in get_body["error"]

            # 3. POST RemoteDisconnected -> clean 502 JSON (not 500 and not silent socket close)
            req = Request(
                f"{base}/core/chat/conversations/conv-post/title",
                data=json.dumps({"title": "New Title"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with pytest.raises(HTTPError) as post_err:
                direct_open(req, timeout=2.0)
            assert post_err.value.code == 502
            post_body = json.loads(post_err.value.read().decode("utf-8"))
            assert "Remote server connection interrupted" in post_body["error"]
        finally:
            server.shutdown()
            thread.join(timeout=2.0)
