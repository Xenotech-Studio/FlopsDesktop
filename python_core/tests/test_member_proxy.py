import json
import socket
import ssl
import sys
import threading
import time
from types import SimpleNamespace

import pytest
from websockets.sync.server import serve

from python_core.executor.member_proxy import MemberProxy, ProxyError, WINDOW, _relay_url, _target


def test_egress_proof_over_relay_with_tls_and_inflight_failure(monkeypatch, tmp_path):
    from datetime import datetime, timedelta, timezone

    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.x509.oid import NameOID

    from python_core.executor import member_proxy
    from python_core.executor.coding_agent_diagnostics import DiagnosticJournal

    host = "probe.example"
    monkeypatch.setitem(member_proxy.PROBE_TARGETS, "agy", (host,))
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, host)])
    now = datetime.now(timezone.utc)
    certificate = (x509.CertificateBuilder().subject_name(name).issuer_name(name)
                   .public_key(key.public_key()).serial_number(x509.random_serial_number())
                   .not_valid_before(now - timedelta(minutes=1)).not_valid_after(now + timedelta(minutes=10))
                   .add_extension(x509.SubjectAlternativeName([x509.DNSName(host), x509.DNSName("localhost")]),
                                  critical=False)
                   .sign(key, hashes.SHA256()))
    cert_path, key_path = tmp_path / "cert.pem", tmp_path / "key.pem"
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    monkeypatch.setenv("SSL_CERT_FILE", str(cert_path))
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert_path, key_path)
    connects, requests, uploads = [], [], []
    prefix = b"\x01\x00\x00\x00\x01"

    def handler(ws):
        hello = json.loads(ws.recv(timeout=3))
        # Old v1 relays only consume the original fields.
        hello.pop("attempt_id", None)
        connects.append(hello["host"])
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        if hello["host"] == "business.example":
            uploads.append(ws.recv(timeout=3)[5:])
            ws.send(json.dumps({"type": "error", "code": "revoked"}))
            ws.close(code=1008)
            return
        incoming, outgoing = ssl.MemoryBIO(), ssl.MemoryBIO()
        tls = context.wrap_bio(incoming, outgoing, server_side=True)
        from websockets.exceptions import ConnectionClosed
        try:
            while True:
                frame = ws.recv(timeout=3)
                if not isinstance(frame, bytes):
                    continue
                incoming.write(frame[5:])
                try:
                    requests.append(tls.read())
                except ssl.SSLWantReadError:
                    pass
                except ssl.SSLError:
                    return
                ws.send(json.dumps({"type": "credit", "bytes": len(frame) - 5}))
                if outgoing.pending:
                    ws.send(prefix + outgoing.read())
        except ConnectionClosed:
            pass

    with serve(handler, "127.0.0.1", 0, ssl=context) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                                  server_base_url=f"https://localhost:{server.socket.getsockname()[1]}")
        journal = DiagnosticJournal(tmp_path / "diagnostics")
        proxy = MemberProxy(lambda: session, port=0, diagnostics=journal)
        try:
            assert proxy.probe_status("agy")["state"] == "unverified"
            proof = proxy.verify_egress("agy")
            assert proof["state"] == "available" and proof["checked_at"] > 0
            assert proxy.verify_egress("agy") == proof
            assert connects == [host]
            assert not requests
            assert proxy.verify_egress("agy", authorize_cached=True) == proof
            fresh = proxy.verify_egress("agy", fresh=True)
            assert fresh["state"] == "available" and fresh["checked_at"] > proof["checked_at"]
            assert connects == [host, host, host]
            assert not requests

            sock, response = connect(proxy.port, "business.example")
            with sock:
                assert b" 200 " in response
                sock.sendall(b"non-idempotent fixture")
                assert sock.recv(1) == b""
            assert uploads == [b"non-idempotent fixture"]
            assert connects == [host, host, host, "business.example"]
            assert proxy.probe_status("agy")["reason"] == "revoked"

            session.access_token = "synthetic-rotated"
            assert proxy.probe_status("agy")["state"] == "unverified"
            monkeypatch.setitem(member_proxy.PROBE_TARGETS, "agy", ("wrong-name.example",))
            assert proxy.verify_egress("agy")["reason"] == "tls_failed"
            rows = await_probe_rows(journal, 7, session)
            assert [(row["stage"], row["result"]) for row in rows[-2:]] == [
                ("relay_ready", "ready"), ("target_tls", "tls_certificate_failed"),
            ]
            assert rows[-1]["attempt_id"] == rows[-2]["attempt_id"]
            assert "wrong-name.example" not in json.dumps(rows)

            if sys.platform == "linux":
                from python_cli import coding_cli
                from python_core.executor import coding_agents
                from python_core.executor.coding_agent_proxy import AgentProxySettings
                from python_core.shared.service import server as core_server

                monkeypatch.setenv("HOME", str(tmp_path))
                monkeypatch.setattr(core_server, "SESSION_FILE", tmp_path / ".flops-desktop" / "session.json")
                monkeypatch.setitem(member_proxy.PROBE_TARGETS, "agy", (host,))
                service = coding_agents.CodingAgents(lambda: [], lambda: session)
                service.settings = AgentProxySettings(tmp_path)
                snapshot = service.settings.read("agy")
                service.settings.save("agy", "member", None, snapshot.revision)
                control = core_server._start_coding_agent_control(SimpleNamespace(coding_agents=service))
                assert control is not None
                try:
                    result = coding_cli.call("verify_egress", agent_id="agy", fresh=True)
                    assert (result["available"], result["stage"], result["error"]) == (True, "tls", None)
                    assert connects[-1] == host
                    assert not requests
                finally:
                    control.stop()
                    service.close()
        finally:
            proxy.close()
            server.shutdown()
            thread.join(timeout=3)


