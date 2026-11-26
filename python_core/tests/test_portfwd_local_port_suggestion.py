from __future__ import annotations

import errno
import socket
import threading
from types import SimpleNamespace

import pytest

from python_core.portfwd import policy
from python_core.portfwd.manager import PortForwardManager, PortFwdError


def _manager(import_ports: tuple[int, ...] = ()) -> PortForwardManager:
    manager = object.__new__(PortForwardManager)
    manager._core_port = 18300
    manager._lock = threading.RLock()
    manager._imports = {str(port): SimpleNamespace(local_port=port) for port in import_ports}
    return manager


def _bind(port: int = 0) -> socket.socket:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", port))
    sock.listen(1)
    return sock


def _consecutive(count: int) -> tuple[int, list[socket.socket]]:
    for start in range(30000, 60000 - count):
        sockets: list[socket.socket] = []
        try:
            sockets = [_bind(start + offset) for offset in range(count)]
            return start, sockets
        except OSError:
            for sock in sockets:
                sock.close()
    raise AssertionError("no consecutive loopback ports available")


def test_same_source_port_is_suggested_when_available() -> None:
    probe = _bind()
    port = probe.getsockname()[1]
    probe.close()
    assert _manager().suggest_local_port(port) == {"local_port": port}


def test_occupied_and_reserved_ports_are_skipped_consecutively() -> None:
    start, sockets = _consecutive(3)
    sockets[-1].close()
    try:
        assert _manager((start + 1,)).suggest_local_port(start) == {"local_port": start + 2}
    finally:
        for sock in sockets[:-1]:
            sock.close()


def test_occupied_65535_has_no_fallback() -> None:
    try:
        occupied = _bind(65535)
    except OSError:
        pytest.skip("port 65535 unavailable in this environment")
    try:
        with pytest.raises(PortFwdError, match="no available local port") as caught:
            _manager().suggest_local_port(65535)
        assert caught.value.code == "no_available_local_port"
    finally:
        occupied.close()


def test_permission_failure_is_not_misreported_as_occupied(monkeypatch: pytest.MonkeyPatch) -> None:
    def denied(_port: int) -> socket.socket:
        raise OSError(errno.EACCES, "denied")

    monkeypatch.setattr(policy, "bind_import_listener", denied)
    with pytest.raises(PortFwdError) as caught:
        _manager().suggest_local_port(41000)
    assert caught.value.code == "port_check_denied"
