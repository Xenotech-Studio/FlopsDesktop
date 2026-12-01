"""Real Windows pseudoconsole behavior using only private synthetic processes."""
from __future__ import annotations

import os
import sys
import time

import pytest

pytestmark = pytest.mark.skipif(sys.platform != "win32", reason="Windows pseudoconsole")


@pytest.mark.parametrize("mode", ["raw", "processed"])
def test_standard_console_preserves_target_ctrl_c_semantics(tmp_path, mode):
    from python_core.executor.standard_conpty import StandardConPTY

    child = tmp_path / "interactive.py"
    child.write_text(
        "import ctypes,msvcrt,sys,time\n"
        "from ctypes import wintypes\n"
        "k=ctypes.WinDLL('kernel32');k.GetStdHandle.restype=wintypes.HANDLE\n"
        "k.SetConsoleCtrlHandler(None,False)\n"
        "h=k.GetStdHandle(-10);m=wintypes.DWORD();assert k.GetConsoleMode(h,ctypes.byref(m))\n"
        "k.SetConsoleMode(h,(m.value & ~1) if sys.argv[1]=='raw' else (m.value | 1))\n"
        "print('READY',flush=True)\n"
        "try:\n"
        " if sys.argv[1]=='raw':\n"
        "  assert msvcrt.getwch()=='\\x03'\n"
        " else:\n"
        "  while True:time.sleep(.05)\n"
        "except KeyboardInterrupt:pass\n"
        "print('TURN_CANCELLED',flush=True)\n"
        "if sys.argv[1]!='raw':k.SetConsoleMode(h,m.value & ~1)\n"
        "print('NEXT_READY',flush=True)\n"
        "print('NEXT:'+msvcrt.getwch(),flush=True)\n"
        "print('FINAL_FRAME',flush=True)\n"
        "sys.exit(37)\n", encoding="utf-8",
    )
    terminal = StandardConPTY.spawn([sys.executable, str(child), mode], str(tmp_path), dict(os.environ),
                                    80, 24, require_job=True)
    output = bytearray()

    def until(marker):
        end = time.monotonic() + 8
        while marker not in output and time.monotonic() < end:
            try:
                output.extend(terminal.read_available(8192))
            except EOFError:
                break
            time.sleep(0.02)
        assert marker in output, output

    try:
        until(b"READY")
        # The Windows outer terminal emits a key-down and key-up VT pair.
        terminal.write(bytes.fromhex("1b5b36373b303b333b313b383b315f1b5b36373b303b333b303b383b315f"))
        until(b"TURN_CANCELLED")
        until(b"NEXT_READY")
        terminal.write(b"x")
        until(b"NEXT:x")
        end = time.monotonic() + 8
        while time.monotonic() < end:
            try:
                output.extend(terminal.read_available(8192))
            except EOFError:
                break
            time.sleep(0.02)
        assert b"FINAL_FRAME" in output
        assert terminal.exitstatus == 37
    finally:
        terminal.close(force=True)
    assert terminal._pseudo_close_thread is None or not terminal._pseudo_close_thread.is_alive()


def test_closing_one_private_job_does_not_stop_another(tmp_path):
    from python_core.executor.standard_conpty import StandardConPTY

    child = tmp_path / "independent.py"
    child.write_text("import msvcrt\nprint('READY',flush=True)\n"
                     "print('KEY:'+msvcrt.getwch(),flush=True)\n", encoding="utf-8")
    first = StandardConPTY.spawn([sys.executable, str(child)], str(tmp_path), dict(os.environ),
                                80, 24, require_job=True)
    second = None
    try:
        second = StandardConPTY.spawn([sys.executable, str(child)], str(tmp_path), dict(os.environ),
                                     80, 24, require_job=True)
        outputs = [bytearray(), bytearray()]
        for terminal, output in zip((first, second), outputs):
            end = time.monotonic() + 8
            while b"READY" not in output and time.monotonic() < end:
                output.extend(terminal.read_available(8192))
                time.sleep(0.02)
            assert b"READY" in output
        first.close(force=True)
        second.write(b"z")
        end = time.monotonic() + 8
        while b"KEY:z" not in outputs[1] and time.monotonic() < end:
            outputs[1].extend(second.read_available(8192))
            time.sleep(0.02)
        assert b"KEY:z" in outputs[1]
    finally:
        first.close(force=True)
        if second is not None:
            second.close(force=True)


