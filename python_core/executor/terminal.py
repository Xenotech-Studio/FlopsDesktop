"""交互式终端会话（Cocoder 真终端）：PTY 常驻执行端，WS 断线不杀 shell。

- ``term_open`` 幂等：无会话则起一个用户 login shell 的 PTY；已有同 term_id 会话则视为
  reattach——回 ``term_ready(replay=True)`` 并重放 scrollback，shell 进程原样保留。
  带 ``attach_only=True`` 时**只 attach 不新建**（客户端从布局恢复出来的 tab 走这条），
  没有会话就回 ``term_error(code="session_gone")``——见 _handle_open 里的注释。
- PTY 输出恒写入 scrollback 环形缓冲（尾部 ``_SCROLLBACK_MAX`` 字节）；有客户端 attach 时
  同步经 WS 推 ``term_output``（base64，避免 UTF-8 码点被 chunk 边界截断）。
- shell 退出 → ``term_exit(exit_code)`` + 会话回收；detach 超过 TTL 由 sweeper 杀会话，
  防止客户端再也不回来时 shell 无限累积。

会话有**两个来源**，共用同一张表（``_sessions``）与同一条读写路径：
- ``origin="user"``：客户端连 ``/api/ws/terminal`` 触发 ``term_open``（Cocoder 终端面板）；
- ``origin="agent"``：agent 调 ``local_terminal_open`` → :meth:`TerminalManager.open_session`，
  与任何 UI 无关，无头执行端（CLI）上同样成立。它建出来即 detached（见 open_session 注释），
  输出只进 scrollback，用 ``local_terminal_read`` 回看；把 term_id 推给 Cocoder 当 tab 后，
  用户点开即 ``_attach`` 重放全部 scrollback。

跨平台 PTY 后端：
- POSIX（Linux/macOS）：``pty.fork`` + 原生 ``fcntl``/``termios``/``select``；shell 拿到控制终端
  （job control / Ctrl+C 语义完整）。
- Windows：``executor/conpty.py`` —— 纯 ctypes 直调 Win10 1809+ 的 ConPTY API
  （``CreatePseudoConsole`` + ``CreateProcessW``/``STARTUPINFOEX``），零外部依赖。阻塞 ``read()``
  在会话读线程里泵输出、``write()`` 送输入、``resize()`` 改窗口大小。
  （原先用 pywinpty，但其底层 winpty-rs 在部分环境会 panic（HRESULT 0x800700BB）并整个打死执行端。）

与一次性命令的 shell_runner 不同：这里不套 noninteractive env（终端里 pager/vim 应该能用），
且真 PTY 让 shell 以为自己连着终端（颜色 / 交互 / 行编辑都正常）。
"""

from __future__ import annotations

import base64
import hashlib
import os
import shutil
import struct
import sys
import threading
import time
from collections import OrderedDict
from typing import Any, Callable, Dict, List, Optional

from .terminal_text import decode_scrollback, normalize_text

_IS_POSIX = os.name == "posix"
_IS_WINDOWS = os.name == "nt"

_SCROLLBACK_MAX = 512 * 1024  # 每会话保留的输出尾部字节数
_MAX_SESSIONS = 8
_DETACHED_TTL_SECONDS = int(os.environ.get("FLOPS_TERM_DETACHED_TTL_SECONDS") or 12 * 3600)
_READ_CHUNK = 8192
_FLUSH_INTERVAL_SEC = 0.025
_FLUSH_MAX_BYTES = 4096

# ---- agent 自建会话（local_terminal_open）的护栏 ----
# 槽位是**和用户共用**的（_MAX_SESSIONS 不分来源）：agent 开完不关，用户自己在 Cocoder 里
# 点「+」也会撞上限。所以 agent 另有一道更紧的配额，且只数「还没被真客户端接管」的那些
# ——用户已经接手在用的终端不该算进 agent 的欠账里。
_AGENT_MAX_SESSIONS = 3
# agent 建的会话天生 detached（没有任何客户端 attach），12h 对它太长：跑完没人 close 就白占
# 一个槽位到执行端重启。用户接管过（adopted）之后按普通会话的 TTL 走，避免「用户接手用了一
# 会儿、关掉 tab、三小时后回来发现 shell 没了」。
_AGENT_DETACHED_TTL_SECONDS = int(os.environ.get("FLOPS_TERM_AGENT_DETACHED_TTL_SECONDS") or 2 * 3600)

# ---- local_terminal_send（写输入）的护栏 ----
# 上限不是安全边界（用户已拍板开放任意文本），是防手滑：往交互 shell 里灌几十 KB 只会
# 撑爆行编辑缓冲、把终端搞乱；真要跑长脚本该用 local_exec_command 或先写文件。
_INPUT_MAX_BYTES = 16 * 1024
# 单次写入的最长阻塞时间：见 _write_bytes 的注释（前台程序不读 stdin 时缓冲会满）。
_INPUT_WRITE_TIMEOUT_SEC = 2.0
# read_after_ms（写完等一会儿回带新增输出）的上限：这段等待占着执行端一个工作线程槽，
# 不能让模型传个 10 分钟把线程池坐穿。要等更久就分多次 local_terminal_read 轮询。
_READ_AFTER_MAX_MS = 15_000

