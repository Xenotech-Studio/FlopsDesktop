import json
import sqlite3
import pytest
from python_core.client.input_outbox import InputOutbox


def test_failed_send_survives_restart_and_ack_requires_matching_id(tmp_path):
    path=tmp_path/'outbox.sqlite'
    first=InputOutbox(path)
    first.put('account:conv','id',{'content':'hello'})
    second=InputOutbox(path)
    assert second.list('account:conv')[0]['content']=='hello'
    with pytest.raises(ValueError): second.acknowledge('account:conv','id',{'ok':True})
    assert len(second.list('account:conv'))==1
    second.acknowledge('account:conv','id',{'protocol':2,'receipt':{'client_msg_id':'id'}})
    assert second.list('account:conv')==[]


def test_encrypted_input_remains_on_disk_without_key(tmp_path):
    outbox=InputOutbox(tmp_path/'outbox.sqlite')
    outbox.put('conv','id',{'content':'private input'},b'k'*32)
    with sqlite3.connect(outbox.path) as conn:
        raw=conn.execute('SELECT payload FROM inputs').fetchone()[0]
    assert 'private input' not in raw
    assert outbox.list('conv')==[]
    assert outbox.list('conv',b'k'*32)[0]['content']=='private input'


def test_same_id_retry_does_not_replace_original_and_identical_text_new_id_is_distinct(tmp_path):
    outbox=InputOutbox(tmp_path/'outbox.sqlite')
    outbox.put('conv','one',{'content':'same'})
    outbox.put('conv','one',{'content':'same'})
    outbox.put('conv','two',{'content':'same'})
    assert [r['id'] for r in outbox.list('conv')]==['one','two']


def core_service():
    from types import SimpleNamespace
    from unittest.mock import Mock
    from python_core.shared.service.runtime_service import RuntimeService
    service=RuntimeService.__new__(RuntimeService)
    session=SimpleNamespace(user_id='test',server_base_url='https://test.invalid',access_token='test',device_id='device')
    service._load_session_or_raise=lambda:session
    service._resolve_kconv_for_conv=lambda *args:None
    service._resolve_kagent_for_conv=lambda *args:None
    service._resolve_flops_ref_keys=lambda *args:{}
    service.client_remote=Mock()
    service.client_remote.get_send_queue.return_value={'protocol':2,'items':[]}
    service.client_remote.get_conversation_meta.return_value={'encrypted':False}
    return service


def test_core_failed_queue_send_hydrate_and_retry_keep_same_id():
    service=core_service()
    payload={'conversation_id':'conv','client_msg_id':'stable','message':'keep me'}
    service.client_remote.enqueue_send_queue.side_effect=OSError('offline')
    with pytest.raises(OSError):service.enqueue_send_queue(payload)
    service.client_remote.get_send_queue.side_effect=OSError('still offline')
    assert service.get_send_queue('conv')['items'][0]['content']=='keep me'
    service.client_remote.get_send_queue.side_effect=None
    service.client_remote.enqueue_send_queue.side_effect=None
    service.client_remote.enqueue_send_queue.return_value={'protocol':2,'receipt':{'client_msg_id':'stable'}}
    service.enqueue_send_queue(payload)
    assert [call.kwargs['client_msg_id'] for call in service.client_remote.enqueue_send_queue.call_args_list]==['stable','stable']
    assert service.get_send_queue('conv')['items']==[]


def test_new_client_old_server_retains_input_without_submitting():
    service=core_service()
    service.client_remote.get_send_queue.return_value={'items':[]}
    with pytest.raises(Exception,match='服务端尚未支持可靠投递'):
        service.enqueue_send_queue({'conversation_id':'conv','client_msg_id':'stable','message':'keep'})
    service.client_remote.enqueue_send_queue.assert_not_called()
    assert service.get_send_queue('conv')['items'][0]['id']=='stable'


def test_normal_chat_acknowledges_only_after_receipt_event():
    service=core_service()
    def events(**kw):
        yield {'type':'input_accepted','protocol':2,'receipt':{'client_msg_id':kw['client_msg_id']}}
        yield {'done':True}
    service.client_remote.iter_chat_events.side_effect=events
    _,_,stream=service.prepare_chat_stream({'conversation_id':'conv','client_msg_id':'normal','message':'hello'})
    assert service.get_send_queue('conv')['items'][0]['id']=='normal'
    assert next(stream)['type']=='input_accepted'
    assert service.get_send_queue('conv')['items']==[]


def test_locked_conversation_never_persists_plaintext():
    service=core_service()
    service.client_remote.get_conversation_meta.return_value={'encrypted':True}
    with pytest.raises(Exception,match='会话密钥'):
        service.enqueue_send_queue({'conversation_id':'locked','message':'secret draft','client_msg_id':'locked-id'})
    service.client_remote.enqueue_send_queue.assert_not_called()
    assert InputOutbox().list('https://test.invalid:test:locked')==[]
