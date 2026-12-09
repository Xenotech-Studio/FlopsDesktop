from __future__ import annotations

import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from python_core.executor import coding_agent_install, coding_agents
from python_core.executor.coding_agent_proxy import (
    ALL_KEYS, HTTP_KEYS, MARKER, MEMBER_NO_PROXY, AgentConfigError, AgentProxySettings, LaunchPolicy,
    member_sandbox, proxy_url,
)
from python_core.executor.codex_app_server import ProtocolError
from python_core.portfwd import ControlServer
from python_core.portfwd.control import _encode, _recv_exact
from python_core.shared.service import runtime_service
from python_core.shared.storage import AppConfigStore, SessionStore


@pytest.fixture
def settings(tmp_path, monkeypatch):
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CURSOR_CONFIG_DIR", "XDG_CONFIG_HOME"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setattr(runtime_service, "_prepare_agy_new_session_queue_setting", lambda _sid: False)
    return AgentProxySettings(tmp_path, managed_claude_dir=tmp_path / "managed-claude")


def seed(settings, agent, data):
    path = settings.read(agent).path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data, encoding="utf-8")
    path.chmod(0o640)
    return path


@pytest.mark.parametrize("agent", ["codex", "claude", "cursor", "agy"])
def test_managed_local_direct_and_preserved_settings(settings, agent):
    initial = {
        "codex": "# keep\nexport http_proxy='http://one:80'\nHTTPS_PROXY=http://two:80\nNO_PROXY=localhost\nTOKEN=keep\n",
        "claude": json.dumps({"env": {"http_proxy": "http://one:80", "HTTPS_PROXY": "http://two:80",
                                     "NO_PROXY": "localhost", "TOKEN": "keep"}, "permissions": {}}),
        "cursor": "{}",
        "agy": '{"proxy":"http://one:80"}',
    }[agent]
    path = seed(settings, agent, initial)
    old = settings.read(agent)
    calls = []
    assert settings.launch(agent, None, calls.append) is None
    url = proxy_url("127.0.0.1:7890")
    if agent != "cursor":
        with pytest.raises(AgentConfigError, match="Confirm replacement"):
            settings.save(agent, "local", url, old.revision)
        assert path.read_text() == initial
    assert settings.save(agent, "local", url, old.revision, replace_existing=True)
    active = settings.launch(agent, None, calls.append)
    assert active.mode == "local" and all(active.values[key] == url for key in HTTP_KEYS)
    if agent == "cursor":
        assert active.values["NODE_USE_ENV_PROXY"] == "1"
    with pytest.raises(AgentConfigError, match="changed"):
        settings.save(agent, "direct", None, old.revision)
    assert settings.save(agent, "direct", None, settings.read(agent).revision, replace_existing=True)
    direct = settings.launch(agent, None, calls.append)
    assert direct.mode == "direct"
    env = {**dict.fromkeys(HTTP_KEYS + ALL_KEYS, "old"), "NO_PROXY": "localhost", "UNRELATED": "keep"}
    after = direct.environment(env)
    assert not any(key in after for key in HTTP_KEYS + ALL_KEYS)
    assert after["NO_PROXY"] == "localhost" and after["UNRELATED"] == "keep"
    assert not calls
    if agent in ("codex", "claude"):
        final = path.read_text()
        assert "localhost" in final and "TOKEN" in final and "keep" in final
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o640


def test_unrelated_names_and_ambiguous_dotenv_remain_unchanged(settings):
    path = seed(settings, "codex", 'OTHER="line one\nHTTP_PROXY=http://embedded\nline three"\n')
    before = path.read_bytes()
    with pytest.raises(AgentConfigError, match="ambiguous"):
        settings.read("codex")
    assert settings.launch("codex", None, None) is None
    assert path.read_bytes() == before
    path.write_text("ALL_PROXY=socks5://proxy:1080\nNO_PROXY=localhost\n")
    with pytest.raises(AgentConfigError, match="ALL_PROXY"):
        settings.save("codex", "direct", None, settings.read("codex").revision)
    assert path.read_text() == "ALL_PROXY=socks5://proxy:1080\nNO_PROXY=localhost\n"


def test_claude_native_config_conflict_and_legacy_cli_update(settings, tmp_path):
    path = seed(settings, "claude", '{"env":{"https_proxy":"http://old:8080","NO_PROXY":"localhost"},"permissions":{}}')
    settings.legacy_setup("claude", "http://new:8080")
    edited = json.loads(path.read_text())
    assert edited["permissions"] == {}
    assert edited["env"] == {"NO_PROXY": "localhost", **dict.fromkeys(HTTP_KEYS[:2] + ("https_proxy",), "http://new:8080")}
    assert MARKER not in edited["env"]
    project = tmp_path / "workspace" / ".claude"
    project.mkdir(parents=True)
    (project / "settings.local.json").write_text('{"env":{"http_proxy":"http://project:9090"}}')
    snap = settings.read("claude")
    settings.save("claude", "direct", None, snap.revision, replace_existing=True)
    with pytest.raises(AgentConfigError, match="overriding proxy"):
        settings.launch("claude", project.parent, None)


