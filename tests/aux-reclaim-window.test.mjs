import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const { JSDOM } = require("jsdom");
const babel = require("@babel/core");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = require("react");

const { createAuxWorkspaceState, MAIN_HOST_ID, STANDALONE_FLOWTASK_CONV_ID } = require("../main/auxWorkspaceState.js");
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");

function loadJsxModule(filePath, cache = new Map()) {
  const abs = path.resolve(filePath);
  if (cache.has(abs)) return cache.get(abs).exports;
  const code = fs.readFileSync(abs, "utf8");
  const transformed = babel.transformSync(code, {
    filename: abs,
    presets: [
      ["@babel/preset-react", { runtime: "automatic" }],
      ["@babel/preset-env", { targets: { node: "current" }, modules: "commonjs" }],
    ],
  }).code;
  const mod = { exports: {} };
  cache.set(abs, mod);
  const localRequire = (spec) => {
    if (spec.endsWith(".css")) return {};
    if (spec.startsWith(".")) {
      const base = path.resolve(path.dirname(abs), spec);
      for (const cand of [base, `${base}.jsx`, `${base}.js`, `${base}.mjs`, path.join(base, "index.js")]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          if (cand.endsWith(".jsx") || cand.endsWith(".mjs") || cand.endsWith(".js")) {
            return loadJsxModule(cand, cache);
          }
          return require(cand);
        }
      }
    }
    return require(spec);
  };
  const fn = new Function("require", "module", "exports", "__filename", "__dirname", transformed);
  fn(localRequire, mod, mod.exports, abs, path.dirname(abs));
  return mod.exports;
}

async function withDom(fn) {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: "http://localhost:4000/?auxId=aux-1&platform=darwin&theme=light#/aux-workspace",
  });
  const win = dom.window;
  const doc = win.document;
  const prev = {
    window: global.window,
    document: global.document,
    HTMLElement: global.HTMLElement,
    Node: global.Node,
    MouseEvent: global.MouseEvent,
    KeyboardEvent: global.KeyboardEvent,
    Event: global.Event,
    CustomEvent: global.CustomEvent,
    MutationObserver: global.MutationObserver,
    navigator: global.navigator,
    requestAnimationFrame: global.requestAnimationFrame,
    cancelAnimationFrame: global.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: global.IS_REACT_ACT_ENVIRONMENT,
  };
  global.IS_REACT_ACT_ENVIRONMENT = true;
  global.window = win;
  global.document = doc;
  global.HTMLElement = win.HTMLElement;
  global.Node = win.Node;
  global.MouseEvent = win.MouseEvent;
  global.KeyboardEvent = win.KeyboardEvent;
  global.Event = win.Event;
  global.CustomEvent = win.CustomEvent;
  global.MutationObserver = win.MutationObserver || class MutationObserverStub {
    observe() {}
    disconnect() {}
    takeRecords() { return []; }
  };
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  global.matchMedia = win.matchMedia;
  Object.defineProperty(global, "navigator", { value: win.navigator, configurable: true });
  win.requestAnimationFrame = (cb) => { cb(16); return 1; };
  win.cancelAnimationFrame = () => {};
  global.requestAnimationFrame = win.requestAnimationFrame;
  global.cancelAnimationFrame = win.cancelAnimationFrame;
  try {
    return await fn({ win, doc });
  } finally {
    global.window = prev.window;
    global.document = prev.document;
    global.HTMLElement = prev.HTMLElement;
    global.Node = prev.Node;
    global.MouseEvent = prev.MouseEvent;
    global.KeyboardEvent = prev.KeyboardEvent;
    global.Event = prev.Event;
    global.CustomEvent = prev.CustomEvent;
    global.MutationObserver = prev.MutationObserver;
    Object.defineProperty(global, "navigator", { value: prev.navigator, configurable: true });
    global.requestAnimationFrame = prev.requestAnimationFrame;
    global.cancelAnimationFrame = prev.cancelAnimationFrame;
    global.IS_REACT_ACT_ENVIRONMENT = prev.IS_REACT_ACT_ENVIRONMENT;
    dom.window.close();
  }
}

function makeManagerHarness({ autoMainReady = true, autoAckMain = true, mainReadyTimeoutMs = 120, mainReclaimAckTimeoutMs = 120 } = {}) {
  const ipcHandlers = new Map();
  const ipcOnHandlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    removeHandler: (ch) => ipcHandlers.delete(ch),
    on: (ch, fn) => ipcOnHandlers.set(ch, fn),
    removeListener: (ch) => ipcOnHandlers.delete(ch),
  };

  let nextMainWcId = 1;
  const mainSent = [];
  const mainAttachedViews = new Set();
  const mainStagedDeliveries = new Map();
  const mainCommittedAcks = [];
  const createdMainWins = [];
  let autoAckEnabled = autoAckMain;

  function createFakeMainWindow({ url = "http://localhost:4000/index.html", loading = false } = {}) {
    const wcId = nextMainWcId++;
    const listeners = new Map();
    const wcListeners = new Map();
    const win = {
      id: `main-bw-${wcId}`,
      _destroyed: false,
      _visible: true,
      _loading: loading,
      _bounds: { x: 0, y: 0, width: 1200, height: 800 },
      contentView: {
        get children() { return Array.from(mainAttachedViews); },
        addChildView(v) { mainAttachedViews.add(v); },
        removeChildView(v) { mainAttachedViews.delete(v); },
      },
      isDestroyed() { return this._destroyed; },
      isVisible() { return this._visible; },
      isMinimized() { return false; },
      isMaximized() { return false; },
      isFocused() { return true; },
      getBounds() { return { ...this._bounds }; },
      getContentBounds() { return { ...this._bounds }; },
      show() { this._visible = true; },
      focus() {},
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      once(ev, fn) { this.on(ev, fn); },
      emit(ev, ...args) {
        for (const fn of (listeners.get(ev) || []).slice()) fn(...args);
      },
      destroy() {
        this._destroyed = true;
        this._visible = false;
        this.emit("closed");
        this.webContents.emit("destroyed");
      },
      webContents: {
        id: wcId,
        mainFrame: { id: `main-frame-${wcId}` },
        _url: url,
        getURL() { return this._url; },
        isLoading() { return win._loading; },
        isDestroyed: () => win._destroyed,
        getZoomFactor: () => 1,
        on(ev, fn) {
          if (!wcListeners.has(ev)) wcListeners.set(ev, []);
          wcListeners.get(ev).push(fn);
        },
        emit(ev, ...args) {
          for (const fn of (wcListeners.get(ev) || []).slice()) fn(...args);
        },
        send: (ch, data) => {
          mainSent.push({ wcId, ch, data });
          if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
            mainStagedDeliveries.set(data.deliveryId, data.reclaimHandoffByKey || {});
            if (autoAckEnabled && ipcHandlers.has("aux:ack-reclaim-delivery")) {
              queueMicrotask(() => {
                if (!win.isDestroyed()) {
                  void ipcHandlers.get("aux:ack-reclaim-delivery")(
                    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
                    { deliveryId: data.deliveryId, stage: "staged" },
                  );
                }
              });
            }
          } else if (ch === "aux:reclaim-handoff-abort" && data?.deliveryId) {
            mainStagedDeliveries.delete(data.deliveryId);
          } else if (ch === "aux:global-state" && data?.reclaimDeliveryId && autoAckEnabled && ipcHandlers.has("aux:ack-reclaim-delivery")) {
            mainCommittedAcks.push(data.reclaimDeliveryId);
            queueMicrotask(() => {
              if (!win.isDestroyed()) {
                void ipcHandlers.get("aux:ack-reclaim-delivery")(
                  { sender: win.webContents, senderFrame: win.webContents.mainFrame },
                  { deliveryId: data.reclaimDeliveryId, stage: "committed" },
                );
              }
            });
          }
        },
      },
    };
    createdMainWins.push(win);
    return win;
  }

  let mainWin = createFakeMainWindow();

  const auxWins = [];
  const detachedChildEvents = [];
  class FakeBrowserWindow {
    constructor(opts) {
      this.id = `aux-bw-${auxWins.length + 1}`;
      this._destroyed = false;
      this._visible = Boolean(opts?.show);
      this._bounds = { x: opts?.x || 100, y: opts?.y || 100, width: opts?.width || 980, height: opts?.height || 720 };
      this._listeners = new Map();
      this._sent = [];
      this._children = [];
      this.contentView = {
        get children() { return this._owner._children; },
        _owner: this,
        addChildView: (v) => {
          if (!this._children.includes(v)) this._children.push(v);
        },
        removeChildView: (v) => {
          const idx = this._children.indexOf(v);
          if (idx >= 0) {
            this._children.splice(idx, 1);
            detachedChildEvents.push({ bwId: this.id, viewId: v.id, destroyedAtDetach: this._destroyed });
          }
        },
      };
      this.webContents = {
        mainFrame: { id: `aux-frame-${auxWins.length + 1}` },
        _url: "http://localhost:4000/?auxId=aux#/aux-workspace",
        _wcListeners: new Map(),
        getURL: () => this.webContents._url,
        isDestroyed: () => this._destroyed,
        getZoomFactor: () => 1,
        setWindowOpenHandler() {},
        setVisualZoomLevelLimits() { return Promise.resolve(); },
        setZoomFactor() {},
        on: (ev, fn) => {
          if (!this.webContents._wcListeners.has(ev)) this.webContents._wcListeners.set(ev, []);
          this.webContents._wcListeners.get(ev).push(fn);
        },
        emit: (ev, ...args) => {
          for (const fn of (this.webContents._wcListeners.get(ev) || []).slice()) fn(...args);
        },
        send: (ch, data) => {
          this._sent.push({ ch, data });
          if (typeof this.webContents._onSend === "function") this.webContents._onSend(ch, data);
        },
      };
      auxWins.push(this);
    }
    on(ev, fn) {
      if (!this._listeners.has(ev)) this._listeners.set(ev, []);
      this._listeners.get(ev).push(fn);
    }
    once(ev, fn) { this.on(ev, fn); }
    removeListener() {}
    removeAllListeners(ev) {
      if (ev) this._listeners.delete(ev);
      else this._listeners.clear();
    }
    emit(ev, ...args) {
      for (const fn of (this._listeners.get(ev) || []).slice()) fn(...args);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return false; }
    isMaximized() { return false; }
    isFocused() { return false; }
    getBounds() { return { ...this._bounds }; }
    getContentBounds() { return { ...this._bounds }; }
    setBounds(b) { this._bounds = { ...this._bounds, ...b }; }
    setOpacity() {}
    setBackgroundColor() {}
    show() { this._visible = true; }
    showInactive() { this._visible = true; }
    hide() { this._visible = false; }
    focus() {}
    destroy() {
      // Simulate Electron destroying any still-attached child WebContentsView if caller forgot to detach!
      for (const v of this._children) {
        v._destroyedByHost = true;
      }
      this._destroyed = true;
      this._visible = false;
    }
    loadURL(u) { this.webContents._url = u; return Promise.resolve(); }
    loadFile(f) { this.webContents._url = `file://${f}`; return Promise.resolve(); }
  }

  // Live WebContentsView objects whose object identity MUST survive reclaim intact!
  const liveViews = new Map([
    ["web-a1", { id: "web-a1", _destroyedByHost: false, host: mainWin }],
    ["web-b1", { id: "web-b1", _destroyedByHost: false, host: mainWin }],
    ["web-g1", { id: "web-g1", _destroyedByHost: false, host: mainWin }],
  ]);
  for (const v of liveViews.values()) mainAttachedViews.add(v);

  const browserLive = new Map([
    ["web-a1", { id: "web-a1", ownerConversationId: "conv-A", title: "Alpha Docs", url: "https://alpha.example", live: true }],
    ["web-b1", { id: "web-b1", ownerConversationId: "conv-B", title: "Beta Console", url: "https://beta.example", live: true }],
    ["web-g1", { id: "web-g1", ownerConversationId: "__global__", title: "Standalone Web", url: "https://standalone.example", live: true }],
  ]);
  const zoomSyncedIds = [];
  const activatedTabs = [];
  const hiddenChromeCalls = [];
  let applyBoundsCalls = 0;

  const browserView = {
    _bridge: null,
    isWindowAuxEligible: (wid) => {
      const s = browserLive.get(wid);
      return s ? { ok: true, summary: s } : { ok: false, blockedReason: "not_live" };
    },
    getAuxWindowSummary: (wid) => browserLive.get(wid) || null,
    applyBounds() {
      applyBoundsCalls += 1;
      for (const [wid, v] of liveViews.entries()) {
        const hosted = Boolean(this._bridge?.isHosted?.(wid));
        if (hosted) {
          const auxId = this._bridge.getHostAuxId(wid);
          const hostBw = this._bridge.getHostWindow(auxId);
          if (hostBw && !hostBw.isDestroyed()) {
            mainWin.contentView.removeChildView(v);
            for (const w of auxWins) {
              if (w !== hostBw) w.contentView.removeChildView(v);
            }
            hostBw.contentView.addChildView(v);
            v.host = hostBw;
          }
        } else {
          for (const w of auxWins) {
            if (!w.isDestroyed()) w.contentView.removeChildView(v);
          }
          mainWin.contentView.addChildView(v);
          v.host = mainWin;
        }
      }
    },
    syncWindowZoom(wid) { zoomSyncedIds.push(wid); },
    hideAuxChromeIfHosted(auxId, reason) { hiddenChromeCalls.push({ auxId, reason }); },
    execCommand(cmd, args, ctx) {
      if (cmd === "tab.activate") activatedTabs.push({ id: args?.id, conversationId: ctx?.conversationId });
      return Promise.resolve({ ok: true });
    },
    setAuxHostBridge(bridge) { this._bridge = bridge; },
    closeAuxTab: async () => {
      throw new Error("closeAuxTab MUST NEVER be called during reclaim!");
    },
  };

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false },
    BrowserWindow: FakeBrowserWindow,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }],
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1600, height: 1000 } }),
      getCursorScreenPoint: () => ({ x: 500, y: 500 }),
    },
    ipcMain,
    appRoot: ROOT,
    stateFilePath: path.join(os.tmpdir(), `flops-reclaim-window-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`),
    getMainWindow: () => (mainWin && !mainWin.isDestroyed() ? mainWin : null),
    ensureMainWindow: () => {
      if (!mainWin || mainWin.isDestroyed()) {
        mainWin = createFakeMainWindow({ url: "about:blank", loading: true });
      }
      return mainWin;
    },
    browserView,
    enableSpareAuxPrewarm: false,
    mainReadyTimeoutMs,
    mainReclaimAckTimeoutMs,
  });
  mgr.registerIpcHandlers(ipcMain);

  const makeAuxEvent = (bw) => ({
    sender: bw.webContents,
    senderFrame: bw.webContents.mainFrame,
  });
  const makeMainEvent = (winOverride = null) => {
    const w = winOverride || mainWin;
    return {
      sender: w.webContents,
      senderFrame: w.webContents.mainFrame,
    };
  };

  if (autoMainReady) {
    ipcHandlers.get("aux:main-ready")(makeMainEvent(), { supportsReclaimAck: true });
  }

  return {
    mgr,
    ipcHandlers,
    ipcOnHandlers,
    get mainWin() { return mainWin; },
    setMainWin: (w) => { mainWin = w; },
    createFakeMainWindow,
    createdMainWins,
    setAutoAckMain: (v) => { autoAckEnabled = Boolean(v); },
    mainStagedDeliveries,
    mainCommittedAcks,
    mainSent,
    mainAttachedViews,
    auxWins,
    liveViews,
    browserLive,
    detachedChildEvents,
    zoomSyncedIds,
    activatedTabs,
    hiddenChromeCalls,
    getApplyBoundsCalls: () => applyBoundsCalls,
    makeAuxEvent,
    makeMainEvent,
  };
}

test("state machine reclaimAuxWindow supports partial reclaim across multiple conversations & modalities while preserving ownership", () => {
  const s = createAuxWorkspaceState();
  s.setActiveConversation({ conversationId: "conv-A", sourceWindowId: MAIN_HOST_ID });

  const r1 = s.placeItemInAux({ kind: "cobrowser", itemId: "web-a1", ownerConversationId: "conv-A", title: "Web A" });
  const auxId = r1.targetAuxWindowId;
  s.placeItemInAux({ kind: "cocoder", itemId: "dev1:/a.js", ownerConversationId: "conv-A", targetAuxWindowId: auxId, title: "a.js" });
  s.placeItemInAux({ kind: "cowriter", itemId: "doc-b1", ownerConversationId: "conv-B", targetAuxWindowId: auxId, title: "Spec B" });
  s.placeItemInAux({ kind: "coplanner", itemId: "proj-1", ownerConversationId: STANDALONE_FLOWTASK_CONV_ID, targetAuxWindowId: auxId, title: "Roadmap" });

  // Block only CoCoder in conv-A; everything else across conv-A, conv-B, and __flowtask__ should reclaim.
  const partial = s.reclaimAuxWindow(auxId, {
    canReclaimItem: (rec) =>
      rec.kind === "cocoder"
        ? { ok: false, reason: "cocoder_offline_dirty_blocked", userMessage: "离线脏编辑" }
        : { ok: true },
  });
  assert.equal(partial.ok, false);
  assert.equal(partial.blocked, true);
  assert.equal(partial.partial, true);
  assert.deepEqual(partial.emptiedAuxWindowIds, []);
  assert.equal(partial.reclaimed.length, 3);
  assert.deepEqual(
    partial.reclaimed.map((x) => ({ kind: x.kind, id: x.itemId, owner: x.ownerConversationId })),
    [
      { kind: "cobrowser", id: "web-a1", owner: "conv-A" },
      { kind: "cowriter", id: "doc-b1", owner: "conv-B" },
      { kind: "coplanner", id: "proj-1", owner: STANDALONE_FLOWTASK_CONV_ID },
    ],
  );
  assert.equal(partial.blockedItems.length, 1);
  assert.equal(partial.blockedItems[0].itemId, "dev1:/a.js");
  assert.equal(s.hasAuxWindows(), true);
  assert.equal(s.getAuxWindowSnapshot(auxId).items.length, 1);
  assert.equal(s.getAuxWindowSnapshot(auxId).items[0].itemId, "dev1:/a.js");

  // Once unblocked, second reclaimAuxWindow reclaims remaining item and prunes auxId cleanly.
  const full = s.reclaimAuxWindow(auxId, { canReclaimItem: () => ({ ok: true }) });
  assert.equal(full.ok, true);
  assert.equal(full.blocked, false);
  assert.equal(full.partial, false);
  assert.deepEqual(full.emptiedAuxWindowIds, [auxId]);
  assert.equal(full.reclaimed.length, 1);
  assert.equal(full.reclaimed[0].ownerConversationId, "conv-A");
  assert.equal(s.hasAuxWindows(), false);
});

