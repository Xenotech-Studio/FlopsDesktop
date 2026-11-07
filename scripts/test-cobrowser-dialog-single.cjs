'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { navigationFailure } = require('../main/cobrowserNavigation');
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = require('acorn').parse(source, { ecmaVersion: 'latest' });
const fn = name => { const n = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name); return source.slice(n.start, n.end); };
const declaration = ast.body.flatMap(n => n.type === 'VariableDeclaration' ? n.declarations : []).find(n => n.id.name === 'DIALOG_OVERRIDE_JS');
const makeScript = vm.runInNewContext(source.slice(declaration.init.start, declaration.init.end), { DIALOG_SCHEME: 'flops-dlg' });
for (const method of ['alert', 'confirm', 'prompt']) for (const failure of [false, 'transport', 'json']) {
  test(`${method}: ${failure || 'answer'} never calls native dialog after takeover`, () => {
    let native = 0, requests = 0;
    const page = { alert() { native++; }, confirm() { native++; }, prompt() { native++; }, XMLHttpRequest: class {
      open(_method, url, async) { assert.equal(async, false); assert(url.startsWith('flops-dlg://ask/')); }
      send() { requests++; if (failure === 'transport') throw Error('failed after registration'); this.responseText = failure === 'json' ? 'bad' : '{"result":true,"text":"answer"}'; }
    } }; page.window = page; vm.createContext(page); vm.runInContext(makeScript('test-nonce'), page);
    if (failure) assert.throws(() => page[method]('confirm?'), /dialog channel unavailable/);
    else assert.equal(page[method]('confirm?'), method === 'alert' ? undefined : method === 'confirm' ? true : 'answer');
    assert.equal(requests, 1); assert.equal(native, 0);
    page.__flopsRestoreDialogs(); page[method]('restored'); assert.equal(native, 1);
  });
}
test('reinstallation repairs a page replacing confirm and preserves original restore', () => {
  let native = 0; const original = () => native++;
  const page = { alert: original, confirm: original, prompt: original }; page.window = page; vm.createContext(page);
  vm.runInContext(makeScript('n'), page); page.confirm = original; vm.runInContext(makeScript('n'), page);
  assert.notEqual(page.confirm, original); page.__flopsRestoreDialogs(); assert.equal(page.confirm, original);
});
for (const command of ['input.click','input.move','input.scroll','input.key','input.type']) test(`${command}: no remote event before confirmed dialog installation`, async () => {
  let events = 0, checked = false;
  const s = { navigationFailure, historyIntent() {}, getConv: () => ({}), touchConv() {}, activeWindowOf: () => ({ id: 'w' }), isDefaultPageWindow: () => false,
    prepareRemoteDialogInput: async () => { checked = true; return false; }, cdp: async () => { events++; } };
  vm.createContext(s); vm.runInContext(fn('runCommand'), s);
  const result = await s.runCommand(command, {}, 'c', { origin: 'user' });
  assert.equal(result.ok, false); assert(checked); assert.equal(events, 0);
});
for (const result of [true, false, 'reject']) test(`frame installation ${result} is acknowledged, not silently ignored`, async () => {
  const s = { DIALOG_OVERRIDE_JS: makeScript, waitMs: () => new Promise(() => {}) };
  vm.createContext(s); vm.runInContext(fn('setDialogPolicy'), s);
  const frame = { executeJavaScript: async () => { if (result === 'reject') throw Error('gone'); return result; } };
  assert.equal(await s.setDialogPolicy({ _dialogNonce: 'n', view: { webContents: { mainFrame: { framesInSubtree: [frame] } } } }, 'ask'), result === true);
});
test('agent ask keeps pendingDialog response and override answer path', () => {
  assert(fn('withDialogState').includes('pendingDialog'));
  assert(fn('handleDialog').includes('dialogWaiters.get(rid).finish'));
  assert(source.includes('via: "cdp"')); // native fallback observation remains visible to the agent
});
