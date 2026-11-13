"""Explicit names are separate from input, durable, and never length-limited."""
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from python_core.executor import session_metadata as titles
from python_core.executor.codex_app_server import Rejected
from .test_codex_steering import setup, FakeRPC


@pytest.mark.parametrize('kind', ['claude', 'cursor', 'codex'])
def test_validation_has_no_launch_side_effect(kind):
    calls = []
    @titles.titled_run(kind)
    def run(self, payload):
        calls.append(payload)
        return {'ok': True, 'session_id': 'new-session'}
    for payload in [dict(prompt='work'), dict(prompt='work',title=' \n'), dict(prompt='work',title=4),
                    dict(prompt='work',resume_session_id='s',title='forbidden'),
                    dict(prompt='',resume_session_id='s',update_title='name'),
                    dict(prompt='work',resume_session_id='s',update_title=None)]:
        assert run(None, {'_subagent_title_v1': True, **payload})['delivery']['status'] == 'not_delivered'
    assert not calls
    long_title = '独立任务标题' * 30 + 'english' * 30
    assert run(None, dict(prompt='body',title=long_title))['title'] == long_title
    assert run(None, dict(prompt='next',resume_session_id='new-session'))['title'] == long_title
    assert run(None, dict(prompt='next',resume_session_id='new-session',update_title='new name'))['title'] == 'new name'
    assert [x['prompt'] for x in calls] == ['body','next','next']


@pytest.mark.parametrize('kind', ['claude','cursor','codex'])
def test_restart_and_metadata_source(kind, tmp_path):
    title = 'long explicit title ' * 100
    titles.save_explicit_title(kind, 'persisted-session', title)
    result = subprocess.check_output([sys.executable,'-c',
        f'from python_core.executor.session_metadata import read_session_metadata; import json; print(json.dumps(read_session_metadata({kind!r}, "persisted-session")))'],
        env={**os.environ, 'PYTHONPATH': str(Path(__file__).resolve().parents[2])},text=True)
    import json
    data=json.loads(result)
    assert data['title']==title.strip() and data['title_source']=='flops.explicit_title'


def test_explicit_overrides_native_prompt_title(tmp_path,monkeypatch):
    monkeypatch.setenv('CODEX_HOME', str(tmp_path/'.codex'))
    p=tmp_path/'.codex/session_index.jsonl';p.parent.mkdir()
    p.write_text('{"id":"s","thread_name":"entire first user task"}\n')
    titles.save_explicit_title('codex','s','Compact explicit name')
    assert titles.read_session_metadata('codex','s')['title']=='Compact explicit name'


def test_native_busy_rename_same_writer_and_dedup(setup):
    manager,registry,run=setup
    manager.probe=lambda _: {'thread_name': True}
    first=run('first',title='Initial')
    rpc=FakeRPC.instances[0]
    second=run('second', first['session_id'],update_title='Updated')
    assert second['title']=='Updated' and second['delivery']['method']=='turn/steer'
    assert second['pid']==first['pid'] and len(FakeRPC.instances)==1
    count=len(rpc.calls)
    assert run('second',first['session_id'],update_title='Updated')['deduplicated']
    assert len(rpc.calls)==count
    assert run('second',first['session_id'],update_title='Changed again')['error_code']=='message_id_conflict'
    assert run('third',first['session_id'])['title']=='Updated'
    assert all('Updated' not in str(p.get('input','')) for m,p in rpc.calls)
    rpc.finish()
    assert registry.events[-1][2]['title']=='Updated'
    after=run('after',first['session_id'],update_title='Later')
    assert after['session_id']==first['session_id'] and after['delivery']['method']=='turn/start'


def test_native_rename_failure_no_message_and_no_duplicate_thread(setup):
    manager,_,run=setup
    manager.probe=lambda _: {'thread_name': True}
    first=run('first',title='Initial')
    rpc=FakeRPC.instances[0]; original=rpc.call
    def call(method,params):
        if method=='thread/name/set': raise Rejected({'message':'rename rejected'},123)
        return original(method,params)
    rpc.call=call
    count=len(rpc.calls)
    result=run('bad',first['session_id'],update_title='New')
    assert result['title_update']['status']=='failed' and result['delivery']['status']=='not_delivered'
    assert len(rpc.calls)==count
    assert run('bad',first['session_id'],update_title='New')['deduplicated']
    assert titles.read_session_metadata('codex',first['session_id'])['title']=='Initial'


