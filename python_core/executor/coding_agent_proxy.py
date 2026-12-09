"""Device-local proxy settings for Core-managed coding-agent processes."""
from __future__ import annotations

import hashlib
import os
import re
import shlex
import stat
import sys
import tempfile
import threading
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from .proxy_json import patch_object, read_object

HTTP_KEYS = ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")
ALL_KEYS = ("ALL_PROXY", "all_proxy")
BYPASS_KEYS = ("NO_PROXY", "no_proxy")
PROXY_KEYS = HTTP_KEYS + ALL_KEYS + BYPASS_KEYS
# A routing hint for proxy-aware tools. Raw sockets use the device's routes.
MEMBER_NO_PROXY = ",".join((
    "localhost", "127.0.0.1", "::1", "[::1]", "127.0.0.0/8",
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
    "fc00::/7", "fe80::/10", ".local", ".home.arpa",
))
MARKER = "FLOPS_CODING_AGENT_PROXY_MODE"
DOTENV_MARKER = "# " + MARKER + "="
CLAUDE_BRIDGE_PORT = 17891
CLAUDE_BRIDGE_URL = f"http://127.0.0.1:{CLAUDE_BRIDGE_PORT}"
WINDOWS_CODEX_PROXY_OPTIONS = ("-c", "features.respect_system_proxy=false",
                               "-c", "features.system_proxy_fallback=false")
MODES = ("direct", "local", "member")
ASSIGNMENT = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=")


class AgentConfigError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def proxy_url(value):
    if not isinstance(value, str) or not value or len(value) > 1024 or not value.isascii() or any(
        c.isspace() or ord(c) < 32 or ord(c) == 127 or c in "'\"\\`$" for c in value
    ):
        raise AgentConfigError("invalid_proxy_url", "Enter an HTTP(S) proxy address without credentials.")
    url = value if "://" in value else f"http://{value}"
    try:
        parts = urlsplit(url)
        if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None
                or not re.fullmatch(r"[A-Za-z0-9._:\[\]-]+(?::[0-9]+)?", parts.netloc)
                or parts.netloc.endswith(":") or parts.path not in ("", "/")
                or "?" in url or "#" in url or parts.port == 0):
            raise ValueError
    except ValueError:
        raise AgentConfigError("invalid_proxy_url", "Enter an HTTP(S) proxy address without credentials.") from None
    return f"{parts.scheme}://{parts.netloc}"


def _proxy_key(key):
    upper = key.upper()
    return upper if sys.platform == "win32" and upper in PROXY_KEYS else key


