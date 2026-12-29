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
- ``.interrupt()``  Ctrl+C 旁路（见下方「已知限制」）——杀掉 shell 底下正在跑的命令

════════════════════ 已知限制与根治方向：Windows 的 Ctrl+C ════════════════════

**现象**：Windows 上 Ctrl+C 只能取消**空闲提示符下已输入的那一行**，打不断**正在运行的命令**。
Mac/Linux 没有这个问题。手动按键（WS ``term_input``）和 agent 工具（``local_terminal_send``
``keys=["ctrl_c"]``）都受影响 —— 两条通路在 ``terminal.py::_write_bytes`` 收口，是同一段代码。

**根因**：POSIX 侧 ``os.write(master_fd, b"\\x03")`` 由内核 tty **行规程**在 ISIG 模式下解释成
INTR，给前台进程组发 SIGINT，语义由内核提供。Windows 这条匿名管道没有行规程：
``WriteFile(hin, b"\\x03")`` 只是往 conhost 的输入流里塞一个字节，conhost 会把它翻成一个
**Ctrl+C 按键事件**（所以空闲态的行取消是好的、PSReadLine 读得到），但**不产生
CTRL_C_EVENT 控制事件**，于是运行中的前台进程收不到任何信号。

**已实测排除**（Win11 25H2 build 26200，两台机器）：
- ``ENABLE_PROCESSED_INPUT``：命令执行期间本来就是开的（实测 mode=0x1f7），补设无效
- ``GenerateConsoleCtrlEvent``：AttachConsole 后对 group 0 调用返回成功但无效果；
  定向 shell pid 报 ``ERROR_INVALID_PARAMETER(87)``
- conhost signal 管道：协议里只有 resize（code 8）之类，没有 Ctrl+C 码
- 换 **OpenConsole.exe**（VS Code 随 node-pty 分发的那份）替代系统 conhost：行为完全一致，仍无效
- 换 **conpty.dll**（node-pty 的可再分发 ConPTY 实现）走标准 ``CreatePseudoConsole``：
  与系统 ``CreatePseudoConsole`` 在同一进程里 A/B，两者都是 hr=S_OK 但 shell 不可交互
- 换 ``cmd.exe`` 作前台 shell：同样打不断 → 不是 PowerShell 特有，是后端层面的限制

**未解之谜**：``CreatePseudoConsole``（系统的和 conpty.dll 的都试过）返回 S_OK、
``CreateProcessW`` 也成功，但子 shell 不接伪终端 —— 输出漏回父进程、伪终端管道只收到十几字节
的初始 VT。这正是本文件开头放弃 ``CreatePseudoConsole`` 的原因，两台机器上独立复现。
⚠️ 但那批探测都跑在 ``local_exec_command`` 的 shell 里，而它是 ``CREATE_NO_WINDOW``
（**无 console**）+ stdout 重定向到管道起的 —— console attach 语义恰恰对这个最敏感，
所以**这个"ConPTY 坏了"的结论并不可靠，很可能是测试环境的 confound**。
决定性实验（尚未做）：把同一个探针放进一个**有正常 console 的进程**里再跑一遍。

**根治方向**（有空再啃，按这个顺序）：
1. 先做上面那个决定性实验，排除 confound。VS Code 的终端在同样这两台机器上是好的，
   而它就是 ConPTY —— 所以「ConPTY 在这台机器上不可用」这个前提本身就很可疑，
   更可能是我们的调用姿势或测试环境有问题。
2. 若确认 ConPTY 可用 → 切回标准 ``CreatePseudoConsole``，Ctrl+C 白捡（那是唯一语义正确的解），
   本文件的 conhost --headless 路径可作为老系统的回退。
3. 若确认不可用 → 跟进微软 Windows Terminal 的 OpenConsole 分发方式，或去查 conhost 版本差异。

**当前的权宜之计**：``interrupt()`` —— 找到 shell 底下正在跑的命令并连同后代杀掉，
模拟出"打断"的观感。**这是在没有信号机制的地方模拟信号**，语义是降级的：
- 是 kill 不是 SIGINT：程序没有清理机会（``finally`` / ``KeyboardInterrupt`` 不执行、
  临时文件不删）
