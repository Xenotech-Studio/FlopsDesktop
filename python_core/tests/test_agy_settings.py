import json
import os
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
    if os.name != "nt":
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
    if os.name != "nt":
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


@pytest.mark.parametrize("operation", ["mkstemp", "fsync", "replace"])
def test_write_failure_keeps_original_and_cleans_temp(monkeypatch, tmp_path, operation):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    original = b'{"other": true}'
    path.write_bytes(original)
    def fail(*args, **kwargs):
        raise OSError("injected failure")
    target = agy_settings.tempfile if operation == "mkstemp" else agy_settings.os
    monkeypatch.setattr(target, operation, fail)
    with pytest.raises(agy_settings.AgySettingsError):
        agy_settings.ensure_new_session_send_immediately()
    assert path.read_bytes() == original
    assert not list(path.parent.glob(".flops-agy-settings-*"))


def test_read_failure_does_not_overwrite(monkeypatch, tmp_path):
    from pathlib import Path
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'{"other": true}')
    read = Path.read_bytes
    def fail(candidate):
        if candidate == path:
            raise OSError("injected failure")
        return read(candidate)
    monkeypatch.setattr(Path, "read_bytes", fail)
    with pytest.raises(agy_settings.AgySettingsError):
        agy_settings.ensure_new_session_send_immediately()
    assert read(path) == b'{"other": true}'


@pytest.mark.skipif(os.name == "nt", reason="POSIX file modes")
def test_fchmod_failure_is_fail_closed(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'{"other": true}')
    def fail(*args):
        raise OSError("injected failure")
    monkeypatch.setattr(agy_settings.os, "fchmod", fail)
    with pytest.raises(agy_settings.AgySettingsError):
        agy_settings.ensure_new_session_send_immediately()
    assert path.read_bytes() == b'{"other": true}'
    assert not list(path.parent.glob(".flops-agy-settings-*"))


@pytest.mark.skipif(os.name != "nt", reason="Windows DACL")
@pytest.mark.parametrize("protected", [True, False])
def test_windows_preserves_dacl(monkeypatch, tmp_path, protected):
    import subprocess
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_text('{"other": true}', encoding="utf-8")
    monkeypatch.setenv("FLOPS_TEST_ACL_FILE", str(path))
    command = "$a=Get-Acl -LiteralPath $env:FLOPS_TEST_ACL_FILE; $a.SetAccessRuleProtection($true,$true); Set-Acl -LiteralPath $env:FLOPS_TEST_ACL_FILE -AclObject $a" if protected else "$null = Get-Acl -LiteralPath $env:FLOPS_TEST_ACL_FILE"
    subprocess.run(["powershell", "-NoProfile", "-Command", command], check=True)
    def access_rules():
        return subprocess.check_output(["powershell", "-NoProfile", "-Command",
            "$a=Get-Acl -LiteralPath $env:FLOPS_TEST_ACL_FILE; $a.AreAccessRulesProtected; $a.AccessToString"], text=True).strip()
    before = access_rules()
    assert agy_settings.ensure_new_session_send_immediately()
    if access_rules() != before:
        pytest.fail("Windows access rules or inheritance protection changed", pytrace=False)
    assert json.loads(path.read_text(encoding="utf-8"))["other"] is True


@pytest.mark.skipif(os.name != "nt", reason="Windows DACL")
def test_windows_dacl_error_fails_closed(monkeypatch, tmp_path):
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'{"other": true}')
    def fail(*args):
        raise OSError("injected failure")
    monkeypatch.setattr(agy_settings, "_copy_windows_dacl", fail)
    with pytest.raises(agy_settings.AgySettingsError):
        agy_settings.ensure_new_session_send_immediately()
    assert path.read_bytes() == b'{"other": true}'
    assert not list(path.parent.glob(".flops-agy-settings-*"))


@pytest.mark.skipif(os.name != "nt", reason="Windows owner SID")
def test_windows_owner_mismatch_fails_closed(monkeypatch, tmp_path):
    import ctypes
    path = _path(monkeypatch, tmp_path)
    path.parent.mkdir(parents=True)
    path.write_bytes(b'{"other": true}')
    real_win_dll = ctypes.WinDLL
    from ctypes import wintypes

    real_advapi = real_win_dll("advapi32", use_last_error=True)
    real_get_owner = real_advapi.GetSecurityDescriptorOwner
    real_get_owner.argtypes = [wintypes.LPVOID, ctypes.POINTER(wintypes.LPVOID), ctypes.POINTER(wintypes.BOOL)]
    real_get_owner.restype = wintypes.BOOL
    real_sid_size = real_advapi.GetLengthSid
    real_sid_size.argtypes = [wintypes.LPVOID]
    real_sid_size.restype = wintypes.DWORD
    observed_owners = []
    sid_buffers = []

    class ReadOwners:
        def __call__(self, descriptor, owner_out, defaulted):
            result = real_get_owner(descriptor, owner_out, defaulted)
            assert result
            owner = ctypes.cast(owner_out, ctypes.POINTER(wintypes.LPVOID))
            sid = bytearray(ctypes.string_at(owner.contents, real_sid_size(owner.contents)))
            assert len(sid) >= 12 and sid[1] > 0
            if observed_owners:
                # Keep a valid SID while changing the final subauthority.
                sid[-4] ^= 1
                sid_buffers.append(ctypes.create_string_buffer(bytes(sid)))
                owner[0] = ctypes.addressof(sid_buffers[-1])
            observed_owners.append(bytes(sid))
            return result

    class Library:
        GetSecurityDescriptorOwner = ReadOwners()

        def __getattr__(self, name):
            return getattr(real_advapi, name)

    def load_library(name, *args, **kwargs):
        return Library() if name.lower() == "advapi32" else real_win_dll(name, *args, **kwargs)

    monkeypatch.setattr(ctypes, "WinDLL", load_library)
    with pytest.raises(agy_settings.AgySettingsError) as error:
        agy_settings.ensure_new_session_send_immediately()
    assert str(error.value.__cause__) == "Settings file owner cannot be preserved"
    assert len(observed_owners) == 2 and observed_owners[0] != observed_owners[1]
    assert path.read_bytes() == b'{"other": true}'
    assert not list(path.parent.glob(".flops-agy-settings-*"))
