"""Bounded read-only Git batches, independent of shell and interactive terminal sessions."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import subprocess
import threading
import time
from typing import Callable

from .git_environment import GitEnvironment, GitEnvironmentError, process_options, stop_process
from .shell_runner import wsl_executable

READ_COMMANDS = {'status', 'rev-parse', 'log', 'branch', 'remote', 'for-each-ref',
                 'submodule', 'symbolic-ref', 'config', 'diff-tree', 'diff', 'show',
                 'ls-tree', 'ls-files', 'rev-list'}
MAX_OUTPUT = 200000


def validate_command(args: list) -> list[str]:
    if not args or any(not isinstance(a, str) or '\0' in a for a in args):
        raise ValueError('Invalid Git query arguments')
    command = args[0]
    if command not in READ_COMMANDS:
        raise ValueError('Only read-only Git queries are supported')
    if command in {'branch', 'remote'} and len(args) != 1:
        raise ValueError('Only branch/remote listing is supported')
    if command == 'submodule' and args != ['submodule', 'status']:
        raise ValueError('Only submodule status is supported')
    if command == 'symbolic-ref' and (args.count('HEAD') != 1 or any(a not in {'HEAD', '-q', '--short'} for a in args[1:])):
        raise ValueError('Only symbolic-ref HEAD is supported')
    if command == 'config':
        if not any(a in {'--get', '--get-regexp'} for a in args):
            raise ValueError('Only config reads are supported')
        allowed = {'--get', '--get-regexp', '--null', '--file', '--blob'}
        if any(a.startswith('-') and a not in allowed for a in args[1:]):
            raise ValueError('Unsupported config query')
    for arg in args[1:]:
        if arg in {'--ext-diff', '--textconv', '--no-index'} or arg.startswith(('--output', '--exec', '--open-files-in-pager')):
            raise ValueError('External programs and output files are not supported')
    # Preserve installed Git's normal diff/textconv configuration. Helpers inherit
    # the discovered PATH; callers cannot inject -c settings or arbitrary shell text.
    return args


class GitQueryService:
    def __init__(self, cache_dir: Path):
        self.environments = {'native': GitEnvironment(cache_dir / 'git-environment-v1.json')}
        self.cache_dir = cache_dir
        self._commands = ThreadPoolExecutor(max_workers=4, thread_name_prefix='git-command')
        self._lock = threading.Lock()
        self._latest: dict[str, object] = {}
        self._warmup = None
        self._closed = threading.Event()

    def warmup(self):
        if self._warmup is None:
            self._warmup = self.environments['native'].warmup()

    def query(self, payload: dict, resolve: Callable, cancelled: Callable[[], bool] = lambda: False) -> dict:
        started = time.monotonic()
        commands = payload.get('cmds')
        if not isinstance(commands, list) or not 1 <= len(commands) <= 64:
            raise ValueError('Git query requires 1..64 commands')
        mode = 'wsl' if payload.get('use_wsl') and os.name == 'nt' else 'native'
        def resolve_repo(path):
            if mode == 'wsl' and isinstance(path, str) and path.startswith('/') and '\0' not in path:
                return path
            return str(resolve(path))
        root = resolve_repo(payload.get('repo_path') or '.')
        with self._lock:
            if mode not in self.environments:
                self.environments[mode] = GitEnvironment(self.cache_dir / 'git-environment-wsl-v1.json', mode='wsl')
            environment = self.environments[mode]
        # Validate the complete batch before executing any command.
        for index, command in enumerate(commands):
            if not isinstance(command, dict):
                raise ValueError('Invalid Git query')
            if 'args' in command:
                validate_command(command['args'])
            elif 'ancestry' in command or 'showFirstFile' in command:
                spec = command.get('ancestry', command.get('showFirstFile'))
                source = spec.get('logIdx', spec.get('filesIdx')) if isinstance(spec, dict) else None
                if not isinstance(source, int) or not 0 <= source < index or 'args' not in commands[source]:
                    raise ValueError('Invalid Git query dependency')
            else:
                raise ValueError('Unknown Git query')
        key = str(payload.get('supersede_key') or '')[:256]
        token = object()
        with self._lock:
            if key:
                self._latest[key] = token
        def stopped():
            with self._lock:
                stale = bool(key and self._latest.get(key) is not token)
            return stale or cancelled() or self._closed.is_set()
        try:
            env = environment.get(refresh=payload.get('refresh_environment') is True)
            if stopped():
                return {'ok': False, 'error': 'Git query cancelled', 'cancelled': True}
            deadline = time.monotonic() + 30
            def run(args, cwd=root, limit=MAX_OUTPUT, members=None):
                return self._run(env, args, cwd, deadline, stopped, limit, members)
            futures = {}
            for i, command in enumerate(commands):
                if 'args' in command:
                    cwd = resolve_repo(command.get('cwd') or root)
                    futures[i] = self._commands.submit(run, validate_command(command['args']), cwd)
            results = [None] * len(commands)
            for i, future in futures.items():
                results[i] = future.result()
            for i, command in enumerate(commands):
                if 'ancestry' in command:
                    source = results[command['ancestry']['logIdx']]
                    # Stream all ancestors but retain only visible SHAs, independent of history size.
                    visible = {line.split('\x1f', 1)[0] for line in source['out'].splitlines()}
                    ancestry = run(['rev-list', 'HEAD'], members={sha.encode() for sha in visible})
                    results[i] = ancestry
                elif 'showFirstFile' in command:
                    spec = command['showFirstFile']
                    paths = results[spec['filesIdx']]['out'].splitlines()
                    results[i] = (run(validate_command(['show', '--format=', str(spec['sha']), '--', paths[0]]))
                                  if paths else {'out': '', 'code': 0, 'truncated': False})
            # Nonzero Git exits can be normal (unborn HEAD, absent config). Only a broken
            # executable/environment invalidates discovery; never rediscover for every empty repo.
            if any(result['code'] != 0 for result in results) and not stopped():
                health = run(['--version'])
                if health['code'] != 0:
                    environment.invalidate()
                    raise GitEnvironmentError('Git 命令不可用，环境已失效，请重试以重新探测')
            return {'ok': not stopped(), 'results': results, 'cancelled': stopped(),
                    'error': 'Git query cancelled' if stopped() else '',
                    'elapsed_ms': round((time.monotonic() - started) * 1000), 'shell_starts': 0}
        except OSError as exc:
            environment.invalidate()
            raise GitEnvironmentError('Git 路径已失效，请重试以重新探测') from exc
        finally:
            with self._lock:
                if key and self._latest.get(key) is token:
                    self._latest.pop(key, None)

    @staticmethod
    def _run(environment, args, cwd, deadline, stopped, limit, members=None):
        if stopped() or time.monotonic() >= deadline:
            return {'out': '', 'code': 130 if stopped() else 124, 'truncated': False}
        env = dict(os.environ)
        env.update({'PATH': environment['PATH'], 'GIT_PAGER': 'cat', 'PAGER': 'cat',
                    'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0'})
        argv = [environment['git'], '--no-pager', *args]
        if environment['mode'] == 'wsl':
            argv = [wsl_executable(), '--cd', cwd, '--', 'env', 'PATH=' + environment['PATH'],
                    'GIT_PAGER=cat', 'GIT_TERMINAL_PROMPT=0', 'GIT_OPTIONAL_LOCKS=0', *argv]
            cwd = None
        proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, **process_options())
        chunks = []
        size = 0
        def drain():
            nonlocal size
            pending = b''
            while True:
                data = proc.stdout.read(65536)
                if not data:
                    break
                if members is not None:
                    lines = (pending + data).split(b'\n')
                    pending = lines.pop()
                    data = b''.join(line + b'\n' for line in lines if line in members)
                if size < limit:
                    chunks.append(data[:limit - size])
                size += len(data)
        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        try:
            while proc.poll() is None:
                if stopped() or time.monotonic() >= deadline:
                    stop_process(proc)
                    break
                time.sleep(.01)
            reader.join(timeout=2)
            return {'out': b''.join(chunks).decode('utf-8', errors='replace'),
                    'code': proc.returncode, 'truncated': size > limit}
        finally:
            if proc.poll() is None:
                stop_process(proc)
            proc.stdout.close()

    def close(self):
        self._closed.set()
        if self._warmup:
            self._warmup.cancel()
        for environment in self.environments.values():
            environment.close()
        self._commands.shutdown(wait=False, cancel_futures=True)
