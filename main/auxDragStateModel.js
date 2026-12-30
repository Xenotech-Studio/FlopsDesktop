"use strict";

/**
 * Pure state/geometry model for Chrome-style pointer-driven CoBrowser tab drag.
 *
 * Design invariants:
 * 1. Zero Electron / DOM dependencies — deterministic and unit-testable.
 * 2. Strict drop/hover priority:
 *      (a) Source tab strip (with hysteresis to avoid flicker at strip edge)
 *      (b) Active visible conversation content area (ANYWHERE in `.chat-body-main`,
 *          checked BEFORE detached preview so horizontal drag from left CoBrowser
 *          directly into adjacent chat collapses smoothly without flashing preview)
 *      (c) Another app window's browser tab strip (merge / reclaim without full-pane overlay)
 *      (d) Detached translucent window preview (only when tab is lossless-transfer eligible)
 * 3. Live WebContentsView is NEVER detached or mutated during drag; only mouse-up
 *    commits an atomic placement or reference insertion.
 */

const MAIN_HOST_ID = "main";

const DRAG_START_DISTANCE_PX = 5;
const TAB_STRIP_DETACH_PAD_Y = 22;
const TAB_STRIP_DETACH_PAD_X = 24;
const TAB_STRIP_REATTACH_PAD_Y = 10;
const TAB_STRIP_REATTACH_PAD_X = 12;
const TARGET_TAB_STRIP_PAD_X = 16;
const TARGET_TAB_STRIP_PAD_Y = 18;
const CHAT_AREA_HYSTERESIS_PX = 6;

const PREVIEW_DEFAULT_WIDTH = 920;
const PREVIEW_DEFAULT_HEIGHT = 660;
const PREVIEW_MIN_WIDTH = 460;
const PREVIEW_MIN_HEIGHT = 360;
const PREVIEW_OPACITY = 0.84;
const PREVIEW_ANCHOR_X_RATIO = 0.22;
const PREVIEW_ANCHOR_Y_PX = 20;

const CHIP_HEIGHT = 30;
const CHIP_MIN_WIDTH = 116;
const CHIP_MAX_WIDTH = 240;
const CHIP_OPACITY = 0.96;
const CHIP_CURSOR_OFFSET_X = 14;
const CHIP_CURSOR_OFFSET_Y = 14;

const PREVIEW_MODES = Object.freeze({
  NONE: "none",
  WINDOW: "window",
  CHIP: "chip",
});

const DRAG_PHASES = Object.freeze({
  TAB_STRIP: "tab-strip",
  CHAT_REF: "chat-ref",
  TARGET_TAB_STRIP: "target-tab-strip",
  DETACHED_PREVIEW: "detached-preview",
  INELIGIBLE_OUTSIDE: "ineligible-outside",
});

function isFiniteRect(rect) {
  if (!rect || typeof rect !== "object") return false;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const w = Number(rect.width);
  const h = Number(rect.height);
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  );
}

function normalizeRect(rect) {
  if (!isFiniteRect(rect)) return null;
  return {
    x: Math.round(Number(rect.x)),
    y: Math.round(Number(rect.y)),
    width: Math.round(Number(rect.width)),
    height: Math.round(Number(rect.height)),
  };
}

function clientRectToScreenRect(contentBounds, clientRect, zoomFactor = 1) {
  const cb = normalizeRect(contentBounds);
  const cr = normalizeRect(clientRect);
  if (!cb || !cr) return null;
  const z = Number.isFinite(Number(zoomFactor)) && Number(zoomFactor) > 0 ? Number(zoomFactor) : 1;
  return {
    x: Math.round(cb.x + cr.x * z),
    y: Math.round(cb.y + cr.y * z),
    width: Math.max(1, Math.round(cr.width * z)),
    height: Math.max(1, Math.round(cr.height * z)),
  };
}

