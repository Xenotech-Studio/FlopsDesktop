"""Catalog helper launch and terminal event contracts; never calls a provider."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

DESKTOP = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(DESKTOP))
from python_core.executor import cli_models, agent_errors


def test_source_helper_entry_never_starts_runtime(tmp_path):
    result = subprocess.run([sys.executable, str(DESKTOP / "python_core/runtime.py"),
        "--subagent-model-catalog", "--agent-type", "codex", "--cwd", str(tmp_path),
        "--executable", str(tmp_path / "missing-cli")], capture_output=True, text=True, timeout=5)
    assert result.returncode == 0
    assert "CORE_RUNTIME_ENTRY" not in result.stderr
    payload = json.loads(result.stdout.split(cli_models.SENTINEL, 1)[1])
    assert payload["status"] == "error" and payload["models"] == []


def test_frozen_helper_reenters_same_binary_without_python(monkeypatch):
    monkeypatch.setattr(cli_models, "sys", SimpleNamespace(frozen=True, executable="C:/App/flops-core.exe"))
    argv = cli_models.helper_argv("codex", "C:/Project", "C:/bin/codex.cmd")
    assert argv[:2] == ["C:/App/flops-core.exe", "--subagent-model-catalog"]
    assert all(not x.endswith(".py") for x in argv)


def test_error_envelope_keeps_top_level_code_and_ignores_reasoning():
    error = {"type": "error", "code": "model_not_found", "message": "Rejected"}
    assert agent_errors.terminal_error(json.dumps(error), "", 1)["code"] == "model_not_found"
    reasoning = json.dumps({"type": "item.completed", "item": {
        "type": "reasoning", "text": "quoted Error: invalid model"}})
    assert agent_errors.terminal_error(reasoning, reasoning, 1) is None


@pytest.mark.parametrize("event", [
    {"type": "turn.failed", "error": {"code": "model_not_found", "message": "Rejected"}},
    {"type": "result", "is_error": True, "result": "invalid model"},
])
def test_explicit_failure_survives_zero_exit_but_recovery_does_not(event):
    raw = json.dumps(event)
    assert agent_errors.terminal_error(raw, "", 0)
    raw += '\n' + json.dumps({"type": "result", "is_error": False})
    assert agent_errors.terminal_error(raw, "", 0) is None


@pytest.mark.skipif(os.name != "nt", reason="native Windows pipe/PowerShell contract")
@pytest.mark.parametrize("extension", [".cmd", ".bat"])
def test_windows_batch_duplex_protocol(tmp_path, extension):
    script = tmp_path / "fake_cli.py"
    script.write_text('''import json,sys
for line in sys.stdin:
    req=json.loads(line)
    if req.get('method')=='initialize':
        print(json.dumps({'id':req['id'],'result':{}}),flush=True)
    elif req.get('method')=='model/list':
        print(json.dumps({'id':req['id'],'result':{'data':[{'id':'display-row','model':'literal-id'}]}}),flush=True)
''', encoding="utf-8")
    wrapper = tmp_path / ("catalog & wrapper's" + extension)
    wrapper.write_text(f'@echo off\n"{sys.executable}" "{script}" %*\n', encoding="utf-8")
    result = cli_models.discover_cli_models("codex", str(tmp_path), executable=str(wrapper))
    assert result["status"] == "ok"
    assert result["models"] == [{"id": "literal-id"}]
