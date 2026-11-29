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


@pytest.fixture
def agy_cli(tmp_path):
    script = tmp_path / "agy.py"
    if os.name == "nt":
        wrapper = tmp_path / "agy.cmd"
        wrapper.write_text(f'@echo off\r\n"{sys.executable}" "{script}" %*\r\n', encoding="utf-8")
    else:
        import shlex

        wrapper = tmp_path / "agy"
        wrapper.write_text(f'#!/bin/sh\nexec {shlex.quote(sys.executable)} {shlex.quote(str(script))} "$@"\n')
        wrapper.chmod(0o755)

    def prepare(body):
        script.write_text("import sys\nassert sys.argv[1:] == ['models']\n"
                          "assert sys.stdin.read() == ''\n" + body, encoding="utf-8")
        return str(wrapper)

    return prepare


def test_agy_helper_lists_official_tab_separated_rows(tmp_path, agy_cli):
    executable = agy_cli("print('gemini-3.8-flash-high\\tGemini 3.8 Flash (High)')\n"
                         "print('gpt-oss-120b-medium\\tGPT-OSS 120B (Medium)')\n"
                         "print('private-stderr-marker', file=sys.stderr)\n")
    result = subprocess.run([sys.executable, str(DESKTOP / "python_core/runtime.py"),
        "--subagent-model-catalog", "--agent-type", "agy", "--cwd", str(tmp_path),
        "--executable", executable], capture_output=True, text=True, timeout=10)
    assert result.returncode == 0
    assert result.stderr == ""
    payload = json.loads(result.stdout.split(cli_models.SENTINEL, 1)[1])
    assert payload["status"] == "ok"
    assert payload["source"]["kind"] == "agy models"
    assert payload["source"]["entitlement_verified"] is False
    assert payload["models"] == [
        {"id": "gemini-3.8-flash-high", "display_name": "Gemini 3.8 Flash (High)"},
        {"id": "gpt-oss-120b-medium", "display_name": "GPT-OSS 120B (Medium)"},
    ]


def test_agy_catalog_truncates_and_preserves_ids():
    text = "\r\n".join(f"Test.Model-{i}\tExample Model ({i})" for i in range(cli_models.MAX_MODELS + 1))
    models, truncated = cli_models.parse_agy_models(text)
    assert truncated and len(models) == cli_models.MAX_MODELS
    assert models[-1]["id"] == f"Test.Model-{cli_models.MAX_MODELS - 1}"


@pytest.mark.parametrize(("body", "error"), [
    ("print('private-stdout-marker\\tModel')\nprint('private-stderr-marker', file=sys.stderr)\n"
     "sys.exit(1)\n", "agy_models_failed"),
    ("print('valid-id\\tModel')\nprint('Please sign in: private-stdout-marker')\n",
     "agy_catalog_format_unsupported"),
    ("print('valid-id\\t')\n", "agy_catalog_format_unsupported"),
    ("pass\n", "agy_catalog_format_unsupported"),
    ("import time\ntime.sleep(5)\n", "timeout"),
])
def test_agy_catalog_errors_are_bounded_and_sanitized(tmp_path, agy_cli, body, error):
    result = cli_models.discover_cli_models("agy", str(tmp_path), executable=agy_cli(body),
                                           timeout=0.5 if error == "timeout" else cli_models.TIMEOUT)
    assert result["status"] == "error"
    assert result["discovery_error"] == error
    assert result["models"] == []
    assert "private-" not in json.dumps(result)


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


@pytest.mark.parametrize(("body", "expected"), [
    ("print('test-model\\tExample Model')\nprint('Fetching available models...', file=sys.stderr)\n", "unknown"),
    ("print('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.',"
     " file=sys.stderr)\nsys.exit(1)\n", "logged_out"),
    ("print('Please sign in to view available models')\nsys.exit(1)\n", "logged_out"),
    ("print('proxy timeout: private-marker', file=sys.stderr)\n"
     "print('Please sign in to view available models', file=sys.stderr)\nsys.exit(1)\n", "unknown"),
    ("print('test-model\\tExample Model')\nprint('network error', file=sys.stderr)\n", "unknown"),
    ("print('Please sign in to view available models', file=sys.stderr)\nsys.exit(2)\n", "unknown"),
])
def test_agy_catalog_login_evidence_requires_unambiguous_cli_result(tmp_path, agy_cli, body, expected):
    result = cli_models.discover_cli_models("agy", str(tmp_path), executable=agy_cli(body))
    assert result["login_evidence"] == expected
    assert "private-marker" not in json.dumps(result)
