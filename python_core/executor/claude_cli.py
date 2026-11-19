"""Claude Code CLI detection and stream-json parsing.

官方安装后 PATH 上为 ``claude``，headless 调用形态为 ``claude -p <prompt> --output-format stream-json``。
与 :mod:`cursor_cli` 平行：检测 / 单行 stream-json → 流式片段 / 会话持久化。

与 Cursor 的关键差异：
- Claude 的 ``assistant`` 消息是「按轮完整下发」的内容块（text / thinking / tool_use），
  不是 Cursor 那种累计快照，故无需快照去重——逐块拼接即可。
- 工具结果走独立的 ``user`` 消息（``content[].type == "tool_result"``）。
- ``session_id`` 在 ``system/init`` 与 ``result`` 行均带。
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

_CLAUDE_CHECK_TTL_SEC = 300.0
_claude_available_cache: Optional[Tuple[bool, float]] = None


def resolve_claude_cli() -> Optional[str]:
    """本机 Claude Code CLI：PATH 上的 ``claude``。无则 None。"""
    return shutil.which("claude")


def invalidate_claude_cli_availability_cache() -> None:
    """安装 Claude CLI 后如需立即生效可调用（一般 TTL 内会自动刷新）。"""
    global _claude_available_cache
    _claude_available_cache = None


def claude_cli_available(force_refresh: bool = False) -> bool:
    """True if ``claude`` 在 PATH 上且 ``claude --version`` 成功。"""
    global _claude_available_cache
    now = time.monotonic()
    if not force_refresh and _claude_available_cache is not None:
        ok, t0 = _claude_available_cache
        if now - t0 < _CLAUDE_CHECK_TTL_SEC:
            return ok
    exe = resolve_claude_cli()
    if not exe:
        _claude_available_cache = (False, now)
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
        _claude_available_cache = (ok, now)
        return ok
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        _claude_available_cache = (False, now)
        return False


def claude_cli_path() -> Optional[str]:
    """PATH 上的 ``claude`` 可执行文件路径；无则 None。"""
    return resolve_claude_cli()


def _trunc_cli(s: str, max_len: int) -> str:
    t = (s or "").strip()
    if len(t) <= max_len:
        return t
    if max_len <= 1:
        return "…"
    return t[: max_len - 1] + "…"


def _compact_claude_tool_line(tool_name: str, d: Dict[str, Any]) -> Optional[str]:
    """Claude 内置工具 ``tool_use.input`` 的一行摘要（与桌面 ToolBlock 折叠预览同风格）。"""
    n = (tool_name or "").strip()
    if n == "Bash":
        cmd = str(d.get("command") or "").strip()
        if not cmd:
            return None
        return _trunc_cli(f"$ {cmd}", 120)
    if n == "Read":
        path = str(d.get("file_path") or d.get("path") or "").strip()
        if not path:
            return None
        off, lim = d.get("offset"), d.get("limit")
        if off is not None or lim is not None:
            return _trunc_cli(f"读取 {path} (offset={off}, limit={lim})", 120)
        return f"读取 {_trunc_cli(path, 88)}"
    if n in ("Edit", "MultiEdit"):
        path = str(d.get("file_path") or d.get("path") or "").strip()
        return f"编辑 {_trunc_cli(path, 88)}" if path else None
    if n == "Write":
        path = str(d.get("file_path") or d.get("path") or "").strip()
        content = d.get("content")
        nch = len(content) if isinstance(content, str) else 0
        if path:
            return f"写入 {_trunc_cli(path, 56)}（{nch} 字符）"
        return None
    if n == "NotebookEdit":
        path = str(d.get("notebook_path") or d.get("file_path") or "").strip()
        return f"编辑笔记本 {_trunc_cli(path, 80)}" if path else None
    if n == "Grep":
        pat = str(d.get("pattern") or "").strip()
        path = str(d.get("path") or "").strip()
        if pat and path:
            return _trunc_cli(f"grep {pat!r} · {path}", 120)
        if pat:
            return _trunc_cli(f"grep {pat!r}", 120)
        return None
    if n == "Glob":
        gp = str(d.get("pattern") or "").strip()
        path = str(d.get("path") or "").strip()
        if gp and path:
            return _trunc_cli(f"glob {gp} · {path}", 120)
        if gp:
            return _trunc_cli(f"glob {gp}", 120)
        return None
    if n == "TodoWrite":
        todos = d.get("todos")
        n_t = len(todos) if isinstance(todos, list) else 0
        return f"更新待办 · {n_t} 项"
    if n in ("WebFetch",):
        u = str(d.get("url") or "").strip()
        return f"抓取 {_trunc_cli(u, 80)}" if u else None
    if n in ("WebSearch",):
        q = str(d.get("query") or "").strip()
        return _trunc_cli(f"搜索 {q}", 120) if q else None
    if n == "Task":
        desc = str(d.get("description") or "").strip()
        sub = str(d.get("subagent_type") or "").strip()
        if desc and sub:
            return _trunc_cli(f"子任务[{sub}] {desc}", 112)
        if desc:
            return _trunc_cli(f"子任务 {desc}", 112)
        return None
    if n == "Skill":
        sk = str(d.get("skill") or d.get("command") or "").strip()
        return f"技能 {_trunc_cli(sk, 80)}" if sk else None
    return None


def format_claude_tool_use_step(name: str, inp: Dict[str, Any]) -> str:
    """Format a tool_use block for streaming: 单行摘要。"""
    name = (name or "").strip() or "tool"
    summary = _compact_claude_tool_line(name, inp if isinstance(inp, dict) else {})
    if summary:
        return f"\n调用工具: {name} — {summary}\n"
    if isinstance(inp, dict) and inp:
        args_str = json.dumps(inp, ensure_ascii=True)[:120].strip()
        if len(args_str) > 80:
            args_str = args_str[:77] + "..."
        return f"\n调用工具: {name}（{args_str}）\n"
    return f"\n调用工具: {name}\n"


def claude_stream_line_to_chunk(obj: Dict[str, Any], stream_shared: Dict[str, Any]) -> Optional[str]:
    """
    将单行 stream-json 对象转为与 ``run_claude_agent`` 流式输出一致的片段。

    - ``assistant`` 的 text 块逐块发出（每轮完整，无需去重）；tool_use 块发单行摘要。
    - thinking / tool_result / system / result 等不进流式正文（与 Cursor 一致，只发 assistant 叙述 + 工具摘要）。
    """
    t = obj.get("type")
    if t == "assistant":
        msg = obj.get("message")
        if not isinstance(msg, dict):
            return None
        content = msg.get("content")
        if not isinstance(content, list):
            return None
        parts: List[str] = []
        for b in content:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text":
                txt = b.get("text")
                if isinstance(txt, str) and txt:
                    parts.append(txt)
            elif bt == "tool_use":
                parts.append(format_claude_tool_use_step(str(b.get("name") or ""), b.get("input") or {}))
        joined = "".join(parts)
        return joined or None
    return None


def extract_claude_session_id(raw_stdout: str) -> Optional[str]:
    """Extract session_id from Claude stream-json stdout (init / result / any line carrying it)。"""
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


def extract_claude_model(raw_stdout: str) -> Optional[str]:
    """Extract 使用的模型 id from stream-json stdout：优先 system/init 的 model，回退 assistant message.model。"""
    model: Optional[str] = None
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
        if obj.get("type") == "system":
            m = obj.get("model")
            if isinstance(m, str) and m:
                return m
        msg = obj.get("message")
        if isinstance(msg, dict):
            m = msg.get("model")
            if isinstance(m, str) and m and not model:
                model = m
    return model


def persist_claude_session(cwd_path: Path, cwd_input: str, session_id: str, prompt: str) -> None:
    """Append one session record to .flops/claude_sessions.jsonl for list_claude_agent_sessions."""
    dir_path = cwd_path / ".flops"
    dir_path.mkdir(parents=True, exist_ok=True)
    path = dir_path / "claude_sessions.jsonl"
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


def _claude_tool_result_text(content: Any) -> str:
    """tool_result.content 可能是 str，或 [{type:text,text}, {type:image,...}] 列表；取文本拼接。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: List[str] = []
        for b in content:
            if isinstance(b, dict):
                if b.get("type") == "text" and isinstance(b.get("text"), str):
                    parts.append(b["text"])
                elif b.get("type") == "image":
                    parts.append("[image]")
            elif isinstance(b, str):
                parts.append(b)
        return "".join(parts)
    if content is None:
        return ""
    return str(content)


