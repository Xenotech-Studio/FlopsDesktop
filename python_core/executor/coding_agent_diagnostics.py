"""Bounded Core diagnostics for agent terminals, tasks, and member tunnels."""

import threading
import time
import re
import secrets
import sqlite3
from collections import deque
from contextlib import closing
from dataclasses import asdict, dataclass
from enum import Enum


class TerminalEvent(Enum):
    """Fixed stage and code pairs. Callers map errors at the source."""

    START = ("launch", "requested")
    SPAWNED = ("launch", "spawned")
    CLI_MISSING = ("launch", "cli_missing")
    SPAWN_FAILED = ("launch", "spawn_failed")
    PROXY_CONFLICT = ("precheck", "proxy_conflict")
    BRIDGE_UNSUPPORTED = ("precheck", "bridge_unsupported")
    BRIDGE_UNAVAILABLE = ("precheck", "bridge_unavailable")
    PRECHECK_STARTED = ("precheck", "started")
    PRECHECK_PASSED = ("precheck", "passed")
    PRECHECK_SKIPPED = ("precheck", "not_applicable")
    PRECHECK_TIMEOUT = ("precheck", "probe_timeout")
    PRECHECK_CONNECT_FAILED = ("precheck", "connect_failed")
    PRECHECK_TLS_FAILED = ("precheck", "tls_failed")
    PRECHECK_REJECTED = ("precheck", "rejected")
    PRECHECK_ACCOUNT_UNAVAILABLE = ("precheck", "account_status_failed")
    TUNNEL_ACCOUNT_UNAVAILABLE = ("tunnel", "account_status_failed")
    TUNNEL_RELAY_UNAVAILABLE = ("tunnel", "relay_connect_failed")
    TUNNEL_CONNECT_STARTED = ("tunnel", "connect_started")
    TUNNEL_WSS_CONNECTED = ("tunnel_wss", "connected")
    TUNNEL_HELLO_SENT = ("tunnel_hello", "sent")
    TUNNEL_WSS_FAILED = ("tunnel_wss", "failed")
    TUNNEL_HELLO_FAILED = ("tunnel_hello", "failed")
    TUNNEL_LOCAL_CLOSED = ("tunnel_relay", "client_eof")
    TUNNEL_LOCAL_IO_ERROR = ("tunnel_relay", "client_io_error")
    TUNNEL_REMOTE_CLOSED = ("tunnel_relay", "wss_close")
    TUNNEL_REMOTE_IO_ERROR = ("tunnel_relay", "wss_io_error")
    TUNNEL_RELAY_PROTOCOL_ERROR = ("tunnel_relay", "protocol_error")
    TUNNEL_SESSION_CHANGED = ("tunnel_relay", "session_changed")
    TASK_SUCCEEDED = ("task", "succeeded")
    TASK_FAILED = ("task", "failed")
    TASK_INTERRUPTED = ("task", "interrupted")
    TASK_UNKNOWN = ("task", "unknown")
    TUNNEL_READY = ("tunnel", "connect_ready")
    TUNNEL_CLOSED = ("tunnel", "closed")
    TUNNEL_CONNECT_FAILED = ("tunnel", "connect_failed")
    TUNNEL_MEMBERSHIP_REQUIRED = ("tunnel", "membership_required")
    TUNNEL_INVALID_TOKEN = ("tunnel", "invalid_token")
    TUNNEL_REVOKED = ("tunnel", "revoked")
    TUNNEL_QUOTA_EXCEEDED = ("tunnel", "quota_exceeded")
    TUNNEL_BUSY = ("tunnel", "busy")
    TUNNEL_SERVICE_UNAVAILABLE = ("tunnel", "service_unavailable")
    TUNNEL_UPSTREAM_UNAVAILABLE = ("tunnel", "upstream_unavailable")
    TUNNEL_TARGET_DENIED = ("tunnel", "target_denied")
    TUNNEL_SESSION_EXPIRED = ("tunnel", "session_expired")
    TUNNEL_PROTOCOL_ERROR = ("tunnel", "protocol_error")
    TUNNEL_DISCONNECTED = ("tunnel", "tunnel_disconnected")
    EXITED = ("exit", "process_exit")
    CLOSE_REQUESTED = ("exit", "close_requested")
    LEASE_EXPIRED = ("exit", "lease_expired")
    PTY_FAILED = ("exit", "pty_failed")


@dataclass(frozen=True)
class DiagnosticEvent:
    timestamp_ms: int
    elapsed_ms: int
    sequence: int
    stage: str
    code: str
    exit_code: int | None


