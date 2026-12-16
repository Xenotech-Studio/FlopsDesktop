"""Tests for AGY ACP dynamic idle reclamation, single-writer safety, and process reaping."""
from __future__ import annotations

from concurrent.futures import Future, ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import textwrap
import threading
import time

import pytest

from python_core.executor import agy_acp
from python_core.executor.agy_sessions import (
    AgySessions,
    DEFAULT_IDLE_HIGH_WATERMARK,
    DEFAULT_IDLE_SECONDS_HIGH,
    DEFAULT_IDLE_SECONDS_LOW,
    _Owner,
)


@pytest.fixture(autouse=True)
def isolated_agy_home(monkeypatch, tmp_path):
    home = tmp_path / "isolated-home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("USERPROFILE", str(home))
    monkeypatch.setenv("HOMEDRIVE", "")
    monkeypatch.setenv("HOMEPATH", str(home))
    monkeypatch.setenv("AGY_CONFIG_DIR", str(home / "agy"))


class FakeClock:
    def __init__(self, start: float = 1000.0):
        self.now = float(start)

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> float:
        self.now += float(seconds)
        return self.now


class FakeRegistry:
    def __init__(self, *, persist_ok: bool = True):
        self.persist_ok = persist_ok
        self.registered = []
        self.completed = []

    def register_managed(self, **kwargs):
        self.registered.append(kwargs)
        return kwargs

    def complete_managed(self, task_id, fields, exit_code):
        if not self.persist_ok:
            return False
        self.completed.append((task_id, fields, exit_code))
        return True

    def update_task_fields(self, task_id, fields, *, reemit_started=False):
        return True


class ControllableAcp:
    """In-memory ACP transport with explicit process exit, timeout, and race hooks."""

    _next_pid = 20000
    _next_sid = 0
    _next_rid = 0

    def __init__(
        self,
        executable,
        cwd,
        on_event,
        *,
        env,
        close_exits: bool = True,
        close_entered: threading.Event | None = None,
        allow_close_exit: threading.Event | None = None,
        on_spawn=None,
        on_exit=None,
    ):
        ControllableAcp._next_pid += 1
        self.pid = ControllableAcp._next_pid
        self.cwd = cwd
        self.on_event = on_event
        self.pending: dict[int, Future] = {}
        self.closed = False
        self.returncode: int | None = None
        self.close_calls = 0
        self._close_exits = close_exits
        self._close_entered = close_entered
        self._allow_close_exit = allow_close_exit
        self._on_exit = on_exit
        self.session_id = ""
        self.methods: list[str] = []
        if on_spawn is not None:
            on_spawn(self)

    def poll(self) -> int | None:
        return self.returncode

    def call(self, method, params, *, timeout=20):
        self.methods.append(method)
        if method == "session/new":
            ControllableAcp._next_sid += 1
            self.session_id = f"s-{ControllableAcp._next_sid}"
            return {"sessionId": self.session_id, "models": {"currentModelId": "test-model"}}, 1
        if method == "session/resume":
            self.session_id = str(params["sessionId"])
            return {"sessionId": self.session_id, "models": {"currentModelId": "test-model"}}, 1
        raise AssertionError(f"unexpected call {method}")

    def send(self, method, params):
        self.methods.append(method)
        ControllableAcp._next_rid += 1
        rid = ControllableAcp._next_rid
        fut: Future = Future()
        self.pending[rid] = fut
        return rid, fut

    def finish_exit(self, code: int = 0) -> None:
        if self.returncode is not None:
            return
        self.closed = True
        self.returncode = code
        self.on_event("connection/closed", {})
        if self._on_exit is not None:
            self._on_exit(self)

    def close_idle(self, *, timeout: float = 5.0) -> bool:
        self.close_calls += 1
        if self._close_entered is not None:
            self._close_entered.set()
        if self._allow_close_exit is not None:
            if not self._allow_close_exit.wait(timeout=timeout):
                return False
        if not self._close_exits:
            return False
        self.finish_exit(0)
        return True


def _identity(pid: int, stamp: str = "live") -> dict:
    return {"pid": pid, "started": stamp, "command_sha256": f"cmd-{pid}"}


def _wait_settled(owner: _Owner, task_id: str, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with owner.lock:
            sub = owner.subs.get(task_id)
            if sub is not None and sub.get("completed_result") and task_id not in owner.active_subs:
                return
        time.sleep(0.005)
    raise AssertionError(f"task {task_id} did not settle within {timeout}s")


def _start_and_complete(manager: AgySessions, tmp_path: Path, idx: int, *, text: str = "done") -> str:
    res = manager.run(
        {"prompt": f"job {idx}", "background": True, "message_id": f"m-{idx}"},
        {"user_id": "u1", "conversation_id": f"c-{idx}", "device_id": "d1"},
        task_id=f"t-{idx}",
        cwd=str(tmp_path),
    )
    assert res["ok"] is True
    sid = res["session_id"]
    owner = manager.owners[sid]
    owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})
    fut = owner.rpc.pending[max(owner.rpc.pending)]
    fut.set_result({"result": {"stopReason": "end_turn"}})
    _wait_settled(owner, f"t-{idx}")
    return sid


def _start_busy(manager: AgySessions, tmp_path: Path, idx: int) -> tuple[str, Future]:
    res = manager.run(
        {"prompt": f"busy {idx}", "background": True, "message_id": f"m-busy-{idx}"},
        {"user_id": "u1", "conversation_id": f"c-busy-{idx}", "device_id": "d1"},
        task_id=f"t-busy-{idx}",
        cwd=str(tmp_path),
    )
    assert res["ok"] is True
    sid = res["session_id"]
    owner = manager.owners[sid]
    return sid, owner.rpc.pending[max(owner.rpc.pending)]


# ── 1. Threshold boundaries (<=8 -> 30m, >8 -> 5m) ──────────────────────────


def test_threshold_boundary_at_eight_sessions_uses_30min(tmp_path):
    clock = FakeClock(1000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        assert manager.idle_high_watermark == DEFAULT_IDLE_HIGH_WATERMARK == 8
        assert manager.idle_seconds_low == DEFAULT_IDLE_SECONDS_LOW == 1800.0
        assert manager.idle_seconds_high == DEFAULT_IDLE_SECONDS_HIGH == 300.0

        sids = [_start_and_complete(manager, tmp_path, i) for i in range(8)]
        assert manager.live_session_count() == 8
        assert manager.current_idle_threshold() == 1800.0

        # 5 minutes and 29m59.9s must NOT reclaim when live count <= 8.
        clock.advance(300.0)
        assert manager.tick() == 0
        assert manager.live_session_count() == 8

        clock.advance(1499.9)
        assert manager.tick() == 0
        assert manager.live_session_count() == 8

        # Exact 30 minutes (1800.0s) reclaims all 8 idle sessions.
        clock.advance(0.1)
        assert manager.tick() == 8
        assert manager.live_session_count() == 0
        assert manager.owners == {}
        for sid in sids:
            assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
    finally:
        manager.close()


def test_threshold_boundary_at_nine_sessions_uses_5min_and_counts_busy_plus_idle(tmp_path):
    clock = FakeClock(2000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        # 3 idle sessions completed at t=2000, 2001, 2002 + 6 busy sessions = 9 live sessions (>8).
        idle_sids = []
        for i in range(3):
            idle_sids.append(_start_and_complete(manager, tmp_path, i))
            clock.advance(1.0)
        busy_items = [_start_busy(manager, tmp_path, 10 + i) for i in range(6)]
        assert manager.live_session_count() == 9
        assert manager.current_idle_threshold() == 300.0

        # At t = 2000 + 299.9 (4m59.9s since oldest idle), nothing reclaimed.
        clock.now = 2000.0 + 299.9
        assert manager.tick() == 0
        assert manager.live_session_count() == 9

        # At t = 2000 + 300.0 (exact 5m for oldest idle s0):
        # s0 is reclaimed -> count drops to 8 (6 busy + 2 idle) -> threshold switches to 30m!
        # Even at t = 2002 + 600.0 (10m idle for s1 & s2), remaining 2 idle stay alive.
        clock.now = 2000.0 + 300.0
        assert manager.tick() == 1
        assert idle_sids[0] not in manager.owners
        assert manager.live_session_count() == 8
        assert manager.current_idle_threshold() == 1800.0

        clock.now = 2002.0 + 600.0
        assert manager.tick() == 0
        assert set(idle_sids[1:]).issubset(manager.owners)
        assert all(sid in manager.owners for sid, _ in busy_items)
    finally:
        manager.close()


def test_nine_busy_or_queued_sessions_never_reclaimed(tmp_path):
    clock = FakeClock(3000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        busy_items = [_start_busy(manager, tmp_path, i) for i in range(9)]
        # Append a second queued prompt on session 0 while busy.
        s0 = busy_items[0][0]
        appended = manager.run(
            {"prompt": "queued follow-up", "resume_session_id": s0, "background": True, "message_id": "m-q"},
            {"user_id": "u1", "conversation_id": "c-busy-0", "device_id": "d1"},
            task_id="t-q",
            cwd=str(tmp_path),
        )
        assert appended["delivery"]["submission_mode"] == "busy"
        assert manager.live_session_count() == 9

        # Even after 10,000 seconds, busy/queued sessions must never be reclaimed.
        clock.advance(10000.0)
        assert manager.tick() == 0
        assert manager.live_session_count() == 9

        # Settling only the older superseded prompt while the newer queued prompt is still running
        # must still keep session 0 protected.
        busy_items[0][1].set_result({"result": {"stopReason": "cancelled"}})
        _wait_settled(manager.owners[s0], "t-busy-0")
        assert manager.tick() == 0
        assert s0 in manager.owners
    finally:
        manager.close()


# ── 2. Dynamic re-evaluation when dropping to 8 and rising back above 8 ────


def test_dynamic_drop_from_ten_to_eight_stops_at_eight_and_re_evaluates_on_growth(tmp_path):
    clock = FakeClock(4000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        # 10 sessions finish at t=4000, 4001, ..., 4009.
        sids = []
        for i in range(10):
            sids.append(_start_and_complete(manager, tmp_path, i))
            clock.advance(1.0)
        assert manager.live_session_count() == 10

        # At t=4600 (all 10 idle ~10 min: >= 5m and < 30m):
        # Dynamic re-evaluation must reclaim only oldest 2 (s0, s1) and stop at 8.
        clock.now = 4600.0
        assert manager.tick() == 2
        assert manager.live_session_count() == 8
        assert sids[0] not in manager.owners
        assert sids[1] not in manager.owners
        assert set(sids[2:]) == set(manager.owners)
        assert manager.current_idle_threshold() == 1800.0

        # Adding a 9th (busy) session pushes count > 8 again -> oldest remaining idle (s2, idle ~10m >= 5m) is reclaimed.
        s_new, _ = _start_busy(manager, tmp_path, 99)
        assert manager.live_session_count() == 9
        assert manager.tick() == 1
        assert sids[2] not in manager.owners
        assert manager.live_session_count() == 8
        assert s_new in manager.owners
        assert set(sids[3:]).issubset(manager.owners)

        # Advancing so s3 (finished at 4003) hits 30m idle reclaims s3 even at count <= 8.
        clock.now = 4003.0 + 1800.0
        assert manager.tick() == 1
        assert sids[3] not in manager.owners
        assert manager.live_session_count() == 7
        assert set(sids[4:]).issubset(manager.owners)
    finally:
        manager.close()


# ── 3. Idle clock semantics & pending completion / inflight protection ──────


def test_idle_clock_starts_at_task_completion_and_resets_on_activity_or_continue(tmp_path):
    clock = FakeClock(5000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid, fut = _start_busy(manager, tmp_path, 1)
        owner = manager.owners[sid]
        # Last stream event at t=5010, then long silent execution until t=7000.
        clock.now = 5010.0
        owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "slow answer"}}})

        # Complete task at t=7000: idle clock MUST start from 7000, not 5010.
        clock.now = 7000.0
        fut.set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner, "t-busy-1")

        # At t=7000 + 1799 (29m59s after completion, though 3789s after last stream chunk): still alive!
        clock.now = 7000.0 + 1799.0
        assert manager.tick() == 0
        assert sid in manager.owners

        # Actual ACP activity at t=8799 resets continuous idle timer.
        owner.event("session/update", {"update": {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "late tool note"}}})
        clock.now = 8799.0 + 1799.0
        assert manager.tick() == 0
        assert sid in manager.owners

        # New prompt submission & completion resets idle timer again.
        clock.now = 10500.0
        cont = manager.run(
            {"prompt": "round 2", "resume_session_id": sid, "background": True, "message_id": "m-r2"},
            {"user_id": "u1", "conversation_id": "c-busy-1", "device_id": "d1"},
            task_id="t-r2",
            cwd=str(tmp_path),
        )
        assert cont["ok"] is True
        clock.now = 10600.0
        owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "r2"}}})
        owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner, "t-r2")

        clock.now = 10600.0 + 1799.0
        assert manager.tick() == 0
        assert sid in manager.owners

        clock.now = 10600.0 + 1800.0
        assert manager.tick() == 1
        assert sid not in manager.owners
    finally:
        manager.close()


def test_unpersisted_background_completion_and_inflight_submission_block_reclaim(tmp_path):
    clock = FakeClock(6000.0)
    reg = FakeRegistry(persist_ok=False)
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        owner = manager.owners[sid]
        assert owner.subs["t-1"]["completion_persisted"] is False

        # Past 30m idle, but background completion is not yet persisted -> must NOT reclaim.
        clock.advance(3600.0)
        assert manager.tick() == 0
        assert sid in manager.owners
        assert reg.completed == []

        # Simulate inflight submission protection as well once completion can persist.
        reg.persist_ok = True
        with owner.lock:
            owner.inflight_runs = 1
        assert manager.tick() == 0
        # Completion retry succeeded, but inflight_runs still blocked reclamation.
        assert len(reg.completed) == 1
        assert owner.subs["t-1"]["completion_persisted"] is True
        assert sid in manager.owners

        # Releasing inflight_runs now allows normal reclamation.
        with owner.lock:
            owner.inflight_runs = 0
        assert manager.tick() == 1
        assert sid not in manager.owners
    finally:
        manager.close()


# ── 4. Concurrency race & timeout safety (single-writer guarantee) ──────────


