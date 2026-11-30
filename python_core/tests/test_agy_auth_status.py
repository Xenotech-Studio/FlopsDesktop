"""Drive the real status transport against a disposable AGY ACP stand-in."""
import json
import os
import socket
import subprocess
import sys
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest

from python_core.executor import agy_auth_status

windows_job = pytest.mark.skipif(sys.platform != "win32", reason="Windows Job Object")
mac_sandbox = pytest.mark.skipif(not Path("/usr/bin/sandbox-exec").is_file(), reason="macOS write sandbox")

_AUTH_REQUIRED = {"error": {"code": -32000, "message": "Authentication required"}}


def _compile_mac_agy(tmp_path, source):
    script = tmp_path / "agy.c"
    executable = tmp_path / "agy"
    script.write_text(source)
    build = subprocess.run(["/usr/bin/clang", str(script), "-o", str(executable)],
                           capture_output=True, text=True, timeout=20)
    assert build.returncode == 0, build.stderr
    return executable


@mac_sandbox
@pytest.mark.parametrize(("response", "diagnostic", "expected"), [
    (_AUTH_REQUIRED, "credential unavailable", "auth_required"),
    ({"result": {"sessions": []}}, "credential available", "session_list_succeeded"),
    (_AUTH_REQUIRED, "proxyconnect: connection refused private-details", "network_failure"),
    (_AUTH_REQUIRED, "dial tcp: no such host private-details", "network_failure"),
    (_AUTH_REQUIRED, "", "diagnostics_unavailable"),
    ({"error": {"code": -32000, "message": "private-details", "data": "private-account"}}, "unknown", "rpc_error"),
])
def test_agy_acp_status(tmp_path, response, diagnostic, expected):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        script = _compile_mac_agy(tmp_path, f"""
#include <arpa/inet.h>
#include <assert.h>
#include <servers/bootstrap.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {{
    assert(argc == 7 && strcmp(argv[1], "acp") == 0);
    assert(strcmp(argv[5], "--log-file") == 0);
    assert(fopen({json.dumps(str(tmp_path / "forbidden"))}, "w") == NULL);
    mach_port_t service;
    assert(bootstrap_look_up(bootstrap_port, "com.apple.coreservices.launchservicesd", &service) != KERN_SUCCESS);
    assert(fork() == -1);
    char *const args[] = {{"/usr/bin/true", NULL}};
    assert(execv(args[0], args) == -1);
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd >= 0) {{
        struct sockaddr_in endpoint = {{.sin_family = AF_INET, .sin_port = htons({port}),
                                       .sin_addr.s_addr = htonl(INADDR_LOOPBACK)}};
        assert(connect(fd, (struct sockaddr *)&endpoint, sizeof(endpoint)) == -1);
        close(fd);
    }}
    char request[4096];
    assert(fgets(request, sizeof(request), stdin) && strstr(request, "initialize"));
    puts({json.dumps(json.dumps({"id": 1, "result": {"protocolVersion": 1}}))});
    fflush(stdout);
    assert(fgets(request, sizeof(request), stdin) && strstr(request, "session/list"));
    FILE *log = fopen(argv[6], "w");
    assert(log);
    fputs({json.dumps(diagnostic)}, log);
    fclose(log);
    puts({json.dumps(json.dumps(dict(response, id=2)))});
    fflush(stdout);
    assert(fgets(request, sizeof(request), stdin) == NULL);
}}
""")
        status = agy_auth_status.check_agy_auth(str(script), {}, Event())
        listener.setblocking(False)
        with pytest.raises(BlockingIOError):
            listener.accept()
    assert status["reason"] == expected
    assert status["state"] == ("logged_out" if expected == "auth_required" else "unknown")
    assert status["diagnostics"]["stage"] == "session_list"
    assert status["diagnostics"].get("network_cause") == ("proxy" if diagnostic.startswith("proxyconnect") else None)
    assert "private-" not in str(status)
    assert not (tmp_path / "forbidden").exists()


