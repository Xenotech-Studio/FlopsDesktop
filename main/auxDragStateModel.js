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
 * 4. Dual relative-position invariant across BOTH window preview and chat chip:
 *      (i) Pointer stays at the exact initial pointerdown grab offset inside the dragged tab.
 *     (ii) Inside the translucent window preview, the dragged tab stays at its original
 *          offset within the source CoBrowser area (preserving left controls/padding and
 *          preceding tabs' horizontal distance), so window <-> chip transitions have 0px tab jump.
 */

const MAIN_HOST_ID = "main";

// Pointer movement threshold from pointerdown to initiate a drag (protects clicks & jitter).
const DRAG_START_DISTANCE_PX = 5;
// Extra cushion outside sourceTabStripRect before leaving TAB_STRIP into DETACHED_PREVIEW/CHAT_REF.
// Tuned conservatively (~halved from 22/24px -> 10/12px) for quicker Chrome-like tear-off
// while keeping a safe corridor for horizontal tab reordering and anti-flicker hysteresis.
const TAB_STRIP_DETACH_PAD_Y = 10;
const TAB_STRIP_DETACH_PAD_X = 12;
const TAB_STRIP_REATTACH_PAD_Y = 5;
const TAB_STRIP_REATTACH_PAD_X = 6;
const TARGET_TAB_STRIP_PAD_X = 16;
const TARGET_TAB_STRIP_PAD_Y = 18;
const CHAT_AREA_HYSTERESIS_PX = 6;

const PREVIEW_DEFAULT_WIDTH = 920;
const PREVIEW_DEFAULT_HEIGHT = 660;
const PREVIEW_MIN_WIDTH = 460;
const PREVIEW_MIN_HEIGHT = 360;
const PREVIEW_MAX_WIDTH = 1440;
const PREVIEW_MAX_HEIGHT = 1080;
const PREVIEW_OPACITY = 0.84;
const HANDOFF_OPACITY_DURATION_MS = 180;
const HANDOFF_TAB_SLIDE_DURATION_MS = 180;
const HANDOFF_WARMUP_OPACITY = 0.01;
const HANDOFF_MAX_WAIT_MS = 3500;
const HANDOFF_REVEAL_SETTLE_MS = 32;
const PREVIEW_WINDOW_TAB_INSET_X_DARWIN = 68;
const PREVIEW_WINDOW_TAB_INSET_X_DEFAULT = 13;
const PREVIEW_WINDOW_TAB_DEFAULT_INSET_Y = 7;
const PREVIEW_WINDOW_TAB_MIN_INSET_Y = 4;
const PREVIEW_WINDOW_TAB_MAX_INSET_Y = 24;

const CHIP_HEIGHT = 30;
const CHIP_MIN_HEIGHT = 24;
const CHIP_MAX_HEIGHT = 44;
const CHIP_MIN_WIDTH = 96;
const CHIP_DEFAULT_MIN_WIDTH = 116;
const CHIP_DEFAULT_MAX_WIDTH = 240;
const CHIP_MAX_WIDTH = 280;
const CHIP_OPACITY = 0.96;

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
      Math.min(PREVIEW_MAX_WIDTH, Math.round(Number.isFinite(w) && w > 0 ? w : PREVIEW_DEFAULT_WIDTH)),
    ),
    height: Math.max(
      PREVIEW_MIN_HEIGHT,
      Math.min(PREVIEW_MAX_HEIGHT, Math.round(Number.isFinite(h) && h > 0 ? h : PREVIEW_DEFAULT_HEIGHT)),
    ),
  };
}

function estimateChipWidthFromTitle(title = "") {
  const rawTitle = String(title || "").trim() || "浏览器标签页";
  let textWidth = 0;
  for (let i = 0; i < Math.min(rawTitle.length, 48); i += 1) {
    const code = rawTitle.charCodeAt(i);
    textWidth += code > 0xff ? 12 : 7;
  }
  return Math.max(CHIP_DEFAULT_MIN_WIDTH, Math.min(CHIP_DEFAULT_MAX_WIDTH, Math.round(textWidth + 46)));
}

/**
 * Single source of truth for the dragged tab pill's rendered dimensions and
 * pointer anchor offset (shared identically by compact chat chip AND expanded
 * translucent window preview's header tab pill so transitions never jump).
 */