- 打不断 shell **进程内**执行的东西（``Start-Sleep``、``while($true){}`` 这类 PowerShell 内建），
  因为压根没有子进程可杀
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

_k32.PeekNamedPipe.argtypes = [
    wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p,
    ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p,
]
_k32.PeekNamedPipe.restype = wintypes.BOOL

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

# ---- 进程树快照（Ctrl+C 旁路要用：找出 shell 底下正在跑的那个命令）----
_TH32CS_SNAPPROCESS = 0x00000002
_INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
_PROCESS_TERMINATE = 0x0001
_MAX_PATH = 260


class _PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wintypes.DWORD),
        ("cntUsage", wintypes.DWORD),
        ("th32ProcessID", wintypes.DWORD),
        ("th32DefaultHeapID", ctypes.POINTER(ctypes.c_ulong)),
        ("th32ModuleID", wintypes.DWORD),
        ("cntThreads", wintypes.DWORD),
        ("th32ParentProcessID", wintypes.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wintypes.DWORD),
        ("szExeFile", wintypes.WCHAR * _MAX_PATH),
    ]


_k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
_k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE

_k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
_k32.Process32FirstW.restype = wintypes.BOOL

_k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_PROCESSENTRY32W)]
_k32.Process32NextW.restype = wintypes.BOOL

_k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_k32.OpenProcess.restype = wintypes.HANDLE