test("aux:reclaim-window reclaims ALL tabs across conversations & modalities, preserves live WebContentsView and fresh drafts, and destroys empty aux window", async () => {
  const h = makeManagerHarness();

  const pWebA = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-a1", ownerConversationId: "conv-A", title: "Alpha Docs" });
  const auxId = pWebA.auxWindowId;
  const pCodeA = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/app.js", ownerConversationId: "conv-A", title: "app.js", targetAuxWindowId: auxId });
  const pWebB = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-b1", ownerConversationId: "conv-B", title: "Beta Console", targetAuxWindowId: auxId });
  const pDocB = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-b1", ownerConversationId: "conv-B", title: "Design Doc", targetAuxWindowId: auxId });
  const pWebG = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-g1", ownerConversationId: "__global__", title: "Standalone Web", targetAuxWindowId: auxId });
  const pFt = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-42", ownerConversationId: STANDALONE_FLOWTASK_CONV_ID, title: "Q1 Plan", targetAuxWindowId: auxId });

  assert.equal(h.auxWins.length, 1);
  const bw = h.auxWins[0];
  const auxEv = h.makeAuxEvent(bw);
  await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true, supportsViewportStill: true });

  // Simulate live WebContentsView currently mounted inside aux bw!
  assert.equal(h.liveViews.get("web-a1").host, bw);
  assert.equal(h.liveViews.get("web-b1").host, bw);
  assert.equal(h.liveViews.get("web-g1").host, bw);

  // Seed a STALE cached blockedReason in liveItemStatus (e.g. poller hadn't ticked since modal closed)
  // to verify live RPC export supersedes stale cached state.
  await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
    itemKey: pFt.itemKey,
    editing: true,
    blockedReason: "coplanner_editing_in_progress",
    blockedMessage: "stale editing flag",
  });

  // Wire live export-item-handoff replies from aux renderer for all 3 non-browser items
  const initialExportRequests = [];
  const finalVerifyRequests = [];
  bw.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      if (data.phase === "final-verify") finalVerifyRequests.push(data.itemKey);
      else initialExportRequests.push(data.itemKey);
      let handoff = null;
      if (data.itemKey === pCodeA.itemKey) {
        handoff = { kind: "cocoder", dirty: true, content: "const liveDraft = 'fresh';\n", baseContentHash: "abc" };
      } else if (data.itemKey === pDocB.itemKey) {
        handoff = { kind: "cowriter", docId: "doc-b1", yjsUpdateBase64: "AQID", pendingQueueBase64: ["BAU="], pendingQueueCount: 1 };
      } else if (data.itemKey === pFt.itemKey) {
        handoff = { kind: "coplanner", projectId: "proj-42", activeSubTab: "graph", selectedTaskId: "task-7" };
      }
      h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
        reqId: data.reqId,
        result: { ok: true, handoff },
      });
    }
  };

  const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
  assert.equal(res.ok, true);
  assert.equal(res.blocked, false);
  assert.equal(res.partial, false);
  assert.equal(res.reclaimed.length, 6);
  assert.deepEqual(res.emptiedAuxWindowIds, [auxId]);
  assert.deepEqual(initialExportRequests, [pCodeA.itemKey, pDocB.itemKey, pFt.itemKey]);
  assert.deepEqual(finalVerifyRequests, [pCodeA.itemKey, pDocB.itemKey, pFt.itemKey]);

  // Aux BrowserWindow destroyed AFTER detaching all live WebContentsViews!
  assert.equal(bw.isDestroyed(), true);
  for (const wid of ["web-a1", "web-b1", "web-g1"]) {
    const view = h.liveViews.get(wid);
    assert.equal(view._destroyedByHost, false, `live WebContentsView ${wid} must NOT be destroyed`);
    assert.equal(view.host, h.mainWin, `live WebContentsView ${wid} must be reparented to mainWin`);
    assert.equal(h.mainAttachedViews.has(view), true);
  }
  assert.ok(h.zoomSyncedIds.includes("web-a1"));
  assert.ok(h.zoomSyncedIds.includes("web-b1"));
  assert.ok(h.zoomSyncedIds.includes("web-g1"));
  // H2: Only __global__ (whose preferred active item IS cobrowser web-g1) gets tab.activate!
  // conv-A (preferred CoCoder) and conv-B (preferred FlowDoc) MUST NOT dispatch tab.activate and clobber layout!
  assert.equal(h.activatedTabs.some((t) => t.id === "web-a1" && t.conversationId === "conv-A"), false);
  assert.equal(h.activatedTabs.some((t) => t.id === "web-b1" && t.conversationId === "conv-B"), false);
  assert.ok(h.activatedTabs.some((t) => t.id === "web-g1" && t.conversationId === "__global__"));

  // Main window received ONE atomic aux:global-state with all 6 items under original owners + all 3 fresh handoffs
  const globalMsg = [...h.mainSent].reverse().find((m) => m.ch === "aux:global-state" && m.data?.reclaimReason === "user-reclaim-window");
  assert.ok(globalMsg, "main window must receive user-reclaim-window global state");
  assert.equal(globalMsg.data.activateInMain, true);
  assert.equal(globalMsg.data.reclaimedItems.length, 6);
  const ownersByKey = Object.fromEntries(globalMsg.data.reclaimedItems.map((x) => [x.itemKey, x.ownerConversationId]));
  assert.equal(ownersByKey[pWebA.itemKey], "conv-A");
  assert.equal(ownersByKey[pCodeA.itemKey], "conv-A");
  assert.equal(ownersByKey[pWebB.itemKey], "conv-B");
  assert.equal(ownersByKey[pDocB.itemKey], "conv-B");
  assert.equal(ownersByKey[pWebG.itemKey], "__global__");
  assert.equal(ownersByKey[pFt.itemKey], STANDALONE_FLOWTASK_CONV_ID);
  assert.equal(globalMsg.data.reclaimHandoffByKey[pCodeA.itemKey]?.content, "const liveDraft = 'fresh';\n");
  assert.equal(globalMsg.data.reclaimHandoffByKey[pDocB.itemKey]?.yjsUpdateBase64, "AQID");
  assert.equal(globalMsg.data.reclaimHandoffByKey[pFt.itemKey]?.selectedTaskId, "task-7");
  assert.equal(globalMsg.data.preferredActiveItemByConv?.["conv-A"], pCodeA.itemKey);
  assert.equal(globalMsg.data.preferredActiveItemByConv?.["conv-B"], pDocB.itemKey);
  assert.equal(globalMsg.data.preferredActiveItemByConv?.["__global__"], pWebG.itemKey);
  assert.equal(globalMsg.data.preferredActiveItemByConv?.[STANDALONE_FLOWTASK_CONV_ID], pFt.itemKey);
  h.mgr.destroyAll();
});

test("aux:reclaim-window partial failure preserves blocked item in aux window with clear notice while reclaiming safe items and live browser views", async () => {
  const h = makeManagerHarness();

  const pWebA = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-a1", ownerConversationId: "conv-A", title: "Alpha Docs" });
  const auxId = pWebA.auxWindowId;
  const pCodeA = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/dirty.js", ownerConversationId: "conv-A", title: "dirty.js", targetAuxWindowId: auxId });
  const pDocB = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-b1", ownerConversationId: "conv-B", title: "Spec B", targetAuxWindowId: auxId });

  const bw = h.auxWins[0];
  const auxEv = h.makeAuxEvent(bw);
  await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true, supportsViewportStill: true });

  // Block dirty.js (offline dirty); allow doc-b1 and web-a1
  bw.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      if (data.itemKey === pCodeA.itemKey) {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: {
            ok: false,
            blocked: true,
            reason: "cocoder_offline_dirty_blocked",
            userMessage: "该执行端当前离线且文件存在未保存改动，已阻止跨窗迁移以保护未保存内容。",
          },
        });
      } else {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: {
            ok: true,
            handoff: { kind: "cowriter", docId: "doc-b1", yjsUpdateBase64: "Bwg=" },
          },
        });
      }
    }
  };

  const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.partial, true);
  assert.equal(res.reclaimed.length, 2);
  assert.equal(res.blockedItems.length, 1);
  assert.equal(res.blockedItems[0].itemKey, pCodeA.itemKey);
  assert.match(res.userMessage, /已将 2 个标签页收回主窗口/);
  assert.match(res.userMessage, /dirty\.js/);
  assert.match(res.userMessage, /未保存改动/);

  // Aux window MUST stay open hosting ONLY the blocked item (never closed!)
  assert.equal(bw.isDestroyed(), false);
  const auxStateRes = await h.ipcHandlers.get("aux:get-state")(auxEv);
  assert.equal(auxStateRes.ok, true);
  assert.equal(auxStateRes.state.items.length, 1);
  assert.equal(auxStateRes.state.items[0].itemKey, pCodeA.itemKey);
  assert.equal(auxStateRes.state.activeItemKey, pCodeA.itemKey);

  // Reclaimed CoBrowser live view reparented to mainWin without destruction!
  const webView = h.liveViews.get("web-a1");
  assert.equal(webView._destroyedByHost, false);
  assert.equal(webView.host, h.mainWin);

  // Aux window received explicit notify banner
  const notifyMsg = [...bw._sent].reverse().find((m) => m.ch === "aux:notify");
  assert.ok(notifyMsg);
  assert.match(notifyMsg.data.message, /dirty\.js/);
  h.mgr.destroyAll();
});

test("aux:reclaim-window guards concurrent reclaim, mid-reclaim newly added items, unauthorized callers, and preserves native bw close behavior", async () => {
  const h = makeManagerHarness();

  const pWebA = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-a1", ownerConversationId: "conv-A", title: "Alpha Docs" });
  const auxId = pWebA.auxWindowId;
  const pCodeA = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/slow.js", ownerConversationId: "conv-A", title: "slow.js", targetAuxWindowId: auxId });

  // Second sibling aux window for authorization test
  const pWebB = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-b1", ownerConversationId: "conv-B", title: "Beta" });
  const bw1 = h.auxWins[0];
  const bw2 = h.auxWins[1];
  const auxEv1 = h.makeAuxEvent(bw1);
  const auxEv2 = h.makeAuxEvent(bw2);
  await h.ipcHandlers.get("aux:ready")(auxEv1, { supportsMultiKindHosts: true });
  await h.ipcHandlers.get("aux:ready")(auxEv2, { supportsMultiKindHosts: true });

  // Hold initial export RPC open to test concurrent re-entrancy & mid-reclaim new item guard
  let releaseExport = null;
  bw1.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      if (data.phase === "final-verify") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv1, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", dirty: false } },
          });
        });
        return;
      }
      releaseExport = () => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv1, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cocoder", dirty: false } },
        });
      };
    }
  };

  const firstPromise = h.ipcHandlers.get("aux:reclaim-window")(auxEv1, { activateInMain: true });
  assert.ok(releaseExport, "export RPC should be in flight");

  // Concurrent second click must be rejected cleanly with reclaim_in_progress
  const secondRes = await h.ipcHandlers.get("aux:reclaim-window")(auxEv1, { activateInMain: true });
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.reason, "reclaim_in_progress");

  // Native close event while reclaim is in-flight must preventDefault and NOT close/corrupt!
  let closePrevented = false;
  bw1.emit("close", { preventDefault: () => { closePrevented = true; } });
  assert.equal(closePrevented, true);
  assert.equal(bw1.isDestroyed(), false);

  // C2b: Concurrent detach/close/reclaim-conv/drag into aux1 WHILE export RPC is in-flight MUST be rejected!
  const midDetachBlocked = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-mid-blocked", ownerConversationId: "conv-A", title: "Mid Blocked", targetAuxWindowId: auxId });
  assert.equal(midDetachBlocked.ok, false);
  assert.equal(midDetachBlocked.reason, "reclaim_in_progress");

  const midReclaimConvBlocked = await h.ipcHandlers.get("aux:reclaim-conversation")(auxEv1, { conversationId: "conv-A" });
  assert.equal(midReclaimConvBlocked.ok, false);
  assert.equal(midReclaimConvBlocked.reason, "reclaim_in_progress");

  const midCloseItemBlocked = await h.ipcHandlers.get("aux:close-item")(auxEv1, { itemKey: pWebA.itemKey });
  assert.equal(midCloseItemBlocked.ok, false);
  assert.equal(midCloseItemBlocked.reason, "reclaim_in_progress");

  // Belt-and-suspenders: even if state mutated directly mid-reclaim (ALL kinds including cobrowser!),
  // reclaimWindow MUST block uninspected items with `item_added_during_reclaim`!
  const directDoc = h.mgr.__state.placeItemInAux({ kind: "cowriter", itemId: "doc-mid", ownerConversationId: "conv-A", title: "Mid Doc", targetAuxWindowId: auxId });
  h.browserLive.set("web-mid", { id: "web-mid", ownerConversationId: "conv-A", title: "Mid Web", url: "https://mid.example", live: true });
  const directWeb = h.mgr.__state.placeItemInAux({ kind: "cobrowser", itemId: "web-mid", ownerConversationId: "conv-A", title: "Mid Web", targetAuxWindowId: auxId });
  assert.equal(directDoc.ok && directWeb.ok, true);

  releaseExport();
  const firstRes = await firstPromise;
  assert.equal(firstRes.partial, true);
  assert.equal(firstRes.reclaimed.length, 2);
  assert.equal(firstRes.blockedItems.length, 2);
  assert.deepEqual(
    firstRes.blockedItems.map((b) => [b.itemKey, b.reason]).sort(),
    [
      [directWeb.itemKey, "item_added_during_reclaim"],
      [directDoc.itemKey, "item_added_during_reclaim"],
    ].sort(),
  );
  assert.equal(bw1.isDestroyed(), false);

  // Native close button existing behavior: when doc-mid blocks live export, bw.on("close") cancels close atomically
  // and preserves ALL remaining tabs (including web-mid in bw1).
  bw1.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv1, {
        reqId: data.reqId,
        result: { ok: false, blocked: true, reason: "cowriter_ws_buffer_draining", userMessage: "正在同步" },
      });
    }
  };
  let nativeClosePrevented = false;
  bw1.emit("close", { preventDefault: () => { nativeClosePrevented = true; } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(nativeClosePrevented, true);
  assert.equal(bw1.isDestroyed(), false);
  const stillInBw1 = await h.ipcHandlers.get("aux:get-state")(auxEv1);
  // Both doc-mid and web-mid stay in bw1 (atomic native close gate unchanged!)
  assert.equal(stillInBw1.state.allHostedItemKeys.length, 2);

  // Unauthorized caller cannot invoke aux:reclaim-window
  const badRes = await h.ipcHandlers.get("aux:reclaim-window")(
    { sender: { mainFrame: { id: "x" }, isDestroyed: () => false, getURL: () => "https://evil.example" }, senderFrame: { id: "x" } },
    { auxWindowId: pWebB.auxWindowId },
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error, "forbidden");

  // H4: Sibling aux2 passing mismatched auxWindowId (aux1) MUST return forbidden and NOT destroy aux2!
  const crossAuxRes = await h.ipcHandlers.get("aux:reclaim-window")(auxEv2, { auxWindowId: auxId, activateInMain: true });
  assert.equal(crossAuxRes.ok, false);
  assert.equal(crossAuxRes.error, "forbidden");
  assert.equal(bw2.isDestroyed(), false);
  assert.equal(bw1.isDestroyed(), false);

  // Sibling aux2 calling aux:reclaim-window without target (or targeting itself) reclaims ONLY aux2, never aux1!
  const aux2Res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv2, { activateInMain: true });
  assert.equal(aux2Res.ok, true);
  assert.equal(aux2Res.auxWindowId, pWebB.auxWindowId);
  assert.equal(bw2.isDestroyed(), true);
  assert.equal(bw1.isDestroyed(), false);
  h.mgr.destroyAll();
});

test("AuxWorkspaceWindowRoot top-right reclaim button invokes aux.reclaimWindow(true) with double-click guard and clear partial-block notice", async () => {
  await withDom(async ({ win, doc }) => {
    const { default: AuxWorkspaceWindowRoot } = loadJsxModule(
      path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"),
    );

    let stateCb = null;
    const calls = { reclaimWindow: [], reclaimItem: [], reclaimConversation: [], closeItem: [] };
    let resolveReclaimWindow = null;

    win.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: null }),
      onState: (cb) => { stateCb = cb; return () => {}; },
      onThemeChanged: () => () => {},
      onDragState: () => () => {},
      onBookmarksChanged: () => () => {},
      onProxyState: () => () => {},
      onZoom: () => () => {},
      onChromeVisibility: () => () => {},
      onPtrDragFeedback: () => () => {},
      onPtrDragCancelled: () => () => {},
      onSessionContext: () => () => {},
      onPreloadKind: () => () => {},
      onNotify: () => () => {},
      onBeforeCloseItem: () => () => {},
      onExportItemHandoff: () => () => {},
      onHandoffPlay: () => () => {},
      listBookmarks: async () => ({ bookmarks: [] }),
      getProxyState: async () => ({ state: { mode: "direct", buttonEnabled: false } }),
      getZoom: async () => ({ zoom: 1 }),
      getSessionContext: async () => ({ ok: false }),
      setViewportBounds: async () => ({ ok: true }),
      updateDropSurfaces: async () => ({ ok: true }),
      reclaimWindow: (activateInMain) => {
        calls.reclaimWindow.push(activateInMain);
        return new Promise((resolve) => { resolveReclaimWindow = resolve; });
      },
      reclaimItem: async (itemKey, activateInMain) => {
        calls.reclaimItem.push({ itemKey, activateInMain });
        return { ok: true };
      },
      reclaimConversation: async (cid, activateInMain) => {
        calls.reclaimConversation.push({ cid, activateInMain });
        return { ok: true };
      },
      closeItem: async (itemKey) => {
        calls.closeItem.push(itemKey);
        return { ok: true };
      },
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(React.createElement(AuxWorkspaceWindowRoot));
    });

    await act(async () => {
      stateCb?.({
        auxWindowId: "aux-1",
        activeConversationId: "conv-A",
        displayedConversationId: "conv-A",
        displayedConversationTitle: "对话 A",
        displayMode: "active",
        showConversationBar: true,
        conversations: [
          { conversationId: "conv-A", title: "对话 A", itemCount: 2, active: true },
          { conversationId: "conv-B", title: "对话 B", itemCount: 1, active: false },
        ],
        items: [
          { itemKey: "cobrowser:w1", kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-A", title: "Site 1", url: "https://one.test", meta: {} },
          { itemKey: "cocoder:conv-A::dev1:/a.js", kind: "cocoder", itemId: "dev1:/a.js", ownerConversationId: "conv-A", title: "a.js", url: "", meta: { dirty: true } },
        ],
        allHostedItemKeys: ["cobrowser:w1", "cocoder:conv-A::dev1:/a.js", "cowriter:conv-B::doc-1"],
        activeItemKey: "cobrowser:w1",
      });
    });

    const btn = doc.getElementById("btn-reclaim-active");
    assert.ok(btn, "top-right reclaim button must exist");
    assert.match(btn.title, /全部标签页/);

    // Rapid double-click should only invoke reclaimWindow once while in flight!
    await act(async () => {
      btn.click();
      btn.click();
    });
    assert.deepEqual(calls.reclaimWindow, [true]);
    assert.equal(calls.reclaimItem.length, 0, "top-right reclaim button must NOT call single-item reclaimItem");
    assert.equal(calls.closeItem.length, 0, "top-right reclaim button must NOT call closeItem");
    assert.equal(btn.disabled, true);

    await act(async () => {
      resolveReclaimWindow({
        ok: false,
        blocked: true,
        partial: true,
        userMessage: "已将 2 个标签页收回主窗口；1 个暂不能安全收回，已保留在当前窗口（a.js：离线脏编辑）",
      });
      await Promise.resolve();
    });

    assert.equal(btn.disabled, false);
    const notice = doc.getElementById("nav-notice");
    assert.ok(notice);
    assert.match(notice.textContent, /已将 2 个标签页收回主窗口/);
    assert.match(notice.textContent, /a\.js/);

    await act(async () => { root.unmount(); });
  });
});

