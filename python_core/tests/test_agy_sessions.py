from concurrent.futures import Future
from pathlib import Path
import sys
import textwrap

import pytest

from python_core.executor.agy_sessions import AgySessions


@pytest.fixture(autouse=True)
def isolated_agy_home(monkeypatch, tmp_path):
    home = tmp_path / "isolated-home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("HOMEDRIVE", "")
    monkeypatch.setenv("HOMEPATH", str(home))
    monkeypatch.setenv("AGY_CONFIG_DIR", str(home / "agy"))


class Registry:
    def __init__(self): self.registered = []; self.completed = []
    def register_managed(self, **kwargs): self.registered.append(kwargs); return kwargs
    def complete_managed(self, task_id, fields, exit_code): self.completed.append((task_id, fields, exit_code)); return True
    def update_task_fields(self, task_id, fields, *, reemit_started=False): return True


class FakeAcp:
    sequence = 0
    def __init__(self, executable, cwd, on_event, *, env):
        self.pid, self.on_event = 4321, on_event
        self.pending = {}
    def call(self, method, params, *, timeout=20):
        if method == "initialize": return {}, 1
        if method == "session/new": return {"sessionId":"s1", "models":{"currentModelId":"verified-model"}}, 2
        if method == "session/resume": return {"sessionId":params["sessionId"]}, 2
        raise AssertionError(method)
    def send(self, method, params):
        FakeAcp.sequence += 1; future = Future(); self.pending[FakeAcp.sequence] = future
        assert method == "session/prompt"
        return FakeAcp.sequence, future


class ImmediateFakeAcp(FakeAcp):
    def send(self, method, params):
        rid, future = super().send(method, params)
        future.set_result({"result": {"stopReason": "end_turn"}})
        return rid, future


def _manager(tmp_path):
    updates = []
    manager = AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=FakeAcp,
                          settings_updater=lambda: updates.append("new-session"))
    manager.settings_updates = updates
    return manager


def test_new_owner_reads_current_environment_without_changing_existing_owner(tmp_path):
    from python_core.executor.agy_sessions import _Owner

    observed = []
    current = {"HTTP_PROXY": "first"}

    class RecordingAcp(FakeAcp):
        def __init__(self, executable, cwd, on_event, *, env):
            observed.append(dict(env))
            super().__init__(executable, cwd, on_event, env=env)

    manager = AgySessions("agy", Registry(), tmp_path, env_factory=lambda: dict(current),
                          factory=RecordingAcp, settings_updater=lambda: None,
                          writer_probe=lambda pid: None)
    first = _Owner(manager, str(tmp_path), "", "")
    current["HTTP_PROXY"] = "second"
    second = _Owner(manager, str(tmp_path), "resumed", "")
    assert first.rpc is not second.rpc
    assert observed == [{"HTTP_PROXY": "first"}, {"HTTP_PROXY": "second"}]


def test_new_owner_applies_latest_membership_over_local_proxy(monkeypatch, tmp_path):
    from python_core.executor import agy_proxy
    from python_core.executor.agy_sessions import _Owner

    settings = tmp_path / "proxy.json"
    settings.write_text('{"proxy":"http://local.test:1234"}')
    monkeypatch.setattr(agy_proxy, "settings_path", lambda _home=None: settings)
    selected = [""]
    observed = []

    class RecordingAcp(FakeAcp):
        def __init__(self, executable, cwd, on_event, *, env):
            observed.append(dict(env))
            super().__init__(executable, cwd, on_event, env=env)

    manager = AgySessions("agy", Registry(), tmp_path / "state",
                          env_factory=lambda: agy_proxy.child_env({}, member_proxy=lambda required: selected[0]),
                          factory=RecordingAcp, settings_updater=lambda: None,
                          writer_probe=lambda pid: None)
    first = _Owner(manager, str(tmp_path), "", "")
    selected[0] = "http://127.0.0.1:17890"
    second = _Owner(manager, str(tmp_path), "resumed", "")
    assert first.rpc is not second.rpc
    assert [item["HTTPS_PROXY"] for item in observed] == ["http://local.test:1234", "http://127.0.0.1:17890"]


def _identity(pid, stamp="first"):
    return {"pid": pid, "started": stamp, "command_sha256": f"command-{stamp}"}


def test_real_acp_entry_uses_isolated_settings_and_fake_cli(monkeypatch, tmp_path):
    """Exercise the real session and stdio entry without real AGY or a network."""
    import json
    import os
    from python_core.executor import agy_acp

    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("HOMEDRIVE", "")
    monkeypatch.setenv("HOMEPATH", str(home))
    monkeypatch.setenv("AGY_CONFIG_DIR", str(home / "agy"))
    script = tmp_path / "fake_agy.py"
    script.write_text(textwrap.dedent('''\
        import json, sys
        for line in sys.stdin:
            request = json.loads(line)
            method = request.get("method")
            result = {"sessionId": "fake-session"} if method in ("session/new", "session/resume") else {}
            if method == "session/prompt": result = {"stopReason": "end_turn"}
            print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
            if method == "session/prompt": break
    '''), encoding="utf-8")
    monkeypatch.setattr(agy_acp, "acp_argv", lambda executable: [sys.executable, str(script)])
    manager = AgySessions("fake-only", Registry(), tmp_path / "state", env=dict(os.environ),
                          writer_probe=lambda pid: _identity(pid))
    result = manager.run({"prompt": "fake only", "background": True}, {}, task_id="fake", cwd=str(tmp_path))
    assert result["delivery"]["status"] == "accepted"
    settings = home / ".gemini" / "antigravity-cli" / "settings.json"
    assert json.loads(settings.read_text(encoding="utf-8")) == {"queuedMessages": "send-immediately"}
    manager.owners["fake-session"].rpc.proc.wait(timeout=10)


