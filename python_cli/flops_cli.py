#!/usr/bin/env python3
"""Flops CLI entrypoint (talks to local python core runtime only).

与 GUI 一致：执行任意会访问 core 的子命令前，都会通过 ensure_runtime() 检测本机
core（默认 127.0.0.1:18300）是否就绪；若未运行则自动拉起。默认优先本机 flops-core 二进制，
再回退到 python_core/runtime.py。仅当设置环境变量 FLOPS_CLI_USE_RUNTIME_SOURCE=1 时（yarn cli 脚本会设）
才优先用当前解释器运行本仓库 runtime.py，便于与源码同步。

无命令行参数时进入对话模式：直接输入为聊天内容；以 `/core`、`/executer`、`/skills` 开头的行为系统指令（如 `/core status`、`/skills show`、`/skills search …`、`/skills install …`）。
若带参数启动则仍为一次性子命令（login / restart / stop / session / chat …）。
"""

from __future__ import annotations

import argparse
import getpass
import html
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
from urllib.parse import quote, urlencode, urlparse
from pathlib import Path
from typing import Any, Dict, Generator, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parents[1]
if not getattr(sys, "frozen", False) and str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from python_cli import coding_cli, install_agents, ports_cli

try:
    import readline  # noqa: F401 — 交互模式下启用行编辑与历史（若系统提供）
except ImportError:
    pass

try:
    from prompt_toolkit import PromptSession
    from prompt_toolkit.application.current import get_app
    from prompt_toolkit.formatted_text import HTML
    from prompt_toolkit.key_binding import KeyBindings
    from prompt_toolkit.keys import Keys

    _HAS_PROMPT_TOOLKIT = True
except ImportError:
    _HAS_PROMPT_TOOLKIT = False
    Keys = None  # type: ignore[assignment,misc]

RUNTIME_BASE_URL = os.environ.get("FLOPS_RUNTIME_URL", "http://127.0.0.1:18300").rstrip("/")
DEFAULT_SERVER_URL = "https://flops.xenotech.studio/"
RUNTIME_SCRIPT = ROOT_DIR / "python_core" / "runtime.py"
# 源码态:cli_version.txt 在 FlopsDesktop 根目录(ROOT_DIR)。
# PyInstaller bundled 态:__file__ 的相对位置已被打散,只有 sys._MEIPASS 才指
# 向解压后真实根;build-cli.js 把 cli_version.txt 放到 _MEIPASS 顶层。
# 不区分场景的话 bundled 下 fallback "0.0.0" → server min-version gate 拒入。
CLI_VERSION_TXT = ROOT_DIR / "cli_version.txt"


def _bundled_resource_root() -> Path | None:
    base = getattr(sys, "_MEIPASS", None)
    if base:
        return Path(base)
    return None


def _local_cli_version() -> str:
    env = (os.environ.get("FLOPS_CLI_VERSION") or "").strip()
    if env:
        return env
    # bundled 优先:PyInstaller --add-data 把 cli_version.txt 放在 _MEIPASS 顶层
    bundled_root = _bundled_resource_root()
    if bundled_root is not None:
        try:
            v = (bundled_root / "cli_version.txt").read_text(encoding="utf-8").strip()
            if v:
                return v
        except OSError:
            pass
    # 源码态 fallback:从 ROOT_DIR 读
    try:
        return (CLI_VERSION_TXT.read_text(encoding="utf-8") or "").strip() or "0.0.0"
    except OSError:
        return "0.0.0"


def _expected_core_version() -> str:
    """CLI 包构建时同包 core 版本(scripts/build-cli.js 把 python_core/version.txt
    复制为 expected_core_version.txt 嵌进 cli bundle)。本机 core 与此不一致 →
    新版 cli 启动时认为该重启 core(若 executor 后台无任务)。源码态从同仓
    python_core/version.txt 读取。"""
    bundled_root = _bundled_resource_root()
    if bundled_root is not None:
        try:
            v = (bundled_root / "expected_core_version.txt").read_text(encoding="utf-8").strip()
            if v:
                return v
        except OSError:
            pass
    src_core_ver = ROOT_DIR / "python_core" / "version.txt"
    try:
        return (src_core_ver.read_text(encoding="utf-8") or "").strip()
    except OSError:
        return ""


def _current_cli_variant() -> str:
    """与 scripts/build-cli-upload.js 推断同款:linux-x64 / darwin-arm64 / windows-x64 ...

    注意 macOS 的 variant 名是 ``darwin-*``——服务端 ``CLI_VARIANTS`` 只认这套
    （``macos-*`` 会被判非法并回 400），别写成 macos。
    """
    import platform as _plat
    osname = (_plat.system() or "").lower()
    if osname in ("darwin", "macos"):
        osname = "darwin"
    elif osname.startswith("linux"):
        osname = "linux"
    elif osname.startswith("win"):
        osname = "windows"
    arch = (_plat.machine() or "").lower()
    if arch in ("x86_64", "amd64"):
        arch = "x64"
    elif arch in ("aarch64", "arm64"):
        arch = "arm64"
    return f"{osname}-{arch}"


def _fetch_latest_cli_meta(timeout: float = 5.0) -> Optional[Dict[str, Any]]:
    """拉 server /api/cli/meta/<variant>,返回 {version, variant, ...};失败 None。"""
    server = (os.environ.get("FLOPS_SERVER_URL") or "").strip().rstrip("/") or DEFAULT_SERVER_URL.rstrip("/")
    variant = _current_cli_variant()
    url = f"{server}/api/cli/meta/{variant}"
    try:
        if server == DEFAULT_SERVER_URL.rstrip("/"):
            data = _request(f"/core/releases/cli/meta?variant={quote(variant)}", timeout=timeout)
        else:
            with _business_open(urllib.request.Request(url), timeout=timeout) as resp:
                data = json.load(resp)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _fetch_current_user_label() -> Optional[str]:
    """问 core /core/auth/session 拿当前登录的 user_id;未登录或失败返 None。
    供启动 banner 显示"我现在是谁",防 cli 被别的账号 session 占着没看见。"""
    try:
        data = _request("/core/auth/session", method="GET", timeout=5)
    except (urllib.error.HTTPError, OSError, ValueError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict) or data.get("ok") is not True:
        return None
    session = data.get("session")
    if not isinstance(session, dict):
        return None
    uid = str(session.get("user_id") or "").strip()
    return uid or None


def _semver_tuple(v: str) -> tuple:
    parts: list[int] = []
    for s in (v or "").strip().split("."):
        try:
            parts.append(int(s))
        except ValueError:
            parts.append(0)
    return tuple(parts) if parts else (0,)


def _print_cli_version_hint_if_outdated() -> None:
    """启动时打 server 的 /api/client/compatibility 比较 cli 版本——过低就提示一行升级。
    不阻断 CLI；网络异常 / 字段缺失全部静默退化。"""
    try:
        req = urllib.request.Request(
            RUNTIME_BASE_URL + "/core/releases/cli/compatibility",
            headers={"X-Client-Version": _local_cli_version()},
        )
        with _LOCAL_OPENER.open(req, timeout=5.5) as resp:
            data = json.load(resp)
    except Exception:
        return
    table = (data or {}).get("min_supported_versions") or {}
    minimum = str(table.get("cli") or "0.0.0").strip() or "0.0.0"
    if minimum == "0.0.0":
        return
    local = _local_cli_version()
    if _semver_tuple(local) >= _semver_tuple(minimum):
        return
    msg = (
        f"\n[Flops CLI] 当前版本 {local} 已不再受服务器支持（要求 ≥ {minimum}）。"
        f"\n             请到 {DEFAULT_SERVER_URL} 下载页查看升级命令。\n"
    )
    try:
        sys.stderr.write(msg)
    except Exception:
        pass


def _runtime_binary_names() -> list[str]:
    if sys.platform.startswith("win"):
        return ["flops-core.exe", "flops-runtime.exe"]
    return ["flops-core", "flops-runtime"]


def _runtime_binary_candidates() -> list[Path]:
    names = _runtime_binary_names()
    candidates: list[Path] = []
    current_dir = Path(__file__).resolve().parent
    executable_dir = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else current_dir

    for name in names:
        candidates.append(executable_dir / name)
        candidates.append(executable_dir / "flops-core" / name)
        candidates.append(executable_dir.parent / "flops-core" / name)
        candidates.append(executable_dir.parent / "runtime" / "flops-core" / name)
    for name in names:
        candidates.append(ROOT_DIR / "build" / "runtime" / sys.platform / name)
        candidates.append(ROOT_DIR / "build" / "runtime" / sys.platform / "flops-core" / name)
    for name in names:
        candidates.append(ROOT_DIR / "build" / "runtime" / name)
        candidates.append(ROOT_DIR / "build" / "runtime" / "flops-core" / name)

    # Deduplicate by resolved string path while preserving order.
    seen = set()
    deduped: list[Path] = []
    for candidate in candidates:
        key = str(candidate)
        if key in seen:
            continue
        seen.add(key)
        deduped.append(candidate)
    return deduped


def _locate_runtime_binary() -> Optional[Path]:
    for candidate in _runtime_binary_candidates():
        if candidate.exists() and candidate.is_file():
            return candidate
    return None


from python_core.shared.tls import DynamicHTTPSHandler, create_ssl_context

#: 打本机 core 一律绕开 http_proxy/ALL_PROXY。urllib 默认连 127.0.0.1 也走代理，
#: 于是设了代理的机器上 _runtime_healthy() 恒为 False：CLI 认定"本机没有 core"，
#: 再拉起一个 —— 多实例打架的成因之一。只对本机连接生效，打远端服务器仍走代理。
_LOCAL_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}), DynamicHTTPSHandler())
_NETWORK_POLICY = None


def _load_network_policy() -> dict:
    global _NETWORK_POLICY
    if urlparse(RUNTIME_BASE_URL).hostname not in ("127.0.0.1", "localhost", "::1"):
        raise RuntimeError("Network preferences require a loopback Core endpoint")
    if _NETWORK_POLICY is None:
        value = _request("/core/network/preferences", timeout=3)
        if value.get("version") != 1 or type(value.get("core_effective")) is not bool or value.get("error"):
            raise RuntimeError("Core network preferences unavailable or unsupported; start/update Core first")
        _NETWORK_POLICY = value
    return _NETWORK_POLICY


def _business_open(request, *, timeout=90):
    policy = _load_network_policy()
    if policy["core_effective"]:
        return _LOCAL_OPENER.open(request, timeout=timeout)
    return urllib.request.urlopen(request, timeout=timeout, context=create_ssl_context())


def run_network(action: str) -> int:
    # Explicit settings commands do not auto-start a stopped Core.
    try:
        if action == "status":
            _load_network_policy()
            value = _request("/core/network/preferences", timeout=3)
        else:
            _load_network_policy()
            value = _request("/core/network/preferences", method="POST",
                             payload={"force_direct": action == "on"}, timeout=3)
        print(json.dumps({**value, "cli_effective": (_NETWORK_POLICY or {}).get("core_effective")}, ensure_ascii=False))
        print("保存不改变现存连接；重启 Core、桌面程序和交互 CLI 后完全生效。")
        return 0
    except Exception as exc:
        print(f"网络设置不可用：{exc}。请显式启动或升级 Core。", file=sys.stderr)
        return 1



