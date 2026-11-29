"""AGY adapter: argv integrity, terminal truth, and streamed session identity."""
from __future__ import annotations

import json
import shlex

import pytest

from python_core.executor import agy_cli
from python_core.shared.storage import AppConfigStore, SessionStore
from python_core.shared.service import runtime_service
from python_core.shared.service.runtime_service import RuntimeService, _build_agy_agent_argv


@pytest.fixture(autouse=True)
def _never_write_real_agy_settings(monkeypatch, tmp_path):
    """Every CLI adapter test is fake-only; never touch the developer's AGY file."""
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))
    monkeypatch.setattr(RuntimeService, "_ensure_member_proxy", lambda _self, required=False: "")
    monkeypatch.setattr(runtime_service, "_prepare_agy_new_session_queue_setting", lambda _sid: False)


@pytest.mark.parametrize("prompt", [
    "plain text",
    "  leading and trailing  ",
    "中文\nwith spaces and 'quotes' \"double\"",
    "--starts-with-a-dash",
    "long-" * 2000,
])
def test_agy_print_prompt_is_one_attached_argv(prompt):
    argv = _build_agy_agent_argv(
        exe="agy", model="model-x", resume_session_id="conversation-x", prompt=prompt,
    )
    assert argv == [
        "agy", "--dangerously-skip-permissions", "--output-format", "stream-json", "--model", "model-x",
        "--conversation", "conversation-x", f"-p={prompt}",
    ]
    assert "-p" not in argv


def test_agy_session_id_and_terminal_status_are_result_aware():
    raw = "\n".join([
        '{"event":"init","conversation_id":" init-id ","init":{}}',
        '{"event":"result","result":{"conversation_id":"result-id","status":"SUCCESS"}}',
    ])
    assert agy_cli.extract_agy_session_id(raw) == "init-id"
    assert agy_cli.agy_result_succeeded(agy_cli.agy_result_event(raw))
    assert not agy_cli.agy_result_succeeded({"status": "PERMISSION_DENIED"})
    assert not agy_cli.agy_result_succeeded(None)


def test_agy_env_uses_only_device_local_proxy_file(monkeypatch, tmp_path):
    from python_core.executor import agy_proxy
    monkeypatch.setenv("HTTPS_PROXY", "http://executor-proxy.invalid")
    monkeypatch.setenv("NO_PROXY", "localhost")
    monkeypatch.setattr(agy_proxy, "settings_path", lambda _home=None: tmp_path / "flops-agy-use-settings.json")
    (tmp_path / "flops-agy-use-settings.json").write_text('{"proxy":"http://device-proxy.invalid:7890"}')
    env = runtime_service._agy_agent_env({"_flops_agy_proxy_url": "http://server-config.invalid"})
    assert env["HTTPS_PROXY"] == "http://device-proxy.invalid:7890"
    assert env["HTTP_PROXY"] == "http://device-proxy.invalid:7890"
    assert "NO_PROXY" not in env and "ALL_PROXY" not in env


@pytest.mark.parametrize("proxy_mode", ["legacy_local", "legacy_member", "managed", "unavailable"])
@pytest.mark.parametrize("login_evidence", ["unknown", "logged_out"])
def test_agy_catalog_uses_executor_proxy_policy(monkeypatch, tmp_path, proxy_mode, login_evidence):
    from types import SimpleNamespace

    from python_core.executor import agy_proxy, cli_models

    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "agy")
    monkeypatch.setenv("HTTPS_PROXY", "http://inherited.invalid")
    proxy_file = agy_proxy.settings_path()
    proxy_file.parent.mkdir(parents=True, exist_ok=True)
    proxy_file.write_text('{"proxy":"http://local.invalid:7890"}', encoding="utf-8")

    def member_proxy(required=False):
        if proxy_mode == "unavailable":
            raise agy_proxy.AgyProxyConfigError("private-error-marker")
        return "http://127.0.0.1:17890" if proxy_mode == "legacy_member" else ""

    monkeypatch.setattr(service, "_ensure_member_proxy", member_proxy)
    if proxy_mode == "managed":
        monkeypatch.setattr(service, "_coding_command", lambda *_: (object(), "managed command"))
        monkeypatch.setattr(runtime_service, "_agy_agent_env", lambda *_: pytest.fail("legacy policy used"))

    calls = []

    def shell(command, _cwd, **kwargs):
        calls.append((command, kwargs["env"], kwargs["log_command"]))
        response = cli_models.SENTINEL + json.dumps({
            "status": "error" if login_evidence == "logged_out" else "ok",
            "models": [] if login_evidence == "logged_out" else [{"id": "fixture-id"}],
            "login_evidence": login_evidence,
        }) + "\n"
        reader = SimpleNamespace(start=lambda: kwargs["stream_sender"](response),
                                 join=lambda **_: None, is_alive=lambda: False)
        return SimpleNamespace(poll=lambda: 0), reader, {}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell)
    result = service.list_subagent_models({"agent_type": "agy", "refresh": True})
    if proxy_mode == "unavailable":
        assert result["discovery_error"] == "agy_proxy_unavailable"
        assert result["models"] == [] and not calls
        assert "private-error-marker" not in json.dumps(result)
        return
    expected_models = [] if login_evidence == "logged_out" else [{"id": "fixture-id"}]
    assert result["models"] == expected_models
    assert "login_evidence" not in result
    assert service.coding_agents.get_config("agy")["login_status"]["state"] == login_evidence
    [(command, env, log_command)] = calls
    assert "--refresh" in log_command
    if proxy_mode == "managed":
        assert command == "managed command"
    else:
        expected = "http://127.0.0.1:17890" if proxy_mode == "legacy_member" else "http://local.invalid:7890"
        assert env["HTTPS_PROXY"] == expected
        assert expected not in command and expected not in log_command


