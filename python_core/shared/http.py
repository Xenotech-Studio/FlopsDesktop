"""Shared HTTP JSON request helper for remote Flops API calls."""

from __future__ import annotations

import json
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