test("ChatConversationPanel & CobrowserPane preferredActiveItemByConv gating prevents multi-modality layout clobbering and clears stale auxCollabNotice on retry", () => {
  const chatSrc = fs.readFileSync(path.join(ROOT, "src/components/ChatConversationPanel.jsx"), "utf8");
  const browserSrc = fs.readFileSync(path.join(ROOT, "src/components/CobrowserPane.jsx"), "utf8");
  assert.match(chatSrc, /preferredActiveItemByConv\?\.\[cid\]/, "ChatConversationPanel must consult preferredActiveItemByConv per conversation");
  assert.match(chatSrc, /shouldActivateBrowser/, "CoBrowser reclaim listener must not fight a preferred non-browser modality");
  assert.match(chatSrc, /shouldActivateItem/, "Non-browser reclaim loop must only switch chatLayoutMode for preferred item when present");
  assert.match(chatSrc, /clearAuxCollabNotice/, "ChatConversationPanel must clear stale auxCollabNotice on successful retry drag/detach");
  assert.match(browserSrc, /preferredActiveItemByConv\?\.\[myGroupKey\]/, "CobrowserPane must activate preferred reclaimed browser tab");
});

test("AuxWorkspaceWindowRoot pointerdown synchronously captures real host editing state before blur and #btn-reclaim-active prevents focus-stealing mousedown", async () => {
  await withDom(async ({ win, doc }) => {
    const { default: AuxWorkspaceWindowRoot } = loadJsxModule(
      path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"),
    );

    let stateCb = null;
    const ptrDragStarts = [];
    let hostEditingNow = true;
    let exportCallsAtPointerDown = 0;

    // Fake multi-kind host registering real exportHandoff that checks active editing synchronously
    function FakeFlowTaskHost({ item, registerHandlers }) {
      React.useEffect(() => {
        return registerHandlers(item.itemKey, {
          beforeClose: async () => ({ ok: !hostEditingNow, blocked: hostEditingNow }),
          exportHandoff: async () => {
            exportCallsAtPointerDown += 1;
            if (hostEditingNow) {
              return {
                ok: false,
                blocked: true,
                reason: "coplanner_editing_in_progress",
                userMessage: "正在画布中编辑任务标题，请先按 Enter 提交或按 Esc 取消后再移出或收回。",
              };
            }
            return {
              ok: true,
              handoff: { kind: "coplanner", projectId: item.itemId, selectedTaskId: "t-1" },
            };
          },
        });
      }, [item.itemKey, item.itemId, registerHandlers]);
      return React.createElement(
        "div",
        {
          className: "aux-kind-slot aux-kind-slot--coplanner",
          "data-aux-kind": "coplanner",
          "data-aux-item-key": item.itemKey,
          "data-aux-owner-conv": item.ownerConversationId,
          "data-aux-owner-project": item.itemId,
        },
        React.createElement("input", { id: "ft-live-input", type: "text", defaultValue: "editing" }),
      );
    }

    win.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: null }),
      onState: (cb) => { stateCb = cb; return () => {}; },
      onThemeChanged: () => () => {},
      onDragState: () => () => {},
      onBookmarksChanged: () => () => {},
      onProxyState: () => () => {},
      onZoom: () => () => {},
      onChromeVisibility: () => () => {},
      onPtrDragFeedback: () => () => {},
      onPtrDragCancelled: () => () => {},
      onSessionContext: () => () => {},
      onPreloadKind: () => () => {},
      onNotify: () => () => {},
      onBeforeCloseItem: () => () => {},
      onExportItemHandoff: () => () => {},
      onHandoffPlay: () => () => {},
      listBookmarks: async () => ({ bookmarks: [] }),
      getProxyState: async () => ({ state: { mode: "direct", buttonEnabled: false } }),
      getZoom: async () => ({ zoom: 1 }),
      getSessionContext: async () => ({ ok: false }),
      setViewportBounds: async () => ({ ok: true }),
      updateDropSurfaces: async () => ({ ok: true }),
      reclaimWindow: async () => ({ ok: true }),
      ptrDragStart: async (payload) => {
        ptrDragStarts.push(payload);
        return { ok: true, dragId: `d-${ptrDragStarts.length}` };
      },
      ptrDragMove: async () => ({ ok: true, phase: "detached" }),
      ptrDragEnd: async () => ({ ok: true }),
      ptrDragCancel: async () => ({ ok: true }),
    };

    const root = createRoot(doc.getElementById("root"));
    await act(async () => {
      root.render(
        React.createElement(AuxWorkspaceWindowRoot, {
          loadMultiKindHosts: async () => ({ AuxFlowTaskItemHost: FakeFlowTaskHost }),
        }),
      );
    });

    await act(async () => {
      stateCb?.({
        auxWindowId: "aux-1",
        activeConversationId: "conv-A",
        displayedConversationId: "conv-A",
        displayedConversationTitle: "对话 A",
        displayMode: "active",
        showConversationBar: false,
        conversations: [{ conversationId: "conv-A", title: "对话 A", itemCount: 1, active: true }],
        items: [
          // Note: item.meta.editing is intentionally FALSE (stale poller!) to prove pointerdown reads REAL host state!
          { itemKey: "coplanner:conv-A::proj-1", kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-A", title: "Proj 1", url: "", meta: { editing: false } },
        ],
        allHostedItemKeys: ["coplanner:conv-A::proj-1"],
        activeItemKey: "coplanner:conv-A::proj-1",
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. Clicking #btn-reclaim-active mousedown must preventDefault so active editor is NOT blurred!
    const reclaimBtn = doc.getElementById("btn-reclaim-active");
    const mdEv = new win.MouseEvent("mousedown", { bubbles: true, cancelable: true });
    await act(async () => {
      reclaimBtn.dispatchEvent(mdEv);
    });
    assert.equal(mdEv.defaultPrevented, true, "#btn-reclaim-active mousedown must preventDefault to avoid blurring inline editors");

    // 2. Pointerdown on FlowTask tab captures editing=true synchronously BEFORE blur flips hostEditingNow=false!
    const tabEl = doc.querySelector('[data-item-key="coplanner:conv-A::proj-1"]');
    assert.ok(tabEl);
    tabEl.getBoundingClientRect = () => ({ left: 10, top: 10, width: 120, height: 32, right: 130, bottom: 42 });
    const PointerEv = win.PointerEvent || win.MouseEvent;
    await act(async () => {
      tabEl.dispatchEvent(new PointerEv("pointerdown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 40, clientY: 20, screenX: 140, screenY: 120 }));
      // Simulate focus blur clearing editing state AFTER pointerdown but BEFORE 5px pointermove!
      hostEditingNow = false;
      await Promise.resolve();
      win.dispatchEvent(new PointerEv("pointermove", { bubbles: true, cancelable: true, buttons: 1, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
      win.dispatchEvent(new PointerEv("pointerup", { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
    });

    assert.equal(exportCallsAtPointerDown, 1, "exportHandoff must run synchronously at pointerdown");
    assert.equal(ptrDragStarts.length, 1);
    assert.equal(ptrDragStarts[0].canLosslessTransfer, false, "pre-blur editing state MUST block drag even after blur");
    assert.equal(ptrDragStarts[0].blockedCode, "coplanner_editing_in_progress");
    assert.match(ptrDragStarts[0].blockedReason, /画布中编辑任务标题/);

    // 3. Subsequent retry when editing is genuinely finished -> succeeds cleanly with handoffState!
    await act(async () => {
      tabEl.dispatchEvent(new PointerEv("pointerdown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 40, clientY: 20, screenX: 140, screenY: 120 }));
      await Promise.resolve();
      win.dispatchEvent(new PointerEv("pointermove", { bubbles: true, cancelable: true, buttons: 1, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
      win.dispatchEvent(new PointerEv("pointerup", { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
    });
    assert.equal(ptrDragStarts.length, 2);
    assert.equal(ptrDragStarts[1].canLosslessTransfer, true);
    assert.equal(ptrDragStarts[1].blockedReason, "");
    assert.equal(ptrDragStarts[1].handoffState?.selectedTaskId, "t-1");

    await act(async () => { root.unmount(); });
  });
});

test("C1: Closed/recreated mainWin fails closed when unready or un-ACKed (0 data loss), and succeeds with full handoff once ready + ACKed", async () => {
  const h = makeManagerHarness({ autoMainReady: true, autoAckMain: false, mainReadyTimeoutMs: 80, mainReclaimAckTimeoutMs: 80 });
  const pCode = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/app.js", ownerConversationId: "conv-1", title: "app.js" });
  const auxId = pCode.auxWindowId;
  const pDoc = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1", title: "Spec Doc", targetAuxWindowId: auxId });
  const bw = h.auxWins[0];
  const auxEv = h.makeAuxEvent(bw);
  await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

  bw.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      const handoff = data.kind === "cocoder"
        ? { kind: "cocoder", filePath: "/app.js", content: "UNSAVED_CODE_V99", safeMode: true, dirty: true }
        : { kind: "cowriter", docId: "doc-1", pendingQueueBase64: ["T0ZGTElORQ=="], pendingQueueCount: 1 };
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, { reqId: data.reqId, result: { ok: true, handoff } });
      });
    }
  };

  // 1a) Destroy mainWin -> ensureMainWindow spawns unloaded about:blank -> MUST fail-closed & NOT destroy auxBw!
  h.mainWin.destroy();
  assert.equal(h.mainWin.isDestroyed(), true);
  const blockedUnready = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
  assert.equal(blockedUnready.ok, false);
  assert.equal(blockedUnready.blocked, true);
  assert.equal(blockedUnready.reason, "main_window_not_ready");
  assert.equal(bw.isDestroyed(), false, "auxBw MUST NOT be destroyed when recreated mainWin is not ready");
  assert.equal(Object.keys(h.mgr.getGlobalSnapshot().placements).length, 2, "items MUST remain safely in aux state");

  // 1b) Recreated mainWin finishes loading and calls aux:main-ready, but WITHHOLDS ACK -> MUST fail-closed!
  const newMain = h.mainWin;
  newMain._loading = false;
  newMain.webContents._url = "http://localhost:4000/index.html";
  await h.ipcHandlers.get("aux:main-ready")(h.makeMainEvent(newMain), { supportsReclaimAck: true });
  const blockedNoAck = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
  assert.equal(blockedNoAck.ok, false);
  assert.equal(blockedNoAck.blocked, true);
  assert.equal(blockedNoAck.reason, "main_window_ack_timeout");
  assert.equal(bw.isDestroyed(), false, "auxBw MUST NOT be destroyed without explicit main ACK");
  assert.equal(Object.keys(h.mgr.getGlobalSnapshot().placements).length, 2);

  // 1c) MainWin enables ACK -> reclaim succeeds, hands off 100% of drafts!
  h.setAutoAckMain(true);
  const okRes = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.reclaimed.length, 2);
  assert.equal(bw.isDestroyed(), true);
  const delivered = [...h.mainSent].reverse().find((m) => m.wcId === newMain.webContents.id && m.ch === "aux:global-state" && m.data?.reclaimHandoffByKey);
  assert.ok(delivered);
  assert.equal(delivered.data.reclaimHandoffByKey[pCode.itemKey]?.content, "UNSAVED_CODE_V99");
  assert.equal(delivered.data.reclaimHandoffByKey[pDoc.itemKey]?.pendingQueueCount, 1);
  h.mgr.destroyAll();
});

test("C2a + C2c: Mid-reclaim edit/modal invalidates stale t=0 export (stale_during_reclaim), and account switch aborts with zero cross-account leak", async () => {
  // C2a: Tab 1 exports v1 at t=0, user edits Tab 1 & opens modal while Tab 2 is awaiting export -> Tab 1 preserved!
  {
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/a.js", ownerConversationId: "conv-1", title: "a.js" });
    const auxId = p1.auxWindowId;
    const p2 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-b", ownerConversationId: "conv-1", title: "doc-b", targetAuxWindowId: auxId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    let releaseTab2 = null;
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      if (data.itemKey === p1.itemKey) {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", content: "v1-STALE" } },
          });
        });
      } else if (data.phase === "final-verify") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-b" } },
          });
        });
      } else {
        releaseTab2 = () => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-b" } },
          });
        };
      }
    };

    const reclaimP = h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(releaseTab2, "Tab 2 export must be in flight");

    // User edits Tab 1 and opens modal mid-reclaim!
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: p1.itemKey,
      editing: true,
      blockedReason: "unsaved_modal_open",
      blockedMessage: "弹窗未关闭",
      handoffSnapshot: { kind: "cocoder", content: "v2-FRESH-USER-EDIT" },
    });

    releaseTab2();
    const res = await reclaimP;
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.partial, true);
    assert.equal(bw.isDestroyed(), false, "auxBw MUST stay alive to protect Tab 1's v2 edit");
    assert.equal(res.blockedItems.length, 1);
    assert.equal(res.blockedItems[0].itemKey, p1.itemKey);
    assert.equal(res.blockedItems[0].reason, "stale_during_reclaim");
    assert.deepEqual(res.reclaimed.map((r) => r.itemKey), [p2.itemKey]);
    h.mgr.destroyAll();
  }

  // C2c: Account switch during in-flight reclaim aborts and NEVER leaks Account A draft into Account B!
  {
    const h = makeManagerHarness();
    const pG = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-g1", ownerConversationId: "__global__", title: "Global" });
    const auxId = pG.auxWindowId;
    h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/secret.ts", ownerConversationId: "conv-acct-A", title: "secret.ts", targetAuxWindowId: auxId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    let reqSecret = null;
    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") reqSecret = data;
    };

    const reclaimP = h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(reqSecret);

    await h.ipcHandlers.get("aux:reset-for-account-change")(h.makeMainEvent(), {
      authenticated: true,
      reason: "account-switch",
      incomingAccountKey: "acct-B",
    });

    h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
      reqId: reqSecret.reqId,
      result: { ok: true, handoff: { kind: "cocoder", content: "ACCOUNT_A_PRIVATE_DRAFT" } },
    });
    const res = await reclaimP;
    assert.equal(res.ok, false);
    assert.equal(res.reason, "account_changed_during_reclaim");
    assert.equal(res.reclaimed.length, 0);

    // Re-detach same key under Account B -> MUST NEVER receive Account A draft!
    const pB = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/secret.ts", ownerConversationId: "conv-acct-A", title: "secret.ts" });
    const auxBwB = h.auxWins[h.auxWins.length - 1];
    const auxEvB = h.makeAuxEvent(auxBwB);
    await h.ipcHandlers.get("aux:ready")(auxEvB, { supportsMultiKindHosts: true });
    auxBwB.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEvB, { reqId: data.reqId, result: { ok: true, handoff: null } });
        });
      }
    };
    h.mainSent.length = 0;
    await h.ipcHandlers.get("aux:reclaim-window")(auxEvB, { activateInMain: false });
    const leaked = h.mainSent.find((m) => m.data?.reclaimHandoffByKey?.[pB.itemKey]?.content === "ACCOUNT_A_PRIVATE_DRAFT");
    assert.equal(leaked, undefined, "Account A draft MUST NEVER leak into Account B");
    h.mgr.destroyAll();
  }
});

test("C3 + H1a: Unready/reloading aux fails closed (never skips live export), and destroyed/pendingDialog CoBrowser is blocked", async () => {
  // C3: ready=false fails closed!
  {
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-1", title: "Proj 1" });
    const p2 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-1", title: "Doc 1", targetAuxWindowId: p1.auxWindowId });
    const bw = h.auxWins[0];
    let exportCalls = 0;
    bw.webContents._onSend = (ch) => { if (ch === "aux:export-item-handoff") exportCalls++; };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(h.makeMainEvent(), { auxWindowId: p1.auxWindowId, activateInMain: true });
    assert.equal(exportCalls, 0);
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.reason, "aux_window_not_ready");
    assert.equal(bw.isDestroyed(), false);

    // B1 + C3: Sub-iframe / same-doc navigations MUST NOT break ready, while genuine main-frame
    // reload (`did-start-navigation` with isMainFrame=true, isSameDocument=false) MUST drop ready=false!
    await h.ipcHandlers.get("aux:ready")(h.makeAuxEvent(bw), { supportsMultiKindHosts: true });
    bw.webContents.emit("did-start-loading");
    bw.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    bw.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    // Now emit genuine main-frame full reload -> drops ready=false and fails closed on BOTH reclaimWindow AND native bw.on("close") (B3)!
    bw.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    const resReloading = await h.ipcHandlers.get("aux:reclaim-window")(h.makeMainEvent(), { auxWindowId: p1.auxWindowId, activateInMain: true });
    assert.equal(resReloading.ok, false);
    assert.equal(resReloading.reason, "aux_window_not_ready");
    assert.equal(bw.isDestroyed(), false);

    let nativeClosePrevented = false;
    bw.emit("close", { preventDefault: () => { nativeClosePrevented = true; } });
    assert.equal(nativeClosePrevented, true, "B3: native bw.on('close') MUST fail-closed when !rec.ready and non-browser items hosted");
    assert.equal(bw.isDestroyed(), false);
    assert.equal(Object.keys(h.mgr.getGlobalSnapshot().placements).length, 2);
    assert.equal(p2.ok, true);
    h.mgr.destroyAll();
  }

  // H1a: Destroyed CoBrowser & CoBrowser with pendingDialog MUST be blocked and NEVER invoke tab.activate!
  {
    const h = makeManagerHarness();
    const pBad = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-a1", ownerConversationId: "conv-A", title: "Bad" });
    const pDlg = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-b1", ownerConversationId: "conv-B", title: "Dialog", targetAuxWindowId: pBad.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    h.browserLive.delete("web-a1");
    h.browserLive.set("web-b1", { id: "web-b1", ownerConversationId: "conv-B", title: "Dialog", url: "https://b.example", live: true, pendingDialog: { requestId: "dlg-1", type: "confirm", message: "Leave?" } });

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.reclaimed.length, 0);
    assert.equal(res.blockedItems.length, 2);
    assert.equal(res.blockedItems.find((b) => b.itemId === "web-a1")?.reason, "cobrowser_unavailable");
    assert.equal(res.blockedItems.find((b) => b.itemId === "web-b1")?.reason, "cobrowser_pending_dialog_blocked");
    assert.equal(h.activatedTabs.length, 0);
    assert.equal(bw.isDestroyed(), false);
    assert.equal(pDlg.ok, true);
    h.mgr.destroyAll();
  }
});

