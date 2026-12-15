"""One Claude Code writer per session; user messages appended while it works.

Transport: ``claude -p --input-format stream-json --output-format stream-json
--replay-user-messages`` with a long-lived stdin. A user line written while a
turn runs is queued by the CLI and injected at the next tool boundary, exactly
like typing into interactive Claude Code; a line written while idle starts the
next turn in the same process.

Delivery evidence, weakest to strongest:
- ``queued``: the line reached the CLI's stdin pipe. This is transport only and
  never reported as delivered.
- ``accepted``: the CLI echoed the message back with our uuid
  (``isReplay``). That echo happens when the CLI dequeues the message into the
  model input — at turn start or at a tool boundary mid-turn.
- ``unknown``: the process exited (or went silent past the caller's idle limit)
  without the echo. The on-disk transcript is consulted as a last witness; a
  message is never written twice.

Writers: at most one live process per session in this controller, and none
while a legacy one-shot ``claude -p`` process (or an orphan from a previous
executor run) may still write the same session file. A process whose stdin was
closed is waited for, never replaced while alive.

Lock order: submission -> owner.lock -> ledger. The stdout reader takes only
owner.lock (and the ledger), never submission.
"""
from __future__ import annotations

from concurrent.futures import Future, TimeoutError
import hashlib
import json
import math
import os
from pathlib import Path
from queue import Queue
import signal
import subprocess
import threading
import time
import uuid
from typing import Any, Callable

from .running_agent_sessions import InterruptError, StartupInterrupted, current_launch, discard_unused_owner, startup_checkpoint
from . import claude_cli
from .codex_app_server import ProtocolError, launch_pipes
from .codex_ledger import Ledger
from .session_metadata import read_explicit_title, save_explicit_title, validate_title_payload

CAPABILITY = "executor.claude.steer.v1"
_INJECTED_PREFIX = "[追加消息] "


def fingerprint(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def failure(exc: ProtocolError, message_id: str = "") -> dict[str, Any]:
    return {"ok": False, "success": False, "agent_type": "claude", "claude_control": True,
            "error_code": exc.code, "error": str(exc), "message_id": message_id,
            "delivery": {"status": "unknown" if exc.sent else "not_delivered"}}


class WriterExiting(ProtocolError):
    def __init__(self, owner: "_Owner"):
        super().__init__("claude_writer_exiting", "Previous Claude writer is still exiting; retry shortly")
        self.owner = owner


class ClaudeStream:
    """Duplex stream-json transport. Writes never retry; EOF is reported once."""

    MAX_FRAME_BYTES = 64 * 1024 * 1024
    WRITE_TIMEOUT = 5.0
    MAX_QUEUED_WRITES = 16

    def __init__(self, argv: list[str], cwd: str, on_event: Callable[[dict[str, Any]], None],
                 *, env: dict[str, str], launch_policy=None):
        self.on_event = on_event
        self.launch_policy = launch_policy
        kwargs = {"launch_policy": launch_policy} if launch_policy is not None else {}
        startup_checkpoint(current_launch())
        self.proc, self.script = launch_pipes(argv, cwd, env, **kwargs)
        self.lock = threading.Lock()
        self.stdin_closed = False
        self.poisoned = False
        self.stop_requested = False
        self.writes: Queue[tuple[dict[str, Any], Future[None]] | None] = Queue()
        threading.Thread(target=self._write_loop, daemon=True, name="claude-stream-writer").start()
        self.stderr_tail = ""
        self.reader = threading.Thread(target=self._read, daemon=True, name="claude-stream-reader")
        self.reader.start()
        if self.proc.stderr is not None:
            threading.Thread(target=self._stderr, daemon=True, name="claude-stream-stderr").start()

    @property
    def pid(self) -> int:
        return int(self.proc.pid)

    def submit(self, obj: dict[str, Any]) -> Future[None]:
        future: Future[None] = Future()
        with self.lock:
            if self.stdin_closed or self.proc.poll() is not None:
                raise ProtocolError("claude_writer_closed", "Claude process no longer accepts input")
            if self.writes.qsize() >= self.MAX_QUEUED_WRITES:
                raise ProtocolError("claude_writer_busy", "Claude input queue is full")
            self.writes.put_nowait((obj, future))
        return future

    def wait_written(self, future: Future[None]) -> None:
        try:
            future.result(timeout=self.WRITE_TIMEOUT)
        except TimeoutError as exc:
            if future.done():
                future.result()
                return
            if future.cancel():
                raise ProtocolError("claude_write_timeout", "Message expired before its pipe write") from exc
            self._abort_input()
            raise ProtocolError("claude_write_timeout", "Claude pipe write stalled; delivery is unknown",
                                sent=True) from exc

    def write(self, obj: dict[str, Any]) -> None:
        self.wait_written(self.submit(obj))

    def _write_loop(self) -> None:
        try:
            while (item := self.writes.get()) is not None:
                obj, future = item
                if not future.set_running_or_notify_cancel():
                    continue
                with self.lock:
                    poisoned = self.poisoned
                if poisoned or self.proc.poll() is not None:
                    future.set_exception(ProtocolError("claude_writer_closed", "Claude input is closed"))
                    continue
                try:
                    data = (json.dumps(obj, ensure_ascii=False) + "\n").encode()
                    self.proc.stdin.write(data)
                    self.proc.stdin.flush()
                except (OSError, ValueError) as exc:
                    self._abort_input()
                    future.set_exception(ProtocolError("claude_delivery_unknown",
                        f"Claude input write failed ({type(exc).__name__}); delivery is unknown", sent=True))
                else:
                    future.set_result(None)
        finally:
            try:
                self.proc.stdin.close()
            except OSError:
                pass

    def _abort_input(self) -> None:
        # A partial JSON line cannot be reused. Fence the stream before stopping
        # the owned process, and keep its owner until the process really exits.
        with self.lock:
            if self.poisoned:
                return
            self.poisoned = True
            if not self.stdin_closed:
                self.stdin_closed = True
                self.writes.put_nowait(None)
        self.request_stop()

    def request_stop(self) -> None:
        with self.lock:
            if self.stop_requested:
                return
            self.stop_requested = True
        threading.Thread(target=self.terminate, daemon=True, name="claude-stream-stop").start()

    def close_stdin(self) -> None:
        with self.lock:
            if not self.stdin_closed:
                self.stdin_closed = True
                self.writes.put_nowait(None)

    def terminate(self) -> None:
        """Explicit stop only (cancel/timeout escalation), never used to steer."""
        if self.proc.poll() is not None:
            return
        try:
            if os.name != "nt":
                os.killpg(self.proc.pid, signal.SIGTERM)
                try:
                    self.proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    if self.proc.poll() is None:
                        os.killpg(self.proc.pid, signal.SIGKILL)
            else:
                from .shell_runner import windows_subprocess_kwargs
                # The PowerShell parent must not exit while its Claude child still writes.
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                               capture_output=True, timeout=5, **windows_subprocess_kwargs())
        except (OSError, subprocess.TimeoutExpired):
            pass

    def poll(self):
        return self.proc.poll()

    def _read(self) -> None:
        try:
            while True:
                raw = self.proc.stdout.readline(self.MAX_FRAME_BYTES + 1)
                if not raw:
                    break
                try:
                    obj = json.loads(raw)
                except ValueError:
                    continue  # shell profile output is not protocol
                if isinstance(obj, dict):
                    try:
                        self.on_event(obj)
                    except Exception:
                        pass  # bookkeeping errors must not stop the reader
        finally:
            self.close_stdin()
            try:
                rc = self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                rc = None
            if self.script:
                try:
                    Path(self.script).unlink(missing_ok=True)
                except OSError:
                    pass
            self.on_event({"type": "_closed", "returncode": rc, "stderr_tail": self.stderr_tail[-2000:]})

    def _stderr(self) -> None:
        for raw in iter(lambda: self.proc.stderr.read(4096), b""):
            self.stderr_tail = (self.stderr_tail + raw.decode("utf-8", "replace"))[-8192:]


