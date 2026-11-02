'use strict';
// Execute the production policy/preload/API in Node VM worlds; no Electron or network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { parse } = require('@babel/parser');
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = parse(source, { sourceType: 'script' });
const slice = node => source.slice(node.start, node.end);
const fn = name => slice(ast.program.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name));
let handler;
function walk(node) {
  if (!node || typeof node !== 'object') return;
  if (node.type === 'CallExpression' && node.callee.property?.name === 'on' && node.arguments[0]?.value === 'browser:popupScripts') handler = node.arguments[1];
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') walk(value);
  }
}
walk(ast);
assert.ok(handler);
const apiNode = ast.program.body.flatMap(n => n.declarations || []).find(n => n.id.name === 'WEB_API_JS').init;
const preload = fs.readFileSync(require.resolve('../bridge/cobrowserWebApiPreload'), 'utf8');

function discover(url, top = true) {
  const frame = { url };
  const policyContext = vm.createContext({
    URL, wc: { mainFrame: top ? frame : {} }, win: { id: 'test', _dialogNonce: 'test-nonce' },
    presentingConvForWindow: () => true, convs: new Map(),
    COLOR_SCHEME_DEFAULT_JS: '/* isolated color */', MODIFIED_LINK_GESTURE_JS: '/* isolated gestures */',
    DIALOG_SCHEME: 'flops-dlg',
    settings: new Proxy({}, { get() { throw new Error('discovery must not read settings'); } }),
  });
  vm.runInContext(`${fn('originOfUrl')}\n${fn('newDocumentScripts')}\nconst WEB_API_JS = ${slice(apiNode)};`, policyContext);
  const event = { senderFrame: frame };
  vm.runInContext(`(${slice(handler)})`, policyContext)(event);
  const page = vm.createContext({});
  vm.runInContext('window = globalThis; window.top = window;', page);
  const calls = [];
  page.fetch = () => { throw new Error('discovery must not fetch'); };
  const isolated = [];
  const electron = {
    contextBridge: { exposeInMainWorld(name, value) { page[name] = value; } },
    ipcRenderer: {
      sendSync(channel) { assert.equal(channel, 'browser:popupScripts'); return event.returnValue; },
      on() {},
      invoke(channel, raw) { calls.push({ channel, raw }); return Promise.resolve({ success: false, reason: 'declined' }); },
    },
    webFrame: {
      executeJavaScript(code) { vm.runInContext(code, page); return Promise.resolve(); },
      executeJavaScriptInIsolatedWorld(world, scripts) { isolated.push({ world, scripts }); return Promise.resolve(); },
    },
  };
  const location = new URL(url);
  vm.runInNewContext(preload, {
    require(name) { assert.equal(name, 'electron'); return electron; },
    process: { argv: ['--flops-cobrowser'], isMainFrame: top }, location, URL, TextEncoder,
    document: { addEventListener() {} },
    MutationObserver: class { observe() {} }, matchMedia: () => ({ addEventListener() {} }),
    setTimeout() { return 1; }, clearTimeout() {},
  });
  return { page, calls, isolated, policy: event.returnValue };
}

test('HTTP and HTTPS top documents discover only the API and narrow reference bridge without grants', async () => {
  for (const url of ['http://new.test/', 'https://ungranted.test/path']) {
    const { page, calls, isolated, policy } = discover(url);
    assert.deepEqual(Object.keys(page.flops).sort(), ['insertReference', 'showDocument', 'version']);
    assert.equal(page.flops.version, 1);
    assert.ok(Object.isFrozen(page.flops));
    assert.deepEqual(vm.runInContext("Object.getOwnPropertyNames(window).filter(k => /flops|cobrowser/i.test(k)).sort().join(',')", page), '__flopsReferenceBridge,flops');
    assert.equal(policy.source, '', 'no dialog/media override for ordinary foreground browsing');
    assert.equal(isolated[0].world, 1001);
    assert.equal(calls.length, 0, 'discovery invokes no operation');
    const result = await page.flops.insertReference({ schemaVersion: 1 });
    assert.equal(result.reason, 'declined', 'execution still passes through existing authorization IPC');
    assert.equal(calls[0].channel, 'browser:insertReference');
  }
});

test('iframes and non-HTTP(S) documents have no API or reference bridge', () => {
  for (const [url, top] of [
    ['https://ungranted.test/', false], ['http://ungranted.test/', false],
    ['about:blank', true], ['file:///tmp/test.html', true], ['data:text/html,test', true],
  ]) {
    const { page, policy } = discover(url, top);
    assert.equal(policy.webApi, '');
    assert.equal(page.flops, undefined);
    assert.equal(page.__flopsReferenceBridge, undefined);
  }
});
