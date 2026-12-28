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

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional, Tuple

_bridge_override: Optional[Tuple[str, str]] = None
_health_cache: Optional[Tuple[str, float, bool]] = None
_HEALTH_TTL_SECONDS = 8.0
_HEALTH_TIMEOUT_SECONDS = 0.5

_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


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


def computer_use_bridge_health_ok(force: bool = False) -> bool:
    """GET /health 探活（带 8s TTL 缓存），仅在桥真实可达且平台受支持时返回 True。"""
    global _health_cache
    url = _bridge_url()
    if not url or not _bridge_token():
        return False

    cached = _health_cache
    if not force and cached and cached[0] == url and (time.monotonic() - cached[1]) < _HEALTH_TTL_SECONDS:
        return cached[2]

    ok = False
    try:
        req = urllib.request.Request(f"{url}/health", method="GET")
        with _opener.open(req, timeout=_HEALTH_TIMEOUT_SECONDS) as resp:
            if 200 <= resp.status < 300:
                body = json.loads(resp.read().decode("utf-8") or "{}")
                ok = bool(isinstance(body, dict) and body.get("ok") and body.get("supported"))
    except Exception:  # noqa: BLE001
        ok = False

    _health_cache = (url, time.monotonic(), ok)
    return ok


def call_computer_use(
    command: str,
    args: Optional[Dict[str, Any]] = None,
    timeout: float = 30.0,
    task_id: str = "",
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
    if task_id:
        req_payload["task_id"] = str(task_id)
    body = json.dumps(req_payload).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/exec",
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
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": f"computer-use bridge HTTP {e.code}: {e.reason}"}
    except urllib.error.URLError as e:
        _health_cache = None
        return {"ok": False, "error": f"computer-use bridge unreachable: {e.reason}"}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"computer-use bridge error: {e}"}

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


def cancel_computer_use(task_id: str = "", reason: str = "cancelled", timeout: float = 3.0) -> Dict[str, Any]:
    """向 Electron 主进程发送取消/释放按键指令（POST /cancel）。"""
    url = _bridge_url()
    token = _bridge_token()
    if not url or not token:
        return {"ok": False, "error_code": "computer_use_bridge_unavailable"}

    body = json.dumps({"task_id": str(task_id or ""), "reason": str(reason or "cancelled")}).encode("utf-8")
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
