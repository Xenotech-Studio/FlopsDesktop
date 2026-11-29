"""Windows coding-agent management fixtures. Vendor installers are always substituted."""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from python_cli import install_agents, ports_cli
from python_core import portfwd
from python_core.executor import agy_settings, coding_agents, shell_runner
from python_core.executor.coding_agent_proxy import AgentProxySettings, AgentConfigError, LaunchPolicy
from python_core.shared.service import server


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    home = tmp_path / "home"
    home.mkdir()
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"):
        monkeypatch.delenv(key, raising=False)
    for key in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(key, str(home))
    settings = AgentProxySettings(home, managed_claude_dir=home / "managed")
    service = coding_agents.CodingAgents(lambda: ["executor.codex.agent"], lambda: None)
    service.settings = settings
    monkeypatch.setitem(coding_agents.PROBES, "agy", (pytest.fail, lambda: None))
    return service, home


@pytest.mark.parametrize("agent", ["codex", "claude", "cursor", "agy"])
def test_windows_config_and_owner_copy_in_real_files(isolated, monkeypatch, agent):
    service, home = isolated
    monkeypatch.setattr(sys, "platform", "win32")
    calls = []
    monkeypatch.setattr(agy_settings, "_copy_windows_dacl",
                        lambda old, temporary: calls.append((old, Path(temporary).read_bytes())))
    cfg = service.get_config(agent)
    assert cfg["supported_modes"] == ["local", "direct"]
    assert cfg["configured_mode"] == "legacy"
    assert service.settings.launch(agent, home, pytest.fail) is None
    path = Path(cfg["config_file"])
    assert path.is_relative_to(home)
    local = service.update_config({"agent_id": agent, "mode": "local", "proxy_url": "127.0.0.1:8080",
                                   "expected_revision": cfg["revision"]})
    assert local["effective_mode"] == "local"
    assert not calls
    launch = service.settings.launch(agent, home, pytest.fail)
    assert "$env:HTTPS_PROXY = 'http://127.0.0.1:8080'" in launch.command("& cli")
    direct = service.update_config({"agent_id": agent, "mode": "direct", "expected_revision": local["revision"],
                                    "accept_replace_http_proxy_keys": True})
    assert calls == [(path, b"")]
    assert direct["effective_mode"] == "direct"
    assert "127.0.0.1:8080" not in path.read_text()
    env = service.settings.launch(agent, home, pytest.fail).environment(
        {"HTTP_PROXY": "ambient", "https_proxy": "ambient", "All_Proxy": "ambient", "NO_PROXY": "keep"}
    )
    assert env["NO_PROXY"] == "keep" and "HTTP_PROXY" not in env and "All_Proxy" not in env

    before = path.read_bytes()

    def deny_permissions(_old, temp):
        assert Path(temp).read_bytes() == b""
        raise PermissionError("ACL cannot be copied")

    monkeypatch.setattr(agy_settings, "_copy_windows_dacl", deny_permissions)
    with pytest.raises(AgentConfigError) as error:
        service.update_config({"agent_id": agent, "mode": "local", "proxy_url": "127.0.0.1:8080",
                               "expected_revision": direct["revision"]})
    assert error.value.code == "config_not_writable"
    assert path.read_bytes() == before
    assert not list(path.parent.glob(".flops-proxy-*"))


def test_claude_fixture_does_not_read_ancestor_config(isolated, monkeypatch):
    service, home = isolated
    outside = home.parent / ".claude" / "settings.json"
    outside.parent.mkdir()
    outside.write_text('{"env":{"HTTPS_PROXY":"http://outside.invalid"}}')
    cwd = home / "workspace"
    cwd.mkdir()
    from python_core.executor import coding_agent_proxy
    original = coding_agent_proxy._read

    def restrict(path):
        assert path.is_relative_to(home), f"unexpected read: {path}"
        return original(path)

    monkeypatch.setattr(coding_agent_proxy, "_read", restrict)
    state = service.get_config("claude")
    service.update_config({"agent_id": "claude", "mode": "direct", "expected_revision": state["revision"]})
    assert service.settings.launch("claude", cwd, pytest.fail).mode == "direct"


