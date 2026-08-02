"""Windows 交互式伪终端后端（纯 ctypes，零外部依赖）。

**为什么不用 CreatePseudoConsole：**
最初这里直接调 Win10 1809+ 的 ConPTY API（``CreatePseudoConsole`` + ``STARTUPINFOEX``
的 ``PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE``），但在部分 Windows 环境（实测 Win11 25H2
build 26200）这条路**静默失效**：``CreatePseudoConsole`` 返回 S_OK、内部 conhost 也起来了
（``ResizePseudoConsole`` 有效、初始 VT 字节能读回），但用伪终端属性创建的子进程**从不 attach**
到那个 conhost——它悄悄回退到父进程的标准句柄，于是 shell 输出永远进不了伪终端管道。
（这正是 pywinpty/winpty-rs 在这台机器上 panic ``ERROR_NOT_SUPPORTED (0x800700BB)`` 的同一个坑，
多半是 EDR/安全软件干扰了 attach。属性表、结构体布局、按值传 HPCON 都逐一验证过与 MS EchoCon
样例字节对齐，代码没问题，是这条 OS 路径坏了。）

**改用 conhost --headless：**
让 conhost **自己**去拉起子 shell，绕开那个坏掉的 attach：

    conhost.exe --headless --signal 0x<HANDLE> --width W --height H -- <argv...>

把三对匿名管道经 ``STARTF_USESTDHANDLES`` + ``bInheritHandles=True`` 交给 conhost 作它的
stdin/stdout/signal：
- stdin  ：我们 WriteFile 送用户输入 → conhost → shell
- stdout ：conhost 渲染成 VT 写回 → 我们 ReadFile 收（含 shell 的 stdout+stderr）
- signal ：改窗口大小走这条管道（写 ``<H H H>`` = code=8, cols, rows），不再有 ResizePseudoConsole

这是 pywinpty 之前底层、以及很多生产级 pty 库都在用的老机制，Win10 1809+（有 ConPTY 的同款
conhost）通用。

对外接口（供 terminal.py 用，语义对齐原样，收发都是字节）：
- ``spawn(argv, cwd, env, cols, rows) -> ConPTY``
- ``.read(n) -> bytes``   阻塞直到有输出；shell 退出 → conhost 关 stdout → 抛 ``EOFError``
- ``.write(data: bytes)`` 写入子进程 stdin
- ``.resize(cols, rows)`` 经 signal 管道改窗口大小
- ``.exitstatus`` -> Optional[int]  取 conhost 退出码（**注意：headless conhost 恒退 0，
  拿不到 shell 真实退出码**——它是 shell 的祖父进程；对终端而言退出码只是提示，真信息在 scrollback）
- ``.close(force=False)``  幂等；force=True 用 Job 对象级联杀掉 conhost + shell
- ``.pid``  conhost 的 pid（不是 shell 的）
"""

from __future__ import annotations

import ctypes
import struct
import subprocess
import threading
from ctypes import wintypes
from typing import Dict, List, Optional

# ---- kernel32 原型声明 ------------------------------------------------------

_k32 = ctypes.WinDLL("kernel32", use_last_error=True)

# 常量
_STILL_ACTIVE = 259
_STARTF_USESTDHANDLES = 0x00000100
_CREATE_NO_WINDOW = 0x08000000
_CREATE_SUSPENDED = 0x00000004
_CREATE_UNICODE_ENVIRONMENT = 0x00000400
_HANDLE_FLAG_INHERIT = 0x00000001
_ERROR_BROKEN_PIPE = 109
_ERROR_HANDLE_EOF = 38
_ERROR_INVALID_HANDLE = 6

# Job 对象：KILL_ON_JOB_CLOSE 让关句柄即级联杀掉 job 内全部进程（conhost + 其拉起的 shell）
_JobObjectExtendedLimitInformation = 9
_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000

# conhost 的 signal 协议：改窗口大小
_PTY_SIGNAL_RESIZE_WINDOW = 8


class _SECURITY_ATTRIBUTES(ctypes.Structure):
    _fields_ = [
        ("nLength", wintypes.DWORD),
        ("lpSecurityDescriptor", ctypes.c_void_p),
        ("bInheritHandle", wintypes.BOOL),
    ]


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


class _PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount",
    )]


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_longlong),
        ("PerJobUserTimeLimit", ctypes.c_longlong),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


_k32.CreatePipe.argtypes = [
    ctypes.POINTER(wintypes.HANDLE),
    ctypes.POINTER(wintypes.HANDLE),
    ctypes.POINTER(_SECURITY_ATTRIBUTES),
    wintypes.DWORD,
]
_k32.CreatePipe.restype = wintypes.BOOL

