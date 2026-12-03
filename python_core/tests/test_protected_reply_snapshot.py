import base64
import hashlib
import hmac
import json
from types import SimpleNamespace
from unittest.mock import Mock

from python_core.client import srp_client
from python_core.shared.config.errors import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


def test_protected_snapshot_opens_in_one_rpc_without_meta_and_fails_closed_on_key_revision(monkeypatch):
    session = SimpleNamespace(user_id="synthetic-owner", device_id="synthetic-device",
                              server_base_url="http://127.0.0.1:1", access_token="synthetic-token",
                              k_user_base64=base64.b64encode(b"u" * 32).decode())
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.client_remote = SimpleNamespace(get_conversation_meta=Mock(side_effect=AssertionError("large meta read")))
    key = b"a" * 32
    monkeypatch.setattr(srp_client, "derive_kagent_from_blob", lambda *_: key)
    scope = {"account_id": session.user_id, "conversation_id": "synthetic-conversation",
             "agent_id": "synthetic-agent", "binding_revision": "binding", "agent_key_revision": "revision",
             "source_run_id": "run", "source_message_id": "message", "source_message_version": 1}

    def canonical(value):
        return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), sort_keys=True).encode()

    def sealed(purpose, identifier, payload):
        purpose_key = hmac.digest(key, b"flops:protected-reply:v1\0" + canonical([scope, purpose]), hashlib.sha256)
        body = canonical({"scope": scope, "purpose": purpose, "turn_id": identifier, "payload": payload})
        return base64.b64encode(srp_client._aes_gcm_encrypt(body, purpose_key)).decode()

    binding = {"id": scope["conversation_id"], "encrypted": False,
               "bound_agent_id": scope["agent_id"], "agent_binding_revision": "binding",
               "agent_profile": {"encrypted": True, "agent_id": scope["agent_id"], "k_agent_blob": "fixture",
                                 "key_revision": "revision"}}
    offer = {"scope": scope, "options_id": "run", "expires_at": 9999999999,
             "ciphertext": sealed("options", "run", ["Continue"])}
    history = [{"scope": scope, "purpose": "assistant-result", "turn_id": "turn",
                "ciphertext": sealed("assistant-result", "turn", {"text": "Synthetic reply"})}]
    request = Mock(return_value={"binding": binding, "offer": offer, "history": history})
    monkeypatch.setattr("python_core.shared.http.request_json", request)
    payload = {"conversation_id": scope["conversation_id"], "operation": "snapshot"}

    found = service.protected_reply(payload)
    assert found["offer"]["options"] == ["Continue"]
    assert found["messages"] == [{"turn_id": "turn", "role": "assistant", "text": "Synthetic reply"}]
    assert request.call_count == 1 and request.call_args.kwargs["path"].endswith("/protected-replies/snapshot")
    service.client_remote.get_conversation_meta.assert_not_called()

    binding["agent_profile"]["key_revision"] = "rotated"
    revoked = service.protected_reply(payload)
    assert revoked["offer"] is None and revoked["messages"] == []
    service.client_remote.get_conversation_meta.assert_not_called()

    request.reset_mock()
    binding["agent_profile"]["key_revision"] = "revision"
    request.side_effect = [RuntimeErrorResponse(404, "Not Found"), offer, history]
    service.client_remote.get_conversation_meta = Mock(return_value=binding)
    fallback = service.protected_reply(payload)
    assert fallback["legacy"] and fallback["offer"]["options"] == ["Continue"]
    assert service.client_remote.get_conversation_meta.call_count == 2

    # A concurrent protected run can hide the offer while the binding remains current.
    receipt = {"state": "busy", "turn_id": "turn"}
    request.side_effect = [{"binding": binding, "offer": None}, receipt]
    monkeypatch.setattr(srp_client, "fetch_transport_pubkey", lambda *_: b"test-public-key")
    monkeypatch.setattr(srp_client, "wrap_kagent_for_wire", lambda *_: "wrapped")
    retry = {**payload, "operation": "submit", "scope": scope, "options_id": "run",
             "turn_id": "turn", "text": "Continue"}
    assert service.protected_reply(retry) == receipt
    post = request.call_args.kwargs
    assert post["method"] == "POST"
    assert post["payload"]["turn_id"] == "turn"
    assert "text" not in post["payload"]
    purpose_key = hmac.digest(key, b"flops:protected-reply:v1\0" +
                              canonical([scope, "edited-input"]), hashlib.sha256)
    opened = json.loads(srp_client._aes_gcm_decrypt(base64.b64decode(post["payload"]["ciphertext"]), purpose_key))
    assert opened["payload"] == {"text": "Continue", "options_id": "run"}

    request.reset_mock(side_effect=True)
    request.return_value = {"binding": binding, "offer": None}
    assert service.protected_reply({**retry, "scope": {**scope, "binding_revision": "old"}}) == {"state": "revoked"}
    assert request.call_count == 1
