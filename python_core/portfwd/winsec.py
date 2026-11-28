"""Windows 安全原语（纯 ctypes，零依赖）：用户 SID、命名管道 DACL、TCP 连接属主。

端口转发的本机控制通道在 Windows 上是一个命名管道，权限靠**显式 DACL**，不是 chmod：

  O:<当前用户>  D:P(A;;GA;;;<当前用户>)(D;;GA;;;NU)

  - ``P``：受保护，不继承任何默认 ACE（默认 DACL 会给 Everyone / 匿名读权限）；
  - 只给当前用户一条允许 ACE；SYSTEM、Administrators 都不在里面；
  - 另加对 NETWORK 登录的显式拒绝，并以 PIPE_REJECT_REMOTE_CLIENTS 拒绝远程客户端；
  - 首个实例用 FILE_FLAG_FIRST_PIPE_INSTANCE 创建：名字已被别人（抢注）占着就失败，不和它共用。
  - 管道没有显式完整性标签 → 默认 Medium 且 No-Write-Up：同用户的低完整性（沙箱）进程也写不进来。

服务端 / 客户端连上后还各自核对对端进程的令牌用户 SID（纵深防御，也防管道名被抢注）。
"""
from __future__ import annotations

import ctypes
import socket
import sys
import time
from ctypes import wintypes
from typing import List, NamedTuple, Optional, Tuple

if sys.platform != "win32":  # pragma: no cover - 仅 Windows 导入
    raise ImportError("winsec is Windows-only")

kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
iphlpapi = ctypes.WinDLL("iphlpapi", use_last_error=True)

INVALID_HANDLE_VALUE = wintypes.HANDLE(-1).value
PIPE_ACCESS_DUPLEX = 0x00000003
FILE_FLAG_FIRST_PIPE_INSTANCE = 0x00080000
PIPE_TYPE_BYTE = 0x0
PIPE_READMODE_BYTE = 0x0
PIPE_WAIT = 0x0
PIPE_NOWAIT = 0x1
PIPE_REJECT_REMOTE_CLIENTS = 0x00000008
PIPE_UNLIMITED_INSTANCES = 255
GENERIC_READ = 0x80000000
GENERIC_WRITE = 0x40000000
OPEN_EXISTING = 3
SECURITY_SQOS_PRESENT = 0x00100000
SECURITY_IDENTIFICATION = 0x00010000
TOKEN_QUERY = 0x0008
TOKEN_USER_CLASS = 1
PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
SDDL_REVISION_1 = 1
SE_KERNEL_OBJECT = 6
OWNER_SECURITY_INFORMATION = 0x1
DACL_SECURITY_INFORMATION = 0x4
LABEL_SECURITY_INFORMATION = 0x10
ERROR_FILE_NOT_FOUND = 2
ERROR_ACCESS_DENIED = 5
ERROR_BROKEN_PIPE = 109
ERROR_INSUFFICIENT_BUFFER = 122
ERROR_PIPE_BUSY = 231
ERROR_NO_DATA = 232
ERROR_PIPE_CONNECTED = 535
ERROR_PIPE_LISTENING = 536
AF_INET = 2
AF_INET6 = 23
TCP_TABLE_OWNER_PID_ALL = 5
MIB_TCP_STATE_LISTEN = 2


class SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("nLength", wintypes.DWORD), ("lpSecurityDescriptor", wintypes.LPVOID),
                ("bInheritHandle", wintypes.BOOL)]


class SID_AND_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("Sid", wintypes.LPVOID), ("Attributes", wintypes.DWORD)]


def _sig(fn, restype, *argtypes) -> None:  # noqa: ANN001
    fn.restype = restype
    fn.argtypes = list(argtypes)


_sig(kernel32.GetCurrentProcess, wintypes.HANDLE)
_sig(kernel32.OpenProcess, wintypes.HANDLE, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
_sig(kernel32.CloseHandle, wintypes.BOOL, wintypes.HANDLE)
_sig(kernel32.LocalFree, wintypes.HLOCAL, wintypes.HLOCAL)
_sig(kernel32.CreateNamedPipeW, wintypes.HANDLE, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD,
     wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(SECURITY_ATTRIBUTES))
_sig(kernel32.SetNamedPipeHandleState, wintypes.BOOL, wintypes.HANDLE,
     ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID, wintypes.LPVOID)
_sig(kernel32.ConnectNamedPipe, wintypes.BOOL, wintypes.HANDLE, wintypes.LPVOID)
_sig(kernel32.DisconnectNamedPipe, wintypes.BOOL, wintypes.HANDLE)
_sig(kernel32.GetNamedPipeClientProcessId, wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG))
_sig(kernel32.GetNamedPipeServerProcessId, wintypes.BOOL, wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG))
_sig(kernel32.CreateFileW, wintypes.HANDLE, wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
     wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE)
