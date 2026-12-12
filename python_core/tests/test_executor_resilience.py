"""End-to-end resilience tests for Layer 1 (bounded bg task list) and Layer 2
(lossless outbox quarantine, HOL isolation, ephemeral RPC, TLS/WS fault injection).
"""
from __future__ import annotations

import json
import os
import socket
import ssl
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from websockets.sync.server import serve

from python_core.executor import bg_task_registry, remote, result_outbox
from python_core.shared.service.runtime_service import RuntimeService
from python_core.shared.storage.storage import AppConfigStore, SessionStore


def _wait_for(predicate, timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.02)
    raise AssertionError("timed out waiting for condition")


def _make_self_signed_tls_context(tmp_dir: Path) -> ssl.SSLContext:
    cert = tmp_dir / "cert.pem"
    key = tmp_dir / "key.pem"
    subprocess.check_call(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            str(key),
            "-out",
            str(cert),
            "-days",
            "1",
            "-nodes",
            "-subj",
            "/CN=127.0.0.1",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(certfile=str(cert), keyfile=str(key))
    return ctx


# =====================================================================
# Layer 1: BgTaskRegistry bounded summaries, pagination, and full detail
# =====================================================================


def test_bg_registry_strips_heavy_fields_and_bounds_list_summary(tmp_path):
    reg = bg_task_registry.BgTaskRegistry()
    huge_blocks = [{"type": "tool_result", "content": "X" * 50000} for _ in range(5)]
    huge_stdout = "S" * 100000
    huge_response = "R" * 100000
    long_cmd = "python train.py " + ("--flag=value " * 300)
    log_file = tmp_path / "task.log"
    log_file.write_text("line1\nline2\nfull-detail-tail\n", encoding="utf-8")

    reg.register(
        task_id="task_heavy_1",
        proc=None,
        log_path=str(log_file),
        command=long_cmd,
        cwd=str(tmp_path),
        conversation_id="conv_1",
        description="D" * 1200,
        kind="subagent",
        managed_pid=12345,
        managed_cancel=lambda: None,
        extra={
            "tool_name": "local_codex_agent",
            "subagent_kind": "codex",
            "session_id": "sess_1",
            "prompt_preview": "P" * 800,
            "agent_blocks": huge_blocks,
            "stdout": huge_stdout,
            "response": huge_response,
            "delivery": {
                "status": "completed",
                "mode": "direct",
                "huge_nested": {"blob": "Z" * 20000},
            },
        },
    )
    reg.complete_managed(
        "task_heavy_1",
        {
            "result_text": "FINAL_FULL_RESULT_" + ("A" * 8000),
            "agent_blocks": huge_blocks,
            "stdout": huge_stdout,
            "response": huge_response,
        },
        0,
    )

    # List summary is strictly bounded and omits heavy fields + full result_text.
    page = reg.list_tasks_page(include_running_only=False)
    assert page["count"] == 1
    assert page["total_count"] == 1
    assert page["has_more"] is False
    row = page["tasks"][0]
    for forbidden in ("agent_blocks", "stdout", "response", "result_text", "terminal_error"):
        assert forbidden not in row
    assert row["command_truncated"] is True
    assert len(row["command"]) <= 1024
    assert len(row["description"]) <= 512
    assert len(row["prompt_preview"]) <= 256
    assert row["subagent_kind"] == "codex"
    assert row["session_id"] == "sess_1"
    assert row["delivery"] == {"status": "completed", "mode": "direct"}

    # Full detail path preserves full command, result_text, and log_tail (without heavy fields).
    detail = reg.get_task_detail("task_heavy_1", tail_bytes=4096)
    assert detail is not None
    assert detail["command"] == long_cmd
    assert detail["result_text"].startswith("FINAL_FULL_RESULT_")
    assert len(detail["result_text"]) > 8000
    assert "full-detail-tail" in detail["log_tail"]
    for forbidden in ("agent_blocks", "stdout", "response"):
        assert forbidden not in detail


def test_bg_registry_pagination_byte_budget_and_running_reconciliation():
    reg = bg_task_registry.BgTaskRegistry()
    # 5 running + 10 completed tasks
    for i in range(5):
        reg.register_managed(
            task_id=f"run_{i}",
            command=f"sleep {i}",
            cwd="/tmp",
            pid=1000 + i,
            cancel=lambda: None,
            conversation_id="conv_r",
        )
    for i in range(10):
        tid = f"done_{i}"
        reg.register_managed(
            task_id=tid,
            command=f"echo {i} " + ("x" * 600),
            cwd="/tmp",
            pid=2000 + i,
            cancel=lambda: None,
            conversation_id="conv_d",
        )
        reg.complete_managed(tid, {}, 0)

    # running_only=True MUST return ALL running tasks regardless of small limit (reconciliation invariant).
    running_page = reg.list_tasks_page(include_running_only=True, limit=2)
    assert running_page["count"] == 5
    assert running_page["total_count"] == 5
    assert running_page["has_more"] is False
    assert len(reg.list_tasks(include_running_only=True)) == 5

    # running_only=False supports pagination (limit + offset + has_more).
    p1 = reg.list_tasks_page(include_running_only=False, limit=6, offset=0)
    p2 = reg.list_tasks_page(include_running_only=False, limit=6, offset=6)
    p3 = reg.list_tasks_page(include_running_only=False, limit=6, offset=12)
    assert p1["count"] == 6 and p1["total_count"] == 15 and p1["has_more"] is True
    assert p2["count"] == 6 and p2["has_more"] is True
    assert p3["count"] == 3 and p3["has_more"] is False
    all_ids = [t["task_id"] for t in p1["tasks"] + p2["tasks"] + p3["tasks"]]
    assert len(set(all_ids)) == 15

    # Byte budget caps response size cleanly without dropping the first item.
    budgeted = reg.list_tasks_page(include_running_only=False, limit=50, max_bytes=2500)
    assert 1 <= budgeted["count"] < 15
    assert budgeted["truncated"] is True
    assert budgeted["has_more"] is True


def test_runtime_service_local_task_list_returns_pagination_metadata(tmp_path, monkeypatch):
    from python_core.shared.service import runtime_service as rs_mod

    reg = bg_task_registry.BgTaskRegistry()
    for i in range(4):
        reg.register_managed(
            task_id=f"rt_{i}",
            command=f"echo {i}",
            cwd=str(tmp_path),
            pid=3000 + i,
            cancel=lambda: None,
            conversation_id="conv_rt",
        )
        reg.complete_managed(f"rt_{i}", {}, 0)
    monkeypatch.setattr(rs_mod, "get_bg_task_registry", lambda: reg)
    svc = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    res = svc._run_local_tool_task("local_task_list", {"running_only": False, "limit": 2, "offset": 1})
    assert res["ok"] is True
    assert res["count"] == 2
    assert res["total_count"] == 4
    assert res["offset"] == 1
    assert res["limit"] == 2
    assert res["has_more"] is True


# =====================================================================
# Layer 2: Outbox schema migration & lossless quarantine
# =====================================================================


def test_outbox_migrates_legacy_db_and_quarantines_losslessly(tmp_path):
    db_path = tmp_path / "legacy_outbox.db"
    import sqlite3

    conn = sqlite3.connect(str(db_path))
    conn.execute(
        """
        CREATE TABLE outbox (
            task_id TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_attempt_at REAL,
            created_at REAL NOT NULL
        )
        """
    )
    original_payload = {
        "type": "result",
        "task_id": "legacy_big_1",
        "result": {"ok": True, "important_data": "preserve-me-" + ("Q" * 10000)},
    }
    conn.execute(
        "INSERT INTO outbox VALUES (?, ?, 'pending', 3, NULL, ?)",
        ("legacy_big_1", json.dumps(original_payload, ensure_ascii=False), time.time() - 99999),
    )
    conn.commit()
    conn.close()

    ob = result_outbox.ResultOutbox(db_path)
    try:
        ob.mark_send_failed("legacy_big_1", "transient reset")
        assert ob.record_protocol_reject("legacy_big_1", 1009, "payload too big") == 1

        info = ob.quarantine(
            "legacy_big_1",
            reason="payload_too_large",
            replacement_builder=lambda bp, sz: {
                "type": "result",
                "task_id": "legacy_big_1",
                "result": {
                    "ok": False,
                    "success": False,
                    "error_code": "executor_payload_too_large",
                    "payload_bytes": sz,
                    "quarantined_path": bp,
                },
            },
        )
        backup = Path(info["backup_path"])
        assert backup.exists()
        assert stat.S_IMODE(backup.stat().st_mode) == 0o600
        assert json.loads(backup.read_text(encoding="utf-8")) == original_payload

        q = ob.get_quarantined("legacy_big_1")
        assert q is not None
        assert q["payload"] == original_payload
        assert q["backup_path"] == str(backup)

        # Replacement is now pending in outbox, small and deliverable.
        pending = ob.iter_pending()
        assert len(pending) == 1
        assert pending[0][0] == "legacy_big_1"
        assert pending[0][1]["result"]["error_code"] == "executor_payload_too_large"
        assert pending[0][1]["result"]["quarantined_path"] == str(backup)

        # prune_old NEVER deletes outbox_quarantine.
        ob.prune_old(max_age_seconds=0)
        assert ob.get_quarantined("legacy_big_1") is not None
        assert len(ob.list_quarantined()) == 1
    finally:
        ob.close()


# =====================================================================
# Layer 2: Real TLS/WSS protocol & fault-injection tests
# =====================================================================


def test_real_tls_oversized_outbox_quarantined_no_hol_blocking_and_18mib_frame(tmp_path, monkeypatch):
    """Pre-populated 18.7 MiB outbox head (reproducing Kiri4090) + 2 subsequent durable items
    over real TLS wss:// with server max_size=16 MiB:
    - Zero disconnect loop (single connection!)
    - 18.7 MiB entry losslessly quarantined to DB + 0600 file
    - Explicit structured error delivered & ACKed for oversized item
    - Subsequent queued durable items delivered & ACKed on the SAME connection
    """
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("http_proxy", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("all_proxy", raising=False)

    tls_ctx = _make_self_signed_tls_context(tmp_path)
    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    huge_blob = "B" * (18 * 1024 * 1024 + 700 * 1024)  # ~18.7 MiB (> 16 MiB server limit)
    huge_payload = {
        "type": "result",
        "task_id": "durable_huge_1",
        "result": {"ok": True, "artifact": huge_blob},
    }
    ob.put("durable_huge_1", huge_payload)
    ob.put("durable_ok_2", {"type": "result", "task_id": "durable_ok_2", "result": {"ok": True, "n": 2}})
    ob.put("durable_ok_3", {"type": "result", "task_id": "durable_ok_3", "result": {"ok": True, "n": 3}})

    received = []
    connections = []
    disconnects = []
    stop = threading.Event()

    def handler(ws):
        auth = json.loads(ws.recv())
        connections.append(auth["device_id"])
        ws.send(json.dumps({"type": "auth_ok", "device_id": auth["device_id"]}))
        for raw in ws:
            msg = json.loads(raw)
            if msg.get("type") in ("result", "failed"):
                received.append(msg)
                ws.send(json.dumps({"type": "tool_result_ack", "task_id": msg["task_id"]}))

    server = serve(handler, "127.0.0.1", 0, ssl=tls_ctx, max_size=16 * 1024 * 1024)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"https://127.0.0.1:{server.socket.getsockname()[1]}"

    executor = remote.ExecutorRemote()
    executor.HEARTBEAT_INTERVAL = 5.0

    def _patched_create(url, **kwargs):
        kwargs["sslopt"] = {"cert_reqs": ssl.CERT_NONE}
        return orig_create(url, **kwargs)

    orig_create = remote.websocket.create_connection
    try:
        with (
            patch.object(remote, "get_outbox", return_value=ob),
            patch.object(remote.websocket, "create_connection", side_effect=_patched_create),
        ):
            t = threading.Thread(
                target=lambda: executor.run_ws_loop(
                    base_url=base,
                    access_token="tok",
                    user_id="u1",
                    device_id="dev_test_tls",
                    device_name="TestTLS",
                    workspace_root=str(tmp_path),
                    capabilities=[],
                    on_run_tool=lambda *a: {},
                    stop_event=stop,
                    on_disconnected=disconnects.append,
                ),
                daemon=True,
            )
            t.start()
            _wait_for(lambda: len(received) == 3 and ob.count_pending() == 0, timeout=15.0)
            # Stay connected without disconnecting!
            assert len(connections) == 1
            assert disconnects == []
            assert [m["task_id"] for m in received] == ["durable_huge_1", "durable_ok_2", "durable_ok_3"]
            r0 = received[0]["result"]
            assert r0["ok"] is False and r0["success"] is False
            assert r0["error_code"] == "executor_payload_too_large"
            assert r0["payload_bytes"] > 18 * 1024 * 1024
            backup_path = Path(r0["quarantined_path"])
            assert backup_path.exists()
            assert json.loads(backup_path.read_text(encoding="utf-8")) == huge_payload
            assert ob.get_quarantined("durable_huge_1")["payload"] == huge_payload
            assert received[1]["result"] == {"ok": True, "n": 2}
            assert received[2]["result"] == {"ok": True, "n": 3}
    finally:
        stop.set()
        server.shutdown()
        ob.close()


def test_real_ws_live_oversized_durable_and_ephemeral_semantics(tmp_path, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("http_proxy", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("all_proxy", raising=False)

    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    received = {}
    ready_to_finish = threading.Event()
    stop = threading.Event()

    def handler(ws):
        auth = json.loads(ws.recv())
        ws.send(json.dumps({"type": "auth_ok", "device_id": auth["device_id"]}))
        # 1) Ephemeral normal query (delivery="ephemeral")
        ws.send(json.dumps({
            "type": "run_tool",
            "task_id": "eph_ok_1",
            "tool_name": "local_task_list",
            "arguments": {"mode": "small"},
            "delivery": "ephemeral",
        }))
        # 2) Ephemeral oversized query (web_bg_tasks_ prefix even without explicit delivery)
        ws.send(json.dumps({
            "type": "run_tool",
            "task_id": "web_bg_tasks_big",
            "tool_name": "local_task_list",
            "arguments": {"mode": "huge"},
        }))
        # 3) Durable oversized tool call
        ws.send(json.dumps({
            "type": "run_tool",
            "task_id": "dur_big_1",
            "tool_name": "local_exec_command",
            "arguments": {"mode": "huge"},
        }))
        # 4) Subsequent normal durable tool call on SAME connection
        ws.send(json.dumps({
            "type": "run_tool",
            "task_id": "dur_ok_2",
            "tool_name": "local_exec_command",
            "arguments": {"mode": "small"},
        }))
        for raw in ws:
            msg = json.loads(raw)
            if msg.get("type") == "result":
                received[msg["task_id"]] = msg["result"]
                ws.send(json.dumps({"type": "tool_result_ack", "task_id": msg["task_id"]}))
                if len(received) >= 4:
                    ready_to_finish.set()

    def on_run_tool(send_chunk, tid, tname, args, send_meta, conv_id):
        if args.get("mode") == "huge":
            return {"ok": True, "data": "H" * 16000}
        return {"ok": True, "echo": tid}

    server = serve(handler, "127.0.0.1", 0, max_size=32768)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"

    executor = remote.ExecutorRemote()
    executor.MAX_WS_FRAME_BYTES = 4096
    executor.HEARTBEAT_INTERVAL = 5.0

    try:
        with patch.object(remote, "get_outbox", return_value=ob):
            t = threading.Thread(
                target=lambda: executor.run_ws_loop(
                    base_url=base,
                    access_token="tok",
                    user_id="u1",
                    device_id="dev_live",
                    device_name="Live",
                    workspace_root=str(tmp_path),
                    capabilities=[],
                    on_run_tool=on_run_tool,
                    stop_event=stop,
                ),
                daemon=True,
            )
            t.start()
            assert ready_to_finish.wait(10.0)
            _wait_for(lambda: ob.count_pending() == 0, timeout=5.0)
            # Ephemeral queries were NOT persisted to outbox or quarantine
            assert received["eph_ok_1"] == {"ok": True, "echo": "eph_ok_1"}
            assert received["web_bg_tasks_big"]["error_code"] == "executor_payload_too_large"
            assert "quarantined_path" not in received["web_bg_tasks_big"]
            assert ob.get_quarantined("web_bg_tasks_big") is None
            # Durable huge result WAS quarantined losslessly + backup file exists
            dur_err = received["dur_big_1"]
            assert dur_err["error_code"] == "executor_payload_too_large"
            assert dur_err["quarantined_path"] and Path(dur_err["quarantined_path"]).exists()
            assert ob.get_quarantined("dur_big_1")["payload"]["result"]["data"] == "H" * 16000
            # Subsequent durable call succeeded on the same connection
            assert received["dur_ok_2"] == {"ok": True, "echo": "dur_ok_2"}
    finally:
        stop.set()
        server.shutdown()
        ob.close()


def test_fault_injection_send_failure_aborts_socket_never_reenters_recv_data(tmp_path):
    """Transient SSL/socket error during outbox replay MUST:
    1) Abort/close broken WS immediately (never call ws.recv_data() on a half-written SSLSocket!)
    2) Keep entry pending & increment attempts (NOT quarantine!)
    3) Deliver & ACK cleanly on the next reconnect.
    """
    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    ob.put("transient_1", {"type": "result", "task_id": "transient_1", "result": {"ok": True}})

    stop = threading.Event()
    delivered = []
    recv_data_called_on_broken = []
    abort_called_on_broken = []
    attempts = {"n": 0}

    class BrokenThenHealthyWS:
        def __init__(self, broken: bool):
            self.broken = broken
            self.closed = False
            self._ack_sent = False

        def settimeout(self, t):
            pass

        def send(self, data):
            msg = json.loads(data)
            if msg.get("type") == "auth":
                return
            if self.broken:
                raise ssl.SSLEOFError("simulated mid-write TLS drop")
            delivered.append(msg)

        def recv(self):
            return json.dumps({"type": "auth_ok", "device_id": "dev_fi"})

        def recv_data(self, control_frame=True):
            if self.broken:
                recv_data_called_on_broken.append(True)
                raise AssertionError("recv_data must NEVER be called after a failed send!")
            if not self._ack_sent and delivered:
                self._ack_sent = True
                return (
                    remote.websocket.ABNF.OPCODE_TEXT,
                    json.dumps({"type": "tool_result_ack", "task_id": "transient_1"}).encode("utf-8"),
                )
            stop.set()
            raise socket.timeout()

        def ping(self, payload):
            pass

        def abort(self):
            if self.broken:
                abort_called_on_broken.append(True)
            self.closed = True

        def close(self):
            self.closed = True

    def factory(*args, **kwargs):
        attempts["n"] += 1
        return BrokenThenHealthyWS(broken=(attempts["n"] == 1))

    executor = remote.ExecutorRemote()
    executor.RETRY_MAX = 0.05
    orig_wait = stop.wait

    try:
        with (
            patch.object(remote, "get_outbox", return_value=ob),
            patch.object(remote.websocket, "create_connection", side_effect=factory),
            patch.object(stop, "wait", side_effect=lambda _d: orig_wait(0.01)),
        ):
            executor.run_ws_loop(
                base_url="https://127.0.0.1:9999",
                access_token="tok",
                user_id="u1",
                device_id="dev_fi",
                device_name="FI",
                workspace_root=str(tmp_path),
                capabilities=[],
                on_run_tool=lambda *a: {},
                stop_event=stop,
            )
        assert attempts["n"] == 2
        assert recv_data_called_on_broken == []
        assert abort_called_on_broken == [True]
        assert len(delivered) == 1 and delivered[0]["task_id"] == "transient_1"
        assert ob.count_pending() == 0
        assert ob.list_quarantined() == []
    finally:
        ob.close()


def test_real_ws_close_1009_quarantines_culprit_and_delivers_rest_while_1012_retries(tmp_path, monkeypatch):
    """Wire-level server Close(1009) (when server max_size < client MAX_WS_FRAME_BYTES) triggers
    lossless quarantine of the exact offending item so next reconnect delivers the rest;
    whereas transient server Close(1012) NEVER quarantines and retries cleanly.
    """
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("http_proxy", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("all_proxy", raising=False)

    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    item_b_payload = {"type": "result", "task_id": "item_b", "result": {"ok": True, "blob": "M" * 8000}}
    ob.put("item_a", {"type": "result", "task_id": "item_a", "result": {"ok": True, "v": "a"}})
    ob.put("item_b", item_b_payload)
    ob.put("item_c", {"type": "result", "task_id": "item_c", "result": {"ok": True, "v": "c"}})

    received = []
    conn_count = {"n": 0}
    stop = threading.Event()

    def handler(ws):
        conn_count["n"] += 1
        auth = json.loads(ws.recv())
        ws.send(json.dumps({"type": "auth_ok", "device_id": auth["device_id"]}))
        if conn_count["n"] == 1:
            # First connection: accept item_a, then server enforces max_size=4096 and closes 1009 on item_b.
            try:
                for raw in ws:
                    msg = json.loads(raw)
                    if msg.get("type") == "result":
                        received.append(msg)
                        ws.send(json.dumps({"type": "tool_result_ack", "task_id": msg["task_id"]}))
            except Exception:
                pass
        elif conn_count["n"] == 2:
            # Second connection: simulate transient server restart (Close 1012) before ACKing anything.
            ws.close(1012, "server reloading")
        else:
            # Third connection: accept quarantined notice for item_b + intact item_c.
            for raw in ws:
                msg = json.loads(raw)
                if msg.get("type") == "result":
                    received.append(msg)
                    ws.send(json.dumps({"type": "tool_result_ack", "task_id": msg["task_id"]}))

    server = serve(handler, "127.0.0.1", 0, max_size=4096)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"

    executor = remote.ExecutorRemote()
    executor.MAX_WS_FRAME_BYTES = 65536  # Deliberately > server's 4096 to exercise wire Close(1009)
    executor.HEARTBEAT_INTERVAL = 5.0
    orig_wait = stop.wait

    try:
        with (
            patch.object(remote, "get_outbox", return_value=ob),
            patch.object(stop, "wait", side_effect=lambda _d: orig_wait(0.05)),
        ):
            t = threading.Thread(
                target=lambda: executor.run_ws_loop(
                    base_url=base,
                    access_token="tok",
                    user_id="u1",
                    device_id="dev_1009",
                    device_name="1009",
                    workspace_root=str(tmp_path),
                    capabilities=[],
                    on_run_tool=lambda *a: {},
                    stop_event=stop,
                ),
                daemon=True,
            )
            t.start()
            _wait_for(lambda: len(received) == 3 and ob.count_pending() == 0, timeout=15.0)
            by_id = {m["task_id"]: m["result"] for m in received}
            assert by_id["item_a"] == {"ok": True, "v": "a"}
            assert by_id["item_b"]["error_code"] == "executor_payload_too_large"
            assert ob.get_quarantined("item_b")["payload"] == item_b_payload
            # item_c survived Close(1009) AND Close(1012) completely intact without being quarantined!
            assert by_id["item_c"] == {"ok": True, "v": "c"}
            assert ob.get_quarantined("item_c") is None
    finally:
        stop.set()
        server.shutdown()
        ob.close()


def test_real_tls_concurrent_tool_sends_and_server_pings(tmp_path, monkeypatch):
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("http_proxy", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("all_proxy", raising=False)

    tls_ctx = _make_self_signed_tls_context(tmp_path)
    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    received = {}
    stop = threading.Event()

    def handler(ws):
        auth = json.loads(ws.recv())
        ws.send(json.dumps({"type": "auth_ok", "device_id": auth["device_id"]}))
        for i in range(6):
            ws.send(json.dumps({
                "type": "run_tool",
                "task_id": f"conc_{i}",
                "tool_name": "local_exec_command",
                "arguments": {"i": i},
            }))
            ws.ping(f"srv-ping-{i}".encode("ascii"))
        for raw in ws:
            msg = json.loads(raw)
            if msg.get("type") == "result":
                received[msg["task_id"]] = msg["result"]
                ws.send(json.dumps({"type": "tool_result_ack", "task_id": msg["task_id"]}))

    def on_run_tool(send_chunk, tid, tname, args, send_meta, conv_id):
        send_chunk(f"chunk-{args['i']}")
        return {"ok": True, "payload": "C" * 32000, "i": args["i"]}

    server = serve(handler, "127.0.0.1", 0, ssl=tls_ctx)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"https://127.0.0.1:{server.socket.getsockname()[1]}"

    orig_create = remote.websocket.create_connection

    def _patched_create(url, **kwargs):
        assert kwargs.get("enable_multithread") is True
        kwargs["sslopt"] = {"cert_reqs": ssl.CERT_NONE}
        return orig_create(url, **kwargs)

    executor = remote.ExecutorRemote()
    try:
        with (
            patch.object(remote, "get_outbox", return_value=ob),
            patch.object(remote.websocket, "create_connection", side_effect=_patched_create),
        ):
            t = threading.Thread(
                target=lambda: executor.run_ws_loop(
                    base_url=base,
                    access_token="tok",
                    user_id="u1",
                    device_id="dev_conc",
                    device_name="Conc",
                    workspace_root=str(tmp_path),
                    capabilities=[],
                    on_run_tool=on_run_tool,
                    stop_event=stop,
                ),
                daemon=True,
            )
            t.start()
            _wait_for(lambda: len(received) == 6 and ob.count_pending() == 0, timeout=15.0)
            for i in range(6):
                assert received[f"conc_{i}"]["i"] == i
    finally:
        stop.set()
        server.shutdown()
        ob.close()


def test_browser_visual_clear_auth_ok_first_and_no_false_ack(tmp_path, monkeypatch):
    """After auth_ok, flushed browser_visual_clear must only ACK ok=True on genuine True result."""
    monkeypatch.setenv("NO_PROXY", "127.0.0.1,localhost")
    monkeypatch.setenv("no_proxy", "127.0.0.1,localhost")
    monkeypatch.delenv("http_proxy", raising=False)
    monkeypatch.delenv("https_proxy", raising=False)
    monkeypatch.delenv("all_proxy", raising=False)

    ob = result_outbox.ResultOutbox(tmp_path / "outbox.db")
    acks = []
    seen_clears = []
    stop = threading.Event()
    outcomes = {
        "c-fail-dict": {"ok": False, "error": "visual_dom_clear_failed"},
        "c-truthy-nonbool": {"ok": "yes"},
        "c-raise": RuntimeError("bridge down"),
        "c-ok": {"ok": True, "cleared": 1},
    }

    def handler(ws):
        auth = json.loads(ws.recv())
        # Strict contract: auth_ok MUST precede queued browser_visual_clear frames.
        ws.send(json.dumps({"type": "auth_ok", "device_id": auth["device_id"]}))
        for clear_id in ("c-fail-dict", "c-truthy-nonbool", "c-raise", "c-ok"):
            ws.send(json.dumps({
                "type": "browser_visual_clear",
                "clear_id": clear_id,
                "run_id": f"run-{clear_id}",
                "conversation_id": "conv-clear-test",
                "reason": "run_done",
            }))
        for raw in ws:
            msg = json.loads(raw)
            if msg.get("type") == "browser_visual_clear_ack":
                acks.append(msg)
                if len(acks) >= 4:
                    break

    def on_browser_visual_clear(conv_id, run_id, reason):
        seen_clears.append((conv_id, run_id, reason))
        cid = run_id.removeprefix("run-")
        outcome = outcomes[cid]
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    server = serve(handler, "127.0.0.1", 0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.socket.getsockname()[1]}"
    executor = remote.ExecutorRemote()
    try:
        with patch.object(remote, "get_outbox", return_value=ob):
            t = threading.Thread(
                target=lambda: executor.run_ws_loop(
                    base_url=base,
                    access_token="tok",
                    user_id="u1",
                    device_id="dev_clear_ack",
                    device_name="ClearAck",
                    workspace_root=str(tmp_path),
                    capabilities=[],
                    on_run_tool=lambda *a, **kw: {"ok": True},
                    on_browser_visual_clear=on_browser_visual_clear,
                    stop_event=stop,
                ),
                daemon=True,
            )
            t.start()
            _wait_for(lambda: len(acks) == 4, timeout=10.0)
            by_id = {item["clear_id"]: item["ok"] for item in acks}
            assert by_id == {
                "c-fail-dict": False,
                "c-truthy-nonbool": False,
                "c-raise": False,
                "c-ok": True,
            }
            assert len(seen_clears) == 4
    finally:
        stop.set()
        server.shutdown()
        ob.close()
