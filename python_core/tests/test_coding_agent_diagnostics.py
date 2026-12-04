from types import SimpleNamespace
import time

from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
import json
import sqlite3
import threading
from contextlib import closing

import pytest

from python_core.executor.coding_agent_diagnostics import DiagnosticJournal, TerminalDiagnostics, TerminalEvent


def wait_journal(journal, scope=None):
    deadline = time.monotonic() + 3
    while journal.health(scope=scope)["pending"]:
        assert time.monotonic() < deadline
        time.sleep(0.005)


def test_synthetic_terminal_and_tunnel_events_have_only_fixed_fields():
    trace = TerminalDiagnostics()
    trace.record(TerminalEvent.START)
    trace.record(TerminalEvent.PRECHECK_STARTED)
    trace.record(TerminalEvent.PRECHECK_PASSED)
    trace.record(TerminalEvent.SPAWNED)
    trace.record(TerminalEvent.TUNNEL_DISCONNECTED)
    trace.record(TerminalEvent.EXITED, exit_code=1)

    events = trace.snapshot()
    assert [(event.stage, event.code) for event in events] == [
        ("launch", "requested"), ("precheck", "started"), ("precheck", "passed"),
        ("launch", "spawned"), ("tunnel", "tunnel_disconnected"), ("exit", "process_exit"),
    ]
    assert events[-1].exit_code == 1
    assert all(event.timestamp_ms > 0 for event in events)
    elapsed = [event.elapsed_ms for event in events]
    assert elapsed == sorted(elapsed)
    assert set(asdict(events[0])) == {
        "timestamp_ms", "elapsed_ms", "sequence", "stage", "code", "exit_code",
    }


def test_untrusted_detail_is_never_retained():
    trace = TerminalDiagnostics()
    with pytest.raises(TypeError):
        trace.record("https://192.0.2.1/?token=synthetic")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        trace.record(TerminalEvent.EXITED, exit_code=True)
    with pytest.raises(ValueError):
        trace.record(TerminalEvent.SPAWNED, exit_code=1)
    assert trace.snapshot() == ()


def test_concurrent_tunnel_errors_do_not_evict_launch_or_exit_evidence():
    trace = TerminalDiagnostics()
    trace.record(TerminalEvent.START)
    trace.record(TerminalEvent.PRECHECK_PASSED)
    trace.record(TerminalEvent.SPAWNED)
    with ThreadPoolExecutor(max_workers=4) as threads:
        list(threads.map(lambda _: trace.record(TerminalEvent.TUNNEL_DISCONNECTED), range(80)))
    trace.record(TerminalEvent.LEASE_EXPIRED)
    trace.record(TerminalEvent.EXITED, exit_code=-1)

    events = trace.snapshot()
    sequences = [event.sequence for event in events]
    assert sequences == [1, 2, 3, *range(52, 84), 84, 85]
    assert events[-2].code == "lease_expired"
    assert events[-1].exit_code == -1


def test_journal_keeps_independent_terminal_and_tunnel_traces_across_core_instances(tmp_path):
    journal = DiagnosticJournal(tmp_path / "diagnostics")
    first = journal.trace("terminal", "codex")
    tunnel = journal.trace("tunnel")
    second = journal.trace("terminal", "codex")
    first.record(TerminalEvent.START)
    tunnel.record(TerminalEvent.TUNNEL_READY)
    second.record(TerminalEvent.START)
    first.record(TerminalEvent.EXITED, exit_code=0)
    tunnel.record(TerminalEvent.TUNNEL_DISCONNECTED)
    wait_journal(journal)
    report = DiagnosticJournal(tmp_path / "diagnostics").summary()
    assert len({event["trace_id"] for event in report}) == 3
    assert [event["sequence"] for event in report] == [1, 1, 1, 2, 2]
    assert report[0]["trace_id"] == report[3]["trace_id"]
    assert report[1]["trace_id"] == report[4]["trace_id"]
    assert report[1]["agent"] is None


def test_summary_drops_non_schema_values(tmp_path):
    journal = DiagnosticJournal(tmp_path / "diagnostics")
    journal.trace("terminal", "codex").record(TerminalEvent.START)
    wait_journal(journal)
    marker = "https://fixture.invalid/192.0.2.1?token=synthetic"
    with closing(sqlite3.connect(journal._file)) as db, db:
        db.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
                   ("terminal", "codex", "0123456789abcdef", 1, 1, 1, "launch", marker, None, None))
    report = journal.summary()
    assert len(report) == 1 and marker not in json.dumps(report)


