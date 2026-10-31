import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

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
      handler({ preventDefault: () => { prevented = true; } }, { type: 'keyDown', key, control: true, meta: platform === 'darwin', alt: platform !== 'darwin' });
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

test('browser persisted selection restores memory or first tab', () => {
  const browser = readFileSync(new URL('../src/components/CobrowserPane.jsx', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = browser.indexOf('      const remembered = String(lsGet(activeTabKey');
  const end = browser.indexOf('    }, 400);', start);
  for (const [remembered, expected] of [['third', 'third'], ['', 'first'], ['closed', 'first']]) {
    const selected = [];
    const context = vm.createContext({ list: ['first', 'second', 'third'].map(globalId => ({ globalId })), lsGet: () => remembered, activeTabKey: 'conversation', restoredRef: { current: '' }, onTabClick: tab => selected.push(tab.globalId) });
    vm.runInContext(browser.slice(start, end), context);
    assert.deepEqual(selected, [expected]);
  }
});
