const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createQuickOpenDispatch } = require('../main/quickOpenDispatch');
const bindings = require('../main/quickOpenGlobalShortcut');
function fixture() {
  const ipcMain = new EventEmitter(), wc = new EventEmitter();
  const commands = [], calls = [];
  let foreground = true, destroyed = false;
  wc.isDestroyed = () => destroyed;
  wc.send = (_channel, command) => commands.push(command);
  const win = { webContents: wc, isDestroyed: () => destroyed, isFocused: () => foreground, isMinimized: () => false };
  const router = createQuickOpenDispatch({ ipcMain, getMainWindow: () => win, openLegacy: async () => { calls.push('open'); } });
  const ready = () => ipcMain.emit('app:quick-open-ready', { sender: wc });
  const reply = (command, result, sender = wc) => ipcMain.emit('app:quick-open-result', { sender }, { id: command.id, result });
  return { router, wc, commands, calls, ready, reply, focus: value => { foreground = value; }, destroy: () => { destroyed = true; wc.emit('destroyed'); } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test('buffers until ready; snapshots focus before any window activation', async () => {
  const f = fixture(); f.focus(false);
  const done = f.router.trigger(); await tick(); assert.equal(f.commands.length, 0);
  f.focus(true); f.ready(); assert.equal(f.commands[0].foreground, false);
  f.reply(f.commands[0], 'open'); await done; assert.deepEqual(f.calls, ['open']);
});
test('serializes distinct presses; ignores replies from another renderer', async () => {
  const f = fixture(); f.ready(); const a = f.router.trigger(), b = f.router.trigger(); await tick();
  assert.equal(f.commands.length, 1); f.reply(f.commands[0], 'open', {}); await tick(); assert.equal(f.commands.length, 1);
  f.reply(f.commands[0], 'handled'); await a; await tick(); assert.equal(f.commands.length, 2);
  f.reply(f.commands[1], 'handled'); await b; assert.deepEqual(f.calls, []);
});
test('destroyed renderer cancels queued presses instead of creating a new target', async () => {
  const f = fixture(); f.ready(); const a = f.router.trigger(), b = f.router.trigger(); await tick();
  f.destroy(); await Promise.all([a,b]); assert.deepEqual(f.calls, []); assert.equal(f.commands.length, 1);
});
test('initial navigation before readiness does not drop the first open', async () => {
  const f = fixture(); const pending = f.router.request({ isDestroyed: () => false, webContents: f.wc }, 'open');
  f.wc.emit('did-start-navigation', {}, 'file:///initial', false, true); f.ready();
  assert.equal(f.commands[0].action, 'open'); f.reply(f.commands[0], 'handled'); assert.equal(await pending, 'handled');
});
test('binding defaults, configurable primary and backup remain unchanged', () => {
  assert.equal(bindings.DEFAULT_PRIMARY, 'Shift+Space'); assert.equal(bindings.SECONDARY, 'Control+Shift+G');
  for (const primary of ['Alt+Space', 'Shift+Space', 'Control+Alt+K', 'Control+Shift+G']) {
    const registered = [], callback = () => {};
    bindings.registerQuickOpenGlobalShortcuts({ unregister() {}, register(key, fn) { registered.push([key, fn]); return true; } }, { readWindowCloseSetting: () => ({ quickOpenGlobalPrimaryAccelerator: primary }) }, callback);
    assert.deepEqual(registered.map(([key]) => key), primary === bindings.SECONDARY ? [primary] : [primary, bindings.SECONDARY]);
    assert.ok(registered.every(([, fn]) => fn === callback));
  }
});