def create_process_job():
    """Create a private job that reaps its entire tree when closed."""
    job = _k32.CreateJobObjectW(None, None)
    if not job:
        raise _win_error("CreateJobObjectW")
    info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
    info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if not _k32.SetInformationJobObject(
            job, _JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
        error = _win_error("SetInformationJobObject")
        _k32.CloseHandle(job)
        raise error
    return job


def assign_process_job(job, process_handle):
    if not _k32.AssignProcessToJobObject(job, process_handle):
        raise _win_error("AssignProcessToJobObject")


def close_process_job(job):
    _k32.CloseHandle(job)


def _win_error(fn: str) -> OSError:
    err = ctypes.get_last_error()
    return OSError(f"{fn} failed (GetLastError={err}): {ctypes.FormatError(err)}")


def _snapshot_children() -> Dict[int, List[int]]:
    """全系统进程快照 → {父 pid: [子 pid, ...]}。取不到快照返回空表（调用方据此什么都不做）。"""
    children, _names = _snapshot_process_tree()
    return children


def _snapshot_process_tree() -> tuple[Dict[int, List[int]], Dict[int, str]]:
    """全系统进程快照 → ({父 pid: [子 pid, ...]}, {pid: exe_name_lower})。"""
    snap = _k32.CreateToolhelp32Snapshot(_TH32CS_SNAPPROCESS, 0)
    if not snap or snap == _INVALID_HANDLE_VALUE:
        return {}, {}
    try:
        entry = _PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(_PROCESSENTRY32W)
        children: Dict[int, List[int]] = {}
        names: Dict[int, str] = {}
        ok = _k32.Process32FirstW(snap, ctypes.byref(entry))
        while ok:
            pid = int(entry.th32ProcessID)
            children.setdefault(int(entry.th32ParentProcessID), []).append(pid)
            names[pid] = str(entry.szExeFile or "").strip().lower()
            ok = _k32.Process32NextW(snap, ctypes.byref(entry))
        return children, names
    finally:
        _k32.CloseHandle(snap)


def _descendants(root: int, children: Dict[int, List[int]]) -> List[int]:
    """root 的全部后代 pid（不含 root 自身），广度优先。带 seen 防环（pid 复用可能造出环）。"""
    out: List[int] = []
    seen = {root}
    queue = list(children.get(root, ()))
    while queue:
        pid = queue.pop(0)
        if pid in seen:
            continue
        seen.add(pid)
        out.append(pid)
        queue.extend(children.get(pid, ()))
    return out


def _terminate(pid: int) -> bool:
    h = _k32.OpenProcess(_PROCESS_TERMINATE, False, pid)
    if not h:
        return False
    try:
        return bool(_k32.TerminateProcess(h, 1))
    finally:
        _k32.CloseHandle(h)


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
        self._shell_pid: Optional[int] = None
        self._exit_code: Optional[int] = None
        self._closed = False
        self._lock = threading.Lock()

    def shell_pid(self) -> Optional[int]:
        """Return the direct child shell PID launched by headless conhost, if alive."""
        children, names = _snapshot_process_tree()
        if not children:
            return None
        direct = children.get(int(self.pid), ())
        if not direct:
            return None
        if self._shell_pid and self._shell_pid in direct:
            return self._shell_pid
        known_shells = ("pwsh.exe", "powershell.exe", "cmd.exe", "bash.exe", "zsh.exe")
        for pid in direct:
            if names.get(pid, "") in known_shells:
                self._shell_pid = int(pid)
                return self._shell_pid
        self._shell_pid = int(direct[0])
        return self._shell_pid

    # ---- 工厂 ----

    @classmethod
    def spawn(
        cls,
        argv: List[str],
        cwd: str,
        env: Dict[str, str],
        cols: int,
        rows: int,
        *,
        require_job: bool = False,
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
        if require_job and not hjob:
            _cleanup_and_raise(_win_error("CreateJobObjectW"))
        if hjob:
            info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            configured = _k32.SetInformationJobObject(
                hjob, _JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)
            )
            if require_job and not configured:
                err = _win_error("SetInformationJobObject")
                _k32.CloseHandle(hjob)
                _cleanup_and_raise(err)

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
            assigned = _k32.AssignProcessToJobObject(hjob, pi.hProcess)
            if require_job and not assigned:
                err = _win_error("AssignProcessToJobObject")
                _k32.TerminateProcess(pi.hProcess, 1)
                for handle in (hjob, pi.hProcess, pi.hThread):
                    _k32.CloseHandle(handle)
                _cleanup_and_raise(err)
        resumed = _k32.ResumeThread(pi.hThread)
        if require_job and ctypes.c_uint32(resumed).value == 0xFFFFFFFF:
            err = _win_error("ResumeThread")
            _k32.TerminateJobObject(hjob, 1)
            for handle in (hjob, pi.hProcess, pi.hThread):
                _k32.CloseHandle(handle)
            _cleanup_and_raise(err)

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

    def read_available(self, size: int) -> bytes:
        """Read without waiting for output. Use with a single reader."""
        available = wintypes.DWORD()
        if not _k32.PeekNamedPipe(self._hout, None, 0, None, ctypes.byref(available), None):
            if ctypes.get_last_error() in (_ERROR_BROKEN_PIPE, _ERROR_HANDLE_EOF, _ERROR_INVALID_HANDLE):
                raise EOFError
            raise _win_error("PeekNamedPipe")
        return self.read(min(size, available.value)) if available.value else b""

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

    def interrupt(self) -> int:
        """Ctrl+C 旁路：杀掉 shell 底下正在跑的那条命令（连同它的后代）。返回杀掉的进程数。

        **这是权宜之计，不是 Ctrl+C 的正确语义**，原因见本文件头部「已知限制与根治方向」。
        写 0x03 到 conhost 只会变成一个按键事件、不产生 CTRL_C_EVENT，所以运行中的前台命令
        打不断；这里靠"找出那条命令并杀掉"模拟出打断的观感。

        进程树是 conhost（self.pid）→ shell → 当前命令。所以要杀的是 **shell 的子进程**：
          · 不碰 conhost：杀了它整个伪终端就没了
          · 不碰 shell 本身：杀了它这个终端会话就没了（用户只是想打断一条命令）
          · 连后代一起杀：npm → node → esbuild 这种，只杀直接子进程会留下孤儿继续跑
        杀的顺序是**先后代后父**，避免父进程先死、后代被系统重新挂到别处而漏杀。

        空闲提示符下 shell 没有子进程 → 这里什么都不做、返回 0，调用方照常把 0x03 写进去，
        于是"取消当前输入行"的既有正确行为不受影响。
        """
        children = _snapshot_children()
        if not children:
            return 0
        killed = 0
        # conhost 通常只有一个子 shell；真有多个就都处理（不额外猜哪个是"当前"的）
        for shell_pid in children.get(int(self.pid), ()):
            targets = _descendants(shell_pid, children)
            for pid in reversed(targets):  # 后代在前、父在后
                if _terminate(pid):
                    killed += 1
        return killed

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