def test_continue_does_not_update_settings(tmp_path):
    manager = _manager(tmp_path)
    result = manager.run({"prompt": "continue", "resume_session_id": "s1", "background": True},
                         {}, task_id="continue", cwd=str(tmp_path))
    assert result["ok"] is True
    assert manager.settings_updates == []


def _restarting_manager(tmp_path, registry, probe):
    return AgySessions("agy", registry, Path(tmp_path), env={}, factory=FakeAcp,
                       settings_updater=lambda: None, writer_probe=probe)


def test_background_receipt_is_local_acceptance_then_unknown(tmp_path):
    manager = _manager(tmp_path)
    result = manager.run({"prompt":"first", "background":True, "_subagent_track":"notify"}, {}, task_id="t1", cwd=str(tmp_path))
    assert result["delivery"]["status"] == "accepted"
    assert result["delivery"]["upstream_confirmation"] == "unknown"
    owner = manager.owners["s1"]
    # The initial session/new future is already answered; prompt is the last pending future.
    prompt_future = owner.rpc.pending[max(owner.rpc.pending)]
    prompt_future.set_result({"result":{"stopReason":"end_turn"}})
    # completion callback is asynchronous; directly assert its durable eventual state.
    import time
    for _ in range(30):
        if manager.registry.completed: break
        time.sleep(.01)
    assert manager.registry.completed[0][1]["execution_status"] == "unknown"
    assert manager.registry.completed[0][1]["agent_ok"] is False


def test_local_fake_acp_disconnect_is_not_mislabeled_as_core_restart(monkeypatch, tmp_path):
    """Exercise the real stdio transport without invoking AGY or any network.

    The owned fake replies to initialize/session-new, receives the prompt, and
    closes stdout before replying to it.  That is a reader disconnect, not a
    recovery decision made by a later Core process.
    """
    script = tmp_path / "fake-acp.py"
    script.write_text(textwrap.dedent(f"""\
        #!{sys.executable}
        import json, sys
        for raw in sys.stdin:
            request = json.loads(raw)
            method = request.get('method')
            if method == 'initialize':
                print(json.dumps({{'jsonrpc': '2.0', 'id': request['id'], 'result': {{}}}}), flush=True)
            elif method in ('session/new', 'session/resume'):
                print(json.dumps({{'jsonrpc': '2.0', 'id': request['id'], 'result': {{'sessionId': 'script-s1'}}}}), flush=True)
            elif method == 'session/prompt':
                break
    """), encoding="utf-8")
    script.chmod(script.stat().st_mode | 0o111)
    from python_core.executor import agy_acp
    monkeypatch.setattr(agy_acp, "acp_argv", lambda executable: [sys.executable, str(script)])
    registry = Registry()
    manager = AgySessions(str(script), registry, tmp_path / "state", env={}, writer_probe=lambda pid: _identity(pid))
    accepted = manager.run({"prompt": "disconnect", "background": True}, {}, task_id="t", cwd=str(tmp_path))
    assert accepted["delivery"]["status"] == "accepted"
    import time
    for _ in range(100):
        if registry.completed:
            break
        time.sleep(.01)
    fields = registry.completed[0][1]
    assert fields["terminal_error"]["code"] == "agy_delivery_unknown"
    assert fields["terminal_error"]["source"] == "agy_acp"


def test_core_restart_dead_writer_finalizes_once_without_resend(tmp_path):
    first = _restarting_manager(tmp_path, Registry(), lambda pid: _identity(pid))
    accepted = first.run({"prompt": "first", "background": True, "message_id": "m"},
                         {"user_id": "u", "conversation_id": "c", "device_id": "d"}, task_id="t", cwd=str(tmp_path))
    assert accepted["delivery"]["status"] == "accepted"
    sends_before_recovery = FakeAcp.sequence
    first.ledger.close()

    recovered_registry = Registry()
    recovered = _restarting_manager(tmp_path, recovered_registry, lambda pid: None)
    receipt = recovered.ledger.get(next(iter([x["key"] for x in recovered.ledger.all("message:")])))
    assert receipt["status"] == "unknown"
    assert receipt["completed_result"]["terminal_error"]["code"] == "agy_controller_restarted"
    assert receipt["completed_result"]["execution_status"] == "unknown"
    assert receipt["completed_result"]["delivery"]["status"] == "unknown"
    assert len(recovered_registry.completed) == 1
    assert recovered_registry.completed[0][2] == 1
    assert recovered_registry.registered[0]["emit_started"] is False
    recovered.ledger.close()

    # A second restart sees the durable completion and neither writes ACP nor
    # emits a duplicate terminal task event.
    again_registry = Registry()
    again = _restarting_manager(tmp_path, again_registry, lambda pid: None)
    assert again_registry.completed == []
    assert FakeAcp.sequence == sends_before_recovery


def test_restart_reconciles_each_user_and_conversation_independently(tmp_path):
    first = _restarting_manager(tmp_path, Registry(), lambda pid: _identity(pid))
    first.run({"prompt": "one", "background": True, "message_id": "same-mid"},
              {"user_id": "u1", "conversation_id": "c1", "device_id": "d1"}, task_id="t1", cwd=str(tmp_path))
    first.run({"prompt": "two", "background": True, "message_id": "same-mid"},
              {"user_id": "u2", "conversation_id": "c2", "device_id": "d2"}, task_id="t2", cwd=str(tmp_path))
    first.ledger.close()
    registry = Registry()
    recovered = _restarting_manager(tmp_path, registry, lambda pid: None)
    assert {task_id for task_id, _, _ in registry.completed} == {"t1", "t2"}
    assert {entry["user_id"] for entry in registry.registered} == {"u1", "u2"}
    assert all(row.get("status") == "unknown" for row in recovered.ledger.all("message:"))


