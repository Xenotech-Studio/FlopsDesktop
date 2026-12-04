"""Core operations for local coding-agent discovery, configuration and installation."""
from __future__ import annotations

import base64
import binascii
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from contextlib import contextmanager, nullcontext
from pathlib import Path
from weakref import WeakSet

from . import agy_cli, claude_cli, codex_cli, cursor_cli
from .running_agent_sessions import InterruptError, RunningAgentSessions, account_scope
from .agy_login import AgentTerminal, AgyLogin
from .agy_proxy import AgyProxyConfigError, child_env as agy_child_env
from .coding_agent_install import AGENTS, InstallCancelled, InstallExecution, InstallTimedOut, _run_install
from .coding_agent_diagnostics import DiagnosticJournal, TerminalEvent
from .coding_agent_proxy import (
    ALL_KEYS, BYPASS_KEYS, CLAUDE_BRIDGE_PORT, HTTP_KEYS, MODES, AgentConfigError, AgentProxySettings,
    _native_conflicts, member_sandbox, proxy_url,
)
from .member_proxy import MemberProxy, PROBE_TARGETS, PROBE_TIMEOUT, ProxyError, _session_key, member_status, websocket
from ..shared.subprocess_stream import windows_subprocess_kwargs


class BridgeProbeError(AgentConfigError):
    def __init__(self, status):
        super().__init__("bridge_probe_failed", f"Member bridge check failed ({status['reason']}).")
        self.status = status


_VERIFY_STAGES = {
    "session_changed": "authorization",
    "membership_required": "authorization",
    "invalid_token": "authorization",
    "revoked": "authorization",
    "listener_unavailable": "listener",
    "probe_timeout": "deadline",
    "tls_failed": "tls",
    "target_denied": "egress",
    "upstream_unavailable": "egress",
    "quota_exceeded": "relay",
    "busy": "relay",
    "service_unavailable": "relay",
    "protocol_error": "relay",
    "tunnel_disconnected": "relay",
    "connect_failed": "connect",
    "account_status_failed": "authorization",
    "relay_connect_failed": "relay",
    "probe_changed": "egress",
    "alternate_unverified": "egress",
}


INSTALL_PLATFORMS = ("darwin", "win32")
MANAGED_PLATFORMS = (*INSTALL_PLATFORMS, "linux")
_ANY_ACCOUNT = object()
CLI_TERMINAL_START = "coding_agents.login_start_cli"
CLI_TERMINAL_EXCHANGE = "coding_agents.login_exchange_cli"
CLI_TERMINAL_CLOSE = "coding_agents.login_close_cli"
TERMINAL_START_OPS = ("coding_agents.login_start_native", "coding_agents.login_start_agent", CLI_TERMINAL_START)
CLI_TERMINAL_FIELDS = {
    CLI_TERMINAL_START: {"agent_id", "cwd", "cols", "rows"},
    CLI_TERMINAL_EXCHANGE: {"text", "cols", "rows"},
    CLI_TERMINAL_CLOSE: set(),
}

PROBES = {
    "agy": (agy_cli.agy_cli_available, agy_cli.resolve_agy_cli),
    "claude": (claude_cli.claude_cli_available, claude_cli.resolve_claude_cli),
    "codex": (codex_cli.codex_cli_available, lambda: codex_cli.resolve_codex_cli()[0]),
    "cursor": (cursor_cli.cursor_cli_available, lambda: cursor_cli.resolve_cursor_agent_cli()[0]),
}
# These Mac builds were observed making vendor CONNECT requests with an
# isolated HOME and a rejecting local proxy.
VERIFIED_BRIDGE_VERSIONS = {
    "claude": "2.1.267 (Claude Code)",
    "codex": "codex-cli 0.172.0",
}

WINDOWS_BRIDGE_VERSIONS = {
    "claude": "2.1.285 (Claude Code)",
    "codex": "codex-cli 0.169.0",
}

# Cursor's phased rollout admits dated CLI release builds. The isolated Mac
# check used 2026.10.01-e373342 with an empty HOME and observed API CONNECTs
# before authorization. Windows and authenticated model traffic need separate validation.
CURSOR_PREVIEW_BUILD = re.compile(r"20[0-9]{2}\.[0-9]{2}\.[0-9]{2}-[0-9a-f]{7,40}")


def _terminal_size(req):
    cols, rows = req.get("cols"), req.get("rows")
    if type(cols) is not int or not 2 <= cols <= 500 or type(rows) is not int or not 2 <= rows <= 300:
        raise AgentConfigError("login_invalid_input", "Invalid terminal size.")
    return cols, rows


def _identity(session):
    return (session.user_id, session.server_base_url) if session and session.access_token else None


def _bridge_key(agent, identity):
    if agent == "claude" or (agent == "codex" and sys.platform == "win32"):
        return agent, identity
    return identity


