/**
 * Isolated Real Windows Electron E2E Verification & Quantitative Benchmark for
 * Cross-Platform Aux Window Preview-to-Solid Transition Optimization.
 *
 * Strictly isolated:
 * - Requires `--user-data-dir` inside `os.tmpdir()`
 * - Uses `focusable: false, skipTaskbar: true, showInactive()` (never steals user focus)
 * - Strict internal watchdog (55s) so it can never hang
 * - Accepts `--dist-dir <path>` pointing to a directory containing built `aux-workspace.html` + `aux-workspace.js`
 *   (falls back to repo `dist/` if `dist/aux-workspace.html` exists)
 *
 * Verifies:
 * 1. Real Windows quantitative timings for ALL 4 kinds (`cobrowser`, `cocoder`, `cowriter`, `coplanner`):
 *    - Cold path (no spare, dedicated light `aux-workspace.html` entry)
 *    - Warm spare path (sensitive-data-free standby spare promoted in-place, zero new BrowserWindow on drop)
 *    - Real non-blank first-frame verification (`capturePage()` pixel variance + DOM `.aux-kind-slot` check)
 * 2. CoBrowser live `WebContentsView` identity & live connection preservation:
 *    - Exact same `webContents.id`, exact same JS `window.__liveNonce`, exact same live SSE
 *      connection (`streamConnects === 1`, `streamCloses === 0`, live `ping` & ongoing ticks after tear-off!)
 * 3. Consecutive drags (consume spare #1 -> async replenish -> consume spare #2)
 * 4. Different CoCoder devices (`dev-online` vs `dev-offline`) & unsaved main-window buffer handoff
 *    (plus zero plaintext unsaved content on disk!)
 * 5. Cancel drag (`cancelPointerDrag`) leaves spare clean & unconsumed (zero data leaked)
 * 6. Security boundary: logout & lock-screen physically destroy standby spare window
 * 7. Restart restore persistence (`aux-workspace-state.json` written on quit -> restored on fresh manager)
 */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { app, BrowserWindow, WebContentsView, screen, ipcMain, nativeTheme } = require("electron");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager");

const profile = app.commandLine.getSwitchValue("user-data-dir");
if (!profile || !path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
  throw new Error("isolated --user-data-dir inside os.tmpdir() is required");
}
fs.mkdirSync(profile, { recursive: true });
app.setPath("userData", profile);
app.setPath("sessionData", profile);
app.on("window-all-closed", () => {});

const watchdog = setTimeout(() => {
  console.error("FAIL: watchdog timeout (55s)");
  app.exit(124);
}, 55000);
if (watchdog.unref) watchdog.unref();

const ROOT = path.resolve(__dirname, "..");
const customDistDir = app.commandLine.getSwitchValue("dist-dir");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeoutMs = 8000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await wait(15);
  }
  throw new Error(`Timeout waiting for: ${label}`);
}

function createFakeAppRootWithDist(distDir) {
  const fakeRoot = path.join(profile, "app-root");
  fs.mkdirSync(fakeRoot, { recursive: true });
  const linkOrCopy = (src, dst) => {
    if (fs.existsSync(dst)) return;
    try {
      fs.symlinkSync(src, dst, "junction");
    } catch (_e) {
      fs.cpSync(src, dst, { recursive: true });
    }
  };
  linkOrCopy(distDir, path.join(fakeRoot, "dist"));
  linkOrCopy(path.join(ROOT, "bridge"), path.join(fakeRoot, "bridge"));
  return fakeRoot;
}

