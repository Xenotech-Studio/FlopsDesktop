"""Verify Desktop Core preserves model_speed_modes and forwards speed_preference strictly per contract."""
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from python_core.client import remote
from python_core.client.input_outbox import InputOutbox
from python_core.shared.service.runtime_service import RuntimeService


def _make_service():
    svc = RuntimeService.__new__(RuntimeService)
    session = SimpleNamespace(
        user_id="test-user",
        server_base_url="https://example.test",
        access_token="test-token",
        device_id="test-device",
    )
    svc._load_session_or_raise = lambda: session
    svc.client_remote = Mock()
    svc.client_remote.iter_chat_events.return_value = iter([])
    svc.client_remote.get_send_queue.return_value = {"protocol": 2, "items": []}
    svc.client_remote.get_conversation_meta.return_value = {"encrypted": False}
    svc.client_remote.enqueue_send_queue.return_value = {"protocol": 2, "id": "m1", "receipt": {"client_msg_id": "m1"}}
    svc._resolve_kconv_for_conv = Mock(return_value=None)
    svc._resolve_kagent_for_conv = Mock(return_value=None)
    svc._resolve_flops_ref_keys = Mock(return_value={})
    svc._input_storage_key = Mock(return_value=None)
    return svc


def _capture_chat_v2(monkeypatch, kwargs):
    captured_body = {}
    captured_headers = {}

    class _Resp:
        def __enter__(self):
            return iter([])

        def __exit__(self, *_):
            return False

    def _fake_open(request, **_):
        captured_body.update(json.loads(request.data))
        captured_headers.update(dict(request.header_items()))
        return _Resp()

    monkeypatch.setattr(remote, "open_business", _fake_open)
    list(remote.ClientRemote().iter_chat_events(**kwargs))
    return captured_body, captured_headers


def test_get_model_config_preserves_model_speed_modes():
    svc = _make_service()
    svc.client_remote.get_model_config.return_value = {
        "available_models": {"Codex": "acct:codex/gpt-5.4"},
        "model_speed_modes": {"acct:codex/gpt-5.4": ["fast", "ultrafast"]},
    }
    res = svc.get_model_config()
    assert res["ok"] is True
    assert res["model_speed_modes"] == {"acct:codex/gpt-5.4": ["fast", "ultrafast"]}


@pytest.mark.parametrize("speed", ["fast", "ultrafast"])
@pytest.mark.parametrize("mode", ["send", "regenerate", "continue"])
def test_prepare_chat_stream_and_remote_forward_valid_speed_preference(monkeypatch, tmp_path, mode, speed):
    monkeypatch.setenv("FLOPS_INPUT_OUTBOX_PATH", str(tmp_path / "outbox.sqlite"))
    svc = _make_service()
    payload = {"conversation_id": "conv-1", "speed_preference": speed}
    if mode == "send":
        payload["message"] = "hello"
        payload["client_msg_id"] = "msg-1"
    elif mode == "regenerate":
        payload["regenerate"] = True
        payload["regenerate_user_message_id"] = "u-1"
    else:
        payload["continue_agent"] = True

    svc.prepare_chat_stream(payload)
    kwargs = svc.client_remote.iter_chat_events.call_args.kwargs
    assert kwargs["speed_preference"] == speed

    body, headers = _capture_chat_v2(monkeypatch, kwargs)
    assert body["speed_preference"] == speed
    assert "service_tier" not in body
    assert not any("service" in k.lower() or "tier" in k.lower() or "speed" in k.lower() for k in headers)

    if mode == "send":
        entries = InputOutbox().list("https://example.test:test-user:conv-1", None)
        assert len(entries) == 1
        assert entries[0]["speed_preference"] == speed


