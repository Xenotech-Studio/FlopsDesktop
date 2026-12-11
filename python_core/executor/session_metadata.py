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


def _read_agy_metadata_model(session_id: str, base: Path, home: Optional[Path]) -> Dict[str, str]:
    env_dir = os.environ.get("AGY_CONFIG_DIR") if home is None else None
    root = Path(env_dir).expanduser() if env_dir else (base / ".gemini" / "antigravity-cli")
    path = root / "brain" / session_id / ".system_generated" / "logs" / "transcript.jsonl"
    if not path.exists():
        return {}
    for line in reversed(_tail(path)):
        try:
            record = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        if not isinstance(record, dict) or record.get("type") != "PLANNER_RESPONSE":
            continue
        model = record.get("model")
        if isinstance(model, str) and model.strip() and model.strip().lower() not in ("auto", "default"):
            return {"model": model.strip(), "model_source": "agy.transcript.model"}
    return {}


def read_session_metadata(agent_type: str, session_id: str, home: Optional[Path] = None) -> Dict[str, Any]:
    result: Dict[str, Any] = {"ok": True, "session_id": session_id, "title": None, "title_status": "not_found"}
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,200}", session_id):
        return {**result, "ok": False, "title_status": "invalid_session_id"}
    base = home or Path.home()
    agy_model: Dict[str, str] = {}
    if agent_type == "agy":
        try:
            agy_model = _read_agy_metadata_model(session_id, base, home)
        except OSError:
            agy_model = {}
    explicit = read_explicit_title(agent_type, session_id, home)
    if explicit:
        return {**result, **explicit, **agy_model}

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
                        # threads.title may be the whole first_user_message, not an explicit name.
                        fields = [field for field in ("name", "title") if field in columns]
                        if not fields:
                            continue
                        # Compare inside SQLite; never load the first message as a display name.
                        projection = [
                            "CASE WHEN trim(title)=trim(first_user_message) THEN NULL ELSE title END"
                            if field == "title" and "first_user_message" in columns else field
                            for field in fields
                        ]
                        row = db.execute(f"SELECT {','.join(projection)} FROM threads WHERE id=? LIMIT 1", (session_id,)).fetchone()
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
        elif agent_type == "agy":
            result.update(agy_model)
        else:
            result.update(ok=False, title_status="unsupported_agent_type")
    except (OSError, ValueError, sqlite3.Error):
        result.update(ok=False, title_status="metadata_unavailable")
    return result


# Product metadata is durable, independent of a runtime/controller cache. Native
# account roots scope identities so switching CODEX_HOME cannot mix sessions.
def _title_path(home=None):
    return Path(os.environ.get("FLOPS_SUBAGENT_TITLE_DIR") or str((home or Path.home()) / ".flops")) / "subagent-titles.sqlite"


def _namespace(kind, home=None):
    base = home or Path.home()
    env = {"codex": "CODEX_HOME", "claude": "CLAUDE_CONFIG_DIR", "cursor": "CURSOR_CONFIG_DIR", "agy": "AGY_CONFIG_DIR"}.get(kind)
    return str(Path((os.environ.get(env) if env and home is None else None) or base / ("." + kind)).expanduser().resolve())


def read_explicit_title(kind, sid, home=None):
    path = _title_path(home)
    if not path.exists():
        return {}
    try:
        with sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5) as db:
            row = db.execute("SELECT title, native_source FROM titles WHERE kind=? AND namespace=? AND sid=?",
                             (kind, _namespace(kind, home), sid)).fetchone()
        return {"title": row[0], "title_source": "flops.explicit_title", "title_status": "available",
                "title_native_source": row[1]} if row else {}
    except sqlite3.Error:
        return {"title": None, "title_source": "flops.explicit_title", "title_status": "metadata_unavailable"}


