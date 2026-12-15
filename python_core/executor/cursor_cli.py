"""Cursor Agent CLI detection and stream-json parsing.

官方安装同时在 PATH 上提供 ``cursor-agent``（规范名）与 ``agent``（通用别名，指向同一二进制）。
Headless 调用是**裸命令 + 顶层选项**：``cursor-agent -p --output-format stream-json ... <prompt>``，
**没有子命令**（``chat`` 从来不是它的子命令 —— 之前误加的 ``chat`` 会被当成 prompt 位置参数吞掉）。
不再探测 ``cursor`` 可执行文件。
"""

from __future__ import annotations

import json
import re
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


def _cursor_result_to_text(res: Any) -> str:
    """把 tool_call.{xxxToolCall}.result.{success|error} 的结果体转成一行/一段可读输出。

    实测(2026-09-02)：shell 的 success 有 stdout/stderr/exitCode；glob 等是结构化 dict(files/totalFiles…)。
    优先取 stdout(+stderr)，否则常见文本字段，再否则 compact json 截断兜底。"""
    if isinstance(res, str):
        return res
    if isinstance(res, dict):
        out = res.get("stdout")
        if isinstance(out, str) and out.strip():
            err = res.get("stderr")
            return out + (("\n" + err) if isinstance(err, str) and err.strip() else "")
        for kk in ("output", "content", "text", "message"):
            vv = res.get(kk)
            if isinstance(vv, str) and vv.strip():
                return vv
        try:
            return json.dumps(res, ensure_ascii=False)[:2000]
        except (TypeError, ValueError):
            return ""
    return ""


def _cursor_tool_result_output(obj: Dict[str, Any]) -> Tuple[str, bool]:
    """从 cursor tool_call 完成事件取 (输出文本, 成功bool)。

    实测真实形态：``tool_call.{xxxToolCall}.result.{success|error}``（success/error 二选一，决定成败）。
    旧版 / 顶层字段作兜底。"""
    tc = obj.get("tool_call")
    if isinstance(tc, dict):
        for _k, inner in tc.items():
            if not isinstance(inner, dict):
                continue
            res = inner.get("result")
            if isinstance(res, dict):
                if "error" in res:
                    return _cursor_result_to_text(res.get("error")), False
                if "success" in res:
                    return _cursor_result_to_text(res.get("success")), True
            # 少数无 result 包裹时 inner 直接带 stdout 等
            direct = _cursor_result_to_text(inner)
            if direct:
                return direct, True
    for k in ("output", "result", "stdout", "content"):
        v = obj.get(k)
        if isinstance(v, str) and v.strip():
            return v, obj.get("subtype") != "error"
        if isinstance(v, dict):
            txt = _cursor_result_to_text(v)
            if txt:
                return txt, obj.get("subtype") != "error"
    return "", obj.get("subtype") != "error"


def cursor_agent_blocks_init() -> Dict[str, Any]:
    """增量构建 cursor 子 agent block 数组的状态（assistant 累计去重用 assistant_emitted；
    tool_index 按 call_id 配对 started↔completed，_last_tool 作无 call_id 时的兜底）。"""
    return {"blocks": [], "assistant_emitted": "", "_last_tool": None, "tool_index": {}}


