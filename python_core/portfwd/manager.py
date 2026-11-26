"""端口转发管理器：一条到中继的会话 + 本机导出表 + 本机导入监听 + 每流的字节泵。

所有状态只在内存：Core 重启、会话掉线、登出即全部清空，不自动恢复。

线程模型（Core 本身是线程式的）：
  - 中继连接一个读线程；发送带锁（websocket-client 的 enable_multithread）。
  - 每条流两个线程：本机 socket → 中继（受信用窗口约束），中继 → 本机 socket（有界队列）。
  - 一个 ticker 线程：心跳、续期导入授权、核对本机登录态。
  - 每个导入一个 accept 线程。

流控：每流每方向 ``window`` 字节信用。发送方用完信用就停止读本机 socket（于是本机服务被
TCP 反压）；接收方写进本机 socket 之后才回 credit。收到超窗数据 = 对端违约，关流。
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import errno
import socket
import threading
import secrets
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Deque, Dict, List, Optional, Union
from urllib.parse import urlparse, urlunparse

from . import owner, policy
from .wire import DEFAULT_WINDOW, MAX_DATA_PAYLOAD, PROTOCOL_VERSION, SESSION_PATH, decode_data, encode_data

logger = logging.getLogger("flops.portfwd")

MAX_LOCAL_EXPORTS = 4
MAX_LOCAL_IMPORTS = 8
MAX_LOCAL_STREAMS = 64
REQUEST_TIMEOUT_S = 10.0
PING_INTERVAL_S = 15.0
SOCKET_TIMEOUT_S = 40.0
OPEN_WAIT_S = 15.0
CREDIT_BATCH = 16 * 1024
LINGER_S = 30.0


class PortFwdError(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code


SessionInfo = Dict[str, str]  # user_id / access_token / device_id / server_base_url


def resolve_relay_url(session: SessionInfo, config_file: Optional[str]) -> str:
    """优先级：环境变量 FLOPS_PORTFWD_RELAY_URL > config.json 的 portfwd_relay_url > 由服务器地址推出。

    非回环主机必须 wss://（TLS + 证书校验）；明文 ws:// 只允许回环（本机隔离测试）。
    """
    raw = os.environ.get("FLOPS_PORTFWD_RELAY_URL", "").strip()
    if not raw and config_file:
        try:
            with open(config_file, encoding="utf-8") as fh:
                cfg: Any = json.load(fh)
            if isinstance(cfg, dict):
                raw = str(cfg.get("portfwd_relay_url") or "").strip()  # pyright: ignore[reportUnknownMemberType]
        except (OSError, ValueError):
            pass
    if not raw:
        base = urlparse(session.get("server_base_url") or "")
        raw = urlunparse((
            {"https": "wss", "http": "ws"}.get(base.scheme, base.scheme), base.netloc, SESSION_PATH, "", "", ""))
    url = urlparse(raw)
    host = (url.hostname or "").lower()
    if url.scheme == "wss" and host:
        return raw
    if url.scheme == "ws" and host and _is_loopback_host(host):
        return raw
    raise PortFwdError("relay_insecure", f"relay URL must be wss:// (plain ws:// only for loopback): {raw!r}")


def _control_url(session: SessionInfo) -> str:
    base = urlparse(session.get("server_base_url") or "")
    url = urlunparse(({"https": "wss", "http": "ws"}.get(base.scheme, base.scheme),
                      base.netloc, "/api/ws/port-control", "", "", ""))
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme == "wss" and host:
        return url
    if parsed.scheme == "ws" and host and _is_loopback_host(host):
        return url
    raise PortFwdError("control_insecure", "device control requires wss://")


def _direct_socket(scheme: str, host: str, port: Optional[int]) -> socket.socket:
    import ssl

    sock = socket.create_connection((host, port or (443 if scheme == "wss" else 80)), timeout=SOCKET_TIMEOUT_S)
    if scheme != "wss":
        return sock
    try:
        return ssl.create_default_context().wrap_socket(sock, server_hostname=host)  # 默认即校验证书与主机名
    except Exception:
        sock.close()
        raise


def _is_loopback_host(host: str) -> bool:
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# ====================================================================== 流

_FIN = object()


class FwdStream:
    def __init__(self, mgr: "PortForwardManager", sid: int, sock: socket.socket, kind: str, owner_id: str,
                 window: int) -> None:
        self.mgr = mgr
        self.sid = sid
        self.sock = sock
        self.kind = kind  # "import" | "export"
        self.owner_id = owner_id
        self.window = window
        self.cv = threading.Condition()
        self.send_credit = window
        self.out_q: Deque[Union[bytes, object]] = deque()
        self.queued = 0
        self.max_queued = 0
        self.pending_credit = 0
        self.opened = threading.Event()
        self.open_error = ""
        self.local_eof = False
        self.remote_fin = False
        self.closed = False
        self.bytes_up = 0
        self.bytes_down = 0

    # -- 中继事件（读线程调用，绝不阻塞）
    def on_open_ok(self) -> None:
        self.opened.set()

    def on_open_fail(self, reason: str) -> None:
        self.open_error = reason or "refused"
        self.opened.set()
        self.close(reason, notify_relay=False)

    def on_data(self, payload: bytes) -> None:
        with self.cv:
            if self.closed:
                return
            if self.queued + len(payload) > self.window:
                violation = True
            else:
                violation = False
                self.out_q.append(payload)
                self.queued += len(payload)
                self.max_queued = max(self.max_queued, self.queued)
                self.cv.notify_all()
        if violation:
            self.close("flow_control_violation")

    def on_credit(self, n: int) -> None:
        with self.cv:
            self.send_credit = min(self.window, self.send_credit + n)
            self.cv.notify_all()

    def on_fin(self) -> None:
        with self.cv:
            self.out_q.append(_FIN)
            self.cv.notify_all()

    def on_peer_done(self) -> None:
        """对端正常收尾（两个方向都 fin 完）。它的 fin 一定先到，本侧只需把队列写完自然结束；
        本机客户端迟迟不读就在 LINGER_S 后强制关。"""
        with self.cv:
            finished = self.local_eof and self.remote_fin
        if finished:
            self.close("done", notify_relay=False)
            return
        timer = threading.Timer(LINGER_S, lambda: self.close("linger_timeout", notify_relay=False))
        timer.daemon = True
        timer.start()

    # -- 泵
    def start(self) -> None:
        threading.Thread(target=self._pump_up, name=f"portfwd-up-{self.sid}", daemon=True).start()
        threading.Thread(target=self._pump_down, name=f"portfwd-down-{self.sid}", daemon=True).start()

    def _pump_up(self) -> None:
        """本机 socket → 中继。没信用就不读：本机服务因此被 TCP 反压。"""
        if not self.opened.wait(OPEN_WAIT_S) or self.open_error:
            self.close(self.open_error or "open_timeout", notify_relay=not self.open_error)
            return
        try:
            while True:
                with self.cv:
                    while self.send_credit <= 0 and not self.closed:
                        self.cv.wait()
                    if self.closed:
                        return
                    budget = min(self.send_credit, MAX_DATA_PAYLOAD)
                data = self.sock.recv(budget)
                if not data:
                    with self.cv:
                        self.local_eof = True
                    self.mgr.send_json({"type": "fin", "stream": self.sid})
                    self._maybe_done()
                    return
                with self.cv:
                    self.send_credit -= len(data)
                self.bytes_up += len(data)
                self.mgr.send_data(self.sid, data)
        except OSError as exc:
            self.close(f"local_error:{type(exc).__name__}")
        except PortFwdError:
            self.close("relay_lost", notify_relay=False)

    def _pump_down(self) -> None:
        """中继 → 本机 socket。写完才回 credit，所以队列永远不超过 window。"""
        if not self.opened.wait(OPEN_WAIT_S) or self.open_error:
            return
        try:
            while True:
                with self.cv:
                    while not self.out_q and not self.closed:
                        self.cv.wait()
                    if self.closed:
                        return
                    item = self.out_q.popleft()
                if item is _FIN:
                    try:
                        self.sock.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    with self.cv:
                        self.remote_fin = True
                    self._maybe_done()
                    continue
                assert isinstance(item, bytes)
                self.sock.sendall(item)
                self.bytes_down += len(item)
                with self.cv:
                    self.queued -= len(item)
                    self.pending_credit += len(item)
                    flush = self.pending_credit >= CREDIT_BATCH or not self.out_q
                    n = self.pending_credit if flush else 0
                    if flush:
                        self.pending_credit = 0
                if n:
                    self.mgr.send_json({"type": "credit", "stream": self.sid, "n": n})
        except OSError as exc:
            self.close(f"local_error:{type(exc).__name__}")
        except PortFwdError:
            self.close("relay_lost", notify_relay=False)

    def _maybe_done(self) -> None:
        with self.cv:
            done = self.local_eof and self.remote_fin
        if done:
            self.close("done")

    def close(self, reason: str, *, notify_relay: bool = True) -> None:
        with self.cv:
            if self.closed:
                return
            self.closed = True
            self.cv.notify_all()
        logger.debug("portfwd stream %s closed reason=%s up=%s down=%s", self.sid, reason, self.bytes_up,
                     self.bytes_down)
        self.opened.set()
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self.sock.close()
        except OSError:
            pass
        self.mgr.forget_stream(self)
        if notify_relay:
            try:
                self.mgr.send_json({"type": "close", "stream": self.sid, "reason": reason[:60]})
            except PortFwdError:
                pass

    def info(self) -> Dict[str, Any]:
        return {"stream": self.sid, "bytes_up": self.bytes_up, "bytes_down": self.bytes_down,
                "queued": self.queued, "max_queued": self.max_queued, "window": self.window}


# ====================================================================== 中继连接

class RelayConnection:
    def __init__(self, mgr: "PortForwardManager", url: str, session: SessionInfo) -> None:
        import websocket  # websocket-client：Core 已有依赖（执行端 WS 同款）

        self.mgr = mgr
        self.url = url
        self.closed = False
        self._req_lock = threading.Lock()
        self._next_req = 1
        self._pending: Dict[int, Dict[str, Any]] = {}
        self._pending_ev: Dict[int, threading.Event] = {}
        from ..shared import network_policy

        # suppress_origin：中继拒绝任何带 Origin 的握手（只有浏览器页面会带）。
        opts: Dict[str, Any] = {"timeout": SOCKET_TIMEOUT_S, "suppress_origin": True, "enable_multithread": True}
        parsed = urlparse(url)
        host = parsed.hostname or ""
        if _is_loopback_host(host) or network_policy.websocket_options():
            # 回环中继、或 Core 网络偏好为「直连」时自己建连再交给 websocket-client：1.9 版只有显式给了
            # 代理主机才认 http_no_proxy，否则环境变量里的 HTTP(S)_PROXY 连 127.0.0.1 也会被套上。
            opts["socket"] = _direct_socket(parsed.scheme, host, parsed.port)
        self.ws = websocket.create_connection(url, **opts)
        try:
            self.ws.send(json.dumps({"type": "hello", "v": PROTOCOL_VERSION,
                                     "access_token": session["access_token"],
                                     "device_id": session["device_id"]}))
            reply: Any = json.loads(self.ws.recv())
        except Exception:
            self.ws.close()
            raise
        if not isinstance(reply, dict) or reply.get("type") != "hello_ok":  # pyright: ignore[reportUnknownMemberType]
            code = str(reply.get("code") if isinstance(reply, dict) else "") or "hello_failed"  # pyright: ignore[reportUnknownMemberType]
            self.ws.close()
            raise PortFwdError(code, f"relay rejected this device: {code}")
        limits: Any = reply.get("limits") or {}  # pyright: ignore[reportUnknownMemberType]
        self.window = int(limits.get("window") or DEFAULT_WINDOW) if isinstance(limits, dict) else DEFAULT_WINDOW  # pyright: ignore[reportUnknownMemberType, reportUnknownArgumentType]
        self.grant_ttl = float(limits.get("grant_ttl") or 60) if isinstance(limits, dict) else 60.0  # pyright: ignore[reportUnknownMemberType, reportUnknownArgumentType]
        self.session_id = str(reply.get("session") or "")  # pyright: ignore[reportUnknownMemberType]
        self.token = session["access_token"]
        threading.Thread(target=self._read_loop, name="portfwd-relay-reader", daemon=True).start()

    def send_json(self, msg: Dict[str, Any]) -> None:
        if self.closed:
            raise PortFwdError("relay_lost")
        try:
            self.ws.send(json.dumps(msg, separators=(",", ":")))
        except Exception as exc:
            self.close(f"send_failed:{type(exc).__name__}")
            raise PortFwdError("relay_lost") from exc

    def send_data(self, sid: int, payload: bytes) -> None:
        if self.closed:
            raise PortFwdError("relay_lost")
        try:
            self.ws.send_binary(encode_data(sid, payload))
        except Exception as exc:
            self.close(f"send_failed:{type(exc).__name__}")
            raise PortFwdError("relay_lost") from exc

    def request(self, msg: Dict[str, Any], timeout: float = REQUEST_TIMEOUT_S) -> Dict[str, Any]:
        with self._req_lock:
            rid = self._next_req
            self._next_req += 1
            ev = threading.Event()
            self._pending_ev[rid] = ev
        try:
            self.send_json({**msg, "req": rid})
            if not ev.wait(timeout):
                raise PortFwdError("relay_timeout", "relay did not answer in time")
            with self._req_lock:
                reply = self._pending.pop(rid, None)
            if reply is None:
                raise PortFwdError("relay_lost", "relay connection lost")
            if reply.get("type") == "error":
                raise PortFwdError(str(reply.get("code") or "relay_error"))
            return reply
        finally:
            with self._req_lock:
                self._pending_ev.pop(rid, None)
                self._pending.pop(rid, None)

    def _read_loop(self) -> None:
        import websocket

        reason = "relay_closed"
        try:
            while not self.closed:
                opcode, data = self.ws.recv_data()
                if opcode == websocket.ABNF.OPCODE_BINARY:
                    decoded = decode_data(data)
                    if decoded is None:
                        reason = "bad_frame"
                        break
                    self.mgr.on_relay_data(*decoded)
                elif opcode == websocket.ABNF.OPCODE_TEXT:
                    msg: Any = json.loads(data.decode("utf-8"))
                    if not isinstance(msg, dict):
                        continue
                    m: Dict[str, Any] = {str(k): v for k, v in msg.items()}  # pyright: ignore[reportUnknownVariableType]
                    rid = m.get("req")
                    if isinstance(rid, int):
                        with self._req_lock:
                            ev = self._pending_ev.get(rid)
                            if ev is not None:
                                self._pending[rid] = m
                        if ev is not None:
                            ev.set()
                            continue
                    self.mgr.on_relay_event(m)
                elif opcode == websocket.ABNF.OPCODE_CLOSE:
                    reason = "relay_closed"
                    try:
                        code = int.from_bytes(data[:2], "big") if len(data) >= 2 else 0
                        text = data[2:].decode("utf-8", "replace")
                        reason = text or f"relay_closed:{code}"
                    except Exception:
                        pass
                    break
        except Exception as exc:
            if not self.closed:
                reason = f"relay_lost:{type(exc).__name__}"
        self.close(reason)

    def close(self, reason: str) -> None:
        if self.closed:
            return
        self.closed = True
        with self._req_lock:
            events = list(self._pending_ev.values())
        for ev in events:
            ev.set()
        try:
            self.ws.close(timeout=1)
        except Exception:
            pass
        self.mgr.on_relay_closed(self, reason)


# ====================================================================== 导出 / 导入

@dataclass
class LocalExport:
    export_id: str
    port: int
    name: str
    created_at: float = field(default_factory=time.time)
    streams: Dict[int, FwdStream] = field(default_factory=lambda: {})


@dataclass
class LocalImport:
    # grant_id 是中继发的短时凭证，只留在 Core 内存里；对 CLI 只露本地的 import_id。
    import_id: str
    grant_id: str
    export_id: str
    remote_device: str
    remote_port: int
    local_port: int
    listener: socket.socket
    created_at: float = field(default_factory=time.time)
    last_renew: float = field(default_factory=time.monotonic)
    streams: Dict[int, FwdStream] = field(default_factory=lambda: {})
    rejected_peers: int = 0
    closed: bool = False


class PortForwardManager:
    def __init__(self, session_loader: Callable[[], Optional[SessionInfo]], *, core_port: int,
                 config_file: Optional[str] = None) -> None:
        self._session_loader = session_loader
        self._core_port = core_port
        self._config_file = config_file
        self._lock = threading.RLock()
        self._conn: Optional[RelayConnection] = None
        self._exports: Dict[str, LocalExport] = {}
        self._imports: Dict[str, LocalImport] = {}
        self._streams: Dict[int, FwdStream] = {}
        self._next_sid = 1
        self._last_error = ""
        self._stop = threading.Event()
        self._ticker = threading.Thread(target=self._tick_loop, name="portfwd-ticker", daemon=True)
        self._ticker.start()

    # ------------------------------------------------------------------ 会话

    def _session(self) -> SessionInfo:
        sess = self._session_loader()
        if not sess or not sess.get("access_token") or not sess.get("device_id"):
            raise PortFwdError("not_logged_in", "Core has no logged-in session")
        return sess

    def _connection(self) -> RelayConnection:
        with self._lock:
            if self._conn is not None and not self._conn.closed:
                return self._conn
            session = self._session()
            url = resolve_relay_url(session, self._config_file)
            try:
                self._conn = RelayConnection(self, url, session)
            except PortFwdError:
                raise
            except Exception as exc:
                raise PortFwdError("relay_unreachable", f"cannot reach relay: {type(exc).__name__}: {exc}") from exc
            self._last_error = ""
            return self._conn

    def send_json(self, msg: Dict[str, Any]) -> None:
        conn = self._conn
        if conn is None:
            raise PortFwdError("relay_lost")
        conn.send_json(msg)

    def send_data(self, sid: int, payload: bytes) -> None:
        conn = self._conn
        if conn is None:
            raise PortFwdError("relay_lost")
        conn.send_data(sid, payload)

    def _maybe_disconnect(self) -> None:
        with self._lock:
            conn = self._conn
            idle = not self._exports and not self._imports
        if conn is not None and idle:
            conn.close("idle")

    # ------------------------------------------------------------------ 控制操作（控制通道调用）

    def internal_ports(self) -> set[int]:
        ports = policy.core_internal_ports(self._core_port)
        with self._lock:
            ports.update(imp.local_port for imp in self._imports.values())
        return ports

    def export(self, port: Any, name: Any = "") -> Dict[str, Any]:
        try:
            p = policy.check_port_number(port)
        except policy.PortPolicyError as exc:
            raise PortFwdError(exc.code, exc.message) from exc
        label = "".join(ch for ch in str(name or "") if ch.isprintable())[:64]
        with self._lock:
            if any(e.port == p for e in self._exports.values()):
                raise PortFwdError("already_exported", f"port {p} is already exported")
            if len(self._exports) >= MAX_LOCAL_EXPORTS:
                raise PortFwdError("too_many_exports", f"at most {MAX_LOCAL_EXPORTS} exports")
        try:
            policy.check_exportable(p, self.internal_ports())
        except policy.PortPolicyError as exc:
            raise PortFwdError(exc.code, exc.message) from exc
        conn = self._connection()
        reply = conn.request({"type": "export", "port": p, "name": label})
        exp = LocalExport(export_id=str(reply["export"]), port=p, name=label)
        with self._lock:
            self._exports[exp.export_id] = exp
        logger.info("portfwd exported port=%s export=%s", p, exp.export_id)
        return self._export_info(exp)

    def import_(self, export_id: Any, local_port: Any = None) -> Dict[str, Any]:
        if not isinstance(export_id, str) or not export_id or len(export_id) > 64:
            raise PortFwdError("bad_export", "export id required")
        with self._lock:
            if len(self._imports) >= MAX_LOCAL_IMPORTS:
                raise PortFwdError("too_many_imports", f"at most {MAX_LOCAL_IMPORTS} imports")
        conn = self._connection()
        reply = conn.request({"type": "import", "export": export_id})
        grant_id = str(reply["grant"])
        remote_port = int(reply.get("port") or 0)
        try:
            lp = policy.check_port_number(local_port if local_port is not None else remote_port)
            with self._lock:
                taken = any(i.local_port == lp for i in self._imports.values())
            if taken:
                raise PortFwdError("local_port_in_use", f"local port {lp} is already used by another import")
            if lp in self.internal_ports():
                raise PortFwdError("local_port_in_use", f"local port {lp} is internal to Flops Core")
            if owner.listener_status(lp) != "not_listening":
                raise PortFwdError("local_port_in_use", f"local port {lp} is already in use")
            try:
                listener = policy.bind_import_listener(lp)
            except OSError as exc:
                raise PortFwdError("local_port_in_use", f"cannot listen on 127.0.0.1:{lp}: {exc}") from exc
        except (PortFwdError, policy.PortPolicyError) as exc:
            try:
                conn.request({"type": "unimport", "grant": grant_id})
            except PortFwdError:
                pass
            self._maybe_disconnect()
            if isinstance(exc, policy.PortPolicyError):
                raise PortFwdError(exc.code, exc.message) from exc
            raise
        imp = LocalImport(import_id="im_" + secrets.token_hex(4), grant_id=grant_id, export_id=export_id, remote_device=str(reply.get("device_id") or ""),
                          remote_port=remote_port, local_port=lp, listener=listener)
        with self._lock:
            self._imports[grant_id] = imp
        threading.Thread(target=self._accept_loop, args=(imp,), name=f"portfwd-accept-{lp}", daemon=True).start()
        logger.info("portfwd imported export=%s local_port=%s", export_id, lp)
        return self._import_info(imp)

    def suggest_local_port(self, source_port: Any) -> Dict[str, int]:
        """Return the first bindable loopback port at or above ``source_port``.

        This is deliberately advisory: the probe socket is closed immediately,
        and :meth:`import_` performs the authoritative bind again.
        """
        try:
            start = policy.check_port_number(source_port)
        except policy.PortPolicyError as exc:
            raise PortFwdError(exc.code, exc.message) from exc
        unavailable = self.internal_ports()
        for candidate in range(start, policy.MAX_PORT + 1):
            if candidate in unavailable:
                continue
            try:
                probe = policy.bind_import_listener(candidate)
            except OSError as exc:
                if exc.errno in (errno.EADDRINUSE, errno.EADDRNOTAVAIL):
                    continue
                if exc.errno in (errno.EACCES, errno.EPERM):
                    raise PortFwdError("port_check_denied", f"cannot check local port {candidate}: permission denied") from exc
                raise PortFwdError("port_check_failed", f"cannot check local port {candidate}: {exc}") from exc
            probe.close()
            return {"local_port": candidate}
        raise PortFwdError("no_available_local_port", f"no available local port at or above {start}")

    def revoke(self, ident: Any) -> Dict[str, Any]:
        if not isinstance(ident, str) or not ident:
            raise PortFwdError("bad_id", "export or import id required")
        with self._lock:
            exp = self._exports.get(ident)
            imp = next((i for i in self._imports.values() if ident in (i.import_id, str(i.local_port))), None)
            if exp is None and imp is None:
                exp = next((e for e in self._exports.values() if str(e.port) == ident), None)
        if exp is not None:
            conn = self._conn
            if conn is not None and not conn.closed:
                try:
                    conn.request({"type": "unexport", "export": exp.export_id})
                except PortFwdError:
                    pass
            self._drop_export(exp.export_id, "revoked")
            self._maybe_disconnect()
            return {"revoked": "export", "export": exp.export_id, "port": exp.port}
        if imp is not None:
            conn = self._conn
            if conn is not None and not conn.closed:
                try:
                    conn.request({"type": "unimport", "grant": imp.grant_id})
                except PortFwdError:
                    pass
            self._drop_import(imp.grant_id, "revoked")
            self._maybe_disconnect()
            return {"revoked": "import", "export": imp.export_id, "local_port": imp.local_port}
        raise PortFwdError("not_found", f"no export or import matches {ident!r}")

    def remote_list(self) -> List[Dict[str, Any]]:
        conn = self._connection()
        try:
            reply = conn.request({"type": "list"})
        finally:
            self._maybe_disconnect()
        items: Any = reply.get("exports") or []
        return [dict(x) for x in items if isinstance(x, dict)]  # pyright: ignore[reportUnknownArgumentType, reportUnknownVariableType]

    def _device_control(self, device_id: Any, op: str, **fields: Any) -> Any:
        if not isinstance(device_id, str) or not device_id.strip() or len(device_id) > 128:
            raise PortFwdError("bad_device", "device id required")
        session = self._session_loader()
        if session is None:
            raise PortFwdError("not_logged_in")
        import websocket
        from ..shared import network_policy

        url = _control_url(session)
        parsed = urlparse(url)
        opts: Dict[str, Any] = {"timeout": REQUEST_TIMEOUT_S, "suppress_origin": True}
        if _is_loopback_host(parsed.hostname or "") or network_policy.websocket_options():
            opts["socket"] = _direct_socket(parsed.scheme, parsed.hostname or "", parsed.port)
        ws = websocket.create_connection(url, **opts)
        try:
            ws.send(json.dumps({"access_token": session["access_token"], "device_id": device_id.strip(),
                                "op": op, **fields}, separators=(",", ":")))
            raw: Any = ws.recv()
            reply: Any = json.loads(raw) if isinstance(raw, (str, bytes, bytearray)) else {}
        finally:
            ws.close(timeout=1)
        if not isinstance(reply, dict) or not reply.get("ok"):
            raw_code = reply.get("error") if isinstance(reply, dict) else None
            raw_message = reply.get("message") if isinstance(reply, dict) else None
            code = str(raw_code).strip() if raw_code is not None else ""
            message = str(raw_message).strip() if raw_message is not None else ""
            code = code or "control_failed"
            message = message or code
            raise PortFwdError(code, message)
        return reply.get("result")

    def device_status(self, device_id: Any) -> Dict[str, Any]:
        result = self._device_control(device_id, "status")
        return dict(result) if isinstance(result, dict) else {}

    def device_export(self, device_id: Any, port: Any, name: Any = "") -> Dict[str, Any]:
        result = self._device_control(device_id, "export", port=port, name=name)
        return dict(result) if isinstance(result, dict) else {}

    def device_revoke(self, device_id: Any, ident: Any) -> Dict[str, Any]:
        result = self._device_control(device_id, "revoke", id=ident)
        return dict(result) if isinstance(result, dict) else {}

    def status(self) -> Dict[str, Any]:
        with self._lock:
            conn = self._conn
            exports = [self._export_info(e, "unknown") for e in self._exports.values()]
            result = {
                "connected": bool(conn is not None and not conn.closed),
                "relay": conn.url if conn is not None else "",
                "exports": exports,
                "imports": [self._import_info(i) for i in self._imports.values()],
                "streams": len(self._streams),
                "last_error": self._last_error,
            }
        source_listeners = owner.listener_observations(e["port"] for e in exports)
        for export in exports:
            export["source_listener"] = source_listeners.get(export["port"], "unknown")
        return result

    def stream_stats(self) -> List[Dict[str, Any]]:
        with self._lock:
            return [s.info() for s in self._streams.values()]

    def shutdown(self, reason: str = "core_shutdown") -> None:
        self._stop.set()
        self._teardown_all(reason)

    # ------------------------------------------------------------------ 内部

    def _export_info(self, e: LocalExport, source_listener: Optional[str] = None) -> Dict[str, Any]:
        return {"export": e.export_id, "port": e.port, "name": e.name, "streams": len(e.streams),
                "created_at": e.created_at,
                "source_listener": source_listener or owner.listener_observation(e.port)}

    def _import_info(self, i: LocalImport) -> Dict[str, Any]:
        return {"import": i.import_id, "export": i.export_id, "remote_device": i.remote_device,
                "remote_port": i.remote_port, "local_port": i.local_port, "streams": len(i.streams),
                "rejected_peers": i.rejected_peers, "created_at": i.created_at}

    def _alloc_sid(self) -> int:
        with self._lock:
            sid = self._next_sid
            while sid in self._streams:
                sid += 2
            self._next_sid = sid + 2 if sid + 2 < 0xFFFFFFFF else 1
            return sid

    def forget_stream(self, stream: FwdStream) -> None:
        with self._lock:
            if self._streams.get(stream.sid) is stream:
                del self._streams[stream.sid]
            if stream.kind == "export":
                exp = self._exports.get(stream.owner_id)
                if exp is not None:
                    exp.streams.pop(stream.sid, None)
            else:
                imp = self._imports.get(stream.owner_id)
                if imp is not None:
                    imp.streams.pop(stream.sid, None)

    def _accept_loop(self, imp: LocalImport) -> None:
        while not imp.closed:
            try:
                client, peer = imp.listener.accept()
            except OSError:
                break
            try:
                # 只接本用户进程发起的连接：同机其他 OS 用户连不进这个 loopback 监听。
                if not owner.connection_is_mine(int(peer[1]), imp.local_port):
                    imp.rejected_peers += 1
                    logger.warning("portfwd import rejected foreign local peer port=%s", imp.local_port)
                    client.close()
                    continue
                with self._lock:
                    full = len(self._streams) >= MAX_LOCAL_STREAMS or imp.closed
                if full:
                    client.close()
                    continue
                client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                conn = self._conn
                if conn is None or conn.closed:
                    client.close()
                    continue
                sid = self._alloc_sid()
                stream = FwdStream(self, sid, client, "import", imp.grant_id, conn.window)
                with self._lock:
                    self._streams[sid] = stream
                    imp.streams[sid] = stream
                stream.start()
                conn.send_json({"type": "open", "stream": sid, "grant": imp.grant_id})
            except PortFwdError:
                client.close()
            except OSError:
                client.close()

    def _serve_open(self, sid: int, export_id: str) -> None:
        """导出侧接流：目标端口只查本机导出表，中继给的只是 export_id。"""
        def fail(reason: str) -> None:
            try:
                self.send_json({"type": "open_fail", "stream": sid, "reason": reason})
            except PortFwdError:
                pass

        with self._lock:
            exp = self._exports.get(export_id)
            full = len(self._streams) >= MAX_LOCAL_STREAMS
        if exp is None or exp.port <= 0:
            fail("unknown_export")
            return
        if full:
            fail("too_many_streams")
            return
        try:
            sock = policy.dial_loopback(exp.port)
        except OSError:
            fail("connect_failed")
            return
        logger.debug("portfwd stream %s dialed port=%s", sid, exp.port)
        if not policy.dialed_service_is_mine(sock, exp.port):
            sock.close()
            logger.warning("portfwd export port=%s now served by a foreign process; refusing", exp.port)
            fail("foreign_listener")
            return
        conn = self._conn
        if conn is None or conn.closed:
            sock.close()
            return
        stream = FwdStream(self, sid, sock, "export", export_id, conn.window)
        with self._lock:
            still_exported = export_id in self._exports
            if still_exported:
                self._streams[sid] = stream
                exp.streams[sid] = stream
        if not still_exported:
            sock.close()
            fail("unknown_export")
            return
        # 先回 open_ok 再起泵：服务端先开口的协议（连上就推数据）不能抢在 open_ok 之前发数据帧。
        try:
            self.send_json({"type": "open_ok", "stream": sid})
        except PortFwdError:
            stream.close("relay_lost", notify_relay=False)
            return
        stream.on_open_ok()
        stream.start()
        logger.debug("portfwd stream %s open (export=%s)", sid, export_id)

    # -- 中继回调（读线程）

    def on_relay_data(self, sid: int, payload: bytes) -> None:
        stream = self._streams.get(sid)
        if stream is not None:
            stream.on_data(payload)

    def on_relay_event(self, m: Dict[str, Any]) -> None:
        kind = m.get("type")
        sid = m.get("stream")
        stream = self._streams.get(sid) if isinstance(sid, int) else None
        if kind == "credit" and stream is not None:
            n = m.get("n")
            if isinstance(n, int) and n > 0:
                stream.on_credit(n)
        elif kind == "fin" and stream is not None:
            stream.on_fin()
        elif kind == "close" and stream is not None:
            reason = str(m.get("reason") or "peer_closed")
            if reason == "done":
                stream.on_peer_done()
            else:
                stream.close(reason, notify_relay=False)
        elif kind == "open_ok" and stream is not None:
            stream.on_open_ok()
        elif kind == "open_fail" and stream is not None:
            stream.on_open_fail(str(m.get("reason") or "refused"))
        elif kind == "open" and isinstance(sid, int) and sid % 2 == 0:
            threading.Thread(target=self._serve_open, args=(sid, str(m.get("export") or "")),
                             name=f"portfwd-open-{sid}", daemon=True).start()
        elif kind == "revoked":
            if m.get("grant"):
                self._drop_import(str(m.get("grant")), str(m.get("reason") or "revoked"))
            if m.get("export"):
                self._drop_export(str(m.get("export")), str(m.get("reason") or "revoked"))
            threading.Thread(target=self._maybe_disconnect, daemon=True).start()

    def on_relay_closed(self, conn: RelayConnection, reason: str) -> None:
        with self._lock:
            if self._conn is not conn:
                return
            self._conn = None
            if self._exports or self._imports:
                self._last_error = reason
        if reason != "idle":
            logger.info("portfwd relay session closed: %s", reason)
        self._teardown_all(reason, notify_relay=False)

    # -- 清理

    def _drop_export(self, export_id: str, reason: str) -> None:
        with self._lock:
            exp = self._exports.pop(export_id, None)
        if exp is None:
            return
        for stream in list(exp.streams.values()):
            stream.close(reason)
        logger.info("portfwd export dropped export=%s reason=%s", export_id, reason)

    def _drop_import(self, grant_id: str, reason: str) -> None:
        with self._lock:
            imp = self._imports.pop(grant_id, None)
        if imp is None:
            return
        imp.closed = True
        try:
            imp.listener.close()
        except OSError:
            pass
        for stream in list(imp.streams.values()):
            stream.close(reason)
        logger.info("portfwd import dropped export=%s local_port=%s reason=%s", imp.export_id, imp.local_port, reason)

    def _teardown_all(self, reason: str, *, notify_relay: bool = True) -> None:
        with self._lock:
            exports = list(self._exports)
            imports = list(self._imports)
            conn = self._conn
        for eid in exports:
            self._drop_export(eid, reason)
        for gid in imports:
            self._drop_import(gid, reason)
        with self._lock:
            leftovers = list(self._streams.values())
        for stream in leftovers:
            stream.close(reason, notify_relay=False)
        if notify_relay and conn is not None:
            conn.close(reason)

    def _tick_loop(self) -> None:
        last_ping = time.monotonic()
        last_session_check = 0.0
        while not self._stop.wait(1.0):
            conn = self._conn
            if conn is None or conn.closed:
                continue
            now = time.monotonic()
            if now - last_session_check >= 5.0:
                last_session_check = now
                try:
                    current = self._session_loader()
                except Exception:
                    current = None
                # 本机登出 / 换号：立即拆掉全部转发，不等中继复核。
                if not current or current.get("access_token") != conn.token:
                    self._teardown_all("logged_out")
                    continue
            if now - last_ping >= PING_INTERVAL_S:
                last_ping = now
                try:
                    conn.send_json({"type": "ping"})
                except PortFwdError:
                    continue
            with self._lock:
                due = [i for i in self._imports.values() if now - i.last_renew >= conn.grant_ttl / 3]
            for imp in due:
                try:
                    conn.request({"type": "renew", "grant": imp.grant_id})
                    imp.last_renew = time.monotonic()
                except PortFwdError as exc:
                    if exc.code in ("not_found", "relay_lost"):
                        self._drop_import(imp.grant_id, "grant_lost")
                        threading.Thread(target=self._maybe_disconnect, daemon=True).start()
