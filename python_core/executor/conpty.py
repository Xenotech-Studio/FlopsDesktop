"""Windows ConPTY 后端（纯 ctypes，零外部依赖）。

替代 pywinpty：pywinpty 底层的 winpty-rs 在某些 Windows 环境下会 panic
（``pyo3_runtime.PanicException: Error { code: HRESULT(0x800700BB) }`` = ERROR_NOT_SUPPORTED），
而且这个 panic 会**整个打死执行端进程**（Rust panic 穿过 FFI 边界）。这里直接调 Win10 1809+
自带的 ConPTY API（``CreatePseudoConsole`` / ``ResizePseudoConsole`` / ``ClosePseudoConsole``），
用 ``CreateProcessW`` + ``STARTUPINFOEX`` 把伪终端句柄经属性表交给子进程，读写走匿名管道。

对外接口（供 terminal.py 用，语义对齐原 pywinpty PtyProcess 的那几个方法，但**收发都是字节**）：
- ``spawn(argv, cwd, env, cols, rows) -> ConPTY``
- ``.read(n) -> bytes``   阻塞直到有输出；伪终端关闭（shell 退出）抛 ``EOFError``
- ``.write(data: bytes)`` 写入子进程 stdin
- ``.resize(cols, rows)`` 改窗口大小
- ``.exitstatus`` -> Optional[int]  取子进程退出码（会缓存，close 后仍可读）
- ``.close(force=False)``  幂等；force=True 先 TerminateProcess 再拆伪终端
- ``.pid``

注意：``_winapi.CreatePseudoConsole`` 在现行 CPython（含 3.12）里**并不存在**（官方从未暴露），
所以这里恒走 ctypes——它对 3.8+ 通用、零依赖，也是唯一可靠路径。
"""

from __future__ import annotations

import ctypes
import subprocess
import threading
from ctypes import wintypes
from typing import Dict, List, Optional

# ---- kernel32 原型声明 ------------------------------------------------------

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)

# 常量
_S_OK = 0
_STILL_ACTIVE = 259
_INFINITE = 0xFFFFFFFF
_EXTENDED_STARTUPINFO_PRESENT = 0x00080000
_CREATE_UNICODE_ENVIRONMENT = 0x00000400
_PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016
_ERROR_INSUFFICIENT_BUFFER = 122
_ERROR_BROKEN_PIPE = 109
_ERROR_HANDLE_EOF = 38
_ERROR_INVALID_HANDLE = 6

# HPCON / HANDLE 都是 void*
_HPCON = wintypes.HANDLE


class _COORD(ctypes.Structure):
    _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]


class _STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.POINTER(ctypes.c_byte)),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class _STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [
        ("StartupInfo", _STARTUPINFOW),
        ("lpAttributeList", ctypes.c_void_p),
    ]


class _PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


_k32.CreatePseudoConsole.argtypes = [
    _COORD,
    wintypes.HANDLE,
    wintypes.HANDLE,
    wintypes.DWORD,
    ctypes.POINTER(_HPCON),
]
_k32.CreatePseudoConsole.restype = ctypes.c_long  # HRESULT

_k32.ResizePseudoConsole.argtypes = [_HPCON, _COORD]
_k32.ResizePseudoConsole.restype = ctypes.c_long

_k32.ClosePseudoConsole.argtypes = [_HPCON]
_k32.ClosePseudoConsole.restype = None

_k32.CreatePipe.argtypes = [
    ctypes.POINTER(wintypes.HANDLE),
    ctypes.POINTER(wintypes.HANDLE),
    ctypes.c_void_p,
    wintypes.DWORD,
]
_k32.CreatePipe.restype = wintypes.BOOL

_k32.ReadFile.argtypes = [
    wintypes.HANDLE,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
    ctypes.c_void_p,
]
_k32.ReadFile.restype = wintypes.BOOL

_k32.WriteFile.argtypes = [
    wintypes.HANDLE,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
    ctypes.c_void_p,
]
_k32.WriteFile.restype = wintypes.BOOL

_k32.CloseHandle.argtypes = [wintypes.HANDLE]
_k32.CloseHandle.restype = wintypes.BOOL

_k32.InitializeProcThreadAttributeList.argtypes = [
    ctypes.c_void_p,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.POINTER(ctypes.c_size_t),
]
_k32.InitializeProcThreadAttributeList.restype = wintypes.BOOL

_k32.UpdateProcThreadAttribute.argtypes = [
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.c_size_t,  # DWORD_PTR Attribute
    ctypes.c_void_p,  # PVOID lpValue
    ctypes.c_size_t,  # SIZE_T cbSize
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_size_t),
]
_k32.UpdateProcThreadAttribute.restype = wintypes.BOOL

_k32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
_k32.DeleteProcThreadAttributeList.restype = None

