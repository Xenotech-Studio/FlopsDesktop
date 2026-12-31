import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  POINTER_DRAG_START_THRESHOLD_PX,
  createCobrowserPointerTabDragController,
  getUntransformedTabRect,
} from "../src/lib/cobrowserPointerTabDrag.mjs";
import {
  registerChatDropSurface,
  getChatDropSurface,
  dispatchPointerChatRefDrop,
  publishMainChatDropSurface,
  isChatSurfaceDomBlocked,
  observeChatDropBlockingOverlays,
} from "../src/lib/chatDropSurfaceRegistry.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");
const babel = require("@babel/core");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { act } = require("react");

const {
  DRAG_PHASES,
  PREVIEW_MODES,
  PREVIEW_OPACITY,
  HANDOFF_OPACITY_DURATION_MS,
  HANDOFF_WARMUP_OPACITY,
  DRAG_START_DISTANCE_PX,
  CHIP_MIN_WIDTH,
  CHIP_DEFAULT_MIN_WIDTH,
  CHIP_DEFAULT_MAX_WIDTH,
  CHIP_MAX_WIDTH,
  CHIP_MIN_HEIGHT,
  CHIP_HEIGHT,
  CHIP_MAX_HEIGHT,
  TAB_STRIP_DETACH_PAD_Y,
  TAB_STRIP_DETACH_PAD_X,
  TAB_STRIP_REATTACH_PAD_Y,
  TAB_STRIP_REATTACH_PAD_X,
  clientRectToScreenRect,
  resolveDraggedTabChipMetrics,
  computeWindowPreviewLayout,
  computePreviewBounds,
  computeChipPreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
  computeHandoffOpacitySteps,
  computeHandoffTabSlideDelta,
} = require("../main/auxDragStateModel.js");

const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const { createAuxDragPreviewController, PREVIEW_STAGE_PAD } = require("../main/auxDragPreview.js");
const { createAuxWindowOcclusionChecker, extractNativeWindowId } = require("../main/auxWindowOcclusion.js");

function makeFakeWindow() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
}

function makeFakeTabElement(rect = { left: 100, top: 20, width: 140, height: 30 }) {
  const listeners = new Map();
  const captured = new Set();
  return {
    captured,
    getBoundingClientRect: () => rect,
    setPointerCapture(id) {
      captured.add(id);
    },
    hasPointerCapture(id) {
      return captured.has(id);
    },
    releasePointerCapture(id) {
      captured.delete(id);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of [...(listeners.get(type) || [])]) fn(event);
    },
  };
}

test("auxDragStateModel: hysteresis, zoom scaling, and aux->main reclaim fallback when main CoBrowser is closed", () => {
  const strip = { x: 100, y: 50, width: 420, height: 34 };
  const topMain = { windowId: "main", kind: "main" };

  // ZoomFactor 1.25 DIP scaling
  const scaled = clientRectToScreenRect({ x: 40, y: 20, width: 1200, height: 800 }, { x: 100, y: 40, width: 400, height: 200 }, 1.25);
  assert.deepEqual(scaled, { x: 165, y: 70, width: 500, height: 250 });

  // Detach & reattach hysteresis
  const stillInStrip = resolvePointerDragTarget({
    screenPoint: { x: 220, y: strip.y + strip.height + TAB_STRIP_DETACH_PAD_Y - 2 },
    prevPhase: DRAG_PHASES.TAB_STRIP,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
  });
  assert.equal(stillInStrip.phase, DRAG_PHASES.TAB_STRIP);

  const detached = resolvePointerDragTarget({
    screenPoint: { x: 220, y: strip.y + strip.height + TAB_STRIP_DETACH_PAD_Y + 4 },
    prevPhase: DRAG_PHASES.TAB_STRIP,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
  });
  assert.equal(detached.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(detached.showPreview, true);

  const hysteresisHold = resolvePointerDragTarget({
    screenPoint: { x: 220, y: strip.y + strip.height + TAB_STRIP_REATTACH_PAD_Y + 4 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
  });
  assert.equal(hysteresisHold.phase, DRAG_PHASES.DETACHED_PREVIEW);

  // Aux -> Main reclaim fallback when main CoBrowser is CLOSED (`targetTabStrips` has NO "main" entry!)
  const mainWindowRect = { x: 0, y: 0, width: 1200, height: 800 };
  const mainChatArea = {
    conversationId: "conv-A",
    canAcceptRef: true,
    rect: { x: 520, y: 56, width: 680, height: 744 },
  };
  // Over main top chrome strip -> reclaims cleanly to main without any full-window overlay!
  const reclaimTop = resolvePointerDragTarget({
    screenPoint: { x: 600, y: 24 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "aux-1",
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
    mainChatArea,
    mainWindowRect,
    targetTabStrips: new Map(),
  });
  assert.equal(reclaimTop.phase, DRAG_PHASES.TARGET_TAB_STRIP);
  assert.equal(reclaimTop.targetWindowId, "main");
  assert.equal(reclaimTop.reclaimFallback, true);
  assert.equal(reclaimTop.showPreview, false);

  // Over left workspace column (e.g. CoWriter open, CoBrowser closed) -> reclaims cleanly to main!
  const reclaimLeft = resolvePointerDragTarget({
    screenPoint: { x: 260, y: 300 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "aux-1",
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
    mainChatArea,
    mainWindowRect,
    targetTabStrips: new Map(),
  });
  assert.equal(reclaimLeft.phase, DRAG_PHASES.TARGET_TAB_STRIP);
  assert.equal(reclaimLeft.targetWindowId, "main");

  // Over chat content area -> still inserts reference (NOT reclaim!)
  const auxOverChat = resolvePointerDragTarget({
    screenPoint: { x: 760, y: 240 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "aux-1",
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
    mainChatArea,
    mainWindowRect,
    targetTabStrips: new Map(),
  });
  assert.equal(auxOverChat.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(auxOverChat.targetConversationId, "conv-A");
});

test("P1-1: fast drag pointerup BEFORE ptrDragStart resolves MUST call ptrDragEnd (never cancel!)", async () => {
  const win = makeFakeWindow();
  const tabEl = makeFakeTabElement();
  const calls = [];
  let resolveStart = null;

  const auxApi = {
    ptrDragStart: (p) => {
      calls.push(["start", p]);
      return new Promise((r) => { resolveStart = r; });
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
  ctrl.begin(
    { button: 0, pointerId: 7, clientX: 120, clientY: 30, currentTarget: tabEl, target: tabEl },
    {
      getSourceTabStripRect: () => ({ x: 50, y: 10, width: 400, height: 34 }),
      buildStartPayload: () => ({ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-1" }),
    },
  );
  // Pointer capture MUST happen immediately on pointerdown (before 5px threshold!)
  assert.equal(tabEl.hasPointerCapture(7), true, "captures pointer immediately on pointerdown");

  // Move >5px to initiate ptrDragStart, then release pointerup BEFORE ptrDragStart IPC resolves!
  win.dispatch("pointermove", { pointerId: 7, buttons: 1, clientX: 200, clientY: 180, screenX: 200, screenY: 180 });
  win.dispatch("pointerup", { pointerId: 7, buttons: 0, clientX: 200, clientY: 180, screenX: 200, screenY: 180 });
  assert.equal(tabEl.hasPointerCapture(7), false, "releases capture on pointerup");

  // Now ptrDragStart IPC returns late:
  resolveStart({ ok: true, dragId: "ptr-fast-1", eligible: true, phase: "tab-strip" });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(calls.filter(([k]) => k === "cancel").length, 0, "must NOT cancel on normal fast pointerup");
  assert.equal(calls.filter(([k]) => k === "end").length, 1, "must settle via ptrDragEnd");
  assert.equal(calls.find(([k]) => k === "end")[1].dragId, "ptr-fast-1");
});

test("P1-1: lostpointercapture, (buttons & 1)===0, final-frame reorder flush, and main cancelFromMain", async () => {
  const win = makeFakeWindow();
  const tabEl = makeFakeTabElement();
  const calls = [];
  let movePhase = "detached-preview";
  let reorderSlot = null;

  const auxApi = {
    ptrDragStart: async () => ({ ok: true, dragId: "ptr-2", eligible: true, phase: "tab-strip" }),
    ptrDragMove: async () => ({ ok: true, phase: movePhase }),
    ptrDragEnd: async (p) => {
      calls.push(["end", p]);
      return { ok: true, action: p.hasSourceReorderSlot ? "commit-source-reorder" : "cancel" };
    },
    ptrDragCancel: async (id, reason) => {
      calls.push(["cancel", id, reason]);
      return { ok: true };
    },
  };

  const ctrl = createCobrowserPointerTabDragController({ getAuxApi: () => auxApi, win });

  // (a) Rapid drag-out -> drag-back -> release flushes final reorder slot even when async phase lagged!
  let committed = null;
  ctrl.begin(
    { button: 0, pointerId: 10, clientX: 120, clientY: 28, currentTarget: tabEl, target: tabEl },
    {
      getSourceTabStripRect: () => ({ x: 50, y: 10, width: 400, height: 34 }),
      computeReorderSlot: (cx) => (cx > 200 ? { index: 2, left: 260, toIndexAfterRemoval: 1 } : null),
      onReorderCommit: (s) => { committed = s; },
    },
  );
  // Drag outside strip (async phase becomes detached-preview)
  win.dispatch("pointermove", { pointerId: 10, buttons: 1, clientX: 160, clientY: 200, screenX: 160, screenY: 200 });
  await new Promise((r) => setTimeout(r, 10));
  // Rapidly release back INSIDE tab strip at x=260, y=28 without waiting for another move roundtrip!
  win.dispatch("pointerup", { pointerId: 10, buttons: 0, clientX: 260, clientY: 28, screenX: 260, screenY: 28 });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(committed?.index, 2, "final-frame reorder recomputed cleanly on pointerup");

  // (b) lostpointercapture cancels cleanly
  calls.length = 0;
  ctrl.begin(
    { button: 0, pointerId: 11, clientX: 120, clientY: 28, currentTarget: tabEl, target: tabEl },
    {},
  );
  win.dispatch("pointermove", { pointerId: 11, buttons: 1, clientX: 180, clientY: 160, screenX: 180, screenY: 160 });
  await new Promise((r) => setTimeout(r, 10));
  tabEl.dispatch("lostpointercapture", {});
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some((c) => c[0] === "cancel" && c[2] === "lost-pointer-capture"));

  // (c) (buttons & 1) === 0 recovers stuck drag immediately
  calls.length = 0;
  ctrl.begin(
    { button: 0, pointerId: 12, clientX: 120, clientY: 28, currentTarget: tabEl, target: tabEl },
    {},
  );
  win.dispatch("pointermove", { pointerId: 12, buttons: 1, clientX: 180, clientY: 160, screenX: 180, screenY: 160 });
  await new Promise((r) => setTimeout(r, 10));
  win.dispatch("pointermove", { pointerId: 12, buttons: 0, clientX: 190, clientY: 165, screenX: 190, screenY: 165 });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some((c) => c[0] === "cancel" && c[2] === "button-released-outside"));

  // (d) cancelFromMain cleans up local listeners without echoing ptrDragCancel back
  calls.length = 0;
  ctrl.begin(
    { button: 0, pointerId: 13, clientX: 120, clientY: 28, currentTarget: tabEl, target: tabEl },
    {},
  );
  win.dispatch("pointermove", { pointerId: 13, buttons: 1, clientX: 180, clientY: 160, screenX: 180, screenY: 160 });
  await new Promise((r) => setTimeout(r, 10));
  ctrl.cancelFromMain("ptr-2", "escape-global");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(ctrl.isActive(), false);
  assert.equal(win.listenerCount("pointermove"), 0);
  assert.equal(calls.filter(([k]) => k === "cancel").length, 0);
  assert.equal(reorderSlot, null);
});

test("P1-2: session-isolated preview eliminates 240ms cross-drag screenshot leak and rejects stale snapshots", async () => {
  const sentMessages = [];
  let finishLoadCb = null;
  class MockPreviewBW {
    constructor() {
      this._destroyed = false;
      this._bounds = { x: 0, y: 0, width: 900, height: 600 };
      this.webContents = {
        setWindowOpenHandler() {},
        on() {},
        once(ev, fn) { if (ev === "did-finish-load") finishLoadCb = fn; },
        send(ch, data) { sentMessages.push([ch, data]); },
      };
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setOpacity() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this._bounds = b; }
    getBounds() { return this._bounds; }
    showInactive() {}
    hide() {}
    destroy() { this._destroyed = true; }
    on() {}
    loadFile() { return Promise.resolve(); }
  }

  const ctrl = createAuxDragPreviewController({
    BrowserWindow: MockPreviewBW,
    appRoot: ROOT,
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 2 }), getDisplayMatching: () => ({ scaleFactor: 2 }) },
  });

  // Drag A shows with real JPEG snapshot
  ctrl.show({ dragId: "drag-A", title: "Page A", url: "https://a.test", snapshotDataUrl: "data:image/jpeg;base64,AAA", bounds: { x: 100, y: 100, width: 600, height: 400 } });
  finishLoadCb();

  // Drag A completes tear-off with 240ms deferred hide
  ctrl.hide({ clearImage: true, deferMs: 240, expectedDragId: "drag-A" });

  // Within 240ms, Drag B immediately starts WITHOUT snapshot ready yet (`snapshotDataUrl: undefined`)
  ctrl.show({ dragId: "drag-B", title: "Page B", url: "https://b.test", snapshotDataUrl: undefined, bounds: { x: 140, y: 140, width: 600, height: 400 } });

  // The update sent for drag-B MUST include dragId="drag-B" and snapshotDataUrl=null so Page A's image is wiped immediately!
  const dragBUpdate = sentMessages.find(([ch, d]) => ch === "aux-preview:update" && d?.dragId === "drag-B");
  assert.ok(dragBUpdate, "drag-B update sent");
  assert.equal(dragBUpdate[1].snapshotDataUrl, null, "new session forces snapshotDataUrl=null to wipe prior image");

  // Late async snapshot from drag-A is rejected!
  const acceptedStale = ctrl.updateSnapshot("drag-A", "data:image/jpeg;base64,STALE_A");
  assert.equal(acceptedStale, false, "stale snapshot from drag-A must be rejected");

  // Wait past 240ms -> drag-A's deferred hide MUST NOT hide drag-B!
  await new Promise((r) => setTimeout(r, 270));
  assert.equal(ctrl.isVisible(), true, "drag-A's deferred hide timer must not hide drag-B");
  assert.equal(ctrl.getCurrentDragId(), "drag-B");
  ctrl.destroy();
});

test("P1-3: chatDropSurfaceRegistry fails closed (ZERO fallback to inactive panels!)", () => {
  const received = [];
  const offInactive = registerChatDropSurface("conv-hidden", {
    isActive: () => false,
    commitRefDrop: (ref) => { received.push(ref); return true; },
  });

  assert.equal(getChatDropSurface("conv-hidden"), null, "must NOT fall back to inactive panel");
  const ok = dispatchPointerChatRefDrop({
    targetConversationId: "conv-hidden",
    refDescriptor: { kind: "browser_tab_full", windowId: "dev:w1", url: "https://example.com", title: "Ex" },
  });
  assert.equal(ok, false, "dispatch refuses hidden/inactive conversation");
  assert.equal(received.length, 0);
  offInactive();

  // Active surface owner guard preserved
  const published = [];
  const fakeAux = { updateDropSurfaces: async (p) => published.push(p) };
  const ownerA = {};
  const ownerB = {};
  publishMainChatDropSurface(fakeAux, ownerA, { conversationId: "conv-A", canAcceptRef: true, rect: { x: 1, y: 1, width: 100, height: 100 } });
  publishMainChatDropSurface(fakeAux, ownerB, { conversationId: "conv-B", canAcceptRef: true, rect: { x: 1, y: 1, width: 100, height: 100 } });
  publishMainChatDropSurface(fakeAux, ownerA, null);
  assert.equal(published.length, 2);
});

test("P1-2 / P1-3 / P2-5 / P2-6 / P2-7: IPC security, production fail-closed cursor, zoom, occlusion, lock-screen/account reset & atomic rollback", () => {
  const sentMain = [];
  const sentAux = [];
  const powerListeners = new Map();
  const mainListeners = new Map();
  let previewVisible = false;
  const mockPreview = {
    warm() {},
    show() { previewVisible = true; return true; },
    updateSnapshot() { return true; },
    move() { return true; },
    hide() { previewVisible = false; return true; },
    destroy() { previewVisible = false; },
    isVisible: () => previewVisible,
    isPreviewWindow: () => false,
    getCurrentDragId: () => "",
  };

  let mainZoom = 1.25;
  let mainOccludedByThirdParty = false;
  let throwOnCreateAux = false;
  let cursorPoint = { x: 700, y: 200 };
  let cursorShouldThrow = false;

  const mockMainWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on: (ev, fn) => {
      if (!mainListeners.has(ev)) mainListeners.set(ev, new Set());
      mainListeners.get(ev).add(fn);
    },
    webContents: {
      isDestroyed: () => false,
      getZoomFactor: () => mainZoom,
      on() {},
      send: (ch, data) => sentMain.push([ch, data]),
    },
  };

  class FakeAuxBW {
    constructor(opts) {
      if (throwOnCreateAux) throw new Error("simulated BrowserWindow creation failure");
      this._bounds = opts;
      this._destroyed = false;
      this.contentView = { children: [], removeChildView() {} };
      this.webContents = {
        isDestroyed: () => false,
        getURL: () => "http://localhost:4000/#aux-workspace",
        getZoomFactor: () => 1,
        setWindowOpenHandler() {},
        on() {},
        once() {},
        send: (ch, data) => sentAux.push([ch, data]),
      };
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return true; }
    isMinimized() { return false; }
    isFocused() { return false; }
    getBounds() { return this._bounds; }
    getContentBounds() { return this._bounds; }
    setBounds(b) { this._bounds = b; }
    on() {}
    once() {}
    removeAllListeners() {}
    show() {}
    showInactive() {}
    focus() {}
    destroy() { this._destroyed = true; }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
  }

  let liveSummaryMode = "normal";
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: FakeAuxBW,
    appRoot: ROOT,
    getMainWindow: () => mockMainWin,
    dragPreview: mockPreview,
    powerMonitor: {
      on(ev, fn) {
        if (!powerListeners.has(ev)) powerListeners.set(ev, new Set());
        powerListeners.get(ev).add(fn);
      },
    },
    getCursorScreenPoint: () => {
      if (cursorShouldThrow) throw new Error("cursor unavailable");
      return cursorPoint;
    },
    isPointOccludedByExternalApp: () => mainOccludedByThirdParty,
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({
        ok: true,
        summary: {
          id: wid,
          globalId: `localdev:${wid}`,
          ownerConversationId: "conv-owner",
          title: "Live Page",
          url: "https://example.test/page",
          live: true,
        },
      }),
      getAuxWindowSummary: (wid) => {
        if (liveSummaryMode === "null") return null;
        return {
          id: wid,
          globalId: `localdev:${wid}`,
          ownerConversationId: "conv-owner",
          title: "Live Page",
          url: "https://example.test/page",
          live: true,
        };
      },
      applyBounds: () => {},
    },
  });

  // 1. Zoom 1.25: CSS chat rect x=480..960 -> screen DIP x=600..1200!
  mgr.setDropSurfacesForTest({
    windowId: "main",
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: {
      conversationId: "conv-target",
      canAcceptRef: true,
      rect: { x: 480, y: 16, width: 480, height: 600 },
    },
  });
  cursorPoint = { x: 750, y: 200 }; // DIP x=750 -> CSS x=600 (inside chat rect 480..960)
  const dZoom = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-zoom",
    ownerConversationId: "conv-owner",
    title: "Zoom Page",
    url: "https://zoom.test",
  });
  const mvZoom = mgr.movePointerDrag("main", { dragId: dZoom.dragId, screenPoint: { x: 1, y: 1 } });
  assert.equal(mvZoom.phase, DRAG_PHASES.CHAT_REF, "uses authoritative OS cursor + 1.25x zoom scaling");
  const fb = sentMain.filter(([ch]) => ch === "aux:ptr-drag-feedback").pop();
  assert.equal(fb[1].clientPoint.x, 600, "clientPoint divided accurately by zoomFactor 1.25 (750 / 1.25 = 600)");
  assert.equal(fb[1].clientPoint.y, 160, "clientPoint y divided accurately by zoomFactor 1.25 (200 / 1.25 = 160)");

  // 2. Production fail-closed cursor: if getCursorScreenPoint throws, NEVER accept renderer payload!
  cursorShouldThrow = true;
  const mvFailClosed = mgr.movePointerDrag("main", { dragId: dZoom.dragId, screenPoint: { x: 9999, y: 9999 } });
  assert.equal(mvFailClosed.phase, DRAG_PHASES.CHAT_REF, "ignores untrusted payload.screenPoint when OS cursor fails");
  cursorShouldThrow = false;

  // 3. Third-party occlusion hook blocks chat-ref when main is covered by external app
  mainOccludedByThirdParty = true;
  const mvOccluded = mgr.movePointerDrag("main", { dragId: dZoom.dragId });
  assert.equal(mvOccluded.phase, DRAG_PHASES.CHAT_REF, "same-source main drag still resolves");
  // Now test cross-window aux -> occluded main:
  mgr.cancelPointerDrag(dZoom.dragId, "test");
  const detOk = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-zoom", ownerConversationId: "conv-owner" });
  assert.equal(detOk.ok, true);
  const dAuxOccl = mgr.startPointerDrag(detOk.auxWindowId, {
    kind: "cobrowser",
    itemId: "w-zoom",
    ownerConversationId: "conv-owner",
  });
  const mvAuxOccl = mgr.movePointerDrag(detOk.auxWindowId, { dragId: dAuxOccl.dragId });
  assert.equal(mvAuxOccl.phase, DRAG_PHASES.DETACHED_PREVIEW, "external app occlusion prevents silent write to occluded main chat");
  mainOccludedByThirdParty = false;

  // 4. PowerMonitor lock-screen cancels active drag & notifies source window!
  for (const fn of powerListeners.get("lock-screen") || []) fn();
  assert.equal(previewVisible, false);

  // 5. Aux caller CANNOT forge refDescriptor when liveSummary is null!
  liveSummaryMode = "null";
  const dForge = mgr.startPointerDrag(detOk.auxWindowId, {
    kind: "cobrowser",
    itemId: "w-zoom",
    ownerConversationId: "conv-owner",
    refDescriptor: { kind: "browser_tab_full", windowId: "forged:evil", url: "https://evil.test", title: "Forged" },
  });
  const mvForge = mgr.movePointerDrag(detOk.auxWindowId, { dragId: dForge.dragId });
  assert.notEqual(mvForge.phase, DRAG_PHASES.CHAT_REF, "aux cannot enter chat-ref with forged refDescriptor when liveSummary is null");
  mgr.cancelPointerDrag(dForge.dragId, "test");
  liveSummaryMode = "normal";

  // 6. Account scope change reclaims account aux windows & cancels drags
  const accReset = mgr.handleAccountScopeChanged({ authenticated: false, reason: "logout" });
  assert.equal(accReset.reclaimedCount, 1);
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, 0, "old-account aux window closed on logout");

  // 7. P2-6 Atomic rollback when createAuxBrowserWindow throws!
  throwOnCreateAux = true;
  const failedDetach = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-rollback", ownerConversationId: "conv-owner" });
  assert.equal(failedDetach.ok, false);
  assert.equal(failedDetach.reason, "create_aux_window_failed");
  assert.equal(mgr.getGlobalSnapshot().placements["cobrowser:w-rollback"], undefined, "state rolled back cleanly to main");
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, 0, "no orphaned empty aux record left behind");
  throwOnCreateAux = false;
  mgr.destroyAll();
});

