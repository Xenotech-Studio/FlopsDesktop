from concurrent.futures import Future
from pathlib import Path

from python_core.executor.agy_sessions import AgySessions


class Registry:
    def __init__(self): self.registered = []; self.completed = []
    def register_managed(self, **kwargs): self.registered.append(kwargs); return kwargs
    def complete_managed(self, task_id, fields, exit_code): self.completed.append((task_id, fields, exit_code)); return True
    def update_task_fields(self, task_id, fields, *, reemit_started=False): return True


class FakeAcp:
    sequence = 0
    def __init__(self, executable, cwd, on_event, *, env, on_request=None):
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


def _manager(tmp_path):
    return AgySessions("agy", Registry(), Path(tmp_path), env={}, factory=FakeAcp)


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


def test_permission_is_single_use_and_scope_bound(tmp_path):
    manager = _manager(tmp_path)
    started = manager.run({"prompt":"tool", "background":True}, {"user_id":"u", "conversation_id":"c"}, task_id="t", cwd=str(tmp_path))
    owner = manager.owners["s1"]
    import threading, time
    reply = []
    params = {"options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"deny","kind":"reject_once"}],
              "toolCall":{"title":"write isolated file"}}
    thread = threading.Thread(target=lambda: reply.append(owner.request("session/request_permission", params)))
    thread.start()
    for _ in range(50):
        with manager.permission_lock:
            ids = list(manager.permissions)
        if ids: break
        time.sleep(.01)
    assert ids
    pid = ids[0]
    assert manager.decide_permission(permission_id=pid, decision="approve", session_id="s1", user_id="other", conversation_id="c")["ok"] is False
    assert manager.decide_permission(permission_id=pid, decision="approve", session_id="s1", user_id="u", conversation_id="c")["ok"] is True
    thread.join(1)
    assert reply == [{"outcome":{"outcome":"selected", "optionId":"allow"}}]
    assert manager.decide_permission(permission_id=pid, decision="approve", session_id="s1", user_id="u", conversation_id="c")["ok"] is False
