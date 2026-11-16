#!/usr/bin/env python3
"""``flops install <agent>``：一键安装第三方 coding agent CLI（claude / codex / cursor）。

与官方安装方式一致（curl|bash / irm|iex），额外提供：
- ``--proxy HOST:PORT``：安装过程本身（下载）走这个代理；
- ``--setup-proxy HOST:PORT``：装好后把代理写进该产品自己的配置文件；
- 装完自动做一次轻量、非交互的登录状态探测，未登录则打印对应登录命令。

AGENTS 注册表驱动：新增一个 agent 只需在 AGENTS 里加一条 + 写对应的
detect_login/setup_proxy/proxy_configured 三个小函数，驱动逻辑
（_do_install/run_install_list）不用改。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

HOME = Path.home()


def _eprint(*args: Any, **kwargs: Any) -> None:
    kwargs.setdefault("file", sys.stderr)
    print(*args, **kwargs)


# ---------------------------------------------------------------------------
# 代理相关小工具
# ---------------------------------------------------------------------------

def _full_http_proxy_url(value: str) -> str:
    v = value.strip()
    return v if "://" in v else f"http://{v}"


def _proxy_env_vars(value: str) -> Dict[str, str]:
    """安装期注入子进程 env 用：curl 认小写 http_proxy/https_proxy/all_proxy。"""
    v = value.strip()
    if "://" in v:
        _, _, hostport = v.partition("://")
        http_url = v
    else:
        hostport = v
        http_url = f"http://{v}"
    return {
        "https_proxy": http_url,
        "http_proxy": http_url,
        "all_proxy": f"socks5://{hostport}",
    }


def _merge_json_env(path: Path, updates: Dict[str, str]) -> bool:
    """把 updates 合并进 path 这份 JSON 的顶层 "env" 对象，其余键原样保留。

    返回 False 表示文件已存在但不是合法 JSON——为避免破坏内容，跳过写入。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    data: Dict[str, Any] = {}
    if path.exists():
        raw = path.read_text(encoding="utf-8").strip()
        if raw:
            try:
                data = json.loads(raw)
            except json.JSONDecodeError:
                return False
    if not isinstance(data, dict):
        return False
    env = data.get("env")
    if not isinstance(env, dict):
        env = {}
    env.update(updates)
    data["env"] = env
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    return True