def test_resume_races_with_idle_close_waits_for_exit_without_second_writer(tmp_path):
    clock = FakeClock(7000.0)
    reg = FakeRegistry()
    close_entered = threading.Event()
    allow_exit = threading.Event()
    active_writers: dict[str, int] = {}
    max_concurrent: dict[str, int] = {}
    spawn_lock = threading.Lock()
    spawn_count = {"n": 0}

    def on_spawn(rpc: ControllableAcp):
        with spawn_lock:
            spawn_count["n"] += 1

    def on_exit(rpc: ControllableAcp):
        with spawn_lock:
            if rpc.session_id:
                active_writers[rpc.session_id] = max(0, active_writers.get(rpc.session_id, 0) - 1)

    class TrackingAcp(ControllableAcp):
        def call(self, method, params, *, timeout=20):
            res = super().call(method, params, timeout=timeout)
            with spawn_lock:
                cur = active_writers.get(self.session_id, 0) + 1
                active_writers[self.session_id] = cur
                max_concurrent[self.session_id] = max(max_concurrent.get(self.session_id, 0), cur)
            return res

    def factory(exe, cwd, on_event, *, env):
        # Only block the very first ACP instance during close_idle.
        if spawn_count["n"] == 0:
            return TrackingAcp(
                exe, cwd, on_event, env=env,
                close_entered=close_entered, allow_close_exit=allow_exit,
                on_spawn=on_spawn, on_exit=on_exit,
            )
        return TrackingAcp(exe, cwd, on_event, env=env, on_spawn=on_spawn, on_exit=on_exit)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=5.0, close_wait_seconds=5.0,
    )
    try:
        s1 = _start_and_complete(manager, tmp_path, 1)
        old_owner = manager.owners[s1]
        clock.advance(1800.0)

        with ThreadPoolExecutor(max_workers=3) as pool:
            tick_fut = pool.submit(manager.tick)
            assert close_entered.wait(timeout=3.0)

            # A different session must NOT be blocked while s1 is closing.
            other = manager.run(
                {"prompt": "other session", "background": True, "message_id": "m-other"},
                {"user_id": "u1", "conversation_id": "c-other", "device_id": "d1"},
                task_id="t-other",
                cwd=str(tmp_path),
            )
            assert other["ok"] is True
            assert other["session_id"] != s1

            # Concurrent resume on s1 waits for old close to finish instead of creating a second writer.
            resume_fut = pool.submit(
                manager.run,
                {"prompt": "resume s1", "resume_session_id": s1, "background": True, "message_id": "m-r2"},
                {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
                task_id="t-r2",
                cwd=str(tmp_path),
            )
            time.sleep(0.05)
            assert not resume_fut.done()
            assert active_writers[s1] == 1

            allow_exit.set()
            assert tick_fut.result(timeout=3.0) == 1
            resumed = resume_fut.result(timeout=3.0)

        assert resumed["ok"] is True
        assert resumed["session_id"] == s1
        assert resumed["turn_sequence"] == 2
        assert resumed["delivery"]["submission_mode"] == "idle"
        assert manager.owners[s1] is not old_owner
        assert "session/resume" in manager.owners[s1].rpc.methods
        assert max_concurrent[s1] == 1
    finally:
        allow_exit.set()
        manager.close()


def test_close_timeout_retains_owner_refuses_second_writer_and_self_heals_on_later_exit(tmp_path):
    clock = FakeClock(8000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []

    def factory(exe, cwd, on_event, *, env):
        # First writer ignores stdin EOF (times out); second writer works normally.
        rpc = ControllableAcp(exe, cwd, on_event, env=env, close_exits=(len(created) > 0))
        created.append(rpc)
        return rpc

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=0.1, close_wait_seconds=1.0,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        stuck_owner = manager.owners[sid]
        stuck_pid = stuck_owner.rpc.pid

        clock.advance(1800.0)
        assert manager.tick() == 0

        # Timed-out owner MUST be retained, writer_pid preserved, still counted as live.
        assert sid in manager.owners
        assert manager.owners[sid] is stuck_owner
        assert stuck_owner.close_timed_out is True
        assert stuck_owner.closing is False
        assert manager.ledger.get("session:" + sid)["writer_pid"] == stuck_pid
        assert manager.live_session_count() == 1
        assert created[0].close_calls == 1

        # Subsequent tick must NOT spam close_idle repeatedly on the stuck owner.
        assert manager.tick() == 0
        assert created[0].close_calls == 1

        # Attempting to resume while stuck writer is still alive MUST fail closed (no 2nd writer).
        refused = manager.run(
            {"prompt": "resume while stuck", "resume_session_id": sid, "background": True, "message_id": "m-refuse"},
            {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
            task_id="t-refuse",
            cwd=str(tmp_path),
        )
        assert refused["ok"] is False
        assert refused["error_code"] == "agy_writer_exiting"
        assert refused["delivery"]["status"] == "not_delivered"
        assert len(created) == 1

        # Once the stuck process finally exits on its own, tick() reaps it and resume succeeds!
        stuck_owner.rpc.finish_exit(0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
        assert manager.live_session_count() == 0

        resumed = manager.run(
            {"prompt": "resume after exit", "resume_session_id": sid, "background": True, "message_id": "m-ok"},
            {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
            task_id="t-ok",
            cwd=str(tmp_path),
        )
        assert resumed["ok"] is True
        assert resumed["turn_sequence"] == 2
        assert len(created) == 2
        assert "session/resume" in created[1].methods
    finally:
        manager.close()


# ── 5. View / dedup / notification preservation & graceful shutdown ─────────


def test_idle_reclaim_preserves_view_dedup_notifications_and_resume_without_settings_overwrite(tmp_path):
    clock = FakeClock(9000.0)
    reg = FakeRegistry()
    settings_updates: list[str] = []
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: settings_updates.append("updated"),
        writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1, text="round 1 answer")
        assert settings_updates == ["updated"]
        assert len(reg.completed) == 1
        assert reg.completed[0][1]["result_text"] == "round 1 answer"
        # Settled task callback should be cleaned up.
        assert "t-1" not in manager.callbacks

        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners

        # 1) Durable session view remains readable after idle reclaim.
        snap = manager.read_session_view(sid)
        assert snap is not None
        assert snap["content_source"] == "agy.acp.snapshot"
        assert snap["running"] is False
        assert snap["agent_blocks"][0]["content"] == "round 1 answer"

        # 2) Duplicate message_id returns durable deduplicated result without spawning ACP.
        dup = manager.run(
            {"prompt": "job 1", "background": True, "message_id": "m-1"},
            {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
            task_id="t-1-dup",
            cwd=str(tmp_path),
        )
        assert dup["deduplicated"] is True
        assert dup["response"] == "round 1 answer"
        assert manager.owners == {}

        # 3) Resuming after idle reclaim does NOT touch user settings and delivers round 2 cleanly.
        r2 = manager.run(
            {"prompt": "job 2", "resume_session_id": sid, "background": True, "message_id": "m-2"},
            {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
            task_id="t-2",
            cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
        assert r2["delivery"]["queue_handling"] == "unchanged_for_continue"
        assert settings_updates == ["updated"]
        owner2 = manager.owners[sid]
        owner2.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "round 2 answer"}}})
        owner2.rpc.pending[max(owner2.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner2, "t-2")
        assert len(reg.completed) == 2
        assert reg.completed[1][1]["result_text"] == "round 2 answer"
    finally:
        manager.close()


def test_manager_close_reclaims_idle_owners_and_preserves_active_receipt_for_recovery(tmp_path):
    clock = FakeClock(10000.0)
    reg = FakeRegistry()
    state_dir = tmp_path / "state"
    manager = AgySessions(
        "agy", reg, state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    idle_sid = _start_and_complete(manager, tmp_path, 1)
    active_sid, _ = _start_busy(manager, tmp_path, 2)
    idle_rpc = manager.owners[idle_sid].rpc
    active_rpc = manager.owners[active_sid].rpc

    manager.close(close_idle_owners=True, timeout=2.0)

    # Idle owner was closed cleanly and its writer_pid zeroed.
    assert idle_rpc.returncode == 0
    assert idle_sid not in manager.owners
    assert manager.ledger.get("session:" + idle_sid)["writer_pid"] == 0

    # Active owner was NOT falsely closed/settled; its receipt survives for restart recovery.
    assert active_rpc.returncode is None
    assert active_sid in manager.owners
    manager.ledger.close()

    # Simulated restart after active writer dies recovers the active receipt cleanly.
    reg2 = FakeRegistry()
    recovered = AgySessions(
        "agy", reg2, state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: None,
        monitor=False, monotonic=clock,
    )
    try:
        assert len(reg2.completed) == 1
        assert reg2.completed[0][0] == "t-busy-2"
        assert reg2.completed[0][1]["terminal_error"]["code"] == "agy_controller_restarted"
    finally:
        recovered.close()


# ── 6. Real OS subprocess reaping, abnormal exit, and stdout-EOF-without-exit ─


def _write_fake_acp_script(path: Path, body: str) -> Path:
    path.write_text(textwrap.dedent(body), encoding="utf-8")
    path.chmod(path.stat().st_mode | 0o111)
    return path


def test_real_subprocess_abnormal_exit_reaps_zombie_and_allows_clean_resume(monkeypatch, tmp_path):
    crash_marker = tmp_path / "crash_once"
    crash_marker.write_text("1", encoding="utf-8")
    script = _write_fake_acp_script(tmp_path / "fake_crash_acp.py", f"""\
        #!{sys.executable}
        import json, os, pathlib, sys
        marker = pathlib.Path({str(crash_marker)!r})
        sid = "subproc-s1"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                if marker.exists():
                    marker.unlink()
                    sys.exit(42)
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "recovered ok"}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(script)])
    clock = FakeClock(11000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    try:
        r1 = manager.run({"prompt": "trigger crash", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        proc1 = owner1.rpc.proc
        _wait_settled(owner1, "t1", timeout=5.0)

        # Acp._read() must have reaped the crashed child so it is not a zombie.
        deadline = time.monotonic() + 3.0
        while proc1.poll() is None and time.monotonic() < deadline:
            time.sleep(0.02)
        assert proc1.poll() == 42

        # tick() releases the exited owner and clears writer_pid.
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Resume starts a fresh process cleanly with monotonic turn_sequence 2.
        r2 = manager.run(
            {"prompt": "after crash", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2", cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
        _wait_settled(manager.owners[sid], "t2", timeout=5.0)
        assert reg.completed[-1][1]["result_text"] == "recovered ok"
    finally:
        manager.close(timeout=3.0)


def test_real_subprocess_closes_stdout_without_exiting_refuses_second_writer_until_exit(monkeypatch, tmp_path):
    release_file = tmp_path / "release_child"
    script = _write_fake_acp_script(tmp_path / "fake_stdout_close_acp.py", f"""\
        #!{sys.executable}
        import json, os, pathlib, sys, time
        release = pathlib.Path({str(release_file)!r})
        sid = "stubborn-s1"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                if not release.exists():
                    # Close stdout FD without exiting!
                    try:
                        sys.stdout.flush()
                        sys.stdout.close()
                    except Exception:
                        pass
                    try:
                        os.close(1)
                    except OSError:
                        pass
                    while not release.exists():
                        time.sleep(0.05)
                    sys.exit(0)
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "resumed after real exit"}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(script)])
    clock = FakeClock(12000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    proc1 = None
    try:
        r1 = manager.run({"prompt": "close stdout only", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        proc1 = owner1.rpc.proc
        _wait_settled(owner1, "t1", timeout=5.0)

        assert owner1.closed is True
        assert proc1.poll() is None

        # Process is STILL alive -> tick() must NOT release owner or clear writer_pid!
        assert manager.tick() == 0
        assert sid in manager.owners
        assert manager.live_session_count() == 1
        assert manager.ledger.get("session:" + sid)["writer_pid"] == proc1.pid

        # Continue MUST refuse with agy_writer_unobservable (no 2nd writer!).
        refused = manager.run(
            {"prompt": "too early", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2", cwd=str(tmp_path),
        )
        assert refused["ok"] is False
        assert refused["error_code"] == "agy_writer_unobservable"

        # Let the stubborn child actually exit.
        release_file.write_text("go", encoding="utf-8")
        proc1.wait(timeout=5.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Now resume succeeds cleanly.
        r3 = manager.run(
            {"prompt": "now safe", "resume_session_id": sid, "background": True, "message_id": "m3"},
            {}, task_id="t3", cwd=str(tmp_path),
        )
        assert r3["ok"] is True
        assert r3["turn_sequence"] == 2
        _wait_settled(manager.owners[sid], "t3", timeout=5.0)
        assert reg.completed[-1][1]["result_text"] == "resumed after real exit"
    finally:
        release_file.write_text("go", encoding="utf-8")
        manager.close(timeout=3.0)
        if proc1 is not None and proc1.poll() is None:
            proc1.terminate()
            proc1.wait(timeout=3.0)


def test_real_subprocess_dynamic_reap_from_nine_to_eight_then_zero(monkeypatch, tmp_path):
    script = _write_fake_acp_script(tmp_path / "fake_healthy_acp.py", f"""\
        #!{sys.executable}
        import json, os, sys
        sid = f"real-{{os.getpid()}}"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "ok"}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(script)])
    clock = FakeClock(13000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    procs: list[subprocess.Popen] = []
    try:
        sids = []
        for i in range(9):
            res = manager.run(
                {"prompt": f"job {i}", "background": True, "message_id": f"m-{i}"},
                {"user_id": "u1", "conversation_id": f"c-{i}", "device_id": "d1"},
                task_id=f"t-{i}",
                cwd=str(tmp_path),
            )
            assert res["ok"] is True
            sid = res["session_id"]
            _wait_settled(manager.owners[sid], f"t-{i}", timeout=5.0)
            sids.append(sid)
            procs.append(manager.owners[sid].rpc.proc)
            clock.advance(1.0)
        assert manager.live_session_count() == 9
        assert all(p.poll() is None for p in procs)

        # At 5m after s0 finished: count 9 (>8) -> reclaims s0 only, then stops at 8!
        clock.now = 13000.0 + 300.0
        assert manager.tick() == 1
        assert procs[0].poll() == 0
        assert all(p.poll() is None for p in procs[1:])
        assert manager.live_session_count() == 8

        # At 30m after s8 finished: all remaining 8 exit cleanly with rc=0.
        clock.now = 13008.0 + 1800.0
        assert manager.tick() == 8
        assert all(p.poll() == 0 for p in procs)
        assert manager.live_session_count() == 0
        assert manager.owners == {}
    finally:
        manager.close(timeout=3.0)
        for p in procs:
            if p.poll() is None:
                p.terminate()
                p.wait(timeout=2.0)


# ── 7. Isolated real AGY CLI ACP reproduction (parent + --worker pair) ──────


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        from python_core.executor import bg_task_registry
        return bool(bg_task_registry._pid_alive(pid))
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def _terminate_pid(pid: int) -> None:
    if pid <= 0:
        return
    if sys.platform == "win32":
        try:
            import psutil  # type: ignore[import-untyped]
            p = psutil.Process(pid)
            p.terminate()
            p.wait(timeout=2.0)
        except Exception:
            pass
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass


def _list_descendant_pids(root_pid: int) -> list[tuple[int, int, str]]:
    if sys.platform == "win32":
        try:
            import psutil  # type: ignore[import-untyped]
            proc = psutil.Process(root_pid)
            res: list[tuple[int, int, str]] = [(int(proc.pid), int(proc.ppid()), str(proc.status()))]
            for child in proc.children(recursive=True):
                try:
                    res.append((int(child.pid), int(child.ppid()), str(child.status())))
                except Exception:
                    continue
            return res
        except Exception:
            return []
    out = subprocess.run(["ps", "-eo", "pid,ppid,stat"], capture_output=True, text=True, check=False).stdout
    rows = []
    for line in out.splitlines()[1:]:
        parts = line.split()
        if len(parts) < 3:
            continue
        rows.append((int(parts[0]), int(parts[1]), parts[2]))
    seen = {root_pid}
    changed = True
    while changed:
        changed = False
        for pid, ppid, _ in rows:
            if ppid in seen and pid not in seen:
                seen.add(pid)
                changed = True
    return [(pid, ppid, stat) for pid, ppid, stat in rows if pid in seen]


def test_failed_session_new_closes_newly_spawned_writer(tmp_path):
    from python_core.executor.codex_app_server import Rejected

    spawned: list[ControllableAcp] = []

    class RejectingAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            spawned.append(self)

        def call(self, method, params, *, timeout=20):
            raise Rejected({"code": -32000, "message": "Authentication required"}, 2)

    clock = FakeClock(14000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=RejectingAcp,
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    try:
        res = manager.run({"prompt": "fail startup", "background": True}, {}, task_id="t-fail", cwd=str(tmp_path))
        assert res["ok"] is False
        assert len(spawned) == 1
        assert spawned[0].close_calls == 1
        assert spawned[0].returncode == 0
        assert manager.owners == {}
    finally:
        manager.close()


def test_real_subprocess_parent_and_worker_tree_reclaimed_cleanly(monkeypatch, tmp_path):
    """Real 2-process (parent + worker child) stdio ACP tree exits cleanly on idle reclaim."""
    worker_script = _write_fake_acp_script(tmp_path / "fake_worker.py", f"""\
        #!{sys.executable}
        import signal, sys, time
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        while True:
            time.sleep(0.5)
    """)
    parent_script = _write_fake_acp_script(tmp_path / "fake_parent_acp.py", f"""\
        #!{sys.executable}
        import json, os, subprocess, sys
        worker = None
        sid = f"pair-{{os.getpid()}}"
        try:
            for raw in sys.stdin:
                req = json.loads(raw)
                m = req.get("method")
                rid = req.get("id")
                if m == "initialize":
                    print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
                elif m in ("session/new", "session/resume"):
                    if worker is None:
                        worker = subprocess.Popen([sys.executable, {str(worker_script)!r}])
                    if req.get("params", {{}}).get("sessionId"):
                        sid = req["params"]["sessionId"]
                    print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
                elif m == "session/prompt":
                    print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "pair ok"}}}}}}}}), flush=True)
                    print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
        finally:
            if worker is not None and worker.poll() is None:
                worker.terminate()
                try:
                    worker.wait(timeout=3.0)
                except subprocess.TimeoutExpired:
                    worker.kill()
                    worker.wait(timeout=1.0)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(parent_script)])
    clock = FakeClock(15000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(parent_script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    proc = None
    try:
        res = manager.run({"prompt": "pair test", "background": True, "message_id": "m-pair"}, {}, task_id="t-pair", cwd=str(tmp_path))
        sid = res["session_id"]
        owner = manager.owners[sid]
        proc = owner.rpc.proc
        _wait_settled(owner, "t-pair", timeout=5.0)
        tree = _list_descendant_pids(proc.pid)
        assert len(tree) == 2
        # Count is by session (1), NOT by OS process count (2)!
        assert manager.live_session_count() == 1
        assert manager.current_idle_threshold() == 1800.0

        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert proc.poll() == 0
        assert _list_descendant_pids(proc.pid) == []
    finally:
        manager.close(timeout=3.0)
        if proc is not None and proc.poll() is None:
            if sys.platform == "win32":
                proc.terminate()
            else:
                os.killpg(proc.pid, signal.SIGTERM)
            proc.wait(timeout=3.0)


@pytest.mark.skipif(sys.platform == "win32" or not shutil.which("agy"), reason="POSIX-only real agy CLI test (see Windows counterpart below)")
def test_isolated_real_agy_acp_initialize_and_close_idle_reaps_cleanly(tmp_path):
    """Exercise real AGY ACP binary on POSIX in an isolated directory (no user auth or API calls)
    and verify Acp.close_idle() exits cleanly with zero zombies or leftover descendants."""
    agy_exe = shutil.which("agy")
    assert agy_exe is not None
    isolated_cwd = tmp_path / "work"
    isolated_cwd.mkdir()
    isolated_cfg = tmp_path / "agy-isolated-cfg"
    isolated_cfg.mkdir()
    env = dict(os.environ)
    env["AGY_CONFIG_DIR"] = str(isolated_cfg)

    events: list[tuple[str, dict]] = []
    rpc = agy_acp.Acp(agy_exe, str(isolated_cwd), lambda m, p: events.append((m, p)), env=env)
    parent_pid = rpc.pid
    try:
        assert rpc.poll() is None
        assert _list_descendant_pids(parent_pid)
        assert rpc.close_idle(timeout=10.0) is True
        assert rpc.poll() == 0
        assert rpc.closed is True
        assert any(m == "connection/closed" for m, _ in events)
        deadline = time.monotonic() + 3.0
        remaining = _list_descendant_pids(parent_pid)
        while remaining and time.monotonic() < deadline:
            time.sleep(0.05)
            remaining = _list_descendant_pids(parent_pid)
        assert remaining == []
    finally:
        if rpc.poll() is None:
            try:
                os.killpg(parent_pid, signal.SIGTERM)
                rpc.proc.wait(timeout=3.0)
            except Exception:
                pass


@pytest.mark.skipif(
    sys.platform != "win32" or not (shutil.which("agy") or shutil.which("agy.exe") or shutil.which("agy.cmd")),
    reason="Windows-only real agy CLI test",
)
def test_isolated_real_agy_acp_windows_initialize_and_close_idle_reaps_cleanly(tmp_path):
    """Native Windows counterpart: exercise real AGY ACP binary in an isolated directory
    and verify Acp.close_idle() does not starve on psutil scan and exits cleanly."""
    agy_exe = shutil.which("agy.exe") or shutil.which("agy.cmd") or shutil.which("agy")
    assert agy_exe is not None
    isolated_cwd = tmp_path / "work"
    isolated_cwd.mkdir()
    isolated_cfg = tmp_path / "agy-isolated-cfg"
    isolated_cfg.mkdir()
    env = dict(os.environ)
    env["AGY_CONFIG_DIR"] = str(isolated_cfg)

    events: list[tuple[str, dict]] = []
    rpc = agy_acp.Acp(agy_exe, str(isolated_cwd), lambda m, p: events.append((m, p)), env=env)
    parent_pid = rpc.pid
    try:
        assert rpc.poll() is None
        t0 = time.monotonic()
        assert rpc.close_idle(timeout=5.0) is True
        elapsed = time.monotonic() - t0
        assert elapsed < 5.0
        assert rpc.poll() is not None
        assert rpc.process_tree_alive() is False
        assert any(m == "connection/closed" for m, _ in events)
        deadline = time.monotonic() + 3.0
        remaining = _list_descendant_pids(parent_pid)
        while remaining and time.monotonic() < deadline:
            time.sleep(0.05)
            remaining = _list_descendant_pids(parent_pid)
        assert remaining == []
    finally:
        if rpc.poll() is None:
            try:
                rpc.proc.terminate()
                rpc.proc.wait(timeout=3.0)
            except Exception:
                pass


# ── 8. Review-driven adversarial tests (P0-1..P2-5, monitor thread, Windows) ─


def test_parent_killed_with_same_pgid_worker_holding_stdout_refuses_second_writer_and_preserves_worker(monkeypatch, tmp_path):
    """P0-1 + P1-D + Req #7: parent SIGKILLed while same-PGID AGY ACP worker (--worker) inherits stdin+stdout (owner.closed==False).
    Must NOT write to dead parent, must NOT launch a 2nd writer, must NOT kill worker,
    and must recover cleanly once worker exits naturally."""
    release_file = tmp_path / "release_worker"
    worker_pid_file = tmp_path / "worker.pid"
    worker_script = _write_fake_acp_script(tmp_path / "agy_worker_sim.py", f"""\
        #!{sys.executable}
        import os, pathlib, time
        pathlib.Path({str(worker_pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
        release = pathlib.Path({str(release_file)!r})
        while not release.exists():
            time.sleep(0.05)
    """)
    parent_script = _write_fake_acp_script(tmp_path / "parent_with_worker.py", f"""\
        #!{sys.executable}
        import json, os, pathlib, subprocess, sys
        release = pathlib.Path({str(release_file)!r})
        sid = "pgid-worker-s1"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                if not release.exists():
                    # Genuine AGY ACP worker inheriting stdout (not stdin, avoiding Windows sync-pipe deadlock).
                    subprocess.Popen([sys.executable, {str(worker_script)!r}, "acp", "--worker"], stdin=subprocess.DEVNULL)
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "ok"}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(parent_script)])
    clock = FakeClock(30000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(parent_script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    worker_pid = 0
    try:
        r1 = manager.run({"prompt": "spawn worker", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        _wait_settled(owner1, "t1", timeout=5.0)
        deadline = time.monotonic() + 3.0
        while not worker_pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        worker_pid = int(worker_pid_file.read_text(encoding="utf-8").strip())

        # Force-kill parent only (SIGKILL on POSIX / TerminateProcess on Windows);
        # ACP worker stays alive holding stdin+stdout -> owner.closed stays False!
        owner1.rpc.proc.kill()
        owner1.rpc.proc.wait(timeout=3.0)
        assert owner1.rpc.poll() is not None
        assert owner1.closed is False

        # Resume MUST NOT write to dead stdin or start a 2nd writer, and MUST preserve worker!
        blocked = manager.run(
            {"prompt": "resume while worker alive", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2-blocked", cwd=str(tmp_path),
        )
        assert blocked["ok"] is False
        assert blocked["error_code"] == "agy_writer_unobservable"
        assert blocked["delivery"]["status"] == "not_delivered"
        assert owner1.delivery_uncertain is False
        # Worker is still alive (never killed)!
        assert _pid_is_alive(worker_pid) is True

        # Even advancing 1 hour, tick() must not release owner or kill worker.
        clock.advance(3600.0)
        assert manager.tick() == 0
        assert sid in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == owner1.rpc.pid
        assert _pid_is_alive(worker_pid) is True

        # Once worker finishes naturally, tick() reaps owner and same message_id m2 succeeds cleanly!
        release_file.write_text("done", encoding="utf-8")
        deadline = time.monotonic() + 3.0
        while _pid_is_alive(worker_pid) and time.monotonic() < deadline:
            time.sleep(0.05)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        r2 = manager.run(
            {"prompt": "resume while worker alive", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2-ok", cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
        _wait_settled(manager.owners[sid], "t2-ok", timeout=5.0)
    finally:
        release_file.write_text("done", encoding="utf-8")
        manager.close(timeout=3.0)
        if worker_pid > 0:
            _terminate_pid(worker_pid)


def test_detached_grandchild_holding_stdout_allows_resume_and_late_eof_cannot_overwrite_new_view(monkeypatch, tmp_path):
    """P0-1 + P1-4 + P2-5: detached grandchild (different PGID) inherits stdout; parent exits;
    session resumes cleanly preserving round 1+2 history, and late EOF on old reader cannot overwrite view."""
    release_file = tmp_path / "release_detached"
    gc_pid_file = tmp_path / "detached.pid"
    gc_script = _write_fake_acp_script(tmp_path / "detached_gc.py", f"""\
        #!{sys.executable}
        import os, pathlib, time
        pathlib.Path({str(gc_pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
        release = pathlib.Path({str(release_file)!r})
        while not release.exists():
            time.sleep(0.05)
    """)
    parent_script = _write_fake_acp_script(tmp_path / "parent_detached.py", f"""\
        #!{sys.executable}
        import json, pathlib, subprocess, sys
        release = pathlib.Path({str(release_file)!r})
        sid = "detached-view-s1"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                txt = req["params"]["prompt"][0]["text"]
                if txt == "round-1":
                    if sys.platform == "win32":
                        subprocess.Popen([sys.executable, {str(gc_script)!r}], stdin=subprocess.DEVNULL, creationflags=subprocess.CREATE_NEW_PROCESS_GROUP)
                    else:
                        subprocess.Popen([sys.executable, {str(gc_script)!r}], stdin=subprocess.DEVNULL, start_new_session=True)
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "ans-" + txt}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(parent_script)])
    clock = FakeClock(31000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(parent_script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    gc_pid = 0
    try:
        r1 = manager.run({"prompt": "round-1", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        _wait_settled(owner1, "t1", timeout=5.0)
        deadline = time.monotonic() + 3.0
        while not gc_pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        gc_pid = int(gc_pid_file.read_text(encoding="utf-8").strip())

        # Idle-reclaim owner1: parent exits cleanly, PGID is empty, detached grandchild still holds stdout!
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert owner1.detached is True
        # Detached grandchild was NOT killed.
        assert _pid_is_alive(gc_pid) is True

        # Resume round 2: preserves historical round 1 + adds round 2.
        r2 = manager.run(
            {"prompt": "round-2", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2", cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
        owner2 = manager.owners[sid]
        _wait_settled(owner2, "t2", timeout=5.0)

        view_before = manager.ledger.get("view:" + sid)
        assert len(view_before["rounds"]) == 2
        assert view_before["closed"] is False

        # Release detached grandchild -> old reader thread receives EOF and calls old owner1.event("connection/closed").
        release_file.write_text("done", encoding="utf-8")
        owner1.rpc.reader.join(timeout=3.0)
        time.sleep(0.05)

        # New owner2's durable view MUST NOT have been overwritten by old owner1!
        view_after = manager.ledger.get("view:" + sid)
        assert len(view_after["rounds"]) == 2
        assert view_after["rounds"][0]["blocks"][0]["content"] == "ans-round-1"
        assert view_after["rounds"][1]["blocks"][0]["content"] == "ans-round-2"
        assert view_after["closed"] is False
    finally:
        release_file.write_text("done", encoding="utf-8")
        manager.close(timeout=3.0)
        if gc_pid > 0:
            _terminate_pid(gc_pid)


def test_session_resume_timeout_with_unexited_writer_retains_owner_and_blocks_second_writer(tmp_path):
    """P0-2: if session/resume times out AND close_idle() times out, writer_pid & owner MUST be retained
    so a subsequent resume NEVER launches a second concurrent writer."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(32000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []

    class StuckResumeAcp(ControllableAcp):
        def call(self, method, params, *, timeout=20):
            if method == "session/resume" and len(created) == 2:
                raise ProtocolError("agy_delivery_unknown", "resume timed out", sent=True, rpc_id=9)
            return super().call(method, params, timeout=timeout)

    def factory(exe, cwd, on_event, *, env):
        # 1st writer exits normally; 2nd writer times out on resume & ignores close_idle; 3rd works normally.
        idx = len(created) + 1
        rpc = StuckResumeAcp(exe, cwd, on_event, env=env, close_exits=(idx != 2))
        created.append(rpc)
        return rpc

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=0.1,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Resume attempt #1: session/resume times out and close_idle() also fails (process stays alive).
        failed = manager.run(
            {"prompt": "resume 1", "resume_session_id": sid, "background": True, "message_id": "m-r1"},
            {}, task_id="t-r1", cwd=str(tmp_path),
        )
        assert failed["ok"] is False
        assert len(created) == 2
        stuck_rpc = created[1]
        assert sid in manager.owners
        assert manager.owners[sid].close_timed_out is True
        assert manager.ledger.get("session:" + sid)["writer_pid"] == stuck_rpc.pid

        # Resume attempt #2 while stuck writer is still alive MUST NOT spawn a 3rd/2nd concurrent writer!
        blocked = manager.run(
            {"prompt": "resume 2", "resume_session_id": sid, "background": True, "message_id": "m-r2"},
            {}, task_id="t-r2", cwd=str(tmp_path),
        )
        assert blocked["ok"] is False
        assert blocked["error_code"] == "agy_writer_exiting"
        assert blocked["delivery"]["status"] == "not_delivered"
        assert len(created) == 2

        # Once the stuck writer finally exits, tick() reaps it and resume succeeds!
        stuck_rpc.finish_exit(0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        ok = manager.run(
            {"prompt": "resume 3", "resume_session_id": sid, "background": True, "message_id": "m-r3"},
            {}, task_id="t-r3", cwd=str(tmp_path),
        )
        assert ok["ok"] is True
        assert ok["turn_sequence"] == 2
        assert len(created) == 3
    finally:
        manager.close()


def test_initialize_failure_with_unexited_rpc_retains_owner_and_blocks_second_writer(tmp_path):
    """P0-2: if Acp.__init__ fails during initialize and attaches exc.unclosed_rpc,
    AgySessions retains a close_timed_out owner & writer_pid so no second writer is launched."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(32500.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []

    def factory(exe, cwd, on_event, *, env):
        idx = len(created) + 1
        rpc = ControllableAcp(exe, cwd, on_event, env=env, close_exits=(idx != 2))
        created.append(rpc)
        if idx == 2:
            exc = ProtocolError("agy_delivery_unknown", "initialize timed out", sent=True, rpc_id=1)
            setattr(exc, "unclosed_rpc", rpc)
            raise exc
        return rpc

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=0.1,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1

        failed = manager.run(
            {"prompt": "init timeout", "resume_session_id": sid, "background": True, "message_id": "m-init1"},
            {}, task_id="t-init1", cwd=str(tmp_path),
        )
        assert failed["ok"] is False
        assert sid in manager.owners
        assert manager.owners[sid].close_timed_out is True
        assert manager.ledger.get("session:" + sid)["writer_pid"] == created[1].pid

        refused = manager.run(
            {"prompt": "second try", "resume_session_id": sid, "background": True, "message_id": "m-init2"},
            {}, task_id="t-init2", cwd=str(tmp_path),
        )
        assert refused["ok"] is False
        assert refused["error_code"] == "agy_writer_exiting"
        assert len(created) == 2

        created[1].finish_exit(0)
        assert manager.tick() == 1
        ok = manager.run(
            {"prompt": "third try", "resume_session_id": sid, "background": True, "message_id": "m-init3"},
            {}, task_id="t-init3", cwd=str(tmp_path),
        )
        assert ok["ok"] is True
        assert len(created) == 3
    finally:
        manager.close()


def test_evicted_exited_owner_transfers_unpersisted_bg_completion_and_preserves_exit_code(tmp_path):
    """P1-1: replacing an exited owner before outbox recovers must transfer unpersisted bg completions
    so tick() still delivers them with their original exit_code=0 and result_text."""
    clock = FakeClock(33000.0)
    reg = FakeRegistry(persist_ok=False)
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1, text="completed before crash")
        old_owner = manager.owners[sid]
        assert old_owner.subs["t-1"]["completion_persisted"] is False
        assert reg.completed == []

        # Old process exits before outbox recovers, and caller immediately resumes sid.
        old_owner.rpc.finish_exit(0)
        r2 = manager.run(
            {"prompt": "round 2", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {"user_id": "u1", "conversation_id": "c-1", "device_id": "d1"},
            task_id="t-2",
            cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert manager.owners[sid] is not old_owner

        # Outbox recovers; tick() MUST retry and deliver t-1 with exit_code=0!
        reg.persist_ok = True
        manager.tick()
        assert len(reg.completed) == 1
        tid, fields, rc = reg.completed[0]
        assert tid == "t-1"
        assert rc == 0
        assert fields["result_text"] == "completed before crash"
        assert fields["execution_status"] == "completed"
    finally:
        manager.close()


def test_restart_recovery_outbox_failure_retried_by_tick(tmp_path):
    """P2-3: if outbox fails during recover_pending_receipts(), tick() retries and delivers once outbox recovers."""
    clock = FakeClock(33500.0)
    state_dir = tmp_path / "state"
    first = AgySessions(
        "agy", FakeRegistry(), state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    _start_busy(first, tmp_path, 1)
    first.ledger.close()

    reg2 = FakeRegistry(persist_ok=False)
    recovered = AgySessions(
        "agy", reg2, state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: None,
        monitor=False, monotonic=clock,
    )
    try:
        assert reg2.completed == []
        reg2.persist_ok = True
        recovered.tick()
        assert len(reg2.completed) == 1
        assert reg2.completed[0][0] == "t-busy-1"
        assert reg2.completed[0][1]["terminal_error"]["code"] == "agy_controller_restarted"
        # Second tick must not duplicate delivery.
        recovered.tick()
        assert len(reg2.completed) == 1
    finally:
        recovered.close()


def test_tick_ledger_failure_does_not_leak_closing_flag_or_orphan_writer_pid(tmp_path):
    """P1-2: transient sqlite3.OperationalError during _release_exited_owner_locked must NOT pop owner,
    leave closing=True stuck, or block subsequent recovery."""
    import sqlite3

    clock = FakeClock(34000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        owner = manager.owners[sid]
        orig_put = manager.ledger.put
        fail_once = {"armed": True}

        def flaky_put(k, v):
            if fail_once["armed"] and k == "session:" + sid and v.get("writer_pid") == 0:
                fail_once["armed"] = False
                raise sqlite3.OperationalError("database is locked")
            return orig_put(k, v)

        manager.ledger.put = flaky_put  # type: ignore[assignment]
        clock.advance(1800.0)
        assert manager.tick() == 0

        # Owner MUST still be in owners, closing MUST be reset, close_done MUST be set!
        assert sid in manager.owners
        assert owner.closing is False
        assert owner.close_done.is_set() is True
        assert owner.detached is False
        assert manager.ledger.get("session:" + sid)["writer_pid"] == owner.rpc.pid

        # Next tick succeeds cleanly now that SQLite lock cleared.
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Resume works immediately.
        r2 = manager.run(
            {"prompt": "after db lock", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2", cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
    finally:
        manager.close()


def test_failed_resume_close_idle_does_not_block_unrelated_sessions(tmp_path):
    """P1-3: slow close_idle() during failed session/resume runs OUTSIDE global self.lock."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(35000.0)
    reg = FakeRegistry()
    close_entered = threading.Event()
    allow_close = threading.Event()
    calls = {"n": 0}

    class SlowFailAcp(ControllableAcp):
        def call(self, method, params, *, timeout=20):
            if method == "session/resume":
                raise ProtocolError("agy_delivery_unknown", "resume failed", sent=True, rpc_id=5)
            return super().call(method, params, timeout=timeout)

    def factory(exe, cwd, on_event, *, env):
        calls["n"] += 1
        if calls["n"] == 2:
            return SlowFailAcp(exe, cwd, on_event, env=env, close_entered=close_entered, allow_close_exit=allow_close)
        return ControllableAcp(exe, cwd, on_event, env=env)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=5.0,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1

        with ThreadPoolExecutor(max_workers=2) as pool:
            fail_fut = pool.submit(
                manager.run,
                {"prompt": "slow fail", "resume_session_id": sid, "background": True, "message_id": "m-sf"},
                {}, task_id="t-sf", cwd=str(tmp_path),
            )
            assert close_entered.wait(timeout=3.0)

            # While sid is blocked in close_idle(), unrelated calls must NOT stall on self.lock!
            t0 = time.monotonic()
            assert manager.live_session_count() == 0
            other = manager.run(
                {"prompt": "unrelated", "background": True, "message_id": "m-u"},
                {}, task_id="t-u", cwd=str(tmp_path),
            )
            elapsed = time.monotonic() - t0
            assert other["ok"] is True
            assert elapsed < 0.5

            allow_close.set()
            res = fail_fut.result(timeout=3.0)
            assert res["ok"] is False
    finally:
        allow_close.set()
        manager.close()


def test_delivery_uncertain_blocks_live_reclaim_but_reaps_once_process_exits(tmp_path):
    """P1-5: delivery_uncertain protects a LIVE process from idle close, but does NOT block reaping after exit."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(36000.0)
    reg = FakeRegistry()

    class FailingSecondSendAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._sends = 0

        def send(self, method, params):
            self._sends += 1
            if self._sends == 2:
                raise ProtocolError("agy_delivery_unknown", "pipe broken", sent=True, rpc_id=77)
            return super().send(method, params)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=FailingSecondSendAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        owner = manager.owners[sid]
        res = manager.run(
            {"prompt": "uncertain", "resume_session_id": sid, "background": True, "message_id": "m-u"},
            {}, task_id="t-u", cwd=str(tmp_path),
        )
        assert res["ok"] is False
        assert owner.delivery_uncertain is True

        # While alive, must NOT be idle-reclaimed.
        clock.advance(7200.0)
        assert manager.tick() == 0
        assert sid in manager.owners

        # Once process actually exits, tick() reaps owner and clears writer_pid!
        owner.rpc.finish_exit(1)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
    finally:
        manager.close()


def test_stdout_closed_stdin_blocked_real_subprocess_reclaimed_when_idle(monkeypatch, tmp_path):
    """P2-4: a child that closes stdout but stays blocked reading stdin MUST be closed via stdin EOF once idle."""
    script = _write_fake_acp_script(tmp_path / "fake_stdout_close_wait_stdin.py", f"""\
        #!{sys.executable}
        import json, os, sys
        sid = "stdout-eof-s1"
        closed_out = False
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "done"}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
                if not closed_out:
                    closed_out = True
                    try:
                        sys.stdout.flush()
                        sys.stdout.close()
                    except Exception:
                        pass
                    try:
                        os.close(1)
                    except OSError:
                        pass
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(script)])
    clock = FakeClock(37000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    proc1 = None
    try:
        r1 = manager.run({"prompt": "work", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        proc1 = owner1.rpc.proc
        _wait_settled(owner1, "t1", timeout=5.0)
        deadline = time.monotonic() + 3.0
        while not owner1.closed and time.monotonic() < deadline:
            time.sleep(0.02)
        assert owner1.closed is True
        assert proc1.poll() is None

        # Before idle threshold: still alive.
        assert manager.tick() == 0
        assert proc1.poll() is None

        # Past idle threshold: tick() closes stdin -> child unblocks and exits rc=0!
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert proc1.poll() == 0
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
    finally:
        manager.close(timeout=3.0)
        if proc1 is not None and proc1.poll() is None:
            proc1.terminate()
            proc1.wait(timeout=3.0)


def test_owner_guard_rejection_and_unknown_notifications_do_not_reset_idle_timer(tmp_path):
    """P2-2 + Sec 6: owner_guard rejection and unknown/heartbeat notifications must NOT reset last_activity."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(38000.0)
    reg = FakeRegistry()
    reject = {"on": True}

    def guard(_owner):
        if reject["on"]:
            raise ProtocolError("agy_proxy_changed", "Wait for its process to exit")

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        owner_guard=guard, monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        owner = manager.owners[sid]
        completed_at = owner.last_activity

        # Advance to 29m50s; heartbeat notification + rejected owner_guard retry must NOT reset idle timer.
        clock.advance(1790.0)
        owner.event("session/heartbeat", {"ts": clock.now})
        res = manager.run(
            {"prompt": "retry after proxy change", "resume_session_id": sid, "background": True, "message_id": "m-g"},
            {}, task_id="t-g", cwd=str(tmp_path),
        )
        assert res["ok"] is False
        assert res["error_code"] == "agy_proxy_changed"
        assert owner.last_activity == completed_at

        # 10s later (exact 30m since completion): reclaimed on schedule!
        clock.advance(10.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
    finally:
        manager.close()


def test_post_close_refuses_new_run_and_runtime_service_shutdown_clears_controller(monkeypatch, tmp_path):
    """P1-6 + P2-1: close() refuses late run() calls, RuntimeService shutdown clears controller,
    and _lookup_agy_persisted_cwd handles concurrent eviction without KeyError."""
    from python_core.shared.service.runtime_service import RuntimeService
    from python_core.shared.storage import AppConfigStore, SessionStore

    clock = FakeClock(39000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    active_sid, _ = _start_busy(manager, tmp_path, 1)
    idle_sid = _start_and_complete(manager, tmp_path, 2)
    idle_rpc = manager.owners[idle_sid].rpc

    # Wire into RuntimeService and verify lookup + shutdown hook.
    monkeypatch.setenv("FLOPS_AGY_ACP_STATE_DIR", str(tmp_path / "state"))
    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    service._agy_sessions = manager

    # Lookup works for live owner and gracefully falls back to ledger when owner is absent.
    assert service._lookup_agy_persisted_cwd(active_sid) == str(tmp_path)
    assert service._lookup_agy_persisted_cwd("nonexistent-evicted-sid") == ""

    # Shutdown closes idle owners, clears service._agy_sessions, and refuses late runs!
    service.stop_executor_presence_loop()
    assert service._agy_sessions is None
    assert idle_rpc.returncode == 0
    assert idle_sid not in manager.owners

    # Late run directly on closed manager (even when ledger stayed open for active_sid) is refused!
    late = manager.run({"prompt": "too late", "background": True}, {}, task_id="t-late", cwd=str(tmp_path))
    assert late["ok"] is False
    assert late["error_code"] == "agy_controller_stopped"
    assert late["delivery"]["status"] == "not_delivered"

    # Late _agy_controller call on stopped RuntimeService is also refused!
    from python_core.executor.codex_app_server import ProtocolError
    with pytest.raises(ProtocolError) as exc_info:
        service._agy_controller("agy")
    assert exc_info.value.code == "agy_controller_stopped"
    manager.ledger.close()


def test_sync_mode_timeout_returns_delivery_unknown_and_protects_active_owner(tmp_path):
    """P2-5: sync FutureTimeoutError on Python 3.10 returns agy_delivery_unknown (sent=True)
    and keeps the still-running owner protected from idle reclamation."""
    clock = FakeClock(40000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        res = manager.run(
            {"prompt": "slow sync", "background": False, "timeout_seconds": 0.05, "message_id": "m-sync"},
            {}, task_id="t-sync", cwd=str(tmp_path),
        )
        assert res["ok"] is False
        assert res["error_code"] == "agy_delivery_unknown"
        assert res["delivery"]["status"] == "unknown"

        # Underlying turn is still active -> must NOT be idle-reclaimed.
        sid = next(iter(manager.owners))
        owner = manager.owners[sid]
        clock.advance(7200.0)
        assert manager.tick() == 0
        assert sid in manager.owners

        # Once the RPC finally resolves, idle clock starts and subsequent 30m reclaims it.
        owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "late sync"}}})
        owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner, "t-sync")
        assert manager.tick() == 0
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
    finally:
        manager.close()


def test_real_monitor_thread_reclaims_idle_session_concurrently_with_run_and_close(tmp_path):
    """Exercise the real background _monitor_thread (monitor=True) concurrently with run() and close()."""
    clock = FakeClock(41000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=True, monitor_interval_seconds=0.05, monotonic=clock,
    )
    try:
        assert manager._monitor_thread.is_alive()
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)

        deadline = time.monotonic() + 3.0
        while sid in manager.owners and time.monotonic() < deadline:
            time.sleep(0.02)
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
    finally:
        manager.close()
        assert not manager._monitor_thread.is_alive()


def test_windows_process_tree_and_writer_identity_paths(monkeypatch, tmp_path):
    """Verify Windows code paths never mutate global os.name, never call POSIX os.killpg/ps,
    handle missing proc.pid without AttributeError, and handle dead/alive PIDs safely."""
    from python_core.executor import agy_sessions, bg_task_registry

    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)
    monkeypatch.setattr(agy_sessions, "_is_windows", lambda: True)

    # 1) _writer_identity on Windows: dead PID -> None; live PID -> unobservable (fail closed).
    monkeypatch.setattr(bg_task_registry, "_pid_alive", lambda pid: pid == 12345)
    assert agy_sessions._writer_identity(99999) is None
    assert agy_sessions._writer_identity(12345) == {"pid": 12345, "unobservable": True}

    # 2) Acp.process_tree_alive on Windows: uses psutil without os.killpg and handles missing pid fail-closed.
    class EmptyPsutil:
        @staticmethod
        def process_iter(_attrs):
            return []

    monkeypatch.setitem(sys.modules, "psutil", EmptyPsutil)

    fake_acp = agy_acp.Acp.__new__(agy_acp.Acp)
    fake_acp.executable = r"C:\Program Files (x86)\Antigravity\agy.exe"
    fake_acp._tree_confirmed_dead = False
    fake_acp._pgid = None
    fake_acp._spawn_started_at = 1000.0
    fake_acp._parent_reaped_at = None

    class DummyProc:
        def __init__(self, rc, pid=54321):
            self.rc = rc
            self.pid = pid
        def poll(self):
            return self.rc

    class NoPidProc:
        def poll(self):
            return 0

    fake_acp.proc = DummyProc(None)
    assert fake_acp.process_tree_alive() is True
    # Missing .pid must fail closed (True) without raising AttributeError!
    fake_acp.proc = NoPidProc()
    assert fake_acp.process_tree_alive() is True
    assert fake_acp._tree_confirmed_dead is False
    # Valid exited proc with no surviving descendants -> False!
    fake_acp.proc = DummyProc(0)
    assert fake_acp.process_tree_alive() is False
    assert fake_acp._tree_confirmed_dead is True


# ── 9. Round-2 independent review fixes (P0-A/B, P1-A/B/C/D, P2-A/B, stress) ─


def test_concurrent_same_message_id_dedup_new_session_and_live_session(tmp_path):
    """P0-A: concurrent run() calls with identical message_id must strictly deduplicate
    both on sid=='' (new session) and on an existing live sid, sending only ONE prompt."""
    clock = FakeClock(50000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []
    entered_new = threading.Event()
    release_new = threading.Event()
    guard_entered = threading.Event()
    release_guard = threading.Event()
    guard_armed = {"on": False}

    class GatedNewAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            created.append(self)

        def call(self, method, params, *, timeout=20):
            if method == "session/new":
                entered_new.set()
                assert release_new.wait(timeout=5.0)
            return super().call(method, params, timeout=timeout)

    def guard(_owner):
        if guard_armed["on"]:
            guard_armed["on"] = False
            guard_entered.set()
            assert release_guard.wait(timeout=5.0)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=GatedNewAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        owner_guard=guard, monitor=False, monotonic=clock,
    )
    try:
        ctx = {"user_id": "u1", "conversation_id": "conv-dup", "device_id": "d1"}

        # Part A: concurrent identical message_id for NEW session (sid == "").
        with ThreadPoolExecutor(max_workers=3) as pool:
            f1 = pool.submit(
                manager.run,
                {"prompt": "hello once", "background": True, "message_id": "dup-new"},
                ctx, task_id="t-new-1", cwd=str(tmp_path),
            )
            assert entered_new.wait(timeout=3.0)
            f2 = pool.submit(
                manager.run,
                {"prompt": "hello once", "background": True, "message_id": "dup-new"},
                ctx, task_id="t-new-2", cwd=str(tmp_path),
            )
            f_conflict = pool.submit(
                manager.run,
                {"prompt": "different prompt", "background": True, "message_id": "dup-new"},
                ctx, task_id="t-new-3", cwd=str(tmp_path),
            )
            time.sleep(0.05)
            release_new.set()
            r1 = f1.result(timeout=5.0)
            r2 = f2.result(timeout=5.0)
            r_conflict = f_conflict.result(timeout=5.0)

        assert len(created) == 1
        assert created[0].methods.count("session/prompt") == 1
        assert r1["ok"] is True and not r1.get("deduplicated")
        assert r2["ok"] is True and r2.get("deduplicated") is True
        assert r2["session_id"] == r1["session_id"]
        assert r2["task_id"] == r1["task_id"]
        assert r_conflict["ok"] is False
        assert r_conflict["error_code"] == "message_id_conflict"

        sid = r1["session_id"]
        owner = manager.owners[sid]
        owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ans1"}}})
        owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner, "t-new-1")

        # Part B: concurrent identical message_id on existing LIVE session.
        guard_armed["on"] = True
        with ThreadPoolExecutor(max_workers=2) as pool:
            f3 = pool.submit(
                manager.run,
                {"prompt": "follow up once", "resume_session_id": sid, "background": True, "message_id": "dup-live"},
                ctx, task_id="t-live-1", cwd=str(tmp_path),
            )
            assert guard_entered.wait(timeout=3.0)
            f4 = pool.submit(
                manager.run,
                {"prompt": "follow up once", "resume_session_id": sid, "background": True, "message_id": "dup-live"},
                ctx, task_id="t-live-2", cwd=str(tmp_path),
            )
            time.sleep(0.05)
            release_guard.set()
            r3 = f3.result(timeout=5.0)
            r4 = f4.result(timeout=5.0)

        assert len(created) == 1
        assert owner.rpc.methods.count("session/prompt") == 2  # only 1 new prompt for dup-live
        assert r3["ok"] is True and not r3.get("deduplicated")
        assert r4["ok"] is True and r4.get("deduplicated") is True
        assert r4["task_id"] == r3["task_id"]
    finally:
        release_new.set()
        release_guard.set()
        manager.close()


def test_startup_cancel_does_not_kill_new_owner_already_reused_by_concurrent_request(monkeypatch, tmp_path):
    """P0-B: if Request A publishes a newly resumed owner and Request B already adopts/submits on it,
    cancelling Request A before its seal checkpoint MUST NOT close or evict the shared owner."""
    from python_core.executor import agy_sessions
    from python_core.executor.running_agent_sessions import RunningAgentSessions

    clock = FakeClock(51000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    tracker = RunningAgentSessions()
    scope = ("https://example.invalid", "p0b-owner")
    paused_after_publish = threading.Event()
    resume_a = threading.Event()
    orig_read_title = agy_sessions.read_explicit_title
    hook_state = {"armed": False, "first": True}

    def hooked_read_title(kind, session_id):
        if hook_state["armed"] and hook_state["first"]:
            hook_state["first"] = False
            paused_after_publish.set()
            assert resume_a.wait(timeout=5.0)
        return orig_read_title(kind, session_id)

    monkeypatch.setattr(agy_sessions, "read_explicit_title", hooked_read_title)
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners

        hook_state["armed"] = True
        with ThreadPoolExecutor(max_workers=2) as pool:
            fut_a = pool.submit(
                tracker.run,
                manager.registry, scope, "agy", "t-a", False,
                lambda: manager.run(
                    {"prompt": "from A", "resume_session_id": sid, "background": True, "message_id": "m-a"},
                    {}, task_id="t-a", cwd=str(tmp_path),
                ),
                lambda: {"cancelled": True},
            )
            assert paused_after_publish.wait(timeout=3.0)

            # Request A has published new_owner into manager.owners[sid].
            shared_owner = manager.owners[sid]
            assert shared_owner.inflight_runs == 1

            # Request B arrives concurrently, adopts shared_owner, and submits an active prompt!
            res_b = manager.run(
                {"prompt": "from B", "resume_session_id": sid, "background": True, "message_id": "m-b"},
                {}, task_id="t-b", cwd=str(tmp_path),
            )
            assert res_b["ok"] is True
            assert manager.owners[sid] is shared_owner
            assert "t-b" in shared_owner.active_subs

            # Now cancel Request A and let it proceed to startup_checkpoint(seal=True, cleanup=...).
            [row] = tracker.snapshot(manager.registry, scope, "agy")
            tracker.interrupt(manager.registry, scope, "agy", row["id"], lambda: True)
            resume_a.set()
            assert fut_a.result(timeout=5.0) == {"cancelled": True}

        # Shared owner MUST still be alive, untouched, and Request B MUST finish cleanly!
        assert manager.owners.get(sid) is shared_owner
        assert shared_owner.detached is False
        assert shared_owner.closed is False
        assert shared_owner.rpc.close_calls == 0
        shared_owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "B succeeded"}}})
        shared_owner.rpc.pending[max(shared_owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(shared_owner, "t-b")
        assert reg.completed[-1][0] == "t-b"
        assert reg.completed[-1][1]["result_text"] == "B succeeded"
    finally:
        resume_a.set()
        manager.close()


def test_failed_resume_and_initialize_do_not_wipe_historical_view_rounds(tmp_path):
    """P1-A: failed session/resume or initialize (including late connection/closed on temporary/preexisting rpc)
    MUST NOT overwrite historical rounds in ledger view:{sid}."""
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(52000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []

    class FailingInitAndResumeAcp(ControllableAcp):
        def call(self, method, params, *, timeout=20):
            if method == "session/resume" and len(created) == 2:
                raise ProtocolError("agy_delivery_unknown", "resume failed", sent=True, rpc_id=9)
            return super().call(method, params, timeout=timeout)

    def factory(exe, cwd, on_event, *, env):
        idx = len(created) + 1
        rpc = FailingInitAndResumeAcp(exe, cwd, on_event, env=env, close_exits=(idx != 3))
        created.append(rpc)
        if idx == 3:
            exc = ProtocolError("agy_delivery_unknown", "initialize timed out", sent=True, rpc_id=1)
            setattr(exc, "unclosed_rpc", rpc)
            raise exc
        return rpc

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=0.1,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1, text="historical round 1 answer")
        clock.advance(1800.0)
        assert manager.tick() == 1
        view_orig = manager.ledger.get("view:" + sid)
        assert len(view_orig["rounds"]) == 1
        assert view_orig["rounds"][0]["blocks"][0]["content"] == "historical round 1 answer"

        # Failure #1: session/resume fails; close_idle emits connection/closed on temporary _Owner.
        res1 = manager.run(
            {"prompt": "try resume 1", "resume_session_id": sid, "background": True, "message_id": "m-r1"},
            {}, task_id="t-r1", cwd=str(tmp_path),
        )
        assert res1["ok"] is False
        view_after_1 = manager.ledger.get("view:" + sid)
        assert len(view_after_1["rounds"]) == 1
        assert view_after_1["rounds"][0]["blocks"][0]["content"] == "historical round 1 answer"

        # Failure #2: initialize fails with unclosed_rpc -> retained via _preexisting_rpc;
        # verify on_event was rebound to the retaining owner and late connection/closed does NOT wipe view!
        res2 = manager.run(
            {"prompt": "try resume 2", "resume_session_id": sid, "background": True, "message_id": "m-r2"},
            {}, task_id="t-r2", cwd=str(tmp_path),
        )
        assert res2["ok"] is False
        retaining_owner = manager.owners[sid]
        assert created[2].on_event == retaining_owner.event
        created[2].finish_exit(1)
        assert retaining_owner.closed is True

        view_after_2 = manager.ledger.get("view:" + sid)
        assert len(view_after_2["rounds"]) == 1
        assert view_after_2["rounds"][0]["blocks"][0]["content"] == "historical round 1 answer"
    finally:
        manager.close()


def test_owner_init_ledger_failure_closes_rpc_and_preexisting_rpc_ledger_failure_unblocks_starting(tmp_path):
    """P1-B: SQLite failure inside _Owner.__init__ MUST close the newly spawned rpc (no leak),
    and SQLite failure during _preexisting_rpc retention MUST still clear _starting and unblock callers."""
    import sqlite3
    from python_core.executor.codex_app_server import ProtocolError

    clock = FakeClock(53000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []
    mode = {"fail_init_with_unclosed_rpc": False}

    def factory(exe, cwd, on_event, *, env):
        rpc = ControllableAcp(exe, cwd, on_event, env=env, close_exits=(not mode["fail_init_with_unclosed_rpc"]))
        created.append(rpc)
        if mode["fail_init_with_unclosed_rpc"]:
            exc = ProtocolError("agy_delivery_unknown", "init hung", sent=True, rpc_id=1)
            setattr(exc, "unclosed_rpc", rpc)
            raise exc
        return rpc

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=factory,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, close_timeout_seconds=0.1,
    )
    try:
        # Part A: ledger.put fails inside _Owner.__init__ AFTER session/new succeeded.
        orig_put = manager.ledger.put
        fail_session_put = {"armed": True}

        def flaky_put(k, v):
            if fail_session_put["armed"] and k.startswith("session:"):
                fail_session_put["armed"] = False
                raise sqlite3.OperationalError("database is locked")
            return orig_put(k, v)

        manager.ledger.put = flaky_put  # type: ignore[assignment]
        r_fail = manager.run({"prompt": "fail db", "background": True, "message_id": "m-db1"}, {}, task_id="t-db1", cwd=str(tmp_path))
        assert r_fail["ok"] is False
        assert len(created) == 1
        assert created[0].close_calls == 1
        assert created[0].returncode == 0
        assert manager.owners == {}
        assert manager._starting == {}
        assert manager._inflight_spawns == 0

        # Restore ledger, create a healthy session and idle-reclaim it.
        manager.ledger.put = orig_put  # type: ignore[assignment]
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1

        # Part B: initialize fails with unclosed_rpc AND ledger.put raises during _preexisting_rpc retention!
        mode["fail_init_with_unclosed_rpc"] = True
        fail_session_put["armed"] = True
        manager.ledger.put = flaky_put  # type: ignore[assignment]
        r_pre = manager.run(
            {"prompt": "init fail + db lock", "resume_session_id": sid, "background": True, "message_id": "m-pre1"},
            {}, task_id="t-pre1", cwd=str(tmp_path),
        )
        assert r_pre["ok"] is False
        # _starting MUST be cleared (no permanent deadlock!), and owner MUST still be retained!
        assert sid not in manager._starting
        assert manager._inflight_spawns == 0
        assert sid in manager.owners
        assert manager.owners[sid].close_timed_out is True

        # Subsequent resume immediately fails fast with agy_writer_exiting (does NOT deadlock on _starting).
        manager.ledger.put = orig_put  # type: ignore[assignment]
        mode["fail_init_with_unclosed_rpc"] = False
        r_blocked = manager.run(
            {"prompt": "still exiting", "resume_session_id": sid, "background": True, "message_id": "m-pre2"},
            {}, task_id="t-pre2", cwd=str(tmp_path),
        )
        assert r_blocked["ok"] is False
        assert r_blocked["error_code"] == "agy_writer_exiting"

        # Once unclosed_rpc exits, tick() reaps it and resume succeeds!
        created[-1].finish_exit(0)
        assert manager.tick() == 1
        r_ok = manager.run(
            {"prompt": "recovered", "resume_session_id": sid, "background": True, "message_id": "m-pre3"},
            {}, task_id="t-pre3", cwd=str(tmp_path),
        )
        assert r_ok["ok"] is True
    finally:
        manager.close()


def test_new_session_lockfree_spawn_concurrent_with_close_does_not_close_ledger_early_or_leak(tmp_path):
    """P1-C: concurrent close() during lock-free sid=='' spawn MUST NOT close ledger early
    (no sqlite3.ProgrammingError) and MUST cleanly close the spawned writer."""
    clock = FakeClock(54000.0)
    reg = FakeRegistry()
    entered_new = threading.Event()
    release_new = threading.Event()
    created: list[ControllableAcp] = []

    class SlowNewAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            created.append(self)

        def call(self, method, params, *, timeout=20):
            if method == "session/new":
                entered_new.set()
                assert release_new.wait(timeout=5.0)
            return super().call(method, params, timeout=timeout)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=SlowNewAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_run = pool.submit(
                manager.run,
                {"prompt": "new during shutdown", "background": True, "message_id": "m-shut"},
                {}, task_id="t-shut", cwd=str(tmp_path),
            )
            assert entered_new.wait(timeout=3.0)
            assert manager._inflight_spawns == 1

            # close() runs while sid=="" spawn is in progress (with short timeout so it returns before spawn ends).
            manager.close(timeout=0.05, close_ledger=True)
            # Ledger MUST still be usable because _inflight_spawns == 1!
            release_new.set()
            res = f_run.result(timeout=5.0)

        assert res["ok"] is False
        assert res["error_code"] == "agy_controller_stopped"
        assert len(created) == 1
        assert created[0].close_calls == 1
        assert created[0].returncode == 0
        assert manager.owners == {}
        assert manager._inflight_spawns == 0
        # Calling close() again now that spawns are idle cleanly closes ledger.
        manager.close(timeout=0.5, close_ledger=True)
    finally:
        release_new.set()
        manager.close()


def test_same_pgid_user_background_server_does_not_block_idle_reclaim_or_resume_and_is_never_killed(monkeypatch, tmp_path):
    """P1-D: a user background server (non-worker process) in the SAME PGID holding stdout
    MUST NOT block healthy idle reclamation or post-crash resume, and MUST NEVER be killed."""
    release_file = tmp_path / "release_dev_server"
    dev_pid_file = tmp_path / "dev_server.pid"
    dev_server_script = _write_fake_acp_script(tmp_path / "user_dev_server.py", f"""\
        #!{sys.executable}
        import os, pathlib, time
        pathlib.Path({str(dev_pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
        release = pathlib.Path({str(release_file)!r})
        while not release.exists():
            time.sleep(0.05)
    """)
    parent_script = _write_fake_acp_script(tmp_path / "parent_with_dev_server.py", f"""\
        #!{sys.executable}
        import json, pathlib, subprocess, sys
        release = pathlib.Path({str(release_file)!r})
        sid = "user-bg-s1"
        for raw in sys.stdin:
            req = json.loads(raw)
            m = req.get("method")
            rid = req.get("id")
            if m == "initialize":
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{}}}}), flush=True)
            elif m in ("session/new", "session/resume"):
                if req.get("params", {{}}).get("sessionId"):
                    sid = req["params"]["sessionId"]
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"sessionId": sid}}}}), flush=True)
            elif m == "session/prompt":
                txt = req["params"]["prompt"][0]["text"]
                if txt == "start dev server":
                    # User background command (no 'acp --worker' args), inheriting stdout (not stdin).
                    subprocess.Popen([sys.executable, {str(dev_server_script)!r}, "--serve"], stdin=subprocess.DEVNULL)
                print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "reply-" + txt}}}}}}}}), flush=True)
                print(json.dumps({{"jsonrpc": "2.0", "id": rid, "result": {{"stopReason": "end_turn"}}}}), flush=True)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(parent_script)])
    clock = FakeClock(55000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(parent_script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    dev_pid = 0
    try:
        # Part A: healthy idle reclaim succeeds while user dev server in SAME PGID keeps running!
        r1 = manager.run({"prompt": "start dev server", "background": True, "message_id": "m1"}, {}, task_id="t1", cwd=str(tmp_path))
        sid = r1["session_id"]
        owner1 = manager.owners[sid]
        _wait_settled(owner1, "t1", timeout=5.0)
        deadline = time.monotonic() + 3.0
        while not dev_pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        dev_pid = int(dev_pid_file.read_text(encoding="utf-8").strip())

        clock.advance(1800.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert owner1.rpc.poll() == 0
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
        # User dev server was NEVER killed!
        assert _pid_is_alive(dev_pid) is True

        # Resume succeeds cleanly while user dev server is still running!
        r2 = manager.run(
            {"prompt": "round 2", "resume_session_id": sid, "background": True, "message_id": "m2"},
            {}, task_id="t2", cwd=str(tmp_path),
        )
        assert r2["ok"] is True
        assert r2["turn_sequence"] == 2
        owner2 = manager.owners[sid]
        _wait_settled(owner2, "t2", timeout=5.0)
        assert _pid_is_alive(dev_pid) is True

        # Part B: parent force-killed while a new user bg server in SAME PGID holds stdout ->
        # dead parent is aborted without writing to dead stdin, user server is NOT killed, and resume succeeds!
        dev_pid_file.unlink()
        r3 = manager.run(
            {"prompt": "start dev server", "resume_session_id": sid, "background": True, "message_id": "m3"},
            {}, task_id="t3", cwd=str(tmp_path),
        )
        assert r3["ok"] is True
        _wait_settled(owner2, "t3", timeout=5.0)
        deadline = time.monotonic() + 3.0
        while not dev_pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        dev_pid_2 = int(dev_pid_file.read_text(encoding="utf-8").strip())
        try:
            owner2.rpc.proc.kill()
            owner2.rpc.proc.wait(timeout=3.0)
            assert owner2.closed is False

            r4 = manager.run(
                {"prompt": "after crash", "resume_session_id": sid, "background": True, "message_id": "m4"},
                {}, task_id="t4", cwd=str(tmp_path),
            )
            assert r4["ok"] is True
            assert r4["turn_sequence"] == 4
            _wait_settled(manager.owners[sid], "t4", timeout=5.0)
            assert reg.completed[-1][1]["result_text"] == "reply-after crash"
            assert _pid_is_alive(dev_pid_2) is True
        finally:
            _terminate_pid(dev_pid_2)
    finally:
        release_file.write_text("done", encoding="utf-8")
        manager.close(timeout=3.0)
        if dev_pid > 0:
            _terminate_pid(dev_pid)


def test_worker_cmdline_matching_pgid_reuse_and_windows_psutil_detection(monkeypatch):
    """P1-D + P1-1 unit checks: spaces in paths (str & list), POSIX PGID reuse identity verification,
    Windows full descendant graph (grandchild + exited shim), and fail-closed on unobservable state."""
    # 1) _is_acp_worker_cmdline precision (including multi-space Windows & macOS install paths):
    assert agy_acp._is_acp_worker_cmdline(
        "/home/ubuntu/.local/bin/agy acp --worker --gemini_dir=.gemini --dangerously-skip-permissions",
        "/home/ubuntu/.local/bin/agy",
    ) is True
    assert agy_acp._is_acp_worker_cmdline(r"C:\Users\me\agy.exe acp --worker", r"C:\Users\me\agy.exe") is True
    assert agy_acp._is_acp_worker_cmdline(
        r"C:\Program Files (x86)\Antigravity\agy.exe acp --worker",
        r"C:\Program Files (x86)\Antigravity\agy.exe",
    ) is True
    assert agy_acp._is_acp_worker_cmdline(
        [r"C:\Program Files (x86)\Antigravity\agy.exe", "acp", "--worker"],
        r"C:\Program Files (x86)\Antigravity\agy.exe",
    ) is True
    assert agy_acp._is_acp_worker_cmdline(
        "/Users/John Doe/My Apps/agy acp --worker",
        "/Users/John Doe/My Apps/agy",
    ) is True
    assert agy_acp._is_acp_worker_cmdline(
        "/Users/John Doe/My Apps/agy --dangerously-skip-permissions acp --worker",
        "/Users/John Doe/My Apps/agy",
    ) is True
    assert agy_acp._is_acp_worker_cmdline("npm run dev", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("python3 -m http.server 8000", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("node dev_server.js --worker", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("bash -c 'echo acp --worker'", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("bash -c 'acp --worker'", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("bash -c 'agy acp --worker'", "agy") is False
    assert agy_acp._is_acp_worker_cmdline("echo agy acp --worker", "agy") is False

    # 2) POSIX PGID leader reuse identity verification (NEVER blindly treat p_pid == pgid as safe!):
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: False)

    class FakeProc:
        def __init__(self, pid, rc):
            self.pid = pid
            self._rc = rc
        def poll(self):
            return self._rc

    now = time.time()
    fake_rpc = agy_acp.Acp.__new__(agy_acp.Acp)
    fake_rpc.executable = "/Users/John Doe/My Apps/agy"
    fake_rpc.proc = FakeProc(42424, 0)
    fake_rpc._owner_uid = 1000
    fake_rpc._pgid = 42424
    fake_rpc._spawn_started_at = now - 60.0
    fake_rpc._parent_reaped_at = now - 10.0
    fake_rpc._parent_proc_starttime = None
    fake_rpc._tree_confirmed_dead = False

    class FakeCompleted:
        def __init__(self, rc, stdout):
            self.returncode = rc
            self.stdout = stdout

    # 2a) Confirmed post-reap reused leader (pid=42424, etime=00:01) + its OWN child worker (ppid=42424)
    #     + different-UID worker + user dev server -> NOT our worker -> returns False (no false lock!).
    monkeypatch.setattr(
        agy_acp.subprocess, "run",
        lambda *a, **kw: FakeCompleted(
            0,
            "42424 1 42424 1000 00:01 /Users/John Doe/My Apps/agy acp --process-per-session --stdio\n"
            "42499 42424 42424 1000 00:01 /Users/John Doe/My Apps/agy acp --worker\n"
            "42425 1 42424 9999 00:05 /Users/John Doe/My Apps/agy acp --worker\n"
            "42426 1 42424 1000 00:40 npm run dev\n",
        ),
    )
    assert fake_rpc._posix_worker_alive_in_pgid(42424) is False

    # 2b) Reused leader exists (pid=42424, etime=00:01), BUT an orphaned worker (ppid=1, NOT descending
    #     from 42424!) still runs in pgid=42424 -> MUST fail closed (True), never blindly ignore!
    monkeypatch.setattr(
        agy_acp.subprocess, "run",
        lambda *a, **kw: FakeCompleted(
            0,
            "42424 1 42424 1000 00:01 /bin/sleep 60\n"
            "42499 1 42424 1000 00:45 /Users/John Doe/My Apps/agy acp --worker\n",
        ),
    )
    assert fake_rpc._posix_worker_alive_in_pgid(42424) is True

    # 2c) Leader pid=42424 has etime=00:55 (started BEFORE parent_reaped_at -> NOT confirmed post-reap reuse)
    #     -> MUST fail closed (True)!
    monkeypatch.setattr(
        agy_acp.subprocess, "run",
        lambda *a, **kw: FakeCompleted(
            0,
            "42424 1 42424 1000 00:55 /Users/John Doe/My Apps/agy acp --process-per-session --stdio\n"
            "42499 42424 42424 1000 00:55 /Users/John Doe/My Apps/agy acp --worker\n",
        ),
    )
    assert fake_rpc._posix_worker_alive_in_pgid(42424) is True

    # 2d) Real surviving orphaned worker with spaces in install path -> returns True!
    monkeypatch.setattr(
        agy_acp.subprocess, "run",
        lambda *a, **kw: FakeCompleted(
            0,
            "42425 1 42424 1000 00:40 /Users/John Doe/My Apps/agy acp --worker --gemini_dir=.gemini\n",
        ),
    )
    assert fake_rpc._posix_worker_alive_in_pgid(42424) is True

    # 2e) ps failure fails closed (returns True).
    monkeypatch.setattr(agy_acp.subprocess, "run", lambda *a, **kw: FakeCompleted(1, ""))
    assert fake_rpc._posix_worker_alive_in_pgid(42424) is True

    # 3) Windows psutil full descendant graph, spaces in path, shim exit, and fail-closed checks
    #    (using _is_windows patch — NEVER mutating global os.name!):
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)

    class FakePsProc:
        def __init__(self, info):
            self.info = info

    win_procs: list[FakePsProc] = []
    iter_error = {"exc": None}

    class FakePsutil:
        @staticmethod
        def process_iter(_attrs):
            if iter_error["exc"] is not None:
                raise iter_error["exc"]
            return list(win_procs)

    monkeypatch.setitem(sys.modules, "psutil", FakePsutil)
    win_exe = r"C:\Program Files (x86)\Antigravity\agy.exe"
    fake_rpc.executable = win_exe
    fake_rpc.proc = FakeProc(5555, 0)
    fake_rpc._spawn_started_at = 1000.0
    fake_rpc._parent_reaped_at = 1010.0
    fake_rpc._pgid = None
    fake_rpc._windows_seed_pids = {5555: 1000.0}
    fake_rpc._tree_confirmed_dead = False

    # 3a) Multi-hop grandchild via cmd.exe with spaces in install path -> returns True!
    win_procs[:] = [
        FakePsProc({"pid": 5556, "ppid": 5555, "create_time": 1000.2, "cmdline": ["cmd.exe", "/c", win_exe]}),
        FakePsProc({"pid": 5557, "ppid": 5556, "create_time": 1000.5, "cmdline": [win_exe, "acp", "--worker"]}),
    ]
    assert fake_rpc.process_tree_alive() is True
    assert fake_rpc._tree_confirmed_dead is False

    # 3b) Intermediate cmd.exe (5556) exits while grandchild worker (5557) stays alive -> STILL True via seed PIDs!
    win_procs[:] = [
        FakePsProc({"pid": 5557, "ppid": 5556, "create_time": 1000.5, "cmdline": [win_exe, "acp", "--worker"]}),
    ]
    assert fake_rpc.process_tree_alive() is True

    # 3c) Live descendant with cmdline=None (AccessDenied) -> fails closed (True)!
    fake_rpc._windows_seed_pids = {5555: 1000.0}
    win_procs[:] = [
        FakePsProc({"pid": 5560, "ppid": 5555, "create_time": 1000.5, "cmdline": None}),
    ]
    assert fake_rpc.process_tree_alive() is True

    # 3d) psutil.process_iter error -> fails closed (True)!
    iter_error["exc"] = RuntimeError("access denied")
    assert fake_rpc.process_tree_alive() is True
    iter_error["exc"] = None

    # 3e) Only a user dev server child or pre-spawn recycled PID -> process_tree_alive() returns False!
    fake_rpc._windows_seed_pids = {5555: 1000.0}
    win_procs[:] = [
        FakePsProc({"pid": 5561, "ppid": 5555, "create_time": 1000.5, "cmdline": ["node.exe", "dev.js"]}),
        FakePsProc({"pid": 5562, "ppid": 5555, "create_time": 900.0, "cmdline": [win_exe, "acp", "--worker"]}),
    ]
    assert fake_rpc.process_tree_alive() is False
    assert fake_rpc._tree_confirmed_dead is True


def test_restart_recovery_of_cleanly_completed_unpersisted_task_preserves_exit_code_zero_and_retries(tmp_path):
    """P2-A: pre-restart completed background task (completion_persisted=False, no 'recovery' key)
    must preserve exit_code=0 and result_text, and retry via register_managed+complete_managed on tick()."""
    clock = FakeClock(56000.0)
    state_dir = tmp_path / "state"
    reg1 = FakeRegistry(persist_ok=False)
    first = AgySessions(
        "agy", reg1, state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    _start_and_complete(first, tmp_path, 1, text="cleanly finished before restart")
    assert reg1.completed == []
    first.ledger.close()

    # Restart with outbox still failing initially; must queue with needs_register=True!
    reg2 = FakeRegistry(persist_ok=False)
    recovered = AgySessions(
        "agy", reg2, state_dir, env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: None,
        monitor=False, monotonic=clock,
    )
    try:
        assert reg2.completed == []
        reg2.persist_ok = True
        recovered.tick()
        assert len(reg2.completed) == 1
        tid, fields, rc = reg2.completed[0]
        assert tid == "t-1"
        assert rc == 0
        assert fields["result_text"] == "cleanly finished before restart"
        assert fields["result_state"] == "ok"
        assert fields["execution_status"] == "completed"
        assert any(r["task_id"] == "t-1" and r["emit_started"] is False for r in reg2.registered)

        # Idempotent: second tick must not duplicate.
        recovered.tick()
        assert len(reg2.completed) == 1
    finally:
        recovered.close()


def test_register_managed_failure_after_send_still_reports_accepted_and_settles_and_retries(tmp_path):
    """P2-B: if registry.register_managed raises AFTER rpc.send succeeded, run() must still return accepted
    (not misreport not_delivered), and settlement/tick() must register+complete cleanly once registry recovers."""
    clock = FakeClock(57000.0)
    reg = FakeRegistry()
    orig_reg = reg.register_managed
    reg_broken = {"on": True}

    def flaky_register(**kwargs):
        if reg_broken["on"]:
            raise RuntimeError("registry temporarily locked")
        return orig_reg(**kwargs)

    reg.register_managed = flaky_register  # type: ignore[assignment]
    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=ControllableAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        res = manager.run(
            {"prompt": "register fails", "background": True, "message_id": "m-regfail"},
            {"user_id": "u1", "conversation_id": "c-rf", "device_id": "d1"},
            task_id="t-rf",
            cwd=str(tmp_path),
        )
        assert res["ok"] is True
        assert res["delivery"]["status"] == "accepted"
        sid = res["session_id"]
        owner = manager.owners[sid]

        # Complete while registry is STILL failing -> settlement succeeds locally, queued for retry.
        owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "late registered reply"}}})
        owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner, "t-rf")
        assert owner.subs["t-rf"]["completion_persisted"] is False
        assert reg.completed == []

        # Registry recovers -> tick() registers (emit_started=False) and completes with exit_code=0!
        reg_broken["on"] = False
        manager.tick()
        assert len(reg.completed) == 1
        tid, fields, rc = reg.completed[0]
        assert tid == "t-rf"
        assert rc == 0
        assert fields["result_text"] == "late registered reply"
        assert any(r["task_id"] == "t-rf" and r["emit_started"] is False for r in reg.registered)
        assert owner.subs["t-rf"]["completion_persisted"] is True
    finally:
        manager.close()


def test_real_monitor_thread_multi_session_concurrent_stress(tmp_path):
    """Multi-session stress test with real monitor=True thread: 10 sessions dropping dynamically 10->8,
    concurrent resumes + new spawns + close(), strictly verifying max_concurrent_writers == 1 per sid."""
    clock = FakeClock(58000.0)
    reg = FakeRegistry()
    writer_lock = threading.Lock()
    active_by_sid: dict[str, int] = {}
    max_by_sid: dict[str, int] = {}

    class TrackedAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self._tracked_sid = ""

        def call(self, method, params, *, timeout=20):
            res, rid = super().call(method, params, timeout=timeout)
            sid = str(res.get("sessionId") or "")
            if sid:
                with writer_lock:
                    self._tracked_sid = sid
                    active_by_sid[sid] = active_by_sid.get(sid, 0) + 1
                    max_by_sid[sid] = max(max_by_sid.get(sid, 0), active_by_sid[sid])
            return res, rid

        def finish_exit(self, code: int = 0) -> None:
            with writer_lock:
                if self._tracked_sid:
                    active_by_sid[self._tracked_sid] = max(0, active_by_sid.get(self._tracked_sid, 1) - 1)
                    self._tracked_sid = ""
            super().finish_exit(code)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=TrackedAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=True, monitor_interval_seconds=0.02, monotonic=clock,
    )
    try:
        sids = []
        for i in range(10):
            sid = _start_and_complete(manager, tmp_path, i)
            sids.append(sid)
            clock.advance(1.0)
        assert manager.live_session_count() == 10

        # Advance past 5m for s0, s1 -> monitor thread dynamically reclaims 2 down to 8, then stops at 8!
        clock.now = 58001.0 + 300.0
        deadline = time.monotonic() + 3.0
        while len(manager.owners) > 8 and time.monotonic() < deadline:
            time.sleep(0.02)
        assert manager.live_session_count() == 8
        assert len(manager.owners) == 8
        assert sids[0] not in manager.owners and sids[1] not in manager.owners

        # Concurrently resume s0/s1 and submit on live s2..s5 while monitor thread ticks!
        def worker(idx: int) -> dict[str, Any]:
            target_sid = sids[idx]
            return manager.run(
                {"prompt": f"concurrent {idx}", "resume_session_id": target_sid, "background": True, "message_id": f"m-stress-{idx}"},
                {"user_id": "u1", "conversation_id": f"c-stress-{idx}", "device_id": "d1"},
                task_id=f"t-stress-{idx}",
                cwd=str(tmp_path),
            )

        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = [pool.submit(worker, i) for i in range(6)]
            results = [f.result(timeout=5.0) for f in futs]
        assert all(r["ok"] is True for r in results)

        # Complete all 6 stress turns.
        for i in range(6):
            owner = manager.owners[sids[i]]
            owner.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": f"ok-{i}"}}})
            owner.rpc.pending[max(owner.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
            _wait_settled(owner, f"t-stress-{i}")

        # Single-writer invariant strictly held for every single session!
        assert all(v == 1 for v in max_by_sid.values())
    finally:
        manager.close(timeout=3.0)
        assert not manager._monitor_thread.is_alive()


def test_acp_init_interrupt_uncertain_attaches_unclosed_rpc_and_retains_owner(monkeypatch, tmp_path):
    """P1-B (agy_acp): if Acp.__init__ startup_checkpoint fails with InterruptError('interrupt_uncertain')
    because the process refuses to exit, Acp.__init__ MUST attach unclosed_rpc so AgySessions retains it."""
    from python_core.executor import agy_acp, running_agent_sessions
    from python_core.executor.running_agent_sessions import RunningAgentSessions

    reply_file = tmp_path / "reply_stubborn_init"
    exit_file = tmp_path / "exit_stubborn_init"
    entered_init = tmp_path / "entered_init"
    script = _write_fake_acp_script(tmp_path / "stubborn_init_acp.py", f"""\
        #!{sys.executable}
        import json, pathlib, signal, sys, time
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        reply = pathlib.Path({str(reply_file)!r})
        ex = pathlib.Path({str(exit_file)!r})
        entered = pathlib.Path({str(entered_init)!r})
        for raw in sys.stdin:
            req = json.loads(raw)
            if req.get("method") == "initialize":
                entered.write_text("1", encoding="utf-8")
                while not reply.exists():
                    time.sleep(0.02)
                print(json.dumps({{"jsonrpc": "2.0", "id": req.get("id"), "result": {{}}}}), flush=True)
                break
        while not ex.exists():
            time.sleep(0.05)
    """)
    monkeypatch.setattr(agy_acp, "acp_argv", lambda _exe: [sys.executable, str(script)])
    monkeypatch.setattr(
        running_agent_sessions,
        "close_unused_writer",
        lambda _rpc: (_ for _ in ()).throw(running_agent_sessions.InterruptError("interrupt_uncertain")),
    )

    clock = FakeClock(59000.0)
    reg = FakeRegistry()
    manager = AgySessions(
        str(script), reg, tmp_path / "state", env=dict(os.environ),
        settings_updater=lambda: None, monitor=False, monotonic=clock,
    )
    tracker = RunningAgentSessions()
    scope = ("https://example.invalid", "p1b-init")
    sid = "stubborn-init-s1"
    manager.ledger.put("session:" + sid, {"writer_pid": 0, "cwd": str(tmp_path), "agy_control": True, "last_sequence": 1})
    proc = None
    try:
        def _do_run():
            return manager.run(
                {"prompt": "init interrupted", "resume_session_id": sid, "background": True, "message_id": "m-si"},
                {}, task_id="t-si", cwd=str(tmp_path),
            )

        with ThreadPoolExecutor(max_workers=2) as pool:
            fut = pool.submit(
                tracker.run, manager.registry, scope, "agy", "t-si", False,
                _do_run, lambda: {"cancelled": True},
            )
            deadline = time.monotonic() + 5.0
            while not entered_init.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            assert entered_init.exists()
            [row] = tracker.snapshot(manager.registry, scope, "agy")
            tracker.interrupt(manager.registry, scope, "agy", row["id"], lambda: True)
            # Release initialize reply while keeping subprocess alive via exit_file!
            reply_file.write_text("reply", encoding="utf-8")
            res = fut.result(timeout=5.0)
        assert res == {"cancelled": True}
        assert sid not in manager._starting
        assert manager._inflight_spawns == 0
        # Stubborn unexited process MUST be retained as close_timed_out owner & recorded in ledger!
        assert sid in manager.owners
        retained = manager.owners[sid]
        proc = retained.rpc.proc
        assert retained.close_timed_out is True
        assert proc.poll() is None
        assert manager.ledger.get("session:" + sid)["writer_pid"] == proc.pid

        # Subsequent resume MUST fail closed with agy_writer_exiting (no 2nd writer!).
        blocked = manager.run(
            {"prompt": "second try", "resume_session_id": sid, "background": True, "message_id": "m-si2"},
            {}, task_id="t-si2", cwd=str(tmp_path),
        )
        assert blocked["ok"] is False
        assert blocked["error_code"] == "agy_writer_exiting"

        # Once stubborn child exits, tick() reaps it cleanly!
        exit_file.write_text("done", encoding="utf-8")
        proc.wait(timeout=5.0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
    finally:
        reply_file.write_text("reply", encoding="utf-8")
        exit_file.write_text("done", encoding="utf-8")
        manager.close(timeout=3.0)
        if proc is not None and proc.poll() is None:
            proc.kill()
            proc.wait(timeout=2.0)


# ── 10. Round-3 independent review fixes (P0-1 direct cancel, P2-1 timeout) ─


def test_direct_startup_cancel_before_publish_and_in_owner_init_without_tracker_mask(monkeypatch, tmp_path):
    """P0-1: exercise _Owner.__init__ and pre-publish cancellation paths DIRECTLY (without
    RunningAgentSessions.run() masking NameError into StartupInterrupted) for both clean-exit
    and InterruptError('interrupt_uncertain') unexited-writer cases."""
    from python_core.executor import agy_sessions, running_agent_sessions
    from python_core.executor.codex_app_server import ProtocolError
    from python_core.executor.running_agent_sessions import InterruptError as LaunchInterruptError
    from python_core.executor.running_agent_sessions import Launch, StartupInterrupted

    clock = FakeClock(60000.0)
    reg = FakeRegistry()
    created: list[ControllableAcp] = []
    behavior = {"cancel_on_resume": False, "raise_on_resume": False, "close_exits": True}
    active_launch: list[Launch] = []

    class CancelHookAcp(ControllableAcp):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, close_exits=behavior["close_exits"], **kwargs)
            created.append(self)

        def call(self, method, params, *, timeout=20):
            if method == "session/resume":
                if behavior["cancel_on_resume"] and active_launch:
                    active_launch[0].startup_cancelled = True
                if behavior["raise_on_resume"]:
                    raise ProtocolError("agy_delivery_unknown", "resume failed mid-cancel", sent=True, rpc_id=9)
            return super().call(method, params, timeout=timeout)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=CancelHookAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock,
    )
    try:
        sid = _start_and_complete(manager, tmp_path, 1)
        clock.advance(1800.0)
        assert manager.tick() == 1
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Case A (pre-publish cancel, clean exit): MUST raise StartupInterrupted directly (NOT NameError!)
        # and MUST clear writer_pid = 0 so next resume succeeds!
        launch_a = Launch(("https://example.invalid", "u"), "agy", "t-ca", True)
        active_launch[:] = [launch_a]
        behavior.update(cancel_on_resume=True, raise_on_resume=False, close_exits=True)
        tok = running_agent_sessions._current.set(launch_a)
        try:
            with pytest.raises(StartupInterrupted):
                manager.run(
                    {"prompt": "cancel clean", "resume_session_id": sid, "background": True, "message_id": "m-ca"},
                    {}, task_id="t-ca", cwd=str(tmp_path),
                )
        finally:
            running_agent_sessions._current.reset(tok)
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0
        assert sid not in manager._starting

        # Verify next resume succeeds cleanly (no stale writer_pid!).
        behavior.update(cancel_on_resume=False, raise_on_resume=False, close_exits=True)
        ok1 = manager.run(
            {"prompt": "resume after clean cancel", "resume_session_id": sid, "background": True, "message_id": "m-ok1"},
            {}, task_id="t-ok1", cwd=str(tmp_path),
        )
        assert ok1["ok"] is True
        owner_ok1 = manager.owners[sid]
        owner_ok1.event("session/update", {"update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "ok1"}}})
        owner_ok1.rpc.pending[max(owner_ok1.rpc.pending)].set_result({"result": {"stopReason": "end_turn"}})
        _wait_settled(owner_ok1, "t-ok1")
        clock.advance(1800.0)
        assert manager.tick() == 1

        # Case B (pre-publish cancel, close_unused_writer raises InterruptError("interrupt_uncertain")):
        # MUST retain unclosed_owner in manager.owners[sid] with writer_pid recorded (NOT drop/leak it!).
        orig_close_unused = agy_sessions.close_unused_writer
        monkeypatch.setattr(
            agy_sessions,
            "close_unused_writer",
            lambda _rpc: (_ for _ in ()).throw(LaunchInterruptError("interrupt_uncertain")),
        )
        launch_b = Launch(("https://example.invalid", "u"), "agy", "t-cb", True)
        active_launch[:] = [launch_b]
        behavior.update(cancel_on_resume=True, raise_on_resume=False, close_exits=False)
        tok = running_agent_sessions._current.set(launch_b)
        try:
            res_b = manager.run(
                {"prompt": "cancel stuck", "resume_session_id": sid, "background": True, "message_id": "m-cb"},
                {}, task_id="t-cb", cwd=str(tmp_path),
            )
        finally:
            running_agent_sessions._current.reset(tok)
        assert res_b["ok"] is False
        assert res_b["error"] == "InterruptError"  # NOT NameError!
        assert sid in manager.owners
        stuck_b = manager.owners[sid]
        assert stuck_b.close_timed_out is True
        assert manager.ledger.get("session:" + sid)["writer_pid"] == stuck_b.rpc.pid
        assert sid not in manager._starting
        # Once stuck writer exits, tick() reaps it cleanly.
        stuck_b.rpc.finish_exit(0)
        assert manager.tick() == 1
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Case C (_Owner.__init__ exception + cancel, clean exit): MUST raise StartupInterrupted & clear writer_pid!
        monkeypatch.setattr(agy_sessions, "close_unused_writer", orig_close_unused)
        launch_c = Launch(("https://example.invalid", "u"), "agy", "t-cc", True)
        active_launch[:] = [launch_c]
        behavior.update(cancel_on_resume=True, raise_on_resume=True, close_exits=True)
        tok = running_agent_sessions._current.set(launch_c)
        try:
            with pytest.raises(StartupInterrupted):
                manager.run(
                    {"prompt": "init err + cancel", "resume_session_id": sid, "background": True, "message_id": "m-cc"},
                    {}, task_id="t-cc", cwd=str(tmp_path),
                )
        finally:
            running_agent_sessions._current.reset(tok)
        assert sid not in manager.owners
        assert manager.ledger.get("session:" + sid)["writer_pid"] == 0

        # Case D (_Owner.__init__ exception + cancel, unexited InterruptError): MUST retain unclosed_owner!
        monkeypatch.setattr(
            agy_sessions,
            "close_unused_writer",
            lambda _rpc: (_ for _ in ()).throw(LaunchInterruptError("interrupt_uncertain")),
        )
        launch_d = Launch(("https://example.invalid", "u"), "agy", "t-cd", True)
        active_launch[:] = [launch_d]
        behavior.update(cancel_on_resume=True, raise_on_resume=True, close_exits=False)
        tok = running_agent_sessions._current.set(launch_d)
        try:
            res_d = manager.run(
                {"prompt": "init err + stuck cancel", "resume_session_id": sid, "background": True, "message_id": "m-cd"},
                {}, task_id="t-cd", cwd=str(tmp_path),
            )
        finally:
            running_agent_sessions._current.reset(tok)
        assert res_d["ok"] is False
        assert res_d["error"] == "InterruptError"  # NOT NameError!
        assert sid in manager.owners
        assert manager.owners[sid].close_timed_out is True
        assert manager.ledger.get("session:" + sid)["writer_pid"] == manager.owners[sid].rpc.pid
        manager.owners[sid].rpc.finish_exit(0)
        assert manager.tick() == 1
    finally:
        manager.close()


def test_concurrent_dedup_wait_timeout_reports_delivery_unknown(tmp_path):
    """P2-1: when a concurrent duplicate message_id times out waiting for the leader, it MUST report
    error_code='agy_delivery_unknown' AND delivery.status='unknown' (NOT 'not_delivered')."""
    clock = FakeClock(61000.0)
    reg = FakeRegistry()
    entered_new = threading.Event()
    release_new = threading.Event()

    class SlowLeaderAcp(ControllableAcp):
        def call(self, method, params, *, timeout=20):
            if method == "session/new":
                entered_new.set()
                assert release_new.wait(timeout=5.0)
            return super().call(method, params, timeout=timeout)

    manager = AgySessions(
        "agy", reg, tmp_path / "state", env={}, factory=SlowLeaderAcp,
        settings_updater=lambda: None, writer_probe=lambda pid: _identity(pid),
        monitor=False, monotonic=clock, dedup_wait_seconds=0.1,
    )
    try:
        ctx = {"user_id": "u1", "conversation_id": "c-timeout", "device_id": "d1"}
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_leader = pool.submit(
                manager.run,
                {"prompt": "slow leader", "background": True, "message_id": "m-to"},
                ctx, task_id="t-to-1", cwd=str(tmp_path),
            )
            assert entered_new.wait(timeout=3.0)
            r_follower = manager.run(
                {"prompt": "slow leader", "background": True, "message_id": "m-to"},
                ctx, task_id="t-to-2", cwd=str(tmp_path),
            )
            release_new.set()
            r_leader = f_leader.result(timeout=5.0)

        assert r_leader["ok"] is True
        assert r_follower["ok"] is False
        assert r_follower["error_code"] == "agy_delivery_unknown"
        assert r_follower["delivery"]["status"] == "unknown"
    finally:
        release_new.set()
        manager.close()


# ── 11. Windows real-machine acceptance fixes (perf budget, shim frontend, lost lineage) ─


def test_windows_420_process_scan_avoids_unrelated_cmdline_reads_and_preserves_close_idle_budget(monkeypatch):
    """Windows acceptance #1:
    - On a 450-process host, _windows_worker_alive / _windows_refresh_lineage_snapshot MUST NOT
      call cmdline() or create_time() on unrelated non-descendant processes (avoiding ~6.7s stall).
    - In close_idle(timeout=...), the pre-close lineage snapshot runs BEFORE starting the timeout
      deadline so slow OS process-table latency never eats the stdin-EOF wait budget."""
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)

    unrelated_reads = {"cmdline": 0, "create_time": 0}
    descendant_reads = {"cmdline": 0, "create_time": 0}
    win_exe = r"C:\Program Files (x86)\Antigravity\agy.exe"

    class StrictProc:
        def __init__(self, pid, ppid, *, is_descendant=False, cmdline=None, ctime=1000.5):
            self.pid = pid
            self._ppid = ppid
            self._is_descendant = is_descendant
            self._cmdline = cmdline
            self._ctime = ctime
            self.info = {"pid": pid, "ppid": ppid}

        def ppid(self):
            return self._ppid

        def cmdline(self):
            if self._is_descendant:
                descendant_reads["cmdline"] += 1
            else:
                unrelated_reads["cmdline"] += 1
            return self._cmdline

        def create_time(self):
            if self._is_descendant:
                descendant_reads["create_time"] += 1
            else:
                unrelated_reads["create_time"] += 1
            return self._ctime

    # 450 unrelated background OS/user processes + 1 actual AGY worker child.
    procs_by_pid: dict[int, StrictProc] = {
        10000 + i: StrictProc(10000 + i, 4, is_descendant=False, cmdline=["chrome.exe"], ctime=999.0)
        for i in range(450)
    }
    procs_by_pid[5556] = StrictProc(5556, 5555, is_descendant=True, cmdline=[win_exe, "acp", "--worker"], ctime=1000.5)

    class FastPsutil:
        @staticmethod
        def _ppid_map():
            return {pid: p._ppid for pid, p in procs_by_pid.items()}

        @staticmethod
        def Process(pid):
            return procs_by_pid[pid]

    monkeypatch.setitem(sys.modules, "psutil", FastPsutil)

    class FakeProc:
        def __init__(self, pid, rc):
            self.pid = pid
            self._rc = rc
            self.stdin = None
            self.wait_timeouts: list[float] = []

        def poll(self):
            return self._rc

        def wait(self, timeout=None):
            self.wait_timeouts.append(float(timeout or 0.0))
            if timeout is not None and timeout < 0.15:
                raise subprocess.TimeoutExpired("agy", timeout)
            time.sleep(0.05)
            self._rc = 0
            return 0

    fake_rpc = agy_acp.Acp.__new__(agy_acp.Acp)
    fake_rpc.executable = win_exe
    fake_rpc.lock = threading.RLock()
    fake_rpc.closed = True
    fake_rpc._parent_is_direct_writer = True
    fake_rpc._windows_observed_writer = False
    fake_rpc._windows_lineage_lost = False
    fake_rpc._windows_job = None
    fake_rpc._spawn_started_at = 1000.0
    fake_rpc._parent_reaped_at = 1010.0
    fake_rpc._pgid = None
    fake_rpc._windows_seed_pids = {5555: 1000.0}
    fake_rpc._tree_confirmed_dead = False
    fake_rpc.proc = FakeProc(5555, 0)

    # 1) Live descendant detected with ZERO cmdline/create_time calls on the 450 unrelated processes!
    assert fake_rpc.process_tree_alive() is True
    assert unrelated_reads == {"cmdline": 0, "create_time": 0}
    assert descendant_reads["cmdline"] == 1
    assert descendant_reads["create_time"] == 1

    # 2) Separate pre-scan budget from close_idle timeout: even if pre-scan sleeps 0.35s (> 0.25s timeout),
    #    proc.wait() MUST STILL get the full ~0.25s budget and succeed!
    procs_by_pid.pop(5556)
    fake_rpc.proc = FakeProc(5555, None)
    fake_rpc._tree_confirmed_dead = False
    class _DoneThread:
        def join(self, timeout=None):
            return None

    fake_rpc.reader = _DoneThread()
    fake_rpc.stderr_reader = _DoneThread()
    monkeypatch.setattr(fake_rpc, "_windows_refresh_lineage_snapshot", lambda: time.sleep(0.35))

    assert fake_rpc.close_idle(timeout=0.25) is True
    assert fake_rpc.proc.wait_timeouts
    assert fake_rpc.proc.wait_timeouts[0] >= 0.20


def test_windows_shim_frontend_process_per_session_without_worker_and_lost_lineage_fail_closed(monkeypatch):
    """Windows acceptance #2:
    - Shim-launched AGY frontend (`agy acp --process-per-session --stdio`, WITHOUT `--worker`) MUST be detected.
    - When multi-layer shims exit BEFORE any snapshot (lost lineage, no Job Object), MUST strictly fail-closed
      (never falsely claim recovered lineage) while still ignoring unrelated user background tasks.
    - Non-killing Win32 Job Object path catches frontend/worker and ignores user tasks without killing them."""
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)
    win_exe = r"C:\Program Files (x86)\Antigravity\agy.exe"

    # 1) _is_acp_writer_cmdline matches shim frontend WITHOUT --worker, and rejects user tasks:
    assert agy_acp._is_acp_writer_cmdline(
        [win_exe, "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio"],
        win_exe,
    ) is True
    assert agy_acp._is_acp_writer_cmdline([win_exe, "acp", "--process-per-session"], win_exe) is True
    assert agy_acp._is_acp_writer_cmdline(
        f"{win_exe} --dangerously-skip-permissions acp --process-per-session --stdio",
        win_exe,
    ) is True
    assert agy_acp._is_acp_writer_cmdline(["node.exe", "mcp_server.js", "--stdio"], win_exe) is False
    assert agy_acp._is_acp_writer_cmdline(["cmd.exe", "/c", win_exe, "acp", "--process-per-session"], win_exe) is False

    class FakeProc:
        def __init__(self, pid, rc):
            self.pid = pid
            self._rc = rc
        def poll(self):
            return self._rc

    class FakePsProc:
        def __init__(self, pid, ppid, cmdline, ctime=1000.5, name=""):
            self.info = {"pid": pid, "ppid": ppid, "cmdline": cmdline, "create_time": ctime, "name": name}

    win_procs: list[FakePsProc] = []

    class FakePsutil:
        @staticmethod
        def process_iter(_attrs):
            return list(win_procs)

        @staticmethod
        def Process(pid):
            for p in win_procs:
                if p.info["pid"] == pid:
                    return p
            raise LookupError(pid)

    monkeypatch.setitem(sys.modules, "psutil", FakePsutil)

    def _make_rpc(*, direct_writer: bool, closed: bool = True, job=None):
        rpc = agy_acp.Acp.__new__(agy_acp.Acp)
        rpc.executable = win_exe
        rpc.proc = FakeProc(5555, 0)
        rpc.closed = closed
        rpc._parent_is_direct_writer = direct_writer
        rpc._windows_observed_writer = False
        rpc._windows_lineage_lost = False
        rpc._windows_job = job
        rpc._spawn_started_at = 1000.0
        rpc._parent_reaped_at = 1010.0
        rpc._pgid = None
        rpc._windows_seed_pids = {5555: 1000.0}
        rpc._tree_confirmed_dead = False
        return rpc

    # 2) Shim child frontend `agy.exe acp --process-per-session --stdio` (NO --worker) -> MUST return True!
    rpc_shim = _make_rpc(direct_writer=False)
    win_procs[:] = [
        FakePsProc(5556, 5555, [win_exe, "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio"], name="agy.exe"),
    ]
    assert rpc_shim.process_tree_alive() is True
    assert rpc_shim._windows_observed_writer is True

    # 3) Multi-layer shim exited BEFORE any snapshot (shim1=5555 dead, shim2=5556 dead & NEVER observed!):
    #    agy.exe frontend (5557, ppid=5556) is orphaned -> MUST fail-closed (True)!
    rpc_lost = _make_rpc(direct_writer=False, closed=True)
    win_procs[:] = [
        FakePsProc(5557, 5556, [win_exe, "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio"], name="agy.exe"),
        FakePsProc(8888, 4, ["node.exe", "dev.js"], name="node.exe"),
    ]
    assert rpc_lost.process_tree_alive() is True
    assert rpc_lost._windows_lineage_lost is True

    # 3b) Even if dead shim2's PID (5556) was recycled to a live unrelated process, matching exe name agy.exe catches 5557!
    rpc_recycled = _make_rpc(direct_writer=False, closed=True)
    win_procs[:] = [
        FakePsProc(5556, 4, ["notepad.exe"], ctime=1012.0, name="notepad.exe"),
        FakePsProc(5557, 5556, [win_exe, "acp", "--process-per-session"], ctime=1000.5, name="agy.exe"),
    ]
    assert rpc_recycled.process_tree_alive() is True

    # 3c) Under lost lineage, an unobservable orphan (AccessDenied / cmdline=None) MUST fail-closed (True)!
    rpc_denied = _make_rpc(direct_writer=False, closed=True)
    win_procs[:] = [
        FakePsProc(5558, 5556, None, ctime=1000.5, name="unknown.exe"),
    ]
    assert rpc_denied.process_tree_alive() is True

    # 3d) Under lost lineage, stdout pipe STILL open (closed=False) -> MUST fail-closed (True)!
    rpc_open_pipe = _make_rpc(direct_writer=False, closed=False)
    win_procs[:] = []
    assert rpc_open_pipe.process_tree_alive() is True

    # 3e) Once all AGY writers actually exited and stdout closed, unrelated user dev server does NOT block!
    rpc_clean = _make_rpc(direct_writer=False, closed=True)
    win_procs[:] = [
        FakePsProc(8888, 4, ["node.exe", "dev.js"], ctime=1000.5, name="node.exe"),
    ]
    assert rpc_clean.process_tree_alive() is False

    # 4) Non-killing Win32 Job Object path: detects frontend, ignores user dev server, fails closed on query error.
    class FakeJob:
        def __init__(self, pids):
            self._pids = pids
            self.closed = False
        def live_pids(self):
            return self._pids
        def close(self):
            self.closed = True

    win_procs[:] = [
        FakePsProc(7001, 5556, [win_exe, "acp", "--process-per-session", "--stdio"], ctime=1000.5, name="agy.exe"),
        FakePsProc(7002, 5556, ["node.exe", "dev.js"], ctime=1000.5, name="node.exe"),
    ]
    job_alive = FakeJob([7001, 7002])
    assert _make_rpc(direct_writer=False, job=job_alive).process_tree_alive() is True

    job_user_only = FakeJob([7002])
    rpc_job_user = _make_rpc(direct_writer=False, job=job_user_only)
    rpc_job_user._windows_observed_writer = True
    assert rpc_job_user.process_tree_alive() is False
    assert job_user_only.closed is True

    job_err = FakeJob(None)
    assert _make_rpc(direct_writer=False, job=job_err).process_tree_alive() is True


def test_windows_pre_spawn_access_denied_system_orphans_do_not_deadlock_while_post_spawn_fail_closed(monkeypatch):
    """Windows acceptance #2-B:
    - _inspect_windows_pid MUST preserve create_time even when cmdline() raises AccessDenied.
    - Under Job-unavailable + lost-lineage, pre-spawn OS system orphans (started strictly before
      spawn_at - 5s) with AccessDenied cmdline MUST be safely ignored (no permanent deadlock).
    - Post-spawn OR unknown-create_time AccessDenied orphans MUST STILL strictly fail closed (True)."""
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)
    win_exe = r"C:\Program Files (x86)\Antigravity\agy.exe"

    class AccessDeniedProc:
        def __init__(self, pid, ppid, *, ctime=None, ctime_err=False, cmdline=None, cmdline_err=True, name="svchost.exe"):
            self.pid = pid
            self._ppid = ppid
            self._ctime = ctime
            self._ctime_err = ctime_err
            self._cmdline = cmdline
            self._cmdline_err = cmdline_err
            self.info = {"pid": pid, "ppid": ppid, "name": name}

        def create_time(self):
            if self._ctime_err:
                raise PermissionError("AccessDenied on create_time")
            return self._ctime

        def cmdline(self):
            if self._cmdline_err:
                raise PermissionError("AccessDenied on cmdline")
            return self._cmdline

    procs: list[AccessDeniedProc] = []

    class FakePsutil:
        @staticmethod
        def process_iter(_attrs):
            return list(procs)

        @staticmethod
        def Process(pid):
            for p in procs:
                if p.pid == pid:
                    return p
            raise LookupError(pid)

    monkeypatch.setitem(sys.modules, "psutil", FakePsutil)

    # 1) Direct unit check of _inspect_windows_pid preserving ctime when cmdline() raises!
    old_sys = AccessDeniedProc(100, 4, ctime=100.0, cmdline_err=True, name="svchost.exe")
    status, ctime, cmdline = agy_acp._inspect_windows_pid(100, FakePsutil, old_sys)
    assert status == "unobservable"
    assert ctime == 100.0
    assert cmdline is None

    class FakeProc:
        def __init__(self, pid, rc):
            self.pid = pid
            self._rc = rc
        def poll(self):
            return self._rc

    def _make_lost_rpc():
        rpc = agy_acp.Acp.__new__(agy_acp.Acp)
        rpc.executable = win_exe
        rpc.proc = FakeProc(5555, 0)
        rpc.closed = True
        rpc._parent_is_direct_writer = False
        rpc._windows_observed_writer = False
        rpc._windows_lineage_lost = True
        rpc._windows_job = None
        rpc._windows_job_incomplete = False
        rpc._spawn_started_at = 1000.0
        rpc._parent_reaped_at = 1010.0
        rpc._pgid = None
        rpc._windows_seed_pids = {5555: 1000.0}
        rpc._tree_confirmed_dead = False
        return rpc

    # 2) 20 pre-spawn Windows boot/system orphans raising AccessDenied on cmdline() -> MUST NOT deadlock!
    procs[:] = [
        AccessDeniedProc(200 + i, 99, ctime=100.0 + i, cmdline_err=True, name="svchost.exe")
        for i in range(20)
    ]
    assert _make_lost_rpc().process_tree_alive() is False

    # 3) A single POST-spawn AccessDenied orphan -> MUST STILL strictly fail closed (True)!
    procs.append(AccessDeniedProc(7777, 5556, ctime=1001.0, cmdline_err=True, name="mystery.exe"))
    assert _make_lost_rpc().process_tree_alive() is True

    # 4) An UNKNOWN-create_time (ctime_err=True) AccessDenied orphan -> MUST STILL strictly fail closed (True)!
    procs.pop()
    procs.append(AccessDeniedProc(7778, 5556, ctime_err=True, cmdline_err=True, name="mystery.exe"))
    assert _make_lost_rpc().process_tree_alive() is True


def test_windows_popen_job_assign_race_reconciliation_never_drops_escaped_writer(monkeypatch):
    """Windows acceptance #2-C:
    - If a fast shim spawns agy.exe in the Popen -> AssignProcessToJobObject race window,
      _windows_reconcile_job_race() detects it, adds it to seed_pids, and attempts assign_pid().
    - If assign_pid() fails (e.g. breakaway / already-in-job), _windows_job_incomplete is set so
      an empty Job Object NEVER falsely marks the escaped writer dead."""
    monkeypatch.setattr(agy_acp, "_is_windows", lambda: True)
    win_exe = r"C:\Program Files (x86)\Antigravity\agy.exe"

    class FakeProc:
        def __init__(self, pid, rc):
            self.pid = pid
            self._rc = rc
        def poll(self):
            return self._rc

    class FakePsProc:
        def __init__(self, pid, ppid, cmdline, ctime=1000.5, name="agy.exe"):
            self.info = {"pid": pid, "ppid": ppid, "cmdline": cmdline, "create_time": ctime, "name": name}

    win_procs: list[FakePsProc] = []

    class FakePsutil:
        @staticmethod
        def process_iter(_attrs):
            return list(win_procs)

        @staticmethod
        def Process(pid):
            for p in win_procs:
                if p.info["pid"] == pid:
                    return p
            raise LookupError(pid)

    monkeypatch.setitem(sys.modules, "psutil", FakePsutil)

    class RaceJob:
        def __init__(self, initial_pids, *, allow_assign: bool):
            self._pids = list(initial_pids)
            self._allow_assign = allow_assign
            self.assigned: list[int] = []
            self.closed = False

        def live_pids(self):
            return list(self._pids)

        def assign_pid(self, pid: int) -> bool:
            self.assigned.append(pid)
            if self._allow_assign:
                self._pids.append(pid)
                return True
            return False

        def close(self):
            self.closed = True

    def _make_race_rpc(job):
        rpc = agy_acp.Acp.__new__(agy_acp.Acp)
        rpc.executable = win_exe
        rpc.proc = FakeProc(5555, None)
        rpc.closed = True
        rpc._parent_is_direct_writer = False
        rpc._windows_observed_writer = False
        rpc._windows_lineage_lost = False
        rpc._windows_job = job
        rpc._windows_job_incomplete = False
        rpc._spawn_started_at = 1000.0
        rpc._parent_reaped_at = None
        rpc._pgid = None
        rpc._windows_seed_pids = {5555: 1000.0}
        rpc._tree_confirmed_dead = False
        return rpc

    # Case A: child 5556 spawned before AssignProcessToJobObject -> reconcile catches and assigns it!
    win_procs[:] = [
        FakePsProc(5556, 5555, [win_exe, "acp", "--process-per-session", "--stdio"], ctime=1000.2),
    ]
    job_a = RaceJob([5555], allow_assign=True)
    rpc_a = _make_race_rpc(job_a)
    rpc_a._windows_reconcile_job_race()
    assert job_a.assigned == [5556]
    assert rpc_a._windows_job_incomplete is False
    assert rpc_a._windows_observed_writer is True
    assert 5556 in rpc_a._windows_seed_pids

    # Case B: assign_pid fails (escaped/breakaway child) -> _windows_job_incomplete=True,
    # so when parent 5555 exits and Job reports [], process_tree_alive() STILL checks Path 2 and returns True!
    job_b = RaceJob([5555], allow_assign=False)
    rpc_b = _make_race_rpc(job_b)
    rpc_b._windows_reconcile_job_race()
    assert job_b.assigned == [5556]
    assert rpc_b._windows_job_incomplete is True
    job_b._pids.clear()  # parent 5555 exited -> Job is now empty!
    rpc_b.proc = FakeProc(5555, 0)
    assert rpc_b.process_tree_alive() is True

    # Once escaped writer 5556 actually exits -> process_tree_alive() returns False cleanly!
    win_procs.clear()
    assert rpc_b.process_tree_alive() is False
    assert job_b.closed is True

    # Case C: shim launch with empty Job Object where writer was NEVER observed ->
    # MUST NOT blindly trust empty Job; falls through to Path 3 and catches escaped orphaned writer!
    job_c = RaceJob([], allow_assign=True)
    rpc_c = _make_race_rpc(job_c)
    rpc_c.proc = FakeProc(5555, 0)
    win_procs[:] = [
        FakePsProc(5557, 5556, [win_exe, "acp", "--process-per-session", "--stdio"], ctime=1000.5),
    ]
    assert rpc_c.process_tree_alive() is True