test("P1-1: dedicated zero-hook OS occlusion (macOS window_hit_test.node <1ms, Windows zero-hook daemon, occlusion-unavailable protection, P3-1 late-move guard)", async () => {
  // 1. Production wiring: configuring AuxWorkspaceManager WITHOUT passing isPointOccludedByExternalApp
  //    MUST automatically wire the dedicated zero-hook OS occlusion checker!
  const prodMgr = createAuxWorkspaceManager();
  prodMgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: class {},
    screen: {
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    },
    getMainWindow: () => null,
    appRoot: ROOT,
  });
  assert.equal(prodMgr.hasProductionOcclusionChecker(), true, "production configure() wires dedicated zero-hook OS occlusion checker by default");
  prodMgr.destroyAll();

  // 2. Real macOS native addon smoke & latency check (dedicated window_hit_test.node, ZERO getStatus() / Computer Use!)
  if (process.platform === "darwin") {
    const realMacChecker = createAuxWindowOcclusionChecker({ appRoot: ROOT, platform: "darwin" });
    const fakeNonExistentTarget = { isDestroyed: () => false, getMediaSourceId: () => "window:999999999:0" };
    // Warm up once, then verify hot-path latency is well below a 16ms frame (no 52-64ms getStatus stall!)
    const warm = realMacChecker.evaluateOcclusion({ x: 300, y: 300 }, fakeNonExistentTarget, "main");
    assert.equal(warm.occluded, true, "real macOS window_hit_test.node never falsely claims a nonexistent window is on top");
    assert.equal(warm.authoritative, true, "real macOS window_hit_test.node returns authoritative CGWindowList result");
    const samples = [];
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const r = realMacChecker.evaluateOcclusion({ x: 300 + i * 20, y: 300 }, fakeNonExistentTarget, "main");
      samples.push(performance.now() - t0);
      assert.equal(r.authoritative, true);
    }
    const medianMs = [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    assert.ok(medianMs < 10, `dedicated macOS hitTestPoint hot-path median (${medianMs.toFixed(2)}ms) must be < 10ms`);
    realMacChecker.destroy();
  }

  // 3. macOS dedicated hitTestPoint semantics: exact coords, excludeWindowIds, layer>0 third-party floaters, session lock
  const ownPid = 4242;
  let macHitReply = { ok: true, valid: true, ambiguous: false, sessionLocked: false, onEmptyDesktop: false, pid: ownPid, windowId: 7001, layer: 0 };
  const macCalls = [];
  const macChecker = createAuxWindowOcclusionChecker({
    platform: "darwin",
    ownPid,
    getPreviewWindow: () => ({ isDestroyed: () => false, getMediaSourceId: () => "window:7099:0" }),
    macosAddonOverride: {
      hitTestPoint: (x, y, excludeIds) => {
        macCalls.push({ x, y, excludeIds });
        return macHitReply;
      },
    },
  });
  const targetMainBw = { isDestroyed: () => false, getMediaSourceId: () => "window:7001:0" };
  assert.equal(extractNativeWindowId(targetMainBw, "darwin"), 7001);
  assert.equal(macChecker.needsAsyncFinalEvaluation(), false, "macOS hitTestPoint is 100% synchronous (no async final wait)");
  assert.deepEqual(macChecker.evaluateOcclusion({ x: 321, y: 456 }, targetMainBw, "main"), {
    occluded: false,
    authoritative: true,
    reason: "macos_target_window_on_top",
  });
  assert.deepEqual(macCalls.at(-1), { x: 321, y: 456, excludeIds: [7099] }, "passes exact cursor coords + preview CGWindowNumber");

  // External app floating window (layer=3 Spotlight/PiP or layer=101 popup menu) -> authoritative occlusion!
  macHitReply = { ok: true, valid: true, ambiguous: false, sessionLocked: false, onEmptyDesktop: false, pid: 9999, windowId: 1234, layer: 3 };
  assert.deepEqual(macChecker.evaluateOcclusion({ x: 321, y: 456 }, targetMainBw, "main"), {
    occluded: true,
    authoritative: true,
    reason: "macos_external_app_on_top",
  });
  // Another own Flops window above target -> occluded
  macHitReply = { ok: true, valid: true, ambiguous: false, sessionLocked: false, onEmptyDesktop: false, pid: ownPid, windowId: 7002, layer: 0 };
  assert.equal(macChecker.evaluateOcclusion({ x: 321, y: 456 }, targetMainBw, "main").occluded, true);
  // Session locked -> authoritative occlusion
  macHitReply = { ok: true, valid: false, ambiguous: true, sessionLocked: true, onEmptyDesktop: false, pid: 0, windowId: 0, layer: 0 };
  assert.deepEqual(macChecker.evaluateOcclusion({ x: 321, y: 456 }, targetMainBw, "main"), {
    occluded: true,
    authoritative: true,
    reason: "macos_session_locked",
  });
  // Ambiguous error -> non-authoritative (unavailable)
  macHitReply = { ok: true, valid: false, ambiguous: true, sessionLocked: false, onEmptyDesktop: false, pid: 0, windowId: 0, layer: 0 };
  assert.deepEqual(macChecker.evaluateOcclusion({ x: 321, y: 456 }, targetMainBw, "main"), {
    occluded: true,
    authoritative: false,
    reason: "macos_hit_test_ambiguous",
  });
  macChecker.destroy();

  // 4. Windows dedicated zero-hook window-hit-test.exe --daemon protocol:
  //    (a) zorder-snapshot gives 0px flicker during rapid HiDPI cursor movement
  //    (b) cold-start exact hit-test-point honors 400ms cold budget (never silently drops first cross-window release!)
  //    (c) NEVER spawns computer-use.exe!
  const hwndBuf = Buffer.alloc(8);
  hwndBuf.writeBigUInt64LE(0x220044n, 0);
  const previewHwndBuf = Buffer.alloc(8);
  previewHwndBuf.writeBigUInt64LE(0x990011n, 0);
  const winTargetBw = { isDestroyed: () => false, getNativeWindowHandle: () => hwndBuf };
  const winPreviewBw = { isDestroyed: () => false, getNativeWindowHandle: () => previewHwndBuf };
  assert.equal(extractNativeWindowId(winTargetBw, "win32"), 0x220044);

  const spawnedPaths = [];
  const winCommandsReceived = [];
  let winReplyDelayMs = 110; // simulate cold helper startup > old 80ms timeout!
  let winExactReply = { ok: true, valid: true, ambiguous: false, onEmptyDesktop: false, pid: ownPid, windowId: 0x220044 };
  let winZOrderWindows = [
    // External app covers left half (phys x=0..300), Flops target covers right half (phys x=0..1500)
    { pid: 7777, windowId: 0x550000, x: 0, y: 0, width: 300, height: 900 },
    { pid: ownPid, windowId: 0x220044, x: 0, y: 0, width: 1500, height: 900 },
  ];
  const fakeSpawn = (exePath) => {
    spawnedPaths.push(exePath);
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.killed = false;
    proc.kill = () => { proc.killed = true; proc.emit("exit", 0); };
    proc.stdin.on("data", (chunk) => {
      const lines = String(chunk).split("\n").filter(Boolean);
      for (const line of lines) {
        const parts = line.split("\t");
        winCommandsReceived.push(parts);
        const [reqId, cmd] = parts;
        const delay = winReplyDelayMs;
        winReplyDelayMs = 0; // warm after first reply
        const respond = () => {
          if (proc.killed) return;
          if (cmd === "zorder-snapshot") {
            proc.stdout.write(`${JSON.stringify({ id: reqId, result: { ok: true, abiVersion: 1, windows: winZOrderWindows } })}\n`);
          } else if (cmd === "hit-test-point") {
            proc.stdout.write(`${JSON.stringify({ id: reqId, result: winExactReply })}\n`);
          } else if (cmd === "shutdown") {
            proc.emit("exit", 0);
          }
        };
        if (delay > 0) setTimeout(respond, delay);
        else respond();
      }
    });
    return proc;
  };
  const winChecker = createAuxWindowOcclusionChecker({
    platform: "win32",
    ownPid,
    screen: { dipToScreenPoint: (p) => ({ x: Math.round(p.x * 1.5), y: Math.round(p.y * 1.5) }) },
    getPreviewWindow: () => winPreviewBw,
    resolveWindowsHelper: () => ({ exists: true, path: "C:\\fake\\window-hit-test.exe" }),
    spawnImpl: fakeSpawn,
  });
  assert.equal(winChecker.needsAsyncFinalEvaluation(), true);
  // Cold start exact query with 110ms startup latency MUST succeed within 400ms cold budget!
  await winChecker.prepareFinalEvaluation({ x: 400, y: 100 });
  assert.equal(spawnedPaths[0], "C:\\fake\\window-hit-test.exe", "spawns dedicated zero-hook window-hit-test.exe (NEVER computer-use.exe)");
  const hitCmd = winCommandsReceived.find((c) => c[1] === "hit-test-point");
  assert.ok(hitCmd);
  assert.equal(hitCmd[2], "600", "DIP x=400 scaled by 1.5 -> physical 600");
  assert.equal(hitCmd[3], "150", "DIP y=100 scaled by 1.5 -> physical 150");
  assert.equal(hitCmd[4], String(0x990011), "passes preview HWND in excludeCsv");
  assert.equal(winChecker.evaluateOcclusion({ x: 400, y: 100 }, winTargetBw, "main").occluded, false, "cold-start exact query succeeds");

  // Rapid movement across 200+ physical px with fresh zorder-snapshot has ZERO flicker!
  winChecker.onDragStart();
  await new Promise((r) => setTimeout(r, 20));
  for (const dipX of [300, 420, 560, 700, 820]) {
    const ev = winChecker.evaluateOcclusion({ x: dipX, y: 100 }, winTargetBw, "main");
    assert.equal(ev.occluded, false, `rapid HiDPI move at DIP x=${dipX} stays smoothly unoccluded without 14px flicker`);
    assert.equal(ev.authoritative, true);
  }
  // Moving onto left-half external app (DIP x=100 -> phys x=150 < 300) immediately detects occlusion!
  assert.equal(winChecker.evaluateOcclusion({ x: 100, y: 100 }, winTargetBw, "main").occluded, true);
  winChecker.destroy();

  // Windows missing helper -> strict non-authoritative fail-closed!
  const winMissingChecker = createAuxWindowOcclusionChecker({
    platform: "win32",
    ownPid,
    resolveWindowsHelper: () => ({ exists: false, path: "" }),
  });
  const missingRes = winMissingChecker.evaluateOcclusion({ x: 200, y: 100 }, winTargetBw, "main");
  assert.equal(missingRes.occluded, true);
  assert.equal(missingRes.authoritative, false);
  winMissingChecker.destroy();

  // 5. Integration in AuxWorkspaceManager:
  //    (a) 100% occluded mainWindow (docVisible=false) blocks CHAT_REF, TARGET_TAB_STRIP(main), AND 3b top-54px fallback!
  //    (b) Same-window partial occlusion by external app blocks main->main CHAT_REF!
  //    (c) Unavailable occlusion query (authoritative=false): cross-window drop over Flops window does NOT write to
  //        hidden chat AND does NOT silently create a surprise new aux window; cancels with explicit userMessage!
  //        Meanwhile, dragging outside ALL Flops windows onto empty desktop still creates a new aux window normally!
  //    (d) P3-1: late movePointerDrag while async endPointerDrag awaits prepareFinalEvaluation is ignored!
  let curPt = { x: 700, y: 200 };
  let evalResult = { occluded: false, authoritative: true, reason: "ok" };
  let mainFocused = true;
  let asyncFinalDelay = false;
  let resolveAsyncFinal = null;
  let previewShowCount = 0;
  let previewMoveCount = 0;
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => mainFocused,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send() {}, on() {} },
  };
  class FakeAux {
    constructor(opts) {
      this._b = { x: opts.x || 1300, y: opts.y || 100, width: opts.width || 600, height: opts.height || 500 };
      this._destroyed = false;
      this.webContents = { id: Math.floor(Math.random() * 10000) + 10, isDestroyed: () => this._destroyed, send() {}, on() {}, once() {}, setWindowOpenHandler() {} };
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return this._b; }
    getContentBounds() { return this._b; }
    setBounds(b) { this._b = b; }
    show() {}
    showInactive() {}
    focus() {}
    on() {}
    once(ev, fn) { if (ev === "ready-to-show") queueMicrotask(fn); }
    destroy() { this._destroyed = true; }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
  }
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: FakeAux,
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    occlusionChecker: {
      evaluateOcclusion: () => evalResult,
      needsAsyncFinalEvaluation: () => asyncFinalDelay,
      prepareFinalEvaluation: () => new Promise((r) => { resolveAsyncFinal = r; }),
    },
    dragPreview: {
      warm() {},
      show() { previewShowCount += 1; },
      updateSnapshot() {},
      move() { previewMoveCount += 1; },
      hide() {},
      destroy() {},
      isVisible: () => false,
      getCurrentDragId: () => "",
    },
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true }),
      applyBounds() {},
    },
  });
  mgr.setDropSurfacesForTest({
    windowId: "main",
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: { conversationId: "c1", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });

  // (a) Same-window partial occlusion: third-party floating window sits over main's chat area
  evalResult = { occluded: true, authoritative: true, reason: "macos_external_app_on_top" };
  const dSameOccl = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-1", ownerConversationId: "c1" });
  curPt = { x: 700, y: 200 };
  const mvSameOccl = mgr.movePointerDrag("main", { dragId: dSameOccl.dragId });
  assert.equal(mvSameOccl.phase, DRAG_PHASES.DETACHED_PREVIEW, "external app floating over main chat blocks same-window CHAT_REF");
  mgr.cancelPointerDrag(dSameOccl.dragId, "test");

  // (b) 100% occluded mainWindow (docVisible=false): aux drag over main tab strip AND top 54px chrome MUST NOT reclaim!
  evalResult = { occluded: false, authoritative: true, reason: "ok" };
  const det1 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-1", ownerConversationId: "c1" });
  const det2 = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-2", ownerConversationId: "c1", targetAuxWindowId: det1.auxWindowId });
  assert.equal(det2.ok, true);
  mgr.setDropSurfacesForTest({ windowId: "main", docVisible: false, chatArea: null });
  const d100 = mgr.startPointerDrag(det1.auxWindowId, { kind: "cobrowser", itemId: "w-1", ownerConversationId: "c1" });
  curPt = { x: 100, y: 22 };
  assert.equal(mgr.movePointerDrag(det1.auxWindowId, { dragId: d100.dragId }).phase, DRAG_PHASES.DETACHED_PREVIEW);
  mgr.setDropSurfacesForTest({ windowId: "main", tabStripRect: null, docVisible: false });
  assert.equal(mgr.movePointerDrag(det1.auxWindowId, { dragId: d100.dragId }).phase, DRAG_PHASES.DETACHED_PREVIEW);
  const end100 = mgr.endPointerDrag(det1.auxWindowId, { dragId: d100.dragId });
  assert.equal(end100.action, "tear-off-new-aux", "authoritatively hidden main allows tear-off over third-party app");

  // (c) Unavailable occlusion query (authoritative=false):
  //     - Cross-window over main cancels with explicit blocked userMessage (never writes hidden chat, never silently spawns aux!)
  //     - Moving onto pure empty desktop outside ALL Flops windows still tears off cleanly!
  //     - Focused same-window main->main still works!
  mgr.setDropSurfacesForTest({
    windowId: "main",
    docVisible: true,
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: { conversationId: "c1", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });
  evalResult = { occluded: true, authoritative: false, reason: "win32_helper_unavailable_or_cold" };
  const auxCountBefore = mgr.getGlobalSnapshot().auxWindows.length;
  const dCrossUnavail = mgr.startPointerDrag(det1.auxWindowId, { kind: "cobrowser", itemId: "w-2", ownerConversationId: "c1" });
  curPt = { x: 700, y: 200 }; // inside main bounds
  const mvUnavail = mgr.movePointerDrag(det1.auxWindowId, { dragId: dCrossUnavail.dragId });
  assert.equal(mvUnavail.phase, DRAG_PHASES.INELIGIBLE_OUTSIDE, "unavailable occlusion query collapses preview over unverified cross-window target");
  const endUnavail = mgr.endPointerDrag(det1.auxWindowId, { dragId: dCrossUnavail.dragId });
  assert.equal(endUnavail.ok, false);
  assert.equal(endUnavail.blocked, true);
  assert.equal(endUnavail.reason, "occlusion_check_unavailable");
  assert.ok(endUnavail.userMessage && endUnavail.userMessage.length > 0, "returns explicit user-facing explanation");
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, auxCountBefore, "does NOT silently spawn a surprise aux window");
  assert.equal(mgr.getGlobalSnapshot().placements["cobrowser:w-2"].hostWindowId, det1.auxWindowId, "preserves original tab in its source aux window");

  // Moving to empty desktop outside ALL Flops windows (x=2100, y=500) still creates preview & tears off!
  const dDesktop = mgr.startPointerDrag(det1.auxWindowId, { kind: "cobrowser", itemId: "w-2", ownerConversationId: "c1" });
  curPt = { x: 2100, y: 500 };
  assert.equal(mgr.movePointerDrag(det1.auxWindowId, { dragId: dDesktop.dragId }).phase, DRAG_PHASES.DETACHED_PREVIEW, "empty desktop outside Flops bounds still tears off even when occlusion helper unavailable");
  mgr.cancelPointerDrag(dDesktop.dragId, "test");

  // Focused same-window main->main still works in degraded mode; unfocused main blocks!
  const dSameDeg = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-3", ownerConversationId: "c1" });
  curPt = { x: 700, y: 200 };
  mainFocused = true;
  assert.equal(mgr.movePointerDrag("main", { dragId: dSameDeg.dragId }).phase, DRAG_PHASES.CHAT_REF, "degraded mode preserves focused same-window main->main chat drop");
  mainFocused = false;
  assert.equal(mgr.movePointerDrag("main", { dragId: dSameDeg.dragId }).phase, DRAG_PHASES.INELIGIBLE_OUTSIDE, "degraded mode blocks unfocused main");
  mgr.cancelPointerDrag(dSameDeg.dragId, "test");
  mainFocused = true;

  // (d) P3-1: Late movePointerDrag arriving while endPointerDrag awaits async prepareFinalEvaluation MUST be ignored!
  asyncFinalDelay = true;
  evalResult = { occluded: false, authoritative: true, reason: "ok" };
  const dLate = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-3", ownerConversationId: "c1" });
  curPt = { x: 2100, y: 500 };
  mgr.movePointerDrag("main", { dragId: dLate.dragId });
  const showsBeforeEnd = previewShowCount;
  const movesBeforeEnd = previewMoveCount;
  const endPromise = mgr.endPointerDrag("main", { dragId: dLate.dragId });
  curPt = { x: 2200, y: 520 };
  const lateMoveRes = mgr.movePointerDrag("main", { dragId: dLate.dragId });
  assert.equal(lateMoveRes.ignored, true);
  assert.equal(lateMoveRes.reason, "drag_ending");
  assert.equal(previewShowCount, showsBeforeEnd, "late move during async end does not re-show preview");
  assert.equal(previewMoveCount, movesBeforeEnd, "late move during async end does not move preview");
  resolveAsyncFinal();
  const lateEndRes = await endPromise;
  assert.equal(lateEndRes.ok, true);
  asyncFinalDelay = false;

  mgr.destroyAll();
});

