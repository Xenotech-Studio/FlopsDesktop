"""Check the documented ACP authentication error without creating a conversation."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import time
from functools import partial
from pathlib import Path
from threading import Event
from typing import TypedDict
from urllib.parse import urlsplit

from .cli_models import DiscoveryError, MAX_BYTES, Session


_PROXY_FAILURE = re.compile(rb"proxyconnect|proxy authentication required", re.I)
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
    def __init__(self, argv, cwd, env, timeout, *, cancelled):
        from .conpty import close_process_job, create_process_job

        self.job = create_process_job()
        try:
            super().__init__(argv, cwd, env, timeout, cancelled=cancelled,
                             launcher=partial(_launch_in_job, self.job))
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


def _mac_sandbox(cwd: str, env: dict[str, str]) -> list[str]:
    # AGY needs loopback to talk to its own language server. Block external
    # connections and configured proxy ports, even on loopback.
    profile = (
        "(version 1) (allow default) (deny network-outbound)"
        ' (allow network-outbound (remote ip "localhost:*"))'
        f" (deny file-write*) (allow file-write* (subpath {json.dumps(cwd)})"
        ' (literal "/dev/null"))'
    )
    proxy_ports = set()
    for key, value in env.items():
        if key.lower() in {"http_proxy", "https_proxy", "all_proxy"} and value:
            proxy = urlsplit(value if "://" in value else f"http://{value}")
            proxy_ports.add(proxy.port or (443 if proxy.scheme == "https" else 80))
    for port in sorted(proxy_ports):
        profile += f' (deny network-outbound (remote ip "localhost:{port}"))'
    return ["/usr/bin/sandbox-exec", "-p", profile]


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
    except (OSError, subprocess.SubprocessError):
        outcome = "transport_error"
    return {"outcome": outcome, "elapsed_ms": _elapsed_ms(started)}


def _elapsed_ms(started):
    return round((time.monotonic() - started) * 1000)


def _network_status(log):
    # Inspect only the temporary log, and report the category, never the source.
    try:
        with log.open("rb") as stream:
            data = stream.read(MAX_BYTES + 1)
    except OSError:
        return "unavailable", None
    if _PROXY_FAILURE.search(data):
        return "failure_detected", "proxy"
    if _NETWORK_FAILURE.search(data):
        return "failure_detected", None
    if _AUTH_DIAGNOSTIC_FAILURE.search(data):
        return "failure_detected", "auth_service"
    return ("no_failure_detected" if data and len(data) <= MAX_BYTES else "unavailable"), None


def check_agy_auth(executable: str, env: dict[str, str], cancelled: Event):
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
        with tempfile.TemporaryDirectory(prefix="flops-agy-status-") as directory:
            scratch = str(Path(directory).resolve())
            log = Path(scratch) / "acp.log"
            if windows:
                cwd, prefix, session_type = _windows_workspace(), [], _WindowsProbeSession
                child_env = {key: value for key, value in env.items() if key.upper() not in {"TEMP", "TMP"}}
                child_env.update(TEMP=scratch, TMP=scratch)
            else:
                cwd, prefix, session_type = scratch, _mac_sandbox(scratch, env), Session
                child_env = {**env, "TMPDIR": scratch}
            argv = [*prefix, executable, "acp", "--stdio", "--include-default-customizations=false",
                    "--disable-telemetry", "--log-file", str(log)]
            if cancelled.is_set():
                return finish("cancelled")
            session = session_type(argv, cwd, child_env, 5, cancelled=cancelled)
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
            elif details["process"] == "cleanup_failed":
                reason = "cleanup_failed"
            elif details["network"] == "failure_detected":
                reason = "network_failure"
            elif outcome == "success":
                reason = ("session_list_succeeded" if details["process"] == "clean_exit" else "process_failed")
            elif outcome == "auth_required":
                if windows and details["process"] != "clean_exit":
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