test("H1b + H2 + H3 + M1 + M2 + L1 regression checks (browserView/fullscreen reparent, layout activation, special convs, static shell, pending slot)", () => {
  const browserViewSrc = fs.readFileSync(path.join(ROOT, "main/browserView.js"), "utf8");
  const fullscreenSrc = fs.readFileSync(path.join(ROOT, "main/cobrowserFullscreen.js"), "utf8");
  const cobrowserPaneSrc = fs.readFileSync(path.join(ROOT, "src/components/CobrowserPane.jsx"), "utf8");
  const standalonePaneSrc = fs.readFileSync(path.join(ROOT, "src/components/StandaloneCobrowserPane.jsx"), "utf8");
  const indexSrc = fs.readFileSync(path.join(ROOT, "src/index.js"), "utf8");
  const chatPanelSrc = fs.readFileSync(path.join(ROOT, "src/components/ChatConversationPanel.jsx"), "utf8");
  const staticShellSrc = fs.readFileSync(path.join(ROOT, "bridge/aux-workspace-window.js"), "utf8");
  const mgrSrc = fs.readFileSync(path.join(ROOT, "main/auxWorkspaceManager.js"), "utf8");

  // H1b: browserView detaches reclaimed views from auxBw under navigationOverlay, htmlFullscreen, privatePresented, close-pending
  assert.match(browserViewSrc, /function detachFromNonMainHosts/);
  assert.match(browserViewSrc, /detachFromNonMainHosts\(win,\s*"aux-reclaim-nav-overlay"\)/);
  assert.match(browserViewSrc, /detachFromNonMainHosts\(win,\s*"aux-reclaim-reconcile"\)/);
  assert.match(browserViewSrc, /detachFromNonMainHosts\(win,\s*'aux-reclaim-private-presentation'\)/);
  assert.match(fullscreenSrc, /expectedShell && r\.shell !== expectedShell/);

  // H2 & M1: CobrowserPane & ChatConversationPanel agree on single deterministic activation winner without clobber/thrash
  assert.match(cobrowserPaneSrc, /const activationWinner = preferredInConv \|\| mineInConv\[0\] \|\| null/);
  assert.match(cobrowserPaneSrc, /if \(activationWinner && activationWinner\.kind === "cobrowser"\)/);
  assert.match(chatPanelSrc, /const activationTarget = preferredInConv \|\| mine\[0\] \|\| null/);
  assert.match(chatPanelSrc, /extractFlowtaskHandoff\(coplannerPaneShellRef\.current,\s*\{\s*conversationId:\s*cid/);

  // H3: index.js gates __flowtask__ on preferredActiveItemKey and opens standalone browser for __global__
  assert.match(indexSrc, /shouldActivateFt/);
  assert.match(indexSrc, /shouldActivateGlobal/);
  assert.match(indexSrc, /setStandaloneBrowserOpen\(true\)/);
  assert.match(standalonePaneSrc, /st\.reclaimedItems\.filter/);

  // C1: index.js completes mainReady + stage/abort + ackReclaimDelivery handshake
  assert.match(indexSrc, /auxApi\.mainReady\(\{\s*supportsReclaimAck:\s*true\s*\}\)/);
  assert.match(indexSrc, /auxApi\.onReclaimHandoffStage/);
  assert.match(indexSrc, /auxApi\.ackReclaimDelivery/);

  // M2: static shell guards double-click and prevents mousedown focus blur
  assert.match(staticShellSrc, /let reclaimingWindow = false/);
  assert.match(staticShellSrc, /btnReclaimActive\.addEventListener\("mousedown"/);

  // L1: reclaimWindowToMain does NOT invoke cancelPendingSlot
  const reclaimFnStart = mgrSrc.indexOf("function reclaimWindowToMain(");
  const reclaimFnBody = mgrSrc.slice(reclaimFnStart, mgrSrc.indexOf("function syncActiveConversation(", reclaimFnStart));
  assert.equal(/cancelPendingSlot\s*\??\.\s*\(|cancelPendingSlot\s*\(/.test(reclaimFnBody), false, "reclaimWindowToMain must not wipe pending 503 restore slots");
});

test("C4c + M2: AuxWorkspaceWindowRoot delegates cowriter/coplanner pre-blur guard to inspectAuxSlotPreBlurGuard (FlowBase, portals, idle title, unmounted, & HTML5 drag fallback)", async () => {
  await withDom(async ({ win, doc }) => {
    const { default: AuxWorkspaceWindowRoot } = loadJsxModule(
      path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"),
    );

    let stateCb = null;
    let cowriterExportCalls = 0;
    const ptrDragStarts = [];
    let flowdocHostMode = "idle-title"; // "idle-title" | "dirty-title" | "flowbase-dirty" | "clean"

    function FakeFlowDocHost({ item, registerHandlers }) {
      React.useEffect(() => {
        if (!registerHandlers || !item?.itemKey) return undefined;
        return registerHandlers(item.itemKey, {
          exportHandoff: async () => {
            cowriterExportCalls += 1;
            return { ok: true, handoff: { kind: "cowriter", docId: item.itemId } };
          },
        });
      }, [registerHandlers, item?.itemKey, item?.itemId]);
      const wrapSlot = (child) =>
        React.createElement(
          "div",
          {
            className: "aux-kind-slot aux-kind-slot--cowriter",
            "data-aux-kind": "cowriter",
            "data-aux-item-key": item.itemKey,
          },
          child,
        );
      if (flowdocHostMode === "flowbase-dirty") {
        return wrapSlot(
          React.createElement(
            "div",
            {
              className: "flowbase-view",
              "data-aux-flowbase-dirty": "true",
              "data-aux-flowbase-dirty-label": "多维表仪表盘",
            },
            "FlowBase Dirty",
          ),
        );
      }
      if (flowdocHostMode === "dirty-title") {
        return wrapSlot(
          React.createElement(
            "div",
            { className: "fake-flowdoc-host" },
            React.createElement("input", {
              className: "doc-title-display",
              "data-editable-title-managed": "true",
              "data-editable-title-editing": "true",
              "data-editable-title-dirty": "true",
              defaultValue: "Edited Title",
            }),
          ),
        );
      }
      if (flowdocHostMode === "idle-title") {
        return wrapSlot(
          React.createElement(
            "div",
            { className: "fake-flowdoc-host" },
            React.createElement("input", {
              id: "idle-title-input",
              className: "doc-title-display",
              "data-editable-title-managed": "true",
              "data-editable-title-editing": "true",
              defaultValue: "Unchanged Title",
            }),
          ),
        );
      }
      return wrapSlot(React.createElement("div", { className: "fake-flowdoc-host" }, "Doc Body"));
    }

    win.flopsAuxWindow = {
      platform: "darwin",
      getState: async () => ({ ok: false }),
      ready: async () => ({ ok: true }),
      onState: (cb) => { stateCb = cb; return () => {}; },
      onThemeChanged: () => () => {},
      onDragState: () => () => {},
      onPtrDragFeedback: () => () => {},
      onPtrDragCancelled: () => () => {},
      onSessionContext: () => () => {},
      onPreloadKind: () => () => {},
      onNotify: () => () => {},
      onBeforeCloseItem: () => () => {},
      onExportItemHandoff: () => () => {},
      onHandoffPlay: () => () => {},
      listBookmarks: async () => ({ bookmarks: [] }),
      getProxyState: async () => ({ state: { mode: "direct", buttonEnabled: false } }),
      getZoom: async () => ({ zoom: 1 }),
      getSessionContext: async () => ({ ok: false }),
      setViewportBounds: async () => ({ ok: true }),
      updateDropSurfaces: async () => ({ ok: true }),
      reclaimWindow: async () => ({ ok: true }),
      selectInnerTab: async () => ({ ok: true }),
      ptrDragStart: async (payload) => {
        ptrDragStarts.push(payload);
        return { ok: true, dragId: `d-${ptrDragStarts.length}` };
      },
      ptrDragMove: async () => ({ ok: true, phase: "detached" }),
      ptrDragEnd: async () => ({ ok: true }),
      ptrDragCancel: async () => ({ ok: true }),
    };

    const root = createRoot(doc.getElementById("root"));
    const pushState = async (items, activeItemKey) => {
      await act(async () => {
        stateCb?.({
          auxWindowId: "aux-1",
          activeConversationId: "conv-A",
          displayedConversationId: "conv-A",
          displayedConversationTitle: "对话 A",
          displayMode: "active",
          showConversationBar: false,
          conversations: [{ conversationId: "conv-A", title: "对话 A", itemCount: items.length, active: true }],
          items,
          allHostedItemKeys: items.map((i) => i.itemKey),
          activeItemKey,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await act(async () => {
      root.render(
        React.createElement(AuxWorkspaceWindowRoot, {
          loadMultiKindHosts: async () => ({ AuxFlowDocItemHost: FakeFlowDocHost }),
        }),
      );
    });

    const baseItems = [
      // Stale meta.editing=true on mounted doc verifies authoritative inspectAuxSlotPreBlurGuard doesn't falsely block!
      { itemKey: "cowriter:conv-A::doc-1", kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-A", title: "Spec Doc", url: "", meta: { docKind: "rich", editing: true } },
      // Unmounted webpage FlowDoc tab (never activated -> slotEl === null)
      { itemKey: "cowriter:conv-A::doc-web", kind: "cowriter", itemId: "doc-web", ownerConversationId: "conv-A", title: "Web Doc", url: "", meta: { docKind: "webpage" } },
    ];
    await pushState(baseItems, "cowriter:conv-A::doc-1");

    const PointerEv = win.PointerEvent || win.MouseEvent;
    const dragTab = async (itemKey) => {
      const tabEl = doc.querySelector(`[data-item-key="${itemKey}"]`);
      assert.ok(tabEl, `tab ${itemKey} should exist`);
      tabEl.getBoundingClientRect = () => ({ left: 10, top: 10, width: 120, height: 32, right: 130, bottom: 42 });
      await act(async () => {
        tabEl.dispatchEvent(new PointerEv("pointerdown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 40, clientY: 20, screenX: 140, screenY: 120 }));
        await Promise.resolve();
        win.dispatchEvent(new PointerEv("pointermove", { bubbles: true, cancelable: true, buttons: 1, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
        win.dispatchEvent(new PointerEv("pointerup", { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: 60, clientY: 80, screenX: 160, screenY: 180 }));
      });
    };

    // 1. M2: Plain click on FlowDoc tab MUST NOT trigger heavy Yjs exportHandoff!
    const tab1 = doc.querySelector('[data-item-key="cowriter:conv-A::doc-1"]');
    tab1.getBoundingClientRect = () => ({ left: 10, top: 10, width: 120, height: 32, right: 130, bottom: 42 });
    await act(async () => {
      tab1.dispatchEvent(new PointerEv("pointerdown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 40, clientY: 20, screenX: 140, screenY: 120 }));
      win.dispatchEvent(new PointerEv("pointerup", { bubbles: true, cancelable: true, button: 0, buttons: 0, clientX: 40, clientY: 20, screenX: 140, screenY: 120 }));
    });
    assert.equal(cowriterExportCalls, 0, "M2: plain FlowDoc tab click must NOT trigger heavy Yjs exportHandoff");

    // 2. Idle focused EditableTitle (managed+editing WITHOUT dirty) MUST NOT falsely block pointer drag!
    doc.getElementById("idle-title-input")?.focus();
    await dragTab("cowriter:conv-A::doc-1");
    assert.equal(ptrDragStarts.length, 1);
    assert.equal(ptrDragStarts[0].canLosslessTransfer, true, "idle focused EditableTitle must NOT falsely block drag");

    // 3. FlowBase dirty state MUST block pointer drag via inspectAuxSlotPreBlurGuard!
    flowdocHostMode = "flowbase-dirty";
    await pushState(
      [
        { itemKey: "cowriter:conv-A::doc-1", kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-A", title: "Base Doc", url: "", meta: { docKind: "flowbase" } },
        baseItems[1],
      ],
      "cowriter:conv-A::doc-1",
    );
    await dragTab("cowriter:conv-A::doc-1");
    assert.equal(ptrDragStarts.length, 2);
    assert.equal(ptrDragStarts[1].canLosslessTransfer, false, "FlowBase dirty state MUST block drag");
    assert.equal(ptrDragStarts[1].blockedCode, "cowriter_active_modal_blocked");

    // 4. Unmounted webpage FlowDoc tab (slotEl === null) MUST still be blocked by inspectAuxSlotPreBlurGuard!
    await dragTab("cowriter:conv-A::doc-web");
    assert.equal(ptrDragStarts.length, 3);
    assert.equal(ptrDragStarts[2].canLosslessTransfer, false, "unmounted webpage FlowDoc MUST be blocked");
    assert.equal(ptrDragStarts[2].blockedCode, "cowriter_webpage_iframe_not_supported");

    // 5. Unattributed real FlowDoc portaled modal (.flowdoc-visual-panel) MUST block pointer drag!
    flowdocHostMode = "clean";
    await pushState(baseItems, "cowriter:conv-A::doc-1");
    const portal = doc.createElement("div");
    portal.className = "flowdoc-visual-panel";
    portal.textContent = "Visual Edit";
    doc.body.appendChild(portal);
    await dragTab("cowriter:conv-A::doc-1");
    assert.equal(ptrDragStarts.length, 4);
    assert.equal(ptrDragStarts[3].canLosslessTransfer, false, "unattributed .flowdoc-visual-panel portal must block drag");
    assert.equal(ptrDragStarts[3].blockedCode, "cowriter_active_modal_blocked");
    portal.remove();

    await act(async () => { root.unmount(); });

    // 6. HTML5 drag fallback (no aux.ptrDragStart): verify real pre-blur capture on FlowBase dirty + idle title + unmounted webpage!
    const html5DragStarts = [];
    let html5StateCb = null;
    flowdocHostMode = "flowbase-dirty";
    win.flopsAuxWindow = {
      platform: "darwin",
      getState: async () => ({ ok: false }),
      ready: async () => ({ ok: true }),
      onState: (cb) => { html5StateCb = cb; return () => {}; },
      onThemeChanged: () => () => {},
      onDragState: () => () => {},
      onSessionContext: () => () => {},
      onPreloadKind: () => () => {},
      onNotify: () => () => {},
      onBeforeCloseItem: () => () => {},
      onExportItemHandoff: () => () => {},
      onHandoffPlay: () => () => {},
      listBookmarks: async () => ({ bookmarks: [] }),
      getProxyState: async () => ({ state: { mode: "direct", buttonEnabled: false } }),
      getZoom: async () => ({ zoom: 1 }),
      getSessionContext: async () => ({ ok: false }),
      setViewportBounds: async () => ({ ok: true }),
      reclaimWindow: async () => ({ ok: true }),
      selectInnerTab: async () => ({ ok: true }),
      dragStart: async (payload) => {
        html5DragStarts.push(payload);
        return { ok: true, dragSession: { dragId: `h5-${html5DragStarts.length}` } };
      },
      dragComplete: async () => ({ ok: true }),
      dragCancel: async () => ({ ok: true }),
    };

    const root2 = createRoot(doc.getElementById("root"));
    const pushHtml5State = async (items, activeItemKey) => {
      await act(async () => {
        html5StateCb?.({
          auxWindowId: "aux-1",
          activeConversationId: "conv-A",
          displayedConversationId: "conv-A",
          displayedConversationTitle: "对话 A",
          displayMode: "active",
          showConversationBar: false,
          conversations: [{ conversationId: "conv-A", title: "对话 A", itemCount: items.length, active: true }],
          items,
          allHostedItemKeys: items.map((i) => i.itemKey),
          activeItemKey,
        });
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await act(async () => {
      root2.render(
        React.createElement(AuxWorkspaceWindowRoot, {
          loadMultiKindHosts: async () => ({ AuxFlowDocItemHost: FakeFlowDocHost }),
        }),
      );
    });

    const html5Items = [
      { itemKey: "cowriter:conv-A::doc-1", kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-A", title: "Base Doc", url: "", meta: { docKind: "flowbase" } },
      { itemKey: "cowriter:conv-A::doc-web", kind: "cowriter", itemId: "doc-web", ownerConversationId: "conv-A", title: "Web Doc", url: "", meta: { docKind: "webpage" } },
    ];
    await pushHtml5State(html5Items, "cowriter:conv-A::doc-1");

    const fireHtml5Drag = async (itemKey, betweenDownAndStart = null) => {
      const tabEl = doc.querySelector(`[data-item-key="${itemKey}"]`);
      assert.ok(tabEl);
      await act(async () => {
        tabEl.dispatchEvent(new PointerEv("pointerdown", { bubbles: true, cancelable: true, button: 0, buttons: 1 }));
        if (typeof betweenDownAndStart === "function") betweenDownAndStart();
        const ev = new win.Event("dragstart", { bubbles: true, cancelable: true });
        ev.dataTransfer = { setData() {}, effectAllowed: "" };
        tabEl.dispatchEvent(ev);
        await Promise.resolve();
      });
    };

    // 6a) HTML5 drag fallback captures FlowBase dirty pre-blur BEFORE DOM clears on blur!
    await fireHtml5Drag("cowriter:conv-A::doc-1", () => {
      const fb = doc.querySelector(".flowbase-view");
      if (fb) fb.removeAttribute("data-aux-flowbase-dirty");
    });
    assert.equal(html5DragStarts.length, 1);
    assert.equal(html5DragStarts[0].canLosslessTransfer, false, "HTML5 drag fallback MUST preserve pre-blur FlowBase dirty block");
    assert.equal(html5DragStarts[0].blockedCode, "cowriter_active_modal_blocked");

    // 6b) HTML5 drag fallback blocks unmounted webpage FlowDoc tab!
    await fireHtml5Drag("cowriter:conv-A::doc-web");
    assert.equal(html5DragStarts.length, 2);
    assert.equal(html5DragStarts[1].canLosslessTransfer, false, "HTML5 drag fallback MUST block unmounted webpage FlowDoc");
    assert.equal(html5DragStarts[1].blockedCode, "cowriter_webpage_iframe_not_supported");

    // 6c) HTML5 drag fallback does NOT falsely block idle focused EditableTitle!
    flowdocHostMode = "idle-title";
    await pushHtml5State(
      [
        { itemKey: "cowriter:conv-A::doc-1", kind: "cowriter", itemId: "doc-1", ownerConversationId: "conv-A", title: "Spec Doc", url: "", meta: { docKind: "rich" } },
        html5Items[1],
      ],
      "cowriter:conv-A::doc-1",
    );
    doc.getElementById("idle-title-input")?.focus();
    await fireHtml5Drag("cowriter:conv-A::doc-1");
    assert.equal(html5DragStarts.length, 3);
    assert.equal(html5DragStarts[2].canLosslessTransfer, true, "HTML5 drag fallback must NOT falsely block idle focused EditableTitle");

    await act(async () => { root2.unmount(); });
  });
});

test("B1 + B2 + B3 + B4 + B5 adversarial regression: iframe readiness, post-ACK partial stale split-brain, native close fail-closed, HTML5 reclaim drop guard, and account-switch staged abort", async () => {
  // B1: Sub-iframe / subresource isLoading() & did-start-loading on ready mainWin or auxBw MUST NOT brick reclaim!
  {
    const h = makeManagerHarness();
    const pDoc = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-b1", ownerConversationId: "conv-1", title: "Doc B1" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });
    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-b1" } },
          });
        });
      }
    };
    // Simulate sub-iframe & slow image loading on BOTH mainWin and auxBw!
    h.mainWin._loading = true;
    h.mainWin.webContents.emit("did-start-loading");
    h.mainWin.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    bw.webContents.emit("did-start-loading");
    bw.webContents.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, true, `B1: sub-iframe/subresource load must NOT brick reclaim: ${JSON.stringify(res)}`);
    assert.equal(res.reclaimed.length, 1);
    assert.equal(res.reclaimed[0].itemKey, pDoc.itemKey);
    h.mgr.destroyAll();
  }

  // B2: Post-ACK partial stale_during_reclaim MUST abort old staged deliveryId and NEVER leak blocked Tab A into mainWin!
  {
    const h = makeManagerHarness({ autoAckMain: false, mainReclaimAckTimeoutMs: 300 });
    const pA = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-A", ownerConversationId: "conv-1", title: "Doc A" });
    const auxId = pA.auxWindowId;
    const pB = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-B", ownerConversationId: "conv-1", title: "Doc B", targetAuxWindowId: auxId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: {
              ok: true,
              handoff: { kind: "cowriter", docId: data.itemId, yjsPending: data.itemId === "doc-A" ? "V1_STALE_A" : "V1_B" },
            },
          });
        });
      }
    };

    const origSend = h.mainWin.webContents.send;
    let stagedDelId = "";
    const committedMerged = new Map();
    const abortedDelIds = [];
    h.mainWin.webContents.send = (ch, data) => {
      origSend(ch, data);
      if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
        stagedDelId = data.deliveryId;
        // Mutate Tab A right before sending staged ACK!
        queueMicrotask(async () => {
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pA.itemKey,
            editing: true,
            blockedReason: "unsaved_modal_open",
            handoffSnapshot: { kind: "cowriter", docId: "doc-A", yjsPending: "V2_LIVE_IN_AUX" },
          });
          await h.ipcHandlers.get("aux:ack-reclaim-delivery")(h.makeMainEvent(), { deliveryId: data.deliveryId, stage: "staged" });
        });
      } else if (ch === "aux:reclaim-handoff-abort" && data?.deliveryId) {
        abortedDelIds.push(data.deliveryId);
      } else if (ch === "aux:global-state" && Array.isArray(data?.reclaimedItems)) {
        const delId = String(data.reclaimDeliveryId || "");
        const stagedForDel = delId ? h.mainStagedDeliveries.get(delId) : null;
        const merged = { ...(stagedForDel || {}), ...(data.reclaimHandoffByKey || {}) };
        for (const [k, v] of Object.entries(merged)) committedMerged.set(k, v);
      }
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.partial, true);
    assert.deepEqual(res.reclaimed.map((r) => r.itemKey), [pB.itemKey]);
    assert.deepEqual(res.blockedItems.map((b) => [b.itemKey, b.reason]), [[pA.itemKey, "stale_during_reclaim"]]);
    assert.ok(abortedDelIds.includes(stagedDelId), "B2: old multi-key staged delivery MUST be aborted on post-ACK partial drop");
    assert.equal(committedMerged.has(pA.itemKey), false, "B2: blocked Tab A stale handoff MUST NOT leak into mainWin");
    assert.equal(committedMerged.get(pB.itemKey)?.yjsPending, "V1_B");
    h.mgr.destroyAll();
  }

  // B4: HTML5 aux:accept-reclaim-drop MUST honor session.canLosslessTransfer === false (pre-blur guard)!
  {
    const h = makeManagerHarness();
    const pProj = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-1", ownerConversationId: "conv-1", title: "Proj 1" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // Even if post-blur exportHandoff would return ok:true (input already blurred!), HTML5 dragStart carried canLosslessTransfer:false!
    let postBlurExportCalled = 0;
    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") {
        postBlurExportCalled += 1;
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, { reqId: data.reqId, result: { ok: true, handoff: { kind: "coplanner" } } });
      }
    };
    const started = await h.ipcHandlers.get("aux:drag-start")(auxEv, {
      kind: "coplanner",
      itemId: "proj-1",
      ownerConversationId: "conv-1",
      title: "Proj 1",
      canLosslessTransfer: false,
      blockedCode: "coplanner_editing_in_progress",
      blockedReason: "正在画布中编辑任务标题",
    });
    assert.equal(started.ok, true);
    assert.equal(started.dragSession.canLosslessTransfer, false);

    const dropped = await h.ipcHandlers.get("aux:accept-reclaim-drop")(h.makeMainEvent(), { dragId: started.dragSession.dragId });
    assert.equal(dropped.ok, false, "B4: acceptReclaimDropOnMain MUST block when canLosslessTransfer === false");
    assert.equal(dropped.blocked, true);
    assert.equal(dropped.reason, "coplanner_editing_in_progress");
    assert.equal(postBlurExportCalled, 0, "B4: must NOT bypass pre-blur block with post-blur export");
    assert.equal(bw.isDestroyed(), false);
    assert.ok(h.mgr.getGlobalSnapshot().placements[pProj.itemKey]);
    h.mgr.destroyAll();
  }

  // B5: Account switch while stage is awaiting ACK MUST send aux:reclaim-handoff-abort to wipe mainWin staged map!
  {
    const h = makeManagerHarness({ autoAckMain: false, mainReclaimAckTimeoutMs: 400 });
    const pG = h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-g1", ownerConversationId: "__global__", title: "Global" });
    h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/acctA.js", ownerConversationId: "conv-A", title: "acctA.js", targetAuxWindowId: pG.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:export-item-handoff") {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", content: "SECRET_A" } },
          });
        });
      }
    };

    const reclaimP = h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.mainStagedDeliveries.size, 1, "stage should be sitting in mainWin before account switch");

    await h.ipcHandlers.get("aux:reset-for-account-change")(h.makeMainEvent(), {
      authenticated: true,
      reason: "account-switch",
      incomingAccountKey: "acct-B",
    });
    const res = await reclaimP;
    assert.equal(res.ok, false);
    assert.equal(res.reason, "account_changed_during_reclaim");
    assert.equal(h.mainStagedDeliveries.size, 0, "B5: account switch MUST abort & wipe stagedReclaimDeliveries on mainWin");
    const clearAllAbort = h.mainSent.find((m) => m.ch === "aux:reclaim-handoff-abort" && m.data?.clearAll === true);
    assert.ok(clearAllAbort, "B5: mainWin must receive clearAll abort on account switch");
    h.mgr.destroyAll();
  }

  // Verify src/index.js filters stagedForDelivery by committedItemKeys & handles clearAll abort!
  const indexSrc = fs.readFileSync(path.join(ROOT, "src/index.js"), "utf8");
  assert.match(indexSrc, /if \(committedItemKeys\.has\(k\)\) filteredStaged\[k\] = h/);
  assert.match(indexSrc, /if \(payload\?\.clearAll\)/);
});