function resolveDraggedTabChipMetrics({
  title = "",
  sourceTabSize = null,
  grabOffset = null,
} = {}) {
  const rawSrcW = Number(sourceTabSize?.width);
  const rawSrcH = Number(sourceTabSize?.height);
  const hasSourceSize = Number.isFinite(rawSrcW) && rawSrcW > 0 && Number.isFinite(rawSrcH) && rawSrcH > 0;

  const width = hasSourceSize
    ? Math.max(CHIP_MIN_WIDTH, Math.min(CHIP_MAX_WIDTH, Math.round(rawSrcW)))
    : estimateChipWidthFromTitle(title);
  const height = hasSourceSize
    ? Math.max(CHIP_MIN_HEIGHT, Math.min(CHIP_MAX_HEIGHT, Math.round(rawSrcH)))
    : CHIP_HEIGHT;

  const rawGrabX = Number(grabOffset?.x);
  const rawGrabY = Number(grabOffset?.y);
  const hasGrab = Number.isFinite(rawGrabX) && Number.isFinite(rawGrabY);

  let anchorX;
  let anchorY;
  if (hasGrab) {
    const clampedGrabX = Math.max(0, rawGrabX);
    const clampedGrabY = Math.max(0, rawGrabY);
    if (hasSourceSize && Math.round(rawSrcW) !== width) {
      // Source tab had to be clamped to [CHIP_MIN_WIDTH..CHIP_MAX_WIDTH]:
      // proportionally preserve relative horizontal grab ratio so cursor never lands outside chip.
      anchorX = Math.max(0, Math.min(width, Math.round((clampedGrabX / rawSrcW) * width)));
    } else {
      anchorX = Math.max(0, Math.min(width, Math.round(clampedGrabX)));
    }
    if (hasSourceSize && Math.round(rawSrcH) !== height) {
      anchorY = Math.max(0, Math.min(height, Math.round((clampedGrabY / rawSrcH) * height)));
    } else {
      anchorY = Math.max(0, Math.min(height, Math.round(clampedGrabY)));
    }
  } else {
    anchorX = Math.round(width / 2);
    anchorY = Math.round(height / 2);
  }

  return { width, height, anchorX, anchorY };
}

/**
 * Compute full screen-space layout for the expanded translucent window preview,
 * simultaneously preserving:
 *   1. Pointer position relative to the dragged tab (`anchorX`, `anchorY`).
 *   2. Dragged tab position relative to the virtual preview window (`tabInsetX`, `tabInsetY`)
 *      matching its original position in the source CoBrowser container (including left
 *      controls/padding, preceding tabs, and horizontal scroll state).
 */
function computeWindowPreviewLayout({
  screenPoint,
  grabOffset = null,
  sourceTabSize = null,
  sourceTabOffset = null,
  sourceContainerSize = null,
  title = "",
  size = null,
  displayWorkArea = null,
  platform = process.platform,
} = {}) {
  const ptX = Number(screenPoint?.x);
  const ptY = Number(screenPoint?.y);
  const rawContainerW = Number(sourceContainerSize?.width);
  const rawContainerH = Number(sourceContainerSize?.height);
  const hasSourceContainer =
    Number.isFinite(rawContainerW) && rawContainerW > 0 && Number.isFinite(rawContainerH) && rawContainerH > 0;

  const normSize = normalizePreviewSize(hasSourceContainer ? sourceContainerSize : size);
  let width = normSize.width;
  let height = normSize.height;

  if (isFiniteRect(displayWorkArea)) {
    width = Math.min(width, Math.max(PREVIEW_MIN_WIDTH, Math.round(displayWorkArea.width * 0.92)));
    height = Math.min(height, Math.max(PREVIEW_MIN_HEIGHT, Math.round(displayWorkArea.height * 0.92)));
  }

  const chip = resolveDraggedTabChipMetrics({ title, sourceTabSize, grabOffset });
  const maxAllowedTabWidth = Math.max(CHIP_MIN_WIDTH, width - 24);
  const tabWidth = Math.min(chip.width, maxAllowedTabWidth);
  const tabHeight = chip.height;
  const anchorX =
    tabWidth !== chip.width
      ? Math.max(0, Math.min(tabWidth, Math.round((chip.anchorX / Math.max(1, chip.width)) * tabWidth)))
      : chip.anchorX;
  const anchorY = chip.anchorY;

  const rawTabOffsetX = Number(sourceTabOffset?.x);
  const rawTabOffsetY = Number(sourceTabOffset?.y);
  const hasTabOffsetX = Number.isFinite(rawTabOffsetX);
  const hasTabOffsetY = Number.isFinite(rawTabOffsetY);

  const maxTabInsetX = Math.max(1, width - tabWidth - 8);
  let tabInsetX;
  if (hasTabOffsetX) {
    let candidateX = Math.max(1, Math.round(rawTabOffsetX));
    // Keep exact original horizontal offset whenever the tab fits inside the preview window.
    // Only compress proportionally if the source container was shrunk for a smaller display.
    if (candidateX > maxTabInsetX) {
      if (hasSourceContainer && rawContainerW > width) {
        candidateX = Math.round(candidateX * (width / rawContainerW));
      }
      candidateX = Math.max(1, Math.min(maxTabInsetX, candidateX));
    }
    tabInsetX = candidateX;
  } else {
    const fallbackX = platform === "darwin" ? PREVIEW_WINDOW_TAB_INSET_X_DARWIN : PREVIEW_WINDOW_TAB_INSET_X_DEFAULT;
    tabInsetX = Math.max(1, Math.min(maxTabInsetX, fallbackX));
  }

  const tabInsetY = hasTabOffsetY
    ? Math.max(PREVIEW_WINDOW_TAB_MIN_INSET_Y, Math.min(PREVIEW_WINDOW_TAB_MAX_INSET_Y, Math.round(rawTabOffsetY)))
    : PREVIEW_WINDOW_TAB_DEFAULT_INSET_Y;

  // Vector sum WITHOUT double counting:
  //   windowOrigin + tabInset == tabOrigin
  //   tabOrigin + anchor == screenPoint
  // => windowOrigin == screenPoint - (tabInset + anchor)
  const x = Number.isFinite(ptX) ? Math.round(ptX - (tabInsetX + anchorX)) : 120;
  const y = Number.isFinite(ptY) ? Math.round(ptY - (tabInsetY + anchorY)) : 100;

  return {
    bounds: { x, y, width, height },
    tabInsetX,
    tabInsetY,
    tabWidth,
    tabHeight,
    anchorX,
    anchorY,
  };
}