_sig(kernel32.WaitNamedPipeW, wintypes.BOOL, wintypes.LPCWSTR, wintypes.DWORD)
_sig(kernel32.ReadFile, wintypes.BOOL, wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
     ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID)
_sig(kernel32.WriteFile, wintypes.BOOL, wintypes.HANDLE, wintypes.LPCVOID, wintypes.DWORD,
     ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID)
_sig(kernel32.PeekNamedPipe, wintypes.BOOL, wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
     ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD))
_sig(advapi32.OpenProcessToken, wintypes.BOOL, wintypes.HANDLE, wintypes.DWORD, ctypes.POINTER(wintypes.HANDLE))
_sig(advapi32.GetTokenInformation, wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID,
     wintypes.DWORD, ctypes.POINTER(wintypes.DWORD))
_sig(advapi32.ConvertSidToStringSidW, wintypes.BOOL, wintypes.LPVOID, ctypes.POINTER(wintypes.LPWSTR))
_sig(advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW, wintypes.BOOL, wintypes.LPCWSTR,
     wintypes.DWORD, ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.ULONG))
_sig(advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW, wintypes.BOOL, wintypes.LPVOID,
     wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(wintypes.LPWSTR), ctypes.POINTER(wintypes.ULONG))
_sig(advapi32.GetSecurityInfo, wintypes.DWORD, wintypes.HANDLE, ctypes.c_int, wintypes.DWORD,
     ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.LPVOID),
     ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.LPVOID))
_sig(iphlpapi.GetExtendedTcpTable, wintypes.DWORD, wintypes.LPVOID, ctypes.POINTER(wintypes.DWORD),
     wintypes.BOOL, wintypes.ULONG, ctypes.c_int, wintypes.ULONG)


def _err(what: str) -> OSError:
    code = ctypes.get_last_error()
    return OSError(code, f"{what} failed: {ctypes.FormatError(code).strip()}", None, code)


def token_user_sid(token: int) -> str:
    size = wintypes.DWORD(0)
    advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, None, 0, ctypes.byref(size))
    buf = ctypes.create_string_buffer(size.value or 256)
    if not advapi32.GetTokenInformation(token, TOKEN_USER_CLASS, buf, len(buf), ctypes.byref(size)):
        raise _err("GetTokenInformation")
    sid_ptr = SID_AND_ATTRIBUTES.from_buffer(buf).Sid
    out = wintypes.LPWSTR()
    if not advapi32.ConvertSidToStringSidW(sid_ptr, ctypes.byref(out)):
        raise _err("ConvertSidToStringSid")
    try:
        return str(out.value)
    finally:
        kernel32.LocalFree(ctypes.cast(out, wintypes.HLOCAL))


def _process_token_sid(process: int) -> str:
    token = wintypes.HANDLE()
    if not advapi32.OpenProcessToken(process, TOKEN_QUERY, ctypes.byref(token)):
        raise _err("OpenProcessToken")
    try:
        return token_user_sid(token.value or 0)
    finally:
        kernel32.CloseHandle(token)


_CURRENT_SID: Optional[str] = None


def current_user_sid() -> str:
    global _CURRENT_SID
    if _CURRENT_SID is None:
        _CURRENT_SID = _process_token_sid(kernel32.GetCurrentProcess())
    return _CURRENT_SID


def process_user_sid(pid: int) -> Optional[str]:
    """读不到（进程已退出 / 别的用户的进程拒绝查询）返回 None —— 调用方一律按「不是自己」处理。"""
    if pid <= 0:
        return None
    process = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not process:
        return None
    try:
        return _process_token_sid(process)
    except OSError:
        return None
    finally:
        kernel32.CloseHandle(process)


def pipe_sddl(sid: str) -> str:
    return f"O:{sid}D:P(A;;GA;;;{sid})(D;;GA;;;NU)"


class _SecurityAttributes:
    def __init__(self, sddl: str) -> None:
        self._sd = wintypes.LPVOID()
        if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl, SDDL_REVISION_1, ctypes.byref(self._sd), None):
            raise _err("ConvertStringSecurityDescriptorToSecurityDescriptor")
        self.sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), self._sd, False)

    def free(self) -> None:
        if self._sd:
            kernel32.LocalFree(ctypes.cast(self._sd, wintypes.HLOCAL))
            self._sd = wintypes.LPVOID()


