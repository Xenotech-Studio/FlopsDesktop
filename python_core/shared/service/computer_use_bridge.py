"""桌面控制（Computer Use）反向通道客户端：executor(python_core) → Electron 主进程。

与 browser_bridge.py 采用同一套回环 HTTP + 随机 32 字节 token + 运行时覆盖 + 真实探活机制：
  FLOPS_COMPUTER_USE_BRIDGE_URL   e.g. http://127.0.0.1:53120
  FLOPS_COMPUTER_USE_BRIDGE_TOKEN 32 字节 hex

为什么要经 Electron 主进程执行而不是在 python_core 里直接调 OS API：
  1. macOS TCC 责任归属（responsible identity）：FlopsDesktop 的权限引导授权给当前运行的
     Electron .app bundle；python_core 可能由 CLI 启动或 detached 跨 Electron 重启存活，
     不能假定其继承主应用 TCC。由 Electron 主进程进程内执行保证「校验权限的进程 == 执行操作的进程」。
  2. 用户授权边界与可见性：总开关、Windows UIPI/交互桌面探测、以及桌面顶部可见活动提示条与
     「立即停止」按钮全部由 Electron 主进程统一把关。

纯 stdlib（urllib），绝不走系统代理。
"""

from __future__ import annotations

import http.client
import json
import os
import re
import socket
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Set, Tuple

_bridge_override: Optional[Tuple[str, str]] = None
_health_cache: Optional[Tuple[str, float, Dict[str, Any]]] = None
_HEALTH_TTL_SECONDS = 8.0
_HEALTH_TIMEOUT_SECONDS = 0.5
_MAX_META_ID_LEN = 128
_MAX_RUN_ID_LEN = 256
_HEX32_LOWER_RE = re.compile(r"^[0-9a-f]{32}$")
_CTRL_CHAR_RE = re.compile(r"[\r\n\x00]")

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_active_exec_lock = threading.Lock()
_active_exec_conns: Dict[str, List[http.client.HTTPConnection]] = {}
_aborted_conn_ids: Set[int] = set()


