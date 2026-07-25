"""交互式终端会话（Cocoder 真终端）：PTY 常驻执行端，WS 断线不杀 shell。

- ``term_open`` 幂等：无会话则 ``pty.fork`` 出用户 login shell；已有同 term_id 会话则视为
  reattach——回 ``term_ready(replay=True)`` 并重放 scrollback，shell 进程原样保留。
- PTY 输出恒写入 scrollback 环形缓冲（尾部 ``_SCROLLBACK_MAX`` 字节）；有客户端 attach 时
  同步经 WS 推 ``term_output``（base64，避免 UTF-8 码点被 chunk 边界截断）。
- shell 退出 → ``term_exit(exit_code)`` + 会话回收；detach 超过 TTL 由 sweeper 杀会话，
  防止客户端再也不回来时 shell 无限累积。
- 仅 POSIX（Linux/macOS）。Windows 执行端收到 term_open 直接回 term_error。

与一次性命令的 shell_runner 不同：这里不套 noninteractive env（终端里 pager/vim 应该能用），
且 ``pty.fork`` 让 shell 拿到控制终端（job control / Ctrl+C 语义完整）。
"""

from __future__ import annotations

import base64
import os
import struct
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional

_IS_POSIX = os.name == "posix"

_SCROLLBACK_MAX = 512 * 1024  # 每会话保留的输出尾部字节数
_MAX_SESSIONS = 8
_DETACHED_TTL_SECONDS = int(os.environ.get("FLOPS_TERM_DETACHED_TTL_SECONDS") or 12 * 3600)
_READ_CHUNK = 8192
_FLUSH_INTERVAL_SEC = 0.025
_FLUSH_MAX_BYTES = 4096


def _default_shell_argv() -> List[str]:
    shell = (os.environ.get("SHELL") or "").strip()
    if not shell or not os.path.isfile(shell):
        for candidate in ("/bin/zsh", "/bin/bash", "/bin/sh"):
            if os.path.isfile(candidate):
                shell = candidate
                break
        else:
            shell = "/bin/sh"
    name = os.path.basename(shell)
    argv = [shell, "-il"] if name in ("zsh", "bash") else [shell, "-i"]
    return argv


class _TerminalSession:
    def __init__(self, term_id: str, pid: int, master_fd: int, cols: int, rows: int) -> None:
        self.term_id = term_id
        self.pid = pid
        self.master_fd = master_fd
        self.cols = cols
        self.rows = rows
        self.scrollback = bytearray()
        self.attached = True
        self.detached_at: Optional[float] = None
        self.exited = False
        # 保护 scrollback / attached 的读写与「replay vs 实时输出」的发送顺序
        self.lock = threading.Lock()

    def append_scrollback(self, data: bytes) -> None:
        self.scrollback.extend(data)
        overflow = len(self.scrollback) - _SCROLLBACK_MAX
        if overflow > 0:
            del self.scrollback[:overflow]


