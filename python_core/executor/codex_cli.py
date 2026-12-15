"""OpenAI Codex CLI detection and stream-json parsing.

官方安装后 PATH 上为 ``codex``，headless 调用形态为
``codex exec --json --skip-git-repo-check --dangerously-bypass-approvals-and-sandbox -C <cwd> [-m <model>] <prompt>``；
续接是 ``codex exec resume <thread_id> --json ... <prompt>``。与 :mod:`cursor_cli` / :mod:`claude_cli` 平行：
检测 / 单行 stream-json → 流式片段 / 会话持久化 / 原生存储读取。

与 Cursor / Claude 的关键差异：
- 会话标识是 ``thread_id``（首行 ``{"type":"thread.started","thread_id":...}``），**不是** ``session_id``。
- 事件是「按 item 整段下发」的（``item.started`` / ``item.completed``），不是 Cursor 那种累计快照，
  也不像 Claude 把一整条 assistant 消息的所有内容块打包在一行——这里一个 item 一行，
  故与 Claude 类似：逐 item 拼接即可，无需快照去重。
- 原生会话落盘在 ``~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl``，与 exec 的实时
  stream-json 事件词表不同（是 response_item / session_meta 等 rollout 记录格式）。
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

_CODEX_CHECK_TTL_SEC = 300.0
_codex_available_cache: Optional[Tuple[bool, float]] = None


def resolve_codex_cli() -> Tuple[Optional[str], List[str]]:
    """本机 Codex CLI 可执行文件 + 子命令前缀。

    与 ``resolve_cursor_agent_cli`` 同构：headless 恒走 ``exec`` 子命令（``codex exec ...``），
    续接时在其后插入 ``resume <thread_id>``。都不在 PATH 时返回 ``(None, [])``。
    """
    exe = shutil.which("codex")
    if exe:
        return exe, ["exec"]
    return None, []


def invalidate_codex_cli_availability_cache() -> None:
    """安装 Codex CLI 后如需立即生效可调用（一般 TTL 内会自动刷新）。"""
    global _codex_available_cache
    _codex_available_cache = None


def codex_cli_available(force_refresh: bool = False) -> bool:
    """True if ``codex`` 在 PATH 上且 ``codex --version`` 成功。"""
    global _codex_available_cache
    now = time.monotonic()
    if not force_refresh and _codex_available_cache is not None:
        ok, t0 = _codex_available_cache
        if now - t0 < _CODEX_CHECK_TTL_SEC:
            return ok
    exe, _sub = resolve_codex_cli()
    if not exe:
        _codex_available_cache = (False, now)
        return False
    try:
        kw = {
            "capture_output": True,
            "timeout": 10,
            "text": True,
        }
        kw.update(windows_subprocess_kwargs())
        r = subprocess.run([exe, "--version"], **kw)
        ok = r.returncode == 0
        _codex_available_cache = (ok, now)
        return ok
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        _codex_available_cache = (False, now)
        return False


def codex_cli_path() -> Optional[str]:
    """PATH 上的 ``codex`` 可执行文件路径；无则 None。"""
    exe, _ = resolve_codex_cli()
    return exe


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


# ── item(工具类)入参/结果抽取（``codex exec --json`` 实时流用）──────────────────────

_CODEX_TOOL_ITEM_TYPES = (
    "command_execution",
    "file_changes",
    "mcp_tool_calls",
    "web_search",
    "plan_updates",
)


def _codex_extract_tool_name_args(item: Dict[str, Any]) -> Tuple[str, Dict[str, Any]]:
    """从 ``item.started``/``item.completed`` 的 item 对象取 (工具名, 入参 dict)。

    各 item 类型字段形态未完全实锤，按已知语义字段做 best-effort 抽取。"""
    it = str(item.get("type") or "tool")
    if it == "command_execution":
        args: Dict[str, Any] = {}
        for k in ("command", "cwd"):
            if k in item:
                args[k] = item.get(k)
        return it, args
    if it == "file_changes":
        args = {}
        if "changes" in item:
            args["changes"] = item.get("changes")
        return it, args
    if it == "mcp_tool_calls":
        name = str(item.get("tool") or item.get("name") or it)
        args = _coerce_tool_args_dict(item.get("arguments") or item.get("args") or {})
        return name, args
    if it == "web_search":
        args = {}
        if "query" in item:
            args["query"] = item.get("query")
        return it, args
    if it == "plan_updates":
        args = {}
        for k in ("plan", "todos", "explanation"):
            if k in item:
                args[k] = item.get(k)
        return it, args
    return it or "tool", {}


def _codex_tool_result_output(item: Dict[str, Any]) -> Tuple[str, bool]:
    """从已完成的 item 取 (输出文本, 成功bool)。status not in (failed, error) 视为成功。"""
    it = str(item.get("type") or "")
    status = str(item.get("status") or "").strip().lower()
    success = status not in ("failed", "error")
    if it == "command_execution":
        out = item.get("aggregated_output") or item.get("output") or item.get("stdout")
        return (out if isinstance(out, str) else ""), success
    if it == "file_changes":
        changes = item.get("changes")
        if isinstance(changes, list):
            try:
                return json.dumps(changes, ensure_ascii=False)[:2000], success
            except (TypeError, ValueError):
                return "", success
        return "", success
    if it == "mcp_tool_calls":
        res = item.get("result")
        if isinstance(res, str):
            return res, success
        if isinstance(res, dict):
            try:
                return json.dumps(res, ensure_ascii=False)[:2000], success
            except (TypeError, ValueError):
                return "", success
        return "", success
    if it == "web_search":
        res = item.get("results") or item.get("result")
        if isinstance(res, str):
            return res, success
        if isinstance(res, list):
            try:
                return json.dumps(res, ensure_ascii=False)[:2000], success
            except (TypeError, ValueError):
                return "", success
        return "", success
    return "", success


def _compact_codex_tool_line(tool_name: str, d: Dict[str, Any]) -> Optional[str]:
    """与桌面 ToolBlock「预览/折叠」类似的一行摘要（对齐 cursor_cli 风格）。"""
    n = (tool_name or "").strip().lower()
    if n == "command_execution":
        cmd = str(d.get("command") or "").strip()
        if not cmd:
            return None
        cwd = str(d.get("cwd") or "").strip()
        extra = f" · cwd {_trunc_cli(cwd, 40)}" if cwd else ""
        return _trunc_cli(f"$ {cmd}{extra}", 120)
    if n == "file_changes":
        changes = d.get("changes")
        n_c = len(changes) if isinstance(changes, list) else 0
        return f"文件改动 · {n_c} 项" if n_c else "文件改动"
    if n == "web_search":
        q = str(d.get("query") or "").strip()
        return _trunc_cli(f"搜索 {q}", 120) if q else None
    if n == "plan_updates":
        return "更新计划"
    return None


def format_codex_tool_call_step(item: Dict[str, Any]) -> str:
    """Format an item.started(工具类) event for streaming: 单行摘要。"""
    name, d = _codex_extract_tool_name_args(item)
    if not name:
        name = "tool"
    summary = _compact_codex_tool_line(name, d)
    if summary:
        return f"\n调用工具: {name} — {summary}\n"
    if d:
        args_str = json.dumps(d, ensure_ascii=True)[:120].strip()
        if len(args_str) > 80:
            args_str = args_str[:77] + "..."
        return f"\n调用工具: {name}（{args_str}）\n"
    return f"\n调用工具: {name}\n"


def codex_stream_line_to_chunk(obj: Dict[str, Any], stream_shared: Dict[str, Any]) -> Optional[str]:
    """
    将单行 codex ``--json`` stream 对象转为与 ``run_codex_agent`` 流式输出一致的片段。

    - ``item.completed`` 且 ``item.type=='agent_message'``：整段最终正文（非增量、非累计快照，
      与 Cursor 的「累计快照去重」不同，直接整段发出即可）。
    - ``item.started`` 且 item.type 属工具类：发单行摘要（与 Cursor/Claude 的「调用工具」提示一致）。
    - thinking(``reasoning``) / turn.* / error 等不进流式正文（与 Cursor/Claude 一致，只发叙述文本 +
      工具摘要；``stream_shared`` 参数保留供未来扩展去重态，当前未使用）。
    """
    t = obj.get("type")
    if t == "item.completed":
        item = obj.get("item")
        if isinstance(item, dict) and item.get("type") == "agent_message":
            txt = item.get("text")
            if isinstance(txt, str) and txt:
                return txt
        return None
    if t == "item.started":
        item = obj.get("item")
        if isinstance(item, dict) and item.get("type") in _CODEX_TOOL_ITEM_TYPES:
            return format_codex_tool_call_step(item)
        return None
    return None


def extract_codex_session_id(raw_stdout: str) -> Optional[str]:
    """Extract thread_id(会话标识) from codex ``--json`` stdout.

    只有 ``{"type":"thread.started","thread_id":...}`` 一行携带；**不是** ``session_id``
    （与 cursor/claude 的关键差异）。"""
    thread_id: Optional[str] = None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("type") == "thread.started":
            tid = obj.get("thread_id")
            if isinstance(tid, str) and tid:
                thread_id = tid
    return thread_id


def persist_codex_session(cwd_path: Path, cwd_input: str, session_id: str, prompt: str) -> None:
    """Append one session record to .flops/codex_sessions.jsonl for list_codex_agent_sessions."""
    dir_path = cwd_path / ".flops"
    dir_path.mkdir(parents=True, exist_ok=True)
    path = dir_path / "codex_sessions.jsonl"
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


def codex_agent_blocks_init() -> Dict[str, Any]:
    """增量构建 codex 子 agent block 数组的状态：item.id → 工具块索引（_last_tool 兜底无 id 情形）。"""
    return {"blocks": [], "item_index": {}, "_last_tool": None}


def codex_feed_agent_blocks(obj: Dict[str, Any], state: Dict[str, Any]) -> bool:
    """喂一条 codex stream-json 对象，原地更新 state['blocks']；有变化返回 True。

    与 claude/cursor 同构产出 {type:'text'|'thinking'|'tool', ...}：
    - ``item.completed``(agent_message)：整段作为独立文本块（各 item 已是终稿，不做增量拼接）；
    - ``item.completed``(reasoning)：思考块；
    - 工具类 item：``item.started`` 起块（按 item.id 登记），``item.completed`` 按 id 回填结果
      （无 id 时退回最近一个工具块，兜底罕见的无 id 情形）；
    - ``turn.failed``/``error``：落一条说明性文本块，便于失败原因随会话可见。
    """
    t = obj.get("type")
    if t == "item.completed":
        item = obj.get("item")
        if not isinstance(item, dict):
            return False
        it = item.get("type")
        if it == "agent_message":
            txt = item.get("text")
            if isinstance(txt, str) and txt:
                state["blocks"].append({"type": "text", "content": txt})
                return True
            return False
        if it == "reasoning":
            txt = item.get("text") or item.get("reasoning")
            if isinstance(txt, str) and txt:
                state["blocks"].append({"type": "thinking", "content": txt})
                return True
            return False
        if it in _CODEX_TOOL_ITEM_TYPES:
            iid = item.get("id")
            blk = None
            if isinstance(iid, str) and iid:
                blk = state.get("item_index", {}).get(iid)
            if not isinstance(blk, dict):
                blk = state.get("_last_tool")
            out, success = _codex_tool_result_output(item)
            if isinstance(blk, dict) and blk.get("status") == "running":
                blk["result"] = {"stdout": out, "success": success}
                blk["status"] = "completed"
                return True
            # 没见过对应 started（理论上不该发生）：直接落一个已完成块兜底
            name, args = _codex_extract_tool_name_args(item)
            state["blocks"].append({
                "type": "tool",
                "tool_name": name or "tool",
                "arguments": json.dumps(args or {}, ensure_ascii=False),
                "result": {"stdout": out, "success": success},
                "status": "completed",
            })
            return True
        return False
    if t == "item.started":
        item = obj.get("item")
        if not isinstance(item, dict):
            return False
        it = item.get("type")
        if it in _CODEX_TOOL_ITEM_TYPES:
            iid = item.get("id")
            name, args = _codex_extract_tool_name_args(item)
            blk = {
                "type": "tool",
                "tool_name": name or "tool",
                "arguments": json.dumps(args or {}, ensure_ascii=False),
                "result": None,
                "status": "running",
            }
            state["blocks"].append(blk)
            state["_last_tool"] = blk
            if isinstance(iid, str) and iid:
                state.setdefault("item_index", {})[iid] = blk
            return True
        return False
    if t == "turn.failed":
        err = obj.get("error")
        msg = err.get("message") if isinstance(err, dict) else None
        if isinstance(msg, str) and msg.strip():
            state["blocks"].append({"type": "text", "content": f"[turn failed] {msg}"})
            return True
        return False
    if t == "error":
        msg = obj.get("message")
        if isinstance(msg, str) and msg.strip():
            state["blocks"].append({"type": "text", "content": f"[error] {msg}"})
            return True
        return False
    return False


def codex_finalize_agent_blocks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    """收尾：仍 running 的工具块标记 completed（best-effort）。返回 blocks 列表。"""
    for blk in state["blocks"]:
        if blk.get("type") == "tool" and blk.get("status") == "running":
            blk["status"] = "completed"
    return state["blocks"]


def codex_stream_json_to_agent_blocks(raw_stdout: str) -> List[Dict[str, Any]]:
    """从完整 codex ``--json`` stdout 构建子 agent block 数组（定稿用，供 result.agent_blocks）。"""
    state = codex_agent_blocks_init()
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if isinstance(obj, dict):
            codex_feed_agent_blocks(obj, state)
    return codex_finalize_agent_blocks(state)


def extract_codex_stream_json_text(raw_stdout: str) -> str:
    """从 ``--json`` stdout 取与流式一致的完整正文（供最终 tool_result）。

    拼接 agent_message 正文 + 工具摘要行；若无可解析内容，退回 turn.failed/error 的错误信息。"""
    stream_shared: Dict[str, Any] = {}
    chunks: List[str] = []
    last_result: Optional[str] = None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(obj, dict):
            continue
        if obj.get("type") == "turn.failed":
            err = obj.get("error")
            msg = err.get("message") if isinstance(err, dict) else None
            if isinstance(msg, str) and msg.strip():
                last_result = msg
            continue
        if obj.get("type") == "error":
            msg = obj.get("message")
            if isinstance(msg, str) and msg.strip():
                last_result = msg
            continue
        c = codex_stream_line_to_chunk(obj, stream_shared)
        if c:
            chunks.append(c)
    joined = "".join(chunks)
    if joined.strip():
        return joined
    return last_result or ""


# ── Codex 原生会话存储读取（弹窗"查看对话"用，与 cursor/claude 的原生读取对齐）─────────
# 落盘位置：~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<uuid>.jsonl，文件名 UUID = thread_id。
# 行形态：{timestamp, ordinal, type, payload}，与 exec 实时流不同词表——
# session_meta(payload.cwd/payload.id) / response_item(payload.type: message/reasoning/
# function_call/function_call_output/custom_tool_call[_output]) / event_msg / turn_context /
# token_usage_record。本模块只消费 session_meta 与 response_item。

def codex_sessions_root() -> Path:
    """~/.codex/sessions 根目录。"""
    return Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex") / "sessions"


def _codex_rollout_file_for_thread_id(thread_id: str) -> Optional[Path]:
    """定位某会话的 rollout jsonl：文件名含完整 thread_id（uuid），跨日期目录 glob。"""
    root = codex_sessions_root()
    if not root.is_dir():
        return None
    tid = str(thread_id or "").strip()
    if not tid:
        return None
    try:
        for p in sorted(root.glob(f"**/*{tid}*.jsonl")):
            if p.is_file():
                return p
    except OSError:
        return None
    return None


def extract_codex_rollout_model(raw: str) -> Optional[str]:
    """从 rollout 原文提取当前模型名（最后一条有效 turn_context.payload.model）。

    逐行容错解析：rollout 末行常是半截写入，坏行/非 dict 行一律跳过。
    ``rounds_mode='current'`` 的切片会丢掉轮首的 turn_context，所以模型名必须从
    **完整原文**提取（这正是 ``codex_read_native_session`` 不拿 sliced_raw 提模型的原因）。
    model 缺失或非字符串的 turn_context 不覆盖已有的值；整段读不到返回 None。
    """
    latest: Optional[str] = None
    for line in str(raw or "").splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(o, dict) or o.get("type") != "turn_context":
            continue
        payload = o.get("payload")
        if not isinstance(payload, dict):
            continue
        model = payload.get("model")
        if isinstance(model, str) and model.strip():
            latest = model.strip()
    return latest


def codex_read_session_model(session_id: str) -> Optional[str]:
    """读某 codex 会话的当前模型名；定位不到 rollout 或读不到模型时返回 None。"""
    sid = str(session_id or "").strip()
    if not sid:
        return None
    path = _codex_rollout_file_for_thread_id(sid)
    if path is None:
        return None
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    return extract_codex_rollout_model(raw)


def _codex_message_text(content: Any) -> str:
    """response_item(message).payload.content 取纯文本拼接（content 可能是 str 或块列表）。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for b in content:
            if isinstance(b, dict) and isinstance(b.get("text"), str):
                parts.append(b["text"])
            elif isinstance(b, str):
                parts.append(b)
        return "".join(parts)
    return ""


