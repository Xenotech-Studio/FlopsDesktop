"""Antigravity CLI (``agy``) detection and its documented headless NDJSON adapter.

The CLI has no persistent proxy setting.  Flops supplies an explicitly scoped
environment only for a launched turn; this module never reads or writes proxy
configuration or credentials.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..shared.subprocess_stream import windows_subprocess_kwargs

_CACHE: Optional[Tuple[bool, float]] = None
_SESSION_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,200}")
_TRANSCRIPT_TAIL_BYTES = 1048576
AGY_MAX_RESULT_TEXT_CHARS = 4000
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]")
_C0_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")
_NON_ANSWER_STEP_TYPES = frozenset({"thinking", "thought", "reasoning", "tool", "tool_result", "user_input", "prompt"})


def parse_agy_ndjson_line(line: str) -> Optional[Dict[str, Any]]:
    """Parse one AGY stream-json line, tolerating PTY CR/ANSI prefixes without matching prose."""
    if not isinstance(line, str) or "{" not in line:
        return None
    cleaned = _C0_CONTROL_RE.sub("", _ANSI_ESCAPE_RE.sub("", line)).strip()
    if not (cleaned.startswith("{") and cleaned.endswith("}")):
        return None
    try:
        obj = json.loads(cleaned)
    except (ValueError, TypeError):
        return None
    return obj if isinstance(obj, dict) else None


def _normalize_agy_model(value: Any) -> Optional[str]:
    if not isinstance(value, str):
        return None
    m = value.strip()
    if not m or m.lower() in ("auto", "default"):
        return None
    return m

def resolve_agy_cli() -> Optional[str]:
    return shutil.which("agy")

def agy_cli_available(force_refresh: bool = False) -> bool:
    global _CACHE
    now = time.monotonic()
    if _CACHE and not force_refresh and now - _CACHE[1] < 300:
        return _CACHE[0]
    exe = resolve_agy_cli()
    if not exe:
        _CACHE = (False, now); return False
    try:
        kw = {"capture_output": True, "text": True, "timeout": 10}; kw.update(windows_subprocess_kwargs())
        _CACHE = (subprocess.run([exe, "--version"], **kw).returncode == 0, now)
    except (OSError, subprocess.TimeoutExpired):
        _CACHE = (False, now)
    return _CACHE[0]

def agy_agent_blocks_init() -> Dict[str, Any]:
    return {"blocks": [], "text": ""}

def agy_feed_agent_blocks(obj: Dict[str, Any], state: Dict[str, Any]) -> bool:
    if obj.get("event") != "step_update":
        return False
    step = obj.get("step_update") or {}
    if not isinstance(step, dict): return False
    step_type = str(step.get("step_type") or "").strip().lower()
    if step_type == "tool":
        info = step.get("tool_info") or {}
        name = str(step.get("tool_name") or (info.get("name") if isinstance(info, dict) else "tool"))
        state.setdefault("blocks", []).append({"type": "tool", "name": name, "status": str(step.get("state") or "")})
        return True
    if step_type in _NON_ANSWER_STEP_TYPES:
        return False
    text = step.get("text_delta")
    if isinstance(text, str) and text:
        state["text"] = str(state.get("text") or "") + text
        blocks = state.setdefault("blocks", [])
        if blocks and blocks[-1].get("type") == "text": blocks[-1]["content"] += text
        else: blocks.append({"type": "text", "content": text})
        return True
    return False

def agy_finalize_agent_blocks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    return list(state.get("blocks") or [])

def extract_agy_session_id(raw: str) -> Optional[str]:
    for line in raw.splitlines():
        obj = parse_agy_ndjson_line(line)
        if not isinstance(obj, dict) or obj.get("event") not in ("init", "result"):
            continue
        item = obj.get("init") if obj.get("event") == "init" else obj.get("result")
        # AGY 1.5.9 emits conversation_id at the top level of init and in
        # result.  Older output also nests it in init/result.
        session_id = obj.get("conversation_id") or (item.get("conversation_id") if isinstance(item, dict) else None)
        if isinstance(session_id, str) and session_id.strip():
            return session_id.strip()
    return None


def agy_result_event(raw: str) -> Optional[Dict[str, Any]]:
    """Return the final documented result payload, ignoring malformed stream lines."""
    result: Optional[Dict[str, Any]] = None
    for line in raw.splitlines():
        obj = parse_agy_ndjson_line(line)
        item = obj.get("result") if isinstance(obj, dict) and obj.get("event") == "result" else None
        if isinstance(item, dict):
            result = item
    return result


def agy_result_succeeded(result: Optional[Dict[str, Any]]) -> bool:
    """AGY can exit zero for a denied/failed headless request; require SUCCESS."""
    return isinstance(result, dict) and str(result.get("status") or "").upper() == "SUCCESS"


def agy_result_denied_actions(result: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Keep the structured permission evidence without treating arbitrary fields as denials."""
    if not isinstance(result, dict) or not isinstance(result.get("denied_actions"), list):
        return []
    return [dict(item) for item in result["denied_actions"] if isinstance(item, dict)]


def agy_result_outcome(result: Optional[Dict[str, Any]]) -> str:
    """Return completed/partial/failed from AGY's terminal envelope.

    AGY may report ``SUCCESS`` after completing the answer while declining one or
    more tools. That is useful partial work, never a silent full success.
    """
    if not agy_result_succeeded(result):
        return "failed"
    return "partial" if agy_result_denied_actions(result) else "completed"


def agy_result_response(result: Optional[Dict[str, Any]]) -> str:
    """Return only AGY's final textual answer, never its NDJSON/tool envelope."""
    if not isinstance(result, dict):
        return ""
    response = result.get("response")
    return response.strip() if isinstance(response, str) else ""


