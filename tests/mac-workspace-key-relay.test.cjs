const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { installMacWorkspaceKeyRelay } = require('../main/macWorkspaceKeyRelay');

function setup(options = {}) {
  const wc = new EventEmitter();
  const sent = [];
  const host = { isDestroyed: () => false, send: (channel, data) => sent.push({ channel, data }) };
  installMacWorkspaceKeyRelay(wc, host, { platform: 'darwin', ...options });
  const emit = (input) => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    wc.emit('before-input-event', event, input);
    return event;
  };
  return { wc, sent, emit };
}

test('physical Backquote finishes once when Command is released first', () => {
  const { sent, emit } = setup();
  assert.equal(emit({ type:'keyDown', key:'·', code:'Backquote', meta:true }).prevented, true);
  assert.equal(emit({ type:'keyUp', key:'Meta', code:'MetaLeft', meta:false }).prevented, true);
  assert.equal(emit({ type:'keyUp', key:'·', code:'Backquote', meta:false }).prevented, false);
  assert.deepEqual(sent.map(({data}) => [data.type, data.code]), [
    ['keydown', 'Backquote'], ['keyup', 'MetaLeft'],
  ]);
});

test('physical Backquote finishes once when the physical key is released first', () => {
  const { sent, emit } = setup();
  emit({ type:'keyDown', key:'`', code:'Backquote', meta:true });
  assert.equal(emit({ type:'keyUp', key:'`', code:'Backquote', meta:true }).prevented, true);
  assert.equal(emit({ type:'keyUp', key:'Meta', code:'MetaLeft', meta:false }).prevented, false);
  assert.deepEqual(sent.map(({data}) => data.type), ['keydown', 'keyup']);
});

test('held prefix relays physical project digits and ignores unrelated keys', () => {
  const { sent, emit } = setup();
  emit({ type:'keyDown', key:'Dead', code:'Backquote', meta:true, shift:true });
  assert.equal(emit({ type:'keyDown', key:'!', code:'Digit1', meta:true, shift:true }).prevented, true);
  assert.equal(emit({ type:'keyDown', key:'x', code:'KeyX', meta:true }).prevented, false);
  emit({ type:'keyUp', key:'Dead', code:'Backquote', meta:true, shift:true });
  assert.deepEqual(sent.map(({data}) => data.code), ['Backquote', 'Digit1', 'Backquote']);
});

test('Command D and Command Escape are reserved only for CoBrowser relays and non-mac installs nothing', () => {
  const shell = setup();
  assert.equal(shell.emit({ type:'keyDown', key:'d', code:'KeyD', meta:true }).prevented, false);
  assert.equal(shell.emit({ type:'keyDown', key:'Escape', code:'Escape', meta:true }).prevented, false);
  const page = setup({ relayCommandD: true, relayCommandEscape: true });
  assert.equal(page.emit({ type:'keyDown', key:'d', code:'KeyD', meta:true }).prevented, true);
  assert.equal(page.emit({ type:'keyDown', key:'Escape', code:'Escape', meta:true }).prevented, true);
  assert.equal(page.emit({ type:'keyDown', key:'Escape', code:'Escape', meta:true, shift:true }).prevented, false);
  assert.deepEqual(page.sent.map(({ data }) => data.code), ['KeyD', 'Escape']);
  const wc = new EventEmitter();
  installMacWorkspaceKeyRelay(wc, { send: () => assert.fail() }, { platform:'win32' });
  assert.equal(wc.listenerCount('before-input-event'), 0);
});