def test_rename_success_message_failure_report_both(setup):
    manager,_,run=setup
    manager.probe=lambda _: {'thread_name':True}
    first=run('first',title='Initial');rpc=FakeRPC.instances[0];rpc.mode='mismatch'
    result=run('bad',first['session_id'],update_title='New')
    assert result['delivery']['status']=='not_delivered'
    assert result['title']=='New' and result['title_update']['status']=='applied'


def test_native_unavailable_uses_durable_product_metadata(setup):
    _,_,run=setup
    result=run('first',title='Product title')
    assert result['title_source']=='flops.explicit_title'
    assert result['title_update']['native_source']==''
    assert not any(m=='thread/name/set' for m,p in FakeRPC.instances[0].calls)


def test_claude_name_is_flag_not_prompt():
    import shlex
    from python_core.shared.service.runtime_service import _build_claude_agent_shell_command
    argv=shlex.split(_build_claude_agent_shell_command(exe='claude',model='',resume_session_id='s',prompt='original body',title='Explicit title'))
    assert argv[argv.index('--name')+1]=='Explicit title'
    assert argv[-1]=='original body' and argv[argv.index('--resume')+1]=='s'


def test_title_storage_failure_cannot_claim_async_success(monkeypatch):
    def fail(*a,**k):raise OSError('disk unavailable')
    monkeypatch.setattr(titles,'save_explicit_title',fail)
    result=titles.apply_payload_title('cursor',{'title':'new'},'s')
    assert result['ok'] is False and result['agent_ok'] is False
    assert result['title_update']['status']=='failed' and result['delivery']['status']=='unknown'
    from python_core.executor.bg_task_registry import BgTaskRegistry
    fields=BgTaskRegistry._subagent_fields({'kind':'subagent',**result})
    assert fields['agent_ok'] is False and fields['terminal_error']['code']=='title_update_failed'


def test_old_codex_first_message_sqlite_title_is_not_display_name(tmp_path):
    import sqlite3
    p=tmp_path/'.codex/state_5.sqlite';p.parent.mkdir()
    with sqlite3.connect(p) as db:
        db.execute('create table threads (id text, title text, first_user_message text)')
        db.execute('insert into threads values (?,?,?)',('s','task text','task text'))
    assert titles.read_session_metadata('codex','s',tmp_path)['title'] is None


def test_old_claude_without_name_flag_uses_product_title(monkeypatch,tmp_path):
    from python_core.executor import claude_cli
    executable=tmp_path/'claude';executable.write_text('fake')
    monkeypatch.setattr(claude_cli.subprocess,'run',lambda *a,**k:SimpleNamespace(returncode=0,stdout='--resume --print'))
    assert not claude_cli.supports_session_name(str(executable))
    assert titles.apply_payload_title('claude',{'title':'Fallback name'},'s')['title_source']=='flops.explicit_title'


def test_runtime_adapter_does_not_reapply_failed_native_rename():
    titles.save_explicit_title('codex','s','Original')
    @titles.titled_run('codex')
    def run(self,payload):
        return {'ok':False,'session_id':'s','error_code':'title_update_failed',
                'title_update':{'status':'failed'},'delivery':{'status':'not_delivered'}}
    result=run(None,{'_codex_control_v1':True,'prompt':'body','resume_session_id':'s','update_title':'Rejected'})
    assert result['title_update']['status']=='failed'
    assert titles.read_explicit_title('codex','s')['title']=='Original'


@pytest.mark.parametrize('kind',['claude','cursor'])
def test_sync_missing_session_identity_does_not_claim_title_success(kind):
    @titles.titled_run(kind)
    def run(self,payload):return {'ok':True,'stdout':'inference completed without session id'}
    result=run(None,{'prompt':'body','title':'Required name'})
    assert result['ok'] is False and result['title_update']['status']=='failed'
    assert result['delivery']['status']=='unknown'


def test_legacy_native_sqlite_title_survives_without_explicit_title(tmp_path):
    import sqlite3
    p = tmp_path / '.codex/state_5.sqlite'
    p.parent.mkdir()
    with sqlite3.connect(p) as db:
        db.execute('create table threads (id text, title text, first_user_message text)')
        db.execute('insert into threads values (?, ?, ?)', ('s', 'Native renamed title', 'Task body'))
    result = titles.read_session_metadata('codex', 's', tmp_path)
    assert result['title'] == 'Native renamed title'
    assert result['title_source'] == 'codex.threads.title'
    titles.save_explicit_title('codex', 's', 'Explicit title', home=tmp_path)
    assert titles.read_session_metadata('codex', 's', tmp_path)['title'] == 'Explicit title'
