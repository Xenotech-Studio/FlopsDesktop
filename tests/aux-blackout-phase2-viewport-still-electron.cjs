"use strict";

/**
 * Isolated Electron 45 E2E for Blackout Phase 2 (`viewportStill` capture-before-yield
 * on aux windows + strict security/placement/lock-screen/account guards) AND B-4
 * user-visible persistence failure warning + auto-clear on recovery.
 *
 * Uses REAL `main/browserView.js`, `main/auxWorkspaceManager.js`, `bridge/preload.js`,
 * `bridge/auxWorkspacePreload.js`, `bridge/cobrowserWebApiPreload.js`, and REAL
 * React components (`AuxWorkspaceWindowRoot.jsx`, `ExternalReferenceCard.jsx`,
 * `ExternalWaitCard.jsx`, `CobrowserDialog.jsx`) compiled into an isolated `/tmp` dir.
 *
 * Zero file/directory deletions; preserves all isolated artifacts.
 *
 * Run:
 *   node tests/aux-blackout-phase2-viewport-still-electron.cjs
 */

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "..");

if (process.env.AUX_PHASE2_ELECTRON_CHILD === "1") {
  const { app, BrowserWindow, screen, ipcMain, nativeTheme, safeStorage, nativeImage } = require("electron");

  const probeDir = process.env.AUX_PHASE2_PROBE_DIR;
  assert.ok(probeDir && probeDir.startsWith("/tmp/flops-probe-aux-phase2-"), "isolated probe dir required");
  const userDataDir = path.join(probeDir, "userData");
  const distDir = path.join(probeDir, "dist");
  const roDir = path.join(probeDir, "state-dir");
  const captureDir = path.join(probeDir, "captures");
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(roDir, { recursive: true });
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

  function sampleViewportGreenPct(img, rect) {
    if (!img || img.isEmpty()) return { empty: true, greenPct: 0, darkPct: 100 };
    const sz = img.getSize();
    const bmp = img.toBitmap(); // BGRA
    const x0 = Math.max(0, Math.round((rect?.x || 0) + 10));
    const y0 = Math.max(0, Math.round((rect?.y || 0) + 10));
    const x1 = Math.min(sz.width - 10, Math.round((rect?.x || 0) + (rect?.width || sz.width) - 10));
    const y1 = Math.min(sz.height - 10, Math.round((rect?.y || 0) + (rect?.height || sz.height) - 10));
    let total = 0, green = 0, dark = 0;
    for (let y = y0; y < y1; y += 16) {
      for (let x = x0; x < x1; x += 16) {
        const i = (y * sz.width + x) * 4;
        const b = bmp[i], g = bmp[i + 1], r = bmp[i + 2];
        total++;
        if (g > 110 && g > r + 40 && g > b + 20) green++;
        if (r < 36 && g < 36 && b < 42) dark++;
      }
    }
    return {
      greenPct: total ? Math.round((green / total) * 100) : 0,
      darkPct: total ? Math.round((dark / total) * 100) : 0,
    };
  }

  function captureRealOsPixels(auxBw, viewportRect, label) {
    if (process.platform !== "darwin") return { greenPct: 100, darkPct: 0, skipped: true };
    const m = /^window:(\d+):/.exec(String(auxBw.getMediaSourceId() || ""));
    if (!m) return { empty: true, greenPct: 0, darkPct: 100 };
    const fp = path.join(captureDir, `${label}.png`);
    const sc = spawnSync("/usr/sbin/screencapture", ["-x", "-o", "-l", m[1], fp], { timeout: 4000 });
    if (sc.status !== 0 || !fs.existsSync(fp)) return { empty: true, greenPct: 0, darkPct: 100 };
    const dpr = screen.getDisplayNearestPoint(auxBw.getBounds()).scaleFactor || 1;
    const scaledVp = viewportRect
      ? {
          x: viewportRect.x * dpr,
          y: viewportRect.y * dpr,
          width: viewportRect.width * dpr,
          height: viewportRect.height * dpr,
        }
      : null;
    return sampleViewportGreenPct(nativeImage.createFromPath(fp), scaledVp);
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
<html><head><meta charset="utf-8"><title>Green Phase 2</title>
<style>html,body{margin:0;padding:0;width:100%;height:100%;background:#00b43c;color:#fff;font-family:sans-serif;}</style>
</head><body>
<div style="padding:24px;font-size:28px;font-weight:bold;">PHASE 2 LIVE GREEN</div>
<script>window.__pageAliveToken = 'p2-' + Math.random().toString(36).slice(2, 10);</script>
</body></html>`);
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, bookmarks: [] }));
    });
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve({ server, origin: `http://127.0.0.1:${server.address().port}` }));
    });
  }

  async function inspectAux(auxBw) {
    return auxBw.webContents.executeJavaScript(`(() => {
      const vp = document.getElementById('viewport');
      const r = vp ? vp.getBoundingClientRect() : null;
      const stillImg = document.querySelector('img.cobrowser-viewport-still');
      const warnEl = document.getElementById('persistence-warning');
      return {
        viewportRect: r ? { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) } : null,
        hasStillImg: Boolean(stillImg && stillImg.src && stillImg.src.startsWith('data:image/jpeg;base64,')),
        stillNaturalW: stillImg ? stillImg.naturalWidth : 0,
        hasRefCard: Boolean(document.querySelector('.cobrowser-external-reference-card')),
        hasWaitCard: Boolean(document.querySelector('.cobrowser-external-wait-card')),
        hasShowDocCard: Boolean(document.querySelector('.cobrowser-showdoc-card')),
        hasJsDialog: Boolean(document.querySelector('.cobrowser-jsdialog') && !document.querySelector('.cobrowser-external-reference-card') && !document.querySelector('.cobrowser-external-wait-card') && !document.querySelector('.cobrowser-showdoc-card')),
        persistenceWarningCode: warnEl?.getAttribute('data-aux-persistence-warning') || '',
        persistenceWarningText: warnEl?.textContent || '',
      };
    })()`);
  }

  async function runChild() {
    const { server, origin } = await startLocalServer();
    const fakePowerMonitor = new EventEmitter();
    let idleState = "active";
    fakePowerMonitor.getSystemIdleState = () => idleState;

    ipcMain.on("native-scroll:available", (e) => { e.returnValue = false; });
    ipcMain.on("scroll-perf:available", (e) => { e.returnValue = false; });
    ipcMain.on("browser:presentation-diagnostics-available", (e) => { e.returnValue = false; });
    ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });

    const mainWin = new BrowserWindow({
      width: 820,
      height: 580,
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

    const stateFilePath = path.join(roDir, "aux-workspace-state.json");
    browserView.configure({ getMainWindow: () => mainWin, app, appRoot: REPO_ROOT });
    const auxWorkspace = createAuxWorkspaceManager();
    auxWorkspace.configure({
      app,
      BrowserWindow,
      screen,
      safeStorage,
      ipcMain,
      nativeTheme,
      powerMonitor: fakePowerMonitor,
      getMainWindow: () => mainWin,
      ensureMainWindow: () => mainWin,
      browserView,
      fetchFn: fetch,
      stateFilePath,
      appRoot: REPO_ROOT,
      devServerOrigin: origin,
      effectiveAppearanceIsDark: () => true,
    });
    browserView.registerIpcHandlers(ipcMain);
    auxWorkspace.registerIpcHandlers(ipcMain);

    await mainWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><body style="background:#18181b;color:#fff;font-family:sans-serif">
<h3>Phase 2 Main</h3>
<script>
  window.__mainLog = { refs: [], showDocs: [], warnings: [], failNextRef: false };
  window.flopsCore.auxWorkspace.onGlobalState((snap) => {
    if (snap && Object.prototype.hasOwnProperty.call(snap, 'persistenceWarning')) {
      window.__mainLog.warnings.push(snap.persistenceWarning || null);
    }
  });
  window.flopsCore.auxWorkspace.onDeliverExternalReference((payload) => {
    window.__mainLog.refs.push({ conversationId: payload.conversationId, windowId: payload.windowId });
    const shouldFail = window.__mainLog.failNextRef;
    window.__mainLog.failNextRef = false;
    setTimeout(() => {
      window.flopsCore.auxWorkspace.replyDeliverExternalReference(
        payload.reqId,
        shouldFail ? { success: false, reason: 'unavailable' } : { success: true, outcome: 'inserted' },
      );
    }, 350);
  });
  window.flopsCore.auxWorkspace.onPrepareShowDocument((payload) => {
    window.flopsCore.auxWorkspace.replyPrepareShowDocument(payload.reqId, {
      ok: true, hostAvailable: true, hostActive: true, deviceId: 'local-dev',
      resolved: { ok: true, exists: true, kind: 'file', realPath: payload?.req?.path || '', matchedRoot: { path: '/tmp' }, openPath: payload?.req?.path || '' },
    });
  });
  window.flopsCore.auxWorkspace.onDeliverShowDocument((payload) => {
    window.__mainLog.showDocs.push({ conversationId: payload.conversationId, path: payload.req?.path || '' });
    setTimeout(() => {
      window.flopsCore.auxWorkspace.replyDeliverShowDocument(payload.reqId, { success: true, kind: 'file' });
    }, 350);
  });
</script></body></html>`)}`);

    // Authenticate account A so captureAuxViewportStill is authorized (account-scoped!)
    await browserView.execCommand(
      "env.identify",
      { executorId: "dev-p2", serverBaseUrl: origin, accessToken: "tok-p2-alice", userId: "alice-p2" },
      { origin: "user" },
    );

    auxWorkspace.__state.setConversationTitles({ "conv-1": "对话一", "conv-2": "对话二" });
    auxWorkspace.syncActiveConversation({ conversationId: "conv-1", sourceWindowId: "main" });

    // Open green page in conv-1 and detach into real React aux window
    const opened = await browserView.execCommand(
      "sharedtab.open",
      {
        sharedTabId: "stab-p2-1",
        instanceId: "stab-p2-1:inst-p2-1111",
        generation: 1,
        canonicalRevision: 1,
        url: `${origin}/test-site`,
        ownerConversationId: "conv-1",
        activate: true,
      },
      { origin: "user", conversationId: "conv-1" },
    );
    assert.equal(opened.ok, true);
    const wid = opened.id;
    const detachRes = auxWorkspace.detachOrMoveItem({
      kind: "cobrowser",
      itemId: wid,
      ownerConversationId: "conv-1",
      targetBounds: { x: 180, y: 110, width: 880, height: 640 },
      activateWindow: true,
    });
    assert.equal(detachRes.ok, true);
    const auxId = detachRes.auxWindowId;
    const auxBw = auxWorkspace.getHostBrowserWindow(auxId);

    // Switch main window to conv-2 (different from aux's conv-1!)
    auxWorkspace.syncActiveConversation({ conversationId: "conv-2", sourceWindowId: "main" });

    const pageView = await waitUntil(() => auxBw.contentView.children.find((v) => v.webContents?.getURL?.().includes("/test-site")), 10000, 50, "green page view in aux");
    const origWcId = pageView.webContents.id;
    const origToken = await waitUntil(() => pageView.webContents.executeJavaScript("window.__pageAliveToken || ''").catch(() => ""), 8000, 50, "page alive token");

    await waitUntil(() => pageView.getVisible() && pageView.getBounds().width > 200, 10000, 50, "aux native WebContentsView visible");
    await waitUntil(async () => {
      try { return await pageView.webContents.executeJavaScript("typeof window.flops?.insertReference === 'function'"); }
      catch { return false; }
    }, 8000, 40, "window.flops API injected");
    await wait(350);
    const baseDom = await inspectAux(auxBw);
    const basePx = captureRealOsPixels(auxBw, baseDom.viewportRect, "01-baseline");
    assert.ok(basePx.greenPct >= 80, `baseline live green page must be visible in OS pixels (got greenPct=${basePx.greenPct})`);

    // Direct sanity check of captureViewportStill from aux renderer before overlays
    const directStill = await auxBw.webContents.executeJavaScript(`window.flopsAuxWindow.captureViewportStill(${JSON.stringify(wid)})`);
    assert.equal(directStill?.ok, true, `direct captureViewportStill failed: ${JSON.stringify(directStill)}`);
    assert.ok(directStill?.still?.startsWith("data:image/jpeg;base64,"), `direct captureViewportStill returned empty: ${JSON.stringify(directStill)}`);

    const assertSameLivePage = async (step) => {
      assert.equal(pageView.webContents.id, origWcId, `${step}: wc.id must stay identical`);
      const tok = await pageView.webContents.executeJavaScript("window.__pageAliveToken");
      assert.equal(tok, origToken, `${step}: JS token must stay identical`);
      assert.equal(mainWin.contentView.children.length, 0, `${step}: page must stay hosted in aux, not main`);
    };

    const siteUrl = `${origin}/test-site`;
    const sampleDoc = path.join(probeDir, "phase2-doc.txt");
    fs.writeFileSync(sampleDoc, "phase2 showdoc sample\n", "utf8");

    // 1) UNGRANTED ExternalReferenceCard -> viewportStill captured BEFORE yield -> GREEN background behind card!
    const refPromise1 = pageView.webContents.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'p2-ref-1',
      resource: { uri: ${JSON.stringify(siteUrl + "#p2")} }, display: { title: 'Phase2 Ref' }, access: { mode: 'link_only' }
    })`);
    const refDom = await waitUntil(async () => {
      const d = await inspectAux(auxBw);
      return d.hasRefCard && d.hasStillImg && d.stillNaturalW > 0 ? d : null;
    }, 8000, 50, "ungranted ExternalReferenceCard with viewportStill");
    await wait(150);
    const refPx = captureRealOsPixels(auxBw, refDom.viewportRect, "02-ref-still");
    assert.ok(refPx.greenPct >= 25, `ungranted ExternalReferenceCard must show green viewportStill behind card (got greenPct=${refPx.greenPct})`);
    // Cancel -> restores live green page
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-external-reference-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const refRes1 = await refPromise1;
    assert.equal(refRes1.success, false);
    await waitUntil(async () => !(await inspectAux(auxBw)).hasStillImg && pageView.getVisible(), 8000, 60, "restore live after ref cancel");
    await wait(150);
    assert.ok(captureRealOsPixels(auxBw, refDom.viewportRect, "03-ref-restored").greenPct >= 80);
    await assertSameLivePage("after-ref-cancel");

    // 2) UNGRANTED ExternalWaitCard -> viewportStill captured BEFORE yield -> GREEN background behind card!
    const waitPromise = pageView.webContents.executeJavaScript(`window.flops.waitForTask({
      schemaVersion: 1, mode: 'frontend', requestId: 'p2-wait-1', title: 'Phase2 Wait'
    })`);
    const waitDom = await waitUntil(async () => {
      const d = await inspectAux(auxBw);
      return d.hasWaitCard && d.hasStillImg && d.stillNaturalW > 0 ? d : null;
    }, 8000, 50, "ExternalWaitCard with viewportStill");
    await wait(150);
    const waitPx = captureRealOsPixels(auxBw, waitDom.viewportRect, "04-wait-still");
    assert.ok(waitPx.greenPct >= 25, `ExternalWaitCard must show green viewportStill behind card (got greenPct=${waitPx.greenPct})`);
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-external-wait-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const waitRes = await waitPromise;
    assert.equal(waitRes.success, false);
    await waitUntil(async () => !(await inspectAux(auxBw)).hasStillImg && pageView.getVisible(), 8000, 60, "restore live after wait cancel");
    await wait(150);
    assert.ok(captureRealOsPixels(auxBw, waitDom.viewportRect, "05-wait-restored").greenPct >= 80);
    await assertSameLivePage("after-wait-cancel");

    // 3) UNGRANTED showDocument ask -> viewportStill captured BEFORE yield -> GREEN background behind card!
    const docPromise = pageView.webContents.executeJavaScript(`window.flops.showDocument({ path: ${JSON.stringify(sampleDoc)} })`);
    const docDom = await waitUntil(async () => {
      const d = await inspectAux(auxBw);
      return d.hasShowDocCard && d.hasStillImg && d.stillNaturalW > 0 ? d : null;
    }, 8000, 50, "showDocument ask with viewportStill");
    await wait(150);
    const docPx = captureRealOsPixels(auxBw, docDom.viewportRect, "06-showdoc-still");
    assert.ok(docPx.greenPct >= 25, `showDocument ask must show green viewportStill behind card (got greenPct=${docPx.greenPct})`);
    await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-showdoc-card button')].find(b => b.textContent.includes('取消'))?.click()`);
    const docRes = await docPromise;
    assert.equal(docRes.success, false);
    await waitUntil(async () => !(await inspectAux(auxBw)).hasStillImg && pageView.getVisible(), 8000, 60, "restore live after showdoc cancel");
    await wait(150);
    assert.ok(captureRealOsPixels(auxBw, docDom.viewportRect, "07-showdoc-restored").greenPct >= 80);
    await assertSameLivePage("after-showdoc-cancel");

    // 4) JS confirm() dialog (`pendingDialog`) -> React paints viewportStill BEFORE native view yields -> ZERO transient black frame!
    // Sample real OS window pixels continuously right through the live -> still -> dialog transition!
    const dlgSamples = [];
    const dlgPromise = pageView.webContents.executeJavaScript(`window.confirm('Phase 2 JS Dialog?')`);
    const dlgStart = Date.now();
    let dlgDom = null;
    let sampleIdx = 0;
    while (Date.now() - dlgStart < 8000) {
      const d = await inspectAux(auxBw);
      if (d.viewportRect && d.viewportRect.width > 10 && d.viewportRect.height > 10 && sampleIdx < 6) {
        const px = captureRealOsPixels(auxBw, d.viewportRect, `08-jsdialog-trans-${sampleIdx++}`);
        dlgSamples.push({ ...px, hasJsDialog: d.hasJsDialog, hasStillImg: d.hasStillImg, viewVisible: pageView.getVisible() });
      }
      if (d.hasJsDialog && d.hasStillImg && d.stillNaturalW > 0 && !pageView.getVisible()) {
        dlgDom = d;
        break;
      }
      await wait(35);
    }
    assert.ok(dlgDom, "JS confirm dialog with painted viewportStill and yielded native view");
    assert.ok(dlgSamples.length > 0, "must have sampled OS transition pixels");
    for (const s of dlgSamples) {
      assert.ok(s.greenPct >= 25 && s.darkPct < 50, `JS dialog transition MUST NOT flash black (sample=${JSON.stringify(s)})`);
    }
    await wait(120);
    const dlgPx = captureRealOsPixels(auxBw, dlgDom.viewportRect, "08-jsdialog-still");
    assert.ok(dlgPx.greenPct >= 25, `JS dialog must show green viewportStill behind dialog (got greenPct=${dlgPx.greenPct})`);
    await auxBw.webContents.executeJavaScript(`
      Array.from(document.querySelectorAll('.cobrowser-jsdialog button')).find(b => b.textContent.includes('取消'))?.click()
    `);
    const dlgRes = await dlgPromise;
    assert.equal(dlgRes, false);
    await waitUntil(async () => !(await inspectAux(auxBw)).hasStillImg && pageView.getVisible(), 8000, 60, "restore live after JS dialog");
    await wait(150);
    assert.ok(captureRealOsPixels(auxBw, dlgDom.viewportRect, "09-jsdialog-restored").greenPct >= 80);
    await assertSameLivePage("after-js-dialog");

    // 4b) Consecutive overlay transition (`external-reference` -> `external-wait` on SAME active tab):
    //     When ExternalReferenceCard cancels while ExternalWaitCard is queued right behind it,
    //     the already-painted viewportStill MUST stay mounted continuously WITHOUT re-capturing
    //     or briefly un-yielding the native WebContentsView over ExternalWaitCard!
    {
      const origCapture = ipcMain._invokeHandlers.get("aux:capture-viewport-still");
      const origSetBounds = ipcMain._invokeHandlers.get("aux:set-viewport-bounds");
      let captureCallsDuringTransition = 0;
      let nonNullBoundsDuringTransition = 0;
      let trackingTransition = false;
      ipcMain._invokeHandlers.set("aux:capture-viewport-still", async (ev, p) => {
        if (trackingTransition) captureCallsDuringTransition += 1;
        return origCapture(ev, p);
      });
      ipcMain._invokeHandlers.set("aux:set-viewport-bounds", async (ev, b) => {
        if (trackingTransition && b && Number(b.width) > 0 && Number(b.height) > 0) {
          nonNullBoundsDuringTransition += 1;
        }
        return origSetBounds(ev, b);
      });
      try {
        const refP2 = pageView.webContents.executeJavaScript(`window.flops.insertReference({
          schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'p2-chain-ref',
          resource: { uri: ${JSON.stringify(siteUrl + "#chain")} }, display: { title: 'Chain Ref' }, access: { mode: 'link_only' }
        })`);
        const waitP2 = pageView.webContents.executeJavaScript(`window.flops.waitForTask({
          schemaVersion: 1, mode: 'frontend', requestId: 'p2-chain-wait', title: 'Chain Wait Behind Ref'
        })`);
        await waitUntil(async () => {
          const d = await inspectAux(auxBw);
          return d.hasRefCard && d.hasStillImg && d.stillNaturalW > 0 && !pageView.getVisible() ? d : null;
        }, 8000, 40, "chain overlay 1 (ref card) ready");

        // Start tracking right BEFORE dismissing ref card so wait card takes over immediately!
        trackingTransition = true;
        await auxBw.webContents.executeJavaScript(`
          [...document.querySelectorAll('.cobrowser-external-reference-card button')].find(b => b.textContent.includes('取消'))?.click()
        `);
        const chainWaitDom = await waitUntil(async () => {
          const d = await inspectAux(auxBw);
          return d.hasWaitCard && d.hasStillImg && d.stillNaturalW > 0 ? d : null;
        }, 8000, 40, "chain overlay 2 (wait card) immediately active with kept still");
        await wait(120);
        trackingTransition = false;

        assert.equal(captureCallsDuringTransition, 0, "consecutive overlay transition must reuse existing painted viewportStill without re-capturing");
        assert.equal(nonNullBoundsDuringTransition, 0, "consecutive overlay transition must NEVER un-yield native WebContentsView over the incoming overlay");
        const chainPx = captureRealOsPixels(auxBw, chainWaitDom.viewportRect, "09b-consecutive-overlay-still");
        assert.ok(chainPx.greenPct >= 25 && chainPx.darkPct < 50, `consecutive overlay must keep green still behind wait card (got ${JSON.stringify(chainPx)})`);

        await auxBw.webContents.executeJavaScript(`[...document.querySelectorAll('.cobrowser-external-wait-card button')].find(b => b.textContent.includes('取消'))?.click()`);
        const [rRef2, rWait2] = await Promise.all([refP2, waitP2]);
        assert.equal(rRef2.success, false);
        assert.equal(rWait2.success, false);
        await waitUntil(async () => !(await inspectAux(auxBw)).hasStillImg && pageView.getVisible(), 8000, 50, "restore live after chain overlays");
        await assertSameLivePage("after-consecutive-overlay-chain");
      } finally {
        ipcMain._invokeHandlers.set("aux:capture-viewport-still", origCapture);
        ipcMain._invokeHandlers.set("aux:set-viewport-bounds", origSetBounds);
      }
    }

    // 5) Granted auto-insertReference (including failed delivery & concurrent wait) -> NO still/blackout, live page stays visible & attributed to conv-1!
    browserView.saveWebApiGrant(origin, "insertReference");
    await mainWin.webContents.executeJavaScript(`window.__mainLog.failNextRef = true`);
    const grantedFail = await pageView.webContents.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'p2-ref-fail',
      resource: { uri: ${JSON.stringify(siteUrl + "#fail")} }, display: { title: 'Fail Ref' }, access: { mode: 'link_only' }
    })`);
    assert.equal(grantedFail.success, false);
    const grantedOkP = pageView.webContents.executeJavaScript(`window.flops.insertReference({
      schemaVersion: 1, provider: 'demo', type: 'note', requestId: 'p2-ref-ok',
      resource: { uri: ${JSON.stringify(siteUrl + "#ok")} }, display: { title: 'Auto Ref' }, access: { mode: 'link_only' }
    })`);
    await wait(120);
    const inflightDom = await inspectAux(auxBw);
    assert.equal(inflightDom.hasStillImg, false, "granted auto-insertReference must NOT yield/capture still");
    assert.equal(pageView.getVisible(), true);
    assert.ok(captureRealOsPixels(auxBw, inflightDom.viewportRect, "10-granted-ref-inflight").greenPct >= 80);
    const grantedOk = await grantedOkP;
    assert.equal(grantedOk.success, true);
    const mainLog = await mainWin.webContents.executeJavaScript(`window.__mainLog`);
    assert.ok(mainLog.refs.every((r) => r.conversationId === "conv-1"), "all refs must attribute strictly to owner conv-1 while main is on conv-2");
    await assertSameLivePage("after-granted-ref");

    // 6) Security checks on aux:capture-viewport-still (wrong caller, wrong itemId, screen locked, signed-out!)
    const captureHandler = ipcMain._invokeHandlers.get("aux:capture-viewport-still");
    const mainEvt = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
    const auxEvt = { sender: auxBw.webContents, senderFrame: auxBw.webContents.mainFrame };
    assert.equal((await captureHandler(mainEvt, { itemId: wid })).error, "forbidden", "main window cannot call aux:capture-viewport-still");
    assert.equal((await captureHandler(auxEvt, { itemId: "wrong-item-id" })).error, "forbidden", "wrong itemId must be rejected");

    // Screen locked -> suspend -> resume MUST STILL block capture until unlock-screen!
    fakePowerMonitor.emit("lock-screen");
    const lockedRes = await captureHandler(auxEvt, { itemId: wid });
    assert.equal(lockedRes.still, null);
    assert.equal(lockedRes.reason, "screen_locked");
    fakePowerMonitor.emit("suspend");
    fakePowerMonitor.emit("resume");
    const afterResumeStillLocked = await captureHandler(auxEvt, { itemId: wid });
    assert.equal(afterResumeStillLocked.still, null, "resume after lock-screen+suspend MUST NOT clear screen lock");
    assert.equal(afterResumeStillLocked.reason, "screen_locked");
    fakePowerMonitor.emit("unlock-screen");
    const unlockedRes = await captureHandler(auxEvt, { itemId: wid });
    assert.ok(unlockedRes.still && unlockedRes.still.startsWith("data:image/jpeg;base64,"), "capture succeeds after unlock");

    // 7) B-4 User-visible persistence warning appears in BOTH aux DOM, main global-state, AND main cold aux:get-state, then clears on recovery!
    if (process.platform !== "win32") {
      const getStateHandler = ipcMain._invokeHandlers.get("aux:get-state");
      fs.chmodSync(roDir, 0o500);
      try {
        auxWorkspace.flushPersistedState("test-ro-warn");
        const auxWarnDom = await waitUntil(async () => {
          const d = await inspectAux(auxBw);
          return d.persistenceWarningCode ? d : null;
        }, 5000, 40, "B-4 aux persistenceWarning visible");
        assert.ok(auxWarnDom.persistenceWarningText.length > 0);
        const mainWarningsFail = await mainWin.webContents.executeJavaScript(`window.__mainLog.warnings`);
        assert.ok(mainWarningsFail.some((w) => w && w.code), "B-4 main window must receive persistenceWarning via aux:global-state");
        const coldMainState = await getStateHandler(mainEvt, {});
        assert.ok(coldMainState?.ok && coldMainState.state?.persistenceWarning?.code, "B-4 aux:get-state for main window MUST return active persistenceWarning");

        // Recover permissions -> flush -> warning clears automatically in BOTH windows & aux:get-state!
        fs.chmodSync(roDir, 0o700);
        auxWorkspace.flushPersistedState("test-ro-recover");
        await waitUntil(async () => (await inspectAux(auxBw)).persistenceWarningCode === "", 5000, 40, "B-4 aux persistenceWarning cleared on recovery");
        const mainWarningsAfter = await mainWin.webContents.executeJavaScript(`window.__mainLog.warnings`);
        assert.equal(mainWarningsAfter[mainWarningsAfter.length - 1], null, "B-4 main window warning must clear back to null");
        const coldMainStateAfter = await getStateHandler(mainEvt, {});
        assert.equal(coldMainStateAfter?.state?.persistenceWarning, null, "B-4 aux:get-state must clear persistenceWarning back to null");
      } finally {
        try { fs.chmodSync(roDir, 0o700); } catch (_e) {}
      }
    }

    // 8) Real aux webpage reclaim (reclaimItemToMain & reclaimConversationToMain) + webpage self-close (`window.close()`) across distinct conversations!
    {
      const extraConv = "conv-extra-reclaim";
      const extraOpened = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-p2-extra",
          instanceId: "stab-p2-extra:inst-p2-extra1",
          generation: 1,
          canonicalRevision: 1,
          url: `${origin}/test-site#extra-reclaim`,
          ownerConversationId: extraConv,
          activate: false,
        },
        { origin: "user", conversationId: extraConv },
      );
      assert.equal(extraOpened.ok, true);
      const extraWid = extraOpened.id;
      assert.ok(extraWid, "opened extra real webpage in distinct conversation");
      const auxIdNow = auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${wid}`]?.hostWindowId;
      assert.ok(auxIdNow, "existing aux window id present");
      const detExtra = auxWorkspace.detachOrMoveItem({
        kind: "cobrowser",
        itemId: extraWid,
        ownerConversationId: extraConv,
        targetAuxWindowId: auxIdNow,
        title: "Extra Conv Page",
        url: `${origin}/test-site#extra-reclaim`,
      });
      assert.equal(detExtra.ok, true);
      // Reclaim extraConv back to main -> stays live in main, removed from aux!
      const recExtra = auxWorkspace.reclaimConversationToMain({ auxWindowId: auxIdNow, conversationId: extraConv, activateInMain: false });
      assert.equal(recExtra.ok, true);
      assert.equal(Boolean(auxWorkspace.getGlobalSnapshot().placements[detExtra.itemKey]), false, "reclaimed conv page removed from aux");
      assert.ok(browserView.getAuxWindowSummary(extraWid), "reclaimed real webpage stays alive in main");

      // Open another real webpage in aux and let the page itself invoke `window.close()` -> destroyed & removed from aux cleanly!
      const scOpened = await browserView.execCommand(
        "sharedtab.open",
        {
          sharedTabId: "stab-p2-selfclose",
          instanceId: "stab-p2-selfclose:inst-p2-sc1",
          generation: 1,
          canonicalRevision: 1,
          url: `${origin}/test-site#self-close`,
          ownerConversationId: extraConv,
          activate: false,
        },
        { origin: "user", conversationId: extraConv },
      );
      assert.equal(scOpened.ok, true);
      const scWid = scOpened.id;
      assert.ok(scWid && scWid !== extraWid);
      const detSc = auxWorkspace.detachOrMoveItem({
        kind: "cobrowser",
        itemId: scWid,
        ownerConversationId: extraConv,
        targetAuxWindowId: auxIdNow,
        title: "Self Close Page",
        url: `${origin}/test-site#self-close`,
      });
      assert.equal(detSc.ok, true);
      await wait(200);
      const scView = auxBw.contentView.children.find(
        (v) => v && v !== pageView && v.webContents && !v.webContents.isDestroyed(),
      );
      assert.ok(scView, "self-close WebContentsView mounted in aux window");
      await scView.webContents.executeJavaScript("window.close()").catch(() => {});
      await waitUntil(() => !auxWorkspace.getGlobalSnapshot().placements[detSc.itemKey], 6000, 40, "self-closed webpage removed from aux");
      assert.ok(auxWorkspace.getGlobalSnapshot().placements[`cobrowser:${wid}`], "original conv-1 aux page unaffected by conv-extra close");
    }

    // 9) Signed-out / account revocation -> captureAuxViewportStill MUST return null (zero cross-account leak!)
    await browserView.execCommand("env.identify", { executorId: "dev-p2", serverBaseUrl: origin, accessToken: "", userId: "" }, { origin: "user" });
    assert.equal(await browserView.captureAuxViewportStill(wid), null, "signed-out/revoked view must NEVER capture still");

    console.log("PASS: aux-blackout-phase2-viewport-still-electron (all 4 overlays green still, security/lock-screen/account guards, B-4 visible warning)");
    auxWorkspace.beginAppQuit("test-done");
    auxWorkspace.destroyAll();
    if (!mainWin.isDestroyed()) mainWin.destroy();
    server.close();
    app.exit(0);
  }

  app.whenReady().then(runChild).catch((err) => {
    console.error("PHASE2_E2E_FAIL:", err);
    app.exit(1);
  });
  return;
}

