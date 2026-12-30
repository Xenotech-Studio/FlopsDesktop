/**
 * Real Electron 45 Isolated Regression Test: CoBrowser Webpage `app-region: drag` Containment.
 *
 * Scope & Honesty Declaration:
 * - Empirically verified in real Electron 45 (with `ELECTRON_DEBUG_DRAGGABLE_REGIONS=true`
 *   capturing Electron's C++ `DraggableRegionDebugger::OnRegionsChanged` browser-process logs):
 *   1. Control (unguarded `WebContentsView` inside `titleBarStyle: 'hiddenInset'`):
 *      - Strict CSP (`style-src 'nonce-...'`) blocks page-world `<style>` overrides.
 *      - Author `-webkit-app-region: drag !important; app-region: drag !important;` (matching live
 *        public `chatgpt.com` CSS `.!draggable` / `.draggable`) causes Electron 45 C++ to compute a
 *        live native hit-test `SkRegion` (`bounds 0,0 ...x56`).
 *      - Confirms DOM `element.click()` fires regardless of `app-region: drag`, proving JS synthetic
 *        clicks CANNOT test native OS `NonClientHitTest`.
 *   2. Guarded real `main/browserView.js` ordinary CoBrowser tab:
 *      - Strict CSP + author `!important` -> computed `webkitAppRegion === 'none'`, 0 drag regions
 *        and 0 hit-test rects in Electron 45 C++.
 *      - Survives full cross-document navigation, reload, SPA `pushState` + dynamic `<header>`
 *        insertion, and live `WebContentsView` reparenting into a `hiddenInset` auxiliary window +
 *        navigation inside aux window + reclaim back to main window.
 *      - Both main host window and auxiliary host window retain their own titlebar drag regions
 *        (`bounds 0,0 900x28` / `bounds 0,0 820x36`).
 *   3. Guarded real `main/cobrowserPrivateEmbedded.js` private (incognito) tab:
 *      - Strict CSP + author `!important` -> computed `webkitAppRegion === 'none'`, 0 drag regions
 *        and 0 hit-test rects across initial load, navigation, and dynamic DOM insertion.
 * - Explicitly NOT executed here (requires visible desktop window / physical OS pointer input):
 *   OS-level macOS AppKit `ElectronNSWindow::sendEvent:` -> `FrameViewNonClientHitTest` physical
 *   mouse-click swallowing on a foreground window (cannot run without stealing user focus/cursor).
 *
 * Usage:
 *   node scripts/test-cobrowser-app-region-electron.cjs
 */
'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

