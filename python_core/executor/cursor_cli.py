"""Cursor CLI detection and stream-json parsing (agent chat --output-format stream-json)."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any, Dict, List, Optional


def cursor_cli_available() -> bool:
    """True if cursor CLI is on PATH and supports 'agent' subcommand."""
    exe = shutil.which("cursor")
    if not exe:
        return False
    try:
        r = subprocess.run(
            [exe, "agent", "--help"],
            capture_output=True,
            timeout=10,
            text=True,
        )
        return r.returncode == 0
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        return False


def cursor_cli_path() -> Optional[str]:
    """Path to cursor executable, or None."""
    return shutil.which("cursor")


def format_cursor_tool_call_step(obj: Dict[str, Any]) -> str:
    """Format a tool_call started event for streaming: human-readable one line (前端直接当纯文本展示)."""
    name = obj.get("name") or obj.get("tool_name") or "tool_call"
    args = obj.get("arguments") or obj.get("args") or {}
    if isinstance(args, dict) and args:
        args_str = json.dumps(args, ensure_ascii=True)[:120].strip()
        if len(args_str) > 80:
            args_str = args_str[:77] + "..."
        return f"\n调用工具: {name}（{args_str}）\n"
    return f"\n调用工具: {name}\n"


def extract_cursor_session_id(raw_stdout: str) -> Optional[str]:
    """Extract session_id from Cursor stream-json stdout (first or last line that has session_id)."""
    session_id: Optional[str] = None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            sid = obj.get("session_id")
            if isinstance(sid, str) and sid:
                session_id = sid
        except (json.JSONDecodeError, TypeError):
            continue
    return session_id


def persist_cursor_session(cwd_path: Path, cwd_input: str, session_id: str, prompt: str) -> None:
    """Append one session record to .flops/cursor_sessions.jsonl for list_cursor_agent_sessions."""
    import time
    dir_path = cwd_path / ".flops"
    dir_path.mkdir(parents=True, exist_ok=True)
    path = dir_path / "cursor_sessions.jsonl"
    preview = (prompt or "").strip()[:200]
    if len((prompt or "").strip()) > 200:
        preview += "..."
    record = {
        "session_id": session_id,
        "prompt_preview": preview,
        "cwd": cwd_input or ".",
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    with path.open("a", encoding="utf-8") as f:
        f.write(json.dumps(record, ensure_ascii=True) + "\n")


def extract_cursor_stream_json_text(raw_stdout: str) -> str:
    """Extract assistant text from stream-json: type==assistant, message.content[0].text concatenated."""
    parts: List[str] = []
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
            if not isinstance(first, dict):
                continue
            text = first.get("text")
            if isinstance(text, str) and text:
                parts.append(text)
        except (json.JSONDecodeError, TypeError):
            continue
    return "".join(parts)
