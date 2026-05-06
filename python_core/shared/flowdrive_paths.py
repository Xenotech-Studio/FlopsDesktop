"""网盘「文件夹 / 文件」解析：与 FlowDrive 网页 `/:userid/*` 一致。

- 路径：形如 `公司资料/子目录`，按段在父目录下按**文件夹名**（不区分大小写）逐级解析。
- 显式 ID：`id=<uuid>` 或整段为 UUID 时视为文件夹/文件 ID（与网页地址栏仅用 ID 等价）。
"""

from __future__ import annotations

import re
import urllib.parse
from typing import List, Optional, Set

from .config import RuntimeErrorResponse
from .flowdrive_api import drive_get_item, drive_list_children, ensure_drive_root
from .storage import Session

_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def parse_explicit_id(ref: str) -> Optional[str]:
    """若 `id=<uuid>` 或整段为 uuid 则返回该 uuid，否则 None（走路径解析）。"""
    s = (ref or "").strip()
    if not s:
        return None
    low = s.lower()
    if low.startswith("id="):
        inner = s[3:].strip()
        if _UUID_RE.match(inner):
            return inner
        raise RuntimeErrorResponse(400, f"id= 后应为 UUID，收到: {inner!r}")
    if _UUID_RE.match(s):
        return s
    return None


def _path_segments(path: str) -> List[str]:
    out: List[str] = []
    for seg in path.split("/"):
        t = seg.strip()
        if t:
            out.append(urllib.parse.unquote(t))
    return out


def resolve_path_to_folder_id(session: Session, path: str) -> str:
    """从网盘根起按文件夹名解析到目标文件夹 ID。"""
    root = ensure_drive_root(session)
    segments = _path_segments(path)
    if not segments:
        return root
    current = root
    for name in segments:
        files = drive_list_children(session, current)
        folder = next(
            (
                f
                for f in files
                if f.get("type") == "folder" and str(f.get("name") or "").lower() == name.lower()
            ),
            None,
        )
        if not folder:
            raise RuntimeErrorResponse(
                404,
                f"路径中无此文件夹: {name!r}（父目录 id={current}）",
            )
        current = str(folder.get("id") or "")
        if not current:
            raise RuntimeErrorResponse(502, "文件夹条目缺少 id")
    return current


def resolve_drive_folder_ref(session: Session, ref: Optional[str]) -> str:
    """目录定位：空→网盘根；显式 id→该 id；否则按路径解析。"""
    if ref is None or not str(ref).strip():
        return ensure_drive_root(session)
    s = str(ref).strip()
    explicit = parse_explicit_id(s)
    if explicit:
        return explicit
    return resolve_path_to_folder_id(session, s)


def resolve_path_to_file_id(session: Session, path: str) -> str:
    """从网盘根起解析路径，最后一段为**文件名**（type=file，不区分大小写）。"""
    segments = _path_segments(path)
    if not segments:
        raise RuntimeErrorResponse(400, "文件路径不能为空")
    parent_parts = segments[:-1]
    file_name = segments[-1]
    root = ensure_drive_root(session)
    parent_id = resolve_path_to_folder_id(session, "/".join(parent_parts)) if parent_parts else root
    files = drive_list_children(session, parent_id)
    entry = next(
        (
            f
            for f in files
            if f.get("type") == "file" and str(f.get("name") or "").lower() == file_name.lower()
        ),
        None,
    )
    if not entry:
        raise RuntimeErrorResponse(404, f"目录下无此文件: {file_name!r}（父目录 id={parent_id}）")
    fid = str(entry.get("id") or "")
    if not fid:
        raise RuntimeErrorResponse(502, "文件条目缺少 id")
    return fid


def resolve_file_ref(session: Session, ref: str) -> str:
    """文件定位：`id=<uuid>` / 裸 UUID → 元数据 ID；否则视为相对网盘根的文件路径（最后一段为文件名）。"""
    s = (ref or "").strip()
    if not s:
        raise RuntimeErrorResponse(400, "必须指定文件：id=… 或 路径/文件名")
    explicit = parse_explicit_id(s)
    if explicit:
        return explicit
    return resolve_path_to_file_id(session, s)


def folder_id_to_display_path(session: Session, folder_id: str) -> Optional[str]:
    """网盘根→该文件夹的相对路径（网页 `*` 段）；根目录返回 ''；无法解析（环、断链）返回 None。"""
    root = ensure_drive_root(session)
    fid = str(folder_id).strip()
    if fid == root:
        return ""
    segments: List[str] = []
    current: Optional[str] = fid
    visited: Set[str] = set()
    while current and current != root:
        if current in visited:
            return None
        visited.add(current)
        try:
            meta = drive_get_item(session, current)
        except RuntimeErrorResponse:
            return None
        if meta.get("type") != "folder":
            return None
        segments.append(str(meta.get("name") or "?"))
        pid = meta.get("parentId")
        current = str(pid).strip() if pid else None
    if current != root:
        return None
    segments.reverse()
    return "/".join(segments)