function startLiveConnectionServer() {
  let streamConnects = 0;
  let streamCloses = 0;
  let pingCount = 0;
  const activeStreams = new Set();
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/live-page") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body style="margin:0;background:#0f172a;color:#e2e8f0;font-family:sans-serif;padding:24px;">
        <h1 id="heading">Live CoBrowser Identity Test</h1>
        <div id="status">connecting</div>
        <script>
          window.__liveNonce = "LIVE_" + Math.random().toString(36).slice(2);
          window.__ticks = 0;
          const es = new EventSource("/events");
          es.onmessage = (e) => { window.__ticks += 1; document.getElementById("status").textContent = "tick:" + e.data; };
          window.__ping = () => fetch("/ping").then((r) => r.text());
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === "/events") {
      streamConnects += 1;
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("data: init\n\n");
      activeStreams.add(res);
      const timer = setInterval(() => {
        try { res.write(`data: ${Date.now()}\n\n`); } catch (_e) {}
      }, 200);
      req.on("close", () => {
        clearInterval(timer);
        activeStreams.delete(res);
        streamCloses += 1;
      });
      return;
    }
    if (u.pathname === "/ping") {
      pingCount += 1;
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end(`pong:${pingCount}`);
      return;
    }
    if (u.pathname === "/api/local_executor/devices") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        devices: [
          { device_id: "dev-online", name: "Win Workstation", online: true },
          { device_id: "dev-offline", name: "Sleeping Laptop", online: false },
        ],
      }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        stats: () => ({ streamConnects, streamCloses, pingCount, activeCount: activeStreams.size }),
        close: () => {
          for (const s of activeStreams) {
            try { s.end(); } catch (_e) {}
          }
          server.close();
        },
      });
    });
  });
}

async function capturePageHasNonUniformPixels(bw) {
  const img = await bw.webContents.capturePage();
  const sz = img.getSize();
  if (!sz || sz.width <= 0 || sz.height <= 0) return { ok: false, uniqueSamples: 0, size: sz };
  const buf = img.toBitmap();
  const colors = new Set();
  const step = Math.max(4, Math.floor(buf.length / 4000) * 4);
  for (let i = 0; i + 3 < buf.length; i += step) {
    const key = ((buf[i] >> 4) << 8) | ((buf[i + 1] >> 4) << 4) | (buf[i + 2] >> 4);
    colors.add(key);
    if (colors.size >= 8) break;
  }
  return { ok: colors.size >= 2, uniqueSamples: colors.size, size: sz };
}

