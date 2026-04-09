# -*- coding: utf-8 -*-
"""技能安装来源 flops-skill-source.json：读写与校验（工作区为权威，列表/Redis 为缓存）。"""

from __future__ import annotations

import json
import os
from typing import Any, Dict, Optional

from .workspace_skills_paths import FLOPS_SKILL_SOURCE_FILENAME


def sanitize_skill_source_record(raw: Any) -> Optional[Dict[str, Any]]:
    """仅允许约定字段；无法识别则返回 None（视为未知来源）。"""
    if not isinstance(raw, dict):
        return None
    src = str(raw.get("source") or "").strip().lower()
    if src not in ("github", "clawhub"):
        return None
    out: Dict[str, Any] = {"schema_version": 1, "source": src}
    if isinstance(raw.get("installed_at"), str) and raw.get("installed_at", "").strip():
        out["installed_at"] = str(raw["installed_at"]).strip()[:80]
    if isinstance(raw.get("installed_version"), str) and raw.get("installed_version", "").strip():
        out["installed_version"] = str(raw["installed_version"]).strip()[:200]
    gh = raw.get("github")
    if isinstance(gh, dict):
        url = str(gh.get("url") or "").strip()[:2000]
        ref = str(gh.get("ref") or "").strip()[:200]
        gho: Dict[str, str] = {}
        if url:
            gho["url"] = url
        if ref:
            gho["ref"] = ref
        if src == "github" and not gho.get("url"):
            return None
        if gho:
            out["github"] = gho
    ch = raw.get("clawhub")
    if isinstance(ch, dict):
        reg = str(ch.get("registry") or "clawhub").strip()[:64] or "clawhub"
        slug = str(ch.get("slug") or "").strip()[:200]
        ver = str(ch.get("version") or "").strip()[:200]
        site = str(ch.get("site") or "").strip()[:500]
        cho: Dict[str, str] = {"registry": reg}
        if slug:
            cho["slug"] = slug
        if ver:
            cho["version"] = ver
        if site:
            cho["site"] = site
        if src == "clawhub" and not cho.get("slug"):
            return None
        out["clawhub"] = cho
    if src == "github" and "github" not in out:
        return None
    if src == "clawhub" and "clawhub" not in out:
        return None
    return out


def read_skill_source_from_skill_dir(skill_dir: str) -> Optional[Dict[str, Any]]:
    path = os.path.join(skill_dir, FLOPS_SKILL_SOURCE_FILENAME)
    if not os.path.isfile(path):
        return None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            raw = json.load(f)
    except (OSError, json.JSONDecodeError, TypeError, ValueError):
        return None
    return sanitize_skill_source_record(raw)
