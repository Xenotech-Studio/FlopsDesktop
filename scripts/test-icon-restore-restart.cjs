'use strict';
// Silent multi-process isolated Electron verification:
//   node scripts/test-icon-restore-restart.cjs
// Covers:
//   1. Real browse + decode-confirmed persistence + dark backing (#FF2442 unbacked vs dark mono/maroon backed).
//   2. Corrupt/malicious image rejection (bad image never overwrites good cache; failed SVG canvas never falls back).
//   3. Races: slow fetch vs reload, slow fetch vs site-data clear, slow fetch vs account switch, real preload logout.
//   4. Privacy: no legacy global site-icon-variants.json, no plaintext URLs/origins/paths/queries in index.json.
//   5. Real CobrowserPane end-to-end offline restart (separate Electron process): v1 sleeping tabs + v2 shared tabs
//      restore cached icons with ZERO website requests and ZERO background WebContents, theme switching works offline,
//      and live account switch + logout inside CobrowserPane immediately clears previous-account icons from DOM.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const FIXTURE_BASE = 'http://icon-fixture.test';
const SPA_BASE = 'http://spa-fixture.test';
const REDIRECT_APEX = 'http://redirect-fixture.test';
const REDIRECT_WWW = 'http://www.redirect-fixture.test';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(50);
  }
  throw new Error('Timed out waiting for condition');
}

const svgDoc = (inner) => `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">${inner}</svg>`;

