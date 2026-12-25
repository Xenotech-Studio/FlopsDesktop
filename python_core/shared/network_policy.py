"""Core-owned network preference. Saving never changes this process's routing."""
from __future__ import annotations

import errno
import http.client
import json
import os
import socket
import ssl
import tempfile
import threading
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
_TCP_ERRORS = {
    errno.ECONNREFUSED, errno.ENETUNREACH, errno.EHOSTUNREACH,
    errno.ETIMEDOUT, errno.ECONNRESET, errno.ECONNABORTED,
    10051, 10054, 10060, 10061, 10065,  # Winsock
}


class PrimaryConnectError(OSError):
    pass


def _connect_failed(exc):
    return isinstance(exc, (socket.gaierror, TimeoutError)) or exc.errno in _TCP_ERRORS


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


class _PrimaryHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, context=None, **kwargs):
        super().__init__(*args, context=context if context is not None else create_ssl_context(), **kwargs)

    def connect(self):
        timeout = self.timeout
        self.timeout = min(timeout, _CONNECT_TIMEOUT)
        try:
            super().connect()
        except OSError as exc:
            self.close()
            if not isinstance(exc, ssl.SSLError) and _connect_failed(exc):
                raise PrimaryConnectError(str(exc)) from exc
            raise
        finally:
            self.timeout = timeout
        self.sock.settimeout(timeout)


def direct_http_connection(url: str, *, timeout: float) -> http.client.HTTPConnection:
    """Open the production transport before a caller writes any request bytes."""
    require_ready()
    primary, relay = _public_urls(url, "https") if _effective else (url, None)
    parsed = urllib.parse.urlsplit(primary)
    if relay:
        conn = _PrimaryHTTPSConnection(parsed.hostname, parsed.port, timeout=timeout)
        try:
            conn.connect()
            return conn
        except PrimaryConnectError:
            conn.close()
        parsed = urllib.parse.urlsplit(relay)
    if parsed.scheme == "https":
        return http.client.HTTPSConnection(
            parsed.hostname, parsed.port, timeout=timeout, context=create_ssl_context(),
        )
    return http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=timeout)


class _PublicHTTPSHandler(DynamicHTTPSHandler):
    def https_open(self, request):
        if getattr(request, "_flops_primary", False):
            return self.do_open(_PrimaryHTTPSConnection, request, context=create_ssl_context())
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
    def routed_request(target, is_primary):
        if isinstance(request, urllib.request.Request):
            headers = {key: value for key, value in request.header_items() if key.lower() != "host"}
            routed = urllib.request.Request(target, request.data, headers, method=request.get_method())
        else:
            routed = urllib.request.Request(target)
        routed._flops_primary = is_primary
        return routed

    opener = _public_direct if allow_redirects else _public_no_redirect
    try:
        return opener.open(routed_request(primary, True), timeout=timeout)
    except urllib.error.URLError as exc:
        if not isinstance(exc.reason, PrimaryConnectError):
            raise
    return opener.open(routed_request(relay, False), timeout=timeout)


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
    target, relay = _public_urls(url, "wss") if _effective else (url, None)
    try:
        sock = _direct_ws_socket(
            urllib.parse.urlsplit(target), timeout, min(timeout, _CONNECT_TIMEOUT) if relay else timeout,
        )
    except OSError as exc:
        if relay is None or isinstance(exc, ssl.SSLError) or not _connect_failed(exc):
            raise
        target = relay
        sock = _direct_ws_socket(urllib.parse.urlsplit(target), timeout, timeout)
    try:
        options["redirect_limit"] = 0
        ws = websocket.create_connection(target, timeout=timeout, socket=sock, **options)
        if ws.getstatus() != 101:
            sock.close()
            raise websocket.WebSocketException("WebSocket upgrade rejected")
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
