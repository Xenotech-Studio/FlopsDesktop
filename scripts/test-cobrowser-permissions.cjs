'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { createPermissionManager, capabilities } = require('../main/cobrowserPermissions');
function fixture(options = {}) {
  const wc = new EventEmitter(); wc.id = 1; wc.getURL = () => 'https://a.example.com/path'; wc.isDestroyed = () => false;
  const saved = [], stopped = [], answers = [];
  const manager = createPermissionManager({ profile: 'test', write: rows => saved.push(rows), stop: async pages => stopped.push(...pages), ...options });
  const details = { requestingUrl: 'https://embed.example.org/private', isMainFrame: false };
  const request = (permission = 'geolocation', more = {}) => manager.request(wc, permission, answer => answers.push(answer), { ...details, ...more });
  const answer = decision => manager.answer({ id: manager.list().requests[0]?.id, decision });
  return { wc, saved, stopped, answers, manager, request, answer, details };
}
test('unknown/worker permissions fail closed', () => {
  const f = fixture(); f.request('unknown'); assert.deepEqual(f.answers, [false]);
  assert.equal(f.manager.check(null, 'geolocation', 'https://embed.example.org'), false);
});
test('sanitized write agrees in check/request without prompt, tracking or persistence', () => {
  const f = fixture();
  assert.deepEqual(capabilities('clipboard-sanitized-write'), []);
  assert.equal(f.manager.check(f.wc, 'clipboard-sanitized-write', 'https://embed.example.org'), true);
  f.request('clipboard-sanitized-write');
  assert.deepEqual(f.answers, [true]);
  assert.deepEqual(f.manager.list().requests, []); assert.deepEqual(f.manager.list().records, []);
  assert.equal(f.saved.length, 0); assert.equal(f.wc.listenerCount('destroyed'), 0);
  assert.equal(f.manager.check(f.wc, 'clipboard-read', 'https://embed.example.org'), false);
});
test('both read variants still require consent; denial does not block writes', () => {
  for (const permission of ['clipboard-read', 'deprecated-sync-clipboard-read']) {
    const f = fixture(); assert.equal(f.manager.list().labels.clipboard, '读取剪贴板');
    assert.equal(f.manager.check(f.wc, permission, 'https://embed.example.org'), false);
    f.request(permission); assert.deepEqual(f.answers, []);
    assert.deepEqual(f.manager.list().requests[0].types, ['clipboard']);
    f.answer('deny'); f.request(permission); assert.deepEqual(f.answers, [false, false]);
    f.request('clipboard-sanitized-write'); assert.equal(f.answers.at(-1), true);
    assert.equal(f.manager.check(f.wc, 'clipboard-sanitized-write', 'https://embed.example.org'), true);
    assert.equal(f.manager.check(f.wc, permission, 'https://embed.example.org'), false);
  }
});
test('read grants retain scope and expire; write does not mint a read grant', () => {
  const f = fixture(); f.request('clipboard-read'); f.answer('once');
  assert.equal(f.manager.check(f.wc, 'deprecated-sync-clipboard-read', 'https://embed.example.org'), true);
  assert.equal(f.manager.check(f.wc, 'clipboard-read', 'https://other.test'), false);
  f.wc.emit('did-start-navigation', {});
  assert.equal(f.manager.check(f.wc, 'clipboard-read', 'https://embed.example.org'), false);
  f.request('clipboard-sanitized-write'); assert.deepEqual(f.manager.list().records, []);
});
test('write fails closed for missing, destroyed, foreign and non-HTTP(S) documents', () => {
  for (const change of [f => { f.wc = null; }, f => { f.wc.isDestroyed = () => true; }, f => { f.wc.getURL = () => 'file:///test'; }]) {
    const f = fixture(); change(f);
    assert.equal(f.manager.check(f.wc, 'clipboard-sanitized-write', 'https://embed.example.org'), false);
    f.manager.request(f.wc, 'clipboard-sanitized-write', value => assert.equal(value, false), f.details);
  }
  const f = fixture({ allowedPage: () => false }); f.request('clipboard-sanitized-write');
  assert.deepEqual(f.answers, [false]);
  assert.equal(f.manager.check(f.wc, 'clipboard-sanitized-write', 'https://embed.example.org'), false);
  const valid = fixture();
  valid.manager.request(valid.wc, 'clipboard-sanitized-write', value => assert.equal(value, false), {requestingUrl:'file:///test'});
});
test('media camera and microphone are separate; unknown media never expands scope', () => {
  assert.deepEqual(capabilities('media', { mediaType: 'video' }), ['camera']);
  assert.deepEqual(capabilities('media', { mediaTypes: ['audio', 'video'] }), ['microphone', 'camera']);
  assert.deepEqual(capabilities('media', { mediaType: 'unknown' }), []);
  assert.deepEqual(capabilities('display-capture'), ['screen']);
});
test('check cannot grant an unanswered request', () => {
  const f = fixture(); f.request();
  assert.equal(f.manager.check(f.wc, 'geolocation', 'https://embed.example.org'), false);
  assert.equal(f.answers.length, 0); f.answer('cancel'); assert.deepEqual(f.answers, [false]);
});
test('document grant agrees with check then expires on navigation', () => {
  const f = fixture(); f.request(); f.answer('once');
  assert.equal(f.manager.check(f.wc, 'geolocation', 'https://embed.example.org'), true);
  f.wc.emit('did-start-navigation', { isSameDocument: false });
  assert.equal(f.manager.check(f.wc, 'geolocation', 'https://embed.example.org'), false);
  assert.equal(f.saved.length, 0);
});
test('session grant survives navigation but is not persisted', () => {
  const f = fixture(); f.request(); f.answer('session'); f.wc.emit('did-start-navigation', {});
  assert.equal(f.manager.check(f.wc, 'geolocation', 'https://embed.example.org'), true); assert.equal(f.saved.length, 0);
});
test('persistent grant has device profile/request origin/top site/type boundary', () => {
  const f = fixture(); f.request(); f.answer('always');
  const [row] = f.saved[0]; assert.equal(row.topSite, 'https://example.com'); assert.equal(row.origin, 'https://embed.example.org');
  assert(!JSON.stringify(row).includes('/private'));
  assert.equal(f.manager.check(f.wc, 'notifications', row.origin), false);
  f.wc.getURL = () => 'https://other.test'; assert.equal(f.manager.check(f.wc, 'geolocation', row.origin), false);
});
test('reloaded grants are ignored for another profile', () => {
  const f = fixture(); f.request(); f.answer('always');
  const other = createPermissionManager({ profile: 'other', read: () => f.saved[0] });
  assert.equal(other.check(f.wc, 'geolocation', 'https://embed.example.org'), false);
});
test('destroy/navigation cancels pending exactly once; stale UI cannot authorize', () => {
  const f = fixture(); f.request(); const id = f.manager.list().requests[0].id;
  f.wc.emit('destroyed'); f.wc.emit('destroyed');
  assert.deepEqual(f.answers, [false]); assert.equal(f.manager.answer({ id, decision: 'always' }), false);
});
test('denial is remembered consistently; write failure fails closed', () => {
  const f = fixture(); f.request(); f.answer('deny'); f.request(); assert.deepEqual(f.answers, [false, false]);
  const bad = fixture({ write: () => { throw Error('disk'); } }); bad.request(); bad.answer('always');
  assert.deepEqual(bad.answers, [false]); assert.equal(bad.manager.check(bad.wc, 'geolocation', 'https://embed.example.org'), false);
});
test('revocation denies first and stops live documents; reset restores prompting', async () => {
  const f = fixture(); f.request('media', { mediaTypes: ['video'] }); f.answer('always');
  const id = f.manager.list().records[0].id;
  await f.manager.revoke(id); assert.deepEqual(f.stopped, [f.wc]);
  assert.equal(f.manager.check(f.wc, 'media', 'https://embed.example.org', { mediaType: 'video' }), false);
  await f.manager.reset(id); f.request('media', { mediaTypes: ['video'] }); assert.equal(f.manager.list().requests.length, 1); f.answer('cancel');
});
test('screen sharing requires explicit listed source; grants do not choose silently', () => {
  const f = fixture();
  f.manager.chooseScreen(f.wc, f.details, [{ id: 'screen:1', name: 'Screen' }], result => f.answers.push(result));
  const id = f.manager.list().requests[0].id;
  assert.equal(f.manager.answer({ id, decision: 'always', sourceId: 'forged' }), false);
  assert.equal(f.manager.answer({ id, decision: 'once', sourceId: 'screen:1' }), true);
  assert.deepEqual(f.answers, ['screen:1']);
  f.manager.chooseScreen(f.wc, f.details, [{ id: 'screen:1', name: 'Screen' }], () => {});
  assert.equal(f.manager.list().requests.length, 1); f.answer('cancel');
});
test('native requests time out without UI; duplicate pending requests denied', async () => {
  const f = fixture({ timeoutMs: 10 }); f.request(); f.request(); assert.deepEqual(f.answers, [false]);
  await new Promise(resolve => setTimeout(resolve, 20)); assert.deepEqual(f.answers, [false, false]);
});
