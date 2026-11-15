"""FlowDrive 直连 flowdriveserver：本机大流量（上传 multipart、下载 COS）与元数据 GET。

与 Flops /api/drive/*（经 Core /core/drive/ls）配合：列表等控制面走 Flops 代理，
本模块供 Core 与本地工具复用，不向 Flops 转发包体。
"""

from __future__ import annotations

import json
import mimetypes
import os
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional

import urllib.error
import urllib.parse
import urllib.request
from .network_policy import open_business

from .config import DEFAULT_FLOWDRIVE_API_BASE, RuntimeErrorResponse
from .http import request_json
from .storage import Session


def drive_api_base() -> str:
    raw = (os.environ.get("FLOPS_DRIVE_API_BASE") or "").strip()
    return (raw or DEFAULT_FLOWDRIVE_API_BASE).rstrip("/")


def ensure_drive_root(session: Session) -> str:
    base = drive_api_base()
    try:
        r = request_json(method="GET", base_url=base, path="/my_root", token=session.access_token)
    except RuntimeErrorResponse as e:
        if e.status_code != 404:
            raise
        r = request_json(
            method="POST",
            base_url=base,
            path="/my_root",
            token=session.access_token,
            payload={"name": "drive", "type": "folder", "parentId": None, "size": 0},
        )
    rid = r.get("folder_id") or r.get("id")
    if not rid:
        raise RuntimeErrorResponse(502, "my_root response missing folder id")
    return str(rid)


def drive_get_item(session: Session, item_id: str) -> Dict[str, Any]:
    """GET /files/{id} 元数据（文件或文件夹）。"""
    base = drive_api_base()
    fid = urllib.parse.quote(str(item_id).strip(), safe="")
    meta = request_json(
        method="GET",
        base_url=base,
        path=f"/files/{fid}",
        token=session.access_token,
    )
    if not isinstance(meta, dict):
        raise RuntimeErrorResponse(502, "unexpected /files/{id} response")
    return meta


def drive_list_children(session: Session, parent_folder_id: str) -> List[Dict[str, Any]]:
    """列出指定父文件夹下的条目（直连 drive /files，与网页按名解析路径共用）。"""
    base = drive_api_base()
    raw = request_json(
        method="GET",
        base_url=base,
        path="/files",
        token=session.access_token,
        query={"parentId": parent_folder_id},
    )
    if not isinstance(raw, list):
        raise RuntimeErrorResponse(502, "unexpected /files response")
    return raw


def flowdrive_list(session: Session, parent_id: Optional[str]) -> List[Dict[str, Any]]:
    pid = (parent_id or "").strip() or ensure_drive_root(session)
    return drive_list_children(session, pid)


def _multipart_form_upload_body(
    *,
    parent_id: str,
    file_name: str,
    file_bytes: bytes,
    content_type: str = "application/octet-stream",
    public_share: bool = False,
) -> tuple[str, bytes]:
    boundary = uuid.uuid4().hex
    nl = b"\r\n"
    parts: List[bytes] = []

    def add_field(name: str, value: str) -> None:
        parts.append(f"--{boundary}".encode("ascii"))
        parts.append(f'Content-Disposition: form-data; name="{name}"'.encode("ascii"))
        parts.append(b"")
        parts.append(value.encode("utf-8"))

    add_field("parentId", parent_id)
    add_field("folder", "")
    if public_share:
        add_field("publicShare", "true")
    parts.append(f"--{boundary}".encode("ascii"))
    disp = f'Content-Disposition: form-data; name="file"; filename="{file_name}"'
    parts.append(disp.encode("utf-8"))
    parts.append(f"Content-Type: {content_type}".encode("ascii"))
    parts.append(b"")
    parts.append(file_bytes)
    parts.append(f"--{boundary}--".encode("ascii"))
    parts.append(b"")
    body = nl.join(parts)
    return boundary, body


def flowdrive_upload_file(
    session: Session,
    local_path: str,
    parent_id: Optional[str],
    *,
    public_share: bool = False,
    timeout_sec: int = 7200,
) -> Dict[str, Any]:
    p = Path(local_path).expanduser()
    try:
        p = p.resolve()
    except OSError:
        pass
    if not p.is_file():
        raise RuntimeErrorResponse(400, f"Not a file: {local_path}")

    data = p.read_bytes()
    folder_parent = (parent_id or "").strip() or ensure_drive_root(session)
    safe_name = p.name.strip() or "upload.bin"
    if '"' in safe_name or "\r" in safe_name or "\n" in safe_name:
        safe_name = "upload.bin"

    guessed, _ = __import__("mimetypes").guess_type(safe_name)
    ctype = guessed or "application/octet-stream"

    progress_id = uuid.uuid4().hex
    boundary, body = _multipart_form_upload_body(
        parent_id=folder_parent,
        file_name=safe_name,
        file_bytes=data,
        content_type=ctype,
        public_share=public_share,
    )

    base = drive_api_base()
    q = urllib.parse.urlencode({"progress_id": progress_id, "expected_bytes": len(data)})
    url = f"{base}/upload_file?{q}"

    req = urllib.request.Request(url=url, data=body, method="POST")
    req.add_header("Authorization", f"Bearer {session.access_token}")
    req.add_header("Content-Type", f"multipart/form-data; boundary={boundary}")

    try:
        with open_business(req, timeout=timeout_sec) as resp:
            raw = resp.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8") if exc.fp else ""
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                detail = str(parsed.get("detail", detail))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(exc.code, detail or "upload failed") from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"drive upload connection failed: {exc}") from exc

    if not raw:
        raise RuntimeErrorResponse(502, "empty upload response")
    try:
        out = json.loads(raw)
    except json.JSONDecodeError as e:
        raise RuntimeErrorResponse(502, f"invalid upload JSON: {e}") from e
    if not isinstance(out, dict):
        raise RuntimeErrorResponse(502, "upload response is not an object")
    return out


