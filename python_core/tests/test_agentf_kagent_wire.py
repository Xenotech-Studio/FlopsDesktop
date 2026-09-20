"""agentf 对加密 agent 必须附 K_agent wire，明文路径保持原样。"""

from __future__ import annotations

import base64
import io
import unittest
from contextlib import redirect_stderr
from types import SimpleNamespace
from unittest.mock import Mock, patch

from python_core.client.remote import ClientRemote
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


class TestAgentfWireHeaders(unittest.TestCase):
    @patch("python_core.client.remote.request_json")
    def test_get_agentf_includes_wire_header_when_provided(self, request_json: Mock) -> None:
        ClientRemote().get_agentf(
            base_url="https://example.test",
            access_token="token",
            device_id="device",
            file="bb/SOUL.md",
            k_agent_wire="wire-value",
        )
        self.assertEqual(
            request_json.call_args.kwargs["extra_headers"],
            {"X-Flops-Device-Id": "device", "X-Flops-K-Agent-Wire": "wire-value"},
        )

    @patch("python_core.client.remote.request_json")
    def test_set_agentf_keeps_plain_agent_headers_unchanged(self, request_json: Mock) -> None:
        ClientRemote().set_agentf(
            base_url="https://example.test",
            access_token="token",
            device_id="device",
            file="default/SOUL.md",
            content="plain text",
        )
        self.assertEqual(request_json.call_args.kwargs["extra_headers"], {"X-Flops-Device-Id": "device"})

    @patch("python_core.client.remote.request_json")
    def test_set_agentf_includes_wire_header_when_provided(self, request_json: Mock) -> None:
        ClientRemote().set_agentf(
            base_url="https://example.test",
            access_token="token",
            device_id="device",
            file="bb/MEMORY.md",
            content="encrypted text",
            k_agent_wire="wire-value",
        )
        self.assertEqual(
            request_json.call_args.kwargs["extra_headers"],
            {"X-Flops-Device-Id": "device", "X-Flops-K-Agent-Wire": "wire-value"},
        )


class _AgentfRemote:
    def __init__(self, profile: object) -> None:
        self.profile = profile
        self.calls: list[dict[str, object]] = []

    def get_agent_profile(self, **kwargs: object) -> object:
        self.calls.append({"method": "profile", **kwargs})
        return self.profile

    def get_agentf(self, **kwargs: object) -> dict[str, object]:
        self.calls.append({"method": "get_agentf", **kwargs})
        return {"content": "read", "file": kwargs["file"]}

    def set_agentf(self, **kwargs: object) -> dict[str, object]:
        self.calls.append({"method": "set_agentf", **kwargs})
        return {"content": kwargs["content"], "file": kwargs["file"]}


class TestRuntimeAgentfWire(unittest.TestCase):
    def setUp(self) -> None:
        self.session = SimpleNamespace(
            server_base_url="https://example.test",
            access_token="token",
            device_id="device",
            k_user_base64=base64.b64encode(b"k" * 32).decode("ascii"),
        )
        self.service = RuntimeService.__new__(RuntimeService)
        self.service._load_session_or_raise = lambda: self.session

    def test_encrypted_agent_derives_and_wraps_wire(self) -> None:
        remote = _AgentfRemote({"encrypted": True, "k_agent_blob": "blob"})
        self.service.client_remote = remote
        with (
            patch("python_core.client.srp_client.derive_kagent_from_blob", return_value=b"a" * 32) as derive,
            patch("python_core.client.srp_client.fetch_transport_pubkey", return_value="public-key") as fetch,
            patch("python_core.client.srp_client.wrap_kagent_for_wire", return_value="wire-value") as wrap,
        ):
            wire = self.service._build_agentf_kagent_wire(self.session, "bb/MEMORY.md")

        self.assertEqual(wire, "wire-value")
        self.assertEqual(remote.calls[0]["agent_id"], "bb")
        derive.assert_called_once_with("blob", b"k" * 32)
        fetch.assert_called_once_with("https://example.test", "device")
        wrap.assert_called_once_with(b"a" * 32, "public-key")

    def test_plain_agent_does_not_build_wire(self) -> None:
        remote = _AgentfRemote({"encrypted": False})
        self.service.client_remote = remote
        self.assertIsNone(self.service._build_agentf_kagent_wire(self.session, "default/SOUL.md"))

    def test_read_and_write_forward_wire(self) -> None:
        remote = _AgentfRemote({"encrypted": False})
        self.service.client_remote = remote
        self.service._build_agentf_kagent_wire = Mock(return_value="wire-value")

        self.service.get_agentf("bb/SOUL.md")
        self.service.set_agentf({"file": "bb/MEMORY.md", "content": "updated"})

        self.assertEqual(remote.calls[0]["k_agent_wire"], "wire-value")
        self.assertEqual(remote.calls[1]["k_agent_wire"], "wire-value")

    def test_wire_failure_is_logged_and_returned_as_error(self) -> None:
        remote = _AgentfRemote({"encrypted": True, "k_agent_blob": "blob"})
        self.service.client_remote = remote
        self.session.k_user_base64 = ""
        stderr = io.StringIO()
        with redirect_stderr(stderr), self.assertRaises(RuntimeErrorResponse) as raised:
            self.service._build_agentf_kagent_wire(self.session, "bb/SOUL.md")

        self.assertEqual(raised.exception.status_code, 502)
        self.assertIn("K_agent wire", raised.exception.detail)
        self.assertIn("[agentf]", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
