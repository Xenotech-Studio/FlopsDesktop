"""Exercise the public CLI over the real, isolated Core control transport."""
from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from types import SimpleNamespace

import pytest

from python_cli import coding_cli, flops_cli
from python_cli.ports_cli import ControlError
from python_core.executor import bg_task_registry, coding_agents
from python_core.executor.coding_agent_proxy import AgentProxySettings
from python_core.executor.running_agent_sessions import current_launch
from python_core.shared.service.server import _start_coding_agent_control
from python_core.shared.storage import Session, SessionStore

AGENTS = ("claude", "codex", "cursor", "agy")
pytestmark = pytest.mark.skipif(sys.platform not in coding_agents.MANAGED_PLATFORMS, reason="Managed coding control platform")
CLI = [sys.executable, "-m", "python_cli.flops_cli", "coding"]


@pytest.fixture
def core(monkeypatch):
    # macOS Unix sockets have a short sockaddr_un path limit.
    with tempfile.TemporaryDirectory(prefix="flc-", dir="/tmp" if sys.platform == "darwin" else None) as folder:
        home = Path(folder).resolve()
        monkeypatch.setenv("HOME", str(home))
        monkeypatch.setenv("USERPROFILE", str(home))
        monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(home / "claude"))
        monkeypatch.setenv("CODEX_HOME", str(home / "codex"))
        monkeypatch.setenv("CURSOR_CONFIG_DIR", str(home / "cursor"))
        monkeypatch.setattr("python_core.shared.service.server.SESSION_FILE", home / ".flops-desktop" / "session.json")
        store = SessionStore(home / ".flops-desktop" / "session.json")
        store.save(Session(user_id="fixture-user", access_token="fixture-token",
                           device_id="fixture-device", server_base_url="https://example.invalid"))

        class FixtureSession:
            def __getitem__(self, _):
                return store.load()

            def __setitem__(self, _, value):
                if value is None:
                    store.clear()
                else:
                    store.save(Session(**vars(value)))

        state = FixtureSession()
        monkeypatch.setattr(coding_agents, "member_status", lambda _: (False, True))
        service = coding_agents.CodingAgents(lambda: [], store.load, session_snapshot=store.locked_snapshot)
        service.settings = AgentProxySettings(home, managed_claude_dir=home / "managed")
        server = _start_coding_agent_control(SimpleNamespace(coding_agents=service))
        assert server is not None
        try:
            yield service, state, home
        finally:
            service.close()
            server.stop()


def cli(*args):
    from unittest.mock import patch

    # The in-process control fixtures use this process as their HTTP Core.
    with patch.object(coding_cli.ports_cli, "install_runtime_pid", return_value=os.getpid()):
        return flops_cli.dispatch(flops_cli.build_parser().parse_args(["coding", *args]))


@pytest.mark.parametrize("action", ("install", "update"))
@pytest.mark.parametrize("fault", ("disconnect", "missing-job-id", "missing-phase", "invalid-state"))
def test_install_submission_unacknowledged_after_core_accepts(core, monkeypatch, capsys, action, fault):
    from python_core.portfwd import ControlServer

    service, _, _ = core
    installed = Event()
    if action == "update":
        installed.set()
    monkeypatch.setitem(coding_agents.PROBES, "codex", (installed.is_set, lambda: "fake-codex" if installed.is_set() else None))

    def vendor(*args, **kwargs):
        installed.set()
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    seen = []
    handle = ControlServer.handle

    def modify_reply(server, request):
        result = handle(server, request)
        seen.append(request["op"])
        if request["op"] == "coding_agents.manage_install":
            assert result["ok"] and result["result"]["job_id"]
            if fault == "disconnect":
                raise ConnectionResetError("private fixture details")
            receipt = {"state": "running", "phase": "queued", "job_id": result["result"]["job_id"]}
            if fault == "missing-job-id":
                receipt.pop("job_id")
            elif fault == "missing-phase":
                receipt.pop("phase")
            else:
                receipt["state"] = "unexpected"
            return {"ok": True, "result": receipt}
        return result

    monkeypatch.setattr(ControlServer, "handle", modify_reply)
    assert cli(action, "codex", "--setup-proxy", "127.0.0.1:54321") == 1
    captured = capsys.readouterr()
    assert "install_submission_unknown" in captured.err
    assert "may have started" in captured.err and "final state is unconfirmed" in captured.err
    assert "Do not submit it again" in captured.err
    assert "127.0.0.1:54321" not in captured.err and "private fixture details" not in captured.err
    assert not captured.out
    assert seen == ["coding_agents.manage_install"]
    job_id, = service._jobs
    deadline = time.monotonic() + 5
    status = coding_cli.call("install_status", job_id=job_id)
    while status["state"] == "running" and time.monotonic() < deadline:
        time.sleep(0.02)
        status = coding_cli.call("install_status", job_id=job_id)
    assert status["state"] == "succeeded"


def test_install_jobs_are_account_scoped_over_private_control(core, monkeypatch):
    service, session, _ = core
    account_a = session[0]
    account_b = SimpleNamespace(**{**vars(account_a), "user_id": "other-fixture-user"})
    other_server = SimpleNamespace(**{**vars(account_a), "server_base_url": "https://other.example.invalid"})
    started, release = Event(), Event()
    monkeypatch.setitem(coding_agents.PROBES, "codex", (lambda: False, lambda: None))

    def vendor(agent, proxy, *, execution, direct, **kwargs):
        assert direct and proxy is None
        started.set()
        assert release.wait(5)
        execution.checkpoint()
        return 1

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    params = dict(agent_id="codex", action="install", setup_proxy=None, idempotency_key="shared-key")

    def submit():
        return coding_cli.call("manage_install", **params)

    def assert_denied(operation, **kwargs):
        with pytest.raises(ControlError) as foreign:
            coding_cli.call(operation, **kwargs)
        with pytest.raises(ControlError) as missing:
            coding_cli.call(operation, **{key: "missing" for key in kwargs})
        assert (foreign.value.code, foreign.value.message) == (missing.value.code, missing.value.message)
        assert foreign.value.code == "install_not_found"

    def terminal(job_id):
        deadline = time.monotonic() + 5
        while True:
            status = coding_cli.call("install_status", job_id=job_id)
            if status["state"] != "running":
                return status
            assert time.monotonic() < deadline
            time.sleep(.02)

    try:
        with ThreadPoolExecutor(2) as pool:
            first, duplicate = pool.map(lambda _: submit(), range(2))
        job_id = first["job_id"]
        assert duplicate["job_id"] == job_id and started.wait(5)
        assert "owner" not in first and not service._jobs[job_id]["execution"].cancelled.is_set()
        for principal in (account_b, other_server, None):
            session[0] = principal
            assert_denied("install_status", job_id=job_id)
            assert_denied("cancel_install", idempotency_key=params["idempotency_key"])
            for key in (params["idempotency_key"], "unrelated-key"):
                with pytest.raises(ControlError) as busy:
                    coding_cli.call("manage_install", **{**params, "idempotency_key": key})
                assert busy.value.code == "install_unavailable"
            assert not service._jobs[job_id]["execution"].cancelled.is_set()

        session[0] = SimpleNamespace(**{**vars(account_a), "access_token": "refreshed-fixture-token",
                                        "server_base_url": account_a.server_base_url + "/"})
        assert submit()["job_id"] == job_id
        assert coding_cli.call("install_status", job_id=job_id)["state"] == "running"
        assert coding_cli.call("cancel_install", idempotency_key=params["idempotency_key"])["cancel_requested"]
        release.set()
        assert terminal(job_id)["cancel_verified"]

        for principal in (account_b, None):
            session[0] = principal
            new_id = submit()["job_id"]
            assert new_id != job_id
            assert terminal(new_id)["route"] == "direct"
            assert_denied("install_status", job_id=job_id)

        # An entry without ownership cannot be adopted as a signed-out job.
        service._jobs[job_id].pop("owner")
        assert_denied("install_status", job_id=job_id)
        service._jobs[job_id]["key"] = "old-unscoped-key"
        assert_denied("cancel_install", idempotency_key="old-unscoped-key")
        fresh = coding_cli.call("manage_install", **{**params, "idempotency_key": "old-unscoped-key"})
        assert fresh["job_id"] != job_id
        assert terminal(fresh["job_id"])["route"] == "direct"
    finally:
        release.set()


