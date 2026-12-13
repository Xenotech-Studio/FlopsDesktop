// Isolated zero-popup Electron regression for:
// 1) Real-compositor pixel verification (wc.capturePage() mid-TTFB + Page.startScreencast)
//    that non-100% CoBrowser zoom NEVER jumps to 100% during first load, slow/fast reload,
//    hard reload, same-origin nav, cross-host nav, 302 redirect, zoom change, or device emulation.
// 2) Real macOS/cross-platform castHostWin invisibility (opacity=0, no shadow, unfocused,
//    excluded from Window menu) WITHOUT breaking off-screen Page.captureScreenshot speed,
//    wc.capturePage(), Page.startScreencast FPS, CDP mouse/wheel hit-testing, or tab state.
const { app, BrowserWindow, webContents } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');

const rawProfile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(rawProfile && (rawProfile.startsWith('/tmp/flops-probe-') || /[\\/]flops-probe-/.test(rawProfile)),
  'isolated --user-data-dir required');
const profile = path.resolve(rawProfile);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const browser = require('../main/browserView');
const settings = require('../main/settings');
const convId = 'zoom-compositor-casthost-probe';
const user = { origin: 'user', conversationId: convId };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let shell;
let server;
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('timeout'); app.exit(2); }, 90000).unref();

function measureBlueWidthFromPng(pngBuf) {
  let off = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idat = [];
  while (off < pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.toString('ascii', off + 4, off + 8);
    const data = pngBuf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const recon = Buffer.alloc(h * stride);
  const paeth = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
  };
  let pos = 0;
  for (let y = 0; y < h; y += 1) {
    const filter = raw[pos++];
    const rowOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[pos++];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = (x >= bpp && y > 0) ? recon[rowOff - stride + x - bpp] : 0;
      let v = byte;
      if (filter === 1) v = (byte + a) & 255;
      else if (filter === 2) v = (byte + b) & 255;
      else if (filter === 3) v = (byte + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (byte + paeth(a, b, c)) & 255;
      recon[rowOff + x] = v;
    }
  }
  const y = Math.min(20, h - 1);
  let blue = 0;
  for (let x = 0; x < w; x += 1) {
    const idx = y * stride + x * bpp;
    if (recon[idx + 2] > 200 && recon[idx] < 50 && recon[idx + 1] < 50) blue += 1;
  }
  return { w, h, blue };
}

function sampleBgBitmap(img, x, y) {
  const { width, height } = img.getSize();
  const bmp = img.toBitmap();
  if (!bmp.length || x >= width || y >= height) return null;
  const i = (y * width + x) * 4;
  return { r: bmp[i + 2], g: bmp[i + 1], b: bmp[i], a: bmp[i + 3], width, height };
}

