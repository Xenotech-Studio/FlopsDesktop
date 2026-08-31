"""Cursor Agent CLI detection and stream-json parsing.

官方安装同时在 PATH 上提供 ``cursor-agent``（规范名）与 ``agent``（通用别名，指向同一二进制）。
Headless 调用是**裸命令 + 顶层选项**：``cursor-agent -p --output-format stream-json ... <prompt>``，
**没有子命令**（``chat`` 从来不是它的子命令 —— 之前误加的 ``chat`` 会被当成 prompt 位置参数吞掉）。
不再探测 ``cursor`` 可执行文件。
"""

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


def resolve_cursor_agent_cli() -> Tuple[Optional[str], List[str]]:
    """
    本机 Cursor Agent CLI 可执行文件 + 子命令前缀。

    优先探测 ``cursor-agent``（规范名），回退 ``agent``（通用别名，指向同一二进制）——
    ``agent`` 名字太泛、可能撞上机器上无关的同名程序，故规范名优先。
    子命令前缀恒为空 ``[]``：headless 是裸命令 + 顶层选项
    ``cursor-agent -p --output-format stream-json ... <prompt>``，**没有子命令**
    （``chat`` 不是子命令，之前误加会被当 prompt 位置参数吞掉）。

    都不在 PATH 时返回 ``(None, [])``。
    """
    exe = shutil.which("cursor-agent") or shutil.which("agent")
    if exe:
        return exe, []
    return None, []


def invalidate_cursor_cli_availability_cache() -> None:
    """安装 Cursor CLI 后如需立即生效可调用（一般 TTL 内会自动刷新）。"""
    global _cursor_available_cache
    _cursor_available_cache = None


def cursor_cli_available(force_refresh: bool = False) -> bool:
    """True if ``cursor-agent``/``agent`` 在 PATH 上且 ``--help`` 成功。"""
    global _cursor_available_cache
    now = time.monotonic()
    if not force_refresh and _cursor_available_cache is not None:
        ok, t0 = _cursor_available_cache
        if now - t0 < _CURSOR_CHECK_TTL_SEC:
            return ok
    exe, _prefix = resolve_cursor_agent_cli()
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
        r = subprocess.run([exe, "--help"], **kw)
        ok = r.returncode == 0
        _cursor_available_cache = (ok, now)
        return ok
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        _cursor_available_cache = (False, now)
        return False


def cursor_cli_path() -> Optional[str]:
    """PATH 上的 ``cursor-agent``/``agent`` 可执行文件路径；无则 None。"""
    exe, _ = resolve_cursor_agent_cli()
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


_CURSOR_TOOL_CALL_ORDER = (
    "shellToolCall",
    "readToolCall",
    "editToolCall",
    "grepToolCall",
    "lsToolCall",
    "globToolCall",
    "todoToolCall",
    "updateTodosToolCall",
    "writeToolCall",
    "deleteToolCall",
)


def _tool_call_key_to_label(key: str) -> str:
    k = str(key or "")
    if k.endswith("ToolCall"):
        return k[: -len("ToolCall")].lower()
    return k.lower() or "tool"


def _extract_cursor_tool_call_name_args(obj: Dict[str, Any]) -> Tuple[str, Dict[str, Any]]:
    """解析 Cursor stream-json 的 ``tool_call`` 嵌套结构（``shellToolCall.args`` 等）或旧版顶层 ``name``/``args``。"""
    legacy = obj.get("name") or obj.get("tool_name")
    if isinstance(legacy, str) and legacy.strip():
        raw = obj.get("arguments") or obj.get("args") or {}
        return legacy.strip(), _coerce_tool_args_dict(raw)
    tc = obj.get("tool_call")
    if not isinstance(tc, dict):
        return "tool_call", {}
    for k in _CURSOR_TOOL_CALL_ORDER:
        inner = tc.get(k)
        if not isinstance(inner, dict):
            continue
        args = inner.get("args")
        d = _coerce_tool_args_dict(args if isinstance(args, dict) else {})
        return _tool_call_key_to_label(k), d
    for k, inner in tc.items():
        if isinstance(inner, dict) and "args" in inner:
            d = _coerce_tool_args_dict(inner.get("args"))
            return _tool_call_key_to_label(str(k)), d
    return "tool", {}


