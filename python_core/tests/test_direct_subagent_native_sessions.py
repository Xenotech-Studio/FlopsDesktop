"""Tests for native session discovery (codex, cursor, agy, claude) and direct_subagent crypto in Desktop Core."""

from __future__ import annotations

import base64
import json
import os
import sqlite3
from pathlib import Path

from python_core.client.srp_client import _aes_gcm_encrypt, decrypt_message_local
from python_core.executor import agy_cli, codex_cli, cursor_cli, session_metadata


def test_codex_native_session_list_reads_rollout_and_real_title_without_fabrication(tmp_path: Path, monkeypatch) -> None:
    codex_home = tmp_path / ".codex"
    sess_dir = codex_home / "sessions" / "2026" / "12" / "14"
    sess_dir.mkdir(parents=True)
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / ".flops"))

    sid1 = "0195f000-1111-7000-8000-000000000001"
    sid2 = "0195f000-2222-7000-8000-000000000002"
    (sess_dir / f"rollout-2026-12-14T10-00-00-{sid1}.jsonl").write_text(
        json.dumps({"type": "session_meta", "payload": {"id": sid1, "cwd": "/repo/a"}}) + "\n"
        + json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "Fix flaky codex test"}}) + "\n",
        encoding="utf-8",
    )
    (sess_dir / f"rollout-2026-12-14T10-05-00-{sid2}.jsonl").write_text(
        json.dumps({"type": "session_meta", "payload": {"id": sid2, "cwd": "/repo/b"}}) + "\n"
        + json.dumps({"type": "event_msg", "payload": {"type": "user_message", "message": "Untitled codex task"}}) + "\n",
        encoding="utf-8",
    )
    (codex_home / "session_index.jsonl").write_text(
        json.dumps({"id": sid1, "thread_name": "Codex Native Title"}) + "\n",
        encoding="utf-8",
    )

    sessions = codex_cli.codex_list_native_sessions(None, running_ids={sid2}, limit=10)
    by_id = {s["session_id"]: s for s in sessions}
    assert sid1 in by_id and sid2 in by_id
    assert by_id[sid1]["title"] == "Codex Native Title"
    assert by_id[sid1]["title_source"] == "codex.session_index.thread_name"
    assert by_id[sid1]["cwd"] == "/repo/a"
    # Untitled session MUST NOT fabricate a title from prompt_preview
    assert not by_id[sid2].get("title")
    assert by_id[sid2]["prompt_preview"] == "Untitled codex task"
    assert by_id[sid2]["running"] is True


def test_cursor_native_session_list_reads_transcripts_and_store_db_title(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / ".flops"))

    sid = "cursor-sess-abc123"
    tdir = tmp_path / ".cursor" / "projects" / "Users-dev-MyApp" / "agent-transcripts" / sid
    tdir.mkdir(parents=True)
    (tdir / f"{sid}.jsonl").write_text(
        json.dumps({
            "role": "user",
            "message": {"content": [{"type": "text", "text": "<user_query>Refactor Cursor sidebar</user_query>"}]},
        }) + "\n",
        encoding="utf-8",
    )
    chat_dir = tmp_path / ".cursor" / "chats" / "hash1" / sid
    chat_dir.mkdir(parents=True)
    with sqlite3.connect(chat_dir / "store.db") as db:
        db.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)")
        db.execute(
            "INSERT INTO meta VALUES ('0', ?)",
            (json.dumps({"agentId": sid, "name": "Cursor Store Title"}),),
        )

    sessions = cursor_cli.cursor_list_native_sessions(None, limit=10)
    assert len(sessions) == 1
    assert sessions[0]["session_id"] == sid
    assert sessions[0]["title"] == "Cursor Store Title"
    assert sessions[0]["title_source"] == "cursor.meta.name"
    assert sessions[0]["prompt_preview"] == "Refactor Cursor sidebar"
    # Lossy slug dir must NOT fabricate a guessed cwd
    assert sessions[0]["cwd"] == ""


