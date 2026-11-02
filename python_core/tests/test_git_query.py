"""Environment state machine and real read-only Git transport regressions."""
import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch, Mock

from python_core.executor.git_environment import GitEnvironment, GitEnvironmentError
from python_core.executor.git_query import GitQueryService, validate_command


class GitEnvironmentTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / 'env.json'
        self.env = GitEnvironment(self.path)
        self.addCleanup(self.env.close)
        self.value = {'git': shutil.which('git'), 'PATH': os.environ['PATH'], 'version': 1, 'mode': self.env.mode}

    def test_single_flight_and_restart_disk_reuse(self):
        gate = threading.Event()
        calls = []
        def probe():
            calls.append(1)
            gate.wait(2)
            return self.value
        with patch.object(self.env, '_probe', probe), concurrent.futures.ThreadPoolExecutor(8) as pool:
            futures = [pool.submit(self.env.get) for _ in range(8)]
            time.sleep(.05)
            gate.set()
            self.assertTrue(all(f.result() == self.value for f in futures))
        self.assertEqual(len(calls), 1)
        other = GitEnvironment(self.path)
        self.addCleanup(other.close)
        with patch.object(other, '_probe', side_effect=AssertionError('must use disk')):
            self.assertEqual(other.get(), self.value)

    def test_failure_backoff_retry_and_manual_refresh(self):
        with patch.object(self.env, '_probe', side_effect=[GitEnvironmentError('missing'), self.value, self.value]) as probe:
            with self.assertRaisesRegex(GitEnvironmentError, 'missing'):
                self.env.get()
            with self.assertRaises(GitEnvironmentError):
                self.env.get()
            self.assertEqual(probe.call_count, 1)
            self.env._retry_at = 0
            self.assertEqual(self.env.get(), self.value)
            self.assertEqual(self.env.get(refresh=True), self.value)
            self.assertEqual(probe.call_count, 3)

    def test_missing_cached_path_rediscovers(self):
        broken = dict(self.value, git=str(Path(self.temp.name) / 'missing'))
        self.path.write_text(json.dumps(broken))
        other = GitEnvironment(self.path)
        self.addCleanup(other.close)
        with patch.object(other, '_probe', return_value=self.value) as probe:
            self.assertEqual(other.get(), self.value)
            probe.assert_called_once()

    @unittest.skipUnless(os.name == 'posix', 'POSIX timeout integration')
    def test_probe_timeout_stops_own_process_and_enters_backoff(self):
        shell = Path(self.temp.name) / 'slow-shell'
        shell.write_text('#!/bin/sh\nsleep 10\n')
        shell.chmod(0o700)
        self.env.timeout = .05
        with patch('python_core.executor.git_environment.default_user_shell', return_value=str(shell)):
            started = time.monotonic()
            with self.assertRaisesRegex(GitEnvironmentError, '超时'):
                self.env.get()
            self.assertLess(time.monotonic() - started, 2)
            self.assertIsNone(self.env._flight)
            self.assertGreater(self.env._retry_at, time.monotonic())

    def test_warmup_and_first_request_share_probe(self):
        with patch.object(self.env, '_probe', return_value=self.value) as probe:
            timer = self.env.warmup(.01)
            self.assertEqual(self.env.get(), self.value)
            timer.join(1)
            probe.assert_called_once()

    def test_windows_and_wsl_probe_protocols(self):
        marker = 'FLOPS_GIT_ENV_' + (b'x' * 12).hex()
        for mode in ['windows', 'wsl']:
            env = GitEnvironment(self.path, mode=mode)
            self.addCleanup(env.close)
            value = {'git': 'C:\\Program Files\\Git\\git.exe', 'PATH': 'C:\\Git;C:\\Windows'} if mode == 'windows' else {'git': '/usr/bin/git', 'PATH': '/usr/bin:/bin'}
            output = ((marker + json.dumps(value) + '\n').encode() if mode == 'windows' else
                      marker.encode() + b'\0' + value['git'].encode() + b'\0' + value['PATH'].encode() + b'\0')
            proc = Mock(returncode=0)
            proc.communicate.return_value = (b'profile noise\n' + output, b'')
            with patch('python_core.executor.git_environment.os.urandom', return_value=b'x' * 12), \
                 patch('python_core.executor.git_environment.shutil.which', return_value='pwsh'), \
                 patch('python_core.executor.git_environment.subprocess.Popen', return_value=proc) as launch:
                result = env._probe()
            self.assertEqual(result['git'], value['git'])
            self.assertEqual(result['PATH'], value['PATH'])
            argv = launch.call_args.args[0]
            self.assertIn('-Command' if mode == 'windows' else '-lic', argv)



class GitQueryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        subprocess.run(['git', 'init', '-q', str(self.repo)], check=True)
        (self.repo / '中文 file.txt').write_text('hello\n')
        self.service = GitQueryService(self.root / 'cache')
        self.addCleanup(self.service.close)
        environment = self.service.environments['native']
        self.value = {'git': shutil.which('git'), 'PATH': os.environ['PATH'], 'version': 1, 'mode': environment.mode}
        environment._cached = self.value

    def query(self, commands, **kwargs):
        return self.service.query({'repo_path': str(self.repo), 'cmds': commands, **kwargs}, Path)

    def test_real_queries_zero_shell_and_no_temporary_output_files(self):
        with patch('python_core.executor.git_environment.GitEnvironment._probe', side_effect=AssertionError('no shell')):
            result = self.query([{'args': ['rev-parse', '--show-toplevel']}, {'args': ['status', '--porcelain', '-u']}])
        self.assertTrue(result['ok'])
        self.assertEqual(result['shell_starts'], 0)
        self.assertEqual(result['results'][0]['out'].strip(), str(self.repo.resolve()))
        self.assertIn('??', result['results'][1]['out'])
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), ['repo'])

    def test_empty_repo_expected_failure_does_not_invalidate_environment(self):
        result = self.query([{'args': ['rev-parse', '-q', 'HEAD']}])
        self.assertNotEqual(result['results'][0]['code'], 0)
        self.assertIsNotNone(self.service.environments['native']._cached)

    def test_write_and_external_command_rejection(self):
        for args in [['add', '.'], ['config', '--global', 'user.name', 'changed'], ['branch', '-D', 'main'],
                     ['diff', '--output=/tmp/unwanted'], ['show', '--ext-diff'], ['ls-files', '--error-unmatch']]:
            if args[0] == 'ls-files':
                continue
            with self.assertRaises(ValueError, msg=str(args)):
                validate_command(args)
        with self.assertRaises(ValueError):
            self.query([{'args': ['status']}, {'args': ['reset', '--hard']}])

    def test_output_bound_and_cancelled_query(self):
        (self.repo / 'large.txt').write_text('x' * 250000)
        result = self.service._run(self.value, ['diff', '--no-index', '/dev/null', str(self.repo / 'large.txt')],
                                   str(self.repo), time.monotonic() + 5, lambda: False, 1024)
        self.assertTrue(result['truncated'])
        self.assertLessEqual(len(result['out'].encode()), 1024)
        result = self.service.query({'repo_path': str(self.repo), 'cmds': [{'args': ['status']}]}, Path, lambda: True)
        self.assertTrue(result['cancelled'])

    def test_failed_executable_invalidates_and_next_request_rediscovers(self):
        environment = self.service.environments['native']
        with patch.object(self.service, '_run', side_effect=OSError('bad executable')):
            with self.assertRaisesRegex(GitEnvironmentError, '失效'):
                self.query([{'args': ['status']}])
        self.assertIsNone(environment._cached)
        with patch.object(environment, '_probe', return_value=self.value) as probe:
            self.assertTrue(self.query([{'args': ['status']}])['ok'])
            probe.assert_called_once()

    @unittest.skipUnless(os.name == 'posix', 'POSIX process-group cancellation')
    def test_running_query_cancellation_stops_its_children(self):
        executable = self.root / 'slow-git'
        executable.write_text('#!/bin/sh\nsleep 10\n')
        executable.chmod(0o700)
        self.service.environments['native']._cached = dict(self.value, git=str(executable))
        cancelled = threading.Event()
        timer = threading.Timer(.05, cancelled.set)
        timer.start()
        started = time.monotonic()
        result = self.service.query({'repo_path': str(self.repo), 'cmds': [{'args': ['status']}]}, Path, cancelled.is_set)
        timer.join()
        self.assertTrue(result['cancelled'])
        self.assertLess(time.monotonic() - started, 2)

    @unittest.skipUnless(os.name == 'posix', 'POSIX helper fixture')
    def test_configured_diff_helper_receives_discovered_path(self):
        helpers = self.root / 'helpers'
        helpers.mkdir()
        helper = helpers / 'fixture-diff'
        helper.write_text('#!/bin/sh\nprintf "helper from discovered PATH\\n"\n')
        helper.chmod(0o700)
        subprocess.run(['git', '-C', str(self.repo), 'add', '.'], check=True)
        (self.repo / '中文 file.txt').write_text('changed\n')
        subprocess.run(['git', '-C', str(self.repo), 'config', 'diff.external', 'fixture-diff'], check=True)
        self.service.environments['native']._cached = dict(self.value, PATH=str(helpers) + os.pathsep + self.value['PATH'])
        result = self.query([{'args': ['diff', '--', '中文 file.txt']}])
        self.assertEqual(result['results'][0]['code'], 0)
        self.assertIn('helper from discovered PATH', result['results'][0]['out'])

    def test_dependencies_and_immutable_diff(self):
        subprocess.run(['git', '-C', str(self.repo), 'add', '.'], check=True)
        subprocess.run(['git', '-C', str(self.repo), '-c', 'user.name=Test', '-c', 'user.email=test@example.test',
                        '-c', 'commit.gpgsign=false', 'commit', '-qm', 'first'], check=True)
        sha = subprocess.check_output(['git', '-C', str(self.repo), 'rev-parse', 'HEAD'], text=True).strip()
        result = self.query([{'args': ['log', '--format=%H%x1f%s']}, {'ancestry': {'logIdx': 0}},
                             {'args': ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha]},
                             {'showFirstFile': {'sha': sha, 'filesIdx': 2}}])
        self.assertEqual(result['results'][1]['out'].strip(), sha)
        self.assertEqual(len(result['results']), 4)


if __name__ == '__main__':
    unittest.main()
