"""Local real-Git comparison against committed legacy adapter; no production data or servers.
Run from FlopsDesktop: python3 scripts/benchmark-git-query.py [--shell-delay 0.5]
The optional delay simulates expensive rc initialization in a private shell wrapper.
"""
import argparse
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from python_core.executor.git_query import GitQueryService
from python_core.executor.git_environment import GitEnvironment
from python_core.executor.shell_runner import run_via_user_shell

parser = argparse.ArgumentParser()
parser.add_argument('--shell-delay', type=float, default=0)
parser.add_argument('--baseline', default='17e2cbd')
args = parser.parse_args()
with tempfile.TemporaryDirectory(prefix='flops-git-benchmark-') as directory:
    base = Path(directory)
    repo = base / 'repo'; repo.mkdir()
    def git(*argv):
        return subprocess.check_output(['git', '-C', str(repo), *argv], stderr=subprocess.PIPE)
    git('init', '-q')
    (repo / 'file.txt').write_text('old\n')
    git('add', '.')
    git('-c', 'user.name=Benchmark', '-c', 'user.email=benchmark@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture')
    (repo / 'file.txt').write_text('new\n')
    legacy = base / 'legacy'; legacy.mkdir()
    archive = subprocess.check_output(['git', '-C', str(ROOT / 'src/cocoder-ui-core'), 'archive', args.baseline])
    with tarfile.open(fileobj=io.BytesIO(archive)) as files:
        files.extractall(legacy, filter='data')
    # The adapter only needs the host event bus from the nested submodule.
    (legacy / 'git-util-ui-core').mkdir(exist_ok=True)
    (legacy / 'git-util-ui-core/hostEvents.js').write_text((ROOT / 'src/cocoder-ui-core/git-util-ui-core/hostEvents.js').read_text())
    wrapper = base / 'shell'
    shell = os.environ.get('SHELL', '/bin/zsh')
    import shlex
    wrapper.write_text(f'#!/bin/sh\nsleep {args.shell_delay}\nexec {shlex.quote(shell)} "$@"\n')
    wrapper.chmod(0o700)
    os.environ['SHELL'] = str(wrapper)
    service = GitQueryService(base / 'cache')
    counts = {'shell': 0, 'query': 0, 'read_files': 0, 'probe_shells': 0}
    original_probe = GitEnvironment._probe
    def counted_probe(environment):
        counts['probe_shells'] += 1
        return original_probe(environment)
    GitEnvironment._probe = counted_probe
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            try:
                if self.path.endswith('/git_query'):
                    counts['query'] += 1
                    value = service.query(body, Path)
                elif self.path.endswith('/exec_command'):
                    counts['shell'] += 1
                    proc, reader, result = run_via_user_shell(body['command'], str(repo))
                    reader.start(); proc.wait(timeout=30); reader.join(timeout=15)
                    value = {'ok': True, 'stdout': result.get('stdout', '')[-12000:], 'exit_code': proc.returncode}
                elif self.path.endswith('/read_files'):
                    counts['read_files'] += 1
                    value = {'ok': True, 'results': [{'content': Path(p).read_text()[:200000]} for p in body['paths']]}
                else:
                    raise ValueError(self.path)
            except Exception as error:
                value = {'ok': False, 'error': str(error)}
            data = json.dumps(value).encode()
            self.send_response(200); self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(data)))
            self.end_headers(); self.wfile.write(data)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    runner = base / 'runner.mjs'
    runner.write_text('''
import { pathToFileURL } from 'node:url';
const { createCocoderGitProvider } = await import(pathToFileURL(process.argv[2]));
const p = createCocoderGitProvider({ session: { server_base_url: process.argv[3] }, deviceId: 'benchmark', rootPath: process.argv[4], notify: message => { throw Error(message); } });
const start = performance.now();
const [panel, local] = await Promise.all([p.getPanelData(), p.getLocalChanges()]);
if (!panel || !local || local.unstaged.length !== 1) throw Error('Missing initial state');
const diff = await p.getFileDiff({path:'file.txt'});
if (!diff?.content.includes('+new')) throw Error('Missing diff');
console.log(JSON.stringify({first_diff_ms:Math.round(performance.now()-start)}));
''')
    report = []
    try:
        for label, source in [('legacy', legacy), ('native-cold', ROOT / 'src/cocoder-ui-core'), ('native-restart-cache', ROOT / 'src/cocoder-ui-core')]:
            counts.update(shell=0, query=0, read_files=0, probe_shells=0)
            if label == 'native-restart-cache':
                service.close(); service = GitQueryService(base / 'cache')
            command = ['node', str(runner), str(source / 'lib/cocoderGitAdapter/cocoderGitProvider.js'), f'http://127.0.0.1:{server.server_port}', str(repo)]
            result = subprocess.run(command, capture_output=True, text=True, check=True)
            report.append({'mode': label, **json.loads(result.stdout.strip()), **counts})
        print(json.dumps({'shell_delay_seconds': args.shell_delay, 'results': report}, indent=2))
    finally:
        server.shutdown(); server.server_close(); service.close()
