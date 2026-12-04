from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
from types import SimpleNamespace

import pytest

from python_core.executor import bg_task_registry
from python_core.executor.bg_task_registry import BgTaskRegistry
from python_core.executor.coding_agent_proxy import AgentConfigError
from python_core.executor.coding_agents import CodingAgents
from python_core.executor.running_agent_sessions import current_launch, dispatch_scope
from python_core.shared.service import runtime_service


@pytest.fixture
def fixture(monkeypatch):
    registry = BgTaskRegistry()
    monkeypatch.setattr(bg_task_registry, "get_registry", lambda: registry)
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: registry)
    session = SimpleNamespace(user_id="fixture-owner", server_base_url="https://example.invalid")
    state = [session]
    service = runtime_service.RuntimeService.__new__(runtime_service.RuntimeService)
    service.store = SimpleNamespace(load=lambda: state[0])
    service._active_process_lock = Lock()
    service._cancelled_tool_task_ids = set()
    service._device_info = lambda: {"device_id": "fixture-device"}
    service.coding_agents = CodingAgents(lambda: [], service.store.load)
    try:
        yield service, registry, state
    finally:
        registry.shutdown()


def dispatch(service, agent, tid, *, scope, background=False):
    token = dispatch_scope.set(scope)
    try:
        return service._handle_ws_run_tool(None, tid, f"local_{agent}_agent", {"background": background})
    finally:
        dispatch_scope.reset(token)


def snapshot(service, agent):
    return service.coding_agents.handle({"op": "coding_agents.list_running", "agent_id": agent})["sessions"]


@pytest.mark.parametrize("agent", ("codex", "claude", "cursor", "agy"))
def test_dispatch_lifecycle_and_deduplication(fixture, agent):
    service, registry, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    entered, identified, reveal, finish = Event(), Event(), Event(), Event()

    def launch(args, *, task_id, **_):
        tracked = current_launch()
        if args["background"]:
            registry.register_managed(task_id=task_id, pid=0, cancel=lambda: None,
                                      display_launch_id=tracked.id,
                                      extra={"subagent_kind": agent, "session_id": "private-native-id"})
        else:
            entered.set()
            assert reveal.wait(5)
            tracked.running("private-native-id")
            identified.set()
            assert finish.wait(5)
        return {"ok": True}

    setattr(service, f"run_{agent}_agent", launch)
    with ThreadPoolExecutor() as pool:
        future = pool.submit(dispatch, service, agent, "fg", scope=scope)
        try:
            assert entered.wait(5)
            assert [r["state"] for r in snapshot(service, agent)] == ["starting"]
            reveal.set()
            assert identified.wait(5)
            assert dispatch(service, agent, "bg", scope=scope, background=True)["ok"]
            [row] = snapshot(service, agent)
            assert row["foreground"] and row["background"] and row["state"] == "running"
            assert set(row) == {"id", "source", "state", "started_at", "foreground", "background", "can_interrupt", "interrupt_reason"}
            assert not row["can_interrupt"] and row["interrupt_reason"] == "multiple_tasks"
            state[0] = SimpleNamespace(user_id="different-account", server_base_url=owner.server_base_url)
            assert snapshot(service, agent) == []
            state[0] = SimpleNamespace(user_id=owner.user_id, server_base_url="https://other.invalid")
            assert snapshot(service, agent) == []
            state[0] = owner
        finally:
            reveal.set()
            finish.set()
        assert future.result(5)["ok"]
    assert not snapshot(service, agent)[0]["foreground"]
    registry.complete_managed("bg", {}, 0)
    assert snapshot(service, agent) == []


def test_unknown_shared_and_previous_registrations_are_hidden(fixture):
    service, registry, state = fixture
    assertions = []
    service.run_codex_agent = lambda *args, **kw: assertions.append(current_launch()) or {"ok": True}
    for scope in [None, (state[0].server_base_url, "different-account")]:
        dispatch(service, "codex", "untrusted", scope=scope, background=True)
    assert assertions == [None, None]
    registry.register_managed(task_id="reuse", pid=0, cancel=lambda: None,
                              extra={"subagent_kind": "codex", "session_id": "previous"})
    owner = state[0]
    dispatch(service, "codex", "reuse", scope=(owner.server_base_url, owner.user_id), background=True)
    assert snapshot(service, "codex") == []
    registry.complete_managed("reuse", {}, 0)


