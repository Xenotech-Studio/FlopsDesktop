'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { createPrivateBrowser, webUrl } = require('../main/cobrowserPrivate');
function fixture(enhanced = false) {
  const hosts = [], pages = [], sessions = [], handlers = new Map(); let serial = 0, response = 1;
  class WC extends EventEmitter {
    constructor() { super(); this.id = ++serial; this.mainFrame = {}; this.dead = false; this.messages = []; this.navigationHistory = { canGoBack: () => false, canGoForward: () => false }; }
    isDestroyed() { return this.dead; }
    send(channel, state) { this.messages.push({ channel, state }); }
    setWindowOpenHandler(fn) { this.popup = fn; }
    getURL() { return this.url || ''; }
    getTitle() { return 'Private title'; }
    async loadURL(url) { this.url = url; this.emit('did-navigate'); }
    close() { if (this.dead) return; this.dead = true; this.emit('destroyed'); }
    openDevTools() { this.devtools = true; }
  }
  class Host extends EventEmitter {
    constructor(options) { super(); this.options = options; this.webContents = new WC(); this.contentView = { addChildView() {} }; hosts.push(this); }
    getContentSize() { return [1100, 800]; }
    isDestroyed() { return !!this.dead; }
    async loadFile() {} show() {} focus() {}
    destroy() { if (this.dead) return; this.dead = true; this.webContents.close(); this.emit('closed'); }
  }
  class View {
    constructor(options) { this.options = options; this.webContents = new WC(); pages.push(this); }
    setBounds() {} setVisible(value) { this.visible = value; }
  }
  const electron = { BrowserWindow: Host, WebContentsView: View, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    dialog: { showMessageBox: async () => ({ response }) },
    session: { fromPartition: (partition, options) => {
      const s = { partition, options, clears: [] };
      for (const name of ['clearStorageData', 'clearCache', 'clearAuthCache', 'closeAllConnections']) s[name] = async () => { s.clears.push(name); };
      for (const name of ['setPermissionCheckHandler', 'setPermissionRequestHandler', 'setDevicePermissionHandler', 'setDisplayMediaRequestHandler']) s[name] = fn => { s[name + 'Fn'] = fn; };
      s.on = (event, fn) => { s[event] = fn; }; sessions.push(s); return s;
    } } };
  const browser = createPrivateBrowser({ electron, enhanced: () => enhanced, dark: () => false, applyProxy: async s => { s.proxyApplied = true; } });
  const state = () => hosts.at(-1).webContents.messages.at(-1).state;
  const invoke = (payload, sender = hosts.at(-1).webContents, frame = sender.mainFrame) => handlers.get('cobrowserPrivate:command')({ sender, senderFrame: frame }, payload);
  return { browser, hosts, pages, sessions, state, invoke, cancel: () => { response = 0; } };
}
test('shared memory session, no privileged preload; only open is exported', async () => {
  const f = fixture(); await f.browser.open(); await f.browser.open();
  assert.deepEqual(Object.keys(f.browser), ['open']); assert.equal(f.hosts.length, 1);
  assert.equal(f.sessions.length, 1); assert(!f.sessions[0].partition.startsWith('persist:')); assert.equal(f.sessions[0].options.cache, false);
  for (const p of f.pages) { assert.equal(p.options.webPreferences.session, f.sessions[0]); assert.equal(p.options.webPreferences.preload, undefined); assert.equal(p.options.webPreferences.sandbox, true); }
  assert(f.sessions[0].proxyApplied);
});
test('all private commands reject agent/relay/page/iframe callers, without disclosing existence', async () => {
  const f = fixture(); await f.browser.open(); const id = f.state().active;
  for (const action of ['ready','new','overlay','permission','activate','close','navigate','back','forward','reload','devtools','list','screenshot','cast','snapshot','html','dom','cdp']) {
    for (const sender of [{ mainFrame: {} }, f.pages[0].webContents]) {
      assert.deepEqual(await f.invoke({ action, id }, sender), { ok: false, error: '未找到或不可用' });
    }
    assert.equal((await f.invoke({ action, id }, f.hosts[0].webContents, {})).ok, false);
  }
  assert.equal(f.pages.length, 1); assert.equal(f.sessions[0].clears.length, 0);
});
test('closing last tab clears only its session, repeated close safe, reopen uses fresh partition', async () => {
  const f = fixture(); await f.browser.open(); await f.browser.open();
  await f.invoke({ action: 'close' }); assert.equal(f.sessions[0].clears.length, 0);
  await f.invoke({ action: 'close' }); assert.equal(f.sessions[0].clears.length, 4);
  f.hosts[0].emit('closed'); assert.equal(f.sessions[0].clears.length, 4);
  await f.browser.open(); assert.notEqual(f.sessions[0].partition, f.sessions[1].partition);
});
test('cancel close preserves tabs/data; enhanced mode warns but remains available', async () => {
  const f = fixture(true); await f.browser.open(); f.cancel();
  await f.invoke({ action: 'close' }); assert.equal(f.state().tabs.length, 1); assert.equal(f.state().enhanced, true); assert.equal(f.sessions[0].clears.length, 0);
});
test('popups remain private and HTTP(S) only; downloads cannot save files', async () => {
  const f = fixture(); await f.browser.open();
  assert.equal(f.pages[0].webContents.popup({ url: 'https://example.invalid' }).action, 'deny');
  assert.equal(f.pages.length, 2); assert.equal(f.pages[1].options.webPreferences.session, f.sessions[0]);
  f.pages[0].webContents.popup({ url: 'file:///tmp/private' }); assert.equal(f.pages.length, 2);
  let blocked = false; f.sessions[0]['will-download']({ preventDefault() { blocked = true; } }); assert(blocked);
  for (const url of ['file:///tmp/x','javascript:alert(1)','data:text/html,x','https://user:pass@example.invalid']) assert.equal(webUrl(url), null);
});
test('permission state is session-local, no sensitive default allow', async () => {
  const f = fixture(); await f.browser.open(); const s = f.sessions[0], wc = f.pages[0].webContents;
  await wc.loadURL('https://example.invalid/');
  assert.equal(s.setPermissionCheckHandlerFn(wc, 'clipboard-read', wc.getURL()), false);
  assert.equal(s.setPermissionCheckHandlerFn(wc, 'clipboard-sanitized-write', wc.getURL()), true);
  assert.equal(s.setDevicePermissionHandlerFn({}), false);
});

