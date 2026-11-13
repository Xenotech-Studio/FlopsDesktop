"""Bounded protocol frames and non-sensitive reader failure diagnostics."""
from concurrent.futures import Future
import io
import json
import threading
from types import SimpleNamespace

import pytest

from python_core.executor.codex_app_server import AppServer, ProtocolError


def reader(raw, callback=lambda *args: None, limit=None):
    rpc = AppServer.__new__(AppServer)
    rpc.proc = SimpleNamespace(stdout=io.BytesIO(raw))
    rpc.lock = threading.RLock()
    future = Future()
    rpc.pending = {2: future}
    rpc.on_event = callback
    if limit is not None:
        rpc.MAX_FRAME_BYTES = limit
    rpc._read()
    return future


def test_resume_frame_larger_than_four_mib():
    data = {'id': 2, 'result': {'thread': {'id': 'independent', 'turns': [],
        'history': 'x' * (5 * 1024 * 1024)}}}
    assert reader(json.dumps(data).encode() + b'\n').result() == data


@pytest.mark.parametrize('raw,limit,code', [
    (b'', None, 'codex_connection_closed'),
    (b'{bad json\n', None, 'codex_invalid_frame'),
    (b'x' * 1025, 1024, 'codex_frame_too_large'),
])
def test_reader_preserves_failure_cause(raw, limit, code):
    with pytest.raises(ProtocolError) as caught:
        reader(raw, limit=limit).result()
    assert caught.value.code == code
    assert caught.value.sent
    assert caught.value.rpc_id == 2


def test_callback_failure_is_not_eof_or_payload_disclosure():
    def callback(method, params):
        if method != 'connection/closed':
            raise ValueError('sensitive payload')
    with pytest.raises(ProtocolError) as caught:
        reader(b'{"method":"item/completed","params":{}}\n', callback).result()
    assert caught.value.code == 'codex_reader_error'
    assert 'ValueError' in str(caught.value)
    assert 'sensitive' not in str(caught.value)
