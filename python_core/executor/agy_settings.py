"""Conservative update of the one AGY setting Flops owns for a new session."""
from __future__ import annotations

from contextlib import contextmanager
import json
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


def ensure_new_session_send_immediately(home: Path | None = None, *, retries: int = 3) -> bool:
    """Set only top-level ``queuedMessages`` before a *new* AGY session starts.

    Returns whether the file contents changed. Existing fields and the existing
    mode are retained; a missing file is created as mode 0600. The lock is a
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
