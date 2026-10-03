"""跨对话授权时，Core 要解出**目标**侧 K_agent 并包成 target_k_agent_wire 上送。

缺这把钥时服务端自调用会撞 400「encrypted target requires k_agent_wire」→ 目标对话的 run
永不启动、消息躺在待发区。Core 是 Desktop 与 CLI 共用的密钥编排层（renderer/CLI 都不碰 K_user），
所以这条通路必须在 Core 里补齐，而不是只在某个前端里。

两档取钥：
  · 有目标对话 → 按对话解它 bound agent 的钥（_resolve_kagent_for_conv）
  · use_agent 档（只有 target_agent_id、还没有目标对话）→ 按 agent_id 直取（本测重点）
"""

from __future__ import annotations

import base64
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from python_core.client.remote import ClientRemote
from python_core.shared.service.runtime_service import RuntimeService


K_USER = b"k" * 32
K_AGENT = b"a" * 32


class _Remote:
    """只记调用、按需回 profile 的假 remote。"""

    def __init__(self, profile: object = None) -> None:
        self.profile = profile
        self.calls: list[dict] = []

    def get_agent_profile(self, **kw: object) -> object:
        self.calls.append({"m": "get_agent_profile", **kw})
        return self.profile

    def submit_conversation_access_decision(self, **kw: object) -> dict:
        self.calls.append({"m": "decision", **kw})
        return {"ok": True}


def _service(remote: _Remote, k_user: bytes | None = K_USER) -> tuple[RuntimeService, object]:
    session = SimpleNamespace(
        server_base_url="https://example.test",
        access_token="token",
        device_id="device",
        k_user_base64=(base64.b64encode(k_user).decode("ascii") if k_user else ""),
    )
    svc = RuntimeService.__new__(RuntimeService)
    svc._load_session_or_raise = lambda: session  # type: ignore[method-assign]
    svc.client_remote = remote  # type: ignore[assignment]
    return svc, session


# ── remote 层：形参 → body ─────────────────────────────────────────────────────

class TestRemoteCarriesTargetAgentWire(unittest.TestCase):
    @patch("python_core.client.remote.request_json")
    def test_target_kagent_becomes_wire(self, request_json: Mock) -> None:
        with (
            patch("python_core.client.srp_client.fetch_transport_pubkey", return_value="PEM"),
            patch("python_core.client.srp_client.wrap_kconv_for_wire", return_value="conv-wire"),
            patch("python_core.client.srp_client.wrap_kagent_for_wire", return_value="agent-wire"),
        ):
            ClientRemote().submit_conversation_access_decision(
                base_url="https://example.test", access_token="t", device_id="d",
                requester_conversation_id="A", request_id="r1", decision="approve",
                target_conversation_id="B",
                target_kconv_bytes=b"c" * 32,
                target_kagent_bytes=K_AGENT,
            )
        body = request_json.call_args.kwargs["payload"]
        self.assertEqual(body["target_k_conv_wire"], "conv-wire")
        self.assertEqual(body["target_k_agent_wire"], "agent-wire", "目标 K_agent 必须进 body")

    @patch("python_core.client.remote.request_json")
    def test_without_target_kagent_body_has_no_agent_wire(self, request_json: Mock) -> None:
        """不传就不带 —— 同 agent 的常见情形服务端自己能取，别无谓上送（无回归）。"""
        with (
            patch("python_core.client.srp_client.fetch_transport_pubkey", return_value="PEM"),
            patch("python_core.client.srp_client.wrap_kconv_for_wire", return_value="conv-wire"),
        ):
            ClientRemote().submit_conversation_access_decision(
                base_url="https://example.test", access_token="t", device_id="d",
                requester_conversation_id="A", request_id="r1", decision="approve",
                target_conversation_id="B", target_kconv_bytes=b"c" * 32,
            )
        self.assertNotIn("target_k_agent_wire", request_json.call_args.kwargs["payload"])

    @patch("python_core.client.remote.request_json")
    def test_agent_only_authorization_needs_no_conv_key(self, request_json: Mock) -> None:
        """use_agent 档：只有 agent 钥、没有目标对话 K_conv，也要能发出去。"""
        with (
            patch("python_core.client.srp_client.fetch_transport_pubkey", return_value="PEM"),
            patch("python_core.client.srp_client.wrap_kagent_for_wire", return_value="agent-wire"),
        ):
            ClientRemote().submit_conversation_access_decision(
                base_url="https://example.test", access_token="t", device_id="d",
                requester_conversation_id="A", request_id="r1", decision="approve",
                target_conversation_id="", target_kagent_bytes=K_AGENT,
            )
        body = request_json.call_args.kwargs["payload"]
        self.assertEqual(body["target_k_agent_wire"], "agent-wire")
        self.assertNotIn("target_k_conv_wire", body)


# ── 按 agent_id 直取（use_agent 档的取钥通路）─────────────────────────────────

