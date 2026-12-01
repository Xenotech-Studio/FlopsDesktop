"""Interactive coding agent PTY used by desktop and CLI clients."""
from __future__ import annotations

import base64
import os
import queue
import signal
import sys
import tempfile
import threading
import time
from contextlib import suppress
from pathlib import Path
from .coding_agent_diagnostics import TerminalEvent

LEASE_SECONDS = 12
OUTPUT_LIMIT = 32768


class AgentTerminal:
    def __init__(self, argv, env, login_id, *, diagnostics=None, cwd=None, size=(80, 24)):
        self.id = login_id
        self._lock = threading.Lock()
        self._output = bytearray()
        self._exit = None
        self._diagnostics = diagnostics
        self._stop = False
        self._lease = time.monotonic() + LEASE_SECONDS
        self._windows = sys.platform == "win32"
        self._dir = (tempfile.TemporaryDirectory(prefix="flops-agent-terminal-", ignore_cleanup_errors=True)
                     if cwd is None or self._windows else None)
        self._lossless = cwd is not None
        private_dir = Path(self._dir.name) if self._dir is not None else None
        root = cwd if cwd is not None else private_dir
        self._exit_file = None
        env = {**env, "TERM": "xterm-256color", "COLORTERM": "truecolor"}
        try:
            if self._windows:
                from .conpty import ConPTY

                if self._lossless or argv[0].lower().endswith((".cmd", ".bat", ".ps1")):
                    from .shell_runner import _windows_powershell_script

                    command = "& " + " ".join("'" + arg.replace("'", "''") + "'" for arg in argv)
                    if self._lossless:
                        # Headless conhost does not report its child's exit code.
                        # The no-profile wrapper writes it outside the project.
                        self._exit_file = private_dir / "exit-code"
                        command = ("$ErrorActionPreference = 'Stop'\n$LASTEXITCODE = 0\n"
                                   + command + "\n[IO.File]::WriteAllText("
                                   + "(Join-Path $PSScriptRoot 'exit-code'), [string]$LASTEXITCODE)")
                    argv, _ = _windows_powershell_script(
                        command + "\nexit $LASTEXITCODE", load_profile=False, directory=private_dir,
                    )
                self._writes = queue.Queue(maxsize=2)
                self._writer_stop = threading.Event()
                self._size = size
                windows_env = {key.upper(): value for key, value in env.items()}
                self._proc = ConPTY.spawn(argv, cwd=str(root), env=windows_env, cols=size[0], rows=size[1], require_job=True)
                self._writer = threading.Thread(target=self._write_windows, name="agent-terminal-input", daemon=True)
                self._writer.start()
                pump = self._pump_windows
            else:
                self._spawn_posix(root, argv, env, size)
                pump = self._pump_posix
        except BaseException:
            if self._dir is not None:
                self._dir.cleanup()
            raise
        self._worker = threading.Thread(target=pump, name="agent-terminal", daemon=True)
        if diagnostics is not None:
            diagnostics.record(TerminalEvent.SPAWNED)
        self._worker.start()

    def _spawn_posix(self, root, argv, env, size):
        import fcntl
        import pty
        import struct
        import termios

        fields = struct.pack("HHHH", size[1], size[0], 0, 0)
        self._pid, self._pty = pty.fork()
        if self._pid == 0:
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, fields)
                os.chdir(root)
                os.execve(argv[0], argv, env)
            finally:
                os._exit(127)
        os.set_blocking(self._pty, False)
        self._resize(*size)

    def _resize(self, cols, rows):
        import fcntl
        import struct
        import termios

        with suppress(OSError):
            fcntl.ioctl(self._pty, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def _pump_posix(self):
        import select

        status = None
        try:
            while True:
                ready, _, _ = select.select([self._pty], [], [], 0.2)
                with self._lock:
                    if self._stop or time.monotonic() >= self._lease:
                        break
                    available = self._read_size()
                    if self._pty in ready and available:
                        try:
                            data = os.read(self._pty, available)
                        except BlockingIOError:
                            continue
                        except OSError:  # Darwin PTY reports EIO after slave closes.
                            data = b""
                        if not data:
                            break
                        self._append_output(data)
                if not available:
                    time.sleep(0.025)
        finally:
            with self._lock:
                os.close(self._pty)
                if self._stop or time.monotonic() >= self._lease:
                    # The PTY child leads its own process group.
                    with suppress(ProcessLookupError, PermissionError):
                        os.killpg(self._pid, signal.SIGTERM)
                pid, status = os.waitpid(self._pid, os.WNOHANG)
                if not pid:
                    # Closing the PTY hangs up its foreground group. Reap our child.
                    with suppress(ProcessLookupError):
                        os.kill(self._pid, signal.SIGTERM)
                    for _ in range(10):
                        pid, status = os.waitpid(self._pid, os.WNOHANG)
                        if pid:
                            break
                        time.sleep(0.02)
                    if not pid:
                        with suppress(ProcessLookupError):
                            os.kill(self._pid, signal.SIGKILL)
                        _, status = os.waitpid(self._pid, 0)
                self._finish(os.waitstatus_to_exitcode(status))

    def _read_size(self):
        return min(8192, OUTPUT_LIMIT - len(self._output)) if self._lossless else 8192

    def _append_output(self, data):
        self._output.extend(data)
        if len(self._output) > OUTPUT_LIMIT:
            del self._output[:-OUTPUT_LIMIT]

    def _finish(self, status):
        if self._dir is not None:
            self._dir.cleanup()
        self._exit = status
        if self._diagnostics is not None:
            if not self._stop and time.monotonic() >= self._lease:
                self._diagnostics.record(TerminalEvent.LEASE_EXPIRED)
            self._diagnostics.record(TerminalEvent.EXITED, exit_code=status)
        if self._stop or time.monotonic() >= self._lease:
            self._output.clear()

    def _write_windows(self):
        while not self._writer_stop.is_set():
            try:
                data, size = self._writes.get(timeout=0.1)
            except queue.Empty:
                continue
            try:
                if size:
                    self._proc.resize(*size)
                self._proc.write(data)
            except OSError:
                self._writer_stop.set()
                return

    def _pump_windows(self):
        natural = False
        failed = False
        try:
            while True:
                with self._lock:
                    if self._stop or self._writer_stop.is_set() or time.monotonic() >= self._lease:
                        break
                    available = self._read_size()
                if not available:
                    time.sleep(0.025)
                    continue
                try:
                    data = self._proc.read_available(available)
                except EOFError:
                    natural = True
                    break
                if not data:
                    time.sleep(0.025)
                    continue
                with self._lock:
                    self._append_output(data)
        except OSError:
            failed = True
        finally:
            if self._diagnostics is not None and (failed or self._writer_stop.is_set()):
                self._diagnostics.record(TerminalEvent.PTY_FAILED)
            # Job termination releases any writer blocked in WriteFile. No
            # process lookup or signalling outside this specific ConPTY job.
            self._writer_stop.set()
            self._proc.close(force=not natural)
            self._writer.join(timeout=2)
            with self._lock:
                while not self._writes.empty():
                    with suppress(queue.Empty):
                        self._writes.get_nowait()
                status = self._proc.exitstatus
                if self._exit_file is not None:
                    try:
                        status = int(self._exit_file.read_text(encoding="ascii"))
                        if status == -1073741510 or status == 0xC000013A:
                            status = 130  # STATUS_CONTROL_C_EXIT
                    except (OSError, ValueError):
                        status = None
                self._finish((status if status is not None else -1) if natural else -1)

    def running(self):
        with self._lock:
            return self._exit is None and not self._stop

    def exchange(self, data=b"", cols=None, rows=None):
        with self._lock:
            self._lease = time.monotonic() + LEASE_SECONDS
            written = 0
            if self._exit is None and not self._stop:
                size = (cols, rows) if cols is not None and rows is not None else None
                if self._windows:
                    resize = size if size != self._size else None
                    if (resize or data) and not self._writer_stop.is_set():
                        with suppress(queue.Full):
                            self._writes.put_nowait((data, resize))
                            self._size = resize or self._size
                            written = len(data)
                else:
                    if size:
                        self._resize(*size)
                    if data:
                        with suppress(BlockingIOError, OSError):
                            written = os.write(self._pty, data)
            reply = {"output": base64.b64encode(self._output).decode("ascii"),
                     "exit_code": self._exit, "written": written}
            if self._exit_file is not None and self._exit == -1:
                reply["exit_unknown"] = True
            self._output.clear()
            return reply

    def close(self):
        with self._lock:
            if self._diagnostics is not None and not self._stop and self._exit is None:
                self._diagnostics.record(TerminalEvent.CLOSE_REQUESTED)
            self._stop = True
        self._worker.join()
        with self._lock:
            self._output.clear()


class AgyLogin(AgentTerminal):
    def __init__(self, executable, env, prefix, login_id, **options):
        super().__init__([*prefix, executable, "--log-file", os.devnull],
                         {**env, "AGY_CLI_DISABLE_AUTO_UPDATE": "1"}, login_id, **options)
