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


def test_core_backend_sealed_completion_key_and_unseal_for_conv_and_agent():
    from python_core.client.srp_client import _aes_gcm_encrypt, project_wait_task_event_local
    from python_core.client.wait_notification_hpke import seal_completion_notification
    from python_core.shared.service.runtime_service import RuntimeService

    user_key = b"\x55" * 32
    conv_key = b"\x66" * 32
    agent_key = b"\x77" * 32
    session = SimpleNamespace(
        user_id="user-hpke",
        server_base_url="https://flops.invalid",
        access_token="token",
        device_id="dev-hpke",
        k_user_base64=base64.b64encode(user_key).decode("ascii"),
    )
    origin = "https://shop.example.test"
    enc_meta = {
        "id": "conv-enc-be", "encrypted": True,
        "k_conv_blob": base64.b64encode(_aes_gcm_encrypt(conv_key, user_key)).decode("ascii"),
    }
    agent_meta = {
        "id": "conv-ag-be", "encrypted": False, "bound_agent_id": "agent-hpke",
        "agent_binding_revision": "bind-7",
        "agent_profile": {
            "agent_id": "agent-hpke", "encrypted": True, "key_revision": "kr-9",
            "k_agent_blob": base64.b64encode(_aes_gcm_encrypt(agent_key, user_key)).decode("ascii"),
        },
    }
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = Mock(return_value=session)
    service.store = Mock()
    service.store.load.return_value = session
    service.client_remote = Mock()

    # 1. Encrypted conversation completion key + HPKE seal + Core unseal
    service.client_remote.get_conversation_meta.return_value = enc_meta
    created_conv = service.create_wait_completion_key({
        "conversationId": "conv-enc-be", "origin": origin, "requestId": "req-conv-1",
    })
    assert "pubkey" in created_conv and "key_ciphertext" in created_conv
    sealed_conv = seal_completion_notification(
        pubkey_b64url=created_conv["pubkey"],
        wait_id="xw_" + "1" * 32,
        origin=origin,
        completion_id="cid-conv",
        outcome="succeeded",
        result_ref="ref-conv",
        notification={
            "title": "加密会话动态完成",
            "subtitle": "用时 12 秒",
            "agentText": "ONLY_FOR_AGENT_CONV",
            "url": origin + "/ok",
        },
    )
    ev_conv = {
        "kind": "external_wait", "phase": "terminal", "wait_id": "xw_" + "1" * 32,
        "state": "succeeded", "outcome": "succeeded", "result_ref": "ref-conv",
        "completion_id": "cid-conv", "origin": origin,
        "notification_conversation_id": "conv-enc-be", "notification_binding_id": "req-conv-1",
        "notification_sealed": {**sealed_conv, "pubkey": created_conv["pubkey"]},
        "notification_key_ciphertext": created_conv["key_ciphertext"],
    }
    proj_conv = project_wait_task_event_local(
        ev_conv, conversation_id="conv-enc-be", user_id="user-hpke",
        k_conv=conv_key, locked=False, has_user_key=True,
    )
    assert proj_conv["core_projection"] == {
        "v": 1, "state": "opened",
        "notification": {"title": "加密会话动态完成", "subtitle": "用时 12 秒", "url": origin + "/ok"},
        "run_status": None,
    }
    assert "ONLY_FOR_AGENT_CONV" not in str(proj_conv)
    # Locked / key loss / tampered outcome / revoked all fail closed
    assert project_wait_task_event_local(
        ev_conv, conversation_id="conv-enc-be", user_id="user-hpke",
        k_conv=None, locked=True, has_user_key=False,
    )["core_projection"]["state"] == "needs_unlock"
    assert project_wait_task_event_local(
        ev_conv, conversation_id="conv-enc-be", user_id="user-hpke",
        k_conv=b"\x99" * 32, locked=False, has_user_key=True,
    )["core_projection"]["state"] == "unavailable"
    assert project_wait_task_event_local(
        {**ev_conv, "outcome": "failed"}, conversation_id="conv-enc-be", user_id="user-hpke",
        k_conv=conv_key, locked=False, has_user_key=True,
    )["core_projection"]["state"] == "unavailable"
    assert project_wait_task_event_local(
        {**ev_conv, "protected_run_status": "notification_revoked"}, conversation_id="conv-enc-be",
        user_id="user-hpke", k_conv=conv_key, locked=False, has_user_key=True,
    )["core_projection"]["state"] == "unavailable"

    # 2. Bound encrypted Agent completion key + HPKE seal + Core unseal + rebind/rotation rejection
    service.client_remote.get_conversation_meta.return_value = agent_meta
    created_ag = service.create_wait_completion_key({
        "conversationId": "conv-ag-be", "origin": origin, "requestId": "req-ag-1", "agentId": "agent-hpke",
    })
    assert "pubkey" in created_ag and "key_ciphertext" in created_ag
    sealed_ag = seal_completion_notification(
        pubkey_b64url=created_ag["pubkey"],
        wait_id="xw_" + "2" * 32,
        origin=origin,
        completion_id="cid-ag",
        outcome="failed",
        result_ref="ref-ag",
        notification={
            "title": "加密Agent动态失败",
            "subtitle": "提前结束失败演示",
            "agentText": "ONLY_FOR_AGENT_PROTECTED",
        },
    )
    ev_ag = {
        "kind": "external_wait", "phase": "terminal", "wait_id": "xw_" + "2" * 32,
        "state": "failed", "outcome": "failed", "result_ref": "ref-ag",
        "completion_id": "cid-ag", "origin": origin,
        "notification_agent_id": "agent-hpke",
        "notification_conversation_id": "conv-ag-be", "notification_binding_id": "req-ag-1",
        "notification_sealed": {**sealed_ag, "pubkey": created_ag["pubkey"]},
        "notification_key_ciphertext": created_ag["key_ciphertext"],
    }
    proj_ag = project_wait_task_event_local(
        ev_ag, conversation_id="conv-ag-be", user_id="user-hpke",
        agent_credentials=(("agent-hpke", "bind-7", "kr-9"), agent_key),
        locked=False, has_user_key=True,
    )
    assert proj_ag["core_projection"] == {
        "v": 1, "state": "opened",
        "notification": {"title": "加密Agent动态失败", "subtitle": "提前结束失败演示"},
        "run_status": None,
    }
    assert "ONLY_FOR_AGENT_PROTECTED" not in str(proj_ag)
    # Rebind / key rotation / wrong user -> authorization_failed
    assert project_wait_task_event_local(
        ev_ag, conversation_id="conv-ag-be", user_id="user-hpke",
        agent_credentials=(("agent-hpke", "bind-8", "kr-9"), agent_key),
        locked=False, has_user_key=True,
    )["core_projection"]["state"] == "authorization_failed"
    assert project_wait_task_event_local(
        ev_ag, conversation_id="conv-ag-be", user_id="user-hpke",
        agent_credentials=(("agent-hpke", "bind-7", "kr-10"), agent_key),
        locked=False, has_user_key=True,
    )["core_projection"]["state"] == "authorization_failed"
    assert project_wait_task_event_local(
        ev_ag, conversation_id="conv-ag-be", user_id="other-user",
        agent_credentials=(("agent-hpke", "bind-7", "kr-9"), agent_key),
        locked=False, has_user_key=True,
    )["core_projection"]["state"] == "authorization_failed"
    # Minimal legacy receipt without notification_sealed stays untouched
    legacy = {"kind": "external_wait", "phase": "terminal", "state": "succeeded", "origin": origin}
    assert "core_projection" not in project_wait_task_event_local(
        legacy, conversation_id="conv-ag-be", user_id="user-hpke",
        agent_credentials=(("agent-hpke", "bind-7", "kr-9"), agent_key),
        locked=False, has_user_key=True,
    )
