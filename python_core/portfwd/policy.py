"""导出端口的准入规则与回环拨号。目标地址只在本机决定：永远是 127.0.0.1 / ::1 上的导出端口。

准入（``check_exportable``，导出时；拨号后另核对实际连上的进程）：
  1. 1024–65535：特权端口不是开发服务。
  2. 不是远程管理 / 调试的知名端口（RDP、WinRM、VNC、Chromium/Node 调试、OAuth 回调）。
  3. 不是 Core 自己的内部端口：Core API、浏览器桥、CDP（DevToolsActivePort）、本 Core 的导入监听；
     Windows 上监听者 PID 就是 Core 自己也一律拒。
  4. 有监听，且所有监听者都属于当前 OS 用户。
  5. 不是调试协议端点（``/json/version`` 自报 Protocol-Version / webSocketDebuggerUrl）。
"""
from __future__ import annotations

import http.client
import json
import os
import socket
import sys
from pathlib import Path
from typing import Iterable, Optional, Set
from urllib.parse import urlparse

from . import owner

MIN_PORT = 1024
MAX_PORT = 65535
# RDP、WinRM、VNC、Chromium / Node 调试默认端口、Codex OAuth 回调。
BLOCKED_PORTS = frozenset({3389, 5985, 5986, 5900, 9222, 9229, 1455})


class PortPolicyError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _devtools_port_files() -> Iterable[Path]:
    """Electron userData/DevToolsActivePort（main.js 开了 remote-debugging-port=0 时 Chromium 写入）。"""
    home = Path.home()
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA") or home / "AppData" / "Roaming")
    elif sys.platform == "darwin":
        base = home / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config")
    for name in ("FlopsDesktop", "flops-desktop", "Electron"):
        yield base / name / "DevToolsActivePort"


def core_internal_ports(core_port: int) -> Set[int]:
    ports: Set[int] = {core_port}
    try:
        from ..shared.service import browser_bridge

        bridge = urlparse(browser_bridge._bridge_url() or "")  # pyright: ignore[reportPrivateUsage]
        if bridge.port:
            ports.add(int(bridge.port))
    except Exception:
        pass
    for path in _devtools_port_files():
        try:
            first = path.read_text(encoding="utf-8").splitlines()[0].strip()
            if first.isdigit():
                ports.add(int(first))
        except (OSError, IndexError):
            continue
    return ports


def _looks_like_debugger(port: int) -> bool:
    """问一句 ``GET /json/version``：Chromium / Node 调试端点会自报协议版本。直连回环，不走代理。"""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1.0)
    try:
        conn.request("GET", "/json/version", headers={"Host": f"127.0.0.1:{port}"})
        resp = conn.getresponse()
        body = resp.read(8192)
        if resp.status != 200:
            return False
        data = json.loads(body.decode("utf-8", "replace"))
        return isinstance(data, dict) and ("Protocol-Version" in data or "webSocketDebuggerUrl" in data)
    except Exception:
        return False
    finally:
        conn.close()


def check_port_number(port: object) -> int:
    if isinstance(port, bool) or not isinstance(port, int):
        raise PortPolicyError("bad_port", "port must be an integer")
    if not MIN_PORT <= port <= MAX_PORT:
        raise PortPolicyError("bad_port", f"port must be within {MIN_PORT}-{MAX_PORT}")
    return port


def check_exportable(port: object, internal_ports: Set[int]) -> int:
    p = check_port_number(port)
    if p in BLOCKED_PORTS:
        raise PortPolicyError("forbidden_port", f"port {p} is a remote-admin/debugger/OAuth port and cannot be exported")
    if p in internal_ports:
        raise PortPolicyError("forbidden_port", f"port {p} is internal to Flops Core and cannot be exported")
    status = owner.listener_status(p)
    if status == "core_internal":
        raise PortPolicyError("forbidden_port", f"port {p} is internal to Flops Core and cannot be exported")
    if status == "not_listening":
        raise PortPolicyError("not_listening", f"nothing is listening on loopback port {p}")
    if status != "mine":
        raise PortPolicyError("foreign_listener", f"port {p} is not served by a process of the current OS user")
    if _looks_like_debugger(p):
        raise PortPolicyError("forbidden_port", f"port {p} is a debugger (CDP/inspector) endpoint and cannot be exported")
    return p


def dial_loopback(port: int, timeout: float = 5.0) -> socket.socket:
    """只拨回环：先 127.0.0.1，再 ::1（Vite 等在新版 Node 上可能只监听 ::1）。"""
    last: Optional[OSError] = None
    for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect((host, port))
            sock.settimeout(None)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            return sock
        except OSError as exc:
            last = exc
            sock.close()
    raise last or OSError("connect failed")


def dialed_service_is_mine(sock: socket.socket, port: int) -> bool:
    """拨通后核对：接起这条连接的服务进程属于本用户（防导出后端口被别的进程接管）。

    服务端连上就推完数据并关闭时，它那一端已成无属主的孤儿，逐连接判不出来；这时退回核对该端口
    此刻的监听者——连接正是它 accept 出来的。
    """
    try:
        ephemeral = int(sock.getsockname()[1])
    except OSError:
        return False
    verdict = owner.connection_owner(port, ephemeral)
    if verdict == "unknown":
        return owner.listener_status(port) == "mine"
    return verdict == "mine"


def bind_import_listener(port: int) -> socket.socket:
    """导入监听只绑 127.0.0.1。Windows 上用 SO_EXCLUSIVEADDRUSE 防同机别的进程抢绑同端口。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if sys.platform == "win32":
            sock.setsockopt(socket.SOL_SOCKET, getattr(socket, "SO_EXCLUSIVEADDRUSE", -5), 1)
        else:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", port))
        sock.listen(64)
    except OSError:
        sock.close()
        raise
    return sock
