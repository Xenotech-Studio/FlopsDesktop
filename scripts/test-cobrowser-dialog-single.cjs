'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm');
const { navigationFailure } = require('../main/cobrowserNavigation');
const { dialogForCard } = require('../main/cobrowserDialogPresentation');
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

for (const transport of ['local', 'relay']) test(`${transport}: native CDP opening is agent-visible but never a second card`, () => {
  let listener, broadcasts = 0;
  const win = { id: 'w', view: { webContents: { debugger: {
    attach() {}, on(_event, fn) { listener = fn; },
  } } } };
  const s = { windows: new Map([['w', win]]), cdp: async () => {}, nowMs: () => 100000,
    clearDialogTimer() {}, AGENT_DIALOG_TRIGGER_WINDOW_MS: 5000,
    broadcastWindowConvs() { broadcasts++; } };
  vm.createContext(s); vm.runInContext(fn('ensureDebugger'), s);
  assert.equal(s.ensureDebugger(win), true);
  // A DOM modal does not emit this CDP event; unrelated page events cannot create a card.
  listener({}, 'Page.frameNavigated', {});
  assert.equal(win.pendingDialog, undefined);
  listener({}, 'Page.javascriptDialogOpening', { type: 'confirm', message: "Delete this artifact from the node's disk?" });
  const delivered = transport === 'relay' ? JSON.parse(JSON.stringify(win.pendingDialog)) : win.pendingDialog;
  assert.equal(delivered.via, 'cdp'); assert.equal(delivered.type, 'confirm');
  assert.equal(dialogForCard(delivered), null); assert.equal(broadcasts, 1);
  listener({}, 'Page.javascriptDialogClosed', {});
  assert.equal(win.pendingDialog, null);
});

test('override still owns exactly one actionable card; unknown sources own none', () => {
  const pending = { via: 'override', requestId: 'd1', type: 'confirm' };
  assert.equal(dialogForCard(pending), pending);
  for (const value of [null, undefined, {}, { via: 'cdp' }]) assert.equal(dialogForCard(value), null);
  const ui = fs.readFileSync(require.resolve('../src/components/CobrowserPane.jsx'), 'utf8');
  assert(ui.includes('const pendingDialog = dialogForCard(activeTab?.pendingDialog)'));
  assert(ui.includes('{pendingDialog ? ('));
});

const preloadStart = fs.readFileSync(require.resolve('../bridge/cobrowserWebApiPreload'), 'utf8').split('if (process.isMainFrame)')[0];
for (const active of [true, false]) test(`document-start active=${active}: synchronous main-world installation before page caches confirm`, () => {
  let native = 0, asks = 0, asyncExecutions = 0;
  const original = () => { native++; return false; };
  const page = { alert: original, confirm: original, prompt: original, XMLHttpRequest: class {
    open() {} send() { asks++; this.responseText = '{"result":false}'; }
  } }; page.window = page; vm.createContext(page);
  const bridge = { executeInMainWorld({ func }) { return vm.runInContext(`(${func.toString()})()`, page); } };
  vm.runInNewContext(preloadStart, {
    process: { argv: ['--flops-cobrowser'] },
    require: () => ({ contextBridge: bridge, ipcRenderer: { sendSync: () => ({ dialog: active ? makeScript('n') : '' }) },
      webFrame: { executeJavaScript() { asyncExecutions++; throw Error('must not schedule dialog injection'); } } }),
  });
  // HoloLab's direct call, plus a page caching confirm at its first script.
  vm.runInContext('const cachedConfirm = window.confirm; window.confirm("delete?"); cachedConfirm("delete?");', page);
  assert.equal(native, active ? 0 : 2); assert.equal(asks, active ? 2 : 0); assert.equal(asyncExecutions, 0);
});
test('document-start failed installation is explicit, not swallowed or retried asynchronously', () => {
  assert.throws(() => vm.runInNewContext(preloadStart, {
    process: { argv: ['--flops-cobrowser'] }, require: () => ({
      contextBridge: { executeInMainWorld: () => false },
      ipcRenderer: { sendSync: () => ({ dialog: makeScript('n') }) }, webFrame: {},
    }),
  }), /takeover installation failed/);
});
test('document-start policy separates synchronous dialogs from deferred playback source', () => {
  const policy = source.slice(source.indexOf('wc.ipc.on("browser:popupScripts"'), source.indexOf('wc.setUserAgent'));
  assert(policy.includes('const dialog = win._dialogUsers || win._frameStream'));
  assert(policy.includes('dialog, webApi:'));
  assert(!policy.includes('sources.push(DIALOG_OVERRIDE_JS'));
});
