from concurrent.futures import Future
from pathlib import Path

import pytest

from python_core.executor.agy_sessions import AgySessions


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