_k32.SetHandleInformation.argtypes = [wintypes.HANDLE, wintypes.DWORD, wintypes.DWORD]
_k32.SetHandleInformation.restype = wintypes.BOOL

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

_k32.CreateProcessW.argtypes = [
    wintypes.LPCWSTR,
    wintypes.LPWSTR,
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.BOOL,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.LPCWSTR,
    ctypes.POINTER(_STARTUPINFOW),
    ctypes.POINTER(_PROCESS_INFORMATION),
]
_k32.CreateProcessW.restype = wintypes.BOOL

_k32.ResumeThread.argtypes = [wintypes.HANDLE]
_k32.ResumeThread.restype = wintypes.DWORD

_k32.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
_k32.TerminateProcess.restype = wintypes.BOOL

_k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
_k32.GetExitCodeProcess.restype = wintypes.BOOL

_k32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
_k32.WaitForSingleObject.restype = wintypes.DWORD

_k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
_k32.CreateJobObjectW.restype = wintypes.HANDLE

_k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
_k32.SetInformationJobObject.restype = wintypes.BOOL

_k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
_k32.AssignProcessToJobObject.restype = wintypes.BOOL

_k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
_k32.TerminateJobObject.restype = wintypes.BOOL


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


def _conhost_path() -> str:
    import os

    system_root = os.environ.get("SystemRoot") or r"C:\Windows"
    return os.path.join(system_root, "System32", "conhost.exe")


