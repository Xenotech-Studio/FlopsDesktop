'use strict';
// Pure Node: fake native events, fake timers, real controllers and rendered React.
// Never launch Electron, connect to a website, or open a user profile.
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), vm = require('node:vm');
const { createNavigation, navigationOverlay, navigationFailure } = require('../main/cobrowserNavigation');
const { createFirstPaintGate } = require('../main/cobrowserFirstPaint');
const { createNewtabHandoff } = require('../main/cobrowserNewtabHandoff');
const { bindHistory } = require('../main/cobrowserHistoryNavigation');
const { fixture: privateFixture } = require('./private-browser-fixture.cjs');
const A = 'https://a.invalid/', B = 'https://b.invalid/';
function fixture(options = {}) {
  const wc = new EventEmitter(), timers = new Map(), calls = [], changes = [];
  let counter = 0, url = '', stops = 0, loading = false;
  wc.getURL = () => url; wc.getTitle = () => 'test'; wc.isDestroyed = () => false;
  wc.isLoadingMainFrame = () => loading;
  wc.stop = () => { stops++; loading = false; wc.emit('did-stop-loading'); };
  wc.reload = () => calls.push({ reload: true }); wc.reloadIgnoringCache = () => calls.push({ hard: true });
  wc.loadURL = (next, options) => {
    loading = true;
    wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url: next });
    const c = { url: next, options }; calls.push(c);
    return new Promise((resolve, reject) => Object.assign(c, { resolve, reject }));
  };
  const nav = createNavigation(wc, { changed: s => changes.push(s), now: () => 123,
    automaticRetryKey: options.automaticRetryKey,
    setTimer: (fn, ms) => { const id = ++counter; timers.set(id, { fn, ms }); return id; },
    clearTimer: id => timers.delete(id) });
  const finish = (target = nav.snapshot().requestedUrl, status = 200) => {
    url = target; loading = false; wc.emit('did-navigate', {}, target, status, ''); wc.emit('did-finish-load'); wc.emit('did-stop-loading');
  };
  const fail = (code = 'ERR_NAME_NOT_RESOLVED', number = -105, target = nav.snapshot().requestedUrl) => {
    if (target === nav.snapshot().requestedUrl) loading = false;
    wc.emit('did-fail-provisional-load', {}, number, code, target, true);
    wc.emit('did-fail-load', {}, number, code, target, true);
    wc.emit('did-stop-loading');
  };
  return { wc, nav, calls, changes, timers, finish, fail, stops: () => stops };
}
for (const [code, category, stage] of [
  ['ERR_NAME_NOT_RESOLVED','dns','dns'], ['ERR_CONNECTION_REFUSED','connection','connection'],
  ['ERR_CONNECTION_RESET','connection','unknown'], ['ERR_CONNECTION_TIMED_OUT','timeout','unknown'],
  ['ERR_INTERNET_DISCONNECTED','network','unknown'], ['ERR_PROXY_CONNECTION_FAILED','proxy','proxy'],
  ['ERR_TUNNEL_CONNECTION_FAILED','proxy','proxy'], ['ERR_SSL_PROTOCOL_ERROR','security','tls'],
  ['ERR_CERT_AUTHORITY_INVALID','security','tls'], ['ERR_CERT_DATE_INVALID','security','tls'],
  ['ERR_BLOCKED_BY_CLIENT','blocked','unknown'], ['ERR_TOO_MANY_REDIRECTS','redirect','http'],
  ['ERR_EMPTY_RESPONSE','response','http'], ['ERR_INVALID_URL','address','address'],
]) test(`failure ${code}: terminal, raw code, conservative phase, no duplicate`, () => {
  const f = fixture(); f.nav.load(A); f.fail(code);
  assert.equal(f.nav.snapshot().status, 'failed'); assert.equal(f.nav.snapshot().error.code, code);
  assert.equal(f.nav.snapshot().error.category, category); assert.equal(f.nav.snapshot().error.stage, stage);
  assert.equal(f.changes.filter(s => s.status === 'failed' && s.error.code === code).length, 2); // failure + stop snapshot
  assert.equal(f.timers.size, 0); assert(navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('first navigation failure keeps requested URL, not bootstrap blank', () => {
  const f = fixture(); f.nav.load(A); f.fail(); assert.equal(f.nav.snapshot().requestedUrl, A);
  assert.equal(f.nav.snapshot().lastCommittedUrl, ''); f.nav.dispose();
});
test('failure after a normal page keeps last committed separately', () => {
  const f = fixture(); f.nav.load(A); f.finish(); f.nav.load(B); f.fail();
  assert.equal(f.nav.snapshot().lastCommittedUrl, A); assert.equal(f.nav.snapshot().requestedUrl, B); f.nav.dispose();
});
test('GET retry reissues failed target, keeps WC identity, does not reload old document', () => {
  const f = fixture(); f.nav.load(A); f.finish(); f.nav.load(B); f.fail(); const old = f.nav.snapshot().sequence;
  assert(f.nav.retry().ok); assert.equal(f.calls.at(-1).url, B); assert(!f.calls.some(c => c.reload));
  assert.equal(f.stops(), 1); assert(f.nav.snapshot().sequence > old); assert.equal(f.nav.snapshot().error, null);
  f.fail('ERR_CONNECTION_REFUSED'); assert.equal(f.nav.snapshot().error.code, 'ERR_CONNECTION_REFUSED'); f.nav.dispose();
});
test('POST failure never replays body', () => {
  const f = fixture(); f.nav.load(A, { postData: [{ bytes: Buffer.from('sentinel') }] }); f.fail();
  assert.equal(f.nav.retry().ok, false); assert.equal(f.calls.length, 1); assert(!JSON.stringify(f.nav.snapshot()).includes('sentinel')); f.nav.dispose();
});
test('same-proxy GET proxy-connect failure retries once after a bounded delay', () => {
  let generation = 7;
  const f = fixture({ automaticRetryKey: () => generation });
  f.nav.load(A); f.fail('ERR_PROXY_CONNECTION_FAILED', -130);
  assert.equal(f.nav.snapshot().status, 'retrying'); assert.equal(navigationOverlay(f.nav.snapshot()), false);
  assert.equal(f.timers.size, 1);
  const timer = [...f.timers.values()][0]; assert.equal(timer.ms, 250); f.timers.clear(); timer.fn();
  assert.equal(f.calls.length, 2); assert.equal(f.calls.at(-1).url, A);
  f.fail('ERR_PROXY_CONNECTION_FAILED', -130);
  assert.equal(f.timers.size, 0, 'the automatic replay has no second budget');
  assert.equal(f.nav.snapshot().status, 'failed'); f.nav.dispose();
});
test('automatic proxy retry is cancelled by route change, navigation change, and unsafe method', () => {
  let generation = 3;
  const changed = fixture({ automaticRetryKey: () => generation });
  changed.nav.load(A); changed.fail('ERR_PROXY_CONNECTION_FAILED', -130);
  const routeTimer = [...changed.timers.values()][0]; changed.timers.clear(); generation++; routeTimer.fn();
  assert.equal(changed.calls.length, 1); assert.equal(changed.nav.snapshot().status, 'failed'); changed.nav.dispose();

  const superseded = fixture({ automaticRetryKey: () => 1 });
  superseded.nav.load(A); superseded.fail('ERR_PROXY_CONNECTION_FAILED', -130);
  const oldTimer = [...superseded.timers.values()][0]; superseded.nav.load(B); oldTimer.fn();
  assert.equal(superseded.calls.length, 2); assert.equal(superseded.calls.at(-1).url, B); superseded.nav.dispose();

  const post = fixture({ automaticRetryKey: () => 1 });
  post.nav.load(A, { postData: [{ bytes: Buffer.from('sentinel') }] });
  post.fail('ERR_PROXY_CONNECTION_FAILED', -130); assert.equal(post.timers.size, 0); post.nav.dispose();
});
test('unknown method from page navigation is not assumed GET', () => {
  const f = fixture(); f.wc.emit('did-start-navigation', { url: A, isMainFrame: true }); f.fail();
  assert.equal(f.nav.retry().ok, false); f.nav.dispose();
});
test('request observer distinguishes page-driven GET from POST', () => {
  for (const method of ['GET','POST']) {
    const f = fixture(); f.wc.emit('did-start-navigation', { url: A, isMainFrame: true });
    f.nav.request({ resourceType: 'mainFrame', url: A, method }); f.fail();
    assert.equal(f.nav.snapshot().method, method); assert.equal(f.nav.retry().ok, method === 'GET'); f.nav.dispose();
  }
});
test('redirect target and actual method drive retry', () => {
  const f = fixture(); f.nav.load(A); f.nav.request({ resourceType: 'mainFrame', url: B, method: 'GET' });
  f.wc.emit('did-redirect-navigation', { url: B, isMainFrame: true }); f.fail();
  assert(f.nav.retry().ok); assert.equal(f.calls.at(-1).url, B); f.nav.dispose();
});
test('late old URL failure cannot replace a new navigation', () => {
  const f = fixture(); f.nav.load(A); f.nav.load(B); f.fail('ERR_NAME_NOT_RESOLVED', -105, A);
  assert.equal(f.nav.snapshot().status, 'loading'); f.finish(B); assert.equal(f.nav.snapshot().status, 'loaded'); f.nav.dispose();
});
test('late did-fail-load paired with old provisional failure cannot poison same-URL retry', () => {
  const f = fixture(); f.nav.load(A);
  f.wc.emit('did-fail-provisional-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', A, true);
  f.nav.retry(); f.wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', A, true);
  assert.equal(f.nav.snapshot().status, 'loading'); f.nav.dispose();
});
test('late rejected loadURL promise is correlated by sequence, even identical URL', async () => {
  const f = fixture(); f.nav.load(A); f.nav.load(A); f.calls[0].reject(Object.assign(Error('secret URL'), { code: 'ERR_FAILED' }));
  await Promise.resolve(); assert.equal(f.nav.snapshot().status, 'loading'); f.nav.dispose();
});
test('loadURL rejection without native error enters same failure state without retaining message', async () => {
  const f = fixture(); f.nav.load(A); f.calls[0].reject(Error('ERR_NAME_NOT_RESOLVED secret-query-cookie'));
  await Promise.resolve(); assert.equal(f.nav.snapshot().error.code, 'ERR_NAME_NOT_RESOLVED');
  assert(!JSON.stringify(f.changes).includes('secret-query-cookie')); f.nav.dispose();
});
for (const reason of ['user stop','download cancellation','superseded navigation']) test(`${reason}: ERR_ABORTED is not an error page`, () => {
  const f = fixture(); f.nav.load(A);
  if (reason === 'user stop') f.nav.stop();
  if (reason === 'superseded navigation') f.nav.load(B);
  f.fail('ERR_ABORTED', -3, A);
  assert(!navigationFailure(f.nav.snapshot())); assert(!navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('iframe/subresource error does not replace top-level page', () => {
  const f = fixture(); f.nav.load(A);
  for (const event of ['did-fail-load','did-fail-provisional-load']) f.wc.emit(event, {}, -105, 'ERR_NAME_NOT_RESOLVED', A, false);
  assert.equal(f.nav.snapshot().status, 'loading'); f.finish(); assert.equal(f.nav.snapshot().status, 'loaded'); f.nav.dispose();
});
test('did-stop-loading alone never announces success', () => {
  const f = fixture(); f.nav.load(A); f.wc.stop();
  assert.equal(f.nav.snapshot().status, 'cancelled'); assert.notEqual(f.nav.outcome(true, true).outcome, 'loaded'); f.nav.dispose();
});
for (const status of [200,404,500]) test(`HTTP ${status} preserves committed server document`, () => {
  const f = fixture(); f.nav.load(A); f.finish(A, status);
  assert.equal(f.nav.snapshot().status, 'loaded'); assert(!navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('legal blank document is successful, never inspected for DOM content', () => {
  const f = fixture(); f.nav.load('about:blank'); f.finish('about:blank');
  assert.equal(f.nav.snapshot().status, 'loaded'); assert(!navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('elapsed time produces no timer, state broadcast, slow field or cancellation', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(); f.nav.load(A); const before = f.changes.length;
  assert.equal(f.timers.size, 0); t.mock.timers.tick(60000);
  assert.equal(f.changes.length, before);
  assert.equal(f.nav.snapshot().status, 'loading'); assert(!('slow' in f.nav.snapshot())); assert.equal(f.stops(), 0);
  f.finish(); assert(!navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('refresh before commit retries requested target without depending on elapsed time', () => {
  const f = fixture(); f.nav.load(A); f.nav.retry();
  assert.equal(f.calls.at(-1).url, A); assert.equal(f.stops(), 1); f.nav.dispose();
});
test('crash terminal has reason, retry stays on same controller/WC and URL', () => {
  const f = fixture(); f.nav.load(A); f.finish(); f.wc.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 9 });
  assert.equal(f.nav.snapshot().status, 'crashed'); assert.equal(f.nav.snapshot().error.reason, 'crashed');
  assert(f.nav.retry().ok); assert.equal(f.calls.at(-1).url, A); f.nav.dispose();
});
test('unresponsive is distinct from crashed and responsive restores page', () => {
  const f = fixture(); f.nav.load(A); f.finish(); f.wc.emit('unresponsive');
  assert.equal(f.nav.snapshot().status, 'loaded'); assert(f.nav.snapshot().unresponsive); assert(!navigationFailure(f.nav.snapshot()));
  f.wc.emit('responsive'); assert(!navigationOverlay(f.nav.snapshot())); f.nav.dispose();
});
test('agent outcomes distinguish acceptance, timeout, success, failure', () => {
  const f = fixture(); f.nav.load(A); assert.equal(f.nav.outcome(false, false).outcome, 'accepted');
  assert.equal(f.nav.outcome(true, false).outcome, 'timeout'); f.finish(); assert.equal(f.nav.outcome(true, true).outcome, 'loaded');
  f.nav.load(B); f.fail(); assert.equal(f.nav.outcome(true, true).outcome, 'failed'); f.nav.dispose();
});
test('failed/internal error document does not enter history; real HTTP 404 does', () => {
  const f = fixture(), records = [];
  bindHistory(f.wc, { store: { record: v => records.push(v), title() {} }, tab: 'normal', source: () => 'user', allowed: f.nav.historyAllowed });
  f.nav.load(A); f.fail(); f.wc.emit('did-navigate', {}, 'chrome-error://chromewebdata/'); f.wc.emit('did-navigate', {}, A);
  assert.equal(records.length, 0); f.nav.load(B); f.finish(B,404); assert.equal(records.length, 1); f.nav.dispose();
});
test('first-paint cancellation removes cover/listeners and ignores late readback; retry can retrack', async () => {
  const f = fixture(); let removed = 0, resolve;
  const win = { view: { webContents: f.wc, getVisible: () => true }, _navSeq: 1 };
  const gate = createFirstPaintGate({ createCover: () => ({ setVisible() {}, setBounds() {}, setBackgroundColor() {} }),
    mountCover: () => true, removeCover: () => removed++, attached: () => true, eligible: () => true,
    frame: () => new Promise(r => { resolve = r; }), layout() {}, color: () => '#fff' });
  gate.track(win); gate.prepare(win, { width: 10, height: 10 }, true); gate.afterLayout(); await Promise.resolve();
  gate.cancel(win); assert.equal(removed, 1); resolve(true); await Promise.resolve(); await Promise.resolve();
  assert(!gate.ready(win)); assert(gate.track(win)); gate.cancel(win); f.nav.dispose();
});
test('newtab failure ends old-page cover immediately; late frame cannot revive it', async () => {
  const child = { view: { webContents: new EventEmitter(), getVisible: () => true }, _bootstrapDone: true };
  child.view.webContents.getURL = () => A;
  let visible = true, retired = 0, resolve;
  const old = { view: { webContents: new EventEmitter(), setVisible: v => { visible = v; } } };
  const handoff = createNewtabHandoff({ presentation: () => ({}), attached: () => true, raise: () => true,
    frame: () => new Promise(r => { resolve = r; }), retire: () => retired++, layout() {} });
  handoff.begin(old, child); child.view.webContents.emit('did-stop-loading'); handoff.afterLayout(); await Promise.resolve();
  handoff.cancel(child); assert(!visible); assert.equal(retired, 1); assert.equal(handoff.previousFor(child), undefined);
  resolve(); await Promise.resolve(); await Promise.resolve(); handoff.cancel(child); assert.equal(retired, 1);
});
test('private errors are per tab, stay on private IPC, and hide native view', async () => {
  const f = privateFixture(); await f.call('bind'); await f.call('new'); await f.call('navigate', { url: A });
  const first = f.state().active; await f.call('new'); await f.call('navigate', { url: B }); await f.layout(1);
  const wc = f.pages[0].webContents;
  wc.emit('did-start-navigation', { isMainFrame: true, url: 'https://PRIVATE-SENTINEL.invalid/' });
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://PRIVATE-SENTINEL.invalid/', true);
  assert.equal(f.state().tabs.find(t => t.id === first).navigation.status, 'failed');
  assert.equal(f.state().tabs.find(t => t.id === f.state().active).navigation.status, 'loaded');
  await f.call('activate', { id: first }); assert.equal(f.pages[0].visible, false);
  assert(f.messages.every(m => m.channel === 'cobrowserPrivate:state')); assert.equal(f.state().error, '');
});

// Execute the real command handlers with safe stubs, not just regex assertions.
const source = fs.readFileSync(require.resolve('../main/browserView'), 'utf8');
const ast = require('acorn').parse(source, { ecmaVersion: 'latest' });
const extract = name => { const n = ast.body.find(n => n.type === 'FunctionDeclaration' && n.id.name === name); assert(n, name); return source.slice(n.start,n.end); };
function commandFixture() {
  const f = fixture(), win = { id: 'normal', navigation: f.nav, view: { webContents: f.wc } };
  const conv = { windowIds: ['normal'] };
  const s = { navigationFailure, navigationOverlay, historyIntent() {}, getConv: () => conv, touchConv() {}, nowMs: () => 1,
    pruneDeadWindows() {}, activeWindowOf: () => win, getWindow: () => win, normalizeObjectId: x => x,
    isDefaultPageWindow: () => false, waitMs: async () => {},
    convWindowsPayload: () => ({ tabs: [{ id: win.id, navigation: f.nav.snapshot() }], activeId: win.id }),
    frameClient: async () => assert.fail('must not need a frame client'), startFrameStream: async () => assert.fail('must not start capture'),
    resolveWindow: async () => ({ win }), capturePng: async () => assert.fail('must not capture failed page') };
  vm.createContext(s); vm.runInContext(extract('runCommand'), s);
  return { ...f, win, s, command: c => s.runCommand(c, {}, 'conv', { origin: 'agent' }) };
}
for (const command of ['frame.start','frame.next','frame.grab','screenshot','view.viewportStill','read','query','input.click']) {
  test(`remote ${command}: website failure returned without capture/DOM dependency`, async () => {
    const f = commandFixture(); f.nav.load(A); f.fail(); const r = await f.command(command);
    assert.equal((r.navigation || r.tabs?.[0]?.navigation).status, 'failed'); assert(!r.base64); f.nav.dispose();
  });
}
test('remote screencast unavailable still returns independent navigation state', async () => {
  const f = commandFixture(); f.nav.load(A); f.finish();
  f.s.frameClient = async () => null; f.s.startFrameStream = async () => false;
  const r = await f.command('frame.next'); assert.equal(r.captureError, 'screencast unavailable');
  assert.equal(r.tabs[0].navigation.status, 'loaded'); assert.equal(r.ok, true); f.nav.dispose();
});
test('remote late capture result after navigation failure discards pixels', async () => {
  const f = commandFixture(); f.nav.load(A); f.finish(); f.wc.getTitle = () => 'ok';
  f.s.frameClient = async () => null; f.s.startFrameStream = async () => true;
  f.s.takeFrame = async () => { f.nav.load(B); f.fail(); return { base64: 'STALE-PIXELS' }; };
  const r = await f.command('frame.next'); assert.equal(r.base64, ''); assert.equal(r.tabs[0].navigation.status, 'failed'); f.nav.dispose();
});
test('no new persistent navigation diagnostics or security bypass; private has no ordinary state channel', () => {
  const module = fs.readFileSync(require.resolve('../main/cobrowserNavigation'), 'utf8');
  assert(!/require\(['"](?:node:)?fs|console\.|setCertificateVerifyProc|ignore-certificate-errors/.test(module));
  assert(!extract('windowRecord').includes('navigation'));
  const privateSource = fs.readFileSync(require.resolve('../main/cobrowserPrivateEmbedded'),'utf8');
  assert(!privateSource.includes("send('browser:")); assert(!privateSource.includes('g.error = \'页面未能加载'));
});

function loadComponent(name = 'default') {
  const code = require('@babel/core').transformFileSync(require.resolve('../src/components/CobrowserNavigationStatus.jsx'), {
    configFile: false, babelrc: false, presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'] }).code;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, URL, require: id => id.endsWith('.css') ? {} : require(id) });
  return module.exports[name];
}
for (const status of ['slow', 'unresponsive', 'failed', 'crashed']) {
  test(`${status}: viewport capture remains available for notices`, async () => {
    const terminal = ['failed', 'crashed'].includes(status);
    let captures = 0;
    const win = { id: 'normal', navigation: { snapshot: () => ({ status: terminal ? status : 'loading', [status]: true, sequence: 1 }) },
      view: { webContents: { capturePage: async () => { captures++; return { isEmpty: () => false, toJPEG: () => Buffer.from('frame') }; } } } };
    const sandbox = { windows: new Map([['normal', win]]), navigationOverlay, waitMs: () => new Promise(() => {}) };
    vm.createContext(sandbox); vm.runInContext(extract('captureViewportStill'), sandbox);
    assert.equal(!!await sandbox.captureViewportStill(win), !terminal);
    assert.equal(captures, terminal ? 0 : 1);
  });
  test(`${status}: only terminal failure replaces UI and hides ordinary native view`, () => {
    const terminal = ['failed', 'crashed'].includes(status);
    const n = { status: terminal ? status : 'loading', loading: !terminal, [status]: true, requestedUrl: A, canRetry: true };
    assert.equal(navigationOverlay(n), terminal);
    assert.equal(loadComponent('hasNavigationStatus')(n), terminal);
    const render = component => require('react-dom/server').renderToStaticMarkup(require('react').createElement(component, { navigation: n }));
    assert.equal(!!render(loadComponent()), terminal);
    const notice = render(loadComponent('CobrowserNavigationNotice'));
    assert.equal(!!notice, status === 'unresponsive');
    if (status === 'unresponsive') { assert(notice.includes('停止加载')); assert(!notice.includes('cobrowser-navigation-card')); }
    let visible = true;
    const sandbox = { navigationOverlay, getMainWindow: () => null, viewAttached: () => true, clearTimeout };
    vm.createContext(sandbox); vm.runInContext(extract('mountPage'), sandbox);
    const win = { navigation: { snapshot: () => n }, view: { webContents: { isDestroyed: () => false }, setVisible: v => { visible = v; } } };
    assert.equal(sandbox.mountPage(win, {}, 'test'), !terminal); assert.equal(visible, !terminal);
  });
  test(`${status}: private native view remains visible for notices`, async t => {
    if (status === 'slow') t.mock.timers.enable({ apis: ['setTimeout'] });
    const f = privateFixture(); await f.call('bind'); await f.call('new');
    await f.call('navigate', { url: A }); await f.layout(1);
    const wc = f.pages[0].webContents;
    if (status === 'slow') {
      wc.emit('did-start-navigation', { isMainFrame: true, url: A });
      t.mock.timers.tick(10000);
      assert(!('slow' in f.state().tabs[0].navigation));
    } else if (status === 'unresponsive') wc.emit('unresponsive');
    else if (status === 'crashed') wc.emit('render-process-gone', {}, { reason: 'crashed' });
    else { wc.emit('did-start-navigation', { isMainFrame: true, url: A }); wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', A, true); }
    assert.equal(f.pages[0].visible, !['failed','crashed'].includes(status));
    await f.call('close', { id: f.state().active });
  });
}
test('notice is outside native/canvas viewport in both branches', () => {
  for (const file of ['CobrowserPane.jsx', 'CobrowserPrivatePane.jsx']) {
    const source = fs.readFileSync(require.resolve(`../src/components/${file}`), 'utf8');
    assert(source.indexOf('<CobrowserNavigationNotice') < source.indexOf('<div className="cobrowser-viewport-wrap"'));
    const toolbar = source.slice(source.indexOf('className="browser-addressbar'), source.indexOf('<CobrowserNavigationNotice'));
    assert(toolbar.includes('aria-label="停止加载"'));
    assert(toolbar.includes("'stop'"));
  }
});
test('real error UI renders host/code/details, no query credentials, no certificate bypass', () => {
  const f = fixture(); f.nav.load('https://user:secret@example.invalid/?private-query'); f.fail('ERR_CERT_AUTHORITY_INVALID');
  const html = require('react-dom/server').renderToStaticMarkup(require('react').createElement(loadComponent(), { navigation: f.nav.snapshot(), device: '执行端' }));
  assert(html.includes('连接不安全')); assert(html.includes('ERR_CERT_AUTHORITY_INVALID')); assert(html.includes('重试'));
  assert(html.includes('执行端')); assert(!html.includes('secret')); assert(!html.includes('private-query')); assert(!html.includes('继续前往')); f.nav.dispose();
});
test('viewer distinguishes offline executor, site failure, capture unavailable', () => {
  const ui = fs.readFileSync(require.resolve('../src/components/CobrowserPane.jsx'),'utf8');
  assert(ui.includes('(!isCross || !crossOffline) && <CobrowserNavigationStatus'));
  assert(ui.includes('hasNavigationStatus(activeTab?.navigation) ? null : relayError && relayConnected'));
  assert(ui.includes('网站状态可达，但画面暂时不可用'));
  assert(ui.includes('「{crossDeviceName}」当前离线'));
});
test('certificate policy defers explicit denial until after event dispatch; only main-frame errors replace the page', async () => {
  const f = fixture(); f.nav.load(A); let prevented = 0; const decisions = [];
  f.wc.emit('certificate-error', { preventDefault: () => prevented++ }, A, 'net::ERR_CERT_DATE_INVALID', {}, v => decisions.push(v), false);
  assert.equal(f.nav.snapshot().status, 'loading');
  f.wc.emit('certificate-error', { preventDefault: () => prevented++ }, A, 'net::ERR_CERT_DATE_INVALID', {}, v => decisions.push(v), true);
  assert.equal(f.nav.snapshot().error.code, 'ERR_CERT_DATE_INVALID');
  assert.equal(prevented, 2);
  assert.deepEqual(decisions, []);
  f.nav.dispose();
  await Promise.resolve();
  assert.deepEqual(decisions, []);
  await new Promise(setImmediate);
  assert.deepEqual(decisions, [false, false]);
});
test('late IPC/relay snapshots cannot replace newer navigation; recreated WC accepts new instance', () => {
  const { mergeNavigationTabs } = require('../main/cobrowserNavigationProjection');
  const previous = [{ id: 'a', url: B, navigation: { instance: 'one', revision: 4, status: 'failed' } }];
  const stale = [{ id: 'a', url: A, navigation: { instance: 'one', revision: 3, status: 'loading' } }];
  assert.equal(mergeNavigationTabs(previous, stale)[0].url, B);
  stale[0].navigation.instance = 'two'; assert.equal(mergeNavigationTabs(previous, stale)[0].url, A);
  assert.deepEqual(mergeNavigationTabs(previous, []), []);
});
test('native mount recovery cannot reveal a failed page over the shell', () => {
  const f = fixture(); f.nav.load(A); f.fail(); let shown = true;
  const win = { navigation: f.nav, view: { webContents: f.wc, setVisible: v => { shown = v; } } };
  const s = { navigationOverlay }; vm.createContext(s); vm.runInContext(extract('mountPage'), s);
  assert.equal(s.mountPage(win, {}, 'late-recovery'), false); assert.equal(shown, false); f.nav.dispose();
});
test('stream cleanup after renderer crash tolerates missing mainFrame', () => {
  const s = {}; vm.createContext(s); vm.runInContext(extract('restoreDialogs'), s);
  assert.doesNotThrow(() => s.restoreDialogs({ view: { webContents: { isDestroyed: () => false, mainFrame: null } } }));
  assert.doesNotThrow(() => s.restoreDialogs({ view: {} }));
});
test('layout has native failure branch before cast hosting; independent relay polling consumes state', () => {
  const layout = extract('applyBounds');
  assert(layout.indexOf('navigationOverlay(win.navigation?.snapshot())') < layout.indexOf('moveToCastHost(win)'));
  assert(layout.includes('newtabHandoff.cancel(win)')); assert(layout.includes('win.view.setVisible(false)'));
  const ui = fs.readFileSync(require.resolve('../src/components/CobrowserPane.jsx'), 'utf8');
  const polling = ui.slice(ui.indexOf('const probeRtt = async'), ui.indexOf('void probeRtt();'));
  assert(polling.includes('mergeNavigationTabs(previous, result.tabs)'));
  assert(polling.includes('pageUnavailable = true; pixelEpoch++; video.reset()'));
});
test('error/empty viewport surfaces do not falsely occlude anchor, while external overlays still do', () => {
  const html = require('react-dom/server').renderToStaticMarkup(
    require('react').createElement(loadComponent(), { navigation: { status: 'failed', requestedUrl: A, canRetry: true, error: { code: 'ERR_PROXY_CONNECTION_FAILED', category: 'proxy', stage: 'proxy' } } }),
  );
  assert(html.includes('data-native-viewport-surface="navigation-status"'));
  const code = require('@babel/core').transformFileSync(require.resolve('../src/lib/nativeViewportVisibility.js'), {
    configFile: false, babelrc: false, presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code;
  const mod = { exports: {} };
  let topEl = null;
  const wrap = { contains: node => node === anchor || node === ownSurface || node === ownChild };
  const ownSurface = { closest: sel => sel === '[data-native-viewport-surface]' ? ownSurface : null };
  const ownChild = { closest: sel => sel === '[data-native-viewport-surface]' ? ownSurface : null };
  const externalOverlay = { closest: () => null };
  const anchor = {
    isConnected: true,
    parentElement: wrap,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ left: 0, top: 100, right: 800, bottom: 700, width: 800, height: 600 }),
    contains: () => false,
  };
  vm.runInNewContext(code, {
    module: mod, exports: mod.exports,
    require: id => id === 'react' ? {} : require(id),
    window: { innerWidth: 1200, innerHeight: 800 },
    document: { elementsFromPoint: () => [topEl] },
  });
  topEl = ownChild;
  assert.equal(mod.exports.probeAnchor(anchor).occluded, false);
  topEl = externalOverlay;
  assert.equal(mod.exports.probeAnchor(anchor).occluded, true);
  assert.equal(mod.exports.probeAnchor(anchor).blocker, externalOverlay);
});
test('chrome menu layout uses pane presence independently of page-view yield and keeps chrome on top', () => {
  const layout = extract('applyBounds');
  assert(layout.includes('targetConv.paneVisible'));
  assert(layout.includes('targetConv.paneBounds || targetConv.bounds'));
  assert(extract('applyChromeBounds').includes('contentView.children.at(-1) !== chromeView.view'));
  assert(extract('toggleChromeView').includes('visible: chromeView.visible'));
  assert(extract('activeWindowUrl').includes('navigationAddress('));

  const code = require('@babel/core').transformFileSync(require.resolve('../src/lib/nativeViewportVisibility.js'), {
    configFile: false, babelrc: false, presets: [['@babel/preset-env', { targets: { node: 'current' } }]],
  }).code;
  const mod = { exports: {} };
  vm.runInNewContext(code, {
    module: mod, exports: mod.exports,
    require: id => id === 'react' ? {} : require(id),
    window: { innerWidth: 1200, innerHeight: 800 },
    document: { elementsFromPoint: () => [] },
  });
  const visibleWrap = {
    isConnected: true,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ x: 10, y: 100, left: 10, top: 100, right: 810, bottom: 700, width: 800, height: 600 }),
  };
  const hiddenWrap = { ...visibleWrap, checkVisibility: () => false };
  const s1 = mod.exports.probeSurfaceVisible(visibleWrap);
  assert.equal(s1.onScreen, true);
  assert.deepEqual({ ...s1.rect }, { x: 10, y: 100, width: 800, height: 600 });
  assert.equal(mod.exports.probeSurfaceVisible(hiddenWrap).onScreen, false);
  assert.equal(mod.exports.probeSurfaceVisible(null).onScreen, false);
});
