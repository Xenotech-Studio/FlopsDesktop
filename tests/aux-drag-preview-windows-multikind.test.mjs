import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { createCobrowserPointerTabDragController } from "../src/lib/cobrowserPointerTabDrag.mjs";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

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
  assert.equal(captured.get(tab), 4, "pointer capture must attach to captureEl (tab), not outer wrapper");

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
});
