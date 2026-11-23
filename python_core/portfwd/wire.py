"""与中继的线协议（与主仓 backend/subsystems/port_relay_system/protocol.py 逐字节一致）。

二进制帧 ``0x01 | stream_id(u32 BE) | payload``；文本帧为 JSON 控制消息。导入方自选的流号
恒为奇数，中继给导出侧分配的恒为偶数。
"""
from __future__ import annotations

import struct
from typing import Optional, Tuple

PROTOCOL_VERSION = 1
SESSION_PATH = "/portfwd/v1/session"
DATA_FRAME = 0x01
_HEADER = struct.Struct(">BI")
HEADER_BYTES = _HEADER.size
MAX_DATA_PAYLOAD = 32 * 1024
MAX_STREAM_ID = 0xFFFFFFFF
DEFAULT_WINDOW = 256 * 1024


def encode_data(stream_id: int, payload: bytes) -> bytes:
    if not 0 < stream_id <= MAX_STREAM_ID:
        raise ValueError("stream id out of range")
    if len(payload) > MAX_DATA_PAYLOAD:
        raise ValueError("payload too large")
    return _HEADER.pack(DATA_FRAME, stream_id) + payload


def decode_data(frame: bytes) -> Optional[Tuple[int, bytes]]:
    if len(frame) < HEADER_BYTES or len(frame) > HEADER_BYTES + MAX_DATA_PAYLOAD:
        return None
    kind, stream_id = _HEADER.unpack_from(frame)
    if kind != DATA_FRAME or stream_id == 0:
        return None
    return stream_id, bytes(frame[HEADER_BYTES:])
