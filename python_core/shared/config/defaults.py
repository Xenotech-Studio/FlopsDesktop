"""执行端默认配置：工作区路径、允许命令列表及归一化函数。"""

from __future__ import annotations

import platform
from pathlib import Path
from typing import Any, List

DEFAULT_REMOTE_BASE_URL = "https://flops.xenotech.studio/"
# FlowDrive / flowdriveserver 的 HTTP API 根路径（含 /api；与 FlowDrive 前端 VITE_API_BASE_URL 对齐）
DEFAULT_FLOWDRIVE_API_BASE = "https://drive.xenotech.studio/api"
DEFAULT_RUNTIME_HOST = "127.0.0.1"
DEFAULT_RUNTIME_PORT = 18300
SESSION_DIR = Path.home() / ".flops-desktop"
SESSION_FILE = SESSION_DIR / "session.json"
CONFIG_FILE = SESSION_DIR / "config.json"
DEFAULT_WORKSPACE_ROOT = str(Path.home() / "Projects")

DEFAULT_ALLOWED_COMMANDS = [
    "git", "ls", "pwd", "cat", "head", "tail", "rm", "rmdir", "mv", "cp",
    "mkdir", "touch", "chmod", "chown", "find", "xargs", "sed", "awk", "grep",
    "python", "python3", "node", "npm", "pnpm", "yarn", "pip", "pip3", "poetry",
    "make", "docker", "docker-compose", "uvicorn",
]


def normalize_workspace_root_for_platform(raw: str) -> str:
    """Ensure workspace_root is valid on current platform; fallback if from another OS."""
    raw = str(raw or "").strip() or DEFAULT_WORKSPACE_ROOT
    if not raw:
        return DEFAULT_WORKSPACE_ROOT
    is_windows_style = (
        len(raw) >= 3
        and raw[0].isalpha()
        and raw[1] == ":"
        and raw[2] in ("\\", "/")
    )
    if platform.system() == "Windows":
        return raw
    if is_windows_style:
        return DEFAULT_WORKSPACE_ROOT
    return raw


def normalize_allowed_commands(raw_value: Any) -> List[str]:
    if isinstance(raw_value, list):
        source = [str(item).strip() for item in raw_value]
    else:
        source = []
    result: List[str] = []
    for cmd in source:
        if cmd and cmd not in result:
            result.append(cmd)
    if not result:
        result = list(DEFAULT_ALLOWED_COMMANDS)
    return result
