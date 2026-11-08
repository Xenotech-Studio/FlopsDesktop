'use strict';
// Pure Node: real navigation controller, real UI hook, fake native events only.
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const { EventEmitter } = require('node:events');
const projection = require('../main/cobrowserNavigationProjection');
const { navigationAddress } = projection;
const { createNavigation } = require('../main/cobrowserNavigation');
const A = 'https://target.invalid/', B = 'https://redirect.invalid/';
const read = p => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
function navigation() {
  const wc = new EventEmitter(); wc.loadURL = () => new Promise(() => {});
  return { wc, nav: createNavigation(wc, { setTimer: () => 0, clearTimer() {} }) };
}
for (const old of ['about:blank', 'https://old.invalid/']) {
  test(`loading before slow overlay keeps request over ${old}`, () => {
    const { nav } = navigation(); nav.load(A);
    assert.equal(nav.snapshot().slow, undefined); assert.equal(navigationAddress(nav.snapshot(), old), A);
    nav.dispose();
  });
  test(`failure keeps request over ${old}`, () => {
    const { nav, wc } = navigation(); nav.load(A);
    wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', A, true);
    assert.equal(navigationAddress(nav.snapshot(), old), A); nav.dispose();
  });
}
test('redirect changes address only at actual commit, before finish', () => {
  const { nav, wc } = navigation(); nav.load(A);
  wc.emit('did-redirect-navigation', { isMainFrame: true, url: B });
  assert.equal(navigationAddress(nav.snapshot(), 'about:blank'), A);
  wc.emit('did-navigate', {}, B);
  assert.equal(nav.snapshot().status, 'loading');
  assert.equal(navigationAddress(nav.snapshot(), 'about:blank'), B);
  wc.emit('did-navigate-in-page', {}, B + '#spa', true);
  assert.equal(navigationAddress(nav.snapshot(), B), B + '#spa'); nav.dispose();
});
test('failed redirect retains original submitted target', () => {
  const { nav, wc } = navigation(); nav.load(A);
  wc.emit('did-redirect-navigation', { isMainFrame: true, url: B });
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', B, true);
  assert.equal(navigationAddress(nav.snapshot(), 'about:blank'), A); nav.dispose();
});
test('bootstrap pending target is visible; intentional blank/newtab remain valid', () => {
  assert.equal(navigationAddress({ status: 'idle' }, 'about:blank', A), A);
  for (const url of ['about:blank', 'flops://newtab']) assert.equal(navigationAddress(null, url), url);
});
test('actual ordinary broadcast summary projects pending URL', () => {
  const source = read('main/browserView.js');
  const node = require('acorn').parse(source, { ecmaVersion: 'latest' }).body.find(n => n.type === 'FunctionDeclaration' && n.id.name === 'windowSummary');
  const summary = vm.runInNewContext(`(${source.slice(node.start, node.end)})`, {
    navigationAddress, publicPageUrl: x => x, pendingRestorePresentation: () => false,
    usableRestoreUrl: () => false, globalWindowId: x => x,
  });
  const { nav } = navigation(); nav.load(A);
  const wc = { getTitle: () => '', getURL: () => 'about:blank', canGoBack: () => false, canGoForward: () => false };
  assert.equal(summary({ id: 'tab', view: { webContents: wc }, navigation: nav, _bootstrapDone: true }).url, A);
  nav.dispose();
});
// Minimal React hook dispatcher: preserves useState across explicit renders.
function hook() {
  const values = []; let cursor;
  const module = { exports: {} };
  const code = require('@babel/core').transformSync(read('src/lib/useBrowserAddress.js'), {
    configFile: false, babelrc: false, presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code;
  vm.runInNewContext(code, { module, exports: module.exports, require: id => id === 'react' ? {
    useState(initial) { const i = cursor++; if (!(i in values)) values[i] = initial;
      return [values[i], v => { values[i] = v; }]; },
  } : projection });
  return (key, tab) => { cursor = 0; return module.exports.default(key, tab); };
}
test('Enter holds draft through old relay snapshots; new navigation and commit take over', () => {
  const render = hook(); const tab = { url: 'about:blank', navigation: { instance: 'x', sequence: 1 } };
  render('tab', tab).edit(A);
  assert.equal(render('tab', tab).submit(), A);
  assert.equal(render('tab', { ...tab }).value, A);
  const pending = { url: A, navigation: { instance: 'x', sequence: 2 } };
  assert.equal(render('tab', pending).value, A);
  assert.equal(render('tab', { ...pending, url: B }).value, B);
});
test('typing after Enter wins over broadcasts until blur, including private UI', () => {
  const render = hook(), tab = { url: A, navigation: { instance: 'x', sequence: 1 } };
  render('tab', tab).submit(); render('tab', tab).edit('unfinished input');
  const next = { url: B, navigation: { instance: 'x', sequence: 2 } };
  assert.equal(render('tab', next).value, 'unfinished input');
  render('tab', next).blur(); assert.equal(render('tab', next).value, B);
});
test('conversation/device/tab owner change cannot display previous draft or pending address', () => {
  const render = hook(), tab = { url: 'about:blank' };
  render('a/local/1', tab).edit(A); render('a/local/1', tab).submit();
  for (const key of ['b/local/1', 'a/remote/1', 'a/local/2']) assert.equal(render(key, tab).value, 'about:blank');
});
test('private state uses same projection without publishing to ordinary channels', async () => {
  const f = require('./private-browser-fixture.cjs').fixture(); await f.call('bind'); await f.call('new');
  const wc = f.pages[0].webContents;
  wc.loadURL = () => new Promise(() => {});
  await f.call('navigate', { url: A });
  assert.equal(f.state().tabs[0].url, A);
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', A, true);
  assert.equal(f.state().tabs[0].url, A);
  assert(f.messages.every(m => m.channel === 'cobrowserPrivate:state'));
  await f.call('close', { id: f.state().active });
});
