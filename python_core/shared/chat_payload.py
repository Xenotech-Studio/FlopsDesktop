"""Normalize chat `message` from Core HTTP payloads (string or multimodal list, FlopsWeb-aligned)."""

from __future__ import annotations

from typing import Any, List, Union

ChatMessagePayload = Union[str, List[Any]]


def scalar_str_from_payload(val: Any) -> str:
    """
    将 JSON 里应为字符串的字段安全转为 str。
    避免 `(val or "").strip()` 在 val 为 list/dict 等真值时调用 `.strip()` 崩溃。
    """
    if val is None:
        return ""
    if isinstance(val, str):
        return val.strip()
    if isinstance(val, (list, tuple)):
        if len(val) == 0:
            return ""
        return scalar_str_from_payload(val[0])
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return str(val).strip()
    return str(val).strip()


def normalize_outbound_message(payload: Any) -> ChatMessagePayload:
    """Extract `message` from a request body dict: str (trimmed) or list (OpenAI-style content parts)."""
    if not isinstance(payload, dict):
        return ""
    raw = payload.get("message")
    if isinstance(raw, tuple):
        return list(raw)
    if isinstance(raw, list):
        return raw
    if raw is None:
        return ""
    return str(raw).strip()


def outbound_message_is_nonempty(message: ChatMessagePayload) -> bool:
    if isinstance(message, list):
        return len(message) > 0
    return bool(str(message).strip())
