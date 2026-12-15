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
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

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
    # Availability is also checked automatically by capability discovery.
    # Executing even --version can enter CLI bootstrap or authentication.
    return resolve_agy_cli() is not None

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
        raw_state = str(step.get("state") or "").strip().lower()
        status = "completed" if raw_state in ("done", "completed", "success") else ("failed" if raw_state in ("error", "failed") else "running")
        state.setdefault("blocks", []).append({"type": "tool", "tool_name": name, "name": name, "arguments": "", "result": None, "status": status})
        return True
    if step_type in ("thinking", "thought", "reasoning"):
        text = step.get("text_delta")
        if isinstance(text, str) and text:
            blocks = state.setdefault("blocks", [])
            if blocks and blocks[-1].get("type") == "thinking":
                blocks[-1]["content"] += text
            else:
                blocks.append({"type": "thinking", "content": text})
            return True
        return False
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


_MAX_TOOL_OUTPUT_CHARS = 16000
_MAX_TOOL_ARGS_CHARS = 8000
_ACP_TERMINAL_STATUSES = frozenset({"completed", "failed", "error", "cancelled", "canceled"})


def _bound_text(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n…（已截断，共 {len(text)} 字符）"


def _acp_extract_content_text(content: Any) -> str:
    """Extract displayable text from ACP content shapes without inventing missing fields."""
    if isinstance(content, str):
        return content
    if isinstance(content, dict):
        ctype = str(content.get("type") or "").strip().lower()
        if ctype == "content" and content.get("content") is not None:
            return _acp_extract_content_text(content.get("content"))
        if ctype == "diff":
            path = str(content.get("path") or "").strip()
            old_t = content.get("oldText")
            new_t = content.get("newText")
            header = f"diff: {path}" if path else "diff"
            parts = [header]
            if isinstance(old_t, str) and old_t:
                parts.append(f"--- old\n{old_t}")
            if isinstance(new_t, str) and new_t:
                parts.append(f"+++ new\n{new_t}")
            return "\n".join(parts)
        if ctype == "terminal":
            tid = str(content.get("terminalId") or "").strip()
            return f"[terminal {tid}]" if tid else "[terminal]"
        text = content.get("text")
        if isinstance(text, str):
            return text
        if isinstance(content.get("content"), (str, dict, list)):
            return _acp_extract_content_text(content.get("content"))
        return ""
    if isinstance(content, list):
        pieces = [_acp_extract_content_text(item) for item in content]
        return "".join(p for p in pieces if p)
    return ""


def _acp_map_tool_status(raw_status: Any) -> str:
    s = str(raw_status or "").strip().lower()
    if s in ("completed", "done", "success"):
        return "completed"
    if s in ("failed", "error"):
        return "failed"
    if s in ("cancelled", "canceled"):
        return "cancelled"
    return "running"


def _acp_tool_arguments(update: Dict[str, Any]) -> str:
    """Serialize only real ACP-provided tool input; return empty string when absent."""
    raw_input = update.get("rawInput")
    if isinstance(raw_input, dict) and raw_input:
        return _bound_text(json.dumps(raw_input, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS)
    if isinstance(raw_input, list) and raw_input:
        return _bound_text(json.dumps(raw_input, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS)
    if isinstance(raw_input, str) and raw_input.strip():
        s = raw_input.strip()
        try:
            parsed = json.loads(s)
            if isinstance(parsed, (dict, list)):
                return _bound_text(json.dumps(parsed, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS)
        except ValueError:
            pass
        return _bound_text(json.dumps({"input": s}, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS)
    locations = update.get("locations")
    if isinstance(locations, list) and locations:
        clean_locs = [
            {k: loc[k] for k in ("path", "line") if k in loc and loc[k] is not None}
            for loc in locations
            if isinstance(loc, dict) and loc.get("path")
        ]
        if clean_locs:
            return _bound_text(json.dumps({"locations": clean_locs}, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS)
    return ""


def _acp_tool_output_text(update: Dict[str, Any]) -> str:
    """Extract only real ACP-provided tool output from rawOutput or content."""
    parts: List[str] = []
    raw_out = update.get("rawOutput")
    if isinstance(raw_out, str) and raw_out:
        parts.append(raw_out)
    elif isinstance(raw_out, (dict, list)) and raw_out:
        try:
            parts.append(json.dumps(raw_out, ensure_ascii=False))
        except (TypeError, ValueError):
            pass
    content = update.get("content")
    if content is not None:
        ctext = _acp_extract_content_text(content)
        if ctext and ctext not in parts:
            parts.append(ctext)
    joined = "\n".join(p for p in parts if p)
    return _bound_text(joined, _MAX_TOOL_OUTPUT_CHARS) if joined else ""


def agy_acp_blocks_init() -> Dict[str, Any]:
    """Initialize incremental ACP session/update -> agent_blocks projection state."""
    return {"blocks": [], "tool_index": {}}


def agy_acp_feed_update(update: Dict[str, Any], state: Dict[str, Any]) -> Dict[str, Any]:
    """Project one ACP ``session/update`` payload into Flops-standard ``agent_blocks``.

    Returns ``{"changed": bool, "structural": bool, "text_delta": str}``:
    - ``agent_thought_chunk`` -> ``{type: "thinking", content}`` (never mixed into answer text)
    - ``agent_message_chunk`` -> ``{type: "text", content}`` + ``text_delta`` for streaming/final answer
    - ``tool_call`` / ``tool_call_update`` -> ``{type: "tool", tool_name, arguments, result, status}``
      correlated by ``toolCallId``; missing args/output are never fabricated.
    """
    out = {"changed": False, "structural": False, "text_delta": ""}
    if not isinstance(update, dict):
        return out
    kind = str(update.get("sessionUpdate") or "").strip()
    blocks: List[Dict[str, Any]] = state.setdefault("blocks", [])
    tool_index: Dict[str, Dict[str, Any]] = state.setdefault("tool_index", {})

    if kind == "agent_thought_chunk":
        text = _acp_extract_content_text(update.get("content"))
        if not text:
            return out
        if blocks and blocks[-1].get("type") == "thinking":
            blocks[-1]["content"] = str(blocks[-1].get("content") or "") + text
        else:
            blocks.append({"type": "thinking", "content": text})
            out["structural"] = True
        out["changed"] = True
        return out

    if kind == "agent_message_chunk":
        text = _acp_extract_content_text(update.get("content"))
        if not text:
            return out
        if blocks and blocks[-1].get("type") == "text":
            blocks[-1]["content"] = str(blocks[-1].get("content") or "") + text
        else:
            blocks.append({"type": "text", "content": text})
            out["structural"] = True
        out["changed"] = True
        out["text_delta"] = text
        return out

    if kind in ("tool_call", "tool_call_update"):
        tool_id = str(update.get("toolCallId") or "").strip()
        blk = tool_index.get(tool_id) if tool_id else None
        raw_name = str(
            update.get("toolName") or update.get("name") or update.get("title") or update.get("kind") or ""
        ).strip()
        raw_title = str(update.get("title") or "").strip()
        args_str = _acp_tool_arguments(update)
        raw_status = update.get("status")
        mapped_status = _acp_map_tool_status(raw_status) if raw_status is not None else None
        output_text = _acp_tool_output_text(update)

        if blk is None:
            blk = {
                "type": "tool",
                "tool_name": raw_name or "tool",
                "arguments": args_str,
                "result": None,
                "status": mapped_status or "running",
            }
            if raw_title and raw_title != blk["tool_name"]:
                blk["display_label"] = raw_title
            if tool_id:
                blk["tool_call_id"] = tool_id
                tool_index[tool_id] = blk
            blocks.append(blk)
            out["structural"] = True
            out["changed"] = True
        else:
            if raw_name and blk.get("tool_name") in ("", "tool"):
                blk["tool_name"] = raw_name
                out["changed"] = True
            if raw_title and raw_title != blk.get("tool_name") and not blk.get("display_label"):
                blk["display_label"] = raw_title
                out["changed"] = True
            if args_str:
                blk["arguments"] = args_str
                out["changed"] = True
            if mapped_status is not None and blk.get("status") != mapped_status:
                blk["status"] = mapped_status
                out["structural"] = True
                out["changed"] = True

        effective_status = str(blk.get("status") or "running")
        if output_text:
            existing = blk.get("result") if isinstance(blk.get("result"), dict) else {}
            prev_stdout = str(existing.get("stdout") or "")
            merged_stdout = (
                output_text
                if not prev_stdout or output_text.startswith(prev_stdout)
                else _bound_text(prev_stdout + "\n" + output_text, _MAX_TOOL_OUTPUT_CHARS)
            )
            res: Dict[str, Any] = {
                "stdout": merged_stdout,
                "success": effective_status not in ("failed", "cancelled"),
            }
            if effective_status == "cancelled":
                res["cancelled"] = True
            blk["result"] = res
            out["changed"] = True
        elif effective_status == "failed" and blk.get("result") is None:
            err_msg = str(update.get("error") or "").strip()
            blk["result"] = {"success": False, **({"error": err_msg} if err_msg else {})}
            out["changed"] = True
        elif effective_status == "cancelled" and blk.get("result") is None:
            blk["result"] = {"success": False, "cancelled": True}
            out["changed"] = True
        return out

    return out


def agy_acp_finalize_blocks(blocks: List[Dict[str, Any]], *, interrupted: bool = False) -> List[Dict[str, Any]]:
    """Copy projected ACP blocks cleanly. On disconnect/interruption, never fabricate completion."""
    out: List[Dict[str, Any]] = []
    for blk in blocks or []:
        if not isinstance(blk, dict):
            continue
        item = dict(blk)
        if isinstance(item.get("result"), dict):
            item["result"] = dict(item["result"])
        if item.get("type") == "tool" and item.get("status") == "running" and not interrupted:
            item["status"] = "completed"
        out.append(item)
    return out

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


def _decode_transcript_tool_args(raw_args: Any) -> Dict[str, Any]:
    if not isinstance(raw_args, dict):
        return {}
    out: Dict[str, Any] = {}
    for k, v in raw_args.items():
        if isinstance(v, str):
            try:
                out[str(k)] = json.loads(v)
            except (ValueError, TypeError):
                out[str(k)] = v
        else:
            out[str(k)] = v
    return out


def _agy_transcript_line_is_user(obj: Any) -> bool:
    return isinstance(obj, dict) and obj.get("type") == "USER_INPUT" and isinstance(obj.get("content"), str) and bool(obj["content"].strip())


def _agy_slice_transcript_by_rounds(raw: str, rounds_mode: str) -> Tuple[str, int, int]:
    lines = raw.splitlines()
    starts: List[int] = []
    for i, line in enumerate(lines):
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except (ValueError, TypeError):
            continue
        if _agy_transcript_line_is_user(obj):
            starts.append(i)
    total_rounds = len(starts)
    if rounds_mode != "current" or not starts:
        return raw, total_rounds, 0
    last = starts[-1]
    return "\n".join(lines[last:]), total_rounds, max(0, total_rounds - 1)


def agy_transcript_to_agent_blocks(raw: str, *, running: bool = False) -> Tuple[List[Dict[str, Any]], str]:
    """Project AGY native ``transcript.jsonl`` into Flops-standard ``agent_blocks`` and ``prompt_preview``.

    Only records present in the transcript are emitted; missing thinking, tool args,
    or tool outputs are never invented, and ``SYSTEM_MESSAGE`` lines are excluded.
    """
    blocks: List[Dict[str, Any]] = []
    pending_tools: List[Dict[str, Any]] = []
    prompt_preview = ""
    for line in str(raw or "").splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            obj = json.loads(s)
        except (ValueError, TypeError):
            continue
        if not isinstance(obj, dict):
            continue
        step_type = str(obj.get("type") or "").strip()
        if step_type == "USER_INPUT":
            content = obj.get("content")
            if isinstance(content, str) and content.strip() and not prompt_preview:
                txt = content.strip()
                prompt_preview = txt[:200] + ("..." if len(txt) > 200 else "")
            continue
        if step_type == "SYSTEM_MESSAGE":
            continue
        if step_type == "PLANNER_RESPONSE":
            thinking = obj.get("thinking")
            if isinstance(thinking, str) and thinking.strip():
                blocks.append({"type": "thinking", "content": thinking})
            content = obj.get("content")
            if isinstance(content, str) and content.strip():
                blocks.append({"type": "text", "content": content})
            tool_calls = obj.get("tool_calls")
            if isinstance(tool_calls, list):
                for tc in tool_calls:
                    if not isinstance(tc, dict):
                        continue
                    name = str(tc.get("name") or "tool").strip() or "tool"
                    decoded = _decode_transcript_tool_args(tc.get("args"))
                    args_str = _bound_text(json.dumps(decoded, ensure_ascii=False), _MAX_TOOL_ARGS_CHARS) if decoded else ""
                    blk: Dict[str, Any] = {
                        "type": "tool",
                        "tool_name": name,
                        "arguments": args_str,
                        "result": None,
                        "status": "running",
                    }
                    blocks.append(blk)
                    pending_tools.append(blk)
            continue
        if step_type == "GENERIC" and pending_tools:
            blk = pending_tools.pop(0)
            status_str = str(obj.get("status") or "").strip().upper()
            is_err = status_str == "ERROR"
            content = obj.get("content")
            out_text = _bound_text(content, _MAX_TOOL_OUTPUT_CHARS) if isinstance(content, str) else ""
            if out_text or is_err:
                blk["result"] = {"stdout": out_text, "success": not is_err}
            blk["status"] = "failed" if is_err else "completed"
    if not running:
        for blk in blocks:
            if blk.get("type") == "tool" and blk.get("status") == "running":
                blk["status"] = "completed"
    return blocks, prompt_preview


def agy_read_native_session(
    session_id: str,
    *,
    rounds_mode: str = "all",
    home: Optional[Path] = None,
    running: bool = False,
) -> Optional[Dict[str, Any]]:
    """Read an AGY conversation's on-disk ``transcript.jsonl`` into Flops ``agent_blocks``."""
    sid = str(session_id or "").strip()
    path = agy_transcript_path(sid, home=home)
    if path is None or not path.is_file():
        return None
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    mode = str(rounds_mode or "all").strip().lower()
    sliced_raw, total_rounds, shown_from = _agy_slice_transcript_by_rounds(raw, mode)
    blocks, prompt_preview = agy_transcript_to_agent_blocks(sliced_raw, running=running)
    model = extract_agy_transcript_model(raw)
    out: Dict[str, Any] = {
        "session_id": sid,
        "agent_blocks": blocks,
        "prompt_preview": prompt_preview,
        "content_source": "agy.transcript",
        "round_meta": {
            "rounds_mode": "current" if mode == "current" else "all",
            "total_rounds": total_rounds,
            "shown_from_round": shown_from,
            "has_more": mode == "current" and total_rounds > 1,
        },
    }
    if model:
        out["model"] = model
    if not blocks:
        out["empty_reason"] = "running_no_events_yet" if running else "empty_history"
    return out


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


def agy_brain_root(home: Optional[Path] = None) -> Path:
    base = home or Path.home()
    env_dir = os.environ.get("AGY_CONFIG_DIR") if home is None else None
    root = Path(env_dir).expanduser() if env_dir else (base / ".gemini" / "antigravity-cli")
    return root / "brain"


def agy_list_native_sessions(
    *,
    keyword: str = "",
    updated_after: float = 0.0,
    updated_before: float = 0.0,
    running_ids: Optional[set] = None,
    limit: int = 20,
    home: Optional[Path] = None,
) -> List[Dict[str, Any]]:
    """List AGY native sessions from ``$AGY_CONFIG_DIR/brain/<sid>/.system_generated/logs/transcript.jsonl``.

    Honest metadata only: AGY's native transcript.jsonl does not store a title or cwd field,
    so ``title`` comes strictly from ``flops.explicit_title`` (otherwise omitted) and ``cwd`` is
    left empty for caller merging from live ACP owners / ``.flops/agy_sessions.jsonl``.
    """
    running_ids = running_ids or set()
    kw = (keyword or "").strip().lower()
    brain = agy_brain_root(home=home)
    out: List[Dict[str, Any]] = []
    if not brain.is_dir():
        return out
    from .session_metadata import read_explicit_title
    try:
        entries = list(brain.iterdir())
    except OSError:
        entries = []
    for sub in entries:
        if not sub.is_dir():
            continue
        sid = sub.name
        if not _SESSION_ID_RE.fullmatch(sid):
            continue
        tpath = sub / ".system_generated" / "logs" / "transcript.jsonl"
        if not tpath.is_file():
            continue
        try:
            mtime = tpath.stat().st_mtime
        except OSError:
            continue
        if updated_after and mtime < updated_after:
            continue
        if updated_before and mtime > updated_before:
            continue
        first_prompt = ""
        model: Optional[str] = None
        try:
            raw = tpath.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for line in raw.splitlines():
            s = line.strip()
            if not s:
                continue
            try:
                obj = json.loads(s)
            except (ValueError, TypeError):
                continue
            if not isinstance(obj, dict):
                continue
            st = str(obj.get("type") or "").strip().upper()
            if st == "USER_INPUT" and not first_prompt:
                c = obj.get("content")
                if isinstance(c, str) and c.strip():
                    first_prompt = c.strip()[:200]
            elif st == "PLANNER_RESPONSE":
                m = _normalize_agy_model(obj.get("model"))
                if m:
                    model = m
        explicit = read_explicit_title("agy", sid, home=home)
        title_str = str(explicit.get("title") or "").strip() if explicit else ""
        if kw and kw not in (title_str + " " + sid + " " + first_prompt).lower():
            continue
        item: Dict[str, Any] = {
            "session_id": sid,
            "cwd": "",
            "prompt_preview": first_prompt,
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)),
            "running": sid in running_ids,
            "source": "native",
            "_mtime": mtime,
        }
        if model:
            item["model"] = model
        if title_str:
            item["title"] = title_str
            if explicit.get("title_source"):
                item["title_source"] = explicit["title_source"]
        out.append(item)
    out.sort(key=lambda x: x.get("_mtime") or 0.0, reverse=True)
    for s in out:
        s.pop("_mtime", None)
    return out[: max(1, min(int(limit or 20), 100))]