def _safe_config_file(info):
    return (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= 1024 * 1024
            and not (getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            and (os.name == "nt" or info.st_uid == os.getuid()))


def _read(path):
    try:
        info = path.lstat()
        if not _safe_config_file(info):
            raise ValueError("unsafe file")
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
        with os.fdopen(os.open(path, flags), "rb") as source:
            opened = os.fstat(source.fileno())
            if not _safe_config_file(opened) or (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino):
                raise ValueError("file was replaced while opening")
            raw = source.read(1024 * 1024 + 1)
            if len(raw) > 1024 * 1024:
                raise ValueError("oversized file")
            return raw, opened
    except FileNotFoundError:
        return None, None
    except (OSError, ValueError):
        raise AgentConfigError("config_unreadable", f"Cannot safely read {path.name}.") from None


@dataclass
class Snapshot:
    path: Path
    raw: bytes | None
    info: os.stat_result | None
    agent: str
    data: dict
    mode: str
    values: dict
    lines: list[str]
    indices: dict[int, tuple[str, int, int]]

    @property
    def revision(self):
        return hashlib.sha256((b"missing" if self.raw is None else b"file\0" + self.raw)).hexdigest()

    @property
    def claude_bridge_written(self):
        return (self.agent == "claude" and self.mode == "member"
                and all(self.values.get(key) == CLAUDE_BRIDGE_URL for key in HTTP_KEYS))

    def proxy_values(self, keys):
        return [value for key, value in self.values.items() if _proxy_key(key) in keys]

    def _local_values(self, url):
        # Keep existing lowercase aliases while continuing to emit the
        # uppercase entries expected by the established native setup.
        return dict.fromkeys(HTTP_KEYS[:2] + tuple(key for key in self.values if _proxy_key(key) in HTTP_KEYS), url)

    def render(self, mode, url, *, legacy=False):
        if self.agent == "codex":
            return self._render_dotenv(mode, url, legacy)
        text = self.raw.decode("utf-8") if self.raw is not None else "{}\n"
        if self.agent == "claude":
            if any(not isinstance(self.values[key], str) for key in self.values if _proxy_key(key) in HTTP_KEYS):
                raise AgentConfigError("config_unreadable", "Claude HTTP/HTTPS proxy entries must be strings.")
            updates = {} if legacy else {MARKER: mode}
            if mode == "local":
                updates.update(self._local_values(url))
            elif mode == "member" and sys.platform == "darwin":
                updates.update(dict.fromkeys(HTTP_KEYS, CLAUDE_BRIDGE_URL))
            removals = {key for key in self.values if _proxy_key(key) in HTTP_KEYS} - updates.keys()
            return patch_object(text, self.data, updates, removals, parent="env").encode()

        updates = {"version": 1, "mode": mode}
        if mode == "local":
            updates["proxy"] = url
        removals = () if mode == "local" else ("proxy",)
        return patch_object(text, self.data, updates, removals).encode()

    def _render_dotenv(self, mode, url, legacy):
        ending = "\r\n" if self.raw and b"\r\n" in self.raw else "\n"
        updates = {} if legacy else {MARKER: mode}
        if mode == "local":
            updates.update(self._local_values(url))
        retained = []
        for index, line in enumerate(self.lines):
            span = self.indices.get(index)
            if span is None:
                retained.append(line)
                continue
            key, start, end = span
            if key in updates:
                value = updates.pop(key)
                old = line[start:end]
                if self.values.get(key, self.mode) == value:
                    retained.append(line)
                else:
                    quote = old[:1] if old.startswith(("'", '"')) else ""
                    retained.append(line[:start] + quote + value + quote + line[end:])
            elif "#" in line[end:]:
                # Keep the inline comment as its own line after removing the key.
                retained.append(line[:len(line) - len(line.lstrip(" \t"))] + line[end:])
        if updates and retained and not retained[-1].endswith(("\n", "\r")):
            retained.append(ending)
        for key, value in updates.items():
            assignment = DOTENV_MARKER if key == MARKER else f"{key}="
            retained.append(assignment + value + ending)
        return "".join(retained).encode()


def _load(path, agent, *, allow_legacy_invalid=False):
    raw, info = _read(path)
    values, data, lines, indices = {}, {}, [], {}
    mode = "legacy"
    try:
        text = raw.decode("utf-8") if raw is not None else ""
        if agent == "codex":
            if text.startswith("\ufeff"):
                raise ValueError("ambiguous dotenv format")
            lines = text.splitlines(keepends=True)
            for index, line in enumerate(lines):
                marker_line = line.lstrip(" \t")
                if marker_line.startswith(DOTENV_MARKER):
                    if mode != "legacy":
                        raise ValueError("duplicate mode")
                    suffix = marker_line[len(DOTENV_MARKER):]
                    mode = suffix.strip()
                    if mode not in MODES:
                        raise ValueError("invalid mode")
                    start = len(line) - len(suffix.lstrip())
                    indices[index] = (MARKER, start, start + len(mode))
                    continue
                match = ASSIGNMENT.match(line)
                if not match:
                    if marker_line.strip() and not marker_line.startswith("#"):
                        raise ValueError("unrecognized dotenv line")
                    continue
                key, value = match[1], line[match.end():].strip()
                if _proxy_key(key) not in PROXY_KEYS:
                    if value.endswith("\\"):
                        raise ValueError("ambiguous dotenv continuation")
                    # A multiline quoted value may contain apparent proxy
                    # assignments. Refuse edits until it can be parsed safely.
                    if value.startswith(("'", '"')):
                        shlex.split(value, comments=True)
                    continue
                if key in values:
                    raise ValueError("duplicate proxy key")
                # Quoted single-line values and inline comments are common. Reject
                # interpolation and multiline values before editing their assignment.
                tokens = shlex.split(value, comments=True)
                if len(tokens) > 1 or "$" in value or "\\" in value:
                    raise ValueError("ambiguous dotenv proxy")
                values[key] = tokens[0] if tokens else ""
                if _proxy_key(key) in HTTP_KEYS:
                    assignment = line[match.end():].rstrip("\r\n")
                    # Isolate one quoted or bare value and leave comments untouched.
                    token = re.fullmatch(r"""([ \t]*)("[^"]*"|'[^']*'|[^ \t#'"]*)([ \t]*(?:#.*)?)""", assignment)
                    if token is None:
                        raise ValueError("ambiguous dotenv proxy")
                    start, end = (match.end() + offset for offset in token.span(2))
                    indices[index] = (key, start, end)
        else:
            data = read_object(text if raw is not None else "{}")
            if agent == "claude":
                env = data.get("env", {})
                if not isinstance(env, dict):
                    raise ValueError("invalid env")
                mode = env.get(MARKER, "legacy")
                values = {key: value for key, value in env.items() if _proxy_key(key) in PROXY_KEYS}
            else:
                if "version" in data:
                    if type(data["version"]) is not int or data["version"] != 1 or data.get("mode") not in MODES:
                        raise ValueError("invalid proxy mode")
                    mode = data["mode"]
                elif agent == "cursor" and data.keys() & {"mode", "proxy"}:
                    raise ValueError("unrecognized Cursor proxy settings")
                elif agent == "agy" and data.get("mode", "auto") not in ("auto", "direct", "member"):
                    raise ValueError("unrecognized AGY proxy settings")
                if "proxy" in data:
                    value = data["proxy"]
                    if not isinstance(value, str) and not (agent == "agy" and mode == "legacy" and value is None):
                        raise ValueError("invalid proxy field")
                    values = {"HTTPS_PROXY": data["proxy"]}
        if mode != "legacy" and mode not in MODES:
            raise ValueError("invalid proxy mode")
    except (ValueError, UnicodeError, RecursionError):
        # Upgrading Core must not disable legacy users with files we cannot edit.
        marker = b'"version"' if agent == "agy" else MARKER.encode()
        if allow_legacy_invalid and agent != "cursor" and marker not in (raw or b""):
            return Snapshot(path, raw, info, agent, {}, "legacy", {}, [], {})
        raise AgentConfigError("config_unreadable", f"{path.name} has duplicate, ambiguous or invalid settings.") from None
    return Snapshot(path, raw, info, agent, data, mode, values, lines, indices)


def _copy_macos_metadata(source, target):
    import ctypes

    copyfile = ctypes.CDLL(None, use_errno=True).copyfile
    copyfile.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_uint32)
    copyfile.restype = ctypes.c_int
    # COPYFILE_ACL | COPYFILE_XATTR. Content and POSIX mode are handled separately.
    if copyfile(os.fsencode(source), os.fsencode(target), None, 0x1 | 0x4) != 0:
        raise OSError(ctypes.get_errno(), "cannot preserve macOS ACL and extended attributes")


