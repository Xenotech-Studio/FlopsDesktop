import json
import socket
import sys
import threading
from types import SimpleNamespace

import pytest
from websockets.sync.server import serve

from python_core.executor.member_proxy import MemberProxy, ProxyError, WINDOW, _relay_url, _target


@pytest.fixture
def relay():
    seen = []
    def handler(ws):
        hello = json.loads(ws.recv(timeout=5))
        seen.append(hello)
        if hello["host"] == "denied.example":
            ws.send(json.dumps({"type": "error", "code": "membership_required"}))
            return
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        while True:
            try:
                frame = ws.recv(timeout=5)
                if isinstance(frame, bytes):
                    ws.send(frame)
                    ws.send(json.dumps({"type": "credit", "bytes": len(frame) - 5}))
            except Exception:
                return
    server = serve(handler, "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield server, seen
    server.shutdown()
    thread.join(timeout=2)


def connect(port, host="example.test"):
    s = socket.create_connection(("127.0.0.1", port), timeout=3)
    s.sendall(f"CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n".encode())
    response = b""
    while not response.endswith(b"\r\n\r\n"):
        b = s.recv(1)
        if not b: break
        response += b
    return s, response


def test_fake_relay_multiple_connections_and_denial(relay):
    server, seen = relay
    session = SimpleNamespace(user_id="test", access_token="fake-token", device_id="fake-device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        a, response = connect(proxy.port)
        b, response2 = connect(proxy.port)
        assert b" 200 " in response and b" 200 " in response2
        a.sendall(b"first")
        b.sendall(b"second")
        assert a.recv(5) == b"first"
        assert b.recv(6) == b"second"
        denied, response3 = connect(proxy.port, "denied.example")
        assert b" 403 " in response3
        assert len(seen) == 3
        assert all(x["version"] == 1 and x["port"] == 443 for x in seen)
        a.close(); b.close(); denied.close()
    finally:
        proxy.close()


def test_validation_and_port_ownership():
    assert _relay_url("https://example.test").startswith("wss://")
    with pytest.raises(ProxyError): _relay_url("http://example.test")
    with pytest.raises(ProxyError): _target(b"CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\nOrigin: https://evil.test\r\n\r\n")
    first = MemberProxy(lambda: None, port=0)
    try:
        with pytest.raises(ProxyError): MemberProxy(lambda: None, port=first.port)
    finally:
        first.close()


def test_session_change_disconnects_existing_tunnel(relay):
    server, _ = relay
    session = SimpleNamespace(user_id="test", access_token="fake-one", device_id="device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    current = [session]
    proxy = MemberProxy(lambda: current[0], port=0)
    try:
        sock, response = connect(proxy.port)
        assert b" 200 " in response
        current[0] = SimpleNamespace(user_id="test", access_token="fake-two", device_id="device", server_base_url=session.server_base_url)
        assert sock.recv(1) == b""
        sock.close()
    finally:
        proxy.close()


def test_proxy_close_disconnects_tunnel(relay):
    server, _ = relay
    session = SimpleNamespace(user_id="test", access_token="fake", device_id="device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    sock, response = connect(proxy.port)
    assert b" 200 " in response
    proxy.close()
    assert sock.recv(1) == b""
    sock.close()


def test_window_replenishes_for_large_bidirectional_stream(relay):
    server, _ = relay
    session = SimpleNamespace(user_id="test", access_token="fake", device_id="device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        sock, response = connect(proxy.port)
        assert b" 200 " in response
        payload = b"abcdefgh" * 100000
        sender = threading.Thread(target=sock.sendall, args=(payload,))
        sender.start()
        result = bytearray()
        while len(result) < len(payload):
            part = sock.recv(65536)
            assert part
            result.extend(part)
        sender.join(timeout=3)
        assert not sender.is_alive() and result == payload
        sock.close()
    finally:
        proxy.close()


def test_credit_overflow_closes_tunnel():
    def handler(ws):
        ws.recv(timeout=5)
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        ws.send(json.dumps({"type": "credit", "bytes": WINDOW + 1}))
        try:
            ws.recv(timeout=2)
        except Exception:
            pass
    server = serve(handler, "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    session = SimpleNamespace(user_id="test", access_token="fake", device_id="device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        sock, response = connect(proxy.port)
        assert b" 200 " in response
        assert sock.recv(1) == b""
        sock.close()
    finally:
        proxy.close()
        server.shutdown()
        thread.join(timeout=2)


def test_wss_rejects_untrusted_certificate(tmp_path, monkeypatch):
    import datetime
    import ipaddress
    import ssl
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "127.0.0.1")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=1))
            .not_valid_after(now + datetime.timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = tmp_path / "cert.pem", tmp_path / "key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption()))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_path, key_path)
    seen = []
    def handler(ws):
        seen.append(json.loads(ws.recv(timeout=2)))
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        frame = ws.recv(timeout=2)
        ws.send(frame)
    server = serve(handler, "127.0.0.1", 0, ssl=context)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    session = SimpleNamespace(user_id="test", access_token="fake", device_id="device", server_base_url=f"https://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        sock, response = connect(proxy.port)
        assert b" 502 " in response
        assert not seen
        sock.close()
        monkeypatch.setenv("SSL_CERT_FILE", str(cert_path))
        sock, response = connect(proxy.port)
        assert b" 200 " in response
        sock.sendall(b"tls-check")
        assert sock.recv(9) == b"tls-check"
        assert seen[0]["type"] == "hello"
        sock.close()
    finally:
        proxy.close()
        server.shutdown()
        thread.join(timeout=2)


def test_upstream_stops_at_window_until_credit():
    reached = threading.Event()
    release = threading.Event()
    observed = []
    def handler(ws):
        ws.recv(timeout=5)
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        count = 0
        while count < WINDOW:
            frame = ws.recv(timeout=5)
            count += len(frame) - 5
        observed.append(count)
        reached.set()
        try:
            ws.recv(timeout=0.3)
            observed.append("overflow")
        except TimeoutError:
            pass
        release.wait(3)
        ws.send(json.dumps({"type": "credit", "bytes": WINDOW}))
        frame = ws.recv(timeout=3)
        observed.append(len(frame) - 5)
    server = serve(handler, "127.0.0.1", 0)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    session = SimpleNamespace(user_id="test", access_token="fake", device_id="device", server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        sock, response = connect(proxy.port)
        assert b" 200 " in response
        sock.sendall(b"x" * (WINDOW + 100))
        assert reached.wait(3)
        release.set()
        thread_wait = threading.Event()
        thread_wait.wait(0.7)
        assert observed == [WINDOW, 100]
        sock.close()
    finally:
        release.set()
        proxy.close()
        server.shutdown()
        thread.join(timeout=2)


def test_status_query_and_failure_modes():
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from python_core.executor.member_proxy import member_status

    responses = [(200, b'{"eligible":true,"configured":true}'),
                 (200, b'{"eligible":false,"configured":true}'),
                 (200, b'{"eligible":true,"configured":false}'),
                 (401, b'{}'), (503, b'{}'), (200, b'{"eligible":1,"configured":true}')]
    requests = []
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            requests.append((self.path, self.headers.get("Authorization")))
            status, body = responses.pop(0)
            self.send_response(status)
            self.end_headers()
            self.wfile.write(body)
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    session = SimpleNamespace(access_token="fake-token", server_base_url=f"http://127.0.0.1:{server.server_port}")
    try:
        assert member_status(session) == (True, True)
        assert member_status(session) == (False, True)
        assert member_status(session) == (True, False)
        for _ in range(3):
            with pytest.raises(ProxyError) as err:
                member_status(session)
            assert "fake-token" not in str(err.value)
        assert all(path == "/api/member-proxy/v1/status" and auth == "Bearer fake-token" for path, auth in requests)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_runtime_auto_policy_never_treats_unknown_as_nonmember(monkeypatch):
    from python_core.executor import member_proxy
    from python_core.executor.agy_proxy import AgyProxyConfigError
    from python_core.shared.service.runtime_service import RuntimeService

    session = SimpleNamespace(user_id="user", access_token="fake", device_id="device", server_base_url="https://example.test")
    class Store:
        def load(self): return session
    service = RuntimeService.__new__(RuntimeService)
    service.store = Store()
    service._member_proxy_lock = threading.Lock()
    service._member_proxy = None
    starts = []
    monkeypatch.setattr(member_proxy, "MemberProxy", lambda *a, **kw: starts.append(True) or object())
    monkeypatch.setattr(member_proxy, "member_status", lambda _: (False, True))
    assert service._ensure_member_proxy(False) == ""
    with pytest.raises(AgyProxyConfigError): service._ensure_member_proxy(True)
    assert not starts
    monkeypatch.setattr(member_proxy, "member_status", lambda _: (True, False))
    with pytest.raises(AgyProxyConfigError): service._ensure_member_proxy(False)
    monkeypatch.setattr(member_proxy, "member_status", lambda _: (_ for _ in ()).throw(ProxyError("offline")))
    with pytest.raises(AgyProxyConfigError): service._ensure_member_proxy(False)
    monkeypatch.setattr(member_proxy, "member_status", lambda _: (True, True))
    assert service._ensure_member_proxy(False) == "http://127.0.0.1:17890"
    assert starts == [True]
    service.store = SimpleNamespace(load=lambda: None)
    with pytest.raises(AgyProxyConfigError, match="requires login"):
        service._ensure_member_proxy(False)


def test_account_switch_refreshes_status():
    first = SimpleNamespace(user_id="first", access_token="fake-one", device_id="device", server_base_url="https://example.test")
    second = SimpleNamespace(user_id="second", access_token="fake-two", device_id="device", server_base_url="https://example.test")
    current = [first]
    seen = []
    refreshed = threading.Event()
    def status(session):
        seen.append(session.user_id)
        if session.user_id == "second": refreshed.set()
        return True, True
    proxy = MemberProxy(lambda: current[0], port=0, status_loader=status)
    try:
        current[0] = second
        assert refreshed.wait(3)
        assert "second" in seen
    finally:
        proxy.close()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS Claude bridge")
def test_claude_saved_bridge_routes_synthetic_client_and_blocks_after_revocation(relay, monkeypatch, tmp_path):
    import subprocess
    from python_core.executor import coding_agents, coding_agent_proxy

    upstream, seen = relay
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    monkeypatch.setattr(coding_agents, "CLAUDE_BRIDGE_PORT", port)
    monkeypatch.setattr(coding_agent_proxy, "CLAUDE_BRIDGE_URL", url)
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path / ".claude"))
    session = SimpleNamespace(user_id="fixture", access_token="fake", device_id="fixture",
                              server_base_url=f"http://127.0.0.1:{upstream.socket.getsockname()[1]}")
    eligible = [True]
    monkeypatch.setattr(coding_agents, "member_status", lambda _: (eligible[0], True))

    def core():
        service = coding_agents.CodingAgents(lambda: [], lambda: session)
        service.settings = coding_agent_proxy.AgentProxySettings(tmp_path, managed_claude_dir=tmp_path / "managed")
        monkeypatch.setattr(service, "_bridge_supported", lambda _: True)
        return service

    service = core()
    path = service.settings.read("claude").path
    path.parent.mkdir()
    original = '{"env":{"https_proxy":"http://old.invalid:1234","OTHER":"keep"},"theme":"dark"}'
    path.write_text(original)
    req = {"agent_id": "claude", "mode": "member", "expected_revision": service.settings.read("claude").revision}
    try:
        with pytest.raises(coding_agent_proxy.AgentConfigError, match="Confirm replacement"):
            service.update_config(req)
        assert path.read_text() == original
        assert not service._proxies
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", port))
            occupied.listen()
            with pytest.raises(coding_agent_proxy.AgentConfigError, match="port unavailable"):
                service.update_config({**req, "accept_replace_http_proxy_keys": True})
            assert path.read_text() == original
        service.update_config({**req, "accept_replace_http_proxy_keys": True})
        saved = json.loads(path.read_text())
        assert all(saved["env"][key] == url for key in coding_agent_proxy.HTTP_KEYS)
        assert saved["env"]["OTHER"] == "keep" and saved["theme"] == "dark"
    finally:
        service.close()

    service = core()
    try:
        service.prepare_claude_bridge()
        script = """
import http.client, json, pathlib, os, urllib.parse
env = json.loads((pathlib.Path(os.environ['CLAUDE_CONFIG_DIR']) / 'settings.json').read_text())['env']
url = urllib.parse.urlsplit(next(env[k] for k in ('https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY') if k in env))
c = http.client.HTTPConnection(url.hostname, url.port, timeout=5)
c.request('CONNECT', 'fixture.invalid:443', headers={'Host':'fixture.invalid:443'})
print(c.getresponse().status)
c.close()
"""
        def run_fixture():
            return subprocess.check_output([sys.executable, "-c", script], text=True, timeout=10).strip()
        assert run_fixture() == "200"
        assert seen[-1]["host"] == "fixture.invalid"
        eligible[0] = False
        assert run_fixture() == "403"
        with pytest.raises(coding_agent_proxy.AgentConfigError) as error:
            service.settings.launch("claude", tmp_path, service.bridge)
        assert error.value.code == "membership_required"
        assert json.loads(path.read_text()) == saved
        state = service.update_config({"agent_id": "claude", "mode": "direct",
                                       "expected_revision": service.settings.read("claude").revision})
        assert state["effective_mode"] == "direct"
        assert not any(k in json.loads(path.read_text())["env"] for k in coding_agent_proxy.HTTP_KEYS)
        service.update_config({"agent_id": "claude", "mode": "local", "proxy_url": "http://test.invalid:8080",
                               "expected_revision": state["revision"]})
        env = json.loads(path.read_text())["env"]
        assert env["HTTP_PROXY"] == env["HTTPS_PROXY"] == "http://test.invalid:8080"
        assert env["OTHER"] == "keep"
    finally:
        service.close()