class TestResolveKAgentByAgentId(unittest.TestCase):
    def test_cache_hit_skips_network(self) -> None:
        remote = _Remote()
        svc, session = _service(remote)
        with patch("python_core.client.srp_client.get_cached_kagent", return_value=K_AGENT):
            got = svc._resolve_kagent_by_agent_id(session, "bb")
        self.assertEqual(got, K_AGENT)
        self.assertEqual(remote.calls, [], "缓存命中不该再拉 profile")

    def test_cache_miss_fetches_profile_and_derives(self) -> None:
        remote = _Remote({"encrypted": True, "k_agent_blob": "blob"})
        svc, session = _service(remote)
        with (
            patch("python_core.client.srp_client.get_cached_kagent", return_value=None),
            patch("python_core.client.srp_client.derive_kagent_from_blob", return_value=K_AGENT) as derive,
            patch("python_core.client.srp_client.set_cached_kagent") as setc,
        ):
            got = svc._resolve_kagent_by_agent_id(session, "bb")
        self.assertEqual(got, K_AGENT)
        self.assertEqual(remote.calls[0]["agent_id"], "bb")
        derive.assert_called_once_with("blob", K_USER)
        setc.assert_called_once_with("bb", K_AGENT)

    def test_plain_agent_returns_none(self) -> None:
        remote = _Remote({"encrypted": False})
        svc, session = _service(remote)
        with patch("python_core.client.srp_client.get_cached_kagent", return_value=None):
            self.assertIsNone(svc._resolve_kagent_by_agent_id(session, "default"))

    def test_missing_kuser_returns_none(self) -> None:
        remote = _Remote({"encrypted": True, "k_agent_blob": "blob"})
        svc, session = _service(remote, k_user=None)
        with patch("python_core.client.srp_client.get_cached_kagent", return_value=None):
            self.assertIsNone(svc._resolve_kagent_by_agent_id(session, "bb"))
        self.assertEqual(remote.calls, [], "没有 K_user 就别白拉 profile")

    def test_blank_agent_id_returns_none(self) -> None:
        svc, session = _service(_Remote())
        self.assertIsNone(svc._resolve_kagent_by_agent_id(session, "   "))


# ── 决策入口：need_agent_key 驱动取钥并传下去 ─────────────────────────────────

class TestDecisionResolvesTargetKAgent(unittest.TestCase):
    def _run(self, payload: dict, *, by_id=None, by_conv=None) -> dict:
        remote = _Remote()
        svc, _ = _service(remote)
        svc._resolve_kconv_for_conversation = Mock(return_value=b"c" * 32)  # type: ignore[method-assign]
        svc._resolve_kagent_for_conv = Mock(return_value=by_conv)  # type: ignore[method-assign]
        svc._resolve_kagent_by_agent_id = Mock(return_value=by_id)  # type: ignore[method-assign]
        with patch("python_core.client.srp_client.get_cached_kconv", return_value=None):
            svc.submit_conversation_access_decision(payload)
        return [c for c in remote.calls if c["m"] == "decision"][0]

    def test_use_agent_resolves_by_agent_id(self) -> None:
        """只有 target_agent_id（无目标对话）→ 走按 agent_id 直取。"""
        call = self._run(
            {"request_id": "r", "decision": "approve", "requester_conversation_id": "A",
             "target_conversation_id": "", "need_agent_key": True, "target_agent_id": "bb"},
            by_id=K_AGENT,
        )
        self.assertEqual(call["target_kagent_bytes"], K_AGENT)

    def test_with_target_conv_falls_back_to_by_conv(self) -> None:
        """给了目标对话但 agent_id 取不到 → 回落按对话解。"""
        call = self._run(
            {"request_id": "r", "decision": "approve", "requester_conversation_id": "A",
             "target_conversation_id": "B", "need_agent_key": True, "target_agent_id": ""},
            by_id=None, by_conv=K_AGENT,
        )
        self.assertEqual(call["target_kagent_bytes"], K_AGENT)

    def test_without_need_agent_key_does_not_resolve(self) -> None:
        """没要 agent 钥就别解（同 agent 常见情形服务端自取，不打扰本机）—— 无回归。"""
        call = self._run(
            {"request_id": "r", "decision": "approve", "requester_conversation_id": "A",
             "target_conversation_id": "B"},
            by_id=K_AGENT, by_conv=K_AGENT,
        )
        self.assertIsNone(call["target_kagent_bytes"])

    def test_unresolvable_still_submits_approve(self) -> None:
        """取不到 K_agent 也不拦授权：服务端已降级为受理 + 回包标 agent_key_missing。"""
        call = self._run(
            {"request_id": "r", "decision": "approve", "requester_conversation_id": "A",
             "target_conversation_id": "B", "need_agent_key": True, "target_agent_id": "bb"},
            by_id=None, by_conv=None,
        )
        self.assertEqual(call["decision"], "approve")
        self.assertIsNone(call["target_kagent_bytes"])

    def test_reject_resolves_nothing(self) -> None:
        call = self._run(
            {"request_id": "r", "decision": "reject", "requester_conversation_id": "A",
             "target_conversation_id": "B", "need_agent_key": True, "target_agent_id": "bb"},
            by_id=K_AGENT,
        )
        self.assertIsNone(call["target_kagent_bytes"])
        self.assertIsNone(call["target_kconv_bytes"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