// Execute the REAL ordinary registry resolver/command branches, with empty ordinary
// registries and real private pages alive. No Electron process or website is started.
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
function slice(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
test('agent read/query/screenshot/wait and by-ID resolver cannot reach private pages', async () => {
  const f = fixture(); await f.browser.open(); const id = f.state().active;
  const context = vm.createContext({ windows: new Map(), normalizeObjectId: x => x, getConv: () => ({ windowIds: [] }),
    fetchConvRecords: async () => [], historyIntent: x => x, touchConv() {}, nowMs: () => 0 });
  vm.runInContext(slice('function getWindow(wid)', '/** 引用某窗口') + slice('async function resolveWindow(', '// ── 对话视图态') + slice('async function runCommand(', '/**\n * 命令入口。'), context);
  for (const command of ['read', 'query', 'screenshot', 'wait.change']) {
    const result = await context.runCommand(command, { window_id: id }, 'conv', { origin: 'agent' });
    assert.equal(result.ok, false); assert.equal(result.error, `no such window: ${id}`);
  }
  assert.equal(context.getWindow(id), null);
  assert.equal((await context.resolveWindow('conv', id, { origin: 'agent' })).error, `no such window: ${id}`);
});
test('upstream isolation architecture: no ordinary data/metadata/CDP integrations', () => {
  const privateSource = fs.readFileSync(require.resolve('../main/cobrowserPrivate'), 'utf8');
  for (const forbidden of ['markWindowDirty(', 'postSync(', 'rememberRestoreInfo(', 'bindHistory(', 'trackPage(', 'siteIcon', 'debugger.sendCommand', 'startScreencast(', 'ensurePasswordManager(']) assert(!privateSource.includes(forbidden), forbidden);
  assert.match(source, /case "tab.list":\s*return \{ ok: true, \.\.\.convWindowsPayload\(conv\) \}/);
  assert.match(slice('function convWindowsPayload(', 'function broadcastConvState('), /getWindow\(wid\)/);
  assert.match(slice('case "frame.grab":', 'case "input.'), /activeWindowOf\(gkey\)/);
  assert.match(source, /event.sender !== chromeView.view\?\.webContents \|\| event.senderFrame !== event.sender.mainFrame/);
});
test('real enumeration, reverse lookup and relay frame return no private metadata/pixels', async () => {
  const f = fixture(); await f.browser.open(); const id = f.state().active;
  const conv = { windowIds: [], activeWindowId: null, agentWindowId: null };
  const context = vm.createContext({ windows: new Map(), getConv: () => conv, historyIntent() {}, touchConv() {}, nowMs: () => 0,
    selfExecutorId: 'test', consumedNewtabs: () => new Set(), pruneDeadWindows() {}, activeWindowOf: () => null, normalizeObjectId: x => x });
  vm.runInContext(slice('function getWindow(wid)', '/** 引用某窗口') + slice('function convWindowsPayload(', '/** 向渲染层广播某对话列') + slice('async function runCommand(', '/**\n * 命令入口。'), context);
  for (const command of ['tab.list', 'windows.forConversation', 'frame.grab', 'conversations.forWindow']) {
    const result = await context.runCommand(command, { windowId: id }, 'conv', { origin: 'agent' });
    if (command === 'conversations.forWindow') assert.equal(result.error, `no such window: ${id}`);
    else {
      assert(!JSON.stringify(result).includes(id)); assert(!JSON.stringify(result).includes('Private title'));
      if (command === 'frame.grab') { assert.equal(result.empty, true); assert.equal(result.base64, ''); }
      else assert.equal((result.tabs || result.windows).length, 0);
    }
  }
});
test('real agent mutation preflight rejects private IDs before navigation/input/activation', async () => {
  const f = fixture(); await f.browser.open(); const id = f.state().active;
  const commands = ['navigate', 'click', 'hover', 'type', 'press_key', 'scroll', 'tab.close', 'tab.activate'];
  const context = vm.createContext({ windows: new Map(), getConv: () => ({ windowIds: [], visible: false }), normalizeObjectId: x => x,
    groupKeyOf: x => x, historyIntent: x => x, fetchConvRecords: async () => [], MUTATING_COMMANDS: new Set(commands), COMMAND_LABELS: {}, agentWindowOf: () => null });
  vm.runInContext(slice('function getWindow(wid)', '/** 引用某窗口') + slice('async function resolveWindow(', '// ── 对话视图态') + slice('async function execCommandWithoutMaintenance(', '// ── 反向通道'), context);
  for (const command of commands) {
    const result = await context.execCommandWithoutMaintenance(command, { window_id: id }, { origin: 'agent', conversationId: 'conv' });
    assert.equal(result.ok, false); assert.equal(result.error, `no such window: ${id}`);
  }
  assert.equal(f.pages[0].webContents.getURL(), 'about:blank');
});
