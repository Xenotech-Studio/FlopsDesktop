"""Core-owned network preference. Saving never changes this process's routing."""
from __future__ import annotations

import errno
import http.client
import ipaddress
import json
import os
import socket
import ssl
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from .tls import DynamicHTTPSHandler, create_ssl_context, websocket_sslopt

_direct = urllib.request.build_opener(urllib.request.ProxyHandler({}), DynamicHTTPSHandler())
_effective = False
_error: str | None = None


def require_ready():
    if _error:
        raise RuntimeError(_error)


_PRIMARY = "flops.xenotech.studio"
_RELAY = "flops-relay.xenotech.studio"
_CONNECT_TIMEOUT = 5
_PROBE_TIMEOUT = _CONNECT_TIMEOUT
_PROBE_INTERVAL = 30.0
_FINGERPRINT_CHECK_INTERVAL = 1.0
_TCP_ERRORS = {
    errno.ECONNREFUSED, errno.ENETUNREACH, errno.EHOSTUNREACH,
    errno.ETIMEDOUT, errno.ECONNRESET, errno.ECONNABORTED,
    10051, 10054, 10060, 10061, 10065,  # Winsock
}


class PrimaryConnectError(OSError):
    pass


class _RelayConnectError(OSError):
    pass


def _now() -> float:
    return time.monotonic()


def _bounded_connect_timeout(timeout):
    if timeout is None or timeout is socket._GLOBAL_DEFAULT_TIMEOUT:
        return _CONNECT_TIMEOUT
    return min(timeout, _CONNECT_TIMEOUT)


def _connect_failed(exc):
    return isinstance(exc, (socket.gaierror, TimeoutError)) or exc.errno in _TCP_ERRORS


def _network_fingerprint():
    """Capture a lightweight, cross-platform local network snapshot on demand.

    Uses only in-process OS calls (no subprocesses, no outbound packets, no
    background polling):
    1. Active (isup) non-loopback, non-link-local interface IPs via psutil.
    2. Kernel-selected default outbound source IP for IPv4 & IPv6 via UDP connect().
    3. On POSIX (macOS/Linux), /etc/resolv.conf stat metadata (ino, mtime_ns, size).
    """
    ifaces = None
    try:
        import psutil

        stats = psutil.net_if_stats()
        addrs = psutil.net_if_addrs()
        entries = []
        for name, st in sorted(stats.items()):
            if not st.isup:
                continue
            ips = []
            for addr_info in addrs.get(name, ()):
                if addr_info.family not in (socket.AF_INET, socket.AF_INET6) or not addr_info.address:
                    continue
                raw_ip = addr_info.address.split("%", 1)[0]
                try:
                    parsed = ipaddress.ip_address(raw_ip)
                except ValueError:
                    continue
                if parsed.is_loopback or parsed.is_link_local or parsed.is_unspecified:
                    continue
                ips.append((int(addr_info.family), str(parsed)))
            if ips:
                entries.append((name, tuple(sorted(set(ips)))))
        ifaces = tuple(entries)
    except Exception:
        ifaces = None

    routes = []
    for family, target in (
        (socket.AF_INET, ("1.1.1.1", 80)),
        (socket.AF_INET6, ("2606:4700:4700::1111", 80)),
    ):
        source_ip = None
        try:
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.connect(target)
                source_ip = sock.getsockname()[0]
        except OSError:
            source_ip = None
        routes.append((int(family), source_ip))

    resolv = None
    if os.name != "nt":
        try:
            st = os.stat("/etc/resolv.conf")
            resolv = (st.st_ino, st.st_mtime_ns, st.st_size)
        except OSError:
            resolv = None

    return (ifaces, tuple(routes), resolv)


def _probe_primary(timeout: float | None = None) -> bool:
    """Verify real direct DNS + TCP + strict TLS reachability to primary."""
    effective_timeout = _PROBE_TIMEOUT if timeout is None else timeout
    sock = None
    try:
        sock = socket.create_connection((_PRIMARY, 443), effective_timeout)
        sock.settimeout(effective_timeout)
        sock = create_ssl_context().wrap_socket(sock, server_hostname=_PRIMARY)
        return True
    except Exception:
        return False
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


