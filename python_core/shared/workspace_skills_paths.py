# -*- coding: utf-8 -*-
"""
Workspace 技能目录约定：新安装使用 .flops/skills/；保留 skills/ 仅作兼容。

server.py 中安装路径校验须与本模块逻辑保持一致。
"""

from __future__ import annotations

from typing import List

# 与 Flops 服务端约定：安装来源元数据（权威在工作区；Redis / workspace_skills 仅为缓存展示）
FLOPS_SKILL_SOURCE_FILENAME = "flops-skill-source.json"


def normalize_skill_rel(rel: str) -> str:
    return str(rel or "").replace("\\", "/").strip("/")


def is_allowed_skill_directory_relative(rel: str) -> bool:
    """安装或 invoke 时 skills_relative_path / extract_to_relative 是否落在允许的技能根下。"""
    norm = normalize_skill_rel(rel)
    if not norm:
        return False
    parts = norm.split("/")
    if ".." in parts:
        return False
    if parts[0] == "skills":
        return True
    if len(parts) >= 2 and parts[0] == ".flops" and parts[1] == "skills":
        return True
    return False


def default_skill_install_relative(slug: str) -> str:
    s = str(slug or "").strip()
    return f".flops/skills/{s}" if s else ".flops/skills"


def default_skill_directory_candidates(slug: str) -> List[str]:
    """invoke 未指定路径时：优先新目录，再回退旧目录。"""
    s = str(slug or "").strip()
    return [f".flops/skills/{s}", f"skills/{s}"]


def workspace_skill_root_relpaths() -> List[str]:
    """相对 workspace_root 的技能根目录（先主后旧，供扫描顺序）。"""
    return [".flops/skills", "skills"]
