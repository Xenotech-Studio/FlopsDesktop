"""``executor/terminal_text.py`` 的单元测试。

被测模块是纯函数、零依赖，这里**绕过 ``python_core.executor.__init__``** 直接按文件路径加载
（那个 __init__ 会拉起 remote/cursor_cli 等一串重依赖，跑个文本解码测试没必要付这个代价，
顺带也把「terminal_text 必须保持零依赖」这条约束钉死——一旦有人给它加了 import，这里就红）。

跑法（FlopsDesktop 根目录）::

    python3 -m unittest python_core.tests.test_terminal_text -v
"""

from __future__ import annotations

import importlib.util
import pathlib
import unittest

_MOD_PATH = pathlib.Path(__file__).resolve().parent.parent / "executor" / "terminal_text.py"
_spec = importlib.util.spec_from_file_location("_terminal_text_under_test", _MOD_PATH)
tt = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(tt)

ESC = "\x1b"
ALT = tt.ALT_SCREEN_PLACEHOLDER


def dec(s) -> list:
    return tt.decode_scrollback(s.encode("utf-8") if isinstance(s, str) else s)


class TestPlainText(unittest.TestCase):
    def test_empty(self):
        self.assertEqual(tt.decode_scrollback(b""), [])
        self.assertEqual(tt.decode_scrollback(bytearray()), [])

    def test_simple_lines(self):
        self.assertEqual(dec("a\nb\nc"), ["a", "b", "c"])

    def test_trailing_newline_does_not_add_empty_line(self):
        self.assertEqual(dec("a\nb\n"), ["a", "b"])

    def test_interior_blank_lines_preserved(self):
        self.assertEqual(dec("a\n\n\nb\n"), ["a", "", "", "b"])

    def test_each_line_rstripped(self):
        self.assertEqual(dec("a   \nb\t\n"), ["a", "b"])

    def test_crlf(self):
        # \r 紧跟 \n：光标回列 0 后立刻换行，等价于纯 \n
        self.assertEqual(dec("a\r\nb\r\n"), ["a", "b"])


class TestEscapeStripping(unittest.TestCase):
    def test_sgr_color(self):
        self.assertEqual(dec(f"{ESC}[32mgreen{ESC}[0m done\n"), ["green done"])

    def test_cursor_and_erase_csi(self):
        self.assertEqual(dec(f"{ESC}[2J{ESC}[H hello{ESC}[K\n"), [" hello"])

    def test_csi_with_private_params(self):
        self.assertEqual(dec(f"{ESC}[?25lhidden{ESC}[?25h\n"), ["hidden"])

    def test_osc_title_bel_terminated(self):
        self.assertEqual(dec(f"{ESC}]0;my title\x07prompt$ \n"), ["prompt$"])

    def test_osc_st_terminated(self):
        self.assertEqual(dec(f"{ESC}]2;title{ESC}\\after\n"), ["after"])

    def test_osc_8_hyperlink(self):
        raw = f"{ESC}]8;;https://x.test\x07link text{ESC}]8;;\x07\n"
        self.assertEqual(dec(raw), ["link text"])

    def test_charset_select_three_bytes(self):
        self.assertEqual(dec(f"{ESC}(Bplain\n"), ["plain"])

    def test_two_byte_escapes(self):
        self.assertEqual(dec(f"{ESC}=app{ESC}>normal\n"), ["appnormal"])

    def test_dcs_sequence_dropped(self):
        self.assertEqual(dec(f"{ESC}Psome dcs payload{ESC}\\visible\n"), ["visible"])

    def test_lone_trailing_esc_dropped(self):
        self.assertEqual(dec(f"text{ESC}"), ["text"])

    def test_truncated_csi_at_buffer_end(self):
        # 环形缓冲可能砍在序列中间：不能把剩下的参数字节当正文吐出来
        self.assertEqual(dec(f"text\n{ESC}[38;5;"), ["text"])


class TestCarriageReturnOverwrite(unittest.TestCase):
    def test_progress_bar_collapses_to_last_version(self):
        raw = "Downloading  10%\rDownloading  50%\rDownloading 100%\n"
        self.assertEqual(dec(raw), ["Downloading 100%"])

    def test_shorter_overwrite_keeps_old_tail(self):
        # 真实终端语义：\r 只把光标拉回列 0，**不清行**，旧内容更长的尾巴仍在屏幕上
        self.assertEqual(dec("abcdefgh\rXYZ\n"), ["XYZabcdefgh"[:3] + "defgh"])

    def test_overwrite_then_erase_line_clears_tail(self):
        # 带 \x1b[K 的规矩写法：擦除到行尾。本模块不模拟 EL，故尾巴仍在——
        # 这是刻意的已知取舍，钉在测试里免得被当成 bug 悄悄"修"坏别的用例。
        self.assertEqual(dec(f"abcdefgh\rXYZ{ESC}[K\n"), ["XYZdefgh"])

    def test_multiple_lines_with_progress(self):
        raw = "start\n 1%\r 99%\rdone\nend\n"
        self.assertEqual(dec(raw), ["start", "done", "end"])

    def test_cr_at_line_start_is_noop(self):
        self.assertEqual(dec("\rhello\n"), ["hello"])


