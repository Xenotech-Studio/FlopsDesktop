// node --test scripts/test-external-wait-requests.cjs
// Pure broker for window.flops.waitForTask (backend mode): no Electron, network or settings.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createExternalWaitRequests, parseWaitRequest } = require('../main/externalWaitRequests');
const grants = require('../main/cobrowserWebApiGrants');

const origin = 'https://shop.example.test';
const ctx = (extra = {}) => ({ windowId: 'w1', documentId: 7, documentUrl: origin + '/orders', origin, conversationId: 'conv-a', ...extra });
const raw = (extra = {}) => JSON.stringify({ schemaVersion: 1, mode: 'backend', title: '导出报表', ...extra });
const tick = () => new Promise(r => setImmediate(r));

function fixture(over = {}) {
  let list = [];
  const calls = { authorize: [], revoke: [] };
  let current = true;
  const broker = createExternalWaitRequests({
    notify: x => { list = x; },
    isCurrent: () => current,
    authorize: async (context, parsed) => { calls.authorize.push({ context, parsed }); return over.result || { ok: true, waitId: 'xw_1', claimCode: 'fxc_code', claimExpiresAt: 'soon', endpoint: 'https://flops.test/api/external-waits' }; },
    revoke: async id => { calls.revoke.push(id); },
    ...over.opts,
  });
  return { broker, calls, get list() { return list; }, setCurrent(v) { current = v; },
    act(action, extra = {}) { return broker.action({ id: list[0]?.id, conversationId: list[0]?.conversationId, action, ...extra }); } };
}

test('strict params for both modes', () => {
  assert.equal(parseWaitRequest(raw({ mode: 'frontend' })).mode, 'frontend');
  for (const bad of [{ schemaVersion: 2 }, { mode: 'x' }, { title: '' }, { title: 'a'.repeat(121) }, { requestId: 'a b' },
    { leaseSeconds: 1.5 }, { leaseSeconds: -1 }, { conversationId: 'steal' }, { endpoint: 'x' }, { description: 'd'.repeat(1001) }]) {
    assert.throws(() => parseWaitRequest(raw(bad)), undefined, JSON.stringify(bad));
  }
  assert.throws(() => parseWaitRequest('x'.repeat(16 * 1024 + 1)), { reason: 'payload_too_large' });
  assert.equal(parseWaitRequest(raw({ title: 'a‮b' })).title, 'ab'); // bidi override stripped
});

test('no persisted grant can ever cover waitForTask', () => {
  const all = [{ origin, ...grants.webApiGrantSelection('all-current'), at: 1 }, { origin, scopes: ['*', 'waitForTask'], at: 1 }];
  assert.equal(grants.webApiGranted(all, origin, 'waitForTask'), false);
  assert.ok(grants.PER_REQUEST_WEB_API_SCOPES.includes('waitForTask'));
  assert.ok(!grants.COBROWSER_WEB_API_SCOPES.includes('waitForTask'));
  assert.ok(!grants.normalizeWebApiGrants(all).some(g => g.scopes.includes('waitForTask')));
});

test('approve binds the request-time conversation/origin and returns only the receipt', async () => {
  const f = fixture();
  const p = f.broker.request(raw({ requestId: 'click-1', leaseSeconds: 60 }), ctx());
  assert.equal(f.list.length, 1);
  assert.deepEqual(Object.keys(f.list[0]).sort(), ['conversationId', 'description', 'id', 'leaseSeconds', 'maxDurationSeconds', 'mode', 'origin', 'title', 'windowId']);
  assert.deepEqual(f.act('approve'), { success: true });
  const result = await p;
  assert.deepEqual(result, { success: true, waitId: 'xw_1', claimCode: 'fxc_code', claimExpiresAt: 'soon', endpoint: 'https://flops.test/api/external-waits', requestId: 'click-1' });
  assert.equal(f.calls.authorize[0].context.conversationId, 'conv-a');
  assert.equal(f.calls.authorize[0].context.origin, origin);
  assert.equal(f.calls.authorize[0].parsed.requestId, 'click-1');
  assert.equal(f.list.length, 0);
});

test('nothing is issued without a click; decline and timeout are plain negatives', async () => {
  const f = fixture({ opts: { timeoutMs: 20 } });
  const p = f.broker.request(raw(), ctx());
  assert.equal(f.calls.authorize.length, 0);
  f.act('cancel', { reason: 'declined' });
  assert.equal((await p).reason, 'declined');
  const t = await f.broker.request(raw(), ctx());
  assert.equal(t.reason, 'timeout');
  assert.equal(f.calls.authorize.length, 0);
});

test('no conversation, busy tab, rate limit and request id conflicts', async () => {
  const f = fixture();
  assert.equal((await f.broker.request(raw(), ctx({ conversationId: null }))).reason, 'no_conversation');
  assert.equal((await f.broker.request(raw(), ctx({ origin: 'file:///x' }))).reason, 'unavailable');
  const first = f.broker.request(raw({ requestId: 'r' }), ctx());
  assert.equal(f.broker.request(raw({ requestId: 'r' }), ctx()), first); // same click retried → same promise
  assert.equal((await f.broker.request(raw({ requestId: 'r', title: '别的' }), ctx())).reason, 'request_conflict');
  assert.equal((await f.broker.request(raw(), ctx())).reason, 'busy');
  f.act('cancel');
  await first;
});

