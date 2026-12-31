"""Authenticated loopback bridge for the desktop's first-party renderer."""
from __future__ import annotations

import hmac
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import logging
import re
import secrets
import threading
from urllib.parse import unquote, urlsplit
from urllib.error import HTTPError
from urllib.request import Request

from ..network_policy import connect_websocket, open_business, relay_enabled

PRIMARY = "flops.xenotech.studio"
ORIGINS = ("null", "file://", "http://localhost:4000")
HTTP_PATH = re.compile(
    r"/api/(?:conversations|flowtask|flowdoc|base)(?:/[^?#]*)?"
    r"|/api/(?:models/config|user/[^/]+|client/compatibility)"
    r"|/api/cobrowser/(?:(?:waits|windows|shared_tabs)(?:/[^?#]*)?|executor_windows|restore-authority)"
)
GET_ONLY_AUTH_HTTP_PATHS = frozenset({"/api/cobrowser/restore-authority"})
BEARER_AUTH = re.compile(r"Bearer\s+\S+", re.IGNORECASE)
WS_PATH = re.compile(
    r"/api/ws/(?:terminal|asr|audio(?:/global)?)"
    r"|/api/(?:flowtask/ws/project|flowdoc/ws|base/ws)/[^/]+"
    r"|/api/webpage/[^/]+/stream"
)
REQ_HEADERS = {
    "accept", "authorization", "content-type", "if-match", "if-none-match",
    "x-client-instance-id", "x-client-platform", "x-client-version", "x-flops-device-id", "x-flops-time-zone",
}
RESP_HEADERS = {"cache-control", "content-type", "etag", "last-modified", "retry-after", "x-flops-device-id"}
MAX_BODY = 32 * 1024 * 1024
MAX_FRAME = 16 * 1024 * 1024


def upstream_url(target: str, *, ws: bool) -> str:
    parsed = urlsplit(target)
    path = parsed.path
    decoded = unquote(path)
    pattern = WS_PATH if ws else HTTP_PATH
    if (
        parsed.scheme or parsed.netloc or parsed.fragment or not target.startswith("/")
        or not pattern.fullmatch(path) or not pattern.fullmatch(decoded)
        or "\\" in decoded or any(part in (".", "..") for part in decoded.split("/"))
    ):
        raise ValueError("path is outside the desktop gateway")
    return ("wss://" if ws else "https://") + PRIMARY + target


