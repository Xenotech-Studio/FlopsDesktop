import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

import { EditorView } from "@codemirror/view";
import { createCobrowserPointerTabDragController } from "../src/lib/cobrowserPointerTabDrag.mjs";
import {
  extractCocoderDomHandoff,
  extractCowriterDocHandoff,
  extractFlowtaskHandoff,
} from "../src/lib/auxWorkspaceHandoff.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const babel = require("@babel/core");

function loadCreateTabDragClickSuppressor() {
  const src = fs.readFileSync(path.join(ROOT, "src", "components", "CobrowserChromeShared.jsx"), "utf8");
  const { code } = babel.transformSync(src, {
    filename: "CobrowserChromeShared.jsx",
    configFile: false,
    babelrc: false,
    presets: [
      ["@babel/preset-env", { modules: "commonjs", targets: { node: "current" } }],
      ["@babel/preset-react", { runtime: "automatic" }],
    ],
  });
  const mod = { exports: {} };
  const fakeReq = (id) => {
    if (id === "react") return require("react");
    if (id === "lucide-react" || id === "./CobrowserTabIcon.jsx") return new Proxy({}, { get: () => () => null });
    return require(id);
  };
  new Function("require", "module", "exports", code)(fakeReq, mod, mod.exports);
  return mod.exports.createTabDragClickSuppressor;
}
const createTabDragClickSuppressor = loadCreateTabDragClickSuppressor();

const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const { createAuxDragPreviewController } = require("../main/auxDragPreview.js");

function makeDomTabHarness(html) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: "http://localhost/",
  });
  const win = dom.window;
  const doc = win.document;
  const captured = new Map();
  for (const el of doc.querySelectorAll("*")) {
    el.getBoundingClientRect = () => ({ left: 100, top: 20, width: 150, height: 30, right: 250, bottom: 50 });
    el.setPointerCapture = (id) => captured.set(el, id);
    el.hasPointerCapture = (id) => captured.get(el) === id;
    el.releasePointerCapture = (id) => {
      if (captured.get(el) === id) captured.delete(el);
    };
  }
  return { dom, win, doc, captured };
}

test("cobrowserPointerTabDrag: allows <button role='tab'> tab body while rejecting dismiss/close buttons, and supports captureEl", async () => {
  const { win, doc, captured } = makeDomTabHarness(`
    <div id="wrap">
      <div id="tab" class="cowriter-doc-tab-segment" data-cocoder-tab="dev-1:/a.js">
        <button id="mainBtn" type="button" class="cowriter-doc-tab-segment-main" role="tab">
          <span id="label">a.js</span>
        </button>
        <button id="closeBtn" type="button" class="cowriter-doc-tab-segment-dismiss">x</button>
      </div>
    </div>
  `);
  const wrap = doc.getElementById("wrap");
  const tab = doc.getElementById("tab");
  const mainBtn = doc.getElementById("mainBtn");
  const label = doc.getElementById("label");
  const closeBtn = doc.getElementById("closeBtn");

  const calls = [];
  const auxApi = {
    ptrDragStart: async (p) => {
      calls.push(["start", p]);
      return { ok: true, dragId: "ptr-tab-1", eligible: true, phase: "tab-strip" };
    },
    ptrDragMove: async (p) => {
      calls.push(["move", p]);
      return { ok: true, phase: "detached-preview" };
    },
    ptrDragEnd: async (p) => {
      calls.push(["end", p]);
      return { ok: true, action: "tear-off-new-aux" };
    },
    ptrDragCancel: async (id, reason) => {
      calls.push(["cancel", id, reason]);
      return { ok: true };
    },
  };

  const ctrl = createCobrowserPointerTabDragController({ getAuxApi: () => auxApi, win });

  // 1. Clicking close button MUST NOT initiate pointer drag
  const startedOnClose = ctrl.begin(
    { button: 0, pointerId: 3, clientX: 240, clientY: 32, target: closeBtn, currentTarget: wrap },
    { captureEl: tab, buildStartPayload: () => ({ kind: "cocoder", itemId: "dev-1:/a.js" }) },
  );
  assert.equal(startedOnClose, false, "dismiss button must never start pointer drag");
  assert.equal(captured.has(tab), false);

  // 2. Clicking label inside <button role='tab' class='cowriter-doc-tab-segment-main'> via wrapper captureEl MUST start drag
  const startedOnMain = ctrl.begin(
    { button: 0, pointerId: 4, clientX: 130, clientY: 32, target: label, currentTarget: wrap },
    {
      captureEl: tab,
      getSourceTabStripRect: () => ({ x: 80, y: 12, width: 420, height: 36 }),
      getSourceContainerRect: () => ({ x: 0, y: 0, width: 520, height: 640 }),
      buildStartPayload: () => ({ kind: "cocoder", itemId: "dev-1:/a.js", ownerConversationId: "conv-1" }),
    },
  );
  assert.equal(startedOnMain, true, "primary <button role='tab'> body must initiate pointer drag");
  assert.equal(captured.get(mainBtn), 4, "pointer capture must attach to inner primary <button role='tab'> so Blink click/dblclick stay on <button>");
  assert.equal(captured.has(tab), false, "outer tab <div> must not steal pointer capture from inner <button>");
  assert.equal(captured.has(wrap), false, "outer wrapper must not capture pointer");

  win.dispatchEvent(new win.Event("pointermove"));
  const mv = new win.Event("pointermove");
  Object.defineProperties(mv, {
    pointerId: { value: 4 },
    buttons: { value: 1 },
    clientX: { value: 180 },
    clientY: { value: 200 },
    screenX: { value: 180 },
    screenY: { value: 200 },
  });
  win.dispatchEvent(mv);
  await new Promise((r) => setTimeout(r, 25));

  const startCall = calls.find(([k]) => k === "start");
  assert.ok(startCall, "ptrDragStart must fire after threshold move");
  assert.equal(startCall[1].kind, "cocoder");
  assert.deepEqual(startCall[1].sourceTabSize, { width: 150, height: 30 });
  assert.deepEqual(startCall[1].grabOffset, { x: 30, y: 12 });

  const up = new win.Event("pointerup");
  Object.defineProperties(up, {
    pointerId: { value: 4 },
    buttons: { value: 0 },
    clientX: { value: 180 },
    clientY: { value: 200 },
    screenX: { value: 180 },
    screenY: { value: 200 },
  });
  win.dispatchEvent(up);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(calls.filter(([k]) => k === "end").length, 1, "ptrDragEnd settles cleanly on release");
});

