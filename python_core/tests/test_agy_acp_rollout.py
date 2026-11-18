from python_core.shared.service import runtime_service
from python_core.executor.agy_acp import acp_argv


def test_agy_acp_steer_is_opt_in(monkeypatch):
    monkeypatch.delenv("FLOPS_ENABLE_AGY_ACP_STEER", raising=False)
    assert runtime_service._agy_acp_steer_enabled() is False
    monkeypatch.setenv("FLOPS_ENABLE_AGY_ACP_STEER", "true")
    assert runtime_service._agy_acp_steer_enabled() is True


def test_agy_acp_uses_documented_process_scoped_full_access_flag():
    assert acp_argv("agy") == [
        "agy", "--dangerously-skip-permissions", "--settings", '{"queuedMessages":"send-immediately"}',
        "acp", "--process-per-session", "--stdio",
    ]
