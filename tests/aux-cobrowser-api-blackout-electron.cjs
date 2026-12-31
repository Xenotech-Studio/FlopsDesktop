"use strict";

/**
 * Isolated Electron 45 E2E regression test for Phase 1 Aux-Window CoBrowser API blackout fix:
 *   - Real `main/browserView.js` + `main/auxWorkspaceManager.js` + `bridge/preload.js` +
 *     `bridge/auxWorkspacePreload.js` + `bridge/cobrowserWebApiPreload.js`
 *   - Real production React components (`src/components/AuxWorkspaceWindowRoot.jsx`,
 *     `src/components/ExternalReferenceCard.jsx`, `src/components/ExternalWaitCard.jsx`)
 *     compiled into an isolated `/tmp/flops-probe-aux-blackout-.../dist` bundle (zero writes to repo `dist/`).
 *
 * Verifies:
 *   1. Ungranted `showDocument` pops confirmation card (no auto-approve), cancel restores live `wc.id`,
 *      and clicking "打开" (`phase: "host"`) keeps the live `WebContentsView` visible (no blackout).
 *   2. Ungranted `insertReference` pops confirmation card (no auto-approve), cancel & approve restore
 *      the exact same live `wc.id` + JS token, deliver strictly to `ownerConversationId` while main
 *      is on another conversation, and never switch main/aux conversations.
 *   3. Granted automatic `insertReference` keeps the live `WebContentsView` visible at real viewport
 *      bounds (and real macOS OS pixels green, non-black) throughout in-flight delivery.
 *   4. `onBusy` mutual exclusion is preserved: a concurrent `waitForTask` during granted `insertReference`
 *      stays blocked (no blackout while blocked) and pops up cleanly once `insertReference` completes.
 *   5. Granted `showDocument` (`phase: "host"`) keeps the live `WebContentsView` visible (no blackout).
 *   6. Main-window `ExternalReferenceCard` usage without `onOverlayVisible` remains error-free.
 *
 * Safety:
 *   - Uses an isolated `/tmp/flops-probe-aux-blackout-...` profile; NEVER deletes any files/dirs.
 *   - Never touches live user FlopsDesktop profile, windows, or conversations.
 *
 * Run:
 *   node tests/aux-cobrowser-api-blackout-electron.cjs
 */

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");