test("aux-drag-preview renderer: hides .pv-addr-row for non-cobrowser kinds without URL and preserves cobrowser URL bar", () => {
  const html = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.html"), "utf8");
  const scriptSrc = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.js"), "utf8");
  const dom = new JSDOM(html, { runScripts: "outside-only" });
  const win = dom.window;

  let onUpdateCb = null;
  let onClearCb = null;
  const renderedAcks = [];
  win.flopsDragPreview = {
    onUpdate: (cb) => { onUpdateCb = cb; return () => {}; },
    onClear: (cb) => { onClearCb = cb; return () => {}; },
    notifyRendered: (p) => renderedAcks.push(p),
  };
  win.requestAnimationFrame = (fn) => { fn(); return 1; };
  win.cancelAnimationFrame = () => {};

  vm.runInContext(scriptSrc, dom.getInternalVMContext());
  assert.equal(typeof onUpdateCb, "function");

  const addrRow = win.document.querySelector(".pv-addr-row");
  const addrEl = win.document.getElementById("pv-addr");
  const titleEl = win.document.getElementById("pv-title");

  // 1. FlowDoc (cowriter) with empty url -> hides .pv-addr-row
  onUpdateCb({ dragId: "d-doc", kind: "cowriter", renderSeq: 1, sessionSeq: 1, mode: "window", platform: "win32", title: "Spec.md", url: "" });
  assert.equal(addrRow.classList.contains("is-hidden"), true, "cowriter without URL hides browser address bar");
  assert.equal(addrEl.textContent, "", "addr text empty when hidden");
  assert.equal(titleEl.textContent, "Spec.md");

  // 2. CoBrowser with URL -> shows .pv-addr-row
  onUpdateCb({ dragId: "d-web", kind: "cobrowser", renderSeq: 2, sessionSeq: 2, mode: "window", platform: "win32", title: "Example", url: "https://example.test" });
  assert.equal(addrRow.classList.contains("is-hidden"), false, "cobrowser keeps address bar visible");
  assert.equal(addrEl.textContent, "https://example.test");

  // 3. Clear resets state cleanly
  onClearCb({ dragId: "d-web", renderSeq: 3 });
  assert.equal(addrRow.classList.contains("is-hidden"), false);
  assert.equal(addrEl.textContent, "");
  assert.equal(titleEl.textContent, "");
  assert.equal(win.document.documentElement.dataset.cleared, "true");
});

