"""Remote Flops API when core acts as executor: WebSocket 长连接（取代 HTTP 注册/心跳/拉任务/提交结果）。"""

from __future__ import annotations

from ..shared.device_attribution import bind_origin_device_id
from .running_agent_sessions import dispatch_scope

import json
import socket
import sys
import threading
import time
import builtins
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional

_EXECUTOR_POOL_MAX_WORKERS = 8

try:
    import websocket
except ImportError:
    websocket = None  # type: ignore[assignment]

from ..shared.core_version import read_core_version_string
from .result_outbox import get_outbox


def print(*args, **kwargs):
    """A detached core must survive the launcher's closed stderr pipe."""
    try:
        builtins.print(*args, **kwargs)
    except (OSError, ValueError):
        pass


def _ws_url_from_base(base_url: str) -> str:
    base = base_url.rstrip("/").replace("https://", "wss://").replace("http://", "ws://")
    return base + "/api/ws/executor"


class ExecutorRemote:
    """WebSocket 客户端：连接 server，首条 auth，之后接收 run_tool、回复 stream_chunk + result。"""

    HEARTBEAT_INTERVAL = 20.0
    HEARTBEAT_TIMEOUT = 10.0
    RETRY_MAX = 30.0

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
            file_streams = None
            pool = None
            git_pool = None
            try:
                if on_state:
                    on_state({"connection_state": "connecting", "retry_attempt": attempt, "retry_in_seconds": 0})
                if get_connection_config:
                    current = get_connection_config()
                    base_url = current["base_url"]
                    access_token = current["access_token"]
                    device_id = current.get("device_id", device_id)
                    device_name = current.get("device_name", device_name)
                    workspace_root = current.get("workspace_root", workspace_root)
                if get_capabilities:
                    capabilities = get_capabilities()
                core_ver = read_core_version_string().strip()
                ws_url = _ws_url_from_base(base_url)
                from ..shared.network_policy import websocket_options
                ws = websocket.create_connection(ws_url, timeout=15, **websocket_options())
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
                ws_send_lock = threading.Lock()

                # 后台任务异步事件通道：bg_task_registry 等地方通过它向 server 推 task_finished。
                # 与 stream_chunk / result 用同一把锁与同一条 ws，断线时 send 抛错被吞掉，
                # 任务表仍在执行端内存里，模型用 task_list 可查到最新状态。
                def _send_async_event(payload: Dict[str, Any]) -> None:
                    if not isinstance(payload, dict):
                        return
                    try:
                        with ws_send_lock:
                            ws.send(json.dumps(payload, ensure_ascii=False))
                    except Exception as e:
                        print(
                            f"[executor] async event send failed (type={payload.get('type')}): {e}",
                            file=sys.stderr,
                        )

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
                try:
                    pending_to_replay = get_outbox().iter_pending()
                    if pending_to_replay:
                        print(
                            f"[executor] Replaying {len(pending_to_replay)} pending result(s) from outbox after reconnect",
                            file=sys.stderr,
                        )
                        for tid, payload in pending_to_replay:
                            try:
                                with ws_send_lock:
                                    ws.send(json.dumps(payload, ensure_ascii=False))
                                # mark_sent 只自增 attempts、不改 status——条目一律留到收到 ack 才删。
                                # 生命周期事件（{task_id}|started/finished）与 result 走同一套：未 ack 就
                                # 每次重连重放，收到 task_event_ack / tool_result_ack 才删。
                                get_outbox().mark_sent(tid)
                            except Exception as send_err:
                                print(
                                    f"[executor] outbox replay send failed task={tid}: {send_err}",
                                    file=sys.stderr,
                                )
                                break  # ws 又断了；后续 reconnect 会再试
                except Exception as ob_err:
                    print(f"[executor] outbox replay error: {ob_err}", file=sys.stderr)
                # 顺便清掉超过 24h 的死信（防止本地 SQLite 无限增长）。
                try:
                    pruned = get_outbox().prune_old()
                    if pruned > 0:
                        print(f"[executor] outbox pruned {pruned} stale entry(ies)", file=sys.stderr)
                except Exception:
                    pass

                def _send_update_capabilities() -> None:
                    if get_capabilities:
                        try:
                            caps = get_capabilities()
                            if isinstance(caps, list):
                                with ws_send_lock:
                                    ws.send(json.dumps({"type": "update_capabilities", "capabilities": caps}))
                        except Exception:
                            pass

                def _send_update_workspace_skills() -> None:
                    if get_workspace_skills:
                        try:
                            wsk = get_workspace_skills()
                            if isinstance(wsk, list):
                                with ws_send_lock:
                                    ws.send(
                                        json.dumps(
                                            {"type": "update_workspace_skills", "workspace_skills": wsk},
                                            ensure_ascii=False,
                                        )
                                    )
                        except Exception:
                            pass

                def _send_executor_sync_payloads() -> None:
                    _send_update_capabilities()
                    _send_update_workspace_skills()

                git_latest: Dict[str, str] = {}
                git_latest_lock = threading.Lock()

                def _run_one_tool(
                    tid: str,
                    tname: str,
                    args: Dict[str, Any],
                    conversation_id: str = "",
                    origin_device_id: str = "",
                    owner_dispatched: bool = False,
                ) -> None:
                    def _send_chunk(chunk: str) -> None:
                        try:
                            with ws_send_lock:
                                ws.send(json.dumps({"type": "stream_chunk", "task_id": tid, "chunk": chunk or ""}))
                        except Exception:
                            pass

                    def _send_meta(set_payload: Dict[str, Any]) -> None:
                        if not set_payload:
                            return
                        try:
                            with ws_send_lock:
                                ws.send(
                                    json.dumps(
                                        {"type": "stream_meta", "task_id": tid, "set": set_payload},
                                        ensure_ascii=False,
                                    )
                                )
                        except Exception:
                            pass

                    # Phase 5.B：result/failed 必须先进 outbox 再尝试发送，让"ws.send 抛错或 ACK 没回来"
                    # 也能在 server 重新上线后通过 replay_outbox 上送。
                    try:
                        query_key = str(args.get("supersede_key") or "") if tname == "local_git_query" else ""
                        with git_latest_lock:
                            stale = bool(query_key and git_latest.get(query_key) != tid)
                        if stale:
                            args = {**args, "_git_superseded": True}
                        with bind_origin_device_id(origin_device_id):
                            scope = dispatch_scope.set((base_url.rstrip("/"), user_id) if owner_dispatched else None)
                            try:
                                result = on_run_tool(_send_chunk, tid, tname, args, _send_meta, conversation_id)
                            finally:
                                dispatch_scope.reset(scope)
                        with git_latest_lock:
                            if query_key and git_latest.get(query_key) == tid:
                                git_latest.pop(query_key, None)
                        payload = {"type": "result", "task_id": tid, "result": result}
                    except Exception as e:
                        payload = {"type": "failed", "task_id": tid, "error": str(e)}
                    try:
                        get_outbox().put(tid, payload)
                    except Exception as ob_err:
                        print(f"[executor] outbox.put failed for task {tid}: {ob_err}", file=sys.stderr)
                    try:
                        with ws_send_lock:
                            ws.send(json.dumps(payload, ensure_ascii=False))
                        try:
                            get_outbox().mark_sent(tid)
                        except Exception:
                            pass
                    except Exception:
                        # ws 断了——结果在 outbox 里，等 reconnect 后 replay 或 retry loop 处理
                        pass
                    _send_executor_sync_payloads()

                from .file_stream import FileStreams
                def send_file_frame(payload):
                    # Dedicated bounded file protocol; never routed to tool output/outbox.
                    with ws_send_lock:
                        ws.send(json.dumps(payload))
                file_streams = FileStreams(resolve_file_path, send_file_frame) if resolve_file_path else None
                pool = ThreadPoolExecutor(max_workers=_EXECUTOR_POOL_MAX_WORKERS)
                git_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="git-request")
                ws.settimeout(1)
                while stop_event is None or not stop_event.is_set():
                    now = time.monotonic()
                    if pong_deadline is not None and now >= pong_deadline:
                        raise ConnectionError("heartbeat pong timeout")
                    if now - last_ping >= self.HEARTBEAT_INTERVAL and pong_deadline is None:
                        with ws_send_lock:
                            ws.ping(ping_payload)
                        last_ping = now
                        pong_deadline = now + self.HEARTBEAT_TIMEOUT
                    try:
                        opcode, raw = ws.recv_data(control_frame=True)
                    except (socket.timeout, websocket.WebSocketTimeoutException):
                        continue
                    if opcode == websocket.ABNF.OPCODE_CLOSE:
                        raise ConnectionError("server closed WebSocket")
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
                    if data.get("type") == "tool_result_ack":
                        # Phase 5.B：server 确认收到 result，从 outbox 删条目（同一 task_id 不再重发）。
                        atid = str(data.get("task_id") or "").strip()
                        if atid:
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
                            from .result_outbox import acknowledge_task_event
                            acknowledge_task_event(get_outbox(), data)
                        except Exception:
                            pass
                        continue
                    if data.get("type") == "portfwd_control":
                        req_id = str(data.get("request_id") or "").strip()
                        def _run_portfwd_control(request: Dict[str, Any], request_id: str) -> None:
                            reply: Dict[str, Any] = {"type": "portfwd_control_result", "request_id": request_id}
                            if not request_id or not on_portfwd_control:
                                reply.update({"ok": False, "error": "portfwd_unavailable"})
                            else:
                                try:
                                    reply.update(on_portfwd_control(request))
                                except Exception as exc:
                                    reply.update({"ok": False, "error": "internal_error", "message": type(exc).__name__})
                            try:
                                with ws_send_lock:
                                    ws.send(json.dumps(reply, ensure_ascii=False))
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
                            with ws_send_lock:
                                ws.send(json.dumps(ack, ensure_ascii=False))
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
                    if task_id and isinstance(_kce, str) and _kce.strip() and tool_name in {
                        "local_exec_command", "local_codex_agent", "local_claude_agent",
                        "local_cursor_agent", "local_agy_agent",
                    }:
                        from .bg_task_registry import get_registry
                        get_registry().stage_conv_key(task_id, _kce.strip())
                    if not task_id or not tool_name:
                        with ws_send_lock:
                            ws.send(json.dumps({"type": "failed", "task_id": task_id, "error": "missing task_id or tool_name"}))
                        continue
                    if tool_name == "local_git_query":
                        query_key = str(arguments.get("supersede_key") or "")
                        if query_key:
                            with git_latest_lock:
                                previous = git_latest.get(query_key)
                                git_latest[query_key] = task_id
                            if previous and on_cancel_tool:
                                on_cancel_tool(previous)
                    target_pool = git_pool if tool_name == "local_git_query" else pool
                    target_pool.submit(_run_one_tool, task_id, tool_name, arguments, conv_id,
                                       data.get("origin_device_id", ""), data.get("owner_dispatched") is True)
            except Exception as e:
                print(f"[executor] Disconnected: {e}", file=sys.stderr)
                disconnect_reason = str(e)
            finally:
                if on_disconnected:
                    on_disconnected(disconnect_reason)
                if file_streams:
                    file_streams.close()
                if pool is not None:
                    pool.shutdown(wait=False)
                if git_pool is not None:
                    git_pool.shutdown(wait=False, cancel_futures=True)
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
                try:
                    ws.close()
                except Exception:
                    pass
            if stop_event and stop_event.is_set():
                return
            retry(disconnect_reason)
