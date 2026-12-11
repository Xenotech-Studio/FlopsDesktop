"""Codex subscription rate-limit passive listening, post-turn read, and isolation tests."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
import threading
import time
from types import SimpleNamespace

import pytest

from python_core.executor import codex_app_server
from python_core.executor.codex_app_server import AppServer, ProtocolError, Rejected
from python_core.executor.codex_quota import RateLimitTracker, unsupported_subscription_quota
from python_core.executor.codex_sessions import CodexSessions


class Registry:
    def __init__(self):
        self.rows: dict[str, dict] = {}
        self.events: list[tuple] = []
        self.finished_events: dict[str, threading.Event] = {}

    def list_tasks(self, **kw):
        return [r for r in self.rows.values() if r.get("status") == "running"]

    def register_managed(self, task_id, extra, **kw):
        self.rows[task_id] = {**kw, **extra, "status": "running"}
        self.finished_events.setdefault(task_id, threading.Event())
        self.events.append(("started", task_id, extra))

    def complete_managed(self, task_id, fields, exit_code):
        self.rows[task_id].update(fields, status="exited", exit_code=exit_code)
        self.events.append(("finished", task_id, fields))
        self.finished_events.setdefault(task_id, threading.Event()).set()
        return True


class QuotaFakeRPC:
    instances: list["QuotaFakeRPC"] = []

    def __init__(self, exe, cwd, event):
        self.event = event
        self.calls: list[tuple[str, dict]] = []
        self.sid = f"thread-{len(self.instances) + 1}"
        self.active = ""
        self.count = 0
        self.exit = None
        self.pid = 2147483700 + len(self.instances)
        self.proc = SimpleNamespace(poll=lambda: self.exit)
        self.rate_limit_handler = None
        self.rate_limit_response = {
            "accountId": "acct-synthetic-1",
            "ordinaryUsageAllowed": True,
            "rateLimits": {
                "limitId": "codex",
                "limitName": "Codex",
                "planType": "pro",
                "primary": {"usedPercent": 24, "windowDurationMins": 300, "resetsAt": 1763740800},
                "secondary": {"usedPercent": 9, "windowDurationMins": 10080, "resetsAt": 1764288000},
                "credits": {"hasCredits": True, "unlimited": False, "balance": "99.99"},
            },
            "rateLimitsByLimitId": {
                "codex": {
                    "limitId": "codex",
                    "limitName": "Codex",
                    "planType": "pro",
                    "primary": {"usedPercent": 24, "windowDurationMins": 300, "resetsAt": 1763740800},
                    "secondary": {"usedPercent": 9, "windowDurationMins": 10080, "resetsAt": 1764288000},
                }
            },
            "rateLimitUpsell": {"banner": "secret-upsell"},
        }
        self.instances.append(self)

    def call(self, method, params=None, *, timeout=None):
        p = dict(params or {})
        self.calls.append((method, p))
        rid = len(self.calls)
        if method.startswith("thread/"):
            self.sid = p.get("threadId", self.sid)
            return {"thread": {"id": self.sid, "turns": []}, "model": "gpt-5.3-codex"}, rid
        if method == "account/rateLimits/read":
            if self.rate_limit_handler is not None:
                return self.rate_limit_handler(rid, timeout), rid
            return self.rate_limit_response, rid
        if method == "turn/interrupt":
            self.finish("interrupted")
            return {}, rid
        if method == "turn/start":
            self.count += 1
            self.active = f"turn-{self.count}"
            self.event("turn/started", {"threadId": self.sid, "turn": {"id": self.active, "status": "inProgress"}})
        tid = self.active
        self.event(
            "item/completed",
            {
                "threadId": self.sid,
                "turnId": tid,
                "item": {"id": "native-" + p["clientUserMessageId"], "type": "userMessage", "clientId": p["clientUserMessageId"]},
            },
        )
        return ({"turnId": tid} if method == "turn/steer" else {"turn": {"id": tid}}), rid

    def emit_rate_limit_update(self, rate_limits: dict):
        self.event("account/rateLimits/updated", {"rateLimits": rate_limits})

    def finish(self, status: str = "completed", error: dict | None = None, tid: str | None = None):
        target = tid or self.active
        assert target
        self.event(
            "item/completed",
            {"threadId": self.sid, "turnId": target, "item": {"id": "reply-" + target, "type": "agentMessage", "text": "task output " + target}},
        )
        turn_obj: dict = {"id": target, "status": status}
        if error is not None:
            turn_obj["error"] = error
        self.event("turn/completed", {"threadId": self.sid, "turn": turn_obj})
        if self.active == target:
            self.active = ""

    def close_idle(self):
        self.exit = 0


def _make_manager(tmp_path: Path, *, supports_quota: bool = True, read_timeout: float = 1.0):
    QuotaFakeRPC.instances = []
    registry = Registry()
    probe = lambda _: {"account_rate_limits_read": supports_quota}
    manager = CodexSessions(
        "fake",
        registry,
        tmp_path / "state",
        factory=QuotaFakeRPC,
        probe=probe,
        idle_seconds=1000,
        rate_limit_read_timeout=read_timeout,
    )

    def run(mid, sid="", prompt="test", background=True, track="notify", **kw):
        return manager.run(
            {"prompt": prompt, "message_id": mid, "resume_session_id": sid, "background": background, "_subagent_track": track, **kw},
            {"user_id": "test-user", "device_id": "test-device", "conversation_id": "test-parent"},
            task_id="task-" + mid,
            cwd=str(tmp_path),
        )

    return manager, registry, run


def test_sparse_merge_preserves_metadata_and_never_fabricates_zero_or_monthly():
    tracker = RateLimitTracker()
    # Initial read establishes primary + secondary + metadata
    q1 = tracker.apply_full_read(
        {
            "accountId": "acct-alpha",
            "ordinaryUsageAllowed": True,
            "rateLimits": {
                "limitId": "codex",
                "limitName": "Codex",
                "planType": "pro",
                "primary": {"usedPercent": 20, "windowDurationMins": 300, "resetsAt": 1763740800},
                "secondary": {"usedPercent": 10, "windowDurationMins": 10080, "resetsAt": 1764288000},
                "credits": {"hasCredits": True, "unlimited": False, "balance": "50.00"},
            },
            "rateLimitUpsell": {"headline": "upgrade"},
            "email": "user@example.com",
        },
        queried_at="2026-11-21T10:00:00Z",
        expected_generation=0,
        seq=1,
    )
    assert q1["status"] == "ok" and q1["stale"] is False
    assert q1["plan_type"] == "pro"
    assert len(q1["windows"]) == 2
    assert "accountId" not in q1 and "email" not in q1 and "credits" not in q1 and "rateLimitUpsell" not in q1

    # Sparse update omits windowDurationMins/resetsAt, sets secondary/planType/limitName to null
    updated = tracker.apply_sparse_update(
        {
            "rateLimits": {
                "limitId": "codex",
                "limitName": None,
                "planType": None,
                "primary": {"usedPercent": 35, "windowDurationMins": None, "resetsAt": None},
                "secondary": None,
                "spendControlReached": None,
            }
        },
        now="2026-11-21T10:02:00Z",
    )
    assert updated is True

    # Invalid sparse update without usedPercent must not zero out primary
    assert tracker.apply_sparse_update({"rateLimits": {"primary": {"usedPercent": None}}}, now="2026-11-21T10:03:00Z") is False
    assert tracker.apply_sparse_update({"rateLimits": {"primary": {"usedPercent": True}}}, now="2026-11-21T10:03:01Z") is False

    stale = tracker.snapshot_after_failure(
        error_code="rate_limits_read_timeout",
        reason="Bearer secret_token_xyz timed out",
        queried_at="2026-11-21T10:05:00Z",
    )
    assert stale["status"] == "stale" and stale["stale"] is True
    assert stale["observed_at"] == "2026-11-21T10:02:00Z"
    assert stale["plan_type"] == "pro"
    assert "secret_token_xyz" not in stale["reason"]
    assert "[redacted]" in stale["reason"]
    by_bucket = {w["bucket"]: w for w in stale["windows"]}
    assert by_bucket["primary"]["used_percent"] == 35
    assert by_bucket["primary"]["remaining_percent"] == 65
    assert by_bucket["primary"]["window_duration_mins"] == 300
    assert by_bucket["primary"]["resets_at"] == 1763740800
    assert by_bucket["secondary"]["used_percent"] == 10
    assert len(stale["windows"]) == 2  # Never fabricates a monthly window


def test_account_change_invalidates_cached_quota_and_discards_inflight_read():
    tracker = RateLimitTracker()
    tracker.apply_sparse_update(
        {"rateLimits": {"limitId": "codex", "planType": "plus", "primary": {"usedPercent": 42, "windowDurationMins": 300}}},
        now="2026-11-21T10:00:00Z",
    )
    gen_before = tracker.generation

    # Logout clears cached data
    assert tracker.on_account_updated({"authMode": None, "planType": None}) is True
    unknown = tracker.snapshot_after_failure(error_code="rate_limits_read_failed", reason="logged out", queried_at="2026-11-21T10:01:00Z")
    assert unknown["status"] == "unknown" and unknown["stale"] is True
    assert unknown["windows"] == [] and unknown["observed_at"] is None

    # Pre-switch in-flight read must not contaminate post-switch state
    discarded = tracker.apply_full_read(
        {"accountId": "old-acct", "rateLimits": {"primary": {"usedPercent": 88, "windowDurationMins": 300}}},
        queried_at="2026-11-21T10:01:05Z",
        expected_generation=gen_before,
        seq=1,
    )
    assert discarded["status"] == "unknown" and discarded["error_code"] == "account_changed"
    assert tracker.buckets == {}

    # Account switch via accountId change replaces old buckets completely
    tracker.apply_full_read(
        {"accountId": "acct-A", "rateLimits": {"limitId": "codex", "planType": "pro", "primary": {"usedPercent": 50}, "secondary": {"usedPercent": 20}}},
        queried_at="2026-11-21T10:02:00Z",
        expected_generation=tracker.generation,
        seq=2,
    )
    q_b = tracker.apply_full_read(
        {"accountId": "acct-B", "rateLimits": {"limitId": "codex", "planType": "plus", "primary": {"usedPercent": 12}}},
        queried_at="2026-11-21T10:03:00Z",
        expected_generation=tracker.generation,
        seq=3,
    )
    assert q_b["status"] == "ok" and q_b["plan_type"] == "plus"
    assert len(q_b["windows"]) == 1 and q_b["windows"][0]["used_percent"] == 12

    # Login completed invalidates cache
    assert tracker.on_login_completed({"success": True, "loginId": "login-2"}) is True
    assert tracker.buckets == {}


def test_sync_and_notify_wait_for_post_turn_read_and_idempotency(tmp_path):
    manager, registry, run = _make_manager(tmp_path)
    try:
        release_read = threading.Event()
        read_started = threading.Event()
        read_count = 0

        def slow_read(rid, timeout):
            nonlocal read_count
            read_count += 1
            read_started.set()
            assert release_read.wait(timeout=2)
            return {
                "accountId": "acct-1",
                "ordinaryUsageAllowed": True,
                "rateLimits": {
                    "limitId": "codex",
                    "limitName": "Codex",
                    "planType": "pro",
                    "primary": {"usedPercent": 31, "windowDurationMins": 300, "resetsAt": 1763740800},
                },
            }

        # Start background notify turn + steer with sync subscriber on the SAME turn
        bg = run("bg-1", background=True, track="notify")
        rpc = QuotaFakeRPC.instances[0]
        rpc.rate_limit_handler = slow_read
        assert "subscription_quota" not in bg  # Running launch receipt has no final quota yet

        # Passive update during work
        rpc.emit_rate_limit_update({"limitId": "codex", "primary": {"usedPercent": 15, "windowDurationMins": 300}})

        with ThreadPoolExecutor(max_workers=1) as pool:
            sync_future = pool.submit(run, "sync-steer", bg["session_id"], background=False, track="sync")
            deadline = time.monotonic() + 2
            while len(manager.owners[bg["session_id"]].subscribers) < 2 and time.monotonic() < deadline:
                time.sleep(0.01)

            # Finish turn (and send a duplicate turn/completed to verify query idempotency)
            rpc.finish()
            rpc.event("turn/completed", {"threadId": rpc.sid, "turn": {"id": "turn-1", "status": "completed"}})

            assert read_started.wait(timeout=2)
            # Neither sync nor background completion is delivered before account/rateLimits/read finishes!
            time.sleep(0.05)
            assert not sync_future.done()
            assert not registry.finished_events["task-bg-1"].is_set()

            release_read.set()
            sync_res = sync_future.result(timeout=2)
            assert registry.finished_events["task-bg-1"].wait(timeout=2)

        assert read_count == 1  # Strictly one read for the shared turn despite 2 subscribers + duplicate turn/completed
        assert sync_res["ok"] is True and sync_res["execution_status"] == "completed"
        assert sync_res["subscription_quota"]["status"] == "ok"
        assert sync_res["subscription_quota"]["stale"] is False
        assert sync_res["subscription_quota"]["windows"][0]["used_percent"] == 31
        assert sync_res["subscription_quota"]["windows"][0]["remaining_percent"] == 69

        bg_row = registry.rows["task-bg-1"]
        assert bg_row["subscription_quota"] == sync_res["subscription_quota"]

        # Track=none also gets quota in its completed receipt
        rpc.rate_limit_handler = None
        none_res = run("none-1", bg["session_id"], background=True, track="none")
        rpc.finish()
        assert registry.finished_events["task-none-1"].wait(timeout=2)
        assert registry.rows["task-none-1"]["subscription_quota"]["status"] == "ok"
        assert registry.rows["task-none-1"]["subscription_quota"]["windows"][0]["used_percent"] == 24
    finally:
        manager.close_idle()


def test_rapid_next_turn_starts_while_previous_quota_read_inflight_and_no_monitor_polling(tmp_path, monkeypatch):
    manager, registry, run = _make_manager(tmp_path)
    try:
        # Stop background monitor thread so we can run deterministic ticks later
        manager.stopped.set()
        manager.monitor.join(timeout=2)

        turn1_read_started = threading.Event()
        release_turn1_read = threading.Event()
        call_seq = 0

        def handler(rid, timeout):
            nonlocal call_seq
            call_seq += 1
            if call_seq == 1:
                turn1_read_started.set()
                assert release_turn1_read.wait(timeout=3)
                return {"accountId": "acct-1", "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 18, "windowDurationMins": 300}}}
            return {"accountId": "acct-1", "rateLimits": {"limitId": "codex", "primary": {"usedPercent": 45, "windowDurationMins": 300}}}

        first = run("t1", background=True, track="notify")
        rpc = QuotaFakeRPC.instances[0]
        rpc.rate_limit_handler = handler
        rpc.finish()
        assert turn1_read_started.wait(timeout=2)

        # Immediately start Turn 2 while Turn 1's account/rateLimits/read is still blocked!
        second = run("t2", first["session_id"], background=True, track="notify")
        assert second["delivery"]["method"] == "turn/start"
        assert second["turn_id"] == "turn-2"
        rpc.finish()
        assert registry.finished_events["task-t2"].wait(timeout=2)
        assert registry.rows["task-t2"]["subscription_quota"]["windows"][0]["used_percent"] == 45

        # Now release Turn 1's slower read: Turn 1 finalizes cleanly without regressing owner's newer cache
        release_turn1_read.set()
        assert registry.finished_events["task-t1"].wait(timeout=2)
        assert registry.rows["task-t1"]["subscription_quota"]["windows"][0]["used_percent"] == 18
        owner = manager.owners[first["session_id"]]
        assert owner.quota.buckets["codex"]["primary"]["used_percent"] == 45

        # Verify _monitor() NEVER actively polls account/rateLimits/read
        before_reads = sum(1 for m, _ in rpc.calls if m == "account/rateLimits/read")
        ticks = iter([False, True])
        monkeypatch.setattr(manager.stopped, "wait", lambda _: next(ticks))
        manager._monitor()
        after_reads = sum(1 for m, _ in rpc.calls if m == "account/rateLimits/read")
        assert after_reads == before_reads == 2
    finally:
        manager.close_idle()


@pytest.mark.parametrize("with_passive", [True, False])
def test_timeout_delivers_real_result_with_stale_or_unknown_never_zero(tmp_path, with_passive):
    manager, registry, run = _make_manager(tmp_path, read_timeout=0.1)
    try:
        bg = run("timeout-case", background=True, track="notify")
        rpc = QuotaFakeRPC.instances[0]
        if with_passive:
            rpc.emit_rate_limit_update({"limitId": "codex", "planType": "plus", "primary": {"usedPercent": 61, "windowDurationMins": 300}})

        def fail_timeout(rid, timeout):
            raise ProtocolError("codex_delivery_unknown", "Codex response timed out", sent=True, rpc_id=rid, is_timeout=True)

        rpc.rate_limit_handler = fail_timeout
        rpc.finish()
        assert registry.finished_events["task-timeout-case"].wait(timeout=2)
        row = registry.rows["task-timeout-case"]
        # Real task result MUST NOT be marked failed!
        assert row["ok"] is True and row["agent_ok"] is True and row["exit_code"] == 0
        assert "task output turn-1" in row["stdout"]
        q = row["subscription_quota"]
        assert q["error_code"] == "rate_limits_read_timeout"
        assert q["stale"] is True
        if with_passive:
            assert q["status"] == "stale"
            assert q["observed_at"] is not None
            assert q["windows"][0]["used_percent"] == 61
        else:
            assert q["status"] == "unknown"
            assert q["observed_at"] is None
            assert q["windows"] == []
    finally:
        manager.close_idle()


def test_connection_closed_during_active_turn_and_during_inflight_read(tmp_path):
    manager, registry, run = _make_manager(tmp_path)
    try:
        # Case 1: EOF while turn is still running -> failed turn, stale quota, NO RPC read attempted
        t1 = run("eof-active", background=True, track="notify")
        rpc1 = QuotaFakeRPC.instances[0]
        rpc1.emit_rate_limit_update({"limitId": "codex", "primary": {"usedPercent": 40, "windowDurationMins": 300}})
        rpc1.event("connection/closed", {})
        rpc1.active = ""
        rpc1.exit = 1
        assert registry.finished_events["task-eof-active"].wait(timeout=2)
        row1 = registry.rows["task-eof-active"]
        assert row1["execution_status"] == "failed" and row1["ok"] is False
        assert row1["subscription_quota"]["status"] == "stale"
        assert row1["subscription_quota"]["windows"][0]["used_percent"] == 40
        assert not any(m == "account/rateLimits/read" for m, _ in rpc1.calls)

        # Case 2: EOF while post-turn account/rateLimits/read is in flight -> completed task stays ok=True!
        t2 = run("eof-read", background=True, track="notify")
        rpc2 = QuotaFakeRPC.instances[1]

        def fail_on_close(rid, timeout):
            rpc2.event("connection/closed", {})
            rpc2.exit = 1
            raise ProtocolError("codex_connection_closed", "EOF during read", sent=True, rpc_id=rid)

        rpc2.rate_limit_handler = fail_on_close
        rpc2.finish()
        assert registry.finished_events["task-eof-read"].wait(timeout=2)
        row2 = registry.rows["task-eof-read"]
        assert row2["ok"] is True and row2["execution_status"] == "completed"
        assert row2["subscription_quota"]["status"] == "unknown"
        assert row2["subscription_quota"]["error_code"] == "rate_limits_connection_closed"
        assert row2["subscription_quota"]["windows"] == []
    finally:
        manager.close_idle()


def test_failed_turn_rejected_read_and_owner_isolation(tmp_path):
    manager, registry, run = _make_manager(tmp_path)
    try:
        # Owner A & Owner B are completely isolated
        a = run("owner-a", background=True, track="notify")
        b = run("owner-b", background=True, track="notify")
        rpc_a, rpc_b = QuotaFakeRPC.instances[0], QuotaFakeRPC.instances[1]

        rpc_a.emit_rate_limit_update({"limitId": "codex", "planType": "pro", "primary": {"usedPercent": 77, "windowDurationMins": 300}})
        rpc_b.rate_limit_handler = lambda rid, timeout: (_ for _ in ()).throw(Rejected({"code": -32601, "message": "Method not found"}, rid))
        rpc_a.finish(status="failed", error={"message": "tool error", "codexErrorInfo": "other"})
        rpc_b.finish(status="completed")

        assert registry.finished_events["task-owner-a"].wait(timeout=2)
        assert registry.finished_events["task-owner-b"].wait(timeout=2)

        row_a = registry.rows["task-owner-a"]
        row_b = registry.rows["task-owner-b"]
        assert row_a["execution_status"] == "failed" and row_a["subscription_quota"]["status"] == "ok"
        assert row_b["execution_status"] == "completed" and row_b["ok"] is True
        assert row_b["subscription_quota"]["status"] == "unsupported"
        assert row_b["subscription_quota"]["error_code"] == "protocol_unsupported"
        assert row_b["subscription_quota"]["windows"] == []
    finally:
        manager.close_idle()


def test_real_app_server_pipe_does_not_block_jsonrpc_reader(tmp_path, monkeypatch):
    """End-to-end stdio JSON-RPC pipe using real AppServer proving reader never deadlocks."""
    fake_server_script = tmp_path / "fake_codex_app_server.py"
    fake_server_script.write_text(
        """