@pytest.mark.parametrize("switch_at", ("queued", "executing"))
def test_account_switch_does_not_authorize_installer_side_effects(core, monkeypatch, switch_at):
    service, session, _ = core
    account_a = session[0]
    account_b = SimpleNamespace(**{**vars(account_a), "user_id": "other-fixture-user"})
    entered, release, finished = Event(), Event(), Event()
    ran = []
    monkeypatch.setitem(coding_agents.PROBES, "codex", (lambda: bool(ran), lambda: "fake-codex" if ran else None))

    def vendor(*args, **kwargs):
        ran.append(True)
        entered.set()
        assert release.wait(5)
        return 0

    worker = service._install_managed

    def gated_worker(*args):
        try:
            if switch_at == "queued":
                entered.set()
                assert release.wait(5)
            worker(*args)
        finally:
            finished.set()

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    monkeypatch.setattr(service, "_install_managed", gated_worker)
    job = coding_cli.call("manage_install", agent_id="codex", action="install",
                          setup_proxy="direct", runtime_proxy="direct", idempotency_key="switch")
    try:
        assert entered.wait(5)
        session[0] = account_b
        release.set()
        assert finished.wait(5)
        with pytest.raises(ControlError) as error:
            coding_cli.call("install_status", job_id=job["job_id"])
        assert error.value.code == "install_not_found"
        session[0] = account_a
        status = coding_cli.call("install_status", job_id=job["job_id"])
        assert status["state"] == "failed" and status["error"] == "session_changed"
        assert bool(ran) == (switch_at == "executing")
        assert not service.settings.read("codex").path.exists()
    finally:
        release.set()


@pytest.fixture
def install_commit(core, monkeypatch):
    service, state, home = core
    installed = Event()
    snapshot = service.settings.read("codex")
    snapshot.path.parent.mkdir(parents=True, exist_ok=True)
    snapshot.path.write_text("KEEP_FIXTURE=preserved\n", encoding="utf-8")
    monkeypatch.setitem(coding_agents.PROBES, "codex", (installed.is_set, lambda: "fake-codex" if installed.is_set() else None))

    def vendor(agent, proxy, *, direct, **kwargs):
        assert direct and proxy is None
        installed.set()
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    return state, home, snapshot.path, installed


def _start_commit_install():
    return coding_cli.call("manage_install", agent_id="codex", action="install",
                           runtime_proxy="direct", idempotency_key="commit-fixture")["job_id"]


def _wait_commit_install(job_id):
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        status = coding_cli.call("install_status", job_id=job_id)
        if status["state"] != "running":
            return status
        time.sleep(0.02)
    pytest.fail("installation did not reach a terminal state")


@pytest.mark.parametrize("mutation", ("other-account", "other-account-new-config", "same-account-relogin", "same-name-other-server",
                                      "anonymous-login", "anonymous-no-change", "same-session-metadata",
                                      "revision-conflict"))
def test_install_proxy_commit_rechecks_session_and_revision(core, install_commit, monkeypatch, mutation):
    from python_core.executor import coding_agent_proxy

    state, home, path, installed = install_commit
    account_a = state[0]
    writer = SessionStore(home / ".flops-desktop" / "session.json")
    if mutation.startswith("anonymous"):
        writer.clear()
    before_commit, release, worker_done = Event(), Event(), Event()
    service, _, _ = core
    original_write = coding_agent_proxy._write
    worker = service._install_managed

    def observe_worker(*args):
        try:
            worker(*args)
        finally:
            worker_done.set()

    monkeypatch.setattr(service, "_install_managed", observe_worker)

    def gated_write(snapshot, content, **kwargs):
        before_commit.set()
        assert release.wait(8)
        return original_write(snapshot, content, **kwargs)

    monkeypatch.setattr(coding_agent_proxy, "_write", gated_write)
    job_id = _start_commit_install()
    expected = path.read_bytes()
    changed_accounts = ("other-account", "other-account-new-config", "same-name-other-server", "anonymous-login")
    try:
        assert before_commit.wait(5) and installed.is_set()
        if mutation in changed_accounts:
            if mutation == "same-name-other-server":
                replacement = Session(**{**vars(account_a), "server_base_url": "https://other.example.invalid"})
            else:
                replacement = Session(**{**vars(account_a), "user_id": "other-fixture-user"})
            writer.clear()
            writer.save(replacement)
            if mutation == "other-account-new-config":
                path.write_text("KEEP_FIXTURE=other-account-config\n", encoding="utf-8")
                expected = path.read_bytes()
        elif mutation == "same-account-relogin":
            writer.clear()
            writer.save(account_a)  # Identical token and account cannot revive the old authorization.
        elif mutation == "same-session-metadata":
            writer.save(Session(**{**vars(account_a), "k_user_base64": "fixture-metadata"}))
        elif mutation == "revision-conflict":
            path.write_text("KEEP_FIXTURE=newer-revision\n", encoding="utf-8")
            expected = path.read_bytes()
        release.set()
        assert worker_done.wait(8)
        if mutation in changed_accounts:
            with pytest.raises(ControlError) as hidden:
                coding_cli.call("install_status", job_id=job_id)
            assert hidden.value.code == "install_not_found"
            if mutation == "anonymous-login":
                writer.clear()
            else:
                writer.save(account_a)
        status = _wait_commit_install(job_id)
        assert "session_generation" not in status
        if mutation in ("anonymous-no-change", "same-session-metadata"):
            assert status["state"] == "succeeded"
            assert b"FLOPS_CODING_AGENT_PROXY_MODE=direct" in path.read_bytes()
        else:
            assert status["state"] == "failed"
            assert status["error"] == ("revision_conflict" if mutation == "revision-conflict" else "session_changed")
            assert "installed, but its runtime proxy was not saved" in status["message"]
            assert path.read_bytes() == expected
        assert installed.is_set()
    finally:
        release.set()


