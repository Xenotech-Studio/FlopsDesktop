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
  const metrics = { phase, pageHits: 0, iconHits: 0, syncPayloads: [] };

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
        if (String(url).includes('/sync') && options.body) metrics.syncPayloads.push(String(options.body));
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
    if (u.hostname !== 'icon-fixture.test' && u.hostname !== 'spa-fixture.test') {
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

      // 6b2b. CRITICAL REGRESSION: Reused WebContents one-shot authorization lifecycle across A→B switch!
      //  (i)   Slow navigation started under Account A committing under Account B MUST stay revoked.
      //  (ii)  Old Account A page self-navigating via location.href, synthetic a.click(), location.reload(),
      //        or unsolicited window.open() after A→B switch MUST stay revoked (0 B cache pollution).
      //  (iii) Expired gesture grant (>1200ms) MUST NOT authorize a later page location.href.
      //  (iv)  Mid-flight Account A location.href hijacking an in-flight Account B navigate MUST stay revoked,
      //        and an in-flight Account B navigate interrupted by B→C switch MUST NOT authorize under C.
      //  (v)   Genuine Account B product navigate (preload IPC), product reload (preload IPC), normal
      //        in-site link click on an owned B tab, AND genuine physical user link activation (Enter)
      //        on a reused tab MUST cleanly re-authorize and persist icons for Account B.
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      const reusedTab = await cmd('tab.new', { url: `${FIXTURE_BASE}/xhs-red` });
      await until(async () => (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id)?.faviconUrls?.length > 0);
      // (i) Start a slow navigation under Account A, then switch to Account B BEFORE it commits!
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
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/slow-from-a`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'slow Account A navigation must not pollute Account B cache');

      // (ii-a) Old Account A page self-navigates via location.href WITHOUT any product IPC or user input!
      const reusedWcRevoked = webContents.getAllWebContents().find((w) => w.getURL().startsWith(`${FIXTURE_BASE}/slow-from-a`));
      assert.ok(reusedWcRevoked, 'revoked reused WebContents must be live');
      const hitsBeforeSelfRedirect = metrics.iconHits;
      await reusedWcRevoked.executeJavaScript(`location.href = ${JSON.stringify(`${FIXTURE_BASE}/a-self-redirect`)}; void 0`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-self-redirect`);
      await wait(250);
      const afterSelfRedirect = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterSelfRedirect?.faviconUrls || [], [], 'page-initiated location.href on revoked tab must NOT re-authorize under Account B');
      assert.equal(afterSelfRedirect?.iconScopeEpoch || 0, 0);
      assert.equal(metrics.iconHits, hitsBeforeSelfRedirect, 'page-initiated location.href on revoked tab must trigger zero icon fetches');
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/a-self-redirect`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, [], 'page-initiated location.href must not pollute Account B cache');

      // (ii-b) Synthetic JS a.click() and location.reload() on revoked tab MUST ALSO stay revoked!
      await reusedWcRevoked.executeJavaScript(`document.getElementById('site-link').click(); void 0`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/b-user-link`);
      await wait(250);
      const afterSyntheticClick = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterSyntheticClick?.faviconUrls || [], [], 'synthetic JS a.click() on revoked tab must NOT re-authorize');
      assert.equal(afterSyntheticClick?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/b-user-link`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);
      await reusedWcRevoked.executeJavaScript(`location.reload(); void 0`);
      await wait(250);
      const afterJsReload = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterJsReload?.faviconUrls || [], [], 'page JS location.reload() on revoked tab must NOT re-authorize');
      assert.equal(afterJsReload?.iconScopeEpoch || 0, 0);

      // (ii-c) Unsolicited window.open() from revoked Account A page MUST spawn a revoked popup!
      const tabsBeforePopup = new Set((await cmd('get_state')).tabs.map((x) => x.id));
      await reusedWcRevoked.executeJavaScript(`window.open(${JSON.stringify(`${FIXTURE_BASE}/a-unsolicited-popup`)}); void 0`);
      await until(() => webContents.getAllWebContents().some((w) => w.getURL() === `${FIXTURE_BASE}/a-unsolicited-popup`));
      await wait(250);
      const stateAfterPopup = await cmd('get_state');
      const popupTab = stateAfterPopup.tabs.find((x) => !tabsBeforePopup.has(x.id));
      assert.ok(popupTab, 'unsolicited popup tab was created');
      assert.deepEqual(popupTab.faviconUrls || [], [], 'unsolicited popup from revoked Account A page must stay revoked');
      assert.equal(popupTab.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/a-unsolicited-popup`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);
      await cmd('window.reap', { windowId: popupTab.id });

      // (iii) Expired physical gesture (>1200ms TTL) MUST NOT authorize a later page location.href!
      reusedWcRevoked.sendInputEvent({ type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 });
      reusedWcRevoked.sendInputEvent({ type: 'mouseUp', x: 5, y: 5, button: 'left', clickCount: 1 });
      await wait(1350);
      await reusedWcRevoked.executeJavaScript(`location.href = ${JSON.stringify(`${FIXTURE_BASE}/a-after-expired-gesture`)}; void 0`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-after-expired-gesture`);
      await wait(250);
      const afterExpiredGesture = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterExpiredGesture?.faviconUrls || [], [], 'expired gesture grant must not authorize later location.href');
      assert.equal(afterExpiredGesture?.iconScopeEpoch || 0, 0);

      // (iv-a) Mid-flight hijack: Account A's old document arms a timer that fires location.href
      //        WHILE Account B's slow product navigate is in flight (after one-shot grant consumption,
      //        before /slow-from-b commits) -> /a-midflight-hijack aborts /slow-from-b and MUST stay revoked!
      let slowBCommittedBeforeHijack = false;
      const trackHijackCommit = (_e, u) => { if (String(u).includes('/slow-from-b?delay=600')) slowBCommittedBeforeHijack = true; };
      reusedWcRevoked.on('did-navigate', trackHijackCommit);
      await reusedWcRevoked.executeJavaScript(`setTimeout(() => { location.href = ${JSON.stringify(`${FIXTURE_BASE}/a-midflight-hijack`)}; }, 120); void 0`);
      void js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, url: ${JSON.stringify(`${FIXTURE_BASE}/slow-from-b?delay=600`)} }, 'icon-restore-probe')`);
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-midflight-hijack`);
      await wait(250);
      reusedWcRevoked.removeListener('did-navigate', trackHijackCommit);
      assert.equal(slowBCommittedBeforeHijack, false, 'hijack timer must have fired mid-flight BEFORE /slow-from-b committed');
      const afterHijack = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
      assert.deepEqual(afterHijack?.faviconUrls || [], [], 'mid-flight location.href hijack after one-shot product grant consumption must stay revoked');
      assert.equal(afterHijack?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/a-midflight-hijack`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      // (iv-b) Account switch B→C while Account B's product navigate is in flight MUST NOT authorize under C!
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
      assert.deepEqual(afterBtoC?.faviconUrls || [], [], 'in-flight Account B product grant must be invalidated on B→C switch');
      assert.equal(afterBtoC?.iconScopeEpoch || 0, 0);
      assert.deepEqual((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/slow-from-b`, dark: true, purpose: 'tab', cacheOnly: true })).candidates, []);

      // Switch back to Account B for legitimate re-authorization flows!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });

      // (v-a) Genuine Account B product reload IPC on revoked tab MUST re-authorize!
      const bEpoch = assets.getIconAccountScopeEpoch();
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, action: 'reload' }, 'icon-restore-probe')`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.iconScopeEpoch === bEpoch && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'));
      });

      // Revoke again via A→B so we test genuine physical user link activation (Enter) on a revoked tab!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await cmd('navigate', { window_id: reusedTab.id, url: `${FIXTURE_BASE}/a-self-redirect` });
      await until(() => reusedWcRevoked.getURL() === `${FIXTURE_BASE}/a-self-redirect`);
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      const bEpoch2 = assets.getIconAccountScopeEpoch();
      // (v-b) Genuine physical user click (before-mouse-event left click -> link navigation)
      //        on a revoked tab MUST re-authorize under Account B!
      //        (Contrast with (ii-b) where synthetic a.click() without physical input was rejected,
      //        and (iii) where an expired >1200ms physical click was rejected.)
      reusedWcRevoked.sendInputEvent({ type: 'mouseDown', x: 50, y: 50, button: 'left', clickCount: 1 });
      reusedWcRevoked.sendInputEvent({ type: 'mouseUp', x: 50, y: 50, button: 'left', clickCount: 1 });
      await reusedWcRevoked.executeJavaScript(`document.getElementById('site-link').click(); void 0`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.url === `${FIXTURE_BASE}/b-user-link` && t.iconScopeEpoch === bEpoch2 && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'));
      });

      // (v-b2) Genuine Account B product history Back IPC on a revoked tab MUST re-authorize!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      const bEpochBack = assets.getIconAccountScopeEpoch();
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, action: 'back' }, 'icon-restore-probe')`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.url !== `${FIXTURE_BASE}/b-user-link` && t.iconScopeEpoch === bEpochBack && t.faviconUrls?.length > 0;
      });

      // Revoke once more to verify genuine Account B product navigate IPC + normal in-site link click!
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      const bEpoch3 = assets.getIconAccountScopeEpoch();
      // (v-c) Account B navigates that SAME revoked reused WebContents via real preload IPC!
      await js(`window.flopsCore.browser.command('navigate', { window_id: ${JSON.stringify(reusedTab.id)}, url: ${JSON.stringify(`${FIXTURE_BASE}/b-reused-nav`)} }, 'icon-restore-probe')`);
      let reusedStateB = null;
      await until(async () => {
        const st = await cmd('get_state');
        const t = st.tabs.find((x) => x.id === reusedTab.id);
        if (t && t.url === `${FIXTURE_BASE}/b-reused-nav` && t.iconScopeEpoch === bEpoch3 && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'))) {
          reusedStateB = t;
          return true;
        }
        return false;
      });
      // Render and commit Account B's icon on the reused tab!
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'reused-b', pageUrl: `${FIXTURE_BASE}/b-reused-nav`, urls: reusedStateB.faviconUrls, cacheOnly: false, scopeEpoch: reusedStateB.iconScopeEpoch, windowId: reusedTab.id, docSeq: reusedStateB.iconDocSeq },
      ])}); void 0`);
      await until(async () => {
        const r = await readRows();
        return r['reused-b']?.state === 'favicon' && r['reused-b']?.pixel?.[2] === 255;
      });
      assert.equal((await assets.iconAsset({ pageUrl: `${FIXTURE_BASE}/b-reused-nav`, dark: true, purpose: 'tab', cacheOnly: true })).candidates.length, 1, 'reused WebContents new top-level doc under Account B must persist icon under Account B');
      // (v-d) Once owned by Account B, normal in-site navigation (link click / site nav) stays authorized cleanly!
      await reusedWcRevoked.executeJavaScript(`document.getElementById('in-site-link').click(); void 0`);
      await until(async () => {
        const t = (await cmd('get_state')).tabs.find((x) => x.id === reusedTab.id);
        return t && t.url === `${FIXTURE_BASE}/b-in-site-link` && t.iconScopeEpoch === bEpoch3 && t.faviconUrls?.some((u) => u.includes('/race-fast-blue.svg'));
      });
      // Clean up Account B's test entry so later Account B isolation checks stay clean.
      assets.clearPersistentIconCache({ scopeId: assets.getIconAccountScope() });
      await cmd('window.reap', { windowId: reusedTab.id });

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
            sleeping: tab.classList.contains('browser-tab--sleeping'),
            shared: tab.classList.contains('browser-tab--shared'),
            state: host?.dataset.iconState || '',
            backing: wrap?.dataset.iconBacking ?? null,
            url: img?.dataset.iconUrl || '',
            pixel,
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

    fs.writeFileSync(metricsFile, JSON.stringify(metrics, null, 2));
    browser.destroyAll();
    shell.destroy();
    app.exit(0);
  } catch (err) {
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