def test_windows_agy_capability_and_other_agents(isolated, monkeypatch):
    service, home = isolated
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(coding_agents, "websocket", object())
    monkeypatch.setattr(service, "_eligibility", lambda: ("eligible", True))
    monkeypatch.setitem(coding_agents.PROBES, "agy", (pytest.fail, lambda: sys.executable))
    path = service.settings.read("agy").path
    path.parent.mkdir(parents=True)
    path.write_text('{"proxy":"http://fixture.invalid"}')
    assert service.settings.launch("agy", home, pytest.fail) is None
    config = service.get_config("agy")
    assert config["supported_modes"] == ["member", "local", "direct"]
    assert config["bridge_enforcement"] == "process_proxy"
    assert config["proxy_url"] == "http://fixture.invalid"
    for agent in ("codex", "claude", "cursor"):
        config = service.get_config(agent)
        assert config["supported_modes"] == ["local", "direct"]
        assert config["bridge_unsupported_reason"] == "platform"
        with pytest.raises(AgentConfigError, match="not verified"):
            service._require_member(agent)
    monkeypatch.setitem(coding_agents.PROBES, "agy", (pytest.fail, lambda: None))
    assert service.get_config("agy")["bridge_unsupported_reason"] == "cli_missing"
    monkeypatch.setattr(coding_agents, "websocket", None)
    assert service.get_config("agy")["bridge_unsupported_reason"] == "transport"



def test_windows_core_starts_independent_control_and_runs_shared_installer(isolated, monkeypatch):
    service, _ = isolated
    monkeypatch.setattr(sys, "platform", "win32")
    install = []
    probes = iter((False, True))
    monkeypatch.setitem(coding_agents.PROBES, "codex", (lambda **_: next(probes), lambda: None))
    monkeypatch.setattr(coding_agents, "_run_install",
                        lambda agent, proxy, **kw: install.append((agent, proxy, kw["quiet"])) or 0)
    monkeypatch.setenv("FLOPS_PORTFWD_DISABLE", "1")

    def control(manager, _directory, *, namespace, dispatch):
        assert manager is None and namespace == "coding-agents"
        assert dispatch({"op": "coding_agents.list"})["agents"][0]["install_supported"]
        return SimpleNamespace(start=lambda: True)

    monkeypatch.setattr(portfwd, "ControlServer", control)
    assert server._start_coding_agent_control(SimpleNamespace(coding_agents=service))
    result = service.handle({"op": "coding_agents.start_install", "agent_id": "codex", "idempotency_key": "win",
                             "download_route": "local_proxy", "download_proxy_url": "127.0.0.1:8080"})
    deadline = time.monotonic() + 3
    while result["state"] == "running" and time.monotonic() < deadline:
        result = service.install_status(result)
        time.sleep(0.01)
    assert result["state"] == "succeeded"
    assert install == [("codex", "http://127.0.0.1:8080", True)]


def test_windows_duplex_sets_policy_at_execution_boundary(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "platform", "win32")
    executable = str(tmp_path / "tool's path" / "codex.cmd")
    monkeypatch.setattr(shell_runner.shutil, "which", lambda name: name)
    expected = object()

    def spawn(argv, **kwargs):
        assert "-NoProfile" in argv
        script = Path(argv[-1]).read_text(encoding="utf-8-sig")
        assert script.count("Remove-Item Env:HTTP_PROXY ") == 1
        assert script.index("Remove-Item Env:ALL_PROXY ") < script.index("& '")
        assert "tool''s path" in script and "NO_PROXY" not in script
        assert kwargs["stdin"] == subprocess.PIPE
        return expected

    monkeypatch.setattr(shell_runner.subprocess, "Popen", spawn)
    proc, script = shell_runner.popen_windows_cli_pipes([executable, "app-server"], str(tmp_path), {},
                                                       launch_policy=LaunchPolicy("direct", {}))
    try:
        assert proc is expected
    finally:
        Path(script).unlink(missing_ok=True)


def test_windows_listener_stops_without_connecting_to_itself(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "platform", "win32")
    fake = SimpleNamespace(current_user_sid=lambda: "fixture-sid")
    monkeypatch.setitem(sys.modules, "python_core.portfwd.winsec", fake)
    monkeypatch.setattr(portfwd, "winsec", fake, raising=False)
    control = portfwd.ControlServer(None, tmp_path, namespace="coding-agents")
    created, closed = [], []
    fake.create_pipe = lambda path, **kwargs: created.append((path, kwargs)) or 123
    fake.poll_pipe_client = lambda handle: False
    fake.close_handle = closed.append
    try:
        assert control.start()
        assert created[0][0].startswith(r"\\.\pipe\flops-coding-agents-")
        assert created[0][1] == {"first": True, "nonblocking": True}
    finally:
        control.stop()
    assert closed == [123]
    assert not control._thread.is_alive()