def agy_format_bounded_response(response: Any, max_chars: int = AGY_MAX_RESULT_TEXT_CHARS) -> Dict[str, Any]:
    """Bound AGY's final textual answer with an explicit truncation marker when oversized."""
    cleaned = response.strip() if isinstance(response, str) else ""
    total = len(cleaned)
    if not cleaned:
        return {"text": "", "truncated": False, "total_chars": 0, "omitted_chars": 0}
    if total <= max_chars:
        return {"text": cleaned, "truncated": False, "total_chars": total, "omitted_chars": 0}
    omitted = total - max_chars
    head_len = 0
    tail_len = 0
    budget = 0
    marker = ""
    for _ in range(2):
        marker = f"\n\n[…已截断：原始最终答复共 {total} 字符，省略中间 {omitted} 字符…]\n\n"
        budget = max(0, max_chars - len(marker))
        head_len = budget // 2
        tail_len = budget - head_len
        omitted = total - (head_len + tail_len)
    marker = f"\n\n[…已截断：原始最终答复共 {total} 字符，省略中间 {omitted} 字符…]\n\n"
    bounded = (cleaned[:head_len] + marker + cleaned[total - tail_len:]) if budget > 0 else marker[:max_chars]
    return {"text": bounded, "truncated": True, "total_chars": total, "omitted_chars": omitted}


def agy_stream_line_to_chunk(obj: Dict[str, Any], _shared: Dict[str, Any]) -> Optional[str]:
    step = obj.get("step_update") if obj.get("event") == "step_update" else None
    if not isinstance(step, dict):
        return None
    if str(step.get("step_type") or "").strip().lower() in _NON_ANSWER_STEP_TYPES:
        return None
    return step.get("text_delta") if isinstance(step.get("text_delta"), str) else None

def agy_stream_json_to_agent_blocks(raw: str) -> List[Dict[str, Any]]:
    state = agy_agent_blocks_init()
    for line in raw.splitlines():
        obj = parse_agy_ndjson_line(line)
        if obj is not None:
            agy_feed_agent_blocks(obj, state)
    return agy_finalize_agent_blocks(state)

def extract_agy_stream_json_text(raw: str) -> str:
    blocks = agy_stream_json_to_agent_blocks(raw)
    return "".join(str(b.get("content") or "") for b in blocks if b.get("type") == "text")

def extract_agy_stream_model(obj: Dict[str, Any]) -> Optional[str]:
    """Extract only confirmed model metadata from AGY stream-json init/result events."""
    if not isinstance(obj, dict):
        return None
    ev = obj.get("event")
    if ev not in ("init", "result"):
        return None
    item = obj.get(ev)
    direct = _normalize_agy_model(item.get("model")) if isinstance(item, dict) else None
    return direct or _normalize_agy_model(obj.get("model"))


def extract_agy_model(raw: str) -> Optional[str]:
    latest: Optional[str] = None
    for line in str(raw or "").splitlines():
        obj = parse_agy_ndjson_line(line)
        if obj is None:
            continue
        m = extract_agy_stream_model(obj)
        if m:
            latest = m
    return latest


def agy_transcript_path(session_id: str, home: Optional[Path] = None) -> Optional[Path]:
    sid = str(session_id or "").strip()
    if not _SESSION_ID_RE.fullmatch(sid):
        return None
    base = home or Path.home()
    env_dir = os.environ.get("AGY_CONFIG_DIR") if home is None else None
    root = Path(env_dir).expanduser() if env_dir else (base / ".gemini" / "antigravity-cli")
    return root / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"


def agy_transcript_size(session_id: Optional[str], home: Optional[Path] = None) -> int:
    path = agy_transcript_path(str(session_id or ""), home=home) if session_id else None
    if path is None:
        return 0
    try:
        return int(path.stat().st_size)
    except OSError:
        return 0


def extract_agy_transcript_model(raw: str) -> Optional[str]:
    """Extract only PLANNER_RESPONSE.model from AGY transcript JSONL; never read content/tokens."""
    latest: Optional[str] = None
    for line in str(raw or "").splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except (ValueError, TypeError):
            continue
        if not isinstance(obj, dict) or obj.get("type") != "PLANNER_RESPONSE":
            continue
        m = _normalize_agy_model(obj.get("model"))
        if m:
            latest = m
    return latest


def agy_read_session_model(
    session_id: str,
    *,
    home: Optional[Path] = None,
    min_offset: int = 0,
) -> Optional[str]:
    """Read the authoritative executed model slug for an AGY conversation."""
    path = agy_transcript_path(session_id, home=home)
    if path is None:
        return None
    try:
        with path.open("rb") as stream:
            size = stream.seek(0, 2)
            start = max(0, int(min_offset or 0))
            if start > 0 and size <= start:
                return None
            seek_pos = max(start, size - _TRANSCRIPT_TAIL_BYTES)
            stream.seek(seek_pos)
            if seek_pos > start:
                stream.readline()
            raw = stream.read(_TRANSCRIPT_TAIL_BYTES).decode("utf-8", errors="replace")
    except OSError:
        return None
    return extract_agy_transcript_model(raw)


def persist_agy_session(
    cwd_path: Path,
    cwd_input: str,
    session_id: str,
    prompt: str,
    model: Optional[str] = None,
) -> None:
    path = cwd_path / ".flops" / "agy_sessions.jsonl"
    path.parent.mkdir(parents=True, exist_ok=True)
    record: Dict[str, Any] = {
        "session_id": session_id,
        "prompt_preview": prompt[:200],
        "cwd": cwd_input or ".",
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    norm_model = _normalize_agy_model(model)
    if norm_model:
        record["model"] = norm_model
    path.open("a", encoding="utf-8").write(json.dumps(record) + "\n")