def claude_agent_blocks_init() -> Dict[str, Any]:
    """增量构建子 agent block 数组的状态：blocks 列表 + tool_use_id→工具块索引。"""
    return {"blocks": [], "tool_index": {}}


def claude_feed_agent_blocks(obj: Dict[str, Any], state: Dict[str, Any]) -> bool:
    """喂一条 stream-json 对象，原地更新 state['blocks']；有变化返回 True。

    产出与主 agent 同构的 block：
    - 文本块 {type:'text', content}
    - 思考块 {type:'thinking', content}
    - 工具块 {type:'tool', tool_name, arguments:<json字符串>, result:{stdout,success}|None, status}
    工具输出按 tool_use_id 配对回填到对应工具块。
    """
    t = obj.get("type")
    changed = False
    if t == "assistant":
        msg = obj.get("message")
        if not isinstance(msg, dict):
            return False
        content = msg.get("content")
        if not isinstance(content, list):
            return False
        for b in content:
            if not isinstance(b, dict):
                continue
            bt = b.get("type")
            if bt == "text":
                txt = b.get("text")
                if isinstance(txt, str) and txt:
                    state["blocks"].append({"type": "text", "content": txt})
                    changed = True
            elif bt == "thinking":
                th = b.get("thinking") or b.get("text")
                if isinstance(th, str) and th:
                    state["blocks"].append({"type": "thinking", "content": th})
                    changed = True
            elif bt == "tool_use":
                tid = b.get("id")
                blk = {
                    "type": "tool",
                    "tool_name": str(b.get("name") or "tool"),
                    "arguments": json.dumps(b.get("input") or {}, ensure_ascii=False),
                    "result": None,
                    "status": "running",
                }
                state["blocks"].append(blk)
                if isinstance(tid, str) and tid:
                    state["tool_index"][tid] = blk
                changed = True
    elif t == "attachment":
        # Transcript only: a message the user appended while Claude was working
        # is stored as a queued_command attachment, not as a user line.
        att = obj.get("attachment")
        if isinstance(att, dict) and att.get("type") == "queued_command":
            prompt = att.get("prompt")
            if isinstance(prompt, str) and prompt.strip():
                state["blocks"].append({"type": "user_message", "content": "[追加消息] " + prompt})
                changed = True
    elif t == "user":
        msg = obj.get("message")
        if not isinstance(msg, dict):
            return False
        content = msg.get("content")
        if isinstance(content, list):
            for b in content:
                if isinstance(b, dict) and b.get("type") == "tool_result":
                    tid = b.get("tool_use_id")
                    blk = state["tool_index"].get(tid) if isinstance(tid, str) else None
                    if blk is not None:
                        s = _claude_tool_result_text(b.get("content"))
                        is_err = bool(b.get("is_error"))
                        blk["result"] = {"stdout": s, "success": not is_err}
                        blk["status"] = "completed"
                        changed = True
    return changed


