"""Conservative update of the one AGY setting Flops owns for a new session."""
from __future__ import annotations

from contextlib import contextmanager
import json
import logging
import os
from pathlib import Path
import stat
import tempfile
import threading
from typing import Any

FILENAME = "settings.json"
_VALUE = "send-immediately"
_locks_guard = threading.Lock()
_locks: dict[str, threading.Lock] = {}


class AgySettingsError(ValueError):
    """A safe, content-free failure while preparing AGY settings."""


def settings_path(home: Path | None = None) -> Path:
    return (home or Path.home()) / ".gemini" / "antigravity-cli" / FILENAME


def _thread_lock(path: Path) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(str(path), threading.Lock())


@contextmanager
def _advisory_lock(parent: Path):
    """Coordinate Flops writers across local processes on POSIX systems."""
    fd = -1
    try:
        fd = os.open(parent / ".flops-agy-settings.lock", os.O_CREAT | os.O_RDWR, 0o600)
        if os.name != "nt":
            import fcntl
            fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    except OSError as exc:
        raise AgySettingsError("AGY settings lock cannot be acquired") from exc
    finally:
        if fd >= 0:
            try:
                if os.name != "nt":
                    import fcntl
                    fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                try: os.close(fd)
                except OSError: pass


def _load(path: Path) -> tuple[dict[str, Any], bytes | None, int | None]:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return {}, None, None
    except OSError as exc:
        raise AgySettingsError("AGY settings cannot be inspected") from exc
    if stat.S_ISLNK(info.st_mode):
        raise AgySettingsError("AGY settings must not be a symbolic link")
    try:
        raw = path.read_bytes()
        parsed = json.loads(raw.decode("utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise AgySettingsError("AGY settings are unreadable or invalid JSON") from exc
    if not isinstance(parsed, dict):
        raise AgySettingsError("AGY settings must be a JSON object")
    return parsed, raw, stat.S_IMODE(info.st_mode)


def _same_snapshot(path: Path, before: bytes | None) -> bool:
    try:
        if before is None:
            return not path.exists()
        return path.is_file() and path.read_bytes() == before
    except OSError:
        return False


_DACL_AUTO_INHERIT_REQ = 0x0100
_DACL_AUTO_INHERITED = 0x0400
_DACL_PROTECTED = 0x1000
_DACL_INHERITANCE = _DACL_AUTO_INHERIT_REQ | _DACL_AUTO_INHERITED | _DACL_PROTECTED


def _same_windows_dacl(source, replacement):
    old_owner, old_aces, old_control = source
    new_owner, new_aces, new_control = replacement
    mask = _DACL_INHERITANCE
    if old_control & _DACL_PROTECTED and new_control & _DACL_PROTECTED:
        # AI can describe how a protected file's DACL was formed. Protection
        # controls propagation, and the full ACE sequence must still match.
        mask &= ~_DACL_AUTO_INHERITED
    return (old_owner == new_owner and old_aces == new_aces
            and (old_control & mask) == (new_control & mask))


def _verify_windows_dacl(source, replacement):
    if not _same_windows_dacl(source, replacement):
        raise OSError("Windows could not preserve the settings file's access rules")
    original_ai, replacement_ai = (bool(snapshot[2] & _DACL_AUTO_INHERITED)
                                   for snapshot in (source, replacement))
    if original_ai != replacement_ai:
        logging.getLogger(__name__).info(
            "Protected settings DACL auto-inherited flag changed from %s to %s; "
            "owner, ordered ACEs and inheritance protection match",
            original_ai, replacement_ai,
        )


def _copy_windows_dacl(source: Path, target: str) -> None:
    """Apply and verify the existing file's access rules before writing content."""
    import ctypes
    from ctypes import wintypes

    advapi = ctypes.WinDLL("advapi32", use_last_error=True)

    def bind(name, result, *args):
        fn = getattr(advapi, name)
        fn.argtypes = args
        fn.restype = result
        return fn

    lpvoid, dword, boolean = wintypes.LPVOID, wintypes.DWORD, wintypes.BOOL
    pdword, ppvoid = ctypes.POINTER(dword), ctypes.POINTER(lpvoid)
    get_sd = bind("GetFileSecurityW", boolean, wintypes.LPCWSTR, dword, lpvoid, dword, pdword)
    get_control = bind("GetSecurityDescriptorControl", boolean, lpvoid, ctypes.POINTER(wintypes.WORD), pdword)
    get_owner = bind("GetSecurityDescriptorOwner", boolean, lpvoid, ppvoid, ctypes.POINTER(boolean))
    get_dacl = bind("GetSecurityDescriptorDacl", boolean, lpvoid, ctypes.POINTER(boolean), ppvoid,
                    ctypes.POINTER(boolean))
    sid_size = bind("GetLengthSid", dword, lpvoid)
    acl_info = bind("GetAclInformation", boolean, lpvoid, lpvoid, dword, ctypes.c_int)
    get_ace = bind("GetAce", boolean, lpvoid, dword, ppvoid)
    set_sd = bind("SetFileSecurityW", boolean, wintypes.LPCWSTR, dword, lpvoid)
    set_named = bind("SetNamedSecurityInfoW", dword, wintypes.LPCWSTR, ctypes.c_int, dword,
                     lpvoid, lpvoid, lpvoid, lpvoid)
    owner, dacl = 0x1, 0x4

    def require(ok):
        if not ok:
            raise ctypes.WinError(ctypes.get_last_error())

    def read(path):
        needed = dword()
        get_sd(path, owner | dacl, None, 0, ctypes.byref(needed))
        require(needed.value)
        descriptor = ctypes.create_string_buffer(needed.value)
        require(get_sd(path, owner | dacl, descriptor, len(descriptor), ctypes.byref(needed)))
        sid, acl = lpvoid(), lpvoid()
        present, defaulted = boolean(), boolean()
        control, revision = wintypes.WORD(), dword()
        require(get_owner(descriptor, ctypes.byref(sid), ctypes.byref(defaulted)))
        require(get_dacl(descriptor, ctypes.byref(present), ctypes.byref(acl), ctypes.byref(defaulted)))
        require(get_control(descriptor, ctypes.byref(control), ctypes.byref(revision)))
        if not sid or not present.value or not acl:
            raise OSError("Cannot copy a file security descriptor with missing owner or null DACL")
        sizes = (dword * 3)()  # ACL_SIZE_INFORMATION: AceCount, AclBytesInUse, AclBytesFree.
        require(acl_info(acl, sizes, ctypes.sizeof(sizes), 2))  # AclSizeInformation.
        entries = []
        for index in range(sizes[0]):
            ace = lpvoid()
            require(get_ace(acl, index, ctypes.byref(ace)))
            size = wintypes.WORD.from_address(ace.value + 2).value  # ACE_HEADER.AceSize.
            entries.append(ctypes.string_at(ace, size))
        snapshot = (ctypes.string_at(sid, sid_size(sid)), tuple(entries), control.value)
        return descriptor, acl, snapshot

    descriptor, acl, original = read(str(source))
    _, _, current = read(target)
    if original[0] != current[0]:
        raise OSError("Settings file owner cannot be preserved")
    if not _same_windows_dacl(original, current):
        if original[2] & _DACL_PROTECTED:
            require(set_sd(target, dacl | 0x80000000, descriptor))  # PROTECTED_DACL_SECURITY_INFORMATION.
        else:
            # Let Windows calculate inheritance from the real parent directory.
            # If it produces different ACEs or inheritance state, abort the save.
            status = set_named(target, 1, dacl | 0x20000000, None, None, acl, None)
            if status:
                raise ctypes.WinError(status)
        _, _, current = read(target)
    _verify_windows_dacl(original, current)


def ensure_new_session_send_immediately(home: Path | None = None, *, retries: int = 3) -> bool:
    """Set only top-level ``queuedMessages`` before a *new* AGY session starts.

    Returns whether the file contents changed. On POSIX, existing modes are
    retained and a missing file is created as 0600. On Windows, existing DACLs
    are copied when the owner matches; new files inherit the directory ACL.
    The lock is a
    best-effort Flops-local lock plus atomic replace. AGY or another editor
    need not honor it, so an external write immediately after the final
    snapshot check can still race; we never overwrite malformed input.
    """
    path = settings_path(home)
    parent = path.parent
    try:
        parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    except OSError as exc:
        raise AgySettingsError("AGY settings directory cannot be prepared") from exc
    with _thread_lock(path), _advisory_lock(parent):
        for _attempt in range(max(1, retries)):
            data, before, mode = _load(path)
            if data.get("queuedMessages") == _VALUE:
                return False
            next_data = dict(data)
            next_data["queuedMessages"] = _VALUE
            rendered = (json.dumps(next_data, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            # A second read catches a non-cooperating writer before replace.
            if not _same_snapshot(path, before):
                continue
            fd = -1
            tmp_name = ""
            try:
                fd, tmp_name = tempfile.mkstemp(prefix=".flops-agy-settings-", dir=parent)
                # Windows has no fchmod; preserve the existing DACL before writing.
                if os.name == "nt":
                    if before is not None:
                        _copy_windows_dacl(path, tmp_name)
                else:
                    os.fchmod(fd, mode if mode is not None else 0o600)
                with os.fdopen(fd, "wb", closefd=True) as handle:
                    fd = -1
                    handle.write(rendered)
                    handle.flush()
                    os.fsync(handle.fileno())
                if not _same_snapshot(path, before):
                    try: os.unlink(tmp_name)
                    except OSError: pass
                    continue
                os.replace(tmp_name, path)
                return True
            except OSError as exc:
                raise AgySettingsError("AGY settings cannot be safely updated") from exc
            finally:
                if fd >= 0:
                    try: os.close(fd)
                    except OSError: pass
                if tmp_name:
                    try:
                        if os.path.exists(tmp_name): os.unlink(tmp_name)
                    except OSError: pass
    raise AgySettingsError("AGY settings changed concurrently; no update was applied")
