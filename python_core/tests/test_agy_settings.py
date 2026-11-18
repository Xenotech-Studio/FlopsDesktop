import json
import stat

import pytest

from python_core.executor import agy_settings


def _path(monkeypatch, tmp_path):
    path = tmp_path / ".gemini" / "antigravity-cli" / "settings.json"
    monkeypatch.setattr(agy_settings, "settings_path", lambda _home=None: path)
    return path


def test_new_session_creates_only_queue_setting_with_private_mode(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    assert agy_settings.ensure_new_session_send_immediately() is True
    assert json.loads(path.read_text()) == {"queuedMessages": "send-immediately"}
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_existing_settings_preserve_other_values_and_mode(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    original = {"model": "chosen", "permissions": {"rules": ["command(git status)"]}, "queuedMessages": "queue"}
    path.write_text(json.dumps(original), encoding="utf-8")
    path.chmod(0o640)
    assert agy_settings.ensure_new_session_send_immediately() is True
    updated = json.loads(path.read_text())
    assert updated == {**original, "queuedMessages": "send-immediately"}
    assert stat.S_IMODE(path.stat().st_mode) == 0o640


def test_already_selected_does_not_rewrite(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    raw = '{"queuedMessages":"send-immediately", "other": true}\n'
    path.write_text(raw, encoding="utf-8")
    assert agy_settings.ensure_new_session_send_immediately() is False
    assert path.read_text(encoding="utf-8") == raw


@pytest.mark.parametrize("raw", ["{", "[]", '"text"'])
def test_invalid_or_non_object_settings_fail_closed_without_overwrite(monkeypatch, tmp_path, raw):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_text(raw, encoding="utf-8")
    with pytest.raises(agy_settings.AgySettingsError):
        agy_settings.ensure_new_session_send_immediately()
    assert path.read_text(encoding="utf-8") == raw


def test_changed_snapshot_retries_before_atomic_replace(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_text('{"queuedMessages":"queue"}', encoding="utf-8")
    actual = agy_settings._same_snapshot
    calls = 0
    def race_once(candidate, before):
        nonlocal calls
        calls += 1
        return calls != 2 and actual(candidate, before)
    monkeypatch.setattr(agy_settings, "_same_snapshot", race_once)
    assert agy_settings.ensure_new_session_send_immediately() is True
    assert json.loads(path.read_text())["queuedMessages"] == "send-immediately"
