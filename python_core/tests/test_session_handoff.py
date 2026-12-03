"""Regression coverage for the versioned runtime session authority."""
import json

from python_core.shared.service import runtime_lock
from python_core.shared.storage import Session, SessionStore


def test_legacy_session_import_is_one_time_and_uses_an_independent_file(tmp_path):
    legacy_path = tmp_path / "session.json"
    active_path = tmp_path / "session.v2.json"
    account = Session("fixture-user", "fixture-token", "https://example.invalid", "fixture-device")
    legacy = SessionStore(legacy_path)
    legacy.save(account)
    legacy_before = legacy_path.read_bytes()

    active = SessionStore(active_path, retain_signed_out=True)
    active.migrate_from(legacy_path)
    assert active.load() == account
    assert legacy_path.read_bytes() == legacy_before
    assert not active_path.samefile(legacy_path)

    legacy.clear()
    legacy.save(Session("other-fixture-user", "other-fixture-token", "https://example.invalid", "fixture-device"))
    assert active.load() == account

    active.clear()
    assert legacy.load().user_id == "other-fixture-user"
    reopened = SessionStore(active_path, retain_signed_out=True)
    reopened.migrate_from(legacy_path)
    assert reopened.load() is None
    assert json.loads(active_path.read_bytes()) is None


def test_malformed_legacy_session_does_not_prevent_login(tmp_path):
    legacy_path = tmp_path / "session.json"
    legacy_path.write_text("{", encoding="utf-8")
    active = SessionStore(tmp_path / "session.v2.json", retain_signed_out=True)
    active.migrate_from(legacy_path)
    assert active.load() is None
    assert legacy_path.read_text(encoding="utf-8") == "{"
    session = Session("fixture-user", "fixture-token", "https://example.invalid", "fixture-device")
    active.save(session)
    assert active.load() == session


def test_different_port_requires_matching_incumbent_identity(monkeypatch):
    other_port = 24321
    other_pid = runtime_lock.os.getpid() + 100
    monkeypatch.setattr(runtime_lock, "read_lock", lambda: {"pid": other_pid, "port": other_port})
    monkeypatch.setattr(runtime_lock, "pid_alive", lambda _: True)
    monkeypatch.setattr(runtime_lock, "port_is_free", lambda *_: True)
    health_pid = [other_pid]

    def health(host, port):
        if port == other_port:
            return {"pid": health_pid[0], "core_version": "0.2.59"}
        return None

    monkeypatch.setattr(runtime_lock, "probe_health", health)
    incumbent = runtime_lock.detect_running_instance("127.0.0.1", other_port + 1)
    assert incumbent["pid"] == other_pid and incumbent["source"] == "lock_file_health"

    health_pid[0] += 1
    assert runtime_lock.detect_running_instance("127.0.0.1", other_port + 1) is None
