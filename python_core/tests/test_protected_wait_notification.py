import base64
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from python_core.client.srp_client import _aes_gcm_encrypt
from python_core.shared.service.runtime_service import RuntimeService


@pytest.mark.parametrize("phase", ["registered", "terminal"])
def test_protected_wait_notification_uses_current_bound_agent(phase):
    user_key = b"u" * 32
    agent_key = b"a" * 32
    session = SimpleNamespace(
        server_base_url="https://example.test", access_token="synthetic", device_id="device",
        k_user_base64=base64.b64encode(user_key).decode("ascii"),
    )
    binding = {"conversationId": "conv", "agentId": "agent", "origin": "https://shop.example.test",
               "phase": phase, "id": "receipt"}
    meta = {
        "id": "conv", "bound_agent_id": "agent", "encrypted": False,
        "agent_profile": {
            "agent_id": "agent", "encrypted": True,
            "k_agent_blob": base64.b64encode(_aes_gcm_encrypt(agent_key, user_key)).decode("ascii"),
        },
    }
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.client_remote = Mock()
    service.client_remote.get_conversation_meta.return_value = meta
    notification = {"title": "synthetic receipt", "agentText": "synthetic model input"}
    sealed = service.protected_wait_notification({**binding, "notification": notification}, seal=True)
    assert set(sealed) == {"ciphertext"}
    request = {**binding, **sealed}
    assert service.protected_wait_notification(request, seal=False) == {"notification": {"title": notification["title"]}}
    assert service.protected_wait_notification({**request, "id": "other"}, seal=False) == {}
    assert service.protected_wait_notification({**request, "origin": "https://other.test"}, seal=False) == {}
    meta["bound_agent_id"] = "replacement"
    assert service.protected_wait_notification(request, seal=False) == {}
    meta["bound_agent_id"] = "agent"
    session.k_user_base64 = None
    assert service.protected_wait_notification(request, seal=False) == {}
    assert service.protected_wait_notification({**binding, "notification": notification}, seal=True) == {}
