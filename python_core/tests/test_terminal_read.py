"""``TerminalManager.read_scrollback`` / ``list_sessions`` 的单元测试。

不 fork 真 PTY：直接往 manager 的会话表里塞一个「假会话」（只用到 scrollback / cwd / lock 等
纯数据字段，read 路径本来就不碰 fd）。要验的是**读路径**的语义：tail 取尾、around 靠内容寻址、
会话没了返回结构化 alive:false 而不是错误串。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_terminal_read -v
"""

from __future__ import annotations

import hashlib
import unittest

from python_core.executor import terminal as T
from python_core.executor.terminal_text import normalize_text

ESC = "\x1b"


def sha_of(text: str) -> str:
    return hashlib.sha256(normalize_text(text).encode("utf-8")).hexdigest()


def make_manager(term_id: str, raw: bytes, *, cwd: str = "/tmp/x", evicted: bool = False):
    mgr = T.TerminalManager()
    sess = T._TerminalSession(term_id, pid=-1, master_fd=-1, cols=80, rows=24, cwd=cwd)
    sess.scrollback = bytearray(raw)
    sess.evicted = evicted
    mgr._sessions[term_id] = sess
    return mgr, sess


class TestTailMode(unittest.TestCase):
    def setUp(self):
        body = "".join(f"line {i}\n" for i in range(1, 501))
        self.mgr, _ = make_manager("t1", body.encode("utf-8"))

    def test_defaults_to_last_200_lines(self):
        r = self.mgr.read_scrollback("t1")
        self.assertTrue(r["ok"])
        self.assertTrue(r["alive"])
        self.assertEqual(r["total_lines"], 500)
        self.assertEqual(len(r["lines"]), 200)
        self.assertEqual(r["lines"][0], "line 301")
        self.assertEqual(r["lines"][-1], "line 500")
        self.assertEqual(r["line_start"], 301)
        self.assertEqual(r["line_end"], 500)
        self.assertFalse(r["truncated"])

    def test_explicit_lines(self):
        r = self.mgr.read_scrollback("t1", "tail", lines=3)
        self.assertEqual(r["lines"], ["line 498", "line 499", "line 500"])

    def test_lines_clamped_to_max(self):
        r = self.mgr.read_scrollback("t1", "tail", lines=999999)
        self.assertEqual(len(r["lines"]), 500)  # 全部（缓冲区总共才 500 行）

    def test_garbage_lines_param_falls_back_to_default(self):
        r = self.mgr.read_scrollback("t1", "tail", lines="not a number")
        self.assertEqual(len(r["lines"]), 200)

    def test_cwd_and_evicted_reported(self):
        mgr, _ = make_manager("t2", b"x\n", cwd="/repo/foo", evicted=True)
        r = mgr.read_scrollback("t2")
        self.assertEqual(r["cwd"], "/repo/foo")
        self.assertTrue(r["evicted"])


