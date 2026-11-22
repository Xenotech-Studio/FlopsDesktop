"""Desktop restore forwards authenticated session requests and wraps keys in Core."""

from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from python_core.client.remote import ClientRemote
from python_core.shared.config.errors import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService


def test_restore_is_bound_to_the_displayed_account_and_requires_unlock():
    service = RuntimeService.__new__(RuntimeService)
    session = SimpleNamespace(
        user_id="test-user",
        server_base_url="https://test.invalid",
        access_token="test-token",
        device_id="test-device",
        k_user_base64=None,
    )
    service._load_session_or_raise = lambda: session
    service.client_remote = Mock()
    service._resolve_kconv_for_conversation = Mock(return_value=b"k" * 32)
    account = {"expected_user_id": session.user_id, "expected_server_url": session.server_base_url}
    submit = {**account, "conversation_id": "conv-1", "encrypted": True, "apply": True}
    with pytest.raises(RuntimeErrorResponse) as exc:
        service.legacy_summary_trust({**submit, "expected_user_id": "test-other"})
    assert exc.value.status_code == 409
    with pytest.raises(RuntimeErrorResponse) as exc:
        service.legacy_summary_trust(submit)
    assert exc.value.status_code == 400

    selected = {**submit, "accept_unverified_archive": True, "expected_summary_id": "archive-1"}
    assert service.legacy_summary_trust(selected) == {"status": "client_unlock_required"}
    service.client_remote.legacy_summary_trust.assert_not_called()

    session.k_user_base64 = "fixture-unlocked"
    service.legacy_summary_trust(selected)
    service._resolve_kconv_for_conversation.assert_called_once_with(session, "conv-1")
    service.client_remote.legacy_summary_trust.assert_called_once_with(
        base_url=session.server_base_url, access_token=session.access_token, device_id=session.device_id,
        conversation_id="conv-1", apply=True, expected_summary_id="archive-1", k_conv_bytes=b"k" * 32,
    )


def test_restore_wraps_key_and_sends_the_preflight_reference():
    remote = ClientRemote()
    with (
        patch("python_core.client.remote.request_json") as send,
        patch("python_core.client.srp_client.fetch_transport_pubkey", return_value="test-pem"),
        patch("python_core.client.srp_client.wrap_kconv_for_wire", return_value="test-wire") as wrap,
    ):
        remote.legacy_summary_trust(
            base_url="https://test.invalid", access_token="test-token", device_id="test-device",
            conversation_id="c/1", apply=True, expected_summary_id="archive-1", k_conv_bytes=b"k" * 32,
        )
    wrap.assert_called_once_with(b"k" * 32, "test-pem")
    assert send.call_args.kwargs["path"] == "/api/legacy-summary-trust/c%2F1"
    assert send.call_args.kwargs["token"] == "test-token"
    assert send.call_args.kwargs["payload"] == {
        "accept_unverified_archive": True,
        "apply": True,
        "expected_summary_id": "archive-1",
        "k_conv_wire": "test-wire",
    }