if (!process.versions.electron) {
  const electronBin = path.join(ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
  const profileDir = `/tmp/flops-probe-app-region-${Date.now()}-${process.pid}`;
  const child = spawn(
    electronBin,
    ['--enable-logging', `--user-data-dir=${profileDir}`, __filename],
    {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_DEBUG_DRAGGABLE_REGIONS: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let combined = '';
  child.stdout.on('data', (chunk) => { combined += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { combined += chunk.toString('utf8'); });

  const killer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch {}
  }, 45000);
  killer.unref();

  child.on('close', () => {
    clearTimeout(killer);
    const metaLine = combined.split(/\r?\n/).find((l) => l.startsWith('APP_REGION_META:'));
    const passLine = combined.split(/\r?\n/).find((l) => l.startsWith('APP_REGION_CHILD_PASSED'));
    if (!metaLine || !passLine) {
      console.error('Child Electron test failed.\n--- OUTPUT ---\n' + combined);
      process.exit(1);
    }

    const meta = JSON.parse(metaLine.slice('APP_REGION_META:'.length));
    const regionEvents = [];
    const re = /\[draggable-regions\] webContents (\d+): update #(\d+).*?renderer sent (\d+) region\(s\) \((\d+) drag, (\d+) no-drag\); hit-test region computed in [^:]+: (\d+) rect\(s\), bounds (-?\d+),(-?\d+) (\d+)x(\d+)/g;
    let m;
    while ((m = re.exec(combined))) {
      regionEvents.push({
        wcId: Number(m[1]),
        update: Number(m[2]),
        total: Number(m[3]),
        drag: Number(m[4]),
        noDrag: Number(m[5]),
        rects: Number(m[6]),
        bounds: { x: Number(m[7]), y: Number(m[8]), w: Number(m[9]), h: Number(m[10]) },
      });
    }

    const forWc = (id) => regionEvents.filter((e) => e.wcId === id);

    // 1. Control unguarded WebContentsView MUST produce a live native hit-test drag region
    const ctrlEvents = forWc(meta.ctrlWcId);
    assert.ok(
      ctrlEvents.some((e) => e.drag > 0 && e.rects > 0 && e.bounds.h === 56),
      `Expected unguarded control wc ${meta.ctrlWcId} to emit 56px drag SkRegion, got: ${JSON.stringify(ctrlEvents)}`,
    );

    // 2. Host main window MUST keep its own 28px titlebar drag region intact
    const hostEvents = forWc(meta.hostWcId);
    assert.ok(
      hostEvents.some((e) => e.drag > 0 && e.rects > 0 && e.bounds.h === 28),
      `Expected main host wc ${meta.hostWcId} to keep 28px drag region, got: ${JSON.stringify(hostEvents)}`,
    );

    // 3. Auxiliary host window MUST keep its own 36px titlebar drag region intact
    const auxHostEvents = forWc(meta.auxHostWcId);
    assert.ok(
      auxHostEvents.some((e) => e.drag > 0 && e.rects > 0 && e.bounds.h === 36),
      `Expected aux host wc ${meta.auxHostWcId} to keep 36px drag region, got: ${JSON.stringify(auxHostEvents)}`,
    );

    // 4. Guarded ordinary CoBrowser tab (main + nav + reload + SPA + aux reparent) MUST have 0 drag rects
    const ordEvents = forWc(meta.ordinaryWcId);
    assert.equal(
      ordEvents.filter((e) => e.drag > 0 || e.rects > 0).length,
      0,
      `Guarded ordinary CoBrowser wc ${meta.ordinaryWcId} must never register drag regions, got: ${JSON.stringify(ordEvents)}`,
    );

    // 5. Guarded private CoBrowser tab MUST have 0 drag rects
    const privEvents = forWc(meta.privateWcId);
    assert.equal(
      privEvents.filter((e) => e.drag > 0 || e.rects > 0).length,
      0,
      `Guarded private CoBrowser wc ${meta.privateWcId} must never register drag regions, got: ${JSON.stringify(privEvents)}`,
    );

    console.log(JSON.stringify({
      ok: true,
      meta,
      verified: {
        controlDragEvents: ctrlEvents,
        mainHostDragEvents: hostEvents,
        auxHostDragEvents: auxHostEvents,
        ordinaryPageDragEvents: ordEvents,
        privatePageDragEvents: privEvents,
      },
    }, null, 2));
    process.exit(0);
  });
  return;
}

// ── Electron child process ──────────────────────────────────────────────────
const electron = require('electron');
const { app, BrowserWindow, WebContentsView, ipcMain, session } = electron;

const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile || !profile.startsWith('/tmp/flops-probe-')) {
  throw new Error('isolated --user-data-dir=/tmp/flops-probe-... is required');
}
app.setPath('userData', profile);
app.setPath('sessionData', profile);
if (process.platform === 'darwin' && app.dock) {
  try { app.dock.hide(); } catch {}
}

setTimeout(() => {
  console.error('CHILD_TIMEOUT');
  process.kill(process.pid, 'SIGKILL');
}, 30000).unref();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await wait(40);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

const bvFile = path.join(ROOT, 'main', 'browserView.js');
const bvMod = new Module(bvFile, module);
bvMod.filename = bvFile;
bvMod.paths = Module._nodeModulePaths(path.dirname(bvFile));
bvMod._compile(
  fs.readFileSync(bvFile, 'utf8') + '\nmodule.exports.__probe = { windows, convs };',
  bvFile,
);
const browserView = bvMod.exports;
const bvProbe = browserView.__probe;
const { createEmbeddedPrivateBrowser } = require(path.join(ROOT, 'main', 'cobrowserPrivateEmbedded.js'));

function startFixtureServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/main-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          html,body{margin:0;padding:0;background:#fff}
          #host-drag{height:28px;width:100%;-webkit-app-region:drag;background:#eee}
          #host-btn{position:absolute;top:4px;right:8px;height:20px;-webkit-app-region:no-drag}
        </style></head><body><div id="host-drag">Main Host Drag</div><button id="host-btn">Btn</button></body></html>`);
        return;
      }
      if (u.pathname === '/aux-host') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><style>
          html,body{margin:0;padding:0;background:#fff}
          #aux-drag{height:36px;width:100%;-webkit-app-region:drag;background:#eee}
        </style></head><body><div id="aux-drag">Aux Host Drag</div></body></html>`);
        return;
      }
      if (u.pathname.startsWith('/chatgpt-sim')) {
        const nonce = 'nonce-' + u.pathname.replace(/[^a-z0-9]/gi, '');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': `default-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`,
        });
        res.end(`<!doctype html><html><head>
          <style nonce="${nonce}">
            html,body{margin:0;padding:0}
            .\\!draggable{-webkit-app-region:drag!important;app-region:drag!important;-webkit-user-select:none!important;user-select:none!important}
            .\\!draggable button{-webkit-app-region:no-drag!important}
            .draggable{-webkit-app-region:drag;app-region:drag;-webkit-user-select:none;user-select:none}
            #page-header{height:56px;width:100%;display:flex;align-items:center;justify-content:space-between;background:#f5f5f5}
            #hdr-div{width:200px;height:40px;background:#ddd}
            #hdr-btn{width:100px;height:36px}
          </style>
        </head><body>
          <header id="page-header" class="!draggable">
            <div id="hdr-div" role="button">Header Div (${u.pathname})</div>
            <button id="hdr-btn" type="button">Btn</button>
          </header>
          <main id="main-content">Content ${u.pathname}</main>
          <script nonce="${nonce}">
            window.__domClicks = [];
            document.addEventListener('click', (e) => window.__domClicks.push(e.target.id), true);
            window.__mountDynamicHeader = () => {
              const el = document.createElement('div');
              el.id = 'dyn-header';
              el.className = '!draggable';
              el.textContent = 'Dynamic Header';
              document.body.appendChild(el);
              return getComputedStyle(el).webkitAppRegion;
            };
          </script>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

function hiddenInsetOpts(width, height) {
  return {
    width,
    height,
    show: false,
    ...(process.platform === 'darwin'
      ? { frame: true, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 12 } }
      : { frame: false }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  };
}

app.whenReady().then(async () => {
  const { srv, base } = await startFixtureServer();

  // ── 1. Control window: unguarded WebContentsView proves Electron 45 emits 56px drag SkRegion
  const ctrlWin = new BrowserWindow(hiddenInsetOpts(900, 650));
  const ctrlView = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  ctrlView.setBounds({ x: 0, y: 100, width: 900, height: 550 });
  ctrlView.setVisible(true);
  ctrlWin.contentView.addChildView(ctrlView);
  await Promise.all([
    ctrlWin.loadURL(`${base}/main-host`),
    ctrlView.webContents.loadURL(`${base}/chatgpt-sim-ctrl`),
  ]);
  await wait(300);

  // Confirm strict CSP blocks page-world <style> override, while DOM .click() bypasses native hit-test
  const ctrlCheck = await ctrlView.webContents.executeJavaScript(`(() => {
    let cspBlocked = false;
    document.addEventListener('securitypolicyviolation', () => { cspBlocked = true; }, { once: true });
    const s = document.createElement('style');
    s.textContent = '* { -webkit-app-region: initial !important; }';
    document.head.appendChild(s);
    document.getElementById('hdr-div').click();
    return new Promise((resolve) => setTimeout(() => resolve({
      cspBlocked,
      headerRegion: getComputedStyle(document.getElementById('page-header')).webkitAppRegion,
      divRegion: getComputedStyle(document.getElementById('hdr-div')).webkitAppRegion,
      domClicks: window.__domClicks,
    }), 80));
  })()`);
  assert.equal(ctrlCheck.cspBlocked, true, 'strict CSP must block page-world <style>');
  assert.equal(ctrlCheck.headerRegion, 'drag');
  assert.equal(ctrlCheck.divRegion, 'drag');
  assert.deepEqual(ctrlCheck.domClicks, ['hdr-div'], 'DOM .click() bypasses native hit-test');

  // ── 2. Real CoBrowser ordinary tab (main/browserView.js) + Aux window live reparenting
  // Note: under ELECTRON_DEBUG_DRAGGABLE_REGIONS=true on macOS, load host drag URLs
  // after attaching child WebContentsViews to avoid Electron's debug OverlayView hang.
  const mainWin = new BrowserWindow(hiddenInsetOpts(900, 700));
  const auxWin = new BrowserWindow(hiddenInsetOpts(820, 620));

  const auxPresentations = new Map();
  browserView.configure({
    app,
    appRoot: ROOT,
    getMainWindow: () => mainWin,
    getAuxPresentation: (wid) => auxPresentations.get(wid) || null,
    isAuxHosted: (wid) => auxPresentations.has(wid),
  });
  browserView.registerIpcHandlers(ipcMain);

  const cid = 'conv-app-region-test';
  await browserView.execCommand('view.setBounds', { x: 0, y: 100, width: 900, height: 600 }, { conversationId: cid });
  await browserView.execCommand('view.setVisible', { visible: true, owner: 'test', reason: 'test' }, { conversationId: cid });
  const created = await browserView.execCommand('tab.new', { url: `${base}/chatgpt-sim-1`, localOnly: true }, { conversationId: cid });
  const ordWinId = created.id || created.activeId;
  const ordWin = bvProbe.windows.get(ordWinId);
  assert.ok(ordWin, 'ordinary CoBrowser window must exist');

  await until(
    async () => (await ordWin.view.webContents.executeJavaScript('location.pathname').catch(() => '')) === '/chatgpt-sim-1',
    10000,
    'ordinary page initial load',
  );
  await wait(250);

  const readRegions = (wc) => wc.executeJavaScript(`({
    pathname: location.pathname,
    header: getComputedStyle(document.getElementById('page-header')).webkitAppRegion,
    div: getComputedStyle(document.getElementById('hdr-div')).webkitAppRegion,
    btn: getComputedStyle(document.getElementById('hdr-btn')).webkitAppRegion,
  })`);

  const ord1 = await readRegions(ordWin.view.webContents);
  assert.equal(ord1.header, 'none', 'ordinary tab header app-region must be reset to none');
  assert.equal(ord1.div, 'none', 'ordinary tab header child app-region must be reset to none');

  // Dynamic SPA mutation (history.pushState + newly inserted .!draggable node)
  const dynRegion = await ordWin.view.webContents.executeJavaScript(`(() => {
    history.pushState({}, '', '/chatgpt-sim-spa');
    return window.__mountDynamicHeader();
  })()`);
  assert.equal(dynRegion, 'none', 'dynamically mounted .!draggable node must also be none');

  // Full cross-document navigation
  await browserView.execCommand('navigate', { url: `${base}/chatgpt-sim-2` }, { conversationId: cid });
  await until(
    async () => (await ordWin.view.webContents.executeJavaScript('location.pathname').catch(() => '')) === '/chatgpt-sim-2',
    10000,
    'ordinary page navigation',
  );
  await wait(200);
  const ord2 = await readRegions(ordWin.view.webContents);
  assert.equal(ord2.header, 'none', 'navigated page header app-region must remain none');

  // Live reparenting into auxiliary hiddenInset window + navigation inside aux + reclaim back
  const wcIdBeforeAux = ordWin.view.webContents.id;
  auxPresentations.set(ordWinId, {
    hostWindow: auxWin,
    visible: true,
    presented: true,
    bounds: { x: 0, y: 96, width: 820, height: 524 },
  });
  browserView.applyBounds();
  await wait(250);
  assert.equal(ordWin.view.webContents.id, wcIdBeforeAux, 'live reparent must preserve wc.id');
  assert.equal((await readRegions(ordWin.view.webContents)).header, 'none', 'reparented live page must keep none');

  await ordWin.view.webContents.loadURL(`${base}/chatgpt-sim-3`);
  await wait(250);
  assert.equal((await readRegions(ordWin.view.webContents)).header, 'none', 'navigation inside aux window must keep none');

  // Reclaim back to main window, THEN load host drag bars (so Electron's debug OverlayView
  // does not race with addChildView during reparenting).
  auxPresentations.delete(ordWinId);
  browserView.applyBounds();
  await wait(200);
  assert.equal((await readRegions(ordWin.view.webContents)).header, 'none', 'reclaimed page must keep none');

  await Promise.all([
    mainWin.loadURL(`${base}/main-host`),
    auxWin.loadURL(`${base}/aux-host`),
  ]);
  await wait(250);
  const auxHostDrag = await auxWin.webContents.executeJavaScript(`getComputedStyle(document.getElementById('aux-drag')).webkitAppRegion`);
  const mainHostDrag = await mainWin.webContents.executeJavaScript(`getComputedStyle(document.getElementById('host-drag')).webkitAppRegion`);
  assert.equal(mainHostDrag, 'drag', 'main host titlebar drag must remain drag');
  assert.equal(auxHostDrag, 'drag', 'aux host titlebar drag must remain drag');

  // ── 3. Real CoBrowser private (incognito) tab (main/cobrowserPrivateEmbedded.js)
  let privateHandler = null;
  const mockIpc = {
    handle(channel, fn) {
      if (channel === 'cobrowserPrivate:embedded') privateHandler = fn;
    },
  };
  const privViews = [];
  const TrackingWebContentsView = class extends WebContentsView {
    constructor(opts) {
      super(opts);
      privViews.push(this);
    }
  };
  const privWin = new BrowserWindow(hiddenInsetOpts(900, 700));
  await privWin.loadURL('data:text/html,<body>priv-shell</body>');
  const privBrowser = createEmbeddedPrivateBrowser({
    electron: { app, WebContentsView: TrackingWebContentsView, session, ipcMain: mockIpc, dialog: { showMessageBox: async () => ({ response: 1 }) } },
    getHost: () => privWin,
    applyProxy: async () => {},
    presentationChanged: () => {},
    externalAppRequests: { enqueue: () => {} },
  });
  assert.ok(privBrowser && privateHandler, 'private browser IPC handler must register');

  const fakeEvent = { sender: privWin.webContents, senderFrame: privWin.webContents.mainFrame };
  const pCid = 'conv-private-app-region';
  const pOwner = 'owner-1';
  const bindRes = await privateHandler(fakeEvent, { conversationId: pCid, owner: pOwner, action: 'bind' });
  assert.equal(bindRes.ok, true);
  await privateHandler(fakeEvent, {
    conversationId: pCid,
    owner: pOwner,
    action: 'layout',
    sequence: 1,
    visible: true,
    pageVisible: true,
    bounds: { x: 0, y: 100, width: 900, height: 600 },
  });
  const newPriv = await privateHandler(fakeEvent, { conversationId: pCid, owner: pOwner, action: 'new' });
  assert.equal(newPriv.ok, true);
  assert.equal(privViews.length, 1);
  const privWc = privViews[0].webContents;

  await privateHandler(fakeEvent, { conversationId: pCid, owner: pOwner, action: 'navigate', url: `${base}/chatgpt-sim-priv1` });
  await until(
    async () => (await privWc.executeJavaScript('location.pathname').catch(() => '')) === '/chatgpt-sim-priv1',
    10000,
    'private page initial load',
  );
  await wait(250);
  const priv1 = await readRegions(privWc);
  assert.equal(priv1.header, 'none', 'private tab header app-region must be none');
  assert.equal(priv1.div, 'none', 'private tab child app-region must be none');

  const privDyn = await privWc.executeJavaScript(`window.__mountDynamicHeader()`);
  assert.equal(privDyn, 'none', 'private tab dynamically mounted .!draggable node must be none');

  await privateHandler(fakeEvent, { conversationId: pCid, owner: pOwner, action: 'navigate', url: `${base}/chatgpt-sim-priv2` });
  await until(
    async () => (await privWc.executeJavaScript('location.pathname').catch(() => '')) === '/chatgpt-sim-priv2',
    10000,
    'private page second navigation',
  );
  await wait(250);
  const priv2 = await readRegions(privWc);
  assert.equal(priv2.header, 'none', 'private tab navigated page header app-region must remain none');

  const meta = {
    ctrlWcId: ctrlView.webContents.id,
    hostWcId: mainWin.webContents.id,
    auxHostWcId: auxWin.webContents.id,
    ordinaryWcId: ordWin.view.webContents.id,
    privateWcId: privWc.id,
  };
  console.error('APP_REGION_META:' + JSON.stringify(meta));
  console.error('APP_REGION_CHILD_PASSED');

  srv.close();
  // Exit cleanly without triggering Electron 45's DraggableRegionDebugger teardown hang on hidden windows
  process.kill(process.pid, 'SIGKILL');
}).catch((err) => {
  console.error('CHILD_FATAL:', err);
  process.kill(process.pid, 'SIGKILL');
});
