"""Isolated real-socket regression; no user profile, credentials or processes."""
import http.client
import json
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from websockets.sync.server import serve
from python_core.executor import remote
from python_core.shared.service.runtime_service import RuntimeService
from python_core.shared.service.server import build_handler
from python_core.shared.storage.storage import Session, SessionStore, AppConfigStore


class Outbox:
    def __init__(self, pending=False): self.pending = pending
    def iter_pending(self): return [('probe-task', {'type': 'result', 'task_id': 'probe-task', 'result': {}})] if self.pending else []
    def prune_old(self): return 0
    def mark_sent(self, task_id): pass
    def ack(self, task_id): self.pending = False


def wait_for(predicate, seconds=20):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if predicate(): return
        time.sleep(.02)
    raise AssertionError('timed out waiting for probe state')


class ReconnectTest(unittest.TestCase):
    def setUp(self):
        proxy = patch.dict(os.environ, {'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost'})
        proxy.start()
        self.addCleanup(proxy.stop)

    def test_real_socket_reconnect_and_local_clients(self):
        with tempfile.TemporaryDirectory(prefix='flops-ws-probe-') as directory:
            root = Path(directory)
            service = RuntimeService(SessionStore(root/'session.json'), AppConfigStore(root/'config.json'))
            service._device_info = lambda: dict(device_id='probe-only', device_name='Probe', workspace_root=directory)
            stop = threading.Event()
            drop = threading.Event()
            registrations, tokens, transitions = [], [], []
            online = set()
            replayed = []
            def handler(ws):
                auth = json.loads(ws.recv())
                tokens.append(auth['access_token'])
                number = len(tokens)
                if number in (2, 3):
                    ws.send(json.dumps(dict(type='auth_fail', error='Invalid token (probe)')))
                    return
                self.assertEqual(auth['device_id'], 'probe-only')
                online.add('probe-only')
                registrations.append(number)
                ws.send(json.dumps(dict(type='auth_ok', device_id='probe-only')))
                if number == 1:
                    drop.wait(10)
                    online.discard('probe-only')
                    ws.close()
                else:
                    try:
                        for raw in ws:
                            message = json.loads(raw)
                            if message.get('type') == 'result':
                                replayed.append(message['task_id'])
                                ws.send(json.dumps({'type': 'tool_result_ack', 'task_id': message['task_id']}))
                    finally:
                        online.discard('probe-only')
            server = serve(handler, '127.0.0.1', 0)
            server_thread = threading.Thread(target=server.serve_forever, daemon=True)
            server_thread.start()
            base = f'http://127.0.0.1:{server.socket.getsockname()[1]}'
            def session(token): return Session('probe-user', token, base, 'probe-only')
            service.store.save(session('old-probe-token'))
            local = ThreadingHTTPServer(('127.0.0.1', 0), build_handler(types.SimpleNamespace(runtime_info=lambda: {'ok': True, 'executor': dict(service._executor_state)})))
            threading.Thread(target=local.serve_forever, daemon=True).start()
            def local_client():
                connection = http.client.HTTPConnection(*local.server_address)
                connection.request('GET', '/core/runtime/info')
                result = json.loads(connection.getresponse().read())
                connection.close()
                return result
            def state(value):
                transitions.append(dict(value))
                service._update_executor_connection_state(value)
            executor = remote.ExecutorRemote()
            executor.HEARTBEAT_INTERVAL = .2
            executor.HEARTBEAT_TIMEOUT = 2
            def run():
                executor.run_ws_loop(base_url=base, access_token='old-probe-token', user_id='probe-user', device_id='probe-only', device_name='Probe', workspace_root=directory, capabilities=['probe'], on_run_tool=lambda *args: {}, stop_event=stop,
                    get_connection_config=service._executor_connection_config, on_state=state,
                    on_connected=lambda: service._set_executor_state(True, None), on_disconnected=lambda error: service._set_executor_state(False, error))
            with patch.object(remote, 'get_outbox', return_value=Outbox(pending=True)):
                worker = threading.Thread(target=run, daemon=True)
                worker.start()
                try:
                    wait_for(lambda: service._executor_state['registered'])
                    self.assertTrue(local_client()['executor']['registered'])
                    time.sleep(.1)
                    self.assertTrue(local_client()['executor']['registered'])
                    self.assertEqual(registrations, [1], 'local disconnect must not close server WS')
                    service.store.save(session('new-probe-token'))
                    drop.set()
                    wait_for(lambda: any(x['connection_state'] == 'reconnecting' for x in transitions))
                    self.assertFalse(local_client()['executor']['registered'])
                    wait_for(lambda: len(registrations) == 2 and service._executor_state['registered'])
                    self.assertIn('probe-only', online)
                    wait_for(lambda: replayed == ['probe-task'])
                    self.assertEqual(tokens, ['old-probe-token'] + ['new-probe-token'] * 3)
                    delays = [x['retry_in_seconds'] for x in transitions if x['connection_state'] == 'reconnecting']
                    self.assertEqual(delays[:3], [1, 2, 4])
                    self.assertTrue(local_client()['executor']['registered'])
                    print('PROBE_EVIDENCE', json.dumps({'retry_seconds': delays, 'server_registration_attempts': registrations, 'replayed_result': replayed, 'local_client_reconnect_kept_server_online': True, 'fresh_token_each_attempt': True, 'status': service._executor_state}))
                finally:
                    stop.set(); drop.set(); worker.join(4)
                    server.shutdown(); local.shutdown(); local.server_close()
                self.assertFalse(worker.is_alive())

    def test_closed_log_pipe_does_not_abort_retry(self):
        class ClosedPipe:
            def write(self, value): raise BrokenPipeError('probe closed launcher pipe')
            def flush(self): pass
        with patch.object(sys, 'stderr', ClosedPipe()):
            remote.print('disconnect', file=sys.stderr)

    def test_retry_is_unbounded_and_capped(self):
        stop = threading.Event()
        delays = []
        def wait(delay):
            delays.append(delay)
            if len(delays) == 8: stop.set()
        with patch.object(stop, 'wait', side_effect=wait), patch.object(remote.websocket, 'create_connection', side_effect=ConnectionRefusedError('probe refusal')):
            remote.ExecutorRemote().run_ws_loop(base_url='http://127.0.0.1:1', access_token='probe', user_id='probe', device_id='probe', device_name='probe', workspace_root='', capabilities=[], on_run_tool=lambda *args: {}, stop_event=stop)
        self.assertEqual(delays, [1, 2, 4, 8, 16, 30, 30, 30])
        print('BACKOFF_EVIDENCE', delays)

    def test_heartbeat_detects_blackhole(self):
        stop = threading.Event()
        reasons = []
        connected = []
        def handler(ws):
            ws.recv()
            # Suppress only this probe connection's Pong frames.
            send_frame = ws.protocol.send_frame
            ws.protocol.send_frame = lambda frame: None if frame.opcode == 10 else send_frame(frame)
            ws.send('{"type":"auth_ok"}')
            try:
                for _ in ws: pass
            except Exception: pass
        server = serve(handler, '127.0.0.1', 0)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        executor = remote.ExecutorRemote()
        executor.HEARTBEAT_INTERVAL = .1
        executor.HEARTBEAT_TIMEOUT = .1
        def on_connected():
            connected.append(True)
            if len(connected) == 2: stop.set()
        try:
            with patch.object(remote, 'get_outbox', return_value=Outbox()):
                executor.run_ws_loop(base_url=f'http://127.0.0.1:{server.socket.getsockname()[1]}', access_token='probe', user_id='probe', device_id='probe', device_name='probe', workspace_root='', capabilities=[], on_run_tool=lambda *args: {}, stop_event=stop, on_connected=on_connected, on_disconnected=reasons.append)
            self.assertTrue(any('pong timeout' in reason for reason in reasons))
            self.assertEqual(len(connected), 2)
            print('HEARTBEAT_EVIDENCE missing Pong causes disconnect and re-auth')
        finally:
            stop.set(); server.shutdown()

    def test_presence_supervisor_survives_session_read_error(self):
        with tempfile.TemporaryDirectory(prefix='flops-ws-supervisor-') as directory:
            root = Path(directory)
            service = RuntimeService(SessionStore(root/'session.json'), AppConfigStore(root/'config.json'))
            calls = []
            def load():
                calls.append(True)
                if len(calls) == 1: raise ValueError('probe malformed session')
                service._stop_event.set()
                return None
            with patch.object(service.store, 'load', side_effect=load), patch.object(service, '_start_wsl_keepalive'), patch.object(service._stop_event, 'wait', return_value=False):
                service.start_executor_presence_loop()
                service._executor_thread.join(3)
            self.assertEqual(len(calls), 2)
            self.assertEqual(service._executor_state['connection_state'], 'stopped')

    def test_baseline_drops_disconnect_callback(self):
        # Execute the exact pre-fix source in memory, never change the checkout.
        source = subprocess.check_output(['git', 'show', '43fd2e7:python_core/executor/remote.py'], text=True)
        module = types.ModuleType('python_core.executor.baseline')
        module.__package__ = 'python_core.executor'
        exec(compile(source, '<baseline-remote>', 'exec'), module.__dict__)
        class ClosedPipe:
            def write(self, value): raise BrokenPipeError('probe launcher closed')
            def flush(self): pass
        with patch.object(sys, 'stderr', ClosedPipe()), patch.object(module.websocket, 'create_connection', side_effect=ConnectionRefusedError('probe refusal')):
            with self.assertRaises(BrokenPipeError):
                module.ExecutorRemote().run_ws_loop(base_url='http://127.0.0.1:1', access_token='probe', user_id='probe', device_id='probe', device_name='probe', workspace_root='', capabilities=[], on_run_tool=lambda *args: {})
        print('BASELINE_EVIDENCE closed launcher stderr aborts retry loop')
        stop = threading.Event()
        calls = []
        class Socket:
            def settimeout(self, value): pass
            def send(self, value): pass
            def close(self): pass
            def recv(self):
                if not calls:
                    calls.append('auth'); return '{"type":"auth_ok"}'
                stop.set(); raise ConnectionResetError('probe reset')
        disconnected = []
        with patch.object(module.websocket, 'create_connection', return_value=Socket()), patch.object(module, 'get_outbox', return_value=Outbox()):
            module.ExecutorRemote().run_ws_loop(base_url='http://127.0.0.1:1', access_token='probe', user_id='probe', device_id='probe', device_name='probe', workspace_root='', capabilities=[], on_run_tool=lambda *args: {}, stop_event=stop, on_disconnected=disconnected.append)
        self.assertEqual(disconnected, [], 'baseline leaves registered=true after receive failure')
        print('BASELINE_EVIDENCE receive failure emits no disconnected callback')


if __name__ == '__main__': unittest.main(verbosity=2)