def _run_agy_with_events(monkeypatch, tmp_path, events):
    service = RuntimeService(
        SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"),
    )
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "agy")
    raw = "\n".join(json.dumps(event) for event in events) + "\n"
    seen = {"command": "", "log_command": ""}

    class Proc:
        returncode = None

        def poll(self):
            return self.returncode

    proc = Proc()

    def shell(command, _cwd, **kwargs):
        seen["command"] = command
        seen["log_command"] = kwargs.get("log_command") or ""

        class Reader:
            def start(self):
                kwargs["stream_sender"](raw)
                proc.returncode = 0

            def is_alive(self):
                return False

            def join(self, timeout=None):
                return None

        return proc, Reader(), {"stdout": raw, "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell)
    streamed = []
    result = service.run_agy_agent(
        {"cwd": str(tmp_path), "prompt": "  中文\n--keep this exact  ", "model": "model-x"},
        stream_sender=streamed.append,
    )
    return result, streamed, seen


def test_agy_sync_streams_final_text_and_returns_result_session(monkeypatch, tmp_path):
    result, streamed, seen = _run_agy_with_events(monkeypatch, tmp_path, [
        {"event": "init", "init": {"conversation_id": "session-init"}},
        {"event": "step_update", "step_update": {"text_delta": "final text"}},
        {"event": "result", "result": {"conversation_id": "session-result", "status": "SUCCESS"}},
    ])
    assert result["ok"] is True and result["session_id"] == "session-result"
    assert result["stdout"] == "final text" and streamed == ["final text"]
    assert result["agent_permission_policy"] == "full_access"
    assert result["agent_permission_source"] == "agy.--dangerously-skip-permissions"
    assert shlex.split(seen["command"])[-1] == "-p=  中文\n--keep this exact  "
    assert "中文" not in seen["log_command"] and "[redacted]" in seen["log_command"]


def test_agy_exit_zero_permission_failure_is_not_success(monkeypatch, tmp_path):
    result, _, _ = _run_agy_with_events(monkeypatch, tmp_path, [
        {"event": "result", "result": {"conversation_id": "session", "status": "PERMISSION_DENIED", "error": "denied"}},
    ])
    assert result["ok"] is False and result["agent_ok"] is False
    assert result["error_code"] == "agy_headless_rejected"
    assert result["terminal_error"]["code"] == "permission_denied"
    assert "model" not in result


def test_agy_success_with_denied_actions_is_partial_and_uses_final_response(monkeypatch, tmp_path):
    result, _, _ = _run_agy_with_events(monkeypatch, tmp_path, [
        {"event": "init", "conversation_id": "session", "init": {}},
        {"event": "step_update", "step_update": {"text_delta": "streamed but not final"}},
        {"event": "result", "result": {
            "conversation_id": "session", "status": "SUCCESS", "response": "final answer",
            "denied_actions": [{"action": "read_file", "reason": "approval required"}],
        }},
    ])
    assert result["ok"] is False and result["agent_ok"] is False and result["partial"] is True
    assert result["result_text"] == "final answer"
    assert result["terminal_error"]["code"] == "permission_denied_partial"
    assert result["terminal_error"]["denied_actions"] == [{"action": "read_file", "reason": "approval required"}]


def test_agy_transcript_and_stream_model_extraction_never_fabricates(monkeypatch, tmp_path):
    cfg = tmp_path / "agy-cfg"
    monkeypatch.setenv("AGY_CONFIG_DIR", str(cfg))
    sid = "50faaee9-257e-4648-af42-7bb29e0f328c"
    tpath = cfg / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    tpath.parent.mkdir(parents=True)
    tpath.write_text("\n".join([
        json.dumps({"step_index": 0, "type": "USER_INPUT", "content": "SECRET_PROMPT", "model": "ignore-user-field"}),
        json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-carbon-medium", "thinking": "PRIVATE"}),
    ]) + "\n{partial", encoding="utf-8")
    assert agy_cli.agy_read_session_model(sid) == "gemini-4-carbon-medium"
    offset = agy_cli.agy_transcript_size(sid)
    assert agy_cli.agy_read_session_model(sid, min_offset=offset) is None
    with tpath.open("a", encoding="utf-8") as fp:
        fp.write("\n" + json.dumps({"step_index": 2, "type": "PLANNER_RESPONSE", "model": "claude-sonnet-5-5-max"}) + "\n")
    assert agy_cli.agy_read_session_model(sid, min_offset=offset) == "claude-sonnet-5-5-max"
    assert agy_cli.agy_read_session_model("../escape") is None
    assert agy_cli.extract_agy_stream_model({"event": "init", "init": {"model": "gemini-4-hydrogen-high"}}) == "gemini-4-hydrogen-high"
    assert agy_cli.extract_agy_stream_model({"event": "init", "init": {"model": "default"}}) is None
    assert agy_cli.extract_agy_stream_model({"event": "init", "init": {}}) is None


def test_agy_sync_streams_live_model_from_transcript_when_model_omitted(monkeypatch, tmp_path):
    cfg = tmp_path / "agy-cfg"
    monkeypatch.setenv("AGY_CONFIG_DIR", str(cfg))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / "titles"))
    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "agy")
    sid = "50faaee9-257e-4648-af42-7bb29e0f328c"
    tpath = cfg / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    tpath.parent.mkdir(parents=True)
    polls = [0]
    snapshots = []

    class Proc:
        returncode = None
        def poll(self):
            polls[0] += 1
            if polls[0] == 2:
                tpath.write_text(json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-carbon-medium"}) + "\n", encoding="utf-8")
            if polls[0] >= 5:
                self.returncode = 0
            return self.returncode

    proc = Proc()
    raw = "\n".join([
        json.dumps({"event": "init", "conversation_id": sid, "init": {"cwd": str(tmp_path)}}),
        json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "SUCCESS", "response": "ok"}}),
    ]) + "\n"

    def shell(command, _cwd, **kwargs):
        assert "--model" not in shlex.split(command)
        class Reader:
            def start(self):
                kwargs["stream_sender"](raw.splitlines(keepends=True)[0])
            def is_alive(self):
                return False
            def join(self, timeout=None):
                return None
        return proc, Reader(), {"stdout": raw, "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell)
    result = service.run_agy_agent(
        {"cwd": str(tmp_path), "prompt": "check", "title": "AGY默认模型验证"},
        stream_sender=lambda _c: None,
        meta_sender=lambda snap: snapshots.append((dict(snap), proc.returncode is None)),
    )
    assert result["ok"] is True
    assert result["model"] == "gemini-4-carbon-medium"
    assert result["actual_model"] == "gemini-4-carbon-medium"
    assert result["actual_model_source"] == "agy.transcript.PLANNER_RESPONSE.model"
    assert result["actual_model_status"] == "confirmed"
    assert any(running and snap.get("model") == "gemini-4-carbon-medium" for snap, running in snapshots)


def test_agy_background_start_and_continue_report_true_model_without_stale_leak(monkeypatch, tmp_path):
    import time
    from python_core.executor import bg_task_registry
    cfg = tmp_path / "agy-cfg"
    monkeypatch.setenv("AGY_CONFIG_DIR", str(cfg))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / "titles"))
    log_dir = tmp_path / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    reg = bg_task_registry.BgTaskRegistry()
    events = []
    reg.set_async_event_sender(events.append)
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: reg)
    monkeypatch.setattr(runtime_service, "default_task_log_dir", lambda: log_dir)
    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    settings_calls = []
    monkeypatch.setattr(runtime_service, "_prepare_agy_new_session_queue_setting", lambda value: settings_calls.append(value) or False)
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "agy")
    sid = "50faaee9-257e-4648-af42-7bb29e0f328c"
    tpath = cfg / "brain" / sid / ".system_generated" / "logs" / "transcript.jsonl"
    tpath.parent.mkdir(parents=True)

    # Turn 1: background start WITHOUT model -> launch has no fabricated model; finalize reports actual transcript model.
    def shell_turn1(_cmd, _cwd, **kwargs):
        class Proc:
            pid = 43210
            returncode = None
            def poll(self): return self.returncode
            def wait(self, timeout=None):
                self.returncode = 0
                return 0
            def terminate(self): self.returncode = -15
        proc = Proc()
        class Reader:
            def start(self):
                kwargs["stream_sender"](json.dumps({"event": "init", "conversation_id": sid, "init": {}}) + "\n")
                tpath.write_text(json.dumps({"step_index": 1, "type": "PLANNER_RESPONSE", "model": "gemini-4-carbon-medium"}) + "\n", encoding="utf-8")
                kwargs["stream_sender"](json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "SUCCESS"}}) + "\n")
                proc.returncode = 0
            def is_alive(self): return False
            def join(self, timeout=None): return None
        return proc, Reader(), {"stdout": "", "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell_turn1)
    launch = service.run_agy_agent({
        "cwd": str(tmp_path), "prompt": "bg start", "title": "后台默认模型",
        "background": True, "_subagent_track": "notify", "_conversation_id": "parent-conv",
    }, task_id="2a030e900d054674bd4dc53fc01f95ff")
    assert launch["ok"] is True and launch["background"] is True and launch["session_id"] == sid
    deadline = time.time() + 3.0
    while not any(e.get("type") == "task_finished" and e.get("task_id") == "2a030e900d054674bd4dc53fc01f95ff" for e in events) and time.time() < deadline:
        time.sleep(0.02)
    fin = next(e for e in events if e.get("type") == "task_finished" and e.get("task_id") == "2a030e900d054674bd4dc53fc01f95ff")
    assert fin["model"] == "gemini-4-carbon-medium"
    assert fin["actual_model"] == "gemini-4-carbon-medium"
    assert fin["actual_model_source"] == "agy.transcript.PLANNER_RESPONSE.model"
    assert fin["actual_model_status"] == "confirmed"
    assert fin["agent_ok"] is True

    # Turn 2: failed resume WITHOUT new PLANNER_RESPONSE must NOT leak Turn 1's model onto the failed turn.
    def shell_turn2_fail(_cmd, _cwd, **kwargs):
        class Proc:
            returncode = 0
            def poll(self): return 0
        raw = json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "PERMISSION_DENIED", "error": "denied"}}) + "\n"
        class Reader:
            def start(self): kwargs["stream_sender"](raw)
            def is_alive(self): return False
            def join(self, timeout=None): return None
        return Proc(), Reader(), {"stdout": raw, "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell_turn2_fail)
    failed_cont = service.run_agy_agent({"cwd": str(tmp_path), "prompt": "cont", "resume_session_id": sid})
    assert failed_cont["ok"] is False
    assert "model" not in failed_cont
    assert failed_cont["actual_model_status"] == "unavailable"
    assert settings_calls == [None]


def _run_bg_agy_chunks(monkeypatch, tmp_path, chunks, *, exit_code=0, task_id="bg-agy-test-task", prompt="DO_NOT_USE_PROMPT_AS_ANSWER"):
    import time
    from python_core.executor import bg_task_registry
    monkeypatch.setenv("AGY_CONFIG_DIR", str(tmp_path / "agy-cfg"))
    monkeypatch.setenv("FLOPS_SUBAGENT_TITLE_DIR", str(tmp_path / "titles"))
    log_dir = tmp_path / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    reg = bg_task_registry.BgTaskRegistry()
    events = []
    reg.set_async_event_sender(events.append)
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: reg)
    monkeypatch.setattr(runtime_service, "default_task_log_dir", lambda: log_dir)
    service = RuntimeService(SessionStore(tmp_path / "session.json"), AppConfigStore(tmp_path / "config.json"))
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(agy_cli, "resolve_agy_cli", lambda: "agy")

    def shell(_cmd, _cwd, **kwargs):
        class Proc:
            pid = 54321
            returncode = None
            def poll(self): return self.returncode
            def terminate(self): self.returncode = -15
        proc = Proc()
        class Reader:
            def start(self):
                for part in chunks:
                    kwargs["stream_sender"](part)
                proc.returncode = exit_code
            def is_alive(self): return False
            def join(self, timeout=None): return None
        return proc, Reader(), {"stdout": "", "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell)
    launch = service.run_agy_agent({
        "cwd": str(tmp_path), "prompt": prompt, "title": "AGY后台任务",
        "background": True, "_subagent_track": "notify", "_conversation_id": "parent-conv",
    }, task_id=task_id)
    assert launch["ok"] is True
    deadline = time.time() + 3.0
    while not any(e.get("type") == "task_finished" and e.get("task_id") == task_id for e in events) and time.time() < deadline:
        time.sleep(0.02)
    return next(e for e in events if e.get("type") == "task_finished" and e.get("task_id") == task_id)


def test_agy_bg_arbitrary_chunks_pty_escapes_and_unterminated_result_line(monkeypatch, tmp_path):
    sid = "86114624-945e-48aa-b23d-214e00f6cf49"
    full_stream = (
        '\x1b[?2004h{"event":"init","conversation_id":"' + sid + '","init":{"cwd":"/repo"}}\r\n'
        + json.dumps({"event": "step_update", "step_update": {"step_type": "thinking", "text_delta": "PRIVATE_REASONING"}}) + "\r\n"
        + json.dumps({"event": "step_update", "step_update": {"step_type": "tool", "tool_name": "read_file", "state": "DONE"}}) + "\r\n"
        + json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "SUCCESS", "response": "结构化最终答复内容"}})
        # Intentionally omit trailing newline on the final result line.
    )
    chunks = [full_stream[i:i + 13] for i in range(0, len(full_stream), 13)]
    fin = _run_bg_agy_chunks(monkeypatch, tmp_path, chunks, task_id="chunked-agy")
    assert fin["agent_ok"] is True
    assert fin["session_id"] == sid
    assert fin["result_text"] == "结构化最终答复内容"
    assert fin["result_state"] == "ok"
    assert fin["actual_model_status"] == "unavailable"
    assert fin["log_tail"] == "" and fin["log_tail_truncated"] is False
    assert "PRIVATE_REASONING" not in json.dumps(fin, ensure_ascii=False)
    assert "read_file" not in json.dumps(fin, ensure_ascii=False)


