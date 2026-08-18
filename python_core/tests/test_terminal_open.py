"""``TerminalManager.open_session / close_session / read_after_ms`` 的单元测试
（local_terminal_open / local_terminal_close 与 local_terminal_send 新增回读的执行端实现）。

多数用例把 ``_spawn`` 换成一个挂着真 ``pty.openpty()`` 对的假 spawn：要验的是**会话表的
状态机**（初始 attach 态、配额、TTL、close 权限、新增输出定位），不是 shell 怎么起来的。
另有一个真起 shell 的冒烟用例（``TestOpenSessionRealShell``）验端到端：开 → 敲命令 →
read_after_ms 拿到输出 → 关。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_terminal_open -v
"""

from __future__ import annotations

import os
import time
import unittest

from python_core.executor import terminal as T

_IS_POSIX = os.name == "posix"


def install_fake_spawn(mgr: "T.TerminalManager", cleanup) -> None:
    """把 mgr._spawn 换成「开一对 pty 但不 fork shell」的假实现，fd 交给 cleanup 收。"""
    import pty

    def _fake_spawn(term_id, cwd, cols, rows):
        master_fd, slave_fd = pty.openpty()
        cleanup(master_fd)
        cleanup(slave_fd)
        return T._TerminalSession(term_id, pid=-1, master_fd=master_fd, cols=cols, rows=rows, cwd=cwd)

    mgr._spawn = _fake_spawn  # type: ignore[method-assign]


