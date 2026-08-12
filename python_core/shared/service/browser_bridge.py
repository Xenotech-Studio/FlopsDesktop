"""内建浏览器反向通道客户端：executor(python_core) → Electron 主进程。

Electron 主进程起了一个只绑 127.0.0.1 的回环 HTTP 服务（临时端口 + 随机 token），
把 URL/token 通过环境变量传给本进程（spawn 时继承）：
  FLOPS_BROWSER_BRIDGE_URL   e.g. http://127.0.0.1:53017
  FLOPS_BROWSER_BRIDGE_TOKEN 32 字节 hex

**但环境变量只在 spawn 那一刻正确**。bridge 的端口是临时的、token 每次启动重随机，而 core
是 detached 起的、故意能活过 Electron（runtime.js 的 background 模式）。于是"只重启 Electron、
不关 core"会踩空：新 Electron 换了端口和 token，活着的 core 手里那份 env 还指向已经死掉的
旧端口，每条浏览器命令都以 `browser bridge unreachable` 收场；更糟的是 executor.browser 能力
仍在上报（env 非空 ≠ 通得到），路由照选这台机器，于是不是优雅降级而是次次撞墙。

因此这里有两层机制：
  1. **运行时覆盖**（update_bridge）：新 Electron 启动后经 core 的固定端口 18300 推送新地址，
     写进模块级变量。刻意**不写 os.environ** —— 那会被 core 派生的子进程继承出去，没必要。
     读取顺序：模块变量 > 环境变量。
  2. **真实探活**（bridge_health_ok）：给能力上报用，判据从"env 有没有值"改成"GET /health 通不通"，
     带短超时与结果缓存。命令前置门仍用廉价的 browser_bridge_available()，因为它们后面紧跟着
     真实调用，失败自然会如实报错，没必要每条命令多一次 HTTP。

agent 的 local_browser_* 工具调用最终落到这里，POST /exec 把命令打回主进程执行，
拿回结果。纯 stdlib（urllib），不引第三方依赖。
"""

from __future__ import annotations

import json
import os
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional, Tuple

# 运行时覆盖：(url, token)。整体重绑一个 tuple 而不是两个独立变量 —— 单次名字重绑在 CPython 下
# 是原子的，读侧一次载入就同时拿到配对的 url 与 token，不会读到"新 url + 旧 token"的撕裂组合。
_bridge_override: Optional[Tuple[str, str]] = None

# 探活结果缓存：(url, checked_at_monotonic, ok)。能力是随心跳反复上报的，不能每次都真发 HTTP。
# 缓存里带 url 是为了让 update_bridge 天然失效 —— 换了地址就是缓存未命中，不需要额外的清理动作。
_health_cache: Optional[Tuple[str, float, bool]] = None
_HEALTH_TTL_SECONDS = 8.0
_HEALTH_TIMEOUT_SECONDS = 0.5

# **绝不走代理**。bridge 是同机回环通道，而 urllib 默认会读 http_proxy/ALL_PROXY 环境变量 ——
# 从带代理的终端起 core（`yarn dev` 是常态），浏览器命令就会被发去代理端口，表现为莫名其妙的
# 连接错误或超时，且只在部分人的机器上复现。显式装一个空 ProxyHandler 把这条路堵死。
_opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def update_bridge(url: str, token: str) -> Dict[str, Any]:
    """接收主进程推送的新 bridge 地址（Electron 重启后调用）。

    传空 url/token 视为**撤销覆盖**，回落到环境变量——留这条路是为了让主进程在退出前能主动
    作废自己的地址，而不是留一个死端口让 core 一直撞。
    """
    global _bridge_override, _health_cache
    clean_url = (url or "").strip().rstrip("/")
    clean_token = (token or "").strip()
    if clean_url and clean_token:
        _bridge_override = (clean_url, clean_token)
    else:
        _bridge_override = None
    _health_cache = None
    return {"ok": True, "url": _bridge_url(), "source": "override" if _bridge_override else "env"}


def _bridge_url() -> str:
    override = _bridge_override
    if override:
        return override[0]
    return (os.environ.get("FLOPS_BROWSER_BRIDGE_URL") or "").strip().rstrip("/")


def _bridge_token() -> str:
    override = _bridge_override
    if override:
        return override[1]
    return (os.environ.get("FLOPS_BROWSER_BRIDGE_TOKEN") or "").strip()


def browser_bridge_available() -> bool:
    """当前进程**是否配置了**内建浏览器反向通道（廉价判断，不发请求）。

    注意语义：这只说明"有地址"，不说明"通得到"。用于命令前置门——后面紧跟着真实调用，
    连不上会如实报 unreachable。能力上报请用 bridge_health_ok()。
    """
    return bool(_bridge_url() and _bridge_token())


def bridge_health_ok(force: bool = False) -> bool:
    """反向通道**此刻是否真的通**（GET /health），带 TTL 缓存。

    给 executor.browser 能力上报用：陈旧地址必须如实报"没有浏览器能力"，否则路由会一直
    把这台机器当浏览器执行端选中，用户看到的是每条命令都失败而不是优雅降级。
    """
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
            ok = 200 <= resp.status < 300
    except Exception:  # noqa: BLE001 - 探活失败一律视为不可用，不区分原因
        ok = False

    # 失败结果同样入缓存：否则每次心跳都要付一次超时等待。TTL 短，恢复也能在数秒内被发现。
    _health_cache = (url, time.monotonic(), ok)
    return ok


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
    global _health_cache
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
        with _opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        return {"ok": False, "error": f"browser bridge HTTP {e.code}: {e.reason}"}
    except urllib.error.URLError as e:
        # 连不上 = 地址已陈旧（多半是只重启了 Electron）。作废探活缓存，让能力上报下一拍就
        # 如实降级，不必等 TTL 到期。
        _health_cache = None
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