def test_agy_bg_long_response_has_bounded_truncation_marker(monkeypatch, tmp_path):
    sid = "86114624-945e-48aa-b23d-214e00f6cf49"
    long_answer = "HEAD_CONCLUSION:" + ("正文段落-" * 1100) + ":TAIL_VERIFICATION"
    assert len(long_answer) > 5000
    raw = (
        json.dumps({"event": "init", "conversation_id": sid, "init": {}}) + "\n"
        + json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "SUCCESS", "response": long_answer}}) + "\n"
    )
    fin = _run_bg_agy_chunks(monkeypatch, tmp_path, [raw], task_id="long-agy")
    assert fin["agent_ok"] is True
    assert len(fin["result_text"]) <= agy_cli.AGY_MAX_RESULT_TEXT_CHARS
    assert fin["result_text_truncated"] is True
    assert fin["result_text_total_chars"] == len(long_answer)
    assert fin["result_state"] == "truncated"
    assert fin["result_text"].startswith("HEAD_CONCLUSION:")
    assert fin["result_text"].endswith(":TAIL_VERIFICATION")
    assert f"原始最终答复共 {len(long_answer)} 字符" in fin["result_text"]


def test_agy_bg_empty_response_and_denied_partial_and_failed_never_leak_ndjson(monkeypatch, tmp_path):
    sid = "86114624-945e-48aa-b23d-214e00f6cf49"
    denied = [{"action": "read_file", "target": "/tmp/probe", "reason": "headless request-review rejected"}]
    # Case 1: SUCCESS + denied_actions + empty response (exact headless request-review empty SUCCESS scenario).
    partial_empty_raw = "\n".join([
        json.dumps({"event": "init", "conversation_id": sid, "init": {"prompt": "USER_SECRET_PROMPT"}}),
        json.dumps({"event": "step_update", "step_update": {"text_delta": "INTERMEDIATE_CHATTER"}}),
        json.dumps({"event": "step_update", "step_update": {"step_type": "thinking", "text_delta": "INTERNAL_THOUGHT"}}),
        json.dumps({"event": "result", "result": {"conversation_id": sid, "status": "SUCCESS", "response": "", "denied_actions": denied}}),
    ]) + "\n"
    fin_partial = _run_bg_agy_chunks(
        monkeypatch, tmp_path / "c1", [partial_empty_raw], task_id="partial-empty", prompt="USER_SECRET_PROMPT",
    )
    assert fin_partial["partial"] is True
    assert fin_partial["agent_ok"] is False
    assert fin_partial["denied_actions"] == denied
    assert fin_partial["terminal_error"]["code"] == "permission_denied_partial"
    assert fin_partial["terminal_error"]["denied_actions"] == denied
    assert fin_partial["result_state"] == "empty_response"
    assert "result_text" not in fin_partial
    assert fin_partial["log_tail"] == ""
    for forbidden in ("INTERMEDIATE_CHATTER", "INTERNAL_THOUGHT", '"event"'):
        assert forbidden not in str(fin_partial.get("result_text") or "")

    # Case 2: Failed PERMISSION_DENIED with denied_actions preserves both error and denied_actions.
    fail_raw = "\n".join([
        json.dumps({"event": "init", "conversation_id": sid, "init": {}}),
        json.dumps({"event": "result", "result": {
            "conversation_id": sid, "status": "PERMISSION_DENIED",
            "error": "sandbox blocked external path", "denied_actions": denied,
        }}),
    ]) + "\n"
    fin_fail = _run_bg_agy_chunks(monkeypatch, tmp_path / "c2", [fail_raw], task_id="failed-denied")
    assert fin_fail.get("partial") is not True
    assert fin_fail["agent_ok"] is False
    assert fin_fail["denied_actions"] == denied
    assert fin_fail["terminal_error"]["code"] == "permission_denied"
    assert fin_fail["terminal_error"]["denied_actions"] == denied
    assert "result_text" not in fin_fail and fin_fail["log_tail"] == ""


