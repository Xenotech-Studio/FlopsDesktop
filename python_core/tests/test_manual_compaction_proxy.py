"""Desktop Python Core proxy tests for manual context compaction."""
from types import SimpleNamespace
from unittest.mock import Mock

from python_core.shared.config.errors import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


def _make_service():
    svc = RuntimeService.__new__(RuntimeService)
    session = SimpleNamespace(
        user_id="test-user",
        server_base_url="https://flops.test",
        access_token="test-token",
        device_id="test-device",
    )
    svc._load_session_or_raise = lambda: session
    svc.client_remote = Mock()
    svc._resolve_kconv_for_conv = Mock(return_value=b"k" * 32)
    svc._resolve_kagent_for_conv = Mock(return_value=b"a" * 32)
    return svc


def test_compact_conversation_passes_resolved_keys_and_returns_result():
    svc = _make_service()
    svc.client_remote.compact_conversation.return_value = {
        "ok": True,
        "compacted": True,
        "status": "compacted",
        "generation": 2,
        "active_context_summary_id": "cs-123",
    }
    res = svc.compact_conversation({"conversation_id": "conv-1"})
    assert res["compacted"] is True
    assert res["generation"] == 2
    svc.client_remote.compact_conversation.assert_called_once_with(
        base_url="https://flops.test",
        access_token="test-token",
        device_id="test-device",
        conversation_id="conv-1",
        k_conv_bytes=b"k" * 32,
        k_agent_bytes=b"a" * 32,
    )


def test_compact_conversation_maps_structured_conflict_without_raising():
    svc = _make_service()
    svc.client_remote.compact_conversation.side_effect = RuntimeErrorResponse(
        409,
        "对话正在运行中",
        detail_obj={
            "ok": False,
            "compacted": False,
            "status": "conflict",
            "code": "run_active",
            "message": "对话正在运行中，请等待本轮回复结束后再压缩。",
            "detail": "对话正在运行中，请等待本轮回复结束后再压缩。",
        },
    )
    res = svc.compact_conversation({"conversation_id": "conv-1"})
    assert res["compacted"] is False
    assert res["status"] == "conflict"
    assert res["code"] == "run_active"
    assert res["http_status"] == 409
    assert "error" not in res


def test_get_compaction_status_is_content_free_and_needs_no_conversation_key():
    svc = _make_service()
    svc.client_remote.get_compaction_status.return_value = {
        "ok": True,
        "compacted": False,
        "status": "running",
        "code": "compaction_in_progress",
        "message": "正在压缩当前对话上下文…",
    }

    result = svc.get_compaction_status("conv-1")

    assert result["status"] == "running"
    svc.client_remote.get_compaction_status.assert_called_once_with(
        base_url="https://flops.test",
        access_token="test-token",
        device_id="test-device",
        conversation_id="conv-1",
    )
    svc._resolve_kconv_for_conv.assert_not_called()
    svc._resolve_kagent_for_conv.assert_not_called()
