"""Console tool forwarding and schema compatibility without starting the core."""
import ast
from pathlib import Path
import typing
import unittest


ROOT = Path(__file__).resolve().parents[2]


class BrowserConsoleTest(unittest.TestCase):
    def setUp(self):
        source = ROOT / "python_core/shared/service/runtime_service.py"
        tree = ast.parse(source.read_text(encoding="utf-8"))
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)
                      and node.name == "_run_local_browser_tool")
        self.calls = []

        def call_browser(command, args, **kwargs):
            self.calls.append((command, args, kwargs))
            return {"ok": True}

        scope = {"Dict": typing.Dict, "Any": typing.Any,
                 "browser_bridge_available": lambda: True, "call_browser": call_browser}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(source), "exec"), scope)
        self.run_tool = lambda args: scope["_run_local_browser_tool"](
            None, "local_browser_console", args, conversation_id="console-conversation")

    def test_forwards_query_and_clear_contract_without_losing_conversation(self):
        for supplied in (
            {},
            {"document_scope": "current", "since_seq": 4},
            {"document_scope": "specified", "document_seq": 7, "levels": ["error"]},
            {"action": "clear", "window_id": "win-one"},
        ):
            with self.subTest(supplied=supplied):
                self.calls.clear()
                self.assertTrue(self.run_tool(supplied)["ok"])
                command, args, context = self.calls[-1]
                self.assertEqual(command, "console")
                self.assertEqual(context["conversation_id"], "console-conversation")
                for key, value in supplied.items():
                    self.assertEqual(args[key], value)

    def test_schema_keeps_query_as_default_and_clear_explicit(self):
        source = ROOT.parent / "backend/agent/tools/tool_defs.py"
        tree = ast.parse(source.read_text(encoding="utf-8"))
        tool = next(ast.literal_eval(node) for node in ast.walk(tree)
                    if isinstance(node, ast.Dict) and any(
                        isinstance(key, ast.Constant) and key.value == "name"
                        and isinstance(value, ast.Constant) and value.value == "local_browser_console"
                        for key, value in zip(node.keys, node.values)))
        properties = tool["parameters"]["properties"]
        self.assertEqual(properties["action"]["enum"], ["query", "clear"])
        self.assertEqual(properties["action"]["default"], "query")
        self.assertEqual(properties["document_scope"]["enum"], ["all", "current", "specified"])
        self.assertEqual(properties["document_scope"]["default"], "all")
        self.assertNotIn("action", tool["parameters"]["required"])

    def test_runtime_advertises_v2_while_retaining_v1_compatibility(self):
        source = (ROOT / "python_core/shared/service/runtime_service.py").read_text(encoding="utf-8")
        self.assertIn('caps.append("executor.browser.console.v1")', source)
        self.assertIn('caps.append("executor.browser.console.v2")', source)
        tools_source = (ROOT.parent / "backend/agent/tools/tool_defs.py").read_text(encoding="utf-8")
        self.assertIn('"local_browser_console": ["executor.browser", "executor.browser.console.v2"]', tools_source)


if __name__ == "__main__":
    unittest.main()
