"""Shared JSON helpers (e.g. for SSE line parsing)."""

from __future__ import annotations

import json
from typing import Any, Dict, Optional


def parse_json_line(data_line: str) -> Optional[Dict[str, Any]]:
    data_line = data_line.strip()
    if not data_line:
        return None
    try:
        return json.loads(data_line)
    except json.JSONDecodeError:
        return None
