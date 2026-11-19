"""Cross-repo regression under root conftest DB isolation; HTTP/queue transport mocked."""
import asyncio
import base64
from copy import deepcopy
import json
from pathlib import Path
import subprocess
from types import SimpleNamespace
from unittest.mock import Mock
import uuid

import pytest
from python_core.client.srp_client import decrypt_message_local
from python_core.shared.service.runtime_service import RuntimeService


KEY = b'q' * 32


@pytest.fixture
def queue_api(monkeypatch, tmp_path):
    # Cross-repo test: needs the Flops server on the path and its isolation conftest.
    pytest.importorskip('backend.tests.test_flops_refs_queue', reason=(
        'cross-repo test; run from the Flops root: '
        'PYTHONPATH=backend:FlopsDesktop python -m pytest '
        'FlopsDesktop/python_core/tests/test_external_reference_encrypted_roundtrip.py'))
    # Never load the deployment transport key, even when config points to one.
    import config
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    pem = tmp_path / 'transport.pem'
    pem.write_bytes(key.private_bytes(serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    monkeypatch.setattr(config, 'FLOPS_TRANSPORT_PRIVATE_KEY_PATH', str(pem), raising=False)
    from backend.tests.test_flops_refs_queue import queue_api as make_queue
    return make_queue.__wrapped__()


@pytest.mark.parametrize('snapshot', [False, True])
def test_external_send_storage_read_queue_edit_clear(monkeypatch, queue_api, snapshot):
    from agent.conversation_system import message_crypto
    from agent.conversation_system.message_crypto import decrypt_message_for_use
    from agent.conversation_system.message_normalize import (
        _extract_flops_refs_from_request_body, _apply_regenerate_user_message_replace,
    )
    from agent.conversation_system.data import conversation, message, hybrid_store
    from agent.conversation_system.store import _persist_one_message
    from infra import redis_clients
    from infra.sqlite import get_conn

    # Old server defaults must fail this test; never force the write flag on.
    assert message_crypto.FLOPS_REFS_ENCRYPTION_WRITES_ENABLED is True
    payload = {'schemaVersion': 1, 'provider': 'hololab', 'type': 'node',
               'resource': {'uri': 'https://private.example/resource/secret'},
               'display': {'title': '私有标题'}, 'access': {'mode': 'public_https'},
               'documentation': {'url': 'https://private.example/docs'}}
    if snapshot:
        payload['snapshot'] = {'text': '私有快照🙂', 'mediaType': 'text/plain'}
    ref = json.loads(subprocess.check_output([
        'node', '-e', "const a=require('./main/externalReference'); console.log(JSON.stringify(a.buildExternalRef(a.parseExternalReference(process.argv[1]), 'https://source.example', 1000)))",
        json.dumps(payload),
    ], cwd=Path(__file__).resolve().parents[2], timeout=10))
    session = SimpleNamespace(user_id='test-user', server_base_url='invalid', access_token='test', device_id='test-device')
    remote = Mock()
    remote.get_send_queue.return_value = {'protocol':2,'items':[]}
    service = SimpleNamespace(_load_session_or_raise=lambda: session, client_remote=remote,
        _resolve_flops_ref_keys=lambda *args: {}, _resolve_kconv_for_conv=lambda *args: KEY,
        _resolve_kagent_for_conv=lambda *args: None)
    cid = 'external-test-' + uuid.uuid4().hex
    RuntimeService.prepare_chat_stream(service, {'conversation_id': cid, 'message': '请读', 'flops_refs': [ref]})
    sent = remote.iter_chat_events.call_args.kwargs
    assert sent['k_conv_bytes'] == KEY
    refs = _extract_flops_refs_from_request_body(sent)
    assert refs == [ref]
    monkeypatch.setattr(redis_clients, 'redis_client_user', None)
    conversation.init_schema()
    message.init_schema()
    conversation.save_conversation({'id': cid, 'user_id': 'test', 'encrypted': True})
    pipeline = SimpleNamespace(rpush=lambda *args: None)
    current = {'role': 'user', 'content': sent['message'], 'metadata': {'flops_refs': refs}, '_msg_id': 'external'}
    def persist(value):
        _persist_one_message(None, pipeline, 'test-order', 'test', cid, value, 0, None, True, KEY, push_order=False)
        raw = message.get_message(cid, 'external')
        assert 'flops_refs' not in raw['metadata']
        stored_json = get_conn().execute('SELECT metadata_json FROM messages WHERE conversation_id=? AND msg_id=?', (cid, 'external')).fetchone()[0]
        for secret in ('private.example', '私有标题', '私有快照', 'source.example'):
            assert secret not in stored_json
        return raw
    stored = persist(current)
    assert decrypt_message_local(stored, KEY)['metadata']['flops_refs'] == refs
    assert hybrid_store._apply_encryption_view(stored, encrypted=True, kconv=KEY)['metadata']['flops_refs'] == refs
    assert decrypt_message_local(stored, None)['metadata']['flops_refs_decryption_error'] == 'missing_key'
    queued = []
    queue_api['redis_client_user'] = SimpleNamespace(get=lambda key: json.dumps({'encrypted': True}))
    queue_api['push_send_queue_item'] = lambda r, u, c, item: queued.append(item) or 'test-item'
    asyncio.run(queue_api['enqueue_send_message'](cid, {'message': '请读', 'flops_refs': refs,
        'k_conv_wire': base64.b64encode(b'test-wire').decode()}, 'test', None))
    assert 'flops_refs' not in queued[0]['metadata']
    assert decrypt_message_local(queued[0], KEY)['metadata']['flops_refs'] == refs
    edited = deepcopy(ref)
    edited['title'] = '修改后的私有标题'
    for next_refs in ([edited], []):
        history = [decrypt_message_for_use(stored, KEY)]
        _apply_regenerate_user_message_replace(history, '编辑后的正文', [], next_refs, active_device_id='test-device')
        stored = persist(history[0])
        assert decrypt_message_local(stored, KEY)['metadata']['flops_refs'] == next_refs