test("P3-4: auxDragPreviewPreload forwards onClear payload (stale clear rejected) & endPointerDrag consumes latest sourceTabStripRect", () => {
  // 1. Load REAL bridge/auxDragPreviewPreload.js + REAL bridge/aux-drag-preview.js in JSDOM!
  const html = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.html"), "utf8");
  const dom = new JSDOM(html, { url: "file:///preview.html" });
  const ipcListeners = new Map();
  const fakeIpcRenderer = {
    on(ch, fn) {
      if (!ipcListeners.has(ch)) ipcListeners.set(ch, new Set());
      ipcListeners.get(ch).add(fn);
    },
    removeListener(ch, fn) {
      ipcListeners.get(ch)?.delete(fn);
    },
    emit(ch, data) {
      for (const fn of ipcListeners.get(ch) || []) fn({}, data);
    },
  };
  let exposedApi = null;
  const preloadCode = fs.readFileSync(path.join(ROOT, "bridge", "auxDragPreviewPreload.js"), "utf8");
  vm.runInNewContext(preloadCode, {
    require: (mod) => {
      assert.equal(mod, "electron");
      return {
        contextBridge: { exposeInMainWorld: (name, api) => { if (name === "flopsDragPreview") exposedApi = api; } },
        ipcRenderer: fakeIpcRenderer,
      };
    },
  });
  assert.ok(exposedApi && typeof exposedApi.onClear === "function");
  dom.window.flopsDragPreview = exposedApi;
  const previewScript = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.js"), "utf8");
  vm.runInNewContext(previewScript, { window: dom.window, document: dom.window.document, URL: dom.window.URL });

  const img = dom.window.document.getElementById("pv-snapshot");
  fakeIpcRenderer.emit("aux-preview:update", {
    dragId: "drag-2",
    title: "Tab B",
    url: "https://b.test",
    snapshotDataUrl: "data:image/jpeg;base64,QkJC",
  });
  assert.equal(img.getAttribute("src"), "data:image/jpeg;base64,QkJC");

  // Stale clear from drag-1 MUST be forwarded by preload and ignored by aux-drag-preview.js!
  fakeIpcRenderer.emit("aux-preview:clear", { dragId: "drag-1" });
  assert.equal(img.getAttribute("src"), "data:image/jpeg;base64,QkJC", "preload forwards { dragId } so stale clear from drag-1 never wipes drag-2");

  // Matching clear for drag-2 wipes snapshot cleanly!
  fakeIpcRenderer.emit("aux-preview:clear", { dragId: "drag-2" });
  assert.equal(img.getAttribute("src"), null, "matching clear for drag-2 clears snapshot");

  // 2. endPointerDrag consumes latest payload.sourceTabStripRect before final evaluation!
  let curPt = { x: 100, y: 214 };
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send() {}, on() {} },
  };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: class {},
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    dragPreview: { warm() {}, show() {}, updateSnapshot() {}, move() {}, hide() {}, destroy() {}, isVisible: () => false, getCurrentDragId: () => "" },
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true }),
      applyBounds() {},
    },
  });
  const d = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-strip",
    ownerConversationId: "c1",
    sourceTabStripRect: { x: 20, y: 12, width: 300, height: 32 },
  });
  // Move outside initial strip
  curPt = { x: 100, y: 214 };
  assert.equal(mgr.movePointerDrag("main", { dragId: d.dragId }).phase, DRAG_PHASES.DETACHED_PREVIEW);
  // On mouse-up, sourceTabStripRect shifted to y=200 (covering cursor at y=214!)
  const ended = mgr.endPointerDrag("main", {
    dragId: d.dragId,
    sourceTabStripRect: { x: 20, y: 200, width: 300, height: 32 },
    hasSourceReorderSlot: true,
  });
  assert.equal(ended.action, "commit-source-reorder", "endPointerDrag applies fresh payload.sourceTabStripRect before deciding");
  mgr.destroyAll();
});

test("P2-2: real ProjectChatDock overlay propagation + dynamic aria-modal/inert MutationObserver + ChatTab wiring", async () => {
  // 1. Verify ChatTab passes workspaceDockSurfaceVisible (incorporating hidden/overlayActive/appOverlayBlocked) to BOTH ProjectChatDock call sites
  const chatTabSrc = fs.readFileSync(path.join(ROOT, "src", "components", "ChatTab.jsx"), "utf8");
  assert.match(chatTabSrc, /const workspaceDockSurfaceVisible = !hidden && !overlayActive && !restoreError && !bootRestoring && !appOverlayBlocked;/);
  const dockSurfacePropMatches = chatTabSrc.match(/surfaceVisible=\{workspaceDockSurfaceVisible\}/g) || [];
  assert.equal(dockSurfacePropMatches.length, 2, "both Project and Docs ProjectChatDock hosts forward workspaceDockSurfaceVisible");

  // 2. Mount REAL src/components/ProjectChatDock.jsx in JSDOM and verify outer surfaceVisible prop controls child ChatConversationPanel.surfaceVisible!
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost/",
    pretendToBeVisual: true,
  });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevMut = globalThis.MutationObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const prevNode = globalThis.Node;
  const prevHtmlEl = globalThis.HTMLElement;
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.MutationObserver = dom.window.MutationObserver;
  globalThis.Node = dom.window.Node;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;

  try {
    const dockSource = fs.readFileSync(path.join(ROOT, "src", "components", "ProjectChatDock.jsx"), "utf8");
    const compiled = babel.transformSync(dockSource, {
      filename: "ProjectChatDock.jsx",
      presets: [["@babel/preset-react", { runtime: "automatic" }]],
      plugins: ["@babel/plugin-transform-modules-commonjs"],
    });
    const observedPanelProps = [];
    const StubChatPanel = (props) => {
      observedPanelProps.push({ panelId: props.panelId, isActive: props.isActive, surfaceVisible: props.surfaceVisible });
      return React.createElement("div", { "data-testid": `panel-${props.panelId}`, "data-surface-visible": String(props.surfaceVisible) });
    };
    const fakeModule = { exports: {} };
    const stubIcon = () => null;
    const dockRequire = (id) => {
      if (id === "react") return React;
      if (id === "react/jsx-runtime") return require("react/jsx-runtime");
      if (id === "lucide-react") {
        return new Proxy({}, { get: () => stubIcon });
      }
      if (id.endsWith("ChatConversationPanel.jsx")) return { __esModule: true, default: StubChatPanel };
      if (id.endsWith("localSettings.js")) {
        return {
          LS_KEYS: { projectChatDockWidth: "w", projectChatDockOpenConvsPrefix: "p:" },
          lsGet: (_k, def) => def ?? null,
          lsSet: () => {},
          lsGetJSON: (k, def) =>
            k === "test-open-convs"
              ? { convs: [{ id: "conv-dock-1", title: "Dock Conv" }], activeId: "conv-dock-1" }
              : (def ?? null),
          lsSetJSON: () => {},
        };
      }
      if (id.endsWith("agentDisplay.js")) {
        return { formatAgentDisplayLabel: () => "", resolveNewConversationAgentId: () => "" };
      }
      if (id.endsWith("flowtaskCoreInit.js")) {
        return { buildAuthHeaders: () => ({}), fetchUserProjects: async () => [] };
      }
      if (id.endsWith("convTitleDecrypt.js")) {
        return { decryptConvListTitles: async (list) => list };
      }
      if (id.endsWith("userTime.js")) {
        return { formatUserDateTime: () => "", userInstantEpoch: () => 0 };
      }
      if (id.endsWith(".css")) return {};
      if (id.includes("escClaimRegistry")) return { useEscClaim: () => {} };
      return {};
    };
    vm.runInNewContext(compiled.code, {
      require: dockRequire,
      module: fakeModule,
      exports: fakeModule.exports,
      window: dom.window,
      document: dom.window.document,
      console,
      setTimeout,
      clearTimeout,
      localStorage: dom.window.localStorage,
    });
    const ProjectChatDock = fakeModule.exports.default;
    const container = dom.window.document.getElementById("root");
    const root = createRoot(container);

    await act(async () => {
      root.render(
        React.createElement(ProjectChatDock, {
          projectId: "proj-1",
          projectName: "Alpha",
          openConvsStorageKey: "test-open-convs",
          session: { server_base_url: "http://127.0.0.1:1" },
          coreApi: {},
          panelProps: {},
          surfaceVisible: true,
        }),
      );
    });
    assert.equal(observedPanelProps.at(-1)?.surfaceVisible, true, "ProjectChatDock forwards surfaceVisible=true when unobstructed");

    await act(async () => {
      root.render(
        React.createElement(ProjectChatDock, {
          projectId: "proj-1",
          projectName: "Alpha",
          openConvsStorageKey: "test-open-convs",
          session: { server_base_url: "http://127.0.0.1:1" },
          coreApi: {},
          panelProps: {},
          surfaceVisible: false,
        }),
      );
    });
    assert.equal(observedPanelProps.at(-1)?.surfaceVisible, false, "ProjectChatDock immediately blocks child ChatConversationPanel when outer overlayActive/appOverlayBlocked sets surfaceVisible=false");

    await act(async () => { root.unmount(); });

    // 3. Real dynamic aria-modal="true" & [inert] MutationObserver lifecycle!
    const wrapper = dom.window.document.createElement("div");
    const chatBodyMain = dom.window.document.createElement("div");
    chatBodyMain.getBoundingClientRect = () => ({ left: 500, top: 20, width: 600, height: 640 });
    wrapper.appendChild(chatBodyMain);
    dom.window.document.body.appendChild(wrapper);

    const surfaceUpdates = [];
    const fakeAuxApi = {
      updateDropSurfaces: async (payload) => { surfaceUpdates.push(payload); return { ok: true }; },
    };
    const owner = {};
    const committed = [];
    const pushBounds = () => {
      if (isChatSurfaceDomBlocked(chatBodyMain)) {
        publishMainChatDropSurface(fakeAuxApi, owner, null);
        return;
      }
      publishMainChatDropSurface(fakeAuxApi, owner, {
        conversationId: "conv-modal-test",
        canAcceptRef: true,
        docVisible: true,
        rect: { x: 500, y: 20, width: 600, height: 640 },
      });
    };
    const unreg = registerChatDropSurface("conv-modal-test", {
      isActive: () => !isChatSurfaceDomBlocked(chatBodyMain),
      commitRefDrop: (ref) => {
        if (isChatSurfaceDomBlocked(chatBodyMain)) return false;
        committed.push(ref);
        return true;
      },
    });
    const unobs = observeChatDropBlockingOverlays(chatBodyMain, pushBounds);
    pushBounds();
    assert.equal(surfaceUpdates.at(-1)?.chatArea?.conversationId, "conv-modal-test");

    // Dynamically mount an aria-modal="true" dialog!
    const modal = dom.window.document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    modal.getClientRects = () => [{ left: 100, top: 100, width: 400, height: 300 }];
    dom.window.document.body.appendChild(modal);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(surfaceUpdates.at(-1)?.chatArea, null, "mounting aria-modal='true' dynamically clears mainChatSurface");
    assert.equal(
      dispatchPointerChatRefDrop({ targetConversationId: "conv-modal-test", refDescriptor: { kind: "browser_tab_full", windowId: "w1" } }),
      false,
      "commit-time re-check refuses drop while aria-modal='true' is visible",
    );
    assert.equal(committed.length, 0);

    // Close/remove the aria-modal="true" dialog -> automatically restores chatArea!
    modal.remove();
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(surfaceUpdates.at(-1)?.chatArea?.conversationId, "conv-modal-test", "removing aria-modal='true' automatically restores mainChatSurface");
    assert.equal(
      dispatchPointerChatRefDrop({ targetConversationId: "conv-modal-test", refDescriptor: { kind: "browser_tab_full", windowId: "w1" } }),
      true,
      "drop succeeds again once modal closes",
    );
    assert.equal(committed.length, 1);

    // Ancestor becomes [inert] -> clears mainChatSurface automatically!
    wrapper.setAttribute("inert", "");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(surfaceUpdates.at(-1)?.chatArea, null, "ancestor [inert] attribute dynamically clears mainChatSurface");
    assert.equal(
      dispatchPointerChatRefDrop({ targetConversationId: "conv-modal-test", refDescriptor: { kind: "browser_tab_full", windowId: "w2" } }),
      false,
      "commit-time check blocks drop under [inert] ancestor",
    );
    wrapper.removeAttribute("inert");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(surfaceUpdates.at(-1)?.chatArea?.conversationId, "conv-modal-test", "removing [inert] restores mainChatSurface");

    // Visible .chat-tab-overlay directly blocks isChatSurfaceDomBlocked (matching BLOCKING_OVERLAY_SELECTOR)!
    const tabOverlay = dom.window.document.createElement("div");
    tabOverlay.className = "chat-tab-overlay";
    tabOverlay.getClientRects = () => [{ left: 0, top: 0, width: 1200, height: 800 }];
    dom.window.document.body.appendChild(tabOverlay);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(surfaceUpdates.at(-1)?.chatArea, null, "visible .chat-tab-overlay dynamically clears mainChatSurface");
    assert.equal(
      dispatchPointerChatRefDrop({ targetConversationId: "conv-modal-test", refDescriptor: { kind: "browser_tab_full", windowId: "w3" } }),
      false,
      "commit-time check blocks drop while .chat-tab-overlay is visible",
    );
    tabOverlay.remove();

    unobs();
    unreg();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.MutationObserver = prevMut;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
    globalThis.Node = prevNode;
    globalThis.HTMLElement = prevHtmlEl;
    globalThis.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  }
});

