"""Codex 模型传参、续接换模型及弹窗当前轮元数据回归。"""
import json
import shlex
from types import SimpleNamespace

import pytest
from unittest.mock import patch

from python_core.executor import codex_cli
from python_core.shared.service.runtime_service import RuntimeService, _build_codex_agent_shell_command


def test_model_arguments():
    for resume in (None, "thread-id"):
        for model in ("gpt-5.1-codex", "", "auto", "default"):
            cmd = _build_codex_agent_shell_command(
                exe="codex", sub=["exec"], model=model,
                resume_session_id=resume, prompt="hello", cwd="/tmp/test space",
            )
            argv = shlex.split(cmd)
            assert ("-m" in argv) == (model == "gpt-5.1-codex")
            if "-m" in argv:
                assert argv[argv.index("-m") + 1] == model
            assert ("resume" in argv) == bool(resume)


def test_latest_model_survives_current_round_slice(tmp_path):
    records = [
        {"type": "turn_context", "payload": {"model": "old-model"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "first"}},
        {"type": "turn_context", "payload": {"model": "gpt-5.1-codex"}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "second"}},
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": "done"}},
    ]
    raw = "\n".join(json.dumps(r) for r in records) + '\n{partial'
    rollout = tmp_path / "rollout.jsonl"
    rollout.write_text(raw)
    with patch.object(codex_cli, "_codex_rollout_file_for_thread_id", return_value=rollout):
        assert codex_cli.codex_read_session_model("sid") == "gpt-5.1-codex"
        for mode in ("current", "all"):
            result = codex_cli.codex_read_native_session(None, "sid", mode)
            assert result["model"] == "gpt-5.1-codex"
            assert result["agent_blocks"] == [{"type": "text", "content": "done"}]
    assert codex_cli.extract_codex_rollout_model('{}\nnull\n{bad') is None


@pytest.mark.parametrize("rounds_mode", ["current", "all"])
@pytest.mark.parametrize("model", ["gpt-5.1-codex", None])
def test_get_codex_agent_session_includes_model(tmp_path, rounds_mode, model):
    rollout = tmp_path / "rollout.jsonl"
    rollout.write_text("\n".join(json.dumps(record) for record in [
        {"type": "turn_context", "payload": {"model": model}},
        {"type": "response_item", "payload": {"type": "message", "role": "user", "content": "hello"}},
        {"type": "response_item", "payload": {"type": "message", "role": "assistant", "content": "done"}},
    ]))
    service = SimpleNamespace(_running_agent_session_ids=lambda agent_type: set())
    with patch.object(codex_cli, "_codex_rollout_file_for_thread_id", return_value=rollout) as locate:
        result = RuntimeService.get_codex_agent_session(
            service, {"session_id": "sid", "rounds_mode": rounds_mode, "mode": "full"},
        )
    assert result["ok"] is True
    assert result["model"] == model
    locate.assert_called_once_with("sid")


def test_executor_subagent_view_passes_codex_model():
    expected = {"ok": True, "agent_type": "codex", "model": "gpt-5.1-codex"}
    from unittest.mock import Mock
    remote = Mock()
    remote.executor_subagent_view.return_value = expected
    service = SimpleNamespace(
        client_remote=remote,
        _load_session_or_raise=lambda: SimpleNamespace(
            server_base_url="https://example.invalid", access_token="test", device_id="device",
        ),
    )
    result = RuntimeService.get_executor_subagent_view(
        service, {"conversation_id": "cid", "session_id": "sid", "agent_type": "codex"},
    )
    assert result == expected
    assert remote.executor_subagent_view.call_args.kwargs["agent_type"] == "codex"


@pytest.mark.parametrize("resume", [None, "sid"])
def test_running_model_meta_retries_before_any_reply(tmp_path, resume):
    from python_core.shared.service import runtime_service

    service = RuntimeService(SimpleNamespace(_file=tmp_path / 'session.json'), None)
    snapshots = []
    proc = SimpleNamespace(returncode=None)
    polls = [0]

    def poll():
        polls[0] += 1
        if polls[0] >= 6:
            proc.returncode = 0
        return proc.returncode

    proc.poll = poll
    raw = json.dumps({"type": "thread.started", "thread_id": "sid"}) + "\n"

    def shell(*args, **kwargs):
        reader = SimpleNamespace(
            start=lambda: kwargs["stream_sender"](raw),
            is_alive=lambda: False,
        )
        return proc, reader, {"stdout": raw, "stderr": ""}

    reads = [0]

    def model(sid):
        assert sid == "sid"
        reads[0] += 1
        return None if reads[0] == 1 else "gpt-6-astra"

    payload = {"cwd": str(tmp_path), "prompt": "test"}
    if resume:
        payload["resume_session_id"] = resume
    with patch.object(codex_cli, "resolve_codex_cli", return_value=("codex", ["exec"])), \
         patch.object(codex_cli, "codex_read_session_model", side_effect=model), \
         patch.object(runtime_service, "run_via_user_shell", side_effect=shell):
        service.run_codex_agent(
            payload, stream_sender=lambda chunk: None,
            meta_sender=lambda value: snapshots.append((value, proc.returncode is None)),
        )
    assert snapshots[0] == ({"agent_blocks": []}, True)
    assert any(
        running and value.get("model") == "gpt-6-astra" and value["agent_blocks"] == []
        for value, running in snapshots
    )
