"""Core-only keys, exact identities, and the three request payloads (no live services)."""
import base64
import json
from types import SimpleNamespace
from unittest.mock import Mock

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest

from python_core.client import remote, srp_client
from python_core.shared.config import RuntimeErrorResponse
from python_core.shared.service.runtime_service import RuntimeService

CURRENT, TARGET = b'c' * 32, b't' * 32
REF = {'key': 'conversation_message:target:assistant:old', 'kind': 'conversation_message',
       'source': {'conversation_id': 'target', 'message_role': 'assistant', 'run_id': 'old', 'encrypted': True}}
ARGS = dict(base_url='https://example.test', access_token='test-token', device_id='test-device', conversation_id='current')


@pytest.fixture
def transport(monkeypatch):
    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = private.public_key().public_bytes(serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo).decode()
    monkeypatch.setattr(srp_client, 'fetch_transport_pubkey', lambda *_: pem)
    return lambda wire: private.decrypt(base64.b64decode(wire), padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))


@pytest.mark.parametrize('mode', ['chat', 'edit', 'queue'])
def test_all_send_paths_wrap_keys_without_embedding_them_in_refs(monkeypatch, transport, mode):
    captured = {}
    def request_json(**kw):
        captured.update(kw['payload'])
        return {'id': 'queued'}
    class Response:
        def __enter__(self): return iter([])
        def __exit__(self, *_): pass
    def stream(request, **_):
        captured.update(json.loads(request.data))
        return Response()
    monkeypatch.setattr(remote, 'request_json', request_json)
    monkeypatch.setattr(remote.urllib.request, 'urlopen', stream)
    kwargs = dict(**ARGS, message='read @工作', flops_refs=[REF], k_conv_bytes=CURRENT, flops_ref_keys={'target': TARGET})
    if mode == 'queue': remote.ClientRemote().enqueue_send_queue(**kwargs)
    else: list(remote.ClientRemote().iter_chat_events(**kwargs, regenerate=mode == 'edit'))
    assert captured['flops_refs'] == [REF]
    assert transport(captured['k_conv_wire']) == CURRENT
    assert transport(captured['flops_ref_credentials'][0]['target_k_conv_wire']) == TARGET
    assert captured['flops_ref_credentials'][0]['conversation_id'] == 'target'
    assert 'target_k_conv_wire' not in json.dumps(captured['flops_refs'])


def service():
    svc = RuntimeService.__new__(RuntimeService)
    session = SimpleNamespace(user_id='test-user', server_base_url='https://example.test', access_token='test-token', device_id='test-device')
    svc._load_session_or_raise = lambda: session
    svc.client_remote = Mock()
    svc.client_remote.get_send_queue.return_value = {'protocol':2,'items':[]}
    svc.client_remote.enqueue_send_queue.side_effect = lambda **kw: {'protocol':2,'id':kw['client_msg_id'],'receipt':{'client_msg_id':kw['client_msg_id']}}

    svc.client_remote.resolve_conversation_ref.return_value = {"success": False, "status": "work_replaced"}
    svc.client_remote.get_conversation_meta.side_effect = lambda **kw: {'encrypted': True, 'id': kw['conversation_id']}
    svc._resolve_kconv_for_conversation = Mock(side_effect=lambda _, cid, **kw: CURRENT if cid == 'current' else TARGET)
    svc._resolve_kconv_for_conv = Mock(return_value=CURRENT)
    svc._resolve_kagent_for_conv = Mock(return_value=None)
    return svc, session


@pytest.mark.parametrize('mode', ['chat', 'edit', 'queue'])
def test_runtime_resolves_keys_for_every_entry(mode):
    svc, _ = service()
    payload = {'conversation_id': 'current', 'message': 'read @工作', 'flops_refs': [REF, REF]}
    if mode == 'queue':
        svc.enqueue_send_queue(payload)
        call = svc.client_remote.enqueue_send_queue.call_args
    else:
        svc.prepare_chat_stream({**payload, 'regenerate': mode == 'edit', 'after_user_index': 0})
        call = svc.client_remote.iter_chat_events.call_args
    assert call.kwargs['flops_ref_keys'] == {'target': TARGET}
    assert [c.kwargs['conversation_id'] for c in svc.client_remote.get_conversation_meta.call_args_list] == ['current', 'target']


def test_plaintext_current_rejects_encrypted_target_using_server_metadata():
    svc, session = service()
    svc.client_remote.get_conversation_meta.side_effect = lambda **kw: {'encrypted': kw['conversation_id'] == 'target'}
    with pytest.raises(RuntimeErrorResponse, match='请新建或切换到加密对话'):
        svc._resolve_flops_ref_keys(session, 'current', [{**REF, 'source': {**REF['source'], 'encrypted': False}}])


def test_locked_target_fails_before_calling_remote_send():
    svc, _ = service()
    svc._resolve_kconv_for_conversation.return_value = None
    svc._resolve_kconv_for_conversation.side_effect = None
    with pytest.raises(RuntimeErrorResponse, match='已锁定'):
        svc.enqueue_send_queue({'conversation_id': 'current', 'message': 'read', 'flops_refs': [REF]})
    svc.client_remote.enqueue_send_queue.assert_not_called()


def test_resolution_preserves_original_run_and_only_supplies_current_key():
    svc, _ = service()
    svc.resolve_conversation_ref({'conversation_id': 'current', 'ref': REF})
    call = svc.client_remote.resolve_conversation_ref.call_args.kwargs
    assert call['ref']['source']['run_id'] == 'old'
    assert call['k_conv_bytes'] == CURRENT
    assert 'flops_ref_keys' not in call


def test_locked_current_has_a_displayable_status_without_posting_an_incomplete_request():
    svc, _ = service()
    svc._resolve_kconv_for_conversation.side_effect = None
    svc._resolve_kconv_for_conversation.return_value = None
    result = svc.resolve_conversation_ref({'conversation_id': 'current', 'ref': REF})
    assert result['status'] == 'credential_required'
    svc.client_remote.resolve_conversation_ref.assert_not_called()


def test_persisted_read_grant_restores_target_key_before_renderer_navigation():
    svc, _ = service()
    nonce = bytes(range(12))
    grant = base64.b64encode(nonce + AESGCM(CURRENT).encrypt(nonce, json.dumps({'target': base64.b64encode(TARGET).decode()}).encode(), None)).decode()
    svc.client_remote.get_conversation_meta.side_effect = None
    svc.client_remote.get_conversation_meta.return_value = {
        'encrypted': True, 'authorized_conversations_ciphertext': grant,
        'authorized_conversation_scopes': {'target': ['read']},
    }
    svc.client_remote.resolve_conversation_ref.return_value = {'success': True, 'encrypted': True}
    srp_client.clear_cached_kconv('target')
    try:
        assert svc.resolve_conversation_ref({'conversation_id': 'current', 'ref': REF})['success']
        assert srp_client.get_cached_kconv('target') == TARGET
    finally:
        srp_client.clear_cached_kconv('target')


def test_editing_can_explicitly_remove_all_references(monkeypatch):
    captured = {}
    class Response:
        def __enter__(self): return iter([])
        def __exit__(self, *_): pass
    def stream(request, **_):
        captured.update(json.loads(request.data))
        return Response()
    monkeypatch.setattr(remote.urllib.request, 'urlopen', stream)
    list(remote.ClientRemote().iter_chat_events(**ARGS, message='edited', regenerate=True, flops_refs=[]))
    assert captured['flops_refs'] == []
