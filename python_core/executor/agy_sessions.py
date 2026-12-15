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

import errno, hashlib, json, os, subprocess, threading, time
from pathlib import Path
from typing import Any

from .running_agent_sessions import StartupInterrupted, close_unused_writer, current_launch, discard_unused_owner, startup_checkpoint
from . import agy_cli
from .agy_acp import Acp
from .codex_app_server import ProtocolError
from .codex_ledger import Ledger
from .session_metadata import read_explicit_title, save_explicit_title, validate_title_payload

_TITLE_SUMMARY_KEYS = ("title", "title_source", "title_status", "title_native_source", "title_update")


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


def _writer_identity(pid: int) -> dict[str, Any] | None:
    """Return a privacy-preserving process incarnation marker, if obtainable.

    PID existence alone is unsafe after a restart: it can have been reused by an
    unrelated process.  Keep only the launch text's digest, never its arguments.
    """
    if pid <= 0:
        return None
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
    def __init__(self, manager: "AgySessions", cwd: str, sid: str, model: str):
        self.manager, self.cwd, self.sid, self.model = manager, cwd, sid, model
        self.lock, self.subs, self.closed, self.last_activity = threading.RLock(), {}, False, time.monotonic()
        self.messages: list[str] = []
        self.active_tools: set[str] = set()
        self.active_subs: set[str] = set()
        self.rounds: list[dict[str, Any]] = []
        self.sequence = 0
        self.latest_task_id = ""
        self.title_fields: dict[str, Any] = {}
        self._last_meta_at = 0.0
        self._last_persist_at = 0.0
        self.rpc = manager.factory(manager.executable, cwd, self.event, env=manager.env_factory())
        params: dict[str, Any] = {"cwd": cwd, "mcpServers": []}
        if model: params["model"] = model
        if sid: params["sessionId"] = sid
        try:
            result, _ = self.rpc.call("session/resume" if sid else "session/new", params)
            self.sid = str(result.get("sessionId") or result.get("session", {}).get("id") or sid)
            if not self.sid: raise ProtocolError("agy_session_missing", "ACP did not return a session ID")
        except Exception:
            startup_checkpoint(current_launch(), cleanup=lambda: close_unused_writer(self.rpc))
            raise
        models = result.get("models") or {}
        self.model = str(models.get("currentModelId") or result.get("model") or model)
        prev_session = manager.ledger.get("session:" + self.sid)
        prev_seq = prev_session.get("last_sequence")
        if isinstance(prev_seq, int) and not isinstance(prev_seq, bool) and prev_seq > 0:
            self.sequence = prev_seq
        manager.ledger.put("session:" + self.sid, {
            **prev_session,
            "writer_pid": self.rpc.pid,
            "writer_identity": manager.writer_probe(self.rpc.pid),
            "cwd": cwd,
            "agy_control": True,
            "last_sequence": self.sequence,
        })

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
            self.last_activity = time.monotonic()
            if method == "connection/closed":
                self.closed = True
                for rnd in self.rounds:
                    if not rnd.get("completed"):
                        rnd["interrupted"] = True
                self.active_tools.clear()
                self._persist_view(force=True)
                return
            # ACP updates are useful progress only; they have no prompt correlation.
            if method == "session/update":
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
    def __init__(self, executable: str, registry, root: Path, *, env: dict[str, str] | None = None, env_factory=None, factory=Acp, settings_updater=None, writer_probe=_writer_identity, owner_guard=None):
        self.owner_guard = owner_guard or (lambda _owner: None)
        self.executable, self.registry, self.factory = executable, registry, factory
        self.env_factory = env_factory if env_factory is not None else lambda: dict(env or {})
        if settings_updater is None:
            from .agy_settings import ensure_new_session_send_immediately
            settings_updater = ensure_new_session_send_immediately
        self.settings_updater, self.writer_probe = settings_updater, writer_probe
        self.ledger, self.lock, self.owners, self.callbacks = Ledger(root), threading.RLock(), {}, {}
        self.recover_pending_receipts()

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
        try:
            self.registry.register_managed(
                task_id=str(sub.get("task_id") or ""), pid=0, cancel=lambda: False,
                cwd=str(sub.get("cwd") or context.get("cwd") or ""),
                conversation_id=str(context.get("conversation_id") or ""),
                user_id=str(context.get("user_id") or ""), device_id=str(context.get("device_id") or ""),
                description=_agy_task_description(title_fields), emit_started=False,
                extra=extra,
            )
            fields = {k: v for k, v in result.items() if k != "agent_blocks"}
            fields["result_text"] = str(result.get("response") or "")[-4000:]
            if not fields["result_text"] and result.get("execution_status") == "unknown":
                fields.setdefault("result_state", "receipt_unknown")
            return bool(self.registry.complete_managed(str(sub.get("task_id") or ""), fields, 1))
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
                        sub["completion_persisted"] = self._persist_recovered_completion(sub)
                        self.ledger.put(str(sub.get("key") or "message:" + _fp([sub.get("task_id")])), sub)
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
                self.ledger.put(str(sub.get("key") or "message:" + _fp([sub.get("task_id")])), sub)
                sub["completion_persisted"] = self._persist_recovered_completion(sub)
                self.ledger.put(str(sub.get("key") or "message:" + _fp([sub.get("task_id")])), sub)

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
            is_closed = owner.closed or bool(getattr(owner.rpc, "closed", False))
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
            self.ledger.put(sub["key"], sub)
            if sub["background"]:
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
                    if not superseded:
                        bg_fields["result_state"] = "receipt_unknown"
                sub["completion_persisted"] = self.registry.complete_managed(
                    sub["task_id"],
                    bg_fields,
                    0 if (response or superseded) else 1,
                )
                self.ledger.put(sub["key"], sub)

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
        try:
            with self.lock:
                startup_checkpoint(launch)
                previous = self.ledger.get(key)
                if previous:
                    if previous.get("fingerprint") != fingerprint: raise ProtocolError("message_id_conflict", "message_id was already used with different input")
                    if previous.get("completed_result"):
                        return _merge_title_fields({**previous["completed_result"], "deduplicated": True},
                                                   str(previous.get("session_id") or ""), previous.get("title_fields"))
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
                    return {**failure(ProtocolError("agy_delivery_unknown", "Prior ACP submission is unresolved; it will not be resent", sent=True), mid), "deduplicated":True,
                            "session_id":previous.get("session_id"), "delivery":previous.get("delivery", {"status":"unknown"})}
                if sid and payload.get("_legacy_exec_busy"): raise ProtocolError("legacy_exec_session_not_steerable", "A legacy headless writer is running; no second ACP writer was started")
                owner = self.owners.get(sid)
                if owner is not None and (owner.closed or bool(getattr(owner.rpc, "closed", False))):
                    self.owners.pop(sid, None)
                    owner = None
                if owner:
                    self.owner_guard(owner)
                if not owner and sid:
                    saved = self.ledger.get("session:" + sid)
                    if saved.get("writer_pid"):
                        writer_state = _probe_writer(int(saved.get("writer_pid") or 0), saved.get("writer_identity"), self.writer_probe)
                        if writer_state != "dead":
                            raise ProtocolError("agy_writer_unobservable", "Prior ACP writer may still own this session; no second writer was started")
                spawned = owner is None
                startup_checkpoint(launch)
                if spawned:
                    # Only start creates a new session and receives the
                    # persistent settings update. Continue preserves a user's
                    # later change, even if it needs a new ACP process.
                    if not sid:
                        try: self.settings_updater()
                        except Exception as exc:
                            raise ProtocolError("agy_settings_update_failed", str(exc)) from exc
                    owner = _Owner(self, cwd, sid, str(payload.get("model") or "")); self.owners[owner.sid] = owner
                    startup_checkpoint(launch, cleanup=lambda: discard_unused_owner(self, owner, owner.rpc))
                    if new_session:
                        try:
                            agy_cli.persist_agy_session(Path(cwd), str(payload.get("cwd") or "."), owner.sid, prompt, model=owner.model)
                        except OSError:
                            pass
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
                    owner.title_fields = {k: v for k, v in title_fields.items() if k != "title_update"}
                track = payload.get("_subagent_track") or ("none" if payload.get("background") else "sync")
                startup_checkpoint(launch, seal=True,
                                   cleanup=(lambda: discard_unused_owner(self, owner, owner.rpc)) if spawned else None)
                with owner.lock:
                    if owner.closed or bool(getattr(owner.rpc, "closed", False)):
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
                    bg_title_fields = {k: v for k, v in title_fields.items() if k in _TITLE_SUMMARY_KEYS}
                    task_desc = _agy_task_description(title_fields)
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
                    owner._persist_view(force=True)
                def settled() -> None:
                    rpc_reply: Any = None
                    rpc_exc: BaseException | None = None
                    try: rpc_reply = future.result()
                    except BaseException as exc: rpc_exc = exc
                    self._settle(owner, sub, rpc_reply=rpc_reply, rpc_exc=rpc_exc)
                threading.Thread(target=settled, daemon=True, name="agy-acp-receipt").start()
            result = self._result(sub, owner)
            if not sub["background"]:
                # Sync waits only for the ACP RPC lifecycle; it is not a steer receipt.
                try:
                    rpc_reply = future.result(timeout=float(payload.get("timeout_seconds") or 30))
                except ProtocolError as exc:
                    self._settle(owner, sub, rpc_exc=exc)
                    raise
                except TimeoutError as exc:
                    raise ProtocolError("agy_delivery_unknown", "ACP prompt timed out; delivery outcome is unknown", sent=True, rpc_id=rid) from exc
                self._settle(owner, sub, rpc_reply=rpc_reply); result = sub["completed_result"]
            return result
        except StartupInterrupted: raise
        except ProtocolError as exc: return failure(exc, mid)
        except Exception as exc: return failure(ProtocolError("agy_controller_error", type(exc).__name__), mid)