import json, sys

for raw in sys.stdin:
    line = raw.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rid = msg.get("id")
    if method == "initialize":
        print(json.dumps({"id": rid, "result": {}}), flush=True)
    elif method == "initialized":
        continue
    elif method == "thread/start":
        print(json.dumps({"id": rid, "result": {"thread": {"id": "pipe-thread-1", "turns": []}, "model": "gpt-5.3-codex"}}), flush=True)
    elif method == "turn/start":
        cid = msg["params"]["clientUserMessageId"]
        print(json.dumps({"method": "turn/started", "params": {"threadId": "pipe-thread-1", "turn": {"id": "pipe-turn-1", "status": "inProgress"}}}), flush=True)
        print(json.dumps({"id": rid, "result": {"turn": {"id": "pipe-turn-1"}}}), flush=True)
        print(json.dumps({"method": "item/completed", "params": {"threadId": "pipe-thread-1", "turnId": "pipe-turn-1", "item": {"id": "u1", "type": "userMessage", "clientId": cid}}}), flush=True)
        print(json.dumps({"method": "account/rateLimits/updated", "params": {"rateLimits": {"limitId": "codex", "planType": "pro", "primary": {"usedPercent": 11, "windowDurationMins": 300, "resetsAt": 1763740800}}}}), flush=True)
        print(json.dumps({"method": "item/completed", "params": {"threadId": "pipe-thread-1", "turnId": "pipe-turn-1", "item": {"id": "a1", "type": "agentMessage", "text": "pipe ok"}}}), flush=True)
        print(json.dumps({"method": "turn/completed", "params": {"threadId": "pipe-thread-1", "turn": {"id": "pipe-turn-1", "status": "completed"}}}), flush=True)
    elif method == "account/rateLimits/read":
        print(json.dumps({"id": rid, "result": {"accountId": "pipe-acct", "ordinaryUsageAllowed": True, "rateLimits": {"limitId": "codex", "limitName": "Codex", "planType": "pro", "primary": {"usedPercent": 29, "windowDurationMins": 300, "resetsAt": 1763740800}, "secondary": {"usedPercent": 7, "windowDurationMins": 10080, "resetsAt": 1764288000}}}}), flush=True)
