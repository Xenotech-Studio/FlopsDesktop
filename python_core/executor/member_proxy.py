"""Loopback CONNECT gateway for the member proxy v1 protocol.

The listener is deliberately not an OS user boundary. Credentials stay in Core.
"""
from __future__ import annotations

import ipaddress
import json
import re
import secrets
import select
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit, urlunsplit
from .coding_agent_diagnostics import TerminalEvent

try:
    import websocket
except ImportError:
    websocket = None

WINDOW = 262144
CHUNK = 32768
MAX_HEADER = 16384
PORT = 17890
PROBE_TARGETS = {
    "agy": ("daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"),
    "claude": ("api.anthropic.com",),
    "codex": ("chatgpt.com", "api.openai.com"),
    "cursor": ("api2.cursor.sh", "api5.cursor.sh"),
}
BRIDGE_ERRORS = frozenset({
    "membership_required", "invalid_token", "revoked", "quota_exceeded", "service_unavailable", "busy",
})
PROBE_TIMEOUT = 8.0
PROBE_REUSE = 10.0
PROBE_FRESHNESS = 120.0
FAILURE_FRESHNESS = 180.0
_TUNNEL_DIAGNOSTIC_BY_REASON = {
    event.value[1]: event for event in TerminalEvent if event.value[0] == "tunnel"
}

TUNNEL_ERRORS = frozenset({
    "membership_required", "invalid_token", "revoked", "target_denied", "busy",
    "quota_exceeded", "upstream_unavailable", "service_unavailable", "session_expired",
    "protocol_error",
})
LOCAL_CONNECT_ERRORS = frozenset({"account_status_failed", "relay_connect_failed"})


class ProxyError(Exception):
    pass


def _session_key(session):
    if session is None or not session.access_token:
        return None
    return session.user_id, session.access_token, session.device_id, session.server_base_url


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError()
    return remaining


def _probe_header(conn, deadline):
    header = bytearray()
    while not header.endswith(b"\r\n\r\n"):
        conn.settimeout(_remaining(deadline))
        part = conn.recv(1)
        if not part or len(header) >= MAX_HEADER:
            raise OSError("incomplete or oversized HTTP header")
        header.extend(part)
    return bytes(header)


