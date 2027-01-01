"""HTTP server and request handler for Flops Desktop runtime API."""

from __future__ import annotations

import argparse
import atexit
import inspect
import json
import os
import signal
import sys
import threading
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, Optional, Tuple

from ..config import CONFIG_FILE, DEFAULT_RUNTIME_HOST, DEFAULT_RUNTIME_PORT, RuntimeErrorResponse, SESSION_FILE
from ..http import request_json
from ..storage import AppConfigStore, SessionStore
from . import runtime_lock
from .runtime_service import RuntimeService
from ...client.remote import normalize_desktop_platform


def _extract_inbox_desktop_platform(
    headers: Any,
    parsed_url: urllib.parse.ParseResult,
    payload: Any,
) -> Optional[str]:
    """Extract strict desktop_platform (`win32` | `darwin-arm64` | `darwin-x64`) from
    header `X-Flops-Desktop-Platform`, query `desktop_platform`, or JSON body."""
    candidates = []
    if headers is not None and hasattr(headers, "get"):
        candidates.append(headers.get("X-Flops-Desktop-Platform"))
    qs = urllib.parse.parse_qs(parsed_url.query or "")
    if "desktop_platform" in qs and qs["desktop_platform"]:
        candidates.append(qs["desktop_platform"][0])
    if isinstance(payload, dict):
        candidates.append(payload.get("desktop_platform"))
    for raw in candidates:
        normalized = normalize_desktop_platform(raw)
        if normalized is not None:
            return normalized
    return None


def _invoke_prepare_inbox_stream(service: Any, desktop_platform: Optional[str]):
    """Forward `desktop_platform` to `service.prepare_inbox_stream` when accepted,
    while remaining backward-compatible if RuntimeService has not yet wired the kwarg."""
    fn = service.prepare_inbox_stream
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        params = {}
    accepts_kw = "desktop_platform" in params or any(
        p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values()
    )
    if accepts_kw:
        return fn(desktop_platform=desktop_platform)
    return fn()



def _executor_share_path(path: str) -> Optional[Tuple[str, Optional[str]]]:
    """``/core/local_executor/devices/{device_id}/shares[/{grantee}]`` → (device_id, grantee|None)。"""
    prefix = "/core/local_executor/devices/"
    if not path.startswith(prefix):
        return None
    parts = [p for p in path[len(prefix):].split("/") if p]
    if len(parts) == 2 and parts[1] == "shares":
        did = urllib.parse.unquote(parts[0]).strip()
        return (did, None) if did else None
    if len(parts) == 3 and parts[1] == "shares":
        did = urllib.parse.unquote(parts[0]).strip()
        grantee = urllib.parse.unquote(parts[2]).strip()
        return (did, grantee) if did and grantee else None
    return None

def _json_response(handler: BaseHTTPRequestHandler, status: int, payload: Dict[str, Any]) -> None:
    payload = dict(payload)
    response_headers = payload.pop("_response_headers", {})
    data = json.dumps(payload, ensure_ascii=True).encode("utf-8")
    try:
        handler.send_response(status)
        _set_cors_headers(handler)
        handler.send_header("Content-Type", "application/json; charset=utf-8")
        handler.send_header("Content-Length", str(len(data)))
        if _normalize_api_path(urllib.parse.urlparse(handler.path).path) in (
            "/core/chat/protected_reply", "/v1/chat/protected_reply",
            "/core/chat/reply_continuation", "/v1/chat/reply_continuation",
            "/core/chat/request_capture_records", "/v1/chat/request_capture_records",
        ):
            handler.send_header("Cache-Control", "no-store")
        if isinstance(response_headers, dict):
            for name in ("X-Flops-Compaction-Modes", "X-Flops-Compaction-Request-Status"):
                value = str(response_headers.get(name) or "").strip()
                if value:
                    handler.send_header(name, value)
        handler.end_headers()
        handler.wfile.write(data)
    except ConnectionError:
        # Local loopback client closed the socket while reading our response.
        return


def _set_cors_headers(handler: BaseHTTPRequestHandler) -> None:
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,PUT,OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "*")


def _normalize_api_path(path: str) -> str:
    """Strip trailing slash so /core/agents/ matches /core/agents."""
    if len(path) > 1 and path.endswith("/"):
        return path[:-1]
    return path


