"""Real loopback origin/proxy/Core API; no user data or external requests."""
import json
import base64
import hashlib
import select
import socket
import ssl
import subprocess
import os
import sys
import time
from pathlib import Path
import threading
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest
import websocket

from python_core.shared import network_policy as policy
from python_core.shared.service.server import build_handler
from python_core.client.remote import ClientRemote


@pytest.fixture
def network(tmp_path, monkeypatch):
    before = (policy._effective, policy._error)
    hits = []

    class Target(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(('target', self.path))
            if self.path == '/redirect':
                self.send_response(302)
                self.send_header('Location', '/done?signature=unchanged')
                self.end_headers()
                return
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{}')

        def do_POST(self):
            body = self.rfile.read(int(self.headers.get('Content-Length', 0)))
            hits.append(('post', self.path, self.headers.get('X-Flops-Device-Id'), body))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{}')

        def log_message(self, *args):
            pass

    class Proxy(Target):
        def do_GET(self):
            hits.append(('proxy', self.path))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{"proxy":true}')

    origin = ThreadingHTTPServer(('127.0.0.1', 0), Target)
    proxy = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    prefs = policy.NetworkPreferences(tmp_path / 'network-settings.json')
    api = ThreadingHTTPServer(('127.0.0.1', 0), build_handler(SimpleNamespace(network_preferences=prefs)))
    servers = [origin, proxy, api]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    for key in ('no_proxy', 'NO_PROXY', 'all_proxy', 'ALL_PROXY', 'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY'):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv('http_proxy', f'http://127.0.0.1:{proxy.server_port}')
    # Reset urllib's cached default opener so this fixture tests its real env lookup.
    monkeypatch.setattr(urllib.request, '_opener', None)
    yield prefs, hits, f'http://127.0.0.1:{origin.server_port}', f'http://127.0.0.1:{api.server_port}'
    for server in servers:
        server.shutdown()
        server.server_close()
    policy._effective, policy._error = before


def test_default_save_restart_redirect_and_device_attribution(network):
    prefs, hits, base, api = network
    assert prefs.status()['saved'] is False
    with policy.open_business(base + '/before') as response:
        assert json.load(response) == {'proxy': True}
    count = len(hits)
    req = urllib.request.Request(api + '/core/network/preferences', data=b'{"force_direct":true}',
                                 headers={'Content-Type': 'application/json'}, method='POST')
    with policy._direct.open(req) as response:
        status = json.load(response)
    assert status['saved'] is True and status['core_effective'] is False
    assert len(hits) == count  # saving itself never sends/replays an upstream request
    with policy.open_business(base + '/still-old') as response:
        assert json.load(response)['proxy']
    restarted = policy.NetworkPreferences(prefs.path)
    assert restarted.status()['core_effective'] is True
    with policy.open_business(base + '/redirect') as response:
        assert json.load(response) == {}
    assert ('target', '/done?signature=unchanged') in hits
    ClientRemote().upload_flowdoc_snapshot(base_url=base, access_token='fixture-only',
        doc_id='fixture', snapshot_bytes=b'snapshot', device_id='fixture-device')
    assert ('post', '/api/flowdoc/doc/fixture/snapshot', 'fixture-device', b'snapshot') in hits
    assert policy.websocket_options() == {'http_no_proxy': ['*']}
    restarted.save(False)
    assert policy.websocket_options() == {'http_no_proxy': ['*']}
    policy.NetworkPreferences(prefs.path)
    with policy.open_business(base + '/restored') as response:
        assert json.load(response)['proxy']


def test_invalid_config_and_input_never_silently_enable_network(network):
    prefs, hits, base, api = network
    with pytest.raises(ValueError):
        prefs.save('true')
    prefs.path.write_text('{broken', encoding='utf-8')
    bad = policy.NetworkPreferences(prefs.path)
    assert bad.status()['core_effective'] is None
    with pytest.raises(RuntimeError):
        policy.open_business(base)
    assert not hits


def test_cli_reads_core_policy_and_keeps_running_generation(network, monkeypatch):
    prefs, hits, base, api = network
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / 'python_cli'))
    import flops_cli as cli
    monkeypatch.setattr(cli, 'RUNTIME_BASE_URL', api)
    monkeypatch.setattr(cli, '_NETWORK_POLICY', None)
    with cli._business_open(base + '/cli-default') as response:
        assert json.load(response)['proxy']
    prefs.save(True)
    # A newly started Core supplies its effective value to a newly started CLI.
    prefs.effective = True
    monkeypatch.setattr(cli, '_NETWORK_POLICY', None)
    with cli._business_open(base + '/redirect') as response:
        assert json.load(response) == {}
    prefs.save(False)
    with cli._business_open(base + '/cli-still-direct') as response:
        assert json.load(response) == {}
    assert ('target', '/cli-still-direct') in hits
    monkeypatch.setattr(cli, '_NETWORK_POLICY', None)
    monkeypatch.setattr(cli, 'RUNTIME_BASE_URL', base)  # old Core without preferences
    with pytest.raises(RuntimeError, match='unsupported'):
        cli._business_open(base + '/must-not-send')
    assert ('target', '/must-not-send') not in hits