/**
 * Compute screen-space bounds for the cursor-following translucent preview window.
 */
function computePreviewBounds(options = {}) {
  return computeWindowPreviewLayout(options).bounds;
}

function pointCoveredByAnyRect(x, y, rects) {
  if (!Array.isArray(rects) || rects.length === 0) return false;
  for (const r of rects) {
    if (isFiniteRect(r) && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height) {
      return true;
    }
  }
  return false;
}

/**
 * Compute screen-space bounds for the compact cursor-following webpage tab/chip
 * shown when hovering over a valid chat content area.
 *
 * Preserves the exact initial pointerdown grab offset inside the tab body so:
 *   - cursor stays at the same relative position inside the tab pill
 *   - window <-> chip transitions have 0px tab jump
 *   - outer screen edges clamp smoothly without flipping/jumping
 *   - multi-display seams allow smooth straddling without snapping across monitors
 */
function computeChipPreviewBounds({
  screenPoint,
  title = "",
  grabOffset = null,
  sourceTabSize = null,
  displayWorkArea = null,
  allDisplayWorkAreas = null,
} = {}) {
  const ptX = Number(screenPoint?.x);
  const ptY = Number(screenPoint?.y);
  const { width, height, anchorX, anchorY } = resolveDraggedTabChipMetrics({
    title,
    sourceTabSize,
    grabOffset,
  });

  let x = Number.isFinite(ptX) ? Math.round(ptX - anchorX) : 120;
  let y = Number.isFinite(ptY) ? Math.round(ptY - anchorY) : 100;

  if (isFiniteRect(displayWorkArea) && Number.isFinite(ptX) && Number.isFinite(ptY)) {
    const minX = displayWorkArea.x;
    const maxX = displayWorkArea.x + displayWorkArea.width - width;
    const minY = displayWorkArea.y;
    const maxY = displayWorkArea.y + displayWorkArea.height - height;
    const otherAreas = Array.isArray(allDisplayWorkAreas)
      ? allDisplayWorkAreas.filter(
          (r) =>
            isFiniteRect(r) &&
            !(
              r.x === displayWorkArea.x &&
              r.y === displayWorkArea.y &&
              r.width === displayWorkArea.width &&
              r.height === displayWorkArea.height
            ),
        )
      : [];

    // Smooth edge clamping (NEVER flip): only clamp an edge if no adjacent display covers it.
    if (x < minX && !pointCoveredByAnyRect(x, ptY, otherAreas)) {
      x = minX;
    } else if (x > maxX && !pointCoveredByAnyRect(x + width - 1, ptY, otherAreas)) {
      x = Math.max(minX, maxX);
    }

    if (y < minY && !pointCoveredByAnyRect(ptX, y, otherAreas)) {
      y = minY;
    } else if (y > maxY && !pointCoveredByAnyRect(ptX, y + height - 1, otherAreas)) {
      y = Math.max(minY, maxY);
    }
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
      return { action: "blocked", reason: "ineligible-for-transfer" };
    }
    return {
      action: "tear-off-new-aux",
      bounds: normalizeRect(previewBounds),
      screenPoint: screenPoint || null,
    };
  }

  if (phase === DRAG_PHASES.INELIGIBLE_OUTSIDE) {
    return { action: "blocked", reason: "ineligible-for-transfer" };
  }

  return { action: "cancel", reason: "no-valid-drop-target" };
}

