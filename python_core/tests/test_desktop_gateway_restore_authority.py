"""Real loopback TLS + DesktopGateway tests for /api/cobrowser/restore-authority.

Exercises the real DesktopGateway HTTP server (no mocked handler) against a
real loopback TLS upstream server. Never touches production Core or user data,
and never deletes any files or directories.
"""
from __future__ import annotations

from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import ssl
import subprocess
import tempfile
import threading
from pathlib import Path

import pytest

from python_core.shared import network_policy as policy
from python_core.shared.service.desktop_gateway import DesktopGateway, upstream_url


@pytest.fixture
def real_gateway(monkeypatch):
    # Preserve isolated temp directory (do not delete artifacts).
    probe_dir = Path(tempfile.mkdtemp(prefix="flops-gw-restore-auth-"))
    key = probe_dir / "upstream.key"
    cert = probe_dir / "upstream.crt"
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(key), "-out", str(cert), "-days", "1",
            "-subj", "/CN=" + policy._PRIMARY,
            "-addext", f"subjectAltName=DNS:{policy._PRIMARY},DNS:{policy._RELAY}",
        ],
        check=True,
        capture_output=True,
    )
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    monkeypatch.setattr(policy, "_effective", True)
    monkeypatch.setattr(policy, "_error", None)

    upstream_hits: list[dict] = []
    upstream_mode = {"old_server_404": False, "storage_503": False}

    class UpstreamHandler(BaseHTTPRequestHandler):
        def _handle(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length else b""
            auth = self.headers.get("Authorization", "")
            upstream_hits.append({
                "method": self.command,
                "path": self.path,
                "authorization": auth,
                "body": body.decode("utf-8", errors="replace"),
            })
            if self.path.startswith("/api/cobrowser/restore-authority"):
                if auth == "Bearer expired-token":
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "Token expired"}).encode())
                    return
                if auth == "Bearer forbidden-user-token":
                    self.send_response(403)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "Forbidden conversation"}).encode())
                    return
                if auth != "Bearer valid-token":
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "Unauthorized"}).encode())
                    return
                if upstream_mode["old_server_404"]:
                    self.send_response(404)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "Not Found"}).encode())
                    return
                if upstream_mode["storage_503"]:
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "cobrowser storage unavailable"}).encode())
                    return
                if "conversation_id=" not in self.path:
                    self.send_response(422)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    self.wfile.write(json.dumps({"detail": "conversation_id required"}).encode())
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(json.dumps({
                    "ok": True,
                    "storage_verified": True,
                    "shared_tabs": [{"shared_tab_id": "stab-1", "generation": 2}],
                    "windows": [],
                    "echo_path": self.path,
                }).encode())
                return

            if self.path == "/api/cobrowser/shared_tabs/close" and self.command == "POST":
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"ok": True, "route": "shared_tabs_close"}).encode())
                return

            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"detail": "Not Found"}).encode())

        do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), UpstreamHandler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(cert), str(key))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    orig_getaddrinfo = socket.getaddrinfo

    def resolve_local(host, port, *args, **kwargs):
        if host in (policy._PRIMARY, policy._RELAY):
            return orig_getaddrinfo("127.0.0.1", server.server_port, *args, **kwargs)
        return orig_getaddrinfo(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", resolve_local)
    gateway = DesktopGateway()
    try:
        yield gateway, upstream_hits, upstream_mode
    finally:
        gateway.stop()
        server.shutdown()
        server.server_close()


def _raw_http(port: int, method: str, target: str, headers: dict[str, str] | None = None, body: bytes | None = None):
    conn = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        conn.request(method, target, body=body, headers=headers or {})
        resp = conn.getresponse()
        raw = resp.read()
        return resp.status, dict(resp.getheaders()), raw
    finally:
        conn.close()


def test_restore_authority_exact_path_and_query_allowed(real_gateway):
    gateway, hits, _mode = real_gateway
    base_headers = {
        "X-Flops-Desktop-Gateway": gateway.ticket,
        "Authorization": "Bearer valid-token",
    }

    # Exact path with query string (must preserve upstream Cache-Control: no-store)
    status, resp_hdrs, raw = _raw_http(
        gateway.http_port, "GET", "/api/cobrowser/restore-authority?conversation_id=conv-123", base_headers
    )
    assert status == 200
    assert {k.lower(): v for k, v in resp_hdrs.items()}.get("cache-control") == "no-store"
    payload = json.loads(raw)
    assert payload["ok"] is True
    assert payload["storage_verified"] is True
    assert payload["echo_path"] == "/api/cobrowser/restore-authority?conversation_id=conv-123"
    assert hits[-1]["method"] == "GET"
    assert hits[-1]["path"] == "/api/cobrowser/restore-authority?conversation_id=conv-123"
    assert hits[-1]["authorization"] == "Bearer valid-token"

    # URL-encoded query value preserved verbatim
    encoded_target = "/api/cobrowser/restore-authority?conversation_id=conv%2Fspecial%201"
    status, _hdrs, raw = _raw_http(gateway.http_port, "GET", encoded_target, base_headers)
    assert status == 200
    assert json.loads(raw)["echo_path"] == encoded_target
    assert hits[-1]["path"] == encoded_target

    # Exact path without query reaches upstream (which enforces required query param -> 422)
    status, _hdrs, _raw = _raw_http(gateway.http_port, "GET", "/api/cobrowser/restore-authority", base_headers)
    assert status == 422
    assert hits[-1]["path"] == "/api/cobrowser/restore-authority"


def test_restore_authority_rejects_near_match_extra_and_arbitrary_paths(real_gateway):
    gateway, hits, _mode = real_gateway
    headers = {
        "X-Flops-Desktop-Gateway": gateway.ticket,
        "Authorization": "Bearer valid-token",
    }
    bad_targets = [
        "/api/cobrowser/restore-authority/",
        "/api/cobrowser/restore-authority/extra",
        "/api/cobrowser/restore-authority2",
        "/api/cobrowser/restore-authority-v2",
        "/api/cobrowser/restore-authority%2fextra",
        "/api/cobrowser/restore-authority/../shared_tabs",
        "/api/cobrowser/restore-authority/..",
        "/api/cobrowser/restore-authority?conversation_id=conv-1#frag",
        "/api/cobrowser/bookmarks",
        "/api/cobrowser/other",
    ]
    before = len(hits)
    for target in bad_targets:
        status, _hdrs, _raw = _raw_http(gateway.http_port, "GET", target, headers)
        assert status == 400, f"expected 400 for {target}, got {status}"
    assert len(hits) == before, "disallowed paths must never reach upstream"

    # Must never be allowed on WebSocket route either
    with pytest.raises(ValueError):
        upstream_url("/api/cobrowser/restore-authority", ws=True)


def test_restore_authority_enforces_get_only_and_auth_and_privilege_checks(real_gateway):
    gateway, hits, _mode = real_gateway
    valid_headers = {
        "X-Flops-Desktop-Gateway": gateway.ticket,
        "Authorization": "Bearer valid-token",
    }
    before = len(hits)

    # Wrong HTTP methods rejected at gateway with 405 + Allow: GET (0 upstream hits)
    for method in ("POST", "PUT", "PATCH", "DELETE", "HEAD"):
        body = b'{"x":1}' if method in ("POST", "PUT", "PATCH") else None
        status, resp_hdrs, _raw = _raw_http(
            gateway.http_port,
            method,
            "/api/cobrowser/restore-authority?conversation_id=conv-1",
            valid_headers,
            body=body,
        )
        assert status == 405, f"expected 405 for {method}, got {status}"
        lower_hdrs = {k.lower(): v for k, v in resp_hdrs.items()}
        assert lower_hdrs.get("allow") == "GET"

    # Preflight OPTIONS advertises only GET
    status, resp_hdrs, _raw = _raw_http(
        gateway.http_port,
        "OPTIONS",
        "/api/cobrowser/restore-authority?conversation_id=conv-1",
        {"Origin": "http://localhost:4000", "Access-Control-Request-Headers": "authorization, x-flops-desktop-gateway"},
    )
    assert status == 204
    lower_hdrs = {k.lower(): v for k, v in resp_hdrs.items()}
    assert lower_hdrs.get("access-control-allow-methods") == "GET"

    # Missing / wrong gateway ticket or disallowed Origin -> 403 (0 upstream hits)
    for hdrs in (
        {"Authorization": "Bearer valid-token"},
        {"X-Flops-Desktop-Gateway": "wrong-ticket", "Authorization": "Bearer valid-token"},
        {"X-Flops-Desktop-Gateway": gateway.ticket, "Origin": "https://evil.example", "Authorization": "Bearer valid-token"},
    ):
        status, _hdrs, _raw = _raw_http(
            gateway.http_port, "GET", "/api/cobrowser/restore-authority?conversation_id=conv-1", hdrs
        )
        assert status == 403

    # Missing or non-Bearer Authorization -> 401 at gateway (0 upstream hits)
    for bad_auth in (None, "", "Basic dXNlcjpwYXNz", "Bearer ", "Bearer a b"):
        hdrs = {"X-Flops-Desktop-Gateway": gateway.ticket}
        if bad_auth is not None:
            hdrs["Authorization"] = bad_auth
        status, _hdrs, _raw = _raw_http(
            gateway.http_port, "GET", "/api/cobrowser/restore-authority?conversation_id=conv-1", hdrs
        )
        assert status == 401, f"expected 401 for auth={bad_auth!r}, got {status}"

    assert len(hits) == before, "gateway-blocked requests must never reach upstream"

    # Upstream auth & permission errors (401 expired, 403 wrong user) pass through verbatim with Cache-Control: no-store
    status, resp_hdrs, _raw = _raw_http(
        gateway.http_port,
        "GET",
        "/api/cobrowser/restore-authority?conversation_id=conv-1",
        {"X-Flops-Desktop-Gateway": gateway.ticket, "Authorization": "Bearer expired-token"},
    )
    assert status == 401
    assert {k.lower(): v for k, v in resp_hdrs.items()}.get("cache-control") == "no-store"

    status, resp_hdrs, _raw = _raw_http(
        gateway.http_port,
        "GET",
        "/api/cobrowser/restore-authority?conversation_id=conv-1",
        {"X-Flops-Desktop-Gateway": gateway.ticket, "Authorization": "Bearer forbidden-user-token"},
    )
    assert status == 403
    assert {k.lower(): v for k, v in resp_hdrs.items()}.get("cache-control") == "no-store"


def test_restore_authority_old_server_404_and_existing_cobrowser_routes_preserved(real_gateway):
    gateway, hits, mode = real_gateway
    mode["old_server_404"] = True
    headers = {
        "X-Flops-Desktop-Gateway": gateway.ticket,
        "Authorization": "Bearer valid-token",
    }

    # Old server returns 404 -> gateway passes 404 & Cache-Control: no-store verbatim
    status, resp_hdrs, raw = _raw_http(
        gateway.http_port, "GET", "/api/cobrowser/restore-authority?conversation_id=conv-old", headers
    )
    assert status == 404
    assert {k.lower(): v for k, v in resp_hdrs.items()}.get("cache-control") == "no-store"
    assert json.loads(raw)["detail"] == "Not Found"

    # Storage failure 503 -> gateway passes 503 & Cache-Control: no-store verbatim
    mode["old_server_404"] = False
    mode["storage_503"] = True
    status, resp_hdrs, raw = _raw_http(
        gateway.http_port, "GET", "/api/cobrowser/restore-authority?conversation_id=conv-old", headers
    )
    assert status == 503
    assert {k.lower(): v for k, v in resp_hdrs.items()}.get("cache-control") == "no-store"
    assert json.loads(raw)["detail"] == "cobrowser storage unavailable"
    mode["storage_503"] = False

    # Existing CoBrowser POST route remains unaffected
    status, _hdrs, raw = _raw_http(
        gateway.http_port,
        "POST",
        "/api/cobrowser/shared_tabs/close",
        {**headers, "Content-Type": "application/json"},
        body=b'{"conversation_id":"conv-old"}',
    )
    assert status == 200
    assert json.loads(raw)["route"] == "shared_tabs_close"
    assert hits[-1]["method"] == "POST"
