"""Launch a fresh OS system terminal app at a verified terminal working directory.

Design invariants:
- Opens a **brand new** system terminal window/tab on the target executor host; NEVER resumes
  or mutates any Cocoder PTY session, NEVER injects commands/input into an existing shell,
  and NEVER uses ``shell=True``, ``osascript``, ``cmd /c``, or ``powershell -Command``.
- Target platforms:
  - macOS (``darwin``): ``/usr/bin/open -b com.apple.Terminal <resolved_cwd>`` (LaunchServices,
    zero Automation/AppleEvents TCC prompt, zero shell-string interpolation).
  - Windows (``win32``): prefer Windows Terminal (``wt.exe``) launching PowerShell (``pwsh``
    or ``powershell.exe``); if ``wt.exe`` is absent, broken, or unsafe for the path (e.g. ``;``
    which ``wt.exe`` treats as a command separator), fall back directly to PowerShell with
    ``CREATE_NEW_CONSOLE`` and unbound stdio so the console does not EOF-exit immediately.
- Strict capability & GUI availability gating:
  - macOS requires ``/usr/bin/open``, ``Terminal.app``, and an active ``Aqua`` GUI session.
  - Windows requires an interactive desktop session (``ProcessIdToSessionId > 0``, not Session 0)
    and an available PowerShell executable.
  - Linux / headless sessions never advertise the capability and refuse launch cleanly.
- Trusted cwd & fail-closed authorization:
  - Reuses ``terminal_cwd.validate_terminal_cwd`` and ``make_owner_scope`` for strict
    owner/shared isolation and zero existence oracle.
  - Live sessions must pass live cwd trust checks (not deleted, not unverified Windows
    PowerShell without OSC, not active SSH/container/multiplexer descendant, not mid-command
    unsampled child process) before direct launch.
  - Exited sessions NEVER auto-launch: valid historical cwd returns ``cwd_confirm_required``
    so the UI prefills and requires explicit user confirmation; untrusted/invalid/missing/
    unauthorized cwd returns ``cwd_required`` for explicit directory selection (never silent
    fallback to ``~`` or ``workspace_root``).
"""

from __future__ import annotations

import ntpath
import os
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from .terminal_cwd import (
    has_child_processes,
    has_ssh_descendant,
    is_unc_path,
    make_owner_scope,
    validate_terminal_cwd,
)

SYSTEM_TERMINAL_CAPABILITY = "executor.terminal.system_app.v1"

_GUI_PROBE_CACHE_TTL_SEC = 10.0
_gui_probe_lock = threading.Lock()
_gui_probe_cache: Tuple[float, Optional[bool]] = (0.0, None)


def _has_control_chars(value: str) -> bool:
    return any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)


def _is_windows_device_path(value: str) -> bool:
    s = str(value or "")
    return s.startswith("\\\\?\\") or s.startswith("\\\\.\\") or s.startswith("//?/") or s.startswith("//./")


def _is_windows_local_drive_path(value: str) -> bool:
    s = str(value or "")
    return len(s) >= 3 and s[0].isalpha() and s[1] == ":" and s[2] in ("\\", "/")


def _normalize_windows_launch_dir(raw_path: str) -> Optional[str]:
    text = str(raw_path or "").strip()
    if not text or _has_control_chars(text) or is_unc_path(text) or _is_windows_device_path(text):
        return None
    if not _is_windows_local_drive_path(text):
        return None
    norm = ntpath.normpath(text.replace("/", "\\"))
    if len(norm) == 2 and norm[0].isalpha() and norm[1] == ":":
        norm = norm + "\\"
    if not _is_windows_local_drive_path(norm) or is_unc_path(norm) or _is_windows_device_path(norm):
        return None
    return norm


