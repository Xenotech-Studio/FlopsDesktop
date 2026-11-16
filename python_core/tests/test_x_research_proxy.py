from types import SimpleNamespace
from unittest.mock import Mock
import pytest
from python_core.client import remote
from python_core.shared.service.runtime_service import RuntimeService


def test_real_service_remote_preserves_specialist_fields_and_auth(monkeypatch):
    calls = []
    config = {'all_models': {}, 'specialist_configs': {'x_research': {'enabled': False}}, 'allowlist_provider_catalog': [{'key': 'xai', 'purposes': ['x_research']}]}
    monkeypatch.setattr(remote, 'request_json', lambda **kw: calls.append(kw) or config)
    service = object.__new__(RuntimeService)
    session = SimpleNamespace(server_base_url='https://mock.invalid', access_token='fixture-token', device_id='fixture-device')
    service._load_session_or_raise = lambda: session
    service.client_remote = remote.ClientRemote()
    assert service.get_model_config()['specialist_configs'] == config['specialist_configs']
    service.set_provider_key({'provider': 'xai', 'api_key': 'fixture-key', 'purpose': 'x_research'})
    assert calls[-1]['payload']['purpose'] == 'x_research'
    service.test_provider_key({'provider': 'xai', 'mode': 'auth_only'})
    assert calls[-1]['payload']['mode'] == 'auth_only'
    service.set_specialist_config({'purpose': 'x_research', 'enabled': True, 'limits': {'max_turns': 3}, 'secret': 'discard'})
    assert calls[-1]['path'] == '/api/models/specialist_config'
    assert calls[-1]['payload'] == {'purpose': 'x_research', 'enabled': True, 'limits': {'max_turns': 3}}
    for enabled in (True, False):
        service.set_specialist_config({'purpose': 'x_research', 'enabled': enabled})
        assert calls[-1]['payload'] == {'purpose': 'x_research', 'enabled': enabled}
        assert 'limits' not in calls[-1]['payload']
    service.set_provider_key({'provider': 'deepseek', 'api_key': 'fixture-key'})
    assert calls[-1]['payload'] == {'provider': 'deepseek', 'api_key': 'fixture-key'}
    service.test_provider_key({'provider': 'deepseek', 'api_key': 'fixture-key'})
    assert calls[-1]['payload'] == {'provider': 'deepseek', 'api_key': 'fixture-key'}
    for call in calls:
        assert call['token'] == 'fixture-token'
        assert call['extra_headers']['X-Flops-Device-Id'] == 'fixture-device'


def test_grok_cloud_view_uses_parent_target_and_crypto_not_executor(monkeypatch):
    from python_core.client import srp_client
    monkeypatch.setattr(srp_client, 'get_cached_kconv', lambda cid: b'parent-key' if cid == 'parent/id' else None)
    monkeypatch.setattr(srp_client, 'fetch_transport_pubkey', lambda *a: 'test-public')
    monkeypatch.setattr(srp_client, 'wrap_kconv_for_wire', lambda key,pub: 'fixture-wrapped-parent')
    calls=[]
    monkeypatch.setattr(remote,'request_json',lambda **kw:calls.append(kw) or {'success':True,'messages':[], 'research_usage':{'cost_status':'unknown','cost_usd':None}})
    service=object.__new__(RuntimeService)
    service._load_session_or_raise=lambda:SimpleNamespace(server_base_url='https://mock.invalid',access_token='fixture-token',device_id='fixture-device')
    service.client_remote=remote.ClientRemote()
    service.get_conversation=Mock(side_effect=AssertionError('No ordinary conversation path'))
    response=service.get_subagent_view({'agent_type':'grok','conversation_id':'child-id','parent_conversation_id':'parent/id','before_round_index':2})
    assert response['research_usage']['cost_usd'] is None
    assert calls[-1]['path']=='/api/conversations/parent%2Fid/subagent_view'
    assert calls[-1]['payload']=={'target':'child-id','limit_rounds':1,'before_round_index':2,'k_conv_wire':'fixture-wrapped-parent'}
    with pytest.raises(Exception,match='parent_conversation_id'):
        service.get_subagent_view({'agent_type':'grok','conversation_id':'child-id'})


def test_grok_cold_parent_key_uses_metadata_only(monkeypatch):
    from python_core.client import srp_client
    cached = {}
    monkeypatch.setattr(srp_client, 'get_cached_kconv', lambda cid: cached.get(cid))
    service = object.__new__(RuntimeService)
    session = SimpleNamespace(server_base_url='https://mock.invalid', access_token='fixture', device_id='fixture')
    service._load_session_or_raise = lambda: session
    service.client_remote = Mock()
    service.client_remote.cloud_subagent_view.return_value = {'success': True, 'messages': []}
    def prime(parent):
        assert parent == 'fixture-parent'
        cached[parent] = b'fixture-authorized-parent'
    service.get_conversation_meta = Mock(side_effect=prime)
    service.get_conversation = Mock(side_effect=AssertionError('must not use ordinary child chat'))
    service.get_subagent_view({'agent_type': 'grok', 'conversation_id': 'fixture-child', 'parent_conversation_id': 'fixture-parent'})
    service.get_conversation_meta.assert_called_once_with('fixture-parent')
    args = service.client_remote.cloud_subagent_view.call_args.kwargs
    assert args['target'] == 'fixture-child'
    assert args['k_conv_bytes'] == b'fixture-authorized-parent'


def test_cloud_view_v2_projection_passes_through_without_field_loss(monkeypatch):
    event = {'event': 'hosted_tool', 'id': 'i', 'call_id': 'c', 'item_id': 'i', 'output_index': 0, 'arguments': {'query': 'fixture'}, 'result': {'result_count': 0}, 'sources': []}
    response = {'success': True, 'messages_full': [{'metadata': {'responses_display': [event]}}]}
    monkeypatch.setattr(remote, 'request_json', lambda **kw: response)
    session = SimpleNamespace(server_base_url='https://mock.invalid', access_token='fixture', device_id='fixture')
    actual = remote.ClientRemote().cloud_subagent_view(session=session, parent_id='parent', target='child')
    assert actual is response
    assert actual['messages_full'][0]['metadata']['responses_display'][0] == event
