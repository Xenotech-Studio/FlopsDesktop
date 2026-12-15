"""One Codex writer per session, native steering, per-call turn subscriptions.

Lock order: submission -> state -> ledger. The RPC reader never takes submission;
waiting for inference never holds either lock. Receipts survive controller exit.
"""
from __future__ import annotations

import copy
import hashlib
import inspect
import json
import math
from pathlib import Path
import sys
import threading
import time
from typing import Any

from .running_agent_sessions import InterruptError, StartupInterrupted, close_unused_writer, current_launch, discard_unused_owner, startup_checkpoint
from .codex_app_server import AppServer, ProtocolError, Rejected, probe_protocol
from .codex_ledger import Ledger
from .codex_quota import (
    DEFAULT_RATE_LIMIT_READ_TIMEOUT,
    RateLimitTracker,
    now_iso_utc,
    unsupported_subscription_quota,
)
from . import codex_cli
from .session_metadata import validate_title_payload, save_explicit_title, read_explicit_title

NATIVE_TERMINAL_STATUSES = {"completed", "failed", "interrupted"}


def native_terminal_result(sub):
    evidence = sub.get("native_terminal")
    if not isinstance(evidence, dict) or evidence.get("version") != 1:
        return None
    result = evidence.get("result") or sub.get("completed_result") or {}
    if (sub.get("status") != "accepted" or sub.get("delivery", {}).get("status") != "accepted"
            or evidence.get("client_user_message_id") != sub.get("client_user_message_id")
            or not sub.get("client_user_message_id")
            or result.get("execution_status") not in NATIVE_TERMINAL_STATUSES
            or result["execution_status"] != evidence.get("status")
            or any(not sub.get(field) or result.get(field) != sub[field]
                   for field in ("session_id", "turn_id", "message_id", "task_id"))):
        return None
    return result


def confirmed_terminal(sub):
    if "native_terminal" in sub:
        return native_terminal_result(sub) is not None
    result = sub.get("completed_result") or {}
    # Older controllers also wrote a failure on EOF. It is not native evidence.
    return bool(result) and not (
        sub.get("outcome_unconfirmed")
        or (result.get("terminal_error") or {}).get("message") == "Codex controller connection closed"
    )


def log_terminal(stage, sub):
    print("[codex_terminal] " + json.dumps({
        "stage": stage, "session_id": sub.get("session_id"), "turn_id": sub.get("turn_id"),
        "receipt": sub.get("key"), "task_id": sub.get("task_id"),
    }), file=sys.stderr)