class _FdCleanupMixin(unittest.TestCase):
    def setUp(self):
        super().setUp()
        self._fds = []
        self.addCleanup(self._close_all)

    def _keep(self, fd):
        self._fds.append(fd)

    def _close_all(self):
        for fd in self._fds:
            try:
                os.close(fd)
            except OSError:
                pass


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestOpenSession(_FdCleanupMixin):
    def setUp(self):
        super().setUp()
        self.mgr = T.TerminalManager()
        install_fake_spawn(self.mgr, self._keep)

    def test_open_returns_hex_term_id_accepted_by_the_relay(self):
        """term_id 必须过服务端 /api/ws/terminal 的 ^[A-Za-z0-9_-]{8,64}$，否则用户点不开这个 tab。"""
        import re

        r = self.mgr.open_session(cwd="/tmp")
        self.assertTrue(r["ok"], r)
        self.assertRegex(r["term_id"], re.compile(r"^[A-Za-z0-9_-]{8,64}$"))
        self.assertEqual(len(r["term_id"]), 24)
        self.assertEqual(r["origin"], "agent")
        self.assertEqual(r["cwd"], "/tmp")

    def test_agent_session_starts_detached_so_the_sweeper_can_reclaim_it(self):
        """**会话泄漏坑**：默认 attached=True 时 detached_at 恒为 None，TTL 条件永不成立。"""
        r = self.mgr.open_session(cwd="/tmp")
        sess = self.mgr._sessions[r["term_id"]]
        self.assertEqual(sess.origin, "agent")
        self.assertFalse(sess.attached, "agent 建的会话必须建出来就是 detached")
        self.assertIsNotNone(sess.detached_at, "没有 detached_at，清扫器永远不会回收它")
        self.assertFalse(sess.adopted)

    def test_output_of_a_detached_session_is_not_pushed_over_ws(self):
        """没人 attach 就别往 WS 上推：中继那头没有客户端在等，纯浪费。"""
        sent = []
        self.mgr.set_sender(sent.append)
        r = self.mgr.open_session(cwd="/tmp")
        sess = self.mgr._sessions[r["term_id"]]
        self.mgr._emit_chunk(sess, b"hello\n")
        self.assertEqual(sent, [])
        self.assertIn(b"hello", bytes(sess.scrollback))

    def test_cwd_must_exist(self):
        r = self.mgr.open_session(cwd="/definitely/not/a/dir")
        self.assertFalse(r["ok"])
        self.assertIn("not a directory", r["error"])

    def test_blank_cwd_falls_back_to_default(self):
        self.mgr.configure(default_cwd="/tmp")
        r = self.mgr.open_session()
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["cwd"], "/tmp")

    def test_listed_with_origin(self):
        r = self.mgr.open_session(cwd="/tmp")
        rows = self.mgr.list_sessions()
        self.assertEqual([x["term_id"] for x in rows], [r["term_id"]])
        self.assertEqual(rows[0]["origin"], "agent")


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestQuotas(_FdCleanupMixin):
    def setUp(self):
        super().setUp()
        self.mgr = T.TerminalManager()
        install_fake_spawn(self.mgr, self._keep)

    def test_agent_quota_is_tighter_than_the_global_one(self):
        for _ in range(T._AGENT_MAX_SESSIONS):
            self.assertTrue(self.mgr.open_session(cwd="/tmp")["ok"])
        r = self.mgr.open_session(cwd="/tmp")
        self.assertFalse(r["ok"])
        self.assertIn("already hold", r["error"])
        self.assertEqual(len(r["open_term_ids"]), T._AGENT_MAX_SESSIONS)

    def test_adopted_sessions_do_not_count_against_the_agent_quota(self):
        """用户接管过的终端不算 agent 的欠账（配额是防泄漏，不是防用户）。"""
        ids = [self.mgr.open_session(cwd="/tmp")["term_id"] for _ in range(T._AGENT_MAX_SESSIONS)]
        for tid in ids:
            self.mgr._attach(self.mgr._sessions[tid], 80, 24)
        self.assertTrue(self.mgr.open_session(cwd="/tmp")["ok"])

    def test_global_cap_counts_the_users_own_terminals(self):
        """用户自己开的终端照样占槽位：撞上全局上限要说清楚是共用的。"""
        for i in range(T._MAX_SESSIONS):
            self.mgr._handle_open(f"user{i:02d}aaaa", {"cwd": "/tmp"})
        r = self.mgr.open_session(cwd="/tmp")
        self.assertFalse(r["ok"])
        self.assertIn("too many terminal sessions", r["error"])


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestAttachOnly(_FdCleanupMixin):
    """attach_only：从布局恢复出来的 tab 只许接回旧会话，不许静默造一个同 id 的新壳。"""

    def setUp(self):
        super().setUp()
        self.mgr = T.TerminalManager()
        install_fake_spawn(self.mgr, self._keep)
        self.sent = []
        self.mgr.set_sender(self.sent.append)

    def types(self):
        return [m.get("type") for m in self.sent]

    def test_attach_only_without_session_reports_gone_and_creates_nothing(self):
        self.mgr._handle_open("deadterm0001", {"cwd": "/tmp", "attach_only": True})
        self.assertEqual(self.mgr._sessions, {}, "attach_only 撞空绝不能建出会话")
        self.assertEqual(self.types(), ["term_error"])
        self.assertEqual(self.sent[0]["code"], "session_gone", "要给客户端一个机器可读的分支标记")

    def test_attach_only_with_live_session_attaches_and_replays(self):
        tid = self.mgr.open_session(cwd="/tmp")["term_id"]
        self.mgr._emit_chunk(self.mgr._sessions[tid], b"earlier output\n")
        self.sent.clear()
        self.mgr._handle_open(tid, {"attach_only": True})
        self.assertEqual(self.types(), ["term_ready", "term_output"], "活着就照常 attach + 重放 scrollback")
        self.assertTrue(self.sent[0]["replay"])

    def test_without_attach_only_it_still_creates(self):
        """新建路径（本次会话里刚点「+」的那个终端）不带这个标志，行为一字不变。"""
        self.mgr._handle_open("freshterm001", {"cwd": "/tmp"})
        self.assertIn("freshterm001", self.mgr._sessions)
        self.assertEqual(self.types()[0], "term_ready")
        self.assertFalse(self.sent[0]["replay"])

    def test_exited_session_is_not_attachable(self):
        """墓碑不算数：会话已 exit → attach_only 同样报 gone，不复活。"""
        tid = self.mgr.open_session(cwd="/tmp")["term_id"]
        self.mgr._sessions[tid].exited = True
        self.sent.clear()
        self.mgr._handle_open(tid, {"attach_only": True})
        self.assertEqual(self.types(), ["term_error"])
        self.assertEqual(self.sent[0]["code"], "session_gone")


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestCloseSession(_FdCleanupMixin):
    def setUp(self):
        super().setUp()
        self.mgr = T.TerminalManager()
        install_fake_spawn(self.mgr, self._keep)
        self.killed = []
        self.mgr._kill_session = self.killed.append  # type: ignore[method-assign]

    def test_close_own_session(self):
        tid = self.mgr.open_session(cwd="/tmp")["term_id"]
        r = self.mgr.close_session(tid)
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["closed"])
        self.assertEqual(r["origin"], "agent")
        self.assertEqual([s.term_id for s in self.killed], [tid])

    def test_can_close_a_user_terminal(self):
        """按产品要求放开：用户自己开的终端也能关（agent 本来就能往里敲 exit，挡 close 不构成保护）。

        返回里带 origin，让调用方知道自己刚关的是用户的还是自己的。
        """
        self.mgr._handle_open("useraaaa1234", {"cwd": "/tmp"})
        r = self.mgr.close_session("useraaaa1234")
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["closed"])
        self.assertEqual(r["origin"], "user")
        self.assertEqual([s.term_id for s in self.killed], ["useraaaa1234"])

    def test_close_is_idempotent(self):
        r = self.mgr.close_session("nosuchterm123")
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["already_closed"])

    def test_missing_term_id(self):
        r = self.mgr.close_session("  ")
        self.assertFalse(r["ok"])
        self.assertIn("term_id", r["error"])


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestDetachedTtl(_FdCleanupMixin):
    def setUp(self):
        super().setUp()
        self.mgr = T.TerminalManager()
        install_fake_spawn(self.mgr, self._keep)

    def test_agent_session_uses_the_short_ttl(self):
        tid = self.mgr.open_session(cwd="/tmp")["term_id"]
        sess = self.mgr._sessions[tid]
        self.assertEqual(self.mgr._detached_ttl_for(sess), T._AGENT_DETACHED_TTL_SECONDS)

    def test_adopted_agent_session_falls_back_to_the_normal_ttl(self):
        """用户接手用过之后按 12h 算，避免「关掉 tab 三小时后回来 shell 没了」。"""
        tid = self.mgr.open_session(cwd="/tmp")["term_id"]
        sess = self.mgr._sessions[tid]
        self.mgr._attach(sess, 80, 24)
        self.mgr._handle_detach(tid)
        self.assertEqual(self.mgr._detached_ttl_for(sess), T._DETACHED_TTL_SECONDS)

    def test_user_session_uses_the_normal_ttl(self):
        self.mgr._handle_open("useraaaa1234", {"cwd": "/tmp"})
        sess = self.mgr._sessions["useraaaa1234"]
        self.assertEqual(self.mgr._detached_ttl_for(sess), T._DETACHED_TTL_SECONDS)

    def test_sweeper_predicate_picks_the_expired_agent_session_only(self):
        """按清扫器同款判据挑：agent 的过了 2h 该收，用户的同样静置时长不该收。"""
        agent_id = self.mgr.open_session(cwd="/tmp")["term_id"]
        self.mgr._handle_open("useraaaa1234", {"cwd": "/tmp"})
        self.mgr._handle_detach("useraaaa1234")
        stale_at = time.time() - (T._AGENT_DETACHED_TTL_SECONDS + 60)
        for s in self.mgr._sessions.values():
            s.detached_at = stale_at
        now = time.time()
        stale = [
            s.term_id
            for s in self.mgr._sessions.values()
            if not s.exited
            and not s.attached
            and s.detached_at
            and (now - s.detached_at) > self.mgr._detached_ttl_for(s)
        ]
        self.assertEqual(stale, [agent_id])


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestReadAfterMs(_FdCleanupMixin):
    """write_input(read_after_ms=...)：回带**写入之后**新产出的输出。"""

    def setUp(self):
        super().setUp()
        import pty
        import tty

        master_fd, slave_fd = pty.openpty()
        self._keep(master_fd)
        self._keep(slave_fd)
        tty.setraw(slave_fd)
        self.slave_fd = slave_fd
        self.mgr = T.TerminalManager()
        self.sess = T._TerminalSession("t1", pid=-1, master_fd=master_fd, cols=80, rows=24, cwd="/tmp")
        self.mgr._sessions["t1"] = self.sess

    def test_returns_only_output_produced_after_the_write(self):
        self.mgr._emit_chunk(self.sess, b"old output\n")  # 写之前就有的，不该回带
        r = self.mgr.write_input("t1", "x\n", read_after_ms=1)
        self.assertTrue(r["ok"], r)
        self.mgr._emit_chunk(self.sess, b"new output\n")  # 写之后的
        after = self.mgr._new_output_since(self.sess, self.sess.produced - len(b"new output\n"))
        self.assertEqual(after["lines"], ["new output"])

    def test_read_after_waits_and_reports_waited_ms(self):
        started = time.time()
        r = self.mgr.write_input("t1", "x\n", read_after_ms=200)
        elapsed = time.time() - started
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["read_after"]["waited_ms"], 200)
        self.assertGreaterEqual(elapsed, 0.2)
        self.assertTrue(r["read_after"]["still_alive"])

    def test_absent_read_after_keeps_the_old_fire_and_forget_shape(self):
        r = self.mgr.write_input("t1", "x\n")
        self.assertTrue(r["ok"], r)
        self.assertNotIn("read_after", r)

    def test_read_after_is_clamped(self):
        """模型传个 10 分钟不能真把执行端工作线程坐穿。（临时压低上限，免得用例自己等满）"""
        original = T._READ_AFTER_MAX_MS
        T._READ_AFTER_MAX_MS = 100
        try:
            started = time.time()
            r = self.mgr.write_input("t1", "x\n", read_after_ms=600_000)
            elapsed = time.time() - started
        finally:
            T._READ_AFTER_MAX_MS = original
        self.assertEqual(r["read_after"]["waited_ms"], 100)
        self.assertLess(elapsed, 5, "传超大值时必须按上限截断，而不是真等下去")

    def test_new_output_marks_eviction_when_the_ring_buffer_wrapped(self):
        """新增量比缓冲区还大时按缓冲区实际长度取，并如实标 evicted（宁可少给不能给串位）。"""
        original = T._SCROLLBACK_MAX
        T._SCROLLBACK_MAX = 16
        try:
            mark = self.sess.produced
            self.mgr._emit_chunk(self.sess, b"a" * 64)
            after = self.mgr._new_output_since(self.sess, mark)
        finally:
            T._SCROLLBACK_MAX = original
        self.assertTrue(after["evicted"])
        self.assertEqual(after["bytes"], 16)


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestOpenSessionRealShell(unittest.TestCase):
    """真起一个 shell 的端到端冒烟：开 → 敲命令 → read_after_ms 看回显 → 关。"""

    def test_open_send_read_close(self):
        mgr = T.TerminalManager()
        r = mgr.open_session(cwd="/tmp")
        self.assertTrue(r["ok"], r)
        tid = r["term_id"]
        self.addCleanup(mgr.shutdown)
        w = mgr.write_input(tid, "echo flops-open-smoke-$((6*7))\n", read_after_ms=1500)
        self.assertTrue(w["ok"], w)
        text = "\n".join(w["read_after"]["lines"])
        self.assertIn("flops-open-smoke-42", text, f"没等到命令输出：{w}")
        c = mgr.close_session(tid)
        self.assertTrue(c["ok"], c)
        # kill 是异步的（SIGHUP → reader EIO → _reap），给它一点时间落表
        for _ in range(50):
            if mgr._get_live(tid) is None:
                break
            time.sleep(0.1)
        self.assertIsNone(mgr._get_live(tid), "close_session 之后会话应已回收")


if __name__ == "__main__":
    unittest.main()