def _compact_cursor_native_stream_tool_line(tool_name: str, d: Dict[str, Any]) -> Optional[str]:
    """Cursor 官方 CLI ``tool_call.*ToolCall.args`` 的一行摘要（与 tarq.net 文档中的 jq 分支对应）。"""
    n = (tool_name or "").strip().lower()
    if n == "shell":
        cmd = str(d.get("command") or "").strip()
        cwd = str(d.get("cwd") or "").strip()
        if not cmd:
            return None
        extra = f" · cwd {_trunc_cli(cwd, 40)}" if cwd else ""
        return _trunc_cli(f"$ {cmd}{extra}", 120)
    if n == "read":
        path = str(d.get("path") or "").strip()
        if not path:
            return None
        off, lim = d.get("offset"), d.get("limit")
        if off is not None or lim is not None:
            return _trunc_cli(f"读取 {path} (offset={off}, limit={lim})", 120)
        return f"读取 {_trunc_cli(path, 88)}"
    if n == "edit":
        path = str(d.get("path") or "").strip()
        return f"编辑 {_trunc_cli(path, 88)}" if path else None
    if n == "grep":
        pat = str(d.get("pattern") or "").strip()
        path = str(d.get("path") or "").strip()
        if pat and path:
            return _trunc_cli(f"grep {pat!r} · {path}", 120)
        if pat:
            return _trunc_cli(f"grep {pat!r}", 120)
        return None
    if n == "ls":
        path = str(d.get("path") or "").strip()
        return f"列出 {_trunc_cli(path, 88)}" if path else None
    if n == "glob":
        gp = str(d.get("globPattern") or "").strip()
        td = str(d.get("targetDirectory") or "").strip()
        if gp and td:
            return _trunc_cli(f"glob {gp} · {td}", 120)
        if gp:
            return _trunc_cli(f"glob {gp}", 120)
        return None
    if n == "todo":
        merge = d.get("merge")
        todos = d.get("todos")
        n_t = len(todos) if isinstance(todos, list) else 0
        mode = "merge" if merge else "create"
        return f"待办 {mode} · {n_t} 项"
    if n == "updatetodos":
        merge = d.get("merge")
        todos = d.get("todos")
        n_t = len(todos) if isinstance(todos, list) else 0
        mode = "merge" if merge else "create"
        return f"更新待办 {mode} · {n_t} 项"
    if n == "write":
        path = str(d.get("path") or "").strip()
        ft = d.get("fileText")
        nch = len(ft) if isinstance(ft, str) else 0
        if path:
            return f"写入 {_trunc_cli(path, 56)}（{nch} 字符）"
        return None
    if n == "delete":
        path = str(d.get("path") or "").strip()
        return f"删除 {_trunc_cli(path, 88)}" if path else None
    return None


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
    if n == "local_delete":
        p = str(d.get("path") or d.get("file_path") or "").strip()
        ds = str(d.get("description") or "").strip()
        if p and ds:
            return _trunc_cli(f"删除 {_trunc_cli(p, 56)} · {ds}", 120)
        return f"删除 {_trunc_cli(p, 88)}" if p else None
    if n == "local_powershell_help":
        return "PowerShell 语法参考"
    if n == "local_write_file":
        path = str(d.get("path") or d.get("file_path") or "").strip()
        return f"写入 {_trunc_cli(path, 88)}" if path else None
    if n == "local_edit_file":
        path = str(d.get("path") or d.get("file_path") or "").strip()
        return f"编辑 {_trunc_cli(path, 88)}" if path else None
    if n == "local_file_to_attachment_url":
        path = str(d.get("path") or d.get("file_path") or "").strip()
        return f"上传为附件 URL · {_trunc_cli(path, 72)}" if path else "上传为附件 URL"
    if n == "local_url_to_workspace_file":
        u = str(d.get("url") or "").strip()
        dest = str(d.get("directory") or d.get("dest_dir") or "").strip()
        if u and dest:
            return f"下载到本地 · {_trunc_cli(dest, 40)} ← {_trunc_cli(u, 56)}"
        return f"下载到本地 · {_trunc_cli(u or dest, 100)}" if (u or dest) else None
    if n in ("fetch_url_rendered", "read_page_subagent", "read_page_raw", "read_pages"):
        # items:[{url}] 是工具的正式形态；urls / url 是 tool-test 与旧调用的简写形态
        items = d.get("items")
        if isinstance(items, list) and items:
            first = items[0]
            u0 = str((first.get("url") if isinstance(first, dict) else "") or "").strip()
            if u0:
                return f"阅读 {_trunc_cli(u0, 80)}"
        urls = d.get("urls")
        if isinstance(urls, list) and urls:
            u = str(urls[0] or "").strip()
            if u:
                return f"阅读 {_trunc_cli(u, 80)}"
        u2 = str(d.get("url") or "").strip()
        return f"阅读 {_trunc_cli(u2, 80)}" if u2 else None
    if n == "fetch_url":
        u = str(d.get("url") or "").strip()
        if not u:
            urls = d.get("urls")
            if isinstance(urls, list) and urls:
                u = str(urls[0] or "").strip()
        return f"取回 {_trunc_cli(u, 80)}" if u else None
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
    native = _compact_cursor_native_stream_tool_line(n, d)
    if native:
        return native
    return None


