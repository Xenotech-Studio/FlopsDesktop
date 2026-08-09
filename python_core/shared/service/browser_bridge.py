"""内建浏览器反向通道客户端：executor(python_core) → Electron 主进程。

Electron 主进程起了一个只绑 127.0.0.1 的回环 HTTP 服务（临时端口 + 随机 token），
把 URL/token 通过环境变量传给本进程（spawn 时继承）：
  FLOPS_BROWSER_BRIDGE_URL   e.g. http://127.0.0.1:53017
  FLOPS_BROWSER_BRIDGE_TOKEN 32 字节 hex

agent 的 local_browser_* 工具调用最终落到这里，POST /exec 把命令打回主进程执行，
拿回结果。纯 stdlib（urllib），不引第三方依赖。
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict


def _bridge_url() -> str:
    return (os.environ.get("FLOPS_BROWSER_BRIDGE_URL") or "").strip().rstrip("/")


def _bridge_token() -> str:
    return (os.environ.get("FLOPS_BROWSER_BRIDGE_TOKEN") or "").strip()


def browser_bridge_available() -> bool:
    """当前进程是否跑在带内建浏览器反向通道的 Electron 外壳里。"""
    return bool(_bridge_url() and _bridge_token())


def call_browser(
    command: str,
    args: Dict[str, Any] | None = None,
    timeout: float = 60.0,
    conversation_id: str = "",
    origin: str = "agent",
) -> Dict[str, Any]:
    """向主进程发一条浏览器命令，返回结果 dict（含 ok 字段）。

    成功：返回主进程 execCommand 的 result（其内含 ok=True 及各字段）。
    失败：返回 {"ok": False, "error": ...}，绝不抛异常给上层工具分发。

    conversation_id：Cobrowser 每会话独立标签组（Phase 3）；主进程据此把操作落到该对话的窗口组。
    origin：'agent'（默认，LLM 工具）| 'user'（跨机中继的远端用户输入）——供主进程 turn-taking 区分。
    """
    url = _bridge_url()
    token = _bridge_token()
    if not url or not token:
        return {"ok": False, "error": "browser bridge not available (not running inside FlopsDesktop shell)"}

    body = json.dumps(
        {
            "command": command,
            "args": args or {},
            "conversation_id": str(conversation_id or ""),
            "origin": "user" if str(origin) == "user" else "agent",
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        f"{url}/exec",
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Flops-Browser-Token": token,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": f"browser bridge HTTP {e.code}: {e.reason}"}
    except urllib.error.URLError as e:
        return {"ok": False, "error": f"browser bridge unreachable: {e.reason}"}
    except Exception as e:  # noqa: BLE001 - 工具分发层需要一个稳定的 dict 返回
        return {"ok": False, "error": f"browser bridge error: {e}"}

    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return {"ok": False, "error": "browser bridge returned invalid JSON"}

    if not isinstance(payload, dict):
        return {"ok": False, "error": "browser bridge returned unexpected payload"}
    if not payload.get("ok"):
        return {"ok": False, "error": payload.get("error") or "browser command failed"}
    result = payload.get("result")
    if isinstance(result, dict):
        return result
    return {"ok": True, "result": result}