class TestAroundMode(unittest.TestCase):
    def setUp(self):
        self.body = "".join(f"row {i}\n" for i in range(1, 301))
        self.mgr, _ = make_manager("t1", self.body.encode("utf-8"))

    def test_single_line_anchor(self):
        r = self.mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("row 150"), before=2, after=2)
        self.assertTrue(r["anchor_found"])
        self.assertEqual(r["anchor_line"], 150)
        self.assertEqual(r["lines"], ["row 148", "row 149", "row 150", "row 151", "row 152"])
        self.assertEqual(r["line_start"], 148)
        self.assertEqual(r["line_end"], 152)

    def test_multi_line_anchor(self):
        r = self.mgr.read_scrollback(
            "t1", "around", anchor_sha256=sha_of("row 10\nrow 11\nrow 12"), before=1, after=1
        )
        self.assertTrue(r["anchor_found"])
        self.assertEqual(r["anchor_line"], 10)
        self.assertEqual(r["lines"], ["row 9", "row 10", "row 11"])

    def test_anchor_text_instead_of_sha(self):
        # 服务端自己规范化 anchor_text 再求 sha：尾随空格/换行会被吃掉（与 decode 输出同口径）。
        # 行首缩进**不**吃——终端输出里的缩进是有意义的，lstrip 会让锚点匹配变得不可信。
        r = self.mgr.read_scrollback("t1", "around", anchor_text="row 42  \n", before=1, after=1)
        self.assertTrue(r["anchor_found"])
        self.assertEqual(r["anchor_line"], 42)

    def test_sha_wins_over_text_when_both_given(self):
        r = self.mgr.read_scrollback(
            "t1", "around", anchor_sha256=sha_of("row 7"), anchor_text="row 200", before=0, after=0
        )
        self.assertEqual(r["anchor_line"], 7)

    def test_nth_from_end_picks_earlier_occurrence(self):
        raw = "a\nBOOM\nb\nBOOM\nc\nBOOM\nd\n"
        mgr, _ = make_manager("t1", raw.encode("utf-8"))
        first = mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("BOOM"), before=0, after=0)
        self.assertEqual(first["anchor_line"], 6)  # 默认 nth=1 → 最靠后那次
        second = mgr.read_scrollback(
            "t1", "around", anchor_sha256=sha_of("BOOM"), nth_from_end=2, before=0, after=0
        )
        self.assertEqual(second["anchor_line"], 4)
        third = mgr.read_scrollback(
            "t1", "around", anchor_sha256=sha_of("BOOM"), nth_from_end=3, before=0, after=0
        )
        self.assertEqual(third["anchor_line"], 2)

    def test_nth_beyond_occurrence_count_falls_back_to_tail(self):
        raw = "a\nBOOM\nb\n"
        mgr, _ = make_manager("t1", raw.encode("utf-8"))
        r = mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("BOOM"), nth_from_end=9)
        self.assertFalse(r["anchor_found"])
        self.assertIn("fallback", r)
        self.assertEqual(r["lines"], ["a", "BOOM", "b"])

    def test_missing_anchor_falls_back_to_tail_not_error(self):
        r = self.mgr.read_scrollback("t1", "around", anchor_sha256="0" * 64)
        self.assertTrue(r["ok"])
        self.assertFalse(r["anchor_found"])
        self.assertIn("fallback", r)
        self.assertEqual(r["lines"][-1], "row 300")

    def test_no_anchor_at_all_falls_back_to_tail(self):
        r = self.mgr.read_scrollback("t1", "around")
        self.assertFalse(r["anchor_found"])
        self.assertEqual(r["lines"][-1], "row 300")

    def test_context_clamped_at_buffer_edges(self):
        r = self.mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("row 2"), before=40, after=40)
        self.assertEqual(r["line_start"], 1)
        self.assertEqual(r["lines"][0], "row 1")

    def test_anchor_matches_after_ansi_stripping(self):
        # 客户端选的是渲染后的纯文本；缓冲区里那几行带颜色转义。规范化口径一致才对得上。
        raw = f"before\n{ESC}[31mERROR: boom{ESC}[0m\nafter\n"
        mgr, _ = make_manager("t1", raw.encode("utf-8"))
        r = mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("ERROR: boom"), before=1, after=1)
        self.assertTrue(r["anchor_found"])
        self.assertEqual(r["lines"], ["before", "ERROR: boom", "after"])

    def test_anchor_matches_after_progress_bar_collapse(self):
        raw = "start\nBuild  10%\rBuild 100%\ndone\n"
        mgr, _ = make_manager("t1", raw.encode("utf-8"))
        r = mgr.read_scrollback("t1", "around", anchor_sha256=sha_of("Build 100%"), before=1, after=1)
        self.assertTrue(r["anchor_found"])
        self.assertEqual(r["lines"], ["start", "Build 100%", "done"])


