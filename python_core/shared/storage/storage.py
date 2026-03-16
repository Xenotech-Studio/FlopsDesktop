"""Session and app config persistence."""

from __future__ import annotations

import json
import platform
import socket
import threading
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Optional

from ..config import (
    DEFAULT_ALLOWED_COMMANDS,
    DEFAULT_SENSITIVE_COMMAND_RULES,
    DEFAULT_WORKSPACE_ROOT,
    normalize_allowed_commands,
    normalize_sensitive_rules,
    normalize_workspace_root_for_platform,
)


@dataclass
class Session:
    user_id: str
    access_token: str
    server_base_url: str
    device_id: str

    def to_dict(self) -> Dict[str, str]:
        return {
            "user_id": self.user_id,
            "access_token": self.access_token,
            "server_base_url": self.server_base_url,
            "device_id": self.device_id,
        }


class SessionStore:
    def __init__(self, session_file: Path) -> None:
        self._file = session_file
        self._lock = threading.Lock()

    def load(self) -> Optional[Session]:
        with self._lock:
            if not self._file.exists():
                return None
            payload = json.loads(self._file.read_text(encoding="utf-8"))
            return Session(
                user_id=payload["user_id"],
                access_token=payload["access_token"],
                server_base_url=payload["server_base_url"],
                device_id=payload.get("device_id", ""),
            )

    def save(self, session: Session) -> None:
        with self._lock:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            self._file.write_text(
                json.dumps(session.to_dict(), ensure_ascii=True, indent=2),
                encoding="utf-8",
            )

    def clear(self) -> None:
        with self._lock:
            if self._file.exists():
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
                    "sensitive_command_rules": [dict(item) for item in DEFAULT_SENSITIVE_COMMAND_RULES],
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
            sensitive_command_rules = normalize_sensitive_rules(payload.get("sensitive_command_rules"))
            if not device_id:
                device_id = f"dev_{uuid.uuid4().hex}"
                payload["device_id"] = device_id
                payload["device_name"] = device_name
                payload["workspace_root"] = workspace_root
                payload["allow_paths_outside_workspace"] = allow_paths_outside_workspace
                payload["allowed_commands"] = allowed_commands
                payload["sensitive_command_rules"] = sensitive_command_rules
                self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
            return {
                "workspace_root": workspace_root,
                "allow_paths_outside_workspace": allow_paths_outside_workspace,
                "device_id": device_id,
                "device_name": device_name,
                "allowed_commands": allowed_commands,
                "sensitive_command_rules": sensitive_command_rules,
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
            "sensitive_command_rules": normalize_sensitive_rules(
                config_data.get("sensitive_command_rules", current.get("sensitive_command_rules"))
            ),
        }
        with self._lock:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
        return payload
