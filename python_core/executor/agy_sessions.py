"""Durable, single-writer Antigravity ACP session controller.

ACP accepts ordinary same-session prompt appends, but it does not expose a
message-specific application/completion receipt. Flops writes AGY's queue
preference only before creating a new session; a continue never overwrites a
user's current setting. The controller records local acceptance separately and
finalizes each managed task as ``unknown`` when its RPC lifecycle closes. It
never retries such a submission or starts a second writer for a legacy
headless session.
"""
from __future__ import annotations

from concurrent.futures import TimeoutError as FutureTimeoutError
import errno, hashlib, inspect, json, os, subprocess, sys, threading, time
from pathlib import Path
from typing import Any, Callable

from .running_agent_sessions import InterruptError, StartupInterrupted, close_unused_writer, current_launch, discard_unused_owner, startup_checkpoint
from . import agy_cli
from .agy_acp import Acp
from .codex_app_server import ProtocolError
from .codex_ledger import Ledger
from .session_metadata import read_explicit_title, save_explicit_title, validate_title_payload

_TITLE_SUMMARY_KEYS = ("title", "title_source", "title_status", "title_native_source", "title_update")

DEFAULT_IDLE_HIGH_WATERMARK = 8
DEFAULT_IDLE_SECONDS_LOW = 30 * 60.0   # <= 8 live sessions: 30 minutes
DEFAULT_IDLE_SECONDS_HIGH = 5 * 60.0   # > 8 live sessions: 5 minutes
DEFAULT_MONITOR_INTERVAL_SECONDS = 1.0
DEFAULT_CLOSE_IDLE_TIMEOUT_SECONDS = 5.0
DEFAULT_CLOSE_WAIT_SECONDS = 10.0


def _agy_task_description(title_fields: dict[str, Any] | None) -> str:
    title = str((title_fields or {}).get("title") or "").strip()
    return title or "Antigravity CLI"


def _merge_title_fields(
    target: dict[str, Any],
    sid: str,
    saved: Any = None,
    *,
    owner_fields: Any = None,
    read_store: bool = True,
) -> dict[str, Any]:
    saved_dict = saved if isinstance(saved, dict) else {}
    owner_dict = owner_fields if isinstance(owner_fields, dict) else {}
    latest = read_explicit_title("agy", sid) if (read_store and sid) else {}
    source = latest if latest.get("title") else (owner_dict if owner_dict.get("title") else saved_dict)
    for key in ("title", "title_source", "title_status", "title_native_source"):
        if key in source and source[key] is not None:
            target[key] = source[key]
    if saved_dict.get("title_update"):
        target["title_update"] = saved_dict["title_update"]
    return target