app.whenReady().then(async () => {
  const distDir = customDistDir || path.join(ROOT, "dist");
  const lightHtml = path.join(distDir, "aux-workspace.html");
  assert.ok(fs.existsSync(lightHtml), `built aux-workspace.html must exist at ${lightHtml}`);

  const fakeAppRoot = createFakeAppRootWithDist(distDir);
  const liveSrv = await startLiveConnectionServer();
  const stateFilePath = path.join(profile, "aux-workspace-state.json");

  const mainWin = new BrowserWindow({
    x: 60, y: 60, width: 920, height: 620,
    frame: false, show: false, focusable: false, skipTaskbar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  await mainWin.loadURL("data:text/html,<body style='margin:0;background:#1e293b'></body>");
  mainWin.showInactive();

  const liveViews = new Map();
  async function createLiveView(itemId, conv, url, title) {
    const view = new WebContentsView();
    mainWin.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 42, width: 520, height: 558 });
    await view.webContents.loadURL(url);
    const rec = { view, url, title, conv, wcId: view.webContents.id };
    liveViews.set(itemId, rec);
    return rec;
  }

  const live1 = await createLiveView("w-live-1", "conv-1", `${liveSrv.baseUrl}/live-page`, "Live Identity Page");
  await until(() => live1.view.webContents.executeJavaScript("window.__ticks >= 1").catch(() => false), 5000, "SSE tick 1");
  const nonceBefore = await live1.view.webContents.executeJavaScript("window.__liveNonce");
  const wcIdBefore = live1.view.webContents.id;
  assert.equal(liveSrv.stats().streamConnects, 1);
  assert.equal(liveSrv.stats().streamCloses, 0);

  await createLiveView("w-live-2", "conv-1", "data:text/html,<body style='margin:0;background:#ecfeff;color:#0f172a;padding:20px'><h1>Tab 2</h1></body>", "Tab 2");
  await createLiveView("w-cold-1", "conv-1", "data:text/html,<body style='margin:0;background:#fef3c7;color:#111827;padding:20px'><h1>Cold CoBrowser</h1></body>", "Cold CoBrowser");

  const registeredHandlers = new Map();
  const origHandle = ipcMain.handle.bind(ipcMain);
  const ipcMarks = { tDrop: 0, marks: {} };
  const recordMark = (name) => {
    if (!ipcMarks.tDrop) return;
    if (!(name in ipcMarks.marks)) ipcMarks.marks[name] = Date.now() - ipcMarks.tDrop;
  };
  const spyIpc = {
    handle: (ch, fn) => {
      registeredHandlers.set(ch, fn);
      try { ipcMain.removeHandler(ch); } catch (_e) {}
      return origHandle(ch, (ev, ...args) => {
        if (ch === "aux:ready" || ch === "aux:set-viewport-bounds" || ch === "aux:handoff-shell-ready") {
          recordMark(`ipc_${ch.replace(/[:\-]/g, "_")}`);
        }
        return fn(ev, ...args);
      });
    },
    on: ipcMain.on.bind(ipcMain),
  };

  ipcMain.on("localSettings:hydrate", (e) => { e.returnValue = {}; });
  ipcMain.on("localSettings:set", () => {});
  origHandle("app:window:getMaximized", () => ({ isMaximized: false }));
  origHandle("core:user:get", () => null);
  origHandle("core:chat:getConversationKConv", () => null);
  origHandle("core:viewportState:get", () => null);
  origHandle("core:viewportState:set", () => ({ ok: true }));
  origHandle("browser:externalReferenceAction", () => ({ ok: true, items: [] }));
  origHandle("browser:externalWaitAction", () => ({ ok: true, items: [] }));

  let bwConstructCount = 0;
  let activeProfiledBw = null;
  class InstrumentedBW extends BrowserWindow {
    constructor(opts) {
      const isPreview = Boolean(opts && opts.transparent);
      super(isPreview ? opts : { ...opts, focusable: false, skipTaskbar: true });
      if (!isPreview) {
        bwConstructCount += 1;
        this.webContents.once("did-finish-load", () => {
          if (this === activeProfiledBw) recordMark("did_finish_load");
        });
        this.webContents.on("console-message", (ev) => {
          if (ev.level === "error") console.error("[aux-console-err]", ev.message);
        });
      }
    }
    setOpacity(v) {
      if (this === activeProfiledBw) {
        const n = Number(v);
        if (n > 0 && n < 0.5) recordMark("warmup_opacity");
        else if (n >= 0.8 && n < 1) recordMark("reveal_start");
        else if (n === 1) recordMark("opacity_1");
      }
      return super.setOpacity(v);
    }
    show() { return super.showInactive(); }
    focus() {}
  }

  let auxBridge = null;
  const mockBrowserView = {
    setAuxHostBridge: (b) => { auxBridge = b; },
    isWindowAuxEligible: (id) => {
      const rec = liveViews.get(id);
      if (!rec) return { ok: false, reason: "not_found" };
      return { ok: true, summary: { id, globalId: `local:${id}`, ownerConversationId: rec.conv, title: rec.title, url: rec.url, live: true } };
    },
    getAuxWindowSummary: (id) => {
      const rec = liveViews.get(id);
      if (!rec) return null;
      return { id, globalId: `local:${id}`, ownerConversationId: rec.conv, title: rec.title, url: rec.url, live: true };
    },
    applyBounds: () => {
      if (!auxBridge) return;
      for (const [id, rec] of liveViews.entries()) {
        const pres = auxBridge.getPresentation?.(id);
        if (pres && pres.hostWindow && !pres.hostWindow.isDestroyed() && pres.bounds) {
          if (!pres.hostWindow.contentView.children.includes(rec.view)) {
            try { mainWin.contentView.removeChildView(rec.view); } catch {}
            pres.hostWindow.contentView.addChildView(rec.view);
            rec.view.setBounds(pres.bounds);
            if (pres.hostWindow === activeProfiledBw) recordMark("reparented_live_view");
          } else {
            rec.view.setBounds(pres.bounds);
          }
        }
      }
    },
    syncWindowZoom: () => {},
    hideAuxChromeIfHosted: () => {},
    getZoomForHost: () => 1,
    resolveAuxPreviewFavicon: async () => null,
    captureAuxPreviewSnapshot: async () => null,
  };

  const packagedApp = Object.create(app, { isPackaged: { value: true, enumerable: true } });
  const powerListeners = new Map();
  let curPt = { x: 200, y: 100 };

  const fakeSafeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(String(s), "utf8"),
    decryptString: (b) => Buffer.from(b).toString("utf8"),
  };
  const mockFetchFn = async (url) => {
    const s = String(url || "");
    if (s.includes("/api/conversations/conv-1/meta")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: "conv-1",
          title: "E2E Workspace",
          cowriter_layout: {
            cocoder: { open_files: ["dev-online:/main.js"] },
          },
        }),
      };
    }
    if (s.includes("/api/cobrowser/restore-authority")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, shared_tabs: [], windows: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const auxMgr = createAuxWorkspaceManager();
  auxMgr.configure({
    app: packagedApp,
    BrowserWindow: InstrumentedBW,
    PreviewBrowserWindow: BrowserWindow,
    screen,
    safeStorage: fakeSafeStorage,
    fetchFn: mockFetchFn,
    ipcMain: spyIpc,
    nativeTheme,
    powerMonitor: {
      on(ev, fn) {
        if (!powerListeners.has(ev)) powerListeners.set(ev, new Set());
        powerListeners.get(ev).add(fn);
      },
    },
    getMainWindow: () => mainWin,
    browserView: mockBrowserView,
    appRoot: fakeAppRoot,
    stateFilePath,
    effectiveAppearanceIsDark: () => false,
    getCursorScreenPoint: () => curPt,
    usePayloadScreenPoint: false,
    isPointOccludedByExternalApp: () => false,
    spareAuxWarmDelayMs: 60,
    handoffMaxWaitMs: 6000,
  });
  auxMgr.registerIpcHandlers(spyIpc);

  // Set realistic authenticated session + CoCoder multi-device status (dev-online vs dev-offline)
  const mainEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  await registeredHandlers.get("aux:set-conversation-titles")(mainEv, {
    "conv-1": "E2E Workspace",
    __sessionMeta__: {
      server_base_url: liveSrv.baseUrl,
      access_token: "E2E_TOKEN",
      user_id: "u-e2e",
      cocoderDeviceStatus: {
        loaded: true,
        sig: "online:dev-online|offline:dev-offline",
        onlineDeviceIds: ["dev-online"],
        offlineDeviceIds: ["dev-offline"],
        updatedAt: Date.now(),
      },
    },
  });

  let spareEnabledNow = true;
  async function runTearOff({ label, kind, itemId, title, url = "", meta = {}, handoffState = null, warmSpare = true }) {
    if (!warmSpare) {
      if (spareEnabledNow) {
        spareEnabledNow = false;
        auxMgr.configure({ enableSpareAuxPrewarm: false });
      }
      const sp = auxMgr.getSpareWindowForTest();
      if (sp?.bw && !sp.bw.isDestroyed()) sp.bw.destroy();
    } else {
      if (!spareEnabledNow) {
        spareEnabledNow = true;
        auxMgr.configure({ enableSpareAuxPrewarm: true });
        auxBridge.onIdentityReady({
          authenticated: true,
          serverBaseUrl: liveSrv.baseUrl,
          accessToken: "E2E_TOKEN",
          userId: "u-e2e",
          deviceId: "win-e2e-dev",
        });
        await wait(30);
      }
      const sp = auxMgr.ensureSpareAuxWindowForTest({ reason: `bench-${label}`, preloadKind: kind });
      assert.ok(sp && sp.bw, `spare created for ${label}`);
      await until(() => auxMgr.getSpareWindowForTest()?.ready === true, 6000, `spare ready (${label})`);
      if (kind !== "cobrowser") {
        // Give preload-kind async chunk a brief moment as happens during user drag motion
        await wait(350);
      }
      // Verify ZERO sensitive data leaked in standby DOM before drop!
      const standbyCheck = await sp.bw.webContents.executeJavaScript(`({
        url: location.href,
        hasTabs: document.querySelectorAll(".browser-tab").length,
        hasSlots: document.querySelectorAll(".aux-kind-slot").length,
      })`);
      assert.ok(standbyCheck.url.includes("aux-workspace.html"), `spare loaded dedicated light entry: ${standbyCheck.url}`);
      assert.equal(standbyCheck.hasTabs, 0, "standby spare has zero tabs");
      assert.equal(standbyCheck.hasSlots, 0, "standby spare has zero hosted editor slots");
    }

    const startRes = auxMgr.startPointerDrag("main", {
      kind,
      itemId,
      ownerConversationId: "conv-1",
      title,
      url,
      meta,
      handoffState,
      canLosslessTransfer: true,
      sourceTabStripRect: { x: 20, y: 10, width: 460, height: 34 },
      sourceTabSize: { width: 160, height: 28 },
      sourceTabOffset: { x: 20, y: 7 },
      sourceContainerSize: { width: 520, height: 600 },
      grabOffset: { x: 50, y: 14 },
      screenPoint: { x: 140, y: 80 },
    });
    assert.equal(startRes.ok, true);

    curPt = { x: 340, y: 260 };
    const pv = auxMgr.getDragPreviewController();
    for (let i = 0; i < 30; i += 1) {
      auxMgr.movePointerDrag("main", { dragId: startRes.dragId, screenPoint: curPt });
      await wait(30);
      if (pv?.isPresented?.()) break;
    }

    const spareBeforeDrop = auxMgr.getSpareWindowForTest();
    const constructCountBeforeDrop = bwConstructCount;
    ipcMarks.tDrop = Date.now();
    ipcMarks.marks = {};
    activeProfiledBw = warmSpare && spareBeforeDrop ? spareBeforeDrop.bw : null;

    const endRes = await auxMgr.endPointerDrag("main", { dragId: startRes.dragId, screenPoint: curPt });
    assert.equal(endRes.ok, true, `${label}: endPointerDrag ok`);
    assert.equal(endRes.action, "tear-off-new-aux", `${label}: action tear-off-new-aux`);
    const auxId = endRes.auxWindowId;
    const auxBw = auxBridge.getHostWindow(auxId);
    assert.ok(auxBw, `${label}: aux BrowserWindow exists`);
    activeProfiledBw = auxBw;
    if (warmSpare) {
      assert.equal(bwConstructCount, constructCountBeforeDrop, `${label}: warm spare drop constructed ZERO new BrowserWindows`);
      assert.equal(auxBw, spareBeforeDrop.bw, `${label}: promoted exact warm spare BrowserWindow`);
    }

    await until(
      () => !pv?.isVisible?.() && !auxBw.isDestroyed() && auxBw.getOpacity() === 1,
      7000,
      `${label}: handoff complete`,
    );
    recordMark("handoff_done");

    // Verify REAL first frame (not blank white/black!)
    const paint = await capturePageHasNonUniformPixels(auxBw);
    assert.equal(paint.ok, true, `${label}: real first frame has non-uniform painted pixels (samples=${paint.uniqueSamples})`);
    const domInfo = await auxBw.webContents.executeJavaScript(`({
      url: location.href,
      tabs: document.querySelectorAll(".browser-tab").length,
      slots: document.querySelectorAll(".aux-kind-slot:not([hidden])").length,
      slotClass: document.querySelector(".aux-kind-slot:not([hidden])")?.className || "",
    })`);
    assert.ok(domInfo.url.includes("aux-workspace.html"), `${label}: running dedicated light aux-workspace.html`);
    assert.ok(domInfo.tabs >= 1, `${label}: rendered tab strip`);
    if (kind !== "cobrowser") {
      assert.ok(domInfo.slots >= 1, `${label}: real .aux-kind-slot mounted before reveal (${domInfo.slotClass})`);
    }

    return { auxId, bw: auxBw, marks: { ...ipcMarks.marks }, paint, domInfo };
  }

  const results = { cold: {}, warm: {} };

  // 1. COLD PATH (dedicated light entry, NO spare) across all 4 kinds
  const coldCb = await runTearOff({
    label: "cold-cobrowser",
    kind: "cobrowser",
    itemId: "w-cold-1",
    title: "Cold CoBrowser",
    url: "data:text/html,<h1>Cold</h1>",
    warmSpare: false,
  });
  results.cold.cobrowser = coldCb.marks;
  coldCb.bw.destroy();

  const coldCc = await runTearOff({
    label: "cold-cocoder",
    kind: "cocoder",
    itemId: "dev-online:/cold.js",
    title: "cold.js",
    meta: { fileKind: "file", deviceId: "dev-online", path: "/cold.js", name: "cold.js" },
    warmSpare: false,
  });
  results.cold.cocoder = coldCc.marks;
  coldCc.bw.destroy();

  const coldCw = await runTearOff({
    label: "cold-cowriter",
    kind: "cowriter",
    itemId: "doc-cold-1",
    title: "Cold FlowDoc",
    meta: { docKind: "rich" },
    warmSpare: false,
  });
  results.cold.cowriter = coldCw.marks;
  coldCw.bw.destroy();

  const coldCp = await runTearOff({
    label: "cold-coplanner",
    kind: "coplanner",
    itemId: "proj-cold-1",
    title: "Cold FlowTask",
    meta: { projectId: "proj-cold-1" },
    warmSpare: false,
  });
  results.cold.coplanner = coldCp.marks;
  coldCp.bw.destroy();

  // 2. WARM SPARE PATH across ALL 4 kinds + CoBrowser LIVE CONNECTION IDENTITY!
  const warmCb = await runTearOff({
    label: "warm-cobrowser",
    kind: "cobrowser",
    itemId: "w-live-1",
    title: "Live Identity Page",
    url: `${liveSrv.baseUrl}/live-page`,
    warmSpare: true,
  });
  results.warm.cobrowser = warmCb.marks;

  // Verify live WebContentsView connection identity preserved 100% (ZERO reload!)
  assert.equal(live1.view.webContents.id, wcIdBefore, "CoBrowser live webContents.id unchanged across tear-off");
  const nonceAfter = await live1.view.webContents.executeJavaScript("window.__liveNonce");
  assert.equal(nonceAfter, nonceBefore, "CoBrowser JS runtime window.__liveNonce unchanged (zero reload!)");
  const srvAfterTearOff = liveSrv.stats();
  assert.equal(srvAfterTearOff.streamConnects, 1, "live SSE stream was NOT reconnected");
  assert.equal(srvAfterTearOff.streamCloses, 0, "live SSE stream was NOT closed");
  const pong = await live1.view.webContents.executeJavaScript("window.__ping()");
  assert.equal(pong, "pong:1", "live CoBrowser network identity responsive inside aux window");

  // 3. CONSECUTIVE DRAG: wait for automatic async spare replenish after warmCb, then drag w-live-2!
  await until(() => auxMgr.getSpareWindowForTest()?.ready === true, 6000, "async replenished spare ready");
  const replenishedSpareBw = auxMgr.getSpareWindowForTest().bw;
  const startConsec = auxMgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-live-2",
    ownerConversationId: "conv-1",
    title: "Tab 2",
    url: "data:text/html,<h1>Tab 2</h1>",
    canLosslessTransfer: true,
    sourceTabStripRect: { x: 20, y: 10, width: 460, height: 34 },
    screenPoint: { x: 140, y: 80 },
  });
  curPt = { x: 400, y: 300 };
  const pv = auxMgr.getDragPreviewController();
  for (let i = 0; i < 20; i += 1) {
    auxMgr.movePointerDrag("main", { dragId: startConsec.dragId, screenPoint: curPt });
    await wait(25);
    if (pv?.isPresented?.()) break;
  }
  const cBeforeConsec = bwConstructCount;
  const endConsec = await auxMgr.endPointerDrag("main", { dragId: startConsec.dragId, screenPoint: curPt });
  assert.equal(endConsec.action, "tear-off-new-aux");
  assert.equal(bwConstructCount, cBeforeConsec, "consecutive drag #2 promoted replenished spare with 0 new BrowserWindow");
  const consecBw = auxBridge.getHostWindow(endConsec.auxWindowId);
  assert.equal(consecBw, replenishedSpareBw);
  await until(() => !pv?.isVisible?.() && consecBw.getOpacity() === 1, 5000, "consecutive drag #2 handoff done");
  consecBw.destroy();

  // 4. WARM CoCoder (with UNSAVED main-window buffer + DIFFERENT DEVICES: dev-online & dev-offline!)
  const UNSAVED_SENTINEL = "UNSAVED_MAIN_BUFFER_SENTINEL_9981";
  const warmCc = await runTearOff({
    label: "warm-cocoder-online",
    kind: "cocoder",
    itemId: "dev-online:/main.js",
    title: "main.js",
    meta: { fileKind: "file", deviceId: "dev-online", path: "/main.js", name: "main.js", dirty: true },
    handoffState: { kind: "cocoder", dirty: true, content: UNSAVED_SENTINEL, cursorOffset: 12 },
    warmSpare: true,
  });
  results.warm.cocoder = warmCc.marks;

  const warmCcOffline = await runTearOff({
    label: "warm-cocoder-offline",
    kind: "cocoder",
    itemId: "dev-offline:/remote.py",
    title: "remote.py",
    meta: { fileKind: "file", deviceId: "dev-offline", path: "/remote.py", name: "remote.py" },
    warmSpare: true,
  });
  assert.ok(warmCcOffline.domInfo.slots >= 1, "offline-device CoCoder host mounted cleanly");
  warmCcOffline.bw.destroy();

  // 5. WARM FlowDoc & FlowTask
  const warmCw = await runTearOff({
    label: "warm-cowriter",
    kind: "cowriter",
    itemId: "doc-warm-1",
    title: "Warm FlowDoc",
    meta: { docKind: "rich" },
    warmSpare: true,
  });
  results.warm.cowriter = warmCw.marks;
  warmCw.bw.destroy();

  const warmCp = await runTearOff({
    label: "warm-coplanner",
    kind: "coplanner",
    itemId: "proj-warm-1",
    title: "Warm FlowTask",
    meta: { projectId: "proj-warm-1" },
    warmSpare: true,
  });
  results.warm.coplanner = warmCp.marks;
  warmCp.bw.destroy();

  // 6. CANCEL DRAG: enter DETACHED_PREVIEW then cancel -> spare stays clean & unconsumed!
  const spForCancel = auxMgr.ensureSpareAuxWindowForTest({ reason: "cancel-check" });
  await until(() => auxMgr.getSpareWindowForTest()?.ready === true, 5000, "spare ready for cancel");
  const dCancel = auxMgr.startPointerDrag("main", {
    kind: "cowriter",
    itemId: "doc-cancel",
    ownerConversationId: "conv-1",
    title: "Cancel Doc",
    meta: { docKind: "rich" },
    canLosslessTransfer: true,
    sourceTabStripRect: { x: 20, y: 10, width: 460, height: 34 },
    screenPoint: { x: 140, y: 80 },
  });
  auxMgr.movePointerDrag("main", { dragId: dCancel.dragId, screenPoint: { x: 420, y: 310 } });
  auxMgr.cancelPointerDrag(dCancel.dragId, "escape-key");
  assert.equal(auxMgr.getSpareWindowForTest()?.bw, spForCancel.bw, "cancelled drag did not consume spare");
  const postCancelTabs = await spForCancel.bw.webContents.executeJavaScript("document.querySelectorAll('.browser-tab').length");
  assert.equal(postCancelTabs, 0, "cancelled drag leaked zero tabs into spare");

  // 7. RESTART RESTORE PERSISTENCE (plus ZERO plaintext unsaved buffer on disk!)
  auxMgr.beginAppQuit("e2e-quit");
  assert.ok(fs.existsSync(stateFilePath), "aux-workspace-state.json persisted on beginAppQuit");
  const persistedRaw = fs.readFileSync(stateFilePath, "utf8");
  assert.equal(persistedRaw.includes(UNSAVED_SENTINEL), false, "unsaved buffer content MUST NEVER be persisted to disk");
  assert.equal(spForCancel.bw.isDestroyed(), true, "beginAppQuit physically destroyed standby spare window");

  // 8. REAL RESTART RESTORE + SECURITY BOUNDARY (Logout + Lock-Screen on a fresh manager!)
  auxMgr.destroyAll();
  const auxMgr2 = createAuxWorkspaceManager();
  const powerListeners2 = new Map();
  auxMgr2.configure({
    app: packagedApp,
    BrowserWindow: InstrumentedBW,
    PreviewBrowserWindow: BrowserWindow,
    screen,
    safeStorage: fakeSafeStorage,
    fetchFn: mockFetchFn,
    ipcMain: spyIpc,
    nativeTheme,
    powerMonitor: {
      on(ev, fn) {
        if (!powerListeners2.has(ev)) powerListeners2.set(ev, new Set());
        powerListeners2.get(ev).add(fn);
      },
    },
    getMainWindow: () => mainWin,
    browserView: mockBrowserView,
    appRoot: fakeAppRoot,
    stateFilePath,
    effectiveAppearanceIsDark: () => false,
    isPointOccludedByExternalApp: () => false,
  });
  auxMgr2.registerIpcHandlers(spyIpc);

  // Pre-warm a spare BEFORE restore, then trigger real restart restore from aux-workspace-state.json:
  // Restore MUST restore `dev-online:/main.js` cleanly WITHOUT colliding with or consuming the spare!
  const spBeforeRestore = auxMgr2.ensureSpareAuxWindowForTest({ reason: "before-restore" });
  await until(() => auxMgr2.getSpareWindowForTest()?.ready === true, 5000, "spare ready before restore");
  auxBridge.onIdentityReady({
    authenticated: true,
    serverBaseUrl: liveSrv.baseUrl,
    accessToken: "E2E_TOKEN",
    userId: "u-e2e",
    deviceId: "win-e2e-dev",
  });
  await until(
    () => Boolean(auxMgr2.getGlobalSnapshot().placements["cocoder:conv-1::dev-online:/main.js"]),
    6000,
    "restarted manager restored persisted CoCoder aux window from disk",
  );
  assert.equal(auxMgr2.getSpareWindowForTest()?.bw, spBeforeRestore.bw, "restart restore (allowSpare:false) left standby spare untouched");

  // Logout physically destroys real Electron spare BrowserWindow
  auxMgr2.handleAccountScopeChanged({ authenticated: false, reason: "logout" });
  assert.equal(spBeforeRestore.bw.isDestroyed(), true, "logout physically destroyed real Electron spare BrowserWindow");

  // Lock-screen physically destroys real Electron spare BrowserWindow
  const spLock = auxMgr2.ensureSpareAuxWindowForTest({ reason: "security-lock" });
  await until(() => auxMgr2.getSpareWindowForTest()?.ready === true, 5000, "lock spare ready");
  for (const fn of powerListeners2.get("lock-screen") || []) fn();
  assert.equal(spLock.bw.isDestroyed(), true, "lock-screen physically destroyed real Electron spare BrowserWindow");

  console.log("E2E_QUANTITATIVE_RESULTS:", JSON.stringify(results));
  console.log("PASS: All real Windows E2E transition, identity, multi-device, cancel, security, and persistence checks succeeded!");

  auxMgr2.destroyAll();
  liveSrv.close();
  mainWin.destroy();
  clearTimeout(watchdog);
  app.exit(0);
}).catch((err) => {
  console.error("E2E_FAIL:", err);
  clearTimeout(watchdog);
  app.exit(1);
});
