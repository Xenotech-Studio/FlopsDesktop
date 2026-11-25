"""本机 TCP 端点的属主判定：「这个监听 / 这条连接是不是当前 OS 用户的进程」。

两处用途：
  - 导出：只允许导出**本用户进程**监听的回环端口（别的用户、系统服务的端口一律拒）；
    每次接流拨通后再核对一次「实际连上的那个进程」。
  - 导入：本机 loopback 监听上接进来的连接，只接受本用户进程发起的（同机其他用户连不进来）。

Windows 走 GetExtendedTcpTable 拿 PID、再读该进程令牌的用户 SID；Linux 读 /proc/net/tcp{,6}
的 uid 列；macOS 用 lsof。判不出来（查询失败、进程已退出、无权限读别人的进程）一律当作「不是自己」。
"""
from __future__ import annotations

import ipaddress
import os
import re
import subprocess
import sys
from typing import Dict, Iterable, List, Optional, Tuple

LISTEN_ANY = ("0.0.0.0", "::")


def _is_loopback_or_any(addr: str) -> bool:
    if addr in LISTEN_ANY:
        return True
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return ip.is_loopback


# ---------------------------------------------------------------------- Windows

def _win_listener_pids(port: int) -> List[int]:
    from . import winsec

    return [r.pid for r in winsec.tcp_rows()
            if r.state == winsec.MIB_TCP_STATE_LISTEN and r.local_port == port and _is_loopback_or_any(r.local_addr)]


def _win_connection_pid(local_port: int, remote_port: int) -> Optional[int]:
    """None = 查不到或已无属主（TIME_WAIT 等关闭中的连接 PID 记为 0）。"""
    from . import winsec

    for r in winsec.tcp_rows():
        if (r.local_port == local_port and r.remote_port == remote_port
                and r.state != winsec.MIB_TCP_STATE_LISTEN and _is_loopback_or_any(r.local_addr)):
            return r.pid or None
    return None


def _win_pid_is_mine(pid: int) -> bool:
    from . import winsec

    sid = winsec.process_user_sid(pid)
    return sid is not None and sid == winsec.current_user_sid()


# ---------------------------------------------------------------------- Linux

def _linux_rows() -> List[Tuple[int, int, int, int, int]]:
    """(local_port, remote_port, state, uid, inode)，只取回环 / 通配地址。inode 为 0 = 孤儿（应用已关闭）。"""
    rows: List[Tuple[int, int, int, int, int]] = []
    for path, width in (("/proc/net/tcp", 8), ("/proc/net/tcp6", 32)):
        try:
            with open(path, encoding="ascii") as fh:
                lines = fh.read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10:
                continue
            laddr, lport = parts[1].split(":")
            _raddr, rport = parts[2].split(":")
            if len(laddr) != width or not _linux_addr_local(laddr):
                continue
            rows.append((int(lport, 16), int(rport, 16), int(parts[3], 16), int(parts[7]), int(parts[9])))
    return rows


def _linux_addr_local(hexaddr: str) -> bool:
    raw = bytes.fromhex(hexaddr)
    # /proc 里每 4 字节一组按主机字节序（小端）存放
    fixed = b"".join(raw[i:i + 4][::-1] for i in range(0, len(raw), 4))
    addr = str(ipaddress.ip_address(fixed))
    return _is_loopback_or_any(addr)


# ---------------------------------------------------------------------- macOS

def _lsof_uids(args: List[str]) -> List[int]:
    try:
        out = subprocess.run(["lsof", "-nP", *args, "-Fu"], capture_output=True, text=True, timeout=5).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    return [int(line[1:]) for line in out.splitlines() if line.startswith("u") and line[1:].isdigit()]


# ---------------------------------------------------------------------- 公共入口

def listener_status(port: int) -> str:
    """``mine`` / ``not_listening`` / ``foreign``（有任一监听者不属于本用户，或判不出来）。"""
    if sys.platform == "win32":
        pids = _win_listener_pids(port)
        if not pids:
            return "not_listening"
        if any(pid == os.getpid() for pid in pids):
            return "core_internal"
        return "mine" if all(_win_pid_is_mine(pid) for pid in pids) else "foreign"
    if sys.platform.startswith("linux"):
        uids = [uid for lport, _rport, state, uid, _ino in _linux_rows() if lport == port and state == 0x0A]
        if not uids:
            return "not_listening"
        return "mine" if all(uid == os.getuid() for uid in uids) else "foreign"
    uids = _lsof_uids([f"-iTCP:{port}", "-sTCP:LISTEN"])
    if not uids:
        return "not_listening"
    return "mine" if all(uid == os.getuid() for uid in uids) else "foreign"