class TerminalDiagnostics:
    """Keep the launch markers, recent tunnel errors and exit markers separately.

    A tunnel error burst cannot evict lifecycle evidence. The recorder has no
    access to terminal bytes, proxy addresses, process arguments or environment.
    """

    def __init__(self, publish=None, *, trace_id=None) -> None:
        self._lock = threading.Lock()
        self._started = time.monotonic_ns()
        self._sequence = 0
        self._startup: deque[DiagnosticEvent] = deque(maxlen=16)
        self._tunnel: deque[DiagnosticEvent] = deque(maxlen=32)
        self._exit: deque[DiagnosticEvent] = deque(maxlen=4)
        self._publish = publish
        self.trace_id = trace_id

    def record(self, event: TerminalEvent, *, exit_code: int | None = None, close_code: int | None = None) -> None:
        if type(event) is not TerminalEvent:
            raise TypeError("Expected a fixed terminal diagnostic event")
        if exit_code is not None and (
            (event is not TerminalEvent.EXITED and event.value[0] != "task") or type(exit_code) is not int
            or not -(2**31) <= exit_code <= 2**32 - 1
        ):
            raise ValueError("Invalid process exit status")
        if close_code is not None and (event is not TerminalEvent.TUNNEL_REMOTE_CLOSED
                                       or type(close_code) is not int or not 1000 <= close_code <= 4999):
            raise ValueError("Invalid WebSocket close code")
        stage, code = event.value
        with self._lock:
            self._sequence += 1
            entry = DiagnosticEvent(
                timestamp_ms=time.time_ns() // 1_000_000,
                elapsed_ms=(time.monotonic_ns() - self._started) // 1_000_000,
                sequence=self._sequence, stage=stage, code=code, exit_code=exit_code,
            )
            bucket = {"tunnel": self._tunnel, "exit": self._exit}.get(stage, self._startup)
            bucket.append(entry)
            if self._publish is not None:
                self._publish(entry, close_code)

    def record_task_result(self, fields, *, interrupted=False):
        status = fields.get("execution_status")
        if interrupted:
            status = "interrupted"
        elif status is None and fields.get("agent_ok") is True:
            status = "completed"
        elif status is None and fields.get("agent_ok") is False:
            status = "failed"
        exit_code = fields.get("exit_code")
        event = {
            "completed": TerminalEvent.TASK_SUCCEEDED,
            "succeeded": TerminalEvent.TASK_SUCCEEDED,
            "failed": TerminalEvent.TASK_FAILED,
            "interrupted": TerminalEvent.TASK_INTERRUPTED,
        }.get(status if isinstance(status, str) else None, TerminalEvent.TASK_UNKNOWN)
        if type(exit_code) is not int or not -(2**31) <= exit_code <= 2**32 - 1:
            exit_code = None
        self.record(event, exit_code=exit_code)

    def snapshot(self) -> tuple[DiagnosticEvent, ...]:
        with self._lock:
            return tuple(sorted((*self._startup, *self._tunnel, *self._exit),
                                key=lambda event: event.sequence))


_CODES = frozenset(event.value for event in TerminalEvent)
_AGENTS = frozenset(("agy", "claude", "codex", "cursor"))
_RELAY_PROBE_RESULTS = frozenset(code for stage, code in _CODES if stage == "tunnel") - {
    "connect_started", "connect_ready", "closed",
} | {"ready", "probe_timeout"}
_TLS_PROBE_RESULTS = frozenset({
    "passed", "tls_certificate_failed", "tls_eof", "tls_timeout", "tls_io_failed",
    # Keep already persisted rows readable.
    "tls_failed", "probe_timeout",
})


def _valid_probe_event(row):
    attempt, candidate, phase, result, elapsed = row
    return (isinstance(attempt, str) and re.fullmatch(r"[0-9a-f]{32}", attempt)
            and type(candidate) is int and candidate in (1, 2)
            and (phase == "relay_ready" and result in _RELAY_PROBE_RESULTS
                 or phase == "target_tls" and result in _TLS_PROBE_RESULTS)
            and type(elapsed) is int and elapsed >= 0)