def object_sddl(handle: int) -> str:
    """读回内核对象实际生效的 owner + DACL（测试用它核对管道真实 ACL）。"""
    sd = wintypes.LPVOID()
    rc = advapi32.GetSecurityInfo(handle, SE_KERNEL_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                                  None, None, None, None, ctypes.byref(sd))
    if rc != 0:
        raise OSError(rc, f"GetSecurityInfo failed: {rc}")
    out = wintypes.LPWSTR()
    try:
        if not advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sd, SDDL_REVISION_1, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, ctypes.byref(out), None):
            raise _err("ConvertSecurityDescriptorToStringSecurityDescriptor")
        return str(out.value)
    finally:
        kernel32.LocalFree(ctypes.cast(sd, wintypes.HLOCAL))
        if out:
            kernel32.LocalFree(ctypes.cast(out, wintypes.HLOCAL))


# ---------------------------------------------------------------------- 命名管道

def create_pipe(name: str, *, first: bool, nonblocking: bool = False) -> int:
    sa = _SecurityAttributes(pipe_sddl(current_user_sid()))
    try:
        open_mode = PIPE_ACCESS_DUPLEX | (FILE_FLAG_FIRST_PIPE_INSTANCE if first else 0)
        handle = kernel32.CreateNamedPipeW(
            name, open_mode, PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | (PIPE_NOWAIT if nonblocking else PIPE_WAIT) | PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_UNLIMITED_INSTANCES, 65536, 65536, 0, ctypes.byref(sa.sa))
    finally:
        sa.free()
    if handle == INVALID_HANDLE_VALUE or not handle:
        raise _err("CreateNamedPipe")
    return int(handle)


def connect_pipe(handle: int) -> None:
    if not kernel32.ConnectNamedPipe(handle, None):
        code = ctypes.get_last_error()
        if code != ERROR_PIPE_CONNECTED:
            raise OSError(code, f"ConnectNamedPipe failed: {code}", None, code)


def poll_pipe_client(handle: int) -> bool:
    """Check a PIPE_NOWAIT instance and restore blocking I/O once connected."""
    if kernel32.ConnectNamedPipe(handle, None):
        # In NOWAIT mode success can only mean the instance became available.
        return False
    code = ctypes.get_last_error()
    if code == ERROR_PIPE_LISTENING:
        return False
    if code == ERROR_NO_DATA:
        kernel32.DisconnectNamedPipe(handle)
        return False
    if code != ERROR_PIPE_CONNECTED:
        raise OSError(code, f"ConnectNamedPipe failed: {code}", None, code)
    mode = wintypes.DWORD(PIPE_READMODE_BYTE | PIPE_WAIT)
    if not kernel32.SetNamedPipeHandleState(handle, ctypes.byref(mode), None, None):
        raise _err("SetNamedPipeHandleState")
    return True


def pipe_client_pid(handle: int) -> int:
    pid = wintypes.ULONG(0)
    if not kernel32.GetNamedPipeClientProcessId(handle, ctypes.byref(pid)):
        raise _err("GetNamedPipeClientProcessId")
    return int(pid.value)


def pipe_server_pid(handle: int) -> int:
    pid = wintypes.ULONG(0)
    if not kernel32.GetNamedPipeServerProcessId(handle, ctypes.byref(pid)):
        raise _err("GetNamedPipeServerProcessId")
    return int(pid.value)


def open_pipe_client(name: str, timeout_s: float = 5.0) -> int:
    """以 SecurityIdentification 打开：服务端最多只能「识别」我们，不能以我们的身份行事。"""
    deadline = time.monotonic() + timeout_s
    while True:
        handle = kernel32.CreateFileW(name, GENERIC_READ | GENERIC_WRITE, 0, None, OPEN_EXISTING,
                                      SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, None)
        if handle != INVALID_HANDLE_VALUE and handle:
            return int(handle)
        code = ctypes.get_last_error()
        if code != ERROR_PIPE_BUSY or time.monotonic() >= deadline:
            raise OSError(code, f"open pipe failed: {ctypes.FormatError(code).strip()}", None, code)
        kernel32.WaitNamedPipeW(name, 200)


def close_handle(handle: int) -> None:
    kernel32.CloseHandle(handle)


