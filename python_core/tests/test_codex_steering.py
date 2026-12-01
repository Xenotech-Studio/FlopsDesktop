"""Native delivery, ownership and turn races without a model or service process."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import threading
from types import SimpleNamespace

import pytest

from python_core.executor.codex_app_server import ProtocolError, Rejected
from python_core.executor.codex_sessions import CodexSessions


class Registry:
    def __init__(self):
        self.rows, self.events = {}, []

    def list_tasks(self, **kw):
        return [r for r in self.rows.values() if r.get('status') == 'running']

    def register_managed(self, task_id, extra, **kw):
        self.rows[task_id] = {**kw, **extra, 'status': 'running'}
        self.events.append(('started', task_id, extra))

    def complete_managed(self, task_id, fields, exit_code):
        self.rows[task_id].update(fields, status='exited')
        self.events.append(('finished', task_id, fields))
        return True


class FakeRPC:
    instances = []

    def __init__(self, exe, cwd, event):
        self.event, self.calls, self.mode = event, [], ''
        self.sid, self.active, self.count, self.exit = 'thread-test', '', 0, None
        self.pid = 2147483600
        self.proc = SimpleNamespace(poll=lambda: self.exit)
        self.instances.append(self)

    def call(self, method, params, *, timeout=None):
        self.calls.append((method, dict(params)))
        rid = len(self.calls)
        if method.startswith('thread/'):
            self.sid = params.get('threadId', self.sid)
            return {'thread': {'id': self.sid, 'turns': []}, 'model': 'catalog-model'}, rid
        if method == 'turn/interrupt':
            self.finish('interrupted')
            return {}, rid
        if method == 'turn/steer' and self.mode == 'end-before-steer':
            self.finish()
            self.mode = ''
            raise Rejected({'code': -32600, 'message': 'no active turn to steer'}, rid)
        if method == 'turn/steer' and self.mode == 'mismatch':
            raise Rejected({'code': -32600, 'message': 'expectedTurnId mismatch'}, rid)
        if method == 'turn/start':
            self.count += 1
            self.active = f'turn-{self.count}'
            self.event('turn/started', {'threadId': self.sid, 'turn': {'id': self.active, 'status': 'inProgress'}})
        tid = self.active
        if self.mode == 'timeout':
            raise ProtocolError('codex_delivery_unknown', 'timed out', sent=True, rpc_id=rid)
        self.user(params['clientUserMessageId'], tid)
        if self.mode == 'finish-before-ack':
            self.finish()
        if self.mode == 'seen-but-no-ack':
            raise ProtocolError('codex_delivery_unknown', 'timed out', sent=True, rpc_id=rid)
        return ({'turnId': tid} if method == 'turn/steer' else {'turn': {'id': tid}}), rid

    def user(self, mid, tid=None):
        self.event('item/completed', {'threadId': self.sid, 'turnId': tid or self.active,
            'item': {'id': 'native-' + mid, 'type': 'userMessage', 'clientId': mid}})

    def finish(self, status='completed'):
        tid = self.active
        assert tid
        self.event('item/completed', {'threadId': self.sid, 'turnId': tid,
            'item': {'id': 'reply-'+tid, 'type': 'agentMessage', 'text': 'saw appended message'}})
        self.event('turn/completed', {'threadId': self.sid, 'turn': {'id': tid, 'status': status}})
        self.active = ''

    def close_idle(self):
        assert not self.active
        self.exit = 0


@pytest.fixture
def setup(tmp_path, monkeypatch):
    FakeRPC.instances = []
    registry = Registry()
    manager = CodexSessions('fake', registry, tmp_path/'state', factory=FakeRPC, probe=lambda _: {}, idle_seconds=1000)
    def run(mid, sid='', prompt='test', background=True, track='notify', **kw):
        return manager.run({'prompt': prompt, 'message_id': mid, 'resume_session_id': sid,
            'background': background, '_subagent_track': track, **kw},
            {'user_id': 'test-user', 'device_id': 'test-device', 'conversation_id': 'test-parent'},
            task_id='task-'+mid, cwd=str(tmp_path))
    yield manager, registry, run
    for rpc in FakeRPC.instances:
        if rpc.active:
            rpc.finish()
    manager.close_idle()


def test_start_steer_continue_and_stable_writer(setup):
    manager, registry, run = setup
    first = run('first')
    second = run('second', first['session_id'])
    assert second['delivery']['status'] == 'accepted'
    assert second['delivery']['method'] == 'turn/steer'
    assert second['execution_status'] == 'running'
    assert second['turn_id'] == first['turn_id']
    assert second['delivery']['native_item_id'] == 'native-' + second['delivery']['client_user_message_id']
    rpc = FakeRPC.instances[0]
    rpc.finish()
    third = run('third', first['session_id'])
    assert third['delivery']['method'] == 'turn/start'
    assert third['turn_id'] != first['turn_id']
    assert third['turn_sequence'] > first['turn_sequence']
    rpc.finish()
    assert len(FakeRPC.instances) == 1
    assert len([e for e in registry.events if e[0] == 'finished']) == 3
    assert all(m != 'turn/interrupt' for m, _ in rpc.calls)
    assert registry.rows['task-second']['stdout'] == 'saw appended message'


def test_concurrent_duplicate_exactly_one_native_submission(setup):
    _, registry, run = setup
    first = run('first')
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: run('same', first['session_id']), range(12)))
    assert len([x for x in results if not x.get('deduplicated')]) == 1
    assert len([c for c in FakeRPC.instances[0].calls if c[0] == 'turn/steer']) == 1
    assert len(registry.rows) == 2
    conflict = run('same', first['session_id'], prompt='different')
    assert conflict['error_code'] == 'message_id_conflict'
    FakeRPC.instances[0].finish()
    assert run('same', first['session_id'])['execution_status'] == 'completed'


def test_sync_wait_releases_submission_lock_for_steer(setup):
    manager, _, run = setup
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(run, 'sync', background=False, track='sync')
        # Wait for the actual fake native submission, without depending on sleep.
        ready = threading.Event()
        for _ in range(200):
            if manager.owners and next(iter(manager.owners.values())).active:
                ready.set(); break
            ready.wait(.01)
        assert ready.is_set() and not future.done()
        steer = run('steer', 'thread-test')
        assert steer['delivery']['method'] == 'turn/steer'
        FakeRPC.instances[0].finish()
        assert future.result(timeout=2)['execution_status'] == 'completed'


def test_turn_ends_between_snapshot_and_native_steer(setup):
    _, registry, run = setup
    first = run('first')
    rpc = FakeRPC.instances[0]; rpc.mode = 'end-before-steer'
    second = run('second', first['session_id'])
    assert second['delivery']['method'] == 'turn/start'
    assert second['delivery']['rejected_steer_rpc_id']
    assert second['turn_id'] != first['turn_id']
    assert [m for m, _ in rpc.calls][-2:] == ['turn/steer', 'turn/start']
    assert registry.rows['task-first']['execution_status'] == 'completed'
    assert registry.rows['task-second']['status'] == 'running'


def test_mismatched_turn_is_never_retried(setup):
    _, _, run = setup
    first = run('first'); rpc = FakeRPC.instances[0]; rpc.mode = 'mismatch'
    result = run('second', first['session_id'])
    assert result['delivery']['status'] == 'not_delivered'
    assert run('second', first['session_id'])['deduplicated']
    assert [m for m, _ in rpc.calls].count('turn/start') == 1


def test_completed_before_ack_is_finalized_exactly_once(setup):
    _, registry, run = setup
    first = run('first'); rpc = FakeRPC.instances[0]; rpc.mode = 'finish-before-ack'
    second = run('second', first['session_id'])
    assert second['delivery']['status'] == 'accepted'
    assert second['execution_status'] == 'completed'
    assert len([e for e in registry.events if e[0] == 'finished']) == 2
    assert run('second', first['session_id'])['deduplicated']


@pytest.mark.parametrize('seen', [False, True])
def test_lost_ack_and_native_item_reconciliation_without_resend(setup, seen):
    _, registry, run = setup
    first = run('first'); rpc = FakeRPC.instances[0]
    rpc.mode = 'seen-but-no-ack' if seen else 'timeout'
    second = run('second', first['session_id'])
    assert second['delivery']['status'] == ('accepted' if seen else 'unknown')
    n = len(rpc.calls)
    assert run('second', first['session_id'])['delivery']['status'] == second['delivery']['status']
    assert len(rpc.calls) == n
    if not seen:
        rpc.user(second['delivery']['client_user_message_id'])
    assert run('second', first['session_id'])['delivery']['status'] == 'accepted'
    assert len(rpc.calls) == n
    rpc.finish()
    assert registry.rows['task-second']['execution_status'] == 'completed'


def test_legacy_exec_is_not_attached_even_force(setup):
    _, registry, run = setup
    registry.rows['old'] = {'status': 'running', 'session_id': 'old-exec'}
    result = run('new', 'old-exec', force=True)
    assert result['error_code'] == 'legacy_exec_session_not_steerable'
    assert result['delivery']['status'] == 'not_delivered'
    assert not FakeRPC.instances


def test_old_protocol_has_accurate_reason_and_no_writer(setup):
    manager, _, run = setup
    def old(_):
        raise ProtocolError('codex_protocol_unsupported', 'Installed Codex lacks guarded turn/steer')
    manager.probe = old
    result = run('first')
    assert result['error_code'] == 'codex_protocol_unsupported'
    assert result['delivery']['status'] == 'not_delivered'
    assert not FakeRPC.instances


def test_controller_connection_loss_is_failure_no_restart(setup):
    _, registry, run = setup
    first = run('first'); rpc = FakeRPC.instances[0]
    rpc.event('connection/closed', {}); rpc.active = ''; rpc.exit = 1
    assert registry.rows['task-first']['execution_status'] == 'failed'
    result = run('second', first['session_id'])
    assert result['error_code'] == 'codex_controller_offline'
    assert len(FakeRPC.instances) == 1


def test_index_failure_does_not_erase_delivery(setup, monkeypatch):
    from python_core.executor import codex_cli
    monkeypatch.setattr(codex_cli, 'persist_codex_session', lambda *a: (_ for _ in ()).throw(OSError('read only')))
    _, _, run = setup
    result = run('first')
    assert result['delivery']['status'] == 'accepted'
    assert 'warning' in result


def test_model_overrides_only_between_turns(setup):
    _, _, run = setup
    first = run('first', model='auto')
    assert run('bad', first['session_id'], model='new')['error_code'] == 'codex_steer_overrides_unsupported'
    assert len(FakeRPC.instances[0].calls) == 2
    FakeRPC.instances[0].finish()
    assert run('good', first['session_id'], model='new')['model'] == 'new'


def test_durable_replay_and_single_controller_lock(setup):
    manager, _, run = setup
    with pytest.raises(ProtocolError, match='Another Flops controller'):
        CodexSessions('fake', Registry(), manager.root, factory=FakeRPC, probe=lambda _: {})
    first = run('first'); FakeRPC.instances[0].finish()
    # The durable receipt contains the entire result, not only a queued prompt.
    receipt = next(s for s in manager.ledger.all('message:') if s['message_id'] == 'first')
    assert receipt['completed_result']['turn_id'] == first['turn_id']
    assert receipt['completion_persisted']


def test_terminal_outbox_written_while_offline_and_storage_failure_retry(tmp_path, monkeypatch):
    from python_core.executor.bg_task_registry import BgTaskRegistry
    from python_core.executor import result_outbox
    outbox = result_outbox.ResultOutbox(tmp_path/'outbox.sqlite')
    monkeypatch.setattr(result_outbox, 'get_outbox', lambda: outbox)
    registry = BgTaskRegistry()
    try:
        registry.register_managed(task_id='test-managed', pid=2147483600, cancel=lambda: None,
            cwd=str(tmp_path), conversation_id='test-parent', user_id='test-user', device_id='test-device',
            extra={'codex_control': True, 'subagent_kind': 'codex', 'subagent_track': 'notify',
                   'session_id': 'test-thread', 'turn_id': 'turn-1', 'turn_sequence': 1})
        original_put = outbox.put
        monkeypatch.setattr(outbox, 'put', lambda *a: (_ for _ in ()).throw(OSError('disk unavailable')))
        fields = {'execution_status': 'completed', 'agent_ok': True, 'message_ids': ['first', 'second']}
        assert not registry.complete_managed('test-managed', fields, 0)
        monkeypatch.setattr(outbox, 'put', original_put)
        assert registry.complete_managed('test-managed', fields, 0)
        pending = list(outbox.iter_pending())
        assert len(pending) == 1
        assert pending[0][1]['turn_id'] == 'turn-1'
        assert pending[0][1]['message_ids'] == ['first', 'second']
    finally:
        registry._shutdown_event.set()
        outbox.close()


def test_agy_terminal_outbox_written_while_offline(tmp_path, monkeypatch):
    """AGY recovery has no live child watcher, so its unknown terminal event
    must reach the same durable outbox before a WS sender exists."""
    from python_core.executor.bg_task_registry import BgTaskRegistry
    from python_core.executor import result_outbox
    outbox = result_outbox.ResultOutbox(tmp_path / 'outbox.sqlite')
    monkeypatch.setattr(result_outbox, 'get_outbox', lambda: outbox)
    registry = BgTaskRegistry()
    try:
        registry.register_managed(task_id='agy-recovered', pid=0, cancel=lambda: None,
            cwd=str(tmp_path), conversation_id='test-parent', user_id='test-user', device_id='test-device',
            emit_started=False,
            extra={'agy_control': True, 'subagent_kind': 'agy', 'subagent_track': 'notify', 'session_id': 's1'})
        assert registry.complete_managed('agy-recovered', {
            'agy_control': True, 'execution_status': 'unknown', 'agent_ok': False,
            'delivery': {'status': 'unknown', 'recovery': 'controller_restarted'},
            'terminal_error': {'code': 'agy_controller_restarted'},
        }, 1)
        pending = list(outbox.iter_pending())
        assert [key for key, _ in pending] == ['agy-recovered|finished']
        payload = pending[0][1]
        assert payload['execution_status'] == 'unknown'
        assert payload['terminal_error']['code'] == 'agy_controller_restarted'
    finally:
        registry.shutdown()
        outbox.close()


def test_unnegotiated_exec_cannot_attach_native_owner(setup, monkeypatch, tmp_path):
    from python_core.shared.service.runtime_service import RuntimeService
    from python_core.executor import codex_cli
    manager, _, run = setup
    result = run('first')
    service = RuntimeService(SimpleNamespace(_file=tmp_path / 'session.json'), None)
    service._codex_sessions = manager
    monkeypatch.setattr(codex_cli, 'resolve_codex_cli', lambda: pytest.fail('must not launch exec'))
    refused = service.run_codex_agent({'resume_session_id': result['session_id'], 'prompt': 'old caller'})
    assert refused['error_code'] == 'codex_native_protocol_required'
    assert refused['delivery']['status'] == 'not_delivered'


def test_schema_negotiation_reports_missing_fields(tmp_path, monkeypatch):
    from python_core.executor import codex_app_server
    def launch(argv, *args):
        folder = Path(argv[-1]); (folder/'v2').mkdir()
        (folder/'v2/TurnSteerParams.json').write_text(json.dumps({'required': ['threadId','expectedTurnId','input'],
            'properties': {}}))
        return SimpleNamespace(communicate=lambda **k: (b'',b''), returncode=0), None
    monkeypatch.setattr(codex_app_server, 'launch_pipes', launch)
    with pytest.raises(ProtocolError, match='clientUserMessageId') as err:
        codex_app_server._probe('test-schema-binary', 1)
    assert err.value.code == 'codex_protocol_unsupported'


def test_durable_replay_after_restart_and_stale_writer_refusal(tmp_path, monkeypatch):
    from python_core.executor import bg_task_registry
    first_registry = Registry()
    first = CodexSessions('fake', first_registry, tmp_path/'state', factory=FakeRPC, probe=lambda _: {})
    context = {'user_id': 'test-user', 'conversation_id': 'test-parent'}
    payload = {'prompt': 'test', 'message_id': 'durable', 'background': True, '_subagent_track': 'none'}
    result = first.run(payload, context, task_id='task-durable', cwd=str(tmp_path))
    owner = first.owners[result['session_id']]
    owner.rpc.finish()
    first.close_idle()
    count = len(FakeRPC.instances)
    second = CodexSessions('fake', Registry(), tmp_path/'state', factory=FakeRPC, probe=lambda _: {})
    try:
        replay = second.run(payload, context, task_id='task-replayed', cwd=str(tmp_path))
        assert replay['deduplicated'] and replay['execution_status'] == 'completed'
        assert len(FakeRPC.instances) == count
        saved = second.ledger.get('session:'+result['session_id'])
        second.ledger.put('session:'+result['session_id'], {**saved, 'writer_pid': 123})
        monkeypatch.setattr(bg_task_registry, '_pid_alive', lambda pid: True)
        refused = second.run({**payload, 'message_id':'new', 'resume_session_id':result['session_id']},
            context, task_id='new-task', cwd=str(tmp_path))
        assert refused['error_code'] == 'codex_owner_unreachable'
        assert len(FakeRPC.instances) == count
    finally:
        second.close_idle()


def test_unknown_survives_restart_and_is_never_resubmitted(tmp_path):
    # Crash-boundary fixture: durable pre-send record, no process running in test.
    from python_core.executor.codex_sessions import fingerprint
    from python_core.executor.codex_ledger import Ledger
    context = {'user_id': 'test-user', 'conversation_id': 'test-parent'}
    payload = {'prompt': 'test', 'message_id': 'uncertain', 'resume_session_id': 'test-thread', 'background': True,
               '_subagent_track': 'none'}
    key = 'message:'+fingerprint(['test-user','test-parent','test-thread','uncertain'])
    ledger = Ledger(tmp_path/'state')
    ledger.put(key, {'fingerprint': fingerprint({'prompt':'test','cwd':str(tmp_path),'model':'','track':'none','timeout_seconds':None,'stream_idle_timeout_seconds':None}),
        'status':'unknown', 'message_id':'uncertain', 'session_id':'test-thread', 'delivery':{'status':'unknown','rpc_request_id':4}})
    ledger.close()
    count = len(FakeRPC.instances)
    manager = CodexSessions('fake', Registry(), tmp_path/'state', factory=FakeRPC, probe=lambda _: {})
    try:
        result = manager.run(payload, context, task_id='new-task', cwd=str(tmp_path))
        assert result['deduplicated'] and result['delivery']['status'] == 'unknown'
        refused = manager.run({**payload, 'message_id':'different'}, context, task_id='other-task', cwd=str(tmp_path))
        assert refused['error_code'] == 'codex_session_outcome_unknown'
        assert len(FakeRPC.instances) == count
    finally:
        manager.close_idle()


def test_invalid_timeout_is_rejected_before_native_submission(setup):
    _, _, run = setup
    result = run('invalid', timeout_seconds='not-a-number')
    assert result['error_code'] == 'invalid_timeout'
    assert result['delivery']['status'] == 'not_delivered'
    assert not FakeRPC.instances


def test_runtime_recovers_terminal_notifications_before_next_tool(tmp_path, monkeypatch):
    from python_core.shared.service import runtime_service
    registry = Registry()
    manager = CodexSessions('fake', registry, tmp_path/'state', factory=FakeRPC, probe=lambda _: {})
    context = {'user_id': 'test-user', 'conversation_id': 'test-parent', 'device_id':'test-device'}
    result = manager.run({'prompt':'test', 'message_id':'recovery', 'background':True, '_subagent_track':'notify'},
        context, task_id='test-recovery', cwd=str(tmp_path))
    manager.owners[result['session_id']].rpc.finish()
    receipt = manager.ledger.all('message:')[0]
    receipt['completion_persisted'] = False  # crash immediately before outbox commit
    manager.ledger.put(receipt['key'], receipt)
    manager.close_idle()
    recovered = Registry()
    monkeypatch.setenv('FLOPS_CODEX_STATE_DIR', str(tmp_path/'state'))
    monkeypatch.setattr(runtime_service, 'get_bg_task_registry', lambda: recovered)
    service = runtime_service.RuntimeService(SimpleNamespace(_file=tmp_path/'session.json', load=lambda:SimpleNamespace(user_id='test-user')), None)
    count = len(FakeRPC.instances)
    restored = service._codex_controller('unused', recover_only=True)
    try:
        assert len(FakeRPC.instances) == count and not restored.owners
        assert recovered.rows['test-recovery']['execution_status'] == 'completed'
        assert restored.ledger.get(receipt['key'])['completion_persisted']
    finally:
        restored.close_idle()


def test_sync_lost_ack_still_waits_after_native_delivery_is_proven(setup):
    _, registry, run = setup
    first = run('first')
    rpc = FakeRPC.instances[0]
    rpc.mode = 'seen-but-no-ack'
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(run, 'sync', first['session_id'], background=False, track='sync')
        ready = threading.Event()
        for _ in range(200):
            if any(method == 'turn/steer' for method, params in rpc.calls):
                ready.set(); break
            ready.wait(.01)
        assert ready.is_set() and not future.done()
        rpc.mode = ''
        extra = run('extra', first['session_id'])
        assert extra['delivery']['status'] == 'accepted'
        rpc.finish()
        result = future.result(timeout=2)
        assert result['delivery']['status'] == 'accepted'
        assert result['execution_status'] == 'completed'


@pytest.mark.parametrize('options,total,idle', [
    ({}, 0, 86400),
    ({'timeout_seconds': None, 'stream_idle_timeout_seconds': None}, 0, 86400),
    ({'timeout_seconds': '', 'stream_idle_timeout_seconds': ' '}, 0, 86400),
    ({'timeout_seconds': 0, 'stream_idle_timeout_seconds': 0}, 0, 86400),
    ({'timeout_seconds': 120, 'stream_idle_timeout_seconds': 3600}, 120, 3600),
    ({'timeout_seconds': 90000, 'stream_idle_timeout_seconds': 90000}, 86400, 86400),
])
def test_optional_timeouts_deliver_start_busy_steer_and_idle_continue(setup, options, total, idle):
    manager, registry, run = setup
    first = run('optional-start', **options)
    assert first['delivery']['status'] == 'accepted'
    busy = run('optional-busy', first['session_id'], **options)
    assert busy['delivery']['method'] == 'turn/steer'
    rpc = FakeRPC.instances[0]
    rpc.finish()
    continued = run('optional-idle', first['session_id'], **options)
    assert continued['delivery']['method'] == 'turn/start'
    rpc.finish()
    for result in (first, busy, continued):
        assert result['delivery']['status'] == 'accepted'
        assert result['delivery']['native_item_id']
        assert registry.rows[result['task_id']]['execution_status'] == 'completed'
    for sub in manager.ledger.all('message:'):
        assert sub['payload']['timeout_seconds'] == total
        assert sub['payload']['stream_idle_timeout_seconds'] == idle


@pytest.mark.parametrize('field', ['timeout_seconds', 'stream_idle_timeout_seconds'])
@pytest.mark.parametrize('value', [-1, float('nan'), float('inf'), 'not-a-number', []])
@pytest.mark.parametrize('phase', ['start', 'busy', 'idle'])
def test_invalid_timeouts_never_submit(setup, field, value, phase):
    _, _, run = setup
    sid = ''
    if phase != 'start':
        sid = run('seed')['session_id']
        if phase == 'idle':
            FakeRPC.instances[0].finish()
    before = sum(len(rpc.calls) for rpc in FakeRPC.instances)
    result = run('invalid', sid, **{field: value})
    assert result['error_code'] == 'invalid_timeout'
    assert field in result['error']
    assert result['delivery']['status'] == 'not_delivered'
    assert sum(len(rpc.calls) for rpc in FakeRPC.instances) == before


@pytest.mark.parametrize('total,elapsed,last_output,interrupted', [
    (0, 90000, 0, False), (None, 90000, 0, False),
    (120, 121, 0, True), (0, 100, 61, True),
])
def test_monitor_total_zero_and_independent_idle(setup, monkeypatch, total, elapsed, last_output, interrupted):
    import time
    manager, _, run = setup
    # Stop only this test manager's monitor; run exactly one deterministic tick.
    manager.stopped.set()
    manager.monitor.join(timeout=3)
    result = run('monitor', timeout_seconds=total, stream_idle_timeout_seconds=60)
    owner = manager.owners[result['session_id']]
    turn = owner.turn(result['turn_id'])
    now = time.monotonic()
    turn['started'], turn['last_output'] = now - elapsed, now - last_output
    ticks = iter([False, True])
    monkeypatch.setattr(manager.stopped, 'wait', lambda _: next(ticks))
    manager._monitor()
    assert any(method == 'turn/interrupt' for method, _ in owner.rpc.calls) is interrupted


@pytest.mark.parametrize('error', [
    ProtocolError('codex_connection_closed', 'resume EOF', sent=True, rpc_id=2),
    ProtocolError('codex_frame_too_large', 'resume frame limit', sent=True, rpc_id=2),
    ValueError('invalid resume response'),
])
def test_preparation_failure_is_retryable_without_replaying_input(setup, error):
    manager, registry, run = setup
    class BrokenResume(FakeRPC):
        def call(self, method, params):
            self.calls.append((method, params))
            raise error
    manager.factory = BrokenResume
    failed = run('prepare', 'existing')
    assert failed['delivery']['status'] == 'not_delivered'
    receipt = manager.ledger.all('message:')[0]
    assert receipt['status'] == 'not_delivered'
    assert receipt['phase'] == 'preparation'
    assert all(not method.startswith('turn/') for method, _ in FakeRPC.instances[-1].calls)
    assert run('prepare', 'existing', prompt='changed')['error_code'] == 'message_id_conflict'
    manager.factory = FakeRPC
    result = run('prepare', 'existing')
    assert result['delivery']['status'] == 'accepted'
    repeat = run('prepare', 'existing')
    assert repeat['deduplicated']
    assert sum(m == 'turn/start' for m, _ in FakeRPC.instances[-1].calls) == 1


def test_legacy_preparing_is_not_automatically_retried(setup):
    manager, registry, run = setup
    from python_core.executor.codex_sessions import fingerprint
    key = 'message:' + fingerprint(['test-user', 'test-parent', 'existing', 'legacy'])
    fp = fingerprint({'prompt': 'test', 'cwd': str(manager.root.parent), 'model': '',
        'track': 'notify', 'timeout_seconds': None, 'stream_idle_timeout_seconds': None})
    manager.ledger.put(key, {'fingerprint': fp, 'status': 'preparing', 'session_id': 'existing'})
    assert run('legacy', 'existing')['deduplicated']
    assert not FakeRPC.instances


def test_failed_resume_retains_live_writer_guard(setup, monkeypatch):
    manager, registry, run = setup
    class LiveAfterEOF(FakeRPC):
        def call(self, method, params):
            raise ProtocolError('codex_connection_closed', 'EOF', sent=True, rpc_id=2)
        def close_idle(self):
            pass
    manager.factory = LiveAfterEOF
    assert run('prepare', 'existing')['delivery']['status'] == 'not_delivered'
    from python_core.executor import bg_task_registry
    monkeypatch.setattr(bg_task_registry, '_pid_alive', lambda pid: True)
    assert run('prepare', 'existing')['error_code'] == 'codex_owner_unreachable'
    assert len(FakeRPC.instances) == 1


def test_initialize_failure_is_preparation_not_input(setup):
    manager, registry, run = setup
    def broken_factory(*args):
        raise ProtocolError('codex_connection_closed', 'initialize EOF', sent=True, rpc_id=1)
    manager.factory = broken_factory
    result = run('init', 'existing')
    assert result['delivery'] == {'status': 'not_delivered', 'rpc_request_id': 1, 'phase': 'preparation'}
    manager.factory = FakeRPC
    assert run('init', 'existing')['delivery']['status'] == 'accepted'


def test_versioned_preparing_can_recover_after_controller_restart(setup):
    manager, registry, run = setup
    def broken_factory(*args):
        raise ProtocolError('codex_connection_closed', 'initialize EOF', sent=True, rpc_id=1)
    manager.factory = broken_factory
    run('crash', 'existing')
    receipt = manager.ledger.all('message:')[0]
    receipt['status'] = 'preparing'  # crash before catch persisted the result
    key = next(manager.ledger.db.execute('SELECT key FROM records WHERE key LIKE "message:%"'))[0]
    manager.ledger.put(key, receipt)
    manager.close_idle()
    restored = CodexSessions('fake', registry, manager.root, factory=FakeRPC, probe=lambda _: {})
    try:
        result = restored.run({'prompt':'test', 'message_id':'crash', 'resume_session_id':'existing',
            'background':True, '_subagent_track':'notify'},
            {'user_id':'test-user','device_id':'test-device','conversation_id':'test-parent'},
            task_id='task-crash', cwd=str(manager.root.parent))
        assert result['delivery']['status'] == 'accepted'
        FakeRPC.instances[-1].finish()
    finally:
        restored.close_idle()
    # Fixture owns the original manager; its ledger has already been closed.
    manager.close_idle = lambda: None


# Run the writer in a separate process so SQLite must recover from an abrupt
# exit with open handles, without close_idle or Python finalizers.
_CRASH_WRITER = """
import os
from pathlib import Path
import sys
import threading

