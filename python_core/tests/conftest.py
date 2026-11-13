"""Local input persistence must never use the developer's real client outbox."""
import pytest


@pytest.fixture(autouse=True)
def isolated_input_outbox(tmp_path, monkeypatch):
    monkeypatch.setenv('FLOPS_SUBAGENT_TITLE_DIR', str(tmp_path / 'titles'))
    monkeypatch.setenv('FLOPS_INPUT_OUTBOX_PATH', str(tmp_path / 'input-outbox.sqlite'))