class ConPTY:
    """一个 headless conhost + 子 shell + 输入/输出/signal 管道。线程安全的 close/resize。"""

    def __init__(
        self,
        hin: int,
        hout: int,
        hsig: int,
        hproc: int,
        hthread: int,
        hjob: int,
        pid: int,
    ) -> None:
        self._hin = hin  # 写端：我们 WriteFile 送 stdin
        self._hout = hout  # 读端：我们 ReadFile 收 stdout/stderr（VT）
        self._hsig = hsig  # 写端：改窗口大小的 signal 管道
        self._hproc = hproc  # conhost 进程句柄（不是 shell）
        self._hthread = hthread
        self._hjob = hjob  # Job 对象：close 时级联杀 conhost + shell
        self.pid = pid  # conhost pid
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
        cols = max(1, int(cols))
        rows = max(1, int(rows))

        # 三对匿名管道，句柄默认可继承（conhost 要继承子进程侧那三个）。
        sa = _SECURITY_ATTRIBUTES()
        sa.nLength = ctypes.sizeof(_SECURITY_ATTRIBUTES)
        sa.lpSecurityDescriptor = None
        sa.bInheritHandle = True

        in_read = wintypes.HANDLE()
        in_write = wintypes.HANDLE()
        out_read = wintypes.HANDLE()
        out_write = wintypes.HANDLE()
        sig_read = wintypes.HANDLE()
        sig_write = wintypes.HANDLE()

        created: List[wintypes.HANDLE] = []

        def _cleanup_and_raise(exc: BaseException) -> None:
            for h in created:
                if h and h.value:
                    _k32.CloseHandle(h)
            raise exc

        if not _k32.CreatePipe(ctypes.byref(in_read), ctypes.byref(in_write), ctypes.byref(sa), 0):
            raise _win_error("CreatePipe(in)")
        created += [in_read, in_write]
        if not _k32.CreatePipe(ctypes.byref(out_read), ctypes.byref(out_write), ctypes.byref(sa), 0):
            _cleanup_and_raise(_win_error("CreatePipe(out)"))
        created += [out_read, out_write]
        if not _k32.CreatePipe(ctypes.byref(sig_read), ctypes.byref(sig_write), ctypes.byref(sa), 0):
            _cleanup_and_raise(_win_error("CreatePipe(signal)"))
        created += [sig_read, sig_write]

        # 我们自己留着的三个句柄（in_write / out_read / sig_write）设成不可继承，
        # 免得泄漏进 conhost（以及 conhost 再拉起的 shell），否则 shell 退出后写端还开着，
        # 读端拿不到 EOF。
        for h in (in_write, out_read, sig_write):
            _k32.SetHandleInformation(h, _HANDLE_FLAG_INHERIT, 0)

        si = _STARTUPINFOW()
        si.cb = ctypes.sizeof(_STARTUPINFOW)
        si.dwFlags = _STARTF_USESTDHANDLES
        si.hStdInput = in_read
        si.hStdOutput = out_write
        si.hStdError = out_write  # stderr 也并进伪终端输出（终端里 stdout/stderr 本就同屏）

        pi = _PROCESS_INFORMATION()

        # conhost --headless 自己拉起 shell；signal 句柄的**数值**经命令行传（继承后在
        # conhost 里同值有效）。-- 之后整串是要跑的命令。
        cmdline = (
            f'"{_conhost_path()}" --headless '
            f"--signal 0x{sig_read.value:X} "
            f"--width {cols} --height {rows} -- {subprocess.list2cmdline(argv)}"
        )
        cmd_buf = ctypes.create_unicode_buffer(cmdline)
        env_block = _make_env_block(env)

        # Job 对象（KILL_ON_JOB_CLOSE）：先挂起创建 conhost、进 job、再 resume，
        # 保证 conhost 拉起的 shell 也落在同一 job 里，close/kill 时能级联清干净。
        hjob = _k32.CreateJobObjectW(None, None)
        if hjob:
            info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            _k32.SetInformationJobObject(
                hjob, _JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)
            )

        ok = _k32.CreateProcessW(
            None,
            cmd_buf,
            None,
            None,
            True,  # bInheritHandles：conhost 要继承三个子进程侧管道句柄
            _CREATE_NO_WINDOW | _CREATE_SUSPENDED | _CREATE_UNICODE_ENVIRONMENT,
            ctypes.cast(env_block, ctypes.c_void_p),
            cwd or None,
            ctypes.byref(si),
            ctypes.byref(pi),
        )
        if not ok:
            err = _win_error("CreateProcessW(conhost --headless)")
            if hjob:
                _k32.CloseHandle(hjob)
            _cleanup_and_raise(err)

        if hjob:
            _k32.AssignProcessToJobObject(hjob, pi.hProcess)
        _k32.ResumeThread(pi.hThread)

        # 子进程侧的三个句柄（conhost 已继承）在父进程这边关掉。
        _k32.CloseHandle(in_read)
        _k32.CloseHandle(out_write)
        _k32.CloseHandle(sig_read)

        return cls(
            hin=in_write.value,
            hout=out_read.value,
            hsig=sig_write.value,
            hproc=pi.hProcess,
            hthread=pi.hThread,
            hjob=(hjob or None),
            pid=int(pi.dwProcessId),
        )

    # ---- I/O ----

    def read(self, size: int) -> bytes:
        """阻塞读一段输出。conhost 关 stdout（shell 退出 / close 拆管道）→ 抛 EOFError。"""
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
            if self._closed or not self._hsig:
                return
            # signal 协议：<H H H> = (PTY_SIGNAL_RESIZE_WINDOW, cols, rows)
            pkt = struct.pack("<HHH", _PTY_SIGNAL_RESIZE_WINDOW, max(1, int(cols)), max(1, int(rows)))
            nwritten = wintypes.DWORD(0)
            _k32.WriteFile(self._hsig, pkt, len(pkt), ctypes.byref(nwritten), None)

    # ---- 退出码 / 关闭 ----

    @property
    def exitstatus(self) -> Optional[int]:
        """conhost 的退出码。注意：headless conhost 恒退 0，拿不到 shell 真实退出码。"""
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
        """幂等关闭。force=True 用 Job 级联杀 conhost + shell；随后关管道与进程句柄。

        无论 force 与否，关掉 Job 句柄（KILL_ON_JOB_CLOSE）都会杀掉 job 内残余进程，
        这也是解阻塞读线程的关键：conhost 死 → stdout 写端关 → 阻塞中的 ReadFile 得到 EOF。
        """
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if force and self._hjob:
            _k32.TerminateJobObject(self._hjob, 1)
        # 关句柄前先固化退出码（GetExitCodeProcess 需要 hProcess 还开着）
        if self._exit_code is None and self._hproc:
            _k32.WaitForSingleObject(self._hproc, 2000)
            code = wintypes.DWORD(0)
            if _k32.GetExitCodeProcess(self._hproc, ctypes.byref(code)) and code.value != _STILL_ACTIVE:
                self._exit_code = int(code.value)
        # 关 Job 句柄：KILL_ON_JOB_CLOSE → 杀掉 conhost + shell（若已退出则 no-op），
        # 同时让阻塞在 ReadFile 的读线程拿到 EOF 退出。
        if self._hjob:
            _k32.CloseHandle(self._hjob)
            self._hjob = None
        for attr in ("_hin", "_hout", "_hsig"):
            h = getattr(self, attr)
            if h:
                _k32.CloseHandle(h)
                setattr(self, attr, None)
        for attr in ("_hproc", "_hthread"):
            h = getattr(self, attr)
            if h:
                _k32.CloseHandle(h)
                setattr(self, attr, None)