def format_cursor_tool_call_step(obj: Dict[str, Any]) -> str:
    """Format a tool_call started event for streaming: 单行摘要（CLI 不比 GUI 卡片展开全部细节）。"""
    name, d = _extract_cursor_tool_call_name_args(obj)
    if not name:
        name = "tool_call"
    summary = _compact_tool_line(name, d)
    if summary:
        return f"\n调用工具: {name} — {summary}\n"
    if d:
        args_str = json.dumps(d, ensure_ascii=True)[:120].strip()
        if len(args_str) > 80:
            args_str = args_str[:77] + "..."
        return f"\n调用工具: {name}（{args_str}）\n"
    return f"\n调用工具: {name}\n"


def cursor_stream_line_to_chunk(obj: Dict[str, Any], stream_shared: Dict[str, Any]) -> Optional[str]:
    """
    将单行 stream-json 对象转为与 ``run_cursor_agent`` 流式输出一致的片段。

    ``stream_shared`` 须含 ``assistant_emitted``（str），用于与流式相同的累计快照去重。
    ``type==result`` 返回 ``None``（最终正文由 ``extract_cursor_stream_json_text`` 另行处理）。
    """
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
                        emitted = str(stream_shared.get("assistant_emitted") or "")
                        if text.startswith(emitted):
                            to_send = text[len(emitted) :]
                            stream_shared["assistant_emitted"] = text
                        elif emitted and emitted.startswith(text):
                            to_send = None
                        elif emitted and text in emitted and len(text) >= 80:
                            to_send = None
                        elif (
                            emitted
                            and len(text) >= 200
                            and len(emitted) >= 200
                            and emitted in text
                            and len(text) <= int(len(emitted) * 1.12) + 80
                        ):
                            to_send = None
                            stream_shared["assistant_emitted"] = text
                        else:
                            to_send = text
                            stream_shared["assistant_emitted"] = emitted + text
    elif obj.get("type") == "result":
        return None
    elif obj.get("type") == "tool_call" and obj.get("subtype") == "started":
        to_send = format_cursor_tool_call_step(obj)
    return to_send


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