def wait_for_pipe_reader(handle: int, stop, deadline: float) -> None:
    # The protocol client closes after consuming the reply. Leave it buffered
    # for that interval without an unbounded server-side FlushFileBuffers.
    while not stop.is_set() and time.monotonic() < deadline:
        if not kernel32.PeekNamedPipe(handle, None, 0, None, None, None):
            return
        stop.wait(0.01)


def write_all(handle: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = wintypes.DWORD(0)
        chunk = bytes(view[:65536])
        if not kernel32.WriteFile(handle, chunk, len(chunk), ctypes.byref(written), None):
            raise _err("WriteFile")
        view = view[written.value:]


def read_exact(handle: int, n: int, deadline: float, *, stop=None) -> bytes:
    """读满 n 字节；先 Peek 再读，避免恶意 / 卡住的对端把线程永久挂在 ReadFile 上。"""
    out = bytearray()
    while len(out) < n:
        if stop is not None and stop.is_set():
            raise OSError("control server is stopping")
        avail = wintypes.DWORD(0)
        if not kernel32.PeekNamedPipe(handle, None, 0, None, ctypes.byref(avail), None):
            raise _err("PeekNamedPipe")
        if avail.value == 0:
            if time.monotonic() >= deadline:
                raise TimeoutError("pipe read timed out")
            time.sleep(0.01)
            continue
        want = min(n - len(out), avail.value)
        buf = ctypes.create_string_buffer(want)
        got = wintypes.DWORD(0)
        if not kernel32.ReadFile(handle, buf, want, ctypes.byref(got), None) or not got.value:
            raise _err("ReadFile")
        out += buf.raw[: got.value]
    return bytes(out)


# ---------------------------------------------------------------------- TCP 属主

class TcpRow(NamedTuple):
    state: int
    local_addr: str
    local_port: int
    remote_addr: str
    remote_port: int
    pid: int


class _Row4(ctypes.Structure):
    _fields_ = [("state", wintypes.DWORD), ("local_addr", wintypes.DWORD), ("local_port", wintypes.DWORD),
                ("remote_addr", wintypes.DWORD), ("remote_port", wintypes.DWORD), ("pid", wintypes.DWORD)]


class _Row6(ctypes.Structure):
    _fields_ = [("local_addr", ctypes.c_ubyte * 16), ("local_scope", wintypes.DWORD),
                ("local_port", wintypes.DWORD), ("remote_addr", ctypes.c_ubyte * 16),
                ("remote_scope", wintypes.DWORD), ("remote_port", wintypes.DWORD),
                ("state", wintypes.DWORD), ("pid", wintypes.DWORD)]


def _port(raw: int) -> int:
    return socket.ntohs(raw & 0xFFFF)


def _table(family: int) -> Tuple[bytes, int]:
    size = wintypes.DWORD(0)
    for _ in range(5):
        buf = ctypes.create_string_buffer(max(size.value, 4))
        rc = iphlpapi.GetExtendedTcpTable(buf, ctypes.byref(size), False, family, TCP_TABLE_OWNER_PID_ALL, 0)
        if rc == 0:
            count = ctypes.c_uint32.from_buffer(buf).value
            return buf.raw, count
        if rc != ERROR_INSUFFICIENT_BUFFER:
            raise OSError(rc, f"GetExtendedTcpTable failed: {rc}")
    raise OSError(ERROR_INSUFFICIENT_BUFFER, "GetExtendedTcpTable kept growing")


def tcp_rows() -> List[TcpRow]:
    rows: List[TcpRow] = []
    raw, count = _table(AF_INET)
    offset = ctypes.sizeof(wintypes.DWORD)
    for i in range(count):
        r4 = _Row4.from_buffer_copy(raw, offset + i * ctypes.sizeof(_Row4))
        rows.append(TcpRow(r4.state, socket.inet_ntoa(r4.local_addr.to_bytes(4, "little")), _port(r4.local_port),
                           socket.inet_ntoa(r4.remote_addr.to_bytes(4, "little")), _port(r4.remote_port), r4.pid))
    raw, count = _table(AF_INET6)
    for i in range(count):
        r6 = _Row6.from_buffer_copy(raw, offset + i * ctypes.sizeof(_Row6))
        rows.append(TcpRow(r6.state, socket.inet_ntop(socket.AF_INET6, bytes(r6.local_addr)), _port(r6.local_port),
                           socket.inet_ntop(socket.AF_INET6, bytes(r6.remote_addr)), _port(r6.remote_port), r6.pid))
    return rows