test("Windows 6a/6b race regression: benign duplicate/lagged live-state reports do NOT trigger stale_during_reclaim while genuine edits/modals/re-edits/dirty-flips STILL fail-closed", async () => {
  // 1) Benign 6a + 6b race:
  //    - CoCoder has delayed 180ms debounce sending identical handoffSnapshot during export & stage-ACK
  //    - FlowDoc has tab-switch cleanup `{ blockedReason: "", blockedMessage: "" }` and 600ms identical poll during stage-ACK
  //    - FlowTask had STALE `{ editing: true, blockedReason: "coplanner_editing_in_progress" }` from 6a,
  //      receives stale pre-Enter duplicate `{ editing: true }` BEFORE export reply, an async `{ title }`,
  //      AND delayed rAF/350ms `{ editing: false, blockedReason: "", blockedMessage: "" }` DURING export & stage-ACK
  //    => ALL 3 MUST reclaim cleanly & destroy aux window!
  {
    const h = makeManagerHarness({ autoAckMain: false, mainReclaimAckTimeoutMs: 500 });
    const pCode = h.mgr.detachOrMoveItem({
      kind: "cocoder",
      itemId: "dev-1:/repo/demo.js",
      ownerConversationId: "conv-A",
      title: "demo.js",
    });
    const auxId = pCode.auxWindowId;
    const pDoc = h.mgr.detachOrMoveItem({
      kind: "cowriter",
      itemId: "doc-rich-1",
      ownerConversationId: "conv-A",
      title: "Rich Doc",
      targetAuxWindowId: auxId,
    });
    const pFt = h.mgr.detachOrMoveItem({
      kind: "coplanner",
      itemId: "proj-standalone",
      ownerConversationId: "__flowtask__",
      title: "FlowTask",
      targetAuxWindowId: auxId,
    });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // Seed stale 6a state on FlowTask (`editing: true`) with causal preload seq=1!
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: pFt.itemKey,
      editing: true,
      blockedReason: "coplanner_editing_in_progress",
      blockedMessage: "正在编辑节点",
      reportSeq: 1,
    });

    const codeHandoff = {
      kind: "cocoder",
      safeMode: true,
      dirty: true,
      content: "WHOLE_RECLAIM_DRAFT_EDIT",
      selection: { anchor: 24, head: 24 },
      scrollTop: 0,
    };
    const docHandoff = {
      kind: "cowriter",
      docId: "doc-rich-1",
      yjsUpdateBase64: "WUpTX1Yx",
      pendingQueueBase64: [],
      pendingQueueCount: 0,
      updateCount: 2,
    };
    const ftHandoff = {
      kind: "coplanner",
      projectId: "proj-standalone",
      title: "Real FlowTask Project",
      activeSubTab: "graph",
    };

    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      if (data.itemKey === pCode.itemKey) {
        // Delayed 180ms CoCoder debounce arriving during export with identical snapshot!
        queueMicrotask(() => {
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pCode.itemKey,
            dirty: true,
            extChanged: false,
            offline: false,
            offlineDirty: false,
            blockedReason: "",
            blockedMessage: "",
            handoffSnapshot: { ...codeHandoff, selection: { ...codeHandoff.selection } },
          });
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: codeHandoff },
          });
        });
      } else if (data.itemKey === pDoc.itemKey) {
        // FlowDoc tab-switch cleanup arriving right before export reply!
        queueMicrotask(() => {
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pDoc.itemKey,
            blockedReason: "",
            blockedMessage: "",
          });
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: docHandoff },
          });
        });
      } else if (data.itemKey === pFt.itemKey) {
        if (data.phase === "final-verify") {
          queueMicrotask(() => {
            h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
              reqId: data.reqId,
              result: { ok: true, handoff: ftHandoff, exportStartSeq: 10, exportSeq: 11 },
            });
          });
          return;
        }
        // Exact 6b race: stale pre-Enter duplicate `{ editing: true }` (reportSeq=2 <= exportStartSeq=2)
        // + async `{ title }` + lagged rAF `{ editing: false }` (reportSeq=4)!
        queueMicrotask(() => {
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pFt.itemKey,
            editing: true,
            blockedReason: "coplanner_editing_in_progress",
            blockedMessage: "正在编辑节点",
            reportSeq: 2,
          });
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pFt.itemKey,
            title: "Real FlowTask Project",
            reportSeq: 3,
          });
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pFt.itemKey,
            editing: false,
            blockedReason: "",
            blockedMessage: "",
            reportSeq: 4,
          });
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: ftHandoff, exportStartSeq: 2, exportSeq: 5 },
          });
        });
      }
    };

    // During stage-ACK, fire ANOTHER round of periodic identical heartbeats for ALL 3 modalities!
    const origOnMainSend = h.mainWin.webContents.send;
    h.mainWin.webContents.send = (ch, data) => {
      origOnMainSend(ch, data);
      if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
        queueMicrotask(async () => {
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pCode.itemKey,
            dirty: true,
            blockedReason: "",
            blockedMessage: "",
            handoffSnapshot: { ...codeHandoff, selection: { ...codeHandoff.selection } },
          });
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pDoc.itemKey,
            dirty: false,
            blockedReason: "",
            blockedMessage: "",
            handoffSnapshot: { ...docHandoff, pendingQueueBase64: [] },
          });
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pFt.itemKey,
            editing: false,
            blockedReason: "",
            blockedMessage: "",
          });
          await h.ipcHandlers.get("aux:ack-reclaim-delivery")(h.makeMainEvent(), {
            deliveryId: data.deliveryId,
            stage: "staged",
          });
        });
      }
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, true, `benign duplicate/lagged reports must NOT fail reclaim: ${JSON.stringify(res)}`);
    assert.equal(res.reclaimed.length, 3);
    assert.equal(res.blockedItems.length, 0);
    assert.equal(bw.isDestroyed(), true, "empty aux window must close after benign race");
    h.mgr.destroyAll();
  }

  // 2) Adversarial REAL mutations during stage-ACK MUST ALWAYS fail-closed (`stale_during_reclaim`):
  //    - Tab A (FlowTask): had stale 6a `editing: true`, passed 6b export, then genuinely RE-ENTERS editing during stage-ACK!
  //    - Tab B (CoCoder): exported `V1`, then user types 1 char (`V1_PLUS_X`) during stage-ACK!
  //    - Tab C (FlowDoc): user opens modal (`editing: true`) AND closes modal (`editing: false`) before ACK (S7 latch test)!
  //    - Tab D (CoCoder clean): user types without handoffSnapshot (`dirty: false -> true`) during stage-ACK!
  //    - Tab E (FlowDoc clean): NO real mutation (only benign identical heartbeat) -> ONLY Tab E commits, B2 aborts old staged delivery!
  {
    const h = makeManagerHarness({ autoAckMain: false, mainReclaimAckTimeoutMs: 500 });
    const pFt = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-reedit", ownerConversationId: "__flowtask__", title: "Proj ReEdit" });
    const auxId = pFt.auxWindowId;
    const pCodeEdit = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev-1:/v1.js", ownerConversationId: "conv-A", title: "v1.js", targetAuxWindowId: auxId });
    const pDocLatch = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-latch", ownerConversationId: "conv-A", title: "Doc Latch", targetAuxWindowId: auxId });
    const pCodeDirtyFlip = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev-1:/clean.js", ownerConversationId: "conv-A", title: "clean.js", targetAuxWindowId: auxId });
    const pDocClean = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-safe", ownerConversationId: "conv-A", title: "Doc Safe", targetAuxWindowId: auxId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // Seed stale 6a `editing: true` on pFt BEFORE reclaim to prove post-export re-edit is NOT treated as duplicate!
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: pFt.itemKey,
      editing: true,
      blockedReason: "coplanner_editing_in_progress",
      blockedMessage: "旧编辑状态",
    });

    const safeDocHandoff = { kind: "cowriter", docId: "doc-safe", yjsUpdateBase64: "U0FGRQ==", pendingQueueCount: 0 };
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      const map = {
        [pFt.itemKey]: { kind: "coplanner", projectId: "proj-reedit" },
        [pCodeEdit.itemKey]: { kind: "cocoder", dirty: true, content: "V1" },
        [pDocLatch.itemKey]: { kind: "cowriter", docId: "doc-latch", yjsUpdateBase64: "TDF=", pendingQueueCount: 0 },
        [pCodeDirtyFlip.itemKey]: { kind: "cocoder", dirty: false },
        [pDocClean.itemKey]: safeDocHandoff,
      };
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: { ok: true, handoff: map[data.itemKey] },
        });
      });
    };

    const origOnMainSend = h.mainWin.webContents.send;
    let stagedId = "";
    h.mainWin.webContents.send = (ch, data) => {
      origOnMainSend(ch, data);
      if (ch === "aux:reclaim-handoff-stage" && data?.deliveryId) {
        stagedId = data.deliveryId;
        queueMicrotask(async () => {
          // Real post-export re-edit on FlowTask (even though pre-export liveItemStatus ALSO had editing:true!)
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pFt.itemKey,
            editing: true,
            blockedReason: "coplanner_editing_in_progress",
            blockedMessage: "重新进入节点编辑",
          });
          // Real uncommitted content change on CoCoder (`V1` -> `V1_PLUS_X`)
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pCodeEdit.itemKey,
            dirty: true,
            blockedReason: "",
            handoffSnapshot: { kind: "cocoder", dirty: true, content: "V1_PLUS_X" },
          });
          // S7 latch attack: open modal AND close modal before ACK
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pDocLatch.itemKey,
            blockedReason: "cowriter_active_modal_blocked",
            blockedMessage: "弹窗打开",
          });
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pDocLatch.itemKey,
            blockedReason: "",
            blockedMessage: "",
          });
          // Real dirty flip without handoffSnapshot (`dirty: false -> true`)
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pCodeDirtyFlip.itemKey,
            dirty: true,
          });
          // Benign heartbeat on safe doc
          await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pDocClean.itemKey,
            dirty: false,
            blockedReason: "",
            handoffSnapshot: { ...safeDocHandoff },
          });
          await h.ipcHandlers.get("aux:ack-reclaim-delivery")(h.makeMainEvent(), {
            deliveryId: data.deliveryId,
            stage: "staged",
          });
        });
      }
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.partial, true);
    assert.deepEqual(res.reclaimed.map((r) => r.itemKey), [pDocClean.itemKey], "ONLY untouched safe doc may reclaim");
    const blockedKeys = new Set(res.blockedItems.map((b) => b.itemKey));
    assert.equal(blockedKeys.size, 4, "ALL 4 mutated items MUST be blocked as stale_during_reclaim");
    for (const k of [pFt.itemKey, pCodeEdit.itemKey, pDocLatch.itemKey, pCodeDirtyFlip.itemKey]) {
      assert.equal(blockedKeys.has(k), true, `${k} must be blocked`);
      assert.equal(res.blockedItems.find((b) => b.itemKey === k)?.reason, "stale_during_reclaim");
      assert.ok(h.mgr.getGlobalSnapshot().placements[k], `${k} must stay in aux`);
    }
    assert.equal(bw.isDestroyed(), false);
    assert.equal(h.mainStagedDeliveries.has(stagedId), false, "B2: old multi-key staged delivery MUST be aborted");
    const commitEvt = h.mainSent.find((m) => m.ch === "aux:global-state" && m.data?.reclaimReason === "user-reclaim-window");
    assert.ok(commitEvt);
    assert.notEqual(commitEvt.data.reclaimDeliveryId, stagedId);
    assert.deepEqual(Object.keys(commitEvt.data.reclaimHandoffByKey || {}), [pDocClean.itemKey]);
    h.mgr.destroyAll();
  }
});

