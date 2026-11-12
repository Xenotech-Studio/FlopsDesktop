import test from 'node:test';
import assert from 'node:assert/strict';
import { isFlopsApiRequest, withDeviceAttribution } from '../src/lib/deviceAttribution.mjs';

const context = { base: 'https://flops.test', deviceId: 'source-A', pageUrl: 'http://localhost:4000/' };
test('only configured API origin and path receive attribution', () => {
  for (const url of ['https://other.test/api/doc', 'https://flops.test.evil/api/doc', 'http://flops.test/api/doc',
    'https://flops.test/assets/a', 'https://flops.test/apievil', '/api/doc', 'data:text/plain,hello']) {
    const init = { method: 'POST' };
    assert.equal(withDeviceAttribution(url, init, context), init, url);
  }
  for (const path of ['/api', '/api/tree/item', '/api/flowdoc/doc/test/snapshot', '/api/flowdoc/doc/test/rollback', '/api/flowtask/tasks']) {
    assert.equal(withDeviceAttribution(`${context.base}${path}`, {}, context).headers.get('X-Flops-Device-Id'), 'source-A');
  }
  assert.equal(isFlopsApiRequest('https://flops.test/prefix/api/doc', 'https://flops.test/prefix/', context.pageUrl), true);
  assert.equal(isFlopsApiRequest('https://flops.test/api/doc', 'https://flops.test/prefix/', context.pageUrl), false);
});
test('Request authorization, body, and target B survive while stale origin is corrected', async () => {
  const request = new Request('https://flops.test/api/agent', { method: 'POST', headers: {
    Authorization: 'test-only', 'X-Flops-Device-Id': 'stale', 'Content-Type': 'application/json',
  }, body: JSON.stringify({ device_id: 'target-B' }) });
  const init = withDeviceAttribution(request, undefined, context);
  const sent = new Request(request, init);
  assert.equal(sent.headers.get('Authorization'), 'test-only');
  assert.equal(sent.headers.get('X-Flops-Device-Id'), 'source-A');
  assert.deepEqual(await sent.json(), { device_id: 'target-B' });
});
test('explicit init Headers override Request headers and missing device stays compatible', () => {
  const request = new Request('https://flops.test/api/doc', { headers: { Authorization: 'old' } });
  const init = { headers: new Headers({ Authorization: 'fresh', 'X-Flops-Device-Id': 'stale' }), signal: new AbortController().signal };
  const next = withDeviceAttribution(request, init, { ...context, deviceId: '' });
  assert.equal(next.headers.get('Authorization'), 'fresh');
  assert.equal(next.headers.has('X-Flops-Device-Id'), false);
  assert.equal(next.signal, init.signal);
  assert.equal(init.headers.get('X-Flops-Device-Id'), 'stale');
});
