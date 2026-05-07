"""网盘「文件夹 / 文件」解析：与 FlowDrive 网页 `/:userid/*` 一致。

- 路径：形如 `公司资料/子目录`，按段在父目录下按**文件夹名**（不区分大小写）逐级解析。
- 显式 ID：`id=<uuid>` 或整段为 UUID 时视为文件夹/文件 ID（与网页地址栏仅用 ID 等价）。

`drive download` 还支持 URL 与 `drive://` 形式：参见 `parse_drive_ref`。
"""

from __future__ import annotations

import re
import urllib.parse
from typing import Any, Dict, List, Optional, Set

from .config import DEFAULT_FLOWDRIVE_API_BASE, RuntimeErrorResponse
from .flowdrive_api import drive_api_base, drive_get_item, drive_list_children, ensure_drive_root
from .storage import Session

_UUID_RE = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)

# 用户ID 允许 ASCII 英数字 + 下划线/连字符；首位必须是英数字（避免与命令选项/路径符号混淆）。
# 长度上限 64 是个保守值；同时排除 `~`（保留作自身别名）和所有非 ASCII 字符。
_USER_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")


def parse_explicit_id(ref: str) -> Optional[str]:
    """若 `id=<uuid>` 或整段为 uuid 则返回该 uuid，否则 None（走路径解析）。

    历史行为，供 `ls --parent` / `upload --parent` 等使用；`download` 走 `parse_drive_ref`。
    """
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


def _validate_user_id(uid: str) -> str:
    """校验用户ID 字面量；返回原值。失败抛 400。"""
    s = (uid or "").strip()
    if not s:
        raise RuntimeErrorResponse(400, "用户ID 不能为空")
    if s == "~":
        raise RuntimeErrorResponse(400, "用户ID 不能是 ~（保留作自身别名）")
    if not _USER_ID_RE.match(s):
        raise RuntimeErrorResponse(
            400,
            f"用户ID 必须为 ASCII 英数字+下划线/连字符（首位非连字符/下划线，长度≤64），收到 {s!r}",
        )
    return s


def _drive_web_host() -> str:
    """从 FLOPS_DRIVE_API_BASE 推导 FlowDrive 网页 host（小写）。

    例如 `https://drive.xenotech.studio/api` → `drive.xenotech.studio`。
    """
    parsed = urllib.parse.urlparse(drive_api_base() or DEFAULT_FLOWDRIVE_API_BASE)
    return (parsed.hostname or "").lower()


def parse_drive_ref(ref: str) -> Dict[str, Any]:
    """统一解析 `flops drive download <REF>` 的入参，返回 tagged dict：

      - {"kind": "id",        "id": str}                                    # 严格 id=<UUID>
      - {"kind": "self_path", "segments": List[str]}                       # 当前登录用户网盘下的路径
      - {"kind": "user_path", "user_id": str, "segments": List[str]}       # 显式指定用户的路径
      - {"kind": "cos_url",   "url": str}                                   # 腾讯云 COS 直链

    优先级（自顶向下）：URL > drive:// > 严格 id=<UUID> > 相对路径。

    歧义化解：
      - 仅当整串恰好是 `id=<UUID>` 且不含 `/` 时才识别为 ID；否则视作路径
        （这样保留了「文件夹名以 `id=` 开头」的合法用法，例如 `id=foo/bar.pdf` 是路径）。
      - 不再支持「裸 UUID」作为引用，避免与可能的同形态文件夹名歧义；用 `id=<UUID>` 显式指定。
      - `drive://` 必须显式给出 `<用户ID>` 段（可用 `~` 表示自身），否则拒绝。
      - 任意 `https://` 仅限两类 host：FlowDrive 网页域、腾讯云 `*.myqcloud.com`。
    """
    s = (ref or "").strip()
    if not s:
        raise RuntimeErrorResponse(400, "下载引用不能为空")

    low = s.lower()

    if low.startswith("http://") or low.startswith("https://"):
        parsed = urllib.parse.urlparse(s)
        host = (parsed.hostname or "").lower()
        if not host:
            raise RuntimeErrorResponse(400, f"无效的下载 URL: {s!r}")
        if host == _drive_web_host():
            segs = [urllib.parse.unquote(p) for p in (parsed.path or "").split("/") if p]
            if not segs:
                raise RuntimeErrorResponse(400, "FlowDrive 网页 URL 缺少 用户ID 与 文件路径")
            user_id_raw, *rest = segs
            user_id = _validate_user_id(user_id_raw)
            if not rest:
                raise RuntimeErrorResponse(400, "FlowDrive 网页 URL 缺少文件路径")
            return {"kind": "user_path", "user_id": user_id, "segments": rest}
        if host.endswith(".myqcloud.com"):
            return {"kind": "cos_url", "url": s}
        raise RuntimeErrorResponse(
            400,
            f"不支持的下载 URL 域名: {host}（仅支持 FlowDrive 网页 URL 与腾讯云 *.myqcloud.com 直链）",
        )

    if low.startswith("drive://"):
        rest_str = s[len("drive://"):]
        if not rest_str:
            raise RuntimeErrorResponse(400, "drive:// 后必须为 用户ID/路径（用户ID 可用 ~ 表示自身）")
        if "/" not in rest_str:
            raise RuntimeErrorResponse(400, "drive://<用户ID>/<路径> 缺少路径段")
        user_id_raw, _, rest_path = rest_str.partition("/")
        user_id_raw = user_id_raw.strip()
        if not user_id_raw:
            raise RuntimeErrorResponse(400, "drive:// 后必须显式给出 用户ID（或 ~ 表示自身）")
        path_segs = [urllib.parse.unquote(p) for p in rest_path.split("/") if p]
        if not path_segs:
            raise RuntimeErrorResponse(400, "drive:// 缺少文件路径")
        if user_id_raw == "~":
            return {"kind": "self_path", "segments": path_segs}
        validated = _validate_user_id(user_id_raw)
        return {"kind": "user_path", "user_id": validated, "segments": path_segs}

    # 严格 id=<UUID>：必须不含 /，且 inner 恰好是 UUID
    if low.startswith("id=") and "/" not in s:
        inner = s[3:].strip()
        if _UUID_RE.match(inner):
            return {"kind": "id", "id": inner}
        raise RuntimeErrorResponse(400, f"id= 后必须紧跟 UUID（无斜杠），收到 {inner!r}")

    # 兜底：相对路径（前导 / 自动剥），按当前登录用户网盘解析
    path = s.lstrip("/")
    segments = [urllib.parse.unquote(p) for p in path.split("/") if p]
    if not segments:
        raise RuntimeErrorResponse(400, "路径不能为空")
    return {"kind": "self_path", "segments": segments}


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