@pytest.mark.parametrize("probe", [
    lambda pid: _identity(pid),
    lambda pid: _identity(pid, "pid-reused"),
])
def test_core_restart_live_or_reused_pid_stays_unobservable_and_refuses_continue(tmp_path, probe):
    first = _restarting_manager(tmp_path, Registry(), lambda pid: _identity(pid))
    accepted = first.run({"prompt": "first", "background": True, "message_id": "m"}, {}, task_id="t", cwd=str(tmp_path))
    first.ledger.close()

    registry = Registry()
    recovered = _restarting_manager(tmp_path, registry, probe)
    message = recovered.ledger.all("message:")[0]
    assert message["status"] == "writer_unobservable"
    assert message["delivery"]["status"] == "unknown"
    assert registry.completed == []
    continued = recovered.run({"prompt": "continue", "resume_session_id": accepted["session_id"]}, {}, task_id="next", cwd=str(tmp_path))
    assert continued["error_code"] == "agy_writer_unobservable"
    assert continued["delivery"]["status"] == "not_delivered"


def test_recovery_retries_only_missing_terminal_outbox_commit(tmp_path):
    first = _restarting_manager(tmp_path, Registry(), lambda pid: _identity(pid))
    accepted = first.run({"prompt": "first", "background": True, "message_id": "m"}, {}, task_id="t", cwd=str(tmp_path))
    key = first.ledger.all("message:")[0]["key"]
    saved = first.ledger.get(key)
    saved.update(status="unknown", completion_persisted=False,
                 completed_result={"agent_type": "agy", "agy_control": True, "task_id": "t",
                                   "session_id": accepted["session_id"], "background": True,
                                   "delivery": {"status": "unknown"}, "execution_status": "unknown",
                                   "agent_ok": False, "terminal_error": {"code": "agy_controller_restarted"}})
    first.ledger.put(key, saved)
    first.ledger.close()

    registry = Registry()
    recovered = _restarting_manager(tmp_path, registry, lambda pid: None)
    assert len(registry.completed) == 1
    assert registry.completed[0][1]["terminal_error"]["code"] == "agy_controller_restarted"
    assert recovered.ledger.get(key)["completion_persisted"] is True


def test_message_id_is_not_replayed_and_conflicts_are_rejected(tmp_path):
    manager = _manager(tmp_path)
    first = manager.run({"prompt":"one", "message_id":"m", "background":True}, {}, task_id="t1", cwd=str(tmp_path))
    duplicate = manager.run({"prompt":"one", "message_id":"m", "background":True}, {}, task_id="t2", cwd=str(tmp_path))
    conflict = manager.run({"prompt":"two", "message_id":"m", "background":True}, {}, task_id="t3", cwd=str(tmp_path))
    assert first["delivery"]["status"] == "accepted"
    assert duplicate["deduplicated"] is True and duplicate["delivery"]["status"] == "accepted"
    assert conflict["error_code"] == "message_id_conflict"


def test_legacy_writer_is_explicitly_not_delivered(tmp_path):
    manager = _manager(tmp_path)
    result = manager.run({"prompt":"steer", "resume_session_id":"legacy", "_legacy_exec_busy":True}, {}, task_id="t", cwd=str(tmp_path))
    assert result["error_code"] == "legacy_exec_session_not_steerable"
    assert result["delivery"]["status"] == "not_delivered"


def test_latest_prompt_with_final_message_completes_normally(tmp_path):
    manager = _manager(tmp_path)
    result = manager.run({"prompt":"answer", "background":True}, {}, task_id="t", cwd=str(tmp_path))
    owner = manager.owners["s1"]
    owner.event("session/update", {"update":{"sessionUpdate":"agent_message_chunk", "content":{"type":"text", "text":"final answer"}}})
    owner.rpc.pending[max(owner.rpc.pending)].set_result({"result":{"stopReason":"end_turn"}})
    import time
    for _ in range(30):
        if manager.registry.completed: break
        time.sleep(.01)
    fields = manager.registry.completed[0][1]
    assert result["delivery"]["status"] == "accepted"
    assert fields["execution_status"] == "completed"
    assert fields["response"] == "final answer"
    assert fields["agent_ok"] is True
    assert fields["result_text"] == "final answer"
    assert manager.registry.completed[0][2] == 0


def test_settings_update_runs_for_start_but_never_continue(tmp_path):
    manager = _manager(tmp_path)
    first = manager.run({"prompt":"start", "background":True}, {}, task_id="first", cwd=str(tmp_path))
    assert manager.settings_updates == ["new-session"]
    manager.run({"prompt":"continue", "resume_session_id":first["session_id"], "background":True}, {}, task_id="next", cwd=str(tmp_path))
    assert manager.settings_updates == ["new-session"]


def test_settings_failure_prevents_new_acp_writer(tmp_path):
    manager = AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=FakeAcp,
                          settings_updater=lambda: (_ for _ in ()).throw(ValueError("invalid settings")))
    result = manager.run({"prompt":"start"}, {}, task_id="first", cwd=str(tmp_path))
    assert result["error_code"] == "agy_settings_update_failed"
    assert result["delivery"]["status"] == "not_delivered"
    assert not manager.owners


@pytest.mark.parametrize("payload", [
    {"_subagent_track": "sync"},
    {"background": True, "_subagent_track": "notify"},
    {"background": True, "_subagent_track": "none"},
])
def test_new_session_setting_is_independent_of_track(tmp_path, payload):
    updates = []
    manager = AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=ImmediateFakeAcp,
                          settings_updater=lambda: updates.append("new-session"))
    manager.run({"prompt": "start", **payload}, {}, task_id="first", cwd=str(tmp_path))
    assert updates == ["new-session"]