@pytest.mark.parametrize(("error_type", "expected", "reason"), [
    (ssl.SSLCertVerificationError, "tls_certificate_failed", "tls_failed"),
    (ssl.SSLEOFError, "tls_eof", "tls_failed"),
    (ssl.SSLZeroReturnError, "tls_eof", "tls_failed"),
    (TimeoutError, "tls_timeout", "probe_timeout"),
    (ConnectionResetError, "tls_io_failed", "tls_failed"),
    (ssl.SSLError, "tls_io_failed", "tls_failed"),
])
def test_probe_tls_diagnostic_classifies_only_fixed_codes(monkeypatch, error_type, expected, reason):
    from contextlib import nullcontext
    from python_core.executor import member_proxy

    marker = "https://private.example/192.0.2.1?token=fixture"
    connect_header = []
    events = []
    conn = SimpleNamespace(settimeout=lambda _: None, sendall=connect_header.append)
    monkeypatch.setattr(member_proxy.socket, "create_connection", lambda *_: nullcontext(conn))
    monkeypatch.setattr(member_proxy, "_probe_header", lambda *_: b"HTTP/1.1 200 Connection Established\r\n\r\n")

    def wrap(_conn, **_kwargs):
        raise error_type(marker)

    monkeypatch.setattr(member_proxy.ssl, "SSLContext",
                        lambda _: SimpleNamespace(load_default_certs=lambda: None, wrap_socket=wrap))
    assert member_proxy._probe_tls(1, "private.example", time.monotonic() + 1, probe_key="fixture-key",
                                   record=lambda *row: events.append(row)) == reason
    ready, tls = events
    assert ready[1:3] == ("relay_ready", "ready")
    assert tls[1:3] == ("target_tls", expected)
    assert ready[0] == tls[0]
    assert f"X-Flops-Probe-Attempt-ID: {tls[0]}".encode() in connect_header[0]
    assert "private.example" not in json.dumps(events) and "fixture" not in json.dumps(events)


@pytest.mark.parametrize("google_available", [False, True])
def test_provider_outages_do_not_poison_other_agents(monkeypatch, google_available):
    from python_core.executor import member_proxy

    calls = []
    def probe(_port, host, _deadline, *, probe_key):
        calls.append(host)
        is_google = host in member_proxy.PROBE_TARGETS["agy"]
        if host == "chatgpt.com":
            return "upstream_unavailable"  # Codex can still reach its API-key entrance.
        return None if is_google == google_available else "upstream_unavailable"

    monkeypatch.setattr(member_proxy, "_probe_tls", probe)
    session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                              server_base_url="https://relay.example")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        assert proxy.verify_egress("agy")["state"] == ("available" if google_available else "unavailable")
        assert proxy.probe_status("claude")["state"] == "unverified"
        assert proxy.verify_egress("claude")["state"] == ("unavailable" if google_available else "available")
        codex = proxy.verify_egress("codex")
        assert codex["state"] == ("unavailable" if google_available else "available")
        if not google_available:
            assert codex["target"] == "api.openai.com"
            proxy._observe(member_proxy._session_key(session), "tunnel", "tunnel_disconnected", "api.anthropic.com")
            assert proxy.probe_status("codex") == codex
        else:
            proxy._observe(member_proxy._session_key(session), "tunnel", "tunnel_disconnected",
                           member_proxy.PROBE_TARGETS["agy"][0])
            assert proxy.probe_status("agy")["state"] == "unverified"
        assert all(host != "www.google.com" for host in calls)
        if not google_available:
            assert proxy.probe_status("agy")["state"] == "unavailable"
    finally:
        proxy.close()


def test_route_observations_expire_and_recover_without_inferring_tls_from_payload(monkeypatch):
    from python_core.executor import member_proxy

    host, alternate = "primary.example", "alternate.example"
    monkeypatch.setitem(member_proxy.PROBE_TARGETS, "agy", (host, alternate))
    disconnect = threading.Event()

    def handler(ws):
        hello = json.loads(ws.recv(timeout=2))
        if hello["host"] == alternate:
            ws.send(json.dumps({"type": "error", "code": "upstream_unavailable"}))
            return
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        frame = ws.recv(timeout=2)
        ws.send(frame)
        assert disconnect.wait(2)
        ws.close(code=1011)

    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        proxy = MemberProxy(lambda: session, port=0)
        identity = member_proxy._session_key(session)
        try:
            proxy._observe(identity, "probe", "tls_failed", host)
            sock, response = connect(proxy.port, alternate)
            sock.close()
            assert b" 502 " in response
            assert proxy.probe_status("agy")["state"] == "unavailable"
            with monkeypatch.context() as expired:
                expired.setattr(member_proxy, "FAILURE_FRESHNESS", -1)
                history = proxy.probe_status("agy")
                assert (history["state"], history["reason"], history["observed_reason"]) == (
                    "unverified", "failure_stale", "upstream_unavailable")

            sock, response = connect(proxy.port, host)
            with sock:
                assert b" 200 " in response
                sock.sendall(b"synthetic")
                assert sock.recv(9) == b"synthetic"
                recovery = proxy.probe_status("agy")
                assert (recovery["state"], recovery["source"], recovery["target"]) == (
                    "unverified", "relay_ready", host)
                # A newer proof must survive the older tunnel's late close.
                proxy._observe(identity, "probe", None, host)
                recovered = proxy.probe_status("agy")
                assert recovered["state"] == "available"
                with monkeypatch.context() as expired:
                    expired.setattr(member_proxy, "PROBE_FRESHNESS", -1)
                    live = proxy.terminal_status("agy")
                    assert (live["state"], live["reason"], live["open_target_tunnels"]) == (
                        "unverified", "probe_stale", 1)
                    other_agent = proxy.terminal_status("codex")
                    assert (other_agent["open_target_tunnels"], other_agent["open_other_tunnels"]) == (0, 1)
                    separate = MemberProxy(lambda: session, port=0)
                    try:
                        assert separate.terminal_status("agy")["open_target_tunnels"] == 0
                    finally:
                        separate.close()
                disconnect.set()
                assert sock.recv(1) == b""
                assert proxy.probe_status("agy") == recovered
                deadline = time.monotonic() + 1
                while proxy.terminal_status("agy")["open_target_tunnels"] and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert proxy.terminal_status("agy")["open_target_tunnels"] == 0
            with monkeypatch.context() as expired:
                expired.setattr(member_proxy, "PROBE_FRESHNESS", -1)
                assert proxy.probe_status("agy")["state"] == "unverified"
        finally:
            disconnect.set()
            proxy.close()
            server.shutdown()
            thread.join(timeout=2)