def _write(snapshot, content, *, commit_guard=nullcontext):
    path = snapshot.path
    if snapshot.raw == content:
        with commit_guard():
            return False
    tmp = None
    try:
        if path.parent.resolve() != path.parent:
            raise OSError("unexpected symlink")
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".flops-proxy-", delete=False) as output:
            tmp = Path(output.name)
            if snapshot.info is not None:
                if sys.platform == "win32":
                    from .agy_settings import _copy_windows_dacl
                    _copy_windows_dacl(path, str(tmp))
                else:
                    os.fchown(output.fileno(), -1, snapshot.info.st_gid)
                    os.fchmod(output.fileno(), stat.S_IMODE(snapshot.info.st_mode))
                    if sys.platform == "darwin":
                        _copy_macos_metadata(path, tmp)
                    elif hasattr(os, "listxattr") and os.listxattr(path):
                        raise OSError("extended attributes require manual editing")
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        with commit_guard():
            current, info = _read(path)
            if current != snapshot.raw or info != snapshot.info:
                # Reads may change atime. Compare the identity and the write metadata.
                fields = ("st_dev", "st_ino", "st_mode", "st_uid", "st_gid", "st_mtime_ns", "st_ctime_ns")
                if current != snapshot.raw or any(
                    getattr(info, key, None) != getattr(snapshot.info, key, None) for key in fields
                ):
                    raise AgentConfigError("revision_conflict", "Proxy settings changed while saving. Reload and retry.")
            os.replace(tmp, path)
            return True
    except (OSError, ValueError):
        raise AgentConfigError("config_not_writable", f"Cannot safely replace {path.name}.") from None
    finally:
        if tmp is not None:
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass


