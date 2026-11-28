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
    ALL_KEYS, HTTP_KEYS, MARKER, AgentConfigError, AgentProxySettings, LaunchPolicy, member_sandbox, proxy_url,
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
    return AgentProxySettings(tmp_path)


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
    assert edited["env"] == {"NO_PROXY": "localhost", "HTTP_PROXY": "http://new:8080", "HTTPS_PROXY": "http://new:8080"}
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


@pytest.mark.skipif(sys.platform != "darwin", reason="Mac management API")
def test_membership_is_checked_only_for_member_launch(settings, monkeypatch):
    session = SimpleNamespace(user_id="fixture-user", server_base_url="https://fixture.invalid", access_token="dummy")
    service = coding_agents.CodingAgents(lambda: ["executor.agy.agent"], lambda: session)
    service.settings = settings
    monkeypatch.setattr(service, "_bridge_supported", lambda agent: agent == "agy")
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
            monkeypatch.setattr(control, "_peer_uid", lambda _client: os.getuid() + 1)
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(2)
                client.connect(server.endpoint)
                with pytest.raises(OSError):
                    client.sendall(_encode({"op": "coding_agents.list"}))
                    _recv_exact(client, 4)
        finally:
            server.stop()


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

    class Response:
        def __enter__(self): return self
        def __exit__(self, *_exc): return None
        def geturl(self): return "https://antigravity.google/cli/install.sh"
        def read(self, _limit): return marker + b"\n"

    def opener(proxy_handler, _redirect):
        assert proxy_handler.proxies == {"http": proxy, "https": proxy}
        return SimpleNamespace(open=lambda url, timeout: calls.append((url, timeout)) or Response())

    def run(argv, **kw):
        assert argv[0] == "/bin/bash"
        assert marker not in Path(argv[1]).read_bytes()
        assert kw["env"]["HTTPS_PROXY"] == proxy
        assert proxy not in argv
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(coding_agent_install.urllib.request, "build_opener", opener)
    monkeypatch.setattr(coding_agent_install.subprocess, "run", run)
    assert coding_agent_install._run_install("agy", proxy, phase=phases.append, quiet=True) == 0
    assert phases == ["downloading", "executing"]
    assert calls == [("https://antigravity.google/cli/install.sh", 30)]