from python_core.executor import result_outbox
from python_core.executor.bg_task_registry import BgTaskRegistry
from python_core.executor.codex_app_server import ProtocolError
from python_core.executor.codex_sessions import CodexSessions
from python_core.tests.test_codex_steering import FakeRPC

root, boundary = Path(sys.argv[1]), sys.argv[2]
outbox = result_outbox.ResultOutbox(root / 'outbox.sqlite')
result_outbox.get_outbox = lambda: outbox
quota_entered = threading.Event()

class RPC(FakeRPC):
    def call(self, method, params, timeout=None):
        if method == 'account/rateLimits/read':
            if boundary == 'before_outbox':
                raise ProtocolError('codex_delivery_unknown', 'Synthetic quota timeout', is_timeout=True)
            quota_entered.set()
            threading.Event().wait()
        return super().call(method, params)

manager = CodexSessions('fake', BgTaskRegistry(), root / 'state', factory=RPC,
                        probe=lambda _: {'account_rate_limits_read': boundary != 'before_native_commit'})
context = {'user_id': 'test-user', 'conversation_id': 'test-parent'}
first = manager.run({'prompt': 'synthetic', 'message_id': 'first', 'background': True},
                    context, task_id='task-first', cwd=str(root))
second = manager.run({'prompt': 'synthetic', 'message_id': 'steered', 'background': True,
                      'resume_session_id': first['session_id']}, context,
                     task_id='task-steered', cwd=str(root))