function pointInRect(pt, rect, padX = 0, padY = 0) {
  if (!pt || !isFiniteRect(rect)) return false;
  const x = Number(pt.x);
  const y = Number(pt.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const px = Number.isFinite(Number(padX)) ? Number(padX) : 0;
  const py = Number.isFinite(Number(padY)) ? Number(padY) : 0;
  return (
    x >= rect.x - px &&
    x <= rect.x + rect.width + px &&
    y >= rect.y - py &&
    y <= rect.y + rect.height + py
  );
}

function normalizePreviewSize(rawSize) {
  const w = Number(rawSize?.width);
  const h = Number(rawSize?.height);
  return {
    width: Math.max(
      PREVIEW_MIN_WIDTH,
      Math.min(1280, Math.round(Number.isFinite(w) && w > 0 ? w : PREVIEW_DEFAULT_WIDTH)),
    ),
    height: Math.max(
      PREVIEW_MIN_HEIGHT,
      Math.min(860, Math.round(Number.isFinite(h) && h > 0 ? h : PREVIEW_DEFAULT_HEIGHT)),
    ),
  };
}

/**
 * Compute screen-space bounds for the cursor-following translucent preview window.
 * Keeps cursor positioned over the preview window's tab header (Chrome feel) and
 * allows smooth cross-display movement without trapping on the originating screen.
 */
function computePreviewBounds({
  screenPoint,
  grabOffset = null,
  size = null,
  displayWorkArea = null,
} = {}) {
  const ptX = Number(screenPoint?.x);
  const ptY = Number(screenPoint?.y);
  const normSize = normalizePreviewSize(size);
  let width = normSize.width;
  let height = normSize.height;

  if (isFiniteRect(displayWorkArea)) {
    width = Math.min(width, Math.max(PREVIEW_MIN_WIDTH, Math.round(displayWorkArea.width * 0.92)));
    height = Math.min(height, Math.max(PREVIEW_MIN_HEIGHT, Math.round(displayWorkArea.height * 0.92)));
  }

  const rawOffsetX = Number(grabOffset?.x);
  const rawOffsetY = Number(grabOffset?.y);
  const anchorX = Number.isFinite(rawOffsetX)
    ? Math.max(48, Math.min(Math.round(width * 0.45), Math.round(rawOffsetX + 76)))
    : Math.round(width * PREVIEW_ANCHOR_X_RATIO);
  const anchorY = Number.isFinite(rawOffsetY)
    ? Math.max(12, Math.min(34, Math.round(rawOffsetY + 6)))
    : PREVIEW_ANCHOR_Y_PX;

  const x = Number.isFinite(ptX) ? Math.round(ptX - anchorX) : 120;
  const y = Number.isFinite(ptY) ? Math.round(ptY - anchorY) : 100;

  return { x, y, width, height };
}

/**
 * Compute screen-space bounds for the compact cursor-following webpage tab/chip
 * shown when hovering over a valid chat content area (replaces expanded window
 * preview with zero extra drop-hint banners).
 */
function computeChipPreviewBounds({
  screenPoint,
  title = "",
  displayWorkArea = null,
} = {}) {
  const ptX = Number(screenPoint?.x);
  const ptY = Number(screenPoint?.y);
  const rawTitle = String(title || "").trim() || "浏览器标签页";
  let textWidth = 0;
  for (let i = 0; i < Math.min(rawTitle.length, 48); i += 1) {
    const code = rawTitle.charCodeAt(i);
    textWidth += code > 0xff ? 12 : 7;
  }
  const width = Math.max(CHIP_MIN_WIDTH, Math.min(CHIP_MAX_WIDTH, Math.round(textWidth + 46)));
  const height = CHIP_HEIGHT;

  let x = Number.isFinite(ptX) ? Math.round(ptX + CHIP_CURSOR_OFFSET_X) : 120;
  let y = Number.isFinite(ptY) ? Math.round(ptY + CHIP_CURSOR_OFFSET_Y) : 100;

  if (isFiniteRect(displayWorkArea) && Number.isFinite(ptX) && Number.isFinite(ptY)) {
    const maxX = displayWorkArea.x + displayWorkArea.width - width;
    const maxY = displayWorkArea.y + displayWorkArea.height - height;
    if (x > maxX) {
      x = Math.round(ptX - width - CHIP_CURSOR_OFFSET_X);
    }
    if (y > maxY) {
      y = Math.round(ptY - height - CHIP_CURSOR_OFFSET_Y);
    }
    x = Math.max(displayWorkArea.x, Math.min(x, maxX));
    y = Math.max(displayWorkArea.y, Math.min(y, maxY));
  }

  return { x, y, width, height };
}

/**
 * Resolve the current drag hover phase from authoritative screen coordinates,
 * Z-order topmost app window, source/target tab strip rects, and main chat area rect.
 */
function resolvePointerDragTarget({
  screenPoint,
  prevPhase = DRAG_PHASES.TAB_STRIP,
  sourceWindowId = MAIN_HOST_ID,
  sourceTabStripRect = null,
  eligibleForWindowPreview = true,
  hasRefDescriptor = false,
  topWindowHit = null,
  mainChatArea = null, // { conversationId, canAcceptRef, rect: screenRect }
  mainWindowRect = null, // screenRect of mainWindow content bounds (for aux -> main reclaim when CoBrowser closed)
  targetTabStrips = null, // Map<windowId, screenRect> | Record<windowId, screenRect>
} = {}) {
  const srcId = String(sourceWindowId || MAIN_HOST_ID).trim() || MAIN_HOST_ID;
  const topId = topWindowHit?.windowId ? String(topWindowHit.windowId) : "";

  // 1. Source tab strip check (hysteresis: slightly wider while already in strip,
  //    tighter when returning from detached/chat-ref so boundary does not flicker).
  if (isFiniteRect(sourceTabStripRect) && (!topId || topId === srcId)) {
    const inStripAlready = prevPhase === DRAG_PHASES.TAB_STRIP;
    const padX = inStripAlready ? TAB_STRIP_DETACH_PAD_X : TAB_STRIP_REATTACH_PAD_X;
    const padY = inStripAlready ? TAB_STRIP_DETACH_PAD_Y : TAB_STRIP_REATTACH_PAD_Y;
    if (pointInRect(screenPoint, sourceTabStripRect, padX, padY)) {
      return {
        phase: DRAG_PHASES.TAB_STRIP,
        targetWindowId: srcId,
        targetConversationId: "",
        showPreview: false,
        previewMode: PREVIEW_MODES.NONE,
        showChatRef: false,
      };
    }
  }

  // 2. Active visible conversation content area (ANYWHERE in `.chat-body-main`,
  //    not limited to composer input). Collapses expanded window preview into a
  //    compact cursor-following webpage tab/chip pill (zero special drop-hint banner).
  const chatConvId = String(mainChatArea?.conversationId || "").trim();
  const chatCanAccept = Boolean(
    hasRefDescriptor &&
    mainChatArea &&
    mainChatArea.canAcceptRef !== false &&
    chatConvId &&
    isFiniteRect(mainChatArea.rect),
  );
  if (chatCanAccept && topId === MAIN_HOST_ID) {
    const chatPad = prevPhase === DRAG_PHASES.CHAT_REF ? CHAT_AREA_HYSTERESIS_PX : 0;
    if (pointInRect(screenPoint, mainChatArea.rect, chatPad, chatPad)) {
      return {
        phase: DRAG_PHASES.CHAT_REF,
        targetWindowId: MAIN_HOST_ID,
        targetConversationId: chatConvId,
        showPreview: true,
        previewMode: PREVIEW_MODES.CHIP,
        showChatRef: true,
      };
    }
  }

  // 3. Another app window's browser tab strip (merge into existing aux or reclaim to main).
  //    ONLY triggers when hovering the target window's tab bar itself — NEVER full viewport!
  if (eligibleForWindowPreview && topId && topId !== srcId) {
    const stripRect = targetTabStrips
      ? targetTabStrips instanceof Map
        ? targetTabStrips.get(topId)
        : targetTabStrips[topId]
      : null;
    if (isFiniteRect(stripRect) && pointInRect(screenPoint, stripRect, TARGET_TAB_STRIP_PAD_X, TARGET_TAB_STRIP_PAD_Y)) {
      return {
        phase: DRAG_PHASES.TARGET_TAB_STRIP,
        targetWindowId: topId,
        targetConversationId: "",
        showPreview: false,
        previewMode: PREVIEW_MODES.NONE,
        showChatRef: false,
      };
    }

    // 3b. Aux -> Main reclaim fallback when main window has NO open CoBrowser tab strip
    //     (e.g. CoBrowser collapsed/closed, or main is in CoWriter/CoCoder/CoPlanner/chat-only):
    //     hovering main's top chrome strip (top 54px, outside chat) OR left non-chat workspace
    //     column reclaims cleanly back to main WITHOUT showing any full-window "drop into me" overlay!
    if (topId === MAIN_HOST_ID && !isFiniteRect(stripRect) && isFiniteRect(mainWindowRect)) {
      const inTopChrome =
        Number(screenPoint?.y) >= mainWindowRect.y &&
        Number(screenPoint?.y) <= mainWindowRect.y + 54 &&
        Number(screenPoint?.x) >= mainWindowRect.x &&
        Number(screenPoint?.x) <= mainWindowRect.x + mainWindowRect.width;
      const inLeftWorkspaceColumn =
        isFiniteRect(mainChatArea?.rect) &&
        Number(screenPoint?.x) >= mainWindowRect.x &&
        Number(screenPoint?.x) < mainChatArea.rect.x &&
        Number(screenPoint?.y) >= mainWindowRect.y &&
        Number(screenPoint?.y) <= mainWindowRect.y + mainWindowRect.height;
      if (inTopChrome || inLeftWorkspaceColumn) {
        return {
          phase: DRAG_PHASES.TARGET_TAB_STRIP,
          targetWindowId: MAIN_HOST_ID,
          targetConversationId: "",
          reclaimFallback: true,
          showPreview: false,
          previewMode: PREVIEW_MODES.NONE,
          showChatRef: false,
        };
      }
    }
  }

  // 4. Detached floating translucent window preview (eligible live local tabs only).
  if (eligibleForWindowPreview) {
    return {
      phase: DRAG_PHASES.DETACHED_PREVIEW,
      targetWindowId: "",
      targetConversationId: "",
      showPreview: true,
      previewMode: PREVIEW_MODES.WINDOW,
      showChatRef: false,
    };
  }

  // 5. Ineligible tab (remote / sleeping / newtab) dragged outside strip and outside chat:
  //    never spawn a tear-off window preview, never mutate live state.
  return {
    phase: DRAG_PHASES.INELIGIBLE_OUTSIDE,
    targetWindowId: "",
    targetConversationId: "",
    showPreview: false,
    previewMode: PREVIEW_MODES.NONE,
    showChatRef: false,
  };
}

/**
 * Resolve final atomic drop action on mouse-up from the resolved drag target.
 */
function resolvePointerDragDropAction({
  phase,
  targetWindowId = "",
  targetConversationId = "",
  sourceWindowId = MAIN_HOST_ID,
  eligibleForWindowPreview = true,
  hasRefDescriptor = false,
  hasSourceReorderSlot = false,
  previewBounds = null,
  screenPoint = null,
} = {}) {
  if (phase === DRAG_PHASES.CHAT_REF) {
    if (hasRefDescriptor && targetConversationId) {
      return {
        action: "insert-chat-ref",
        targetConversationId,
      };
    }
    return { action: "cancel", reason: "chat-ref-unavailable" };
  }

  if (phase === DRAG_PHASES.TAB_STRIP) {
    return hasSourceReorderSlot
      ? { action: "commit-source-reorder" }
      : { action: "cancel", reason: "returned-to-source-strip" };
  }

  if (phase === DRAG_PHASES.TARGET_TAB_STRIP && targetWindowId && targetWindowId !== sourceWindowId) {
    if (!eligibleForWindowPreview) {
      return { action: "cancel", reason: "ineligible-for-transfer" };
    }
    if (targetWindowId === MAIN_HOST_ID) {
      return { action: "reclaim-to-main" };
    }
    return { action: "move-to-aux", targetAuxWindowId: targetWindowId };
  }

  if (phase === DRAG_PHASES.DETACHED_PREVIEW) {
    if (!eligibleForWindowPreview) {
      return { action: "cancel", reason: "ineligible-for-transfer" };
    }
    return {
      action: "tear-off-new-aux",
      bounds: normalizeRect(previewBounds),
      screenPoint: screenPoint || null,
    };
  }

  return { action: "cancel", reason: "no-valid-drop-target" };
}

module.exports = {
  MAIN_HOST_ID,
  DRAG_START_DISTANCE_PX,
  TAB_STRIP_DETACH_PAD_Y,
  TAB_STRIP_DETACH_PAD_X,
  TAB_STRIP_REATTACH_PAD_Y,
  TAB_STRIP_REATTACH_PAD_X,
  TARGET_TAB_STRIP_PAD_X,
  TARGET_TAB_STRIP_PAD_Y,
  CHAT_AREA_HYSTERESIS_PX,
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_DEFAULT_HEIGHT,
  PREVIEW_MIN_WIDTH,
  PREVIEW_MIN_HEIGHT,
  PREVIEW_OPACITY,
  CHIP_HEIGHT,
  CHIP_MIN_WIDTH,
  CHIP_MAX_WIDTH,
  CHIP_OPACITY,
  CHIP_CURSOR_OFFSET_X,
  CHIP_CURSOR_OFFSET_Y,
  PREVIEW_MODES,
  DRAG_PHASES,
  isFiniteRect,
  normalizeRect,
  clientRectToScreenRect,
  pointInRect,
  normalizePreviewSize,
  computePreviewBounds,
  computeChipPreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
};