def test_session_writer_in_another_process_waits_for_proxy_commit(install_commit, monkeypatch):
    from python_core.executor import coding_agent_proxy

    state, home, path, _ = install_commit
    account_a = state[0]
    replacing, release = Event(), Event()
    original_replace = os.replace

    def gated_replace(src, dst, *args, **kwargs):
        if dst == path:
            replacing.set()
            assert release.wait(8)
        return original_replace(src, dst, *args, **kwargs)

    monkeypatch.setattr(coding_agent_proxy.os, "replace", gated_replace)
    job_id = _start_commit_install()
    attempt, finished = home / "switch-attempted", home / "switch-finished"
    child = None
    try:
        assert replacing.wait(5)
        child = subprocess.Popen([sys.executable, "-c", """
from pathlib import Path
import sys
from python_core.shared.storage import Session, SessionStore
home = Path(sys.argv[1])
store = SessionStore(home / ".flops-desktop" / "session.json")
(home / "switch-attempted").touch()
store.clear()
store.save(Session("other-fixture-user", "synthetic", "https://example.invalid", "synthetic-device"))
(home / "switch-finished").touch()
""", str(home)], cwd=Path(coding_cli.__file__).resolve().parents[1])
        deadline = time.monotonic() + 5
        while not attempt.exists() and time.monotonic() < deadline and child.poll() is None:
            time.sleep(.02)
        assert attempt.exists()
        with pytest.raises(subprocess.TimeoutExpired):
            child.wait(timeout=.25)
        assert not finished.exists()
        release.set()
        assert child.wait(timeout=8) == 0 and finished.exists()
        with pytest.raises(ControlError) as hidden:
            coding_cli.call("install_status", job_id=job_id)
        assert hidden.value.code == "install_not_found"
        state[0] = account_a
        assert _wait_commit_install(job_id)["state"] == "succeeded"
        assert b"FLOPS_CODING_AGENT_PROXY_MODE=direct" in path.read_bytes()
    finally:
        release.set()
        if child is not None:
            child.wait(timeout=10)


@pytest.mark.parametrize("handoff", ("before", "during"))
def test_installer_reports_profile_loss_around_proxy_replace(core, install_commit, monkeypatch, handoff):
    from python_core.executor import coding_agent_proxy

    service, _, _ = core
    _, _, path, installed = install_commit
    current = [True]
    monkeypatch.setattr(service, "install_profile_current", lambda: current[0])
    original_write = coding_agent_proxy._write
    original_replace = os.replace
    previous = path.read_bytes()

    def write(snapshot, content, **options):
        if handoff == "before":
            current[0] = False
        return original_write(snapshot, content, **options)

    def replace(src, dst, *args, **kwargs):
        if handoff == "during" and dst == path:
            current[0] = False
        return original_replace(src, dst, *args, **kwargs)

    monkeypatch.setattr(coding_agent_proxy, "_write", write)
    monkeypatch.setattr(coding_agent_proxy.os, "replace", replace)
    status = _wait_commit_install(_start_commit_install())
    assert installed.is_set() and status["state"] == "failed"
    if handoff == "before":
        assert status["error"] == "core_changed"
        assert "runtime proxy was not saved" in status["message"]
        assert path.read_bytes() == previous
    else:
        assert status["error"] == "proxy_commit_unconfirmed"
        assert "could not be confirmed" in status["message"]
        assert "not saved" not in status["message"]
        assert path.read_bytes() != previous


def test_install_control_rejects_same_user_wrong_core_pid(core):
    service, _, _ = core
    with pytest.raises(ControlError) as denied:
        coding_cli.call("manage_install", expected_pid=os.getpid() + 1,
                        agent_id="codex", action="install", idempotency_key="wrong-core")
    assert denied.value.code == "control_core_mismatch"
    assert "request was not sent" in denied.value.message
    assert not service._jobs


@pytest.mark.skipif(sys.platform == "win32", reason="Unix socket connection fixture")
def test_install_submission_connection_refused(monkeypatch, capsys):
    import socket

    with tempfile.TemporaryDirectory(prefix="flc-refused-", dir="/tmp") as folder:
        monkeypatch.setenv("HOME", folder)
        directory = Path(folder) / ".flops-desktop/coding-agents"
        directory.mkdir(parents=True, mode=0o700)
        endpoint = directory / "control.sock"
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
            listener.bind(str(endpoint))
            endpoint.chmod(0o600)
            assert cli("install", "codex") == 1
        error = capsys.readouterr().err
        assert "control_unavailable" in error and "request was not sent" in error
        assert "may have started" not in error


@pytest.mark.parametrize("action", ("install", "update"))
@pytest.mark.parametrize("setup, message, unsupported", (
    (None, "Invalid managed installation request.", True),
    ("direct", "Invalid managed installation request.", False),
    (None, "A valid install idempotency key is required.", False),
))
def test_managed_install_legacy_validation_hint(core, monkeypatch, capsys, action, setup, message, unsupported):
    service, _, _ = core
    requests = []

    def reject(request):
        requests.append(request)
        raise coding_agents.AgentConfigError("bad_request", message)

    monkeypatch.setattr(service, "start_install", reject)
    options = () if setup is None else ("--setup-proxy", setup)
    assert cli(action, "agy", *options) == 1
    error = capsys.readouterr().err
    if unsupported:
        assert "unsupported_core" in error
        assert "Flops Core 0.2.58 or later. Switch to an updated Core and retry." in error
    else:
        assert f"bad_request: {message}" in error
    request, = requests
    assert request["op"] == "coding_agents.manage_install"
    assert request["action"] == action and request["setup_proxy"] == setup
    assert request["runtime_proxy"] is None
    assert not service._jobs