def _codex_response_item_to_block(payload: Dict[str, Any], state: Dict[str, Any]) -> bool:
    """把一条 response_item 的 payload 并入 state['blocks']（与 codex_feed_agent_blocks 同构产出）。

    只取 role=='assistant' 的 message（role=='user' 不产块，与 claude/cursor 一致，提问另作 preview）。"""
    subtype = payload.get("type")
    if subtype == "message":
        if payload.get("role") != "assistant":
            return False
        txt = _codex_message_text(payload.get("content"))
        if txt.strip():
            state["blocks"].append({"type": "text", "content": txt})
            return True
        return False
    if subtype == "reasoning":
        parts: List[str] = []
        summary = payload.get("summary")
        if isinstance(summary, list):
            for b in summary:
                if isinstance(b, dict) and isinstance(b.get("text"), str):
                    parts.append(b["text"])
        content = payload.get("content")
        if isinstance(content, list):
            for b in content:
                if isinstance(b, dict) and isinstance(b.get("text"), str):
                    parts.append(b["text"])
        txt = "".join(parts)
        if txt.strip():
            state["blocks"].append({"type": "thinking", "content": txt})
            return True
        return False
    if subtype in ("function_call", "custom_tool_call"):
        cid = payload.get("call_id") or payload.get("id")
        name = str(payload.get("name") or "tool")
        raw_args = payload.get("arguments") if subtype == "function_call" else payload.get("input")
        args = _coerce_tool_args_dict(raw_args)
        blk = {
            "type": "tool",
            "tool_name": name,
            "arguments": json.dumps(args, ensure_ascii=False),
            "result": None,
            "status": "running",
        }
        state["blocks"].append(blk)
        state["_last_tool"] = blk
        if isinstance(cid, str) and cid:
            state.setdefault("call_index", {})[cid] = blk
        return True
    if subtype in ("function_call_output", "custom_tool_call_output"):
        cid = payload.get("call_id") or payload.get("id")
        blk = None
        if isinstance(cid, str) and cid:
            blk = state.get("call_index", {}).get(cid)
        if not isinstance(blk, dict):
            blk = state.get("_last_tool")
        if not isinstance(blk, dict):
            return False
        out = payload.get("output")
        if isinstance(out, str):
            text_out = out
        elif out is not None:
            try:
                text_out = json.dumps(out, ensure_ascii=False)[:2000]
            except (TypeError, ValueError):
                text_out = ""
        else:
            text_out = ""
        blk["result"] = {"stdout": text_out, "success": True}
        blk["status"] = "completed"
        return True
    return False


