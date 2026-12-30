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
  computePreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
} = require("../main/auxDragStateModel.js");

const { createAuxWorkspaceManager } = require("../main/auxWorkspaceManager.js");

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

test("auxDragStateModel: hysteresis between source tab strip and detached preview", () => {
  const strip = { x: 100, y: 50, width: 420, height: 34 };
  const topMain = { windowId: "main", kind: "main" };

  // Slightly below tab strip (within detach pad) stays in tab-strip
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
  assert.equal(stillInStrip.showPreview, false);

  // Past detach pad -> enters detached-preview immediately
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

  // Moving slightly back up (outside tighter reattach pad, inside wider detach pad)
  // stays detached -> hysteresis prevents boundary flicker!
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
  assert.equal(hysteresisHold.showPreview, true);

  // Back inside reattach pad -> snaps back to tab-strip and hides preview
  const reattached = resolvePointerDragTarget({
    screenPoint: { x: 220, y: strip.y + strip.height + TAB_STRIP_REATTACH_PAD_Y - 2 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
  });
  assert.equal(reattached.phase, DRAG_PHASES.TAB_STRIP);
  assert.equal(reattached.showPreview, false);
});

test("auxDragStateModel: direct drag into ANY chat area collapses preview without flashing; leaving restores preview", () => {
  const strip = { x: 40, y: 50, width: 460, height: 34 };
  const chatArea = {
    conversationId: "conv-A",
    canAcceptRef: true,
    rect: { x: 520, y: 40, width: 520, height: 760 },
  };
  const topMain = { windowId: "main", kind: "main" };

  // 1. Horizontal drag straight from CoBrowser strip into message list (NOT composer box!)
  const directToChat = resolvePointerDragTarget({
    screenPoint: { x: 640, y: 120 }, // upper message area, far from bottom composer!
    prevPhase: DRAG_PHASES.TAB_STRIP,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
    mainChatArea: chatArea,
  });
  assert.equal(directToChat.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(directToChat.targetConversationId, "conv-A");
  assert.equal(directToChat.showPreview, false);
  assert.equal(directToChat.showChatRef, true);

  // 2. Detached preview moving INTO chat area collapses preview immediately
  const fromDetachedToChat = resolvePointerDragTarget({
    screenPoint: { x: 700, y: 300 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: topMain,
    mainChatArea: chatArea,
  });
  assert.equal(fromDetachedToChat.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(fromDetachedToChat.showPreview, false);

  // 3. Leaving chat area out onto desktop restores preview immediately
  const leftChat = resolvePointerDragTarget({
    screenPoint: { x: 1200, y: 300 },
    prevPhase: DRAG_PHASES.CHAT_REF,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: null,
    mainChatArea: chatArea,
  });
  assert.equal(leftChat.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(leftChat.showPreview, true);
  assert.equal(leftChat.showChatRef, false);
});

test("auxDragStateModel: respects locked/read-only chat, z-order occlusion, target tab-strip merge, and ineligible tabs", () => {
  const strip = { x: 40, y: 50, width: 460, height: 34 };
  const chatRect = { x: 520, y: 40, width: 520, height: 760 };

  // Locked conversation (`canAcceptRef: false`) does NOT trigger chat-ref
  const lockedChat = resolvePointerDragTarget({
    screenPoint: { x: 640, y: 200 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: { windowId: "main", kind: "main" },
    mainChatArea: { conversationId: "conv-locked", canAcceptRef: false, rect: chatRect },
  });
  assert.equal(lockedChat.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(lockedChat.showChatRef, false);

  // Z-order: if aux-1 sits ON TOP of main's chat area at cursor point, do NOT drop into occluded chat!
  const occludedByAux = resolvePointerDragTarget({
    screenPoint: { x: 640, y: 200 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: { windowId: "aux-1", kind: "aux" },
    mainChatArea: { conversationId: "conv-A", canAcceptRef: true, rect: chatRect },
    targetTabStrips: { "aux-1": { x: 560, y: 80, width: 400, height: 36 } },
  });
  // Cursor at y=200 is over aux-1 viewport (NOT its tab strip y=80..116) -> no "drop into me" state!
  assert.equal(occludedByAux.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(occludedByAux.showChatRef, false);

  // Hovering directly over aux-1's TAB STRIP snaps to target-tab-strip merge
  const overAuxTabStrip = resolvePointerDragTarget({
    screenPoint: { x: 640, y: 96 },
    prevPhase: DRAG_PHASES.DETACHED_PREVIEW,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: true,
    hasRefDescriptor: true,
    topWindowHit: { windowId: "aux-1", kind: "aux" },
    mainChatArea: { conversationId: "conv-A", canAcceptRef: true, rect: chatRect },
    targetTabStrips: { "aux-1": { x: 560, y: 80, width: 400, height: 36 } },
  });
  assert.equal(overAuxTabStrip.phase, DRAG_PHASES.TARGET_TAB_STRIP);
  assert.equal(overAuxTabStrip.targetWindowId, "aux-1");
  assert.equal(overAuxTabStrip.showPreview, false);

  // Ineligible tab (remote/sleeping/newtab) dragged outside strip & chat NEVER shows tear-off preview
  const ineligible = resolvePointerDragTarget({
    screenPoint: { x: 200, y: 400 },
    prevPhase: DRAG_PHASES.TAB_STRIP,
    sourceWindowId: "main",
    sourceTabStripRect: strip,
    eligibleForWindowPreview: false,
    hasRefDescriptor: true,
    topWindowHit: { windowId: "main", kind: "main" },
  });
  assert.equal(ineligible.phase, DRAG_PHASES.INELIGIBLE_OUTSIDE);
  assert.equal(ineligible.showPreview, false);
});

test("auxDragStateModel: drop action priority and preview bounds across monitors", () => {
  const b = computePreviewBounds({
    screenPoint: { x: 2100, y: 300 },
    grabOffset: { x: 40, y: 12 },
    size: { width: 900, height: 640 },
    displayWorkArea: { x: 1440, y: 0, width: 1920, height: 1080 },
  });
  assert.equal(b.width, 900);
  assert.equal(b.height, 640);
  assert.ok(b.x > 1440, "preview tracks cursor onto secondary display");

  assert.deepEqual(
    resolvePointerDragDropAction({
      phase: DRAG_PHASES.CHAT_REF,
      targetConversationId: "conv-B",
      hasRefDescriptor: true,
    }),
    { action: "insert-chat-ref", targetConversationId: "conv-B" },
  );
  assert.deepEqual(
    resolvePointerDragDropAction({
      phase: DRAG_PHASES.TAB_STRIP,
      hasSourceReorderSlot: true,
    }),
    { action: "commit-source-reorder" },
  );
  assert.deepEqual(
    resolvePointerDragDropAction({
      phase: DRAG_PHASES.TAB_STRIP,
      hasSourceReorderSlot: false,
    }),
    { action: "cancel", reason: "returned-to-source-strip" },
  );
  assert.deepEqual(
    resolvePointerDragDropAction({
      phase: DRAG_PHASES.TARGET_TAB_STRIP,
      targetWindowId: "main",
      sourceWindowId: "aux-1",
      eligibleForWindowPreview: true,
    }),
    { action: "reclaim-to-main" },
  );
  assert.deepEqual(
    resolvePointerDragDropAction({
      phase: DRAG_PHASES.TARGET_TAB_STRIP,
      targetWindowId: "aux-2",
      sourceWindowId: "main",
      eligibleForWindowPreview: true,
    }),
    { action: "move-to-aux", targetAuxWindowId: "aux-2" },
  );
  const tearOff = resolvePointerDragDropAction({
    phase: DRAG_PHASES.DETACHED_PREVIEW,
    eligibleForWindowPreview: true,
    previewBounds: b,
    screenPoint: { x: 2100, y: 300 },
  });
  assert.equal(tearOff.action, "tear-off-new-aux");
  assert.deepEqual(tearOff.bounds, b);
});

test("cobrowserPointerTabDrag controller: threshold, click suppression, Escape/blur cancel, and reorder commit", async () => {
  const win = makeFakeWindow();
  const calls = [];
  let movePhase = "tab-strip";
  let endAction = "commit-source-reorder";
  const auxApi = {
    ptrDragStart: async (p) => {
      calls.push(["start", p]);
      return { ok: true, dragId: "ptr-1", eligible: true, phase: "tab-strip" };
    },
    ptrDragMove: async (p) => {
      calls.push(["move", p]);
      return { ok: true, phase: movePhase };
    },
    ptrDragEnd: async (p) => {
      calls.push(["end", p]);
      return { ok: true, action: endAction };
    },
    ptrDragCancel: async (id, reason) => {
      calls.push(["cancel", id, reason]);
      return { ok: true };
    },
  };

  const ctrl = createCobrowserPointerTabDragController({ getAuxApi: () => auxApi, win });
  const tabEl = {
    getBoundingClientRect: () => ({ left: 100, top: 20, width: 140, height: 30 }),
    setPointerCapture() {},
    hasPointerCapture: () => true,
    releasePointerCapture() {},
  };

  // 1. Click (< 5px movement) NEVER triggers drag or click suppression!
  let suppressStarts = 0;
  ctrl.begin(
    { button: 0, pointerId: 1, clientX: 120, clientY: 30, currentTarget: tabEl, target: tabEl },
    { onSuppressClickStart: () => { suppressStarts += 1; } },
  );
  win.dispatch("pointermove", { pointerId: 1, clientX: 122, clientY: 31, screenX: 122, screenY: 31 });
  win.dispatch("pointerup", { pointerId: 1, clientX: 122, clientY: 31, screenX: 122, screenY: 31 });
  assert.equal(suppressStarts, 0);
  assert.equal(calls.length, 0);
  assert.equal(win.listenerCount("pointermove"), 0);

  // 2. Drag past threshold + reorder commit inside tab strip
  let committedSlot = null;
  let lastVisualSlot = null;
  ctrl.begin(
    { button: 0, pointerId: 2, clientX: 120, clientY: 30, currentTarget: tabEl, target: tabEl },
    {
      buildStartPayload: () => ({ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-1" }),
      computeReorderSlot: () => ({ index: 2, left: 260, toIndexAfterRemoval: 1 }),
      onReorderSlotChange: (s) => { lastVisualSlot = s; },
      onReorderCommit: (s) => { committedSlot = s; },
      onSuppressClickStart: () => { suppressStarts += 1; },
    },
  );
  win.dispatch("pointermove", {
    pointerId: 2,
    clientX: 120 + POINTER_DRAG_START_THRESHOLD_PX + 10,
    clientY: 30,
    screenX: 235,
    screenY: 130,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(suppressStarts, 1);
  assert.equal(lastVisualSlot?.index, 2);

  // Transition to detached-preview clears reorder indicator immediately!
  movePhase = "detached-preview";
  win.dispatch("pointermove", { pointerId: 2, clientX: 250, clientY: 220, screenX: 350, screenY: 320 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lastVisualSlot, null);

  // Return to tab-strip restores slot and mouseup commits reorder
  movePhase = "tab-strip";
  win.dispatch("pointermove", { pointerId: 2, clientX: 240, clientY: 30, screenX: 340, screenY: 130 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lastVisualSlot?.index, 2);
  win.dispatch("pointerup", { pointerId: 2, clientX: 240, clientY: 30, screenX: 340, screenY: 130 });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(committedSlot?.index, 2);

  // 3. Escape cancels losslessly without calling end
  calls.length = 0;
  ctrl.begin(
    { button: 0, pointerId: 3, clientX: 120, clientY: 30, currentTarget: tabEl, target: tabEl },
    { buildStartPayload: () => ({ kind: "cobrowser", itemId: "w1", ownerConversationId: "conv-1" }) },
  );
  win.dispatch("pointermove", { pointerId: 3, clientX: 200, clientY: 160, screenX: 300, screenY: 260 });
  await new Promise((r) => setTimeout(r, 10));
  win.dispatch("keydown", { key: "Escape", preventDefault() {}, stopPropagation() {} });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(calls.some((c) => c[0] === "cancel" && c[2] === "escape"));
  assert.ok(!calls.some((c) => c[0] === "end"));

  // 4. Interactive descendant (close button) does NOT start drag
  const closeBtn = { closest: () => closeBtn };
  const startedOnClose = ctrl.begin(
    { button: 0, pointerId: 4, clientX: 220, clientY: 30, currentTarget: tabEl, target: closeBtn },
    {},
  );
  assert.equal(startedOnClose, false);
});

test("chatDropSurfaceRegistry: routes strictly to target conversation and guards active surface ownership", () => {
  const received = [];
  const offA = registerChatDropSurface("conv-A", {
    isActive: () => false,
    commitRefDrop: (ref) => { received.push(["conv-A", ref]); return true; },
  });
  const offB = registerChatDropSurface("conv-B", {
    isActive: () => true,
    commitRefDrop: (ref, pt) => { received.push(["conv-B", ref, pt]); return true; },
  });

  const ok = dispatchPointerChatRefDrop({
    targetConversationId: "conv-B",
    refDescriptor: { kind: "browser_tab_full", windowId: "dev:w1", url: "https://example.com", title: "Example" },
    clientPoint: { x: 600, y: 500 },
  });
  assert.equal(ok, true);
  assert.equal(received.length, 1);
  assert.equal(received[0][0], "conv-B");

  // Active surface owner guard: stale panel cleanup must NOT clear newly active panel's surface!
  const published = [];
  const fakeAux = { updateDropSurfaces: async (p) => published.push(p) };
  const ownerA = {};
  const ownerB = {};
  publishMainChatDropSurface(fakeAux, ownerA, { conversationId: "conv-A", canAcceptRef: true, rect: { x: 1, y: 1, width: 100, height: 100 } });
  publishMainChatDropSurface(fakeAux, ownerB, { conversationId: "conv-B", canAcceptRef: true, rect: { x: 1, y: 1, width: 100, height: 100 } });
  publishMainChatDropSurface(fakeAux, ownerA, null); // stale unmount of A!
  assert.equal(published.length, 2, "stale panel cleanup must not wipe active panel B's chat surface");
  publishMainChatDropSurface(fakeAux, ownerB, null);
  assert.equal(published.length, 3);
  assert.equal(published[2].chatArea, null);

  offA();
  offB();
});

test("auxWorkspaceManager pointer drag lifecycle: preview show/hide/restore, chat-ref drop, and zero other-window overlay broadcast", () => {
  const sentMain = [];
  const previewOps = [];
  let previewVisible = false;
  let previewDragId = "";
  const mockPreview = {
    warm: () => previewOps.push(["warm"]),
    show: (p) => { previewVisible = true; previewDragId = p.dragId; previewOps.push(["show", p]); return true; },
    updateSnapshot: (id, img) => { previewOps.push(["snapshot", id, img]); return true; },
    move: (b) => { previewOps.push(["move", b]); return true; },
    hide: (opts) => { previewVisible = false; if (opts?.clearImage) previewDragId = ""; previewOps.push(["hide", opts]); return true; },
    destroy: () => { previewVisible = false; previewOps.push(["destroy"]); },
    isVisible: () => previewVisible,
    isPreviewWindow: () => false,
    getCurrentDragId: () => previewDragId,
  };
  const mockMainWin = {
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    on: () => {},
    webContents: {
      isDestroyed: () => false,
      send: (ch, data) => sentMain.push([ch, data]),
    },
  };
  const mgr = createAuxWorkspaceManager();
  mgr.configure({
    app: { isPackaged: false },
    getMainWindow: () => mockMainWin,
    dragPreview: mockPreview,
    usePayloadScreenPoint: true,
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
      getAuxWindowSummary: (wid) => ({
        id: wid,
        globalId: `localdev:${wid}`,
        ownerConversationId: "conv-owner",
        title: "Live Page",
        url: "https://example.test/page",
        live: true,
      }),
      captureAuxPreviewSnapshot: async () => "data:image/jpeg;base64,FAKEIMG",
      applyBounds: () => {},
    },
  });

  mgr.setDropSurfacesForTest({
    windowId: "main",
    tabStripRect: { x: 20, y: 12, width: 480, height: 34 },
    chatArea: {
      conversationId: "conv-target",
      canAcceptRef: true,
      rect: { x: 540, y: 20, width: 620, height: 760 },
    },
  });

  const started = mgr.startPointerDrag("main", {
    kind: "cobrowser",
    itemId: "win-live-1",
    ownerConversationId: "conv-owner",
    title: "Live Page",
    url: "https://example.test/page",
    screenPoint: { x: 100, y: 26 },
  });
  assert.equal(started.ok, true);
  assert.equal(started.eligible, true);
  // Crucially: NO legacy `aux:drag-state` full-window overlay broadcast!
  assert.equal(sentMain.filter(([ch]) => ch === "aux:drag-state").length, 0);

  // Move below strip -> detached-preview appears!
  const m1 = mgr.movePointerDrag("main", { dragId: started.dragId, screenPoint: { x: 200, y: 220 } });
  assert.equal(m1.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(previewVisible, true);

  // Move into message list area (NOT composer) -> preview hides immediately + chat feedback sent!
  const m2 = mgr.movePointerDrag("main", { dragId: started.dragId, screenPoint: { x: 700, y: 140 } });
  assert.equal(m2.phase, DRAG_PHASES.CHAT_REF);
  assert.equal(m2.targetConversationId, "conv-target");
  assert.equal(previewVisible, false);

  // Move back out -> preview restores!
  const m3 = mgr.movePointerDrag("main", { dragId: started.dragId, screenPoint: { x: 200, y: 260 } });
  assert.equal(m3.phase, DRAG_PHASES.DETACHED_PREVIEW);
  assert.equal(previewVisible, true);

  // Move back into chat area and release -> commits chat ref to conv-target, zero aux window created!
  mgr.movePointerDrag("main", { dragId: started.dragId, screenPoint: { x: 700, y: 200 } });
  const ended = mgr.endPointerDrag("main", { dragId: started.dragId, screenPoint: { x: 700, y: 200 } });
  assert.equal(ended.action, "insert-chat-ref");
  assert.equal(ended.targetConversationId, "conv-target");
  assert.equal(mgr.getGlobalSnapshot().auxWindows.length, 0, "dropping into chat must NOT tear off an aux window");
  const commitMsg = sentMain.find(([ch]) => ch === "aux:ptr-drag-commit-chat-ref");
  assert.ok(commitMsg, "main renderer received chat ref commit");
  assert.equal(commitMsg[1].targetConversationId, "conv-target");
  assert.equal(commitMsg[1].refDescriptor.windowId, "localdev:win-live-1");
});

test("UI overlay scope regression: zero full-pane 'drop into me' overlays while preserving file/other-tab drag feedback", () => {
  const auxRootSrc = fs.readFileSync(path.join(ROOT, "src/components/AuxWorkspaceWindowRoot.jsx"), "utf8");
  const indexSrc = fs.readFileSync(path.join(ROOT, "src/index.js"), "utf8");
  const cobrowserSrc = fs.readFileSync(path.join(ROOT, "src/components/CobrowserPane.jsx"), "utf8");
  const chatPanelSrc = fs.readFileSync(path.join(ROOT, "src/components/ChatConversationPanel.jsx"), "utf8");
  const miniComposerSrc = fs.readFileSync(path.join(ROOT, "src/components/MiniSlateComposer.jsx"), "utf8");
  const sidebarSrc = fs.readFileSync(path.join(ROOT, "src/components/ConversationSidebar.jsx"), "utf8");

  // Removed "drop into me" overlays for web tab drags:
  assert.doesNotMatch(auxRootSrc, /id="drop-overlay"/);
  assert.doesNotMatch(auxRootSrc, /松手将「.*」放入此辅助窗口/);
  assert.doesNotMatch(indexSrc, /app-aux-reclaim-drop-overlay/);
  assert.doesNotMatch(cobrowserSrc, /cobrowser-aux-tearoff-drop-zone/);

  // Preserved necessary feedbacks for other drag types:
  assert.match(chatPanelSrc, /chat-file-drop-overlay/);
  assert.match(chatPanelSrc, /chat-webtab-ref-hint/);
  assert.match(miniComposerSrc, /handleTabDragOver/);
  assert.match(miniComposerSrc, /updatePointerTabDropCaret/);
  assert.match(sidebarSrc, /is-drop-target/);
});
