"""Product-core OAuth loopback receiver, shared by GUI and headless CLI.

PKCE/token ownership stays on the authenticated server. This module never stores
codes or tokens, logs callback URLs, or accepts arbitrary remote endpoints.
"""
from __future__ import annotations

import hmac
import secrets
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from ..config import RuntimeErrorResponse

PROVIDERS = {
    'siwc': {'redirect': 'http://127.0.0.1:1455/auth/callback', 'authorize': '/api/accounts/authorize',
             'start': 'authorize-url', 'complete': 'exchange', 'cancel': 'cancel'},
    'codex': {'redirect': 'http://localhost:1455/auth/callback', 'authorize': '/oauth/authorize',
              'start': 'browser/start', 'complete': 'browser/complete', 'cancel': 'browser/cancel'},
}
TERMINAL = {'ready', 'cancelled', 'expired', 'error'}


class OAuthLoopback:
    def __init__(self, session, request, *, ttl=600, opener=webbrowser.open, providers=None):
        self._session = session
        self._request = request
        self._ttl = ttl
        self._opener = opener
        self._providers = providers or PROVIDERS
        self._lock = threading.RLock()
        self._attempt = None

    @staticmethod
    def _owner(session):
        return (session.server_base_url.rstrip('/'), session.user_id, session.device_id)

    def _provider(self, provider):
        if provider not in self._providers:
            raise RuntimeErrorResponse(400, 'unsupported_oauth_provider')
        return self._providers[provider]

    def _remote(self, attempt, action, payload=None):
        session = self._session()
        if self._owner(session) != attempt['owner']:
            raise RuntimeErrorResponse(409, 'oauth_account_changed')
        return self._request(session=session, provider=attempt['provider'], action=action, payload=payload)

    @staticmethod
    def _public(a):
        return {'attempt_id': a['id'], 'provider': a['provider'], 'state': a['phase'],
                'error': a.get('error', ''), 'manual_available': a.get('manual', False),
                'browser_opened': a.get('opened', False), 'directory_ready': a.get('directory', False)}

    def _find(self, attempt_id):
        a = self._attempt
        if not a or a['id'] != attempt_id or a['owner'] != self._owner(self._session()):
            raise RuntimeErrorResponse(404, 'oauth_attempt_not_found')
        return a

    def status(self, attempt_id):
        with self._lock:
            return self._public(self._find(attempt_id))

    def manage(self, provider, action):
        self._provider(provider)
        if action not in {'status', 'refresh-models', 'disconnect'}:
            raise RuntimeErrorResponse(400, 'unsupported_oauth_action')
        a = {'provider': provider, 'owner': self._owner(self._session())}
        if action == 'disconnect':
            with self._lock:
                pending = self._attempt
                if pending and pending['owner'] == a['owner'] and pending['provider'] == provider:
                    if pending['phase'] == 'verifying':
                        raise RuntimeErrorResponse(409, 'oauth_operation_in_progress')
                    if pending['phase'] not in TERMINAL:
                        self.cancel_active()
        try:
            result = self._remote(a, action)
        except Exception:
            raise RuntimeErrorResponse(502, 'oauth_management_unavailable') from None
        # Deliberate whitelist: even a misbehaving upstream cannot leak credentials over IPC.
        public = {k: result[k] for k in ('connected', 'needs_reauth', 'display_name', 'email', 'plan', 'model_count') if k in result}
        public['directory_ready'] = bool(result.get('models')) and not result.get('warning') if provider == 'siwc' else bool(result.get('model_count')) and not result.get('catalog_error')
        return public

    def start(self, provider, *, open_browser=False, manual=False):
        config = self._provider(provider)
        with self._lock:
            if self._attempt and self._attempt['phase'] not in TERMINAL:
                raise RuntimeErrorResponse(409, 'oauth_operation_in_progress')
            if self._attempt:
                self._close(self._attempt)
            a = {'id': secrets.token_urlsafe(24), 'provider': provider, 'owner': self._owner(self._session()),
                 'phase': 'starting', 'expires': time.monotonic() + self._ttl, 'server': None,
                 'timer': None, 'manual': manual, 'state': '', 'remote_id': None, 'opened': False}
            self._attempt = a
            if not manual:
                try:
                    self._listen(a, config['redirect'])
                except OSError:
                    a['phase'] = 'error'
                    a['error'] = 'oauth_callback_port_in_use'
                    a['manual'] = True
                    return self._public(a)
            a['timer'] = threading.Timer(self._ttl, lambda: self._expire(a))
            a['timer'].daemon = True
            a['timer'].start()
        try:
            result = self._remote(a, config['start'], {})
            pending = result.get('pending') or {}
            # Keep only server cancellation handles before validating the browser URL.
            a['state'] = result.get('state', '') if provider == 'siwc' else ''
            a['remote_id'] = pending.get('session_id')
            url = result.get('url') if provider == 'siwc' else pending.get('authorization_url')
            parsed = urllib.parse.urlsplit(url or '')
            query = urllib.parse.parse_qs(parsed.query)
            if (parsed.scheme != 'https' or parsed.netloc != 'auth.openai.com'
                    or parsed.path != config['authorize'] or parsed.fragment
                    or len(query.get('state', [])) != 1 or not query['state'][0]
                    or query.get('redirect_uri') != [config['redirect']]):
                raise ValueError('unverified OAuth contract')
            state = query['state'][0]
            if provider == 'siwc' and result.get('state') != state:
                raise ValueError('state mismatch')
            if provider == 'codex' and (not pending.get('session_id') or pending.get('flow') != 'browser'):
                raise ValueError('not browser flow')
            with self._lock:
                a['state'], a['remote_id'] = state, pending.get('session_id')
                if a['phase'] != 'starting':
                    self._cancel_remote(a)
                    return self._public(a)
                a['phase'] = 'waiting'
            if open_browser:
                try:
                    a['opened'] = bool(self._opener(url))
                except Exception:
                    a['opened'] = False
            # The authorization URL is the only sensitive flow field intentionally returned,
            # for explicit browser opening / CLI output. Never return callback URL, code or verifier.
            return {**self._public(a), 'authorization_url': url}
        except Exception:
            with self._lock:
                if a['phase'] not in TERMINAL:
                    a['phase'], a['error'] = 'error', 'oauth_start_failed_or_contract_changed'
            self._close(a)
            self._cancel_remote(a)
            return self._public(a)

    def _listen(self, a, redirect):
        expected = urllib.parse.urlsplit(redirect)
        manager = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_GET(self):
                if self.headers.get_all('Host') != [expected.netloc] or len(self.path) > 8192:
                    self.send_error(400)
                    return
                if not self.path.startswith('/') or self.path.startswith('//'):
                    self.send_error(400)
                    return
                try:
                    manager.complete(a['id'], f'{expected.scheme}://{expected.netloc}{self.path}', internal=a)
                except RuntimeErrorResponse:
                    self.send_error(400, 'Invalid or expired callback')
                    return
                body = '授权已接收，可返回 Flops。连接状态将在核验后更新。'.encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'text/plain; charset=utf-8')
                self.send_header('Cache-Control', 'no-store')
                self.send_header('Referrer-Policy', 'no-referrer')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        server = ThreadingHTTPServer(('127.0.0.1', expected.port), Handler, bind_and_activate=False)
        server.daemon_threads = True
        server.allow_reuse_address = True  # TIME_WAIT reuse only; never SO_REUSEPORT / active-listener takeover.
        try:
            server.server_bind()
            server.server_activate()
        except Exception:
            server.server_close()
            raise
        a['server'] = server
        threading.Thread(target=lambda: server.serve_forever(poll_interval=.05), daemon=True).start()

    def complete(self, attempt_id, callback_url, *, internal=None):
        with self._lock:
            a = self._find(attempt_id)
            if internal is not None and internal is not a:
                raise RuntimeErrorResponse(404, 'oauth_attempt_not_found')
            if a['phase'] != 'waiting' or time.monotonic() >= a['expires']:
                raise RuntimeErrorResponse(409, 'oauth_attempt_not_waiting')
            config = self._provider(a['provider'])
            try:
                url = urllib.parse.urlsplit(callback_url)
            except ValueError:
                raise RuntimeErrorResponse(400, 'invalid_oauth_callback') from None
            expected = urllib.parse.urlsplit(config['redirect'])
            query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
            if (len(callback_url) > 8192 or url.scheme != expected.scheme or url.netloc != expected.netloc
                    or url.path != expected.path or url.fragment or len(query.get('state', [])) != 1
                    or not hmac.compare_digest(query['state'][0].encode('utf-8'), a['state'].encode('utf-8'))
                    or (bool(query.get('code')) == bool(query.get('error')))
                    or any(len(query.get(k, [])) != 1 or not query[k][0] for k in ('code', 'error') if k in query)):
                raise RuntimeErrorResponse(400, 'invalid_oauth_callback')
            a['phase'] = 'verifying'
            # A code is submitted once only. Network ambiguity is reconciled via status, not a second exchange.
            threading.Thread(target=self._exchange, args=(a, callback_url), daemon=True).start()
            return self._public(a)

    def _exchange(self, a, callback_url):
        config = self._provider(a['provider'])
        payload = {'callback_url': callback_url}
        if a['provider'] == 'codex':
            payload['session_id'] = a['remote_id']
        try:
            result = self._remote(a, config['complete'], payload)
            ready = self._completed(a, result)
        except Exception:
            # Codex exposes an attempt-specific completion receipt; SIWC status alone cannot
            # distinguish a pre-existing connection from this failed reauthorization.
            result, ready = {}, False
            if a['provider'] == 'codex':
                try:
                    result = self._remote(a, 'status')
                    ready = self._completed(a, result)
                except Exception:
                    pass
        with self._lock:
            if a['phase'] == 'verifying':
                a['phase'] = 'ready' if ready else 'error'
                a['error'] = '' if ready else 'oauth_completion_unconfirmed_restart_required'
                a['directory'] = bool(result.get('models')) and not result.get('warning') if a['provider'] == 'siwc' else bool(result.get('model_count')) and not result.get('catalog_error')
        self._close(a)
        if not ready:
            self._cancel_remote(a)
        a['state'] = ''

    @staticmethod
    def _completed(a, result):
        if result.get('connected') is not True:
            return False
        if a['provider'] == 'siwc':
            return True
        pending = result.get('pending') or {}
        return pending.get('state') == 'completed' and pending.get('session_id') == a['remote_id']

    def _close(self, a):
        with self._lock:
            if a['timer']:
                a['timer'].cancel()
                a['timer'] = None
            if a['server']:
                a['server'].shutdown()
                a['server'].server_close()
                a['server'] = None

    def _cancel_remote(self, a):
        body = {'state': a['state']} if a['provider'] == 'siwc' else {'session_id': a['remote_id']}
        if not next(iter(body.values())):
            return
        try:
            self._remote(a, self._provider(a['provider'])['cancel'], body)
        except Exception:
            pass

    def cancel(self, attempt_id):
        with self._lock:
            a = self._find(attempt_id)
            if a['phase'] in TERMINAL:
                return self._public(a)
            a['phase'] = 'cancelled'
        self._close(a)
        self._cancel_remote(a)
        a['state'] = ''
        return self._public(a)

    def cancel_active(self):
        """Core lifecycle hook: close on logout, account replacement or core shutdown."""
        with self._lock:
            a = self._attempt
            if not a or a['phase'] in TERMINAL:
                return
            a['phase'] = 'cancelled'
        self._close(a)
        self._cancel_remote(a)
        a['state'] = ''

    def _expire(self, a):
        with self._lock:
            if a['phase'] in TERMINAL:
                return
            a['phase'], a['error'] = 'expired', 'oauth_attempt_expired'
        self._close(a)
        self._cancel_remote(a)
        a['state'] = ''
