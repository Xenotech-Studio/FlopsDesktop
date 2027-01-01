import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import StringIO
from threading import Thread

import pytest

from python_core.shared import http
from python_core.shared.config import RuntimeErrorResponse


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


@pytest.mark.parametrize(
    ("method", "recover", "expected_requests"),
    [
        ("GET", True, 2),
        ("GET", False, 2),
        ("POST", False, 1),
    ],
)
def test_remote_disconnected_retries_only_safe_bodyless_get(monkeypatch, method, recover, expected_requests):
    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: False)
    payload = {"ok": True, "conversation": {"id": "conv-1", "messages": []}}
    body = json.dumps(payload).encode("utf-8")
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def reply(self):
            requests.append(self.command)
            if recover and len(requests) == 2:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                # Close socket without sending any HTTP status line -> RemoteDisconnected
                self.close_connection = True

        do_GET = do_POST = reply

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            kwargs = {
                "method": method,
                "base_url": f"http://127.0.0.1:{server.server_port}",
                "path": "/fixture",
                "timeout": 2.0,
                **({"payload": {"write": True}} if method == "POST" else {}),
            }
            if recover:
                assert http.request_json(**kwargs) == payload
            elif method == "POST":
                with pytest.raises(ConnectionError):
                    http.request_json(**kwargs)
            else:
                with pytest.raises(RuntimeErrorResponse, match="Remote server connection interrupted") as error:
                    http.request_json(**kwargs)
                assert error.value.status_code == 502
            assert requests == [method] * expected_requests
        finally:
            server.shutdown()
            thread.join()


def test_read_timeout_maps_to_504_without_retrying_in_http_layer(monkeypatch):
    import time

    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: False)
    requests = []

    class SlowHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.command)
            time.sleep(0.8)

    with ThreadingHTTPServer(("127.0.0.1", 0), SlowHandler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            with pytest.raises(RuntimeErrorResponse, match="Remote server timed out") as error:
                http.request_json(
                    method="GET",
                    base_url=f"http://127.0.0.1:{server.server_port}",
                    path="/slow",
                    timeout=0.25,
                )
            assert error.value.status_code == 504
            assert requests == ["GET"]
        finally:
            server.shutdown()
            thread.join()


@pytest.mark.parametrize("status_code", [401, 403, 404])
def test_permanent_http_errors_never_retry(monkeypatch, status_code):
    monkeypatch.setattr(http, "require_ready", lambda: None)
    monkeypatch.setattr(http, "_http_timing_enabled", lambda: False)
    requests = []

    class ErrorHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append(self.command)
            body = json.dumps({"detail": f"err-{status_code}"}).encode("utf-8")
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), ErrorHandler) as server:
        thread = Thread(target=server.serve_forever)
        thread.start()
        try:
            with pytest.raises(RuntimeErrorResponse) as error:
                http.request_json(
                    method="GET",
                    base_url=f"http://127.0.0.1:{server.server_port}",
                    path="/perm",
                    timeout=2.0,
                )
            assert error.value.status_code == status_code
            assert requests == ["GET"]
        finally:
            server.shutdown()
            thread.join()