def codex_rollout_to_agent_blocks(raw: str) -> List[Dict[str, Any]]:
    """把 rollout jsonl 构建成与 claude/cursor 同构的 agent_blocks（text/thinking/tool）。"""
    state: Dict[str, Any] = {"blocks": [], "call_index": {}, "_last_tool": None}
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(o, dict) or o.get("type") != "response_item":
            continue
        payload = o.get("payload")
        if isinstance(payload, dict):
            _codex_response_item_to_block(payload, state)
    for blk in state["blocks"]:
        if blk.get("type") == "tool" and blk.get("status") == "running":
            blk["status"] = "completed"
    return state["blocks"]


def _codex_line_is_real_user(o: Any) -> bool:
    """rollout 行是否是真实用户一轮（本轮起点）：response_item + message + role=='user'。"""
    if not isinstance(o, dict) or o.get("type") != "response_item":
        return False
    payload = o.get("payload")
    return isinstance(payload, dict) and payload.get("type") == "message" and payload.get("role") == "user"


def _codex_first_user_prompt(raw: str) -> str:
    """切片内第一条真实用户提问的干净文本（作 prompt_preview）。"""
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if _codex_line_is_real_user(o):
            txt = _codex_message_text((o.get("payload") or {}).get("content")).strip()
            if txt:
                return txt[:200] + ("..." if len(txt) > 200 else "")
    return ""


