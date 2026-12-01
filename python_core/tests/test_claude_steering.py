"""Claude stream-json writer: delivery receipts, single writer and exit races.

No model, CLI or service process: a fake transport replays the event shapes
observed from Claude Code 2.1.x (``isReplay`` echoes, ``result``,
``background_tasks_changed``, interrupt ``control_request``).
"""
from concurrent.futures import ThreadPoolExecutor
import json
import threading
import time

import pytest

from python_core.executor import claude_cli
from python_core.executor.codex_app_server import ProtocolError
from python_core.executor.claude_sessions import ClaudeSessions


class Registry:
    def __init__(self):
        self.rows, self.events = {}, []

    def list_tasks(self, **kw):
        return [r for r in self.rows.values() if r.get('status') == 'running']

    def register_managed(self, task_id, extra, **kw):
        self.rows[task_id] = {**kw, **extra, 'status': 'running'}
        self.events.append(('started', task_id, dict(extra)))

    def update_task_fields(self, task_id, fields, **kw):
        if task_id not in self.rows:
            return False
        self.rows[task_id].update(fields)
        return True

    def complete_managed(self, task_id, fields, exit_code):
        if task_id not in self.rows:
            return False
        self.rows[task_id].update(fields, status='exited', exit_code=exit_code)
        self.events.append(('finished', task_id, dict(fields)))
        return True

    def finished(self, task_id):
        return [e[2] for e in self.events if e[0] == 'finished' and e[1] == task_id]


class FakeStream:
    instances = []
    next_pid = 2147480000

    def __init__(self, argv, cwd, on_event, env):
        self.argv, self.cwd, self.on_event = argv, cwd, on_event
        self.writes, self.mode = [], ''
        self.stdin_closed, self.exited, self.terminated = False, False, False
        FakeStream.next_pid += 1
        self.pid = FakeStream.next_pid
        self.instances.append(self)

    def write(self, obj):
        if self.stdin_closed or self.exited or self.mode == 'broken':
            raise ProtocolError('claude_writer_closed', 'closed')
        if self.mode == 'midway':
            raise ProtocolError('claude_delivery_unknown', 'midway', sent=True)
        self.writes.append(obj)

    def close_stdin(self):
        self.stdin_closed = True

    def terminate(self):
        self.terminated = True
        self.exit(-15)

    def poll(self):
        return 0 if self.exited else None

    # -- drivers that impersonate the CLI ------------------------------------
    def users(self):
        return [w for w in self.writes if w.get('type') == 'user']

    def controls(self):
        return [w for w in self.writes if w.get('type') == 'control_request']

    def echo(self, index=-1):
        msg = self.users()[index]
        self.on_event({'type': 'user', 'isReplay': True, 'uuid': msg['uuid'], 'message': msg['message']})

    def tool(self, name='Bash', tool_input=None, tool_id='toolu_1'):
        self.on_event({'type': 'assistant', 'message': {'content': [
            {'type': 'tool_use', 'id': tool_id, 'name': name, 'input': tool_input or {'command': 'sleep 1'}}]}})

    def tool_result(self, tool_id='toolu_1', text='ok'):
        self.on_event({'type': 'user', 'message': {'content': [
            {'type': 'tool_result', 'tool_use_id': tool_id, 'content': text}]}})

    def say(self, text):
        self.on_event({'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': text}]}})

    def result(self, subtype='success', text='done'):
        self.on_event({'type': 'result', 'subtype': subtype, 'is_error': subtype != 'success', 'result': text})

    def exit(self, rc=0):
        if not self.exited:
            self.exited = True
            self.on_event({'type': '_closed', 'returncode': rc})


@pytest.fixture
def env(tmp_path):
    FakeStream.instances = []
    registry = Registry()
    transcript, alive = {}, set()
    managers = []

    def make(**kw):
        options = dict(factory=FakeStream, transcript_lookup=lambda sid, mid: transcript.get(mid),
                       pid_alive=lambda pid: pid in alive, monitor=False, linger_seconds=0,
                       exit_wait_seconds=0.2, interrupt_grace_seconds=0)
        options.update(kw)
        manager = ClaudeSessions('fake-claude', registry, tmp_path / 'state', **options)
        managers.append(manager)
        return manager

    manager = make()
    context = {'user_id': 'test-user', 'device_id': 'test-device', 'conversation_id': 'test-parent'}

    def run(mid, sid='', prompt=None, background=True, track='notify', m=None, **kw):
        return (m or manager).run({'prompt': prompt or 'do ' + mid, 'message_id': mid, 'resume_session_id': sid,
                                   'background': background, '_subagent_track': track, **kw},
                                  context, task_id='task-' + mid, cwd=str(tmp_path))

    yield manager, registry, run, transcript, alive, make
    for stream in FakeStream.instances:
        try:
            stream.exit()
        except Exception:
            pass  # a stream of an already-closed (restarted) controller
    for m in managers:
        try:
            m.close()
        except Exception:
            pass