def _merge_dotenv(path: Path, updates: Dict[str, str]) -> None:
    """dotenv 格式 merge：已存在的键原地替换值，其余行（含注释）原样保留，新键追加到末尾。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    lines: List[str] = path.read_text(encoding="utf-8").splitlines() if path.exists() else []
    remaining = dict(updates)
    out: List[str] = []
    for line in lines:
        stripped = line.strip()
        key = stripped.split("=", 1)[0].strip() if ("=" in stripped and not stripped.startswith("#")) else None
        if key and key in remaining:
            out.append(f"{key}={remaining.pop(key)}")
        else:
            out.append(line)
    for key, value in remaining.items():
        out.append(f"{key}={value}")
    path.write_text("\n".join(out) + "\n", encoding="utf-8")


# ---------------------------------------------------------------------------
# 每个 agent 的登录检测 / 代理配置（均为轻量文件读取，不发起交互式子进程）
# ---------------------------------------------------------------------------

def _detect_claude_login() -> bool:
    creds = HOME / ".claude" / ".credentials.json"
    try:
        if creds.exists():
            data = json.loads(creds.read_text(encoding="utf-8") or "{}")
            if isinstance(data, dict) and data:
                return True
    except (OSError, json.JSONDecodeError):
        pass
    # macOS 上 Claude Code 把凭据存进系统 Keychain（Claude Code-credentials），
    # 上面那份文件本就不存在；改看 ~/.claude.json 的 oauthAccount 是否有内容。
    try:
        state = HOME / ".claude.json"
        if state.exists():
            data = json.loads(state.read_text(encoding="utf-8") or "{}")
            oauth = data.get("oauthAccount") if isinstance(data, dict) else None
            if isinstance(oauth, dict) and oauth:
                return True
    except (OSError, json.JSONDecodeError):
        pass
    return False


def _setup_claude_proxy(proxy: str) -> None:
    url = _full_http_proxy_url(proxy)
    path = HOME / ".claude" / "settings.json"
    ok = _merge_json_env(path, {"HTTPS_PROXY": url, "HTTP_PROXY": url})
    if ok:
        _eprint(f"[install:claude] 已把代理写入 {path}（env.HTTPS_PROXY / env.HTTP_PROXY）")
    else:
        _eprint(f"[install:claude] ⚠ {path} 内容不是合法 JSON，为避免破坏原内容已跳过写入，请手动检查。")


def _claude_proxy_configured() -> Optional[bool]:
    path = HOME / ".claude" / "settings.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except (OSError, json.JSONDecodeError):
        return False
    env = data.get("env") if isinstance(data, dict) else None
    return bool(isinstance(env, dict) and (env.get("HTTPS_PROXY") or env.get("HTTP_PROXY")))


def _detect_codex_login() -> bool:
    path = HOME / ".codex" / "auth.json"
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except (OSError, json.JSONDecodeError):
        return False
    return bool(isinstance(data, dict) and (data.get("tokens") or data.get("OPENAI_API_KEY")))


def _setup_codex_proxy(proxy: str) -> None:
    # codex 的 config.toml 里没有「上游代理地址」这个字段——
    # features.network_proxy.* 是它给沙箱执行的命令做域名防火墙用的本地代理，
    # 跟 codex 自己连 API 的出站无关。codex 自己的出站走标准环境变量，
    # 而它在启动时会加载 $CODEX_HOME/.env（等价于本机已验证在用的写法），
    # 这才是「codex 自己支持的配置」，不是随手塞进 shell profile。
    url = _full_http_proxy_url(proxy)
    path = HOME / ".codex" / ".env"
    _merge_dotenv(path, {"HTTP_PROXY": url, "HTTPS_PROXY": url})
    _eprint(f"[install:codex] 已把代理写入 {path}（codex 启动时会加载 $CODEX_HOME/.env）")


def _codex_proxy_configured() -> Optional[bool]:
    path = HOME / ".codex" / ".env"
    if not path.exists():
        return False
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return False
    return bool(re.search(r"(?m)^(HTTPS_PROXY|HTTP_PROXY)=\S+", text))


def _detect_cursor_login() -> bool:
    path = HOME / ".cursor" / "cli-config.json"
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except (OSError, json.JSONDecodeError):
        return False
    auth = data.get("authInfo") if isinstance(data, dict) else None
    return bool(isinstance(auth, dict) and (auth.get("email") or auth.get("userId")))


def _cursor_proxy_configured() -> Optional[bool]:
    return None  # 走 GUI 管理，CLI 侧无从判断，list 表格里显示不支持命令行配置


# ---------------------------------------------------------------------------
# 注册表
# ---------------------------------------------------------------------------

AGENT_ORDER: List[str] = ["claude", "codex", "cursor", "agy"]

AGENTS: Dict[str, Dict[str, Any]] = {
    "claude": {
        "label": "Claude Code",
        "bin": "claude",
        "install_unix": "curl -fsSL https://claude.ai/install.sh | bash",
        "install_windows_url": "https://claude.ai/install.ps1",
        "detect_login": _detect_claude_login,
        "setup_proxy": _setup_claude_proxy,
        "proxy_configured": _claude_proxy_configured,
        "login_hint": "运行 `claude` 并按提示完成浏览器登录，或 `claude setup-token` 生成长期 token",
    },
    "codex": {
        "label": "Codex CLI",
        "bin": "codex",
        "install_unix": "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
        "install_windows_url": "https://chatgpt.com/codex/install.ps1",
        "detect_login": _detect_codex_login,
        "setup_proxy": _setup_codex_proxy,
        "proxy_configured": _codex_proxy_configured,
        "login_hint": "运行 `codex login` 完成 ChatGPT 登录，或 `codex login --api-key sk-…`",
    },
    "cursor": {
        "label": "Cursor CLI",
        "bin": "cursor-agent",
        "install_unix": "curl https://cursor.com/install -fsSL | bash",
        "install_windows_url": "https://cursor.com/install?win32=true",
        "detect_login": _detect_cursor_login,
        "setup_proxy": None,  # 不支持命令行配置代理，需在 GUI 中配置
        "proxy_configured": _cursor_proxy_configured,
        "login_hint": "运行 `cursor-agent login` 完成浏览器登录，或设置 `CURSOR_API_KEY` / `--api-key`",
    },
    "agy": {
        "label": "Antigravity CLI", "bin": "agy",
        "install_unix": "curl -fsSL https://antigravity.google/cli/install.sh | bash",
        "install_windows_url": "https://antigravity.google/cli/install.ps1",
        "detect_login": lambda: False,
        # agy has no documented persistent proxy configuration.  --setup-proxy
        # must therefore fail rather than creating a product-local fiction.
        "setup_proxy": None, "proxy_configured": lambda: None,
        "login_hint": "运行 `agy` 并按官方交互提示完成登录；无头模式只使用已缓存的凭据",
    },
}


# ---------------------------------------------------------------------------
# 安装执行（Unix 直接 shell 管道；Windows 走 powershell 子进程）
# ---------------------------------------------------------------------------

def _run_install_unix(agent_key: str, cmd: str, proxy: Optional[str]) -> int:
    env = os.environ.copy()
    if agent_key == "codex":
        # 官方脚本会直接读 /dev/tty，DEVNULL 之外还需显式禁用交互。
        env["CODEX_NON_INTERACTIVE"] = "1"
    if proxy:
        env.update(_proxy_env_vars(proxy))
        _eprint(f"[install:{agent_key}] 安装过程使用代理 {proxy}")
    _eprint(f"[install:{agent_key}] ⬇️  下载并执行安装脚本 ...")
    if agent_key == "agy":
        # The official script calls `agy install` after placing the binary. That
        # command edits shell profiles even when --dir is used, which violates
        # flops install's no-global-shell contract. Execute the verified official
        # downloader with only that handoff removed; fail closed if its layout
        # changes instead of guessing a download URL or mutating profiles.
        with tempfile.TemporaryDirectory(prefix="flops-agy-installer-") as tmp:
            script = Path(tmp) / "install.sh"
            try:
                import urllib.request
                with urllib.request.urlopen("https://antigravity.google/cli/install.sh", timeout=30) as response:
                    source = response.read().decode("utf-8")
            except Exception as exc:
                _eprint(f"[install:agy] 下载官方安装脚本失败：{exc}")
                return 1
            marker = '"$BINARY_PATH" install'
            if marker not in source:
                _eprint("[install:agy] 官方脚本结构已变化，拒绝跳过其 shell-profile 修改；未安装。")
                return 1
            source = source.replace(marker, ': # Flops: do not mutate shell profiles', 2)
            script.write_text(source, encoding="utf-8")
            return subprocess.call(["bash", str(script)], env=env, stdin=subprocess.DEVNULL)
    # curl ... | bash/sh 需要 pipefail，避免 curl 失败被接收端的成功退出码掩盖。
    # 必须显式使用 bash：shell=True 默认的 /bin/sh 在 Ubuntu 上是 dash，不支持 pipefail。
    # 禁止安装脚本读取用户终端输入，避免确认后启动需要 TTY 的 TUI。
    if shutil.which("bash"):
        return subprocess.call(["bash", "-c", f"set -o pipefail; {cmd}"], env=env, stdin=subprocess.DEVNULL)
    _eprint(f"[install:{agent_key}] 未找到 bash，跳过 pipefail 保护")
    return subprocess.call(["sh", "-c", cmd], env=env, stdin=subprocess.DEVNULL)


def _windows_install_command(agent_key: str, proxy: Optional[str]) -> str:
    url = AGENTS[agent_key]["install_windows_url"]
    if not proxy:
        return f"$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; irm '{url}' | iex"
    # irm 管道形式不支持 -Proxy；用 DefaultWebProxy + 环境变量走代理，保持
    # 「irm | iex」纯内存管道（不落盘），避免杀软把 OutFile+&tmp 当投放器拦截。
    proxy_url = _full_http_proxy_url(proxy)
    return (
        "$ErrorActionPreference = 'Stop'; "
        "$ProgressPreference = 'SilentlyContinue'; "
        f"$env:HTTP_PROXY = '{proxy_url}'; $env:HTTPS_PROXY = '{proxy_url}'; "
        f"[System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy('{proxy_url}'); "
        f"irm '{url}' | Out-String | iex"
    )


def _run_install_windows(agent_key: str, proxy: Optional[str]) -> int:
    cmd = _windows_install_command(agent_key, proxy)
    _eprint(f"[install:{agent_key}] ⬇️  执行安装命令（PowerShell）...")
    env = os.environ.copy()
    if agent_key == "codex":
        env["CODEX_NON_INTERACTIVE"] = "1"
    try:
        # 与 Unix 一致：禁止交互提示吃掉终端输入并尝试启动 TUI。
        return subprocess.call(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", cmd],
            env=env, stdin=subprocess.DEVNULL,
        )
    except FileNotFoundError:
        _eprint(f"[install:{agent_key}] ❌ 未找到 powershell.exe。")
        return 1


def _run_install(agent_key: str, proxy: Optional[str]) -> int:
    agent = AGENTS[agent_key]
    if sys.platform.startswith("win"):
        return _run_install_windows(agent_key, proxy)
    return _run_install_unix(agent_key, agent["install_unix"], proxy)


# ---------------------------------------------------------------------------
# 状态探测 + 驱动逻辑
# ---------------------------------------------------------------------------

def _resolve_bin(bin_name: str) -> Optional[str]:
    exe = shutil.which(bin_name)
    if exe:
        return exe
    fallback = HOME / ".local" / "bin" / bin_name
    return str(fallback) if fallback.exists() else None


def _detect_installed(exe: str) -> Tuple[bool, str]:
    try:
        proc = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return True, ""
    out = (proc.stdout or proc.stderr or "").strip()
    return True, (out.splitlines()[0].strip() if out else "")


def _agent_status(agent_key: str) -> Dict[str, Any]:
    agent = AGENTS[agent_key]
    exe = _resolve_bin(agent["bin"])
    installed, version = _detect_installed(exe) if exe else (False, "")
    return {
        "installed": installed,
        "version": version,
        "logged_in": agent["detect_login"]() if installed else False,
        "proxy_configured": agent["proxy_configured"](),
    }


def _do_install(agent_key: str, args: argparse.Namespace) -> int:
    agent = AGENTS[agent_key]
    if args.setup_proxy is not None and agent["setup_proxy"] is None:
        _eprint(
            f"[install:{agent_key}] 错误：{agent_key} 不支持命令行配置代理（--setup-proxy）。"
            "请到 Cursor 应用「设置 → Network / HTTP Proxy」手动配置。"
            "如果要安装 cursor，去掉 --setup-proxy 参数即可；"
            "--proxy（安装期走代理）仍支持。"
        )
        return 2
    label = agent["label"]
    status = _agent_status(agent_key)
    if status["installed"] and not args.force:
        ver = f"（{status['version']}）" if status["version"] else ""
        _eprint(f"[install:{agent_key}] {label} 已安装{ver}，跳过安装。如需更新请加 --force。")
    else:
        if status["installed"]:
            _eprint(f"[install:{agent_key}] {label} 已安装，--force 触发重装/更新 ...")
        rc = _run_install(agent_key, args.proxy)
        if rc != 0:
            _eprint(f"[install:{agent_key}] ❌ 安装失败（exit {rc}）。")
            return rc
        _eprint(f"[install:{agent_key}] ✅ {label} 安装完成。")

    if args.setup_proxy:
        agent["setup_proxy"](args.setup_proxy)

    if agent["detect_login"]():
        _eprint(f"[install:{agent_key}] ✓ 已登录")
    else:
        _eprint(f"[install:{agent_key}] ⚠ 需要登录：{agent['login_hint']}")
    return 0


def _print_status_table(rows: List[Tuple[str, Dict[str, Any]]]) -> None:
    headers = ("AGENT", "名称", "已安装", "版本", "已登录", "代理已配置")
    # 用 ASCII，避免中文 Windows 控制台默认 GBK 对 ✓/✗ 抛 UnicodeEncodeError。
    yes, no = "yes", "-"
    body: List[Tuple[str, ...]] = []
    for key, status in rows:
        proxy_val = status["proxy_configured"]
        proxy_cell = (
            "不支持（GUI 配置）" if AGENTS[key]["setup_proxy"] is None
            else (yes if proxy_val else no)
        )
        body.append((
            key,
            AGENTS[key]["label"],
            yes if status["installed"] else no,
            status["version"] or "-",
            (yes if status["logged_in"] else no) if status["installed"] else "-",
            proxy_cell,
        ))
    widths = [max(len(h), *(len(r[i]) for r in body)) for i, h in enumerate(headers)]

    def _row(cells: Tuple[str, ...]) -> str:
        return "  ".join(c.ljust(w) for c, w in zip(cells, widths))

    print(_row(headers))
    print(_row(tuple("-" * w for w in widths)))
    for r in body:
        print(_row(r))


def run_install_list() -> int:
    rows = [(key, _agent_status(key)) for key in AGENT_ORDER]
    _print_status_table(rows)
    return 0


# ---------------------------------------------------------------------------
# argparse 接线
# ---------------------------------------------------------------------------

def add_install_subparser(sub: "argparse._SubParsersAction[Any]") -> None:
    install_epilog = (
        "示例：\n"
        "  %(prog)s claude\n"
        "  %(prog)s claude --proxy 127.0.0.1:7890 --setup-proxy 127.0.0.1:7890\n"
        "  %(prog)s codex --force\n"
        "  %(prog)s list\n"
    )
    install = sub.add_parser(
        "install",
        help="一键安装 coding agent（claude / codex / cursor）",
        description="一键安装第三方 coding agent CLI：下载安装、可选走代理、装好后可写入代理配置并提示登录方式。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=install_epilog,
    )
    isub = install.add_subparsers(
        dest="install_cmd", required=True, title="agent", metavar="<claude|codex|cursor|list>"
    )
    for key in AGENT_ORDER:
        p = isub.add_parser(key, help=f"安装 {AGENTS[key]['label']}")
        p.add_argument(
            "--proxy", metavar="HOST:PORT", default=None,
            help="安装过程本身走这个代理（下载走代理）",
        )
        p.add_argument(
            "--setup-proxy", dest="setup_proxy", metavar="HOST:PORT", default=None,
            help=(
                "不支持；请到 Cursor 应用「设置 → Network / HTTP Proxy」手动配置"
                if AGENTS[key]["setup_proxy"] is None
                else "装好后把代理写进该产品自己的配置文件（装完即用）"
            ),
        )
        p.add_argument("--force", action="store_true", help="已安装时仍强制重装/更新")
    isub.add_parser("list", help="列出支持的 agent 与安装状态（已安装/版本/已登录/代理已配置）")


def dispatch(args: argparse.Namespace) -> int:
    if args.install_cmd == "list":
        return run_install_list()
    return _do_install(args.install_cmd, args)
