"""Small, conservative ACP transport for Antigravity.

The transport deliberately separates a successful stdin write from a model
receipt.  ACP 1.5.10 has no per-prompt steer acknowledgement, so callers get a
future for the JSON-RPC reply but must never infer that a prompt was applied.
"""
from __future__ import annotations

from concurrent.futures import Future
import json
import subprocess
import threading
from typing import Any, Callable, Optional

from .codex_app_server import ProtocolError, Rejected


def acp_argv(executable: str) -> list[str]:
    """AGY ACP launch policy without a transient queue-settings override.

    The session manager persistently prepares ``queuedMessages`` only before a
    new AGY session. A continued session must not get an argv-level override,
    even when it requires a fresh local ACP process.
    """
    return [executable, "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio"]


class Acp:
    def __init__(self, executable: str, cwd: str, on_event: Callable[[str, dict[str, Any]], None], *, env: dict[str, str], launch_policy=None):
        self.on_event, self.lock, self.pending = on_event, threading.RLock(), {}
        self.counter, self.closed = 0, False
        self.launch_policy = launch_policy
        argv = acp_argv(executable)
        if launch_policy:
            env = launch_policy.environment(env)
            if launch_policy.sandbox_port is not None:
                from .coding_agent_proxy import member_sandbox
                argv = member_sandbox(launch_policy.sandbox_port) + argv
        from .running_agent_sessions import close_unused_writer, current_launch, startup_checkpoint

        launch = current_launch()
        startup_checkpoint(launch)
        self.proc = subprocess.Popen(argv, cwd=cwd, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     start_new_session=True, close_fds=True)
        self.reader = threading.Thread(target=self._read, daemon=True, name="agy-acp-reader")
        # ACP emits diagnostics on stderr.  Leaving that pipe unread can fill
        # its OS buffer during a long streamed turn and make stdout appear to
        # stall.  Drain it without retaining or publishing its potentially
        # sensitive text.
        self.stderr_reader = threading.Thread(target=self._drain_stderr, daemon=True, name="agy-acp-stderr-drain")
        self.reader.start()
        self.stderr_reader.start()
        try:
            self.call("initialize", {"protocolVersion": 1, "clientInfo": {"name": "Flops", "version": "1"},
                                     "clientCapabilities": {}}, timeout=20)
            startup_checkpoint(launch)
        except Exception:
            startup_checkpoint(launch, cleanup=lambda: close_unused_writer(self))
            raise

    @property
    def pid(self) -> int: return int(self.proc.pid)

    def _write(self, obj: dict[str, Any]) -> None:
        if self.proc.stdin is None: raise OSError("ACP stdin is unavailable")
        self.proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
        self.proc.stdin.flush()

    def send(self, method: str, params: dict[str, Any]) -> tuple[int, Future]:
        with self.lock:
            if self.closed: raise ProtocolError("agy_controller_offline", "Antigravity ACP connection is closed")
            self.counter += 1; rid = self.counter; future: Future = Future(); self.pending[rid] = future
            try: self._write({"jsonrpc": "2.0", "id": rid, "method": method, "params": params})
            except OSError as exc:
                self.pending.pop(rid, None)
                raise ProtocolError("agy_delivery_unknown", "ACP connection failed while sending", sent=True, rpc_id=rid) from exc
            return rid, future

    def call(self, method: str, params: dict[str, Any], *, timeout: float = 20) -> tuple[dict[str, Any], int]:
        rid, future = self.send(method, params)
        try: reply = future.result(timeout=timeout)
        except Exception as exc:
            raise ProtocolError("agy_delivery_unknown", "ACP response timed out; delivery is unknown", sent=True, rpc_id=rid) from exc
        finally:
            with self.lock: self.pending.pop(rid, None)
        if "error" in reply: raise Rejected(reply["error"], rid)
        return reply.get("result") or {}, rid

    def _read(self) -> None:
        code, message = "agy_connection_closed", "Antigravity ACP connection closed before a receipt"
        try:
            assert self.proc.stdout is not None
            for raw in iter(self.proc.stdout.readline, b""):
                try: obj = json.loads(raw)
                except (ValueError, UnicodeDecodeError): continue
                if not isinstance(obj, dict): continue
                if "id" in obj and "method" not in obj:
                    with self.lock:
                        future = self.pending.get(obj["id"])
                        if future and not future.done(): future.set_result(obj)
                elif "method" in obj and "id" in obj:
                    # A full-access AGY process should not request a tool
                    # approval. An unexpected server request is not authority:
                    # fail closed rather than inventing a protocol bypass.
                    with self.lock: self._write({"jsonrpc":"2.0", "id":obj["id"], "result":{"outcome": {"outcome": "cancelled"}}})
                elif "method" in obj:
                    self.on_event(str(obj["method"]), dict(obj.get("params") or {}))
        except Exception as exc:
            code, message = "agy_reader_error", f"Antigravity ACP reader failed ({type(exc).__name__})"
        finally:
            with self.lock:
                self.closed = True
                pending = list(self.pending.items())
            self.on_event("connection/closed", {})
            for rid, future in pending:
                if not future.done(): future.set_exception(ProtocolError(code, message, sent=True, rpc_id=rid))

    def _drain_stderr(self) -> None:
        try:
            assert self.proc.stderr is not None
            while self.proc.stderr.read(8192):
                pass
        except Exception:
            # stderr is diagnostic-only; its closure must not alter protocol
            # delivery or leak a diagnostic payload into task events.
            pass

    def close_idle(self) -> None:
        # Closing stdin is only permitted by the owner when no submissions are pending.
        with self.lock:
            if self.proc.stdin and not self.proc.stdin.closed: self.proc.stdin.close()