def _normalize_macos_launch_dir(raw_path: str) -> Optional[str]:
    text = str(raw_path or "").strip()
    if not text or _has_control_chars(text) or is_unc_path(text):
        return None
    if not text.startswith("/"):
        return None
    # Defense-in-depth: never hand macOS LaunchServices a .terminal / .command bundle
    # even if someone created a directory with that suffix.
    low = text.rstrip("/").lower()
    if low.endswith(".terminal") or low.endswith(".command"):
        return None
    return text


def _macos_terminal_app_exists() -> bool:
    for candidate in (
        "/System/Applications/Utilities/Terminal.app",
        "/Applications/Utilities/Terminal.app",
    ):
        if os.path.isdir(candidate):
            return True
    return False


def _macos_aqua_session_active(
    *,
    run_fn: Callable[..., Any] = subprocess.run,
) -> bool:
    launchctl = "/bin/launchctl"
    if not os.path.isfile(launchctl):
        return False
    try:
        res = run_fn(
            [launchctl, "managername"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            timeout=0.5,
            check=False,
        )
        return res.returncode == 0 and str(res.stdout or "").strip() == "Aqua"
    except Exception:
        return False


def _windows_interactive_session_active() -> bool:
    try:
        import ctypes

        sid = ctypes.c_uint32(0)
        ok = ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(), ctypes.byref(sid))
        return bool(ok) and int(sid.value) > 0
    except Exception:
        return False


