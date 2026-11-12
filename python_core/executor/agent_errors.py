"""Extract CLI terminal errors independently of text/reasoning blocks and log tails."""
from __future__ import annotations

import json
import re
from typing import Any

MAX_ERROR = 65536


def clean_error(value: Any) -> dict[str, Any] | None:
    if isinstance(value, dict) and isinstance(value.get("error"), dict):
        value = {**value, **value["error"]}
    if isinstance(value, dict):
        message = value.get("message") or value.get("error") or ""
        code = value.get("code") or value.get("type") or ""
    else:
        message, code = value, ""
    if not isinstance(message, str) or not message.strip():
        return None
    message = re.sub(r"(?i)\bbearer\s+\S+", "Bearer [redacted]", message)
    message = re.sub(r"\b(?:sk-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)", "[redacted]", message)
    message = re.sub(r'''(?i)(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|secret)["']?\s*[:=]\s*)["']?[^\s,}"']+["']?''', r"\1[redacted]", message)
    result: dict[str, Any] = {"message": message[:MAX_ERROR], "code": str(code)[:128]}
    if isinstance(value, dict):
        for key in ("type", "status_code", "param"):
            field = value.get(key)
            if isinstance(field, (str, int)):
                result[key] = field
    if len(message) > MAX_ERROR:
        result.update(truncated=True, original_length=len(message))
    return result


def error_from_event(obj: dict[str, Any]) -> dict[str, Any] | None:
    kind = obj.get("type")
    if kind == "turn.failed":
        return clean_error(obj.get("error"))
    if kind == "error":
        return clean_error(obj.get("error") or obj)
    if kind == "item.completed" and isinstance(obj.get("item"), dict):
        item = obj["item"]
        if item.get("type") == "error":
            return clean_error(item)
    if kind == "result" and obj.get("is_error") is True:
        errors = obj.get("errors")
        return clean_error("\n".join(str(x) for x in errors) if isinstance(errors, list) and errors else obj.get("result"))
    if kind == "assistant" and obj.get("error"):
        message = obj.get("message") or {}
        content = message.get("content") or []
        return clean_error({"code": obj["error"], "message": "\n".join(
            x.get("text", "") for x in content if isinstance(x, dict) and x.get("type") == "text")})
    return None


def successful_terminal_event(obj: dict[str, Any]) -> bool:
    return obj.get("type") == "turn.completed" or (
        obj.get("type") == "result" and obj.get("is_error") is False)


def terminal_error(raw: str, stderr: str, exit_code: int | None) -> dict[str, Any] | None:
    if exit_code is None:
        return None
    found = None
    for line in raw.splitlines():
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if isinstance(obj, dict):
            if successful_terminal_event(obj):
                found = None
            else:
                found = error_from_event(obj) or found
    if found:
        return found
    if exit_code == 0:
        return None
    # Old/non-JSON CLIs: only explicit fatal diagnostic lines, never arbitrary text.
    for line in reversed(stderr.splitlines()):
        if re.search(r"(?i)\bwarn(?:ing)?\b", line):
            continue
        if re.match(r"(?i)^\s*(?:error|fatal)\s*:", line):
            return clean_error(line)
    return None
