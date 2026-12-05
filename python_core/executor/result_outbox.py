"""Executor result outbox：让 run_tool 的最终 result/failed 在 server reload 期间也不丢。

关键流程：
1. 工具跑完 → 写 outbox (status=pending) → 立刻尝试通过 WS 发送
2. 收到 server `tool_result_ack {task_id}` → 删 outbox 条目
3. WS 断开后 server 起来 → executor 重连 → auth_ok 后**先把 outbox 全量按时间序重发**，再恢复正常 run_tool 接收
4. 后台 retry：每 30s 扫一次 outbox，超过 60s 未 ACK 的 pending 条目重发（覆盖"WS 没断但消息丢了"的边界）

不在此模块处理：网络层 WS 通信本身、ACK 接收（由 remote.py 主循环识别 type='tool_result_ack' 调 ack(task_id)）。
本模块只管"持久化 + 取出 + 删除"三件事，加上一个轻量的 retry 调度。

存储：SQLite，文件 ~/.flops-desktop/executor_outbox.db。表 outbox(task_id PK, payload_json, status, attempts, last_attempt_at, created_at)。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple


_DEFAULT_DB_DIR = Path.home() / ".flops-desktop"
_DEFAULT_DB_NAME = "executor_outbox.db"

# Schema：主表 outbox（task_id 主键，未 ACK 待投递）+ 隔离表 outbox_quarantine（永久不可投递但无损保留）。
_SCHEMA = """
CREATE TABLE IF NOT EXISTS outbox (
    task_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt_at REAL,
    created_at REAL NOT NULL,
    last_error TEXT,
    protocol_rejects INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox(status, created_at);
CREATE TABLE IF NOT EXISTS outbox_quarantine (
    task_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    payload_bytes INTEGER NOT NULL,
    reason TEXT NOT NULL,
    backup_path TEXT,
    quarantined_at REAL NOT NULL,
    original_created_at REAL
);
CREATE INDEX IF NOT EXISTS idx_outbox_quarantine_at ON outbox_quarantine(quarantined_at);
"""


# 24h 后未送达的 outbox 条目自然 prune（用户机器关机几天后开机，旧任务结果不再有意义）
DEFAULT_PRUNE_AGE_SECONDS = 24 * 3600


def _safe_backup_stem(task_id: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(task_id or "task")).strip("._-")
    if not cleaned:
        cleaned = "task"
    digest = hashlib.sha256(str(task_id).encode("utf-8", errors="surrogatepass")).hexdigest()[:12]
    return f"{cleaned[:80]}_{digest}"


class ResultOutbox:
    """线程安全的 SQLite outbox。多个工具线程会并发 put / mark_sent；主 ws.recv 线程会 ack。"""

    def __init__(self, db_path: Optional[Path] = None) -> None:
        if db_path is None:
            _DEFAULT_DB_DIR.mkdir(parents=True, exist_ok=True)
            db_path = _DEFAULT_DB_DIR / _DEFAULT_DB_NAME
        else:
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self.db_path = Path(db_path)
        self.quarantine_dir = self.db_path.parent / "quarantined_outbox"
        # check_same_thread=False：允许多线程使用同一连接；并发由 self._lock 串行化。
        # isolation_level=None：自动 commit 模式（每条 SQL 立即生效），简化错误处理。
        self._conn = sqlite3.connect(
            str(self.db_path),
            check_same_thread=False,
            isolation_level=None,
            timeout=10,
        )
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._lock = threading.Lock()
        with self._lock:
            for stmt in _SCHEMA.strip().split(";"):
                s = stmt.strip()
                if s:
                    self._conn.execute(s)
            self._ensure_migrations_locked()

    def _ensure_migrations_locked(self) -> None:
        cols = {row[1] for row in self._conn.execute("PRAGMA table_info(outbox)").fetchall()}
        if "last_error" not in cols:
            self._conn.execute("ALTER TABLE outbox ADD COLUMN last_error TEXT")
        if "protocol_rejects" not in cols:
            self._conn.execute("ALTER TABLE outbox ADD COLUMN protocol_rejects INTEGER NOT NULL DEFAULT 0")

    # -------------------- write path --------------------
    def put(self, task_id: str, payload: Dict[str, Any]) -> None:
        """工具跑完时调用：把 result/failed payload 落盘。task_id 重复时覆盖（INSERT OR REPLACE）。"""
        if not task_id:
            return
        payload_json = json.dumps(payload, ensure_ascii=False)
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                INSERT OR REPLACE INTO outbox
                  (task_id, payload_json, status, attempts, last_attempt_at, created_at, last_error, protocol_rejects)
                VALUES (?, ?, 'pending', 0, NULL, ?, NULL, 0)
                """,
                (task_id, payload_json, now),
            )

    def mark_sent(self, task_id: str) -> None:
        """ws.send 之后调用：记录"已尝试发送"，attempts 自增；不删条目（要等 ACK）。"""
        if not task_id:
            return
        now = time.time()
        with self._lock:
            self._conn.execute(
                """
                UPDATE outbox
                SET attempts = attempts + 1, last_attempt_at = ?
                WHERE task_id = ?
                """,
                (now, task_id),
            )

    def mark_send_failed(self, task_id: str, error: str) -> None:
        """网络/传输发送失败时调用：保留 pending 供后续重连重试，同时记录错误与尝试次数。"""
        if not task_id:
            return
        now = time.time()
        err_text = str(error or "")[:1000]
        with self._lock:
            self._conn.execute(
                """
                UPDATE outbox
                SET attempts = attempts + 1, last_attempt_at = ?, last_error = ?
                WHERE task_id = ?
                """,
                (now, err_text, task_id),
            )

    def record_protocol_reject(self, task_id: str, close_code: int, error: str = "") -> int:
        """记录服务端协议级拒收（如 1009/1002/1007），返回该条目的累计协议拒收次数。"""
        if not task_id:
            return 0
        now = time.time()
        err_text = f"close={int(close_code)}" + (f": {error}" if error else "")
        err_text = err_text[:1000]
        with self._lock:
            cur = self._conn.execute(
                """
                UPDATE outbox
                SET attempts = attempts + 1,
                    protocol_rejects = COALESCE(protocol_rejects, 0) + 1,
                    last_attempt_at = ?,
                    last_error = ?
                WHERE task_id = ?
                """,
                (now, err_text, task_id),
            )
            if cur.rowcount <= 0:
                return 0
            row = self._conn.execute(
                "SELECT protocol_rejects FROM outbox WHERE task_id = ?",
                (task_id,),
            ).fetchone()
            return int(row[0]) if row and row[0] is not None else 0

    def _write_backup_file(
        self,
        task_id: str,
        payload_json: str,
        backup_dir: Optional[Path] = None,
    ) -> Optional[str]:
        target_dir = Path(backup_dir) if backup_dir is not None else self.quarantine_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(target_dir, 0o700)
        except OSError:
            pass
        stem = _safe_backup_stem(task_id)
        ts_ms = int(time.time() * 1000)
        final_path = target_dir / f"{stem}_{ts_ms}.json"
        tmp_path = target_dir / f".{stem}_{ts_ms}.{os.getpid()}.{threading.get_ident()}.tmp"
        raw_bytes = payload_json.encode("utf-8", errors="surrogatepass")
        fd = os.open(str(tmp_path), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(raw_bytes)
                f.flush()
                os.fsync(f.fileno())
            os.replace(str(tmp_path), str(final_path))
            try:
                os.chmod(final_path, 0o600)
            except OSError:
                pass
            return str(final_path)
        except Exception:
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise

    def quarantine(
        self,
        task_id: str,
        *,
        payload: Optional[Dict[str, Any]] = None,
        payload_json: Optional[str] = None,
        reason: str,
        replacement_payload: Optional[Dict[str, Any]] = None,
        replacement_builder: Optional[Callable[[Optional[str], int], Dict[str, Any]]] = None,
        backup_dir: Optional[Path] = None,
    ) -> Dict[str, Any]:
        """无损隔离不可投递的持久条目：
        1. 将原始完整 JSON 原子写入 0600 本地备份文件；
        2. 完整写入 SQLite `outbox_quarantine` 表（不受 `prune_old()` 删除）；
        3. 用显式小错误/轻量通知替换 `outbox` 中的原条目（或删除），解除队头阻塞。
        """
        if not task_id:
            raise ValueError("task_id is required")
        existing_created: Optional[float] = None
        if payload_json is None:
            if payload is not None:
                try:
                    payload_json = json.dumps(payload, ensure_ascii=False, allow_nan=False)
                except Exception:
                    payload_json = json.dumps(payload, ensure_ascii=False, default=str)
            else:
                with self._lock:
                    row = self._conn.execute(
                        "SELECT payload_json, created_at FROM outbox WHERE task_id = ?",
                        (task_id,),
                    ).fetchone()
                if row is None:
                    raise KeyError(f"outbox entry not found: {task_id}")
                payload_json = str(row[0])
                existing_created = float(row[1]) if row[1] is not None else None
        payload_bytes = len(payload_json.encode("utf-8", errors="surrogatepass"))
        backup_path: Optional[str] = None
        try:
            backup_path = self._write_backup_file(task_id, payload_json, backup_dir=backup_dir)
        except Exception:
            backup_path = None
        built_replacement = (
            replacement_builder(backup_path, payload_bytes)
            if replacement_builder is not None
            else replacement_payload
        )
        now = time.time()
        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                if existing_created is None:
                    row = self._conn.execute(
                        "SELECT created_at FROM outbox WHERE task_id = ?",
                        (task_id,),
                    ).fetchone()
                    if row is not None and row[0] is not None:
                        existing_created = float(row[0])
                orig_created = existing_created if existing_created is not None else now
                self._conn.execute(
                    """
                    INSERT OR REPLACE INTO outbox_quarantine
                      (task_id, payload_json, payload_bytes, reason, backup_path, quarantined_at, original_created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (task_id, payload_json, payload_bytes, str(reason), backup_path, now, orig_created),
                )
                if built_replacement is not None:
                    repl_json = json.dumps(built_replacement, ensure_ascii=False)
                    self._conn.execute(
                        """
                        INSERT OR REPLACE INTO outbox
                          (task_id, payload_json, status, attempts, last_attempt_at, created_at, last_error, protocol_rejects)
                        VALUES (?, ?, 'pending', 0, NULL, ?, ?, 0)
                        """,
                        (task_id, repl_json, orig_created, str(reason)[:1000]),
                    )
                else:
                    self._conn.execute("DELETE FROM outbox WHERE task_id = ?", (task_id,))
                self._conn.execute("COMMIT")
            except Exception:
                self._conn.execute("ROLLBACK")
                raise
        return {
            "task_id": task_id,
            "payload_bytes": payload_bytes,
            "reason": str(reason),
            "backup_path": backup_path,
            "quarantined_at": now,
            "replacement_payload": built_replacement,
        }

    def ack(self, task_id: str) -> bool:
        """收到 server 的 tool_result_ack 时调用：删条目。返回是否真的删了一条（用于日志）。"""
        if not task_id:
            return False
        with self._lock:
            cur = self._conn.execute("DELETE FROM outbox WHERE task_id = ?", (task_id,))
            return cur.rowcount > 0

    # -------------------- read path --------------------
    def get_raw(self, task_id: str) -> Optional[Tuple[str, float]]:
        if not task_id:
            return None
        with self._lock:
            row = self._conn.execute(
                "SELECT payload_json, created_at FROM outbox WHERE task_id = ?",
                (task_id,),
            ).fetchone()
        if row is None:
            return None
        return (str(row[0]), float(row[1]))

    def list_quarantined(self, limit: int = 100) -> List[Dict[str, Any]]:
        lim = max(1, min(int(limit), 1000))
        with self._lock:
            rows = self._conn.execute(
                """
                SELECT task_id, payload_bytes, reason, backup_path, quarantined_at, original_created_at
                FROM outbox_quarantine
                ORDER BY quarantined_at DESC
                LIMIT ?
                """,
                (lim,),
            ).fetchall()
        return [
            {
                "task_id": str(r[0]),
                "payload_bytes": int(r[1]),
                "reason": str(r[2]),
                "backup_path": r[3],
                "quarantined_at": float(r[4]),
                "original_created_at": float(r[5]) if r[5] is not None else None,
            }
            for r in rows
        ]

    def get_quarantined(self, task_id: str) -> Optional[Dict[str, Any]]:
        if not task_id:
            return None
        with self._lock:
            row = self._conn.execute(
                """
                SELECT task_id, payload_json, payload_bytes, reason, backup_path, quarantined_at, original_created_at
                FROM outbox_quarantine
                WHERE task_id = ?
                """,
                (task_id,),
            ).fetchone()
        if row is None:
            return None
        pj = str(row[1])
        parsed: Optional[Dict[str, Any]] = None
        try:
            obj = json.loads(pj)
            if isinstance(obj, dict):
                parsed = obj
        except Exception:
            parsed = None
        return {
            "task_id": str(row[0]),
            "payload_json": pj,
            "payload": parsed,
            "payload_bytes": int(row[2]),
            "reason": str(row[3]),
            "backup_path": row[4],
            "quarantined_at": float(row[5]),
            "original_created_at": float(row[6]) if row[6] is not None else None,
        }
    def iter_pending(self, *, max_attempts: Optional[int] = None) -> List[Tuple[str, Dict[str, Any]]]:
        """按 created_at 升序返回所有 pending 条目（task_id, payload dict）。
        max_attempts：如果传入，仅返回 attempts < max_attempts 的；用于过滤"重发太多次"的死信。
        """
        with self._lock:
            sql = "SELECT task_id, payload_json, attempts FROM outbox WHERE status = 'pending' ORDER BY created_at ASC"
            cur = self._conn.execute(sql)
            rows = cur.fetchall()
        out: List[Tuple[str, Dict[str, Any]]] = []
        for tid, pj, attempts in rows:
            if max_attempts is not None and attempts >= max_attempts:
                continue
            try:
                p = json.loads(pj)
            except Exception:
                continue
            if isinstance(p, dict):
                out.append((str(tid), p))
        return out

    def stale_pending(self, *, older_than_seconds: float) -> List[Tuple[str, Dict[str, Any]]]:
        """返回 last_attempt_at 早于阈值（或从未尝试过）的 pending 条目，用于 retry loop。"""
        cutoff = time.time() - older_than_seconds
        with self._lock:
            cur = self._conn.execute(
                """
                SELECT task_id, payload_json
                FROM outbox
                WHERE status = 'pending'
                  AND (last_attempt_at IS NULL OR last_attempt_at < ?)
                ORDER BY created_at ASC
                """,
                (cutoff,),
            )
            rows = cur.fetchall()
        out: List[Tuple[str, Dict[str, Any]]] = []
        for tid, pj in rows:
            try:
                p = json.loads(pj)
            except Exception:
                continue
            if isinstance(p, dict):
                out.append((str(tid), p))
        return out

    def count_pending(self) -> int:
        with self._lock:
            cur = self._conn.execute("SELECT COUNT(*) FROM outbox WHERE status = 'pending'")
            row = cur.fetchone()
        return int(row[0]) if row else 0

    # -------------------- maintenance --------------------
    def prune_old(self, max_age_seconds: float = DEFAULT_PRUNE_AGE_SECONDS) -> int:
        """删除 created_at 超过阈值的条目（默认 24h）。返回删除条数。"""
        cutoff = time.time() - max_age_seconds
        with self._lock:
            cur = self._conn.execute("DELETE FROM outbox WHERE created_at < ?", (cutoff,))
            return cur.rowcount

    def close(self) -> None:
        with self._lock:
            try:
                self._conn.close()
            except Exception:
                pass


# 全局单例，避免每次 open db；FlopsDesktop 进程生命周期内复用。
_singleton: Optional[ResultOutbox] = None
_singleton_lock = threading.Lock()


def get_outbox() -> ResultOutbox:
    """返回进程级单例。多线程安全。"""
    global _singleton
    if _singleton is not None:
        return _singleton
    with _singleton_lock:
        if _singleton is None:
            _singleton = ResultOutbox()
    return _singleton


def task_event_key(task_id: str, event: str, event_id: str = "") -> str:
    return f"{task_id}|{event}|accepted" if event == "started" and event_id == "accepted" else f"{task_id}|{event}"


def acknowledge_task_event(outbox: ResultOutbox, data: Dict[str, Any]) -> None:
    task_id = str(data.get("task_id") or "").strip()
    event = data.get("event")
    event_id = data.get("event_id") or ""
    if task_id and event in ("started", "finished") and (
        not event_id or (event == "started" and event_id == "accepted")
    ):
        outbox.ack(task_event_key(task_id, event, event_id))
