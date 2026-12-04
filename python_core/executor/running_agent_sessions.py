"""In-memory display metadata for Core-managed agent launches."""
from contextvars import ContextVar
from dataclasses import dataclass, field
from subprocess import TimeoutExpired
from threading import Lock
from time import time
from typing import Callable
from uuid import uuid4

from .coding_agent_diagnostics import TerminalDiagnostics

dispatch_scope = ContextVar("running_agent_dispatch_scope", default=None)
_current = ContextVar("running_agent_launch", default=None)


def account_scope(session):
    if session is None or not session.user_id:
        return None
    return (session.server_base_url.rstrip("/"), session.user_id)


class InterruptError(Exception):
    pass


class StartupInterrupted(Exception):
    """The launch was cancelled before any agent input was submitted."""


def startup_checkpoint(launch, *, seal=False, creating_process=False, cleanup=None):
    if launch is None:
        return
    with launch.lock:
        cancelled = launch.startup_cancelled
        if not cancelled:
            if seal:
                launch.startup_open = False
            if creating_process:
                launch.process_creation_entered = True
    if cancelled:
        if cleanup is not None:
            cleanup()
        raise StartupInterrupted


def close_unused_writer(writer):
    """Close a newly created, still-exclusive writer without touching a reused owner."""
    try:
        close = getattr(writer, "close_idle", None) or writer.close_stdin
        close()
    finally:
        proc = getattr(writer, "proc", None)
        if proc is not None and proc.poll() is None:
            from .bg_task_registry import interrupt_agent_process
            try:
                interrupt_agent_process(proc, lambda: True)
            except InterruptError as exc:
                if str(exc) != "session_not_running":
                    raise
            try:
                proc.wait(timeout=2)
            except TimeoutExpired as exc:
                raise InterruptError("interrupt_uncertain") from exc


def discard_unused_owner(manager, owner, writer):
    close_unused_writer(writer)
    if manager.owners.get(owner.sid) is owner:
        manager.owners.pop(owner.sid)
    key = "session:" + owner.sid
    saved = manager.ledger.get(key)
    if saved.get("writer_pid") == writer.pid:
        manager.ledger.put(key, {**saved, "writer_pid": 0})


def current_launch():
    return _current.get()


@dataclass
class Launch:
    scope: tuple
    agent: str
    task_id: str
    background: bool
    id: str = field(default_factory=lambda: uuid4().hex)
    started_at: float = field(default_factory=time)
    session_id: str = ""
    state: str = "starting"
    is_active: Callable[[], bool] | None = None
    awaiting_start: Callable[[], bool] | None = None
    stop: Callable | None = None
    interrupt_requested: bool = False
    startup_open: bool = True
    startup_cancelled: bool = False
    process_creation_entered: bool = False
    interrupt_failure: str = ""
    detached: bool = False
    diagnostics: TerminalDiagnostics | None = None
    lock: Lock = field(default_factory=Lock)

    def running(self, session_id="", *, is_active=None, awaiting_start=None, stop=None):
        with self.lock:
            if session_id:
                self.session_id = session_id
            self.state = "running"
            self.startup_open = False
            self.awaiting_start = awaiting_start
            if stop is not None:
                self.stop = stop
            if is_active is not None:
                self.is_active = is_active

    def finish_setup(self, *, failed):
        with self.lock:
            cancelled = (failed and self.startup_open and self.startup_cancelled
                         and not self.process_creation_entered)
            self.startup_open = False
            return cancelled

    def publish_process(self, stop, *, is_active=None, session_id=""):
        with self.lock:
            self.startup_open = False
            self.stop = stop
            self.is_active = is_active
            self.state = "running"
            self.session_id = session_id
            cancelled = self.startup_cancelled
        if cancelled:
            # The accepted intent is bound to this owned launch. Account
            # changes cannot redirect it to a different task or process.
            try:
                stop(lambda: True)
            except InterruptError as exc:
                if str(exc) != "interrupt_uncertain":
                    with self.lock:
                        self.interrupt_requested = False
                        if str(exc) != "session_not_running":
                            self.interrupt_failure = str(exc)


