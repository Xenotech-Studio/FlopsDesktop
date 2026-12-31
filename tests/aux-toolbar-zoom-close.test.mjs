import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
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
const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const { ZOOM_DEFAULT, ZOOM_LADDER, nextZoom, normalizeZoom } = require("../main/cobrowserZoom.js");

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
  const rafs = [];
  win.requestAnimationFrame = (cb) => { rafs.push(cb); return rafs.length; };
  win.cancelAnimationFrame = () => {};
  global.requestAnimationFrame = win.requestAnimationFrame;
  global.cancelAnimationFrame = win.cancelAnimationFrame;
  const flushRaf = () => {
    while (rafs.length) {
      const cb = rafs.shift();
      cb(16);
    }
  };
  try {
    return await fn({ win, doc, flushRaf });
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

test("AuxWorkspaceWindowRoot: main-window toolbar parity (star, proxy, passwords, bookmarks, ⋮ menu), + new tab, keyboard zoom, two-row × close & right-click reclaim menus", async () => {
  const AuxWorkspaceWindowRoot = loadJsxModule(
    path.join(ROOT, "src", "components", "AuxWorkspaceWindowRoot.jsx"),
  ).default;

  await withDom(async ({ win, doc, flushRaf }) => {
    const calls = {
      newTab: 0,
      toggleChrome: [],
      dismissChrome: 0,
      setZoom: [],
      openManagementTab: [],
      closeItem: [],
      closeConversation: [],
      reclaimItem: [],
      reclaimConversation: [],
      viewportBounds: [],
      openPortForward: 0,
    };
    let portStatusPayload = { ok: true, result: { exports: [], imports: [] } };
    let stateCb = null;
    let bookmarksCb = null;
    let chromeVisCb = null;

    const baseState = {
      auxWindowId: "aux-1",
      displayMode: "active",
      showConversationBar: true,
      matchesMainConversation: false,
      displayedConversationId: "conv-A",
      displayedConversationTitle: "对话 A",
      activeConversationId: "conv-B",
      activeItemKey: "cobrowser:w1",
      zoom: 1.1,
      proxyState: { mode: "proxy", buttonEnabled: true },
      conversations: [
        { conversationId: "conv-A", title: "对话 A", itemCount: 2, active: true },
        { conversationId: "conv-B", title: "对话 B", itemCount: 1, active: false },
      ],
      items: [
        { itemKey: "cobrowser:w1", itemId: "w1", kind: "cobrowser", ownerConversationId: "conv-A", title: "Docs", url: "https://docs.example.test/", meta: { canGoBack: true, canGoForward: false, loading: false } },
        { itemKey: "cobrowser:w2", itemId: "w2", kind: "cobrowser", ownerConversationId: "conv-A", title: "New Tab", url: "flops://newtab", meta: { canGoBack: false, canGoForward: false, loading: false } },
      ],
    };

    const origRect = win.HTMLElement.prototype.getBoundingClientRect;
    win.HTMLElement.prototype.getBoundingClientRect = function () {
      if (this.id === "viewport") {
        return { x: 0, y: 96, left: 0, top: 96, right: 900, bottom: 640, width: 900, height: 544, toJSON() {} };
      }
      return origRect.call(this);
    };

    win.flopsAuxWindow = {
      platform: "darwin",
      ready: async () => ({ ok: true, state: baseState }),
      onState: (cb) => { stateCb = cb; return () => {}; },
      onBookmarksChanged: (cb) => { bookmarksCb = cb; return () => {}; },
      onProxyState: () => () => {},
      onZoom: () => () => {},
      onChromeVisibility: (cb) => { chromeVisCb = cb; return () => {}; },
      onDragState: () => () => {},
      onThemeChanged: () => () => {},
      onPtrDragFeedback: () => () => {},
      onPtrDragCancelled: () => () => {},
      onHandoffPlay: () => () => {},
      setViewportBounds: async (b) => { calls.viewportBounds.push(b); return { ok: true }; },
      captureViewportStill: async () => ({ ok: true, still: null }),
      updateDropSurfaces: async () => ({ ok: true }),
      listBookmarks: async () => ({ ok: true, bookmarks: [{ id: "bm-1", url: "https://docs.example.test/", title: "Docs" }] }),
      getProxyState: async () => ({ ok: true, state: { mode: "proxy", buttonEnabled: true } }),
      getPortsStatus: async () => portStatusPayload,
      openPortForward: async () => { calls.openPortForward += 1; return { ok: true }; },
      getZoom: async () => ({ ok: true, zoom: 1.1 }),
      newTab: async () => { calls.newTab += 1; return { ok: true }; },
      toggleChrome: async (p) => { calls.toggleChrome.push(p); return { ok: true, visible: true }; },
      dismissChrome: async () => { calls.dismissChrome += 1; return { ok: true }; },
      setZoom: async (z) => { calls.setZoom.push(z); return { ok: true, zoom: z }; },
      openManagementTab: async (p) => { calls.openManagementTab.push(p); return { ok: true }; },
      closeItem: async (itemKey) => { calls.closeItem.push(itemKey); return { ok: true, closed: true }; },
      closeConversation: async (cid) => { calls.closeConversation.push(cid); return { ok: true }; },
      reclaimItem: async (itemKey, actInMain) => { calls.reclaimItem.push({ itemKey, actInMain }); return { ok: true }; },
      reclaimConversation: async (cid, actInMain) => { calls.reclaimConversation.push({ cid, actInMain }); return { ok: true }; },
      selectInnerTab: async () => ({ ok: true }),
      syncConversation: async () => ({ ok: true }),
      browserAction: async () => ({ ok: true }),
      externalReferenceAction: async () => ({ items: [] }),
      externalWaitAction: async () => ({ items: [] }),
      onExternalReferences: () => () => {},
      onExternalWaits: () => () => {},
      iconAsset: async () => null,
    };

    const root = createRoot(doc.getElementById("root"));
    try {
    await act(async () => {
      root.render(React.createElement(AuxWorkspaceWindowRoot));
    });
    await act(async () => { flushRaf(); });

    // 1. Tab bar '+' button exists with proper a11y label and triggers aux.newTab()
    const newTabBtn = doc.querySelector("button.browser-tab-new");
    assert.ok(newTabBtn, "tab bar has + new tab button");
    assert.equal(newTabBtn.getAttribute("aria-label"), "新建标签页");
    await act(async () => { newTabBtn.click(); });
    assert.equal(calls.newTab, 1);

    // Cmd/Ctrl+T shortcut also calls aux.newTab()
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(calls.newTab, 2);

    // 2. Address bar right-side buttons match main window: star, proxy, passwords, bookmarks, ⋮ menu
    const starBtn = doc.querySelector("button.browser-address-star");
    assert.ok(starBtn, "address bar star bookmark button rendered");
    assert.ok(starBtn.classList.contains("is-bookmarked"), "star reflects real bookmark data");
    await act(async () => { starBtn.click(); });
    assert.equal(calls.toggleChrome.at(-1).mode, "bookmark");

    const proxyBtn = doc.querySelector('button[aria-label="代理"]');
    assert.ok(proxyBtn, "proxy button rendered when enabled");
    await act(async () => { proxyBtn.click(); });
    assert.equal(calls.toggleChrome.at(-1).mode, "proxy");

    const pwdBtn = doc.querySelector('button[aria-label="密码与通行密钥管理"]');
    assert.ok(pwdBtn, "passwords button rendered");
    await act(async () => { pwdBtn.click(); });
    assert.equal(calls.openManagementTab.at(-1).kind, "passwords");

    const bmListBtn = doc.querySelector('button[aria-label="收藏夹"]');
    assert.ok(bmListBtn, "bookmarks list button rendered");
    await act(async () => { bmListBtn.click(); });
    assert.equal(calls.toggleChrome.at(-1).mode, "bookmarks");

    const moreBtn = doc.querySelector("button.cobrowser-more-btn");
    assert.ok(moreBtn, "⋮ more menu button rendered");
    assert.equal(moreBtn.getAttribute("aria-label"), "更多");
    await act(async () => { moreBtn.click(); });
    assert.equal(calls.toggleChrome.at(-1).mode, "menu");

    // 2b. Conditional CocoderPortIndicator parity: hidden when 0 forwards, shown with badge when >0, clicks open real main dialog!
    assert.equal(doc.querySelector(".port-forward-indicator"), null, "port-forward indicator hidden when 0 forwards");
    portStatusPayload = { ok: true, result: { exports: [{ export: "ex-1", port: 3000 }], imports: [{ import: "im-1", local_port: 3001 }] } };
    await act(async () => { win.dispatchEvent(new win.Event("focus")); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const pfBtn = doc.querySelector("button.port-forward-indicator.cobrowser-port-forward-indicator");
    assert.ok(pfBtn, "port-forward indicator appears when active forwards exist");
    assert.equal(pfBtn.getAttribute("aria-label"), "端口转发，2 项");
    assert.equal(pfBtn.querySelector(".port-forward-indicator__badge")?.textContent, "2");
    await act(async () => { pfBtn.click(); });
    assert.equal(calls.openPortForward, 1, "clicking port-forward indicator invokes aux.openPortForward");
    // Order matches main window: port-forward indicator before proxy, passwords, bookmarks, more
    const trailingButtons = Array.from(doc.querySelectorAll("#browser-toolbar > button.port-forward-indicator, #browser-toolbar > button.browser-nav-btn[aria-label='代理'], #browser-toolbar > button[aria-label='密码与通行密钥管理'], #browser-toolbar > button[aria-label='收藏夹'], #browser-toolbar > button.cobrowser-more-btn"));
    assert.deepEqual(
      trailingButtons.map((b) => b.getAttribute("aria-label")),
      ["端口转发，2 项", "代理", "密码与通行密钥管理", "收藏夹", "更多"],
      "trailing control order matches main window exactly",
    );
    // Returning to 0 forwards hides indicator again
    portStatusPayload = { ok: true, result: { exports: [], imports: [] } };
    await act(async () => { win.dispatchEvent(new win.Event("focus")); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    assert.equal(doc.querySelector(".port-forward-indicator"), null, "port-forward indicator hides again when forwards drop to 0");

    // Clicking outside toolbar dismisses open chrome menu
    await act(async () => { chromeVisCb?.({ visible: true }); });
    await act(async () => {
      doc.getElementById("viewport").dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true }));
    });
    assert.equal(calls.dismissChrome, 1);

    // 3. Keyboard zoom shortcuts step along ZOOM_LADDER for THIS aux window only
    await act(async () => {
      doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "=", metaKey: true, bubbles: true, cancelable: true }));
      doc.dispatchEvent(new win.KeyboardEvent("keydown", { key: "0", metaKey: true, bubbles: true, cancelable: true }));
    });
    assert.deepEqual(calls.setZoom, [1.25, 1]);

    // 4. Layer-1 conversation tab close button uses × icon and calls closeConversation (NOT reclaim!)
    const convCloseBtn = doc.querySelector('[data-close-conversation-id="conv-A"]');
    assert.ok(convCloseBtn, "Layer-1 conv tab has close button");
    assert.equal(doc.querySelector('[data-reclaim-conversation-id="conv-A"]'), null, "Layer-1 button is no longer reclaim");
    assert.ok(convCloseBtn.querySelector("svg.lucide-x"), "Layer-1 close button uses main × icon");
    await act(async () => { convCloseBtn.click(); });
    assert.deepEqual(calls.closeConversation, ["conv-A"]);
    assert.equal(calls.reclaimConversation.length, 0);

    // 5. Layer-2 inner tab close button uses main × icon and calls closeItem (NOT reclaim!)
    const innerTab1 = doc.querySelector('[data-item-key="cobrowser:w1"]');
    const innerCloseBtn = innerTab1.querySelector(".browser-tab-close");
    assert.ok(innerCloseBtn.querySelector("svg.lucide-x"), "Layer-2 tab close button reuses main × icon");
    await act(async () => { innerCloseBtn.click(); });
    assert.deepEqual(calls.closeItem, ["cobrowser:w1"]);
    assert.equal(calls.reclaimItem.length, 0);

    // 6. Right-clicking Layer-2 tab opens context menu with Reclaim & Close, yields native viewport
    //    (Phase 2 captures viewportStill async and waits double rAF before yielding native bounds)
    await act(async () => {
      innerTab1.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { flushRaf(); });
    await act(async () => { flushRaf(); });
    const ctxMenu = doc.querySelector('[data-testid="aux-tab-context-menu"]');
    assert.ok(ctxMenu, "Layer-2 right-click context menu opened");
    assert.equal(calls.viewportBounds.at(-1), null, "native viewport yields while context menu is open");
    await act(async () => {
      ctxMenu.querySelector('[data-action="reclaim-item"]').click();
    });
    assert.equal(calls.reclaimItem.length, 1);
    assert.equal(calls.reclaimItem[0].itemKey, "cobrowser:w1");
    assert.equal(doc.querySelector('[data-testid="aux-tab-context-menu"]'), null, "menu closed after action");

    // 7. Right-clicking Layer-1 conversation tab opens context menu with Reclaim conversation & Close conversation
    const convTabA = doc.querySelector('[data-conversation-id="conv-A"]');
    await act(async () => {
      convTabA.dispatchEvent(new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    await act(async () => { flushRaf(); });
    await act(async () => { flushRaf(); });
    const convCtxMenu = doc.querySelector('[data-testid="aux-tab-context-menu"]');
    assert.ok(convCtxMenu, "Layer-1 right-click context menu opened");
    await act(async () => {
      convCtxMenu.querySelector('[data-action="reclaim-conversation"]').click();
    });
    assert.equal(calls.reclaimConversation.length, 1);
    assert.equal(calls.reclaimConversation[0].cid, "conv-A");

    // 8. Real bookmark change event removes highlight when bookmark deleted
    await act(async () => { bookmarksCb?.({ bookmarks: [] }); });
    assert.equal(starBtn.classList.contains("is-bookmarked"), false);

    // 9. flops://newtab disables star button
    await act(async () => {
      stateCb?.({ ...baseState, activeItemKey: "cobrowser:w2" });
    });
    assert.equal(doc.querySelector("button.browser-address-star").disabled, true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

test("auxWorkspaceManager: per-host ephemeral zoom inheritance/isolation/migration, multi-conv new-tab ownership, and two-layer close with beforeunload & unsupported-kind protection", async () => {
  const ipcHandlers = new Map();
  const fakeIpcMain = { handle(ch, fn) { ipcHandlers.set(ch, fn); }, on() {} };
  const createdAuxWindows = [];

  class MockAuxWin extends EventEmitter {
    constructor(opts = {}) {
      super();
      this._b = { x: opts.x || 100, y: opts.y || 100, width: opts.width || 900, height: opts.height || 660 };
      this._destroyed = false;
      this._visible = true;
      this._url = "";
      this.sent = [];
      this.contentView = { children: [], removeChildView() {} };
      const wc = new EventEmitter();
      wc.mainFrame = {};
      wc.isDestroyed = () => this._destroyed;
      wc.getURL = () => this._url;
      wc.setWindowOpenHandler = () => {};
      wc.setVisualZoomLevelLimits = () => Promise.resolve();
      wc.setZoomFactor = () => {};
      wc.getZoomFactor = () => 1;
      wc.send = (ch, data) => this.sent.push({ ch, data });
      this.webContents = wc;
      createdAuxWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return { ...this._b }; }
    getContentBounds() { return { ...this._b }; }
    setBounds(b) { this._b = { ...b }; }
    setOpacity() {}
    show() { this._visible = true; }
    showInactive() { this._visible = true; }
    focus() {}
    destroy() { this._destroyed = true; this._visible = false; this.emit("closed"); }
    loadURL(u) { this._url = String(u || ""); return Promise.resolve(); }
    loadFile(p) { this._url = `file://${p}`; return Promise.resolve(); }
  }

  let mainZoom = 1.25;
  let mainZoomPersistedCalls = 0;
  let portStatusCalls = 0;
  let portStatusMock = { ok: true, result: { exports: [{ export: "ex-1", port: 4000 }], imports: [] } };
  const mainSent = [];
  let mainFocusCalls = 0;
  const syncZoomCalls = [];
  const closedTabs = [];
  const dirtyTabs = new Set(["w-dirty"]);
  const liveTabs = new Map([
    ["w1", { id: "w1", ownerConversationId: "conv-A", title: "A1", url: "https://site.test/a1" }],
    ["w2", { id: "w2", ownerConversationId: "conv-A", title: "A2", url: "https://site.test/a2" }],
    ["w-dirty", { id: "w-dirty", ownerConversationId: "conv-A", title: "Dirty Form", url: "https://site.test/dirty" }],
    ["w-b1", { id: "w-b1", ownerConversationId: "conv-B", title: "B1", url: "https://site.test/b1" }],
  ]);
  let createdTabSeq = 0;
  let bridge = null;

  const mainWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    focus() { mainFocusCalls += 1; },
    show() {},
    restore() {},
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    webContents: { isDestroyed: () => false, mainFrame: {}, send(ch, payload) { mainSent.push({ ch, payload }); }, getZoomFactor: () => 1, on() {} },
    on() {},
  };

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: MockAuxWin,
    screen: {
      getCursorScreenPoint: () => ({ x: 500, y: 300 }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }],
    },
    appRoot: ROOT,
    getMainWindow: () => mainWin,
    getPortForwardStatus: async () => { portStatusCalls += 1; return portStatusMock; },
    browserView: {
      setAuxHostBridge(b) { bridge = b; },
      applyBounds() {},
      getZoomForHost(auxId) {
        if (auxId && auxId !== "main") return bridge?.getHostZoom?.(auxId) ?? mainZoom;
        return mainZoom;
      },
      setAuxHostZoom(auxId, z) {
        const norm = normalizeZoom(z);
        bridge.setHostZoom(auxId, norm);
        bridge.onHostZoomChanged(auxId, norm);
        return norm;
      },
      syncWindowZoom(wid) { syncZoomCalls.push({ wid, hostAuxId: bridge.getHostAuxId(wid), zoom: bridge.getHostAuxId(wid) ? bridge.getHostZoom(bridge.getHostAuxId(wid)) : mainZoom }); },
      isWindowAuxEligible(id) {
        const t = liveTabs.get(id);
        return t ? { ok: true, summary: { ...t, globalId: `local:${id}`, live: true } } : { ok: false };
      },
      getAuxWindowSummary(id) {
        const t = liveTabs.get(id);
        return t ? { ...t, globalId: `local:${id}`, live: true } : null;
      },
      async execCommand(cmd, args, ctx) {
        if (cmd === "tab.new") {
          const id = `w-new-${++createdTabSeq}`;
          liveTabs.set(id, { id, ownerConversationId: ctx.conversationId, title: "新标签页", url: args.url || "flops://newtab" });
          return { ok: true, id };
        }
        return { ok: true };
      },
      async closeAuxTab(wid) {
        if (dirtyTabs.has(wid)) {
          return { ok: false, blocked: true, reason: "beforeunload_prevented", userMessage: "该网页阻止了关闭" };
        }
        closedTabs.push(wid);
        liveTabs.delete(wid);
        bridge.onWindowDestroyed(wid);
        return { ok: true, closed: true };
      },
    },
  });
  mgr.registerIpcHandlers(fakeIpcMain);

  // 1. Detach w1 & w2 from main (mainZoom = 1.25) -> aux-1 inherits 1.25
  const d1 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-A" });
  assert.equal(d1.ok, true);
  assert.equal(mgr.getHostZoom(d1.auxWindowId), 1.25, "new aux from main inherits main zoom 1.25");
  mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w2", ownerConversationId: "conv-A", targetAuxWindowId: d1.auxWindowId });
  mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-dirty", ownerConversationId: "conv-A", targetAuxWindowId: d1.auxWindowId });
  mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-b1", ownerConversationId: "conv-B", targetAuxWindowId: d1.auxWindowId });

  const aux1Bw = mgr.getHostBrowserWindow(d1.auxWindowId);
  const aux1Ev = { sender: aux1Bw.webContents, senderFrame: aux1Bw.webContents.mainFrame };
  await ipcHandlers.get("aux:ready")(aux1Ev);

  // Adjust aux-1 zoom to 0.8 -> does NOT affect mainZoom (1.25) or persist!
  const setZ1 = await ipcHandlers.get("aux:set-zoom")(aux1Ev, { zoom: 0.8 });
  assert.equal(setZ1.zoom, 0.8);
  assert.equal(mgr.getHostZoom(d1.auxWindowId), 0.8);
  assert.equal(mainZoom, 1.25, "aux zoom NEVER mutates main zoom");
  assert.equal(mainZoomPersistedCalls, 0);

  // 2. Detach w2 from aux-1 (0.8) into new aux-2 -> inherits aux-1's 0.8!
  const d2 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w2", ownerConversationId: "conv-A" });
  assert.equal(d2.ok, true);
  assert.notEqual(d2.auxWindowId, d1.auxWindowId);
  assert.equal(mgr.getHostZoom(d2.auxWindowId), 0.8, "new aux from aux-1 inherits aux-1 zoom 0.8");

  const aux2Bw = mgr.getHostBrowserWindow(d2.auxWindowId);
  const aux2Ev = { sender: aux2Bw.webContents, senderFrame: aux2Bw.webContents.mainFrame };
  await ipcHandlers.get("aux:set-zoom")(aux2Ev, { zoom: 1.1 });
  assert.equal(mgr.getHostZoom(d2.auxWindowId), 1.1);
  assert.equal(mgr.getHostZoom(d1.auxWindowId), 0.8, "adjusting aux-2 does NOT affect aux-1");

  // Reclaim w2 from aux-2 (1.1) -> main (1.25) -> syncWindowZoom adopts main's 1.25!
  syncZoomCalls.length = 0;
  mgr.reclaimItemToMain({ kind: "cobrowser", itemId: "w2" });
  assert.ok(syncZoomCalls.some((c) => c.wid === "w2" && c.hostAuxId === "" && c.zoom === 1.25));
  // aux-2 became empty & closed -> its 1.1 zoom is discarded!
  assert.equal(mgr.getHostZoom(d2.auxWindowId), null);

  // Re-detaching w2 from main creates fresh aux-3 inheriting main's 1.25 (NOT old 1.1!)
  const d3 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w2", ownerConversationId: "conv-A" });
  assert.equal(mgr.getHostZoom(d3.auxWindowId), 1.25, "fresh aux after close inherits source zoom 1.25");

  // 3. Multi-conversation aux:new-tab creates tab owned by aux's DISPLAYED conversation (conv-A), NOT main's conv-B!
  mgr.syncActiveConversation({ conversationId: "conv-B", sourceWindowId: "main", userInitiated: true });
  await ipcHandlers.get("aux:sync-conversation")(aux1Ev, { conversationId: "conv-A", userInitiated: true });
  // Change main to conv-B while aux-1 stays displaying conv-A
  mgr.syncActiveConversation({ conversationId: "conv-B", sourceWindowId: "main", userInitiated: true });
  await ipcHandlers.get("aux:sync-conversation")(aux1Ev, { conversationId: "conv-A", userInitiated: true });
  const newTabRes = await ipcHandlers.get("aux:new-tab")(aux1Ev);
  assert.equal(newTabRes.ok, true);
  assert.equal(newTabRes.auxWindowId, d1.auxWindowId);
  assert.equal(newTabRes.ownerConversationId, "conv-A", "new tab owned by aux displayed conversation");
  assert.equal(liveTabs.get(newTabRes.itemId).ownerConversationId, "conv-A");

  // 4. Closing dirty tab blocked by beforeunload -> page stays alive in aux-1!
  const dirtyClose = await ipcHandlers.get("aux:close-item")(aux1Ev, { itemKey: "cobrowser:w-dirty" });
  assert.equal(dirtyClose.ok, false);
  assert.equal(dirtyClose.blocked, true);
  assert.equal(dirtyClose.reason, "beforeunload_prevented");
  assert.ok(mgr.getGlobalSnapshot().placements["cobrowser:w-dirty"], "dirty tab preserved in aux-1");

  // 5. Closing Layer-1 conv-A in aux-1 closes clean conv-A tabs in aux-1 ONLY, blocks w-dirty, leaves conv-B & aux-3 untouched!
  const convClose = await ipcHandlers.get("aux:close-conversation")(aux1Ev, { conversationId: "conv-A" });
  assert.equal(convClose.blocked, true);
  assert.ok(convClose.closedItems.some((i) => i.itemId === "w1"), "clean conv-A tab w1 closed");
  assert.ok(convClose.closedItems.some((i) => i.itemId === newTabRes.itemId), "clean new tab in conv-A closed");
  assert.equal(convClose.blockedItems.length, 1);
  assert.equal(convClose.blockedItems[0].itemId, "w-dirty");
  assert.ok(mgr.getGlobalSnapshot().placements["cobrowser:w-b1"], "other conversation conv-B in aux-1 untouched");
  assert.ok(mgr.getGlobalSnapshot().placements["cobrowser:w2"], "same conversation conv-A tab in aux-3 untouched!");

  // 6. Non-webpage unsupported kind fails closed on closeItemInAux (never destroys or pretends to close!)
  mgr.__state.placeItemInAux({
    kind: "cowriter",
    itemId: "doc-unsaved",
    ownerConversationId: "conv-B",
    targetAuxWindowId: d1.auxWindowId,
    title: "Draft.md",
    url: "",
    canLosslessTransfer: true,
  });
  const unsupportedClose = await ipcHandlers.get("aux:close-item")(aux1Ev, { itemKey: "cowriter:doc-unsaved" });
  assert.equal(unsupportedClose.ok, false);
  assert.equal(unsupportedClose.blocked, true);
  assert.equal(unsupportedClose.reason, "unsupported_close_kind");
  assert.ok(mgr.getGlobalSnapshot().placements["cowriter:doc-unsaved"], "unsupported kind stays preserved");

  // 7. Port-forward IPC security & behavior: aux-only, read-only status, open focuses main & sends core:ports:open
  const mainEv = { sender: mainWin.webContents, senderFrame: mainWin.webContents.mainFrame };
  const iframeEv = { sender: aux1Ev.sender, senderFrame: {} };
  assert.equal((await ipcHandlers.get("aux:get-ports-status")(mainEv)).error, "forbidden", "main rejected from aux:get-ports-status");
  assert.equal((await ipcHandlers.get("aux:get-ports-status")(iframeEv)).error, "forbidden", "iframe rejected from aux:get-ports-status");
  assert.equal((await ipcHandlers.get("aux:open-port-forward")(mainEv)).error, "forbidden", "main rejected from aux:open-port-forward");
  assert.equal((await ipcHandlers.get("aux:open-port-forward")(iframeEv)).error, "forbidden", "iframe rejected from aux:open-port-forward");
  assert.equal(portStatusCalls, 0, "unauthorized callers never reached port-forward status provider");
  const pfStat = await ipcHandlers.get("aux:get-ports-status")(aux1Ev);
  assert.deepEqual(pfStat, portStatusMock);
  assert.equal(portStatusCalls, 1);
  const pfOpen = await ipcHandlers.get("aux:open-port-forward")(aux1Ev);
  assert.equal(pfOpen.ok, true);
  assert.equal(mainSent.filter((e) => e.ch === "core:ports:open").length, 1);
  assert.equal(mainFocusCalls >= 1, true);

  // 8. Pure nextZoom ladder check
  assert.equal(nextZoom(ZOOM_DEFAULT, 1), 1.1);
  assert.equal(nextZoom(ZOOM_DEFAULT, -1), 0.9);
  assert.equal(nextZoom(ZOOM_LADDER[0], -1), ZOOM_LADDER[0]);
  assert.equal(nextZoom(ZOOM_LADDER[ZOOM_LADDER.length - 1], 1), ZOOM_LADDER[ZOOM_LADDER.length - 1]);

  mgr.destroyAll();
});
