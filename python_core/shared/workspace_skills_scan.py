# -*- coding: utf-8 -*-
"""扫描 workspace 下 skills/*/SKILL.md，供执行端向服务端上报 workspace_skills（Redis 长期状态）。"""

from __future__ import annotations

import os
from typing import Any, Dict, List


def _description_from_skill_md_head(raw: str) -> str:
    text = (raw or "").lstrip("\ufeff")
    if not text.startswith("---"):
        return ""
    parts = text.split("---", 2)
    if len(parts) < 3:
        return ""
    fm = parts[1]
    for line in fm.splitlines():
        low = line.strip().lower()
        if low.startswith("description:"):
            v = line.split(":", 1)[1].strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
            return v.strip()
    return ""


def list_workspace_skills_manifest(workspace_root: str) -> List[Dict[str, Any]]:
    """
    返回服务端 _normalize_workspace_skills_list 可消费的条目列表：
    skill_slug、skill_md_relative、可选 description。
    """
    root = (workspace_root or "").strip()
    if not root:
        return []
    skills_root = os.path.join(root, "skills")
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
        rel = f"skills/{slug}/SKILL.md".replace("\\", "/")
        item: Dict[str, Any] = {"skill_slug": slug, "skill_md_relative": rel}
        if desc:
            item["description"] = desc
        out.append(item)
    return out