@pytest.mark.parametrize("bad_speed", [None, "", "standard", "turbo", "priority", 123])
def test_standard_and_invalid_speed_preference_omitted(monkeypatch, tmp_path, bad_speed):
    monkeypatch.setenv("FLOPS_INPUT_OUTBOX_PATH", str(tmp_path / "outbox.sqlite"))
    svc = _make_service()
    payload = {"conversation_id": "conv-1", "message": "hello", "client_msg_id": "msg-std"}
    if bad_speed is not None:
        payload["speed_preference"] = bad_speed

    svc.prepare_chat_stream(payload)
    kwargs = svc.client_remote.iter_chat_events.call_args.kwargs
    assert "speed_preference" not in kwargs

    body, _ = _capture_chat_v2(monkeypatch, kwargs)
    assert "speed_preference" not in body
    assert "service_tier" not in body

    entries = InputOutbox().list("https://example.test:test-user:conv-1", None)
    assert len(entries) == 1
    assert "speed_preference" not in entries[0]


def test_subscribe_only_and_background_trigger_never_send_speed_preference(monkeypatch):
    svc = _make_service()
    svc.prepare_chat_stream({
        "conversation_id": "conv-1",
        "subscribe_only": True,
        "run_id": "run-1",
        "replay_from": 0,
        "speed_preference": "ultrafast",
    })
    kwargs = svc.client_remote.iter_chat_events.call_args.kwargs
    assert "speed_preference" not in kwargs
    body, _ = _capture_chat_v2(monkeypatch, {**kwargs, "speed_preference": "ultrafast"})
    assert body["subscribe_only"] is True
    assert "speed_preference" not in body

    captured = {}

    class _WakeResp:
        status = 200
        def __enter__(self):
            return self
        def __exit__(self, *_):
            return False

    def _fake_open(request, **_):
        captured.update(json.loads(request.data))
        return _WakeResp()

    monkeypatch.setattr(remote, "open_business", _fake_open)
    ok = remote.ClientRemote().trigger_background_wake(
        base_url="https://example.test",
        access_token="tok",
        device_id="dev",
        conversation_id="conv-1",
    )
    assert ok is True
    assert captured["background_trigger"] is True
    assert "speed_preference" not in captured
    assert "service_tier" not in captured


def test_enqueue_send_queue_forwards_valid_speed_and_omits_standard_and_drain(monkeypatch, tmp_path):
    monkeypatch.setenv("FLOPS_INPUT_OUTBOX_PATH", str(tmp_path / "outbox.sqlite"))
    svc = _make_service()
    svc.enqueue_send_queue({
        "conversation_id": "conv-1",
        "client_msg_id": "m1",
        "message": "queued msg",
        "speed_preference": "fast",
    })
    kwargs = svc.client_remote.enqueue_send_queue.call_args.kwargs
    assert kwargs["speed_preference"] == "fast"

    sent_payloads = []
    monkeypatch.setattr(remote, "request_json", lambda **kw: (sent_payloads.append(kw["payload"]), {"ok": True})[1])
    remote.ClientRemote().enqueue_send_queue(**kwargs)
    assert sent_payloads[-1]["speed_preference"] == "fast"
    assert "service_tier" not in sent_payloads[-1]

    # Standard omitted.
    svc.client_remote.enqueue_send_queue.reset_mock()
    svc.client_remote.enqueue_send_queue.return_value = {"protocol": 2, "id": "m2", "receipt": {"client_msg_id": "m2"}}
    svc.enqueue_send_queue({"conversation_id": "conv-1", "client_msg_id": "m2", "message": "std msg"})
    std_kwargs = svc.client_remote.enqueue_send_queue.call_args.kwargs
    assert "speed_preference" not in std_kwargs
    remote.ClientRemote().enqueue_send_queue(**std_kwargs)
    assert "speed_preference" not in sent_payloads[-1]

    # drain_only never sends speed_preference.
    svc.client_remote.enqueue_send_queue.reset_mock()
    svc.enqueue_send_queue({"conversation_id": "conv-1", "drain_only": True, "speed_preference": "ultrafast"})
    drain_kwargs = svc.client_remote.enqueue_send_queue.call_args.kwargs
    assert "speed_preference" not in drain_kwargs
