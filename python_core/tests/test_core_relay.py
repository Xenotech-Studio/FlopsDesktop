"""Exercise the actual HTTP, SRP and WSS clients against loopback TLS endpoints."""
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import socket
import ssl
import subprocess
import sys
import threading
import urllib.error

import pytest
from srptools import SRPContext, SRPServerSession
import websocket

from python_cli import flops_cli
from python_core.client import srp_client
from python_core.executor.member_proxy import member_status
from python_core.shared.service.runtime_service import _http_post_chunks_streaming
from types import SimpleNamespace
from python_core.shared import network_policy as policy
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.http import request_json, request_multipart

PRIMARY = "https://" + policy._PRIMARY
RELAY = policy._RELAY


@pytest.fixture
def endpoints(tmp_path, monkeypatch):
    key, cert = tmp_path / "key.pem", tmp_path / "cert.pem"
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key),
        "-out", str(cert), "-days", "1", "-subj", "/CN=" + policy._PRIMARY,
        "-addext", f"subjectAltName=DNS:{policy._PRIMARY},DNS:{RELAY}",
    ], check=True, capture_output=True)
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    monkeypatch.setattr(policy, "_effective", True)
    monkeypatch.setattr(policy, "_error", None)
    policy.reset_route_cache()
    attempts, requests = [], []
    state = {"failure": None}

    salt = "1234567890123456"
    password = srp_client._derive_srp_password("fixture-password", salt)
    ctx = SRPContext("fixture-user", password, prime=srp_client.SRP_PRIME,
                     generator=srp_client.SRP_GEN, hash_func=srp_client.SRP_HASH)
    verifier = ctx.get_common_password_verifier(ctx.get_common_password_hash(int(salt, 16)))
    server_session = SRPServerSession(ctx, format(verifier, "x"))

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.do_POST()

        def do_POST(self):
            data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            host = self.headers["Host"]
            requests.append((host, self.path, self.headers.get("Authorization"), data))
            if self.path == "/api/cli/install":
                script = b"exit 17\n"
                self.send_response(200)
                self.send_header("Content-Length", str(len(script)))
                self.end_headers()
                self.wfile.write(script)
                return
            if self.path == "/disconnect":
                return
            if self.path == "/redirect":
                self.send_response(302)
                self.send_header("Location", f"http://{RELAY}/plain")
                self.end_headers()
                return
            if self.path == "/ws":
                digest = hashlib.sha1((self.headers["Sec-WebSocket-Key"] +
                                       "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", base64.b64encode(digest).decode())
                self.end_headers()
                return
            response = {"host": host}
            if self.path == "/api/member-proxy/v1/status":
                assert self.headers["Authorization"] == "Bearer fixture-token"
                response = {"eligible": True, "configured": True}
            if self.path.endswith("/challenge"):
                assert json.loads(data) == {"id": "fixture-user"}
                response = {"salt": salt, "B": server_session.public, "session_id": "fixture"}
            if self.path.endswith("/proof"):
                body = json.loads(data)
                assert body["session_id"] == "fixture"
                server_session.process(body["A"], salt)
                assert server_session.key_proof.decode() == body["M1"]
                response = {"M2": server_session.key_proof_hash.decode(), "access_token": "fixture-token"}
            status = int(self.path[1:]) if self.path[1:].isdigit() else 200
            self.send_response(status)
            self.end_headers()
            self.wfile.write(json.dumps(response).encode())

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()

    resolve = socket.getaddrinfo

    def resolve_local(host, port, *args, **kwargs):
        if host in (policy._PRIMARY, RELAY):
            attempts.append(host)
            if host == policy._PRIMARY and state["failure"] == "dns":
                raise socket.gaierror(socket.EAI_NONAME, "injected DNS failure")
            port = state["refused_port"] if host == policy._PRIMARY and state["failure"] == "tcp" else server.server_port
            host = "127.0.0.1"
        return resolve(host, port, *args, **kwargs)

    # Reserve a bound socket without listening so the TCP refusal is deterministic.
    with socket.socket() as refused:
        refused.bind(("127.0.0.1", 0))
        state["refused_port"] = refused.getsockname()[1]
        monkeypatch.setattr(socket, "getaddrinfo", resolve_local)
        try:
            yield state, attempts, requests
        finally:
            policy.reset_route_cache()
            server.shutdown()
            server.server_close()


def test_primary_only_and_status_tls_and_no_replay(endpoints, monkeypatch):
    _, attempts, requests = endpoints
    assert request_json(method="GET", base_url=PRIMARY, path="/ok") == {"host": policy._PRIMARY}
    for status in (401, 403, 503, 302):
        with pytest.raises(RuntimeErrorResponse) as failure:
            request_json(method="GET", base_url=PRIMARY, path="/redirect" if status == 302 else f"/{status}")
        assert failure.value.status_code == status
    with pytest.raises(websocket.WebSocketBadStatusException):
        policy.connect_websocket("wss://" + policy._PRIMARY + "/403", timeout=2)
    with pytest.raises(ConnectionError):
        request_json(method="POST", base_url=PRIMARY, path="/disconnect", payload={"mutation": True})
    monkeypatch.delenv("SSL_CERT_FILE")
    with pytest.raises(urllib.error.URLError, match="CERTIFICATE_VERIFY_FAILED"):
        policy.open_business(PRIMARY + "/untrusted", timeout=2)
    assert all(host == policy._PRIMARY for host in attempts)
    assert sum(path == "/disconnect" for _, path, _, _ in requests) == 1


@pytest.mark.parametrize("failure", ["dns", "tcp"])
def test_relay_with_concurrent_authenticated_requests_and_ws(endpoints, failure):
    state, attempts, requests = endpoints
    state["failure"] = failure

    def post(number):
        return request_json(method="POST", base_url=PRIMARY, path=f"/post/{number}",
                            payload={"number": number}, token="fixture-token")

    with ThreadPoolExecutor(max_workers=4) as pool:
        assert list(pool.map(post, range(8))) == [{"host": RELAY}] * 8
    primary_after_batch = attempts.count(policy._PRIMARY)
    assert 1 <= primary_after_batch <= 4
    assert attempts.count(RELAY) == 8
    assert sorted(requests) == [
        (RELAY, f"/post/{i}", "Bearer fixture-token", json.dumps({"number": i}).encode()) for i in range(8)
    ]
    assert request_multipart(base_url=PRIMARY, path="/upload", file_bytes=b"test",
                             token="fixture-token") == {"host": RELAY}
    status, body = _http_post_chunks_streaming(
        PRIMARY + "/streaming-upload", iter([b"one", b"two"]), 6, {}, 2, None,
    )
    assert status == 200 and json.loads(body) == {"host": RELAY}
    assert requests[-1] == (RELAY, "/streaming-upload", None, b"onetwo")
    fixture_session = SimpleNamespace(server_base_url=PRIMARY, access_token="fixture-token")
    assert member_status(fixture_session) == (True, True)
    assert requests[-1][:2] == (RELAY, "/api/member-proxy/v1/status")
    ws = policy.connect_websocket("wss://" + policy._PRIMARY + "/ws", timeout=2)
    assert ws.getstatus() == 101
    ws.close(timeout=0)
    assert requests[-1][:2] == (RELAY, "/ws")
    before_login = len(requests)
    session = srp_client.srp_login(base_url=PRIMARY, user_id="fixture-user", password="fixture-password",
                                   device_name="fixture", device_id="fixture")
    assert session["access_token"] == "fixture-token"
    assert [hit[0:2] for hit in requests[before_login:before_login + 2]] == [
        (RELAY, "/api/srp/login/challenge"), (RELAY, "/api/srp/login/proof"),
    ]
    # All follow-up HTTP/streaming/WS/SRP requests reused the cached relay route without retrying primary.
    assert attempts.count(policy._PRIMARY) == primary_after_batch


@pytest.mark.skipif(sys.platform.startswith("win"), reason="test executes the Bash launcher")
def test_cli_upgrade_fetches_fallback_script_and_returns_real_exit_status(endpoints, monkeypatch):
    state, _, requests = endpoints
    state["failure"] = "dns"
    monkeypatch.setenv("no_proxy", "*")
    monkeypatch.delenv("FLOPS_SERVER_URL", raising=False)
    assert flops_cli.run_upgrade() == 17
    assert requests[-1][:2] == (RELAY, "/api/cli/install")


def test_update_hint_uses_the_cli_upgrade_entrypoint(monkeypatch, capsys):
    monkeypatch.setattr(flops_cli, "_fetch_latest_cli_meta", lambda **kwargs: {"version": "2.0.0"})
    monkeypatch.setattr(flops_cli, "_local_cli_version", lambda: "1.0.0")
    monkeypatch.delenv("FLOPS_CLI_NO_UPDATE_PROMPT", raising=False)
    flops_cli._maybe_prompt_self_update(interactive=False)
    assert "flops update" in capsys.readouterr().err