async function worker() {
  const { app, BrowserWindow, ipcMain, nativeTheme, webContents } = require('electron');
  const profile = process.env.ICON_PROBE_PROFILE;
  const phase = process.env.ICON_PROBE_PHASE;
  const bundleDir = process.env.ICON_PROBE_BUNDLE;
  const metricsFile = process.env.ICON_PROBE_METRICS;
  assert.ok(profile && path.resolve(profile).startsWith(path.join(os.tmpdir(), 'flops-probe-')));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.on('window-all-closed', () => {});
  setTimeout(() => { console.error('WORKER TIMEOUT', phase); app.exit(2); }, 60000).unref();

  await app.whenReady();

  let reloadVersion = 1;
  let goodThenBadMode = 'good';
  const metrics = { phase, pageHits: 0, iconHits: 0, syncPayloads: [], sharedTitlePublishes: [] };

  // Live in-memory backend cobrowser_store.py bridge (isolated FakeRedis, zero real DB/network)
  // so Electron browserView.js exercises the EXACT real server /shared_tabs, /navigate, and /title contract!
  const backendTestPath = path.resolve(root, '..', 'backend', 'tests', 'test_cobrowser_store.py');
  let backendProc = null;
  let backendSeq = 0;
  const backendWaiters = new Map();
  let backendBuf = '';
  const startBackendBridge = () => {
    if (backendProc || !fs.existsSync(backendTestPath)) return;
    const pyCode = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("t_cs", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
S = mod.S
r = mod.FakeRedis()
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    rid = req["id"]
    op = req["op"]
    a = req.get("args") or {}
    try:
        if op == "seed":
            tab = S.open_shared_tab(r, a["userId"], a["convId"], a["deviceId"], a["url"])
            cur = tab
            while int(cur["canonical_revision"]) < int(a.get("revision") or 1):
                res = S.navigate_shared_tab(r, a["userId"], cur["shared_tab_id"], cur["generation"], cur["canonical_revision"], a["url"], "explicit")
                assert res["ok"], res
                cur = res["shared_tab"]
            out = {"ok": True, "status": 200, "body": {"ok": True, "shared_tab": cur}}
        elif op == "list":
            rows = S.list_shared_tabs(r, a["userId"], a["convId"])
            out = {"ok": True, "status": 200, "body": {"ok": True, "shared_tabs": rows}}
        elif op == "navigate":
            res = S.navigate_shared_tab(r, a["userId"], a["shared_tab_id"], int(a["generation"]), int(a["base_revision"]), a["url"], a["source"])
            out = {"ok": bool(res.get("ok")), "status": 200 if res.get("ok") else 409, "body": res}
        elif op == "title":
            res = S.update_shared_title(r, a["userId"], a["shared_tab_id"], int(a["generation"]), int(a["canonical_revision"]), a["url"], a["title"])
            out = {"ok": bool(res.get("ok")), "status": 200 if res.get("ok") else 409, "body": res}
        else:
            out = {"ok": False, "status": 400, "body": {"error": "unknown"}}
    except Exception as e:
        out = {"ok": False, "status": 500, "body": {"error": str(e)}}
    sys.stdout.write(json.dumps({"id": rid, **out}) + "\\n")
    sys.stdout.flush()
`;
    backendProc = spawn('python3', ['-u', '-c', pyCode, backendTestPath], { stdio: ['pipe', 'pipe', 'inherit'] });
    backendProc.stdout.on('data', (chunk) => {
      backendBuf += chunk.toString('utf8');
      let idx;
      while ((idx = backendBuf.indexOf('\n')) >= 0) {
        const line = backendBuf.slice(0, idx).trim();
        backendBuf = backendBuf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = backendWaiters.get(msg.id);
        if (w) { backendWaiters.delete(msg.id); w(msg); }
      }
    });
  };
  const callBackendStore = (op, args) => new Promise((resolve, reject) => {
    startBackendBridge();
    if (!backendProc) { resolve({ ok: true, status: 200, body: { ok: true, shared_tabs: [] } }); return; }
    const id = ++backendSeq;
    backendWaiters.set(id, resolve);
    backendProc.stdin.write(JSON.stringify({ id, op, args }) + '\n', (err) => { if (err) reject(err); });
  });
  const stopBackendBridge = () => {
    try { backendProc?.stdin?.end(); } catch {}
    backendProc = null;
  };
  let activeBackendUserId = 'acct-a';
  let holdNextSharedList = null;
  let holdNextSharedTitlePost = null;

  const businessNetPath = require.resolve(path.join(root, 'main/businessNetwork.js'));
  require.cache[businessNetPath] = {
    id: businessNetPath,
    filename: businessNetPath,
    loaded: true,
    exports: {
      installStartupGate() {},
      initialize: async () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
      status: () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
      save: async () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
      requireReady() {},
      businessFetch: async (url, options = {}) => {
        const uStr = String(url);
        if (uStr.includes('/sync') && options.body) metrics.syncPayloads.push(String(options.body));
        if (uStr.includes('/api/cobrowser/shared_tabs/title') && options.body) {
          const payload = JSON.parse(String(options.body));
          if (holdNextSharedTitlePost) {
            const gate = holdNextSharedTitlePost;
            holdNextSharedTitlePost = null;
            gate.markEntered(payload);
            await gate.promise;
          }
          const res = await callBackendStore('title', { userId: activeBackendUserId, ...payload });
          metrics.sharedTitlePublishes.push({ ...payload, status: res.status, error: res.body?.error || null });
          return { ok: res.ok, status: res.status, json: async () => res.body };
        }
        if (uStr.includes('/api/cobrowser/shared_tabs/navigate') && options.body) {
          const payload = JSON.parse(String(options.body));
          const res = await callBackendStore('navigate', { userId: activeBackendUserId, ...payload });
          return { ok: res.ok, status: res.status, json: async () => res.body };
        }
        if (uStr.includes('/api/cobrowser/shared_tabs?') && (!options.method || options.method === 'GET')) {
          const parsedUrl = new URL(uStr);
          const convId = parsedUrl.searchParams.get('conversation_id') || '';
          const res = await callBackendStore('list', { userId: activeBackendUserId, convId });
          metrics.sharedListCalls = (metrics.sharedListCalls || 0) + 1;
          if (holdNextSharedList) {
            const gate = holdNextSharedList;
            holdNextSharedList = null;
            gate.markEntered();
            await gate.promise;
          }
          return { ok: res.ok, status: res.status, json: async () => res.body };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, windows: [], bookmarks: [] }),
        };
      },
      requestOptions: () => ({}),
    },
  };

  const { getBrowserSession } = require('../main/cobrowserSession');
  const ses = getBrowserSession();
  ses.protocol.handle('http', async (request) => {
    const u = new URL(request.url);
    if (!['icon-fixture.test', 'spa-fixture.test', 'redirect-fixture.test', 'www.redirect-fixture.test'].includes(u.hostname)) {
      metrics.iconHits += 1;
      return new Response('unexpected host', { status: 404 });
    }
    if (u.pathname === '/favicon.ico') return new Response('', { status: 404 });
    if (u.pathname.endsWith('.svg') || u.pathname.endsWith('.png')) {
      metrics.iconHits += 1;
      const delayMs = Number(u.searchParams.get('delay') || 0);
      if (delayMs > 0) await wait(delayMs);
      const headers = { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' };
      if (u.pathname === '/xhs-red.svg') {
        return new Response(svgDoc('<rect x="8" y="8" width="48" height="48" rx="12" fill="#FF2442"/><circle cx="32" cy="32" r="8" fill="#FFFFFF"/>'), { status: 200, headers });
      }
      if (u.pathname === '/dark-mono.svg') {
        return new Response(svgDoc('<path d="M18 12h30v9H28v9h17v9H28v14H18z" fill="#000000"/>'), { status: 200, headers });
      }
      if (u.pathname === '/dark-maroon.svg') {
        return new Response(svgDoc('<circle cx="32" cy="32" r="22" fill="#330808"/>'), { status: 200, headers });
      }
      if (u.pathname === '/dark-theme.svg') {
        return new Response(svgDoc('<rect x="12" y="12" width="40" height="40" fill="#FFFFFF"/>'), { status: 200, headers });
      }
      if (u.pathname === '/light-theme.svg') {
        return new Response(svgDoc('<rect x="12" y="12" width="40" height="40" fill="#111111"/>'), { status: 200, headers });
      }
      if (u.pathname === '/adaptive.svg') {
        return new Response(svgDoc('<style>rect{fill:#000000}@media(prefers-color-scheme:dark){rect{fill:#FFFFFF}}</style><rect x="10" y="10" width="44" height="44"/>'), { status: 200, headers });
      }
      if (u.pathname === '/reloadable.svg') {
        const fill = reloadVersion === 1 ? '#FF0000' : '#0000FF';
        return new Response(svgDoc(`<rect width="64" height="64" fill="${fill}"/>`), { status: 200, headers });
      }
      if (u.pathname === '/good-then-bad.svg') {
        if (goodThenBadMode === 'good') {
          return new Response(svgDoc('<rect width="64" height="64" fill="#00AA00"/>'), { status: 200, headers });
        }
        if (goodThenBadMode === 'corrupt-png') {
          const fakePng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('corrupted')]);
          return new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png', 'cache-control': 'no-store' } });
        }
        return new Response('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="64" height="64" fill="#FF00FF"/></svg>', { status: 200, headers });
      }
      if (u.pathname === '/race-slow-red.svg') {
        return new Response(svgDoc('<rect width="64" height="64" fill="#FF0000"/>'), { status: 200, headers });
      }
      if (u.pathname === '/race-fast-blue.svg') {
        return new Response(svgDoc('<rect width="64" height="64" fill="#0000FF"/>'), { status: 200, headers });
      }
      return new Response('', { status: 404 });
    }
    metrics.pageHits += 1;
    const pageDelayMs = Number(u.searchParams.get('delay') || 0);
    if (pageDelayMs > 0) await wait(pageDelayMs);
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    if (u.pathname === '/themed') {
      return new Response('<title>Themed</title><link rel="icon" media="(prefers-color-scheme: light)" href="/light-theme.svg"><link rel="icon" media="(prefers-color-scheme: dark)" href="/dark-theme.svg">', { status: 200, headers });
    }
    if (u.pathname === '/spa-a') {
      return new Response('<title>SPA A</title><link id="spa-icon" rel="icon" href="/race-slow-red.svg">', { status: 200, headers });
    }
    if (u.hostname === 'redirect-fixture.test') {
      return new Response('', { status: 302, headers: { location: `${REDIRECT_WWW}/explore`, 'cache-control': 'no-store' } });
    }
    if (u.hostname === 'www.redirect-fixture.test' && u.pathname === '/explore') {
      return new Response('<title>Redirected Real Title</title><link id="redir-icon" rel="icon" href="http://icon-fixture.test/xhs-red.svg">', { status: 200, headers });
    }
    if (u.pathname === '/slow-from-a') {
      return new Response('<title>Slow From A</title><link rel="icon" href="/race-slow-red.svg?slow-from-a=1"><a id="site-link" href="/b-user-link">Go B</a>', { status: 200, headers });
    }
    if (u.pathname === '/a-self-redirect' || u.pathname === '/a-midflight-hijack' || u.pathname === '/a-after-expired-gesture' || u.pathname === '/a-unsolicited-popup') {
      return new Response(`<title>${u.pathname}</title><link rel="icon" href="/race-slow-red.svg?from=${encodeURIComponent(u.pathname)}"><body style="margin:0"><a id="site-link" href="/b-user-link" style="display:block;width:240px;height:240px">Go B</a></body>`, { status: 200, headers });
    }
    if (u.pathname === '/slow-from-b') {
      return new Response('<title>Slow From B</title><link rel="icon" href="/race-fast-blue.svg?slow-from-b=1">', { status: 200, headers });
    }
    if (u.pathname === '/b-reused-nav') {
      return new Response('<title>B Reused Nav</title><link rel="icon" href="/race-fast-blue.svg?b-reused=1"><a id="in-site-link" href="/b-in-site-link">In-site</a>', { status: 200, headers });
    }
    if (u.pathname === '/b-user-link' || u.pathname === '/b-in-site-link') {
      return new Response(`<title>${u.pathname}</title><link rel="icon" href="/race-fast-blue.svg?ok=${encodeURIComponent(u.pathname)}"><a id="site-link" href="/b-user-link">Go B</a>`, { status: 200, headers });
    }
    const name = u.pathname.slice(1) || 'index';
    return new Response(`<title>${name}</title><link rel="icon" href="/${name}.svg">`, { status: 200, headers });
  });

  const browser = require('../main/browserView');
  const assets = require('../main/siteIconAssets');
  const { accountScopeId } = require('../main/siteIconCache');
  const cid = 'icon-restore-probe';
  const cmd = (c, a = {}) => browser.execCommand(c, a, { origin: 'user', conversationId: cid });

  const shell = new BrowserWindow({
    show: false,
    width: 960,
    height: 600,
    webPreferences: {
      preload: path.join(root, 'bridge/preload.js'),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  browser.configure({ getMainWindow: () => shell, appRoot: root });
  browser.registerIpcHandlers(ipcMain);
  ipcMain.on('localSettings:hydrate', (e) => { e.returnValue = {}; });
  ipcMain.on('native-scroll:available', (e) => { e.returnValue = false; });
  ipcMain.on('scroll-perf:available', (e) => { e.returnValue = false; });
  for (const [channel, value] of Object.entries({
    'app:getVersion': 'probe',
    'core:settings:getCobrowserZoom': 1,
    'core:settings:getCobrowserWebApiGrants': [],
    'core:settings:getCobrowserTrustedInsecureOrigins': [],
    'core:settings:getCobrowserDevtoolsEnhanced': false,
    'core:ports:control': { ok: true, result: { exports: [], imports: [] } },
  })) ipcMain.handle(channel, () => value);

  const js = (code) => shell.webContents.executeJavaScript(code);
  const setTheme = async (theme) => {
    nativeTheme.themeSource = theme;
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
    await wait(150);
  };

  try {
    if (phase === 'browse-and-races') {
      // Seed a legacy global site-icon-variants.json to prove migration deletes it.
      const legacyFile = path.join(profile, 'site-icon-variants.json');
      fs.writeFileSync(legacyFile, JSON.stringify({ 'http://legacy.invalid/?secret=1': { dark: ['http://legacy.invalid/d.svg'] } }));

      await shell.loadFile(path.join(bundleDir, 'restore.html'), { search: '?mode=rows' });
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      assert.equal(fs.existsSync(legacyFile), false, 'legacy global site-icon-variants.json must be cleaned up');
      await setTheme('dark');

      const readRows = () => js(`(async () => {
        const out = {};
        for (const sec of document.querySelectorAll('section[data-id]')) {
          const id = sec.dataset.id;
          const host = sec.querySelector('.cobrowser-tab-site-icon');
          const wrap = sec.querySelector('.cobrowser-tab-site-image');
          const img = sec.querySelector('img');
          let pixel = null;
          if (img && img.src) {
            try {
              await img.decode();
              const c = document.createElement('canvas'); c.width = c.height = 32;
              const x = c.getContext('2d'); x.drawImage(img, 0, 0, 32, 32);
              pixel = [...x.getImageData(16, 16, 1, 1).data];
            } catch {}
          }
          out[id] = {
            state: host?.dataset.iconState || '',
            backing: wrap?.dataset.iconBacking ?? null,
            url: img?.dataset.iconUrl || '',
            src: img?.src || '',
            pixel,
          };
        }
        return out;
      })()`);

      // 1. Browse & cache core pages + verify dark backing + reload v1->v2.
      const pages = [
        ['xhs-red', `${FIXTURE_BASE}/xhs-red`],
        ['dark-mono', `${FIXTURE_BASE}/dark-mono`],
        ['dark-maroon', `${FIXTURE_BASE}/dark-maroon`],
        ['themed', `${FIXTURE_BASE}/themed`],
        ['adaptive', `${FIXTURE_BASE}/adaptive`],
        ['reloadable', `${FIXTURE_BASE}/reloadable`],
        ['good-then-bad', `${FIXTURE_BASE}/good-then-bad`],
      ];
      const opened = [];
      for (const [id, url] of pages) {
        const tab = await cmd('tab.new', { url });
        opened.push({ id, url, tabId: tab.id });
      }
      for (const w of webContents.getAllWebContents()) {
        try { w.setBackgroundThrottling(false); } catch {}
      }

      const publishLive = async () => {
        const st = await cmd('get_state');
        const rows = opened.map((p) => {
          const t = st.tabs.find((x) => x.id === p.tabId);
          return { id: p.id, pageUrl: p.url, urls: t?.faviconUrls || [], loading: false, cacheOnly: false };
        });
        await js(`window.probeSetRows(${JSON.stringify(rows)}); void 0`);
        return rows;
      };

      await until(async () => (await publishLive()).every((r) => r.urls.length > 0));
      await until(async () => {
        const snap = await readRows();
        return pages.every(([id]) => snap[id]?.state === 'favicon' && snap[id]?.pixel);
      });

      const snap1 = await readRows();
      assert.equal(snap1['xhs-red'].backing, 'false');
      assert.equal(snap1['dark-mono'].backing, 'true');
      assert.equal(snap1['dark-maroon'].backing, 'true');
      assert.equal(snap1['themed'].url, `${FIXTURE_BASE}/dark-theme.svg`);
      assert.deepEqual(snap1['adaptive'].pixel, [255, 255, 255, 255]);
      assert.deepEqual(snap1['reloadable'].pixel, [255, 0, 0, 255]);
      assert.deepEqual(snap1['good-then-bad'].pixel, [0, 170, 0, 255]);

      // 2. Reload /reloadable -> v2 blue.
      reloadVersion = 2;
      const reloadWc = webContents.getAllWebContents().find((w) => w.getURL() === `${FIXTURE_BASE}/reloadable`);
      reloadWc.reload();
      await until(async () => {
        await publishLive();
        const s = await readRows();
        return s['reloadable']?.pixel?.[2] === 255 && s['reloadable'].pixel[0] === 0;
      });

      // 3. Corrupt PNG & active-content SVG must NOT overwrite good cached icon and must NOT fall back to raw SVG.
      for (const badMode of ['corrupt-png', 'xss-svg']) {
        goodThenBadMode = badMode;
        assets.invalidatePageIcons(`${FIXTURE_BASE}/good-then-bad`, [`${FIXTURE_BASE}/good-then-bad.svg`]);
        const badRes = await assets.iconAsset({
          url: `${FIXTURE_BASE}/good-then-bad.svg`,
          pageUrl: `${FIXTURE_BASE}/good-then-bad`,
          dark: true,
          purpose: 'tab',
        });
        // Even if transport returns corrupt-png bytes for renderer decode rejection, no commitToken is issued.
        assert.equal(Boolean(badRes?.candidates?.[0]?.commitToken), false, `${badMode} must not receive a disk commitToken`);
        if (badMode === 'xss-svg') {
          assert.equal(badRes?.candidates?.[0]?.data, null, 'active-content SVG must be rejected before reaching renderer');
        }
      }
      // Good cached green icon for /good-then-bad must STILL be intact on disk!
      const stillGood = await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/good-then-bad`, dark: true, purpose: 'tab', cacheOnly: true });
      assert.ok(stillGood?.candidates?.[0]?.data?.includes(Buffer.from('#00AA00').toString('base64').slice(0, 6)) || stillGood?.candidates?.[0]?.data);
      assert.ok(Buffer.from(stillGood.candidates[0].data.split(',')[1], 'base64').toString('utf8').includes('#00AA00'));

      // Verify decode() rejects when canvas rasterization throws on SVG (never returns raw data:image/svg+xml).
      const svgFallbackRejected = await js(`(async () => {
        const orig = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = () => { throw new Error('canvas blocked'); };
        try {
          const svg = 'data:image/svg+xml;base64,' + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="red"/></svg>');
          await window.__siteIconPresentation.decode(svg, true);
          return false;
        } catch {
          return true;
        } finally {
          HTMLCanvasElement.prototype.toDataURL = orig;
        }
      })()`);
      assert.equal(svgFallbackRejected, true, 'SVG decode must reject instead of falling back to raw data:image/svg+xml');

      // 4. Slow fetch vs reload out-of-order race: slow v1 started BEFORE reload cannot overwrite fast v2!
      // Clear live rows first so background React rows do not issue unrelated fetches during race assertions.
      await js('window.probeSetRows([]); void 0');
      const slowReloadPromise = assets.iconAsset({
        url: `${FIXTURE_BASE}/race-slow-red.svg?delay=350`,
        pageUrl: `${FIXTURE_BASE}/race-reload`,
        dark: true,
        purpose: 'tab',
      });
      await wait(40);
      assets.invalidatePageIcons(`${FIXTURE_BASE}/race-reload`, [`${FIXTURE_BASE}/race-slow-red.svg?delay=350`]);
      const fastReloadRes = await assets.iconAsset({
        url: `${FIXTURE_BASE}/race-fast-blue.svg`,
        pageUrl: `${FIXTURE_BASE}/race-reload`,
        dark: true,
        purpose: 'tab',
      });
      assert.ok(fastReloadRes?.candidates?.[0]?.commitToken);
      assert.equal((await assets.iconAsset({ action: 'commit', commitToken: fastReloadRes.candidates[0].commitToken })).committed, true);
      const slowReloadRes = await slowReloadPromise;
      assert.equal(slowReloadRes.stale, true, 'slow pre-reload request must be marked stale');
      assert.deepEqual(slowReloadRes.candidates, []);
      const raceReloadCached = await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/race-reload`, dark: true, purpose: 'tab', cacheOnly: true });
      assert.ok(Buffer.from(raceReloadCached.candidates[0].data.split(',')[1], 'base64').toString('utf8').includes('#0000FF'), 'disk must keep v2 blue');

      // 5. Slow fetch vs site-data clear race: in-flight fetch cannot write back after clear!
      const slowClearPromise = assets.iconAsset({
        url: `${FIXTURE_BASE}/race-slow-red.svg?delay=350&c=1`,
        pageUrl: 'http://icon-fixture.test/race-clear',
        dark: true,
        purpose: 'tab',
      });
      await wait(40);
      assets.beginIconCacheClear({ action: 'cache', origin: 'http://icon-fixture.test' });
      const slowClearRes = await slowClearPromise;
      assert.equal(slowClearRes.stale, true, 'slow fetch spanning site-data clear must be marked stale');
      assert.deepEqual(slowClearRes.candidates, []);

      // 6. Slow fetch under Account A + switch to Account B: MUST NOT pollute Account B!
      const slowAcctPromise = assets.iconAsset({
        url: `${FIXTURE_BASE}/race-slow-red.svg?delay=350&a=1`,
        pageUrl: `${FIXTURE_BASE}/race-acct`,
        dark: true,
        purpose: 'tab',
      });
      await wait(40);
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      const slowAcctRes = await slowAcctPromise;
      assert.equal(slowAcctRes.stale, true, 'slow Account A request completing under Account B must be discarded');
      assert.deepEqual(slowAcctRes.candidates, []);
      // 6b. CRITICAL REGRESSION: Account switch AND logout WHILE OLD CANDIDATES STAY MOUNTED!
      // Do NOT clear probeSetRows before switching accounts or logging out: the mounted
      // CobrowserTabIcon still holds Account A's old `urls` prop (both with and without
      // explicit scopeEpoch). Switching to Account B or logging out MUST issue ZERO new
      // HTTP requests, MUST clear the UI, and MUST NOT write anything into Account B!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      const acctAEpoch = assets.getIconAccountScopeEpoch();
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'retained-with-epoch', pageUrl: `${FIXTURE_BASE}/retained-1`, urls: [`${FIXTURE_BASE}/race-slow-red.svg?ret=1`], cacheOnly: false, scopeEpoch: acctAEpoch },
        { id: 'retained-no-epoch', pageUrl: `${FIXTURE_BASE}/retained-2`, urls: [`${FIXTURE_BASE}/race-fast-blue.svg?ret=2`], cacheOnly: false },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['retained-with-epoch']?.state === 'favicon' && r['retained-no-epoch']?.state === 'favicon';
      });
      // Switch to Account B while BOTH rows still keep Account A's `urls` props mounted!
      const hitsBeforeSwitch = metrics.iconHits;
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      await wait(400);
      assert.equal(metrics.iconHits, hitsBeforeSwitch, 'account switch with retained old candidates must trigger ZERO HTTP fetches');
      const rowsAfterSwitch = await readRows();
      assert.equal(rowsAfterSwitch['retained-with-epoch']?.state, 'default', 'old candidate with epoch must clear on account switch');
      assert.equal(rowsAfterSwitch['retained-no-epoch']?.state, 'default', 'old candidate without epoch must clear on account switch');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/retained-1`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'Account B must not receive retained-1');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/retained-2`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'Account B must not receive retained-2');
      // Also verify main-process live tabs had their previous-account faviconUrls purged!
      const liveAfterSwitch = await cmd('get_state');
      assert.ok(liveAfterSwitch.tabs.every((t) => (t.faviconUrls || []).length === 0 && t.iconScopeEpoch === 0), 'main must purge old-account faviconUrls on scope switch');

      // 6b2. CRITICAL REGRESSION: Un-navigated Account A WebContents re-reports favicon
      // AFTER switching to Account B! Old WebContents MUST NOT re-acquire Account B's
      // scope epoch, MUST NOT publish candidates under B, and MUST NOT write B's cache!
      const oldWinWc = webContents.getAllWebContents().find((w) => w.getURL() === `${FIXTURE_BASE}/xhs-red`);
      assert.ok(oldWinWc, 'old Account A WebContents is still alive and un-navigated');
      const hitsBeforeOldEmit = metrics.iconHits;
      await oldWinWc.executeJavaScript(`(() => {
        const l = document.querySelector('link[rel="icon"]');
        if (l) l.href = '/race-slow-red.svg?old-wc-after-switch=1';
      })()`);
      oldWinWc.emit('page-favicon-updated', {}, [`${FIXTURE_BASE}/race-slow-red.svg?old-wc-emit=1`]);
      await wait(300);
      const stateAfterOldEmit = await cmd('get_state');
      assert.ok(
        stateAfterOldEmit.tabs.every((t) => (t.faviconUrls || []).length === 0 && t.iconScopeEpoch === 0),
        'un-navigated old Account A WebContents must never regain icon eligibility under Account B',
      );
      assert.equal(metrics.iconHits, hitsBeforeOldEmit, 'revoked old WebContents must trigger zero icon fetches under Account B');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/xhs-red`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'Account B cache must stay empty after old WebContents emits');

      // 6b2b. Account-isolation regression (minimal, no gesture guessing):
      //  (i)  Slow navigation started under Account A committing under Account B stays revoked.
      //  (ii) Old Account A page self-navigating via location.href, synthetic a.click(), or
      //       location.reload() stays revoked (0 B cache pollution, webpage behavior untouched).
      //  (iii) Mid-flight hijack & B→C in-flight switch cannot cross-write.
      //  (iv) Explicit Account B product navigate / reload / back + normal in-site link clicks work.
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      const reusedTab = await cmd('tab.new', { url: `${FIXTURE_BASE}/xhs-red` });
      await until(async () => (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id)?.faviconUrls?.length > 0);
      // (i) Slow navigation started under Account A committing under Account B MUST stay revoked.
      void cmd('navigate', { window_id: reusedTab.id, url: `${FIXTURE_BASE}/slow-from-a?delay=320` });
      await wait(50);
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      await until(() => webContents.getAllWebContents().some((w) => w.getURL().startsWith(`${FIXTURE_BASE}/slow-from-a`)));
      await wait(250);
      const afterSlowOldNav = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterSlowOldNav?.faviconUrls || [], [], 'slow Account A navigation committing under Account B must stay revoked');
      assert.equal(afterSlowOldNav?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/slow-from-a`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      // (ii) Old Account A page self-navigating via location.href / a.click() / location.reload() stays revoked!
      const reusedWcRevoked = webContents.getAllWebContents().find((w) => w.getURL().startsWith(`${FIXTURE_BASE}/slow-from-a`));
      assert.ok(reusedWcRevoked);
      const hitsBeforeSelfRedirect = metrics.iconHits;
      await reusedWcRevoked.executeJavaScript(`location.href = ${JSON.stringify(`${FIXTURE_BASE}/a-self-redirect`)}; void 0`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-self-redirect`);
      await wait(250);
      const afterSelfRedirect = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterSelfRedirect?.faviconUrls || [], [], 'page-initiated location.href on revoked tab must NOT pollute Account B');
      assert.equal(afterSelfRedirect?.iconScopeEpoch || 0, 0);
      assert.equal(metrics.iconHits, hitsBeforeSelfRedirect);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/a-self-redirect`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      await reusedWcRevoked.executeJavaScript(`document.getElementById('site-link').click(); void 0`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/b-user-link`);
      await wait(250);
      const afterSyntheticClick = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterSyntheticClick?.faviconUrls || [], []);
      assert.equal(afterSyntheticClick?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/b-user-link`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      await reusedWcRevoked.executeJavaScript(`location.reload(); void 0`);
      await wait(250);
      const afterJsReload = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterJsReload?.faviconUrls || [], []);
      assert.equal(afterJsReload?.iconScopeEpoch || 0, 0);

      // (ii-c) Revoked Account A page calling window.open() MUST still open the webpage normally,
      //        while the child popup inherits opener revocation (0 B icon fetches, 0 B cache writes)!
      const tabsBeforePopup = new Set((await cmd('get_state')).tabs.map((x) => x.id));
      const hitsBeforePopup = metrics.iconHits;
      await reusedWcRevoked.executeJavaScript(`window.open(${JSON.stringify(`${FIXTURE_BASE}/a-unsolicited-popup`)}); void 0`);
      await until(() => webContents.getAllWebContents().some((w) => w.getURL() === `${FIXTURE_BASE}/a-unsolicited-popup`));
      await wait(250);
      const stateAfterPopup = await cmd('get_state');
      const popupTab = stateAfterPopup.tabs.find((x) => !tabsBeforePopup.has(x.id));
      assert.ok(popupTab, 'window.open from revoked page must still open webpage normally');
      assert.deepEqual(popupTab.faviconUrls || [], [], 'child popup must inherit opener icon-cache revocation');
      assert.equal(popupTab.iconScopeEpoch || 0, 0);
      assert.equal(metrics.iconHits, hitsBeforePopup, 'revoked child popup must trigger zero icon fetches under Account B');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/a-unsolicited-popup`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'revoked child popup must not write into Account B cache');
      await cmd('window.reap', { windowId: popupTab.id });

      // (iii-a) Mid-flight hijack by old Account A timer before Account B navigate commits stays revoked.
      await cmd('tab.activate', { id: reusedTab.id });
      let slowBCommittedBeforeHijack = false;
      const trackHijackCommit = (_e, u) => { if (String(u).includes('/slow-from-b?delay=1800')) slowBCommittedBeforeHijack = true; };
      reusedWcRevoked.on('did-navigate', trackHijackCommit);
      await reusedWcRevoked.executeJavaScript(`setTimeout(() => { location.href = ${JSON.stringify(`${FIXTURE_BASE}/a-midflight-hijack`)}; }, 50); void 0`);
      void js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, url: ${JSON.stringify(`${FIXTURE_BASE}/slow-from-b?delay=1800`)} }, 'icon-restore-probe')`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-midflight-hijack`);
      await wait(250);
      reusedWcRevoked.removeListener('did-navigate', trackHijackCommit);
      assert.equal(slowBCommittedBeforeHijack, false);
      const afterHijack = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterHijack?.faviconUrls || [], []);
      assert.equal(afterHijack?.iconScopeEpoch || 0, 0);

      // (iii-b) Account switch B→C while Account B's product navigate is in flight invalidates B grant.
      void js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, url: ${JSON.stringify(`${FIXTURE_BASE}/slow-from-b?delay=320&b2c=1`)} }, 'icon-restore-probe')`);
      await wait(50);
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-c',
        userId: 'acct-c',
      });
      await until(() => reusedWcRevoked.getURL().startsWith(`${FIXTURE_BASE}/slow-from-b`));
      await wait(250);
      const afterBtoC = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterBtoC?.faviconUrls || [], []);
      assert.equal(afterBtoC?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/slow-from-b`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      // (iv) Explicit Account B product reload, navigate, back, and normal same-account link clicks all work!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      const bEpoch = assets.getIconAccountScopeEpoch();
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, action: 'reload' }, 'icon-restore-probe')`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.iconScopeEpoch === bEpoch && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'));
      });
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, url: ${JSON.stringify(`${FIXTURE_BASE}/b-reused-nav`)} }, 'icon-restore-probe')`);
      let reusedStateB = null;
      await until(async () => {
        const st = await cmd('get_state');
        const t = st.tabs.find((x) => x.id === reusedTab.id);
        if (t && t.url === `${FIXTURE_BASE}/b-reused-nav` && t.iconScopeEpoch === bEpoch && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'))) {
          reusedStateB = t;
          return true;
        }
        return false;
      });
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'reused-b', pageUrl: `${FIXTURE_BASE}/b-reused-nav`, urls: reusedStateB.faviconUrls, cacheOnly: false, scopeEpoch: reusedStateB.iconScopeEpoch, windowId: reusedTab.id, docSeq: reusedStateB.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['reused-b']?.state === 'favicon' && r['reused-b']?.pixel?.[2] === 255;
      });
      assert.equal((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/b-reused-nav`, dark: true, purpose: 'tab', cacheOnly: true })).candidates.length, 1);
      // Normal same-account in-site link click and Back stay authorized cleanly!
      await reusedWcRevoked.executeJavaScript(`document.getElementById('in-site-link').click(); void 0`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.url === `${FIXTURE_BASE}/b-in-site-link` && t.iconScopeEpoch === bEpoch && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'));
      });
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, action: 'back' }, 'icon-restore-probe')`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.url !== `${FIXTURE_BASE}/b-in-site-link` && t.iconScopeEpoch === bEpoch && t.faviconUrls?.length > 0;
      });
      assets.clearPersistentIconCache({ scopeId: assets.getIconAccountScope() });
      await cmd('window.reap', { windowId: reusedTab.id });

      // 6b2c. CORE SAME-ACCOUNT REGRESSION (live against REAL backend cobrowser_store.py):
      //   1. 302 redirect (http://redirect-fixture.test -> http://www.redirect-fixture.test/explore)
      //      publishes title under canonical apex URL -> 200 OK, and aliases red icon under apex.
      //   2. Hash-only pushState('#hash-only') WITHOUT shared navigation invalidates redirect alias:
      //      title is rejected with 409 stale_document (NOT written to apex), and apex keeps red icon.
      //   3. Path pushState('/section-2') WITHOUT shared navigation is also rejected with 409 (apex unpolluted).
      //   4. Explicit user-gesture path pushState('/section-3') AND hash pushState('#hash-final')
      //      advance canonical_url + canonical_revision via /shared_tabs/navigate and converge title (200 OK).
      //   5. External canonical_revision bump triggers 409 reconcile ONCE and converges final title (200 OK).
      //   6. Backend list_shared_tabs read-back records are written to disk and mounted in Phase 2 offline restore!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      activeBackendUserId = 'acct-a';
      metrics.sharedTitlePublishes.length = 0;

      const seededApex = (await callBackendStore('seed', {
        userId: 'acct-a', convId: cid, deviceId: 'mac-probe', url: REDIRECT_APEX, revision: 2,
      })).body.shared_tab;
      const apexTabId = seededApex.shared_tab_id;

      const sharedRedirectRes = await cmd('sharedtab.open', {
        sharedTabId: apexTabId,
        instanceId: 'win-shredir11111111',
        generation: seededApex.generation,
        canonicalRevision: seededApex.canonical_revision,
        ownerConversationId: cid,
        url: REDIRECT_APEX,
        activate: true,
      });
      let sharedRedirectState = null;
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === sharedRedirectRes.id);
        if (t && t.url === `${REDIRECT_WWW}/explore` && t.title === 'Redirected Real Title' && t.faviconUrls?.some((u) => u.includes('/xhs-red.svg'))) {
          sharedRedirectState = t;
          return true;
        }
        return false;
      });
      await until(() => metrics.sharedTitlePublishes.some(
        (p) => p.shared_tab_id === apexTabId && p.status === 200 && p.url === REDIRECT_APEX && p.title === 'Redirected Real Title',
      ));
      // Commit red icon for landing page via real browser:iconAsset IPC (populates apex alias!):
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'shared-redir', pageUrl: `${REDIRECT_WWW}/explore`, urls: sharedRedirectState.faviconUrls, cacheOnly: false, scopeEpoch: sharedRedirectState.iconScopeEpoch, windowId: sharedRedirectRes.id, docSeq: sharedRedirectState.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['shared-redir']?.state === 'favicon' && r['shared-redir']?.backing === 'false';
      });
      const apexCachedBeforePush = await assets.iconAsset({ pageUrl: REDIRECT_APEX, dark: true, purpose: 'tab', cacheOnly: true });
      assert.equal(apexCachedBeforePush.candidates.length, 1);
      const apexIconDataBeforePush = apexCachedBeforePush.candidates[0].data;

      // (2) Hash-only pushState('#hash-only') WITHOUT gesture on 302 landing page:
      //     MUST invalidate redirect alias so neither title nor blue icon pollutes REDIRECT_APEX!
      const redirWc = webContents.getAllWebContents().find((w) => w.getURL() === `${REDIRECT_WWW}/explore`);
      assert.ok(redirWc);
      const pubBeforeHash = metrics.sharedTitlePublishes.length;
      await redirWc.executeJavaScript(`(() => {
        history.pushState({}, '', '#hash-only');
        document.title = 'Hash Only Title';
        document.getElementById('redir-icon').href = 'http://icon-fixture.test/race-fast-blue.svg';
      })()`);
      let hashOnlyState = null;
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === sharedRedirectRes.id);
        if (t && t.url === `${REDIRECT_WWW}/explore#hash-only` && t.title === 'Hash Only Title'
            && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'))
            && t.iconDocSeq > sharedRedirectState.iconDocSeq) {
          hashOnlyState = t;
          return true;
        }
        return false;
      });
      await until(() => metrics.sharedTitlePublishes.slice(pubBeforeHash).some(
        (p) => p.shared_tab_id === apexTabId && p.title === 'Hash Only Title' && p.status === 409 && p.error === 'stale_document',
      ));
      assert.ok(
        metrics.sharedTitlePublishes.slice(pubBeforeHash).filter((p) => p.title === 'Hash Only Title')
          .every((p) => p.url === `${REDIRECT_WWW}/explore#hash-only`),
        'hash-only pushState title must NEVER be published under original apex URL',
      );
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'shared-redir-hash', pageUrl: `${REDIRECT_WWW}/explore#hash-only`, urls: hashOnlyState.faviconUrls, cacheOnly: false, scopeEpoch: hashOnlyState.iconScopeEpoch, windowId: sharedRedirectRes.id, docSeq: hashOnlyState.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['shared-redir-hash']?.state === 'favicon' && r['shared-redir-hash']?.pixel?.[2] === 255;
      });
      assert.equal(
        (await assets.iconAsset({ pageUrl: REDIRECT_APEX, dark: true, purpose: 'tab', cacheOnly: true })).candidates[0]?.data,
        apexIconDataBeforePush,
        'hash-only pushState icon must NOT overwrite original apex redirect icon',
      );

      // (3) Path pushState('/section-2') WITHOUT gesture: also rejected with 409, apex stays unpolluted!
      //     Repeated title changes on the same unpublished route must NOT spam GET /shared_tabs!
      const pubBeforePath = metrics.sharedTitlePublishes.length;
      await redirWc.executeJavaScript(`(() => {
        history.pushState({}, '', '/section-2');
        document.title = 'Unpublished Section Title';
      })()`);
      await until(() => metrics.sharedTitlePublishes.slice(pubBeforePath).some(
        (p) => p.shared_tab_id === apexTabId && p.title === 'Unpublished Section Title' && p.status === 409 && p.error === 'stale_document',
      ));
      await wait(120);
      const listCallsAfterFirst409 = metrics.sharedListCalls || 0;
      await redirWc.executeJavaScript(`document.title = 'Unpublished Section Title 2'; void 0`);
      await until(() => metrics.sharedTitlePublishes.slice(pubBeforePath).some(
        (p) => p.shared_tab_id === apexTabId && p.title === 'Unpublished Section Title 2' && p.status === 409,
      ));
      await wait(120);
      assert.equal(metrics.sharedListCalls || 0, listCallsAfterFirst409, 'repeated 409 on same unpublished route must not spam GET /shared_tabs');
      const backendApexReadback = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === apexTabId);
      assert.equal(backendApexReadback.canonical_url, REDIRECT_APEX);
      assert.equal(backendApexReadback.title, 'Redirected Real Title', 'real backend store must preserve original apex title');
      assert.equal(
        (await assets.iconAsset({ pageUrl: REDIRECT_APEX, dark: true, purpose: 'tab', cacheOnly: true })).candidates[0]?.data,
        apexIconDataBeforePush,
      );
      await cmd('window.reap', { windowId: sharedRedirectRes.id });

      // (4) Explicit user-gesture path pushState('/section-3') AND hash pushState('#hash-final')
      //     converge through /shared_tabs/navigate -> new canonical_revision -> /shared_tabs/title (200 OK)!
      const seededSpaNav = (await callBackendStore('seed', {
        userId: 'acct-a', convId: cid, deviceId: 'mac-probe', url: REDIRECT_APEX, revision: 1,
      })).body.shared_tab;
      const spaNavTabId = seededSpaNav.shared_tab_id;
      const spaNavRes = await cmd('sharedtab.open', {
        sharedTabId: spaNavTabId,
        instanceId: 'win-shspanav1111111',
        generation: seededSpaNav.generation,
        canonicalRevision: seededSpaNav.canonical_revision,
        ownerConversationId: cid,
        url: REDIRECT_APEX,
        activate: true,
      });
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === spaNavRes.id);
        return t && t.url === `${REDIRECT_WWW}/explore` && t.title === 'Redirected Real Title';
      });
      await until(() => metrics.sharedTitlePublishes.some(
        (p) => p.shared_tab_id === spaNavTabId && p.status === 200 && p.title === 'Redirected Real Title',
      ));
      const spaNavWc = webContents.getAllWebContents().find((w) => w.getURL() === `${REDIRECT_WWW}/explore`);
      assert.ok(spaNavWc);

      // (4a) User physical click -> path pushState('/section-3') -> converges canonical_url + title + blue icon!
      spaNavWc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
      spaNavWc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
      await spaNavWc.executeJavaScript(`(() => {
        history.pushState({}, '', '/section-3');
        document.title = 'Converged Path Title';
        document.getElementById('redir-icon').href = 'http://icon-fixture.test/race-fast-blue.svg';
      })()`);
      let spaNavSec3State = null;
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === spaNavRes.id);
        if (t && t.url === `${REDIRECT_WWW}/section-3` && t.title === 'Converged Path Title' && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'))) {
          spaNavSec3State = t;
          return true;
        }
        return false;
      });
      await until(async () => {
        const row = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
        return row && row.canonical_url === `${REDIRECT_WWW}/section-3` && row.title === 'Converged Path Title';
      });
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'shared-spanav-sec3', pageUrl: `${REDIRECT_WWW}/section-3`, urls: spaNavSec3State.faviconUrls, cacheOnly: false, scopeEpoch: spaNavSec3State.iconScopeEpoch, windowId: spaNavRes.id, docSeq: spaNavSec3State.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['shared-spanav-sec3']?.state === 'favicon' && r['shared-spanav-sec3']?.pixel?.[2] === 255;
      });
      assert.equal(
        (await assets.iconAsset({ pageUrl: REDIRECT_APEX, dark: true, purpose: 'tab', cacheOnly: true })).candidates[0]?.data,
        apexIconDataBeforePush,
        'path pushState icon must NOT overwrite old apex cache entry',
      );

      // (4b) User physical click -> hash pushState('#hash-final') -> converges canonical_url + title (200 OK)!
      spaNavWc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
      spaNavWc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
      await spaNavWc.executeJavaScript(`(() => {
        history.pushState({}, '', '#hash-final');
        document.title = 'Converged Hash Title';
      })()`);
      await until(async () => {
        const row = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
        return row && row.canonical_url === `${REDIRECT_WWW}/section-3#hash-final` && row.title === 'Converged Hash Title';
      });

      // (4c) External canonical_revision advance (simulating address-bar/peer race before sharedtab.open arrives):
      //      scheduleSharedTitlePublish hits 409, reconciles ONCE against real /shared_tabs, and converges!
      const preExtRow = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
      const extNav = await callBackendStore('navigate', {
        userId: 'acct-a',
        shared_tab_id: spaNavTabId,
        generation: preExtRow.generation,
        base_revision: preExtRow.canonical_revision,
        url: `${REDIRECT_WWW}/section-3#hash-final`,
        source: 'explicit',
      });
      assert.equal(extNav.ok, true);
      await spaNavWc.executeJavaScript(`document.title = 'Reconciled Final Title'; void 0`);
      await until(async () => {
        const row = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
        return row && row.canonical_revision === extNav.body.shared_tab.canonical_revision && row.title === 'Reconciled Final Title';
      });

      // (4d) DELAYED 409 LIST-RESPONSE + CONSECUTIVE UPDATES REGRESSION (b0b45a3a + 9ee8b965):
      //      1. Server advances revision externally (rev N -> N+1, server title becomes "");
      //         old title "Stale Delayed Title" hits 409 and starts GET /shared_tabs (held).
      //      2. While that 409 GET /shared_tabs is STILL delayed (NO sharedtab.open arrives!),
      //         page updates title consecutively: "Intermediate Title" -> "Converged After Delayed 409".
      //      3. Delayed GET /shared_tabs resolves -> single convergence loop MUST coalesce,
      //         NEVER write "Stale Delayed Title" at rev N+1, NEVER leave server title empty,
      //         and converge cleanly to "Converged After Delayed 409" (200 OK)!
      const preRaceRow = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
      const raceNav = await callBackendStore('navigate', {
        userId: 'acct-a',
        shared_tab_id: spaNavTabId,
        generation: preRaceRow.generation,
        base_revision: preRaceRow.canonical_revision,
        url: `${REDIRECT_WWW}/section-3#hash-final`,
        source: 'explicit',
      });
      assert.equal(raceNav.ok, true);
      const raceNewRev = raceNav.body.shared_tab.canonical_revision;
      let releaseDelayedList = null;
      let delayedListEntered = false;
      holdNextSharedList = {
        promise: new Promise((resolve) => { releaseDelayedList = resolve; }),
        markEntered: () => { delayedListEntered = true; },
      };
      const pubBeforeRace = metrics.sharedTitlePublishes.length;
      await spaNavWc.executeJavaScript(`document.title = 'Stale Delayed Title'; void 0`);
      await until(() => delayedListEntered);
      // Consecutive title updates arrive while old 409 GET /shared_tabs is still in flight (NO sharedtab.open):
      await spaNavWc.executeJavaScript(`document.title = 'Intermediate Title'; void 0`);
      await wait(40);
      await spaNavWc.executeJavaScript(`document.title = 'Converged After Delayed 409'; void 0`);
      await wait(220);
      // Release the delayed 409 GET /shared_tabs response:
      releaseDelayedList();
      await until(async () => {
        const row = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
        return row && row.canonical_revision === raceNewRev && row.title === 'Converged After Delayed 409';
      });
      await wait(200);
      const racePublishes = metrics.sharedTitlePublishes.slice(pubBeforeRace).filter((p) => p.shared_tab_id === spaNavTabId && p.canonical_revision === raceNewRev);
      assert.deepEqual(
        racePublishes.filter((p) => p.title === 'Stale Delayed Title' || p.title === 'Intermediate Title'),
        [],
        'coalesced convergence must never publish stale/intermediate titles under the new revision',
      );

      // (4e) DELAYED POST /title + CONSECUTIVE RAPID UPDATES COALESCING:
      //      Hold POST /title for "Slow First Title" while "Skipped Mid Title" -> "Latest Fresh Title"
      //      arrive; verify single serialized loop guarantees "Latest Fresh Title" wins last!
      let releaseDelayedPost = null;
      let delayedPostPayload = null;
      holdNextSharedTitlePost = {
        promise: new Promise((resolve) => { releaseDelayedPost = resolve; }),
        markEntered: (p) => { delayedPostPayload = p; },
      };
      const pubBeforeSlowPost = metrics.sharedTitlePublishes.length;
      await spaNavWc.executeJavaScript(`document.title = 'Slow First Title'; void 0`);
      await until(() => delayedPostPayload !== null);
      assert.equal(delayedPostPayload.title, 'Slow First Title');
      await spaNavWc.executeJavaScript(`document.title = 'Skipped Mid Title'; void 0`);
      await wait(40);
      await spaNavWc.executeJavaScript(`document.title = 'Latest Fresh Title'; void 0`);
      await wait(220);
      releaseDelayedPost();
      await until(async () => {
        const row = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
        return row && row.canonical_revision === raceNewRev && row.title === 'Latest Fresh Title';
      });
      await wait(200);
      const slowPostPublishes = metrics.sharedTitlePublishes.slice(pubBeforeSlowPost).filter((p) => p.shared_tab_id === spaNavTabId);
      assert.deepEqual(
        slowPostPublishes.filter((p) => p.title === 'Skipped Mid Title'),
        [],
        'intermediate rapid title update must be coalesced by the single convergence loop',
      );
      const backendSpaNavReadback = (await callBackendStore('list', { userId: 'acct-a', convId: cid })).body.shared_tabs.find((x) => x.shared_tab_id === spaNavTabId);
      assert.equal(backendSpaNavReadback.title, 'Latest Fresh Title', 'real backend store must retain Latest Fresh Title');
      const backendReadbackOut = process.env.ICON_PROBE_BACKEND_TAB || '';
      if (backendReadbackOut) {
        fs.writeFileSync(backendReadbackOut, JSON.stringify({
          apexTab: backendApexReadback,
          spaNavTab: backendSpaNavReadback,
        }));
      }
      console.log('PASS backend-store-live-roundtrip', JSON.stringify({
        apex: { url: backendApexReadback.canonical_url, rev: backendApexReadback.canonical_revision, title: backendApexReadback.title },
        spaNav: { url: backendSpaNavReadback.canonical_url, rev: backendSpaNavReadback.canonical_revision, title: backendSpaNavReadback.title },
      }));
      await cmd('window.reap', { windowId: spaNavRes.id });

      // 6b3. CRITICAL REGRESSION: Same-document history.pushState route + candidate change!
      // Old route URL + old candidate IPC must be rejected (both with old docSeq AND with new docSeq),
      // while the legitimate new pushState route + new candidate succeeds and persists.
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      const spaTab = await cmd('tab.new', { url: `${SPA_BASE}/spa-a` });
      let spaStateA = null;
      await until(async () => {
        const st = await cmd('get_state');
        const t = st.tabs.find((x) => x.id === spaTab.id);
        if (t && t.faviconUrls?.some((u) => u.endsWith('/race-slow-red.svg')) && t.iconScopeEpoch > 0) {
          spaStateA = t;
          return true;
        }
        return false;
      });
      const spaWc = webContents.getAllWebContents().find((w) => w.getURL() === `${SPA_BASE}/spa-a`);
      assert.ok(spaWc);
      // Perform REAL history.pushState('/spa-b') AND swap <link rel="icon"> to /race-fast-blue.svg!
      await spaWc.executeJavaScript(`(() => {
        history.pushState({}, '', '/spa-b');
        document.getElementById('spa-icon').href = '/race-fast-blue.svg';
      })()`);
      let spaStateB = null;
      await until(async () => {
        const st = await cmd('get_state');
        const t = st.tabs.find((x) => x.id === spaTab.id);
        if (t && t.url === `${SPA_BASE}/spa-b`
            && t.faviconUrls?.some((u) => u.endsWith('/race-fast-blue.svg'))
            && t.iconCandidates?.some((u) => u.endsWith('/race-fast-blue.svg'))
            && t.iconDocSeq > spaStateA.iconDocSeq) {
          spaStateB = t;
          return true;
        }
        return false;
      });
      // Stale IPC 1: old docSeq + old URL /spa-a + old icon /race-slow-red.svg -> MUST be rejected!
      const stalePush1 = await js(`window.flopsCore.browser.iconAsset(${JSON.stringify({
        url: `${SPA_BASE}/race-slow-red.svg`,
        pageUrl: `${SPA_BASE}/spa-a`,
        dark: true,
        purpose: 'tab',
        scopeEpoch: spaStateA.iconScopeEpoch,
        windowId: spaTab.id,
        docSeq: spaStateA.iconDocSeq,
      })})`);
      assert.equal(stalePush1.stale, true, 'stale pushState old-docSeq IPC must be rejected');
      assert.deepEqual(stalePush1.candidates, []);
      // Stale IPC 2: forged NEW docSeq + old URL /spa-a + old icon /race-slow-red.svg -> MUST ALSO be rejected!
      const stalePush2 = await js(`window.flopsCore.browser.iconAsset(${JSON.stringify({
        url: `${SPA_BASE}/race-slow-red.svg`,
        pageUrl: `${SPA_BASE}/spa-a`,
        dark: true,
        purpose: 'tab',
        scopeEpoch: spaStateB.iconScopeEpoch,
        windowId: spaTab.id,
        docSeq: spaStateB.iconDocSeq,
      })})`);
      assert.equal(stalePush2.stale, true, 'stale pushState old-pageUrl/old-candidate IPC must be rejected even with current docSeq');
      assert.deepEqual(stalePush2.candidates, []);
      // Verify /spa-a was NOT written by those rejected stale IPCs, while legitimate /spa-b succeeds!
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${SPA_BASE}/spa-a`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'spa-b', pageUrl: `${SPA_BASE}/spa-b`, urls: spaStateB.faviconUrls, cacheOnly: false, scopeEpoch: spaStateB.iconScopeEpoch, windowId: spaTab.id, docSeq: spaStateB.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['spa-b']?.state === 'favicon' && r['spa-b']?.pixel?.[2] === 255;
      });
      // Same-document pushState('/spa-c') that keeps the SAME <link rel="icon"> still works cleanly!
      await spaWc.executeJavaScript(`history.pushState({}, '', '/spa-c'); void 0`);
      let spaStateC = null;
      await until(async () => {
        const st = await cmd('get_state');
        const t = st.tabs.find((x) => x.id === spaTab.id);
        if (t && t.url === `${SPA_BASE}/spa-c` && t.iconDocSeq > spaStateB.iconDocSeq && t.faviconUrls?.some((u) => u.endsWith('/race-fast-blue.svg'))) {
          spaStateC = t;
          return true;
        }
        return false;
      });
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'spa-c', pageUrl: `${SPA_BASE}/spa-c`, urls: spaStateC.faviconUrls, cacheOnly: false, scopeEpoch: spaStateC.iconScopeEpoch, windowId: spaTab.id, docSeq: spaStateC.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['spa-c']?.state === 'favicon' && r['spa-c']?.pixel?.[2] === 255;
      });

      // 6b4. Theme-scoped race regression: iconAsset starts BEFORE rememberVariants arrives BEFORE commit!
      const raceThemedPage = `${FIXTURE_BASE}/themed-race`;
      const pendingThemed = await assets.iconAsset({
        url: `${FIXTURE_BASE}/dark-theme.svg`,
        pageUrl: raceThemedPage,
        dark: true,
        purpose: 'tab',
      });
      assert.ok(pendingThemed?.candidates?.[0]?.commitToken);
      // Variants arrive AFTER iconAsset started, BEFORE commit runs:
      assets.rememberVariants(raceThemedPage, [`${FIXTURE_BASE}/dark-theme.svg`], [`${FIXTURE_BASE}/dark-theme.svg`], 'dark');
      assert.equal((await assets.iconAsset({ action: 'commit', commitToken: pendingThemed.candidates[0].commitToken })).committed, true);
      // In dark mode: cached white icon is returned. In light mode: MUST return empty (placeholder), NEVER white!
      assert.equal((await assets.iconAsset({ pageUrl: raceThemedPage, dark: true, purpose: 'tab', cacheOnly: true })).candidates.length, 1);
      assert.deepEqual((await assets.iconAsset({ pageUrl: raceThemedPage, dark: false, purpose: 'tab', cacheOnly: true })).candidates, [], 'dark-only themed icon must NOT leak into light mode');

      // 6c. Renderer-side slow fetch started under Account A + switch to Account B mid-flight
      // (WITHOUT clearing the mounted row's urls prop!):
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      const acctAEpoch2 = assets.getIconAccountScopeEpoch();
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'slow-ui', pageUrl: `${FIXTURE_BASE}/race-ui`, urls: [`${FIXTURE_BASE}/race-slow-red.svg?delay=350&ui=1`], cacheOnly: false, scopeEpoch: acctAEpoch2 },
      ])}); void 0`);
      await wait(60);
      const hitsMidSlow = metrics.iconHits;
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      await wait(450);
      assert.equal(metrics.iconHits, hitsMidSlow, 'switching to Account B mid-flight must not start a duplicate fetch under Account B');
      assert.equal((await readRows())['slow-ui']?.state, 'default', 'late Account A renderer decode must never render under Account B');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/race-ui`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      // 7. Real preload logout WHILE old live candidates remain mounted:
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'logout-live', pageUrl: `${FIXTURE_BASE}/logout-live`, urls: [`${FIXTURE_BASE}/race-fast-blue.svg?lo=1`], cacheOnly: false },
        { id: 'logout-cache', pageUrl: `${FIXTURE_BASE}/xhs-red`, urls: [], cacheOnly: true },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['logout-live']?.state === 'favicon' && r['logout-cache']?.state === 'favicon';
      });
      const hitsBeforeLogout = metrics.iconHits;
      // Call through the ACTUAL preload bridge identify(executorId, baseUrl, "", "") while BOTH rows stay mounted!
      await js(`window.flopsCore.browser.identify('mac-probe', ${JSON.stringify(FIXTURE_BASE)}, '', '')`);
      await until(async () => {
        const r = await readRows();
        return r['logout-live']?.state === 'default' && r['logout-cache']?.state === 'default';
      });
      await wait(250);
      assert.equal(metrics.iconHits, hitsBeforeLogout, 'logout with retained candidates must issue ZERO HTTP requests');
      const signedOutLookup = await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/xhs-red`, dark: true, purpose: 'tab', cacheOnly: true });
      assert.deepEqual(signedOutLookup.candidates, [], 'signed-out state must not read previous account cache');

      // Verify zero plaintext hosts/paths/queries in Account A's index.json AND variants.json!
      const scopeA = accountScopeId({ serverBaseUrl: FIXTURE_BASE, userId: 'acct-a', accessToken: 'tok-acct-a' });
      const indexText = fs.readFileSync(path.join(profile, 'site-icon-cache', scopeA, 'index.json'), 'utf8');
      const variantsPathA = path.join(profile, 'site-icon-cache', scopeA, 'variants.json');
      const variantsText = fs.existsSync(variantsPathA) ? fs.readFileSync(variantsPathA, 'utf8') : '';
      assert.equal(indexText.includes('icon-fixture.test'), false, 'index.json must not contain plaintext host');
      assert.equal(indexText.includes('/xhs-red'), false, 'index.json must not contain plaintext path');
      assert.equal(variantsText.includes('icon-fixture.test'), false, 'variants.json must not contain plaintext host');
      assert.equal(variantsText.includes('/dark-theme.svg'), false, 'variants.json must not contain plaintext icon path');
      assert.equal(fs.existsSync(legacyFile), false, 'legacy global variants file must not exist');

      // Flush sync debounce and assert zero icon fields in sync payloads.
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await wait(900);
      console.log('PASS phase=browse-and-races');
    } else if (phase === 'real-pane-offline-restore') {
      // Mount the REAL CobrowserPane component with sleeping v1 tabs and uninstantiated v2 shared tabs!
      await shell.loadFile(path.join(bundleDir, 'restore.html'), { search: '?mode=pane' });
      await setTheme('dark');
      const backendReadbackFile = process.env.ICON_PROBE_BACKEND_TAB || '';
      const backendReadback = backendReadbackFile && fs.existsSync(backendReadbackFile)
        ? JSON.parse(fs.readFileSync(backendReadbackFile, 'utf8'))
        : null;
      const backendApexTab = backendReadback?.apexTab || { shared_tab_id: 'shared-redirect-1', generation: 1, canonical_revision: 2, canonical_url: REDIRECT_APEX, title: 'Redirected Real Title', instances: [] };
      const backendSpaNavTab = backendReadback?.spaNavTab || { shared_tab_id: 'shared-spanav-1', generation: 1, canonical_revision: 5, canonical_url: `${REDIRECT_WWW}/section-3#hash-final`, title: 'Latest Fresh Title', instances: [] };
      await js(`window.probeMountPane(${JSON.stringify({
        session: {
          device_id: 'mac-probe',
          server_base_url: FIXTURE_BASE,
          access_token: 'tok-acct-a-refreshed',
          user_id: 'acct-a',
        },
        windows: [
          { window_id: 'mac-probe:win-xhs1111111111111', executor_id: 'mac-probe', owner_conversation_id: 'icon-restore-probe', title: 'XHS', url: `${FIXTURE_BASE}/xhs-red`, created_at: 1, sort_key: 1 },
          { window_id: 'mac-probe:win-mon2222222222222', executor_id: 'mac-probe', owner_conversation_id: 'icon-restore-probe', title: 'Mono', url: `${FIXTURE_BASE}/dark-mono`, created_at: 2, sort_key: 2 },
          { window_id: 'mac-probe:win-rel3333333333333', executor_id: 'mac-probe', owner_conversation_id: 'icon-restore-probe', title: 'Reload', url: `${FIXTURE_BASE}/reloadable`, created_at: 3, sort_key: 3 },
          { window_id: 'mac-probe:win-gd44444444444444', executor_id: 'mac-probe', owner_conversation_id: 'icon-restore-probe', title: 'Good', url: `${FIXTURE_BASE}/good-then-bad`, created_at: 4, sort_key: 4 },
          { window_id: 'mac-probe:win-nv55555555555555', executor_id: 'mac-probe', owner_conversation_id: 'icon-restore-probe', title: 'Never', url: 'http://never-visited.invalid/page', created_at: 5, sort_key: 5 },
          { window_id: 'remote-pc:win-rm66666666666666', executor_id: 'remote-pc', owner_conversation_id: 'icon-restore-probe', title: 'PeerTab', url: `${FIXTURE_BASE}/xhs-red`, created_at: 6, sort_key: 6 },
        ],
        sharedTabs: [
          { shared_tab_id: 'shared-adaptive-1', generation: 1, canonical_revision: 1, canonical_url: `${FIXTURE_BASE}/adaptive`, title: 'Adaptive', instances: [] },
          { shared_tab_id: 'shared-themed-1', generation: 1, canonical_revision: 1, canonical_url: `${FIXTURE_BASE}/themed`, title: 'Themed', instances: [] },
          { shared_tab_id: 'shared-themed-race', generation: 1, canonical_revision: 1, canonical_url: `${FIXTURE_BASE}/themed-race`, title: 'ThemedRace', instances: [] },
          { shared_tab_id: 'shared-spa-c', generation: 1, canonical_revision: 1, canonical_url: `${SPA_BASE}/spa-c`, title: 'SpaC', instances: [] },
          { ...backendApexTab, shared_tab_id: 'shared-redirect-1', instances: [] },
          { ...backendSpaNavTab, shared_tab_id: 'shared-spanav-1', instances: [] },
          { shared_tab_id: 'shared-peer-only', generation: 1, canonical_revision: 1, canonical_url: `${FIXTURE_BASE}/peer-unloaded`, title: 'PeerShared', instances: [{ device_id: 'remote-pc' }] },
        ],
      })}); void 0`);

      const readPaneTabs = () => js(`(async () => {
        const out = {};
        for (const tab of document.querySelectorAll('[data-cobrowser-tab]')) {
          const id = tab.dataset.cobrowserTab;
          const host = tab.querySelector('.cobrowser-tab-site-icon');
          const wrap = tab.querySelector('.cobrowser-tab-site-image');
          const img = tab.querySelector('img');
          const label = tab.querySelector('.browser-tab-label')?.textContent || '';
          let pixel = null;
          let edgePixel = null;
          if (img && img.src) {
            try {
              await img.decode();
              const c = document.createElement('canvas'); c.width = c.height = 32;
              const x = c.getContext('2d'); x.drawImage(img, 0, 0, 32, 32);
              pixel = [...x.getImageData(16, 16, 1, 1).data];
              edgePixel = [...x.getImageData(8, 16, 1, 1).data];
            } catch {}
          }
          out[id] = {
            sleeping: tab.classList.contains('browser-tab--sleeping'),
            shared: tab.classList.contains('browser-tab--shared'),
            label,
            state: host?.dataset.iconState || '',
            backing: wrap?.dataset.iconBacking ?? null,
            url: img?.dataset.iconUrl || '',
            pixel,
            edgePixel,
          };
        }
        return out;
      })()`);

      const expectedRestoredIds = [
        'mac-probe:win-xhs1111111111111',
        'mac-probe:win-mon2222222222222',
        'mac-probe:win-rel3333333333333',
        'mac-probe:win-gd44444444444444',
        'shared-adaptive-1',
        'shared-themed-1',
        'shared-themed-race',
        'shared-spa-c',
        'shared-redirect-1',
        'shared-spanav-1',
      ];
      await until(async () => {
        const snap = await readPaneTabs();
        return expectedRestoredIds.every((id) => snap[id]?.state === 'favicon' && snap[id]?.pixel)
          && snap['mac-probe:win-nv55555555555555']?.state === 'default';
      });
      // Prove ZERO website/background tab WebContents were spawned (only shell + internal local UI views).
      const wcUrls = webContents.getAllWebContents().map((w) => w.getURL());
      const httpWebContents = wcUrls.filter((u) => /^https?:/i.test(u));
      assert.deepEqual(httpWebContents, [], `real CobrowserPane restore must spawn zero HTTP(S) WebContents, got: ${JSON.stringify(wcUrls)}`);
      assert.equal(metrics.pageHits, 0);
      assert.equal(metrics.iconHits, 0);

      const darkPane = await readPaneTabs();
      assert.equal(darkPane['mac-probe:win-xhs1111111111111'].sleeping, true);
      assert.equal(darkPane['mac-probe:win-xhs1111111111111'].backing, 'false', 'real pane dark tab keeps vivid red unbacked');
      assert.equal(darkPane['mac-probe:win-mon2222222222222'].backing, 'true', 'real pane dark tab backs black mono');
      assert.deepEqual(darkPane['mac-probe:win-rel3333333333333'].pixel, [0, 0, 255, 255], 'real pane restores updated v2 blue');
      assert.deepEqual(darkPane['mac-probe:win-gd44444444444444'].pixel, [0, 170, 0, 255], 'real pane keeps intact good green icon');
      assert.equal(darkPane['mac-probe:win-nv55555555555555'].state, 'default');
      assert.equal(darkPane['remote-pc:win-rm66666666666666'].state, 'default', 'remote peer v1 tab must not render local cached icon or issue fetch');
      assert.equal(darkPane['shared-peer-only'].state, '', 'unloaded peer-only shared tab renders static Globe without mounting CobrowserTabIcon');
      assert.equal(darkPane['shared-peer-only'].pixel, null);
      assert.equal(darkPane['shared-adaptive-1'].shared, true);
      assert.deepEqual(darkPane['shared-adaptive-1'].pixel, [255, 255, 255, 255], 'shared tab restores adaptive SVG white in dark');
      assert.equal(darkPane['shared-themed-1'].shared, true);
      assert.equal(darkPane['shared-themed-1'].state, 'favicon');
      assert.equal(darkPane['shared-redirect-1'].shared, true);
      assert.equal(darkPane['shared-redirect-1'].label, 'Redirected Real Title', 'shared tab restores published title read back from backend store immediately on restart');
      assert.equal(darkPane['shared-redirect-1'].state, 'favicon', 'redirected shared tab restores cached icon via canonical URL alias');
      assert.equal(darkPane['shared-redirect-1'].backing, 'false', 'redirected vivid red icon stays unbacked in dark mode');
      assert.ok(darkPane['shared-redirect-1'].edgePixel?.[0] > 230 && darkPane['shared-redirect-1'].edgePixel?.[2] < 100, `redirected apex tab must keep red landing icon, not hash/section blue: ${JSON.stringify(darkPane['shared-redirect-1'].edgePixel)}`);
      assert.equal(darkPane['shared-spanav-1'].shared, true);
      assert.equal(darkPane['shared-spanav-1'].label, 'Latest Fresh Title', 'converged path+hash shared tab restores Latest Fresh Title (not Stale Delayed Title) from backend store');
      assert.deepEqual(darkPane['shared-spanav-1'].pixel, [0, 0, 255, 255], 'converged path+hash shared tab restores its own blue icon');
      assert.equal(darkPane['mac-probe:win-xhs1111111111111'].label, 'XHS', 'v1 sleeping tab restores authoritative title immediately on restart');

      // Switch theme dark -> light inside real CobrowserPane with ZERO network requests.
      await setTheme('light');
      try {
        await until(async () => {
          const s = await readPaneTabs();
          return s['shared-themed-1']?.state === 'default'
            && s['shared-themed-1']?.pixel === null
            && s['shared-themed-race']?.state === 'default'
            && s['shared-themed-race']?.pixel === null
            && s['shared-adaptive-1']?.pixel?.[0] === 0 && s['shared-adaptive-1']?.pixel?.[2] === 0
            && s['shared-spa-c']?.pixel?.[2] === 255
            && s['mac-probe:win-mon2222222222222']?.backing === 'false';
        }, 5000);
      } catch (e) {
        console.error('LIGHT SNAP DEBUG:', JSON.stringify(await readPaneTabs()));
        throw e;
      }
      assert.equal(metrics.pageHits, 0);
      assert.equal(metrics.iconHits, 0);

      // Live account switch (acct-a -> acct-b) inside real CobrowserPane: same tab URLs must immediately clear!
      await js(`window.probeSetSession({
        device_id: 'mac-probe',
        server_base_url: ${JSON.stringify(FIXTURE_BASE)},
        access_token: 'tok-acct-b',
        user_id: 'acct-b',
      }); void 0`);
      await until(async () => {
        const s = await readPaneTabs();
        return expectedRestoredIds.every((id) => s[id]?.state === 'default');
      });
      assert.equal(metrics.pageHits, 0);
      assert.equal(metrics.iconHits, 0);

      // Live logout (empty device_id, server_base_url, access_token, user_id) inside real CobrowserPane:
      // CobrowserPane must still call identify("", "", "", "") so main enters signed-out scope!
      await js(`window.probeSetSession({ device_id: '', server_base_url: '', access_token: '', user_id: '' }); void 0`);
      await until(() => assets.getIconAccountScope() === 'signed-out');
      const unexpectedFetches = await js('window.__unexpectedFetchUrls || []');
      assert.deepEqual(unexpectedFetches, []);
      assert.deepEqual(webContents.getAllWebContents().map((w) => w.getURL()).filter((u) => /^https?:/i.test(u)), []);
      assert.equal(metrics.pageHits, 0);
      assert.equal(metrics.iconHits, 0);
      console.log('PASS phase=real-pane-offline-restore', JSON.stringify({
        tabsChecked: Object.keys(darkPane).length,
        wcUrls,
        scopeAfterLogout: assets.getIconAccountScope(),
      }));
    }

    stopBackendBridge();
    fs.writeFileSync(metricsFile, JSON.stringify(metrics, null, 2));
    browser.destroyAll();
    shell.destroy();
    app.exit(0);
  } catch (err) {
    stopBackendBridge();
    console.error('WORKER FAIL', phase, err);
    try { fs.writeFileSync(metricsFile, JSON.stringify({ ...metrics, error: String(err) }, null, 2)); } catch {}
    try { browser.destroyAll(); } catch {}
    try { shell.destroy(); } catch {}
    app.exit(1);
  }
}