@pytest.mark.parametrize("same_user", [False, True])
def test_windows_control_checks_peer_before_dispatch(monkeypatch, same_user, tmp_path):
    import struct

    body = b'{"op":"coding_agents.list"}'
    calls = []
    fake = SimpleNamespace(
        pipe_client_pid=lambda _: 42,
        process_user_sid=lambda _: "fixture-sid" if same_user else "other-user",
        current_user_sid=lambda: "fixture-sid",
        read_exact=lambda _handle, count, _deadline, **_kw: struct.pack(">I", len(body)) if count == 4 else body,
        write_all=lambda _handle, frame: calls.append(json.loads(frame[4:])),
        wait_for_pipe_reader=lambda *_: None,
        close_handle=lambda _: None,
    )
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(portfwd, "winsec", fake, raising=False)
    control = portfwd.ControlServer(None, tmp_path, namespace="coding-agents", dispatch=lambda _: {"agents": []})
    assert control._slots.acquire(blocking=False)
    control._windows_client(123)
    assert calls == ([{"ok": True, "result": {"agents": []}}] if same_user else [])


@pytest.mark.parametrize("failure, fallback", [("missing", True), ("unknown", False), ("poll_missing", False)])
def test_windows_cli_never_retries_delivered_install(monkeypatch, failure, fallback):
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(install_agents.time, "sleep", lambda _: None)
    monkeypatch.setattr(install_agents, "_core_absent", lambda _: True)
    calls, offline = [], []
    monkeypatch.setattr(install_agents, "_dispatch", lambda args, install: install("codex", None))
    monkeypatch.setattr(install_agents, "_run_install", lambda *args: offline.append(args) or 0)

    def call(op, **payload):
        assert payload["control_namespace"] == "coding-agents"
        calls.append(op)
        if failure == "missing" or op.endswith("install_status"):
            raise ports_cli.ControlEndpointMissing("core_not_running", "missing")
        if failure == "unknown":
            raise ports_cli.ControlError("control_unavailable", "reply lost")
        return {"state": "running", "phase": "queued", "job_id": "fixture"}

    monkeypatch.setattr(install_agents, "call", call)
    assert install_agents.dispatch(SimpleNamespace(install_cmd="codex", force=False)) == (0 if fallback else 1)
    assert bool(offline) == fallback
    assert calls.count("coding_agents.start_install") == 1


def test_dacl_equivalence_keeps_aces_owner_protection_and_live_inheritance():
    protected = agy_settings._DACL_PROTECTED
    inherited = agy_settings._DACL_AUTO_INHERITED
    requested = agy_settings._DACL_AUTO_INHERIT_REQ
    owner, entries = b"owner", (b"deny ACE", b"allow ACE")
    same = agy_settings._same_windows_dacl

    assert same((owner, entries, protected | inherited), (owner, entries, protected))
    assert not same((owner, entries, inherited), (owner, entries, 0))
    assert not same((owner, entries, protected), (owner, entries, 0))
    assert not same((owner, entries, protected | requested), (owner, entries, protected))
    assert not same((owner, entries, protected), (b"other owner", entries, protected))
    assert not same((owner, entries, protected), (owner, entries[::-1], protected))
    assert not same((owner, entries, protected), (owner, (b"allow ACE",), protected))


def test_protected_dacl_records_only_verified_ai_metadata_change(caplog):
    protected = agy_settings._DACL_PROTECTED
    inherited = agy_settings._DACL_AUTO_INHERITED
    original = (b"owner", (b"ACE",), protected | inherited)
    with caplog.at_level("INFO", logger=agy_settings.__name__):
        agy_settings._verify_windows_dacl(original, (b"owner", (b"ACE",), protected))
        with pytest.raises(OSError, match="access rules"):
            agy_settings._verify_windows_dacl(original, (b"owner", (b"other ACE",), protected))
    assert len(caplog.records) == 1
    assert "flag changed from True to False" in caplog.text


def _windows_acl_contract(sddl):
    owner, separator, dacl = sddl.partition("D:")
    assert owner.startswith("O:") and separator
    flags, ace_start, entries = dacl.partition("(")
    if "P" in flags:
        # SDDL AI on a protected file is historical metadata. Never normalize
        # its protection flag, owner, ACE flags, or entries.
        flags = flags.replace("AI", "")
    return owner, flags, ace_start + entries


