import base64
import os
import sys
import time

import pytest

from python_core.executor import agy_login, coding_agents
from python_core.executor.coding_agent_proxy import AgentProxySettings


pytestmark = pytest.mark.skipif(sys.platform != "darwin", reason="macOS AGY login")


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