// ═══════════════════════════════════════════════════════════════════════════
// CHILD MODE (runs inside Electron 45)
// ═══════════════════════════════════════════════════════════════════════════
if (process.env.AUX_BLACKOUT_ELECTRON_CHILD === "1") {
  const { app, BrowserWindow, screen, ipcMain, nativeTheme, powerMonitor, nativeImage } = require("electron");

  const probeDir = process.env.AUX_BLACKOUT_PROBE_DIR;
  assert.ok(probeDir && probeDir.startsWith("/tmp/flops-probe-aux-blackout-"), "isolated probe dir required");
  const userDataDir = path.join(probeDir, "userData");
  const distDir = path.join(probeDir, "dist");
  const captureDir = path.join(probeDir, "captures");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(captureDir, { recursive: true });

  app.setPath("userData", userDataDir);
  app.setPath("sessionData", userDataDir);
  app.on("window-all-closed", () => {});

  const browserView = require(path.join(REPO_ROOT, "main/browserView"));
  const { createAuxWorkspaceManager } = require(path.join(REPO_ROOT, "main/auxWorkspaceManager"));

  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitUntil(fn, timeoutMs = 10000, stepMs = 40, label = "condition") {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = await fn();
      if (v) return v;
      await wait(stepMs);
    }
    throw new Error(`Timeout waiting for: ${label}`);
  }

  function sampleRectPixels(img, rect = null) {
    if (!img || img.isEmpty()) return { empty: true };
    const sz = img.getSize();
    const bmp = img.toBitmap(); // BGRA
    const cx = rect ? Math.min(sz.width - 1, Math.max(0, Math.round(rect.x + rect.width / 2))) : Math.floor(sz.width / 2);
    const cy = rect ? Math.min(sz.height - 1, Math.max(0, Math.round(rect.y + rect.height / 2))) : Math.floor(sz.height / 2);
    const idx = (cy * sz.width + cx) * 4;
    const b = bmp[idx], g = bmp[idx + 1], r = bmp[idx + 2], a = bmp[idx + 3];
    const x0 = rect ? Math.max(0, Math.round(rect.x + 12)) : 12;
    const y0 = rect ? Math.max(0, Math.round(rect.y + 12)) : 12;
    const x1 = rect ? Math.min(sz.width - 12, Math.round(rect.x + rect.width - 12)) : sz.width - 12;
    const y1 = rect ? Math.min(sz.height - 12, Math.round(rect.y + rect.height - 12)) : sz.height - 12;
    let total = 0, green = 0, dark = 0;
    for (let y = y0; y < y1; y += 20) {
      for (let x = x0; x < x1; x += 20) {
        const i = (y * sz.width + x) * 4;
        const pb = bmp[i], pg = bmp[i + 1], pr = bmp[i + 2];
        total++;
        if (pg > 140 && pr < 60 && pb < 100) green++;
        if (pr < 42 && pg < 42 && pb < 48) dark++;
      }
    }
    return {
      centerRGB: [r, g, b, a],
      greenPct: total ? Math.round((green / total) * 100) : 0,
      darkPct: total ? Math.round((dark / total) * 100) : 0,
    };
  }

  function startLocalServer() {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      if (u.pathname === "/" || u.pathname === "/index.html") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(fs.readFileSync(path.join(distDir, "index.html")));
        return;
      }
      if (u.pathname === "/bundle.js") {
        res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
        res.end(fs.readFileSync(path.join(distDir, "bundle.js")));
        return;
      }
      if (u.pathname.startsWith("/assets/")) {
        const fp = path.join(distDir, u.pathname);
        if (fs.existsSync(fp)) {
          res.writeHead(200);
          res.end(fs.readFileSync(fp));
          return;
        }
      }
      if (u.pathname === "/test-site") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Live Green Site</title>