def test_new_session_writes_stream_json_and_waits_for_echo(env):
    manager, registry, run, *_ = env
    first = run('first', title='Steering contract')
    stream = FakeStream.instances[0]
    assert first['delivery']['status'] == 'queued'  # written to stdin is not delivered
    assert first['delivery']['submission_mode'] == 'idle'
    assert first['execution_status'] == 'running' and first['ok']
    assert '--replay-user-messages' in stream.argv and '--input-format' in stream.argv
    assert stream.argv[stream.argv.index('--session-id') + 1] == first['session_id']
    assert '--resume' not in stream.argv
    assert stream.users()[0]['message']['content'] == 'do first'
    assert registry.rows['task-first']['claude_control'] is True
    stream.echo()
    assert registry.rows['task-first']['delivery']['status'] == 'accepted'
    assert registry.rows['task-first']['delivery']['mode'] == 'turn_start'
    stream.say('finished first')
    stream.result()
    done = registry.finished('task-first')[0]
    assert done['execution_status'] == 'completed' and done['agent_ok'] is True
    assert done['delivery']['confirmed_by'] == 'replay'
    assert done['stdout'] == 'finished first'
    assert done['title'] == 'Steering contract'


def test_busy_append_is_injected_into_running_turn_by_same_process(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.tool()
    second = run('second', first['session_id'], prompt='also say BANANA')
    assert len(FakeStream.instances) == 1
    assert second['delivery']['status'] == 'queued'
    assert second['delivery']['submission_mode'] == 'busy'
    assert second['turn_sequence'] == first['turn_sequence']
    assert not registry.finished('task-second')
    stream.tool_result()
    stream.echo()  # the CLI dequeues the message at the tool boundary
    assert registry.rows['task-second']['delivery']['mode'] == 'injected'
    stream.say('FIRST-DONE BANANA')
    stream.result()
    a, b = registry.finished('task-first')[0], registry.finished('task-second')[0]
    assert a['turn_id'] == b['turn_id'] and b['execution_status'] == 'completed'
    assert b['delivery']['submission_mode'] == 'busy'
    assert b['message_ids'] == ['first', 'second']
    assert {'type': 'user_message', 'content': '[追加消息] also say BANANA'} in b['agent_blocks']
    assert not stream.controls()  # appending never interrupts the running turn


def test_append_after_result_starts_next_turn_in_same_process(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.result()
    second = run('second', first['session_id'])
    assert second['turn_sequence'] == first['turn_sequence'] + 1
    stream.echo()
    stream.result(text='two')
    done = registry.finished('task-second')[0]
    assert done['turn_id'] != registry.finished('task-first')[0]['turn_id']
    assert done['delivery']['mode'] == 'turn_start'
    assert len(FakeStream.instances) == 1


def test_exit_without_echo_is_unknown_and_never_resent(env):
    manager, registry, run, transcript, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    run('lost', first['session_id'])
    stream.exit(1)
    lost = registry.finished('task-lost')[0]
    assert lost['delivery']['status'] == 'unknown'
    assert lost['execution_status'] == 'failed'
    assert lost['terminal_error']['code'] == 'claude_process_exited'
    assert registry.finished('task-first')[0]['terminal_error']['code'] == 'claude_process_exited'
    again = run('lost', first['session_id'])
    assert again['deduplicated'] and again['delivery']['status'] == 'unknown'
    assert sum(1 for s in FakeStream.instances for u in s.users() if u['message']['content'] == 'do lost') == 1


def test_transcript_is_the_only_late_witness(env):
    manager, registry, run, transcript, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    run('seen', first['session_id'])
    transcript[stream.users()[-1]['uuid']] = 'injected'
    stream.exit(1)
    seen = registry.finished('task-seen')[0]
    assert seen['delivery'] == {**seen['delivery'], 'status': 'accepted', 'confirmed_by': 'transcript', 'mode': 'injected'}
    assert seen['execution_status'] == 'failed'


def test_concurrent_duplicate_message_is_written_exactly_once(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: run('same', first['session_id']), range(12)))
    assert len([r for r in results if not r.get('deduplicated')]) == 1
    assert len(stream.users()) == 2
    assert run('same', first['session_id'], prompt='different')['error_code'] == 'message_id_conflict'


def test_concurrent_distinct_appends_share_one_writer(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda i: run(f'm{i}', first['session_id']), range(8)))
    assert all(r['delivery']['status'] == 'queued' for r in results)
    assert len(FakeStream.instances) == 1 and len(stream.users()) == 9
    for msg in stream.users()[1:]:
        stream.on_event({'type': 'user', 'isReplay': True, 'uuid': msg['uuid'], 'message': msg['message']})
    stream.result()
    assert all(registry.finished(f'task-m{i}')[0]['execution_status'] == 'completed' for i in range(8))


