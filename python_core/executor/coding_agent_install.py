"""Fixed vendor installers shared by Core jobs and the legacy CLI command."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import shlex
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from urllib.parse import urlsplit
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
    """Give both the downloader and the vendor script one HTTP(S) proxy."""
    v = value.strip()
    url = _full_http_proxy_url(v)
    return {key: url for key in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")}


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


def _setup_native_proxy(agent, proxy):
    from .coding_agent_proxy import AgentProxySettings, proxy_url
    settings = AgentProxySettings(HOME)
    settings.legacy_setup(agent, proxy_url(proxy))
    _eprint(f"[install:{agent}] 已写入 {settings.read(agent).path}")


def _native_proxy_configured(agent):
    from .coding_agent_proxy import AgentConfigError, AgentProxySettings, HTTP_KEYS
    try:
        snapshot = AgentProxySettings(HOME).read(agent)
        return any(snapshot.values.get(key) for key in HTTP_KEYS)
    except AgentConfigError:
        return False


def _detect_codex_login() -> bool:
    path = HOME / ".codex" / "auth.json"
    if not path.exists():
        return False
    try:
        data = json.loads(path.read_text(encoding="utf-8") or "{}")
    except (OSError, json.JSONDecodeError):
        return False
    return bool(isinstance(data, dict) and (data.get("tokens") or data.get("OPENAI_API_KEY")))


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
        "install_unix_url": "https://claude.ai/install.sh", "install_unix_shell": "/bin/bash",
        "install_windows_url": "https://claude.ai/install.ps1",
        "detect_login": _detect_claude_login,
        "setup_proxy": lambda url: _setup_native_proxy("claude", url),
        "proxy_configured": lambda: _native_proxy_configured("claude"),
        "login_hint": "运行 `claude` 并按提示完成浏览器登录，或 `claude setup-token` 生成长期 token",
    },
    "codex": {
        "label": "Codex CLI",
        "bin": "codex",
        "install_unix_url": "https://chatgpt.com/codex/install.sh", "install_unix_shell": "/bin/sh",
        "install_windows_url": "https://chatgpt.com/codex/install.ps1",
        "detect_login": _detect_codex_login,
        "setup_proxy": lambda url: _setup_native_proxy("codex", url),
        "proxy_configured": lambda: _native_proxy_configured("codex"),
        "login_hint": "运行 `codex login` 完成 ChatGPT 登录，或 `codex login --api-key sk-…`",
    },
    "cursor": {
        "label": "Cursor CLI",
        "bin": "cursor-agent",
        "install_unix_url": "https://cursor.com/install", "install_unix_shell": "/bin/bash",
        "install_windows_url": "https://cursor.com/install?win32=true",
        "detect_login": _detect_cursor_login,
        "setup_proxy": None,  # 不支持命令行配置代理，需在 GUI 中配置
        "proxy_configured": _cursor_proxy_configured,
        "login_hint": "运行 `cursor-agent login` 完成浏览器登录，或设置 `CURSOR_API_KEY` / `--api-key`",
    },
    "agy": {
        "label": "Antigravity CLI", "bin": "agy",
        "install_unix_url": "https://antigravity.google/cli/install.sh", "install_unix_shell": "/bin/bash",
        "install_windows_url": "https://antigravity.google/cli/install.ps1",
        "detect_login": lambda: False,
        # agy has no documented persistent proxy configuration.  --setup-proxy
        # must therefore fail rather than creating a product-local fiction.
        "setup_proxy": None, "proxy_configured": lambda: None,
        "login_hint": "运行 `agy` 并按官方交互提示完成登录；无头模式只使用已缓存的凭据",
    },
}


# ---------------------------------------------------------------------------
# 安装执行
# ---------------------------------------------------------------------------

def _install_env(agent_key: str, proxy: Optional[str]) -> Dict[str, str]:
    env = os.environ.copy()
    if agent_key == "codex":
        env["CODEX_NON_INTERACTIVE"] = "1"
    if proxy:
        for key in list(env):
            if key.lower() in ("http_proxy", "https_proxy", "all_proxy", "no_proxy"):
                env.pop(key)
        env.update(_proxy_env_vars(proxy))
    return env


class InstallCancelled(Exception):
    """Core stopped advancing the install job."""


class InstallTimedOut(Exception):
    """A managed installer step exhausted its time or transfer budget."""


class InstallExecution:
    """Track the launched step and own its original POSIX process group."""

    def __init__(self):
        self.cancelled = threading.Event()
        self.progress = None
        self.process_started = False
        self.vendor_started = False
        self.transfer_timed_out = False

    def checkpoint(self):
        if self.cancelled.is_set():
            raise InstallCancelled()

    def run(self, argv, *, timeout, check=False, download_only=False, **kwargs):
        self.checkpoint()
        posix = sys.platform != "win32"
        with subprocess.Popen(argv, start_new_session=posix, **kwargs) as proc:
            self.process_started = True
            if not download_only:
                self.vendor_started = True
            deadline = time.monotonic() + timeout
            try:
                while True:
                    if posix:
                        self.checkpoint()
                    self._report_progress()
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise InstallTimedOut()
                    try:
                        code = proc.wait(timeout=min(0.2, remaining))
                        self._report_progress()
                        break
                    except subprocess.TimeoutExpired:
                        continue
            except (InstallCancelled, InstallTimedOut):
                if posix:
                    self._stop_group(proc)
                else:
                    # On Windows only the timeout reaches here while still running.
                    proc.kill()
                raise
        self.checkpoint()
        if self.transfer_timed_out:
            raise InstallTimedOut()
        if check and code:
            if download_only and code == 28:  # curl operation timed out
                raise InstallTimedOut()
            raise subprocess.CalledProcessError(code, argv)
        return subprocess.CompletedProcess(argv, code)

    @staticmethod
    def _stop_group(proc):
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        except PermissionError:
            proc.kill()
            return
        # Keep our direct child unreaped until the last signal. A vendor may
        # have detached descendants, which are deliberately outside this scope.
        time.sleep(0.3)
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can report EPERM when only the unreaped leader remains.
            proc.kill()

    def _report_progress(self):
        if self.progress is None:
            return
        path, phase = self.progress
        try:
            value = path.read_text(encoding="ascii")
        except (OSError, UnicodeError):
            return
        for stage in ("release_manifest", "release_payload"):
            if value == stage:
                phase(stage)
                return
            if value == stage + "_timeout":
                phase(stage)
                # On the final read the script has already exited. Do not
                # signal a process group after the child was reaped.
                self.transfer_timed_out = True
                return


# Byte-for-byte copies reviewed from the two official AGY installer endpoints.
# A vendor script change requires reviewing and updating the applicable digest.
_AGY_INSTALLER_SHA256 = {
    False: "62966c07365423bd4dc209355060744058fb30d60f5323e2d360e39de64e5042",
    True: "51c2cb4fada22ce0228da71b9506370383d6544bfebcec85fe7616a52b805344",
}


def _verify_agy_installer(source, windows):
    if hashlib.sha256(source).hexdigest() != _AGY_INSTALLER_SHA256[windows]:
        raise ValueError("unreviewed AGY installer bytes")


def _curl_binary():
    return "/usr/bin/curl" if sys.platform == "darwin" else shutil.which(
        "curl.exe" if sys.platform == "win32" else "curl"
    )


def _curl_route(proxy):
    return ["--disable", "--proxy", proxy or "", "--noproxy", "" if proxy else "*",
            "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15",
            "--speed-limit", "1024", "--speed-time", "30"]


def _configure_agy_downloads(source, proxy, phase_file):
    curl = _curl_binary()
    if not curl:
        raise OSError("curl is required for managed AGY downloads")
    route = shlex.join([curl, *_curl_route(proxy)])
    staging = b'STAGING_DIR="$HOME/.cache/antigravity/staging"'
    if source.count(staging) != 1:
        raise ValueError("AGY installer staging layout changed")
    source = source.replace(staging, f"STAGING_DIR={shlex.quote(str(phase_file.parent / 'staging'))}".encode())
    for stage, limit, patterns, args in (
        ("release_manifest", 45, (b'curl -fsSL "$1"', b'wget -q -O - "$1"'), '-- "$1"'),
        ("release_payload", 300, (b'curl -fsSL -o "$dst" "$src"', b'wget -q -O "$dst" "$src"'),
         '-o "$dst" -- "$src"'),
    ):
        status_path = shlex.quote(str(phase_file))
        command = (f"printf '%s' {stage} > {status_path}; "
                   f"if {route} -fsSL --max-time {limit} {args}; then :; "
                   'else rc=$?; if [ "$rc" -eq 28 ]; then '
                   f"printf '%s' {stage}_timeout > {status_path}; fi; " 'return "$rc"; fi')
        for marker in patterns:
            if source.count(marker) != 1:
                raise ValueError("AGY installer download layout changed")
            source = source.replace(marker, command.encode())
    return source


class _HTTPSRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(newurl).scheme != "https":
            raise ValueError("non-HTTPS installer redirect")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _download_installer(url, path, env, explicit_proxy, *, execution=None, direct=False):
    limit = 2 * 1024 * 1024
    if execution is not None:
        curl = _curl_binary()
        if not curl:
            raise OSError("curl is required for managed installs")
        execution.run([curl, *_curl_route(None if direct else env["HTTPS_PROXY"]), "--fail",
                       "--silent", "--show-error", "--location", "--max-time", "30",
                       "--max-filesize", str(limit), "--output", str(path), "--", url],
                      env=env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=35, check=True, download_only=True)
        with path.open("rb") as script:
            source = script.read(limit + 1)
    elif explicit_proxy:
        address = urlsplit(env["HTTPS_PROXY"])
        if address.scheme not in ("http", "https") or not address.hostname or address.port == 0:
            raise ValueError("invalid HTTP(S) proxy")
        curl = "/usr/bin/curl" if sys.platform == "darwin" else shutil.which(
            "curl.exe" if sys.platform == "win32" else "curl"
        )
        if not curl:
            raise OSError("curl is required for explicit proxy downloads")
        # --disable must be first. The explicit environment is private to this
        # install, and --noproxy "" also overrides the client's bypass defaults.
        subprocess.run(
            [curl, "--disable", "--noproxy", "", "--fail", "--silent", "--show-error",
             "--location", "--proto", "=https", "--proto-redir", "=https", "--max-time", "30",
             "--max-filesize", str(limit), "--output", str(path), "--", url],
            env=env, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=35, check=True,
        )
        with path.open("rb") as script:
            source = script.read(limit + 1)
    else:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler(), _HTTPSRedirect())
        with opener.open(url, timeout=30) as response:
            if urlsplit(response.geturl()).scheme != "https":
                raise ValueError("non-HTTPS installer response")
            source = response.read(limit + 1)
    if not source.strip() or len(source) > limit:
        raise ValueError("invalid installer size")
    return source


def _windows_proxy_bootstrap(folder):
    """Windows PowerShell 5.1's web cmdlets use .NET's default proxy."""
    script = folder / "run-install.ps1"
    script.write_text(r"""
