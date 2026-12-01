"""Codex's official stdio protocol. No exec stdin injection or automatic retries."""
from __future__ import annotations

from concurrent.futures import Future, TimeoutError as FutureTimeout
from functools import lru_cache
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import threading
from typing import Any, Callable


class ProtocolError(Exception):
    def __init__(
        self,
        code: str,
        message: str,
        *,
        sent: bool = False,
        rpc_id: int | None = None,
        is_timeout: bool = False,
    ):
        super().__init__(message)
        self.code, self.sent, self.rpc_id = code, sent, rpc_id
        self.is_timeout = is_timeout


class Rejected(ProtocolError):
    def __init__(self, error: dict[str, Any], rpc_id: int):
        super().__init__("codex_rpc_rejected", str(error.get("message") or "Codex rejected the request"),
                         rpc_id=rpc_id)
        self.error = error


def launch_pipes(argv: list[str], cwd: str, env: dict[str, str], *, launch_policy=None):
    """Preserve the executor login environment, keep protocol stdout off the PTY.

    FD 3 preserves the original stdout pipe across Unix login startup. Profile
    output goes to stderr; only the final exec writes to the protocol pipe.
    """
    if os.name == "nt":
        from .shell_runner import popen_windows_cli_pipes
        kwargs = {"launch_policy": launch_policy} if launch_policy is not None else {}
        return popen_windows_cli_pipes(argv, cwd, env, **kwargs)
    from ..shared.noninteractive_exec_env import merge_noninteractive_exec_env
    shell = env.get("SHELL") or "/bin/bash"
    command = (launch_policy.command(shlex.join(argv)) if launch_policy else "exec " + shlex.join(argv)) + " 1>&3 3>&-"
    wrapper = "exec 3>&1; exec " + shlex.quote(shell) + " -ilc " + shlex.quote(command) + " 1>&2"
    return subprocess.Popen(["/bin/sh", "-c", wrapper], cwd=cwd,
        env=merge_noninteractive_exec_env(env), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, start_new_session=True), None


@lru_cache(maxsize=8)
def _probe(executable: str, mtime_ns: int) -> dict[str, Any]:
    del mtime_ns  # part of cache identity; changed binaries must be rechecked
    with tempfile.TemporaryDirectory(prefix="flops-codex-schema-") as folder:
        proc, script = launch_pipes([executable, "app-server", "generate-json-schema", "--out", folder],
                                    folder, dict(os.environ))
        try:
            _, _ = proc.communicate(timeout=15)
            if proc.returncode != 0:
                raise ProtocolError("codex_protocol_unsupported", "Installed Codex cannot generate the app-server schema")
            def schema(name):
                files = list(Path(folder).glob("**/" + name + ".json"))
                return json.loads(files[0].read_text()) if files else {}
            steer = schema("TurnSteerParams")
            if not {"threadId", "expectedTurnId", "input"}.issubset(steer.get("required", [])):
                raise ProtocolError("codex_protocol_unsupported", "Installed Codex lacks guarded turn/steer")
            if ("clientUserMessageId" not in steer.get("properties", {}) or
                    "clientUserMessageId" not in schema("TurnStartParams").get("properties", {})):
                raise ProtocolError("codex_protocol_unsupported", "Installed Codex lacks clientUserMessageId delivery correlation")
            return {"transport": "app-server", "steering": True, "client_message_ids": True,
                    "thread_name": {"name", "threadId"}.issubset(schema("ThreadSetNameParams").get("required", [])),
                    "account_rate_limits_read": "rateLimits" in schema("GetAccountRateLimitsResponse").get("properties", {})}
        except subprocess.TimeoutExpired as exc:
            # This is our schema-only child, with no thread or task loaded.
            proc.terminate()
            proc.wait(timeout=5)
            raise ProtocolError("codex_protocol_probe_timeout", "Codex schema query timed out; no task was started") from exc
        finally:
            if script:
                Path(script).unlink(missing_ok=True)


def probe_protocol(executable: str) -> dict[str, Any]:
    return _probe(executable, Path(executable).stat().st_mtime_ns)


