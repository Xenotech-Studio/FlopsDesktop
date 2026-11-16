"""Real loopback transport with isolated OAuth server; never uses a real account."""
import copy
import http.client
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import urlencode, urlsplit

import pytest
from python_core.client.remote import ClientRemote
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.service.oauth_loopback import OAuthLoopback, PROVIDERS


def free_port():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        return sock.getsockname()[1]


def wait_for(fn):
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        if fn():
            return
        time.sleep(.01)
    assert fn()


@pytest.fixture
def flow():
    calls, opens, records = [], [], {}
    config = copy.deepcopy(PROVIDERS)
    port = free_port()
    for provider in config:
        host = 'localhost' if provider == 'codex' else '127.0.0.1'
        config[provider]['redirect'] = f'http://{host}:{port}/auth/callback'
    faults = {'complete': False, 'catalog': False}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args): pass
        def do_GET(self): self.handle_request()
        def do_POST(self): self.handle_request()
        def handle_request(self):
            body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))) or '{}')
            _, _, _, provider, *action_parts = self.path.split('/')
            action = '/'.join(action_parts)
            calls.append((provider, action, dict(self.headers), body))
            row = records.setdefault(provider, {'state': 'test-state-' + provider, 'id': 'test-remote-' + provider})
            result = {}
            if action == config[provider]['start']:
                url = 'https://auth.openai.com' + config[provider]['authorize'] + '?' + urlencode({'redirect_uri': config[provider]['redirect'], 'state': row['state'], 'code_challenge': 'test-pkce'})
                result = {'url': url, 'state': row['state'], 'redirect_uri': config[provider]['redirect']} if provider == 'siwc' else {'pending': {'session_id': row['id'], 'flow': 'browser', 'state': 'pending', 'authorization_url': url}}
            elif action == config[provider]['complete']:
                row['complete_count'] = row.get('complete_count', 0) + 1
                row['connected'] = True
                result = {'connected': True, 'models': [] if faults['catalog'] else [{'slug': 'test'}], 'model_count': 0 if faults['catalog'] else 1,
                          'pending': {'state': 'completed', 'session_id': row['id']}, 'access_token': 'NEVER-IPC'}
                if faults['complete']:
                    self.send_response(502); self.end_headers(); return
            elif action == 'status':
                result = {'connected': row.get('connected', False), 'pending': {'state': 'completed', 'session_id': row['id']}, 'access_token': 'NEVER-IPC'}
            data = json.dumps(result).encode()
            self.send_response(200); self.send_header('Content-Length', str(len(data))); self.end_headers(); self.wfile.write(data)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True); thread.start()
    session = SimpleNamespace(server_base_url=f'http://127.0.0.1:{server.server_port}', user_id='test-oauth-user', device_id='test-device', access_token='test-auth')
    manager = OAuthLoopback(lambda: session, ClientRemote().oauth_request, providers=config, ttl=2,
                            opener=lambda url: opens.append(url) or True)
    def callback(provider, query=None, host=None, path='/auth/callback'):
        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=2)
        q = query or {'code': 'test-code', 'state': records[provider]['state']}
        expected = urlsplit(config[provider]['redirect']).netloc
        conn.request('GET', path + '?' + urlencode(q), headers={'Host': host or expected})
        response = conn.getresponse(); result = response.status, response.read().decode(); conn.close(); return result
    yield manager, session, calls, opens, records, config, callback, faults, port
    if manager._attempt:
        manager._close(manager._attempt)
    server.shutdown(); server.server_close(); thread.join(timeout=1)


@pytest.mark.parametrize('provider', ['siwc', 'codex'])
def test_callback_success_and_one_time_transport(flow, provider):
    manager, session, calls, opens, records, config, callback, _, _ = flow
    result = manager.start(provider, open_browser=True)
    assert result['state'] == 'waiting' and len(opens) == 1
    with pytest.raises(RuntimeErrorResponse): manager.start(provider, open_browser=True)
    assert len(opens) == 1
    for host, path, query in [('evil.invalid', '/auth/callback', None), (None, '/wrong', None), (None, '/auth/callback', {'state': 'wrong', 'code': 'test-code'})]:
        assert callback(provider, query, host, path)[0] == 400
    assert not records[provider].get('connected')
    status, text = callback(provider)
    assert status == 200 and '授权已接收' in text and '连接成功' not in text
    wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'ready')
    wait_for(lambda: manager._attempt['server'] is None)
    assert records[provider]['complete_count'] == 1
    with pytest.raises(RuntimeErrorResponse): manager.complete(result['attempt_id'], config[provider]['redirect'] + '?' + urlencode({'code': 'test-code', 'state': records[provider]['state']}))
    assert 'NEVER-IPC' not in json.dumps(manager.status(result['attempt_id']))
    assert 'NEVER-IPC' not in json.dumps(manager.manage(provider, 'status'))
    for _, _, headers, _ in calls:
        assert headers['Authorization'] == 'Bearer test-auth'
        assert headers['X-Flops-Device-Id'] == 'test-device'
        if provider == 'codex': assert headers['X-Flops-Codex-Action'] == '1'


def test_port_conflict_manual_fallback_and_open_failure(flow):
    manager, _, calls, _, _, _, _, _, port = flow
    with socket.socket() as occupied:
        occupied.bind(('127.0.0.1', port)); occupied.listen()
        result = manager.start('codex', open_browser=True)
        assert result['error'] == 'oauth_callback_port_in_use' and not calls
        manager._opener = lambda _: False
        result = manager.start('codex', open_browser=True, manual=True)
        assert result['manual_available'] and not result['browser_opened']
        assert manager._attempt['server'] is None
        manager.cancel(result['attempt_id'])
    assert not any(action == 'disconnect' for _, action, _, _ in calls)