test('navigation or conversation switch before approval cancels; after approval revokes the minted wait', async () => {
  const f = fixture();
  const p = f.broker.request(raw(), ctx());
  f.setCurrent(false); // page navigated / other conversation now presents the tab
  assert.equal(f.act('approve').reason, 'cancelled');
  assert.equal((await p).reason, 'cancelled');
  assert.equal(f.calls.authorize.length, 0);

  let release;
  const slow = fixture({ opts: { authorize: async () => { await new Promise(r => { release = r; }); return { ok: true, waitId: 'xw_late', claimCode: 'fxc_x', endpoint: 'e' }; } } });
  const q = slow.broker.request(raw(), ctx());
  slow.act('approve');
  slow.broker.abort('w1'); // navigation while the server call is in flight
  assert.equal((await q).reason, 'cancelled');
  release(); await tick(); await tick();
  assert.deepEqual(slow.calls.revoke, ['xw_late']);

  const raced = fixture();
  const r = raced.broker.request(raw(), ctx());
  raced.act('approve');
  raced.setCurrent(false); // switched between approval and server reply
  assert.equal((await r).reason, 'cancelled');
  await tick();
  assert.deepEqual(raced.calls.revoke, ['xw_1']);
});

test('server errors map to page reasons without leaking account details', async () => {
  for (const [error, reason] of [['quota', 'quota'], ['conversation_not_found', 'unavailable'], ['unsupported_mode', 'unsupported_mode'], [undefined, 'unavailable']]) {
    const f = fixture({ result: { ok: false, error } });
    const p = f.broker.request(raw(), ctx());
    f.act('approve');
    const res = await p;
    assert.equal(res.success, false);
    assert.equal(res.reason, reason);
    assert.ok(!JSON.stringify(res).includes('conv-a'));
  }
});

test('only the request-time conversation can act on the card', async () => {
  const f = fixture();
  const p = f.broker.request(raw(), ctx());
  assert.equal(f.broker.action({ id: f.list[0].id, conversationId: 'conv-b', action: 'approve' }).reason, 'cancelled');
  assert.equal(f.list.length, 1);
  f.act('cancel');
  await p;
});

test('automatic withdrawal is cancelled, only the user decline is declined', async () => {
  const f = fixture();
  const p = f.broker.request(raw(), ctx());
  f.act('cancel'); // card withdrawn by a tab/conversation switch
  assert.equal((await p).reason, 'cancelled');
});

test('frontend updates bind to the approved tab, origin, document and session', async () => {
  const calls = [];
  const f = fixture({
    result: { ok: true, waitId: 'xw_front', leaseExpiresAt: 'soon', heartbeatIntervalMs: 15000, claimCode: 'hidden' },
    opts: { update: async (...args) => { calls.push(args); return { ok: true, leaseExpiresAt: 'later' }; } },
  });
  const p = f.broker.request(raw({ mode: 'frontend', requestId: 'front' }), ctx());
  f.act('approve');
  assert.deepEqual(await p, { success: true, mode: 'frontend', waitId: 'xw_front', leaseExpiresAt: 'soon',
    heartbeatIntervalMs: 15000, requestId: 'front' });
  const rawUpdate = JSON.stringify({ waitId: 'xw_front', options: { progress: { percent: 42 } } });
  const heartbeat = context => f.broker.report('heartbeat', rawUpdate, context);
  for (const extra of [{ windowId: 'w2' }, { documentId: 8 }, { origin: 'https://else.test' }, { session: 1 }]) {
    assert.equal((await heartbeat(ctx(extra))).reason, 'forbidden');
  }
  assert.equal(calls.length, 0);
  assert.equal((await heartbeat(ctx({ conversationId: 'conv-b' }))).success, true);
  assert.deepEqual(calls[0].slice(0, 3), ['xw_front', 'heartbeat', { progress: { percent: 42 } }]);
  assert.equal(calls[0][3].context.conversationId, 'conv-a');
  f.broker.abort('w1');
  assert.equal((await heartbeat(ctx())).reason, 'forbidden');
});

test('backend approval forwards optional notificationSealPubkey when provided', async () => {
  const f = fixture({
    result: {
      ok: true, waitId: 'xw_seal', claimCode: 'fxc_seal', claimExpiresAt: '2026-12-07T00:00:00Z',
      endpoint: 'https://flops.test/api/external-waits', notificationSealPubkey: 'A'.repeat(43),
    },
  });
  const p = f.broker.request(raw({ requestId: 'seal-1' }), ctx());
  assert.equal(f.act('approve').success, true);
  const res = await p;
  assert.equal(res.success, true);
  assert.equal(res.notificationSealPubkey, 'A'.repeat(43));
});
