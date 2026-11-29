"""Drive the real status transport against a disposable AGY ACP stand-in."""
import os
import sys
from pathlib import Path
from threading import Event

import pytest

from python_core.executor import agy_auth_status

mac_sandbox = pytest.mark.skipif(not Path("/usr/bin/sandbox-exec").is_file(), reason="macOS write sandbox")

_AUTH_REQUIRED = {"error": {"code": -32000, "message": "Authentication required"}}
_UNKNOWN = {"state": "unknown", "reason": "unconfirmed"}


@mac_sandbox
@pytest.mark.parametrize(("response", "diagnostic", "expected"), [
    (_AUTH_REQUIRED, "credential unavailable", {"state": "logged_out"}),
    ({"result": {"sessions": []}}, "credential available", _UNKNOWN),
    (_AUTH_REQUIRED, "proxyconnect: connection refused private-details", _UNKNOWN),
    (_AUTH_REQUIRED, "", _UNKNOWN),
    ({"error": {"code": -32000, "message": "private-details"}}, "unknown", _UNKNOWN),
])
def test_agy_acp_status(tmp_path, response, diagnostic, expected):
    script = tmp_path / "fake_agy.py"
    script.write_text(f"""#!{sys.executable}
import json
from pathlib import Path
import sys

assert sys.argv[1:6] == ['acp', '--stdio', '--include-default-customizations=false', '--disable-telemetry', '--log-file']
try:
    Path({str(tmp_path / "forbidden")!r}).touch()
except PermissionError:
    pass
else:
    raise AssertionError("write outside scratch succeeded")
request = json.loads(sys.stdin.readline())
assert request['method'] == 'initialize'
print(json.dumps({{'id': request['id'], 'result': {{'protocolVersion': 1}}}}), flush=True)
request = json.loads(sys.stdin.readline())
assert request['method'] == 'session/list'
assert Path(request['params']['cwd']).resolve() == Path.cwd().resolve()
Path(sys.argv[6]).write_text({diagnostic!r})
print(json.dumps(dict({response!r}, id=request['id'])), flush=True)
assert list(sys.stdin) == []
""")
    script.chmod(0o700)
    assert agy_auth_status.check_agy_auth(str(script), dict(os.environ), Event()) == expected
    assert not (tmp_path / "forbidden").exists()


@mac_sandbox
def test_agy_cancel_reaps_its_child(tmp_path, monkeypatch):
    import time

    script = tmp_path / "fake_agy.py"
    script.write_text(f"""#!{sys.executable}
import sys
assert sys.stdin.readline()
assert sys.stdin.read() == ""
""")
    script.chmod(0o700)
    cancelled = Event()
    original = agy_auth_status.Session
    children = []

    def start(*args, **kwargs):
        session = original(*args, **kwargs)
        children.append(session.proc)
        cancelled.set()
        return session

    monkeypatch.setattr(agy_auth_status, "Session", start)
    started = time.monotonic()
    assert agy_auth_status.check_agy_auth(str(script), {}, cancelled) == _UNKNOWN
    assert time.monotonic() - started < 3
    assert len(children) == 1 and children[0].poll() is not None


@pytest.mark.parametrize(("reply", "diagnostic", "exit_code", "expected"), [
    (_AUTH_REQUIRED, "credential unavailable", 0, {"state": "logged_out"}),
    (_AUTH_REQUIRED, "connectex: connection refused", 0, _UNKNOWN),
    (_AUTH_REQUIRED, "credential unavailable", 1, _UNKNOWN),
    ({"result": {"sessions": []}}, "list success", 0, _UNKNOWN),
])
def test_windows_agy_status_protocol(tmp_path, monkeypatch, reply, diagnostic, exit_code, expected):
    from types import SimpleNamespace

    monkeypatch.setattr(agy_auth_status.sys, "platform", "win32")
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    cwd = tmp_path / ".flops" / "agy-auth-probe"
    exe = str(tmp_path / "agy.exe")
    logs = []

    class FakeSession:
        def __init__(self, argv, workdir, env, timeout, *, cancelled):
            assert argv[:-1] == [exe, "acp", "--stdio", "--include-default-customizations=false",
                                "--disable-telemetry", "--log-file"]
            logs.append(Path(argv[-1]))
            assert Path(workdir) == cwd
            assert Path(env["TEMP"]) == logs[-1].parent
            assert env["HTTPS_PROXY"] == "http://localhost:1234"
            assert timeout == 5
            self.proc = SimpleNamespace(returncode=None)
            self.methods = []

        def send(self, request):
            self.methods.append(request["method"])

        def rpc_reply(self, request_id):
            if request_id == 1:
                return {"result": {"protocolVersion": 1}}
            return reply

        def close(self):
            assert self.methods == ["initialize", "session/list"]
            logs[-1].write_text(diagnostic)
            self.proc.returncode = exit_code

    monkeypatch.setattr(agy_auth_status, "_WindowsProbeSession", FakeSession)
    for _ in range(2):
        assert agy_auth_status.check_agy_auth(exe, {"HTTPS_PROXY": "http://localhost:1234"},
                                             Event()) == expected
        assert not logs[-1].parent.exists()
    assert logs[0] != logs[1]
    assert list(cwd.iterdir()) == []


@pytest.mark.skipif(sys.platform != "win32", reason="Windows Job Object")
def test_windows_probe_job_reaps_descendant(tmp_path):
    import ctypes
    import json

    from python_core.executor import conpty

    script = """
import json, subprocess, sys, time
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
assert sys.stdin.readline() == 'gate test\\n'
print(json.dumps({'id': 1, 'pid': child.pid}), flush=True)
time.sleep(30)
"""
    cancelled = Event()
    session = agy_auth_status._WindowsProbeSession(
        [sys.executable, "-c", script], str(tmp_path), dict(os.environ), 5, cancelled=cancelled,
    )
    handle = None
    try:
        session.proc.stdin.write(b"gate test\n")
        session.proc.stdin.flush()
        pid = session.rpc_reply(1)["pid"]
        handle = conpty._k32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        assert handle
    finally:
        cancelled.set()
        try:
            session.close()
            if handle:
                assert conpty._k32.WaitForSingleObject(handle, 1000) == 0
        finally:
            if handle:
                conpty._k32.CloseHandle(handle)