def listener_observations(ports: Iterable[int]) -> Dict[int, str]:
    """批量观察源端口是否监听：``listening`` / ``not_listening`` / ``unknown``。

    仅查询 OS 的 TCP 表，不连接端口。任何权限、工具或解析失败都返回 unknown，绝不把未知
    伪装成端口空闲。一次 status 最多做一次系统查询，避免按 export 数量放大开销。
    """
    wanted = {int(port) for port in ports if 0 < int(port) <= 65535}
    if not wanted:
        return {}
    unknown = {port: "unknown" for port in wanted}
    try:
        if sys.platform == "win32":
            from . import winsec

            listening = {row.local_port for row in winsec.tcp_rows()
                         if row.state == winsec.MIB_TCP_STATE_LISTEN and _is_loopback_or_any(row.local_addr)}
        elif sys.platform.startswith("linux"):
            readable = any(os.access(path, os.R_OK) for path in ("/proc/net/tcp", "/proc/net/tcp6"))
            if not readable:
                return unknown
            listening = {local for local, _remote, state, _uid, _inode in _linux_rows() if state == 0x0A}
        else:
            proc = subprocess.run(["lsof", "-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-Fn"],
                                  capture_output=True, text=True, timeout=1.5)
            # lsof: 0=有匹配，1=无匹配；其它退出码或权限报错均不可确认。
            if proc.returncode not in (0, 1) or (proc.stderr.strip() and proc.returncode != 0):
                return unknown
            listening = set()
            for line in proc.stdout.splitlines():
                if not line.startswith("n"):
                    continue
                match = re.search(r":(\d+)$", line)
                if match:
                    listening.add(int(match.group(1)))
    except (OSError, subprocess.SubprocessError, ValueError):
        return unknown
    return {port: ("listening" if port in listening else "not_listening") for port in wanted}


def listener_observation(port: int) -> str:
    return listener_observations([port]).get(port, "unknown")


def connection_owner(local_port: int, remote_port: int) -> str:
    """回环上 ``local_port ↔ remote_port`` 这条连接 local 端的属主：``mine`` / ``foreign`` / ``unknown``。

    ``unknown``：查不到这条连接，或它已被应用关闭、内核里成了无属主的孤儿（Linux uid 0 + inode 0、
    Windows PID 0）——服务端「推完数据立刻关」时拨号方来核对就会碰到。是 Core 自己的连接算 ``foreign``。
    """
    if sys.platform == "win32":
        pid = _win_connection_pid(local_port, remote_port)
        if pid is None:
            return "unknown"
        return "mine" if pid != os.getpid() and _win_pid_is_mine(pid) else "foreign"
    if sys.platform.startswith("linux"):
        rows = [(uid, ino) for lport, rport, state, uid, ino in _linux_rows()
                if lport == local_port and rport == remote_port and state != 0x0A]
        owned = [uid for uid, ino in rows if ino != 0]
        if not owned:
            return "unknown"
        return "mine" if all(uid == os.getuid() for uid in owned) else "foreign"
    # lsof 按端口取到的是这条连接两端（以及同端口上其它连接）的进程：粒度更粗，只会多拒不会多放。
    # 客户端可能在 accept 后、属主查询前已经 shutdown(SHUT_WR)，此时连接会进入
    # FIN_WAIT/CLOSE_WAIT 而不再属于 ESTABLISHED。仍按客户端临时端口精确查询，
    # 但不按 TCP 状态过滤；查不到继续返回 unknown 并默认拒绝。
    uids = _lsof_uids([f"-iTCP:{local_port}"])
    if not uids:
        return "unknown"
    return "mine" if all(uid == os.getuid() for uid in uids) else "foreign"


def connection_is_mine(local_port: int, remote_port: int) -> bool:
    """导入监听用：发起连接的客户端（传 对端临时端口, 监听端口）必须明确属于本用户，判不出来就拒。"""
    return connection_owner(local_port, remote_port) == "mine"
