const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// 假 Core：记录收到的路径，按路由返回业务 404 / 通用 404 / 非 Core 的 HTML 404。
const hits = [];
const server = http.createServer((req, res) => {
  hits.push(req.url);
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url.startsWith('/core/gone')) return json(404, { ok: false, error: 'device not found' });
  if (req.url.startsWith('/core/legacy')) return json(404, { ok: false, error: 'Not found' });
  if (req.url.startsWith('/v1/legacy')) return json(200, { ok: true, legacy: true });
  if (req.url.startsWith('/core/foreign') || req.url.startsWith('/v1/foreign')) {
    res.writeHead(404, { 'Content-Type': 'text/html' });
    return res.end('<html>nope</html>');
  }
  return json(404, { ok: false, error: 'Not found' });
});

let requestRuntime;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${server.address().port}`;
  ({ requestRuntime } = require('../bridge/runtimeClient.js'));
});
test.after(() => server.close());
test.beforeEach(() => { hits.length = 0; });

test('business 404 is thrown as-is without a /v1 retry', async () => {
  await assert.rejects(requestRuntime('/core/gone/x'), (error) => {
    assert.equal(error.message, 'device not found');
    assert.equal(error.status, 404);
    assert.equal(error.coreError, true);
    return true;
  });
  assert.deepEqual(hits, ['/core/gone/x']);
});

test('route-missing 404 still falls back to the legacy /v1 path', async () => {
  assert.deepEqual(await requestRuntime('/core/legacy/x'), { ok: true, legacy: true });
  assert.deepEqual(hits, ['/core/legacy/x', '/v1/legacy/x']);
});

test('non-Core 404 is not marked as a Core error', async () => {
  await assert.rejects(requestRuntime('/core/foreign/x'), (error) => {
    assert.equal(error.status, 404);
    assert.equal(error.coreError, false);
    return true;
  });
});