def _force_close_http_conn(conn: http.client.HTTPConnection) -> None:
    try:
        sock = getattr(conn, "sock", None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass
    except Exception:  # noqa: BLE001
        pass
    try:
        conn.close()
    except Exception:  # noqa: BLE001
        pass


def abort_active_computer_use_call(task_id: str = "") -> int:
    """立即中断指定 task_id（或为空时全部）在途 /exec 回环请求，防止阻塞工作线程。"""
    tid = str(task_id or "").strip()
    to_close: List[http.client.HTTPConnection] = []
    with _active_exec_lock:
        if tid:
            conns = _active_exec_conns.get(tid)
            if conns:
                to_close.extend(conns)
        else:
            for conns in _active_exec_conns.values():
                to_close.extend(conns)
        for c in to_close:
            _aborted_conn_ids.add(id(c))
    for c in to_close:
        _force_close_http_conn(c)
    return len(to_close)


def _normalize_meta_id(raw: Any, *, max_len: int = _MAX_META_ID_LEN) -> str:
    if not isinstance(raw, str):
        return ""
    val = raw.strip()
    if not val or len(val) > max_len or _CTRL_CHAR_RE.search(val):
        return ""
    return val


def normalize_computer_use_run_id(raw: Any) -> str:
    return _normalize_meta_id(raw, max_len=_MAX_RUN_ID_LEN)


def normalize_computer_use_visual_id(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    if _HEX32_LOWER_RE.fullmatch(raw) is None:
        return ""
    return raw


def update_computer_use_bridge(url: str, token: str) -> Dict[str, Any]:
    """接收 Electron 主进程推送的新 Computer Use 反向通道地址。"""
    global _bridge_override, _health_cache
    clean_url = (url or "").strip().rstrip("/")
    clean_token = (token or "").strip()
    if clean_url and clean_token:
        _bridge_override = (clean_url, clean_token)
    else:
        _bridge_override = None
    _health_cache = None
    return {
        "ok": True,
        "url": _bridge_url(),
        "source": "override" if _bridge_override else "env",
    }


def _bridge_url() -> str:
    override = _bridge_override
    if override:
        return override[0]
    return (os.environ.get("FLOPS_COMPUTER_USE_BRIDGE_URL") or "").strip().rstrip("/")


def _bridge_token() -> str:
    override = _bridge_override
    if override:
        return override[1]
    return (os.environ.get("FLOPS_COMPUTER_USE_BRIDGE_TOKEN") or "").strip()


def computer_use_bridge_available() -> bool:
    return bool(_bridge_url() and _bridge_token())


def computer_use_bridge_health_info(force: bool = False) -> Dict[str, Any]:
    """GET /health 探活（带 8s TTL 缓存），返回桥连通性与独立窗口能力元数据。"""
    global _health_cache
    url = _bridge_url()
    if not url or not _bridge_token():
        return {"ok": False, "window_direct_ui_supported": False, "platform": ""}

    cached = _health_cache
    if not force and cached and cached[0] == url and (time.monotonic() - cached[1]) < _HEALTH_TTL_SECONDS:
        return dict(cached[2])

    info: Dict[str, Any] = {"ok": False, "window_direct_ui_supported": False, "platform": ""}
    try:
        req = urllib.request.Request(f"{url}/health", method="GET")
        with _opener.open(req, timeout=_HEALTH_TIMEOUT_SECONDS) as resp:
            if 200 <= resp.status < 300:
                body = json.loads(resp.read().decode("utf-8") or "{}")
                if isinstance(body, dict) and body.get("ok") and body.get("supported"):
                    info = {
                        "ok": True,
                        "window_direct_ui_supported": bool(body.get("window_direct_ui_supported")),
                        "platform": str(body.get("platform") or ""),
                    }
    except Exception:  # noqa: BLE001
        info = {"ok": False, "window_direct_ui_supported": False, "platform": ""}

    _health_cache = (url, time.monotonic(), info)
    return dict(info)


def computer_use_bridge_health_ok(force: bool = False) -> bool:
    """GET /health 探活（带 8s TTL 缓存），仅在桥真实可达且平台受支持时返回 True。"""
    return bool(computer_use_bridge_health_info(force=force).get("ok"))


def call_computer_use(
    command: str,
    args: Optional[Dict[str, Any]] = None,
    timeout: float = 30.0,
    task_id: str = "",
    conversation_id: str = "",
    user_id: str = "",
    run_id: str = "",
    computer_use_visual_id: str = "",
) -> Dict[str, Any]:
    """向 Electron 主进程发送一条 Computer Use 命令，返回结果 dict（含 ok 字段）。"""
    global _health_cache
    url = _bridge_url()
    token = _bridge_token()
    if not url or not token:
        return {
            "ok": False,
            "error_code": "computer_use_bridge_unavailable",
            "error": "桌面控制通道不可用（未在 FlopsDesktop 桌面端内运行）。",
        }

    req_payload: Dict[str, Any] = {"command": command, "args": args or {}}
    tid = str(task_id or "").strip()
    if tid:
        req_payload["task_id"] = tid
    cid = str(conversation_id or "").strip()
    uid = str(user_id or "").strip()
    if cid or uid:
        owner: Dict[str, str] = {}
        if uid:
            owner["account_id"] = uid
        if cid:
            owner["conversation_id"] = cid
        req_payload["session_owner"] = owner
    rid = normalize_computer_use_run_id(run_id)
    if rid:
        req_payload["run_id"] = rid
    vid = normalize_computer_use_visual_id(computer_use_visual_id)
    if vid:
        req_payload["computer_use_visual_id"] = vid
    body = json.dumps(req_payload).encode("utf-8")
    parsed_url = urllib.parse.urlsplit(f"{url}/exec")
    host = parsed_url.hostname or "127.0.0.1"
    port = parsed_url.port or (443 if parsed_url.scheme == "https" else 80)
    req_path = parsed_url.path or "/exec"
    if parsed_url.query:
        req_path = f"{req_path}?{parsed_url.query}"
    eff_timeout = max(0.5, float(timeout))
    conn_cls = http.client.HTTPSConnection if parsed_url.scheme == "https" else http.client.HTTPConnection
    conn = conn_cls(host, port, timeout=eff_timeout)
    conn_id = id(conn)
    reg_key = tid or f"__anon_{conn_id}"
    with _active_exec_lock:
        _active_exec_conns.setdefault(reg_key, []).append(conn)
    try:
        conn.request(
            "POST",
            req_path,
            body=body,
            headers={
                "Content-Type": "application/json",
                "Content-Length": str(len(body)),
                "X-Flops-Computer-Use-Token": token,
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        status = int(resp.status)
        reason = str(resp.reason or "")
        raw_bytes = resp.read()
        if status >= 400:
            return {"ok": False, "error": f"computer-use bridge HTTP {status}: {reason}"}
        raw = raw_bytes.decode("utf-8")
    except (TimeoutError, socket.timeout):
        with _active_exec_lock:
            was_aborted = conn_id in _aborted_conn_ids
        if was_aborted:
            return {
                "ok": False,
                "cancelled": True,
                "error_code": "cancelled",
                "error": "computer-use bridge call cancelled",
            }
        return {
            "ok": False,
            "error_code": "operation_timeout",
            "error": f"computer-use bridge timed out after {eff_timeout:.1f}s",
        }
    except OSError as e:
        with _active_exec_lock:
            was_aborted = conn_id in _aborted_conn_ids
        if was_aborted:
            return {
                "ok": False,
                "cancelled": True,
                "error_code": "cancelled",
                "error": "computer-use bridge call cancelled",
            }
        _health_cache = None
        return {"ok": False, "error": f"computer-use bridge unreachable: {e}"}
    except Exception as e:  # noqa: BLE001
        with _active_exec_lock:
            was_aborted = conn_id in _aborted_conn_ids
        if was_aborted:
            return {
                "ok": False,
                "cancelled": True,
                "error_code": "cancelled",
                "error": "computer-use bridge call cancelled",
            }
        return {"ok": False, "error": f"computer-use bridge error: {e}"}
    finally:
        with _active_exec_lock:
            bucket = _active_exec_conns.get(reg_key)
            if bucket:
                try:
                    bucket.remove(conn)
                except ValueError:
                    pass
                if not bucket:
                    _active_exec_conns.pop(reg_key, None)
            _aborted_conn_ids.discard(conn_id)
        _force_close_http_conn(conn)

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return {"ok": False, "error": "computer-use bridge returned invalid JSON"}

    if not isinstance(payload, dict):
        return {"ok": False, "error": "computer-use bridge returned unexpected payload"}
    if not payload.get("ok"):
        return {
            "ok": False,
            "error": payload.get("error") or "computer-use command failed",
            **({"error_code": payload["errorCode"]} if payload.get("errorCode") else {}),
        }
    result = payload.get("result")
    if isinstance(result, dict):
        if result.get("errorCode") and "error_code" not in result:
            result = {**result, "error_code": result["errorCode"]}
        return result
    return {"ok": True, "result": result}


def cancel_computer_use(
    task_id: str = "",
    reason: str = "cancelled",
    timeout: float = 3.0,
    conversation_id: str = "",
    user_id: str = "",
) -> Dict[str, Any]:
    """向 Electron 主进程发送取消/释放按键指令（POST /cancel）。"""
    url = _bridge_url()
    token = _bridge_token()
    if not url or not token:
        return {"ok": False, "error_code": "computer_use_bridge_unavailable"}

    cancel_payload: Dict[str, Any] = {"task_id": str(task_id or ""), "reason": str(reason or "cancelled")}
    cid = str(conversation_id or "").strip()
    uid = str(user_id or "").strip()
    if cid or uid:
        owner: Dict[str, str] = {}
        if uid:
            owner["account_id"] = uid
        if cid:
            owner["conversation_id"] = cid
        cancel_payload["session_owner"] = owner
    body = json.dumps(cancel_payload).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/cancel",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Flops-Computer-Use-Token": token,
        },
    )
    try:
        with _opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
        payload = json.loads(raw or "{}")
        if isinstance(payload, dict) and isinstance(payload.get("result"), dict):
            return payload["result"]
        return payload if isinstance(payload, dict) else {"ok": True}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"computer-use cancel failed: {e}"}


def clear_computer_use_visual(
    *,
    conversation_id: str = "",
    user_id: str = "",
    run_id: str = "",
    computer_use_visual_id: Any = "",
    reason: str = "",
    timeout: float = 5.0,
) -> Dict[str, Any]:
    """向 Electron 主进程发送 Computer Use 视觉清框指令（POST /visual-clear）。

    严格校验：仅 HTTP 200 且返回 {ok: true, result: {ok: true, cleared: bool}}
    （幂等 cleared=false 也视为成功）才返回 ok=True；任何异常或畸形响应均 fail-closed。
    """
    global _health_cache
    uid = _normalize_meta_id(user_id)
    cid = _normalize_meta_id(conversation_id)
    if not uid or not cid:
        return {"ok": False, "error_code": "invalid_session_owner"}

    rid = normalize_computer_use_run_id(run_id)
    if not rid:
        return {"ok": False, "error_code": "invalid_run_id"}

    vid = normalize_computer_use_visual_id(computer_use_visual_id)
    if not vid:
        return {"ok": False, "error_code": "invalid_computer_use_visual_id"}

    url = _bridge_url()
    token = _bridge_token()
    if not url or not token:
        return {"ok": False, "error_code": "computer_use_bridge_unavailable"}

    req_payload: Dict[str, Any] = {
        "session_owner": {
            "account_id": uid,
            "conversation_id": cid,
        },
        "run_id": rid,
        "computer_use_visual_id": vid,
    }
    clean_reason = _normalize_meta_id(reason)
    if clean_reason:
        req_payload["reason"] = clean_reason

    body = json.dumps(req_payload).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/visual-clear",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Flops-Computer-Use-Token": token,
        },
    )
    try:
        with _opener.open(req, timeout=timeout) as resp:
            status_code = getattr(resp, "status", None)
            if status_code is None:
                status_code = resp.getcode()
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return {"ok": False, "error_code": f"bridge_http_{e.code}"}
    except urllib.error.URLError:
        _health_cache = None
        return {"ok": False, "error_code": "bridge_unreachable"}
    except Exception:  # noqa: BLE001
        return {"ok": False, "error_code": "bridge_error"}

    if status_code != 200:
        return {"ok": False, "error_code": f"bridge_http_{status_code}"}

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return {"ok": False, "error_code": "bridge_invalid_json"}

    if not isinstance(payload, dict) or payload.get("ok") is not True:
        return {"ok": False, "error_code": "bridge_rejected"}

    result = payload.get("result")
    if not isinstance(result, dict) or result.get("ok") is not True:
        return {"ok": False, "error_code": "visual_clear_failed"}

    cleared = result.get("cleared")
    if not isinstance(cleared, bool):
        return {"ok": False, "error_code": "visual_clear_invalid_result"}

    return {"ok": True, "cleared": cleared}