@pytest.mark.parametrize("observations, expected", [
    ([(0, 0, None)], ("unverified", "probe_stale", 0, 0)),
    ([(0, 120, None)], ("available", "probe_passed", 120, 0)),
    ([(0, 0, "tls_failed")], ("unverified", "alternate_unverified", 0, 0)),
    ([(0, 0, None), (1, 120, None)], ("available", "probe_passed", 120, 1)),
    ([(1, 0, None), (0, 120, "tls_failed")], ("unverified", "probe_stale", 0, 1)),
    ([(1, 1, "tls_failed"), (0, 120, "connect_failed")], ("unavailable", "connect_failed", 120, 0)),
])
def test_agy_status_aggregates_current_session_observations(monkeypatch, observations, expected):
    from python_core.executor import member_proxy

    class Clock:
        now = 0

        @classmethod
        def monotonic(cls):
            return cls.now

        @classmethod
        def time(cls):
            return 1000 + cls.now

    monkeypatch.setattr(member_proxy, "time", Clock)
    targets = member_proxy.PROBE_TARGETS["agy"]
    session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                              server_base_url="https://relay.example")
    proxy = MemberProxy(lambda: session, port=0)
    try:
        old_identity = member_proxy._session_key(session)
        session.access_token = "synthetic-rotated"
        identity = member_proxy._session_key(session)
        for index, observed, reason in observations:
            Clock.now = observed
            proxy._observe(identity, "probe", reason, targets[index])
        Clock.now = 121
        # A delayed write from the old session cannot replace current observations.
        proxy._observe(old_identity, "tunnel", "revoked", targets[0])
        state, reason, checked_at, index = expected
        status = proxy.probe_status("agy")
        assert {key: status[key] for key in ("state", "reason", "checked_at", "target")} == {
            "state": state, "reason": reason, "checked_at": 1000 + checked_at, "target": targets[index],
        }
    finally:
        proxy.close()


def test_lock_wait_and_network_share_deadline_and_release_pending_connect(monkeypatch):
    from websockets.exceptions import ConnectionClosed
    from python_core.executor import member_proxy

    hello_received = threading.Event()
    relay_closed = threading.Event()

    def handler(ws):
        ws.recv(timeout=2)
        hello_received.set()
        try:
            ws.recv(timeout=2)
        except ConnectionClosed:
            relay_closed.set()

    monkeypatch.setattr(member_proxy, "PROBE_TIMEOUT", 0.6)
    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        proxy = MemberProxy(lambda: session, port=0)
        try:
            assert proxy._probe_lock.acquire(False)
            releaser = threading.Timer(0.35, proxy._probe_lock.release)
            releaser.start()
            start = time.monotonic()
            result = proxy.verify_egress("claude")
            assert result["reason"] == "probe_timeout"
            assert time.monotonic() - start < 0.78
            releaser.join(timeout=1)
            assert hello_received.is_set()
            assert relay_closed.wait(1)
            cleanup_deadline = time.monotonic() + 1
            while proxy._clients and time.monotonic() < cleanup_deadline:
                time.sleep(0.01)
            assert not proxy._clients
            assert proxy._probe_lock.acquire(False)
            proxy._probe_lock.release()
        finally:
            proxy.close()
            server.shutdown()
            thread.join(timeout=2)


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


def test_temporary_verification_listener_requires_private_capability_and_relay_entitlement(relay, monkeypatch):
    from python_core.executor import member_proxy

    server, seen = relay
    host = "denied.example"
    monkeypatch.setitem(member_proxy.PROBE_TARGETS, "agy", (host,))
    session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                              server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    proxy = MemberProxy(lambda: session, port=0, direct_relay=True, probe_agent="agy")
    try:
        sock, response = connect(proxy.port, host)
        sock.close()
        assert b" 403 " in response and seen == []
        status = proxy.verify_egress("agy", fresh=True, authorize_cached=True)
        assert status["reason"] == "membership_required"
        assert len(seen) == 1 and seen[0]["host"] == host
        assert set(seen[0]) == {"type", "version", "access_token", "host", "port", "attempt_id"}
        assert len(seen[0]["attempt_id"]) == 32
    finally:
        proxy.close()
    assert not proxy.listening