def test_idle_writer_closes_gracefully_and_is_never_replaced_while_alive(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.result()
    time.sleep(0.02)  # Windows monotonic clock may not advance between calls.
    manager.tick()
    assert stream.stdin_closed and not stream.terminated
    refused = run('late', first['session_id'])
    assert refused['error_code'] == 'claude_writer_exiting'
    assert refused['delivery']['status'] == 'not_delivered'
    assert len(FakeStream.instances) == 1
    stream.exit(0)
    resumed = run('late', first['session_id'])  # proven unsent: retry is a first attempt
    assert resumed['delivery']['status'] == 'queued'
    second = FakeStream.instances[1]
    assert second.argv[second.argv.index('--resume') + 1] == first['session_id']


def test_old_writer_exit_during_wait_hands_over_without_overlap(env):
    manager, registry, run, *_ = env
    manager.exit_wait_seconds = 5
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.result()
    time.sleep(0.02)
    manager.tick()
    timer = threading.Timer(0.2, stream.exit)
    timer.start()
    resumed = run('late', first['session_id'])
    timer.join()
    assert resumed['delivery']['status'] == 'queued'
    assert len(FakeStream.instances) == 2 and stream.exited


def test_background_shell_tasks_keep_writer_open(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.on_event({'type': 'system', 'subtype': 'background_tasks_changed', 'tasks': [{'task_id': 'b1'}]})
    stream.result()
    manager.tick()
    assert not stream.stdin_closed
    # The CLI runs its own turn when the shell task ends; nobody subscribed.
    stream.on_event({'type': 'system', 'subtype': 'background_tasks_changed', 'tasks': []})
    stream.say('background task finished')
    stream.result()
    assert len(registry.finished('task-first')) == 1
    time.sleep(0.02)
    manager.tick()
    assert stream.stdin_closed


def test_broken_pipe_is_not_delivered_and_retry_is_safe(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.mode = 'broken'
    refused = run('next', first['session_id'])
    assert refused['delivery']['status'] == 'not_delivered'
    assert 'task-next' not in registry.rows
    stream.mode = ''
    assert run('next', first['session_id'])['delivery']['status'] == 'queued'


def test_failure_midway_through_write_is_unknown_not_retried(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    stream.mode = 'midway'
    out = run('next', first['session_id'])
    assert out['delivery']['status'] == 'unknown' and out['ok'] is False
    stream.mode = ''
    again = run('next', first['session_id'])
    assert again['deduplicated'] and again['delivery']['status'] == 'unknown'
    assert len(stream.users()) == 1


def test_one_shot_writer_blocks_stream_writer(env):
    manager, registry, run, *_ = env
    manager.legacy_running = lambda sid: sid == 'legacy-session'
    out = run('x', 'legacy-session')
    assert out['error_code'] == 'legacy_exec_session_not_steerable'
    assert out['delivery']['status'] == 'not_delivered'
    registry.rows['legacy-task'] = {'status': 'running', 'session_id': 'other', 'subagent_kind': 'claude'}
    assert run('y', 'other')['error_code'] == 'legacy_exec_session_not_steerable'
    assert run('z', 'third', _legacy_exec_busy=True)['error_code'] == 'legacy_exec_session_not_steerable'
    assert not FakeStream.instances


def test_restart_settles_orphans_and_refuses_second_writer_while_alive(env, tmp_path):
    manager, registry, run, transcript, alive, make = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    run('inflight', first['session_id'])
    alive.add(stream.pid)
    manager.close()  # executor dies; the CLI child survives
    registry.rows.clear()
    restarted = make()
    blocked = run('after', first['session_id'], m=restarted)
    assert blocked['error_code'] == 'claude_owner_unreachable'
    assert blocked['delivery']['status'] == 'not_delivered'
    transcript[stream.users()[0]['uuid']] = 'turn_start'
    alive.clear()
    resumed = run('after', first['session_id'], m=restarted)
    assert resumed['delivery']['status'] == 'queued'
    settled_first = registry.finished('task-first')[0]
    settled_lost = registry.finished('task-inflight')[0]
    assert settled_first['delivery']['confirmed_by'] == 'transcript'
    assert settled_lost['delivery']['status'] == 'unknown'
    assert settled_lost['terminal_error']['code'] == 'claude_controller_restarted'
    assert len(stream.users()) == 2  # nothing was resent


def test_cancel_interrupts_turn_and_queued_message(env):
    manager, registry, run, *_ = env
    first = run('first')
    stream = FakeStream.instances[0]
    stream.echo()
    run('queued', first['session_id'])
    assert manager.cancel('task-queued')
    assert not stream.controls()  # still queued: nothing to interrupt yet
    stream.echo()  # injected into the running turn
    assert stream.controls()[0]['request']['subtype'] == 'interrupt'
    stream.result('error_during_execution', None)
    assert registry.finished('task-queued')[0]['execution_status'] == 'interrupted'


def test_timeout_interrupts_then_stops_unresponsive_writer(env):
    manager, registry, run, *_ = env
    first = run('first', timeout_seconds=0.01)
    stream = FakeStream.instances[0]
    stream.echo()
    time.sleep(0.02)
    manager.tick()
    assert stream.controls() and not stream.terminated
    time.sleep(0.02)
    manager.tick()
    assert stream.terminated
    done = registry.finished('task-first')[0]
    assert done['execution_status'] == 'failed'


def test_ask_user_question_stops_at_question(env):
    manager, registry, run, *_ = env
    run('ask')
    stream = FakeStream.instances[0]
    stream.echo()
    questions = [{'question': 'Which?', 'options': [{'label': 'A'}]}]
    stream.tool('AskUserQuestion', {'questions': questions}, 'toolu_q')
    stream.tool_result('toolu_q', 'unanswered')
    assert stream.controls()[0]['request']['subtype'] == 'interrupt'
    stream.say('It looks like the question was cancelled')
    stream.result('error_during_execution', None)
    done = registry.finished('task-ask')[0]
    assert done['execution_status'] == 'completed' and done['pending_question'] == {'questions': questions}
    assert done['agent_blocks'][-1]['tool_name'] == 'AskUserQuestion'


def test_sync_call_releases_lock_so_others_can_append(env):
    manager, registry, run, *_ = env
    box = {}
    worker = threading.Thread(target=lambda: box.update(r=run('sync', background=False, track='sync')))
    worker.start()
    for _ in range(100):
        if FakeStream.instances and FakeStream.instances[0].users():
            break
        time.sleep(0.01)
    stream = FakeStream.instances[0]
    stream.echo()
    sid = next(iter(manager.owners))
    appended = run('append', sid)
    assert appended['delivery']['status'] == 'queued'
    stream.echo()
    stream.say('both handled')
    stream.result()
    worker.join(2)
    assert box['r']['execution_status'] == 'completed' and box['r']['message_ids'] == ['sync', 'append']


def test_cwd_change_while_busy_is_refused(env, tmp_path):
    manager, registry, run, *_ = env
    first = run('first')
    FakeStream.instances[0].echo()
    other = tmp_path / 'other'
    other.mkdir()
    out = manager.run({'prompt': 'x', 'message_id': 'cwd', 'resume_session_id': first['session_id'],
                       'background': True}, {'user_id': 'test-user', 'conversation_id': 'test-parent'},
                      task_id='task-cwd', cwd=str(other))
    assert out['error_code'] == 'claude_steer_overrides_unsupported'
    assert out['delivery']['status'] == 'not_delivered'


def test_transcript_helpers(tmp_path, monkeypatch):
    monkeypatch.setattr(claude_cli, 'claude_projects_root', lambda: tmp_path)
    project = tmp_path / '-work'
    project.mkdir()
    lines = [
        {'type': 'queue-operation', 'operation': 'enqueue', 'content': 'appended'},
        {'type': 'user', 'uuid': 'u-start', 'message': {'role': 'user', 'content': 'start'}},
        {'type': 'assistant', 'message': {'content': [{'type': 'text', 'text': 'working'}]}},
        {'type': 'attachment', 'uuid': 'native', 'attachment': {
            'type': 'queued_command', 'prompt': 'appended', 'source_uuid': 'u-inject'}},
    ]
    (project / 'sid.jsonl').write_text('\n'.join(json.dumps(l) for l in lines) + '\n')
    assert claude_cli.claude_transcript_message_status('sid', 'u-start') == 'turn_start'
    assert claude_cli.claude_transcript_message_status('sid', 'u-inject') == 'injected'
    assert claude_cli.claude_transcript_message_status('sid', 'missing') is None
    blocks = claude_cli.claude_read_native_session(None, 'sid', 'current')['agent_blocks']
    assert blocks[-1] == {'type': 'user_message', 'content': '[追加消息] appended'}


def test_transcript_root_honors_claude_config_dir(tmp_path, monkeypatch):
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(tmp_path))
    assert claude_cli.claude_projects_root() == tmp_path / "projects"


def test_real_pipe_backpressure_does_not_block_other_sessions(tmp_path, monkeypatch):
    import os
    import subprocess
    import sys
    from python_core.executor import claude_sessions as transport

    reader = """
import json, sys, time
first = json.loads(sys.stdin.readline())
first["isReplay"] = True
print(json.dumps(first), flush=True)
if first["message"]["content"] == "stall":
    time.sleep(.15)
    print(json.dumps({"type": "system", "subtype": "init", "model": "mock-while-stalled"}), flush=True)
    time.sleep(8)
else:
    for _ in sys.stdin:
        pass
"""
    streams = []

    def launch(_argv, cwd, env):
        return subprocess.Popen(
            [sys.executable, "-u", "-c", reader], cwd=cwd, env=env,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            start_new_session=os.name != "nt",
        ), None

    class ObservedStream(transport.ClaudeStream):
        WRITE_TIMEOUT = 1.5

        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            streams.append(self)
            self.submissions = []

        def submit(self, obj):
            future = super().submit(obj)
            self.submissions.append(future)
            return future

    monkeypatch.setattr(transport, "launch_pipes", launch)
    controller = ClaudeSessions("fake", Registry(), tmp_path / "real-pipe",
                                factory=ObservedStream, monitor=False, exit_wait_seconds=0,
                                transcript_lookup=lambda *_: None)
    ctx = {"user_id": "test-user", "conversation_id": "test-conversation", "device_id": "test-device"}

    def send(mid, prompt, sid=""):
        return controller.run({"prompt": prompt, "background": True, "message_id": mid,
                               "resume_session_id": sid}, ctx, task_id=mid, cwd=str(tmp_path))

    try:
        initial = send("initial", "stall")
        sid = initial["session_id"]
        with ThreadPoolExecutor(max_workers=3) as pool:
            blocked = pool.submit(send, "blocked", "x" * (2 * 1024 * 1024), sid)
            deadline = time.monotonic() + 1
            while len(streams[0].submissions) < 2 or not streams[0].submissions[1].running():
                assert time.monotonic() < deadline
                time.sleep(.005)
            queued_behind = pool.submit(send, "behind", "must not follow a partial frame", sid)
            fast = pool.submit(send, "independent", "read normally")
            assert fast.result(timeout=1)["delivery"]["status"] in ("accepted", "queued")
            deadline = time.monotonic() + .8
            while controller.owners[sid].model != "mock-while-stalled":
                assert time.monotonic() < deadline
                time.sleep(.005)
            assert not blocked.done()
            failed = blocked.result(timeout=3)
            assert failed["delivery"]["status"] == "unknown"
            assert send("blocked", "x" * (2 * 1024 * 1024), sid)["deduplicated"]
            assert queued_behind.result(timeout=3)["delivery"]["status"] in ("not_delivered", "unknown")
            assert len(streams) == 2
    finally:
        for stream in streams:
            stream.close_stdin()
        for stream in streams:
            stream.proc.wait(timeout=10)
            stream.reader.join(timeout=3)
        controller.close()


def test_legacy_sync_cancel_keeps_claim_until_process_exits(tmp_path, monkeypatch):
    from python_core.shared.service import runtime_service as runtime

    service = runtime.RuntimeService.__new__(runtime.RuntimeService)
    service._active_process_lock = threading.Lock()
    service._claude_sessions_lock = threading.RLock()
    service._running_agent_sessions = {}
    service._active_processes = {}
    service._cancelled_tool_task_ids = {"cancelled-task"}
    monkeypatch.setattr(service, "_claude_controller", lambda *_a, **_kw: None)
    monkeypatch.setattr(service, "_coding_launch", lambda _agent, _cwd, **_kw: None)
    monkeypatch.setattr(service, "_resolve_subagent_cwd", lambda _: tmp_path)
    monkeypatch.setattr(claude_cli, "resolve_claude_cli", lambda: "claude")
    monkeypatch.setattr(claude_cli, "claude_find_session_cwd", lambda _: None)

    exited = threading.Event()
    launched = []
    class DelayedProcess:
        terminated = False
        pid = 123456789

        def poll(self):
            return -15 if exited.is_set() else None

        def terminate(self):
            self.terminated = True

    process = DelayedProcess()
    if runtime.sys.platform == "win32":
        def taskkill(argv, **_kwargs):
            assert argv == ["taskkill", "/T", "/F", "/PID", str(process.pid)]
            process.terminate()
        monkeypatch.setattr(runtime.subprocess, "run", taskkill)

    def launch(command, *_args, **_kwargs):
        launched.append(command)
        return process, threading.Thread(target=lambda: None), {}

    monkeypatch.setattr(runtime, "run_via_user_shell", launch)
    payload = {"prompt": "test", "resume_session_id": "test-legacy-session"}
    try:
        with pytest.raises(runtime.RuntimeErrorResponse, match="cancelled"):
            service.run_claude_agent(payload, task_id="cancelled-task")
        assert process.terminated
        assert "test-legacy-session" in service._running_agent_sessions["claude"]
        assert service.run_claude_agent(payload, task_id="replacement")["error_code"] == "subagent_session_busy"
        assert len(launched) == 1
    finally:
        exited.set()
    deadline = time.monotonic() + 2
    while not service._claim_agent_session_running("claude", "test-legacy-session"):
        assert time.monotonic() < deadline
        time.sleep(.02)


def test_cold_resume_reports_idle_before_confirmation(env):
    _, registry, run, *_ = env
    result = run('cold', '11111111-1111-4111-8111-111111111111')
    stream = FakeStream.instances[0]
    assert '--resume' in stream.argv
    assert result['delivery']['status'] == 'queued'
    assert result['delivery']['submission_mode'] == 'idle'
    stream.echo()
    assert registry.rows['task-cold']['delivery']['mode'] == 'turn_start'


def test_display_interrupt_preserves_natural_success_and_blocks_queue(env):
    from python_core.executor.running_agent_sessions import InterruptError

    manager, registry, run, *_ = env
    accepted = run("first")
    owner = manager.owners[accepted["session_id"]]
    stream = FakeStream.instances[0]
    stream.echo()
    manager._interrupt_display_turn(owner, owner.subs["task-first"], lambda: True)
    assert stream.controls()[0]["request"]["subtype"] == "interrupt"
    stream.result("success", "done before interrupt")
    assert registry.finished("task-first")[0]["execution_status"] == "completed"

    run("solo", accepted["session_id"])
    stream.echo()
    manager._interrupt_display_turn(owner, owner.subs["task-solo"], lambda: True)
    stream.result("error_during_execution", None)
    assert registry.finished("task-solo")[0]["terminal_error"]["code"] == "user_interrupted"

    run("with-queue", accepted["session_id"])
    stream.echo()
    run("unrelated", accepted["session_id"])
    with pytest.raises(InterruptError, match="multiple_tasks"):
        manager._interrupt_display_turn(owner, owner.subs["task-with-queue"], lambda: True)
    assert len(stream.controls()) == 2


def test_startup_cancel_during_writer_creation_never_writes_user_frame(env, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    from python_core.executor.running_agent_sessions import RunningAgentSessions

    manager, registry, run, *_ = env
    tracker = RunningAgentSessions()
    scope = ("https://example.invalid", "fixture-owner")
    entered, release = Event(), Event()
    original_factory = manager.factory

    def blocked(*args, **kwargs):
        writer = original_factory(*args, **kwargs)
        entered.set()
        assert release.wait(5)
        return writer

    monkeypatch.setattr(manager, "factory", blocked)
    with ThreadPoolExecutor() as pool:
        result = pool.submit(tracker.run, registry, scope, "claude", "task-startup", False,
                             lambda: run("startup", background=False), lambda: {"cancelled": True})
        try:
            assert entered.wait(5)
            [row] = tracker.snapshot(registry, scope, "claude")
            tracker.interrupt(registry, scope, "claude", row["id"], lambda: True)
        finally:
            release.set()
        assert result.result(5) == {"cancelled": True}
    [writer] = FakeStream.instances
    assert writer.stdin_closed and writer.writes == [] and manager.owners == {}
