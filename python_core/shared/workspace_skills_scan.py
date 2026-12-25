# -*- coding: utf-8 -*-
"""扫描 workspace 下 .flops/skills/ 与 skills/ 中的 SKILL.md，供执行端上报 workspace_skills（Redis）。"""

from __future__ import annotations

import os
import re
import textwrap
from typing import Any, Dict, List, Optional, Tuple

try:
    import yaml as _yaml
except ImportError:  # pragma: no cover —— 仅在未安装 PyYAML 的最小环境触发兜底
    _yaml = None  # type: ignore[assignment]

from .flops_skill_source import read_skill_source_from_skill_dir
from .workspace_skills_paths import workspace_skill_root_relpaths

_FM_OPEN_RE = re.compile(r"^---[ \t]*(?:\r?\n)")
_FM_CLOSE_RE = re.compile(r"^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)", re.MULTILINE)
_BLOCK_SCALAR_HEADER_RE = re.compile(r"^([>|])([+-]?\d*|\d*[+-]?)(?:[ \t]+#.*)?$")
_TOP_LEVEL_KEY_RE = re.compile(r"^([A-Za-z0-9_.-]+)[ \t]*:(.*)$")


def split_skill_md_frontmatter(raw: str) -> Tuple[Optional[str], str]:
    """Split leading YAML frontmatter bounded by line-anchored ``---`` ... ``---``/``...``.

    Returns ``(frontmatter_block, body)``. If no valid leading frontmatter exists,
    returns ``(None, raw_without_bom)``.
    """
    text = (raw or "").lstrip("\ufeff")
    m_open = _FM_OPEN_RE.match(text)
    if not m_open:
        return None, text
    rest = text[m_open.end():]
    m_close = _FM_CLOSE_RE.search(rest)
    if not m_close:
        return None, text
    fm_block = rest[:m_close.start()]
    body = rest[m_close.end():]
    return fm_block, body


def _extract_description_from_mapping(data: Any) -> Optional[str]:
    if not isinstance(data, dict):
        return None
    if "description" in data:
        val = data["description"]
    else:
        val = None
        for k, v in data.items():
            if isinstance(k, str) and k.strip().lower() == "description":
                val = v
                break
        else:
            return None
    if isinstance(val, str):
        return val.strip()
    return ""


def _isolate_description_yaml_snippet(fm_block: str) -> Optional[str]:
    """Extract only the top-level ``description:`` key and its indented continuation lines."""
    lines = fm_block.splitlines()
    for idx, line in enumerate(lines):
        if line != line.lstrip(" \t"):
            continue
        m = _TOP_LEVEL_KEY_RE.match(line)
        if not m or m.group(1).lower() != "description":
            continue
        collected = [line]
        for nxt in lines[idx + 1:]:
            if nxt.strip() == "":
                collected.append(nxt)
                continue
            if nxt[0] in (" ", "\t"):
                collected.append(nxt)
                continue
            break
        return "\n".join(collected)
    return None


def _fallback_parse_description_snippet(snippet: str) -> str:
    """Resilient fallback if PyYAML is unavailable or a third-party SKILL.md has malformed YAML."""
    lines = snippet.splitlines()
    if not lines:
        return ""
    _, _, rhs_raw = lines[0].partition(":")
    rhs = rhs_raw.strip()
    cont = lines[1:]

    m_block = _BLOCK_SCALAR_HEADER_RE.match(rhs)
    if m_block:
        style = m_block.group(1)
        body_lines = textwrap.dedent("\n".join(cont)).splitlines()
        while body_lines and not body_lines[0].strip():
            body_lines.pop(0)
        while body_lines and not body_lines[-1].strip():
            body_lines.pop()
        if style == "|":
            return "\n".join(body_lines).strip()
        # Folded `>`: single newlines between non-empty lines fold to space; blank lines keep paragraph break.
        paragraphs: List[str] = []
        buf: List[str] = []
        for ln in body_lines:
            if not ln.strip():
                if buf:
                    paragraphs.append(" ".join(buf))
                    buf = []
            else:
                buf.append(ln.strip())
        if buf:
            paragraphs.append(" ".join(buf))
        return "\n".join(paragraphs).strip()

    if cont:
        joined_parts = ([rhs] if rhs else []) + [ln.strip() for ln in cont if ln.strip()]
        val = " ".join(joined_parts).strip()
    else:
        val = rhs

    if len(val) >= 2 and val[0] == val[-1] and val[0] in "\"'":
        quote = val[0]
        inner = val[1:-1]
        if quote == "'":
            inner = inner.replace("''", "'")
        return inner.strip()
    return val.strip()