@pytest.mark.skipif(sys.platform != "win32", reason="native Windows pipe and file security")
@pytest.mark.parametrize("protected", [False, True])
def test_native_windows_pipe_restart_and_config_dacl(isolated, monkeypatch, protected, record_property):
    from python_core.portfwd import winsec

    service, home = isolated
    monkeypatch.setattr(ports_cli, "session_dir", lambda: home)
    monkeypatch.setattr(agy_settings, "settings_path", lambda *_: pytest.fail("unexpected AGY native settings"))
    path = service.settings.read("codex").path
    path.parent.mkdir()
    path.write_text("# fixture\n")
    sid = winsec.current_user_sid()
    inheritance = ["/inheritance:r"] if protected else []
    subprocess.run(["icacls.exe", str(path), *inheritance, "/grant:r", f"*{sid}:(F)"],
                   check=True, capture_output=True, timeout=10)
    env = {**os.environ, "FLOPS_TEST_CONFIG_FILE": str(path)}

    def access_sddl():
        return subprocess.check_output(
            ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
             "(Get-Acl -LiteralPath $env:FLOPS_TEST_CONFIG_FILE).GetSecurityDescriptorSddlForm('Owner, Access')"],
            env=env, text=True, timeout=10,
        ).strip()

    acl_before = access_sddl()
    assert ("P" in acl_before.partition("D:")[2].partition("(")[0]) == protected
    record_property("initial_sddl", acl_before)
    for mode in ("local", "direct"):
        control = portfwd.ControlServer(None, home, namespace="coding-agents", dispatch=service.handle)
        assert control.start(), control.error
        idle_client = None
        try:
            state = ports_cli.call("coding_agents.get_config", control_namespace="coding-agents", agent_id="codex")
            update = ports_cli.call("coding_agents.update_config", control_namespace="coding-agents", agent_id="codex",
                                    mode=mode, expected_revision=state["revision"], accept_replace_http_proxy_keys=True,
                                    **({"proxy_url": "127.0.0.1:9"} if mode == "local" else {}))
            assert update["effective_mode"] == mode
            acl_after = access_sddl()
            record_property(f"{mode}_sddl", acl_after)
            assert _windows_acl_contract(acl_after) == _windows_acl_contract(acl_before)
            idle_client = winsec.open_pipe_client(control.endpoint)
        finally:
            try:
                control.stop()
            finally:
                if idle_client is not None:
                    winsec.close_handle(idle_client)
        assert not control._thread.is_alive()
        assert not control._windows_workers
    assert "# fixture" in path.read_text()


@pytest.mark.skipif(sys.platform != "win32", reason="native Windows runtime lifecycle")
def test_native_windows_core_bootstraps_control_with_port_forwarding_disabled(isolated, monkeypatch):
    import http.client
    import socket

    _, home = isolated
    monkeypatch.setattr(ports_cli, "session_dir", lambda: home / ".flops-desktop")
    root = Path(__file__).resolve().parents[2]
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    env = {**os.environ, "FLOPS_PORTFWD_DISABLE": "1", "ProgramFiles": str(home / "program-files")}
    log = home / "fixture-core.log"
    with log.open("wb") as output:
        proc = subprocess.Popen([sys.executable, "-B", str(root / "python_core" / "runtime.py"), "--port", str(port)],
                                cwd=home, env=env, stdout=output, stderr=subprocess.STDOUT)
    identity = None

    def request_fixture_http(method, path, payload=None):
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1)
        try:
            conn.request(method, path, json.dumps(payload) if payload is not None else None,
                         {"Content-Type": "application/json"})
            reply = conn.getresponse()
            return reply.status, json.loads(reply.read())
        finally:
            conn.close()

    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and proc.poll() is None:
            try:
                status, value = request_fixture_http("GET", "/health")
                if status == 200 and value.get("pid") == proc.pid:
                    identity = value
                    break
            except OSError:
                pass
            time.sleep(0.1)
        assert identity, log.read_text(encoding="utf-8", errors="replace")
        state = ports_cli.call("coding_agents.get_config", control_namespace="coding-agents", agent_id="claude")
        assert Path(state["config_file"]).is_relative_to(home)
        result = ports_cli.call("coding_agents.update_config", control_namespace="coding-agents",
                                agent_id="claude", mode="direct", expected_revision=state["revision"])
        assert result["effective_mode"] == "direct"
        assert request_fixture_http("POST", "/core/coding_agents/start_install", {})[0] == 404
    finally:
        if proc.poll() is None:
            if identity is not None:
                request_fixture_http("POST", "/core/runtime/shutdown-verified",
                     {"pid": proc.pid, "shutdown_token": identity["shutdown_token"]})
            else:
                proc.terminate()
            proc.wait(timeout=10)
