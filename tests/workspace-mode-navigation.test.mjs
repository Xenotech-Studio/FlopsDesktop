import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { selectionRestoreTarget } from '../main/cobrowserSelectionRestore.js';

const source = readFileSync(new URL('../main/browserView.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const chord = source.slice(source.indexOf('function isWorkspaceNavChord('), source.indexOf('function isDevToolsChord('));
const start = source.indexOf('  wc.on("before-input-event", (event, input) => {\n    if (!isWorkspaceNavChord(input)) return;');
const end = source.indexOf('\n  });', start) + 6;
for (const platform of ['darwin', 'win32', 'linux']) {
  test(`embedded browser forwards mode and tab arrows on ${platform}`, () => {
    const messages = [];
    let handler;
    const context = vm.createContext({
      process: { platform },
      wc: { on: (_event, callback) => { handler = callback; } },
      getMainWindow: () => ({ webContents: { isDestroyed: () => false, send: (channel, data) => messages.push({ channel, ...data }) } }),
    });
    vm.runInContext(chord + source.slice(start, end), context);
    for (const [key, dir, axis] of [['ArrowUp', -1, 'mode'], ['ArrowDown', 1, 'mode'], ['ArrowLeft', -1, 'tab'], ['ArrowRight', 1, 'tab']]) {
      let prevented = false;
      handler({ preventDefault: () => { prevented = true; } }, { type: 'keyDown', key, shift: true, control: false, meta: platform === 'darwin', alt: platform !== 'darwin' });
      assert.equal(prevented, true);
      assert.deepEqual(messages.at(-1), { channel: 'browser:workspace-nav', dir, axis });
    }
    const count = messages.length;
    for (const input of [{ type: 'keyUp', key: 'ArrowDown', control: true, meta: true, alt: true }, { type: 'keyDown', key: 'ArrowUp', control: true }])
      handler({ preventDefault: () => assert.fail('unrelated input intercepted') }, input);
    assert.equal(messages.length, count);
  });
}

const panel = readFileSync(new URL('../src/components/ChatConversationPanel.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
test('browser remount applies queued selection once using fresh tab identities', () => {
  const start = panel.indexOf('  const onCobrowserNavStateChange = useCallback(');
  const end = panel.indexOf('\n  }, []);', start) + 11;
  const selected = [];
  const context = vm.createContext({ useCallback: fn => fn, cobrowserNavRef: { current: null }, pendingWorkspaceBrowserTabRef: { current: 'third' } });
  vm.runInContext(panel.slice(start, end) + '\nglobalThis.report = onCobrowserNavStateChange;', context);
  context.report({ keys: [], select: id => selected.push(id) });
  assert.deepEqual(selected, []);
  context.report({ keys: ['first', 'second', 'third'], select: id => selected.push(id) });
  context.report({ keys: ['first', 'second', 'third'], select: id => selected.push(id) });
  assert.deepEqual(selected, ['third']);
  context.pendingWorkspaceBrowserTabRef.current = 'closed';
  context.report({ keys: ['first', 'second'], select: id => selected.push(id) });
  assert.deepEqual(selected, ['third', 'first']);
});

test('browser persisted selection restores memory or first tab', async () => {
  const browser = readFileSync(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = browser.indexOf('    const target = selectionRestoreTarget(');
  const end = browser.indexOf('  }, [activeTabKey, paneActive', start);
  assert(start >= 0 && end > start, 'production restoration callback must exist');
  for (const [remembered, expected] of [['third', 'third'], ['', 'first'], ['closed', 'first']]) {
    const selected = [];
    const context = vm.createContext({
      selectionRestoreTarget,
      allTabs: ['first', 'second', 'third'].map(globalId => ({ globalId, localId: globalId, isCurrentDevice: true, live: false })),
      activeId: null, justClosed: new Set(), lsGet: () => remembered, activeTabKey: 'conversation',
      selectionRestoreRef: { current: null }, refreshStateRef: { current: () => {} }, cmdPayload: raw => raw,
      sendCmd: async (command, args) => { selected.push([command, args.windowId]); return { ok: true }; },
    });
    vm.runInContext('(function(){' + browser.slice(start, end) + '})()', context);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(selected, [['tab.new', expected]]);
    assert.equal(context.selectionRestoreRef.current, null);
  }
});

test('browser mirror matches renderer for every modifier combination and arrow', async () => {
  const { isWorkspaceNavModifier } = await import('../src/utils/navModifiers.js');
  for (const platform of ['darwin', 'win32', 'linux']) {
    const context = vm.createContext({ process: { platform } });
    vm.runInContext(chord, context);
    for (let bits = 0; bits < 16; bits++) {
      const input = { meta: !!(bits & 1), control: !!(bits & 2), alt: !!(bits & 4), shift: !!(bits & 8) };
      const expected = isWorkspaceNavModifier({ metaKey: input.meta, ctrlKey: input.control, altKey: input.alt, shiftKey: input.shift }, { isMac: platform === 'darwin' });
      for (const key of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']) {
        assert.equal(context.isWorkspaceNavChord({ ...input, type: 'keyDown', key }), expected);
        assert.equal(context.isWorkspaceNavChord({ ...input, type: 'keyUp', key }), false);
      }
    }
  }
});
