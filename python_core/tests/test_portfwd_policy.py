"""端口转发的本机准入规则、中继地址约束与逐流信用窗口。真实回环 socket，不连任何外部服务。"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import textwrap
import threading
import time
from typing import Any, Dict, List

import pytest

from python_core.portfwd import owner, policy
from python_core.portfwd.manager import FwdStream, LocalExport, PortForwardManager, PortFwdError, resolve_relay_url


def _listen_in_child(script_body: str) -> "tuple[subprocess.Popen[bytes], int]":
    """在子进程（同一 OS 用户、但不是 Core 自己）里起监听，返回 (进程, 端口)。"""
    code = textwrap.dedent("""
        import socket, sys, threading
        srv = socket.socket(); srv.bind(("127.0.0.1", 0)); srv.listen(8)
        print(srv.getsockname()[1], flush=True)
        def serve(c):
        {body}
        while True:
            c, _ = srv.accept()
            threading.Thread(target=serve, args=(c,), daemon=True).start()
    """).format(body=textwrap.indent(textwrap.dedent(script_body), "    "))
    proc = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE)
    assert proc.stdout is not None
    port = int(proc.stdout.readline())
    return proc, port


@pytest.fixture
def child_http():
    proc, port = _listen_in_child("""
        c.recv(4096)
        c.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok"); c.close()
    """)
    yield port
    proc.terminate()
    proc.wait(5)


@pytest.fixture
def child_cdp():
    proc, port = _listen_in_child("""
        c.recv(4096)
        body = b'{"Browser": "Chrome/140", "Protocol-Version": "1.3"}'
        c.sendall(b"HTTP/1.1 200 OK\\r\\nContent-Length: " + str(len(body)).encode() + b"\\r\\n\\r\\n" + body); c.close()
    """)
    yield port
    proc.terminate()
    proc.wait(5)


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


@pytest.mark.parametrize("port", [0, 80, 1023, 65536, -1, True, "5173", 3.0])
def test_port_number_rejects_out_of_range_and_non_int(port: Any):
    with pytest.raises(policy.PortPolicyError) as exc:
        policy.check_port_number(port)
    assert exc.value.code == "bad_port"


@pytest.mark.parametrize("port", sorted(policy.BLOCKED_PORTS))
def test_remote_admin_and_debugger_ports_blocked(port: int):
    with pytest.raises(policy.PortPolicyError) as exc:
        policy.check_exportable(port, set())
    assert exc.value.code == "forbidden_port"


def test_internal_ports_blocked(child_http: int):
    with pytest.raises(policy.PortPolicyError) as exc:
        policy.check_exportable(child_http, {child_http})
    assert exc.value.code == "forbidden_port"


def test_core_internal_ports_include_core_and_devtools(tmp_path, monkeypatch):
    monkeypatch.setenv("APPDATA", str(tmp_path))
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path))
    monkeypatch.setattr(policy.Path, "home", staticmethod(lambda: tmp_path))
    (tmp_path / "FlopsDesktop").mkdir()
    (tmp_path / "FlopsDesktop" / "DevToolsActivePort").write_text("45678\n/devtools/browser/x\n")
    (tmp_path / "Library" / "Application Support" / "FlopsDesktop").mkdir(parents=True)
    (tmp_path / "Library" / "Application Support" / "FlopsDesktop" / "DevToolsActivePort").write_text("45678\n")
    monkeypatch.setenv("FLOPS_BROWSER_BRIDGE_URL", "http://127.0.0.1:53017")
    monkeypatch.setenv("FLOPS_BROWSER_BRIDGE_TOKEN", "x" * 64)
    ports = policy.core_internal_ports(18300)
    assert {18300, 45678, 53017} <= ports


def test_not_listening_rejected():
    with pytest.raises(policy.PortPolicyError) as exc:
        policy.check_exportable(_free_port(), set())
    assert exc.value.code == "not_listening"


def test_same_user_dev_server_is_exportable(child_http: int):
    assert policy.check_exportable(child_http, set()) == child_http


def test_debugger_endpoint_rejected(child_cdp: int):
    with pytest.raises(policy.PortPolicyError) as exc:
        policy.check_exportable(child_cdp, set())
    assert exc.value.code == "forbidden_port"


@pytest.mark.skipif(sys.platform != "win32", reason="PID-level self check is Windows-only")
def test_listener_inside_core_process_is_internal():
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    try:
        port = srv.getsockname()[1]
        assert owner.listener_status(port) == "core_internal"
        with pytest.raises(policy.PortPolicyError):
            policy.check_exportable(port, set())
    finally:
        srv.close()


def test_dial_is_loopback_only_and_verifies_service_owner(child_http: int):
    sock = policy.dial_loopback(child_http)
    try:
        assert sock.getpeername()[0] in ("127.0.0.1", "::1")
        assert policy.dialed_service_is_mine(sock, child_http)
    finally:
        sock.close()


def test_import_peer_from_this_core_process_is_not_accepted():
    """导入监听只接受**别的**本用户进程（浏览器、curl…）；Core 自己连自己不算。"""
    srv = policy.bind_import_listener(_free_port())
    try:
        port = srv.getsockname()[1]
        cli = socket.create_connection(("127.0.0.1", port))
        conn, peer = srv.accept()
        try:
            if sys.platform == "win32":
                assert owner.connection_is_mine(peer[1], port) is False
        finally:
            conn.close()
            cli.close()
    finally:
        srv.close()


def test_import_peer_from_other_same_user_process_is_accepted():
    srv = policy.bind_import_listener(_free_port())
    try:
        port = srv.getsockname()[1]
        proc = subprocess.Popen([sys.executable, "-c",
                                 f"import socket,time; s=socket.create_connection(('127.0.0.1',{port})); time.sleep(3)"])
        conn, peer = srv.accept()
        try:
            assert owner.connection_is_mine(peer[1], port) is True
        finally:
            conn.close()
            proc.wait(10)
    finally:
        srv.close()


def test_macos_half_closed_import_peer_is_still_owner_checked(monkeypatch):
    """FIN_WAIT is not ESTABLISHED, but remains attributable by its ephemeral port."""
    calls = []
    monkeypatch.setattr(owner.sys, "platform", "darwin")
    monkeypatch.setattr(owner, "_lsof_uids", lambda args: calls.append(args) or [os.getuid()])

    assert owner.connection_is_mine(49152, 15173) is True
    assert calls == [["-iTCP:49152"]]


def test_macos_unattributable_half_closed_import_peer_remains_denied(monkeypatch):
    monkeypatch.setattr(owner.sys, "platform", "darwin")
    monkeypatch.setattr(owner, "_lsof_uids", lambda _args: [])

    assert owner.connection_is_mine(49153, 15173) is False


def test_listener_observation_distinguishes_running_and_free_port(child_http: int):
    free = _free_port()
    observed = owner.listener_observations([child_http, free])
    assert observed[child_http] == "listening"
    assert observed[free] == "not_listening"


def test_listener_observation_tracks_source_start_and_stop():
    port = _free_port()
    assert owner.listener_observation(port) == "not_listening"
    listener = socket.socket()
    listener.bind(("127.0.0.1", port))
    listener.listen()
    try:
        assert owner.listener_observation(port) == "listening"
    finally:
        listener.close()
    assert owner.listener_observation(port) == "not_listening"


def test_listener_observation_reports_unknown_when_os_check_fails(monkeypatch):
    monkeypatch.setattr(owner.sys, "platform", "darwin")
    monkeypatch.setattr(owner.subprocess, "run", lambda *args, **kwargs: (_ for _ in ()).throw(PermissionError()))
    assert owner.listener_observation(5173) == "unknown"


def test_status_adds_listener_state_without_removing_legacy_export_fields(monkeypatch):
    manager = object.__new__(PortForwardManager)
    manager._lock = threading.RLock()
    manager._conn = None
    manager._exports = {"ex_old": LocalExport("ex_old", 5173, "legacy name", created_at=12.0)}
    manager._imports = {}
    manager._streams = {}
    manager._last_error = ""
    monkeypatch.setattr(owner, "listener_observations", lambda ports: {port: "listening" for port in ports})
    export = manager.status()["exports"][0]
    assert export == {"export": "ex_old", "port": 5173, "name": "legacy name", "streams": 0,
                      "created_at": 12.0, "source_listener": "listening"}


def test_import_listener_binds_loopback_and_detects_conflict():
    srv = policy.bind_import_listener(_free_port())
    try:
        assert srv.getsockname()[0] == "127.0.0.1"
        with pytest.raises(OSError):
            policy.bind_import_listener(srv.getsockname()[1])
    finally:
        srv.close()


# ---------------------------------------------------------------------- 中继地址


@pytest.mark.parametrize("url", ["wss://relay.example.com/portfwd/v1/session", "ws://127.0.0.1:9/x",
                                 "ws://localhost:9/x", "ws://[::1]:9/x"])
def test_relay_url_allowed(url: str, monkeypatch):
    monkeypatch.setenv("FLOPS_PORTFWD_RELAY_URL", url)
    assert resolve_relay_url({"server_base_url": "https://flops.example/"}, None) == url


@pytest.mark.parametrize("url", ["ws://relay.example.com/portfwd/v1/session", "http://127.0.0.1/", "ws://10.0.0.5/x"])
def test_relay_url_plaintext_remote_refused(url: str, monkeypatch):
    monkeypatch.setenv("FLOPS_PORTFWD_RELAY_URL", url)
    with pytest.raises(PortFwdError) as exc:
        resolve_relay_url({"server_base_url": "https://flops.example/"}, None)
    assert exc.value.code == "relay_insecure"


def test_relay_url_derived_from_server_and_config(tmp_path, monkeypatch):
    monkeypatch.delenv("FLOPS_PORTFWD_RELAY_URL", raising=False)
    assert resolve_relay_url({"server_base_url": "https://flops.example/"}, None) == \
        "wss://flops.example/portfwd/v1/session"
    with pytest.raises(PortFwdError):
        resolve_relay_url({"server_base_url": "http://flops.example/"}, None)
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"portfwd_relay_url": "wss://relay.example/portfwd/v1/session"}))
    assert resolve_relay_url({"server_base_url": "http://flops.example/"}, str(cfg)) == \
        "wss://relay.example/portfwd/v1/session"


def test_device_control_non_loopback_wss_loads_network_policy(monkeypatch):
    """生产域名不能因回环测试短路而漏掉 network_policy 的作用域错误。"""
    calls: List[Dict[str, Any]] = []

    class _FakeWs:
        def send(self, raw: str) -> None:
            calls.append(json.loads(raw))

        def recv(self) -> str:
            return json.dumps({"ok": True, "result": {"exports": [], "imports": []}})

        def close(self, timeout: float = 0) -> None:
            calls.append({"closed": timeout})

    import websocket
    monkeypatch.setattr(websocket, "create_connection", lambda url, **opts: (calls.append({"url": url, "opts": opts}) or _FakeWs()))
    manager = object.__new__(PortForwardManager)
    manager._session_loader = lambda: {  # type: ignore[attr-defined]
        "user_id": "u", "device_id": "mac", "access_token": "token",
        "server_base_url": "https://flops.example",
    }
    assert manager.device_status("windows") == {"exports": [], "imports": []}
    assert calls[0]["url"] == "wss://flops.example/api/ws/port-control"
    assert calls[1]["device_id"] == "windows"


def test_device_control_null_message_falls_back_to_error_code(monkeypatch):
    class _FakeWs:
        def send(self, raw: str) -> None:
            pass

        def recv(self) -> str:
            return json.dumps({"ok": False, "error": "control_timeout", "message": None})

        def close(self, timeout: float = 0) -> None:
            pass

    import websocket
    monkeypatch.setattr(websocket, "create_connection", lambda url, **opts: _FakeWs())
    manager = object.__new__(PortForwardManager)
    manager._session_loader = lambda: {  # type: ignore[attr-defined]
        "user_id": "u", "device_id": "mac", "access_token": "token",
        "server_base_url": "https://flops.example",
    }
    with pytest.raises(PortFwdError) as caught:
        manager.device_status("windows")
    assert caught.value.code == "control_timeout"
    assert caught.value.message == "control_timeout"


# ---------------------------------------------------------------------- 逐流信用窗口


class _FakeMgr:
    def __init__(self) -> None:
        self.sent: List[Dict[str, Any]] = []
        self.data: List[bytes] = []

    def send_json(self, msg: Dict[str, Any]) -> None:
        self.sent.append(msg)

    def send_data(self, sid: int, payload: bytes) -> None:
        self.data.append(payload)

    def forget_stream(self, stream: Any) -> None:
        pass


def _stream(window: int = 1024) -> "tuple[FwdStream, _FakeMgr, socket.socket]":
    a, b = socket.socketpair()
    mgr = _FakeMgr()
    st = FwdStream(mgr, 1, a, "import", "g", window)  # type: ignore[arg-type]
    return st, mgr, b


def test_receiving_beyond_window_is_a_violation():
    st, mgr, peer = _stream(1024)
    st.on_data(b"x" * 1000)
    st.on_data(b"x" * 100)
    assert st.closed
    assert mgr.sent[-1] == {"type": "close", "stream": 1, "reason": "flow_control_violation"}
    peer.close()


def test_sender_stops_at_credit_and_resumes_on_credit():
    st, mgr, peer = _stream(1024)
    st.on_open_ok()
    st.start()
    peer.sendall(b"y" * 4096)
    time.sleep(0.3)
    assert sum(len(d) for d in mgr.data) == 1024  # 用完信用即停读本机 socket
    st.on_credit(1024)
    time.sleep(0.3)
    assert sum(len(d) for d in mgr.data) == 2048
    st.close("test")
    peer.close()


def test_credit_returned_only_after_local_write():
    st, mgr, peer = _stream(64 * 1024)
    st.on_open_ok()
    st.start()
    st.on_data(b"z" * 40000)
    got = b""
    deadline = time.time() + 5
    while len(got) < 40000 and time.time() < deadline:
        got += peer.recv(65536)
    time.sleep(0.2)
    credits = [m["n"] for m in mgr.sent if m.get("type") == "credit"]
    assert len(got) == 40000 and sum(credits) == 40000
    st.close("test")
    peer.close()


def test_fin_half_closes_local_socket():
    st, mgr, peer = _stream()
    st.on_open_ok()
    st.start()
    st.on_data(b"bye")
    st.on_fin()
    peer.settimeout(3)
    buf = b""
    while True:
        chunk = peer.recv(10)
        if not chunk:
            break
        buf += chunk
    assert buf == b"bye"
    st.close("test")
    peer.close()


def test_open_failure_closes_without_relay_echo():
    st, mgr, peer = _stream()
    st.on_open_fail("grant_invalid")
    assert st.closed and st.open_error == "grant_invalid"
    assert not any(m.get("type") == "close" for m in mgr.sent)
    peer.close()


def test_threads_exit_after_close():
    st, mgr, peer = _stream()
    st.on_open_ok()
    before = threading.active_count()
    st.start()
    st.close("test")
    time.sleep(0.3)
    assert threading.active_count() <= before
    peer.close()


def test_peer_done_drains_queue_before_closing():
    """对端正常收尾时本侧还有没写完的数据：不能丢，写完再关。"""
    st, mgr, peer = _stream(256 * 1024)
    st.on_open_ok()
    with st.cv:
        st.local_eof = True  # 本机客户端已半关（请求发完）
    payload = b"r" * 200_000
    st.on_data(payload)
    st.on_fin()
    st.start()
    st.on_peer_done()
    peer.settimeout(5)
    got = b""
    while True:
        chunk = peer.recv(65536)
        if not chunk:
            break
        got += chunk
    assert got == payload
    assert wait_closed(st)
    peer.close()


def wait_closed(st: FwdStream, timeout: float = 3.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if st.closed:
            return True
        time.sleep(0.02)
    return st.closed
