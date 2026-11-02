import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/cocoder-ui-core/git-util-ui-core/App.jsx';
import { createCocoderGitProvider } from '../../src/cocoder-ui-core/lib/cocoderGitAdapter/cocoderGitProvider.js';
import '../../src/cocoder-ui-core/git-util-ui-core/styles/index.js';
let state = 'unstaged';
const calls = [];
window.fetch = async (url, options) => {
  const body = JSON.parse(options.body);
  calls.push({ url, body });
  if (url.endsWith('/exec_command')) {
    if (body.command.includes("'add'")) state = 'staged';
    if (body.command.includes("'commit'")) state = 'clean';
    return { ok: true, json: async () => ({ stdout: 'GUCODE:0:0\n' }) };
  }
  if (url.endsWith('/read_files')) return { ok: true, json: async () => ({ results: [{ content: '' }] }) };
  if (!url.endsWith('/git_query')) throw Error('Unexpected transport: ' + url);
  const results = body.cmds.map(c => {
    let out = '';
    const args = c.args || [];
    if (args.includes('--show-toplevel')) out = '/fixture';
    else if (args[0] === 'status') out = state === 'clean' ? '' : state === 'staged' ? 'M  file.txt\n' : ' M file.txt\n';
    else if (args[0] === 'diff' && !args.includes('--name-status')) out = 'diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new\n';
    return { out, code: 0, truncated: false };
  });
  return { ok: true, json: async () => ({ ok: true, results }) };
};
const git = createCocoderGitProvider({ session: { server_base_url: 'http://fixture' }, deviceId: 'fixture', rootPath: '/fixture', channel: 'fixture' });
window.__gitFixture = { calls, state: () => state };
createRoot(document.getElementById('root')).render(<App gitUtilCtx={{ git, channel: 'fixture' }} />);
