"""通过用户默认 shell（登录 + 交互语义）执行命令，尽量贴近系统终端环境。

- Unix/macOS: PTY + ``SHELL -il <script>``，子进程继承 ``env``（通常为 Core 的完整环境）。
- Windows: 优先 ``pwsh -Login -File``（加载登录配置），否则 ``powershell -File``；无 PTY，沿用既有无窗口启动参数。
- Windows + ``use_wsl``: 透明送进 WSL2（默认发行版）执行。写无 BOM/LF 的 ``.sh`` 临时文件 →
  ``wsl.exe --cd <cwd> -- bash -lc 'source <script>'``。命令体只存在于文件里、由 bash 从文件读取，
  全程不经 PowerShell / wsl 命令行重组，零转义面；管道解码锁死 UTF-8（WSL 输出恒 UTF-8，不随 locale=GBK 变化）。
"""

from __future__ import annotations

import os
import shlex
import shutil
import signal
import sys
import tempfile
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

import subprocess

from ..shared.noninteractive_exec_env import merge_noninteractive_exec_env
from ..shared.subprocess_stream import read_subprocess_stdout_stderr_realtime, windows_subprocess_kwargs
from ..shared.stream_debug_log import log_exec_run_start, log_exec_stream


def default_user_shell() -> str:
    if sys.platform == "win32":
        comspec = os.environ.get("COMSPEC") or ""
        if comspec and os.path.isfile(comspec):
            return comspec
        return r"C:\Windows\System32\cmd.exe"
    shell = (os.environ.get("SHELL") or "").strip()
    if shell and os.path.isfile(shell):
        return shell
    for candidate in ("/bin/zsh", "/bin/bash"):
        if os.path.isfile(candidate):
            return candidate
    return "/bin/sh"


def wsl_executable() -> str:
    """Windows 上 wsl.exe 的绝对路径；PATH 找不到则回退 System32 标准位置。"""
    return shutil.which("wsl.exe") or r"C:\Windows\System32\wsl.exe"


def _win_path_to_wsl(path: str) -> str:
    """``C:\\Users\\x\\Temp\\a.sh`` → ``/mnt/c/Users/x/Temp/a.sh``（仅盘符路径）。

    非盘符路径（UNC 等）原样返回；临时脚本恒落在盘符下的 %TEMP%，覆盖到位。
    """
    p = (path or "").replace("\\", "/")
    if len(p) >= 2 and p[1] == ":" and p[0].isalpha():
        return f"/mnt/{p[0].lower()}{p[2:]}"
    return p


def _merge_stdout_stderr_for_pty(text: str, stream_sender: Optional[Callable[[str], None]]) -> None:
    if stream_sender and text:
        log_exec_stream("stream_batch", text)
        try:
            stream_sender(text)
        except Exception:
            pass


def _read_pty_master(
    master_fd: int,
    *,
    stream_sender: Optional[Callable[[str], None]] = None,
    stop_event: Optional[threading.Event] = None,
    chunk_size: int = 4096,
    batch_interval_sec: float = 0.02,
    batch_max_chars: int = 2048,
    accumulate: bool = True,
) -> str:
    # accumulate=False：只把输出经 stream_sender 边读边外流（后台任务写日志文件），
    # 不在内存里攒 parts —— 长跑任务（数小时、上百 MB 输出）不再撑爆 core 进程内存。
    parts: List[str] = []
    pending: List[str] = []
    pending_lock = threading.Lock()
    last_flush = time.time()

    def flush() -> None:
        nonlocal last_flush
        with pending_lock:
            if not pending:
                return
            combined = "".join(pending)
            pending.clear()
            last_flush = time.time()
        _merge_stdout_stderr_for_pty(combined, stream_sender)

    try:
        while True:
            if stop_event and stop_event.is_set():
                break
            try:
                data = os.read(master_fd, chunk_size)
            except OSError:
                break
            if not data:
                break
            text = data.decode("utf-8", errors="replace")
            log_exec_stream("pty_os_read", text)
            if accumulate:
                parts.append(text)
            if stream_sender is not None:
                with pending_lock:
                    pending.append(text)
                    total = sum(len(s) for s in pending)
                    now = time.time()
                    should_flush = total >= batch_max_chars or (now - last_flush) >= batch_interval_sec
                if should_flush:
                    flush()
    finally:
        if stream_sender:
            flush()
    return "".join(parts)