test("P2-3: real IPC handler negative security tests (iframe sender, untrusted WebContentsView, aux privilege escalation)", async () => {
  const handlers = new Map();
  const mockIpcMain = {
    handle(ch, fn) { handlers.set(ch, fn); },
    on() {},
  };
  const mainFrameToken = { name: "mainFrame" };
  const iframeToken = { name: "subframe" };
  const mainWc = { id: 10, mainFrame: mainFrameToken, isDestroyed: () => false, getZoomFactor: () => 1, send() {}, on() {} };
  const untrustedPageWc = { id: 99, mainFrame: { name: "pageMain" }, isDestroyed: () => false, send() {}, on() {} };
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: mainWc,
  };
  let auxWc = null;
  class FakeAux {
    constructor() {
      this._b = { x: 1300, y: 100, width: 600, height: 500 };
      this._destroyed = false;
      this.mainFrameToken = { name: "auxMainFrame" };
      this.webContents = { id: 20, mainFrame: this.mainFrameToken, isDestroyed: () => this._destroyed, send() {}, on() {}, once() {}, setWindowOpenHandler() {} };
      auxWc = this.webContents;
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return this._b; }
    getContentBounds() { return this._b; }
    setBounds(b) { this._b = b; }
    show() {}
    showInactive() {}
    focus() {}
    on() {}
    once(ev, fn) { if (ev === "ready-to-show") queueMicrotask(fn); }
    destroy() { this._destroyed = true; }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
  }

  let curPt = { x: 700, y: 200 };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: FakeAux,
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    dragPreview: { warm() {}, show() {}, updateSnapshot() {}, move() {}, hide() {}, destroy() {}, isVisible: () => false, getCurrentDragId: () => "" },
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true }),
      applyBounds() {},
    },
  });
  mgr.registerIpcHandlers(mockIpcMain);
  const det = mgr.detachOrMoveItem({ kind: "cobrowser", itemId: "w-aux", ownerConversationId: "c1" });
  assert.equal(det.ok, true);
  assert.ok(auxWc);

  const iframeEvent = { sender: mainWc, senderFrame: iframeToken };
  const untrustedEvent = { sender: untrustedPageWc, senderFrame: untrustedPageWc.mainFrame };
  const mainEvent = { sender: mainWc, senderFrame: mainFrameToken };
  const auxEvent = { sender: auxWc, senderFrame: auxWc.mainFrame };

  // 1. Non-mainFrame (iframe) sender rejected across ALL pointer-drag / drop-surface / account-reset channels!
  for (const ch of [
    "aux:ptr-drag-start",
    "aux:ptr-drag-move",
    "aux:ptr-drag-end",
    "aux:ptr-drag-cancel",
    "aux:update-drop-surfaces",
    "aux:reset-for-account-change",
  ]) {
    const rIframe = await handlers.get(ch)(iframeEvent, {});
    assert.equal(rIframe.ok, false, `${ch} rejects iframe sender`);
    assert.equal(rIframe.error, "forbidden", `${ch} returns forbidden for iframe sender`);

    const rUntrusted = await handlers.get(ch)(untrustedEvent, {});
    assert.equal(rUntrusted.ok, false, `${ch} rejects untrusted webpage WebContentsView sender`);
    assert.equal(rUntrusted.error, "forbidden", `${ch} returns forbidden for untrusted sender`);
  }

  // 2. Aux window CANNOT call aux:reset-for-account-change!
  const auxResetRes = await handlers.get("aux:reset-for-account-change")(auxEvent, { reason: "spoof" });
  assert.equal(auxResetRes.ok, false);
  assert.equal(auxResetRes.error, "forbidden");
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, 1, "aux window was not torn down by spoofed reset");

  // 3. Aux window CANNOT inject or overwrite mainChatSurface via aux:update-drop-surfaces({ chatArea })!
  await handlers.get("aux:update-drop-surfaces")(mainEvent, {
    chatArea: { conversationId: "real-conv", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });
  await handlers.get("aux:update-drop-surfaces")(auxEvent, {
    chatArea: { conversationId: "hijacked-conv", canAcceptRef: true, docVisible: true, rect: { x: 0, y: 0, width: 1200, height: 800 } },
    docVisible: false,
  });
  const startMain = await handlers.get("aux:ptr-drag-start")(mainEvent, { kind: "cobrowser", itemId: "w-main", ownerConversationId: "c1" });
  assert.equal(startMain.ok, true);
  curPt = { x: 700, y: 200 };
  const moveMain = await handlers.get("aux:ptr-drag-move")(mainEvent, { dragId: startMain.dragId });
  assert.equal(moveMain.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(moveMain.targetConversationId, "real-conv", "aux updateDropSurfaces CANNOT hijack mainChatSurface or mainDocVisible");

  // 4. Aux window CANNOT move, end, or cancel a drag owned by main!
  assert.equal((await handlers.get("aux:ptr-drag-move")(auxEvent, { dragId: startMain.dragId })).error, "forbidden");
  assert.equal((await handlers.get("aux:ptr-drag-end")(auxEvent, { dragId: startMain.dragId })).error, "forbidden");
  assert.equal((await handlers.get("aux:ptr-drag-cancel")(auxEvent, { dragId: startMain.dragId })).error, "forbidden");

  // Clean cancel by owner (main) succeeds
  assert.equal((await handlers.get("aux:ptr-drag-cancel")(mainEvent, { dragId: startMain.dragId })).cancelled, true);
  mgr.destroyAll();
});

test("Windows release exact-query timeout/crash NEVER falls back to stale move-time Z-order snapshot + macOS high-layer (102..1500) coverage", async () => {
  const ownPid = 5151;
  const mainHwndBuf = Buffer.alloc(8);
  mainHwndBuf.writeBigUInt64LE(0x111100n, 0);
  const auxHwndBuf = Buffer.alloc(8);
  auxHwndBuf.writeBigUInt64LE(0x222200n, 0);

  let mode = "ok"; // "ok" | "timeout-hit" | "exit-on-hit"
  let zorderWindows = [
    // Move-time snapshot shows main unobstructed at (0..1200, 0..800)!
    { pid: ownPid, windowId: 0x111100, x: 0, y: 0, width: 1200, height: 800 },
  ];
  let exactHitReply = { ok: true, valid: true, ambiguous: false, onEmptyDesktop: false, pid: ownPid, windowId: 0x111100 };
  let spawnCount = 0;

  const fakeSpawn = () => {
    spawnCount += 1;
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.killed = false;
    proc.kill = () => {
      if (proc.killed) return;
      proc.killed = true;
      proc.emit("exit", 1);
      proc.emit("close", 1);
    };
    proc.stdin.on("data", (chunk) => {
      const lines = String(chunk).split("\n").filter(Boolean);
      for (const line of lines) {
        const [reqId, cmd] = line.split("\t");
        if (cmd === "zorder-snapshot") {
          proc.stdout.write(`${JSON.stringify({ id: reqId, result: { ok: true, abiVersion: 1, windows: zorderWindows } })}\n`);
        } else if (cmd === "hit-test-point") {
          if (mode === "timeout-hit") {
            // Intentionally drop reply to trigger timeout!
            return;
          }
          if (mode === "exit-on-hit") {
            proc.kill();
            return;
          }
          proc.stdout.write(`${JSON.stringify({ id: reqId, result: exactHitReply })}\n`);
        } else if (cmd === "shutdown") {
          proc.killed = true;
          proc.emit("exit", 0);
        }
      }
    });
    return proc;
  };

  const winChecker = createAuxWindowOcclusionChecker({
    platform: "win32",
    ownPid,
    screen: { dipToScreenPoint: (p) => ({ x: p.x, y: p.y }) },
    resolveWindowsHelper: () => ({ exists: true, path: "C:\\fake\\window-hit-test.exe" }),
    spawnImpl: fakeSpawn,
    coldQueryTimeoutMs: 50,
    warmQueryTimeoutMs: 35,
  });

  const sentMain = [];
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getNativeWindowHandle: () => mainHwndBuf,
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send: (ch, p) => sentMain.push([ch, p]), on() {} },
  };
  class FakeWinAux {
    constructor(opts) {
      this._b = { x: opts.x || 1300, y: opts.y || 100, width: opts.width || 600, height: opts.height || 500 };
      this._destroyed = false;
      this.webContents = { id: Math.floor(Math.random() * 10000) + 10, isDestroyed: () => this._destroyed, send() {}, on() {}, once() {}, setWindowOpenHandler() {} };
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return this._b; }
    getContentBounds() { return this._b; }
    getNativeWindowHandle() { return auxHwndBuf; }
    setBounds(b) { this._b = b; }
    show() {}
    showInactive() {}
    focus() {}
    on() {}
    once(ev, fn) { if (ev === "ready-to-show") queueMicrotask(fn); }
    destroy() { this._destroyed = true; }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
  }

  let curPt = { x: 700, y: 200 };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: FakeWinAux,
    appRoot: ROOT,
    platform: "win32",
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    occlusionChecker: winChecker,
    dragPreview: { warm() {}, show() {}, updateSnapshot() {}, move() {}, hide() {}, destroy() {}, isVisible: () => false, getCurrentDragId: () => "" },
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "T", url: "https://a.test", live: true }),
      applyBounds() {},
    },
  });
  mgr.setDropSurfacesForTest({
    windowId: "main",
    docVisible: true,
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: { conversationId: "c1", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });

  const det = mgr.detachOrMoveItem({
    kind: "cobrowser",
    itemId: "w-win-1",
    ownerConversationId: "c1",
    dropPoint: { x: 1900, y: 300 },
  });
  assert.equal(det.ok, true);

  // Scenario A: Smooth move gets fresh snapshot (main unobstructed -> CHAT_REF), then external app pops up
  // AND release exact hit-test TIMES OUT -> MUST NOT fall back to <500ms old snapshot!
  const dA = mgr.startPointerDrag(det.auxWindowId, { kind: "cobrowser", itemId: "w-win-1", ownerConversationId: "c1" });
  await new Promise((r) => setTimeout(r, 15)); // let initial zorder-snapshot arrive
  curPt = { x: 700, y: 200 };
  const mvA = mgr.movePointerDrag(det.auxWindowId, { dragId: dA.dragId });
  assert.equal(mvA.phase, DRAG_PHASES.CHAT_REF, "move phase stays smooth using fresh zorder-snapshot");
  // Now simulate external occlusion appearing + exact hit-test timing out on release:
  mode = "timeout-hit";
  const endA = await mgr.endPointerDrag(det.auxWindowId, { dragId: dA.dragId });
  assert.equal(endA.ok, false);
  assert.equal(endA.blocked, true);
  assert.equal(endA.reason, "occlusion_check_unavailable");
  assert.equal(endA.detail, "win32_final_hit_test_failed");
  assert.ok(endA.userMessage && endA.userMessage.length > 0);
  assert.equal(sentMain.filter(([ch]) => ch === "aux:ptr-drag-commit-chat-ref").length, 0, "MUST NOT write to occluded chat from stale move snapshot on timeout");
  assert.equal(mgr.getGlobalSnapshot().placements["cobrowser:w-win-1"].hostWindowId, det.auxWindowId, "tab remains untouched in source aux");

  // Scenario B: Smooth move over main tab strip (TARGET_TAB_STRIP), then helper child EXITS during release exact query ->
  // MUST NOT fall back to old snapshot or falsely reclaim!
  mode = "ok";
  const dB = mgr.startPointerDrag(det.auxWindowId, { kind: "cobrowser", itemId: "w-win-1", ownerConversationId: "c1" });
  await new Promise((r) => setTimeout(r, 15));
  curPt = { x: 100, y: 22 }; // main tab strip
  const mvB = mgr.movePointerDrag(det.auxWindowId, { dragId: dB.dragId });
  assert.equal(mvB.phase, DRAG_PHASES.TARGET_TAB_STRIP, "move phase smoothly targets main tab strip via fresh snapshot");
  mode = "exit-on-hit";
  const endB = await mgr.endPointerDrag(det.auxWindowId, { dragId: dB.dragId });
  assert.equal(endB.ok, false);
  assert.equal(endB.blocked, true);
  assert.equal(endB.reason, "occlusion_check_unavailable");
  assert.equal(mgr.getGlobalSnapshot().placements["cobrowser:w-win-1"].hostWindowId, det.auxWindowId, "helper exit on release MUST NOT reclaim tab using stale snapshot");

  // Scenario C: Same-window main -> main chat drop with exact query timeout -> cancels safely instead of writing!
  mode = "ok";
  const dC = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-win-main", ownerConversationId: "c1" });
  await new Promise((r) => setTimeout(r, 15));
  curPt = { x: 700, y: 200 };
  assert.equal(mgr.movePointerDrag("main", { dragId: dC.dragId }).phase, DRAG_PHASES.CHAT_REF);
  mode = "timeout-hit";
  const endC = await mgr.endPointerDrag("main", { dragId: dC.dragId });
  assert.equal(endC.ok, false);
  assert.equal(endC.blocked, true);
  assert.equal(endC.reason, "occlusion_check_unavailable");
  assert.equal(sentMain.filter(([ch]) => ch === "aux:ptr-drag-commit-chat-ref").length, 0, "same-window drop cancels safely when final exact query times out");

  // Scenario D: Recovery — next drag when exact query succeeds commits chat ref normally!
  mode = "ok";
  const dD = mgr.startPointerDrag(det.auxWindowId, { kind: "cobrowser", itemId: "w-win-1", ownerConversationId: "c1" });
  await new Promise((r) => setTimeout(r, 15));
  curPt = { x: 700, y: 200 };
  assert.equal(mgr.movePointerDrag(det.auxWindowId, { dragId: dD.dragId }).phase, DRAG_PHASES.CHAT_REF);
  const endD = await mgr.endPointerDrag(det.auxWindowId, { dragId: dD.dragId });
  assert.equal(endD.ok, true);
  assert.equal(endD.action, "insert-chat-ref");
  assert.equal(sentMain.filter(([ch]) => ch === "aux:ptr-drag-commit-chat-ref").length, 1);
  assert.ok(spawnCount >= 2, "helper automatically respawned cleanly after prior exit");

  // macOS high-layer (102 overlay, 200 help, 500 dragging, 1000 screen-saver, 1500 assistive-high) check
  const macMmSrc = fs.readFileSync(path.join(ROOT, "native", "window-hit-test", "macos.mm"), "utf8");
  assert.match(macMmSrc, /CGWindowLevelForKey\(kCGAssistiveTechHighWindowLevelKey\)/, "macOS hit-tester covers layers up to kCGAssistiveTechHighWindowLevelKey (1500)");
  assert.match(macMmSrc, /ownerName == "Window Server"/, "macOS backdrop filter matches real 'Window Server' owner name with space");
  for (const highLayer of [102, 200, 500, 1000, 1500]) {
    const chk = createAuxWindowOcclusionChecker({
      platform: "darwin",
      ownPid,
      macosAddonOverride: {
        hitTestPoint: () => ({
          ok: true,
          valid: true,
          ambiguous: false,
          sessionLocked: false,
          onEmptyDesktop: false,
          pid: 9999,
          windowId: 8000 + highLayer,
          layer: highLayer,
        }),
      },
    });
    const res = chk.evaluateOcclusion({ x: 300, y: 300 }, { isDestroyed: () => false, getMediaSourceId: () => "window:7001:0" }, "main");
    assert.deepEqual(res, { occluded: true, authoritative: true, reason: "macos_external_app_on_top" }, `layer ${highLayer} external window marks occluded`);
    chk.destroy();
  }

  // Windows helper header hygiene: NOMINMAX must precede <windows.h> so std::numeric_limits::min/max
  // compiles cleanly under MSVC, and zero global input hooks / Raw Input APIs may ever be introduced!
  const winCcSrc = fs.readFileSync(path.join(ROOT, "native", "window-hit-test", "windows.cc"), "utf8");
  const nomIndex = winCcSrc.indexOf("#define NOMINMAX");
  const winHIndex = winCcSrc.indexOf("#include <windows.h>");
  assert.ok(nomIndex >= 0 && winHIndex > nomIndex, "native/window-hit-test/windows.cc defines NOMINMAX strictly before #include <windows.h>");
  assert.equal(/\bSetWindowsHookEx[AW]?\b|\bRegisterRawInputDevices\b/.test(winCcSrc), false, "window-hit-test/windows.cc never installs keyboard/mouse hooks or Raw Input");

  mgr.destroyAll();
  winChecker.destroy();
});

