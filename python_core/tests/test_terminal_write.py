"""``TerminalManager.write_input`` 的单元测试（local_terminal_send 的执行端实现）。

与 test_terminal_read 的「假会话」不同，写路径必须验**字节真的到达 PTY 从端**，所以这里开一个
真 ``pty.openpty()`` 对（不 fork shell —— 要验的是写入本身，不是 shell 怎么解释它）：
manager 拿 master 端当会话，测试拿 slave 端读回来核对。控制字符（Ctrl+C = ``\\x03``）在这一层
就是一个字节，是否变成 SIGINT 由内核的行规程（对真 shell 才有前台进程组）决定；本测试验的是
**这个字节原样送达且没被吞/改写**，另外单验一次内核确实把它当 INTR 字符看（termios.VINTR）。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_terminal_write -v
"""

from __future__ import annotations

import os
import unittest

from python_core.executor import terminal as T

_IS_POSIX = os.name == "posix"


def make_pty_manager(term_id: str = "t1", *, cwd: str = "/tmp/x"):
    """建一个「会话挂着真 PTY master」的 manager，返回 (mgr, sess, slave_fd)。"""
    import pty

    master_fd, slave_fd = pty.openpty()
    mgr = T.TerminalManager()
    sess = T._TerminalSession(term_id, pid=-1, master_fd=master_fd, cols=80, rows=24, cwd=cwd)
    mgr._sessions[term_id] = sess
    return mgr, sess, slave_fd


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestWriteInputPosix(unittest.TestCase):
    def setUp(self):
        self.mgr, self.sess, self.slave_fd = make_pty_manager()
        # 关掉行规程的回显与规范模式：否则写进去的字节会被 PTY 回显到 master 侧，
        # 且要等换行才对 slave 可读——本测试要的是「原样送达」，不是行编辑语义。
        import termios
        import tty

        tty.setraw(self.slave_fd)
        self.addCleanup(self._cleanup)
        self._termios = termios

    def _cleanup(self):
        for fd in (self.slave_fd, self.sess.master_fd):
            try:
                os.close(fd)
            except OSError:
                pass

    def _read_slave(self, n: int) -> bytes:
        return os.read(self.slave_fd, n)

    def test_plain_text_arrives_verbatim(self):
        r = self.mgr.write_input("t1", "git status\n")
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["bytes_written"], 11)
        self.assertEqual(r["term_id"], "t1")
        self.assertTrue(r["alive"])
        self.assertEqual(self._read_slave(64), b"git status\n")

    def test_ctrl_c_byte_arrives(self):
        r = self.mgr.write_input("t1", "\x03")
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["bytes_written"], 1)
        self.assertEqual(self._read_slave(8), b"\x03")

    def test_ctrl_c_is_the_kernel_intr_character(self):
        """\\x03 之所以=Ctrl+C，是因为行规程把它当 VINTR（对真 shell 即 SIGINT 到前台进程组）。

        raw 模式下内核不再代发信号，所以这里直接查 termios 的 INTR 字符，确认我们写的
        就是内核认的那个字节——而不是在测试里假装它有中断语义。
        """
        attrs = self._termios.tcgetattr(self.slave_fd)
        self.assertEqual(attrs[6][self._termios.VINTR], b"\x03")

    def test_utf8_multibyte(self):
        r = self.mgr.write_input("t1", "echo 中文\n")
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["bytes_written"], len("echo 中文\n".encode("utf-8")))
        self.assertEqual(self._read_slave(64).decode("utf-8"), "echo 中文\n")

    def test_ws_input_path_shares_the_same_write(self):
        """WS 的 term_input 与工具走同一条 _write_bytes —— 改一处不会让两条路岔开。"""
        import base64

        self.mgr._handle_input("t1", {"data_b64": base64.b64encode(b"ls\r").decode("ascii")})
        self.assertEqual(self._read_slave(8), b"ls\r")