def test_agy_native_session_list_reads_brain_transcripts_honestly(tmp_path: Path, monkeypatch) -> None:
    agy_dir = tmp_path / ".gemini" / "antigravity-cli"
    sid = "c31dcc1c-f4d7-4331-9aa3-3f05efe48788"
    log_path = agy_dir / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    log_path.parent.mkdir(parents=True)
    log_path.write_text(
        json.dumps({"type": "USER_INPUT", "content": "Analyze AGY session support"}) + "\n"
        + json.dumps({"type": "PLANNER_RESPONSE", "model": "gemini-3-pro", "content": "Sure"}) + "\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("AGY_CONFIG_DIR", str(agy_dir))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / ".flops"))

    sessions = agy_cli.agy_list_native_sessions(running_ids={sid}, limit=10)
    assert len(sessions) == 1
    assert sessions[0]["session_id"] == sid
    assert sessions[0]["prompt_preview"] == "Analyze AGY session support"
    assert sessions[0]["model"] == "gemini-3-pro"
    assert sessions[0]["running"] is True
    # AGY native transcript has no title/cwd -> must NOT fabricate!
    assert "title" not in sessions[0]
    assert sessions[0]["cwd"] == ""

    # Explicit Flops title IS surfaced when saved
    session_metadata.save_explicit_title("agy", sid, "Explicit AGY Title")
    sessions2 = agy_cli.agy_list_native_sessions(limit=10)
    assert sessions2[0]["title"] == "Explicit AGY Title"
    assert sessions2[0]["title_source"] == "flops.explicit_title"


def test_desktop_core_decrypt_message_local_handles_direct_subagent_ciphertext() -> None:
    k_conv = os.urandom(32)
    ds = {"version": 1, "command": "/codex", "agent_type": "codex", "device_id": "d1", "mode": "start", "prompt": "secret"}
    ct = base64.b64encode(_aes_gcm_encrypt(json.dumps(ds).encode("utf-8"), k_conv)).decode("ascii")
    raw = {
        "role": "user",
        "content_ciphertext": base64.b64encode(_aes_gcm_encrypt(json.dumps("hi").encode("utf-8"), k_conv)).decode("ascii"),
        "metadata": {"direct_subagent_ciphertext": ct, "direct_subagent_kind": "direct_subagent_slash"},
    }
    dec = decrypt_message_local(raw, k_conv)
    assert dec["metadata"]["direct_subagent"] == ds
    assert "direct_subagent_ciphertext" not in dec["metadata"]

    bad = decrypt_message_local(raw, os.urandom(32))
    assert "direct_subagent" not in bad["metadata"]
    assert bad["metadata"]["direct_subagent_decryption_error"] == "decrypt_failed"
    assert bad["metadata"]["direct_subagent_ciphertext"] == ct


def test_runtime_service_native_session_list_and_direct_subagent_proxy_forwarding(tmp_path: Path, monkeypatch) -> None:
    from types import SimpleNamespace
    from unittest.mock import Mock
    from python_core.shared.service.runtime_service import RuntimeService

    # 1) RuntimeService.list_agy_agent_sessions merges live/native without fabricating title/cwd
    agy_dir = tmp_path / ".gemini" / "antigravity-cli"
    sid = "11111111-2222-3333-4444-555555555555"
    log_path = agy_dir / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    log_path.parent.mkdir(parents=True)
    log_path.write_text(
        json.dumps({"type": "USER_INPUT", "content": "Inspect proxy list"}) + "\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("AGY_CONFIG_DIR", str(agy_dir))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / ".flops"))

    svc = RuntimeService.__new__(RuntimeService)
    svc._agy_sessions = SimpleNamespace(owners={})
    svc._codex_sessions = SimpleNamespace(owners={})
    svc._cursor_sessions = SimpleNamespace(owners={})
    svc._running_agent_session_ids = lambda _kind: set()
    svc._workspace_root = lambda: tmp_path
    res_agy = svc.list_agy_agent_sessions({})
    assert res_agy["ok"] is True
    assert res_agy["native_discovery"] == "native_transcript"
    assert len(res_agy["sessions"]) == 1
    assert res_agy["sessions"][0]["session_id"] == sid
    assert res_agy["sessions"][0]["prompt_preview"] == "Inspect proxy list"
    assert not res_agy["sessions"][0].get("title")

    # 2) RuntimeService.proxy_local_executor_coding_sessions & enqueue_send_queue forward direct_subagent verbatim
    remote = Mock()
    remote.local_executor_coding_sessions.return_value = {"ok": True, "sessions": [{"session_id": sid}]}
    remote.get_send_queue.return_value = {"protocol": 2, "items": []}
    remote.enqueue_send_queue.return_value = {"id": "q1", "protocol": 2, "receipt": {"client_msg_id": "cmid-1"}}
    sess = SimpleNamespace(
        user_id="u1",
        server_base_url="https://example.invalid",
        access_token="tok",
        device_id="dev-local",
    )
    proxy_svc = RuntimeService.__new__(RuntimeService)
    proxy_svc.client_remote = remote
    proxy_svc._load_session_or_raise = lambda: sess
    proxy_svc._resolve_kconv_for_conv = lambda *a, **k: None
    proxy_svc._is_conversation_encrypted = lambda *a, **k: False
    proxy_svc._load_kconv_wire_for_conv = lambda *a, **k: None
    out = proxy_svc.proxy_local_executor_coding_sessions(
        "dev-target",
        agent_type="agy",
        cwd="/repo",
        limit=15,
    )
    assert out["ok"] is True
    remote.local_executor_coding_sessions.assert_called_once_with(
        base_url="https://example.invalid",
        access_token="tok",
        device_id="dev-target",
        agent_type="agy",
        cwd="/repo",
        query="",
        limit=15,
        conversation_id="",
    )

    ds_payload = {
        "version": 1,
        "command": "/agy",
        "agent_type": "agy",
        "device_id": "dev-target",
        "mode": "start",
        "prompt": "  keep exact spacing\nline2  ",
    }
    monkeypatch.setenv("HOME", str(tmp_path))
    proxy_svc._input_storage_key = lambda _sess, _cid: os.urandom(32)
    proxy_svc._resolve_send_crypto_context = lambda *a, **k: (None, None, None, None)
    proxy_svc._build_chat_stream_k_wires = lambda *a, **k: (None, None)
    proxy_svc._prepare_k_wires = lambda *a, **k: (None, None)
    proxy_svc.enqueue_send_queue(
        {
            "conversation_id": "conv-1",
            "client_msg_id": "cmid-1",
            "message": "/agy @Mac @new\n  keep exact spacing\nline2  ",
            "direct_subagent": ds_payload,
        }
    )
    call_kwargs = remote.enqueue_send_queue.call_args.kwargs
    assert call_kwargs["direct_subagent"] == ds_payload


def test_executor_shared_symlink_escape_blocked_verbatim_prompt_and_unknown_cwd_refusal(
    tmp_path: Path, monkeypatch,
) -> None:
    """Real RuntimeService regressions for B3 (symlink escape), B4 (no .strip()), and B5 (ledger cwd & cwd_unknown)."""
    from types import SimpleNamespace
    import pytest
    from python_core.shared.config.errors import RuntimeErrorResponse
    from python_core.shared.service.runtime_service import RuntimeService

    ws = tmp_path / "workspace"
    ws.mkdir()
    outside = tmp_path / "outside_secret"
    outside.mkdir()
    escape_link = ws / "link_out"
    escape_link.symlink_to(outside)

    svc = RuntimeService.__new__(RuntimeService)
    svc._workspace_root = lambda: ws
    svc._agy_sessions = None
    svc._codex_sessions = None
    svc._claude_sessions = None
    svc._running_agent_session_ids = lambda _kind: set()
    svc._coding_command = lambda _kind, _cwd, cmd: (None, cmd)
    svc._coding_policy = lambda _kind, _cwd: None
    svc.store = SimpleNamespace(load=lambda: SimpleNamespace(user_id="u1"))
    svc._device_info = lambda: {"device_id": "dev-1"}

    # 1) B3: Shared dispatch symlink pointing outside workspace_root MUST raise 403
    with pytest.raises(RuntimeErrorResponse) as exc_info:
        svc._resolve_subagent_cwd(str(escape_link), restrict_to_workspace=True)
    assert exc_info.value.status_code == 403
    # Non-shared (owner) call remains unrestricted as designed
    assert svc._resolve_subagent_cwd(str(escape_link), restrict_to_workspace=False) == outside.resolve()

    # 2) B4: Verbatim prompt preservation (leading/trailing spaces & newlines NOT stripped!)
    exact_prompt = "  \n  def foo():\n      return 1  \n  "
    captured_cursor: list[str] = []
    monkeypatch.setattr(cursor_cli, "resolve_cursor_agent_cli", lambda: ("/bin/cursor-fake", []))
    monkeypatch.setattr(
        "python_core.shared.service.runtime_service._build_cursor_agent_shell_command",
        lambda **kw: captured_cursor.append(kw["prompt"]) or "echo ok",
    )
    svc._run_agent_background = lambda **kw: {"ok": True, "background": True, "cwd": str(kw["cwd_path"])}
    res_cur = svc.run_cursor_agent({"prompt": exact_prompt, "cwd": str(ws), "background": True})
    assert res_cur["ok"] is True
    assert captured_cursor == [exact_prompt]

    # B4 on Codex control
    captured_codex_ctrl: list[str] = []
    monkeypatch.setattr(codex_cli, "resolve_codex_cli", lambda: ("/bin/codex-fake", []))
    svc._codex_controller = lambda _exe: SimpleNamespace(
        owners={},
        run=lambda req, ctx, **kw: captured_codex_ctrl.append(req["prompt"]) or {"ok": True, "cwd": kw["cwd"]},
    )
    svc._active_process_lock = __import__("threading").RLock()
    svc._running_agent_sessions = {}
    res_codex_ctrl = svc._run_codex_control({"prompt": exact_prompt, "cwd": str(ws)})
    assert res_codex_ctrl["ok"] is True
    assert captured_codex_ctrl == [exact_prompt]

    # B4 on Codex legacy exec
    captured_codex_legacy: list[str] = []
    monkeypatch.setattr(
        "python_core.shared.service.runtime_service._build_codex_agent_shell_command",
        lambda **kw: captured_codex_legacy.append(kw["prompt"]) or "echo ok",
    )
    res_codex_leg = svc.run_codex_agent({"prompt": exact_prompt, "cwd": str(ws), "background": True})
    assert res_codex_leg["ok"] is True
    assert captured_codex_legacy == [exact_prompt]

    # B4 on non-control Claude
    captured_claude: list[str] = []
    from python_core.executor import claude_cli
    monkeypatch.setattr(claude_cli, "resolve_claude_cli", lambda: "/bin/claude-fake")
    monkeypatch.setattr(claude_cli, "supports_session_name", lambda _exe: False)
    monkeypatch.setattr(
        "python_core.shared.service.runtime_service._build_claude_agent_shell_command",
        lambda **kw: captured_claude.append(kw["prompt"]) or "echo ok",
    )
    res_claude = svc.run_claude_agent({"prompt": exact_prompt, "cwd": str(ws), "background": True})
    assert res_claude["ok"] is True
    assert captured_claude == [exact_prompt]

    # 3) B5: AGY persisted ledger cwd recovery after restart (never overwrites with workspace_root)
    real_proj = tmp_path / "other_repo"
    real_proj.mkdir()
    fake_ledger = SimpleNamespace(get=lambda k: {"cwd": str(real_proj)} if k == "session:agy-persisted-1" else {})
    captured_agy_cwds: list[str] = []
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "/bin/agy-fake")
    svc._agy_controller = lambda _exe, _payload=None, recover_only=False: SimpleNamespace(
        owners={},
        ledger=fake_ledger,
        run=lambda req, ctx, **kw: captured_agy_cwds.append(kw["cwd"]) or {"ok": True, "cwd": kw["cwd"]},
    )
    res_agy_rec = svc._run_agy_control({
        "prompt": exact_prompt,
        "resume_session_id": "agy-persisted-1",
        "cwd": "",
        "_require_known_cwd": True,
    })
    assert res_agy_rec["ok"] is True
    assert captured_agy_cwds == [str(real_proj.resolve())]

    # 4) B5: External AGY/Cursor session with truly unknown cwd + _require_known_cwd=True MUST fail explicitly!
    res_agy_unk = svc._run_agy_control({
        "prompt": "do not run in wrong repo",
        "resume_session_id": "agy-unknown-ext-999",
        "cwd": "",
        "_require_known_cwd": True,
    })
    assert res_agy_unk["ok"] is False
    assert "cwd_unknown" in json.dumps(res_agy_unk, ensure_ascii=False)

    with pytest.raises(RuntimeErrorResponse) as cur_unk_exc:
        svc.run_cursor_agent({
            "prompt": "do not run in wrong repo",
            "resume_session_id": "cursor-unknown-ext-999",
            "cwd": "",
            "_require_known_cwd": True,
            "background": True,
        })
    assert cur_unk_exc.value.status_code == 400
    assert "cwd_unknown" in str(cur_unk_exc.value)

    # 5) Claude _require_known_cwd refusal on BOTH control-mode and legacy exec (without breaking old protocol)
    monkeypatch.setattr(claude_cli, "supports_stream_steering", lambda _exe: True)
    monkeypatch.setattr(claude_cli, "claude_find_session_cwd", lambda _sid: None)
    svc._claude_controller = lambda _exe, recover_only=False: SimpleNamespace(
        owners={},
        run=lambda req, ctx, **kw: {"ok": True, "cwd": kw["cwd"]},
    )
    res_claude_ctrl_unk = svc._run_claude_control({
        "prompt": "do not run in wrong repo",
        "resume_session_id": "claude-unknown-ext-999",
        "cwd": "",
        "_require_known_cwd": True,
    })
    assert res_claude_ctrl_unk["ok"] is False
    assert "cwd_unknown" in json.dumps(res_claude_ctrl_unk, ensure_ascii=False)

    with pytest.raises(RuntimeErrorResponse) as claude_leg_unk_exc:
        svc.run_claude_agent({
            "prompt": "do not run in wrong repo",
            "resume_session_id": "claude-unknown-ext-999",
            "cwd": "",
            "_require_known_cwd": True,
            "background": True,
        })
    assert claude_leg_unk_exc.value.status_code == 400
    assert "cwd_unknown" in str(claude_leg_unk_exc.value)

    # Old protocol (without _require_known_cwd) retains legacy fallback behavior
    res_claude_legacy_compat = svc._run_claude_control({
        "prompt": "legacy caller without flag",
        "resume_session_id": "claude-unknown-ext-999",
        "cwd": "",
    })
    assert res_claude_legacy_compat["ok"] is True


def test_real_bg_task_registry_preserves_subagent_wake_on_done_and_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """R3 regression using REAL BgTaskRegistry + REAL SQLite ResultOutbox (NO mocked registry / NO hand-crafted wire dicts):
    1) _build_started_payload & _build_finished_payload & durable SQLite outbox preserve subagent_wake_on_done=False.
    2) complete_unstarted_agent preserves subagent_wake_on_done=False.
    3) AgySessions._persist_recovered_completion preserves subagent_wake_on_done=False.
    """
    from python_core.executor import result_outbox
    from python_core.executor.agy_sessions import AgySessions
    from python_core.executor.bg_task_registry import BgTaskRegistry

    outbox = result_outbox.ResultOutbox(db_path=tmp_path / "executor_outbox.db")
    monkeypatch.setattr(result_outbox, "_singleton", outbox)

    emitted: list[dict] = []
    registry = BgTaskRegistry()
    registry.set_async_event_sender(lambda payload: emitted.append(dict(payload)))
    try:
        # 1) Normal managed task lifecycle (register_managed -> complete_managed)
        tid = "task-r3-real-reg-1"
        registry.register_managed(
            task_id=tid,
            pid=12345,
            cancel=lambda: True,
            cwd=str(tmp_path),
            conversation_id="conv-r3-1",
            user_id="user-r3-1",
            device_id="dev-r3-1",
            description="codex 子 agent：quiet test",
            extra={
                "subagent_kind": "codex",
                "subagent_track": "notify",
                "subagent_wake_on_done": False,
                "codex_control": True,
                "session_id": "sess-r3-1",
                "turn_id": "turn-r3-1",
            },
        )
        started_wire = registry._build_started_payload(tid)
        assert started_wire is not None
        assert started_wire.get("subagent_wake_on_done") is False

        ok = registry.complete_managed(
            tid,
            {
                "execution_status": "completed",
                "agent_ok": True,
                "ok": True,
                "result_text": "done quietly",
                "delivery": {"status": "accepted"},
            },
            0,
        )
        assert ok is True
        finished_wire = registry._build_finished_payload(tid)
        assert finished_wire is not None
        assert finished_wire.get("subagent_wake_on_done") is False
        emitted_finished = [e for e in emitted if e.get("type") == "task_finished" and e.get("task_id") == tid]
        assert len(emitted_finished) == 1
        assert emitted_finished[0].get("subagent_wake_on_done") is False

        # Durable SQLite ResultOutbox ALSO persists subagent_wake_on_done=False for replay!
        pending_outbox = [
            payload for _k, payload in outbox.iter_pending()
            if isinstance(payload, dict) and payload.get("task_id") == tid and payload.get("type") == "task_finished"
        ]
        assert len(pending_outbox) == 1
        assert pending_outbox[0].get("subagent_wake_on_done") is False

        # list_tasks summary also retains subagent_wake_on_done=False
        listed = [t for t in registry.list_tasks() if t.get("task_id") == tid]
        assert listed and listed[0].get("subagent_wake_on_done") is False

        # 2) complete_unstarted_agent preserves subagent_wake_on_done=False
        tid_unstarted = "task-r3-unstarted-2"
        registry.complete_unstarted_agent(
            tid_unstarted,
            "agy",
            {"user_id": "user-r3-1", "device_id": "dev-r3-1", "conversation_id": "conv-r3-1"},
            {"_subagent_track": "notify", "_subagent_wake_on_done": False},
            {"ok": False, "agent_ok": False, "exit_code": 1, "execution_status": "interrupted"},
        )
        unstarted_finished = [e for e in emitted if e.get("type") == "task_finished" and e.get("task_id") == tid_unstarted]
        assert len(unstarted_finished) == 1
        assert unstarted_finished[0].get("subagent_wake_on_done") is False

        # 3) AgySessions._persist_recovered_completion preserves subagent_wake_on_done=False
        agy_mgr = AgySessions.__new__(AgySessions)
        agy_mgr.registry = registry
        tid_rec = "task-r3-agy-recovered-3"
        persisted = agy_mgr._persist_recovered_completion({
            "task_id": tid_rec,
            "session_id": "agy-sess-rec-3",
            "cwd": str(tmp_path),
            "background": True,
            "track": "notify",
            "wake_on_done": False,
            "context": {"user_id": "user-r3-1", "device_id": "dev-r3-1", "conversation_id": "conv-r3-1"},
            "completed_result": {"ok": False, "agent_ok": False, "execution_status": "unknown", "response": ""},
        })
        assert persisted is True
        rec_finished = [e for e in emitted if e.get("type") == "task_finished" and e.get("task_id") == tid_rec]
        assert len(rec_finished) == 1
        assert rec_finished[0].get("subagent_wake_on_done") is False
    finally:
        registry.shutdown()
        outbox.close()