@mac_sandbox
def test_probe_log_ignores_links_and_pipes(tmp_path):
    unrelated = tmp_path / "private"
    unrelated.write_text("proxyconnect: credential")
    log = tmp_path / "agy.log"
    log.symlink_to(unrelated)
    assert agy_auth_status._network_status(log) == ("unavailable", None)
    log.unlink()
    os.mkfifo(log)
    assert agy_auth_status._network_status(log) == ("unavailable", None)


@mac_sandbox
@pytest.mark.parametrize("reason", ["cancelled", "timeout"])
def test_agy_reaps_its_child(tmp_path, monkeypatch, reason):
    import time

    script = _compile_mac_agy(tmp_path, """
#include <unistd.h>
int main(void) {
    while (1) pause();
}
""")
    cancelled = Event()
    original = agy_auth_status.Session
    children = []

    def start(*args, **kwargs):
        session = original(*args, **kwargs)
        children.append(session.proc)
        if reason == "cancelled":
            cancelled.set()
        return session

    monkeypatch.setattr(agy_auth_status, "Session", start)
    started = time.monotonic()
    status = agy_auth_status.check_agy_auth(str(script), {}, cancelled, timeout=0.2)
    assert status["state"] == "unknown" and status["reason"] == reason
    assert status["diagnostics"]["initialize"]["outcome"] == reason
    assert "session_list" not in status["diagnostics"]
    assert time.monotonic() - started < 3
    assert len(children) == 1 and children[0].poll() is not None


@pytest.mark.parametrize(("reply", "diagnostic", "exit_code", "expected", "network_cause"), [
    (_AUTH_REQUIRED, "credential unavailable", 0, "auth_required", None),
    (_AUTH_REQUIRED, "connectex: connection refused", 0, "network_failure", None),
    (_AUTH_REQUIRED, "proxyconnect: connection refused private-proxy", 0, "network_failure", "proxy"),
    (_AUTH_REQUIRED, "failed to refresh OAuth private-value", 0, "network_failure", "auth_service"),
    (_AUTH_REQUIRED, "credential unavailable", 1, "process_failed", None),
    ({"result": {"sessions": [{"sessionId": "private-session"}]}}, "list success", 0, "session_list_succeeded", None),
])
def test_windows_agy_status_protocol(tmp_path, monkeypatch, reply, diagnostic, exit_code, expected, network_cause):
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
        status = agy_auth_status._check_agy_acp(exe, {"HTTPS_PROXY": "http://localhost:1234"}, Event())
        assert status["reason"] == expected
        assert status["state"] == ("logged_out" if expected == "auth_required" else "unknown")
        details = status["diagnostics"]
        assert details["stage"] == "session_list"
        assert details["initialize"]["outcome"] == "success"
        assert details["session_list"]["outcome"] == ("auth_required" if "error" in reply else "success")
        assert details["process"] == ("nonzero_exit" if exit_code else "clean_exit")
        for stage in (details, details["initialize"], details["session_list"]):
            assert type(stage["elapsed_ms"]) is int and stage["elapsed_ms"] >= 0
        assert details.get("network_cause") == network_cause
        assert "private-" not in str(status)
        assert not logs[-1].parent.exists()
    assert logs[0] != logs[1]
    assert list(cwd.iterdir()) == []


def test_windows_gate_passes_all_standard_streams(monkeypatch):
    stdin, stdout, stderr = object(), object(), object()
    monkeypatch.setattr(agy_auth_status, "sys", SimpleNamespace(
        platform="win32", stdin=SimpleNamespace(buffer=stdin),
        stdout=SimpleNamespace(buffer=stdout), stderr=SimpleNamespace(buffer=stderr),
    ))
    def read(fd, count):
        assert (fd, count) == (0, 1)
        return b"G"

    monkeypatch.setattr(agy_auth_status, "os", SimpleNamespace(read=read))
    create_no_window = 0x08000000

    def call(argv, **kwargs):
        assert argv == ["agy.exe", "acp"]
        assert kwargs == dict(stdin=stdin, stdout=stdout, stderr=stderr,
                              creationflags=create_no_window)
        return 7

    monkeypatch.setattr(agy_auth_status, "subprocess",
                        SimpleNamespace(call=call, CREATE_NO_WINDOW=create_no_window))
    assert agy_auth_status.run_windows_gate(["agy.exe", "acp"]) == 7