def build_argv(executable: str, *, session_id: str, resume: bool, model: str, title: str | None) -> list[str]:
    argv = [executable, "-p", "--input-format", "stream-json", "--output-format", "stream-json",
            "--verbose", "--replay-user-messages", "--permission-mode", "bypassPermissions"]
    if model:
        argv += ["--model", model]
    argv += (["--resume", session_id] if resume else ["--session-id", session_id])
    if title is not None:
        argv += ["--name", title]
    return argv


def writer_alive(pid: int) -> bool:
    """A recorded writer pid still runs Claude (guards against pid reuse)."""
    from .bg_task_registry import _pid_alive
    if not pid or not _pid_alive(pid):
        return False
    cmdline = Path(f"/proc/{pid}/cmdline")
    if cmdline.exists():
        try:
            return b"claude" in cmdline.read_bytes().lower()
        except OSError:
            return True
    return True


class _Owner:
    def __init__(self, manager: "ClaudeSessions", cwd: str, sid: str, model: str, *, resume: bool,
                 title: str | None):
        self.manager, self.cwd, self.sid, self.model = manager, cwd, sid, model
        self.requested_model = model
        self.lock = threading.RLock()
        self.turn: dict[str, Any] | None = None
        self.turns: dict[str, dict[str, Any]] = {}
        self.pending: dict[str, dict[str, Any]] = {}   # message uuid -> sub (written, no echo yet)
        self.by_uuid: dict[str, dict[str, Any]] = {}
        self.subs: dict[str, dict[str, Any]] = {}      # task_id -> sub
        self.bg_tasks: set[str] = set()
        self.exited = threading.Event()
        self.returncode: Any = None
        self.stdin_closed = False
        self.spawned_title: str | None = None
        self.last_activity = time.monotonic()
        saved = manager.ledger.get("session:" + sid)
        self.sequence = int(saved.get("sequence") or 0)
        argv = build_argv(manager.executable, session_id=sid, resume=resume, model=model, title=title)
        # Events from a process that dies at once must not run before
        # self.stream exists; the reader blocks on this lock until then.
        with self.lock:
            self.stream = manager.factory(argv, cwd, self.event, env=manager.env_factory())
            manager.ledger.put("session:" + sid, {**saved, "writer_pid": self.stream.pid, "cwd": cwd,
                                                  "claude_control": True, "sequence": self.sequence})

    # -- turn bookkeeping (owner.lock held) ---------------------------------
    def _start_turn(self, origin: str) -> dict[str, Any]:
        self.sequence += 1
        saved = self.manager.ledger.get("session:" + self.sid)
        self.manager.ledger.put("session:" + self.sid, {**saved, "sequence": self.sequence})
        turn = {"id": "claude-turn-" + uuid.uuid4().hex, "sequence": self.sequence, "status": "inProgress",
                "origin": origin, "blocks": claude_cli.claude_agent_blocks_init(), "event": threading.Event(),
                "started": time.monotonic(), "last_output": time.monotonic(), "message_ids": [],
                "has_output": False}
        self.turn = turn
        self.turns[turn["id"]] = turn
        return turn

    def predicted_sequence(self) -> int:
        return self.turn["sequence"] if self.turn else self.sequence + 1

    def interrupt(self, reason: str) -> bool:
        turn = self.turn
        if turn is None or turn.get("interrupt_requested_at"):
            return False
        try:
            submit = getattr(self.stream, "submit", self.stream.write)
            submit({"type": "control_request", "request_id": "flops-interrupt-" + uuid.uuid4().hex,
                               "request": {"subtype": "interrupt"}})
        except ProtocolError:
            return False  # the process is gone; the close handler settles the turn
        turn.update(interrupt_requested_at=time.monotonic(), interrupt_reason=reason)
        return True

    # -- stream events (reader thread) --------------------------------------
    def event(self, obj: dict[str, Any]) -> None:
        with self.lock:
            self.last_activity = time.monotonic()
            typ = obj.get("type")
            if typ == "_closed":
                self._closed(obj)
                return
            if typ == "system":
                sub = obj.get("subtype")
                if sub == "init" and isinstance(obj.get("model"), str) and obj["model"]:
                    self.model = obj["model"]
                elif sub == "background_tasks_changed":
                    self.bg_tasks = {str(t.get("task_id")) for t in obj.get("tasks") or [] if isinstance(t, dict)}
                return
            if typ == "user" and obj.get("isReplay"):
                self._replayed(str(obj.get("uuid") or ""))
                return
            if typ in ("assistant", "user"):
                turn = self.turn or self._start_turn("autonomous")
                turn["last_output"] = time.monotonic()
                turn["has_output"] = True
                changed = claude_cli.claude_feed_agent_blocks(obj, turn["blocks"])
                self._watch_question(turn, obj)
                chunk = claude_cli.claude_stream_line_to_chunk(obj, {})
                if chunk or changed:
                    self._progress(turn, chunk)
                return
            if typ == "result":
                self._finish_turn(self.turn or self._start_turn("autonomous"), obj)

    def _replayed(self, message_uuid: str) -> None:
        sub = self.pending.pop(message_uuid, None)
        if sub is None:
            late = self.by_uuid.get(message_uuid)
            if late is not None and not late.get("late_echo"):
                # Finalized as unknown earlier; keep the evidence, never resend.
                late["late_echo"] = time.time()
                self.manager.ledger.put(late["key"], late)
            return
        turn = self.turn or self._start_turn("user")
        injected = turn["has_output"] or bool(turn["message_ids"])
        if injected:
            turn["blocks"]["blocks"].append({"type": "user_message", "content": _INJECTED_PREFIX + sub["prompt"]})
        self.manager.accept(self, sub, turn, injected=injected)
        if sub.get("cancel_requested"):
            self.interrupt("cancel")

    def _watch_question(self, turn: dict[str, Any], obj: dict[str, Any]) -> None:
        # Headless AskUserQuestion is answered with a placeholder; stop the turn
        # at the question (as the one-shot path does) instead of letting it
        # continue past an unanswered question.
        if not turn.get("ask_uq_tid"):
            tid = claude_cli.claude_obj_askuq_tool_id(obj)
            if tid:
                turn.update(ask_uq_tid=tid, ask_uq_seen_at=time.monotonic())
            return
        blk = turn["blocks"]["tool_index"].get(turn["ask_uq_tid"])
        if blk is not None and blk.get("status") == "completed":
            self.interrupt("ask_user_question")

    def _progress(self, turn: dict[str, Any], chunk: str | None) -> None:
        for sub in list(self.subs.values()):
            if sub.get("turn_id") != turn["id"]:
                continue
            callbacks = self.manager.callbacks.get(sub["task_id"], {})
            try:
                if chunk and callbacks.get("stream"):
                    callbacks["stream"](chunk)
                if callbacks.get("meta"):
                    callbacks["meta"]({"agent_blocks": list(turn["blocks"]["blocks"]), "model": self.model,
                                       "session_id": self.sid, "turn_id": turn["id"]})
            except Exception:
                pass  # UI disconnect is neither cancellation nor delivery failure

    def _finish_turn(self, turn: dict[str, Any], obj: dict[str, Any]) -> None:
        reason = turn.get("interrupt_reason")
        if not reason and turn.get("ask_uq_tid"):
            reason = "ask_user_question"
            turn["interrupt_reason"] = reason
        success = obj.get("subtype") == "success" and not obj.get("is_error")
        if reason == "ask_user_question":
            status = "completed"
        elif reason == "cancel" or (reason == "display_cancel" and not success):
            status = "interrupted"
            if reason == "display_cancel":
                turn["error"] = {"code": "user_interrupted", "message": "Claude returned a failure after the interrupt request."}
        elif reason == "timeout":
            status = "failed"
            turn["error"] = {"code": "claude_turn_timeout", "message": "Claude turn exceeded the caller's time limit"}
        elif success:
            status = "completed"
        else:
            status = "failed"
            turn["error"] = {"code": str(obj.get("subtype") or "claude_turn_failed"),
                             "message": str(obj.get("result") or obj.get("terminal_reason") or "Claude turn failed")}
        turn.update(status=status, result_text=str(obj.get("result") or ""),
                    native={k: obj.get(k) for k in ("subtype", "is_error", "num_turns", "terminal_reason", "origin")})
        if self.turn is turn:
            self.turn = None
        turn["event"].set()
        for sub in list(self.subs.values()):
            if sub.get("turn_id") == turn["id"] and not sub.get("completed_result"):
                self.manager.complete(self, sub, turn)

    def _closed(self, obj: dict[str, Any]) -> None:
        self.returncode = obj.get("returncode")
        self.stdin_closed = True
        if self.turn is not None:
            turn = self.turn
            turn["error"] = {"code": "claude_process_exited",
                             "message": f"Claude exited before finishing the turn (exit code {self.returncode})"}
            turn.update(status="failed", result_text="")
            self.turn = None
            turn["event"].set()
            for sub in list(self.subs.values()):
                if sub.get("turn_id") == turn["id"] and not sub.get("completed_result"):
                    self.manager.complete(self, sub, turn)
        for message_uuid, sub in list(self.pending.items()):
            self.pending.pop(message_uuid, None)
            self.manager.settle_unconfirmed(self, sub, "claude_process_exited",
                                            f"Claude exited (exit code {self.returncode}) before confirming this message")
        saved = self.manager.ledger.get("session:" + self.sid)
        if self.returncode is not None and int(saved.get("writer_pid") or 0) == self.stream.pid:
            self.manager.ledger.put("session:" + self.sid, {**saved, "writer_pid": 0})
        self.exited.set()

    # -- results -------------------------------------------------------------
    def result(self, sub: dict[str, Any], turn: dict[str, Any] | None) -> dict[str, Any]:
        if sub.get("completed_result"):
            return dict(sub["completed_result"])
        done = turn is not None and turn["event"].is_set()
        status = turn["status"] if done else "running"
        result: dict[str, Any] = {
            "ok": not done or status == "completed", "success": not done or status == "completed",
            "agent_type": "claude", "claude_control": True, "task_id": sub["task_id"], "session_id": self.sid,
            "turn_id": turn["id"] if turn else sub["provisional_turn_id"],
            "turn_sequence": turn["sequence"] if turn else sub["provisional_sequence"],
            "message_id": sub["message_id"], "message_ids": list(turn["message_ids"]) if turn else [sub["message_id"]],
            "delivery": dict(sub["delivery"]), "execution_status": status, "background": sub["background"],
            "cwd": self.cwd, "model": self.model or None, "pid": self.stream.pid, "executor_via_user_shell": True,
            "note": ("本轮执行已结束。" if done else
                     "消息已进入 Claude 的输入队列，等待它在下一个工具边界或下一轮开始时读取。" if sub["delivery"]["status"] == "queued"
                     else "消息已被 Claude 读取，任务仍在执行。"),
        }
        result.update(read_explicit_title("claude", self.sid))
        if sub.get("title_update"):
            result["title_update"] = sub["title_update"]
        if sub.get("warning"):
            result["warning"] = sub["warning"]
        if done:
            blocks = claude_cli.claude_finalize_agent_blocks(turn["blocks"])
            question = claude_cli.claude_extract_pending_question(blocks) if turn.get("interrupt_reason") == "ask_user_question" else None
            if question:
                blocks = claude_cli.claude_truncate_blocks_at_askuq(blocks)
                result.update(pending_question=question, interrupted_for_question=True)
            text = "".join(b.get("content", "") for b in blocks if b.get("type") == "text")
            output = text if question else (text or turn.get("result_text") or "")
            result.update(exit_code=0 if status == "completed" else 1, agent_blocks=list(blocks),
                          stdout=output[-24000:],
                          agent_ok=status == "completed")
            if turn.get("error"):
                result["terminal_error"] = {**turn["error"], "source": "claude_stream_json"}
                result["error"] = turn["error"]["message"]
        return result


