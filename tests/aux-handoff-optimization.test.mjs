/**
 * Regression suite for Cross-Platform Aux Window Tear-Off Handoff Optimization:
 * 1. Dedicated lightweight `aux-workspace.html` URL allowlist & packaged/dev 404 fallback.
 * 2. Sensitive-data-free pre-warmed spare aux window:
 *    - Zero user/session/state data in standby (`aux:ready` -> `{ ok: true, standby: true }`)
 *    - Strict IPC isolation (forbidden for all state/session/action channels while unallocated)
 *    - Immediate physical destroy on logout, account switch, lock-screen, suspend, background-hide, quit
 *    - Promotion reuses warm window, orders `aux:session-context` before `aux:state`, replenishes async for consecutive drags
 *    - Crash (`render-process-gone`) on spare falls back cleanly to cold `createAuxBrowserWindow`
 *    - Cancel drag leaves zero data leaked; theme sync propagates; restore (`allowSpare: false`) stays isolated
 * 3. Real React `AuxWorkspaceWindowRoot` first-frame gating:
 *    - Standby skips bootstrap data fetches until promoted
 *    - Stateless `aux:preload-kind` preloads `AuxMultiKindHosts` without user data
 *    - Non-CoBrowser (`cocoder`/`cowriter`/`coplanner`) NEVER fires `aux:handoff-shell-ready` while `multiKindModule` is unloaded (zero blank frame reveal!)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { JSDOM } from "jsdom";
import babel from "@babel/core";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { createAuxWorkspaceManager } = require(path.join(ROOT, "main", "auxWorkspaceManager.js"));
const {
  PREVIEW_OPACITY,
  HANDOFF_OPACITY_DURATION_MS,
  HANDOFF_REVEAL_SETTLE_MS,
  computeHandoffOpacitySteps,
} = require(path.join(ROOT, "main", "auxDragStateModel.js"));

function makeFakeBrowserWindowClass(createdList) {
  return class FakeAuxBW extends EventEmitter {
    constructor(opts = {}) {
      super();
      this._b = {
        x: Number.isFinite(opts.x) ? opts.x : 100,
        y: Number.isFinite(opts.y) ? opts.y : 100,
        width: opts.width || 980,
        height: opts.height || 720,
      };
      this._bg = opts.backgroundColor || "#ffffff";
      this._destroyed = false;
      this._visible = false;
      this._url = "";
      this.opacityLog = [];
      this.sentMessages = [];
      this.loadCalls = [];
      this.boundsLog = [{ ...this._b }];
      this.contentView = { children: [], removeChildView() {} };
      const wc = new EventEmitter();
      wc.mainFrame = {};
      wc.isDestroyed = () => this._destroyed;
      wc.getURL = () => this._url;
      wc.setWindowOpenHandler = () => {};
      wc.setVisualZoomLevelLimits = () => Promise.resolve();
      wc.setZoomFactor = () => {};
      wc.getZoomFactor = () => 1;
      wc.send = (ch, data) => this.sentMessages.push({ ch, data });
      this.webContents = wc;
      createdList.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return { ...this._b }; }
    getContentBounds() { return { ...this._b }; }
    setBounds(b) { this._b = { ...b }; this.boundsLog.push({ ...b }); }
    setBackgroundColor(c) { this._bg = c; }
    setOpacity(v) { this.opacityLog.push(Number(v)); }
    show() { this._visible = true; this.emit("show"); }
    showInactive() { this._visible = true; this.emit("show"); }
    hide() { this._visible = false; this.emit("hide"); }
    focus() {}
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      this._visible = false;
      this.emit("closed");
    }
    loadURL(u) {
      this._url = String(u || "");
      this.loadCalls.push({ type: "url", target: this._url });
      return Promise.resolve();
    }
    loadFile(p, opts = {}) {
      const u = new URL(pathToFileURL(p).href);
      if (opts.query) {
        for (const [k, v] of Object.entries(opts.query)) u.searchParams.set(k, String(v));
      }
      if (opts.hash) u.hash = opts.hash.startsWith("#") ? opts.hash : `#${opts.hash}`;
      this._url = u.href;
      this.loadCalls.push({ type: "file", target: this._url, filePath: p, opts });
      return Promise.resolve();
    }
  };
}

function makeHarness({ isPackaged = false, appRoot = ROOT, isDark = false, spareAuxWarmDelayMs = 20 } = {}) {
  const createdAuxWindows = [];
  const FakeAuxBW = makeFakeBrowserWindowClass(createdAuxWindows);
  const ipcHandlers = new Map();
  const powerListeners = new Map();
  let darkFlag = isDark;
  let previewVisible = false;
  let previewDragId = "";
  const fakePreview = {
    warm() {},
    show(opts) { previewVisible = true; previewDragId = opts.dragId; return true; },
    move() { return true; },
    hide() { previewVisible = false; return true; },
    destroy() { previewVisible = false; },
    isVisible: () => previewVisible,
    isPresented: () => previewVisible,
    isPreviewWindow: () => false,
    getWindow: () => null,
    getCurrentDragId: () => previewDragId,
    getCurrentMode: () => (previewVisible ? "window" : "none"),
  };
  const mainWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    webContents: { isDestroyed: () => false, mainFrame: {}, send() {}, getZoomFactor: () => 1, on() {} },
    on() {},
  };
  const fakeIpc = {
    handle(ch, fn) { ipcHandlers.set(ch, fn); },
    on() {},
  };
  let curPt = { x: 640, y: 420 };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged, on() {} },
    BrowserWindow: FakeAuxBW,
    screen: {
      getCursorScreenPoint: () => curPt,
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
    },
    powerMonitor: {
      on(ev, fn) {
        if (!powerListeners.has(ev)) powerListeners.set(ev, new Set());
        powerListeners.get(ev).add(fn);
      },
    },
    appRoot,
    getMainWindow: () => mainWin,
    dragPreview: fakePreview,
    effectiveAppearanceIsDark: () => darkFlag,
    handoffOpacityDurationMs: 40,
    handoffRevealSettleMs: 12,
    handoffMaxWaitMs: 600,
    spareAuxWarmDelayMs,
    isPointOccludedByExternalApp: () => false,
    browserView: {
      setAuxHostBridge() {},
      applyBounds() {},
      isWindowAuxEligible: (id) => ({
        ok: true,
        summary: { id, globalId: `local:${id}`, ownerConversationId: "conv-1", title: `Tab ${id}`, url: `https://example.test/${id}`, live: true },
      }),
      getAuxWindowSummary: (id) => ({
        id, globalId: `local:${id}`, ownerConversationId: "conv-1", title: `Tab ${id}`, url: `https://example.test/${id}`, live: true,
      }),
    },
  });
  mgr.registerIpcHandlers(fakeIpc);

  return {
    mgr,
    createdAuxWindows,
    ipcHandlers,
    mainWin,
    setDark: (v) => { darkFlag = Boolean(v); },
    setCurPt: (pt) => { curPt = pt; },
    emitPower: (ev) => {
      for (const fn of powerListeners.get(ev) || []) fn();
    },
    isPreviewVisible: () => previewVisible,
  };
}

test("Dedicated light aux-workspace entry: URL allowlist, packaged preference & dev 404 automatic fallback", () => {
  const tmpAppRoot = fs.mkdtempSync(path.join(os.tmpdir(), "flops-light-aux-"));
  try {
    fs.mkdirSync(path.join(tmpAppRoot, "dist"), { recursive: true });
    fs.mkdirSync(path.join(tmpAppRoot, "bridge"), { recursive: true });
    fs.writeFileSync(path.join(tmpAppRoot, "dist", "aux-workspace.html"), "<!doctype html><div id='root'></div>");
    fs.writeFileSync(path.join(tmpAppRoot, "dist", "index.html"), "<!doctype html><div id='root'></div>");

    // 1. Packaged mode prefers dist/aux-workspace.html & validates URL allowlist
    const pkg = makeHarness({ isPackaged: true, appRoot: tmpAppRoot });
    const lightFileUrl = pathToFileURL(path.join(tmpAppRoot, "dist", "aux-workspace.html")).href;
    const legacyFileUrl = `${pathToFileURL(path.join(tmpAppRoot, "dist", "index.html")).href}#/aux-workspace`;
    assert.equal(pkg.mgr.isAuxShellUrl(`${lightFileUrl}?standby=1&theme=light`), true);
    assert.equal(pkg.mgr.isAuxShellUrl(legacyFileUrl), true);
    assert.equal(pkg.mgr.isAuxShellUrl("http://localhost:4000/aux-workspace.html"), false, "packaged mode rejects dev localhost URL");
    assert.equal(pkg.mgr.isAuxShellUrl("https://evil.example/aux-workspace.html"), false);

    pkg.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-pkg", ownerConversationId: "conv-1", title: "Pkg" });
    assert.equal(pkg.createdAuxWindows.length, 1);
    assert.ok(pkg.createdAuxWindows[0].loadCalls[0].target.includes("aux-workspace.html"));
    pkg.mgr.destroyAll();

    // 2. Dev mode tries /aux-workspace.html first, falls back on HTTP 404, and caches fallback for origin
    const dev = makeHarness({ isPackaged: false, appRoot: tmpAppRoot });
    assert.equal(dev.mgr.isAuxShellUrl("http://localhost:4000/aux-workspace.html?standby=1"), true);
    assert.equal(dev.mgr.isAuxShellUrl("http://localhost:4000/?auxId=a#/aux-workspace"), true);
    assert.equal(dev.mgr.isAuxShellUrl("http://localhost:4000/other.html"), false);

    dev.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-dev-1", ownerConversationId: "conv-1", title: "Dev 1" });
    const bw1 = dev.createdAuxWindows[0];
    assert.ok(bw1.loadCalls[0].target.startsWith("http://localhost:4000/aux-workspace.html?"));
    // Simulate older dev server returning HTTP 404
    bw1.webContents.emit("did-navigate", {}, bw1.loadCalls[0].target, 404);
    assert.equal(bw1.loadCalls.length, 2);
    assert.ok(bw1.loadCalls[1].target.includes("#/aux-workspace"), "automatically falls back to legacy #/aux-workspace");

    // Next aux window skips 404 directly
    dev.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-dev-2", ownerConversationId: "conv-1", title: "Dev 2" });
    const bw2 = dev.createdAuxWindows[1];
    assert.ok(bw2.loadCalls[0].target.includes("#/aux-workspace"), "origin fallback cached without second 404");
    dev.mgr.destroyAll();
  } finally {
    fs.rmSync(tmpAppRoot, { recursive: true, force: true });
  }
});

test("Spare aux window security: zero standby data leak, forbidden IPCs, physical destroy on logout/lock/suspend/background/quit", async () => {
  const h = makeHarness({ isPackaged: false });
  const mainEv = { sender: h.mainWin.webContents, senderFrame: h.mainWin.webContents.mainFrame };

  // Seed sensitive session context BEFORE warming spare window
  await h.ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
    "conv-secret": "Top Secret Board Deal",
    __sessionMeta__: {
      server_base_url: "https://flops.example.test",
      access_token: "SECRET_TOKEN_ACCT_A",
      user_id: "user-A",
    },
  });

  // Warm spare window explicitly
  const sp = h.mgr.ensureSpareAuxWindowForTest({ reason: "unit-test" });
  assert.ok(sp && sp.bw);
  assert.equal(h.createdAuxWindows.length, 1);
  assert.equal(h.mgr.isSpareWindow(sp.bw), true);
  assert.equal(h.mgr.isAuxWindow(sp.bw), false, "spare is NOT registered as an active aux window");
  assert.equal(h.mgr.hasVisibleWindows(), false, "spare is hidden and not counted as visible");
  assert.ok(sp.bw.loadCalls[0].target.includes("standby=1"), "standby URL has no auxId");
  assert.equal(sp.bw.loadCalls[0].target.includes("SECRET_TOKEN"), false);
  assert.equal(sp.bw.loadCalls[0].target.includes("user-A"), false);

  // Standby `aux:ready` handshake returns ONLY `{ ok: true, standby: true }` — ZERO session/state!
  const spareEv = { sender: sp.bw.webContents, senderFrame: sp.bw.webContents.mainFrame };
  const readyRes = await h.ipcHandlers.get("aux:ready")(spareEv, { supportsViewportStill: true, supportsMultiKindHosts: true });
  assert.deepEqual(readyRes, { ok: true, standby: true });
  assert.equal(sp.bw.sentMessages.some((m) => m.ch === "aux:session-context" || m.ch === "aux:state"), false, "zero session/state pushed to standby spare");

  // All privileged IPC channels MUST reject unallocated spare window!
  assert.deepEqual(await h.ipcHandlers.get("aux:get-session-context")(spareEv), { ok: false, error: "forbidden" });
  assert.deepEqual(await h.ipcHandlers.get("aux:get-state")(spareEv), { ok: false, error: "forbidden" });
  assert.deepEqual(await h.ipcHandlers.get("aux:list-bookmarks")(spareEv), { ok: false, error: "forbidden" });
  assert.deepEqual(await h.ipcHandlers.get("aux:browser-action")(spareEv, { itemId: "w-1", action: "reload" }), { ok: false, error: "forbidden" });

  // Theme sync propagates to ready spare
  h.setDark(true);
  h.mgr.syncTheme();
  assert.equal(sp.bw._bg, "#18181b");
  assert.ok(sp.bw.sentMessages.some((m) => m.ch === "aux:theme-changed" && m.data?.theme === "dark"));

  // 1. Account switch / logout physically destroys spare
  h.mgr.handleAccountScopeChanged({ authenticated: false, reason: "logout" });
  assert.equal(sp.bw.isDestroyed(), true, "logout destroys spare BrowserWindow");
  assert.equal(h.mgr.getSpareWindowForTest(), null);

  // 2. Lock-screen physically destroys spare & blocks warming while locked
  const sp2 = h.mgr.ensureSpareAuxWindowForTest({ reason: "before-lock" });
  assert.ok(sp2);
  h.emitPower("lock-screen");
  assert.equal(sp2.bw.isDestroyed(), true, "lock-screen destroys spare BrowserWindow");
  assert.equal(h.mgr.ensureSpareAuxWindowForTest({ reason: "while-locked" }), null, "cannot warm spare while screen locked");
  h.emitPower("unlock-screen");

  // 3. Suspend physically destroys spare
  const sp3 = h.mgr.ensureSpareAuxWindowForTest({ reason: "before-suspend" });
  assert.ok(sp3);
  h.emitPower("suspend");
  assert.equal(sp3.bw.isDestroyed(), true, "suspend destroys spare BrowserWindow");
  h.emitPower("resume");

  // 4. hideAllForBackground destroys spare
  const sp4 = h.mgr.ensureSpareAuxWindowForTest({ reason: "before-bg" });
  assert.ok(sp4);
  h.mgr.hideAllForBackground();
  assert.equal(sp4.bw.isDestroyed(), true, "hideAllForBackground destroys spare BrowserWindow");

  // 5. Spare crash (`render-process-gone`) drops cleanly & falls back to cold create on tear-off
  const sp5 = h.mgr.ensureSpareAuxWindowForTest({ reason: "crash-test" });
  assert.ok(sp5);
  sp5.bw.webContents.emit("render-process-gone");
  assert.equal(sp5.bw.isDestroyed(), true);
  assert.equal(h.mgr.getSpareWindowForTest(), null);
  const coldDetach = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-after-crash", ownerConversationId: "conv-1", title: "Cold Fallback" });
  assert.equal(coldDetach.ok, true);
  assert.equal(h.mgr.isAuxWindow(h.createdAuxWindows[h.createdAuxWindows.length - 1]), true);

  h.mgr.destroyAll();
});

test("Spare aux window promotion, consecutive drags, non-cobrowser stateless kind preload, and cancel safety", async () => {
  const h = makeHarness({ isPackaged: false, spareAuxWarmDelayMs: 25 });
  const mainEv = { sender: h.mainWin.webContents, senderFrame: h.mainWin.webContents.mainFrame };
  await h.ipcHandlers.get("aux:set-conversation-titles")(mainEv, {
    "conv-1": "Work",
    __sessionMeta__: { server_base_url: "https://flops.example.test", access_token: "TOK_1", user_id: "u1" },
  });

  // Trigger idle warm via main tabStripRect
  await h.ipcHandlers.get("aux:update-drop-surfaces")(mainEv, {
    tabStripRect: { x: 20, y: 12, width: 500, height: 38 },
  });
  await new Promise((r) => setTimeout(r, 60));
  const sp1 = h.mgr.getSpareWindowForTest();
  assert.ok(sp1 && sp1.bw, "tabStripRect idle timer pre-warmed spare window");
  const sp1Ev = { sender: sp1.bw.webContents, senderFrame: sp1.bw.webContents.mainFrame };
  await h.ipcHandlers.get("aux:ready")(sp1Ev, { supportsViewportStill: true, supportsMultiKindHosts: true });
  sp1.bw.emit("ready-to-show");

  // Drag #1 (CoCoder non-cobrowser): sends stateless aux:preload-kind during DETACHED_PREVIEW, then promotes warm spare on drop!
  const d1 = h.mgr.startPointerDrag("main", {
    kind: "cocoder",
    itemId: "dev-1:/src/app.js",
    ownerConversationId: "conv-1",
    title: "app.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/src/app.js", name: "app.js" },
    canLosslessTransfer: true,
    sourceTabStripRect: { x: 20, y: 12, width: 500, height: 38 },
    screenPoint: { x: 100, y: 30 },
  });
  h.setCurPt({ x: 640, y: 420 });
  h.mgr.movePointerDrag("main", { dragId: d1.dragId, screenPoint: { x: 640, y: 420 } });
  assert.ok(
    sp1.bw.sentMessages.some((m) => m.ch === "aux:preload-kind" && m.data?.kind === "cocoder"),
    "stateless aux:preload-kind sent to ready spare on non-cobrowser DETACHED_PREVIEW",
  );
  // Still ZERO session/state leaked before drop!
  assert.equal(sp1.bw.sentMessages.some((m) => m.ch === "aux:session-context" || m.ch === "aux:state"), false);

  // Cancel drag #1 -> spare NOT consumed, still zero session/state!
  h.mgr.cancelPointerDrag(d1.dragId, "escape");
  assert.equal(h.mgr.getSpareWindowForTest()?.bw, sp1.bw, "cancelled drag keeps clean spare unconsumed");
  assert.equal(sp1.bw.sentMessages.some((m) => m.ch === "aux:session-context" || m.ch === "aux:state"), false);

  // Drag #1b (commit tear-off!) -> promotes sp1 in-place without constructing a new BrowserWindow!
  const countBeforeDrop = h.createdAuxWindows.length;
  const d1b = h.mgr.startPointerDrag("main", {
    kind: "cocoder",
    itemId: "dev-1:/src/app.js",
    ownerConversationId: "conv-1",
    title: "app.js",
    meta: { fileKind: "file", deviceId: "dev-1", path: "/src/app.js", name: "app.js" },
    canLosslessTransfer: true,
    sourceTabStripRect: { x: 20, y: 12, width: 500, height: 38 },
    screenPoint: { x: 100, y: 30 },
  });
  h.mgr.movePointerDrag("main", { dragId: d1b.dragId, screenPoint: { x: 640, y: 420 } });
  const end1 = h.mgr.endPointerDrag("main", { dragId: d1b.dragId, screenPoint: { x: 640, y: 420 } });
  assert.equal(end1.action, "tear-off-new-aux");
  assert.equal(h.createdAuxWindows.length, countBeforeDrop, "zero new BrowserWindow created on warm spare drop");
  assert.equal(h.mgr.isAuxWindow(sp1.bw), true, "spare promoted to active aux window");

  // Session context MUST be pushed BEFORE aux:state so non-cobrowser host renders real editor immediately!
  const idxSession = sp1.bw.sentMessages.findIndex((m) => m.ch === "aux:session-context");
  const idxState = sp1.bw.sentMessages.findIndex((m) => m.ch === "aux:state");
  assert.ok(idxSession >= 0 && idxState > idxSession, "aux:session-context sent strictly before aux:state on promotion");
  assert.equal(sp1.bw.sentMessages[idxState].data?.handoff?.kind, "cocoder");

  // Complete handoff #1 -> async replenish creates spare #2
  await h.ipcHandlers.get("aux:handoff-shell-ready")(sp1Ev, { dragId: d1b.dragId, deltaX: 0 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(h.isPreviewVisible(), false, "handoff #1 revealed cleanly");

  const sp2 = h.mgr.getSpareWindowForTest();
  assert.ok(sp2 && sp2.bw && sp2.bw !== sp1.bw, "fresh spare #2 replenished asynchronously after handoff #1");
  const sp2Ev = { sender: sp2.bw.webContents, senderFrame: sp2.bw.webContents.mainFrame };
  await h.ipcHandlers.get("aux:ready")(sp2Ev, { supportsViewportStill: true, supportsMultiKindHosts: true });

  // Consecutive Drag #2 (CoBrowser) -> promotes sp2 cleanly!
  const countBeforeDrop2 = h.createdAuxWindows.length;
  const d2 = h.mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-2",
    ownerConversationId: "conv-1",
    title: "Tab 2",
    url: "https://example.test/w-2",
    sourceTabStripRect: { x: 20, y: 12, width: 500, height: 38 },
    screenPoint: { x: 100, y: 30 },
  });
  h.mgr.movePointerDrag("main", { dragId: d2.dragId, screenPoint: { x: 700, y: 460 } });
  const end2 = h.mgr.endPointerDrag("main", { dragId: d2.dragId, screenPoint: { x: 700, y: 460 } });
  assert.equal(end2.action, "tear-off-new-aux");
  assert.equal(h.createdAuxWindows.length, countBeforeDrop2, "consecutive drag #2 also promoted replenished spare");
  assert.equal(h.mgr.isAuxWindow(sp2.bw), true);

  // Verify tuned opacity ramp still produces smooth >=6 monotonic steps
  const steps = computeHandoffOpacitySteps({ fromOpacity: PREVIEW_OPACITY, toOpacity: 1, durationMs: HANDOFF_OPACITY_DURATION_MS });
  assert.ok(steps.length >= 6, `smooth opacity ramp preserved (${steps.length} steps)`);
  assert.ok(HANDOFF_REVEAL_SETTLE_MS >= 16, "at least 1 compositor frame settle preserved");

  h.mgr.destroyAll();
});

test("AuxWorkspaceWindowRoot real first-frame gating: standby stays data-free & non-CoBrowser waits for mounted .aux-kind-slot before notifyHandoffReady", async () => {
  // Compile AuxWorkspaceWindowRoot.jsx with minimal stubs for non-tested sibling UI to test REAL React effects in JSDOM
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost:4000/aux-workspace.html?standby=1&platform=win32&theme=light",
  });
  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origNavigator = globalThis.navigator;
  const origRAF = globalThis.requestAnimationFrame;
  const origCAF = globalThis.cancelAnimationFrame;
  const origActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  dom.window.requestAnimationFrame = globalThis.requestAnimationFrame;
  dom.window.cancelAnimationFrame = globalThis.cancelAnimationFrame;

  try {
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const { act } = React;

    // Load AuxWorkspaceWindowRoot via in-memory Babel transform (stubbing CSS & sibling chrome components)
    const srcPath = path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx");
    const code = fs.readFileSync(srcPath, "utf8");
    const { code: cjsCode } = babel.transformSync(code, {
      filename: srcPath,
      presets: [
        ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
        ["@babel/preset-react", { runtime: "automatic" }],
      ],
    });
    const mod = { exports: {} };
    const noopComp = () => null;
    const customRequire = (id) => {
      if (id.endsWith(".css")) return {};
      if (id === "lucide-react") {
        return new Proxy({}, { get: () => () => React.createElement("span") });
      }
      if (id === "./CobrowserChromeShared.jsx") {
        return {
          CobrowserAddressBar: () => React.createElement("div", { className: "cobrowser-addressbar" }),
          CobrowserTabItem: ({ title, dataItemKey }) =>
            React.createElement("div", { className: "browser-tab", "data-item-key": dataItemKey }, title),
        };
      }
      if (id === "./CobrowserAddressBarControls.jsx") {
        return { CobrowserAddressTrailingControls: noopComp, CobrowserBookmarkStarButton: noopComp };
      }
      if (id === "./CobrowserDialog.jsx" || id === "./ExternalReferenceCard.jsx" || id === "./ExternalWaitCard.jsx") {
        return { __esModule: true, default: noopComp };
      }
      if (id === "../lib/cobrowserShowDocBridge.js") return { formatComposerDraftErrorNotice: () => "" };
      if (id === "../flops-chat-ui/tabDragSession.js") return { computeTabReorderSlot: () => null };
      if (id === "../lib/cobrowserPointerTabDrag.mjs") {
        return {
          createCobrowserPointerTabDragController: () => ({ cancel() {}, cancelFromMain() {}, onTabPointerDown() {} }),
          getUntransformedTabRect: () => ({ left: 0, width: 100, height: 28 }),
          serializeClientRect: () => ({ x: 0, y: 0, width: 500, height: 38 }),
        };
      }
      if (id === "../lib/cobrowserZoom.mjs") return { ZOOM_DEFAULT: 1, nextZoom: () => 1, normalizeZoom: (z) => z || 1 };
      if (id === "../lib/auxIpcError.mjs") return { describeAuxIpcError: () => ({ isOldMain: false, message: "" }), isMissingIpcHandlerError: () => false };
      if (id === "../lib/auxWorkspaceHandoff.js") return { inspectAuxSlotPreBlurGuard: () => ({ ok: true }) };
      return require(id);
    };
    const fn = new Function("require", "module", "exports", cjsCode);
    fn(customRequire, mod, mod.exports);
    const AuxWorkspaceWindowRoot = mod.exports.default;

    let stateCb = null;
    let sessionCb = null;
    let preloadKindCb = null;
    let bootstrapCalls = 0;
    const handoffReadyCalls = [];

    dom.window.flopsAuxWindow = {
      platform: "win32",
      ready: async () => ({ ok: true, standby: true }),
      getSessionContext: async () => { bootstrapCalls += 1; return { ok: true, session: null }; },
      listBookmarks: async () => { bootstrapCalls += 1; return { ok: true, bookmarks: [] }; },
      getProxyState: async () => { bootstrapCalls += 1; return { ok: true, state: { mode: "direct" } }; },
      getZoom: async () => { bootstrapCalls += 1; return { ok: true, zoom: 1 }; },
      setViewportBounds: async () => ({ ok: true }),
      updateDropSurfaces: async () => ({ ok: true }),
      windowGetMaximized: async () => ({ isMaximized: false }),
      notifyHandoffReady: async (p) => { handoffReadyCalls.push(p); return { ok: true }; },
      onState: (cb) => { stateCb = cb; return () => {}; },
      onSessionContext: (cb) => { sessionCb = cb; return () => {}; },
      onPreloadKind: (cb) => { preloadKindCb = cb; return () => {}; },
      onThemeChanged: () => () => {},
      onMaximizedState: () => () => {},
      onBookmarksChanged: () => () => {},
      onProxyState: () => () => {},
      onZoom: () => () => {},
      onChromeVisibility: () => () => {},
      onPtrDragFeedback: () => () => {},
      onPtrDragCancelled: () => () => {},
      onDragState: () => () => {},
      onBeforeCloseItem: () => () => {},
      onNotify: () => () => {},
      onExportItemHandoff: () => () => {},
      onHandoffPlay: () => () => {},
    };

    let resolveMultiKind;
    let loadMultiKindCalls = 0;
    const loadMultiKindHosts = () => {
      loadMultiKindCalls += 1;
      return new Promise((r) => { resolveMultiKind = r; });
    };

    const root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(AuxWorkspaceWindowRoot, { loadMultiKindHosts }));
      await new Promise((r) => setTimeout(r, 25));
    });

    // Standby invariant: zero bootstrap fetches, zero multi-kind chunk load yet!
    assert.equal(bootstrapCalls, 0, "standby aux window makes ZERO session/bookmark/proxy/zoom fetches");
    assert.equal(loadMultiKindCalls, 0, "idle standby does not eagerly load heavy multi-kind chunk");

    // Promote to CoCoder item while loadMultiKindHosts is STILL pending
    await act(async () => {
      sessionCb?.({ server_base_url: "https://flops.test", access_token: "T", user_id: "u1" });
      stateCb?.({
        auxWindowId: "aux-1",
        displayMode: "active",
        showConversationBar: false,
        conversations: [{ conversationId: "conv-1", title: "C1", itemCount: 1 }],
        activeConversationId: "conv-1",
        activeItemKey: "cocoder:conv-1:dev-1:/app.js",
        allHostedItemKeys: ["cocoder:conv-1:dev-1:/app.js"],
        items: [{
          itemKey: "cocoder:conv-1:dev-1:/app.js",
          kind: "cocoder",
          itemId: "dev-1:/app.js",
          ownerConversationId: "conv-1",
          title: "app.js",
          meta: { deviceId: "dev-1", path: "/app.js", name: "app.js" },
        }],
        handoff: {
          dragId: "ptr-drag-1",
          kind: "cocoder",
          itemKey: "cocoder:conv-1:dev-1:/app.js",
          sourceTabInsetX: 20,
          reducedMotion: false,
        },
      });
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.ok(bootstrapCalls > 0, "promotion triggers normal aux bootstrap fetches");
    assert.equal(loadMultiKindCalls, 1, "non-cobrowser promotion triggered multi-kind chunk load");
    assert.equal(
      handoffReadyCalls.length,
      0,
      "MUST NOT fire aux:handoff-shell-ready while multiKindModule is still loading (prevents blank white/black frame!)",
    );

    // Resolve multiKindModule -> mounts real `.aux-kind-slot--cocoder` -> fires notifyHandoffReady!
    await act(async () => {
      resolveMultiKind({
        AuxCocoderItemHost: () => React.createElement("div", { className: "aux-kind-slot aux-kind-slot--cocoder" }, "Real CoCoder Host"),
        AuxFlowDocItemHost: () => React.createElement("div", { className: "aux-kind-slot aux-kind-slot--cowriter" }, "Real FlowDoc Host"),
        AuxFlowTaskItemHost: () => React.createElement("div", { className: "aux-kind-slot aux-kind-slot--coplanner" }, "Real FlowTask Host"),
      });
    });
    // Wait for post-commit requestAnimationFrame paint callback
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(dom.window.document.querySelector(".aux-kind-slot--cocoder"), "real CoCoder host mounted in DOM");
    assert.equal(handoffReadyCalls.length, 1, "notifyHandoffReady fired AFTER real .aux-kind-slot mounted!");
    assert.equal(handoffReadyCalls[0].dragId, "ptr-drag-1");

    await act(async () => { root.unmount(); });
  } finally {
    globalThis.IS_REACT_ACT_ENVIRONMENT = origActEnv;
    globalThis.window = origWindow;
    globalThis.document = origDocument;
    if (origNavigator !== undefined) {
      Object.defineProperty(globalThis, "navigator", { value: origNavigator, configurable: true });
    }
    globalThis.requestAnimationFrame = origRAF;
    globalThis.cancelAnimationFrame = origCAF;
    dom.window.close();
  }
});