@pytest.mark.parametrize("outcome", ("success", "failure", "lost", "interrupt"))
@pytest.mark.parametrize("tty", (True, False))
@pytest.mark.parametrize("action", ("install", "update"))
def test_install_progress_and_cleanup(monkeypatch, capsys, tty, outcome, action):
    class ProgressStream(io.StringIO):
        def isatty(self):
            return tty

    stream = ProgressStream()
    clock = [0]
    monkeypatch.setattr(coding_cli, "sys", SimpleNamespace(**{**vars(sys), "stderr": stream}))

    def sleep(_):
        clock[0] += 301
        if clock[0] == 903 and outcome == "interrupt":
            raise KeyboardInterrupt()

    monkeypatch.setattr(coding_cli, "time", SimpleNamespace(monotonic=lambda: clock[0], sleep=sleep))

    def call(operation, **kwargs):
        if operation == "manage_install" or clock[0] < 602:
            return dict(job_id="fixture-job", state="running", phase="downloading", route="bridge")
        if operation == "cancel_install":
            return dict(job_id="fixture-job", state="cancelled", cancel_verified=False)
        if clock[0] == 602:
            return dict(job_id="fixture-job", state="running", phase="executing", route="bridge")
        if outcome == "lost":
            raise ControlError("control_unavailable", "private transport details")
        if outcome == "failure":
            return dict(state="failed", error="install_failed", message="Fixture install failed.")
        return dict(state="succeeded")

    monkeypatch.setattr(coding_cli, "call", call)
    assert cli(action, "codex") == {"success": 0, "failure": 1, "lost": 1, "interrupt": 130}[outcome]
    progress = stream.getvalue()
    assert "executing via bridge" in progress
    if tty:
        assert "\r" in progress and "00:15:03" in progress
        first_line = progress.split("\n", 1)[0]
        assert first_line.count("downloading via bridge") == 2
        assert first_line.endswith("executing via bridge")
    else:
        assert "\r" not in progress and "\x1b" not in progress
        assert progress.count("downloading via bridge") == 1
        assert progress.count("executing via bridge") == 1
    if outcome == "interrupt":
        assert "state: cancel_unconfirmed" in progress
    elif outcome == "lost":
        assert "fixture-job" in progress and "may still be running" in progress
        assert "private transport details" not in progress
    elif outcome == "failure":
        assert "Fixture install failed." in progress
    else:
        assert ("Installed" if action == "install" else "Updated") + " codex." in capsys.readouterr().out