_k32.CreateProcessW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.LPWSTR,
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.BOOL,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.LPCWSTR,
    ctypes.POINTER(_STARTUPINFOEXW),
    ctypes.POINTER(_PROCESS_INFORMATION),
]
_k32.CreateProcessW.restype = wintypes.BOOL

_k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
_k32.TerminateProcess.restype = wintypes.BOOL

_k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
_k32.GetExitCodeProcess.restype = wintypes.BOOL

_k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
_k32.WaitForSingleObject.restype = wintypes.DWORD


def _win_error(fn: str) -> OSError:
    err = ctypes.get_last_error()
    return OSError(f"{fn} failed (GetLastError={err}): {ctypes.FormatError(err)}")


def _make_env_block(env: Dict[str, str]) -> ctypes.Array:
    """把 env dict 编成 CreateProcessW 要的 UTF-16 环境块：KEY=VAL\\0KEY=VAL\\0\\0。"""
    parts = []
    for k, v in env.items():
        if k:  # 跳过空 key，别产出畸形项
            parts.append(f"{k}={v}")
    block = "\0".join(parts) + "\0\0"
    return ctypes.create_unicode_buffer(block)


class ConPTY:
    """一个 ConPTY + 子进程 + 输入/输出管道。线程安全的 close/resize（reader、writer、killer 并发）。"""

    def __init__(
        self,
        hpc: int,
        hin: int,
        hout: int,
        hproc: int,
        hthread: int,
        pid: int,
    ) -> None:
        self._hpc = hpc  # HPCON
        self._hin = hin  # 写端：我们 WriteFile 送 stdin
        self._hout = hout  # 读端：我们 ReadFile 收 stdout/stderr
        self._hproc = hproc
        self._hthread = hthread
        self.pid = pid
        self._exit_code: Optional[int] = None
        self._closed = False
        self._lock = threading.Lock()

    # ---- 工厂 ----

    @classmethod
    def spawn(
        cls,
        argv: List[str],
        cwd: str,
        env: Dict[str, str],
        cols: int,
        rows: int,
    ) -> "ConPTY":
        # 两对匿名管道：input 给子进程读、output 给子进程写。CreatePseudoConsole 拿走
        # (pty_in_read, pty_out_write)；我们留 (in_write, out_read)。
        in_read = wintypes.HANDLE()
        in_write = wintypes.HANDLE()
        out_read = wintypes.HANDLE()
        out_write = wintypes.HANDLE()
        if not _k32.CreatePipe(ctypes.byref(in_read), ctypes.byref(in_write), None, 0):
            raise _win_error("CreatePipe(in)")
        if not _k32.CreatePipe(ctypes.byref(out_read), ctypes.byref(out_write), None, 0):
            _k32.CloseHandle(in_read)
            _k32.CloseHandle(in_write)
            raise _win_error("CreatePipe(out)")

        hpc = _HPCON()
        size = _COORD(max(1, int(cols)), max(1, int(rows)))

        # 把父进程的 stdout/stderr 临时指向 NUL，防止内部 conhost 继承到 Electron 的管道句柄
        # 从而导致 shell 输出泄露到父进程 stdout 而非伪终端管道。
        # 这是 ConPTY 在无控制台 / 管道 stdio 进程中的已知兼容性问题。
        nul_handle = _k32.CreateFileW(
            "NUL",
            0x40000000,  # GENERIC_WRITE
            0x00000001 | 0x00000002,  # FILE_SHARE_READ | FILE_SHARE_WRITE
            None,
            3,  # OPEN_EXISTING
            0,
            None,
        )
        saved_stdout = _k32.GetStdHandle(-11)  # STD_OUTPUT_HANDLE
        saved_stderr = _k32.GetStdHandle(-12)  # STD_ERROR_HANDLE
        _k32.SetStdHandle(-11, nul_handle)
        _k32.SetStdHandle(-12, nul_handle)

        try:
            hr = _k32.CreatePseudoConsole(size, in_read, out_write, 0, ctypes.byref(hpc))
        finally:
            _k32.SetStdHandle(-11, saved_stdout)
            _k32.SetStdHandle(-12, saved_stderr)
            _k32.CloseHandle(nul_handle)

        # ConPTY 已 dup 了 pty 侧句柄，父进程留着的这两个原始句柄可以（也应该）关掉。
        _k32.CloseHandle(in_read)
        _k32.CloseHandle(out_write)
        if hr != _S_OK:
            _k32.CloseHandle(in_write)
            _k32.CloseHandle(out_read)
            raise OSError(f"CreatePseudoConsole failed: HRESULT 0x{hr & 0xFFFFFFFF:08X}")

        # 构建带 PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE 的属性表。
        attr_size = ctypes.c_size_t(0)
        _k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(attr_size))
        # 第一次必失败（ERROR_INSUFFICIENT_BUFFER），只为拿 size
        attr_buf = ctypes.create_string_buffer(attr_size.value)
        attr_list = ctypes.cast(attr_buf, ctypes.c_void_p)
        try:
            if not _k32.InitializeProcThreadAttributeList(attr_list, 1, 0, ctypes.byref(attr_size)):
                raise _win_error("InitializeProcThreadAttributeList")
            if not _k32.UpdateProcThreadAttribute(
                attr_list,
                0,
                _PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                hpc,  # HPCON 本身是指针，直接作 lpValue
                ctypes.sizeof(_HPCON),
                None,
                None,
            ):
                raise _win_error("UpdateProcThreadAttribute")

            si = _STARTUPINFOEXW()
            si.StartupInfo.cb = ctypes.sizeof(_STARTUPINFOEXW)
            si.lpAttributeList = attr_list

            pi = _PROCESS_INFORMATION()
            app = argv[0]
            cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
            env_block = _make_env_block(env)

            ok = _k32.CreateProcessW(
                app,
                cmdline,
                None,
                None,
                False,  # bInheritHandles：伪终端句柄经属性表传，不走句柄继承
                _EXTENDED_STARTUPINFO_PRESENT | _CREATE_UNICODE_ENVIRONMENT,
                ctypes.cast(env_block, ctypes.c_void_p),
                cwd or None,
                ctypes.byref(si),
                ctypes.byref(pi),
            )
            if not ok:
                err = _win_error("CreateProcessW")
                _k32.ClosePseudoConsole(hpc)
                _k32.CloseHandle(in_write)
                _k32.CloseHandle(out_read)
                raise err
        finally:
            _k32.DeleteProcThreadAttributeList(attr_list)

        return cls(
            hpc=hpc.value,
            hin=in_write.value,
            hout=out_read.value,
            hproc=pi.hProcess,
            hthread=pi.hThread,
            pid=int(pi.dwProcessId),
        )

    # ---- I/O ----

    def read(self, size: int) -> bytes:
        """阻塞读一段输出。伪终端关闭（shell 退出 / close 拆管道）→ 抛 EOFError。"""
        buf = ctypes.create_string_buffer(size)
        nread = wintypes.DWORD(0)
        ok = _k32.ReadFile(self._hout, buf, size, ctypes.byref(nread), None)
        if not ok:
            err = ctypes.get_last_error()
            if err in (_ERROR_BROKEN_PIPE, _ERROR_HANDLE_EOF, _ERROR_INVALID_HANDLE):
                raise EOFError
            raise _win_error("ReadFile")
        if nread.value == 0:
            raise EOFError
        return buf.raw[: nread.value]

    def write(self, data: bytes) -> None:
        if not data:
            return
        view = memoryview(data)
        while len(view):
            nwritten = wintypes.DWORD(0)
            chunk = bytes(view)
            ok = _k32.WriteFile(self._hin, chunk, len(chunk), ctypes.byref(nwritten), None)
            if not ok:
                err = ctypes.get_last_error()
                if err in (_ERROR_BROKEN_PIPE, _ERROR_INVALID_HANDLE):
                    return
                raise _win_error("WriteFile")
            view = view[nwritten.value:]

    def resize(self, cols: int, rows: int) -> None:
        with self._lock:
            if self._closed or not self._hpc:
                return
            _k32.ResizePseudoConsole(self._hpc, _COORD(max(1, int(cols)), max(1, int(rows))))

    # ---- 退出码 / 关闭 ----

    @property
    def exitstatus(self) -> Optional[int]:
        if self._exit_code is not None:
            return self._exit_code
        if not self._hproc:
            return None
        _k32.WaitForSingleObject(self._hproc, 2000)
        code = wintypes.DWORD(0)
        if _k32.GetExitCodeProcess(self._hproc, ctypes.byref(code)):
            if code.value != _STILL_ACTIVE:
                self._exit_code = int(code.value)
                return self._exit_code
        return None

    def close(self, force: bool = False) -> None:
        """幂等关闭。force=True 先杀进程；随后拆伪终端（解阻塞 reader）、关管道与进程句柄。"""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if force and self._hproc:
            _k32.TerminateProcess(self._hproc, 1)
        # 关伪终端 → 输出管道写端关闭 → 阻塞中的 ReadFile 返回 broken pipe → reader 退出
        if self._hpc:
            _k32.ClosePseudoConsole(self._hpc)
            self._hpc = None
        # 关句柄前先固化退出码（GetExitCodeProcess 需要 hProcess 还开着）
        if self._exit_code is None and self._hproc:
            _k32.WaitForSingleObject(self._hproc, 2000)
            code = wintypes.DWORD(0)
            if _k32.GetExitCodeProcess(self._hproc, ctypes.byref(code)) and code.value != _STILL_ACTIVE:
                self._exit_code = int(code.value)
        for attr in ("_hin", "_hout"):
            h = getattr(self, attr)
            if h:
                _k32.CloseHandle(h)
                setattr(self, attr, None)
        for attr in ("_hproc", "_hthread"):
            h = getattr(self, attr)
            if h:
                _k32.CloseHandle(h)
                setattr(self, attr, None)