def _probe_tls(port, host, deadline, *, verify_tls=True, probe_key=None, record=None):
    """Authenticate a fixed provider hostname through the normal CONNECT path."""
    authority = f"{host}:443"
    stage = "connect_failed"
    attempt_id = secrets.token_hex(16)
    phase_started = time.monotonic()

    def finish(reason, tls_result=None):
        if record is not None:
            phase = "target_tls" if stage == "tls_failed" else "relay_ready"
            result = tls_result or reason or ("passed" if phase == "target_tls" else "ready")
            record(attempt_id, phase, result, int((time.monotonic() - phase_started) * 1000))
        return reason

    try:
        with socket.create_connection(("127.0.0.1", port), _remaining(deadline)) as conn:
            conn.settimeout(_remaining(deadline))
            probe_header = (f"X-Flops-Probe: {probe_key}\r\nX-Flops-Probe-Attempt-ID: {attempt_id}\r\n"
                            if probe_key is not None else "")
            conn.sendall(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n{probe_header}\r\n".encode("ascii"))
            header = _probe_header(conn, deadline)
            if not re.fullmatch(rb"HTTP/1\.[01] 200(?: [^\r\n]*)?", header.split(b"\r\n", 1)[0]):
                for line in header.split(b"\r\n")[1:]:
                    name, _, value = line.partition(b":")
                    if name.lower() == b"x-flops-proxy-error":
                        code = value.strip().decode("ascii", errors="replace")
                        if code in TUNNEL_ERRORS or code in LOCAL_CONNECT_ERRORS:
                            return finish(code)
                return finish(stage)
            finish(None)
            if not verify_tls:
                return None
            stage = "tls_failed"
            phase_started = time.monotonic()
            from ..shared.tls import augment_ssl_context_with_certifi

            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_default_certs()
            augment_ssl_context_with_certifi(context)
            conn.settimeout(_remaining(deadline))
            with context.wrap_socket(conn, server_hostname=host):
                _remaining(deadline)
                return finish(None)
    except TimeoutError:
        return finish("probe_timeout", "tls_timeout" if stage == "tls_failed" else None)
    except OSError as exc:
        if stage != "tls_failed":
            return finish(stage)
        if isinstance(exc, ssl.SSLCertVerificationError):
            return finish(stage, "tls_certificate_failed")
        if isinstance(exc, (ssl.SSLEOFError, ssl.SSLZeroReturnError)):
            return finish(stage, "tls_eof")
        return finish(stage, "tls_io_failed")


def _client_gone(client):
    try:
        return bool(select.select([client], [], [], 0)[0]) and not client.recv(1, socket.MSG_PEEK)
    except (OSError, ValueError):
        return True


def _wait_relay_ready(client, ws, on_close):
    """Release a pending relay when the CONNECT caller cancels before ready."""
    deadline = time.monotonic() + 10
    while not _client_gone(client):
        ws.settimeout(min(0.2, _remaining(deadline)))
        try:
            opcode, value = ws.recv_data()
            if opcode == websocket.ABNF.OPCODE_CLOSE:
                on_close(value)
                raise ProxyError("relay closed before ready")
            return value
        except websocket.WebSocketTimeoutException:
            continue
    return None


def _relay_url(base: str) -> str:
    from ..shared.network_policy import public_https_url

    parsed = urlsplit(public_https_url(base))
    if not parsed.hostname or parsed.username or parsed.password:
        raise ProxyError("invalid server address")
    host = parsed.hostname.lower()
    loopback = host == "localhost"
    try:
        loopback = loopback or ipaddress.ip_address(host).is_loopback
    except ValueError:
        pass
    if parsed.scheme == "https":
        scheme = "wss"
    elif parsed.scheme == "http" and loopback:
        scheme = "ws"
    else:
        raise ProxyError("member proxy requires TLS")
    return urlunsplit((scheme, parsed.netloc, "/api/ws/member-proxy/v1", "", ""))


def member_status(session):
    """Fetch authoritative status without redirects, ambient proxies or caching."""
    from ..shared.network_policy import direct_http_connection

    parsed = urlsplit(_relay_url(session.server_base_url))
    base = urlunsplit(("https" if parsed.scheme == "wss" else "http", parsed.netloc, "", "", ""))
    conn = None
    try:
        conn = direct_http_connection(base, timeout=10)
        conn.request("GET", "/api/member-proxy/v1/status", headers={"Authorization": "Bearer " + session.access_token})
        response = conn.getresponse()
        if response.status == 401:
            raise ProxyError("member proxy login expired")
        if response.status != 200:
            raise ProxyError("member proxy status unavailable")
        raw = response.read(4097)
        if len(raw) > 4096:
            raise ProxyError("member proxy status invalid")
        value = json.loads(raw)
        if not isinstance(value, dict) or type(value.get("eligible")) is not bool or type(value.get("configured")) is not bool:
            raise ProxyError("member proxy status invalid")
        return value["eligible"], value["configured"]
    except ProxyError:
        raise
    except Exception:
        raise ProxyError("member proxy status unavailable") from None
    finally:
        if conn is not None:
            conn.close()


def _target(header: bytes) -> str:
    try:
        lines = header.decode("iso-8859-1").split("\r\n")
        method, authority, version = lines[0].split(" ")
        if method != "CONNECT" or version != "HTTP/1.1":
            raise ValueError()
        if not authority.endswith(":443") or authority.count(":") != 1:
            raise ValueError()
        host = authority[:-4]
        if not host or len(host) > 253 or any(not x or len(x) > 63 or x[0] == "-" or x[-1] == "-" or not all(c.isascii() and (c.isalnum() or c == "-") for c in x) for x in host.split(".")):
            raise ValueError()
        seen_host = False
        for line in lines[1:]:
            if not line:
                continue
            if ":" not in line or line[0].isspace():
                raise ValueError()
            key, value = line.split(":", 1)
            key = key.lower()
            if key in ("origin", "referer", "proxy-authorization", "transfer-encoding", "content-length") or key.startswith("sec-fetch-"):
                raise ValueError()
            if key == "host":
                if seen_host or value.strip().lower() != authority.lower():
                    raise ValueError()
                seen_host = True
        if not seen_host:
            raise ValueError()
        return host
    except (ValueError, UnicodeError):
        raise ProxyError("invalid CONNECT request") from None


class MemberProxy:
    def __init__(self, session_loader, port=PORT, status_loader=None, *, direct_relay=False, probe_agent=None,
                 diagnostics=None):
        if websocket is None:
            raise ProxyError("member proxy transport unavailable")
        self._session_loader = session_loader
        self._status_loader = status_loader
        self._direct_relay = direct_relay
        self._diagnostics = diagnostics
        self._probe_targets = None if probe_agent is None else PROBE_TARGETS[probe_agent]
        self._probe_key = secrets.token_hex(32)
        self._lock = threading.RLock()
        self._probe_lock = threading.Lock()
        self._observed_identity = None
        self._observations = {}
        self._clients = set()
        self._clients_changed = threading.Condition(self._lock)
        self._open_business_tunnels = {}
        self._limit = threading.BoundedSemaphore(32)
        self._stop = threading.Event()
        self._socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self._socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            self._socket.bind(("127.0.0.1", port))
            self._socket.listen(32)
            self._socket.settimeout(0.5)
        except OSError:
            self._socket.close()
            raise ProxyError("member proxy port unavailable") from None
        self.port = self._socket.getsockname()[1]
        self._listener = threading.Thread(target=self._accept, daemon=True, name="member-proxy-listener")
        self._listener.start()
        if self._status_loader is not None and self._probe_targets is None:
            threading.Thread(target=self._watch_accounts, daemon=True, name="member-proxy-account-watch").start()

    @property
    def listening(self):
        return not self._stop.is_set() and self._socket.fileno() != -1 and self._listener.is_alive()

    @staticmethod
    def _status(state, reason, checked_at=None, target=None, source="local", observed_reason=None):
        return {"state": state, "reason": reason, "checked_at": checked_at, "target": target,
                "source": source, "observed_reason": observed_reason}

    def _observe(self, identity, source, reason, host, route_started=None):
        if reason in BRIDGE_ERRORS:
            host = None
        elif not any(host in targets for targets in PROBE_TARGETS.values()):
            return
        with self._lock:
            if identity != _session_key(self._session_loader()):
                return
            if identity != self._observed_identity:
                self._observed_identity = identity
                self._observations.clear()
            now = time.monotonic()
            # A late close describes the route of that tunnel, not a more recent connection.
            order = now if route_started is None else route_started
            previous = self._observations.get(host)
            if previous and previous[4] > order:
                return
            if (source == "relay_ready" and previous and previous[0] == "probe" and previous[1] is None
                    and now - previous[2] <= PROBE_FRESHNESS):
                # A new CONNECT is evidence of relay recovery, but does not renew TLS proof.
                self._observations[host] = (*previous[:4], order)
                return
            self._observations[host] = source, reason, now, time.time(), order

    def _observed_status(self, targets, identity, *, reuse_only=False):
        if identity != self._observed_identity:
            return None
        shared = self._observations.get(None)
        findings = []
        proofs = []
        now = time.monotonic()
        for host in targets:
            local = self._observations.get(host)
            if shared and (not local or shared[4] >= local[4]):
                local, target = shared, None
            else:
                target = host
            if local is None:
                continue
            source, reason, observed, checked_at, _ = local
            if reuse_only and (source != "probe" or now - observed >= PROBE_REUSE):
                continue
            freshness = FAILURE_FRESHNESS if reason else PROBE_FRESHNESS
            if now - observed > freshness:
                stale = "relay_stale" if source == "relay_ready" else ("failure_stale" if reason else "probe_stale")
                findings.append((observed, self._status("unverified", stale, checked_at, target, source, reason)))
            elif source == "relay_ready":
                findings.append((observed, self._status("unverified", "relay_ready", checked_at, host, source)))
            elif reason:
                findings.append((observed, self._status("unavailable", reason, checked_at, target, source)))
            else:
                proofs.append((observed, self._status("available", "probe_passed", checked_at, host, source)))
        if proofs:
            return max(proofs, key=lambda item: item[0])[1]
        if findings:
            complete = len(findings) == len(targets)
            stale_proofs = [item for item in findings if item[1]["reason"] == "probe_stale"]
            if stale_proofs:
                return max(stale_proofs, key=lambda item: item[0])[1]
            _, latest = max(findings, key=lambda item: item[0])
            if latest["state"] == "unverified" or (complete and all(
                    status["state"] == "unavailable" for _, status in findings)):
                return latest
            if not reuse_only:
                return self._status("unverified", "alternate_unverified", latest["checked_at"], latest["target"],
                                    latest["source"], latest["reason"])
        return None

    def probe_status(self, agent):
        identity = _session_key(self._session_loader())
        with self._lock:
            return self._status_for_identity(agent, identity)

    def _status_for_identity(self, agent, identity):
        if not self.listening:
            return self._status("unavailable", "listener_unavailable")
        if identity is None:
            return self._status("unavailable", "session_changed")
        return self._observed_status(PROBE_TARGETS[agent], identity) or self._status("unverified", "not_checked")

    def terminal_status(self, agent):
        identity = _session_key(self._session_loader())
        with self._lock:
            status = self._status_for_identity(agent, identity)
            if identity is None or status["reason"] in ("listener_unavailable", "session_changed"):
                return status
            known = other = 0
            for tunnel_identity, host in self._open_business_tunnels.values():
                if tunnel_identity != identity:
                    continue
                if host in PROBE_TARGETS[agent]:
                    known += 1
                else:
                    other += 1
            return {**status, "open_target_tunnels": known, "open_other_tunnels": other}

    def verify_egress(self, agent, *, deadline=None, fresh=False, authorize_cached=False, expected_identity=None):
        if deadline is None:
            deadline = time.monotonic() + PROBE_TIMEOUT
        identity = _session_key(self._session_loader())
        if identity is None or (expected_identity is not None and identity != expected_identity):
            return self._status("unavailable", "session_changed", time.time())
        if not self._probe_lock.acquire(timeout=max(0, deadline - time.monotonic())):
            return self._status("unavailable", "probe_timeout", time.time(), source="probe")
        probe_events = []

        def candidate(host, index, until, **options):
            if self._diagnostics is not None:
                options["record"] = lambda attempt, phase, result, elapsed: probe_events.append(
                    (attempt, index, phase, result, elapsed))
            return _probe_tls(self.port, host, until, probe_key=self._probe_key, **options)

        try:
            if not self.listening:
                return self._status("unavailable", "listener_unavailable", time.time())
            if identity != _session_key(self._session_loader()):
                return self._status("unavailable", "session_changed", time.time())
            targets = PROBE_TARGETS[agent]
            with self._lock:
                cached = None if fresh else self._observed_status(targets, identity, reuse_only=True)
            if cached is not None and authorize_cached:
                if cached["state"] == "available":
                    host = cached["target"]
                    reason = candidate(host, targets.index(host) + 1, deadline, verify_tls=False)
                    if identity != _session_key(self._session_loader()):
                        return self._status("unavailable", "session_changed", time.time())
                    if reason is None:
                        _remaining(deadline)
                        # A real flow may have invalidated the proof during authorization.
                        latest = self.probe_status(agent)
                        return latest if latest == cached else self._status("unverified", "probe_changed", time.time())
                    self._observe(identity, "probe", reason, host)
                    return self._status("unavailable", reason, time.time())
                cached = None
            if cached is not None:
                _remaining(deadline)
                return cached
            for index, host in enumerate(targets):
                # Give the remaining routes an opportunity within the original budget.
                remaining = _remaining(deadline)
                attempt_deadline = min(deadline, time.monotonic() + remaining / (len(targets) - index))
                reason = candidate(host, index + 1, attempt_deadline)
                if identity != _session_key(self._session_loader()):
                    return self._status("unavailable", "session_changed", time.time())
                self._observe(identity, "probe", reason, host)
                if reason is None or reason in BRIDGE_ERRORS:
                    break
            return self.probe_status(agent)
        except TimeoutError:
            return self._status("unavailable", "probe_timeout", time.time(), source="probe")
        finally:
            self._probe_lock.release()
            if probe_events:
                self._diagnostics.submit_probe_events(probe_events, scope=(identity[3].rstrip("/"), identity[0]))

    def _watch_accounts(self):
        previous = None
        while not self._stop.wait(0.5):
            try:
                session = self._session_loader()
                identity = None if session is None else (session.user_id, session.access_token, session.device_id, session.server_base_url)
                if identity != previous:
                    previous = identity
                    if session is not None and session.access_token:
                        self._status_loader(session)
            except Exception:
                # The next launch/connection rechecks and reports failure.
                pass

    def close(self):
        with self._lock:
            if self._stop.is_set():
                return
            self._stop.set()
            self._socket.close()
            for client in self._clients:
                try:
                    client.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                client.close()

    def wait_for_shutdown(self, deadline):
        """Return the number of handlers still finishing at the shutdown deadline."""
        with self._clients_changed:
            self._clients_changed.wait_for(lambda: not self._clients, timeout=max(0, deadline - time.monotonic()))
            return len(self._clients)

    def _accept(self):
        while not self._stop.is_set():
            try:
                client, _ = self._socket.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            if not self._limit.acquire(False):
                client.close()
                continue
            with self._lock:
                if self._stop.is_set():
                    client.close()
                    self._limit.release()
                    break
                self._clients.add(client)
            threading.Thread(target=self._handle, args=(client,), daemon=True, name="member-proxy-client").start()

    def _handle(self, client):
        ws = None
        done = threading.Event()
        condition = threading.Condition()
        send_lock = threading.Lock()
        credit = [WINDOW]
        outstanding = [0]
        received_credit = [WINDOW]
        success = False
        identity = None
        internal_probe = False
        trace = None
        connect_failure = TerminalEvent.TUNNEL_CONNECT_FAILED
        route_started = time.monotonic()
        host = None
        handshake_stage = None
        remote_close_observed = False
        draining_close = threading.Event()

        def record(event, *, close_code=None):
            if trace is not None:
                trace.record(event, close_code=close_code)

        def record_remote_close(frame):
            nonlocal remote_close_observed, connect_failure
            remote_close_observed = True
            if not success:
                connect_failure = TerminalEvent.TUNNEL_DISCONNECTED
            code = int.from_bytes(frame[:2], "big") if isinstance(frame, bytes) and len(frame) >= 2 else None
            record(TerminalEvent.TUNNEL_REMOTE_CLOSED if success else TerminalEvent.TUNNEL_HELLO_CLOSED,
                   close_code=code if code is not None and 1000 <= code <= 4999 else None)

        def drain_remote_close():
            if trace is None or remote_close_observed:
                return
            relay_socket = ws.sock
            if relay_socket is None:
                return

            def expire():
                try:
                    relay_socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

            # A socket read timeout restarts on each ping or partial frame.
            # Shut down this relay socket at the absolute drain deadline.
            deadline = time.monotonic() + 0.15
            timer = threading.Timer(_remaining(deadline), expire)
            timer.daemon = True
            timer.start()
            try:
                while time.monotonic() < deadline:
                    ws.settimeout(_remaining(deadline))
                    opcode, frame = ws.recv_data(control_frame=True)
                    if opcode == websocket.ABNF.OPCODE_CLOSE:
                        record_remote_close(frame)
                        break
            except (OSError, TimeoutError, ProxyError, websocket.WebSocketException):
                pass
            finally:
                timer.cancel()

        def send_json(value):
            with send_lock:
                ws.send(json.dumps(value, separators=(",", ":")))
        def close_both():
            done.set()
            with condition:
                condition.notify_all()
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            if ws is not None:
                try:
                    relay_socket = ws.sock
                    if relay_socket is not None:
                        relay_socket.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                try:
                    ws.close(timeout=0.2)
                except Exception:
                    pass
        def observe_tunnel(reason, observed_host):
            if not internal_probe:
                self._observe(identity, "tunnel", reason, observed_host, route_started)
                if trace is not None:
                    event = _TUNNEL_DIAGNOSTIC_BY_REASON.get(reason)
                    if event is not None:
                        trace.record(event)

        try:
            client.settimeout(10)
            header = bytearray()
            deadline = time.monotonic() + 10
            while not header.endswith(b"\r\n\r\n"):
                if len(header) >= MAX_HEADER:
                    raise ProxyError("header too large")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise ProxyError("header timeout")
                client.settimeout(remaining)
                data = client.recv(1)
                if not data:
                    raise ProxyError("incomplete header")
                header.extend(data)
            try:
                host = _target(bytes(header))
            except ProxyError:
                client.sendall(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                return
            keys = [line.partition(b":")[2].strip() for line in header.split(b"\r\n")[1:]
                    if line.partition(b":")[0].lower() == b"x-flops-probe"]
            internal_probe = len(keys) == 1 and secrets.compare_digest(keys[0], self._probe_key.encode("ascii"))
            if self._probe_targets is not None and (host not in self._probe_targets or not internal_probe):
                client.sendall(b"HTTP/1.1 403 Proxy Error\r\nX-Flops-Proxy-Error: target_denied\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                return
            if not internal_probe and self._diagnostics is not None:
                session = self._session_loader()
                scope = (session.server_base_url.rstrip("/"), session.user_id) if session and session.access_token else None
                trace = self._diagnostics.trace("tunnel", scope=scope)
                record(TerminalEvent.TUNNEL_CONNECT_STARTED)
            else:
                session = self._session_loader()
            connect_failure = TerminalEvent.TUNNEL_ACCOUNT_UNAVAILABLE
            if session is None or not session.access_token:
                raise ProxyError("not logged in")
            identity = _session_key(session)
            if self._status_loader is not None:
                eligible, configured = self._status_loader(session)
                if not eligible:
                    observe_tunnel("membership_required", host)
                    client.sendall(b"HTTP/1.1 403 Proxy Error\r\nX-Flops-Proxy-Error: membership_required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    return
                if not configured:
                    raise ProxyError("member proxy status unavailable")
            if _client_gone(client):
                return
            connect_failure = TerminalEvent.TUNNEL_RELAY_UNAVAILABLE
            url = _relay_url(session.server_base_url)
            parsed_url = urlsplit(url)
            options = {"timeout": 10, "suppress_origin": True, "enable_multithread": True, "redirect_limit": 0}
            from ..shared.network_policy import connect_websocket
            handshake_stage = TerminalEvent.TUNNEL_WSS_FAILED
            ws = connect_websocket(
                url,
                always_direct=self._direct_relay or parsed_url.hostname in ("localhost", "127.0.0.1", "::1"),
                **options,
            )
            if _client_gone(client):
                return
            if ws.getstatus() != 101:
                raise ProxyError("relay upgrade rejected")
            record(TerminalEvent.TUNNEL_WSS_CONNECTED)
            handshake_stage = TerminalEvent.TUNNEL_HELLO_FAILED
            connect_failure = TerminalEvent.TUNNEL_PROTOCOL_ERROR
            # websocket-client otherwise allocates an unbounded peer-supplied
            # frame before returning it. Reject fragmentation and large frames.
            frame_buffer = ws.frame_buffer
            read_header, read_length = frame_buffer.recv_header, frame_buffer.recv_length
            def bounded_header():
                read_header()
                if not frame_buffer.header[0] or frame_buffer.header[4] == 0:
                    raise ProxyError("fragmented relay frame")
            def bounded_length():
                read_length()
                if frame_buffer.length > CHUNK + 5:
                    raise ProxyError("relay frame too large")
            frame_buffer.recv_header = bounded_header
            frame_buffer.recv_length = bounded_length
            hello = {"type": "hello", "version": 1, "access_token": session.access_token, "host": host, "port": 443}
            if trace is not None:
                hello["attempt_id"] = trace.trace_id
            elif internal_probe:
                attempts = [line.partition(b":")[2].strip() for line in header.split(b"\r\n")[1:]
                            if line.partition(b":")[0].lower() == b"x-flops-probe-attempt-id"]
                if len(attempts) == 1 and re.fullmatch(rb"[0-9a-f]{32}", attempts[0]):
                    hello["attempt_id"] = attempts[0].decode("ascii")
            ws.send(json.dumps(hello, separators=(",", ":")))
            record(TerminalEvent.TUNNEL_HELLO_SENT)
            message = _wait_relay_ready(client, ws, record_remote_close)
            if message is None:
                return
            reply = json.loads(message)
            if not isinstance(reply, dict) or reply.get("type") != "ready" or reply.get("window") != WINDOW:
                code = reply.get("code", "") if isinstance(reply, dict) else ""
                statuses = {"membership_required": 403, "invalid_token": 403, "revoked": 403,
                            "target_denied": 403, "bad_hello": 400, "protocol_error": 400,
                            "busy": 429, "quota_exceeded": 429}
                safe_code = code if isinstance(code, str) and (code in TUNNEL_ERRORS or code in statuses) else "upstream_unavailable"
                if safe_code not in ("target_denied", "bad_hello"):
                    observe_tunnel(safe_code, host)
                elif trace is not None:
                    trace.record(TerminalEvent.TUNNEL_TARGET_DENIED if safe_code == "target_denied"
                                 else TerminalEvent.TUNNEL_PROTOCOL_ERROR)
                status = statuses.get(safe_code, 502)
                client.sendall(f"HTTP/1.1 {status} Proxy Error\r\nX-Flops-Proxy-Error: {safe_code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".encode())
                drain_remote_close()
                return
            current = self._session_loader()
            if current is None or (current.user_id, current.access_token, current.device_id, current.server_base_url) != identity:
                raise ProxyError("login changed")
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            success = True
            if not internal_probe:
                with self._lock:
                    if not self._stop.is_set():
                        self._open_business_tunnels[client] = (identity, host.lower())
                self._observe(identity, "relay_ready", None, host, route_started)
                if trace is not None:
                    trace.record(TerminalEvent.TUNNEL_READY)
            client.settimeout(None)
            ws.settimeout(None)
            def upstream():
                try:
                    while not done.is_set():
                        with condition:
                            while credit[0] == 0 and not done.is_set():
                                condition.wait()
                            if done.is_set():
                                break
                            amount = min(CHUNK, credit[0])
                        data = client.recv(amount)
                        if not data:
                            if not done.is_set():
                                record(TerminalEvent.TUNNEL_LOCAL_CLOSED)
                            break
                        with condition:
                            with send_lock:
                                try:
                                    ws.send_binary(b"\x01\x00\x00\x00\x01" + data)
                                except (OSError, websocket.WebSocketException):
                                    if not done.is_set():
                                        record(TerminalEvent.TUNNEL_REMOTE_IO_ERROR)
                                        observe_tunnel("tunnel_disconnected", host)
                                    break
                            credit[0] -= len(data)
                            outstanding[0] += len(data)
                except Exception:
                    if not done.is_set():
                        record(TerminalEvent.TUNNEL_LOCAL_IO_ERROR)
                finally:
                    if not draining_close.is_set():
                        close_both()
            def watch_session():
                while not done.wait(0.5):
                    try:
                        current = self._session_loader()
                        if current is None or (current.user_id, current.access_token, current.device_id, current.server_base_url) != identity:
                            break
                    except Exception:
                        break
                if not done.is_set():
                    record(TerminalEvent.TUNNEL_SESSION_CHANGED)
                if not draining_close.is_set():
                    close_both()
            threading.Thread(target=upstream, daemon=True, name="member-proxy-upstream").start()
            threading.Thread(target=watch_session, daemon=True, name="member-proxy-session").start()
            while not done.is_set():
                try:
                    opcode, frame = ws.recv_data()
                except Exception:
                    if not done.is_set():
                        record(TerminalEvent.TUNNEL_REMOTE_IO_ERROR)
                        observe_tunnel("tunnel_disconnected", host)
                    break
                if opcode == websocket.ABNF.OPCODE_CLOSE:
                    record_remote_close(frame)
                    if not done.is_set() and frame[:2] != b"\x03\xe8":
                        observe_tunnel("tunnel_disconnected", host)
                    break
                if opcode == websocket.ABNF.OPCODE_TEXT:
                    try:
                        frame = frame.decode("utf-8")
                    except UnicodeError:
                        record(TerminalEvent.TUNNEL_RELAY_PROTOCOL_ERROR)
                        break
                if isinstance(frame, bytes):
                    if len(frame) < 6 or len(frame) > CHUNK + 5 or frame[:5] != b"\x01\x00\x00\x00\x01":
                        record(TerminalEvent.TUNNEL_RELAY_PROTOCOL_ERROR)
                        break
                    data = frame[5:]
                    received_credit[0] -= len(data)
                    if received_credit[0] < 0:
                        record(TerminalEvent.TUNNEL_RELAY_PROTOCOL_ERROR)
                        break
                    try:
                        client.sendall(data)
                    except OSError:
                        if not done.is_set():
                            record(TerminalEvent.TUNNEL_LOCAL_IO_ERROR)
                        raise
                    try:
                        send_json({"type": "credit", "bytes": len(data)})
                    except (OSError, websocket.WebSocketException):
                        if not done.is_set():
                            record(TerminalEvent.TUNNEL_REMOTE_IO_ERROR)
                        raise
                    received_credit[0] += len(data)
                elif isinstance(frame, str):
                    try:
                        msg = json.loads(frame)
                    except ValueError:
                        record(TerminalEvent.TUNNEL_RELAY_PROTOCOL_ERROR)
                        break
                    if isinstance(msg, dict) and msg.get("type") == "error":
                        code = msg.get("code")
                        reason = code if isinstance(code, str) and code in TUNNEL_ERRORS else "tunnel_disconnected"
                        draining_close.set()
                        done.set()
                        with condition:
                            condition.notify_all()
                        observe_tunnel(reason, host)
                        try:
                            client.shutdown(socket.SHUT_RDWR)
                        except OSError:
                            pass
                        drain_remote_close()
                        break
                    if not isinstance(msg, dict) or msg.get("type") != "credit":
                        record(TerminalEvent.TUNNEL_RELAY_PROTOCOL_ERROR)
                        break
                    amount = msg.get("bytes")
                    with condition:
                        if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0 or amount > outstanding[0] or credit[0] + amount > WINDOW:
                            break
                        outstanding[0] -= amount
                        credit[0] += amount
                        condition.notify_all()
                else:
                    break
        except Exception:
            if not success:
                if handshake_stage is not None:
                    record(handshake_stage)
                if identity is not None and not self._stop.is_set() and not _client_gone(client):
                    observe_tunnel(connect_failure.value[1], host)
                elif trace is not None and identity is None:
                    trace.record(connect_failure)
                try:
                    code = connect_failure.value[1]
                    client.sendall(f"HTTP/1.1 502 Proxy Error\r\nX-Flops-Proxy-Error: {code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".encode("ascii"))
                except OSError:
                    pass
        finally:
            close_both()
            client.close()
            try:
                record(TerminalEvent.TUNNEL_CLOSED)
            finally:
                with self._clients_changed:
                    self._open_business_tunnels.pop(client, None)
                    self._clients.discard(client)
                    self._clients_changed.notify_all()
                self._limit.release()