@pytest.mark.skipif(sys.platform == "win32", reason="POSIX pseudo-terminal fixture")
def test_install_progress_on_real_pty(core, monkeypatch):
    import pty
    import select
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    _, _, home = core
    installed = Event()
    monkeypatch.setitem(coding_agents.PROBES, "codex", (installed.is_set, lambda: "fake-codex" if installed.is_set() else None))

    def vendor(agent, proxy, *, phase, **kwargs):
        phase("executing")
        time.sleep(1.2)
        installed.set()
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    class Health(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(json.dumps({"pid": os.getpid()}).encode())

        def log_message(self, *_args):
            pass

    health = ThreadingHTTPServer(("127.0.0.1", 0), Health)
    health_thread = Thread(target=health.serve_forever, daemon=True)
    health_thread.start()
    master, slave = pty.openpty()
    output = bytearray()
    try:
        result = subprocess.run([*CLI, "install", "codex", "--setup-proxy", "direct", "--proxy", "direct"],
                                stdin=subprocess.DEVNULL, stdout=slave, stderr=slave,
                                env={**os.environ, "PYTHONPATH": str(Path(coding_cli.__file__).resolve().parents[1]),
                                     "FLOPS_RUNTIME_URL": f"http://127.0.0.1:{health.server_port}"},
                                cwd=home, timeout=10)
        assert result.returncode == 0
        while select.select([master], [], [], 0.1)[0]:
            output.extend(os.read(master, 8192))
    finally:
        os.close(master)
        os.close(slave)
        health.shutdown()
        health.server_close()
        health_thread.join(timeout=3)
    progress, success = output.split(b"\n", 1)
    assert progress.count(b"\r") >= 3
    assert b"[coding install] executing via direct" in progress
    assert b"Installed codex." in success


def test_proxy_saved_config_round_trip_and_racing_revision(core, capsys):
    service, _, home = core
    config = home / "claude" / "settings.json"
    config.parent.mkdir()
    config.write_text('{"permissions":{"allow":["fixture"]},"env":{"KEEP":"untouched",'
                      '"HTTPS_PROXY":"http://private:credential@proxy.invalid"}}', encoding="utf-8")
    assert cli("proxy", "get", "claude", "--json") == 0
    serialized = capsys.readouterr().out
    assert "credential" not in serialized
    original = json.loads(serialized)["revision"]
    assert cli("proxy", "set", "claude", "local", "--url", "127.0.0.1:9010", "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "proxy_conflict"

    def save(port):
        try:
            return coding_cli.call("update_config", agent_id="claude", mode="local", proxy_url=f"127.0.0.1:{port}",
                                   expected_revision=original, accept_replace_http_proxy_keys=True)["changed"]
        except ControlError as exc:
            return exc.code

    with ThreadPoolExecutor(2) as pool:
        assert set(pool.map(save, (9010, 9011))) == {True, "revision_conflict"}
    assert cli("proxy", "set", "claude", "direct", "--if-revision", original, "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "revision_conflict"
    assert cli("proxy", "set", "claude", "direct", "--replace-http-proxy", "--json") == 0
    assert json.loads(capsys.readouterr().out)["effective_mode"] == "direct"
    assert json.loads(config.read_text(encoding="utf-8")) == {
        "permissions": {"allow": ["fixture"]},
        "env": {"KEEP": "untouched", "FLOPS_CODING_AGENT_PROXY_MODE": "direct"},
    }
    assert service.settings.read("claude").mode == "direct"


def test_cli_launch_checks_project_proxy_and_rejects_extra_arguments(core, monkeypatch):
    service, _, home = core
    project_config = home / ".claude"
    project_config.mkdir()
    (project_config / "settings.json").write_text('{"env":{"HTTPS_PROXY":"http://other.invalid"}}', encoding="utf-8")
    service.settings.save("claude", "direct", None, service.settings.read("claude").revision)
    monkeypatch.setitem(coding_agents.PROBES, "claude", (lambda: True, lambda: str(home / "must-not-launch")))
    monkeypatch.setattr(coding_agents, "AgentTerminal", lambda *_args, **_kwargs: pytest.fail("attempted to launch"))
    request = {"agent_id": "claude", "login_id": "22222222-2222-2222-2222-222222222222",
               "cwd": str(home), "cols": 80, "rows": 24}
    with pytest.raises(ControlError, match="Unexpected terminal request"):
        coding_cli.call("login_start_cli", **request, argv=["--config=elsewhere"])
    with pytest.raises(ControlError) as denied:
        coding_cli.call("login_start_cli", **request)
    assert denied.value.code == "proxy_conflict"


def test_member_revoked_before_spawn(core, monkeypatch, capsys):
    service, state, home = core
    eligible = [True]
    monkeypatch.setattr(coding_agents, "member_status", lambda _: (eligible[0], True))
    monkeypatch.setattr(service, "_bridge_support", lambda _agent: (None, None))
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda: True, lambda: str(home / "must-not-launch")))
    monkeypatch.setattr(coding_agents, "AgyLogin", lambda *_args, **_kwargs: pytest.fail("attempted to launch"))
    monkeypatch.setattr(service, "bridge", lambda agent: (service._require_member(agent), 6789)[1])
    assert cli("proxy", "check", "agy", "--fresh", "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "member_mode_required"
    assert cli("proxy", "set", "agy", "member", "--json") == 0
    capsys.readouterr()
    eligible[0] = False
    assert cli("proxy", "get", "agy", "--json") == 0
    assert json.loads(capsys.readouterr().out)["effective_mode"] == "blocked"
    with pytest.raises(ControlError) as error:
        coding_cli.call("login_start_cli", agent_id="agy", cwd=str(home), cols=80, rows=24,
                        login_id="22222222-2222-2222-2222-222222222222")
    assert error.value.code == "membership_required"
    assert service.settings.read("agy").mode == "member"
    state[0] = None
    assert cli("list", "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "not_logged_in"


@pytest.mark.skipif(sys.platform != "linux", reason="Linux process proxy policy")
def test_linux_member_policy_and_failed_probe_never_spawn(core, monkeypatch, capsys):
    service, _, home = core
    config = home / "claude" / "settings.json"
    config.parent.mkdir()
    config.write_text('{"env":{"KEEP":"untouched"},"permissions":{"allow":["fixture"]}}')
    monkeypatch.setattr(coding_agents, "member_status", lambda _: (True, True))
    monkeypatch.setitem(coding_agents.PROBES, "claude", (lambda: True, lambda: str(home / "fixture")))
    monkeypatch.setattr(coding_agents, "AgentTerminal", lambda *_args, **_kwargs: pytest.fail("attempted to launch"))

    assert cli("proxy", "set", "claude", "member", "--json") == 0
    state = json.loads(capsys.readouterr().out)
    assert state["bridge_enforcement"] == "process_proxy"
    assert not state["member_config_pending"]
    assert json.loads(config.read_text()) == {
        "permissions": {"allow": ["fixture"]},
        "env": {"KEEP": "untouched", "FLOPS_CODING_AGENT_PROXY_MODE": "member"},
    }
    policy = service.settings.launch("claude", home, service.bridge)
    assert "sandbox-exec" not in policy.command("cli")
    assert policy.environment({"NO_PROXY": "*", "ALL_PROXY": "example.invalid"}) == {
        "CLAUDE_CONFIG_DIR": str(config.parent),
        **policy.values,
    }
    assert policy.values["HTTPS_PROXY"].startswith("http://127.0.0.1:")

    def unavailable(_listener, agent, **_opts):
        assert agent == "claude"
        return {"state": "unavailable", "reason": "upstream_unavailable"}

    monkeypatch.setattr(coding_agents.MemberProxy, "verify_egress", unavailable)
    assert cli("proxy", "check", "claude", "--fresh", "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "upstream_unavailable"
    result = coding_cli.call("login_start_cli", agent_id="claude", cwd=str(home), cols=80, rows=24,
                            login_id="22222222-2222-2222-2222-222222222222")
    assert result["bridge"]["reason"] == "upstream_unavailable"
    assert service.settings.read("claude").mode == "member"


def test_active_scope_interrupt_request_and_terminal_state(core, monkeypatch, capsys):
    service, state, _ = core
    registry = bg_task_registry.BgTaskRegistry()
    monkeypatch.setattr(bg_task_registry, "get_registry", lambda: registry)
    entered, requested, finish = Event(), Event(), Event()
    scope = (state[0].server_base_url, state[0].user_id)

    def launch():
        active = current_launch()
        active.publish_process(lambda authorized: (authorized() and requested.set()))
        entered.set()
        assert finish.wait(10)
        return {"ok": True}

    with ThreadPoolExecutor(1) as pool:
        task = pool.submit(service.running_sessions.run, registry, scope, "codex", "fixture-task", False, launch)
        try:
            assert entered.wait(5)
            assert cli("list", "--background", "--json") == 0
            assert json.loads(capsys.readouterr().out)["sessions"] == []
            assert cli("list", "--json") == 0
            row, = json.loads(capsys.readouterr().out)["sessions"]
            assert row["agent_id"] == "codex" and row["foreground"]
            assert cli("interrupt", "codex", row["id"], "--json") == 0
            assert json.loads(capsys.readouterr().out)["status"] == "interrupt_requested"
            assert requested.is_set()
            assert coding_cli.call("list_running_cli", agent_id=None)["sessions"]
        finally:
            finish.set()
        assert task.result(5)["ok"]
    assert coding_cli.call("list_running_cli", agent_id=None)["sessions"] == []
    with pytest.raises(ControlError) as error:
        coding_cli.call("interrupt", agent_id="codex", display_id=row["id"])
    assert error.value.code == "session_not_running"
    registry.shutdown()


def _fake_agent(home, monkeypatch, agent):
    script = home / "fake_agent.py"
    script.write_text(
        "import os, sys, time\n"
        "print('READY:' + str(os.get_terminal_size().columns) + ':' + os.getcwd(), flush=True)\n"
        "print('ROUTE:' + os.environ.get('HTTPS_PROXY', ''), flush=True)\n"
        "try:\n"
        "    value = input()\n"
        "    print('INPUT:' + value + ':' + str(os.get_terminal_size().columns), flush=True)\n"
        "    if value == 'wait':\n"
        "        time.sleep(20)\n"
        "except KeyboardInterrupt:\n"
        "    sys.exit(42)\n"
        "sys.exit(37)\n", encoding="utf-8",
    )
    if sys.platform == "win32":
        executable = home / "fake-agent.cmd"
        executable.write_text(f'@echo off\r\n"{sys.executable}" "{script}" %*\r\nexit /b %errorlevel%\r\n',
                              encoding="utf-8")
    else:
        script.write_text(f"#!{sys.executable}\n" + script.read_text(encoding="utf-8"), encoding="utf-8")
        script.chmod(0o700)
        executable = script
    monkeypatch.setitem(coding_agents.PROBES, agent, (lambda: True, lambda: str(executable)))


def _collect(read, output, expected):
    deadline = time.monotonic() + 12
    while expected not in output and time.monotonic() < deadline:
        chunk = read()
        if chunk is None:
            break
        output.extend(chunk)
    assert expected in output, output


@pytest.mark.parametrize("agent", AGENTS)
@pytest.mark.parametrize("scenario", ("exit", "switch", pytest.param("ctrl-c", marks=pytest.mark.skipif(
    sys.platform == "win32", reason="Processed Ctrl-C is a known headless conhost limitation"))))
def test_native_terminal_through_private_control(core, monkeypatch, agent, scenario):
    service, state, home = core
    project = home / "project with spaces"
    project.mkdir()
    _fake_agent(home, monkeypatch, agent)
    cfg = service.settings.read(agent)
    service.settings.save(agent, "local", "http://127.0.0.1:9012", cfg.revision)
    argv = [*CLI, "run", agent, "--cwd", str(project)]
    output = bytearray()

    def interact(read, write, resize):
        _collect(read, output, b"ROUTE:http://127.0.0.1:9012")
        assert f"READY:83:{project.resolve()}".encode() in output
        row, = coding_cli.call("list_running_cli", agent_id=None)["sessions"]
        assert row["source"] == "terminal" and row["agent_id"] == agent
        assert not row.get("can_interrupt")
        if scenario == "switch":
            state[0] = SimpleNamespace(**{**vars(state[0]), "access_token": "changed"})
            _collect(read, output, b"session_changed")
            return
        resize(91, 31)
        time.sleep(0.25)
        if scenario == "ctrl-c":
            write(b"wait\r")
            _collect(read, output, b"INPUT:wait:91")
            write(b"\x03")
        else:
            write(b"fixture input\r")
            _collect(read, output, b"INPUT:fixture input:91")

    expected = {"switch": 1, "ctrl-c": 42, "exit": 37}[scenario]
    if sys.platform == "win32":
        from python_core.executor.conpty import ConPTY

        # Launch the real CLI in an outer ConPTY. Its host exit code belongs to
        # conhost, so capture the CLI exit via a test-only Python driver.
        receipt = home / "cli-status"
        driver = home / "driver.py"
        driver.write_text(
            "import pathlib, sys\nfrom python_cli.flops_cli import main\n"
            f"pathlib.Path({str(receipt)!r}).write_text(str(main()))\n", encoding="utf-8",
        )
        env = {**os.environ, "PYTHONPATH": str(Path.cwd())}
        console = ConPTY.spawn([sys.executable, str(driver), *argv[3:]], str(Path.cwd()), env, 83, 27,
                               require_job=True)
        try:
            def read():
                time.sleep(0.02)
                try:
                    return console.read_available(8192)
                except EOFError:
                    return None

            interact(read, console.write, console.resize)
            deadline = time.monotonic() + 8
            while not receipt.exists() and time.monotonic() < deadline:
                time.sleep(0.05)
            assert int(receipt.read_text()) == expected
        finally:
            console.close(force=not receipt.exists())
    else:
        import fcntl
        import pty
        import select
        import struct
        import termios

        master, slave = pty.openpty()
        before = termios.tcgetattr(slave)

        def resize(cols, rows):
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

        def read():
            return os.read(master, 8192) if select.select([master], [], [], 0.1)[0] else b""

        resize(83, 27)
        proc = subprocess.Popen(argv, stdin=slave, stdout=slave, stderr=slave)
        try:
            interact(read, lambda data: os.write(master, data), resize)
            assert proc.wait(8) == expected
            after = termios.tcgetattr(slave)
            # Darwin may set PENDIN in the line discipline on restore.
            after[3] &= ~termios.PENDIN
            before[3] &= ~termios.PENDIN
            assert after == before
        finally:
            os.close(master)
            os.close(slave)
            if proc.poll() is None:
                proc.wait(15)

    assert coding_cli.call("list_running_cli", agent_id=None)["sessions"] == []


def test_headless_and_unsupported_core(core, monkeypatch, capsys):
    assert cli("run", "claude") == 1
    assert "tty_required" in capsys.readouterr().err

    def old_core(*_args, **_kwargs):
        raise ControlError("unknown_op", "Unknown operation")

    monkeypatch.setattr(coding_cli.ports_cli, "call", old_core)
    assert cli("list", "claude", "--json") == 1
    assert json.loads(capsys.readouterr().out)["error"] == "unsupported_core"


@pytest.mark.skipif(sys.platform != "win32", reason="Windows processed console input")
def test_processed_ctrl_c_cancels_turn_without_closing_private_terminal(core, monkeypatch):
    from python_core.executor.conpty import ConPTY

    service, _, home = core
    project = home / "project"
    project.mkdir()
    script = home / "processed.py"
    script.write_text(
        "import ctypes,msvcrt,time\n"
        "from ctypes import wintypes\n"
        "k=ctypes.WinDLL('kernel32');k.GetStdHandle.restype=wintypes.HANDLE\n"
        "k.SetConsoleCtrlHandler(None,False)\n"
        "h=k.GetStdHandle(-10);m=wintypes.DWORD();assert k.GetConsoleMode(h,ctypes.byref(m))\n"
        "k.SetConsoleMode(h,m.value|1)\n"
        "print('TURN_READY',flush=True)\n"
        "try:\n"
        " while True:time.sleep(.05)\n"
        "except KeyboardInterrupt:print('TURN_CANCELLED',flush=True)\n"
        "k.SetConsoleMode(h,m.value&~1)\n"
        "print('NEXT_READY',flush=True)\n"
        "print('NEXT:'+msvcrt.getwch(),flush=True)\n"
        "time.sleep(20)\n", encoding="utf-8",
    )
    executable = home / "agent.cmd"
    executable.write_text(f'@echo off\r\n"{sys.executable}" "{script}"\r\n', encoding="utf-8")
    monkeypatch.setitem(coding_agents.PROBES, "codex", (lambda: True, lambda: str(executable)))
    cfg = service.settings.read("codex")
    service.settings.save("codex", "local", "http://127.0.0.1:9012", cfg.revision)
    driver = home / "driver.py"
    driver.write_text("from python_cli.flops_cli import main\nraise SystemExit(main())\n", encoding="utf-8")
    console = ConPTY.spawn([sys.executable, str(driver), "coding", "run", "codex", "--cwd", str(project)],
                           str(Path.cwd()), {**os.environ, "PYTHONPATH": str(Path.cwd())}, 83, 27, require_job=True)
    output = bytearray()

    def read():
        time.sleep(0.02)
        try:
            return console.read_available(8192)
        except EOFError:
            return None

    try:
        _collect(read, output, b"TURN_READY")
        console.write(b"\x03")
        _collect(read, output, b"TURN_CANCELLED")
        _collect(read, output, b"NEXT_READY")
        assert len(coding_cli.call("list_running_cli", agent_id="codex")["sessions"]) == 1
        console.write(b"x")
        _collect(read, output, b"NEXT:x")
    finally:
        # Both the outer test console and the Core-owned terminal are private.
        console.close(force=True)


@pytest.mark.parametrize("agent", AGENTS)
def test_agent_inventory_and_uninstalled_show(core, monkeypatch, capsys, agent):
    service, _, _ = core
    for key in AGENTS:
        monkeypatch.setitem(coding_agents.PROBES, key, (lambda **_: pytest.fail("launched vendor CLI"), lambda: None))
    assert cli() == 0
    plain = capsys.readouterr().out
    assert all(key in plain for key in AGENTS) and "proxy:" not in plain
    assert cli("-v") == 0
    inventory = capsys.readouterr().out
    assert all(key in inventory for key in AGENTS)
    assert "proxy: legacy" in inventory
    assert cli("show", agent) == 0
    output = capsys.readouterr().out
    assert "not installed" in output and "Proxy: legacy" in output and "Config file:" in output
    assert not service.settings.read(agent).path.exists()


@pytest.mark.parametrize("agent", AGENTS)
def test_agent_install_update_and_routes(core, monkeypatch, capsys, agent):
    service, _, _ = core
    installed = [False]
    calls = []
    monkeypatch.setitem(coding_agents.PROBES, agent, (lambda **_: pytest.fail("probed vendor CLI"),
                                                    lambda: "fixture" if installed[0] else None))
    monkeypatch.setattr(service, "_bridge_support", lambda _: ("cli_missing", None))

    def vendor(key, proxy, **options):
        if len(calls) and agent == "agy":
            assert options["update_executable"] == "fixture"
        else:
            assert "update_executable" not in options
        calls.append((key, proxy))
        installed[0] = True
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    monkeypatch.setattr(service, "_install_through_bridge", lambda key, phase, **options: vendor(key, "bridge", **options))
    assert cli("update", agent) == 1
    assert "Install " in capsys.readouterr().err
    assert calls == []
    assert cli("install", agent, "--proxy", "127.0.0.1:7890",
               "--setup-proxy", "https://127.0.0.1:9999") == 0
    assert f"flops coding run {agent}" in capsys.readouterr().out
    assert calls == [(agent, "https://127.0.0.1:9999")]
    snapshot = service.settings.read(agent)
    assert snapshot.mode == "local" and "http://127.0.0.1:7890" in snapshot.proxy_values(("HTTPS_PROXY",))
    jobs = len(service._jobs)
    assert cli("install", agent, "--proxy", "invalid url", "--setup-proxy", "invalid url") == 0
    assert "already installed" in capsys.readouterr().out
    assert len(service._jobs) == jobs
    assert service.settings.read(agent).revision == snapshot.revision
    assert calls == [(agent, "https://127.0.0.1:9999")]
    assert cli("update", agent) == 0
    assert calls[-1] == (agent, None)
    assert cli("update", agent, "--setup-proxy", "127.0.0.1:8888") == 0
    assert calls[-1] == (agent, "http://127.0.0.1:8888")
    assert service.settings.read(agent).revision == snapshot.revision


def test_default_install_bridge_failure_is_closed_and_set_proxy_alias(core, monkeypatch, capsys):
    service, _, _ = core
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: None))
    monkeypatch.setattr(coding_agents, "websocket", object())
    monkeypatch.setattr(coding_agents, "_run_install", lambda *a, **k: pytest.fail("unexpected direct installer"))
    assert cli("install", "agy", "--proxy", "127.0.0.1:7890", "--setup-proxy", "bridge") == 1
    assert "membership_required" in capsys.readouterr().err
    assert not service.settings.read("agy").path.exists()
    assert cli("set-proxy", "agy", "https://127.0.0.1:7890") == 0
    assert cli("set-proxy", "agy", "direct") == 0
    monkeypatch.setattr(service, "_require_member", lambda _: None)
    for value in ("bridge", "member"):
        assert cli("set-proxy", "agy", value) == 0
        assert "bridge" in capsys.readouterr().out
        assert service.settings.read("agy").mode == "member"


def test_update_and_upgrade_alias(monkeypatch):
    calls = []
    monkeypatch.setattr(flops_cli, "run_upgrade", lambda **options: calls.append(options) or 0)
    for name in ("update", "upgrade"):
        assert flops_cli.dispatch(flops_cli.build_parser().parse_args([name, "--beta"])) == 0
    assert calls == [{"channel": "beta", "version": ""}] * 2


@pytest.mark.parametrize(("eligibility", "setup", "runtime", "expected_route", "expected_mode"), (
    ("eligible", None, None, "bridge", "member"),
    ("ineligible", None, None, "direct", "direct"),
    ("signed_out", None, None, "direct", "direct"),
    ("unknown", None, None, None, None),
    ("unknown", "127.0.0.1:7890", "direct", "local", "direct"),
    ("unknown", "direct", None, None, None),
    ("eligible", "direct", "127.0.0.1:7890", "direct", "local"),
))
def test_independent_installer_defaults(core, monkeypatch, capsys, eligibility, setup, runtime,
                                        expected_route, expected_mode):
    service, _, _ = core
    installed = []
    monkeypatch.setattr(service, "_eligibility", lambda **_: (eligibility, True))
    monkeypatch.setattr(service, "_bridge_support", lambda _: (None, None))
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: "fixture" if installed else None))

    def install(agent, proxy, *, direct, **options):
        installed.append("direct" if direct else "local")
        return 0

    def bridge(agent, phase, **options):
        installed.append("bridge")
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", install)
    monkeypatch.setattr(service, "_install_through_bridge", bridge)
    args = ["install", "agy"]
    if setup:
        args.extend(("--setup-proxy", setup))
    if runtime:
        args.extend(("--proxy", runtime))
    assert cli(*args) == (0 if expected_route else 1)
    if expected_route:
        assert installed == [expected_route]
        assert service.settings.read("agy").mode == expected_mode
    else:
        assert not installed and not service.settings.read("agy").path.exists()
        assert "eligibility_unknown" in capsys.readouterr().err