test("Chat-area compact cursor-following tab chip: enter, follow, leave->restore, drop, Esc cancel, invalid target, favicon/fallback & zero chat drop-hint banner", async () => {
  // 1. Pure chip geometry: compact sizing, cursor-anchored positioning, long title cap, and smooth edge clamping
  const shortChip = computeChipPreviewBounds({
    screenPoint: { x: 400, y: 300 },
    title: "Docs",
    displayWorkArea: { x: 0, y: 0, width: 1440, height: 900 },
  });
  assert.equal(shortChip.height, CHIP_HEIGHT);
  assert.ok(shortChip.width >= CHIP_DEFAULT_MIN_WIDTH && shortChip.width < CHIP_DEFAULT_MAX_WIDTH);
  assert.ok(
    shortChip.x <= 400 && shortChip.x + shortChip.width >= 400 && shortChip.y <= 300 && shortChip.y + shortChip.height >= 300,
    "chip anchors directly under cursor (centered when grabOffset omitted)",
  );

  const longChip = computeChipPreviewBounds({
    screenPoint: { x: 1420, y: 888 },
    title: "这是一个非常非常长的网页标题用于验证胶囊最大宽度与省略号截断逻辑不会撑破屏幕边缘",
    displayWorkArea: { x: 0, y: 0, width: 1440, height: 900 },
  });
  assert.equal(longChip.width, CHIP_DEFAULT_MAX_WIDTH, "long title caps estimated chip width at CHIP_DEFAULT_MAX_WIDTH");
  assert.ok(longChip.x + longChip.width <= 1440, "chip clamps smoothly inside right display edge");
  assert.ok(longChip.y + longChip.height <= 900, "chip clamps smoothly inside bottom display edge");

  // 2. State model: CHAT_REF uses previewMode=chip, DETACHED_PREVIEW uses previewMode=window, others use none
  const baseTargetArgs = {
    sourceWindowId: "main",
    sourceTabStripRect: { x: 20, y: 12, width: 320, height: 32 },
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: { windowId: "main" },
    mainChatArea: { conversationId: "conv-1", canAcceptRef: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  };
  const chatRes = resolvePointerDragTarget({ ...baseTargetArgs, screenPoint: { x: 760, y: 140 } });
  assert.equal(chatRes.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(chatRes.previewMode, PREVIEW_MODES.CHIP);
  assert.equal(chatRes.showPreview, true);
  assert.equal(chatRes.showChatRef, true);

  const detachedRes = resolvePointerDragTarget({
    ...baseTargetArgs,
    prevPhase: DRAG_PHASES.CHAT_REF,
    topWindowHit: null,
    screenPoint: { x: 1400, y: 200 },
  });
  assert.equal(detachedRes.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(detachedRes.previewMode, PREVIEW_MODES.WINDOW);
  assert.equal(detachedRes.showPreview, true);

  // 3. Real bridge/aux-drag-preview.html + aux-drag-preview.js + auxDragPreviewPreload.js in JSDOM:
  //    favicon display, safe fallback on missing or broken icon, long title ellipsis, window<->chip snapshot retention,
  //    and cross-drag favicon isolation!
  const html = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.html"), "utf8");
  const dom = new JSDOM(html, { url: "file:///preview.html" });
  const ipcListeners = new Map();
  const fakeIpcRenderer = {
    on(ch, fn) {
      if (!ipcListeners.has(ch)) ipcListeners.set(ch, new Set());
      ipcListeners.get(ch).add(fn);
    },
    removeListener(ch, fn) {
      ipcListeners.get(ch)?.delete(fn);
    },
    emit(ch, data) {
      for (const fn of ipcListeners.get(ch) || []) fn({}, data);
    },
  };
  let exposedApi = null;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "bridge", "auxDragPreviewPreload.js"), "utf8"), {
    require: () => ({
      contextBridge: { exposeInMainWorld: (name, api) => { if (name === "flopsDragPreview") exposedApi = api; } },
      ipcRenderer: fakeIpcRenderer,
    }),
  });
  dom.window.flopsDragPreview = exposedApi;
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.js"), "utf8"), {
    window: dom.window,
    document: dom.window.document,
    URL: dom.window.URL,
  });

  const docEl = dom.window.document.documentElement;
  const chipTitle = dom.window.document.getElementById("pv-chip-title");
  const chipFav = dom.window.document.getElementById("pv-chip-favicon");
  const chipFallback = dom.window.document.getElementById("pv-chip-fallback");
  const snapshotImg = dom.window.document.getElementById("pv-snapshot");

  // Start in window mode with snapshot + missing favicon -> fallback SVG shown
  fakeIpcRenderer.emit("aux-preview:update", {
    dragId: "d-1",
    mode: "window",
    theme: "dark",
    title: "Very Long Documentation Page Title — Architecture Specification",
    url: "https://docs.example.test/arch",
    faviconDataUrl: null,
    snapshotDataUrl: "data:image/jpeg;base64,U05BUA==",
  });
  assert.equal(docEl.dataset.mode, "window");
  assert.equal(docEl.dataset.theme, "dark");
  assert.equal(snapshotImg.getAttribute("src"), "data:image/jpeg;base64,U05BUA==");
  assert.equal(chipFav.classList.contains("is-ready"), false);
  assert.equal(chipFallback.classList.contains("is-hidden"), false, "missing favicon uses safe fallback icon");

  // Switch to chip mode (entering chat area) + valid data:image/ favicon arrives -> snapshot preserved in memory!
  fakeIpcRenderer.emit("aux-preview:update", {
    dragId: "d-1",
    mode: "chip",
    title: "Very Long Documentation Page Title — Architecture Specification",
    url: "https://docs.example.test/arch",
    faviconDataUrl: "data:image/png;base64,RkFW",
  });
  assert.equal(docEl.dataset.mode, "chip");
  assert.equal(chipTitle.textContent, "Very Long Documentation Page Title — Architecture Specification");
  assert.equal(chipFav.getAttribute("src"), "data:image/png;base64,RkFW");
  assert.equal(chipFav.classList.contains("is-ready"), true);
  assert.equal(chipFallback.classList.contains("is-hidden"), true);
  assert.equal(snapshotImg.getAttribute("src"), "data:image/jpeg;base64,U05BUA==", "window snapshot stays cached during chip mode");

  // Corrupt favicon triggers `error` event -> immediately falls back to safe icon!
  chipFav.dispatchEvent(new dom.window.Event("error"));
  assert.equal(chipFav.classList.contains("is-ready"), false);
  assert.equal(chipFav.getAttribute("src"), null);
  assert.equal(chipFallback.classList.contains("is-hidden"), false, "favicon decode error safely falls back to SVG icon");

  // Late favicon from old dragId MUST be ignored after new dragId starts!
  fakeIpcRenderer.emit("aux-preview:update", {
    dragId: "d-2",
    mode: "chip",
    title: "Second Tab",
    url: "https://two.test",
    faviconDataUrl: null,
  });
  fakeIpcRenderer.emit("aux-preview:update", {
    dragId: "d-1",
    faviconOnly: true,
    faviconDataUrl: "data:image/png;base64,U1RBTEU=",
  });
  assert.equal(chipFav.getAttribute("src"), null, "stale faviconOnly from previous dragId ignored");

  // Clear wipes both snapshot and favicon
  fakeIpcRenderer.emit("aux-preview:clear", { dragId: "d-2" });
  assert.equal(snapshotImg.getAttribute("src"), null);
  assert.equal(chipFav.getAttribute("src"), null);

  // 4. Full AuxWorkspaceManager + createAuxDragPreviewController lifecycle:
  //    window -> enter chat (chip) -> follow cursor -> leave chat (restore full window bounds) ->
  //    re-enter chat -> release (insert-chat-ref only, zero aux) -> Esc cancel -> invalid target!
  const previewShows = [];
  const previewMoves = [];
  let previewHides = 0;
  let pvVisible = false;
  let pvMode = PREVIEW_MODES.NONE;
  let pvDragId = "";
  let pvLastBounds = null;
  const mockPreview = {
    warm() {},
    show(opts) {
      pvVisible = true;
      pvMode = opts.mode || PREVIEW_MODES.WINDOW;
      pvDragId = opts.dragId || "";
      pvLastBounds = opts.bounds;
      previewShows.push(opts);
      return true;
    },
    updateSnapshot() { return true; },
    updateFavicon() { return true; },
    move(b) {
      pvLastBounds = b;
      previewMoves.push(b);
      return true;
    },
    hide() {
      pvVisible = false;
      pvMode = PREVIEW_MODES.NONE;
      previewHides += 1;
      return true;
    },
    destroy() {},
    isVisible: () => pvVisible,
    getCurrentDragId: () => pvDragId,
    getCurrentMode: () => (pvVisible ? pvMode : PREVIEW_MODES.NONE),
    getLastBounds: () => pvLastBounds,
  };

  let curPt = { x: 1400, y: 200 };
  const sentMain = [];
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send: (ch, p) => sentMain.push([ch, p]), on() {} },
  };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: class {},
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    dragPreview: mockPreview,
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Alpha Docs", url: "https://alpha.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Alpha Docs", url: "https://alpha.test", live: true }),
      resolveAuxPreviewFavicon: async () => "data:image/png;base64,RkFW",
      applyBounds() {},
    },
  });
  mgr.setDropSurfacesForTest({
    windowId: "main",
    docVisible: true,
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: { conversationId: "c1", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });

  const d1 = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-chip", ownerConversationId: "c1" });
  await new Promise((r) => setTimeout(r, 10)); // let async favicon resolve
  // Step 1: outside main -> full window preview
  curPt = { x: 1500, y: 260 };
  const mvOut = mgr.movePointerDrag("main", { dragId: d1.dragId });
  assert.equal(mvOut.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(mvOut.previewMode, PREVIEW_MODES.WINDOW);
  assert.equal(mockPreview.getCurrentMode(), PREVIEW_MODES.WINDOW);
  assert.ok(previewShows.at(-1).bounds.width >= 460);

  // Step 2: enter chat area -> switches to compact chip mode with favicon!
  curPt = { x: 700, y: 180 };
  const mvChat1 = mgr.movePointerDrag("main", { dragId: d1.dragId });
  assert.equal(mvChat1.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(mvChat1.previewMode, PREVIEW_MODES.CHIP);
  assert.equal(mockPreview.getCurrentMode(), PREVIEW_MODES.CHIP);
  assert.equal(previewShows.at(-1).mode, PREVIEW_MODES.CHIP);
  assert.equal(previewShows.at(-1).faviconDataUrl, "data:image/png;base64,RkFW");
  assert.ok(previewShows.at(-1).bounds.width <= CHIP_MAX_WIDTH);
  const chipPos1 = { ...mockPreview.getLastBounds() };

  // Step 3: move inside chat area -> chip smoothly follows pointer without re-showing!
  const showsBeforeFollow = previewShows.length;
  curPt = { x: 840, y: 310 };
  const mvChat2 = mgr.movePointerDrag("main", { dragId: d1.dragId });
  assert.equal(mvChat2.previewMode, PREVIEW_MODES.CHIP);
  assert.equal(previewShows.length, showsBeforeFollow, "following cursor inside chat moves existing chip instead of flickering show()");
  assert.ok(mockPreview.getLastBounds().x > chipPos1.x && mockPreview.getLastBounds().y > chipPos1.y, "chip follows cursor smoothly");

  // Step 4: leave chat area -> restores full window preview (bounds NOT corrupted by chip size!)
  curPt = { x: 1520, y: 280 };
  const mvLeave = mgr.movePointerDrag("main", { dragId: d1.dragId });
  assert.equal(mvLeave.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(mvLeave.previewMode, PREVIEW_MODES.WINDOW);
  assert.equal(mockPreview.getCurrentMode(), PREVIEW_MODES.WINDOW);
  assert.ok(previewShows.at(-1).bounds.width >= 460 && previewShows.at(-1).bounds.height >= 360);

  // Step 5: re-enter chat area & release -> insert-chat-ref only, no aux window, preview hidden!
  curPt = { x: 760, y: 220 };
  mgr.movePointerDrag("main", { dragId: d1.dragId });
  const endChat = mgr.endPointerDrag("main", { dragId: d1.dragId });
  assert.equal(endChat.action, "insert-chat-ref");
  assert.equal(endChat.targetConversationId, "c1");
  assert.equal(mockPreview.isVisible(), false, "chip preview hides on release");
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, 0, "no webpage migration on chat drop");
  assert.equal(sentMain.filter(([ch]) => ch === "aux:ptr-drag-commit-chat-ref").length, 1);

  // Step 6: enter chat area & Esc cancel -> hides preview, zero ref inserted!
  const d2 = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-chip", ownerConversationId: "c1" });
  curPt = { x: 760, y: 220 };
  assert.equal(mgr.movePointerDrag("main", { dragId: d2.dragId }).previewMode, PREVIEW_MODES.CHIP);
  assert.equal(mockPreview.isVisible(), true);
  mgr.cancelPointerDrag(d2.dragId, "escape");
  assert.equal(mockPreview.isVisible(), false, "Esc cancel immediately hides chip preview");
  assert.equal(sentMain.filter(([ch]) => ch === "aux:ptr-drag-commit-chat-ref").length, 1);

  // Step 7: invalid/unauthorized chat target (canAcceptRef=false) -> NEVER shows chip mode!
  mgr.setDropSurfacesForTest({
    windowId: "main",
    docVisible: true,
    chatArea: { conversationId: "c1", canAcceptRef: false, docVisible: true, rect: { x: 500, y: 20, width: 650, height: 700 } },
  });
  const d3 = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-chip", ownerConversationId: "c1" });
  curPt = { x: 760, y: 220 };
  const mvInvalid = mgr.movePointerDrag("main", { dragId: d3.dragId });
  assert.notEqual(mvInvalid.phase, DRAG_PHASES.CHAT_REF, "unauthorized chat never enters CHAT_REF");
  assert.notEqual(mvInvalid.previewMode, PREVIEW_MODES.CHIP, "unauthorized chat never shows chip mode");
  mgr.cancelPointerDrag(d3.dragId, "test");

  // 5. Verify ChatConversationPanel.jsx renders ZERO special chat-webtab-ref-hint banner or target ring!
  const chatPanelSrc = fs.readFileSync(path.join(ROOT, "src", "components", "ChatConversationPanel.jsx"), "utf8");
  assert.equal(chatPanelSrc.includes("chat-webtab-ref-hint"), false, "special chat drop-hint banner removed from ChatConversationPanel");
  assert.equal(chatPanelSrc.includes("chat-body-main--webtab-ref-target"), false, "special chat target highlight class removed from ChatConversationPanel");

  mgr.destroyAll();
});

test("P2-1 / render-gate: preview clear wipes all text/mode/media, gates showInactive until renderer ACK, blocks out-of-order IPC, and destroys on logout/account-switch/lock/suspend", async () => {
  // 1. Wire REAL createAuxDragPreviewController <-> REAL auxDragPreviewPreload.js <-> REAL aux-drag-preview.html/js
  //    with a controllable async IPC transport so we can test delayed/out-of-order IPC deterministically!
  const html = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.html"), "utf8");
  const preloadCode = fs.readFileSync(path.join(ROOT, "bridge", "auxDragPreviewPreload.js"), "utf8");
  const previewScript = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.js"), "utf8");

  const createdWindows = [];
  class BridgedPreviewBW {
    constructor() {
      this._destroyed = false;
      this._bounds = { x: 0, y: 0, width: 544, height: 424 };
      this._opacityHistory = [];
      this._showInactiveCalls = [];
      this._hideCalls = 0;
      this._closedCbs = [];
      this._didFinishLoadCbs = [];
      this._mainIpcListeners = new Map();
      this._rendererIpcListeners = new Map();
      this._outboundQueue = [];
      this._dom = new JSDOM(html, { url: "file:///preview.html" });
      // Use deterministic controllable rAF queue on JSDOM window
      this._rafQueue = [];
      let rafSeq = 0;
      this._dom.window.requestAnimationFrame = (cb) => {
        const id = ++rafSeq;
        this._rafQueue.push({ id, cb });
        return id;
      };
      this._dom.window.cancelAnimationFrame = (id) => {
        this._rafQueue = this._rafQueue.filter((item) => item.id !== id);
      };
      this._dom.window.setTimeout = () => 0;
      this._dom.window.clearTimeout = () => {};

      const fakeIpcRenderer = {
        on: (ch, fn) => {
          if (!this._rendererIpcListeners.has(ch)) this._rendererIpcListeners.set(ch, new Set());
          this._rendererIpcListeners.get(ch).add(fn);
        },
        removeListener: (ch, fn) => {
          this._rendererIpcListeners.get(ch)?.delete(fn);
        },
        send: (ch, data) => {
          const listeners = this._mainIpcListeners.get(ch);
          if (listeners) {
            for (const fn of listeners) fn({}, data);
          }
        },
      };
      let exposedApi = null;
      vm.runInNewContext(preloadCode, {
        require: () => ({
          contextBridge: { exposeInMainWorld: (name, api) => { if (name === "flopsDragPreview") exposedApi = api; } },
          ipcRenderer: fakeIpcRenderer,
        }),
      });
      this._dom.window.flopsDragPreview = exposedApi;
      vm.runInNewContext(previewScript, {
        window: this._dom.window,
        document: this._dom.window.document,
        URL: this._dom.window.URL,
      });

      this.webContents = {
        ipc: {
          on: (ch, fn) => {
            if (!this._mainIpcListeners.has(ch)) this._mainIpcListeners.set(ch, new Set());
            this._mainIpcListeners.get(ch).add(fn);
          },
        },
        setWindowOpenHandler() {},
        on() {},
        once: (ev, fn) => {
          if (ev === "did-finish-load") this._didFinishLoadCbs.push(fn);
        },
        send: (ch, data) => {
          this._outboundQueue.push({ ch, data });
        },
      };
      createdWindows.push(this);
    }
    finishLoad() {
      const cbs = this._didFinishLoadCbs.splice(0);
      for (const fn of cbs) fn();
    }
    deliverNextToRenderer() {
      const msg = this._outboundQueue.shift();
      if (!msg) return null;
      for (const fn of this._rendererIpcListeners.get(msg.ch) || []) fn({}, msg.data);
      return msg;
    }
    deliverAllToRenderer() {
      const delivered = [];
      while (this._outboundQueue.length > 0) delivered.push(this.deliverNextToRenderer());
      return delivered;
    }
    flushFrames() {
      for (let pass = 0; pass < 4 && this._rafQueue.length > 0; pass += 1) {
        const batch = this._rafQueue.splice(0);
        for (const item of batch) item.cb(pass * 16);
      }
    }
    readDomSnapshot() {
      const d = this._dom.window.document;
      return {
        cleared: d.documentElement.dataset.cleared,
        mode: d.documentElement.dataset.mode,
        title: d.getElementById("pv-title")?.textContent || "",
        chipTitle: d.getElementById("pv-chip-title")?.textContent || "",
        addr: d.getElementById("pv-addr")?.textContent || "",
        skelTitle: d.getElementById("pv-skel-title")?.textContent || "",
        skelUrl: d.getElementById("pv-skel-url")?.textContent || "",
        snapshotSrc: d.getElementById("pv-snapshot")?.getAttribute("src") || "",
        winFavSrc: d.getElementById("pv-win-favicon")?.getAttribute("src") || "",
        chipFavSrc: d.getElementById("pv-chip-favicon")?.getAttribute("src") || "",
      };
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setOpacity(v) { this._opacityHistory.push(v); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) { this._bounds = b; }
    getBounds() { return this._bounds; }
    showInactive() {
      this._showInactiveCalls.push({ bounds: { ...this._bounds }, domAtShow: this.readDomSnapshot() });
    }
    hide() { this._hideCalls += 1; }
    destroy() {
      this._destroyed = true;
      for (const fn of this._closedCbs) fn();
    }
    on(ev, fn) { if (ev === "closed") this._closedCbs.push(fn); }
    loadFile() { return Promise.resolve(); }
  }

  const ctrl = createAuxDragPreviewController({
    BrowserWindow: BridgedPreviewBW,
    appRoot: ROOT,
    screen: { getPrimaryDisplay: () => ({ scaleFactor: 2 }), getDisplayMatching: () => ({ scaleFactor: 2 }) },
  });

  // Account A starts dragging a sensitive page
  ctrl.show({
    dragId: "acctA-drag-1",
    mode: PREVIEW_MODES.CHIP,
    title: "Confidential Q4 Payroll",
    url: "https://payroll.corp.internal/secret",
    faviconDataUrl: "data:image/png;base64,QUNB",
    snapshotDataUrl: "data:image/jpeg;base64,U0VD",
    bounds: { x: 100, y: 100, width: 200, height: 30 },
  });
  const bw1 = createdWindows[0];
  assert.equal(bw1.readDomSnapshot().cleared, "true", "fresh preview starts cleared with zero text");
  assert.equal(bw1.readDomSnapshot().title, "");
  assert.equal(bw1._showInactiveCalls.length, 0, "NEVER calls showInactive before did-finish-load + rendered ACK");

  // Move pointer while gated -> updates bounds without premature showInactive!
  ctrl.move({ x: 260, y: 220, width: 200, height: 30 });
  assert.equal(bw1._showInactiveCalls.length, 0, "move() while gated never bypasses render gate");

  bw1.finishLoad();
  assert.equal(bw1._showInactiveCalls.length, 0, "still gated after did-finish-load until renderer renders");
  const updateMsgA = bw1.deliverNextToRenderer();
  assert.equal(updateMsgA.ch, "aux-preview:update");
  assert.ok(updateMsgA.data.renderSeq > 0);
  assert.equal(bw1._showInactiveCalls.length, 0, "still gated after DOM mutation until paint rAF completes");

  bw1.flushFrames();
  assert.equal(bw1._showInactiveCalls.length, 1, "showInactive fires ONLY after renderer double-rAF ACK");
  assert.equal(ctrl.isPresented(), true);
  assert.equal(bw1._showInactiveCalls[0].domAtShow.title, "Confidential Q4 Payroll");
  assert.equal(bw1._showInactiveCalls[0].domAtShow.cleared, "false");
  assert.equal(bw1._showInactiveCalls[0].bounds.x, 260 - PREVIEW_STAGE_PAD, "opens at exact latest cursor bounds");

  // Normal hide({ clearImage: true }) -> wipes ALL 5 text nodes, resets mode to window, marks data-cleared="true"!
  ctrl.hide({ clearImage: true });
  assert.equal(ctrl.isVisible(), false);
  assert.equal(ctrl.isPresented(), false);
  bw1.deliverAllToRenderer();
  const clearedDom = bw1.readDomSnapshot();
  assert.equal(clearedDom.cleared, "true");
  assert.equal(clearedDom.mode, "window", "clear resets dataset.mode back to window");
  assert.equal(clearedDom.title, "", "pv-title cleared");
  assert.equal(clearedDom.chipTitle, "", "pv-chip-title cleared");
  assert.equal(clearedDom.addr, "", "pv-addr cleared");
  assert.equal(clearedDom.skelTitle, "", "pv-skel-title cleared");
  assert.equal(clearedDom.skelUrl, "", "pv-skel-url cleared");
  assert.equal(clearedDom.snapshotSrc, "", "snapshot cleared");
  assert.equal(clearedDom.winFavSrc, "", "window favicon cleared");
  assert.equal(clearedDom.chipFavSrc, "", "chip favicon cleared");

  // Out-of-order stale snapshotOnly / faviconOnly / old full update arriving AFTER clear MUST NOT revive Account A!
  for (const fn of bw1._rendererIpcListeners.get("aux-preview:update") || []) {
    fn({}, { dragId: "acctA-drag-1", sessionSeq: updateMsgA.data.sessionSeq, snapshotOnly: true, snapshotDataUrl: "data:image/jpeg;base64,U1RBTEU=" });
    fn({}, { dragId: "acctA-drag-1", sessionSeq: updateMsgA.data.sessionSeq, faviconOnly: true, faviconDataUrl: "data:image/png;base64,U1RBTEU=" });
    fn({}, updateMsgA.data); // old renderSeq!
  }
  assert.equal(bw1.readDomSnapshot().cleared, "true", "out-of-order stale update/media after clear ignored");
  assert.equal(bw1.readDomSnapshot().title, "", "Account A title never revived by stale IPC");
  assert.equal(bw1.readDomSnapshot().snapshotSrc, "", "Account A snapshot never revived by stale IPC");

  // Re-show on same persistent BrowserWindow (without destroy) for new session B:
  // Even if main->renderer IPC is delayed and a stale ACK from session A arrives out-of-order,
  // showInactive() MUST NOT fire until session B's exact renderSeq ACK arrives!
  ctrl.show({
    dragId: "acctB-drag-2",
    mode: PREVIEW_MODES.WINDOW,
    title: "Public Docs B",
    url: "https://docs.public.test/b",
    faviconDataUrl: null,
    snapshotDataUrl: null,
    bounds: { x: 300, y: 180, width: 520, height: 400 },
  });
  assert.equal(bw1._showInactiveCalls.length, 1, "re-show is gated: showInactive NOT called synchronously before IPC delivery");
  // Inject stale/forged ACK from Account A's old renderSeq and mismatched dragId
  for (const fn of bw1._mainIpcListeners.get("aux-preview:rendered") || []) {
    fn({}, { dragId: "acctA-drag-1", renderSeq: updateMsgA.data.renderSeq, mode: "chip" });
    fn({}, { dragId: "acctB-drag-2", renderSeq: updateMsgA.data.renderSeq, mode: "window" });
  }
  assert.equal(bw1._showInactiveCalls.length, 1, "stale renderSeq / wrong dragId ACK rejected");
  assert.equal(ctrl.isPresented(), false);

  // Now deliver session B update + flush paint frames -> showInactive fires with 100% session B DOM!
  const updateMsgB = bw1.deliverNextToRenderer();
  assert.equal(updateMsgB.data.dragId, "acctB-drag-2");
  bw1.flushFrames();
  assert.equal(bw1._showInactiveCalls.length, 2, "showInactive fires once session B renderSeq ACKs");
  assert.equal(bw1._showInactiveCalls[1].domAtShow.title, "Public Docs B");
  assert.equal(bw1._showInactiveCalls[1].domAtShow.addr, "https://docs.public.test/b");
  assert.equal(bw1._showInactiveCalls[1].domAtShow.cleared, "false");
  assert.equal(bw1._showInactiveCalls[1].domAtShow.snapshotSrc, "");
  assert.equal(bw1._showInactiveCalls[1].domAtShow.winFavSrc, "");

  // Out-of-order stale clear from acctA-drag-1 MUST NOT wipe active acctB-drag-2!
  for (const fn of bw1._rendererIpcListeners.get("aux-preview:clear") || []) {
    fn({}, { dragId: "acctA-drag-1", renderSeq: updateMsgA.data.renderSeq });
  }
  assert.equal(bw1.readDomSnapshot().title, "Public Docs B", "stale clear from older drag ignored");
  assert.equal(bw1.readDomSnapshot().cleared, "false");

  // Rapid drop/cancel BEFORE rendered ACK arrives (even with deferMs=240) -> late ACK NEVER pops up window!
  ctrl.hide({ clearImage: true });
  bw1.deliverAllToRenderer();
  ctrl.show({
    dragId: "rapid-drag-3",
    mode: PREVIEW_MODES.WINDOW,
    title: "Rapid Tab",
    url: "https://rapid.test",
    bounds: { x: 200, y: 200, width: 520, height: 400 },
  });
  const updateMsg3 = bw1.deliverNextToRenderer();
  // Drop happens before rAF finishes (passing deferMs=240 like tear-off handoff)
  ctrl.hide({ clearImage: true, deferMs: 240, expectedDragId: "rapid-drag-3" });
  // Simulate late rendered ACK arriving out-of-order for rapid-drag-3
  for (const fn of bw1._mainIpcListeners.get("aux-preview:rendered") || []) {
    fn({}, { dragId: "rapid-drag-3", renderSeq: updateMsg3.data.renderSeq, mode: "window" });
  }
  assert.equal(bw1._showInactiveCalls.length, 2, "cancelled/dropped gated preview NEVER pops up on late ACK");
  assert.equal(ctrl.isVisible(), false);
  ctrl.destroy();

  // 2. Full AuxWorkspaceManager + REAL createAuxDragPreviewController cross-account / logout / lock-screen / suspend test!
  createdWindows.length = 0;
  let resolveSlowSnapA = null;
  let resolveSlowFavA = null;
  const powerListeners = new Map();
  let curPt = { x: 1400, y: 260 };
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send() {}, on() {} },
  };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: BridgedPreviewBW,
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    powerMonitor: {
      on(ev, fn) {
        if (!powerListeners.has(ev)) powerListeners.set(ev, new Set());
        powerListeners.get(ev).add(fn);
      },
    },
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 }),
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({
        ok: true,
        summary: {
          id: wid,
          globalId: `local:${wid}`,
          ownerConversationId: wid === "w-acctA" ? "conv-A" : "conv-B",
          title: wid === "w-acctA" ? "Account A Private HR" : "Account B Welcome",
          url: wid === "w-acctA" ? "https://hr.acct-a.test/private" : "https://welcome.acct-b.test",
          live: true,
        },
      }),
      getAuxWindowSummary: (wid) => ({
        id: wid,
        globalId: `local:${wid}`,
        ownerConversationId: wid === "w-acctA" ? "conv-A" : "conv-B",
        title: wid === "w-acctA" ? "Account A Private HR" : "Account B Welcome",
        url: wid === "w-acctA" ? "https://hr.acct-a.test/private" : "https://welcome.acct-b.test",
        live: true,
      }),
      resolveAuxPreviewFavicon: (wid) =>
        wid === "w-acctA"
          ? new Promise((r) => { resolveSlowFavA = r; })
          : Promise.resolve("data:image/png;base64,QUNUQg=="),
      captureAuxPreviewSnapshot: (wid) =>
        wid === "w-acctA"
          ? new Promise((r) => { resolveSlowSnapA = r; })
          : Promise.resolve("data:image/jpeg;base64,U05BUEI="),
      applyBounds() {},
    },
  });

  // Account A drags tab -> preview presented
  const dA = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-acctA", ownerConversationId: "conv-A" });
  mgr.movePointerDrag("main", { dragId: dA.dragId });
  const acctABw = createdWindows[0];
  acctABw.finishLoad();
  acctABw.deliverAllToRenderer();
  acctABw.flushFrames();
  assert.equal(acctABw._showInactiveCalls.length, 1);
  assert.equal(acctABw._showInactiveCalls[0].domAtShow.title, "Account A Private HR");

  // Account A logs out / switches account -> preview BrowserWindow MUST be physically destroyed!
  mgr.handleAccountScopeChanged({ authenticated: false, reason: "account-switch" });
  assert.equal(acctABw.isDestroyed(), true, "account switch destroys previous account preview BrowserWindow completely");
  assert.equal(mgr.getDragPreviewController().getWindow(), null);

  // Late async snapshot & favicon promises from Account A resolve AFTER account switch -> MUST be dropped!
  resolveSlowSnapA("data:image/jpeg;base64,TEVBS0VEQQ==");
  resolveSlowFavA("data:image/png;base64,TEVBS0VEQQ==");
  await new Promise((r) => setTimeout(r, 10));

  // Account B starts dragging -> brand-new BrowserWindow created, gated until Account B renders, ZERO Account A leakage!
  const dB = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-acctB", ownerConversationId: "conv-B" });
  await new Promise((r) => setTimeout(r, 10));
  mgr.movePointerDrag("main", { dragId: dB.dragId });
  assert.equal(createdWindows.length, 2, "fresh BrowserWindow created for Account B");
  const acctBBw = createdWindows[1];
  assert.notEqual(acctBBw, acctABw);
  assert.equal(acctBBw._showInactiveCalls.length, 0, "Account B preview does not showInactive before render ACK");
  acctBBw.finishLoad();
  acctBBw.deliverAllToRenderer();
  acctBBw.flushFrames();
  assert.equal(acctBBw._showInactiveCalls.length, 1);
  assert.equal(acctBBw._showInactiveCalls[0].domAtShow.title, "Account B Welcome");
  assert.equal(acctBBw._showInactiveCalls[0].domAtShow.addr, "https://welcome.acct-b.test");
  assert.equal(acctBBw._showInactiveCalls[0].domAtShow.cleared, "false");
  assert.equal(acctBBw._showInactiveCalls[0].domAtShow.snapshotSrc, "data:image/jpeg;base64,U05BUEI=");

  // Lock-screen & suspend ALSO physically destroy the preview BrowserWindow!
  for (const fn of powerListeners.get("lock-screen") || []) fn();
  assert.equal(acctBBw.isDestroyed(), true, "lock-screen destroys preview BrowserWindow cleanly");
  assert.equal(mgr.getDragPreviewController().getWindow(), null);

  // Subsequent drag after unlock recreates a fresh window, and suspend destroys it too!
  const dAfterLock = mgr.startPointerDrag("main", { kind: "cobrowser", itemId: "w-acctB", ownerConversationId: "conv-B" });
  mgr.movePointerDrag("main", { dragId: dAfterLock.dragId });
  assert.equal(createdWindows.length, 3);
  const bw3 = createdWindows[2];
  for (const fn of powerListeners.get("suspend") || []) fn();
  assert.equal(bw3.isDestroyed(), true, "suspend destroys preview BrowserWindow cleanly");

  mgr.destroyAll();
});

