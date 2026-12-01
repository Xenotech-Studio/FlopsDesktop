"""Private Windows pseudoconsole for interactive coding-agent sessions."""
from __future__ import annotations

import ctypes
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
import uuid
from ctypes import wintypes
from typing import Dict, List, Optional

from . import conpty as legacy

_k32 = legacy._k32
_EXTENDED_STARTUPINFO_PRESENT = 0x00080000
_PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016


class _COORD(ctypes.Structure):
    _fields_ = [("X", wintypes.SHORT), ("Y", wintypes.SHORT)]


class _STARTUPINFOEXW(ctypes.Structure):
    _fields_ = [("startup", legacy._STARTUPINFOW), ("attributes", ctypes.c_void_p)]


_k32.CreatePseudoConsole.argtypes = [_COORD, wintypes.HANDLE, wintypes.HANDLE, wintypes.DWORD,
                                     ctypes.POINTER(wintypes.HANDLE)]
_k32.CreatePseudoConsole.restype = ctypes.c_long
_k32.ResizePseudoConsole.argtypes = [wintypes.HANDLE, _COORD]
_k32.ResizePseudoConsole.restype = ctypes.c_long
_k32.ClosePseudoConsole.argtypes = [wintypes.HANDLE]
_k32.ClosePseudoConsole.restype = None
_k32.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD,
                                                    ctypes.POINTER(ctypes.c_size_t)]
_k32.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t,
                                           ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
_k32.DeleteProcThreadAttributeList.argtypes = [ctypes.c_void_p]
_k32.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
_k32.IsProcessInJob.restype = wintypes.BOOL
_k32.OpenJobObjectW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
_k32.OpenJobObjectW.restype = wintypes.HANDLE


def attest_console(pid: int, job_name: str) -> int:
    """Run only in the detached helper; never change the target's modes."""
    if pid <= 0 or not re.fullmatch(r"Local\\FlopsCoding-[0-9a-f]{32}", job_name):
        return 1
    job = _k32.OpenJobObjectW(0x0004, False, job_name)  # JOB_OBJECT_QUERY
    if not job:
        return 1
    try:
        target = _k32.OpenProcess(0x1000, False, pid)
        if not target:
            return 1
        try:
            inside = wintypes.BOOL()
            if not _k32.IsProcessInJob(target, job, ctypes.byref(inside)) or not inside.value:
                return 1
        finally:
            _k32.CloseHandle(target)
    finally:
        _k32.CloseHandle(job)
    _k32.AttachConsole.argtypes = [wintypes.DWORD]
    _k32.GetConsoleProcessList.argtypes = [ctypes.POINTER(wintypes.DWORD), wintypes.DWORD]
    _k32.FreeConsole.argtypes = []
    print('{"ready":true}', flush=True)
    until = time.monotonic() + 5
    while time.monotonic() < until:
        if _k32.AttachConsole(pid):
            try:
                members = (wintypes.DWORD * 256)()
                count = _k32.GetConsoleProcessList(members, len(members))
                if 0 < count <= len(members) and pid in members[:count]:
                    print(json.dumps({"helper": os.getpid(), "members": members[:count]}), flush=True)
                    return 0
                return 1
            finally:
                _k32.FreeConsole()
        time.sleep(0.005)
    return 1


def _start_attestor(pid: int, job_name: str):
    # The Core may share a console with an unrelated launcher; attach only in
    # a detached one-shot process and do not signal either console.
    entry = [] if getattr(sys, "frozen", False) else [str(os.path.join(os.path.dirname(__file__), "..", "runtime.py"))]
    helper = subprocess.Popen([sys.executable, *entry, "--coding-console-attest", str(pid), job_name],
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                              creationflags=subprocess.DETACHED_PROCESS, text=True)
    ready = queue.Queue(maxsize=1)
    threading.Thread(target=lambda: ready.put(helper.stdout.readline()), daemon=True).start()
    try:
        if ready.get(timeout=8).strip() != '{"ready":true}':
            raise OSError("The coding terminal console checker did not start")
        return helper
    except queue.Empty:
        helper.terminate()
        helper.wait()
        raise OSError("The coding terminal console checker timed out") from None
    except BaseException:
        helper.terminate()
        helper.wait()
        raise