def test_terminal_is_separate_and_account_scoped(fixture):
    service, _, state = fixture
    owner = state[0]
    controller = service.coding_agents
    controller._terminal_scope = (owner.server_base_url, owner.user_id)
    controller._terminal_agent = "agy"
    controller._terminal_display = {"id": "display-only", "source": "terminal", "state": "open", "started_at": 1}
    controller._agy_login = SimpleNamespace(running=lambda: True)
    assert snapshot(service, "agy") == [controller._terminal_display]
    assert snapshot(service, "codex") == []
    controller._agy_login.running = lambda: False
    assert snapshot(service, "agy") == []
    state[0] = None
    with pytest.raises(AgentConfigError, match="Sign in"):
        snapshot(service, "agy")


def test_cursor_real_runner_with_isolated_process_boundary(fixture, monkeypatch, tmp_path):
    from threading import Thread
    from python_core.executor import cursor_cli

    service, _, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    service._resolve_subagent_cwd = lambda _: tmp_path
    service._active_processes = {}
    service._running_agent_sessions = {}
    service._coding_command = lambda _, cwd, command: (None, command)
    monkeypatch.setattr(cursor_cli, "resolve_cursor_agent_cli", lambda: ("fixture-cli", ""))
    marker = Event()
    ended = Event()

    class Process:
        def poll(self):
            return self.returncode

        @property
        def returncode(self):
            return 0 if ended.is_set() else None

    def spawn(*args, stream_sender, **kwargs):
        line = '{"type":"system","subtype":"init","session_id":"isolated-cursor"}\n'

        def read():
            stream_sender(line)
            marker.set()

        return Process(), Thread(target=read), {"stdout": line, "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", spawn)
    def run():
        token = dispatch_scope.set(scope)
        try:
            return service._handle_ws_run_tool(lambda _: None, "cursor-run", "local_cursor_agent",
                                               {"prompt": "fixture-only"})
        finally:
            dispatch_scope.reset(token)

    with ThreadPoolExecutor() as pool:
        future = pool.submit(run)
        try:
            assert marker.wait(4)
            assert [r["state"] for r in snapshot(service, "cursor")] == ["running"]
        finally:
            ended.set()
        assert future.result(5)["session_id"] == "isolated-cursor"
    assert snapshot(service, "cursor") == []


def interrupt(service, agent, display_id, **extra):
    return service.coding_agents.handle({
        "op": "coding_agents.interrupt", "agent_id": agent, "display_id": display_id, **extra,
    })


