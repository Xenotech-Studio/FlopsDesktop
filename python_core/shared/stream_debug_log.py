"""本地 executor 流式输出诊断：写入文件，默认关闭。

开启方式（在启动 Flops Desktop / Core 的环境中设置）：
  FLOPS_EXEC_STREAM_DEBUG=1
    → 写入 ~/.flops-desktop/exec-stream-debug.log
  FLOPS_EXEC_STREAM_DEBUG=/绝对或相对路径/xxx.log
    → 写入指定文件

多行追加、带锁；用于对照「PTY 原始 read」与「送给前端的 batch」是否出现单字符分片等。

放在 shared 而非 executor 包内，避免 subprocess_stream ↔ executor 循环导入。
"""

from __future__ import annotations

import os
import threading
import time
from typing import Optional

_write_lock = threading.Lock()


def _log_path() -> Optional[str]:
    raw = (os.environ.get("FLOPS_EXEC_STREAM_DEBUG") or "").strip()
    if not raw:
        return None
    if raw == "1":
        return os.path.join(os.path.expanduser("~"), ".flops-desktop", "exec-stream-debug.log")
    return os.path.expanduser(raw)


def log_exec_stream(phase: str, text: str, *, note: str = "") -> None:
    """phase: pty_os_read | stream_batch | win_pipe_flush | run_start"""
    path = _log_path()
    if not path:
        return
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
    except OSError:
        return
    n = len(text)
    # 便于粘贴分析：短内容整段 repr；长内容截断
    if n <= 400:
        body = repr(text)
    else:
        body = repr(text[:400]) + f"...<trunc {n} chars>"
    ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())
    frac = int((time.time() % 1) * 1000)
    extra = f" {note}" if note else ""
    line = f"{ts}.{frac:03d} pid={os.getpid()} phase={phase} len={n}{extra} {body}\n"
    try:
        with _write_lock:
            with open(path, "a", encoding="utf-8", errors="replace") as f:
                f.write(line)
                f.flush()
    except OSError:
        pass


def log_exec_run_start(command: str, cwd: str, tag: str) -> None:
    path = _log_path()
    if not path:
        return
    try:
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
    except OSError:
        return
    cmd_preview = command if len(command) <= 200 else command[:200] + "..."
    ts = time.strftime("%Y-%m-%dT%H:%M:%S", time.localtime())
    frac = int((time.time() % 1) * 1000)
    line = (
        f"{ts}.{frac:03d} pid={os.getpid()} phase=run_start tag={tag} "
        f"cwd={cwd!r} cmd_len={len(command)} cmd={cmd_preview!r}\n"
    )
    try:
        with _write_lock:
            with open(path, "a", encoding="utf-8", errors="replace") as f:
                f.write(line)
                f.flush()
    except OSError:
        pass