class CodingAgents:
    def __init__(self, capabilities, session_loader, agy_member_proxy=None, *, diagnostics_dir=None, session_snapshot=None):
        self.capabilities = capabilities
        self.session_loader = session_loader
        self._session_snapshot = session_snapshot
        self.install_profile_current = lambda: True
        self.settings = AgentProxySettings()
        self._agy_member_proxy = agy_member_proxy
        self._agy_login = None
        self._agy_login_bridge = None
        self._terminal_scope = None
        self._cli_terminal_identity = None
        self._terminal_display = None
        self._terminal_agent = None
        self._agy_bridge_snapshot = {}
        self._agy_bridge_sequence = 0
        self._agy_bridge_next_read = 0.0
        self._login_lock = threading.Lock()
        self._lock = threading.RLock()
        self._jobs = {}
        self._proxies = {}
        # A finishing connection retains its bridge even after the installer's finally.
        self._installer_bridges = WeakSet()
        self.diagnostics = DiagnosticJournal(diagnostics_dir) if diagnostics_dir is not None else None
        self.running_sessions = RunningAgentSessions(self.diagnostics)
        self._diagnostic_lock = threading.Lock()
        self._version_cache = {}
        self._closed = False

    def list(self):
        labels = self.capabilities()
        return {"agents": [
            {"agent_id": agent, "label": item["label"], "available": f"executor.{agent}.agent" in labels,
             "capability_tags": [tag for tag in labels if tag.startswith(f"executor.{agent}.")],
             "install_supported": sys.platform in INSTALL_PLATFORMS,
             "terminal_supported": sys.platform in MANAGED_PLATFORMS,
             "login_supported": agent == "agy" and sys.platform in MANAGED_PLATFORMS}
            for agent, item in AGENTS.items()
        ]}

    def _eligibility(self, *, expected_owner=_ANY_ACCOUNT):
        session = self.session_loader()
        if expected_owner is not _ANY_ACCOUNT and account_scope(session) != expected_owner:
            return "unknown", False
        if _identity(session) is None:
            return "signed_out", False
        try:
            eligible, configured = member_status(session)
            current = self.session_loader()
            if (_identity(current) != _identity(session) or current.access_token != session.access_token):
                return "unknown", False
        except ProxyError:
            return "unknown", False
        return ("eligible" if eligible else "ineligible"), configured

    def _bridge_support(self, agent):
        """Return the support reason and a display-safe version from the existing probe."""
        if sys.platform == "linux" or (sys.platform == "win32" and agent == "agy"):
            if websocket is None:
                return "transport", None
            return (None if PROBES[agent][1]() else "cli_missing"), None
        windows = sys.platform == "win32"
        versions = WINDOWS_BRIDGE_VERSIONS if windows else VERIFIED_BRIDGE_VERSIONS
        if sys.platform not in MANAGED_PLATFORMS or (windows and agent != "cursor" and agent not in versions):
            return "platform", None
        if agent not in ("agy", "cursor") and agent not in versions:
            return "agent_unsupported", None
        if websocket is None:
            return "transport", None
        if not windows and not Path("/usr/bin/sandbox-exec").is_file():
            return "sandbox_unavailable", None
        exe = PROBES[agent][1]()
        if not exe:
            return "cli_missing", None
        # AGY admission depends on the launch capabilities above, not its
        # version. Managed launches still enforce the same proxy sandbox.
        if agent == "agy":
            return None, None
        try:
            info = Path(exe).stat()
            key = (sys.platform, exe, info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size)
            with self._lock:
                cached = self._version_cache.get(agent)
                if cached is not None and cached[0] == key:
                    return cached[1]
            argv = [exe, "--version"] if windows else [*member_sandbox(1), exe, "--version"]
            check = subprocess.run(argv, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5,
                                   **windows_subprocess_kwargs())
            output = check.stdout.strip()
        except (OSError, UnicodeError, subprocess.TimeoutExpired):
            return "cli_version_unavailable", None
        result = ("cli_version_unavailable", None)
        if check.returncode == 0 and output and agent == "cursor":
            result = (None, output) if CURSOR_PREVIEW_BUILD.fullmatch(output) else ("cli_build", None)
        elif check.returncode == 0 and output:
            # Keep the full version comparison, but never return raw CLI output.
            match = re.fullmatch(r"(?:codex-cli )?([0-9]{1,6}(?:\.[0-9]{1,6}){2})(?: \(Claude Code\))?", output)
            result = (None if output == versions[agent] else "cli_build",
                      match[1] if match else None)
        with self._lock:
            self._version_cache[agent] = (key, result)
        return result

    def _require_member(self, agent):
        reason, _ = self._bridge_support(agent)
        if reason is not None:
            detail = {
                "transport": "The member bridge WebSocket transport is unavailable.",
                "cli_missing": f"Core could not find {AGENTS[agent]['label']} on PATH.",
                "sandbox_unavailable": "The required macOS network sandbox is unavailable.",
                "cli_version_unavailable": f"Core could not read the version of {AGENTS[agent]['label']}.",
            }.get(reason, "Member bridge is not verified for this CLI build and platform.")
            raise AgentConfigError("bridge_unsupported", detail)
        self._require_bridge_account()

    def _require_bridge_account(self, *, expected_owner=_ANY_ACCOUNT):
        status = self._eligibility() if expected_owner is _ANY_ACCOUNT else self._eligibility(expected_owner=expected_owner)
        state, configured = status
        if state != "eligible":
            code = "eligibility_unknown" if state == "unknown" else "membership_required"
            raise AgentConfigError(code, "Could not verify member bridge access." if state == "unknown"
                                   else "This account does not have member bridge access.")
        if not configured:
            raise AgentConfigError("bridge_unavailable", "Member bridge is not configured by the service.")

    def bridge(self, agent):
        session = self.session_loader()
        identity = _identity(session)
        self._require_member(agent)
        with self._lock:
            current = self.session_loader()
            if self._closed or identity is None or _identity(current) != identity or current.access_token != session.access_token:
                raise AgentConfigError("bridge_unavailable", "The Core account or bridge changed.")
            key = _bridge_key(agent, identity)
            if key not in self._proxies:
                if len(self._proxies) >= 8:
                    raise AgentConfigError("bridge_unavailable", "Restart Core to release old account bridge listeners.")

                def pinned_session():
                    active = self.session_loader()
                    return active if _identity(active) == identity else None

                try:
                    options = {"diagnostics": self.diagnostics} if self.diagnostics is not None else {}
                    self._proxies[key] = MemberProxy(
                        pinned_session, port=CLAUDE_BRIDGE_PORT if agent == "claude" and sys.platform == "darwin" else 0,
                        status_loader=member_status, direct_relay=True, **options,
                    )
                except ProxyError as exc:
                    raise AgentConfigError("bridge_unavailable", str(exc)) from None
            listener = self._proxies[key]
            if not listener.listening:
                raise AgentConfigError("bridge_unavailable", "The local member bridge listener is unavailable.")
            return listener.port

    def _listener_unavailable(self, agent):
        identity = _identity(self.session_loader())
        with self._lock:
            listener = self._proxies.get(_bridge_key(agent, identity))
            return self._closed or identity is None or (listener is not None and not listener.listening)

    def verify_launch(self, agent, policy):
        if policy is None or policy.mode != "member":
            return None
        identity = _identity(self.session_loader())
        with self._lock:
            listener = self._proxies.get(_bridge_key(agent, identity))
            if listener is None or policy.values["HTTPS_PROXY"] != f"http://127.0.0.1:{listener.port}":
                raise AgentConfigError("bridge_unavailable", "The Core account or bridge changed.")
        status = listener.verify_egress(agent)
        if status["state"] != "available":
            raise BridgeProbeError(status)
        return listener

    def verify_egress(self, agent, req):
        started = time.monotonic()
        deadline = started + PROBE_TIMEOUT

        def result(stage, error=None):
            return {"available": error is None, "stage": stage, "error": error,
                    "elapsed_ms": int((time.monotonic() - started) * 1000), "checked_at": time.time()}

        fresh = req.get("fresh", False)
        version = req.get("v", 1)
        if (type(fresh) is not bool or type(version) is not int or version != 1
                or req.keys() - {"v", "op", "agent_id", "fresh"}):
            return result("request", "invalid_request")
        if agent not in PROBE_TARGETS or sys.platform not in MANAGED_PLATFORMS or websocket is None:
            return result("configuration", "bridge_unsupported")
        if not self._diagnostic_lock.acquire(False):
            return result("queue", "verification_busy")
        temporary = None
        try:
            session = self.session_loader()
            identity = _session_key(session)
            if identity is None:
                return result("authorization", "membership_required")
            if not self.settings.lock.acquire(timeout=max(0, deadline - time.monotonic())):
                return result("deadline", "probe_timeout")
            try:
                snapshot = self.settings.read(agent)
                if snapshot.mode != "member":
                    return result("configuration", "member_mode_required")
                # Check static conflicts without resolving or running a vendor CLI.
                self.settings.launch(agent, None, lambda _agent: 1)
            finally:
                self.settings.lock.release()
            if not self._lock.acquire(timeout=max(0, deadline - time.monotonic())):
                return result("deadline", "probe_timeout")
            try:
                if self._closed or identity != _session_key(self.session_loader()):
                    return result("authorization", "session_changed")
                listener = self._proxies.get(_bridge_key(agent, _identity(session)))
            finally:
                self._lock.release()
            if time.monotonic() >= deadline:
                return result("deadline", "probe_timeout")
            if listener is None:
                def pinned_session():
                    active = self.session_loader()
                    return active if not self._closed and _session_key(active) == identity else None

                options = {"diagnostics": self.diagnostics} if self.diagnostics is not None else {}
                temporary = listener = MemberProxy(pinned_session, port=0, direct_relay=True, probe_agent=agent,
                                                   **options)
            status = listener.verify_egress(agent, deadline=deadline, fresh=fresh,
                                            authorize_cached=True, expected_identity=identity)
            if self._closed or identity != _session_key(self.session_loader()):
                return result("authorization", "session_changed")
            if snapshot.revision != self.settings.read(agent).revision:
                return result("configuration", "configuration_changed")
            if status["state"] == "available":
                return result("tls", None) if time.monotonic() <= deadline else result("deadline", "probe_timeout")
            reason = status["reason"]
            return result(_VERIFY_STAGES[reason], reason) if reason in _VERIFY_STAGES else result("egress", "unverified")
        except AgentConfigError:
            return result("configuration", "configuration_invalid")
        except (OSError, ProxyError):
            return result("listener", "listener_unavailable")
        finally:
            if temporary is not None:
                temporary.close()
            self._diagnostic_lock.release()

    def prepare_claude_bridge(self):
        """Restore the macOS on-disk Claude bridge before Core exposes its services."""
        if sys.platform != "darwin":
            return
        try:
            if self.settings.read("claude").claude_bridge_written:
                self.settings.launch("claude", None, self.bridge)
        except AgentConfigError:
            # Never rewrite the user's choice. Managed launches retry and
            # report the precise failure before starting Claude.
            pass

    def close(self):
        with self._login_lock:
            if self._agy_login is not None:
                self._agy_login.close()
                self._agy_login = None
                self._agy_login_bridge = None
                self._terminal_agent = None
            with self._lock:
                self._closed = True
                bridges = [*self._proxies.values(), *self._installer_bridges]
                self._installer_bridges.clear()
                for bridge in bridges:
                    bridge.close()
                self._proxies.clear()
        return bridges

    def _legacy_display_mode(self, snapshot, eligibility, configured, url, conflicts):
        """Describe a known legacy route without changing how it is launched."""
        if snapshot.agent == "agy":
            # The legacy launcher checks membership before its Flops-owned file.
            if eligibility == "eligible":
                return "member" if configured else None
            if eligibility != "ineligible" or conflicts:
                return None
            value = snapshot.data.get("proxy")
            if value not in (None, ""):
                return "local" if url and value.startswith(("http://", "https://")) else None
            return None if snapshot.data.get("mode") == "member" else "direct"

        if conflicts:
            return None
        native_values = snapshot.proxy_values(HTTP_KEYS)
        if native_values and url and any(value != native_values[0] for value in native_values):
            conflicts.append("existing_http_proxy_values")
            return None
        # Legacy CLI launches inherit environment and may load native files.
        # Conflicting or environment-only values cannot be edited here safely.
        if any(os.environ.get(key) and (not url or os.environ[key] != url) for key in HTTP_KEYS + ALL_KEYS):
            return None
        mode = "local" if url else "direct"
        try:
            _native_conflicts(snapshot, None, mode, url, self.settings.managed_claude_dir)
        except AgentConfigError as exc:
            conflicts.append(exc.code)
            return None
        return mode

    def _agy_launch(self, cwd=None):
        policy = self.settings.launch("agy", cwd, self.bridge)
        if policy is None:
            try:
                return agy_child_env(os.environ, member_proxy=self._agy_member_proxy), [], None
            except AgyProxyConfigError:
                raise AgentConfigError("login_proxy_unavailable", "AGY proxy is unavailable.") from None
        prefix = [] if policy.sandbox_port is None else member_sandbox(policy.sandbox_port)
        listener = self.verify_launch("agy", policy)
        return policy.environment(os.environ), prefix, listener

    def _agent_terminal(self, agent, executable, login_id, trace=None, *, cwd=None, size=None, authorize=None):
        options = {"diagnostics": trace} if trace is not None else {}
        if cwd is not None:
            options.update(cwd=cwd, size=size)

        def prechecked(listener):
            if authorize is not None:
                authorize()
            if trace is not None:
                trace.record(TerminalEvent.PRECHECK_PASSED if listener is not None else TerminalEvent.PRECHECK_SKIPPED)
        if agent == "agy":
            env, prefix, listener = self._agy_launch() if cwd is None else self._agy_launch(cwd)
            prechecked(listener)
            return AgyLogin(executable, env, prefix, login_id, **options), listener
        policy = self.settings.launch(agent, cwd, self.bridge)
        listener = self.verify_launch(agent, policy)
        env = dict(os.environ)
        if agent == "claude":
            env.pop("CLAUDECODE", None)
        argv = [executable]
        if policy is not None:
            env = policy.environment(env)
            if agent == "codex":
                argv.extend(policy.codex_options)
            if policy.sandbox_port is not None:
                argv = [*member_sandbox(policy.sandbox_port), *argv]
        prechecked(listener)
        return AgentTerminal(argv, env, login_id, **options), listener

    def get_config(self, agent):
        snapshot = self.settings.read(agent)
        eligibility, configured = self._eligibility()
        values = [value for value in snapshot.proxy_values(HTTP_KEYS)
                  if value != "" and (snapshot.agent != "agy" or value is not None)]
        if snapshot.claude_bridge_written:
            values = []
        url = None
        conflicts = []
        if values:
            try:
                if len(set(values)) != 1:
                    raise ValueError
                url = proxy_url(values[0])
            except (ValueError, TypeError, AgentConfigError):
                conflicts.append("existing_http_proxy_values")
        if any(snapshot.proxy_values(ALL_KEYS)):
            conflicts.append("native_all_proxy")
        if any(snapshot.proxy_values(BYPASS_KEYS)):
            conflicts.append("native_no_proxy")
        unsupported_reason, cli_version = self._bridge_support(agent)
        supports_member = unsupported_reason is None
        modes = ["local", "direct"] if sys.platform in MANAGED_PLATFORMS else []
        if eligibility == "eligible" and supports_member:
            modes.insert(0, "member")
        effective = snapshot.mode
        display_mode = snapshot.mode
        if effective == "legacy":
            # Legacy Codex/Claude/Cursor can be overridden by external settings.
            # Legacy AGY also evaluates member eligibility at launch.
            effective = "unknown"
            display_mode = self._legacy_display_mode(snapshot, eligibility, configured, url, conflicts)
        elif effective == "member" and (eligibility != "eligible" or not configured or not supports_member):
            effective = "blocked"
        elif effective == "member" and self._listener_unavailable(agent):
            conflicts.append("bridge_unavailable")
            effective = "blocked"
        else:
            try:
                # Assess local configuration only. A read never starts a listener.
                self.settings.launch(agent, None, lambda _agent: 1)
            except AgentConfigError as exc:
                conflicts.append(exc.code)
                effective = "blocked"
        return {"agent_id": agent, "configured_mode": snapshot.mode, "effective_mode": effective,
                "display_mode": display_mode, "config_file": str(snapshot.path), "revision": snapshot.revision, "proxy_url": url,
                "has_http_proxy": bool(values), "conflicts": conflicts, "supported_modes": modes,
                "member_config_pending": agent == "claude" and snapshot.mode == "member"
                and snapshot.claude_bridge_written != (sys.platform == "darwin"),
                "eligibility": eligibility, "bridge_supported": supports_member,
                "bridge_unsupported_reason": unsupported_reason, "cli_version": cli_version,
                "bridge_enforcement": ("sandbox" if sys.platform == "darwin" else "process_proxy")
                if supports_member else None,
                "bridge_state": ("unknown" if eligibility in ("unknown", "signed_out") else
                                 "configured" if configured else "unconfigured"),
                "applies_to": "new_processes"}

    def update_config(self, req):
        changed = self._save_config(req)
        return {**self.get_config(req["agent_id"]), "changed": changed}

    def _save_config(self, req, *, expected_owner=_ANY_ACCOUNT, commit_guard=nullcontext):
        agent, mode = req["agent_id"], req.get("mode")
        if sys.platform not in MANAGED_PLATFORMS:
            raise AgentConfigError("unsupported_platform", "Managed coding-agent settings are available on Linux, macOS, and Windows.")
        if mode not in MODES:
            raise AgentConfigError("invalid_mode", "Select a supported proxy mode.")
        revision = req.get("expected_revision")
        accept = req.get("accept_replace_http_proxy_keys", False)
        if not isinstance(revision, str) or len(revision) != 64 or type(accept) is not bool:
            raise AgentConfigError("bad_request", "A configuration revision is required.")
        url = proxy_url(req.get("proxy_url")) if mode == "local" else None
        if mode != "local" and req.get("proxy_url") is not None:
            raise AgentConfigError("bad_request", "Only local mode takes a proxy address.")
        prepare = None
        if mode == "member":
            if agent == "claude" or sys.platform == "win32":
                prepare = lambda: self.bridge(agent)
            else:
                prepare = lambda: self._require_member(agent)
        if expected_owner is not _ANY_ACCOUNT:
            prepare_bridge = prepare

            def check_owner():
                if account_scope(self.session_loader()) != expected_owner:
                    raise AgentConfigError("session_changed", "Core login changed before saving the runtime proxy.")

            def prepare():
                check_owner()
                if prepare_bridge is not None:
                    prepare_bridge()
                    check_owner()

        return self.settings.save(agent, mode, url, revision, replace_existing=accept, prepare=prepare,
                                  commit_guard=commit_guard)

    def inventory(self, agent=None, *, detailed=False):
        rows = []
        for key in (agent,) if agent else AGENTS:
            row = {"agent_id": key, "label": AGENTS[key]["label"],
                   "installed": bool(PROBES[key][1]()),
                   "install_supported": sys.platform in MANAGED_PLATFORMS}
            if detailed:
                try:
                    row["proxy"] = self.get_config(key)
                except AgentConfigError as exc:
                    if agent:
                        raise
                    row["proxy_error"] = exc.code
            rows.append(row)
        return {"agents": rows}

    @staticmethod
    def _proxy_selection(value):
        if value in ("bridge", "member"):
            return "member", None
        if value == "direct":
            return "direct", None
        return "local", proxy_url(value)

    def _install_through_bridge(self, agent, phase, *, owner, **options):
        if websocket is None:
            raise AgentConfigError("bridge_unavailable", "The bridge transport is unavailable.")
        session = self.session_loader()
        if account_scope(session) != owner:
            raise AgentConfigError("session_changed", "Core login changed before installation.")
        identity = _session_key(session)
        self._require_bridge_account(expected_owner=owner)

        def pinned_session():
            session = self.session_loader()
            return session if identity is not None and _session_key(session) == identity else None

        with self._lock:
            if self._closed:
                raise AgentConfigError("bridge_unavailable", "Core is shutting down.")
            if pinned_session() is None:
                raise AgentConfigError("session_changed", "Core login changed before installation.")
            try:
                listener = MemberProxy(pinned_session, port=0, status_loader=member_status, direct_relay=True,
                                       diagnostics=self.diagnostics)
            except ProxyError:
                raise AgentConfigError("bridge_unavailable", "Could not start the installer bridge.") from None
            self._installer_bridges.add(listener)
        try:
            if not listener.listening:
                raise AgentConfigError("bridge_unavailable", "The installer bridge is unavailable.")
            proxy = f"http://127.0.0.1:{listener.port}"
            return _run_install(agent, proxy, phase=phase, quiet=True, **options,
                                bridge_sandbox_port=listener.port if sys.platform == "darwin" else None)
        finally:
            listener.close()

    @contextmanager
    def _install_proxy_commit(self, job):
        if self._session_snapshot is None:
            raise AgentConfigError("session_unavailable", "Core could not confirm authorization to save the runtime proxy.")
        with self._session_snapshot() as (session, generation):
            if not self.install_profile_current():
                raise AgentConfigError("core_changed", "Core ownership could not be confirmed before saving.")
            if generation != job["session_generation"] or account_scope(session) != job["owner"]:
                raise AgentConfigError("session_changed", "Core login changed during installation.")
            yield
            if not self.install_profile_current():
                raise AgentConfigError("proxy_commit_unconfirmed",
                                       "The agent was installed, but Core changed during the proxy save. "
                                       "The saved runtime proxy could not be confirmed.")

    def _install_managed(self, job, agent, action, setup, runtime_proxy):
        def update(**fields):
            with self._lock:
                job.update(fields)

        try:
            owner = job["owner"]
            if account_scope(self.session_loader()) != owner:
                raise AgentConfigError("session_changed", "Core login changed before installation.")
            executable = PROBES[agent][1]()
            if action == "install" and executable:
                update(state="succeeded", skipped=True, phase="complete")
                return
            if action == "update" and not executable:
                raise AgentConfigError("not_installed", f"Install {agent} first with flops coding install {agent}.")
            execution = job["execution"]
            execution.checkpoint()
            revision = None
            default_runtime = False
            if action == "install":
                saved = self.settings.read(agent)
                default_runtime = (runtime_proxy is None and saved.mode == "legacy"
                                   and not any(saved.proxy_values(HTTP_KEYS + ALL_KEYS + BYPASS_KEYS))
                                   and not saved.data.get("mode"))
                if runtime_proxy is not None or default_runtime:
                    revision = saved.revision

            default = None
            if setup is None or default_runtime:
                eligibility, _ = self._eligibility(expected_owner=owner)
                if eligibility == "unknown" or account_scope(self.session_loader()) != owner:
                    raise AgentConfigError("eligibility_unknown", "Could not verify bridge eligibility for the installer defaults.")
                default = "bridge" if eligibility == "eligible" else "direct"
            if revision is not None:
                mode, url = self._proxy_selection(default if default_runtime else runtime_proxy)
                if mode == "member":
                    self._require_bridge_account(expected_owner=owner)
            if setup is None:
                setup = default
            options = {"execution": execution}
            if action == "update" and agent == "agy":
                options["update_executable"] = executable

            def phase(value):
                update(phase=value)

            if account_scope(self.session_loader()) != owner:
                raise AgentConfigError("session_changed", "Core login changed before installation.")
            update(route="bridge" if setup in ("bridge", "member") else "direct" if setup == "direct" else "local proxy")
            if setup in ("bridge", "member"):
                rc = self._install_through_bridge(agent, phase, owner=owner, **options)
            else:
                direct = setup == "direct"
                rc = _run_install(agent, None if direct else proxy_url(setup), direct=direct,
                                  phase=phase, quiet=True, **options)
            execution.checkpoint()
            if rc:
                stage = job["phase"]
                if stage in ("unreviewed_installer", "installer_layout_changed"):
                    raise AgentConfigError("unreviewed_installer", "The official AGY installer changed and was not executed. Core must review the new script.")
                raise AgentConfigError("install_failed", f"The installer failed during {stage} using {job['route']}.")
            if not PROBES[agent][1]():
                raise AgentConfigError("installed_not_discoverable", "Core could not find the agent after installation.")
            if revision is not None:
                with self._lock:
                    execution.checkpoint()
                    if account_scope(self.session_loader()) != owner:
                        raise AgentConfigError("session_changed", "Core login changed during installation. The runtime proxy was not saved.")
                    job["phase"] = "saving_proxy"
                try:
                    self._save_config({"agent_id": agent, "mode": mode, "proxy_url": url,
                                       "expected_revision": revision, "accept_replace_http_proxy_keys": True},
                                      expected_owner=owner, commit_guard=lambda: self._install_proxy_commit(job))
                except AgentConfigError as exc:
                    if exc.code == "proxy_commit_unconfirmed":
                        raise
                    raise AgentConfigError(exc.code, f"The agent was installed, but its runtime proxy was not saved. {exc}") from None
            update(state="succeeded", phase="complete")
        except InstallCancelled:
            execution = job["execution"]
            if execution.process_started:
                note = " Installation changes may remain." if execution.vendor_started else ""
                update(state="cancel_unconfirmed", phase="complete", error="cancel_unconfirmed",
                       message="Core ended the job but cannot confirm that detached processes stopped." + note)
            else:
                update(state="cancelled", phase="complete", error="install_cancelled", cancel_verified=True)
        except InstallTimedOut:
            stage = job["phase"]
            note = (" The vendor may have left installation changes or detached processes."
                    if job["execution"].vendor_started else "")
            update(state="failed", phase="complete", error="install_timeout",
                   message=f"A network connection or transfer timed out during {stage} via {job['route']}. "
                           f"Check reachability before retrying. No alternate route was attempted.{note}")
        except AgentConfigError as exc:
            update(state="failed", phase="complete", error=exc.code, message=str(exc))
        except (OSError, ValueError):
            update(state="failed", phase="complete", error="install_failed")
        except Exception:
            update(state="failed", phase="complete", error="internal_error")

    def start_install(self, req):
        managed = req.get("op") == "coding_agents.manage_install"
        platforms = MANAGED_PLATFORMS if managed else INSTALL_PLATFORMS
        if sys.platform not in platforms:
            raise AgentConfigError("unsupported_platform", "Core installation jobs are unavailable on this platform.")
        agent = req["agent_id"]
        key, force, route = req.get("idempotency_key"), req.get("force", False), req.get("download_route", "inherit")
        if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", key) or type(force) is not bool:
            raise AgentConfigError("bad_request", "A valid install idempotency key is required.")
        worker = self._install
        if managed:
            action, setup, runtime_proxy = req.get("action"), req.get("setup_proxy"), req.get("runtime_proxy")
            if (req.keys() - {"v", "op", "agent_id", "idempotency_key", "action", "setup_proxy", "runtime_proxy"}
                    or action not in ("install", "update") or (setup is not None and not isinstance(setup, str))
                    or (runtime_proxy is not None and (action != "install" or not isinstance(runtime_proxy, str)))):
                raise AgentConfigError("bad_request", "Invalid managed installation request.")
            request = (agent, action, setup, runtime_proxy)
            worker = self._install_managed
        else:
            if route not in ("inherit", "local_proxy") or (route == "inherit" and req.get("download_proxy_url") is not None):
                raise AgentConfigError("bad_request", "Invalid installer download routing.")
            proxy = proxy_url(req.get("download_proxy_url")) if route == "local_proxy" else None
            request = (agent, force, proxy)
        with self._lock:
            generation = None
            if managed and self._session_snapshot is not None:
                with self._session_snapshot() as (session, generation):
                    owner = account_scope(session)
            else:
                owner = account_scope(self.session_loader())
            for job in self._jobs.values():
                if self._owned_install(job, owner) and job["key"] == key:
                    if job["request"] != request:
                        raise AgentConfigError("idempotency_conflict", "The install key belongs to a different request.")
                    return self._public(job)
            if managed:
                installed = bool(PROBES[agent][1]())
                if action == "install" and installed:
                    return {"agent_id": agent, "state": "succeeded", "phase": "complete", "skipped": True}
                if action == "update" and not installed:
                    raise AgentConfigError("not_installed", f"Install {agent} first with flops coding install {agent}.")
            if self._closed:
                raise AgentConfigError("control_unavailable", "Core is shutting down.")
            for job in self._jobs.values():
                if job["state"] == "running":
                    if self._owned_install(job, owner):
                        raise AgentConfigError("install_busy", "Another coding-agent installation is in progress.")
                    # Installers share binaries and settings on this OS account.
                    raise AgentConfigError("install_unavailable", "Installation is unavailable on this Core right now.")
            job_id = uuid.uuid4().hex
            job = {"job_id": job_id, "key": key, "request": request, "owner": owner,
                   "agent_id": agent, "state": "running", "phase": "queued"}
            if managed:
                job["execution"] = InstallExecution()
                job["session_generation"] = generation
            self._jobs[job_id] = job
            if len(self._jobs) > 32:
                self._jobs.pop(next(iter(self._jobs)))
            # Non-daemon keeps a running vendor install from being abandoned on a normal Core shutdown.
            threading.Thread(target=worker, args=(job, *request),
                             name="coding-agent-install").start()
            return self._public(job)

    @staticmethod
    def _owned_install(job, owner):
        # None is the signed-out local scope. Older entries with no owner
        # cannot be safely attributed, including to that scope.
        return "owner" in job and job["owner"] == owner

    @staticmethod
    def _public(job):
        return {key: value for key, value in job.items() if key not in ("key", "request", "execution", "owner", "session_generation")}

    def install_status(self, req):
        job_id = req.get("job_id")
        with self._lock:
            job = self._jobs.get(job_id) if isinstance(job_id, str) else None
            if job is None or not self._owned_install(job, account_scope(self.session_loader())):
                raise AgentConfigError("install_not_found", "This installation is no longer tracked by Core.")
            return self._public(job)

    def cancel_install(self, req):
        key = req.get("idempotency_key")
        if not isinstance(key, str) or req.keys() - {"op", "v", "idempotency_key"}:
            raise AgentConfigError("bad_request", "A valid installation key is required.")
        with self._lock:
            owner = account_scope(self.session_loader())
            for job in self._jobs.values():
                if not self._owned_install(job, owner) or job["key"] != key or "execution" not in job:
                    continue
                if job["state"] == "running" and job["phase"] != "saving_proxy":
                    job["execution"].cancelled.set()
                    job["cancel_requested"] = True
                return self._public(job)
        raise AgentConfigError("install_not_found", "Core has not acknowledged this installation.")

    def _install(self, job, agent, force, proxy):
        def update(**fields):
            with self._lock:
                job.update(fields)

        probe = PROBES[agent][0]
        try:
            if account_scope(self.session_loader()) != job["owner"]:
                update(phase="complete", state="failed", error="session_changed")
                return
            update(phase="probing")
            if probe(force_refresh=True) and not force:
                update(phase="complete", state="succeeded", available_after=True, skipped=True)
                return
            if account_scope(self.session_loader()) != job["owner"]:
                update(phase="complete", state="failed", error="session_changed")
                return
            exit_code = _run_install(agent, proxy, phase=lambda phase: update(phase=phase), quiet=True)
            if exit_code:
                update(state="failed", exit_code=exit_code, error="install_failed")
                return
            update(phase="probing")
            available = probe(force_refresh=True)
            update(phase="complete", state="succeeded" if available else "failed",
                   available_after=available, exit_code=0, error=None if available else "installed_not_discoverable")
        except Exception:
            update(phase="complete", state="failed", error="install_failed")

    def _login(self, op, req):
        login_id = req.get("login_id")
        if sys.platform not in MANAGED_PLATFORMS or not isinstance(login_id, str) or not re.fullmatch(r"[a-f0-9-]{36}", login_id):
            raise AgentConfigError("login_unavailable", "Coding agent terminal is unavailable.")
        cli = op in CLI_TERMINAL_FIELDS
        if cli and (req.keys() - {"v", "op", "login_id"} - CLI_TERMINAL_FIELDS[op]):
            raise AgentConfigError("bad_request", "Unexpected terminal request field.")
        with self._login_lock:
            login = self._agy_login
            same_terminal = (login is not None and login.id == login_id
                             and cli == (self._cli_terminal_identity is not None))
            if op in ("coding_agents.login_close", CLI_TERMINAL_CLOSE):
                if same_terminal:
                    login.close()
                    self._agy_login = None
                    self._agy_login_bridge = None
                    self._terminal_agent = None
                    self._cli_terminal_identity = None
                return {}
            if op in TERMINAL_START_OPS:
                agent = "agy" if op == "coding_agents.login_start_native" else req.get("agent_id")
                if not isinstance(agent, str) or agent not in PROBES:
                    raise AgentConfigError("unknown_agent", "Unknown coding agent.")
                if self._closed:
                    raise AgentConfigError("login_unavailable", "Coding agent terminal is unavailable.")
                if login is not None and (not same_terminal or self._terminal_agent != agent) and login.running():
                    raise AgentConfigError("login_busy", "A coding agent terminal is already running.")
                if same_terminal and self._terminal_agent == agent:
                    if cli:
                        self._authorize_cli_terminal(self._cli_terminal_identity)
                    return self._login_bridge_status()
                session = self.session_loader()
                terminal_scope = account_scope(session)
                identity = _session_key(session) if cli else None
                options = {}
                if cli:
                    if identity is None or terminal_scope is None:
                        raise AgentConfigError("not_logged_in", "Sign in to start a coding agent terminal.")
                    cwd = req.get("cwd")
                    try:
                        if not isinstance(cwd, str) or not Path(cwd).is_absolute():
                            raise ValueError
                        cwd = Path(cwd).resolve(strict=True)
                        if not cwd.is_dir():
                            raise ValueError
                    except (OSError, ValueError, RuntimeError):
                        raise AgentConfigError("invalid_cwd", "The working directory must be accessible to Core.") from None
                    options.update(cwd=cwd, size=_terminal_size(req),
                                   authorize=lambda: self._authorize_cli_terminal(identity))
                trace = self.diagnostics.trace("terminal", agent, scope=terminal_scope) if self.diagnostics is not None else None
                if trace is not None:
                    trace.record(TerminalEvent.START)
                executable = PROBES[agent][1]()
                if not executable:
                    if trace is not None:
                        trace.record(TerminalEvent.CLI_MISSING)
                    raise AgentConfigError("cli_missing", "Core could not find the coding agent CLI.")
                try:
                    if trace is not None:
                        trace.record(TerminalEvent.PRECHECK_STARTED)
                    args = (agent, executable, login_id)
                    if trace is not None:
                        options["trace"] = trace
                    terminal, listener = self._agent_terminal(*args, **options)
                    if cli:
                        try:
                            self._authorize_cli_terminal(identity)
                        except AgentConfigError:
                            terminal.close()
                            raise
                    self._agy_login = terminal
                except BridgeProbeError as exc:
                    if trace is not None:
                        trace.record({
                            "probe_timeout": TerminalEvent.PRECHECK_TIMEOUT,
                            "connect_failed": TerminalEvent.PRECHECK_CONNECT_FAILED,
                            "tls_failed": TerminalEvent.PRECHECK_TLS_FAILED,
                            "account_status_failed": TerminalEvent.PRECHECK_ACCOUNT_UNAVAILABLE,
                            "relay_connect_failed": TerminalEvent.PRECHECK_CONNECT_FAILED,
                        }.get(exc.status.get("observed_reason") or exc.status["reason"], TerminalEvent.PRECHECK_REJECTED))
                    return {"error": exc.code, "bridge": exc.status}
                except AgentConfigError as exc:
                    if trace is not None:
                        trace.record({
                            "proxy_conflict": TerminalEvent.PROXY_CONFLICT,
                            "bridge_unsupported": TerminalEvent.BRIDGE_UNSUPPORTED,
                            "bridge_unavailable": TerminalEvent.BRIDGE_UNAVAILABLE,
                            "eligibility_unknown": TerminalEvent.PRECHECK_ACCOUNT_UNAVAILABLE,
                        }.get(exc.code, TerminalEvent.PRECHECK_REJECTED))
                    raise
                except OSError:
                    if trace is not None:
                        trace.record(TerminalEvent.SPAWN_FAILED)
                    raise AgentConfigError("login_terminal_unavailable", "Cannot start the coding agent terminal.") from None
                self._terminal_agent = agent
                self._cli_terminal_identity = identity
                self._terminal_scope = terminal_scope if account_scope(self.session_loader()) == terminal_scope else None
                self._terminal_display = {"id": uuid.uuid4().hex, "source": "terminal",
                                          "state": "open", "started_at": time.time()}
                self._agy_login_bridge = listener
                self._agy_bridge_next_read = 0.0
                return self._login_bridge_status()
            if not same_terminal:
                raise AgentConfigError("login_unavailable", "Coding agent terminal session has ended.")
            if cli:
                try:
                    self._authorize_cli_terminal(self._cli_terminal_identity)
                except AgentConfigError:
                    login.close()
                    raise
            text = req.get("text", "")
            cols, rows = _terminal_size(req)
            if not isinstance(text, str) or len(text) > 10924:
                raise AgentConfigError("login_invalid_input", "Invalid terminal input.")
            try:
                data = base64.b64decode(text, validate=True)
            except (ValueError, binascii.Error):
                raise AgentConfigError("login_invalid_input", "Invalid terminal input.") from None
            reply = login.exchange(data, cols, rows)
            if cli:
                try:
                    self._authorize_cli_terminal(self._cli_terminal_identity)
                except AgentConfigError:
                    login.close()
                    raise
                status = self._login_bridge_status().get("bridge", {})
                denial = status.get("observed_reason") or status.get("reason")
                if denial in ("revoked", "membership_required", "invalid_token", "session_expired"):
                    reply["member_denial"] = denial
                return reply
            return {**reply, **self._login_bridge_status()}

    def _authorize_cli_terminal(self, identity):
        if identity is None or identity != _session_key(self.session_loader()):
            raise AgentConfigError("session_changed", "Core login changed during the terminal session.")

    def _login_bridge_status(self):
        listener = self._agy_login_bridge
        if listener is None:
            return {}
        now = time.monotonic()
        if now >= self._agy_bridge_next_read:
            self._agy_bridge_sequence += 1
            self._agy_bridge_snapshot = {"bridge": {**listener.terminal_status(self._terminal_agent),
                                                    "sequence": self._agy_bridge_sequence}}
            self._agy_bridge_next_read = now + 1
        return self._agy_bridge_snapshot

    def _list_running(self, agents, req, *, include_agent=False):
        from .bg_task_registry import get_registry

        if req.keys() - {"op", "agent_id", "v"}:
            raise AgentConfigError("bad_request", "Unexpected running-session request field.")
        session = self.session_loader()
        scope = account_scope(session)
        if scope is None or (include_agent and _session_key(session) is None):
            raise AgentConfigError("not_logged_in", "Sign in to view running sessions.")
        with self._login_lock:
            terminal_agent = self._terminal_agent
            terminal = (dict(self._terminal_display)
                        if self._terminal_scope == scope and terminal_agent in agents
                        and self._agy_login is not None and self._agy_login.running()
                        and (self._cli_terminal_identity is None
                             or self._cli_terminal_identity == _session_key(session)) else None)
        registry = get_registry()
        rows = []
        for agent in agents:
            sessions = self.running_sessions.snapshot(registry, scope, agent)
            if terminal is not None and terminal_agent == agent:
                if include_agent:
                    terminal.update(foreground=True, background=False, can_interrupt=False)
                sessions.insert(0, terminal)
            if include_agent:
                rows.extend(dict(row, agent_id=agent) for row in sessions)
            else:
                rows.extend(sessions)
        if include_agent:
            if _session_key(self.session_loader()) != _session_key(session):
                raise AgentConfigError("session_changed", "Core account changed during the read.")
            rows.sort(key=lambda row: row["started_at"], reverse=True)
        elif account_scope(self.session_loader()) != scope:
            raise AgentConfigError("session_changed", "Core account changed during the read.")
        return {"sessions": rows, "checked_at": time.time()}

    def _interrupt(self, agent, req):
        from .bg_task_registry import get_registry

        display_id = req.get("display_id")
        if (req.keys() - {"op", "agent_id", "display_id", "v"}
                or not isinstance(display_id, str) or not re.fullmatch(r"[0-9a-f]{32}", display_id)):
            raise AgentConfigError("bad_request", "Invalid interrupt request.")
        scope = account_scope(self.session_loader())
        if scope is None:
            raise AgentConfigError("not_logged_in", "Sign in to interrupt a task.")

        def authorized():
            return account_scope(self.session_loader()) == scope

        try:
            self.running_sessions.interrupt(get_registry(), scope, agent, display_id, authorized)
        except InterruptError as exc:
            raise AgentConfigError(str(exc), "The task could not be interrupted safely.") from None
        return {"status": "interrupt_requested"}

    def handle(self, req):
        op = req.get("op")
        if op in (*TERMINAL_START_OPS, *CLI_TERMINAL_FIELDS, "coding_agents.login_exchange", "coding_agents.login_close"):
            return self._login(op, req)
        if op == "coding_agents.list":
            return self.list()
        if op == "coding_agents.install_status":
            return self.install_status(req)
        if op == "coding_agents.cancel_install":
            return self.cancel_install(req)
        if op == "coding_agents.diagnostic_summary":
            if req.keys() - {"op", "v"}:
                raise AgentConfigError("bad_request", "Unexpected diagnostic request field.")
            if self.diagnostics is None:
                return {"events": []}
            session = self.session_loader()
            scope = account_scope(session)
            if scope is None or not session.access_token:
                return {"events": []}
            access_token = session.access_token
            read_status = {}
            result = {"events": self.diagnostics.summary(scope=scope, read_status=read_status),
                      "journal": self.diagnostics.health(scope=scope)}
            probe_events = self.diagnostics.probe_summary(scope=scope, read_status=read_status)
            if read_status:
                result["journal"]["read_status"] = read_status
            current = self.session_loader()
            if account_scope(current) != scope or current.access_token != access_token:
                return {"events": []}
            if probe_events:
                result["probe_events"] = probe_events
            return result
        agent = req.get("agent_id")
        if op == "coding_agents.inventory":
            detailed = req.get("detailed", False)
            if (req.keys() - {"v", "op", "agent_id", "detailed"} or type(detailed) is not bool
                    or (agent is not None and (not isinstance(agent, str) or agent not in AGENTS))):
                raise AgentConfigError("bad_request", "Invalid agent inventory request.")
            return self.inventory(agent, detailed=detailed)
        if op == "coding_agents.list_running_cli":
            if agent is not None and (not isinstance(agent, str) or agent not in AGENTS):
                raise AgentConfigError("unknown_agent", "Unknown coding agent.")
            return self._list_running((agent,) if agent else AGENTS, req, include_agent=True)
        if not isinstance(agent, str) or agent not in AGENTS:
            raise AgentConfigError("unknown_agent", "Unknown coding agent.")
        if op == "coding_agents.interrupt":
            return self._interrupt(agent, req)
        if op == "coding_agents.list_running":
            return self._list_running((agent,), req)
        if op == "coding_agents.get_config":
            return self.get_config(agent)
        if op == "coding_agents.verify_egress":
            return self.verify_egress(agent, req)
        if op == "coding_agents.update_config":
            return self.update_config(req)
        if op in ("coding_agents.start_install", "coding_agents.manage_install"):
            return self.start_install(req)
        raise AgentConfigError("unknown_op", "Unknown coding-agent control operation.")
