import importlib.util
import json
from pathlib import Path
import sqlite3

spec = importlib.util.spec_from_file_location('session_metadata', Path(__file__).parents[1] / 'executor/session_metadata.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
read = module.read_session_metadata


def test_codex_index_is_native_not_prompt(tmp_path):
    p = tmp_path / '.codex/session_index.jsonl'
    p.parent.mkdir()
    p.write_text(json.dumps({'id': 'thread-1', 'thread_name': '真实重命名'}) + '\n')
    assert read('codex', 'thread-1', tmp_path)['title'] == '真实重命名'
    assert read('codex', 'missing', tmp_path)['title'] is None


def test_codex_sqlite_targeted_lookup(tmp_path):
    p = tmp_path / '.codex/state_5.sqlite'
    p.parent.mkdir()
    with sqlite3.connect(p) as db:
        db.execute('create table threads (id text, title text, name text, first_user_message text)')
        db.execute('insert into threads values (?, ?, ?, ?)', ('id-1', 'native title', 'renamed', 'not a title'))
    assert read('codex', 'id-1', tmp_path)['title'] == 'renamed'


def test_cursor_native_metadata_without_blobs(tmp_path):
    p = tmp_path / '.cursor/chats/project/session-1/store.db'
    p.parent.mkdir(parents=True)
    with sqlite3.connect(p) as db:
        db.execute('create table meta (key text, value text)')
        db.execute('insert into meta values (?, ?)', ('0', json.dumps({'agentId': 'session-1', 'name': 'Cursor title'}).encode().hex()))
    assert read('cursor', 'session-1', tmp_path)['title'] == 'Cursor title'


def test_claude_bounded_title_not_user_prompt(tmp_path):
    p = tmp_path / '.claude/projects/project/session-1.jsonl'
    p.parent.mkdir(parents=True)
    p.write_text(json.dumps({'type': 'user', 'message': 'do not use this'}) + '\n')
    assert read('claude', 'session-1', tmp_path)['title'] is None
    with p.open('a') as f:
        f.write(json.dumps({'type': 'ai-title', 'sessionId': 'session-1', 'aiTitle': 'Native Claude title'}) + '\n')
    assert read('claude', 'session-1', tmp_path)['title'] == 'Native Claude title'
    with p.open('a') as f:
        f.write('x' * 1100000 + '\n')
    assert read('claude', 'session-1', tmp_path)['title_status'] == 'not_in_bounded_metadata'


def test_reject_path_injection_and_corrupt_metadata(tmp_path):
    assert read('cursor', '../other', tmp_path)['title_status'] == 'invalid_session_id'
    assert read('claude', '*', tmp_path)['ok'] is False
    p = tmp_path / '.codex/session_index.jsonl'
    p.parent.mkdir()
    p.write_text('not-json\n')
    assert read('codex', 'id', tmp_path)['title'] is None


def test_agy_metadata_reads_explicit_title_and_transcript_model_only(tmp_path, monkeypatch):
    monkeypatch.setenv('FLOPS_SUBAGENT_TITLE_DIR', str(tmp_path / 'titles'))
    sid = '50faaee9-257e-4648-af42-7bb29e0f328c'
    empty = read('agy', sid, tmp_path)
    assert empty['ok'] is True and empty['title'] is None and 'model' not in empty
    tpath = tmp_path / '.gemini/antigravity-cli/brain' / sid / '.system_generated/logs/transcript.jsonl'
    tpath.parent.mkdir(parents=True)
    tpath.write_text(
        json.dumps({'type': 'USER_INPUT', 'content': 'DO_NOT_READ_PROMPT'}) + '\n' +
        json.dumps({'type': 'PLANNER_RESPONSE', 'model': 'gemini-4-carbon-medium', 'thinking': 'PRIVATE', 'output_tokens': 999}) + '\n',
        encoding='utf-8',
    )
    meta = read('agy', sid, tmp_path)
    assert meta['ok'] is True
    assert meta['model'] == 'gemini-4-carbon-medium'
    assert meta['model_source'] == 'agy.transcript.model'
    assert 'DO_NOT_READ_PROMPT' not in json.dumps(meta) and 'PRIVATE' not in json.dumps(meta)
    module.save_explicit_title('agy', sid, 'AGY 会话标题', home=tmp_path)
    with_title = read('agy', sid, tmp_path)
    assert with_title['title'] == 'AGY 会话标题'
    assert with_title['model'] == 'gemini-4-carbon-medium'


def test_runtime_metadata_short_circuits_transcript_read(monkeypatch):
    from python_core.executor import session_metadata
    from python_core.shared.service.runtime_service import RuntimeService
    from types import SimpleNamespace
    calls = []
    monkeypatch.setattr(session_metadata, 'read_session_metadata', lambda kind, sid: calls.append((kind, sid)) or {'title': 'native'})
    for kind in ('codex', 'claude', 'cursor'):
        # No session, CLI, filesystem resolver or transcript methods exist on this object.
        result = getattr(RuntimeService, f'get_{kind}_agent_session')(SimpleNamespace(), {'mode':'metadata', 'session_id':'session'})
        assert result['title'] == 'native'
    assert len(calls) == 3


def test_remote_metadata_has_separate_endpoint(monkeypatch):
    from python_core.client import remote
    calls = []
    monkeypatch.setattr(remote, 'request_json', lambda **kw: calls.append(kw) or {})
    client = remote.ClientRemote()
    for metadata_only in (False, True):
        client.executor_subagent_view(base_url='invalid', access_token='test', device_id='test-device', conversation_id='test-parent', session_id='test-session', agent_type='codex', metadata_only=metadata_only)
    assert calls[0]['path'].endswith('/executor_subagent_view')
    assert calls[1]['path'].endswith('/executor_subagent_metadata')


def test_meta_decrypts_title_only_with_existing_key():
    import base64
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    from python_core.client import srp_client as crypto
    from python_core.shared.service.runtime_service import RuntimeService
    from types import SimpleNamespace
    from unittest.mock import Mock
    key = b'm' * 32
    nonce = b'n' * 12
    ciphertext = base64.b64encode(nonce + AESGCM(key).encrypt(nonce, json.dumps('真实加密标题').encode(), None)).decode()
    for state in ('unlocked', 'locked', 'damaged'):
        crypto.clear_cached_kconv()
        if state != 'locked':
            crypto.set_cached_kconv('test-title', key)
        remote = Mock()
        remote.get_conversation_meta.return_value = {'encrypted':True,'title':'[encrypted title]','title_ciphertext':ciphertext if state != 'damaged' else 'bad'}
        service = SimpleNamespace(client_remote=remote, _load_session_or_raise=lambda: SimpleNamespace(server_base_url='invalid', access_token='test', device_id='test-device'), _prime_conv_crypto_caches=lambda *a: None)
        try:
            result = RuntimeService.get_conversation_meta(service, 'test-title')['conversation']
            assert (result['title'] == '真实加密标题') == (state == 'unlocked')
            assert result['locked_reason'] == {'unlocked':None,'locked':'missing_key','damaged':'title_decryption_failed'}[state]
            remote.get_conversation.assert_not_called()
        finally:
            crypto.clear_cached_kconv()


def test_metadata_proxy_preserves_http_failure_without_full_read():
    from python_core.shared.service.runtime_service import RuntimeService
    from python_core.shared.config import RuntimeErrorResponse
    from types import SimpleNamespace
    from unittest.mock import Mock
    remote = Mock()
    service = SimpleNamespace(client_remote=remote, _load_session_or_raise=lambda: SimpleNamespace(server_base_url='invalid', access_token='test', device_id='test-device'))
    for status in (404, 403, 503):
        remote.executor_subagent_view.side_effect = RuntimeErrorResponse(status, 'remote failure')
        result = RuntimeService.get_executor_subagent_view(service, dict(conversation_id='test-parent', session_id='test-session', agent_type='codex', metadata_only=True))
        assert result['http_status'] == status
        assert result['title_status'] == ('metadata_endpoint_not_found' if status == 404 else 'metadata_request_failed')
        assert result['title_source'] == 'server.executor_subagent_metadata'
        assert result['error'] == 'remote failure'
        assert remote.executor_subagent_view.call_args.kwargs['metadata_only'] is True
    assert remote.executor_subagent_view.call_count == 3
