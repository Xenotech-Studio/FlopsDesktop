from python_core.shared.service import runtime_service


def test_agy_acp_steer_is_opt_in(monkeypatch):
    monkeypatch.delenv("FLOPS_ENABLE_AGY_ACP_STEER", raising=False)
    assert runtime_service._agy_acp_steer_enabled() is False
    monkeypatch.setenv("FLOPS_ENABLE_AGY_ACP_STEER", "true")
    assert runtime_service._agy_acp_steer_enabled() is True
