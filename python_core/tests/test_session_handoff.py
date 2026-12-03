"""Core startup must recognize the incumbent when the requested port changes."""
from python_core.shared.service import runtime_lock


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
