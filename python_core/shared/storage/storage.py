"""Session and app config persistence."""

from __future__ import annotations

import json
import os
import platform
import socket
import stat
import tempfile
import threading
import uuid
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from ..config import (
    DEFAULT_ALLOWED_COMMANDS,
    DEFAULT_WORKSPACE_ROOT,
    normalize_allowed_commands,
    normalize_workspace_root_for_platform,
)


@dataclass
class Session:
    user_id: str
    access_token: str
    server_base_url: str
    device_id: str
    # Phase 1+: 本机主密钥 K_user（base64 32B）。chat_v2 加密 conv 时用它派生 K_conv。
    # 跟 renderer 的 localStorage 'flops_kUser' 等价 —— 两边都是 client-side；
    # python_core 直接持有避免每次 chat 都得 IPC 问一遍 renderer。
    k_user_base64: str = ""

    def to_dict(self) -> Dict[str, str]:
        d = {
            "user_id": self.user_id,
            "access_token": self.access_token,
            "server_base_url": self.server_base_url,
            "device_id": self.device_id,
        }
        if self.k_user_base64:
            d["k_user_base64"] = self.k_user_base64
        return d


class SessionStore:
    def __init__(self, session_file: Path, *, retain_signed_out: bool = False) -> None:
        self._file = session_file
        self._retain_signed_out = retain_signed_out
        self._lock = threading.Lock()
        self._lock_file = session_file.with_name(session_file.name + ".lock")

    @contextmanager
    def _transaction(self):
        with self._lock:
            self._file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
            fd = os.open(self._lock_file, flags, 0o600)
            with os.fdopen(fd, "r+b", buffering=0) as lock:
                if not stat.S_ISREG(os.fstat(fd).st_mode):
                    raise OSError("The session lock is not a regular file.")
                if os.name == "nt":
                    import msvcrt

                    # Lock beyond the fixed-size generation marker so the
                    # marker remains readable and writable on this handle.
                    lock.seek(64)
                    msvcrt.locking(fd, msvcrt.LK_LOCK, 1)
                    lock.seek(0)
                else:
                    import fcntl

                    fcntl.flock(fd, fcntl.LOCK_EX)
                # The sidecar stays in place. Closing the handle releases the
                # OS lock even if a process crashes before leaving this block.
                yield lock

    @staticmethod
    def _read_session(path: Path) -> Optional[Session]:
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if payload is None:
            return None
        return Session(
            user_id=payload["user_id"],
            access_token=payload["access_token"],
            server_base_url=payload["server_base_url"],
            device_id=payload.get("device_id", ""),
            k_user_base64=payload.get("k_user_base64", ""),
        )

    @staticmethod
    def _new_generation(lock) -> bytes:
        generation = uuid.uuid4().hex.encode("ascii")
        lock.seek(0)
        if lock.write(generation) != len(generation):
            raise OSError("Could not record the session generation.")
        os.fsync(lock.fileno())
        return generation

    @contextmanager
    def locked_snapshot(self):
        """Keep login/logout serialized with a short, local authorized commit."""
        with self._transaction() as lock:
            generation = lock.read(32)
            if len(generation) != 32:
                generation = self._new_generation(lock)
            yield self._read_session(self._file), generation

    def load(self) -> Optional[Session]:
        with self._transaction():
            return self._read_session(self._file)

    def migrate_from(self, legacy_file: Path) -> None:
        """Import once into a distinct file. Older Core processes own the legacy file."""
        with self._transaction():
            if not self._file.exists():
                try:
                    session = self._read_session(legacy_file)
                except (ValueError, KeyError, TypeError):
                    # An invalid legacy file must not prevent a new login.
                    session = None
                self._write_session(session)

    def _write_session(self, session: Optional[Session]) -> None:
        payload = session.to_dict() if session is not None else None
        tmp = None
        try:
            with tempfile.NamedTemporaryFile(dir=self._file.parent, mode="w", encoding="utf-8",
                                             prefix=".session-", delete=False) as stream:
                tmp = Path(stream.name)
                json.dump(payload, stream, ensure_ascii=True, indent=2)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self._file)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)

    def save(self, session: Session) -> None:
        with self._transaction() as lock:
            try:
                before = self._read_session(self._file)
            except (ValueError, KeyError, TypeError):
                before = None
            if (before is None or (before.user_id, str(before.server_base_url).rstrip("/"), before.access_token) !=
                    (session.user_id, session.server_base_url.rstrip("/"), session.access_token)):
                self._new_generation(lock)
            self._write_session(session)

    def clear(self) -> None:
        with self._transaction() as lock:
            if self._file.exists():
                self._new_generation(lock)
                if self._retain_signed_out:
                    # Presence distinguishes a logout from a profile that has
                    # never imported its legacy session.
                    self._write_session(None)
                else:
                    self._file.unlink()


class AppConfigStore:
    def __init__(self, config_file: Path) -> None:
        self._file = config_file
        self._lock = threading.Lock()

    def load(self) -> Dict[str, Any]:
        with self._lock:
            if not self._file.exists():
                payload = {
                    "workspace_root": DEFAULT_WORKSPACE_ROOT,
                    "allow_paths_outside_workspace": False,
                    "device_id": f"dev_{uuid.uuid4().hex}",
                    "device_name": f"{platform.system()}-{socket.gethostname()}",
                    "allowed_commands": list(DEFAULT_ALLOWED_COMMANDS),
                }
                self._file.parent.mkdir(parents=True, exist_ok=True)
                self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
                return payload
            payload = json.loads(self._file.read_text(encoding="utf-8"))
            workspace_root = normalize_workspace_root_for_platform(payload.get("workspace_root"))
            allow_paths_outside_workspace = bool(payload.get("allow_paths_outside_workspace", False))
            device_id = str(payload.get("device_id") or "")
            device_name = str(payload.get("device_name") or f"{platform.system()}-{socket.gethostname()}")
            allowed_commands = normalize_allowed_commands(payload.get("allowed_commands"))
            if not device_id:
                device_id = f"dev_{uuid.uuid4().hex}"
                payload["device_id"] = device_id
                payload["device_name"] = device_name
                payload["workspace_root"] = workspace_root
                payload["allow_paths_outside_workspace"] = allow_paths_outside_workspace
                payload["allowed_commands"] = allowed_commands
                payload.pop("sensitive_command_rules", None)
                self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
            return {
                "workspace_root": workspace_root,
                "allow_paths_outside_workspace": allow_paths_outside_workspace,
                "device_id": device_id,
                "device_name": device_name,
                "allowed_commands": allowed_commands,
            }

    def save(self, config_data: Dict[str, Any]) -> Dict[str, Any]:
        current = self.load()
        workspace_root = normalize_workspace_root_for_platform(config_data.get("workspace_root"))
        allow_paths_outside_workspace = bool(
            config_data.get("allow_paths_outside_workspace", current.get("allow_paths_outside_workspace", False))
        )
        payload = {
            "workspace_root": workspace_root,
            "allow_paths_outside_workspace": allow_paths_outside_workspace,
            "device_id": str(config_data.get("device_id") or current.get("device_id")),
            "device_name": str(config_data.get("device_name") or current.get("device_name")),
            "allowed_commands": normalize_allowed_commands(
                config_data.get("allowed_commands", current.get("allowed_commands"))
            ),
        }
        with self._lock:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
        return payload
