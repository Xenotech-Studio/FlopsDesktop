"""Isolated validation/routing checks for coordinate wheel and drag tools."""
import ast
import math
from pathlib import Path
import typing
import unittest


ROOT = Path(__file__).resolve().parents[2]


class BrowserPointerInputTest(unittest.TestCase):
    def setUp(self):
        source = ROOT / "python_core/shared/service/runtime_service.py"
        tree = ast.parse(source.read_text(encoding="utf-8"))
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)
                      and node.name == "_run_local_browser_tool")
        self.calls = []

        def call_browser(command, args, **kwargs):
            self.calls.append((command, args, kwargs))
            return {"ok": True}

        scope = {
            "Dict": typing.Dict, "Any": typing.Any, "math": math,
            "browser_bridge_available": lambda: True, "call_browser": call_browser,
        }
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(source), "exec"), scope)
        self.run = lambda name, args: scope["_run_local_browser_tool"](
            None, name, args, conversation_id="pointer-test")

    def test_legacy_scroll_contract_is_unchanged(self):
        self.assertTrue(self.run("local_browser_scroll", {
            "direction": "up", "amount": 321, "window_id": "win-old",
        })["ok"])
        command, args, _context = self.calls[-1]
        self.assertEqual(command, "scroll")
        self.assertEqual(args, {"direction": "up", "amount": 321, "window_id": "win-old"})

    def test_coordinate_wheel_is_mutually_exclusive_and_validated(self):
        valid = {"x": 12.5, "y": 30, "delta_x": -4, "delta_y": 80,
                 "modifiers": ["Shift"], "window_id": "win-a"}
        self.assertTrue(self.run("local_browser_scroll", valid)["ok"])
        command, args, _context = self.calls[-1]
        self.assertEqual(command, "scroll")
        self.assertEqual(args["mode"], "coordinates")
        self.assertEqual(args["delta_x"], -4)
        self.assertEqual(args["modifiers"], ["Shift"])
        self.assertNotIn("duration_ms", args)
        before = len(self.calls)
        for bad in (
            {**valid, "direction": "down"},
            {**valid, "delta_x": 0, "delta_y": 0},
            {**valid, "x": -1},
            {**valid, "x": float("nan")},
            {**valid, "modifiers": ["Command"]},
        ):
            with self.subTest(bad=bad):
                self.assertFalse(self.run("local_browser_scroll", bad)["ok"])
        self.assertEqual(len(self.calls), before)
        self.assertTrue(self.run("local_browser_scroll", {**valid, "duration_ms": 1})["ok"])
        self.assertNotIn("duration_ms", self.calls[-1][1])

    def test_drag_validates_complete_path_before_dispatch(self):
        valid = {"path": [{"x": 10, "y": 20}, {"x": 30, "y": 40}],
                 "button": "left", "modifiers": ["Meta"], "window_id": "win-b"}
        self.assertTrue(self.run("local_browser_drag", valid)["ok"])
        command, args, _context = self.calls[-1]
        self.assertEqual(command, "drag")
        self.assertEqual(args["path"], valid["path"])
        self.assertEqual(args["button"], "left")
        self.assertNotIn("duration_ms", args)
        before = len(self.calls)
        for bad in (
            {"path": [{"x": 1, "y": 2}]},
            {"path": [{"x": 1, "y": 2}, {"x": -1, "y": 2}]},
            {**valid, "button": "primary"},
            {**valid, "modifiers": "Shift"},
            {**valid, "path": [{"x": 1, "y": 2}, {"x": 1, "y": 2}]},
        ):
            with self.subTest(bad=bad):
                self.assertFalse(self.run("local_browser_drag", bad)["ok"])
        self.assertEqual(len(self.calls), before)
        self.assertTrue(self.run("local_browser_drag", {**valid, "duration_ms": 5000})["ok"])
        self.assertNotIn("duration_ms", self.calls[-1][1])


if __name__ == "__main__":
    unittest.main()