class AppServer:
    # Resume includes history; bound a full JSON line without the old 4 MiB ceiling.
    MAX_FRAME_BYTES = 64 * 1024 * 1024

    def __init__(self, executable: str, cwd: str, on_event: Callable[[str, dict[str, Any]], None],
                 *, env: dict[str, str] | None = None, timeout: float = 20, launch_policy=None):
        self.on_event, self.timeout = on_event, timeout
        self.launch_policy = launch_policy
        kwargs = {"launch_policy": launch_policy} if launch_policy is not None else {}
        options = launch_policy.codex_options if launch_policy is not None else ()
        from .running_agent_sessions import close_unused_writer, current_launch, startup_checkpoint

        launch = current_launch()
        startup_checkpoint(launch)
        self.proc, self.script = launch_pipes([executable, *options, "app-server"], cwd,
                                              env or dict(os.environ), **kwargs)
        self.lock = threading.RLock()
        self.pending: dict[int, Future] = {}
        self.counter = 0
        self.closed = False
        self.stderr_tail = ""
        self.reader = threading.Thread(target=self._read, daemon=True, name="codex-rpc-reader")
        self.reader.start()
        threading.Thread(target=self._stderr, daemon=True, name="codex-rpc-stderr").start()
        try:
            self.call("initialize", {"clientInfo": {"name": "flops", "title": "Flops", "version": "1"}})
            self._write({"method": "initialized"})
            startup_checkpoint(launch)
        except Exception:
            startup_checkpoint(launch, cleanup=lambda: close_unused_writer(self))
            self.close_idle()
            raise

    @property
    def pid(self) -> int:
        return self.proc.pid

    def _write(self, obj: dict[str, Any]) -> None:
        self.proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
        self.proc.stdin.flush()

    def call(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        *,
        timeout: float | None = None,
    ) -> tuple[dict[str, Any], int]:
        with self.lock:
            if self.closed:
                raise ProtocolError("codex_controller_offline", "Codex app-server connection is closed")
            self.counter += 1
            rid = self.counter
            future: Future = Future()
            self.pending[rid] = future
            try:
                self._write({"id": rid, "method": method, "params": params})
            except OSError as exc:
                self.pending.pop(rid, None)
                raise ProtocolError("codex_delivery_unknown", "Connection failed while sending to Codex",
                                    sent=True, rpc_id=rid) from exc
        wait_timeout = self.timeout if timeout is None else timeout
        try:
            reply = future.result(timeout=wait_timeout)
        except FutureTimeout as exc:
            # Never resend: even clientUserMessageId is not an idempotency key.
            raise ProtocolError("codex_delivery_unknown", "Codex response timed out; delivery is unknown",
                                sent=True, rpc_id=rid, is_timeout=True) from exc
        finally:
            with self.lock:
                self.pending.pop(rid, None)
        if "error" in reply:
            raise Rejected(reply["error"], rid)
        return reply.get("result") or {}, rid

    def _read(self):
        code = "codex_connection_closed"
        reason = "Codex connection closed before acknowledgement"
        try:
            while True:
                raw = self.proc.stdout.readline(self.MAX_FRAME_BYTES + 1)
                if not raw:
                    break
                if len(raw) > self.MAX_FRAME_BYTES:
                    raise ProtocolError("codex_frame_too_large",
                        f"Codex protocol frame exceeds {self.MAX_FRAME_BYTES} bytes")
                try:
                    obj = json.loads(raw)
                except ValueError as exc:
                    if raw.lstrip().startswith(b"{"):
                        raise ProtocolError("codex_invalid_frame", "Codex returned malformed JSON") from exc
                    continue  # shell profile output on Windows is not protocol
                if not isinstance(obj, dict):
                    continue
                if "id" in obj and "method" not in obj:
                    with self.lock:
                        future = self.pending.get(obj["id"])
                        if future is not None and not future.done():
                            future.set_result(obj)
                elif "method" in obj and "id" in obj:
                    # The headless integration has no approval/input UI. Never
                    # approve an unexpected server request on a caller's behalf.
                    with self.lock:
                        self._write({"id": obj["id"], "error": {"code": -32601,
                            "message": "Interactive requests are unavailable in this headless client"}})
                elif "method" in obj:
                    self.on_event(obj["method"], obj.get("params") or {})
        except ProtocolError as exc:
            code, reason = exc.code, str(exc)
        except Exception as exc:
            # Do not expose frame contents or callback arguments in diagnostics.
            code, reason = "codex_reader_error", f"Codex protocol reader failed ({type(exc).__name__})"
        finally:
            with self.lock:
                self.closed = True
                for rid, future in self.pending.items():
                    if not future.done():
                        future.set_exception(ProtocolError(code, reason, sent=True, rpc_id=rid))
            self.on_event("connection/closed", {})

    def _stderr(self):
        if self.proc.stderr is None:  # Windows launcher intentionally discards profile stderr
            return
        for raw in iter(lambda: self.proc.stderr.read(4096), b""):
            self.stderr_tail = (self.stderr_tail + raw.decode("utf-8", "replace"))[-8192:]

    def close_idle(self):
        """Caller must ensure no running turn. EOF, no signals, no process restart."""
        with self.lock:
            if not self.proc.stdin.closed:
                self.proc.stdin.close()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            return  # caller retains this owner; never launch a replacement writer
        self.reader.join(timeout=1)
        if self.script:
            Path(self.script).unlink(missing_ok=True)
