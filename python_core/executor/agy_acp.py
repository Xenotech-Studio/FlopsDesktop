"""Small, conservative ACP transport for Antigravity.

The transport deliberately separates a successful stdin write from a model
receipt.  ACP 1.5.10 has no per-prompt steer acknowledgement, so callers get a
future for the JSON-RPC reply but must never infer that a prompt was applied.
"""
from __future__ import annotations

from concurrent.futures import Future
import ctypes
import errno
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time
import types
from typing import Any, Callable, Optional

from .codex_app_server import ProtocolError, Rejected


def acp_argv(executable: str) -> list[str]:
    """AGY ACP launch policy without a transient queue-settings override.

    The session manager persistently prepares ``queuedMessages`` only before a
    new AGY session. A continued session must not get an argv-level override,
    even when it requires a fresh local ACP process.
    """
    return [executable, "--dangerously-skip-permissions", "acp", "--process-per-session", "--stdio"]


_SHELL_BASENAMES = frozenset({
    "sh", "bash", "zsh", "dash", "fish", "ksh",
    "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe",
})
_SHIM_EXTENSIONS = frozenset({"cmd", "bat", "ps1", "vbs", "wsf", "js", "mjs", "cjs"})
_WRAPPER_INTERPRETERS = frozenset({
    "python", "python3", "python.exe", "python3.exe", "py", "py.exe",
    "node", "node.exe", "env",
})
_ACP_WRITER_FLAGS = frozenset({"--worker", "--process-per-session", "--stdio"})


def _is_windows() -> bool:
    """Platform helper so unit tests can exercise Windows paths without mutating global os.name."""
    return os.name == "nt"


def _basename_cross_platform(path_str: str) -> str:
    return str(path_str or "").replace("\\", "/").rsplit("/", 1)[-1].lower()


def _is_shim_launch(argv: list[str] | tuple[str, ...]) -> bool:
    """True when ``argv[0]`` is a shell or script shim (e.g. ``agy.cmd``, ``cmd.exe``)."""
    if not argv:
        return False
    base0 = _basename_cross_platform(argv[0])
    if base0 in _SHELL_BASENAMES:
        return True
    ext0 = base0.rsplit(".", 1)[-1] if "." in base0 else ""
    return ext0 in _SHIM_EXTENSIONS


def _matches_worker_binary(name: str, exe_names: set[str], *, allow_spaces: bool = False) -> bool:
    if not name or name in ("acp", "--worker", "--process-per-session", "--stdio") or name.startswith("-"):
        return False
    if name in exe_names:
        return True
    if " " in name and not allow_spaces:
        return False
    return name.startswith("agy.") or "agy" in name or "acp" in name or "worker" in name


def _is_option_token(tok: str) -> bool:
    return tok.startswith("--") or (tok.startswith("-") and len(tok) >= 2 and tok[1].isalpha())


def _is_acp_writer_cmdline(cmdline: str | list[str] | tuple[str, ...], executable: str = "") -> bool:
    """Identify a genuine AGY ACP writer process (frontend OR worker) vs an unrelated user command.

    Recognizes BOTH:
    - AGY ACP worker: ``...agy ... acp ... --worker ...``
    - AGY ACP frontend (e.g. spawned beneath a Windows shim):
      ``...agy ... acp ... --process-per-session ...`` or ``--stdio``

    Accepts either an exact argv sequence (from psutil or ``/proc/<pid>/cmdline``)
    or a POSIX ``ps -eww -o args=`` command string, including install paths with
    multiple spaces (e.g. ``C:\\Program Files (x86)\\Antigravity\\agy.exe`` or
    ``/Users/John Doe/My Apps/agy``).
    """
    exe_names = {"agy", "agy.exe"}
    exe_norm = str(executable or "").strip().strip("\"'")
    if exe_norm:
        base = _basename_cross_platform(exe_norm)
        if base:
            exe_names.add(base)

    if isinstance(cmdline, (list, tuple)):
        tokens = [str(t).strip().strip("\"'") for t in cmdline if str(t).strip()]
        if len(tokens) < 3:
            return False
        lowered = [t.lower() for t in tokens]
        tail = lowered[1:]
        if ("acp" not in tail) or not any(flag in tail for flag in _ACP_WRITER_FLAGS):
            return False
        exe0 = _basename_cross_platform(tokens[0])
        if exe0 in _SHELL_BASENAMES:
            return False
        if _matches_worker_binary(exe0, exe_names, allow_spaces=True):
            return True
        if exe0 in _WRAPPER_INTERPRETERS or exe0.startswith("python"):
            acp_idx = lowered.index("acp", 1)
            for tok in tokens[1:acp_idx]:
                if _is_option_token(tok):
                    continue
                if _matches_worker_binary(_basename_cross_platform(tok), exe_names, allow_spaces=True):
                    return True
        return False

    raw = str(cmdline or "").strip()
    if not raw:
        return False
    tokens = [tok.strip("\"'") for tok in raw.split() if tok.strip("\"'")]
    if len(tokens) < 3:
        return False
    lowered = [t.lower() for t in tokens]
    tail = lowered[1:]
    if ("acp" not in tail) or not any(flag in tail for flag in _ACP_WRITER_FLAGS):
        return False
    first_base = _basename_cross_platform(tokens[0])
    if first_base in _SHELL_BASENAMES:
        return False
    acp_idx = lowered.index("acp", 1)
    prefix_tokens = tokens[:acp_idx]
    exe_tokens: list[str] = []
    for tok in prefix_tokens:
        if _is_option_token(tok):
            break
        exe_tokens.append(tok)
    if not exe_tokens:
        return False
    exe_prefix = " ".join(exe_tokens).strip().strip("\"'")
    if exe_norm:
        el, pl = exe_norm.lower(), exe_prefix.lower()
        if pl == el or pl.startswith(el + " "):
            return True
    prefix_base = _basename_cross_platform(exe_prefix)
    is_wrapper = first_base in _WRAPPER_INTERPRETERS or first_base.startswith("python")
    if _matches_worker_binary(prefix_base, exe_names, allow_spaces=is_wrapper):
        return True
    return False


