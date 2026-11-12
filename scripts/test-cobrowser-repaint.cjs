'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const acorn = require('acorn');
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = acorn.parse(source, { ecmaVersion: 'latest' });
function fixture() {
  const functions = ['schedulePageRepaint', 'pageBounds', 'observePresentationWindow'].map(name => {
    const n = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name);
    assert(n, name); return source.slice(n.start, n.end);
  }).join('\n');
  const jobs = [], logs = [], listeners = {};
  let paints = 0, bounds = { x: 0, y: 0, width: 800, height: 600 };
  const win = { id: 'a', _shown: true, view: { visible: true, dead: false,
    webContents: { isDestroyed: () => win.view.dead, invalidate: () => paints++ },
    getVisible: () => win.view.visible, getBounds: () => bounds, setBounds: b => { bounds = b; } } };
  const host = { isDestroyed: () => false, on: (event, fn) => { listeners[event] = fn; } };
  const state = { private: false, overlay: false, attached: true, conv: { bounds } };
  const s = { windows: new Map([[win.id, win]]), embeddedPrivateBrowser: { blocksOrdinary: () => state.private },
    navigationOverlay: () => state.overlay, presentingConvForWindow: () => state.conv,
    hasArea: b => b.width > 0 && b.height > 0, getMainWindow: () => host,
    viewAttached: () => state.attached, presentationWindows: new WeakSet(), applyBounds: () => s.schedulePageRepaint(win),
    logView: (event, fields) => logs.push({ event, ...fields }), setTimeout: fn => jobs.push(fn) };
  vm.createContext(s); vm.runInContext(functions, s);
  return { s, win, state, logs, listeners, paints: () => paints, flush: () => { while (jobs.length) jobs.shift()(); } };
}
test('same bounds do not represent damage; explicit repaint is coalesced after layout', () => {
  const f = fixture();
  assert.equal(f.s.pageBounds(f.win, f.win.view.getBounds(), 'same'), false);
  f.s.schedulePageRepaint(f.win); f.s.schedulePageRepaint(f.win);
  assert.equal(f.paints(), 0); f.flush(); assert.equal(f.paints(), 1);
  assert.equal(f.logs.filter(e => e.event === 'repaint').length, 1);
});
for (const [name, change] of [
  ['tab switched away', f => { f.state.conv = null; }],
  ['zero viewport', f => { f.state.conv.bounds = { width: 0, height: 0 }; }],
  ['hidden view', f => { f.win.view.visible = false; }],
  ['detached view', f => { f.state.attached = false; }],
  ['closed page', f => { f.win.view.dead = true; }],
  ['replaced page', f => { f.s.windows.set('a', {}); }],
  ['private presentation', f => { f.state.private = true; }],
  ['navigation error', f => { f.state.overlay = true; }],
]) test('queued repaint skips ' + name, () => {
  const f = fixture(); f.s.schedulePageRepaint(f.win); change(f); f.flush(); assert.equal(f.paints(), 0);
});
test('optional API absence and native destruction race do not escape', () => {
  const f = fixture(); delete f.win.view.webContents.invalidate;
  f.s.schedulePageRepaint(f.win); assert.doesNotThrow(f.flush);
  f.win.view.webContents.invalidate = () => { throw Error('destroyed native wrapper'); };
  f.s.schedulePageRepaint(f.win); assert.doesNotThrow(f.flush);
  assert(f.logs.some(e => e.event === 'repaint-failed'));
});
test('window show/restore requests a repaint even if bounds and selection are unchanged', () => {
  const f = fixture(); f.s.observePresentationWindow(); f.s.observePresentationWindow();
  for (const event of ['show', 'restore']) {
    f.win._shown = true; f.listeners[event](); assert.equal(f.win._shown, false); f.flush();
  }
  assert.equal(f.paints(), 2);
});