def test_probe_journal_rejects_raw_details_and_keeps_phase_order(tmp_path):
    journal = DiagnosticJournal(tmp_path / "diagnostics")
    attempt = "0123456789abcdef" * 2
    marker = "https://fixture.invalid/?token=synthetic"
    journal.record_probe_events([
        (attempt, 1, "relay_ready", "ready", 42),
        (attempt, 1, "target_tls", marker, 27),
        (attempt, 1, "target_tls", "tls_failed", 28),
        (marker, 2, "relay_ready", "upstream_unavailable", 4),
    ])
    rows = journal.probe_summary()
    assert [(row["stage"], row["result"], row["elapsed_ms"]) for row in rows] == [
        ("relay_ready", "ready", 42), ("target_tls", "tls_failed", 28),
    ]
    assert marker not in json.dumps(rows) and journal.summary() == []


def test_probe_batches_do_not_wait_for_disk_and_preserve_phase_order(tmp_path, monkeypatch):
    journal = DiagnosticJournal(tmp_path / "diagnostics")
    entered, release, done = threading.Event(), threading.Event(), threading.Event()
    recorded = []

    def store(batch):
        entered.set()
        assert release.wait(2)
        recorded.extend(batch)
        if len(recorded) == 3:
            done.set()

    monkeypatch.setattr(journal, "record_probe_events", store)
    one, two = "1" * 32, "2" * 32
    first = [(one, 1, "relay_ready", "ready", 10), (one, 1, "target_tls", "tls_failed", 20)]
    second = [(two, 2, "relay_ready", "upstream_unavailable", 30)]
    try:
        journal.submit_probe_events(first)
        assert entered.wait(1)
        journal.submit_probe_events(second)
        assert not recorded
    finally:
        release.set()
    assert done.wait(2) and recorded == first + second


def test_private_summary_isolates_accounts_without_touching_terminal(tmp_path):
    from python_core.executor.coding_agents import CodingAgents

    class UntouchableTerminal:
        def __getattribute__(self, name):
            pytest.fail(f"diagnostic read touched terminal {name}")

    session = [None]
    service = CodingAgents(lambda: [], lambda: session[0], diagnostics_dir=tmp_path / "diagnostics")
    service._agy_login = UntouchableTerminal()
    op = {"op": "coding_agents.diagnostic_summary", "v": 1}
    assert service.handle(op) == {"events": []}
    assert not (tmp_path / "diagnostics").exists()
    scope = ("https://fixture.invalid", "first-user")
    session[0] = SimpleNamespace(user_id=scope[1], server_base_url=scope[0], access_token="fixture-token")
    service.diagnostics.trace("terminal", "codex", scope=scope).record(TerminalEvent.START)
    service.diagnostics.submit_probe_events([("3" * 32, 1, "relay_ready", "ready", 10)], scope=scope)
    wait_journal(service.diagnostics, scope)
    assert service.handle(op)["events"][0]["code"] == "requested"
    assert len(service.handle(op)["probe_events"]) == 1
    session[0].user_id = "other-user"
    assert service.handle(op)["events"] == [] and "probe_events" not in service.handle(op)
    session[0].user_id = scope[1]
    session[0].server_base_url = "https://other-fixture.invalid"
    assert service.handle(op)["events"] == []
    session[0].server_base_url = scope[0]
    assert service.handle(op)["events"][0]["code"] == "requested"
    assert DiagnosticJournal(tmp_path / "diagnostics").summary(scope=scope) == []
    session[0] = None
    assert service.handle(op) == {"events": []}


def test_codex_precheck_failure_records_fixed_code_and_retries_have_separate_ids(tmp_path, monkeypatch):
    from python_core.executor import coding_agents

    monkeypatch.setattr(coding_agents, "MANAGED_PLATFORMS", (coding_agents.sys.platform,))
    monkeypatch.setitem(coding_agents.PROBES, "codex", (pytest.fail, lambda: "synthetic-executable"))
    session = SimpleNamespace(user_id="fixture", server_base_url="https://fixture.invalid", access_token="synthetic")
    service = coding_agents.CodingAgents(lambda: [], lambda: session, diagnostics_dir=tmp_path / "diagnostics")

    def failed(*args, **kwargs):
        raise coding_agents.BridgeProbeError({"reason": "account_status_failed"})

    monkeypatch.setattr(service, "_agent_terminal", failed)
    req = {"op": "coding_agents.login_start_agent", "agent_id": "codex",
           "login_id": "00000000-0000-4000-8000-000000000000"}
    for _ in range(2):
        assert service.handle(req)["error"] == "bridge_probe_failed"
    wait_journal(service.diagnostics, (session.server_base_url, session.user_id))
    rows = service.handle({"op": "coding_agents.diagnostic_summary"})["events"]
    assert [row["code"] for row in rows] == ["requested", "started", "account_status_failed"] * 2
    assert [row["sequence"] for row in rows] == [1, 2, 3] * 2
    assert len({row["trace_id"] for row in rows}) == 2
    assert "synthetic" not in json.dumps(rows)