class RunningAgentSessions:
    """Track dispatches until their caller returns or their managed work ends."""

    def __init__(self, diagnostics=None):
        self._lock = Lock()
        self._launches = {}
        self._diagnostics = diagnostics

    def run(self, registry, scope, agent, task_id, background, invoke, on_startup_cancel=None):
        if scope is None:
            return invoke()
        launch = Launch(scope, agent, task_id, background)
        if self._diagnostics is not None:
            launch.diagnostics = self._diagnostics.trace("task", agent, launch_id=launch.id, scope=scope)
            if background:
                registry.track_task_diagnostics(task_id, launch.id, launch.diagnostics)
        result = None
        startup_failed = False
        with self._lock:
            self._launches[launch.id] = launch
        token = _current.set(launch)
        try:
            startup_checkpoint(launch)
            try:
                result = invoke()
            except StartupInterrupted:
                raise
            except Exception:
                startup_failed = launch.startup_open and not launch.process_creation_entered
                # A setup failure can win the race to the next checkpoint.
                if launch.finish_setup(failed=True):
                    raise StartupInterrupted from None
                raise
            if launch.finish_setup(failed=result.get("ok") is False):
                raise StartupInterrupted
            return result
        except StartupInterrupted:
            if on_startup_cancel is None:
                raise
            result = on_startup_cancel()
            return result
        finally:
            _current.reset(token)
            fields = result if isinstance(result, dict) else {}
            delivery = fields.get("delivery")
            if launch.diagnostics is not None:
                rejected = (isinstance(delivery, dict) and delivery.get("status") == "not_delivered") or (
                    fields.get("ok") is False and not delivery and not launch.process_creation_entered
                )
                if (startup_failed and result is None) or (rejected and fields.get("execution_status") is None
                                                           and not launch.process_creation_entered):
                    fields = {**fields, "execution_status": "failed"}
                if background and agent == "codex" and fields.get("deduplicated") is True:
                    registry.discard_task_diagnostics(task_id, launch.id)
                elif not background or (
                    (result is None or rejected) and registry.discard_task_diagnostics(task_id, launch.id)
                ):
                    launch.diagnostics.record_task_result(fields)
            with self._lock:
                task = self._background(registry, launch)
                if task or (launch.is_active is not None and launch.is_active()):
                    launch.detached = True
                else:
                    self._launches.pop(launch.id, None)
                self._prune(registry)

    @staticmethod
    def _background(registry, launch):
        if not launch.background:
            return None
        task = registry.running_agent_task(launch.task_id)
        if task and task[0] == launch.id and task[1] == launch.agent:
            return task
        return None

    def _prune(self, registry):
        for key, launch in list(self._launches.items()):
            if (launch.detached and not self._background(registry, launch)
                    and (launch.is_active is None or not launch.is_active())):
                del self._launches[key]

    def _groups(self, registry, scope, agent):
        self._prune(registry)
        groups = {}
        for launch in self._launches.values():
            if launch.scope != scope or launch.agent != agent:
                continue
            task = self._background(registry, launch)
            with launch.lock:
                if not task and launch.is_active is not None and not launch.is_active():
                    continue
                sid = (task[2] if task else "") or launch.session_id
                state = "running" if task else launch.state
                if launch.awaiting_start is not None and launch.awaiting_start():
                    state = "starting"
            key = ("session", sid) if sid else ("launch", launch.id)
            row, members = groups.setdefault(key, ({
                "id": launch.id, "source": "subagent", "state": state,
                "started_at": launch.started_at, "foreground": False, "background": False,
            }, []))
            members.append((launch, task))
            row["background" if launch.background else "foreground"] = True
            if state == "running":
                row["state"] = state
        return groups.values()

    @staticmethod
    def _interrupt_reason(row, members):
        if any(launch.interrupt_requested for launch, _ in members):
            return "interrupt_pending"
        if len(members) != 1:
            return "multiple_tasks"
        launch, task = members[0]
        if launch.startup_open:
            return ""
        if row["state"] == "starting":
            return "interrupt_unconfirmed"
        if launch.stop is None and (not task or not task[3]):
            return "interrupt_unsupported"
        return ""

    def snapshot(self, registry, scope, agent):
        if scope is None:
            return []
        with self._lock:
            rows = []
            for row, members in self._groups(registry, scope, agent):
                reason = self._interrupt_reason(row, members)
                row.update(can_interrupt=not reason, interrupt_reason=reason)
                if len(members) == 1 and members[0][0].interrupt_failure:
                    row["interrupt_error"] = members[0][0].interrupt_failure
                rows.append(row)
            return sorted(rows, key=lambda row: row["started_at"], reverse=True)

    def interrupt(self, registry, scope, agent, display_id, authorized):
        with self._lock:
            target = next(((row, members) for row, members in self._groups(registry, scope, agent)
                           if row["id"] == display_id), None)
            if target is None:
                raise InterruptError("session_not_running")
            row, members = target
            if not authorized():
                raise InterruptError("session_changed")
            if len(members) != 1:
                raise InterruptError("multiple_tasks")
            (launch, task), = members
            with launch.lock:
                if reason := self._interrupt_reason(row, members):
                    if reason == "interrupt_pending":
                        return
                    raise InterruptError(reason)
                launch.interrupt_requested = True
                launch.interrupt_failure = ""
                if launch.startup_open:
                    launch.startup_cancelled = True
                    return
        try:
            if launch.stop is not None:
                launch.stop(authorized)
            else:
                registry.interrupt_agent_process(launch.task_id, launch.id, authorized)
        except Exception as exc:
            if not isinstance(exc, InterruptError) or str(exc) != "interrupt_uncertain":
                with self._lock:
                    launch.interrupt_requested = False
            raise