def _native_conflicts(snapshot, cwd, mode, url, managed_claude_dir):
    if snapshot.agent == "codex" and mode in ("direct", "member") and any(
        snapshot.proxy_values(ALL_KEYS + (BYPASS_KEYS if mode == "member" else ()))
    ):
        raise AgentConfigError("proxy_conflict", "Codex reloads ALL_PROXY or NO_PROXY from its .env.")
    if mode == "member" and sys.platform == "win32" and snapshot.agent == "codex":
        _windows_codex_requirements()
    if snapshot.agent != "claude":
        return
    managed = managed_claude_dir or {
        "darwin": Path("/Library/Application Support/ClaudeCode"),
        "win32": Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "ClaudeCode",
    }.get(sys.platform, Path("/etc/claude-code"))
    files = [managed / "managed-settings.json", *sorted((managed / "managed-settings.d").glob("*.json"))]
    if cwd is not None:
        project = Path(cwd).resolve() / ".claude"
        if project.resolve() != project:
            raise AgentConfigError("proxy_conflict", "Claude project settings directory is redirected.")
        files.extend((project / "settings.json", project / "settings.local.json"))
    if mode == "member" and sys.platform == "win32":
        for source, data in _windows_registry_values(r"SOFTWARE\Policies\ClaudeCode", "Settings"):
            try:
                env = read_object(data).get("env", {})
                if not isinstance(env, dict):
                    raise ValueError("invalid env")
            except (TypeError, ValueError, RecursionError):
                raise AgentConfigError("proxy_conflict", f"Cannot check Claude proxy policy in {source}.") from None
            if any(_proxy_key(key) in PROXY_KEYS for key in env):
                raise AgentConfigError("proxy_conflict", f"Claude has proxy entries in {source}.")
    for path in files:
        if path == snapshot.path or (not path.exists() and not path.is_symlink()):
            continue
        settings = _load(path, "claude")
        if mode == "member" and sys.platform in ("win32", "linux") and settings.values:
            raise AgentConfigError("proxy_conflict", f"Claude has proxy entries in {path}.")
        if any(value and (mode != "local" or value != url) for value in settings.proxy_values(HTTP_KEYS + ALL_KEYS)):
            raise AgentConfigError("proxy_conflict", f"Claude has an overriding proxy in {path}.")
        if mode == "member" and any(settings.proxy_values(BYPASS_KEYS)):
            raise AgentConfigError("proxy_conflict", f"Claude has an overriding bypass list in {path}.")


def _windows_registry_values(path, name, *, machine_only=False):
    if os.name != "nt":
        return
    import winreg

    hives = [("HKLM", winreg.HKEY_LOCAL_MACHINE)]
    if not machine_only:
        hives.append(("HKCU", winreg.HKEY_CURRENT_USER))
    for label, hive in hives:
        source = f"{label}\\{path}"
        try:
            with winreg.OpenKey(hive, path, 0, winreg.KEY_READ | winreg.KEY_WOW64_64KEY) as key:
                value, _ = winreg.QueryValueEx(key, name)
        except FileNotFoundError:
            continue
        except OSError:
            raise AgentConfigError("proxy_conflict", f"Cannot read proxy policy in {source}.") from None
        yield source, value


