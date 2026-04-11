"""local_powershell_help：从同目录下的 powershell_help.md 加载正文与元数据（纯数据，不执行 shell）。"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List, Tuple

_HELP_FILENAME = "powershell_help.md"
_SECTION_HDR = re.compile(r"(?m)^##\s+(.+?)(?:\s*<!--\s*id:\s*([\w-]+)\s*-->)?\s*$")


def _help_markdown_path() -> Path:
    return Path(__file__).resolve().parent / _HELP_FILENAME


def _slug_title(title: str) -> str:
    s = re.sub(r"[^\w\u4e00-\u9fff-]+", "_", title.strip()).lower().strip("_")
    return s or "section"


def _split_front_matter_and_body(raw: str) -> Tuple[Dict[str, Any], str]:
    """首段为 JSON，与正文以单独一行 --- 分隔。"""
    text = raw.strip()
    sep = "\n---\n"
    if sep not in text:
        raise ValueError(f"{_HELP_FILENAME}: missing '\\n---\\n' between JSON front matter and Markdown body")
    meta_str, md = text.split(sep, 1)
    meta = json.loads(meta_str.strip())
    if not isinstance(meta, dict):
        raise ValueError(f"{_HELP_FILENAME}: JSON front matter must be an object")
    return meta, md.strip()


def _sections_from_markdown(md: str) -> List[Dict[str, str]]:
    matches = list(_SECTION_HDR.finditer(md))
    if not matches:
        return [{"id": "body", "title": "参考", "body": md.strip()}]

    out: List[Dict[str, str]] = []
    preamble = md[: matches[0].start()].strip()
    if preamble:
        out.append({"id": "preamble", "title": "前言", "body": preamble})

    for i, m in enumerate(matches):
        title = m.group(1).strip()
        sec_id = (m.group(2) or "").strip() or _slug_title(title)
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(md)
        body = md[start:end].strip()
        out.append({"id": sec_id, "title": title, "body": body})
    return out


def build_powershell_help_reference() -> Dict[str, Any]:
    path = _help_markdown_path()
    raw = path.read_text(encoding="utf-8")
    meta, md_body = _split_front_matter_and_body(raw)
    sections = _sections_from_markdown(md_body)

    version = meta.get("version", 1)
    locale_note = str(meta.get("locale_note") or "")
    quick = meta.get("quick_commands_cheat_sheet")
    anti = meta.get("anti_patterns")
    if not isinstance(quick, list):
        quick = []
    if not isinstance(anti, list):
        anti = []

    return {
        "version": version,
        "locale_note": locale_note,
        "source_file": _HELP_FILENAME,
        "sections": sections,
        "prompt_block": md_body.strip(),
        "quick_commands_cheat_sheet": [str(x) for x in quick],
        "anti_patterns": [str(x) for x in anti],
    }


def build_local_powershell_help_result() -> Dict[str, Any]:
    """WS local_powershell_help 工具返回体（与云端 tool_result 一致字段）。"""
    ref = build_powershell_help_reference()
    pb = str(ref.get("prompt_block") or "")
    return {
        "ok": True,
        "success": True,
        "tool": "local_powershell_help",
        "message": "以下为 Flops Windows 执行端下的 PowerShell 语法与策略参考（源：`shared/powershell_help.md`）；写 local_exec_command 前可反复调用温习。",
        "powershell_syntax_guide": ref,
        "prompt_block": pb,
    }