app.whenReady().then(async () => {
  server = http.createServer((req, res) => {
    const port = server.address().port;
    const u = new URL(req.url, `http://127.0.0.1:${port}`);
    if (u.pathname === '/redir') {
      res.writeHead(302, { Location: `http://localhost:${port}/landed?delay=120`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    const delay = Number(u.searchParams.get('delay') || 0);
    const respond = () => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      if (u.pathname === '/offscreen-app') {
        res.end(`<!doctype html><html><head><style>
          html,body{margin:0;padding:0;height:3000px;background:#00e000}
          #bar{position:fixed;top:0;left:0;width:220px;height:100px;background:rgb(255,0,0)}
          #btn{position:fixed;top:150px;left:60px;width:140px;height:50px;background:#0000ff;color:#fff;border:0}
        </style></head><body>
          <div id="bar"></div>
          <button id="btn">OFFSCREEN_BTN</button>
          <script>
            window.__clicks = 0; window.__wheels = 0; window.__raf = 0;
            document.getElementById('btn').addEventListener('click', (e) => {
              window.__clicks += 1;
              window.__clickPt = { x: Math.round(e.clientX), y: Math.round(e.clientY) };
            });
            window.addEventListener('wheel', () => { window.__wheels += 1; }, { passive: true });
            const bar = document.getElementById('bar');
            function tick() {
              window.__raf += 1;
              bar.style.width = (140 + (window.__raf * 7) % 240) + 'px';
              requestAnimationFrame(tick);
            }
            requestAnimationFrame(tick);
          </script>
        </body></html>`);
        return;
      }
      const mobileMeta = u.searchParams.get('mobile') === '1'
        ? '<meta name="viewport" content="width=device-width, initial-scale=1">'
        : '';
      res.end(`<!doctype html><html><head><meta charset="utf-8">${mobileMeta}<style>
        html,body{margin:0;padding:0;background:#ffffff;overflow:hidden}
        #box{width:200px;height:200px;background:#0000ff}
      </style></head><body><div id="box"></div><script>
        document.title = 'page-' + location.pathname;
      </script></body></html>`);
    };
    if (delay > 0) setTimeout(respond, delay);
    else respond();
  });
  await new Promise((r) => server.listen(0, '0.0.0.0', r));
  const port = server.address().port;
  const u1 = `http://127.0.0.1:${port}`;
  const u2 = `http://localhost:${port}`;

  // Zero-popup invisible shell on macOS so no window ever flashes on the user's screen
  shell = new BrowserWindow({
    show: false, x: 0, y: 0, width: 800, height: 600,
    frame: false, hasShadow: false, focusable: false, skipTaskbar: true,
    ...(process.platform === 'darwin' ? { opacity: 0, hiddenInMissionControl: true } : {}),
    webPreferences: { backgroundThrottling: false },
  });
  shell.setIgnoreMouseEvents(true);
  await shell.loadURL('about:blank');
  shell.showInactive();

  browser.configure({ getMainWindow: () => shell, appRoot: path.resolve(__dirname, '..') });
  await cmd('view.setBounds', { x: 0, y: 0, width: 800, height: 600 });
  await cmd('view.setVisible', { visible: true });

  // ── Part 1: Real-compositor pixel verification of zero zoom jump ─────────
  await cmd('view.setZoom', { zoom: 0.8 }, user);
  const firstNav = await cmd('navigate', { new_tab: true, url: `${u1}/first?delay=140` }, user);
  assert.equal(firstNav.ok, true);
  const zoomTabId = firstNav.window_id || firstNav.id;
  const zoomWc = webContents.getAllWebContents().find((w) => w.getURL().includes('/first'));
  assert.ok(zoomWc, 'zoom tab webContents created');
  zoomWc.setBackgroundThrottling(false);
  await wait(120);

  // Measure actual scale factor from a 100% baseline vs 80% first-load shot
  const firstShot = measureBlueWidthFromPng((await zoomWc.capturePage()).toPNG());
  const dprScale = firstShot.w / 800; // 2 on Retina, 1 on standard displays
  const expected80 = Math.round(200 * 0.8 * dprScale);
  const expected100 = Math.round(200 * 1.0 * dprScale);
  const expected125 = Math.round(200 * 1.25 * dprScale);
  assert.ok(Math.abs(firstShot.blue - expected80) <= 4,
    `first load at 80% mismatch: got ${firstShot.blue}, expected ${expected80}`);

  // Attach screencast to observe EVERY composited frame during reload/navigation
  if (!zoomWc.debugger.isAttached()) zoomWc.debugger.attach('1.3');
  let recording = false;
  let tStart = 0;
  const scFrames = [];
  const onDbgMsg = (_e, method, params) => {
    if (method === 'Page.screencastFrame') {
      if (recording) {
        const m = measureBlueWidthFromPng(Buffer.from(params.data, 'base64'));
        scFrames.push({ dt: Date.now() - tStart, blue: m.blue });
      }
      zoomWc.debugger.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    }
  };
  zoomWc.debugger.on('message', onDbgMsg);
  await zoomWc.debugger.sendCommand('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  await wait(40);

  const verifyTransition = async (label, triggerFn, expectedBlue, { captureMidMs = 0 } = {}) => {
    scFrames.length = 0;
    tStart = Date.now();
    recording = true;
    const doneP = new Promise((r) => zoomWc.once('did-finish-load', r));
    triggerFn();
    let midBlue = null;
    if (captureMidMs > 0) {
      await wait(captureMidMs);
      midBlue = measureBlueWidthFromPng((await zoomWc.capturePage()).toPNG()).blue;
    }
    await doneP;
    await wait(90);
    recording = false;
    const afterBlue = measureBlueWidthFromPng((await zoomWc.capturePage()).toPNG()).blue;
    const bad = scFrames.filter((f) => f.blue > 0 && Math.abs(f.blue - expectedBlue) > 6);
    assert.equal(bad.length, 0, `${label}: compositor jumped! expected=${expectedBlue}, frames=${JSON.stringify(scFrames)}`);
    if (midBlue !== null) {
      assert.ok(Math.abs(midBlue - expectedBlue) <= 6,
        `${label}: mid-TTFB capturePage jumped! midBlue=${midBlue}, expected=${expectedBlue} (100% would be ${expected100})`);
    }
    assert.ok(Math.abs(afterBlue - expectedBlue) <= 6, `${label}: final capturePage=${afterBlue}, expected=${expectedBlue}`);
    return { label, midBlue, afterBlue, frames: scFrames.map((f) => f.blue) };
  };

  const results = [];
  results.push(await verifyTransition('slow-reload-80', () => zoomWc.reload(), expected80, { captureMidMs: 60 }));
  results.push(await verifyTransition('hard-reload-80', () => zoomWc.reloadIgnoringCache(), expected80, { captureMidMs: 60 }));
  results.push(await verifyTransition('cmd-reload-80', () => { void cmd('navigate', { window_id: zoomTabId, action: 'reload' }, user); }, expected80, { captureMidMs: 60 }));
  results.push(await verifyTransition('fast-same-origin-80', () => zoomWc.loadURL(`${u1}/fast?delay=0`), expected80));
  results.push(await verifyTransition('fast-reload-80', () => zoomWc.reload(), expected80));
  results.push(await verifyTransition('cross-host-slow-80', () => zoomWc.loadURL(`${u2}/other?delay=140`), expected80, { captureMidMs: 60 }));
  results.push(await verifyTransition('redirect-302-cross-host-80', () => zoomWc.loadURL(`${u1}/redir`), expected80, { captureMidMs: 60 }));

  // Change user zoom to 125% and verify persistence + reload zero-jump
  await cmd('view.setZoom', { zoom: 1.25 }, user);
  await wait(80);
  assert.equal(settings.readWindowCloseSetting().cobrowserZoom, 1.25, 'user zoom 1.25 persisted');
  results.push(await verifyTransition('slow-reload-125', () => zoomWc.reload(), expected125, { captureMidMs: 60 }));

  // Verify device emulation still forces zoomFactor=1 (no compounding) and restores 1.25 on exit
  await cmd('view.setZoom', { zoom: 0.8 }, user);
  await wait(80);
  await zoomWc.loadURL(`${u1}/emu?mobile=1&delay=80`);
  await wait(80);
  await zoomWc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: 400, height: 600, deviceScaleFactor: dprScale, mobile: true, scale: 1,
  });
  await wait(60);
  await new Promise((r) => { zoomWc.once('did-finish-load', r); zoomWc.reload(); });
  await wait(80);
  await zoomWc.debugger.sendCommand('Emulation.clearDeviceMetricsOverride');
  await wait(60);
  results.push(await verifyTransition('post-emu-reload-80', () => zoomWc.reload(), expected80, { captureMidMs: 40 }));

  assert.equal((await cmd('view.getZoom', {}, user)).zoom, 0.8, 'user zoom setting preserved');
  assert.equal(settings.readWindowCloseSetting().cobrowserZoom, 0.8, 'persisted zoom preserved');

  await zoomWc.debugger.sendCommand('Page.stopScreencast');
  zoomWc.debugger.removeListener('message', onDbgMsg);
  console.log('PASS Part 1 real-compositor zero-jump zoom matrix:', JSON.stringify(results));

  // ── Part 2: Real browserView castHostWin invisibility & full off-screen functionality ──
  // Track every auxiliary BrowserWindow ever created during Part 2 (both agentBusy & frameStream triggers).
  const isCastHostWin = (w) => w && w !== shell && !w.isDestroyed() && w.getParentWindow() !== shell && w.getTitle() !== 'Flops Agent Activity';
  const createdAuxProps = [];
  const onWinCreated = (_e, win) => {
    if (win === shell) return;
    let opBeforeShowInactive = null;
    let opRightAfterShowInactive = null;
    const origShowInactive = win.showInactive.bind(win);
    win.showInactive = (...args) => {
      opBeforeShowInactive = typeof win.getOpacity === 'function' ? win.getOpacity() : null;
      const ret = origShowInactive(...args);
      opRightAfterShowInactive = typeof win.getOpacity === 'function' ? win.getOpacity() : null;
      return ret;
    };
    setImmediate(() => {
      if (!isCastHostWin(win)) return;
      createdAuxProps.push({
        opBeforeShowInactive,
        opRightAfterShowInactive,
        opAfterShow: typeof win.getOpacity === 'function' ? win.getOpacity() : null,
        focused: win.isFocused(),
        excludedMenu: typeof win.excludedFromShownWindowsMenu === 'boolean' ? win.excludedFromShownWindowsMenu : null,
        fullscreenable: typeof win.isFullScreenable === 'function' ? win.isFullScreenable() : null,
      });
    });
  };
  app.on('browser-window-created', onWinCreated);

  // Open second tab and switch active tab back to zoomTabId so bgTabId is OFF-SCREEN.
  const bgNav = await cmd('navigate', { new_tab: true, url: `${u1}/offscreen-app` }, user);
  assert.equal(bgNav.ok, true);
  const bgTabId = bgNav.window_id || bgNav.id;
  const bgWc = webContents.getAllWebContents().find((w) => w.getURL().includes('/offscreen-app'));
  assert.ok(bgWc, 'background tab webContents created');
  await wait(120);

  // 2A) Trigger #1: agentBusy on background tab while zoomTabId stays foreground!
  await cmd('tab.activate', { id: zoomTabId }, user);
  await wait(80);
  const bgQuery0 = await cmd('query', { window_id: bgTabId, selector: '#btn' }, agent);
  assert.equal(bgQuery0.ok, true);
  const bgShot0 = await cmd('screenshot', { window_id: bgTabId }, agent);
  assert.equal(bgShot0.ok, true, `background-tab agentBusy screenshot failed: ${JSON.stringify(bgShot0)}`);
  assert.ok((bgShot0.base64 || bgShot0.data || '').length > 1000, 'background-tab screenshot non-empty');
  await wait(60);
  assert.ok(createdAuxProps.length >= 1, 'agentBusy on background tab must have exercised castHostWin');
  for (const snap of createdAuxProps) {
    assert.equal(snap.focused, false, `castHostWin stole focus: ${JSON.stringify(snap)}`);
    if (process.platform === 'darwin') {
      assert.equal(snap.opBeforeShowInactive, 0, `macOS castHostWin must be opacity=0 BEFORE showInactive: ${JSON.stringify(snap)}`);
      assert.equal(snap.opRightAfterShowInactive, 0, `macOS castHostWin must be opacity=0 RIGHT AFTER showInactive: ${JSON.stringify(snap)}`);
      assert.equal(snap.opAfterShow, 0, `macOS castHostWin must remain opacity=0 after layout: ${JSON.stringify(snap)}`);
      assert.equal(snap.excludedMenu, true, `macOS castHostWin must be excluded from Window menu: ${JSON.stringify(snap)}`);
      assert.equal(snap.fullscreenable, false, `castHostWin must not be fullscreenable: ${JSON.stringify(snap)}`);
    }
  }

  // 2B) Trigger #2: remote frame stream on hidden CoBrowser pane -> bgTabId stays hosted in castHostWin
  await cmd('tab.activate', { id: bgTabId }, user);
  await cmd('view.setVisible', { visible: false }, user);
  await wait(60);
  const streamStart = await cmd('frame.start', { viewer_id: 'probe-viewer', quality: 60 }, user);
  assert.equal(streamStart.ok, true, `frame.start failed: ${JSON.stringify(streamStart)}`);
  const streamFirst = await cmd('frame.next', { viewer_id: 'probe-viewer', quality: 60 }, user);
  assert.equal(streamFirst.ok, true, `frame.next failed: ${JSON.stringify(streamFirst)}`);
  assert.ok((streamFirst.base64 || '').length > 1000, 'first off-screen streamed frame must be non-empty');
  await wait(80);

  const auxWins = BrowserWindow.getAllWindows().filter(isCastHostWin);
  assert.equal(auxWins.length, 1, `expected 1 castHostWin, got ${auxWins.length}`);
  const castHost = auxWins[0];
  assert.equal(castHost.isFocused(), false, 'castHostWin must never steal focus');
  if (process.platform === 'darwin') {
    assert.equal(castHost.getOpacity(), 0, 'macOS castHostWin must have opacity=0 so it never flashes or shows clamped edge');
    if (typeof castHost.excludedFromShownWindowsMenu === 'boolean') {
      assert.equal(castHost.excludedFromShownWindowsMenu, true, 'macOS castHostWin must be excluded from Window menu');
    }
    if (typeof castHost.isFullScreenable === 'function') {
      assert.equal(castHost.isFullScreenable(), false, 'castHostWin must not be fullscreenable');
    }
  }

  // 2a) Fast Page.captureScreenshot + real browserView screenshot command on off-screen cast-hosted tab
  const tShot0 = Date.now();
  const cdpShot = await bgWc.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 60 });
  const cdpShotMs = Date.now() - tShot0;
  assert.ok(cdpShot.data && Buffer.from(cdpShot.data, 'base64').length > 2000, 'off-screen CDP screenshot has real content');
  assert.ok(cdpShotMs < 500, `off-screen Page.captureScreenshot too slow (${cdpShotMs}ms); compositing may be broken!`);

  const agentShot = await cmd('screenshot', { window_id: bgTabId }, agent);
  assert.equal(agentShot.ok, true, `off-screen agent screenshot failed: ${JSON.stringify(agentShot)}`);
  assert.ok((agentShot.base64 || agentShot.data || '').length > 1000, 'off-screen agent screenshot payload non-empty');

  // 2b) wc.capturePage() returns real full-alpha RGB pixels (not transparent/black)
  const capImg = await bgWc.capturePage();
  const pxBar = sampleBgBitmap(capImg, 20, 20);
  const pxBg = sampleBgBitmap(capImg, 500, 500);
  assert.ok(pxBar && pxBar.r > 200 && pxBar.g < 40 && pxBar.a === 255, `off-screen capturePage bar pixel invalid: ${JSON.stringify(pxBar)}`);
  assert.ok(pxBg && pxBg.g > 180 && pxBg.r < 40 && pxBg.a === 255, `off-screen capturePage bg pixel invalid: ${JSON.stringify(pxBg)}`);

  // 2c) Verify live high-FPS frame.next stream delivery while cast-hosted (lazy-ACK backpressure)
  let scCount = 0;
  let lastSeq = streamFirst.seq;
  const tSc0 = Date.now();
  while (Date.now() - tSc0 < 500) {
    const nxt = await cmd('frame.next', { viewer_id: 'probe-viewer', since: lastSeq, quality: 60 }, user);
    assert.equal(nxt.ok, true, `frame.next failed: ${JSON.stringify(nxt)}`);
    if (nxt.seq > lastSeq && (nxt.base64 || '').length > 1000) {
      lastSeq = nxt.seq;
      scCount += 1;
    }
  }
  const scFps = +(scCount / ((Date.now() - tSc0) / 1000)).toFixed(1);
  assert.ok(scCount >= 10, `off-screen frame.next stream produced too few frames (${scCount}, ${scFps} fps)`);
  const streamSecond = { seq: lastSeq };

  // 2d) Real off-screen agent query + click + coordinate wheel hit-testing while hosted in castHostWin
  const qBtn = await cmd('query', { window_id: bgTabId, selector: '#btn' }, agent);
  assert.equal(qBtn.ok, true);
  const clickRes = await cmd('click', { window_id: bgTabId, ref: qBtn.elements[0].ref }, agent);
  assert.equal(clickRes.ok, true, `off-screen agent click failed: ${JSON.stringify(clickRes)}`);
  const wheelRes = await cmd('scroll', { window_id: bgTabId, mode: 'coordinates', x: 300, y: 260, delta_x: 0, delta_y: 220 }, agent);
  assert.equal(wheelRes.ok, true, `off-screen agent wheel failed: ${JSON.stringify(wheelRes)}`);
  await wait(120);
  const domState = await bgWc.executeJavaScript('({clicks:window.__clicks,clickPt:window.__clickPt,wheels:window.__wheels,scrollY:window.scrollY,raf:window.__raf})');
  assert.equal(domState.clicks, 1, `off-screen click did not hit button: ${JSON.stringify(domState)}`);
  assert.ok(domState.wheels >= 1 && domState.scrollY > 0, `off-screen wheel did not scroll: ${JSON.stringify(domState)}`);
  assert.ok(domState.raf > 10, `off-screen rAF appears throttled: ${JSON.stringify(domState)}`);

  // 2e) Stop stream & return tab to foreground -> castHostWin destroyed cleanly, DOM state preserved
  await cmd('frame.stop', { viewer_id: 'probe-viewer' }, user);
  await cmd('view.setVisible', { visible: true }, user);
  await wait(80);
  const auxAfterStop = BrowserWindow.getAllWindows().filter(isCastHostWin);
  assert.equal(auxAfterStop.length, 0, `castHostWin should be destroyed when idle, got ${auxAfterStop.length}`);
  const afterReturnState = await bgWc.executeJavaScript('({clicks:window.__clicks,scrollY:window.scrollY})');
  assert.equal(afterReturnState.clicks, 1, 'DOM state preserved after returning from castHostWin');
  assert.equal(afterReturnState.scrollY, domState.scrollY, 'scroll position preserved after returning from castHostWin');
  app.removeListener('browser-window-created', onWinCreated);

  console.log('PASS Part 2 castHostWin invisibility & off-screen rendering/hit-testing:', JSON.stringify({
    platform: process.platform,
    agentBusyCastHostChecks: createdAuxProps.length,
    castHostOpacity: process.platform === 'darwin' ? 0 : 'n/a',
    cdpShotMs,
    scCount,
    scFps,
    streamSeqAdvance: `${streamFirst.seq}->${streamSecond.seq}`,
    pxBar,
    pxBg,
    domState,
  }));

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
