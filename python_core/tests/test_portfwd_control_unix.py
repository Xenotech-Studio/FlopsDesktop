"""端口转发控制通道的 Unix 实现：私有目录 / socket 权限、对端 uid 校验、CLI 端点推导一致。"""
from __future__ import annotations

import json
import os
import socket
import stat
import struct
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, Optional

import pytest

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="Unix socket control channel")

from python_core.portfwd import control as control_mod  # noqa: E402
from python_core.portfwd.control import ControlServer, control_endpoint  # noqa: E402


class _StubManager:
    def status(self) -> Dict[str, Any]:
        return {"connected": False}

    def device_status(self, device_id: Any) -> Dict[str, Any]:
        return {"device_id": device_id, "exports": []}

    def device_export(self, device_id: Any, port: Any, name: Any) -> Dict[str, Any]:
        return {"device_id": device_id, "port": port, "name": name}

    def device_revoke(self, device_id: Any, ident: Any) -> Dict[str, Any]:
        return {"device_id": device_id, "id": ident}

    def suggest_local_port(self, source_port: Any) -> Dict[str, Any]:
        return {"local_port": source_port}


@pytest.fixture
def short_base():
    # macOS sockaddr_un.sun_path is only 104 bytes; pytest's descriptive
    # tmp_path can exceed it before the control code is exercised.
    with tempfile.TemporaryDirectory(prefix="pf-", dir="/tmp") as raw:
        yield Path(raw) / "d"


@pytest.fixture
def server(short_base: Path):
    srv = ControlServer(_StubManager(), short_base)  # type: ignore[arg-type]
    assert srv.start(), srv.error
    yield srv
    srv.stop()


def _call(path: str, request: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(path)
    body = json.dumps(request or {"v": 1, "op": "status"}).encode()
    s.sendall(struct.pack(">I", len(body)) + body)
    (n,) = struct.unpack(">I", s.recv(4))
    data = b""
    while len(data) < n:
        data += s.recv(n - len(data))
    s.close()
    return json.loads(data)


def test_socket_and_directory_are_private(server: ControlServer):
    path = Path(server.endpoint)
    assert stat.S_IMODE(os.stat(path.parent).st_mode) == 0o700
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    assert os.stat(path).st_uid == os.getuid()
    assert _call(server.endpoint) == {"ok": True, "result": {"connected": False}}


def test_device_control_forwards_only_explicit_fields(server: ControlServer):
    assert _call(server.endpoint, {"op": "device_status", "device_id": "dev_b"})["result"]["device_id"] == "dev_b"
    assert _call(server.endpoint, {"op": "device_export", "device_id": "dev_b", "port": 5173,
                                   "name": "web"})["result"]["port"] == 5173
    assert _call(server.endpoint, {"op": "device_revoke", "device_id": "dev_b", "id": "ex_1"})["result"]["id"] == "ex_1"
    assert _call(server.endpoint, {"op": "suggest_local_port", "source_port": 5173})["result"] == {"local_port": 5173}


def test_foreign_uid_peer_is_refused(server: ControlServer, monkeypatch):
    monkeypatch.setattr(control_mod, "_peer_uid", lambda sock: os.getuid() + 1)
    with pytest.raises((ConnectionError, struct.error, OSError)):
        _call(server.endpoint)


def test_group_readable_directory_is_rejected(short_base: Path):
    base = short_base
    (base / "portfwd").mkdir(parents=True)
    os.chmod(base / "portfwd", 0o755)
    srv = ControlServer(_StubManager(), base)  # type: ignore[arg-type]
    # 启动时会把目录收紧回 0700；收不紧（不是自己的目录）才拒绝
    assert srv.start(), srv.error
    assert stat.S_IMODE(os.stat(base / "portfwd").st_mode) == 0o700
    srv.stop()


def test_cli_derives_same_endpoint(short_base: Path):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python_cli"))
    import ports_cli

    base = short_base
    assert ports_cli.control_endpoint(base) == control_endpoint(base)


def test_coding_socket_preserves_a_live_incumbent_and_a_replacement(tmp_path):
    import tempfile
    from pathlib import Path

    # Keep under the short Unix socket pathname limit on macOS.
    with tempfile.TemporaryDirectory(prefix="flc-owner-", dir="/tmp") as directory:
        owner = ControlServer(None, Path(directory), namespace="coding-agents")
        contender = ControlServer(None, Path(directory), namespace="coding-agents")
        assert owner.start()
        try:
            assert not contender.start()
            assert owner.owns_endpoint()
            endpoint = Path(owner.endpoint)
            endpoint.unlink()  # An old release can still replace a live pathname.
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as replacement:
                replacement.bind(str(endpoint))
                replacement.listen()
                assert not owner.owns_endpoint()
                owner.stop()
                assert endpoint.exists()
        finally:
            owner.stop()
            contender.stop()