""",
        encoding="utf-8",
    )

    import subprocess

    def direct_launch(argv, cwd, env):
        return (
            subprocess.Popen(
                [sys.executable, str(fake_server_script)],
                cwd=cwd,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            ),
            None,
        )

    monkeypatch.setattr(codex_app_server, "launch_pipes", direct_launch)
    registry = Registry()
    manager = CodexSessions(
        "fake-codex",
        registry,
        tmp_path / "pipe-state",
        factory=AppServer,
        probe=lambda _: {"account_rate_limits_read": True},
        idle_seconds=1000,
        rate_limit_read_timeout=2.0,
    )
    try:
        res = manager.run(
            {"prompt": "hello pipe", "message_id": "pipe-1", "background": False, "_subagent_track": "sync"},
            {"user_id": "test-user", "device_id": "test-device", "conversation_id": "test-parent"},
            task_id="task-pipe-1",
            cwd=str(tmp_path),
        )
        assert res["ok"] is True
        assert res["stdout"] == "pipe ok"
        q = res["subscription_quota"]
        assert q["status"] == "ok" and q["stale"] is False
        assert q["source"] == "account/rateLimits/read"
        assert q["plan_type"] == "pro"
        assert len(q["windows"]) == 2
        assert q["windows"][0]["used_percent"] == 29
        assert q["windows"][1]["used_percent"] == 7
    finally:
        manager.close_idle()


def test_probe_detects_account_rate_limits_read_and_bg_registry_preserves_quota(tmp_path, monkeypatch):
    def launch_with_rl(argv, *args):
        folder = Path(argv[-1])
        (folder / "v2").mkdir()
        (folder / "v2/TurnSteerParams.json").write_text(
            json.dumps({"required": ["threadId", "expectedTurnId", "input"], "properties": {"clientUserMessageId": {}}})
        )
        (folder / "v2/TurnStartParams.json").write_text(json.dumps({"properties": {"clientUserMessageId": {}}}))
        (folder / "v2/GetAccountRateLimitsResponse.json").write_text(json.dumps({"properties": {"rateLimits": {}}}))
        return SimpleNamespace(communicate=lambda **k: (b"", b""), returncode=0), None

    monkeypatch.setattr(codex_app_server, "launch_pipes", launch_with_rl)
    info = codex_app_server._probe("test-quota-probe-yes", 101)
    assert info["account_rate_limits_read"] is True

    def launch_without_rl(argv, *args):
        folder = Path(argv[-1])
        (folder / "v2").mkdir()
        (folder / "v2/TurnSteerParams.json").write_text(
            json.dumps({"required": ["threadId", "expectedTurnId", "input"], "properties": {"clientUserMessageId": {}}})
        )
        (folder / "v2/TurnStartParams.json").write_text(json.dumps({"properties": {"clientUserMessageId": {}}}))
        return SimpleNamespace(communicate=lambda **k: (b"", b""), returncode=0), None

    monkeypatch.setattr(codex_app_server, "launch_pipes", launch_without_rl)
    info_old = codex_app_server._probe("test-quota-probe-no", 102)
    assert info_old["account_rate_limits_read"] is False

    # Verify BgTaskRegistry outbox preserves subscription_quota on task_finished
    from python_core.executor.bg_task_registry import BgTaskRegistry
    from python_core.executor import result_outbox

    outbox = result_outbox.ResultOutbox(tmp_path / "outbox.sqlite")
    monkeypatch.setattr(result_outbox, "get_outbox", lambda: outbox)
    registry = BgTaskRegistry()
    try:
        quota = {
            "provider": "codex",
            "kind": "subscription_rate_limits",
            "status": "ok",
            "stale": False,
            "source": "account/rateLimits/read",
            "observed_at": "2026-11-21T10:00:00Z",
            "windows": [{"bucket": "primary", "used_percent": 33, "remaining_percent": 67, "window_duration_mins": 300}],
        }
        registry.register_managed(
            task_id="test-quota-outbox",
            pid=2147483799,
            cancel=lambda: None,
            cwd=str(tmp_path),
            conversation_id="test-parent",
            user_id="test-user",
            device_id="test-device",
            extra={
                "codex_control": True,
                "subagent_kind": "codex",
                "subagent_track": "notify",
                "session_id": "test-thread",
                "turn_id": "turn-1",
                "turn_sequence": 1,
            },
        )
        assert registry.complete_managed(
            "test-quota-outbox",
            {"execution_status": "completed", "agent_ok": True, "subscription_quota": quota},
            0,
        )
        pending = list(outbox.iter_pending())
        assert len(pending) == 1
        assert pending[0][1]["subscription_quota"] == quota
    finally:
        registry._shutdown_event.set()
        outbox.close()


def test_protocol_unsupported_owner_skips_rpc_and_reports_unsupported(tmp_path):
    manager, registry, run = _make_manager(tmp_path, supports_quota=False)
    try:
        res = run("old-proto", background=True, track="notify")
        rpc = QuotaFakeRPC.instances[0]
        rpc.finish()
        assert registry.finished_events["task-old-proto"].wait(timeout=2)
        row = registry.rows["task-old-proto"]
        assert row["ok"] is True
        assert row["subscription_quota"]["status"] == "unsupported"
        assert row["subscription_quota"]["error_code"] == "protocol_unsupported"
        assert not any(m == "account/rateLimits/read" for m, _ in rpc.calls)
    finally:
        manager.close_idle()


def test_runtime_service_capabilities_and_legacy_exec_mark_unsupported(tmp_path, monkeypatch):
    from python_core.executor import codex_cli
    from python_core.shared.service import runtime_service

    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / "titles"))
    monkeypatch.setattr(codex_cli, "codex_cli_available", lambda: True)
    monkeypatch.setattr(runtime_service, "bridge_health_ok", lambda: False)
    service = runtime_service.RuntimeService(SimpleNamespace(_file=tmp_path / "session.json", load=lambda: None), None)
    caps = service._base_executor_capabilities()
    assert "executor.codex.quota.v1" in caps
    assert "executor.codex.steer.v1" in caps
    assert "executor.browser.shared_tabs.v2" not in caps
    assert "executor.browser.pointer.v1" not in caps
    monkeypatch.setattr(runtime_service, "bridge_health_ok", lambda: True)
    connected_caps = service._get_executor_capabilities_list()
    assert "executor.browser.shared_tabs.v2" in connected_caps
    assert "executor.browser.pointer.v1" in connected_caps
    # runtime_info uses this same base list; the WS handshake uses the extended list above.
    assert "executor.browser.pointer.v1" in service._base_executor_capabilities()

    # Verify legacy sync exec path explicitly marks subscription_quota unsupported
    monkeypatch.setattr(codex_cli, "resolve_codex_cli", lambda: ("/usr/local/bin/codex", ["exec"]))
    monkeypatch.setattr(codex_cli, "codex_read_session_model", lambda sid: "gpt-5.3-codex")
    monkeypatch.setattr(codex_cli, "persist_codex_session", lambda *a, **k: None)

    def fake_run_shell(cmd, cwd, **kw):
        proc = SimpleNamespace(poll=lambda: 0, returncode=0, terminate=lambda: None)
        t = threading.Thread(target=lambda: None)
        holder = {"stdout": '{"type":"thread.started","thread_id":"legacy-tid"}\n{"type":"item.completed","item":{"type":"agent_message","text":"legacy hi"}}\n', "stderr": ""}
        return proc, t, holder

    monkeypatch.setattr(runtime_service, "run_via_user_shell", fake_run_shell)
    legacy_res = service.run_codex_agent({"prompt": "hi", "cwd": str(tmp_path)})
    assert legacy_res["ok"] is True
    assert legacy_res["stdout"] == "legacy hi"
    assert legacy_res["subscription_quota"] == unsupported_subscription_quota(
        "legacy_exec",
        "legacy_exec_unsupported",
        "Legacy codex exec mode does not support app-server account/rateLimits/read",
    )
