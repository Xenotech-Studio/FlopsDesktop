"""Core 单实例锁与自报身份（``~/.flops-desktop/runtime.pid``）。

为什么需要
==========
同一个 Core 可能由三种方式拉起，进程名各不相同：

* ``yarn dev``：``python3 python_core/runtime.py`` → ps 里叫 ``Python`` / ``python3``
* 发行版 / 开机启动：``flops-core`` 二进制
* CLI：``flops`` 拉起的 detached 子进程（二进制或源码，取决于 ``FLOPS_CLI_USE_RUNTIME_SOURCE``）

于是「按进程名找 core」注定漏：``pgrep -f flops-core`` 抓不到 dev core，
``pgrep -f runtime.py`` 抓不到发行版 core。停止方（Desktop 设置页 / ``flops core stop``）
需要一个跨启动方式都成立的定位手段，本模块提供两条：

1. ``/health`` 直接自报 ``pid`` / ``launcher``（见 ``runtime_identity``）——首选，跨平台零成本。
2. 本文件——``/health`` 都不通（core 卡死）时的兜底；再不行才退化到按端口扫 lsof/netstat。

另一个职责是**单实例守卫**。旧实现里 ``run_server`` 先 ``start_executor_presence_loop()``
后 bind，第二个 core 会先用同一个 device_id（存 ``~/.flops-desktop``，三种启动方式共用）
向远端注册成 executor，再在 bind 时 EADDRINUSE 崩掉——任务派发在这个窗口里会落到错的
实例上。``detect_running_instance`` 就是拿来在**注册 executor 之前**把重复实例挡回去的。
"""

from __future__ import annotations

import json
import os
import socket
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

from ..config.defaults import DEFAULT_RUNTIME_HOST, SESSION_DIR

RUNTIME_LOCK_FILE = SESSION_DIR / "runtime.pid"

#: 允许的启动方标识。spawn 方通过环境变量 ``FLOPS_CORE_LAUNCHER`` 注入，
#: 让停止方能在 UI / 日志里说清"我关掉的是谁起的 core"。
KNOWN_LAUNCHERS = (
    "desktop-dev",
    "desktop-packaged",
    "cli",
    "manual",
)

_LOCK_OWNER_PID: Optional[int] = None


def current_launcher() -> str:
    raw = (os.environ.get("FLOPS_CORE_LAUNCHER") or "").strip().lower()
    if raw in KNOWN_LAUNCHERS:
        return raw
    if raw:
        # 未知取值也保留（截断），比丢成 unknown 更利于排查
        return raw[:32]
    return "manual"


def launcher_display_name(launcher: str) -> str:
    return {
        "desktop-dev": "开发模式（yarn dev）",
        "desktop-packaged": "桌面端 / 开机启动",
        "cli": "命令行（flops）",
        "manual": "手动启动",
    }.get(str(launcher or "").strip(), str(launcher or "未知"))


def runtime_identity(port: int) -> Dict[str, Any]:
    """Core 自报身份。``/health`` 与锁文件共用同一份结构。"""
    from ..core_version import read_core_version_string

    try:
        core_version = read_core_version_string().strip() or None
    except Exception:
        core_version = None
    try:
        exe = os.path.realpath(sys.executable or "")
    except Exception:
        exe = str(sys.executable or "")
    return {
        "pid": os.getpid(),
        "ppid": os.getppid(),
        "port": int(port),
        "launcher": current_launcher(),
        "exe": exe,
        "argv": list(sys.argv[:4]),
        "frozen": bool(getattr(sys, "frozen", False)),
        "started_at": time.time(),
        "core_version": core_version,
    }