def _codex_slice_rollout_by_rounds(raw: str, rounds_mode: str) -> Tuple[str, int, int]:
    """按真实用户边界切 rollout 原文。返回 (sliced_raw, total_rounds, shown_from_round)。
    'current'：最后一个真实 user 边界 → 末尾；'all'：整段。"""
    lines = raw.splitlines()
    starts: List[int] = []
    for i, line in enumerate(lines):
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if _codex_line_is_real_user(o):
            starts.append(i)
    total_rounds = len(starts)
    if rounds_mode != "current" or not starts:
        return raw, total_rounds, 0
    last = starts[-1]
    return "\n".join(lines[last:]), total_rounds, max(0, total_rounds - 1)


def codex_read_native_session(
    abs_cwd: Optional[str], session_id: str, rounds_mode: str = "all"
) -> Optional[Dict[str, Any]]:
    """读取某 codex 会话 rollout → agent_blocks（与 cursor_read_native_session 同形，供弹窗查看）。

    ``session_id`` 即 thread_id。``abs_cwd`` 当前未用于定位（rollout 文件名自带 thread_id、天然唯一）；
    保留形参只为与 cursor/claude 的读取函数签名一致。
    rounds_mode='current'：只回当前轮（最后一个真实 user 边界→末尾）；'all'：整段。附 round_meta。"""
    sid = str(session_id or "").strip()
    if not sid:
        return None
    path = _codex_rollout_file_for_thread_id(sid)
    if path is None:
        return None
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    mode = str(rounds_mode or "all").strip().lower()
    sliced_raw, total_rounds, shown_from = _codex_slice_rollout_by_rounds(raw, mode)
    return {
        "session_id": sid,
        # 模型名取完整原文（不是 sliced_raw）：current 轮切片会丢掉轮首 turn_context。
        "model": extract_codex_rollout_model(raw),
        "agent_blocks": codex_rollout_to_agent_blocks(sliced_raw),
        "prompt_preview": _codex_first_user_prompt(sliced_raw),
        "round_meta": {
            "rounds_mode": "current" if mode == "current" else "all",
            "total_rounds": total_rounds,
            "shown_from_round": shown_from,
            "has_more": mode == "current" and total_rounds > 1,
        },
    }


