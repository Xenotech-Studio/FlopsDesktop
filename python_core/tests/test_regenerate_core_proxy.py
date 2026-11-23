"""Verify Desktop Core forwards every stable regenerate anchor to chat_v2."""
import json
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from python_core.client import remote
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
    svc._resolve_kconv_for_conv = Mock(return_value=None)
    svc._resolve_kagent_for_conv = Mock(return_value=None)
    svc._resolve_flops_ref_keys = Mock(return_value={})
    return svc


@pytest.mark.parametrize(
    "field,value",
    [
        ("regenerate_reply_message_id", "reply-msg-1"),
        ("regenerate_after_message_id", "event-msg-1"),
        ("regenerate_user_message_id", "user-msg-1"),
        ("regenerate_after_task_id", "legacy-task-1"),
    ],
)
def test_prepare_chat_stream_and_remote_preserve_every_regenerate_anchor(monkeypatch, field, value):
    svc = _make_service()
    svc.prepare_chat_stream({"conversation_id": "conv-1", "regenerate": True, field: f" {value} "})
    kwargs = svc.client_remote.iter_chat_events.call_args.kwargs
    assert kwargs["regenerate"] is True
    assert kwargs[field] == value

    captured = {}

    class _Resp:
        def __enter__(self):
            return iter([])

        def __exit__(self, *_):
            return False

    def _fake_open(request, **_):
        captured.update(json.loads(request.data))
        return _Resp()

    monkeypatch.setattr(remote, "open_business", _fake_open)
    list(remote.ClientRemote().iter_chat_events(**kwargs))
    assert captured["regenerate"] is True
    assert captured[field] == value
    for other in (
        "regenerate_reply_message_id",
        "regenerate_after_message_id",
        "regenerate_user_message_id",
        "regenerate_after_task_id",
        "after_user_index",
        "message",
    ):
        if other != field:
            assert other not in captured


@pytest.mark.parametrize("confirm_key", ["confirm_non_latest_regenerate", "force_truncate"])
def test_prepare_chat_stream_preserves_edit_and_confirmation_flags(monkeypatch, confirm_key):
    svc = _make_service()
    svc.prepare_chat_stream({
        "conversation_id": "conv-1",
        "regenerate": True,
        "regenerate_user_message_id": "user-msg-1",
        "message": "edited text",
        confirm_key: True,
    })
    kwargs = svc.client_remote.iter_chat_events.call_args.kwargs
    assert kwargs["regenerate_user_message_id"] == "user-msg-1"
    assert kwargs["confirm_non_latest_regenerate"] is True

    captured = {}

    class _Resp:
        def __enter__(self):
            return iter([])

        def __exit__(self, *_):
            return False

    monkeypatch.setattr(remote, "open_business", lambda req, **_: (captured.update(json.loads(req.data)), _Resp())[1])
    list(remote.ClientRemote().iter_chat_events(**kwargs))
    assert captured["regenerate"] is True
    assert captured["regenerate_user_message_id"] == "user-msg-1"
    assert captured["message"] == "edited text"
    assert captured["confirm_non_latest_regenerate"] is True