def claude_finalize_agent_blocks(state: Dict[str, Any]) -> List[Dict[str, Any]]:
    """收尾：仍 running 且无 result 的工具块标记 completed（best-effort）。返回 blocks 列表。"""
    for blk in state["blocks"]:
        if blk.get("type") == "tool" and blk.get("status") == "running" and blk.get("result") is None:
            blk["status"] = "completed"
    return state["blocks"]


def claude_stream_json_to_agent_blocks(raw_stdout: str) -> List[Dict[str, Any]]:
    """从完整 stream-json stdout 构建子 agent block 数组（定稿用，供 result.agent_blocks）。"""
    state = claude_agent_blocks_init()
    for line in raw_stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except (json.JSONDecodeError, TypeError):
            continue
        claude_feed_agent_blocks(obj, state)
    return claude_finalize_agent_blocks(state)


# ── 原生会话存储（~/.claude/projects/<编码cwd>/<session-id>.jsonl）实时读取 ──────────
# Claude Code 把每个会话的完整 transcript 落在本机磁盘，是「看会话/查会话」的权威源。
# transcript 行与 live stream-json 同构（type:user/assistant + message），复用上面的 parser。

def claude_projects_root() -> Path:
    """Claude 配置目录下的 projects。"""
    config_dir = os.environ.get("CLAUDE_CONFIG_DIR")
    return (Path(config_dir).expanduser() if config_dir else Path.home() / ".claude") / "projects"