$ErrorActionPreference = 'Stop'
if (-not $env:HTTPS_PROXY) {
    [System.Net.WebRequest]::DefaultWebProxy = [System.Net.GlobalProxySelection]::GetEmptyWebProxy()
    & (Join-Path $PSScriptRoot 'install.ps1')
    if (-not $?) { exit 1 }
    exit 0
}
$uri = [uri]$env:HTTPS_PROXY
$proxy = New-Object System.Net.WebProxy -ArgumentList $uri, $false
if ($uri.UserInfo) {
    $user, $password = $uri.UserInfo.Split(':', 2)
    $proxy.Credentials = New-Object System.Net.NetworkCredential -ArgumentList (
        [uri]::UnescapeDataString($user)), ([uri]::UnescapeDataString([string]$password))
}
[System.Net.WebRequest]::DefaultWebProxy = $proxy
& (Join-Path $PSScriptRoot 'install.ps1')
if (-not $?) { exit 1 }
""", encoding="ascii")
    return script


def _run_install(agent_key: str, proxy: Optional[str], *, phase=lambda _phase: None, quiet=False, bridge_sandbox_port=None,
                 update_executable=None, execution=None, direct=False) -> int:
    """Run only the registered vendor installer under the current OS user."""
    env = _install_env(agent_key, proxy)
    if direct:
        env = {key: value for key, value in env.items()
               if key.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
        env.update(NO_PROXY="*", no_proxy="*")
    agent = AGENTS[agent_key]
    windows = sys.platform == "win32"
    url = agent["install_windows_url" if windows else "install_unix_url"]
    with tempfile.TemporaryDirectory(prefix="flops-agent-install-") as folder:
        path = Path(folder) / ("install.ps1" if windows else "install.sh")
        phase("downloading")
        try:
            if execution is None:
                source = _download_installer(url, path, env, bool(proxy))
            else:
                source = _download_installer(url, path, env, bool(proxy), execution=execution, direct=direct)
        except (OSError, ValueError, subprocess.SubprocessError):
            _eprint(f"[install:{agent_key}] 下载官方安装脚本失败")
            return 1
        if agent_key == "agy" and update_executable is None:
            try:
                _verify_agy_installer(source, windows)
            except ValueError:
                phase("unreviewed_installer")
                if not quiet:
                    _eprint("[install:agy] Official installer contents changed. Review is required before execution.")
                return 1
        if agent_key == "agy" and not windows and update_executable is None:
            marker = b'"$BINARY_PATH" install'
            if source.count(marker) not in (1, 2):
                _eprint("[install:agy] 官方脚本结构已变化，无法安全跳过 shell-profile 修改")
                return 1
            source = source.replace(marker, b": # Flops: do not mutate shell profiles")
        phase_file = path.parent / "download-phase"
        if execution is not None and agent_key == "agy" and not windows and update_executable is None:
            try:
                source = _configure_agy_downloads(source, proxy, phase_file)
            except (OSError, ValueError):
                phase("installer_layout_changed")
                return 1
        phase("executing")
        try:
            path.write_bytes(source)
            if proxy or direct:
                # curl looks here before the user's normal config directories.
                # Use an actual config file so lookup doesn't fall through.
                # This applies to curl's automatic config, including absolute
                # curl paths, rather than intercepting explicit script flags.
                curl_home = path.parent / "curl-config"
                curl_home.mkdir(mode=0o700)
                names = (".curlrc", "_curlrc") if windows else (".curlrc",)
                for name in names:
                    (curl_home / name).write_text('noproxy = "*"\n' if direct else 'noproxy = ""\n', encoding="ascii")
                env["CURL_HOME"] = str(curl_home)
            if update_executable is not None:
                # The AGY installer exits zero without updating an existing binary.
                # Use its documented updater while keeping the isolated installer environment.
                if windows and not update_executable.lower().endswith(".exe"):
                    _eprint("[install:agy] Windows updates require the native agy.exe entry point")
                    return 1
                argv = [update_executable, "update"]
            elif windows:
                entry = _windows_proxy_bootstrap(path.parent) if proxy or direct else path
                argv = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", str(entry)]
            else:
                argv = [agent["install_unix_shell"], str(path)]
            if bridge_sandbox_port is not None:
                from .coding_agent_proxy import member_sandbox
                argv = [*member_sandbox(bridge_sandbox_port), *argv]
            runner = subprocess.run if execution is None else execution.run
            if execution is not None and agent_key == "agy" and not windows and update_executable is None:
                execution.progress = (phase_file, phase)
            return runner(argv, env=env, stdin=subprocess.DEVNULL, timeout=600,
                                  stdout=subprocess.DEVNULL if quiet else None,
                                  stderr=subprocess.DEVNULL if quiet else None).returncode
        except (OSError, subprocess.TimeoutExpired):
            _eprint(f"[install:{agent_key}] 无法启动安装脚本，或安装超时")
            return 1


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


def _do_install(agent_key: str, args: argparse.Namespace, install=None) -> int:
    agent = AGENTS[agent_key]
    if args.setup_proxy is not None and agent["setup_proxy"] is None:
        _eprint(
            f"[install:{agent_key}] 错误：{agent_key} 不支持命令行配置代理（--setup-proxy）。"
            "可以去掉 --setup-proxy 后安装，再在桌面执行端设置代理。"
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
        rc = (install or _run_install)(agent_key, args.proxy)
        if rc != 0:
            _eprint(f"[install:{agent_key}] ❌ 安装失败（exit {rc}）。")
            return rc
        _eprint(f"[install:{agent_key}] ✅ {label} 安装完成。")

    if args.setup_proxy:
        from .coding_agent_proxy import AgentConfigError
        try:
            agent["setup_proxy"](args.setup_proxy)
        except AgentConfigError as exc:
            _eprint(f"[install:{agent_key}] {exc}")
            return 2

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
            "可在 Core 中配置" if AGENTS[key]["setup_proxy"] is None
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
        help="一键安装 coding agent（claude / codex / cursor / agy）",
        description="一键安装第三方 coding agent CLI：下载安装、可选走代理、装好后可写入代理配置并提示登录方式。",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=install_epilog,
    )
    isub = install.add_subparsers(
        dest="install_cmd", required=True, title="agent", metavar="<claude|codex|cursor|agy|list>"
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
                "不支持此选项；可在桌面执行端配置"
                if AGENTS[key]["setup_proxy"] is None
                else "装好后把代理写进该产品自己的配置文件（装完即用）"
            ),
        )
        p.add_argument("--force", action="store_true", help="已安装时仍强制重装/更新")
    isub.add_parser("list", help="列出支持的 agent 与安装状态（已安装/版本/已登录/代理已配置）")


def dispatch(args: argparse.Namespace, *, install=None) -> int:
    if args.install_cmd == "list":
        return run_install_list()
    return _do_install(args.install_cmd, args, install)