def test_fake_acp_stream_projects_thinking_tools_text_live_and_after_completion(tmp_path):
    import time
    manager = _manager(tmp_path)
    streamed = []
    metas = []
    result = manager.run(
        {"prompt": "inspect repo", "background": True, "_subagent_track": "notify"},
        {"user_id": "u1", "conversation_id": "c1", "device_id": "d1"},
        task_id="t-stream", cwd=str(tmp_path), stream=streamed.append, meta=metas.append,
    )
    assert result["delivery"]["status"] == "accepted"
    assert result["delivery"]["submission_mode"] == "idle"
    assert result["delivery"]["append_requested"] is False
    assert result["delivery"]["upstream_confirmation"] == "unknown"
    assert "s1" in manager.running_session_ids()

    owner = manager.owners["s1"]
    # 1) Thinking chunks stay in thinking block and never pollute answer stream / response.
    owner.event("session/update", {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Plan step 1. "}}})
    owner.event("session/update", {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Plan step 2."}}})
    assert streamed == []
    assert owner.messages == []

    # 2) Tool call with real input/output + tool call where provider omitted input/output.
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call", "toolCallId": "tc-1", "toolName": "read_file", "title": "Read file",
        "status": "in_progress", "rawInput": {"Path": "/repo/app.py"},
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call", "toolCallId": "tc-2", "title": "opaque_provider_tool", "status": "in_progress",
    }})
    # Live view while streaming must expose thinking + running tools.
    live_view = manager.read_session_view("s1", rounds_mode="current")
    assert live_view["running"] is True
    assert live_view["content_source"] == "agy.acp.live"
    assert [b["type"] for b in live_view["agent_blocks"]] == ["thinking", "tool", "tool"]
    assert live_view["agent_blocks"][0]["content"] == "Plan step 1. Plan step 2."
    assert live_view["agent_blocks"][1]["tool_name"] == "read_file"
    assert live_view["agent_blocks"][1]["status"] == "running"
    assert live_view["agent_blocks"][2]["arguments"] == ""  # never fabricated

    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call_update", "toolCallId": "tc-1", "status": "completed",
        "rawOutput": "print('hello')",
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call_update", "toolCallId": "tc-2", "status": "completed",
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Done: "},
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "all green."},
    }})
    assert streamed == ["Done: ", "all green."]
    assert any(len(m.get("agent_blocks") or []) == 4 for m in metas)

    owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if manager.registry.completed:
            break
        time.sleep(0.01)
    assert "s1" not in manager.running_session_ids()

    # Completed notification stays concise (final answer only, no thinking/tool JSON bloat).
    fields = manager.registry.completed[0][1]
    assert fields["execution_status"] == "completed"
    assert fields["result_text"] == "Done: all green."
    assert "Plan step 1" not in fields["result_text"]
    assert "agent_blocks" not in fields

    # Post-completion view remains accessible with full thinking/tools/text.
    after_view = manager.read_session_view("s1", rounds_mode="current")
    assert after_view["running"] is False
    assert after_view["content_source"] == "agy.acp.session"
    assert [b["type"] for b in after_view["agent_blocks"]] == ["thinking", "tool", "tool", "text"]
    assert after_view["agent_blocks"][1]["result"] == {"stdout": "print('hello')", "success": True}
    assert after_view["agent_blocks"][2]["arguments"] == ""
    assert after_view["agent_blocks"][2]["result"] is None
    assert after_view["agent_blocks"][3]["content"] == "Done: all green."


def test_acp_submission_mode_distinguishes_start_busy_append_and_idle_continue(tmp_path):
    import time
    manager = _manager(tmp_path)
    first = manager.run({"prompt": "first task", "background": True, "_subagent_track": "notify"}, {}, task_id="t1", cwd=str(tmp_path))
    assert first["delivery"]["submission_mode"] == "idle"
    assert first["delivery"]["append_requested"] is False

    owner = manager.owners["s1"]
    owner.event("session/update", {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "working on first"}}})
    # Busy append while t1 is still active.
    busy = manager.run({"prompt": "add constraint", "resume_session_id": "s1", "background": True, "_subagent_track": "none"}, {}, task_id="t2", cwd=str(tmp_path))
    assert busy["delivery"]["status"] == "accepted"
    assert busy["delivery"]["submission_mode"] == "busy"
    assert busy["delivery"]["append_requested"] is True
    assert busy["delivery"]["upstream_confirmation"] == "unknown"
    # Viewing current round right after busy append still keeps the active round's thinking block.
    mid_view = manager.read_session_view("s1", rounds_mode="current")
    assert mid_view["agent_blocks"][0]["content"] == "working on first"

    # Finish both pending futures, then submit an idle continue.
    for fut in list(owner.rpc.pending.values()):
        if not fut.done():
            fut.set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if not owner.is_running:
            break
        time.sleep(0.01)

    idle_cont = manager.run({"prompt": "second round", "resume_session_id": "s1", "background": True, "_subagent_track": "notify"}, {}, task_id="t3", cwd=str(tmp_path))
    assert idle_cont["delivery"]["submission_mode"] == "idle"
    assert idle_cont["delivery"]["append_requested"] is False
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "round 2 answer"}}})
    cur = manager.read_session_view("s1", rounds_mode="current")
    all_v = manager.read_session_view("s1", rounds_mode="all")
    assert cur["round_meta"]["total_rounds"] == 2
    assert cur["round_meta"]["has_more"] is True
    assert [b["type"] for b in cur["agent_blocks"]] == ["text"]
    assert [b["type"] for b in all_v["agent_blocks"]] == ["thinking", "text"]


