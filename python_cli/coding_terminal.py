"""Attach a real console to the Core-owned coding agent terminal."""
from __future__ import annotations

import base64
import codecs
import os
import signal
import sys
import time
import uuid
from contextlib import contextmanager, suppress

from .ports_cli import ControlError

CHUNK = 4096
POLL_SECONDS = 0.05


@contextmanager
def _posix_input(fd):
    import select
    import termios
    import tty

    original = termios.tcgetattr(fd)

    def read():
        if not select.select([fd], [], [], POLL_SECONDS)[0]:
            return b""
        data = os.read(fd, CHUNK)
        if not data:
            raise ControlError("terminal_disconnected", "The terminal input closed.")
        return data

    try:
        tty.setraw(fd, termios.TCSANOW)
        yield read
    finally:
        termios.tcsetattr(fd, termios.TCSANOW, original)


@contextmanager
def _windows_input(input_fd, output_fd):
    import ctypes
    import msvcrt
    import queue
    import threading
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetConsoleMode.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel.SetConsoleMode.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.ReadConsoleW.argtypes = [wintypes.HANDLE, wintypes.LPVOID, wintypes.DWORD,
                                    ctypes.POINTER(wintypes.DWORD), wintypes.LPVOID]
    kernel.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel.OpenThread.restype = wintypes.HANDLE
    kernel.CancelSynchronousIo.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    input_handle = msvcrt.get_osfhandle(input_fd)
    output_handle = msvcrt.get_osfhandle(output_fd)
    input_mode, output_mode = wintypes.DWORD(), wintypes.DWORD()
    if not (kernel.GetConsoleMode(input_handle, ctypes.byref(input_mode))
            and kernel.GetConsoleMode(output_handle, ctypes.byref(output_mode))):
        raise ControlError("tty_required", "Use a Windows console with virtual terminal support.")

    stop = threading.Event()
    ready = threading.Event()
    events = queue.Queue(maxsize=4)

    def pump():
        ready.wait()
        # ReadConsoleW exposes UTF-16 and forwards the console's native VT key sequences.
        decoder = codecs.getincrementaldecoder("utf-16-le")(errors="replace")
        buffer = ctypes.create_string_buffer(2048)
        count = wintypes.DWORD()
        while not stop.is_set():
            if kernel.ReadConsoleW(input_handle, buffer, 1024, ctypes.byref(count), None) and count.value:
                data = decoder.decode(buffer.raw[:count.value * 2]).encode("utf-8")
            else:
                data = None
            while not stop.is_set():
                try:
                    events.put(data, timeout=POLL_SECONDS)
                    break
                except queue.Full:
                    continue
            if data is None:
                return

    def read():
        try:
            data = events.get(timeout=POLL_SECONDS)
        except queue.Empty:
            return b""
        if data is None:
            raise ControlError("terminal_disconnected", "The Windows console input closed.")
        return data

    thread = None
    thread_handle = None
    try:
        # Raw input with VT translation, and VT processing for output.
        if not (kernel.SetConsoleMode(input_handle, 0x0280)
                and kernel.SetConsoleMode(output_handle, output_mode.value | 0x0005)):
            raise ControlError("tty_required", "This Windows console cannot enable virtual terminal mode.")
        thread = threading.Thread(target=pump, name="flops-console-input")
        thread.start()
        thread_handle = kernel.OpenThread(0x0001, False, thread.native_id)
        if not thread_handle:
            raise ControlError("tty_required", "Cannot attach a cancellable Windows console reader.")
        ready.set()
        yield read
    finally:
        stop.set()
        ready.set()
        if thread is not None and thread.ident is not None:
            try:
                # Cancel any read, including one that began concurrently with cleanup.
                while thread.is_alive():
                    if thread_handle:
                        kernel.CancelSynchronousIo(thread_handle)
                    thread.join(timeout=POLL_SECONDS)
            finally:
                if thread_handle:
                    kernel.CloseHandle(thread_handle)
        kernel.SetConsoleMode(output_handle, output_mode.value)
        kernel.SetConsoleMode(input_handle, input_mode.value)


class _TerminalSignal(Exception):
    pass


@contextmanager
def _restore_on_signal():
    def leave(signum, _frame):
        raise _TerminalSignal(signum)

    original = {}
    try:
        for name in ("SIGTERM", "SIGHUP", "SIGBREAK"):
            if hasattr(signal, name):
                signum = getattr(signal, name)
                original[signum] = signal.signal(signum, leave)
        yield
    finally:
        for signum, handler in original.items():
            signal.signal(signum, handler)


def _dimensions(fd):
    cols, rows = os.get_terminal_size(fd)
    return {"cols": max(2, min(500, cols)), "rows": max(2, min(300, rows))}


def _exchange(call, login_id, output_fd, read):
    pending = b""
    reported_denial = None
    windows = sys.platform == "win32"
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace") if windows else None
    while True:
        if not pending:
            pending = read()
        chunk = pending[:CHUNK]
        reply = call("login_exchange_cli", login_id=login_id, text=base64.b64encode(chunk).decode("ascii"),
                     **_dimensions(output_fd))
        output = base64.b64decode(reply["output"], validate=True)
        status = reply["exit_code"]
        if decoder is not None:
            output = decoder.decode(output, final=status is not None).encode("utf-8")
        if output:
            sys.stdout.buffer.write(output)
            sys.stdout.buffer.flush()
        denial = reply.get("member_denial")
        if denial != reported_denial and denial in ("revoked", "membership_required", "invalid_token", "session_expired"):
            print(f"\r\n[coding] Member bridge denied access ({denial}).", end="\r\n", file=sys.stderr, flush=True)
            reported_denial = denial
        if reply.get("exit_unknown"):
            raise ControlError("terminal_exit_unknown", "Core could not confirm the native CLI exit code.")
        if status is not None:
            return status if status >= 0 else min(255, 128 - status)
        written = reply["written"]
        if type(written) is not int or not 0 <= written <= len(chunk):
            raise ControlError("bad_response", "Core returned an invalid write count.")
        pending = pending[written:]
        if chunk and not written:
            # A busy Windows writer or a full PTY buffer must not spin.
            time.sleep(POLL_SECONDS)


def run_terminal(call, agent, cwd):
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise ControlError("tty_required", "Use an interactive terminal with TTY input and output.")
    input_fd, output_fd = sys.stdin.fileno(), sys.stdout.fileno()
    context = _windows_input(input_fd, output_fd) if sys.platform == "win32" else _posix_input(input_fd)
    login_id = str(uuid.uuid4())
    attempted = False
    try:
        with _restore_on_signal(), context as read:
            attempted = True
            result = call("login_start_cli", agent_id=agent, cwd=os.fspath(cwd), login_id=login_id,
                          **_dimensions(output_fd))
            if "error" in result:
                reason = result.get("bridge", {}).get("reason", "unavailable")
                raise ControlError(result["error"], f"Member bridge precheck failed ({reason}).")
            return _exchange(call, login_id, output_fd, read)
    except KeyboardInterrupt:
        return 130
    except _TerminalSignal as exc:
        return 128 + exc.args[0]
    finally:
        if attempted:
            with suppress(ControlError, OSError, ValueError):
                call("login_close_cli", login_id=login_id)
