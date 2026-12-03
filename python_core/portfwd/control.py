"""端口转发的本机控制通道：只有**同一 OS 用户**的进程能驱动导出 / 导入 / 撤销。

刻意不走 Core 的 HTTP API（127.0.0.1:18300 无鉴权、CORS 全开，本机任何进程和网页都摸得到）。

- Windows：命名管道，显式 DACL 只授当前用户（见 winsec 模块说明），拒远程客户端；
  接入后再核对客户端进程令牌的用户 SID。
- macOS / Linux：``~/.flops-desktop/portfwd/control.sock``，目录 0700、socket 0600，
  接入后用 SO_PEERCRED / LOCAL_PEERCRED 核对对端 uid。

管道 / socket 名由「当前用户 SID + Core 数据目录」决定，CLI 用同一算法找到它
（python_cli/ports_cli.py 里有一份同样的推导，两边测试固定了结果一致）。

报文：4 字节大端长度 + UTF-8 JSON，一问一答，单条 ≤ 64 KiB。
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import socket
import stat
import struct
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Optional

from .manager import PortForwardManager, PortFwdError

logger = logging.getLogger("flops.portfwd.control")

MAX_MESSAGE = 64 * 1024
READ_TIMEOUT_S = 10.0
MAX_HANDLERS = 8


def control_endpoint(session_dir: Path, namespace: str = "portfwd") -> str:
    resolved = os.path.normcase(str(Path(session_dir).expanduser().resolve()))
    if sys.platform == "win32":
        from . import winsec

        digest = hashlib.sha256(f"{winsec.current_user_sid()}|{resolved}".encode("utf-8")).hexdigest()[:24]
        return rf"\\.\pipe\flops-{namespace}-{digest}"
    return str(Path(resolved) / namespace / "control.sock")


def _decode(raw: bytes) -> Dict[str, Any]:
    msg: Any = json.loads(raw.decode("utf-8"))
    if not isinstance(msg, dict):
        raise ValueError("request must be an object")
    return {str(k): v for k, v in msg.items()}  # pyright: ignore[reportUnknownVariableType]


def _encode(payload: Dict[str, Any]) -> bytes:
    body = json.dumps(payload, ensure_ascii=True).encode("utf-8")
    return struct.pack(">I", len(body)) + body


class ControlServer:
    def __init__(self, manager: Optional[PortForwardManager], session_dir: Path, *,
                 namespace: str = "portfwd", dispatch: Optional[Callable[[Dict[str, Any]], Any]] = None) -> None:
        self.manager = manager
        self.dispatch = dispatch
        self.namespace = namespace
        self.endpoint = control_endpoint(session_dir, namespace)
        self._stop = threading.Event()
        self._slots = threading.BoundedSemaphore(MAX_HANDLERS)
        self._thread: Optional[threading.Thread] = None
        self._unix_sock: Optional[socket.socket] = None
        self._unix_endpoint_id: Optional[tuple[int, int]] = None
        self.error = ""
        self._ready = threading.Event()
        self._workers_lock = threading.Lock()
        self._windows_workers: set[threading.Thread] = set()

    # ------------------------------------------------------------------ 分发

    def handle(self, req: Dict[str, Any]) -> Dict[str, Any]:
        op = req.get("op")
        if self.dispatch is not None:
            from ..executor.coding_agent_proxy import AgentConfigError
            try:
                return {"ok": True, "result": self.dispatch(req)}
            except AgentConfigError as exc:
                return {"ok": False, "error": exc.code, "message": str(exc)}
            except Exception as exc:
                return {"ok": False, "error": "internal_error", "message": type(exc).__name__}
        m = self.manager
        if m is None:
            return {"ok": False, "error": "unknown_op"}
        ops: Dict[str, Callable[[], Any]] = {
            "status": lambda: m.status(),
            "export": lambda: m.export(req.get("port"), req.get("name")),
            "import": lambda: m.import_(req.get("export"), req.get("local_port")),
            "suggest_local_port": lambda: m.suggest_local_port(req.get("source_port")),
            "revoke": lambda: m.revoke(req.get("id")),
            "remote_ls": lambda: m.remote_list(),
            "device_status": lambda: m.device_status(req.get("device_id")),
            "device_export": lambda: m.device_export(req.get("device_id"), req.get("port"), req.get("name")),
            "device_revoke": lambda: m.device_revoke(req.get("device_id"), req.get("id")),
            "stats": lambda: m.stream_stats(),
        }
        fn = ops.get(op) if isinstance(op, str) else None
        if fn is None:
            return {"ok": False, "error": "unknown_op", "message": f"unknown op {op!r}"}
        try:
            return {"ok": True, "result": fn()}
        except PortFwdError as exc:
            return {"ok": False, "error": exc.code, "message": exc.message}
        except Exception as exc:  # 控制通道永不因单个请求崩掉
            logger.exception("portfwd control op=%s failed", op)
            return {"ok": False, "error": "internal_error", "message": type(exc).__name__}

    # ------------------------------------------------------------------ 生命周期

    def start(self) -> bool:
        target = self._serve_windows if sys.platform == "win32" else self._serve_unix
        self._thread = threading.Thread(target=target, name=f"{self.namespace}-control", daemon=True)
        self._thread.start()
        self._ready.wait(5.0)
        if not self._ready.is_set():
            self.error = "control startup timed out"
            self.stop()
        return not self.error

    def owns_endpoint(self) -> bool:
        if self._stop.is_set():
            return False
        if sys.platform == "win32":
            return self._thread is not None and self._thread.is_alive() and not self.error
        try:
            st = os.lstat(self.endpoint)
        except OSError:
            return False
        return self._unix_endpoint_id == (st.st_dev, st.st_ino)

    def stop(self) -> None:
        owned = self.owns_endpoint()
        self._stop.set()
        if self._unix_sock is not None:
            try:
                self._unix_sock.close()
            except OSError:
                pass
            if owned:
                try:
                    st = os.lstat(self.endpoint)
                    if self._unix_endpoint_id == (st.st_dev, st.st_ino):
                        os.unlink(self.endpoint)
                except OSError:
                    pass
        if self._thread is not None:
            self._thread.join(timeout=3.0)
        with self._workers_lock:
            workers = tuple(self._windows_workers)
        deadline = time.monotonic() + 3
        for worker in workers:
            worker.join(timeout=max(0.0, deadline - time.monotonic()))

    # ------------------------------------------------------------------ Windows

    def _serve_windows(self) -> None:
        from . import winsec

        pending = None
        try:
            pending = winsec.create_pipe(self.endpoint, first=True, nonblocking=True)
            self._ready.set()
            while not self._stop.is_set():
                if not winsec.poll_pipe_client(pending):
                    self._stop.wait(0.05)
                    continue
                # Keep an instance open while handing off the connected one.
                # This avoids a name-ownership gap even if the worker exits immediately.
                next_handle = winsec.create_pipe(self.endpoint, first=False, nonblocking=True)
                connected, pending = pending, next_handle
                if not self._stop.is_set() and self._slots.acquire(blocking=False):
                    worker = threading.Thread(target=self._windows_client, args=(connected,),
                                              name=f"{self.namespace}-control-client", daemon=True)
                    with self._workers_lock:
                        self._windows_workers.add(worker)
                        worker.start()
                else:
                    winsec.close_handle(connected)
        except OSError as exc:
            self.error = f"control pipe unavailable: {exc}"
            logger.error("%s %s", self.namespace, self.error)
        finally:
            if pending is not None:
                winsec.close_handle(pending)
            self._ready.set()

    def _windows_client(self, handle: int) -> None:
        from . import winsec

        try:
            pid = winsec.pipe_client_pid(handle)
            if winsec.process_user_sid(pid) != winsec.current_user_sid():
                logger.warning("portfwd control rejected client pid=%s (different user)", pid)
                return
            deadline = time.monotonic() + READ_TIMEOUT_S
            (size,) = struct.unpack(">I", winsec.read_exact(handle, 4, deadline, stop=self._stop))
            if size > MAX_MESSAGE:
                return
            try:
                req = _decode(winsec.read_exact(handle, size, deadline, stop=self._stop))
            except ValueError:
                response = {"ok": False, "error": "bad_request"}
            else:
                response = self.handle(req)
            frame = _encode(response)
            if len(frame) > MAX_MESSAGE:
                frame = _encode({"ok": False, "error": "oversized_reply"})
            winsec.write_all(handle, frame)
            winsec.wait_for_pipe_reader(handle, self._stop, time.monotonic() + READ_TIMEOUT_S)
        except (OSError, TimeoutError, struct.error):
            pass
        finally:
            winsec.close_handle(handle)
            self._slots.release()
            with self._workers_lock:
                self._windows_workers.discard(threading.current_thread())

    # ------------------------------------------------------------------ Unix

    def _serve_unix(self) -> None:
        path = Path(self.endpoint)
        try:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            st = os.lstat(path.parent)
            if st.st_uid != os.getuid() or not stat.S_ISDIR(st.st_mode):
                raise OSError("control directory is not private to this user")
            if stat.S_IMODE(st.st_mode) != 0o700:
                os.chmod(path.parent, 0o700)
            if path.exists() or path.is_symlink():
                if not stat.S_ISSOCK(os.lstat(path).st_mode):
                    raise OSError("control path exists and is not a socket")
                if self.namespace == "coding-agents":
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                        probe.settimeout(0.5)
                        try:
                            probe.connect(str(path))
                        except (FileNotFoundError, ConnectionRefusedError):
                            pass
                        else:
                            raise OSError("coding control is already served by a running Core")
                path.unlink(missing_ok=True)
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(str(path))
            st = path.lstat()
            self._unix_endpoint_id = (st.st_dev, st.st_ino)
            os.chmod(path, 0o600)
            srv.listen(8)
        except OSError as exc:
            if "srv" in locals():
                srv.close()
            self.error = f"control socket unavailable: {exc}"
            logger.error("portfwd %s", self.error)
            self._ready.set()
            return
        self._unix_sock = srv
        self._ready.set()
        while not self._stop.is_set():
            try:
                client, _ = srv.accept()
            except OSError:
                break
            if not self._slots.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=self._unix_client, args=(client,), daemon=True).start()

    def _unix_client(self, client: socket.socket) -> None:
        try:
            if _peer_uid(client) != os.getuid():
                return
            client.settimeout(READ_TIMEOUT_S)
            (size,) = struct.unpack(">I", _recv_exact(client, 4))
            if size > MAX_MESSAGE:
                return
            try:
                req = _decode(_recv_exact(client, size))
            except ValueError:
                client.sendall(_encode({"ok": False, "error": "bad_request"}))
                return
            client.sendall(_encode(self.handle(req)))
        except (OSError, struct.error):
            pass
        finally:
            client.close()
            self._slots.release()


def _recv_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            raise OSError("peer closed")
        buf += chunk
    return bytes(buf)


def _peer_uid(sock: socket.socket) -> int:
    if sys.platform.startswith("linux"):
        raw = sock.getsockopt(socket.SOL_SOCKET, getattr(socket, "SO_PEERCRED", 17), struct.calcsize("3i"))
        return struct.unpack("3i", raw)[1]
    # macOS / BSD：LOCAL_PEERCRED → struct xucred { u_int cr_version; uid_t cr_uid; ... }
    raw = sock.getsockopt(0, 0x001, 76)
    return struct.unpack_from("I", raw, 4)[0]
