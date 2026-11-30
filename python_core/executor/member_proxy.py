"""Loopback CONNECT gateway for the member proxy v1 protocol.

The listener is deliberately not an OS user boundary. Credentials stay in Core.
"""
from __future__ import annotations

import ipaddress
import http.client
import json
import re
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit, urlunsplit

try:
    import websocket
except ImportError:
    websocket = None

WINDOW = 262144
CHUNK = 32768
MAX_HEADER = 16384
PORT = 17890
PROBE_HOST = "www.google.com"
PROBE_PATH = "/generate_204"
PROBE_TIMEOUT = 8.0
PROBE_REUSE = 10.0
PROBE_FRESHNESS = 120.0
TUNNEL_ERRORS = frozenset({
    "membership_required", "invalid_token", "revoked", "target_denied", "busy",
    "quota_exceeded", "upstream_unavailable", "service_unavailable", "session_expired",
    "protocol_error",
})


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


def _probe_https(port):
    """Check a fixed, unauthenticated 204 endpoint through the loopback listener."""
    deadline = time.monotonic() + PROBE_TIMEOUT
    authority = f"{PROBE_HOST}:443"
    stage = "connect_failed"
    try:
        with socket.create_connection(("127.0.0.1", port), _remaining(deadline)) as conn:
            conn.settimeout(_remaining(deadline))
            conn.sendall(f"CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n\r\n".encode("ascii"))
            header = _probe_header(conn, deadline)
            if not re.fullmatch(rb"HTTP/1\.[01] 200(?: [^\r\n]*)?", header.split(b"\r\n", 1)[0]):
                for line in header.split(b"\r\n")[1:]:
                    name, _, value = line.partition(b":")
                    if name.lower() == b"x-flops-proxy-error":
                        code = value.strip().decode("ascii", errors="replace")
                        if code in TUNNEL_ERRORS:
                            return code
                return stage
            stage = "tls_failed"
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            context.load_default_certs()
            conn.settimeout(_remaining(deadline))
            with context.wrap_socket(conn, server_hostname=PROBE_HOST) as tls:
                stage = "probe_http_failed"
                tls.settimeout(_remaining(deadline))
                tls.sendall(f"GET {PROBE_PATH} HTTP/1.1\r\nHost: {PROBE_HOST}\r\nConnection: close\r\n\r\n".encode("ascii"))
                header = _probe_header(tls, deadline)
                if re.fullmatch(rb"HTTP/1\.[01] 204(?: [^\r\n]*)?", header.split(b"\r\n", 1)[0]):
                    return None
                return stage
    except TimeoutError:
        return "probe_timeout"
    except OSError:
        return stage