def claude_encode_cwd(abs_cwd: str) -> str:
    """把绝对 cwd 编码成 ~/.claude/projects 下的目录名（claude 规则：'/' 与 '.' → '-'）。"""
    s = str(abs_cwd or "").rstrip("/")
    return re.sub(r"[/.]", "-", s)


def claude_project_dir_for_cwd(abs_cwd: str) -> Path:
    """该 cwd 对应的 claude 项目会话目录。"""
    return claude_projects_root() / claude_encode_cwd(abs_cwd)


def _claude_iter_session_files(abs_cwd: Optional[str]) -> List[Path]:
    """列出会话 transcript 文件：给定 cwd 取该项目目录；否则扫所有项目目录。"""
    root = claude_projects_root()
    if not root.is_dir():
        return []
    if abs_cwd:
        d = claude_project_dir_for_cwd(abs_cwd)
        return sorted(d.glob("*.jsonl")) if d.is_dir() else []
    files: List[Path] = []
    for d in root.iterdir():
        if d.is_dir():
            files.extend(d.glob("*.jsonl"))
    return files


def _claude_first_message_text(blocks_or_content: Any) -> str:
    """从 message.content 取第一段文本（user 的首条 prompt 用）。"""
    if isinstance(blocks_or_content, str):
        return blocks_or_content.strip()
    if isinstance(blocks_or_content, list):
        for b in blocks_or_content:
            if isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str):
                t = b["text"].strip()
                if t:
                    return t
    return ""


def claude_session_file_summary(path: Path) -> Optional[Dict[str, Any]]:
    """读单个 transcript 文件，汇总会话元信息（不展开全部消息）。"""
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    session_id = path.stem
    cwd = ""
    title = ""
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
        t = o.get("type")
        if not cwd and isinstance(o.get("cwd"), str):
            cwd = o["cwd"]
        if t == "ai-title" and isinstance(o.get("aiTitle"), str):
            title = o["aiTitle"]
        elif t in ("user", "assistant"):
            msg_count += 1
            msg = o.get("message")
            if isinstance(msg, dict):
                txt = _claude_first_message_text(msg.get("content"))
                if txt:
                    if t == "user" and not first_prompt:
                        first_prompt = txt
                    last_text = txt
    try:
        mtime = path.stat().st_mtime
    except OSError:
        mtime = 0.0
    return {
        "session_id": session_id,
        "cwd": cwd,
        "title": title,
        "prompt_preview": first_prompt[:200],
        "last_message_preview": last_text[:200],
        "message_count": msg_count,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(mtime)),
        "_mtime": mtime,
        "_raw": raw,
    }


def claude_list_native_sessions(
    abs_cwd: Optional[str],
    *,
    keyword: str = "",
    updated_after: float = 0.0,
    updated_before: float = 0.0,
    running_ids: Optional[set] = None,
    limit: int = 20,
) -> List[Dict[str, Any]]:
    """实时列出 claude 原生会话（按 mtime 倒序），支持 cwd/keyword/时间/running 过滤。"""
    running_ids = running_ids or set()
    kw = (keyword or "").strip().lower()
    out: List[Dict[str, Any]] = []
    for f in _claude_iter_session_files(abs_cwd):
        s = claude_session_file_summary(f)
        if not s:
            continue
        if updated_after and s["_mtime"] < updated_after:
            continue
        if updated_before and s["_mtime"] > updated_before:
            continue
        from .session_metadata import read_explicit_title
        s.update(read_explicit_title("claude", s["session_id"]))
        if kw and kw not in (str(s.get("title") or "") + " " + (s.get("_raw") or "")).lower():
            continue
        s["running"] = s["session_id"] in running_ids
        s.pop("_raw", None)
        out.append(s)
    out.sort(key=lambda x: x.get("_mtime") or 0.0, reverse=True)
    for s in out:
        s.pop("_mtime", None)
    return out[: max(1, min(int(limit or 20), 100))]