<style>
  html, body { margin: 0; padding: 0; width: 100%; height: 100%; background: #00b43c; color: #ffffff; font-family: sans-serif; }
  #site-marker { padding: 24px; font-size: 28px; font-weight: bold; }
</style>
</head>
<body>
  <div id="site-marker">LIVE GREEN PAGE</div>
  <script>window.__pageAliveToken = 'alive-' + Math.random().toString(36).slice(2, 10);</script>
</body>
</html>`);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve({ server, origin: `http://127.0.0.1:${server.address().port}` });
      });
    });
  }

  async function inspectAuxDom(auxBw) {
    return auxBw.webContents.executeJavaScript(`(() => {
      const vp = document.getElementById('viewport');
      const vpRect = vp ? vp.getBoundingClientRect() : null;
      const dlg = document.querySelector('.cobrowser-jsdialog');
      const refCard = document.querySelector('.cobrowser-external-reference-card');
      const waitCard = document.querySelector('.cobrowser-external-wait-card');
      const showDocCard = document.querySelector('.cobrowser-showdoc-card');
      return {
        diagErrors: window.__diagErrors || [],
        viewportRect: vpRect ? { x: Math.round(vpRect.left), y: Math.round(vpRect.top), width: Math.round(vpRect.width), height: Math.round(vpRect.height) } : null,
        hasDialog: !!dlg,
        hasRefCard: !!refCard,
        hasWaitCard: !!waitCard,
        hasShowDocCard: !!showDocCard,
        refCardTitle: refCard?.querySelector('.cobrowser-jsdialog-title')?.textContent || '',
        refCardDiverged: Boolean(refCard?.querySelector('[data-aux-target-diverged="true"]')),
      };
    })()`);
  }

  async function runChild() {
    const { server, origin } = await startLocalServer();

    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });

    const mainWin = new BrowserWindow({
      width: 900,
      height: 640,
      x: 40,
      y: 60,
      show: true,
      backgroundColor: "#18181b",
      webPreferences: {
        preload: path.join(REPO_ROOT, "bridge/preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: REPO_ROOT });
    const auxWorkspace = createAuxWorkspaceManager();
    auxWorkspace.configure({
      app,
      BrowserWindow,
      screen,
      ipcMain,
      nativeTheme,
      powerMonitor,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      fetchFn: fetch,
      appRoot: REPO_ROOT,
      devServerOrigin: origin,
      effectiveAppearanceIsDark: () => true,
    });
    browserView.registerIpcHandlers(ipcMain);
    auxWorkspace.registerIpcHandlers(ipcMain);

    await mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><body style="background:#18181b;color:#fff;font-family:sans-serif">
<h3>Isolated Main Window</h3>
<script>
  window.__mainLog = { deliveredRefs: [], deliveredShowDocs: [], convSyncs: [], mainExternalRefs: [] };
  window.__cfg = { refDelayMs: 650, showDocDelayMs: 900 };
  window.flopsCore.browser.onExternalReferences((list) => { window.__mainLog.mainExternalRefs.push(list); });
  window.flopsCore.auxWorkspace.onConversationSync((ev) => { window.__mainLog.convSyncs.push(ev); });
  window.flopsCore.auxWorkspace.onDeliverExternalReference((payload) => {
    window.__mainLog.deliveredRefs.push({
      conversationId: payload.conversationId,
      windowId: payload.windowId,
      title: payload.ref?.title || '',
    });
    setTimeout(() => {
      window.flopsCore.auxWorkspace.replyDeliverExternalReference(payload.reqId, { success: true, outcome: 'inserted' });
    }, window.__cfg.refDelayMs);
  });
  window.flopsCore.auxWorkspace.onPrepareShowDocument((payload) => {
    window.flopsCore.auxWorkspace.replyPrepareShowDocument(payload.reqId, {
      ok: true,
      hostAvailable: true,
      hostActive: true,
      deviceId: 'local-dev',
      resolved: { ok: true, exists: true, kind: 'file', realPath: payload?.req?.path || '', matchedRoot: { path: '/tmp' }, openPath: payload?.req?.path || '' },
    });
  });
  window.flopsCore.auxWorkspace.onDeliverShowDocument((payload) => {
    window.__mainLog.deliveredShowDocs.push({ conversationId: payload.conversationId, path: payload.req?.path || '' });
    setTimeout(() => {
      window.flopsCore.auxWorkspace.replyDeliverShowDocument(payload.reqId, { success: true, kind: 'file' });
    }, window.__cfg.showDocDelayMs);
  });
</script>
</body></html>`)}`);

    auxWorkspace.__state.setConversationTitles({ "conv-1": "对话一-原归属", "conv-2": "对话二-主窗当前" });
    auxWorkspace.syncActiveConversation({ conversationId: "conv-1", sourceWindowId: "main" });

    const sampleFile = path.join(probeDir, "sample-showdoc.txt");
    fs.writeFileSync(sampleFile, "showdoc test file\n", "utf8");

    const siteUrl = `${origin}/test-site`;
    const tabRes = await browserView.execCommand("sharedtab.open", {
      sharedTabId: "stab-blackout-1",
      instanceId: "stab-blackout-1:inst-11223344",
      generation: 1,
      canonicalRevision: 1,
      url: siteUrl,
      ownerConversationId: "conv-1",
      activate: true,
    }, { origin: "user", conversationId: "conv-1" });
    assert.equal(tabRes.ok, true);
    const wid = tabRes.id;

    const pageWc = await waitUntil(() => {
      const all = require("electron").webContents.getAllWebContents();
      return all.find((w) => !w.isDestroyed() && w.getURL() === siteUrl) || null;
    }, 10000, 40, "page webContents");
    const initialWcId = pageWc.id;
    await waitUntil(async () => {
      try { return await pageWc.executeJavaScript("typeof window.flops?.insertReference === 'function'"); }
      catch { return false; }
    }, 8000, 40, "window.flops API");
    const aliveToken0 = await pageWc.executeJavaScript("window.__pageAliveToken");

    const det = auxWorkspace.detachOrMoveItem({
      kind: "cobrowser",
      itemId: wid,
      ownerConversationId: "conv-1",
      targetBounds: { x: 280, y: 120, width: 880, height: 640 },
      activateWindow: true,
    });
    assert.equal(det.ok, true);
    const auxId = det.auxWindowId;
    const auxBw = auxWorkspace.getHostBrowserWindow(auxId);

    await waitUntil(() => {
      const hit = auxBw.contentView.children.find((v) => v.webContents?.id === initialWcId);
      return hit && hit.getVisible() && hit.getBounds().width > 100;
    }, 10000, 40, "aux live WebContentsView visible");
    await wait(350);

    // Switch main window to conv-2 so main and aux conversations diverge
    auxWorkspace.syncActiveConversation({ conversationId: "conv-2", sourceWindowId: "main" });
    await wait(150);

    async function captureState(label) {
      const dom = await inspectAuxDom(auxBw);
      assert.deepEqual(dom.diagErrors, [], `${label}: aux shell must have zero runtime/React errors`);
      const auxChild = auxBw.contentView.children.find((v) => v.webContents?.id === initialWcId) || null;
      const mainChild = mainWin.contentView.children.find((v) => v.webContents?.id === initialWcId) || null;
      const stateSnap = auxWorkspace.__state.getAuxWindowSnapshot(auxId);
      const globalSnap = auxWorkspace.getGlobalSnapshot();
      const aliveToken = await pageWc.executeJavaScript("window.__pageAliveToken");
      const dpr = screen.getDisplayNearestPoint(auxBw.getBounds()).scaleFactor || 1;
      const scaledVp = dom.viewportRect ? {
        x: dom.viewportRect.x * dpr,
        y: dom.viewportRect.y * dpr,
        width: dom.viewportRect.width * dpr,
        height: dom.viewportRect.height * dpr,
      } : null;
      let osPx = null;
      if (process.platform === "darwin") {
        const m = /^window:(\d+):/.exec(String(auxBw.getMediaSourceId() || ""));
        if (m) {
          const fp = path.join(captureDir, `${label}-os.png`);
          const sc = spawnSync("/usr/sbin/screencapture", ["-x", "-o", "-l", m[1], fp], { timeout: 4000 });
          if (sc.status === 0 && fs.existsSync(fp)) {
            osPx = sampleRectPixels(nativeImage.createFromPath(fp), scaledVp);
          }
        }
      }
      const snap = {
        label,
        wcId: pageWc.id,
        sameWcId: pageWc.id === initialWcId,
        aliveTokenSame: aliveToken === aliveToken0,
        host: auxChild ? "aux" : mainChild ? "main" : "NONE",
        mainChildrenCount: mainWin.contentView.children.length,
        visible: auxChild ? auxChild.getVisible() : false,
        bounds: auxChild ? auxChild.getBounds() : null,
        globalActiveConv: globalSnap.activeConversationId,
        auxDisplayedConv: stateSnap?.displayedConversationId,
        dom,
        osPx,
      };
      console.log("CHECK:", JSON.stringify(snap));
      return snap;
    }

    function assertLivePageVisible(snap, context) {
      assert.equal(snap.sameWcId, true, `${context}: wc.id must remain identical`);
      assert.equal(snap.aliveTokenSame, true, `${context}: live page JS state must be preserved`);
      assert.equal(snap.host, "aux", `${context}: WebContentsView host must remain aux`);
      assert.equal(snap.mainChildrenCount, 0, `${context}: mainWindow must NOT steal aux view`);
      assert.equal(snap.visible, true, `${context}: WebContentsView must be visible`);
      assert.ok(snap.bounds && snap.bounds.x >= 0 && snap.bounds.y >= 0 && snap.bounds.width > 100 && snap.bounds.height > 100,
        `${context}: bounds must be on-screen viewport (got ${JSON.stringify(snap.bounds)})`);
      assert.equal(snap.globalActiveConv, "conv-2", `${context}: main conversation must stay conv-2`);
      assert.equal(snap.auxDisplayedConv, "conv-1", `${context}: aux conversation must stay conv-1`);
      if (snap.osPx && !snap.osPx.empty) {
        assert.ok(snap.osPx.greenPct >= 80 && snap.osPx.darkPct <= 20,
          `${context}: OS pixels must show live green page, not blackout (got ${JSON.stringify(snap.osPx)})`);
      }
    }

    // 1) Baseline
    const s0 = await captureState("01-baseline");
    assertLivePageVisible(s0, "baseline");

    // 2) Ungranted showDocument: ask card pops up (no auto-approve), cancel restores live view,
    //    then approve -> phase:"host" keeps live view visible (ZERO blackout!)
    let showDoc1Settled = false;
    const pShowDocCancel = pageWc.executeJavaScript(`window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`).then((r) => {
      showDoc1Settled = true;
      return r;
    });
    await waitUntil(async () => (await inspectAuxDom(auxBw)).hasShowDocCard, 8000, 40, "ungranted showDocument ask card");
    await wait(200);
    assert.equal(showDoc1Settled, false, "ungranted showDocument MUST NOT auto-approve");
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-showdoc-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const resShowDocCancel = await pShowDocCancel;
    assert.equal(resShowDocCancel.success, false);
    await wait(350);
    assertLivePageVisible(await captureState("02-after-showdoc-cancel"), "after showDocument cancel");

    let showDoc2Settled = false;
    const pShowDocHost = pageWc.executeJavaScript(`window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`).then((r) => {
      showDoc2Settled = true;
      return r;
    });
    await waitUntil(async () => (await inspectAuxDom(auxBw)).hasShowDocCard, 8000, 40, "ungranted showDocument ask card #2");
    await wait(120);
    assert.equal(showDoc2Settled, false, "ungranted showDocument #2 MUST NOT auto-approve");
    await auxBw.webContents.executeJavaScript(`document.querySelector('.cobrowser-showdoc-card .cobrowser-jsdialog-btn--primary')?.click()`);
    // Wait 300ms while main's 900ms showDocument host delivery is IN FLIGHT!
    await wait(300);
    assert.equal(showDoc2Settled, false, "showDocument host delivery should still be in-flight");
    const sShowDocHost = await captureState("03-during-ungranted-showdoc-host-phase");
    assert.equal(sShowDocHost.dom.hasDialog, false, "showDocument host phase renders no aux modal");
    assertLivePageVisible(sShowDocHost, "during ungranted showDocument phase=host");
    const resShowDocHost = await pShowDocHost;
    assert.equal(resShowDocHost.success, true);
    await wait(300);
    assertLivePageVisible(await captureState("04-after-ungranted-showdoc-complete"), "after ungranted showDocument complete");

    // 3) Ungranted insertReference -> permission card (no auto-approve) -> CANCEL -> live page restored
    let refCancelSettled = false;
    const pRefCancel = pageWc.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'ref-cancel-1',
      resource: { uri: '${siteUrl}#cancel' }, display: { title: 'Cancel Ref' }, access: { mode: 'link_only' }
    })`).then((r) => { refCancelSettled = true; return r; });
    await waitUntil(async () => (await inspectAuxDom(auxBw)).hasRefCard, 8000, 40, "ungranted insertReference card (cancel)");
    await wait(200);
    assert.equal(refCancelSettled, false, "ungranted insertReference MUST NOT auto-approve");
    const sRefCard = await captureState("05-during-ungranted-ref-card");
    assert.equal(sRefCard.dom.hasRefCard, true);
    assert.ok(sRefCard.dom.refCardTitle.includes("对话一-原归属"), "ref card must name owner conversation");
    assert.equal(sRefCard.dom.refCardDiverged, true, "ref card must indicate conversation divergence");
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-external-reference-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const resRefCancel = await pRefCancel;
    assert.equal(resRefCancel.success, false);
    assert.equal(resRefCancel.reason, "declined");
    await wait(350);
    assertLivePageVisible(await captureState("06-after-ref-cancel"), "after insertReference cancel");

    // 4) Ungranted insertReference -> check "总是允许" -> APPROVE -> live page restored
    let refApproveSettled = false;
    const pRefApprove = pageWc.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'ref-approve-2',
      resource: { uri: '${siteUrl}#approve' }, display: { title: 'Approve Ref' }, access: { mode: 'link_only' }
    })`).then((r) => { refApproveSettled = true; return r; });
    await waitUntil(async () => (await inspectAuxDom(auxBw)).hasRefCard, 8000, 40, "ungranted insertReference card (approve)");
    await wait(120);
    assert.equal(refApproveSettled, false, "ungranted insertReference #2 MUST NOT auto-approve");
    await auxBw.webContents.executeJavaScript(`(() => {
      const cb = document.querySelector('.cobrowser-external-reference-card input[type="checkbox"]');
      if (cb && !cb.checked) cb.click();
      document.querySelector('.cobrowser-external-reference-card .cobrowser-jsdialog-btn--primary')?.click();
    })()`);
    const resRefApprove = await pRefApprove;
    assert.equal(resRefApprove.success, true);
    assert.equal(resRefApprove.outcome, "inserted");
    await wait(350);
    assertLivePageVisible(await captureState("07-after-ref-approve"), "after insertReference approve");

    // 5) GRANTED automatic insertReference (650ms in-flight) -> ZERO BLACKOUT!
    //    Live WebContentsView MUST stay visible with real green pixels the entire time!
    let refGrantedSettled = false;
    const pRefGranted = pageWc.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'ref-granted-3',
      resource: { uri: '${siteUrl}#granted' }, display: { title: 'Granted Ref' }, access: { mode: 'link_only' }
    })`).then((r) => { refGrantedSettled = true; return r; });
    await wait(250); // mid-flight while main's 650ms delivery is running!
    assert.equal(refGrantedSettled, false, "granted insertReference should still be in-flight");
    const sGrantedInflight = await captureState("08-during-granted-ref-inflight");
    assert.equal(sGrantedInflight.dom.hasDialog, false, "granted insertReference renders no dialog");
    assertLivePageVisible(sGrantedInflight, "during granted insertReference in-flight");
    const resRefGranted = await pRefGranted;
    assert.equal(resRefGranted.success, true);
    assert.equal(resRefGranted.outcome, "inserted");
    await wait(300);
    assertLivePageVisible(await captureState("09-after-granted-ref-complete"), "after granted insertReference complete");

    // 6) onBusy mutual exclusion + no blackout: concurrent waitForTask during granted insertReference!
    let refBusySettled = false;
    let waitCardSettled = false;
    const pRefBusy = pageWc.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'ref-mutex-4',
      resource: { uri: '${siteUrl}#mutex' }, display: { title: 'Mutex Ref' }, access: { mode: 'link_only' }
    })`).then((r) => { refBusySettled = true; return r; });
    await wait(80);
    const pWaitMutex = pageWc.executeJavaScript(`window.flops.waitForTask({
      schemaVersion: 1, mode: 'frontend', requestId: 'wait-mutex-4', title: 'Concurrent Wait'
    })`).then((r) => { waitCardSettled = true; return r; });
    await wait(180); // Both requests active; granted ref is in-flight -> wait card must be blocked, page must NOT black out!
    assert.equal(refBusySettled, false, "mutex ref should still be in-flight");
    const sMutexMid = await captureState("10-during-granted-ref-with-blocked-wait");
    assert.equal(sMutexMid.dom.hasWaitCard, false, "onBusy MUST keep ExternalWaitCard blocked during in-flight granted insertReference");
    assertLivePageVisible(sMutexMid, "during granted insertReference with blocked ExternalWaitCard");

    // Wait for granted insertReference to complete -> ExternalWaitCard MUST now appear (not swallowed, not auto-approved)!
    const resRefBusy = await pRefBusy;
    assert.equal(resRefBusy.success, true);
    await waitUntil(async () => (await inspectAuxDom(auxBw)).hasWaitCard, 5000, 40, "ExternalWaitCard unblocked after insertReference completes");
    await wait(120);
    assert.equal(waitCardSettled, false, "ExternalWaitCard MUST NOT auto-approve");
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-external-wait-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const resWaitMutex = await pWaitMutex;
    assert.equal(resWaitMutex.success, false);
    assert.equal(resWaitMutex.reason, "declined");
    await wait(350);
    assertLivePageVisible(await captureState("11-after-mutex-wait-cancel"), "after mutex waitForTask cancel");

    // 7) GRANTED showDocument (phase: "host", 900ms in-flight) -> ZERO BLACKOUT!
    let showDocGrantedSettled = false;
    const pShowDocGranted = pageWc.executeJavaScript(`window.flops.showDocument({ path: ${JSON.stringify(sampleFile)} })`).then((r) => {
      showDocGrantedSettled = true;
      return r;
    });
    await wait(300); // mid-flight during granted phase:"host"
    assert.equal(showDocGrantedSettled, false, "granted showDocument should still be in-flight");
    const sShowDocGranted = await captureState("12-during-granted-showdoc-host-phase");
    assert.equal(sShowDocGranted.dom.hasDialog, false, "granted showDocument renders no dialog");
    assertLivePageVisible(sShowDocGranted, "during granted showDocument phase=host");
    const resShowDocGranted = await pShowDocGranted;
    assert.equal(resShowDocGranted.success, true);
    await wait(300);
    assertLivePageVisible(await captureState("13-after-granted-showdoc-complete"), "after granted showDocument complete");

    // 8) Verify main-window log: strict ownerConversationId delivery & zero unwanted conversation switches
    const mainLog = await mainWin.webContents.executeJavaScript("window.__mainLog");
    assert.equal(mainLog.deliveredRefs.length, 3, `expected 3 delivered refs (got ${mainLog.deliveredRefs.length})`);
    for (const d of mainLog.deliveredRefs) {
      assert.equal(d.conversationId, "conv-1", `ref must route strictly to owner conv-1 (got ${JSON.stringify(d)})`);
    }
    assert.equal(mainLog.deliveredShowDocs.length, 2, `expected 2 delivered showDocs (got ${mainLog.deliveredShowDocs.length})`);
    for (const d of mainLog.deliveredShowDocs) {
      assert.equal(d.conversationId, "conv-1", `showDoc must route strictly to owner conv-1 (got ${JSON.stringify(d)})`);
    }
    assert.equal(mainLog.convSyncs.length, 0, `main/aux conversations must NOT switch (got ${JSON.stringify(mainLog.convSyncs)})`);
    assert.ok(mainLog.mainExternalRefs.every((list) => Array.isArray(list) && list.length === 0),
      "main window must never receive aux-hosted externalReference requests");

    // 9) Verify main-window ExternalReferenceCard compatibility (omitting onOverlayVisible prop works cleanly)
    const compatOk = await auxBw.webContents.executeJavaScript("Boolean(window.__mainCompatVerified)");
    assert.equal(compatOk, true, "main-window ExternalReferenceCard compatibility probe must pass");

    console.log(JSON.stringify({
      pass: true,
      probeDir,
      electronVersion: process.versions.electron,
      verified: {
        ungrantedShowDocAskAndHostNoBlackout: true,
        ungrantedInsertRefAskCancelApproveSameWc: true,
        grantedInsertRefInflightLivePageVisibleNoBlackout: true,
        onBusyMutualExclusionPreservedWithoutBlackout: true,
        grantedShowDocHostInflightLivePageVisibleNoBlackout: true,
        strictOwnerConvRoutingNoMainAuxSwitch: true,
        mainWindowWithoutOnOverlayVisibleCompat: true,
      },
    }, null, 2));

    server.close();
    app.exit(0);
  }

  app.whenReady().then(runChild).catch((err) => {
    console.error("[aux-blackout-test] FATAL:", err?.stack || err);
    app.exit(1);
  });
  return;
}