def test_acp_disconnect_preserves_partial_snapshot_and_reports_empty_honestly(tmp_path):
    manager = _manager(tmp_path)
    manager.run({"prompt": "disconnect test", "background": True}, {}, task_id="t-disc", cwd=str(tmp_path))
    owner = manager.owners["s1"]
    owner.event("session/update", {"update": {"sessionUpdate": "tool_call", "toolCallId": "tc-live", "toolName": "run_command", "status": "in_progress"}})
    owner.event("connection/closed", {})
    # Never fabricate completed tool status on disconnect.
    view = manager.read_session_view("s1")
    assert view["running"] is False
    assert view["closed"] is True
    assert view["agent_blocks"][0]["status"] == "running"

    # Simulate restart (fresh ledger reader, no live owners) reading durable snapshot.
    manager.ledger.close()
    restarted = AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=FakeAcp, settings_updater=lambda: None)
    snap = restarted.read_session_view("s1")
    assert snap["content_source"] == "agy.acp.snapshot"
    assert snap["closed"] is True
    assert snap["agent_blocks"][0]["tool_name"] == "run_command"

    # Empty disconnect reports honest empty_reason.
    m2 = _manager(tmp_path / "empty")
    m2.run({"prompt": "empty disconnect", "background": True}, {}, task_id="t-empty", cwd=str(tmp_path))
    m2.owners["s1"].event("connection/closed", {})
    empty_view = m2.read_session_view("s1")
    assert empty_view["agent_blocks"] == []
    assert empty_view["empty_reason"] == "acp_disconnected_empty"


def test_runtime_get_agy_agent_session_supports_live_transcript_snapshot_and_missing(monkeypatch, tmp_path):
    import json
    from python_core.shared.storage import AppConfigStore, SessionStore
    from python_core.shared.service.runtime_service import RuntimeService

    cfg = tmp_path / "agy-cfg"
    monkeypatch.setenv("AGY_CONFIG_DIR", str(cfg))
    monkeypatch.setenv("FLOPS_AGY_ACP_STATE_DIR", str(tmp_path / "acp-state"))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / "titles"))
    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))

    # 1) Missing session returns honest not-found error.
    missing = service.get_agy_agent_session({"session_id": "nonexistent-sid", "mode": "full"})
    assert missing["ok"] is False
    assert missing["error_code"] == "agy_session_not_found"

    # 2) Historical native transcript.jsonl (survives restart, skips SYSTEM_MESSAGE, pairs tool outputs).
    sid = "50faaee9-257e-4648-af42-7bb29e0f328c"
    tpath = cfg / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    tpath.parent.mkdir(parents=True)
    tpath.write_text("\n".join([
        json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "Round 1 prompt"}),
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-carbon-medium", "thinking": "R1 thought", "content": "R1 answer"}),
        json.dumps({"step_index": 2, "type": "SYSTEM_MESSAGE", "content": "INTERNAL_SYSTEM_MUST_NOT_APPEAR"}),
        json.dumps({"step_index": 3, "type": "USER_INPUT", "content": "Round 2 prompt"}),
        json.dumps({
            "step_index": 4, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high",
            "thinking": "R2 thought",
            "tool_calls": [{"name": "read_file", "args": {"Path": '"/repo/a.py"'}}],
        }),
        json.dumps({"step_index": 5, "type": "GENERIC", "source": "MODEL", "status": "DONE", "content": "file body"}),
        json.dumps({"step_index": 6, "type": "PLANNER_RESPONSE", "model": "gemini-4-neon-high", "content": "R2 final answer"}),
    ]) + "\n", encoding="utf-8")

    full_cur = service.get_agy_agent_session({"session_id": sid, "mode": "full", "rounds_mode": "current"})
    assert full_cur["ok"] is True
    assert full_cur["agent_type"] == "agy"
    assert full_cur["content_source"] == "agy.transcript"
    assert full_cur["model"] == "gemini-4-neon-high"
    assert full_cur["prompt_preview"] == "Round 2 prompt"
    assert full_cur["round_meta"]["total_rounds"] == 2
    assert full_cur["round_meta"]["has_more"] is True
    assert [b["type"] for b in full_cur["blocks"]] == ["thinking", "tool", "text"]
    assert json.loads(full_cur["blocks"][1]["arguments"]) == {"Path": "/repo/a.py"}
    assert full_cur["blocks"][1]["result"] == {"stdout": "file body", "success": True}
    assert "INTERNAL_SYSTEM_MUST_NOT_APPEAR" not in json.dumps(full_cur, ensure_ascii=False)

    outline_all = service.get_agy_agent_session({"session_id": sid, "mode": "outline", "rounds_mode": "all"})
    assert outline_all["ok"] is True
    assert outline_all["mode"] == "outline"
    assert outline_all["total_blocks"] == 5

    # 3) Live ACP owner overrides while streaming and reflects running=True.
    mgr = _manager(tmp_path / "live-acp")
    service._agy_sessions = mgr
    mgr.run({"prompt": "live prompt", "background": True}, {}, task_id="t-live", cwd=str(tmp_path))
    mgr.owners["s1"].event("session/update", {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "live thinking"}}})
    live_res = service.get_agy_agent_session({"session_id": "s1", "mode": "full", "rounds_mode": "current"})
    assert live_res["ok"] is True
    assert live_res["running"] is True
    assert live_res["content_source"] == "agy.acp.live"
    assert live_res["blocks"][0]["type"] == "thinking"
    assert live_res["blocks"][0]["content"] == "live thinking"

    # 4) mode="metadata" remains lightweight and unchanged.
    meta = service.get_agy_agent_session({"session_id": sid, "mode": "metadata"})
    assert meta["ok"] is True
    assert meta["model"] == "gemini-4-neon-high"
    assert "blocks" not in meta