def claude_find_session_cwd(session_id: str) -> Optional[str]:
    """跨所有项目目录找 <session_id>.jsonl，读出它记录的 cwd。
    claude `--resume` 按 cwd(项目目录)定位会话——续接必须在该 cwd 下跑，否则 "No conversation found"。
    """
    sid = str(session_id or "").strip()
    if not sid:
        return None
    root = claude_projects_root()
    if not root.is_dir():
        return None
    for d in root.iterdir():
        if not d.is_dir():
            continue
        f = d / f"{sid}.jsonl"
        if not f.is_file():
            continue
        try:
            for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                o = json.loads(line)
                cwd = o.get("cwd")
                if isinstance(cwd, str) and cwd.strip():
                    return cwd.strip()
        except (OSError, json.JSONDecodeError, TypeError):
            return None
        return None
    return None


def _bounded_levenshtein(a: str, b: str, maxd: int = 2) -> int:
    """有界编辑距离：超过 maxd 提前返回 maxd+1（用于近似 session_id 匹配）。"""
    if abs(len(a) - len(b)) > maxd:
        return maxd + 1
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        best = i
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
            cur.append(v)
            if v < best:
                best = v
        if best > maxd:
            return maxd + 1
        prev = cur
    return prev[-1]


def claude_suggest_session_ids(session_id: str, limit: int = 3, maxd: int = 2) -> List[str]:
    """在所有项目目录里找与给定 id 编辑距离 ≤maxd 的现有 session_id（救"记错一两个字符"）。"""
    sid = str(session_id or "").strip()
    if not sid:
        return []
    root = claude_projects_root()
    if not root.is_dir():
        return []
    cands: List[tuple] = []
    for d in root.iterdir():
        if not d.is_dir():
            continue
        for f in d.glob("*.jsonl"):
            other = f.stem
            if other == sid:
                return [other]
            dist = _bounded_levenshtein(sid, other, maxd)
            if dist <= maxd:
                cands.append((dist, other))
    cands.sort(key=lambda x: x[0])
    out: List[str] = []
    seen = set()
    for _d, o in cands:
        if o not in seen:
            seen.add(o)
            out.append(o)
        if len(out) >= limit:
            break
    return out


def claude_stdout_indicates_session_not_found(raw_stdout: str) -> bool:
    """claude resume 未命中 session 的特征串。"""
    return "No conversation found with session ID" in (raw_stdout or "")


def _claude_block_summary_line(idx: int, blk: Dict[str, Any]) -> str:
    """outline 模式：单个 block 压成一行（序号 + 类型 + 工具名/摘要 或文本片段）。"""
    t = blk.get("type")
    if t == "tool":
        name = str(blk.get("tool_name") or "tool")
        try:
            d = json.loads(blk.get("arguments") or "{}")
        except (json.JSONDecodeError, TypeError):
            d = {}
        summ = _compact_claude_tool_line(name, d if isinstance(d, dict) else {}) or ""
        line = f"#{idx} tool:{name}"
        if summ:
            line += f" — {summ}"
        return line
    if t == "thinking":
        return f"#{idx} thinking: {_trunc_cli(str(blk.get('content') or ''), 80)}"
    if t == "user_message":
        return f"#{idx} user: {_trunc_cli(str(blk.get('content') or ''), 80)}"
    return f"#{idx} text: {_trunc_cli(str(blk.get('content') or ''), 80)}"