test("D1-D5 + Real FlowDoc CRDT async write + Real DOM freeze: causal seq, pre-commit final live verify, non-delivery dirty fail-closed, crash fallback integrity, offline reset, and title/Date equality", async () => {
  // D1 + D1b: Modal re-opened & content reverted to `prev` DURING export MUST NOT be skipped via `isSameAsPrev`!
  {
    const h = makeManagerHarness();
    const pProj = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-d1", ownerConversationId: "conv-1", title: "Proj D1" });
    const pCode = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/d1b.js", ownerConversationId: "conv-1", title: "d1b.js", targetAuxWindowId: pProj.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    const snapV1 = { kind: "cocoder", dirty: true, content: "V1_ORIG" };
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: pProj.itemKey, editing: true, blockedReason: "coplanner_editing_in_progress", reportSeq: 1,
    });
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: pCode.itemKey, dirty: true, blockedReason: "", handoffSnapshot: snapV1, reportSeq: 1,
    });

    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      queueMicrotask(() => {
        if (data.itemKey === pProj.itemKey) {
          // Modal reopened AFTER export started (reportSeq=2 > exportStartSeq=1) with identical payload to prev!
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pProj.itemKey, editing: true, blockedReason: "coplanner_editing_in_progress", reportSeq: 2,
          });
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "coplanner", projectId: "proj-d1" }, exportStartSeq: 1, exportSeq: 3 },
          });
        } else {
          // Content reverted back to V1_ORIG during export of V2_TEMP (reportSeq=2 > exportStartSeq=1)!
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pCode.itemKey, dirty: true, blockedReason: "", handoffSnapshot: snapV1, reportSeq: 2,
          });
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", dirty: true, content: "V2_TEMP" }, exportStartSeq: 1, exportSeq: 3 },
          });
        }
      });
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.reclaimed.length, 0);
    assert.equal(res.blockedItems.length, 2);
    assert.equal(bw.isDestroyed(), false, "D1/D1b: aux MUST stay alive");
    h.mgr.destroyAll();
  }

  // D2a + D2b (including Real FlowDoc Yjs CRDT async write without ANY passive heartbeat!):
  {
    const Y = await import("yjs");
    const h = makeManagerHarness();
    const pDirty = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/dirty.js", ownerConversationId: "conv-1", title: "dirty.js" });
    const pCrdt = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-crdt", ownerConversationId: "conv-1", title: "CRDT Doc", targetAuxWindowId: pDirty.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // Real Y.Doc simulating FlowDoc CRDT state mutated asynchronously AFTER initial export & BEFORE commit!
    const ydoc = new Y.Doc();
    ydoc.getText("content").insert(0, "CRDT_V1");
    const encodeYdoc = () => Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
    const freezeEvents = [];
    let crdtMutated = false;

    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:reclaim-freeze") {
        freezeEvents.push(data);
        return;
      }
      if (ch !== "aux:export-item-handoff") return;
      queueMicrotask(() => {
        if (data.itemKey === pDirty.itemKey) {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cocoder", dirty: true, content: "DIRTY_V1" }, exportStartSeq: 0, exportSeq: 1 },
          });
          if (data.phase === "initial") {
            // D2a: Non-delivery dirty status report (NO handoffSnapshot) on already-dirty file!
            void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
              itemKey: pDirty.itemKey, dirty: true, blockedReason: "", reportSeq: 2,
            });
          }
        } else {
          if (data.phase === "final-verify" && !crdtMutated) {
            // D2b: Real FlowDoc CRDT async write arrives BEFORE final live verification (ZERO passive heartbeat!)
            crdtMutated = true;
            ydoc.getText("content").insert(7, "_ASYNC_CRDT_DELTA");
          }
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: {
              ok: true,
              handoff: {
                kind: "cowriter",
                docId: "doc-crdt",
                yjsUpdateBase64: encodeYdoc(),
                pendingQueueCount: crdtMutated ? 2 : 1,
                updateCount: crdtMutated ? 2 : 1,
              },
              exportStartSeq: 0,
              exportSeq: crdtMutated ? 4 : 1,
            },
          });
        }
      });
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, false);
    assert.equal(res.blocked, true);
    assert.equal(res.reclaimed.length, 0, "BOTH D2a non-delivery dirty and D2b async CRDT write MUST fail-closed");
    assert.equal(bw.isDestroyed(), false);
    assert.equal(freezeEvents.some((e) => e.active === true), true, "aux:reclaim-freeze must activate during reclaim");
    assert.equal(freezeEvents[freezeEvents.length - 1]?.active, false, "aux:reclaim-freeze must release in finally");
    h.mgr.destroyAll();
  }

  // D3 + D4 + D5: Sequenced stale report ignored, unsequenced crash fallback preserved, stale offline reset, title/Date check!
  {
    const h = makeManagerHarness();
    const pOff = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/off.js", ownerConversationId: "conv-1", title: "off.js" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    // D4: Historical offline:true, dirty:false -> later online dirty:true export succeeds!
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: pOff.itemKey, dirty: false, offline: true, blockedReason: "", reportSeq: 1,
    });

    const snapOnline = { kind: "cocoder", dirty: true, offline: false, content: "ONLINE_V1", title: "off.js", stampedAt: new Date(1000) };
    let exportCalls = 0;
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      exportCalls += 1;
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: { ok: true, handoff: { ...snapOnline, stampedAt: new Date(1000) }, exportStartSeq: 2, exportSeq: 5 },
        });
        if (exportCalls === 1) {
          // D3: Lagged older sequenced report (reportSeq=2 < exportSeq=5) MUST be dropped without tainting or overwriting!
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pOff.itemKey, dirty: false, handoffSnapshot: { kind: "cocoder", dirty: false, content: "OLD_CLEAN" }, reportSeq: 2,
          });
          // D4: Benign title report matching exported title ("off.js") MUST NOT falsely taint due to historical offline:true!
          void h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
            itemKey: pOff.itemKey, title: "off.js", reportSeq: 6,
          });
        }
      });
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, true, `D3/D4: lagged seq report + benign title after offline->online must succeed: ${JSON.stringify(res)}`);
    assert.equal(bw.isDestroyed(), true);
    h.mgr.destroyAll();
  }

  // D5: Date mismatch & title mismatch MUST taint!
  {
    const h = makeManagerHarness();
    const pD5 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-d5", ownerConversationId: "conv-1", title: "Old Title" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    let calls = 0;
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      calls += 1;
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: {
            ok: true,
            handoff: { kind: "cowriter", docId: "doc-d5", title: "Old Title", modifiedAt: new Date(calls === 1 ? 1000 : 2000) },
            exportStartSeq: 0,
            exportSeq: calls,
          },
        });
      });
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, false, "D5: Date(1000) vs Date(2000) drift on final verify MUST fail-closed");
    assert.equal(res.blockedItems[0]?.reason, "stale_during_reclaim");
    assert.equal(bw.isDestroyed(), false);
    h.mgr.destroyAll();
  }
});

test("F1-F4 regression: reload/cross-aux causal scope isolation, multi-item atomic batch CRDT verify, full-window portal/shortcut freeze + real Yjs CRDT freeze latch, native close freeze+verify, and conversation reclaim no-ACK verify", async () => {
  // F1a + F1b: Causal seq scoped to (auxWindowId, preloadInstanceId) -> reload & cross-aux move NEVER drop new reports!
  {
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-f1", ownerConversationId: "conv-1", title: "Doc F1" });
    const bw1 = h.auxWins[0];
    const auxEv1 = h.makeAuxEvent(bw1);
    await h.ipcHandlers.get("aux:ready")(auxEv1, { supportsMultiKindHosts: true, preloadInstanceId: "pl-1" });

    // Send seq=20 from pl-1
    const rPre = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv1, {
      itemKey: p1.itemKey,
      dirty: false,
      handoffSnapshot: { kind: "cowriter", docId: "doc-f1", content: "PRE_RELOAD" },
      reportSeq: 20,
      preloadInstanceId: "pl-1",
    });
    assert.equal(rPre.ok, true);

    // Same preloadInstanceId lagged seq=5 MUST still be ignored (D3 preserved!)
    const rLagged = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv1, {
      itemKey: p1.itemKey,
      dirty: false,
      handoffSnapshot: { kind: "cowriter", docId: "doc-f1", content: "LAGGED_OLD" },
      reportSeq: 5,
      preloadInstanceId: "pl-1",
    });
    assert.equal(rLagged.ignoredStaleSeq, true);

    // F1a: Genuine main-frame reload -> new preloadInstanceId="pl-2", reportSeq=1 MUST be accepted!
    bw1.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }, "http://127.0.0.1:4000/aux-workspace.html", false, true);
    await h.ipcHandlers.get("aux:ready")(auxEv1, { supportsMultiKindHosts: true, preloadInstanceId: "pl-2" });
    const rPostReload = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv1, {
      itemKey: p1.itemKey,
      dirty: true,
      handoffSnapshot: { kind: "cowriter", docId: "doc-f1", content: "POST_RELOAD_DRAFT" },
      reportSeq: 1,
      preloadInstanceId: "pl-2",
    });
    assert.equal(rPostReload.ok, true);
    assert.equal(rPostReload.ignoredStaleSeq, undefined, "F1a: post-reload seq=1 MUST NOT be ignored");

    // F1b: Cross-aux move to Aux 2 -> preloadInstanceId="pl-aux2", reportSeq=1 MUST be accepted!
    const pAnchor = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-anchor", ownerConversationId: "conv-2", title: "Anchor" });
    const bw2 = h.auxWins[1];
    const auxEv2 = h.makeAuxEvent(bw2);
    await h.ipcHandlers.get("aux:ready")(auxEv2, { supportsMultiKindHosts: true, preloadInstanceId: "pl-aux2" });
    // Bump pl-2 to seq=25 first
    await h.ipcHandlers.get("aux:report-item-live-state")(auxEv1, {
      itemKey: p1.itemKey, dirty: false, handoffSnapshot: { kind: "cowriter", docId: "doc-f1", content: "AUX1_CLEAN" }, reportSeq: 25, preloadInstanceId: "pl-2",
    });
    // Direct unverified detachOrMoveItem cross-aux move MUST be rejected by defense-in-depth invariant!
    const directBypass = h.mgr.detachOrMoveItem({
      kind: "cowriter", itemId: "doc-f1", ownerConversationId: "conv-1", title: "Doc F1", targetAuxWindowId: pAnchor.auxWindowId,
    });
    assert.equal(directBypass.ok, false);
    assert.equal(directBypass.reason, "cross_aux_move_requires_live_verify");

    bw1.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv1, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cowriter", docId: "doc-f1", content: "AUX1_CLEAN" } },
        });
      });
    };
    const moved = await h.ipcHandlers.get("aux:detach-item")(h.makeMainEvent(), {
      kind: "cowriter", itemId: "doc-f1", ownerConversationId: "conv-1", title: "Doc F1", targetAuxWindowId: pAnchor.auxWindowId,
    });
    assert.equal(moved.ok, true);
    const rAux2 = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv2, {
      itemKey: p1.itemKey, dirty: true, handoffSnapshot: { kind: "cowriter", docId: "doc-f1", content: "AUX2_DRAFT" }, reportSeq: 1, preloadInstanceId: "pl-aux2",
    });
    assert.equal(rAux2.ok, true);
    assert.equal(rAux2.ignoredStaleSeq, undefined, "F1b: cross-aux seq=1 MUST NOT be ignored");
    h.mgr.destroyAll();
  }

  // F2: Multi-item async CRDT write on Item 1 during Item 2 final-verify MUST fail-closed (both batch & fallback)!
  {
    const Y = await import("yjs");
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-f2-1", ownerConversationId: "conv-1", title: "Doc 1" });
    const p2 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-f2-2", ownerConversationId: "conv-1", title: "Doc 2", targetAuxWindowId: p1.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    const ydoc = new Y.Doc();
    ydoc.getText("content").insert(0, "Q1");
    let doc1State = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
    let doc1Pending = 1;

    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      if (data.itemKey === p1.itemKey) {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-f2-1", yjsUpdateBase64: doc1State, pendingQueueCount: doc1Pending } },
          });
        });
      } else if (data.phase === "final-verify") {
        // Item 2 takes an async macrotask during final-verify; meanwhile Item 1 mutates via async CRDT!
        setTimeout(() => {
          ydoc.getText("content").insert(2, "+Q2");
          doc1State = Buffer.from(Y.encodeStateAsUpdate(ydoc)).toString("base64");
          doc1Pending = 2;
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-f2-2", pendingQueueCount: 0 } },
          });
        }, 25);
      } else {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-f2-2", pendingQueueCount: 0 } },
          });
        });
      }
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.partial, true, "F2: Item 1 drifted during Item 2 final-verify MUST be blocked while Item 2 commits");
    assert.deepEqual(res.reclaimed.map((r) => r.itemKey), [p2.itemKey]);
    assert.deepEqual(res.blockedItems.map((b) => [b.itemKey, b.reason]), [[p1.itemKey, "stale_during_reclaim"]]);
    assert.equal(bw.isDestroyed(), false);
    h.mgr.destroyAll();
  }

  // F3a: Real AuxWorkspaceWindowRoot full-window freeze blocks portals, tab bar, shortcuts, input, IME, change, submit, contextmenu & releases cleanly!
  // Plus F2 real cowriterDocSession.js Yjs CRDT mutation latch!
  {
    const {
      acquireDocSession,
      setDocSessionReclaimFreeze,
      isDocSessionMutatedWhileFrozen,
      __resetDocSessionPool,
    } = await import("../src/flowdoc/cowriterDocSession.js");
    const Y = await import("yjs");
    __resetDocSessionPool();
    const { ydoc } = acquireDocSession("doc-crdt-real\0conv-1", "", () => null);
    setDocSessionReclaimFreeze("doc-crdt-real", "conv-1", true);
    assert.equal(isDocSessionMutatedWhileFrozen("doc-crdt-real", "conv-1"), false);
    // Apply a REMOTE Yjs CRDT update (origin='remote') while frozen -> MUST latch mutatedWhileFrozen=true!
    const peerDoc = new Y.Doc();
    peerDoc.getText("content").insert(0, "REMOTE_CRDT_DELTA");
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(peerDoc), "remote");
    assert.equal(isDocSessionMutatedWhileFrozen("doc-crdt-real", "conv-1"), true, "F2: remote Y.applyUpdate during freeze MUST latch mutatedWhileFrozen");
    assert.equal(ydoc.getText("content").toString(), "REMOTE_CRDT_DELTA", "F2: CRDT update must NEVER be discarded");
    setDocSessionReclaimFreeze("doc-crdt-real", "conv-1", false);
    assert.equal(isDocSessionMutatedWhileFrozen("doc-crdt-real", "conv-1"), false);
    __resetDocSessionPool();

    await withDom(async ({ win, doc }) => {
      let freezeHandler = null;
      const auxStub = {
        platform: "darwin",
        ready: async () => ({
          ok: true,
          state: {
            auxWindowId: "aux-freeze-ui",
            activeConversationId: "conv-1",
            displayedConversationId: "conv-1",
            displayMode: "active",
            conversations: [{ conversationId: "conv-1", title: "C1", itemCount: 1 }],
            items: [{ itemKey: "cowriter:conv-1::doc-f3", kind: "cowriter", itemId: "doc-f3", ownerConversationId: "conv-1", title: "Doc F3", meta: { docKind: "rich" } }],
            allHostedItemKeys: ["cowriter:conv-1::doc-f3"],
            activeItemKey: "cowriter:conv-1::doc-f3",
            presentedItemKey: "cowriter:conv-1::doc-f3",
          },
        }),
        onState: () => () => {},
        onThemeChanged: () => () => {},
        onPreloadKind: () => () => {},
        onBookmarksChanged: () => () => {},
        onProxyState: () => () => {},
        onZoom: () => () => {},
        onChromeVisibility: () => () => {},
        onPtrDragFeedback: () => () => {},
        onPtrDragCancelled: () => () => {},
        onSessionContext: () => () => {},
        onDragState: () => () => {},
        onNotify: () => () => {},
        onBeforeCloseItem: () => () => {},
        onExportItemHandoff: () => () => {},
        onVerifyItemsFinal: () => () => {},
        onReclaimFreeze: (cb) => { freezeHandler = cb; return () => { freezeHandler = null; }; },
        onHandoffPlay: () => () => {},
        setViewportBounds: async () => ({ ok: true }),
        updateDropSurfaces: async () => ({ ok: true }),
        listBookmarks: async () => ({ ok: true, bookmarks: [] }),
        getProxyState: async () => ({ state: { mode: "direct", buttonEnabled: false } }),
        getZoom: async () => ({ zoom: 1 }),
        getSessionContext: async () => ({ ok: false }),
        reclaimWindow: async () => ({ ok: true }),
      };
      win.flopsAuxWindow = auxStub;
      const { default: AuxWorkspaceWindowRoot } = loadJsxModule(
        path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"),
      );
      const rootEl = doc.createElement("div");
      doc.body.appendChild(rootEl);
      const portalEl = doc.createElement("div");
      portalEl.innerHTML = `<input id="p-in" /><button id="p-btn">Save</button><form id="p-form"></form>`;
      doc.body.appendChild(portalEl);

      const root = createRoot(rootEl);
      await act(async () => {
        root.render(React.createElement(AuxWorkspaceWindowRoot, {
          loadMultiKindHosts: async () => ({
            AuxCocoderItemHost: () => null,
            AuxFlowDocItemHost: () => React.createElement("div", { className: "doc-host" }, "Doc"),
            AuxFlowTaskItemHost: () => null,
          }),
        }));
      });
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      assert.equal(typeof freezeHandler, "function", "AuxWorkspaceWindowRoot must register onReclaimFreeze");

      // Activate freeze -> ALL portal, tabbar, shortcut, input, composition, change, submit, contextmenu events MUST be blocked!
      freezeHandler({ active: true, reclaimId: "r-f3", itemKeys: ["cowriter:conv-1::doc-f3"] });
      assert.equal(doc.documentElement.getAttribute("data-aux-reclaim-frozen"), "true");
      const pIn = doc.getElementById("p-in");
      const pBtn = doc.getElementById("p-btn");
      const pForm = doc.getElementById("p-form");
      const evs = [
        [pIn, new win.KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true })],
        [pIn, new win.Event("input", { bubbles: true, cancelable: true })],
        [pIn, new win.Event("compositionupdate", { bubbles: true, cancelable: true })],
        [pIn, new win.Event("change", { bubbles: true, cancelable: true })],
        [pBtn, new win.MouseEvent("click", { bubbles: true, cancelable: true })],
        [pBtn, new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true })],
        [pForm, new win.Event("submit", { bubbles: true, cancelable: true })],
        [doc.body, new win.KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })],
      ];
      for (const [target, ev] of evs) {
        target.dispatchEvent(ev);
        assert.equal(ev.defaultPrevented, true, `F3: event ${ev.type} on ${target.id || target.tagName} MUST be blocked during freeze`);
      }

      // Release freeze -> events flow normally again!
      freezeHandler({ active: false, reclaimId: "r-f3", itemKeys: [] });
      assert.equal(doc.documentElement.hasAttribute("data-aux-reclaim-frozen"), false);
      const afterKey = new win.KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
      pIn.dispatchEvent(afterKey);
      assert.equal(afterKey.defaultPrevented, false, "F3: unfreeze MUST restore portal keyboard interactivity");
      await act(async () => { root.unmount(); });
    });
  }

  // F3b: Native bw.on("close") freezes & runs pre-commit final verify (catches debounced Tab 1 mutation during Tab 2 export)!
  {
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-nc-1", ownerConversationId: "conv-1", title: "NC 1" });
    const p2 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-nc-2", ownerConversationId: "conv-1", title: "NC 2", targetAuxWindowId: p1.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    let nc1Text = "NC_V1";
    const freezeLog = [];
    bw.webContents._onSend = (ch, data) => {
      if (ch === "aux:reclaim-freeze") { freezeLog.push(data); return; }
      if (ch !== "aux:export-item-handoff") return;
      if (data.itemKey === p1.itemKey) {
        queueMicrotask(() => {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-nc-1", content: nc1Text, pendingQueueCount: nc1Text === "NC_V2" ? 2 : 1 } },
          });
        });
      } else {
        setTimeout(() => {
          if (data.phase === "initial") nc1Text = "NC_V2";
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-nc-2", content: "NC2" } },
          });
        }, 20);
      }
    };
    let prevented = false;
    bw.emit("close", { preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(bw.isDestroyed(), false, "F3b: native bw.on('close') MUST abort close when final verify detects Tab 1 drift");
    assert.equal(freezeLog.some((e) => e.active === true), true, "F3b: native close MUST freeze");
    assert.equal(freezeLog[freezeLog.length - 1]?.active, false, "F3b: native close MUST unfreeze in finally");
    h.mgr.destroyAll();
  }

  // F4: reclaimConversationToMainAsync when needMainAck === false MUST STILL run final verify & taint check!
  {
    // Fresh harness where main NEVER registered aux:main-ready with supportsReclaimAck (needMainAck=false!)
    const h = makeManagerHarness({ autoMainReady: false });
    const p1 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-f4", ownerConversationId: "conv-1", title: "Doc F4" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    let calls = 0;
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      calls += 1;
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cowriter", docId: "doc-f4", content: calls === 1 ? "V1" : "V2_DRIFTED" } },
        });
      });
    };

    const res = await h.ipcHandlers.get("aux:reclaim-conversation")(auxEv, { conversationId: "conv-1", activateInMain: true });
    assert.equal(res.ok, false, "F4: reclaimConversationToMainAsync with needMainAck=false MUST still run final verify & fail-closed on drift");
    assert.equal(res.blocked, true);
    assert.equal(res.blockedItems?.[0]?.reason, "stale_during_reclaim");
    assert.equal(bw.isDestroyed(), false);
    h.mgr.destroyAll();
  }
});

