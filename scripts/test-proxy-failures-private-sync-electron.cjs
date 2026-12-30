'use strict';
// Independent strict real-Electron E2E verification with TWO loopback proxies
// (PROXY-A and PROXY-B), real wire traffic checks, and all P1/P2 audit scenarios:
//   1. Ordinary single & double setProxy rejection -> independent private sync + request gate blocks 100% traffic + honest ok=false receipt
//   2. Private double setProxy rejection (primary + fallback) -> request gate blocks 100% traffic + honest receipt/UI state + retry recovery
//   3. Private single setProxy rejection on mode switch -> honest ok=false receipt + matching mode context + fail-closed + retry recovery
//   4. Out-of-order concurrent syncOnline() (stale active after newer revoked) -> stale rejected before mutating memory/cache/PAC
//   5. Open keep-alive/streaming HTTP connection via PROXY-A across revocation -> closed immediately via closeAllConnections
//   6. Transactional request gate during lease-rebind race -> ZERO packets escape to PROXY-B before rollback
//   7. Failed retireTemporarySession setProxy(FAIL_CLOSED) -> permanent retirement gate blocks 100% traffic; new session does not inherit
//   8. Private openProxySettings command -> closes dialog, switches selected=false, emits cobrowserManagement:open (settings/proxy) with zero private leak
//   9. Dialog openRevision stability across title updates, close race, stop() preservation, zero disk/API leaks.
//
// Run: env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy ./node_modules/.bin/electron scripts/test-proxy-failures-private-sync-electron.cjs --user-data-dir=/tmp/flops-probe-<id>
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
setTimeout(() => { console.error('FAIL timeout'); app.exit(2); }, 110000).unref();

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label, tries = 200) {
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
let holdBeforeSetProxy = null;
let holdAfterSetProxy = null;
let privateSetProxyFaults = 0;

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
    const before = holdBeforeSetProxy;
    if (before) {
      holdBeforeSetProxy = null;
      await before(cfg);
    }
    if (privateSetProxyFaults > 0) {
      privateSetProxyFaults -= 1;
      throw new Error('injected private setProxy failure');
    }
    const r = await origSet(cfg);
    ev.applies.push(cfg.mode || 'fixed_servers');
    const after = holdAfterSetProxy;
    if (after) {
      holdAfterSetProxy = null;
      await after(cfg);
    }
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
  let holdNextOnlineResponse = false;
  let releaseHeldOnlineResponse = null;
  let heldProxyStreamRes = null;
  let onlineHttpStatus = 200;
  let mutationHttpStatus = 200;
  let holdNextDeleteResponse = false;
  let releaseHeldDeleteResponse = null;
  const heldForms = new Map();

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
        if (onlineHttpStatus !== 200) {
          res.statusCode = onlineHttpStatus;
          res.end(JSON.stringify({ ok: false, error: `online_http_${onlineHttpStatus}` }));
          return;
        }
        const body = JSON.stringify({
          ok: true,
          user_id: 'audit',
          owned: prefStatus === 'deleted' ? [] : [preference],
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
        });
        if (holdNextOnlineResponse) {
          holdNextOnlineResponse = false;
          releaseHeldOnlineResponse = () => res.end(body);
          return;
        }
        res.end(body);
        return;
      }
      if (u.pathname.startsWith('/api/cobrowser/proxy-preferences/')) {
        res.setHeader('Content-Type', 'application/json');
        if (mutationHttpStatus !== 200) {
          res.statusCode = mutationHttpStatus;
          res.end(JSON.stringify({ ok: false, error: `mutation_http_${mutationHttpStatus}` }));
          return;
        }
        if (req.method === 'DELETE' && u.pathname.endsWith('/active')) {
          prefStatus = 'none';
          res.end(JSON.stringify({ ok: true, active: { status: 'none', has_selection: true, preference_id: null, is_owner: false, readonly: false, approved_addresses: [], unapproved_addresses: [], preference: null } }));
          return;
        }
        if (req.method === 'DELETE') {
          const finishDelete = () => {
            prefStatus = 'deleted';
            res.end(JSON.stringify({ ok: true, deleted: true }));
          };
          if (holdNextDeleteResponse) {
            holdNextDeleteResponse = false;
            releaseHeldDeleteResponse = finishDelete;
            return;
          }
          finishDelete();
          return;
        }
        if (u.pathname.endsWith('/tokens') && req.method === 'GET') {
          res.end(JSON.stringify({ ok: true, tokens: [] }));
          return;
        }
        res.end(JSON.stringify({
          ok: true,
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
      if (u.pathname.startsWith('/hold-form-')) {
        const entry = { method: req.method, res, closed: false };
        heldForms.set(u.pathname, entry);
        heldResponses.add(res);
        res.on('close', () => { if (!res.writableEnded) entry.closed = true; heldResponses.delete(res); });
        return;
      }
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
    if (name === 'PROXY-A' && u.pathname === '/ping-held-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff' });
      res.write('OLD-PROXY-FIRST '.repeat(400));
      heldProxyStreamRes = res;
      heldResponses.add(res);
      req.on('close', () => heldResponses.delete(res));
      return;
    }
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
  const managementOpens = [];
  const origSend = shell.webContents.send.bind(shell.webContents);
  shell.webContents.send = (ch, data) => {
    if (ch === 'cobrowserPrivate:state') privateStates.push(data);
    if (ch === 'cobrowserManagement:open') managementOpens.push(data);
    return origSend(ch, data);
  };

  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank');

  assert.equal((await proxy.setAuth({ userId: 'audit', serverBaseUrl: `http://127.0.0.1:${originPort}`, accessToken: 'tok', deviceId: 'dev' })).ok, true);
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await proxy.setManualSource('src_a'), true);

  const ordinary = session.fromPartition('persist:flopsbrowser');
  let ordinarySetProxyFaults = 0;
  let holdOrdinarySetProxy = null;
  const rawOrdSetProxy = ordinary.setProxy.bind(ordinary);
  ordinary.setProxy = async cfg => {
    const hold = holdOrdinarySetProxy;
    if (hold) {
      holdOrdinarySetProxy = null;
      await hold(cfg);
    }
    if (ordinarySetProxyFaults > 0) {
      ordinarySetProxyFaults -= 1;
      throw new Error('injected ordinary setProxy failure');
    }
    return rawOrdSetProxy(cfg);
  };
  const ordWin = new BrowserWindow({ show: false, webPreferences: { session: ordinary } });
  await ordWin.loadURL(`http://127.0.0.1:${originPort}/ord`);

  const url = (h, p) => `http://${h}:${originPort}${p}`;
  const fetchText = (wc, h, p) => wc.executeJavaScript(`fetch(${JSON.stringify(url(h, p))}).then(async r => [r.status, await r.text()]).catch(e => ['ERR', e.message])`);
  const rpc = (s, h) => s.resolveProxy(url(h, '/ping'));
  const wireFor = prefix => network.filter(x => x.path.startsWith(prefix));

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

  // --- Mode switch & context consistency (MODE_CONTEXT_AFTER_SWITCH) ---
  assert.equal(await proxy.setManualSource('src_b'), true);
  assert.equal(await proxy.setMode('proxy'), true);
  assert.equal(proxy.publicState().mode, 'proxy');
  assert.equal(latestPriv().proxy.mode, 'proxy', 'private shell proxy.mode MUST match new mode immediately after switch');
  assert.equal((await fetchText(wcA, U, '/ping-glob-b'))[1], 'PROXY-B');
  assert.equal((await fetchText(wcA, P, '/ping-glob-b'))[1], 'PROXY-A');
  assert.equal((await fetchText(wcA, D, '/ping-glob-b'))[1], 'DIRECT');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-ord-glob-b'))[1], 'PROXY-B');

  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(latestPriv().proxy.mode, 'direct');
  assert.equal((await fetchText(wcA, U, '/ping-glob-direct'))[1], 'DIRECT');
  assert.equal((await fetchText(wcA, P, '/ping-glob-direct'))[1], 'PROXY-A');

  // --- Source removal fail-closed under direct mode (ordinary untouched, private synchronously pre-gated!) ---
  await fetchText(wcA, E, '/fail-e');
  await until(() => privRows(tabA).some(r => r.domain === E), 'E failed');
  assert.equal((await privCmd('applyProxyFailures', { id: tabA, domains: [E], target: 'src_b' })).ok, true);
  let releasePrivSrcRemove, privSrcRemoveEntered = false;
  holdBeforeSetProxy = () => { privSrcRemoveEntered = true; return new Promise(r => { releasePrivSrcRemove = r; }); };
  preference = { ...preference, revision: preference.revision + 1, sources: [mkSrc('src_b', 'Proxy B', portB)] };
  const srcRemoveSync = proxy.syncOnline();
  await until(() => privSrcRemoveEntered, 'private setProxy waiting during source removal');
  // While private setProxy is delayed, private traffic to removed src_a MUST ALREADY be blocked by synchronous pre-gate!
  assert.equal((await fetchText(wcA, P, '/ping-src-remove-during-priv'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-src-remove-during-priv'), [], 'ZERO packets to PROXY-A while private setProxy delayed on source removal');
  releasePrivSrcRemove();
  assert.equal((await srcRemoveSync).ok, true);
  assert.equal(await rpc(privateSession, P), 'PROXY 127.0.0.1:1');
  assert.equal((await fetchText(wcA, P, '/ping-src-removed'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-src-removed').filter(x => x.host === P), [], 'ZERO packets for removed source P');
  assert.equal((await fetchText(wcA, E, '/ping-src-removed'))[1], 'PROXY-B', 'authorized src_b NOT permanently locked after pre-gate release');
  assert.equal((await fetchText(wcA, D, '/ping-src-removed'))[1], 'DIRECT', 'direct rule NOT permanently locked after pre-gate release');

  // Restore both sources and switch to auto
  preference = { ...preference, revision: preference.revision + 1, sources: [mkSrc('src_a', 'Proxy A', portA), mkSrc('src_b', 'Proxy B', portB)] };
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('auto'), true);
  assert.equal((await fetchText(wcA, P, '/ping-auto-restored'))[1], 'PROXY-A');

  // --- P1 #1 (9ace audit): Synchronous pre-gate on revocation BEFORE applyQueue while ordinary.setProxy is delayed ---
  let releaseOrdRevoke, ordRevokeEntered = false;
  holdOrdinarySetProxy = () => { ordRevokeEntered = true; return new Promise(r => { releaseOrdRevoke = r; }); };
  prefStatus = 'revoked';
  const revokeDuringOrd = proxy.syncOnline();
  await until(() => ordRevokeEntered && proxy.publicState().online.active.status === 'revoked', 'revocation accepted, ordinary setProxy waiting');
  assert.equal((await fetchText(wcA, P, '/ping-revoke-during-ord'))[0], 'ERR', 'private request MUST be blocked synchronously while ordinary setProxy is delayed');
  assert.deepEqual(wireFor('/ping-revoke-during-ord'), [], 'ZERO packets to PROXY-A or origin during ordinary setProxy delay');
  releaseOrdRevoke();
  assert.equal((await revokeDuringOrd).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-revoke-after-ord'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-revoke-after-ord'), []);
  // Restore active & verify normal use is NOT permanently locked
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-revoke-recovered'))[1], 'PROXY-A', 'normal traffic recovers after revocation lifted');

  // --- P1 #2 (9ace audit): All online entrypoints 401/403, delete+503, deactivate, transient 503 ---
  // 2a. Transient 503 on syncOnline MUST NOT falsely revoke active proxy
  onlineHttpStatus = 503;
  const transient503 = await proxy.syncOnline();
  onlineHttpStatus = 200;
  assert.equal(transient503.ok, false);
  assert.equal(proxy.publicState().online.active.status, 'active', 'transient 503 MUST NOT falsely revoke active scheme');
  assert.equal((await fetchText(wcA, P, '/ping-after-transient-503'))[1], 'PROXY-A', 'active proxy continues working after transient 503');

  // 2b. approveActiveAddresses 401 -> shared unauthorized handler clears auth & fail-closed immediately
  mutationHttpStatus = 401;
  const approve401 = await proxy.approveActiveAddresses({ approvedAddresses: [] });
  mutationHttpStatus = 200;
  assert.equal(approve401.ok, false);
  assert.equal(approve401.status, 401);
  assert.notEqual(proxy.publicState().online.active.status, 'active', '401 on approve MUST revoke local active state');
  assert.equal((await fetchText(wcA, P, '/ping-approve-401'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-approve-401'), [], 'ZERO packets escape after approve 401');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-approve-401-rec'))[1], 'PROXY-A');

  // 2c. listTokens 401 -> shared unauthorized handler also clears auth & fail-closed immediately
  mutationHttpStatus = 401;
  const list401 = await proxy.listTokens(preference.id);
  mutationHttpStatus = 200;
  assert.equal(list401.ok, false);
  assert.equal(list401.status, 401);
  assert.equal((await fetchText(wcA, P, '/ping-tokens-401'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-tokens-401'), [], 'ZERO packets escape after listTokens 401');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // 2d. deactivatePreference while ordinary.setProxy delayed -> synchronous pre-gate blocks immediately
  let releaseOrdDeact, ordDeactEntered = false;
  holdOrdinarySetProxy = () => { ordDeactEntered = true; return new Promise(r => { releaseOrdDeact = r; }); };
  const deactPromise = proxy.deactivatePreference();
  await until(() => ordDeactEntered, 'deactivate waiting on ordinary setProxy');
  assert.equal((await fetchText(wcA, P, '/ping-deact-during-ord'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-deact-during-ord'), [], 'ZERO packets escape during deactivate ordinary delay');
  releaseOrdDeact();
  assert.equal((await deactPromise).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-deact-after'))[0], 'ERR');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-deact-rec'))[1], 'PROXY-A');

  // 2e. deletePreference succeeds (200) on active preference, then follow-up syncOnline returns 503
  onlineHttpStatus = 503;
  const del503 = await proxy.deletePreference(preference.id);
  assert.equal(del503.ok, false, 'receipt MUST reflect follow-up sync failure');
  assert.equal(del503.deleted, true, 'receipt MUST confirm server deletion succeeded');
  assert.equal(del503.serverUpdated, true, 'receipt MUST distinguish server mutation succeeded');
  assert.equal(del503.localSecured, true, 'receipt MUST confirm local fail-closed applied');
  assert.equal(del503.synced, false, 'receipt MUST distinguish local follow-up sync failed');
  assert.equal(proxy.publicState().online.active.status, 'deleted', 'deleted active preference MUST NOT stay active');
  assert.equal((await fetchText(wcA, P, '/ping-delete-followup-503'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-delete-followup-503'), [], 'ZERO packets escape after active preference deleted despite follow-up 503');
  onlineHttpStatus = 200;
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-delete-still-closed'))[0], 'ERR');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-delete-rec'))[1], 'PROXY-A');

  // 2f. DELETE_AFTER_YOUNGER_GET (9c audit P1 #2): concurrent GET starts after DELETE starts & sees pre-delete active;
  // then GET turns 503 and DELETE confirms 200 -> DELETE MUST invalidate active ID & fail-closed (never overridden by younger GET!)
  holdNextDeleteResponse = true;
  const concDelete = proxy.deletePreference(preference.id);
  await until(() => typeof releaseHeldDeleteResponse === 'function', 'held DELETE before commit');
  assert.equal((await proxy.syncOnline()).state.online.active.status, 'active', 'younger concurrent GET observes pre-delete active');
  onlineHttpStatus = 503;
  const relDel = releaseHeldDeleteResponse;
  releaseHeldDeleteResponse = null;
  relDel();
  const concDelRes = await concDelete;
  assert.equal(concDelRes.ok, false);
  assert.equal(concDelRes.deleted, true);
  assert.equal(concDelRes.serverUpdated, true);
  assert.equal(concDelRes.localSecured, true);
  assert.equal(concDelRes.synced, false);
  assert.equal(proxy.publicState().online.active.status, 'deleted', 'confirmed DELETE MUST win over earlier younger GET');
  assert.equal((await fetchText(wcA, P, '/ping-del-after-younger-get'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-del-after-younger-get'), [], 'ZERO packets escape after DELETE beats younger GET');
  onlineHttpStatus = 200;
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-del-after-younger-get-rec'))[1], 'PROXY-A');

  // 2g. Resource-level 403 (e.g. previewShare wrong token) MUST NOT revoke healthy active scheme;
  // when server active scheme actually IS revoked, authoritative check revokes immediately.
  mutationHttpStatus = 403;
  const unrelatedPreview403 = await proxy.previewShare({ preferenceId: 'unrelated-other', shareToken: 'bad-token' });
  mutationHttpStatus = 200;
  assert.equal(unrelatedPreview403.ok, false);
  assert.equal(unrelatedPreview403.status, 403);
  assert.equal(proxy.publicState().online.active.status, 'active', 'resource-level 403 MUST NOT falsely revoke active scheme');
  assert.equal((await fetchText(wcA, P, '/ping-unrelated-403'))[1], 'PROXY-A', 'active proxy continues cleanly after unrelated resource 403');
  // Now verify 403 when server actually revoked active scheme -> authoritative check revokes & blocks!
  prefStatus = 'revoked';
  mutationHttpStatus = 403;
  const revoked403 = await proxy.previewShare({ preferenceId: preference.id, shareToken: 'bad-token' });
  mutationHttpStatus = 200;
  assert.equal(revoked403.ok, false);
  assert.equal(proxy.publicState().online.active.status, 'revoked', 'authoritative sync confirms revocation on 403');
  assert.equal((await fetchText(wcA, P, '/ping-confirmed-revoked-403'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-confirmed-revoked-403'), [], 'ZERO packets escape when 403 confirmed revoked');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // 2h. CONCURRENT_REGISTRATION_DRAIN (9c audit P1 #1): registering private session MUST NOT drain revocation batch pre-gate!
  preference = { ...preference, revision: preference.revision + 1, default_route: 'src_a' };
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('auto'), true);
  const privCmdFor = (convId, ownerId, action, extra = {}) => shell.webContents.executeJavaScript(
    `window.cobrowserPrivate.command(${JSON.stringify({ conversationId: convId, owner: ownerId, action, ...extra })})`,
  );
  assert.equal((await privCmdFor('racy-conv', 'racy-owner', 'bind')).ok, true);
  let releaseRacyInit, racyInitEntered = false;
  holdAfterSetProxy = () => { racyInitEntered = true; return new Promise(r => { releaseRacyInit = r; }); };
  const racyReg = privCmdFor('racy-conv', 'racy-owner', 'new');
  await until(() => racyInitEntered, 'racy registration installed old PAC and paused');
  const newbornEv = [...partitions.values()].at(-1);
  let releaseRacyOrd, racyOrdEntered = false;
  holdOrdinarySetProxy = () => { racyOrdEntered = true; return new Promise(r => { releaseRacyOrd = r; }); };
  prefStatus = 'revoked';
  const racyRevoke = proxy.syncOnline();
  await until(() => proxy.publicState().online.active.status === 'revoked', 'revocation accepted while newborn init held');
  releaseRacyInit();
  assert.equal((await racyReg).ok, true);
  await until(() => racyOrdEntered, 'ordinary setProxy held while newborn registered');
  const newbornPing = await newbornEv.s.fetch(url(U, '/ping-racy-newborn')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(newbornPing.startsWith('ERR:'), `newborn session MUST remain blocked after init completes during revocation, got: ${newbornPing}`);
  assert.deepEqual(wireFor('/ping-racy-newborn'), [], 'ZERO packets from newborn session to PROXY-A during concurrent registration + revocation');
  releaseRacyOrd();
  assert.equal((await racyRevoke).ok, true);
  const newbornAfterRevoke = await newbornEv.s.fetch(url(U, '/ping-racy-after-revoke')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(newbornAfterRevoke.startsWith('ERR:'));
  assert.deepEqual(wireFor('/ping-racy-after-revoke'), []);
  // Cleanly close racy-conv tab and restore default_route
  const racyTabId = privateStates.filter(s => s.conversationId === 'racy-conv').at(-1)?.active;
  assert.equal((await privCmdFor('racy-conv', 'racy-owner', 'close', { id: racyTabId })).ok, true);
  await until(() => newbornEv.cleanup.includes('clearStorageData'), 'racy session retired');
  preference = { ...preference, revision: preference.revision + 1, default_route: 'direct' };
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // 2i. REVOCATION_FORM (9c audit P2 #4): revocation in direct mode MUST NOT kill unrelated direct in-flight POST forms
  assert.equal(await proxy.setMode('direct'), true);
  const defaultCtrl = new BrowserWindow({ show: false, webPreferences: { session: session.defaultSession } });
  const localOrigin = `http://127.0.0.1:${originPort}`;
  await defaultCtrl.loadURL(`${localOrigin}/ctrl-form`);
  await ordWin.loadURL(`${localOrigin}/ord-form`);
  const submitPost = (wc, p) => wc.executeJavaScript(`(() => { const f = document.createElement('form'); f.method = 'POST'; f.action = ${JSON.stringify(localOrigin + p)}; const i = document.createElement('input'); i.name = 'draft'; i.value = 'keep'; f.append(i); document.body.append(f); f.submit(); return true; })()`);
  await Promise.all([submitPost(defaultCtrl.webContents, '/hold-form-default'), submitPost(ordWin.webContents, '/hold-form-ordinary')]);
  await until(() => heldForms.has('/hold-form-default') && heldForms.has('/hold-form-ordinary'), 'both direct POST forms reached origin');
  prefStatus = 'revoked';
  assert.equal((await proxy.syncOnline()).ok, true);
  await sleep(120);
  assert.equal(heldForms.get('/hold-form-default').closed, false, 'defaultSession direct POST MUST stay open');
  assert.equal(heldForms.get('/hold-form-ordinary').closed, false, 'ordinary direct-mode POST MUST NOT be killed on revocation');
  // Meanwhile privateSession's revoked proxy route P -> src_a IS still blocked!
  assert.equal((await fetchText(wcA, P, '/ping-form-priv-blocked'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-form-priv-blocked'), [], 'private revoked proxy route still blocked');
  for (const entry of heldForms.values()) if (!entry.closed) entry.res.end('ok');
  heldForms.clear();
  defaultCtrl.destroy();
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('auto'), true);

  // 2j. Bounded setProxy timeout: hung native setProxy MUST timeout fail-closed & unblock queue (never hang forever!),
  //     keeping the tainted session blocked until the overdue native call settles, then converging to latest state + clearing stale syncError.
  proxy.__test__.setProxyTimeoutMs(250);
  let releaseHungOrd = null;
  let hungOrdEntered = false;
  let hungOrdNativeDone = null;
  holdOrdinarySetProxy = () => {
    hungOrdEntered = true;
    return new Promise(r => { releaseHungOrd = r; });
  };
  const origRawOrd = ordinary.setProxy;
  ordinary.setProxy = async cfg => {
    const res = await origRawOrd(cfg);
    if (hungOrdNativeDone) { const cb = hungOrdNativeDone; hungOrdNativeDone = null; cb(); }
    return res;
  };
  prefStatus = 'revoked';
  const hungStart = Date.now();
  const hungRevokePromise = proxy.syncOnline();
  await until(() => hungOrdEntered, 'hung revoke entered ordinary setProxy at queue head');
  const queuedModePromise = proxy.setMode('direct');
  const [hungRevokeRes, queuedModeOk] = await Promise.all([hungRevokePromise, queuedModePromise]);
  const hungElapsed = Date.now() - hungStart;
  assert.equal(hungRevokeRes.ok, false, 'hung setProxy MUST report ok=false');
  assert.equal(hungRevokeRes.applyError, 'proxy_apply_timeout_request_blocked', `expected timeout applyError, got: ${JSON.stringify(hungRevokeRes)}`);
  assert.ok(hungElapsed < 2000, `hung setProxy MUST unblock queue in bounded time, took ${hungElapsed}ms`);
  assert.equal(queuedModeOk, false, 'queued setMode(direct) MUST return honest false while overdue native setProxy is still pending');
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'ordinary session MUST stay blocked while overdue call is in-flight');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-ord-while-hung'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-ord-while-hung'), [], 'ZERO ordinary packets escape while overdue call is pending');
  assert.equal((await fetchText(wcA, P, '/ping-after-hung-timeout'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-after-hung-timeout'), [], 'ZERO packets escape on revoked private route after timeout');
  // Now release the late hung ordinary call -> wait for its native setProxy + late reconciliation -> MUST restore ordinary to DIRECT and clear stale online.syncError!
  const hungDoneWait = new Promise(r => { hungOrdNativeDone = r; });
  releaseHungOrd();
  await hungDoneWait;
  ordinary.setProxy = origRawOrd;
  await until(async () => proxy.publicState().blockedByRequestGate === false && (await rpc(ordinary, U)) === 'DIRECT', 'ordinary reconciled to DIRECT after late hung revoke settled');
  assert.equal(proxy.publicState().online.syncError, '', 'stale local apply syncError MUST be cleared after late reconciliation recovers all sessions');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-ord-after-late-hung-revoke'))[1], 'DIRECT', 'ordinary routes DIRECT after late hung revoke finishes');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // Helper: hammer zero-delay real wire fetches concurrently while releasing a delayed native setProxy
  async function hammerDuringRelease(ses, host, prefix, releaseFn) {
    let stop = false;
    let seq = 0;
    const workers = Array.from({ length: 4 }, async () => {
      while (!stop) {
        const id = ++seq;
        await ses.fetch(url(host, `${prefix}-${id}`)).then(r => r.text()).catch(() => 'ERR');
      }
    });
    await sleep(25);
    releaseFn();
    await sleep(90);
    stop = true;
    await Promise.all(workers);
  }

  // 2k. STRICT SINGLE-SESSION GATE & LATE SETPROXY DRAIN (covering ALL independent audit counterexamples A2a-d, A3b-e, A4a-d)
  // 2k-1 (A2b): Ordinary PROXY-A times out -> switch to PROXY-B stays strictly blocked while PROXY-A is in-flight -> zero leaks during release -> converges to PROXY-B!
  assert.equal(await proxy.setManualSource('src_a'), true);
  let releaseLateOrdA = null;
  holdOrdinarySetProxy = () => new Promise(r => { releaseLateOrdA = r; });
  assert.equal(await proxy.setMode('proxy'), false, 'ordinary PROXY-A timed out -> honest false');
  assert.equal(proxy.publicState().blockedByRequestGate, true);
  assert.equal(await proxy.setManualSource('src_b'), false, 'setManualSource while overdue PROXY-A pending returns honest false');
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'gate MUST remain armed for usable PROXY-B while PROXY-A is pending');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-late-ord-blocked'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-late-ord-blocked'), [], 'ZERO packets escape before PROXY-A drains');
  await hammerDuringRelease(ordinary, U, '/ping-a2b-burst', () => releaseLateOrdA());
  await until(async () => proxy.publicState().blockedByRequestGate === false && (await rpc(ordinary, U)) === `PROXY 127.0.0.1:${portB}`, 'ordinary reconciled cleanly to PROXY-B after PROXY-A drained');
  assert.equal(wireFor('/ping-a2b-burst').some(w => w.via === 'PROXY-A' || w.via === 'origin'), false, 'ZERO packets to stale PROXY-A or plaintext origin during A2b drain');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-late-ord-after'))[1], 'PROXY-B', 'ordinary routes cleanly to PROXY-B after drain');

  // 2k-2 (A3b + A3c): Ordinary PROXY-A times out -> switch to direct + revoke (and fallback fault) -> ZERO leaks to PROXY-A!
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await proxy.setManualSource('src_a'), true);
  let releaseLateOrdRevA = null;
  holdOrdinarySetProxy = () => new Promise(r => { releaseLateOrdRevA = r; });
  assert.equal(await proxy.setMode('proxy'), false, 'ordinary PROXY-A timed out');
  assert.equal(proxy.publicState().blockedByRequestGate, true);
  // Attempt switch to direct (A3c) while PROXY-A is still in-flight -> MUST keep blockedGate armed!
  assert.equal(await proxy.setMode('direct'), false, 'A3c setMode(direct) while PROXY-A pending MUST return honest false');
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'A3c blockedGate MUST stay armed on direct switch while PROXY-A pending');
  // Switch back to auto & revoke with primary fault injected (A3b) -> MUST keep blockedGate armed!
  assert.equal(await proxy.setMode('auto'), false);
  ordinarySetProxyFaults = 1;
  prefStatus = 'revoked';
  const a3bRevoke = await proxy.syncOnline();
  assert.equal(a3bRevoke.ok, false, 'A3b revoke while PROXY-A pending MUST report honest false');
  assert.equal(a3bRevoke.applyError, 'proxy_apply_timeout_request_blocked');
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'A3b gate MUST remain armed while timed-out PROXY-A is in-flight');
  ordinarySetProxyFaults = 0; // Let final late reconcile succeed cleanly once PROXY-A drains
  await hammerDuringRelease(ordinary, U, '/ping-a3b-burst', () => releaseLateOrdRevA());
  await until(() => proxy.publicState().blockedByRequestGate === false, 'reconcile completes and releases gate after late PROXY-A drains');
  assert.equal(proxy.publicState().online.syncError, '', 'stale online.syncError cleared after A3b late reconcile');
  assert.equal(await rpc(ordinary, U), 'PROXY 127.0.0.1:1', 'ordinary MUST remain fail-closed after late PROXY-A completes');
  assert.deepEqual(wireFor('/ping-a3b-burst'), [], 'ZERO packets escape to revoked PROXY-A during A3b/A3c burst');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // 2k-2b (A3e): Ordinary auto partial source revocation (src_a removed, src_b retained) while src_a PAC timed out -> ZERO leaks to removed PROXY-A or DIRECT!
  assert.equal(await proxy.setMode('direct'), true);
  let releaseA3e = null;
  holdOrdinarySetProxy = () => new Promise(r => { releaseA3e = r; });
  preference = {
    ...preference,
    revision: preference.revision + 1,
    default_route: 'src_b',
    rules: [
      { type: 'host', pattern: '*.a3e-removed.test', target: 'src_a' },
      { type: 'host', pattern: '*.a3e-kept.test', target: 'src_b' },
    ],
  };
  assert.equal(await proxy.setMode('auto'), false, 'A3e auto PAC with src_a timed out');
  assert.equal(proxy.publicState().blockedByRequestGate, true);
  const fullSources = preference.sources;
  preference = {
    ...preference,
    revision: preference.revision + 1,
    default_route: 'src_b',
    sources: fullSources.filter(s => s.id === 'src_b'),
    rules: [
      { type: 'host', pattern: '*.a3e-kept.test', target: 'src_b' },
    ],
  };
  const a3eSync = await proxy.syncOnline();
  assert.equal(a3eSync.ok, false);
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'A3e partial source removal MUST keep blockedGate armed while old PAC pending');
  await hammerDuringRelease(ordinary, 'a3e-removed.test', '/ping-a3e-burst', () => releaseA3e());
  await until(async () => proxy.publicState().blockedByRequestGate === false && (await rpc(ordinary, 'a3e-kept.test')) === `PROXY 127.0.0.1:${portB}`, 'A3e reconciled to src_b-only PAC');
  assert.equal(wireFor('/ping-a3e-burst').some(w => w.via === 'PROXY-A' || w.via === 'origin'), false, 'ZERO packets to removed PROXY-A or plaintext origin during A3e partial source revocation');
  assert.equal(await rpc(ordinary, 'a3e-removed.test'), `PROXY 127.0.0.1:${portB}`, 'removed source host converges cleanly to retained src_b after drain');
  assert.equal((await fetchText(ordWin.webContents, 'a3e-kept.test', '/ping-a3e-kept'))[1], 'PROXY-B', 'retained source works cleanly after drain');
  preference = { ...preference, revision: preference.revision + 1, default_route: 'direct', sources: fullSources, rules: [] };
  assert.equal((await proxy.syncOnline()).ok, true);

  // 2k-2c (A2d): Cross-account switch while Account-1 PROXY-A is timed out -> ZERO Account-2 packets to Account-1 PROXY-A!
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal(await proxy.setManualSource('src_a'), true);
  let releaseA2d = null;
  holdOrdinarySetProxy = () => new Promise(r => { releaseA2d = r; });
  assert.equal(await proxy.setMode('proxy'), false, 'Account 1 PROXY-A timed out');
  assert.equal(proxy.publicState().blockedByRequestGate, true);
  // Switch to Account 2 whose only source is PROXY-B
  const savedPref = preference;
  preference = {
    ...preference,
    id: 'pxp_acct2',
    owner_user_id: 'u-acct2',
    revision: 1,
    sources: fullSources.filter(s => s.id === 'src_b'),
    rules: [],
  };
  const acct2Auth = await proxy.setAuth({
    userId: 'u-acct2',
    serverBaseUrl: `http://127.0.0.1:${originPort}`,
    accessToken: 'tok-acct2',
    deviceId: 'dev-acct2',
  });
  assert.equal(acct2Auth.ok, false, 'A2d setAuth while Account-1 PROXY-A pending returns honest false');
  assert.equal(proxy.publicState().blockedByRequestGate, true, 'A2d MUST keep blockedGate armed across account switch while Account-1 call pending');
  await hammerDuringRelease(ordinary, U, '/ping-a2d-burst', () => releaseA2d());
  await until(async () => proxy.publicState().blockedByRequestGate === false && (await rpc(ordinary, U)) === `PROXY 127.0.0.1:${portB}`, 'Account 2 reconciled cleanly to PROXY-B after Account-1 PROXY-A drained');
  assert.equal(wireFor('/ping-a2d-burst').some(w => w.via === 'PROXY-A' || w.via === 'origin'), false, 'ZERO cross-account packets to Account-1 PROXY-A or plaintext origin');
  assert.equal((await fetchText(ordWin.webContents, U, '/ping-a2d-after'))[1], 'PROXY-B');
  // Restore Account 1 cleanly
  preference = savedPref;
  assert.equal((await proxy.setAuth({
    userId: 'u-private',
    serverBaseUrl: `http://127.0.0.1:${originPort}`,
    accessToken: 'tok-private',
    deviceId: 'dev-private',
  })).ok, true);
  assert.equal(await proxy.setMode('direct'), true);

  // 2k-3 (A2c): Private session rule PROXY-A times out -> rule PROXY-B rejected while pending -> drains cleanly -> PROXY-B succeeds!
  const L = 'priv-late-overwrite.test';
  await fetchText(wcA, L, '/fail-late');
  await until(() => privRows(tabA).some(r => r.domain === L), 'L failed');
  let releaseLatePrivA = null;
  holdBeforeSetProxy = () => new Promise(r => { releaseLatePrivA = r; });
  const latePrivTxA = await privCmd('applyProxyFailures', { id: tabA, domains: [L], target: 'src_a' });
  assert.equal(latePrivTxA.ok, false);
  assert.equal(latePrivTxA.reason, 'proxy_apply_timeout_request_blocked');
  assert.equal(latestPriv().proxy.blockedByRequestGate, true);
  const latePrivTxBWhilePending = await privCmd('applyProxyFailures', { id: tabA, domains: [L], target: 'src_b' });
  assert.equal(latePrivTxBWhilePending.ok, false, 'private rule update while overdue call pending MUST return honest false');
  assert.equal(latePrivTxBWhilePending.reason, 'proxy_apply_timeout_request_blocked');
  assert.equal(latestPriv().proxy.blockedByRequestGate, true);
  await hammerDuringRelease(privateSession, L, '/ping-a2c-burst', () => releaseLatePrivA());
  await until(() => latestPriv().proxy.blockedByRequestGate === false, 'private session recovered cleanly after late PROXY-A drained');
  assert.equal(wireFor('/ping-a2c-burst').some(w => w.via === 'PROXY-A'), false, 'ZERO private packets to stale PROXY-A during drain');
  const latePrivTxB = await privCmd('applyProxyFailures', { id: tabA, domains: [L], target: 'src_b' });
  assert.equal(latePrivTxB.ok, true);
  await until(() => !wcA.isLoading(), 'wcA settled after txB reload');
  assert.equal((await fetchText(wcA, L, '/ping-late-priv-after'))[1], 'PROXY-B', 'private routes L to PROXY-B cleanly after drain');

  // 2k-4 (A3d): Private session in direct mode: rule PROXY-A times out -> REVOCATION -> late PROXY-A completes -> ZERO leak!
  const L2 = 'priv-a3d-revoke.test';
  await fetchText(wcA, L2, '/fail-a3d');
  await until(() => privRows(tabA).some(r => r.domain === L2), 'L2 failed');
  let releaseLatePrivRevA = null;
  holdBeforeSetProxy = () => new Promise(r => { releaseLatePrivRevA = r; });
  const a3dTx = await privCmd('applyProxyFailures', { id: tabA, domains: [L2], target: 'src_a' });
  assert.equal(a3dTx.ok, false);
  assert.equal(latestPriv().proxy.blockedByRequestGate, true);
  prefStatus = 'revoked';
  const a3dRevoke = await proxy.syncOnline();
  assert.equal(a3dRevoke.ok, false, 'A3d revoke reports honest false while private PROXY-A is still in-flight');
  assert.equal(latestPriv().proxy.blockedByRequestGate, true, 'A3d private gate MUST stay armed while timed-out PROXY-A is in-flight');
  await hammerDuringRelease(privateSession, L2, '/ping-a3d-burst', () => releaseLatePrivRevA());
  await until(() => latestPriv().proxy.blockedByRequestGate === false, 'private reconcile completes after late PROXY-A drains');
  assert.equal(proxy.publicState().online.syncError, '', 'stale online.syncError cleared after private late reconcile');
  assert.equal(wireFor('/ping-a3d-burst').some(w => w.via === 'PROXY-A'), false, 'ZERO private packets escape to revoked PROXY-A during A3d burst');
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('auto'), true);

  // 2k-5 (A4d): Concurrent private registration timeout + late completion -> aborted session MUST reconcile to FAIL_CLOSED and detach cleanly!
  preference = { ...preference, revision: preference.revision + 1, default_route: 'src_a' };
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await privCmdFor('late-reg-conv', 'late-reg-owner', 'bind')).ok, true);
  let releaseLateRegA = null;
  holdBeforeSetProxy = () => new Promise(r => { releaseLateRegA = r; });
  const abortedRegRes = await privCmdFor('late-reg-conv', 'late-reg-owner', 'new');
  assert.equal(abortedRegRes.ok, false, 'timed-out private registration MUST fail');
  const abortedRegEv = [...partitions.values()].at(-1);
  assert.notEqual(abortedRegEv.s, privateSession);
  const abortedBefore = await abortedRegEv.s.fetch(url(U, '/ping-aborted-before')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(abortedBefore.startsWith('ERR:'));
  await hammerDuringRelease(abortedRegEv.s, U, '/ping-a4d-burst', () => releaseLateRegA());
  await until(
    async () => (await rpc(abortedRegEv.s, U)) === 'PROXY 127.0.0.1:1' && abortedRegEv.registrations.filter(x => x[0] === 'onBeforeRequest').map(x => x[1]).join(',') === 'attach,detach',
    'aborted session reconciled to FAIL_CLOSED and detached gate cleanly after late init setProxy',
  );
  assert.deepEqual(wireFor('/ping-a4d-burst'), [], 'ZERO packets from timed-out aborted registration session');

  // 2k-6 (A4c never-returning isolation): A permanently hung private session stays blocked forever WITHOUT blocking a brand-new independent private session!
  assert.equal((await privCmdFor('wedged-conv', 'wedged-owner', 'bind')).ok, true);
  holdBeforeSetProxy = () => new Promise(() => {}); // Never resolves!
  const wedgedRes = await privCmdFor('wedged-conv', 'wedged-owner', 'new');
  assert.equal(wedgedRes.ok, false);
  const wedgedEv = [...partitions.values()].at(-1);
  const wedgedPing = await wedgedEv.s.fetch(url(U, '/ping-never-returns')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(wedgedPing.startsWith('ERR:'));
  assert.deepEqual(wireFor('/ping-never-returns'), [], 'permanently wedged session stays fail-closed');
  // Fresh independent private session works cleanly immediately!
  assert.equal((await privCmdFor('fresh-iso-conv', 'fresh-iso-owner', 'bind')).ok, true);
  assert.equal((await privCmdFor('fresh-iso-conv', 'fresh-iso-owner', 'new')).ok, true);
  const freshIsoEv = [...partitions.values()].at(-1);
  assert.notEqual(freshIsoEv.s, wedgedEv.s);
  const freshIsoTab = privateStates.filter(s => s.conversationId === 'fresh-iso-conv').at(-1)?.active;
  assert.equal((await privCmdFor('fresh-iso-conv', 'fresh-iso-owner', 'navigate', { id: freshIsoTab, url: url('home.review.test', '/fresh-iso') })).ok, true);
  const freshIsoWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/fresh-iso') && !w.isLoading()), 'freshIsoWc');
  assert.equal((await fetchText(freshIsoWc, U, '/ping-fresh-iso'))[1], 'PROXY-A', 'fresh private session is completely unaffected by another permanently wedged session');
  assert.equal((await privCmdFor('fresh-iso-conv', 'fresh-iso-owner', 'close', { id: freshIsoTab })).ok, true);
  await until(() => freshIsoEv.cleanup.includes('clearStorageData'), 'fresh-iso retired cleanly');

  // 2k-7 (EDGE1): Late reconcile primary setProxy rejects & fallback FAIL_CLOSED succeeds ->
  // online.syncError MUST refresh from stale timeout wording to actual apply-failed wording,
  // AND MUST NOT mask another live session's still-pending timeout or non-timeout error!
  assert.equal(await proxy.setMode('auto'), true);
  let releaseEdge1Ord = null;
  let releaseEdge1Priv = null;
  holdOrdinarySetProxy = () => new Promise(r => { releaseEdge1Ord = r; });
  holdBeforeSetProxy = () => new Promise(r => { releaseEdge1Priv = r; });
  prefStatus = 'revoked';
  const edge1Sync = await proxy.syncOnline();
  assert.equal(edge1Sync.ok, false);
  assert.equal(proxy.publicState().online.syncError, '代理配置下发超时，已阻断该会话未安全生效的请求');
  // Inject fault on ordinary's late reconcile primary setProxy -> fallback FAIL_CLOSED_MANUAL_PROXY succeeds!
  // (1st fault is consumed when the held timed-out wrapper resumes past await hold(cfg); 2nd fault hits reconcile's primary setProxy.)
  ordinarySetProxyFaults = 2;
  releaseEdge1Ord();
  await until(() => proxy.publicState().applyError === 'proxy_apply_failed_fail_closed', 'EDGE1 ordinary late reconcile fell back to fail-closed');
  assert.equal(proxy.publicState().blockedByRequestGate, false);
  // Private session STILL has an overdue timed-out setProxy in-flight -> MUST NOT mask private timeout!
  assert.equal(
    proxy.publicState().online.syncError,
    '代理配置下发超时，已阻断该会话未安全生效的请求',
    'EDGE1 must NOT mask another live session still in timeout state',
  );
  // Now drain private session cleanly -> ordinary still has proxy_apply_failed_fail_closed ->
  // online.syncError MUST refresh from stale timeout wording to actual apply-failed wording (not cleared & not stale timeout)!
  releaseEdge1Priv();
  await until(
    () => latestPriv().proxy.blockedByRequestGate === false && proxy.publicState().online.syncError === '代理配置下发失败，已阻断未安全生效的请求',
    'EDGE1 online.syncError refreshed from stale timeout wording to actual apply-failed wording once no session has pending timeout',
  );
  assert.equal(await rpc(ordinary, U), 'PROXY 127.0.0.1:1');
  // Finally restore active & verify full recovery clears online.syncError cleanly
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(proxy.publicState().online.syncError, '', 'EDGE1 recovery clears online.syncError cleanly');
  assert.equal(proxy.publicState().applyError, '');

  preference = { ...preference, revision: preference.revision + 1, default_route: 'direct' };
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setManualSource('src_b'), true);
  proxy.__test__.setProxyTimeoutMs(3000);
  assert.equal((await fetchText(wcA, P, '/ping-after-hung-recovery'))[1], 'PROXY-A', 'recovers cleanly after all late timeout races');

  // --- P1 #2: Out-of-order concurrent syncOnline() (slow active arriving AFTER newer revoked) ---
  holdNextOnlineResponse = true;
  const earlierActiveSync = proxy.syncOnline();
  await until(() => typeof releaseHeldOnlineResponse === 'function', 'held earlier active online response');
  prefStatus = 'revoked';
  const newerRevokedSync = await proxy.syncOnline();
  assert.equal(newerRevokedSync.ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-order-revoked'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-order-revoked'), [], 'ZERO packets while revoked');
  const releaseFn = releaseHeldOnlineResponse;
  releaseHeldOnlineResponse = null;
  releaseFn();
  const staleRes = await earlierActiveSync;
  assert.equal(staleRes.ok, false, 'stale earlier active response MUST return ok=false');
  assert.equal(staleRes.stale, true, 'stale earlier active response MUST be marked stale=true');
  assert.equal(proxy.publicState().online.active.status, 'revoked', 'revoked state MUST NOT be overwritten by older active reply');
  assert.equal((await fetchText(wcA, P, '/ping-order-after-stale'))[0], 'ERR');
  assert.equal((await fetchText(ordWin.webContents, P, '/ping-order-ord-after-stale'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-order-after-stale'), [], 'ZERO private packets after stale active reply');
  assert.deepEqual(wireFor('/ping-order-ord-after-stale'), [], 'ZERO ordinary packets after stale active reply');

  // --- P1 #5: Private openProxySettings command (from revoked failure dialog) ---
  assert.equal((await privCmd('proxyFailuresPanel', { open: true })).ok, true);
  assert.equal(latestPriv().proxyFailuresOpen, true);
  const openSettingsRes = await privCmd('openProxySettings');
  assert.equal(openSettingsRes.ok, true);
  assert.equal(latestPriv().proxyFailuresOpen, false, 'openProxySettings closes dialog');
  assert.equal(latestPriv().selected, false, 'openProxySettings switches out of private pane to ordinary settings');
  assert.equal(managementOpens.length, 1);
  assert.deepEqual(managementOpens[0], { conversationId: cid, kind: 'settings', subpage: 'proxy', origin: '', targetWindowId: null });
  assert.equal((await privCmd('select', { selected: true })).ok, true);

  // Restore active for stream + fault tests
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-reauth'))[1], 'PROXY-A');

  // --- P1 #1/#3: Open keep-alive / streaming HTTP connection via PROXY-A closed on revocation ---
  heldProxyStreamRes = null;
  const firstChunk = await wcA.executeJavaScript(`(async () => {
    const r = await fetch(${JSON.stringify(url(P, '/ping-held-stream'))});
    window.__heldReader = r.body.getReader();
    const first = await window.__heldReader.read();
    return new TextDecoder().decode(first.value).slice(0, 15);
  })()`);
  assert.equal(firstChunk, 'OLD-PROXY-FIRST');
  assert.ok(heldProxyStreamRes, 'held stream active on PROXY-A');
  prefStatus = 'revoked';
  assert.equal((await proxy.syncOnline()).ok, true);
  try { heldProxyStreamRes.end('OLD-PROXY-AFTER-REVOCATION'); } catch {}
  const postRevokeStream = await wcA.executeJavaScript(`(async () => {
    let all = '';
    for (;;) {
      const chunk = await window.__heldReader.read();
      if (chunk.done) return 'DONE:' + all;
      all += new TextDecoder().decode(chunk.value);
    }
  })()`).catch(e => 'ERR:' + e.message);
  assert.equal(postRevokeStream.includes('OLD-PROXY-AFTER-REVOCATION'), false, `open stream MUST NOT deliver post-revocation data, got: ${postRevokeStream}`);

  // Restore active
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-pre-ord-fault'))[1], 'PROXY-A');

  // --- P1 #1a: Ordinary SINGLE setProxy rejection on revocation MUST still sync private & return ok=false ---
  ordinarySetProxyFaults = 1;
  prefStatus = 'revoked';
  const ordSingleSync = await proxy.syncOnline();
  assert.equal(ordSingleSync.ok, false, 'ordinary setProxy rejection MUST return ok=false');
  assert.ok(ordSingleSync.applyError, 'ordinary setProxy rejection MUST report applyError');
  assert.equal((await fetchText(wcA, P, '/ping-ord-single-priv'))[0], 'ERR');
  assert.equal((await fetchText(ordWin.webContents, P, '/ping-ord-single-ord'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-ord-single-'), [], 'ZERO packets escape when ordinary primary setProxy rejects');
  assert.equal((await proxy.syncOnline()).ok, true);

  // Restore active
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // --- P1 #1b: Ordinary DOUBLE consecutive setProxy rejection on revocation -> request gate blocks 100% traffic ---
  ordinarySetProxyFaults = 2;
  prefStatus = 'revoked';
  const ordDoubleSync = await proxy.syncOnline();
  assert.equal(ordDoubleSync.ok, false);
  assert.equal(ordDoubleSync.applyError, 'proxy_apply_failed_request_blocked');
  assert.equal(proxy.publicState().blockedByRequestGate, true);
  assert.equal((await fetchText(ordWin.webContents, P, '/ping-ord-double-ord'))[0], 'ERR');
  assert.equal((await fetchText(wcA, P, '/ping-ord-double-priv'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-ord-double-'), [], 'ZERO packets escape even on TWO consecutive ordinary setProxy rejections');
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(proxy.publicState().blockedByRequestGate, false);

  // Restore active
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);

  // --- P1 #1c: Private DOUBLE consecutive setProxy rejection (primary + fallback) on revocation -> request gate blocks 100% ---
  privateSetProxyFaults = 2;
  prefStatus = 'revoked';
  const privDoubleSync = await proxy.syncOnline();
  assert.equal(privDoubleSync.ok, false, 'private double setProxy rejection MUST return ok=false');
  assert.equal(privDoubleSync.applyError, 'proxy_apply_failed_request_blocked');
  assert.equal(latestPriv().proxy.failClosed, true);
  assert.equal(latestPriv().proxy.blockedByRequestGate, true);
  assert.equal(latestPriv().proxy.applyError, 'proxy_apply_failed_request_blocked');
  assert.equal((await fetchText(wcA, P, '/ping-priv-double'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-priv-double'), [], 'ZERO packets escape even on TWO consecutive private setProxy rejections');
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(latestPriv().proxy.blockedByRequestGate, false);
  assert.equal(latestPriv().proxy.applyError, '');
  assert.equal((await fetchText(wcA, P, '/ping-priv-double-retry'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-priv-double-retry'), [], 'still fail-closed while revoked');

  // Restore active & direct
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('direct'), true);

  // --- P1 #1d: Private SINGLE setProxy rejection on setMode('proxy') -> honest ok=false + fail-closed + retry recovers ---
  privateSetProxyFaults = 1;
  const faultModeOk = await proxy.setMode('proxy');
  assert.equal(faultModeOk, false, 'setMode MUST return false when private session apply failed');
  assert.equal(proxy.publicState().mode, 'proxy');
  assert.equal(latestPriv().proxy.mode, 'proxy');
  assert.equal(latestPriv().proxy.failClosed, true);
  assert.equal(latestPriv().proxy.applyError, 'proxy_apply_failed_fail_closed');
  assert.equal((await fetchText(wcA, P, '/ping-priv-mode-fault'))[0], 'ERR');
  assert.equal((await fetchText(wcA, U, '/ping-priv-mode-fault'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-priv-mode-fault'), [], 'ZERO packets escape after private setMode apply failure');
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(latestPriv().proxy.applyError, '');
  assert.equal((await fetchText(wcA, P, '/ping-priv-mode-rec'))[1], 'PROXY-A');
  assert.equal((await fetchText(wcA, U, '/ping-priv-mode-rec'))[1], 'PROXY-B');
  assert.equal(await proxy.setMode('direct'), true);

  // --- P1 #3 (9ace audit): Transaction trial + rollback + fallback failure exposes real reason (never generic '未找到或不可用') ---
  privateSetProxyFaults = 1;
  const singleTxFail = await privCmd('applyProxyFailures', { id: tabA, domains: [U], target: 'direct' });
  assert.equal(singleTxFail.ok, false);
  assert.equal(singleTxFail.reason, 'proxy_apply_failed_rolled_back', `single tx failure with healthy rollback must expose real reason, got: ${JSON.stringify(singleTxFail)}`);
  assert.equal((await fetchText(wcA, P, '/ping-after-tx-rollback'))[1], 'PROXY-A', 'healthy rollback does NOT lock session');

  privateSetProxyFaults = 3;
  const tripleTxFail = await privCmd('applyProxyFailures', { id: tabA, domains: [U], target: 'direct' });
  assert.equal(tripleTxFail.ok, false);
  assert.equal(tripleTxFail.reason, 'proxy_apply_failed_request_blocked', `triple tx/rollback/fallback failure must expose real reason, got: ${JSON.stringify(tripleTxFail)}`);
  assert.notEqual(tripleTxFail.error, '未找到或不可用');
  assert.equal(latestPriv().proxy.blockedByRequestGate, true);
  assert.equal((await fetchText(wcA, P, '/ping-after-tx-triple-fail'))[0], 'ERR');
  assert.deepEqual(wireFor('/ping-after-tx-triple-fail'), [], 'ZERO packets escape after triple tx/rollback/fallback failure');
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal((await fetchText(wcA, P, '/ping-after-tx-triple-rec'))[1], 'PROXY-A', 'retry recovers cleanly after triple tx failure');

  // --- P1 #3: Transactional request gate during lease-rebind race (ZERO traffic escapes while setProxy(nextConfig) held) ---
  assert.equal(await rpc(privateSession, B), 'DIRECT');
  let releaseAfterNative, enteredAfterNative = false;
  holdAfterSetProxy = () => { enteredAfterNative = true; return new Promise(r => { releaseAfterNative = r; }); };
  const pendingApply = privCmd('applyProxyFailures', { id: tabB, domains: [B], target: 'src_b' });
  await until(() => enteredAfterNative, 'apply entered afterNative');
  owner = 'owner-2';
  assert.equal((await privCmd('bind')).ok, true);
  // Fire real wire request WHILE uncommitted PROXY-B PAC is natively installed before rollback!
  const midRace = await fetchText(wcB, B, '/ping-rebind-mid');
  assert.equal(midRace[0], 'ERR', 'mid-transaction request during lease-rebind race MUST be blocked by tx gate');
  assert.deepEqual(wireFor('/ping-rebind-mid'), [], 'ZERO packets may escape to PROXY-B during lease-rebind rollback window');
  releaseAfterNative();
  const leaseRes = await pendingApply;
  assert.equal(leaseRes.ok, false, 'stale owner apply must fail');
  assert.equal(privRows(tabB).some(r => r.domain === B), true, 'uncommitted failure row preserved');
  assert.equal(await rpc(privateSession, B), 'DIRECT', 'live private session MUST roll back to DIRECT on lease race');
  assert.equal((await fetchText(wcB, B, '/ping-rebind-after'))[1], 'DIRECT');

  // --- Concurrent applyProxyFailures + mode switch serialized cleanly on applyQueue ---
  let releaseModeRace, enteredModeRace = false;
  holdBeforeSetProxy = () => { enteredModeRace = true; return new Promise(r => { releaseModeRace = r; }); };
  const pApply = privCmd('applyProxyFailures', { id: tabB, domains: [B], target: 'src_b' });
  await until(() => enteredModeRace, 'mode race entered setProxy');
  const pMode = proxy.setMode('proxy');
  releaseModeRace();
  const [resApply, resMode] = await Promise.all([pApply, pMode]);
  assert.equal(resApply.ok, true);
  assert.equal(resMode, true);
  assert.equal(await rpc(privateSession, B), `PROXY 127.0.0.1:${portB}`);
  assert.equal(await rpc(privateSession, U), `PROXY 127.0.0.1:${portB}`);
  assert.equal(await proxy.setMode('direct'), true);

  // --- Last private tab close races with in-flight apply -> healthy retire detaches cleanly & wipes PAC ---
  await fetchText(wcB, U, '/fail-close-race');
  await until(() => privRows(tabB).some(r => r.domain === U), 'U failed on tabB');
  assert.equal((await privCmd('close', { id: tabA })).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'tabA closed');
  let releaseCloseRace, enteredCloseRace = false;
  holdBeforeSetProxy = () => { enteredCloseRace = true; return new Promise(r => { releaseCloseRace = r; }); };
  const pApplyDuringClose = privCmd('applyProxyFailures', { id: tabB, domains: [U], target: 'src_a' });
  await until(() => enteredCloseRace, 'close race entered setProxy');
  wcB.close({ waitForBeforeUnload: false });
  await sleep(60);
  releaseCloseRace();
  const closeRaceRes = await pApplyDuringClose;
  assert.equal(closeRaceRes.ok, false, 'apply racing with dispose must fail cleanly');
  await until(() => latestPriv().tabs.length === 0 && ev.applies.at(-1) === 'fixed_servers' && ev.cleanup.includes('clearStorageData'), 'last private tab disposed');
  assert.equal(await rpc(privateSession, P), 'PROXY 127.0.0.1:1', 'retired session PAC MUST be wiped to fail-closed');
  assert.equal(await rpc(privateSession, D), 'PROXY 127.0.0.1:1', 'retired session direct rule MUST be wiped');
  const retiredWire = await privateSession.fetch(url(P, '/ping-retired-healthy')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(retiredWire.startsWith('ERR:'));
  assert.deepEqual(wireFor('/ping-retired-healthy'), [], 'ZERO traffic on healthy retired session');
  for (const m of webReqMethods) {
    assert.deepEqual(ev.registrations.filter(x => x[0] === m).map(x => x[1]), ['attach', 'detach'], `healthy retire detached ${m} cleanly`);
  }

  // --- P1 #4: Failed retireTemporarySession setProxy(FAIL_CLOSED) -> permanent gate blocks 100%; new session does not inherit ---
  assert.equal((await privCmd('new')).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'fresh private tab for retire fault');
  const freshEv = [...partitions.values()].at(-1);
  assert.notEqual(freshEv.s, privateSession);
  const freshTabId = latestPriv().active;
  assert.equal((await privCmd('navigate', { id: freshTabId, url: url('home.review.test', '/retire-fault') })).ok, true);
  const freshWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/retire-fault') && !w.isLoading()), 'freshWc');
  await fetchText(freshWc, P, '/fail-retire-fault');
  await until(() => privRows(freshTabId).some(r => r.domain === P), 'fresh P failed');
  assert.equal((await privCmd('applyProxyFailures', { id: freshTabId, domains: [P], target: 'src_a' })).ok, true);
  assert.equal((await fetchText(freshWc, P, '/ping-before-retire-fault'))[1], 'PROXY-A');
  // Inject setProxy failure right when closing the last private tab!
  privateSetProxyFaults = 1;
  assert.equal((await privCmd('close', { id: freshTabId })).ok, true);
  await until(() => latestPriv().tabs.length === 0 && privateSetProxyFaults === 0 && freshEv.cleanup.includes('clearStorageData'), 'failed retire completed');
  const failedRetireRes = await freshEv.s.fetch(url(P, '/ping-retire-failed-wire')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(failedRetireRes.startsWith('ERR:'), `failed retired session MUST block requests, got: ${failedRetireRes}`);
  assert.deepEqual(wireFor('/ping-retire-failed-wire'), [], 'ZERO packets may escape retired session when setProxy(FAIL_CLOSED) rejects');

  // Opening a brand-new private session MUST NOT inherit the retired session or its permanent gate,
  // AND retiring/registering while a synchronous pre-gate is armed during ordinary setProxy delay MUST cleanly detach & never permanently lock.
  assert.equal((await privCmd('new')).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'third fresh session');
  const thirdEv = [...partitions.values()].at(-1);
  assert.notEqual(thirdEv.s, freshEv.s);
  const thirdTabId = latestPriv().active;
  assert.equal((await privCmd('navigate', { id: thirdTabId, url: url('home.review.test', '/third-clean') })).ok, true);
  const thirdWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/third-clean') && !w.isLoading()), 'thirdWc');
  assert.equal((await fetchText(thirdWc, P, '/ping-third-clean'))[1], 'DIRECT', 'new session MUST work cleanly without inheriting retired gate');

  // Race: arm synchronous pre-gate via revocation while ordinary.setProxy is held -> close third tab (retire) -> open fourth tab (register) -> release ordinary
  assert.equal(await proxy.setMode('auto'), true);
  let releaseOrdRace, ordRaceEntered = false;
  holdOrdinarySetProxy = () => { ordRaceEntered = true; return new Promise(r => { releaseOrdRace = r; }); };
  prefStatus = 'revoked';
  const revokeWithRetireRace = proxy.syncOnline();
  await until(() => ordRaceEntered, 'ordinary setProxy waiting during retire+register pre-gate race');
  thirdWc.close({ waitForBeforeUnload: false });
  await until(() => latestPriv().tabs.length === 0, 'third tab closed during pending pre-gate');
  const fourthOpen = privCmd('new');
  releaseOrdRace();
  assert.equal((await revokeWithRetireRace).ok, true);
  assert.equal((await fourthOpen).ok, true);
  await until(() => thirdEv.applies.at(-1) === 'fixed_servers' && thirdEv.cleanup.includes('clearStorageData'), 'third session retired cleanly');
  for (const m of webReqMethods) {
    assert.deepEqual(thirdEv.registrations.filter(x => x[0] === m).map(x => x[1]), ['attach', 'detach'], `pre-gate + retire race cleanly detached ${m}`);
  }
  const fourthEv = [...partitions.values()].at(-1);
  assert.notEqual(fourthEv.s, thirdEv.s);
  const fourthTabId = latestPriv().active;
  // Re-authorize & switch back to direct -> fourth session MUST work cleanly (never permanently locked by prior pre-gate!)
  prefStatus = 'active';
  assert.equal((await proxy.syncOnline()).ok, true);
  assert.equal(await proxy.setMode('direct'), true);
  assert.equal((await privCmd('navigate', { id: fourthTabId, url: url('home.review.test', '/fourth-clean') })).ok, true);
  const fourthWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/fourth-clean') && !w.isLoading()), 'fourthWc');
  assert.equal((await fetchText(fourthWc, P, '/ping-fourth-clean'))[1], 'DIRECT', 'fourth session opened during pre-gate race MUST NOT be permanently locked');
  assert.equal((await privCmd('close', { id: fourthTabId })).ok, true);
  await until(() => latestPriv().tabs.length === 0 && fourthEv.cleanup.includes('clearStorageData'), 'fourth session disposed');

  // Also verify retiring a private session while an earlier timed-out setProxy(PROXY-A) is STILL in-flight:
  // retireGate MUST stay armed until late PROXY-A settles and final FAIL_CLOSED reconcile completes!
  assert.equal((await privCmd('new')).ok, true);
  await until(() => latestPriv().tabs.length === 1, 'fifth fresh session for late-retire test');
  const fifthEv = [...partitions.values()].at(-1);
  assert.notEqual(fifthEv.s, fourthEv.s);
  const fifthTabId = latestPriv().active;
  assert.equal((await privCmd('navigate', { id: fifthTabId, url: url('home.review.test', '/fifth-late-retire') })).ok, true);
  const fifthWc = await until(() => webContents.getAllWebContents().find(w => w.getURL() === url('home.review.test', '/fifth-late-retire') && !w.isLoading()), 'fifthWc');
  await fetchText(fifthWc, P, '/fail-fifth');
  await until(() => privRows(fifthTabId).some(r => r.domain === P), 'fifth P failed');
  proxy.__test__.setProxyTimeoutMs(250);
  let releaseFifthLateA = null;
  holdBeforeSetProxy = () => new Promise(r => { releaseFifthLateA = r; });
  const fifthTxRes = await privCmd('applyProxyFailures', { id: fifthTabId, domains: [P], target: 'src_a' });
  assert.equal(fifthTxRes.ok, false);
  assert.equal(fifthTxRes.reason, 'proxy_apply_timeout_request_blocked');
  // Now close last tab while releaseFifthLateA is STILL pending!
  assert.equal((await privCmd('close', { id: fifthTabId })).ok, true);
  await until(() => latestPriv().tabs.length === 0 && fifthEv.cleanup.includes('clearStorageData'), 'fifth session retired while late PROXY-A still pending');
  // Release delayed PROXY-A AFTER retirement's FAIL_CLOSED already ran!
  releaseFifthLateA();
  await until(
    () => fifthEv.registrations.filter(x => x[0] === 'onBeforeRequest').map(x => x[1]).join(',') === 'attach,detach',
    'fifth retired session reconciled FAIL_CLOSED and cleanly detached after late PROXY-A settled',
  );
  assert.equal(await rpc(fifthEv.s, P), 'PROXY 127.0.0.1:1', 'retired session MUST stay fail-closed after late PROXY-A completes');
  const fifthRetiredWire = await fifthEv.s.fetch(url(P, '/ping-fifth-late-retired')).then(r => r.text()).catch(e => 'ERR:' + e.message);
  assert.ok(fifthRetiredWire.startsWith('ERR:'));
  assert.deepEqual(wireFor('/ping-fifth-late-retired'), [], 'ZERO packets escape retired session after late PROXY-A settles');
  proxy.__test__.setProxyTimeoutMs(3000);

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
  const sentinels = [D, P, U, B, E, L, L2];
  assert.equal(network.some(x => x.path.startsWith('/api/') && sentinels.some(d => JSON.stringify(x).includes(d))), false, 'ZERO private domains in any API call');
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
      'dual_proxy_wire_routing_and_global_mode_sync_context_consistent',
      'synchronous_pre_gate_blocks_private_during_ordinary_setproxy_delay_on_revoke_source_remove_and_deactivate',
      'concurrent_registration_never_drains_revocation_pre_gate_and_reconciles_latest_policy',
      'confirmed_delete_overrides_younger_concurrent_get_and_reports_honest_receipt',
      'resource_level_403_verified_authoritatively_without_false_revocation',
      'direct_mode_revocation_preserves_unrelated_inflight_post_forms',
      'bounded_setproxy_timeout_fail_closed_and_unblocks_queue',
      'late_completing_setproxy_reconciled_for_ordinary_private_revoke_registration_and_retirement',
      'pre_gate_concurrent_with_retire_and_register_clean_detach_no_permanent_lock',
      'all_online_entrypoints_401_shared_unauthorized_and_delete_followup_503_fail_closed_with_honest_receipt',
      'transient_503_does_not_falsely_revoke_active_proxy',
      'out_of_order_sync_online_stale_active_rejected',
      'open_keepalive_stream_closed_on_revocation',
      'ordinary_single_and_double_setproxy_reject_independent_private_sync_and_request_gate',
      'private_double_setproxy_reject_request_gate_zero_leak_and_retry_recovery',
      'private_single_setproxy_reject_on_mode_switch_honest_false_receipt_and_recovery',
      'transaction_single_and_triple_setproxy_reject_expose_real_reason_and_recover',
      'transactional_request_gate_blocks_traffic_during_lease_rebind_rollback_window',
      'healthy_retire_clean_detach_and_failed_retire_permanent_request_gate_zero_leak_no_inherit',
      'private_open_proxy_settings_emits_management_tab_without_private_leak',
      'dialog_openRevision_stable_across_title_changes',
      'stop_preserves_prior_timeout_and_503_filters_stop_aborts_and_raw_stop_after_complete',
      'zero_private_api_ordinary_and_disk_leaks',
    ],
  }));
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
