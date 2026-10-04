"""CLI 接入统一待决策出口（P1）。

此前 CLI 对四类人在回路的能力是 **0/4**：只把 safety 事件刷成一行 awaiting_confirmation，
零提交能力 —— 那一轮从 CLI 视角永远挂着。接上归一化出口后它四类都能自助：打印 prompt、
按 options 让用户选、POST 到 core 对应端点，**全程不写一行密码学代码**（needs 里的材料由
core 持 K_user 自己补，这正是把这层抽象出来的收益）。
"""
from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

_CLI = Path(__file__).resolve().parents[2] / "python_cli" / "flops_cli.py"


def _load_cli():
    sys.path.insert(0, str(_CLI.parent))
    spec = importlib.util.spec_from_file_location("flops_cli_under_test", _CLI)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


cli = _load_cli()


def _pd(kind: str, **over):
    base = {
        "sensitive_review": {
            "kind": "sensitive_review", "request_id": "rv1", "prompt": "高风险操作",
            "options": [{"value": "approve", "label": "允许执行"}, {"value": "reject", "label": "拒绝"}],
            "needs": [], "detail": {},
        },
        "ask_user_question": {
            "kind": "ask_user_question", "request_id": "", "prompt": "选个方案",
            "options": [{"value": "方案A", "label": "方案A"}],
            "needs": [], "detail": {"questions": [{"header": "H", "question": "用哪个？"}]},
        },
        "titles_authorization": {
            "kind": "titles_authorization", "request_id": "tr1", "prompt": "3 个加密标题",
            "options": [{"value": "approve", "label": "允许解密标题"}, {"value": "reject", "label": "拒绝"}],
            "needs": ["titles"],
            "detail": {"requester_conversation_id": "A", "target_ids": ["a", "b", "c"]},
        },
        "conversation_access": {
            "kind": "conversation_access", "request_id": "ar1", "prompt": "想读另一条对话",
            "options": [{"value": "approve", "label": "允许本次读取"}, {"value": "reject", "label": "拒绝"}],
            "needs": ["target_k_conv", "target_k_agent"],
            "detail": {"requester_conversation_id": "A", "target_conversation_id": "B",
                       "need_agent_key": True, "target_agent_id": "bb"},
        },
    }[kind]
    base.update(over)
    return base


class TestCorePathMapping(unittest.TestCase):
    def test_all_four_kinds_mapped(self):
        """四类都要有 core 端点映射（submit.path 是服务端路径，CLI 只跟 core 说话）。"""
        self.assertEqual(
            set(cli._DECISION_CORE_PATH),
            {"sensitive_review", "ask_user_question", "titles_authorization", "conversation_access"},
        )
        for v in cli._DECISION_CORE_PATH.values():
            self.assertTrue(v.startswith("/core/chat/"), v)


class TestPayloadShapes(unittest.TestCase):
    """载荷必须对上 core 四个决策方法读的键。"""

    def test_sensitive(self):
        b = cli._decision_payload(_pd("sensitive_review"), "c1", "approve")
        self.assertEqual(b, {"conversation_id": "c1", "review_id": "rv1", "decision": "approve"})

    def test_ask_wraps_free_text_into_answers(self):
        b = cli._decision_payload(_pd("ask_user_question"), "c1", "方案A")
        self.assertEqual(b["conversation_id"], "c1")
        self.assertEqual(b["answers"], [{"header": "H", "question": "用哪个？", "answer": "方案A"}])

    def test_titles(self):
        b = cli._decision_payload(_pd("titles_authorization"), "c1", "approve")
        self.assertEqual(b["request_id"], "tr1")
        self.assertEqual(b["requester_conversation_id"], "A")
        self.assertEqual(b["target_ids"], ["a", "b", "c"])

    def test_access_carries_agent_need(self):
        b = cli._decision_payload(_pd("conversation_access"), "c1", "approve")
        self.assertEqual(b["target_conversation_id"], "B")
        self.assertIs(b["need_agent_key"], True)
        self.assertEqual(b["target_agent_id"], "bb")

    def test_no_crypto_material_in_any_payload(self):
        """CLI 绝不自备密钥材料 —— 全部交给 core 补。"""
        for kind in cli._DECISION_CORE_PATH:
            b = cli._decision_payload(_pd(kind), "c1", "approve") or {}
            for leak in ("k_conv_wire", "k_agent_wire", "target_k_conv_wire",
                         "target_k_agent_wire", "titles"):
                self.assertNotIn(leak, b, f"{kind} 的 body 不该带 {leak}")

    def test_unknown_kind_returns_none(self):
        self.assertIsNone(cli._decision_payload({"kind": "nope"}, "c1", "approve"))


class TestHandleFlow(unittest.TestCase):
    def test_submits_chosen_option(self):
        sent = {}

        def _fake_request(path, method="GET", payload=None, timeout=120):
            sent.update({"path": path, "method": method, "payload": payload})
            return {}

        with (
            patch.object(cli, "fetch_pending_decision", return_value=_pd("conversation_access")),
            patch.object(cli, "_request", _fake_request),
            patch("builtins.input", return_value="1"),
        ):
            ok = cli.handle_pending_decision("c1")
        self.assertTrue(ok)
        self.assertEqual(sent["path"], "/core/chat/access/decision")
        self.assertEqual(sent["method"], "POST")
        self.assertEqual(sent["payload"]["decision"], "approve")

    def test_empty_input_skips_without_submitting(self):
        called = []
        with (
            patch.object(cli, "fetch_pending_decision", return_value=_pd("sensitive_review")),
            patch.object(cli, "_request", lambda *a, **k: called.append(1) or {}),
            patch("builtins.input", return_value=""),
        ):
            ok = cli.handle_pending_decision("c1")
        self.assertFalse(ok)
        self.assertEqual(called, [], "跳过时不该提交")

    def test_no_pending_is_noop(self):
        with patch.object(cli, "fetch_pending_decision", return_value=None):
            self.assertFalse(cli.handle_pending_decision("c1"))

    def test_unknown_kind_does_not_submit(self):
        called = []
        with (
            patch.object(cli, "fetch_pending_decision",
                         return_value={"kind": "future_thing", "prompt": "x"}),
            patch.object(cli, "_request", lambda *a, **k: called.append(1) or {}),
        ):
            self.assertFalse(cli.handle_pending_decision("c1"))
        self.assertEqual(called, [], "不认的 kind 要提示去图形端，不是乱提交")

    def test_http_error_reported_not_raised(self):
        import urllib.error

        def _boom(*a, **k):
            raise urllib.error.HTTPError("u", 400, "bad", {}, None)

        with (
            patch.object(cli, "fetch_pending_decision", return_value=_pd("sensitive_review")),
            patch.object(cli, "_request", _boom),
            patch("builtins.input", return_value="1"),
        ):
            self.assertFalse(cli.handle_pending_decision("c1"))


class TestStreamHookWired(unittest.TestCase):
    def test_three_events_marked_and_hook_present(self):
        src = _CLI.read_text(encoding="utf-8")
        for ev in ("safety_confirmation_required", "ask_user_question_required",
                   "tool_authorization_required"):
            self.assertIn(ev, src, f"{ev} 应被统一标成待决策")
        self.assertIn("handle_pending_decision(_cid_now)", src, "流收尾要接上决策处理")


if __name__ == "__main__":
    unittest.main(verbosity=2)