test("auxWorkspaceManager: forwards kind to preview.show and pre-warms preview lazily on win32 tabStripRect only", () => {
  const showCalls = [];
  let warmCalls = 0;
  let ipcHandlers = new Map();
  const fakeMainWc = { id: 1, isDestroyed: () => false, mainFrame: { id: 1 }, send() {}, getZoomFactor: () => 1 };
  const fakeMainWin = {
    webContents: fakeMainWc,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
  };

  const makeManagerForPlatform = (platform) => {
    showCalls.length = 0;
    warmCalls = 0;
    ipcHandlers = new Map();
    const mgr = createAuxWorkspaceManager();
    mgr.configure({
      platform,
      getMainWindow: () => fakeMainWin,
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }), getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
      usePayloadScreenPoint: true,
      isPointOccludedByExternalApp: () => false,
      dragPreview: {
        warm() { warmCalls += 1; },
        show(opts) { showCalls.push(opts); return true; },
        move() { return true; },
        hide() { return true; },
        destroy() {},
        isVisible: () => showCalls.length > 0,
        getCurrentDragId: () => showCalls[showCalls.length - 1]?.dragId || "",
        getCurrentMode: () => showCalls[showCalls.length - 1]?.mode || "none",
      },
    });
    mgr.registerIpcHandlers({ handle: (ch, fn) => ipcHandlers.set(ch, fn), on() {} });
    return mgr;
  };

  // macOS does NOT pre-warm on update-drop-surfaces
  const macMgr = makeManagerForPlatform("darwin");
  ipcHandlers.get("aux:update-drop-surfaces")(
    { sender: fakeMainWc, senderFrame: fakeMainWc.mainFrame },
    { tabStripRect: { x: 10, y: 10, width: 400, height: 34 } },
  );
  assert.equal(warmCalls, 0, "darwin must not pre-warm on update-drop-surfaces");
  macMgr.destroyAll();

  // Windows pre-warms lazily when tabStripRect registers AND forwards kind="cowriter" to preview.show
  const winMgr = makeManagerForPlatform("win32");
  ipcHandlers.get("aux:update-drop-surfaces")(
    { sender: fakeMainWc, senderFrame: fakeMainWc.mainFrame },
    { tabStripRect: { x: 10, y: 10, width: 400, height: 34 } },
  );
  assert.equal(warmCalls, 1, "win32 pre-warms preview window when tab strip registers");

  const start = winMgr.startPointerDrag("main", {
    kind: "cowriter",
    itemId: "doc-123",
    ownerConversationId: "conv-1",
    title: "My FlowDoc",
    url: "",
    meta: { docKind: "rich" },
    canLosslessTransfer: true,
    sourceTabStripRect: { x: 10, y: 10, width: 400, height: 34 },
    screenPoint: { x: 100, y: 20 },
  });
  assert.equal(start.ok, true);
  assert.equal(start.eligible, true);
  const mv = winMgr.movePointerDrag("main", {
    dragId: start.dragId,
    screenPoint: { x: 220, y: 260 },
  });
  assert.equal(mv.phase, "detached-preview");
  assert.equal(mv.showPreview, true);
  assert.equal(showCalls.length, 1);
  assert.equal(showCalls[0].kind, "cowriter", "preview.show receives item kind");
  assert.equal(showCalls[0].title, "My FlowDoc");
  winMgr.destroyAll();
});

