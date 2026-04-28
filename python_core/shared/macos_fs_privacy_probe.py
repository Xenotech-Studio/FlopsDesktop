"""macOS: stat + limited directory scan on common user paths (Python Core process TCC warm-up)."""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List


def _delay_ms(ms: float) -> None:
    time.sleep(ms / 1000.0)


def _peek_dir_limited(dir_path: Path, max_entries: int = 48) -> Dict[str, Any]:
    try:
        n = 0
        with os.scandir(dir_path) as it:
            for _ in it:
                n += 1
                if n >= max_entries:
                    break
        return {"ok": True, "peeked": n}
    except OSError as e:
        errno = getattr(e, "errno", None)
        return {"ok": False, "error": f"{e.__class__.__name__}:{errno}"}


def build_candidate_paths() -> List[str]:
    home = Path.home()
    out: List[str] = []
    seen = set()

    def add(p: Path) -> None:
        try:
            s = os.path.normpath(os.path.abspath(str(p)))
        except OSError:
            s = os.path.normpath(str(p))
        if not s or s in seen:
            return
        seen.add(s)
        out.append(s)

    add(home)
    for seg in ("Desktop", "Documents", "Downloads", "Movies", "Music", "Pictures", "Public"):
        add(home / seg)
    add(home / "Library")
    add(Path("/tmp"))
    try:
        for entry in Path("/Volumes").iterdir():
            if not entry.name or entry.name.startswith("."):
                continue
            add(entry)
    except OSError:
        pass
    return out


def run_python_probe(delay_ms: float = 140.0) -> Dict[str, Any]:
    """对常见路径做 stat + 有限列举，与桌面主进程 probe 列表对齐。"""
    if sys.platform != "darwin":
        return {"ok": True, "skipped": True, "platform": sys.platform}

    probes: List[Dict[str, Any]] = []
    for p in build_candidate_paths():
        row: Dict[str, Any] = {"path": p}
        try:
            os.stat(p)
            row["stat_ok"] = True
        except OSError as e:
            row["stat_error"] = f"{e.__class__.__name__}:{getattr(e, 'errno', '')}"

        _delay_ms(delay_ms)

        peek = _peek_dir_limited(Path(p))
        if peek.get("ok"):
            row["read_dir_peek_ok"] = True
            row["read_dir_peeked"] = peek.get("peeked")
        else:
            row["read_dir_peek_error"] = peek.get("error")

        probes.append(row)
        _delay_ms(delay_ms)

    return {
        "ok": True,
        "probes": probes,
        "count": len(probes),
        "phase": "python_core",
    }
