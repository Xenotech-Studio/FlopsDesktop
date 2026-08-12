"""可复用的子进程 stdout/stderr 实时读取与流式发送。

按块读取（非仅按行），从而支持 tqdm、\\r 刷新等「同一行覆盖」式输出。
供 exec_workspace_command 与 run_cursor_agent 共用。
"""

from __future__ import annotations

import codecs
import locale
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

import subprocess

from .stream_debug_log import log_exec_stream


def preferred_pipe_decode_encoding() -> str:
    """Windows 管道上子进程输出编码：与 text=True 时 Popen 默认策略对齐，避免乱码。"""
    try:
        enc = (locale.getpreferredencoding(False) or "").strip()
        if enc:
            return enc
    except Exception:
        pass
    return "utf-8"


def windows_subprocess_kwargs() -> Dict[str, Any]:
    """Windows: CREATE_NO_WINDOW + hidden startupinfo so Core 子进程不弹出 cmd 黑框。"""
    if sys.platform != "win32":
        return {}
    out: Dict[str, Any] = {}
    cnw = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if cnw:
        out["creationflags"] = cnw
    if hasattr(subprocess, "STARTUPINFO"):
        try:
            si = subprocess.STARTUPINFO()
            si.dwFlags |= getattr(subprocess, "STARTF_USESHOWWINDOW", 0)
            si.wShowWindow = 0  # SW_HIDE
            out["startupinfo"] = si
        except (AttributeError, TypeError):
            pass
    return out


def read_subprocess_stdout_stderr_realtime(
    proc: subprocess.Popen,
    *,
    stream_sender: Optional[Callable[[str], None]] = None,
    stop_event: Optional[threading.Event] = None,
    stderr_prefix: str = "[stderr] ",
    stream_stdout_only: bool = False,
    text: bool = True,
    pipe_encoding: Optional[str] = None,
    chunk_size: int = 4096,
    batch_interval_sec: float = 0.02,
    batch_max_chars: int = 2048,
    retain_output: bool = True,
    join_timeout: Optional[float] = 300.0,
) -> Tuple[str, str]:
    """从 proc 实时读取 stdout/stderr（按块，支持 \\r/tqdm 等刷新式输出）。

    若提供 stream_sender，则按 batch_interval_sec / batch_max_chars 批处理后调用。
    stderr 在流式输出时带 stderr_prefix 前缀；stream_stdout_only=True 时仅对 stdout 调用 stream_sender。
    若 stop_event 被 set，则在下一次 read 前结束读取并返回已收集内容。
    本函数会阻塞直到两路管道 EOF，调用方若需在主线程做 cancel/timeout/poll 循环，应在单独线程中调用本函数。

    retain_output=False：只把输出经 stream_sender 外流（后台任务写日志文件），不在内存里攒
    stdout/stderr —— 长跑任务（数小时、上百 MB 输出）不再撑爆 core 进程内存；此时返回 ("","")。
    join_timeout：读线程 join 上限秒数；None = 阻塞到管道 EOF（进程退出）。前台留 300s 兜底，
    后台传 None 让 reader 一直读到子进程结束（否则长过 300s 的后台任务尾部输出会丢）。

    **Windows**：子进程 stdout 接管道时，text=True 会在 Python 侧做块缓冲，常见表现是「进程结束后才看到输出」。
    应对方式：Popen(..., text=False, bufsize=0) + 本函数 text=False，按块用 pipe_encoding 解码（增量解码器处理拆码点）。

    返回 (完整 stdout 字符串, 完整 stderr 字符串)。
    """
    decode_enc = pipe_encoding or preferred_pipe_decode_encoding()
    stdout_decoder = codecs.getincrementaldecoder(decode_enc)(errors="replace")
    stderr_decoder = codecs.getincrementaldecoder(decode_enc)(errors="replace")

    stdout_parts: List[str] = []
    stderr_parts: List[str] = []
    stream_pending: List[Tuple[bool, str]] = []  # (is_stderr, chunk)
    stream_lock = threading.Lock()
    stream_last_flush = time.time()
    eof_stdout = threading.Event()
    eof_stderr = threading.Event()

    def _flush_stream() -> None:
        nonlocal stream_last_flush
        with stream_lock:
            if not stream_pending:
                return
            combined_parts: List[str] = []
            for is_stderr, chunk in stream_pending:
                if is_stderr and stderr_prefix:
                    combined_parts.append(stderr_prefix)
                combined_parts.append(chunk)
            stream_pending.clear()
            stream_last_flush = time.time()
        if combined_parts and stream_sender:
            payload = "".join(combined_parts)
            log_exec_stream("win_pipe_flush", payload)
            try:
                stream_sender(payload)
            except Exception:
                pass

    def _maybe_flush(force: bool = False) -> None:
        with stream_lock:
            total = sum(len(s) for _, s in stream_pending)
            now = time.time()
            should = (
                force
                or total >= batch_max_chars
                or (batch_interval_sec > 0 and (now - stream_last_flush) >= batch_interval_sec)
            )
        if should:
            _flush_stream()

    def read_stdout() -> None:
        try:
            pipe = proc.stdout
            if pipe is None:
                return
            while True:
                if stop_event and stop_event.is_set():
                    break
                data = pipe.read(chunk_size)
                if not data:
                    if not text:
                        tail = stdout_decoder.decode(b"", final=True)
                        if tail:
                            if retain_output:
                                stdout_parts.append(tail)
                            if stream_sender is not None:
                                with stream_lock:
                                    stream_pending.append((False, tail))
                                _maybe_flush()
                    break
                if text:
                    if retain_output:
                        stdout_parts.append(data)
                    chunk_s = data
                else:
                    chunk_s = stdout_decoder.decode(bytes(data))
                    if chunk_s and retain_output:
                        stdout_parts.append(chunk_s)
                if stream_sender is not None and chunk_s:
                    with stream_lock:
                        stream_pending.append((False, chunk_s))
                    _maybe_flush()
        except (OSError, ValueError):
            pass
        finally:
            eof_stdout.set()

    def read_stderr() -> None:
        try:
            pipe = proc.stderr
            if pipe is None:
                return
            while True:
                if stop_event and stop_event.is_set():
                    break
                data = pipe.read(chunk_size)
                if not data:
                    if not text:
                        tail = stderr_decoder.decode(b"", final=True)
                        if tail:
                            if retain_output:
                                stderr_parts.append(tail)
                            if stream_sender is not None and not stream_stdout_only:
                                with stream_lock:
                                    stream_pending.append((True, tail))
                                _maybe_flush()
                    break
                if text:
                    if retain_output:
                        stderr_parts.append(data)
                    chunk_s = data
                else:
                    chunk_s = stderr_decoder.decode(bytes(data))
                    if chunk_s and retain_output:
                        stderr_parts.append(chunk_s)
                if stream_sender is not None and not stream_stdout_only and chunk_s:
                    with stream_lock:
                        stream_pending.append((True, chunk_s))
                    _maybe_flush()
        except (OSError, ValueError):
            pass
        finally:
            eof_stderr.set()

    t_stdout = threading.Thread(target=read_stdout, daemon=True)
    t_stderr = threading.Thread(target=read_stderr, daemon=True)
    t_stdout.start()
    t_stderr.start()
    t_stdout.join(timeout=join_timeout)
    t_stderr.join(timeout=join_timeout)
    _flush_stream()

    return ("".join(stdout_parts), "".join(stderr_parts))
