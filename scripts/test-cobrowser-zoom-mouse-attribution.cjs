// Isolated headless regression for:
// 1) CoBrowser agent mouse coordinate attribution across page zoom & device emulation,
//    preserving immediate human takeover abort and strict out-of-bounds errors.
// 2) Zero-jump zoom retention across initial load, reload, same-origin, cross-host,
//    302 redirects, popups, and tab isolation (normal vs device emulation).
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const rawProfile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(rawProfile && (rawProfile.startsWith('/tmp/flops-probe-') || /[\\/]flops-probe-/.test(rawProfile)));
const profile = path.resolve(rawProfile);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const browser = require('../main/browserView');
const settings = require('../main/settings');
const convId = 'zoom-mouse-attribution-probe';
const user = { origin: 'user', conversationId: convId };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let shell;
let server;
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('timeout'); app.exit(2); }, 90000).unref();

app.whenReady().then(async () => {
  server = http.createServer((req, res) => {
    const port = server.address().port;
    if (req.url === '/redir') {
      res.writeHead(302, { Location: `http://localhost:${port}/landed` });
      res.end();
      return;
    }
    const mobile = req.url.includes('mobile');
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><html><head><meta charset="utf-8">${mobile ? '<meta name="viewport" content="width=device-width, initial-scale=1">' : ''}<script>
      window.__z = [];
      const rec = (at) => window.__z.push({ at, iw: innerWidth, ih: innerHeight, dpr: +devicePixelRatio.toFixed(3) });
      rec('head');
      window.addEventListener('resize', () => rec('resize'));
      document.addEventListener('DOMContentLoaded', () => rec('dcl'));
      window.addEventListener('load', () => rec('load'));
      requestAnimationFrame(() => rec('raf1'));
    </script><style>
      html,body{margin:0;padding:0;height:2400px;width:2400px;background:#fff}
      #btn{position:fixed;left:80px;top:70px;width:110px;height:40px}
      #hover-btn{position:fixed;left:80px;top:140px;width:110px;height:40px}
      #drag-zone{position:fixed;left:80px;top:210px;width:220px;height:90px;background:#eef}
      #popup-btn{position:fixed;left:220px;top:70px;width:90px;height:40px}
    </style></head><body>
      <button id="btn" onclick="window.__clicks=(window.__clicks||0)+1">Click</button>
      <button id="hover-btn" onmouseover="window.__hovers=(window.__hovers||0)+1">Hover</button>
      <button id="popup-btn" onclick="window.open('http://localhost:${port}/popup-page','_blank')">Popup</button>
      <div id="drag-zone">Drag</div>
      <script>
        window.__clicks = 0; window.__hovers = 0; window.__wheels = 0; window.__drags = [];
        window.addEventListener('wheel', (e) => { window.__wheels += 1; window.__lastWheel = { cx: e.clientX, cy: e.clientY, dy: e.deltaY }; }, { passive: true });
        let dragging = false, start = null;
        const dz = document.getElementById('drag-zone');
        dz.addEventListener('mousedown', (e) => { dragging = true; start = { x: e.clientX, y: e.clientY }; });
        window.addEventListener('mouseup', (e) => {
          if (dragging && start) window.__drags.push({ dx: Math.round(e.clientX - start.x), dy: Math.round(e.clientY - start.y) });
          dragging = false; start = null;
        });
      </script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, '0.0.0.0', r));
  const port = server.address().port;
  const u1 = `http://127.0.0.1:${port}`;
  const u2 = `http://localhost:${port}`;

  shell = new BrowserWindow({
    show: false, x: -12000, y: 0, width: 900, height: 700,
    frame: false, hasShadow: false, focusable: false, skipTaskbar: true,
    ...(process.platform === 'darwin' ? { opacity: 0, hiddenInMissionControl: true } : {}),
    webPreferences: { backgroundThrottling: false },
  });
  shell.setIgnoreMouseEvents(true);
  await shell.loadURL('about:blank');
  shell.showInactive();
  shell.setPosition(-12000, 0);

  const zoomBroadcasts = [];
  const origSend = shell.webContents.send.bind(shell.webContents);
  shell.webContents.send = (ch, payload) => {
    if (ch === 'browser:zoom') zoomBroadcasts.push(payload);
    return origSend(ch, payload);
  };

  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, '..') });
  await cmd('view.setBounds', { x: 0, y: 0, width: 800, height: 600 });
  await cmd('view.setVisible', { visible: true });

  // ── Part 1: Click / Hover / Coordinate Wheel / Drag across 100% and non-100% zoom ──
  const nav = await cmd('navigate', { new_tab: true, url: `${u1}/main` }, user);
  assert.equal(nav.ok, true);
  const tabId = nav.window_id || nav.id;
  const wc = webContents.getAllWebContents().find((w) => w.getURL() === `${u1}/main`);
  assert.ok(wc);
  wc.setBackgroundThrottling(false);

  for (const zoom of [1.0, 0.75, 0.8, 1.25, 1.5]) {
    await cmd('view.setZoom', { zoom }, user);
    await wait(80);
    await wc.executeJavaScript('window.__clicks=0;window.__hovers=0;window.__wheels=0;window.__drags=[];window.scrollTo(0,0);');
    const qBtn = await cmd('query', { window_id: tabId, selector: '#btn' }, agent);
    const clickRes = await cmd('click', { window_id: tabId, ref: qBtn.elements[0].ref }, agent);
    assert.equal(clickRes.ok, true, `click@${zoom} failed: ${JSON.stringify(clickRes)}`);
    assert.equal(await wc.executeJavaScript('window.__clicks'), 1, `DOM click missed@${zoom}`);

    const qHover = await cmd('query', { window_id: tabId, selector: '#hover-btn' }, agent);
    const hoverRes = await cmd('hover', { window_id: tabId, ref: qHover.elements[0].ref }, agent);
    assert.equal(hoverRes.ok, true, `hover@${zoom} failed: ${JSON.stringify(hoverRes)}`);
    assert.ok((await wc.executeJavaScript('window.__hovers')) >= 1, `DOM hover missed@${zoom}`);

    const wheelRes = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 180, y: 240, delta_x: 0, delta_y: 120 }, agent);
    assert.equal(wheelRes.ok, true, `wheel@${zoom} failed: ${JSON.stringify(wheelRes)}`);
    assert.ok((await wc.executeJavaScript('window.__wheels')) >= 1, `DOM wheel missed@${zoom}`);

    const dragRes = await cmd('drag', {
      window_id: tabId,
      path: [{ x: 110, y: 240 }, { x: 240, y: 260 }],
    }, agent);
    assert.equal(dragRes.ok, true, `drag@${zoom} failed: ${JSON.stringify(dragRes)}`);
    const drags = await wc.executeJavaScript('window.__drags');
    assert.equal(drags.length, 1, `DOM drag missed@${zoom}`);
    assert.ok(drags[0].dx >= 100, `drag dx mismatch@${zoom}: ${JSON.stringify(drags)}`);
  }
  console.log('PASS click/hover/coordinate-wheel/drag at 100%, 75%, 80%, 125%, 150% zoom');

  // ── Part 2: Out-of-bounds errors stay strict and independent (never misclassified) ──
  await cmd('view.setZoom', { zoom: 1.25 }, user); // viewport is 640x480 CSS px
  await wait(60);
  const oobWheel = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 700, y: 200, delta_x: 0, delta_y: 80 }, agent);
  assert.equal(oobWheel.ok, false);
  assert.match(oobWheel.error, /out of bounds/i);
  assert.equal(oobWheel.dispatch_status, 'not_dispatched');
  const negDrag = await cmd('drag', { window_id: tabId, path: [{ x: -5, y: 50 }, { x: 100, y: 50 }] }, agent);
  assert.equal(negDrag.ok, false);
  assert.match(negDrag.error, /out of bounds/i);
  assert.equal(negDrag.dispatch_status, 'not_dispatched');
  // Parking pointer at (900, 600) under 80% zoom then zooming to 125% must clamp start point without breaking valid click.
  await cmd('view.setZoom', { zoom: 0.8 }, user);
  await wait(60);
  const farWheel = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 900, y: 600, delta_x: 0, delta_y: 40 }, agent);
  assert.equal(farWheel.ok, true, JSON.stringify(farWheel));
  await cmd('view.setZoom', { zoom: 1.25 }, user);
  await wait(60);
  const qAfterZoomIn = await cmd('query', { window_id: tabId, selector: '#btn' }, agent);
  const clickAfterZoomIn = await cmd('click', { window_id: tabId, ref: qAfterZoomIn.elements[0].ref }, agent);
  assert.equal(clickAfterZoomIn.ok, true, `click after zoom-in clamp failed: ${JSON.stringify(clickAfterZoomIn)}`);
  console.log('PASS strict out-of-bounds error independence and post-zoom start clamping');

  // ── Part 3: Real human takeover MUST still abort immediately at 100%, 80%, and 125% ──
  for (const zoom of [1.0, 0.8, 1.25]) {
    await cmd('view.setZoom', { zoom }, user);
    await wait(60);
    // 3a) Human mouseMove at another coordinate during agent movement aborts immediately
    const movePromise = cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 320, y: 320, delta_x: 0, delta_y: 120 }, agent);
    await wait(45);
    wc.sendInputEvent({ type: 'mouseMove', x: 12, y: 12 });
    const moveAborted = await movePromise;
    assert.equal(moveAborted.ok, false, `human mouseMove@${zoom} must abort agent scroll`);
    assert.match(moveAborted.error, /user took control/i, JSON.stringify(moveAborted));

    // 3b) Human mouseDown during agent click movement aborts immediately without clicking target
    await wc.executeJavaScript('window.__clicks=0;');
    const qBtn = await cmd('query', { window_id: tabId, selector: '#btn' }, agent);
    const clickPromise = cmd('click', { window_id: tabId, ref: qBtn.elements[0].ref }, agent);
    await wait(45);
    wc.sendInputEvent({ type: 'mouseDown', x: 20, y: 20, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: 20, y: 20, button: 'left', clickCount: 1 });
    const clickAborted = await clickPromise;
    assert.equal(clickAborted.ok, false, `human mouseDown@${zoom} must abort agent click`);
    assert.match(clickAborted.error, /user took control/i, JSON.stringify(clickAborted));
    assert.equal(await wc.executeJavaScript('window.__clicks'), 0, `aborted click@${zoom} must not fire target`);

    // 3c) Human keyDown during agent movement aborts immediately
    const keyPromise = cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 250, y: 250, delta_x: 0, delta_y: 100 }, agent);
    await wait(45);
    wc.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'Escape' });
    const keyAborted = await keyPromise;
    assert.equal(keyAborted.ok, false, `human keyDown@${zoom} must abort agent scroll`);
    assert.match(keyAborted.error, /user took control/i, JSON.stringify(keyAborted));
  }

  // 3d) Companion mouseEnter at exact agent DIP coordinate does NOT falsely abort,
  //     while a duplicate mouseMove at the same coordinate AFTER agent's single event IS caught!
  await cmd('view.setZoom', { zoom: 0.8 }, user);
  await wait(60);
  let injectedCompanion = false;
  const companionHook = (_e, input) => {
    if (!injectedCompanion && input.type === 'mouseMove') {
      injectedCompanion = true;
      wc.emit('before-mouse-event', {}, { type: 'mouseEnter', x: input.x, y: input.y });
    }
  };
  wc.on('before-mouse-event', companionHook);
  try {
    const res = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 220, y: 220, delta_x: 0, delta_y: 80 }, agent);
    assert.equal(res.ok, true, `companion mouseEnter must not falsely abort: ${JSON.stringify(res)}`);
  } finally {
    wc.removeListener('before-mouse-event', companionHook);
  }
  let injectedDup = false;
  const dupHook = (_e, input) => {
    if (!injectedDup && input.type === 'mouseMove') {
      injectedDup = true;
      wc.emit('before-mouse-event', {}, { type: 'mouseMove', x: input.x, y: input.y });
    }
  };
  wc.on('before-mouse-event', dupHook);
  try {
    const res = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 300, y: 260, delta_x: 0, delta_y: 80 }, agent);
    assert.equal(res.ok, false, 'duplicate mouseMove after single-use match must abort');
    assert.match(res.error, /user took control/i, JSON.stringify(res));
  } finally {
    wc.removeListener('before-mouse-event', dupHook);
  }
  console.log('PASS human takeover immediate abort (move/down/key/dup) & companion mouseEnter tolerance');

  // ── Part 4: Device emulation (real setDeviceEmulation scale=0.5 AND raw CDP metrics override) ──
  await cmd('view.setZoom', { zoom: 1.0 }, user);
  for (const [label, url] of [['mobile-meta', `${u1}/mobile-emu`], ['no-meta', `${u1}/desktop-emu`]]) {
    await cmd('navigate', { window_id: tabId, url }, user);
    await wait(60);
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
      width: 393, height: 852, deviceScaleFactor: 3, mobile: true, scale: 0.5,
    });
    await wait(80);
    await wc.executeJavaScript('window.__wheels=0;');
    const emuWheel = await cmd('scroll', { window_id: tabId, mode: 'coordinates', x: 160, y: 200, delta_x: 0, delta_y: 90 }, agent);
    assert.equal(emuWheel.ok, true, `device emulation (${label}) wheel failed: ${JSON.stringify(emuWheel)}`);
    assert.ok((await wc.executeJavaScript('window.__wheels')) >= 1);
    await wc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
    await wait(40);
  }
  console.log('PASS device emulation (mobile-meta & no-meta vvs<1) coordinate attribution');

  // ── Part 5: Zero-jump zoom retention on initial load, reload, same-origin, cross-host, 302, popup & tab isolation ──
  const baseDpr = await wc.executeJavaScript('devicePixelRatio');
  await cmd('view.setZoom', { zoom: 0.75 }, user);
  await wait(80);
  zoomBroadcasts.length = 0;

  const assertZeroJump = async (targetWc, label, expectedIw = 1067) => {
    await wait(90);
    const log = await targetWc.executeJavaScript('window.__z');
    const nowIw = await targetWc.executeJavaScript('innerWidth');
    assert.ok(Math.abs(targetWc.getZoomFactor() - 0.75) < 1e-4, `${label}: zoomFactor drifted to ${targetWc.getZoomFactor()}`);
    assert.ok(Math.abs(nowIw - expectedIw) <= 2, `${label}: final innerWidth=${nowIw}, expected ${expectedIw}`);
    const bad = log.filter((e) => Math.abs(e.iw - expectedIw) > 2);
    assert.equal(bad.length, 0, `${label}: zoom jumped during load/nav! log=${JSON.stringify(log)}`);
  };

  // Fresh tab created while cobrowserZoom = 0.75
  const freshNav = await cmd('navigate', { new_tab: true, url: `${u1}/z-init` }, user);
  assert.equal(freshNav.ok, true);
  const freshWc = webContents.getAllWebContents().find((w) => w.getURL() === `${u1}/z-init`);
  assert.ok(freshWc);
  await assertZeroJump(freshWc, 'initial-new-tab');

  for (let i = 0; i < 3; i += 1) {
    await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.reload(); });
    await assertZeroJump(freshWc, `reload-${i}`);
  }
  await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.loadURL(`${u1}/z-same-origin`); });
  await assertZeroJump(freshWc, 'same-origin-nav');
  await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.loadURL(`${u2}/z-cross-host`); });
  await assertZeroJump(freshWc, 'cross-host-nav');
  await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.loadURL(`${u1}/redir`); });
  await assertZeroJump(freshWc, '302-cross-host-redirect');

  // Popup opened from page keeps 0.75 from head onward (verify dpr=baseDpr*0.75 even if opened background, plus full layout after activation)
  const beforePopupIds = new Set(webContents.getAllWebContents().map((w) => w.id));
  await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.loadURL(`${u1}/z-opener`); });
  await freshWc.executeJavaScript('document.getElementById("popup-btn").click()', true);
  await wait(350);
  const popupWc = webContents.getAllWebContents().find((w) => !beforePopupIds.has(w.id) && w.getURL().includes('/popup-page'));
  assert.ok(popupWc, 'popup window created');
  assert.ok(Math.abs(popupWc.getZoomFactor() - 0.75) < 1e-4, `popup zoomFactor=${popupWc.getZoomFactor()}`);
  const popupLog = await popupWc.executeJavaScript('window.__z');
  const expectedPopupDpr = +(baseDpr * 0.75).toFixed(3);
  assert.ok(popupLog.length > 0 && popupLog.every((e) => Math.abs(e.dpr - expectedPopupDpr) <= 0.02),
    `popup zoom jumped during initial load: expected dpr=${expectedPopupDpr}, log=${JSON.stringify(popupLog)}`);
  const tabsAfterPopup = await cmd('tab.list', {}, user);
  const popupTab = (tabsAfterPopup.tabs || []).find((t) => String(t.url || '').includes('/popup-page'));
  if (popupTab) {
    await cmd('tab.activate', { id: popupTab.id }, user);
    await wait(80);
    assert.ok(Math.abs((await popupWc.executeJavaScript('innerWidth')) - 1067) <= 2, 'activated popup matches 75% layout width');
  }

  // Verify user zoom setting was NEVER reset and no spurious browser:zoom broadcasts fired during navigation/reload
  assert.equal((await cmd('view.getZoom', {}, user)).zoom, 0.75, 'user zoom setting must be preserved');
  assert.equal(settings.readWindowCloseSetting().cobrowserZoom, 0.75, 'persisted zoom must remain 0.75');
  assert.equal(zoomBroadcasts.length, 0, `navigation/reload must not emit spurious browser:zoom broadcasts: ${JSON.stringify(zoomBroadcasts)}`);

  // Verify isolated-mode tab isolation: setting zoomFactor=1 on another tab on the SAME origin does not clobber freshWc's 0.75
  await new Promise((r) => { freshWc.once('did-finish-load', r); freshWc.loadURL(`${u1}/z-iso-a`); });
  await new Promise((r) => { wc.once('did-finish-load', r); wc.loadURL(`${u1}/z-iso-b`); });
  wc.setZoomFactor(1.0);
  await wait(80);
  assert.ok(Math.abs(freshWc.getZoomFactor() - 0.75) < 1e-4, 'isolated tab A must keep 0.75 when tab B on same origin changes to 1.0');
  assert.ok(Math.abs((await freshWc.executeJavaScript('innerWidth')) - 1067) <= 2);

  console.log('PASS zero-jump zoom retention across initial/reload/same-origin/cross-host/302/popup and tab isolation');

  await cmd('group.destroy', {}, user);
  shell.destroy();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  app.exit(0);
}).catch(async (err) => {
  console.error(err);
  try { await cmd('group.destroy', {}, user); } catch (_) {}
  try { if (shell && !shell.isDestroyed()) shell.destroy(); } catch (_) {}
  try { if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); } } catch (_) {}
  app.exit(1);
});