def test_failed_console_attestation_does_not_retry_target(tmp_path, monkeypatch):
    import ctypes
    import psutil
    from python_core.executor import standard_conpty

    original = standard_conpty._k32.CreateProcessW
    launched = []

    def create(*args):
        result = original(*args)
        if result:
            info = ctypes.cast(args[-1], ctypes.POINTER(standard_conpty.legacy._PROCESS_INFORMATION)).contents
            launched.append(psutil.Process(info.dwProcessId))
        return result

    def reject(_helper, _pid, _job):
        raise OSError("synthetic attestation failure")

    monkeypatch.setattr(standard_conpty._k32, "CreateProcessW", create)
    monkeypatch.setattr(standard_conpty, "_attest_started_process", reject)
    with pytest.raises(OSError, match="synthetic attestation failure"):
        standard_conpty.StandardConPTY.spawn([sys.executable, "-c", "import time; time.sleep(30)"],
                                             str(tmp_path), dict(os.environ), 80, 24, require_job=True)
    assert len(launched) == 1
    launched[0].wait(timeout=5)


def test_attestor_rejects_process_outside_private_job_before_attach(monkeypatch):
    import uuid
    from python_core.executor import standard_conpty

    name = "Local\\FlopsCoding-" + uuid.uuid4().hex
    job = standard_conpty._k32.CreateJobObjectW(None, name)
    assert job
    try:
        monkeypatch.setattr(standard_conpty._k32, "AttachConsole",
                            lambda _pid: pytest.fail("attached to an unowned process"))
        assert standard_conpty.attest_console(os.getpid(), name) == 1
    finally:
        standard_conpty._k32.CloseHandle(job)


def test_ctrl_c_in_one_console_does_not_interrupt_another(tmp_path):
    from python_core.executor.standard_conpty import StandardConPTY

    child = tmp_path / "isolation.py"
    child.write_text(
        "import ctypes,msvcrt,sys,time\n"
        "from ctypes import wintypes\n"
        "k=ctypes.WinDLL('kernel32');k.GetStdHandle.restype=wintypes.HANDLE\n"
        "k.SetConsoleCtrlHandler(None,False)\n"
        "h=k.GetStdHandle(-10);m=wintypes.DWORD();assert k.GetConsoleMode(h,ctypes.byref(m))\n"
        "k.SetConsoleMode(h,m.value|1);print('READY',flush=True)\n"
        "try:\n"
        " if sys.argv[1]=='target':\n"
        "  while True:time.sleep(.05)\n"
        " else:\n"
        "  print('KEY:'+msvcrt.getwch(),flush=True)\n"
        "except KeyboardInterrupt:print('INTERRUPTED',flush=True)\n", encoding="utf-8",
    )
    terminals = []
    try:
        for mode in ("target", "other"):
            terminals.append(StandardConPTY.spawn([sys.executable, str(child), mode], str(tmp_path),
                                                   dict(os.environ), 80, 24, require_job=True))
        outputs = [bytearray(), bytearray()]

        def until(index, marker):
            end = time.monotonic() + 8
            while marker not in outputs[index] and time.monotonic() < end:
                try:
                    outputs[index].extend(terminals[index].read_available(8192))
                except EOFError:
                    break
                time.sleep(0.02)
            assert marker in outputs[index], outputs[index]

        until(0, b"READY")
        until(1, b"READY")
        terminals[0].write(bytes.fromhex("1b5b36373b303b333b313b383b315f1b5b36373b303b333b303b383b315f"))
        until(0, b"INTERRUPTED")
        terminals[1].write(b"z")
        until(1, b"KEY:z")
        assert b"INTERRUPTED" not in outputs[1]
    finally:
        for terminal in terminals:
            terminal.close(force=True)


def test_console_is_not_closed_before_process_handle_is_signalled(monkeypatch):
    import ctypes
    from ctypes import wintypes
    from python_core.executor import standard_conpty

    terminal = standard_conpty.StandardConPTY(1, 2, 3, 4, 5, 6, 7)
    monkeypatch.setattr(standard_conpty.legacy.ConPTY, "read_available", lambda _self, _size: b"")
    monkeypatch.setattr(standard_conpty._k32, "WaitForSingleObject", lambda _handle, _timeout: 258)

    def early_exit_code(_handle, code):
        ctypes.cast(code, ctypes.POINTER(wintypes.DWORD)).contents.value = 37
        return True

    monkeypatch.setattr(standard_conpty._k32, "GetExitCodeProcess", early_exit_code)
    assert terminal.read_available(8) == b""
    assert terminal._hpc == 6
    assert terminal._pseudo_close_thread is None
