"""Shared HTTP JSON request helper for remote Flops API calls."""

from __future__ import annotations

import json
import mimetypes
import secrets
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, Optional

from .config import RuntimeErrorResponse


def request_json(
    *,
    method: str,
    base_url: str,
    path: str,
    payload: Optional[Dict[str, Any]] = None,
    token: Optional[str] = None,
    query: Optional[Dict[str, str]] = None,
    extra_headers: Optional[Dict[str, str]] = None,
    timeout: int = 90,
) -> Any:
    """Send a JSON request to the remote server; returns parsed JSON or raises RuntimeErrorResponse."""
    url = base_url.rstrip("/") + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = None
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(url=url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            if not raw:
                return {}
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8") if exc.fp else ""
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                detail = str(parsed.get("detail", detail))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(exc.code, detail or "remote request failed") from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc


def request_multipart(
    *,
    base_url: str,
    path: str,
    file_bytes: bytes,
    file_field: str = "file",
    file_name: str = "upload.bin",
    content_type: Optional[str] = None,
    extra_fields: Optional[Dict[str, str]] = None,
    token: Optional[str] = None,
    extra_headers: Optional[Dict[str, str]] = None,
    timeout: int = 300,
) -> Any:
    """POST multipart/form-data 上传单个文件 + 可选额外字段；返回解析后的 JSON。
    自己拼 body 避免引入 requests 依赖，PyInstaller 打包更轻。
    """
    url = base_url.rstrip("/") + path
    if content_type is None:
        content_type = mimetypes.guess_type(file_name)[0] or "application/octet-stream"

    boundary = "----flops-core-" + secrets.token_hex(16)
    crlf = b"\r\n"
    body = bytearray()
    if extra_fields:
        for k, v in extra_fields.items():
            body += f"--{boundary}".encode() + crlf
            body += f'Content-Disposition: form-data; name="{k}"'.encode() + crlf + crlf
            body += str(v).encode("utf-8") + crlf
    body += f"--{boundary}".encode() + crlf
    body += f'Content-Disposition: form-data; name="{file_field}"; filename="{file_name}"'.encode() + crlf
    body += f"Content-Type: {content_type}".encode() + crlf + crlf
    body += file_bytes + crlf
    body += f"--{boundary}--".encode() + crlf

    headers = {
        "Content-Type": f"multipart/form-data; boundary={boundary}",
        "Content-Length": str(len(body)),
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if extra_headers:
        headers.update(extra_headers)
    request = urllib.request.Request(url=url, data=bytes(body), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read().decode("utf-8")
            if not raw:
                return {}
            return json.loads(raw)
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8") if exc.fp else ""
        try:
            parsed = json.loads(detail)
            if isinstance(parsed, dict):
                detail = str(parsed.get("detail", detail))
        except json.JSONDecodeError:
            pass
        raise RuntimeErrorResponse(exc.code, detail or "multipart upload failed") from exc
    except urllib.error.URLError as exc:
        raise RuntimeErrorResponse(502, f"Cannot connect to remote server: {exc}") from exc