def _cursor_tool_result_output(obj: Dict[str, Any]) -> str:
    """尽力从 cursor tool_call 完成事件里取输出文本（字段形态未在本机实测，多路兜底）。"""
    for k in ("output", "result", "stdout", "content"):
        v = obj.get(k)
        if isinstance(v, str) and v.strip():
            return v
        if isinstance(v, dict):
            for kk in ("output", "stdout", "content", "text"):
                vv = v.get(kk)
                if isinstance(vv, str) and vv.strip():
                    return vv
    tc = obj.get("tool_call")
    if isinstance(tc, dict):
        for _k, inner in tc.items():
            if isinstance(inner, dict):
                for kk in ("result", "output", "stdout", "content"):
                    vv = inner.get(kk)
                    if isinstance(vv, str) and vv.strip():
                        return vv
    return ""


def cursor_agent_blocks_init() -> Dict[str, Any]:
    """增量构建 cursor 子 agent block 数组的状态（含 assistant 累计去重用的 assistant_emitted）。"""
    return {"blocks": [], "assistant_emitted": "", "_last_tool": None}


def cursor_feed_agent_blocks(obj: Dict[str, Any], state: Dict[str, Any]) -> bool:
    """喂一条 cursor stream-json 对象，原地更新 state['blocks']；有变化返回 True。

    与 claude 同构产出 {type:'text'|'tool', ...}。assistant 文本走与流式相同的累计快照去重，
    增量并入末尾文本块（被工具块打断后自然起新文本块）；tool_call started 产出工具块入参，
    completed/result/error 尽力回填输出（字段形态待 cursor 执行端实测）。
    """
    t = obj.get("type")
    if t == "assistant":
        delta = cursor_stream_line_to_chunk(obj, state)
        if delta:
            if state["blocks"] and state["blocks"][-1].get("type") == "text":
                state["blocks"][-1]["content"] += delta
            else:
                state["blocks"].append({"type": "text", "content": delta})
            return True
        return False
    if t == "tool_call" and obj.get("subtype") == "started":
        name, args = _extract_cursor_tool_call_name_args(obj)
        blk = {
            "type": "tool",
            "tool_name": name or "tool",
            "arguments": json.dumps(args or {}, ensure_ascii=False),
            "result": None,
            "status": "running",
        }
        state["blocks"].append(blk)
        state["_last_tool"] = blk
        return True
    if t == "tool_call" and obj.get("subtype") in ("completed", "result", "finished", "success", "error"):
        blk = state.get("_last_tool")
        if isinstance(blk, dict) and blk.get("status") == "running":
            out = _cursor_tool_result_output(obj)
            blk["result"] = {"stdout": out, "success": obj.get("subtype") != "error"}
            blk["status"] = "completed"
            return True
    return False


def cursor_finalize_agent_blocks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    """收尾：仍 running 的工具块标记 completed（best-effort）。返回 blocks 列表。"""
    for blk in state["blocks"]:
        if blk.get("type") == "tool" and blk.get("status") == "running":
            blk["status"] = "completed"
    return state["blocks"]


def cursor_stream_json_to_agent_blocks(raw_stdout: str) -> List[Dict[str, Any]]:
    """从完整 stream-json stdout 构建 cursor 子 agent block 数组（定稿用，供 result.agent_blocks）。"""
    state = cursor_agent_blocks_init()
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        cursor_feed_agent_blocks(obj, state)
    return cursor_finalize_agent_blocks(state)


def extract_cursor_stream_json_text(raw_stdout: str) -> str:
    """从 stream-json 取与流式一致的完整正文（供最终 tool_result）。

    使用与 ``run_cursor_agent`` 流式相同的 assistant 去重逻辑，并穿插 ``tool_call`` 摘要行。
    若仅有 ``type==result`` 而无可解析的 assistant/工具行（极少见），再退回 ``result`` 字符串。
    """
    stream_shared: Dict[str, Any] = {"assistant_emitted": ""}
    chunks: List[str] = []
    last_result: Optional[str] = None
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
            if obj.get("type") == "result":
                r = obj.get("result")
                if isinstance(r, str) and r.strip():
                    last_result = r
                continue
            c = cursor_stream_line_to_chunk(obj, stream_shared)
            if c:
                chunks.append(c)
        except (json.JSONDecodeError, TypeError):
            continue
    joined = "".join(chunks)
    if joined.strip():
        return joined
    return last_result or ""
