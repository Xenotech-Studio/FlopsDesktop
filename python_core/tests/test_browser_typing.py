"""Isolated tool routing/schema checks: compile only the production method, no core startup."""
import ast
from pathlib import Path
import typing
import unittest


ROOT = Path(__file__).resolve().parents[2]


class BrowserTypingTest(unittest.TestCase):
    def setUp(self):
        source = ROOT / 'python_core/shared/service/runtime_service.py'
        tree = ast.parse(source.read_text(encoding='utf-8'))
        method = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef)
                      and n.name == '_run_local_browser_tool')
        self.calls = []

        def call_browser(command, args, **kwargs):
            self.calls.append((command, args, kwargs))
            return {'ok': True}

        scope = {'Dict': typing.Dict, 'Any': typing.Any,
                 'browser_bridge_available': lambda: True, 'call_browser': call_browser}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(source), 'exec'), scope)
        self.run_named = lambda name, args: scope['_run_local_browser_tool'](
            None, name, args, conversation_id='isolated-test')
        self.run_tool = lambda args: self.run_named('local_browser_type', args)

    def test_observational_page_tools_bind_visual_to_the_current_run(self):
        for tool, command in (
            ('local_browser_read', 'read'),
            ('local_browser_query', 'query'),
            ('local_browser_console', 'console'),
            ('local_browser_screenshot', 'screenshot'),
            ('local_browser_wait_change', 'wait.change'),
        ):
            with self.subTest(tool=tool):
                self.calls.clear()
                self.run_named(tool, {'_agent_run_id': 'run-observe', 'selector': '#target'})
                self.assertGreaterEqual(len(self.calls), 2)
                self.assertEqual(self.calls[0][0], 'agent.visual.begin')
                self.assertEqual(self.calls[0][1], {'run_id': 'run-observe'})
                self.assertEqual(self.calls[0][2]['conversation_id'], 'isolated-test')
                self.assertEqual(self.calls[1][0], command)
                self.assertEqual(self.calls[1][1].get('agent_run_id'), 'run-observe')

    def test_explicit_window_and_run_id_forwarded_to_begin_and_tool_commands(self):
        cases = (
            ('local_browser_read', {'window_id': 'win-b', '_agent_run_id': 'run-1'}, 'read', 'win-b'),
            ('local_browser_query', {'window_id': 'win-b', 'selector': '#x', '_agent_run_id': 'run-1'}, 'query', 'win-b'),
            ('local_browser_click', {'window_id': 'win-b', 'ref': 'g1:1', '_agent_run_id': 'run-1'}, 'click', 'win-b'),
            ('local_browser_hover', {'window_id': 'win-b', 'ref': 'g1:1', '_agent_run_id': 'run-1'}, 'hover', 'win-b'),
            ('local_browser_type', {'window_id': 'win-b', 'ref': 'g1:1', 'text': 'hi', '_agent_run_id': 'run-1'}, 'type', 'win-b'),
            ('local_browser_press_key', {'window_id': 'win-b', 'key': 'Enter', '_agent_run_id': 'run-1'}, 'press_key', 'win-b'),
            ('local_browser_scroll', {'window_id': 'win-b', 'direction': 'down', '_agent_run_id': 'run-1'}, 'scroll', 'win-b'),
            ('local_browser_navigate', {'window_id': 'win-b', 'url': 'https://example.com', '_agent_run_id': 'run-1'}, 'navigate', 'win-b'),
            ('local_browser_screenshot', {'tab_id': 'win-shot', '_agent_run_id': 'run-1'}, 'screenshot', 'win-shot'),
            ('local_browser_tabs', {'op': 'select', 'id': 'win-tab', '_agent_run_id': 'run-1'}, 'tab.activate', 'win-tab'),
        )
        for tool, args, expected_cmd, expected_win in cases:
            with self.subTest(tool=tool):
                self.calls.clear()
                self.run_named(tool, args)
                self.assertGreaterEqual(len(self.calls), 2)
                self.assertEqual(self.calls[0][0], 'agent.visual.begin')
                self.assertEqual(self.calls[0][1], {'run_id': 'run-1', 'window_id': expected_win})
                self.assertEqual(self.calls[1][0], expected_cmd)
                self.assertEqual(self.calls[1][1].get('agent_run_id'), 'run-1')

    def test_invalid_text_never_reaches_browser(self):
        for args in ({}, {'text': ''}, {'text': None}, {'text': 4},
                     {'text': 'x', 'clear': 'false'}, {'action': 'clear', 'submit': True},
                     {'action': 'clear', 'text': 'x'}, {'action': 'clear', 'clear': False}):
            with self.subTest(args=args):
                self.assertFalse(self.run_tool(args)['ok'])
        self.assertEqual(self.calls, [])

    def test_replacement_and_explicit_clear_forward_contract(self):
        self.assertTrue(self.run_tool({'text': 'new', 'ref': 'g1:2'})['ok'])
        command, args, context = self.calls[-1]
        self.assertEqual(command, 'type')
        self.assertEqual(args['clear'], True)
        self.assertEqual(args['action'], 'type')
        self.assertEqual(args['ref'], 'g1:2')
        self.assertEqual(context['conversation_id'], 'isolated-test')
        self.assertTrue(self.run_tool({'action': 'clear'})['ok'])
        self.assertNotIn('text', self.calls[-1][1])
        self.assertEqual(self.calls[-1][1]['action'], 'clear')
        self.assertTrue(self.run_tool({'text': 'x', 'clear': False})['ok'])
        self.assertFalse(self.calls[-1][1]['clear'])

    def test_schema_describes_explicit_clear_and_keeps_text_optional_for_it(self):
        source = ROOT.parent / 'backend/agent/tools/tool_defs.py'
        tree = ast.parse(source.read_text(encoding='utf-8'))
        tool = next(ast.literal_eval(n) for n in ast.walk(tree)
                    if isinstance(n, ast.Dict) and any(
                        isinstance(k, ast.Constant) and k.value == 'name'
                        and isinstance(v, ast.Constant) and v.value == 'local_browser_type'
                        for k, v in zip(n.keys, n.values)))
        parameters = tool['parameters']
        self.assertEqual(parameters['properties']['action']['enum'], ['type', 'clear'])
        self.assertNotIn('text', parameters['required'])


if __name__ == '__main__':
    unittest.main()