def cursor_feed_agent_blocks(obj: Dict[str, Any], state: Dict[str, Any]) -> bool:
    """喂一条 cursor stream-json 对象，原地更新 state['blocks']；有变化返回 True。

    与 claude 同构产出 {type:'text'|'thinking'|'tool', ...}：
    - assistant 文本走与流式相同的累计快照去重，增量并入末尾文本块（被工具/思考块打断后自然起新块）；
    - thinking(subtype=delta) 是**增量碎片**，直接 concat 进末尾思考块（claude 无此独立事件，此处补齐）；
    - tool_call started 产出工具块入参并按 call_id 登记；completed 按 call_id（并行多工具时不错配）
      回填 result，成败由 result.{success|error} 决定。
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
    if t == "thinking":
        txt = obj.get("text")
        if isinstance(txt, str) and txt:
            if state["blocks"] and state["blocks"][-1].get("type") == "thinking":
                state["blocks"][-1]["content"] += txt
            else:
                state["blocks"].append({"type": "thinking", "content": txt})
            return True
        return False
    if t == "tool_call":
        st = obj.get("subtype")
        cid = obj.get("call_id")
        if st == "started":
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
            if isinstance(cid, str) and cid:
                state.setdefault("tool_index", {})[cid] = blk
            return True
        # 完成/结果：优先按 call_id 配对（cursor 会并行多个 started 再逐个 completed），回退最近工具块
        blk = None
        if isinstance(cid, str) and cid:
            blk = state.get("tool_index", {}).get(cid)
        if not isinstance(blk, dict):
            blk = state.get("_last_tool")
        if isinstance(blk, dict) and blk.get("status") == "running":
            out, success = _cursor_tool_result_output(obj)
            blk["result"] = {"stdout": out, "success": success}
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


# ── Cursor 原生会话存储读取（弹窗"查看对话"用，与 claude get_claude_agent_session 对齐）────────
# 落盘位置：~/.cursor/projects/<slug>/agent-transcripts/<sid>/<sid>.jsonl（另有 chats/<hash>/<sid>/store.db
# 是 SQLite，本模块不用它）。slug = cwd 去前导 '/' 再把 '/' 与 '.' 换成 '-'（与 claude 编码同规则）。
# 转写格式 ≠ 实时 stream-json：每行 {role:'user'|'assistant', message:{content:[块]}}，块为
# {type:'text',text} / {type:'tool_use',name,input}。**tool_result 不落盘** → 工具块只有入参、状态直接
# completed(best-effort)。每个 role=='user' 行都是**真实一轮**（正文包 <user_query>/<image_files>），
# 无 claude 那种 tool_result 伪装成 user，故当前轮边界 = 最后一个 role=='user' 行。

def cursor_projects_root() -> Path:
    """~/.cursor/projects 根目录。"""
    return Path.home() / ".cursor" / "projects"


def cursor_encode_cwd(abs_cwd: str) -> str:
    """把绝对 cwd 编码成 ~/.cursor/projects 下的目录名（去前导 '/'，'/' 与 '.' → '-'）。"""
    s = str(abs_cwd or "").rstrip("/").lstrip("/")
    return re.sub(r"[/.]", "-", s)


def _cursor_transcript_file_for_sid(abs_cwd: Optional[str], session_id: str) -> Optional[Path]:
    """定位某会话的转写 jsonl。给 cwd 先按 slug 直取；否则扫所有 project 目录找 agent-transcripts/<sid>/。"""
    root = cursor_projects_root()
    if not root.is_dir():
        return None
    sid = str(session_id or "").strip()
    if not sid:
        return None
    if abs_cwd:
        p = root / cursor_encode_cwd(abs_cwd) / "agent-transcripts" / sid / f"{sid}.jsonl"
        if p.is_file():
            return p
    try:
        for proj in root.iterdir():
            if not proj.is_dir():
                continue
            p = proj / "agent-transcripts" / sid / f"{sid}.jsonl"
            if p.is_file():
                return p
    except OSError:
        return None
    return None


def _cursor_transcript_line_is_real_user(o: Any) -> bool:
    """转写行是否是真实用户一轮（本轮起点）。cursor 转写里 role=='user' 即真实轮（无 tool_result 伪装）。"""
    return isinstance(o, dict) and o.get("role") == "user"


_CURSOR_USER_QUERY_RE = re.compile(r"<user_query>\s*(.*?)\s*</user_query>", re.DOTALL)


def _cursor_clean_user_text(content: Any) -> str:
    """从 user 行 message.content 取干净的提问文本：优先 <user_query>…</user_query> 内文，
    否则去掉 <timestamp>…</timestamp> 后的剩余文本（图片轮回落到 <image_files> 标记的简述）。"""
    if not isinstance(content, list):
        return ""
    raw = "".join(
        b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text"
    )
    m = _CURSOR_USER_QUERY_RE.search(raw)
    if m:
        return m.group(1).strip()
    cleaned = re.sub(r"<timestamp>.*?</timestamp>", "", raw, flags=re.DOTALL).strip()
    return cleaned


def _cursor_first_user_query(raw: str) -> str:
    """切片内第一条真实用户提问的干净文本（作 prompt_preview）。"""
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if _cursor_transcript_line_is_real_user(o):
            txt = _cursor_clean_user_text((o.get("message") or {}).get("content"))
            if txt:
                return txt[:200] + ("..." if len(txt) > 200 else "")
    return ""


def _cursor_slice_transcript_by_rounds(raw: str, rounds_mode: str) -> Tuple[str, int, int]:
    """按真实用户边界切转写。返回 (sliced_raw, total_rounds, shown_from_round)。
    'current'：最后一个 role=='user' 行 → 末尾（本轮提问 + 其后全部）；'all'：整段。"""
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
        if _cursor_transcript_line_is_real_user(o):
            starts.append(i)
    total_rounds = len(starts)
    if rounds_mode != "current" or not starts:
        return raw, total_rounds, 0
    last = starts[-1]
    return "\n".join(lines[last:]), total_rounds, max(0, total_rounds - 1)


def cursor_transcript_to_agent_blocks(raw: str) -> List[Dict[str, Any]]:
    """把转写 jsonl 构建成与 claude 同构的 agent_blocks（text/thinking/tool）。

    只取 role=='assistant' 行的 content：text→文本块，tool_use→工具块（入参齐、无结果、状态 completed），
    thinking→思考块（转写通常不含，兜底支持）。role=='user' 行不产块（与 claude 一致，提问另作 preview）。"""
    blocks: List[Dict[str, Any]] = []
    for line in raw.splitlines():
        s = line.strip()
        if not s:
            continue
        try:
            o = json.loads(s)
        except (json.JSONDecodeError, TypeError):
            continue
        if o.get("role") != "assistant":
            continue
        content = (o.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        for b in content:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text":
                txt = b.get("text")
                if isinstance(txt, str) and txt.strip():
                    blocks.append({"type": "text", "content": txt})
            elif bt == "thinking":
                th = b.get("thinking") or b.get("text")
                if isinstance(th, str) and th.strip():
                    blocks.append({"type": "thinking", "content": th})
            elif bt == "tool_use":
                blocks.append({
                    "type": "tool",
                    "tool_name": str(b.get("name") or "tool").strip().lower() or "tool",
                    "arguments": json.dumps(b.get("input") or {}, ensure_ascii=False),
                    "result": None,        # 转写不落 tool_result → best-effort 无结果
                    "status": "completed",
                })
    return blocks


def cursor_read_native_session(
    abs_cwd: Optional[str], session_id: str, rounds_mode: str = "all"
) -> Optional[Dict[str, Any]]:
    """读取某 cursor 会话转写 → agent_blocks（与 claude_read_native_session 同形，供弹窗查看）。

    rounds_mode='current'：只回当前轮（最后一个真实 user 边界→末尾）——弹窗默认；'all'：整段。附 round_meta。"""
    sid = str(session_id or "").strip()
    if not sid:
        return None
    path = _cursor_transcript_file_for_sid(abs_cwd, sid)
    if path is None:
        return None
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    mode = str(rounds_mode or "all").strip().lower()
    sliced_raw, total_rounds, shown_from = _cursor_slice_transcript_by_rounds(raw, mode)
    return {
        "session_id": sid,
        "agent_blocks": cursor_transcript_to_agent_blocks(sliced_raw),
        "prompt_preview": _cursor_first_user_query(sliced_raw),
        "round_meta": {
            "rounds_mode": "current" if mode == "current" else "all",
            "total_rounds": total_rounds,
            "shown_from_round": shown_from,
            "has_more": mode == "current" and total_rounds > 1,
        },
    }


def _cursor_session_file_summary(path: Path, *, known_cwd: str = "") -> Optional[Dict[str, Any]]:
    """Read a single Cursor native transcript JSONL and return bounded real summary fields.

    Never fabricates a title from prompts and never guesses a cwd from the lossy slug dir.
    """
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    sid = path.stem
    first_prompt = ""
    msg_count = 0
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
        role = obj.get("role")
        if role in ("user", "assistant"):
            msg_count += 1
        if role == "user" and not first_prompt:
            msg = obj.get("message")
            if isinstance(msg, dict):
                txt = _cursor_clean_user_text(msg.get("content"))
                if txt:
                    first_prompt = txt
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return {
        "session_id": sid,
        "cwd": known_cwd,
        "prompt_preview": first_prompt[:200],
        "message_count": msg_count,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)),
        "source": "native",
        "_mtime": mtime,
        "_raw": raw,
    }


def cursor_list_native_sessions(
    abs_cwd: Optional[str],
    *,
    keyword: str = "",
    updated_after: float = 0.0,
    updated_before: float = 0.0,
    running_ids: Optional[set] = None,
    limit: int = 20,
) -> List[Dict[str, Any]]:
    """List Cursor native sessions from ~/.cursor/projects/*/agent-transcripts/<sid>/<sid>.jsonl.

    Authoritative titles come strictly from ``read_session_metadata`` (``flops.explicit_title``
    or native ``~/.cursor/chats/*/<sid>/store.db`` ``meta.name``). ``cwd`` is populated only when
    ``abs_cwd`` is explicitly given (slug encoding is lossy so cross-project cwd is never guessed).
    """
    running_ids = running_ids or set()
    kw = (keyword or "").strip().lower()
    root = cursor_projects_root()
    out: List[Dict[str, Any]] = []
    files: List[Path] = []
    if root.is_dir():
        try:
            if abs_cwd:
                proj_dir = root / cursor_encode_cwd(abs_cwd) / "agent-transcripts"
                if proj_dir.is_dir():
                    files = sorted(proj_dir.glob("*/*.jsonl"))
            else:
                files = sorted(root.glob("*/agent-transcripts/*/*.jsonl"))
        except OSError:
            files = []
    from .session_metadata import read_session_metadata
    for f in files:
        if f.parent.name != f.stem:
            continue
        s = _cursor_session_file_summary(f, known_cwd=str(abs_cwd or ""))
        if not s:
            continue
        if updated_after and s["_mtime"] < updated_after:
            continue
        if updated_before and s["_mtime"] > updated_before:
            continue
        meta = read_session_metadata("cursor", s["session_id"])
        if meta.get("title"):
            s["title"] = meta["title"]
            if meta.get("title_source"):
                s["title_source"] = meta["title_source"]
        if kw and kw not in (
            str(s.get("title") or "") + " " + s["session_id"] + " " + (s.get("_raw") or "")
        ).lower():
            continue
        s["running"] = s["session_id"] in running_ids
        s.pop("_raw", None)
        out.append(s)
    out.sort(key=lambda x: x.get("_mtime") or 0.0, reverse=True)
    for s in out:
        s.pop("_mtime", None)
    return out[: max(1, min(int(limit or 20), 100))]
