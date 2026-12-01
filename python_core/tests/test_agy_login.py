import base64
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from python_core.executor import agy_login, coding_agents
from python_core.executor.coding_agent_proxy import AgentProxySettings


macos_only = pytest.mark.skipif(sys.platform != "darwin", reason="macOS AGY login")


def _poll(service, request, predicate):
    output = bytearray()
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        result = service.handle(request)
        output.extend(base64.b64decode(result["output"]))
        if predicate(output):
            return output
        time.sleep(0.02)
    pytest.fail("mock login did not reach the expected terminal state")


@macos_only
@pytest.mark.parametrize("mode", ["direct", "local", "member"])
def test_login_launch_policy_and_interaction(tmp_path, monkeypatch, mode):
    opener = tmp_path / "open"
    opener.write_text("#!/bin/sh\nprintf 'native-opener\\n'\n", encoding="utf-8")
    opener.chmod(0o700)
    executable = tmp_path / "agy"
    executable.write_text(
        f"#!{sys.executable}\n"
        "import os, shutil, subprocess\n"
        "assert os.isatty(0) and os.isatty(1)\n"
        "print(os.environ['FLOPS_TEST_AGY_ENV'], os.environ.get('HTTPS_PROXY', 'direct'), flush=True)\n"
        "line = input()\n"
        f"assert shutil.which('open') == {str(opener)!r}\n"
        "subprocess.run(['open', 'synthetic-target'], check=True)\n"
        "print(line, os.get_terminal_size().columns, flush=True)\n"
        "input()\n",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", f"{tmp_path}:{os.defpath}")
    monkeypatch.setenv("HTTPS_PROXY", "http://ambient.invalid:9876")
    monkeypatch.setenv("FLOPS_TEST_AGY_ENV", "inherited")
    monkeypatch.setitem(coding_agents.PROBES, "agy", (None, lambda: str(executable)))
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = AgentProxySettings(tmp_path)
    monkeypatch.setattr(service, "bridge", lambda _agent: 19854)
    bridge_status = {"state": "available", "reason": "probe_passed", "checked_at": 123}
    if mode == "member":
        denied = {"state": "unavailable", "reason": "probe_timeout", "checked_at": 122}
        listener = SimpleNamespace(terminal_status=lambda _agent: bridge_status)

        def verify(_agent, policy):
            assert policy.mode == "member"
            return listener

        monkeypatch.setattr(service, "verify_launch", verify)
    proxy = "http://127.0.0.1:19854" if mode in ("local", "member") else None
    initial = service.settings.read("agy")
    service.settings.save("agy", mode, proxy if mode == "local" else None, initial.revision)
    path = initial.path
    expected_config = path.read_bytes()
    login_id = "00000000-0000-4000-8000-000000000000"
    req = {"op": "coding_agents.login_exchange", "login_id": login_id, "cols": 97, "rows": 31}
    try:
        if mode == "member":
            with monkeypatch.context() as blocked:
                def failed(*_):
                    raise coding_agents.BridgeProbeError(denied)

                blocked.setattr(service, "verify_launch", failed)
                assert service.handle({**req, "op": "coding_agents.login_start_native"}) == {
                    "error": "bridge_probe_failed", "bridge": denied,
                }
                assert service._agy_login is None
        start = service.handle({**req, "op": "coding_agents.login_start_native"})
        assert start == ({"bridge": {**bridge_status, "sequence": 1}} if mode == "member" else {})
        login = service._agy_login
        assert login is not None
        output = _poll(service, req, lambda output: b"inherited" in output)
        assert (proxy or "direct").encode() in output
        with pytest.raises(coding_agents.AgentConfigError, match="already running"):
            service.handle({**req, "op": "coding_agents.login_start_native",
                            "login_id": "00000000-0000-4000-8000-000000000001"})
        result = service.handle({**req, "text": base64.b64encode(b"synthetic-code\r").decode()})
        assert result["written"] == len(b"synthetic-code\r")
        _poll(service, req, lambda output: b"synthetic-code 97" in output and b"native-opener" in output)
        assert path.read_bytes() == expected_config
        service.handle({**req, "op": "coding_agents.login_close"})
        assert not login.running()
        assert not os.path.exists(login._dir.name)
        assert login.exchange()["output"] == ""
        with pytest.raises(ChildProcessError):
            os.waitpid(login._pid, os.WNOHANG)
    finally:
        service.close()


@pytest.fixture
def short_control_home(monkeypatch):
    # macOS caps Unix socket paths below the length of some pytest temp paths.
    with tempfile.TemporaryDirectory(prefix="flops-pty-", dir="/tmp") as directory:
        monkeypatch.setenv("HOME", directory)
        yield Path(directory)


@macos_only
@pytest.mark.parametrize(("agent", "mode"), [
    ("codex", "legacy"), ("codex", "member"), ("claude", "direct"),
    ("claude", "member"), ("cursor", "local"), ("cursor", "member"), ("agy", "local"),
])
def test_managed_agent_terminal_pty(tmp_path, monkeypatch, short_control_home, agent, mode):
    from python_cli.ports_cli import call
    from python_core.portfwd.control import ControlServer

    executable = tmp_path / agent
    executable.write_text(
        f"#!{sys.executable}\n"
        "import os, sys\n"
        "assert os.isatty(0) and os.isatty(1)\n"
        f"assert os.path.basename(sys.argv[0]) == {agent!r}\n"
        "print('ready', os.path.basename(os.getcwd()), os.environ.get('HTTPS_PROXY', 'direct'), "
        "os.environ.get('NODE_USE_ENV_PROXY', '-'), len(sys.argv) - 1, flush=True)\n"
        "line = input()\n"
        "print(line, *os.get_terminal_size(), flush=True)\n"
        "input()\n",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    monkeypatch.setenv("HTTPS_PROXY", "http://ambient.invalid:9876")
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CURSOR_CONFIG_DIR", "NODE_USE_ENV_PROXY"):
        monkeypatch.delenv(key, raising=False)
    for key in coding_agents.PROBES:
        monkeypatch.setitem(coding_agents.PROBES, key, (None, lambda: None))
    monkeypatch.setitem(coding_agents.PROBES, agent, (None, lambda: str(executable)))
    service = coding_agents.CodingAgents(lambda: [f"executor.{agent}.agent"], lambda: None)
    service.settings = AgentProxySettings(tmp_path / "home")
    bridge_calls = []
    if mode == "member":
        monkeypatch.setattr(service, "bridge", lambda key: 17891 if key == "claude" else 19854)

        def probe(key):
            bridge_calls.append(key)
            return {"state": "available"}

        monkeypatch.setattr(service, "verify_launch", lambda *_: SimpleNamespace(terminal_status=probe))
    proxy = "http://127.0.0.1:19854"
    config = service.settings.read(agent)
    if mode != "legacy":
        service.settings.save(agent, mode, proxy if mode == "local" else None, config.revision)
    expected_config = service.settings.read(agent).raw
    expected_proxy = {
        "legacy": "http://ambient.invalid:9876", "direct": "direct",
        "member": "http://127.0.0.1:17891" if agent == "claude" else proxy, "local": proxy,
    }[mode]
    req = {"login_id": "00000000-0000-4000-8000-000000000001", "cols": 103, "rows": 35}
    start = {**req, "op": "coding_agents.login_start_agent", "agent_id": agent}
    exchange = {**req, "op": "coding_agents.login_exchange"}
    server = ControlServer(None, short_control_home / ".flops-desktop", namespace="coding-agents", dispatch=service.handle)
    assert server.start(), server.error
    try:
        capability = next(item for item in service.list()["agents"] if item["agent_id"] == agent)
        assert capability["terminal_supported"]
        response = call(start["op"], control_namespace="coding-agents", login_id=req["login_id"], agent_id=agent)
        assert response == ({"bridge": {"state": "available", "sequence": 1}} if mode == "member" else {})
        output = _poll(service, exchange, lambda data: b"ready" in data)
        assert b"ready flops-agent-terminal-" in output
        cli_args = 2 if agent == "agy" else 0
        node_proxy = "1" if agent == "cursor" else "-"
        assert f"{expected_proxy} {node_proxy} {cli_args}".encode() in output
        assert bridge_calls == ([agent] if mode == "member" else [])
        wrong_agent = "agy" if agent != "agy" else "codex"
        with pytest.raises(coding_agents.AgentConfigError, match="already running"):
            service.handle({**start, "agent_id": wrong_agent})
        with pytest.raises(coding_agents.AgentConfigError, match="Invalid terminal input"):
            service.handle({**exchange, "rows": 0})
        assert service.handle({**exchange, "text": "c3ludGhldGljDQ=="})["written"] == 10
        _poll(service, exchange, lambda data: b"synthetic 103 35" in data)
        login = service._agy_login
        service.handle({**req, "op": "coding_agents.login_close"})
        assert not login.running() and not os.path.exists(login._dir.name)
        with pytest.raises(ChildProcessError):
            os.waitpid(login._pid, os.WNOHANG)
        assert service.settings.read(agent).raw == expected_config
        with pytest.raises(coding_agents.AgentConfigError) as missing:
            service.handle({**start, "agent_id": wrong_agent})
        assert missing.value.code == "cli_missing"
    finally:
        service.close()
        server.stop()


@pytest.mark.parametrize(("agent", "error"), [
    ("codex", "membership_required"), ("claude", "bridge_unsupported"),
    ("cursor", "bridge_unsupported"), ("codex", "bridge_probe_failed"),
])
def test_member_failure_does_not_spawn_agent_terminal(tmp_path, monkeypatch, agent, error):
    monkeypatch.setattr(coding_agents.sys, "platform", "darwin")
    monkeypatch.setitem(coding_agents.PROBES, agent, (None, lambda: "/fixture-cli"))
    monkeypatch.setattr(coding_agents, "AgentTerminal", pytest.fail)
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CURSOR_CONFIG_DIR"):
        monkeypatch.delenv(key, raising=False)
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = AgentProxySettings(tmp_path)
    snapshot = service.settings.read(agent)
    service.settings.save(agent, "member", None, snapshot.revision)

    def bridge(_agent):
        if error != "bridge_probe_failed":
            raise coding_agents.AgentConfigError(error, "fixture")
        return 19854

    def preflight(_agent, _policy):
        raise coding_agents.BridgeProbeError({"state": "unavailable", "reason": "probe_timeout"})

    monkeypatch.setattr(service, "bridge", bridge)
    monkeypatch.setattr(service, "verify_launch", preflight)
    request = {"op": "coding_agents.login_start_agent", "agent_id": agent,
               "login_id": "00000000-0000-4000-8000-000000000001"}
    if error == "bridge_probe_failed":
        assert service.handle(request) == {"error": error, "bridge": {"state": "unavailable", "reason": "probe_timeout"}}
    else:
        with pytest.raises(coding_agents.AgentConfigError) as failure:
            service.handle(request)
        assert failure.value.code == error
    assert service._agy_login is None


def test_windows_codex_member_passes_interactive_proxy_options(monkeypatch):
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    monkeypatch.setattr(coding_agents.sys, "platform", "win32")
    from python_core.executor.coding_agent_proxy import LaunchPolicy, WINDOWS_CODEX_PROXY_OPTIONS

    policy = LaunchPolicy("member", {"HTTPS_PROXY": "http://127.0.0.1:19854"},
                          codex_options=WINDOWS_CODEX_PROXY_OPTIONS)
    monkeypatch.setattr(service.settings, "launch", lambda *_: policy)
    listener = object()
    monkeypatch.setattr(service, "verify_launch", lambda *_: listener)

    def terminal(argv, env, login_id):
        assert argv == ["codex.cmd", *WINDOWS_CODEX_PROXY_OPTIONS]
        assert env["HTTPS_PROXY"] == "http://127.0.0.1:19854"
        return login_id

    monkeypatch.setattr(coding_agents, "AgentTerminal", terminal)
    assert service._agent_terminal("codex", "codex.cmd", "fixture") == ("fixture", listener)



@macos_only
def test_login_lease_and_natural_exit(tmp_path, monkeypatch):
    executable = tmp_path / "agy"
    executable.write_text("#!/bin/sh\nexit 23\n", encoding="utf-8")
    executable.chmod(0o700)
    login = agy_login.AgyLogin(str(executable), os.environ, [], "natural")
    try:
        login._worker.join(3)
        assert login.exchange()["exit_code"] == 23
    finally:
        login.close()

    executable.write_text("#!/bin/sh\nread line\n", encoding="utf-8")
    monkeypatch.setattr(agy_login, "LEASE_SECONDS", 0.2)
    login = agy_login.AgyLogin(str(executable), os.environ, [], "expired")
    try:
        login._worker.join(3)
        assert not login.running()
        assert not os.path.exists(login._dir.name)
    finally:
        login.close()


@pytest.mark.parametrize("agent", ["agy", "codex"])
def test_windows_pump_close_releases_a_blocked_writer(monkeypatch, agent):
    import threading
    from types import SimpleNamespace
    from python_core.executor.coding_agent_diagnostics import TerminalDiagnostics

    class FakeConPTY:
        exitstatus = 1

        def __init__(self):
            self.writing = threading.Event()
            self.closed = threading.Event()
            self.size = None

        def read_available(self, size):
            return b""

        def resize(self, cols, rows):
            self.size = cols, rows

        def write(self, data):
            self.writing.set()
            assert self.closed.wait(3)

        def close(self, force=False):
            assert force
            self.closed.set()

    pty = FakeConPTY()

    def spawn(argv, *, cwd, env, cols, rows, require_job):
        assert require_job and env["HTTPS_PROXY"] == "http://127.0.0.1:19854"
        assert env["PATH"] == r"C:\Windows\System32;C:\Tooling"
        assert "BROWSER" not in env and "NODEFAULTCURRENTDIRECTORYINEXEPATH" not in env
        assert argv[0] == f"fake-{agent}.exe"
        return pty

    monkeypatch.setattr(agy_login.sys, "platform", "win32")
    monkeypatch.setitem(sys.modules, "python_core.executor.conpty", SimpleNamespace(ConPTY=SimpleNamespace(spawn=spawn)))
    env = {"https_proxy": "http://127.0.0.1:19854", "Path": r"C:\Windows\System32;C:\Tooling"}
    trace = TerminalDiagnostics()
    login = (agy_login.AgyLogin("fake-agy.exe", env, [], "synthetic", diagnostics=trace) if agent == "agy"
             else agy_login.AgentTerminal(["fake-codex.exe"], env, "synthetic", diagnostics=trace))
    try:
        assert login.exchange(b"test", 94, 32)["written"] == 4
        assert pty.writing.wait(2)
        assert pty.size == (94, 32)
    finally:
        login.close()
    assert not login._writer.is_alive()
    assert not login.running()
    assert [event.code for event in trace.snapshot()] == ["spawned", "close_requested", "process_exit"]


@pytest.mark.skipif(sys.platform != "win32", reason="requires real Windows ConPTY and named pipes")
@pytest.mark.parametrize("agent", ["agy", "codex", "claude", "cursor"])
def test_windows_login_named_pipe_conpty_and_close(tmp_path, monkeypatch, agent):
    import json
    import subprocess

    from python_core.executor.conpty import _k32
    from python_core.executor.terminal_text import decode_scrollback
    from python_core.portfwd.control import ControlServer

    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("FLOPS_TEST_AGY_ENV", "inherited")
    monkeypatch.setenv("HTTPS_PROXY", "http://ambient.invalid:9876")
    fixture = tmp_path / "fake_agent.py"
    fixture.write_text(
        "import os, subprocess, sys\n"
        "assert os.isatty(0) and os.isatty(1)\n"
        "assert len(sys.argv) == 1 or sys.argv[1] == '--log-file'\n"
        "print('fixture-ready', os.environ['FLOPS_TEST_AGY_ENV'], os.environ['HTTPS_PROXY'], flush=True)\n"
        "assert os.path.basename(os.getcwd()).startswith('flops-agent-terminal-')\n"
        "assert input() == 'synthetic-input'\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        "print('fixture-complete', *os.get_terminal_size(), 'child', child.pid, flush=True)\n"
        "input()\n", encoding="utf-8")
    wrapper = tmp_path / f"{agent}.cmd"
    wrapper.write_text(f'@"{sys.executable}" "{fixture}" %*\n', encoding="utf-8")
    monkeypatch.setitem(coding_agents.PROBES, agent, (None, lambda: str(wrapper)))
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR", "CURSOR_CONFIG_DIR"):
        monkeypatch.delenv(key, raising=False)
    service = coding_agents.CodingAgents(lambda: [f"executor.{agent}.agent"], lambda: None)
    service.settings = AgentProxySettings(tmp_path)
    initial = service.settings.read(agent)
    proxy = "http://127.0.0.1:19854"
    service.settings.save(agent, "local", proxy, initial.revision)
    before = initial.path.read_bytes()
    server = ControlServer(None, tmp_path / ".flops-desktop", namespace="coding-agents", dispatch=service.handle)
    assert server.start(), server.error
    runtime = Path(__file__).resolve().parents[1] / "runtime.py"
    req = {"login_id": "00000000-0000-4000-8000-000000000000", "cols": 200, "rows": 31}

    def call(op, **extra):
        body = json.dumps({**req, **extra, "op": "coding_agents." + op})
        result = subprocess.run([sys.executable, str(runtime), "--coding-agent-control-stdin"],
                                input=body, capture_output=True, text=True, check=True, timeout=12)
        reply = json.loads(result.stdout)
        assert reply["ok"], reply.get("error")
        return reply["result"]

    try:
        assert any(a["login_supported"] for a in service.list()["agents"] if a["agent_id"] == "agy")
        assert call("login_start_agent", agent_id=agent) == {}
        login = service._agy_login
        assert login is not None
        output = bytearray()
        for _ in range(30):
            result = call("login_exchange")
            output.extend(base64.b64decode(result["output"]))
            text = "\n".join(decode_scrollback(bytes(output)))
            if all(marker in text for marker in ("fixture-ready", "inherited", proxy)):
                break
        assert all(marker in text for marker in ("fixture-ready", "inherited", proxy))
        result = call("login_exchange", text=base64.b64encode(b"synthetic-input\r").decode())
        assert result["written"] == len(b"synthetic-input\r")
        for _ in range(30):
            result = call("login_exchange")
            output.extend(base64.b64decode(result["output"]))
            text = "\n".join(decode_scrollback(bytes(output)))
            if "fixture-complete" in text:
                break
        assert "fixture-complete 200 31" in text
        child_pid = int(re.search(r"fixture-complete 200 31 child (\d+)", text).group(1))
        child_handle = _k32.OpenProcess(0x00100000, False, child_pid)  # SYNCHRONIZE
        assert child_handle
        try:
            call("login_close")
            assert _k32.WaitForSingleObject(child_handle, 4000) == 0
        finally:
            _k32.CloseHandle(child_handle)
        assert not login.running() and not login._writer.is_alive()
        assert login._proc.exitstatus is not None
        assert not os.path.exists(login._dir.name)
        assert initial.path.read_bytes() == before
    finally:
        service.close()
        server.stop()
