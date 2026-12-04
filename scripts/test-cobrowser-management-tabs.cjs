'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { isSensitiveCallbackUrl } = require('../main/cobrowserSharedNavigation');

async function loadInternalTabsModule() {
  return import(pathToFileURL(path.join(__dirname, '../src/lib/cobrowserInternalTabs.mjs')).href);
}

test('parseInternalTabUrl accepts canonical flops:// management routes and rejects Chrome/unknown URLs', async () => {
  const mod = await loadInternalTabsModule();
  assert.deepEqual(mod.parseInternalTabUrl('flops://passwords'), {
    id: 'internal:passwords', kind: 'passwords', subpage: '', title: '密码管理', origin: '', url: 'flops://passwords',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings'), {
    id: 'internal:settings', kind: 'settings', subpage: '', title: '设置', origin: '', url: 'flops://settings',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/proxy'), {
    id: 'internal:settings', kind: 'settings', subpage: 'proxy', title: '设置 · 代理', origin: '', url: 'flops://settings/proxy',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/history/'), {
    id: 'internal:settings', kind: 'settings', subpage: 'history', title: '浏览历史', origin: '', url: 'flops://settings/history',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/data?origin=https%3A%2F%2Fexample.test%2Fpath'), {
    id: 'internal:settings', kind: 'settings', subpage: 'data', title: '浏览数据管理', origin: 'https://example.test',
    url: 'flops://settings/data?origin=https%3A%2F%2Fexample.test',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/permissions'), {
    id: 'internal:settings', kind: 'settings', subpage: 'permissions', title: '网站权限', origin: '', url: 'flops://settings/permissions',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/security'), {
    id: 'internal:settings', kind: 'settings', subpage: 'security', title: '设置 · 安全上下文', origin: '', url: 'flops://settings/security',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://settings/devtools'), {
    id: 'internal:settings', kind: 'settings', subpage: 'devtools', title: '设置 · 开发者工具', origin: '', url: 'flops://settings/devtools',
  });
  // Legacy top-level aliases normalize cleanly onto flops://settings/*
  assert.deepEqual(mod.parseInternalTabUrl('FLOPS://HISTORY/'), {
    id: 'internal:settings', kind: 'settings', subpage: 'history', title: '浏览历史', origin: '', url: 'flops://settings/history',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://data?origin=https%3A%2F%2Fexample.test%2Fpath'), {
    id: 'internal:settings', kind: 'settings', subpage: 'data', title: '浏览数据管理', origin: 'https://example.test',
    url: 'flops://settings/data?origin=https%3A%2F%2Fexample.test',
  });
  assert.deepEqual(mod.parseInternalTabUrl('flops://permissions'), {
    id: 'internal:settings', kind: 'settings', subpage: 'permissions', title: '网站权限', origin: '', url: 'flops://settings/permissions',
  });
  for (const invalid of [
    'flops://newtab',
    'chrome://settings',
    'chrome://history',
    'chrome://password-manager/passwords',
    'flops://settings/passwords',
    'flops://settings/unknown',
    'flops://settings/data/extra',
    'flops://unknown',
    'flops://user:pass@passwords',
    'flops://data/subpath',
    'https://example.test',
    '',
  ]) {
    assert.equal(mod.parseInternalTabUrl(invalid), null, `expected null for ${invalid}`);
  }
});

test('openOrReuseInternalTab keeps passwords separate and reuses single settings tab across subpages', async () => {
  const mod = await loadInternalTabsModule();
  let state = mod.openOrReuseInternalTab([], { kind: 'passwords', targetWindowId: 'win-1' });
  assert.equal(state.reused, false);
  assert.equal(state.tabs.length, 1);
  assert.equal(state.activeId, 'internal:passwords');
  assert.equal(state.tab.targetWindowId, 'win-1');

  state = mod.openOrReuseInternalTab(state.tabs, { kind: 'settings', subpage: '' });
  assert.equal(state.reused, false);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeId, 'internal:settings');
  assert.equal(state.tab.url, 'flops://settings');

  state = mod.openOrReuseInternalTab(state.tabs, { kind: 'settings', subpage: 'history' });
  assert.equal(state.reused, true);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeId, 'internal:settings');
  assert.equal(state.tab.url, 'flops://settings/history');
  assert.equal(state.tab.title, '浏览历史');

  state = mod.openOrReuseInternalTab(state.tabs, { kind: 'passwords', targetWindowId: 'win-2' });
  assert.equal(state.reused, true);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeId, 'internal:passwords');
  assert.equal(state.tabs[0].targetWindowId, 'win-2');

  state = mod.openOrReuseInternalTab(state.tabs, { kind: 'settings', subpage: 'data', origin: 'https://a.example.test/login' });
  assert.equal(state.reused, true);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tab.origin, 'https://a.example.test');
  assert.equal(state.tab.url, 'flops://settings/data?origin=https%3A%2F%2Fa.example.test');

  state = mod.openOrReuseInternalTab(state.tabs, { kind: 'settings', subpage: 'data', origin: '' });
  assert.equal(state.reused, true);
  assert.equal(state.tabs.length, 2);
  assert.equal(state.tab.origin, '');
  assert.equal(state.tab.url, 'flops://settings/data');
});

