"""Desktop snapshot transport uses physical source identity, with legacy omission."""
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from python_core.client.remote import ClientRemote
from python_core.shared.service.runtime_service import RuntimeService


@pytest.mark.parametrize('device_id', ['source-A', ''])
def test_snapshot_http_device_header(device_id):
    response = Mock()
    response.read.return_value = b'{"snapshot_id":"test-snapshot"}'
    context = Mock()
    context.__enter__ = Mock(return_value=response)
    context.__exit__ = Mock(return_value=False)
    with patch('python_core.client.remote.urllib.request.urlopen', return_value=context) as send:
        assert ClientRemote().upload_flowdoc_snapshot(
            base_url='https://flops.test', access_token='test-only', doc_id='test-document',
            snapshot_bytes=b'test-snapshot', device_id=device_id,
        ) == {'snapshot_id': 'test-snapshot'}
    request = send.call_args.args[0]
    assert request.get_header('X-flops-device-id') == (device_id or None)
    assert request.data == b'test-snapshot'


def test_runtime_snapshot_forwards_canonical_session_source():
    service = RuntimeService.__new__(RuntimeService)
    service._load_session_or_raise = lambda: SimpleNamespace(
        server_base_url='https://flops.test', access_token='test-only', device_id='source-A')
    service.client_remote = Mock()
    service.upload_flowdoc_snapshot('test-document', b'test-snapshot')
    assert service.client_remote.upload_flowdoc_snapshot.call_args.kwargs['device_id'] == 'source-A'


@pytest.mark.parametrize('method', ['skill_registry_install_to_executor', 'skill_registry_uninstall_from_executor'])
def test_skill_mutations_keep_origin_separate_from_target(method):
    with patch('python_core.client.remote.request_json', return_value={}) as send:
        getattr(ClientRemote(), method)(base_url='https://flops.test', access_token='test-only',
            device_id='source-A', payload={'device_id': 'target-B'})
    assert send.call_args.kwargs['extra_headers']['X-Flops-Device-Id'] == 'source-A'
    assert send.call_args.kwargs['payload']['device_id'] == 'target-B'
