"""File previews retain line coverage without changing ordinary byte windows."""
import os
from pathlib import Path
import tempfile
import tracemalloc
import unittest
from unittest.mock import patch

from python_core.executor import run_summary as summary


class ReadTextPreviewTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'images.txt'

    def test_colmap_47_long_lines(self):
        self.path.write_bytes(b'\n'.join(
            f'{i:04d} '.encode() + b'1.25 2.50 -1 ' * 10900 for i in range(47)
        ))
        content, truncated, lines = summary.safe_read_text_head_tail(self.path)
        self.assertTrue(truncated)
        self.assertEqual(lines, 47)
        self.assertEqual(len(content.splitlines()), 47)
        self.assertEqual(content.count('已截断）'), 47)
        for i, line in enumerate(content.splitlines()):
            self.assertIn(f'{i:04d} ', line)
        self.assertLess(len(content.encode()), 200_000)

    def test_ordinary_files_exact_legacy_result(self):
        for raw in (b'', b'hello\nworld', b'a\r\nb\r\n',
                    b'x' * 2000, '中文\n'.encode() * 10000,
                    b'bad\xff\xfe\n' * 40000,
                    b''.join(f'{i:05d} ordinary log entry\n'.encode() for i in range(10000))):
            self.path.write_bytes(raw)
            for budget in (0, 1, 19, 200_000):
                with self.subTest(size=len(raw), budget=budget):
                    self.assertEqual(summary.safe_read_text_head_tail(self.path, budget),
                                     summary._read_text_head_tail_legacy(self.path, budget))

    def test_long_lines_in_head_and_tail(self):
        self.path.write_bytes(b'\n'.join(
            f'{i:04d} '.encode() + b'x' * 120000 for i in range(180)))
        content, truncated, lines = summary.safe_read_text_head_tail(self.path)
        self.assertTrue(truncated)
        self.assertEqual(lines, 180)
        self.assertIn('0000 ', content)
        self.assertIn('0179 ', content)
        self.assertGreater(content.count('已截断）'), 90)
        self.assertIn('中间已省略', content)

    def test_utf8_chunk_boundary_and_crlf(self):
        self.path.write_bytes(('界' * 30000 + '\r\n' + '尾' * 2001).encode())
        content, truncated, lines = summary.safe_read_text_head_tail(self.path)
        self.assertTrue(truncated)
        self.assertEqual(lines, 2)
        self.assertIn('本行共 30000 字符', content)
        self.assertIn('本行共 2001 字符', content)
        self.assertIn('）\r\n', content)
        self.assertEqual(content.count('界'), 2000)
        self.assertEqual(content.count('尾'), 2000)

    def test_custom_threshold_and_small_long_line(self):
        self.path.write_bytes(b'abcdef\nlast')
        content, truncated, lines = summary.safe_read_text_head_tail(self.path, max_line_chars=5)
        self.assertTrue(truncated)
        self.assertEqual(lines, 2)
        self.assertIn('abcde  … （本行共 6 字符，已截断）\nlast', content)

    @unittest.skipUnless(os.environ.get('FLOPS_TEST_4GB'), 'opt-in 4 GiB streaming check')
    def test_four_gib_single_line_bounded_memory(self):
        with self.path.open('wb') as fh:
            fh.truncate(4 * 1024**3)
        tracemalloc.start()
        try:
            with patch.object(Path, 'read_bytes', side_effect=AssertionError('whole-file read')):
                content, truncated, lines = summary.safe_read_text_head_tail(self.path)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        self.assertTrue(truncated)
        self.assertEqual(lines, 1)
        self.assertIn('4294967296 字符', content)
        self.assertLess(peak, 8 * 1024**2)
        print(f'4 GiB single-line preview: peak Python allocation {peak:,} bytes')


if __name__ == '__main__':
    unittest.main()
