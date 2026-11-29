"""Check the documented ACP authentication error without creating a conversation."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from functools import partial
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

from .cli_models import DiscoveryError, MAX_BYTES, Session


_NETWORK_FAILURE = re.compile(
    rb"proxyconnect|proxy authentication required|connection (?:refused|reset)|"
    rb"no such host|temporary failure in name resolution|network is unreachable|"
    rb"i/o timeout|context deadline exceeded|tls handshake|x509:|"
    rb"certificate verify failed|dial tcp|connectex:|unexpected eof|"
    rb"(?:failed|error)[^\r\n]*(?:oauth|token refresh|loadCodeAssist)", re.I,
)
_UNKNOWN = {"state": "unknown", "reason": "unconfirmed"}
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


def check_agy_auth(executable: str, env: dict[str, str], cancelled: Event):
    windows = sys.platform == "win32"
    if windows and (not Path(executable).is_absolute() or not executable.lower().endswith(".exe")):
        return _UNKNOWN
    if cancelled.is_set():
        return _UNKNOWN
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
                return _UNKNOWN
            session = session_type(argv, cwd, child_env, 5, cancelled=cancelled)
            try:
                session.send({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                              "params": {"protocolVersion": 1, "clientCapabilities": {}}})
                initialized = session.rpc_reply(1).get("result")
                if not isinstance(initialized, dict) or initialized.get("protocolVersion") != 1:
                    return _UNKNOWN
                session.send({"jsonrpc": "2.0", "id": 2, "method": "session/list",
                              "params": {"cwd": cwd}})
                reply = session.rpc_reply(2)
            finally:
                session.close()

            error = reply.get("error")
            if (cancelled.is_set() or (windows and session.proc.returncode != 0)
                    or "result" in reply or not isinstance(error, dict)
                    or error.get("code") != -32000 or error.get("message") != "Authentication required"):
                return _UNKNOWN
            # Diagnostics stay on scratch and only the fixed status leaves Core.
            with log.open("rb") as stream:
                diagnostics = stream.read(MAX_BYTES + 1)
            if not diagnostics or len(diagnostics) > MAX_BYTES or _NETWORK_FAILURE.search(diagnostics):
                return _UNKNOWN
            return {"state": "logged_out"}
    except (DiscoveryError, OSError, ValueError, subprocess.SubprocessError):
        return _UNKNOWN
