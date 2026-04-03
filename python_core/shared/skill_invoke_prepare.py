"""Parse SKILL.md frontmatter for Flops invoke_skill_on_executor (executor-side)."""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Tuple


def _parse_flops_open_tool_packages(fm_block: str) -> List[str]:
    """Read flops_open_tool_packages from YAML-ish frontmatter (JSON array or '- ' list)."""
    out: List[str] = []
    lines = fm_block.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.lstrip().startswith("flops_open_tool_packages"):
            i += 1
            continue
        _, _, rhs = line.partition(":")
        rhs = rhs.strip()
        if rhs.startswith("[") and rhs.endswith("]"):
            try:
                val = json.loads(rhs)
                if isinstance(val, list):
                    return [str(x).strip() for x in val if str(x).strip()]
            except Exception:
                return []
        i += 1
        while i < len(lines):
            ln = lines[i]
            stripped = ln.strip()
            if stripped and not stripped.startswith("-") and stripped.endswith(":"):
                break
            m = re.match(r"^\s*-\s+(\S+)", ln)
            if m:
                out.append(m.group(1).strip())
            i += 1
        break
    seen: set[str] = set()
    uniq: List[str] = []
    for p in out:
        if p not in seen:
            seen.add(p)
            uniq.append(p)
    return uniq


def parse_skill_md_frontmatter(raw: str) -> Tuple[Dict[str, Any], str]:
    """
    Split leading --- YAML block; return (meta_dict, body).
    meta may contain flops_open_tool_packages: list[str].
    """
    text = raw.lstrip("\ufeff")
    if not text.startswith("---"):
        return {}, text
    parts = text.split("---", 2)
    if len(parts) < 3:
        return {}, text
    fm_block = parts[1].strip("\n")
    body = parts[2].lstrip("\n")
    packages = _parse_flops_open_tool_packages(fm_block)
    meta: Dict[str, Any] = {}
    if packages:
        meta["flops_open_tool_packages"] = packages
    return meta, body


def normalize_skill_tool_package_paths(paths: List[Any]) -> List[str]:
    """Keep only /tools/... strings."""
    out: List[str] = []
    seen: set[str] = set()
    for p in paths or []:
        s = str(p or "").strip()
        if not s.startswith("/tools/") or s == "/tools":
            continue
        if s not in seen:
            seen.add(s)
            out.append(s)
    return out