class TestWriteInputGuards(unittest.TestCase):
    """不需要真 PTY 的参数/状态校验（不碰 fd，故不分平台）。"""

    def setUp(self):
        self.mgr = T.TerminalManager()
        sess = T._TerminalSession("dead", pid=-1, master_fd=-1, cols=80, rows=24)
        sess.exited = True
        self.mgr._sessions["dead"] = sess

    def test_missing_term_id(self):
        r = self.mgr.write_input("  ", "x")
        self.assertFalse(r["ok"])
        self.assertIn("term_id", r["error"])

    def test_empty_data(self):
        r = self.mgr.write_input("t1", "")
        self.assertFalse(r["ok"])
        self.assertIn("data", r["error"])

    def test_unknown_terminal(self):
        r = self.mgr.write_input("nope", "x\n")
        self.assertFalse(r["ok"])
        self.assertFalse(r["alive"])
        self.assertIn("not found", r["error"])

    def test_exited_terminal_says_exited(self):
        r = self.mgr.write_input("dead", "x\n")
        self.assertFalse(r["ok"])
        self.assertFalse(r["alive"])
        self.assertIn("exited", r["error"])

    def test_oversized_payload_rejected(self):
        r = self.mgr.write_input("t1", "x" * (T._INPUT_MAX_BYTES + 1))
        self.assertFalse(r["ok"])
        self.assertIn("too large", r["error"])


@unittest.skipUnless(_IS_POSIX, "POSIX pty only")
class TestWriteInputBlocking(unittest.TestCase):
    """没人读 stdin 时不能把工作线程卡死：写不动就超时返回 partial，不无限阻塞。"""

    def test_full_buffer_times_out_instead_of_hanging(self):
        """tty 输入缓冲写满（~1KB）且无人读 → 超时返回 partial，而不是卡在 os.write 上。

        必须把 slave 置 raw：**canonical 模式下行规程会把超出行缓冲的字节直接丢掉**（写照样
        "成功"），只有 raw 模式才会真的把缓冲填满、让写端撞上 EAGAIN——那才是本用例要验的路径。
        （前台程序在读原始输入时正是 raw，所以这也是真实场景。）
        """
        import time
        import tty

        mgr, sess, slave_fd = make_pty_manager("t9")
        self.addCleanup(lambda: [self._close(fd) for fd in (slave_fd, sess.master_fd)])
        tty.setraw(slave_fd)
        original = T._INPUT_WRITE_TIMEOUT_SEC
        T._INPUT_WRITE_TIMEOUT_SEC = 0.3
        try:
            started = time.time()
            last = None
            for _ in range(64):  # 单次受 _INPUT_MAX_BYTES 限制，连写到写不动为止
                last = mgr.write_input("t9", "x" * T._INPUT_MAX_BYTES)
                if not last["ok"]:
                    break
            elapsed = time.time() - started
        finally:
            T._INPUT_WRITE_TIMEOUT_SEC = original
        self.assertFalse(last["ok"], "缓冲写满后应报 partial write，而不是一直成功")
        self.assertIn("partial write", last["error"])
        self.assertGreater(last["bytes_written"], 0, "应写进去一部分再超时")
        self.assertLess(elapsed, 30, "写不动时必须超时返回，不能挂住线程")

    def test_master_fd_nonblock_restored_after_write(self):
        """写完必须把 O_NONBLOCK 还原：读线程与后续写共用同一个 open file description。

        只比对 O_NONBLOCK 这一位而不是整个 F_GETFL：Darwin 会在首次写后自己点亮
        ``FWASWRITTEN``(0x10000) 这类内核记账位，整值比对会假报失败。
        """
        import fcntl

        mgr, sess, slave_fd = make_pty_manager("t8")
        self.addCleanup(lambda: [self._close(fd) for fd in (slave_fd, sess.master_fd)])
        self.assertFalse(fcntl.fcntl(sess.master_fd, fcntl.F_GETFL) & os.O_NONBLOCK)
        r = mgr.write_input("t8", "echo hi\n")
        self.assertTrue(r["ok"], r)
        self.assertFalse(
            fcntl.fcntl(sess.master_fd, fcntl.F_GETFL) & os.O_NONBLOCK,
            "写完没还原 O_NONBLOCK：读线程会开始撞 EAGAIN",
        )

    @staticmethod
    def _close(fd):
        try:
            os.close(fd)
        except OSError:
            pass


if __name__ == "__main__":
    unittest.main()