def test_cancel_timeout_and_different_account_isolation(flow):
    manager, session, calls, _, _, _, _, _, _ = flow
    result = manager.start('siwc')
    session.user_id = 'different-test-user'
    for operation in [lambda: manager.status(result['attempt_id']), lambda: manager.cancel(result['attempt_id']), lambda: manager.start('codex')]:
        with pytest.raises(RuntimeErrorResponse): operation()
    session.user_id = 'test-oauth-user'
    old_base = session.server_base_url
    session.server_base_url = 'http://127.0.0.1:1'
    with pytest.raises(RuntimeErrorResponse): manager.status(result['attempt_id'])
    session.server_base_url = old_base
    manager.cancel(result['attempt_id'])
    assert manager.status(result['attempt_id'])['state'] == 'cancelled'
    assert manager._attempt['server'] is None
    manager._ttl = .05
    result = manager.start('codex')
    wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'expired')
    wait_for(lambda: manager._attempt['server'] is None)
    assert not any(action == 'disconnect' for _, action, _, _ in calls)


def test_failed_exchange_not_replayed_and_codex_receipt_reconciles(flow):
    manager, _, _, _, records, _, callback, faults, _ = flow
    faults['complete'] = True
    result = manager.start('siwc'); callback('siwc')
    wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'error')
    wait_for(lambda: manager._attempt['server'] is None)
    assert records['siwc']['complete_count'] == 1
    result = manager.start('codex'); callback('codex')
    wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'ready')
    assert records['codex']['complete_count'] == 1


def test_catalog_failure_still_connected_and_cli_uses_same_capability(flow, capsys):
    from python_cli.oauth import main
    manager, _, _, _, _, _, callback, faults, _ = flow
    faults['catalog'] = True
    def request(path, method, payload, timeout):
        assert path == '/core/oauth/start' and method == 'POST'
        return manager.start(payload['provider'], open_browser=payload['open_browser'])
    result = main(['start', '--provider', 'siwc'], request=request)
    callback('siwc')
    wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'ready')
    assert not manager.status(result['attempt_id'])['directory_ready']
    assert 'authorization_url' in capsys.readouterr().out


def test_http_cli_calls_real_core_routes_without_electron(flow, monkeypatch, capsys):
    from python_core.shared.service.server import build_handler
    from python_core.shared.service.runtime_service import RuntimeService
    from python_cli.oauth import main
    manager, _, _, _, _, _, callback, _, _ = flow
    service = object.__new__(RuntimeService)
    service._oauth = manager
    server = ThreadingHTTPServer(('127.0.0.1', 0), build_handler(service))
    thread = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': .02}, daemon=True)
    thread.start()
    monkeypatch.setenv('FLOPS_RUNTIME_URL', f'http://127.0.0.1:{server.server_port}')
    try:
        for origin in ('https://evil.invalid', 'null'):
            conn = http.client.HTTPConnection('127.0.0.1', server.server_port)
            conn.request('POST', '/core/oauth/start', body='{"provider":"codex","open_browser":true}',
                         headers={'Origin': origin, 'Content-Type': 'application/json'})
            response = conn.getresponse(); assert response.status == 403; response.read(); conn.close()
        result = main(['start', '--provider', 'codex'])
        callback('codex')
        wait_for(lambda: manager.status(result['attempt_id'])['state'] == 'ready')
        status = main(['status', '--attempt-id', result['attempt_id']])
        assert status['state'] == 'ready'
        output = capsys.readouterr()
        assert 'test-code' not in output.out + output.err
        assert 'NEVER-IPC' not in output.out + output.err
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=1)


def test_cancel_during_start_cleans_late_server_pending_and_never_opens_browser(flow):
    manager, _, calls, opens, _, _, _, _, _ = flow
    entered, release = threading.Event(), threading.Event()
    original = manager._request
    def delayed(**kwargs):
        result = original(**kwargs)
        if kwargs['action'] == 'browser/start':
            entered.set(); assert release.wait(2)
        return result
    manager._request = delayed
    worker = threading.Thread(target=lambda: manager.start('codex', open_browser=True))
    worker.start(); assert entered.wait(2)
    manager.cancel_active()
    release.set(); worker.join(timeout=2)
    assert not worker.is_alive() and not opens
    assert manager._attempt['server'] is None
    assert manager._attempt['phase'] == 'cancelled'
    assert any(action == 'browser/cancel' for _, action, _, _ in calls)


def test_wrong_redirect_authorization_origin_and_callback_urls_are_fail_closed(flow):
    manager, _, calls, opens, records, config, _, _, _ = flow
    original = manager._request
    def altered(**kwargs):
        result = original(**kwargs)
        if kwargs['action'] == 'authorize-url':
            result['url'] = result['url'].replace('https://auth.openai.com', 'https://evil.invalid')
        return result
    manager._request = altered
    result = manager.start('siwc', open_browser=True)
    assert result['state'] == 'error' and not opens
    assert manager._attempt['server'] is None
    assert any(action == 'cancel' for _, action, _, _ in calls)
    manager._request = original
    result = manager.start('siwc')
    prefix = config['siwc']['redirect']
    for url in ['http://[invalid', prefix + '?state=其他&code=test', prefix + '?state=test-state-siwc&state=test-state-siwc&code=test',
                prefix + '?state=test-state-siwc&code=test#fragment', 'https://evil.invalid/?state=test-state-siwc&code=test']:
        with pytest.raises(RuntimeErrorResponse): manager.complete(result['attempt_id'], url)
    assert not records['siwc'].get('complete_count')