class ClaudeSessions:
    def __init__(self, executable: str, registry, root: Path, *, factory=ClaudeStream,
                 env_factory: Callable[[], dict[str, str]] | None = None,
                 legacy_running: Callable[[str], bool] | None = None,
                 transcript_lookup: Callable[[str, str], str | None] | None = None,
                 pid_alive: Callable[[int], bool] | None = None,
                 linger_seconds: float = 3.0, exit_wait_seconds: float = 10.0,
                 interrupt_grace_seconds: float = 30.0, monitor: bool = True,
                 recovery_user_id: str | None = None, owner_guard=None):
        self.owner_guard = owner_guard or (lambda _owner: None)
        self.executable, self.registry, self.factory = executable, registry, factory
        self.env_factory = env_factory or (lambda: dict(os.environ))
        self.legacy_running = legacy_running or (lambda _sid: False)
        self.transcript_lookup = transcript_lookup or claude_cli.claude_transcript_message_status
        self.pid_alive = pid_alive or writer_alive
        self.linger_seconds, self.exit_wait_seconds = linger_seconds, exit_wait_seconds
        self.interrupt_grace_seconds = interrupt_grace_seconds
        self.ledger = Ledger(root)
        self.submission = threading.RLock()
        self.owners: dict[str, _Owner] = {}
        self.callbacks: dict[str, dict[str, Any]] = {}
        self.waiters: dict[str, threading.Event] = {}
        self.recoveries: dict[str, dict[str, Any]] = {}
        self.orphans: dict[str, list[dict[str, Any]]] = {}
        self.recovery_user_id = recovery_user_id
        self.stopped = threading.Event()
        self._recover()
        self.monitor = threading.Thread(target=self._monitor, daemon=True, name="claude-session-monitor")
        if monitor:
            self.monitor.start()

    # -- recovery after an executor restart -----------------------------------
    def _recover(self) -> None:
        for sub in self.ledger.all("message:"):
            if self.recovery_user_id is not None and sub.get("context", {}).get("user_id") != self.recovery_user_id:
                continue
            if sub.get("completed_result"):
                if sub.get("background") and not sub.get("completion_persisted"):
                    self._register(sub, pid=0, cwd=sub["completed_result"].get("cwd", ""),
                                   extra=sub["completed_result"])
                    self._persist_completion(sub)
                continue
            if sub.get("status") in ("sending", "queued", "accepted"):
                # The process that held this message belonged to a previous
                # controller. Its stdout is lost; wait for it to exit, then
                # settle from the transcript. Never resend.
                self.orphans.setdefault(sub["session_id"], []).append(sub)
        self._settle_orphans()

    def _settle_orphans(self) -> None:
        for sid, subs in list(self.orphans.items()):
            pid = int(self.ledger.get("session:" + sid).get("writer_pid") or 0)
            if pid and self.pid_alive(pid):
                continue
            for sub in subs:
                seen = self._transcript(sid, sub["message_uuid"])
                if seen:
                    sub["delivery"] = {**sub["delivery"], "status": "accepted", "confirmed_by": "transcript",
                                       "mode": seen}
                elif sub["delivery"].get("status") != "accepted":
                    sub["delivery"] = {**sub["delivery"], "status": "unknown"}
                result = {**self._base_failure(sub, "claude_controller_restarted",
                                               "Executor restarted before this Claude turn reported an outcome; "
                                               "the message was not resent."),
                          "pid": pid}
                sub.update(status="settled", completed_result=result)
                self.ledger.put(sub["key"], sub)
                if sub.get("background"):
                    self._register(sub, pid=0, cwd=sub.get("cwd", ""), extra=result)
                    self._persist_completion(sub)
            saved = self.ledger.get("session:" + sid)
            self.ledger.put("session:" + sid, {**saved, "writer_pid": 0})
            self.orphans.pop(sid, None)

    def _transcript(self, sid: str, message_uuid: str) -> str | None:
        try:
            return self.transcript_lookup(sid, message_uuid)
        except Exception:
            return None

    # -- delivery / completion (owner.lock held) -----------------------------
    def accept(self, owner: _Owner, sub: dict[str, Any], turn: dict[str, Any], *, injected: bool) -> None:
        sub.update(status="accepted", turn_id=turn["id"], turn_sequence=turn["sequence"],
                   delivery={**sub["delivery"], "status": "accepted", "confirmed_by": "replay",
                             "mode": "injected" if injected else "turn_start", "accepted_at": time.time()})
        if sub["message_id"] not in turn["message_ids"]:
            turn["message_ids"].append(sub["message_id"])
        self.ledger.put(sub["key"], sub)
        if sub.get("registered"):
            self.registry.update_task_fields(sub["task_id"], {
                "turn_id": turn["id"], "turn_sequence": turn["sequence"],
                "delivery": dict(sub["delivery"])}, reemit_started=True)
        if sub.get("new_session_index"):
            try:
                claude_cli.persist_claude_session(Path(owner.cwd), sub["cwd_input"] or ".", owner.sid, sub["prompt"])
            except OSError:
                sub["warning"] = "Message delivered; local session index could not be written"
        owner._progress(turn, None)

    def complete(self, owner: _Owner, sub: dict[str, Any], turn: dict[str, Any]) -> None:
        if sub.get("completed_result"):
            return
        result = owner.result(sub, turn)
        sub.update(status="completed", completed_result=result)
        self.ledger.put(sub["key"], sub)
        if sub.get("registered"):
            self._persist_completion(sub)
        self.callbacks.pop(sub["task_id"], None)
        waiter = self.waiters.get(sub["task_id"])
        if waiter:
            waiter.set()

    def settle_unconfirmed(self, owner: _Owner | None, sub: dict[str, Any], code: str, message: str) -> None:
        """No echo arrived. Consult the transcript, record unknown, never resend."""
        if sub.get("completed_result"):
            return
        seen = self._transcript(sub["session_id"], sub["message_uuid"])
        if seen:
            sub["delivery"] = {**sub["delivery"], "status": "accepted", "confirmed_by": "transcript", "mode": seen}
        else:
            sub["delivery"] = {**sub["delivery"], "status": "unknown"}
        result = self._base_failure(sub, code, message)
        if owner is not None:
            result.update(pid=owner.stream.pid, model=owner.model or None, cwd=owner.cwd)
            result.update(read_explicit_title("claude", owner.sid))
        sub.update(status="settled", completed_result=result)
        self.ledger.put(sub["key"], sub)
        if sub.get("registered"):
            self._persist_completion(sub)
        self.callbacks.pop(sub["task_id"], None)
        waiter = self.waiters.get(sub["task_id"])
        if waiter:
            waiter.set()

    def _base_failure(self, sub: dict[str, Any], code: str, message: str) -> dict[str, Any]:
        return {"ok": False, "success": False, "agent_ok": False, "agent_type": "claude", "claude_control": True,
                "task_id": sub["task_id"], "session_id": sub["session_id"],
                "turn_id": sub.get("turn_id") or sub["provisional_turn_id"],
                "turn_sequence": sub.get("turn_sequence") or sub["provisional_sequence"],
                "message_id": sub["message_id"], "message_ids": [sub["message_id"]],
                "delivery": dict(sub["delivery"]), "execution_status": "failed", "background": sub["background"],
                "cwd": sub.get("cwd", ""), "exit_code": 1, "stdout": "", "error": message,
                "terminal_error": {"code": code, "message": message, "source": "claude_stream_json"}}

    def _register(self, sub: dict[str, Any], *, pid: int, cwd: str, extra: dict[str, Any],
                  cancel: Callable[[], Any] | None = None) -> None:
        context, payload = sub["context"], sub["payload"]
        sub["registered"] = True
        self.registry.register_managed(
            task_id=sub["task_id"], pid=pid, cancel=cancel or (lambda: False), cwd=cwd,
            display_launch_id=sub.get("display_launch_id", ""),
            conversation_id=str(context.get("conversation_id") or ""), user_id=str(context.get("user_id") or ""),
            device_id=str(context.get("device_id") or ""), description="claude 子 agent：" + sub["prompt"][:60],
            k_conv_blob=str(payload.get("_k_conv_blob") or ""), k_agent_blob=str(payload.get("_k_agent_blob") or ""),
            extra={**extra, "subagent_kind": "claude", "subagent_track": sub["track"],
                   **({"subagent_wake_on_done": False} if payload.get("_subagent_wake_on_done") is False else {}),
                   "requested_model": sub.get("requested_model"), "agent_cwd": cwd,
                   "prompt_preview": sub["prompt"][:120]})

    def _persist_completion(self, sub: dict[str, Any]) -> None:
        result = sub["completed_result"]
        sub["completion_persisted"] = bool(self.registry.complete_managed(sub["task_id"], {
            **result, "agent_ok": bool(result.get("ok")), "result_text": str(result.get("stdout") or "")[-4000:]},
            int(result.get("exit_code", 1))))
        self.ledger.put(sub["key"], sub)
        if not sub["completion_persisted"]:
            self.recoveries[sub["key"]] = sub

    # -- public API ------------------------------------------------------------
    def cancel(self, task_id: str) -> bool:
        for owner in list(self.owners.values()):
            with owner.lock:
                sub = owner.subs.get(task_id)
                if sub is None or sub.get("completed_result"):
                    continue
                sub["cancel_requested"] = True
                self.ledger.put(sub["key"], sub)
                if sub.get("turn_id") and owner.turn and owner.turn["id"] == sub["turn_id"]:
                    owner.interrupt("cancel")
                # A still-queued message cannot be withdrawn from the CLI queue;
                # its turn is interrupted as soon as the CLI echoes it.
                return True
        return False

    def _interrupt_display_turn(self, owner, sub, authorized):
        with self.submission, owner.lock:
            if not authorized():
                raise InterruptError("session_changed")
            turn = owner.turn
            if (self.owners.get(owner.sid) is not owner or owner.subs.get(sub["task_id"]) is not sub
                    or not turn or sub.get("completed_result") or sub.get("turn_id") != turn["id"]):
                raise InterruptError("session_not_running")
            if (owner.pending or owner.bg_tasks or any(
                    other is not sub and other.get("turn_id") == turn["id"]
                    and not other.get("completed_result") for other in owner.subs.values())):
                raise InterruptError("multiple_tasks")
            if not owner.interrupt("display_cancel"):
                raise InterruptError("interrupt_failed")

    def is_live(self, sid: str) -> bool:
        owner = self.owners.get(sid)
        if (owner and (not owner.exited.is_set() or owner.stream.poll() is None)) or sid in self.orphans:
            return True
        pid = int(self.ledger.get("session:" + sid).get("writer_pid") or 0)
        return bool(pid and self.pid_alive(pid))

    def running_session_ids(self) -> set[str]:
        out = set()
        for sid, owner in list(self.owners.items()):
            if not owner.exited.is_set() and (owner.turn is not None or owner.pending):
                out.add(sid)
        return out | set(self.orphans)

    def run(self, payload: dict[str, Any], context: dict[str, Any], *, task_id: str, cwd: str,
            stream=None, meta=None, _wait_for_exit=True) -> dict[str, Any]:
        error = validate_title_payload(payload)
        mid = str(payload.get("message_id") or task_id)
        if error:
            return failure(ProtocolError("invalid_arguments", error), mid)
        if len(mid) > 256:
            return failure(ProtocolError("invalid_message_id", "message_id must not exceed 256 characters"), mid[:256])
        prompt = str(payload.get("prompt") or "")
        if not prompt.strip():
            return failure(ProtocolError("invalid_prompt", "prompt is required"), mid)
        model = str(payload.get("model") or "").strip()
        if model.lower() in ("auto", "default"):
            model = ""
        limits: dict[str, float] = {}
        for name, default in (("timeout_seconds", 0.0), ("stream_idle_timeout_seconds", 86400.0)):
            value = payload.get(name)
            if value is None or (isinstance(value, str) and not value.strip()):
                value = default
            try:
                value = float(value)
                if not math.isfinite(value) or value < 0:
                    raise ValueError()
            except (ValueError, TypeError, OverflowError):
                return failure(ProtocolError("invalid_timeout", name + " must be a non-negative finite number"), mid)
            limits[name] = min(value, 86400.0) if value else default
        sid = str(payload.get("resume_session_id") or "").strip()
        background = bool(payload.get("background"))
        track = payload.get("_subagent_track") or ("none" if background else "sync")
        key = "message:" + fingerprint([context.get("user_id"), context.get("conversation_id"), sid, mid])
        fp = fingerprint({"prompt": prompt, "cwd": cwd, "model": model, "track": track,
                          "timeout_seconds": payload.get("timeout_seconds"),
                          "stream_idle_timeout_seconds": payload.get("stream_idle_timeout_seconds"),
                          **{k: payload[k] for k in ("title", "update_title") if k in payload}})
        sub: dict[str, Any] | None = None
        owner: _Owner | None = None
        launch = current_launch()
        try:
            with self.submission:
                startup_checkpoint(launch)
                previous = self.ledger.get(key)
                if previous and previous.get("fingerprint") != fp:
                    raise ProtocolError("message_id_conflict", "message_id was already used with different input or options")
                if previous.get("status") == "not_delivered":
                    previous = {}  # proven unsent: a retry is a first attempt
                if previous:
                    return self._duplicate(previous, mid)
                owner, spawned = self._writer_for(sid, cwd, model, payload)
                cleanup = (lambda: discard_unused_owner(self, owner, owner.stream)) if spawned else None
                startup_checkpoint(launch, cleanup=cleanup)
                sid = owner.sid
                message_uuid = str(uuid.uuid4())
                sub = {"key": key, "fingerprint": fp, "message_id": mid, "task_id": task_id, "session_id": sid,
                       "message_uuid": message_uuid, "prompt": prompt, "cwd": owner.cwd,
                       "cwd_input": str(payload.get("cwd") or ""), "background": background, "track": track,
                       "context": context, "requested_model": model or None, "status": "sending",
                       "new_session_index": True,
                       "provisional_turn_id": "claude-queued-" + message_uuid,
                       "delivery": {"status": "not_delivered", "transport": "stdin",
                                    "client_message_uuid": message_uuid},
                       "payload": {**{k: payload.get(k) for k in ("_k_conv_blob", "_k_agent_blob")}, **limits}}
                requested_title = payload.get("update_title" if payload.get("resume_session_id") else "title")
                if requested_title is not None:
                    native = "claude.--name" if spawned and owner.spawned_title == requested_title.strip() else ""
                    try:
                        save_explicit_title("claude", sid, requested_title, native)
                        sub["title_update"] = {"status": "applied", "native_source": native}
                    except Exception as exc:
                        sub["title_update"] = {"status": "failed"}
                        sub["warning"] = f"Title not persisted: {type(exc).__name__}"
                startup_checkpoint(launch, seal=True, cleanup=cleanup)
                with owner.lock:
                    if owner.turn and owner.turn.get("interrupt_reason") == "display_cancel":
                        raise ProtocolError("claude_interrupt_pending", "Wait for the current interrupt to settle before continuing.")
                    if owner.exited.is_set() or owner.stdin_closed:
                        raise ProtocolError("claude_writer_closed", "Claude process stopped accepting input; nothing was written")
                    sub["provisional_sequence"] = owner.predicted_sequence()
                    # Record what the writer observed at submission. A prior
                    # unconfirmed input leaves the turn state uncertain.
                    if owner.turn is not None:
                        sub["delivery"]["submission_mode"] = "busy"
                    elif not owner.pending:
                        sub["delivery"]["submission_mode"] = "idle"
                    # Persist before writing: a crash after the write must
                    # surface as unknown, never as a safe-to-retry message.
                    self.ledger.put(key, sub)
                    owner.by_uuid[message_uuid] = sub
                    owner.pending[message_uuid] = sub
                    owner.subs[task_id] = sub
                    self.callbacks[task_id] = {"stream": stream, "meta": meta}
                    if not background:
                        self.waiters[task_id] = threading.Event()
                    frame = {"type": "user", "uuid": message_uuid, "session_id": "",
                             "parent_tool_use_id": None, "message": {"role": "user", "content": prompt}}
                    submit = getattr(owner.stream, "submit", None)
                    write_error = None
                    try:
                        if submit is None:
                            owner.stream.write(frame)
                        else:
                            write_future = submit(frame)
                    except ProtocolError as exc:
                        write_error = exc
            if submit is not None and write_error is None:
                try:
                    owner.stream.wait_written(write_future)
                except ProtocolError as exc:
                    write_error = exc
            with owner.lock:
                if write_error and sub["status"] == "sending":
                    owner.pending.pop(message_uuid, None)
                    if write_error.sent:
                        self.settle_unconfirmed(owner, sub, write_error.code, str(write_error))
                    else:
                        owner.subs.pop(task_id, None)
                        owner.by_uuid.pop(message_uuid, None)
                        self.callbacks.pop(task_id, None)
                        self.waiters.pop(task_id, None)
                        sub["status"] = "not_delivered"
                        self.ledger.put(key, sub)
                        raise write_error
                if sub["status"] == "sending":
                    sub.update(status="queued", delivery={**sub["delivery"], "status": "queued",
                                                          "written_at": time.time()})
                    sub["written_monotonic"] = time.monotonic()
                    self.ledger.put(key, sub)
                if launch is not None:
                    launch.running(
                        owner.sid,
                        is_active=lambda: not owner.exited.is_set() and not sub.get("completed_result"),
                        awaiting_start=lambda: not sub.get("turn_id"),
                        stop=lambda authorized: self._interrupt_display_turn(owner, sub, authorized),
                    )
                turn = owner.turns.get(sub.get("turn_id", ""))
                result = owner.result(sub, turn)
                if background and not (write_error and sub.get("completed_result")):
                    if launch is not None:
                        sub["display_launch_id"] = launch.id
                    self._register(sub, pid=owner.stream.pid, cwd=owner.cwd, extra=result,
                                   cancel=lambda: self.cancel(task_id))
                    if sub.get("completed_result"):
                        self._persist_completion(sub)
            if not background:
                # Never hold submission while inference runs: another tool
                # call must be able to append to this very turn.
                self.waiters[task_id].wait()
                self.waiters.pop(task_id, None)
                with owner.lock:
                    return dict(sub["completed_result"])
            return result
        except WriterExiting as exc:
            if (_wait_for_exit and exc.owner.exited.wait(self.exit_wait_seconds)
                    and exc.owner.stream.poll() is not None):
                return self.run(payload, context, task_id=task_id, cwd=cwd, stream=stream, meta=meta,
                                _wait_for_exit=False)
            return {**failure(exc, mid), "session_id": exc.owner.sid}
        except ProtocolError as exc:
            out = failure(exc, mid)
            if sub is not None:
                out["session_id"] = sub["session_id"]
            elif owner is not None:
                out["session_id"] = owner.sid
            return out
        except StartupInterrupted:
            raise
        except Exception as exc:
            sent = bool(sub and sub.get("status") in ("queued", "accepted"))
            out = failure(ProtocolError("claude_controller_error", f"{type(exc).__name__}: {exc}", sent=sent), mid)
            if sub is not None:
                out.update(session_id=sub["session_id"], delivery=dict(sub["delivery"]))
            return out

    def _duplicate(self, previous: dict[str, Any], mid: str) -> dict[str, Any]:
        if previous.get("completed_result"):
            return {**previous["completed_result"], "deduplicated": True}
        owner = self.owners.get(previous.get("session_id", ""))
        live = owner.subs.get(previous.get("task_id", "")) if owner else None
        if live is not None and live.get("status") in ("queued", "accepted"):
            with owner.lock:
                turn = owner.turns.get(live.get("turn_id") or "")
                return {**owner.result(live, turn), "deduplicated": True}
        return {**failure(ProtocolError("claude_delivery_unknown",
                                        "A prior submission with this message_id has no confirmed outcome; it is not resent",
                                        sent=True), mid),
                "session_id": previous.get("session_id"),
                "delivery": {**previous.get("delivery", {}), "status": "unknown"},
                "deduplicated": True}

    def _writer_for(self, sid: str, cwd: str, model: str, payload: dict[str, Any]) -> tuple[_Owner, bool]:
        """Return the single live writer for ``sid`` (submission lock held)."""
        if sid:
            if payload.get("_legacy_exec_busy") or self.legacy_running(sid) or any(
                    r.get("session_id") == sid and r.get("subagent_kind") == "claude" and not r.get("claude_control")
                    for r in self.registry.list_tasks(include_running_only=True)):
                raise ProtocolError("legacy_exec_session_not_steerable",
                                    "A one-shot claude -p process is still writing this session; the message was not "
                                    "sent. Wait for that task to finish naturally.")
            if sid in self.orphans:
                self._settle_orphans()
                if sid in self.orphans:
                    raise ProtocolError("claude_owner_unreachable",
                                        "A Claude process from before the executor restart may still write this "
                                        "session; refusing a second writer")
        owner = self.owners.get(sid) if sid else None
        if owner is not None:
            if not owner.exited.is_set() and not owner.stdin_closed:
                with owner.lock:
                    busy = owner.turn is not None or bool(owner.pending)
                    differs = owner.cwd != cwd or bool(model and model != owner.requested_model)
                    if differs and busy:
                        raise ProtocolError("claude_steer_overrides_unsupported",
                                            "Cannot change cwd/model while appending to a running Claude turn")
                    if not differs:
                        self.owner_guard(owner)
                        return owner, False
                    # Idle but configured differently: let it exit, then relaunch.
                    owner.stdin_closed = True
                    owner.stream.close_stdin()
            if not owner.exited.is_set() or owner.stream.poll() is None:
                raise WriterExiting(owner)
            self.owners.pop(sid, None)
        if sid:
            pid = int(self.ledger.get("session:" + sid).get("writer_pid") or 0)
            if pid and self.pid_alive(pid):
                raise ProtocolError("claude_owner_unreachable",
                                    "Another Claude process may still write this session; refusing a second writer")
        title = payload.get("update_title" if sid else "title")
        native_title = title.strip() if isinstance(title, str) and title.strip() and \
            claude_cli.supports_session_name(self.executable) else None
        new_sid = sid or str(uuid.uuid4())
        try:
            owner = _Owner(self, cwd, new_sid, model, resume=bool(sid), title=native_title)
        except OSError as exc:
            raise ProtocolError("claude_launch_failed", f"Could not start Claude: {type(exc).__name__}") from exc
        owner.spawned_title = native_title
        self.owners[new_sid] = owner
        return owner, True

    # -- monitor ---------------------------------------------------------------
    def tick(self) -> None:
        with self.submission:
            for key, sub in list(self.recoveries.items()):
                self._persist_completion(sub)
                if sub.get("completion_persisted"):
                    self.recoveries.pop(key, None)
            if self.orphans:
                self._settle_orphans()
            now = time.monotonic()
            for sid, owner in list(self.owners.items()):
                if owner.exited.is_set():
                    self.owners.pop(sid, None)
                    continue
                with owner.lock:
                    turn = owner.turn
                    if turn is not None:
                        subs = [s for s in owner.subs.values() if s.get("turn_id") == turn["id"]]
                        limits = subs[0]["payload"] if subs else {}
                        total = float(limits.get("timeout_seconds") or 0)
                        idle = float(limits.get("stream_idle_timeout_seconds") or 86400)
                        if turn.get("interrupt_requested_at"):
                            if (turn.get("interrupt_reason") != "display_cancel"
                                    and now - turn["interrupt_requested_at"] > self.interrupt_grace_seconds):
                                stop = getattr(owner.stream, "request_stop", owner.stream.terminate)
                                stop()  # explicit stop that did not settle
                        elif (total > 0 and now - turn["started"] > total) or now - turn["last_output"] > idle:
                            owner.interrupt("timeout")
                        elif turn.get("ask_uq_seen_at") and now - turn["ask_uq_seen_at"] > 3.0:
                            owner.interrupt("ask_user_question")
                    for message_uuid, sub in list(owner.pending.items()):
                        idle = float(sub["payload"].get("stream_idle_timeout_seconds") or 86400)
                        quiet_since = max(sub.get("written_monotonic", now), owner.last_activity)
                        if now - quiet_since > idle:
                            owner.pending.pop(message_uuid, None)
                            self.settle_unconfirmed(owner, sub, "claude_delivery_unknown",
                                                    "Claude never confirmed reading this message within the idle "
                                                    "limit; it was not resent")
                    if (turn is None and not owner.pending and not owner.bg_tasks and not owner.stdin_closed
                            and now - owner.last_activity > self.linger_seconds):
                        owner.stdin_closed = True
                        owner.stream.close_stdin()  # graceful exit; never a signal

    def _monitor(self) -> None:
        while not self.stopped.wait(1):
            try:
                self.tick()
            except Exception:
                pass

    def close(self) -> None:
        self.stopped.set()
        self.ledger.close()
