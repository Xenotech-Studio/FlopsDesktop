"""Short-lived, device-local AGY PTY. No shared terminal registry or transcript."""
from __future__ import annotations

import base64
import os
import signal
import tempfile
import threading
import time
from contextlib import suppress
from pathlib import Path

LEASE_SECONDS = 12
LOGIN_SECONDS = 600
OUTPUT_LIMIT = 32768

# macOS AGY calls open through PATH. BROWSER covers builds that honor it.
# The FIFO carries the URL in memory without invoking the OS browser.
_OPEN = """#!/bin/sh
for arg do
    case "$arg" in
        https://*) if [ "${#arg}" -le 4095 ]; then
            printf '%s\\n' "$arg" > "${0%/*}/browser"
            exit $?
        fi ;;
    esac
done
exit 1
"""


class AgyLogin:
    def __init__(self, executable, env, prefix, login_id):
        import pty

        self.id = login_id
        self._lock = threading.Lock()
        self._output = bytearray()
        self._browser_buf = bytearray()
        self._url = None
        self._exit = None
        self._stop = False
        self._deadline = time.monotonic() + LOGIN_SECONDS
        self._lease = time.monotonic() + LEASE_SECONDS
        self._dir = tempfile.TemporaryDirectory(prefix="flops-agy-login-")
        root = Path(self._dir.name)
        self._browser = None
        try:
            opener = root / "open"
            opener.write_text(_OPEN, encoding="utf-8")
            opener.chmod(0o700)
            os.mkfifo(root / "browser", 0o600)
            self._browser = os.open(root / "browser", os.O_RDWR | os.O_NONBLOCK)
            self.proxy = env.get("HTTPS_PROXY", "")
            env = {**env, "PATH": f"{root}:{env.get('PATH', os.defpath)}",
                   "BROWSER": str(opener), "TERM": "xterm-256color", "COLORTERM": "truecolor"}
            argv = [*prefix, executable, "--log-file", os.devnull]
            self._pid, self._pty = pty.fork()
            if self._pid == 0:
                try:
                    os.chdir(root)
                    os.execve(argv[0], argv, env)
                finally:
                    os._exit(127)
        except BaseException:
            if self._browser is not None:
                os.close(self._browser)
            self._dir.cleanup()
            raise
        os.set_blocking(self._pty, False)
        self._resize(80, 24)
        self._worker = threading.Thread(target=self._pump, name="agy-login", daemon=True)
        self._worker.start()

    def _resize(self, cols, rows):
        import fcntl
        import struct
        import termios

        with suppress(OSError):
            fcntl.ioctl(self._pty, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def _collect_browser(self):
        with suppress(BlockingIOError):
            self._browser_buf.extend(os.read(self._browser, 4096))
            while b"\n" in self._browser_buf:
                line, _, rest = self._browser_buf.partition(b"\n")
                self._browser_buf = bytearray(rest)
                if len(line) <= 4095:
                    self._url = line.decode("ascii", errors="ignore")
            if len(self._browser_buf) > 4095:
                self._browser_buf.clear()

    def _pump(self):
        import select

        status = None
        try:
            while True:
                ready, _, _ = select.select([self._pty, self._browser], [], [], 0.2)
                with self._lock:
                    if self._stop or time.monotonic() >= min(self._lease, self._deadline):
                        break
                    if self._browser in ready:
                        self._collect_browser()
                    if self._pty in ready:
                        try:
                            data = os.read(self._pty, 8192)
                        except BlockingIOError:
                            continue
                        except OSError:  # Darwin PTY reports EIO after slave closes.
                            data = b""
                        if not data:
                            break
                        self._output.extend(data)
                        if len(self._output) > OUTPUT_LIMIT:
                            del self._output[:-OUTPUT_LIMIT]
        finally:
            with self._lock:
                os.close(self._pty)
                os.close(self._browser)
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
                self._dir.cleanup()
                self._exit = os.waitstatus_to_exitcode(status)
                if self._stop or time.monotonic() >= min(self._lease, self._deadline):
                    self._output.clear()
                    self._browser_buf.clear()
                    self._url = None

    def running(self):
        with self._lock:
            return self._exit is None and not self._stop

    def exchange(self, data=b"", cols=None, rows=None):
        with self._lock:
            self._lease = time.monotonic() + LEASE_SECONDS
            written = 0
            if self._exit is None and not self._stop:
                if cols is not None and rows is not None:
                    self._resize(cols, rows)
                if data:
                    with suppress(BlockingIOError, OSError):
                        written = os.write(self._pty, data)
            reply = {"output": base64.b64encode(self._output).decode("ascii"),
                     "exit_code": self._exit, "written": written, "authorization_url": self._url}
            self._output.clear()
            self._url = None
            return reply

    def close(self):
        with self._lock:
            self._stop = True
        self._worker.join()
        with self._lock:
            self._output.clear()
            self._browser_buf.clear()
            self._url = None
