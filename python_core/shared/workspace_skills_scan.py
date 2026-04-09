# -*- coding: utf-8 -*-
"""扫描 workspace 下 .flops/skills/ 与 skills/ 中的 SKILL.md，供执行端上报 workspace_skills（Redis）。"""

from __future__ import annotations

import os
from typing import Any, Dict, List

from .flops_skill_source import read_skill_source_from_skill_dir
from .workspace_skills_paths import workspace_skill_root_relpaths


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