class TerminalManager:
    """执行端侧的终端会话表。sender 是 remote.py 绑定的线程安全 WS 发送函数，断线时为 None。"""

    def __init__(self) -> None:
        self._sessions: Dict[str, _TerminalSession] = {}
        self._lock = threading.Lock()
        self._sender: Optional[Callable[[Dict[str, Any]], None]] = None
        self._default_cwd = ""
        self._sweeper_started = False

    def configure(self, *, default_cwd: str) -> None:
        self._default_cwd = (default_cwd or "").strip()

    def set_sender(self, sender: Optional[Callable[[Dict[str, Any]], None]]) -> None:
        self._sender = sender

    def _send(self, payload: Dict[str, Any]) -> None:
        sender = self._sender
        if sender is None:
            return
        try:
            sender(payload)
        except Exception:
            pass

    def _send_error(self, term_id: str, error: str) -> None:
        self._send({"type": "term_error", "term_id": term_id, "error": error})

    # ---- 消息入口（remote.py recv 循环内联调用，处理必须快） ----

    def handle_message(self, data: Dict[str, Any]) -> None:
        mtype = str(data.get("type") or "")
        term_id = str(data.get("term_id") or "").strip()
        if not term_id:
            return
        try:
            if mtype == "term_open":
                self._handle_open(term_id, data)
            elif mtype == "term_input":
                self._handle_input(term_id, data)
            elif mtype == "term_resize":
                self._handle_resize(term_id, data)
            elif mtype == "term_detach":
                self._handle_detach(term_id)
            elif mtype == "term_kill":
                self._handle_kill(term_id)
        except Exception as e:
            self._send_error(term_id, f"terminal internal error: {e}")

    # ---- open / attach ----

    def _handle_open(self, term_id: str, data: Dict[str, Any]) -> None:
        if not _IS_POSIX:
            self._send_error(term_id, "Interactive terminal requires a POSIX executor (Linux/macOS).")
            return
        cols = max(2, min(500, int(data.get("cols") or 80)))
        rows = max(2, min(300, int(data.get("rows") or 24)))
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is not None and not sess.exited:
            self._attach(sess, cols, rows)
            return
        cwd = str(data.get("cwd") or "").strip() or self._default_cwd or os.path.expanduser("~")
        if not os.path.isdir(cwd):
            cwd = os.path.expanduser("~")
        with self._lock:
            alive = sum(1 for s in self._sessions.values() if not s.exited)
            if alive >= _MAX_SESSIONS:
                self._send_error(term_id, f"Too many terminal sessions on this executor (max {_MAX_SESSIONS}).")
                return
        try:
            sess = self._spawn(term_id, cwd, cols, rows)
        except Exception as e:
            self._send_error(term_id, f"Failed to spawn shell: {e}")
            return
        with self._lock:
            self._sessions[term_id] = sess
        self._ensure_sweeper()
        self._send({"type": "term_ready", "term_id": term_id, "replay": False, "cwd": cwd})
        threading.Thread(target=self._reader_loop, args=(sess,), name=f"term-reader-{term_id[:8]}", daemon=True).start()

    def _attach(self, sess: _TerminalSession, cols: int, rows: int) -> None:
        with sess.lock:
            sess.attached = True
            sess.detached_at = None
            replay = bytes(sess.scrollback)
            self._send({"type": "term_ready", "term_id": sess.term_id, "replay": True})
            if replay:
                self._send(
                    {
                        "type": "term_output",
                        "term_id": sess.term_id,
                        "data_b64": base64.b64encode(replay).decode("ascii"),
                    }
                )
        self._apply_winsize(sess, cols, rows)

    def _spawn(self, term_id: str, cwd: str, cols: int, rows: int) -> _TerminalSession:
        import pty  # POSIX only

        env = dict(os.environ)
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        argv = _default_shell_argv()
        pid, master_fd = pty.fork()
        if pid == 0:
            try:
                os.chdir(cwd)
            except Exception:
                pass
            try:
                os.execve(argv[0], argv, env)
            except Exception:
                os._exit(127)
            os._exit(127)
        sess = _TerminalSession(term_id, pid, master_fd, cols, rows)
        self._apply_winsize(sess, cols, rows)
        return sess

    # ---- PTY 输出泵：恒写 scrollback；attach 时批量外送（25ms/4KB 合并降低 WS 消息数） ----

    def _reader_loop(self, sess: _TerminalSession) -> None:
        import select

        buf = b""

        def flush() -> None:
            nonlocal buf
            if not buf:
                return
            chunk, buf = buf, b""
            with sess.lock:
                sess.append_scrollback(chunk)
                if sess.attached:
                    self._send(
                        {
                            "type": "term_output",
                            "term_id": sess.term_id,
                            "data_b64": base64.b64encode(chunk).decode("ascii"),
                        }
                    )

        try:
            while True:
                try:
                    ready, _, _ = select.select([sess.master_fd], [], [], _FLUSH_INTERVAL_SEC)
                except (OSError, ValueError):
                    break
                if not ready:
                    flush()
                    continue
                try:
                    data = os.read(sess.master_fd, _READ_CHUNK)
                except OSError:  # EIO：所有 slave 端关闭（shell 退出）
                    break
                if not data:
                    break
                buf += data
                if len(buf) >= _FLUSH_MAX_BYTES:
                    flush()
        finally:
            flush()
            self._reap(sess)

    def _reap(self, sess: _TerminalSession) -> None:
        exit_code: Optional[int] = None
        try:
            _, status = os.waitpid(sess.pid, 0)
            if os.WIFEXITED(status):
                exit_code = os.WEXITSTATUS(status)
            elif os.WIFSIGNALED(status):
                exit_code = 128 + os.WTERMSIG(status)
        except ChildProcessError:
            exit_code = None
        try:
            os.close(sess.master_fd)
        except OSError:
            pass
        with sess.lock:
            sess.exited = True
        with self._lock:
            if self._sessions.get(sess.term_id) is sess:
                del self._sessions[sess.term_id]
        self._send({"type": "term_exit", "term_id": sess.term_id, "exit_code": exit_code})

    # ---- input / resize / detach / kill ----

    def _get_live(self, term_id: str) -> Optional[_TerminalSession]:
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is None or sess.exited:
            return None
        return sess

    def _handle_input(self, term_id: str, data: Dict[str, Any]) -> None:
        sess = self._get_live(term_id)
        if sess is None:
            self._send_error(term_id, "terminal session not found (maybe exited)")
            return
        try:
            raw = base64.b64decode(str(data.get("data_b64") or ""))
        except Exception:
            return
        view = memoryview(raw)
        while view:
            try:
                written = os.write(sess.master_fd, view)
            except OSError:
                return
            view = view[written:]

    def _apply_winsize(self, sess: _TerminalSession, cols: int, rows: int) -> None:
        import fcntl
        import termios

        sess.cols, sess.rows = cols, rows
        try:
            fcntl.ioctl(sess.master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass

    def _handle_resize(self, term_id: str, data: Dict[str, Any]) -> None:
        sess = self._get_live(term_id)
        if sess is None:
            return
        cols = max(2, min(500, int(data.get("cols") or sess.cols)))
        rows = max(2, min(300, int(data.get("rows") or sess.rows)))
        self._apply_winsize(sess, cols, rows)

    def _handle_detach(self, term_id: str) -> None:
        sess = self._get_live(term_id)
        if sess is None:
            return
        with sess.lock:
            sess.attached = False
            sess.detached_at = time.time()

    def _handle_kill(self, term_id: str) -> None:
        sess = self._get_live(term_id)
        if sess is None:
            return
        self._kill_session(sess)

    def _kill_session(self, sess: _TerminalSession) -> None:
        import signal

        try:
            os.killpg(sess.pid, signal.SIGHUP)
        except Exception:
            pass

        def _force_kill() -> None:
            time.sleep(3)
            with sess.lock:
                if sess.exited:
                    return
            try:
                os.killpg(sess.pid, signal.SIGKILL)
            except Exception:
                pass

        threading.Thread(target=_force_kill, daemon=True).start()
        # 关 master 让 reader_loop 尽快 EIO 退出并走 _reap（waitpid + term_exit）
        try:
            os.close(sess.master_fd)
        except OSError:
            pass

    # ---- detach TTL sweeper ----

    def _ensure_sweeper(self) -> None:
        with self._lock:
            if self._sweeper_started:
                return
            self._sweeper_started = True
        threading.Thread(target=self._sweeper_loop, name="term-sweeper", daemon=True).start()

    def _sweeper_loop(self) -> None:
        while True:
            time.sleep(60)
            now = time.time()
            with self._lock:
                stale = [
                    s
                    for s in self._sessions.values()
                    if not s.exited and not s.attached and s.detached_at and (now - s.detached_at) > _DETACHED_TTL_SECONDS
                ]
            for s in stale:
                print(f"[terminal] reaping detached session {s.term_id} (TTL)", file=sys.stderr)
                self._kill_session(s)

    def shutdown(self) -> None:
        with self._lock:
            sessions = list(self._sessions.values())
        for s in sessions:
            self._kill_session(s)


_manager: Optional[TerminalManager] = None
_manager_lock = threading.Lock()


def get_terminal_manager() -> TerminalManager:
    global _manager
    with _manager_lock:
        if _manager is None:
            _manager = TerminalManager()
        return _manager