class TestSessionGone(unittest.TestCase):
    def test_unknown_term_is_structural_not_error(self):
        mgr = T.TerminalManager()
        r = mgr.read_scrollback("nope")
        self.assertTrue(r["ok"])          # 不是错误：会话没了是正常状态
        self.assertFalse(r["alive"])
        self.assertEqual(r["lines"], [])
        self.assertEqual(r["total_lines"], 0)
        self.assertNotIn("error", r)

    def test_empty_term_id_is_an_error(self):
        mgr = T.TerminalManager()
        r = mgr.read_scrollback("")
        self.assertFalse(r["ok"])
        self.assertIn("error", r)

    def test_tombstone_keeps_last_output_after_exit(self):
        mgr, sess = make_manager("t1", b"building...\nFAILED: oops\n")
        mgr._reap(sess)  # shell 退出 → 会话回收 + 落墓碑
        r = mgr.read_scrollback("t1")
        self.assertTrue(r["ok"])
        self.assertFalse(r["alive"])
        self.assertEqual(r["lines"], ["building...", "FAILED: oops"])
        self.assertEqual(r["cwd"], "/tmp/x")

    def test_tombstones_bounded(self):
        mgr = T.TerminalManager()
        for i in range(T._TOMBSTONE_MAX_SESSIONS + 3):
            sess = T._TerminalSession(f"t{i}", pid=-1, master_fd=-1, cols=80, rows=24, cwd="/x")
            sess.scrollback = bytearray(b"bye\n")
            mgr._sessions[f"t{i}"] = sess
            mgr._reap(sess)
        self.assertEqual(len(mgr._tombstones), T._TOMBSTONE_MAX_SESSIONS)
        self.assertFalse(mgr.read_scrollback("t0")["alive"])
        self.assertEqual(mgr.read_scrollback("t0")["lines"], [])  # 最早的已被挤掉


class TestListSessions(unittest.TestCase):
    def test_lists_live_sessions_with_stats(self):
        mgr, _ = make_manager("alpha", b"one\ntwo\n", cwd="/repo/a")
        beta = T._TerminalSession("beta", pid=-1, master_fd=-1, cols=100, rows=30, cwd="/repo/b")
        beta.scrollback = bytearray(b"x\n")
        beta.attached = False
        mgr._sessions["beta"] = beta
        rows = {r["term_id"]: r for r in mgr.list_sessions()}
        self.assertEqual(set(rows), {"alpha", "beta"})
        self.assertEqual(rows["alpha"]["total_lines"], 2)
        self.assertEqual(rows["alpha"]["cwd"], "/repo/a")
        self.assertTrue(rows["alpha"]["attached"])
        self.assertFalse(rows["beta"]["attached"])
        self.assertEqual(rows["beta"]["cols"], 100)

    def test_exited_sessions_excluded(self):
        mgr, sess = make_manager("gone", b"x\n")
        sess.exited = True
        self.assertEqual(mgr.list_sessions(), [])


class TestEvictionFlag(unittest.TestCase):
    def test_ring_buffer_overflow_sets_evicted(self):
        sess = T._TerminalSession("t", pid=-1, master_fd=-1, cols=80, rows=24)
        sess.append_scrollback(b"a" * (T._SCROLLBACK_MAX - 10))
        self.assertFalse(sess.evicted)
        sess.append_scrollback(b"b" * 100)
        self.assertTrue(sess.evicted)
        self.assertEqual(len(sess.scrollback), T._SCROLLBACK_MAX)


class TestReadIsReadOnly(unittest.TestCase):
    def test_read_path_never_writes_to_pty(self):
        """读路径绝不能碰 os.write —— 这是本工具唯一的安全承诺，钉在测试里。"""
        import os as _os

        mgr, _ = make_manager("t1", b"hello\nworld\n")
        calls = []
        orig = _os.write
        _os.write = lambda *a, **k: calls.append(a) or 0
        try:
            mgr.read_scrollback("t1")
            mgr.read_scrollback("t1", "around", anchor_text="hello")
            mgr.list_sessions()
        finally:
            _os.write = orig
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