// ═══════════════════════════════════════════════════════════════════════════
// PARENT ORCHESTRATOR (plain Node: builds isolated webpack bundle in /tmp, runs Electron)
// ═══════════════════════════════════════════════════════════════════════════
const probeDir = `/tmp/flops-probe-aux-blackout-${Date.now()}-${process.pid}`;
const distDir = path.join(probeDir, "dist");
fs.mkdirSync(distDir, { recursive: true });

const entryFile = path.join(probeDir, "auxTestEntry.jsx");
const webpackCfgFile = path.join(probeDir, "webpack.aux-blackout.cjs");

fs.writeFileSync(entryFile, `import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(REPO_ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"))};
import ExternalReferenceCard from ${JSON.stringify(path.join(REPO_ROOT, "src/components/ExternalReferenceCard.jsx"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/app.css"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/flops-chat-ui/chat-ui.css"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/cowriter-desktop.css"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/theme-desktop.css"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/composer-software-rendering.css"))};

window.__diagErrors = [];
window.__mainCompatVerified = false;
window.addEventListener("error", (e) => window.__diagErrors.push({ type: "error", message: String(e?.message || e) }));
window.addEventListener("unhandledrejection", (e) => window.__diagErrors.push({ type: "unhandledrejection", message: String(e?.reason?.message || e?.reason || e) }));

// Mount a hidden inert ExternalReferenceCard WITHOUT onOverlayVisible (mirrors main window CobrowserPane usage)
function MainWindowCompatProbe() {
  const [, setBusy] = useState(false);
  const inertBrowser = React.useMemo(() => ({
    onExternalReferences: (cb) => {
      queueMicrotask(() => {
        cb([]);
        window.__mainCompatVerified = true;
      });
      return () => {};
    },
    externalReferenceAction: () => Promise.resolve([]),
  }), []);
  return React.createElement(ExternalReferenceCard, {
    browser: inertBrowser,
    conversationId: "compat-conv",
    windowId: "compat-win",
    active: true,
    blocked: false,
    onInsert: () => Promise.resolve({ success: true }),
    onBusy: setBusy,
  });
}

const root = createRoot(document.getElementById("root"));
root.render(React.createElement(React.Fragment, null,
  React.createElement(AuxWorkspaceWindowRoot),
  React.createElement(MainWindowCompatProbe),
));
`, "utf8");

