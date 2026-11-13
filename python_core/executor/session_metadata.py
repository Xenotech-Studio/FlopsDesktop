"""Bounded native title lookup. Never rebuild blocks or infer titles from prompts."""
import json
import os
from pathlib import Path
import re
import sqlite3
from typing import Any, Dict, Optional


def _tail(path: Path, limit: int = 1048576) -> list[bytes]:
    with path.open("rb") as stream:
        size = stream.seek(0, 2)
        stream.seek(max(0, size - limit))
        if size > limit:
            stream.readline()
        return stream.read(limit).splitlines()


def read_session_metadata(agent_type: str, session_id: str, home: Optional[Path] = None) -> Dict[str, Any]:
    result: Dict[str, Any] = {"ok": True, "session_id": session_id, "title": None, "title_status": "not_found"}
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", session_id):
        return {**result, "ok": False, "title_status": "invalid_session_id"}
    base = home or Path.home()

    def found(title: Any, source: str) -> Dict[str, Any]:
        if isinstance(title, str) and title.strip():
            return {**result, "title": title.strip(), "title_status": "available", "title_source": source}
        return result

    try:
        if agent_type == "codex":
            root = Path(os.environ.get("CODEX_HOME") or base / ".codex") if home is None else base / ".codex"
            # The native index is much smaller than rollouts. Search only its bounded tail.
            index = root / "session_index.jsonl"
            if index.exists():
                for line in reversed(_tail(index)):
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue
                    if isinstance(record, dict) and record.get("id") == session_id:
                        value = found(record.get("thread_name"), "codex.session_index.thread_name")
                        if value["title"]:
                            return value
            # Older entries may fall outside the bounded index tail; query one SQLite row.
            for path in sorted(root.glob("state_*.sqlite"), key=lambda p: p.stat().st_mtime, reverse=True):
                try:
                    with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.2) as db:
                        columns = {row[1] for row in db.execute("PRAGMA table_info(threads)")}
                        fields = [field for field in ("name", "title") if field in columns]
                        if not fields:
                            continue
                        row = db.execute(f"SELECT {','.join(fields)} FROM threads WHERE id=? LIMIT 1", (session_id,)).fetchone()
                        if row:
                            for field, value in zip(fields, row):
                                answer = found(value, f"codex.threads.{field}")
                                if answer["title"]:
                                    return answer
                except sqlite3.Error:
                    continue
        elif agent_type == "cursor":
            for path in (base / ".cursor" / "chats").glob(f"*/{session_id}/store.db"):
                with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.2) as db:
                    row = db.execute("SELECT value FROM meta WHERE key='0' LIMIT 1").fetchone()
                    if row and isinstance(row[0], str) and len(row[0]) <= 1048576:
                        try:
                            record = json.loads(row[0])
                        except ValueError:
                            record = json.loads(bytes.fromhex(row[0]))
                        if isinstance(record, dict) and record.get("agentId") == session_id:
                            return found(record.get("name"), "cursor.meta.name")
        elif agent_type == "claude":
            for path in (base / ".claude" / "projects").glob(f"*/{session_id}.jsonl"):
                for line in reversed(_tail(path)):
                    try:
                        record = json.loads(line)
                    except (ValueError, UnicodeError):
                        continue
                    if isinstance(record, dict) and record.get("type") == "ai-title":
                        return found(record.get("aiTitle"), "claude.ai-title")
                result["title_status"] = "not_in_bounded_metadata"
        else:
            result.update(ok=False, title_status="unsupported_agent_type")
    except (OSError, ValueError, sqlite3.Error):
        result.update(ok=False, title_status="metadata_unavailable")
    return result