def _attest_started_process(helper, pid: int, job) -> None:
    try:
        output, _ = helper.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        helper.terminate()
        helper.wait()
        raise OSError("The coding terminal console check timed out") from None
    if helper.returncode:
        raise OSError("The coding terminal could not verify its private console")
    try:
        report = json.loads(output)
        helper = report["helper"]
        members = report["members"]
        if type(helper) is not int or not isinstance(members, list) or pid not in members or helper not in members:
            raise ValueError
        for member in members:
            if type(member) is not int or member <= 0:
                raise ValueError
            if member == helper:
                continue
            handle = _k32.OpenProcess(0x1000, False, member)
            if not handle:
                raise ValueError
            try:
                inside = wintypes.BOOL()
                if not _k32.IsProcessInJob(handle, job, ctypes.byref(inside)) or not inside.value:
                    raise ValueError
            finally:
                _k32.CloseHandle(handle)
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        raise OSError("The coding terminal console is not private to its job") from exc


class StandardConPTY(legacy.ConPTY):
    """A single process and its descendants in a private kill-on-close job.

    No retry or alternate launch is attempted after CreateProcess succeeds.
    """

    def __init__(self, hin, hout, hproc, hthread, hjob, hpc, pid):
        super().__init__(hin, hout, None, hproc, hthread, hjob, pid)
        self._hpc = hpc
        self._pseudo_close_thread: Optional[threading.Thread] = None

    @classmethod
    def spawn(cls, argv: List[str], cwd: str, env: Dict[str, str], cols: int, rows: int, *, require_job=True):
        if not require_job:
            raise ValueError("standard pseudoconsole requires a private job")
        handles = []
        hpc = wintypes.HANDLE()
        job = None
        process = legacy._PROCESS_INFORMATION()
        attestor = None
        attrs = None
        initialized = False
        try:
            ir, iw, out_r, out_w = (wintypes.HANDLE() for _ in range(4))
            for read, write in ((ir, iw), (out_r, out_w)):
                if not _k32.CreatePipe(ctypes.byref(read), ctypes.byref(write), None, 0):
                    raise legacy._win_error("CreatePipe")
                handles.extend((read.value, write.value))
            hr = _k32.CreatePseudoConsole(_COORD(max(1, cols), max(1, rows)), ir, out_w, 0, ctypes.byref(hpc))
            if hr != 0:
                raise OSError(f"CreatePseudoConsole failed (HRESULT=0x{hr & 0xffffffff:08x})")
            for h in (ir.value, out_w.value):
                _k32.CloseHandle(h)
                handles.remove(h)
            length = ctypes.c_size_t()
            _k32.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(length))
            if not length.value:
                raise legacy._win_error("InitializeProcThreadAttributeList")
            attrs = ctypes.create_string_buffer(length.value)
            if not _k32.InitializeProcThreadAttributeList(attrs, 1, 0, ctypes.byref(length)):
                raise legacy._win_error("InitializeProcThreadAttributeList")
            initialized = True
            if not _k32.UpdateProcThreadAttribute(attrs, 0, _PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
                                                   hpc, ctypes.sizeof(hpc), None, None):
                raise legacy._win_error("UpdateProcThreadAttribute")
            startup = _STARTUPINFOEXW()
            startup.startup.cb = ctypes.sizeof(startup)
            # A GUI Core may have redirected standard handles. Explicit null
            # handles prevent those inherited streams from shadowing ConPTY.
            startup.startup.dwFlags = legacy._STARTF_USESTDHANDLES
            startup.attributes = ctypes.addressof(attrs)
            job_name = "Local\\FlopsCoding-" + uuid.uuid4().hex
            ctypes.set_last_error(0)
            job = _k32.CreateJobObjectW(None, job_name)
            if not job:
                raise legacy._win_error("CreateJobObjectW")
            if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
                raise OSError("The coding terminal job name was already in use")
            info = legacy._JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            info.BasicLimitInformation.LimitFlags = legacy._JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not _k32.SetInformationJobObject(job, legacy._JobObjectExtendedLimitInformation,
                                                 ctypes.byref(info), ctypes.sizeof(info)):
                raise legacy._win_error("SetInformationJobObject")
            command = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
            env_block = legacy._make_env_block(env)
            if not _k32.CreateProcessW(None, command, None, None, False,
                                       _EXTENDED_STARTUPINFO_PRESENT | legacy._CREATE_SUSPENDED
                                       | legacy._CREATE_UNICODE_ENVIRONMENT,
                                       ctypes.cast(env_block, ctypes.c_void_p), cwd,
                                       ctypes.byref(startup.startup), ctypes.byref(process)):
                raise legacy._win_error("CreateProcessW")
            # The target remains suspended until job membership is confirmed.
            legacy.assign_process_job(job, process.hProcess)
            # Start the checker before the target so short-lived commands do
            # not routinely exit while the helper is still booting.
            attestor = _start_attestor(int(process.dwProcessId), job_name)
            if _k32.ResumeThread(process.hThread) == 0xFFFFFFFF:
                raise legacy._win_error("ResumeThread")
            # A successful CreatePseudoConsole is not proof that the child
            # attached. If this fails, close this job and never launch a retry.
            _attest_started_process(attestor, int(process.dwProcessId), job)
            attestor = None
            result = cls(iw.value, out_r.value, process.hProcess, process.hThread, job, hpc.value,
                         int(process.dwProcessId))
            handles.clear()
            job = None
            hpc = wintypes.HANDLE()
            process = legacy._PROCESS_INFORMATION()
            return result
        finally:
            if attestor is not None and attestor.poll() is None:
                attestor.terminate()
                attestor.wait()
            if initialized:
                _k32.DeleteProcThreadAttributeList(attrs)
            if process.hProcess:
                # Only our still-suspended or job-owned child can be here.
                _k32.TerminateProcess(process.hProcess, 1)
                _k32.CloseHandle(process.hProcess)
            if process.hThread:
                _k32.CloseHandle(process.hThread)
            if job:
                legacy.close_process_job(job)
            for h in handles:
                _k32.CloseHandle(h)
            if hpc.value:
                _k32.ClosePseudoConsole(hpc)

    def read_available(self, size):
        data = super().read_available(size)
        if data:
            return data
        # GetExitCodeProcess may expose the requested exit code before process
        # teardown completes. Closing HPCON then can turn that normal exit into
        # STATUS_CONTROL_C_EXIT; wait for the process object to be signalled.
        if self._hproc and _k32.WaitForSingleObject(self._hproc, 0) == 0:
            with self._lock:
                if self._hpc:
                    hpc, self._hpc = self._hpc, None
                    self._pseudo_close_thread = threading.Thread(target=_k32.ClosePseudoConsole,
                                                                 args=(hpc,), daemon=True)
                    self._pseudo_close_thread.start()
                closing = self._pseudo_close_thread
            # ClosePseudoConsole may emit a final frame. Keep draining until
            # that call has finished and the pipe is empty.
            if closing is not None and not closing.is_alive():
                raise EOFError
        return b""

    def resize(self, cols, rows):
        with self._lock:
            if not self._closed and self._hpc:
                hr = _k32.ResizePseudoConsole(self._hpc, _COORD(max(1, cols), max(1, rows)))
                if hr != 0:
                    raise OSError(f"ResizePseudoConsole failed (HRESULT=0x{hr & 0xffffffff:08x})")

    def close(self, force=False):
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if force and self._hjob:
            _k32.TerminateJobObject(self._hjob, 1)
        if self._hproc:
            _k32.WaitForSingleObject(self._hproc, 2000)
            code = wintypes.DWORD()
            if _k32.GetExitCodeProcess(self._hproc, ctypes.byref(code)) and code.value != legacy._STILL_ACTIVE:
                self._exit_code = int(code.value)
        if self._hjob:
            _k32.CloseHandle(self._hjob)
            self._hjob = None
        # Close both host pipe ends before HPCON so shutdown cannot block on a
        # final frame when the session is being cancelled.
        for name in ("_hin", "_hout", "_hproc", "_hthread"):
            handle = getattr(self, name)
            if handle:
                _k32.CloseHandle(handle)
                setattr(self, name, None)
        if self._hpc:
            _k32.ClosePseudoConsole(self._hpc)
            self._hpc = None
        if self._pseudo_close_thread is not None:
            self._pseudo_close_thread.join(timeout=2)
