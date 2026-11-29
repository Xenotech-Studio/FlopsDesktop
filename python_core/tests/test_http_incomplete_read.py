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