test("Relative grab anchor + window tab offset preservation (1st/2nd/3rd/scrolled tabs, zoom, multi-display, shortened detach threshold)", async () => {
  // 1. Chip exact grab-point preservation across left/center/right & top/bottom click positions
  const workArea = { x: 0, y: 0, width: 1920, height: 1080 };
  const tabSize = { width: 200, height: 28 };
  for (const grab of [
    { x: 12, y: 5 },
    { x: 100, y: 14 },
    { x: 176, y: 24 },
  ]) {
    const pt = { x: 900, y: 420 };
    const b = computeChipPreviewBounds({
      screenPoint: pt,
      title: "Architecture Spec",
      sourceTabSize: tabSize,
      grabOffset: grab,
      displayWorkArea: workArea,
    });
    assert.equal(b.width, 200, "chip renders at exact source tab width");
    assert.equal(b.height, 28, "chip renders at exact source tab height");
    assert.equal(pt.x - b.x, grab.x, `cursor X stays at exact grab offset ${grab.x}`);
    assert.equal(pt.y - b.y, grab.y, `cursor Y stays at exact grab offset ${grab.y}`);
  }

  // Oversized source tab clamped to [CHIP_MAX_WIDTH x CHIP_MAX_HEIGHT] proportionally keeps cursor INSIDE chip!
  const oversized = resolveDraggedTabChipMetrics({
    title: "Huge",
    sourceTabSize: { width: 400, height: 60 },
    grabOffset: { x: 340, y: 45 },
  });
  assert.equal(oversized.width, CHIP_MAX_WIDTH);
  assert.equal(oversized.height, CHIP_MAX_HEIGHT);
  assert.equal(oversized.anchorX, Math.round((340 / 400) * CHIP_MAX_WIDTH));
  assert.equal(oversized.anchorY, Math.round((45 / 60) * CHIP_MAX_HEIGHT));
  assert.ok(oversized.anchorX > 0 && oversized.anchorX < oversized.width);
  assert.ok(oversized.anchorY > 0 && oversized.anchorY < oversized.height);

  // 2. Expanded window preview dual invariants:
  //    (i) cursor stays at exact grab offset inside dragged tab
  //    (ii) dragged tab stays at exact original offset inside CoBrowser container (1st, 2nd, 3rd tab!)
  //    (iii) window <-> chip transition has ZERO pixel jump on the tab pill!
  const containerSize = { width: 760, height: 720 };
  for (const tc of [
    { label: "first-tab", tabOffset: { x: 88, y: 12 }, grab: { x: 32, y: 10 } },
    { label: "second-tab", tabOffset: { x: 294, y: 12 }, grab: { x: 110, y: 15 } },
    { label: "third-tab", tabOffset: { x: 500, y: 14 }, grab: { x: 170, y: 22 } },
  ]) {
    const pt = { x: 1100, y: 360 };
    const winLayout = computeWindowPreviewLayout({
      screenPoint: pt,
      grabOffset: tc.grab,
      sourceTabSize: tabSize,
      sourceTabOffset: tc.tabOffset,
      sourceContainerSize: containerSize,
      title: "Page",
      displayWorkArea: workArea,
      platform: "darwin",
    });
    const chipBounds = computeChipPreviewBounds({
      screenPoint: pt,
      title: "Page",
      grabOffset: tc.grab,
      sourceTabSize: tabSize,
      displayWorkArea: workArea,
    });
    assert.equal(winLayout.bounds.width, 760, `${tc.label}: preview preserves container width`);
    assert.equal(winLayout.bounds.height, 720, `${tc.label}: preview preserves container height`);
    assert.equal(winLayout.tabInsetX, tc.tabOffset.x, `${tc.label}: tab keeps exact original X offset inside virtual window`);
    assert.equal(winLayout.tabInsetY, tc.tabOffset.y, `${tc.label}: tab keeps exact original Y offset inside virtual window`);
    // Screen coordinates of tab pill inside window preview MUST equal screen coordinates of floating chat chip!
    assert.equal(winLayout.bounds.x + winLayout.tabInsetX, chipBounds.x, `${tc.label}: 0px horizontal jump on window<->chip`);
    assert.equal(winLayout.bounds.y + winLayout.tabInsetY, chipBounds.y, `${tc.label}: 0px vertical jump on window<->chip`);
    assert.equal(winLayout.tabWidth, chipBounds.width);
    assert.equal(winLayout.tabHeight, chipBounds.height);
    // Verify cursor relative to tab pill (no double counting of tabInset + grabOffset!)
    assert.equal(pt.x - (winLayout.bounds.x + winLayout.tabInsetX), tc.grab.x);
    assert.equal(pt.y - (winLayout.bounds.y + winLayout.tabInsetY), tc.grab.y);
  }

  // Wide container shrunk for smaller display keeps rightmost tab inside window AND preserves 0px window<->chip jump!
  const smallDisplay = { x: 0, y: 0, width: 1024, height: 768 };
  const shrunkPt = { x: 700, y: 240 };
  const shrunkWin = computeWindowPreviewLayout({
    screenPoint: shrunkPt,
    grabOffset: { x: 140, y: 12 },
    sourceTabSize: { width: 200, height: 28 },
    sourceTabOffset: { x: 1240, y: 12 },
    sourceContainerSize: { width: 1500, height: 900 },
    displayWorkArea: smallDisplay,
    platform: "darwin",
  });
  const shrunkChip = computeChipPreviewBounds({
    screenPoint: shrunkPt,
    grabOffset: { x: 140, y: 12 },
    sourceTabSize: { width: 200, height: 28 },
    displayWorkArea: smallDisplay,
  });
  assert.ok(shrunkWin.tabInsetX + shrunkWin.tabWidth <= shrunkWin.bounds.width - 8, "shrunk window keeps rightmost tab inside header");
  assert.equal(shrunkWin.bounds.x + shrunkWin.tabInsetX, shrunkChip.x, "0px jump even after display-shrunk compression");
  assert.equal(shrunkWin.bounds.y + shrunkWin.tabInsetY, shrunkChip.y);

  // 3. Multi-display seam vs outer edge clamping (no snap-jump across monitors!)
  const mon1 = { x: 0, y: 0, width: 1920, height: 1080 };
  const mon2 = { x: 1920, y: 0, width: 1920, height: 1080 };
  const seamChip = computeChipPreviewBounds({
    screenPoint: { x: 1890, y: 300 },
    sourceTabSize: { width: 200, height: 28 },
    grabOffset: { x: 40, y: 14 },
    displayWorkArea: mon1,
    allDisplayWorkAreas: [mon1, mon2],
  });
  assert.equal(seamChip.x, 1850, "chip straddles multi-display seam cleanly without clamping/snapping");
  const outerEdgeChip = computeChipPreviewBounds({
    screenPoint: { x: 3810, y: 300 },
    sourceTabSize: { width: 200, height: 28 },
    grabOffset: { x: 40, y: 14 },
    displayWorkArea: mon2,
    allDisplayWorkAreas: [mon1, mon2],
  });
  assert.equal(outerEdgeChip.x, 3640, "outer right desktop edge clamps gently without flipping");
  assert.equal(outerEdgeChip.y, 286, "vertical anchor stays exact when only X clamps");

  // 4. Shortened detach threshold + hysteresis + click protection (5px start threshold untouched!)
  assert.equal(DRAG_START_DISTANCE_PX, 5, "pointerdown 5px drag start threshold preserved for click/jitter safety");
  assert.equal(TAB_STRIP_DETACH_PAD_Y, 10, "vertical detach cushion shortened conservatively from 22px to 10px");
  assert.equal(TAB_STRIP_DETACH_PAD_X, 12, "horizontal detach cushion halved from 24px to 12px");
  assert.equal(TAB_STRIP_REATTACH_PAD_Y, 5, "vertical reattach cushion preserves 5px hysteresis band");
  assert.equal(TAB_STRIP_REATTACH_PAD_X, 6, "horizontal reattach cushion preserves 6px hysteresis band");

  const strip = { x: 100, y: 40, width: 420, height: 32 };
  const topMain = { windowId: "main", kind: "main" };
  // Within shortened vertical cushion (strip bottom 72 + 8 = 80 <= 82) -> stays in TAB_STRIP for reordering
  assert.equal(
    resolvePointerDragTarget({
      screenPoint: { x: 240, y: strip.y + strip.height + 8 },
      prevPhase: DRAG_PHASES.TAB_STRIP,
      sourceWindowId: "main",
      sourceTabStripRect: strip,
      topWindowHit: topMain,
    }).phase,
    DRAG_PHASES.TAB_STRIP,
  );
  // Just past shortened vertical cushion (+12px, previously still stuck inside 22px!) -> detaches immediately!
  assert.equal(
    resolvePointerDragTarget({
      screenPoint: { x: 240, y: strip.y + strip.height + 12 },
      prevPhase: DRAG_PHASES.TAB_STRIP,
      sourceWindowId: "main",
      sourceTabStripRect: strip,
      topWindowHit: topMain,
    }).phase,
    DRAG_PHASES.DETACHED_PREVIEW,
  );
  // Hysteresis band (+7px: > 5px reattach, <= 10px detach) holds DETACHED_PREVIEW without flicker!
  assert.equal(
    resolvePointerDragTarget({
      screenPoint: { x: 240, y: strip.y + strip.height + 7 },
      prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
      sourceWindowId: "main",
      sourceTabStripRect: strip,
      topWindowHit: topMain,
    }).phase,
    DRAG_PHASES.DETACHED_PREVIEW,
  );
  // Re-entering within 4px (<= 5px reattach) re-attaches cleanly to TAB_STRIP!
  assert.equal(
    resolvePointerDragTarget({
      screenPoint: { x: 240, y: strip.y + strip.height + 4 },
      prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
      sourceWindowId: "main",
      sourceTabStripRect: strip,
      topWindowHit: topMain,
    }).phase,
    DRAG_PHASES.TAB_STRIP,
  );
  // Horizontal detach just past shortened 12px cushion (+14px, previously stuck until >24px!)
  assert.equal(
    resolvePointerDragTarget({
      screenPoint: { x: strip.x + strip.width + 14, y: strip.y + 16 },
      prevPhase: DRAG_PHASES.TAB_STRIP,
      sourceWindowId: "main",
      sourceTabStripRect: strip,
      topWindowHit: topMain,
    }).phase,
    DRAG_PHASES.DETACHED_PREVIEW,
  );

  // 5. Controller captures scrolled tab offset + AuxWorkspaceManager scales by zoomFactor (1.25x)
  //    and passes --pv-tab-left/top/width/height to preview renderer (cleared on onClear!)
  const startPayloads = [];
  const win = makeFakeWindow();
  const scrolledTab = makeFakeTabElement({ left: 236, top: 62, width: 160, height: 28 });
  const dragCtrl = createCobrowserPointerTabDragController({
    win,
    getAuxApi: () => ({
      ptrDragStart: async (p) => { startPayloads.push(p); return { ok: true, dragId: "d-scroll" }; },
      ptrDragMove: async () => ({ ok: true, phase: "detached-preview" }),
      ptrDragEnd: async () => ({ ok: true, action: "cancel" }),
      ptrDragCancel: async () => ({ ok: true }),
    }),
  });
  // Container left=100, top=50 -> scrolled tab sits at offset (136, 12); click at (236+120, 62+20) -> grab (120, 20)
  dragCtrl.begin(
    { button: 0, pointerId: 1, clientX: 356, clientY: 82, screenX: 456, screenY: 182, currentTarget: scrolledTab },
    {
      getSourceTabStripRect: () => ({ x: 100, y: 50, width: 480, height: 40 }),
      getSourceContainerRect: () => ({ x: 100, y: 50, width: 640, height: 560 }),
    },
  );
  // 4px micro-jitter MUST NOT trigger drag start (5px threshold intact!)
  win.dispatch("pointermove", { pointerId: 1, buttons: 1, clientX: 359, clientY: 84, screenX: 459, screenY: 184 });
  assert.equal(startPayloads.length, 0, "4px jitter does not start drag");
  // 8px movement starts drag with exact scrolled tab geometry
  win.dispatch("pointermove", { pointerId: 1, buttons: 1, clientX: 356, clientY: 90, screenX: 456, screenY: 190 });
  assert.equal(startPayloads.length, 1);
  assert.deepEqual(startPayloads[0].sourceTabSize, { width: 160, height: 28 });
  assert.deepEqual(startPayloads[0].grabOffset, { x: 120, y: 20 });
  assert.deepEqual(startPayloads[0].sourceTabOffset, { x: 136, y: 12 });
  assert.deepEqual(startPayloads[0].sourceContainerSize, { width: 640, height: 560 });
  win.dispatch("pointerup", { pointerId: 1, clientX: 356, clientY: 90, screenX: 456, screenY: 190 });

  // End-to-end zoom=1.25 through AuxWorkspaceManager + mockPreview verifying scaled DIP offsets & zero window<->chip jump
  const shown = [];
  let pvVis = false;
  let pvMode = PREVIEW_MODES.NONE;
  let pvId = "";
  const mockPreview = {
    warm() {},
    show(o) { pvVis = true; pvMode = o.mode; pvId = o.dragId; shown.push(o); return true; },
    move() { return true; },
    hide() { pvVis = false; pvMode = PREVIEW_MODES.NONE; return true; },
    destroy() {},
    isVisible: () => pvVis,
    getCurrentDragId: () => pvId,
    getCurrentMode: () => (pvVis ? pvMode : PREVIEW_MODES.NONE),
  };
  let curPt = { x: 1300, y: 320 };
  const mockZoomMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1.25, send() {}, on() {} },
  };
  const zoomMgr = createAuxWorkspaceManager();
  zoomMgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: class {},
    appRoot: ROOT,
    getMainWindow: () => mockZoomMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    dragPreview: mockPreview,
    screen: {
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 2560, height: 1440 } }],
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Zoomed Tab", url: "https://zoom.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Zoomed Tab", url: "https://zoom.test", live: true }),
      applyBounds() {},
    },
  });
  zoomMgr.setDropSurfacesForTest({
    windowId: "main",
    docVisible: true,
    tabStripRect: { x: 20, y: 12, width: 400, height: 32 },
    chatArea: { conversationId: "c1", canAcceptRef: true, docVisible: true, rect: { x: 500, y: 20, width: 450, height: 600 } },
  });
  const dZoom = zoomMgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-zoom",
    ownerConversationId: "c1",
    sourceTabSize: { width: 160, height: 28 }, // * 1.25 => 200 x 35 DIP
    grabOffset: { x: 120, y: 16 }, // * 1.25 => 150 x 20 DIP
    sourceTabOffset: { x: 200, y: 12 }, // * 1.25 => 250 x 15 DIP
    sourceContainerSize: { width: 640, height: 560 }, // * 1.25 => 800 x 700 DIP
  });
  curPt = { x: 1500, y: 400 };
  zoomMgr.movePointerDrag("main", { dragId: dZoom.dragId });
  const winShow = shown.at(-1);
  assert.equal(winShow.mode, PREVIEW_MODES.WINDOW);
  assert.equal(winShow.tabLeft, 250, "zoomed sourceTabOffset.x scaled by 1.25");
  assert.equal(winShow.tabTop, 15, "zoomed sourceTabOffset.y scaled by 1.25");
  assert.equal(winShow.tabWidth, 200, "zoomed sourceTabSize.width scaled by 1.25");
  assert.equal(winShow.tabHeight, 35, "zoomed sourceTabSize.height scaled by 1.25");
  assert.equal(winShow.bounds.width, 800);
  assert.equal(winShow.bounds.height, 700);
  assert.equal(winShow.bounds.x, 1500 - (250 + 150));
  assert.equal(winShow.bounds.y, 400 - (15 + 20));

  // Enter chat area at exact point (800, 300) -> chip preserves exact scaled grab (150, 20) & size (200, 35)
  curPt = { x: 800, y: 300 };
  zoomMgr.movePointerDrag("main", { dragId: dZoom.dragId });
  const chipShow = shown.at(-1);
  assert.equal(chipShow.mode, PREVIEW_MODES.CHIP);
  assert.equal(chipShow.bounds.width, 200);
  assert.equal(chipShow.bounds.height, 35);
  assert.equal(chipShow.bounds.x, 800 - 150);
  assert.equal(chipShow.bounds.y, 300 - 20);
  zoomMgr.cancelPointerDrag(dZoom.dragId, "done");
  zoomMgr.destroyAll();
});

