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


def test_core_server_maps_real_upstream_tcp_rst_to_502_for_get_and_post(monkeypatch):
    """Real TCP RST (SO_LINGER 1,0 -> ConnectionResetError) from upstream through real
    ClientRemote + http.request_json + server.py build_handler must return HTTP 502 JSON
    (never 500 on GET and never silent loopback drop on POST) with strictly 1 upstream attempt."""
    import socket
    import struct
    import sys

    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: False)

    upstream_hits = []
    stop_flag = {"stop": False}
    linger_fmt = "HH" if sys.platform == "win32" else "ii"

    rst_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    rst_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    rst_sock.bind(("127.0.0.1", 0))
    rst_sock.listen(8)
    rst_sock.settimeout(0.2)
    rst_port = rst_sock.getsockname()[1]

    def serve_rst():
        while not stop_flag["stop"]:
            try:
                conn, _addr = rst_sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            try:
                conn.settimeout(1.0)
                buf = b""
                while b"\r\n\r\n" not in buf:
                    chunk = conn.recv(4096)
                    if not chunk:
                        break
                    buf += chunk
                if buf:
                    header_bytes, body_bytes = buf.split(b"\r\n\r\n", 1) if b"\r\n\r\n" in buf else (buf, b"")
                    header_text = header_bytes.decode("latin1", errors="replace")
                    first_line = header_text.split("\r\n", 1)[0]
                    upstream_hits.append(first_line)
                    content_length = 0
                    for line in header_text.split("\r\n")[1:]:
                        if line.lower().startswith("content-length:"):
                            content_length = int(line.split(":", 1)[1].strip())
                            break
                    while len(body_bytes) < content_length:
                        chunk = conn.recv(4096)
                        if not chunk:
                            break
                        body_bytes += chunk
                conn.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack(linger_fmt, 1, 0))
            finally:
                try:
                    conn.close()
                except OSError:
                    pass

    rst_thread = Thread(target=serve_rst, daemon=True)
    rst_thread.start()

    remote = ClientRemote()
    upstream_base = f"http://127.0.0.1:{rst_port}"

    class RealUpstreamService:
        def get_conversation(self, conv_id, messages_limit=None, mark_read=True, timeout=None):
            return remote.get_conversation(
                base_url=upstream_base,
                access_token="tok-rst",
                device_id="dev-rst",
                conversation_id=conv_id,
                messages_limit=messages_limit or 60,
                mark_read=mark_read,
                timeout=timeout or 2.0,
            )

        def set_conversation_title(self, payload):
            return http.request_json(
                method="POST",
                base_url=upstream_base,
                path=f"/api/conversations/{payload['conversation_id']}/title",
                payload={"title": payload["title"]},
                timeout=2.0,
            )

    direct_open = build_opener(ProxyHandler({})).open
    handler_cls = build_handler(RealUpstreamService(), request_shutdown=lambda: None, identity={"pid": 1})
    with ThreadingHTTPServer(("127.0.0.1", 0), handler_cls) as server:
        server_thread = Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        core_base = f"http://127.0.0.1:{server.server_port}"
        try:
            # 1. GET hitting real TCP RST -> HTTP 502 JSON (not 500), 1 upstream hit
            with pytest.raises(HTTPError) as get_err:
                direct_open(f"{core_base}/core/chat/conversations/conv-rst?mark_read=false", timeout=3.0)
            assert get_err.value.code == 502
            get_body = json.loads(get_err.value.read().decode("utf-8"))
            assert "Remote server connection interrupted" in get_body["error"]
            assert len(upstream_hits) == 1

            # 2. POST hitting real TCP RST -> HTTP 502 JSON (never silent loopback disconnect!), 1 upstream hit
            req = Request(
                f"{core_base}/core/chat/conversations/conv-rst/title",
                data=json.dumps({"title": "RST Title"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with pytest.raises(HTTPError) as post_err:
                direct_open(req, timeout=3.0)
            assert post_err.value.code == 502
            post_body = json.loads(post_err.value.read().decode("utf-8"))
            assert "Remote server connection interrupted" in post_body["error"]
            assert len(upstream_hits) == 2
        finally:
            server.shutdown()
            server_thread.join(timeout=2.0)
            stop_flag["stop"] = True
            rst_sock.close()
            rst_thread.join(timeout=2.0)
