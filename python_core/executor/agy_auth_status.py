"""Bounded AGY quota and ACP authentication checks without model prompts."""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from functools import partial
from pathlib import Path
from threading import Event
from typing import TypedDict

from .cli_models import DiscoveryError, MAX_BYTES, Session
from .proxy_json import read_object


_PROXY_FAILURE = re.compile(
    rb"proxyconnect|proxy authentication required|proxy error|proxy server refused|"
    rb"unable to (?:connect to|tunnel through) (?:the )?proxy", re.I,
)
_NETWORK_FAILURE = re.compile(
    rb"connection (?:refused|reset)|"
    rb"no such host|temporary failure in name resolution|network is unreachable|"
    rb"i/o timeout|context deadline exceeded|tls handshake|x509:|"
    rb"certificate verify failed|dial tcp|connectex:|unexpected eof", re.I,
)
_AUTH_DIAGNOSTIC_FAILURE = re.compile(
    rb"(?:failed|error)[^\r\n]*(?:oauth|token refresh|loadCodeAssist)", re.I,
)
_GATE = b"G"
_WINDOWS_USAGE_VERSION = "1.5.20"
_WINDOWS_STATUS_TIMEOUT = 12
_QUOTA_HEADING = re.compile(
    r"(?im)^[^\w\n]*(?:your )?(?:models? (?:& |and )?)?(?:quotas?|usage)"
    r"(?: (?:summary|status|usage|report))?[ \t:#*\r]*$"
)
_PERCENT = r"(?<![\w.+-])(?:100(?:\.0+)?|[0-9]{1,2}(?:\.[0-9]+)?)\s*%"
_QUOTA_VALUE = re.compile(_PERCENT)
_QUOTA_FIELD = re.compile(r"(?i)\b(?:quota(?: remaining)?|5[ -]?(?:h|hours?)|weekly)\s*[:=]\s*" + _PERCENT)
_QUOTA_WINDOW = re.compile(
    r"(?i)\b(?:weekly|[0-9]+[ -]?(?:h|hours?))\b"
    r"|(?<![\w\-\u2010\u2011])five[ \t\u2010\u2011-]hours?\b",
)
_REMAINING = re.compile(_PERCENT + r"\s+remaining\b|\bremaining\s*[:=]?\s*" + _PERCENT, re.I)
_QUOTA_FAILURE = re.compile(
    rb"\b(?:failed to (?:fetch|refresh|retrieve)|error (?:fetching|refreshing|retrieving))"
    rb" (?:user |model )?(?:quota|usage)\b|\b(?:quota|usage) (?:fetch|refresh|request) failed\b", re.I,
)
_ANSI_SGR = re.compile(r"\x1b\[[0-9;]*m")


