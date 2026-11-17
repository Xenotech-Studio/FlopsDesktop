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