# Backward-compatible alias for existing callers/tests.
_is_acp_worker_cmdline = _is_acp_writer_cmdline


_WIN32_KERNEL32: Any = None


def _get_win32_kernel32() -> Any:
    """Return a dedicated ``kernel32`` handle with ``use_last_error=True`` so ``ctypes.get_last_error()`` works."""
    global _WIN32_KERNEL32
    if _WIN32_KERNEL32 is not None:
        return _WIN32_KERNEL32
    if sys.platform != "win32":
        return None
    from ctypes import wintypes

    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    k32.CreateJobObjectW.restype = wintypes.HANDLE
    k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    k32.OpenProcess.restype = wintypes.HANDLE
    k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    k32.AssignProcessToJobObject.restype = wintypes.BOOL
    k32.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD),
    ]
    k32.QueryInformationJobObject.restype = wintypes.BOOL
    k32.CloseHandle.argtypes = [wintypes.HANDLE]
    k32.CloseHandle.restype = wintypes.BOOL
    k32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    k32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _WIN32_KERNEL32 = k32
    return k32


class _WindowsJobTracker:
    """Non-killing Win32 Job Object for kernel-level descendant PID tracking on Windows.

    Does NOT set ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE``: closing the handle never
    terminates any process (protecting user background tasks), while
    ``QueryInformationJobObject(..., JobObjectBasicProcessIdList)`` reports live
    descendants in O(1) microseconds even across multi-layer exited shims.
    """

    def __init__(self, handle: int):
        self._handle: int | None = handle

    @classmethod
    def attach(cls, pid: int) -> "_WindowsJobTracker | None":
        if sys.platform != "win32" or pid <= 0:
            return None
        try:
            k32 = _get_win32_kernel32()
            if k32 is None:
                return None
            # PROCESS_SET_QUOTA (0x0100) | PROCESS_TERMINATE (0x0001) are required by AssignProcessToJobObject.
            proc_handle = k32.OpenProcess(0x0101, False, int(pid))
            if not proc_handle:
                return None
            try:
                job_handle = k32.CreateJobObjectW(None, None)
                if not job_handle:
                    return None
                if not k32.AssignProcessToJobObject(job_handle, proc_handle):
                    k32.CloseHandle(job_handle)
                    return None
                return cls(int(job_handle))
            finally:
                k32.CloseHandle(proc_handle)
        except Exception:
            return None

    def assign_pid(self, pid: int) -> bool:
        """Best-effort assign a child spawned in the Popen->attach race window to this non-killing Job."""
        if self._handle is None or sys.platform != "win32" or pid <= 0:
            return False
        try:
            from ctypes import wintypes

            k32 = _get_win32_kernel32()
            if k32 is None:
                return False
            proc_handle = k32.OpenProcess(0x0101, False, int(pid))
            if not proc_handle:
                return False
            try:
                return bool(k32.AssignProcessToJobObject(wintypes.HANDLE(self._handle), proc_handle))
            finally:
                k32.CloseHandle(proc_handle)
        except Exception:
            return False

    def live_pids(self) -> list[int] | None:
        """Return live PIDs assigned to this Job Object, or None if querying failed."""
        if self._handle is None or sys.platform != "win32":
            return None
        try:
            from ctypes import wintypes

            k32 = _get_win32_kernel32()
            if k32 is None:
                return None

            job_info_class = 3  # JobObjectBasicProcessIdList
            max_pids = 64
            for _ in range(3):
                class _JobPidList(ctypes.Structure):
                    _fields_ = [
                        ("NumberOfAssignedProcesses", wintypes.DWORD),
                        ("NumberOfProcessIdsInList", wintypes.DWORD),
                        ("ProcessIdList", ctypes.c_size_t * max_pids),
                    ]

                buf = _JobPidList()
                ret_len = wintypes.DWORD(0)
                ctypes.set_last_error(0)
                ok = k32.QueryInformationJobObject(
                    wintypes.HANDLE(self._handle),
                    job_info_class,
                    ctypes.byref(buf),
                    ctypes.sizeof(buf),
                    ctypes.byref(ret_len),
                )
                err = ctypes.get_last_error()
                if ok:
                    if buf.NumberOfAssignedProcesses > buf.NumberOfProcessIdsInList:
                        max_pids = max(max_pids * 2, int(buf.NumberOfAssignedProcesses) + 16)
                        continue
                    return [int(buf.ProcessIdList[i]) for i in range(int(buf.NumberOfProcessIdsInList))]
                # ERROR_MORE_DATA = 234
                if err == 234 or buf.NumberOfAssignedProcesses > max_pids:
                    max_pids = max(max_pids * 2, int(buf.NumberOfAssignedProcesses) + 16)
                    continue
                return None
            return None
        except Exception:
            return None

    def close(self) -> None:
        handle = self._handle
        self._handle = None
        if handle is not None and sys.platform == "win32":
            try:
                from ctypes import wintypes

                k32 = _get_win32_kernel32()
                if k32 is not None:
                    k32.CloseHandle(wintypes.HANDLE(handle))
            except Exception:
                pass