def test_consecutive_append_marks_old_request_superseded_and_completes_latest(tmp_path):
    import time
    manager = _manager(tmp_path)
    first = manager.run({"prompt": "first", "background": True, "_subagent_track": "notify"}, {}, task_id="t1", cwd=str(tmp_path))
    assert first["delivery"]["submission_mode"] == "idle"
    assert first["turn_sequence"] == 1
    owner = manager.owners["s1"]
    fut1 = owner.rpc.pending[max(owner.rpc.pending)]

    second = manager.run({"prompt": "second", "resume_session_id": "s1", "background": True, "_subagent_track": "notify"}, {}, task_id="t2", cwd=str(tmp_path))
    assert second["delivery"]["submission_mode"] == "busy"
    assert second["delivery"]["append_requested"] is True
    assert second["turn_sequence"] == 2
    fut2 = owner.rpc.pending[max(owner.rpc.pending)]

    third = manager.run({"prompt": "third", "resume_session_id": "s1", "background": True, "_subagent_track": "notify"}, {}, task_id="t3", cwd=str(tmp_path))
    assert third["delivery"]["submission_mode"] == "busy"
    assert third["turn_sequence"] == 3
    fut3 = owner.rpc.pending[max(owner.rpc.pending)]

    # ACP resolves older prompts while t3 is still running (including via cancelled JSON-RPC error).
    fut1.set_result({"result": {"stopReason": "cancelled"}})
    fut2.set_result({"error": {"code": -32800, "message": "Request cancelled"}})
    for _ in range(50):
        if len(manager.registry.completed) >= 2:
            break
        time.sleep(0.01)
    by_id = {tid: (fields, rc) for tid, fields, rc in manager.registry.completed}
    for old_tid, old_seq in (("t1", 1), ("t2", 2)):
        fields, rc = by_id[old_tid]
        assert rc == 0
        assert fields["execution_status"] == "superseded"
        assert fields["superseded"] is True
        assert fields["superseded_by_task_id"] == "t3"
        assert fields["superseded_by_sequence"] == 3
        assert fields["turn_sequence"] == old_seq
        assert fields["agy_control"] is True
        assert fields["agent_ok"] is True
        assert "terminal_error" not in fields
    # Latest task t3 is still running on the live session.
    assert owner.is_running is True
    assert "s1" in manager.running_session_ids()

    # Now t3 produces its real final answer and finishes cleanly.
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "final reply after appends"}}})
    fut3.set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if len(manager.registry.completed) >= 3:
            break
        time.sleep(0.01)
    by_id = {tid: (fields, rc) for tid, fields, rc in manager.registry.completed}
    t3_fields, t3_rc = by_id["t3"]
    assert t3_rc == 0
    assert t3_fields["execution_status"] == "completed"
    assert t3_fields["agent_ok"] is True
    assert t3_fields["result_text"] == "final reply after appends"
    assert "terminal_error" not in t3_fields
    assert owner.is_running is False
    assert "s1" not in manager.running_session_ids()


def test_background_tool_residual_does_not_drop_reply_or_misclassify_next_round_busy(tmp_path):
    import time
    manager = _manager(tmp_path)
    first = manager.run({"prompt": "run build and push", "background": True, "_subagent_track": "notify"}, {}, task_id="t1", cwd=str(tmp_path))
    assert first["delivery"]["submission_mode"] == "idle"
    owner = manager.owners["s1"]
    fut1 = owner.rpc.pending[max(owner.rpc.pending)]

    # Background command + timer stay in_progress when session/prompt returns end_turn.
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call", "toolCallId": "bg-cmd-1", "toolName": "run_command", "status": "in_progress",
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call", "toolCallId": "bg-timer-1", "toolName": "schedule", "status": "in_progress",
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "已提交，后台命令执行中，完成后回报。"},
    }})
    fut1.set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if manager.registry.completed:
            break
        time.sleep(0.01)
    fields1, rc1 = manager.registry.completed[0][1], manager.registry.completed[0][2]
    assert rc1 == 0
    assert fields1["execution_status"] == "completed"
    assert fields1["agent_ok"] is True
    assert fields1["result_text"] == "已提交，后台命令执行中，完成后回报。"
    assert fields1["background_tools_pending"] is True
    assert "terminal_error" not in fields1
    assert owner.is_running is False
    assert owner.active_tools == set()
    assert "s1" not in manager.running_session_ids()
    assert manager.read_session_view("s1")["running"] is False

    # Late post-turn tool updates while idle must not repopulate active_tools or flip next round to busy.
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call", "toolCallId": "late-bg-2", "toolName": "run_command", "status": "in_progress",
    }})
    owner.event("session/update", {"update": {
        "sessionUpdate": "tool_call_update", "toolCallId": "bg-cmd-1", "status": "completed",
    }})
    assert owner.active_tools == set()

    second = manager.run({"prompt": "follow up round 2", "resume_session_id": "s1", "background": True, "_subagent_track": "notify"}, {}, task_id="t2", cwd=str(tmp_path))
    assert second["delivery"]["submission_mode"] == "idle"
    assert second["delivery"]["append_requested"] is False
    fut2 = owner.rpc.pending[max(owner.rpc.pending)]
    owner.event("session/update", {"update": {
        "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "第二轮正常完成"},
    }})
    fut2.set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if len(manager.registry.completed) >= 2:
            break
        time.sleep(0.01)
    fields2, rc2 = manager.registry.completed[1][1], manager.registry.completed[1][2]
    assert rc2 == 0
    assert fields2["execution_status"] == "completed"
    assert fields2["result_text"] == "第二轮正常完成"
    assert "background_tools_pending" not in fields2
    cur = manager.read_session_view("s1", rounds_mode="current")
    assert cur["round_meta"]["total_rounds"] == 2
    assert cur["round_meta"]["has_more"] is True