def codex_session_file_summary(path: Path) -> Optional[Dict[str, Any]]:
    """读单个 rollout 文件，汇总会话元信息（不展开全部消息）。"""
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    session_id = ""
    cwd = ""
    first_prompt = ""
    last_text = ""
    msg_count = 0
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            o = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(o, dict):
            continue
        t = o.get("type")
        if t == "session_meta":
            payload = o.get("payload")
            if isinstance(payload, dict):
                if not cwd and isinstance(payload.get("cwd"), str):
                    cwd = payload["cwd"]
                if not session_id and isinstance(payload.get("id"), str):
                    session_id = payload["id"]
        elif t == "response_item":
            payload = o.get("payload")
            if isinstance(payload, dict) and payload.get("type") == "message":
                txt = _codex_message_text(payload.get("content")).strip()
                if txt:
                    msg_count += 1
                    if payload.get("role") == "user" and not first_prompt:
                        first_prompt = txt
                    last_text = txt
        elif t == "event_msg":
            payload = o.get("payload")
            if isinstance(payload, dict):
                et = payload.get("type")
                if et == "user_message":
                    txt = str(payload.get("message") or "").strip()
                    if txt:
                        msg_count += 1
                        if not first_prompt:
                            first_prompt = txt
                        last_text = txt
                elif et == "agent_message":
                    txt = str(payload.get("message") or "").strip()
                    if txt:
                        msg_count += 1
                        last_text = txt
    if not session_id:
        m = re.search(
            r"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$",
            path.stem,
        )
        session_id = m.group(1) if m else path.stem
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return {
        "session_id": session_id,
        "cwd": cwd,
        "prompt_preview": first_prompt[:200],
        "last_message_preview": last_text[:200],
        "message_count": msg_count,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)),
        "_mtime": mtime,
        "_raw": raw,
    }