test("G1a/G1b/G2/G3a/G3b: genuine Y.Doc + WS provider + CodeMirror write locks, deferred replay on abort, terminal eviction on re-detach, full-batch convergence, and dead-preload rejection", async () => {
  const Y = await import("yjs");
  const {
    acquireDocSession,
    retainDocSession,
    seedDocSessionUpdate,
    exportDocSessionUpdate,
    setDocSessionReclaimFreeze,
    markDocSessionInitialExportBaseline,
    setDocSessionCommitLock,
    markDocSessionCommitLockTerminal,
    isDocSessionMutatedWhileFrozen,
    __resetDocSessionPool,
  } = await import("../src/flowdoc/cowriterDocSession.js");
  const { createCocoderCommitLockController } = await import("../src/lib/auxWorkspaceHandoff.js");

  // 1. G1a + G3b: Real cowriterDocSession Y.Doc + WS provider commit write lock, deferred replay, terminal lock & re-detach eviction
  __resetDocSessionPool();
  try {
    const seedDoc = new Y.Doc();
    seedDoc.getText("content").insert(0, "Q1_OFFLINE");
    const q1B64 = Buffer.from(Y.encodeStateAsUpdate(seedDoc)).toString("base64");
    seedDocSessionUpdate("doc-g1a", "conv-1", q1B64, [q1B64]);

    let wsAppliedCount = 0;
    let flushCalled = 0;
    const mockProvider = {
      ws: { readyState: 1 },
      _queue: [],
      _readOnly: false,
      _isApplyingRemote: false,
      synced: true,
      _applyIncoming(u8) {
        wsAppliedCount += 1;
        this._isApplyingRemote = true;
        try {
          Y.applyUpdate(entry.ydoc, u8, "remote");
        } finally {
          this._isApplyingRemote = false;
        }
      },
      _flushQueue() {
        flushCalled += 1;
      },
      async _createSnapshot() {
        return true;
      },
      destroy() {},
    };
    const entry = acquireDocSession("doc-g1a\0conv-1", "prov-1", () => mockProvider);
    const releaseRef = retainDocSession("doc-g1a\0conv-1");

    // G3b: Remote CRDT update BEFORE initial export completes -> exported snapshot includes it -> baseline clears false taint!
    setDocSessionReclaimFreeze("doc-g1a", "conv-1", true);
    entry.ydoc.transact(() => {
      entry.ydoc.getText("content").insert(entry.ydoc.getText("content").length, "+REMOTE_PRE_INITIAL");
    }, "remote");
    assert.equal(isDocSessionMutatedWhileFrozen("doc-g1a", "conv-1"), true);
    const snapInit = exportDocSessionUpdate("doc-g1a", "conv-1");
    assert.ok(snapInit?.updateBase64);
    markDocSessionInitialExportBaseline("doc-g1a", "conv-1");
    assert.equal(
      isDocSessionMutatedWhileFrozen("doc-g1a", "conv-1"),
      false,
      "G3b: update already encoded into initial export MUST NOT falsely taint final verify",
    );

    // G1a (Non-terminal commit lock during final verify):
    setDocSessionCommitLock("doc-g1a", "conv-1", true);

    // (a) Direct ydoc.transact is deferred (does NOT mutate ydoc yet!), sets mutatedWhileFrozen = true!
    entry.ydoc.transact(() => {
      entry.ydoc.getText("content").insert(entry.ydoc.getText("content").length, "+DEFERRED_TX");
    }, "local");
    assert.equal(
      entry.ydoc.getText("content").toString(),
      "Q1_OFFLINE+REMOTE_PRE_INITIAL",
      "G1a: ydoc MUST NOT silently mutate while commit-locked",
    );
    assert.equal(isDocSessionMutatedWhileFrozen("doc-g1a", "conv-1"), true);

    // (b) H1: Direct ytext.insert / Y.applyUpdate during NON-TERMINAL lock MUST NOT throw or drop edits,
    //     MUST preserve 1:1 beforeAllTransactions/afterAllTransactions pairing, AND MUST latch mutatedWhileFrozen=true!
    let beforeAllCount = 0;
    let afterAllCount = 0;
    entry.ydoc.on("beforeAllTransactions", () => { beforeAllCount += 1; });
    entry.ydoc.on("afterAllTransactions", () => { afterAllCount += 1; });
    entry.ydoc.getText("content").insert(entry.ydoc.getText("content").length, "+DIRECT_YTEXT");
    assert.equal(beforeAllCount, 1);
    assert.equal(afterAllCount, 1, "H1: beforeAllTransactions & afterAllTransactions MUST remain 1:1 paired");
    assert.equal(isDocSessionMutatedWhileFrozen("doc-g1a", "conv-1"), true);
    assert.ok(
      entry.ydoc.getText("content").toString().includes("+DIRECT_YTEXT"),
      "H1: direct ytext.insert MUST be preserved (never dropped on abort)",
    );

    const remoteDoc = new Y.Doc();
    remoteDoc.getText("content").insert(0, "[WS_PAUSED]");
    const remoteU8 = Y.encodeStateAsUpdate(remoteDoc);

    // (c) WS provider inbound frames & _flushQueue pause cleanly while commit-locked!
    const prevWsApplied = wsAppliedCount;
    const prevFlush = flushCalled;
    entry.provider._applyIncoming(remoteU8);
    entry.provider._flushQueue();
    assert.equal(wsAppliedCount, prevWsApplied, "WS inbound frame must pause while commit-locked");
    assert.equal(flushCalled, prevFlush, "WS _flushQueue must pause while commit-locked");

    // (d) Unlock on reclaim abort -> replays deferred transaction AND paused WS frame cleanly (ZERO data loss)!
    setDocSessionCommitLock("doc-g1a", "conv-1", false);
    const textAfterUnlock = entry.ydoc.getText("content").toString();
    assert.ok(textAfterUnlock.includes("Q1_OFFLINE+REMOTE_PRE_INITIAL"), "original text preserved");
    assert.ok(textAfterUnlock.includes("+DIRECT_YTEXT"), "direct ytext write preserved on abort");
    assert.ok(textAfterUnlock.includes("+DEFERRED_TX"), "deferred transaction replayed on unlock");
    assert.ok(textAfterUnlock.includes("[WS_PAUSED]"), "paused WS frame replayed on unlock");
    assert.equal(flushCalled, prevFlush + 1, "WS queue flushed on unlock");

    // (e) Terminal commit lock (after main commits ownership): refuses ALL writes (transact, ytext.insert, Y.applyUpdate) & cannot be unlocked!
    markDocSessionCommitLockTerminal("doc-g1a", "conv-1");
    assert.equal(setDocSessionCommitLock("doc-g1a", "conv-1", false), false, "terminal lock must refuse unlock");
    assert.throws(
      () => entry.ydoc.transact(() => entry.ydoc.getText("content").insert(0, "LATE"), "local"),
      (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
    );
    assert.throws(
      () => entry.ydoc.getText("content").insert(0, "LATE_YTEXT"),
      (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
    );
    assert.throws(
      () => Y.applyUpdate(entry.ydoc, remoteU8, "remote"),
      (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
    );
    assert.equal(entry.ydoc.getText("content").toString(), textAfterUnlock, "terminal ydoc stays immutable");

    // (f) Re-detach into surviving aux window evicts dead terminal entry and creates fresh unlocked Y.Doc!
    releaseRef();
    const freshSeed = new Y.Doc();
    freshSeed.getText("content").insert(0, "REDETACHED_FRESH");
    const freshB64 = Buffer.from(Y.encodeStateAsUpdate(freshSeed)).toString("base64");
    assert.equal(seedDocSessionUpdate("doc-g1a", "conv-1", freshB64, []), true);
    const freshEntry = acquireDocSession("doc-g1a\0conv-1", "");
    assert.notEqual(freshEntry, entry);
    assert.equal(freshEntry.ydoc.getText("content").toString(), "REDETACHED_FRESH");
  } finally {
    __resetDocSessionPool();
  }

  // 2. G1a + H2 + H3: Real CM6 EditorState lock covering dispatch([tr]), setState, update([tr]),
  //    AND lossless ChangeSet.map replay of 2+ pre-built Transactions on unlock (zero RangeError drops!)
  {
    const { EditorState } = await import("@codemirror/state");
    const { EditorView } = await import("@codemirror/view");
    let liveState = EditorState.create({ doc: "BASE" });
    const fakeCmView = {
      get state() { return liveState; },
      dispatch(...specs) {
        const items = Array.isArray(specs[0]) ? specs[0] : specs;
        for (const it of items) {
          if (it && it.startState) {
            if (it.startState !== liveState) throw new RangeError("Trying to update state with a transaction that doesn't start from the previous state.");
            liveState = it.state;
          } else if (it) {
            liveState = liveState.update(it).state;
          }
        }
      },
      setState(next) { liveState = next; },
      update(trs) { this.dispatch(trs); },
    };
    const fakeContainer = {
      querySelectorAll(sel) {
        if (sel.includes(".cocoder-view")) {
          return [{
            classList: { contains: () => false },
            style: {},
            querySelector(s) {
              if (s === ".cm-editor") return { __view: fakeCmView };
              return null;
            },
          }];
        }
        return [];
      },
    };
    const origFind = EditorView.findFromDOM;
    EditorView.findFromDOM = (el) => el?.__view || null;
    try {
      const ctrl = createCocoderCommitLockController();
      ctrl.lock(fakeContainer, {});
      // Selection-only dispatch allowed
      fakeCmView.dispatch({ selection: { anchor: 0, head: 0 } });
      assert.equal(ctrl.wasMutatedWhileLocked(), false);

      // H2 + H3: dispatch([tr1]), pre-built tr2, update([tr3]) -> ALL buffered cleanly without mutating liveState!
      const tr1 = fakeCmView.state.update({ changes: { from: 4, insert: "_TX1" } });
      const tr2 = fakeCmView.state.update({ changes: { from: 4, insert: "_TX2" } });
      const tr3 = fakeCmView.state.update({ changes: { from: 4, insert: "_UPD3" } });
      fakeCmView.dispatch([tr1]);
      fakeCmView.dispatch(tr2);
      fakeCmView.update([tr3]);
      assert.equal(liveState.doc.toString(), "BASE", "H2: dispatch([tr]) & update([tr]) MUST NOT mutate while locked");
      assert.equal(ctrl.wasMutatedWhileLocked(), true);

      // H3: Unlock MUST losslessly replay ALL 3 pre-built Transactions with zero RangeError!
      const unlockOk = ctrl.unlock();
      assert.equal(unlockOk, true, "H3: unlock replay MUST succeed with zero errors");
      assert.deepEqual(ctrl.getReplayErrors(), []);
      assert.equal(liveState.doc.toString(), "BASE_TX1_TX2_UPD3", "H3: ALL pre-built Transactions MUST replay losslessly in order");

      // H2: setState buffered on non-terminal lock and applied on unlock; rejected on terminal lock!
      ctrl.lock(fakeContainer, {});
      fakeCmView.setState(EditorState.create({ doc: "REMOTE_APPLIED" }));
      assert.equal(liveState.doc.toString(), "BASE_TX1_TX2_UPD3", "H2: setState MUST NOT mutate while locked");
      assert.equal(ctrl.wasMutatedWhileLocked(), true);
      ctrl.unlock();
      assert.equal(liveState.doc.toString(), "REMOTE_APPLIED", "H2: deferred setState MUST apply on unlock");

      // Terminal lock rejects dispatch([tr]), setState, AND update([tr]) with AUX_RECLAIM_COMMIT_LOCKED!
      ctrl.lock(fakeContainer, { terminal: true });
      assert.throws(
        () => fakeCmView.dispatch([fakeCmView.state.update({ changes: { from: 0, insert: "X" } })]),
        (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
      );
      assert.throws(
        () => fakeCmView.setState(EditorState.create({ doc: "BAD" })),
        (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
      );
      assert.throws(
        () => fakeCmView.update([fakeCmView.state.update({ changes: { from: 0, insert: "Y" } })]),
        (err) => err?.code === "AUX_RECLAIM_COMMIT_LOCKED",
      );
      assert.equal(liveState.doc.toString(), "REMOTE_APPLIED");
      ctrl.destroy();

      // N1: Multi-spec dispatch(spec1, spec2) (with & without sequential:true), non-sequential multi-spec,
      // AND prior op + chained [tr1, tr2] array with cursor selection!
      const { EditorSelection } = await import("@codemirror/state");
      // N1-A1: multi-spec where spec2 addresses post-spec1 offset without explicit sequential:true
      liveState = EditorState.create({ doc: "BASE" });
      const ctrlN1a = createCocoderCommitLockController();
      ctrlN1a.lock(fakeContainer, {});
      fakeCmView.dispatch(
        { changes: { from: 4, insert: "_12345" } },
        { changes: { from: 10, insert: "_END" } },
      );
      assert.equal(liveState.doc.toString(), "BASE");
      assert.equal(ctrlN1a.unlock(), true);
      assert.deepEqual(ctrlN1a.getReplayErrors(), []);
      assert.equal(liveState.doc.toString(), "BASE_12345_END");
      ctrlN1a.destroy();

      // N1-A2: multi-spec with explicit sequential:true AND non-sequential multi-spec
      liveState = EditorState.create({ doc: "BASE" });
      const ctrlN1a2 = createCocoderCommitLockController();
      ctrlN1a2.lock(fakeContainer, {});
      fakeCmView.dispatch(
        { changes: { from: 0, insert: "[" } },
        { changes: { from: 4, insert: "]" } },
      );
      fakeCmView.dispatch(
        { changes: { from: 4, insert: "_S1" } },
        { changes: { from: 7, insert: "_S2" }, sequential: true },
      );
      assert.equal(ctrlN1a2.unlock(), true);
      assert.deepEqual(ctrlN1a2.getReplayErrors(), []);
      assert.equal(liveState.doc.toString(), "[BASE]_S1_S2");
      ctrlN1a2.destroy();

      // N1-B: prior op0 + chained [tr1, tr2] where tr2.startState === tr1.state (with selection!)
      liveState = EditorState.create({ doc: "BASE" });
      const ctrlN1b = createCocoderCommitLockController();
      ctrlN1b.lock(fakeContainer, {});
      fakeCmView.dispatch({ changes: { from: 0, insert: "PRE_" } });
      const cTr1 = fakeCmView.state.update({ changes: { from: 4, insert: "_A" } });
      const cTr2 = cTr1.state.update({ changes: { from: 6, insert: "_B" }, selection: EditorSelection.cursor(8) });
      fakeCmView.dispatch([cTr1, cTr2]);
      assert.equal(liveState.doc.toString(), "BASE");
      assert.equal(ctrlN1b.unlock(), true);
      assert.deepEqual(ctrlN1b.getReplayErrors(), []);
      assert.equal(liveState.doc.toString(), "PRE_BASE_A_B");
      assert.equal(liveState.selection.main.head, 12);
      ctrlN1b.destroy();
    } finally {
      EditorView.findFromDOM = origFind;
    }
  }

  // 2b. H5 + N2: Embedded subdoc & mounted non-Yjs FlowBase MUST fail-closed on reclaim with reclaim wording,
  //     AND createDomMutationCommitLockController MUST synchronously drain takeRecords() on same tick!
  {
    const {
      inspectCowriterBlockingState,
      extractCowriterDocHandoff,
      createDomMutationCommitLockController,
    } = await import("../src/lib/auxWorkspaceHandoff.js");
    await withDom(async ({ doc }) => {
      // Embedded subdoc fail-closed + reclaim wording ("收回主窗口", NOT "移到独立窗口")
      const slot = doc.createElement("div");
      slot.className = "aux-kind-slot";
      slot.innerHTML = `<div class="cowriter-doc-session-layer" data-aux-owner-conv="conv-1" data-aux-owner-doc="doc-anchor" data-aux-subdoc-active="true"><div class="cowriter-doc-pane-body cowriter-doc-pane-body--subdoc">Subdoc Editor</div></div>`;
      doc.body.appendChild(slot);
      const blocker = inspectCowriterBlockingState(slot, { docId: "doc-anchor", conversationId: "conv-1", docKind: "rich", isActiveDoc: true });
      assert.equal(blocker.blocked, true, "H5: active embedded subdoc MUST block transfer/reclaim");
      assert.equal(blocker.kind, "embedded_subdoc");
      const exp = extractCowriterDocHandoff("doc-anchor", "conv-1", slot, { docKind: "rich", isActiveDoc: true, action: "reclaim" });
      assert.equal(exp.ok, false);
      assert.equal(exp.blocked, true);
      assert.equal(exp.blockerKind, "embedded_subdoc");
      assert.ok(exp.userMessage.includes("收回主窗口"), `N2: reclaim wording must say 收回主窗口, got: ${exp.userMessage}`);

      // Mounted non-Yjs FlowBase MUST fail-closed on reclaim even when DOM looks clean!
      const fbSlot = doc.createElement("div");
      fbSlot.className = "aux-kind-slot";
      fbSlot.innerHTML = `<div class="flowbase-view">Clean-looking FlowBase</div>`;
      doc.body.appendChild(fbSlot);
      const fbReclaim = extractCowriterDocHandoff("doc-fb-1", "conv-1", fbSlot, { docKind: "flowbase", isActiveDoc: true, action: "reclaim" });
      assert.equal(fbReclaim.ok, false, "N2: mounted non-Yjs FlowBase MUST fail-closed on reclaim");
      assert.equal(fbReclaim.blocked, true);
      assert.equal(fbReclaim.reason, "flowbase_commit_lock_unsupported");
      assert.ok(fbReclaim.userMessage.includes("多维表"));

      // N2: createDomMutationCommitLockController MUST detect synchronous same-tick DOM mutation via takeRecords()!
      const box = doc.createElement("div");
      const span = doc.createElement("span");
      span.textContent = "V1";
      box.appendChild(span);
      doc.body.appendChild(box);
      const domCtrl = createDomMutationCommitLockController();
      domCtrl.lock(box, { terminal: false });
      span.textContent = "V2_SYNC";
      box.setAttribute("data-aux-flowbase-dirty", "true");
      assert.equal(domCtrl.wasMutatedWhileLocked(), true, "N2: synchronous same-tick DOM mutation MUST be detected via takeRecords()");
      domCtrl.destroy();
    });
  }

  // 2c. H5: Pass-3 non-convergence across multi-item batch MUST fail-closed (`stale_during_reclaim`)!
  {
    const h = makeManagerHarness();
    const pT1 = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "task-h5-a", ownerConversationId: "conv-1", title: "Task A" });
    const pT2 = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "task-h5-b", ownerConversationId: "conv-1", title: "Task B", targetAuxWindowId: pT1.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    const taskState = { [pT1.itemKey]: "T1_V1", [pT2.itemKey]: "T2_V1" };
    const counts = { [pT1.itemKey]: 0, [pT2.itemKey]: 0 };
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      counts[data.itemKey] = (counts[data.itemKey] || 0) + 1;
      const c = counts[data.itemKey];
      if (data.itemKey === pT2.itemKey && c >= 2) {
        setTimeout(() => {
          if (c === 4) taskState[pT1.itemKey] = "T1_V2_AFTER_PASS3";
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "coplanner", projectId: data.itemId, state: taskState[data.itemKey] } },
          });
        }, 20);
        return;
      }
      queueMicrotask(() => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "coplanner", projectId: data.itemId, state: taskState[data.itemKey] } },
        });
      });
    };
    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(res.ok, false, "H5: pass-3 unconverged multi-item batch MUST fail-closed");
    assert.equal(res.blocked, true);
    assert.equal(bw.isDestroyed(), false);
    h.mgr.destroyAll();
  }

  // 3. G1b (Unit mock fallback): Multi-item wave2 MUST also re-verify Item 2 (never skip maxWave item)!
  {
    const h = makeManagerHarness();
    const pA = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/g1b-a.js", ownerConversationId: "conv-1", title: "a.js" });
    const pB = h.mgr.detachOrMoveItem({ kind: "cocoder", itemId: "dev1:/g1b-b.js", ownerConversationId: "conv-1", title: "b.js", targetAuxWindowId: pA.auxWindowId });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true });

    const stateMap = { [pA.itemKey]: "A_V1", [pB.itemKey]: "B_V1" };
    const counts = { [pA.itemKey]: 0, [pB.itemKey]: 0 };
    bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      counts[data.itemKey] = (counts[data.itemKey] || 0) + 1;
      const c = counts[data.itemKey];
      const respond = () => {
        h.ipcOnHandlers.get("aux:export-item-handoff-result")(auxEv, {
          reqId: data.reqId,
          result: { ok: true, handoff: { kind: "cocoder", path: data.itemId, dirty: true, content: stateMap[data.itemKey] } },
        });
      };
      if (data.itemKey === pB.itemKey && c === 2) {
        setTimeout(respond, 25);
        return;
      }
      if (data.itemKey === pA.itemKey && c === 3) {
        stateMap[pB.itemKey] = "B_V2_MUTATED_DURING_WAVE2";
        setTimeout(respond, 15);
        return;
      }
      queueMicrotask(respond);
    };

    const res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv, { activateInMain: true });
    assert.equal(bw.isDestroyed(), false, "G1b: aux MUST stay alive when Item 2 mutates during wave2");
    assert.equal(
      res.blockedItems.some((b) => b.itemKey === pB.itemKey && b.reason === "stale_during_reclaim"),
      true,
      `G1b: Item 2 MUST be caught & blocked as stale_during_reclaim: ${JSON.stringify(res)}`,
    );
    h.mgr.destroyAll();
  }

  // 4. G3a: Dead/retired old preload instance report MUST be rejected over live rec.preloadInstanceId!
  {
    const h = makeManagerHarness();
    const p1 = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-g3a", ownerConversationId: "conv-1", title: "Doc G3a" });
    const bw = h.auxWins[0];
    const auxEv = h.makeAuxEvent(bw);
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true, preloadInstanceId: "pl-old" });
    // Reload -> new preload registers "pl-new"
    bw.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    await h.ipcHandlers.get("aux:ready")(auxEv, { supportsMultiKindHosts: true, preloadInstanceId: "pl-new" });

    const rLive = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: p1.itemKey,
      dirty: true,
      blockedReason: "",
      handoffSnapshot: { kind: "cowriter", docId: "doc-g3a", content: "LIVE_NEW_PRELOAD", dirty: true },
      reportSeq: 1,
      preloadInstanceId: "pl-new",
    });
    assert.equal(rLive.ok, true);
    const rDead = await h.ipcHandlers.get("aux:report-item-live-state")(auxEv, {
      itemKey: p1.itemKey,
      dirty: false,
      blockedReason: "",
      handoffSnapshot: { kind: "cowriter", docId: "doc-g3a", content: "DEAD_OLD_PRELOAD", dirty: false },
      reportSeq: 99,
      preloadInstanceId: "pl-old",
    });
    assert.equal(rDead.ok, true);
    assert.equal(rDead.ignoredStalePreload, true, "G3a: dead old preload report MUST be rejected");

    // Crash recovery MUST deliver LIVE_NEW_PRELOAD (never DEAD_OLD_PRELOAD)!
    h.mainSent.length = 0;
    bw.webContents.emit("render-process-gone", {}, { reason: "crashed" });
    const crashMsg = h.mainSent.find((m) => m.ch === "aux:global-state" && m.data?.reclaimHandoffByKey?.[p1.itemKey]);
    assert.equal(crashMsg?.data?.reclaimHandoffByKey?.[p1.itemKey]?.content, "LIVE_NEW_PRELOAD");
    h.mgr.destroyAll();
  }

  // 5. Cross-aux IPC bypass closure: aux:detach-item & aux:open-subdoc-in-aux MUST enforce the exact
  //    same live export / freeze / commit-lock gate when moving a non-browser item OUT of aux-1!
  {
    const h = makeManagerHarness();
    const pTask = h.mgr.detachOrMoveItem({ kind: "coplanner", itemId: "proj-xaux", ownerConversationId: "conv-1", title: "Proj XAux" });
    const pFb = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-fb-xaux", ownerConversationId: "conv-1", title: "FB XAux", meta: { docKind: "flowbase" }, targetAuxWindowId: pTask.auxWindowId });
    const pSafe = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-safe-xaux", ownerConversationId: "conv-1", title: "Safe XAux", targetAuxWindowId: pTask.auxWindowId });
    const pAnchor = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-anchor-2", ownerConversationId: "conv-1", title: "Anchor 2" });
    const aux1Bw = h.auxWins[0];
    const aux2Bw = h.auxWins[1];
    const aux1Ev = h.makeAuxEvent(aux1Bw);
    const aux2Ev = h.makeAuxEvent(aux2Bw);
    await h.ipcHandlers.get("aux:ready")(aux1Ev, { supportsMultiKindHosts: true });
    await h.ipcHandlers.get("aux:ready")(aux2Ev, { supportsMultiKindHosts: true });

    let exportedSafeCalls = 0;
    aux1Bw.webContents._onSend = (ch, data) => {
      if (ch !== "aux:export-item-handoff") return;
      queueMicrotask(() => {
        if (data.itemKey === pTask.itemKey) {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(aux1Ev, {
            reqId: data.reqId,
            result: { ok: false, blocked: true, reason: "coplanner_commit_lock_unsupported", userMessage: "FlowTask 暂不支持无损跨窗校验，已安全保留。" },
          });
        } else if (data.itemKey === pFb.itemKey) {
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(aux1Ev, {
            reqId: data.reqId,
            result: { ok: false, blocked: true, reason: "flowbase_commit_lock_unsupported", userMessage: "多维表暂不支持无损跨窗校验，已安全保留。" },
          });
        } else if (data.itemKey === pSafe.itemKey) {
          exportedSafeCalls += 1;
          h.ipcOnHandlers.get("aux:export-item-handoff-result")(aux1Ev, {
            reqId: data.reqId,
            result: { ok: true, handoff: { kind: "cowriter", docId: "doc-safe-xaux", content: "SAFE_LIVE_EXPORT" } },
          });
        }
      });
    };

    // 5a: mainWin calling aux:detach-item to move FlowTask aux-1 -> aux-2 MUST be blocked!
    const rTaskMove = await h.ipcHandlers.get("aux:detach-item")(h.makeMainEvent(), {
      kind: "coplanner",
      itemId: "proj-xaux",
      ownerConversationId: "conv-1",
      targetAuxWindowId: pAnchor.auxWindowId,
    });
    assert.equal(rTaskMove.ok, false, "aux:detach-item cross-aux move MUST NOT bypass FlowTask guard");
    assert.equal(rTaskMove.blocked, true);
    assert.equal(rTaskMove.reason, "coplanner_commit_lock_unsupported");
    assert.equal(h.mgr.getGlobalSnapshot().placements[pTask.itemKey]?.hostWindowId, pTask.auxWindowId);

    // 5b: aux-1 calling aux:detach-item to tear off FlowBase into new aux MUST be blocked!
    const rFbTear = await h.ipcHandlers.get("aux:detach-item")(aux1Ev, {
      kind: "cowriter",
      itemId: "doc-fb-xaux",
      ownerConversationId: "conv-1",
      targetAuxWindowId: "",
    });
    assert.equal(rFbTear.ok, false, "aux:detach-item tear-off MUST NOT bypass FlowBase guard");
    assert.equal(rFbTear.reason, "flowbase_commit_lock_unsupported");
    assert.equal(h.mgr.getGlobalSnapshot().placements[pFb.itemKey]?.hostWindowId, pTask.auxWindowId);

    // 5c: aux-2 calling aux:open-subdoc-in-aux for doc-fb-xaux currently hosted in aux-1 MUST be blocked!
    const rSubdocSteal = await h.ipcHandlers.get("aux:open-subdoc-in-aux")(aux2Ev, {
      docId: "doc-fb-xaux",
      ownerConversationId: "conv-1",
      docKind: "flowbase",
    });
    assert.equal(rSubdocSteal.ok, false, "aux:open-subdoc-in-aux MUST NOT rip blocked item out of another aux window");
    assert.equal(rSubdocSteal.reason, "flowbase_commit_lock_unsupported");
    assert.equal(h.mgr.getGlobalSnapshot().placements[pFb.itemKey]?.hostWindowId, pTask.auxWindowId);

    // 5d: Safe Yjs FlowDoc moving aux-1 -> aux-2 via aux:detach-item runs live export + final verify cleanly!
    const rSafeMove = await h.ipcHandlers.get("aux:detach-item")(h.makeMainEvent(), {
      kind: "cowriter",
      itemId: "doc-safe-xaux",
      ownerConversationId: "conv-1",
      targetAuxWindowId: pAnchor.auxWindowId,
    });
    assert.equal(rSafeMove.ok, true, `Safe cross-aux move must succeed: ${JSON.stringify(rSafeMove)}`);
    assert.equal(exportedSafeCalls >= 2, true, "Safe cross-aux move must run BOTH initial export & final verify");
    assert.equal(h.mgr.getGlobalSnapshot().placements[pSafe.itemKey]?.hostWindowId, pAnchor.auxWindowId);
    assert.equal(aux1Bw.isDestroyed(), false, "aux-1 still hosts blocked FlowTask & FlowBase");
    h.mgr.destroyAll();
  }
});