def _fp(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()

def failure(exc: ProtocolError, message_id: str = "") -> dict[str, Any]:
    return {"ok": False, "success": False, "agent_type": "agy", "error_code": exc.code, "error": str(exc), "message_id": message_id,
            "delivery": {"status": "unknown" if exc.sent else "not_delivered", "rpc_request_id": exc.rpc_id}}


def _is_windows() -> bool:
    """Platform helper so unit tests can exercise Windows paths without mutating global os.name."""
    return os.name == "nt"


def _writer_identity(pid: int) -> dict[str, Any] | None:
    """Return a privacy-preserving process incarnation marker, if obtainable.

    PID existence alone is unsafe after a restart: it can have been reused by an
    unrelated process.  Keep only the launch text's digest, never its arguments.
    """
    if pid <= 0:
        return None
    if _is_windows():
        from .bg_task_registry import _pid_alive
        return None if not _pid_alive(pid) else {"pid": pid, "unobservable": True}
    try:
        os.kill(pid, 0)
    except OSError as exc:
        if exc.errno == errno.ESRCH:
            return None
        # Permission/OS failures are not proof that a writer is dead. A later
        # continue must refuse rather than risk creating a second writer.
        return {"pid": pid, "unobservable": True}
    try:
        got = subprocess.run(
            ["ps", "-p", str(pid), "-o", "lstart=", "-o", "command="],
            check=False, capture_output=True, text=True, timeout=1,
        )
    except (OSError, subprocess.SubprocessError):
        return {"pid": pid, "unobservable": True}
    line = got.stdout.strip()
    if got.returncode or not line:
        return {"pid": pid, "unobservable": True}
    # lstart is the first 24 characters on macOS and GNU ps alike.
    started, command = line[:24].strip(), line[24:].strip()
    if not started or not command:
        return {"pid": pid, "unobservable": True}
    return {"pid": pid, "started": started, "command_sha256": hashlib.sha256(command.encode()).hexdigest()}


def _probe_writer(pid: int, saved: Any, probe=_writer_identity) -> str:
    """Return dead/match/unobservable without ever trusting PID reuse."""
    now = probe(pid)
    if now is None:
        return "dead"
    if now.get("unobservable"):
        return "unobservable"
    if not isinstance(saved, dict):
        return "unobservable"
    if saved.get("pid") == now["pid"] and saved.get("started") == now["started"] and saved.get("command_sha256") == now["command_sha256"]:
        return "match"
    return "unobservable"

class _Owner:
    def __init__(
        self,
        manager: "AgySessions",
        cwd: str,
        sid: str,
        model: str,
        *,
        _preexisting_rpc: Any = None,
    ):
        self.manager, self.cwd, self.sid, self.model = manager, cwd, sid, model
        self.lock, self.subs, self.closed = threading.RLock(), {}, False
        self.last_activity = manager._monotonic()
        self.closing = False
        self.close_done = threading.Event()
        self.close_done.set()
        self.close_timed_out = False
        self.delivery_uncertain = False
        self.detached = False
        self.inflight_runs = 0
        self.messages: list[str] = []
        self.active_tools: set[str] = set()
        self.active_subs: set[str] = set()
        self.rounds: list[dict[str, Any]] = []
        self.sequence = 0
        self.latest_task_id = ""
        self.title_fields: dict[str, Any] = {}
        self._last_meta_at = 0.0
        self._last_persist_at = 0.0
        self._view_ready = False
        if _preexisting_rpc is not None:
            # Retain an unexited writer from a failed initialize() so its PID
            # stays tracked and no second writer can be launched for this sid.
            self.rpc = _preexisting_rpc
            self.closed = bool(getattr(_preexisting_rpc, "closed", False))
            self.close_timed_out = True
            rebind = getattr(_preexisting_rpc, "rebind_event_handler", None)
            if callable(rebind):
                rebind(self.event)
            else:
                try:
                    _preexisting_rpc.on_event = self.event
                except Exception:
                    pass
            if self.sid:
                try:
                    prev_session = manager.ledger.get("session:" + self.sid)
                    prev_seq = prev_session.get("last_sequence")
                    if isinstance(prev_seq, int) and not isinstance(prev_seq, bool) and prev_seq > 0:
                        self.sequence = prev_seq
                    manager.ledger.put("session:" + self.sid, {
                        **prev_session,
                        "writer_pid": self.rpc.pid,
                        "writer_identity": manager.writer_probe(self.rpc.pid),
                        "cwd": cwd or str(prev_session.get("cwd") or ""),
                        "agy_control": True,
                        "last_sequence": self.sequence,
                    })
                except Exception as exc:
                    print(
                        f"[agy_sessions] failed to record preexisting writer pid for {self.sid[:8]}: {type(exc).__name__}",
                        file=sys.stderr,
                    )
            return
        self.rpc = manager.factory(manager.executable, cwd, self.event, env=manager.env_factory())
        try:
            if sid:
                # Persist writer ownership BEFORE session/resume so a failed/timed-out
                # resume whose process ignores stdin EOF can never be overwritten by a
                # second concurrent writer.
                prev_before = manager.ledger.get("session:" + sid)
                prev_seq_before = prev_before.get("last_sequence")
                if isinstance(prev_seq_before, int) and not isinstance(prev_seq_before, bool) and prev_seq_before > 0:
                    self.sequence = prev_seq_before
                manager.ledger.put("session:" + sid, {
                    **prev_before,
                    "writer_pid": self.rpc.pid,
                    "writer_identity": manager.writer_probe(self.rpc.pid),
                    "cwd": cwd,
                    "agy_control": True,
                    "last_sequence": self.sequence,
                })
            params: dict[str, Any] = {"cwd": cwd, "mcpServers": []}
            if model: params["model"] = model
            if sid: params["sessionId"] = sid
            result, _ = self.rpc.call("session/resume" if sid else "session/new", params)
            self.sid = str(result.get("sessionId") or result.get("session", {}).get("id") or sid)
            if not self.sid: raise ProtocolError("agy_session_missing", "ACP did not return a session ID")
            models = result.get("models") or {}
            self.model = str(models.get("currentModelId") or result.get("model") or model)
            self.last_activity = manager._monotonic()
            prev_session = manager.ledger.get("session:" + self.sid)
            prev_seq = prev_session.get("last_sequence")
            if isinstance(prev_seq, int) and not isinstance(prev_seq, bool) and prev_seq > 0:
                self.sequence = prev_seq
            if sid:
                # Preserve prior durable rounds so resuming after idle reclamation
                # does not wipe historical rounds in view:{sid}.
                prev_view = manager.ledger.get("view:" + self.sid)
                prev_rounds = prev_view.get("rounds") if isinstance(prev_view, dict) else None
                if isinstance(prev_rounds, list):
                    for pr in prev_rounds[-20:]:
                        if not isinstance(pr, dict):
                            continue
                        pr_blocks = [dict(b) for b in (pr.get("blocks") or []) if isinstance(b, dict)]
                        self.rounds.append({
                            "sequence": int(pr.get("sequence") or 0),
                            "sequences": {int(pr.get("sequence") or 0)},
                            "task_ids": set(),
                            "prompt_preview": str(pr.get("prompt_preview") or ""),
                            "blocks_state": {"blocks": pr_blocks, "tool_index": {}},
                            "completed": bool(pr.get("completed")),
                            "interrupted": bool(pr.get("interrupted")),
                        })
            manager.ledger.put("session:" + self.sid, {
                **prev_session,
                "writer_pid": self.rpc.pid,
                "writer_identity": manager.writer_probe(self.rpc.pid),
                "cwd": cwd,
                "agy_control": True,
                "last_sequence": self.sequence,
            })
            self._view_ready = True
        except BaseException as exc:
            # Mark detached BEFORE closing transport so connection/closed never
            # overwrites historical view:{sid} with an empty temporary owner.
            self.detached = True
            target_sid = self.sid or sid
            try:
                startup_checkpoint(current_launch(), cleanup=lambda: close_unused_writer(self.rpc))
            except BaseException as cancel_exc:
                cancel_exited = (not isinstance(cancel_exc, InterruptError)) and (
                    manager._owner_fully_exited(self) or not manager._rpc_has_proc_handle(self.rpc)
                )
                if cancel_exited:
                    if target_sid:
                        try:
                            saved = manager.ledger.get("session:" + target_sid)
                            if saved and int(saved.get("writer_pid") or 0) == int(self.rpc.pid):
                                manager.ledger.put("session:" + target_sid, {**saved, "writer_pid": 0})
                        except Exception:
                            pass
                else:
                    self.close_timed_out = True
                    if target_sid:
                        try:
                            saved = manager.ledger.get("session:" + target_sid)
                            manager.ledger.put("session:" + target_sid, {
                                **saved,
                                "writer_pid": self.rpc.pid,
                                "writer_identity": manager.writer_probe(self.rpc.pid),
                                "cwd": cwd or str(saved.get("cwd") or ""),
                                "agy_control": True,
                                "last_sequence": self.sequence,
                            })
                        except Exception:
                            pass
                    setattr(cancel_exc, "unclosed_owner", self)
                raise
            exited = manager._close_owner_rpc(self, timeout=manager.close_timeout_seconds)
            if exited:
                if target_sid:
                    try:
                        saved = manager.ledger.get("session:" + target_sid)
                        if saved and int(saved.get("writer_pid") or 0) == int(self.rpc.pid):
                            manager.ledger.put("session:" + target_sid, {**saved, "writer_pid": 0})
                    except Exception:
                        pass
            else:
                self.close_timed_out = True
                if target_sid:
                    try:
                        saved = manager.ledger.get("session:" + target_sid)
                        manager.ledger.put("session:" + target_sid, {
                            **saved,
                            "writer_pid": self.rpc.pid,
                            "writer_identity": manager.writer_probe(self.rpc.pid),
                            "cwd": cwd or str(saved.get("cwd") or ""),
                            "agy_control": True,
                            "last_sequence": self.sequence,
                        })
                    except Exception:
                        pass
                setattr(exc, "unclosed_owner", self)
            raise

    @property
    def is_running(self) -> bool:
        with self.lock:
            return not self.closed and bool(self.active_subs)

    def _current_round(self) -> dict[str, Any]:
        if not self.rounds:
            self.rounds.append({
                "sequence": self.sequence,
                "prompt_preview": "",
                "blocks_state": agy_cli.agy_acp_blocks_init(),
                "completed": False,
                "interrupted": False,
            })
        return self.rounds[-1]

    def _snapshot_blocks(self, *, rounds_mode: str = "all") -> tuple[list[dict[str, Any]], str, dict[str, Any]]:
        total_rounds = len(self.rounds)
        mode = "current" if str(rounds_mode or "all").strip().lower() == "current" else "all"
        if mode == "current" and self.rounds:
            selected = [self.rounds[-1]]
            shown_from = max(0, total_rounds - 1)
        else:
            selected = list(self.rounds)
            shown_from = 0
        blocks: list[dict[str, Any]] = []
        prompt_preview = ""
        for rnd in selected:
            if not prompt_preview and rnd.get("prompt_preview"):
                prompt_preview = str(rnd["prompt_preview"])
            blocks.extend(
                agy_cli.agy_acp_finalize_blocks(
                    rnd["blocks_state"].get("blocks") or [],
                    interrupted=bool(rnd.get("interrupted") or not rnd.get("completed")),
                )
            )
        round_meta = {
            "rounds_mode": mode,
            "total_rounds": total_rounds,
            "shown_from_round": shown_from,
            "has_more": mode == "current" and total_rounds > 1,
        }
        return blocks, prompt_preview, round_meta

    def snapshot_view(self, *, rounds_mode: str = "all") -> dict[str, Any]:
        with self.lock:
            running = not self.closed and bool(self.active_subs)
            blocks, prompt_preview, round_meta = self._snapshot_blocks(rounds_mode=rounds_mode)
            out: dict[str, Any] = {
                "session_id": self.sid,
                "cwd": self.cwd,
                "running": running,
                "closed": self.closed,
                "agent_blocks": blocks,
                "prompt_preview": prompt_preview,
                "round_meta": round_meta,
                "content_source": "agy.acp.live" if running else "agy.acp.session",
            }
            if self.model:
                out["model"] = self.model
            if not blocks:
                if running:
                    out["empty_reason"] = "running_no_events_yet"
                elif self.closed:
                    out["empty_reason"] = "acp_disconnected_empty"
                else:
                    out["empty_reason"] = "provider_no_work_events"
            return out

    def _persist_view(self, *, force: bool = False) -> None:
        if self.detached or not self._view_ready:
            return
        now = time.monotonic()
        if not force and (now - self._last_persist_at) < 0.5:
            return
        self._last_persist_at = now
        try:
            saved_rounds = [
                {
                    "sequence": rnd.get("sequence", 0),
                    "prompt_preview": rnd.get("prompt_preview", ""),
                    "blocks": agy_cli.agy_acp_finalize_blocks(
                        rnd["blocks_state"].get("blocks") or [],
                        interrupted=bool(rnd.get("interrupted") or not rnd.get("completed")),
                    ),
                    "completed": bool(rnd.get("completed")),
                    "interrupted": bool(rnd.get("interrupted")),
                }
                for rnd in self.rounds[-20:]
            ]
            self.manager.ledger.put(
                "view:" + self.sid,
                {
                    "session_id": self.sid,
                    "cwd": self.cwd,
                    "model": self.model or None,
                    "closed": self.closed,
                    "rounds": saved_rounds,
                    "updated_at": time.time(),
                },
            )
        except Exception:
            pass

    def _emit_meta(self, *, force: bool = False) -> None:
        now = time.monotonic()
        if not force and (now - self._last_meta_at) < 0.2:
            return
        self._last_meta_at = now
        blocks, _, _ = self._snapshot_blocks(rounds_mode="current")
        snapshot: dict[str, Any] = {"agent_blocks": blocks, "session_id": self.sid}
        if self.model:
            snapshot["model"] = self.model
        for sub in list(self.subs.values()):
            if sub.get("completed_result"):
                continue
            callback = self.manager.callbacks.get(sub["task_id"], {}).get("meta")
            if callback:
                try:
                    callback(dict(snapshot))
                except Exception:
                    pass

    def event(self, method: str, params: dict[str, Any]) -> None:
        with self.lock:
            if method == "connection/closed":
                self.closed = True
                for rnd in self.rounds:
                    if not rnd.get("completed"):
                        rnd["interrupted"] = True
                self.active_tools.clear()
                self._persist_view(force=True)
                return
            # ACP updates are useful progress only; they have no prompt correlation.
            # Only refresh idle activity on real session updates (not arbitrary
            # transport heartbeats or unknown notifications).
            if method == "session/update":
                self.last_activity = self.manager._monotonic()
                update = params.get("update") or {}
                if not isinstance(update, dict):
                    return
                kind = str(update.get("sessionUpdate") or "")
                tool_id = str(update.get("toolCallId") or "")
                if tool_id and kind in ("tool_call", "tool_call_update"):
                    if str(update.get("status") or "").lower() in ("completed", "failed", "error", "cancelled", "canceled"):
                        self.active_tools.discard(tool_id)
                    elif self.active_subs:
                        self.active_tools.add(tool_id)
                rnd = self._current_round()
                fed = agy_cli.agy_acp_feed_update(update, rnd["blocks_state"])
                text = str(fed.get("text_delta") or "")
                if text:
                    self.messages.append(text)
                    for sub in list(self.subs.values()):
                        if sub.get("completed_result"):
                            continue
                        callback = self.manager.callbacks.get(sub["task_id"], {}).get("stream")
                        if callback:
                            try: callback(text)
                            except Exception: pass
                if fed.get("changed"):
                    self._emit_meta(force=bool(fed.get("structural")))
                    self._persist_view(force=bool(fed.get("structural")))

class AgySessions:
    def __init__(
        self,
        executable: str,
        registry,
        root: Path,
        *,
        env: dict[str, str] | None = None,
        env_factory=None,
        factory=Acp,
        settings_updater=None,
        writer_probe=_writer_identity,
        owner_guard=None,
        idle_high_watermark: int = DEFAULT_IDLE_HIGH_WATERMARK,
        idle_seconds_low: float = DEFAULT_IDLE_SECONDS_LOW,
        idle_seconds_high: float = DEFAULT_IDLE_SECONDS_HIGH,
        monitor_interval_seconds: float = DEFAULT_MONITOR_INTERVAL_SECONDS,
        close_timeout_seconds: float = DEFAULT_CLOSE_IDLE_TIMEOUT_SECONDS,
        close_wait_seconds: float = DEFAULT_CLOSE_WAIT_SECONDS,
        dedup_wait_seconds: float | None = None,
        monitor: bool = True,
        monotonic: Callable[[], float] = time.monotonic,
    ):
        self.owner_guard = owner_guard or (lambda _owner: None)
        self.executable, self.registry, self.factory = executable, registry, factory
        self.env_factory = env_factory if env_factory is not None else lambda: dict(env or {})
        if settings_updater is None:
            from .agy_settings import ensure_new_session_send_immediately
            settings_updater = ensure_new_session_send_immediately
        self.settings_updater, self.writer_probe = settings_updater, writer_probe
        self.idle_high_watermark = max(0, int(idle_high_watermark))
        self.idle_seconds_low = max(0.0, float(idle_seconds_low))
        self.idle_seconds_high = max(0.0, float(idle_seconds_high))
        self.monitor_interval_seconds = max(0.05, float(monitor_interval_seconds))
        self.close_timeout_seconds = max(0.0, float(close_timeout_seconds))
        self.close_wait_seconds = max(0.0, float(close_wait_seconds))
        self.dedup_wait_seconds = (
            max(0.0, float(dedup_wait_seconds))
            if dedup_wait_seconds is not None
            else max(self.close_wait_seconds, 15.0)
        )
        self._monotonic = monotonic
        self.ledger, self.lock, self.owners, self.callbacks = Ledger(root), threading.RLock(), {}, {}
        self._starting: dict[str, threading.Event] = {}
        self._inflight_messages: dict[str, threading.Event] = {}
        self._inflight_spawns: int = 0
        self._spawns_idle_event = threading.Event()
        self._spawns_idle_event.set()
        self._pending_lock = threading.Lock()
        self._pending_completions: dict[str, tuple[dict[str, Any], bool]] = {}
        self._unregistered_tasks: set[str] = set()
        self._orphan_rpcs: list[Any] = []
        self._stopped = threading.Event()
        self.recover_pending_receipts()
        self._monitor_thread = threading.Thread(
            target=self._monitor_loop, daemon=True, name="agy-session-monitor",
        )
        if monitor:
            self._monitor_thread.start()

    def _restarted_result(self, sub: dict[str, Any], writer_state: str) -> dict[str, Any]:
        delivery = dict(sub.get("delivery") or {})
        delivery.update(status="unknown", recovery="controller_restarted", writer_state=writer_state)
        seq = sub.get("sequence")
        out: dict[str, Any] = {
            "ok": False, "success": False, "agent_ok": False,
            "agent_type": "agy", "agy_control": True,
            "task_id": sub.get("task_id", ""), "session_id": sub.get("session_id", ""),
            "message_id": sub.get("message_id", ""), "background": bool(sub.get("background")),
            "cwd": str(sub.get("cwd") or ""), "delivery": delivery,
            "execution_status": "unknown", "result_state": "receipt_unknown", "stdout": "", "response": "",
            "terminal_error": {
                "code": "agy_controller_restarted", "source": "agy_acp_recovery",
                "message": "Core restarted after a local ACP write; the upstream prompt outcome cannot be proven and was not retried.",
            },
            "note": "Core 重启后无法重新连接旧 ACP writer；保留未知终态且不自动重发。",
        }
        if isinstance(seq, int) and not isinstance(seq, bool) and seq > 0:
            out["turn_sequence"] = seq
        return _merge_title_fields(out, str(sub.get("session_id") or ""), sub.get("title_fields"))

    def _persist_recovered_completion(self, sub: dict[str, Any]) -> bool:
        """Create one durable terminal event for a pre-restart managed task.

        This intentionally does not emit task_started again: the old task may
        already have reached the server, and a terminal outbox record is enough
        to clear it there.  Repeating this routine is safe because the outbox
        key is the task id plus ``finished``.
        """
        if not sub.get("background"):
            return True
        result = dict(sub.get("completed_result") or {})
        context = sub.get("context") if isinstance(sub.get("context"), dict) else {}
        seq = sub.get("sequence")
        title_fields = _merge_title_fields({}, str(sub.get("session_id") or ""), sub.get("title_fields"))
        extra: dict[str, Any] = {
            "subagent_kind": "agy",
            "subagent_track": sub.get("track") or "none",
            **({"subagent_wake_on_done": False} if sub.get("wake_on_done") is False else {}),
            "session_id": sub.get("session_id") or "",
            "agy_control": True,
            **{k: v for k, v in title_fields.items() if k in _TITLE_SUMMARY_KEYS},
        }
        if isinstance(seq, int) and not isinstance(seq, bool) and seq > 0:
            extra["turn_sequence"] = seq
        built = self._build_bg_completion_payload(sub)
        if built is None:
            return True
        fields, exit_code = built
        try:
            self.registry.register_managed(
                task_id=str(sub.get("task_id") or ""), pid=0, cancel=lambda: False,
                cwd=str(sub.get("cwd") or context.get("cwd") or ""),
                conversation_id=str(context.get("conversation_id") or ""),
                user_id=str(context.get("user_id") or ""), device_id=str(context.get("device_id") or ""),
                description=_agy_task_description(title_fields), emit_started=False,
                extra=extra,
            )
            return bool(self.registry.complete_managed(str(sub.get("task_id") or ""), fields, exit_code))
        except Exception:
            return False

    def recover_pending_receipts(self) -> None:
        """Reconcile only durable, local receipts; never launch or resend ACP."""
        with self.lock:
            for sub in self.ledger.all("message:"):
                if (sub.get("delivery") or {}).get("method") != "session/prompt":
                    continue
                terminal = sub.get("completed_result")
                if terminal:
                    if sub.get("background") and not sub.get("completion_persisted"):
                        sub_key = str(sub.get("key") or "message:" + _fp([sub.get("task_id")]))
                        sub["completion_persisted"] = self._persist_recovered_completion(sub)
                        self.ledger.put(sub_key, sub)
                        if not sub["completion_persisted"]:
                            self._enqueue_pending_completion(sub, needs_register=True)
                    continue
                if sub.get("status") != "accepted":
                    continue
                sid = str(sub.get("session_id") or "")
                session = self.ledger.get("session:" + sid)
                writer_state = _probe_writer(int(session.get("writer_pid") or 0), session.get("writer_identity"), self.writer_probe)
                if writer_state != "dead":
                    delivery = dict(sub.get("delivery") or {})
                    delivery.update(status="unknown", recovery="writer_unobservable", writer_state=writer_state)
                    sub.update(status="writer_unobservable", delivery=delivery,
                               recovery={"state": "writer_unobservable", "writer_state": writer_state, "at": time.time()})
                    self.ledger.put(str(sub.get("key") or "message:" + _fp([sub.get("task_id")])), sub)
                    continue
                result = self._restarted_result(sub, writer_state)
                sub.update(status="unknown", completed_result=result,
                           recovery={"state": "controller_restarted", "writer_state": writer_state, "at": time.time()},
                           completion_persisted=False)
                # Commit the terminal decision before attempting the outbox.
                # A second Core restart can then only retry this same event.
                sub_key = str(sub.get("key") or "message:" + _fp([sub.get("task_id")]))
                self.ledger.put(sub_key, sub)
                sub["completion_persisted"] = self._persist_recovered_completion(sub)
                self.ledger.put(sub_key, sub)
                if sub.get("background") and not sub["completion_persisted"]:
                    self._enqueue_pending_completion(sub, needs_register=True)

    def running_session_ids(self) -> set[str]:
        with self.lock:
            owners = list(self.owners.items())
        return {sid for sid, owner in owners if owner.is_running}

    def read_session_view(self, session_id: str, *, rounds_mode: str = "all") -> dict[str, Any] | None:
        sid = str(session_id or "").strip()
        if not sid:
            return None
        with self.lock:
            owner = self.owners.get(sid)
        if owner is not None:
            return owner.snapshot_view(rounds_mode=rounds_mode)
        saved = self.ledger.get("view:" + sid)
        if not saved:
            return None
        saved_rounds = saved.get("rounds") if isinstance(saved.get("rounds"), list) else []
        total_rounds = len(saved_rounds)
        mode = "current" if str(rounds_mode or "all").strip().lower() == "current" else "all"
        selected = saved_rounds[-1:] if (mode == "current" and saved_rounds) else saved_rounds
        shown_from = max(0, total_rounds - 1) if (mode == "current" and saved_rounds) else 0
        blocks: list[dict[str, Any]] = []
        prompt_preview = ""
        for rnd in selected:
            if not isinstance(rnd, dict):
                continue
            if not prompt_preview and rnd.get("prompt_preview"):
                prompt_preview = str(rnd["prompt_preview"])
            if isinstance(rnd.get("blocks"), list):
                blocks.extend(dict(b) for b in rnd["blocks"] if isinstance(b, dict))
        out: dict[str, Any] = {
            "session_id": sid,
            "cwd": str(saved.get("cwd") or ""),
            "running": False,
            "closed": bool(saved.get("closed")),
            "agent_blocks": blocks,
            "prompt_preview": prompt_preview,
            "content_source": "agy.acp.snapshot",
            "round_meta": {
                "rounds_mode": mode,
                "total_rounds": total_rounds,
                "shown_from_round": shown_from,
                "has_more": mode == "current" and total_rounds > 1,
            },
        }
        if isinstance(saved.get("model"), str) and saved["model"].strip():
            out["model"] = saved["model"].strip()
        if not blocks:
            out["empty_reason"] = "acp_disconnected_empty" if saved.get("closed") else "provider_no_work_events"
        return out

    def _result(
        self,
        sub: dict[str, Any],
        owner: _Owner,
        *,
        terminal: bool = False,
        response: str = "",
        agent_blocks: list[dict[str, Any]] | None = None,
        superseded: bool = False,
        background_tools_pending: bool = False,
        superseded_by_task_id: str = "",
        superseded_by_sequence: int = 0,
    ) -> dict[str, Any]:
        delivery = dict(sub["delivery"])
        completed = terminal and not superseded and bool(response)
        is_busy = delivery.get("submission_mode") == "busy"
        ok_flag = completed or superseded or not terminal
        exec_status = (
            "superseded"
            if superseded
            else ("completed" if completed else ("unknown" if terminal else "running"))
        )
        if not terminal:
            note = (
                "追加消息已写入本地 ACP 通道；上游未提供逐消息读取/生效回执。"
                if is_busy
                else "消息已写入本地 ACP 通道；上游未提供逐消息读取/生效回执。"
            )
        elif superseded:
            note = "同一会话已有后续追加请求接管，当前请求已交由最新任务继续执行。"
        elif completed:
            note = (
                "已收到同一最新 prompt 的最终 agent message（仍有后台工具在执行，后续动态可在会话视图查看）。"
                if background_tools_pending
                else "已收到同一最新 prompt 的最终 agent message。"
            )
        else:
            note = "ACP 回合已结束，但无法按消息证明最终执行结果。"
        out: dict[str, Any] = {
            "ok": ok_flag, "success": ok_flag, "agent_ok": True if (completed or superseded) else (False if terminal else None),
            "agent_type": "agy", "agy_control": True, "task_id": sub["task_id"], "session_id": owner.sid,
            "turn_sequence": int(sub.get("sequence") or 0),
            "message_id": sub["message_id"], "background": sub["background"], "cwd": owner.cwd,
            # currentModelId is authoritative session configuration, not a
            # proof that a routed upstream inference used that exact model.
            "model": owner.model or None, "configured_model": owner.model or None,
            "configured_model_source": "agy.acp.session_new.models.currentModelId" if owner.model else None,
            "actual_model": None, "actual_model_source": None, "actual_model_status": "pending", "pid": owner.rpc.pid,
            "delivery": delivery, "execution_status": exec_status,
            "agent_permission_policy": "full_access", "agent_permission_source": "agy.--dangerously-skip-permissions",
            "stdout": response, "response": response,
            "note": note,
        }
        if superseded:
            out["superseded"] = True
            if superseded_by_task_id:
                out["superseded_by_task_id"] = superseded_by_task_id
            if superseded_by_sequence:
                out["superseded_by_sequence"] = superseded_by_sequence
        if completed and background_tools_pending:
            out["background_tools_pending"] = True
        if terminal and agent_blocks is not None:
            out["agent_blocks"] = agent_blocks
        return _merge_title_fields(
            out, owner.sid, sub.get("title_fields"),
            owner_fields=getattr(owner, "title_fields", None),
            read_store=False,
        )

    @staticmethod
    def _build_bg_completion_payload(sub: dict[str, Any]) -> tuple[dict[str, Any], int] | None:
        result = sub.get("completed_result")
        if not sub.get("background") or not isinstance(result, dict):
            return None
        response = str(result.get("response") or "")
        superseded = bool(result.get("superseded"))
        exec_status = str(result.get("execution_status") or "").strip().lower()
        ok_exit = (
            bool(response)
            or superseded
            or result.get("agent_ok") is True
            or exec_status in ("completed", "superseded")
        )
        bg_fields = {k: v for k, v in result.items() if k != "agent_blocks"}
        if response:
            bounded = agy_cli.agy_format_bounded_response(response)
            bg_fields["result_text"] = bounded["text"]
            bg_fields["result_state"] = "truncated" if bounded["truncated"] else "ok"
            if bounded["truncated"]:
                bg_fields["result_text_truncated"] = True
                bg_fields["result_text_total_chars"] = bounded["total_chars"]
        else:
            bg_fields["result_text"] = ""
            if not superseded and not ok_exit:
                bg_fields["result_state"] = "receipt_unknown"
        return bg_fields, (0 if ok_exit else 1)

    def _enqueue_pending_completion(self, sub: dict[str, Any], *, needs_register: bool = False) -> None:
        if not sub.get("background") or not sub.get("completed_result") or sub.get("completion_persisted"):
            return
        sub_key = str(sub.get("key") or "message:" + _fp([sub.get("task_id")]))
        task_id = str(sub.get("task_id") or "")
        with self._pending_lock:
            existing = self._pending_completions.get(sub_key)
            merged_register = bool(
                needs_register
                or (existing is not None and existing[1])
                or (task_id and task_id in self._unregistered_tasks)
            )
            self._pending_completions[sub_key] = (sub, merged_register)

    def _persist_bg_completion_locked(self, sub: dict[str, Any]) -> bool:
        task_id = str(sub.get("task_id") or "")
        with self._pending_lock:
            needs_register = bool(task_id and task_id in self._unregistered_tasks)
        if needs_register:
            persisted = self._persist_recovered_completion(sub)
        else:
            built = self._build_bg_completion_payload(sub)
            if built is None:
                return True
            bg_fields, exit_code = built
            try:
                persisted = bool(self.registry.complete_managed(task_id, bg_fields, exit_code))
            except Exception:
                persisted = False
        sub["completion_persisted"] = persisted
        try:
            self.ledger.put(sub["key"], sub)
        except Exception:
            pass
        if persisted:
            with self._pending_lock:
                self._unregistered_tasks.discard(task_id)
        else:
            self._enqueue_pending_completion(sub, needs_register=needs_register)
        return persisted

    def _settle(
        self,
        owner: _Owner,
        sub: dict[str, Any],
        *,
        rpc_reply: Any = None,
        rpc_exc: BaseException | None = None,
    ) -> None:
        with owner.lock:
            if sub.get("completed_result"): return
            owner.active_subs.discard(sub["task_id"])
            had_active_tools = bool(owner.active_tools)
            if not owner.active_subs:
                # Residual background tool state (e.g., background commands or
                # timers that outlive a prompt RPC) must not bleed into later
                # rounds and falsely classify the next idle continue as busy.
                owner.active_tools.clear()
            sub_seq = int(sub.get("sequence") or 0)
            is_closed = owner.closed or bool(getattr(owner.rpc, "closed", False)) or self._parent_process_exited(owner)
            stop_reason = ""
            if isinstance(rpc_reply, dict):
                res_obj = rpc_reply.get("result")
                if isinstance(res_obj, dict):
                    stop_reason = str(res_obj.get("stopReason") or "").strip().lower()
            non_terminal_stop = stop_reason in ("cancelled", "canceled", "refusal", "error")
            rpc_ok = (
                (not is_closed)
                and (rpc_exc is None)
                and not (isinstance(rpc_reply, dict) and "error" in rpc_reply)
                and not non_terminal_stop
            )
            # If a newer prompt has already been submitted on the same live ACP
            # session, this older submission was superseded rather than failed.
            # Never classify a disconnected/errored transport as superseded.
            superseded = (not is_closed) and (rpc_exc is None) and (sub_seq < owner.sequence)
            # A latest prompt whose RPC returned cleanly completes with its
            # actual streamed reply even if a background tool is still active.
            response = ""
            if not superseded and rpc_ok and sub_seq == owner.sequence:
                response = "".join(owner.messages[int(sub.get("message_start") or 0):]).strip()
            for rnd in owner.rounds:
                if sub.get("sequence") in (rnd.get("sequences") or {rnd.get("sequence")}):
                    if not (owner.active_subs & set(rnd.get("task_ids") or set())):
                        if response:
                            rnd["completed"] = True
                            rnd["interrupted"] = False
                        elif not superseded:
                            rnd["completed"] = False
                            rnd["interrupted"] = True
            blocks, _, _ = owner._snapshot_blocks(rounds_mode="current")
            owner._emit_meta(force=True)
            owner._persist_view(force=True)
            result = self._result(
                sub,
                owner,
                terminal=True,
                response=response,
                agent_blocks=blocks,
                superseded=superseded,
                background_tools_pending=bool(response and had_active_tools),
                superseded_by_task_id=owner.latest_task_id if superseded else "",
                superseded_by_sequence=owner.sequence if superseded else 0,
            )
            if not response and not superseded:
                result["terminal_error"] = {"code":"agy_delivery_unknown", "source":"agy_acp",
                    "message":"ACP did not provide a message-specific execution receipt; the prompt is not retried."}
            sub["completed_result"] = result
            sub["status"] = "superseded" if superseded else ("completed" if response else "unknown")
            owner.last_activity = self._monotonic()
            self.callbacks.pop(sub["task_id"], None)
            self.ledger.put(sub["key"], sub)
            if sub["background"]:
                self._persist_bg_completion_locked(sub)

    @staticmethod
    def _rpc_has_proc_handle(rpc: Any) -> bool:
        return (
            callable(getattr(rpc, "poll", None))
            or (getattr(rpc, "proc", None) is not None)
            or callable(getattr(rpc, "process_tree_alive", None))
        )

    @staticmethod
    def _rpc_parent_exited(rpc: Any) -> bool:
        """Return True when the direct ACP parent process is positively confirmed exited."""
        poll = getattr(rpc, "poll", None)
        if callable(poll):
            return poll() is not None
        proc = getattr(rpc, "proc", None)
        if proc is not None:
            return proc.poll() is not None
        if getattr(rpc, "exited", None) is True:
            return True
        return False

    @classmethod
    def _rpc_tree_alive(cls, rpc: Any) -> bool | None:
        """Return True if parent or any process in its POSIX PGID is alive; None if unobservable legacy fake."""
        tree_fn = getattr(rpc, "process_tree_alive", None)
        if callable(tree_fn):
            return bool(tree_fn())
        if cls._rpc_has_proc_handle(rpc):
            return not cls._rpc_parent_exited(rpc)
        if getattr(rpc, "exited", None) is True:
            return False
        return None

    @classmethod
    def _parent_process_exited(cls, owner: _Owner) -> bool:
        return cls._rpc_parent_exited(owner.rpc)

    @classmethod
    def _owner_fully_exited(cls, owner: _Owner) -> bool:
        """Return True ONLY when BOTH the direct ACP parent AND its process group have exited."""
        if not cls._rpc_parent_exited(owner.rpc):
            return False
        tree_alive = cls._rpc_tree_alive(owner.rpc)
        return tree_alive is not True

    @classmethod
    def _owner_process_exited(cls, owner: _Owner) -> bool:
        return cls._owner_fully_exited(owner)

    @classmethod
    def _is_owner_live_locked(cls, owner: _Owner) -> bool:
        """True if this session still occupies a live ACP process or surviving child in its process group."""
        if cls._owner_fully_exited(owner):
            return False
        if not cls._rpc_has_proc_handle(owner.rpc) and (owner.closed or bool(getattr(owner.rpc, "closed", False))):
            return False
        return True

    def _live_session_count_locked(self) -> int:
        count = 0
        for owner in self.owners.values():
            with owner.lock:
                if self._is_owner_live_locked(owner):
                    count += 1
        for rpc in self._orphan_rpcs:
            tree_alive = self._rpc_tree_alive(rpc)
            if tree_alive is True or (tree_alive is None and not bool(getattr(rpc, "closed", False))):
                count += 1
        return count

    def live_session_count(self) -> int:
        """Number of currently live AGY ACP sessions (busy + idle), counted per session."""
        with self.lock:
            return self._live_session_count_locked()

    def current_idle_threshold(self, live_count: int | None = None) -> float:
        count = self.live_session_count() if live_count is None else int(live_count)
        return self.idle_seconds_high if count > self.idle_high_watermark else self.idle_seconds_low

    @staticmethod
    def _has_unsettled_or_pending_work_locked(
        owner: _Owner,
        *,
        include_delivery_uncertain: bool = True,
        include_unpersisted_bg: bool = True,
    ) -> bool:
        if owner.active_subs or owner.inflight_runs > 0:
            return True
        if include_delivery_uncertain and owner.delivery_uncertain:
            return True
        for sub in owner.subs.values():
            if not sub.get("completed_result") or sub.get("status") in ("preparing", "accepted"):
                return True
            if include_unpersisted_bg and sub.get("background") and not sub.get("completion_persisted"):
                return True
        return False

    def _abort_dead_parent_transport(self, owner: _Owner) -> None:
        """When the parent ACP process is already dead, close stdin and fail pending futures without killing children."""
        mark_dead = getattr(owner.rpc, "mark_dead_transport", None)
        if callable(mark_dead):
            try:
                mark_dead()
            except Exception:
                pass
        with owner.lock:
            if not owner.closed:
                owner.closed = True
                for rnd in owner.rounds:
                    if not rnd.get("completed"):
                        rnd["interrupted"] = True
                owner.active_tools.clear()
                owner._persist_view(force=True)
            unsettled = [
                sub for sub in owner.subs.values()
                if not sub.get("completed_result") or sub["task_id"] in owner.active_subs
            ]
        if unsettled:
            err = ProtocolError("agy_connection_closed", "Antigravity ACP process exited before a receipt", sent=True)
            for sub in unsettled:
                self._settle(owner, sub, rpc_exc=err)

    def _is_reclaimable_idle_locked(self, owner: _Owner, now: float, threshold: float) -> bool:
        if owner.closing or owner.close_timed_out:
            return False
        if self._parent_process_exited(owner):
            return False
        # If stdout closed on a legacy fake without a process handle, there is
        # no OS process to close via stdin EOF; real handles with closed stdout
        # still allow stdin EOF once idle so stdin-blocked children can exit.
        if not self._rpc_has_proc_handle(owner.rpc) and (owner.closed or bool(getattr(owner.rpc, "closed", False))):
            return False
        if self._has_unsettled_or_pending_work_locked(owner, include_delivery_uncertain=True, include_unpersisted_bg=True):
            return False
        return (now - owner.last_activity) >= threshold

    def _release_exited_owner_locked(self, sid: str, owner: _Owner) -> None:
        """Atomically persist writer_pid=0 BEFORE detaching and popping an exited owner.

        If SQLite raises (e.g. OperationalError: database is locked), the owner
        stays registered in ``self.owners`` so the next tick or resume retries cleanly.
        Any unpersisted background completion is transferred to ``_pending_completions``.
        """
        saved = self.ledger.get("session:" + sid)
        if saved and int(saved.get("writer_pid") or 0) == int(owner.rpc.pid):
            self.ledger.put("session:" + sid, {**saved, "writer_pid": 0})
        for sub in owner.subs.values():
            if sub.get("background") and sub.get("completed_result") and not sub.get("completion_persisted"):
                self._enqueue_pending_completion(sub)
        owner.detached = True
        if self.owners.get(sid) is owner:
            self.owners.pop(sid, None)

    def _close_rpc_idle(self, rpc: Any, *, timeout: float) -> bool:
        """Invoke graceful idle close on an RPC transport outside locks and confirm tree exit."""
        close_fn = getattr(rpc, "close_idle", None)
        if not callable(close_fn):
            return self._rpc_parent_exited(rpc) and (self._rpc_tree_alive(rpc) is not True)
        try:
            params = inspect.signature(close_fn).parameters
            accepts_timeout = "timeout" in params or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
            )
        except (TypeError, ValueError):
            accepts_timeout = False
        try:
            if accepts_timeout:
                close_fn(timeout=timeout)
            else:
                close_fn()
        except Exception:
            pass
        if not self._rpc_has_proc_handle(rpc):
            return bool(getattr(rpc, "closed", False))
        return self._rpc_parent_exited(rpc) and (self._rpc_tree_alive(rpc) is not True)

    def _close_owner_rpc(self, owner: _Owner, *, timeout: float) -> bool:
        """Invoke graceful idle close outside locks and confirm full process-tree exit."""
        return self._close_rpc_idle(owner.rpc, timeout=timeout)

    def _commit_close_result(self, sid: str, owner: _Owner, exited: bool) -> bool:
        with self.lock:
            with owner.lock:
                confirmed_exited = bool(exited and self._owner_fully_exited(owner)) or self._owner_fully_exited(owner)
                if confirmed_exited:
                    self._release_exited_owner_locked(sid, owner)
                else:
                    owner.close_timed_out = True
                    print(
                        f"[agy_sessions] idle close timed out for session {sid[:8]}; retaining owner pid={owner.rpc.pid}",
                        file=sys.stderr,
                    )
                owner.closing = False
                owner.close_done.set()
                return confirmed_exited

    def _retry_pending_completions(self) -> None:
        # Collect candidates under locks, perform registry IO OUTSIDE all locks.
        candidates: list[tuple[str, dict[str, Any], _Owner | None, bool]] = []
        seen_keys: set[str] = set()
        with self._pending_lock:
            unregistered_snapshot = set(self._unregistered_tasks)
            for sub_key, (sub, needs_register) in list(self._pending_completions.items()):
                if sub.get("completion_persisted"):
                    self._pending_completions.pop(sub_key, None)
                    continue
                seen_keys.add(sub_key)
                task_id = str(sub.get("task_id") or "")
                candidates.append((sub_key, sub, None, bool(needs_register or task_id in unregistered_snapshot)))
        with self.lock:
            owners = list(self.owners.values())
        for owner in owners:
            with owner.lock:
                for sub in list(owner.subs.values()):
                    if sub.get("background") and sub.get("completed_result") and not sub.get("completion_persisted"):
                        sub_key = str(sub.get("key") or "message:" + _fp([sub.get("task_id")]))
                        if sub_key not in seen_keys:
                            seen_keys.add(sub_key)
                            task_id = str(sub.get("task_id") or "")
                            candidates.append((sub_key, sub, owner, bool(task_id in unregistered_snapshot)))
        for sub_key, sub, owner, needs_register in candidates:
            task_id = str(sub.get("task_id") or "")
            persisted = False
            try:
                if needs_register:
                    persisted = self._persist_recovered_completion(sub)
                else:
                    built = self._build_bg_completion_payload(sub)
                    if built is None:
                        persisted = True
                    else:
                        bg_fields, exit_code = built
                        persisted = bool(self.registry.complete_managed(task_id, bg_fields, exit_code))
            except Exception:
                persisted = False
            if persisted:
                if owner is not None:
                    with owner.lock:
                        sub["completion_persisted"] = True
                        try:
                            self.ledger.put(sub_key, sub)
                        except Exception:
                            pass
                else:
                    sub["completion_persisted"] = True
                    try:
                        self.ledger.put(sub_key, sub)
                    except Exception:
                        pass
                with self._pending_lock:
                    self._pending_completions.pop(sub_key, None)
                    self._unregistered_tasks.discard(task_id)

    def _reap_exited_owners(self) -> int:
        released = 0
        # First snapshot dead-parent owners to abort/settle outside self.lock.
        with self.lock:
            dead_parents = [
                owner for owner in self.owners.values()
                if self._parent_process_exited(owner)
            ]
        for owner in dead_parents:
            with owner.lock:
                needs_abort = (not owner.closed) or bool(owner.active_subs)
            if needs_abort:
                self._abort_dead_parent_transport(owner)
        with self.lock:
            self._orphan_rpcs = [
                rpc for rpc in self._orphan_rpcs
                if not (self._rpc_parent_exited(rpc) and (self._rpc_tree_alive(rpc) is not True))
            ]
            for sid, owner in list(self.owners.items()):
                with owner.lock:
                    if owner.closing:
                        continue
                    if self._has_unsettled_or_pending_work_locked(
                        owner,
                        include_delivery_uncertain=False,
                        include_unpersisted_bg=False,
                    ):
                        continue
                    if self._owner_fully_exited(owner):
                        try:
                            self._release_exited_owner_locked(sid, owner)
                            released += 1
                        except Exception as exc:
                            print(
                                f"[agy_sessions] failed to release exited owner {sid[:8]}: {type(exc).__name__}",
                                file=sys.stderr,
                            )
        return released

    def tick(self) -> int:
        """Run one maintenance pass: retry completions, reap dead owners, and dynamically reclaim idle owners."""
        self._retry_pending_completions()
        reclaimed = self._reap_exited_owners()
        while not self._stopped.is_set():
            candidate: tuple[str, _Owner] | None = None
            with self.lock:
                now = self._monotonic()
                live_count = self._live_session_count_locked()
                threshold = self.current_idle_threshold(live_count)
                oldest: tuple[float, str, _Owner] | None = None
                for sid, owner in list(self.owners.items()):
                    with owner.lock:
                        if not self._is_reclaimable_idle_locked(owner, now, threshold):
                            continue
                        idle_since = owner.last_activity
                        if oldest is None or idle_since < oldest[0]:
                            oldest = (idle_since, sid, owner)
                if oldest is not None:
                    _, sid, owner = oldest
                    with owner.lock:
                        owner.closing = True
                        owner.close_done.clear()
                    candidate = (sid, owner)
            if candidate is None:
                break
            sid, owner = candidate
            try:
                exited = self._close_owner_rpc(owner, timeout=self.close_timeout_seconds)
                if self._commit_close_result(sid, owner, exited):
                    reclaimed += 1
            except Exception as exc:
                with owner.lock:
                    if not self._owner_fully_exited(owner):
                        owner.close_timed_out = True
                    owner.closing = False
                    owner.close_done.set()
                print(
                    f"[agy_sessions] idle close failed for {sid[:8]}: {type(exc).__name__}",
                    file=sys.stderr,
                )
                break
        return reclaimed

    def _monitor_loop(self) -> None:
        while not self._stopped.wait(self.monitor_interval_seconds):
            try:
                self.tick()
            except Exception as exc:
                if not self._stopped.is_set():
                    print(f"[agy_sessions] monitor tick error: {type(exc).__name__}", file=sys.stderr)

    def close(self, *, close_idle_owners: bool = True, timeout: float = 3.0, close_ledger: bool = True) -> None:
        """Stop the idle monitor and gracefully close all currently-idle ACP writers."""
        self._stopped.set()
        if self._monitor_thread.is_alive() and threading.current_thread() is not self._monitor_thread:
            self._monitor_thread.join(timeout=2.0)
        claimed: list[tuple[str, _Owner]] = []
        if close_idle_owners:
            try:
                self._reap_exited_owners()
            except Exception:
                pass
            with self.lock:
                for sid, owner in list(self.owners.items()):
                    with owner.lock:
                        if (
                            owner.closing
                            or owner.close_timed_out
                            or self._parent_process_exited(owner)
                            or (not self._rpc_has_proc_handle(owner.rpc) and (owner.closed or bool(getattr(owner.rpc, "closed", False))))
                            or self._has_unsettled_or_pending_work_locked(
                                owner,
                                include_delivery_uncertain=True,
                                include_unpersisted_bg=True,
                            )
                        ):
                            continue
                        owner.closing = True
                        owner.close_done.clear()
                        claimed.append((sid, owner))
            if claimed:
                deadline = time.monotonic() + max(0.0, float(timeout))

                def _close_one(item: tuple[str, _Owner]) -> None:
                    s, o = item
                    rem = max(0.0, deadline - time.monotonic())
                    try:
                        exited = self._close_owner_rpc(o, timeout=rem)
                        self._commit_close_result(s, o, exited)
                    except Exception:
                        with o.lock:
                            if not self._owner_fully_exited(o):
                                o.close_timed_out = True
                            o.closing = False
                            o.close_done.set()

                workers = [
                    threading.Thread(target=_close_one, args=(item,), daemon=True, name=f"agy-acp-close-{i}")
                    for i, item in enumerate(claimed)
                ]
                for w in workers:
                    w.start()
                for w in workers:
                    rem = max(0.0, deadline - time.monotonic())
                    w.join(timeout=rem + 0.5)
        if close_ledger:
            # Wait briefly for any lock-free in-flight spawns (including sid=="")
            # to notice _stopped and finish cleanup before deciding to close ledger.
            self._spawns_idle_event.wait(timeout=min(max(0.0, float(timeout)), 2.0))
            with self.lock:
                with self._pending_lock:
                    has_pending = bool(self._pending_completions)
                has_active = (
                    (self._inflight_spawns > 0)
                    or bool(self._starting)
                    or bool(self._inflight_messages)
                    or has_pending
                    or self._monitor_thread.is_alive()
                )
                if not has_active:
                    for owner in self.owners.values():
                        with owner.lock:
                            if owner.closing or self._has_unsettled_or_pending_work_locked(
                                owner,
                                include_delivery_uncertain=False,
                                include_unpersisted_bg=True,
                            ):
                                has_active = True
                                break
                if not has_active:
                    try:
                        self.ledger.close()
                    except Exception:
                        pass

    def _discard_unused_owner_outside_lock(self, owner: _Owner) -> None:
        """Close a freshly spawned unused owner without holding self.lock.

        If another concurrent request has already adopted or submitted work on
        ``owner``, leave it untouched so active tasks are never interrupted.
        """
        sid = owner.sid
        with self.lock:
            with owner.lock:
                if (
                    owner.active_subs
                    or owner.subs
                    or owner.inflight_runs > 1
                    or owner.closing
                    or owner.detached
                    or (sid and self.owners.get(sid) is not owner)
                ):
                    return
                owner.closing = True
                owner.close_done.clear()
        try:
            close_unused_writer(owner.rpc)
        except BaseException:
            with self.lock:
                with owner.lock:
                    if not self._owner_fully_exited(owner):
                        owner.close_timed_out = True
                    else:
                        try:
                            self._release_exited_owner_locked(sid, owner)
                        except Exception:
                            pass
                    owner.closing = False
                    owner.close_done.set()
            raise
        with self.lock:
            with owner.lock:
                if self._owner_fully_exited(owner) or not self._rpc_has_proc_handle(owner.rpc):
                    try:
                        self._release_exited_owner_locked(sid, owner)
                    except Exception:
                        pass
                else:
                    owner.close_timed_out = True
                owner.closing = False
                owner.close_done.set()

    @staticmethod
    def _dedup_result_from_previous(previous: dict[str, Any], fingerprint: str, mid: str) -> dict[str, Any]:
        if previous.get("fingerprint") != fingerprint:
            raise ProtocolError("message_id_conflict", "message_id was already used with different input")
        if previous.get("completed_result"):
            return _merge_title_fields(
                {**previous["completed_result"], "deduplicated": True},
                str(previous.get("session_id") or ""),
                previous.get("title_fields"),
            )
        if previous.get("status") == "rejected" and previous.get("error_result"):
            return {**previous["error_result"], "deduplicated": True}
        if previous.get("status") == "accepted":
            return _merge_title_fields(
                {"ok": True, "success": True, "agent_type": "agy", "agy_control": True,
                 "task_id": previous.get("task_id"), "session_id": previous.get("session_id"),
                 "message_id": mid, "delivery": previous.get("delivery"), "background": previous.get("background"),
                 "execution_status": "running", "deduplicated": True,
                 "note": "先前消息已由本地 ACP controller 接受；不会重复写入。"},
                str(previous.get("session_id") or ""), previous.get("title_fields"),
            )
        return {
            **failure(ProtocolError("agy_delivery_unknown", "Prior ACP submission is unresolved; it will not be resent", sent=True), mid),
            "deduplicated": True,
            "session_id": previous.get("session_id"),
            "delivery": previous.get("delivery", {"status": "unknown"}),
        }

    def run(self, payload: dict[str, Any], context: dict[str, Any], *, task_id: str, cwd: str, stream=None, meta=None) -> dict[str, Any]:
        mid = str(payload.get("message_id") or task_id)
        title_error = validate_title_payload(payload)
        if title_error:
            return failure(ProtocolError("invalid_arguments", title_error), mid)
        prompt, sid = str(payload.get("prompt") or ""), str(payload.get("resume_session_id") or "")
        new_session = not sid
        if not prompt.strip(): return failure(ProtocolError("invalid_prompt", "prompt is required"), mid)
        key = "message:" + _fp([context.get("user_id"), context.get("conversation_id"), sid, mid])
        fingerprint = _fp({
            "prompt": prompt, "cwd": cwd, "model": payload.get("model") or "",
            "track": payload.get("_subagent_track"),
            **{k: payload[k] for k in ("title", "update_title") if k in payload},
        })
        launch = current_launch()
        claimed_owner: _Owner | None = None
        reserved_msg_ev: threading.Event | None = None
        try:
            owner: _Owner | None = None
            spawned = False
            while True:
                wait_event: threading.Event | None = None
                wait_reason = ""
                need_spawn = False
                reserved_event: threading.Event | None = None
                dead_parent_to_abort: _Owner | None = None
                with self.lock:
                    if self._stopped.is_set():
                        raise ProtocolError("agy_controller_stopped", "Antigravity ACP controller is shutting down")
                    startup_checkpoint(launch)
                    previous = self.ledger.get(key)
                    if previous:
                        return self._dedup_result_from_previous(previous, fingerprint, mid)
                    if reserved_msg_ev is None:
                        existing_msg_ev = self._inflight_messages.get(key)
                        if existing_msg_ev is not None:
                            wait_event = existing_msg_ev
                            wait_reason = "deduplicating"
                        else:
                            reserved_msg_ev = threading.Event()
                            self._inflight_messages[key] = reserved_msg_ev
                    if wait_event is None:
                        if sid and payload.get("_legacy_exec_busy"): raise ProtocolError("legacy_exec_session_not_steerable", "A legacy headless writer is running; no second ACP writer was started")
                        if sid and sid in self._starting:
                            wait_event = self._starting[sid]
                            wait_reason = "starting"
                        else:
                            owner = self.owners.get(sid) if sid else None
                            if owner is not None:
                                with owner.lock:
                                    if owner.closing:
                                        wait_event = owner.close_done
                                        wait_reason = "closing"
                                    elif owner.close_timed_out:
                                        if self._owner_fully_exited(owner):
                                            if not owner.closed or owner.active_subs:
                                                dead_parent_to_abort = owner
                                            else:
                                                self._release_exited_owner_locked(sid, owner)
                                                owner = None
                                        else:
                                            if self._parent_process_exited(owner) and (not owner.closed or owner.active_subs):
                                                dead_parent_to_abort = owner
                                            else:
                                                raise ProtocolError(
                                                    "agy_writer_exiting",
                                                    "Prior AGY ACP writer did not exit after idle close; no second writer was started",
                                                )
                                    elif self._parent_process_exited(owner):
                                        # Parent ACP process exited (even if a grandchild still holds stdout
                                        # and owner.closed is still False). Never write to a dead parent!
                                        if not owner.closed or owner.active_subs:
                                            dead_parent_to_abort = owner
                                        elif self._owner_fully_exited(owner):
                                            self._release_exited_owner_locked(sid, owner)
                                            owner = None
                                        else:
                                            raise ProtocolError(
                                                "agy_writer_unobservable",
                                                "Prior ACP child process tree is still running; no second writer was started",
                                            )
                                    elif owner.closed or bool(getattr(owner.rpc, "closed", False)):
                                        if self._owner_fully_exited(owner):
                                            self._release_exited_owner_locked(sid, owner)
                                            owner = None
                                        elif self._rpc_has_proc_handle(owner.rpc):
                                            raise ProtocolError(
                                                "agy_writer_unobservable",
                                                "Prior ACP writer may still own this session; no second writer was started",
                                            )
                                        else:
                                            for sub in owner.subs.values():
                                                if sub.get("background") and sub.get("completed_result") and not sub.get("completion_persisted"):
                                                    self._enqueue_pending_completion(sub)
                                            owner.detached = True
                                            self.owners.pop(sid, None)
                                            owner = None
                                    else:
                                        # Claim inflight_runs BEFORE owner_guard, but do NOT refresh
                                        # last_activity until owner_guard succeeds (avoid resetting idle on rejection).
                                        owner.inflight_runs += 1
                                        claimed_owner = owner
                            if wait_event is None and dead_parent_to_abort is None:
                                if owner is not None:
                                    self.owner_guard(owner)
                                    with owner.lock:
                                        owner.last_activity = self._monotonic()
                                    break
                                if sid:
                                    saved = self.ledger.get("session:" + sid)
                                    if saved.get("writer_pid"):
                                        writer_state = _probe_writer(int(saved.get("writer_pid") or 0), saved.get("writer_identity"), self.writer_probe)
                                        if writer_state != "dead":
                                            raise ProtocolError("agy_writer_unobservable", "Prior ACP writer may still own this session; no second writer was started")
                                    reserved_event = threading.Event()
                                    self._starting[sid] = reserved_event
                                self._inflight_spawns += 1
                                self._spawns_idle_event.clear()
                                need_spawn = True
                if dead_parent_to_abort is not None:
                    self._abort_dead_parent_transport(dead_parent_to_abort)
                    continue
                if wait_event is not None:
                    wait_timeout = self.dedup_wait_seconds if wait_reason == "deduplicating" else self.close_wait_seconds
                    deadline = time.monotonic() + wait_timeout
                    woke = False
                    while True:
                        startup_checkpoint(launch)
                        rem = deadline - time.monotonic()
                        if rem <= 0:
                            break
                        if wait_event.wait(timeout=min(0.1, rem)):
                            woke = True
                            break
                    if not woke:
                        if wait_reason == "deduplicating":
                            raise ProtocolError(
                                "agy_delivery_unknown",
                                "Concurrent ACP submission with the same message_id is still in progress",
                                sent=True,
                            )
                        raise ProtocolError(
                            "agy_writer_exiting",
                            f"Prior AGY ACP writer is still {wait_reason}; no second writer was started",
                        )
                    startup_checkpoint(launch)
                    continue
                if need_spawn:
                    # Spawn and initialize/resume OUTSIDE self.lock so slow startup
                    # or failed-startup close_idle never blocks unrelated sessions.
                    spawn_reserved_cleared = False
                    try:
                        try:
                            startup_checkpoint(launch)
                            if not sid:
                                try: self.settings_updater()
                                except Exception as exc:
                                    raise ProtocolError("agy_settings_update_failed", str(exc)) from exc
                            new_owner = _Owner(self, cwd, sid, str(payload.get("model") or ""))
                        except BaseException as exc:
                            unclosed_owner = getattr(exc, "unclosed_owner", None)
                            unclosed_rpc = getattr(exc, "unclosed_rpc", None)
                            with self.lock:
                                if unclosed_owner is not None:
                                    owner_sid = sid or str(getattr(unclosed_owner, "sid", "") or "")
                                    if owner_sid and owner_sid not in self.owners:
                                        self.owners[owner_sid] = unclosed_owner
                                    else:
                                        self._orphan_rpcs.append(unclosed_owner.rpc)
                                elif unclosed_rpc is not None:
                                    if sid:
                                        try:
                                            self.owners[sid] = _Owner(self, cwd, sid, "", _preexisting_rpc=unclosed_rpc)
                                        except Exception as retain_exc:
                                            self._orphan_rpcs.append(unclosed_rpc)
                                            print(
                                                f"[agy_sessions] failed to retain unclosed rpc for {sid[:8]}: {type(retain_exc).__name__}",
                                                file=sys.stderr,
                                            )
                                    else:
                                        self._orphan_rpcs.append(unclosed_rpc)
                            raise

                        # Check startup cancellation BEFORE publishing new_owner to
                        # self.owners so a cancelled startup never becomes visible to peers.
                        try:
                            startup_checkpoint(launch, cleanup=lambda: close_unused_writer(new_owner.rpc))
                        except BaseException as cancel_exc:
                            new_owner.detached = True
                            cancel_exited = (not isinstance(cancel_exc, InterruptError)) and (
                                self._owner_fully_exited(new_owner) or not self._rpc_has_proc_handle(new_owner.rpc)
                            )
                            if cancel_exited:
                                if new_owner.sid:
                                    try:
                                        with self.lock:
                                            saved = self.ledger.get("session:" + new_owner.sid)
                                            if saved and int(saved.get("writer_pid") or 0) == int(new_owner.rpc.pid):
                                                self.ledger.put("session:" + new_owner.sid, {**saved, "writer_pid": 0})
                                    except Exception:
                                        pass
                            else:
                                new_owner.close_timed_out = True
                                with self.lock:
                                    owner_sid = sid or new_owner.sid
                                    if owner_sid and owner_sid not in self.owners:
                                        self.owners[owner_sid] = new_owner
                                    else:
                                        self._orphan_rpcs.append(new_owner.rpc)
                            raise

                        # Publish newly spawned owner under self.lock.
                        stopped_during_spawn = False
                        with self.lock:
                            if self._stopped.is_set():
                                stopped_during_spawn = True
                            else:
                                self.owners[new_owner.sid] = new_owner
                                with new_owner.lock:
                                    new_owner.inflight_runs += 1
                                    new_owner.last_activity = self._monotonic()
                                claimed_owner = new_owner
                                owner = new_owner
                                spawned = True
                            if reserved_event is not None and sid:
                                if self._starting.get(sid) is reserved_event:
                                    self._starting.pop(sid, None)
                                reserved_event.set()
                                spawn_reserved_cleared = True
                        if stopped_during_spawn:
                            new_owner.detached = True
                            exited = self._close_owner_rpc(new_owner, timeout=self.close_timeout_seconds)
                            with self.lock:
                                if exited:
                                    try:
                                        saved = self.ledger.get("session:" + new_owner.sid)
                                        if saved and int(saved.get("writer_pid") or 0) == int(new_owner.rpc.pid):
                                            self.ledger.put("session:" + new_owner.sid, {**saved, "writer_pid": 0})
                                    except Exception:
                                        pass
                                else:
                                    new_owner.close_timed_out = True
                                    self.owners[new_owner.sid] = new_owner
                            raise ProtocolError("agy_controller_stopped", "Antigravity ACP controller is shutting down")
                    finally:
                        with self.lock:
                            if not spawn_reserved_cleared and reserved_event is not None and sid:
                                if self._starting.get(sid) is reserved_event:
                                    self._starting.pop(sid, None)
                                reserved_event.set()
                            self._inflight_spawns = max(0, self._inflight_spawns - 1)
                            if self._inflight_spawns == 0:
                                self._spawns_idle_event.set()

                    startup_checkpoint(launch, cleanup=lambda: self._discard_unused_owner_outside_lock(new_owner))
                    if new_session:
                        try:
                            agy_cli.persist_agy_session(Path(cwd), str(payload.get("cwd") or "."), new_owner.sid, prompt, model=new_owner.model)
                        except OSError:
                            pass
                    break

            assert owner is not None
            title_fields = read_explicit_title("agy", owner.sid)
            requested_title = payload.get("update_title" if sid else "title")
            if requested_title is not None:
                try:
                    title_fields = save_explicit_title("agy", owner.sid, requested_title, "")
                    title_fields["title_update"] = {"status": "applied", "native_source": ""}
                except Exception as exc:
                    result = {
                        **failure(ProtocolError("title_update_failed", str(exc)), mid),
                        "session_id": owner.sid,
                        "title_update": {"status": "failed", "native_status": "unconfirmed"},
                    }
                    self.ledger.put(key, {"fingerprint": fingerprint, "status": "rejected", "error_result": result})
                    return result
            if title_fields:
                with owner.lock:
                    owner.title_fields = {k: v for k, v in title_fields.items() if k != "title_update"}
            track = payload.get("_subagent_track") or ("none" if payload.get("background") else "sync")
            startup_checkpoint(
                launch,
                seal=True,
                cleanup=(lambda: self._discard_unused_owner_outside_lock(owner)) if spawned else None,
            )
            dedup_hit: dict[str, Any] | None = None
            with self.lock:
                if self._stopped.is_set():
                    raise ProtocolError("agy_controller_stopped", "Antigravity ACP controller is shutting down")
                previous_again = self.ledger.get(key)
                if previous_again:
                    dedup_hit = self._dedup_result_from_previous(previous_again, fingerprint, mid)
                if dedup_hit is None:
                    with owner.lock:
                        if (
                            owner.closed
                            or owner.closing
                            or owner.detached
                            or bool(getattr(owner.rpc, "closed", False))
                            or self._parent_process_exited(owner)
                        ):
                            raise ProtocolError("agy_controller_offline", "Antigravity ACP connection is closed")
                        was_busy = bool(owner.active_subs)
                        submission_mode = "busy" if was_busy else "idle"
                        next_seq = owner.sequence + 1
                        sub = {"key":key,"fingerprint":fingerprint,"task_id":task_id,"message_id":mid,"session_id":owner.sid,"cwd":cwd,
                               "background":bool(payload.get("background")),"track":track,
                               "wake_on_done": payload.get("_subagent_wake_on_done") is not False,
                               "status":"preparing","context":context,
                               "title_fields":title_fields,
                               "sequence":next_seq,"message_start":len(owner.messages),
                               "delivery":{"status":"not_delivered","phase":"preparation","submission_mode":submission_mode}}
                        self.ledger.put(key, sub)
                        try:
                            rid, future = owner.rpc.send("session/prompt", {"sessionId":owner.sid,"prompt":[{"type":"text","text":prompt}]})
                        except ProtocolError as exc:
                            if not exc.sent:
                                self.ledger.delete(key)
                            else:
                                owner.delivery_uncertain = True
                                sub.update(
                                    status="unknown",
                                    delivery={"status":"unknown","rpc_request_id":exc.rpc_id,"submission_mode":submission_mode},
                                )
                                self.ledger.put(key, sub)
                            if title_fields:
                                return {**failure(exc, mid), "session_id": owner.sid, **title_fields}
                            raise
                        except Exception:
                            self.ledger.delete(key)
                            raise
                        owner.sequence = next_seq
                        owner.latest_task_id = task_id
                        owner.last_activity = self._monotonic()
                        sess_meta = self.ledger.get("session:" + owner.sid)
                        if sess_meta:
                            sess_meta["last_sequence"] = owner.sequence
                            self.ledger.put("session:" + owner.sid, sess_meta)
                        if was_busy and owner.rounds:
                            # Busy append shares the live in-progress round so viewing the
                            # active turn keeps previously streamed thinking/tools visible.
                            cur = owner.rounds[-1]
                            cur.setdefault("sequences", {cur.get("sequence")}).add(owner.sequence)
                            cur.setdefault("task_ids", set()).add(task_id)
                            cur["completed"] = False
                        else:
                            owner.rounds.append({
                                "sequence": owner.sequence,
                                "sequences": {owner.sequence},
                                "task_ids": {task_id},
                                "task_id": task_id,
                                "prompt_preview": prompt.strip()[:200],
                                "submission_mode": submission_mode,
                                "blocks_state": agy_cli.agy_acp_blocks_init(),
                                "completed": False,
                                "interrupted": False,
                            })
                        owner.subs[task_id] = sub
                        self.callbacks[task_id] = {"stream": stream, "meta": meta}
                        prior_active = list(owner.active_subs)
                        owner.active_subs.add(task_id)
                        if launch is not None:
                            launch.running(owner.sid, is_active=lambda: not owner.closed and task_id in owner.active_subs)
                        sub.update(status="accepted", delivery={"status":"accepted","rpc_request_id":rid,"method":"session/prompt",
                            "submission_mode":submission_mode,"transport":"written","upstream_confirmation":"unknown",
                            "append_requested":was_busy,
                            "queue_handling":"set_for_new_session" if new_session else "unchanged_for_continue",
                            "accepted_at":time.time()})
                        self.ledger.put(key, sub)
                        if reserved_msg_ev is not None:
                            if self._inflight_messages.get(key) is reserved_msg_ev:
                                self._inflight_messages.pop(key, None)
                            reserved_msg_ev.set()
                            reserved_msg_ev = None
                        bg_title_fields = {k: v for k, v in title_fields.items() if k in _TITLE_SUMMARY_KEYS}
                        task_desc = _agy_task_description(title_fields)
                        try:
                            if requested_title is not None and prior_active and hasattr(self.registry, "update_task_fields"):
                                for prev_tid in prior_active:
                                    if prev_tid != task_id:
                                        try:
                                            self.registry.update_task_fields(
                                                prev_tid,
                                                {**bg_title_fields, "description": task_desc},
                                                reemit_started=not sub["background"],
                                            )
                                        except Exception:
                                            pass
                            if sub["background"]:
                                try:
                                    self.registry.register_managed(task_id=task_id, pid=owner.rpc.pid, cancel=lambda: False, cwd=cwd,
                                        display_launch_id=launch.id if launch is not None else "",
                                        conversation_id=str(context.get("conversation_id") or ""), user_id=str(context.get("user_id") or ""),
                                        device_id=str(context.get("device_id") or ""), k_conv_blob=str(payload.get("_k_conv_blob") or ""),
                                        k_agent_blob=str(payload.get("_k_agent_blob") or ""), description=task_desc,
                                        extra={"subagent_kind":"agy","subagent_track":track,"session_id":owner.sid,
                                               **({"subagent_wake_on_done": False} if payload.get("_subagent_wake_on_done") is False else {}),
                                               "agy_control":True,"turn_sequence":owner.sequence,
                                               "prompt_preview":prompt.strip()[:120],"agent_cwd":owner.cwd,"model":owner.model or None,
                                               **bg_title_fields})
                                except Exception as reg_exc:
                                    with self._pending_lock:
                                        self._unregistered_tasks.add(task_id)
                                    print(
                                        f"[agy_sessions] register_managed failed after ACP send for task {task_id}: {type(reg_exc).__name__}",
                                        file=sys.stderr,
                                    )
                            owner._persist_view(force=True)
                        finally:
                            def settled() -> None:
                                rpc_reply: Any = None
                                rpc_exc: BaseException | None = None
                                try: rpc_reply = future.result()
                                except BaseException as exc: rpc_exc = exc
                                self._settle(owner, sub, rpc_reply=rpc_reply, rpc_exc=rpc_exc)
                            threading.Thread(target=settled, daemon=True, name="agy-acp-receipt").start()
            if dedup_hit is not None:
                if spawned:
                    self._discard_unused_owner_outside_lock(owner)
                return dedup_hit
            result = self._result(sub, owner)
            if not sub["background"]:
                # Sync waits only for the ACP RPC lifecycle; it is not a steer receipt.
                try:
                    rpc_reply = future.result(timeout=float(payload.get("timeout_seconds") or 30))
                except ProtocolError as exc:
                    self._settle(owner, sub, rpc_exc=exc)
                    raise
                except (TimeoutError, FutureTimeoutError) as exc:
                    raise ProtocolError("agy_delivery_unknown", "ACP prompt timed out; delivery outcome is unknown", sent=True, rpc_id=rid) from exc
                self._settle(owner, sub, rpc_reply=rpc_reply); result = sub["completed_result"]
            return result
        except StartupInterrupted: raise
        except ProtocolError as exc: return failure(exc, mid)
        except Exception as exc: return failure(ProtocolError("agy_controller_error", type(exc).__name__), mid)
        finally:
            if reserved_msg_ev is not None:
                with self.lock:
                    if self._inflight_messages.get(key) is reserved_msg_ev:
                        self._inflight_messages.pop(key, None)
                    reserved_msg_ev.set()
            if claimed_owner is not None:
                with claimed_owner.lock:
                    claimed_owner.inflight_runs = max(0, claimed_owner.inflight_runs - 1)