async function controller() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-probe-icon-restore-'));
  const bundleDir = path.join(profile, '_bundle');
  fs.mkdirSync(bundleDir, { recursive: true });

  const webpack = require('webpack');
  const config = require('../config/webpack.config');
  await new Promise((resolve, reject) => {
    webpack({
      ...config,
      mode: 'development',
      entry: path.join(__dirname, 'fixtures/icon-restore.jsx'),
      plugins: [],
      output: { path: bundleDir, filename: 'restore.js' },
    }, (err, stats) => (err || stats.hasErrors() ? reject(err || new Error(stats.toString())) : resolve()));
  });
  fs.writeFileSync(
    path.join(bundleDir, 'restore.html'),
    '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="restore.js"></script>',
  );

  const electronBin = path.join(root, 'node_modules/.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');

  const backendTabFile = path.join(profile, 'backend-redirect-tab.json');

  const runPhase = (phase) => new Promise((resolve, reject) => {
    const metricsFile = path.join(profile, `metrics-${phase}.json`);
    const child = spawn(electronBin, [
      __filename,
      `--user-data-dir=${profile}`,
      '--disable-gpu',
      '--no-sandbox',
    ], {
      stdio: 'inherit',
      env: {
        ...process.env,
        ICON_PROBE_PROFILE: profile,
        ICON_PROBE_PHASE: phase,
        ICON_PROBE_BUNDLE: bundleDir,
        ICON_PROBE_METRICS: metricsFile,
        ICON_PROBE_BACKEND_TAB: backendTabFile,
      },
    });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(`${phase} exited with ${code}`));
      else resolve(JSON.parse(fs.readFileSync(metricsFile, 'utf8')));
    });
  });

  try {
    const m1 = await runPhase('browse-and-races');
    assert.ok(m1.iconHits > 0, 'browse phase fetched live icons');
    for (const raw of m1.syncPayloads) {
      assert.equal(raw.includes('favicon'), false, 'sync payload must never contain favicon fields');
      assert.equal(raw.includes('data:image'), false, 'sync payload must never contain icon data');
    }
    assert.ok(fs.existsSync(backendTabFile), 'live backend cobrowser_store read-back file must have been written');

    const m2 = await runPhase('real-pane-offline-restore');
    assert.equal(m2.pageHits, 0, 'real CobrowserPane offline restore must NOT load background pages');
    assert.equal(m2.iconHits, 0, 'real CobrowserPane offline restore must NOT fetch website icons');

    console.log('ALL PHASES PASSED:', JSON.stringify({
      browseAndRaces: { pageHits: m1.pageHits, iconHits: m1.iconHits, syncCount: m1.syncPayloads.length },
      realPaneOfflineRestore: { pageHits: m2.pageHits, iconHits: m2.iconHits },
    }));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

(process.versions.electron ? worker() : controller()).catch((err) => {
  console.error(err);
  process.exit(1);
});
