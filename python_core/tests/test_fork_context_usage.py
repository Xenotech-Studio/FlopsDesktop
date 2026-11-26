"""Preview must match the GET already being delivered to the renderer."""
import copy
from types import SimpleNamespace
from unittest.mock import Mock
import pytest
from python_core.shared.service.runtime_service import RuntimeService


@pytest.mark.parametrize('change', [None, 'conversation_id', 'model_id', 'message_count', 'last_message_id', 'summary_id', 'history_revision'])
def test_preview_accepts_only_matching_identity_model_and_history(change):
    service = RuntimeService.__new__(RuntimeService)
    service.client_remote = Mock()
    service._resolve_kconv_for_conv = Mock(return_value=None)
    service._resolve_kagent_for_conv = Mock(return_value=b'a' * 32)
    session = SimpleNamespace(server_base_url='http://fixture', access_token='fixture', device_id='fixture')
    boundary = dict(message_count=10, last_message_id='tail', summary_id='summary', history_revision=2)
    conv = dict(id='child', forked_from='parent', message_count=10, history_revision=2,
                active_context_summary_id='summary', context_usage=dict(model_id='model', history_boundary=boundary, current_tokens=None))
    preview = dict(conversation_id='child', model_id='model', history_boundary=copy.deepcopy(boundary), current_tokens=123)
    if change in ('conversation_id', 'model_id'):
        preview[change] = 'other'
    elif change:
        preview['history_boundary'][change] = 'changed'
    service.client_remote.preview_fork_context_usage.return_value = {'context_usage': preview}
    service._refresh_fork_context_usage(session, 'child', conv)
    assert conv['context_usage']['current_tokens'] == (None if change else 123)


@pytest.mark.parametrize('field,value', [('active_chat_v2_run_id', 'running'), ('forked_from', None)])
def test_no_preview_during_run_or_for_nonfork(field, value):
    service = RuntimeService.__new__(RuntimeService)
    service.client_remote = Mock()
    service._refresh_fork_context_usage(None, 'child', {'forked_from': 'parent', field: value})
    service.client_remote.preview_fork_context_usage.assert_not_called()


def test_new_selected_model_can_replace_invalid_old_model_snapshot():
    service = RuntimeService.__new__(RuntimeService)
    service.client_remote = Mock()
    service._resolve_kconv_for_conv = Mock(return_value=None)
    service._resolve_kagent_for_conv = Mock(return_value=None)
    session = SimpleNamespace(server_base_url='http://fixture', access_token='fixture', device_id='fixture')
    boundary = dict(message_count=10, last_message_id='tail', summary_id='', history_revision=0)
    conv = dict(forked_from='parent', message_count=10,
                context_usage=dict(model_id='old', selected_model_id='current', current_tokens=None, history_boundary=boundary))
    preview = dict(conversation_id='child', model_id='current', history_boundary=boundary, current_tokens=123)
    service.client_remote.preview_fork_context_usage.return_value = {'context_usage': preview}
    service._refresh_fork_context_usage(session, 'child', conv)
    assert conv['context_usage']['current_tokens'] == 123
    service.client_remote.preview_fork_context_usage.side_effect = RuntimeError('old server/offline')
    conv['context_usage'] = {'current_tokens': None}
    service._refresh_fork_context_usage(session, 'child', conv)
    assert conv['context_usage']['current_tokens'] is None