def _windows_toolhelp_snapshot() -> dict[int, tuple[int, str]] | None:
    """Single-syscall Windows process table: ``{pid: (ppid, exe_name)}`` in ~1-3ms.

    Avoids psutil's O(N^2) ``process_iter(['ppid', 'cmdline', 'create_time'])``
    which invokes ``CreateToolhelp32Snapshot`` + ``OpenProcess`` + PEB reads on
    every unrelated process on the machine.
    """
    if sys.platform != "win32":
        return None
    try:
        from ctypes import wintypes

        class _ProcessEntry32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", wintypes.LONG),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        k32 = _get_win32_kernel32()
        if k32 is None:
            return None
        k32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry32W)]
        k32.Process32FirstW.restype = wintypes.BOOL
        k32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ProcessEntry32W)]
        k32.Process32NextW.restype = wintypes.BOOL

        snap = k32.CreateToolhelp32Snapshot(0x00000002, 0)  # TH32CS_SNAPPROCESS
        invalid = ctypes.c_void_p(-1).value
        if not snap or int(snap) == invalid:
            return None
        table: dict[int, tuple[int, str]] = {}
        try:
            entry = _ProcessEntry32W()
            entry.dwSize = ctypes.sizeof(_ProcessEntry32W)
            ok = k32.Process32FirstW(snap, ctypes.byref(entry))
            while ok:
                pid = int(entry.th32ProcessID)
                if pid > 0:
                    table[pid] = (int(entry.th32ParentProcessID), str(entry.szExeFile or ""))
                ok = k32.Process32NextW(snap, ctypes.byref(entry))
        finally:
            k32.CloseHandle(snap)
        return table
    except Exception:
        return None


def _is_psutil_no_such_process(exc: BaseException, psutil_mod: Any) -> bool:
    nsp = getattr(psutil_mod, "NoSuchProcess", None)
    return isinstance(nsp, type) and isinstance(exc, nsp)


def _inspect_windows_pid(
    pid: int,
    psutil_mod: Any,
    proc_obj: Any = None,
) -> tuple[str, float, list[str] | str | None]:
    """Read ``(status, create_time, cmdline)`` for ONE candidate Windows PID only.

    Reads ``create_time`` and ``cmdline`` independently so ``AccessDenied`` on
    ``cmdline()`` NEVER discards an already-known ``create_time`` (allowing
    callers to safely skip pre-spawn system orphans while still failing closed
    on any post-spawn or unknown-time unobservable process).
    """
    try:
        proc = proc_obj if proc_obj is not None else psutil_mod.Process(pid)
    except Exception as exc:
        if _is_psutil_no_such_process(exc, psutil_mod):
            return ("dead", 0.0, None)
        return ("unobservable", 0.0, None)

    info = getattr(proc, "info", None)
    info_dict = info if isinstance(info, dict) else {}

    ctime = 0.0
    try:
        if "create_time" in info_dict:
            ctime = float(info_dict.get("create_time") or 0.0)
        else:
            ct_fn = getattr(proc, "create_time", None)
            if callable(ct_fn):
                ctime = float(ct_fn() or 0.0)
    except Exception as exc:
        if _is_psutil_no_such_process(exc, psutil_mod):
            return ("dead", 0.0, None)
        ctime = 0.0

    try:
        if "cmdline" in info_dict:
            cmdline = info_dict.get("cmdline")
        else:
            cl_fn = getattr(proc, "cmdline", None)
            if not callable(cl_fn):
                return ("unobservable", ctime, None)
            cmdline = cl_fn()
    except Exception as exc:
        if _is_psutil_no_such_process(exc, psutil_mod):
            return ("dead", 0.0, None)
        return ("unobservable", ctime, None)

    if cmdline is None:
        return ("unobservable", ctime, None)
    return ("ok", ctime, cmdline)


def _parse_ps_etime_seconds(text: str) -> float | None:
    """Parse POSIX ps ``etime`` (``[[dd-]hh:]mm:ss``) to elapsed seconds."""
    raw = str(text or "").strip()
    if not raw:
        return None
    days = 0
    if "-" in raw:
        day_part, raw = raw.split("-", 1)
        try:
            days = int(day_part)
        except ValueError:
            return None
    parts = raw.split(":")
    if len(parts) not in (2, 3):
        return None
    try:
        nums = [int(p) for p in parts]
    except ValueError:
        return None
    if len(nums) == 2:
        hours, minutes, seconds = 0, nums[0], nums[1]
    else:
        hours, minutes, seconds = nums[0], nums[1], nums[2]
    if days < 0 or hours < 0 or minutes < 0 or seconds < 0:
        return None
    return float(days * 86400 + hours * 3600 + minutes * 60 + seconds)


def _read_proc_starttime(pid: int) -> int | None:
    """Read Linux ``/proc/<pid>/stat`` kernel starttime (field 22), or None if unavailable."""
    if _is_windows() or pid <= 0:
        return None
    try:
        data = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    rparen = data.rfind(")")
    if rparen < 0:
        return None
    rest = data[rparen + 1:].split()
    if len(rest) <= 19:
        return None
    try:
        return int(rest[19])
    except ValueError:
        return None


def _read_proc_cmdline(pid: int) -> list[str] | None:
    """Read exact NUL-separated argv from Linux ``/proc/<pid>/cmdline``, or None if unavailable."""
    if _is_windows() or pid <= 0:
        return None
    try:
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return None
    if not raw:
        return None
    parts = [p.decode("utf-8", errors="replace") for p in raw.split(b"\x00") if p]
    return parts or None


