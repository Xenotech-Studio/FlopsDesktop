'use strict';
// Real isolated headless Electron E2E verification for CoBrowser proxy failure
// coverage & independent review fixes:
// - pre-response XHR timeout (ERR_ABORTED) & post-200 XHR timeout (ERR_ABORTED)
//   & post-200 fetch AbortSignal.timeout / AbortController.abort (ERR_FAILED)
// - 503 header + body truncation (subresource + mainFrame, count=1, both HTTP & transport error)
// - 503 download handoff (mainFrame completed + did-fail-load, count=1, no double count)
// - blocked navigation (will-navigate preventDefault) does NOT drop old-page aborts
// - genuine committed main-frame & subframe navigation DOES filter superseded aborts
// - explicit product stop() & direct wc.stop() DO filter stopped subresource aborts
// - ServiceWorker (webContentsId=null) NEVER misattributed to user tab
// - third-party network error + favicon HTTP 404 + HTTP 502
// - per-item different strategies via ordinary addProxyConditions (direct vs proxy)
// - private browser real UI + ephemeral per-session routing with ZERO server/disk/ordinary leak
//
// Run: ./node_modules/.bin/electron scripts/test-proxy-failures-coverage-electron.cjs --user-data-dir=/tmp/flops-probe-<id>
const { app, BrowserWindow, ipcMain, webContents, session } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const babel = require('@babel/core');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile && profile.startsWith('/tmp/flops-probe-'), 'isolated /tmp/flops-probe-* profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const HOSTS = [
  '*.example.test',
  '*.net-fail.test',
  '*.http-404.test',
  '*.http-502.test',
  '*.xhr-timeout.test',
  '*.body-timeout.test',
  '*.fetch-timeout.test',
  '*.fetch-abort.test',
  '*.http-cut.test',
  '*.main-cut.test',
  '*.download-cut.test',
  '*.blocked-stay.test',
  '*.stream-blocked-stay.test',
  '*.nav-cancel.test',
  '*.stream-nav-cancel.test',
  '*.sub-cancel.test',
  '*.stop-res.test',
  '*.sw-backend.test',
  '*.main-fail.test',
  '*.private-fail.test',
];
app.commandLine.appendSwitch('host-resolver-rules', HOSTS.map(h => `MAP ${h} 127.0.0.1`).join(', '));
Object.defineProperty(app, 'isPackaged', { value: true });
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('FAIL timeout'); app.exit(2); }, 90000).unref();

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label = 'timeout', tries = 200) {
  for (let i = 0; i < tries; i += 1) {
    const v = await fn();
    if (v) return v;
    await wait(50);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

const jsxCache = new Map();
function loadJsx(relPath) {
  const full = path.resolve(__dirname, '..', relPath);
  if (jsxCache.has(full)) return jsxCache.get(full);
  const code = babel.transformSync(fs.readFileSync(full, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'],
  }).code;
  const mod = { exports: {} };
  const dir = path.dirname(full);
  vm.runInNewContext(code, {
    module: mod,
    exports: mod.exports,
    URL,
    require(id) {
      if (id.endsWith('.css')) return {};
      if (id === './LeftPaneLeadControls') return { __esModule: true, default: () => React.createElement('span') };
      if (id === '../lib/nativeViewportVisibility' || id === '../lib/browserOcclusionRegistry') return { useNativeViewportPresence: () => ({}), useIsBrowserOccluded: () => false };
      if (id === '../../main/cobrowserTabEdgeFade') return require('../main/cobrowserTabEdgeFade');
      if (id === '../../main/cobrowserNavigationProjection') return require('../main/cobrowserNavigationProjection');
      if (id.startsWith('./') || id.startsWith('../')) {
        for (const cand of [path.resolve(dir, id), path.resolve(dir, `${id}.jsx`), path.resolve(dir, `${id}.js`), path.resolve(dir, `${id}.mjs`)]) {
          if (fs.existsSync(cand) && /\.(?:jsx|js|mjs)$/.test(cand)) return loadJsx(path.relative(path.resolve(__dirname, '..'), cand));
        }
      }
      return require(id);
    },
  });
  jsxCache.set(full, mod.exports);
  return mod.exports;
}

app.whenReady().then(async () => {
  const openSockets = new Set();
  const heldResponses = new Set();
  const hits = [];
  const serverPutBodies = [];
  let prefState = null;

  const origin = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));
    const host = String(req.headers.host || '').split(':')[0];
    hits.push(`${host}${req.url}`);

    if (req.url === '/api/cobrowser/proxy-preferences' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        user_id: 'probe-user',
        owned: [prefState],
        active: {
          status: 'active',
          has_selection: true,
          preference_id: prefState.id,
          is_owner: true,
          readonly: false,
          approved_addresses: prefState.sources.map(s => s.address),
          unapproved_addresses: [],
          preference: prefState,
        },
      }));
      return;
    }
    if (req.url === `/api/cobrowser/proxy-preferences/${prefState.id}` && req.method === 'PUT') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        serverPutBodies.push(body);
        const parsed = JSON.parse(body || '{}');
        prefState = {
          ...prefState,
          name: parsed.name || prefState.name,
          default_route: parsed.default_route || prefState.default_route,
          sources: Array.isArray(parsed.sources) ? parsed.sources : prefState.sources,
          rules: Array.isArray(parsed.rules) ? parsed.rules : prefState.rules,
          revision: prefState.revision + 1,
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, preference: prefState }));
      });
      return;
    }
    if (req.url.startsWith('/api/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, windows: [], bookmarks: [] }));
      return;
    }

    const cors = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
    if (req.url === '/sw.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript', ...cors });
      res.end(`self.addEventListener('activate',e=>e.waitUntil(clients.claim()));self.addEventListener('fetch',e=>{if(new URL(e.request.url).pathname==='/worker-forward')e.respondWith(fetch('http://api.sw-backend.test:'+location.port+'/from-worker'));});`);
      return;
    }
    if (host.endsWith('sw-backend.test')) {
      res.writeHead(502, { 'Content-Type': 'text/plain', ...cors });
      res.end('sw bad gateway');
      return;
    }
    if (host.endsWith('net-fail.test') || host.endsWith('main-fail.test')) {
      req.socket.destroy();
      return;
    }
    if (host.endsWith('http-404.test')) {
      res.writeHead(404, { 'Content-Type': 'text/plain', ...cors });
      res.end('Not Found');
      return;
    }
    if (host.endsWith('http-502.test')) {
      res.writeHead(502, { 'Content-Type': 'text/plain', ...cors });
      res.end('Bad Gateway');
      return;
    }
    if (host.endsWith('http-cut.test') || host.endsWith('main-cut.test')) {
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Content-Length': '1000', ...cors });
      res.write('partial');
      setTimeout(() => req.socket.destroy(), 150);
      return;
    }
    if (host.endsWith('download-cut.test')) {
      res.writeHead(503, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=probe.txt', ...cors });
      res.end('download error');
      return;
    }
    if (host.endsWith('body-timeout.test') || host.endsWith('fetch-timeout.test') || host.endsWith('fetch-abort.test') || host.endsWith('stream-nav-cancel.test') || host.endsWith('stream-blocked-stay.test')) {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff', ...cors });
      res.write('chunk'.repeat(1024));
      heldResponses.add(res);
      req.on('close', () => heldResponses.delete(res));
      return;
    }
    if (host.endsWith('xhr-timeout.test') || host.endsWith('nav-cancel.test') || host.endsWith('sub-cancel.test') || host.endsWith('blocked-stay.test') || host.endsWith('stop-res.test')) {
      heldResponses.add(res);
      req.on('close', () => heldResponses.delete(res));
      return;
    }
    if (host.endsWith('private-fail.test')) {
      if (req.url === '/http503') {
        res.writeHead(503, { 'Content-Type': 'text/plain', ...cors });
        res.end('Service Unavailable');
        return;
      }
      if (req.url === '/stall') {
        heldResponses.add(res);
        req.on('close', () => heldResponses.delete(res));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<title>Private Page</title>Private OK');
      return;
    }
    if (req.url === '/stoptest') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.write(`<title>stop</title><img src="http://img.stop-res.test:${origin.address().port}/stall-img">`);
      heldResponses.add(res);
      req.on('close', () => heldResponses.delete(res));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Coverage Probe</title><h1>OK</h1>');
  });

  const forward = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('via local proxy');
  });

  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => forward.listen(0, '127.0.0.1', resolve));
  const port = origin.address().port;
  const proxyPort = forward.address().port;

  prefState = {
    id: 'pxp_coverage',
    name: 'Coverage Plan',
    revision: 1,
    readonly: false,
    is_owner: true,
    owner_user_id: 'probe-user',
    default_route: 'direct',
    sources: [{
      id: 'src_local',
      name: 'LocalProxy',
      protocol: 'http',
      host: '127.0.0.1',
      port: proxyPort,
      address: `http://127.0.0.1:${proxyPort}`,
    }],
    rules: [],
  };

  const proxy = require('../main/cobrowserProxy');
  const browser = require('../main/browserView');
  const command = (name, args = {}) => browser.execCommand(name, args, { origin: 'user', conversationId: 'coverage-conv' });

  const shell = new BrowserWindow({
    show: false,
    width: 1000,
    height: 750,
    webPreferences: { sandbox: true, preload: path.resolve(__dirname, '../bridge/preload.js') },
  });
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
  ipcMain.on('scroll-perf:available', event => { event.returnValue = false; });
  ipcMain.handle('app:getVersion', () => 'coverage-probe');
  for (const [name, value] of [
    ['getCobrowserZoom', { zoom: 1 }],
    ['getCobrowserWebApiGrants', { grants: [] }],
    ['getCobrowserTrustedInsecureOrigins', { origins: [], applied: [] }],
  ]) ipcMain.handle(`core:settings:${name}`, () => value);

  const privateStates = [];
  const origSend = shell.webContents.send.bind(shell.webContents);
  shell.webContents.send = (channel, data) => {
    if (channel === 'cobrowserPrivate:state') privateStates.push(data);
    return origSend(channel, data);
  };

  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank');

  const authRes = await proxy.setAuth({
    userId: 'probe-user',
    serverBaseUrl: `http://127.0.0.1:${port}`,
    accessToken: 'probe-token',
    deviceId: 'probe-dev',
  });
  assert.equal(authRes.ok, true, authRes.error);
  await proxy.setMode('auto');

  const ses = session.fromPartition('persist:flopsbrowser');
  ses.on('will-download', e => e.preventDefault());

  const tabA = await command('tab.new', { url: `http://app.example.test:${port}/` });
  let wcA;
  await until(() => {
    wcA = webContents.getAllWebContents().find(w => w.getURL() === `http://app.example.test:${port}/`);
    return wcA && !wcA.isLoading();
  }, 'tabA load');

  // --- 1. Pre-response XHR timeout + Post-200 XHR timeout + Post-200 fetch timeout & abort ---
  await wcA.executeJavaScript(`Promise.all([
    new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', 'http://sdk.xhr-timeout.test:${port}/init'); x.timeout = 200; x.ontimeout = () => r('pre'); x.send(); }),
    new Promise(r => { const x = new XMLHttpRequest(); x.open('GET', 'http://sdk.body-timeout.test:${port}/body'); x.timeout = 250; x.ontimeout = () => r('body'); x.send(); }),
    (async () => { const r = await fetch('http://sdk.fetch-timeout.test:${port}/t', { signal: AbortSignal.timeout(250) }); await r.text().catch(() => null); })(),
    (async () => { const ac = new AbortController(); const r = await fetch('http://sdk.fetch-abort.test:${port}/a', { signal: ac.signal }); await r.body.getReader().read(); ac.abort(); })(),
  ])`);
  await until(() => {
    const f = proxy.publicState(tabA.id).failures;
    return ['xhr-timeout.test', 'body-timeout.test', 'fetch-timeout.test', 'fetch-abort.test'].every(d => f.some(r => r.domain === d));
  }, 'all 4 abort/timeout variants retained');

  const abortedState = proxy.publicState(tabA.id);
  for (const dom of ['xhr-timeout.test', 'body-timeout.test', 'fetch-timeout.test', 'fetch-abort.test']) {
    const row = abortedState.failures.find(r => r.domain === dom);
    assert.equal(row.counts.confirmed, 0, `${dom} must not be counted as confirmed failure`);
    assert.equal(row.counts.aborted, 1, `${dom} must be counted as aborted`);
    assert.ok(row.summary.includes('已中止') && row.summary.includes('原因待确认'), `${dom} summary: ${row.summary}`);
  }
  const { default: CobrowserProxyFailures, failureEntryLabel } = loadJsx('src/components/CobrowserProxyFailures.jsx');
  assert.equal(failureEntryLabel(abortedState.failures), '4 个资源已中止（待确认）');

  // --- 2. Blocked navigation (will-navigate preventDefault) must NOT suppress current-page aborts (pre-response OR post-200 fetch) ---
  await wcA.executeJavaScript(`(() => {
    const x = new XMLHttpRequest(); x.open('GET', 'http://sdk.blocked-stay.test:${port}/s'); x.timeout = 300; x.send();
    (async () => { const r = await fetch('http://stream.stream-blocked-stay.test:${port}/sse', { signal: AbortSignal.timeout(300) }); await r.text().catch(() => null); })();
  })()`);
  await until(() => hits.some(h => h.startsWith('sdk.blocked-stay.test')) && hits.some(h => h.startsWith('stream.stream-blocked-stay.test')), 'blocked-stay hits');
  wcA.once('will-navigate', e => e.preventDefault());
  await wcA.executeJavaScript(`location.href = '/blocked-nav'; void 0`);
  await until(() => {
    const f = proxy.publicState(tabA.id).failures;
    return f.some(r => r.domain === 'blocked-stay.test') && f.some(r => r.domain === 'stream-blocked-stay.test');
  }, 'blocked-stay & post-200 stream abort retained after prevented nav');

  // --- 3. Genuine committed main-frame & subframe navigation cancellations MUST be filtered (including post-200 streaming fetch!) ---
  await wcA.executeJavaScript(`(() => {
    fetch('http://pending.nav-cancel.test:${port}/slow').catch(() => null);
    fetch('http://stream.stream-nav-cancel.test:${port}/sse').then(r => r.text()).catch(() => null);
  })()`);
  await until(() => hits.some(h => h.startsWith('pending.nav-cancel.test')) && hits.some(h => h.startsWith('stream.stream-nav-cancel.test')), 'nav-cancel & stream-nav-cancel hits');
  await wait(120);
  await wcA.loadURL(`http://app.example.test:${port}/after-nav`);
  await wait(300);
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'nav-cancel.test'), false, 'committed main nav cancel ignored');
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'stream-nav-cancel.test'), false, 'committed main nav cancel of post-200 streaming fetch MUST be ignored (zero false positive)');

  await wcA.executeJavaScript(`(() => { const f = document.createElement('iframe'); f.id = 'sub'; f.src = '/iframe1'; document.body.append(f); })()`);
  await until(() => hits.some(h => h.endsWith('/iframe1')), 'iframe1 load');
  await wait(120);
  await wcA.executeJavaScript(`document.querySelector('#sub').contentWindow.fetch('http://pending.sub-cancel.test:${port}/slow').catch(() => null); void 0`);
  await until(() => hits.some(h => h.startsWith('pending.sub-cancel.test')), 'sub-cancel hit');
  await wcA.executeJavaScript(`document.querySelector('#sub').src = '/iframe2'; void 0`);
  await wait(300);
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'sub-cancel.test'), false, 'committed subframe nav cancel ignored');

  // --- 4. Subresource 503+truncation, network error, favicon 404, HTTP 502 ---
  await wcA.executeJavaScript(`Promise.allSettled([
    fetch('http://cdn.net-fail.test:${port}/asset.js'),
    fetch('http://static.http-404.test:${port}/favicon.ico'),
    fetch('http://gw.http-502.test:${port}/api'),
    fetch('http://cut.http-cut.test:${port}/trunc').then(r => r.text()),
  ]).then(() => true)`);
  await until(() => {
    const f = proxy.publicState(tabA.id).failures;
    return ['net-fail.test', 'http-404.test', 'http-502.test', 'http-cut.test'].every(d => f.some(r => r.domain === d));
  }, 'network + http404 + http502 + http-cut recorded');

  const httpCutRow = proxy.publicState(tabA.id).failures.find(r => r.domain === 'http-cut.test');
  assert.equal(httpCutRow.count, 1, '503+truncation must count as 1 request');
  assert.equal(httpCutRow.summary, 'HTTP 503 · 网络错误 (ERR_CONTENT_LENGTH_MISMATCH)');
  const mixedLabel = failureEntryLabel(proxy.publicState(tabA.id).failures);
  assert.ok(mixedLabel.includes('加载失败') && mixedLabel.includes('已中止'), `unexpected mixed label: ${mixedLabel}`);

  // --- 5. Main-frame 503+truncation, 503 download handoff (no double count), and stop() ---
  const tabB = await command('tab.new', { url: `http://down.main-cut.test:${port}/cut` });
  await until(() => proxy.publicState(tabB.id).failures.some(r => r.domain === 'main-cut.test'), 'main-cut recorded');
  const mainCutRow = proxy.publicState(tabB.id).failures.find(r => r.domain === 'main-cut.test');
  assert.equal(mainCutRow.count, 1);
  assert.equal(mainCutRow.summary, 'HTTP 503 · 网络错误 (ERR_CONTENT_LENGTH_MISMATCH)');

  let wcB;
  await until(() => {
    wcB = webContents.getAllWebContents().find(w => w !== wcA && w !== shell.webContents);
    return Boolean(wcB);
  }, 'wcB lookup');
  await wcB.loadURL(`http://dl.download-cut.test:${port}/dl`).catch(() => {});
  await until(() => proxy.publicState(tabB.id).failures.some(r => r.domain === 'download-cut.test'), 'download-cut recorded');
  await wait(200);
  const dlRow = proxy.publicState(tabB.id).failures.find(r => r.domain === 'download-cut.test');
  assert.equal(dlRow.count, 1, 'download 503 + did-fail-load must not double count');
  assert.equal(dlRow.summary, 'HTTP 503 · 网络错误 (ERR_INVALID_RESPONSE)');

  // Real stop() on loading page with stalled image -> stop-res.test MUST NOT be reported
  const stopLoad = wcB.loadURL(`http://app.example.test:${port}/stoptest`).catch(() => {});
  await until(() => hits.some(h => h.startsWith('img.stop-res.test')), 'stop-res hit');
  await wait(120);
  wcB.stop();
  await stopLoad;
  await wait(250);
  assert.equal(proxy.publicState(tabB.id).failures.some(r => r.domain === 'stop-res.test'), false, 'stop() cancel must not be reported');

  // --- 6. ServiceWorker unowned request must NEVER be misattributed to user tab ---
  await wcB.loadURL(`http://127.0.0.1:${port}/`);
  await wcB.executeJavaScript(`(async () => {
    await navigator.serviceWorker.register('/sw.js');
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
    }
    return fetch('/worker-forward').then(r => r.status);
  })()`);
  await wait(250);
  assert.equal(proxy.publicState(tabB.id).failures.some(r => r.domain === 'sw-backend.test'), false, 'SW request must not be misattributed');
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'sw-backend.test'), false);

  // --- 7. Ordinary per-item different routing strategies via existing addProxyConditions ---
  const r1 = await proxy.addProxyConditions({ source: 'failures', tabId: tabA.id, domains: ['xhr-timeout.test'], action: 'direct' });
  assert.equal(r1.ok, true);
  const r2 = await proxy.addProxyConditions({ source: 'failures', tabId: tabA.id, domains: ['net-fail.test'], action: 'src_local' });
  assert.equal(r2.ok, true);
  await until(async () => (await ses.resolveProxy('http://sdk.net-fail.test/')) === `PROXY 127.0.0.1:${proxyPort}`, 'ordinary PAC proxy route');
  assert.equal(await ses.resolveProxy('http://sdk.xhr-timeout.test/'), 'DIRECT');
  const putCountBeforePrivate = serverPutBodies.length;

  // --- 8. Private window real UI + ephemeral routing + ZERO server/disk/ordinary leak ---
  const invokePrivate = payload => shell.webContents.executeJavaScript(
    `window.cobrowserPrivate.command(${JSON.stringify(payload)})`,
  );
  const owner = 'priv-owner-e2e';
  const cid = 'coverage-conv';
  assert.equal((await invokePrivate({ conversationId: cid, owner, action: 'bind' })).ok, true);
  assert.equal((await invokePrivate({ conversationId: cid, owner, action: 'new' })).ok, true);
  assert.equal((await invokePrivate({
    conversationId: cid,
    owner,
    action: 'layout',
    sequence: 1,
    visible: true,
    pageVisible: true,
    bounds: { x: 0, y: 80, width: 800, height: 500 },
  })).ok, true);
  const privTabId = privateStates.at(-1)?.active;
  assert.ok(privTabId);
  assert.equal((await invokePrivate({
    conversationId: cid,
    owner,
    action: 'navigate',
    id: privTabId,
    url: `http://app.private-fail.test:${port}/`,
  })).ok, true);

  let privWc;
  await until(() => {
    privWc = webContents.getAllWebContents().find(w => w.getURL() === `http://app.private-fail.test:${port}/`);
    return privWc && !privWc.isLoading();
  }, 'private tab load');

  await privWc.executeJavaScript(`Promise.allSettled([
    fetch('http://api.private-fail.test:${port}/http503'),
    new Promise(resolve => {
      const x = new XMLHttpRequest();
      x.open('GET', 'http://slow.private-fail.test:${port}/stall', true);
      x.timeout = 200;
      x.ontimeout = () => resolve('timeout');
      x.onerror = () => resolve('error');
      x.send();
    }),
  ]).then(() => true)`);

  await until(() => {
    const tab = privateStates.at(-1)?.tabs?.find(t => t.id === privTabId);
    return tab?.failures?.some(r => r.domain === 'private-fail.test' && r.counts.http >= 1 && r.counts.aborted >= 1);
  }, 'private failures captured');

  // Open private failure panel and render real CobrowserPrivatePane JSX
  assert.equal((await invokePrivate({ conversationId: cid, owner, action: 'proxyFailuresPanel', open: true })).ok, true);
  const privSnap = privateStates.at(-1);
  assert.equal(privSnap.proxyFailuresOpen, true);
  const { default: CobrowserPrivatePane } = loadJsx('src/components/CobrowserPrivatePane.jsx');
  const privHtml = renderToStaticMarkup(React.createElement(CobrowserPrivatePane, {
    group: { state: privSnap, command() {}, error: '', viewportRef: { current: null } },
    paneProps: { hideModeSwitcher: true },
    toggle: null,
  }));
  assert.ok(privHtml.includes('*.private-fail.test'), 'private pane must render failure domain');
  assert.ok(privHtml.includes('HTTP 503') && privHtml.includes('已中止'), 'private pane must show honest status');
  assert.ok(privHtml.includes('仅对本次无痕会话临时生效，不上传服务器、不写入普通配置'), 'private pane must state ephemeral scope');
  assert.ok(privHtml.includes('LocalProxy'), 'private pane must list available proxy source for ephemeral selection');

  // Apply ephemeral proxy strategy inside private session ONLY
  const privApply = await invokePrivate({
    conversationId: cid,
    owner,
    action: 'applyProxyFailures',
    id: privTabId,
    domains: ['private-fail.test'],
    target: 'src_local',
  });
  assert.equal(privApply.ok, true);
  assert.equal(privateStates.at(-1).proxyFailuresOpen, false);
  assert.equal(privateStates.at(-1).tabs.find(t => t.id === privTabId).failures.length, 0);

  // Verify ephemeral routing took effect ONLY on private session, ZERO server PUT, ZERO ordinary/disk leak!
  assert.equal(await privWc.session.resolveProxy('http://api.private-fail.test/'), `PROXY 127.0.0.1:${proxyPort}`);
  assert.equal(await ses.resolveProxy('http://api.private-fail.test/'), 'DIRECT', 'ordinary session must NOT inherit private rule');
  assert.equal(serverPutBodies.length, putCountBeforePrivate, 'private rule must NEVER be sent to server API');
  assert.equal(serverPutBodies.join('\n').includes('private-fail.test'), false);
  for (const probeId of [null, tabA.id, tabB.id, privTabId]) {
    assert.equal(JSON.stringify(proxy.publicState(probeId)).includes('private-fail.test'), false);
  }
  for (const f of fs.readdirSync(profile)) {
    if (f.endsWith('.json')) {
      const content = fs.readFileSync(path.join(profile, f), 'utf8');
      assert.equal(content.includes('private-fail.test'), false, `private trace leaked to disk file ${f}`);
    }
  }

  // Close private tab -> session & failures & ephemeral rules disposed completely
  privWc.close({ waitForBeforeUnload: false });
  await until(() => (privateStates.at(-1)?.tabs || []).length === 0, 'private session disposed');
  assert.equal(JSON.stringify(privateStates.at(-1)).includes('private-fail.test'), false);

  for (const res of heldResponses) { try { res.destroy(); } catch {} }
  for (const sock of openSockets) { try { sock.destroy(); } catch {} }
  browser.destroyAll();
  shell.destroy();
  origin.close();
  forward.close();
  console.log(JSON.stringify({
    pass: true,
    verified: [
      'pre_and_post_200_xhr_and_fetch_timeouts_retained_honestly',
      '503_plus_truncation_subresource_and_mainframe_count_1',
      '503_download_handoff_no_double_count',
      'blocked_navigation_preserves_aborts',
      'committed_main_and_subframe_navigation_filters_aborts',
      'stop_filters_stopped_subresources',
      'service_worker_not_misattributed',
      'third_party_network_http_404_favicon_http_502',
      'ordinary_per_item_direct_and_proxy_routing',
      'private_ui_and_ephemeral_routing_zero_server_disk_ordinary_leak',
    ],
  }));
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