def _windows_codex_requirements():
    # Requirements can override command-line feature settings. Treat a local
    # enterprise policy as a conflict until its network rules can be verified.
    if os.name != "nt":
        return
    program_data = Path(os.environ.get("ProgramData", r"C:\ProgramData"))
    path = program_data / "OpenAI" / "Codex" / "requirements.toml"
    for _, configured_path in _windows_registry_values(
        r"SOFTWARE\Policies\OpenAI\Codex", "RequirementsPath", machine_only=True,
    ):
        if not isinstance(configured_path, str) or not Path(configured_path).is_absolute():
            raise AgentConfigError("proxy_conflict", "Cannot resolve Codex enterprise requirements.")
        path = Path(configured_path)
    if _read(path)[0] is not None:
        raise AgentConfigError("proxy_conflict", f"Codex enterprise requirements may override proxy settings in {path}.")


@dataclass(frozen=True)
class LaunchPolicy:
    mode: str
    values: dict
    config_root: tuple[str, str] | None = None
    codex_options: tuple[str, ...] = ()
    windows_no_profile: bool = False

    def shell_options(self):
        return {"windows_no_profile": True} if self.windows_no_profile else {}

    def command(self, command):
        if sys.platform == "win32":
            keys = "; ".join(f"Remove-Item Env:{key} -ErrorAction SilentlyContinue" for key in dict.fromkeys(key.upper() for key in self.removed_keys))
            values = dict(self.values)
            if self.config_root:
                values.update([self.config_root])
            setup = "; ".join(f"$env:{key} = '{value.replace(chr(39), chr(39)*2)}'"
                              for key, value in {key.upper(): value for key, value in values.items()}.items())
            return "; ".join(part for part in (keys, setup, command) if part)
        prefix = self.argv_prefix()
        return "exec " + shlex.join(prefix) + " " + command.removeprefix("exec ")

    @property
    def removed_keys(self):
        return PROXY_KEYS if self.mode == "member" else HTTP_KEYS + ALL_KEYS

    def argv_prefix(self):
        values = dict(self.values)
        if self.config_root:
            values.update([self.config_root])
        return ["/usr/bin/env", *(arg for key in self.removed_keys for arg in ("-u", key)),
                *(f"{key}={value}" for key, value in values.items())]

    def environment(self, base):
        env = {key: value for key, value in base.items() if key.upper() not in self.removed_keys}
        settings = {**self.values, **dict([self.config_root] if self.config_root else [])}
        if sys.platform == "win32":
            # Win32 environment names are case-insensitive. Do not supply two
            # spellings of a proxy key to CreateProcess.
            settings = {key.upper(): value for key, value in settings.items()}
            env = {key: value for key, value in env.items() if key.upper() not in settings}
        return {**env, **settings}


def member_sandbox(port):
    profile = f'(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:{port}"))'
    return ["/usr/bin/sandbox-exec", "-p", profile]