def run_windows_gate(argv: list[str]) -> int:
    # Read exactly the release byte without buffering any ACP input.
    if sys.platform != "win32" or os.read(0, 1) != _GATE:
        return 2
    # Give CreateProcess the redirected handles explicitly, including in a
    # frozen gate. Default stdio can leave the ACP child disconnected.
    return subprocess.call(
        argv, stdin=sys.stdin.buffer, stdout=sys.stdout.buffer, stderr=sys.stderr.buffer,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def _launch_in_job(job, argv, **kwargs):
    from .conpty import assign_process_job

    entry = [sys.executable] if getattr(sys, "frozen", False) else [
        sys.executable, str(Path(__file__).resolve().parents[1] / "runtime.py"),
    ]
    proc = subprocess.Popen([*entry, "--agy-auth-probe-gate", *argv], **kwargs)
    try:
        # The gate cannot start AGY until the gate itself is in the job.
        assign_process_job(job, int(proc._handle))
        proc.stdin.write(_GATE)
        proc.stdin.flush()
    except OSError:
        try:
            proc.stdin.close()
            proc.wait(timeout=1)
        finally:
            proc.stdout.close()
        raise
    return proc


class _WindowsProbeSession(Session):
    def __init__(self, argv, cwd, env, timeout, *, cancelled, stderr=subprocess.DEVNULL):
        from .conpty import close_process_job, create_process_job

        self.job = create_process_job()
        try:
            super().__init__(argv, cwd, env, timeout, cancelled=cancelled,
                             launcher=partial(_launch_in_job, self.job), stderr=stderr)
        except BaseException:
            close_process_job(self.job)
            raise

    def close(self):
        from .conpty import close_process_job

        self.stop.set()
        try:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
            try:
                self.proc.wait(timeout=0.6)
            except subprocess.TimeoutExpired:
                pass
        finally:
            close_process_job(self.job)
        self.proc.wait(timeout=1)
        self._close_output()


def _mac_sandbox(cwd: str, executable: str) -> list[str]:
    # Deny by default. A browser can be opened through a helper, LaunchServices
    # IPC, or a local listener, so blocking only a PATH entry is insufficient.
    # A native AGY executable gets stdio and scratch storage. Builds that need
    # extra processes or IPC cannot establish status through this probe.
    return ["/usr/bin/sandbox-exec", "-p", (
        "(version 1) (deny default) (allow file-read*) (allow sysctl-read)"
        f" (allow process-exec (literal {json.dumps(executable, ensure_ascii=False)}))"
        f" (allow file-write* (subpath {json.dumps(cwd, ensure_ascii=False)})"
        ' (literal "/dev/null"))'
    )]


def probe_blocked(reason, *, network_cause=None):
    details = {"stage": "launch", "process": "not_started", "network": "not_checked", "elapsed_ms": 0}
    if network_cause:
        details["network_cause"] = network_cause
    return {"state": "unknown", "reason": reason, "diagnostics": details}


def _windows_workspace() -> str:
    # AGY can persist an implicit artifact per cwd even for session/list.
    # Reuse a dedicated directory; never query one of the user's projects.
    parent = Path.home().resolve() / ".flops"
    workspace = parent / "agy-auth-probe"
    parent.mkdir(exist_ok=True)
    if parent.resolve() != parent:
        raise DiscoveryError("probe_workspace_unavailable")
    workspace.mkdir(exist_ok=True)
    if workspace.resolve() != workspace or any(workspace.iterdir()):
        raise DiscoveryError("probe_workspace_unavailable")
    return str(workspace)


_TRANSPORT_FAILURES = {
    "cancelled": "cancelled",
    "timeout": "timeout",
    "cli_closed_without_catalog": "process_closed",
    "output_limit": "output_limit",
    "cleanup_failed": "cleanup_failed",
}


class _RequestStatus(TypedDict):
    outcome: str
    elapsed_ms: int


def _request_status(session, request_id, method, params, valid_result) -> _RequestStatus:
    started = time.monotonic()
    try:
        session.send({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        reply = session.rpc_reply(request_id)
        if "result" in reply and "error" not in reply and valid_result(reply["result"]):
            outcome = "success"
        elif "result" not in reply and isinstance(reply.get("error"), dict):
            error = reply["error"]
            outcome = ("auth_required" if error.get("code") == -32000
                       and error.get("message") == "Authentication required" else "rpc_error")
        else:
            outcome = "invalid_reply"
    except DiscoveryError as exc:
        outcome = _TRANSPORT_FAILURES.get(str(exc), "transport_error")
    except RecursionError:
        outcome = "invalid_reply"
    except (OSError, subprocess.SubprocessError):
        outcome = "transport_error"
    return {"outcome": outcome, "elapsed_ms": _elapsed_ms(started)}


def _elapsed_ms(started):
    return round((time.monotonic() - started) * 1000)


def _read_probe_log(log):
    # A failed CLI may leave a non-regular entry. Never block on a pipe
    # or follow a log link outside the temporary workspace.
    try:
        if not stat.S_ISREG(log.lstat().st_mode):
            return b""
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        with os.fdopen(os.open(log, flags), "rb") as stream:
            return stream.read(MAX_BYTES + 1) if stat.S_ISREG(os.fstat(stream.fileno()).st_mode) else b""
    except OSError:
        return b""


def _network_status(log):
    data = _read_probe_log(log)
    cause = _network_cause(data)
    if cause:
        return "failure_detected", None if cause == "network" else cause
    return ("no_failure_detected" if data and len(data) <= MAX_BYTES else "unavailable"), None


def _network_cause(data):
    if _PROXY_FAILURE.search(data):
        return "proxy"
    if _NETWORK_FAILURE.search(data):
        return "network"
    if _AUTH_DIAGNOSTIC_FAILURE.search(data):
        return "auth_service"
    return None


def _windows_probe_env(env, scratch):
    child_env = {key: value for key, value in env.items() if key.upper() not in {"TEMP", "TMP", "NO_PROXY"}}
    child_env.update(TEMP=scratch, TMP=scratch)
    return child_env


def check_agy_auth(executable: str, env: dict[str, str], cancelled: Event, *, timeout=5):
    if sys.platform != "darwin" or not Path("/usr/bin/sandbox-exec").is_file():
        return probe_blocked("browser_isolation_unavailable")
    return _check_agy_acp(executable, env, cancelled, timeout=timeout)


def _check_agy_acp(executable: str, env: dict[str, str], cancelled: Event, *, timeout=5):
    started = time.monotonic()
    details: dict[str, str | _RequestStatus] = {
        "stage": "launch", "process": "not_started", "network": "not_checked",
    }

    def finish(reason):
        return {"state": "logged_out" if reason == "auth_required" else "unknown",
                "reason": reason, "diagnostics": {**details, "elapsed_ms": _elapsed_ms(started)}}

    windows = sys.platform == "win32"
    if cancelled.is_set():
        return finish("cancelled")
    if windows and (not Path(executable).is_absolute() or not executable.lower().endswith(".exe")):
        return finish("unsupported_executable")
    try:
        workspace = (_probe_workspace(details, "flops-agy-status-") if windows
                     else tempfile.TemporaryDirectory(prefix="flops-agy-status-"))
        with workspace as directory:
            scratch = str(Path(directory).resolve())
            log = Path(scratch) / "acp.log"
            if windows:
                cwd, prefix, session_type = _windows_workspace(), [], _WindowsProbeSession
                child_env = _windows_probe_env(env, scratch)
            else:
                executable = str(Path(executable).resolve(strict=True))
                cwd, prefix, session_type = scratch, _mac_sandbox(scratch, executable), Session
                child_env = {key: value for key, value in env.items() if not key.startswith(("DYLD_", "LD_"))}
                child_env.update(TMPDIR=scratch, AGY_CLI_DISABLE_AUTO_UPDATE="1")
            argv = [*prefix, executable, "acp", "--stdio", "--include-default-customizations=false",
                    "--disable-telemetry", "--log-file", str(log)]
            if cancelled.is_set():
                return finish("cancelled")
            session = session_type(argv, cwd, child_env, timeout, cancelled=cancelled)
            try:
                details["stage"] = "initialize"
                initialize = _request_status(
                    session, 1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}},
                    lambda result: isinstance(result, dict) and result.get("protocolVersion") == 1,
                )
                details["initialize"] = initialize
                outcome = initialize["outcome"]
                if outcome == "success" and not cancelled.is_set():
                    details["stage"] = "session_list"
                    session_list = _request_status(
                        session, 2, "session/list", {"cwd": cwd},
                        lambda result: isinstance(result, dict) and isinstance(result.get("sessions"), list),
                    )
                    details["session_list"] = session_list
                    outcome = session_list["outcome"]
            finally:
                try:
                    session.close()
                    details["process"] = "clean_exit" if session.proc.returncode == 0 else "nonzero_exit"
                except (OSError, subprocess.SubprocessError):
                    details["process"] = "cleanup_failed"
            details["network"], network_cause = _network_status(log)
            if network_cause:
                details["network_cause"] = network_cause
            if cancelled.is_set() or outcome == "cancelled":
                reason = "cancelled"
            elif outcome == "timeout":
                reason = "timeout"
            elif details["process"] == "cleanup_failed":
                reason = "cleanup_failed"
            elif details["network"] == "failure_detected":
                reason = "network_failure"
            elif outcome == "success":
                reason = ("session_list_succeeded" if details["process"] == "clean_exit" else "process_failed")
            elif outcome == "auth_required":
                if details["process"] != "clean_exit":
                    reason = "process_failed"
                else:
                    reason = "auth_required" if details["network"] == "no_failure_detected" else "diagnostics_unavailable"
            else:
                reason = outcome
    except DiscoveryError:
        reason = "workspace_unavailable"
    except (OSError, ValueError, subprocess.SubprocessError):
        reason = "launch_failed" if details["stage"] == "launch" else "cleanup_failed"
    return finish(reason)


@contextmanager
def _probe_workspace(details, prefix):
    directory = tempfile.mkdtemp(prefix=prefix)
    try:
        yield Path(directory).resolve()
    finally:
        for delay in (0.05, 0.10, 0.20, None):
            try:
                shutil.rmtree(directory)
            except FileNotFoundError:
                break
            except OSError as exc:
                if getattr(exc, "winerror", None) not in (32, 33) or delay is None:
                    details["workspace_cleanup"] = "failed"
                    break
                time.sleep(delay)
            else:
                break


def _windows_command(argv, cwd, env, deadline, cancelled, details=None):
    remaining = deadline - time.monotonic()
    if cancelled.is_set():
        raise DiscoveryError("cancelled")
    if remaining <= 0:
        raise DiscoveryError("timeout")
    session = _WindowsProbeSession(argv, cwd, env, remaining, cancelled=cancelled, stderr=subprocess.STDOUT)
    if details is not None:
        details["process"] = "running"
    chunks = []
    cleanup_failed = False
    try:
        # The gate has already consumed its release byte.
        session.proc.stdin.close()
        while (line := session.line()) is not None:
            chunks.append(line)
    finally:
        try:
            session.close()
        except (OSError, subprocess.SubprocessError):
            cleanup_failed = True
        try:
            code = session.proc.poll()
        except OSError:
            code = None
        cleanup_failed |= code is None
        if details is not None:
            details["process"] = "exit_unconfirmed" if code is None else "clean_exit" if code == 0 else "nonzero_exit"
            if cleanup_failed:
                details["process_cleanup"] = "failed"
    if time.monotonic() >= deadline:
        raise DiscoveryError("timeout")
    if cleanup_failed:
        raise DiscoveryError("cleanup_failed")
    return code, "".join(chunks)


def _usage_network_cause(log, output, error, *, nonzero_exit):
    if isinstance(error, str) and error:
        # The envelope owns the failure classification. Background activity
        # must not relabel a credential error as a connection problem.
        return _network_cause(error.encode("utf-8"))
    diagnostic = [line.encode("utf-8") for line in output.splitlines() if not line.lstrip().startswith("{")]
    if nonzero_exit and (cause := _network_cause(b"\n".join(diagnostic))):
        return cause
    diagnostic.extend(_read_probe_log(log)[:MAX_BYTES].splitlines())
    # A log failure must name the quota operation to override the result.
    return next((cause for line in diagnostic if _QUOTA_FAILURE.search(line)
                 and (cause := _network_cause(line))), None)


def _usage_result(output):
    envelopes = []
    for line in output.splitlines():
        if line.lstrip().startswith("{"):
            try:
                envelopes.append(read_object(line.strip()))
            except (ValueError, RecursionError):
                return "invalid_reply", None
    if len(envelopes) != 1:
        return "invalid_reply", None
    result = envelopes[0]
    if result.get("status") == "ERROR":
        return "usage_error", result.get("error")
    if result.get("status") != "SUCCESS" or result.get("error") not in (None, ""):
        return "invalid_reply", None
    usage = result.get("usage")
    if not isinstance(usage, dict) or type(usage.get("total_tokens")) is not int:
        return "invalid_reply", None
    tokens = [value for key, value in usage.items() if key.endswith("_tokens")]
    if any(type(value) is not int or value < 0 for value in tokens):
        return "invalid_reply", None
    if any(result.get(key) not in (None, "") for key in ("conversation_id", "session_id")) or any(tokens):
        return "unexpected_model_activity", None
    response = result.get("response")
    if not isinstance(response, str):
        return "invalid_reply", None
    report = _ANSI_SGR.sub("", response)
    rows = [row for row in report.splitlines() if "%" in row]
    if not rows or any(len(_QUOTA_VALUE.findall(row)) != row.count("%") for row in rows):
        return "invalid_reply", None
    has_heading = bool(_QUOTA_HEADING.search(report))
    for row in rows:
        if not (_QUOTA_FIELD.search(row) or (_REMAINING.search(row) and
                                            (has_heading or _QUOTA_WINDOW.search(row)))):
            return "invalid_reply", None
    return "usage_succeeded", None


def _check_agy_usage(executable: str, env: dict[str, str], cancelled: Event, *, command, acp_probe):
    """Validate Windows quota results using explicitly supplied transports.

    The ordinary Windows Job transport only handles cleanup. No automatic
    caller may supply it until browser activation is isolated independently.
    """
    started = time.monotonic()
    deadline = started + _WINDOWS_STATUS_TIMEOUT
    details = {"stage": "launch", "process": "not_started", "network": "not_checked"}

    def finish(reason, *, logged_out=False):
        if cancelled.is_set():
            reason, logged_out = "cancelled", False
        state = "logged_out" if logged_out else "authenticated" if reason == "usage_succeeded" else "unknown"
        details["elapsed_ms"] = _elapsed_ms(started)
        return {"state": state, "reason": reason, "diagnostics": details}

    def run_stage(stage, argv, stage_deadline):
        details.update(stage=stage, process="not_started")
        stage_started = time.monotonic()
        outcome = "transport_error"
        try:
            code, output = command(argv, str(cwd), child_env, stage_deadline, cancelled, details)
        except DiscoveryError as exc:
            outcome = _TRANSPORT_FAILURES.get(str(exc), "transport_error")
            raise
        except (OSError, ValueError, subprocess.SubprocessError):
            outcome = "launch_failed"
            raise
        else:
            outcome = "success" if code == 0 else "nonzero_exit"
            details["process"] = "clean_exit" if code == 0 else "nonzero_exit"
            return code, output
        finally:
            details[stage] = {"outcome": outcome, "elapsed_ms": _elapsed_ms(stage_started)}

    if cancelled.is_set():
        return finish("cancelled")
    if not Path(executable).is_absolute() or not executable.lower().endswith(".exe"):
        return finish("unsupported_executable")
    try:
        with _probe_workspace(details, "flops-agy-usage-") as scratch:
            cwd = scratch / "workspace"
            cwd.mkdir()
            child_env = _windows_probe_env(env, str(scratch))
            code, version = run_stage("version", [executable, "--version"], min(deadline, time.monotonic() + 3))
            if code != 0:
                return finish("process_failed")
            if version.strip() != _WINDOWS_USAGE_VERSION:
                return finish("usage_build_unsupported")

            log = scratch / "agy.log"
            try:
                code, output = run_stage("usage", [executable, "-p", "/usage", "--output-format", "json",
                                                   "--log-file", str(log)], deadline)
            except (DiscoveryError, OSError, subprocess.SubprocessError):
                details["network"], cause = _network_status(log)
                if cause:
                    details["network_cause"] = cause
                raise
            reason, error = _usage_result(output)
            cause = _usage_network_cause(log, output, error, nonzero_exit=code != 0)
            details["network"] = "failure_detected" if cause else "no_failure_detected"
            if cause:
                if cause != "network":
                    details["network_cause"] = cause
                return finish("network_failure")

            if code != 0 and reason != "usage_error":
                reason = "process_failed"
            remaining = deadline - time.monotonic()
            if reason in ("usage_error", "process_failed") and remaining > 0 and not cancelled.is_set():
                # A quota failure alone does not identify an auth method or
                # prove sign-out. Consult only the existing explicit ACP signal.
                details["stage"] = "acp"
                acp = acp_probe(executable, env, cancelled, timeout=min(5, remaining))
                acp_details = acp.get("diagnostics", {})
                details["acp"] = acp_details
                for key in ("workspace_cleanup", "process_cleanup"):
                    if acp_details.get(key) == "failed":
                        details[key] = "failed"
                details["network"] = acp_details.get("network", "unavailable")
                if cause := acp_details.get("network_cause"):
                    details["network_cause"] = cause
                if time.monotonic() >= deadline:
                    return finish("timeout")
                if acp["reason"] != "session_list_succeeded":
                    return finish(acp["reason"], logged_out=acp["state"] == "logged_out")
            if remaining <= 0:
                return finish("timeout")
            return finish(reason)
    except DiscoveryError as exc:
        return finish(_TRANSPORT_FAILURES.get(str(exc), "transport_error"))
    except (OSError, ValueError, subprocess.SubprocessError):
        return finish("cleanup_failed" if details["process"] != "not_started" else "launch_failed")
    finally:
        details["elapsed_ms"] = _elapsed_ms(started)