def find_windows_powershell(
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    isfile_fn: Callable[[str], bool] = os.path.isfile,
    environ: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """Locate PowerShell on Windows: prefer pwsh (PS 7+), else Windows PowerShell."""
    for name in ("pwsh.exe", "pwsh", "powershell.exe", "powershell"):
        found = which_fn(name)
        if found:
            return found
    env = environ if environ is not None else os.environ
    sys_root = (env.get("SystemRoot") or r"C:\Windows").strip() or r"C:\Windows"
    default_ps = ntpath.join(sys_root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    if isfile_fn(default_ps):
        return default_ps
    return None


def find_windows_terminal(
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    exists_fn: Callable[[str], bool] = os.path.exists,
    environ: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """Locate Windows Terminal (wt.exe) via PATH or WindowsApps App Execution Alias."""
    for name in ("wt.exe", "wt"):
        found = which_fn(name)
        if found:
            return found
    env = environ if environ is not None else os.environ
    local_app_data = (env.get("LOCALAPPDATA") or "").strip()
    if local_app_data:
        alias = ntpath.join(local_app_data, "Microsoft", "WindowsApps", "wt.exe")
        try:
            if exists_fn(alias):
                return alias
        except OSError:
            pass
    return None


def _probe_system_terminal_available(
    *,
    platform_name: Optional[str] = None,
) -> bool:
    plat = (platform_name or sys.platform).lower()
    if plat == "darwin":
        if not (os.path.isfile("/usr/bin/open") and os.access("/usr/bin/open", os.X_OK)):
            return False
        if not _macos_terminal_app_exists():
            return False
        return _macos_aqua_session_active()
    if plat == "win32" or plat == "nt":
        if not _windows_interactive_session_active():
            return False
        return bool(find_windows_powershell())
    return False


def system_terminal_available(*, force: bool = False) -> bool:
    """Return True if this Core can launch a native macOS/Windows system terminal GUI app."""
    global _gui_probe_cache
    now = time.monotonic()
    with _gui_probe_lock:
        ts, cached = _gui_probe_cache
        if not force and cached is not None and (now - ts) < _GUI_PROBE_CACHE_TTL_SEC:
            return cached
    val = _probe_system_terminal_available()
    with _gui_probe_lock:
        _gui_probe_cache = (time.monotonic(), val)
    return val


def _clean_launch_env(base_env: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    env = dict(base_env if base_env is not None else os.environ)
    if getattr(sys, "frozen", False) and sys.platform == "darwin":
        try:
            from .pty_exec import sanitize_frozen_env

            sanitize_frozen_env(env)
        except Exception:
            pass
    return env


def open_system_terminal(
    cwd: str,
    *,
    platform_name: Optional[str] = None,
    run_fn: Callable[..., Any] = subprocess.run,
    popen_fn: Callable[..., Any] = subprocess.Popen,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    exists_fn: Callable[[str], bool] = os.path.exists,
    isfile_fn: Callable[[str], bool] = os.path.isfile,
    environ: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """Launch a fresh OS system terminal app in the already-validated directory ``cwd``."""
    plat = (platform_name or sys.platform).lower()
    env = _clean_launch_env(environ)

    if plat == "darwin":
        target = _normalize_macos_launch_dir(cwd)
        if not target:
            return {"ok": False, "code": "invalid_cwd", "error": "Invalid macOS working directory"}
        argv = ["/usr/bin/open", "-b", "com.apple.Terminal", target]
        try:
            res = run_fn(
                argv,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5.0,
                check=False,
            )
        except Exception as exc:
            return {"ok": False, "code": "launch_failed", "error": f"Failed to launch Terminal.app: {exc}"}
        if res.returncode != 0:
            detail = (str(res.stderr or "") or str(res.stdout or "")).strip() or f"open exited with code {res.returncode}"
            return {"ok": False, "code": "launch_failed", "error": f"Failed to launch Terminal.app: {detail}"}
        return {"ok": True, "launched": True, "cwd": target, "launcher": "macos_terminal", "new_terminal": True}

    if plat in ("win32", "nt"):
        target = _normalize_windows_launch_dir(cwd)
        if not target:
            return {"ok": False, "code": "invalid_cwd", "error": "Invalid Windows local working directory"}
        ps_exe = find_windows_powershell(which_fn=which_fn, isfile_fn=isfile_fn, environ=env)
        if not ps_exe:
            return {"ok": False, "code": "launch_failed", "error": "PowerShell executable not found on this Windows device"}

        wt_exe = find_windows_terminal(which_fn=which_fn, exists_fn=exists_fn, environ=env)
        wt_fallback_reason = ""
        if wt_exe:
            # Windows Terminal parses ';' as a subcommand delimiter even inside quotes.
            # If the target path or PowerShell path contains ';', bypass wt.exe cleanly and
            # launch PowerShell directly via CreateProcess lpCurrentDirectory (zero parser surface).
            if ";" in target or ";" in ps_exe:
                wt_fallback_reason = "semicolon_in_path"
            else:
                wt_argv = [wt_exe, "-w", "0", "new-tab", "-d", target, "--", ps_exe, "-NoLogo"]
                wt_flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
                try:
                    proc = popen_fn(
                        wt_argv,
                        cwd=target,
                        env=env,
                        stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        close_fds=True,
                        creationflags=wt_flags,
                    )
                    try:
                        rc = proc.wait(timeout=0.15)
                    except subprocess.TimeoutExpired:
                        rc = 0
                    if rc == 0:
                        return {
                            "ok": True,
                            "launched": True,
                            "cwd": target,
                            "launcher": "windows_terminal_powershell",
                            "new_terminal": True,
                        }
                    wt_fallback_reason = f"wt_exit_{rc}"
                except OSError as exc:
                    wt_fallback_reason = f"wt_oserror:{exc.__class__.__name__}"

        # Direct PowerShell fallback: must allocate a new visible console and MUST NOT redirect
        # stdin/stdout/stderr to DEVNULL/PIPE (otherwise PowerShell receives EOF and exits).
        ps_flags = getattr(subprocess, "CREATE_NEW_CONSOLE", 0x00000010) | getattr(
            subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200
        )
        try:
            popen_fn(
                [ps_exe, "-NoLogo"],
                cwd=target,
                env=env,
                stdin=None,
                stdout=None,
                stderr=None,
                close_fds=True,
                creationflags=ps_flags,
            )
        except Exception as exc:
            return {"ok": False, "code": "launch_failed", "error": f"Failed to launch PowerShell: {exc}"}
        out: Dict[str, Any] = {
            "ok": True,
            "launched": True,
            "cwd": target,
            "launcher": "windows_powershell_fallback" if wt_fallback_reason else "windows_powershell",
            "new_terminal": True,
        }
        if wt_fallback_reason:
            out["fallback_reason"] = wt_fallback_reason
        return out

    return {
        "ok": False,
        "code": "unsupported_environment",
        "error": "Opening system terminal app is only supported on macOS and Windows desktop sessions.",
    }


def _tombstone_access_denied(manager: Any, term_id: str, owner_scope: str) -> bool:
    try:
        with manager._lock:
            tomb = manager._tombstones.get(term_id)
        if tomb is not None and str(tomb.get("owner_scope") or "owner") != owner_scope:
            return True
    except Exception:
        pass
    return False


def inspect_terminal_cwd_for_system_app(
    manager: Any,
    term_id: str,
    *,
    shared_dispatch: bool = False,
    actor_user_id: str = "",
    has_ssh_fn: Callable[[int], bool] = has_ssh_descendant,
    has_children_fn: Callable[[int], bool] = has_child_processes,
) -> Dict[str, Any]:
    """Read-only inspection of a terminal's current/historical working directory.

    Never mutates terminal sessions, never injects PTY input, and never falls back silently.
    """
    tid = str(term_id or "").strip()
    if shared_dispatch and not str(actor_user_id or "").strip():
        return {
            "ok": False,
            "code": "access_denied",
            "alive": False,
            "cwd_status": "unauthorized",
            "last_cwd": "",
            "reason": "access_denied",
            "error": "无权访问该终端会话",
        }
    owner_scope = make_owner_scope(shared_dispatch=shared_dispatch, actor_user_id=actor_user_id)
    ws_root, allow_outside = manager._current_path_policy()

    if not tid:
        return {
            "ok": False,
            "code": "cwd_required",
            "alive": False,
            "cwd_status": "missing",
            "last_cwd": "",
            "reason": "missing_term_id",
            "error": "缺少终端标识，请选择工作目录以打开新的系统终端应用",
        }

    sess, denied = manager._get_live_for_scope(tid, owner_scope)
    if denied:
        return {
            "ok": False,
            "code": "access_denied",
            "alive": False,
            "cwd_status": "unauthorized",
            "last_cwd": "",
            "reason": "access_denied",
            "error": "无权访问该终端会话",
        }

    if sess is not None:
        # Refresh live kernel/PEB cwd synchronously before judging trustworthiness.
        try:
            manager._sample_session_cwd(sess)
        except Exception:
            pass

        with sess.lock:
            cur_cwd = str(sess.cwd or "").strip()
            init_cwd = str(sess.initial_cwd or "").strip()
            cwd_source = str(sess.cwd_source or "")
            cwd_reliable = bool(sess.cwd_reliable)
            submit_seq = int(sess.input_submit_seq or 0)
            sampled_seq = int(sess.sampled_after_submit_seq or 0)
            pid = int(sess.pid or 0)
            conpty = sess.conpty

        probe_pid = pid
        if conpty is not None and hasattr(conpty, "shell_pid"):
            try:
                spid = conpty.shell_pid()
                if spid:
                    probe_pid = int(spid)
            except Exception:
                pass

        def _safe_valid_hint(candidate: str) -> str:
            if not candidate:
                return ""
            st, res = validate_terminal_cwd(
                candidate,
                workspace_root=ws_root,
                allow_outside=allow_outside,
                shared_dispatch=shared_dispatch,
            )
            return res if st == "valid" else ""

        if probe_pid > 0 and has_ssh_fn(probe_pid):
            return {
                "ok": False,
                "code": "cwd_required",
                "alive": True,
                "cwd_status": "unverified",
                "last_cwd": _safe_valid_hint(cur_cwd),
                "reason": "remote_or_nested_session",
                "error": "检测到终端内正在运行 SSH/容器/复用器会话，无法可靠确认当前目录，请确认或选择本机目录以打开新的系统终端应用",
            }

        if cwd_source == "deleted":
            if shared_dispatch:
                st_del, _ = validate_terminal_cwd(
                    cur_cwd,
                    workspace_root=ws_root,
                    allow_outside=False,
                    shared_dispatch=True,
                )
                if st_del == "unauthorized":
                    return {
                        "ok": False,
                        "code": "cwd_required",
                        "alive": True,
                        "cwd_status": "unauthorized",
                        "last_cwd": "",
                        "reason": "unauthorized",
                        "error": "终端当前所在目录超出授权路径范围，请在授权范围内选择工作目录",
                    }
                return {
                    "ok": False,
                    "code": "cwd_required",
                    "alive": True,
                    "cwd_status": "invalid",
                    "last_cwd": "",
                    "reason": "deleted",
                    "error": "终端当前所在目录已被删除，请选择有效工作目录以打开新的系统终端应用",
                }
            if not allow_outside and ws_root is not None:
                st_del, _ = validate_terminal_cwd(
                    cur_cwd,
                    workspace_root=ws_root,
                    allow_outside=False,
                    shared_dispatch=False,
                )
                if st_del == "unauthorized":
                    return {
                        "ok": False,
                        "code": "cwd_required",
                        "alive": True,
                        "cwd_status": "unauthorized",
                        "last_cwd": "",
                        "reason": "unauthorized",
                        "error": "终端当前所在目录超出授权路径范围，请在授权范围内选择工作目录",
                    }
            return {
                "ok": False,
                "code": "cwd_required",
                "alive": True,
                "cwd_status": "invalid",
                "last_cwd": cur_cwd,
                "reason": "deleted",
                "error": "终端当前所在目录已被删除，请选择有效工作目录以打开新的系统终端应用",
            }

        if not cwd_reliable:
            hint_cand = init_cwd if cwd_source == "unverified_win_ps" else cur_cwd
            return {
                "ok": False,
                "code": "cwd_required",
                "alive": True,
                "cwd_status": "unverified",
                "last_cwd": _safe_valid_hint(hint_cand),
                "reason": cwd_source or "unverified",
                "error": "无法可靠确认该终端当前的实时目录，请手动确认或选择工作目录以打开新的系统终端应用",
            }

        if submit_seq > sampled_seq and probe_pid > 0 and has_children_fn(probe_pid):
            return {
                "ok": False,
                "code": "cwd_required",
                "alive": True,
                "cwd_status": "unverified",
                "last_cwd": _safe_valid_hint(cur_cwd),
                "reason": "foreground_command_running",
                "error": "终端正在执行前台命令，无法可靠确认当前目录，请手动确认或选择工作目录以打开新的系统终端应用",
            }

        status, resolved = validate_terminal_cwd(
            cur_cwd,
            workspace_root=ws_root,
            allow_outside=allow_outside,
            shared_dispatch=shared_dispatch,
        )
        if status == "valid" and resolved:
            return {
                "ok": True,
                "alive": True,
                "cwd_status": "valid",
                "cwd": resolved,
                "last_cwd": resolved,
                "reason": "live_verified",
            }
        if status == "unauthorized":
            return {
                "ok": False,
                "code": "cwd_required",
                "alive": True,
                "cwd_status": "unauthorized",
                "last_cwd": "",
                "reason": "unauthorized",
                "error": "终端当前所在目录超出当前执行端授权路径范围，请在授权范围内选择工作目录",
            }
        return {
            "ok": False,
            "code": "cwd_required",
            "alive": True,
            "cwd_status": status,
            "last_cwd": "" if shared_dispatch else cur_cwd,
            "reason": status,
            "error": "终端当前工作目录不可用，请重新选择工作目录以打开新的系统终端应用",
        }

    # Not live: check tombstone scope first to avoid cross-scope disclosure.
    if _tombstone_access_denied(manager, tid, owner_scope):
        return {
            "ok": False,
            "code": "access_denied",
            "alive": False,
            "cwd_status": "unauthorized",
            "last_cwd": "",
            "reason": "access_denied",
            "error": "无权访问该终端会话",
        }

    info = manager._inspect_reactivation_cwd(
        tid, shared_dispatch=shared_dispatch, actor_user_id=actor_user_id
    )
    cwd_status = str(info.get("cwd_status") or "missing")
    last_cwd = str(info.get("last_cwd") or "")
    resolved_hist = str(info.get("resolved_cwd") or "")

    # Exited terminal with valid historical cwd: MUST require user confirmation (prefill allowed),
    # never silently launch and never treat as resuming the exited session.
    if cwd_status == "valid" and resolved_hist:
        return {
            "ok": False,
            "code": "cwd_confirm_required",
            "alive": False,
            "cwd_status": "valid",
            "last_cwd": resolved_hist,
            "reason": "session_exited",
            "error": "该终端会话已结束，请确认历史目录后打开新的系统终端应用（不会恢复原进程或旧会话）",
        }

    return {
        "ok": False,
        "code": "cwd_required",
        "alive": False,
        "cwd_status": cwd_status,
        "last_cwd": last_cwd,
        "reason": f"session_exited_{cwd_status}",
        "error": "该终端会话已结束且无法自动确认工作目录，请选择工作目录以打开新的系统终端应用",
    }


def open_terminal_in_system_app(
    manager: Any,
    *,
    term_id: str,
    explicit_cwd: str = "",
    shared_dispatch: bool = False,
    actor_user_id: str = "",
    available_fn: Callable[[], bool] = system_terminal_available,
    launch_fn: Callable[[str], Dict[str, Any]] = open_system_terminal,
    has_ssh_fn: Callable[[int], bool] = has_ssh_descendant,
    has_children_fn: Callable[[int], bool] = has_child_processes,
) -> Dict[str, Any]:
    """Tool entrypoint: verify availability, scope, and cwd, then launch the OS terminal app."""
    if not available_fn():
        return {
            "ok": False,
            "code": "unsupported_environment",
            "error": "当前设备不支持打开系统终端应用（仅支持具备桌面会话的 macOS / Windows 设备）",
        }

    tid = str(term_id or "").strip()
    if shared_dispatch and not str(actor_user_id or "").strip():
        return {
            "ok": False,
            "code": "access_denied",
            "error": "无权访问该终端会话",
        }
    owner_scope = make_owner_scope(shared_dispatch=shared_dispatch, actor_user_id=actor_user_id)
    if tid:
        _, denied = manager._get_live_for_scope(tid, owner_scope)
        if denied or _tombstone_access_denied(manager, tid, owner_scope):
            return {
                "ok": False,
                "code": "access_denied",
                "error": "无权访问该终端会话",
            }

    chosen = str(explicit_cwd or "").strip()
    if chosen:
        ws_root, allow_outside = manager._current_path_policy()
        status, resolved = validate_terminal_cwd(
            chosen,
            workspace_root=ws_root,
            allow_outside=allow_outside,
            shared_dispatch=shared_dispatch,
        )
        if status != "valid" or not resolved:
            return {
                "ok": False,
                "code": "cwd_required",
                "cwd_status": status,
                "last_cwd": "" if (shared_dispatch or status == "unauthorized") else chosen,
                "error": (
                    "所选工作目录超出当前执行端授权路径范围，请在授权范围内选择工作目录"
                    if status == "unauthorized"
                    else "所选工作目录不存在或无法访问，请重新选择有效目录"
                ),
            }
        return launch_fn(resolved)

    inspected = inspect_terminal_cwd_for_system_app(
        manager,
        tid,
        shared_dispatch=shared_dispatch,
        actor_user_id=actor_user_id,
        has_ssh_fn=has_ssh_fn,
        has_children_fn=has_children_fn,
    )
    if not inspected.get("ok"):
        return inspected
    return launch_fn(str(inspected["cwd"]))