def test_session_resume_replayed_running_tool_does_not_mark_first_turn_busy(tmp_path):
    import time

    class ReplayingFakeAcp(FakeAcp):
        def call(self, method, params, *, timeout=20):
            if method == "session/resume":
                # Replay an unfinished tool_call from a previous process before resume returns.
                self.on_event("session/update", {"update": {
                    "sessionUpdate": "tool_call", "toolCallId": "old-replayed-tool",
                    "toolName": "run_command", "status": "in_progress",
                }})
                return {"sessionId": params["sessionId"]}, 2
            return super().call(method, params, timeout=timeout)

    manager = AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=ReplayingFakeAcp, settings_updater=lambda: None)
    resumed = manager.run({"prompt": "resume cleanly", "resume_session_id": "s-resumed", "background": True}, {}, task_id="t-res", cwd=str(tmp_path))
    assert resumed["delivery"]["submission_mode"] == "idle"
    assert resumed["delivery"]["append_requested"] is False
    owner = manager.owners["s-resumed"]
    assert owner.active_tools == set()
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "resumed ok"}}})
    owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
    for _ in range(50):
        if manager.registry.completed:
            break
        time.sleep(0.01)
    assert manager.registry.completed[0][1]["execution_status"] == "completed"
    assert manager.registry.completed[0][1]["result_text"] == "resumed ok"


def test_acp_disconnect_after_partial_text_still_reports_unknown(tmp_path):
    import time
    manager = _manager(tmp_path)
    manager.run({"prompt": "partial then crash", "background": True}, {}, task_id="t-crash", cwd=str(tmp_path))
    owner = manager.owners["s1"]
    fut = owner.rpc.pending[max(owner.rpc.pending)]
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "partial before crash"}}})
    owner.event("connection/closed", {})
    from python_core.executor.codex_app_server import ProtocolError
    fut.set_exception(ProtocolError("agy_connection_closed", "closed", sent=True, rpc_id=3))
    for _ in range(50):
        if manager.registry.completed:
            break
        time.sleep(0.01)
    fields, rc = manager.registry.completed[0][1], manager.registry.completed[0][2]
    assert rc == 1
    assert fields["execution_status"] == "unknown"
    assert fields["agent_ok"] is False
    assert fields["terminal_error"]["code"] == "agy_delivery_unknown"


def test_latest_prompt_cancelled_stop_reason_does_not_report_false_success(tmp_path):
    import time
    manager = _manager(tmp_path)
    manager.run({"prompt": "first", "background": True}, {}, task_id="t1", cwd=str(tmp_path))
    owner = manager.owners["s1"]
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "partial text before cancel"}}})
    owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "cancelled"}})
    for _ in range(50):
        if manager.registry.completed:
            break
        time.sleep(0.01)
    fields, rc = manager.registry.completed[0][1], manager.registry.completed[0][2]
    assert rc == 1
    assert fields["execution_status"] == "unknown"
    assert fields["agent_ok"] is False
    assert fields["result_text"] == ""
    assert fields["result_state"] == "receipt_unknown"
    assert fields["terminal_error"]["code"] == "agy_delivery_unknown"


def test_acp_disconnect_during_consecutive_appends_never_marks_old_task_superseded(monkeypatch, tmp_path):
    """Real stdio ACP disconnect while two prompts are in-flight must mark both unknown, never superseded."""
    import time
    script = tmp_path / "fake-acp-append-crash.py"
    script.write_text(textwrap.dedent(f"""\
        #!{sys.executable}
        import json, sys
        prompts = 0
        for raw in sys.stdin:
            request = json.loads(raw)
            method = request.get('method')
            if method == 'initialize':
                print(json.dumps({{'jsonrpc': '2.0', 'id': request['id'], 'result': {{}}}}), flush=True)
            elif method in ('session/new', 'session/resume'):
                print(json.dumps({{'jsonrpc': '2.0', 'id': request['id'], 'result': {{'sessionId': 'crash-s1'}}}}), flush=True)
            elif method == 'session/prompt':
                prompts += 1
                if prompts >= 2:
                    break
    """), encoding="utf-8")
    script.chmod(script.stat().st_mode | 0o111)
    from python_core.executor import agy_acp
    monkeypatch.setattr(agy_acp, "acp_argv", lambda executable: [sys.executable, str(script)])
    registry = Registry()
    manager = AgySessions(str(script), registry, tmp_path / "state", env={}, settings_updater=lambda: None,
                          writer_probe=lambda pid: _identity(pid))
    r1 = manager.run({"prompt": "first", "background": True}, {}, task_id="t1", cwd=str(tmp_path))
    r2 = manager.run({"prompt": "second", "resume_session_id": r1["session_id"], "background": True}, {}, task_id="t2", cwd=str(tmp_path))
    assert r1["turn_sequence"] == 1 and r2["turn_sequence"] == 2
    for _ in range(100):
        if len(registry.completed) >= 2:
            break
        time.sleep(0.01)
    by_id = {tid: (fields, rc) for tid, fields, rc in registry.completed}
    assert set(by_id) == {"t1", "t2"}
    for tid, seq in (("t1", 1), ("t2", 2)):
        fields, rc = by_id[tid]
        assert rc == 1
        assert fields["execution_status"] == "unknown"
        assert fields.get("superseded") is not True
        assert fields["agent_ok"] is False
        assert fields["turn_sequence"] == seq
        assert fields["terminal_error"]["code"] == "agy_delivery_unknown"


