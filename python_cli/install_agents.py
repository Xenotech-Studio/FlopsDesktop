"""Compatibility entry point for the shared Core coding-agent installer."""
import json
import os
import socket
import stat
import sys
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from python_core.executor.coding_agent_install import _run_install, add_install_subparser, dispatch as _dispatch
from .ports_cli import ControlConnectRefused, ControlEndpointMissing, ControlError, call, control_endpoint, session_dir


def _core_absent(session_dir):
    """A live PID or any ambiguous loopback listener check rules out fallback."""
    addresses = {("127.0.0.1", 18300)}
    try:
        configured = urlsplit(os.environ.get("FLOPS_RUNTIME_URL", "http://127.0.0.1:18300"))
        if configured.scheme != "http" or configured.hostname not in ("127.0.0.1", "localhost", "::1"):
            return False
        port = configured.port if configured.port is not None else 80
        if not port:
            return False
        hosts = ("127.0.0.1", "::1") if configured.hostname == "localhost" else (configured.hostname,)
        addresses.update((host, port) for host in hosts)
        try:
            identity = json.loads((session_dir / "runtime.pid").read_text(encoding="utf-8"))
        except FileNotFoundError:
            identity = None
        else:
            if not isinstance(identity, dict) or type(identity.get("pid")) is not int or identity["pid"] <= 0:
                return False
            if sys.platform == "win32":
                # A recorded Windows PID is ambiguous without an authenticated pipe.
                return False
            try:
                os.kill(identity["pid"], 0)
            except ProcessLookupError:
                pass
            else:
                return False
            port = identity.get("port")
            if type(port) is int and 0 < port <= 65535:
                addresses.add(("127.0.0.1", port))
        for address in addresses:
            try:
                with socket.create_connection(address, timeout=0.5):
                    return False
            except ConnectionRefusedError:
                continue
    except (OSError, ValueError):
        return False
    return True


def dispatch(args):
    if sys.platform not in ("darwin", "win32") or args.install_cmd == "list":
        return _dispatch(args)

    def install(agent, proxy):
        endpoint = None
        try:
            if sys.platform == "darwin":
                endpoint = Path(control_endpoint(namespace="coding-agents"))
                try:
                    info = endpoint.lstat()
                except FileNotFoundError:
                    # Keep working with old Core versions and on a headless Mac.
                    return _run_install(agent, proxy)
                parent = endpoint.parent.lstat()
                if (not stat.S_ISSOCK(info.st_mode) or not stat.S_ISDIR(parent.st_mode)
                        or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (info, parent))):
                    raise ControlError("control_untrusted", "Coding-agent control socket is not private")
            try:
                job = call("coding_agents.start_install", control_namespace="coding-agents",
                           agent_id=agent, force=args.force, idempotency_key=uuid.uuid4().hex,
                           download_route="local_proxy" if proxy else "inherit", download_proxy_url=proxy)
            except ControlEndpointMissing:
                if sys.platform == "win32" and _core_absent(session_dir()):
                    return _run_install(agent, proxy)
                raise
            except ControlConnectRefused:
                if endpoint is not None and _core_absent(endpoint.parent.parent) and os.path.samestat(info, endpoint.lstat()):
                    return _run_install(agent, proxy)
                raise
            last = None
            while job["state"] == "running":
                if job["phase"] != last:
                    last = job["phase"]
                    print(f"[install:{agent}] {last}", file=sys.stderr)
                time.sleep(0.75)
                job = call("coding_agents.install_status", control_namespace="coding-agents", job_id=job["job_id"])
            if job["state"] == "succeeded":
                return 0
            print(f"[install:{agent}] {job.get('error') or 'install_failed'}", file=sys.stderr)
            return job.get("exit_code") or 1
        except (ControlError, OSError, ValueError) as exc:
            print(f"[install:{agent}] {exc}", file=sys.stderr)
            return 1

    return _dispatch(args, install=install)


__all__ = ["add_install_subparser", "dispatch"]