def save_explicit_title(kind, sid, title, native_source="", home=None):
    if not sid or not isinstance(title, str) or not title.strip():
        raise ValueError("session_id and nonblank title required")
    path = _title_path(home)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with sqlite3.connect(path, timeout=5) as db:
        db.execute("PRAGMA synchronous=FULL")
        db.execute("CREATE TABLE IF NOT EXISTS titles (kind TEXT, namespace TEXT, sid TEXT, title TEXT NOT NULL, native_source TEXT NOT NULL, PRIMARY KEY(kind,namespace,sid))")
        db.execute("INSERT OR REPLACE INTO titles VALUES (?,?,?,?,?)",
                   (kind, _namespace(kind, home), sid, title.strip(), native_source))
    return read_explicit_title(kind, sid, home)


def validate_title_payload(payload):
    resume = bool(payload.get("resume_session_id"))
    if resume and "title" in payload:
        return "continue forbids title; use update_title with prompt"
    if not resume and "update_title" in payload:
        return "start forbids update_title; use title"
    field = "update_title" if resume else "title"
    if field in payload or (not resume and payload.get("_subagent_title_v1")):
        value = payload.get(field)
        if not isinstance(value, str) or not value.strip():
            return field + " must be a nonblank string"
    if payload.get("_subagent_title_v1") or "title" in payload or "update_title" in payload:
        if not isinstance(payload.get("prompt"), str) or not payload["prompt"].strip():
            return "prompt required; title-only calls are not supported"
    return None


def apply_payload_title(kind, payload, sid):
    title = payload.get("update_title" if payload.get("resume_session_id") else "title")
    if title is None:
        return read_explicit_title(kind, sid)
    try:
        return {**save_explicit_title(kind, sid, title), "title_update": {"status": "applied"}}
    except (OSError, sqlite3.Error, ValueError) as exc:
        return {"ok": False, "agent_ok": False, "error_code": "title_update_failed", "error": str(exc),
                "terminal_error": {"code": "title_update_failed", "message": str(exc), "source": "flops.explicit_title"},
                "title_update": {"status": "failed"}, "delivery": {"status": "unknown"}}


def titled_run(kind):
    """Validate before launch; attach only confirmed session identity, never prompt."""
    from functools import wraps
    def decorate(fn):
        @wraps(fn)
        def run(self, payload, *args, **kwargs):
            error = validate_title_payload(payload)
            if error:
                return {"ok": False, "error_code": "invalid_arguments", "error": error,
                        "delivery": {"status": "not_delivered"}}
            result = fn(self, payload, *args, **kwargs)
            if (kind == "codex" and payload.get("_codex_control_v1")) or (
                    kind == "claude" and payload.get("_claude_control_v1")) or (
                    kind == "agy" and payload.get("_agy_acp_control_v1")):
                return result  # the session controller manages rename and message idempotency
            sid = result.get("session_id")
            if sid and not payload.get("background"):
                if result.get("error_code") != "session_not_found":
                    result.update(apply_payload_title(kind, payload, sid))
                else:
                    result.update(read_explicit_title(kind, sid))
            elif sid:
                result.update(read_explicit_title(kind, sid))
            if ("title" in payload or "update_title" in payload) and not sid and not payload.get("background") and result.get("ok") is not False:
                result.update(ok=False, error_code="title_session_unconfirmed",
                              error="CLI returned no session identity; title was not persisted",
                              title_update={"status": "failed"}, delivery={"status": "unknown"})
            if ("title" in payload or "update_title" in payload) and "title_update" not in result:
                result["title_update"] = {"status": "pending" if result.get("background") and result.get("ok") is not False else "not_applied"}
            return result
        return run
    return decorate


def titled_read(kind):
    from functools import wraps
    def decorate(fn):
        @wraps(fn)
        def read(self, payload, *args, **kwargs):
            result = fn(self, payload, *args, **kwargs)
            if result.get("sessions") is not None:
                for entry in result["sessions"]:
                    entry.update(read_explicit_title(kind, entry.get("session_id")))
            elif result.get("ok") is not False:
                result.update(read_explicit_title(kind, payload.get("session_id")))
            return result
        return read
    return decorate