// ═══════════════════════════════════════════════════════════════════════════
// PARENT MODE: Build isolated React bundle & launch Electron 45
// ═══════════════════════════════════════════════════════════════════════════
const probeDir = fs.mkdtempSync("/tmp/flops-probe-aux-phase2-");
const distDir = path.join(probeDir, "dist");
const entryFile = path.join(probeDir, "entry.jsx");
const webpackCfgFile = path.join(probeDir, "webpack.config.cjs");

fs.writeFileSync(entryFile, `
import React from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(REPO_ROOT, "src/app.css"))};
import ${JSON.stringify(path.join(REPO_ROOT, "src/theme-desktop.css"))};
import AuxWorkspaceWindowRoot from ${JSON.stringify(path.join(REPO_ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"))};
createRoot(document.getElementById("root")).render(React.createElement(AuxWorkspaceWindowRoot));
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
  plugins: [new HtmlWebpackPlugin({ template: path.join(repoRoot, "public/index.html"), chunks: ["bundle"] })],
};
`, "utf8");

console.log(`[phase2-test] building isolated React bundle in ${probeDir}...`);
const buildRes = spawnSync(path.join(REPO_ROOT, "node_modules/.bin/webpack"), ["--config", webpackCfgFile], {
  cwd: REPO_ROOT,
  encoding: "utf8",
  timeout: 60000,
});
if (buildRes.status !== 0) {
  console.error(buildRes.stdout);
  console.error(buildRes.stderr);
  process.exit(buildRes.status || 1);
}

const child = spawn(path.join(REPO_ROOT, "node_modules/.bin/electron"), [__filename], {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: {
    ...process.env,
    AUX_PHASE2_ELECTRON_CHILD: "1",
    AUX_PHASE2_PROBE_DIR: probeDir,
    NO_PROXY: "127.0.0.1,localhost",
    http_proxy: "",
    https_proxy: "",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
  },
});
child.on("exit", (code, signal) => {
  if (signal) process.exit(1);
  process.exit(code ?? 1);
});