def _filename_from_url(url: str) -> str:
    """从 URL path 末段（urldecode）猜文件名；空/含非法字符时回退 download.bin。"""
    parsed = urllib.parse.urlparse(url)
    path = parsed.path or ""
    last = path.rsplit("/", 1)[-1] if "/" in path else path
    name = urllib.parse.unquote(last).strip()
    if not name or "/" in name or "\r" in name or "\n" in name:
        return "download.bin"
    return name


def flowdrive_stream_url_to_path(
    url: str,
    output_path: Optional[str],
    *,
    suggested_name: Optional[str] = None,
    timeout_sec: int = 7200,
    chunk: int = 256 * 1024,
) -> Dict[str, Any]:
    """直接 GET 一个绝对 URL 写入本地（不带认证 header）。

    用于：1) 已拿到 COS 预签名 URL 的下载；2) 用户提供的腾讯云 COS 直链。
    返回 `{"ok": True, "path": <绝对路径>, "url": <原 URL>}`。
    """
    if not url or not str(url).strip():
        raise RuntimeErrorResponse(400, "missing url")

    name = (suggested_name or "").strip() or _filename_from_url(url)
    if output_path and str(output_path).strip():
        dest = Path(str(output_path).strip()).expanduser()
    else:
        dest = Path.cwd() / name
    if dest.exists() and dest.is_dir():
        dest = dest / name
    dest.parent.mkdir(parents=True, exist_ok=True)

    req = urllib.request.Request(str(url), method="GET")
    try:
        with open_business(req, timeout=timeout_sec) as resp:
            with dest.open("wb") as f:
                while True:
                    buf = resp.read(chunk)
                    if not buf:
                        break
                    f.write(buf)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="ignore") if exc.fp else ""
        raise RuntimeErrorResponse(exc.code, detail or "download failed") from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"download connection failed: {exc}") from exc

    return {"ok": True, "path": str(dest.resolve()), "url": str(url)}


def flowdrive_set_public_share(session: Session, file_id: str, public_share: bool) -> Dict[str, Any]:
    """PUT /files/{id}：更新 publicShare（公开分享开关）。"""
    base = drive_api_base()
    fid = urllib.parse.quote(str(file_id).strip(), safe="")
    r = request_json(
        method="PUT",
        base_url=base,
        path=f"/files/{fid}",
        token=session.access_token,
        payload={"publicShare": bool(public_share)},
    )
    if not isinstance(r, dict):
        raise RuntimeErrorResponse(502, "unexpected PUT /files/{id} response")
    return r


def flowdrive_public_resolve_path(owner_user_id: str, relative_path: str) -> Dict[str, Any]:
    """匿名解析公开分享下的条目：GET /api/public/drive/resolve-path?ownerUserId&path。

    返回原始响应 `{"kind": "file"|"folder", "item": {...}}`；item 含 `url`（仅 file）。
    须命中 `publicShare` 链，否则服务端返回 404。
    """
    base = drive_api_base()
    raw = request_json(
        method="GET",
        base_url=base,
        path="/public/drive/resolve-path",
        token=None,
        query={"ownerUserId": str(owner_user_id), "path": str(relative_path)},
    )
    if not isinstance(raw, dict):
        raise RuntimeErrorResponse(502, "unexpected /public/drive/resolve-path response")
    return raw


def flowdrive_download_to_path(
    session: Session,
    file_id: str,
    output_path: Optional[str],
    *,
    timeout_sec: int = 7200,
    chunk: int = 256 * 1024,
) -> Dict[str, Any]:
    """已认证：按 `file_id` 取元数据 → 用其中的 `url` 流式下载到本地。"""
    meta = drive_get_item(session, file_id)
    if meta.get("type") == "folder":
        raise RuntimeErrorResponse(400, "cannot download a folder")
    url = meta.get("url")
    if not url:
        raise RuntimeErrorResponse(400, "file has no url (not on COS)")

    name = str(meta.get("name") or file_id).strip() or str(file_id)
    out = flowdrive_stream_url_to_path(
        str(url),
        output_path,
        suggested_name=name,
        timeout_sec=timeout_sec,
        chunk=chunk,
    )
    out["meta"] = meta
    return out

