"""Real executor WS -> real task handler -> HTTP and child-process origin isolation."""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from unittest.mock import Mock

from websockets.sync.server import serve

from python_core.client.remote import ClientRemote
from python_core.executor import remote
from python_core.shared.device_attribution import (
    bind_origin_device_id, current_origin_device_id, origin_environment, origin_headers,
)
from python_core.shared.service.runtime_service import RuntimeService


def test_real_executor_handler_concurrent_sources_and_unknown(monkeypatch):
    monkeypatch.delenv('FLOPS_ORIGIN_DEVICE_ID', raising=False)
    monkeypatch.setenv('NO_PROXY', '127.0.0.1,localhost')
    requests, tasks, results = [], [], []
    barrier = threading.Barrier(3)
    stop, completed = threading.Event(), threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers.get('Content-Length', '0')))
            requests.append((self.path, self.headers.get('X-Flops-Device-Id')))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"snapshot_id":"isolated-test"}')
        def log_message(self, *_): pass

    http = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    threading.Thread(target=http.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{http.server_port}'
    session = SimpleNamespace(user_id='test-user', access_token='test-only', server_base_url=base, device_id='executor-B')
    service = RuntimeService.__new__(RuntimeService)
    service.store = SimpleNamespace(load=lambda: session)
    service._device_info = lambda: {'device_id': 'executor-B'}
    service._load_session_or_raise = lambda: session
    service._active_process_lock = threading.Lock()
    service._cancelled_tool_task_ids = set()
    service.client_remote = ClientRemote()

    # External agent CLI is the only substituted tool boundary. WS envelope, dispatch,
    # context binding, snapshot client, child process and network are real.
    def nested_agent(arguments, task_context, **_):
        tasks.append(dict(task_context))
        assert arguments['device_id'] == 'executor-B'
        barrier.wait(timeout=8)
        tid = task_context['task_id']
        service.upload_flowdoc_snapshot(tid, b'isolated-snapshot')
        code = ('from python_core.client.remote import ClientRemote; '
                'ClientRemote().upload_flowdoc_snapshot(base_url=%r, access_token="test-only", '
                'device_id="executor-B", doc_id=%r, snapshot_bytes=b"child")') % (base, tid + '-child')
        subprocess.run([sys.executable, '-c', code], env=origin_environment(dict(os.environ)), check=True, timeout=10)
        return {'ok': True}
    service.run_codex_agent = nested_agent

    def ws_handler(ws):
        auth = json.loads(ws.recv())
        assert auth['device_id'] == 'executor-B'
        ws.send(json.dumps({'type': 'auth_ok'}))
        for tid, source in [('A', 'source-A'), ('C', 'source-C'), ('unknown', None)]:
            envelope = {'type': 'run_tool', 'task_id': tid, 'tool_name': 'local_codex_agent',
                        'arguments': {'device_id': 'executor-B', 'origin_device_id': 'argument-must-not-win'},
                        'conversation_id': 'test-conversation'}
            if source is not None: envelope['origin_device_id'] = source
            ws.send(json.dumps(envelope))
        for raw in ws:
            result = json.loads(raw)
            if result.get('type') in ('result', 'failed'):
                results.append(result)
                if len(results) == 3:
                    stop.set(); completed.set(); ws.close(); return

    ws_server = serve(ws_handler, '127.0.0.1', 0)
    threading.Thread(target=ws_server.serve_forever, daemon=True).start()
    outbox = Mock()
    outbox.iter_pending.return_value = []
    monkeypatch.setattr(remote, 'get_outbox', lambda: outbox)
    executor = remote.ExecutorRemote()
    worker = threading.Thread(target=lambda: executor.run_ws_loop(
        base_url=f'http://127.0.0.1:{ws_server.socket.getsockname()[1]}', access_token='test-only',
        user_id='test-user', device_id='executor-B', device_name='isolated', workspace_root='/tmp',
        capabilities=[], on_run_tool=service._handle_ws_run_tool, stop_event=stop), daemon=True)
    worker.start()
    try:
        assert completed.wait(20), results
        assert all(r['type'] == 'result' for r in results), results
        for tid, source in [('A', 'source-A'), ('C', 'source-C'), ('unknown', None)]:
            for suffix in ('', '-child'):
                assert (f'/api/flowdoc/doc/{tid}{suffix}/snapshot', source) in requests
            task = next(t for t in tasks if t['task_id'] == tid)
            assert task['device_id'] == 'executor-B'
            assert task['origin_device_id'] == (source or '')
        assert current_origin_device_id() is None
        # Subsequent local human request still uses canonical local identity B.
        service.upload_flowdoc_snapshot('local-human', b'local')
        assert requests[-1] == ('/api/flowdoc/doc/local-human/snapshot', 'executor-B')
    finally:
        stop.set(); worker.join(3); ws_server.shutdown(); http.shutdown()


def test_exception_restores_context_and_explicit_unknown_blocks_inherited_source(monkeypatch):
    monkeypatch.setenv('FLOPS_ORIGIN_DEVICE_ID', 'parent-A')
    try:
        with bind_origin_device_id(''):
            assert origin_headers({'X-Flops-Device-Id': 'executor-B'}) == {}
            assert origin_environment({})['FLOPS_ORIGIN_DEVICE_ID'] == ''
            raise ValueError('isolated failure')
    except ValueError:
        pass
    assert current_origin_device_id() == 'parent-A'


def test_background_origin_survives_watcher_thread_and_task_context_exit(tmp_path, monkeypatch):
    from python_core.executor.bg_task_registry import BgTaskRegistry
    monkeypatch.delenv('FLOPS_ORIGIN_DEVICE_ID', raising=False)
    registry = BgTaskRegistry(gc_interval_seconds=3600)
    events = []
    done = threading.Event()
    def emit(event):
        events.append(event)
        if event.get('type') == 'task_finished': done.set()
    registry.set_async_event_sender(emit)
    proc = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(.15)'], start_new_session=True)
    try:
        with bind_origin_device_id('source-A'):
            registry.register(task_id='isolated-bg', proc=proc, log_path=tmp_path/'empty.log',
                              device_id='executor-B', kind='subagent')
        assert current_origin_device_id() is None
        assert done.wait(5)
        for kind in ('task_started', 'task_finished'):
            event = next(e for e in events if e.get('type') == kind)
            assert event['device_id'] == 'executor-B'
            assert event['origin_device_id'] == 'source-A'
    finally:
        proc.wait(timeout=5)
        registry.shutdown()


def test_real_nested_agent_handler_passes_source_to_spawn_environment(tmp_path, monkeypatch):
    from python_core.shared.service import runtime_service as module
    service = RuntimeService.__new__(RuntimeService)
    monkeypatch.setattr(service, "_coding_launch", lambda _agent, _cwd, **_kw: None)
    service.store = SimpleNamespace(load=lambda: SimpleNamespace(user_id='test-user'))
    service._device_info = lambda: {'device_id': 'executor-B'}
    service._resolve_subagent_cwd = lambda _: tmp_path
    service._active_process_lock = threading.Lock()
    service._active_processes = {}
    service._cancelled_tool_task_ids = set()
    service._unmark_agent_session_running = lambda *_: None
    service._codex_sessions = None
    service._codex_sessions_lock = threading.Lock()
    monkeypatch.setattr(module.codex_cli, 'resolve_codex_cli', lambda: ('isolated-cli', []))
    spawned = []
    def launch(_command, _cwd, *, env, **_):
        # Substitute only the external CLI executable, retaining the real agent
        # handler's environment construction and subprocess boundary.
        child = subprocess.run([sys.executable, '-c',
            'from python_core.shared.device_attribution import origin_headers; '
            'import json; print(json.dumps(origin_headers({"X-Flops-Device-Id":"executor-B"})))'],
            env=env, capture_output=True, text=True, check=True, timeout=5)
        spawned.append(json.loads(child.stdout))
        return SimpleNamespace(poll=lambda: 0, returncode=0), threading.Thread(target=lambda: None), {'stdout': ''}
    monkeypatch.setattr(module, 'run_via_user_shell', launch)
    for source in ('source-A', ''):
        result = service._handle_ws_run_tool(None, 'nested-test', 'local_codex_agent',
            {'prompt': 'isolated test', 'device_id': 'executor-B'}, origin_device_id=source)
        assert result['ok']
    assert spawned == [{'X-Flops-Device-Id': 'source-A'}, {}]