_WINDOWS_ACP_CHILD = r"""
import ctypes
import json
import sys
from ctypes import wintypes

# Validate the handles the Win32 child sees, independent of Python's pipe I/O.
kernel = ctypes.WinDLL("kernel32")
kernel.GetStdHandle.argtypes = [wintypes.DWORD]
kernel.GetStdHandle.restype = wintypes.HANDLE
kernel.GetFileType.argtypes = [wintypes.HANDLE]
kernel.GetFileType.restype = wintypes.DWORD
assert kernel.GetFileType(kernel.GetStdHandle(-10)) == 3  # STD_INPUT_HANDLE, FILE_TYPE_PIPE
assert kernel.GetFileType(kernel.GetStdHandle(-11)) == 3  # STD_OUTPUT_HANDLE
assert kernel.GetFileType(kernel.GetStdHandle(-12)) != 0  # STD_ERROR_HANDLE
sys.stderr.buffer.write(b"synthetic ACP diagnostic\n")
sys.stderr.buffer.flush()

for method, result in [("initialize", {"protocolVersion": 1}), ("session/list", {"sessions": []})]:
    request = json.loads(sys.stdin.buffer.readline())
    assert request["method"] == method
    reply = {"jsonrpc": "2.0", "id": request["id"], "result": result}
    sys.stdout.buffer.write(json.dumps(reply).encode() + b"\n")
    sys.stdout.buffer.flush()
assert sys.stdin.buffer.read() == b""
"""


@windows_job
@pytest.mark.parametrize("entry", ["source", "packaged"])
def test_windows_probe_gate_round_trips_acp(tmp_path, monkeypatch, entry):
    if entry == "packaged":
        packaged_core = os.environ.get("FLOPS_TEST_PACKAGED_CORE")
        if not packaged_core:
            pytest.skip("set FLOPS_TEST_PACKAGED_CORE to the built flops-core.exe")
        core = Path(packaged_core).resolve(strict=True)
        assert core.is_file() and core.name.lower() == "flops-core.exe"
        # Exercise the real frozen entry with redirected handles. The ACP
        # stand-in still uses the test interpreter, not the packaged executable.
        monkeypatch.setattr(agy_auth_status, "sys",
                            SimpleNamespace(frozen=True, executable=str(core), platform=sys.platform))

    session = agy_auth_status._WindowsProbeSession(
        [sys.executable, "-I", "-c", _WINDOWS_ACP_CHILD],
        str(tmp_path), dict(os.environ), 5, cancelled=Event(),
    )
    try:
        session.send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                      "params": {"protocolVersion": 1, "clientCapabilities": {}}})
        assert session.rpc_reply(1)["result"] == {"protocolVersion": 1}
        session.send({"jsonrpc": "2.0", "id": 2, "method": "session/list",
                      "params": {"cwd": str(tmp_path)}})
        assert session.rpc_reply(2)["result"] == {"sessions": []}
    finally:
        session.close()
    assert session.proc.returncode == 0


