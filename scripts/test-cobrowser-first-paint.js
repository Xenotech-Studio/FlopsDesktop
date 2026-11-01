'use strict';
// Pure Node regression tests: no Electron, network, or user profiles.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createFirstPaintGate } = require('../main/cobrowserFirstPaint');

function fixture(overrides = {}) {
  const wc = new EventEmitter();
  wc.isDestroyed = () => false;
  const win = { view: { webContents: wc, getVisible: () => true }, _navSeq: 0 };
  let created = 0, removed = 0, frames = 0;
  const gate = createFirstPaintGate({
    createCover: () => { created++; return { setVisible() {}, setBounds() {}, setBackgroundColor() {} }; },
    mountCover: () => true,
    removeCover: () => { removed++; },
    attached: () => true, eligible: () => true,
    frame: async () => { frames++; return true; },
    layout() {}, color: () => '#fff', ...overrides,
  });
  return { wc, win, gate, counts: () => ({ created, removed, frames }) };
}
function noListeners(wc) {
  for (const event of ['destroyed', 'dom-ready', 'did-finish-load', 'did-stop-loading']) {
    assert.equal(wc.listenerCount(event), 0, event);
  }
}
const bounds = { width: 800, height: 600 };
async function main() {
  for (const missing of [undefined, {}, { isDestroyed: () => true, on() {}, once() {}, removeListener() {} }]) {
    const f = fixture();
    f.win.view.webContents = missing;
    assert.equal(f.gate.track(f.win), false);
    assert.equal(f.counts().created, 0);
  }
  // Close before the first prepare/readback, with the getter already cleared.
  for (const clearProperty of [false, true]) {
    const f = fixture();
    assert.equal(f.gate.track(f.win), true);
    const destroyed = f.wc.listeners('destroyed')[0];
    if (clearProperty) f.win.view.webContents = undefined;
    assert.doesNotThrow(() => f.wc.emit('destroyed'));
    assert.doesNotThrow(() => destroyed());
    assert.doesNotThrow(() => f.wc.emit('destroyed'));
    f.gate.prepare(f.win, bounds, true);
    f.gate.afterLayout();
    assert.equal(f.counts().removed, 1);
    noListeners(f.wc);
  }
  // Failure after an emitter has actually added a listener must fully roll back.
  const partial = fixture();
  const on = partial.wc.on;
  partial.wc.on = function (event, listener) {
    on.call(this, event, listener);
    if (event === 'did-finish-load') throw new Error('registration failed');
    return this;
  };
  assert.equal(partial.gate.track(partial.win), false);
  noListeners(partial.wc);
  assert.equal(partial.counts().removed, 1);
  partial.wc.on = on;
  assert.equal(partial.gate.track(partial.win), true, 'retry after rollback');
  assert.equal(partial.gate.track(partial.win), true, 'duplicate track is a no-op');
  assert.equal(partial.counts().created, 2);
  partial.wc.emit('destroyed');
  noListeners(partial.wc);

  const failedCover = fixture({ createCover: () => ({ setVisible() { throw new Error('native view gone'); } }) });
  assert.equal(failedCover.gate.track(failedCover.win), false);
  assert.equal(failedCover.counts().removed, 1);
  noListeners(failedCover.wc);

  const duringSetup = fixture();
  duringSetup.wc.on = function (event, listener) {
    EventEmitter.prototype.on.call(this, event, listener);
    if (event === 'dom-ready') this.emit('destroyed');
    return this;
  };
  assert.equal(duringSetup.gate.track(duringSetup.win), false);
  assert.equal(duringSetup.counts().removed, 1);
  noListeners(duringSetup.wc);

  const brokenCleanup = fixture({ removeCover() { throw new Error('host gone'); } });
  brokenCleanup.gate.track(brokenCleanup.win);
  brokenCleanup.wc.removeListener = undefined;
  assert.doesNotThrow(() => brokenCleanup.wc.emit('destroyed'));
  assert.doesNotThrow(() => brokenCleanup.wc.emit('destroyed'));

  const closing = fixture();
  closing.gate.track(closing.win);
  closing.gate.prepare(closing.win, bounds, true);
  closing.gate.afterLayout();
  closing.win.view.webContents = undefined;
  closing.wc.emit('destroyed');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closing.counts().frames, 0, 'queued readback must not run after disposal');
  assert.equal(closing.counts().removed, 1);

  let finishFrame;
  const inFlight = fixture({ frame: () => new Promise(resolve => { finishFrame = resolve; }) });
  inFlight.gate.track(inFlight.win);
  inFlight.gate.prepare(inFlight.win, bounds, true);
  inFlight.gate.afterLayout();
  await Promise.resolve();
  inFlight.wc.emit('destroyed');
  finishFrame(true);
  await new Promise(resolve => setImmediate(resolve));
  inFlight.gate.afterLayout();
  assert.equal(inFlight.gate.ready(inFlight.win), false, 'late frame must not revive a closed gate');
  assert.equal(inFlight.counts().removed, 1);

  const normal = fixture();
  normal.gate.track(normal.win);
  normal.gate.prepare(normal.win, bounds, true);
  normal.gate.afterLayout();
  await new Promise(resolve => setImmediate(resolve));
  normal.gate.afterLayout();
  assert.equal(normal.gate.ready(normal.win), true);
  normal.wc.emit('destroyed');
  normal.gate.afterLayout();
  assert.equal(normal.counts().removed, 1);
  noListeners(normal.wc);
  console.log('PASS first-paint early close, missing target, setup rollback, duplicate cleanup, queued readback and normal completion');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