def _relay_url(base: str) -> str:
    parsed = urlsplit(base)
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
    parsed = urlsplit(_relay_url(session.server_base_url))
    conn_type = http.client.HTTPSConnection if parsed.scheme == "wss" else http.client.HTTPConnection
    conn = conn_type(parsed.hostname, parsed.port, timeout=10)
    try:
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
    def __init__(self, session_loader, port=PORT, status_loader=None, *, direct_relay=False):
        if websocket is None:
            raise ProxyError("member proxy transport unavailable")
        self._session_loader = session_loader
        self._status_loader = status_loader
        self._direct_relay = direct_relay
        self._lock = threading.RLock()
        self._probe_lock = threading.Lock()
        self._observation = None
        self._clients = set()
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
        if self._status_loader is not None:
            threading.Thread(target=self._watch_accounts, daemon=True, name="member-proxy-account-watch").start()

    @property
    def listening(self):
        return not self._stop.is_set() and self._socket.fileno() != -1 and self._listener.is_alive()

    @staticmethod
    def _status(state, reason, checked_at=None):
        return {"state": state, "reason": reason, "checked_at": checked_at}

    def _observe(self, identity, source, reason):
        with self._lock:
            if identity == _session_key(self._session_loader()):
                self._observation = identity, source, reason, time.monotonic(), time.time()

    def probe_status(self):
        identity = _session_key(self._session_loader())
        with self._lock:
            if not self.listening:
                return self._status("unavailable", "listener_unavailable")
            if identity is None:
                return self._status("unavailable", "session_changed")
            if self._observation is None or self._observation[0] != identity:
                return self._status("unverified", "not_checked")
            _, _, reason, observed, checked_at = self._observation
            if reason:
                return self._status("unavailable", reason, checked_at)
            if time.monotonic() - observed > PROBE_FRESHNESS:
                return self._status("unverified", "probe_stale", checked_at)
            return self._status("available", "probe_passed", checked_at)

    def verify_egress(self):
        if not self._probe_lock.acquire(timeout=PROBE_TIMEOUT):
            return self._status("unavailable", "probe_timeout", time.time())
        try:
            if not self.listening:
                return self._status("unavailable", "listener_unavailable", time.time())
            identity = _session_key(self._session_loader())
            if identity is None:
                return self._status("unavailable", "session_changed", time.time())
            with self._lock:
                last = self._observation
                if last and last[0] == identity and last[1] == "probe" and time.monotonic() - last[3] < PROBE_REUSE:
                    return self.probe_status()
            reason = _probe_https(self.port)
            if identity != _session_key(self._session_loader()):
                return self._status("unavailable", "session_changed", time.time())
            self._observe(identity, "probe", reason)
            return self.probe_status()
        finally:
            self._probe_lock.release()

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
        self._stop.set()
        self._socket.close()
        with self._lock:
            clients = list(self._clients)
        for client in clients:
            try:
                client.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            client.close()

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
            session = self._session_loader()
            if session is None or not session.access_token:
                raise ProxyError("not logged in")
            identity = _session_key(session)
            if self._status_loader is not None:
                eligible, configured = self._status_loader(session)
                if not eligible:
                    self._observe(identity, "tunnel", "membership_required")
                    client.sendall(b"HTTP/1.1 403 Proxy Error\r\nX-Flops-Proxy-Error: membership_required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                    return
                if not configured:
                    raise ProxyError("member proxy status unavailable")
            url = _relay_url(session.server_base_url)
            parsed_url = urlsplit(url)
            options = {"timeout": 10, "suppress_origin": True, "enable_multithread": True}
            if self._direct_relay or parsed_url.hostname in ("localhost", "127.0.0.1", "::1"):
                from ..portfwd.manager import _direct_socket
                options["socket"] = _direct_socket(parsed_url.scheme, parsed_url.hostname, parsed_url.port)
            ws = websocket.create_connection(url, **options)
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
            ws.send(json.dumps({"type": "hello", "version": 1, "access_token": session.access_token,
                                "host": host, "port": 443}, separators=(",", ":")))
            reply = json.loads(ws.recv())
            if not isinstance(reply, dict) or reply.get("type") != "ready" or reply.get("window") != WINDOW:
                code = reply.get("code", "") if isinstance(reply, dict) else ""
                statuses = {"membership_required": 403, "invalid_token": 403, "revoked": 403,
                            "target_denied": 403, "bad_hello": 400, "protocol_error": 400,
                            "busy": 429, "quota_exceeded": 429}
                safe_code = code if isinstance(code, str) and (code in TUNNEL_ERRORS or code in statuses) else "upstream_unavailable"
                if safe_code not in ("target_denied", "bad_hello"):
                    self._observe(identity, "tunnel", safe_code)
                status = statuses.get(safe_code, 502)
                client.sendall(f"HTTP/1.1 {status} Proxy Error\r\nX-Flops-Proxy-Error: {safe_code}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".encode())
                return
            current = self._session_loader()
            if current is None or (current.user_id, current.access_token, current.device_id, current.server_base_url) != identity:
                raise ProxyError("login changed")
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            success = True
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
                            break
                        with condition:
                            with send_lock:
                                try:
                                    ws.send_binary(b"\x01\x00\x00\x00\x01" + data)
                                except (OSError, websocket.WebSocketException):
                                    if not done.is_set():
                                        self._observe(identity, "tunnel", "tunnel_disconnected")
                                    break
                            credit[0] -= len(data)
                            outstanding[0] += len(data)
                except Exception:
                    pass
                finally:
                    close_both()
            def watch_session():
                while not done.wait(0.5):
                    try:
                        current = self._session_loader()
                        if current is None or (current.user_id, current.access_token, current.device_id, current.server_base_url) != identity:
                            break
                    except Exception:
                        break
                close_both()
            threading.Thread(target=upstream, daemon=True, name="member-proxy-upstream").start()
            threading.Thread(target=watch_session, daemon=True, name="member-proxy-session").start()
            while not done.is_set():
                try:
                    opcode, frame = ws.recv_data()
                except Exception:
                    if not done.is_set():
                        self._observe(identity, "tunnel", "tunnel_disconnected")
                    break
                if opcode == websocket.ABNF.OPCODE_CLOSE:
                    if not done.is_set() and frame[:2] != b"\x03\xe8":
                        self._observe(identity, "tunnel", "tunnel_disconnected")
                    break
                if opcode == websocket.ABNF.OPCODE_TEXT:
                    frame = frame.decode("utf-8")
                if isinstance(frame, bytes):
                    if len(frame) < 6 or len(frame) > CHUNK + 5 or frame[:5] != b"\x01\x00\x00\x00\x01":
                        break
                    data = frame[5:]
                    received_credit[0] -= len(data)
                    if received_credit[0] < 0:
                        break
                    client.sendall(data)
                    send_json({"type": "credit", "bytes": len(data)})
                    received_credit[0] += len(data)
                elif isinstance(frame, str):
                    msg = json.loads(frame)
                    if isinstance(msg, dict) and msg.get("type") == "error":
                        code = msg.get("code")
                        self._observe(identity, "tunnel",
                                      code if isinstance(code, str) and code in TUNNEL_ERRORS else "tunnel_disconnected")
                        break
                    if not isinstance(msg, dict) or msg.get("type") != "credit":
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
                if identity is not None:
                    self._observe(identity, "tunnel", "connect_failed")
                try:
                    client.sendall(b"HTTP/1.1 502 Proxy Error\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                except OSError:
                    pass
        finally:
            close_both()
            client.close()
            with self._lock:
                self._clients.discard(client)
            self._limit.release()