@windows_job
@pytest.mark.parametrize("failure", ["timeout", "cancelled"])
def test_windows_probe_job_reaps_descendant(tmp_path, failure):
    from python_core.executor import conpty

    script = """
import json, os, subprocess, sys, time
assert json.loads(sys.stdin.buffer.readline())["method"] == "initialize"
child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
print(json.dumps({'id': 1, 'pid': os.getpid(), 'child_pid': child.pid}), flush=True)
time.sleep(30)
"""
    cancelled = Event()
    session = agy_auth_status._WindowsProbeSession(
        [sys.executable, "-I", "-c", script], str(tmp_path), dict(os.environ), 5, cancelled=cancelled,
    )
    handles = []
    try:
        session.send({"jsonrpc": "2.0", "id": 1, "method": "initialize"})
        reply = session.rpc_reply(1)
        for key in ("pid", "child_pid"):
            handle = conpty._k32.OpenProcess(0x00100000, False, reply[key])  # SYNCHRONIZE
            assert handle
            handles.append(handle)
            assert conpty._k32.WaitForSingleObject(handle, 0) == 258  # WAIT_TIMEOUT
        session.send({"jsonrpc": "2.0", "id": 2, "method": "session/list"})
        if failure == "cancelled":
            cancelled.set()
        with pytest.raises(agy_auth_status.DiscoveryError, match=f"^{failure}$"):
            session.rpc_reply(2)
    finally:
        try:
            session.close()
            assert session.proc.poll() is not None
            for handle in handles:
                assert conpty._k32.WaitForSingleObject(handle, 1000) == 0
        finally:
            for handle in handles:
                conpty._k32.CloseHandle(handle)


