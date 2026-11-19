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

import json
import os
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Tuple


_DEFAULT_DB_DIR = Path.home() / ".flops-desktop"
_DEFAULT_DB_NAME = "executor_outbox.db"

# Schema：单表，task_id 作为主键（同一次工具调用最多一条）。
_SCHEMA = """
CREATE TABLE IF NOT EXISTS outbox (
    task_id TEXT PRIMARY KEY,
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_attempt_at REAL,
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_status_created ON outbox(status, created_at);
"""


# 24h 后未送达的 outbox 条目自然 prune（用户机器关机几天后开机，旧任务结果不再有意义）
DEFAULT_PRUNE_AGE_SECONDS = 24 * 3600


class ResultOutbox:
    """线程安全的 SQLite outbox。多个工具线程会并发 put / mark_sent；主 ws.recv 线程会 ack。"""

    def __init__(self, db_path: Optional[Path] = None) -> None:
        if db_path is None:
            _DEFAULT_DB_DIR.mkdir(parents=True, exist_ok=True)
            db_path = _DEFAULT_DB_DIR / _DEFAULT_DB_NAME
        else:
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self.db_path = Path(db_path)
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
                  (task_id, payload_json, status, attempts, last_attempt_at, created_at)
                VALUES (?, ?, 'pending', 0, NULL, ?)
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

    def ack(self, task_id: str) -> bool:
        """收到 server 的 tool_result_ack 时调用：删条目。返回是否真的删了一条（用于日志）。"""
        if not task_id:
            return False
        with self._lock:
            cur = self._conn.execute("DELETE FROM outbox WHERE task_id = ?", (task_id,))
            return cur.rowcount > 0

    # -------------------- read path --------------------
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