def test_diagnostics_distinguish_account_read_failure_from_probe_and_business_relay(tmp_path, relay):
    from python_core.executor.coding_agent_diagnostics import DiagnosticJournal

    server, seen = relay
    journal = DiagnosticJournal(tmp_path / "diagnostics")
    session = SimpleNamespace(user_id="synthetic-user", access_token="synthetic-token", device_id="synthetic-device",
                              server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    failed = [True]
    def account_status(_session):
        if failed[0]:
            raise ProxyError("synthetic account read details")
        return True, True

    proxy = MemberProxy(lambda: session, port=0, status_loader=account_status, diagnostics=journal)
    try:
        sock, reply = connect(proxy.port)
        sock.close()
        assert b"502" in reply and b"account_status_failed" in reply
        scope = (session.server_base_url, session.user_id)
        from .test_coding_agent_diagnostics import wait_journal
        wait_journal(journal, scope)
        assert [row["code"] for row in journal.summary(scope=scope)] == ["connect_started", "account_status_failed", "closed"]
        assert proxy.verify_egress("claude", fresh=True)["reason"] == "account_status_failed"
        assert len(journal.summary(scope=scope)) == 3 and not seen
        assert [event["result"] for event in await_probe_rows(journal, 1, session)] == ["account_status_failed"]
        failed[0] = False
        sock, reply = connect(proxy.port)
        with sock:
            assert b"200" in reply
            sock.sendall(b"synthetic terminal bytes")
            assert sock.recv(64) == b"synthetic terminal bytes"
        wait_journal(journal, scope)
        rows = journal.summary(scope=scope)
        business = [row for row in rows if row["attempt_id"] == seen[0]["attempt_id"]]
        assert [row["code"] for row in business[:4]] == ["connect_started", "connected", "sent", "connect_ready"]
        assert rows[0]["attempt_id"] != business[0]["attempt_id"]
        assert all(row["task_attribution"] == row["reconnect"] == "unknown" for row in business)
        assert "synthetic" not in json.dumps(rows)
    finally:
        proxy.close()


def await_probe_rows(journal, count, session=None):
    deadline = time.monotonic() + 2
    while time.monotonic() < deadline:
        rows = journal.probe_summary(scope=(session.server_base_url, session.user_id) if session else None)
        if len(rows) >= count:
            return rows
        time.sleep(0.01)
    pytest.fail("probe diagnostic batch was not persisted")


@pytest.mark.skipif(sys.platform not in ("darwin", "win32"), reason="managed Core")
def test_codex_precheck_correlates_tls_failure_and_missing_tracker_without_starting_cli(tmp_path, monkeypatch):
    from python_core.executor import coding_agents, member_proxy
    from python_core.executor.coding_agent_proxy import AgentProxySettings

    targets = member_proxy.PROBE_TARGETS["codex"]
    server_evidence = []

    def handler(ws):
        hello = json.loads(ws.recv(timeout=2))
        attempt = hello["attempt_id"]
        if hello["host"] == targets[0]:
            server_evidence.append((attempt, "tracker_passed"))
            ws.send(json.dumps({"type": "ready", "window": WINDOW}))
            assert isinstance(ws.recv(timeout=2), bytes)
            ws.send(b"\x01\x00\x00\x00\x01not a TLS record")
        else:
            assert hello["host"] == targets[1]
            server_evidence.append((attempt, "tracker_missing"))
            ws.send(json.dumps({"type": "error", "code": "upstream_unavailable",
                                "detail": "https://private.example/192.0.2.1?token=synthetic"}))

    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="synthetic-user", access_token="synthetic-token", device_id="fixture",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        monkeypatch.setenv("CODEX_HOME", str(tmp_path / "codex"))
        monkeypatch.setattr(coding_agents.CodingAgents, "_bridge_support", lambda *_: (None, None))
        monkeypatch.setattr(coding_agents, "member_status", lambda _: (True, True))
        monkeypatch.setitem(coding_agents.PROBES, "codex", (pytest.fail, lambda: "fixture-executable"))
        monkeypatch.setattr(coding_agents, "AgentTerminal", pytest.fail)
        service = coding_agents.CodingAgents(lambda: [], lambda: session, diagnostics_dir=tmp_path / "diagnostics")
        service.settings = AgentProxySettings(tmp_path)
        settings = service.settings
        settings.save("codex", "member", None, settings.read("codex").revision)
        req = {"op": "coding_agents.login_start_agent", "agent_id": "codex",
               "login_id": "00000000-0000-4000-8000-000000000000"}
        try:
            assert service.handle(req)["error"] == "bridge_probe_failed"
            assert service._agy_login is None
            await_probe_rows(service.diagnostics, 3, session)
            summary = service.handle({"op": "coding_agents.diagnostic_summary"})
            rows = summary["probe_events"]
            assert [(r["candidate"], r["stage"], r["result"]) for r in rows] == [
                (1, "relay_ready", "ready"), (1, "target_tls", "tls_io_failed"),
                (2, "relay_ready", "upstream_unavailable"),
            ]
            assert rows[0]["attempt_id"] == rows[1]["attempt_id"] != rows[2]["attempt_id"]
            # Collector order is independent of the observed candidate and phase order.
            remote = dict(reversed(server_evidence))
            assert [remote[row["attempt_id"]] for row in (rows[1], rows[2])] == ["tracker_passed", "tracker_missing"]
            assert {row["kind"] for row in summary["events"]} == {"terminal"}
            assert all(set(row) == {"attempt_id", "candidate", "stage", "result", "elapsed_ms"} for row in rows)
            assert not any(marker in json.dumps(summary) for marker in (*targets, "192.0.2.1", "synthetic"))
        finally:
            service.close()
            server.shutdown()
            thread.join(timeout=2)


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
    service._stop_event = threading.Event()
    service._member_proxy = None
    starts = []
    listener = SimpleNamespace(listening=True, verify_egress=lambda _agent: {"state": "available"})
    monkeypatch.setattr(member_proxy, "MemberProxy", lambda *a, **kw: starts.append(True) or listener)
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
    listener.listening = False
    with pytest.raises(AgyProxyConfigError, match="listener unavailable"):
        service._ensure_member_proxy(False)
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
        monkeypatch.setattr(service, "_bridge_support", lambda _: (None, None))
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


def test_windows_agy_member_bridge_synthetic_relay(relay, monkeypatch, tmp_path):
    """Can run on Windows without using its real HOME, account or CLI."""
    import os
    import shutil
    import subprocess

    from python_core.executor import agy_acp, coding_agents, coding_agent_proxy
    from python_core.executor.codex_app_server import ProtocolError
    from python_core.shared.service.runtime_service import RuntimeService

    real_windows = sys.platform == "win32"
    upstream, seen = relay
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(tmp_path))
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setitem(coding_agents.PROBES, "agy", (pytest.fail, lambda: sys.executable))
    if not real_windows:
        from python_core.executor import agy_settings
        monkeypatch.setattr(agy_settings, "_copy_windows_dacl", lambda *_: None)
    accounts = [None]
    status = [(True, True)]

    def check(session):
        assert session is accounts[0]
        if status[0] is None:
            raise ProxyError("fixture status unavailable")
        return status[0]

    monkeypatch.setattr(coding_agents, "member_status", check)
    monkeypatch.setattr(MemberProxy, "verify_egress", lambda self, _agent: {"state": "available"})
    service = coding_agents.CodingAgents(lambda: [], lambda: accounts[0])
    service.settings = coding_agent_proxy.AgentProxySettings(tmp_path, managed_claude_dir=tmp_path / "managed")
    runtime = SimpleNamespace(coding_agents=service)
    runtime._coding_launch = lambda agent, cwd, **kw: RuntimeService._coding_launch(runtime, agent, cwd, **kw)
    path = service.settings.read("agy").path
    path.parent.mkdir(parents=True)
    original = b'{"version":1,"mode":"local","proxy":"http://old.invalid:8080","future":{"keep":true}}'
    path.write_bytes(original)
    native = path.with_name("settings.json")
    native.write_bytes(b'{"unrelated":true}')
    req = {"agent_id": "agy", "mode": "member", "expected_revision": service.settings.read("agy").revision,
           "accept_replace_http_proxy_keys": True}

    def rejected(call, code):
        with pytest.raises((coding_agent_proxy.AgentConfigError, ProtocolError)) as caught:
            call()
        assert caught.value.code == code

    def session(name):
        return SimpleNamespace(user_id=name, access_token="fake-" + name, device_id="fixture",
                               server_base_url=f"http://127.0.0.1:{upstream.socket.getsockname()[1]}")

    try:
        assert service.get_config("agy")["eligibility"] == "signed_out"
        rejected(lambda: service.update_config(req), "membership_required")
        assert path.read_bytes() == original

        accounts[0] = session("first")
        for state, code in ((None, "eligibility_unknown"), ((False, True), "membership_required"),
                            ((True, False), "bridge_unavailable")):
            status[0] = state
            rejected(lambda: service.update_config(req), code)
            assert path.read_bytes() == original
        status[0] = (True, True)
        assert service.get_config("agy")["effective_mode"] == "local"

        listener_type = coding_agents.MemberProxy
        with socket.socket() as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            reserved_port = occupied.getsockname()[1]
            with monkeypatch.context() as blocked:
                def bind_occupied(loader, *, port, **kwargs):
                    assert port == 0
                    return listener_type(loader, port=reserved_port, **kwargs)
                blocked.setattr(coding_agents, "MemberProxy", bind_occupied)
                rejected(lambda: service.update_config(req), "bridge_unavailable")
            assert path.read_bytes() == original

        saved = service.update_config(req)
        assert saved["effective_mode"] == "member"
        assert json.loads(path.read_bytes()) == {"version": 1, "mode": "member", "future": {"keep": True}}
        assert native.read_bytes() == b'{"unrelated":true}'
        with monkeypatch.context() as blocked:
            blocked.setattr(MemberProxy, "verify_egress",
                            lambda self, _agent: {"state": "unavailable", "reason": "tls_failed"})
            rejected(lambda: runtime._coding_launch("agy", str(tmp_path)), "bridge_probe_failed")
        policy = runtime._coding_launch("agy", str(tmp_path))
        assert "sandbox-exec" not in policy.command("cli")
        ambient = {k: v for k, v in os.environ.items() if k.lower() not in coding_agent_proxy.PROXY_KEYS}
        ambient.update({"hTTp_PrOxy": "http://wrong.invalid", "All_Proxy": "http://wrong.invalid",
                        "No_Proxy": "*", "FLOPS_FIXTURE": "keep"})
        child = tmp_path / "proxy_fixture.py"
        child.write_text("""
import http.client, json, os, sys
from urllib.parse import urlsplit
assert os.environ['FLOPS_FIXTURE'] == 'keep'
assert os.environ['NO_PROXY'] == os.environ.get('no_proxy', os.environ['NO_PROXY'])
assert 'localhost' in os.environ['NO_PROXY'].split(',')
assert not any(key.lower() == 'all_proxy' for key in os.environ)
url = urlsplit(os.environ['HTTPS_PROXY'])
assert url.hostname == '127.0.0.1' and os.environ['HTTP_PROXY'] == os.environ['HTTPS_PROXY']
def probe():
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=5)
    conn.request('CONNECT', 'fixture.invalid:443', headers={'Host': 'fixture.invalid:443'})
    try:
        return conn.getresponse().status
    finally:
        conn.close()
if '--stdio' in sys.argv:
    for line in sys.stdin:
        request = json.loads(line)
        print(json.dumps({'jsonrpc': '2.0', 'id': request['id'], 'result':
                          {'status': probe()} if request['method'] == 'fixture/probe' else {}}), flush=True)
else:
    print(probe())
""", encoding="utf-8")
        env = policy.environment(ambient)
        assert "hTTp_PrOxy" not in env and "https_proxy" not in env
        assert subprocess.check_output([sys.executable, "-B", str(child)], env=env, text=True, timeout=10).strip() == "200"
        if real_windows:
            powershell = shutil.which("powershell.exe")
            assert powershell, "Windows PowerShell is required for the managed shell smoke test"
            command = "& " + " ".join("'" + arg.replace("'", "''") + "'" for arg in (sys.executable, "-B", str(child)))
            output = subprocess.check_output([powershell, "-NoProfile", "-NonInteractive", "-Command",
                                              policy.command(command)], env=ambient, text=True, timeout=15)
            assert output.strip() == "200"

        monkeypatch.setattr(agy_acp, "acp_argv", lambda exe: [exe, "-B", str(child), "--stdio"])
        owner = agy_acp.Acp(sys.executable, str(tmp_path), lambda *_: None, env=ambient, launch_policy=policy)
        try:
            assert owner.call("fixture/probe", {})[0]["status"] == 200
            status[0] = (False, True)
            assert owner.call("fixture/probe", {})[0]["status"] == 403
            rejected(lambda: runtime._coding_launch("agy", str(tmp_path)), "membership_required")
            assert service.get_config("agy")["effective_mode"] == "blocked"
            assert owner.proc.poll() is None

            accounts[0] = session("second")
            status[0] = (True, True)
            assert owner.call("fixture/probe", {})[0]["status"] == 502
            rejected(lambda: RuntimeService._coding_owner_guard(runtime, "agy", str(tmp_path), owner),
                     "agent_proxy_restart_required")
            new_policy = runtime._coding_launch("agy", str(tmp_path))
            assert new_policy != policy and owner.proc.poll() is None
            new_owner = agy_acp.Acp(sys.executable, str(tmp_path), lambda *_: None, env=ambient, launch_policy=new_policy)
            try:
                assert new_owner.call("fixture/probe", {})[0]["status"] == 200
                assert seen[-1]["access_token"] == "fake-second"
            finally:
                new_owner.proc.stdin.close()
                new_owner.proc.wait(timeout=10)

            service._proxies[coding_agents._identity(accounts[0])].close()
            rejected(lambda: runtime._coding_launch("agy", str(tmp_path)), "bridge_unavailable")
            state = service.get_config("agy")
            assert state["configured_mode"] == "member" and state["effective_mode"] == "blocked"
            assert "bridge_unavailable" in state["conflicts"]
        finally:
            owner.proc.stdin.close()
            owner.proc.wait(timeout=10)

        status[0] = None
        direct = service.update_config({"agent_id": "agy", "mode": "direct", "expected_revision": saved["revision"]})
        assert direct["effective_mode"] == "direct"
        local = service.update_config({"agent_id": "agy", "mode": "local", "proxy_url": "http://old.invalid:8080",
                                       "expected_revision": direct["revision"]})
        assert local["effective_mode"] == "local"
        assert runtime._coding_launch("agy", str(tmp_path)).environment(ambient)["HTTPS_PROXY"] == "http://old.invalid:8080"
        assert native.read_bytes() == b'{"unrelated":true}'
    finally:
        service.close()


