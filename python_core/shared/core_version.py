"""读取 python_core 根目录下的 version.txt / changelog.json（随包分发，单一真相源）。"""

from __future__ import annotations

from pathlib import Path

_PYTHON_CORE_ROOT = Path(__file__).resolve().parent.parent


def core_version_file_path() -> Path:
    return _PYTHON_CORE_ROOT / "version.txt"


def read_core_version_string() -> str:
    try:
        text = core_version_file_path().read_text(encoding="utf-8")
        line = text.strip().splitlines()[0] if text.strip() else ""
        return line.strip()
    except OSError:
        return ""


def read_core_changelog_file_raw() -> str:
    try:
        return (_PYTHON_CORE_ROOT / "changelog.json").read_text(encoding="utf-8")
    except OSError:
        return "[]"
