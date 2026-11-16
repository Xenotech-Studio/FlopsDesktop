import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refreshModelCatalogue } from '../src/utils/refreshModelCatalogue.mjs';
function setup(overrides = {}) {
  const events = [], old = { all_models: { Old: 'old' } };
  let published = old, error = '';
  const args = { lock: { current: false }, connected: true, baseUrl: 'https://test.invalid/',
    getAuthHeaders: () => ({ Authorization: 'test-token', 'X-Flops-Device-Id': 'test-device' }),
    fetchImpl: async (url, init) => {
      events.push('POST');
      assert.equal(url, 'https://test.invalid/api/user/siwc/refresh-models');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['X-Flops-Device-Id'], 'test-device');
      assert.equal(init.headers.Authorization, 'test-token');
      return { ok: true, json: async () => ({ ok: true }) };
    },
    getConfig: async () => { events.push('GET'); return { all_models: { New: 'new' }, allowlist_ids: ['old'] }; },
    publish: value => { events.push('publish'); published = value; },
    setBusy: busy => events.push(busy), setError: value => { error = value; }, ...overrides,
  };
  return { args, events, old, published: () => published, error: () => error };
}
test('connected POST -> GET -> publish; disconnected only GET', async () => {
  for (const connected of [true, false]) {
    const env = setup({ connected });
    await refreshModelCatalogue(env.args);
    assert.deepEqual(env.events, connected ? [true, 'POST', 'GET', 'publish', false] : [true, 'GET', 'publish', false]);
    assert.deepEqual(env.published().allowlist_ids, ['old']);
    assert.equal(env.error(), '');
  }
});
test('POST/GET failure keeps old directory and exposes error; retry works', async () => {
  for (const overrides of [
    { fetchImpl: async () => ({ ok: false, status: 503 }) },
    { getConfig: async () => { throw Error('GET failed'); } },
    { getConfig: async () => ({ ok: false }) },
  ]) {
    const env = setup(overrides);
    await refreshModelCatalogue(env.args);
    assert.equal(env.published(), env.old);
    assert.ok(env.error());
    assert.equal(env.args.lock.current, false);
    assert.equal(env.events.at(-1), false);
    env.args.connected = false;
    env.args.getConfig = async () => ({ all_models: {} });
    await refreshModelCatalogue(env.args);
    assert.equal(env.error(), '');
  }
});
test('double click is blocked immediately; account switch prevents stale publication', async () => {
  let finish;
  let current = true;
  const env = setup({ isCurrent: () => current, connected: false, getConfig: () => new Promise(resolve => { finish = resolve; }) });
  const pending = refreshModelCatalogue(env.args);
  await refreshModelCatalogue(env.args);
  assert.deepEqual(env.events, [true]);
  current = false;
  finish({ all_models: {} });
  await pending;
  assert.equal(env.published(), env.old);
});

