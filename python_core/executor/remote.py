"""Remote Flops API when core acts as executor: WebSocket 长连接（取代 HTTP 注册/心跳/拉任务/提交结果）。"""

from __future__ import annotations

from ..shared.device_attribution import bind_origin_device_id
from .running_agent_sessions import dispatch_scope

import inspect
import json
import re
import socket
import struct
import sys
import threading
import time
import builtins
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional, Tuple

_EXECUTOR_POOL_MAX_WORKERS = 8
_CU_HEX32_LOWER_RE = re.compile(r"^[0-9a-f]{32}$")
_CU_META_CTRL_RE = re.compile(r"[\r\n\x00]")
_CU_META_MAX_LEN = 128
_CU_RUN_ID_MAX_LEN = 256


def _normalize_cu_run_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    val = raw.strip()
    if not val or len(val) > _CU_RUN_ID_MAX_LEN or _CU_META_CTRL_RE.search(val):
        return ""
    return val


def _normalize_cu_visual_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    if _CU_HEX32_LOWER_RE.fullmatch(raw) is None:
        return ""
    return raw


def _callback_accepts_kwarg(fn: Callable[..., Any], name: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == name and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False

try:
    import websocket
except ImportError:
    websocket = None  # type: ignore[assignment]

from ..shared.core_version import read_core_version_string
from .result_outbox import acknowledge_task_event, get_outbox, task_event_key


_DEFAULT_MAX_WS_FRAME_BYTES = 12 * 1024 * 1024
_PERMANENT_CLOSE_CODES = frozenset({1002, 1007, 1009})
_EPHEMERAL_TASK_PREFIXES = ("web_bg_tasks_", "web_bg_task_detail_")

_LIFECYCLE_SAFE_FIELDS = (
    "type",
    "task_id",
    "event",
    "event_id",
    "status",
    "tool_name",
    "conversation_id",
    "origin_device_id",
    "subagent_kind",
    "session_id",
    "started_at",
    "finished_at",
    "exit_code",
    "k_conv_wire",
    "k_agent_wire",
    "codex_control",
    "claude_control",
    "agy_control",
    "execution_status",
    "device_id",
)


def _is_ephemeral_task(task_id: str, delivery: str = "") -> bool:
    if delivery == "ephemeral":
        return True
    return bool(task_id) and task_id.startswith(_EPHEMERAL_TASK_PREFIXES)


def _parse_close_code(raw: Any) -> Optional[int]:
    if isinstance(raw, (bytes, bytearray)) and len(raw) >= 2:
        try:
            return int(struct.unpack("!H", bytes(raw[:2]))[0])
        except Exception:
            return None
    return None


def _serialize_ws_payload(payload: Dict[str, Any], max_bytes: int) -> Tuple[Optional[str], int, Optional[str]]:
    """Serialize payload to strict UTF-8 JSON and enforce frame byte budget."""
    try:
        text = json.dumps(payload, ensure_ascii=False, allow_nan=False)
        raw = text.encode("utf-8")
    except Exception as exc:
        return None, 0, f"payload_not_serializable:{type(exc).__name__}"
    size = len(raw)
    if size > max_bytes:
        return None, size, "payload_too_large"
    return text, size, None


def _compact_delivery_dict(value: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(value, dict):
        return None
    out: Dict[str, Any] = {}
    for k, v in value.items():
        if isinstance(v, (str, int, float, bool)) or v is None:
            out[str(k)] = v[:256] if isinstance(v, str) and len(v) > 256 else v
    return out or None


def _build_quarantine_replacement(
    outbox_key: str,
    original_payload: Dict[str, Any],
    *,
    payload_bytes: int,
    max_frame_bytes: int,
    reason: str,
    backup_path: Optional[str],
) -> Dict[str, Any]:
    error_code = (
        "executor_payload_too_large"
        if ("too_large" in reason or "1009" in reason)
        else "executor_payload_undeliverable"
    )
    ptype = str(original_payload.get("type") or "")
    if ptype in ("task_started", "task_finished"):
        compact: Dict[str, Any] = {}
        for k in _LIFECYCLE_SAFE_FIELDS:
            if k in original_payload:
                compact[k] = original_payload[k]
        compact.setdefault("type", ptype)
        if not compact.get("task_id") and "|" in outbox_key:
            compact["task_id"] = outbox_key.split("|", 1)[0]
        delivery = _compact_delivery_dict(original_payload.get("delivery"))
        if delivery is not None:
            compact["delivery"] = delivery
        compact["payload_quarantined"] = True
        compact["quarantine_reason"] = reason
        compact["payload_bytes"] = int(payload_bytes)
        compact["max_frame_bytes"] = int(max_frame_bytes)
        compact["error_code"] = error_code
        if backup_path:
            compact["quarantined_path"] = backup_path
        return compact

    tid = str(original_payload.get("task_id") or outbox_key)
    if error_code == "executor_payload_too_large":
        err_msg = (
            f"Executor tool result ({payload_bytes} bytes) exceeded the WebSocket transport limit "
            f"({max_frame_bytes} bytes) and was preserved losslessly on the executor."
        )
    else:
        err_msg = (
            f"Executor tool result could not be delivered over WebSocket ({reason}) "
            f"and was preserved losslessly on the executor."
        )
    if backup_path:
        err_msg += f" Local backup: {backup_path}"
    return {
        "type": "result",
        "task_id": tid,
        "result": {
            "ok": False,
            "success": False,
            "error": err_msg,
            "error_code": error_code,
            "payload_bytes": int(payload_bytes),
            "max_frame_bytes": int(max_frame_bytes),
            "quarantined_path": backup_path,
            "quarantine_reason": reason,
        },
    }


def _quarantine_outbox_item(
    ob: Any,
    outbox_key: str,
    payload: Dict[str, Any],
    *,
    reason: str,
    max_bytes: int,
    payload_bytes_hint: int = 0,
) -> Dict[str, Any]:
    def _builder(backup_path: Optional[str], measured_bytes: int) -> Dict[str, Any]:
        return _build_quarantine_replacement(
            outbox_key,
            payload,
            payload_bytes=measured_bytes or payload_bytes_hint,
            max_frame_bytes=max_bytes,
            reason=reason,
            backup_path=backup_path,
        )

    if hasattr(ob, "quarantine"):
        info = ob.quarantine(
            outbox_key,
            payload=payload,
            reason=reason,
            replacement_builder=_builder,
        )
        repl = info.get("replacement_payload")
        if isinstance(repl, dict):
            return repl
    return _builder(None, payload_bytes_hint)


def print(*args, **kwargs):
    """A detached core must survive the launcher's closed stderr pipe."""
    try:
        builtins.print(*args, **kwargs)
    except (OSError, ValueError):
        pass


def _ws_url_from_base(base_url: str) -> str:
    base = base_url.rstrip("/").replace("https://", "wss://").replace("http://", "ws://")
    return base + "/api/ws/executor"


class _WsConnState:
    """Per-connection bindings and close/broken state for one run_ws_loop iteration.

    Captured explicitly by worker closures so stale threads from shutdown(wait=False)
    pools can never read rebound loop variables (ws, send_lock, account_id, base_url,
    broken) belonging to a subsequent connection.
    """

    __slots__ = (
        "ws",
        "send_lock",
        "account_id",
        "base_url",
        "closed",
        "broken",
        "broken_error",
        "transport_send_failed",
        "unacked_sent",
        "unacked_lock",
        "git_latest",
        "git_latest_lock",
    )

    def __init__(self, ws: Any, account_id: str, base_url: str) -> None:
        self.ws = ws
        self.send_lock = threading.Lock()
        self.account_id = account_id
        self.base_url = base_url.rstrip("/")
        self.closed = threading.Event()
        self.broken = threading.Event()
        self.broken_error: List[str] = []
        self.transport_send_failed = False
        self.unacked_sent: List[Tuple[str, Dict[str, Any]]] = []
        self.unacked_lock = threading.Lock()
        self.git_latest: Dict[str, str] = {}
        self.git_latest_lock = threading.Lock()

    def is_closed(self) -> bool:
        return self.closed.is_set() or self.broken.is_set()

    def send_text(self, text: str) -> bool:
        with self.send_lock:
            if self.closed.is_set() or self.broken.is_set():
                return False
            self.ws.send(text)
            return True

    def mark_broken(self, err: Exception) -> None:
        if self.closed.is_set():
            return
        self.transport_send_failed = True
        if not self.broken_error:
            self.broken_error.append(f"websocket send failed: {err}")
        self.broken.set()
        try:
            if hasattr(self.ws, "abort"):
                self.ws.abort()
            else:
                self.ws.close()
        except Exception:
            pass


class ExecutorRemote:
    """WebSocket 客户端：连接 server，首条 auth，之后接收 run_tool、回复 stream_chunk + result。"""

    HEARTBEAT_INTERVAL = 20.0
    HEARTBEAT_TIMEOUT = 10.0
    RETRY_MAX = 30.0
    MAX_WS_FRAME_BYTES = _DEFAULT_MAX_WS_FRAME_BYTES

    def run_ws_loop(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        device_name: str,
        workspace_root: str,
        capabilities: List[str],
        # 第 5 参 send_meta(set_dict) 可选：推送结构化字段（如 executor_elapsed_seconds），由服务端经 tool_result_chunk set 合并
        on_run_tool: Callable[..., Dict[str, Any]],  # (send_chunk, task_id, tool_name, arguments, send_meta, conversation_id?)
        on_cancel_tool: Optional[Callable[[str], None]] = None,
        on_set_device_name: Optional[Callable[[str], str]] = None,
        stop_event: Optional[threading.Event] = None,
        on_connected: Optional[Callable[[], None]] = None,
        on_disconnected: Optional[Callable[[str], None]] = None,
        get_capabilities: Optional[Callable[[], List[str]]] = None,
        get_workspace_skills: Optional[Callable[[], List[Dict[str, Any]]]] = None,
        set_async_event_sender: Optional[Callable[[Optional[Callable[[Dict[str, Any]], None]]], None]] = None,
        resolve_file_path: Optional[Callable[[str], Any]] = None,
        on_terminal_message: Optional[Callable[[Dict[str, Any]], None]] = None,
        set_terminal_event_sender: Optional[Callable[[Optional[Callable[[Dict[str, Any]], None]]], None]] = None,
        on_portfwd_control: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
        get_connection_config: Optional[Callable[[], Dict[str, Any]]] = None,
        on_state: Optional[Callable[[Dict[str, Any]], None]] = None,
        on_browser_visual_clear: Optional[Callable[[str, str, str], Any]] = None,
        on_computer_use_visual_clear: Optional[Callable[..., Any]] = None,
        set_workspace_skills_sync_trigger: Optional[Callable[[Optional[Callable[[], None]]], None]] = None,
    ) -> None:
        """
        在调用线程中运行 WebSocket 循环：连接、auth、收 run_tool 时调用 on_run_tool(..., send_meta, conversation_id)，
        send_chunk(chunk) 用于流式输出；send_meta(set_dict) 可选，用于推送结构化字段（如累计耗时）；返回 result 后发送 result/failed。
        收 cancel_tool 时调用 on_cancel_tool(task_id)，用于终止该任务子进程（与对话「停止」联动）。
        stop_event 置位时退出。on_connected/on_disconnected 用于更新状态。
        get_capabilities 若提供，则空闲超时或每次 run_tool 完成后会发送 update_capabilities，便于服务端同步能力变化。
        get_workspace_skills 若提供，则 auth 与上述时机会发送 workspace_skills，写入 Redis 中长期状态。
        """
        if websocket is None:
            raise RuntimeError("websocket-client is required for executor. Install with: pip install websocket-client")
        on_run_tool_accepts_run_id = _callback_accepts_kwarg(on_run_tool, "run_id")
        on_run_tool_accepts_cu_visual_id = _callback_accepts_kwarg(on_run_tool, "computer_use_visual_id")
        on_run_tool_accepts_auth_uid = _callback_accepts_kwarg(on_run_tool, "authenticated_user_id")
        retry_delay = 1.0
        attempt = 0
        def retry(error):
            nonlocal retry_delay
            if on_disconnected:
                on_disconnected(str(error))
            if on_state:
                on_state({"connection_state": "reconnecting", "retry_attempt": attempt,
                          "retry_in_seconds": retry_delay, "last_error": str(error)})
            print(f"[executor] reconnect in {retry_delay:g}s (attempt={attempt})", file=sys.stderr)
            (stop_event or threading.Event()).wait(retry_delay)
            retry_delay = min(retry_delay * 2, self.RETRY_MAX)
        while stop_event is None or not stop_event.is_set():
            attempt += 1
            disconnect_reason = "disconnected"
            conn: Optional[_WsConnState] = None
            file_streams = None
            pool = None
            git_pool = None
            cu_visual_pool = None
            try:
                if on_state:
                    on_state({"connection_state": "connecting", "retry_attempt": attempt, "retry_in_seconds": 0})
                if get_connection_config:
                    current = get_connection_config()
                    base_url = current["base_url"]
                    access_token = current["access_token"]
                    if current.get("user_id") is not None:
                        user_id = str(current.get("user_id") or "").strip()
                    device_id = current.get("device_id", device_id)
                    device_name = current.get("device_name", device_name)
                    workspace_root = current.get("workspace_root", workspace_root)
                conn_account_id = str(user_id or "").strip()
                if get_capabilities:
                    capabilities = get_capabilities()
                core_ver = read_core_version_string().strip()
                ws_url = _ws_url_from_base(base_url)
                from ..shared.network_policy import connect_websocket
                ws = connect_websocket(
                    ws_url,
                    timeout=15,
                    enable_multithread=True,
                )
                conn = _WsConnState(ws=ws, account_id=conn_account_id, base_url=base_url)
            except Exception as e:
                print(f"[executor] WebSocket connect failed: {e}", file=sys.stderr)
                retry(e)
                continue
            auth = {
                "type": "auth",
                "access_token": access_token,
                "device_id": device_id,
                "device_name": device_name,
                "workspace_root": workspace_root,
                "capabilities": capabilities,
            }
            if core_ver:
                auth["core_version"] = core_ver
            if get_workspace_skills:
                try:
                    wsk = get_workspace_skills()
                    if isinstance(wsk, list):
                        auth["workspace_skills"] = wsk
                except Exception:
                    pass
            try:
                ws.settimeout(10)
                ws.send(json.dumps(auth))
                raw = ws.recv()
                msg = json.loads(raw) if isinstance(raw, str) else {}
                if msg.get("type") == "auth_fail":
                    err = msg.get("error") or "auth failed"
                    print(f"[executor] Auth failed: {err}", file=sys.stderr)
                    raise ConnectionError(err)
                if msg.get("type") != "auth_ok":
                    print("[executor] Auth response unexpected, closing.", file=sys.stderr)
                    raise ConnectionError("unexpected auth response")
                print(f"[executor] Connected (device_id={device_id}), server will show device online.", file=sys.stderr)
                if on_connected:
                    on_connected()
                if on_state:
                    on_state({"connection_state": "connected", "retry_attempt": 0, "retry_in_seconds": 0, "last_error": None})
                last_ping = time.monotonic()
                last_sync = last_ping
                pong_deadline = None
                ping_payload = b"flops-core-heartbeat"
                max_frame_bytes = max(1024, int(self.MAX_WS_FRAME_BYTES))

                def _record_unacked(ob_key: str, sent_payload: Dict[str, Any], _conn: _WsConnState = conn) -> None:
                    with _conn.unacked_lock:
                        for idx, (k, _) in enumerate(_conn.unacked_sent):
                            if k == ob_key:
                                _conn.unacked_sent[idx] = (ob_key, sent_payload)
                                return
                        _conn.unacked_sent.append((ob_key, sent_payload))

                def _clear_unacked(ob_key: str, _conn: _WsConnState = conn) -> None:
                    with _conn.unacked_lock:
                        _conn.unacked_sent[:] = [(k, p) for k, p in _conn.unacked_sent if k != ob_key]

                def _mark_transport_broken(err: Exception, _conn: _WsConnState = conn) -> None:
                    _conn.mark_broken(err)

                # 后台任务异步事件通道：bg_task_registry 等地方通过它向 server 推 task_finished。
                # 严格做帧长预检，超限事件按无损隔离策略替换为轻量通知，避免单帧炸断整条 WS。
                def _send_async_event(payload: Dict[str, Any], _conn: _WsConnState = conn) -> None:
                    if not isinstance(payload, dict) or _conn.is_closed():
                        return
                    wire_text, payload_bytes, ser_err = _serialize_ws_payload(payload, max_frame_bytes)
                    outbound = payload
                    ob_key: Optional[str] = None
                    ptype = str(payload.get("type") or "")
                    if ptype in ("task_started", "task_finished") and payload.get("task_id"):
                        ev = "started" if ptype == "task_started" else "finished"
                        ob_key = task_event_key(str(payload["task_id"]), ev, str(payload.get("event_id") or ""))
                    if wire_text is None:
                        if ob_key is not None:
                            try:
                                outbound = _quarantine_outbox_item(
                                    get_outbox(),
                                    ob_key,
                                    payload,
                                    reason=ser_err or "payload_too_large",
                                    max_bytes=max_frame_bytes,
                                    payload_bytes_hint=payload_bytes,
                                )
                                wire_text, _, _ = _serialize_ws_payload(outbound, max_frame_bytes)
                            except Exception as q_err:
                                print(f"[executor] async event quarantine failed ({ptype}): {q_err}", file=sys.stderr)
                                return
                        else:
                            print(
                                f"[executor] async event dropped before send (type={ptype}, reason={ser_err}, bytes={payload_bytes})",
                                file=sys.stderr,
                            )
                            return
                    if wire_text is None:
                        return
                    try:
                        if _conn.send_text(wire_text) and ob_key is not None:
                            _record_unacked(ob_key, outbound, _conn)
                    except Exception as e:
                        print(
                            f"[executor] async event send failed (type={payload.get('type')}): {e}",
                            file=sys.stderr,
                        )
                        _mark_transport_broken(e, _conn)

                if set_async_event_sender:
                    try:
                        set_async_event_sender(_send_async_event)
                    except Exception as e:
                        print(f"[executor] set_async_event_sender failed: {e}", file=sys.stderr)

                # 交互式终端（term_*）与 bg 任务共用同一条 ws + 同一把发送锁；断线时解绑，
                # PTY 会话本身保留在 TerminalManager 里，重连后客户端 term_open 即 reattach。
                if set_terminal_event_sender:
                    try:
                        set_terminal_event_sender(_send_async_event)
                    except Exception as e:
                        print(f"[executor] set_terminal_event_sender failed: {e}", file=sys.stderr)

                # Phase 5.B：auth_ok 后第一件事——把 outbox 里所有未 ACK 的 result/failed 按 created_at 顺序重发。
                # 覆盖"server reload 期间工具跑完了，但 result 当时发不出去"的场景。
                # 单条超限/不可序列化载荷无损隔离并发送显式小回执，绝不阻塞后续队列；
                # 传输层 send 失败立即中断本连接并走 finally 清理（绝不复用半写状态的 SSLSocket 进入 recv_data）。
                ob = get_outbox()
                pending_to_replay: List[Tuple[str, Dict[str, Any]]] = []
                try:
                    pending_to_replay = ob.iter_pending()
                except Exception as ob_err:
                    print(f"[executor] outbox iter_pending error: {ob_err}", file=sys.stderr)
                if pending_to_replay:
                    print(
                        f"[executor] Replaying {len(pending_to_replay)} pending result(s) from outbox after reconnect",
                        file=sys.stderr,
                    )
                    for tid, payload in pending_to_replay:
                        wire_text, payload_bytes, ser_err = _serialize_ws_payload(payload, max_frame_bytes)
                        outbound = payload
                        if wire_text is None:
                            print(
                                f"[executor] outbox entry quarantined before replay task={tid} "
                                f"reason={ser_err} bytes={payload_bytes} limit={max_frame_bytes}",
                                file=sys.stderr,
                            )
                            outbound = _quarantine_outbox_item(
                                ob,
                                tid,
                                payload,
                                reason=ser_err or "payload_too_large",
                                max_bytes=max_frame_bytes,
                                payload_bytes_hint=payload_bytes,
                            )
                            wire_text, _, _ = _serialize_ws_payload(outbound, max_frame_bytes)
                            if wire_text is None:
                                continue
                        try:
                            with conn.send_lock:
                                conn.ws.send(wire_text)
                            _record_unacked(tid, outbound, conn)
                            # mark_sent 只自增 attempts、不改 status——条目一律留到收到 ack 才删。
                            # 生命周期事件（{task_id}|started/finished）与 result 走同一套：未 ack 就
                            # 每次重连重放，收到 task_event_ack / tool_result_ack 才删。
                            ob.mark_sent(tid)
                        except Exception as send_err:
                            conn.transport_send_failed = True
                            if hasattr(ob, "mark_send_failed"):
                                try:
                                    ob.mark_send_failed(tid, str(send_err))
                                except Exception:
                                    pass
                            print(
                                f"[executor] outbox replay send failed task={tid}: {send_err}",
                                file=sys.stderr,
                            )
                            raise ConnectionError(f"outbox replay send failed task={tid}: {send_err}") from send_err
                # 顺便清掉超过 24h 的死信（防止本地 SQLite 无限增长；outbox_quarantine 永不被 prune）。
                try:
                    pruned = ob.prune_old()
                    if pruned > 0:
                        print(f"[executor] outbox pruned {pruned} stale entry(ies)", file=sys.stderr)
                except Exception:
                    pass

                def _send_update_capabilities(_conn: _WsConnState = conn) -> None:
                    if get_capabilities and not _conn.is_closed():
                        try:
                            caps = get_capabilities()
                            if isinstance(caps, list):
                                _conn.send_text(json.dumps({"type": "update_capabilities", "capabilities": caps}))
                        except Exception:
                            pass

                def _send_update_workspace_skills(_conn: _WsConnState = conn) -> None:
                    if get_workspace_skills and not _conn.is_closed():
                        try:
                            wsk = get_workspace_skills()
                            if isinstance(wsk, list):
                                _conn.send_text(
                                    json.dumps(
                                        {"type": "update_workspace_skills", "workspace_skills": wsk},
                                        ensure_ascii=False,
                                    )
                                )
                        except Exception:
                            pass

                def _send_executor_sync_payloads(_conn: _WsConnState = conn) -> None:
                    if _conn.is_closed():
                        return
                    _send_update_capabilities(_conn)
                    _send_update_workspace_skills(_conn)

                if set_workspace_skills_sync_trigger:
                    try:
                        set_workspace_skills_sync_trigger(_send_update_workspace_skills)
                    except Exception:
                        pass

                def _run_one_tool(
                    tid: str,
                    tname: str,
                    args: Dict[str, Any],
                    conversation_id: str = "",
                    origin_device_id: str = "",
                    owner_dispatched: bool = False,
                    delivery: str = "",
                    cu_run_id: str = "",
                    cu_visual_id: str = "",
                    _conn: _WsConnState = conn,
                ) -> None:
                    # 断连已触发桌面全局 cancel：排队中的旧 local_computer_* 任务绝不可再迟到执行。
                    if tname.startswith("local_computer_") and _conn.is_closed():
                        return

                    def _send_chunk(chunk: str) -> None:
                        if _conn.is_closed():
                            return
                        try:
                            _conn.send_text(json.dumps({"type": "stream_chunk", "task_id": tid, "chunk": chunk or ""}))
                        except Exception:
                            pass

                    def _send_meta(set_payload: Dict[str, Any]) -> None:
                        if not set_payload or _conn.is_closed():
                            return
                        try:
                            _conn.send_text(
                                json.dumps(
                                    {"type": "stream_meta", "task_id": tid, "set": set_payload},
                                    ensure_ascii=False,
                                )
                            )
                        except Exception:
                            pass

                    # 区分临时只读查询（ephemeral：不落盘、不参与 24h 重放）与持久工具调用（durable：先进 outbox
                    # 再发送，超限时无损隔离并回传显式结构化错误，绝不盲目截断/丢弃结果或打崩整条连接）。
                    ephemeral = _is_ephemeral_task(tid, delivery)
                    try:
                        query_key = str(args.get("supersede_key") or "") if tname == "local_git_query" else ""
                        with _conn.git_latest_lock:
                            stale = bool(query_key and _conn.git_latest.get(query_key) != tid)
                        if stale:
                            args = {**args, "_git_superseded": True}
                        if not owner_dispatched:
                            args = {**args, "_shared_dispatch": True}
                        with bind_origin_device_id(origin_device_id):
                            scope = dispatch_scope.set((_conn.base_url, _conn.account_id) if owner_dispatched else None)
                            try:
                                if tname.startswith("local_computer_"):
                                    cu_kwargs: Dict[str, Any] = {}
                                    if cu_run_id and on_run_tool_accepts_run_id:
                                        cu_kwargs["run_id"] = cu_run_id
                                    if cu_visual_id and on_run_tool_accepts_cu_visual_id:
                                        cu_kwargs["computer_use_visual_id"] = cu_visual_id
                                    if _conn.account_id and on_run_tool_accepts_auth_uid:
                                        cu_kwargs["authenticated_user_id"] = _conn.account_id
                                    result = on_run_tool(_send_chunk, tid, tname, args, _send_meta, conversation_id, **cu_kwargs)
                                else:
                                    result = on_run_tool(_send_chunk, tid, tname, args, _send_meta, conversation_id)
                            finally:
                                dispatch_scope.reset(scope)
                        with _conn.git_latest_lock:
                            if query_key and _conn.git_latest.get(query_key) == tid:
                                _conn.git_latest.pop(query_key, None)
                        payload = {"type": "result", "task_id": tid, "result": result}
                    except Exception as e:
                        payload = {"type": "failed", "task_id": tid, "error": str(e)}

                    wire_text, payload_bytes, ser_err = _serialize_ws_payload(payload, max_frame_bytes)
                    if ephemeral:
                        outbound = payload
                        if wire_text is None:
                            error_code = (
                                "executor_payload_too_large"
                                if ser_err == "payload_too_large"
                                else "executor_payload_undeliverable"
                            )
                            outbound = {
                                "type": "result",
                                "task_id": tid,
                                "result": {
                                    "ok": False,
                                    "success": False,
                                    "error": (
                                        f"Ephemeral query result ({payload_bytes} bytes) exceeded the WebSocket "
                                        f"transport limit ({max_frame_bytes} bytes)."
                                        if error_code == "executor_payload_too_large"
                                        else f"Ephemeral query result could not be serialized ({ser_err})."
                                    ),
                                    "error_code": error_code,
                                    "payload_bytes": int(payload_bytes),
                                    "max_frame_bytes": int(max_frame_bytes),
                                },
                            }
                            wire_text, _, _ = _serialize_ws_payload(outbound, max_frame_bytes)
                        if wire_text is not None and not _conn.is_closed():
                            try:
                                _conn.send_text(wire_text)
                            except Exception as send_err:
                                _mark_transport_broken(send_err, _conn)
                        if not _conn.is_closed():
                            _send_executor_sync_payloads(_conn)
                        return

                    outbox = get_outbox()
                    outbound = payload
                    if wire_text is None:
                        print(
                            f"[executor] durable tool result quarantined task={tid} "
                            f"reason={ser_err} bytes={payload_bytes} limit={max_frame_bytes}",
                            file=sys.stderr,
                        )
                        try:
                            outbound = _quarantine_outbox_item(
                                outbox,
                                tid,
                                payload,
                                reason=ser_err or "payload_too_large",
                                max_bytes=max_frame_bytes,
                                payload_bytes_hint=payload_bytes,
                            )
                        except Exception as q_err:
                            print(f"[executor] quarantine failed for task {tid}: {q_err}", file=sys.stderr)
                            outbound = _build_quarantine_replacement(
                                tid,
                                payload,
                                payload_bytes=payload_bytes,
                                max_frame_bytes=max_frame_bytes,
                                reason=ser_err or "payload_too_large",
                                backup_path=None,
                            )
                        wire_text, _, _ = _serialize_ws_payload(outbound, max_frame_bytes)
                    else:
                        try:
                            outbox.put(tid, payload)
                        except Exception as ob_err:
                            print(f"[executor] outbox.put failed for task {tid}: {ob_err}", file=sys.stderr)

                    if wire_text is not None and not _conn.is_closed():
                        try:
                            if _conn.send_text(wire_text):
                                _record_unacked(tid, outbound, _conn)
                                try:
                                    outbox.mark_sent(tid)
                                except Exception:
                                    pass
                        except Exception as send_err:
                            # ws 断了——结果在 outbox 里，记录失败并立刻熔断本连接以防复用半写 SSLSocket
                            if hasattr(outbox, "mark_send_failed"):
                                try:
                                    outbox.mark_send_failed(tid, str(send_err))
                                except Exception:
                                    pass
                            _mark_transport_broken(send_err, _conn)
                    if not _conn.is_closed():
                        _send_executor_sync_payloads(_conn)

                from .file_stream import FileStreams
                def send_file_frame(payload, _conn: _WsConnState = conn):
                    # Dedicated bounded file protocol; never routed to tool output/outbox.
                    _conn.send_text(json.dumps(payload))
                file_streams = FileStreams(resolve_file_path, send_file_frame) if resolve_file_path else None
                pool = ThreadPoolExecutor(max_workers=_EXECUTOR_POOL_MAX_WORKERS)
                git_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="git-request")
                cu_visual_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="cu-visual-clear")
                conn.ws.settimeout(1)
                while stop_event is None or not stop_event.is_set():
                    if conn.broken.is_set():
                        raise ConnectionError(conn.broken_error[0] if conn.broken_error else "websocket send failed")
                    now = time.monotonic()
                    if pong_deadline is not None and now >= pong_deadline:
                        raise ConnectionError("heartbeat pong timeout")
                    if now - last_ping >= self.HEARTBEAT_INTERVAL and pong_deadline is None:
                        with conn.send_lock:
                            conn.ws.ping(ping_payload)
                        last_ping = now
                        pong_deadline = now + self.HEARTBEAT_TIMEOUT
                    try:
                        opcode, raw = conn.ws.recv_data(control_frame=True)
                    except (socket.timeout, websocket.WebSocketTimeoutException):
                        continue
                    if opcode == websocket.ABNF.OPCODE_CLOSE:
                        close_code = _parse_close_code(raw)
                        if close_code in _PERMANENT_CLOSE_CODES:
                            culprit: Optional[Tuple[str, Dict[str, Any]]] = None
                            with conn.unacked_lock:
                                if conn.unacked_sent:
                                    culprit = conn.unacked_sent[0]
                            if culprit is not None:
                                culprit_key, culprit_payload = culprit
                                outbox_cur = get_outbox()
                                rejects = 1
                                if hasattr(outbox_cur, "record_protocol_reject"):
                                    try:
                                        rejects = outbox_cur.record_protocol_reject(
                                            culprit_key,
                                            close_code,
                                            f"server closed WebSocket with permanent code {close_code}",
                                        )
                                    except Exception:
                                        rejects = 1
                                threshold = 1 if close_code == 1009 else 2
                                if rejects >= threshold:
                                    print(
                                        f"[executor] quarantining outbox item after server close={close_code} "
                                        f"task={culprit_key} (rejects={rejects})",
                                        file=sys.stderr,
                                    )
                                    try:
                                        _quarantine_outbox_item(
                                            outbox_cur,
                                            culprit_key,
                                            culprit_payload,
                                            reason=f"ws_close_{close_code}",
                                            max_bytes=max_frame_bytes,
                                        )
                                    except Exception as q_err:
                                        print(f"[executor] close-triggered quarantine failed task={culprit_key}: {q_err}", file=sys.stderr)
                        raise ConnectionError(
                            f"server closed WebSocket (code={close_code})"
                            if close_code is not None
                            else "server closed WebSocket"
                        )
                    if opcode == websocket.ABNF.OPCODE_PONG:
                        if raw == ping_payload:
                            pong_deadline = None
                            # Only a healthy connection resets exponential backoff.
                            retry_delay = 1.0
                            attempt = 0
                            if time.monotonic() - last_sync >= 60:
                                _send_executor_sync_payloads()
                                last_sync = time.monotonic()
                        continue
                    if opcode != websocket.ABNF.OPCODE_TEXT:
                        continue
                    if isinstance(raw, bytes):
                        raw = raw.decode("utf-8")
                    try:
                        data = json.loads(raw) if isinstance(raw, str) else {}
                    except json.JSONDecodeError:
                        continue
                    if str(data.get("type", "")).startswith("file_") and file_streams:
                        file_streams.handle(data)
                        continue
                    if data.get("type") == "cancel_tool":
                        ctid = str(data.get("task_id") or "").strip()
                        if ctid and on_cancel_tool:
                            try:
                                on_cancel_tool(ctid)
                            except Exception:
                                pass
                        continue
                    if data.get("type") == "browser_visual_clear":
                        clear_ok = False
                        clear_err = ""
                        clear_id = str(data.get("clear_id") or "")
                        clear_run_id = str(data.get("run_id") or "")
                        if on_browser_visual_clear:
                            try:
                                clear_result = on_browser_visual_clear(
                                    str(data.get("conversation_id") or ""),
                                    clear_run_id,
                                    str(data.get("reason") or ""),
                                )
                                if isinstance(clear_result, dict):
                                    clear_ok = clear_result.get("ok") is True
                                    if not clear_ok:
                                        clear_err = str(clear_result.get("error") or "clear_failed")
                                else:
                                    clear_ok = clear_result is True
                            except Exception as exc:
                                clear_err = f"{type(exc).__name__}: {exc}"
                        else:
                            clear_err = "handler_unmounted"
                        if not clear_ok:
                            print(
                                f"[executor] browser_visual_clear failed clear_id={clear_id} run_id={clear_run_id} err={clear_err}",
                                file=sys.stderr,
                            )
                        try:
                            conn.send_text(json.dumps({
                                "type": "browser_visual_clear_ack",
                                "clear_id": clear_id,
                                "ok": clear_ok,
                            }))
                        except Exception:
                            pass
                        continue
                    if data.get("type") == "computer_use_visual_clear":
                        cu_clear_id = str(data.get("clear_id") or "").strip()
                        cu_clear_conv_id = str(data.get("conversation_id") or "").strip()
                        cu_clear_run_id = data.get("run_id")
                        cu_clear_visual_id = data.get("computer_use_visual_id")
                        cu_clear_reason = str(data.get("reason") or "").strip()

                        def _run_cu_visual_clear(
                            cid_arg: str,
                            rid_arg: Any,
                            vid_arg: Any,
                            reason_arg: str,
                            ack_clear_id: str,
                            _conn: _WsConnState = conn,
                        ) -> None:
                            if _conn.is_closed():
                                return
                            clear_ok = False
                            clear_err = ""
                            acct_arg = _conn.account_id
                            if not ack_clear_id:
                                clear_err = "missing_clear_id"
                            elif not acct_arg:
                                clear_err = "missing_connection_account"
                            elif not on_computer_use_visual_clear:
                                clear_err = "handler_unmounted"
                            else:
                                try:
                                    clear_result = on_computer_use_visual_clear(
                                        conversation_id=cid_arg,
                                        account_id=acct_arg,
                                        run_id=rid_arg,
                                        computer_use_visual_id=vid_arg,
                                        reason=reason_arg,
                                    )
                                    if (
                                        isinstance(clear_result, dict)
                                        and clear_result.get("ok") is True
                                        and isinstance(clear_result.get("cleared"), bool)
                                    ):
                                        clear_ok = True
                                    elif isinstance(clear_result, dict):
                                        clear_err = str(clear_result.get("error_code") or "clear_failed")
                                    else:
                                        clear_err = "clear_invalid_response"
                                except Exception as exc:
                                    clear_err = type(exc).__name__
                            if not clear_ok:
                                print(
                                    f"[executor] computer_use_visual_clear failed clear_id={ack_clear_id} err={clear_err}",
                                    file=sys.stderr,
                                )
                            if not ack_clear_id or _conn.is_closed():
                                return
                            try:
                                _conn.send_text(json.dumps({
                                    "type": "computer_use_visual_clear_ack",
                                    "clear_id": ack_clear_id,
                                    "ok": clear_ok,
                                }))
                            except Exception:
                                pass

                        cu_visual_pool.submit(
                            _run_cu_visual_clear,
                            cu_clear_conv_id,
                            cu_clear_run_id,
                            cu_clear_visual_id,
                            cu_clear_reason,
                            cu_clear_id,
                        )
                        continue
                    if data.get("type") == "tool_result_ack":
                        # Phase 5.B：server 确认收到 result，从 outbox 删条目（同一 task_id 不再重发）。
                        atid = str(data.get("task_id") or "").strip()
                        if atid:
                            _clear_unacked(atid)
                            try:
                                get_outbox().ack(atid)
                            except Exception:
                                pass
                        continue
                    if data.get("type") == "task_event_ack":
                        # 后台任务生命周期事件（task_started / task_finished）的可靠投递 ack：server 确认
                        # 收到并处理后回执 → 从 outbox 删掉 {task_id}|{event} 条目，停止重放。
                        # outbox key 用复合键（task_id 主键已被同一次调用的工具 result 占用，不能撞）。
                        try:
                            ev_tid = str(data.get("task_id") or "").strip()
                            ev_name = str(data.get("event") or "")
                            ev_id = str(data.get("event_id") or "")
                            if ev_tid and ev_name in ("started", "finished"):
                                _clear_unacked(task_event_key(ev_tid, ev_name, ev_id))
                            acknowledge_task_event(get_outbox(), data)
                        except Exception:
                            pass
                        continue
                    if data.get("type") == "portfwd_control":
                        req_id = str(data.get("request_id") or "").strip()
                        def _run_portfwd_control(
                            request: Dict[str, Any],
                            request_id: str,
                            _conn: _WsConnState = conn,
                        ) -> None:
                            if _conn.is_closed():
                                return
                            reply: Dict[str, Any] = {"type": "portfwd_control_result", "request_id": request_id}
                            if not request_id or not on_portfwd_control:
                                reply.update({"ok": False, "error": "portfwd_unavailable"})
                            else:
                                try:
                                    reply.update(on_portfwd_control(request))
                                except Exception as exc:
                                    reply.update({"ok": False, "error": "internal_error", "message": type(exc).__name__})
                            if _conn.is_closed():
                                return
                            try:
                                _conn.send_text(json.dumps(reply, ensure_ascii=False))
                            except Exception:
                                pass
                        pool.submit(_run_portfwd_control, dict(data), req_id)
                        continue
                    if data.get("type") == "set_device_name":
                        new_name = str(data.get("device_name") or "").strip()
                        req_id = str(data.get("request_id") or "").strip()
                        ack: Dict[str, Any] = {"type": "set_device_name_ack", "request_id": req_id}
                        if not on_set_device_name:
                            ack["ok"] = False
                            ack["error"] = "set_device_name handler not mounted"
                        elif not new_name:
                            ack["ok"] = False
                            ack["error"] = "device_name cannot be empty"
                        else:
                            try:
                                saved = on_set_device_name(new_name)
                                ack["ok"] = True
                                ack["device_name"] = saved
                            except Exception as e:
                                ack["ok"] = False
                                ack["error"] = str(e)
                        try:
                            conn.send_text(json.dumps(ack, ensure_ascii=False))
                        except Exception:
                            pass
                        continue
                    mtype = data.get("type")
                    if isinstance(mtype, str) and mtype.startswith("term_"):
                        if on_terminal_message:
                            try:
                                on_terminal_message(data)
                            except Exception as e:
                                print(f"[executor] terminal message error ({mtype}): {e}", file=sys.stderr)
                        continue
                    if data.get("type") == "conv_keys_forget":
                        # 主账号撤回了某个被授权账号：丢弃为它的任务暂存的对话密钥（任务本身不动）。
                        try:
                            from .bg_task_registry import get_registry as _get_bg_registry
                            _tids = data.get("task_ids")
                            _get_bg_registry().forget_conv_keys(
                                [str(t) for t in _tids] if isinstance(_tids, list) else []
                            )
                        except Exception as e:
                            print(f"[executor] conv_keys_forget failed: {type(e).__name__}", file=sys.stderr)
                        continue
                    if data.get("type") != "run_tool":
                        continue
                    task_id = str(data.get("task_id") or "").strip()
                    tool_name = str(data.get("tool_name") or "").strip()
                    arguments = data.get("arguments")
                    if not isinstance(arguments, dict):
                        arguments = {}
                    conv_id = str(data.get("conversation_id") or "").strip()
                    agent_run_id = str(data.get("run_id") or "").strip()
                    if agent_run_id and tool_name.startswith("local_browser_"):
                        arguments = {**arguments, "_agent_run_id": agent_run_id}
                    cu_run_id = _normalize_cu_run_id(data.get("run_id")) if tool_name.startswith("local_computer_") else ""
                    cu_visual_id = (
                        _normalize_cu_visual_id(data.get("computer_use_visual_id"))
                        if tool_name.startswith("local_computer_")
                        else ""
                    )
                    # 加密对话的后台任务：server 随 run_tool 下发 K_user-包裹的 k_conv_blob /
                    # k_agent_blob，executor 据此（用本机 K_user）在 task_finished 时算出 k_conv_wire
                    # 供服务端自主起 run。塞进 arguments 私字段，随 background 分支流到 spawn。
                    _kcb = data.get("k_conv_blob")
                    if isinstance(_kcb, str) and _kcb.strip():
                        arguments = {**arguments, "_k_conv_blob": _kcb.strip()}
                    _kab = data.get("k_agent_blob")
                    if isinstance(_kab, str) and _kab.strip():
                        arguments = {**arguments, "_k_agent_blob": _kab.strip()}
                    # 共享执行端：服务端为**别的账号**的加密对话下发的该对话 K_conv（base64）。
                    # 先登记在内存，撤权可在工作线程实际注册任务前清掉它。
                    _kce = data.get("k_conv_escrow")
                    arguments.pop("_k_conv_escrow", None)
                    arguments.pop("_actor_user_id", None)
                    _actor_uid = str(data.get("actor_user_id") or "").strip()
                    if _actor_uid and tool_name.startswith("local_terminal_"):
                        arguments = {**arguments, "_actor_user_id": _actor_uid}
                    if task_id and isinstance(_kce, str) and _kce.strip() and tool_name in {
                        "local_exec_command", "local_codex_agent", "local_claude_agent",
                        "local_cursor_agent", "local_agy_agent",
                    }:
                        from .bg_task_registry import get_registry
                        get_registry().stage_conv_key(task_id, _kce.strip())
                    if not task_id or not tool_name:
                        conn.send_text(json.dumps({"type": "failed", "task_id": task_id, "error": "missing task_id or tool_name"}))
                        continue
                    if tool_name == "local_git_query":
                        query_key = str(arguments.get("supersede_key") or "")
                        if query_key:
                            with conn.git_latest_lock:
                                previous = conn.git_latest.get(query_key)
                                conn.git_latest[query_key] = task_id
                            if previous and on_cancel_tool:
                                on_cancel_tool(previous)
                    target_pool = git_pool if tool_name == "local_git_query" else pool
                    delivery = str(data.get("delivery") or "").strip()
                    target_pool.submit(
                        _run_one_tool,
                        task_id,
                        tool_name,
                        arguments,
                        conv_id,
                        data.get("origin_device_id", ""),
                        data.get("owner_dispatched") is True,
                        delivery,
                        cu_run_id,
                        cu_visual_id,
                    )
            except Exception as e:
                print(f"[executor] Disconnected: {e}", file=sys.stderr)
                disconnect_reason = str(e)
            finally:
                if conn is not None:
                    conn.closed.set()
                if on_disconnected:
                    on_disconnected(disconnect_reason)
                if file_streams:
                    file_streams.close()
                if pool is not None:
                    pool.shutdown(wait=False)
                if git_pool is not None:
                    git_pool.shutdown(wait=False, cancel_futures=True)
                if cu_visual_pool is not None:
                    cu_visual_pool.shutdown(wait=False, cancel_futures=True)
                # 断线先解绑 async event sender，避免守护线程对已关闭 socket 发送
                if set_async_event_sender:
                    try:
                        set_async_event_sender(None)
                    except Exception:
                        pass
                if set_terminal_event_sender:
                    try:
                        set_terminal_event_sender(None)
                    except Exception:
                        pass
                if set_workspace_skills_sync_trigger:
                    try:
                        set_workspace_skills_sync_trigger(None)
                    except Exception:
                        pass
                if conn is not None:
                    try:
                        if conn.transport_send_failed and hasattr(conn.ws, "abort"):
                            conn.ws.abort()
                        else:
                            conn.ws.close()
                    except Exception:
                        try:
                            if getattr(conn.ws, "sock", None) is not None:
                                conn.ws.sock.close()
                        except Exception:
                            pass
            if stop_event and stop_event.is_set():
                return
            retry(disconnect_reason)
