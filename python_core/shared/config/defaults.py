"""执行端默认配置：工作区路径、允许命令列表、敏感命令规则及归一化函数。"""

from __future__ import annotations

import platform
from pathlib import Path
from typing import Any, Dict, List

DEFAULT_REMOTE_BASE_URL = "http://flops.xenotech.studio/"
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
DEFAULT_SENSITIVE_COMMAND_RULES = [
    {"id": "rm_delete", "pattern": r"\brm\b", "label": "Delete files (rm)", "risk": "high"},
    {"id": "rmdir_delete", "pattern": r"\brmdir\b", "label": "Delete directories (rmdir)", "risk": "high"},
    {"id": "win_cmd_rd", "pattern": r"\brd\b", "label": "Windows CMD remove directory (rd)", "risk": "high"},
    {"id": "win_cmd_del", "pattern": r"\b(del|erase)\b", "label": "Windows CMD delete (del/erase)", "risk": "high"},
    {"id": "ps_remove_item", "pattern": r"\bRemove-Item\b", "label": "PowerShell Remove-Item", "risk": "high"},
    {"id": "move_overwrite", "pattern": r"\bmv\b", "label": "Move or overwrite files (mv)", "risk": "medium"},
    {"id": "chmod_perm", "pattern": r"\bchmod\b", "label": "Change permissions (chmod)", "risk": "medium"},
    {"id": "chown_owner", "pattern": r"\bchown\b", "label": "Change ownership (chown)", "risk": "medium"},
    {"id": "git_hard_reset", "pattern": r"\bgit\s+reset\s+--hard\b", "label": "Git hard reset", "risk": "high"},
    {"id": "git_clean_force", "pattern": r"\bgit\s+clean\b.*\b-f\b", "label": "Git force clean", "risk": "high"},
    {"id": "disk_dd", "pattern": r"\bdd\b", "label": "Raw disk write (dd)", "risk": "high"},
    {"id": "mkfs_format", "pattern": r"\bmkfs\b", "label": "Filesystem format (mkfs)", "risk": "high"},
    {"id": "kill_process", "pattern": r"\b(kill|pkill|killall)\b", "label": "Kill process", "risk": "medium"},
    {"id": "sudo_privilege", "pattern": r"\bsudo\b", "label": "Privilege escalation (sudo)", "risk": "high"},
    {"id": "pipe_shell", "pattern": r"\|\s*(bash|sh|zsh)\b", "label": "Pipe directly into shell", "risk": "high"},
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


def normalize_sensitive_rules(raw_value: Any) -> List[Dict[str, str]]:
    result: List[Dict[str, str]] = []
    if isinstance(raw_value, list):
        for item in raw_value:
            if not isinstance(item, dict):
                continue
            rid = str(item.get("id") or "").strip()
            pattern = str(item.get("pattern") or "").strip()
            label = str(item.get("label") or rid or pattern).strip()
            risk = str(item.get("risk") or "medium").strip().lower()
            if not rid or not pattern:
                continue
            if risk not in ("low", "medium", "high"):
                risk = "medium"
            result.append({"id": rid, "pattern": pattern, "label": label, "risk": risk})
    if not result:
        result = [dict(item) for item in DEFAULT_SENSITIVE_COMMAND_RULES]
    return result