def _request(
    path: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
    timeout: float = 120,
) -> Dict[str, Any]:
    # Local Core management (health/identity, shutdown) must work against an older
    # Core that predates network preferences, or `flops stop` could never stop it.
    if path != "/health" and not path.startswith(("/core/network/", "/core/runtime/", "/core/executor/offline")):
        _load_network_policy()
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")

    req = urllib.request.Request(
        url=f"{RUNTIME_BASE_URL}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    with _LOCAL_OPENER.open(req, timeout=timeout) as resp:
        raw = resp.read().decode("utf-8")
    return json.loads(raw) if raw else {}


def fetch_core_runtime_info(timeout: int = 25) -> Dict[str, Any]:
    """拉取本机 runtime 状态。与 Electron `bridge/runtimeClient.js` 一致：优先 GET /core/runtime/info，404 时回退 GET /v1/runtime/info（旧版 Core 仅注册 v1）。"""
    try:
        return _request("/core/runtime/info", timeout=timeout)
    except urllib.error.HTTPError as exc:
        if exc.code != 404:
            raise
        return _request("/v1/runtime/info", timeout=timeout)


def _runtime_healthy() -> bool:
    try:
        req = urllib.request.Request(url=f"{RUNTIME_BASE_URL}/health", method="GET")
        with _LOCAL_OPENER.open(req, timeout=1) as resp:
            return resp.status == 200
    except Exception:
        return False


def _env_truthy(name: str) -> bool:
    v = (os.environ.get(name) or "").strip().lower()
    return v in ("1", "true", "yes", "on")


# 启动 Core 时不传入父进程里可能存在的桌面/CLI 版本类变量（Core 只读 python_core/version.txt）
_CORE_SPAWN_STRIP_ENV = frozenset(
    {
        "FLOPDESKTOP_CORE_VERSION",
        "FLOPS_DESKTOP_VERSION",
        "FLOPS_GUI_VERSION",
        "FLOPS_APP_VERSION",
        "FLOPS_CLI_VERSION",
        "npm_package_version",
    }
)


def _env_for_core_spawn() -> dict:
    env = {k: v for k, v in os.environ.items() if k not in _CORE_SPAWN_STRIP_ENV}
    # 让 core 在 /health 与锁文件里自报"我是 CLI 起的"。三种启动方式进程名各不相同，
    # 停止方（桌面端设置页 / flops core stop）靠这个字段才能说清关掉的是谁。
    env["FLOPS_CORE_LAUNCHER"] = "cli"
    return env


def _spawn_runtime_subprocess() -> None:
    """后台启动 core。yarn cli 设 FLOPS_CLI_USE_RUNTIME_SOURCE=1 时优先 runtime.py；否则优先二进制。"""
    prefer_source = _env_truthy("FLOPS_CLI_USE_RUNTIME_SOURCE") and RUNTIME_SCRIPT.is_file()
    if prefer_source:
        python_cmd = sys.executable or ("python" if sys.platform.startswith("win") else "python3")
        launch_cmd = [python_cmd, str(RUNTIME_SCRIPT)]
    else:
        runtime_binary = _locate_runtime_binary()
        if runtime_binary:
            launch_cmd = [str(runtime_binary)]
        else:
            python_cmd = sys.executable or ("python" if sys.platform.startswith("win") else "python3")
            launch_cmd = [python_cmd, str(RUNTIME_SCRIPT)]

    kwargs: dict = {
        "cwd": str(ROOT_DIR),
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
        "stdin": subprocess.DEVNULL,
        "env": _env_for_core_spawn(),
    }
    if sys.platform.startswith("win"):
        kwargs["creationflags"] = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True

    subprocess.Popen(launch_cmd, **kwargs)  # noqa: S603


def ensure_runtime() -> None:
    """保证本机 core 已监听 RUNTIME_BASE_URL；不在则后台启动。"""
    if _runtime_healthy():
        return

    _spawn_runtime_subprocess()

    for _ in range(30):
        if _runtime_healthy():
            return
        time.sleep(0.2)

    raise RuntimeError("Python core runtime did not start in time")


def _parse_runtime_port() -> int:
    from urllib.parse import urlparse

    u = urlparse(RUNTIME_BASE_URL)
    if u.port is not None:
        return int(u.port)
    return 443 if (u.scheme or "").lower() == "https" else 80


def _get_listener_pids_on_port(port: int) -> List[int]:
    """尽量解析监听 TCP port 的 PID（不依赖 core 配合）。Unix：lsof / ss / fuser；Windows：netstat。"""
    pids: set[int] = set()
    if sys.platform.startswith("win"):
        try:
            out = subprocess.check_output(
                ["netstat", "-ano"],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=15,
            )
        except (subprocess.CalledProcessError, FileNotFoundError, OSError):
            return []
        for line in out.splitlines():
            if "LISTENING" not in line:
                continue
            parts = line.split()
            if len(parts) < 5:
                continue
            local = parts[1]
            if not (local.endswith(f":{port}") or local.endswith(f"]:{port}")):
                continue
            try:
                pids.add(int(parts[-1]))
            except ValueError:
                continue
        return sorted(pids)

    for cmd in (
        ["lsof", "-nP", "-i", f"TCP:{port}", "-sTCP:LISTEN", "-t"],
        ["lsof", "-i", f"TCP:{port}", "-sTCP:LISTEN", "-t"],
    ):
        try:
            out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, text=True, timeout=15)
        except (subprocess.CalledProcessError, FileNotFoundError, OSError):
            continue
        for line in out.strip().splitlines():
            s = line.strip()
            if s.isdigit():
                pids.add(int(s))
        if pids:
            return sorted(pids)

    try:
        out = subprocess.check_output(
            ["ss", "-lntp", f"sport = :{port}"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=15,
        )
        for m in re.finditer(r"pid=(\d+)", out):
            pids.add(int(m.group(1)))
    except (subprocess.CalledProcessError, FileNotFoundError, OSError):
        pass

    if not pids:
        try:
            out = subprocess.check_output(
                ["fuser", f"{port}/tcp"],
                stderr=subprocess.STDOUT,
                text=True,
                timeout=15,
            )
            # 形如 "18300/tcp:            1234  5678"，勿把行首端口当 PID
            m = re.search(r":\s*(.+)", out)
            if m:
                for tok in re.split(r"\s+", m.group(1).strip()):
                    if tok.isdigit():
                        pids.add(int(tok))
        except (subprocess.CalledProcessError, FileNotFoundError, OSError):
            pass

    return sorted(pids)


def _pid_is_zombie(pid: int) -> bool:
    if sys.platform.startswith("win"):
        return False
    try:
        out = subprocess.check_output(
            ["ps", "-o", "state=", "-p", str(pid)],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=5,
        )
    except (subprocess.CalledProcessError, FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return False
    return out.strip().upper().startswith("Z")


def _reap_if_child(pid: int) -> None:
    """目标若是本进程的子进程就回收它。

    交互模式下 CLI 会亲手 spawn core（``_spawn_runtime_subprocess`` 用 Popen 且从不
    wait），随后同一个会话里执行 ``/core restart`` 杀掉它 —— 不回收就会留下僵尸。
    """
    try:
        os.waitpid(pid, os.WNOHANG)
    except (ChildProcessError, OSError):
        pass


def _pid_exists_windows(pid: int) -> bool:
    """Windows 上判进程是否还在。

    不能用 ``os.kill(pid, 0)``：Windows 的 sig=0 是 ``CTRL_C_EVENT`` 而非"仅探测"——
    对不存在的 pid 抛 ``OSError``(WinError 87 参数错误，不是 ``ProcessLookupError``)，
    对存在的还会给它所在的控制台进程组投一个 Ctrl+C（CLI 用 CREATE_NEW_PROCESS_GROUP
    起的 core 正是组长）。前者会让"杀完确认"循环里的 ``os.kill`` 未捕获抛出、直接崩掉
    stop/restart；后者是误伤。改问 ``tasklist``，与 ``main/coreProcess.js`` 的
    ``pidAlive`` 同一判据。"""
    if pid <= 0:
        return False
    try:
        out = subprocess.check_output(
            ["tasklist", "/FI", f"PID eq {pid}", "/NH", "/FO", "CSV"],
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=15,
        )
    except (subprocess.SubprocessError, OSError):
        # 探不了就当活着：调用方随后会用端口是否空出来做最终判定（同 coreProcess.js）
        return True
    # 命中时 CSV 第二列是被引号包起来的 pid（如 "python.exe","1234",...）；
    # 未命中时 tasklist 打 "INFO: No tasks..."，不含该串。
    return f'"{pid}"' in out


def _pid_exists(pid: int) -> bool:
    if sys.platform.startswith("win"):
        return _pid_exists_windows(pid)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    # 僵尸进程已经死了，但在被父进程回收前 os.kill(pid, 0) 依然成功。若不识别，
    # "杀完确认"这一步会把已死的 core 判成"仍未退出"，报一个假失败。
    # 顺序要紧：先判再回收 —— 回收之后进程彻底消失，就再也看不出它曾是僵尸。
    if _pid_is_zombie(pid):
        _reap_if_child(pid)
        return False
    return True


def _signal_pid(pid: int, sig: int) -> None:
    try:
        os.kill(pid, sig)
    except ProcessLookupError:
        pass
    except PermissionError:
        print(f"[core] 无权限向 PID {pid} 发信号", file=sys.stderr)


def _kill_pid_hard(pid: int) -> None:
    if sys.platform.startswith("win"):
        subprocess.run(
            # /T 连子进程一起收：Windows 没有 SIGTERM，core 的优雅清理指望不上
            ["taskkill", "/F", "/T", "/PID", str(pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=20,
            check=False,
        )
    else:
        _signal_pid(pid, signal.SIGKILL)


# ── 定位本机 core ────────────────────────────────────────────────────────────
#
# 三种启动方式进程名各不相同（yarn dev 的 Python / 发行版 flops-core / CLI 拉起的
# 二者之一），按名字找注定漏。线索按可靠性取三条：/health 自报 → 锁文件 → 端口扫。

CORE_LOCK_FILE = Path.home() / ".flops-desktop" / "runtime.pid"

_LAUNCHER_LABELS = {
    "desktop-dev": "开发模式（yarn dev）",
    "desktop-packaged": "桌面端 / 开机启动",
    "cli": "命令行（flops）",
    "manual": "手动启动",
}


def _describe_core(info: Dict[str, Any]) -> str:
    if not isinstance(info, dict) or not info.get("pid"):
        return "未知实例"
    launcher = _LAUNCHER_LABELS.get(str(info.get("launcher") or ""), str(info.get("launcher") or "未知来源"))
    version = info.get("core_version") or "版本未知"
    return f"pid={info['pid']}（{launcher}，core {version}）"


def _read_core_lock_file() -> Optional[Dict[str, Any]]:
    try:
        data = json.loads(CORE_LOCK_FILE.read_text(encoding="utf-8") or "{}")
    except (OSError, ValueError, UnicodeDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    try:
        pid = int(data.get("pid") or 0)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return None
    data["pid"] = pid
    return data


def _fetch_core_identity() -> Optional[Dict[str, Any]]:
    """/health 自报的身份。新版含 pid/launcher；旧版只有 {"ok": true}。"""
    try:
        data = _request("/health", timeout=3)
    except (OSError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
        return None
    return data if isinstance(data, dict) else None


def _resolve_core_pids(port: int) -> List[Dict[str, Any]]:
    me = os.getpid()
    found: Dict[int, Dict[str, Any]] = {}

    def add(pid: Any, info: Dict[str, Any]) -> None:
        try:
            n = int(pid)
        except (TypeError, ValueError):
            return
        if n <= 0 or n == me or n in found:
            return
        found[n] = {**info, "pid": n}

    identity = _fetch_core_identity()
    if identity and identity.get("pid"):
        add(identity["pid"], {**identity, "source": "health"})

    lock = _read_core_lock_file()
    if lock and _pid_exists(lock["pid"]):
        add(lock["pid"], {**lock, "source": "lock_file"})

    for pid in _get_listener_pids_on_port(port):
        add(pid, {"source": "port_scan"})

    return list(found.values())


def _request_core_shutdown() -> bool:
    """请 core 自己优雅退出。

    这一步不能省：后台任务用 start_new_session=True 起、PTY 用 os.setsid()，
    都不在 core 的进程组里，外部杀进程组带不走它们；只有 core 自己的
    bg_task_registry.shutdown() / terminal shutdown 能收干净。
    """
    try:
        _request("/core/runtime/shutdown", method="POST", payload={}, timeout=5)
        return True
    except urllib.error.HTTPError as exc:
        # 旧版 core 只注册 /v1/*
        if exc.code == 404:
            try:
                _request("/v1/runtime/shutdown", method="POST", payload={}, timeout=5)
                return True
            except (OSError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
                return False
        return False
    except (OSError, ValueError, json.JSONDecodeError):
        return False


def _wait_until(predicate, timeout: float, interval: float = 0.15) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return predicate()


def _terminate_core_processes(targets: List[Dict[str, Any]], label: str) -> None:
    """SIGTERM → 等 → SIGKILL。先 SIGTERM 是为了让 core 跑完自己的清理。"""
    pids = [int(t["pid"]) for t in targets]
    if not pids:
        return
    print(f"[{label}] 结束进程: {', '.join(_describe_core(t) for t in targets)}", file=sys.stderr)
    for pid in pids:
        if sys.platform.startswith("win"):
            _kill_pid_hard(pid)
        else:
            _signal_pid(pid, signal.SIGTERM)

    _wait_until(lambda: not [p for p in pids if _pid_exists(p)], timeout=8.0)
    alive = [p for p in pids if _pid_exists(p)]
    if alive:
        print(f"[{label}] 仍在运行，强制结束: {alive}", file=sys.stderr)
        for pid in alive:
            _kill_pid_hard(pid)
        _wait_until(lambda: not [p for p in pids if _pid_exists(p)], timeout=3.0)


def _stop_local_core(label: str) -> int:
    """停掉本机 core：定位 → 协作式 → 强杀。返回 0 表示端口已空出来。

    与桌面端 main/runtime.js 的 stopCoreServiceFromUi 同一套语义，务必同步演进。
    """
    port = _parse_runtime_port()
    was_healthy = _runtime_healthy()
    targets = _resolve_core_pids(port)

    if not was_healthy and not targets:
        print(f"[{label}] 端口 {port} 上无监听进程，本机 core 已处于停止状态。", file=sys.stderr)
        return 0

    if was_healthy:
        print(
            f"[{label}] 请求 core 优雅停机（清理后台任务与终端会话）"
            + (f"：{_describe_core(targets[0])}" if targets else ""),
            file=sys.stderr,
        )
        if _request_core_shutdown():
            if _wait_until(lambda: not _runtime_healthy(), timeout=8.0):
                # 端口空出来（server_close）与进程退出之间隔着一段清理，先给它走完；
                # 真卡在清理里不退的才动手 —— 留着会挡住下次启动的单实例守卫。
                pids = [int(t["pid"]) for t in targets]
                _wait_until(lambda: not [p for p in pids if _pid_exists(p)], timeout=5.0)
                lingering = [t for t in targets if _pid_exists(int(t["pid"]))]
                if lingering:
                    print(f"[{label}] 端口已释放但进程仍在，补一刀。", file=sys.stderr)
                    _terminate_core_processes(lingering, label)
                print(f"[{label}] 本机 core 已优雅停止。", file=sys.stderr)
                return 0
        print(f"[{label}] 优雅停机未在超时内完成，改为强制结束。", file=sys.stderr)

    if not targets:
        print(
            f"[{label}] core 仍在响应，但无法解析占用端口 {port} 的进程。"
            " 请安装 lsof（macOS/Linux）或确保可用 ss/fuser（Linux），"
            "或手动结束监听该端口的进程后再执行。",
            file=sys.stderr,
        )
        return 1

    _terminate_core_processes(targets, label)

    if not _wait_until(lambda: not _runtime_healthy(), timeout=8.0):
        print(f"[{label}] 旧进程仍未退出，请手动检查后重试。", file=sys.stderr)
        return 1
    return 0


def run_core_restart() -> int:
    """停掉本机 core（协作式优先，超时强杀）并重新拉起 runtime。"""
    if _stop_local_core("restart") != 0:
        return 1

    try:
        ensure_runtime()
    except RuntimeError as exc:
        print(f"[restart] 启动失败: {exc}", file=sys.stderr)
        return 1
    # 重启完顺手探一下新 core 版本,确认确实换上了(0.1.0 新增):
    # 不论是手动 /core restart 还是版本不匹配触发的静默 restart,反馈都更明确。
    try:
        ri = fetch_core_runtime_info(timeout=10)
        new_ver = _extract_core_version_for_display(ri) or "（未上报）"
        print(f"[restart] 本机 core 已重新启动,当前版本 {new_ver}。", file=sys.stderr)
    except (OSError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
        print("[restart] 本机 core 已重新启动(版本探测失败)。", file=sys.stderr)
    return 0


def run_core_stop() -> int:
    """停掉本机 core，不重新拉起（便于改用手动 python runtime.py / 发行版外调试）。"""
    rc = _stop_local_core("stop")
    if rc != 0:
        return rc
    print(
        "[stop] 本机 core 已停止。可手动启动源码 core，例如在 FlopsDesktop 目录："
        "PYTHONPATH=. python3 python_core/runtime.py",
        file=sys.stderr,
    )
    return 0


def _cli_install_url(server: str, channel: str = "stable", version: str = "") -> str:
    """拼 CLI 安装脚本 URL。

    Windows 必须带 ``variant=<当前平台>``——服务端据此返回 PowerShell 脚本而不是 bash；
    Unix 仅在指定 version 时带 variant，其余保持历史契约（无参 → 脚本内自行判断平台）。
    """
    params: list[str] = []
    is_win = sys.platform.startswith("win")
    variant = _current_cli_variant()
    if variant and (is_win or version):
        params.append(f"variant={quote(variant)}")
    if version:
        params.append(f"version={quote(version)}")
    elif channel == "beta" and is_win:
        params.append("channel=beta")
    suffix = "?" + "&".join(params) if params else ""
    return f"{server.rstrip('/')}/api/cli/install{suffix}"


class _InstallerRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "Installer URL redirected", headers, fp)


def _download_upgrade_script(url: str) -> bytes:
    from urllib.parse import urlsplit, urlunsplit
    import errno
    import socket
    import ssl

    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.username is not None:
        raise ValueError("Flops installer requires an HTTPS URL")
    opener = urllib.request.build_opener(DynamicHTTPSHandler(), _InstallerRedirect())

    def fetch(target: str) -> bytes:
        with opener.open(target, timeout=15) as response:
            body = response.read(256 * 1024 + 1)
            length = response.getheader("Content-Length")
            if response.status != 200 or not body.strip() or len(body) > 256 * 1024:
                raise ValueError("Unexpected Flops installer response")
            if length is not None and len(body) != int(length):
                raise ConnectionError("Incomplete Flops installer download")
            return body

    try:
        return fetch(url)
    except urllib.error.HTTPError:
        raise
    except (OSError, urllib.error.URLError) as exc:
        reason = exc.reason if isinstance(exc, urllib.error.URLError) else exc
        retryable = isinstance(reason, (socket.gaierror, TimeoutError, ConnectionError)) or (
            isinstance(reason, OSError) and reason.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH, 10051, 10065)
        )
        if parsed.netloc not in ("flops.xenotech.studio", "flops.xenotech.studio:443") or (
            isinstance(reason, ssl.SSLError) or not retryable
        ):
            raise
        print("[update] 主站连接失败，尝试 Flops 中继。", file=sys.stderr)
        return fetch(urlunsplit(parsed._replace(netloc="flops-relay.xenotech.studio")))


def _run_upgrade_script(script: bytes, *, beta: bool) -> int:
    if sys.platform.startswith("win"):
        import base64

        command = (
            "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; "
            "$s = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())); "
            "& ([ScriptBlock]::Create($s))"
        )
        return subprocess.run(
            ["powershell", "-NoProfile", "-Command", command],
            input=base64.b64encode(script),
        ).returncode
    args = ["bash", "-s", "--"]
    if beta:
        args.append("--beta")
    return subprocess.run(args, input=script).returncode


def run_upgrade(channel: str = "stable", version: str = "") -> int:
    """就地升级 cli:跑服务端发布的 install 脚本。

    脚本会下载 headless tar.gz、解压到 ~/.local/share/flops-cli/versions/<ver>,
    更新 ~/.local/bin/flops 符号链接。跑完后建议用户重新启动 flops。

    - channel="stable"(默认):装最新已发布版。
    - channel="beta":装最新 beta(已上传未发布)。
    - version="X.Y.Z":装该确切版本(published 或 beta 均可),优先级高于 channel。
    """
    server = (os.environ.get("FLOPS_SERVER_URL") or "").strip().rstrip("/") or DEFAULT_SERVER_URL.rstrip("/")
    version = (version or "").strip()
    label = f"version {version}" if version else ("beta" if channel == "beta" else "stable")
    url = _cli_install_url(server, channel, version)
    print(f"[update] ({label}) 拉取并执行 install 脚本 ...", file=sys.stderr)
    try:
        rc = _run_upgrade_script(
            _download_upgrade_script(url), beta=channel == "beta" and not version,
        )
    except (OSError, ValueError) as exc:
        print(f"[update] 安装失败：{exc}", file=sys.stderr)
        return 1
    if rc == 0:
        print("[update] 完成。请重新运行 `flops` 进入新版本。", file=sys.stderr)
    else:
        print(f"[update] 失败(exit {rc})。可查看 {server}/api/cli/info 的安装命令。", file=sys.stderr)
    return rc


def run_upgrade_slash_line(rest: str) -> None:
    """REPL 内 ``/update [beta|stable|<版本号>]``（也认 --beta / --version X.Y.Z）。

    例：``/update``（stable）、``/update beta``、``/update 0.1.6``。
    升级会替换磁盘上的二进制与 ~/.local/bin/flops 软链；当前 REPL 仍是旧进程，
    跑完后 /exit 重开 flops 即进新版本。
    """
    toks = rest.split()
    channel = "stable"
    version = ""
    i = 0
    while i < len(toks):
        t = toks[i].lower()
        if t in ("beta", "--beta"):
            channel = "beta"
        elif t in ("stable", "--stable"):
            channel = "stable"
        elif t in ("--version", "-v"):
            i += 1
            if i < len(toks):
                version = toks[i]
            else:
                print("[update] --version 后需跟版本号，如 /update --version 0.1.6", file=sys.stderr)
                return
        elif t and (t[0].isdigit() or t.startswith("v") and t[1:2].isdigit()):
            version = toks[i].lstrip("vV")
        else:
            print(
                f"[update] 未识别参数：{toks[i]}（用法：/update [beta|stable|<版本号>]）",
                file=sys.stderr,
            )
            return
        i += 1
    rc = run_upgrade(channel=channel, version=version)
    if rc == 0:
        print("[update] 新版本已就位，/exit 后重开 flops 即生效。", file=sys.stderr)


def _maybe_prompt_self_update(*, interactive: bool) -> None:
    """启动 banner 时探一次 server latest;比当前 cli 新就提示。
    交互模式 + stdin tty + 未设 FLOPS_CLI_NO_UPDATE_PROMPT 时再 prompt y/N。
    任何网络/解析错误都 silent fall through,不阻断启动。"""
    if _env_truthy("FLOPS_CLI_NO_UPDATE_PROMPT") and not interactive:
        return  # 非交互环境下还能彻底关掉提示(自动化场景)
    meta = _fetch_latest_cli_meta(timeout=3.0)
    if not meta:
        return
    latest = str(meta.get("version") or "").strip()
    local = _local_cli_version()
    if not latest or not local:
        return
    if _semver_tuple(latest) <= _semver_tuple(local):
        return
    print(f"[update] 检测到 cli 新版 {latest}(当前 {local})。运行 flops update 升级。", file=sys.stderr)
    if not interactive:
        return
    if _env_truthy("FLOPS_CLI_NO_UPDATE_PROMPT"):
        return
    if not sys.stdin.isatty():
        return
    try:
        ans = input(f"立即升级到 {latest}? [y/N] ").strip().lower()
    except (EOFError, KeyboardInterrupt):
        print("", file=sys.stderr)
        return
    if ans in ("y", "yes"):
        rc = run_upgrade()
        # 不论成败,升级动作走完后直接退出当前 cli 进程,要求用户重启进新二进制
        sys.exit(rc)


def print_json(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def print_json_value(payload: Any) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def _drive_format_bytes(raw: Any) -> str:
    """用于 ls 列表的文件大小（文件夹显示为 —）。"""
    try:
        b = int(raw)
    except (TypeError, ValueError):
        return "—"
    if b < 0:
        return "—"
    if b == 0:
        return "0 B"
    units = ("B", "KB", "MB", "GB", "TB")
    x = float(b)
    i = 0
    while x >= 1024.0 and i < len(units) - 1:
        x /= 1024.0
        i += 1
    if i == 0:
        return f"{int(x)} B"
    s = f"{x:.2f}".rstrip("0").rstrip(".")
    return f"{s} {units[i]}"


_DRIVE_LS_ROW_INDENT = "  "


def _drive_ls_current_dir_line(resp: Dict[str, Any]) -> str:
    """ls 人类可读时首行：当前目录（路径或回退 id）。"""
    pp = resp.get("parent_path")
    pid = resp.get("parent_id")
    if pp is not None:
        if pp == "":
            return "📂 当前目录: /（网盘根）"
        return f"📂 当前目录: {pp}"
    if pid:
        return f"📂 当前目录 parent_id: {pid}"
    return "📂 当前目录: (未知)"


def _extract_core_version_for_display(data: Dict[str, Any]) -> str:
    """从 runtime/info 类响应中解析 Core 版本（新字段 core_version 与旧版可能使用的别名）。"""
    if not isinstance(data, dict):
        return ""
    for key in ("core_version", "runtime_version", "coreVersion", "runtimeVersion"):
        raw = data.get(key)
        if raw is not None and str(raw).strip():
            return str(raw).strip()
    ver = data.get("version")
    if isinstance(ver, str) and ver.strip():
        return ver.strip()
    rt = data.get("runtime")
    if isinstance(rt, dict):
        for key in ("version", "core_version", "coreVersion"):
            raw = rt.get(key)
            if raw is not None and str(raw).strip():
                return str(raw).strip()
    return ""


def print_runtime_status_human(data: Dict[str, Any]) -> None:
    """将 runtime/info JSON 格式化为多行；版本字段见 _extract_core_version_for_display。"""
    ok = data.get("ok")
    runtime_up = bool(data.get("runtime_up"))
    has_session = bool(data.get("has_session"))
    core_ver = _extract_core_version_for_display(data)

    print("── 本机 Core（/core/runtime/info，旧 Core 可能为 /v1/runtime/info）──")
    if ok is False:
        print("  状态:         ok=false（响应异常，以下为尽力展示）")
    print(
        f"  Core 版本:    {core_ver or '（响应中无版本字段：旧版 Core 或未随包 version.txt）'}"
    )
    print(f"  Runtime:      {'运行中' if runtime_up else '未就绪'}")
    print(f"  会话:         {'已登录' if has_session else '未登录'}")

    device = data.get("device")
    if isinstance(device, dict):
        dn = str(device.get("device_name") or "").strip() or "—"
        did = str(device.get("device_id") or "").strip() or "—"
        wr = device.get("workspace_root")
        print(f"  设备:         {dn}")
        print(f"  设备 ID:      {did}")
        if wr:
            print(f"  工作区:       {wr}")

    executor = data.get("executor")
    caps = data.get("executor_capabilities")
    if isinstance(executor, dict) or (isinstance(caps, list) and caps):
        if isinstance(executor, dict):
            reg = executor.get("registered")
            print(f"  执行器注册:   {'是' if reg else '否'}")
            err = executor.get("last_error")
            if err:
                print(f"  最近错误:     {err}")
        if isinstance(caps, list) and caps:
            joined = ", ".join(str(c) for c in caps)
            print(f"  执行器能力:   {joined}")


def print_interactive_core_hint() -> None:
    """进入对话模式时的 banner:[cli] / [core] / [user] · [device] 三行配齐。

    顺手做两件 0.1.0 引入的事:
      - cli 同包期望 core 版本 ≠ 本机 core 当前版本 → 看 executor_running_tasks_count
        为 0 则静默 restart core(自动捡起新版二进制),非 0 则警告由用户决定;
      - 显示当前登录账号 + device 一行,防 cli 被别的账号 session 占着没察觉。
    """
    # 0.1.1: 顶部加一行 [cli] X.Y.Z,与下方 [core] 版本配对,用户一眼看出 cli/core 各是几
    print(f"[cli] {_local_cli_version()}")
    try:
        ri = fetch_core_runtime_info(timeout=25)
    except (OSError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
        print("[core] 无法连接本机 Core（默认 http://127.0.0.1:18300）", file=sys.stderr)
        return

    # Pillar 4: core 版本对齐 + 自动 restart(无后台任务时)
    expected = _expected_core_version()
    actual = _extract_core_version_for_display(ri)
    if expected and actual and expected != actual:
        running = int(ri.get("executor_running_tasks_count") or 0)
        if running == 0:
            print(
                f"[core] 检测到本机 core {actual} 与本 cli 同包期望 {expected} 不一致,"
                f"且无 executor 后台任务,自动重启拾取新版 ...",
                file=sys.stderr,
            )
            rc = run_core_restart()
            if rc == 0:
                try:
                    ri = fetch_core_runtime_info(timeout=10)
                except (OSError, urllib.error.HTTPError, ValueError, json.JSONDecodeError):
                    pass
        else:
            print(
                f"[core] 本机 core {actual} 与本 cli 同包期望 {expected} 不一致,"
                f"但有 {running} 个 executor 后台任务在跑,不自动重启;"
                f"待任务停止后请运行 /core restart。",
                file=sys.stderr,
            )

    cv = _extract_core_version_for_display(ri) or "版本未上报"
    up = bool(ri.get("runtime_up"))
    print(f"[core] {cv} · {'运行中' if up else '未就绪'} · 详请 /core status")

    # Pillar 2: 账号 + device 信息一行(0.1.0)
    device = ri.get("device") if isinstance(ri.get("device"), dict) else {}
    dn = str(device.get("device_name") or "").strip()
    did = str(device.get("device_id") or "").strip()
    user_label = _fetch_current_user_label() or "(未登录)"
    short_did = did[:16] if did else ""
    if short_did and dn:
        device_label = f"{short_did} ({dn})"
    elif short_did:
        device_label = short_did
    elif dn:
        device_label = dn
    else:
        device_label = "—"
    print(f"[user] {user_label}  ·  [device] {device_label}")


def is_logged_in() -> bool:
    """询问 core 本地是否已有会话（与 GUI 共用存储）。"""
    ensure_runtime()
    try:
        data = _request("/core/auth/session", method="GET", timeout=15)
        return data.get("ok") is True and data.get("session") is not None
    except (urllib.error.HTTPError, OSError, ValueError, json.JSONDecodeError):
        return False


def _fetch_session_security() -> Dict[str, Any]:
    """返回 {logged_in, has_k_user}。拿不到 core 时不误伤（不触发引导）。
    has_k_user 判定：优先用 core 新增的 has_k_user 字段；老 core 没这字段时回退读
    session.k_user_base64（所有 core 版本都返回），避免对老 core 误报死循环。"""
    try:
        data = _request("/core/auth/session", method="GET", timeout=15)
    except (urllib.error.HTTPError, OSError, ValueError, json.JSONDecodeError):
        return {"logged_in": False, "has_k_user": True}  # 探测失败不误伤
    sess = data.get("session") if isinstance(data.get("session"), dict) else None
    logged_in = bool(data.get("ok") and sess is not None)
    has_k_user = bool(data.get("has_k_user")) or bool(
        str((sess or {}).get("k_user_base64") or "").strip()
    )
    return {"logged_in": logged_in, "has_k_user": has_k_user}


def ensure_secure_login(state: Optional[Dict[str, Any]] = None) -> None:
    """安全登录门：已登录但本机缺 K_user（非密码/SRP 安全登录）时，加密对话端到端解密、
    后台任务自主触发等依赖本机 K_user 的能力都不可用。引导用户退出并用密码重新登录，
    直到取得 K_user 或用户明确跳过。未登录 / 探测失败不在此处理。"""
    for _ in range(3):  # 最多引导几轮，避免死循环
        sec = _fetch_session_security()
        if not sec["logged_in"] or sec["has_k_user"]:
            return  # 未登录（交给别处）或已是安全登录 → 放行
        print("", file=sys.stderr)
        print("⚠ [安全登录] 当前为不安全登录：本机缺少 K_user。", file=sys.stderr)
        print("  加密对话的端到端解密、后台任务的自主触发等功能将无法工作。", file=sys.stderr)
        print("  通常是用旧凭据/令牌登录、未走密码登录所致；需退出并用密码重新登录以生成 K_user。", file=sys.stderr)
        try:
            ans = input("现在退出并重新登录？[Y/n] ").strip().lower()
        except (EOFError, KeyboardInterrupt):
            print("已跳过（基础功能可用；加密/自主触发不可用）。", file=sys.stderr)
            return
        if ans in ("n", "no"):
            print("已跳过（基础功能可用；加密/自主触发不可用）。", file=sys.stderr)
            return
        run_logout()
        if not prompt_login_interactive(state):
            print("未完成登录（加密/自主触发不可用）。", file=sys.stderr)
            return
    print("[安全登录] 多次重登仍未取得 K_user，请确认账号已启用安全登录后再试。", file=sys.stderr)


def default_repl_state() -> Dict[str, Any]:
    return {
        "conversation_id": None,
        "conversation_title": None,
        "_repl_chat_busy": False,
        "agents": [],
        "agent_idx": 0,
        "bound_agent_id": "",
    }


def refresh_repl_agents(state: Dict[str, Any]) -> None:
    """从 core 拉取当前用户的逻辑 agent 及显示名（需已登录）。"""
    ensure_runtime()
    state.pop("_agents_error", None)
    state.pop("_agents_hint", None)
    if not is_logged_in():
        state["agents"] = []
        state["agent_idx"] = 0
        state["bound_agent_id"] = ""
        return
    try:
        data = _request("/core/agents", method="GET", timeout=30)
        agents = data.get("agents") if isinstance(data, dict) else None
        if not isinstance(agents, list) or not agents:
            state["agents"] = []
            state["agent_idx"] = 0
            state["bound_agent_id"] = ""
            return
        state["agents"] = agents
        idx = int(state.get("agent_idx") or 0)
        idx = max(0, min(idx, len(agents) - 1))
        state["agent_idx"] = idx
        state["bound_agent_id"] = str(agents[idx].get("agent_id") or "").strip()
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        except Exception:
            body = ""
        state["_agents_error"] = (body or str(exc.reason))[:500]
        if exc.code == 404 and "Not found" in (body or ""):
            state["_agents_hint"] = (
                "提示：HTTP 404「Not found」通常表示本机 core 仍是旧版本（尚未注册 GET /core/agents），"
                "或 18300 端口上不是本仓库的 runtime。请结束旧进程后重开 CLI（例如先关掉旧 Flops Desktop / 再运行 python_core/runtime.py）。"
            )
        state["agents"] = []
        state["bound_agent_id"] = ""
        state["agent_idx"] = 0
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        state["_agents_error"] = str(exc)[:500]
        state["agents"] = []
        state["bound_agent_id"] = ""
        state["agent_idx"] = 0


def repl_display_name(state: Dict[str, Any]) -> str:
    agents: List[Dict[str, Any]] = state.get("agents") or []
    if not agents:
        return "FLOPS"
    idx = int(state.get("agent_idx") or 0) % len(agents)
    a = agents[idx]
    dn = str(a.get("display_name") or "").strip()
    aid = str(a.get("agent_id") or "").strip()
    return dn or aid or "FLOPS"


def repl_cycle_agent(state: Dict[str, Any]) -> None:
    agents: List[Dict[str, Any]] = state.get("agents") or []
    if len(agents) < 2:
        return
    nxt = (int(state.get("agent_idx") or 0) + 1) % len(agents)
    state["agent_idx"] = nxt
    state["bound_agent_id"] = str(agents[nxt].get("agent_id") or "").strip()
    state["conversation_id"] = None
    state["conversation_title"] = None


def repl_notify_agent_cycle(state: Dict[str, Any]) -> None:
    """切换 agent：成功时仅更新提示符（Tab/F2/ /agent）；失败时 stderr 说明原因。"""
    if not is_logged_in():
        print("[agent] 未登录，无法列出 agent。请先 /core login。", file=sys.stderr)
        return
    # 避免沿用启动时的空列表：登录或远端变更后未自动刷新会导致一直显示 0 个。
    refresh_repl_agents(state)
    agents: List[Dict[str, Any]] = state.get("agents") or []
    if len(agents) < 2:
        extra = ""
        if state.get("_agents_error"):
            extra = f" 拉取失败详情：{state['_agents_error'][:240]}"
        hint = ""
        if state.get("_agents_hint"):
            hint = "\n" + state["_agents_hint"]
        print(
            f"[agent] 当前仅 {len(agents)} 个逻辑 agent（已向本机 core 刷新），循环切换需要至少 2 个。"
            " 若网页里能看到多个，请确认 CLI 已用同一账号登录同一远端（可先 /core session 看 server_base_url）。"
            + extra
            + hint,
            file=sys.stderr,
        )
        return
    repl_cycle_agent(state)


def repl_prompt_plain(state: Dict[str, Any]) -> str:
    return f"To: {repl_display_name(state)} > "


def repl_pt_conversation_hint_plain(state: Dict[str, Any]) -> str:
    """输入区上方灰色行：新对话或当前会话（标题优先，否则短 id）。"""
    cid = state.get("conversation_id")
    if not cid:
        return "新对话"
    title = (state.get("conversation_title") or "").strip()
    cs = str(cid)
    if len(cs) > 22:
        cs = cs[:20] + "…"
    if title:
        if len(title) > 52:
            title = title[:49] + "…"
        return f"当前会话 · {title}"
    return f"当前会话 · {cs}"


def repl_pt_prompt_message_html(
    state: Dict[str, Any], buffer_text: str = ""
) -> HTML:
    """message：会话提示 +（可选）补全候选 + To:/COMMAND（随 invalidate 重绘）。"""
    hint_esc = html.escape(repl_pt_conversation_hint_plain(state))
    gray = f'<style fg="#888888">{hint_esc}</style>'
    cand_line = ""
    raw_cands = state.get("_tab_completion_candidates")
    if isinstance(raw_cands, list) and raw_cands:
        cands = [str(x).strip() for x in raw_cands if str(x).strip()]
        if cands:
            preview = cands[:6]
            body = "\n".join(f"- {item}" for item in preview)
            if len(cands) > len(preview):
                body += f"\n... (+{len(cands) - len(preview)})"
            cand_line = f'\n<style fg="#6f6f6f">候选:\n{html.escape(body)}</style>'
    name = repl_display_name(state)
    n_esc = html.escape(name)
    if buffer_text.startswith("/"):
        return HTML(f"\n{gray}{cand_line}\n<b>COMMAND</b> &gt; ")
    return HTML(f"\n{gray}{cand_line}\nTo: <b>{n_esc}</b> &gt; ")


def fetch_repl_conversations_list() -> tuple[List[Dict[str, Any]], Optional[str]]:
    """GET /core/chat/conversations；返回 (列表, 错误说明)。"""
    ensure_runtime()
    try:
        data = _request("/core/chat/conversations", method="GET", timeout=60)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        except Exception:
            body = ""
        return [], (body or str(exc.reason))[:400]
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        return [], str(exc)[:400]
    raw = data.get("conversations") if isinstance(data, dict) else None
    if not isinstance(raw, list):
        return [], "响应缺少 conversations 列表"
    out: List[Dict[str, Any]] = [c for c in raw if isinstance(c, dict) and str(c.get("id") or "").strip()]
    return out, None


def _format_picker_conv_label(c: Dict[str, Any]) -> str:
    title = str(c.get("title") or "").strip() or "(无标题)"
    cid = str(c.get("id") or "")
    short = (cid[:10] + "…") if len(cid) > 12 else cid
    mc = c.get("message_count")
    extra = f" · {mc} 条" if isinstance(mc, int) else ""
    ba = str(c.get("bound_agent_id") or "").strip()
    if ba:
        extra += f" · agent={ba}"
    s = f"{title}  [{short}]{extra}"
    # 单行一条，避免换行后光标行与逻辑行错位，影响视口滚动。
    if len(s) > 118:
        s = s[:115] + "…"
    return s


def _repl_apply_conversation_choice(state: Dict[str, Any], conv: Dict[str, Any]) -> None:
    cid = str(conv.get("id") or "").strip()
    state["conversation_id"] = cid or None
    state["conversation_title"] = str(conv.get("title") or "").strip() or None
    ba = str(conv.get("bound_agent_id") or "").strip()
    agents: List[Dict[str, Any]] = state.get("agents") or []
    if ba and agents:
        for i, a in enumerate(agents):
            if str(a.get("agent_id") or "").strip() == ba:
                state["agent_idx"] = i
                state["bound_agent_id"] = ba
                break


# ── 挂起待决策：四类统一处理（P1）────────────────────────────────────────────────
# 服务端把四类人在回路（敏感确认 / 选择题 / 跨对话访问授权 / 批量标题授权）归一成会话响应里的
# pending_decision，带 kind / prompt / options / needs / submit。CLI 据此就能自助应答：
# 打印 prompt → 按 options 让用户选 → POST 到 core 的对应端点。
#
# **CLI 不需要写任何密码学代码**：pending_decision.needs 里那些材料（目标对话 K_conv、目标 agent
# K_agent、批量标题明文）只约束直连服务端的客户端；CLI 走 core，core 持 K_user 会自己解出来补进
# body（载荷里的 core_autofills_needs 就是这个契约）。这也是把这层抽象出来的主要收益。
#
# submit.path 是**服务端**路径，CLI 只跟 core 说话，故按 kind 映射到 core 的等价端点。
_DECISION_CORE_PATH = {
    "sensitive_review": "/core/chat/safety/decision",
    "ask_user_question": "/core/chat/ask/answer",
    "titles_authorization": "/core/chat/access/titles_decision",
    "conversation_access": "/core/chat/access/decision",
}


def fetch_pending_decision(conversation_id: str) -> Optional[Dict[str, Any]]:
    """取该对话当前的待决策（无则 None）。靠会话读响应里的归一化出口，不碰任何 per-kind 字段。"""
    conv, _err = fetch_repl_conversation_detail(conversation_id)
    if not isinstance(conv, dict):
        return None
    pd = conv.get("pending_decision")
    return pd if isinstance(pd, dict) and pd.get("kind") else None


def _ask_choice(options: List[Dict[str, Any]], allow_free_text: bool) -> Optional[str]:
    """让用户在 options 里选一个；返回所选的 value。空输入/EOF → None（视为跳过）。"""
    labels = [str(o.get("label") or o.get("value") or "") for o in options]
    for i, lb in enumerate(labels, 1):
        print(f"    {i}) {lb}")
    tip = "    选择序号" + ("（或直接输入文本作答）" if allow_free_text else "") + "，回车跳过: "
    try:
        raw = input(tip).strip()
    except (EOFError, KeyboardInterrupt):
        print()
        return None
    if not raw:
        return None
    if raw.isdigit() and 1 <= int(raw) <= len(options):
        return str(options[int(raw) - 1].get("value") or labels[int(raw) - 1])
    return raw if allow_free_text else None


def _decision_payload(pd: Dict[str, Any], conversation_id: str, choice: str) -> Optional[Dict[str, Any]]:
    """按 kind 拼 core 端点要的 body。需要客户端自备的材料一律交给 core 补，这里不碰。"""
    kind = str(pd.get("kind") or "")
    detail = pd.get("detail") if isinstance(pd.get("detail"), dict) else {}
    rid = str(pd.get("request_id") or "")
    if kind == "sensitive_review":
        return {"conversation_id": conversation_id, "review_id": rid, "decision": choice}
    if kind == "ask_user_question":
        qs = detail.get("questions") if isinstance(detail.get("questions"), list) else []
        first = qs[0] if qs and isinstance(qs[0], dict) else {}
        return {
            "conversation_id": conversation_id,
            "answers": [{
                "header": str(first.get("header") or ""),
                "question": str(first.get("question") or ""),
                "answer": choice,
            }],
        }
    if kind == "titles_authorization":
        return {
            "request_id": rid,
            "decision": choice,
            "requester_conversation_id": str(detail.get("requester_conversation_id") or conversation_id),
            "target_ids": detail.get("target_ids") or [],
        }
    if kind == "conversation_access":
        return {
            "request_id": rid,
            "decision": choice,
            "requester_conversation_id": str(detail.get("requester_conversation_id") or conversation_id),
            "target_conversation_id": str(detail.get("target_conversation_id") or ""),
            "need_agent_key": bool(detail.get("need_agent_key")),
            "target_agent_id": str(detail.get("target_agent_id") or ""),
        }
    return None


def handle_pending_decision(conversation_id: str) -> bool:
    """有待决策就就地问用户并提交；返回是否真的提交了（调用方据此决定要不要续看回复）。

    多题选择题（options 为空且 detail.questions 多于一题）这里只答第一题就提交——CLI 不做分页签，
    够用且诚实；要完整多题交互去图形端。"""
    pd = fetch_pending_decision(conversation_id)
    if not pd:
        return False
    kind = str(pd.get("kind") or "")
    core_path = _DECISION_CORE_PATH.get(kind)
    prompt = str(pd.get("prompt") or "").strip()
    options = pd.get("options") if isinstance(pd.get("options"), list) else []
    print()
    print("  ── 等你决策 ──")
    for line in (prompt.splitlines() or [""]):
        print(f"  {line}")
    if not core_path:
        print(f"  （本 CLI 还不认 kind={kind!r}，请到桌面端或网页端处理）")
        return False
    free_text = (kind == "ask_user_question")
    if not options and not free_text:
        print("  （服务端没给可选项，请到桌面端或网页端处理）")
        return False
    choice = _ask_choice(list(options), free_text)
    if not choice:
        print("  已跳过（这一轮仍挂起，之后可在任意端继续处理）")
        return False
    payload = _decision_payload(pd, conversation_id, choice)
    if payload is None:
        print("  （拼不出提交载荷，请到桌面端或网页端处理）")
        return False
    try:
        _request(core_path, method="POST", payload=payload, timeout=120)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        except Exception:
            body = ""
        print(f"  提交失败：{(body or str(exc.reason))[:300]}")
        return False
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"  提交失败：{str(exc)[:300]}")
        return False
    print("  已提交，agent 会继续。")
    return True


def fetch_repl_conversation_detail(
    conversation_id: str,
) -> tuple[Optional[Dict[str, Any]], Optional[str]]:
    """GET /core/chat/conversations/{id}，返回 (conversation 字典, 错误说明)。"""
    cid = str(conversation_id or "").strip()
    if not cid:
        return None, "conversation_id 为空"
    ensure_runtime()
    path = "/core/chat/conversations/" + quote(cid, safe="")
    try:
        data = _request(path, method="GET", timeout=90)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8")
        except Exception:
            body = ""
        return None, (body or str(exc.reason))[:500]
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        return None, str(exc)[:500]
    if not isinstance(data, dict):
        return None, "响应格式错误"
    conv = data.get("conversation")
    if isinstance(conv, dict):
        return conv, None
    return None, "响应缺少 conversation"


_REPL_TRANSCRIPT_BODY_LIMIT = 32000


def _repl_message_body_for_display(msg: Dict[str, Any]) -> str:
    content = msg.get("content")
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if item.get("type") == "text" and "text" in item:
                    parts.append(str(item.get("text") or ""))
                else:
                    try:
                        parts.append(json.dumps(item, ensure_ascii=False)[:4000])
                    except (TypeError, ValueError):
                        parts.append(str(item)[:4000])
            else:
                parts.append(str(item))
        return "\n".join(parts)
    if isinstance(content, dict):
        try:
            return json.dumps(content, ensure_ascii=False, indent=2)
        except (TypeError, ValueError):
            return str(content)
    return str(content)


def _repl_trunc_transcript_body(text: str, limit: int = _REPL_TRANSCRIPT_BODY_LIMIT) -> str:
    t = text.rstrip()
    if len(t) <= limit:
        return t
    return t[: max(0, limit - 40)] + f"\n… (已截断，原文约 {len(t)} 字符)"


def _repl_should_skip_system_transcript(body: str) -> bool:
    """纯元数据的 system 行不打印，避免刷屏。"""
    b = body.strip()
    return "Message metadata" in b and "sent_at=" in b and len(b) < 400


def _repl_print_transcript_user_turn(dn: str, body: str) -> None:
    if not body:
        print(f"To: {dn} > ")
        return
    lines = body.split("\n")
    print(f"To: {dn} > {lines[0]}")
    for ln in lines[1:]:
        print(ln)


def print_repl_conversation_transcript(conv: Dict[str, Any], state: Dict[str, Any]) -> None:
    """将服务端会话 messages 按序打印到 stdout；格式与 REPL 一致：To: … / {dn}: …。"""
    cid = str(conv.get("id") or "").strip()
    title = str(conv.get("title") or "").strip() or "(无标题)"
    raw = conv.get("messages")
    msgs: List[Dict[str, Any]] = [m for m in raw if isinstance(m, dict)] if isinstance(raw, list) else []
    dn = repl_display_name(state)
    head = f"已载入会话 · {title} · 共 {len(msgs)} 条（服务端顺序）"
    if cid:
        head += f" · id={cid}"
    print(head + "\n")
    for m in msgs:
        role = str(m.get("role") or "").strip().lower()
        body = _repl_trunc_transcript_body(_repl_message_body_for_display(m))
        if role == "system":
            if _repl_should_skip_system_transcript(body):
                continue
            one = body.replace("\n", " ")[:500]
            print(f"{dn}: (system) {one}")
        elif role == "user":
            _repl_print_transcript_user_turn(dn, body)
        elif role == "assistant":
            lines = body.split("\n") if body else [""]
            print(f"{dn}: {lines[0]}")
            for ln in lines[1:]:
                print(ln)
        elif role == "tool":
            print(f"{dn}: (tool) {body}")
        else:
            print(f"{dn}: ({role}) {body}")
        print()


def repl_clear_terminal_for_new_transcript() -> None:
    """在打印新会话 transcript 前清屏，避免上一会话载入的长记录仍占满屏幕。

    使用 ANSI 清显示区并回光标左上角；部分终端会同时清空可清掉的滚动缓冲。
    非 TTY（管道重定向）下不操作。
    """
    if not sys.stdout.isatty():
        return
    try:
        sys.stdout.write("\033[2J\033[H")
        sys.stdout.write("\033[3J")
        sys.stdout.flush()
    except OSError:
        pass


def repl_load_and_print_conversation_history(
    state: Dict[str, Any], *, clear_terminal: bool = True
) -> None:
    """根据 state['conversation_id'] 拉取完整会话并打印 transcript。"""
    cid = str(state.get("conversation_id") or "").strip()
    if not cid:
        return
    conv, err = fetch_repl_conversation_detail(cid)
    if err:
        print(f"[repl] 载入会话历史失败：{err}", file=sys.stderr)
        return
    if conv:
        t = str(conv.get("title") or "").strip()
        state["conversation_title"] = t or None
        if clear_terminal:
            repl_clear_terminal_for_new_transcript()
        print_repl_conversation_transcript(conv, state)


def run_repl_conversation_picker_pt(state: Dict[str, Any]) -> None:
    """非全屏模态（与主 REPL 相同，不占 alternate screen）：列出远端会话，↑↓ + Enter 进入，Esc 取消。"""
    if not _HAS_PROMPT_TOOLKIT:
        return
    from prompt_toolkit.application import Application
    from prompt_toolkit.formatted_text import StyleAndTextTuples
    from prompt_toolkit.key_binding.key_bindings import KeyBindings
    from prompt_toolkit.filters import Condition
    from prompt_toolkit.layout import Layout
    from prompt_toolkit.layout.containers import HSplit, ScrollOffsets, Window
    from prompt_toolkit.layout.controls import FormattedTextControl
    from prompt_toolkit.layout.dimension import Dimension as D
    from prompt_toolkit.layout.margins import ConditionalMargin, ScrollbarMargin
    from prompt_toolkit.widgets import Label

    if not is_logged_in():
        print("[repl] 未登录，无法拉取会话列表。请先 /core login。", file=sys.stderr)
        return

    convs, err = fetch_repl_conversations_list()
    if err:
        print(f"[repl] 拉取会话列表失败：{err}", file=sys.stderr)

    rows: List[tuple[str, str]] = []
    for c in convs:
        cid = str(c.get("id") or "").strip()
        if cid:
            rows.append((cid, _format_picker_conv_label(c)))

    cur = str(state.get("conversation_id") or "").strip()
    idx = {"i": 0}
    if rows and cur:
        for i, (rid, _) in enumerate(rows):
            if rid == cur:
                idx["i"] = i
                break

    kb = KeyBindings()

    def _fragments() -> StyleAndTextTuples:
        out: StyleAndTextTuples = []
        if not rows:
            out.append(("", " （暂无会话，Enter / Esc 返回）"))
            return out
        for i, (_cid, label) in enumerate(rows):
            style = "reverse" if i == idx["i"] else ""
            prefix = "› " if i == idx["i"] else "  "
            # 与 RadioList 相同：逻辑光标落在选中行，Window 才会纵向滚动视口。
            if i == idx["i"]:
                out.append(("[SetCursorPosition]", ""))
            out.append((style, prefix + label))
            out.append(("", "\n"))
        if out and out[-1][1] == "\n":
            out.pop()
        return out

    @kb.add("up")
    def _up(event: object) -> None:  # noqa: ANN001
        if rows:
            idx["i"] = max(0, idx["i"] - 1)
            event.app.invalidate()  # type: ignore[attr-defined]

    @kb.add("down")
    def _down(event: object) -> None:  # noqa: ANN001
        if rows:
            idx["i"] = min(len(rows) - 1, idx["i"] + 1)
            event.app.invalidate()  # type: ignore[attr-defined]

    @kb.add("enter")
    def _accept(event: object) -> None:  # noqa: ANN001
        if rows:
            event.app.exit(result=rows[idx["i"]][0])  # type: ignore[attr-defined]
        else:
            event.app.exit(result=None)  # type: ignore[attr-defined]

    @kb.add("escape")
    def _cancel(event: object) -> None:  # noqa: ANN001
        event.app.exit(result=None)  # type: ignore[attr-defined]

    ctrl = FormattedTextControl(_fragments, key_bindings=kb, focusable=True, show_cursor=False)
    picker_max_lines = 18
    list_h = max(1, min(len(rows) if rows else 1, picker_max_lines))
    list_win = Window(
        ctrl,
        height=D(max=list_h),
        wrap_lines=False,
        scroll_offsets=ScrollOffsets(top=1, bottom=1),
        right_margins=[
            ConditionalMargin(
                margin=ScrollbarMargin(display_arrows=True),
                filter=Condition(lambda: len(rows) > picker_max_lines),
            ),
        ],
    )
    body = HSplit(
        [
            Label(text="选择会话（↑↓ 移动，Enter 进入，Esc 返回）", dont_extend_height=True),
            list_win,
        ],
        padding=1,
    )

    app = Application(
        layout=Layout(body, focused_element=list_win),
        full_screen=False,
        erase_when_done=True,
        mouse_support=True,
    )
    chosen: Optional[str] = app.run()
    if not chosen:
        return
    conv = next((c for c in convs if str(c.get("id") or "").strip() == chosen), None)
    if conv:
        _repl_apply_conversation_choice(state, conv)
        repl_load_and_print_conversation_history(state)


def prompt_login_interactive(repl_state: Optional[Dict[str, Any]] = None) -> bool:
    """交互式登录；成功返回 True，用户跳过或失败返回 False。成功且传入 repl_state 时会刷新 agent 列表。"""
    ensure_runtime()
    print("需要登录（账号为 user_id）。直接回车可跳过，仍可使用 /core status 等命令。")
    while True:
        try:
            uid = input("账号 (user_id): ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return False
        if not uid:
            print("已跳过登录。", file=sys.stderr)
            return False
        try:
            pw = getpass.getpass("密码: ")
        except (EOFError, KeyboardInterrupt):
            print()
            return False
        args = argparse.Namespace(
            user_id=uid,
            password=pw,
            server=DEFAULT_SERVER_URL,
            device_name="FlopsDesktopCLI",
        )
        if run_login(args, quiet=True) == 0:
            if repl_state is not None:
                refresh_repl_agents(repl_state)
            return True
        print("登录失败，请重试或检查网络。", file=sys.stderr)


def run_login(args: argparse.Namespace, quiet: bool = False) -> int:
    ensure_runtime()
    try:
        resp = _request(
            "/core/auth/login",
            method="POST",
            payload={
                "user_id": args.user_id,
                "password": args.password,
                "server_base_url": args.server,
                "device_name": args.device_name,
            },
        )
        if quiet:
            print("登录成功。可以开始对话。")
        else:
            print_json(resp)
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_logout() -> int:
    ensure_runtime()
    try:
        print_json(_request("/core/auth/logout", method="POST", payload={}))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_session() -> int:
    ensure_runtime()
    try:
        print_json(_request("/core/auth/session", method="GET"))
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_model(args: argparse.Namespace) -> int:
    """查询当前登录用户在服务器上使用的模型配置（需先 login）。"""
    ensure_runtime()
    try:
        resp = _request("/core/models/config", method="GET")
        if getattr(args, "json", False):
            print_json(resp)
        else:
            selected = resp.get("selected_model") or resp.get("default_model") or ""
            label = resp.get("selected_model_label") or selected
            if selected:
                print(f"当前模型: {label}")
                print(f"模型 ID:  {selected}")
            else:
                print_json(resp)
        return 0
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        if exc.code == 401:
            print("未登录或已过期，请先执行: flops login --user-id <id> --password <pwd> [--server <url>]", file=sys.stderr)
        print(body, file=sys.stderr)
        return 1


def run_allowlist(args: argparse.Namespace) -> int:
    """查看或设置当前用户的模型 allowlist（需先 login，由 core 代理到服务端）。"""
    ensure_runtime()
    try:
        if getattr(args, "set_ids", None) is not None:
            ids_raw = args.set_ids
            model_ids = [s.strip() for s in (ids_raw.split(",") if isinstance(ids_raw, str) else ids_raw) if s.strip()]
            if not model_ids:
                print("请至少提供一个模型 ID，例如: flops allowlist --set openrouter/qwen/qwen-plus,openrouter/free", file=sys.stderr)
                return 1
            resp = _request("/core/models/allowlist", method="POST", payload={"model_ids": model_ids})
            if getattr(args, "json", False):
                print_json(resp)
            else:
                print(resp.get("message", "Allowlist 已更新"))
                print("当前 allowlist:", resp.get("allowlist_ids", []))
            return 0
        resp = _request("/core/models/config", method="GET")
        if getattr(args, "json", False):
            print_json(resp)
        else:
            ids = resp.get("allowlist_ids") or []
            all_models = resp.get("all_models") or {}
            print("当前 allowlist（下拉框中可见的模型）:")
            for mid in ids:
                label = next((k for k, v in all_models.items() if v == mid), mid)
                print(f"  - {label}: {mid}")
            if not ids:
                print("  (空，将使用服务端默认)")
        return 0
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        if exc.code == 401:
            print("未登录或已过期，请先执行: flops login --user-id <id> --password <pwd> [--server <url>]", file=sys.stderr)
        print(body, file=sys.stderr)
        return 1


def run_chat(args: argparse.Namespace) -> int:
    ensure_runtime()
    payload = {"message": args.message}
    if args.conversation_id:
        payload["conversation_id"] = args.conversation_id
    try:
        resp = _request("/core/chat/send", method="POST", payload=payload, timeout=240)
        answer = resp.get("assistant_message", "")
        if args.json:
            print_json(resp)
        else:
            print(answer)
            if resp.get("conversation_id"):
                print(f"\n[conversation_id] {resp['conversation_id']}")
        return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1


def run_drive(args: argparse.Namespace) -> int:
    """网盘：ls 走 Core→Flops→drive；upload/download 在 Core 内直连 drive（与本地工具同源）。"""
    ensure_runtime()
    try:
        if args.drive_cmd == "ls":
            q: Optional[Dict[str, str]] = None
            if getattr(args, "parent_id", None):
                q = {"parent_id": args.parent_id}
            resp_any = _request_get("/core/drive/ls", query=q, timeout=120)
            if not isinstance(resp_any, dict):
                print_json_value(resp_any)
                return 0
            resp = resp_any
            if getattr(args, "json", False):
                print_json(resp)
            else:
                print(_drive_ls_current_dir_line(resp))
                for f in resp.get("files") or []:
                    if not isinstance(f, dict):
                        continue
                    t = f.get("type", "?")
                    icon = "📁" if t == "folder" else "📄"
                    name = f.get("name", "")
                    fid = f.get("id", "")
                    size_s = "—" if t == "folder" else _drive_format_bytes(f.get("size", 0))
                    # 左侧整体缩进；图标与文件名紧挨，再 tab 分隔 id / 大小
                    print(f"{_DRIVE_LS_ROW_INDENT}{icon}{name}\t{fid}\t{size_s}")
            return 0
        if args.drive_cmd == "upload":
            payload: Dict[str, Any] = {
                "paths": list(args.paths),
                "parent_id": getattr(args, "parent_id", None),
            }
            if getattr(args, "share", False):
                payload["public_share"] = True
            resp_any = _request(
                "/core/drive/upload",
                method="POST",
                payload=payload,
                timeout=7200,
            )
            if not isinstance(resp_any, dict):
                print_json_value(resp_any)
                return 0
            resp = resp_any
            if getattr(args, "json", False):
                print_json(resp)
            else:
                results = resp.get("results") or []
                paths = list(args.paths)
                for i, r in enumerate(results):
                    if not isinstance(r, dict):
                        print(str(r))
                        continue
                    file_obj = r.get("file")
                    name = ""
                    if isinstance(file_obj, dict):
                        name = str(file_obj.get("name") or "")
                    if not name and i < len(paths):
                        name = paths[i]
                    print(f"✅  {name}\t{r.get('message', '')}")
            return 0
        if args.drive_cmd == "configure":
            if getattr(args, "shared", False):
                public_share = True
            else:
                public_share = getattr(args, "share_switch", "") == "on"
            resp_any = _request(
                "/core/drive/share",
                method="POST",
                payload={"ref": args.ref, "public_share": public_share},
                timeout=120,
            )
            if not isinstance(resp_any, dict):
                print_json_value(resp_any)
                return 0
            resp = resp_any
            if getattr(args, "json", False):
                print_json(resp)
            else:
                f = resp.get("file") if isinstance(resp, dict) else None
                if isinstance(f, dict):
                    name = str(f.get("name") or "")
                    ps = f.get("publicShare")
                    print(f"✅  {name}\t公开分享: {ps}")
                else:
                    print(str(resp.get("message", resp)))
            return 0
        if args.drive_cmd == "download":
            resp_any = _request(
                "/core/drive/download",
                method="POST",
                payload={"ref": args.ref, "output_path": getattr(args, "output", None)},
                timeout=7200,
            )
            if not isinstance(resp_any, dict):
                print_json_value(resp_any)
                return 0
            resp = resp_any
            if getattr(args, "json", False):
                print_json(resp)
            else:
                print(resp.get("path", ""))
            return 0
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return 1
    return 1


def _repl_clear_tty_line_start() -> None:
    """清当前行（从列 0 起整行擦除），便于覆盖 Responding 占位。"""
    sys.stdout.write("\x1b[2K\r")


def _repl_chat_prepare(message: str, state: Dict[str, Any]) -> Optional[Tuple[Dict[str, Any], str]]:
    """构造 /core/chat/send 的 payload 与显示名；未登录且用户跳过登录时返回 None。"""
    ensure_runtime()
    if not is_logged_in():
        if not prompt_login_interactive(state):
            return None
        refresh_repl_agents(state)
    dn = repl_display_name(state)
    payload: Dict[str, Any] = {"message": message}
    cid = state.get("conversation_id")
    if cid:
        payload["conversation_id"] = cid
    else:
        ba = (state.get("bound_agent_id") or "").strip()
        if ba:
            payload["bound_agent_id"] = ba
    return payload, dn


def _iter_core_chat_stream_events(
    payload: Dict[str, Any], timeout: int = 240
) -> Generator[Dict[str, Any], None, None]:
    """调用 /core/chat/stream 并逐条产出 SSE data 事件。"""
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url=f"{RUNTIME_BASE_URL}/core/chat/stream",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    _load_network_policy()
    with _LOCAL_OPENER.open(req, timeout=timeout) as resp:
        for raw in resp:
            line = raw.decode("utf-8", errors="ignore").strip()
            if not line.startswith("data:"):
                continue
            raw_json = line[5:].strip()
            if not raw_json:
                continue
            try:
                parsed = json.loads(raw_json)
            except json.JSONDecodeError:
                continue
            if not isinstance(parsed, dict):
                continue
            yield parsed


def _repl_chat_http_and_print(
    payload: Dict[str, Any],
    dn: str,
    state: Dict[str, Any],
    *,
    tty: bool,
    stream_via_print: bool,
    echo_user_plain: bool,
) -> int:
    """发起 chat 请求并写出 Responding / 回复。

    stream_via_print=True：供 prompt_toolkit + patch_stdout + 后台线程使用（print 会画在输入区上方）。
    stream_via_print=False：普通 readline REPL，同步写在 TTY 上用清行覆盖 Responding。
    """
    if echo_user_plain:
        _repl_print_transcript_user_turn(dn, payload["message"])
    assistant_pad = "  "
    wrap_cols = 0
    term_cols = 120
    if tty and stream_via_print:
        term_cols = shutil.get_terminal_size((120, 20)).columns
        wrap_cols = max(20, term_cols - len(assistant_pad))
    def _normalize_stream_chunk(value: Any) -> str:
        text = str(value or "")
        # 某些上游 chunk 会带 \r（回到行首），终端会表现为“新 chunk 覆盖旧内容”。
        # CLI 期望自然生长文本，这里去掉覆盖控制符。
        return text.replace("\r", "")

    rendered = ""
    had_content = False
    pending_line = ""
    tool_last_status: Dict[str, str] = {}
    tool_name_by_key: Dict[str, str] = {}
    active_tool_key: Optional[str] = None
    active_tool_line_open = False
    thinking_open = False

    def _append_chunk(value: Any) -> None:
        nonlocal rendered, had_content
        chunk = _normalize_stream_chunk(value)
        if not chunk:
            return
        # 兼容两类流：delta 增量流 + snapshot 全量流（含多行文本）。
        if chunk.startswith(rendered):
            delta = chunk[len(rendered) :]
            rendered = chunk
        elif rendered.startswith(chunk):
            delta = ""
        elif rendered.endswith(chunk) or chunk == rendered:
            delta = ""
        else:
            # 通用去重：计算 rendered 后缀与 chunk 前缀的最大重叠，避免重复刷屏。
            overlap = 0
            max_overlap = min(len(rendered), len(chunk))
            for k in range(max_overlap, 0, -1):
                if rendered.endswith(chunk[:k]):
                    overlap = k
                    break
            delta = chunk[overlap:]
            rendered += delta
        if not delta:
            return
        _clear_thinking_line_and_gap()
        had_content = True
        if stream_via_print:
            nonlocal pending_line
            pending_line += delta
            # patch_stdout 下按“完整行”输出最稳定；token 级同一行重绘容易覆盖旧内容。
            while "\n" in pending_line:
                line, pending_line = pending_line.split("\n", 1)
                _print_wrapped_padded(line, end_newline=True)
        else:
            sys.stdout.write(delta)
            sys.stdout.flush()

    def _print_wrapped_padded(text: str, *, end_newline: bool) -> None:
        if not stream_via_print:
            return
        s = text or ""
        if wrap_cols <= 0:
            if end_newline:
                print(assistant_pad + s, flush=True)
            else:
                print(assistant_pad + s, end="", flush=True)
            return
        if not s:
            if end_newline:
                print(assistant_pad, flush=True)
            return

        def _char_cols(ch: str) -> int:
            if not ch:
                return 0
            if unicodedata.combining(ch):
                return 0
            return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1

        lines: List[str] = []
        cur: List[str] = []
        cur_cols = 0
        for ch in s:
            w = _char_cols(ch)
            # 至少放一个字符，避免 wrap_cols 很小时死循环或空分片。
            if cur and (cur_cols + w) > wrap_cols:
                lines.append("".join(cur))
                cur = [ch]
                cur_cols = w
            else:
                cur.append(ch)
                cur_cols += w
        if cur:
            lines.append("".join(cur))

        for i, seg in enumerate(lines):
            is_last = i == (len(lines) - 1)
            if is_last and not end_newline:
                print(assistant_pad + seg, end="", flush=True)
            else:
                print(assistant_pad + seg, flush=True)

    def _flush_pending_line() -> None:
        nonlocal pending_line
        if stream_via_print and pending_line:
            _print_wrapped_padded(pending_line, end_newline=True)
            pending_line = ""

    def _clear_thinking_line_and_gap() -> None:
        nonlocal thinking_open
        if not (stream_via_print and thinking_open):
            return
        # 不依赖 ANSI：用空格覆盖 Thinking 行，并保留一空行再进入正文。
        print("\r" + (" " * max(20, term_cols)) + "\r", end="", flush=True)
        print("", flush=True)
        thinking_open = False

    def _finalize_active_tool_line() -> None:
        nonlocal active_tool_key, active_tool_line_open
        if stream_via_print and active_tool_line_open:
            # 结束当前工具状态行，避免后续普通输出覆盖这一行。
            print("", flush=True)
            active_tool_line_open = False
            active_tool_key = None

    def _tool_key(ev: Dict[str, Any]) -> str:
        idx = ev.get("index")
        if isinstance(idx, int):
            return f"#{idx}"
        name = str(ev.get("tool_name") or ev.get("name") or "").strip()
        return name or "tool"

    def _tool_name(ev: Dict[str, Any]) -> str:
        key = _tool_key(ev)
        name = str(ev.get("tool_name") or ev.get("name") or "").strip()
        if name:
            tool_name_by_key[key] = name
            return name
        cached = tool_name_by_key.get(key)
        if cached:
            return cached
        idx = ev.get("index")
        if isinstance(idx, int):
            return f"tool#{idx}"
        return "tool"

    def _print_tool_event(ev: Dict[str, Any]) -> None:
        nonlocal active_tool_key, active_tool_line_open
        t = str(ev.get("type") or "").strip()
        if not t:
            return
        key = _tool_key(ev)
        name = _tool_name(ev)
        status: Optional[str] = None
        if t in ("tool_call_start", "tool_call_ready"):
            status = "start"
        elif t in ("tool_call_executing", "tool_start"):
            status = "running"
        elif t in ("tool_call_done", "tool_result"):
            status = "done"
        elif t in (
            "safety_confirmation_required",
            "ask_user_question_required",
            "tool_authorization_required",
        ):
            # 四类人在回路统一标成待决策；本轮流结束后 handle_pending_decision 会就地问用户
            status = "awaiting_confirmation"
        else:
            return

        if tool_last_status.get(key) == status:
            return
        tool_last_status[key] = status

        _clear_thinking_line_and_gap()
        _flush_pending_line()
        msg = f"{dn}: [tool] {status} {name}"
        if stream_via_print:
            # 同一工具在同一行内原地更新；切换工具前先收尾上一行。
            if active_tool_line_open and active_tool_key != key:
                _finalize_active_tool_line()
            if not active_tool_line_open:
                print(assistant_pad + msg, end="", flush=True)
                active_tool_line_open = True
                active_tool_key = key
            else:
                print("\r" + assistant_pad + msg, end="", flush=True)
            if status in ("done", "awaiting_confirmation"):
                _finalize_active_tool_line()
        else:
            sys.stdout.write(msg + "\n")
            sys.stdout.flush()

    try:
        if tty:
            if stream_via_print:
                print(f"\n{assistant_pad}{dn}: Thinking...", flush=True)
                thinking_open = True
            else:
                sys.stdout.write(f"{dn}: Thinking...\n")
                sys.stdout.flush()

        saw_done = False
        try:
            for ev in _iter_core_chat_stream_events(payload, timeout=240):
                cid = ev.get("conversation_id")
                if cid:
                    state["conversation_id"] = str(cid)
                if ev.get("error"):
                    raise RuntimeError(str(ev.get("error")))
                _print_tool_event(ev)
                _append_chunk(ev.get("content"))
                if ev.get("done") is True:
                    saw_done = True
                    break
        except (urllib.error.HTTPError, OSError, ValueError, json.JSONDecodeError):
            # 兼容旧 core：回退一次性 /core/chat/send。
            resp = _request("/core/chat/send", method="POST", payload=payload, timeout=240)
            fallback_cid = resp.get("conversation_id")
            if fallback_cid:
                state["conversation_id"] = fallback_cid
            _append_chunk(resp.get("assistant_message", ""))
            saw_done = True

        if not saw_done and not had_content:
            # 既没有 done 也没有内容，避免静默失败。
            raise RuntimeError("stream ended without content")

        if tty:
            _finalize_active_tool_line()
            _clear_thinking_line_and_gap()
            if not had_content:
                if stream_via_print:
                    print("(空回复)", end="", flush=True)
                else:
                    sys.stdout.write("(空回复)")
                    sys.stdout.flush()
            elif stream_via_print and pending_line:
                # done 时把最后未换行的残片补出来。
                _print_wrapped_padded(pending_line, end_newline=False)
                pending_line = ""
            if stream_via_print:
                print("\n", flush=True)
            else:
                sys.stdout.write("\n\n")
                sys.stdout.flush()
        else:
            if not had_content:
                print(f"{dn}: (空回复)")

        # 这一轮可能是**挂起**结束的（敏感确认 / 选择题 / 跨对话授权 / 批量标题授权）：run 真收尾、
        # 撤了 active run，等人拍板。此前 CLI 只打一行 awaiting_confirmation 就没了，那一轮永远挂着；
        # 现在就地问用户并提交，提交成功后 agent 会被续起 —— 连着问是因为一次决策后可能紧接着又挂起
        # （如先敏感确认、再跨对话授权），设上限防意外死循环。
        _cid_now = str(state.get("conversation_id") or "").strip()
        if _cid_now and tty:
            for _ in range(4):
                if not handle_pending_decision(_cid_now):
                    break

        return 0
    except Exception as exc:
        if tty and not stream_via_print:
            _repl_clear_tty_line_start()
            sys.stdout.flush()
        print(str(exc), file=sys.stderr)
        return 1


def run_chat_repl_line(message: str, state: Dict[str, Any]) -> int:
    """对话模式（非 prompt_toolkit）：同步发送并打印；维护 conversation_id。"""
    prep = _repl_chat_prepare(message, state)
    if prep is None:
        return 1
    payload, dn = prep
    tty = sys.stdout.isatty()
    return _repl_chat_http_and_print(
        payload, dn, state, tty=tty, stream_via_print=False, echo_user_plain=True
    )


def print_interactive_help() -> None:
    print(
        """\
对话：直接输入文字（会连续同一会话）。
提示符为「To: <显示名> >」，发送后同屏显示「<显示名>: …」的回复（无单独「【用户】」行）。
prompt_toolkit 下灰色提示与「To: … >」已由输入区渲染，发送后不会再次打印用户行；
请求在后台进行时仍会立刻出现下一轮可编辑输入行（回复画在输入区上方）。
若上一条仍在生成中又发送，会提示稍候。
Tab 可补全 `/...` 指令（若有多个候选会先补到公共前缀并显示候选列表）；
F2 可在多个 agent 间循环（会清空当前会话 id，下一条新建对话）；
输入区为空时 Esc 可打开会话列表，Enter 选中进入（↑↓ 移动）；选中后会清屏并载入该会话历史。
`/history` 可重新拉取当前会话历史（会清屏后再打印）。
IDE 占用快捷键时可用指令 `/agent`。
系统指令：行首 `/core …`，与「flops <子命令>」相同，并额外支持：
  /core status     本机 runtime 可读摘要（优先 /core/runtime/info，404 时同 GUI 回退 /v1）
  /core status json  同上接口的完整 JSON（脚本用）
  /core restart    杀掉监听 core 端口的进程并重新拉起（不经过 core API）
  /core stop       仅结束监听 core 端口的进程，不自动拉起（便于改用手动 python runtime.py）
  /core help       显示 flops 子命令帮助（网盘说明见 flops drive --help）
Executer 指令：行首 `/executer …`（兼容 `/executor …`）：
  /executer config.allow_paths_outside_workspace get
  /executer config.allow_paths_outside_workspace set true|false
  /executer config.workspace_root get
  /executer config.workspace_root set <path>
技能（本机 + 远端目录；发现/安装需已登录）：行首 `/skills …`
  /skills show | migrate | uninstall <slug>
  /skills devices | hot | discover | search <描述> | detail <slug> | install <slug|GitHub URL>
  可加 --json 输出完整 JSON；install 可 --executor <device_id>。详见仅输入 /skills。
更新：行首 `/update …`（兼容 `/upgrade`）（就地替换二进制与软链，/exit 重开生效）：
  /update             升级到最新 stable
  /update beta        升级到最新 beta（已上传未发布）
  /update <版本号>    升级/降级到指定确切版本（如 /update 0.1.6，beta 亦可）
其它：/help 显示本说明；/exit、/quit 退出。
"""
    )


def _parse_bool_text(raw: str) -> Optional[bool]:
    val = (raw or "").strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    return None


def _request_get(path: str, query: Optional[Dict[str, str]] = None, timeout: float = 120) -> Any:
    qflat = {k: str(v) for k, v in (query or {}).items() if v is not None and str(v).strip() != ""}
    if qflat:
        path = f"{path}?{urlencode(qflat)}"
    return _request(path, method="GET", timeout=timeout)


def _skills_split_pos_and_flags(argv: List[str]) -> Tuple[List[str], Dict[str, str]]:
    """解析 `--name value` / `--flag`；其余为位置参数（顺序保留）。"""
    pos: List[str] = []
    flags: Dict[str, str] = {}
    i = 0
    while i < len(argv):
        a = argv[i]
        if a.startswith("--"):
            name = a[2:].replace("-", "_")
            if i + 1 < len(argv) and not argv[i + 1].startswith("-"):
                flags[name] = argv[i + 1]
                i += 2
            else:
                flags[name] = "1"
                i += 1
            continue
        pos.append(a)
        i += 1
    return pos, flags


def _skills_wants_json(flags: Dict[str, str]) -> bool:
    return flags.get("json", "").lower() in ("1", "true", "yes", "on")


def _skills_is_github_install_url(s: str) -> bool:
    """与 Flops 服务端 install-to-executor 一致：公开 GitHub 仓库 HTTPS 链接（github.com）。"""
    t = (s or "").strip()
    if not t.startswith(("http://", "https://")):
        return False
    try:
        host = (urlparse(t).netloc or "").split(":")[0].lower()
    except Exception:
        return False
    return host in ("github.com", "www.github.com")


def _skills_print_http_error(exc: urllib.error.HTTPError, not_found_hint: str = "") -> None:
    body = exc.read().decode("utf-8", errors="replace")
    if exc.code == 404 and not_found_hint:
        print(not_found_hint, file=sys.stderr)
    elif exc.code in (401, 403):
        print("远端拒绝访问，请先执行 /core login。", file=sys.stderr)
        if body.strip():
            print(body, file=sys.stderr)
    else:
        print(body or str(exc), file=sys.stderr)


def _skills_slug_from_hot_item(item: Any) -> str:
    if not item or not isinstance(item, dict):
        return ""
    return str(item.get("slug") or item.get("skill_slug") or item.get("skillSlug") or "").strip()


def _skills_slug_from_search_entry(entry: Any) -> str:
    if not entry or not isinstance(entry, dict):
        return ""
    return str(entry.get("slug") or entry.get("skill_slug") or entry.get("skillSlug") or "").strip()


def _skills_print_hot_human(data: Dict[str, Any]) -> None:
    items = data.get("items") if isinstance(data.get("items"), list) else []
    if not items:
        print("(当前排序下无条目)")
        return
    for it in items:
        if not isinstance(it, dict):
            continue
        slug = _skills_slug_from_hot_item(it)
        lv = it.get("latestVersion")
        ver = ""
        if isinstance(lv, dict):
            ver = str(lv.get("version") or "").strip()
        sm = str(it.get("summary") or "").strip().replace("\n", " ")
        if len(sm) > 120:
            sm = sm[:117] + "..."
        line = slug or "(无 slug)"
        if ver:
            line += f"  v{ver}"
        if sm:
            line += f"  — {sm}"
        print(line)


def _skills_print_search_human(data: Dict[str, Any]) -> None:
    results = data.get("results") if isinstance(data.get("results"), list) else []
    if not results:
        print("(无匹配)")
        return
    for en in results:
        if not isinstance(en, dict):
            continue
        slug = _skills_slug_from_search_entry(en)
        name = str(en.get("displayName") or "").strip()
        sc = en.get("score")
        line = slug or "(无 slug)"
        if name and name != slug:
            line += f"  ({name})"
        if isinstance(sc, (int, float)):
            line += f"  score={sc:.4f}"
        print(line)


def _skills_print_devices_human(data: Dict[str, Any]) -> None:
    devices = data.get("devices") if isinstance(data.get("devices"), list) else []
    if not devices:
        print("(无设备记录)")
        return
    for d in devices:
        if not isinstance(d, dict):
            continue
        did = str(d.get("device_id") or "").strip()
        nm = str(d.get("device_name") or "").strip() or did
        on = "在线" if d.get("online") else "离线"
        wr = str(d.get("workspace_root") or "").strip()
        print(f"  {did}  {nm}  {on}" + (f"  — {wr}" if wr else ""))


def _skills_pick_executor_id(flags: Dict[str, str]) -> Tuple[Optional[str], str]:
    """返回 (executor_id, error_message)。"""
    ex = (flags.get("executor") or "").strip()
    if ex:
        return ex, ""
    ensure_runtime()
    try:
        sess = _request("/core/auth/session", method="GET", timeout=15)
    except Exception as exc:
        return None, f"无法读取会话：{exc}"
    if not sess.get("ok") or not sess.get("session"):
        return None, "未登录，请先 /core login。"
    local_id = str(sess.get("session", {}).get("device_id") or "").strip()
    try:
        devs = _request_get("/core/local_executor/devices", {}, timeout=60)
    except urllib.error.HTTPError as exc:
        return None, exc.read().decode("utf-8", errors="replace").strip() or str(exc)
    devices = devs.get("devices") if isinstance(devs, dict) else []
    if not isinstance(devices, list):
        devices = []
    online = [d for d in devices if isinstance(d, dict) and d.get("online")]
    if local_id:
        for d in online:
            if str(d.get("device_id") or "").strip() == local_id:
                return local_id, ""
    if len(online) == 1:
        eid = str(online[0].get("device_id") or "").strip()
        if eid:
            return eid, ""
    return (
        None,
        "无法自动选择执行端：请指定 --executor <device_id>，或先执行 /skills devices 查看在线设备。",
    )


def run_skills_slash_line(rest: str) -> None:
    """交互式 /skills：本机工作区 + 经 Core 代理的发现/安装（需已登录）。"""
    usage = (
        "用法（需本机 Core；发现/安装需已 /core login）：\n"
        "  本机工作区\n"
        "  /skills show                  JSON：.flops/skills 与 skills 扫描结果\n"
        "  /skills migrate [--dry-run] [--overwrite]\n"
        "  /skills uninstall <slug>      删除工作区内该技能目录（.flops/skills 或 skills）\n"
        "  远端目录（ClawHub 等）\n"
        "  /skills devices               列出执行端（安装目标）\n"
        "  /skills hot [--sort trending|newest|…] [--limit N] [--registry clawhub] [--clawhub_site URL]\n"
        "  /skills discover              同 hot\n"
        "  /skills search <描述...>      语义搜索（多词可直接跟在后面）\n"
        "  /skills detail <slug> [--versions]\n"
        "  /skills install <slug|github_url> [目录名] [--executor ID] [--registry clawhub] [--clawhub_site URL]\n"
        "    GitHub：https://github.com/owner/repo 或 …/tree/branch；可选第二参数为 .flops/skills 下目录名；可 --github_ref ref\n"
        "  输出：默认人类可读；加 --json 打印完整 JSON（脚本用）。"
    )
    if not rest.strip():
        print(usage)
        return
    try:
        parts = shlex.split(rest)
    except ValueError as e:
        print(e, file=sys.stderr)
        return
    sub_raw = parts[0].strip().lower()
    alias = {"discover": "hot"}
    sub = alias.get(sub_raw, sub_raw)

    if sub == "migrate":
        dry_run = "--dry-run" in parts or any(p.lower() == "dry-run" for p in parts[1:])
        overwrite = "--overwrite" in parts or any(p.lower() == "overwrite" for p in parts[1:])
        ensure_runtime()
        payload = {"dry_run": dry_run, "overwrite": overwrite}
        try:
            data = _request("/core/executor/skills/migrate", method="POST", payload=payload, timeout=120)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(
                exc,
                "本机 Core 无 POST /core/executor/skills/migrate，请升级 Core。",
            )
            return
        print_json(data)
        dep = (data.get("deprecation") if isinstance(data, dict) else None) or ""
        if dep:
            print(dep, file=sys.stderr)
        return

    if sub == "show":
        ensure_runtime()
        try:
            data = _request("/core/executor/skills/show", method="GET", timeout=60)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(
                exc,
                "本机 Core 无 GET /core/executor/skills/show，请升级 Core。",
            )
            return
        print_json(data)
        return

    pos, flags = _skills_split_pos_and_flags(parts[1:])
    want_json = _skills_wants_json(flags)

    if sub == "uninstall":
        if not pos:
            print("请指定技能 slug：/skills uninstall <slug>", file=sys.stderr)
            print(usage, file=sys.stderr)
            return
        slug = pos[0].strip()
        if not slug:
            print("slug 不能为空", file=sys.stderr)
            return
        ensure_runtime()
        try:
            data = _request(
                "/core/executor/skills/uninstall",
                method="POST",
                payload={"skill_slug": slug},
                timeout=120,
            )
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(
                exc,
                "本机 Core 无 POST /core/executor/skills/uninstall，请升级 Core。",
            )
            return
        if want_json:
            print_json_value(data)
            return
        if isinstance(data, dict) and data.get("ok") is True:
            print(f"已卸载：{data.get('skill_slug', slug)}  ({data.get('removed_relative', '')})")
        else:
            err = (data.get("error") if isinstance(data, dict) else None) or str(data)
            print(err, file=sys.stderr)
        return

    if sub == "devices":
        ensure_runtime()
        try:
            data = _request_get("/core/local_executor/devices", {}, timeout=60)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(exc, "")
            return
        if want_json:
            print_json_value(data)
        else:
            if isinstance(data, dict) and data.get("success") is False:
                print(data.get("error") or "请求失败", file=sys.stderr)
                return
            _skills_print_devices_human(data if isinstance(data, dict) else {})
        return

    if sub == "hot":
        ensure_runtime()
        query = {
            "registry": (flags.get("registry") or "clawhub").strip(),
            "sort": (flags.get("sort") or "trending").strip(),
            "limit": (flags.get("limit") or "12").strip(),
        }
        cs = (flags.get("clawhub_site") or "").strip()
        if cs:
            query["clawhub_site"] = cs
        try:
            data = _request_get("/core/skill-registry/hot", query, timeout=90)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(exc, "")
            return
        if want_json:
            print_json_value(data)
        else:
            if not isinstance(data, dict) or data.get("success") is not True:
                print((data.get("error") if isinstance(data, dict) else None) or "请求失败", file=sys.stderr)
                return
            _skills_print_hot_human(data)
        return

    if sub == "search":
        q = " ".join(pos).strip()
        if not q:
            print("请提供搜索描述，例如：/skills search 整理 PDF", file=sys.stderr)
            print(usage, file=sys.stderr)
            return
        ensure_runtime()
        query = {
            "registry": (flags.get("registry") or "clawhub").strip(),
            "q": q,
            "limit": (flags.get("limit") or "30").strip(),
        }
        cs = (flags.get("clawhub_site") or "").strip()
        if cs:
            query["clawhub_site"] = cs
        try:
            data = _request_get("/core/skill-registry/search", query, timeout=90)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(exc, "")
            return
        if want_json:
            print_json_value(data)
        else:
            if not isinstance(data, dict) or data.get("success") is not True:
                print((data.get("error") if isinstance(data, dict) else None) or "请求失败", file=sys.stderr)
                return
            _skills_print_search_human(data)
        return

    if sub == "detail":
        if not pos:
            print("请指定：/skills detail <slug>", file=sys.stderr)
            print(usage, file=sys.stderr)
            return
        slug = pos[0].strip()
        ensure_runtime()
        iv = flags.get("versions", "").lower() in ("1", "true", "yes", "on")
        query = {
            "registry": (flags.get("registry") or "clawhub").strip(),
            "skill_slug": slug,
            "include_versions": "true" if iv else "false",
        }
        cs = (flags.get("clawhub_site") or "").strip()
        if cs:
            query["clawhub_site"] = cs
        try:
            data = _request_get("/core/skill-registry/detail", query, timeout=90)
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(exc, "")
            return
        print_json_value(data)
        return

    if sub == "install":
        if not pos:
            print("请指定：/skills install <slug|github_url> [目录名]", file=sys.stderr)
            print(usage, file=sys.stderr)
            return
        first = pos[0].strip()
        if not first:
            print("安装目标不能为空", file=sys.stderr)
            return
        ensure_runtime()
        ex_id, err = _skills_pick_executor_id(flags)
        if not ex_id:
            print(err, file=sys.stderr)
            return
        body: Dict[str, Any] = {"executor_id": ex_id}
        if _skills_is_github_install_url(first):
            body["github_url"] = first
            gr = (flags.get("github_ref") or "").strip()
            if gr:
                body["github_ref"] = gr
            if len(pos) >= 2:
                folder = pos[1].strip()
                if folder:
                    body["skill_slug"] = folder
            if flags.get("overwrite", "").lower() in ("1", "true", "yes", "on"):
                body["overwrite"] = True
        else:
            body["registry"] = (flags.get("registry") or "clawhub").strip()
            body["skill_slug"] = first
            cs = (flags.get("clawhub_site") or "").strip()
            if cs:
                body["clawhub_site"] = cs
        try:
            data = _request(
                "/core/skill-registry/install-to-executor",
                method="POST",
                payload=body,
                timeout=120,
            )
        except urllib.error.HTTPError as exc:
            _skills_print_http_error(exc, "")
            return
        if want_json:
            print_json_value(data)
        else:
            print("安装已提交，执行端将下载并解压到工作区 .flops/skills/（仍兼容 skills/）。可使用 /skills show 查看本机扫描结果。")
        return

    print(f"未知子命令：{parts[0]}", file=sys.stderr)
    print(usage, file=sys.stderr)


def run_executer_slash_line(rest: str) -> None:
    """解析 `/executer`（兼容 `/executor`）后的字符串，读写 core executor config。"""
    usage = (
        "用法:\n"
        "  /executer config.allow_paths_outside_workspace get\n"
        "  /executer config.allow_paths_outside_workspace set true|false\n"
        "  /executer config.workspace_root get\n"
        "  /executer config.workspace_root set <path>"
    )
    if not rest.strip():
        print(usage)
        return
    try:
        parts = shlex.split(rest)
    except ValueError as e:
        print(e, file=sys.stderr)
        return
    if len(parts) < 2:
        print(usage, file=sys.stderr)
        return
    key = parts[0].strip().lower()
    action = parts[1].strip().lower()
    if key not in ("config.allow_paths_outside_workspace", "config.workspace_root"):
        print(f"不支持的键：{parts[0]}", file=sys.stderr)
        print(usage, file=sys.stderr)
        return
    if action not in ("get", "set"):
        print(f"不支持的动作：{parts[1]}", file=sys.stderr)
        print(usage, file=sys.stderr)
        return

    ensure_runtime()
    try:
        current = _request("/core/executor/config", method="GET")
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)
        return
    cfg = current.get("config") if isinstance(current, dict) else {}
    if not isinstance(cfg, dict):
        cfg = {}

    if action == "get":
        if key == "config.allow_paths_outside_workspace":
            print(str(bool(cfg.get("allow_paths_outside_workspace", False))).lower())
        else:
            print(str(cfg.get("workspace_root", "")))
        return

    # set
    if len(parts) < 3:
        print("set 需要提供值", file=sys.stderr)
        print(usage, file=sys.stderr)
        return
    raw_value = " ".join(parts[2:]).strip()
    payload: Dict[str, Any] = {}
    if key == "config.allow_paths_outside_workspace":
        parsed = _parse_bool_text(raw_value)
        if parsed is None:
            print("布尔值仅支持：true/false/1/0/yes/no/on/off", file=sys.stderr)
            return
        payload["allow_paths_outside_workspace"] = parsed
    else:
        if not raw_value:
            print("workspace_root 不能为空", file=sys.stderr)
            return
        payload["workspace_root"] = raw_value
    try:
        saved = _request("/core/executor/config", method="POST", payload=payload)
        saved_cfg = saved.get("config") if isinstance(saved, dict) else {}
        if not isinstance(saved_cfg, dict):
            saved_cfg = {}
        print_json(
            {
                "ok": True,
                "allow_paths_outside_workspace": bool(saved_cfg.get("allow_paths_outside_workspace", False)),
                "workspace_root": str(saved_cfg.get("workspace_root", "")),
            }
        )
    except urllib.error.HTTPError as exc:
        print(exc.read().decode("utf-8"), file=sys.stderr)


def _slash_command_completion_items() -> List[str]:
    """交互命令补全清单（只展示规范拼写）。"""
    return [
        "/help",
        "/history",
        "/agent",
        "/core",
        "/core status",
        "/core status json",
        "/core restart",
        "/core stop",
        "/core help",
        "/executer",
        "/executer config.allow_paths_outside_workspace get",
        "/executer config.allow_paths_outside_workspace set ",
        "/executer config.workspace_root get",
        "/executer config.workspace_root set ",
        "/skills",
        "/skills show",
        "/skills migrate",
        "/skills migrate --dry-run",
        "/skills uninstall ",
        "/skills devices",
        "/skills hot",
        "/skills discover",
        "/skills search ",
        "/skills detail ",
        "/skills install ",
        "/update",
        "/update beta",
        "/update stable",
        "/upgrade",
        "/upgrade beta",
        "/upgrade stable",
        "/exit",
        "/quit",
    ]


def _compute_slash_completion(prefix: str) -> Tuple[Optional[str], List[str]]:
    """返回(补全文本或None, 候选项)。多候选时补到最长公共前缀。"""
    text = prefix or ""
    if not text.startswith("/"):
        return None, []
    candidates = [item for item in _slash_command_completion_items() if item.startswith(text)]
    if not candidates:
        return None, []
    if len(candidates) == 1:
        return candidates[0], candidates
    common = os.path.commonprefix(candidates)
    if len(common) > len(text):
        return common, candidates
    return None, candidates


def run_core_slash_line(
    rest: str, parser: argparse.ArgumentParser, repl_state: Optional[Dict[str, Any]] = None
) -> None:
    """解析 `/core` 后的字符串：status / help 特判，其余交给 argparse。"""
    if not rest.strip():
        print_interactive_help()
        return
    try:
        parts = shlex.split(rest)
    except ValueError as e:
        print(e, file=sys.stderr)
        return
    if not parts:
        print_interactive_help()
        return
    head = parts[0].lower()
    if head == "status":
        ensure_runtime()
        try:
            info = fetch_core_runtime_info()
        except urllib.error.HTTPError as exc:
            print(exc.read().decode("utf-8"), file=sys.stderr)
            return
        tail = [p.lower() for p in parts[1:]]
        if tail == ["json"]:
            print_json(info)
        elif not tail:
            print_runtime_status_human(info)
        else:
            print("用法: /core status  或  /core status json", file=sys.stderr)
        return
    if head == "help":
        parser.print_help()
        return
    try:
        args = parser.parse_args(parts)
    except SystemExit:
        return
    except argparse.ArgumentError as e:
        print(e, file=sys.stderr)
        return
    code = dispatch(args)
    if repl_state is not None:
        cmd = getattr(args, "command", None)
        if cmd == "login" and code == 0:
            refresh_repl_agents(repl_state)
        elif cmd == "restart" and code == 0:
            refresh_repl_agents(repl_state)
        elif cmd == "stop" and code == 0:
            # 不可调用 refresh_repl_agents：其内部 ensure_runtime() 会再次自动拉起 core。
            repl_state["agents"] = []
            repl_state["agent_idx"] = 0
            repl_state["bound_agent_id"] = ""
        elif cmd == "logout" and code == 0:
            repl_state["agents"] = []
            repl_state["agent_idx"] = 0
            repl_state["bound_agent_id"] = ""
            repl_state["conversation_id"] = None
            repl_state["conversation_title"] = None


def build_parser(*, exit_on_error: bool = True) -> argparse.ArgumentParser:
    kwargs: dict[str, Any] = {
        "description": (
            "Flops 命令行：只与本机 Core 通信（默认 http://127.0.0.1:18300），"
            "大流量网盘读写不经 Flops Web 转发。\n"
            "不带参数启动进入交互对话；带子命令则为一次性执行（login / session / drive …）。"
        ),
        "formatter_class": argparse.RawDescriptionHelpFormatter,
        "epilog": (
            "常用示例：\n"
            "  %(prog)s login --user-id <id> --password <pwd>\n"
            "  %(prog)s session\n"
            "  %(prog)s chat --message \"你好\"\n"
            "  %(prog)s drive ls\n"
            "  %(prog)s drive download REF -o /path/to/file   # REF 形态见 %(prog)s drive --help\n"
            "  %(prog)s install claude\n"
            "  %(prog)s install list\n"
            "\n"
            "子命令详解：%(prog)s <子命令> --help\n"
            "网盘专题：%(prog)s drive --help 与 %(prog)s drive download --help\n"
            "交互内建说明：启动时不带参数，输入 /help 或 /core help\n"
            "维护文档：python_cli/README.md、仓库 docs/core-api.md"
        ),
    }
    if sys.version_info >= (3, 9):
        kwargs["exit_on_error"] = exit_on_error
    parser = argparse.ArgumentParser(**kwargs)
    sub = parser.add_subparsers(dest="command", required=True, title="子命令", metavar="<命令>")

    login = sub.add_parser("login", help="Login via python core")
    login.add_argument("--user-id", required=True)
    login.add_argument("--password", required=True)
    login.add_argument("--server", default=DEFAULT_SERVER_URL)
    login.add_argument("--device-name", default="FlopsDesktopCLI")

    network = sub.add_parser("network", help="Core-owned network preferences (does not auto-start Core)")
    network.add_argument("action", choices=["status", "on", "off"], default="status", nargs="?")
    ports_cli.add_ports_parser(sub)
    sub.add_parser("logout", help="Clear local session")
    sub.add_parser(
        "restart",
        help="Kill process(es) listening on the core TCP port and start runtime again (no core API)",
    )
    sub.add_parser(
        "stop",
        help="Kill process(es) listening on the core TCP port only; do not start runtime (for manual python core)",
    )
    upgrade_p = sub.add_parser(
        "update",
        aliases=["upgrade"],
        help="Update flops CLI in-place via the server install script (curl … | bash).",
    )
    upgrade_p.add_argument(
        "--beta", action="store_true",
        help="Install latest beta (uploaded but not yet published) instead of stable.",
    )
    upgrade_p.add_argument(
        "--version", dest="version", metavar="X.Y.Z", default="",
        help="Install this exact version (published or beta); overrides --beta.",
    )
    sub.add_parser("session", help="Show current local session")

    model = sub.add_parser("model", help="Show current user's model config (requires login)")
    model.add_argument("--json", action="store_true", help="Output full JSON")

    allowlist = sub.add_parser("allowlist", help="View or set model allowlist (requires login)")
    allowlist.add_argument("--set", dest="set_ids", metavar="IDS", help="Comma-separated model IDs to set as allowlist")
    allowlist.add_argument("--json", action="store_true", help="Output full JSON")

    chat = sub.add_parser("chat", help="Send one chat message")
    chat.add_argument("--message", required=True)
    chat.add_argument("--conversation-id")
    chat.add_argument("--json", action="store_true")

    drive_epilog = (
        "子命令概览：\n"
        "  ls       列出目录（默认网盘根）。--parent 为文件夹路径，或 id=<UUID>/裸 UUID。\n"
        "  upload    上传本地文件；--parent 目标目录；--share 上传后即为公开分享。\n"
        "  configure 对已存在文件/文件夹设置公开分享：REF + --shared 或 --share [on|off]（默认 on）。\n"
        "  download 下载到本机。REF 支持多种形式（完整参数说明见 %(prog)s download --help）：\n"
        "           · 自身网盘路径：公司资料/a.pdf（前导 / 可选；含空格请加引号）\n"
        "           · drive://<用户ID|~>/路径   （~ 表示自己；必须显式用户段）\n"
        "           · id=<UUID>（整串无斜杠；裸 UUID 不再作为 ID）\n"
        "           · https://drive.xenotech.studio/<用户>/路径\n"
        "           · https://*.myqcloud.com/... 腾讯云 COS 直链（可不登录）\n"
        "\n"
        "说明：ls / upload / configure / 下载「自身网盘路径」需已登录；他人公开路径按服务端 publicShare；"
        "COS 直链下载可不依赖登录。\n"
    )
    drive = sub.add_parser(
        "drive",
        help="FlowDrive 网盘：ls 经代理；upload/download 由 Core 直连存储",
        description=(
            "FlowDrive 网盘。列表元数据经 Core→Flops 代理；"
            "上传与下载正文由 Core 直连网盘 API / COS。"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=drive_epilog,
    )
    dsub = drive.add_subparsers(
        dest="drive_cmd",
        required=True,
        title="drive 子命令",
        metavar="<ls|upload|configure|download>",
    )
    d_ls = dsub.add_parser("ls", help="列出目录（默认网盘根）")
    d_ls.add_argument(
        "--parent",
        dest="parent_id",
        default=None,
        metavar="REF",
        help="目录：网页路径 文件夹/子目录、或 id=<UUID>、或裸 UUID（默认网盘根）",
    )
    d_ls.add_argument("--json", action="store_true")
    d_up = dsub.add_parser("upload", help="上传本机文件到网盘某目录")
    d_up.add_argument("paths", nargs="+", metavar="PATH")
    d_up.add_argument(
        "--parent",
        dest="parent_id",
        default=None,
        metavar="REF",
        help="目标目录：同 ls --parent（默认网盘根）",
    )
    d_up.add_argument(
        "--share",
        action="store_true",
        help="上传成功后标记为公开分享（同一批文件均生效）",
    )
    d_up.add_argument("--json", action="store_true")
    d_cf = dsub.add_parser("configure", help="调整已存在文件/文件夹的公开分享等选项")
    d_cf.add_argument(
        "ref",
        metavar="REF",
        help="目标：网盘路径（最后一段为文件名）或 id=<UUID> / 裸 UUID",
    )
    _cf = d_cf.add_mutually_exclusive_group(required=True)
    _cf.add_argument(
        "--shared",
        action="store_true",
        help="打开公开分享（等同 --share 或 --share on）",
    )
    _cf.add_argument(
        "--share",
        nargs="?",
        const="on",
        choices=["on", "off"],
        dest="share_switch",
        metavar="on|off",
        help="公开分享：on 或不写参数为打开，off 为关闭",
    )
    d_cf.add_argument("--json", action="store_true")
    d_dl = dsub.add_parser("download", help="从网盘下载文件到本机")
    d_dl.add_argument(
        "ref",
        metavar="REF",
        help=(
            "引用：自身路径 [/]公司资料/foo.pdf | drive://<user|~>/<path> | "
            "id=<UUID>（严格、无斜杠）| https://drive.xenotech.studio/<user>/<path> | "
            "https://*.myqcloud.com/...（路径含空格/中文请加引号）"
        ),
    )
    d_dl.add_argument("-o", "--output", dest="output", default=None, help="本地保存路径")
    d_dl.add_argument("--json", action="store_true")

    install_agents.add_install_subparser(sub)
    coding_cli.add_parser(sub)
    return parser


def dispatch(args: argparse.Namespace) -> int:
    if args.command == "coding":
        return coding_cli.dispatch(args)
    if args.command == "ports":
        return ports_cli.run_ports(args)
    if args.command == "network":
        return run_network(args.action)
    if args.command == "login":
        return run_login(args)
    if args.command == "logout":
        return run_logout()
    if args.command == "restart":
        return run_core_restart()
    if args.command == "stop":
        return run_core_stop()
    if args.command in ("update", "upgrade"):
        ch = "beta" if getattr(args, "beta", False) else "stable"
        return run_upgrade(channel=ch, version=(getattr(args, "version", "") or ""))
    if args.command == "session":
        return run_session()
    if args.command == "model":
        return run_model(args)
    if args.command == "allowlist":
        return run_allowlist(args)
    if args.command == "chat":
        return run_chat(args)
    if args.command == "drive":
        return run_drive(args)
    if args.command == "install":
        return install_agents.dispatch(args)
    return 1


def handle_interactive_line(
    line: str, state: Dict[str, Any], parser: argparse.ArgumentParser
) -> Optional[int]:
    """处理一行输入；返回 0 表示退出 REPL，None 表示继续。"""
    line = line.strip()
    if not line:
        return None
    if line.startswith("/"):
        low = line.lower()
        if low in ("/exit", "/quit", "/q"):
            return 0
        if low in ("/help", "/?"):
            print_interactive_help()
            return None
        if low in ("/agent", "/next", "/a"):
            repl_notify_agent_cycle(state)
            return None
        if low in ("/history", "/hist"):
            repl_load_and_print_conversation_history(state)
            return None
        if line == "/core" or line.startswith("/core "):
            rest = line[5:].strip() if len(line) > 5 else ""
            run_core_slash_line(rest, parser, state)
            return None
        if line == "/executer" or line.startswith("/executer "):
            rest = line[9:].strip() if len(line) > 9 else ""
            run_executer_slash_line(rest)
            return None
        if line == "/executor" or line.startswith("/executor "):
            rest = line[9:].strip() if len(line) > 9 else ""
            run_executer_slash_line(rest)
            return None
        if line == "/skills" or line.startswith("/skills "):
            rest = line[7:].strip() if len(line) > 7 else ""
            run_skills_slash_line(rest)
            return None
        if low.split(maxsplit=1)[0] in ("/update", "/upgrade"):
            parts = line.split(maxsplit=1)
            run_upgrade_slash_line(parts[1] if len(parts) > 1 else "")
            return None
        print(
            "未知指令。可用 /core …、/executer …、/skills …、/update …（例：/skills show、/update beta），/help 查看说明。",
            file=sys.stderr,
        )
        return None
    run_chat_repl_line(line, state)
    return None


def _run_interactive_plain(state: Dict[str, Any], parser: argparse.ArgumentParser) -> int:
    if not _HAS_PROMPT_TOOLKIT:
        print(
            "提示：安装 prompt_toolkit 后可使用 Tab 补全命令、F2 切换 agent：pip install -r python_cli/requirements.txt",
            file=sys.stderr,
        )
    while True:
        try:
            line = input(repl_prompt_plain(state))
        except (EOFError, KeyboardInterrupt):
            print()
            return 0
        ex = handle_interactive_line(line, state, parser)
        if ex == 0:
            return 0


def _run_interactive_pt(state: Dict[str, Any], parser: argparse.ArgumentParser) -> int:
    assert Keys is not None
    bindings = KeyBindings()

    def _on_agent_hotkey(event: object) -> None:
        repl_notify_agent_cycle(state)
        event.app.invalidate()  # type: ignore[attr-defined]

    def _on_tab_complete(event: object) -> None:
        buf = event.app.current_buffer  # type: ignore[attr-defined]
        before = buf.text[: buf.cursor_position]
        if before.startswith("/"):
            completed, candidates = _compute_slash_completion(before)
            state["_tab_completion_candidates"] = candidates if len(candidates) > 1 else []
            if completed is not None:
                buf.text = completed + buf.text[buf.cursor_position :]
                buf.cursor_position = len(completed)
            event.app.invalidate()  # type: ignore[attr-defined]
            return
        state["_tab_completion_candidates"] = []
        # 非 slash 命令：保持老行为（空输入时切 agent），避免打断聊天输入体验。
        if not buf.text:
            _on_agent_hotkey(event)
            return
        buf.insert_text("\t")

    # Tab 用于命令补全；F2 用于切换 agent。
    bindings.add(Keys.ControlI, eager=True)(_on_tab_complete)
    bindings.add("f2", eager=True)(_on_agent_hotkey)

    def _on_esc_open_conversation_list(event: object) -> None:
        # 避免误触：仅当输入为空时打开列表（与多数「Esc 返回」习惯一致）。
        from prompt_toolkit.application.run_in_terminal import run_in_terminal

        buf = event.app.current_buffer  # type: ignore[attr-defined]
        if buf.text:
            return

        # 不用 exit() 结束 prompt：在同一次 PromptSession 内用 run_in_terminal 跑列表，
        # 返回后重绘 message（灰行 + To:），随会话更新。
        # in_executor=True：回调若在主协程里同步执行，内层 Application.run() 会 asyncio.run()
        # 与当前事件循环冲突；放到线程里则无嵌套 loop 问题。
        def _pick() -> None:
            run_repl_conversation_picker_pt(state)

        run_in_terminal(_pick, in_executor=True)

    bindings.add(Keys.Escape, eager=True)(_on_esc_open_conversation_list)

    session = PromptSession(
        key_bindings=bindings,
        completer=None,
        complete_while_typing=False,
        erase_when_done=True,
    )

    def _invalidate_on_buffer_text_changed(_buf: object) -> None:
        state["_tab_completion_candidates"] = []
        get_app().invalidate()

    session.default_buffer.on_text_changed += _invalidate_on_buffer_text_changed

    from prompt_toolkit.patch_stdout import patch_stdout

    with patch_stdout():
        while True:
            try:
                line = session.prompt(
                    message=lambda: repl_pt_prompt_message_html(
                        state, session.default_buffer.text
                    )
                )
            except (EOFError, KeyboardInterrupt):
                print()
                return 0

            stripped = line.strip()
            if not stripped:
                continue

            if stripped.startswith("/"):
                ex = handle_interactive_line(line, state, parser)
                if ex == 0:
                    return 0
                continue

            if state.get("_repl_chat_busy"):
                print("[repl] 上一条仍在回复中，请稍候再发送。", flush=True)
                continue

            prep = _repl_chat_prepare(stripped, state)
            if prep is None:
                continue

            payload, dn = prep
            _repl_print_transcript_user_turn(dn, stripped)
            state["_repl_chat_busy"] = True

            def _chat_worker() -> None:
                try:
                    _repl_chat_http_and_print(
                        payload,
                        dn,
                        state,
                        tty=sys.stdout.isatty(),
                        stream_via_print=True,
                        echo_user_plain=False,
                    )
                finally:
                    state["_repl_chat_busy"] = False

            threading.Thread(target=_chat_worker, daemon=True).start()


def run_interactive() -> int:
    """无参数：对话模式；普通行发聊天，`/core …` 为系统指令。"""
    parser = build_parser(exit_on_error=False) if sys.version_info >= (3, 9) else build_parser()
    state = default_repl_state()
    if not _HAS_PROMPT_TOOLKIT:
        print(
            "Flops CLI — 对话模式。提示符为 To: <显示名> >；"
            "多 agent 时可用 F2 切换（需 prompt_toolkit），亦可随时输入 /agent；"
            "系统指令用 /core（如 /core status、/core restart）。/help 说明，/exit 退出。"
        )
    if not is_logged_in():
        prompt_login_interactive(state)
    # 安全登录门：已登录但缺 K_user（非密码登录）→ 引导退出并重新登录（加密/自主触发依赖 K_user）
    ensure_secure_login(state)
    refresh_repl_agents(state)
    if _HAS_PROMPT_TOOLKIT:
        print(
            "Flops CLI — /help 说明；Tab 补全命令；Esc 会话；/history 重载；F2·/agent 切 agent；/exit 退出。"
        )
    print_interactive_core_hint()
    if _HAS_PROMPT_TOOLKIT:
        return _run_interactive_pt(state, parser)
    return _run_interactive_plain(state, parser)


def _configure_stdio_utf8() -> None:
    """非 UTF-8 控制台（Windows GBK / cp437 等）下避免 print/help 因 ✓、中文等崩掉。"""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if not callable(reconfigure):
            continue
        try:
            reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def main() -> int:
    _configure_stdio_utf8()
    if sys.argv[1:2] in (["network"], ["ports"], ["coding"]):
        return dispatch(build_parser().parse_args())
    _print_cli_version_hint_if_outdated()
    # Pillar 3 (0.1.0):server 上有更高 stable 版本时 banner 提示,交互模式 prompt 一键升级。
    # 网络/解析任何错误都 silent fall through;不阻断启动。
    interactive = len(sys.argv) <= 1
    try:
        _maybe_prompt_self_update(interactive=interactive)
    except Exception:
        pass
    if interactive:
        return run_interactive()
    parser = build_parser()
    args = parser.parse_args()
    return dispatch(args)


if __name__ == "__main__":
    raise SystemExit(main())