test("P2-1 & P2-2: cross-display layout compression gates reveal atomically (zero 1-frame shift, 0-IPC normal move) & multi-conv static aux excludes conv-bar", async () => {
  // 1. Real AuxWorkspaceManager + real createAuxDragPreviewController + real aux-drag-preview.html/js
  //    across Display 1 (2560x1440) -> Display 2 (1024x768) triggering tabInsetX compression!
  const html = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.html"), "utf8");
  const preloadCode = fs.readFileSync(path.join(ROOT, "bridge", "auxDragPreviewPreload.js"), "utf8");
  const previewScript = fs.readFileSync(path.join(ROOT, "bridge", "aux-drag-preview.js"), "utf8");

  let bwRef = null;
  class CrossDisplayPreviewBW {
    constructor() {
      this._destroyed = false;
      this._bounds = { x: 0, y: 0, width: 544, height: 424 };
      this._opacity = 0;
      this._events = [];
      this._didFinishLoadCbs = [];
      this._mainIpcListeners = new Map();
      this._rendererIpcListeners = new Map();
      this._outboundQueue = [];
      this._rafQueue = [];
      let rafId = 0;
      this._dom = new JSDOM(html, { url: "file:///preview.html" });
      this._dom.window.requestAnimationFrame = (cb) => {
        const id = ++rafId;
        this._rafQueue.push({ id, cb });
        return id;
      };
      this._dom.window.cancelAnimationFrame = (id) => {
        this._rafQueue = this._rafQueue.filter((item) => item.id !== id);
      };
      this._dom.window.setTimeout = () => 0;
      this._dom.window.clearTimeout = () => {};

      const fakeIpcRenderer = {
        on: (ch, fn) => {
          if (!this._rendererIpcListeners.has(ch)) this._rendererIpcListeners.set(ch, new Set());
          this._rendererIpcListeners.get(ch).add(fn);
        },
        removeListener: (ch, fn) => this._rendererIpcListeners.get(ch)?.delete(fn),
        send: (ch, data) => {
          for (const fn of this._mainIpcListeners.get(ch) || []) fn({}, data);
        },
      };
      let exposedApi = null;
      vm.runInNewContext(preloadCode, {
        require: () => ({
          contextBridge: { exposeInMainWorld: (name, api) => { if (name === "flopsDragPreview") exposedApi = api; } },
          ipcRenderer: fakeIpcRenderer,
        }),
      });
      this._dom.window.flopsDragPreview = exposedApi;
      vm.runInNewContext(previewScript, {
        window: this._dom.window,
        document: this._dom.window.document,
        URL: this._dom.window.URL,
      });

      this.webContents = {
        ipc: {
          on: (ch, fn) => {
            if (!this._mainIpcListeners.has(ch)) this._mainIpcListeners.set(ch, new Set());
            this._mainIpcListeners.get(ch).add(fn);
          },
        },
        setWindowOpenHandler() {},
        on() {},
        once: (ev, fn) => {
          if (ev === "did-finish-load") this._didFinishLoadCbs.push(fn);
        },
        send: (ch, data) => {
          this._outboundQueue.push({ ch, data });
        },
      };
      bwRef = this;
    }
    finishLoad() {
      for (const fn of this._didFinishLoadCbs.splice(0)) fn();
    }
    deliverAll() {
      const out = [];
      while (this._outboundQueue.length > 0) {
        const msg = this._outboundQueue.shift();
        out.push(msg);
        for (const fn of this._rendererIpcListeners.get(msg.ch) || []) fn({}, msg.data);
      }
      return out;
    }
    flushFrames() {
      for (let pass = 0; pass < 4 && this._rafQueue.length > 0; pass += 1) {
        const batch = this._rafQueue.splice(0);
        for (const item of batch) item.cb(pass * 16);
      }
    }
    tabLeftCss() {
      return this._dom.window.document.documentElement.style.getPropertyValue("--pv-tab-left");
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setOpacity(v) {
      this._opacity = v;
      this._events.push({ type: "opacity", v, tabLeftCss: this.tabLeftCss(), bounds: { ...this._bounds } });
    }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(b) {
      this._bounds = b;
      this._events.push({ type: "bounds", b, opacity: this._opacity, tabLeftCss: this.tabLeftCss() });
    }
    getBounds() { return this._bounds; }
    showInactive() {
      this._events.push({ type: "showInactive", opacity: this._opacity, tabLeftCss: this.tabLeftCss() });
    }
    hide() {}
    destroy() { this._destroyed = true; }
    on() {}
    loadFile() { return Promise.resolve(); }
  }

  const bigDisplay = { workArea: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 };
  const smallDisplay = { workArea: { x: 2560, y: 0, width: 1024, height: 768 }, scaleFactor: 1 };
  let curPt = { x: 1600, y: 360 };
  const mockMain = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1600, height: 960 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1600, height: 960 }),
    on() {},
    webContents: { id: 1, isDestroyed: () => false, getZoomFactor: () => 1, send() {}, on() {} },
  };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: CrossDisplayPreviewBW,
    appRoot: ROOT,
    getMainWindow: () => mockMain,
    getCursorScreenPoint: () => curPt,
    isPointOccludedByExternalApp: () => false,
    screen: {
      getDisplayNearestPoint: (pt) => (pt && pt.x >= 2560 ? smallDisplay : bigDisplay),
      getDisplayMatching: (r) => (r && r.x + r.width / 2 >= 2560 ? smallDisplay : bigDisplay),
      getPrimaryDisplay: () => bigDisplay,
      getAllDisplays: () => [bigDisplay, smallDisplay],
    },
    browserView: {
      isWindowAuxEligible: (wid) => ({ ok: true, summary: { id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Wide Tab", url: "https://wide.test", live: true } }),
      getAuxWindowSummary: (wid) => ({ id: wid, globalId: `local:${wid}`, ownerConversationId: "c1", title: "Wide Tab", url: "https://wide.test", live: true }),
      applyBounds() {},
    },
  });

  // Start dragging rightmost tab of a wide 1500x900 container on bigDisplay
  const d = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-wide",
    ownerConversationId: "c1",
    sourceTabSize: { width: 200, height: 28 },
    grabOffset: { x: 140, y: 14 },
    sourceTabOffset: { x: 1180, y: 12 },
    sourceContainerSize: { width: 1500, height: 900 },
  });
  mgr.movePointerDrag("main", { dragId: d.dragId });
  bwRef.finishLoad();
  bwRef.deliverAll();
  bwRef.flushFrames();
  const pvCtrl = mgr.getDragPreviewController();
  assert.equal(pvCtrl.isPresented(), true);
  assert.equal(bwRef.tabLeftCss(), "1180px", "big display preserves exact 1180px tabLeft");
  assert.ok(bwRef._opacity > 0.5);

  // Normal same-display dragging MUST stay 0-IPC & never drop opacity to 0!
  bwRef._events.length = 0;
  curPt = { x: 1680, y: 400 };
  mgr.movePointerDrag("main", { dragId: d.dragId });
  curPt = { x: 1740, y: 420 };
  mgr.movePointerDrag("main", { dragId: d.dragId });
  assert.equal(bwRef._outboundQueue.length, 0, "normal every-frame move sends ZERO preview IPC");
  assert.equal(pvCtrl.isPresented(), true, "normal move stays presented without re-gating");
  assert.equal(bwRef._events.some((e) => e.type === "opacity" && e.v === 0), false, "normal move never hides opacity");

  // Cross onto smaller Display 2 (1024x768) -> tabInsetX compresses -> MUST drop opacity=0 BEFORE resizing
  // and reveal ONLY after renderer updates --pv-tab-left and ACKs `aux-preview:rendered`!
  bwRef._events.length = 0;
  curPt = { x: 2900, y: 320 };
  mgr.movePointerDrag("main", { dragId: d.dragId });
  assert.equal(pvCtrl.isPresented(), false, "cross-display layout compression gates reveal until renderer ACK");
  assert.equal(bwRef._opacity, 0, "opacity dropped to 0 before mismatched resize could ever show");
  const resizeEvent = bwRef._events.find((e) => e.type === "bounds");
  assert.ok(resizeEvent && resizeEvent.opacity === 0, "setBounds ran strictly while opacity === 0 (zero 1-frame shift)");

  // Pointer continues moving while gated -> latest cursor coordinate preserved!
  curPt = { x: 2960, y: 350 };
  mgr.movePointerDrag("main", { dragId: d.dragId });
  assert.equal(pvCtrl.isPresented(), false);

  // Deliver update & flush rAF -> reveals atomically with new compressed --pv-tab-left AND latest cursor bounds!
  const sentCross = bwRef.deliverAll();
  const compressedTabLeft = sentCross.at(-1).data.tabLeft;
  assert.ok(compressedTabLeft > 0 && compressedTabLeft < 1180, `compressed tabLeft (${compressedTabLeft}px < 1180px)`);
  bwRef.flushFrames();
  assert.equal(pvCtrl.isPresented(), true, "revealed atomically after renderer ACK");
  assert.equal(bwRef.tabLeftCss(), `${compressedTabLeft}px`);
  assert.ok(bwRef._opacity > 0.5);
  const finalBounds = pvCtrl.getLastBounds();
  assert.equal(finalBounds.x + compressedTabLeft, curPt.x - 140, "cursor stays pinned at exact grabX after cross-display compression");
  assert.equal(finalBounds.y + 12, curPt.y - 14, "cursor stays pinned at exact grabY after cross-display compression");

  mgr.cancelPointerDrag(d.dragId, "done");
  mgr.destroyAll();

  // 2. P2-1 Static fallback multi-conversation aux shell excludes visible #conv-bar from sourceContainerRect!
  const staticHtml = fs.readFileSync(path.join(ROOT, "bridge", "aux-workspace-window.html"), "utf8");
  const staticJs = fs.readFileSync(path.join(ROOT, "bridge", "aux-workspace-window.js"), "utf8");
  const sdom = new JSDOM(staticHtml, { url: "file:///aux-workspace-window.html" });
  Object.defineProperty(sdom.window, "innerWidth", { value: 900, configurable: true });
  Object.defineProperty(sdom.window, "innerHeight", { value: 680, configurable: true });
  const staticStarts = [];
  let stateCb = null;
  sdom.window.flopsAuxWindow = {
    platform: "darwin",
    onState: (cb) => { stateCb = cb; return () => {}; },
    onDragState: () => () => {},
    onThemeChanged: () => () => {},
    onPtrDragFeedback: () => () => {},
    onPtrDragCancelled: () => () => {},
    ready: async () => ({ ok: true }),
    setViewportBounds: async () => ({ ok: true }),
    updateDropSurfaces: async () => ({ ok: true }),
    ptrDragStart: async (p) => { staticStarts.push(p); return { ok: true, dragId: "s-multi-1" }; },
    ptrDragMove: async () => ({ ok: true, phase: "detached-preview" }),
    ptrDragEnd: async () => ({ ok: true, action: "cancel" }),
    ptrDragCancel: async () => ({ ok: true }),
  };
  vm.runInNewContext(staticJs, {
    window: sdom.window,
    document: sdom.window.document,
    URLSearchParams: sdom.window.URLSearchParams,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    clearTimeout,
  });
  stateCb({
    auxWindowId: "aux-static-multi",
    displayMode: "active",
    showConversationBar: true,
    activeConversationId: "conv-A",
    activeItemKey: "cobrowser:w1",
    conversations: [
      { conversationId: "conv-A", title: "Conv A", itemCount: 1, active: true },
      { conversationId: "conv-B", title: "Conv B", itemCount: 1, active: false },
    ],
    items: [
      { itemKey: "cobrowser:w1", kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-A", title: "Multi Page", url: "https://multi.test" },
    ],
  });
  const convBarEl = sdom.window.document.getElementById("conv-bar");
  const innerBarEl = sdom.window.document.getElementById("inner-bar");
  const staticTab = sdom.window.document.querySelector(".aux-inner-tab");
  assert.ok(convBarEl && !convBarEl.classList.contains("is-hidden"), "multi-conv static shell shows #conv-bar");
  convBarEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 900, height: 36, right: 900, bottom: 36 });
  innerBarEl.getBoundingClientRect = () => ({ left: 0, top: 36, width: 900, height: 40, right: 900, bottom: 76 });
  staticTab.getBoundingClientRect = () => ({ left: 92, top: 44, width: 160, height: 28, right: 252, bottom: 72 });
  staticTab.dispatchEvent(new sdom.window.MouseEvent("pointerdown", { bubbles: true, button: 0, clientX: 152, clientY: 58 }));
  sdom.window.dispatchEvent(new sdom.window.MouseEvent("pointermove", { bubbles: true, buttons: 1, clientX: 152, clientY: 96 }));
  assert.equal(staticStarts.length, 1);
  assert.deepEqual({ ...staticStarts[0].sourceTabOffset }, { x: 92, y: 8 }, "static multi-conv aux excludes 36px #conv-bar from sourceTabOffset.y");
  assert.deepEqual({ ...staticStarts[0].sourceContainerSize }, { width: 900, height: 644 }, "static multi-conv aux excludes 36px #conv-bar from sourceContainerSize.height");
  assert.deepEqual({ ...staticStarts[0].grabOffset }, { x: 60, y: 14 });
  sdom.window.dispatchEvent(new sdom.window.MouseEvent("pointerup", { bubbles: true, button: 0, clientX: 152, clientY: 96 }));
});