class DesktopGateway:
    def __init__(self):
        from websockets.sync.server import ServerConnection, serve

        self.ticket = secrets.token_urlsafe(32)
        self.slots = threading.BoundedSemaphore(48)
        self.lock = threading.Lock()
        self.closed = False
        self.links = {}
        quiet = logging.getLogger("flops.desktop_gateway.websocket")
        quiet.disabled = True
        gateway = self

        class BrowserConnection(ServerConnection):
            def close_socket(self):
                try:
                    super().close_socket()
                finally:
                    gateway._forget(self)

        self.ws = serve(
            self._ws_forward, "127.0.0.1", 0, origins=ORIGINS,
            process_request=self._ws_request, process_response=self._ws_response,
            max_size=MAX_FRAME, compression=None, open_timeout=30, close_timeout=1, logger=quiet,
            create_connection=BrowserConnection,
        )
        try:
            self.http = ThreadingHTTPServer(("127.0.0.1", 0), self._http_handler())
        except BaseException:
            self.ws.socket.close()
            raise
        self.ws_port = self.ws.socket.getsockname()[1]
        self.http_port = self.http.server_port
        self.threads = [
            threading.Thread(target=server.serve_forever, daemon=True, name="desktop-gateway")
            for server in (self.http, self.ws)
        ]
        for thread in self.threads:
            thread.start()

    def descriptor(self):
        enabled = relay_enabled()
        return {"enabled": enabled, "httpPort": self.http_port, "wsPort": self.ws_port,
                "ticket": self.ticket} if enabled else {"enabled": False}

    def stop(self):
        with self.lock:
            self.closed = True
            connections = list(self.links)
        for connection in connections:
            self._forget(connection)
            connection.socket.close()
        self.ws.shutdown()
        self.http.shutdown()
        self.http.server_close()

    @staticmethod
    def _host(port):
        return f"127.0.0.1:{port}"

    def _allowed(self, host, origin, ticket, port, *, allow_missing_origin=False):
        return (
            relay_enabled() and host == self._host(port)
            and (origin in ORIGINS or (allow_missing_origin and origin == ""))
            and hmac.compare_digest(ticket.encode("utf-8"), self.ticket.encode("ascii"))
        )

    def _http_handler(self):
        gateway = self

        class Bridge(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def _origin(self):
                return self.headers.get("Origin", "")

            def _cors(self):
                if self._origin():
                    self.send_header("Access-Control-Allow-Origin", self._origin())
                self.send_header("Access-Control-Expose-Headers", ", ".join(sorted(RESP_HEADERS)))
                self.send_header("Access-Control-Allow-Private-Network", "true")
                self.send_header("Vary", "Origin")

            def do_OPTIONS(self):
                if self._origin() not in ORIGINS or self.headers.get("Host") != gateway._host(gateway.http_port):
                    self.send_error(403)
                    return
                try:
                    upstream_url(self.path, ws=False)
                except ValueError:
                    self.send_error(404)
                    return
                self.send_response(204)
                self._cors()
                methods = (
                    "GET" if unquote(urlsplit(self.path).path) in GET_ONLY_AUTH_HTTP_PATHS
                    else "GET, HEAD, POST, PUT, PATCH, DELETE"
                )
                self.send_header("Access-Control-Allow-Methods", methods)
                # Chromium already validates requested header names as HTTP tokens.
                requested = self.headers.get("Access-Control-Request-Headers", "")
                allowed = REQ_HEADERS | {"x-flops-desktop-gateway"}
                names = [name.strip().lower() for name in requested.split(",")]
                self.send_header("Access-Control-Allow-Headers", ", ".join(name for name in names if name in allowed))
                self.end_headers()

            def _forward(self):
                if not gateway._allowed(self.headers.get("Host"), self._origin(),
                                        self.headers.get("X-Flops-Desktop-Gateway", ""), gateway.http_port,
                                        allow_missing_origin=True):
                    self.send_error(403)
                    return
                try:
                    target = upstream_url(self.path, ws=False)
                except ValueError:
                    self.send_error(400)
                    return
                parsed_path = unquote(urlsplit(self.path).path)
                if parsed_path in GET_ONLY_AUTH_HTTP_PATHS:
                    if self.command != "GET":
                        self.send_response(405)
                        self._cors()
                        self.send_header("Allow", "GET")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                    if not BEARER_AUTH.fullmatch(self.headers.get("Authorization", "").strip()):
                        self.send_response(401)
                        self._cors()
                        self.send_header("WWW-Authenticate", "Bearer")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                        return
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if length < 0 or length > MAX_BODY or self.headers.get("Transfer-Encoding"):
                        raise ValueError()
                except ValueError:
                    self.send_error(400)
                    return
                if not gateway.slots.acquire(blocking=False):
                    self.send_error(503)
                    return
                try:
                    self.connection.settimeout(30)
                    body = self.rfile.read(length) if length else None
                    if length and len(body) != length:
                        return
                    headers = {name: value for name, value in self.headers.items() if name.lower() in REQ_HEADERS}
                    request = Request(target, data=body, headers=headers, method=self.command)
                    try:
                        response = open_business(request, timeout=120, allow_redirects=False)
                    except HTTPError as exc:
                        response = exc
                    except (OSError, ValueError):
                        raw = json.dumps({"detail": "Flops connection unavailable"}).encode()
                        self.send_response(502)
                        self._cors()
                        self.send_header("Content-Type", "application/json")
                        self.end_headers()
                        self.wfile.write(raw)
                        return
                    try:
                        self.send_response(response.code)
                        self._cors()
                        for name in RESP_HEADERS:
                            value = response.headers.get(name)
                            if value:
                                self.send_header(name, value)
                        # Forward normal identity responses. The upstream uses no request for gzip.
                        self.end_headers()
                        if self.command != "HEAD":
                            while chunk := response.read1(64 * 1024):
                                self.wfile.write(chunk)
                    finally:
                        response.close()
                except OSError:
                    self.close_connection = True
                finally:
                    gateway.slots.release()

            do_GET = do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = _forward

        return Bridge

    def _ws_request(self, connection, request):
        try:
            ticket, _, path = request.path[1:].partition("/")
            target = upstream_url("/" + path, ws=True)
            allowed = self._allowed(
                request.headers.get("Host"), request.headers.get("Origin"), ticket, self.ws_port,
            )
        except (ValueError, KeyError):
            return connection.respond(HTTPStatus.BAD_REQUEST, "Invalid desktop WebSocket request")
        if not allowed:
            return connection.respond(HTTPStatus.FORBIDDEN, "Desktop authorization required")
        if not self.slots.acquire(blocking=False):
            return connection.respond(HTTPStatus.SERVICE_UNAVAILABLE, "Desktop gateway is busy")
        try:
            upstream = connect_websocket(target, timeout=12, suppress_origin=True, enable_multithread=True)
            upstream.settimeout(None)
        except Exception:
            self.slots.release()
            return connection.respond(HTTPStatus.BAD_GATEWAY, "Flops WebSocket unavailable")
        with self.lock:
            if not self.closed and connection.socket.fileno() >= 0:
                self.links[connection] = upstream
                return None
        upstream.shutdown()
        self.slots.release()
        return connection.respond(HTTPStatus.SERVICE_UNAVAILABLE, "Core is shutting down")

    def _ws_response(self, connection, _request, response):
        if response.status_code != 101:
            self._forget(connection)

    def _forget(self, connection):
        with self.lock:
            upstream = self.links.pop(connection, None)
        if upstream is not None:
            upstream.shutdown()
            self.slots.release()

    def _ws_forward(self, connection):
        import websocket

        with self.lock:
            upstream = self.links.get(connection)
        if upstream is None:
            return

        def receive_upstream():
            try:
                while True:
                    opcode, frame = upstream.recv_data_frame(control_frame=True)
                    if opcode == websocket.ABNF.OPCODE_CLOSE:
                        payload = frame.data
                        code = int.from_bytes(payload[:2], "big") if len(payload) >= 2 else 1000
                        if code in (1004, 1005, 1006, 1015) or not 1000 <= code < 5000:
                            code = 1011
                        connection.close(code)
                        return
                    if opcode == websocket.ABNF.OPCODE_TEXT:
                        connection.send(frame.data.decode("utf-8"))
                    elif opcode == websocket.ABNF.OPCODE_BINARY:
                        connection.send(frame.data)
            except Exception:
                connection.close(1011)

        reader = threading.Thread(target=receive_upstream, daemon=True, name="flops-desktop-ws")
        reader.start()
        try:
            for message in connection:
                if isinstance(message, str):
                    upstream.send(message)
                else:
                    upstream.send_binary(message)
        except Exception:
            connection.close(1011)
        finally:
            self._forget(connection)