test('closeInternalTab preserves active tab on inactive close and falls back left on active close', async () => {
  const mod = await loadInternalTabsModule();
  let tabs = [];
  tabs = mod.openOrReuseInternalTab(tabs, { kind: 'passwords' }).tabs;
  tabs = mod.openOrReuseInternalTab(tabs, { kind: 'settings', subpage: 'history' }).tabs;

  const r1 = mod.closeInternalTab(tabs, 'internal:settings', 'internal:passwords');
  assert.equal(r1.closedActive, false);
  assert.equal(r1.nextActiveId, 'internal:settings');
  assert.deepEqual(r1.tabs.map(t => t.id), ['internal:settings']);

  const r2 = mod.closeInternalTab(r1.tabs, 'internal:settings', 'internal:settings');
  assert.equal(r2.closedActive, true);
  assert.equal(r2.nextActiveId, null);
  assert.deepEqual(r2.tabs, []);
});

test('multi-device shared-tab boundary blocks all flops:// management URLs from publication', async () => {
  const mod = await loadInternalTabsModule();
  for (const kind of mod.INTERNAL_TAB_KINDS) {
    const url = mod.buildInternalTabUrl(kind);
    assert.equal(isSensitiveCallbackUrl(url), true, `${url} must never be publishable as a shared URL`);
  }
  for (const subpage of mod.SETTINGS_SUBPAGES) {
    const url = mod.buildInternalTabUrl('settings', { subpage });
    assert.equal(isSensitiveCallbackUrl(url), true, `${url} must never be publishable as a shared URL`);
  }
  assert.equal(mod.isSafeHttpUrl('https://example.test/page'), true);
  assert.equal(mod.isSafeHttpUrl('http://127.0.0.1:8080/'), true);
  assert.equal(mod.isSafeHttpUrl('https://user:pass@example.test/'), false);
  assert.equal(mod.isSafeHttpUrl('flops://passwords'), false);
  assert.equal(mod.isSafeHttpUrl('flops://settings/history'), false);
  assert.equal(mod.isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(mod.isSafeHttpUrl('file:///etc/passwd'), false);
});

test('browserView IPC gates trust only mainWindow/chromeView main frames and preserve confirmations', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../main/browserView.js'), 'utf8');
  const start = source.indexOf("  ipcMain.handle('cobrowserChrome:openTab'");
  const end = source.indexOf("  ipcMain.handle('cobrowserChrome:addProxyConditions'", start);
  assert.ok(start >= 0 && end > start, 'IPC handler block not found');

  const handlers = new Map();
  const chromeWc = { mainFrame: {} };
  const mainWc = { mainFrame: {} };
  const webWc = { mainFrame: {} };
  const emitted = [];
  const calls = [];
  const passwordSurface = { gkey: null, active: false, visible: false, bounds: null, corners: null, targetWindowId: null };

  vm.runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    chromeView: { view: { webContents: chromeWc }, gkey: 'conv-1' },
    getMainWindow: () => ({ webContents: mainWc }),
    INTERNAL_MANAGEMENT_HOSTS: new Set(['passwords', 'settings', 'history', 'data', 'permissions']),
    INTERNAL_SETTINGS_SUBPAGES: new Set(['', 'proxy', 'data', 'history', 'permissions', 'security', 'devtools']),
    LEGACY_SETTINGS_SUBPAGES: new Set(['history', 'data', 'permissions']),
    GLOBAL_GROUP: '__global__',
    groupKeyOf: s => String(s || '__global__'),
    activeWindowOf: () => ({ id: 'win-9' }),
    dataOrigin: v => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) ? u.origin : null; } catch { return null; } },
    hideChromeView: reason => calls.push(['hideChrome', reason]),
    emitOpenManagementTab: payload => { emitted.push(payload); return true; },
    passwordTabSurface: passwordSurface,
    passwordManager: { closeTabSurface: () => calls.push(['closeTabSurface']), refreshTab: () => calls.push(['refreshTab']) },
    applyBounds: () => calls.push(['applyBounds']),
    browserData: { inventory: async () => ({ rows: [], warnings: [] }) },
    browserHistory: { list: async () => ({ entries: [] }), remove: async () => calls.push(['historyRemove']) },
    browserPermissions: { list: () => ({ records: [], requests: [], labels: {} }), revoke: async () => true },
  });

  // openTab accepts only chromeView mainFrame.
  const openTab = handlers.get('cobrowserChrome:openTab');
  assert.equal((await openTab({ sender: webWc, senderFrame: webWc.mainFrame }, { kind: 'history' })).ok, false);
  assert.equal((await openTab({ sender: mainWc, senderFrame: mainWc.mainFrame }, { kind: 'history' })).ok, false);
  assert.equal((await openTab({ sender: chromeWc, senderFrame: {} }, { kind: 'history' })).ok, false);
  assert.equal((await openTab({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { kind: 'unknown' })).ok, false);
  assert.equal((await openTab({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { kind: 'settings', subpage: 'passwords' })).ok, false);
  assert.equal((await openTab({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { kind: 'settings', subpage: 'data', origin: 'https://example.test/x' })).ok, true);
  assert.deepEqual({ ...emitted.at(-1) }, { conversationId: 'conv-1', kind: 'settings', subpage: 'data', origin: 'https://example.test', targetWindowId: null });
  assert.equal((await openTab({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { kind: 'settings', subpage: '' })).ok, true);
  assert.deepEqual({ ...emitted.at(-1) }, { conversationId: 'conv-1', kind: 'settings', subpage: '', origin: '', targetWindowId: null });
  assert.equal((await openTab({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { kind: 'passwords' })).ok, true);
  assert.deepEqual({ ...emitted.at(-1) }, { conversationId: 'conv-1', kind: 'passwords', subpage: '', origin: '', targetWindowId: 'win-9' });

  // passwordSurface accepts only mainWindow mainFrame.
  const ps = handlers.get('cobrowserManagement:passwordSurface');
  assert.equal((await ps({ sender: webWc, senderFrame: webWc.mainFrame }, { action: 'refresh' })).ok, false);
  assert.equal((await ps({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { action: 'refresh' })).ok, false);
  assert.equal((await ps({ sender: mainWc, senderFrame: {} }, { action: 'refresh' })).ok, false);
  assert.equal((await ps({ sender: mainWc, senderFrame: mainWc.mainFrame }, {
    action: 'layout', conversationId: 'conv-1', active: true, visible: true,
    bounds: { x: 10, y: 20, width: 600, height: 500 }, targetWindowId: 'win-9',
  })).ok, true);
  assert.equal(passwordSurface.active, true);
  assert.equal(passwordSurface.visible, true);
  assert.equal(passwordSurface.targetWindowId, 'win-9');
  assert.equal((await ps({ sender: mainWc, senderFrame: mainWc.mainFrame }, { action: 'close' })).ok, true);
  assert.equal(passwordSurface.active, false);

  // history / data / permissions accept mainWindow and chromeView mainFrame, reject webWc and subframes.
  for (const ch of ['cobrowserChrome:history', 'cobrowserChrome:data', 'cobrowserChrome:permissions']) {
    const fn = handlers.get(ch);
    assert.equal((await fn({ sender: webWc, senderFrame: webWc.mainFrame }, { operation: 'list' })).ok, false, `${ch} must reject webWc`);
    assert.equal((await fn({ sender: mainWc, senderFrame: {} }, { operation: 'list' })).ok, false, `${ch} must reject mainWc subframe`);
    assert.equal((await fn({ sender: mainWc, senderFrame: mainWc.mainFrame }, { operation: 'list' })).ok, true, `${ch} must allow mainWc mainFrame`);
    assert.equal((await fn({ sender: chromeWc, senderFrame: chromeWc.mainFrame }, { operation: 'list' })).ok, true, `${ch} must allow chromeWc mainFrame`);
  }
  // Confirm gate remains enforced for mainWindow callers too.
  assert.equal((await handlers.get('cobrowserChrome:history')({ sender: mainWc, senderFrame: mainWc.mainFrame }, { operation: 'remove', all: true })).ok, false);
  assert.equal((await handlers.get('cobrowserChrome:permissions')({ sender: mainWc, senderFrame: mainWc.mainFrame }, { operation: 'revoke', id: '1' })).ok, false);
});