def _description_from_skill_md_head(raw: str) -> str:
    """Extract ``description`` from SKILL.md YAML frontmatter using ``yaml.safe_load``.

    Supports folded (``>``, ``>-``, ``>+``) and literal (``|``, ``|-``, ``|+``) block scalars,
    plain multiline scalars, single/double-quoted scalars, and legacy single-line values.
    Falls back cleanly when sibling keys in third-party SKILL.md have invalid YAML.
    """
    fm_block, _ = split_skill_md_frontmatter(raw)
    if fm_block is None:
        return ""

    if _yaml is not None:
        try:
            parsed = _yaml.safe_load(fm_block)
            desc = _extract_description_from_mapping(parsed)
            if desc is not None:
                return desc
        except Exception:
            pass

    snippet = _isolate_description_yaml_snippet(fm_block)
    if snippet is None:
        return ""

    if _yaml is not None:
        try:
            parsed_one = _yaml.safe_load(snippet)
            desc_one = _extract_description_from_mapping(parsed_one)
            if desc_one is not None:
                return desc_one
        except Exception:
            pass

    return _fallback_parse_description_snippet(snippet)


def _scan_one_skills_tree(workspace_root: str, skills_relpath: str) -> List[Dict[str, Any]]:
    root = (workspace_root or "").strip()
    if not root:
        return []
    skills_root = os.path.join(root, *skills_relpath.replace("\\", "/").split("/"))
    if not os.path.isdir(skills_root):
        return []
    out: List[Dict[str, Any]] = []
    for name in sorted(os.listdir(skills_root)):
        if name.startswith("."):
            continue
        skill_dir = os.path.join(skills_root, name)
        if not os.path.isdir(skill_dir):
            continue
        md_path = os.path.join(skill_dir, "SKILL.md")
        if not os.path.isfile(md_path):
            continue
        desc = ""
        try:
            with open(md_path, "r", encoding="utf-8", errors="replace") as f:
                chunk = f.read(65536)
            desc = _description_from_skill_md_head(chunk)
        except OSError:
            pass
        slug = name.strip()
        if not slug:
            continue
        rel = f"{skills_relpath}/{slug}/SKILL.md".replace("\\", "/")
        item: Dict[str, Any] = {"skill_slug": slug, "skill_md_relative": rel}
        if desc:
            item["description"] = desc
        ss = read_skill_source_from_skill_dir(skill_dir)
        if ss:
            item["skill_source"] = ss
        out.append(item)
    return out


def list_workspace_skills_split_by_location(workspace_root: str) -> Dict[str, List[Dict[str, Any]]]:
    """按目录分别列出（不做 slug 去重），供 CLI show 与排查。"""
    root = (workspace_root or "").strip()
    return {
        ".flops/skills": _scan_one_skills_tree(root, ".flops/skills"),
        "skills": _scan_one_skills_tree(root, "skills"),
    }


def list_workspace_skills_manifest(workspace_root: str) -> List[Dict[str, Any]]:
    """
    返回服务端 _normalize_workspace_skills_list 可消费的条目列表：
    skill_slug、skill_md_relative、可选 description、可选 skill_source（来自 flops-skill-source.json）。

    同时扫描 .flops/skills/ 与旧版 skills/；同名 slug 以 .flops/skills 为准。
    """
    by_slug: Dict[str, Dict[str, Any]] = {}
    for relpath in workspace_skill_root_relpaths():
        for item in _scan_one_skills_tree(workspace_root, relpath):
            slug = str(item.get("skill_slug") or "").strip()
            if not slug:
                continue
            if slug not in by_slug:
                by_slug[slug] = item
    return [by_slug[k] for k in sorted(by_slug.keys())]
