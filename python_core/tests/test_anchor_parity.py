"""客户端 / 执行端**规范化口径一致性**测试。

终端引用的 ``mode="around"`` 全靠内容锚点：客户端（``src/lib/cocoderTerminalRefs.js`` 的
``normalizeTerminalText``）算 sha256，执行端（``executor/terminal_text.normalize_text`` +
``decode_scrollback``）按同一口径回找。两份规范化各写各的，一旦漂移**不会报错**——只会让
锚点永远匹配不上、静默退化成「返回尾部」，模型看错地方还以为看的是用户指的那段。

所以这里做一次真·跨语言比对：JS 侧把样本的规范化结果写进 ``_anchor_parity.json``
（由 ``node scripts/test-terminal-refs.js`` 生成），Python 侧逐条断言一致。

样本文件缺失时跳过（而不是失败）：只跑 Python 的场景不该被 Node 侧的产物卡住；
CI/本地完整跑法是先 ``node scripts/test-terminal-refs.js`` 再跑本测试。
"""

from __future__ import annotations

import hashlib
import json
import pathlib
import unittest

from python_core.executor.terminal_text import normalize_text

_FIXTURE = pathlib.Path(__file__).resolve().parent / "_anchor_parity.json"


@unittest.skipUnless(_FIXTURE.exists(), f"缺 {_FIXTURE.name}：先跑 node scripts/test-terminal-refs.js")
class TestAnchorParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.samples = json.loads(_FIXTURE.read_text(encoding="utf-8"))

    def test_fixture_non_trivial(self):
        self.assertGreaterEqual(len(self.samples), 5)

    def test_normalization_matches_js(self):
        for s in self.samples:
            with self.subTest(input=s["input"]):
                self.assertEqual(normalize_text(s["input"]), s["normalized"])

    def test_sha256_matches_js(self):
        for s in self.samples:
            with self.subTest(input=s["input"]):
                digest = hashlib.sha256(normalize_text(s["input"]).encode("utf-8")).hexdigest()
                self.assertEqual(digest, s["sha256"])


if __name__ == "__main__":
    unittest.main()
