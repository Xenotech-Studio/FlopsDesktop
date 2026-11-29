import base64
import os
import sys
import time

import pytest

from python_core.executor import agy_login, coding_agents
from python_core.executor.coding_agent_proxy import AgentProxySettings


macos_only = pytest.mark.skipif(sys.platform != "darwin", reason="macOS AGY login")


def _poll(service, request, predicate):
    output = bytearray()
    url = None
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline:
        result = service.handle(request)
        output.extend(base64.b64decode(result["output"]))
        url = result["authorization_url"] or url
        if predicate(result, output, url):
            return result, output, url
        time.sleep(0.02)
    pytest.fail("mock login did not reach the expected terminal state")


@macos_only
@pytest.mark.parametrize("mode", ["direct", "local", "member"])
def test_login_launch_policy_and_interaction(tmp_path, monkeypatch, mode):
    executable = tmp_path / "agy"
    executable.write_text(
        f"#!{sys.executable}\n"
        "import os, subprocess\n"
        "print(os.environ['FLOPS_TEST_AGY_ENV'], os.environ.get('HTTPS_PROXY', 'direct'), flush=True)\n"
        "line = input()\n"
        "subprocess.run(['open', 'https://accounts.google.com/o/oauth2/auth?mock=test'], check=True)\n"
        "print(line, os.get_terminal_size().columns, flush=True)\n"
        "input()\n",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("HTTPS_PROXY", "http://ambient.invalid:9876")
    monkeypatch.setenv("FLOPS_TEST_AGY_ENV", "inherited")
    monkeypatch.setitem(coding_agents.PROBES, "agy", (None, lambda: str(executable)))
    service = coding_agents.CodingAgents(lambda: [], lambda: None)
    service.settings = AgentProxySettings(tmp_path)
    monkeypatch.setattr(service, "bridge", lambda _agent: 19854)
    proxy = "http://127.0.0.1:19854" if mode in ("local", "member") else None
    initial = service.settings.read("agy")
    service.settings.save("agy", mode, proxy if mode == "local" else None, initial.revision)
    path = initial.path
    expected_config = path.read_bytes()
    login_id = "00000000-0000-4000-8000-000000000000"
    req = {"op": "coding_agents.login_exchange", "login_id": login_id, "cols": 97, "rows": 31}
    try:
        start = service.handle({**req, "op": "coding_agents.login_start"})
        assert start["proxy"] == (proxy or "")
        login = service._agy_login
        assert login is not None
        _, output, _ = _poll(service, req, lambda _, output, __: b"inherited" in output)
        assert (proxy or "direct").encode() in output
        with pytest.raises(coding_agents.AgentConfigError, match="already running"):
            service.handle({**req, "op": "coding_agents.login_start",
                            "login_id": "00000000-0000-4000-8000-000000000001"})
        result = service.handle({**req, "text": base64.b64encode(b"synthetic-code\r").decode()})
        assert result["written"] == len(b"synthetic-code\r")
        _, _, url = _poll(service, req, lambda _, output, url: b"synthetic-code 97" in output and url)
        assert url == "https://accounts.google.com/o/oauth2/auth?mock=test"
        assert path.read_bytes() == expected_config
        service.handle({**req, "op": "coding_agents.login_close"})
        assert not login.running()
        assert not os.path.exists(login._dir.name)
        assert login.exchange()["output"] == ""
        with pytest.raises(ChildProcessError):
            os.waitpid(login._pid, os.WNOHANG)
    finally:
        service.close()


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


def test_windows_env_is_scoped_and_keeps_the_selected_proxy():
    env = {"Path": r'C:\Windows\System32;"C:\Program Files\Flops";C:\Tooling',
           "Pathext": ".EXE;CMD", "Https_Proxy": "http://127.0.0.1:34712", "USERPROFILE": r"C:\Example"}
    original = env.copy()
    paths = {r"C:\Windows\System32\rundll32.exe", r"C:\Tooling\rundll32.cmd"}
    scoped = agy_login._windows_child_env(env, is_file=paths.__contains__)
    assert scoped["PATH"] == r'"C:\Program Files\Flops"'
    assert scoped["HTTPS_PROXY"] == env["Https_Proxy"]
    assert scoped["USERPROFILE"] == env["USERPROFILE"]
    assert scoped["NODEFAULTCURRENTDIRECTORYINEXEPATH"] == "1"
    assert env == original


def test_capture_split_osc_and_indented_url_without_executing_it():
    url = (b"https://accounts.google.com/o/oauth2/auth?state=synthetic&code_challenge=synthetic"
           b"&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&client_id=fixture&scope=openid")
    parser = agy_login.TerminalAuthorization()
    assert parser.feed(b"\x1b]8;id=test;" + url[:50]) is None
    assert parser.feed(url[50:] + b"\x1b\\") == url.decode()
    assert parser.feed(b"\x1b]8;id=test;" + url + b"\x07") is None
    parser = agy_login.TerminalAuthorization()
    assert parser.feed(b"\r\n " + url[:75] + b"\r\n " + url[75:] + b"\r\n") is None
    assert parser.feed(b"\r\n") == url.decode()
    assert parser.feed(b"\x1b]8;;https://accounts.google.com.example/o/oauth2/auth?code=secret\x07") is None


@pytest.mark.parametrize("boundary", [b"\x1b[7;1H", b"\x1b[7;1f", b"\x1b[1E"])
def test_capture_conpty_cursor_boundary_after_visible_url(boundary):
    url = (b"https://accounts.google.com/o/oauth2/v2/auth?response_type=code&code_challenge=test&client_id=fixture&scope=openid"
           b"&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=synthetic")
    parser = agy_login.TerminalAuthorization()
    assert parser.feed(b"\x1b[3;1H" + url[:45] + b"\x1b[") is None
    assert parser.feed(b"32m" + url[45:] + b"\x1b]0;synthetic-title") is None
    assert parser.feed(b"\x07" + boundary[:-1]) is None
    assert parser.feed(boundary[-1:] + b"fixture-complete") == url.decode()
    assert parser.feed(b"\x1b[8;1Hmore output") is None


def test_capture_rejects_partial_and_untrusted_oauth_urls():
    prefix = b"https://accounts.google.com/o/oauth2/auth?state=test&code_challenge=test&response_type=code&client_id=fixture&scope=openid"
    parser = agy_login.TerminalAuthorization()
    assert parser.feed(prefix + b"\x1b[4;1Hfixture-complete") is None
    for target in (b"https%3A%2F%2Fexample.invalid%2Foauth-callback",
                   b"http%3A%2F%2Flocalhost%3A7890%2Fdifferent",
                   b"http%3A%2F%2Flocalhost%3A99999%2Fauth%2Fcallback"):
        osc = b"\x1b]8;;" + prefix + b"&redirect_uri=" + target + b"\x07"
        assert parser.feed(osc) is None


def test_windows_pump_close_releases_a_blocked_writer(monkeypatch):
    import threading
    from types import SimpleNamespace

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
        return pty

    monkeypatch.setattr(agy_login.sys, "platform", "win32")
    monkeypatch.setitem(sys.modules, "python_core.executor.conpty", SimpleNamespace(ConPTY=SimpleNamespace(spawn=spawn)))
    login = agy_login.AgyLogin("fake-agy.exe", {"https_proxy": "http://127.0.0.1:19854"}, [], "synthetic")
    try:
        assert login.exchange(b"test", 94, 32)["written"] == 4
        assert pty.writing.wait(2)
        assert pty.size == (94, 32)
    finally:
        login.close()
    assert not login._writer.is_alive()
    assert not login.running()


@pytest.mark.skipif(sys.platform != "win32", reason="requires real Windows ConPTY and named pipes")
def test_windows_login_named_pipe_conpty_and_close(tmp_path, monkeypatch):
    import json
    import subprocess
    from pathlib import Path

    from python_core.executor.terminal_text import decode_scrollback
    from python_core.portfwd.control import ControlServer

    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setenv("FLOPS_TEST_AGY_ENV", "inherited")
    monkeypatch.setenv("HTTPS_PROXY", "http://ambient.invalid:9876")
    fixture = tmp_path / "fake_agy.py"
    url = ("https://accounts.google.com/o/oauth2/auth?state=synthetic&code_challenge=synthetic"
           "&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&client_id=fixture&scope=openid")
    fixture.write_text(
        "import os\n"
        "print('fixture-ready', os.environ['FLOPS_TEST_AGY_ENV'], os.environ['HTTPS_PROXY'], flush=True)\n"
        "assert input() == 'synthetic-input'\n"
        f"url = {url!r}\n"
        "print(url, end='', flush=True)\n"
        "print('\\x1b[12;1Hfixture-complete', flush=True)\n"
        "input()\n", encoding="utf-8")
    spawn = agy_login.AgyLogin
    monkeypatch.setattr(coding_agents, "AgyLogin",
                        lambda exe, env, prefix, login_id: spawn(exe, env, [sys.executable, str(fixture)], login_id))
    monkeypatch.setitem(coding_agents.PROBES, "agy", (None, lambda: sys.executable))
    service = coding_agents.CodingAgents(lambda: ["executor.agy.agent"], lambda: None)
    service.settings = AgentProxySettings(tmp_path)
    initial = service.settings.read("agy")
    proxy = "http://127.0.0.1:19854"
    service.settings.save("agy", "local", proxy, initial.revision)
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
        assert call("login_start")["proxy"] == proxy
        login = service._agy_login
        assert login is not None
        output = bytearray()
        captured = None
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
            captured = result["authorization_url"] or captured
            text = "\n".join(decode_scrollback(bytes(output)))
            if captured and "fixture-complete" in text:
                break
        assert captured == url
        assert "fixture-complete" in text
        call("login_close")
        assert not login.running() and not login._writer.is_alive()
        assert login._proc.exitstatus is not None
        assert not os.path.exists(login._dir.name)
        assert initial.path.read_bytes() == before
    finally:
        service.close()
        server.stop()
