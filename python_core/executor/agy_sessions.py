"""Durable, single-writer Antigravity ACP session controller.

ACP can steer at a planner safe boundary with queuedMessages=send-immediately,
but it does not expose a message-specific application/completion receipt.  The
controller therefore records local acceptance separately and finalizes each
managed task as ``unknown`` when its RPC lifecycle closes.  It never retries
such a submission or starts a second writer for a legacy headless session.
"""
from __future__ import annotations

import hashlib, json, threading, time, uuid
from pathlib import Path
from typing import Any

from .agy_acp import Acp
from .codex_app_server import ProtocolError
from .codex_ledger import Ledger

def _fp(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()

def failure(exc: ProtocolError, message_id: str = "") -> dict[str, Any]:
    return {"ok": False, "success": False, "agent_type": "agy", "error_code": exc.code, "error": str(exc), "message_id": message_id,
            "delivery": {"status": "unknown" if exc.sent else "not_delivered", "rpc_request_id": exc.rpc_id}}

class _Owner:
    def __init__(self, manager: "AgySessions", cwd: str, sid: str, model: str):
        self.manager, self.cwd, self.sid, self.model = manager, cwd, sid, model
        self.lock, self.subs, self.closed, self.last_activity = threading.RLock(), {}, False, time.monotonic()
        self.messages: list[str] = []
        self.active_tools: set[str] = set()
        self.sequence = 0
        self.rpc = manager.factory(manager.executable, cwd, self.event, env=manager.env,
                                   on_request=self.request)
        params: dict[str, Any] = {"cwd": cwd, "mcpServers": []}
        if model: params["model"] = model
        if sid: params["sessionId"] = sid
        result, _ = self.rpc.call("session/resume" if sid else "session/new", params)
        self.sid = str(result.get("sessionId") or result.get("session", {}).get("id") or sid)
        if not self.sid: raise ProtocolError("agy_session_missing", "ACP did not return a session ID")
        models = result.get("models") or {}
        self.model = str(models.get("currentModelId") or result.get("model") or model)
        manager.ledger.put("session:" + self.sid, {"writer_pid": self.rpc.pid, "cwd": cwd, "agy_control": True})

    def event(self, method: str, params: dict[str, Any]) -> None:
        with self.lock:
            self.last_activity = time.monotonic()
            if method == "connection/closed": self.closed = True
            # ACP updates are useful progress only; they have no prompt correlation.
            if method == "session/update":
                update = params.get("update") or {}
                kind = str(update.get("sessionUpdate") or "")
                tool_id = str(update.get("toolCallId") or "")
                if tool_id and kind in ("tool_call", "tool_call_update"):
                    if str(update.get("status") or "") in ("completed", "failed", "cancelled"):
                        self.active_tools.discard(tool_id)
                    else:
                        self.active_tools.add(tool_id)
                content = update.get("content") or {}
                text = str(content.get("text") or "") if isinstance(content, dict) else ""
                if text: self.messages.append(text)
                for sub in self.subs.values():
                    callback = self.manager.callbacks.get(sub["task_id"], {}).get("stream")
                    if callback and text:
                        try: callback(text)
                        except Exception: pass

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if method != "session/request_permission":
            return {"outcome": {"outcome": "cancelled"}}
        return self.manager.wait_for_permission(self, params)

class AgySessions:
    def __init__(self, executable: str, registry, root: Path, *, env: dict[str, str], factory=Acp):
        self.executable, self.registry, self.env, self.factory = executable, registry, env, factory
        self.ledger, self.lock, self.owners, self.callbacks = Ledger(root), threading.RLock(), {}, {}
        self.permission_lock, self.permissions = threading.RLock(), {}

    @staticmethod
    def _permission_options(params: dict[str, Any]) -> tuple[str, str]:
        options = params.get("options") if isinstance(params.get("options"), list) else []
        allow = next((str(x.get("optionId") or "") for x in options if isinstance(x, dict) and str(x.get("kind") or "") == "allow_once"), "")
        deny = next((str(x.get("optionId") or "") for x in options if isinstance(x, dict) and str(x.get("kind") or "") in {"reject_once", "deny_once"}), "")
        return allow, deny

    def wait_for_permission(self, owner: _Owner, params: dict[str, Any]) -> dict[str, Any]:
        allow, deny = self._permission_options(params)
        if not allow or not deny:
            return {"outcome": {"outcome": "cancelled"}}
        with owner.lock:
            if owner.closed or not owner.subs:
                return {"outcome": {"outcome": "cancelled"}}
            sub = max(owner.subs.values(), key=lambda x: int(x.get("sequence") or 0))
        request_id = uuid.uuid4().hex
        event = threading.Event()
        tool = params.get("toolCall") if isinstance(params.get("toolCall"), dict) else {}
        title = str(tool.get("title") or tool.get("name") or "Antigravity 工具操作")[:300]
        record = {"event": event, "decision": "", "allow": allow, "deny": deny,
                  "session_id": owner.sid, "task_id": sub["task_id"],
                  "user_id": str(sub["context"].get("user_id") or ""),
                  "conversation_id": str(sub["context"].get("conversation_id") or ""),
                  "created_at": time.time()}
        with self.permission_lock: self.permissions[request_id] = record
        pending = {"kind": "agy_permission", "permission_id": request_id, "session_id": owner.sid,
                   "task_id": sub["task_id"], "action": title,
                   "scope": "仅本次此工具操作；不会保存权限", "options": ["allow_once", "deny_once"]}
        self.registry.update_task_fields(sub["task_id"], {"pending_question": pending}, reemit_started=True)
        # The ACP reader waits only for this one request.  A timeout, disconnect,
        # or missing UI is deny-by-default; decisions are never cached/replayed.
        event.wait(300)
        with self.permission_lock: current = self.permissions.pop(request_id, None)
        if current is None or current.get("decision") != "approve":
            return {"outcome": {"outcome": "selected", "optionId": deny}}
        return {"outcome": {"outcome": "selected", "optionId": allow}}

    def decide_permission(self, *, permission_id: str, decision: str, session_id: str,
                          user_id: str, conversation_id: str) -> dict[str, Any]:
        if decision not in {"approve", "reject"}: return {"ok": False, "error": "invalid_decision"}
        with self.permission_lock:
            record = self.permissions.get(permission_id)
            if not record: return {"ok": False, "error": "permission_not_pending"}
            if (record["session_id"] != session_id or record["user_id"] != user_id or
                    record["conversation_id"] != conversation_id):
                return {"ok": False, "error": "permission_scope_mismatch"}
            record["decision"] = decision
            record["event"].set()
        return {"ok": True, "status": "approved" if decision == "approve" else "rejected"}

    def _result(self, sub: dict[str, Any], owner: _Owner, *, terminal: bool = False, response: str = "") -> dict[str, Any]:
        delivery = dict(sub["delivery"])
        completed = terminal and bool(response)
        return {"ok": completed or not terminal, "success": completed or not terminal, "agent_ok": True if completed else (False if terminal else None),
                "agent_type": "agy", "agy_control": True, "task_id": sub["task_id"], "session_id": owner.sid,
                "message_id": sub["message_id"], "background": sub["background"], "cwd": owner.cwd,
                # currentModelId is authoritative session configuration, not a
                # proof that a routed upstream inference used that exact model.
                "model": owner.model or None, "configured_model": owner.model or None,
                "configured_model_source": "agy.acp.session_new.models.currentModelId" if owner.model else None,
                "actual_model": None, "actual_model_source": None, "actual_model_status": "pending", "pid": owner.rpc.pid,
                "delivery": delivery, "execution_status": "completed" if completed else ("unknown" if terminal else "running"),
                "stdout": response, "response": response,
                "note": "已写入 ACP；上游未提供逐消息生效回执。" if not terminal else ("已收到同一最新 prompt 的最终 agent message。" if completed else "ACP 回合已结束，但无法按消息证明最终执行结果。")}

    def _complete_unknown(self, owner: _Owner, sub: dict[str, Any]) -> None:
        with owner.lock:
            if sub.get("completed_result"): return
            # A normal single/latest prompt can be completed only when its own
            # RPC lifecycle has ended, there are no active tools, and a final
            # agent-message arrived after it was submitted.  Any interleaving
            # (including a safe-boundary steer) stays unknown instead of being
            # attributed to the wrong original turn.
            response = ""
            if (sub.get("sequence") == owner.sequence and not owner.active_tools):
                response = "".join(owner.messages[int(sub.get("message_start") or 0):]).strip()
            result = self._result(sub, owner, terminal=True, response=response)
            if not response:
                result["terminal_error"] = {"code":"agy_delivery_unknown", "source":"agy_acp",
                    "message":"ACP did not provide a message-specific execution receipt; the prompt is not retried."}
            # A latest, non-interleaved turn has enough evidence for a normal
            # completion.  Do not turn a real final response into an unknown
            # failed managed task merely because ACP lacks a *steer* receipt.
            sub["completed_result"] = result
            sub["status"] = "completed" if response else "unknown"
            self.ledger.put(sub["key"], sub)
            if sub["background"]:
                sub["completion_persisted"] = self.registry.complete_managed(
                    sub["task_id"],
                    {**result, "result_text": response[-4000:]},
                    0 if response else 1,
                )
                self.ledger.put(sub["key"], sub)

    def run(self, payload: dict[str, Any], context: dict[str, Any], *, task_id: str, cwd: str, stream=None, meta=None) -> dict[str, Any]:
        prompt, mid, sid = str(payload.get("prompt") or ""), str(payload.get("message_id") or task_id), str(payload.get("resume_session_id") or "")
        if not prompt.strip(): return failure(ProtocolError("invalid_prompt", "prompt is required"), mid)
        key = "message:" + _fp([context.get("user_id"), context.get("conversation_id"), sid, mid])
        fingerprint = _fp({"prompt":prompt,"cwd":cwd,"model":payload.get("model") or "","track":payload.get("_subagent_track")})
        try:
            with self.lock:
                previous = self.ledger.get(key)
                if previous:
                    if previous.get("fingerprint") != fingerprint: raise ProtocolError("message_id_conflict", "message_id was already used with different input")
                    if previous.get("completed_result"): return {**previous["completed_result"], "deduplicated":True}
                    if previous.get("status") == "accepted":
                        return {"ok": True, "success": True, "agent_type": "agy", "agy_control": True,
                                "task_id": previous.get("task_id"), "session_id": previous.get("session_id"),
                                "message_id": mid, "delivery": previous.get("delivery"), "background": previous.get("background"),
                                "execution_status": "running", "deduplicated": True,
                                "note": "先前消息已由本地 ACP controller 接受；不会重复写入。"}
                    return {**failure(ProtocolError("agy_delivery_unknown", "Prior ACP submission is unresolved; it will not be resent", sent=True), mid), "deduplicated":True,
                            "session_id":previous.get("session_id"), "delivery":previous.get("delivery", {"status":"unknown"})}
                if sid and payload.get("_legacy_exec_busy"): raise ProtocolError("legacy_exec_session_not_steerable", "A legacy headless writer is running; no second ACP writer was started")
                owner = self.owners.get(sid)
                if not owner and sid:
                    saved = self.ledger.get("session:" + sid)
                    if saved.get("writer_pid"): raise ProtocolError("agy_owner_unreachable", "Prior ACP writer may still own this session")
                if not owner:
                    owner = _Owner(self, cwd, sid, str(payload.get("model") or "")); self.owners[owner.sid] = owner
                track = payload.get("_subagent_track") or ("none" if payload.get("background") else "sync")
                owner.sequence += 1
                sub = {"key":key,"fingerprint":fingerprint,"task_id":task_id,"message_id":mid,"session_id":owner.sid,
                       "background":bool(payload.get("background")),"track":track,"status":"preparing","context":context,
                       "sequence":owner.sequence,"message_start":len(owner.messages),
                       "delivery":{"status":"not_delivered","phase":"preparation"}}
                self.ledger.put(key, sub); owner.subs[task_id] = sub; self.callbacks[task_id]={"stream":stream,"meta":meta}
                if sub["background"]:
                    self.registry.register_managed(task_id=task_id, pid=owner.rpc.pid, cancel=lambda: False, cwd=cwd,
                        conversation_id=str(context.get("conversation_id") or ""), user_id=str(context.get("user_id") or ""),
                        device_id=str(context.get("device_id") or ""), k_conv_blob=str(payload.get("_k_conv_blob") or ""),
                        k_agent_blob=str(payload.get("_k_agent_blob") or ""), description="Antigravity ACP", extra={"subagent_kind":"agy","subagent_track":track})
                rid, future = owner.rpc.send("session/prompt", {"sessionId":owner.sid,"prompt":[{"type":"text","text":prompt}]})
                sub.update(status="accepted", delivery={"status":"accepted","rpc_request_id":rid,"method":"session/prompt",
                    "transport":"written","upstream_confirmation":"unknown","safe_boundary_requested":True,"accepted_at":time.time()})
                self.ledger.put(key, sub)
                def settled() -> None:
                    try: future.result()
                    except Exception: pass
                    self._complete_unknown(owner, sub)
                threading.Thread(target=settled, daemon=True, name="agy-acp-receipt").start()
            result = self._result(sub, owner)
            if not sub["background"]:
                # Sync waits only for the ACP RPC lifecycle; it is not a steer receipt.
                future.result(timeout=float(payload.get("timeout_seconds") or 30))
                self._complete_unknown(owner, sub); result = sub["completed_result"]
            return result
        except ProtocolError as exc: return failure(exc, mid)
        except Exception as exc: return failure(ProtocolError("agy_controller_error", type(exc).__name__), mid)