def test_relay_close_code_and_next_attempt_without_claiming_reconnect(tmp_path):
    from python_core.executor.coding_agent_diagnostics import DiagnosticJournal

    attempts = []
    close = threading.Event()

    def handler(ws):
        attempts.append(json.loads(ws.recv(timeout=3))["attempt_id"])
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        assert close.wait(3)
        ws.close(code=1011, reason="sensitive-fixture-close-reason")

    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        journal = DiagnosticJournal(tmp_path / "diagnostics")
        session = SimpleNamespace(user_id="fixture-user", access_token="fixture-token", device_id="fixture-device",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        proxy = MemberProxy(lambda: session, port=0, diagnostics=journal)
        try:
            for _ in range(2):
                close.clear()
                sock, reply = connect(proxy.port, "sensitive-fixture-target.test")
                with sock:
                    assert b"200" in reply
                    close.set()
                    assert sock.recv(1) == b""
            from .test_coding_agent_diagnostics import wait_journal
            scope = (session.server_base_url, session.user_id)
            wait_journal(journal, scope)
            rows = journal.summary(scope=scope)
            assert len(set(attempts)) == 2
            for attempt in attempts:
                [event] = [row for row in rows if row["attempt_id"] == attempt and row["code"] == "wss_close"]
                assert event["stage"] == "tunnel_relay" and event["close_code"] == 1011
                assert event["reconnect"] == event["task_attribution"] == "unknown"
                codes = {row["code"] for row in rows if row["attempt_id"] == attempt}
                assert "tunnel_disconnected" in codes and "protocol_error" not in codes
            assert "sensitive-fixture" not in json.dumps(rows) and "fixture-token" not in json.dumps(rows)
        finally:
            close.set()
            proxy.close()
            server.shutdown()
            thread.join(timeout=2)


@pytest.mark.parametrize("ready", (False, True))
def test_relay_close_before_ready_or_after_revocation_with_locked_journal(tmp_path, ready):
    import sqlite3
    from contextlib import closing
    from python_core.executor.coding_agent_diagnostics import DiagnosticJournal
    from .test_coding_agent_diagnostics import wait_journal

    release = threading.Event()

    def handler(ws):
        ws.recv(timeout=3)
        if ready:
            ws.send(json.dumps({"type": "ready", "window": WINDOW}))
            assert release.wait(3)
            ws.send(json.dumps({"type": "error", "code": "revoked"}))
        ws.close(code=1008, reason="private-close-text")

    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        scope = (session.server_base_url, session.user_id)
        journal = DiagnosticJournal(tmp_path)
        proxy = MemberProxy(lambda: session, port=0, diagnostics=journal)
        try:
            with closing(sqlite3.connect(journal._file)) as db:
                db.execute("BEGIN EXCLUSIVE")
                sock, reply = connect(proxy.port)
                with sock:
                    assert (b"200" if ready else b"502") in reply
                    release.set()
                    assert sock.recv(1) == b""
                assert journal.health(scope=scope).get("write_failed", 0) == 0
                db.rollback()
            deadline = time.monotonic() + 3
            while True:
                rows = journal.summary(scope=scope)
                if rows and rows[-1]["code"] == "closed":
                    break
                assert time.monotonic() < deadline
                time.sleep(.01)
            [close] = [row for row in rows if row["code"] == "wss_close"]
            assert close["close_code"] == 1008
            assert close["stage"] == ("tunnel_relay" if ready else "tunnel_hello")
            assert all(row["code"] != "relay_connect_failed" for row in rows)
            assert any(row["code"] == "revoked" for row in rows) == ready
            assert "private-close-text" not in json.dumps(rows)
        finally:
            release.set()
            proxy.close()
            server.shutdown()
            thread.join(timeout=2)


def test_revoked_ping_train_cannot_extend_relay_release(tmp_path):
    from websockets.exceptions import ConnectionClosed
    from python_core.executor.coding_agent_diagnostics import DiagnosticJournal

    start_ping = threading.Event()
    released = threading.Event()
    elapsed = []

    def handler(ws):
        ws.recv(timeout=3)
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        if not start_ping.wait(3):
            return
        start = time.monotonic()
        ws.send(json.dumps({"type": "error", "code": "revoked"}))
        try:
            for _ in range(26):
                ws.ping()
                time.sleep(.025)
        except ConnectionClosed:
            pass
        finally:
            elapsed.append(time.monotonic() - start)
            released.set()

    with serve(handler, "127.0.0.1", 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                                  server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
        journal = DiagnosticJournal(tmp_path)
        proxy = MemberProxy(lambda: session, port=0, diagnostics=journal)
        try:
            sock, reply = connect(proxy.port)
            with sock:
                assert b"200" in reply
                start_ping.set()
                assert sock.recv(1) == b""
            assert released.wait(2)
            assert elapsed[0] < .35
            scope = (session.server_base_url, session.user_id)
            deadline = time.monotonic() + 2
            while True:
                codes = [row["code"] for row in journal.summary(scope=scope)]
                if "closed" in codes:
                    break
                assert time.monotonic() < deadline
                time.sleep(.01)
            assert "revoked" in codes and "wss_close" not in codes
        finally:
            start_ping.set()
            proxy.close()
            server.shutdown()
            thread.join(timeout=2)
            journal.close()


@pytest.mark.parametrize("stall_upgrade", (False, True))
@pytest.mark.parametrize("installer", (False, True))
def test_runtime_stop_immediate_process_exit_reports_or_persists_bridge_close(tmp_path, stall_upgrade, installer):
    import sqlite3
    import subprocess
    from contextlib import closing

    finish_peer = threading.Event()
    marker = tmp_path / "upgrade-started"

    upgrades = []
    upgrade_lock = threading.Lock()
    bridge_count = 2 if installer else 1

    def process_request(ws, request):
        if stall_upgrade:
            with upgrade_lock:
                upgrades.append(None)
                if len(upgrades) == bridge_count:
                    marker.touch()
            finish_peer.wait(5)

    def handler(ws):
        if stall_upgrade:
            return
        ws.recv(timeout=3)
        ws.send(json.dumps({"type": "ready", "window": WINDOW}))
        ws.recv(timeout=3)
        ws.send(json.dumps({"type": "error", "code": "revoked"}))
        finish_peer.wait(5)  # Leave the child in its real close-frame drain.

    script = r"""
import queue
import socket
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace
from python_core.executor import coding_agents
from python_core.executor.coding_agents import CodingAgents
from python_core.executor.member_proxy import MemberProxy
from python_core.shared.service import runtime_service
from python_core.tests.test_member_proxy import connect

directory = Path(sys.argv[1])
session = SimpleNamespace(user_id="private-fixture-account", access_token="private-fixture-token",
                          device_id="fixture", server_base_url="http://127.0.0.1:" + sys.argv[2])
runtime = runtime_service.RuntimeService.__new__(runtime_service.RuntimeService)
runtime.coding_agents = CodingAgents(lambda: [], lambda: session, diagnostics_dir=directory)
installer = sys.argv[4] == "True"
proxy = None if installer else MemberProxy(lambda: session, port=0, diagnostics=runtime.coding_agents.diagnostics)
runtime._member_proxy_lock = threading.Lock()
runtime._member_proxy = proxy
runtime._oauth = SimpleNamespace(cancel_active=lambda: None)
runtime._git_queries = SimpleNamespace(close=lambda: None)
runtime._stop_event = threading.Event()
runtime._wsl_keepalive_stop = threading.Event()
runtime_service.get_bg_task_registry = lambda: SimpleNamespace(shutdown=lambda **_: None)
runtime_service.get_terminal_manager = lambda: SimpleNamespace(shutdown=lambda: None)

def exercise(port):
    if sys.argv[3] == "True":
        sock = socket.create_connection(("127.0.0.1", port), timeout=3)
        sock.sendall(b"CONNECT private-fixture-target.test:443 HTTP/1.1\r\nHost: private-fixture-target.test:443\r\n\r\n")
        deadline = time.monotonic() + 3
        while not (directory / "upgrade-started").exists():
            assert time.monotonic() < deadline
            time.sleep(.01)
    else:
        sock, reply = connect(port, "private-fixture-target.test")
        assert b"200" in reply
        sock.sendall(b"x")
        assert sock.recv(1) == b""
    return sock

if installer:
    ports = queue.Queue()
    release = threading.Event()
    results = queue.Queue()
    coding_agents.member_status = lambda session: (True, True)
    runtime.coding_agents._require_bridge_account = lambda **kwargs: None

    def fake_supplier(agent, proxy, **opts):
        port = int(proxy.rsplit(":", 1)[1])
        with exercise(port):
            ports.put(port)
            if agent == "codex":
                assert release.wait(4)
            else:
                threading.Event().wait(8)
        return 17

    coding_agents._run_install = fake_supplier
    scope = (session.server_base_url, session.user_id)

    def install(agent):
        results.put(runtime.coding_agents._install_through_bridge(agent, lambda *_: None, owner=scope))

    for agent in ("codex", "agy"):
        threading.Thread(target=install, args=(agent,), daemon=True).start()
    installed_ports = {ports.get(timeout=4), ports.get(timeout=4)}
    assert len(installed_ports) == 2
else:
    sock = exercise(proxy.port)
started = time.monotonic()
runtime.stop_executor_presence_loop()
assert time.monotonic() - started < 1
assert runtime._member_proxy is None
if installer:
    for port in installed_ports:
        try:
            reopened = socket.create_connection(("127.0.0.1", port), timeout=.1)
        except ConnectionRefusedError:
            pass
        else:
            reopened.close()
            raise AssertionError("temporary bridge still listening")
    release.set()
    assert results.get(timeout=1) == 17  # Installer finally runs after Runtime closed its listener.
    try:
        runtime.coding_agents._install_through_bridge("codex", lambda *_: None, owner=scope)
    except coding_agents.AgentConfigError as error:
        assert error.code == "bridge_unavailable"
    else:
        raise AssertionError("installer bridge opened after shutdown")
# Exit normally without waiting for any daemon threads.
"""
    with serve(handler, "127.0.0.1", 0, process_request=process_request) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = subprocess.run(
                [sys.executable, "-c", script, str(tmp_path), str(server.socket.getsockname()[1]), str(stall_upgrade), str(installer)],
                capture_output=True, text=True, timeout=10,
            )
            assert result.returncode == 0, result.stderr
            assert "private-fixture" not in result.stderr
            warning = f"{bridge_count} bridge connection(s) still finishing at shutdown deadline."
            with closing(sqlite3.connect(tmp_path / "events.sqlite3")) as db:
                codes = [row[0] for row in db.execute("SELECT code FROM events")]
            if stall_upgrade:
                assert warning in result.stderr and "closed" not in codes
            else:
                assert warning not in result.stderr
                assert codes.count("revoked") == codes.count("closed") == bridge_count
        finally:
            finish_peer.set()
            server.shutdown()
            thread.join(timeout=2)


def test_runtime_shutdown_blocks_legacy_agy_bridge_recreation(relay, tmp_path, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    from python_core.executor import member_proxy
    from python_core.executor.agy_proxy import AgyProxyConfigError
    from python_core.executor.coding_agents import CodingAgents
    from python_core.shared.service import runtime_service

    server, seen = relay
    session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                              server_base_url=f"http://127.0.0.1:{server.socket.getsockname()[1]}")
    detached, finish_stop = threading.Event(), threading.Event()
    listeners = []

    def make_listener(*args, **kwargs):
        listener = MemberProxy(*args, port=0, **kwargs)
        listeners.append(listener)
        return listener

    def after_detach():
        detached.set()
        assert finish_stop.wait(3)

    def make_runtime(name, *, cancel_active=lambda: None):
        runtime = runtime_service.RuntimeService.__new__(runtime_service.RuntimeService)
        runtime.store = SimpleNamespace(load=lambda: session)
        runtime.coding_agents = CodingAgents(lambda: [], runtime.store.load, diagnostics_dir=tmp_path / name)
        runtime._member_proxy_lock = threading.Lock()
        runtime._member_proxy = None
        runtime._stop_event = threading.Event()
        runtime._executor_thread = None
        runtime._start_wsl_keepalive = lambda: pytest.fail("Stopped Runtime attempted to restart")
        runtime._wsl_keepalive_stop = threading.Event()
        runtime._oauth = SimpleNamespace(cancel_active=cancel_active)
        runtime._git_queries = SimpleNamespace(close=lambda: None)
        return runtime

    monkeypatch.setattr(member_proxy, "MemberProxy", make_listener)
    monkeypatch.setattr(member_proxy, "member_status", lambda _: (True, True))
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: SimpleNamespace(shutdown=lambda **_: None))
    monkeypatch.setattr(runtime_service, "get_terminal_manager", lambda: SimpleNamespace(shutdown=lambda: None))
    runtime = make_runtime("old", cancel_active=after_detach)
    runtime._ensure_member_proxy(verify=False)
    old_port = listeners[0].port
    sock, reply = connect(old_port)
    with sock, ThreadPoolExecutor(max_workers=1) as pool:
        assert b"200" in reply
        stopping = pool.submit(runtime.stop_executor_presence_loop)
        try:
            assert detached.wait(3) and runtime._member_proxy is None
            for required in (False, True):
                with pytest.raises(AgyProxyConfigError, match="shutting down"):
                    runtime._ensure_member_proxy(required, verify=False)
            with pytest.raises(ConnectionRefusedError):
                socket.create_connection(("127.0.0.1", old_port), timeout=.3)
            assert sock.recv(1) == b""
        finally:
            finish_stop.set()
            stopping.result(timeout=3)

    runtime.start_executor_presence_loop()
    with pytest.raises(AgyProxyConfigError, match="shutting down"):
        runtime._ensure_member_proxy(verify=False)
    assert len(listeners) == 1

    fresh = make_runtime("fresh")
    try:
        fresh._ensure_member_proxy(verify=False)
        sock, reply = connect(listeners[-1].port)
        with sock:
            assert b"200" in reply
        assert len(listeners) == len(seen) == 2
    finally:
        fresh.stop_executor_presence_loop()


@pytest.mark.parametrize("race", ("stop", "account_switch", "parallel"))
def test_runtime_bridge_status_http_does_not_hold_creation_lock(tmp_path, monkeypatch, race):
    from concurrent.futures import ThreadPoolExecutor
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from python_core.executor import member_proxy
    from python_core.executor.agy_proxy import AgyProxyConfigError
    from python_core.executor.coding_agents import CodingAgents
    from python_core.shared.service import runtime_service

    release = threading.Event()
    requests = threading.Semaphore(0)

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.path == "/api/member-proxy/v1/status"
            requests.release()
            if not release.wait(4):
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"eligible":true,"configured":true}')

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    session = SimpleNamespace(user_id="fixture", access_token="synthetic", device_id="fixture",
                              server_base_url=f"http://127.0.0.1:{server.server_port}")
    state = [session]
    runtime = runtime_service.RuntimeService.__new__(runtime_service.RuntimeService)
    runtime.store = SimpleNamespace(load=lambda: state[0])
    runtime.coding_agents = CodingAgents(lambda: [], runtime.store.load, diagnostics_dir=tmp_path)
    runtime._member_proxy_lock = threading.Lock()
    runtime._member_proxy = None
    runtime._stop_event = threading.Event()
    runtime._wsl_keepalive_stop = threading.Event()
    runtime._oauth = SimpleNamespace(cancel_active=lambda: None)
    runtime._git_queries = SimpleNamespace(close=lambda: None)
    listeners = []

    def make_listener(*args, **kwargs):
        listener = MemberProxy(*args, port=0, **kwargs)
        listeners.append(listener)
        return listener

    monkeypatch.setattr(member_proxy, "MemberProxy", make_listener)
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: SimpleNamespace(shutdown=lambda **_: None))
    monkeypatch.setattr(runtime_service, "get_terminal_manager", lambda: SimpleNamespace(shutdown=lambda: None))
    try:
        with ThreadPoolExecutor(max_workers=2) as executor:
            first = executor.submit(runtime._ensure_member_proxy, True, verify=False)
            try:
                assert requests.acquire(timeout=2)
                if race == "stop":
                    executor.submit(runtime.stop_executor_presence_loop).result(timeout=1)
                    assert not first.done() and runtime.coding_agents.diagnostics._closed
                    release.set()
                    with pytest.raises(AgyProxyConfigError, match="shutting down"):
                        first.result(timeout=2)
                    assert not listeners
                elif race == "account_switch":
                    state[0] = SimpleNamespace(**{**vars(session), "user_id": "other-fixture", "access_token": "other-token"})
                    release.set()
                    with pytest.raises(AgyProxyConfigError, match="login changed"):
                        first.result(timeout=2)
                    assert not listeners
                    assert runtime._ensure_member_proxy(True, verify=False)
                    assert len(listeners) == 1
                else:
                    second = executor.submit(runtime._ensure_member_proxy, True, verify=False)
                    assert requests.acquire(timeout=2)  # Both HTTP requests reached the server before release.
                    release.set()
                    assert first.result(timeout=2) == second.result(timeout=2)
                    assert len(listeners) == 1 and runtime._member_proxy is listeners[0]
            finally:
                release.set()
    finally:
        runtime.stop_executor_presence_loop()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
