"""Public coding-agent controls. All state and launch policy belong to Core."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path

from . import ports_cli
from .coding_terminal import run_terminal
from .ports_cli import ControlError

AGENTS = ("claude", "codex", "cursor", "agy")


def add_parser(sub):
    coding = sub.add_parser("coding", help="Manage coding agents on this machine")
    coding.add_argument("-v", "--verbose", action="store_true", help="Include a brief proxy summary in the agent inventory")
    commands = coding.add_subparsers(dest="coding_command")
    show = commands.add_parser("show", help="Show an agent's installation and proxy status")
    show.add_argument("agent", choices=AGENTS)
    set_proxy = commands.add_parser("set-proxy", help="Set the saved proxy for future agent launches")
    set_proxy.add_argument("agent", choices=AGENTS)
    set_proxy.add_argument("route", metavar="ADDRESS|bridge|direct")
    for action in ("install", "update"):
        command = commands.add_parser(action, help=f"{action.capitalize()} an agent using its official installer")
        command.add_argument("agent", choices=AGENTS)
        command.add_argument("--setup-proxy", metavar="ADDRESS|bridge|direct",
                             help="Proxy for this installer only (default: based on bridge entitlement)")
        if action == "install":
            command.add_argument("--proxy", metavar="ADDRESS|bridge|direct",
                                 help="Save this agent runtime proxy after installation (default: based on bridge entitlement)")

    proxy = commands.add_parser("proxy", help="Manage the saved proxy policy")
    proxy_commands = proxy.add_subparsers(dest="proxy_command", required=True)
    get = proxy_commands.add_parser("get", help="Show saved and effective proxy settings")
    set_config = proxy_commands.add_parser("set", help="Apply a proxy policy to new processes")
    check = proxy_commands.add_parser("check", help="Check configured member egress")
    for command in (get, set_config, check):
        command.add_argument("agent", choices=AGENTS)
        command.add_argument("--json", action="store_true")
    set_config.add_argument("mode", choices=("direct", "member", "local"))
    set_config.add_argument("--url", metavar="ADDRESS", help="HTTP(S) proxy origin, required for local")
    set_config.add_argument("--if-revision", metavar="REV", help="Only write if this revision still matches")
    set_config.add_argument("--replace-http-proxy", action="store_true", help="Allow replacement of existing HTTP(S) keys")
    check.add_argument("--fresh", action="store_true", help="Require a new member egress probe")

    run = commands.add_parser("run", help="Attach this terminal to a managed native CLI")
    run.add_argument("agent", choices=AGENTS)
    run.add_argument("--cwd", metavar="DIR", help="Working directory (defaults to the current directory)")

    listing = commands.add_parser("list", help="Show running coding-agent sessions on this Core")
    listing.add_argument("agent", choices=AGENTS, nargs="?")
    listing.add_argument("--background", action="store_true", help="Only show sessions with background work")
    listing.add_argument("--json", action="store_true")

    interrupt = commands.add_parser("interrupt", help="Request interruption of one running session")
    interrupt.add_argument("agent", choices=AGENTS)
    interrupt.add_argument("display_id", metavar="DISPLAY_ID")
    interrupt.add_argument("--json", action="store_true")


def _valid_install_receipt(result):
    if not isinstance(result, dict):
        return False
    state = result.get("state")
    phase = result.get("phase")
    job_id = result.get("job_id")
    return (state in ("running", "succeeded", "failed", "cancelled", "cancel_unconfirmed")
            and isinstance(phase, str) and bool(phase.strip())
            and ((isinstance(job_id, str) and bool(job_id.strip()))
                 or (state == "succeeded" and result.get("skipped") is True)))


def call(operation, *, expected_pid=None, **params):
    try:
        result = ports_cli.call(f"coding_agents.{operation}", control_namespace="coding-agents",
                                expected_pid=expected_pid, **params)
        if operation in ("manage_install", "install_status", "cancel_install") and not _valid_install_receipt(result):
            raise ports_cli.ControlDeliveryUnknown("control_unavailable", "Invalid Core installation acknowledgement")
    except ControlError as exc:
        # Core 0.2.57 rejects the null setup route before creating a job.
        if (operation == "manage_install" and params.get("setup_proxy", "") is None
                and exc.code == "bad_request" and exc.message == "Invalid managed installation request."):
            raise ControlError("unsupported_core", "Selecting the installer proxy by bridge entitlement requires "
                               "Flops Core 0.2.58 or later. Switch to an updated Core and retry.") from None
        if exc.code == "unknown_op" or (operation == "list_running_cli" and exc.code == "unknown_agent"):
            raise ControlError("unsupported_core", "This Core does not support the command. Upgrade Core.") from None
        if operation == "manage_install" and isinstance(exc, ports_cli.ControlDeliveryUnknown):
            raise ControlError("install_submission_unknown",
                               "Core did not acknowledge the request. The job may have started and its final state "
                               "is unconfirmed. Do not submit it again until you verify its outcome.") from None
        if exc.code == "core_not_running":
            message = "Coding control is absent. Start Core or upgrade an older Core."
            if operation == "manage_install":
                message += " The request was not sent."
            raise ControlError("control_unavailable", message) from None
        if operation == "manage_install" and isinstance(exc, ports_cli.ControlRequestNotSent):
            raise ControlError(exc.code, f"{exc.message} The request was not sent.") from None
        raise
    if not isinstance(result, dict):
        raise ControlError("bad_response", "Core returned an invalid coding control response.")
    return result


def _emit(result, as_json, message):
    if as_json:
        print(json.dumps(result, ensure_ascii=True))
    else:
        print(message)


def _proxy(args):
    agent = args.agent
    if args.proxy_command == "check":
        result = call("verify_egress", agent_id=agent, fresh=args.fresh)
        _emit(result, args.json, f"{agent}: {result['stage']} · {result['error'] or 'available'}")
        return 0 if result["available"] else 1

    if args.proxy_command == "get":
        result = call("get_config", agent_id=agent)
    else:
        revision = args.if_revision
        if revision is None:
            revision = call("get_config", agent_id=agent)["revision"]
        result = call("update_config", agent_id=agent, mode=args.mode, proxy_url=args.url,
                      expected_revision=revision, accept_replace_http_proxy_keys=args.replace_http_proxy)

    details = [f"{agent}: {result['configured_mode']} (effective: {result['effective_mode']})"]
    if result["proxy_url"]:
        details.append(f"Proxy: {result['proxy_url']}")
    details.append(f"Revision: {result['revision']}")
    if result["configured_mode"] == "member":
        reason = result["bridge_unsupported_reason"]
        summary = f"{result['eligibility']}, {result['bridge_state']}"
        details.append(f"Member bridge: {summary}" + (f" ({reason})" if reason else ""))
    if result["conflicts"]:
        details.append("Conflicts: " + ", ".join(result["conflicts"]))
    if "changed" in result:
        details.append("Saved for new processes." if result["changed"] else "Already configured.")
    _emit(result, args.json, "\n".join(details))
    return 0


def _route_label(mode):
    return "bridge" if mode == "member" else mode


def _summary(config):
    mode = _route_label(config["configured_mode"])
    effective = _route_label(config["effective_mode"])
    address = config.get("proxy_url")
    return f"{mode} ({effective})" + (f" · {address}" if address else "")


def _inventory(args):
    agent = getattr(args, "agent", None)
    rows = call("inventory", agent_id=agent, detailed=bool(agent or args.verbose))["agents"]
    if agent:
        row, = rows
        config = row["proxy"]
        print(f"{row['label']} ({agent}): {'installed' if row['installed'] else 'not installed'}")
        print(f"Proxy: {_summary(config)}")
        print(f"Bridge: {config['eligibility']}, {config['bridge_state']}")
        if reason := config.get("bridge_unsupported_reason"):
            print(f"Bridge status: {reason}")
        if conflicts := config.get("conflicts"):
            print("Conflicts: " + ", ".join(conflicts))
        print(f"Config file: {config['config_file']}")
        return 0
    for row in rows:
        line = f"{row['agent_id']}  {row['label']}  {'installed' if row['installed'] else 'not installed'}"
        if args.verbose:
            proxy = _summary(row["proxy"]) if "proxy" in row else row["proxy_error"]
            line += f"  proxy: {proxy}"
        print(line)
    return 0


def _set_proxy(args):
    modes = {"bridge": "member", "member": "member", "direct": "direct"}
    mode = modes.get(args.route, "local")
    revision = call("get_config", agent_id=args.agent)["revision"]
    result = call("update_config", agent_id=args.agent, mode=mode,
                  proxy_url=args.route if mode == "local" else None,
                  expected_revision=revision, accept_replace_http_proxy_keys=True)
    print(f"{args.agent}: {_summary(result)}")
    return 0


class _InstallProgress:
    def __init__(self, action, stream):
        self.action = action
        self.stream = stream
        self.tty = stream.isatty()
        self.started = time.monotonic()
        self.last = None
        self.width = 0

    def show(self, job):
        phase = job["phase"]
        if phase not in ("queued", "downloading", "executing", "release_manifest",
                         "release_payload", "saving_proxy"):
            phase = "working"
        route = job.get("route")
        routing = f" via {route}" if route in ("bridge", "direct", "local proxy") else " (selecting proxy)"
        status = f"{phase}{routing}"
        if not self.tty:
            if status != self.last:
                print(f"[coding {self.action}] {status}", file=self.stream, flush=True)
            self.last = status
            return
        self.last = status
        self._draw()

    def _draw(self):
        elapsed = int(time.monotonic() - self.started)
        hours, remainder = divmod(elapsed, 3600)
        minutes, seconds = divmod(remainder, 60)
        message = f"{hours:02}:{minutes:02}:{seconds:02} [coding {self.action}] {self.last}"
        try:
            columns = os.get_terminal_size(self.stream.fileno()).columns
        except (OSError, ValueError):
            columns = 80
        if columns <= 1:
            columns = 80
        # Carriage return and padding work on terminals without ANSI support.
        max_width = columns - 1
        message = message[:max_width]
        self.stream.write("\r" + message.ljust(min(self.width, max_width)))
        self.stream.flush()
        self.width = len(message)

    def finish(self):
        if self.tty and self.last is not None:
            self._draw()
            self.stream.write("\n")
            self.stream.flush()
            self.last = None


def _install(args):
    agent, action = args.agent, args.coding_command
    try:
        core_pid = ports_cli.install_runtime_pid()
    except KeyboardInterrupt:
        return 130
    key = uuid.uuid4().hex
    progress = _InstallProgress(action, sys.stderr)
    try:
        job = call("manage_install", agent_id=agent, action=action, setup_proxy=args.setup_proxy,
                   runtime_proxy=getattr(args, "proxy", None), idempotency_key=key, expected_pid=core_pid)
        while job["state"] == "running":
            progress.show(job)
            time.sleep(0.5)
            job_id = job["job_id"]
            try:
                job = call("install_status", job_id=job_id, expected_pid=core_pid)
            except (ControlError, OSError, ValueError) as exc:
                raise ControlError("install_status_unavailable",
                                   f"Lost status for Core job {job_id}. Its final state is unknown. "
                                   "It may still be running. No cancellation was sent.") from exc
    except KeyboardInterrupt:
        progress.finish()
        try:
            job = call("cancel_install", idempotency_key=key, expected_pid=core_pid)
            if job["state"] == "running" and job.get("cancel_requested"):
                print(f"Cancellation requested for install job {job['job_id']}.", file=sys.stderr)
                if sys.platform != "win32":
                    deadline = time.monotonic() + 5
                    while job["state"] == "running" and time.monotonic() < deadline:
                        time.sleep(0.2)
                        job = call("install_status", job_id=job["job_id"], expected_pid=core_pid)
            state = job["state"]
            if state == "cancelled" and job.get("cancel_verified") is not True:
                state = "cancel_unconfirmed"
            print(f"Install job {job['job_id']} state: {state}.", file=sys.stderr)
            if state == "cancel_unconfirmed":
                print(job.get("message") or "Core could not confirm the vendor process tree stopped.", file=sys.stderr)
            elif state == "running":
                print("Core may still be running this installation.", file=sys.stderr)
        except (ControlError, KeyboardInterrupt, OSError, ValueError):
            print("Core did not confirm cancellation. The installation may still be running.", file=sys.stderr)
        return 130
    finally:
        progress.finish()
    if job["state"] != "succeeded":
        raise ControlError(job.get("error") or "install_failed",
                           job.get("message") or "The official installer could not complete.")
    if job.get("skipped"):
        print(f"{agent} is already installed.")
    elif action == "install":
        print(f"Installed {agent}. Use `flops coding run {agent}` to launch it and sign in.")
    else:
        print(f"Updated {agent}. Its saved runtime proxy was preserved.")
    return 0


def _list(args):
    result = call("list_running_cli", agent_id=args.agent)
    if args.background:
        result["sessions"] = [row for row in result["sessions"] if row.get("background")]
    rows = result["sessions"]
    if args.json:
        print(json.dumps(result, ensure_ascii=True))
    elif not rows:
        print("No running coding-agent sessions.")
    else:
        ports_cli._print_table([
            [row["agent_id"], row["id"], row["source"], row["state"],
             datetime.fromtimestamp(row["started_at"], timezone.utc).strftime("%Y-%m-%d %H:%M:%SZ"),
             "/".join(kind for kind in ("foreground", "background") if row.get(kind)) or "foreground",
             row.get("interrupt_error") or row.get("interrupt_reason") or ("yes" if row.get("can_interrupt") else "no")]
            for row in rows
        ], ["AGENT", "DISPLAY_ID", "SOURCE", "STATE", "STARTED (UTC)", "WORK", "INTERRUPT"])
    return 0


def _request_error(args):
    if args.coding_command == "proxy" and args.proxy_command == "set":
        if (args.mode == "local") != (args.url is not None):
            return "Only local mode requires --url."
        if args.if_revision is not None and not re.fullmatch(r"[a-f0-9]{64}", args.if_revision):
            return "--if-revision must be the 64-digit revision from proxy get."
    if args.coding_command == "interrupt" and not re.fullmatch(r"[a-f0-9]{32}", args.display_id):
        return "Pass the complete DISPLAY_ID from coding list."
    return None


def dispatch(args):
    as_json = getattr(args, "json", False)
    exit_code = 1
    try:
        if error := _request_error(args):
            exit_code = 2
            raise ControlError("bad_request", error)
        if sys.platform not in ("darwin", "win32", "linux"):
            raise ControlError("unsupported_platform", "Coding agent control requires Linux, macOS, or Windows.")
        if args.coding_command in (None, "show"):
            return _inventory(args)
        if args.coding_command == "set-proxy":
            return _set_proxy(args)
        if args.coding_command in ("install", "update"):
            return _install(args)
        if args.coding_command == "proxy":
            return _proxy(args)
        if args.coding_command == "list":
            return _list(args)
        if args.coding_command == "run":
            cwd = os.path.abspath(os.path.expanduser(args.cwd or os.curdir))
            return run_terminal(call, args.agent, Path(cwd))
        result = call("interrupt", agent_id=args.agent, display_id=args.display_id)
        _emit(result, as_json, "Interrupt requested. Check coding list to see whether it has ended.")
        return 0
    except ControlError as exc:
        code, message = exc.code, exc.message
    except (OSError, ValueError, KeyError, TypeError):
        code, message = "control_unavailable", "Coding control could not complete the operation."
    if as_json:
        print(json.dumps({"ok": False, "error": code, "message": message}, ensure_ascii=True))
    else:
        print(f"[coding] {code}: {message}", file=sys.stderr)
    return exit_code
