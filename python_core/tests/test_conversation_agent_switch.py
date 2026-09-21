"""绑定切换必须先落库，再刷新 Core 的对话加密缓存。"""
import ast
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Dict
from unittest.mock import Mock


def test_switch_primes_crypto_cache_with_new_agent():
    source = Path(__file__).resolve().parents[1] / "shared/service/runtime_service.py"
    tree = ast.parse(source.read_text())
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "RuntimeService")
    fn = next(node for node in cls.body if isinstance(node, ast.FunctionDef) and node.name == "set_conversation_agent")
    scope = {"Dict": Dict, "Any": Any, "RuntimeErrorResponse": RuntimeError}
    exec(compile(ast.Module(body=[fn], type_ignores=[]), str(source), "exec"), scope)
    session = SimpleNamespace(server_base_url="https://example.test/", access_token="test", device_id="device")
    conv = {"bound_agent_id": "new", "encrypted": True, "agent_profile": {"agent_id": "new", "encrypted": True}}
    obj = SimpleNamespace(
        _load_session_or_raise=Mock(return_value=session),
        client_remote=SimpleNamespace(set_conversation_agent=Mock(return_value={"ok": True, "conversation": conv})),
        _prime_conv_crypto_caches=Mock(),
    )
    result = scope["set_conversation_agent"](obj, {"conversation_id": "cid", "bound_agent_id": "new"})
    assert result["conversation"] == conv
    obj._prime_conv_crypto_caches.assert_called_once_with(session, "cid", conv)
    assert obj.client_remote.set_conversation_agent.call_args.kwargs["bound_agent_id"] == "new"