test("Option A: real FlowTask & FlowBase business write-coordinators allow idle reclaim while blocking in-flight, unconfirmed 500, dirty, opaque AppView, and locked writes", async () => {
  const {
    extractFlowtaskHandoff,
    extractCowriterDocHandoff,
    checkCowriterCloseSafety,
    createFlowtaskCommitLockController,
    createFlowBaseCommitLockController,
    __resetFlowtaskWriteCoordinatorForTests,
    __resetFlowBaseWriteCoordinatorForTests,
  } = await import("../src/lib/auxWorkspaceHandoff.js");
  const {
    registerFlowtaskHost,
    runFlowtaskGuardedWrite,
    markFlowtaskGraphCommitPending,
  } = await import("../src/flowtask-core/core/writeCoordinator.js");
  const {
    registerFlowBaseHost,
    runFlowBaseGuardedWrite,
    setFlowBaseDirtyFlag,
    setFlowBaseOpaqueSurface,
  } = await import("../src/flowdoc-editor-core/flowbase/flowBaseWriteCoordinator.js");

  __resetFlowtaskWriteCoordinatorForTests();
  __resetFlowBaseWriteCoordinatorForTests();

  // 1) Unregistered hosts MUST still fail-closed on reclaim!
  const unregTask = extractFlowtaskHandoff(null, {
    projectId: "proj-unreg",
    action: "reclaim",
    requireRegisteredHost: true,
  });
  assert.equal(unregTask.ok, false);
  assert.equal(unregTask.reason, "coplanner_commit_lock_unsupported");

  const unregFb = extractCowriterDocHandoff("doc-fb-unreg", "conv-1", null, {
    docKind: "flowbase",
    action: "reclaim",
  });
  assert.equal(unregFb.ok, false);
  assert.equal(unregFb.reason, "flowbase_commit_lock_unsupported");

  // 2) Registered idle FlowTask -> reclaims cleanly; in-flight / pending graph commit / unconfirmed 500 / locked write -> blocks!
  const unregFtHost = registerFlowtaskHost("proj-a", "inst-a");
  try {
    const okFt = extractFlowtaskHandoff(null, {
      projectId: "proj-a",
      title: "Project A",
      action: "reclaim",
      requireRegisteredHost: true,
    });
    assert.equal(okFt.ok, true);
    assert.equal(okFt.handoff.projectId, "proj-a");

    // Pending React setTasks -> diff-sync gap blocks!
    markFlowtaskGraphCommitPending("proj-a", "g1", true);
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).reason,
      "coplanner_writes_in_flight",
    );
    markFlowtaskGraphCommitPending("proj-a", "g1", false);

    // In-flight HTTP write blocks -> resolves -> unblocks!
    let finishFtWrite;
    const inflightFt = runFlowtaskGuardedWrite("proj-a", { op: "update_task", targetKey: "task:1" }, () => new Promise((r) => { finishFtWrite = r; }));
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).reason,
      "coplanner_writes_in_flight",
    );
    await Promise.resolve();
    finishFtWrite(true);
    await inflightFt;
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).ok,
      true,
    );

    // Remote 500 unconfirmed failure blocks EVEN AFTER inFlight === 0!
    await runFlowtaskGuardedWrite(
      "proj-a",
      { op: "update_task", targetKey: "task:1", isSuccess: () => ({ ok: false, error: "HTTP 500" }) },
      async () => undefined,
    );
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).reason,
      "coplanner_unconfirmed_write_failure",
    );
    // Retry succeeds -> clears!
    await runFlowtaskGuardedWrite("proj-a", { op: "update_task", targetKey: "task:1", isSuccess: () => true }, async () => undefined);
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).ok,
      true,
    );

    // Commit lock defers mid-lock write & latches wasMutatedWhileLocked, replays on unlock!
    const ftLock = createFlowtaskCommitLockController("proj-a");
    ftLock.lock({ terminal: false });
    let replayedFt = false;
    const pDeferredFt = runFlowtaskGuardedWrite("proj-a", { op: "update_task", targetKey: "task:2" }, async () => {
      replayedFt = true;
      return true;
    });
    assert.equal(ftLock.wasMutatedWhileLocked(), true);
    assert.equal(
      extractFlowtaskHandoff(null, { projectId: "proj-a", action: "reclaim", requireRegisteredHost: true }).reason,
      "stale_during_reclaim",
    );
    ftLock.unlock();
    await pDeferredFt;
    assert.equal(replayedFt, true);
  } finally {
    unregFtHost();
  }

  // 3) Registered idle FlowBase -> reclaims cleanly; in-flight / 500 failure / dirty / AppView / subdoc / locked write -> blocks!
  const unregFbHost = registerFlowBaseHost({ docId: "doc-fb-a", baseId: "base-a", instanceId: "fbv-a" });
  try {
    const okFb = extractCowriterDocHandoff("doc-fb-a", "conv-1", null, {
      docKind: "flowbase",
      title: "Base A",
      action: "reclaim",
    });
    assert.equal(okFb.ok, true);
    assert.equal(okFb.handoff.docKind, "flowbase");

    // In-flight write blocks BOTH reclaim AND explicit close!
    let finishFbWrite;
    const inflightFb = runFlowBaseGuardedWrite({ baseId: "base-a", op: "PATCH row", targetKey: "PATCH:/bases/base-a/rows/r1" }, () => new Promise((r) => { finishFbWrite = r; }));
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "flowbase_writes_in_flight",
    );
    assert.equal(
      (await checkCowriterCloseSafety("doc-fb-a", "conv-1", null, { docKind: "flowbase" })).reason,
      "flowbase_writes_in_flight",
    );
    await Promise.resolve();
    finishFbWrite({ ok: true });
    await inflightFb;

    // Unconfirmed remote failure blocks reclaim & close even after inFlight===0!
    await assert.rejects(
      runFlowBaseGuardedWrite({ baseId: "base-a", op: "PATCH row", targetKey: "PATCH:/bases/base-a/rows/r1" }, async () => {
        throw new Error("HTTP 500");
      }),
    );
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "flowbase_unconfirmed_write_failure",
    );
    // Retry succeeds -> clears!
    await runFlowBaseGuardedWrite({ baseId: "base-a", op: "PATCH row", targetKey: "PATCH:/bases/base-a/rows/r1" }, async () => ({ ok: true }));
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).ok,
      true,
    );

    // Dirty dashboard blocks!
    setFlowBaseDirtyFlag({ baseId: "base-a" }, "dash-1", true, "仪表盘");
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "cowriter_active_modal_blocked",
    );
    setFlowBaseDirtyFlag({ baseId: "base-a" }, "dash-1", false);

    // Opaque custom AppView iframe & embedded subdoc honestly fail closed!
    setFlowBaseOpaqueSurface({ docId: "doc-fb-a", baseId: "base-a" }, "fbv-a", "app_view");
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "flowbase_app_view_active",
    );
    setFlowBaseOpaqueSurface({ docId: "doc-fb-a", baseId: "base-a" }, "fbv-a", "subdoc");
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "flowbase_embedded_subdoc_active",
    );
    setFlowBaseOpaqueSurface({ docId: "doc-fb-a", baseId: "base-a" }, "fbv-a", "");

    // Commit lock defers mid-lock write & replays on unlock!
    const fbLock = createFlowBaseCommitLockController({ docId: "doc-fb-a" });
    fbLock.lock({ terminal: false });
    let replayedFb = false;
    const pDeferredFb = runFlowBaseGuardedWrite({ baseId: "base-a", op: "PATCH row", targetKey: "r2" }, async () => {
      replayedFb = true;
      return { ok: true };
    });
    assert.equal(fbLock.wasMutatedWhileLocked(), true);
    assert.equal(
      extractCowriterDocHandoff("doc-fb-a", "conv-1", null, { docKind: "flowbase", action: "reclaim" }).reason,
      "stale_during_reclaim",
    );
    fbLock.unlock();
    await pDeferredFb;
    assert.equal(replayedFb, true);
  } finally {
    unregFbHost();
  }

  __resetFlowtaskWriteCoordinatorForTests();
  __resetFlowBaseWriteCoordinatorForTests();
});