def test_external_change_before_replace_preserves_new_contents(settings, monkeypatch):
    path = seed(settings, "cursor", "{}")
    original = os.fsync

    def change(fd):
        original(fd)
        path.write_text('{"version":1,"mode":"direct"}')

    monkeypatch.setattr(os, "fsync", change)
    with pytest.raises(AgentConfigError, match="changed while saving"):
        settings.save("cursor", "local", "http://host:80", settings.read("cursor").revision)
    assert settings.read("cursor").mode == "direct"
    assert not list(path.parent.glob(".flops-proxy-*"))


@pytest.mark.parametrize("raw", ["http://proxy:0", "http://proxy:65536", "socks5://proxy:80",
                                 "http://user:secret@proxy:80", "http://proxy/path", "http://proxy?x",
                                 "x' ; Write-Output 'bad", "http://proxy\nkey", "http://host:"])
def test_invalid_proxy_origins(raw):
    with pytest.raises(AgentConfigError):
        proxy_url(raw)


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS transport")
def test_direct_command_after_login_environment(settings):
    settings.save("cursor", "direct", None, settings.read("cursor").revision)
    policy = settings.launch("cursor", None, None)
    shell = ('export HTTP_PROXY=http://shell HTTPS_PROXY=http://shell ALL_PROXY=socks5://shell '
             'all_proxy=socks5://shell NO_PROXY=localhost; ' + policy.command('/usr/bin/env'))
    env = subprocess.check_output(["/bin/sh", "-c", shell], text=True)
    assert not any(line.startswith(tuple(key + "=" for key in HTTP_KEYS + ALL_KEYS)) for line in env.splitlines())
    assert "NO_PROXY=localhost" in env.splitlines()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS managed launch")
@pytest.mark.parametrize("agent", ["codex", "claude", "cursor", "agy"])
def test_member_launch_keeps_bridge_and_local_bypass_after_shell_startup(settings, agent):
    snapshot = settings.read(agent)
    settings.save(agent, "member", None, snapshot.revision)
    policy = settings.launch(agent, None, lambda _: 17891)
    saved = snapshot.path.read_bytes()

    command = (
        "export HTTP_PROXY=http://wrong.invalid ALL_PROXY=http://wrong.invalid NO_PROXY='*'; "
        + policy.command("/usr/bin/env")
    )
    output = subprocess.check_output(["/bin/sh", "-c", command], text=True)
    env = dict(line.split("=", 1) for line in output.splitlines() if "=" in line)
    assert all(env[key] == "http://127.0.0.1:17891" for key in HTTP_KEYS)
    assert env["NO_PROXY"] == env["no_proxy"] == MEMBER_NO_PROXY
    assert "ALL_PROXY" not in env
    assert "sandbox-exec" not in command
    assert snapshot.path.read_bytes() == saved


@pytest.mark.skipif(sys.platform != "darwin", reason="member bridge policy uses the macOS network sandbox")
def test_member_network_sandbox_blocks_second_destination():
    with socket.socket() as proxy, socket.socket() as denied:
        for sock in (proxy, denied):
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            sock.settimeout(2)
        port, other = (sock.getsockname()[1] for sock in (proxy, denied))
        script = f"""import socket
socket.create_connection(("127.0.0.1", {port}), 2).close()
try:
    socket.create_connection(("127.0.0.1", {other}), 2)
except PermissionError:
    pass
else:
    raise SystemExit("second destination unexpectedly reachable")
"""
        subprocess.run([*member_sandbox(port), sys.executable, "-B", "-c", script], check=True, timeout=5)
        proxy.accept()[0].close()


