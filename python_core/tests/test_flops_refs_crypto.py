"""Core 实际 AES 解密与 GUI/CLI 共用读取入口（远端使用内存替身）。"""
import base64
from copy import deepcopy
import json
from types import SimpleNamespace
from unittest.mock import Mock

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest

from python_core.client import srp_client as crypto
from python_core.shared.service.runtime_service import RuntimeService

KEY = b'r' * 32
REFS = [{"key": "摘录", "kind": "flowdoc_selection", "title": "文档🙂",
         "content_md": "原始快照", "mention_text": "@文档🙂", "source": {"doc_id": "private"}}]


def envelope(value, key=KEY):
    nonce = bytes(range(12))  # 固定测试向量；生产加密不复用 nonce。
    return base64.b64encode(nonce + AESGCM(key).encrypt(nonce, json.dumps(value).encode(), None)).decode()


def message(refs=REFS):
    return {"role": "user", "content_ciphertext": envelope("看 @文档🙂"),
            "metadata": {"device_id": "d", "flops_refs_ciphertext": envelope(refs)}}


@pytest.mark.parametrize('refs', [REFS, []])
def test_decrypt_roundtrip_and_legacy_coexistence(refs):
    raw = message(refs); before = deepcopy(raw)
    view = crypto.decrypt_message_local(raw, KEY)
    assert raw == before
    assert view["metadata"] == {"device_id": "d", "flops_refs": refs}
    assert view["content"] == "看 @文档🙂"
    assert crypto.decrypt_message_local(view, KEY) == view
    assert crypto.decrypt_message_local(view, None) == view


@pytest.mark.parametrize('key,error', [(None, 'missing_key'), (b'x' * 32, 'decrypt_failed')])
def test_failure_preserves_ciphertext_and_retry(key, error):
    raw = message(); raw['metadata']['flops_refs'] = [{'title': 'stale'}]
    failed = crypto.decrypt_message_local(raw, key)
    assert failed['metadata']['flops_refs_ciphertext'] == raw['metadata']['flops_refs_ciphertext']
    assert failed['metadata']['flops_refs_decryption_error'] == error
    assert 'flops_refs' not in failed['metadata']
    assert crypto.decrypt_message_local(failed, KEY)['metadata']['flops_refs'] == REFS


@pytest.mark.parametrize('blob', ['', None, 'damaged', envelope({})])
def test_invalid_refs_do_not_break_other_fields(blob):
    raw = message(); raw['metadata']['flops_refs_ciphertext'] = blob
    view = crypto.decrypt_message_local(raw, KEY)
    assert view['content'] == '看 @文档🙂'
    assert view['metadata']['flops_refs_ciphertext'] == blob
    assert view['metadata']['flops_refs_decryption_error'] == 'decrypt_failed'


@pytest.mark.parametrize('key', [KEY, None])
@pytest.mark.parametrize('method,field', [('get_conversation_messages_before', 'messages'), ('get_send_queue', 'items')])
def test_pagination_and_queue_retain_metadata_and_report_missing_key(key, method, field):
    remote = Mock()
    getattr(remote, method).return_value = {field: [message(), {'metadata': {'flops_refs': REFS}}]}
    service = SimpleNamespace(client_remote=remote,
        _load_session_or_raise=lambda: SimpleNamespace(user_id='test-user', server_base_url='invalid', access_token='test', device_id='d'),
        _resolve_kconv_for_conv=lambda *args: key)
    args = ('c', 10, 2) if field == 'messages' else ('c',)
    result = getattr(RuntimeService, method)(service, *args)
    meta = result[field][0]['metadata']
    assert meta.get('flops_refs') == REFS if key else meta['flops_refs_decryption_error'] == 'missing_key'
    assert result[field][1]['metadata']['flops_refs'] == REFS


@pytest.mark.parametrize('source', ['blob', 'cache', 'parent', 'missing', 'bad_blob'])
def test_main_get_uses_existing_login_cache_and_parent_key_paths(source, monkeypatch, tmp_path):
    from python_core.shared.service import runtime_service
    # get_conversation 的既有性能日志也只写测试目录。
    monkeypatch.setattr(runtime_service, 'Path', lambda value: tmp_path / 'timing.log')
    crypto.clear_cached_kconv()
    user_key = b'u' * 32
    nonce = bytes(range(12))
    blob = base64.b64encode(nonce + AESGCM(user_key).encrypt(nonce, KEY, None)).decode()
    conv = {'id': 'test', 'encrypted': True, 'messages': [message()]}
    if source in ('blob', 'bad_blob'):
        conv['k_conv_blob'] = blob if source == 'blob' else 'damaged'
    if source == 'cache':
        crypto.set_cached_kconv('test', KEY)
    remote = Mock(); remote.get_conversation.return_value = conv
    session = SimpleNamespace(user_id='test-user', server_base_url='invalid', access_token='test', device_id='d',
                              k_user_base64=base64.b64encode(user_key).decode())
    service = SimpleNamespace(client_remote=remote, _load_session_or_raise=lambda: session,
        _prime_conv_crypto_caches=lambda *args: None,
        _resolve_child_kconv_via_parent=lambda *args: KEY if source == 'parent' else None)
    try:
        view = RuntimeService.get_conversation(service, 'test')['conversation']['messages'][0]
        if source in ('missing', 'bad_blob'):
            assert view['metadata']['flops_refs_ciphertext'] == conv['messages'][0]['metadata']['flops_refs_ciphertext']
            assert view['metadata']['flops_refs_decryption_error'] == 'missing_key'
        else:
            assert view['content'] == '看 @文档🙂'
            assert view['metadata']['flops_refs'] == REFS
    finally:
        crypto.clear_cached_kconv()


@pytest.mark.parametrize('source', ['blob', 'cache', 'parent', 'missing', 'bad_blob', 'prime_failure', 'plain'])
def test_meta_reports_resolved_key_state_without_loading_messages(source):
    """The lightweight admission endpoint must not trust a remote unlocked flag."""
    crypto.clear_cached_kconv()
    user_key = b'u' * 32
    nonce = bytes(range(12))
    blob = base64.b64encode(nonce + AESGCM(user_key).encrypt(nonce, KEY, None)).decode()
    conv = {'id': 'meta-test', 'encrypted': source != 'plain', 'locked_reason': None}
    if source in ('blob', 'bad_blob'):
        conv['k_conv_blob'] = blob if source == 'blob' else 'damaged'
    if source == 'cache':
        crypto.set_cached_kconv('meta-test', KEY)
    remote = Mock()
    remote.get_conversation_meta.return_value = conv
    session = SimpleNamespace(user_id='test-user', server_base_url='invalid', access_token='test', device_id='d',
                              k_user_base64=base64.b64encode(user_key).decode())
    def parent(*args):
        if source == 'parent':
            crypto.set_cached_kconv('meta-test', KEY)
            return KEY
        return None
    service = SimpleNamespace(client_remote=remote, _load_session_or_raise=lambda: session,
                              _resolve_child_kconv_via_parent=parent)
    def prime(*args):
        if source == 'prime_failure':
            raise ValueError('unreadable key metadata')
        RuntimeService._prime_conv_crypto_caches(service, *args)
    service._prime_conv_crypto_caches = prime
    try:
        result = RuntimeService.get_conversation_meta(service, 'meta-test')['conversation']
        assert result['locked_reason'] == (None if source in ('blob', 'cache', 'parent', 'plain') else 'missing_key')
        remote.get_conversation.assert_not_called()
        remote.get_conversation_meta.assert_called_once()
    finally:
        crypto.clear_cached_kconv()