assert first['turn_id'] == second['turn_id'] and second['delivery']['status'] == 'accepted'
if boundary == 'before_native_commit':
    manager.ledger.db.set_trace_callback(lambda sql: os._exit(79) if sql == 'COMMIT' else None)
elif boundary == 'before_outbox':
    original_put = outbox.put
    def put(key, payload):
        if key.endswith('|finished'):
            os._exit(79)
        return original_put(key, payload)
    outbox.put = put
RPC.instances[-1].finish()
if boundary == 'quota':
    assert quota_entered.wait(3)
    os._exit(79)
if boundary == 'before_outbox':
    threading.Event().wait(3)
raise AssertionError('fault was not reached')
"""


@pytest.mark.parametrize('boundary', ['before_native_commit', 'quota', 'before_outbox'])
def test_native_terminal_crash_boundaries(tmp_path, monkeypatch, boundary):
    import os
    import subprocess
    import sys

    from python_core.executor import result_outbox
    from python_core.executor.bg_task_registry import BgTaskRegistry

    repo = Path(__file__).resolve().parents[2]
    env = {**os.environ, 'CODEX_HOME': str(tmp_path / 'codex')}
    child = subprocess.run([sys.executable, '-c', _CRASH_WRITER, str(tmp_path), boundary],
                           cwd=repo, env=env, capture_output=True, text=True, timeout=15)
    assert child.returncode == 79, child.stderr

    outbox = result_outbox.ResultOutbox(tmp_path / 'outbox.sqlite')
    monkeypatch.setattr(result_outbox, 'get_outbox', lambda: outbox)
    for key, _ in outbox.iter_pending():
        assert not key.endswith('|finished')
    registry = BgTaskRegistry()

    def unexpected_writer(*args):
        pytest.fail('restart or duplicate attempted to open a native writer')

    restored = CodexSessions('fake', registry, tmp_path / 'state', factory=unexpected_writer,
                             probe=lambda _: {})
    try:
        context = {'user_id': 'test-user', 'conversation_id': 'test-parent'}
        duplicate = restored.run({'prompt': 'synthetic', 'message_id': 'first', 'background': True},
                                 context, task_id='duplicate', cwd=str(tmp_path))
        finished = {key: event for key, event in outbox.iter_pending() if key.endswith('|finished')}
        if boundary == 'before_native_commit':
            assert duplicate['error_code'] == 'codex_delivery_unknown'
            assert not finished
            for sub in restored.ledger.all('message:'):
                assert 'native_terminal' not in sub
                assert 'completed_result' not in sub
            continued = restored.run({'prompt': 'next', 'message_id': 'new',
                                      'resume_session_id': 'thread-test'}, context,
                                     task_id='new-task', cwd=str(tmp_path))
            assert continued['error_code'] == 'codex_session_outcome_unknown'
        else:
            assert duplicate['deduplicated'] and duplicate['stdout'] == 'saw appended message'
            assert duplicate['execution_status'] == 'completed'
            assert set(finished) == {'task-first|finished', 'task-steered|finished'}
            for key, event in finished.items():
                assert event['session_id'] == 'thread-test' and event['turn_id'] == 'turn-1'
                assert set(event['message_ids']) == {'first', 'steered'}
                assert event['execution_status'] == 'completed'
                if boundary == 'quota':
                    assert event['subscription_quota']['status'] == 'unknown'
                elif key == 'task-first|finished':
                    assert event['subscription_quota']['error_code'] == 'rate_limits_read_timeout'
    finally:
        restored.close_idle()
        registry.shutdown()
        outbox.close()


def test_foreign_terminal_and_eof_cannot_authorize_takeover(setup):
    manager, registry, run = setup
    first = run('first')
    rpc = FakeRPC.instances[0]
    rpc.event('turn/completed', {'threadId': 'foreign', 'turn': {'id': first['turn_id'], 'status': 'completed'}})
    rpc.event('connection/closed', {})
    rpc.active = ''
    assert registry.rows['task-first']['execution_status'] == 'failed'
    manager.close_idle()
    manager.close_idle = lambda: None
    recovered_registry = Registry()
    restored = CodexSessions('fake', recovered_registry, manager.root, factory=FakeRPC, probe=lambda _: {})
    try:
        result = restored.run({'prompt': 'new', 'message_id': 'after-eof',
                               'resume_session_id': first['session_id']},
                              {'user_id': 'test-user', 'conversation_id': 'test-parent'},
                              task_id='after-eof', cwd=str(manager.root.parent))
        assert result['error_code'] == 'codex_session_outcome_unknown'
        assert not recovered_registry.events and len(FakeRPC.instances) == 1
    finally:
        restored.close_idle()


def test_display_interrupt_guards_native_turn_and_keeps_real_receipt(setup):
    from python_core.executor.running_agent_sessions import InterruptError

    manager, registry, run = setup
    accepted = run("single")
    owner = manager.owners[accepted["session_id"]]
    sub = owner.subscribers["task-single"]
    turn = owner.turn(sub["turn_id"])
    manager._interrupt_display_turn(owner, sub, turn, lambda: True)
    assert registry.rows["task-single"]["execution_status"] == "interrupted"
    assert registry.rows["task-single"]["terminal_error"]["code"] == "user_interrupted"
    with pytest.raises(InterruptError, match="session_not_running"):
        manager._interrupt_display_turn(owner, sub, turn, lambda: True)

    accepted = run("first-next", accepted["session_id"])
    run("second-next", accepted["session_id"])
    sub = owner.subscribers["task-first-next"]
    turn = owner.turn(sub["turn_id"])
    with pytest.raises(InterruptError, match="multiple_tasks"):
        manager._interrupt_display_turn(owner, sub, turn, lambda: True)
    assert len([1 for method, _ in owner.rpc.calls if method == "turn/interrupt"]) == 1


def test_startup_cancel_during_thread_handshake_never_sends_turn(setup, monkeypatch):
    from python_core.executor.running_agent_sessions import RunningAgentSessions

    manager, registry, run = setup
    tracker = RunningAgentSessions()
    scope = ("https://example.invalid", "fixture-owner")
    entered, release = threading.Event(), threading.Event()
    original_call = FakeRPC.call

    def blocked(self, method, params, **kwargs):
        if method == "thread/start":
            entered.set()
            assert release.wait(5)
        return original_call(self, method, params, **kwargs)

    monkeypatch.setattr(FakeRPC, "call", blocked)
    with ThreadPoolExecutor() as pool:
        result = pool.submit(tracker.run, registry, scope, "codex", "task-startup", False,
                             lambda: run("startup", background=False), lambda: {"cancelled": True})
        try:
            assert entered.wait(5)
            [row] = tracker.snapshot(registry, scope, "codex")
            assert row["can_interrupt"]
            tracker.interrupt(registry, scope, "codex", row["id"], lambda: True)
        finally:
            release.set()
        assert result.result(5) == {"cancelled": True}
    [rpc] = FakeRPC.instances
    assert [method for method, _ in rpc.calls] == ["thread/start"]
    assert rpc.exit == 0 and manager.owners == {}
