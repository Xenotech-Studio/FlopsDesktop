import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { ZOOM_LADDER, ZOOM_MIN, ZOOM_MAX, ZOOM_DEFAULT, normalizeZoom, nextZoom } from '../src/lib/cobrowserZoom.mjs';
test('native directions and wheel/menu steps share every ladder transition', () => {
  for (let i = 0; i < ZOOM_LADDER.length; i++) {
    for (const [direction, step] of [['in', 1], ['out', -1]]) {
      const expected = ZOOM_LADDER[Math.max(0, Math.min(ZOOM_LADDER.length - 1, i + step))];
      assert.equal(nextZoom(ZOOM_LADDER[i], direction), expected);
      assert.equal(nextZoom(ZOOM_LADDER[i], step), expected);
    }
  }
});
test('remembered off-ladder values use nearest-index policy', () => {
  assert.equal(nextZoom(0.84, 'in'), 0.9);
  assert.equal(nextZoom(0.25, 'out'), 0.5);
  assert.equal(nextZoom(1.5, 'in'), 1.5);
  assert.equal(nextZoom(1, 'unknown'), 1);
});
test('successive wheel steps advance through intermediate levels', () => {
  let zoom = 1;
  for (const direction of ['out', 'out', 'out']) zoom = nextZoom(zoom, direction);
  assert.equal(zoom, 0.75);
});

test('150% is reachable and repeated in/menu/wheel steps stay at the ceiling', () => {
  assert.deepEqual(ZOOM_LADDER, [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5]);
  assert.equal(ZOOM_MAX, 1.5);
  assert.equal(ZOOM_LADDER.at(-1), ZOOM_MAX);
  for (const direction of ['in', 1]) {
    assert.equal(nextZoom(1.25, direction), ZOOM_MAX);
    assert.equal(nextZoom(ZOOM_MAX, direction), ZOOM_MAX);
    assert.equal(nextZoom(2, direction), ZOOM_MAX);
  }
  assert.equal(nextZoom(ZOOM_MAX, 'out'), 1.25);
  assert.equal(nextZoom(ZOOM_LADDER[0], 'out'), 0.5);
});

test('renderer and settings/persistence share the same bounds and normalizer', () => {
  const settings = createRequire(import.meta.url)('../main/settings.js');
  assert.equal(settings.normalizeCobrowserZoom, normalizeZoom);
  assert.equal(settings.COBROWSER_ZOOM_MIN, ZOOM_MIN);
  assert.equal(settings.COBROWSER_ZOOM_MAX, ZOOM_MAX);
  assert.equal(settings.COBROWSER_ZOOM_DEFAULT, ZOOM_DEFAULT);
  assert.equal(normalizeZoom(1.5), 1.5);
  assert.equal(normalizeZoom(2), 1.5);
  assert.equal(normalizeZoom(0), 0.25);
  assert.equal(normalizeZoom(0.754), 0.75);
  assert.equal(normalizeZoom(NaN), 1);
});

// Execute the production registration block with a WebContents-shaped emitter.
// Electron 40 has no setZoomMode; initialization and all shortcuts must still work.
const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8');
const shortcutBlock = source.slice(source.indexOf('  // Chromium reports Ctrl+wheel intent;'),
  source.indexOf('  // F12 /'));
for (const hasZoomMode of [false, true]) {
  test(`guest zoom registration and shortcuts with setZoomMode=${hasZoomMode}`, () => {
    const wc = new EventEmitter(), sent = [], modes = [];
    if (hasZoomMode) wc.setZoomMode = mode => modes.push(mode);
    const win = { id: 'tab' };
    vm.runInNewContext(shortcutBlock, { wc, win, process: { platform: "darwin" },
      presentingConvKeyForWindow: () => 'conv',
      getMainWindow: () => ({ webContents: { send: (channel, payload) => sent.push({ channel, ...payload }) } }),
    });
    assert.deepEqual(modes, hasZoomMode ? ['isolated'] : []);
    for (const modifier of ['control', 'meta']) {
      for (const [key, direction] of [['+', 'in'], ['=', 'in'], ['-', 'out'], ['0', 'reset']]) {
        let prevented = false;
        wc.emit('before-input-event', { preventDefault: () => { prevented = true; } },
          { type: 'keyDown', key, [modifier]: true });
        assert.equal(prevented, true);
        assert.deepEqual(sent.at(-1), { channel: 'browser:zoom-shortcut', groupKey: 'conv', windowId: 'tab', direction });
      }
    }
    for (const [code, direction] of [['Equal', 'in'], ['Minus', 'out']]) {
      let prevented = false;
      wc.emit('before-input-event', { preventDefault: () => { prevented = true; } },
        { type: 'keyDown', key: 'layout-specific', code, meta: true });
      assert.equal(prevented, true);
      assert.equal(sent.at(-1).direction, direction);
    }
    const count = sent.length;
    for (const input of [{ type: 'keyUp', key: '+', control: true },
      { type: 'keyDown', key: '+', code: 'Equal', meta: true, shift: true },
      { type: 'keyDown', key: 'layout-specific', code: 'Minus', meta: true, shift: true },
      { type: 'keyDown', key: '+' }, { type: 'keyDown', key: 'a', control: true },
      { type: 'keyDown', key: '-', control: true, alt: true }]) {
      wc.emit('before-input-event', { preventDefault: () => assert.fail('unrelated key intercepted') }, input);
    }
    assert.equal(sent.length, count);
    wc.emit('zoom-changed', {}, 'out');
    assert.equal(sent.at(-1).direction, 'out');
    wc.emit('ipc-message', {}, 'browser:zoom-shortcut', 'in');
    assert.equal(sent.at(-1).direction, 'in');
    wc.emit('ipc-message', {}, 'browser:zoom-shortcut', 'invalid');
    assert.equal(sent.length, count + 2);
  });
}