def test_eligible_default_does_not_retry_direct(core, monkeypatch, capsys):
    service, _, _ = core
    monkeypatch.setattr(service, "_eligibility", lambda **_: ("eligible", True))
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: None))
    monkeypatch.setattr(service, "_install_through_bridge", lambda *a, **k: 1)
    monkeypatch.setattr(coding_agents, "_run_install", lambda *a, **k: pytest.fail("direct retry"))
    assert cli("install", "agy") == 1
    assert "using bridge" in capsys.readouterr().err
    assert not service.settings.read("agy").path.exists()


@pytest.mark.parametrize("kind", ("before_vendor", "before_vendor_windows", "posix_escape", "windows_deferred"))
def test_ctrl_c_reports_only_verified_install_outcomes(core, monkeypatch, capsys, kind):
    from python_core.executor import coding_agent_install as installer

    if kind == "posix_escape" and sys.platform == "win32":
        pytest.skip("POSIX setsid fixture")
    before_vendor = kind in ("before_vendor", "before_vendor_windows")
    windows_client = sys.platform == "win32" or kind in ("before_vendor_windows", "windows_deferred")
    service, _, home = core
    launched = Event()
    released = home / "release-fixture"
    marker = home / "vendor-started"
    detached_finished = home / "detached-finished"
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: None))
    if windows_client and sys.platform != "win32":
        monkeypatch.setattr(coding_cli, "sys", SimpleNamespace(**{**vars(sys), "platform": "win32"}))
    if kind == "windows_deferred":
        monkeypatch.setattr(installer, "sys", SimpleNamespace(platform="win32"))

    def vendor(agent, proxy, *, execution, **options):
        launched.set()
        if before_vendor:
            assert execution.cancelled.wait(5)
            if windows_client:
                wait_for(released)
            execution.checkpoint()
        child = ("import pathlib,sys,time; "
                 "ready,release,done=map(pathlib.Path,sys.argv[1:]); ready.touch(); "
                 "end=time.monotonic()+8; "
                 "exec('while not release.exists() and time.monotonic()<end: time.sleep(0.02)'); done.touch()")
        if kind == "posix_escape":
            runner = ("import subprocess,sys,time; subprocess.Popen(sys.argv[1:],start_new_session=True); "
                      "time.sleep(10)")
            argv = [sys.executable, "-c", runner, sys.executable, "-c", child]
        else:
            argv = [sys.executable, "-c", child]
        execution.run([*argv, str(marker), str(released), str(detached_finished)])
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    original_sleep = time.sleep
    original_call = coding_cli.call
    interrupted = False

    def wait_for(path):
        deadline = time.monotonic() + 5
        while not path.exists() and time.monotonic() < deadline:
            original_sleep(0.02)
        assert path.exists()

    def sleep(seconds):
        nonlocal interrupted
        if not interrupted and seconds == 0.5:
            assert launched.wait(5)
            if not before_vendor:
                wait_for(marker)
            interrupted = True
            raise KeyboardInterrupt()
        original_sleep(seconds)

    def call(operation, **kwargs):
        result = original_call(operation, **kwargs)
        if operation == "cancel_install" and windows_client:
            assert result["state"] == "running" and result["cancel_requested"]
            assert not detached_finished.exists()
        if operation == "install_status" and windows_client:
            pytest.fail("Windows CLI waited on a pending cancellation")
        return result

    monkeypatch.setattr(coding_cli.time, "sleep", sleep)
    monkeypatch.setattr(coding_cli, "call", call)
    try:
        assert cli("install", "agy", "--setup-proxy", "direct", "--proxy", "direct") == 130
        output = capsys.readouterr().err
        expected = "cancelled" if before_vendor else "cancel_unconfirmed"
        job_id, = service._jobs
        if windows_client:
            # Keep Core pending until the CLI has returned, even when the
            # worker could otherwise finish before the reply is rendered.
            assert original_call("install_status", job_id=job_id)["state"] == "running"
            assert "state: running" in output and "state: cancelled" not in output
            assert "Core may still be running this installation." in output
            released.touch()
        else:
            assert f"state: {expected}" in output
        status = original_call("install_status", job_id=job_id)
        deadline = time.monotonic() + 5
        while status["state"] == "running" and time.monotonic() < deadline:
            original_sleep(.02)
            status = original_call("install_status", job_id=job_id)
        assert status["state"] == expected
        assert (status.get("cancel_verified") is True) == before_vendor
        assert not service.settings.read("agy").path.exists()
        if kind == "posix_escape":
            assert not detached_finished.exists()
            released.touch()
            wait_for(detached_finished)
    finally:
        released.touch()