def test_closed_owner_evicted_on_continue_and_preserves_monotonic_turn_sequence(tmp_path):
    import time
    from python_core.executor.codex_app_server import ProtocolError

    alive = {"dead": False}
    probe = lambda pid: None if alive["dead"] else _identity(pid)
    registry = Registry()
    manager = AgySessions("agy", registry, Path(tmp_path), env={}, factory=FakeAcp,
                          settings_updater=lambda: None, writer_probe=probe)
    r1 = manager.run({"prompt": "round 1", "background": True}, {}, task_id="t1", cwd=str(tmp_path))
    r2 = manager.run({"prompt": "round 2", "resume_session_id": "s1", "background": True}, {}, task_id="t2", cwd=str(tmp_path))
    assert r1["turn_sequence"] == 1 and r2["turn_sequence"] == 2
    old_owner = manager.owners["s1"]
    old_owner.event("connection/closed", {})
    for fut in old_owner.rpc.pending.values():
        if not fut.done():
            fut.set_exception(ProtocolError("agy_connection_closed", "closed", sent=True, rpc_id=3))
    for _ in range(50):
        if len(registry.completed) >= 2:
            break
        time.sleep(0.01)

    # While old writer PID is still alive, continue must refuse without leaking a running task.
    reg_before = len(registry.registered)
    refused = manager.run({"prompt": "round 3 while alive", "resume_session_id": "s1", "background": True},
                          {}, task_id="t3-refused", cwd=str(tmp_path))
    assert refused["ok"] is False
    assert refused["error_code"] == "agy_writer_unobservable"
    assert len(registry.registered) == reg_before

    # Once old writer is confirmed dead, continue spawns a fresh owner with monotonic sequence 3.
    alive["dead"] = True
    r3 = manager.run({"prompt": "round 3", "resume_session_id": "s1", "background": True},
                     {}, task_id="t3", cwd=str(tmp_path))
    assert r3["ok"] is True
    assert r3["turn_sequence"] == 3
    assert r3["delivery"]["submission_mode"] == "idle"
    assert manager.owners["s1"] is not old_owner


def test_failed_rpc_send_does_not_leak_managed_task_or_bump_sequence(tmp_path):
    from python_core.executor.codex_app_server import ProtocolError

    class FailingSecondSendAcp(FakeAcp):
        def __init__(self, executable, cwd, on_event, *, env):
            super().__init__(executable, cwd, on_event, env=env)
            self.sends = 0
        def send(self, method, params):
            self.sends += 1
            if self.sends == 2:
                raise ProtocolError("agy_delivery_unknown", "broken pipe", sent=True, rpc_id=99)
            return super().send(method, params)

    registry = Registry()
    manager = AgySessions("agy", registry, Path(tmp_path), env={}, factory=FailingSecondSendAcp, settings_updater=lambda: None)
    r1 = manager.run({"prompt": "first", "background": True}, {}, task_id="t1", cwd=str(tmp_path))
    assert r1["ok"] is True and r1["turn_sequence"] == 1
    assert len(registry.registered) == 1

    r2 = manager.run({"prompt": "second fails send", "resume_session_id": "s1", "background": True, "message_id": "m2"},
                     {}, task_id="t2", cwd=str(tmp_path))
    assert r2["ok"] is False
    assert r2["delivery"]["status"] == "unknown"
    # Must NOT have registered a zombie background task or bumped sequence (so t1 is not falsely superseded).
    assert len(registry.registered) == 1
    assert manager.owners["s1"].sequence == 1
    assert manager.owners["s1"].latest_task_id == "t1"


def test_core_restart_recovery_preserves_turn_sequence_and_monotonic_next_round(tmp_path):
    first = _restarting_manager(tmp_path, Registry(), lambda pid: _identity(pid))
    r1 = first.run({"prompt": "one", "background": True, "message_id": "m1"},
                   {"user_id": "u", "conversation_id": "c", "device_id": "d"}, task_id="t1", cwd=str(tmp_path))
    r2 = first.run({"prompt": "two", "resume_session_id": r1["session_id"], "background": True, "message_id": "m2"},
                   {"user_id": "u", "conversation_id": "c", "device_id": "d"}, task_id="t2", cwd=str(tmp_path))
    assert r1["turn_sequence"] == 1 and r2["turn_sequence"] == 2
    first.ledger.close()

    recovered_registry = Registry()
    recovered = _restarting_manager(tmp_path, recovered_registry, lambda pid: None)
    by_id = {tid: (fields, rc) for tid, fields, rc in recovered_registry.completed}
    assert by_id["t1"][0]["turn_sequence"] == 1
    assert by_id["t2"][0]["turn_sequence"] == 2
    assert by_id["t1"][0]["result_state"] == "receipt_unknown"
    assert by_id["t2"][0]["result_state"] == "receipt_unknown"

    r3 = recovered.run({"prompt": "three after restart", "resume_session_id": r1["session_id"], "background": True, "message_id": "m3"},
                       {"user_id": "u", "conversation_id": "c", "device_id": "d"}, task_id="t3", cwd=str(tmp_path))
    assert r3["ok"] is True
    assert r3["turn_sequence"] == 3
    recovered.ledger.close()


def test_startup_cancel_during_acp_session_creation_never_sends_prompt(tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from python_core.executor.running_agent_sessions import RunningAgentSessions

    manager = _manager(tmp_path)
    tracker = RunningAgentSessions()
    scope = ("https://example.invalid", "fixture-owner")
    entered, release = Event(), Event()
    owners = []

    class BlockedAcp(FakeAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            owners.append(self)
            self.closed = False

        def call(self, method, params, **kwargs):
            assert method == "session/new"
            entered.set()
            assert release.wait(5)
            return super().call(method, params, **kwargs)

        def close_idle(self):
            self.closed = True

    manager.factory = BlockedAcp
    with ThreadPoolExecutor() as pool:
        result = pool.submit(tracker.run, manager.registry, scope, "agy", "fixture-start", False,
                             lambda: manager.run({"prompt": "fixture"}, {}, task_id="fixture-start", cwd=str(tmp_path)),
                             lambda: {"cancelled": True})
        try:
            assert entered.wait(5)
            [row] = tracker.snapshot(manager.registry, scope, "agy")
            tracker.interrupt(manager.registry, scope, "agy", row["id"], lambda: True)
        finally:
            release.set()
        assert result.result(5) == {"cancelled": True}
    [rpc] = owners
    assert rpc.closed and rpc.pending == {} and manager.owners == {}
