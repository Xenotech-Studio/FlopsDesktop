'use strict';
// Independent strict real-Electron E2E verification with TWO loopback proxies
// (PROXY-A and PROXY-B), real wire traffic checks, and all P1/P2 concurrency,
// fail-closed revocation, lease-rebind rollback, retired session PAC cleanup,
// dialog key stability across title changes, and stop() preservation scenarios.
//
// Run: ./node_modules/.bin/electron scripts/test-proxy-failures-private-sync-electron.cjs --user-data-dir=/tmp/flops-probe-<id>
const { app, BrowserWindow, ipcMain, webContents, session, dialog } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile && profile.startsWith('/tmp/flops-probe-'), 'isolated /tmp/flops-probe-* profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'EXCLUDE localhost, EXCLUDE 127.0.0.1, MAP *.test 127.0.0.1, MAP * ~NOTFOUND',
);
Object.defineProperty(app, 'isPackaged', { value: true });
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('FAIL timeout'); app.exit(2); }, 60000).unref();

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, tries = 180) {
  for (let i = 0; i < tries; i += 1) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

const rawFrom = session.fromPartition.bind(session);
const partitions = new Map();
const webReqMethods = ['onBeforeRequest', 'onResponseStarted', 'onCompleted', 'onErrorOccurred'];
let holdNextSetProxy = null;
let failNextSetProxy = false;

session.fromPartition = (p, o) => {
  const s = rawFrom(p, o);
  if (!p.startsWith('flops-private-') || partitions.has(p)) return s;
  const ev = { s, registrations: [], applies: [], cleanup: [] };
  partitions.set(p, ev);
  for (const m of webReqMethods) {
    const orig = s.webRequest[m].bind(s.webRequest);
    s.webRequest[m] = (...a) => {
      const r = orig(...a);
      ev.registrations.push([m, a[0] === null ? 'detach' : 'attach']);
      return r;
    };
  }
  const origSet = s.setProxy.bind(s);
  s.setProxy = async cfg => {
    const hold = holdNextSetProxy;
    if (hold) {
      holdNextSetProxy = null;
      await hold(cfg);
    }
    if (failNextSetProxy) {
      failNextSetProxy = false;
      throw new Error('injected setProxy failure');
    }
    const r = await origSet(cfg);
    ev.applies.push(cfg.mode || 'fixed_servers');
    return r;
  };
  for (const m of ['clearStorageData', 'clearCache', 'clearAuthCache', 'closeAllConnections']) {
    const orig = s[m].bind(s);
    s[m] = async (...a) => {
      const r = await orig(...a);
      ev.cleanup.push(m);
      return r;
    };
  }
  return s;
};

app.whenReady().then(async () => {
  const network = [];
  const heldResponses = new Set();
  const openSockets = new Set();
  let preference;
  let prefStatus = 'active';
  let originPort = 0;

  const origin = http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));
    const u = new URL(req.url, `http://${req.headers.host}`);
    const host = u.hostname;
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      network.push({ via: 'origin', host, path: req.url, method: req.method, body: Buffer.concat(chunks).toString() });
      if (u.pathname === '/api/cobrowser/proxy-preferences') {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({
          ok: true,
          user_id: 'audit',
          owned: [preference],
          active: {
            status: prefStatus,
            has_selection: true,
            preference_id: preference.id,
            is_owner: true,
            readonly: false,
            approved_addresses: preference.sources.map(s => s.address),
            unapproved_addresses: [],
            preference: prefStatus === 'active' ? preference : null,
          },
        }));
        return;
      }
      if (req.url.startsWith('/api/')) {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, windows: [], bookmarks: [] }));
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cache-Control', 'no-store');
      if (u.pathname.startsWith('/fail')) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('failure'); return; }
      if (u.pathname.startsWith('/ping')) { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('DIRECT'); return; }
      if (u.pathname === '/held-200') {
        res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
        res.write('chunk'.repeat(512));
        heldResponses.add(res);
        req.on('close', () => heldResponses.delete(res));
        return;
      }
      if (u.pathname === '/held-503') {
        res.writeHead(503, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
        res.write('err-chunk'.repeat(128));
        heldResponses.add(res);
        req.on('close', () => heldResponses.delete(res));
        return;
      }
      if (u.pathname.startsWith('/stall')) {
        heldResponses.add(res);
        req.on('close', () => heldResponses.delete(res));
        return;
      }
      if (u.pathname === '/slow-stop-doc') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.write(
          `<title>slow-stop</title>` +
          `<img src="http://stop-pending.test:${originPort}/stall-img">` +
          `<script>` +
          `const x1=new XMLHttpRequest();x1.open('GET','http://race-timeout.test:${originPort}/held-200');x1.timeout=200;x1.send();` +
          `const x2=new XMLHttpRequest();x2.open('GET','http://race-status.test:${originPort}/held-503');x2.send();` +
          `</script>`,
        );
        heldResponses.add(res);
        req.on('close', () => heldResponses.delete(res));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<title>${u.pathname.slice(1) || 'ok'}</title><main>ok</main>`);
    });
  });

  const makeProxy = name => http.createServer((req, res) => {
    openSockets.add(req.socket);
    req.socket.on('close', () => openSockets.delete(req.socket));
    const u = new URL(req.url, `http://${req.headers.host}`);
    network.push({ via: name, host: u.hostname, path: u.pathname + u.search, method: req.method });
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname.startsWith('/fail')) { res.writeHead(503, { 'Content-Type': 'text/plain' }); res.end('proxy-503'); return; }
    res.writeHead(200, { 'Content-Type': u.pathname.startsWith('/ping') ? 'text/plain' : 'text/html' });
    res.end(u.pathname.startsWith('/ping') ? name : `<title>${u.pathname.slice(1)}</title>`);
  });

  const pa = makeProxy('PROXY-A');
  const pb = makeProxy('PROXY-B');
  for (const s of [origin, pa, pb]) await new Promise(r => s.listen(0, '127.0.0.1', r));
  originPort = origin.address().port;
  const portA = pa.address().port;
  const portB = pb.address().port;

  const mkSrc = (id, name, p) => ({ id, name, protocol: 'http', host: '127.0.0.1', port: p, address: `http://127.0.0.1:${p}` });
  preference = {
    id: 'pxp_sync_e2e',
    name: 'DualProxyPlan',
    revision: 1,
    readonly: false,
    is_owner: true,
    owner_user_id: 'audit',
    default_route: 'direct',
    sources: [mkSrc('src_a', 'Proxy A', portA), mkSrc('src_b', 'Proxy B', portB)],
    rules: [],
  };

  const proxy = require('../main/cobrowserProxy');
  const browser = require('../main/browserView');
  const shell = new BrowserWindow({
    show: false,
    width: 1050,
    height: 750,
    webPreferences: { sandbox: true, backgroundThrottling: false, preload: path.resolve(__dirname, '../bridge/preload.js') },
  });
  ipcMain.on('localSettings:hydrate', e => { e.returnValue = {}; });
  ipcMain.on('native-scroll:available', e => { e.returnValue = false; });
  ipcMain.on('scroll-perf:available', e => { e.returnValue = false; });
  ipcMain.handle('app:getVersion', () => 'sync-e2e');
  for (const [n, v] of [
    ['getCobrowserZoom', { zoom: 1 }],
    ['getCobrowserWebApiGrants', { grants: [] }],
    ['getCobrowserTrustedInsecureOrigins', { origins: [], applied: [] }],
  ]) ipcMain.handle(`core:settings:${n}`, () => v);
  dialog.showMessageBox = async () => ({ response: 1 });

  const privateStates = [];
  const origSend = shell.webContents.send.bind(shell.webContents);
  shell.webContents.send = (ch, data) => {
    if (ch === 'cobrowserPrivate:state') privateStates.push(data);
    return origSend(ch, data);
  };

  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank');

  assert.equal((await proxy.setAuth({ userId: 'audit', serverBaseUrl: `http://127.0.0.1:${originPort}`, accessToken: 'tok', deviceId: 'dev' })).ok, true);
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await proxy.setManualSource('src_a'), true);

  const ordinary = session.fromPartition('persist:flopsbrowser');
  const ordWin = new BrowserWindow({ show: false, webPreferences: { session: ordinary } });
  await ordWin.loadURL(`http://127.0.0.1:${originPort}/ord`);

  const url = (h, p) => `http://${h}:${originPort}${p}`;
  const fetchText = (wc, h, p) => wc.executeJavaScript(`fetch(${JSON.stringify(url(h, p))}).then(async r => [r.status, await r.text()]).catch(e => ['ERR', e.message])`);
  const rpc = (s, h) => s.resolveProxy(url(h, '/ping'));

  const cid = 'sync-conv';
  let owner = 'owner-1';
  const privCmd = (action, extra = {}) => shell.webContents.executeJavaScript(
    `window.cobrowserPrivate.command(${JSON.stringify({ conversationId: cid, owner, action, ...extra })})`,
  );
  const latestPriv = () => privateStates.at(-1);
  const privRows = id => latestPriv()?.tabs?.find(t => t.id === id)?.failures || [];

  assert.equal((await privCmd('bind')).ok, true);
  assert.equal((await privCmd('layout', { sequence: 1, visible: true, pageVisible: true, bounds: { x: 0, y: 60, width: 800, height: 500 } })).ok, true);
  assert.equal((await privCmd('new')).ok, true);
  const tabA = latestPriv().active;
  assert.equal((await privCmd('navigate', { id: tabA, url: url('home.review.test', '/tabA') })).ok, true);
  const wcA = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/tabA') && !w.isLoading()), 'wcA');

  const ev = [...partitions.values()][0];
  const privateSession = ev.s;

  assert.equal((await privCmd('new')).ok, true);
  const tabB = latestPriv().active;
  assert.equal((await privCmd('navigate', { id: tabB, url: url('home.review.test', '/tabB') })).ok, true);
  const wcB = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/tabB') && !w.isLoading()), 'wcB');
  assert.equal(wcA.session, wcB.session);

  const D = 'priv-d-direct.test';
  const P = 'priv-p-proxya.test';
  const U = 'priv-u-untouched.test';
  const B = 'priv-b-tabb.test';
  const E = 'priv-e-proxyb.test';

  // Trigger failures in tabA and tabB
  await Promise.all([fetchText(wcA, D, '/fail-d'), fetchText(wcA, P, '/fail-p'), fetchText(wcA, U, '/fail-u'), fetchText(wcB, B, '/fail-b')]);
  await until(() => privRows(tabA).length === 3 && privRows(tabB).length === 1, 'initial failures');

  // --- P2: Dialog openRevision MUST stay stable across title changes, reset only on reopen / tab switch ---
  assert.equal((await privCmd('activate', { id: tabA })).ok, true);
  assert.equal((await privCmd('proxyFailuresPanel', { open: true })).ok, true);
  const revOpen1 = latestPriv().proxyFailuresOpenRevision;
  const globalRevBefore = latestPriv().revision;
  await wcA.executeJavaScript(`document.title = 'Dynamic Title Change'`);
  await until(() => latestPriv().tabs.find(t => t.id === tabA)?.title === 'Dynamic Title Change', 'title changed');
  assert.ok(latestPriv().revision > globalRevBefore, 'global revision incremented');
  assert.equal(latestPriv().proxyFailuresOpenRevision, revOpen1, 'dialog openRevision MUST NOT change on title update');
  assert.equal((await privCmd('proxyFailuresPanel', { open: false })).ok, true);
  assert.equal((await privCmd('proxyFailuresPanel', { open: true })).ok, true);
  assert.equal(latestPriv().proxyFailuresOpenRevision, revOpen1 + 1, 'reopening dialog increments openRevision');

  // Apply temp rules on tabA: D -> direct, P -> src_a (PROXY-A); leave U untouched
  assert.equal((await privCmd('applyProxyFailures', { id: tabA, domains: [D], target: 'direct' })).ok, true);
  assert.equal((await privCmd('applyProxyFailures', { id: tabA, domains: [P], target: 'src_a' })).ok, true);
  assert.deepEqual(privRows(tabA).map(r => r.domain), [U]);

  // Baseline wire check under direct mode
  assert.equal((await fetchText(wcA, D, '/ping-base'))[1], 'DIRECT');
  assert.equal((await fetchText(wcA, P, '/ping-base'))[1], 'PROXY-A');
  assert.equal((await fetchText(wcA, U, '/ping-base'))[1], 'DIRECT');
  assert.equal((await fetchText(ordWin.webContents, P, '/ping-ord-base'))[1], 'DIRECT');

  // --- P1: Switch ordinary to proxy (src_b) -> private untouched U MUST sync to PROXY-B while D=DIRECT & P=PROXY-A preserved ---
  assert.equal(await proxy.setMode('proxy'), true);
  assert.equal(await proxy.setManualSource('src_b'), true);
  assert.equal(await rpc(ordinary, U), `PROXY 127.0.0.1:${portB}`);
  assert.equal(await rpc(privateSession, U), `PROXY 127.0.0.1:${portB}`, 'private untouched domain MUST sync to global PROXY-B');
  assert.equal(await rpc(privateSession, D), 'DIRECT', 'valid private direct rule preserved');
  assert.equal(await rpc(privateSession, P), `PROXY 127.0.0.1:${portA}`, 'valid private proxy rule preserved');
  assert.equal((await fetchText(wcA, U, '/ping-glob-b'))[1], 'PROXY-B');
  assert.equal((await fetchText(wcA, P, '/ping-glob-b'))[1], 'PROXY-A');
  assert.equal((await fetchText(wcA, D, '/ping-glob-b'))[1], 'DIRECT');

  // --- P1: Switch ordinary back to direct -> private untouched U MUST sync back to DIRECT (not stuck on PROXY-B) ---
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await rpc(privateSession, U), 'DIRECT', 'private untouched domain MUST sync back to DIRECT');
  assert.equal((await fetchText(wcA, U, '/ping-glob-direct'))[1], 'DIRECT');
  assert.equal((await fetchText(wcA, P, '/ping-glob-direct'))[1], 'PROXY-A');

  // --- P1: Remove src_a from active preference -> private P MUST fail-closed (PROXY 127.0.0.1:1), NEVER leak to PROXY-A or DIRECT ---
  await fetchText(wcA, E, '/fail-e');
  await until(() => privRows(tabA).some(r => r.domain === E), 'E failed');
  assert.equal((await privCmd('applyProxyFailures', { id: tabA, domains: [E], target: 'src_b' })).ok, true);
  preference = { ...preference, revision: preference.revision + 1, sources: [mkSrc('src_b', 'Proxy B', portB)] };
  await proxy.syncOnline();
  assert.equal(await rpc(privateSession, P), 'PROXY 127.0.0.1:1', 'removed source src_a MUST fail-closed in private session');
  assert.equal((await fetchText(wcA, P, '/ping-src-removed'))[0], 'ERR', 'removed source traffic must fail closed on wire');
  assert.equal(await rpc(privateSession, E), `PROXY 127.0.0.1:${portB}`, 'remaining authorized source src_b still works');
  assert.equal((await fetchText(wcA, E, '/ping-src-removed'))[1], 'PROXY-B');

  // --- P1: Full scheme revocation under auto mode -> entire private session MUST fail-closed ---
  assert.equal(await proxy.setMode('auto'), true);
  prefStatus = 'revoked';
  await proxy.syncOnline();
  assert.equal(await rpc(ordinary, P), 'PROXY 127.0.0.1:1');
  assert.equal(await rpc(privateSession, P), 'PROXY 127.0.0.1:1', 'revoked scheme MUST fail-closed P');
  assert.equal(await rpc(privateSession, E), 'PROXY 127.0.0.1:1', 'revoked scheme MUST fail-closed E');
  assert.equal(await rpc(privateSession, D), 'PROXY 127.0.0.1:1', 'revoked scheme under auto MUST fail-closed D');
  assert.equal(await rpc(privateSession, U), 'PROXY 127.0.0.1:1', 'revoked scheme under auto MUST fail-closed U');
  assert.equal((await fetchText(wcA, E, '/ping-revoked'))[0], 'ERR', 'revoked private traffic must fail closed on wire');
  assert.equal(latestPriv().proxy.failClosed, true);
  assert.equal((await privCmd('applyProxyFailures', { id: tabA, domains: [U], target: 'direct' })).ok, false, 'cannot apply rules while fail-closed');

  // Restore active preference with both sources and switch to direct
  preference = { ...preference, revision: preference.revision + 1, sources: [mkSrc('src_a', 'Proxy A', portA), mkSrc('src_b', 'Proxy B', portB)] };
  prefStatus = 'active';
  await proxy.syncOnline();
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await rpc(privateSession, P), `PROXY 127.0.0.1:${portA}`, 'restored source recovers');

  // --- P1: setProxy error during sync MUST fail-closed (never silently keep old config) ---
  failNextSetProxy = true;
  assert.equal(await proxy.setMode('proxy'), true);
  assert.equal(await rpc(privateSession, U), 'PROXY 127.0.0.1:1', 'failed setProxy on private session MUST fail-closed');
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await rpc(privateSession, U), 'DIRECT', 'subsequent successful sync recovers');

  // --- P2: Concurrent lease rebind during applyProxyFailures -> atomic rollback, receipt matches live routing ---
  assert.equal(await rpc(privateSession, B), 'DIRECT');
  let releaseHold, enteredSetProxy = false;
  holdNextSetProxy = () => { enteredSetProxy = true; return new Promise(r => { releaseHold = r; }); };
  const pendingApply = privCmd('applyProxyFailures', { id: tabB, domains: [B], target: 'src_b' });
  await until(() => enteredSetProxy, 'apply entered setProxy');
  owner = 'owner-2';
  assert.equal((await privCmd('bind')).ok, true);
  releaseHold();
  const leaseRes = await pendingApply;
  assert.equal(leaseRes.ok, false, 'stale owner apply must fail');
  assert.equal(privRows(tabB).some(r => r.domain === B), true, 'uncommitted failure row preserved');
  assert.equal(await rpc(privateSession, B), 'DIRECT', 'live private session MUST roll back to DIRECT on lease race');

  // --- P2: Concurrent applyProxyFailures + mode switch serialized cleanly on applyQueue ---
  let releaseModeRace, enteredModeRace = false;
  holdNextSetProxy = () => { enteredModeRace = true; return new Promise(r => { releaseModeRace = r; }); };
  const pApply = privCmd('applyProxyFailures', { id: tabB, domains: [B], target: 'src_b' });
  await until(() => enteredModeRace, 'mode race entered setProxy');
  const pMode = proxy.setMode('proxy'); // manualSourceId is src_b -> U becomes PROXY-B
  releaseModeRace();
  const [resApply, resMode] = await Promise.all([pApply, pMode]);
  assert.equal(resApply.ok, true);
  assert.equal(resMode, true);
  assert.equal(await rpc(privateSession, B), `PROXY 127.0.0.1:${portB}`);
  assert.equal(await rpc(privateSession, U), `PROXY 127.0.0.1:${portB}`);
  assert.equal(await proxy.setMode('direct'), true);

  // --- P2: Last private tab close races with in-flight apply -> retired session PAC wiped (fail-closed) ---
  await fetchText(wcB, U, '/fail-close-race');
  await until(() => privRows(tabB).some(r => r.domain === U), 'U failed on tabB');
  assert.equal((await privCmd('close', { id: tabA })).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'tabA closed');
  let releaseCloseRace, enteredCloseRace = false;
  holdNextSetProxy = () => { enteredCloseRace = true; return new Promise(r => { releaseCloseRace = r; }); };
  // Close last tab directly via wcB.close() while applyProxyFailures is suspended inside setProxy (true dispose vs apply race!)
  const pApplyDuringClose = privCmd('applyProxyFailures', { id: tabB, domains: [U], target: 'src_a' });
  await until(() => enteredCloseRace, 'close race entered setProxy');
  wcB.close({ waitForBeforeUnload: false });
  await sleep(60);
  releaseCloseRace();
  const closeRaceRes = await pApplyDuringClose;
  assert.equal(closeRaceRes.ok, false, 'apply racing with dispose must fail cleanly');
  await until(() => latestPriv().tabs.length === 0 && ev.cleanup.length === 4, 'last private tab disposed');
  assert.equal(await rpc(privateSession, P), 'PROXY 127.0.0.1:1', 'retired session PAC MUST be wiped to fail-closed');
  assert.equal(await rpc(privateSession, D), 'PROXY 127.0.0.1:1', 'retired session direct rule MUST be wiped');
  for (const m of webReqMethods) {
    assert.deepEqual(ev.registrations.filter(x => x[0] === m).map(x => x[1]), ['attach', 'detach'], `detached ${m}`);
  }

  // Fresh private session after close has clean routing & empty failures
  assert.equal((await privCmd('new')).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'fresh private tab');
  const freshEv = [...partitions.values()].at(-1);
  assert.notEqual(freshEv.s, privateSession);
  assert.equal(await rpc(freshEv.s, P), 'DIRECT');
  assert.deepEqual(latestPriv().tabs[0].failures, []);
  const freshTabId = latestPriv().active;
  assert.equal((await privCmd('close', { id: freshTabId })).ok, true);
  await until(() => freshEv.cleanup.length === 4, 'fresh disposed');

  // --- P2: stop() preservation (pre-stop timeout + already-observed 503 preserved; stop-induced & raw wc.stop() after main completed filtered) ---
  const ordCmd = (name, args = {}) => browser.execCommand(name, args, { origin: 'user', conversationId: 'stop-conv' });
  const stopTab = await ordCmd('tab.new', { url: url('slow.test', '/slow-stop-doc') });
  const stopWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('slow.test', '/slow-stop-doc')), 'stopWc');
  await until(() => network.some(n => n.host === 'stop-pending.test'), 'stop-pending image started');
  await until(() => proxy.publicState(stopTab.id).failures.some(r => r.domain === 'race-timeout.test'), 'race-timeout recorded BEFORE stop');
  await until(() => network.some(n => n.host === 'race-status.test'), 'race-status 503 headers sent');
  await sleep(100);
  stopWc.stop();
  await until(() => proxy.publicState(stopTab.id).failures.some(r => r.domain === 'race-status.test'), 'race-status 503 preserved on stop');
  await sleep(200);
  const afterStopRows = proxy.publicState(stopTab.id).failures;
  assert.ok(
    afterStopRows.some(r => r.domain === 'race-timeout.test' && r.counts.aborted === 1 && r.summary.includes('已中止') && r.summary.includes('原因待确认')),
    `pre-stop timeout preserved, got: ${JSON.stringify(afterStopRows)}`,
  );
  assert.ok(afterStopRows.some(r => r.domain === 'race-status.test' && r.summary === 'HTTP 503' && r.count === 1), 'already-observed 503 preserved on stop');
  assert.equal(afterStopRows.some(r => r.domain === 'stop-pending.test'), false, 'stop-induced pending image abort filtered');

  // Raw wc.stop() AFTER main document completed MUST filter stalled subresource
  await stopWc.loadURL(url('main-complete.test', '/done'));
  await until(() => !stopWc.isLoading(), 'main-complete loaded');
  await stopWc.executeJavaScript(`const i = new Image(); i.src = ${JSON.stringify(url('raw-stop-image.test', '/stall-raw'))}; void 0`);
  await until(() => network.some(n => n.host === 'raw-stop-image.test'), 'raw-stop-image started');
  stopWc.stop();
  await sleep(250);
  assert.equal(
    proxy.publicState(stopTab.id).failures.some(r => r.domain === 'raw-stop-image.test'),
    false,
    'raw wc.stop() after main completed MUST filter stop-induced image abort',
  );

  // --- Privacy disk & API scan: ZERO private domain leaks ---
  const sentinels = [D, P, U, B, E];
  assert.equal(network.some(x => x.path.startsWith('/api/') && x.method !== 'GET'), false, 'ZERO non-GET API calls');
  assert.equal(network.some(x => x.path.startsWith('/api/') && sentinels.some(d => JSON.stringify(x).includes(d))), false);
  assert.equal(sentinels.some(d => JSON.stringify(proxy.publicState()).includes(d)), false);

  for (const r of heldResponses) { try { r.destroy(); } catch {} }
  for (const s of openSockets) { try { s.destroy(); } catch {} }
  ordWin.destroy();
  browser.destroyAll();
  shell.destroy();
  await sleep(300);

  const diskHits = [];
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, entry.name);
      if (entry.isDirectory()) scan(f);
      else if (entry.isFile()) {
        try {
          const data = fs.readFileSync(f);
          for (const d of sentinels) {
            if (data.includes(Buffer.from(d)) || data.includes(Buffer.from(d, 'utf16le'))) diskHits.push([f, d]);
          }
          const b64s = data.toString('latin1').match(/data:application\/x-ns-proxy-autoconfig;base64,[A-Za-z0-9+/=]+/g) || [];
          for (const b64 of b64s) {
            const pac = Buffer.from(b64.split(',')[1], 'base64').toString();
            for (const d of sentinels) if (pac.includes(d)) diskHits.push([f, d, 'PAC']);
          }
        } catch {}
      }
    }
  }
  scan(profile);
  assert.deepEqual(diskHits, [], `private domains leaked to disk: ${JSON.stringify(diskHits)}`);

  for (const s of [origin, pa, pb]) { s.closeAllConnections(); s.close(); }
  console.log(JSON.stringify({
    pass: true,
    verified: [
      'dual_proxy_wire_routing_and_global_mode_sync',
      'source_removal_and_scheme_revocation_fail_closed_on_wire',
      'setproxy_error_fail_closed',
      'dialog_openRevision_stable_across_title_changes',
      'lease_rebind_race_atomic_rollback',
      'concurrent_apply_and_mode_switch_serialized',
      'close_race_and_retired_session_pac_wiped_fail_closed',
      'stop_preserves_prior_timeout_and_503_filters_stop_aborts_and_raw_stop_after_complete',
      'zero_private_api_ordinary_and_disk_leaks',
    ],
  }));
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
