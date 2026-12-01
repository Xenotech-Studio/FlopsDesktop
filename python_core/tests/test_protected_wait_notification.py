import base64
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from python_core.client.srp_client import _aes_gcm_encrypt
from python_core.shared.config.errors import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


@pytest.mark.parametrize("phase", ["registered", "terminal"])
def test_protected_wait_notification_uses_current_bound_agent(phase):
    user_key = b"u" * 32
    agent_key = b"a" * 32
    session = SimpleNamespace(
        server_base_url="https://example.test", access_token="synthetic", device_id="device",
        k_user_base64=base64.b64encode(user_key).decode("ascii"),
    )
    wait_id = "xw_synthetic"
    binding = {"conversationId": "conv", "agentId": "agent", "origin": "https://shop.example.test",
               "phase": phase, "id": wait_id if phase == "terminal" else "request"}
    meta = {
        "id": "conv", "bound_agent_id": "agent", "encrypted": False,
        "agent_profile": {
            "agent_id": "agent", "encrypted": True,
            "k_agent_blob": base64.b64encode(_aes_gcm_encrypt(agent_key, user_key)).decode("ascii"),
        },
    }
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.store = Mock()
    service.store.load.return_value = session
    service.client_remote = Mock()
    service.client_remote.get_conversation_meta.return_value = meta
    service.client_remote.advance_protected_wait.return_value = {"state": "empty"}
    notification = {"title": "synthetic receipt", "agentText": "synthetic model input"}
    sealed = service.protected_wait_notification({**binding, "notification": notification}, seal=True)
    assert set(sealed) == {"ciphertext"}
    request = {**binding, **sealed, "waitId": wait_id}
    assert service.protected_wait_notification(request, seal=False) == {"notification": {"title": notification["title"]}}
    submitted = service.client_remote.advance_protected_wait.call_args.kwargs
    assert submitted["wait_id"] == wait_id
    assert submitted["receipt_key"] != agent_key
    assert len(submitted["receipt_key"]) == 32
    assert service.protected_wait_notification({**request, "id": "other"}, seal=False) == {"runState": "authorization_failed"}
    assert service.protected_wait_notification({**request, "origin": "https://other.test"}, seal=False) == {"runState": "authorization_failed"}
    for status in (429, 500):
        service.client_remote.advance_protected_wait.side_effect = RuntimeErrorResponse(status, "synthetic")
        assert service.protected_wait_notification(request, seal=False) == {
            "notification": {"title": notification["title"]}, "summaryPending": True,
        }
    service.client_remote.advance_protected_wait.side_effect = RuntimeErrorResponse(404, "synthetic")
    assert service.protected_wait_notification(request, seal=False) == {"runState": "authorization_failed"}
    service.client_remote.advance_protected_wait.side_effect = None
    service.client_remote.advance_protected_wait.return_value = {"state": "execution_failed"}
    assert service.protected_wait_notification(request, seal=False)["runState"] == "execution_failed"
    meta["bound_agent_id"] = "replacement"
    assert service.protected_wait_notification(request, seal=False) == {}
    assert service.protected_wait_notification({**binding, "notification": notification}, seal=True) == {}
    meta["bound_agent_id"] = "agent"
    meta["locked_reason"] = "fixture"
    assert service.protected_wait_notification({**binding, "notification": notification}, seal=True) == {}
    del meta["locked_reason"]
    session.k_user_base64 = None
    assert service.protected_wait_notification(request, seal=False) == {"summaryPending": True, "runState": "needs_unlock"}
    assert service.protected_wait_notification({**binding, "notification": notification}, seal=True) == {}