fs.writeFileSync(webpackCfgFile, `const path = require("path");
const HtmlWebpackPlugin = require(${JSON.stringify(path.join(REPO_ROOT, "node_modules/html-webpack-plugin"))});
const repoRoot = ${JSON.stringify(REPO_ROOT)};
module.exports = {
  mode: "development",
  devtool: false,
  context: repoRoot,
  entry: { bundle: ${JSON.stringify(entryFile)} },
  resolve: {
    modules: [path.join(repoRoot, "node_modules"), "node_modules"],
    extensions: [".js", ".jsx", ".mjs", ".json", ".wasm"],
    alias: {
      "@flops/overlay-events": path.join(repoRoot, "src/flowtask-core/ui/overlay/overlayEvents.js"),
      "@": path.join(repoRoot, "src"),
    },
  },
  output: { path: ${JSON.stringify(distDir)}, filename: "[name].js" },
  module: {
    rules: [
      {
        test: /\\.(js|jsx|mjs)$/,
        exclude: /node_modules/,
        use: {
          loader: path.join(repoRoot, "node_modules/babel-loader"),
          options: {
            presets: [
              path.join(repoRoot, "node_modules/@babel/preset-env"),
              [path.join(repoRoot, "node_modules/@babel/preset-react"), { runtime: "automatic" }],
            ],
          },
        },
      },
      {
        test: /\\.css$/,
        oneOf: [
          { resourceQuery: /raw/, type: "asset/source" },
          { use: [path.join(repoRoot, "node_modules/style-loader"), path.join(repoRoot, "node_modules/css-loader")] },
        ],
      },
      {
        test: /\\.(png|jpe?g|gif|webp|svg|woff2?|ttf)$/i,
        type: "asset/resource",
        generator: { filename: "assets/[name][ext]" },
      },
    ],
  },
  plugins: [
    new HtmlWebpackPlugin({
      template: path.join(repoRoot, "public/index.html"),
      chunks: ["bundle"],
    }),
  ],
};
`, "utf8");

console.log(`[aux-blackout-test] building isolated React bundle in ${probeDir}...`);
const webpackBin = path.join(REPO_ROOT, "node_modules/.bin/webpack");
const buildRes = spawnSync(webpackBin, ["--config", webpackCfgFile], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  timeout: 60000,
});
if (buildRes.status !== 0) {
  console.error(buildRes.stdout);
  console.error(buildRes.stderr);
  process.exit(buildRes.status || 1);
}

const electronBin = path.join(REPO_ROOT, "node_modules/.bin/electron");
console.log(`[aux-blackout-test] launching isolated Electron 45...`);
const child = spawn(electronBin, [__filename], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    AUX_BLACKOUT_ELECTRON_CHILD: "1",
    AUX_BLACKOUT_PROBE_DIR: probeDir,
    NO_PROXY: "127.0.0.1,localhost",
    http_proxy: "",
    https_proxy: "",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
  },
});
child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`[aux-blackout-test] exited via signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