def test_owned_background_interrupt_uses_real_exit_and_outbox(fixture, monkeypatch, tmp_path):
    import subprocess
    import sys

    from python_core.executor import result_outbox

    service, registry, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    outbox = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    monkeypatch.setattr(result_outbox, "get_outbox", lambda: outbox)
    got_finished = Event()
    got_unrelated = Event()
    receipts = []

    def send(event):
        if event["type"] == "task_finished":
            receipts.append(event)
            (got_finished if event["task_id"] == "first" else got_unrelated).set()

    registry.set_async_event_sender(send)
    processes = []

    def run(args, *, task_id, **kw):
        proc = subprocess.Popen(
            [sys.executable, "-c", "import sys; print('ready', flush=True); sys.stdin.read()"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True,
            cwd=tmp_path,
        )
        processes.append(proc)
        assert proc.stdout.readline() in (b"ready\n", b"ready\r\n")
        registry.register(task_id=task_id, proc=proc, log_path="", kind="subagent",
                          user_id=owner.user_id, device_id="fixture-device", conversation_id="fixture-parent",
                          display_launch_id=current_launch().id,
                          extra={"subagent_kind": "cursor", "subagent_track": "notify", "session_id": task_id})
        return {"ok": True}

    service.run_cursor_agent = run
    try:
        dispatch(service, "cursor", "first", scope=scope, background=True)
        [first] = snapshot(service, "cursor")
        dispatch(service, "cursor", "unrelated", scope=scope, background=True)
        assert first["can_interrupt"]
        state[0] = SimpleNamespace(user_id="other", server_base_url=owner.server_base_url)
        with pytest.raises(AgentConfigError) as wrong_account:
            interrupt(service, "cursor", first["id"])
        assert wrong_account.value.code == "session_not_running"
        state[0] = owner
        with pytest.raises(AgentConfigError) as raw_id:
            interrupt(service, "cursor", first["id"], task_id="unrelated")
        assert raw_id.value.code == "bad_request"
        assert interrupt(service, "cursor", first["id"])["status"] == "interrupt_requested"
        assert got_finished.wait(5)
        [receipt] = receipts
        assert receipt["conversation_id"] == "fixture-parent"
        assert receipt["task_id"] == "first" and receipt["exit_code"] != 0
        assert receipt["status"] == "killed" and receipt["agent_ok"] is False
        assert receipt["terminal_error"]["code"] == "user_interrupted"
        assert receipt["execution_status"] == "interrupted"
        assert any(payload["task_id"] == "first" and payload["type"] == "task_finished"
                   for _, payload in outbox.iter_pending())
        assert processes[1].poll() is None
        with pytest.raises(AgentConfigError) as stale:
            interrupt(service, "cursor", first["id"])
        assert stale.value.code == "session_not_running"
    finally:
        for proc in processes:
            proc.stdin.close()
            proc.wait(timeout=5)
            proc.stdout.close()
        if len(processes) > 1:
            assert got_unrelated.wait(5)


def test_interrupt_is_idempotent_in_flight_and_rechecks_account(fixture):
    from python_core.executor.running_agent_sessions import InterruptError

    service, _, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    running, entered, release, done = Event(), Event(), Event(), Event()
    calls = []

    def stop(authorized):
        calls.append(1)
        entered.set()
        assert release.wait(5)
        if not authorized():
            raise InterruptError("session_changed")

    def run(*args, **kwargs):
        current_launch().running(stop=stop)
        running.set()
        assert done.wait(5)
        return {"ok": True}

    service.run_codex_agent = run
    with ThreadPoolExecutor() as pool:
        live = pool.submit(dispatch, service, "codex", "fg", scope=scope)
        try:
            assert running.wait(5)
            [row] = snapshot(service, "codex")
            stopping = pool.submit(interrupt, service, "codex", row["id"])
            assert entered.wait(5)
            assert interrupt(service, "codex", row["id"])["status"] == "interrupt_requested"
            state[0] = SimpleNamespace(user_id="other", server_base_url=owner.server_base_url)
            release.set()
            with pytest.raises(AgentConfigError) as switched:
                stopping.result(5)
            assert switched.value.code == "session_changed" and len(calls) == 1
        finally:
            done.set()
            release.set()
        assert live.result(5)["ok"]


@pytest.mark.parametrize("stage", ["before_spawn", "preflight_error", "creating", "natural_exit"])
def test_startup_interrupt_real_background_dispatch_offline(fixture, monkeypatch, tmp_path, stage):
    import subprocess
    import sys
    from threading import Thread

    from python_core.executor import cursor_cli, result_outbox

    service, registry, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    service._resolve_subagent_cwd = lambda _: tmp_path
    service._active_processes = {}
    service._running_agent_sessions = {}
    service._SUBAGENT_SESSION_ID_WAIT_SEC = 0
    persisted = Event()

    class FixtureOutbox(result_outbox.ResultOutbox):
        def put(self, key, payload):
            super().put(key, payload)
            if payload.get("type") == "task_finished" and payload.get("task_id") == "startup-task":
                persisted.set()

    outbox = FixtureOutbox(tmp_path / "outbox.db")
    monkeypatch.setattr(result_outbox, "get_outbox", lambda: outbox)
    monkeypatch.setattr(runtime_service, "default_task_log_dir", lambda: tmp_path)
    monkeypatch.setattr(cursor_cli, "resolve_cursor_agent_cli", lambda: ("fixture-cli", ""))
    entered, release = Event(), Event()
    processes = []

    def coding_command(_, cwd, command):
        if stage in {"before_spawn", "preflight_error"}:
            entered.set()
            assert release.wait(5)
            if stage == "preflight_error":
                raise RuntimeError("isolated preflight failure")
        return None, command

    def spawn(*args, **kwargs):
        proc = subprocess.Popen(
            [sys.executable, "-c", "import sys; print('ready', flush=True); sys.stdin.read()"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, start_new_session=True, cwd=tmp_path,
        )
        processes.append(proc)
        assert proc.stdout.readline() in (b"ready\n", b"ready\r\n")
        entered.set()
        assert release.wait(5)
        return proc, Thread(target=lambda: None), {}

    service._coding_command = coding_command
    monkeypatch.setattr(runtime_service, "run_via_user_shell", spawn)

    def run():
        token = dispatch_scope.set(scope)
        try:
            return service._handle_ws_run_tool(None, "startup-task", "local_cursor_agent",
                                              {"prompt": "fixture-only", "background": True, "_subagent_track": "notify"},
                                              conversation_id="fixture-parent")
        finally:
            dispatch_scope.reset(token)

    try:
        with ThreadPoolExecutor() as pool:
            result = pool.submit(run)
            try:
                assert entered.wait(5)
                [row] = snapshot(service, "cursor")
                assert row["state"] == "starting" and row["can_interrupt"]
                state[0] = SimpleNamespace(user_id="another-account", server_base_url=owner.server_base_url)
                with pytest.raises(AgentConfigError, match="could not"):
                    interrupt(service, "cursor", row["id"])
                state[0] = owner
                assert interrupt(service, "cursor", row["id"])["status"] == "interrupt_requested"
                assert interrupt(service, "cursor", row["id"])["status"] == "interrupt_requested"
                if stage == "natural_exit":
                    processes[0].stdin.close()
                    assert processes[0].wait(5) == 0
            finally:
                release.set()
            outcome = result.result(5)
        registry.wait_task("startup-task", timeout_seconds=5)
        if stage in {"before_spawn", "preflight_error"}:
            assert processes == []
            assert not (tmp_path / "startup-task.log").exists()
            assert outcome["ok"] is False and outcome["delivery"]["status"] == "not_delivered"
        elif stage == "natural_exit":
            assert registry.get_task("startup-task")["exit_code"] == 0
            assert not registry.get_task("startup-task").get("terminal_error")
        else:
            assert processes[0].poll() not in (0, None)
        assert snapshot(service, "cursor") == []
        if stage != "natural_exit":
            assert persisted.wait(5)
            [receipt] = [value for _, value in outbox.iter_pending()
                         if value["type"] == "task_finished" and value["task_id"] == "startup-task"]
            assert receipt["task_id"] == "startup-task" and receipt["conversation_id"] == "fixture-parent"
            assert receipt["execution_status"] == "interrupted" and receipt["agent_ok"] is False
            assert receipt["terminal_error"]["code"] == "user_interrupted"
            if stage in {"before_spawn", "preflight_error"}:
                assert receipt["delivery"] == {"status": "not_delivered", "phase": "startup"}
                assert not receipt.get("session_id")
            sent = []
            registry.set_async_event_sender(sent.append)
            assert [event for event in sent if event["type"] == "task_finished"
                    and event["task_id"] == "startup-task"] == [receipt]
    finally:
        for proc in processes:
            if not proc.stdin.closed:
                proc.stdin.close()
            proc.wait(timeout=5)
            proc.stdout.close()


def test_windows_spawn_window_uses_only_owned_tree(monkeypatch):
    from python_core.executor.running_agent_sessions import Launch

    windows_calls = []
    monkeypatch.setattr(bg_task_registry, "_IS_WINDOWS", True)
    monkeypatch.setattr(bg_task_registry.subprocess, "run",
                        lambda argv, **kw: windows_calls.append(argv) or SimpleNamespace(returncode=0))
    launch = Launch(("https://example.invalid", "owner"), "cursor", "task", True)
    launch.startup_cancelled = True
    proc = SimpleNamespace(pid=4321, poll=lambda: None)
    launch.publish_process(lambda authorized: bg_task_registry.interrupt_agent_process(proc, authorized))
    assert windows_calls == [["taskkill", "/F", "/T", "/PID", "4321"]]


def test_native_submission_without_confirmed_turn_does_not_offer_unsafe_stop(fixture):
    from python_core.executor.running_agent_sessions import startup_checkpoint

    service, _, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    submitted, release = Event(), Event()

    def run(*args, **kwargs):
        startup_checkpoint(current_launch(), seal=True)
        submitted.set()
        assert release.wait(5)
        return {"ok": False, "delivery": {"status": "unknown"}}

    service.run_agy_agent = run
    with ThreadPoolExecutor() as pool:
        future = pool.submit(dispatch, service, "agy", "pending-ack", scope=scope)
        try:
            assert submitted.wait(5)
            [row] = snapshot(service, "agy")
            assert not row["can_interrupt"] and row["interrupt_reason"] == "interrupt_unconfirmed"
            with pytest.raises(AgentConfigError) as rejected:
                interrupt(service, "agy", row["id"])
            assert rejected.value.code == "interrupt_unconfirmed"
        finally:
            release.set()
        assert future.result(5)["delivery"]["status"] == "unknown"


@pytest.mark.parametrize("agent", ("claude", "codex", "cursor", "agy"))
def test_task_diagnostic_uses_launch_identity_and_async_terminal_evidence(fixture, tmp_path, agent):
    import json

    service, registry, state = fixture
    service.coding_agents = CodingAgents(lambda: [], service.store.load, diagnostics_dir=tmp_path / "diagnostics")
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    launch_ids = []

    def launch(args, **_):
        launch_ids.append(current_launch().id)
        if args["background"]:
            return {"ok": True, "execution_status": "running"}
        return {"ok": True, "exit_code": 0, "stdout": "private-task-output"}

    setattr(service, f"run_{agent}_agent", launch)
    dispatch(service, agent, "private-sync", scope=scope)
    dispatch(service, agent, "private-async", scope=scope, background=True)
    journal = service.coding_agents.diagnostics
    from .test_coding_agent_diagnostics import wait_journal
    wait_journal(journal, scope)
    assert [row["code"] for row in journal.summary(scope=scope)] == ["succeeded"]
    # Controllers can register a background receipt from a worker with no launch ContextVar.
    assert current_launch() is None
    registry.register_managed(task_id="private-async", pid=0, cancel=lambda: None,
                              display_launch_id=launch_ids[1], extra={"subagent_kind": agent})
    registry.complete_managed("private-async", {"execution_status": "unknown", "stdout": "private-task-output"}, 1)
    wait_journal(journal, scope)
    rows = journal.summary(scope=scope)
    assert [(row["trace_id"], row["agent"], row["code"]) for row in rows] == [
        (launch_ids[0], agent, "succeeded"), (launch_ids[1], agent, "unknown"),
    ]
    assert "private-" not in json.dumps(rows)


def test_failed_background_start_logs_terminal_result_and_releases_reservation(fixture, tmp_path):
    import sqlite3
    import time
    from contextlib import closing
    from .test_coding_agent_diagnostics import wait_journal

    service, registry, state = fixture
    service.coding_agents = CodingAgents(lambda: [], service.store.load, diagnostics_dir=tmp_path)
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    journal = service.coding_agents.diagnostics

    def fail(*_, **__):
        raise RuntimeError("sensitive startup details")

    service.run_cursor_agent = fail
    with closing(sqlite3.connect(journal._file)) as db:
        db.execute("BEGIN EXCLUSIVE")
        started = time.monotonic()
        for index in range(10):
            with pytest.raises(RuntimeError):
                dispatch(service, "cursor", f"failed-{index}", scope=scope, background=True)
        assert time.monotonic() - started < .12
        assert not registry._pending_task_diagnostics
        db.rollback()
    wait_journal(journal, scope)
    rows = journal.summary(scope=scope)
    assert [row["code"] for row in rows] == ["failed"] * 10
    assert "sensitive" not in str(rows)


@pytest.mark.parametrize("agent", ("codex", "claude", "agy"))
def test_real_replay_does_not_consume_pending_diagnostic_capacity(fixture, tmp_path, agent):
    import time

    from python_core.executor.agy_sessions import AgySessions
    from python_core.executor.claude_sessions import ClaudeSessions
    from python_core.executor.codex_sessions import CodexSessions
    from .test_agy_sessions import FakeAcp
    from .test_claude_steering import FakeStream
    from .test_coding_agent_diagnostics import wait_journal
    from .test_codex_steering import FakeRPC

    service, registry, state = fixture
    owner = state[0]
    scope = (owner.server_base_url, owner.user_id)
    service.coding_agents = CodingAgents(lambda: [], service.store.load, diagnostics_dir=tmp_path)
    journal = service.coding_agents.diagnostics
    if agent == "codex":
        manager = CodexSessions("fake", registry, tmp_path / agent, factory=FakeRPC, probe=lambda _: {}, idle_seconds=1000)
    elif agent == "claude":
        manager = ClaudeSessions("fake", registry, tmp_path / agent, factory=FakeStream, monitor=False, linger_seconds=0)
    else:
        manager = AgySessions("fake", registry, tmp_path / agent, env={}, factory=FakeAcp, settings_updater=lambda: None)
    original = []

    def run(args, *, task_id, **_):
        if not original:
            original.append(current_launch().id)
        return manager.run({**args, "prompt": "fixture", "message_id": "replayed"},
                           {"user_id": owner.user_id}, task_id=task_id, cwd=str(tmp_path))

    setattr(service, f"run_{agent}_agent", run)
    pending = journal.trace("task", "cursor", launch_id="1" * 32, scope=scope)
    registry.track_task_diagnostics("late-registration", "1" * 32, pending)
    try:
        result = dispatch(service, agent, "original", scope=scope, background=True)
        assert result["execution_status"] == "running", result
        if agent == "claude":
            FakeStream.instances[-1].echo()
        for i in range(520):
            if i == 260:
                if agent == "codex":
                    FakeRPC.instances[-1].finish()
                elif agent == "claude":
                    FakeStream.instances[-1].result()
                else:
                    acp_owner = manager.owners["s1"]
                    acp_owner.event("session/update", {"update": {
                        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "fixture answer"},
                    }})
                    rpc = acp_owner.rpc
                    next(iter(rpc.pending.values())).set_result({"result": {"stopReason": "end_turn"}})
            replay = dispatch(service, agent, f"replay-{i}", scope=scope, background=True)
            assert replay["deduplicated"] is True
        assert list(registry._pending_task_diagnostics) == [("late-registration", "1" * 32)]
        if agent == "codex":
            assert sum(method == "turn/start" for method, _ in FakeRPC.instances[-1].calls) == 1
        elif agent == "claude":
            assert len(FakeStream.instances[-1].users()) == 1
        else:
            assert len(rpc.pending) == 1
        registry.register_managed(task_id="late-registration", pid=0, cancel=lambda: None, display_launch_id="1" * 32)
        registry.complete_managed("late-registration", {"agent_ok": True}, 0)
        wait_journal(journal, scope)
        deadline = time.monotonic() + 2
        while len(rows := journal.summary(scope=scope)) < 2:
            assert time.monotonic() < deadline, rows
            time.sleep(.01)
        assert {row["trace_id"]: row["code"] for row in rows} == {
            original[0]: "succeeded", "1" * 32: "succeeded",
        }
    finally:
        if agent == "codex":
            manager.close_idle()
        elif agent == "claude":
            manager.close()
        journal.close()
