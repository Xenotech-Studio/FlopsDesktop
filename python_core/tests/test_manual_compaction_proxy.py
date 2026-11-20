"""Desktop Python Core proxy tests for manual context compaction."""
from types import SimpleNamespace
from unittest.mock import Mock
from unittest.mock import patch

from python_core.client.remote import ClientRemote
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
        mode="",
        client_request_id="",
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
        request_id="",
    )
    svc._resolve_kconv_for_conv.assert_not_called()
    svc._resolve_kagent_for_conv.assert_not_called()


def test_extreme_mode_and_request_identity_cross_proxy_without_exposing_keys():
    svc = _make_service()
    svc.client_remote.compact_conversation.return_value = {"status": "running", "compacted": False}

    svc.compact_conversation({
        "conversation_id": "conv-1",
        "mode": "extreme_latest_run",
        "client_request_id": "request-123",
    })
    svc.client_remote.compact_conversation.assert_called_once_with(
        base_url="https://flops.test",
        access_token="test-token",
        device_id="test-device",
        conversation_id="conv-1",
        k_conv_bytes=b"k" * 32,
        k_agent_bytes=b"a" * 32,
        mode="extreme_latest_run",
        client_request_id="request-123",
    )

    svc.client_remote.get_compaction_status.reset_mock()
    svc.client_remote.get_compaction_status.return_value = {"status": "running"}
    svc.get_compaction_status("conv-1", request_id="request-123")
    svc.client_remote.get_compaction_status.assert_called_once_with(
        base_url="https://flops.test",
        access_token="test-token",
        device_id="test-device",
        conversation_id="conv-1",
        request_id="request-123",
    )


def test_remote_contract_preserves_extreme_body_query_and_capability_headers():
    remote = ClientRemote()
    with patch("python_core.client.remote.request_json", return_value={"status": "idle"}) as request:
        remote.compact_conversation(
            base_url="https://flops.test",
            access_token="test-token",
            device_id="test-device",
            conversation_id="conv/1",
            mode="extreme_latest_run",
            client_request_id="request-123",
        )
        assert request.call_args.kwargs["path"] == "/api/conversations/conv%2F1/compact"
        assert request.call_args.kwargs["payload"] == {
            "mode": "extreme_latest_run",
            "client_request_id": "request-123",
        }

    with patch("python_core.client.remote.request_json", return_value={"status": "idle"}) as request:
        remote.get_compaction_status(
            base_url="https://flops.test",
            access_token="test-token",
            device_id="test-device",
            conversation_id="conv/1",
            request_id="request-123",
        )
        assert request.call_args.kwargs["query"] == {"request_id": "request-123"}
        assert request.call_args.kwargs["response_headers"] == (
            "X-Flops-Compaction-Modes",
            "X-Flops-Compaction-Request-Status",
        )
