"""Parse SKILL.md frontmatter for Flops invoke_skill_on_executor (executor-side)."""

from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Tuple

try:
    import yaml as _yaml
except ImportError:  # pragma: no cover
    _yaml = None  # type: ignore[assignment]

from .workspace_skills_scan import split_skill_md_frontmatter


def _parse_flops_open_tool_packages_legacy(fm_block: str) -> List[str]:
    """Fallback parser for flops_open_tool_packages if YAML parsing fails."""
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
                out.append(m.group(1).strip().strip("\"'"))
            i += 1
        break
    seen: set[str] = set()
    uniq: List[str] = []
    for p in out:
        if p not in seen:
            seen.add(p)
            uniq.append(p)
    return uniq


def _parse_flops_open_tool_packages(fm_block: str) -> List[str]:
    """Read flops_open_tool_packages from YAML frontmatter using yaml.safe_load with fallback."""
    if _yaml is not None:
        try:
            parsed = _yaml.safe_load(fm_block)
            if isinstance(parsed, dict):
                raw_val = parsed.get("flops_open_tool_packages")
                if isinstance(raw_val, list):
                    seen: set[str] = set()
                    uniq: List[str] = []
                    for item in raw_val:
                        s = str(item or "").strip()
                        if s and s not in seen:
                            seen.add(s)
                            uniq.append(s)
                    return uniq
                if raw_val is None:
                    return []
        except Exception:
            pass
    return _parse_flops_open_tool_packages_legacy(fm_block)


def parse_skill_md_frontmatter(raw: str) -> Tuple[Dict[str, Any], str]:
    """
    Split leading --- YAML block; return (meta_dict, body).
    meta may contain flops_open_tool_packages: list[str].
    """
    fm_block, body = split_skill_md_frontmatter(raw)
    if fm_block is None:
        return {}, body
    packages = _parse_flops_open_tool_packages(fm_block)
    meta: Dict[str, Any] = {}
    if packages:
        meta["flops_open_tool_packages"] = packages
    return meta, body.lstrip("\r\n")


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


_MAX_TOP_LEVEL_LIST = 40


def build_flops_skill_invoke_visibility_preamble(
    *,
    skill_root_abs: str,
    skill_root_rel: str,
    workspace_root: str,
    open_tool_packages: List[str],
    top_level_entries: List[str],
) -> str:
    """
    激活技能时附在 SKILL.md 正文前：说明技能根路径、本消息仅含 SKILL 正文、建议继续阅读的资源与可用工具
   （对齐 Claude Code 在 getPromptForCommand 中附加 Base directory 的可见性目标，并明确 Flops 的 local_* 与 open_tool_packages）。
    """
    lines: List[str] = [
        "## Flops · 技能包可见性（系统附加，非 SKILL.md 原文）",
        "",
        "**本段与下文 SKILL 正文，都只是「初稿/提示性注入」**；**`invoke` 成功**只表示本初稿与 overlay 已进会话。若主文**明显**依赖 **references/、scripts/、examples/** 等或指向其它文件，**建议默认下一步**（在仍可调工具、且与正文强度匹配时）先用下方「工作区相对路径」对技能根做 **local_list_files**（可加大 `max_depth`），再按正文点名或你判断的优先级用 **local_read_file** 读**若干**关键辅文——**不**需要也没有义务扫完整个仓库。若你打算给用户一句「可开始/已待机/要读再告诉我」类收尾，而**尚未**用 local_* 看过技能包目录/关键辅文，易让用户以为设定已完整加载。",
        "",
        "**本段之后才是 SKILL.md 正文。** 除正文外，技能包下常有子目录与脚本；**本消息只带 SKILL 全文，不自动带辅件内容。** 需要时用 **local_list_files**、**local_read_file** 等；跑命令在策略允许下用 **local_exec_command**（并遵守工作区/用户安全约定）。",
        "",
        f"- **Workspace 根目录**：`{workspace_root}`",
        f"- **技能根目录（本机绝对路径）**：`{skill_root_abs}`",
        f"- **技能根目录（工作区相对路径，给 local_list_files / local_read_file 等使用）**：`{skill_root_rel}`",
        f"- **Base directory for this skill**（与 Claude Code 中技能展开一致，便于在对话里引用根路径）：`{skill_root_abs}`",
        "",
    ]
    if open_tool_packages:
        lines.append(
            "- **本技能在 SKILL.md frontmatter 中声明的 `flops_open_tool_packages`（会并入当前会话的可用工具 overlay；若尚未在对话里打开，请再调用 `open_tool_packages`）：**"
        )
        for p in open_tool_packages:
            lines.append(f"  - `{p}`")
    else:
        lines.append(
            "- **本技能未在 frontmatter 中声明 `flops_open_tool_packages`。** 若需要执行端文件/命令/浏览类工具，请在本对话中 `open_tool_packages` 打开例如 `/tools/on_executor/basic` 等相应工具包，再使用包内与 local_* 工具。"
        )
    lines += ["", "- **可主动使用的工具方向**：`open_tool_packages` / `close_tool_packages`（选域）、以 `local_` 为前缀的执行端文件与命令、以及上表 overlay 中已列出的各包内能力。"]

    if top_level_entries:
        show = top_level_entries[:_MAX_TOP_LEVEL_LIST]
        rest = max(0, len(top_level_entries) - len(show))
        lines += [
            "",
            f"- **技能根目录下顶层名称一览**（便于你规划下一步要读什么；`local_list_files` 的 `path` 可用上述相对路径，必要时提高 `max_depth`）：",
        ]
        for name in show:
            lines.append(f"  - `{name}`")
        if rest:
            lines.append(f"  - … 另 {rest} 项未逐条展示")
    else:
        lines += [
            "",
            "- **技能根目录下顶层名称**：未能列举（请用 `local_list_files` 自测）。",
        ]
    lines += ["", "---", "", "（以下开始为 SKILL.md 全文正文）", ""]
    return "\n".join(lines)