# ---- local_terminal_read（只读回看）的参数上限 ----
_READ_TAIL_DEFAULT = 200
_READ_TAIL_MAX = 2000
_READ_CTX_DEFAULT = 40
_READ_CTX_MAX = 500
# 单次返回的总字符上限：一行可能几千字符（宽终端 + 长路径），行数限得住行、限不住字符。
_READ_MAX_CHARS = 200 * 1024

# 已退出会话的墓碑：留多少个、每个留多少尾部字节（见 TerminalManager._tombstones）
_TOMBSTONE_MAX_SESSIONS = 4
_TOMBSTONE_MAX_BYTES = 128 * 1024

# 锚点最多允许跨多少行：客户端只给 sha256、不给行数，服务端得逐个长度试。选区再长也不至于
# 上百行（那种量级用户会直接说「看那个终端」而不是选中一段），封个上界免得退化成 O(n²)。
_ANCHOR_MAX_LINES = 64


def new_terminal_id() -> str:
    """生成一个新的 term_id（24 位小写 hex）。

    形态刻意与前端 ``cocoderTerminal.js`` 的 ``newTerminalId()`` 一致（12 随机字节 → hex）：
    agent 开的终端要能原样推给 Cocoder 当 tab key，且必须过服务端 ``/api/ws/terminal`` 的
    ``^[A-Za-z0-9_-]{8,64}$`` 校验——否则用户点开那个 tab 会被中继直接拒掉。
    """
    return os.urandom(12).hex()


def _clamp(value: Optional[int], default: int, lo: int, hi: int) -> int:
    """把可选整型参数收进 [lo, hi]；None / 非数字 → default。模型传什么都不该让执行端爆。"""
    try:
        v = int(value) if value is not None else default
    except (TypeError, ValueError):
        v = default
    return max(lo, min(hi, v))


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


def _default_windows_shell_argv() -> List[str]:
    """Windows 交互终端的默认 shell：优先 pwsh，其次 Windows PowerShell，最后回退 cmd。

    与 shell_runner 的一次性执行不同，这里是真交互会话（用户自己在里面敲命令），
    不加 -Login / -NonInteractive：pwsh/powershell 无参启动即进入常驻交互 REPL。
    """
    pwsh = shutil.which("pwsh")
    if pwsh:
        return [pwsh, "-NoLogo"]
    ps = shutil.which("powershell")
    if ps:
        return [ps, "-NoLogo"]
    return [os.environ.get("COMSPEC") or r"C:\Windows\System32\cmd.exe"]


class _TerminalSession:
    def __init__(
        self,
        term_id: str,
        pid: int,
        master_fd: int,
        cols: int,
        rows: int,
        cwd: str = "",
        conpty: Optional[Any] = None,
    ) -> None:
        self.term_id = term_id
        # 会话由谁发起："user"=客户端连 WS 开的（Cocoder 终端面板）；"agent"=local_terminal_open
        # 开的（由 open_session 在 spawn 后改写这一位）。provenance，**不随后续 attach 变**：
        # 配额、TTL、close 权限都按它判。
        self.origin = "user"
        # 是否被真客户端 attach 过。agent 建的会话一旦被用户接管，TTL 就按普通会话算
        #（否则「用户接手用着、关掉 tab、几小时后回来」会发现 shell 被短 TTL 收走了）。
        self.adopted = False
        self.pid = pid
        # POSIX: PTY master fd（select/os.read/os.write 的对象）。Windows 恒为 -1。
        self.master_fd = master_fd
        # Windows: conpty.ConPTY 句柄（read/write/resize/close）。POSIX 恒为 None。
        # conpty is not None 即「这是 Windows 会话」，全程作后端判据，不再散落平台开关。
        self.conpty = conpty
        self.cols = cols
        self.rows = rows
        # spawn 时的初始工作目录。shell 起来之后 cd 到哪儿这边不跟踪（要跟踪得解析提示符，不可靠），
        # 只作为「这个终端大概在干什么」的线索回给模型。
        self.cwd = cwd
        self.scrollback = bytearray()
        # 环形缓冲是否已经丢过更早的字节。read_scrollback 要如实告诉模型「前面还有，但取不回来了」，
        # 否则它会把缓冲区开头当成会话开头去推理。
        self.evicted = False
        # 本会话**累计**产出过多少字节（不随环形缓冲淘汰而回退）。read_after_ms 靠它定位
        # 「我写进去之后新出来的那一段」——直接记缓冲区长度是不行的：中途淘汰会让长度不增反减。
        self.produced = 0
        self.attached = True
        self.detached_at: Optional[float] = None
        self.exited = False
        # 保护 scrollback / attached 的读写与「replay vs 实时输出」的发送顺序
        self.lock = threading.Lock()
        # 写 PTY 专用锁：写路径要临时给 master_fd 置 O_NONBLOCK 再还原（见 _write_bytes），
        # 两个写者并发会互相把标志位还原错。**不能复用上面的 lock**——那把锁读线程要用来
        # 追加 scrollback，写者持着它阻塞就把输出泵一起卡住了。
        self.write_lock = threading.Lock()

    def append_scrollback(self, data: bytes) -> None:
        self.produced += len(data)
        self.scrollback.extend(data)
        overflow = len(self.scrollback) - _SCROLLBACK_MAX
        if overflow > 0:
            del self.scrollback[:overflow]
            self.evicted = True