test("In-strip horizontal-locked tab drag: translate3d(dx,0,0), vertical lock, threshold detach, re-enter, out-of-order moveSeq guard, Esc cancel & untransformed reorder rects", async () => {
  const win = makeFakeWindow();
  const baseRect = { left: 120, top: 18, width: 160, height: 30, right: 280, bottom: 48 };
  const tabEl = {
    ...makeFakeTabElement(baseRect),
    dataset: {},
    style: { transform: "" },
    getBoundingClientRect() {
      const tx = Number(this.dataset.ptrDragTx) || 0;
      return {
        left: baseRect.left + tx,
        right: baseRect.right + tx,
        top: baseRect.top,
        bottom: baseRect.bottom,
        width: baseRect.width,
        height: baseRect.height,
        x: baseRect.left + tx,
        y: baseRect.top,
      };
    },
  };

  let moveResolve1 = null;
  let moveCallCount = 0;
  const auxApi = {
    ptrDragStart: async () => ({ ok: true, dragId: "hdrag-1" }),
    ptrDragMove: (p) => {
      moveCallCount += 1;
      if (moveCallCount === 1) {
        return new Promise((r) => { moveResolve1 = r; });
      }
      // Second call is already outside strip
      return Promise.resolve({ ok: true, phase: p.screenPoint.y > 70 ? "detached-preview" : "tab-strip" });
    },
    ptrDragEnd: async () => ({ ok: true, action: "cancel" }),
    ptrDragCancel: async () => ({ ok: true }),
  };

  const ctrl = createCobrowserPointerTabDragController({ getAuxApi: () => auxApi, win });
  const stripRect = { x: 40, y: 12, width: 520, height: 38 };
  ctrl.begin(
    {
      button: 0,
      pointerId: 3,
      clientX: 160, // grabOffset.x = 40 inside [120..280]
      clientY: 32,
      screenX: 160,
      screenY: 32,
      currentTarget: tabEl,
      target: tabEl,
    },
    {
      getSourceTabStripRect: () => stripRect,
      buildStartPayload: () => ({ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-1" }),
    },
  );

  // Move horizontally +45px and vertically +6px (still within TAB_STRIP_DETACH_PAD_Y=10):
  win.dispatch("pointermove", { pointerId: 3, buttons: 1, clientX: 205, clientY: 38, screenX: 205, screenY: 38 });
  assert.equal(tabEl.dataset.tabDragMode, "in-strip", "tab enters in-strip horizontal slide mode");
  assert.equal(tabEl.dataset.ptrDragTx, "45", "horizontal translation matches exact pointer dx");
  assert.equal(tabEl.style.transform, "translate3d(45px, 0, 0)", "vertical axis strictly locked to 0px");

  // Untransformed layout rect stays at original layout position for reorder hit-testing!
  const untransformed = getUntransformedTabRect(tabEl);
  assert.equal(untransformed.left, 120);
  assert.equal(untransformed.top, 18);

  // Move vertically past detach threshold (strip bottom=50, padY=10 -> 50+10=60; y=85 exceeds!)
  win.dispatch("pointermove", { pointerId: 3, buttons: 1, clientX: 215, clientY: 85, screenX: 215, screenY: 85 });
  assert.equal(tabEl.dataset.tabDragMode, "detached", "crossing detach threshold switches tab to detached placeholder");
  assert.equal(tabEl.style.transform, "", "inline transform cleared once detached into 2D window preview");
  assert.equal(tabEl.dataset.ptrDragTx, undefined);

  // Out-of-order late IPC response from move #1 (phase="tab-strip") MUST NOT resurrect in-strip slide!
  await Promise.resolve();
  moveResolve1?.({ ok: true, phase: "tab-strip" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(tabEl.dataset.tabDragMode, "detached", "stale in-strip IPC reply ignored after detach");
  assert.equal(tabEl.style.transform, "");

  // Drag back into tab strip -> re-engages horizontal slide with vertical lock
  win.dispatch("pointermove", { pointerId: 3, buttons: 1, clientX: 190, clientY: 30, screenX: 190, screenY: 30 });
  assert.equal(tabEl.dataset.tabDragMode, "in-strip");
  assert.equal(tabEl.style.transform, "translate3d(30px, 0, 0)");

  // Escape cancels cleanly & restores transform/attributes
  win.dispatch("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
  assert.equal(tabEl.style.transform, "");
  assert.equal(tabEl.dataset.tabDragMode, undefined);
  assert.equal(tabEl.dataset.ptrDragTx, undefined);
  assert.equal(ctrl.isActive(), false);
});

test("Tear-off handoff model & manager lifecycle: visual-ready gating, opacity ramp, reduced-motion, live rollback on crash & privacy wipe", async () => {
  // 1. Pure opacity steps & tab slide delta helpers
  const steps = computeHandoffOpacitySteps({ fromOpacity: PREVIEW_OPACITY, toOpacity: 1, durationMs: HANDOFF_OPACITY_DURATION_MS });
  assert.ok(steps.length >= 6, `expected smooth multi-frame opacity ramp, got ${steps.length}`);
  assert.equal(steps[0].opacity, PREVIEW_OPACITY);
  assert.equal(steps[steps.length - 1].opacity, 1);
  for (let i = 1; i < steps.length; i += 1) {
    assert.ok(steps[i].opacity >= steps[i - 1].opacity, "opacity monotonically non-decreasing");
  }
  const reducedSteps = computeHandoffOpacitySteps({ fromOpacity: PREVIEW_OPACITY, toOpacity: 1, reducedMotion: true });
  assert.deepEqual(reducedSteps, [{ delayMs: 0, opacity: 1 }]);

  assert.equal(
    computeHandoffTabSlideDelta({ sourceTabInsetX: 280, restingTabLeft: 148, windowWidth: 920, tabWidth: 160 }),
    132,
  );
  assert.equal(
    computeHandoffTabSlideDelta({ sourceTabInsetX: 280, restingTabLeft: 148, windowWidth: 920, tabWidth: 160, reducedMotion: true }),
    0,
  );

  // 2. Full manager handoff lifecycle with mock BrowserWindow & IPC
  const createdAuxWindows = [];
  const ipcHandlers = new Map();
  const fakeIpcMain = {
    handle(ch, fn) { ipcHandlers.set(ch, fn); },
    on() {},
  };

  class HandoffFakeAux extends EventEmitter {
    constructor(opts = {}) {
      super();
      this._b = { x: opts.x || 100, y: opts.y || 100, width: opts.width || 920, height: opts.height || 660 };
      this._destroyed = false;
      this._visible = false;
      this._url = "";
      this.opacityLog = [];
      this.sentMessages = [];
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
      createdAuxWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    isVisible() { return this._visible; }
    isMinimized() { return false; }
    isFocused() { return true; }
    getBounds() { return { ...this._b }; }
    getContentBounds() { return { ...this._b }; }
    setBounds(b) { this._b = { ...b }; this.boundsLog.push({ ...b }); }
    setOpacity(v) { this.opacityLog.push(Number(v)); }
    show() { this._visible = true; this.emit("show"); }
    showInactive() { this._visible = true; this.emit("show"); }
    focus() {}
    destroy() { this._destroyed = true; this._visible = false; this.emit("closed"); }
    loadURL(u) { this._url = String(u || ""); return Promise.resolve(); }
    loadFile(p) { this._url = `file://${p}`; return Promise.resolve(); }
  }

  let previewVisible = false;
  let previewHideCalls = [];
  let previewDragId = "";
  const fakePreview = {
    warm() {},
    show(opts) { previewVisible = true; previewDragId = opts.dragId; return true; },
    move() { return true; },
    hide(opts) { previewVisible = false; previewHideCalls.push(opts || {}); return true; },
    destroy() { previewVisible = false; },
    isVisible: () => previewVisible,
    isPresented: () => previewVisible,
    isPreviewWindow: () => false,
    getWindow: () => null,
    getCurrentDragId: () => previewDragId,
    getCurrentMode: () => (previewVisible ? "window" : "none"),
  };

  let curPt = { x: 650, y: 420 };
  let applyBoundsCalls = 0;
  let mountedWhenPreviewStillVisible = false;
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

  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false, on() {} },
    BrowserWindow: HandoffFakeAux,
    screen: {
      getCursorScreenPoint: () => curPt,
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }),
      getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }],
    },
    appRoot: ROOT,
    getMainWindow: () => mainWin,
    dragPreview: fakePreview,
    handoffOpacityDurationMs: 60,
    handoffRevealSettleMs: 16,
    handoffMaxWaitMs: 400,
    isPointOccludedByExternalApp: () => false,
    browserView: {
      setAuxHostBridge() {},
      applyBounds() {
        applyBoundsCalls += 1;
        const latestAux = createdAuxWindows[createdAuxWindows.length - 1];
        if (latestAux && latestAux.isVisible() && previewVisible) {
          mountedWhenPreviewStillVisible = true;
        }
      },
      isWindowAuxEligible: (id) => ({
        ok: true,
        summary: { id, globalId: `local:${id}`, ownerConversationId: "conv-H", title: "Live Doc", url: "https://live.test", live: true },
      }),
      getAuxWindowSummary: (id) => ({
        id, globalId: `local:${id}`, ownerConversationId: "conv-H", title: "Live Doc", url: "https://live.test", live: true,
      }),
    },
  });
  mgr.registerIpcHandlers(fakeIpcMain);

  // Start drag for tab #2 (sourceTabOffset.x = 260) & drag into desktop
  const d1 = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-live-1",
    ownerConversationId: "conv-H",
    title: "Live Doc",
    url: "https://live.test",
    sourceTabStripRect: { x: 20, y: 12, width: 500, height: 38 },
    sourceTabOffset: { x: 260, y: 10 },
    sourceTabSize: { width: 160, height: 30 },
    sourceContainerSize: { width: 820, height: 620 },
    grabOffset: { x: 50, y: 14 },
    screenPoint: { x: 330, y: 36 },
  });
  curPt = { x: 650, y: 420 };
  mgr.movePointerDrag("main", { dragId: d1.dragId, screenPoint: curPt });
  assert.equal(previewVisible, true, "preview shown in DETACHED_PREVIEW");

  // Release -> creates aux window invisibly; preview MUST remain visible while aux shell loads!
  const endRes = mgr.endPointerDrag("main", { dragId: d1.dragId, screenPoint: curPt });
  assert.equal(endRes.action, "tear-off-new-aux");
  assert.equal(createdAuxWindows.length, 1);
  const aux1 = createdAuxWindows[0];
  assert.equal(previewVisible, true, "preview stays visible during async aux window load (NO premature disappearance!)");
  assert.equal(aux1.isVisible(), false, "official aux window stays hidden until shell+viewport ready");
  assert.equal(aux1.opacityLog[0], 0);

  // Even after ready-to-show fires alone, preview STILL stays up until shell+viewportBounds are ready
  aux1.emit("ready-to-show");
  assert.equal(previewVisible, true, "preview stays up past bare ready-to-show until viewport & tab pin ready");

  // Simulate aux shell booting: aux:ready -> receives aux:state WITH handoff payload -> sets viewport -> notifies handoff ready
  const auxEvent = { sender: aux1.webContents, senderFrame: aux1.webContents.mainFrame };
  await ipcHandlers.get("aux:ready")(auxEvent);
  const initStateMsg = aux1.sentMessages.find((m) => m.ch === "aux:state");
  assert.ok(initStateMsg?.data?.handoff, "initial aux:state carries handoff metadata for tab pinning");
  assert.equal(initStateMsg.data.handoff.sourceTabInsetX, 260);

  await ipcHandlers.get("aux:set-viewport-bounds")(auxEvent, { x: 0, y: 76, width: 820, height: 544 });
  await ipcHandlers.get("aux:handoff-shell-ready")(auxEvent, { dragId: d1.dragId, deltaX: 112 });

  // During warmup: aux1 is shown at imperceptible HANDOFF_WARMUP_OPACITY while preview is STILL on top,
  // and browserView.applyBounds() ran to mount the LIVE WebContentsView before swap!
  assert.equal(aux1.isVisible(), true);
  assert.equal(previewVisible, true, "preview still covers aux window during 2-frame live WebContentsView warmup");
  assert.equal(mountedWhenPreviewStillVisible, true, "live WebContentsView mounted BEFORE preview hides");
  assert.ok(aux1.opacityLog.includes(HANDOFF_WARMUP_OPACITY), "warmup used imperceptible non-zero opacity");

  // Wait for warmup settle + opacity ramp completion
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(previewVisible, false, "preview hidden & cleared right at swap");
  assert.ok(previewHideCalls.some((c) => c.clearImage === true && c.expectedDragId === d1.dragId), "preview wiped with clearImage:true");
  const playMsg = aux1.sentMessages.find((m) => m.ch === "aux:handoff-play");
  assert.ok(playMsg, "aux:handoff-play triggered horizontal tab slide");
  assert.equal(playMsg.data.reducedMotion, false);
  // Opacity log ramped smoothly from 0.84 -> 1.0
  const postWarmupOpacities = aux1.opacityLog.filter((v) => v >= PREVIEW_OPACITY);
  assert.ok(postWarmupOpacities.length >= 3, `expected smooth opacity ramp frames, got ${JSON.stringify(postWarmupOpacities)}`);
  assert.equal(postWarmupOpacities[0], PREVIEW_OPACITY);
  assert.equal(postWarmupOpacities[postWarmupOpacities.length - 1], 1);
  // Window never jumped position!
  for (const b of aux1.boundsLog) {
    assert.deepEqual(b, aux1.boundsLog[0], "aux window bounds stayed fixed throughout handoff");
  }

  // 3. Crash (render-process-gone) during handoff -> atomic rollback to main + privacy clear!
  const d2 = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "w-crash-2",
    ownerConversationId: "conv-H",
    title: "Crash Test",
    url: "https://crash.test",
    sourceTabStripRect: { x: 20, y: 12, width: 500, height: 38 },
    screenPoint: { x: 200, y: 30 },
  });
  curPt = { x: 720, y: 460 };
  mgr.movePointerDrag("main", { dragId: d2.dragId, screenPoint: curPt });
  assert.equal(previewVisible, true);
  const endCrash = mgr.endPointerDrag("main", { dragId: d2.dragId, screenPoint: curPt });
  assert.equal(endCrash.action, "tear-off-new-aux");
  const aux2 = createdAuxWindows[1];
  assert.equal(previewVisible, true);
  // Simulate shell renderer crash BEFORE ready!
  aux2.webContents.emit("render-process-gone");
  assert.equal(previewVisible, false, "preview immediately cleared on handoff crash");
  assert.equal(mgr.getGlobalSnapshot().placements["cobrowser:w-crash-2"], undefined, "live page safely rolled back to main");

  mgr.destroyAll();
});
