"""Bounded Core diagnostics for agent terminals, tasks, and member tunnels."""

import hmac
import json
import logging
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
    TUNNEL_HELLO_CLOSED = ("tunnel_hello", "wss_close")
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
        if close_code is not None and (event not in (TerminalEvent.TUNNEL_HELLO_CLOSED, TerminalEvent.TUNNEL_REMOTE_CLOSED)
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
        elif status is None and (fields.get("agent_ok") is True or
                                 (fields.get("ok") is True and fields.get("exit_code") == 0)):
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
        self._lock = threading.Lock()
        self._queue = deque()
        self._writing = False
        self._idle = threading.Event()
        self._idle.set()
        self._abort = threading.Event()
        self._closed = False
        self._shutdown_failures = 0
        self._reported_late_drop = False
        self._inflight = (None, 0)
        self._scope_key = secrets.token_bytes(32)
        self._queue_limit = 512
        self._loss = {}

    def _tag(self, scope):
        if scope is None:
            return ""
        return hmac.digest(self._scope_key, json.dumps(scope).encode(), "sha256").hex()

    def _count_loss(self, scope, key, count):
        if scope not in self._loss and len(self._loss) >= 128:
            self._loss.pop(next(iter(self._loss)))
        counts = self._loss.setdefault(scope, {})
        counts[key] = counts.get(key, 0) + count

    def health(self, *, scope=None):
        tag = self._tag(scope)
        with self._lock:
            return {**self._loss.get(tag, {}),
                    "pending": sum(n for owner, _, _, n in self._queue if owner == tag)
                    + (self._inflight[1] if self._writing and self._inflight[0] == tag else 0),
                    "counter_scope": "core_lifetime"}

    def close(self, timeout=0.5):
        """Seal the journal and give its worker a bounded shutdown-only flush."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
        drained = self._idle.wait(timeout)
        with self._lock:
            self._abort.set()
            dropped = 0
            while self._queue:
                owner, _, _, count = self._queue.popleft()
                self._count_loss(owner, "shutdown_dropped", count)
                dropped += count
            unconfirmed = self._inflight[1] if not drained else 0
            failed = self._shutdown_failures
        if dropped or unconfirmed or failed:
            logging.getLogger(__name__).warning(
                "Coding diagnostics shutdown: dropped=%d unconfirmed=%d write_failed=%d",
                dropped, unconfirmed, failed,
            )

    def _submit(self, scope, write, args, count):
        with self._lock:
            if self._closed:
                self._count_loss(scope, "shutdown_dropped", count)
                if self._reported_late_drop:
                    return
                self._reported_late_drop = True
            else:
                self._enqueue(scope, write, args, count)
                return
        logging.getLogger(__name__).warning(
            "Coding diagnostics dropped events after shutdown sealed the journal (first batch=%d)", count,
        )

    def _enqueue(self, scope, write, args, count):
        if len(self._queue) >= self._queue_limit:
            self._count_loss(scope, "queue_dropped", count)
            return
        self._queue.append((scope, write, args, count))
        if not self._writing:
            self._writing = True
            self._idle.clear()
            try:
                threading.Thread(target=self._flush, daemon=True, name="coding-diagnostic-journal").start()
            except RuntimeError:
                self._writing = False
                while self._queue:
                    owner, _, _, n = self._queue.popleft()
                    self._count_loss(owner, "write_failed", n)
                self._idle.set()

    def _flush(self):
        while True:
            with self._lock:
                if not self._queue:
                    self._writing = False
                    self._idle.set()
                    return
                scope, write, args, count = self._queue.popleft()
                self._inflight = (scope, count)
            failed = False
            for retry in range(4):
                try:
                    write(*args, scope=scope) if scope else write(*args)
                    break
                except sqlite3.OperationalError as exc:
                    if (getattr(exc, "sqlite_errorcode", 0) & 255) not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) or retry == 3:
                        failed = True
                        break
                    if self._abort.wait(0.05):
                        failed = True
                        break
                except (OSError, sqlite3.Error):
                    failed = True
                    break
            with self._lock:
                self._inflight = (None, 0)
                if failed:
                    self._count_loss(scope, "write_failed", count)
                    if self._closed:
                        self._shutdown_failures += count

    def trace(self, kind, agent=None, *, launch_id=None, scope=None):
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
        tag = self._tag(scope)
        return TerminalDiagnostics(
            lambda event, close_code: self._submit(tag, self._append, (kind, agent, trace_id, event, close_code), 1),
            trace_id=trace_id)

    @staticmethod
    def _columns(db, table):
        return {row[1] for row in db.execute(f"PRAGMA table_info({table})")}

    def _append(self, kind, agent, trace_id, event, close_code, *, scope=""):
        self._directory.mkdir(mode=0o700, exist_ok=True)
        with closing(sqlite3.connect(self._file, timeout=0.15)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS events (
                kind TEXT, agent TEXT, trace_id TEXT, timestamp_ms INTEGER, elapsed_ms INTEGER,
                sequence INTEGER, stage TEXT, code TEXT, exit_code INTEGER, close_code INTEGER, scope TEXT)""")
            columns = self._columns(db, "events")
            if "close_code" not in columns:
                db.execute("ALTER TABLE events ADD COLUMN close_code INTEGER")
            if "scope" not in columns:
                db.execute("ALTER TABLE events ADD COLUMN scope TEXT")
            db.execute("""INSERT INTO events (kind, agent, trace_id, timestamp_ms, elapsed_ms, sequence,
                stage, code, exit_code, close_code, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                       (kind, agent, trace_id, *asdict(event).values(), close_code, scope))
            db.execute("""DELETE FROM events WHERE kind = ? AND rowid < COALESCE(
                (SELECT rowid FROM events WHERE kind = ? ORDER BY rowid DESC LIMIT 1 OFFSET ?), 0)""",
                       (kind, kind, 255 if kind == "terminal" else 511))

    def submit_probe_events(self, events, *, scope=None):
        rows = [row for row in events if _valid_probe_event(row)]
        if rows:
            self._submit(self._tag(scope), self.record_probe_events, (rows,), len(rows))

    def record_probe_events(self, events, *, scope=""):
        rows = [(*row, scope) for row in events if _valid_probe_event(row)]
        if not rows:
            return
        self._directory.mkdir(mode=0o700, exist_ok=True)
        with closing(sqlite3.connect(self._file, timeout=0.15)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS probe_events (
                attempt_id TEXT, candidate INTEGER, stage TEXT, result TEXT, elapsed_ms INTEGER, scope TEXT)""")
            if "scope" not in self._columns(db, "probe_events"):
                db.execute("ALTER TABLE probe_events ADD COLUMN scope TEXT")
            db.executemany("INSERT INTO probe_events VALUES (?, ?, ?, ?, ?, ?)", rows)
            db.execute("""DELETE FROM probe_events WHERE rowid < COALESCE(
                (SELECT rowid FROM probe_events ORDER BY rowid DESC LIMIT 1 OFFSET 127), 0)""")

    def probe_summary(self, *, scope=None, read_status=None):
        try:
            if not self._file.exists():
                return []
            with closing(sqlite3.connect(self._file.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
                tag = self._tag(scope)
                columns = self._columns(db, "probe_events")
                if not columns:
                    return []
                field = "COALESCE(scope, '')" if "scope" in columns else "''"
                rows = db.execute(f"""SELECT attempt_id, candidate, stage, result, elapsed_ms
                    FROM probe_events WHERE {field} = ? ORDER BY rowid DESC LIMIT 48""", (tag,)).fetchall()
        except (OSError, sqlite3.Error):
            if read_status is not None:
                read_status["probe_events"] = "unavailable"
            return []
        fields = ("attempt_id", "candidate", "stage", "result", "elapsed_ms")
        return [dict(zip(fields, row)) for row in reversed(rows) if _valid_probe_event(row)]

    def summary(self, *, scope=None, read_status=None):
        try:
            if not self._file.exists():
                return []
            with closing(sqlite3.connect(self._file.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.05)) as db:
                columns = self._columns(db, "events")
                if not columns:
                    return []
                close_field = "close_code" if "close_code" in columns else "NULL"
                tag = self._tag(scope)
                field = "COALESCE(scope, '')" if "scope" in columns else "''"
                rows = db.execute(f"""SELECT kind, agent, trace_id, timestamp_ms, elapsed_ms, sequence, stage, code,
                    exit_code, {close_field} FROM events WHERE rowid IN (
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'terminal' AND {field} = ? ORDER BY rowid DESC LIMIT 64)
                    UNION ALL
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'task' AND {field} = ? ORDER BY rowid DESC LIMIT 64)
                    UNION ALL
                    SELECT rowid FROM (SELECT rowid FROM events WHERE kind = 'tunnel' AND {field} = ? ORDER BY rowid DESC LIMIT 128)
                    ) ORDER BY rowid""", (tag, tag, tag)).fetchall()
        except (OSError, sqlite3.Error):
            if read_status is not None:
                read_status["events"] = "unavailable"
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