class _PtyJob:
    """最小 Popen 形状：供超时/cancel 循环与 _active_processes 使用（仅 Unix PTY 路径）。"""

    def __init__(self, pid: int, master_fd: int) -> None:
        self.pid = pid
        self.stdout = None
        self.stderr = None
        self._master_fd = master_fd
        self.returncode: Optional[int] = None
        # poll()（cancel/stop 循环）与 wait()（后台 watcher）可能并发对同一 pid waitpid，
        # 一把锁 + 缓存 returncode 保证只有一方真正 reap，另一方读缓存。锁只在非阻塞 WNOHANG 下持有。
        self._reap_lock = threading.Lock()

    def _reap(self) -> Optional[int]:
        with self._reap_lock:
            if self.returncode is not None:
                return self.returncode
            try:
                pid, status = os.waitpid(self.pid, os.WNOHANG)
            except ChildProcessError:
                self.returncode = 0
                return self.returncode
            if pid == 0:
                return None
            if os.WIFEXITED(status):
                self.returncode = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                self.returncode = 128 + os.WTERMSIG(status)
            else:
                self.returncode = 1
            return self.returncode

    def poll(self) -> Optional[int]:  # noqa: D401
        return self._reap()

    def wait(self, timeout: Optional[float] = None) -> Optional[int]:
        """阻塞直到子进程退出并返回 exit code。用非阻塞 poll + sleep 轮询实现，
        避免在锁内做阻塞 waitpid 而卡住并发的 poll()（stop/cancel 路径需要它非阻塞）。"""
        deadline = None if timeout is None else (time.time() + timeout)
        while True:
            rc = self._reap()
            if rc is not None:
                return rc
            if deadline is not None and time.time() >= deadline:
                return None
            time.sleep(0.05)

    def terminate(self) -> None:
        try:
            os.kill(self.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass

    def close_master(self) -> None:
        try:
            os.close(self._master_fd)
        except OSError:
            pass


def run_via_user_shell(
    command: str,
    cwd: str,
    *,
    env: Optional[Dict[str, str]] = None,
    stream_sender: Optional[Callable[[str], None]] = None,
    stop_event: Optional[threading.Event] = None,
    pipe_encoding: Optional[str] = None,
    use_wsl: bool = False,
    retain_output: bool = True,
    background: bool = False,
    log_command: Optional[str] = None,
    windows_no_profile: bool = False,
) -> Tuple[Union[subprocess.Popen, _PtyJob], threading.Thread, Dict[str, str]]:
    """启动命令；返回 (proc_or_pty_job, reader_thread, result_holder)。

    Unix 下 PTY 合并流写入 result_holder[\"stdout\"]；Windows 下 stdout/stderr 分写。

    pipe_encoding：仅 Windows 管道解码用（见 subprocess_stream.read_subprocess_stdout_stderr_realtime）。
    中文 Windows 默认 locale 常为 GBK，若子进程输出 UTF-8（如 Cursor stream-json），应传 ``\"utf-8\"``。
    Unix PTY 读端在 _read_pty_master 中固定 UTF-8，此参数无效。

    use_wsl：仅 Windows 生效。True 时把命令透明送进 WSL2（默认发行版）执行（见 _start_wsl_shell），
    其管道解码恒为 UTF-8，pipe_encoding 在此路径忽略。

    background：后台任务（不 wait，adopt 进 bg_task_registry）。前后台共用本 launcher，仅此标志区分：
    Windows 原生 PowerShell / WSL 路径据此叠加 CREATE_NEW_PROCESS_GROUP（等价 Unix setsid，进程组独立）；
    Unix PTY 路径本就恒 setsid，此标志无额外作用。调用方后台侧应配 retain_output=False + 日志 sink。
    """
    result_holder: Dict[str, str] = {}
    child_env = merge_noninteractive_exec_env(dict(env) if env is not None else os.environ)
    # Some callers pass user prompts as CLI arguments.  They may provide a
    # redacted representation for the opt-in stream-debug log without changing
    # the command that reaches the user's login shell.
    log_exec_run_start(log_command if log_command is not None else command, cwd, "win32" if sys.platform == "win32" else "unix")

    if sys.platform == "win32":
        if use_wsl:
            proc, reader_thread = _start_wsl_shell(
                command, cwd, child_env, stream_sender, stop_event, result_holder,
                background=background, retain_output=retain_output,
            )
            return proc, reader_thread, result_holder
        proc, reader_thread = _start_windows_powershell(
            command, cwd, child_env, stream_sender, stop_event, result_holder, pipe_encoding,
            background=background, retain_output=retain_output, load_profile=not windows_no_profile,
        )
        return proc, reader_thread, result_holder

    proc, reader_thread = _start_unix_pty_shell(
        command, cwd, child_env, stream_sender, stop_event, result_holder, retain_output=retain_output
    )
    return proc, reader_thread, result_holder


def _windows_powershell_script(command: str, *, load_profile: bool = True, directory=None) -> Tuple[List[str], str]:
    """Shared script launcher for regular commands and duplex CLI catalogs."""
    fd, path = tempfile.mkstemp(suffix=".ps1", prefix="flops-exec-", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8-sig", newline="\n") as f:
            f.write(command + ("" if command.endswith("\n") else "\n"))
        pwsh = shutil.which("pwsh")
        if pwsh:
            return [pwsh, "-Login" if load_profile else "-NoProfile", "-NoLogo", "-ExecutionPolicy", "Bypass", "-File", path], path
        ps = shutil.which("powershell") or r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        return [ps, *([] if load_profile else ["-NoProfile"]), "-NoLogo", "-ExecutionPolicy", "Bypass", "-File", path], path
    except Exception:
        os.unlink(path)
        raise


def popen_windows_cli_pipes(argv: List[str], cwd: str, env: Dict[str, str], *, launch_policy=None,
                           stderr=subprocess.DEVNULL, windows_no_profile: bool = False) -> Tuple[subprocess.Popen, str]:
    """Native .cmd/.bat wrappers with inherited duplex stdin, no PS pipeline.

    The caller owns the process and must remove the returned temporary script.
    The catalog's fixed CLI flags and config file paths use the same PowerShell
    invocation as agent start; JSON protocol data travels over stdin unchanged.
    """
    command = "& " + " ".join("'" + arg.replace("'", "''") + "'" for arg in argv)
    if launch_policy is not None:
        command = launch_policy.command(command)
    options = {"load_profile": False} if launch_policy is not None or windows_no_profile else {}
    shell_argv, path = _windows_powershell_script(command + "\nexit $LASTEXITCODE\n", **options)
    try:
        return subprocess.Popen(shell_argv, cwd=cwd, env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=stderr,
                                **windows_subprocess_kwargs()), path
    except Exception:
        os.unlink(path)
        raise


def _start_windows_powershell(
    command: str,
    cwd: str,
    env: Dict[str, str],
    stream_sender: Optional[Callable[[str], None]],
    stop_event: Optional[threading.Event],
    result_holder: Dict[str, str],
    pipe_encoding: Optional[str] = None,
    background: bool = False,
    retain_output: bool = True,
    load_profile: bool = True,
) -> Tuple[subprocess.Popen, threading.Thread]:
    argv, path = _windows_powershell_script(command, load_profile=load_profile)
    try:
        # background=True（后台任务）：在 CREATE_NO_WINDOW 之上叠加 CREATE_NEW_PROCESS_GROUP。这是 Unix
        # 后台 setsid() 的 Windows 等价——让子进程自成进程组，Ctrl+C / 控制台关闭事件不再串到 core，
        # core 不随承载窗口关闭被带走，且保留隐藏 console。前后台共用启动器。
        # 常规命令加载 profile，Windows 受管会员桥显式关闭 profile。
        win_kwargs = dict(windows_subprocess_kwargs())
        if background:
            cnpg = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            win_kwargs["creationflags"] = int(win_kwargs.get("creationflags", 0)) | cnpg

        # 管道 + text=True 时 Python 侧 TextIOWrapper 往往整块缓冲，表现为「进程结束才看到输出」；
        # 与 Unix PTY（子进程以为 TTY、curl/tqdm 会频繁 flush）行为对齐：二进制管道 + bufsize=0，由 reader 按块解码。
        proc = subprocess.Popen(  # noqa: S603
            argv,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=False,
            bufsize=0,
            env=env,
            **win_kwargs,
        )

        script_path_holder = {"path": path}

        def _run_reader() -> None:
            try:
                # 与 Unix PTY 一致：stdout/stderr 合并进一路流式展示。curl 等进度在 stderr，加 [stderr] 会像「乱入」。
                # 后台任务：retain_output=False（不在内存攒输出，只经 stream_sender 写日志文件）+
                # join_timeout=None（读到子进程真正退出，不在 300s 处截断长跑任务尾部）。
                out, err = read_subprocess_stdout_stderr_realtime(
                    proc,
                    stream_sender=stream_sender,
                    stop_event=stop_event,
                    text=False,
                    stderr_prefix="",
                    pipe_encoding=pipe_encoding,
                    retain_output=retain_output,
                    join_timeout=(None if background else 300.0),
                )
                result_holder["stdout"] = out or ""
                result_holder["stderr"] = err or ""
            finally:
                p = script_path_holder.get("path")
                if p:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
                    script_path_holder["path"] = ""

        return proc, threading.Thread(target=_run_reader, daemon=True)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


def _start_wsl_shell(
    command: str,
    cwd: str,
    env: Dict[str, str],
    stream_sender: Optional[Callable[[str], None]],
    stop_event: Optional[threading.Event],
    result_holder: Dict[str, str],
    distro: Optional[str] = None,
    background: bool = False,
    retain_output: bool = True,
) -> Tuple[subprocess.Popen, threading.Thread]:
    """Windows 上把命令透明送进 WSL2 执行（Plan C）。与 Unix 的 ``$SHELL -il`` + ``pty.openpty()`` 对齐。

    写无 BOM / LF 的 ``.sh`` 临时文件（命令体只存在于文件里，转义面 = 0），外层：

        wsl.exe --cd <cwd> -- bash -c '<bootstrap>'

    其中 <bootstrap> 把用户命令交给 **交互登录 shell ``bash -lic``**（而非旧的非交互 ``bash -lc``）：
    - ``-i`` 交互：``~/.bashrc`` 会**完整执行**，拿到 conda / nvm / 用户自定义 alias·function·export——
      非交互 ``bash -lc`` 会被 stock Ubuntu ``~/.bashrc`` 顶部 ``case $- in *i*) ;; *) return`` 早退挡掉，
      conda init 之类挂在 bashrc 尾部的 hook 全吃不到（历史上 ``use_wsl`` 下 conda 找不到、exit 127 的根因）。
    - ``-i`` 无 tty 会吐 job-control 噪音，故在 Linux 侧 pty 里跑：用 util-linux 的 ``script``（几乎必装）。
      其 ``-e``（把子命令退出码作为自身退出码）需 util-linux ≥ 2.35——**运行时内联探测** ``script -qec true``，
      不支持 / 无 ``script`` 时降级为**裸 ``bash -lic``**（功能一致，仅剩 job-control 噪音，退出码照常由 bash 透传）。
    - ``--cd`` 接受 Windows 路径并自动转 ``/mnt/...``；管道解码锁死 UTF-8（WSL stdout 恒 UTF-8，不随 GBK 变化）。
    - 无窗口二进制管道 + bufsize=0 流式读（reader 读 PIPE）；executor 全程持有本 proc（不 DETACHED）。

    background：后台任务。叠加 ``CREATE_NEW_PROCESS_GROUP``（Ctrl+C / 控制台关闭不串到 core，等价 Unix setsid），
    reader 走 ``retain_output=False`` + ``join_timeout=None``（不攒内存、读到 wsl.exe 真正退出）。前后台只此区别。
    """
    wsl = wsl_executable()
    fd, path = tempfile.mkstemp(suffix=".sh", prefix="flops-exec-")
    try:
        os.close(fd)
        # 无 BOM（utf-8 而非 utf-8-sig）、LF：BOM 会污染首行，CRLF 在 bash 里残留 \r
        with open(path, "w", encoding="utf-8", newline="\n") as f:
            f.write("set +e\n")
            f.write(command)
            if not command.endswith("\n"):
                f.write("\n")

        script_wsl = _win_path_to_wsl(path)
        # 交互登录 shell 跑用户脚本；有 script 且支持 -e 就套一层 Linux 侧 pty（消 job-control 噪音、
        # 透传子命令退出码），否则裸 bash -lic 兜底。每层用 shlex.quote 逐级转义，杜绝嵌套引号手搓出错。
        inner = f"bash -lic {shlex.quote(f'source {shlex.quote(script_wsl)}')}"
        boot = (
            f"if script -qec true /dev/null >/dev/null 2>&1; then "
            f"exec script -qec {shlex.quote(inner)} /dev/null; "
            f"else exec {inner}; fi"
        )
        argv = [wsl]
        if distro:
            argv += ["-d", distro]
        argv += ["--cd", cwd, "--", "bash", "-c", boot]

        # 后台叠加 CREATE_NEW_PROCESS_GROUP（等价 Unix setsid；CREATE_NO_WINDOW 已由 windows_subprocess_kwargs
        # 提供，隐藏 console 且不共享 core 的 console → 不需 DETACHED_PROCESS）。
        win_kwargs = dict(windows_subprocess_kwargs())
        if background:
            cnpg = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            win_kwargs["creationflags"] = int(win_kwargs.get("creationflags", 0)) | cnpg

        proc = subprocess.Popen(  # noqa: S603  argv 直拉 wsl.exe，绝不经 PowerShell
            argv,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=False,
            bufsize=0,
            env=env,
            **win_kwargs,
        )

        script_path_holder = {"path": path}

        def _run_reader() -> None:
            try:
                out, err = read_subprocess_stdout_stderr_realtime(
                    proc,
                    stream_sender=stream_sender,
                    stop_event=stop_event,
                    text=False,
                    stderr_prefix="",
                    pipe_encoding="utf-8",  # WSL 输出恒 UTF-8
                    retain_output=retain_output,
                    join_timeout=(None if background else 300.0),
                )
                result_holder["stdout"] = out or ""
                result_holder["stderr"] = err or ""
            finally:
                p = script_path_holder.get("path")
                if p:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
                    script_path_holder["path"] = ""

        return proc, threading.Thread(target=_run_reader, daemon=True)
    except Exception:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


def _start_unix_pty_shell(
    command: str,
    cwd: str,
    env: Dict[str, str],
    stream_sender: Optional[Callable[[str], None]],
    stop_event: Optional[threading.Event],
    result_holder: Dict[str, str],
    retain_output: bool = True,
) -> Tuple[_PtyJob, threading.Thread]:
    import pty  # Unix only

    shell = default_user_shell()
    resolved = shutil.which(shell) if not os.path.isfile(shell) else shell
    if not resolved or not os.path.isfile(resolved):
        resolved = shutil.which("zsh") or shutil.which("bash") or "/bin/sh"

    script_fd, script_path = tempfile.mkstemp(suffix=".sh", prefix="flops-exec-")
    try:
        os.close(script_fd)
        with open(script_path, "w", encoding="utf-8", newline="\n") as f:
            f.write("#!/bin/sh\nset +e\n")
            f.write(command)
            if not command.endswith("\n"):
                f.write("\n")
        os.chmod(script_path, 0o700)

        master_fd, slave_fd = pty.openpty()
        pid = os.fork()
        if pid == 0:
            try:
                os.close(master_fd)
                os.setsid()
                os.dup2(slave_fd, 0)
                os.dup2(slave_fd, 1)
                os.dup2(slave_fd, 2)
                if slave_fd > 2:
                    os.close(slave_fd)
                os.chdir(cwd)
                signal.signal(signal.SIGPIPE, signal.SIG_DFL)
                argv0 = os.path.basename(resolved)
                os.execve(resolved, [argv0, "-il", script_path], env)
            except Exception:
                sys.exit(127)
            sys.exit(127)

        os.close(slave_fd)
        job = _PtyJob(pid, master_fd)

        script_holder = {"path": script_path}

        def _run_reader() -> None:
            try:
                combined = _read_pty_master(
                    master_fd, stream_sender=stream_sender, stop_event=stop_event, accumulate=retain_output
                )
                result_holder["stdout"] = combined
                result_holder["stderr"] = ""
            finally:
                job.close_master()
                p = script_holder.get("path")
                if p:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
                    script_holder["path"] = ""

        return job, threading.Thread(target=_run_reader, daemon=True)
    except Exception:
        try:
            os.unlink(script_path)
        except OSError:
            pass
        raise
