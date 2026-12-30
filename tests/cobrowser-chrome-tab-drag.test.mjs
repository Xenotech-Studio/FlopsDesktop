import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import {
  POINTER_DRAG_START_THRESHOLD_PX,
  createCobrowserPointerTabDragController,
} from "../src/lib/cobrowserPointerTabDrag.mjs";
import {
  registerChatDropSurface,
  getChatDropSurface,
  dispatchPointerChatRefDrop,
  publishMainChatDropSurface,
} from "../src/lib/chatDropSurfaceRegistry.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const {
  DRAG_PHASES,
  TAB_STRIP_DETACH_PAD_Y,
  TAB_STRIP_REATTACH_PAD_Y,
  clientRectToScreenRect,
  computePreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
} = require("../main/auxDragStateModel.js");

const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");
const { createAuxDragPreviewController } = require("../main/auxDragPreview.js");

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
});