class DiagnosticJournal:
    """A bounded local journal with independent terminal and tunnel identifiers."""

    def __init__(self, directory):
        self._directory = directory
        self._file = directory / "events.sqlite3"
        self._probe_lock = threading.Lock()
        self._probe_batches = deque()
        self._probe_writer_running = False

    def trace(self, kind, agent=None, *, launch_id=None):
        if (kind == "terminal" and agent not in _AGENTS) or (kind == "tunnel" and agent is not None):
            raise ValueError("invalid diagnostic scope")
        if kind not in ("terminal", "tunnel", "task") or (kind == "task" and agent not in _AGENTS):
            raise ValueError("invalid diagnostic scope")
        if kind == "task":
            if not isinstance(launch_id, str) or not re.fullmatch(r"[0-9a-f]{32}", launch_id):
                raise ValueError("invalid launch diagnostic identifier")
            trace_id = launch_id
        else:
            trace_id = secrets.token_hex(16 if kind == "tunnel" else 8)
        return TerminalDiagnostics(lambda event, close_code: self._append(kind, agent, trace_id, event, close_code), trace_id=trace_id)

    def _append(self, kind, agent, trace_id, event, close_code):
        try:
            self._directory.mkdir(mode=0o700, exist_ok=True)
            with closing(sqlite3.connect(self._file, timeout=0.05)) as db, db:
                db.execute("""CREATE TABLE IF NOT EXISTS events (
                    kind TEXT, agent TEXT, trace_id TEXT, timestamp_ms INTEGER, elapsed_ms INTEGER,
                    sequence INTEGER, stage TEXT, code TEXT, exit_code INTEGER, close_code INTEGER)""")
                if "close_code" not in {row[1] for row in db.execute("PRAGMA table_info(events)")}:
                    db.execute("ALTER TABLE events ADD COLUMN close_code INTEGER")
                db.execute("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                           (kind, agent, trace_id, *asdict(event).values(), close_code))
                db.execute("""DELETE FROM events WHERE kind = ? AND rowid < COALESCE(
                    (SELECT rowid FROM events WHERE kind = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?), 0)""",
                           (kind, kind, 255 if kind == "terminal" else 511))
        except (OSError, sqlite3.Error):
            # Local diagnostics must not prevent launch, transport, or cleanup.
            pass

    def submit_probe_events(self, events):
        """Keep disk waits outside the caller's preflight deadline."""
        with self._probe_lock:
            if len(self._probe_batches) >= 16:
                return
            self._probe_batches.append(events)
            if not self._probe_writer_running:
                self._probe_writer_running = True
                try:
                    threading.Thread(target=self._flush_probe_events, daemon=True, name="member-probe-journal").start()
                except RuntimeError:
                    self._probe_writer_running = False
                    self._probe_batches.clear()

    def _flush_probe_events(self):
        while True:
            with self._probe_lock:
                if not self._probe_batches:
                    self._probe_writer_running = False
                    return
                batch = self._probe_batches.popleft()
            self.record_probe_events(batch)

    def record_probe_events(self, events):
        rows = [row for row in events if _valid_probe_event(row)]
        if not rows:
            return
        try:
            self._directory.mkdir(mode=0o700, exist_ok=True)
            with closing(sqlite3.connect(self._file, timeout=0.05)) as db, db:
                db.execute("""CREATE TABLE IF NOT EXISTS probe_events (
                    attempt_id TEXT, candidate INTEGER, stage TEXT, result TEXT, elapsed_ms INTEGER)""")
                db.executemany("INSERT INTO probe_events VALUES (?, ?, ?, ?, ?)", rows)
                db.execute("""DELETE FROM probe_events WHERE rowid < COALESCE(
                    (SELECT rowid FROM probe_events ORDER BY rowid DESC LIMIT 1 OFFSET 127), 0)""")
        except (OSError, sqlite3.Error):
            pass

    def probe_summary(self):
        if not self._file.is_file():
            return []
        try:
            with closing(sqlite3.connect(self._file.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
                rows = db.execute("""SELECT attempt_id, candidate, stage, result, elapsed_ms
                    FROM probe_events ORDER BY rowid DESC LIMIT 48""").fetchall()
        except (OSError, sqlite3.Error):
            return []
        fields = ("attempt_id", "candidate", "stage", "result", "elapsed_ms")
        return [dict(zip(fields, row)) for row in reversed(rows) if _valid_probe_event(row)]

    def summary(self):
        if not self._file.is_file():
            return []
        try:
            with closing(sqlite3.connect(self._file.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
                close_field = "close_code" if "close_code" in {
                    row[1] for row in db.execute("PRAGMA table_info(events)")
                } else "NULL"
                rows = db.execute(f"""SELECT kind, agent, trace_id, timestamp_ms, elapsed_ms, sequence, stage, code,
                    exit_code, {close_field} FROM events WHERE rowid IN (
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'terminal' ORDER BY rowid DESC LIMIT 64)
                    UNION ALL
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'task' ORDER BY rowid DESC LIMIT 64)
                    UNION ALL
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'tunnel' ORDER BY rowid DESC LIMIT 128)
                    ) ORDER BY rowid""").fetchall()
        except (OSError, sqlite3.Error):
            return []
        results = []
        for kind, agent, trace_id, stamp, elapsed, sequence, stage, code, exit_code, close_code in rows:
            id_pattern = r"[0-9a-f]{32}" if kind in ("tunnel", "task") else r"[0-9a-f]{16}"
            if ((kind, agent) not in {(scope, name) for name in _AGENTS for scope in ("terminal", "task")} | {("tunnel", None)}
                    or not isinstance(trace_id, str) or not re.fullmatch(id_pattern, trace_id)
                    or (stage, code) not in _CODES or (kind == "tunnel") != stage.startswith("tunnel")
                    or (kind == "task") != (stage == "task")
                    or any(type(value) is not int or value < 0 for value in (stamp, elapsed, sequence))
                    or (exit_code is not None and ((code != "process_exit" and kind != "task") or type(exit_code) is not int
                                                  or not -(2**31) <= exit_code <= 2**32 - 1))):
                continue
            if close_code is not None and (code != "wss_close" or type(close_code) is not int or not 1000 <= close_code <= 4999):
                continue
            details = ({"attempt_id": trace_id, "task_attribution": "unknown", "reconnect": "unknown",
                        "close_code": close_code} if kind == "tunnel" else {})
            results.append({**details, "kind": kind, "agent": agent, "trace_id": trace_id,
                            **asdict(DiagnosticEvent(stamp, elapsed, sequence, stage, code, exit_code))})
        return results
