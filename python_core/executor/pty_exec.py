#!/usr/bin/env python3
"""Minimal single-threaded POSIX PTY exec trampoline.

Invoked from a multi-threaded parent via pure-C ``subprocess.Popen(...,
start_new_session=True, close_fds=True, pass_fds=(ready_w,))`` (no ``preexec_fn``
and no ``pty.fork()`` in the multi-threaded parent).

Inside this fresh single-threaded process we:
1. Ensure we are a session leader (``setsid`` if not already done by parent).
2. Open the PTY slave path (``O_RDWR``, without ``O_NOCTTY``) and explicitly
   acquire the controlling terminal via ``ioctl(fd, TIOCSCTTY, 0)`` (required
   on BSD/macOS and guarantees ctty on Linux).
3. Bind ``fd`` onto stdin/stdout/stderr (0/1/2) and close the extra descriptor.
4. Restore default POSIX signal dispositions for interactive job control.
5. Mark ``ready_w`` as ``FD_CLOEXEC`` so the parent unblocks with EOF at the
   exact moment ``os.execv`` succeeds (or receives an error message if exec fails).
6. In frozen PyInstaller builds, undo PyInstaller's loader env overrides
   (``LD_LIBRARY_PATH`` / ``DYLD_LIBRARY_PATH`` / ``DYLD_FRAMEWORK_PATH`` /
   ``_MEIPASS`` / ``_MEIPASS2``) before ``execv`` while faithfully preserving
   the user's native original state (unset vs empty ``""`` vs custom value).

No third-party or ``python_core`` imports: works identically both when run as a
standalone script (``python3 -I pty_exec.py ...``) and when dispatched from the
frozen PyInstaller ``flops-core`` binary (``flops-core --pty-exec ...``).
"""

from __future__ import annotations

import os
import signal
import sys
from typing import List, MutableMapping, Optional

_FROZEN_LOADER_VARS = (
    "LD_LIBRARY_PATH",
    "DYLD_LIBRARY_PATH",
    "DYLD_FRAMEWORK_PATH",
)


def _strip_meipass_segments(raw_val: str, meipass_norms: set[str]) -> Optional[str]:
    """Remove ONLY path entries equal to PyInstaller's ``_MEIPASS`` directory.

    Returns ``None`` if all entries were PyInstaller's own ``_MEIPASS`` segments
    (meaning the variable had no user entries), otherwise the remaining joined
    value preserving user ordering.
    """
    if not meipass_norms:
        return raw_val
    kept: List[str] = []
    removed_any = False
    for seg in raw_val.split(os.pathsep):
        if not seg:
            kept.append(seg)
            continue
        norm = os.path.normpath(seg)
        try:
            real = os.path.realpath(seg)
        except OSError:
            real = norm
        if norm in meipass_norms or real in meipass_norms:
            removed_any = True
            continue
        kept.append(seg)
    if not removed_any:
        return raw_val
    # Filter empty placeholders left behind only if nothing else remained
    if not any(kept):
        return None
    return os.pathsep.join(kept)


def sanitize_frozen_env(
    env: MutableMapping[str, str],
    *,
    meipass: Optional[str] = None,
    frozen: Optional[bool] = None,
) -> None:
    """Restore native loader env vars in-place when running inside frozen PyInstaller.

    Handles all three original user states without clobbering user values:
    - Original var was **unset** (PyInstaller did NOT create ``*_ORIG``): strips
      only ``_MEIPASS`` segments and deletes the var if nothing remains.
    - Original var was **empty string ``""``** (PyInstaller set ``*_ORIG=""``):
      pops ``*_ORIG`` and restores ``env[var] = ""``.
    - Original var had a **user value** (PyInstaller set ``*_ORIG="/u/lib"``):
      pops ``*_ORIG`` and restores ``env[var] = "/u/lib"``.
    """
    is_frozen = bool(getattr(sys, "frozen", False)) if frozen is None else bool(frozen)
    if not is_frozen:
        return

    raw_meipass = meipass if meipass is not None else getattr(sys, "_MEIPASS", None)
    meipass_norms: set[str] = set()
    if raw_meipass:
        mp = str(raw_meipass)
        meipass_norms.add(os.path.normpath(mp))
        try:
            meipass_norms.add(os.path.realpath(mp))
        except OSError:
            pass

    for var in _FROZEN_LOADER_VARS:
        orig_key = f"{var}_ORIG"
        if orig_key in env:
            orig_val = env.pop(orig_key)
            if orig_val == "":
                # Preserve explicit empty string (distinct from unset).
                env[var] = ""
            else:
                cleaned = _strip_meipass_segments(orig_val, meipass_norms)
                if cleaned is None:
                    env.pop(var, None)
                else:
                    env[var] = cleaned
        elif var in env:
            cur_val = env[var]
            if cur_val == "":
                # Explicitly empty value with no _MEIPASS injected -> preserve "".
                continue
            cleaned = _strip_meipass_segments(cur_val, meipass_norms)
            if cleaned is None:
                env.pop(var, None)
            else:
                env[var] = cleaned

    for var in ("_MEIPASS", "_MEIPASS2"):
        env.pop(var, None)


def _write_error(ready_w: Optional[int], msg: str) -> None:
    if ready_w is None or ready_w < 0:
        return
    try:
        os.write(ready_w, msg.encode("utf-8", errors="replace")[:4000])
    except OSError:
        pass


def _reset_signals() -> None:
    for sig_name in ("SIGPIPE", "SIGINT", "SIGQUIT", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGCHLD"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, signal.SIG_DFL)
            except (OSError, ValueError):
                pass


def main(argv: Optional[List[str]] = None) -> int:
    if os.name != "posix":
        raise RuntimeError("pty_exec is only supported on POSIX")
    import fcntl
    import termios

    args = list(sys.argv[1:] if argv is None else argv)
    ready_w: Optional[int] = None
    try:
        if "--" not in args:
            raise ValueError("usage: pty_exec <slave_path> <ready_fd> -- <cmd> [args...]")
        sep = args.index("--")
        header = args[:sep]
        target_argv = args[sep + 1 :]
        if len(header) != 2 or not target_argv or not target_argv[0]:
            raise ValueError("invalid pty_exec arguments")
        slave_path = header[0]
        ready_w = int(header[1])
        if 0 <= ready_w <= 2:
            # Keep readiness pipe out of stdin/stdout/stderr before dup2(slave_fd, 0/1/2).
            moved = fcntl.fcntl(ready_w, fcntl.F_DUPFD_CLOEXEC, 3)
            os.close(ready_w)
            ready_w = moved
        elif ready_w > 2:
            # Ensure ready_w closes automatically upon successful execv -> EOF to parent.
            os.set_inheritable(ready_w, False)

        # Ensure session leadership (start_new_session=True in parent already called setsid();
        # PermissionError/EPERM is expected when already a process group/session leader).
        try:
            os.setsid()
        except PermissionError:
            pass

        slave_fd = os.open(slave_path, os.O_RDWR)
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError as exc:
            os.close(slave_fd)
            raise OSError(f"TIOCSCTTY failed on {slave_path}: {exc}") from exc

        for target_fd in (0, 1, 2):
            if slave_fd != target_fd:
                os.dup2(slave_fd, target_fd)
        if slave_fd > 2:
            os.close(slave_fd)

        _reset_signals()
        sanitize_frozen_env(os.environ)
        os.execv(target_argv[0], target_argv)
    except BaseException as exc:
        _write_error(ready_w, f"{type(exc).__name__}: {exc}")
        os._exit(127)
    return 127


if __name__ == "__main__":
    raise SystemExit(main())
