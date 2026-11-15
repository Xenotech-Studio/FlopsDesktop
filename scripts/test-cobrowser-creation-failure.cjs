'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { installDialogs } = require('../main/cobrowserDialogs');

test('unsupported runtime closes the failed tab before it can be reused', () => {
  const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
  const ast = require('acorn').parse(source, { ecmaVersion: 'latest' });
  const node = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'createWindow');
  const windows = new Map(), pages = [];
  let tracked = 0;
  const scope = {
    windows, crypto: require('node:crypto'),
    ensurePasswordManager: () => ({ bind() {} }), getMainWindow: () => ({}),
    WebContentsView: class {
      constructor() {
        const wc = new EventEmitter();
        wc.closed = false;
        wc.close = options => { assert.equal(options.waitForBeforeUnload, false); wc.closed = true; };
        this.webContents = wc; pages.push(wc);
      }
      setBackgroundColor() {}
    },
    browserPagePreferences: () => ({}), normalizeUrl: x => x, homePageUrl: () => 'flops://newtab',
    publicPageUrl: x => x, newWindowObjectId: () => 'fixture-tab', isNewtabId: () => false,
    selfExecutorId: 'fixture-device', usableRestoreUrl: x => x, nowMs: () => 1,
    nativeTheme: { shouldUseDarkColors: false },
    pageFirstPaint: { track() { tracked++; } }, htmlFullscreen: { track() { tracked++; } },
    proxyRefresh: { track() { tracked++; } }, installExternalAppNavigation: () => ({}),
    installDialogs: (wc, options) => installDialogs(wc, { ...options, runtimeVersion: '40.10.6' }),
  };
  vm.createContext(scope); vm.runInContext(source.slice(node.start, node.end), scope);
  // Repeat with the same object ID: neither attempt may reuse partial state.
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.throws(() => scope.createWindow({ ownerConvId: 'fixture', url: 'about:blank' }),
      /dialog adapter unavailable.*creation refused/);
    assert.equal(windows.size, 0);
    assert.equal(pages[attempt].closed, true);
    assert.equal(tracked, 0);
  }
});