@pytest.mark.parametrize("concurrent", (False, True))
def test_unspecified_runtime_preserves_user_choices_and_concurrent_updates(core, monkeypatch, capsys, concurrent):
    service, _, _ = core
    installed = []
    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: "fixture" if installed else None))
    snapshot = service.settings.read("agy")
    if not concurrent:
        service.settings.save("agy", "local", "http://127.0.0.1:2345", snapshot.revision)

    def installer(*args, **kwargs):
        if concurrent:
            service.settings.save("agy", "local", "http://127.0.0.1:2345", snapshot.revision)
        installed.append(True)
        return 0

    monkeypatch.setattr(coding_agents, "_run_install", installer)
    assert cli("install", "agy", "--setup-proxy", "direct") == int(concurrent)
    if concurrent:
        assert "revision_conflict" in capsys.readouterr().err
    assert service.settings.read("agy").proxy_values(("HTTPS_PROXY",)) == ["http://127.0.0.1:2345"]


def test_install_timeout_reports_route_and_stage(core, monkeypatch, capsys):
    from python_core.executor.coding_agent_install import InstallTimedOut

    monkeypatch.setitem(coding_agents.PROBES, "agy", (lambda **_: False, lambda: None))

    def vendor(agent, proxy, *, phase, **options):
        phase("release_payload")
        raise InstallTimedOut()

    monkeypatch.setattr(coding_agents, "_run_install", vendor)
    assert cli("install", "agy", "--setup-proxy", "direct", "--proxy", "direct") == 1
    output = capsys.readouterr().err
    assert "install_timeout" in output and "release_payload via direct" in output
    assert "No alternate route was attempted" in output


def test_cli_does_not_echo_unverified_cancelled_from_old_core(monkeypatch, capsys):
    def call(operation, **kwargs):
        if operation == "manage_install":
            raise KeyboardInterrupt()
        assert operation == "cancel_install"
        return {"job_id": "fixture", "state": "cancelled"}

    monkeypatch.setattr(coding_cli, "call", call)
    assert cli("install", "agy") == 130
    result = capsys.readouterr().err
    assert "state: cancel_unconfirmed" in result and "state: cancelled" not in result
