'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDataManager, domainOf, LEGACY } = require('../main/cobrowserData');
function fixture() {
  const calls = [];
  let cookies = [{ domain: '.example.co.uk', value: 'SECRET', name: 'SECRET_NAME', secure: true }];
  const ses = { getStoragePath: () => null, cookies: { get: async () => cookies },
    clearData: async x => { calls.push(x); if (x.dataTypes.includes('cookies')) cookies = []; },
    clearStorageData: async x => calls.push(x), clearCache: async () => calls.push('http'), getCacheSize: async () => 0 };
  const manager = createDataManager({ session: () => ses, userData: '/fixture-only', tabs: () => [{ id: 1, url: 'https://a.example.co.uk/path?secret=abc' }, { id: 2, url: 'https://b.example.co.uk/' }],
    measure: async () => ({ usage: 0, breakdown: [{ type: 'indexeddb', bytes: 0 }] }), clearSessionStorage: async x => calls.push({ sessionStorage: x }) });
  return { manager, calls, ses };
}
test('site inventory never exposes Cookie name/value or URL paths', async () => {
  const text = JSON.stringify(await fixture().manager.inventory());
  assert(!text.includes('SECRET')); assert(!text.includes('path?')); assert(!text.includes('abc'));
});
test('scope uses public suffix boundaries and matches sibling tabs', () => {
  assert.equal(domainOf('https://a.example.co.uk'), 'example.co.uk');
  const plan = fixture().manager.prepare({ action: 'cookies', origin: 'https://a.example.co.uk' });
  assert.equal(plan.tabs.length, 2); assert(plan.message.includes('兄弟子域'));
});
test('agents cannot overlap confirmation/clear; active agent prevents prepare', async () => {
  const { manager } = fixture();
  const done = manager.beginAgent();
  assert.throws(() => manager.prepare({ action: 'httpCache' })); done(); done();
  const plan = manager.prepare({ action: 'httpCache' });
  assert.throws(() => manager.beginAgent());
  await manager.commit(plan.token); manager.beginAgent()();
});
test('cookies only clears cookies, verifies count; replay rejected', async () => {
  const { manager, calls } = fixture();
  const plan = manager.prepare({ action: 'cookies', origin: 'https://a.example.co.uk' });
  const result = await manager.commit(plan.token);
  assert.deepEqual(calls[0].dataTypes, ['cookies']); assert.equal(result.verification[0].remaining, 0);
  await assert.rejects(manager.commit(plan.token));
});
test('site cache and global HTTP cache are distinct', async () => {
  const { manager, calls } = fixture();
  await manager.commit(manager.prepare({ action: 'cache', origin: 'https://example.org' }).token);
  assert.deepEqual(calls[0], { origins: ['https://example.org'], dataTypes: ['cache'] });
  await manager.commit(manager.prepare({ action: 'httpCache' }).token); assert.equal(calls[1], 'http');
});
test('website data includes quota stores, CacheStorage and live SessionStorage', async () => {
  const { manager, calls } = fixture();
  const result = await manager.commit(manager.prepare({ action: 'data', origin: 'https://example.org' }).token);
  assert(calls[0].dataTypes.includes('fileSystems')); assert(calls[0].dataTypes.includes('serviceWorkers'));
  assert.deepEqual(calls[1].storages, ['cachestorage']); assert(calls[2].sessionStorage);
  assert.equal(result.fullyVerified, false);
});
test('native failure releases pause; forged confirmations cannot clear', async () => {
  const { manager, calls, ses } = fixture();
  await assert.rejects(manager.commit('forged')); assert.equal(calls.length, 0);
  ses.clearCache = async () => { throw Error('failure'); };
  await assert.rejects(manager.commit(manager.prepare({ action: 'httpCache' }).token)); manager.beginAgent()();
});
test('legacy targets cannot escape fixed directory or include current partition', () => {
  for (const name of ['flopsbrowser', '../flopsbrowser', 'flopsbrowser%3A../../x', '/']) assert(!LEGACY.test(name));
  assert(LEGACY.test('flopsbrowser%3A' + 'a'.repeat(32)));
});