@pytest.mark.parametrize(("phase", "reply", "outcome"), [
    ("initialize", {"error": {"code": -32603, "message": "private-value"}}, "rpc_error"),
    ("initialize", {"result": {"protocolVersion": 2}}, "invalid_reply"),
    ("initialize", agy_auth_status.DiscoveryError("cli_closed_without_catalog"), "process_closed"),
    ("session_list", agy_auth_status.DiscoveryError("timeout"), "timeout"),
    ("session_list", agy_auth_status.DiscoveryError("cancelled"), "cancelled"),
])
def test_reports_failed_acp_phase(tmp_path, monkeypatch, phase, reply, outcome):
    monkeypatch.setattr(agy_auth_status, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    class FakeSession:
        proc = SimpleNamespace(returncode=2)

        def __init__(self, *_args, **_kwargs):
            self.requests = []

        def send(self, request):
            self.requests.append(request["method"])

        def rpc_reply(self, request_id):
            if request_id == 1 and phase == "session_list":
                return {"result": {"protocolVersion": 1}}
            if isinstance(reply, Exception):
                raise reply
            return reply

        def close(self):
            expected = ["initialize", "session/list"] if phase == "session_list" else ["initialize"]
            assert self.requests == expected

    monkeypatch.setattr(agy_auth_status, "_WindowsProbeSession", FakeSession)
    result = agy_auth_status._check_agy_acp(str(tmp_path / "agy.exe"), {}, Event())
    assert result["state"] == "unknown" and result["reason"] == outcome
    details = result["diagnostics"]
    assert details["stage"] == phase and details[phase]["outcome"] == outcome
    assert ("session_list" in details) == (phase == "session_list")
    assert details["process"] == "nonzero_exit"
    assert "private-value" not in str(result)


def _quota_envelope(**overrides):
    import json

    return json.dumps({
        "status": "SUCCESS",
        "response": "Model quotas:\nGemini Pro · 5h: 25% remaining\n",
        "usage": {"total_tokens": 0, "input_tokens": 0, "output_tokens": 0},
        **overrides,
    })


def _fixture_quota(*args):
    return agy_auth_status._check_agy_usage(
        *args, command=agy_auth_status._windows_command, acp_probe=agy_auth_status._check_agy_acp,
    )


@pytest.mark.parametrize(("code", "output", "diagnostic", "reason", "state"), [
    (0, _quota_envelope(), "", "usage_succeeded", "authenticated"),
    (0, _quota_envelope(response="Gemini Pro — Weekly: 25%"), "", "usage_succeeded", "authenticated"),
    (0, _quota_envelope(response="Usage unavailable."), "context deadline exceeded", "invalid_reply", "unknown"),
    (0, _quota_envelope(response="Model A — weekly 100.5% remaining"), "", "invalid_reply", "unknown"),
    (0, _quota_envelope(response="Model A — weekly -1% remaining"), "", "invalid_reply", "unknown"),
    (0, _quota_envelope(usage={}), "", "invalid_reply", "unknown"),
    (0, _quota_envelope(usage={"total_tokens": 1}), "", "unexpected_model_activity", "unknown"),
    (0, _quota_envelope(conversation_id="private-session"), "", "unexpected_model_activity", "unknown"),
    (0, _quota_envelope() + "\n" + _quota_envelope(), "", "invalid_reply", "unknown"),
    (0, '{"status":"ERROR",' + _quota_envelope()[1:], "", "invalid_reply", "unknown"),
    (1, "invalid", "", "process_failed", "unknown"),
    (1, _quota_envelope(status="ERROR", error="API key private-key invalid"),
     "background: context deadline exceeded", "usage_error", "unknown"),
    (1, _quota_envelope(status="ERROR", error="proxyconnect: connection refused private-url"), "",
     "network_failure", "unknown"),
    (0, _quota_envelope(), "background: context deadline exceeded", "usage_succeeded", "authenticated"),
    (0, _quota_envelope(), "failed to retrieve user quota summary: context deadline exceeded", "network_failure", "unknown"),
    (0, _quota_envelope(response=(
        "Model A — weekly window: 82% remaining\nModel A — 5 hours | 14% remaining\n"
        "Model B (weekly) 100% remaining\nModel B (5-hour) 0% remaining"
    )), "", "usage_succeeded", "authenticated"),
    # Windows reported two weekly and two spelled-out hourly rows with no heading.
    # Labels, values and punctuation below are fixture data.
    (0, _quota_envelope(response=(
        "Model A (Weekly) 82% remaining\nModel A (Five-hour) 14% remaining\n"
        "Model B (Weekly) 100% remaining\nModel B (Five hour) 0% remaining"
    )), "", "usage_succeeded", "authenticated"),
    (0, _quota_envelope(response="Model A (Five-hour) 101% remaining"),
     "", "invalid_reply", "unknown"),
    (0, _quota_envelope(response="Model A (Five-hour) 25%"),
     "", "invalid_reply", "unknown"),
    (0, _quota_envelope(response="Model A (Twenty-five-hour) 25% remaining"),
     "", "invalid_reply", "unknown"),
    (0, _quota_envelope(response="Model A (weekly) 25% remaining\nModel B (5-hour) 101% remaining"),
     "", "invalid_reply", "unknown"),
])
def test_windows_quota_status(tmp_path, monkeypatch, code, output, diagnostic, reason, state):
    exe = str(tmp_path / "agy.exe")
    calls = []

    def command(argv, cwd, env, deadline, cancelled, details):
        calls.append(argv)
        assert Path(cwd).parent == Path(env["TEMP"]) == Path(env["TMP"])
        assert not list(Path(cwd).iterdir())
        assert env["USERPROFILE"] == str(tmp_path) and env["HTTPS_PROXY"] == "http://fixture:1234"
        assert "No_Proxy" not in env
        assert deadline > 0 and not cancelled.is_set()
        if argv[1:] == ["--version"]:
            return 0, "1.5.20\n"
        assert argv[:-1] == [exe, "-p", "/usage", "--output-format", "json", "--log-file"]
        Path(argv[-1]).write_text(diagnostic)
        return code, output

    monkeypatch.setattr(agy_auth_status, "_windows_command", command)
    monkeypatch.setattr(agy_auth_status, "_check_agy_acp", lambda *_, **__: {
        "state": "unknown", "reason": "session_list_succeeded",
    })
    result = _fixture_quota(exe, {
        "USERPROFILE": str(tmp_path), "HTTPS_PROXY": "http://fixture:1234", "No_Proxy": "*",
    }, Event())
    assert (result["reason"], result["state"]) == (reason, state)
    assert result["diagnostics"]["stage"] == ("acp" if reason in {"usage_error", "process_failed"} else "usage")
    assert "private-" not in str(result) and "25%" not in str(result)
    assert len(calls) == 2 and not Path(calls[-1][-1]).parent.exists()


@pytest.mark.parametrize("reason", ["timeout", "cancelled", "output_limit"])
def test_windows_quota_transport_failure_never_retries(tmp_path, monkeypatch, reason):
    commands = iter([(0, "1.5.20")])
    monkeypatch.setattr(agy_auth_status, "_check_agy_acp", pytest.fail)

    def command(*_):
        try:
            return next(commands)
        except StopIteration:
            raise agy_auth_status.DiscoveryError(reason) from None

    monkeypatch.setattr(agy_auth_status, "_windows_command", command)
    result = _fixture_quota(str(tmp_path / "agy.exe"), {}, Event())
    assert (result["state"], result["reason"]) == ("unknown", reason)


def test_windows_quota_explicit_acp_auth_required(tmp_path, monkeypatch):
    commands = iter([(0, "1.5.20"), (1, _quota_envelope(status="ERROR", error="no credentials"))])
    monkeypatch.setattr(agy_auth_status, "_windows_command", lambda *_: next(commands))
    calls = []

    def acp(exe, env, cancelled, *, timeout):
        calls.append(exe)
        assert 0 < timeout <= 5 and not cancelled.is_set()
        assert env == {"HTTPS_PROXY": "http://fixture:1234"}
        return {"state": "logged_out", "reason": "auth_required"}

    monkeypatch.setattr(agy_auth_status, "_check_agy_acp", acp)
    exe = str(tmp_path / "agy.exe")
    result = _fixture_quota(exe, {"HTTPS_PROXY": "http://fixture:1234"}, Event())
    assert (result["state"], result["reason"]) == ("logged_out", "auth_required")
    assert calls == [exe]


@pytest.mark.parametrize(("reason", "cause"), [
    ("timeout", None),
    ("network_failure", "proxy"),
    ("network_failure", "auth_service"),
    ("process_closed", None),
])
def test_windows_quota_reports_acp_fallback_stage(tmp_path, reason, cause):
    commands = iter([(0, "1.5.20"), (1, _quota_envelope(status="ERROR", error="synthetic failure"))])
    diagnostics = {
        "stage": "session_list", "elapsed_ms": 31, "process": "nonzero_exit",
        "initialize": {"outcome": "success", "elapsed_ms": 2},
        "session_list": {"outcome": reason, "elapsed_ms": 26},
        "network": "failure_detected" if cause else "no_failure_detected",
    }
    if cause:
        diagnostics["network_cause"] = cause
    result = agy_auth_status._check_agy_usage(
        str(tmp_path / "agy.exe"), {}, Event(),
        command=lambda *_: next(commands),
        acp_probe=lambda *_, **__: {"state": "unknown", "reason": reason, "diagnostics": diagnostics},
    )
    assert (result["state"], result["reason"]) == ("unknown", reason)
    assert result["diagnostics"]["stage"] == "acp"
    assert result["diagnostics"]["acp"] == diagnostics
    assert result["diagnostics"]["version"]["outcome"] == "success"
    assert result["diagnostics"]["usage"]["outcome"] == "nonzero_exit"
    assert result["diagnostics"].get("network_cause") == cause
    assert "synthetic failure" not in str(result)


def test_windows_unknown_build_does_not_receive_usage_prompt(tmp_path, monkeypatch):
    def command(argv, *_):
        assert argv[1:] == ["--version"]
        return 0, "1.5.19"

    monkeypatch.setattr(agy_auth_status, "_windows_command", command)
    monkeypatch.setattr(agy_auth_status, "_check_agy_acp", pytest.fail)
    result = _fixture_quota(str(tmp_path / "agy.exe"), {}, Event())
    assert (result["state"], result["reason"]) == ("unknown", "usage_build_unsupported")


@windows_job
def test_windows_quota_job_captures_output_and_closes_input(tmp_path):
    import time

    source = (
        "import subprocess, sys; "
        "assert sys.stdin.buffer.read() == b''; "
        "assert subprocess.run([sys.executable, '-c', 'print(123)'], stdout=subprocess.PIPE).stdout.strip() == b'123'; "
        "print('test diagnostic', file=sys.stderr, flush=True); "
        f"print({_quota_envelope()!r}, flush=True)"
    )
    rc, output = agy_auth_status._windows_command(
        [sys.executable, "-I", "-c", source], str(tmp_path), dict(os.environ), time.monotonic() + 5, Event(),
    )
    assert rc == 0 and "test diagnostic" in output
    assert agy_auth_status._usage_result(output) == ("usage_succeeded", None)


@pytest.mark.parametrize("reason", ["timeout", "cancelled"])
@pytest.mark.parametrize("locks, close_fails", [(2, False), (4, True)])
def test_usage_preserves_primary_error_during_cleanup(tmp_path, monkeypatch, reason, locks, close_fails):
    cancelled = Event()
    real_remove = agy_auth_status.shutil.rmtree
    cleanup_attempts = []
    delays = []

    def remove(directory):
        cleanup_attempts.append(directory)
        if len(cleanup_attempts) <= locks:
            error = PermissionError("private locked path")
            error.winerror = 32
            raise error
        real_remove(directory)

    class Session:
        def __init__(self, argv, *_args, **_kwargs):
            self.version = argv[1] == "--version"
            self.proc = SimpleNamespace(stdin=SimpleNamespace(close=lambda: None), returncode=None)
            self.proc.poll = lambda: self.proc.returncode
            self.lines = iter(("1.5.20\n", None))

        def line(self):
            if self.version:
                return next(self.lines)
            if reason == "cancelled":
                cancelled.set()
            raise agy_auth_status.DiscoveryError(reason)

        def close(self):
            self.proc.returncode = 0 if self.version else 17
            if not self.version and close_fails:
                raise OSError("private pipe error")

    monkeypatch.setattr(agy_auth_status, "_WindowsProbeSession", Session)
    monkeypatch.setattr(agy_auth_status.shutil, "rmtree", remove)
    monkeypatch.setattr(agy_auth_status.time, "sleep", delays.append)
    monkeypatch.setattr(agy_auth_status, "_check_agy_acp", pytest.fail)
    try:
        result = _fixture_quota(str(tmp_path / "agy.exe"), {}, cancelled)
        assert result["reason"] == reason and result["state"] == "unknown"
        assert result["diagnostics"]["process"] == "nonzero_exit"
        assert result["diagnostics"].get("process_cleanup") == ("failed" if close_fails else None)
        assert result["diagnostics"].get("workspace_cleanup") == ("failed" if locks == 4 else None)
        assert len(cleanup_attempts) == min(locks + 1, 4)
        assert sum(delays) <= 0.35 + 0.00001
        assert "private" not in str(result)
    finally:
        if cleanup_attempts and Path(cleanup_attempts[0]).exists():
            real_remove(cleanup_attempts[0])


@windows_job
def test_windows_probe_workspace_retries_real_delete_sharing_conflict(monkeypatch):
    details = {}
    attempts = []
    locked = None
    directory = None

    def release(delay):
        attempts.append(delay)
        locked.close()

    monkeypatch.setattr(agy_auth_status.time, "sleep", release)
    try:
        with agy_auth_status._probe_workspace(details, "flops-test-agy-sharing-") as directory:
            # The standard Windows CRT file handle does not share deletion.
            locked = (directory / "fixture.log").open("wb")
            locked.write(b"fixture")
            locked.flush()
        assert attempts == [0.05]
        assert not directory.exists() and not details
    finally:
        if locked is not None:
            locked.close()
        if directory is not None and directory.exists():
            agy_auth_status.shutil.rmtree(directory)