def pid_alive(pid: int) -> bool:
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return False
    if pid <= 0:
        return False
    if sys.platform.startswith("win"):
        # Windows 没有 signal 0；OpenProcess 的等价物用 tasklist 太贵，这里退化成
        # 「假定活着」，由调用方的 /health 探测兜底（活着才拦，探不通就当陈旧）。
        return True
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def read_lock() -> Optional[Dict[str, Any]]:
    try:
        raw = RUNTIME_LOCK_FILE.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None
    try:
        data = json.loads(raw or "{}")
    except (ValueError, TypeError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        data["pid"] = int(data.get("pid") or 0)
    except (TypeError, ValueError):
        return None
    if data["pid"] <= 0:
        return None
    return data


def write_lock(port: int) -> Dict[str, Any]:
    """bind 成功后调用：记录本进程身份，供停止方定位。"""
    global _LOCK_OWNER_PID
    info = runtime_identity(port)
    try:
        SESSION_DIR.mkdir(parents=True, exist_ok=True)
        tmp = RUNTIME_LOCK_FILE.with_suffix(".pid.tmp")
        tmp.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(str(tmp), str(RUNTIME_LOCK_FILE))
        _LOCK_OWNER_PID = info["pid"]
    except OSError as exc:
        # 锁文件只是兜底定位手段，写不了不该拦住 core 启动（/health 自报仍然有效）
        print(f"[runtime-lock] 写锁文件失败（忽略）：{exc}", file=sys.stderr)
    return info


def release_lock() -> None:
    """只删自己写的那份：避免把接班实例的锁文件误删。"""
    if _LOCK_OWNER_PID is None or _LOCK_OWNER_PID != os.getpid():
        return
    info = read_lock()
    if info is not None and int(info.get("pid") or 0) != os.getpid():
        return
    try:
        RUNTIME_LOCK_FILE.unlink()
    except OSError:
        pass


#: 探本机 core 必须绕开 http_proxy/ALL_PROXY：urllib 默认连 127.0.0.1 也走代理，
#: 于是设了代理的机器上「core 在不在」永远探成"不在"，启动方据此又拉起一个新实例——
#: 多实例打架的成因之一。
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def probe_health(host: str, port: int, timeout: float = 1.5) -> Optional[Dict[str, Any]]:
    """探 ``/health``。通了返回 payload（新版含 pid/launcher），不通返回 None。"""
    url = f"http://{host or '127.0.0.1'}:{int(port)}/health"
    try:
        req = urllib.request.Request(url=url, method="GET")
        with _LOCAL_OPENER.open(req, timeout=timeout) as resp:
            if resp.status != 200:
                return None
            body = resp.read().decode("utf-8") or "{}"
    except (urllib.error.URLError, OSError, ValueError):
        return None
    try:
        data = json.loads(body)
    except (ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def port_is_free(host: str, port: int) -> bool:
    """能不能独占 bind 上去。用于「强杀之后端口真的空出来了吗」的确认。"""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        if not sys.platform.startswith("win"):
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host or "127.0.0.1", int(port)))
        return True
    except OSError:
        return False
    finally:
        try:
            sock.close()
        except OSError:
            pass


def detect_running_instance(host: str, port: int) -> Optional[Dict[str, Any]]:
    """启动前的单实例守卫：已有 core 在跑就返回它的身份，否则 None。

    先探 ``/health``（权威：能应答就是真的在服务），再看锁文件（core 卡到不应答
    HTTP 时仍能报出 pid）。锁文件里的 pid 已经死了就当陈旧，直接忽略。
    """
    health = probe_health(host, port)
    if health is not None:
        info = dict(health)
        info.pop("ok", None)
        info["source"] = "health"
        return info

    info = read_lock()
    if info is None:
        return None
    if not pid_alive(int(info.get("pid") or 0)):
        return None
    if int(info.get("pid") or 0) == os.getpid():
        return None
    recorded_port = info.get("port")
    if type(recorded_port) is int and 0 < recorded_port < 65536 and recorded_port != port:
        # A different requested port does not make the profile independent.
        # Require a matching /health PID to avoid blocking on a stale marker
        # whose port or process has since been reused.
        for address in dict.fromkeys((host, DEFAULT_RUNTIME_HOST)):
            incumbent = probe_health(address, recorded_port)
            if incumbent is not None and incumbent.get("pid") == info["pid"]:
                return {**incumbent, "port": recorded_port, "source": "lock_file_health"}
    # pid 还活着但 HTTP 不应答：可能是 core 卡死，也可能是 pid 被系统复用给了别人。
    # 端口空着说明它已经不占端口了，放行（新实例能 bind 就是它说了算）。
    if port_is_free(host, port):
        return None
    info["source"] = "lock_file"
    return info


def describe_instance(info: Dict[str, Any]) -> str:
    if not isinstance(info, dict):
        return "未知实例"
    pid = info.get("pid")
    launcher = launcher_display_name(str(info.get("launcher") or ""))
    version = info.get("core_version") or "未知版本"
    if pid:
        return f"pid={pid}（{launcher}，core {version}）"
    return f"{launcher}（core {version}，未上报 pid；可能是旧版 core）"
