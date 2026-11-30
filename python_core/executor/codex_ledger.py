"""Durable submission receipts, not a queue claiming delivery to Codex."""
from __future__ import annotations

import json
from pathlib import Path
import sqlite3
import threading
from typing import Any

from .codex_app_server import ProtocolError


class Ledger:
    def __init__(self, root: Path):
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.owner_file = (root / "controller.lock").open("a+b")
        try:
            if __import__("os").name == "nt":
                import msvcrt
                self.owner_file.write(b"\0")
                self.owner_file.flush()
                self.owner_file.seek(0)
                msvcrt.locking(self.owner_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.owner_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            self.owner_file.close()
            raise ProtocolError("codex_controller_already_running", "Another Flops controller owns this Codex state") from exc
        self.lock = threading.RLock()
        self.db = sqlite3.connect(root / "receipts.sqlite", check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.execute("CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    def get(self, key: str) -> dict[str, Any]:
        with self.lock:
            row = self.db.execute("SELECT value FROM records WHERE key=?", (key,)).fetchone()
            return json.loads(row[0]) if row else {}

    def put(self, key: str, value: dict[str, Any]) -> None:
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO records VALUES (?,?)", (key, json.dumps(value, ensure_ascii=False)))

    def put_many(self, records: dict[str, dict[str, Any]]) -> None:
        rows = [(key, json.dumps(value, ensure_ascii=False)) for key, value in records.items()]
        with self.lock:
            self.db.execute("BEGIN IMMEDIATE")
            with self.db:
                self.db.executemany("INSERT OR REPLACE INTO records VALUES (?,?)", rows)

    def delete(self, key: str) -> None:
        with self.lock:
            self.db.execute("DELETE FROM records WHERE key=?", (key,))

    def all(self, prefix: str) -> list[dict[str, Any]]:
        with self.lock:
            return [json.loads(row[0]) for row in self.db.execute(
                "SELECT value FROM records WHERE substr(key,1,?)=?", (len(prefix), prefix))]

    def close(self):
        self.db.close()
        self.owner_file.close()
