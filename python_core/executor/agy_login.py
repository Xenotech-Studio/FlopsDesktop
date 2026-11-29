"""Short-lived, device-local AGY PTY. No shared terminal registry or transcript."""
from __future__ import annotations

import base64
import ntpath
import os
import queue
import re
import signal
import tempfile
import threading
import sys
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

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


# AGY repeats an OSC 8 link for each rendered line of the authorization URL.
# Conhost can also emit the URL as plain text when the line fits.
_AUTH_PREFIX = rb"https://accounts\.google\.com/o/oauth2/(?:v2/)?auth\?"
_URL_PART = rb"[A-Za-z0-9%._~:/?&=+,!()*-]"
_OSC_AUTH = re.compile(rb"\x1b\]8;[^;\x00-\x1f]{0,256};(" + _AUTH_PREFIX + _URL_PART
                       + rb"{1,4000})(?:\x07|\x1b\\)")
_VT = re.compile(
    rb"(?P<cursor>\x1b\[[0-?]*[ -/]*[ABCDEFGHadef`])"
    rb"|\x1b\[[0-?]*[ -/]*(?:[@-~]|$)"
    rb"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)"
)
_TEXT_AUTH = re.compile(rb"(?:^|[\r\n])[ ]*(" + _AUTH_PREFIX + _URL_PART
                        + rb"{1,4000}(?:\r?\n +" + _URL_PART + rb"{1,500}){0,50})\r?\n(?=\r?\n|[^ ])")

def _valid_oauth_target(url):
    # The terminal may end a URL with cursor movement. Require the complete
    # protocol fields and an existing AGY callback route before publishing it.
    try:
        query = parse_qs(urlsplit(url).query, keep_blank_values=True)
        if query.get("response_type") != ["code"] or any(
            len(query.get(key, [])) != 1 or not query[key][0]
            for key in ("client_id", "scope", "state", "code_challenge", "redirect_uri")
        ):
            return False
        if any(not re.fullmatch(r"[A-Za-z0-9._~-]+", query[key][0]) for key in ("state", "code_challenge")):
            return False
        callback = urlsplit(query["redirect_uri"][0])
        if callback.username is not None or callback.password is not None or callback.query or callback.fragment:
            return False
        if callback.scheme == "https":
            return callback.netloc == "antigravity.google" and callback.path == "/oauth-callback"
        return (callback.scheme == "http" and callback.hostname in ("localhost", "127.0.0.1", "::1")
                and bool(callback.port) and callback.path == "/auth/callback")
    except ValueError:
        return False


def _windows_child_env(env, *, is_file=os.path.isfile):
    """Make the vendor's PATH lookup for rundll32 fail in this child only."""
    env = {key.upper(): value for key, value in env.items()}
    # AGY 1.5.20 uses Go exec.Command("rundll32", ...) on Windows. The
    # executable is already resolved, and ConPTY launches conhost by full path.
    entries = env.get("PATH", "").split(";")
    extensions = {"." + ext.lstrip(".") for ext in
                  (env.get("PATHEXT") or ".COM;.EXE;.BAT;.CMD").lower().split(";") if ext}
    extensions.add(".exe")
    env["PATH"] = ";".join(entry for entry in entries if entry and not any(
        is_file(ntpath.join(entry.strip('"'), "rundll32" + ext)) for ext in extensions
    ))
    env["NODEFAULTCURRENTDIRECTORYINEXEPATH"] = "1"
    env["FORCE_HYPERLINK"] = "1"
    return env


class TerminalAuthorization:
    """Read the CLI's advertised OAuth URL without executing a terminal hyperlink."""

    def __init__(self):
        self._tail = b""
        self._seen = None

    def feed(self, data):
        block = self._tail + data
        self._tail = block[-8192:]
        # Prefer a complete OSC 8 target. ConPTY may position the cursor
        # immediately after visible text rather than emitting CRLF. Treat that
        # as a hard boundary, so adjacent rows cannot become part of the URL.
        text = _VT.sub(lambda match: b"\n\n" if match["cursor"] else b"", block)
        for candidates in (_OSC_AUTH.finditer(block), _TEXT_AUTH.finditer(text)):
            for match in reversed(list(candidates)):
                raw = b"".join(match[1].split())
                if len(raw) > 4095:
                    continue
                url = raw.decode("ascii")
                if not _valid_oauth_target(url):
                    continue
                if self._seen == url:
                    break
                self._seen = url
                return url
        return None


