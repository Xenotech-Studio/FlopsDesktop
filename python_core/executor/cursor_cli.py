"""Cursor CLI detection and stream-json parsing (agent chat --output-format stream-json)."""

from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..shared.subprocess_stream import windows_subprocess_kwargs

# runtime_info 等接口会高频轮询；每次 subprocess 在 Windows 上可能拉起 cmd（.cmd 包装）导致黑框闪现
_CURSOR_CHECK_TTL_SEC = 300.0
_cursor_available_cache: Optional[Tuple[bool, float]] = None


def invalidate_cursor_cli_availability_cache() -> None:
    """安装 Cursor CLI 后如需立即生效可调用（一般 TTL 内会自动刷新）。"""
    global _cursor_available_cache
    _cursor_available_cache = None


def cursor_cli_available(force_refresh: bool = False) -> bool:
    """True if cursor CLI is on PATH and supports 'agent' subcommand."""
    global _cursor_available_cache
    now = time.monotonic()
    if not force_refresh and _cursor_available_cache is not None:
        ok, t0 = _cursor_available_cache
        if now - t0 < _CURSOR_CHECK_TTL_SEC:
            return ok
    exe = shutil.which("cursor")
    if not exe:
        _cursor_available_cache = (False, now)
        return False
    try:
        kw = {
            "capture_output": True,
            "timeout": 10,
            "text": True,
        }
        kw.update(windows_subprocess_kwargs())
        r = subprocess.run([exe, "agent", "--help"], **kw)
        ok = r.returncode == 0
        _cursor_available_cache = (ok, now)
        return ok
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        _cursor_available_cache = (False, now)
        return False


def cursor_cli_path() -> Optional[str]:
    """Path to cursor executable, or None."""
    return shutil.which("cursor")


def _coerce_tool_args_dict(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            o = json.loads(raw)
            return o if isinstance(o, dict) else {}
        except (json.JSONDecodeError, TypeError):
            return {}
    return {}


def _trunc_cli(s: str, max_len: int) -> str:
    t = (s or "").strip()
    if len(t) <= max_len:
        return t
    if max_len <= 1:
        return "…"
    return t[: max_len - 1] + "…"


def _compact_tool_line(tool_name: str, d: Dict[str, Any]) -> Optional[str]:
    """与桌面 ToolBlock「预览/折叠」类似的一行摘要，避免整段 JSON 塞进流式正文。"""
    n = (tool_name or "").strip()
    if n == "local_exec_command":
        cmd = str(d.get("command") or "").strip()
        cwd = str(d.get("cwd") or "").strip()
        if not cmd:
            return None
        extra = f" · cwd {_trunc_cli(cwd, 40)}" if cwd else ""
        return _trunc_cli(f"$ {cmd}{extra}", 120)
    if n == "local_write_file":
        path = str(d.get("path") or d.get("file_path") or "").strip()
        return f"写入 {_trunc_cli(path, 88)}" if path else None
    if n == "local_edit_file":
        path = str(d.get("path") or d.get("file_path") or "").strip()
        return f"编辑 {_trunc_cli(path, 88)}" if path else None
    if n == "read_pages":
        urls = d.get("urls")
        if isinstance(urls, list) and urls:
            u = str(urls[0] or "").strip()
            if u:
                return f"阅读 {_trunc_cli(u, 80)}"
        u2 = str(d.get("url") or "").strip()
        return f"阅读 {_trunc_cli(u2, 80)}" if u2 else None
    if n == "search_engine":
        q = d.get("queries")
        if isinstance(q, list) and q:
            parts = [str(x).strip() for x in q[:3] if x]
            if parts:
                tail = f" 等{len(q)}条" if len(q) > 3 else ""
                return _trunc_cli(f"搜索 {' · '.join(parts)}{tail}", 120)
        q1 = d.get("query")
        if isinstance(q1, str) and q1.strip():
            return _trunc_cli(f"搜索 {q1.strip()}", 120)
        return None
    if n in ("open_tool_packages", "close_tool_packages"):
        paths = d.get("package_paths")
        plist: List[str] = []
        if isinstance(paths, list):
            plist = [str(p) for p in paths if p]
        verb = "激活" if n == "open_tool_packages" else "关闭"
        if not plist:
            return f"工具包已{verb}"
        if len(plist) == 1:
            return f"{plist[0]} 工具包已{verb}"
        return f"{_trunc_cli(plist[0], 48)} 等 {len(plist)} 个工具包已{verb}"
    if n in ("run_cursor_agent", "cursor_agent"):
        pr = str(d.get("prompt") or "").strip()
        cwd = str(d.get("cwd") or "").strip()
        if pr:
            return _trunc_cli(f"Cursor · {pr}", 112)
        if cwd:
            return f"Cursor · cwd {_trunc_cli(cwd, 72)}"
        return None
    return None


def format_cursor_tool_call_step(obj: Dict[str, Any]) -> str:
    """Format a tool_call started event for streaming: 单行摘要（CLI 不比 GUI 卡片展开全部细节）。"""
    name = str(obj.get("name") or obj.get("tool_name") or "tool_call").strip() or "tool_call"
    raw = obj.get("arguments") or obj.get("args") or {}
    d = _coerce_tool_args_dict(raw)
    summary = _compact_tool_line(name, d)
    if summary:
        return f"\n调用工具: {name} — {summary}\n"
    if d:
        args_str = json.dumps(d, ensure_ascii=True)[:120].strip()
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