def codex_list_native_sessions(
    abs_cwd: Optional[str],
    *,
    keyword: str = "",
    updated_after: float = 0.0,
    updated_before: float = 0.0,
    running_ids: Optional[set] = None,
    limit: int = 20,
) -> List[Dict[str, Any]]:
    """实时列出 codex 原生会话（按 mtime 倒序），支持 cwd/keyword/时间/running 过滤。

    与 claude_list_native_sessions 同构（codex rollout 不像 cursor 那样按 cwd 分目录存放，
    故 cwd 过滤是读出 session_meta.payload.cwd 后按值比对，而非按目录直取）。"""
    running_ids = running_ids or set()
    kw = (keyword or "").strip().lower()
    root = codex_sessions_root()
    out: List[Dict[str, Any]] = []
    if root.is_dir():
        try:
            files = sorted(root.glob("**/*.jsonl"))
        except OSError:
            files = []
        for f in files:
            s = codex_session_file_summary(f)
            if not s:
                continue
            if abs_cwd and s.get("cwd") and s["cwd"] != abs_cwd:
                continue
            if updated_after and s["_mtime"] < updated_after:
                continue
            if updated_before and s["_mtime"] > updated_before:
                continue
            from .session_metadata import read_session_metadata
            meta = read_session_metadata("codex", s["session_id"])
            if meta.get("title"):
                s["title"] = meta["title"]
                if meta.get("title_source"):
                    s["title_source"] = meta["title_source"]
            if kw and kw not in (str(s.get("title") or "") + " " + (s.get("_raw") or "")).lower():
                continue
            s["running"] = s["session_id"] in running_ids
            s["source"] = "native"
            s.pop("_raw", None)
            out.append(s)
    out.sort(key=lambda x: x.get("_mtime") or 0.0, reverse=True)
    for s in out:
        s.pop("_mtime", None)
    return out[: max(1, min(int(limit or 20), 100))]