@pytest.mark.parametrize(("agent", "content", "eligibility", "expected"), [
    ("codex", None, "eligible", "direct"),
    ("codex", "HTTP_PROXY=http://proxy:80\nHTTPS_PROXY=http://proxy:80\n", "eligible", "local"),
    ("codex", "HTTP_PROXY=http://proxy:80\nHTTPS_PROXY=http://other:80\n", "eligible", None),
    ("claude", '{"env":{"https_proxy":"http://proxy:80"}}', "eligible", "local"),
    ("claude", '{"env":{"HTTPS_PROXY":null}}', "eligible", None),
    ("cursor", None, "ineligible", "direct"),
    ("agy", '{"proxy":"http://proxy:80"}', "eligible", "member"),
    ("agy", '{"proxy":"http://proxy:80"}', "ineligible", "local"),
    ("agy", '{"proxy":"http://proxy:80"}', "unknown", None),
    ("agy", '{"proxy":"proxy:80"}', "ineligible", None),
    ("agy", '{"mode":"member"}', "ineligible", None),
    ("agy", None, "ineligible", "direct"),
])
def test_legacy_display_mode_is_read_only(settings, monkeypatch, agent, content, eligibility, expected):
    for key in HTTP_KEYS + ALL_KEYS:
        monkeypatch.delenv(key, raising=False)
    path = settings.read(agent).path if content is None else seed(settings, agent, content)
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = settings
    monkeypatch.setattr(service, "_eligibility", lambda: (eligibility, True))
    monkeypatch.setattr(service, "_bridge_support", lambda _agent: ("platform", None))
    monkeypatch.setattr(service, "bridge", lambda _agent: pytest.fail("read must not start a bridge"))

    result = service.get_config(agent)

    assert result["configured_mode"] == "legacy"
    assert result["display_mode"] == expected
    assert result["effective_mode"] == "unknown"
    assert settings.launch(agent, None, service.bridge) is None
    if content is None:
        assert not path.exists()
    else:
        assert path.read_text(encoding="utf-8") == content


def test_legacy_display_does_not_hide_external_override(settings, monkeypatch):
    for key in HTTP_KEYS + ALL_KEYS:
        monkeypatch.delenv(key, raising=False)
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = settings
    monkeypatch.setattr(service, "_bridge_support", lambda _agent: ("platform", None))
    managed = settings.managed_claude_dir
    managed.mkdir()
    (managed / "managed-settings.json").write_text('{"env":{"HTTPS_PROXY":"http://policy:80"}}')
    assert service.get_config("claude")["display_mode"] is None
    assert "proxy_conflict" in service.get_config("claude")["conflicts"]
    monkeypatch.setenv("HTTPS_PROXY", "http://inherited:80")
    assert service.get_config("cursor")["display_mode"] is None


@pytest.mark.skipif(sys.platform != "darwin", reason="Mac management API")
def test_membership_is_checked_only_for_member_launch(settings, monkeypatch):
    session = SimpleNamespace(user_id="fixture-user", server_base_url="https://fixture.invalid", access_token="dummy")
    service = coding_agents.CodingAgents(lambda: ["executor.agy.agent"], lambda: session)
    service.settings = settings
    monkeypatch.setattr(service, "_bridge_support", lambda agent: (None if agent == "agy" else "platform", None))
    eligibility = [(True, True)]
    calls = []

    def status(_session):
        calls.append(True)
        outcome = eligibility[-1]
        if outcome is None:
            raise coding_agents.ProxyError("status unavailable")
        return outcome

    monkeypatch.setattr(coding_agents, "member_status", status)
    assert service.list()["agents"][-1]["capability_tags"] == ["executor.agy.agent"]
    assert service.get_config("agy")["supported_modes"] == ["member", "local", "direct"]
    req = {"agent_id": "agy", "mode": "member", "expected_revision": settings.read("agy").revision}
    service.update_config(req)
    eligibility.append(None)
    assert service.get_config("agy")["configured_mode"] == "member"
    assert service.get_config("agy")["effective_mode"] == "blocked"
    with pytest.raises(AgentConfigError) as error:
        settings.launch("agy", None, service.bridge)
    assert error.value.code == "eligibility_unknown"
    eligibility.append((False, True))
    assert service.get_config("agy")["supported_modes"] == ["local", "direct"]
    with pytest.raises(AgentConfigError) as error:
        settings.launch("agy", None, service.bridge)
    assert error.value.code == "membership_required"
    settings.save("agy", "direct", None, settings.read("agy").revision)
    checked = len(calls)
    assert settings.launch("agy", None, service.bridge).mode == "direct"
    assert len(calls) == checked


