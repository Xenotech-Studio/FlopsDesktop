"""Executor-local, bounded catalog queries; never sends a prompt or opens a turn.

Invoked through the same login shell/cwd/environment as the corresponding CLI.
Only whitelisted catalog fields leave this process. No credential files are read.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

MAX_BYTES = 1024 * 1024
MAX_MODELS = 128
TIMEOUT = 8.0
SENTINEL = "FLOPS_MODEL_CATALOG="


class DiscoveryError(Exception):
    pass


class Session:
    """Bound both time and bytes on pipes (including Windows); reap only our child."""

    def __init__(self, argv: list[str], cwd: str, env: dict[str, str], timeout: float,
                 *, cancelled: threading.Event | None = None, launcher=None, windows_no_profile: bool = False):
        self.cancelled = cancelled
        self.deadline = time.monotonic() + timeout
        self.script_path: str | None = None
        stderr = subprocess.DEVNULL
        if os.name == "nt" and argv[0].lower().endswith((".cmd", ".bat")):
            from .shell_runner import popen_windows_cli_pipes
            self.proc, self.script_path = popen_windows_cli_pipes(argv, cwd, env, stderr=stderr,
                                                                  windows_no_profile=windows_no_profile)
        else:
            self.proc = (launcher or subprocess.Popen)(
                argv, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=stderr, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        self.q: queue.Queue[Any] = queue.Queue(maxsize=128)
        self.stop = threading.Event()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _read(self) -> None:
        total = 0
        while not self.stop.is_set():
            raw = self.proc.stdout.readline(MAX_BYTES + 1)
            total += len(raw)
            value: Any = raw.decode("utf-8", errors="replace") if raw else None
            if total > MAX_BYTES:
                value = DiscoveryError("output_limit")
            while not self.stop.is_set():
                try:
                    self.q.put(value, timeout=0.05)
                    break
                except queue.Full:
                    pass
            if value is None or isinstance(value, Exception):
                return

    def line(self) -> str | None:
        while True:
            if self.cancelled is not None and self.cancelled.is_set():
                raise DiscoveryError("cancelled")
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise DiscoveryError("timeout")
            try:
                value = self.q.get(timeout=remaining if self.cancelled is None else min(remaining, 0.1))
                break
            except queue.Empty:
                continue
        if isinstance(value, Exception):
            raise value
        return value

    def send(self, value: dict[str, Any]) -> None:
        self.proc.stdin.write((json.dumps(value) + "\n").encode())
        self.proc.stdin.flush()

    def response(self, request_id: Any, *, claude: bool = False) -> dict[str, Any]:
        if not claude:
            reply = self.rpc_reply(request_id)
            if "error" in reply:
                raise DiscoveryError("rpc_rejected_or_unsupported")
            return reply.get("result") or {}
        while True:
            line = self.line()
            if line is None:
                raise DiscoveryError("cli_closed_without_catalog")
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if not isinstance(obj, dict):
                continue
            if obj.get("type") != "control_response":
                continue
            response = obj.get("response") or {}
            if response.get("request_id") != request_id:
                continue
            if response.get("subtype") == "error":
                # Do not echo arbitrary provider errors, which may contain credentials.
                raise DiscoveryError("initialize_rejected")
            return response.get("response") or {}

    def rpc_reply(self, request_id: Any) -> dict[str, Any]:
        while True:
            line = self.line()
            if line is None:
                raise DiscoveryError("cli_closed_without_catalog")
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if isinstance(obj, dict) and obj.get("id") == request_id and "method" not in obj:
                return obj

    def close(self) -> None:
        self.stop.set()
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=0.3)
        except subprocess.TimeoutExpired:
            if self.script_path and os.name == "nt":
                # stdin EOF is the graceful stop; if a wrapper hangs, stop only
                # the process tree created for this query, never by image name.
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               timeout=1, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            else:
                self.proc.terminate()
            try:
                self.proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=0.5)
        self._close_output()

    def _close_output(self) -> None:
        self.reader.join(timeout=0.3)
        self.proc.stdout.close()
        if self.script_path:
            Path(self.script_path).unlink(missing_ok=True)


def model_row(model_id: Any, name: Any = None, default: Any = None) -> dict[str, Any]:
    if not isinstance(model_id, str) or not model_id or model_id != model_id.strip() or len(model_id) > 256:
        raise DiscoveryError("invalid_catalog_shape")
    row: dict[str, Any] = {"id": model_id}
    if isinstance(name, str):
        row["display_name"] = name[:256]
    if isinstance(default, bool):
        row["is_default"] = default
    return row


def codex_models(session: Session) -> tuple[list[dict[str, Any]], bool]:
    session.send({"id": 1, "method": "initialize", "params": {
        "clientInfo": {"name": "flops_models", "version": "1"}}})
    session.response(1)
    session.send({"method": "initialized"})
    rows: list[dict[str, Any]] = []
    cursor = None
    for page in range(8):
        params: dict[str, Any] = {"limit": 32, "includeHidden": False}
        if cursor:
            params["cursor"] = cursor
        session.send({"id": page + 2, "method": "model/list", "params": params})
        data = session.response(page + 2)
        if not isinstance(data.get("data"), list):
            raise DiscoveryError("model_list_unsupported")
        for item in data["data"]:
            if not item.get("hidden"):
                # `model` is the CLI -m value; `id` is the app-server record ID.
                rows.append(model_row(item.get("model"), item.get("displayName"), item.get("isDefault")))
        cursor = data.get("nextCursor")
        if len(rows) >= MAX_MODELS or not cursor:
            return rows[:MAX_MODELS], bool(cursor or len(rows) > MAX_MODELS)
    return rows[:MAX_MODELS], True


def claude_models(session: Session) -> tuple[list[dict[str, Any]], bool]:
    # Agent SDK's supportedModels() reads the initialize control response.
    # No user message, session resume, or inference request is sent.
    session.send({"type": "control_request", "request_id": "flops_models", "request": {
        "subtype": "initialize", "hooks": {}, "agents": {}}})
    result = session.response("flops_models", claude=True)
    items = result.get("models")
    if not isinstance(items, list):
        raise DiscoveryError("supported_models_not_exposed_by_cli")
    return [model_row(x.get("value"), x.get("displayName")) for x in items[:MAX_MODELS]], len(items) > MAX_MODELS


def parse_cursor_models(text: str) -> tuple[list[dict[str, Any]], bool]:
    clean = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
    if "No models available for this account." in clean:
        return [], False
    # Official command currently presents `<id> - <display name>` text.
    # Reject unrecognized formats; never infer an ID from a display name.
    rows = []
    for line in clean.splitlines():
        match = re.fullmatch(r"\s*([A-Za-z0-9][A-Za-z0-9._:/\[\]-]*)\s+[-–]\s+(.+?)\s*", line)
        if match:
            rows.append(model_row(match[1], match[2]))
    if not rows:
        raise DiscoveryError("cursor_catalog_format_unsupported")
    return rows[:MAX_MODELS], len(rows) > MAX_MODELS


def parse_agy_models(text: str) -> tuple[list[dict[str, Any]], bool]:
    rows = []
    for line in text.splitlines():
        if not line.strip():
            continue
        model_id, separator, name = line.partition("\t")
        if (not separator or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", model_id)
                or not name.strip() or not name.isprintable()):
            raise DiscoveryError("agy_catalog_format_unsupported")
        rows.append(model_row(model_id, name))
    if not rows:
        raise DiscoveryError("agy_catalog_format_unsupported")
    return rows[:MAX_MODELS], len(rows) > MAX_MODELS


def discover_cli_models(agent_type: str, cwd: str, refresh: bool = False,
                        *, timeout: float = TIMEOUT, executable: str | None = None, windows_no_profile: bool = False) -> dict[str, Any]:
    observed_at = dt.datetime.now(dt.timezone.utc).isoformat()
    sources = {"codex": "codex app-server model/list", "claude": "claude SDK initialize.models",
               "cursor": "agent models", "agy": "agy models"}
    result: dict[str, Any] = {
        "agent_type": agent_type, "cwd": cwd, "models": [], "status": "error",
        "source": {"kind": sources.get(agent_type, "unsupported"), "observed_at": observed_at,
                   "freshness": "provider_managed", "refresh_requested": refresh,
                   "refresh_guaranteed": False, "entitlement_verified": False},
    }
    session = None
    settings_dir = None
    try:
        executable = executable or (shutil.which("cursor-agent") or shutil.which("agent") if agent_type == "cursor"
                                    else shutil.which({"codex": "codex", "claude": "claude", "agy": "agy"}[agent_type]))
        if not executable:
            raise DiscoveryError("cli_not_installed")
        env = dict(os.environ)
        if agent_type == "claude":
            env.pop("CLAUDECODE", None)
            # Config files avoid JSON quote loss through native Windows batch
            # wrappers / Windows PowerShell's legacy argument passing.
            settings_dir = tempfile.TemporaryDirectory(prefix="flops-models-")
            settings = Path(settings_dir.name) / "settings.json"
            mcp = Path(settings_dir.name) / "mcp.json"
            settings.write_text('{"disableAllHooks":true}', encoding="utf-8")
            mcp.write_text('{"mcpServers":{}}', encoding="utf-8")
            argv = [executable, "--print", "--input-format", "stream-json", "--output-format", "stream-json",
                    "--verbose", "--no-session-persistence", "--settings", str(settings),
                    "--strict-mcp-config", "--mcp-config", str(mcp)]
        elif agent_type == "codex":
            argv = [executable, "app-server"]
            if windows_no_profile:
                from .coding_agent_proxy import WINDOWS_CODEX_PROXY_OPTIONS
                argv[1:1] = WINDOWS_CODEX_PROXY_OPTIONS
        else:
            argv = [executable, "models"]
        session = Session(argv, cwd, env, timeout, **({"windows_no_profile": True} if windows_no_profile else {}))
        if agent_type == "agy":
            # A catalog lookup cannot answer an interactive login prompt.
            session.proc.stdin.close()
        if agent_type == "codex":
            models, truncated = codex_models(session)
        elif agent_type == "claude":
            models, truncated = claude_models(session)
        else:
            lines = []
            while True:
                line = session.line()
                if line is None:
                    break
                lines.append(line)
            session.proc.wait(timeout=max(0.01, session.deadline - time.monotonic()))
            stdout = "".join(lines)
            if session.proc.returncode:
                if agent_type == "agy":
                    raise DiscoveryError("agy_models_failed")
                raise DiscoveryError("cursor_models_failed")
            parse_models = parse_agy_models if agent_type == "agy" else parse_cursor_models
            models, truncated = parse_models(stdout)

        result.update(status="partial" if truncated else "ok", models=models, truncated=truncated)
    except DiscoveryError as exc:
        result["discovery_error"] = str(exc)
    except (OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired):
        result["discovery_error"] = "query_failed"
    finally:
        if session:
            session.close()
        if settings_dir:
            settings_dir.cleanup()
    return result


def helper_argv(agent_type: str, cwd: str, executable: str) -> list[str]:
    entry = ([sys.executable] if getattr(sys, "frozen", False) else
             [sys.executable, str(Path(__file__).resolve().parents[1] / "runtime.py")])
    return [*entry, "--subagent-model-catalog", "--agent-type", agent_type,
            "--cwd", cwd, "--executable", executable]


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--agent-type", required=True, choices=("codex", "claude", "cursor", "agy"))
    parser.add_argument("--cwd", required=True)
    parser.add_argument("--refresh", action="store_true")
    parser.add_argument("--executable")
    parser.add_argument("--windows-member-proxy", action="store_true")
    args = parser.parse_args(argv)
    print(SENTINEL + json.dumps(discover_cli_models(args.agent_type, args.cwd, args.refresh, executable=args.executable,
                                                   windows_no_profile=args.windows_member_proxy), ensure_ascii=False))


if __name__ == "__main__":
    main()
