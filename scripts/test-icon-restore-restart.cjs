'use strict';
// Silent multi-process isolated Electron verification:
//   node scripts/test-icon-restore-restart.cjs
// Uses in-process Electron session protocol interception (no external network, no
// loopback port binding required) across three separate Electron processes:
//   1. Browse & cache live pages (vivid red transparent badge, dark mono, dark maroon,
//      theme-scoped media links, adaptive SVG, and reload-updated icon).
//   2. Restart under the same account (with refreshed token): restore shadow/shared tabs
//      via cacheOnly=true with ZERO HTTP requests, verify dark-mode backing & theme switch.
//   3. Restart under a different account: verify strict cross-account isolation & ZERO requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const FIXTURE_BASE = 'http://icon-fixture.test';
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
  const metrics = { phase, pageHits: 0, iconHits: 0, syncPayloads: [] };

  // Intercept businessFetch in-process so sync payloads are inspected without network sockets.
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
  ses.protocol.handle('http', (request) => {
    const u = new URL(request.url);
    if (u.hostname !== 'icon-fixture.test') {
      metrics.iconHits += 1;
      return new Response('unexpected host', { status: 404 });
    }
    if (u.pathname === '/favicon.ico') {
      return new Response('', { status: 404 });
    }
    if (u.pathname.endsWith('.svg')) {
      metrics.iconHits += 1;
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
      return new Response('', { status: 404 });
    }
    metrics.pageHits += 1;
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
    if (u.pathname === '/themed') {
      return new Response('<title>Themed</title><link rel="icon" media="(prefers-color-scheme: light)" href="/light-theme.svg"><link rel="icon" media="(prefers-color-scheme: dark)" href="/dark-theme.svg">', { status: 200, headers });
    }
    const name = u.pathname.slice(1) || 'index';
    return new Response(`<title>${name}</title><link rel="icon" href="/${name}.svg">`, { status: 200, headers });
  });

  const browser = require('../main/browserView');
  const cid = 'icon-restore-probe';
  const cmd = (c, a = {}) => browser.execCommand(c, a, { origin: 'user', conversationId: cid });

  const shell = new BrowserWindow({
    show: false,
    width: 720,
    height: 480,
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

  const js = (code) => shell.webContents.executeJavaScript(code);
  const setTheme = async (theme) => {
    nativeTheme.themeSource = theme;
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; void 0`);
    await wait(120);
  };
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
        pixel,
      };
    }
    return out;
  })()`);

  try {
    await shell.loadFile(path.join(bundleDir, 'restore.html'));

    if (phase === 'browse') {
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a',
        userId: 'acct-a',
      });
      await setTheme('dark');

      const pages = [
        ['xhs-red', `${FIXTURE_BASE}/xhs-red`],
        ['dark-mono', `${FIXTURE_BASE}/dark-mono`],
        ['dark-maroon', `${FIXTURE_BASE}/dark-maroon`],
        ['themed', `${FIXTURE_BASE}/themed`],
        ['adaptive', `${FIXTURE_BASE}/adaptive`],
        ['reloadable', `${FIXTURE_BASE}/reloadable`],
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
      assert.equal(snap1['xhs-red'].backing, 'false', 'vivid transparent red badge must NOT get white backing in dark mode');
      assert.equal(snap1['dark-mono'].backing, 'true', 'dark monochrome mark MUST keep light backing in dark mode');
      assert.equal(snap1['dark-maroon'].backing, 'true', 'very dark low-contrast maroon MUST keep light backing in dark mode');
      assert.equal(snap1['themed'].url, `${FIXTURE_BASE}/dark-theme.svg`, 'themed page loads dark variant in dark mode');
      assert.deepEqual(snap1['adaptive'].pixel, [255, 255, 255, 255], 'adaptive SVG renders white in dark mode');
      assert.deepEqual(snap1['reloadable'].pixel, [255, 0, 0, 255], 'reloadable starts as v1 red');

      // Update server icon for /reloadable to v2 (blue) and reload live tab.
      reloadVersion = 2;
      const reloadWc = webContents.getAllWebContents().find((w) => w.getURL() === `${FIXTURE_BASE}/reloadable`);
      assert.ok(reloadWc);
      reloadWc.reload();
      await until(async () => {
        await publishLive();
        const s = await readRows();
        return s['reloadable']?.pixel && s['reloadable'].pixel[2] === 255 && s['reloadable'].pixel[0] === 0;
      });
      // Let sync debounce flush to confirm sync payloads never include icon data.
      await wait(950);
      console.log('PASS phase=browse', JSON.stringify(snap1));
    } else if (phase === 'restore-same-account') {
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-a-refreshed',
        userId: 'acct-a',
      });
      await setTheme('dark');

      const shadowRows = [
        { id: 'xhs-red', pageUrl: `${FIXTURE_BASE}/xhs-red`, urls: [], cacheOnly: true },
        { id: 'dark-mono', pageUrl: `${FIXTURE_BASE}/dark-mono`, urls: [], cacheOnly: true },
        { id: 'dark-maroon', pageUrl: `${FIXTURE_BASE}/dark-maroon`, urls: [], cacheOnly: true },
        { id: 'themed', pageUrl: `${FIXTURE_BASE}/themed`, urls: [], cacheOnly: true },
        { id: 'adaptive', pageUrl: `${FIXTURE_BASE}/adaptive`, urls: [], cacheOnly: true },
        { id: 'reloadable', pageUrl: `${FIXTURE_BASE}/reloadable`, urls: [], cacheOnly: true },
        { id: 'never-visited', pageUrl: 'http://never-visited.invalid/page', urls: [], cacheOnly: true },
      ];
      await js(`window.probeSetRows(${JSON.stringify(shadowRows)}); void 0`);

      await until(async () => {
        const s = await readRows();
        return ['xhs-red', 'dark-mono', 'dark-maroon', 'themed', 'adaptive', 'reloadable']
          .every((id) => s[id]?.state === 'favicon' && s[id]?.pixel)
          && s['never-visited']?.state === 'default';
      });
      const darkSnap = await readRows();
      assert.equal(darkSnap['xhs-red'].backing, 'false', 'restored vivid red stays unbacked in dark mode');
      assert.equal(darkSnap['dark-mono'].backing, 'true', 'restored black mono keeps backing in dark mode');
      assert.equal(darkSnap['dark-maroon'].backing, 'true', 'restored dark maroon keeps backing in dark mode');
      assert.equal(darkSnap['themed'].url, `${FIXTURE_BASE}/dark-theme.svg`);
      assert.deepEqual(darkSnap['adaptive'].pixel, [255, 255, 255, 255]);
      assert.deepEqual(darkSnap['reloadable'].pixel, [0, 0, 255, 255], 'restored reloadable uses updated v2 blue, not stale v1 red');
      assert.equal(darkSnap['never-visited'].state, 'default');

      // Switch to light mode with ZERO network requests.
      await setTheme('light');
      await until(async () => {
        const s = await readRows();
        return s['themed']?.state === 'default'
          && s['adaptive']?.pixel?.[0] === 0 && s['adaptive']?.pixel?.[1] === 0 && s['adaptive']?.pixel?.[2] === 0
          && s['dark-mono']?.backing === 'false';
      });
      const lightSnap = await readRows();
      assert.equal(lightSnap['xhs-red'].state, 'favicon');
      assert.equal(lightSnap['dark-mono'].backing, 'false');
      assert.equal(lightSnap['themed'].state, 'default', 'unmatched theme-scoped icon expires on theme switch without fetching');
      assert.deepEqual(lightSnap['adaptive'].pixel, [0, 0, 0, 255], 'adaptive SVG switches to black in light mode from disk cache');
      console.log('PASS phase=restore-same-account', JSON.stringify({ darkSnap, lightSnap }));
    } else if (phase === 'restore-other-account') {
      await cmd('env.identify', {
        executorId: 'mac-probe',
        serverBaseUrl: FIXTURE_BASE,
        accessToken: 'tok-acct-b',
        userId: 'acct-b',
      });
      await setTheme('dark');
      await js(`window.probeSetRows(${JSON.stringify([
        { id: 'xhs-red', pageUrl: `${FIXTURE_BASE}/xhs-red`, urls: [], cacheOnly: true },
        { id: 'dark-mono', pageUrl: `${FIXTURE_BASE}/dark-mono`, urls: [], cacheOnly: true },
      ])}); void 0`);
      await wait(400);
      const otherSnap = await readRows();
      assert.equal(otherSnap['xhs-red'].state, 'default', 'account B must not read account A cached icons');
      assert.equal(otherSnap['dark-mono'].state, 'default', 'account B must not read account A cached icons');
      console.log('PASS phase=restore-other-account', JSON.stringify(otherSnap));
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
    const m1 = await runPhase('browse');
    assert.ok(m1.iconHits > 0, 'browse phase fetched live icons');
    for (const raw of m1.syncPayloads) {
      assert.equal(raw.includes('favicon'), false, 'sync payload must never contain favicon fields');
      assert.equal(raw.includes('data:image'), false, 'sync payload must never contain icon data');
    }

    const m2 = await runPhase('restore-same-account');
    assert.equal(m2.pageHits, 0, 'restart restore must NOT load background pages');
    assert.equal(m2.iconHits, 0, 'restart restore must NOT fetch website icons over network');

    const m3 = await runPhase('restore-other-account');
    assert.equal(m3.pageHits, 0, 'other-account restore must NOT load background pages');
    assert.equal(m3.iconHits, 0, 'other-account restore must NOT fetch website icons over network');

    console.log('ALL PHASES PASSED:', JSON.stringify({
      browse: { pageHits: m1.pageHits, iconHits: m1.iconHits, syncCount: m1.syncPayloads.length },
      restoreSameAccount: { pageHits: m2.pageHits, iconHits: m2.iconHits },
      restoreOtherAccount: { pageHits: m3.pageHits, iconHits: m3.iconHits },
    }));
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

(process.versions.electron ? worker() : controller()).catch((err) => {
  console.error(err);
  process.exit(1);
});
