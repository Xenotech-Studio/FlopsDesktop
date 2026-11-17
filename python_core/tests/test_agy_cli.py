"""AGY adapter: argv integrity, terminal truth, and streamed session identity."""
from __future__ import annotations

import json
import shlex

import pytest

from python_core.executor import agy_cli
from python_core.shared.storage import AppConfigStore, SessionStore
from python_core.shared.service import runtime_service
from python_core.shared.service.runtime_service import RuntimeService, _build_agy_agent_argv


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
        "agy", "--output-format", "stream-json", "--model", "model-x",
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


def test_agy_env_uses_only_the_per_turn_server_value(monkeypatch):
    monkeypatch.setenv("HTTPS_PROXY", "http://executor-proxy.invalid")
    monkeypatch.setenv("NO_PROXY", "localhost")
    env = runtime_service._agy_agent_env({"_flops_agy_proxy_url": "http://server-config.invalid"})
    assert env["HTTPS_PROXY"] == "http://server-config.invalid"
    assert env["HTTP_PROXY"] == "http://server-config.invalid"
    assert "NO_PROXY" not in env and "ALL_PROXY" not in env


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