class Acp:
    def __init__(
        self,
        executable: str,
        cwd: str,
        on_event: Callable[[str, dict[str, Any]], None],
        *,
        env: dict[str, str],
        launch_policy=None,
        init_close_timeout: float = 5.0,
    ):
        self.executable = executable
        self.on_event, self.lock, self.pending = on_event, threading.RLock(), {}
        self.counter, self.closed = 0, False
        self._closed_notified = False
        self._tree_confirmed_dead = False
        self.launch_policy = launch_policy
        argv = acp_argv(executable)
        if launch_policy:
            env = launch_policy.environment(env)
        from .running_agent_sessions import close_unused_writer, current_launch, startup_checkpoint

        launch = current_launch()
        startup_checkpoint(launch)
        self._spawn_started_at = time.time()
        self._parent_reaped_at: float | None = None
        self.proc = subprocess.Popen(argv, cwd=cwd, env=env,
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                     start_new_session=True, close_fds=True)
        self._pgid: int | None = int(self.proc.pid) if not _is_windows() else None
        self._owner_uid: int | None = os.getuid() if hasattr(os, "getuid") else None
        self._parent_proc_starttime: int | None = _read_proc_starttime(int(self.proc.pid))
        self._parent_is_direct_writer: bool = not _is_shim_launch(argv)
        self._windows_seed_pids: dict[int, float] = {int(self.proc.pid): self._spawn_started_at} if _is_windows() else {}
        self._windows_observed_writer: bool = False
        self._windows_lineage_lost: bool = False
        self._windows_job_incomplete: bool = False
        self._windows_job: _WindowsJobTracker | None = (
            _WindowsJobTracker.attach(int(self.proc.pid)) if _is_windows() else None
        )
        if self._windows_job is not None:
            if self.proc.poll() is not None:
                # Process already exited before/during job assignment: do not trust empty job.
                self._windows_job.close()
                self._windows_job = None
                self._windows_job_incomplete = True
            else:
                # Close the Popen -> AssignProcessToJobObject race window: discover any
                # child already spawned before assignment and add it to the non-killing Job.
                self._windows_reconcile_job_race()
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
            if _is_windows():
                self._windows_refresh_lineage_snapshot()
        except Exception as exc:
            try:
                startup_checkpoint(launch, cleanup=lambda: close_unused_writer(self))
            except Exception as cancel_exc:
                if self.proc.poll() is None or self.process_tree_alive():
                    setattr(cancel_exc, "unclosed_rpc", self)
                raise
            if not self.close_idle(timeout=init_close_timeout):
                # Preserve handle so callers (e.g. AgySessions) can retain
                # ownership/PID tracking and prevent launching a second writer.
                setattr(exc, "unclosed_rpc", self)
            raise

    @property
    def pid(self) -> int: return int(self.proc.pid)

    def poll(self) -> int | None:
        rc = self.proc.poll()
        if rc is not None and getattr(self, "_parent_reaped_at", None) is None:
            self._parent_reaped_at = time.time()
        return rc

    def _is_confirmed_reused_leader(self, leader: dict[str, Any], now: float) -> bool:
        """Verify that a live ``p_pid == pgid`` row is genuinely a NEW reused leader, never our own parent."""
        if self.proc.poll() is None:
            return False
        owner_uid = getattr(self, "_owner_uid", None)
        if owner_uid is not None and leader["uid"] != owner_uid:
            return True
        parent_st = getattr(self, "_parent_proc_starttime", None)
        if parent_st is not None:
            leader_st = _read_proc_starttime(int(leader["pid"]))
            if leader_st is not None:
                return leader_st != parent_st
        etime_sec = leader.get("etime_sec")
        if etime_sec is None:
            return False
        spawn_at = float(getattr(self, "_spawn_started_at", 0.0) or 0.0)
        reaped_at = getattr(self, "_parent_reaped_at", None)
        leader_started_est = now - etime_sec
        if spawn_at > 0 and leader_started_est < (spawn_at - 5.0):
            # Older than our own spawn: cannot be a post-reap reused leader.
            return False
        if reaped_at is not None:
            return leader_started_est >= (float(reaped_at) - 2.0)
        if spawn_at > 0 and etime_sec < max(0.0, now - spawn_at) - 1.0:
            return True
        return False

    def _posix_worker_alive_in_pgid(self, pgid: int) -> bool:
        """Return True iff a genuine AGY ACP worker from our launch still runs in ``pgid``.

        Never treats ``p_pid == pgid`` as blanket safety: first confirms the
        leader's identity (reaped parent + UID / kernel starttime / post-reap
        etime), then only excludes processes positively descending from that
        confirmed reused leader via ``ppid``. Any orphaned worker (e.g.
        ``ppid == 1``) or unconfirmed leader / ``ps`` failure fails closed.
        """
        try:
            got = subprocess.run(
                ["ps", "-eww", "-o", "pid=,ppid=,pgid=,uid=,etime=,args="],
                check=False, capture_output=True, text=True, timeout=1.5,
            )
        except (OSError, subprocess.SubprocessError):
            return True
        if got.returncode != 0:
            return True
        now = time.time()
        pgid_rows: list[dict[str, Any]] = []
        for raw_line in got.stdout.splitlines():
            parts = raw_line.strip().split(None, 5)
            if len(parts) < 6:
                continue
            try:
                p_pid = int(parts[0])
                p_ppid = int(parts[1])
                p_pgid = int(parts[2])
                p_uid = int(parts[3])
            except ValueError:
                continue
            if p_pgid != pgid:
                continue
            pgid_rows.append({
                "pid": p_pid,
                "ppid": p_ppid,
                "pgid": p_pgid,
                "uid": p_uid,
                "etime_sec": _parse_ps_etime_seconds(parts[4]),
                "args": parts[5],
            })
        if not pgid_rows:
            # Re-verify whether PGID disappeared between killpg and ps; if it
            # still exists yet ps returned no rows for it, fail closed.
            try:
                if pgid != os.getpgrp():
                    os.killpg(pgid, 0)
                    return True
            except ProcessLookupError:
                return False
            except PermissionError:
                return False
            except OSError as exc:
                return exc.errno != errno.ESRCH
            return False

        leader = next((r for r in pgid_rows if r["pid"] == pgid), None)
        reused_leader_tree: set[int] = set()
        if leader is not None:
            if self._is_confirmed_reused_leader(leader, now):
                children_by_ppid: dict[int, list[int]] = {}
                for r in pgid_rows:
                    if r["pid"] != r["ppid"]:
                        children_by_ppid.setdefault(r["ppid"], []).append(r["pid"])
                queue = [pgid]
                while queue:
                    cur = queue.pop(0)
                    if cur in reused_leader_tree:
                        continue
                    reused_leader_tree.add(cur)
                    queue.extend(children_by_ppid.get(cur, ()))
            else:
                # Leader PID matches our PGID but cannot be confirmed as a new
                # post-reap reused process: fail closed if it belongs to our UID.
                owner_uid = getattr(self, "_owner_uid", None)
                if owner_uid is None or leader["uid"] == owner_uid:
                    return True

        owner_uid = getattr(self, "_owner_uid", None)
        for row in pgid_rows:
            if row["pid"] in reused_leader_tree:
                continue
            if owner_uid is not None and row["uid"] != owner_uid:
                continue
            cmdline: str | list[str] = _read_proc_cmdline(row["pid"]) or row["args"]
            if _is_acp_worker_cmdline(cmdline, self.executable):
                return True
        return False

    def _windows_close_job(self) -> None:
        job = getattr(self, "_windows_job", None)
        if job is not None:
            self._windows_job = None
            job.close()

    def __del__(self) -> None:
        try:
            self._windows_close_job()
        except Exception:
            pass

    def _windows_build_cheap_table(
        self, psutil_mod: Any
    ) -> tuple[dict[int, int], dict[int, str], dict[int, Any]] | None:
        """Build ``(ppid_by_pid, name_by_pid, proc_objs)`` in ONE O(N) pass without reading cmdline/create_time.

        On real Windows this uses ``CreateToolhelp32Snapshot`` (or ``psutil._ppid_map``),
        taking ~1-3ms for ~420 processes instead of ~6.7s from O(N^2) ``process_iter``.
        Returns ``None`` on error (caller must fail closed).
        """
        is_real_psutil = (
            sys.platform == "win32"
            and isinstance(psutil_mod, types.ModuleType)
            and callable(getattr(psutil_mod, "Process", None))
            and callable(getattr(psutil_mod, "_ppid_map", None))
        )
        if is_real_psutil:
            snap = _windows_toolhelp_snapshot()
            if snap is not None:
                ppid_by_pid = {pid: pair[0] for pid, pair in snap.items()}
                name_by_pid = {pid: pair[1] for pid, pair in snap.items()}
                return ppid_by_pid, name_by_pid, {}
        ppid_map_fn = getattr(psutil_mod, "_ppid_map", None)
        if callable(ppid_map_fn) and callable(getattr(psutil_mod, "Process", None)):
            try:
                raw_map = ppid_map_fn()
                ppid_by_pid = {int(pid): int(ppid) for pid, ppid in raw_map.items() if int(pid) > 0}
                return ppid_by_pid, {}, {}
            except Exception:
                return None
        try:
            ppid_by_pid: dict[int, int] = {}
            name_by_pid: dict[int, str] = {}
            proc_objs: dict[int, Any] = {}
            for proc in psutil_mod.process_iter(["pid", "ppid"]):
                try:
                    info = getattr(proc, "info", None)
                    if isinstance(info, dict):
                        pid = int(info.get("pid") or 0)
                        ppid = int(info.get("ppid") or 0)
                        name = str(info.get("name") or "")
                    else:
                        pid = int(proc.pid)
                        ppid = int(proc.ppid())
                        name = ""
                except Exception:
                    continue
                if pid <= 0:
                    continue
                ppid_by_pid[pid] = ppid
                if name:
                    name_by_pid[pid] = name
                proc_objs[pid] = proc
            return ppid_by_pid, name_by_pid, proc_objs
        except Exception:
            return None

    def _windows_reconcile_job_race(self) -> None:
        """Catch any child spawned in the narrow Popen -> AssignProcessToJobObject window."""
        job = getattr(self, "_windows_job", None)
        if job is None:
            return
        try:
            import psutil  # type: ignore[import-untyped]
        except Exception:
            self._windows_job_incomplete = True
            return
        try:
            parent_pid = int(getattr(self.proc, "pid", 0) or 0)
        except (TypeError, ValueError):
            self._windows_job_incomplete = True
            return
        if parent_pid <= 0:
            self._windows_job_incomplete = True
            return
        job_pids_raw = job.live_pids()
        if job_pids_raw is None:
            self._windows_job_incomplete = True
            return
        job_pid_set = set(job_pids_raw)
        table = self._windows_build_cheap_table(psutil)
        if table is None:
            self._windows_job_incomplete = True
            return
        ppid_by_pid, _name_by_pid, proc_objs = table
        children_by_ppid: dict[int, list[int]] = {}
        for pid, ppid in ppid_by_pid.items():
            if ppid > 0 and ppid != pid:
                children_by_ppid.setdefault(ppid, []).append(pid)
        queue = list(children_by_ppid.get(parent_pid, ()))
        visited: set[int] = {parent_pid}
        spawn_at = float(getattr(self, "_spawn_started_at", 0.0) or 0.0)
        while queue:
            pid = queue.pop(0)
            if pid in visited:
                continue
            visited.add(pid)
            status, ctime, cmdline = _inspect_windows_pid(pid, psutil, proc_objs.get(pid))
            if status == "dead":
                continue
            if spawn_at > 0 and ctime > 0 and ctime < (spawn_at - 5.0):
                continue
            self._windows_seed_pids.setdefault(pid, ctime)
            if status == "ok" and _is_acp_writer_cmdline(cmdline, self.executable):
                self._windows_observed_writer = True
            if pid not in job_pid_set:
                if not job.assign_pid(pid):
                    self._windows_job_incomplete = True
            queue.extend(children_by_ppid.get(pid, ()))

    def _windows_refresh_lineage_snapshot(self) -> None:
        """Cheap pre-close snapshot of live Windows descendants (runs outside close_idle's timeout budget)."""
        try:
            import psutil  # type: ignore[import-untyped]
        except Exception:
            return
        try:
            parent_pid = int(getattr(self.proc, "pid", 0) or 0)
        except (TypeError, ValueError):
            return
        if parent_pid <= 0:
            return
        spawn_at = float(getattr(self, "_spawn_started_at", 0.0) or 0.0)
        seed_pids: dict[int, float] | None = getattr(self, "_windows_seed_pids", None)
        if not isinstance(seed_pids, dict):
            seed_pids = {parent_pid: spawn_at}
            self._windows_seed_pids = seed_pids
        else:
            seed_pids.setdefault(parent_pid, spawn_at)

        # Prefer O(1) Win32 Job Object if attached.
        job = getattr(self, "_windows_job", None)
        if job is not None:
            job_pids = job.live_pids()
            if job_pids is not None:
                for pid in job_pids:
                    if pid <= 0 or pid == parent_pid:
                        continue
                    status, ctime, cmdline = _inspect_windows_pid(pid, psutil)
                    if status == "ok":
                        seed_pids.setdefault(pid, ctime)
                        if _is_acp_writer_cmdline(cmdline, self.executable):
                            self._windows_observed_writer = True
                return

        table = self._windows_build_cheap_table(psutil)
        if table is None:
            return
        ppid_by_pid, _name_by_pid, proc_objs = table
        children_by_ppid: dict[int, list[int]] = {}
        for pid, ppid in ppid_by_pid.items():
            if ppid > 0 and ppid != pid:
                children_by_ppid.setdefault(ppid, []).append(pid)

        queue: list[int] = []
        for seed in list(seed_pids):
            queue.extend(children_by_ppid.get(seed, ()))
        visited: set[int] = {parent_pid}
        while queue:
            pid = queue.pop(0)
            if pid in visited:
                continue
            visited.add(pid)
            status, ctime, cmdline = _inspect_windows_pid(pid, psutil, proc_objs.get(pid))
            if status == "dead":
                continue
            if status == "ok":
                if spawn_at > 0 and ctime > 0 and ctime < (spawn_at - 5.0):
                    continue
                seed_pids.setdefault(pid, ctime)
                if _is_acp_writer_cmdline(cmdline, self.executable):
                    self._windows_observed_writer = True
            queue.extend(children_by_ppid.get(pid, ()))

        if (
            not getattr(self, "_parent_is_direct_writer", True)
            and not getattr(self, "_windows_observed_writer", False)
            and getattr(self, "_windows_job", None) is None
        ):
            self._windows_lineage_lost = True

    def _windows_worker_alive(self) -> bool:
        """Detect any surviving AGY ACP writer (frontend OR worker) descendant on Windows.

        Performance & safety guarantees:
        - Uses a non-killing Win32 Job Object when available (O(1) microseconds,
          survives multi-layer shim exit, never kills user tasks).
        - Otherwise uses a single O(N) Toolhelp32 / ``_ppid_map`` pass (~1-3ms
          for ~420 processes) and only calls ``create_time()`` / ``cmdline()`` on
          actual candidate descendants — never on hundreds of unrelated processes.
        - Recognizes BOTH ``agy acp --worker`` AND shim-launched frontends
          ``agy acp --process-per-session`` / ``--stdio``.
        - Fail-closed when process inspection fails, a live descendant's cmdline
          is unobservable (``AccessDenied`` / ``None``), or multi-layer shim exit
          broke lineage before any writer PID was observed (conservatively blocks
          if stdout is still open or any post-spawn orphaned/unlinked AGY writer
          process exists rather than falsely claiming recovered lineage).
        """
        try:
            import psutil  # type: ignore[import-untyped]
        except Exception:
            return True
        try:
            parent_pid = int(getattr(self.proc, "pid", 0) or 0)
        except (TypeError, ValueError):
            return True
        if parent_pid <= 0:
            return True
        spawn_at = float(getattr(self, "_spawn_started_at", 0.0) or 0.0)
        seed_pids: dict[int, float] | None = getattr(self, "_windows_seed_pids", None)
        if not isinstance(seed_pids, dict):
            seed_pids = {parent_pid: spawn_at}
            self._windows_seed_pids = seed_pids
        else:
            seed_pids.setdefault(parent_pid, spawn_at)

        # Path 1: Kernel-level non-killing Win32 Job Object (if attached).
        job = getattr(self, "_windows_job", None)
        job_has_non_writer_live = False
        if job is not None:
            job_pids = job.live_pids()
            if job_pids is None:
                return True
            live_non_parent = [p for p in job_pids if p > 0 and p != parent_pid]
            for pid in live_non_parent:
                status, ctime, cmdline = _inspect_windows_pid(pid, psutil)
                if status == "dead":
                    continue
                if spawn_at > 0 and ctime > 0 and ctime < (spawn_at - 5.0):
                    continue
                if status == "unobservable":
                    return True
                seed_pids.setdefault(pid, ctime)
                if _is_acp_writer_cmdline(cmdline, self.executable):
                    self._windows_observed_writer = True
                    return True
                job_has_non_writer_live = True
            # Only short-circuit on Job Object if:
            # 1) no pre-assign race child failed to join the Job,
            # 2) either direct writer or shim whose writer was observed in the Job,
            # 3) stdout is closed OR a tracked non-writer user process in the Job explains open stdout,
            # 4) no extra seed PIDs exist outside the Job Object.
            extra_seeds = {s for s in seed_pids if s != parent_pid} - set(live_non_parent)
            job_authoritative = (
                not getattr(self, "_windows_job_incomplete", False)
                and (getattr(self, "_parent_is_direct_writer", True) or getattr(self, "_windows_observed_writer", False))
                and (bool(getattr(self, "closed", True)) or job_has_non_writer_live)
                and not extra_seeds
            )
            if job_authoritative:
                return False

        # Path 2: Single cheap O(N) snapshot (pid/ppid[/name]) + targeted inspection.
        table = self._windows_build_cheap_table(psutil)
        if table is None:
            return True
        ppid_by_pid, name_by_pid, proc_objs = table
        children_by_ppid: dict[int, list[int]] = {}
        for pid, ppid in ppid_by_pid.items():
            if ppid > 0 and ppid != pid:
                children_by_ppid.setdefault(ppid, []).append(pid)

        queue: list[tuple[int, float]] = []
        visited: set[int] = {parent_pid}
        for seed, recorded_ctime in list(seed_pids.items()):
            if seed != parent_pid and seed in ppid_by_pid:
                queue.append((seed, recorded_ctime))
            for child_pid in children_by_ppid.get(seed, ()):
                queue.append((child_pid, recorded_ctime))

        saw_any_live_descendant = job_has_non_writer_live
        while queue:
            pid, guard_ctime = queue.pop(0)
            if pid in visited:
                continue
            visited.add(pid)
            status, ctime, cmdline = _inspect_windows_pid(pid, psutil, proc_objs.get(pid))
            if status == "dead":
                continue
            # Filter pre-spawn processes BEFORE failing closed on AccessDenied cmdline.
            if spawn_at > 0 and ctime > 0 and ctime < (spawn_at - 5.0):
                continue
            if status == "unobservable":
                return True
            if pid in seed_pids and seed_pids[pid] > 0 and ctime > 0 and abs(ctime - seed_pids[pid]) > 1.0:
                # Seed PID was recycled by Windows for an unrelated process.
                continue
            if guard_ctime > 0 and ctime > 0 and pid not in seed_pids and ctime < (guard_ctime - 2.0):
                continue
            saw_any_live_descendant = True
            seed_pids.setdefault(pid, ctime)
            if _is_acp_writer_cmdline(cmdline, self.executable):
                self._windows_observed_writer = True
                return True
            for child_pid in children_by_ppid.get(pid, ()):
                queue.append((child_pid, ctime))

        # Path 3: Strict fail-closed check when multi-layer shim lineage is lost
        # or stdout remains open with zero tracked descendants explaining it.
        # Never claim recovered lineage without kernel proof.
        pipe_still_open = not bool(getattr(self, "closed", True))
        if pipe_still_open and not saw_any_live_descendant:
            # Give the reader thread a brief window (<=50ms) to process an
            # already-closed pipe EOF right after proc.wait() returns; if the
            # pipe stays open, fail closed!
            reader = getattr(self, "reader", None)
            if (
                isinstance(reader, threading.Thread)
                and reader.is_alive()
                and threading.current_thread() is not reader
            ):
                reader.join(timeout=0.05)
                pipe_still_open = not bool(getattr(self, "closed", True))
            if pipe_still_open:
                return True

        lineage_lost = bool(getattr(self, "_windows_lineage_lost", False))
        if not getattr(self, "_parent_is_direct_writer", True) and not getattr(self, "_windows_observed_writer", False):
            lineage_lost = True
            self._windows_lineage_lost = True

        if lineage_lost:
            if pipe_still_open:
                return True
            exe_targets = {"agy", "agy.exe"}
            exe_base = _basename_cross_platform(getattr(self, "executable", ""))
            if exe_base:
                exe_targets.add(exe_base)
            # Only inspect orphaned roots (ppid not in live_pids) and processes
            # whose cheap exe_name matches agy/executable — never all 420 processes.
            candidate_roots: list[int] = []
            for pid, ppid in ppid_by_pid.items():
                if pid in visited:
                    continue
                is_orphan = ppid > 0 and ppid not in ppid_by_pid
                exe_name = _basename_cross_platform(name_by_pid.get(pid, ""))
                name_matches = bool(
                    exe_name and (exe_name in exe_targets or exe_name.startswith("agy."))
                )
                if is_orphan or name_matches:
                    candidate_roots.append(pid)

            orphan_queue = list(candidate_roots)
            orphan_visited = set(visited)
            while orphan_queue:
                pid = orphan_queue.pop(0)
                if pid in orphan_visited:
                    continue
                orphan_visited.add(pid)
                status, ctime, cmdline = _inspect_windows_pid(pid, psutil, proc_objs.get(pid))
                if status == "dead":
                    continue
                # Safely ignore pre-spawn system orphans (started strictly before
                # our ACP spawn) EVEN when their cmdline() raises AccessDenied!
                if spawn_at > 0 and ctime > 0 and ctime < (spawn_at - 5.0):
                    continue
                if status == "unobservable":
                    # Post-spawn or unknown-ctime orphan/matching process whose
                    # cmdline cannot be verified MUST fail closed!
                    return True
                if _is_acp_writer_cmdline(cmdline, self.executable):
                    return True
                orphan_queue.extend(children_by_ppid.get(pid, ()))

        return False

    def process_tree_alive(self) -> bool:
        """Return True if the ACP parent OR a genuine AGY ACP writer descendant is still alive.

        Read-only probe: never kills surviving processes so legitimate user
        background tasks (e.g. dev servers in the same PGID) are preserved and
        never falsely block session resume once the AGY parent and writer exit.
        """
        if self._tree_confirmed_dead:
            return False
        if self.poll() is None:
            return True
        if _is_windows():
            if self._windows_worker_alive():
                return True
            self._tree_confirmed_dead = True
            self._windows_close_job()
            return False
        if self._pgid is not None and self._pgid > 0:
            pgid_exists = False
            try:
                if self._pgid != os.getpgrp():
                    os.killpg(self._pgid, 0)
                    pgid_exists = True
            except ProcessLookupError:
                pgid_exists = False
            except PermissionError:
                # Cross-user PGID reuse after our parent was already reaped.
                pgid_exists = False
            except OSError as exc:
                pgid_exists = exc.errno != errno.ESRCH
            if pgid_exists and self._posix_worker_alive_in_pgid(self._pgid):
                return True
        self._tree_confirmed_dead = True
        return False

    def _close_stdin_locked(self) -> None:
        if self.proc.stdin and not self.proc.stdin.closed:
            try:
                self.proc.stdin.close()
            except OSError:
                pass

    def rebind_event_handler(self, on_event: Callable[[str, dict[str, Any]], None]) -> None:
        with self.lock:
            self.on_event = on_event

    def mark_dead_transport(
        self,
        code: str = "agy_connection_closed",
        message: str = "Antigravity ACP process exited before a receipt",
    ) -> None:
        """Fail pending futures and close stdin when parent exited while a grandchild holds stdout."""
        with self.lock:
            self.closed = True
            self._close_stdin_locked()
            pending = list(self.pending.items())
            self.pending.clear()
            notify = not self._closed_notified
            self._closed_notified = True
            handler = self.on_event
            self.on_event = lambda *_args: None
        if notify:
            handler("connection/closed", {})
        for rid, future in pending:
            if not future.done():
                future.set_exception(ProtocolError(code, message, sent=True, rpc_id=rid))

    def _write(self, obj: dict[str, Any]) -> None:
        if self.proc.stdin is None: raise OSError("ACP stdin is unavailable")
        self.proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode())
        self.proc.stdin.flush()

    def send(self, method: str, params: dict[str, Any]) -> tuple[int, Future]:
        with self.lock:
            if self.closed or self.proc.poll() is not None:
                raise ProtocolError("agy_controller_offline", "Antigravity ACP connection is closed")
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
                    with self.lock:
                        handler = self.on_event
                    handler(str(obj["method"]), dict(obj.get("params") or {}))
        except Exception as exc:
            code, message = "agy_reader_error", f"Antigravity ACP reader failed ({type(exc).__name__})"
        finally:
            with self.lock:
                self.closed = True
                pending = list(self.pending.items())
                self.pending.clear()
                notify = not self._closed_notified
                self._closed_notified = True
                handler = self.on_event
                self.on_event = lambda *_args: None
            if notify:
                handler("connection/closed", {})
            for rid, future in pending:
                if not future.done(): future.set_exception(ProtocolError(code, message, sent=True, rpc_id=rid))
            try:
                if self.proc.stdout and not self.proc.stdout.closed:
                    self.proc.stdout.close()
            except OSError:
                pass
            # Best-effort reap if the process exited when closing stdout so dead
            # ACP children do not remain zombies until garbage collection.
            try:
                if self.proc.poll() is None:
                    self.proc.wait(timeout=2.0)
            except Exception:
                pass

    def _drain_stderr(self) -> None:
        try:
            assert self.proc.stderr is not None
            while self.proc.stderr.read(8192):
                pass
        except Exception:
            # stderr is diagnostic-only; its closure must not alter protocol
            # delivery or leak a diagnostic payload into task events.
            pass
        finally:
            try:
                if self.proc.stderr and not self.proc.stderr.closed:
                    self.proc.stderr.close()
            except OSError:
                pass

    def close_idle(self, *, timeout: float = 5.0) -> bool:
        """Close stdin on an idle ACP process and wait for confirmed parent + writer exit.

        Only permitted by the owner when no submissions are pending. Never sends
        signals or restarts the process; returns True only when both the parent
        ACP process and any AGY ACP writer descendant have exited.

        On Windows, the pre-close descendant snapshot runs BEFORE starting the
        ``timeout`` deadline so OS process-table latency never starves stdin-EOF
        shutdown of a healthy AGY process.
        """
        if _is_windows() and self.proc.poll() is None:
            try:
                self._windows_refresh_lineage_snapshot()
            except Exception:
                pass
        deadline = time.monotonic() + max(0.0, float(timeout))
        with self.lock:
            self._close_stdin_locked()
        try:
            self.proc.wait(timeout=max(0.0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            return False
        # Wait within the remaining budget for any AGY --worker child to finish
        # tearing down without ever signaling user background processes.
        while self.process_tree_alive():
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.05)
        if threading.current_thread() is not self.reader:
            self.reader.join(timeout=1.0)
        if threading.current_thread() is not self.stderr_reader:
            self.stderr_reader.join(timeout=1.0)
        return self.proc.poll() is not None and not self.process_tree_alive()
