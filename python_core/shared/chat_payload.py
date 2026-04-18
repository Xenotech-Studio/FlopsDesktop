"""Normalize chat `message` from Core HTTP payloads (string or multimodal list, FlopsWeb-aligned).

List parts:
- OpenAI-style: ``text``, ``image_url``
- Flops Desktop 加号附件（非图片）：``type: flops_attachment``，含 ``url``、``filename``、可选 ``mime_type``、
  ``presentation: url_only`` — 仅将 COS URL 交给模型，正文由 agent 工具读取。
"""

from __future__ import annotations

from typing import Any, List, Union

ChatMessagePayload = Union[str, List[Any]]

# Desktop/Web：加号上传的非图片附件（如 PDF）使用结构化 part，仅传 COS URL，正文由 agent 侧工具读取。
FLOPS_ATTACHMENT_PART_TYPE = "flops_attachment"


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


def _outbound_part_is_nonempty(part: Any) -> bool:
    if not isinstance(part, dict):
        return False
    ptype = part.get("type")
    if ptype == "text":
        return bool(str(part.get("text") or "").strip())
    if ptype == "image_url":
        iu = part.get("image_url")
        if isinstance(iu, str):
            return bool(iu.strip())
        if isinstance(iu, dict):
            return bool(str(iu.get("url") or "").strip())
        return False
    if ptype == FLOPS_ATTACHMENT_PART_TYPE:
        return bool(str(part.get("url") or "").strip())
    # 其它 OpenAI 风格 part（input_audio 等）：有 type 即视为可能有效，避免误拒收
    return ptype is not None


def outbound_message_is_nonempty(message: ChatMessagePayload) -> bool:
    if isinstance(message, list):
        if len(message) == 0:
            return False
        return any(_outbound_part_is_nonempty(p) for p in message)
    return bool(str(message).strip())
