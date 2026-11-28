"""Compatibility entry point for the shared Core coding-agent installer."""
import os
import stat
import sys
import time
import uuid
from pathlib import Path

from python_core.executor.coding_agent_install import _run_install, add_install_subparser, dispatch as _dispatch
from .ports_cli import ControlError, call, control_endpoint


def dispatch(args):
    if sys.platform != "darwin" or args.install_cmd == "list":
        return _dispatch(args)

    def install(agent, proxy):
        endpoint = Path(control_endpoint(namespace="coding-agents"))
        try:
            info = endpoint.lstat()
        except FileNotFoundError:
            # Keep working with old Core versions and on a headless Mac.
            return _run_install(agent, proxy)
        try:
            parent = endpoint.parent.lstat()
            if (not stat.S_ISSOCK(info.st_mode) or not stat.S_ISDIR(parent.st_mode)
                    or any(item.st_uid != os.getuid() or item.st_mode & 0o077 for item in (info, parent))):
                raise ControlError("control_untrusted", "Coding-agent control socket is not private")
            job = call("coding_agents.start_install", control_namespace="coding-agents",
                       agent_id=agent, force=args.force, idempotency_key=uuid.uuid4().hex,
                       download_route="local_proxy" if proxy else "inherit", download_proxy_url=proxy)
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
        except (ControlError, OSError) as exc:
            print(f"[install:{agent}] {exc}", file=sys.stderr)
            return 1

    return _dispatch(args, install=install)


__all__ = ["add_install_subparser", "dispatch"]
