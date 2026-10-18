// Real HTTP + production manager; private temporary cache, never a user endpoint.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBookmarkManager } = require('../main/cobrowserBookmarks');
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-bookmark-http-'));
  let mode = 'ok', records = [], writes = 0;
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'timeout') return;
    if (mode === 'disconnect') { req.socket.destroy(); return; }
    if (/^\d+$/.test(mode)) { res.writeHead(Number(mode)); res.end(JSON.stringify({ detail: 'Not Found internal secret-test-token' })); return; }
    if (mode === 'malformed') { res.end('{"ok":true}'); return; }
    if (req.method === 'POST') {
      const input = JSON.parse(body); writes++;
      const item = { ...input, id: input.id || 'probe-id' };
      records = [item]; res.end(JSON.stringify({ ok: true, bookmark: item }));
    } else if (req.method === 'DELETE') { records = []; res.end('{"ok":true,"deleted":true}'); }
    else res.end(JSON.stringify({ ok: true, bookmarks: records }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = createBookmarkManager({ app: { getPath: () => dir }, getServer: () => ({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'secret-test-token' }), timeoutMs: 100 });
  try {
    const input = { url: 'https://www.bilibili.com/video/probe', title: 'private-test-title', iconUrl: 'https://example.test/icon.png' };
    assert.ok((await manager.upsert(input)).ok);
    assert.ok((await manager.upsert({ ...input, id: 'probe-id', title: 'edited' })).ok);
    assert.equal(records.length, 1); assert.equal(writes, 2);
    const cached = JSON.stringify(manager.readCache());
    for (const status of [404, 401, 500]) {
      mode = String(status); const result = await manager.upsert(input);
      assert.equal(result.ok, false); assert.equal(result.status, status);
      assert.doesNotMatch(result.error, /internal|secret-test-token/);
      assert.equal(JSON.stringify(manager.readCache()), cached);
    }
    mode = 'malformed'; assert.equal((await manager.upsert(input)).code, 'INVALID_RESPONSE');
    mode = 'disconnect'; assert.equal((await manager.upsert(input)).code, 'NETWORK_ERROR');
    mode = 'timeout'; assert.equal((await manager.upsert(input)).code, 'TIMEOUT');
    mode = 'ok'; assert.ok((await manager.remove('probe-id')).ok);
    assert.equal(records.length, 0);
    const log = fs.readFileSync(path.join(dir, 'cobrowser-bookmark-diagnostics.jsonl'), 'utf8');
    assert.doesNotMatch(log, /secret-test-token|private-test-title|bilibili/);
    console.log('PASS isolated HTTP save/update/delete, 404/401/500, malformed 200, timeout, privacy-safe diagnostics', dir);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; });
