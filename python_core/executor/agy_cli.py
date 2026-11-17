"""Antigravity CLI (``agy``) detection and its documented headless NDJSON adapter.

The CLI has no persistent proxy setting.  Flops supplies an explicitly scoped
environment only for a launched turn; this module never reads or writes proxy
configuration or credentials.
"""
from __future__ import annotations

import json
import shutil
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..shared.subprocess_stream import windows_subprocess_kwargs

_CACHE: Optional[Tuple[bool, float]] = None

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
    text = step.get("text_delta")
    if isinstance(text, str) and text:
        state["text"] = str(state.get("text") or "") + text
        blocks = state.setdefault("blocks", [])
        if blocks and blocks[-1].get("type") == "text": blocks[-1]["content"] += text
        else: blocks.append({"type": "text", "content": text})
        return True
    if step.get("step_type") == "tool":
        info = step.get("tool_info") or {}
        name = str(step.get("tool_name") or (info.get("name") if isinstance(info, dict) else "tool"))
        state.setdefault("blocks", []).append({"type": "tool", "name": name, "status": str(step.get("state") or "")})
        return True
    return False

def agy_finalize_agent_blocks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    return list(state.get("blocks") or [])

def extract_agy_session_id(raw: str) -> Optional[str]:
    for line in raw.splitlines():
        try:
            obj = json.loads(line)
            if not isinstance(obj, dict):
                continue
            item = obj.get("init") if obj.get("event") == "init" else obj.get("result")
            # AGY 1.5.9 emits conversation_id at the top level of init and in
            # result.  Older output also nests it in init/result.
            session_id = obj.get("conversation_id") or (item.get("conversation_id") if isinstance(item, dict) else None)
            if isinstance(session_id, str) and session_id.strip():
                return session_id.strip()
        except (ValueError, TypeError): pass
    return None


def agy_result_event(raw: str) -> Optional[Dict[str, Any]]:
    """Return the final documented result payload, ignoring malformed stream lines."""
    result: Optional[Dict[str, Any]] = None
    for line in raw.splitlines():
        try:
            obj = json.loads(line)
        except (ValueError, TypeError):
            continue
        item = obj.get("result") if isinstance(obj, dict) and obj.get("event") == "result" else None
        if isinstance(item, dict):
            result = item
    return result


def agy_result_succeeded(result: Optional[Dict[str, Any]]) -> bool:
    """AGY can exit zero for a denied/failed headless request; require SUCCESS."""
    return isinstance(result, dict) and str(result.get("status") or "").upper() == "SUCCESS"

def agy_stream_line_to_chunk(obj: Dict[str, Any], _shared: Dict[str, Any]) -> Optional[str]:
    step = obj.get("step_update") if obj.get("event") == "step_update" else None
    return step.get("text_delta") if isinstance(step, dict) and isinstance(step.get("text_delta"), str) else None

def agy_stream_json_to_agent_blocks(raw: str) -> List[Dict[str, Any]]:
    state = agy_agent_blocks_init()
    for line in raw.splitlines():
        try: agy_feed_agent_blocks(json.loads(line), state)
        except ValueError: pass
    return agy_finalize_agent_blocks(state)

def extract_agy_stream_json_text(raw: str) -> str:
    blocks = agy_stream_json_to_agent_blocks(raw)
    return "".join(str(b.get("content") or "") for b in blocks if b.get("type") == "text")

def persist_agy_session(cwd_path: Path, cwd_input: str, session_id: str, prompt: str) -> None:
    path = cwd_path / ".flops" / "agy_sessions.jsonl"; path.parent.mkdir(parents=True, exist_ok=True)
    path.open("a", encoding="utf-8").write(json.dumps({"session_id": session_id, "prompt_preview": prompt[:200], "cwd": cwd_input or ".", "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}) + "\n")
