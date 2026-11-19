"""task_started / task_finished 可靠投递（outbox 复合键 + ack）单测。

覆盖根因修复：生命周期事件（{task_id}|started / {task_id}|finished）落 outbox，
- 与同一次工具调用的 result（key=task_id）不撞主键、可共存；
- 只有收到 server 的 task_event_ack → ack() 才删除；
- 未 ack 的生命周期条目在反复 iter_pending（=每次重连重放）里持续出现，直到被 ack
  （remote.py 重放循环对生命周期键刻意跳过 mark_sent，保证 replay-until-ack）。

result_outbox 只依赖 stdlib+sqlite → importlib 按文件加载，不牵扯整个 python_core。
"""
import importlib.util
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_MOD = _HERE.parent / "executor" / "result_outbox.py"


def _load_outbox_cls():
    spec = importlib.util.spec_from_file_location("result_outbox_under_test", _MOD)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.ResultOutbox


def _new_outbox():
    ResultOutbox = _load_outbox_cls()
    tmp = tempfile.NamedTemporaryFile(suffix=".db", delete=False)
    tmp.close()
    return ResultOutbox(db_path=Path(tmp.name))


def _pending_keys(ob):
    return {tid for tid, _ in ob.iter_pending()}


def test_composite_keys_coexist_with_result():
    """同一 task 的 result / task_started / task_finished 三条复合键并存、互不覆盖。"""
    ob = _new_outbox()
    tid = "abc123"
    ob.put(tid, {"type": "result", "task_id": tid})
    ob.put(f"{tid}|started", {"type": "task_started", "task_id": tid})
    ob.put(f"{tid}|finished", {"type": "task_finished", "task_id": tid})
    assert _pending_keys(ob) == {tid, f"{tid}|started", f"{tid}|finished"}


def test_ack_deletes_only_that_event():
    """ack 只删对应复合键，其它事件仍待投递。"""
    ob = _new_outbox()
    tid = "abc123"
    ob.put(f"{tid}|started", {"type": "task_started"})
    ob.put(f"{tid}|finished", {"type": "task_finished"})
    ob.ack(f"{tid}|finished")
    assert _pending_keys(ob) == {f"{tid}|started"}
    ob.ack(f"{tid}|started")
    assert _pending_keys(ob) == set()


def test_lifecycle_replays_until_acked():
    """核心：生命周期条目在多次 iter_pending（模拟多次重连重放）里持续出现，只有 ack 才终止。
    这正是根治「fire-and-forget 一抖就永久丢」的语义——发不出/没 ack 就一直重放。"""
    ob = _new_outbox()
    key = "task9|finished"
    ob.put(key, {"type": "task_finished", "task_id": "task9"})
    # 反复 3 次 iter_pending（不 mark_sent，对齐 remote.py 对生命周期键跳过 mark_sent 的行为）
    for _ in range(3):
        assert key in _pending_keys(ob)
    # 收到 server ack → 删除 → 不再重放
    ob.ack(key)
    assert key not in _pending_keys(ob)


def test_mark_sent_keeps_pending_only_ack_deletes():
    """锁定 outbox 真实语义（本次改动依赖它）：mark_sent 只自增 attempts、**不删也不改 status**，
    条目仍在 pending（→ 每次重连都会重放）；只有 ack 才删除。这保证 result 与生命周期事件都是
    「replay-until-ack」，reload 窗口丢帧也能恢复。"""
    ob = _new_outbox()
    tid = "r1"
    ob.put(tid, {"type": "result", "task_id": tid})
    assert tid in _pending_keys(ob)
    ob.mark_sent(tid)  # 发送成功后自增 attempts
    assert tid in _pending_keys(ob)  # 仍在 pending——没 ack 就继续重放
    ob.mark_sent(tid)  # 再发一次（第二次重连）
    assert tid in _pending_keys(ob)
    assert ob.ack(tid) is True  # 收到 ack 才删
    assert tid not in _pending_keys(ob)


if __name__ == "__main__":
    test_composite_keys_coexist_with_result()
    test_ack_deletes_only_that_event()
    test_lifecycle_replays_until_acked()
    test_mark_sent_keeps_pending_only_ack_deletes()
    print("all outbox reliability tests passed")


def test_queued_ack_cannot_delete_accepted_event_even_after_completion():
    from python_core.executor.result_outbox import acknowledge_task_event, task_event_key

    ob = _new_outbox()
    task = "claude-append"
    queued = {"task_id": task, "event": "started"}
    accepted = {**queued, "event_id": "accepted"}
    finished = {"task_id": task, "event": "finished"}
    for payload in (queued, accepted, finished):
        ob.put(task_event_key(task, payload["event"], payload.get("event_id", "")), payload)
    acknowledge_task_event(ob, finished)
    acknowledge_task_event(ob, queued)
    acknowledge_task_event(ob, queued)
    assert list(ob.iter_pending()) == [(task_event_key(task, "started", "accepted"), accepted)]
    acknowledge_task_event(ob, accepted)
    assert not list(ob.iter_pending())


def test_real_registry_persists_versioned_started_without_sender(monkeypatch, tmp_path):
    from python_core.executor import result_outbox
    from python_core.executor.bg_task_registry import BgTaskRegistry

    ob = result_outbox.ResultOutbox(db_path=tmp_path / "outbox.sqlite")
    monkeypatch.setattr(result_outbox, "get_outbox", lambda: ob)
    registry = BgTaskRegistry()
    try:
        initial = {"claude_control": True, "delivery": {"status": "queued"}}
        registry.register_managed(task_id="append", pid=0, cancel=lambda: None, extra=initial)
        registry.update_task_fields("append", {"delivery": {"status": "accepted"}}, reemit_started=True)
        queued, accepted = sorted(ob.iter_pending())
        assert queued[0] == "append|started"
        assert accepted[0] == "append|started|accepted"
        assert accepted[1]["event_id"] == "accepted"
        result_outbox.acknowledge_task_event(ob, {"task_id": "append", "event": "started"})
        assert list(ob.iter_pending()) == [accepted]
    finally:
        registry.shutdown()