def _claude_block_search_text(blk: Dict[str, Any]) -> str:
    parts = [str(blk.get("content") or ""), str(blk.get("tool_name") or ""), str(blk.get("arguments") or "")]
    r = blk.get("result")
    if isinstance(r, dict):
        parts.append(str(r.get("stdout") or ""))
    return " ".join(parts).lower()


def claude_select_agent_blocks(
    blocks: List[Dict[str, Any]],
    *,
    mode: str = "outline",
    offset: int = 0,
    limit: int = 0,
    tail: int = 0,
    keyword: str = "",
    context: int = 0,
) -> Dict[str, Any]:
    """按 mode 从 agent_blocks 取子集（避免长会话全量过线）：
    - outline：每 block 一行摘要 + 总数
    - range：offset/limit 或 tail=N
    - grep：keyword 命中 block + 上下 context 个邻居
    - full：全量（带上限标记）
    """
    blocks = blocks or []
    total = len(blocks)
    mode = (mode or "outline").strip().lower()
    if mode == "outline":
        return {"mode": "outline", "total_blocks": total, "outline": [_claude_block_summary_line(i, b) for i, b in enumerate(blocks)]}
    if mode == "grep":
        kw = (keyword or "").strip().lower()
        if not kw:
            return {"mode": "grep", "total_blocks": total, "matched": 0, "blocks": [], "error": "keyword is required for grep mode"}
        ctx = max(0, min(int(context or 0), 10))
        hits = [i for i, b in enumerate(blocks) if kw in _claude_block_search_text(b)]
        sel = set()
        for i in hits:
            for j in range(max(0, i - ctx), min(total, i + ctx + 1)):
                sel.add(j)
        idxs = sorted(sel)
        return {
            "mode": "grep", "total_blocks": total, "matched": len(hits), "returned": len(idxs),
            "blocks": [dict(blocks[i], index=i) for i in idxs],
        }
    if mode == "full":
        # 查看已跑完的 claude 子对话要看完整工作过程；400 上限会把长会话的后段工具步骤 + 结论静默切掉。
        # 提到 1500（覆盖绝大多数会话）；真超限时保留**尾部**（结论/最近工具步骤更重要），并置 truncated。
        cap = 1500
        sel = blocks[-cap:] if total > cap else blocks
        base = max(0, total - len(sel))
        return {"mode": "full", "total_blocks": total, "returned": len(sel), "truncated": total > cap,
                "blocks": [dict(b, index=base + i) for i, b in enumerate(sel)]}
    # range（默认）
    if tail and int(tail) > 0:
        start = max(0, total - int(tail))
        end = total
    else:
        start = max(0, int(offset or 0))
        lim = int(limit or 0) or 30
        end = min(total, start + lim)
    return {"mode": "range", "total_blocks": total, "offset": start, "returned": max(0, end - start),
            "blocks": [dict(blocks[i], index=i) for i in range(start, end)]}


