'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { fixture } = require('./private-browser-fixture.cjs');
const { webUrl } = require('../main/cobrowserPrivate');
test('private start is blank with no preload or native home; HTTP navigation resumes its own view', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.layout(1);
  assert.equal(f.pages[0].webContents.getURL(), 'about:blank');
  assert.equal(f.pages[0].options.webPreferences.preload, undefined);
  assert.equal(f.pages[0].visible, false);
  assert.equal(f.controller.blocksOrdinary(), true);
  assert.equal((await f.call('navigate', { url: 'flops://newtab' })).ok, false);
  await f.call('navigate', { url: 'https://private.invalid' });
  assert.equal(f.pages[0].visible, true);
});
test('private tabs share one memory session within a conversation, never a preload', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.call('new');
  assert.equal(f.sessions.length, 1); assert(!f.sessions[0].partition.startsWith('persist:'));
  for (const p of f.pages) { assert.equal(p.options.webPreferences.session, f.sessions[0]); assert.equal(p.options.webPreferences.preload, undefined); assert.equal(p.options.webPreferences.sandbox, true); }
});
test('last close retires memory partition; subsequent group gets a fresh identity', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); await f.call('close'); await f.call('new');
  assert.notEqual(f.sessions[0].partition, f.sessions[1].partition); assert.equal(f.sessions[0].cleared.length, 4);
});
test('popup remains in its conversation partition', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new');
  const popup = f.pages[0].webContents.popup({ url: 'https://example.invalid' });
  assert.equal(popup.action, 'allow'); popup.createWindow({});
  assert.equal(f.pages[1].options.webPreferences.session, f.sessions[0]);
});
test('enhanced mode warns without disabling private browsing', async () => {
  const f = fixture({ enhanced: true }); await f.call('bind'); await f.call('new');
  assert(f.state().enhanced); assert.equal(f.state().tabs.length, 1);
});
test('host close disposes every associated conversation, idempotently', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new');
  await f.call('bind', { conversationId: 'b', owner: 'b' }); await f.call('new', { conversationId: 'b', owner: 'b' });
  f.host.dead = true; f.host.emit('closed'); f.host.emit('closed'); await new Promise(r => setImmediate(r));
  assert(f.pages.every(p => p.webContents.dead)); assert(f.sessions.every(s => s.cleared.length === 4));
});
test('downloads blocked and non-HTTP(S) navigation rejected', async () => {
  const f = fixture(); await f.call('bind'); await f.call('new'); let prevented = false;
  f.sessions[0]['will-download']({ preventDefault() { prevented = true; } }); assert(prevented);
  for (const url of ['file:///tmp/x','javascript:alert(1)','data:text/html,x','https://a:b@example.invalid']) assert.equal(webUrl(url), null);
});