def test_real_websocket_proxy_and_direct(network):
    prefs, hits, base, api = network

    class Upgrade(BaseHTTPRequestHandler):
        def do_GET(self):
            hits.append(('ws-target', self.path))
            digest = hashlib.sha1((self.headers['Sec-WebSocket-Key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()
            self.send_response(101)
            self.send_header('Upgrade', 'websocket')
            self.send_header('Connection', 'Upgrade')
            self.send_header('Sec-WebSocket-Accept', base64.b64encode(digest).decode())
            self.end_headers()

        def log_message(self, *args):
            pass

    class Tunnel(Upgrade):
        def do_CONNECT(self):
            hits.append(('ws-proxy', self.path))
            host, port = self.path.split(':')
            with socket.create_connection((host, int(port))) as upstream:
                self.send_response(200)
                self.end_headers()
                while True:
                    readable, _, _ = select.select([self.connection, upstream], [], [], 2)
                    if not readable:
                        return
                    for source in readable:
                        data = source.recv(65536)
                        if not data:
                            return
                        (upstream if source is self.connection else self.connection).sendall(data)

    target = ThreadingHTTPServer(('127.0.0.1', 0), Upgrade)
    proxy = ThreadingHTTPServer(('127.0.0.1', 0), Tunnel)
    for server in [target, proxy]:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        url = f'ws://127.0.0.1:{target.server_port}/executor'
        # Force an explicit proxy so loopback's normal bypass cannot hide the test.
        options = dict(http_proxy_host='127.0.0.1', http_proxy_port=proxy.server_port, http_no_proxy=['unused.invalid'])
        conn = websocket.create_connection(url, timeout=2, **options)
        conn.close()
        before = len([h for h in hits if h[0] == 'ws-proxy'])
        assert before == 1
        prefs.save(True)
        policy.NetworkPreferences(prefs.path)
        conn = websocket.create_connection(url, timeout=2, **{**options, **policy.websocket_options()})
        conn.close()
        assert len([h for h in hits if h[0] == 'ws-proxy']) == before
        assert len([h for h in hits if h[0] == 'ws-target']) == 2
    finally:
        for server in [target, proxy]:
            server.shutdown()
            server.server_close()


def test_invalid_tls_stays_invalid(network, tmp_path):
    prefs, hits, base, api = network
    key, cert = tmp_path / 'key.pem', tmp_path / 'cert.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key),
                    '-out', str(cert), '-days', '1', '-subj', '/CN=invalid.test'],
                   check=True, capture_output=True)
    server = ThreadingHTTPServer(('127.0.0.1', 0), BaseHTTPRequestHandler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        prefs.save(True)
        policy.NetworkPreferences(prefs.path)
        with pytest.raises(urllib.error.URLError, match='CERTIFICATE_VERIFY_FAILED'):
            policy.open_business(f'https://127.0.0.1:{server.server_port}/', timeout=2)
    finally:
        server.shutdown()
        server.server_close()


def test_isolated_core_process_cli_persistence_and_restart(tmp_path):
    """Real run_server lifecycle and standalone CLI, never the production port/data."""
    root = Path(__file__).resolve().parents[2]
    with socket.socket() as reservation:
        reservation.bind(('127.0.0.1', 0))
        port = reservation.getsockname()[1]
    code = '''
import sys
from pathlib import Path
from python_core.shared.service import server, runtime_lock
directory = Path(sys.argv[1])
server.SESSION_FILE = directory / 'session.json'
server.CONFIG_FILE = directory / 'config.json'
runtime_lock.SESSION_DIR = directory
runtime_lock.RUNTIME_LOCK_FILE = directory / 'runtime.pid'
server.run_server('127.0.0.1', int(sys.argv[2]))
'''
    base = f'http://127.0.0.1:{port}'
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    env = {**os.environ, 'PYTHONDONTWRITEBYTECODE': '1', 'FLOPS_RUNTIME_URL': base,
           'FLOPS_INPUT_OUTBOX_PATH': str(tmp_path / 'outbox.sqlite'),
           'FLOPS_SUBAGENT_TITLE_DIR': str(tmp_path / 'titles')}

    def launch():
        log = (tmp_path / 'core.log').open('a')
        proc = subprocess.Popen([sys.executable, '-B', '-c', code, str(tmp_path), str(port)],
                                cwd=root, env=env, stdout=log, stderr=log)
        log.close()
        for _ in range(100):
            if proc.poll() is not None:
                pytest.fail((tmp_path / 'core.log').read_text())
            try:
                with opener.open(base + '/core/network/preferences', timeout=.2) as response:
                    return proc, json.load(response)
            except OSError:
                time.sleep(.05)
        proc.terminate()  # Only the PID this fixture created, never a discovered process.
        proc.wait(timeout=10)
        pytest.fail('isolated Core failed to become ready')

    def stop(proc):
        try:
            with opener.open(base + '/health', timeout=2) as response:
                identity = json.load(response)
            assert identity['pid'] == proc.pid
            wrong = urllib.request.Request(base + '/core/runtime/shutdown-verified',
                data=json.dumps({'pid': proc.pid, 'shutdown_token': 'wrong-instance'}).encode(), method='POST')
            with pytest.raises(urllib.error.HTTPError) as rejected:
                opener.open(wrong, timeout=2)
            assert rejected.value.code == 409 and proc.poll() is None
            request = urllib.request.Request(base + '/core/runtime/shutdown-verified',
                data=json.dumps({'pid': proc.pid, 'shutdown_token': identity['shutdown_token']}).encode(), method='POST')
            with opener.open(request, timeout=2):
                pass
            proc.wait(timeout=10)
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)

    def cli(action):
        result = subprocess.run([sys.executable, '-B', 'python_cli/flops_cli.py', 'network', action],
                                cwd=root, env=env, capture_output=True, text=True, timeout=10)
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout.splitlines()[0])

    proc, status = launch()
    try:
        assert status['saved'] is False and status['core_effective'] is False
        saved = cli('on')
        assert saved['saved'] is True and saved['core_effective'] is False
        assert proc.poll() is None
        assert cli('status')['restart_required'] is True
    finally:
        stop(proc)
    proc, status = launch()
    try:
        assert status['saved'] is True and status['core_effective'] is True
        assert cli('off')['core_effective'] is True
    finally:
        stop(proc)
    unavailable = subprocess.run([sys.executable, '-B', 'python_cli/flops_cli.py', 'network', 'status'],
                                 cwd=root, env=env, capture_output=True, text=True, timeout=10)
    assert unavailable.returncode == 1
    assert '网络设置不可用' in unavailable.stderr
