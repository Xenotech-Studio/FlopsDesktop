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


def test_core_unifies_history_pagination_and_sse_wait_projection_and_rejects_stale_auth():
    user_key = b"u" * 32
    agent_key = b"a" * 32
    conv_key = b"c" * 32
    session = SimpleNamespace(
        user_id="user-1",
        server_base_url="https://example.test",
        access_token="tok-1",
        device_id="dev-1",
        k_user_base64=base64.b64encode(user_key).decode("ascii"),
    )
    meta = {
        "id": "conv-1",
        "bound_agent_id": "agent-1",
        "agent_binding_revision": "rev-1",
        "encrypted": False,
        "agent_profile": {
            "agent_id": "agent-1",
            "encrypted": True,
            "key_revision": "krev-1",
            "k_agent_blob": base64.b64encode(_aes_gcm_encrypt(agent_key, user_key)).decode("ascii"),
        },
    }
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.store = Mock()
    service.store.load.return_value = session
    service.client_remote = Mock()
    service.client_remote.get_conversation_meta.return_value = meta
    service._prime_conv_crypto_caches = Mock()
    service._refresh_fork_context_usage = Mock()
    service._resolve_kconv_for_conv = Mock(return_value=None)

    origin = "https://shop.example.test"
    binding = {
        "conversationId": "conv-1", "agentId": "agent-1",
        "origin": origin, "phase": "registered", "id": "req-1",
    }
    sealed = service.protected_wait_notification(
        {**binding, "notification": {
            "title": "导出订单完成", "subtitle": "共 42 条",
            "url": origin + "/orders/42", "agentText": "SECRET_AGENT_ONLY",
        }},
        seal=True,
    )
    assert "ciphertext" in sealed
    raw_event = {
        "kind": "external_wait",
        "phase": "registered",
        "wait_id": "xw_1",
        "notification_id": "xwait:xw_1:registered",
        "origin": origin,
        "notification_agent_id": "agent-1",
        "notification_agent_ciphertext": sealed["ciphertext"],
        "notification_conversation_id": "conv-1",
        "notification_binding_id": "req-1",
    }
    raw_msg = {"_msg_id": "task-event-xwait:xw_1:registered", "role": "user", "isMeta": True,
               "kind": "task_event", "task_event": raw_event, "content": "minimal"}

    # 1. get_conversation projects display fields and never leaks agentText
    service.client_remote.get_conversation.return_value = {**meta, "messages": [dict(raw_msg)]}
    got = service.get_conversation("conv-1")
    hist_proj = got["conversation"]["messages"][0]["task_event"]["core_projection"]
    assert hist_proj == {
        "v": 1, "state": "opened", "run_status": None,
        "notification": {"title": "导出订单完成", "subtitle": "共 42 条", "url": origin + "/orders/42"},
    }
    assert "SECRET_AGENT_ONLY" not in str(got)

    # 2. get_conversation_messages_before returns identical projection
    service.client_remote.get_conversation_messages_before.return_value = {"messages": [dict(raw_msg)]}
    older = service.get_conversation_messages_before("conv-1", 10, 20)
    assert older["messages"][0]["task_event"]["core_projection"] == hist_proj

    # 3. chat SSE stream returns identical projection for task_event
    sse_out = list(service._open_agent_run_events(
        session, "conv-1", iter([{"type": "task_event", "_msg_id": raw_msg["_msg_id"], "task_event": dict(raw_event)}]),
    ))
    assert sse_out[0]["task_event"]["core_projection"] == hist_proj

    # 4. Agent key rotation / binding revision mismatch refuses to unseal
    meta_rotated = {**meta, "agent_binding_revision": "rev-2"}
    service.client_remote.get_conversation.return_value = {**meta_rotated, "messages": [dict(raw_msg)]}
    rotated = service.get_conversation("conv-1")
    rot_proj = rotated["conversation"]["messages"][0]["task_event"]["core_projection"]
    assert rot_proj == {"v": 1, "state": "authorization_failed", "run_status": "authorization_failed"}
    assert "导出订单完成" not in str(rotated)

    # 5. Revoked receipt status from server refuses to unseal
    revoked_msg = {**raw_msg, "task_event": {**raw_event, "protected_run_status": "authorization_failed"}}
    service.client_remote.get_conversation.return_value = {**meta, "messages": [revoked_msg]}
    revoked = service.get_conversation("conv-1")
    assert revoked["conversation"]["messages"][0]["task_event"]["core_projection"]["state"] == "authorization_failed"
    assert "导出订单完成" not in str(revoked)

    # 6. Lock / missing key refuses to unseal and reports needs_unlock
    locked_session = SimpleNamespace(**{**session.__dict__, "k_user_base64": ""})
    service._load_session_or_raise.return_value = locked_session
    service.store.load.return_value = locked_session
    service.client_remote.get_conversation.return_value = {**meta, "messages": [dict(raw_msg)]}
    locked = service.get_conversation("conv-1")
    assert locked["conversation"]["messages"][0]["task_event"]["core_projection"] == {
        "v": 1, "state": "needs_unlock", "run_status": "needs_unlock",
    }
    assert "导出订单完成" not in str(locked)

    # 7. In-flight late response rejected when auth epoch bumps mid-fetch (rebind / logout)
    service._load_session_or_raise.return_value = session
    service.store.load.return_value = session
    def slow_get_conversation(**_kw):
        service._bump_auth_epoch(clear_caches=False)
        return {**meta, "messages": [dict(raw_msg)]}
    service.client_remote.get_conversation.side_effect = slow_get_conversation
    late = service.get_conversation("conv-1")
    assert late["conversation"]["messages"][0]["task_event"]["core_projection"]["state"] == "needs_unlock"
    assert "导出订单完成" not in str(late)
    service.client_remote.get_conversation.side_effect = None

    # 8. Encrypted conversation notification_ciphertext projects uniformly via Core (K_conv)
    import json
    conv_blob = base64.b64encode(_aes_gcm_encrypt(json.dumps({
        "conversationId": "conv-enc", "origin": origin, "phase": "terminal", "id": "xw_enc",
        "notification": {"title": "加密会话完成", "agentText": "ENC_AGENT_ONLY"},
    }).encode("utf-8"), conv_key)).decode("ascii")
    enc_event = {
        "kind": "external_wait", "phase": "terminal", "wait_id": "xw_enc",
        "notification_id": "xwait:xw_enc:terminal", "origin": origin,
        "notification_ciphertext": conv_blob, "notification_conversation_id": "conv-enc",
        "notification_binding_id": "xw_enc",
    }
    service._resolve_kconv_for_conv = Mock(return_value=conv_key)
    sse_enc = list(service._open_agent_run_events(
        session, "conv-enc", iter([{"type": "task_event", "task_event": dict(enc_event)}]),
    ))
    assert sse_enc[0]["task_event"]["core_projection"] == {
        "v": 1, "state": "opened", "notification": {"title": "加密会话完成"}, "run_status": None,
    }
    assert "ENC_AGENT_ONLY" not in str(sse_enc)


