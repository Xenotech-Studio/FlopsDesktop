#!/usr/bin/env python3
"""Flops Desktop local runtime service.

This runtime is the only component allowed to talk to remote Flops server
for auth/chat flows. GUI and CLI must call this local API instead.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shlex
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, Generator, List, Optional, Tuple


DEFAULT_REMOTE_BASE_URL = "http://flops.xenotech.studio/"
DEFAULT_RUNTIME_HOST = "127.0.0.1"
DEFAULT_RUNTIME_PORT = 18300
SESSION_DIR = Path.home() / ".flops-desktop"
SESSION_FILE = SESSION_DIR / "session.json"
CONFIG_FILE = SESSION_DIR / "config.json"
DEFAULT_WORKSPACE_ROOT = str(Path.home() / "Projects")


def _normalize_workspace_root_for_platform(raw: str) -> str:
    """确保 workspace_root 在当前平台下有效；若来自另一系统（如 Windows 路径在 Mac 上）则回退为默认。"""
    raw = str(raw or "").strip() or DEFAULT_WORKSPACE_ROOT
    if not raw:
        return DEFAULT_WORKSPACE_ROOT
    # Windows 风格：盘符 + : + \ 或 /，例如 C:\Users\... 或 C:/Users/...
    is_windows_style = (
        len(raw) >= 3
        and raw[0].isalpha()
        and raw[1] == ":"
        and raw[2] in ("\\", "/")
    )
    if platform.system() == "Windows":
        return raw
    # 当前是 Mac/Linux：若存的是 Windows 路径，无法使用，回退默认
    if is_windows_style:
        return DEFAULT_WORKSPACE_ROOT
    return raw


DEFAULT_ALLOWED_COMMANDS = [
    "git",
    "ls",
    "pwd",
    "cat",
    "head",
    "tail",
    "rm",
    "rmdir",
    "mv",
    "cp",
    "mkdir",
    "touch",
    "chmod",
    "chown",
    "find",
    "xargs",
    "sed",
    "awk",
    "grep",
    "python",
    "python3",
    "node",
    "npm",
    "pnpm",
    "yarn",
    "pip",
    "pip3",
    "poetry",
    "make",
    "docker",
    "docker-compose",
    "uvicorn",
]
DEFAULT_SENSITIVE_COMMAND_RULES = [
    {"id": "rm_delete", "pattern": r"\brm\b", "label": "Delete files (rm)", "risk": "high"},
    {"id": "rmdir_delete", "pattern": r"\brmdir\b", "label": "Delete directories (rmdir)", "risk": "high"},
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


def _normalize_allowed_commands(raw_value: Any) -> List[str]:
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


def _normalize_sensitive_rules(raw_value: Any) -> List[Dict[str, str]]:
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
            if risk not in ["low", "medium", "high"]:
                risk = "medium"
            result.append({"id": rid, "pattern": pattern, "label": label, "risk": risk})
    if not result:
        result = [dict(item) for item in DEFAULT_SENSITIVE_COMMAND_RULES]
    return result


def _cursor_cli_path() -> Optional[str]:
    """Return the path to the Cursor CLI executable, or None if not found.

    Used for both capability detection and execution. Execution must use this path
    so that subprocess finds cursor even when the runtime process has no shell PATH
    (e.g. launched from Electron/Dock).
    Order: 1) PATH (which "cursor"), 2) macOS Cursor.app 常见安装位置.
    """
    path = shutil.which("cursor")
    if path:
        return path
    if platform.system() == "Darwin":
        cursor_bin = Path("/Applications/Cursor.app/Contents/Resources/app/bin/cursor")
        if cursor_bin.is_file() and os.access(cursor_bin, os.X_OK):
            return str(cursor_bin)
    return None


def _cursor_cli_available() -> bool:
    """Return True if Cursor CLI is available (for executor.cursor.agent capability)."""
    return _cursor_cli_path() is not None


def _format_cursor_tool_call_step(obj: Dict[str, Any]) -> Optional[str]:
    """将 Cursor stream-json 的 tool_call (subtype=started) 格式化为一行可读步骤，供流式展示。"""
    if obj.get("type") != "tool_call" or obj.get("subtype") != "started":
        return None
    tc = obj.get("tool_call")
    if not isinstance(tc, dict):
        return None
    try:
        if tc.get("shellToolCall"):
            args = tc["shellToolCall"].get("args") or {}
            cmd = (args.get("command") or "").strip()
            if cmd:
                return "\n**[步骤] 执行命令:** `" + cmd.replace("`", "\\`")[:200] + ("..." if len(cmd) > 200 else "") + "`\n"
        if tc.get("readToolCall"):
            args = tc["readToolCall"].get("args") or {}
            path = args.get("path") or "?"
            return "\n**[步骤] 读取文件:** `" + str(path).replace("`", "\\`") + "`\n"
        if tc.get("lsToolCall"):
            args = tc["lsToolCall"].get("args") or {}
            path = args.get("path") or "."
            return "\n**[步骤] 列出目录:** `" + str(path).replace("`", "\\`") + "`\n"
        if tc.get("editToolCall"):
            args = tc["editToolCall"].get("args") or {}
            path = args.get("path") or "?"
            return "\n**[步骤] 编辑文件:** `" + str(path).replace("`", "\\`") + "`\n"
        if tc.get("grepToolCall"):
            args = tc["grepToolCall"].get("args") or {}
            pattern = args.get("pattern") or "?"
            path = args.get("path") or "."
            return "\n**[步骤] 搜索:** `" + str(pattern).replace("`", "\\`")[:80] + "` in `" + str(path) + "`\n"
        if tc.get("globToolCall"):
            args = tc["globToolCall"].get("args") or {}
            pattern = args.get("globPattern") or "?"
            target = args.get("targetDirectory") or "."
            return "\n**[步骤] Glob:** `" + str(pattern).replace("`", "\\`") + "` in `" + str(target) + "`\n"
        if tc.get("writeToolCall"):
            args = tc["writeToolCall"].get("args") or {}
            path = args.get("path") or "?"
            return "\n**[步骤] 写入文件:** `" + str(path).replace("`", "\\`") + "`\n"
        if tc.get("deleteToolCall"):
            args = tc["deleteToolCall"].get("args") or {}
            path = args.get("path") or "?"
            return "\n**[步骤] 删除文件:** `" + str(path).replace("`", "\\`") + "`\n"
        # 其他 tool_call 类型，用首 key 作为标签
        for key in ("todoToolCall", "updateTodosToolCall"):
            if tc.get(key):
                return "\n**[步骤] 任务列表**\n"
        first_key = next(iter(tc), None)
        if first_key:
            return "\n**[步骤] " + str(first_key) + "**\n"
    except (TypeError, KeyError, IndexError):
        pass
    return None


def _extract_cursor_stream_json_text(raw_stdout: str) -> str:
    """从 Cursor CLI --output-format stream-json 的 stdout 中提取助手正文（拼接所有 type==assistant 的 message.content[0].text）。"""
    if not raw_stdout or not raw_stdout.strip():
        return ""
    accumulated: List[str] = []
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if obj.get("type") != "assistant":
                continue
            msg = obj.get("message")
            if not isinstance(msg, dict):
                continue
            content = msg.get("content")
            if not isinstance(content, list) or not content:
                continue
            first = content[0]
            if isinstance(first, dict):
                text = first.get("text")
                if isinstance(text, str) and text:
                    accumulated.append(text)
        except (json.JSONDecodeError, TypeError):
            continue
    return "".join(accumulated)


def _extract_cursor_session_id(raw_stdout: str) -> Optional[str]:
    """从 Cursor CLI stream-json 的 stdout 中提取 session_id（任一行 type 为 system 或 result 的 session_id）。"""
    if not raw_stdout or not raw_stdout.strip():
        return None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            sid = obj.get("session_id")
            if isinstance(sid, str) and sid:
                return sid
        except (json.JSONDecodeError, TypeError):
            continue
    return None


def _persist_cursor_session(
    cwd_path: Path, cwd_relative: str, session_id: str, prompt_preview: str
) -> None:
    """将本次 Cursor 会话元数据追加到该工作目录下的 .flops/cursor_sessions.jsonl。"""
    try:
        sessions_dir = cwd_path / ".flops"
        sessions_dir.mkdir(parents=True, exist_ok=True)
        path = sessions_dir / "cursor_sessions.jsonl"
        created_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        line = json.dumps(
            {
                "session_id": session_id,
                "cwd": cwd_relative,
                "prompt_preview": (prompt_preview or "")[:200],
                "created_at": created_at,
            },
            ensure_ascii=False,
        ) + "\n"
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass


class RuntimeErrorResponse(Exception):
    """Raised when remote server returns an error response."""

    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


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
    def __init__(self, session_file: Path):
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
    def __init__(self, config_file: Path):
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
            workspace_root = _normalize_workspace_root_for_platform(payload.get("workspace_root"))
            allow_paths_outside_workspace = bool(payload.get("allow_paths_outside_workspace", False))
            device_id = str(payload.get("device_id") or "")
            device_name = str(payload.get("device_name") or f"{platform.system()}-{socket.gethostname()}")
            allowed_commands = _normalize_allowed_commands(payload.get("allowed_commands"))
            sensitive_command_rules = _normalize_sensitive_rules(payload.get("sensitive_command_rules"))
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

    def save(self, config: Dict[str, Any]) -> Dict[str, Any]:
        current = self.load()
        workspace_root = _normalize_workspace_root_for_platform(config.get("workspace_root"))
        allow_paths_outside_workspace = bool(config.get("allow_paths_outside_workspace", current.get("allow_paths_outside_workspace", False)))
        payload = {
            "workspace_root": workspace_root,
            "allow_paths_outside_workspace": allow_paths_outside_workspace,
            "device_id": str(config.get("device_id") or current.get("device_id")),
            "device_name": str(config.get("device_name") or current.get("device_name")),
            "allowed_commands": _normalize_allowed_commands(config.get("allowed_commands", current.get("allowed_commands"))),
            "sensitive_command_rules": _normalize_sensitive_rules(
                config.get("sensitive_command_rules", current.get("sensitive_command_rules"))
            ),
        }
        with self._lock:
            self._file.parent.mkdir(parents=True, exist_ok=True)
            self._file.write_text(json.dumps(payload, ensure_ascii=True, indent=2), encoding="utf-8")
        return payload


def _parse_json_line(data_line: str) -> Optional[Dict[str, Any]]:
    data_line = data_line.strip()
    if not data_line:
        return None
    try:
        return json.loads(data_line)
    except json.JSONDecodeError:
        return None


def _extract_repo_url(text: str) -> Optional[str]:
    http_match = re.search(r"https?://[^\s\"'>]+", text)
    if http_match:
        return http_match.group(0).rstrip(").,")
    ssh_match = re.search(r"git@[^\s\"'>]+:[^\s\"'>]+", text)
    if ssh_match:
        return ssh_match.group(0).rstrip(").,")
    return None


def _repo_name_from_url(repo_url: str) -> str:
    normalized = repo_url.strip().rstrip("/")
    if normalized.endswith(".git"):
        normalized = normalized[: -len(".git")]
    if ":" in normalized and "://" not in normalized and normalized.startswith("git@"):
        normalized = normalized.split(":")[-1]
    name = normalized.split("/")[-1]
    name = name.strip()
    if not name:
        raise RuntimeErrorResponse(400, "Cannot infer repository name from URL")
    return name


def _safe_read_text(path: Path, max_bytes: int = 200_000) -> str:
    data = path.read_bytes()[:max_bytes]
    return data.decode("utf-8", errors="ignore")


def _collect_candidate_files(project_path: Path) -> List[Path]:
    candidates: List[Path] = []
    root_candidates = [
        "README.md",
        "README.MD",
        "README",
        "readme.md",
        "Readme.md",
        "CONTRIBUTING.md",
        "docs/README.md",
        "docs/readme.md",
        "docs/getting-started.md",
        "docs/quickstart.md",
        "package.json",
        "pyproject.toml",
        "requirements.txt",
        "Pipfile",
        "Makefile",
        "docker-compose.yml",
        "docker-compose.yaml",
    ]
    for rel in root_candidates:
        p = project_path / rel
        if p.exists() and p.is_file():
            candidates.append(p)
    return candidates


def _extract_run_steps_from_text(text: str) -> List[str]:
    patterns = [
        r"\bnpm install\b",
        r"\bnpm run dev\b",
        r"\bnpm run start\b",
        r"\bnpm start\b",
        r"\bpnpm install\b",
        r"\bpnpm dev\b",
        r"\bpnpm start\b",
        r"\byarn install\b",
        r"\byarn dev\b",
        r"\byarn start\b",
        r"\bpip install -r requirements\.txt\b",
        r"\bpip install\b",
        r"\bpython -m venv\b",
        r"\bpython3? [\w./-]+\.py\b",
        r"\buvicorn [^\n`]+",
        r"\bpoetry install\b",
        r"\bpoetry run [^\n`]+",
        r"\bmake\b",
        r"\bdocker compose up\b",
        r"\bdocker-compose up\b",
        r"\bgo run [^\n`]+",
    ]
    steps: List[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        line = line.lstrip("-*0123456789. ").strip()
        for pattern in patterns:
            if re.search(pattern, line):
                steps.append(line)
                break
    # Keep order but dedupe.
    seen = set()
    deduped = []
    for step in steps:
        key = step.lower()
        if key in seen:
            continue
        seen.add(key)
        deduped.append(step)
    return deduped


def _fallback_steps_by_files(project_path: Path) -> List[str]:
    steps: List[str] = []
    if (project_path / "package.json").exists():
        steps.extend(["npm install", "npm run dev"])
    if (project_path / "requirements.txt").exists():
        steps.extend(["python -m venv .venv", "pip install -r requirements.txt"])
    if (project_path / "pyproject.toml").exists():
        steps.extend(["poetry install", "poetry run <entry-command>"])
    if (project_path / "docker-compose.yml").exists() or (project_path / "docker-compose.yaml").exists():
        steps.append("docker compose up")
    if (project_path / "Makefile").exists():
        steps.append("make")
    # Deduplicate preserving order.
    seen = set()
    deduped = []
    for item in steps:
        if item not in seen:
            seen.add(item)
            deduped.append(item)
    return deduped


def _build_run_summary(project_path: Path) -> Dict[str, Any]:
    candidates = _collect_candidate_files(project_path)
    evidence_files = [str(path.relative_to(project_path)) for path in candidates]
    extracted_steps: List[str] = []
    for file_path in candidates:
        try:
            content = _safe_read_text(file_path)
            extracted_steps.extend(_extract_run_steps_from_text(content))
        except Exception:
            continue

    # Dedupe extracted steps keeping order.
    seen = set()
    run_steps = []
    for step in extracted_steps:
        key = step.lower()
        if key in seen:
            continue
        seen.add(key)
        run_steps.append(step)

    if not run_steps:
        run_steps = _fallback_steps_by_files(project_path)

    confidence = "high" if run_steps and evidence_files else "low"
    if run_steps and not evidence_files:
        confidence = "medium"

    notes = []
    if not run_steps:
        notes.append("未在 README/docs 中提取到明确运行命令，请手动查看项目文档。")
    if not evidence_files:
        notes.append("未找到常见文档或清单文件，推断信息有限。")

    return {
        "run_steps": run_steps,
        "evidence_files": evidence_files,
        "confidence": confidence,
        "notes": notes,
    }


class RemoteFlopsClient:
    def _request_json(
        self,
        *,
        method: str,
        base_url: str,
        path: str,
        payload: Optional[Dict[str, Any]] = None,
        token: Optional[str] = None,
        query: Optional[Dict[str, str]] = None,
        extra_headers: Optional[Dict[str, str]] = None,
        timeout: int = 90,
    ) -> Any:
        url = base_url.rstrip("/") + path
        if query:
            url += "?" + urllib.parse.urlencode(query)

        data = None
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        if extra_headers:
            headers.update(extra_headers)
        if payload is not None:
            data = json.dumps(payload).encode("utf-8")

        request = urllib.request.Request(url=url, data=data, headers=headers, method=method)

        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8")
                if not raw:
                    return {}
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            try:
                parsed = json.loads(detail)
                if isinstance(parsed, dict):
                    detail = str(parsed.get("detail", detail))
            except json.JSONDecodeError:
                pass
            raise RuntimeErrorResponse(exc.code, detail or "remote request failed") from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def login(
        self,
        *,
        base_url: str,
        user_id: str,
        password: str,
        device_name: str,
        device_id: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/login",
            payload={"id": user_id, "password": password, "device_name": device_name, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def validate(self, *, base_url: str, user_id: str, access_token: str) -> Dict[str, Any]:
        return self._request_json(
            method="GET",
            base_url=base_url,
            path="/api/validate_login",
            query={"user_id": user_id, "access_token": access_token},
        )

    def create_conversation(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/conversations",
            token=access_token,
            payload={},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversations(self, *, base_url: str, access_token: str, device_id: str) -> List[Dict[str, Any]]:
        return self._request_json(
            method="GET",
            base_url=base_url,
            path="/api/conversations",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def get_conversation(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str
    ) -> Dict[str, Any]:
        return self._request_json(
            method="GET",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def delete_conversation(
        self, *, base_url: str, access_token: str, device_id: str, conversation_id: str
    ) -> Dict[str, Any]:
        return self._request_json(
            method="DELETE",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def upload_flowdoc_snapshot(
        self,
        *,
        base_url: str,
        access_token: str,
        doc_id: str,
        snapshot_bytes: bytes,
    ) -> Dict[str, Any]:
        """POST binary Y.Doc snapshot to FlowDoc via Flops proxy."""
        url = base_url.rstrip("/") + f"/api/flowdoc/doc/{doc_id}/snapshot"
        headers = {
            "Content-Type": "application/octet-stream",
            "Authorization": f"Bearer {access_token}",
        }
        request = urllib.request.Request(url=url, data=snapshot_bytes, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                raw = response.read().decode("utf-8")
                if not raw:
                    return {"ok": True}
                return json.loads(raw)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            try:
                parsed = json.loads(detail)
                if isinstance(parsed, dict):
                    detail = str(parsed.get("detail", parsed.get("error", detail)))
            except json.JSONDecodeError:
                pass
            raise RuntimeErrorResponse(exc.code, detail or "remote request failed") from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def get_model_config(self, *, base_url: str, access_token: str, device_id: str) -> Dict[str, Any]:
        return self._request_json(
            method="GET",
            base_url=base_url,
            path="/api/models/config",
            token=access_token,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_model_config(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        model: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/select",
            token=access_token,
            payload={"model": model},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def set_model_allowlist(
        self,
        *,
        base_url: str,
        access_token: str,
        device_id: str,
        model_ids: List[str],
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/models/allowlist",
            token=access_token,
            payload={"model_ids": model_ids},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def register_executor(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        device_name: str,
        workspace_root: str,
        capabilities: List[str],
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/register",
            token=access_token,
            payload={
                "user_id": user_id,
                "device_id": device_id,
                "device_name": device_name,
                "workspace_root": workspace_root,
                "capabilities": capabilities,
            },
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def heartbeat_executor(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        capabilities: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {"user_id": user_id, "device_id": device_id}
        if isinstance(capabilities, list):
            payload["capabilities"] = capabilities
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/heartbeat",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def offline_executor(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/offline",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def pull_executor_task(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/pull_task",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=20,
        )

    def submit_executor_task_result(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        task_id: str,
        status: str,
        result: Optional[Dict[str, Any]] = None,
        error: Optional[str] = None,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "user_id": user_id,
            "device_id": device_id,
            "task_id": task_id,
            "status": status,
        }
        if status == "completed":
            payload["result"] = result
        else:
            payload["error"] = error or "Local task failed"
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/task_result",
            token=access_token,
            payload=payload,
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def post_task_stream_chunk(
        self,
        *,
        base_url: str,
        access_token: str,
        user_id: str,
        device_id: str,
        task_id: str,
        chunk: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path="/api/local_executor/task_stream",
            token=access_token,
            payload={"user_id": user_id, "device_id": device_id, "task_id": task_id, "chunk": chunk},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=10,
        )

    def submit_sensitive_review_decision(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
        review_id: str,
        decision: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/safety/decision",
            token=access_token,
            payload={"review_id": review_id, "decision": decision, "device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
        )

    def iter_chat_events(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        message: str,
        device_id: str,
        regenerate: bool = False,
        after_user_index: Optional[int] = None,
        timeout: int = 900,
    ) -> Generator[Dict[str, Any], None, None]:
        """拉取 chat SSE 流。timeout 为整次请求的最长等待（秒），默认 900，避免 local_cursor_agent 长输出时被截断。
        regenerate=True 时请求重新回答；after_user_index 为 0-based 的第几条 user 消息后重新生成（不传则最后一条）。"""
        url = base_url.rstrip("/") + f"/api/conversations/{conversation_id}/chat"
        body = {"device_id": device_id}
        if regenerate:
            body["regenerate"] = True
            if after_user_index is not None:
                body["after_user_index"] = after_user_index
        else:
            body["message"] = message
        payload = json.dumps(body).encode("utf-8")
        request = urllib.request.Request(
            url=url,
            data=payload,
            headers={
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
                "Authorization": f"Bearer {access_token}",
                "X-Flops-Device-Id": device_id,
            },
            method="POST",
        )

        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                for raw in response:
                    line = raw.decode("utf-8", errors="ignore").strip()
                    if not line.startswith("data:"):
                        continue
                    parsed = _parse_json_line(line[5:].strip())
                    if parsed is None:
                        continue
                    yield parsed
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8") if exc.fp else ""
            try:
                parsed = json.loads(detail)
                if isinstance(parsed, dict):
                    detail = str(parsed.get("detail", detail))
            except json.JSONDecodeError:
                pass
            raise RuntimeErrorResponse(exc.code, detail or "chat request failed") from exc
        except urllib.error.URLError as exc:
            raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc

    def send_chat(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        message: str,
        device_id: str,
        timeout: int = 180,
    ) -> Dict[str, Any]:
        content_parts: List[str] = []
        events: List[Dict[str, Any]] = []
        done = False

        for event in self.iter_chat_events(
            base_url=base_url,
            access_token=access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=device_id,
            timeout=timeout,
        ):
            events.append(event)
            if event.get("error"):
                raise RuntimeErrorResponse(502, str(event["error"]))
            chunk = event.get("content")
            if chunk:
                content_parts.append(chunk)
            if event.get("done") is True:
                done = True
                break

        return {
            "conversation_id": conversation_id,
            "assistant_message": "".join(content_parts).strip(),
            "done": done,
            "events": events,
        }

    def cancel_conversation(
        self,
        *,
        base_url: str,
        access_token: str,
        conversation_id: str,
        device_id: str,
    ) -> Dict[str, Any]:
        return self._request_json(
            method="POST",
            base_url=base_url,
            path=f"/api/conversations/{conversation_id}/cancel",
            token=access_token,
            payload={"device_id": device_id},
            extra_headers={"X-Flops-Device-Id": device_id},
            timeout=15,
        )


class RuntimeService:
    def __init__(self, store: SessionStore, config_store: AppConfigStore):
        self.store = store
        self.config_store = config_store
        self.remote = RemoteFlopsClient()
        self._executor_state: Dict[str, Any] = {
            "registered": False,
            "last_success_at": None,
            "last_attempt_at": None,
            "last_error": None,
        }
        self._executor_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._executor_thread: Optional[threading.Thread] = None
        self._cancel_all_event = threading.Event()
        self._active_process_lock = threading.Lock()
        self._active_process: Optional[subprocess.Popen] = None

    def _load_session_or_raise(self) -> Session:
        session = self.store.load()
        if not session:
            raise RuntimeErrorResponse(401, "Not logged in")
        if not session.device_id:
            config = self.config_store.load()
            session.device_id = config["device_id"]
            self.store.save(session)
        return session

    def _device_info(self) -> Dict[str, str]:
        cfg = self.config_store.load()
        return {
            "device_id": cfg["device_id"],
            "device_name": cfg["device_name"],
            "workspace_root": cfg["workspace_root"],
        }

    def login(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        user_id = (payload.get("user_id") or "").strip()
        password = (payload.get("password") or "").strip()
        server_base_url = (payload.get("server_base_url") or DEFAULT_REMOTE_BASE_URL).strip()
        config = self.config_store.load()
        device_name = str(payload.get("device_name") or config["device_name"]).strip()
        device_id = config["device_id"]

        if not user_id or not password:
            raise RuntimeErrorResponse(400, "user_id and password are required")

        result = self.remote.login(
            base_url=server_base_url,
            user_id=user_id,
            password=password,
            device_name=device_name,
            device_id=device_id,
        )
        access_token = result.get("access_token")
        if not access_token:
            raise RuntimeErrorResponse(502, "Remote login response missing access_token")

        session = Session(
            user_id=user_id,
            access_token=access_token,
            server_base_url=server_base_url,
            device_id=device_id,
        )
        self.store.save(session)
        self._touch_executor_presence(force_register=True)

        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)

        return {
            "ok": True,
            "message": "Login successful",
            "session": session.to_dict(),
            "user": user_info,
            "device": {"device_id": device_id, "device_name": device_name},
        }

    def logout(self) -> Dict[str, Any]:
        self.store.clear()
        return {"ok": True, "message": "Local session cleared"}

    def session(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            return {"ok": False, "session": None}
        if not session.device_id:
            cfg = self.config_store.load()
            session.device_id = cfg["device_id"]
            self.store.save(session)
        return {"ok": True, "session": session.to_dict()}

    def validate(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        result = self.remote.validate(
            base_url=session.server_base_url,
            user_id=session.user_id,
            access_token=session.access_token,
        )
        user_info = result.get("user", {})
        if isinstance(user_info, dict):
            user_info.pop("password", None)
        return {"ok": True, "message": result.get("message", "Validated"), "user": user_info}

    def start_conversation(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        created = self.remote.create_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversation": created}

    def list_conversations(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversations = self.remote.get_conversations(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, "conversations": conversations}

    def get_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation = self.remote.get_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True, "conversation": conversation}

    def delete_conversation(self, conversation_id: str) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        self.remote.delete_conversation(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            conversation_id=conversation_id,
        )
        return {"ok": True}

    def get_model_config(self) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        payload = self.remote.get_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
        )
        return {"ok": True, **payload}

    def set_model_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model = str(payload.get("model") or "").strip()
        if not model:
            raise RuntimeErrorResponse(400, "model is required")
        result = self.remote.set_model_config(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model=model,
        )
        return {"ok": True, **result}

    def set_model_allowlist(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        model_ids = payload.get("model_ids")
        if not isinstance(model_ids, list):
            raise RuntimeErrorResponse(400, "model_ids must be a list")
        model_ids = [str(x).strip() for x in model_ids if str(x).strip()]
        if not model_ids:
            raise RuntimeErrorResponse(400, "model_ids must contain at least one model id")
        result = self.remote.set_model_allowlist(
            base_url=session.server_base_url,
            access_token=session.access_token,
            device_id=session.device_id,
            model_ids=model_ids,
        )
        return {"ok": True, **result}

    def send_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        self._cancel_all_event.clear()
        session = self._load_session_or_raise()
        message = (payload.get("message") or "").strip()
        conversation_id = (payload.get("conversation_id") or "").strip()
        if not message:
            raise RuntimeErrorResponse(400, "message is required")

        if not conversation_id:
            created = self.remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        chat_result = self.remote.send_chat(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
        )
        return {"ok": True, **chat_result}

    def cancel_chat(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")

        # Stop local execution asap.
        self._cancel_all_event.set()
        with self._active_process_lock:
            proc = self._active_process
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass

        try:
            cloud_result = self.remote.cancel_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                conversation_id=conversation_id,
                device_id=session.device_id,
            )
        except RuntimeErrorResponse as exc:
            return {
                "ok": True,
                "message": "Local run stopped (cloud cancel endpoint unavailable)",
                "local_stopped": True,
                "cloud_cancelled": False,
                "cloud_error": f"{exc.status_code}: {exc.detail}",
            }

        return {"ok": True, "message": "Cancel signal sent", "cloud": cloud_result}

    def runtime_info(self) -> Dict[str, Any]:
        device = self._device_info()
        with self._executor_lock:
            state = dict(self._executor_state)
        session = self.store.load()
        capabilities = [
            "executor.command.exec",
            "executor.files.list",
            "executor.files.read",
            "executor.files.write",
            "executor.project.run_summary",
        ]
        if _cursor_cli_available():
            capabilities.append("executor.cursor.agent")
        out = {
            "ok": True,
            "runtime_up": True,
            "device": device,
            "has_session": session is not None,
            "executor": state,
            "executor_capabilities": capabilities,
        }
        # 核心进程版本号，由启动方（如桌面端）通过环境变量注入，便于与软件本体版本对比
        core_version = os.environ.get("FLOPDESKTOP_CORE_VERSION", "").strip() or None
        if core_version is not None:
            out["core_version"] = core_version
        return out

    def set_executor_offline(self) -> Dict[str, Any]:
        session = self.store.load()
        if not session:
            with self._executor_lock:
                self._executor_state["registered"] = False
            return {"ok": True, "reported": False, "reason": "no_session"}

        device = self._device_info()
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        try:
            self.remote.offline_executor(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
            )
            with self._executor_lock:
                self._executor_state["registered"] = False
                self._executor_state["last_success_at"] = now
                self._executor_state["last_error"] = None
            return {"ok": True, "reported": True, "device_id": device["device_id"]}
        except RuntimeErrorResponse as exc:
            with self._executor_lock:
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"
            return {"ok": False, "reported": False, "error": f"{exc.status_code}: {exc.detail}"}

    def submit_sensitive_review_decision(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        session = self._load_session_or_raise()
        conversation_id = str(payload.get("conversation_id") or "").strip()
        review_id = str(payload.get("review_id") or "").strip()
        decision = str(payload.get("decision") or "").strip().lower()
        if not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required")
        if not review_id:
            raise RuntimeErrorResponse(400, "review_id is required")
        if decision not in ["approve", "reject"]:
            raise RuntimeErrorResponse(400, "decision must be approve or reject")

        return self.remote.submit_sensitive_review_decision(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            device_id=session.device_id,
            review_id=review_id,
            decision=decision,
        )

    def get_executor_config(self) -> Dict[str, Any]:
        config = self.config_store.load()
        return {"ok": True, "config": config}

    def set_executor_config(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        current = self.config_store.load()
        next_config: Dict[str, Any] = dict(current)

        if "workspace_root" in payload:
            workspace_root = str(payload.get("workspace_root") or "").strip()
            if not workspace_root:
                raise RuntimeErrorResponse(400, "workspace_root cannot be empty")
            next_config["workspace_root"] = str(Path(os.path.expanduser(workspace_root)).resolve())

        if "allowed_commands" in payload:
            next_config["allowed_commands"] = _normalize_allowed_commands(payload.get("allowed_commands"))

        if "sensitive_command_rules" in payload:
            next_config["sensitive_command_rules"] = _normalize_sensitive_rules(payload.get("sensitive_command_rules"))

        if "allow_paths_outside_workspace" in payload:
            next_config["allow_paths_outside_workspace"] = bool(payload.get("allow_paths_outside_workspace"))

        saved = self.config_store.save(next_config)
        # 立即通知服务器更新执行端信息（含 workspace_root），便于 agent 使用最新工作区
        try:
            self._touch_executor_presence(force_register=True)
        except Exception:
            pass
        return {"ok": True, "config": saved}

    def _workspace_root(self) -> Path:
        config = self.config_store.load()
        workspace_root = Path(os.path.expanduser(config["workspace_root"])).resolve()
        workspace_root.mkdir(parents=True, exist_ok=True)
        return workspace_root

    def _resolve_workspace_path(self, raw_path: str) -> Path:
        workspace_root = self._workspace_root()
        if not raw_path.strip():
            resolved = workspace_root
        else:
            candidate = Path(os.path.expanduser(raw_path))
            if not candidate.is_absolute():
                candidate = workspace_root / candidate
            resolved = candidate.resolve()
        config = self.config_store.load()
        allow_outside = bool(config.get("allow_paths_outside_workspace", False))
        if not allow_outside and resolved != workspace_root and workspace_root not in resolved.parents:
            raise RuntimeErrorResponse(403, "Path is outside workspace root")
        return resolved

    def _scan_sensitive_command(self, command: str, rules: List[Dict[str, str]]) -> List[Dict[str, str]]:
        matched: List[Dict[str, str]] = []
        normalized = (command or "").strip()
        if not normalized:
            return matched
        for rule in rules:
            pattern = str(rule.get("pattern") or "").strip()
            if not pattern:
                continue
            try:
                if re.search(pattern, normalized, flags=re.IGNORECASE):
                    matched.append(
                        {
                            "id": str(rule.get("id") or ""),
                            "label": str(rule.get("label") or ""),
                            "risk": str(rule.get("risk") or "medium"),
                            "pattern": pattern,
                        }
                    )
            except re.error:
                continue
        return matched

    def exec_workspace_command(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        self._cancel_all_event.clear()
        command = str(payload.get("command") or "").strip()
        if not command:
            raise RuntimeErrorResponse(400, "command is required")
        cwd_input = str(payload.get("cwd") or "").strip()
        timeout_seconds = int(payload.get("timeout_seconds") or 120)
        timeout_seconds = max(1, min(timeout_seconds, 600))
        double_check_approved = bool(payload.get("__double_check_approved"))

        try:
            argv = shlex.split(command)
        except ValueError as exc:
            raise RuntimeErrorResponse(400, f"Invalid command format: {exc}") from exc
        if not argv:
            raise RuntimeErrorResponse(400, "command is empty")
        config = self.config_store.load()
        allowed_commands = set(_normalize_allowed_commands(config.get("allowed_commands")))
        executable = Path(argv[0]).name
        if executable not in allowed_commands:
            raise RuntimeErrorResponse(403, f"Command '{executable}' is not allowed")

        cwd_path = self._resolve_workspace_path(cwd_input)
        sensitive_rules = _normalize_sensitive_rules(config.get("sensitive_command_rules"))
        matched_rules = self._scan_sensitive_command(command, sensitive_rules)
        if matched_rules and not double_check_approved:
            has_high_risk = any(str(item.get("risk")) == "high" for item in matched_rules)
            decision = "need_confirm_after_warning" if has_high_risk else "need_confirm"
            advice = (
                "High-risk command detected. Verify target scope before approving execution."
                if has_high_risk
                else "Potentially destructive command detected. Confirm intent before execution."
            )
            return {
                "ok": False,
                "requires_double_check": True,
                "decision": decision,
                "reason": "Local executor policy requires cloud review before running this sensitive command.",
                "advice": advice,
                "command": command,
                "cwd": str(cwd_path),
                "matched_rules": matched_rules,
            }
        proc: Optional[subprocess.Popen] = None
        stdout_chunks: List[str] = []
        stderr_chunks: List[str] = []
        start_time = time.time()
        try:
            proc = subprocess.Popen(  # noqa: S603
                argv,
                cwd=str(cwd_path),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            with self._active_process_lock:
                self._active_process = proc

            while True:
                if self._cancel_all_event.is_set():
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Command cancelled by user")

                if (time.time() - start_time) > timeout_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s")

                if proc.poll() is not None:
                    break
                time.sleep(0.1)

            out, err = proc.communicate(timeout=5)
            if out:
                stdout_chunks.append(out)
            if err:
                stderr_chunks.append(err)
        except FileNotFoundError as exc:
            raise RuntimeErrorResponse(500, f"Command not found: {executable}") from exc
        except subprocess.TimeoutExpired as exc:
            raise RuntimeErrorResponse(504, f"Command timed out after {timeout_seconds}s") from exc
        finally:
            with self._active_process_lock:
                self._active_process = None

        return {
            "ok": True,
            "command": command,
            "argv": argv,
            "cwd": str(cwd_path),
            "exit_code": int(proc.returncode if proc is not None and proc.returncode is not None else 1),
            "stdout": ("".join(stdout_chunks) or "")[-12000:],
            "stderr": ("".join(stderr_chunks) or "")[-12000:],
        }

    def list_workspace_files(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        max_depth = int(payload.get("max_depth") or 2)
        max_depth = max(0, min(max_depth, 6))

        base_path = self._resolve_workspace_path(path_input)
        if not base_path.exists():
            raise RuntimeErrorResponse(404, "Path does not exist")
        if not base_path.is_dir():
            raise RuntimeErrorResponse(400, "Path is not a directory")

        entries: List[Dict[str, Any]] = []
        base_depth = len(base_path.parts)
        for root, dirs, files in os.walk(base_path):
            current = Path(root)
            depth = len(current.parts) - base_depth
            if depth > max_depth:
                dirs[:] = []
                continue

            dirs[:] = [d for d in dirs if not d.startswith(".git")]
            for d in dirs:
                p = current / d
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "dir", "depth": depth + 1}
                )
            for f in files:
                p = current / f
                entries.append(
                    {"path": str(p.relative_to(base_path)), "type": "file", "depth": depth + 1}
                )
            if len(entries) >= 1200:
                break

        return {"ok": True, "base_path": str(base_path), "entries": entries[:1200]}

    def write_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        content = payload.get("content")
        if content is None:
            raise RuntimeErrorResponse(400, "content is required")
        if not isinstance(content, str):
            content = str(content)

        target_path = self._resolve_workspace_path(path_input)
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            target_path.write_text(content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        return {"ok": True, "path": str(target_path), "message": "File written."}

    def edit_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        old_text = payload.get("old_string") or payload.get("oldText")
        if old_text is None:
            raise RuntimeErrorResponse(400, "old_string or oldText is required")
        if not isinstance(old_text, str):
            old_text = str(old_text)
        if "new_string" in payload:
            new_text = payload["new_string"]
        elif "newText" in payload:
            new_text = payload["newText"]
        else:
            raise RuntimeErrorResponse(400, "new_string or newText is required")
        if not isinstance(new_text, str):
            new_text = str(new_text)

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        try:
            content = target_path.read_text(encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        if old_text not in content:
            raise RuntimeErrorResponse(400, "old_string not found in file (exact match required)")

        new_content = content.replace(old_text, new_text, 1)
        try:
            target_path.write_text(new_content, encoding="utf-8")
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to write file: {exc}") from exc

        return {"ok": True, "path": str(target_path), "message": "Edit applied."}

    def read_workspace_text(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        path_input = str(payload.get("path") or payload.get("file_path") or "").strip()
        if not path_input:
            raise RuntimeErrorResponse(400, "path or file_path is required")
        max_bytes = int(payload.get("max_bytes") or 200000)
        max_bytes = max(1000, min(max_bytes, 500000))
        offset_line = payload.get("offset")
        limit_line = payload.get("limit")
        if offset_line is not None:
            offset_line = int(offset_line) if isinstance(offset_line, (int, float)) else 1
            offset_line = max(1, offset_line)
        if limit_line is not None:
            limit_line = int(limit_line) if isinstance(limit_line, (int, float)) else 0
            limit_line = max(0, min(limit_line, 10000))

        target_path = self._resolve_workspace_path(path_input)
        if not target_path.exists():
            raise RuntimeErrorResponse(404, "File does not exist")
        if not target_path.is_file():
            raise RuntimeErrorResponse(400, "Path is not a file")

        try:
            content = _safe_read_text(target_path, max_bytes=max_bytes)
        except Exception as exc:
            raise RuntimeErrorResponse(500, f"Failed to read file: {exc}") from exc

        truncated = target_path.stat().st_size > max_bytes
        if offset_line is not None or (limit_line is not None and limit_line > 0):
            lines = content.splitlines()
            start = (offset_line - 1) if offset_line is not None else 0
            end = (start + limit_line) if limit_line and limit_line > 0 else len(lines)
            content = "\n".join(lines[start:end])
            if end < len(lines):
                content += f"\n\n[Use offset={end + 1} to continue.]"

        return {
            "ok": True,
            "path": str(target_path),
            "content": content,
            "truncated": truncated,
        }

    def detect_project_run_summary(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        project_path_input = str(payload.get("project_path") or "").strip()
        if not project_path_input:
            raise RuntimeErrorResponse(400, "project_path is required")
        project_path = self._resolve_workspace_path(project_path_input)
        if not project_path.exists() or not project_path.is_dir():
            raise RuntimeErrorResponse(404, "project_path does not exist or is not directory")

        summary = _build_run_summary(project_path)
        return {"ok": True, "project_path": str(project_path), "run_summary": summary}

    def run_cursor_agent(
        self, payload: Dict[str, Any], task_context: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        """Run Cursor CLI agent in the workspace. When task_context is set, streams assistant text to server."""
        cursor_exe = _cursor_cli_path()
        if not cursor_exe:
            raise RuntimeErrorResponse(503, "Cursor CLI is not available on this executor (cursor not in PATH)")
        prompt = str(payload.get("prompt") or "").strip()
        if not prompt:
            raise RuntimeErrorResponse(400, "prompt is required for local_cursor_agent")
        cwd_input = str(payload.get("cwd") or "").strip()
        stream_idle_timeout_seconds = int(payload.get("stream_idle_timeout_seconds") or 300)
        stream_idle_timeout_seconds = max(60, min(stream_idle_timeout_seconds, 600))
        max_total_seconds = int(payload.get("timeout_seconds") or 0)
        max_total_seconds = max(0, min(max_total_seconds, 7200))  # 0 = no cap
        cwd_path = self._resolve_workspace_path(cwd_input)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")

        resume_session_id = str(payload.get("resume_session_id") or "").strip() or None
        model = str(payload.get("model") or "auto").strip()
        argv = [
            cursor_exe, "agent", "chat",
            "--trust",
            "--model", model,
            "-p", "--output-format", "stream-json", "--stream-partial-output",
        ]
        if resume_session_id:
            argv.extend(["--resume", resume_session_id])
        argv.append(prompt)
        proc: Optional[subprocess.Popen] = None
        stdout_chunks: List[str] = []
        stderr_chunks: List[str] = []
        start_time = time.time()
        stream_shared: Dict[str, Any] = {
            "raw_stdout": [],
            "stderr": [],
            "last_chunk_time": start_time,
            "session_id": None,
        }
        reader_thread: Optional[threading.Thread] = None
        try:
            proc = subprocess.Popen(
                argv,
                cwd=str(cwd_path),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            with self._active_process_lock:
                self._active_process = proc

            use_stream = bool(
                task_context
                and isinstance(task_context, dict)
                and str(task_context.get("task_id") or "").strip()
                and str(task_context.get("user_id") or "").strip()
                and str(task_context.get("device_id") or "").strip()
            )
            if use_stream:
                task_id = str(task_context.get("task_id") or "").strip()
                user_id_tc = str(task_context.get("user_id") or "").strip()
                device_id_tc = str(task_context.get("device_id") or "").strip()
                session = self.store.load()
                if session:

                    def _read_stdout_and_stream() -> None:
                        # 批量发送：每 20ms 或累积约 2KB 才 POST 一次，减少「每 chunk 一次 HTTP」带来的延迟
                        batch_interval = 0.02
                        batch_max_chars = 2048
                        batch: List[str] = []
                        batch_at = 0.0

                        def _flush() -> None:
                            nonlocal batch_at
                            if not batch:
                                return
                            try:
                                combined = "".join(batch)
                                batch.clear()
                                self.remote.post_task_stream_chunk(
                                    base_url=session.server_base_url,
                                    access_token=session.access_token,
                                    user_id=user_id_tc,
                                    device_id=device_id_tc,
                                    task_id=task_id,
                                    chunk=combined,
                                )
                                stream_shared["last_chunk_time"] = time.time()
                            except Exception:
                                pass
                            batch_at = time.time()

                        try:
                            for line in iter(proc.stdout.readline, ""):
                                stream_shared["raw_stdout"].append(line)
                                stripped = line.strip()
                                if not stripped:
                                    continue
                                try:
                                    obj = json.loads(stripped)
                                    if not stream_shared.get("session_id"):
                                        sid = obj.get("session_id")
                                        if isinstance(sid, str) and sid:
                                            stream_shared["session_id"] = sid
                                    to_send: Optional[str] = None
                                    if obj.get("type") == "assistant":
                                        msg = obj.get("message")
                                        if isinstance(msg, dict):
                                            content = msg.get("content")
                                            if isinstance(content, list) and content:
                                                first = content[0]
                                                if isinstance(first, dict):
                                                    text = first.get("text")
                                                    if isinstance(text, str) and text:
                                                        to_send = text
                                    elif obj.get("type") == "tool_call" and obj.get("subtype") == "started":
                                        to_send = _format_cursor_tool_call_step(obj)
                                    if to_send:
                                        batch.append(to_send)
                                        now = time.time()
                                        if (
                                            now - batch_at >= batch_interval
                                            or sum(len(s) for s in batch) >= batch_max_chars
                                        ):
                                            _flush()
                                except (json.JSONDecodeError, TypeError):
                                    pass
                            _flush()
                        except Exception:
                            pass
                        try:
                            _flush()
                        except Exception:
                            pass

                    reader_thread = threading.Thread(target=_read_stdout_and_stream, daemon=True)
                    reader_thread.start()

            while True:
                if self._cancel_all_event.is_set():
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    raise RuntimeErrorResponse(499, "Cursor agent task cancelled by user")

                now = time.time()
                if (now - stream_shared["last_chunk_time"]) >= stream_idle_timeout_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break
                if max_total_seconds > 0 and (now - start_time) >= max_total_seconds:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
                    break

                if proc.poll() is not None:
                    break
                time.sleep(0.2)

            if use_stream and reader_thread is not None and reader_thread.is_alive():
                reader_thread.join(timeout=15)
            if use_stream and stream_shared["raw_stdout"]:
                raw_stdout = "".join(stream_shared["raw_stdout"])
                stdout_chunks.append(raw_stdout)
                try:
                    err_rest = (proc.stderr.read() or "") if proc.stderr else ""
                    if err_rest:
                        stderr_chunks.append(err_rest)
                except Exception:
                    pass
            else:
                out, err = proc.communicate(timeout=10)
                if out:
                    stdout_chunks.append(out)
                if err:
                    stderr_chunks.append(err)
            exit_code = int(proc.returncode if proc.returncode is not None else -1)
        except subprocess.TimeoutExpired:
            try:
                proc.terminate()
            except Exception:
                pass
            raise RuntimeErrorResponse(
                504, "Cursor agent task timed out (stream idle or max total)."
            ) from None
        except FileNotFoundError:
            raise RuntimeErrorResponse(503, "Cursor CLI executable not found") from None
        finally:
            with self._active_process_lock:
                self._active_process = None

        raw_stdout = "".join(stdout_chunks) or ""
        stderr_str = ("".join(stderr_chunks) or "")[-24000:]
        # 从 stream-json 中提取 session_id（用于多轮 resume 与持久化）
        session_id = None
        if use_stream and stream_shared.get("session_id"):
            session_id = stream_shared.get("session_id")
        if not session_id:
            session_id = _extract_cursor_session_id(raw_stdout)
        if session_id and exit_code == 0:
            _persist_cursor_session(cwd_path, cwd_input or ".", session_id, prompt)
        # 从 stream-json 中提取助手正文（type==assistant 的 message.content[0].text 拼接），供模型/用户使用
        stdout_str = _extract_cursor_stream_json_text(raw_stdout)
        if not stdout_str:
            stdout_str = raw_stdout[-24000:]
        else:
            stdout_str = stdout_str[-24000:]
        result: Dict[str, Any] = {
            "ok": exit_code == 0,
            "stdout": stdout_str,
            "stderr": stderr_str,
            "exit_code": exit_code,
            "cwd": str(cwd_path),
        }
        if session_id:
            result["session_id"] = session_id
        return result

    def list_cursor_agent_sessions(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        """列出本执行端上、指定工作目录下已持久化的 Cursor 会话（供「按描述找会话」用）。"""
        if not _cursor_cli_available():
            raise RuntimeErrorResponse(503, "Cursor CLI is not available on this executor")
        cwd_input = str(payload.get("cwd") or "").strip()
        limit = int(payload.get("limit") or 20)
        limit = max(1, min(limit, 100))
        cwd_path = self._resolve_workspace_path(cwd_input)
        if not cwd_path.exists() or not cwd_path.is_dir():
            raise RuntimeErrorResponse(404, f"Workspace path does not exist or is not a directory: {cwd_path}")
        path = cwd_path / ".flops" / "cursor_sessions.jsonl"
        sessions: List[Dict[str, Any]] = []
        if path.is_file():
            try:
                with open(path, "r", encoding="utf-8") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            sessions.append(json.loads(line))
                        except (json.JSONDecodeError, TypeError):
                            continue
            except OSError:
                pass
        # 按时间倒序（新在前），取 limit 条
        sessions = sessions[-limit:][::-1]
        return {"ok": True, "cwd": cwd_input or ".", "sessions": sessions}

    def prepare_chat_stream(
        self, payload: Dict[str, Any]
    ) -> Tuple[Session, str, Generator[Dict[str, Any], None, None]]:
        session = self._load_session_or_raise()
        message = (payload.get("message") or "").strip()
        conversation_id = (payload.get("conversation_id") or "").strip()
        regenerate = payload.get("regenerate") is True
        if not regenerate and not message:
            raise RuntimeErrorResponse(400, "message is required")
        if regenerate and not conversation_id:
            raise RuntimeErrorResponse(400, "conversation_id is required for regenerate")

        if not conversation_id:
            created = self.remote.create_conversation(
                base_url=session.server_base_url,
                access_token=session.access_token,
                device_id=session.device_id,
            )
            conversation_id = created.get("id", "")
            if not conversation_id:
                raise RuntimeErrorResponse(502, "Failed to create conversation")

        after_user_index = payload.get("after_user_index")
        if after_user_index is not None:
            try:
                after_user_index = int(after_user_index)
            except (TypeError, ValueError):
                after_user_index = None
        event_iter = self.remote.iter_chat_events(
            base_url=session.server_base_url,
            access_token=session.access_token,
            conversation_id=conversation_id,
            message=message,
            device_id=session.device_id,
            regenerate=regenerate,
            after_user_index=after_user_index,
        )
        return session, conversation_id, event_iter

    def upload_flowdoc_snapshot(self, doc_id: str, snapshot_bytes: bytes) -> Dict[str, Any]:
        """上传 FlowDoc 文档快照到 Flops 服务器（经代理转发到 FlowDoc）。"""
        session = self._load_session_or_raise()
        return self.remote.upload_flowdoc_snapshot(
            base_url=session.server_base_url,
            access_token=session.access_token,
            doc_id=doc_id,
            snapshot_bytes=snapshot_bytes,
        )

    def _touch_executor_presence(self, force_register: bool = False) -> None:
        session = self.store.load()
        if not session:
            return
        device = self._device_info()
        capabilities = [
            "executor.command.exec",
            "executor.files.list",
            "executor.files.read",
            "executor.files.write",
            "executor.project.run_summary",
        ]
        if _cursor_cli_available():
            capabilities.append("executor.cursor.agent")
        now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        with self._executor_lock:
            registered = bool(self._executor_state.get("registered"))
            self._executor_state["last_attempt_at"] = now
        try:
            if force_register or not registered:
                self.remote.register_executor(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    user_id=session.user_id,
                    device_id=device["device_id"],
                    device_name=device["device_name"],
                    workspace_root=device["workspace_root"],
                    capabilities=capabilities,
                )
            else:
                self.remote.heartbeat_executor(
                    base_url=session.server_base_url,
                    access_token=session.access_token,
                    user_id=session.user_id,
                    device_id=device["device_id"],
                    capabilities=capabilities,
                )
            with self._executor_lock:
                self._executor_state["registered"] = True
                self._executor_state["last_success_at"] = now
                self._executor_state["last_error"] = None
        except RuntimeErrorResponse as exc:
            with self._executor_lock:
                self._executor_state["registered"] = False
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"

    def _run_local_tool_task(
        self, tool_name: str, arguments: Dict[str, Any], task: Optional[Dict[str, Any]] = None
    ) -> Dict[str, Any]:
        if tool_name == "local_exec_command":
            return self.exec_workspace_command(arguments)
        if tool_name == "local_list_files":
            return self.list_workspace_files(arguments)
        if tool_name == "local_read_file":
            return self.read_workspace_text(arguments)
        if tool_name == "local_write_file":
            return self.write_workspace_text(arguments)
        if tool_name == "local_edit_file":
            return self.edit_workspace_text(arguments)
        if tool_name == "local_detect_run_summary":
            return self.detect_project_run_summary(arguments)
        if tool_name == "local_cursor_agent":
            return self.run_cursor_agent(arguments, task_context=task)
        if tool_name == "local_cursor_agent_list_sessions":
            return self.list_cursor_agent_sessions(arguments)
        raise RuntimeErrorResponse(400, f"Unknown local tool: {tool_name}")

    def _pull_and_execute_one_remote_task(self) -> None:
        session = self.store.load()
        if not session:
            return
        device = self._device_info()
        try:
            pulled = self.remote.pull_executor_task(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
            )
        except RuntimeErrorResponse as exc:
            # Cloud may not support task APIs yet; keep silent but observable.
            with self._executor_lock:
                self._executor_state["last_error"] = f"{exc.status_code}: {exc.detail}"
            return

        task = pulled.get("task") if isinstance(pulled, dict) else None
        if not task:
            return

        task_id = str(task.get("task_id") or "")
        tool_name = str(task.get("tool_name") or "")
        arguments = task.get("arguments")
        if not isinstance(arguments, dict):
            arguments = {}

        try:
            result = self._run_local_tool_task(tool_name, arguments, task=task)
            self.remote.submit_executor_task_result(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
                task_id=task_id,
                status="completed",
                result=result,
            )
        except Exception as exc:  # noqa: BLE001
            self.remote.submit_executor_task_result(
                base_url=session.server_base_url,
                access_token=session.access_token,
                user_id=session.user_id,
                device_id=device["device_id"],
                task_id=task_id,
                status="failed",
                error=str(exc),
            )

    def start_executor_presence_loop(self) -> None:
        if self._executor_thread and self._executor_thread.is_alive():
            return

        def _loop() -> None:
            # Keep trying; cloud may not support endpoints yet.
            while not self._stop_event.is_set():
                try:
                    self._touch_executor_presence(force_register=False)
                    # Process at most one remote task per cycle.
                    self._pull_and_execute_one_remote_task()
                except Exception:
                    pass
                self._stop_event.wait(2)

        self._executor_thread = threading.Thread(target=_loop, name="executor-presence", daemon=True)
        self._executor_thread.start()

    def stop_executor_presence_loop(self) -> None:
        self._stop_event.set()


def _json_response(handler: BaseHTTPRequestHandler, status: int, payload: Dict[str, Any]) -> None:
    data = json.dumps(payload, ensure_ascii=True).encode("utf-8")
    handler.send_response(status)
    _set_cors_headers(handler)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(data)))
    handler.end_headers()
    handler.wfile.write(data)


def _set_cors_headers(handler: BaseHTTPRequestHandler) -> None:
    handler.send_header("Access-Control-Allow-Origin", "*")
    handler.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")
    handler.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")


def build_handler(service: RuntimeService, request_shutdown: Optional[Callable[[], None]] = None):
    class RuntimeHandler(BaseHTTPRequestHandler):
        def do_OPTIONS(self) -> None:  # noqa: N802
            self.send_response(204)
            _set_cors_headers(self)
            self.end_headers()

        def do_GET(self) -> None:  # noqa: N802
            path = urllib.parse.urlparse(self.path).path
            try:
                if path == "/health":
                    _json_response(self, 200, {"ok": True})
                    return
                if path == "/v1/auth/session":
                    _json_response(self, 200, service.session())
                    return
                if path == "/v1/auth/validate":
                    _json_response(self, 200, service.validate())
                    return
                if path == "/v1/chat/conversations":
                    _json_response(self, 200, service.list_conversations())
                    return
                if path.startswith("/v1/chat/conversations/") and path != "/v1/chat/conversations":
                    conv_id = path.split("/", 4)[-1]
                    if conv_id:
                        _json_response(self, 200, service.get_conversation(conv_id))
                    else:
                        _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                    return
                if path == "/v1/models/config":
                    _json_response(self, 200, service.get_model_config())
                    return
                if path == "/v1/runtime/info":
                    _json_response(self, 200, service.runtime_info())
                    return
                if path == "/v1/executor/config":
                    _json_response(self, 200, service.get_executor_config())
                    return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except Exception as exc:  # pragma: no cover
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def do_POST(self) -> None:  # noqa: N802
            path = urllib.parse.urlparse(self.path).path
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b"{}"

            # FlowDoc snapshot: binary upload, path /v1/flowdoc/doc/<doc_id>/snapshot
            if path.startswith("/v1/flowdoc/doc/") and path.endswith("/snapshot"):
                parts = path.rstrip("/").split("/")
                if len(parts) >= 6 and parts[-1] == "snapshot":
                    doc_id = parts[-2]
                    try:
                        result = service.upload_flowdoc_snapshot(doc_id, body)
                        _json_response(self, 200, result)
                    except RuntimeErrorResponse as exc:
                        _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
                    except Exception as exc:  # pragma: no cover
                        _json_response(self, 500, {"ok": False, "error": str(exc)})
                    return

            try:
                payload = json.loads(body.decode("utf-8")) if body else {}
            except json.JSONDecodeError:
                _json_response(self, 400, {"ok": False, "error": "Invalid JSON payload"})
                return

            try:
                if path == "/v1/chat/stream":
                    _session, conversation_id, event_iter = service.prepare_chat_stream(payload)
                    self.send_response(200)
                    _set_cors_headers(self)
                    self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()

                    start_event = {"type": "conversation", "conversation_id": conversation_id, "ok": True}
                    try:
                        self.wfile.write(f"data: {json.dumps(start_event, ensure_ascii=True)}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        return

                    try:
                        for event in event_iter:
                            payload_event = {"conversation_id": conversation_id, **event}
                            try:
                                self.wfile.write(
                                    f"data: {json.dumps(payload_event, ensure_ascii=True)}\n\n".encode("utf-8")
                                )
                                self.wfile.flush()
                            except (BrokenPipeError, ConnectionResetError):
                                return
                            if event.get("error"):
                                # Keep upstream error details visible to renderer.
                                break
                            if event.get("done") is True:
                                break
                    except RuntimeErrorResponse as exc:
                        # Upstream returned HTTP error before SSE payload, convert it to SSE error event.
                        error_event = {
                            "conversation_id": conversation_id,
                            "error": str(exc.detail),
                            "done": True,
                        }
                        try:
                            self.wfile.write(
                                f"data: {json.dumps(error_event, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError):
                            return
                    except Exception as exc:  # pragma: no cover
                        error_event = {
                            "conversation_id": conversation_id,
                            "error": str(exc),
                            "done": True,
                        }
                        try:
                            self.wfile.write(
                                f"data: {json.dumps(error_event, ensure_ascii=True)}\n\n".encode("utf-8")
                            )
                            self.wfile.flush()
                        except (BrokenPipeError, ConnectionResetError):
                            return

                    return
                if path == "/v1/auth/login":
                    _json_response(self, 200, service.login(payload))
                    return
                if path == "/v1/auth/logout":
                    _json_response(self, 200, service.logout())
                    return
                if path == "/v1/chat/start":
                    _json_response(self, 200, service.start_conversation())
                    return
                if path == "/v1/chat/send":
                    _json_response(self, 200, service.send_chat(payload))
                    return
                if path == "/v1/chat/cancel":
                    _json_response(self, 200, service.cancel_chat(payload))
                    return
                if path == "/v1/chat/safety/decision":
                    _json_response(self, 200, service.submit_sensitive_review_decision(payload))
                    return
                if path == "/v1/models/select":
                    _json_response(self, 200, service.set_model_config(payload))
                    return
                if path == "/v1/models/allowlist":
                    _json_response(self, 200, service.set_model_allowlist(payload))
                    return
                if path == "/v1/executor/config":
                    _json_response(self, 200, service.set_executor_config(payload))
                    return
                if path == "/v1/executor/offline":
                    _json_response(self, 200, service.set_executor_offline())
                    return
                if path == "/v1/executor/command":
                    _json_response(self, 200, service.exec_workspace_command(payload))
                    return
                if path == "/v1/executor/files/list":
                    _json_response(self, 200, service.list_workspace_files(payload))
                    return
                if path == "/v1/executor/files/read":
                    _json_response(self, 200, service.read_workspace_text(payload))
                    return
                if path == "/v1/executor/project/run-summary":
                    _json_response(self, 200, service.detect_project_run_summary(payload))
                    return
                if path == "/v1/runtime/shutdown":
                    _json_response(self, 200, {"ok": True, "message": "Runtime shutdown requested"})
                    if request_shutdown is not None:
                        request_shutdown()
                    return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except Exception as exc:  # pragma: no cover
                if isinstance(exc, (BrokenPipeError, ConnectionResetError)):
                    return
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def do_DELETE(self) -> None:  # noqa: N802
            path = urllib.parse.urlparse(self.path).path
            try:
                if path.startswith("/v1/chat/conversations/") and path != "/v1/chat/conversations":
                    conv_id = path.split("/", 4)[-1]
                    if conv_id:
                        _json_response(self, 200, service.delete_conversation(conv_id))
                    else:
                        _json_response(self, 404, {"ok": False, "error": "Conversation id required"})
                    return
                _json_response(self, 404, {"ok": False, "error": "Not found"})
            except RuntimeErrorResponse as exc:
                _json_response(self, exc.status_code, {"ok": False, "error": exc.detail})
            except Exception as exc:  # pragma: no cover
                _json_response(self, 500, {"ok": False, "error": str(exc)})

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
            # Keep runtime quiet for GUI/CLI usage.
            return

    return RuntimeHandler


def run_server(host: str, port: int) -> None:
    service = RuntimeService(store=SessionStore(SESSION_FILE), config_store=AppConfigStore(CONFIG_FILE))
    service.start_executor_presence_loop()
    server_holder: Dict[str, ThreadingHTTPServer] = {}

    def _request_shutdown() -> None:
        # Avoid shutting down directly in request thread to prevent deadlock.
        server = server_holder.get("server")
        if server is None:
            return
        threading.Thread(target=server.shutdown, name="runtime-shutdown", daemon=True).start()

    handler_cls = build_handler(service, request_shutdown=_request_shutdown)
    server = ThreadingHTTPServer((host, port), handler_cls)
    server_holder["server"] = server
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        service.stop_executor_presence_loop()
        try:
            service.set_executor_offline()
        except Exception:
            pass
        server.server_close()


def parse_args() -> Tuple[str, int]:
    parser = argparse.ArgumentParser(description="Run Flops local runtime service")
    parser.add_argument("--host", default=DEFAULT_RUNTIME_HOST)
    parser.add_argument("--port", default=DEFAULT_RUNTIME_PORT, type=int)
    args = parser.parse_args()
    return args.host, args.port


if __name__ == "__main__":
    host_arg, port_arg = parse_args()
    run_server(host_arg, port_arg)
