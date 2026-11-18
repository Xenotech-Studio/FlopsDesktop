from python_core.shared.service import runtime_service
from python_core.executor.agy_acp import acp_argv


def test_agy_acp_append_is_default_and_can_be_explicitly_disabled(monkeypatch):
    monkeypatch.delenv("FLOPS_ENABLE_AGY_ACP_STEER", raising=False)
    assert runtime_service._agy_acp_steer_enabled() is True
    monkeypatch.setenv("FLOPS_ENABLE_AGY_ACP_STEER", "true")
    assert runtime_service._agy_acp_steer_enabled() is True
    monkeypatch.setenv("FLOPS_ENABLE_AGY_ACP_STEER", "0")
    assert runtime_service._agy_acp_steer_enabled() is False


def test_agy_acp_preserves_user_queue_preference_while_using_full_access_flag():
    assert acp_argv("agy") == [
        "agy", "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio",
    ]