def test_claude_background_regression_preserves_stream_blocks_and_log_tail(monkeypatch, tmp_path):
    import time
    from python_core.executor import bg_task_registry, claude_cli
    log_dir = tmp_path / "claude-logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    reg = bg_task_registry.BgTaskRegistry()
    events = []
    reg.set_async_event_sender(events.append)
    monkeypatch.setattr(runtime_service, "get_bg_task_registry", lambda: reg)
    monkeypatch.setattr(runtime_service, "default_task_log_dir", lambda: log_dir)
    service = RuntimeService(SessionStore(tmp_path / "s.json"), AppConfigStore(tmp_path / "c.json"))
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _cwd: tmp_path)
    monkeypatch.setattr(claude_cli, "resolve_claude_cli", lambda: "claude")
    raw = "\n".join([
        json.dumps({"type": "system", "subtype": "init", "session_id": "claude-sid-1", "model": "claude-sonnet-4-5"}),
        json.dumps({"type": "assistant", "message": {"role": "assistant", "content": [{"type": "text", "text": "Claude 最终回复"}]}}),
        json.dumps({"type": "result", "is_error": False, "session_id": "claude-sid-1"}),
    ]) + "\n"

    def shell(_cmd, _cwd, **kwargs):
        class Proc:
            pid = 65432
            returncode = None
            def poll(self): return self.returncode
            def terminate(self): self.returncode = -15
        proc = Proc()
        class Reader:
            def start(self):
                kwargs["stream_sender"](raw)
                proc.returncode = 0
            def is_alive(self): return False
            def join(self, timeout=None): return None
        return proc, Reader(), {"stdout": "", "stderr": ""}

    monkeypatch.setattr(runtime_service, "run_via_user_shell", shell)
    service.run_claude_agent({
        "cwd": str(tmp_path), "prompt": "hi", "background": True,
        "_subagent_track": "notify", "_conversation_id": "parent-conv",
    }, task_id="claude-bg-1")
    deadline = time.time() + 3.0
    while not any(e.get("type") == "task_finished" and e.get("task_id") == "claude-bg-1" for e in events) and time.time() < deadline:
        time.sleep(0.02)
    fin = next(e for e in events if e.get("type") == "task_finished" and e.get("task_id") == "claude-bg-1")
    assert fin["agent_ok"] is True
    assert fin["result_text"] == "Claude 最终回复"
    assert fin["log_tail"] != ""
