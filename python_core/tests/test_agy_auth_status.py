"""Drive the real status transport against a disposable AGY ACP stand-in."""
import os
import sys
from pathlib import Path
from threading import Event

import pytest

from python_core.executor import agy_auth_status

pytestmark = pytest.mark.skipif(not Path("/usr/bin/sandbox-exec").is_file(), reason="macOS write sandbox")

_AUTH_REQUIRED = {"error": {"code": -32000, "message": "Authentication required"}}
_UNKNOWN = {"state": "unknown", "reason": "unconfirmed"}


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