class AgyLogin:
    def __init__(self, executable, env, prefix, login_id):
        self.id = login_id
        self._lock = threading.Lock()
        self._output = bytearray()
        self._browser_buf = bytearray()
        self._url = None
        self._exit = None
        self._stop = False
        self._deadline = time.monotonic() + LOGIN_SECONDS
        self._lease = time.monotonic() + LEASE_SECONDS
        self._dir = tempfile.TemporaryDirectory(prefix="flops-agy-login-", ignore_cleanup_errors=True)
        root = Path(self._dir.name)
        self._browser = None
        self._windows = sys.platform == "win32"
        self.proxy = next((value for key, value in env.items() if key.upper() == "HTTPS_PROXY"), "")
        env = {**env, "TERM": "xterm-256color", "COLORTERM": "truecolor",
               "AGY_CLI_DISABLE_AUTO_UPDATE": "1"}
        argv = [*prefix, executable, "--log-file", os.devnull]
        try:
            if self._windows:
                from .conpty import ConPTY

                self._auth_links = TerminalAuthorization()
                self._writes = queue.Queue(maxsize=2)
                self._writer_stop = threading.Event()
                self._size = (80, 24)
                self._proc = ConPTY.spawn(argv, cwd=str(root), env=_windows_child_env(env), cols=80, rows=24, require_job=True)
                self._writer = threading.Thread(target=self._write_windows, name="agy-login-input", daemon=True)
                self._writer.start()
                pump = self._pump_windows
            else:
                self._spawn_posix(root, argv, env)
                pump = self._pump_posix
        except BaseException:
            if self._browser is not None:
                os.close(self._browser)
            self._dir.cleanup()
            raise
        self._worker = threading.Thread(target=pump, name="agy-login", daemon=True)
        self._worker.start()

    def _spawn_posix(self, root, argv, env):
        import pty

        opener = root / "open"
        opener.write_text(_OPEN, encoding="utf-8")
        opener.chmod(0o700)
        os.mkfifo(root / "browser", 0o600)
        self._browser = os.open(root / "browser", os.O_RDWR | os.O_NONBLOCK)
        env = {**env, "PATH": f"{root}:{env.get('PATH', os.defpath)}", "BROWSER": str(opener)}
        self._pid, self._pty = pty.fork()
        if self._pid == 0:
            try:
                os.chdir(root)
                os.execve(argv[0], argv, env)
            finally:
                os._exit(127)
        os.set_blocking(self._pty, False)
        self._resize(80, 24)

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

    def _pump_posix(self):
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
                        self._append_output(data)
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
                self._finish(os.waitstatus_to_exitcode(status))

    def _append_output(self, data):
        self._output.extend(data)
        if len(self._output) > OUTPUT_LIMIT:
            del self._output[:-OUTPUT_LIMIT]

    def _finish(self, status):
        self._dir.cleanup()
        self._exit = status
        if self._stop or time.monotonic() >= min(self._lease, self._deadline):
            self._output.clear()
            self._browser_buf.clear()
            self._url = None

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
        try:
            while True:
                with self._lock:
                    if self._stop or self._writer_stop.is_set() or time.monotonic() >= min(self._lease, self._deadline):
                        break
                try:
                    data = self._proc.read_available(8192)
                except EOFError:
                    natural = True
                    break
                if not data:
                    time.sleep(0.025)
                    continue
                with self._lock:
                    self._append_output(data)
                    self._url = self._auth_links.feed(data) or self._url
        except OSError:
            pass
        finally:
            # Job termination releases any writer blocked in WriteFile. No
            # process lookup or signalling outside this specific ConPTY job.
            self._writer_stop.set()
            self._proc.close(force=not natural)
            self._writer.join(timeout=2)
            with self._lock:
                self._auth_links = None
                while not self._writes.empty():
                    with suppress(queue.Empty):
                        self._writes.get_nowait()
                status = self._proc.exitstatus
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