def fingerprint(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def failure(exc: ProtocolError, message_id: str = "") -> dict[str, Any]:
    return {"ok": False, "success": False, "agent_type": "codex", "error_code": exc.code,
            "error": str(exc), "message_id": message_id,
            "delivery": {"status": "unknown" if exc.sent else "not_delivered", "rpc_request_id": exc.rpc_id}}


def legacy_event(method: str, params: dict[str, Any]) -> dict[str, Any] | None:
    """Adapt app-server item vocabulary to the existing exec transcript renderer."""
    if method not in ("item/started", "item/completed"):
        return None
    item = dict(params.get("item") or {})
    typ = item.get("type")
    names = {"agentMessage": "agent_message", "commandExecution": "command_execution",
             "fileChange": "file_changes", "mcpToolCall": "mcp_tool_calls", "webSearch": "web_search"}
    if typ == "reasoning":
        item["text"] = "\n".join(item.get("summary") or item.get("content") or [])
    elif typ in names:
        item["type"] = names[typ]
        if typ == "commandExecution":
            item["aggregated_output"] = item.get("aggregatedOutput") or ""
        if typ == "mcpToolCall":
            item["tool"] = item.get("tool") or item.get("name")
    else:
        return None
    return {"type": method.replace("/", "."), "item": item}


class Owner:
    def __init__(
        self,
        manager: "CodexSessions",
        cwd: str,
        sid: str,
        model: str,
        *,
        supports_rate_limits_read: bool = False,
    ):
        self.manager, self.sid, self.cwd, self.model = manager, sid, cwd, model
        self.lock = threading.RLock()
        self.active = ""
        self.turns: dict[str, dict[str, Any]] = {}
        self.subscribers: dict[str, dict[str, Any]] = {}
        self.items: dict[str, dict[str, str]] = {}
        self.closed = False
        self.rpc = None
        self.last_activity = time.monotonic()
        self.supports_rate_limits_read = bool(supports_rate_limits_read)
        self.quota = RateLimitTracker()
        self.finalizing_turns: set[str] = set()
        self._finalizer_threads: list[threading.Thread] = []
        self._quota_read_seq = 0
        self.rpc = manager.factory(manager.executable, cwd, self.event)
        method = "thread/resume" if sid else "thread/start"
        params: dict[str, Any] = {"cwd": cwd, "approvalPolicy": "never", "sandbox": manager.sandbox}
        if model:
            params["model"] = model
        if sid:
            params["threadId"] = sid
        try:
            if sid:
                saved = manager.ledger.get("session:" + sid)
                manager.ledger.put("session:" + sid, {**saved, "writer_pid": self.rpc.pid})
            answer, _ = self.rpc.call(method, params)
            self.sid = answer["thread"]["id"]
            self.model = answer.get("model") or model
            saved = manager.ledger.get("session:" + self.sid)
            manager.ledger.put("session:" + self.sid, {**saved, "writer_pid": self.rpc.pid})
            for turn in answer["thread"].get("turns", []):
                # Never resume work implicitly. A foreign active writer must not
                # become a second generation process in this controller.
                if turn.get("status") == "inProgress":
                    raise ProtocolError("codex_session_busy_unowned", "Resumed thread reports an unowned active turn; no input was sent")
        except Exception:
            startup_checkpoint(current_launch(), cleanup=lambda: close_unused_writer(self.rpc))
            self.rpc.close_idle()
            raise

    def turn(self, tid: str) -> dict[str, Any]:
        with self.lock:
            if tid not in self.turns:
                saved = self.manager.ledger.get("session:" + self.sid)
                sequence = int(saved.get("sequence", 0)) + 1
                self.manager.ledger.put("session:" + self.sid, {**saved, "sequence": sequence})
                self.turns[tid] = {"id": tid, "sequence": sequence, "status": "inProgress",
                    "blocks": codex_cli.codex_agent_blocks_init(), "event": threading.Event(),
                    "ended": False, "finalizing": False, "subscription_quota": None,
                    "started": time.monotonic(), "last_output": time.monotonic(), "message_ids": []}
            return self.turns[tid]

    def _call_rate_limits_read(self, timeout: float) -> tuple[dict[str, Any], int]:
        call_fn = self.rpc.call
        try:
            params = inspect.signature(call_fn).parameters
            accepts_timeout = "timeout" in params or any(
                p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
            )
        except (TypeError, ValueError):
            accepts_timeout = False
        if accepts_timeout:
            return call_fn("account/rateLimits/read", {}, timeout=timeout)
        return call_fn("account/rateLimits/read", {})

    def _finalize_turn_with_quota(self, turn: dict[str, Any], generation: int, seq: int) -> None:
        """Query account/rateLimits/read once off the JSON-RPC reader thread, then deliver."""
        queried_at = now_iso_utc()
        quota_snapshot: dict[str, Any] | None = None
        try:
            answer, _ = self._call_rate_limits_read(self.manager.rate_limit_read_timeout)
            with self.lock:
                quota_snapshot = self.quota.apply_full_read(
                    answer,
                    queried_at=now_iso_utc(),
                    expected_generation=generation,
                    seq=seq,
                )
        except Rejected as exc:
            err_code = exc.error.get("code") if isinstance(exc.error, dict) else None
            with self.lock:
                if err_code == -32601:
                    quota_snapshot = unsupported_subscription_quota(
                        "app_server_protocol",
                        "protocol_unsupported",
                        "Codex app-server does not implement account/rateLimits/read",
                    )
                else:
                    quota_snapshot = self.quota.snapshot_after_failure(
                        error_code="rate_limits_read_rejected",
                        reason=str(exc) or "Codex rejected account/rateLimits/read",
                        queried_at=queried_at,
                    )
        except ProtocolError as exc:
            if getattr(exc, "is_timeout", False) or "timed out" in str(exc).lower():
                code = "rate_limits_read_timeout"
            elif exc.code in ("codex_connection_closed", "codex_controller_offline"):
                code = "rate_limits_connection_closed"
            else:
                code = "rate_limits_read_failed"
            with self.lock:
                quota_snapshot = self.quota.snapshot_after_failure(
                    error_code=code,
                    reason=str(exc) or "Codex account/rateLimits/read failed",
                    queried_at=queried_at,
                )
        except Exception as exc:
            with self.lock:
                quota_snapshot = self.quota.snapshot_after_failure(
                    error_code="rate_limits_read_failed",
                    reason=f"account/rateLimits/read failed ({type(exc).__name__})",
                    queried_at=queried_at,
                )
        finally:
            with self.lock:
                if quota_snapshot is not None:
                    turn["subscription_quota"] = quota_snapshot
                turn["finalizing"] = False
                self.finalizing_turns.discard(turn["id"])
                self.last_activity = time.monotonic()
                turn["event"].set()
                self.finish(turn)

    def wait_finalizing(self, timeout: float = 5.0) -> None:
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            with self.lock:
                self._finalizer_threads = [t for t in self._finalizer_threads if t.is_alive()]
                threads = list(self._finalizer_threads)
            if not threads:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            threads[0].join(timeout=min(remaining, 0.2))

    def event(self, method: str, params: dict[str, Any]):
        with self.lock:
            self.last_activity = time.monotonic()
            if method == "account/rateLimits/updated":
                self.quota.apply_sparse_update(params)
                return
            if method == "account/updated":
                self.quota.on_account_updated(params)
                return
            if method == "account/login/completed":
                self.quota.on_login_completed(params)
                return
            if method == "connection/closed":
                self.closed = True
                # An EOF is not a successful completion. Retain accepted/unknown
                # receipt evidence; never restart the task automatically.
                for turn in self.turns.values():
                    if not turn["ended"]:
                        turn["ended"] = True
                        turn.update(status="failed", error={"message": "Codex controller connection closed", "codexErrorInfo": "other"})
                        turn["subscription_quota"] = self.quota.snapshot_after_failure(
                            error_code="rate_limits_connection_closed",
                            reason="Codex controller connection closed",
                            queried_at=now_iso_utc(),
                        )
                        turn["event"].set()
                        self.finish(turn)
                self.active = ""
                return
            tid = str(params.get("turnId") or (params.get("turn") or {}).get("id") or "")
            if not tid or (params.get("threadId") and params["threadId"] != self.sid):
                return
            turn = self.turn(tid)
            turn["last_output"] = time.monotonic()
            if method == "turn/started":
                if not turn["ended"]:
                    self.active = tid
            if method in ("item/started", "item/completed"):
                item = params.get("item") or {}
                if params.get("threadId") == self.sid and item.get("type") == "userMessage" and item.get("clientId"):
                    mid = str(item["clientId"])
                    self.items[mid] = {"turn_id": tid, "native_item_id": str(item.get("id") or "")}
                    for sub in list(self.subscribers.values()):
                        if sub["client_user_message_id"] != mid or sub.get("turn_id") not in (None, tid):
                            continue
                        sub["delivery"]["native_item_id"] = item["id"]
                        if sub["status"] in ("sent", "unknown"):
                            # A persisted native user item is positive delivery
                            # evidence even when the RPC acknowledgement was lost.
                            self.manager.accept(self, sub, tid, {**sub["delivery"],
                                "confirmed_by": "native_user_message"})
                        else:
                            self.manager.ledger.put(sub["key"], sub)
            converted = legacy_event(method, params)
            if converted:
                codex_cli.codex_feed_agent_blocks(converted, turn["blocks"])
                for sub in list(self.subscribers.values()):
                    if sub.get("turn_id") == tid:
                        self.progress(sub, converted, turn)
            if method == "turn/completed":
                native = params.get("turn") or {}
                if (turn["ended"] or params.get("threadId") != self.sid
                        or native.get("id") != tid or native.get("status") not in NATIVE_TERMINAL_STATUSES):
                    return
                turn.update(status=native["status"], error=native.get("error"), native_terminal=True)
                self.persist_native_terminal(turn)
                turn["ended"] = True
                if self.active == tid:
                    self.active = ""
                if self.supports_rate_limits_read and not self.closed:
                    turn["finalizing"] = True
                    self.finalizing_turns.add(tid)
                    self._quota_read_seq += 1
                    seq = self._quota_read_seq
                    generation = self.quota.generation
                    self._finalizer_threads = [t for t in self._finalizer_threads if t.is_alive()]
                    worker = threading.Thread(
                        target=self._finalize_turn_with_quota,
                        args=(turn, generation, seq),
                        daemon=True,
                        name=f"codex-quota-{tid[:12]}",
                    )
                    self._finalizer_threads.append(worker)
                    worker.start()
                    return
                if not self.supports_rate_limits_read:
                    turn["subscription_quota"] = unsupported_subscription_quota(
                        "app_server_protocol",
                        "protocol_unsupported",
                        "Installed Codex app-server does not support account/rateLimits/read",
                    )
                else:
                    turn["subscription_quota"] = self.quota.snapshot_after_failure(
                        error_code="rate_limits_connection_closed",
                        reason="Codex controller connection closed",
                        queried_at=now_iso_utc(),
                    )
                turn["event"].set()
                self.finish(turn)

    def terminal_evidence(self, sub, turn):
        return {"version": 1, "client_user_message_id": sub["client_user_message_id"],
                "status": turn["status"],
                "result": self.result(sub, turn, native_snapshot=True)}

    def persist_native_terminal(self, turn):
        subscriptions = [sub for sub in self.subscribers.values()
                         if sub.get("turn_id") == turn["id"] and sub["status"] == "accepted"]
        records = {sub["key"]: {**sub, "native_terminal": self.terminal_evidence(sub, turn)}
                   for sub in subscriptions}
        if not records:
            return
        try:
            self.manager.ledger.put_many(records)
        except Exception:
            turn.pop("native_terminal", None)
            for sub in subscriptions:
                log_terminal("native_write_failed", sub)
            raise
        for sub in subscriptions:
            sub["native_terminal"] = records[sub["key"]]["native_terminal"]
            log_terminal("native_committed", sub)

    def progress(self, sub, converted, turn):
        callbacks = self.manager.callbacks.get(sub["task_id"], {})
        text = codex_cli.codex_stream_line_to_chunk(converted, {})
        try:
            if text and callbacks.get("stream"):
                callbacks["stream"](text)
            if callbacks.get("meta"):
                callbacks["meta"]({"agent_blocks": turn["blocks"]["blocks"], "model": self.model,
                                   "session_id": self.sid, "turn_id": turn["id"]})
        except Exception:
            pass  # UI disconnect is not cancellation or delivery failure

    def finish(self, turn):
        for sub in list(self.subscribers.values()):
            if sub.get("turn_id") != turn["id"] or sub["status"] != "accepted":
                continue
            self.complete_subscription(sub, turn)

    def complete_subscription(self, sub, turn):
        if sub.get("completion_persisted"):
            return
        result = sub.get("completed_result") or self.result(sub, turn)
        sub["completed_result"] = result
        if "native_terminal" in sub:
            sub["native_terminal"].pop("result", None)
        else:
            sub["outcome_unconfirmed"] = True
        self.manager.ledger.put(sub["key"], sub)
        if sub["background"]:
            sub["completion_persisted"] = self.manager.registry.complete_managed(sub["task_id"], {
                **result, "agent_ok": result["ok"], "result_text": result.get("stdout", "")[-4000:],
                "message_ids": list(turn["message_ids"]),
            }, result["exit_code"])
            self.manager.ledger.put(sub["key"], sub)
            if sub["completion_persisted"]:
                log_terminal("outbox_committed", sub)

    def result(self, sub, turn, *, native_snapshot=False):
        done = native_snapshot or turn["event"].is_set()
        status = turn["status"] if done else "running"
        result = {"ok": not done or status == "completed", "agent_type": "codex", "codex_control": True,
            "task_id": sub["task_id"], "session_id": self.sid, "turn_id": turn["id"],
            "turn_sequence": turn["sequence"], "message_id": sub["message_id"], "message_ids": list(turn["message_ids"]),
            "delivery": dict(sub["delivery"]), "execution_status": status,
            "background": sub["background"], "cwd": self.cwd, "model": self.model,
            "pid": self.rpc.pid, "executor_via_user_shell": True,
            "note": "消息已送达。" if not done else "本轮执行已结束。"}
        result.update(sub["title_fields"] if native_snapshot else read_explicit_title("codex", self.sid))
        if sub.get("title_fields", {}).get("title_update"):
            result["title_update"] = sub["title_fields"]["title_update"]
        if sub.get("warning"):
            result["warning"] = sub["warning"]
        if done:
            result.update(exit_code=0 if status == "completed" else 1,
                agent_blocks=turn["blocks"]["blocks"],
                stdout="\n".join(b.get("content", "") for b in turn["blocks"]["blocks"] if b["type"] == "text"))
            if isinstance(turn.get("subscription_quota"), dict):
                result["subscription_quota"] = copy.deepcopy(turn["subscription_quota"])
            if status == "interrupted" and turn.get("display_interrupt_pending"):
                result.update(terminal_error={"code": "user_interrupted", "message": "Codex turn was interrupted.",
                                              "source": "codex_app_server"}, error="Codex turn was interrupted.")
            elif turn.get("error"):
                result["terminal_error"] = {"code": str(turn["error"].get("codexErrorInfo") or "codex_turn_failed"),
                    "message": str(turn["error"].get("message") or "Codex turn failed"), "source": "codex_app_server"}
                result["error"] = result["terminal_error"]["message"]
        return result


class CodexSessions:
    def __init__(self, executable: str, registry, root: Path, *, factory=AppServer,
                 probe=probe_protocol, sandbox="danger-full-access", idle_seconds=300, recovery_user_id=None,
                 rate_limit_read_timeout: float = DEFAULT_RATE_LIMIT_READ_TIMEOUT, owner_guard=None):
        self.owner_guard = owner_guard or (lambda _owner: None)
        self.executable, self.registry = executable, registry
        self.factory, self.probe, self.sandbox = factory, probe, sandbox
        self.ledger = Ledger(root)
        self.root = root
        self.submission = threading.RLock()
        self.owners: dict[str, Owner] = {}
        self.callbacks: dict[str, dict[str, Any]] = {}
        self.stopped = threading.Event()
        self.idle_seconds = idle_seconds
        self.rate_limit_read_timeout = max(0.05, float(rate_limit_read_timeout))
        self.monitor = threading.Thread(target=self._monitor, daemon=True, name="codex-session-monitor")
        self.recoveries = {}
        for sub in self.ledger.all("message:"):
            if recovery_user_id is not None and sub.get("context", {}).get("user_id") != recovery_user_id:
                continue
            if not confirmed_terminal(sub):
                continue
            result = sub.get("completed_result")
            if not result:
                result = copy.deepcopy(native_terminal_result(sub))
                result["delivery"] = dict(sub["delivery"])
                result["subscription_quota"] = RateLimitTracker().snapshot_after_failure(
                    error_code="rate_limits_connection_closed",
                    reason="Codex controller restarted before quota was recorded",
                    queried_at=now_iso_utc(),
                )
                sub["completed_result"] = result
                sub["native_terminal"].pop("result", None)
                self.ledger.put(sub["key"], sub)
                log_terminal("native_recovered", sub)
            if not result or not sub.get("background") or sub.get("completion_persisted"):
                continue
            context = sub["context"]
            self.registry.register_managed(task_id=sub["task_id"], pid=0, cancel=lambda: None, emit_started=False,
                cwd=result["cwd"], conversation_id=context.get("conversation_id", ""),
                user_id=context.get("user_id", ""), device_id=context.get("device_id", ""),
                k_conv_blob=sub["payload"].get("_k_conv_blob") or "",
                k_agent_blob=sub["payload"].get("_k_agent_blob") or "",
                extra={**result, "subagent_kind": "codex", "subagent_track": sub["track"],
                       **({"subagent_wake_on_done": False} if sub["payload"].get("_subagent_wake_on_done") is False else {})})
            sub["completion_persisted"] = self.registry.complete_managed(sub["task_id"],
                {**result, "agent_ok": result["ok"], "result_text": result.get("stdout", "")[-4000:]}, result["exit_code"])
            self.ledger.put(sub["key"], sub)
            if not sub["completion_persisted"]:
                self.recoveries[sub["key"]] = sub
            else:
                log_terminal("outbox_recovered", sub)
        self.monitor.start()

    def accept(self, owner, sub, tid, evidence):
        """Called with owner.lock held, for either RPC or native item evidence."""
        turn = owner.turn(tid)
        first = sub["status"] != "accepted"
        sub.update(status="accepted", turn_id=tid,
            delivery={**sub["delivery"], **evidence, "status": "accepted"})
        if sub.get("completed_result"):
            sub["completed_result"]["delivery"] = dict(sub["delivery"])
        if not first:
            self.ledger.put(sub["key"], sub)
            return turn
        if not turn["ended"]:
            owner.active = tid
        if sub["message_id"] not in turn["message_ids"]:
            turn["message_ids"].append(sub["message_id"])
        if turn.get("native_terminal"):
            sub["native_terminal"] = owner.terminal_evidence(sub, turn)
        self.ledger.put(sub["key"], sub)
        if sub.get("native_terminal"):
            log_terminal("native_committed", sub)
        if sub["background"]:
            context, payload = sub["context"], sub["payload"]
            self.registry.register_managed(task_id=sub["task_id"], pid=owner.rpc.pid,
                display_launch_id=sub.get("display_launch_id", ""),
                conversation_id=str(context.get("conversation_id") or ""),
                user_id=str(context.get("user_id") or ""), device_id=str(context.get("device_id") or ""),
                cwd=owner.cwd, description="codex 子 agent：" + sub["prompt_preview"][:60],
                cancel=lambda: owner.rpc.call("turn/interrupt", {"threadId": owner.sid, "turnId": tid}),
                k_conv_blob=str(payload.get("_k_conv_blob") or ""),
                k_agent_blob=str(payload.get("_k_agent_blob") or ""),
                extra={"subagent_kind": "codex", "subagent_track": sub["track"],
                    **({"subagent_wake_on_done": False} if payload.get("_subagent_wake_on_done") is False else {}),
                    "requested_model": sub["requested_model"], "agent_cwd": owner.cwd,
                    "prompt_preview": sub["prompt_preview"], **owner.result(sub, turn)})
        if turn["event"].is_set():
            owner.complete_subscription(sub, turn)
        return turn

    def cancel(self, task_id):
        for owner in list(self.owners.values()):
            with owner.lock:
                sub = owner.subscribers.get(task_id)
                tid = sub.get("turn_id") if sub else None
                if not tid or owner.turn(tid)["ended"]:
                    continue
            owner.rpc.call("turn/interrupt", {"threadId": owner.sid, "turnId": tid})
            return True
        return False

    def _interrupt_display_turn(self, owner, sub, turn, authorized):
        # Exclude concurrent steering across the validation/write boundary.
        with self.submission:
            with owner.lock:
                if not authorized():
                    raise InterruptError("session_changed")
                if (self.owners.get(owner.sid) is not owner or owner.active != turn["id"] or turn["ended"]
                        or owner.subscribers.get(sub["task_id"]) is not sub):
                    raise InterruptError("session_not_running")
                if any(other is not sub and other["status"] in ("sent", "accepted", "unknown")
                       and not other.get("completed_result")
                       for other in owner.subscribers.values()):
                    raise InterruptError("multiple_tasks")
                turn["display_interrupt_pending"] = True
            try:
                owner.rpc.call("turn/interrupt", {"threadId": owner.sid, "turnId": turn["id"]}, timeout=5)
            except ProtocolError as exc:
                if exc.sent:
                    raise InterruptError("interrupt_uncertain") from None
                with owner.lock:
                    turn.pop("display_interrupt_pending", None)
                raise InterruptError("interrupt_failed") from None

    def run(self, payload: dict[str, Any], context: dict[str, Any], *, task_id: str,
            cwd: str, stream=None, meta=None) -> dict[str, Any]:
        error = validate_title_payload(payload)
        if error:
            return failure(ProtocolError("invalid_arguments", error))
        payload = dict(payload)
        if str(payload.get("model") or "").strip().lower() in ("auto", "default"):
            payload.pop("model", None)
        mid = str(payload.get("message_id") or task_id)
        if len(mid) > 256:
            return failure(ProtocolError("invalid_message_id", "message_id must not exceed 256 characters"), mid[:256])
        timeout_settings = {}
        # Match the exec runner: absent/empty total means unlimited; absent
        # idle uses the executor's one-day fallback (chat injects 3600).
        for name, default in (("timeout_seconds", 0), ("stream_idle_timeout_seconds", 86400)):
            value = payload.get(name)
            if value is None or (isinstance(value, str) and not value.strip()):
                value = default
            try:
                value = float(value)
                if not math.isfinite(value) or value < 0:
                    raise ValueError()
            except (ValueError, TypeError, OverflowError):
                return failure(ProtocolError("invalid_timeout", name + " must be a non-negative finite number"), mid)
            # Idle zero retains the existing executor fallback, independently
            # of total zero, which disables only the total deadline.
            timeout_settings[name] = min(value, 86400) if value else default
        launch = current_launch()
        sid = str(payload.get("resume_session_id") or "")
        # The caller identity is part of idempotency scope; one conversation
        # cannot acquire another conversation's response by guessing an ID.
        key = "message:" + fingerprint([context.get("user_id"), context.get("conversation_id"), sid, mid])
        fp = fingerprint({"prompt": payload.get("prompt"), "cwd": cwd, "model": payload.get("model") or "",
                          "track": payload.get("_subagent_track") or ("none" if payload.get("background") else "sync"),
                          "timeout_seconds": payload.get("timeout_seconds"),
                          "stream_idle_timeout_seconds": payload.get("stream_idle_timeout_seconds"),
                          **{k: payload[k] for k in ("title", "update_title") if k in payload}})
        attempted = False
        sub = None
        try:
            with self.submission:
                startup_checkpoint(launch)
                previous = self.ledger.get(key)
                if previous and previous["fingerprint"] != fp:
                    raise ProtocolError("message_id_conflict", "message_id was already used with different input or options")
                # Only versioned preparation receipts prove no turn RPC was attempted.
                # Legacy preparing records require explicit investigation, not migration.
                if (previous.get("phase") == "preparation" and
                        previous.get("status") in ("preparing", "not_delivered")):
                    previous = {}
                if previous:
                    owner = self.owners.get(previous.get("session_id", ""))
                    if previous.get("completed_result") and (owner is not None or confirmed_terminal(previous)):
                        return {**previous["completed_result"], "deduplicated": True}
                    if previous.get("status") == "rejected":
                        return {**previous["error_result"], "deduplicated": True}
                    if previous.get("status") != "accepted" or owner is None:
                        return {**failure(ProtocolError("codex_delivery_unknown",
                            "Prior submission has no confirmed completion; do not resend it", sent=True), mid),
                            "session_id": previous.get("session_id"), "turn_id": previous.get("turn_id"),
                            "delivery": previous.get("delivery", {"status": "unknown"}), "deduplicated": True}
                    sub = owner.subscribers[previous["task_id"]]
                    turn = owner.turn(sub["turn_id"])
                else:
                    if sid:
                        legacy = [r for r in self.registry.list_tasks(include_running_only=True)
                                  if r.get("session_id") == sid and not r.get("codex_control")]
                        if legacy or payload.get("_legacy_exec_busy"):
                            raise ProtocolError("legacy_exec_session_not_steerable",
                                "This session still has an exec writer; it cannot be attached for steering. Wait for that task to finish naturally.")
                    protocol = self.probe(self.executable)
                    owner = self.owners.get(sid)
                    if owner and owner.closed:
                        # EOF with unfinished/uncertain work must never restart it.
                        if any(t["status"] == "failed" for t in owner.turns.values()):
                            raise ProtocolError("codex_controller_offline", "Session controller exited; inspect its result before continuing")
                        raise ProtocolError("codex_controller_offline", "Session controller is closed")
                    if owner:
                        self.owner_guard(owner)
                    if not owner and sid:
                        from .bg_task_registry import _pid_alive
                        saved = self.ledger.get("session:" + sid)
                        writer_pid = int(saved.get("writer_pid") or 0)
                        if writer_pid and _pid_alive(writer_pid):
                            log_terminal("writer_refused", {"session_id": sid})
                            raise ProtocolError("codex_owner_unreachable", "Previous writer may still be alive; refusing a second writer")
                        unresolved = [s for s in self.ledger.all("message:") if s.get("session_id") == sid
                                      and s.get("status") in ("sent", "unknown", "accepted") and not confirmed_terminal(s)]
                        if unresolved:
                            for receipt in unresolved:
                                log_terminal("takeover_refused", receipt)
                            raise ProtocolError("codex_session_outcome_unknown", "Prior session work has no confirmed outcome; refusing automatic takeover")
                    # Preparation cannot submit input. Persist a versioned phase;
                    # the separate sent receipt below is the no-replay boundary.
                    self.ledger.put(key, {"fingerprint": fp, "status": "preparing", "phase": "preparation", "message_id": mid,
                        "session_id": sid, "delivery": {"status": "not_delivered", "phase": "preparation"}})
                    spawned = owner is None
                    startup_checkpoint(launch)
                    if spawned:
                        owner = Owner(
                            self,
                            cwd,
                            sid,
                            str(payload.get("model") or ""),
                            supports_rate_limits_read=bool(protocol.get("account_rate_limits_read")),
                        )
                        self.owners[owner.sid] = owner
                    cleanup = (lambda: discard_unused_owner(self, owner, owner.rpc)) if spawned else None
                    startup_checkpoint(launch, cleanup=cleanup)
                    with owner.lock:
                        active = owner.active
                        if active and owner.turn(active).get("display_interrupt_pending"):
                            raise ProtocolError("codex_interrupt_pending", "Wait for the current interrupt to settle before continuing.")
                        if active and (owner.cwd != cwd or (payload.get("model") and payload["model"] != owner.model)):
                            raise ProtocolError("codex_steer_overrides_unsupported", "Cannot change cwd/model while steering an active turn")
                    title_fields = read_explicit_title("codex", owner.sid)
                    requested_title = payload.get("update_title" if sid else "title")
                    if requested_title is not None:
                        try:
                            native_source = ""
                            if protocol.get("thread_name"):
                                owner.rpc.call("thread/name/set", {"threadId": owner.sid, "name": requested_title.strip()})
                                native_source = "codex.thread/name/set"
                            title_fields = save_explicit_title("codex", owner.sid, requested_title, native_source)
                            title_fields["title_update"] = {"status": "applied", "native_source": native_source}
                        except Exception as exc:
                            result = {**failure(ProtocolError("title_update_failed", str(exc)), mid),
                                      "session_id": owner.sid, "title_update": {"status": "failed", "native_status": "applied" if native_source else "unconfirmed"}}
                            # This is a definitive per-message failure. Do not silently
                            # retry a rename on duplicate IDs or create another thread.
                            self.ledger.put(key, {"fingerprint": fp, "status": "rejected", "error_result": result})
                            return result
                    startup_checkpoint(launch, seal=True, cleanup=cleanup)
                    sub = {"key": key, "fingerprint": fp, "message_id": mid, "task_id": task_id,
                        "display_launch_id": launch.id if launch is not None else "",
                        "session_id": owner.sid, "title_fields": title_fields, "status": "sent", "background": bool(payload.get("background")),
                        "context": context, "track": payload.get("_subagent_track") or ("none" if payload.get("background") else "sync"),
                        "prompt_preview": str(payload["prompt"])[:120], "requested_model": payload.get("model"),
                        "client_user_message_id": "flops-" + key.removeprefix("message:"),
                        "delivery": {"status": "unknown", "client_user_message_id": "flops-" + key.removeprefix("message:")}, "payload": {k: payload.get(k) for k in
                            ("_k_conv_blob", "_k_agent_blob")}}
                    sub["payload"].update(timeout_settings)
                    # Persist BEFORE RPC. If the process dies after write and
                    # before acknowledgement, replay must stay unknown.
                    self.ledger.put(key, sub)
                    with owner.lock:
                        owner.subscribers[task_id] = sub
                        self.callbacks[task_id] = {"stream": stream, "meta": meta}
                    method = "turn/steer" if active else "turn/start"
                    params: dict[str, Any] = {"threadId": owner.sid, "clientUserMessageId": sub["client_user_message_id"],
                        "input": [{"type": "text", "text": str(payload["prompt"])}]}
                    if active:
                        params["expectedTurnId"] = active
                    else:
                        params["cwd"] = cwd
                        if payload.get("model"):
                            params["model"] = payload["model"]
                    sub["delivery"]["method"] = method
                    reconciled = False
                    try:
                        try:
                            attempted = True
                            answer, rpc_id = owner.rpc.call(method, params)
                        except Rejected as exc:
                            # Only this exact native rejection proves non-delivery.
                            # A mismatch/review/transport error must not replay input.
                            if method != "turn/steer" or exc.error.get("code") != -32600 or str(exc) != "no active turn to steer":
                                raise
                            method = "turn/start"
                            params.pop("expectedTurnId")
                            params["cwd"] = cwd
                            if payload.get("model"):
                                params["model"] = payload["model"]
                            sub["delivery"].update(method=method, rejected_steer_rpc_id=exc.rpc_id)
                            answer, rpc_id = owner.rpc.call(method, params)
                        tid = answer.get("turnId") if method == "turn/steer" else (answer.get("turn") or {}).get("id")
                        if not tid:
                            raise ProtocolError("codex_delivery_unknown", "Codex response omitted the accepted turn ID", sent=True, rpc_id=rpc_id)
                    except ProtocolError as exc:
                        with owner.lock:
                            seen = owner.items.get(sub["client_user_message_id"]) if exc.sent else None
                            if sub["status"] == "accepted":
                                turn = owner.turn(sub["turn_id"])
                            elif seen:
                                turn = self.accept(owner, sub, seen["turn_id"], {**seen,
                                    "confirmed_by": "native_user_message"})
                            else:
                                sub["status"] = "unknown" if exc.sent else "rejected"
                                sub["error_result"] = {**failure(exc, mid), **title_fields}
                                sub["delivery"].update(sub["error_result"]["delivery"])
                                self.ledger.put(key, sub)
                                return {**sub["error_result"], "session_id": owner.sid,
                                    "turn_id": active or None, "delivery": sub["delivery"], **title_fields}
                            reconciled = True
                    if not reconciled:
                        with owner.lock:
                            if method == "turn/start":
                                owner.cwd = cwd
                                owner.model = payload.get("model") or owner.model
                            turn = self.accept(owner, sub, tid, {"method": method, "rpc_request_id": rpc_id,
                                "accepted_at": time.time(), "confirmed_by": "rpc_response",
                                "native_item_id": (owner.items.get(sub["client_user_message_id"]) or {}).get("native_item_id")})
                    try:
                        codex_cli.persist_codex_session(Path(cwd), cwd, owner.sid, str(payload["prompt"]))
                    except OSError:
                        # Delivery has already occurred. A local index failure
                        # must never be reported as not_delivered or resent.
                        sub["warning"] = "Native session accepted; local session index could not be written"
            if launch is not None and not turn["event"].is_set():
                launch.running(
                    owner.sid,
                    is_active=lambda: not turn["event"].is_set(),
                    stop=None if previous else lambda authorized: self._interrupt_display_turn(owner, sub, turn, authorized),
                )
            if not sub["background"]:
                # Do not hold submission lock while inference runs. A second
                # tool thread can immediately steer this synchronous invocation.
                turn["event"].wait()
            with owner.lock:
                return {**owner.result(sub, turn), **({"deduplicated": True} if previous else {})}
        except StartupInterrupted:
            raise
        except ProtocolError as exc:
            # sent describes the RPC, not necessarily user input: initialize and
            # thread/resume cannot submit the prompt. Preserve the transport cause.
            if not attempted:
                exc = ProtocolError(exc.code, str(exc), sent=False, rpc_id=exc.rpc_id)
            result = failure(exc, mid)
            # Preserve proof of preparation so a later caller can retry safely.
            if "key" in locals():
                saved = self.ledger.get(key)
                if saved.get("status") == "preparing" and saved.get("phase") == "preparation":
                    result["delivery"]["phase"] = "preparation"
                    self.ledger.put(key, {**saved, "status": "not_delivered",
                        "delivery": result["delivery"], "error_result": result})
            return result
        except Exception as exc:
            # Storage/UI bookkeeping after a native mutation cannot undo delivery.
            result = failure(ProtocolError("codex_controller_error", str(exc), sent=attempted), mid)
            if not attempted:
                saved = self.ledger.get(key)
                if saved.get("status") == "preparing" and saved.get("phase") == "preparation":
                    result["delivery"]["phase"] = "preparation"
                    self.ledger.put(key, {**saved, "status": "not_delivered",
                        "delivery": result["delivery"], "error_result": result})
            if sub:
                result.update(session_id=sub["session_id"], turn_id=sub.get("turn_id"),
                    delivery=dict(sub["delivery"]) if attempted else {"status": "not_delivered"})
            return result

    def _monitor(self):
        while not self.stopped.wait(1):
            with self.submission:
                for key, sub in list(self.recoveries.items()):
                    result = sub["completed_result"]
                    sub["completion_persisted"] = self.registry.complete_managed(sub["task_id"],
                        {**result, "agent_ok": result["ok"], "result_text": result.get("stdout", "")[-4000:]}, result["exit_code"])
                    if sub["completion_persisted"]:
                        self.ledger.put(key, sub)
                        self.recoveries.pop(key)
                        log_terminal("outbox_recovered", sub)
                for sid, owner in list(self.owners.items()):
                    with owner.lock:
                        for sub in list(owner.subscribers.values()):
                            if sub.get("background") and sub.get("completed_result") and not sub.get("completion_persisted"):
                                owner.complete_subscription(sub, owner.turn(sub["turn_id"]))
                    pending_completion = any(s.get("background") and s.get("completed_result") and
                                             not s.get("completion_persisted") for s in owner.subscribers.values())
                    uncertain = any(s["status"] in ("sent", "unknown") for s in owner.subscribers.values())
                    if (not owner.active and not owner.finalizing_turns and not owner.closed and not pending_completion and not uncertain
                            and time.monotonic() - owner.last_activity > self.idle_seconds):
                        owner.rpc.close_idle()
                        if owner.rpc.proc.poll() is not None:
                            saved = self.ledger.get("session:" + sid)
                            self.ledger.put("session:" + sid, {**saved, "writer_pid": 0})
                            self.owners.pop(sid, None)
                    if owner.active:
                        turn = owner.turn(owner.active)
                        subs = [s for s in owner.subscribers.values() if s.get("turn_id") == turn["id"]]
                        if not subs or turn.get("timeout_requested"):
                            continue
                        # Preserve existing caller-specified total/idle limits.
                        settings = subs[0]["payload"]
                        total = float(settings.get("timeout_seconds") or 0)
                        idle = float(settings.get("stream_idle_timeout_seconds") or 86400)
                        if (total > 0 and time.monotonic() - turn["started"] > total) or time.monotonic() - turn["last_output"] > idle:
                            turn["timeout_requested"] = True
                            try:
                                owner.rpc.call("turn/interrupt", {"threadId": sid, "turnId": turn["id"]})
                            except ProtocolError:
                                pass

    def close_idle(self):
        with self.submission:
            if any(o.active for o in self.owners.values()):
                raise RuntimeError("Cannot close a controller with active turns")
            owners = list(self.owners.values())
        for owner in owners:
            owner.wait_finalizing(timeout=self.rate_limit_read_timeout + 1.0)
        with self.submission:
            if any(o.active or o.finalizing_turns for o in self.owners.values()):
                raise RuntimeError("Cannot close a controller with active turns")
            for owner in self.owners.values():
                owner.rpc.close_idle()
            if any(o.rpc.proc.poll() is None for o in self.owners.values()):
                raise RuntimeError("Controller has not exited; retain ownership")
            for sid in self.owners:
                saved = self.ledger.get("session:" + sid)
                self.ledger.put("session:" + sid, {**saved, "writer_pid": 0})
            self.stopped.set()
            self.ledger.close()
