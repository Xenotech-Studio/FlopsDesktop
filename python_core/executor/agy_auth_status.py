"""Check the documented ACP authentication error without creating a session."""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

from .cli_models import DiscoveryError, MAX_BYTES, Session


_NETWORK_FAILURE = re.compile(
    rb"proxyconnect|proxy authentication required|connection (?:refused|reset)|"
    rb"no such host|temporary failure in name resolution|network is unreachable|"
    rb"i/o timeout|context deadline exceeded|tls handshake|x509:|"
    rb"certificate verify failed|dial tcp|unexpected eof|"
    rb"(?:failed|error)[^\r\n]*(?:oauth|token refresh|loadCodeAssist)", re.I,
)
_UNKNOWN = {"state": "unknown", "reason": "unconfirmed"}


def check_agy_auth(executable: str, env: dict[str, str], cancelled: Event):
    try:
        with tempfile.TemporaryDirectory(prefix="flops-agy-status-") as directory:
            cwd = str(Path(directory).resolve())
            log = Path(cwd) / "acp.log"
            # AGY needs loopback to talk to its own language server. Block
            # external connections and configured proxy ports, even on loopback,
            # so the probe cannot refresh credentials through the saved route.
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
            argv = ["/usr/bin/sandbox-exec", "-p", profile, executable, "acp", "--stdio",
                    "--include-default-customizations=false", "--disable-telemetry", "--log-file", str(log)]
            if cancelled.is_set():
                return _UNKNOWN
            session = Session(argv, cwd, {**env, "TMPDIR": cwd}, 5, cancelled=cancelled)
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
            if (cancelled.is_set() or "result" in reply or not isinstance(error, dict)
                    or error.get("code") != -32000 or error.get("message") != "Authentication required"):
                return _UNKNOWN
            # AGY can report auth failures alongside connectivity failures.
            # Diagnostics stay on scratch and only this fixed status leaves Core.
            with log.open("rb") as stream:
                diagnostics = stream.read(MAX_BYTES + 1)
            if not diagnostics or len(diagnostics) > MAX_BYTES or _NETWORK_FAILURE.search(diagnostics):
                return _UNKNOWN
            return {"state": "logged_out"}
    except (DiscoveryError, OSError, ValueError, subprocess.SubprocessError):
        return _UNKNOWN