def claude_extract_pending_question(blocks: List[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """若子 agent 在用 AskUserQuestion 向用户提问（headless 下会得到占位、把问题抛出后结束本轮），
    返回 {questions:[...]} 供上层结构化呈现/桥接。取最后一个 AskUserQuestion 工具步的 input.questions。
    """
    last = None
    for b in blocks or []:
        if isinstance(b, dict) and b.get("type") == "tool" and str(b.get("tool_name") or "") == "AskUserQuestion":
            last = b
    if not last:
        return None
    try:
        args = json.loads(last.get("arguments") or "{}")
    except (json.JSONDecodeError, TypeError):
        args = {}
    qs = args.get("questions") if isinstance(args, dict) else None
    if isinstance(qs, list) and qs:
        return {"questions": qs}
    return None


def claude_obj_askuq_tool_id(obj: Dict[str, Any]) -> Optional[str]:
    """若这条 stream-json 是 assistant 消息且含 AskUserQuestion 的 tool_use，返回其 tool_use id；否则 None。

    用于流式中第一时间发现子 agent 在提问——headless 下该工具会被当场取消、claude 随后还会
    "看起来被取消了…"地继续说话；上层据此在取消结果落定后立刻打断进程，不让它继续。
    """
    if not isinstance(obj, dict) or obj.get("type") != "assistant":
        return None
    msg = obj.get("message")
    if not isinstance(msg, dict):
        return None
    content = msg.get("content")
    if not isinstance(content, list):
        return None
    for b in content:
        if (
            isinstance(b, dict)
            and b.get("type") == "tool_use"
            and str(b.get("name") or "") == "AskUserQuestion"
        ):
            tid = b.get("id")
            if isinstance(tid, str) and tid:
                return tid
    return None


def claude_truncate_blocks_at_askuq(blocks: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """把 agent_blocks 截断到「最后一个 AskUserQuestion 工具块」为止（含该块），丢弃其后的所有块。

    headless 下 AskUserQuestion 被取消后 claude 会再补一段"看起来被取消了，需要重试吗"的废话——
    截掉它,让子 agent 卡只停在"提问/已转交",不显示那句矛盾的话。无 AskUserQuestion 则原样返回。
    """
    if not isinstance(blocks, list) or not blocks:
        return blocks
    last_idx = -1
    for i, b in enumerate(blocks):
        if isinstance(b, dict) and b.get("type") == "tool" and str(b.get("tool_name") or "") == "AskUserQuestion":
            last_idx = i
    if last_idx < 0:
        return blocks
    return blocks[: last_idx + 1]


def _claude_line_is_real_user_prompt(o: Any) -> bool:
    """transcript 行是否是**真实的用户提问**（本轮起点），而非工具结果回灌。

    claude .jsonl 里 tool_result 也走 type=user 消息（content[].type=='tool_result'）——那不是
    新一轮的提问。真实提问：type=user 且 content 是非空字符串，或 content 列表里**不含** tool_result
    项（即纯 text 提问）。据此在运行中/完成的 transcript 里都能稳定切出"当前轮"。"""
    if not isinstance(o, dict) or o.get("type") != "user":
        return False
    msg = o.get("message") if isinstance(o.get("message"), dict) else {}
    content = msg.get("content")
    if isinstance(content, str):
        return bool(content.strip())
    if isinstance(content, list):
        if not content:
            return False
        return not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content)
    return False


def _claude_slice_raw_by_rounds(raw: str, rounds_mode: str) -> Tuple[str, int, int]:
    """按真实用户提问边界切 transcript 原文。

    返回 (sliced_raw, total_rounds, shown_from_round)。rounds_mode:
      - 'current'（默认）：只留**最后一个**真实 user 边界 → 末尾（本轮提问 + 其后全部步骤）；
        运行中（.jsonl 持续追加）与完成后语义一致（完成后=最后一轮）。
      - 'all'：整段不切（"加载更早"用）。
    非 user 前导行（system/summary 等，边界 0 之前）在 current 模式下不返回（它们不属任何提问轮）。"""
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
        if _claude_line_is_real_user_prompt(o):
            starts.append(i)
    total_rounds = len(starts)
    if rounds_mode != "current" or not starts:
        return raw, total_rounds, 0
    last = starts[-1]
    return "\n".join(lines[last:]), total_rounds, max(0, total_rounds - 1)


def claude_read_native_session(
    abs_cwd: Optional[str], session_id: str, rounds_mode: str = "all"
) -> Optional[Dict[str, Any]]:
    """读取某 session 的 transcript → agent_blocks（复用同款 parser）。

    rounds_mode='current'：只回**当前轮**（最后一个真实 user 提问边界→末尾）——弹窗默认，避免长会话
    整段过线、也修"运行中点开显示的不是当前轮"。'all'：整段（"加载更早"）。附 round_meta 供客户端翻页。"""
    sid = str(session_id or "").strip()
    if not sid:
        return None
    candidates: List[Path] = []
    if abs_cwd:
        p = claude_project_dir_for_cwd(abs_cwd) / f"{sid}.jsonl"
        if p.is_file():
            candidates.append(p)
    if not candidates:
        for f in _claude_iter_session_files(None):
            if f.stem == sid:
                candidates.append(f)
                break
    if not candidates:
        return None
    summary = claude_session_file_summary(candidates[0])
    if not summary:
        return None
    raw = summary.pop("_raw", "")
    summary.pop("_mtime", None)
    mode = str(rounds_mode or "all").strip().lower()
    sliced_raw, total_rounds, shown_from = _claude_slice_raw_by_rounds(raw, mode)
    summary["agent_blocks"] = claude_stream_json_to_agent_blocks(sliced_raw)
    summary["round_meta"] = {
        "rounds_mode": "current" if mode == "current" else "all",
        "total_rounds": total_rounds,
        "shown_from_round": shown_from,               # current 模式=最后一轮下标；all=0
        "has_more": mode == "current" and total_rounds > 1,  # 还有更早的轮次可「加载更早」
    }
    return summary


def extract_claude_stream_json_text(raw_stdout: str) -> str:
    """从 stream-json 取与流式一致的完整正文（供最终 tool_result）。

    与 ``run_claude_agent`` 流式相同：拼接 assistant 的 text 块 + tool_use 摘要行。
    若无可解析的 assistant 行，再退回最后一条 ``result`` 字符串。
    """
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
        if obj.get("type") == "result":
            r = obj.get("result")
            if isinstance(r, str) and r.strip():
                last_result = r
            continue
        c = claude_stream_line_to_chunk(obj, {})
        if c:
            chunks.append(c)
    joined = "".join(chunks)
    if joined.strip():
        return joined
    return last_result or ""


from functools import lru_cache


@lru_cache(maxsize=8)
def _name_flag_supported(executable: str, mtime: int) -> bool:
    del mtime
    try:
        result = subprocess.run([executable, "--help"], capture_output=True, text=True,
                                timeout=5, **windows_subprocess_kwargs())
        return result.returncode == 0 and "--name" in result.stdout
    except (OSError, subprocess.SubprocessError):
        return False


def supports_session_name(executable: str) -> bool:
    """Older CLIs use durable product names, without an unsupported native flag."""
    try:
        return _name_flag_supported(executable, Path(executable).stat().st_mtime_ns)
    except OSError:
        return False


def claude_transcript_message_status(session_id: str, message_uuid: str) -> Optional[str]:
    """Durable witness that Claude read a stream-json user message.

    A message that started a turn is stored as a user line carrying our uuid; a
    message injected mid-turn is a ``queued_command`` attachment whose
    ``source_uuid`` is our uuid. Returns ``"turn_start"``, ``"injected"`` or
    None. A bare ``queue-operation`` line is not evidence: it carries no uuid
    and does not prove the model saw the message.
    """
    sid = str(session_id or "").strip()
    mid = str(message_uuid or "").strip()
    if not sid or not mid:
        return None
    for f in _claude_iter_session_files(None):
        if f.stem != sid:
            continue
        try:
            with f.open("r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if mid not in line:
                        continue
                    try:
                        o = json.loads(line)
                    except (json.JSONDecodeError, TypeError):
                        continue
                    if o.get("type") == "user" and o.get("uuid") == mid:
                        return "turn_start"
                    att = o.get("attachment")
                    if (o.get("type") == "attachment" and isinstance(att, dict)
                            and att.get("type") == "queued_command" and att.get("source_uuid") == mid):
                        return "injected"
        except OSError:
            return None
    return None


@lru_cache(maxsize=8)
def _stream_steering_supported(executable: str, mtime: int) -> bool:
    del mtime
    try:
        result = subprocess.run([executable, "--help"], capture_output=True, text=True,
                                timeout=5, **windows_subprocess_kwargs())
    except (OSError, subprocess.SubprocessError):
        return False
    text = result.stdout or ""
    return result.returncode == 0 and all(flag in text for flag in (
        "--input-format", "--replay-user-messages", "--session-id"))


def supports_stream_steering(executable: str) -> bool:
    """CLI can take stream-json input and echo each consumed user message."""
    try:
        return _stream_steering_supported(executable, Path(executable).stat().st_mtime_ns)
    except OSError:
        return False