class TestBackspace(unittest.TestCase):
    def test_backspace_overwrites(self):
        self.assertEqual(dec("abc\bX\n"), ["abX"])

    def test_backspace_space_backspace_erases(self):
        self.assertEqual(dec("abc\b \b\n"), ["ab"])

    def test_backspace_at_col_zero_is_noop(self):
        self.assertEqual(dec("\b\babc\n"), ["abc"])

    def test_backspace_then_write_overwrites_in_place(self):
        # 退格只移动光标：hello（col=5）退 3 格到 col=2，写 'p' 覆盖第 3 个字符，后面的 'l''o' 仍在
        self.assertEqual(dec("hello\b\b\bp\n"), ["heplo"])


class TestTabs(unittest.TestCase):
    def test_tab_expands_to_next_stop(self):
        self.assertEqual(dec("ab\tcd\n"), ["ab      cd"])  # col 2 → 8

    def test_tab_at_stop_advances_full_width(self):
        self.assertEqual(dec("12345678\tX\n"), ["12345678        X"])  # col 8 → 16

    def test_tab_does_not_erase_existing_chars(self):
        # 制表只移动光标：\r 回列 0 后 tab 跳到列 8，原有的前 8 个字符应原样保留
        self.assertEqual(dec("ABCDEFGHIJ\r\tX\n"), ["ABCDEFGHXJ"])


class TestUtf8(unittest.TestCase):
    def test_multibyte_roundtrip(self):
        self.assertEqual(dec("中文测试\n"), ["中文测试"])

    def test_leading_continuation_bytes_trimmed(self):
        # 环形缓冲从一个 3 字节码点的中间起头：只丢掉开头那 2 个孤儿续字节（否则它们会解成
        # 开头的替换符），后面完整的码点必须原样保留
        raw = "中文".encode("utf-8")[1:] + b"ok\n"
        out = tt.decode_scrollback(raw)
        self.assertEqual(out, ["文ok"])
        self.assertNotIn("�", out[0])

    def test_invalid_byte_becomes_replacement_not_crash(self):
        out = tt.decode_scrollback(b"a\xffb\n")
        self.assertEqual(len(out), 1)
        self.assertTrue(out[0].startswith("a") and out[0].endswith("b"))

    def test_emoji(self):
        self.assertEqual(dec("done \U0001F600\n"), ["done \U0001F600"])


class TestAlternateScreen(unittest.TestCase):
    def test_vim_session_collapsed(self):
        raw = (
            "$ vim notes.txt\n"
            f"{ESC}[?1049h"
            f"{ESC}[2J{ESC}[1;1Hsome vim screen junk{ESC}[10;5Hmore junk"
            f"{ESC}[?1049l"
            "$ echo after\n"
            "after\n"
        )
        self.assertEqual(dec(raw), ["$ vim notes.txt", ALT, "$ echo after", "after"])

    def test_legacy_47_and_1047_recognized(self):
        for param in ("?47", "?1047"):
            raw = f"before\n{ESC}[{param}hJUNK{ESC}[{param}lafter\n"
            self.assertEqual(dec(raw), ["before", ALT, "after"], param)

    def test_consecutive_alt_regions_deduped(self):
        raw = (
            f"a\n{ESC}[?1049hX{ESC}[?1049l"
            f"{ESC}[?1049hY{ESC}[?1049l"
            "b\n"
        )
        self.assertEqual(dec(raw), ["a", ALT, "b"])

    def test_unterminated_alt_screen_swallows_rest(self):
        # 用户还停在 vim 里就来读 scrollback：后面全是屏幕指令，没有可还原的文本
        raw = f"$ vim x\n{ESC}[?1049h{ESC}[2Jscreen junk"
        self.assertEqual(dec(raw), ["$ vim x", ALT])

    def test_exit_without_enter_is_ignored(self):
        # 缓冲区从 vim 中途起头：只见到 1049l。不能因此把 depth 弄成负数、或吞掉后续正文
        raw = f"junk{ESC}[?1049lreal output\n"
        self.assertEqual(dec(raw), ["junkreal output"])


class TestNormalizeText(unittest.TestCase):
    def test_matches_decode_output_join(self):
        raw = f"{ESC}[32mline one   {ESC}[0m\nline two\t\n"
        decoded = "\n".join(tt.decode_scrollback(raw.encode("utf-8")))
        # 客户端选中的是渲染后的文本（无转义序列），但可能带尾随空格 / CRLF
        selected = "line one   \r\nline two\r\n"
        self.assertEqual(tt.normalize_text(selected), decoded)

    def test_empty(self):
        self.assertEqual(tt.normalize_text(""), "")
        self.assertEqual(tt.normalize_text("\n\n"), "")

    def test_strips_surrounding_blank_lines_only(self):
        self.assertEqual(tt.normalize_text("\na\n\nb\n\n"), "a\n\nb")


class TestPurity(unittest.TestCase):
    def test_module_has_no_third_party_imports(self):
        """terminal_text 必须保持零依赖（可在任意环境、任意上下文里安全 import）。"""
        src = _MOD_PATH.read_text(encoding="utf-8")
        allowed = {"from __future__ import annotations", "from typing import List"}
        for line in src.splitlines():
            s = line.strip()
            if s.startswith("import ") or s.startswith("from "):
                self.assertIn(s, allowed, f"terminal_text.py 出现了预期外的 import: {s}")


if __name__ == "__main__":
    unittest.main()
