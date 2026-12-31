"""Layered tests for Core network-enhancement fallback route caching.

Covers:
- First primary failure -> relay fallback & in-process route caching
- Subsequent HTTP, direct_http_connection, and WebSocket requests going directly to relay
- Demand-driven, single-flight, rate-limited, non-blocking background primary probe
- Primary recovery switching only new connections back while keeping existing WS alive
- Network environment change (fingerprint) & Core restart re-evaluation
- Relay failure pre-send fallback to primary, without replaying post-send writes
- Strict TLS verification & HTTP/WS auth boundary preservation (including inside probe)
- Explicit disabling of network enhancement & non-target URL isolation
- Concurrency races, stale probe generation guard, and DesktopGateway integration

All endpoints are local loopback servers; no real production endpoints or user data are touched.
"""
from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import socket
import ssl
import struct
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import websocket

from python_core.shared import network_policy as policy
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.http import request_json
from python_core.shared.service.desktop_gateway import DesktopGateway

PRIMARY_HOST = policy._PRIMARY
RELAY_HOST = policy._RELAY
PRIMARY_HTTPS = f"https://{PRIMARY_HOST}"
PRIMARY_WSS = f"wss://{PRIMARY_HOST}"


def _make_ca_and_leaf(tmp_path, *, prefix: str, cn: str, san: str, ca_cert=None, ca_key=None):
    if ca_cert is None or ca_key is None:
        ca_key = tmp_path / f"{prefix}ca.key"
        ca_cert = tmp_path / f"{prefix}ca.pem"
        subprocess.run([
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(ca_key), "-out", str(ca_cert), "-days", "1",
            "-subj", f"/CN={prefix}CA",
            "-addext", "basicConstraints=critical,CA:TRUE",
            "-addext", "keyUsage=critical,keyCertSign,cRLSign",
        ], check=True, capture_output=True)
    leaf_key = tmp_path / f"{prefix}leaf.key"
    leaf_csr = tmp_path / f"{prefix}leaf.csr"
    leaf_cert = tmp_path / f"{prefix}leaf.pem"
    ext_file = tmp_path / f"{prefix}leaf.ext"
    subprocess.run([
        "openssl", "req", "-newkey", "rsa:2048", "-nodes",
        "-keyout", str(leaf_key), "-out", str(leaf_csr), "-subj", f"/CN={cn}",
    ], check=True, capture_output=True)
    ext_file.write_text(
        f"basicConstraints=CA:FALSE\n"
        f"keyUsage=critical,digitalSignature,keyEncipherment\n"
        f"extendedKeyUsage=serverAuth\n"
        f"subjectAltName={san}\n",
        encoding="utf-8",
    )
    subprocess.run([
        "openssl", "x509", "-req", "-in", str(leaf_csr),
        "-CA", str(ca_cert), "-CAkey", str(ca_key), "-CAcreateserial",
        "-out", str(leaf_cert), "-days", "1", "-extfile", str(ext_file),
    ], check=True, capture_output=True)
    return ca_cert, ca_key, leaf_cert, leaf_key


def _recv_exact(sock, count: int) -> bytes:
    buf = bytearray()
    while len(buf) < count:
        chunk = sock.recv(count - len(buf))
        if not chunk:
            raise EOFError("socket closed")
        buf.extend(chunk)
    return bytes(buf)


def _ws_read_text_frame(sock) -> str | None:
    try:
        hdr = _recv_exact(sock, 2)
    except (EOFError, OSError):
        return None
    opcode = hdr[0] & 0x0F
    if opcode == 0x8:  # close
        return None
    masked = bool(hdr[1] & 0x80)
    length = hdr[1] & 0x7F
    if length == 126:
        length = struct.unpack("!H", _recv_exact(sock, 2))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(sock, 8))[0]
    mask = _recv_exact(sock, 4) if masked else b""
    payload = bytearray(_recv_exact(sock, length))
    if masked:
        for i in range(length):
            payload[i] ^= mask[i % 4]
    return payload.decode("utf-8")


def _ws_send_text_frame(sock, text: str) -> None:
    data = text.encode("utf-8")
    length = len(data)
    if length < 126:
        header = bytes([0x81, length])
    elif length < 65536:
        header = struct.pack("!BBH", 0x81, 126, length)
    else:
        header = struct.pack("!BBQ", 0x81, 127, length)
    sock.sendall(header + data)