def build_handler(
    service: RuntimeService,
    request_shutdown: Optional[Callable[[], None]] = None,
    identity: Optional[Dict[str, Any]] = None,
):
    shutdown_token = uuid.uuid4().hex

    class RuntimeHandler(BaseHTTPRequestHandler):
        def send_response(self, code: int, message: Optional[str] = None) -> None:
            self._response_started = True
            super().send_response(code, message)

        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(204)
            _set_cors_headers(self)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            parsed_url = urllib.parse.urlparse(self.path)
            path = _normalize_api_path(parsed_url.path)
            try:
                if path == "/health":
                    # 除 ok 外还自报身份（pid / launcher / port / exe）。停止方靠这个
                    # 认出"端口上这个 core 是谁起的"，协作式 shutdown 失败时才有 pid 可强杀。
                    # 旧客户端只读 ok，多出来的字段无害。
                    _json_response(self, 200, {"ok": True, **(identity or {}), "shutdown_token": shutdown_token})
                    return
                if path == "/core/network/preferences":
                    _json_response(self, 200, service.network_preferences.status())
                    return
                if path in ("/core/releases/cli/compatibility", "/core/releases/cli/meta"):
                    qs = urllib.parse.parse_qs(parsed_url.query)
                    if path.endswith("/meta"):
                        variant = qs.get("variant", [""])[0]
                        if variant not in ("linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"):
                            raise RuntimeErrorResponse(400, "Invalid CLI variant")
                        remote_path = f"/api/cli/meta/{variant}"
                        headers = None
                    else:
                        remote_path = "/api/client/compatibility"
                        headers = {"X-Client-Platform": "cli",
                                   "X-Client-Version": self.headers.get("X-Client-Version", "")}
                    data = request_json(
                        method="GET", base_url="https://flops.xenotech.studio",
                        path=remote_path, timeout=2.5, extra_headers=headers, always_direct=False,
                    )
                    _json_response(self, 200, data)
                    return
                if path == "/core/auth/session":
                    _json_response(self, 200, service.session())
                    return
                if path == "/core/auth/validate":
                    _json_response(self, 200, service.validate())
                    return
                if path == "/core/chat/conversations":
                    _json_response(self, 200, service.list_conversations())
                    return
                if path == "/core/agents":
                    _json_response(self, 200, service.list_agents())
                    return
                if path.startswith("/core/chat/conversations/") and path != "/core/chat/conversations":
                    tail = path[len("/core/chat/conversations/") :]
                    if tail.endswith("/compact"):
                        conv_id = urllib.parse.unquote(tail[: -len("/compact")].strip("/"))
                        if not conv_id:
                            _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                            return
                        qs = urllib.parse.parse_qs(parsed_url.query or "")
                        request_id = str((qs.get("request_id") or [""])[0]).strip()
                        _json_response(self, 200, service.get_compaction_status(conv_id, request_id=request_id))
                        return
                    if tail.endswith("/send_queue"):
                        conv_id = tail[: -len("/send_queue")].strip("/")
                        if not conv_id:
                            _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                            return
                        _json_response(self, 200, service.get_send_queue(conv_id))
                        return
                    if tail.endswith("/messages/before"):
                        conv_id = tail[: -len("/messages/before")].strip("/")
                        if not conv_id:
                            _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                            return
                        qs = urllib.parse.parse_qs(parsed_url.query or "")
                        raw_b = (qs.get("before_index") or ["0"])[0]
                        raw_l = (qs.get("limit") or ["200"])[0]
                        try:
                            before_i = int(raw_b)
                            lim = int(raw_l)
                        except (TypeError, ValueError):
                            _json_response(
                                self, 400, {"ok": False, "error": "invalid before_index or limit"}
                            )
                            return
                        lim = max(1, min(lim, 2000))
                        _json_response(
                            self,
                            200,
                            service.get_conversation_messages_before(conv_id, before_i, lim),
                        )
                        return
                    if tail.endswith("/meta"):
                        conv_id = tail[: -len("/meta")].strip("/")
                        if not conv_id:
                            _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                            return
                        _json_response(self, 200, service.get_conversation_meta(conv_id))
                        return
                    conv_id = tail.strip("/")
                    if not conv_id:
                        _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                        return
                    _qs = urllib.parse.parse_qs(parsed_url.query or "")
                    ml_raw = _qs.get("messages_limit")
                    messages_limit = None
                    if ml_raw:
                        try:
                            messages_limit = int((ml_raw[0] or "0").strip())
                            if messages_limit <= 0:
                                messages_limit = None
                        except (TypeError, ValueError):
                            messages_limit = None
                    # mark_read 缺省 True（旧语义=打开会话清未读）；仅 ?mark_read=false 时不清未读，
                    # 供 Desktop 后台/非前台聚焦加载（done 回调对齐 / 后台 tab boot）使用。
                    _mr_raw = (_qs.get("mark_read") or [""])[0].strip().lower()
                    mark_read = _mr_raw not in ("false", "0", "no")
                    _timeout_s = None
                    _tm_raw = _qs.get("timeout_ms")
                    if _tm_raw:
                        try:
                            _tm_val = float((_tm_raw[0] or "0").strip())
                            if _tm_val > 0:
                                _timeout_s = max(1.0, min(_tm_val / 1000.0, 60.0))
                        except (TypeError, ValueError):
                            _timeout_s = None
                    _json_response(
                        self,
                        200,
                        service.get_conversation(
                            conv_id,
                            messages_limit=messages_limit,
                            mark_read=mark_read,
                            timeout=_timeout_s,
                        ),
                    )
                    return
                if path == "/core/models/config":
                    _json_response(self, 200, service.get_model_config())
                    return
                if path == "/core/runtime/info":
                    background = urllib.parse.parse_qs(parsed_url.query).get("capabilities") == ["background"]
                    info = service.runtime_info(background_capabilities=True) if background else service.runtime_info()
                    _json_response(self, 200, info)
                    return
                if path == "/core/drive/ls":
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    raw_parent = (qs.get("parent_id") or [""])[0].strip()
                    parent = raw_parent or None
                    _json_response(self, 200, service.flowdrive_ls(parent))
                    return
                if path == "/core/executor/config":
                    _json_response(self, 200, service.get_executor_config())
                    return
                if path == "/core/executor/bg_tasks":
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    running_only = (qs.get("running_only") or ["false"])[0].lower() in ("1", "true", "yes")
                    device_id = (qs.get("device_id") or [""])[0]
                    _json_response(
                        self,
                        200,
                        service.get_device_bg_tasks({"device_id": device_id, "running_only": running_only}),
                    )
                    return
                if path == "/core/executor/skills/show":
                    _json_response(self, 200, service.get_executor_workspace_skills_show())
                    return
                if path == "/core/user/usage-summary":
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    raw_days = (qs.get("days") or ["90"])[0]
                    try:
                        days = int(raw_days)
                    except (TypeError, ValueError):
                        days = 90
                    _json_response(self, 200, service.get_user_usage_summary(days))
                    return
                if path == "/core/user/layout-preferences":
                    _json_response(self, 200, service.get_layout_preferences())
                    return
                if path.startswith("/core/user/") and path != "/core/user/update" and path != "/core/user/avatar":
                    uid = urllib.parse.unquote(path[len("/core/user/"):]).strip("/")
                    if not uid:
                        _json_response(self, 404, {"ok": False, "error": "user_id required"})
                        return
                    _json_response(self, 200, service.get_user_info(uid))
                    return
                if path == "/core/agentf":
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    file_param = (qs.get("file") or [""])[0].strip()
                    if not file_param:
                        _json_response(self, 400, {"ok": False, "error": "file query parameter is required"})
                        return
                    _json_response(self, 200, service.get_agentf(file_param))
                    return
                if path == "/core/agentf/agent-ids":
                    _json_response(self, 200, service.get_agent_ids())
                    return
                if path == "/core/agent/profile":
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    agent_id = (qs.get("agent_id") or [""])[0].strip()
                    if not agent_id:
                        _json_response(self, 400, {"ok": False, "error": "agent_id query parameter is required"})
                        return
                    _json_response(self, 200, service.get_agent_profile(agent_id))
                    return
                if path == "/core/skill-registry/hot":
                    flat = {k: vals[0] for k, vals in urllib.parse.parse_qs(parsed_url.query or "").items() if vals}
                    _json_response(self, 200, service.proxy_skill_registry_hot(flat))
                    return
                if path == "/core/skill-registry/search":
                    flat = {k: vals[0] for k, vals in urllib.parse.parse_qs(parsed_url.query or "").items() if vals}
                    _json_response(self, 200, service.proxy_skill_registry_search(flat))
                    return
                if path == "/core/skill-registry/detail":
                    flat = {k: vals[0] for k, vals in urllib.parse.parse_qs(parsed_url.query or "").items() if vals}
                    _json_response(self, 200, service.proxy_skill_registry_detail(flat))
                    return
                if path == "/core/local_executor/devices":
                    _json_response(self, 200, service.proxy_local_executor_devices())
                    return
                if path.startswith("/core/local_executor/") and path.endswith("/coding_sessions"):
                    rest = path.split("/core/local_executor/", 1)[-1]
                    parts = [p for p in rest.split("/") if p]
                    if len(parts) == 2 and parts[1] == "coding_sessions":
                        device_id = urllib.parse.unquote(parts[0]).strip()
                        qs = urllib.parse.parse_qs(parsed_url.query or "")
                        agent_type = (qs.get("agent_type") or [""])[0].strip()
                        if not device_id or not agent_type:
                            _json_response(self, 400, {"ok": False, "error": "device_id and agent_type are required"})
                            return
                        try:
                            limit_val = int((qs.get("limit") or ["30"])[0])
                        except ValueError:
                            limit_val = 30
                        _json_response(
                            self,
                            200,
                            service.proxy_local_executor_coding_sessions(
                                device_id,
                                agent_type,
                                cwd=(qs.get("cwd") or [""])[0].strip(),
                                query=(qs.get("query") or [""])[0].strip(),
                                limit=limit_val,
                                conversation_id=(qs.get("conversation_id") or [""])[0].strip(),
                            ),
                        )
                        return
                share_target = _executor_share_path(path)
                if share_target is not None and share_target[1] is None:
                    _json_response(self, 200, service.proxy_local_executor_shares(share_target[0]))
                    return
                if path.startswith("/core/local_executor/") and "/bg_tasks" in path:
                    # /core/local_executor/{device_id}/bg_tasks[/{task_id}]
                    rest = path.split("/core/local_executor/", 1)[-1]
                    parts = [p for p in rest.split("/") if p]
                    qs = urllib.parse.parse_qs(parsed_url.query or "")
                    if len(parts) == 2 and parts[1] == "bg_tasks":
                        device_id = urllib.parse.unquote(parts[0]).strip()
                        if not device_id:
                            _json_response(self, 400, {"ok": False, "error": "device_id is required"})
                            return
                        running_only = (qs.get("running_only") or ["true"])[0].lower() != "false"
                        _json_response(
                            self, 200, service.proxy_local_executor_bg_tasks(device_id, running_only)
                        )
                        return
                    if len(parts) == 3 and parts[1] == "bg_tasks":
                        device_id = urllib.parse.unquote(parts[0]).strip()
                        task_id = urllib.parse.unquote(parts[2]).strip()
                        if not device_id or not task_id:
                            _json_response(self, 400, {"ok": False, "error": "device_id and task_id are required"})
                            return
                        try:
                            tail_bytes = int((qs.get("tail_bytes") or ["16384"])[0])
                        except ValueError:
                            tail_bytes = 16384
                        _json_response(
                            self,
                            200,
                            service.proxy_local_executor_bg_task_detail(device_id, task_id, tail_bytes),
                        )
                        return
                    _json_response(self, 404, {"ok": False, "error": "Not found"})
                    return
                if path == "/core/system/macos-filesystem-privacy-probe":
                    _json_response(self, 200, service.warm_macos_filesystem_privacy_probe())
                    return
                for _fd_prefix in ("/core/flowdoc/tree/item/", "/v1/flowdoc/tree/item/"):
                    if path.startswith(_fd_prefix):
                        item_suffix = path.split(_fd_prefix, 1)[-1]
                        doc_item_id = (item_suffix or "").strip()
                        if not doc_item_id:
                            _json_response(self, 400, {"success": False, "id": "", "reason": "missing doc_id"})
                            return
                        qs = urllib.parse.parse_qs(parsed_url.query or "")
                        conv = (qs.get("conversation_id") or [""])[0].strip()
                        _json_response(self, 200, service.get_flowdoc_tree_item_meta(doc_item_id, conv))
                        return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except ConnectionError as exc:
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 502, {"ok": False, "error": f"Remote server connection interrupted: {exc}"})
            except Exception as exc:  # pragma: no cover
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def do_POST(self) -> None:  # noqa: N802
            parsed_url = urllib.parse.urlparse(self.path)
            path = _normalize_api_path(parsed_url.path)
            length = int(self.headers.get("Content-Length", "0"))
            try:
                body = self.rfile.read(length) if length > 0 else b"{}"
            except ConnectionError:
                return

            if path.startswith("/core/flowdoc/doc/") and path.endswith("/snapshot"):
                parts = path.rstrip("/").split("/")
                if len(parts) >= 6 and parts[-1] == "snapshot":
                    doc_id = parts[-2]
                    try:
                        result = service.upload_flowdoc_snapshot(doc_id, body)
                        _json_response(self, 200, result)
                    except RuntimeErrorResponse as exc:
                        _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
                    except ConnectionError as exc:
                        if getattr(self, "_response_started", False):
                            return
                        _json_response(self, 502, {"ok": False, "error": f"Remote server connection interrupted: {exc}"})
                    except Exception as exc:  # pragma: no cover
                        if getattr(self, "_response_started", False):
                            return
                        _json_response(self, 500, {"ok": False, "error": str(exc)})
                    return

            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except json.JSONDecodeError:
                _json_response(self, 400, {"ok": False, "error": "Invalid JSON payload"})
                return

            try:
                if path == "/core/network/preferences":
                    if self.headers.get("Origin") or not isinstance(payload, dict) or type(payload.get("force_direct")) is not bool:
                        _json_response(self, 400, {"error": "Expected local request with boolean force_direct"})
                        return
                    _json_response(self, 200, service.network_preferences.save(payload["force_direct"]))
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/refs/resolve"):
                    cid = path[: -len("/refs/resolve")].rsplit("/", 1)[-1]
                    merged = dict(payload) if isinstance(payload, dict) else {}
                    merged["conversation_id"] = cid
                    _json_response(self, 200, service.resolve_conversation_ref(merged))
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/send_queue"):
                    conv_id = path[: -len("/send_queue")].rsplit("/", 1)[-1]
                    if not conv_id:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                        return
                    merged = dict(payload) if isinstance(payload, dict) else {}
                    merged["conversation_id"] = conv_id
                    _json_response(self, 200, service.enqueue_send_queue(merged))
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/uninject"):
                    # /core/chat/conversations/{id}/send_queue/{item_id}/uninject
                    inner = path[len("/core/chat/conversations/") : -len("/uninject")]
                    parts = [p for p in inner.split("/") if p]
                    if len(parts) >= 3 and parts[-2] == "send_queue":
                        conv_id = parts[0]
                        item_id = parts[-1]
                        _json_response(self, 200, service.uninject_send_queue_item(conv_id, item_id))
                        return
                    _json_response(self, 400, {"ok": False, "error": "invalid uninject path"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/inject"):
                    # /core/chat/conversations/{id}/send_queue/{item_id}/inject
                    inner = path[len("/core/chat/conversations/") : -len("/inject")]
                    parts = [p for p in inner.split("/") if p]
                    if len(parts) >= 3 and parts[-2] == "send_queue":
                        conv_id = parts[0]
                        item_id = parts[-1]
                        _json_response(self, 200, service.inject_send_queue_item(conv_id, item_id))
                        return
                    _json_response(self, 400, {"ok": False, "error": "invalid inject path"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/cowriter-layout"):
                    conv_id = path[: -len("/cowriter-layout")].rsplit("/", 1)[-1]
                    if conv_id:
                        merged = dict(payload) if isinstance(payload, dict) else {}
                        merged["conversation_id"] = conv_id
                        _json_response(self, 200, service.patch_cowriter_layout(merged))
                    else:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/flowtask-project"):
                    conv_id = path[: -len("/flowtask-project")].rsplit("/", 1)[-1]
                    if conv_id:
                        merged = dict(payload) if isinstance(payload, dict) else {}
                        merged["conversation_id"] = conv_id
                        _json_response(self, 200, service.set_conversation_flowtask_project(merged))
                    else:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/agent"):
                    conv_id = path[: -len("/agent")].rsplit("/", 1)[-1]
                    merged = dict(payload) if isinstance(payload, dict) else {}
                    merged["conversation_id"] = conv_id
                    _json_response(self, 200, service.set_conversation_agent(merged))
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/title"):
                    conv_id = path[: -len("/title")].rsplit("/", 1)[-1]
                    if conv_id:
                        merged = dict(payload) if isinstance(payload, dict) else {}
                        merged["conversation_id"] = conv_id
                        _json_response(self, 200, service.set_conversation_title(merged))
                    else:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/unread"):
                    conv_id = urllib.parse.unquote(path[: -len("/unread")].rsplit("/", 1)[-1])
                    if conv_id:
                        merged = dict(payload) if isinstance(payload, dict) else {}
                        merged["conversation_id"] = conv_id
                        _json_response(self, 200, service.set_conversation_unread(merged))
                    else:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                    return
                if path.startswith("/core/chat/conversations/") and path.endswith("/compact"):
                    conv_id = urllib.parse.unquote(path[: -len("/compact")].rsplit("/", 1)[-1])
                    if conv_id:
                        merged = dict(payload) if isinstance(payload, dict) else {}
                        merged["conversation_id"] = conv_id
                        _json_response(self, 200, service.compact_conversation(merged))
                    else:
                        _json_response(self, 400, {"ok": False, "error": "conversation id required"})
                    return
                if path == "/core/chat/stream":
                    _session, conversation_id, event_iter = service.prepare_chat_stream(payload)
                    # SSE 长流：用 Connection: close 而不是 keep-alive。 do_POST return 后让
                    # BaseHTTPRequestHandler 真的关闭 TCP，UI fetch reader 才能拿到 done=true 触发 reconnect。
                    # 配 self.close_connection=True 强制 handle() 主循环退出。
                    self.close_connection = True
                    self.send_response(200)
                    _set_cors_headers(self)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "close")
                    self.end_headers()

                    start_event = {"type": "conversation", "conversation_id": conversation_id, "ok": True}
                    try:
                        self.wfile.write(f"data: {json.dumps(start_event, ensure_ascii=True)}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except ConnectionError:
                        return

                    try:
                        for event in event_iter:
                            payload_event = {"conversation_id": conversation_id, **event}
                            try:
                                self.wfile.write(
                                    f"data: {json.dumps(payload_event, ensure_ascii=True)}\n\n".encode("utf-8")
                                )
                                self.wfile.flush()
                            except ConnectionError:
                                return
                            if event.get("error"):
                                break
                            if event.get("done") is True:
                                break
                            # server reload 信号：转发给 UI 后立即 break。理由：urllib 的 SSE 长连接在
                            # 上游 ASGI graceful close 时不一定及时检测到 FIN（keep-alive + chunked 缓冲），
                            # for-loop 会卡死等下一个 yield。server 已明示 reload，没必要再等 transport EOF。
                            # break 后 finally 主动 close 上游 generator，handler return → TCP 关 → UI reconnect。
                            if event.get("type") == "v2_reload_pending":
                                break
                    except RuntimeErrorResponse as exc:
                        error_event = {
                            "conversation_id": conversation_id,
                            "error": str(exc.detail),
                            "error_status": int(exc.status_code),
                            "done": True,
                        }
                        # 结构化 detail（如 regenerate 二次确认安全闸）透传给前端，
                        # 让 UI 能识别 error_detail.error 弹确认框，而不是只渲染一串文本。
                        if getattr(exc, "detail_obj", None) is not None:
                            error_event["error_detail"] = exc.detail_obj
                        try:
                            self.wfile.write(
                                f"data: {json.dumps(error_event, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except ConnectionError:
                            return
                    except Exception as exc:  # pragma: no cover
                        error_event = {
                            "conversation_id": conversation_id,
                            "error": str(exc),
                            "done": True,
                        }
                        try:
                            self.wfile.write(
                                f"data: {json.dumps(error_event, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except ConnectionError:
                            return
                    finally:
                        # 显式关闭上游 generator：让 iter_chat_events 内的 with urlopen() context
                        # 立即退出，上游 TCP 连接释放，不依赖 GC 时机。
                        try:
                            event_iter.close()
                        except Exception:
                            pass

                    return
                if path == "/core/chat/inbox/stream":
                    # 常驻 inbox SSE：代理 flops /api/conversations/inbox/stream，UI 实时感知
                    # 别端发消息 / 桌面版发布推送 / 后台任务起 run / 未读 / 结构变化。
                    desktop_platform = _extract_inbox_desktop_platform(self.headers, parsed_url, payload)
                    inbox_iter = _invoke_prepare_inbox_stream(service, desktop_platform)
                    self.close_connection = True
                    self.send_response(200)
                    _set_cors_headers(self)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "close")
                    self.end_headers()
                    try:
                        for event in inbox_iter:
                            try:
                                self.wfile.write(
                                    f"data: {json.dumps(event, ensure_ascii=True)}\n\n".encode("utf-8")
                                )
                                self.wfile.flush()
                            except ConnectionError:
                                return
                    except RuntimeErrorResponse as exc:
                        try:
                            self.wfile.write(
                                f"data: {json.dumps({'error': str(exc.detail), 'done': True}, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except ConnectionError:
                            return
                    except Exception as exc:  # pragma: no cover
                        try:
                            self.wfile.write(
                                f"data: {json.dumps({'error': str(exc), 'done': True}, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except ConnectionError:
                            return
                    finally:
                        try:
                            inbox_iter.close()
                        except Exception:
                            pass
                    return
                # 内建浏览器下载事件：Electron 主进程 will-download 推过来，转发进 WS 异步事件通道
                # （→ server → pending_task_events → isMeta）。主进程是 fire-and-forget，
                # 这里永远回 200，未登录之类的情况在返回体里说明即可。
                if path == "/core/browser/download_event":
                    _json_response(self, 200, service.report_browser_download_event(payload))
                    return
                # 「等待画面变化」后台模式的结果回报，与 download_event 同形同通道。
                if path == "/core/browser/wait_event":
                    _json_response(self, 200, service.report_browser_wait_event(payload))
                    return
                if path in {"/core/oauth/start", "/core/oauth/status", "/core/oauth/cancel", "/core/oauth/complete", "/core/oauth/manage"}:
                    # GUI uses IPC and CLI uses native HTTP: neither sends Origin. Reject web-page callers.
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_oauth_client_required"})
                        return
                    _json_response(self, 200, service.oauth_action(path.rsplit("/", 1)[1], payload))
                    return
                if path == "/core/auth/login":
                    try:
                        _json_response(self, 200, service.login(payload))
                    except RuntimeErrorResponse as exc:
                        from ..config import DEFAULT_REMOTE_BASE_URL
                        from ..login_diagnostics import build_login_diagnostic
                        from ..network_policy import relay_enabled
                        diag = build_login_diagnostic(
                            exc,
                            service_url=(payload.get("server_base_url") if isinstance(payload, dict) else None) or DEFAULT_REMOTE_BASE_URL,
                            network_preferences=getattr(service, "network_preferences", None),
                            relay_enabled_value=relay_enabled(),
                        )
                        _json_response(self, exc.status_code, {"ok": False, "error": exc.detail, "login_diagnostic": diag})
                    except Exception as exc:  # pragma: no cover
                        from ..config import DEFAULT_REMOTE_BASE_URL
                        from ..login_diagnostics import build_login_diagnostic
                        from ..network_policy import relay_enabled
                        diag = build_login_diagnostic(
                            exc,
                            service_url=(payload.get("server_base_url") if isinstance(payload, dict) else None) or DEFAULT_REMOTE_BASE_URL,
                            network_preferences=getattr(service, "network_preferences", None),
                            relay_enabled_value=relay_enabled(),
                        )
                        _json_response(self, 500, {"ok": False, "error": str(exc), "login_diagnostic": diag})
                    return
                if path == "/core/auth/logout":
                    _json_response(self, 200, service.logout())
                    return
                if path == "/core/auth/change_password":
                    _json_response(self, 200, service.change_password(payload))
                    return
                if path == "/core/auth/sessions":
                    _json_response(self, 200, service.list_my_sessions())
                    return
                if path == "/core/auth/revoke_session":
                    _json_response(self, 200, service.revoke_session(payload))
                    return
                if path == "/core/auth/logout_all":
                    _json_response(self, 200, service.logout_all_devices())
                    return
                if path == "/core/auth/manual_token":
                    _json_response(self, 200, service.create_manual_token(payload))
                    return
                if path == "/core/user/update":
                    _json_response(self, 200, service.update_user_profile(payload))
                    return
                if path == "/core/user/avatar":
                    _json_response(self, 200, service.upload_user_avatar(payload))
                    return
                if path == "/core/chat/start":
                    _json_response(self, 200, service.start_conversation(payload))
                    return
                if path == "/core/chat/continue":
                    _json_response(self, 200, service.continue_conversation(payload))
                    return
                if path == "/core/chat/send":
                    _json_response(self, 200, service.send_chat(payload))
                    return
                if path == "/core/chat/cancel":
                    _json_response(self, 200, service.cancel_chat(payload))
                    return
                if path == "/core/chat/safety/decision":
                    _json_response(self, 200, service.submit_sensitive_review_decision(payload))
                    return
                if path == "/core/chat/ask/answer":
                    print("CORE_SERVER_DISPATCH_ASK_ANSWER", file=sys.stderr, flush=True)
                    _json_response(self, 200, service.submit_ask_answer(payload))
                    return
                if path == "/core/chat/computer_use/collaboration_decision":
                    _json_response(self, 200, service.submit_computer_use_collaboration_decision(payload))
                    return
                if path == "/core/chat/kconv":
                    _json_response(self, 200, service.get_conversation_kconv(payload))
                    return
                if path == "/core/chat/request_capture_records":
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_client_required"})
                        return
                    _json_response(self, 200, service.request_capture_records(payload))
                    return
                if path == "/core/chat/protected_reply":
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_client_required"})
                        return
                    _json_response(self, 200, service.protected_reply(payload))
                    return
                if path == "/core/chat/reply_continuation":
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_client_required"})
                        return
                    _json_response(self, 200, service.reply_continuation(payload))
                    return
                if path == "/core/chat/wait_notification/seal":
                    _json_response(self, 200, service.protected_wait_notification(payload, seal=True))
                    return
                if path == "/core/chat/wait_notification/wire":
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_client_required"})
                        return
                    _json_response(self, 200, service.wait_notification_wake_wires(payload))
                    return
                if path == "/core/chat/wait_notification/completion_key":
                    if self.headers.get("Origin") is not None:
                        _json_response(self, 403, {"ok": False, "error": "native_client_required"})
                        return
                    _json_response(self, 200, service.create_wait_completion_key(payload))
                    return
                if path == "/core/chat/wait_notification/open":
                    _json_response(self, 200, service.protected_wait_notification(payload, seal=False))
                    return
                if path == "/core/chat/subagent_view":
                    _json_response(self, 200, service.get_subagent_view(payload))
                    return
                if path == "/core/chat/executor_subagent_view":
                    _json_response(self, 200, service.get_executor_subagent_view(payload))
                    return
                if path == "/core/chat/access/decision":
                    _json_response(
                        self, 200, service.submit_conversation_access_decision(payload)
                    )
                    return
                if path == "/core/chat/access/titles_decision":
                    _json_response(
                        self, 200, service.submit_conversation_titles_decision(payload)
                    )
                    return
                if path == "/core/chat/mint_child_kconv":
                    _json_response(self, 200, service.mint_child_kconv(payload))
                    return
                if path == "/core/models/select":
                    _json_response(self, 200, service.set_model_config(payload))
                    return
                if path == "/core/models/allowlist":
                    _json_response(self, 200, service.set_model_allowlist(payload))
                    return
                if path == "/core/models/provider_allowlist":
                    _json_response(self, 200, service.set_provider_allowlist(payload))
                    return
                if path == "/core/models/specialist_config":
                    _json_response(self, 200, service.set_specialist_config(payload))
                    return
                if path == "/core/models/provider_key":
                    _json_response(self, 200, service.set_provider_key(payload))
                    return
                if path == "/core/models/provider_key/test":
                    _json_response(self, 200, service.test_provider_key(payload))
                    return
                if path == "/core/models/provider_models/refresh":
                    _json_response(self, 200, service.refresh_provider_models(payload))
                    return
                if path == "/core/executor/config":
                    _json_response(self, 200, service.set_executor_config(payload))
                    return
                if path == "/core/executor/offline":
                    _json_response(self, 200, service.set_executor_offline())
                    return
                if path == "/core/executor/command":
                    _json_response(self, 200, service.exec_workspace_command(payload))
                    return
                if path == "/core/executor/files/list":
                    _json_response(self, 200, service.list_workspace_files(payload))
                    return
                if path == "/core/executor/files/read":
                    _json_response(self, 200, service.read_workspace_text(payload))
                    return
                if path == "/core/executor/project/run-summary":
                    _json_response(self, 200, service.detect_project_run_summary(payload))
                    return
                if path == "/core/executor/skills/migrate":
                    _json_response(self, 200, service.migrate_executor_workspace_skills_legacy(payload))
                    return
                if path == "/core/executor/skills/resolve-uninstall":
                    _json_response(self, 200, service.resolve_skill_for_local_uninstall(payload))
                    return
                if path == "/core/executor/skills/sync":
                    _json_response(self, 200, service.sync_workspace_skills_now())
                    return
                if path == "/core/executor/skills/uninstall":
                    _json_response(self, 200, service.uninstall_skill_from_flops_workspace(payload))
                    return
                if path == "/core/runtime/shutdown-verified":
                    if (self.headers.get("Origin") or not isinstance(payload, dict)
                            or type(payload.get("pid")) is not int or payload["pid"] != os.getpid()
                            or payload.get("shutdown_token") != shutdown_token):
                        _json_response(self, 409, {"error": "Core identity changed; shutdown refused"})
                        return
                    if request_shutdown is None:
                        _json_response(self, 503, {"error": "Shutdown unavailable"})
                        return
                    _json_response(self, 200, {"ok": True})
                    request_shutdown()
                    return
                if path == "/core/runtime/shutdown":
                    _json_response(self, 200, {"ok": True, "message": "Runtime shutdown requested"})
                    if request_shutdown is not None:
                        request_shutdown()
                    return
                # Electron 主进程重启后推送新的浏览器反向通道地址。
                # bridge 端口是临时的、token 每次重随机，而 core 能活过 Electron；不推这一下，
                # 活着的 core 会一直拿着死地址撞墙（browser bridge unreachable）。
                if path == "/core/browser-bridge/update":
                    _json_response(self, 200, service.update_browser_bridge(payload))
                    return
                if path == "/core/computer-use-bridge/update":
                    _json_response(self, 200, service.update_computer_use_bridge(payload))
                    return
                if path == "/core/user/layout-preferences":
                    _json_response(self, 200, service.set_layout_preferences(payload))
                    return
                if path == "/core/drive/upload":
                    _json_response(self, 200, service.flowdrive_upload(payload))
                    return
                if path == "/core/drive/share":
                    _json_response(self, 200, service.flowdrive_set_share(payload))
                    return
                if path == "/core/drive/download":
                    _json_response(self, 200, service.flowdrive_download(payload))
                    return
                if path == "/core/skill-registry/install-to-executor":
                    _json_response(self, 200, service.proxy_skill_registry_install(payload))
                    return
                share_target = _executor_share_path(path)
                if share_target is not None and share_target[1] is None:
                    _json_response(
                        self, 200, service.proxy_local_executor_share_grant(share_target[0], payload)
                    )
                    return
                if path == "/core/skill-registry/uninstall-from-executor":
                    _json_response(self, 200, service.proxy_skill_registry_uninstall(payload))
                    return
                if path == "/core/agentf":
                    qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query or "")
                    file_param = (qs.get("file") or [""])[0].strip()
                    if not file_param:
                        _json_response(self, 400, {"ok": False, "error": "file query parameter is required"})
                        return
                    merged = dict(payload) if isinstance(payload, dict) else {}
                    merged["file"] = file_param
                    _json_response(self, 200, service.set_agentf(merged))
                    return
                if path == "/core/agent/profile":
                    _json_response(self, 200, service.set_agent_profile(payload))
                    return
                if path == "/core/agentf/agent-order":
                    _json_response(self, 200, service.set_agent_id_order(payload if isinstance(payload, dict) else {}))
                    return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except ConnectionError as exc:
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 502, {"ok": False, "error": f"Remote server connection interrupted: {exc}"})
            except Exception as exc:  # pragma: no cover
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def do_PUT(self) -> None:  # noqa: N802
            return self.do_POST()

        def do_DELETE(self) -> None:  # noqa: N802
            path = _normalize_api_path(urllib.parse.urlparse(self.path).path)
            try:
                share_target = _executor_share_path(path)
                if share_target is not None and share_target[1]:
                    _json_response(
                        self,
                        200,
                        service.proxy_local_executor_share_revoke(share_target[0], share_target[1]),
                    )
                    return
                if path.startswith("/core/chat/conversations/"):
                    # /core/chat/conversations/{id}/send_queue/{item_id}
                    inner = path[len("/core/chat/conversations/") :]
                    parts = [p for p in inner.split("/") if p]
                    if len(parts) >= 3 and parts[-2] == "send_queue":
                        _json_response(
                            self, 200, service.delete_send_queue_item(parts[0], parts[-1])
                        )
                        return
                if path.startswith("/core/chat/conversations/") and path != "/core/chat/conversations":
                    conv_id = path.split("/", 4)[-1]
                    if conv_id:
                        _json_response(self, 200, service.delete_conversation(conv_id))
                    else:
                        _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                    return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except ConnectionError as exc:
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 502, {"ok": False, "error": f"Remote server connection interrupted: {exc}"})
            except Exception as exc:  # pragma: no cover
                if getattr(self, "_response_started", False):
                    return
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
            return

    return RuntimeHandler


class FlopsRuntimeHTTPServer(ThreadingHTTPServer):
    """带端口独占语义的 HTTP server。

    ``allow_reuse_address``（即 SO_REUSEADDR）在两个平台上语义相反：

    * Unix：只放宽 TIME_WAIT 限制，**不允许**两个活着的 listener 共用同一端口。
      保留它，杀掉旧 core 后能立刻重新 bind（否则 restart 要干等几十秒）。
    * Windows：语义是"允许抢占已被别人绑定的端口"，两个 core 能同时"监听" 18300，
      连接随机落到其中一个——正是要根除的打架。故在 Windows 上关掉，
      让第二个实例老老实实 EADDRINUSE 失败。
    """

    allow_reuse_address = not sys.platform.startswith("win")
    daemon_threads = True


def run_server(host: str, port: int) -> None:
    # ── 单实例守卫：必须在 start_executor_presence_loop() 之前 ──────────────
    # device_id 存 ~/.flops-desktop，三种启动方式共用。旧实现先注册 executor 后 bind，
    # 第二个 core 会先用同一个 device_id 抢注册、再在 bind 时崩掉，这个窗口里远端派发的
    # 任务可能落到马上要死的那个实例上。
    existing = runtime_lock.detect_running_instance(host, port)
    if existing is not None:
        incumbent_port = existing.get("port") or port
        print(
            f"[runtime] 本机已有 core 在端口 {incumbent_port} 上运行："
            f"{runtime_lock.describe_instance(existing)}；本进程退出，不重复注册 executor。",
            file=sys.stderr,
        )
        print(
            "[runtime] 如需换成本进程接管，请先停掉它："
            "flops core stop（或桌面端设置页「停止 Core」）。",
            file=sys.stderr,
        )
        raise SystemExit(3)

    service = RuntimeService(store=SessionStore(SESSION_FILE), config_store=AppConfigStore(CONFIG_FILE))
    server_holder: Dict[str, ThreadingHTTPServer] = {}

    def _request_shutdown() -> None:
        server = server_holder.get("server")
        if server is None:
            return
        # shutdown() 会阻塞到 serve_forever 退出，故必须另起线程调用（不能在处理请求
        # 的那个线程里调，会自锁）。
        threading.Thread(target=server.shutdown, name="runtime-shutdown", daemon=True).start()

    identity = runtime_lock.runtime_identity(port)
    handler_cls = build_handler(service, request_shutdown=_request_shutdown, identity=identity)

    # bind 先于一切副作用：它才是跨进程的真正互斥点（守卫探测与 bind 之间存在竞态，
    # 两个 core 同时起来时靠这里分胜负）。
    try:
        server = FlopsRuntimeHTTPServer((host, port), handler_cls)
    except OSError as exc:
        occupant = runtime_lock.detect_running_instance(host, port)
        detail = f"：{runtime_lock.describe_instance(occupant)}" if occupant else ""
        print(
            f"[runtime] 端口 {host}:{port} 已被占用（{exc}），本进程退出{detail}。",
            file=sys.stderr,
        )
        raise SystemExit(3) from exc

    server_holder["server"] = server
    profile_identity = runtime_lock.write_lock(port)
    atexit.register(runtime_lock.release_lock)
    _install_signal_handlers(_request_shutdown)

    service.coding_agents.prepare_claude_bridge()
    service.start_executor_presence_loop()
    portfwd = _start_port_forwarding(service, port)
    desktop_gateway = None
    if service.network_preferences.effective:
        try:
            from .desktop_gateway import DesktopGateway
            desktop_gateway = DesktopGateway()
        except (OSError, ImportError) as exc:
            print(f"[runtime] Desktop gateway unavailable: {type(exc).__name__}", file=sys.stderr)
    coding_control = _start_coding_agent_control(service, desktop_gateway)
    service.coding_agents.install_profile_current = lambda: (
        coding_control is not None and coding_control.owns_endpoint()
        and runtime_lock.read_lock() == profile_identity
    )
    print(f"[runtime] HTTP server listening on http://{host}:{port}", file=sys.stderr)
    print(
        f"[runtime] pid={identity['pid']} launcher={identity['launcher']} "
        f"lock={runtime_lock.RUNTIME_LOCK_FILE}",
        file=sys.stderr,
    )
    print("[runtime] Executor will connect via WebSocket when the local profile is signed in.", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        # 后台任务（start_new_session=True）与 PTY（os.setsid()）都不在 core 的进程组里，
        # 杀进程组带不走它们——只有走到这里的 stop_executor_presence_loop() 才能清干净。
        # SIGTERM 之所以必须有 handler，就是为了让信号也能走到这一段（默认行为会直接
        # 终止进程，连 atexit 都不跑）。
        if coding_control is not None:
            coding_control.stop()
        if desktop_gateway is not None:
            desktop_gateway.stop()
        if portfwd is not None:
            portfwd[1].stop()
            portfwd[0].shutdown()
        service.stop_executor_presence_loop()
        try:
            service.set_executor_offline()
        except Exception:
            pass
        server.server_close()
        runtime_lock.release_lock()
        print("[runtime] 已停止（后台任务与终端会话已清理）。", file=sys.stderr)


def _start_coding_agent_control(service: RuntimeService, desktop_gateway=None):
    if sys.platform not in ("darwin", "win32", "linux"):
        return None
    from ...portfwd import ControlServer
    try:
        def dispatch(request):
            if request.get("op") == "desktop_network.gateway":
                if not service.network_preferences.effective:
                    return {"enabled": False}
                return desktop_gateway.descriptor() if desktop_gateway else {"enabled": True}
            return service.coding_agents.handle(request)

        control = ControlServer(None, SESSION_FILE.parent, namespace="coding-agents", dispatch=dispatch)
        if control.start():
            return control
        print(f"[runtime] Coding-agent control channel unavailable: {control.error}", file=sys.stderr)
    except OSError as exc:
        print(f"[runtime] Coding-agent control channel unavailable: {exc}", file=sys.stderr)
    return None


def _start_port_forwarding(service: RuntimeService, port: int) -> Optional[Tuple[Any, Any]]:
    """端口转发只经本机私有控制通道（命名管道 / Unix socket）驱动，不在本 HTTP API 上暴露。"""
    if os.environ.get("FLOPS_PORTFWD_DISABLE") == "1":
        return None
    try:
        from ...portfwd import ControlServer, PortForwardManager

        def _session() -> Optional[Dict[str, str]]:
            sess = service.store.load()
            if sess is None:
                return None
            device_id = sess.device_id or str(service.config_store.load().get("device_id") or "")
            return {"user_id": sess.user_id, "access_token": sess.access_token,
                    "device_id": device_id, "server_base_url": sess.server_base_url}

        manager = PortForwardManager(_session, core_port=port, config_file=str(CONFIG_FILE))
        service.set_portfwd_manager(manager)
        control = ControlServer(manager, SESSION_FILE.parent)
        if not control.start():
            print(f"[runtime] 端口转发控制通道不可用：{control.error}", file=sys.stderr)
        else:
            print(f"[runtime] 端口转发控制通道：{control.endpoint}", file=sys.stderr)
        return manager, control
    except Exception as exc:
        print(f"[runtime] 端口转发未启用：{type(exc).__name__}: {exc}", file=sys.stderr)
        return None


def _install_signal_handlers(request_shutdown: Callable[[], None]) -> None:
    """把 SIGTERM 等接到与 ``POST /core/runtime/shutdown`` 同一条优雅停机路径上。

    没有 handler 时 SIGTERM 会直接终止进程：``atexit`` 不跑、``bg_task_registry.shutdown()``
    不跑，于是 ``flops core stop`` 杀掉 core 后，它起的后台任务和 PTY 全部变成孤儿。
    收到第二次信号则直接硬退——留给"core 已经卡到连优雅停机都走不完"的情况，
    调用方随后升级到 SIGKILL 也不会再等。
    """
    state = {"tripped": False}

    def _handler(signum, _frame):  # noqa: ANN001
        if state["tripped"]:
            print(f"[runtime] 再次收到信号 {signum}，强制退出。", file=sys.stderr)
            os._exit(1)
        state["tripped"] = True
        print(f"[runtime] 收到信号 {signum}，开始优雅停机…", file=sys.stderr)
        request_shutdown()

    for name in ("SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, _handler)
        except (ValueError, OSError, RuntimeError):
            # 非主线程 / 平台不支持：忽略，退回默认行为
            continue


def parse_args() -> Tuple[str, int]:
    parser = argparse.ArgumentParser(description="Run Flops local runtime service")
    parser.add_argument("--host", default=DEFAULT_RUNTIME_HOST)
    parser.add_argument("--port", default=DEFAULT_RUNTIME_PORT, type=int)
    args = parser.parse_args()
    return args.host, args.port
