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

function makeManagerHarness() {
  const ipcHandlers = new Map();
  const ipcOnHandlers = new Map();
  const ipcMain = {
    handle: (ch, fn) => ipcHandlers.set(ch, fn),
    on: (ch, fn) => ipcOnHandlers.set(ch, fn),
  };

  const mainSent = [];
  const mainAttachedViews = new Set();
  const mainWin = {
    id: "main-bw",
    _destroyed: false,
    _visible: true,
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
    on() {},
    once() {},
    webContents: {
      mainFrame: { id: "main-frame" },
      isDestroyed: () => false,
      getZoomFactor: () => 1,
      send: (ch, data) => mainSent.push({ ch, data }),
      on() {},
    },
  };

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
        getURL: () => this.webContents._url,
        isDestroyed: () => this._destroyed,
        getZoomFactor: () => 1,
        setWindowOpenHandler() {},
        setVisualZoomLevelLimits() { return Promise.resolve(); },
        setZoomFactor() {},
        on() {},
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
    getMainWindow: () => mainWin,
    browserView,
    enableSpareAuxPrewarm: false,
  });
  mgr.registerIpcHandlers(ipcMain);

  const makeAuxEvent = (bw) => ({
    sender: bw.webContents,
    senderFrame: bw.webContents.mainFrame,
  });
  const makeMainEvent = () => ({
    sender: mainWin.webContents,
    senderFrame: mainWin.webContents.mainFrame,
  });

  return {
    mgr,
    ipcHandlers,
    ipcOnHandlers,
    mainWin,
    mainSent,
    mainAttachedViews,
    auxWins,
    liveViews,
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
  const exportRequests = [];
  bw.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
      exportRequests.push(data.itemKey);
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
  assert.deepEqual(exportRequests, [pCodeA.itemKey, pDocB.itemKey, pFt.itemKey]);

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
  assert.ok(h.activatedTabs.some((t) => t.id === "web-a1" && t.conversationId === "conv-A"));
  assert.ok(h.activatedTabs.some((t) => t.id === "web-b1" && t.conversationId === "conv-B"));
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

  // Hold export RPC open to test concurrent re-entrancy & mid-reclaim new item guard
  let releaseExport = null;
  bw1.webContents._onSend = (ch, data) => {
    if (ch === "aux:export-item-handoff") {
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

  // Add a brand-new FlowDoc item into aux1 WHILE export RPC is in-flight -> must NOT bypass export!
  const midAdded = h.mgr.detachOrMoveItem({ kind: "cowriter", itemId: "doc-mid", ownerConversationId: "conv-A", title: "Mid Doc", targetAuxWindowId: auxId });
  assert.equal(midAdded.ok, true);

  releaseExport();
  const firstRes = await firstPromise;
  assert.equal(firstRes.partial, true);
  assert.equal(firstRes.reclaimed.length, 2);
  assert.equal(firstRes.blockedItems.length, 1);
  assert.equal(firstRes.blockedItems[0].itemKey, midAdded.itemKey);
  assert.equal(firstRes.blockedItems[0].reason, "item_added_during_reclaim");
  assert.equal(bw1.isDestroyed(), false);

  // Native close button existing behavior: when doc-mid blocks live export, bw.on("close") cancels close atomically
  // and preserves ALL remaining tabs (including another cobrowser tab placed back in bw1).
  h.mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "web-g1", ownerConversationId: "__global__", title: "Global", targetAuxWindowId: auxId });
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
  // Both doc-mid and web-g1 stay in bw1 (atomic native close gate unchanged!)
  assert.equal(stillInBw1.state.allHostedItemKeys.length, 2);

  // Unauthorized caller cannot invoke aux:reclaim-window
  const badRes = await h.ipcHandlers.get("aux:reclaim-window")(
    { sender: { mainFrame: { id: "x" }, isDestroyed: () => false, getURL: () => "https://evil.example" }, senderFrame: { id: "x" } },
    { auxWindowId: pWebB.auxWindowId },
  );
  assert.equal(badRes.ok, false);
  assert.equal(badRes.error, "forbidden");

  // Sibling aux2 calling aux:reclaim-window reclaims ONLY aux2, never aux1!
  const aux2Res = await h.ipcHandlers.get("aux:reclaim-window")(auxEv2, { auxWindowId: auxId, activateInMain: true });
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