def _start_endpoint(label: str, cert_path, key_path, requests_log: list, lock: threading.Lock):
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self._handle()

        def do_POST(self):
            self._handle()

        def _handle(self):
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length else b""
            host = self.headers.get("Host", "")
            with lock:
                requests_log.append((label, host, self.command, self.path, body))
            if self.path == "/disconnect":
                # Drop connection AFTER receiving full request body (non-repeatable write test).
                self.close_connection = True
                return
            if self.path in ("/401", "/403", "/500", "/503"):
                code = int(self.path[1:])
                payload = json.dumps({"origin": label, "status": code}).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            if self.path == "/ws-403":
                self.send_response(403)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if self.path.startswith("/ws") or self.path.startswith("/api/ws/"):
                key = self.headers["Sec-WebSocket-Key"]
                digest = hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()
                self.send_response(101)
                self.send_header("Upgrade", "websocket")
                self.send_header("Connection", "Upgrade")
                self.send_header("Sec-WebSocket-Accept", base64.b64encode(digest).decode())
                self.end_headers()
                self.wfile.flush()
                if "echo" in self.path:
                    self.connection.settimeout(5)
                    while True:
                        msg = _ws_read_text_frame(self.connection)
                        if msg is None:
                            break
                        _ws_send_text_frame(self.connection, f"{label}:{msg}")
                self.close_connection = True
                return
            payload = json.dumps({"origin": label, "host": host, "path": self.path}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args):
            pass

    class _Server(ThreadingHTTPServer):
        request_queue_size = 64
        allow_reuse_address = True

    server = _Server(("127.0.0.1", 0), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(str(cert_path), str(key_path))
    server.socket = ctx.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def _wait_for_probe_done(timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        snap = policy._route_cache.snapshot()
        if not snap["probe_in_flight"]:
            return
        time.sleep(0.01)
    raise AssertionError("background probe did not finish in time")


@pytest.fixture
def harness(tmp_path, monkeypatch):
    """Real loopback TLS primary + relay + rogue-TLS servers with fake clock & fingerprint."""
    ca_cert, ca_key, good_cert, good_key = _make_ca_and_leaf(
        tmp_path,
        prefix="good_",
        cn=PRIMARY_HOST,
        san=f"DNS:{PRIMARY_HOST},DNS:{RELAY_HOST},DNS:localhost,IP:127.0.0.1",
    )
    _, _, rogue_cert, rogue_key = _make_ca_and_leaf(
        tmp_path,
        prefix="rogue_",
        cn=PRIMARY_HOST,
        san=f"DNS:{PRIMARY_HOST},DNS:{RELAY_HOST}",
    )
    _, _, wrong_host_cert, wrong_host_key = _make_ca_and_leaf(
        tmp_path,
        prefix="wrong_",
        cn="other.invalid",
        san="DNS:other.invalid",
        ca_cert=ca_cert,
        ca_key=ca_key,
    )

    monkeypatch.setenv("SSL_CERT_FILE", str(ca_cert))
    for key in ("http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(policy, "_effective", True)
    monkeypatch.setattr(policy, "_error", None)
    policy.reset_route_cache()

    lock = threading.Lock()
    requests_log: list = []
    attempts: list = []
    clock = {"now": 100.0}
    fp = {"value": ("wifi-a",)}

    primary_srv = _start_endpoint("primary", good_cert, good_key, requests_log, lock)
    relay_srv = _start_endpoint("relay", good_cert, good_key, requests_log, lock)
    rogue_srv = _start_endpoint("rogue", rogue_cert, rogue_key, requests_log, lock)
    wrong_host_srv = _start_endpoint("wrong_host", wrong_host_cert, wrong_host_key, requests_log, lock)

    # Closed port yields fast deterministic ECONNREFUSED on all OSes.
    with socket.socket() as tmp_sock:
        tmp_sock.bind(("127.0.0.1", 0))
        closed_port = tmp_sock.getsockname()[1]

    state = {
        "primary_mode": "ok",  # ok | dns | refused | rogue_tls | wrong_host | delay_refused
        "relay_mode": "ok",    # ok | dns | refused | rogue_tls | wrong_host
        "primary_delay": 0.0,
    }

    monkeypatch.setattr(policy, "_now", lambda: clock["now"])
    monkeypatch.setattr(policy, "_network_fingerprint", lambda: fp["value"])

    orig_getaddrinfo = socket.getaddrinfo

    def resolve_local(host, port, *args, **kwargs):
        if host == PRIMARY_HOST:
            with lock:
                attempts.append(PRIMARY_HOST)
                mode = state["primary_mode"]
                delay = state["primary_delay"]
            if delay > 0:
                time.sleep(delay)
            if mode == "dns":
                raise socket.gaierror(socket.EAI_NONAME, "injected primary DNS failure")
            if mode in ("refused", "delay_refused"):
                return orig_getaddrinfo("127.0.0.1", closed_port, *args, **kwargs)
            if mode == "rogue_tls":
                return orig_getaddrinfo("127.0.0.1", rogue_srv.server_port, *args, **kwargs)
            if mode == "wrong_host":
                return orig_getaddrinfo("127.0.0.1", wrong_host_srv.server_port, *args, **kwargs)
            return orig_getaddrinfo("127.0.0.1", primary_srv.server_port, *args, **kwargs)
        if host == RELAY_HOST:
            with lock:
                attempts.append(RELAY_HOST)
                mode = state["relay_mode"]
            if mode == "dns":
                raise socket.gaierror(socket.EAI_NONAME, "injected relay DNS failure")
            if mode == "refused":
                return orig_getaddrinfo("127.0.0.1", closed_port, *args, **kwargs)
            if mode == "rogue_tls":
                return orig_getaddrinfo("127.0.0.1", rogue_srv.server_port, *args, **kwargs)
            if mode == "wrong_host":
                return orig_getaddrinfo("127.0.0.1", wrong_host_srv.server_port, *args, **kwargs)
            return orig_getaddrinfo("127.0.0.1", relay_srv.server_port, *args, **kwargs)
        return orig_getaddrinfo(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", resolve_local)
    try:
        yield {
            "state": state,
            "attempts": attempts,
            "requests": requests_log,
            "clock": clock,
            "fp": fp,
            "lock": lock,
            "primary_port": primary_srv.server_port,
            "relay_port": relay_srv.server_port,
            "tmp_path": tmp_path,
        }
    finally:
        policy.reset_route_cache()
        for srv in (primary_srv, relay_srv, rogue_srv, wrong_host_srv):
            srv.shutdown()
            srv.server_close()


def _direct_get_json(path: str) -> dict:
    conn = policy.direct_http_connection(PRIMARY_HTTPS + path, timeout=5)
    try:
        conn.request("GET", path)
        resp = conn.getresponse()
        raw = resp.read()
        assert resp.status == 200
        return json.loads(raw)
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Layer 1: Core route cache, fallback, single-flight probe, recovery & safety
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("failure_mode", ["dns", "refused"])
def test_first_fallback_then_immediate_relay_across_http_direct_and_ws(harness, failure_mode):
    state, attempts = harness["state"], harness["attempts"]
    state["primary_mode"] = failure_mode

    # First HTTP request tries primary, fails, falls back to relay, and caches relay route.
    res = request_json(method="GET", base_url=PRIMARY_HTTPS, path="/first")
    assert res["origin"] == "relay"
    assert attempts == [PRIMARY_HOST, RELAY_HOST]
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    # Even if primary would block for 2s on connect, subsequent HTTP/direct/WS requests
    # must go directly to relay without waiting for primary.
    state["primary_delay"] = 2.0
    attempts.clear()
    t0 = time.perf_counter()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/http-2")["origin"] == "relay"
    assert _direct_get_json("/direct-2")["origin"] == "relay"
    ws = policy.connect_websocket(PRIMARY_WSS + "/ws", timeout=2)
    try:
        assert ws.getstatus() == 101
    finally:
        ws.close(timeout=0)
    elapsed = time.perf_counter() - t0
    assert elapsed < 0.5, f"subsequent requests should not wait on primary (took {elapsed:.2f}s)"
    assert attempts == [RELAY_HOST, RELAY_HOST, RELAY_HOST]


def test_ws_first_fallback_caches_relay_for_subsequent_http_and_ws(harness):
    state, attempts = harness["state"], harness["attempts"]
    state["primary_mode"] = "refused"

    ws = policy.connect_websocket(PRIMARY_WSS + "/ws", timeout=2)
    try:
        assert ws.getstatus() == 101
    finally:
        ws.close(timeout=0)
    assert attempts == [PRIMARY_HOST, RELAY_HOST]

    attempts.clear()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/after-ws")["origin"] == "relay"
    assert _direct_get_json("/direct-after-ws")["origin"] == "relay"
    assert attempts == [RELAY_HOST, RELAY_HOST]


def test_both_primary_and_relay_down_does_not_cache_relay(harness):
    state = harness["state"]
    state["primary_mode"] = "refused"
    state["relay_mode"] = "refused"

    with pytest.raises(RuntimeErrorResponse):
        request_json(method="GET", base_url=PRIMARY_HTTPS, path="/both-down")
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    with pytest.raises(OSError):
        policy.direct_http_connection(PRIMARY_HTTPS + "/both-down", timeout=2)
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    with pytest.raises(OSError):
        policy.connect_websocket(PRIMARY_WSS + "/ws", timeout=2)
    assert policy._route_cache.snapshot()["prefer_relay"] is False


def test_async_probe_single_flight_throttling_non_blocking_and_no_idle_polling(harness, monkeypatch):
    state, clock = harness["state"], harness["clock"]
    state["primary_mode"] = "dns"

    probe_started = threading.Event()
    release_probe = threading.Event()
    probe_calls = []
    probe_result = {"ok": False}

    def controlled_probe(timeout=None):
        probe_calls.append(clock["now"])
        probe_started.set()
        release_probe.wait(timeout=5)
        return probe_result["ok"]

    monkeypatch.setattr(policy, "_probe_primary", controlled_probe)

    # 1. Enter relay cache at t=100.
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/init")["origin"] == "relay"
    assert len(probe_calls) == 0

    # 2. Requests before _PROBE_INTERVAL must be throttled (0 probes).
    clock["now"] = 100.0 + policy._PROBE_INTERVAL - 0.1
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/throttled")["origin"] == "relay"
    assert len(probe_calls) == 0

    # 3. Advancing clock without requests must NOT trigger any background polling.
    clock["now"] = 500.0
    time.sleep(0.05)
    assert len(probe_calls) == 0

    # 4. At t=500, 8 concurrent requests arrive while probe blocks on release_probe:
    #    - Only 1 single-flight probe starts.
    #    - All 8 requests return immediately via relay without waiting for the blocked probe!
    t0 = time.perf_counter()
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(
            lambda i: request_json(method="GET", base_url=PRIMARY_HTTPS, path=f"/burst-{i}")["origin"],
            range(8),
        ))
    elapsed = time.perf_counter() - t0
    assert results == ["relay"] * 8
    assert elapsed < 0.5, f"requests must not block on background probe (took {elapsed:.2f}s)"
    assert probe_started.wait(timeout=1.0)
    assert len(probe_calls) == 1

    # 5. While probe #1 is still running, even advancing clock far ahead launches NO second probe.
    clock["now"] = 900.0
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/still-in-flight")["origin"] == "relay"
    assert len(probe_calls) == 1

    # 6. Probe #1 finishes with False at t=900 -> cooldown resets to 900 + _PROBE_INTERVAL.
    release_probe.set()
    _wait_for_probe_done()
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    clock["now"] = 900.0 + policy._PROBE_INTERVAL - 1.0
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/post-fail-cooldown")["origin"] == "relay"
    assert len(probe_calls) == 1

    # 7. After cooldown expires, next request launches probe #2 which succeeds -> route resets to primary.
    probe_started.clear()
    release_probe.clear()
    probe_result["ok"] = True
    clock["now"] = 900.0 + policy._PROBE_INTERVAL + 0.1
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/trigger-recover")["origin"] == "relay"
    assert probe_started.wait(timeout=1.0)
    assert len(probe_calls) == 2
    release_probe.set()
    _wait_for_probe_done()
    assert policy._route_cache.snapshot()["prefer_relay"] is False


def test_real_probe_recovery_switches_only_new_connections_and_preserves_existing_ws(harness):
    state, attempts, clock = harness["state"], harness["attempts"], harness["clock"]
    state["primary_mode"] = "refused"

    # Establish an active WS connection while primary is down -> lands on relay and stays open.
    ws_old = policy.connect_websocket(PRIMARY_WSS + "/ws/echo", timeout=3)
    try:
        ws_old.send("before-recovery")
        assert ws_old.recv() == "relay:before-recovery"
        assert policy._route_cache.snapshot()["prefer_relay"] is True

        # Primary comes back online.
        state["primary_mode"] = "ok"
        attempts.clear()

        # Advance clock past probe interval; this request goes immediately to relay AND launches
        # a real DNS+TCP+TLS probe to primary.
        clock["now"] += policy._PROBE_INTERVAL + 1.0
        assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/trigger")["origin"] == "relay"
        _wait_for_probe_done()
        assert policy._route_cache.snapshot()["prefer_relay"] is False

        # Existing WS connection MUST remain untouched and keep talking on relay!
        ws_old.send("after-recovery")
        assert ws_old.recv() == "relay:after-recovery"

        # New HTTP, direct_http_connection, and new WS connections all switch back to primary!
        attempts.clear()
        assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/new-http")["origin"] == "primary"
        assert _direct_get_json("/new-direct")["origin"] == "primary"
        ws_new = policy.connect_websocket(PRIMARY_WSS + "/ws/echo", timeout=3)
        try:
            ws_new.send("hello-new")
            assert ws_new.recv() == "primary:hello-new"
        finally:
            ws_new.close(timeout=0)
        assert attempts == [PRIMARY_HOST, PRIMARY_HOST, PRIMARY_HOST]
    finally:
        ws_old.close(timeout=0)


def test_network_change_and_core_restart_force_reevaluation(harness):
    state, attempts, clock, fp = harness["state"], harness["attempts"], harness["clock"], harness["fp"]
    prefs_path = harness["tmp_path"] / "network-settings.json"
    prefs = policy.NetworkPreferences(prefs_path)
    prefs.save(True)
    policy.NetworkPreferences(prefs_path)
    before_disk = prefs_path.read_text(encoding="utf-8")

    # Fallback to relay on wifi-a.
    state["primary_mode"] = "dns"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/on-wifi-a")["origin"] == "relay"
    assert policy._route_cache.snapshot()["prefer_relay"] is True
    # Cache must stay purely in-memory, never mutating network-settings.json.
    assert prefs_path.read_text(encoding="utf-8") == before_disk

    # Primary becomes reachable AND network environment changes (wifi-a -> wifi-b)
    # well before _PROBE_INTERVAL has elapsed.
    state["primary_mode"] = "ok"
    fp["value"] = ("wifi-b",)
    clock["now"] += policy._FINGERPRINT_CHECK_INTERVAL + 0.1
    attempts.clear()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/on-wifi-b")["origin"] == "primary"
    assert attempts == [PRIMARY_HOST]
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # Re-enter relay cache, then simulate Core restart via NetworkPreferences re-init.
    state["primary_mode"] = "refused"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/before-restart")["origin"] == "relay"
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    state["primary_mode"] = "ok"
    attempts.clear()
    policy.NetworkPreferences(prefs_path)  # simulated Core restart
    assert policy._route_cache.snapshot()["prefer_relay"] is False
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/after-restart")["origin"] == "primary"
    assert attempts == [PRIMARY_HOST]


def test_relay_failure_falls_back_to_primary_only_before_send_for_http_direct_and_ws(harness):
    state, attempts = harness["state"], harness["attempts"]

    # 1. HTTP open_business: relay cached -> relay connect fails -> clears cache & succeeds on primary.
    state["primary_mode"] = "refused"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/seed-http")["origin"] == "relay"
    state["primary_mode"] = "ok"
    state["relay_mode"] = "refused"
    attempts.clear()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/relay-down-http")["origin"] == "primary"
    assert attempts == [RELAY_HOST, PRIMARY_HOST]
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # 2. direct_http_connection: same pre-send fallback.
    state["relay_mode"] = "ok"
    state["primary_mode"] = "refused"
    assert _direct_get_json("/seed-direct")["origin"] == "relay"
    state["primary_mode"] = "ok"
    state["relay_mode"] = "dns"
    attempts.clear()
    assert _direct_get_json("/relay-down-direct")["origin"] == "primary"
    assert attempts == [RELAY_HOST, PRIMARY_HOST]
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # 3. connect_websocket: same pre-send fallback.
    state["relay_mode"] = "ok"
    state["primary_mode"] = "refused"
    ws = policy.connect_websocket(PRIMARY_WSS + "/ws/echo", timeout=2)
    ws.close(timeout=0)
    state["primary_mode"] = "ok"
    state["relay_mode"] = "refused"
    attempts.clear()
    ws = policy.connect_websocket(PRIMARY_WSS + "/ws/echo", timeout=2)
    try:
        ws.send("ping")
        assert ws.recv() == "primary:ping"
    finally:
        ws.close(timeout=0)
    assert attempts == [RELAY_HOST, PRIMARY_HOST]
    assert policy._route_cache.snapshot()["prefer_relay"] is False


def test_no_replay_after_business_data_sent_on_primary_or_cached_relay(harness):
    state, reqs = harness["state"], harness["requests"]

    # 1. On primary: POST /disconnect drops after receiving body -> NEVER replayed to relay.
    with pytest.raises(ConnectionError):
        request_json(method="POST", base_url=PRIMARY_HTTPS, path="/disconnect", payload={"op": "write-1"})
    primary_writes = [r for r in reqs if r[3] == "/disconnect"]
    assert len(primary_writes) == 1 and primary_writes[0][0] == "primary"
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # 2. Switch to cached relay, then bring primary back so replay would succeed if it happened!
    state["primary_mode"] = "refused"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/enter-relay")["origin"] == "relay"
    state["primary_mode"] = "ok"
    reqs.clear()

    # POST /disconnect on cached relay drops AFTER relay receives body -> MUST NOT replay to primary!
    with pytest.raises(ConnectionError):
        request_json(method="POST", base_url=PRIMARY_HTTPS, path="/disconnect", payload={"op": "write-2"})
    relay_writes = [r for r in reqs if r[3] == "/disconnect"]
    assert len(relay_writes) == 1 and relay_writes[0][0] == "relay"
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    # WS 403 rejection on cached relay -> MUST NOT replay to primary!
    reqs.clear()
    with pytest.raises(websocket.WebSocketBadStatusException):
        policy.connect_websocket(PRIMARY_WSS + "/ws-403", timeout=2)
    ws_hits = [r for r in reqs if r[3] == "/ws-403"]
    assert len(ws_hits) == 1 and ws_hits[0][0] == "relay"


@pytest.mark.parametrize("bad_tls_mode", ["rogue_tls", "wrong_host"])
def test_tls_and_auth_boundaries_preserved_on_primary_relay_and_probe(harness, bad_tls_mode):
    state, attempts, clock = harness["state"], harness["attempts"], harness["clock"]

    # 1. Primary bad TLS -> never fall back to relay, never cache relay.
    state["primary_mode"] = bad_tls_mode
    with pytest.raises(urllib.error.URLError) as exc_info:
        policy.open_business(PRIMARY_HTTPS + "/tls-http", timeout=2)
    assert isinstance(exc_info.value.reason, ssl.SSLCertVerificationError)
    with pytest.raises(ssl.SSLCertVerificationError):
        policy.direct_http_connection(PRIMARY_HTTPS + "/tls-direct", timeout=2)
    with pytest.raises(ssl.SSLCertVerificationError):
        policy.connect_websocket(PRIMARY_WSS + "/ws", timeout=2)
    assert all(h == PRIMARY_HOST for h in attempts)
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # 2. HTTP 401/403/500 on primary -> never fall back to relay.
    state["primary_mode"] = "ok"
    attempts.clear()
    for code in (401, 403, 500):
        with pytest.raises(RuntimeErrorResponse) as err:
            request_json(method="GET", base_url=PRIMARY_HTTPS, path=f"/{code}")
        assert err.value.status_code == code
    assert all(h == PRIMARY_HOST for h in attempts)
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    # 3. Enter relay cache, then primary serves bad TLS -> probe MUST reject bad TLS and stay on relay!
    state["primary_mode"] = "refused"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/seed")["origin"] == "relay"
    state["primary_mode"] = bad_tls_mode
    clock["now"] += policy._PROBE_INTERVAL + 1.0
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/probe-bad-tls")["origin"] == "relay"
    _wait_for_probe_done()
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    # 3b. HTTP 401/403/500 on cached relay -> never fall back to primary.
    state["primary_mode"] = "ok"
    attempts.clear()
    for code in (401, 403, 500):
        with pytest.raises(RuntimeErrorResponse) as err:
            request_json(method="GET", base_url=PRIMARY_HTTPS, path=f"/{code}")
        assert err.value.status_code == code
    assert all(h == RELAY_HOST for h in attempts)
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    # 4. Cached relay serves bad TLS -> MUST raise SSLCertVerificationError, NEVER fall back to primary!
    state["primary_mode"] = "ok"
    state["relay_mode"] = bad_tls_mode
    attempts.clear()
    with pytest.raises(urllib.error.URLError) as exc_info:
        policy.open_business(PRIMARY_HTTPS + "/relay-bad-tls", timeout=2)
    assert isinstance(exc_info.value.reason, ssl.SSLCertVerificationError)
    with pytest.raises(ssl.SSLCertVerificationError):
        policy.direct_http_connection(PRIMARY_HTTPS + "/relay-bad-tls-direct", timeout=2)
    with pytest.raises(ssl.SSLCertVerificationError):
        policy.connect_websocket(PRIMARY_WSS + "/ws", timeout=2)
    assert all(h == RELAY_HOST for h in attempts)


def test_explicit_disable_and_non_target_urls_unchanged(harness, monkeypatch):
    state, attempts, clock = harness["state"], harness["attempts"], harness["clock"]
    state["primary_mode"] = "refused"

    # Enter relay cache while enhancement is enabled.
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/seed")["origin"] == "relay"
    assert policy._route_cache.snapshot()["prefer_relay"] is True

    # Non-target URLs (even past probe interval) never hit relay and never trigger primary probe.
    probe_calls = []
    orig_probe = policy._probe_primary
    monkeypatch.setattr(policy, "_probe_primary", lambda timeout=None: (probe_calls.append(1), orig_probe(timeout))[1])
    clock["now"] += policy._PROBE_INTERVAL + 10.0
    attempts.clear()
    non_target_url = f"https://localhost:{harness['primary_port']}/non-target"
    with policy.open_business(non_target_url, timeout=2) as resp:
        assert json.load(resp)["origin"] == "primary"
    conn = policy.direct_http_connection(non_target_url, timeout=2)
    try:
        conn.request("GET", "/non-target-direct")
        resp = conn.getresponse()
        assert resp.status == 200 and json.loads(resp.read())["origin"] == "primary"
    finally:
        conn.close()
    ws = policy.connect_websocket(f"wss://localhost:{harness['primary_port']}/ws/echo", timeout=2)
    try:
        ws.send("local")
        assert ws.recv() == "primary:local"
    finally:
        ws.close(timeout=0)
    assert attempts == []
    assert probe_calls == []

    # Explicitly disable network enhancement via prefs.save(False) + restart -> resets cache & disables relay.
    prefs_path = harness["tmp_path"] / "disable-settings.json"
    prefs_path.write_text(json.dumps({"version": 1, "force_direct": True}), encoding="utf-8")
    prefs = policy.NetworkPreferences(prefs_path)
    state["primary_mode"] = "refused"
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/before-save-off")["origin"] == "relay"
    assert policy._route_cache.snapshot()["prefer_relay"] is True
    # Saving False alone never mutates the running process generation.
    saved = prefs.save(False)
    assert saved["saved"] is False and saved["core_effective"] is True and saved["restart_required"] is True
    assert policy.relay_enabled() is True
    # After Core restart with force_direct=False, cache is cleared and relay is disabled.
    policy.NetworkPreferences(prefs_path)
    assert policy.relay_enabled() is False
    assert policy._route_cache.snapshot()["prefer_relay"] is False
    attempts.clear()
    with pytest.raises(RuntimeErrorResponse):
        request_json(method="GET", base_url=PRIMARY_HTTPS, path="/disabled-fail")
    assert attempts == [PRIMARY_HOST]
    assert probe_calls == []

    # And when primary is healthy with enhancement disabled, requests hit primary normally.
    state["primary_mode"] = "ok"
    attempts.clear()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/disabled-ok")["origin"] == "primary"
    assert attempts == [PRIMARY_HOST]


def test_stale_probe_and_thread_start_failure_and_concurrent_stress(harness, monkeypatch):
    state, clock = harness["state"], harness["clock"]
    state["primary_mode"] = "refused"

    # 1. Stale probe generation guard:
    #    Probe starts on gen=1; while blocked, relay fails (gen=2) and falls back again (gen=3);
    #    stale probe returns True -> MUST NOT clear gen=3's relay cache.
    probe_started = threading.Event()
    release_probe = threading.Event()

    def slow_true_probe(timeout=None):
        probe_started.set()
        release_probe.wait(timeout=5)
        return True

    monkeypatch.setattr(policy, "_probe_primary", slow_true_probe)
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/gen1")["origin"] == "relay"
    gen1 = policy._route_cache.snapshot()["generation"]

    clock["now"] += policy._PROBE_INTERVAL + 1.0
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/launch-stale")["origin"] == "relay"
    assert probe_started.wait(timeout=1.0)

    # Simulate relay failure -> primary ok -> primary fails again -> new relay epoch (gen3 != gen1).
    policy._route_cache.record_relay_failure(gen1)
    assert policy._route_cache.snapshot()["prefer_relay"] is False
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/gen3")["origin"] == "relay"
    gen3 = policy._route_cache.snapshot()["generation"]
    assert gen3 > gen1

    release_probe.set()
    time.sleep(0.05)
    assert policy._route_cache.snapshot()["prefer_relay"] is True
    assert policy._route_cache.snapshot()["generation"] == gen3

    # 2. Thread.start failure during probe launch must not break caller or wedge single-flight lock.
    policy.reset_route_cache()
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/seed-err")["origin"] == "relay"
    clock["now"] += policy._PROBE_INTERVAL + 1.0
    orig_start = threading.Thread.start

    def fail_probe_start(self):
        if self.name.startswith("flops-primary-probe-"):
            raise RuntimeError("thread limit")
        return orig_start(self)

    monkeypatch.setattr(threading.Thread, "start", fail_probe_start)
    assert request_json(method="GET", base_url=PRIMARY_HTTPS, path="/probe-launch-err")["origin"] == "relay"
    assert policy._route_cache.snapshot()["probe_in_flight"] is False
    monkeypatch.setattr(threading.Thread, "start", orig_start)

    # 3. Concurrent mixed HTTP + direct_http_connection + WS stress with real probing.
    policy.reset_route_cache()
    active_probes = {"cur": 0, "max": 0}
    probe_lock = threading.Lock()
    real_probe = policy._probe_primary

    def tracked_probe(timeout=None):
        with probe_lock:
            active_probes["cur"] += 1
            active_probes["max"] = max(active_probes["max"], active_probes["cur"])
        try:
            time.sleep(0.02)
            return state["primary_mode"] == "ok"
        finally:
            with probe_lock:
                active_probes["cur"] -= 1

    monkeypatch.setattr(policy, "_probe_primary", tracked_probe)
    state["primary_mode"] = "refused"
    state["relay_mode"] = "ok"

    def worker(idx: int) -> str:
        if idx % 3 == 0:
            return request_json(method="GET", base_url=PRIMARY_HTTPS, path=f"/c-{idx}")["origin"]
        if idx % 3 == 1:
            return _direct_get_json(f"/d-{idx}")["origin"]
        ws = policy.connect_websocket(PRIMARY_WSS + "/ws/echo", timeout=3)
        try:
            ws.send(f"m{idx}")
            return ws.recv().split(":", 1)[0]
        finally:
            ws.close(timeout=0)

    with ThreadPoolExecutor(max_workers=12) as pool:
        batch1 = list(pool.map(worker, range(18)))
    assert all(origin == "relay" for origin in batch1)

    state["primary_mode"] = "ok"
    clock["now"] += policy._PROBE_INTERVAL + 1.0
    with ThreadPoolExecutor(max_workers=12) as pool:
        batch2 = list(pool.map(worker, range(18, 36)))
    assert all(origin in ("primary", "relay") for origin in batch2)
    _wait_for_probe_done()
    assert active_probes["max"] == 1
    assert policy._route_cache.snapshot()["prefer_relay"] is False

    with ThreadPoolExecutor(max_workers=8) as pool:
        batch3 = list(pool.map(worker, range(36, 48)))
    assert all(origin == "primary" for origin in batch3)
    monkeypatch.setattr(policy, "_probe_primary", real_probe)


# ---------------------------------------------------------------------------
# Layer 2: DesktopGateway integration & real OS network fingerprint sanity
# ---------------------------------------------------------------------------


def test_desktop_gateway_http_and_ws_share_core_fallback_cache_and_recovery(harness):
    state, attempts, clock = harness["state"], harness["attempts"], harness["clock"]
    state["primary_mode"] = "refused"

    gateway = DesktopGateway()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        desc = gateway.descriptor()
        assert desc["enabled"] is True

        def gw_get(path: str) -> dict:
            req = urllib.request.Request(
                f"http://127.0.0.1:{desc['httpPort']}{path}",
                headers={
                    "X-Flops-Desktop-Gateway": desc["ticket"],
                    "Origin": "http://localhost:4000",
                    "Authorization": "Bearer fixture-token",
                },
            )
            with opener.open(req, timeout=5) as resp:
                assert resp.status == 200
                return json.load(resp)

        def gw_ws(path: str):
            return websocket.create_connection(
                f"ws://127.0.0.1:{desc['wsPort']}/{desc['ticket']}/{path.lstrip('/')}",
                origin="http://localhost:4000",
                timeout=5,
            )

        # First gateway HTTP request fails on primary and falls back to relay.
        assert gw_get("/api/conversations/fixture/meta")["origin"] == "relay"
        assert attempts == [PRIMARY_HOST, RELAY_HOST]

        # Subsequent gateway HTTP & WS requests go straight to relay without retrying primary.
        attempts.clear()
        assert gw_get("/api/conversations/fixture/meta")["origin"] == "relay"
        ws_old = gw_ws("/api/ws/terminal?echo=1")
        try:
            ws_old.send("gw-before")
            assert ws_old.recv() == "relay:gw-before"
            assert attempts == [RELAY_HOST, RELAY_HOST]

            # Primary recovers -> advance clock -> trigger probe via gateway HTTP -> wait for probe.
            state["primary_mode"] = "ok"
            clock["now"] += policy._PROBE_INTERVAL + 1.0
            assert gw_get("/api/conversations/fixture/meta")["origin"] == "relay"
            _wait_for_probe_done()
            assert policy._route_cache.snapshot()["prefer_relay"] is False

            # Old gateway WS stays alive on relay!
            ws_old.send("gw-after")
            assert ws_old.recv() == "relay:gw-after"

            # New gateway HTTP and new gateway WS use primary!
            attempts.clear()
            assert gw_get("/api/conversations/fixture/meta")["origin"] == "primary"
            ws_new = gw_ws("/api/ws/terminal?echo=1")
            try:
                ws_new.send("gw-new")
                assert ws_new.recv() == "primary:gw-new"
            finally:
                ws_new.close(timeout=0)
            assert attempts == [PRIMARY_HOST, PRIMARY_HOST]
        finally:
            ws_old.close(timeout=0)
    finally:
        gateway.stop()


def test_real_os_network_fingerprint_is_stable_and_degrades_gracefully(monkeypatch):
    t0 = time.perf_counter()
    fp1 = policy._network_fingerprint()
    fp2 = policy._network_fingerprint()
    elapsed = time.perf_counter() - t0
    assert isinstance(fp1, tuple) and len(fp1) == 3
    assert fp1 == fp2
    assert elapsed < 1.0

    # Verify graceful degradation if psutil raises at runtime.
    import psutil

    monkeypatch.setattr(psutil, "net_if_stats", lambda: (_ for _ in ()).throw(OSError("denied")))
    degraded = policy._network_fingerprint()
    assert isinstance(degraded, tuple) and len(degraded) == 3
    assert degraded[0] is None