class _FallbackRouteCache:
    """Process-local primary->relay route cache with demand-driven recovery probing."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._prefer_relay = False
        self._generation = 0
        self._fingerprint = None
        self._fingerprint_checked_at = 0.0
        self._next_probe_at = 0.0
        self._probe_seq = 0
        self._active_probe_id: int | None = None
        self._probe_thread: threading.Thread | None = None

    def reset(self) -> None:
        with self._lock:
            self._invalidate_locked()
            self._probe_thread = None

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "prefer_relay": self._prefer_relay,
                "generation": self._generation,
                "probe_in_flight": self._active_probe_id is not None,
                "next_probe_at": self._next_probe_at,
            }

    def _invalidate_locked(self) -> None:
        self._prefer_relay = False
        self._generation += 1
        self._fingerprint = None
        self._fingerprint_checked_at = 0.0
        self._next_probe_at = 0.0
        self._active_probe_id = None

    def _maybe_reserve_probe_locked(self, now: float) -> tuple[int, int] | None:
        if not _effective or not self._prefer_relay:
            return None
        if self._active_probe_id is not None:
            return None
        if now < self._next_probe_at:
            return None
        self._probe_seq += 1
        probe_id = self._probe_seq
        self._active_probe_id = probe_id
        return self._generation, probe_id

    def select_route(self) -> tuple[bool, int]:
        if not _effective:
            return False, -1

        now = _now()
        need_fp_check = False
        observed_gen = 0
        probe_to_start: tuple[int, int] | None = None

        with self._lock:
            if not self._prefer_relay:
                return False, self._generation
            observed_gen = self._generation
            if (now - self._fingerprint_checked_at) >= _FINGERPRINT_CHECK_INTERVAL:
                need_fp_check = True
            else:
                probe_to_start = self._maybe_reserve_probe_locked(now)
                selected_gen = self._generation

        if need_fp_check:
            current_fp = _network_fingerprint()
            now = _now()
            with self._lock:
                if not _effective or not self._prefer_relay:
                    return False, self._generation
                if self._generation == observed_gen:
                    if current_fp != self._fingerprint:
                        self._invalidate_locked()
                        return False, self._generation
                    self._fingerprint_checked_at = now
                probe_to_start = self._maybe_reserve_probe_locked(now)
                selected_gen = self._generation

        if probe_to_start is not None:
            self._launch_probe(*probe_to_start)

        return True, selected_gen

    def _launch_probe(self, probe_gen: int, probe_id: int) -> None:
        thread = threading.Thread(
            target=self._run_probe,
            args=(probe_gen, probe_id),
            name=f"flops-primary-probe-{probe_id}",
            daemon=True,
        )
        try:
            with self._lock:
                if self._active_probe_id == probe_id:
                    self._probe_thread = thread
            thread.start()
        except BaseException:
            with self._lock:
                if self._active_probe_id == probe_id:
                    self._active_probe_id = None
                    self._probe_thread = None
                    if self._prefer_relay and self._generation == probe_gen:
                        self._next_probe_at = _now() + _PROBE_INTERVAL

    def _run_probe(self, probe_gen: int, probe_id: int) -> None:
        ok = False
        try:
            if _effective:
                ok = bool(_probe_primary(_PROBE_TIMEOUT))
        except Exception:
            ok = False
        finally:
            with self._lock:
                if self._active_probe_id == probe_id:
                    self._active_probe_id = None
                    self._probe_thread = None
                if not _effective:
                    return
                if self._generation != probe_gen or not self._prefer_relay:
                    return
                if ok:
                    self._invalidate_locked()
                else:
                    self._next_probe_at = _now() + _PROBE_INTERVAL

    def record_relay_fallback(self, observed_gen: int) -> None:
        if not _effective:
            return
        with self._lock:
            if self._prefer_relay or self._generation != observed_gen:
                return
        fp = _network_fingerprint()
        with self._lock:
            if not _effective or self._prefer_relay or self._generation != observed_gen:
                return
            now = _now()
            self._prefer_relay = True
            self._generation += 1
            self._fingerprint = fp
            self._fingerprint_checked_at = now
            self._next_probe_at = now + _PROBE_INTERVAL
            self._active_probe_id = None
            self._probe_thread = None

    def record_relay_failure(self, observed_gen: int) -> None:
        with self._lock:
            if self._prefer_relay and self._generation == observed_gen:
                self._invalidate_locked()


_route_cache = _FallbackRouteCache()


def reset_route_cache() -> None:
    _route_cache.reset()


def _public_urls(url, scheme):
    parsed = urllib.parse.urlsplit(url)
    insecure = {"https": "http", "wss": "ws"}[scheme]
    if not (
        parsed.scheme == scheme and parsed.netloc.lower() in (_PRIMARY, _PRIMARY + ":443")
        or parsed.scheme == insecure and parsed.netloc.lower() in (_PRIMARY, _PRIMARY + ":80")
    ):
        return url, None
    primary = parsed._replace(scheme=scheme, netloc=_PRIMARY)
    return primary.geturl(), primary._replace(netloc=_RELAY).geturl()


def public_https_url(url: str) -> str:
    return _public_urls(url, "https")[0]


class _ConnectPhaseHTTPSConnection(http.client.HTTPSConnection):
    _connect_error_cls = PrimaryConnectError

    def __init__(self, *args, context=None, **kwargs):
        super().__init__(*args, context=context if context is not None else create_ssl_context(), **kwargs)

    def connect(self):
        timeout = self.timeout
        self.timeout = _bounded_connect_timeout(timeout)
        try:
            super().connect()
        except OSError as exc:
            self.close()
            if not isinstance(exc, ssl.SSLError) and _connect_failed(exc):
                raise self._connect_error_cls(str(exc)) from exc
            raise
        finally:
            self.timeout = timeout
        self.sock.settimeout(timeout)


class _PrimaryHTTPSConnection(_ConnectPhaseHTTPSConnection):
    _connect_error_cls = PrimaryConnectError


class _RelayHTTPSConnection(_ConnectPhaseHTTPSConnection):
    _connect_error_cls = _RelayConnectError


def direct_http_connection(url: str, *, timeout: float) -> http.client.HTTPConnection:
    """Open the production transport before a caller writes any request bytes."""
    require_ready()
    primary, relay = _public_urls(url, "https") if _effective else (url, None)
    if relay:
        prefer_relay, gen = _route_cache.select_route()
        if prefer_relay:
            relay_parsed = urllib.parse.urlsplit(relay)
            conn = _RelayHTTPSConnection(relay_parsed.hostname, relay_parsed.port, timeout=timeout)
            try:
                conn.connect()
                return conn
            except _RelayConnectError:
                conn.close()
                _route_cache.record_relay_failure(gen)
            except BaseException:
                conn.close()
                raise
            primary_parsed = urllib.parse.urlsplit(primary)
            conn = http.client.HTTPSConnection(
                primary_parsed.hostname, primary_parsed.port, timeout=timeout, context=create_ssl_context(),
            )
            try:
                conn.connect()
                return conn
            except BaseException:
                conn.close()
                raise
        primary_parsed = urllib.parse.urlsplit(primary)
        conn = _PrimaryHTTPSConnection(primary_parsed.hostname, primary_parsed.port, timeout=timeout)
        try:
            conn.connect()
            return conn
        except PrimaryConnectError:
            conn.close()
        except BaseException:
            conn.close()
            raise
        relay_parsed = urllib.parse.urlsplit(relay)
        conn = http.client.HTTPSConnection(
            relay_parsed.hostname, relay_parsed.port, timeout=timeout, context=create_ssl_context(),
        )
        try:
            conn.connect()
            _route_cache.record_relay_fallback(gen)
            return conn
        except BaseException:
            conn.close()
            raise
    parsed = urllib.parse.urlsplit(primary)
    if parsed.scheme == "https":
        return http.client.HTTPSConnection(
            parsed.hostname, parsed.port, timeout=timeout, context=create_ssl_context(),
        )
    return http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)


class _PublicHTTPSHandler(DynamicHTTPSHandler):
    def https_open(self, request):
        role = getattr(request, "_flops_route_role", None)
        if role == "primary" or getattr(request, "_flops_primary", False):
            return self.do_open(_PrimaryHTTPSConnection, request, context=create_ssl_context())
        if role == "relay":
            return self.do_open(_RelayHTTPSConnection, request, context=create_ssl_context())
        return super().https_open(request)


class _PublicRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme != "https":
            raise urllib.error.HTTPError(req.full_url, code, "Insecure redirect", headers, fp)
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and target.netloc != urllib.parse.urlsplit(req.full_url).netloc:
            for name in ("Authorization", "Cookie", "Host"):
                redirected.remove_header(name)
        return redirected


_public_direct = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), _PublicHTTPSHandler(), _PublicRedirectHandler(),
)


def relay_enabled():
    return _effective


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_public_no_redirect = urllib.request.build_opener(
    urllib.request.ProxyHandler({}), _PublicHTTPSHandler(), _NoRedirect(),
)


def open_business(request, *, timeout=90, always_direct=False, allow_redirects=True):
    require_ready()
    if not _effective:
        if always_direct:
            return _direct.open(request, timeout=timeout)
        return urllib.request.urlopen(request, timeout=timeout, context=create_ssl_context())

    url = request.full_url if isinstance(request, urllib.request.Request) else request
    primary, relay = _public_urls(url, "https")
    if relay is None:
        return _direct.open(request, timeout=timeout)

    def routed_request(target, role):
        if isinstance(request, urllib.request.Request):
            headers = {key: value for key, value in request.header_items() if key.lower() != "host"}
            routed = urllib.request.Request(target, request.data, headers, method=request.get_method())
        else:
            routed = urllib.request.Request(target)
        routed._flops_route_role = role
        routed._flops_primary = role == "primary"
        return routed

    opener = _public_direct if allow_redirects else _public_no_redirect
    prefer_relay, gen = _route_cache.select_route()
    if prefer_relay:
        try:
            return opener.open(routed_request(relay, "relay"), timeout=timeout)
        except urllib.error.URLError as exc:
            if isinstance(exc, urllib.error.HTTPError) or not isinstance(exc.reason, _RelayConnectError):
                raise
        _route_cache.record_relay_failure(gen)
        return opener.open(routed_request(primary, None), timeout=timeout)

    try:
        return opener.open(routed_request(primary, "primary"), timeout=timeout)
    except urllib.error.URLError as exc:
        if isinstance(exc, urllib.error.HTTPError) or not isinstance(exc.reason, PrimaryConnectError):
            raise
    try:
        response = opener.open(routed_request(relay, None), timeout=timeout)
    except urllib.error.HTTPError as exc:
        if exc.code not in (502, 503, 504):
            _route_cache.record_relay_fallback(gen)
        raise
    _route_cache.record_relay_fallback(gen)
    return response


def _direct_ws_socket(parsed, timeout, connect_timeout):
    secure = parsed.scheme == "wss"
    sock = socket.create_connection(
        (parsed.hostname, parsed.port or (443 if secure else 80)), connect_timeout,
    )
    try:
        if secure:
            sock = create_ssl_context().wrap_socket(sock, server_hostname=parsed.hostname)
        sock.settimeout(timeout)
        return sock
    except BaseException:
        sock.close()
        raise


def connect_websocket(url, *, timeout, always_direct=False, **options):
    import websocket

    require_ready()
    if not (_effective or always_direct):
        ws_opts = dict(options)
        resolved_sslopt = websocket_sslopt(url, ws_opts.get("sslopt"))
        if resolved_sslopt is not None:
            ws_opts["sslopt"] = resolved_sslopt
        return websocket.create_connection(url, timeout=timeout, **ws_opts)
    primary, relay = _public_urls(url, "wss") if _effective else (url, None)
    target = primary
    fallback_succeeded = False
    fallback_gen = 0
    if relay is None:
        sock = _direct_ws_socket(urllib.parse.urlsplit(target), timeout, timeout)
    else:
        prefer_relay, gen = _route_cache.select_route()
        if prefer_relay:
            target = relay
            try:
                sock = _direct_ws_socket(
                    urllib.parse.urlsplit(relay), timeout, _bounded_connect_timeout(timeout),
                )
            except OSError as exc:
                if isinstance(exc, ssl.SSLError) or not _connect_failed(exc):
                    raise
                _route_cache.record_relay_failure(gen)
                target = primary
                sock = _direct_ws_socket(urllib.parse.urlsplit(primary), timeout, timeout)
        else:
            try:
                sock = _direct_ws_socket(
                    urllib.parse.urlsplit(primary), timeout, _bounded_connect_timeout(timeout),
                )
            except OSError as exc:
                if isinstance(exc, ssl.SSLError) or not _connect_failed(exc):
                    raise
                target = relay
                sock = _direct_ws_socket(urllib.parse.urlsplit(relay), timeout, timeout)
                fallback_succeeded = True
                fallback_gen = gen
    try:
        ws_opts = dict(options)
        ws_opts["redirect_limit"] = 0
        ws = websocket.create_connection(target, timeout=timeout, socket=sock, **ws_opts)
        if ws.getstatus() != 101:
            sock.close()
            raise websocket.WebSocketException("WebSocket upgrade rejected")
        if fallback_succeeded:
            _route_cache.record_relay_fallback(fallback_gen)
        return ws
    except BaseException:
        sock.close()
        raise


class NetworkPreferences:
    def __init__(self, path: Path):
        global _effective, _error
        self.path = path
        self.lock = threading.Lock()
        self.error = None
        try:
            self.effective = self._read()
        except Exception as exc:
            self.effective = None
            self.error = f"Cannot read network preferences: {exc}"
        _effective = self.effective is True
        _error = self.error
        _route_cache.reset()

    def _read(self) -> bool:
        if not self.path.exists():
            return False
        data = json.loads(self.path.read_text(encoding="utf-8"))
        value = data.get("force_direct", False)
        if type(value) is not bool:
            raise ValueError("force_direct must be a boolean")
        return value

    def status(self) -> dict:
        with self.lock:
            try:
                saved = self._read()
                error = self.error
            except Exception as exc:
                saved, error = None, str(exc)
            return {"version": 1, "saved": saved, "core_effective": self.effective,
                    "restart_required": saved != self.effective, "error": error}

    def save(self, value: bool) -> dict:
        if type(value) is not bool:
            raise ValueError("force_direct must be a boolean")
        with self.lock:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd, name = tempfile.mkstemp(prefix=".network-", dir=self.path.parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as output:
                    json.dump({"version": 1, "force_direct": value}, output)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(name, self.path)
            finally:
                if os.path.exists(name):
                    os.unlink(name)
        return self.status()