def test_reads_and_upgrades_previous_journal_without_close_codes(tmp_path):
    journal = DiagnosticJournal(tmp_path)
    attempt = "01" * 16
    with closing(sqlite3.connect(journal._file)) as db, db:
        db.execute("""CREATE TABLE events (
            kind TEXT, agent TEXT, trace_id TEXT, timestamp_ms INTEGER, elapsed_ms INTEGER,
            sequence INTEGER, stage TEXT, code TEXT, exit_code INTEGER)""")
        db.execute("INSERT INTO events VALUES (?, NULL, ?, 1, 0, 1, ?, ?, NULL)",
                   ("tunnel", attempt, "tunnel", "connect_ready"))
    [prior] = journal.summary()
    assert prior["attempt_id"] == attempt and prior["close_code"] is None
    journal.trace("tunnel").record(TerminalEvent.TUNNEL_REMOTE_CLOSED, close_code=1001)
    wait_journal(journal)
    prior, current = journal.summary()
    assert prior["close_code"] is None and current["close_code"] == 1001


def test_locked_journal_keeps_producer_fast_and_exposes_queue_and_disk_loss(tmp_path):
    journal = DiagnosticJournal(tmp_path)
    trace = journal.trace("tunnel")
    trace.record(TerminalEvent.TUNNEL_CONNECT_STARTED)
    wait_journal(journal)
    journal._queue_limit = 2
    with closing(sqlite3.connect(journal._file)) as db:
        db.execute("BEGIN EXCLUSIVE")
        started = time.monotonic()
        for _ in range(50):
            trace.record(TerminalEvent.TUNNEL_CLOSED)
        assert time.monotonic() - started < 0.12
        wait_journal(journal)
        health = journal.health()
        assert health["write_failed"] + health["queue_dropped"] == 50
        db.rollback()
    trace.record(TerminalEvent.TUNNEL_REMOTE_CLOSED, close_code=1011)
    wait_journal(journal)
    assert journal.summary()[-1]["close_code"] == 1011


def test_locked_summary_reports_read_unavailable_and_recovers(tmp_path):
    from python_core.executor.coding_agents import CodingAgents

    scope = ("https://fixture.invalid", "fixture-user")
    session = SimpleNamespace(server_base_url=scope[0], user_id=scope[1], access_token="synthetic")
    service = CodingAgents(lambda: [], lambda: session, diagnostics_dir=tmp_path)
    journal = service.diagnostics
    request = {"op": "coding_agents.diagnostic_summary"}
    journal.trace("terminal", "codex", scope=scope).record(TerminalEvent.START)
    wait_journal(journal, scope)
    assert "read_status" not in service.handle(request)["journal"]  # Probe table does not exist yet.
    with closing(sqlite3.connect(journal._file)) as db:
        db.execute("BEGIN EXCLUSIVE")
        result = service.handle(request)
        assert result["events"] == []
        assert result["journal"]["read_status"] == {"events": "unavailable", "probe_events": "unavailable"}
        db.rollback()
    assert len(service.handle(request)["events"]) == 1
    assert "read_status" not in service.handle(request)["journal"]
    journal.close()


@pytest.mark.parametrize("locked", [False, True])
def test_journal_shutdown_flushes_or_reports_unconfirmed_real_writes(tmp_path, locked, caplog):
    journal = DiagnosticJournal(tmp_path)
    trace = journal.trace("tunnel")
    trace.record(TerminalEvent.TUNNEL_CONNECT_STARTED)
    wait_journal(journal)
    with closing(sqlite3.connect(journal._file)) as db:
        if locked:
            db.execute("BEGIN EXCLUSIVE")
        for _ in range(8):
            trace.record(TerminalEvent.TUNNEL_CLOSED)
        started = time.monotonic()
        journal.close(timeout=.08 if locked else 1)
        if locked:
            assert time.monotonic() - started < .25
            assert journal.health()["shutdown_dropped"] >= 7
            assert "Coding diagnostics shutdown: dropped=" in caplog.text
            db.rollback()
        else:
            assert [row["code"] for row in journal.summary()].count("closed") == 8
    trace.record(TerminalEvent.TUNNEL_CLOSED)
    assert journal.health()["shutdown_dropped"] >= 1