class TerminalManager:
    """执行端侧的终端会话表。sender 是 remote.py 绑定的线程安全 WS 发送函数，断线时为 None。"""

    def __init__(self) -> None:
        self._sessions: Dict[str, _TerminalSession] = {}
        self._lock = threading.Lock()
        self._sender: Optional[Callable[[Dict[str, Any]], None]] = None
        self._default_cwd = ""
        self._sweeper_started = False
        # 已退出会话的墓碑：term_id → {cwd, scrollback(尾部), evicted, exited_at}。
        # 用户引用了某个终端片段、随后关了那个终端，模型再来读时不该只拿到一句「没了」——
        # 留最后一段输出（构建失败的报错往往就在这儿）。按 FIFO 限量，不做长期保存。
        self._tombstones: "OrderedDict[str, Dict[str, Any]]" = OrderedDict()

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

    def _send_error(self, term_id: str, error: str, code: str = "") -> None:
        """错误回包。``code`` 是给客户端做**分支**用的机器可读标记（如 session_gone），
        没有它客户端只能靠匹配英文文案来区分「该提示用户」和「该刷红字」。"""
        payload: Dict[str, Any] = {"type": "term_error", "term_id": term_id, "error": error}
        if code:
            payload["code"] = code
        self._send(payload)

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
        if not (_IS_POSIX or _IS_WINDOWS):
            self._send_error(term_id, "Interactive terminal is not supported on this platform.")
            return
        cols = max(2, min(500, int(data.get("cols") or 80)))
        rows = max(2, min(300, int(data.get("rows") or 24)))
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is not None and not sess.exited:
            self._attach(sess, cols, rows)
            return
        if data.get("attach_only"):
            # **只许 attach，不许新建。** 客户端从布局里恢复出来的 tab 走这条路：它手里的 term_id
            # 只是一条 UI 记录，session 可能早就没了（被 local_terminal_close 关掉、shell 自己
            # exit、或 detached TTL 回收）。此时若照旧 create，用户会拿到一个**同 id 但全新**的
            # 空壳 shell —— 画面干净、历史没了、cwd 退回默认目录，看起来像"终端还在但莫名其妙
            # 变了个样"。宁可如实说没了，让客户端把 tab 标成已结束、由用户决定要不要新开一个。
            self._send_error(term_id, "terminal session has ended (nothing to attach to)", code="session_gone")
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
            # 真客户端接上来了：agent 建的会话从此按普通会话的 TTL/配额算（见 adopted 注释）。
            sess.adopted = True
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
        if _IS_WINDOWS:
            return self._spawn_windows(term_id, cwd, cols, rows)
        return self._spawn_posix(term_id, cwd, cols, rows)

    def _spawn_posix(self, term_id: str, cwd: str, cols: int, rows: int) -> _TerminalSession:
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
        sess = _TerminalSession(term_id, pid, master_fd, cols, rows, cwd=cwd)
        self._apply_winsize(sess, cols, rows)
        return sess

    def _spawn_windows(self, term_id: str, cwd: str, cols: int, rows: int) -> _TerminalSession:
        from .conpty import ConPTY  # Windows-only；纯 ctypes 直调 ConPTY，零外部依赖

        env = dict(os.environ)
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        argv = _default_windows_shell_argv()
        # ConPTY 起初大小 spawn 时即定；后续 term_resize 走 ResizePseudoConsole。
        proc = ConPTY.spawn(argv, cwd=cwd, env=env, cols=cols, rows=rows)
        return _TerminalSession(term_id, proc.pid, -1, cols, rows, cwd=cwd, conpty=proc)

    # ---- PTY 输出泵：恒写 scrollback；attach 时批量外送（25ms/4KB 合并降低 WS 消息数） ----

    def _emit_chunk(self, sess: _TerminalSession, chunk: bytes) -> None:
        """恒写 scrollback；仅当有客户端 attach 时经 WS 外送。两个后端的输出统一走这里。"""
        if not chunk:
            return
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

    def _reader_loop(self, sess: _TerminalSession) -> None:
        try:
            if sess.conpty is not None:
                self._pump_windows(sess)
            else:
                self._pump_posix(sess)
        finally:
            self._reap(sess)

    def _pump_posix(self, sess: _TerminalSession) -> None:
        import select

        buf = b""

        def flush() -> None:
            nonlocal buf
            if not buf:
                return
            chunk, buf = buf, b""
            self._emit_chunk(sess, chunk)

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
                except BlockingIOError:
                    # 写路径临时置了 O_NONBLOCK（见 _write_bytes），撞上这一瞬的空读。
                    # 这不是 EOF，不能据此收会话——下一轮 select 再来。
                    continue
                except OSError:  # EIO：所有 slave 端关闭（shell 退出）
                    break
                if not data:
                    break
                buf += data
                if len(buf) >= _FLUSH_MAX_BYTES:
                    flush()
        finally:
            flush()

    def _pump_windows(self, sess: _TerminalSession) -> None:
        # ConPTY.read() 阻塞直到有数据（空闲时读线程阻塞在 ReadFile 上、不空转），伪终端关闭
        # （shell 退出 / close 拆管道）抛 EOFError。返回的就是字节流，直接进 scrollback，
        # 与 POSIX 侧口径一致（无需解码再回编）。
        proc = sess.conpty
        while True:
            try:
                data = proc.read(_READ_CHUNK)
            except EOFError:  # shell 退出 / pty 关闭
                break
            except OSError:
                break
            if data:
                self._emit_chunk(sess, data)

    def _reap(self, sess: _TerminalSession) -> None:
        exit_code: Optional[int] = None
        if sess.conpty is not None:
            proc = sess.conpty
            try:
                exit_code = proc.exitstatus
            except Exception:
                exit_code = None
            # 拆伪终端 / 关管道 / 关进程句柄（若已被 _kill_session 关过则幂等 no-op）。
            try:
                proc.close(force=False)
            except Exception:
                pass
        else:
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
            tail = bytes(sess.scrollback[-_TOMBSTONE_MAX_BYTES:])
            evicted = sess.evicted or len(sess.scrollback) > _TOMBSTONE_MAX_BYTES
            cwd = sess.cwd
        with self._lock:
            if self._sessions.get(sess.term_id) is sess:
                del self._sessions[sess.term_id]
            self._tombstones.pop(sess.term_id, None)
            self._tombstones[sess.term_id] = {
                "cwd": cwd,
                "scrollback": tail,
                "evicted": evicted,
                "exit_code": exit_code,
                "exited_at": time.time(),
            }
            while len(self._tombstones) > _TOMBSTONE_MAX_SESSIONS:
                self._tombstones.popitem(last=False)
        self._send({"type": "term_exit", "term_id": sess.term_id, "exit_code": exit_code})

    # ---- input / resize / detach / kill ----

    def _get_live(self, term_id: str) -> Optional[_TerminalSession]:
        with self._lock:
            sess = self._sessions.get(term_id)
        if sess is None or sess.exited:
            return None
        return sess

    def _write_bytes(self, sess: _TerminalSession, raw: bytes) -> int:
        """把字节写进会话 PTY 的写端，返回实际写入的字节数。两个后端在此收口。

        POSIX 侧**必须**在非阻塞模式下写：前台程序不读 stdin 时 tty 输入缓冲会填满，此时
        对 tty 的阻塞 ``write`` 会一直等到写得下为止——WS 路径上那是用户按键（几个字节，撑不满），
        但 ``write_input`` 是 agent 调的工具、跑在工作线程里，一次卡死就永久少一个线程槽。
        单靠 ``select`` 不够：macOS 上 master 端会**报可写然后照样阻塞**（实测写 16KB 直接挂死），
        所以这里临时置 ``O_NONBLOCK``、按 EAGAIN 重试到超时，最后在 finally 里还原标志位。
        写不完按「写了多少算多少」返回，由调用方如实报告 partial。

        标志位是**整个 open file description 的**属性，读线程也看得见 —— 故 ``_pump_posix``
        对 ``BlockingIOError`` 做了跳过处理（那不是 EOF，不能据此收会话）。
        """
        if not raw:
            return 0
        if sess.conpty is not None:
            # Windows 提交键是 CR（\r），不是 LF（\n）。ConPTY 这条管道没有 POSIX 行规程（ICRNL），
            # 裸 \n 会被 PSReadLine 当成「缓冲内插入换行」→进多行续行（>> 提示符）、命令不提交
            # （server 侧 local_terminal_send 的 data="cmd\n" 约定本是 Unix 语义，在 Windows 上失效）。
            # 这里把 \r\n 与裸 \n 统一成 \r，让 "cmd\n" 在 Windows 也如按下回车般提交。
            # 只碰换行字节：\x03（下面的 Ctrl+C 旁路）等控制字节不含 \r/\n，raw==b"\x03" 判据不受影响。
            out = raw.replace(b"\r\n", b"\r").replace(b"\n", b"\r")
            # ConPTY.write() 收字节、内部循环写完；xterm.js 送的就是 UTF-8 字节，原样进子进程 stdin。
            # 它不回写入量（管道断了静默返回、真错误才抛），故只能按「没抛就是全写了」计。
            try:
                sess.conpty.write(out)
            except (EOFError, OSError):
                return 0
            # Windows 的 Ctrl+C 旁路。POSIX 不需要：那边内核 tty 行规程在 ISIG 下把 0x03 解释成
            # INTR、给前台进程组发 SIGINT，语义天然正确。Windows 这条管道没有行规程，写进去的
            # 0x03 只会被 conhost 翻成一个按键事件（所以空闲提示符下"取消当前行"是好的），
            # **不产生 CTRL_C_EVENT**，运行中的命令因此打不断。详见 conpty.py 头部的
            # 「已知限制与根治方向」。这里退而求其次：把 shell 底下那条命令连同后代杀掉。
            #
            # 判据用 `raw == b"\x03"`（整条输入就是一个 0x03）而不是"包含 0x03"：
            # 用户粘贴的文本、程序回传的数据里都可能夹带 0x03，按包含判会误杀。
            # 真实的 Ctrl+C 无论走 WS term_input（手动按键）还是 local_terminal_send(keys=["ctrl_c"])
            # （agent），到这里都恰好是单独一个字节 —— 两条通路都在本函数收口。
            #
            # 顺序是**先写后杀**：先写让空闲态的行取消照常发生；有命令在跑时那个 0x03 会被忽略，
            # 随后的 kill 才是真正让它停下来的那一下。反过来先杀再写会多出一次 ^C 与空提示符。
            if raw == b"\x03":
                try:
                    sess.conpty.interrupt()
                except Exception:
                    # 快照/权限失败不该让这次输入整体失败：0x03 已经写进去了，如实报成功。
                    pass
            return len(raw)
        import fcntl
        import select

        with sess.write_lock:
            try:
                flags = fcntl.fcntl(sess.master_fd, fcntl.F_GETFL)
            except (OSError, ValueError):
                return 0
            restore = False
            if not flags & os.O_NONBLOCK:
                try:
                    fcntl.fcntl(sess.master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
                    restore = True
                except (OSError, ValueError):
                    # 置不上非阻塞就干脆不写：宁可这次不生效，也不拿工作线程去赌它写得下。
                    return 0
            try:
                view = memoryview(raw)
                total = 0
                deadline = time.time() + _INPUT_WRITE_TIMEOUT_SEC
                while view:
                    try:
                        n = os.write(sess.master_fd, view)
                        total += n
                        view = view[n:]
                        continue
                    except BlockingIOError:
                        pass
                    except (OSError, ValueError):
                        break
                    remaining = deadline - time.time()
                    if remaining <= 0:
                        break
                    # 等可写；macOS 的可写信号不可全信，故取小超时轮询而不是一等到底。
                    try:
                        select.select([], [sess.master_fd], [], min(remaining, 0.1))
                    except (OSError, ValueError):
                        break
                return total
            finally:
                if restore:
                    try:
                        fcntl.fcntl(sess.master_fd, fcntl.F_SETFL, flags)
                    except (OSError, ValueError):
                        pass

    def _handle_input(self, term_id: str, data: Dict[str, Any]) -> None:
        sess = self._get_live(term_id)
        if sess is None:
            self._send_error(term_id, "terminal session not found (maybe exited)")
            return
        try:
            raw = base64.b64decode(str(data.get("data_b64") or ""))
        except Exception:
            return
        self._write_bytes(sess, raw)

    # ---- 工具入口：agent 自己开/关交互终端（local_terminal_open / local_terminal_close）----
    #
    # 【为什么不复用 _handle_open】那条路是**客户端连上来**才触发的：PTY 由「有人 attach」创建。
    # 无头执行端（CLI）上没有前端去连，agent 就永远开不出终端 —— 于是交互式会话这个能力在
    # headless 下根本不存在。这里给它一个与 UI 无关的入口：spawn 归 spawn，attach 归 attach。
    # 反过来 UI 侧也照常受益：拿到 term_id 推给 Cocoder 当 tab，用户点开即 _attach 重放全部
    # scrollback —— agent 先干活、用户后来看全过程。

    def open_session(
        self,
        cwd: str = "",
        cols: Optional[int] = None,
        rows: Optional[int] = None,
    ) -> Dict[str, Any]:
        """agent 主动开一个长驻交互式终端，返回新 term_id。

        与 WS 的 ``term_open`` 唯一的实质差别在**初始 attach 状态**：这里建出来就是 detached。
        不能沿用默认的 ``attached=True`` —— 那样 (1) 输出会一直往 WS 上推，而中继那头没有任何
        客户端在等，纯属浪费；(2) 会话永远等不到 ``term_detach``，``detached_at`` 恒为 None，
        **TTL 清扫器的条件永远不成立**，这个 shell 会一直占着槽位到执行端重启。

        cwd 给了但不存在时**明确报错**（而不是像 WS 路径那样默默退回 ~）：agent 是照着自己
        给的路径去干活的，静默换目录只会让后面每条命令都跑错地方。
        """
        if not (_IS_POSIX or _IS_WINDOWS):
            return {"ok": False, "error": "interactive terminal is not supported on this platform"}
        cols_i = _clamp(cols, 80, 2, 500)
        rows_i = _clamp(rows, 24, 2, 300)
        want_cwd = str(cwd or "").strip()
        resolved_cwd = want_cwd or self._default_cwd or os.path.expanduser("~")
        if not os.path.isdir(resolved_cwd):
            if want_cwd:
                return {"ok": False, "error": f"cwd is not a directory: {resolved_cwd}"}
            resolved_cwd = os.path.expanduser("~")
        with self._lock:
            alive = [s for s in self._sessions.values() if not s.exited]
            if len(alive) >= _MAX_SESSIONS:
                return {
                    "ok": False,
                    "error": (
                        f"too many terminal sessions on this executor "
                        f"({len(alive)}/{_MAX_SESSIONS}, including the user's own terminals)"
                    ),
                    "hint": "close one with local_terminal_close, or run the command with local_exec_command instead",
                }
            held = [s for s in alive if s.origin == "agent" and not s.adopted]
            if len(held) >= _AGENT_MAX_SESSIONS:
                return {
                    "ok": False,
                    "error": f"you already hold {len(held)} open terminals (max {_AGENT_MAX_SESSIONS})",
                    "open_term_ids": [s.term_id for s in held],
                    "hint": "reuse one of them (local_terminal_send), or close one with local_terminal_close",
                }
        term_id = new_terminal_id()
        try:
            sess = self._spawn(term_id, resolved_cwd, cols_i, rows_i)
        except Exception as e:  # noqa: BLE001 — spawn 失败要结构化回给模型，不是抛给 WS 层
            return {"ok": False, "error": f"failed to spawn shell: {e}"}
        # 读线程还没起、也还没进 _sessions，此刻改状态没有并发写者。
        sess.origin = "agent"
        sess.attached = False
        sess.detached_at = time.time()
        with self._lock:
            self._sessions[term_id] = sess
        self._ensure_sweeper()
        threading.Thread(
            target=self._reader_loop, args=(sess,), name=f"term-reader-{term_id[:8]}", daemon=True
        ).start()
        return {
            "ok": True,
            "term_id": term_id,
            "alive": True,
            "cwd": resolved_cwd,
            "cols": cols_i,
            "rows": rows_i,
            "origin": "agent",
        }

    def close_session(self, term_id: str) -> Dict[str, Any]:
        """关掉一个终端会话（local_terminal_close 的执行端实现）。

        **任何来源的会话都能关**，包括用户自己在 Cocoder 里开的那些 —— 与用户点 tab 上的 X
        走的是同一个 ``_kill_session``，语义完全一致（SIGHUP → 3s 后 SIGKILL 兜底，attach 着的
        客户端收到 ``term_exit``）。曾经这里挡着「只许关自己开的」，现已按产品要求放开：
        agent 本来就能用 ``local_terminal_send`` 往用户的 shell 里敲任意键（包括 ``exit``），
        挡住 close 并不构成实际保护，只是让"关掉它"这件事绕远路。

        代价是它确实能关掉用户正用着的 shell（里面可能跑着东西、存着一整个会话的上下文），
        所以工具描述里要求先 ``local_terminal_list``/``local_terminal_read`` 看清是谁的、在干什么。
        返回里带 ``origin``，让调用方知道自己刚关的是不是用户的。

        幂等：已经退出/不存在的 term_id 返回 ok:true（重试不该炸）。
        """
        tid = str(term_id or "").strip()
        if not tid:
            return {"ok": False, "error": "term_id is required"}
        sess = self._get_live(tid)
        if sess is None:
            return {
                "ok": True,
                "term_id": tid,
                "alive": False,
                "already_closed": True,
                "message": "terminal session is already gone (exited, killed or never existed)",
            }
        origin = sess.origin
        self._kill_session(sess)
        return {"ok": True, "term_id": tid, "alive": False, "closed": True, "origin": origin}

    # ---- 工具入口：agent 往用户的交互终端写输入（local_terminal_send 的执行端实现）----

    def _new_output_since(self, sess: _TerminalSession, mark: int) -> Dict[str, Any]:
        """取 ``sess.produced == mark`` 之后新产出的那段输出，解码成文本行。

        环形缓冲可能已经把这段的开头淘汰掉了（新增量比缓冲区还大），此时按缓冲区实际长度取，
        并如实标 ``evicted`` —— 宁可少给也不能给串了位置的内容。
        """
        with sess.lock:
            grown = max(0, sess.produced - mark)
            buf = bytes(sess.scrollback)
        take = min(grown, len(buf))
        evicted = grown > len(buf)
        chunk = buf[-take:] if take else b""
        lines, truncated = self._clip_lines(decode_scrollback(chunk))
        return {
            "bytes": take,
            "evicted": evicted,
            "lines": lines,
            "truncated": truncated,
        }

    def write_input(self, term_id: str, data: str, read_after_ms: Optional[int] = None) -> Dict[str, Any]:
        """把一段文本原样写进某终端的 PTY —— 语义上**等价于用户在那个终端里敲了这些键**。

        与 WS 的 ``term_input`` 走同一条写路径（``_write_bytes``），所以行为完全一致：
        写进去之后由 shell / 前台程序自己解释（``\\n`` 才执行、``\\x03`` 是 Ctrl+C 打断当前
        前台进程、``\\x04`` 是 EOF……），产生的输出照旧经 ``_emit_chunk`` 实时广播给正在
        attach 的客户端 —— 用户会在自己的终端里看见这一切，本工具不另做回显。

        ``read_after_ms``：写完等这么多毫秒，把**这段时间内新产出的输出**一并回带。终端没有
        「命令结束」这种信号（不像 local_exec_command 有退出码），没有它模型只能盲发一条再
        另起一轮 local_terminal_read 去猜跑完没有 —— REPL 场景下每一次交互都要烧两个回合。
        上限 ``_READ_AFTER_MAX_MS``：这段等待占着执行端一个工作线程槽。

        只对 ``_sessions`` 里活着的会话生效；没有 / 已退出 → 结构化报错（不抛）。
        """
        tid = str(term_id or "").strip()
        if not tid:
            return {"ok": False, "error": "term_id is required"}
        if not isinstance(data, str) or data == "":
            return {"ok": False, "term_id": tid, "error": "data is required (non-empty string)"}
        raw = data.encode("utf-8", errors="replace")
        if len(raw) > _INPUT_MAX_BYTES:
            return {
                "ok": False,
                "term_id": tid,
                "error": f"data too large: {len(raw)} bytes (max {_INPUT_MAX_BYTES})",
            }
        sess = self._get_live(tid)
        if sess is None:
            with self._lock:
                known = tid in self._sessions or tid in self._tombstones
            return {
                "ok": False,
                "term_id": tid,
                "alive": False,
                "error": (
                    "terminal session has exited (nothing is listening for input)"
                    if known
                    else "terminal session not found on this executor"
                ),
            }
        # 写之前先记下产出水位：之后回带的「新增输出」必须以**写入那一刻**为界，
        # 晚记一步就会把命令自己的头几行漏在界外。
        with sess.lock:
            mark = sess.produced
        written = self._write_bytes(sess, raw)
        if written < len(raw):
            return {
                "ok": False,
                "term_id": tid,
                "alive": True,
                "bytes_written": written,
                "bytes_total": len(raw),
                "error": (
                    "partial write: the terminal stopped accepting input "
                    "(foreground program not reading stdin, or the pty closed)"
                ),
            }
        out = {"ok": True, "term_id": tid, "alive": True, "bytes_written": written, "cwd": sess.cwd}
        wait_ms = _clamp(read_after_ms, 0, 0, _READ_AFTER_MAX_MS) if read_after_ms is not None else 0
        if wait_ms > 0:
            time.sleep(wait_ms / 1000.0)
            after = self._new_output_since(sess, mark)
            after["waited_ms"] = wait_ms
            # 等待期间 shell 可能就退出了（比如刚写的是 exit / Ctrl+D）——如实回报。
            after["still_alive"] = self._get_live(tid) is not None
            out["read_after"] = after
        return out

    def _apply_winsize(self, sess: _TerminalSession, cols: int, rows: int) -> None:
        sess.cols, sess.rows = cols, rows
        if sess.conpty is not None:
            try:
                sess.conpty.resize(cols, rows)
            except Exception:
                pass
            return
        import fcntl
        import termios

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
        if sess.conpty is not None:
            # close(force=True) = TerminateProcess + ClosePseudoConsole + 关管道 → _pump_windows 的
            # read() 收到 EOF 退出并走 _reap（读 exitstatus + term_exit）。close 幂等，_reap 再 close 无害。
            try:
                sess.conpty.close(force=True)
            except Exception:
                pass
            return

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

    # ---- 只读回看（local_terminal_read / local_terminal_list 的执行端实现）----
    #
    # 【范围】这一段**只读**：不碰 master_fd 的写端，只把已经滚过去的 scrollback 解码成文本。
    # 写入是另一条明确的路（上面的 write_input / local_terminal_send），别把两者混在一起——
    # 读路径不需要写权限，保持它碰不到写端，"回看"就永远不会变成"注入"。

    def _snapshot(self, term_id: str):
        """取某 term 的 (raw_bytes, alive, cwd, evicted, exit_code)；活会话优先，其次墓碑。

        找不到 → (b"", False, "", False, None)。**不抛异常、不返回错误串**：会话没了是正常状态
        （用户关了 tab / TTL 回收），调用方据 alive 如实转述即可。
        """
        with self._lock:
            sess = self._sessions.get(term_id)
            tomb = self._tombstones.get(term_id)
        if sess is not None and not sess.exited:
            with sess.lock:
                return bytes(sess.scrollback), True, sess.cwd, sess.evicted, None
        if tomb is not None:
            return tomb["scrollback"], False, tomb["cwd"], bool(tomb["evicted"]), tomb.get("exit_code")
        return b"", False, "", False, None

    @staticmethod
    def _clip_lines(lines: List[str]) -> tuple:
        """按总字符上限裁剪（从**尾部**保留：越靠后的输出越有价值）。返回 (lines, truncated)。"""
        total = 0
        for i in range(len(lines) - 1, -1, -1):
            total += len(lines[i]) + 1
            if total > _READ_MAX_CHARS:
                return lines[i + 1:], True
        return lines, False

    def read_scrollback(
        self,
        term_id: str,
        mode: str = "tail",
        *,
        lines: Optional[int] = None,
        anchor_sha256: str = "",
        anchor_text: str = "",
        nth_from_end: int = 1,
        before: Optional[int] = None,
        after: Optional[int] = None,
    ) -> Dict[str, Any]:
        """把某终端的 scrollback 解码成文本行返回。

        - ``mode="tail"``：取末尾 ``lines`` 行（默认 200，上限 2000）。
        - ``mode="around"``：用 ``anchor_sha256``（对**规范化后**文本求的 sha256）在缓冲区里
          做内容寻址，命中后回它前 ``before`` 行、后 ``after`` 行。行号会随滚动漂移，内容寻址才稳。
          未命中 → ``anchor_found=False`` 并**降级返回尾部**（不报错：那段可能已被环形缓冲挤掉）。

        锚点匹配按「连续若干行完全相等」做（规范化后逐行 rstrip，故与客户端选区的口径一致）；
        同一段文本重复出现时用 ``nth_from_end`` 选（1 = 最靠后那次）。
        """
        tid = str(term_id or "").strip()
        raw, alive, cwd, evicted, exit_code = self._snapshot(tid)
        all_lines = decode_scrollback(raw)
        total = len(all_lines)
        out: Dict[str, Any] = {
            "ok": True,
            "term_id": tid,
            "alive": alive,
            "cwd": cwd,
            "total_lines": total,
            "evicted": evicted,
        }
        if exit_code is not None:
            out["exit_code"] = exit_code
        if not tid:
            out["ok"] = False
            out["error"] = "term_id is required"
            out["lines"] = []
            out["truncated"] = False
            return out

        m = (mode or "tail").strip().lower()
        if m == "around":
            anchor = str(anchor_sha256 or "").strip().lower()
            if not anchor and anchor_text:
                anchor = hashlib.sha256(normalize_text(anchor_text).encode("utf-8")).hexdigest()
            idx = self._find_anchor(all_lines, anchor, nth_from_end) if anchor else -1
            out["anchor_found"] = idx >= 0
            if idx >= 0:
                b = _clamp(before, _READ_CTX_DEFAULT, 0, _READ_CTX_MAX)
                a = _clamp(after, _READ_CTX_DEFAULT, 0, _READ_CTX_MAX)
                start = max(0, idx - b)
                end = min(total, idx + a + 1)
                sel, truncated = self._clip_lines(all_lines[start:end])
                out.update(
                    anchor_line=idx + 1,
                    line_start=end - len(sel) + 1 if sel else start + 1,
                    line_end=end,
                    lines=sel,
                    truncated=truncated,
                )
                return out
            # 未命中：降级给尾部，并显式说明降级了（免得模型以为自己看到的就是用户引用那段）
            out["fallback"] = "anchor not found in current buffer; returning tail instead"
            m = "tail"

        n = _clamp(lines, _READ_TAIL_DEFAULT, 1, _READ_TAIL_MAX)
        start = max(0, total - n)
        sel, truncated = self._clip_lines(all_lines[start:])
        out.update(
            line_start=total - len(sel) + 1 if sel else 1,
            line_end=total,
            lines=sel,
            truncated=truncated,
        )
        return out

    @staticmethod
    def _find_anchor(all_lines: List[str], anchor_sha: str, nth_from_end: int) -> int:
        """在 all_lines 里找「连续 k 行拼起来的 sha256 == anchor_sha」的起始行下标，从后往前数第 n 个。

        锚点是多少行事先不知道（客户端只给了 sha），所以对每个候选起点试各种长度。为了不退化成
        O(n²)：长度上界取 ``_ANCHOR_MAX_LINES``（选区再长也不至于几百行，超了本来也不该当锚点用），
        且从后往前扫、命中即返回——用户引用的几乎总是靠近尾部的内容。
        每个起点用**增量 hash**（``h.copy()`` 定稿）而不是每次重新 join+hash 整段，
        否则每个起点要重复哈希已经哈过的前缀，5000 行的缓冲区能跑出几百毫秒。
        """
        if not anchor_sha or not all_lines:
            return -1
        try:
            want = max(1, int(nth_from_end or 1))
        except (TypeError, ValueError):
            want = 1
        hits = 0
        n = len(all_lines)
        for start in range(n - 1, -1, -1):
            max_len = min(_ANCHOR_MAX_LINES, n - start)
            h = hashlib.sha256()
            for k in range(max_len):
                h.update((all_lines[start + k] if k == 0 else "\n" + all_lines[start + k]).encode("utf-8"))
                if h.copy().hexdigest() == anchor_sha:
                    hits += 1
                    if hits >= want:
                        return start
                    break  # 同一起点不再试更长的组合，换下一个起点
        return -1

    def list_sessions(self) -> List[Dict[str, Any]]:
        """当前存在的终端会话概览（不含已退出的墓碑）。只读，不影响任何会话。"""
        with self._lock:
            sessions = [s for s in self._sessions.values() if not s.exited]
        out: List[Dict[str, Any]] = []
        for s in sessions:
            with s.lock:
                raw = bytes(s.scrollback)
                info = {
                    "term_id": s.term_id,
                    "alive": True,
                    "attached": bool(s.attached),
                    # 谁开的：user=用户在 Cocoder 里开的，agent=你自己用 local_terminal_open 开的。
                    # 两者都能被 local_terminal_close 关掉，但关 user 的等于关掉用户屏幕上那个
                    # shell —— 这一位就是让调用方在动手前分得清。
                    "origin": s.origin,
                    "cwd": s.cwd,
                    "cols": s.cols,
                    "rows": s.rows,
                    "buffered_bytes": len(raw),
                    "evicted": bool(s.evicted),
                }
            info["total_lines"] = len(decode_scrollback(raw))
            out.append(info)
        return out

    # ---- detach TTL sweeper ----

    def _ensure_sweeper(self) -> None:
        with self._lock:
            if self._sweeper_started:
                return
            self._sweeper_started = True
        threading.Thread(target=self._sweeper_loop, name="term-sweeper", daemon=True).start()

    @staticmethod
    def _detached_ttl_for(sess: _TerminalSession) -> int:
        """该会话 detach 多久算过期：agent 建且没人接管过的用短 TTL，其余用默认 12h。"""
        if sess.origin == "agent" and not sess.adopted:
            return _AGENT_DETACHED_TTL_SECONDS
        return _DETACHED_TTL_SECONDS

    def _sweeper_loop(self) -> None:
        while True:
            time.sleep(60)
            now = time.time()
            with self._lock:
                stale = [
                    s
                    for s in self._sessions.values()
                    if not s.exited
                    and not s.attached
                    and s.detached_at
                    and (now - s.detached_at) > self._detached_ttl_for(s)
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