def test_open_agent_run_events_recovers_after_transient_meta_error():
    """Transient get_conversation_meta failures must not permanently poison SSE wait projection."""
    user_key = b"u" * 32
    agent_key = b"a" * 32
    session = SimpleNamespace(
        user_id="u1", server_base_url="https://example.test", access_token="synthetic",
        device_id="device", k_user_base64=base64.b64encode(user_key).decode("ascii"),
    )
    meta = {
        "id": "conv-flaky", "bound_agent_id": "agent", "encrypted": False,
        "agent_binding_revision": "rev-1",
        "agent_profile": {
            "agent_id": "agent", "encrypted": True, "key_revision": "krev-1",
            "k_agent_blob": base64.b64encode(_aes_gcm_encrypt(agent_key, user_key)).decode("ascii"),
        },
    }
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.store = Mock()
    service.store.load.return_value = session
    service.client_remote = Mock()
    service.client_remote.get_conversation_meta.return_value = meta
    binding = {
        "conversationId": "conv-flaky", "agentId": "agent",
        "origin": "https://shop.example.test", "phase": "registered", "id": "req-flaky",
    }
    sealed = service.protected_wait_notification(
        {**binding, "notification": {"title": "FLAKY_RECOVERED_TITLE", "agentText": "SECRET_ONLY"}},
        seal=True,
    )
    calls = {"n": 0}

    def flaky_meta(**_kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("transient network blip")
        return meta

    service.client_remote.get_conversation_meta.side_effect = flaky_meta
    te = {
        "kind": "external_wait", "phase": "registered", "wait_id": "xw_flaky",
        "notification_id": "xwait:xw_flaky:registered", "origin": "https://shop.example.test",
        "notification_agent_id": "agent", "notification_agent_ciphertext": sealed["ciphertext"],
        "notification_conversation_id": "conv-flaky", "notification_binding_id": "req-flaky",
    }
    events = list(service._open_agent_run_events(
        session, "conv-flaky",
        iter([
            {"type": "task_event", "_msg_id": "task-event-1", "task_event": dict(te)},
            {"type": "task_event", "_msg_id": "task-event-2", "task_event": dict(te)},
        ]),
    ))
    assert calls["n"] == 2
    assert events[0]["task_event"]["core_projection"]["state"] == "authorization_failed"
    assert events[1]["task_event"]["core_projection"]["state"] == "opened"
    assert events[1]["task_event"]["core_projection"]["notification"]["title"] == "FLAKY_RECOVERED_TITLE"
    assert "SECRET_ONLY" not in str(events)