test("multi-kind main panes wire pointer drag + preview without touching cocoder submodule", () => {
  const coplannerSrc = fs.readFileSync(path.join(ROOT, "src", "components", "CoplannerPane.jsx"), "utf8");
  const cowriterSrc = fs.readFileSync(path.join(ROOT, "src", "components", "CowriterDocPane.jsx"), "utf8");
  const panelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"), "utf8");

  assert.match(coplannerSrc, /createTabDragClickSuppressor/, "CoplannerPane suppresses click after drag");
  assert.match(coplannerSrc, /onPtrDragCancelled/, "CoplannerPane handles main-process drag cancel");

  assert.match(cowriterSrc, /createCobrowserPointerTabDragController/, "CowriterDocPane uses shared pointer drag controller");
  assert.match(cowriterSrc, /onAuxBuildDragPayloadDoc/, "CowriterDocPane accepts live handoff payload builder");
  assert.match(cowriterSrc, /kind:\s*['"]flowdoc_full['"]/, "CowriterDocPane preserves flowdoc_full chat reference descriptor");

  assert.match(panelSrc, /onPointerDownCapture=\{coreApi\?\.auxWorkspace\?\.ptrDragStart \? handleCocoderWrapperPointerDown : undefined\}/);
  assert.match(panelSrc, /onClickCapture=\{coreApi\?\.auxWorkspace\?\.ptrDragStart \? handleCocoderWrapperClickCapture : undefined\}/);
  assert.match(panelSrc, /onAuxBuildDragPayloadDoc=\{coreApi\?\.auxWorkspace\?\.ptrDragStart \? buildCowriterAuxDragPayload : null\}/);
  assert.match(panelSrc, /if \(!cobrowserVisibleRef\.current\)\s*\{\s*void auxApi\.updateDropSurfaces\(\{ tabStripRect: null \}\)/, "collapsing non-cobrowser pane clears stale tabStripRect");
  assert.match(panelSrc, /if \(e\.target\?\.closest\?\.\("\.cowriter-doc-tab-segment-dismiss"\)\) return;/, "CoCoder click suppressor never swallows close button");
  assert.match(panelSrc, /key !== cocoderSuppressedTabKeyRef\.current/, "CoCoder click suppressor is scoped to dragged tabKey");
  assert.match(coplannerSrc, /const extractedAtDown =/, "CoplannerPane snapshots FlowTask editing state synchronously on pointerdown before blur");
});

test("P1-1 + P2 regressions (real entrypoints): blocked notice delivered for ineligible/dirty/draft/special tabs, zero Ctrl+S on reorder/chat-ref, unsaved safeMode draft preserved, and click suppression scoped", async () => {
  // Set up real auxWorkspaceManager with fake BrowserWindow/IPC matching production wiring
  const ipcHandlers = new Map();
  const sentToMain = [];
  const fakeMainWc = {
    id: 1,
    isDestroyed: () => false,
    mainFrame: { id: 1 },
    send(ch, payload) { sentToMain.push([ch, payload]); },
    getZoomFactor: () => 1,
  };
  const fakeMainWin = {
    webContents: fakeMainWc,
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
  };
  const createdAuxBws = [];
  class FakeAuxBW {
    constructor(opts) {
      this._bounds = { x: opts.x || 100, y: opts.y || 100, width: opts.width || 900, height: opts.height || 640 };
      this._destroyed = false;
      this.webContents = {
        id: 100 + createdAuxBws.length,
        isDestroyed: () => this._destroyed,
        mainFrame: { id: 1 },
        setWindowOpenHandler() {},
        on() {},
        once() {},
        send() {},
        getURL: () => pathToFileURL(path.join(ROOT, "bridge", "aux-workspace-window.html")).href,
      };
      createdAuxBws.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return false; }
    setOpacity() {}
    setBounds(b) { this._bounds = b; }
    getBounds() { return this._bounds; }
    getContentBounds() { return this._bounds; }
    show() {}
    showInactive() {}
    focus() {}
    on() {}
    once() {}
    removeAllListeners() {}
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    destroy() { this._destroyed = true; }
  }

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    platform: "win32",
    appRoot: ROOT,
    BrowserWindow: FakeAuxBW,
    getMainWindow: () => fakeMainWin,
    screen: {
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
    },
    usePayloadScreenPoint: true,
    useStaticAuxShell: true,
    isPointOccludedByExternalApp: () => false,
    dragPreview: {
      warm() {},
      show() { return true; },
      move() { return true; },
      hide() { return true; },
      destroy() {},
      isVisible: () => false,
      getCurrentDragId: () => "",
      getCurrentMode: () => "none",
    },
  });
  mgr.registerIpcHandlers({ handle: (ch, fn) => ipcHandlers.set(ch, fn), on() {} });

  const mainEv = { sender: fakeMainWc, senderFrame: fakeMainWc.mainFrame };
  const auxApi = {
    ptrDragStart: async (p) => ipcHandlers.get("aux:ptr-drag-start")(mainEv, p),
    ptrDragMove: async (p) => ipcHandlers.get("aux:ptr-drag-move")(mainEv, p),
    ptrDragEnd: async (p) => ipcHandlers.get("aux:ptr-drag-end")(mainEv, p),
    ptrDragCancel: async (dragId, reason) => ipcHandlers.get("aux:ptr-drag-cancel")(mainEv, { dragId, reason }),
    updateDropSurfaces: async (p) => ipcHandlers.get("aux:update-drop-surfaces")(mainEv, p),
  };

  // Publish main chat area on right half (x=600..1180, y=50..780)
  await auxApi.updateDropSurfaces({
    tabStripRect: { x: 20, y: 10, width: 500, height: 36 },
    chatArea: { conversationId: "conv-1", canAcceptRef: true, docVisible: true, rect: { x: 600, y: 50, width: 580, height: 730 } },
  });

  // Real JSDOM with mounted CoCoder `.cocoder-view` + dirty unsaved CM6 editor, FlowTask editable input, and tabs
  const { win, doc } = makeDomTabHarness(`
    <div id="cocoder-shell">
      <div class="cowriter-doc-tabs-track">
        <div id="tab-a" class="cowriter-doc-tab-segment" data-cocoder-tab="dev-1:/dirty.js">
          <button id="tab-a-main" type="button" class="cowriter-doc-tab-segment-main" role="tab">dirty.js</button>
          <button id="tab-a-close" type="button" class="cowriter-doc-tab-segment-dismiss">x</button>
        </div>
        <div id="tab-b" class="cowriter-doc-tab-segment" data-cocoder-tab="dev-1:/other.js">
          <button id="tab-b-main" type="button" class="cowriter-doc-tab-segment-main" role="tab">other.js</button>
          <button id="tab-b-close" type="button" class="cowriter-doc-tab-segment-dismiss">x</button>
        </div>
      </div>
      <div class="cocoder-view" data-cocoder-file-key="dev-1:/dirty.js">
        <div class="cocoder-view-breadcrumb" title="/dirty.js"><span class="cocoder-view-crumb--device" title="执行端：Dev1">Dev1</span></div>
        <span class="cocoder-save-indi--dirty"></span>
        <div id="cm-host"></div>
      </div>
    </div>
    <div id="flowtask-pane">
      <textarea id="ft-edit" class="et-edit">editing task title</textarea>
    </div>
  `);
  const cocoderShell = doc.getElementById("cocoder-shell");
  const unsavedBuffer = "const unsaved = 'KEEP_ME_42';\n";
  // Mount a REAL CodeMirror 6 EditorView in JSDOM so EditorView.findFromDOM() extracts the real unsaved buffer!
  const savedGlobals = {
    document: globalThis.document,
    window: globalThis.window,
    Window: globalThis.Window,
    MutationObserver: globalThis.MutationObserver,
    Node: globalThis.Node,
    Element: globalThis.Element,
    HTMLElement: globalThis.HTMLElement,
    getComputedStyle: globalThis.getComputedStyle,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.Window = win.Window;
  globalThis.MutationObserver = win.MutationObserver;
  globalThis.Node = win.Node;
  globalThis.Element = win.Element;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.getComputedStyle = win.getComputedStyle.bind(win);
  win.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  win.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.requestAnimationFrame = win.requestAnimationFrame;
  globalThis.cancelAnimationFrame = win.cancelAnimationFrame;
  const cmView = new EditorView({ doc: unsavedBuffer, parent: doc.getElementById("cm-host") });
  const cmContentEl = cocoderShell.querySelector(".cm-content");
  let ctrlSDispatchedCount = 0;
  cmContentEl.addEventListener("keydown", (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && String(ev.key || "").toLowerCase() === "s") {
      ctrlSDispatchedCount += 1;
    }
  });

  async function runPointerDrag({ tabEl, targetEl, startX, startY, endX, endY, options }) {
    const blockedNotices = [];
    const dropBlockedResults = [];
    const ctrl = createCobrowserPointerTabDragController({
      getAuxApi: () => auxApi,
      onBlocked: (msg) => blockedNotices.push(msg),
      win,
    });
    const ok = ctrl.begin(
      { button: 0, pointerId: 11, clientX: startX, clientY: startY, target: targetEl || tabEl, currentTarget: tabEl },
      {
        captureEl: tabEl,
        getSourceTabStripRect: () => ({ x: 20, y: 10, width: 500, height: 36 }),
        getSourceContainerRect: () => ({ x: 0, y: 0, width: 560, height: 780 }),
        onDropBlocked: (res) => dropBlockedResults.push(res),
        ...options,
      },
    );
    assert.equal(ok, true, "pointer drag must begin");
    const fire = (type, x, y, buttons) => {
      const ev = new win.Event(type);
      Object.defineProperties(ev, {
        pointerId: { value: 11 },
        buttons: { value: buttons },
        clientX: { value: x },
        clientY: { value: y },
        screenX: { value: x },
        screenY: { value: y },
      });
      win.dispatchEvent(ev);
    };
    fire("pointermove", startX + 20, startY + 20, 1);
    await new Promise((r) => setTimeout(r, 15));
    fire("pointermove", endX, endY, 1);
    await new Promise((r) => setTimeout(r, 15));
    fire("pointerup", endX, endY, 0);
    await new Promise((r) => setTimeout(r, 25));
    return { blockedNotices, dropBlockedResults };
  }

  const tabA = doc.getElementById("tab-a");
  const tabAMain = doc.getElementById("tab-a-main");
  const dirtyFile = { key: "dev-1:/dirty.js", kind: "file", deviceId: "dev-1", path: "/dirty.js", name: "dirty.js" };

  // Build payload using exact production CoCoder logic (NO eager checkCocoderCloseSafety at drag start!)
  const makeDirtySafeModeFalsePayload = () => {
    const ext = extractCocoderDomHandoff(cocoderShell, { safeMode: false, offline: false, file: dirtyFile, deviceName: "Dev1" });
    assert.equal(ext.ok, true);
    assert.equal(ext.dirty, true);
    return {
      kind: "cocoder",
      itemId: dirtyFile.key,
      ownerConversationId: "conv-1",
      title: dirtyFile.name,
      url: "",
      meta: { fileKind: "file", deviceId: "dev-1", path: "/dirty.js", name: "dirty.js", dirty: true, safeMode: false },
      handoffState: null,
      canLosslessTransfer: false,
      blockedCode: "cocoder_autosave_pending",
      blockedReason: "文件有尚未落盘的自动保存改动，请等待约 1 秒保存完成或开启保护模式后再拖出，以避免双窗并发写盘冲突。",
      refDescriptor: { kind: "local_file_full", deviceId: "dev-1", path: "/dirty.js", name: "dirty.js" },
    };
  };

  // (1) Dirty safeMode=false CoCoder in-strip reorder -> ZERO Ctrl+S, ZERO blocked notice, reorder commits!
  let reordered = null;
  const rReorder = await runPointerDrag({
    tabEl: tabA,
    targetEl: tabAMain,
    startX: 120,
    startY: 24,
    endX: 280,
    endY: 24,
    options: {
      buildStartPayload: makeDirtySafeModeFalsePayload,
      computeReorderSlot: () => ({ index: 2, left: 260, toIndexAfterRemoval: 1 }),
      onReorderCommit: (slot) => { reordered = slot; },
    },
  });
  assert.equal(rReorder.blockedNotices.length, 0, "in-strip reorder must NOT show blocked notice");
  assert.equal(rReorder.dropBlockedResults.length, 0, "in-strip reorder must NOT trigger onDropBlocked save");
  assert.equal(ctrlSDispatchedCount, 0, "in-strip reorder must NEVER synthesize Ctrl+S");
  assert.equal(reordered?.index, 2, "in-strip reorder commits cleanly");

  // (2) Dirty safeMode=false CoCoder dragged into chat area -> ZERO Ctrl+S, ZERO blocked notice, commits local_file_full!
  sentToMain.length = 0;
  const rChat = await runPointerDrag({
    tabEl: tabA,
    targetEl: tabAMain,
    startX: 120,
    startY: 24,
    endX: 820,
    endY: 320,
    options: { buildStartPayload: makeDirtySafeModeFalsePayload },
  });
  assert.equal(rChat.blockedNotices.length, 0, "chat ref drop must NOT show blocked notice");
  assert.equal(rChat.dropBlockedResults.length, 0, "chat ref drop must NOT trigger onDropBlocked save");
  assert.equal(ctrlSDispatchedCount, 0, "chat ref drop must NEVER synthesize Ctrl+S");
  const chatCommit = sentToMain.find(([ch]) => ch === "aux:ptr-drag-commit-chat-ref");
  assert.ok(chatCommit, "chat ref commit IPC sent");
  assert.equal(chatCommit[1].refDescriptor.kind, "local_file_full");

  // (3) Dirty safeMode=false CoCoder dragged OUTSIDE onto desktop -> REAL onBlocked fires + onDropBlocked triggers save ONLY here!
  const auxBeforeBlocked = createdAuxBws.length;
  const rDirtyOut = await runPointerDrag({
    tabEl: tabA,
    targetEl: tabAMain,
    startX: 120,
    startY: 24,
    endX: 1320,
    endY: 420,
    options: { buildStartPayload: makeDirtySafeModeFalsePayload },
  });
  assert.equal(createdAuxBws.length, auxBeforeBlocked, "blocked dirty file must NOT create aux window");
  assert.equal(rDirtyOut.blockedNotices.length, 1, "onBlocked MUST fire on blocked tear-off release");
  assert.match(rDirtyOut.blockedNotices[0], /自动保存改动/);
  assert.equal(rDirtyOut.dropBlockedResults[0]?.reason, "cocoder_autosave_pending");

  // (4) FlowDoc draft, FlowDoc webpage, CoCoder offline dirty, CoCoder git special tab, FlowTask editing, CoBrowser newtab -> ALL fire onBlocked!
  const flowDocWebpageExt = extractCowriterDocHandoff("doc-web-1", "conv-1", cocoderShell, { docKind: "webpage", title: "Embed" });
  assert.equal(flowDocWebpageExt.ok, false);
  const flowTaskPane = doc.getElementById("flowtask-pane");
  const ftTextarea = doc.getElementById("ft-edit");
  ftTextarea.focus();
  // Snapshot synchronously on pointerdown BEFORE blur!
  const ftAtDown = extractFlowtaskHandoff(flowTaskPane, { projectId: "proj-edit", title: "Editing Proj" });
  assert.equal(ftAtDown.ok, false);
  ftTextarea.blur(); // simulate browser blurring canvas input on tab button pointerdown

  const blockedCases = [
    {
      name: "flowdoc_draft",
      payload: {
        kind: "cowriter", itemId: "cowriter-create-draft:1", ownerConversationId: "conv-1", title: "Draft",
        canLosslessTransfer: false, blockedReason: "AI 正在流式创建中的文档草稿暂不支持跨窗迁移，待文档落库完成后可拖出。",
      },
      match: /流式创建中的文档草稿/,
    },
    {
      name: "flowdoc_webpage",
      payload: {
        kind: "cowriter", itemId: "doc-web-1", ownerConversationId: "conv-1", title: "Embed", meta: { docKind: "webpage" },
        canLosslessTransfer: flowDocWebpageExt.ok, blockedReason: flowDocWebpageExt.userMessage,
      },
      match: /内嵌网页类型/,
    },
    {
      name: "cocoder_offline_dirty",
      payload: (() => {
        const ext = extractCocoderDomHandoff(cocoderShell, { safeMode: true, offline: true, file: dirtyFile, deviceName: "Dev1" });
        return {
          kind: "cocoder", itemId: dirtyFile.key, ownerConversationId: "conv-1", title: dirtyFile.name,
          meta: { fileKind: "file", offlineDirty: true }, canLosslessTransfer: ext.ok, blockedReason: ext.userMessage,
        };
      })(),
      match: /离线/,
    },
    {
      name: "cocoder_special_git",
      payload: {
        kind: "cocoder", itemId: "git:dev-1:/repo", ownerConversationId: "conv-1", title: "Git",
        meta: { fileKind: "git" }, canLosslessTransfer: false,
        blockedReason: "CoCoder 终端/Git/磁盘透镜/性能监控标签暂不支持跨窗迁移，已阻止拖出。",
      },
      match: /终端\/Git/,
    },
    {
      name: "flowtask_editing_blurred_after_down",
      payload: {
        kind: "coplanner", itemId: "proj-edit", ownerConversationId: "conv-1", title: "Editing Proj",
        meta: { projectId: "proj-edit", editing: true }, canLosslessTransfer: ftAtDown.ok, blockedReason: ftAtDown.userMessage,
      },
      match: /正在输入的内容|正在编辑/,
    },
    {
      name: "cobrowser_newtab",
      payload: {
        kind: "cobrowser", itemId: "w-newtab", ownerConversationId: "conv-1", title: "新标签页", url: "flops://newtab",
        canLosslessTransfer: false, blockedReason: "空白默认新标签页没有需要保留的网页状态，请先打开目标网址后再拖出。",
      },
      match: /空白默认新标签页/,
    },
  ];
  for (const c of blockedCases) {
    const res = await runPointerDrag({
      tabEl: tabA,
      targetEl: tabAMain,
      startX: 120,
      startY: 24,
      endX: 1320,
      endY: 420,
      options: { buildStartPayload: () => c.payload },
    });
    assert.equal(res.blockedNotices.length, 1, `${c.name}: onBlocked must fire once`);
    assert.match(res.blockedNotices[0], c.match, `${c.name}: notice matches expected reason`);
  }
  assert.equal(createdAuxBws.length, auxBeforeBlocked, "no aux windows created for any blocked case");

  // (5) CoCoder safeMode=true dirty file -> migrates cleanly AND preserves unsaved content in handoff!
  const safeExt = extractCocoderDomHandoff(cocoderShell, { safeMode: true, offline: false, file: dirtyFile, deviceName: "Dev1" });
  assert.equal(safeExt.ok, true);
  assert.equal(safeExt.handoff.content, unsavedBuffer);
  const rSafeOut = await runPointerDrag({
    tabEl: tabA,
    targetEl: tabAMain,
    startX: 120,
    startY: 24,
    endX: 1320,
    endY: 420,
    options: {
      buildStartPayload: () => ({
        kind: "cocoder",
        itemId: dirtyFile.key,
        ownerConversationId: "conv-1",
        title: dirtyFile.name,
        url: "",
        meta: { fileKind: "file", deviceId: "dev-1", path: "/dirty.js", name: "dirty.js", safeMode: true, dirty: true },
        handoffState: safeExt.handoff,
        canLosslessTransfer: true,
      }),
    },
  });
  assert.equal(rSafeOut.blockedNotices.length, 0);
  assert.equal(createdAuxBws.length, auxBeforeBlocked + 1, "safeMode=true dirty file migrates into aux window");
  const placed = mgr.getGlobalSnapshot().placements["cocoder:conv-1::dev-1:/dirty.js"];
  assert.ok(placed, "cocoder placement created");
  const auxBw = createdAuxBws[createdAuxBws.length - 1];
  const consumed = ipcHandlers.get("aux:consume-item-handoff")(
    { sender: auxBw.webContents, senderFrame: auxBw.webContents.mainFrame },
    { itemKey: "cocoder:conv-1::dev-1:/dirty.js" },
  );
  assert.equal(consumed.ok, true);
  assert.equal(consumed.handoff?.content, unsavedBuffer, "unsaved CodeMirror content preserved losslessly across tear-off");

  // (6) P2-2: CoCoder click suppression within 200ms suppresses ONLY dragged tab's main body, NEVER close × or sibling tab!
  const suppressor = createTabDragClickSuppressor({ cooldownMs: 200 });
  let suppressedKey = "dev-1:/dirty.js";
  suppressor.markDragStart();
  suppressor.markDragEnd();
  const runWrapperClickCapture = (target) => {
    let prevented = false;
    let stopped = false;
    const ev = {
      target,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    };
    const tabEl = ev.target?.closest?.("[data-cocoder-tab]");
    if (tabEl && !ev.target?.closest?.(".cowriter-doc-tab-segment-dismiss")) {
      const key = String(tabEl.getAttribute("data-cocoder-tab") || "").trim();
      if (key && key === suppressedKey && suppressor.isSuppressed()) {
        ev.preventDefault();
        ev.stopPropagation();
      }
    }
    return { prevented, stopped };
  };
  assert.equal(runWrapperClickCapture(doc.getElementById("tab-a-main")).prevented, true, "dragged tab main body click suppressed");
  assert.equal(runWrapperClickCapture(doc.getElementById("tab-a-close")).prevented, false, "dragged tab close × click MUST NOT be swallowed");
  assert.equal(runWrapperClickCapture(doc.getElementById("tab-b-main")).prevented, false, "sibling tab click MUST NOT be swallowed");
  assert.equal(runWrapperClickCapture(doc.getElementById("tab-b-close")).prevented, false, "sibling tab close × click MUST NOT be swallowed");

  cmView.destroy();
  Object.assign(globalThis, savedGlobals);
  mgr.destroyAll();
});

test("CoCoder/FlowDoc/FlowTask tab click capture targets inner <button role='tab'> while keeping outer <div> geometry, and effectiveCocoderActiveGitTab/LensTab drive fallback views", () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="seg" class="cowriter-doc-tab-segment cocoder-file-tab" data-cocoder-tab="git:dev-1:/repo">
      <button id="main-btn" type="button" class="cowriter-doc-tab-segment-main" role="tab">
        <span id="label">repo</span>
      </button>
      <button id="close-btn" type="button" class="cowriter-doc-tab-segment-dismiss">×</button>
    </div>
    <div id="browser-tab" class="browser-tab"><span id="bt-label">Web</span></div>
  </body></html>`);
  const { window: win } = dom;
  const { document: doc } = win;
  const seg = doc.getElementById("seg");
  const mainBtn = doc.getElementById("main-btn");
  const label = doc.getElementById("label");
  const browserTab = doc.getElementById("browser-tab");
  const btLabel = doc.getElementById("bt-label");

  const capturedOn = [];
  for (const el of [seg, mainBtn, browserTab]) {
    el.getBoundingClientRect = () => ({ left: 20, top: 8, width: 140, height: 28, right: 160, bottom: 36 });
    el.setPointerCapture = (id) => capturedOn.push({ id: el.id, pointerId: id });
    el.hasPointerCapture = () => true;
    el.releasePointerCapture = () => {};
  }

  const ctrl = createCobrowserPointerTabDragController({
    getAuxApi: () => ({ ptrDragStart: async () => ({ ok: true, dragId: "d1" }), ptrDragMove: async () => ({ ok: true }), ptrDragEnd: async () => ({ ok: true }) }),
    win,
  });

  // 1. Clicking inside <button class="cowriter-doc-tab-segment-main" role="tab"> captures on mainBtn (NOT parent seg!)
  const okSeg = ctrl.begin(
    { button: 0, pointerId: 11, clientX: 60, clientY: 18, screenX: 60, screenY: 18, target: label, currentTarget: seg },
    { captureEl: seg, buildStartPayload: () => ({ kind: "cocoder", itemId: "git:dev-1:/repo", ownerConversationId: "c1" }) },
  );
  assert.equal(okSeg, true);
  assert.deepEqual(capturedOn, [{ id: "main-btn", pointerId: 11 }], "pointer capture MUST land on inner primary <button>, never parent <div>");
  ctrl.cancel("done");

  // 2. Clicking inside CoBrowser <div class="browser-tab"> still captures on browser-tab itself
  capturedOn.length = 0;
  const okBt = ctrl.begin(
    { button: 0, pointerId: 12, clientX: 60, clientY: 18, screenX: 60, screenY: 18, target: btLabel, currentTarget: browserTab },
    { captureEl: browserTab, buildStartPayload: () => ({ kind: "cobrowser", itemId: "w-1", ownerConversationId: "c1" }) },
  );
  assert.equal(okBt, true);
  assert.deepEqual(capturedOn, [{ id: "browser-tab", pointerId: 12 }], "CoBrowser tab continues immediate capture on <div.browser-tab>");
  ctrl.cancel("done");

  // 3. Verify ChatConversationPanel.jsx derives effectiveCocoderActiveGitTab & effectiveCocoderActiveLensTab
  //    from effectiveCocoderActiveFileKey and passes them to BOTH leftPaneWidthBucket and MemoCocoderPane!
  const chatSrc = fs.readFileSync(path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"), "utf8");
  assert.match(chatSrc, /const effectiveCocoderActiveGitTab = useMemo\(/);
  assert.match(chatSrc, /const effectiveCocoderActiveLensTab = useMemo\(/);
  assert.match(chatSrc, /gitView=\{isActive \? effectiveCocoderActiveGitTab : null\}/);
  assert.match(chatSrc, /lensView=\{isActive \? effectiveCocoderActiveLensTab : null\}/);
  assert.match(chatSrc, /cocoderActiveGitTab:\s*effectiveCocoderActiveGitTab/);
  assert.match(chatSrc, /cocoderActiveLensTab:\s*effectiveCocoderActiveLensTab/);
});