class AgentProxySettings:
    def __init__(self, home=None, *, managed_claude_dir=None):
        self.managed_claude_dir = managed_claude_dir
        self.home = Path(home or Path.home()).resolve()
        self.lock = threading.RLock()

    def _root(self, agent):
        if agent == "agy":
            return None, self.home / ".gemini" / "antigravity-cli"
        variable = {"codex": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "cursor": "CURSOR_CONFIG_DIR"}[agent]
        root = self.home / ("." + agent)
        if agent == "cursor" and sys.platform.startswith(("linux", "freebsd")) and os.environ.get("XDG_CONFIG_HOME"):
            root = Path(os.environ["XDG_CONFIG_HOME"]) / "cursor"
        return variable, Path(os.environ.get(variable) or root).expanduser().absolute()

    def read(self, agent, *, allow_legacy_invalid=False):
        _, root = self._root(agent)
        filename = {"codex": ".env", "claude": "settings.json", "cursor": "flops-cursor-use-settings.json",
                    "agy": "flops-agy-use-settings.json"}[agent]
        return _load(root / filename, agent, allow_legacy_invalid=allow_legacy_invalid)

    def save(self, agent, mode, url, expected_revision, *, replace_existing=False, cwd=None, prepare=None,
             commit_guard=nullcontext):
        with self.lock:
            snapshot = self.read(agent)
            if snapshot.revision != expected_revision:
                raise AgentConfigError("revision_conflict", "Proxy settings changed. Reload and retry.")
            values = [value for value in snapshot.proxy_values(HTTP_KEYS) if value]
            desired = [url] if mode == "local" else []
            if agent == "claude" and mode == "member" and sys.platform == "darwin":
                desired = [CLAUDE_BRIDGE_URL]
            if snapshot.claude_bridge_written:
                values = []
            if values and any(value not in desired for value in values) and not replace_existing:
                raise AgentConfigError("proxy_conflict", "Confirm replacement of existing HTTP/HTTPS proxy entries.")
            if mode == "member" and any(snapshot.proxy_values(BYPASS_KEYS)):
                raise AgentConfigError("proxy_conflict", "An existing native NO_PROXY can bypass the member bridge.")
            if snapshot.agent in ("claude", "codex") and any(snapshot.proxy_values(ALL_KEYS)):
                raise AgentConfigError("proxy_conflict", "The CLI can reload ALL_PROXY from its native settings.")
            _native_conflicts(snapshot, cwd, mode, url, self.managed_claude_dir)
            content = snapshot.render(mode, url)
            if prepare is not None:
                prepare()
            return _write(snapshot, content, commit_guard=commit_guard)

    def legacy_setup(self, agent, url):
        with self.lock:
            snapshot = self.read(agent)
            if snapshot.mode != "legacy":
                return self.save(agent, "local", url, snapshot.revision, replace_existing=True)
            return _write(snapshot, snapshot.render("local", url, legacy=True))

    def launch(self, agent, cwd, bridge):
        with self.lock:
            snapshot = self.read(agent, allow_legacy_invalid=True)
        mode = snapshot.mode
        if mode == "legacy":
            return None
        raw_values = snapshot.proxy_values(HTTP_KEYS)
        windows_member = sys.platform == "win32" and mode == "member" and agent in ("claude", "codex", "cursor")
        injected_member = mode == "member" and (windows_member or sys.platform == "linux")
        if mode == "local":
            if not raw_values or any(value != raw_values[0] for value in raw_values):
                raise AgentConfigError("proxy_conflict", "HTTP and HTTPS proxy entries differ or are missing.")
            url = proxy_url(raw_values[0])
        else:
            # A native empty HTTP key can also override an injected value.
            native_conflict = (bool(raw_values) if injected_member
                               else any(raw_values) and not snapshot.claude_bridge_written)
            if native_conflict:
                raise AgentConfigError("proxy_conflict", "Native HTTP/HTTPS entries conflict with the selected mode.")
            url = ""
        _native_conflicts(snapshot, cwd, mode, url, self.managed_claude_dir)
        if any(snapshot.proxy_values(ALL_KEYS)):
            raise AgentConfigError("proxy_conflict", "The CLI can reload ALL_PROXY from native settings.")
        values = {}
        if mode == "member":
            if any(snapshot.proxy_values(BYPASS_KEYS)):
                raise AgentConfigError("proxy_conflict", "An existing native NO_PROXY can bypass the member bridge.")
            port = bridge(agent)
            url = f"http://127.0.0.1:{port}"
            values.update(dict.fromkeys(BYPASS_KEYS, MEMBER_NO_PROXY))
        if url:
            values.update({key: url for key in HTTP_KEYS})
            if agent == "cursor":
                values["NODE_USE_ENV_PROXY"] = "1"
        key, root = self._root(agent)
        return LaunchPolicy(mode, values, (key, str(root)) if key else None,
                            codex_options=WINDOWS_CODEX_PROXY_OPTIONS if windows_member and agent == "codex" else (),
                            windows_no_profile=windows_member)