@pytest.mark.skipif(sys.platform != "darwin", reason="Mac launch settings")
@pytest.mark.parametrize("agent", ["codex", "claude", "cursor", "agy"])
@pytest.mark.parametrize("background", [False, True])
def test_runtime_uses_policy_for_each_launch(settings, tmp_path, monkeypatch, agent, background):
    runtime = runtime_service.RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    runtime.coding_agents.settings = settings
    settings.save(agent, "local", "http://fixture:7890", settings.read(agent).revision)
    monkeypatch.setattr(runtime, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    resolver = getattr(runtime_service, agent + "_cli")
    resolve = "resolve_cursor_agent_cli" if agent == "cursor" else f"resolve_{agent}_cli"
    monkeypatch.setattr(resolver, resolve, lambda: ("/usr/bin/true", []) if agent in ("cursor", "codex") else "/usr/bin/true")

    class ReachedLauncher(BaseException):
        pass

    def assert_command(command, log_command):
        assert command.startswith("exec /usr/bin/env")
        assert "HTTP_PROXY=http://fixture:7890" in command
        assert "http://fixture:7890" not in log_command
        raise ReachedLauncher

    monkeypatch.setattr(runtime, "_run_agent_background",
                        lambda **kw: assert_command(kw["shell_cmd"], kw["log_command"]))
    monkeypatch.setattr(runtime_service, "run_via_user_shell",
                        lambda command, _cwd, **kw: assert_command(command, kw["log_command"]))
    with pytest.raises(ReachedLauncher):
        getattr(runtime, f"run_{agent}_agent")({"prompt": "fixture", "background": background})


def test_owner_guard_uses_original_policy_without_stopping_owner(settings, tmp_path):
    runtime = runtime_service.RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    runtime.coding_agents.settings = settings
    old = SimpleNamespace(launch_policy=None)
    runtime._coding_owner_guard("codex", str(tmp_path), old)
    settings.save("codex", "direct", None, settings.read("codex").revision)
    with pytest.raises(ProtocolError) as error:
        runtime._coding_owner_guard("codex", str(tmp_path), old)
    assert error.value.code == "agent_proxy_restart_required"
    old.launch_policy = runtime._coding_launch("codex", str(tmp_path))
    runtime._coding_owner_guard("codex", str(tmp_path), old)


@pytest.mark.skipif(os.name == "nt", reason="Unix socket")
def test_private_control_permissions_and_unknown_operation(monkeypatch):
    import struct
    from python_cli import ports_cli
    from python_core.portfwd import control

    with tempfile.TemporaryDirectory(prefix="flops-ca-") as folder:
        service = coding_agents.CodingAgents(lambda: ["executor.codex.agent"], lambda: None)
        server = ControlServer(None, Path(folder), namespace="coding-agents", dispatch=service.handle)
        assert server.start(), server.error
        try:
            path = Path(server.endpoint)
            assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
            assert stat.S_IMODE(path.stat().st_mode) == 0o600
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(server.endpoint)
                client.sendall(_encode({"op": "coding_agents.list"}))
                size = struct.unpack(">I", _recv_exact(client, 4))[0]
                assert json.loads(_recv_exact(client, size))["ok"]
            assert server.handle({"op": "coding_agents.get_config", "agent_id": "../codex"})["error"] == "unknown_agent"
            if sys.platform == "darwin":
                monkeypatch.setattr(ports_cli, "control_endpoint", lambda **_: server.endpoint)
                verification = ports_cli.call("coding_agents.verify_egress", control_namespace="coding-agents",
                                              agent_id="agy", fresh=True)
                assert verification["error"] == "membership_required"
            monkeypatch.setattr(control, "_peer_uid", lambda _client: os.getuid() + 1)
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(server.endpoint)
                with pytest.raises(OSError):
                    client.sendall(_encode({"op": "coding_agents.verify_egress", "agent_id": "agy", "fresh": True}))
                    _recv_exact(client, 4)
        finally:
            server.stop()


@pytest.mark.skipif(sys.platform not in coding_agents.MANAGED_PLATFORMS, reason="managed Core")
def test_verify_egress_checks_dispatch_and_leases_temporary_listener(settings, monkeypatch):
    from python_core.executor import member_proxy

    fixture = SimpleNamespace(user_id="synthetic-user", access_token="synthetic-token", device_id="device",
                              server_base_url="https://fixture.invalid")
    active = [None]
    service = coding_agents.CodingAgents(lambda: [], lambda: active[0])
    service.settings = settings
    agent = "agy"
    req = {"op": "coding_agents.verify_egress", "agent_id": agent, "fresh": True}
    def set_mode(mode):
        snapshot = settings.read(agent)
        settings.save(agent, mode, "http://local.invalid:7890" if mode == "local" else None,
                      snapshot.revision, replace_existing=True)
        return snapshot.path

    def check(stage, error=None, **changes):
        reply = service.handle({**req, **changes})
        assert set(reply) == {"available", "stage", "error", "elapsed_ms", "checked_at"}
        assert (reply["available"], reply["stage"], reply["error"]) == (error is None, stage, error)
        assert reply["elapsed_ms"] >= 0 and reply["checked_at"] > 0
        return reply

    monkeypatch.setitem(coding_agents.PROBES, agent, (pytest.fail, pytest.fail))
    monkeypatch.setattr(coding_agents, "AgyLogin", pytest.fail)
    check("request", "invalid_request", fresh=1)
    check("request", "invalid_request", host="private.example")
    check("authorization", "membership_required")
    active[0] = fixture
    check("configuration", "member_mode_required")
    for mode in ("direct", "local"):
        set_mode(mode)
        check("configuration", "member_mode_required")
    path = set_mode("member")
    before = path.read_bytes()
    calls, temp_proxies = [], []
    outcome = [None]

    def create(*args, **kwargs):
        proxy = member_proxy.MemberProxy(*args, **kwargs)
        assert kwargs["probe_agent"] == agent
        temp_proxies.append(proxy)
        return proxy

    def probe(port, host, deadline, *, probe_key):
        assert port == temp_proxies[-1].port and probe_key
        assert host in member_proxy.PROBE_TARGETS[agent] and deadline > time.monotonic()
        check("queue", "verification_busy")
        calls.append(host)
        if outcome[0] == "session_changed":
            active[0] = SimpleNamespace(**{**vars(fixture), "access_token": "replacement"})
            return None
        if outcome[0] == "configuration_changed":
            set_mode("direct")
            return None
        return outcome[0]

    monkeypatch.setattr(coding_agents, "MemberProxy", create)
    monkeypatch.setattr(member_proxy, "_probe_tls", probe)
    check("tls")
    assert len(calls) == 1
    for reason, stage in (("membership_required", "authorization"), ("tunnel_disconnected", "relay"),
                          ("probe_timeout", "deadline"), ("session_changed", "authorization")):
        outcome[0] = reason
        check(stage, reason)
    assert all(not proxy.listening for proxy in temp_proxies)
    assert not service._proxies and path.read_bytes() == before
    active[0] = fixture
    outcome[0] = "configuration_changed"
    check("configuration", "configuration_changed")
    assert not temp_proxies[-1].listening
    service.close()


@pytest.mark.skipif(sys.platform not in coding_agents.MANAGED_PLATFORMS, reason="managed Core")
def test_verify_egress_does_not_close_existing_listener(settings, monkeypatch):
    fixture = SimpleNamespace(user_id="synthetic-user", access_token="synthetic-token", device_id="device",
                              server_base_url="https://fixture.invalid")
    service = coding_agents.CodingAgents(lambda: [], lambda: fixture)
    service.settings = settings
    settings.save("agy", "member", None, settings.read("agy").revision)
    def verify(agent, **kwargs):
        assert agent == "agy" and kwargs["fresh"] is True and kwargs["authorize_cached"] is True
        assert kwargs["expected_identity"][1] == fixture.access_token
        return {"state": "available"}
    listener = SimpleNamespace(verify_egress=verify, close=pytest.fail)
    service._proxies[coding_agents._identity(fixture)] = listener
    monkeypatch.setattr(coding_agents, "MemberProxy", pytest.fail)
    reply = service.handle({"op": "coding_agents.verify_egress", "agent_id": "agy", "fresh": True})
    assert reply["available"] is True
    assert listener in service._proxies.values()


@pytest.mark.skipif(sys.platform != "darwin", reason="Mac Core installer")
def test_install_jobs_single_flight_idempotency_and_probes(monkeypatch):
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    ready, release = threading.Event(), threading.Event()
    availability = iter((False, True))
    monkeypatch.setitem(coding_agents.PROBES, "codex", (lambda force_refresh: next(availability), lambda: None))

    def install(agent, proxy, *, phase, quiet):
        assert (agent, proxy, quiet) == ("codex", "http://proxy:8080", True)
        phase("downloading")
        ready.set()
        assert release.wait(3)
        phase("executing")
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", install)
    req = {"agent_id": "codex", "idempotency_key": "same", "download_route": "local_proxy",
           "download_proxy_url": "proxy:8080"}
    job = service.start_install(req)
    try:
        assert ready.wait(2)
        assert service.start_install(req)["job_id"] == job["job_id"]
        assert service.install_status(job)["phase"] == "downloading"
        with pytest.raises(AgentConfigError) as error:
            service.start_install({**req, "idempotency_key": "other"})
        assert error.value.code == "install_busy"
    finally:
        release.set()
    deadline = time.monotonic() + 2
    while service.install_status(job)["state"] == "running" and time.monotonic() < deadline:
        time.sleep(0.01)
    assert service.install_status(job)["state"] == "succeeded"


def test_installer_uses_registered_url_and_argv_without_interpolation(monkeypatch):
    phases = []
    proxy = "http://my-proxy:8080"
    marker = b'"$BINARY_PATH" install'
    calls = []
    monkeypatch.setattr(coding_agent_install.sys, "platform", "darwin")

    def download(url, path, env, explicit_proxy):
        calls.append(url)
        assert path.name == "install.sh"
        assert explicit_proxy and env["HTTPS_PROXY"] == proxy
        assert not any(key.lower() == "no_proxy" for key in env)
        return marker + b"\n"

    def run(argv, **kw):
        assert argv[0] == "/bin/bash"
        assert marker not in Path(argv[1]).read_bytes()
        assert kw["env"]["HTTPS_PROXY"] == proxy
        assert proxy not in argv
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(coding_agent_install, "_download_installer", download)
    monkeypatch.setattr(coding_agent_install, "_verify_agy_installer", lambda source, windows: None)
    monkeypatch.setattr(coding_agent_install.subprocess, "run", run)
    assert coding_agent_install._run_install("agy", proxy, phase=phases.append, quiet=True) == 0
    assert phases == ["downloading", "executing"]
    assert calls == ["https://antigravity.google/cli/install.sh"]


def test_claude_proxy_edits_preserve_source_bytes(settings):
    initial = (
        ' {\r\n\t"permissions" : {"allow":["工具", "\\u0061"],"env":{"HTTP_PROXY":"nested"}},\r\n'
        '\t"e\\u006ev": { "HTTPS_PROXY" : "http:\\/\\/old:80", "OTHER" : "\\u00e9",'
        ' "FLOPS_CODING_AGENT_PROXY_MODE" : "local", "HTTP_PROXY":"http://old:80" },\r\n'
        '\t"model": "\\u6a21型"\r\n}\r\n'
    ).encode()
    path = seed(settings, "claude", "")
    path.write_bytes(initial)

    def save(mode, url=None):
        settings.save("claude", mode, url, settings.read("claude").revision, replace_existing=True)
        return path.read_bytes()

    local = save("local", "http://new:80")
    assert local == initial.replace(b'http:\\/\\/old:80', b"http://new:80").replace(b"http://old:80", b"http://new:80")
    bridge = save("member")
    if sys.platform == "darwin":
        bridge_url = b"http://127.0.0.1:17891"
        assert bridge == local.replace(b"http://new:80", bridge_url).replace(
            b'"local"', b'"member"'
        ).replace(
            b'"HTTP_PROXY":"' + bridge_url + b'"',
            b'"HTTP_PROXY":"' + bridge_url + b'", "http_proxy": "' + bridge_url
            + b'", "https_proxy": "' + bridge_url + b'"',
        )
        direct = save("direct")
        assert direct == bridge.replace(b'"member"', b'"direct"').replace(
            b'"HTTPS_PROXY" : "' + bridge_url + b'",', b""
        ).replace(
            b',"HTTP_PROXY"', b', "HTTP_PROXY"'
        ).replace(
            b'", "HTTP_PROXY":"' + bridge_url + b'", "http_proxy": "' + bridge_url
            + b'", "https_proxy": "' + bridge_url + b'"',
            b'"   ',
        )
    else:
        assert bridge == local.replace(b'"HTTPS_PROXY" : "http://new:80",', b"").replace(
            b', "HTTP_PROXY":"http://new:80"', b" "
        ).replace(b'"local"', b'"member"')
        direct = save("direct")
        assert direct == bridge.replace(b'"member"', b'"direct"')
    assert json.loads(direct)["env"] == {"OTHER": "é", MARKER: "direct"}


@pytest.mark.parametrize("initial, expected", [
    ('{"hooks":{"env":{"HTTP_PROXY":"nested"}}}',
     '{"hooks":{"env":{"HTTP_PROXY":"nested"}}, "env": {"FLOPS_CODING_AGENT_PROXY_MODE": "direct"}}'),
    ('{ "env": {\r\n\t} }', '{ "env": { "FLOPS_CODING_AGENT_PROXY_MODE": "direct"\r\n\t} }'),
])
def test_claude_missing_or_empty_env_keeps_surrounding_source(settings, initial, expected):
    path = seed(settings, "claude", "")
    path.write_bytes(initial.encode())
    settings.save("claude", "direct", None, settings.read("claude").revision)
    assert path.read_bytes() == expected.encode()


@pytest.mark.parametrize("agent, initial", [
    ("claude", '{"env": {}, // comments are invalid\n "model": "x"}'),
    ("claude", '{"env": {"HTTP_PROXY":"x", "HTTP_\\u0050ROXY":"y"}}'),
    ("claude", '{"permissions":{"x":1,"x":2}}'),
    ("claude", '{"env":{},}'),
    ("claude", '{"env":null}'),
    ("claude", '{"unknown":NaN}'),
    ("agy", '{"version":2,"mode":"direct","future":{}}'),
    ("cursor", '{"version":1,"mode":"local","proxy":[]}'),
    ("codex", "HTTP_PROXY=a\nHTTP_PROXY=b\n"),
    ("codex", "UNRELATED='multiple\nHTTP_PROXY=a\nlines'\n"),
    ("codex", "UNRELATED=continued\\\nHTTP_PROXY=a\n"),
])
def test_unsafe_proxy_edit_refuses_without_touching_file(settings, agent, initial):
    path = seed(settings, agent, initial)
    original = path.read_bytes()
    with pytest.raises(AgentConfigError) as err:
        settings.save(agent, "direct", None, "0" * 64)
    assert err.value.code == "config_unreadable"
    assert path.read_bytes() == original


def test_codex_preserves_export_spacing_and_inline_comments(settings):
    initial = (
        "# 标题\r\n  export HTTP_PROXY = 'http://old:80'  # 保留\r\n"
        'OTHER="字" # original\r\nHTTPS_PROXY=http://old:80\r\n'
        '# FLOPS_CODING_AGENT_PROXY_MODE=  local  \r\nFINAL=yes'
    ).encode()
    path = seed(settings, "codex", "")
    path.write_bytes(initial)
    settings.save("codex", "local", "http://new:80", settings.read("codex").revision, replace_existing=True)
    assert path.read_bytes() == initial.replace(b"http://old:80", b"http://new:80")
    settings.save("codex", "direct", None, settings.read("codex").revision, replace_existing=True)
    assert path.read_bytes() == (
        '# 标题\r\n    # 保留\r\nOTHER="字" # original\r\n'
        '# FLOPS_CODING_AGENT_PROXY_MODE=  direct  \r\nFINAL=yes'
    ).encode()


@pytest.mark.parametrize("agent", ["agy", "cursor"])
def test_flops_json_keeps_future_fields_and_native_file_bytes(settings, agent):
    extension = '"future" : {"mode":"opaque", "proxy":"\\u6a21型", "data":[1e+03,{}]}'
    initial = ('{\r\n  "version" : 1, "mode":"local", "proxy":"http://old:80",\r\n  ' + extension + '\r\n}').encode()
    path = seed(settings, agent, "")
    path.write_bytes(initial)
    native = path.with_name("settings.json" if agent == "agy" else "cli-config.json")
    native.write_bytes(b'{"fixture":true}\r\n')
    settings.save(agent, "local", "http://new:80", settings.read(agent).revision, replace_existing=True)
    assert path.read_bytes() == initial.replace(b"http://old:80", b"http://new:80")
    settings.save(agent, "direct", None, settings.read(agent).revision, replace_existing=True)
    assert path.read_bytes() == initial.replace(b'"local"', b'"direct"').replace(b'"proxy":"http://old:80",', b"")
    assert native.read_bytes() == b'{"fixture":true}\r\n'


def test_malformed_claude_proxy_value_is_not_repaired_by_any_writer(settings):
    initial = '{"env":{"HTTP_PROXY":{"future":"shape"},"UNRELATED":"keep"}}'
    path = seed(settings, "claude", initial)
    with pytest.raises(AgentConfigError, match="must be strings"):
        settings.save("claude", "direct", None, settings.read("claude").revision, replace_existing=True)
    with pytest.raises(AgentConfigError, match="must be strings"):
        settings.legacy_setup("claude", "http://new:80")
    assert path.read_bytes() == initial.encode()


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS sandboxed version gate")
@pytest.mark.parametrize(("stdout", "returncode", "reason", "version"), [
    ("codex-cli 0.172.0\n", 0, None, "0.172.0"),
    ("codex-cli 0.172.1\n", 0, "cli_build", "0.172.1"),
    ("warning: /private/test/config\n0.172.1\n", 0, "cli_build", None),
    ("codex-cli 0.172.1\n", 1, "cli_version_unavailable", None),
    ("", 0, "cli_version_unavailable", None),
])
def test_codex_bridge_config_reports_safe_version_and_keeps_gate(settings, monkeypatch, stdout, returncode, reason, version):
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = settings
    monkeypatch.setattr(service, "_eligibility", lambda: ("eligible", True))
    monkeypatch.setattr(coding_agents, "websocket", object())
    monkeypatch.setitem(coding_agents.PROBES, "codex", (None, lambda: sys.executable))
    def version_probe(argv, **kwargs):
        assert argv[-2:] == [sys.executable, "--version"]
        return SimpleNamespace(stdout=stdout, returncode=returncode)

    monkeypatch.setattr(coding_agents.subprocess, "run", version_probe)
    config = service.get_config("codex")
    assert config["bridge_unsupported_reason"] == reason
    assert config["cli_version"] == version
    assert config["bridge_supported"] == ("member" in config["supported_modes"]) == (reason is None)


@pytest.mark.parametrize("platform", ["darwin", "win32", "linux"])
@pytest.mark.parametrize("version", ["2026.10.01-e373342", "arbitrary-cli 1.2.3"])
def test_cursor_preview_requires_vendor_build_format_and_supported_platform(settings, monkeypatch, platform, version):
    if platform == "darwin" and not Path("/usr/bin/sandbox-exec").is_file():
        pytest.skip("requires macOS sandbox executable")
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = settings
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setattr(service, "_eligibility", lambda: ("eligible", True))
    monkeypatch.setattr(coding_agents, "websocket", object())
    monkeypatch.setitem(coding_agents.PROBES, "cursor", (pytest.fail, lambda: sys.executable))
    calls = []
    def probe(argv, **_):
        calls.append(argv)
        return SimpleNamespace(stdout=version + "\n", returncode=0)

    monkeypatch.setattr(coding_agents.subprocess, "run", probe)
    config = service.get_config("cursor")
    if platform == "linux":
        assert not calls and config["bridge_supported"] and "member" in config["supported_modes"]
        assert config["cli_version"] is None and config["bridge_enforcement"] == "process_proxy"
    elif version.startswith("2026"):
        assert config["bridge_supported"] and "member" in config["supported_modes"]
        assert config["cli_version"] == version
        assert calls[0][-2:] == [sys.executable, "--version"]
    else:
        assert config["bridge_unsupported_reason"] == "cli_build" and config["cli_version"] is None


@pytest.mark.skipif(sys.platform != "darwin", reason="macOS AGY member policy")
def test_agy_member_bridge_does_not_probe_or_gate_version(settings, monkeypatch):
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = settings
    monkeypatch.setattr(coding_agents, "websocket", object())
    monkeypatch.setitem(coding_agents.PROBES, "agy", (None, lambda: sys.executable))
    monkeypatch.setattr(coding_agents.subprocess, "run", lambda *a, **k: pytest.fail("AGY must not probe its version"))
    monkeypatch.setattr(service, "_eligibility", lambda: ("eligible", True))

    config = service.get_config("agy")
    assert config["bridge_supported"] and "member" in config["supported_modes"]
    assert config["cli_version"] is None and config["bridge_unsupported_reason"] is None
    service._require_member("agy")
    policy = settings.save("agy", "member", None, settings.read("agy").revision)
    assert policy
    launch = settings.launch("agy", None, lambda _: 19854)
    assert launch.values["HTTPS_PROXY"] == "http://127.0.0.1:19854"
    assert launch.values["NO_PROXY"] == MEMBER_NO_PROXY
    assert "sandbox-exec" not in launch.command("agy")

    monkeypatch.setattr(service, "_eligibility", lambda: ("eligible", False))
    with pytest.raises(AgentConfigError) as error:
        service._require_member("agy")
    assert error.value.code == "bridge_unavailable"
    monkeypatch.setattr(coding_agents, "websocket", None)
    assert service.get_config("agy")["bridge_unsupported_reason"] == "transport"


@pytest.mark.parametrize("platform", ["darwin", "win32"])
def test_agy_settings_and_retired_status_do_not_start_terminal(settings, monkeypatch, platform):
    service = coding_agents.CodingAgents(lambda: ["executor.agy.agent"], lambda: None)
    service.settings = settings
    monkeypatch.setattr(sys, "platform", platform)
    monkeypatch.setitem(coding_agents.PROBES, "agy", (pytest.fail, lambda: "fixture-agy"))
    monkeypatch.setattr(service, "_agy_launch", pytest.fail)
    monkeypatch.setattr(coding_agents, "AgyLogin", pytest.fail)
    assert any(agent["available"] for agent in service.list()["agents"] if agent["agent_id"] == "agy")
    assert service.get_config("agy")
    for op in ("check_agy_login", "login_start"):
        with pytest.raises(AgentConfigError):
            service.handle({"op": f"coding_agents.{op}", "login_id": "00000000-0000-0000-0000-000000000000"})


def test_agy_availability_is_lookup_only(monkeypatch):
    monkeypatch.setattr(coding_agents.agy_cli, "resolve_agy_cli", lambda: "agy.exe")
    monkeypatch.setattr(coding_agents.subprocess, "run", pytest.fail)
    assert coding_agents.agy_cli.agy_cli_available()
    assert coding_agents.agy_cli.agy_cli_available(force_refresh=True)