/**
 * Pure opacity ramp schedule for seamless tear-off handoff from translucent
 * preview (`PREVIEW_OPACITY`) to opaque live auxiliary window (`1.0`).
 * Respects `reducedMotion` by collapsing directly to a single final frame.
 */
function computeHandoffOpacitySteps({
  fromOpacity = PREVIEW_OPACITY,
  toOpacity = 1,
  durationMs = HANDOFF_OPACITY_DURATION_MS,
  reducedMotion = false,
  frameMs = 16,
} = {}) {
  const start = Math.max(0.05, Math.min(1, Number.isFinite(Number(fromOpacity)) ? Number(fromOpacity) : PREVIEW_OPACITY));
  const end = Math.max(start, Math.min(1, Number.isFinite(Number(toOpacity)) ? Number(toOpacity) : 1));
  const dur = Math.max(0, Math.round(Number(durationMs) || 0));
  if (reducedMotion || dur <= 0 || Math.abs(end - start) < 0.005) {
    return [{ delayMs: 0, opacity: end }];
  }
  const stepMs = Math.max(8, Math.round(Number(frameMs) || 16));
  const stepCount = Math.max(2, Math.ceil(dur / stepMs));
  const frames = [];
  for (let i = 0; i <= stepCount; i += 1) {
    const progress = i / stepCount;
    const eased = 1 - Math.pow(1 - progress, 3); // easeOutCubic
    const delayMs = i === stepCount ? dur : Math.round(progress * dur);
    const opacity = i === stepCount ? end : Number((start + (end - start) * eased).toFixed(4));
    frames.push({ delayMs, opacity });
  }
  return frames;
}

/**
 * Pure horizontal initial translateX delta for the newly detached tab inside
 * the official aux window's tab bar so it begins at the exact horizontal
 * coordinate of the preview window's tab pill and glides smoothly to 0.
 */
function computeHandoffTabSlideDelta({
  sourceTabInsetX,
  restingTabLeft,
  windowWidth,
  tabWidth = 160,
  reducedMotion = false,
} = {}) {
  if (reducedMotion) return 0;
  const srcX = Number(sourceTabInsetX);
  const restX = Number(restingTabLeft);
  if (!Number.isFinite(srcX) || !Number.isFinite(restX)) return 0;
  const winW = Number(windowWidth);
  const tabW = Number.isFinite(Number(tabWidth)) && Number(tabWidth) > 0 ? Number(tabWidth) : 160;
  let targetStartX = Math.round(srcX);
  if (Number.isFinite(winW) && winW > 0) {
    const maxStartX = Math.max(1, Math.round(winW - tabW - 8));
    targetStartX = Math.max(1, Math.min(maxStartX, targetStartX));
  }
  const delta = Math.round(targetStartX - restX);
  return Math.abs(delta) <= 1 ? 0 : delta;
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
  PREVIEW_MAX_WIDTH,
  PREVIEW_MAX_HEIGHT,
  PREVIEW_OPACITY,
  HANDOFF_OPACITY_DURATION_MS,
  HANDOFF_TAB_SLIDE_DURATION_MS,
  HANDOFF_WARMUP_OPACITY,
  HANDOFF_MAX_WAIT_MS,
  HANDOFF_REVEAL_SETTLE_MS,
  PREVIEW_WINDOW_TAB_INSET_X_DARWIN,
  PREVIEW_WINDOW_TAB_INSET_X_DEFAULT,
  PREVIEW_WINDOW_TAB_DEFAULT_INSET_Y,
  PREVIEW_WINDOW_TAB_MIN_INSET_Y,
  PREVIEW_WINDOW_TAB_MAX_INSET_Y,
  CHIP_HEIGHT,
  CHIP_MIN_HEIGHT,
  CHIP_MAX_HEIGHT,
  CHIP_MIN_WIDTH,
  CHIP_DEFAULT_MIN_WIDTH,
  CHIP_DEFAULT_MAX_WIDTH,
  CHIP_MAX_WIDTH,
  CHIP_OPACITY,
  PREVIEW_MODES,
  DRAG_PHASES,
  isFiniteRect,
  normalizeRect,
  clientRectToScreenRect,
  pointInRect,
  normalizePreviewSize,
  resolveDraggedTabChipMetrics,
  computeWindowPreviewLayout,
  computePreviewBounds,
  computeChipPreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
  computeHandoffOpacitySteps,
  computeHandoffTabSlideDelta,
};
