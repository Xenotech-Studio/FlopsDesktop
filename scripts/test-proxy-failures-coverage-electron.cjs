'use strict';
// Real isolated headless Electron E2E verification for CoBrowser proxy failure
// coverage: third-party subresources, XHR timeout/abort, normal cancellations
// (navigation away + post-response stream abort), main-document failure,
// HTTP 4xx/5xx responses (including favicon 404), isolated private browser
// session tracking & cleanup, per-item different routing strategies via
// addProxyConditions, and React UI presentation fidelity.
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
  '*.nav-cancel.test',
  '*.stream-cancel.test',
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

function loadJsx(relPath) {
  const full = path.resolve(__dirname, '..', relPath);
  const code = babel.transformSync(fs.readFileSync(full, 'utf8'), {
    configFile: false,
    babelrc: false,
    presets: [['@babel/preset-env', { targets: { node: 'current' } }], '@babel/preset-react'],
  }).code;
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports, require });
  return mod.exports;
}

app.whenReady().then(async () => {
  const openSockets = new Set();
  const heldResponses = new Set();

  let prefState = null;

  const origin = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));
    const host = String(req.headers.host || '').split(':')[0];

    // Mock online proxy preference API (loopback only)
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

    // Controlled failure modes by host/path
    if (host.endsWith('net-fail.test') || host.endsWith('main-fail.test')) {
      req.socket.destroy();
      return;
    }
    if (host.endsWith('http-404.test')) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('Not Found');
      return;
    }
    if (host.endsWith('http-502.test')) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      res.end('Bad Gateway');
      return;
    }
    if (host.endsWith('private-fail.test')) {
      if (req.url === '/http503') {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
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
    if (host.endsWith('xhr-timeout.test') || host.endsWith('nav-cancel.test')) {
      // Never send response headers so client XHR timeout or navigation abort occurs pre-response
      heldResponses.add(res);
      req.on('close', () => heldResponses.delete(res));
      return;
    }
    if (host.endsWith('stream-cancel.test')) {
      // Send response headers immediately, then hold body open so client aborts AFTER onResponseStarted
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.write('chunk-1\n');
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

  // Connect online preference in auto mode
  const authRes = await proxy.setAuth({
    userId: 'probe-user',
    serverBaseUrl: `http://127.0.0.1:${port}`,
    accessToken: 'probe-token',
    deviceId: 'probe-dev',
  });
  assert.equal(authRes.ok, true, authRes.error);
  await proxy.setMode('auto');

  // Open Tab A on example.test
  const tabA = await command('tab.new', { url: `http://app.example.test:${port}/` });
  let wcA;
  await until(() => {
    wcA = webContents.getAllWebContents().find(w => w.getURL() === `http://app.example.test:${port}/`);
    return wcA && !wcA.isLoading();
  }, 'tabA load');

  // --- Scenario 1: Unclassifiable XHR timeout (ERR_ABORTED pre-response) ---
  await wcA.executeJavaScript(`new Promise(resolve => {
    const x = new XMLHttpRequest();
    x.open('GET', 'http://sdk.xhr-timeout.test:${port}/init', true);
    x.timeout = 250;
    x.ontimeout = () => resolve('timeout');
    x.onerror = () => resolve('error');
    x.send();
  })`);
  await until(() => proxy.publicState(tabA.id).failures.some(r => r.domain === 'xhr-timeout.test'), 'xhr-timeout recorded');
  const abortedOnlyState = proxy.publicState(tabA.id);
  const xhrRow = abortedOnlyState.failures.find(r => r.domain === 'xhr-timeout.test');
  assert.equal(xhrRow.counts.aborted, 1);
  assert.equal(xhrRow.counts.network, 0);
  assert.equal(xhrRow.summary, '已中止／原因待确认');

  // Render CobrowserProxyFailures UI for aborted-only state and check factual presentation
  const { default: CobrowserProxyFailures } = loadJsx('src/components/CobrowserProxyFailures.jsx');
  const abortedHtml = renderToStaticMarkup(React.createElement(CobrowserProxyFailures, {
    proxy: abortedOnlyState,
    bridge: {},
    dismiss() {},
  }));
  assert.ok(abortedHtml.includes('*.xhr-timeout.test'));
  assert.ok(abortedHtml.includes('已中止／原因待确认'));

  // --- Scenario 2: Normal cancellation AFTER response headers (stream abort) MUST be ignored ---
  await wcA.executeJavaScript(`(async () => {
    const ac = new AbortController();
    const res = await fetch('http://media.stream-cancel.test:${port}/stream', { signal: ac.signal });
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    return true;
  })()`);
  await wait(300);
  assert.equal(
    proxy.publicState(tabA.id).failures.some(r => r.domain === 'stream-cancel.test'),
    false,
    'post-response stream abort must not be reported as failure',
  );

  // --- Scenario 3: Normal cancellation caused by navigating away MUST be ignored ---
  // Fire stalled request on nav-cancel.test then navigate away immediately
  await wcA.executeJavaScript(`fetch('http://pending.nav-cancel.test:${port}/slow').catch(() => null); void 0`);
  await wait(150);
  await wcA.loadURL(`http://app.example.test:${port}/after-nav`);
  await wait(350);
  assert.equal(
    proxy.publicState(tabA.id).failures.some(r => r.domain === 'nav-cancel.test'),
    false,
    'navigation-cancelled request must not be reported as failure',
  );

  // --- Scenario 4: Third-party network error + HTTP 404 (favicon & API) + HTTP 502 ---
  await wcA.executeJavaScript(`Promise.allSettled([
    fetch('http://cdn.net-fail.test:${port}/asset.js'),
    fetch('http://static.http-404.test:${port}/favicon.ico'),
    fetch('http://gw.http-502.test:${port}/api'),
  ]).then(() => true)`);

  await until(() => {
    const fsList = proxy.publicState(tabA.id).failures;
    return fsList.some(r => r.domain === 'net-fail.test') &&
      fsList.some(r => r.domain === 'http-404.test') &&
      fsList.some(r => r.domain === 'http-502.test');
  }, 'network + http404 + http502 recorded');

  const mixedState = proxy.publicState(tabA.id);
  const netRow = mixedState.failures.find(r => r.domain === 'net-fail.test');
  const http404Row = mixedState.failures.find(r => r.domain === 'http-404.test');
  const http502Row = mixedState.failures.find(r => r.domain === 'http-502.test');
  assert.equal(netRow.counts.network, 1);
  assert.ok(netRow.summary.startsWith('网络错误'), `unexpected net summary: ${netRow.summary}`);
  assert.deepEqual(http404Row.httpStatuses, [404]);
  assert.equal(http404Row.summary, 'HTTP 404');
  assert.deepEqual(http502Row.httpStatuses, [502]);
  assert.equal(http502Row.summary, 'HTTP 502');

  const mixedHtml = renderToStaticMarkup(React.createElement(CobrowserProxyFailures, {
    proxy: mixedState,
    bridge: {},
    dismiss() {},
  }));
  assert.ok(mixedHtml.includes('HTTP 404'));
  assert.ok(mixedHtml.includes('HTTP 502'));
  assert.ok(mixedHtml.includes('已中止／原因待确认'));
  assert.ok(mixedHtml.includes('网络错误'));

  // --- Scenario 5: Apply DIFFERENT strategies per item via existing addProxyConditions ---
  // 5a. Choose xhr-timeout.test -> direct
  const r1 = await proxy.addProxyConditions({
    source: 'failures',
    tabId: tabA.id,
    domains: ['xhr-timeout.test'],
    action: 'direct',
  });
  assert.equal(r1.ok, true, r1.error);
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'xhr-timeout.test'), false, 'applied item acknowledged');
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'net-fail.test'), true, 'unselected item preserved');

  // 5b. Choose net-fail.test -> src_local (proxy)
  const r2 = await proxy.addProxyConditions({
    source: 'failures',
    tabId: tabA.id,
    domains: ['net-fail.test'],
    action: 'src_local',
  });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'net-fail.test'), false);
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'http-502.test'), true);

  // Verify compiled PAC actually routes xhr-timeout.test -> DIRECT and net-fail.test -> PROXY 127.0.0.1:proxyPort
  const ses = session.fromPartition('persist:flopsbrowser');
  await until(async () => (await ses.resolveProxy('http://sdk.net-fail.test/')) === `PROXY 127.0.0.1:${proxyPort}`, 'PAC proxy route');
  assert.equal(await ses.resolveProxy('http://sdk.xhr-timeout.test/'), 'DIRECT');
  assert.equal(await ses.resolveProxy('http://gw.http-502.test/'), 'DIRECT', 'untouched domain keeps default route');

  // --- Scenario 6: Main document network failure in Tab B ---
  const tabB = await command('tab.new', { url: `http://down.main-fail.test:${port}/` });
  await until(() => proxy.publicState(tabB.id).failures.some(r => r.domain === 'main-fail.test'), 'main-fail recorded');
  const mainFailRow = proxy.publicState(tabB.id).failures.find(r => r.domain === 'main-fail.test');
  assert.equal(mainFailRow.counts.network, 1);
  assert.ok(mainFailRow.summary.startsWith('网络错误'));
  // Per-tab isolation: main-fail.test must NOT leak into tabA
  assert.equal(proxy.publicState(tabA.id).failures.some(r => r.domain === 'main-fail.test'), false);

  // --- Scenario 7: Independent private window isolation & session cleanup ---
  const privHandler = ipcMain._events?.['cobrowserPrivate:embedded'];
  // Trigger embedded private browser via trusted shell IPC invocation
  const invokePrivate = payload => shell.webContents.executeJavaScript(
    `window.cobrowserPrivate.command(${JSON.stringify(payload)})`,
  );
  const owner = 'priv-owner-e2e';
  const cid = 'coverage-conv';
  assert.equal((await invokePrivate({ conversationId: cid, owner, action: 'bind' })).ok, true);
  assert.equal((await invokePrivate({ conversationId: cid, owner, action: 'new' })).ok, true);
  const privTabId = privateStates.at(-1)?.active;
  assert.ok(privTabId, 'private tab id created');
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
      x.timeout = 250;
      x.ontimeout = () => resolve('timeout');
      x.onerror = () => resolve('error');
      x.send();
    }),
  ]).then(() => true)`);

  await until(() => {
    const latest = privateStates.at(-1);
    const tab = latest?.tabs?.find(t => t.id === privTabId);
    return tab?.failures?.some(r => r.domain === 'private-fail.test' && r.counts.http >= 1 && r.counts.aborted >= 1);
  }, 'private failures recorded');

  const privRow = privateStates.at(-1).tabs.find(t => t.id === privTabId).failures.find(r => r.domain === 'private-fail.test');
  assert.deepEqual(privRow.httpStatuses, [503]);
  assert.ok(privRow.summary.includes('HTTP 503') && privRow.summary.includes('已中止／原因待确认'), `unexpected private summary: ${privRow.summary}`);

  // Strict privacy isolation: ordinary proxy state (global, tabA, tabB, privTabId) MUST NOT contain private-fail.test
  for (const probeId of [null, tabA.id, tabB.id, privTabId]) {
    const st = proxy.publicState(probeId);
    assert.equal(JSON.stringify(st).includes('private-fail.test'), false, `private trace leaked into ordinary publicState(${probeId})`);
  }

  // Close private WebContents -> session & failures disposed cleanly
  privWc.close({ waitForBeforeUnload: false });
  await until(() => (privateStates.at(-1)?.tabs || []).length === 0, 'private session disposed');
  assert.equal(JSON.stringify(privateStates.at(-1)).includes('private-fail.test'), false);

  // Clean up test server & sockets
  for (const res of heldResponses) { try { res.destroy(); } catch {} }
  for (const sock of openSockets) { try { sock.destroy(); } catch {} }
  browser.destroyAll();
  shell.destroy();
  origin.close();
  forward.close();
  console.log(JSON.stringify({
    pass: true,
    verified: [
      'xhr_timeout_aborted_labeled_honestly',
      'post_response_stream_abort_ignored',
      'navigation_away_abort_ignored',
      'third_party_network_error_and_http_404_favicon_and_http_502',
      'per_item_different_strategies_direct_and_proxy',
      'main_document_network_failure_and_tab_isolation',
      'private_window_isolated_tracking_and_cleanup_zero_leak',
      'react_ui_presentation',
    ],
  }));
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
