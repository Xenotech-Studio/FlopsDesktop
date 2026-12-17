/**
 * Pure + DOM-attachable click-vs-drag outside-close controller for ConversationSidebar.
 *
 * Why this exists:
 * Closing the sidebar on `mousedown` makes it impossible to drag a top conversation tab
 * (on the right) into a sidebar project/folder, because the drawer collapses before HTML5
 * `dragstart` can even begin.
 *
 * Semantics enforced:
 * 1. Pressing down (`pointerdown` / `mousedown`) outside the sidebar NEVER closes it.
 * 2. Starting a drag outside (pointer movement > threshold, HTML5 `dragstart`, or text selection)
 *    and releasing anywhere — inside the sidebar, back outside, or cancelled via Esc — NEVER closes it.
 * 3. Starting inside the sidebar and dragging out to release outside (e.g. selecting search text)
 *    NEVER closes it.
 * 4. Normal outside tap/click (primary button or touch, started outside & not exempt, stayed within
 *    drag threshold, no drag/new selection, released outside & not exempt, no blocking modal) closes
 *    on release (`click`, with `pointerup`/`mouseup` fallback for touch/non-click targets).
 * 5. Exempt controls (the top-left sidebar toggle button and visible modals/popovers) never race
 *    with outside-close.
 */

export const OUTSIDE_CLOSE_DRAG_THRESHOLD_PX = 6;
export const OUTSIDE_CLOSE_DRAG_GUARD_MS = 250;
export const OUTSIDE_CLOSE_SUPPRESS_CLICK_MS = 250;

const DEFAULT_EXEMPT_SELECTOR = [
  '.conversation-icon-btn[aria-label="全部对话"]',
  '[data-sidebar-outside-ignore]',
  '[role="dialog"]',
  '[aria-modal="true"]',
  '.project-folder-modal',
  '.project-folder-modal-backdrop',
  '.delete-conv-modal',
  '.delete-conv-modal-backdrop',
  '.conversation-tab-context-menu',
  '.new-conv-menu-popover',
  '.new-conv-submenu-popover',
].join(', ');

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function readSelectionText(doc) {
  try {
    const view = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
    const sel = view?.getSelection?.();
    if (!sel || sel.isCollapsed) return '';
    return String(sel.toString() || '');
  } catch {
    return '';
  }
}

function targetContains(container, target, event) {
  if (!container) return false;
  try {
    if (target && typeof container.contains === 'function' && container.contains(target)) {
      return true;
    }
    if (event && typeof event.composedPath === 'function') {
      const path = event.composedPath();
      if (Array.isArray(path) && path.includes(container)) return true;
    }
  } catch {
    /* ignore */
  }
  return false;
}

function isExemptTarget(target, exemptSelector) {
  if (!target || typeof target.closest !== 'function') return false;
  try {
    return Boolean(target.closest(exemptSelector));
  } catch {
    return false;
  }
}

function isPrimaryButton(event) {
  if (!event) return true;
  // Touch / pen pointer events may report button === 0 or -1 on move; on down, primary is 0.
  if (typeof event.button === 'number' && event.button !== 0) return false;
  return true;
}

function extractPoint(event) {
  const x = typeof event?.clientX === 'number' && Number.isFinite(event.clientX) ? event.clientX : null;
  const y = typeof event?.clientY === 'number' && Number.isFinite(event.clientY) ? event.clientY : null;
  return { x, y };
}

function exceedsThreshold(start, end, thresholdPx) {
  if (start.x == null || start.y == null || end.x == null || end.y == null) return false;
  return Math.hypot(end.x - start.x, end.y - start.y) > thresholdPx;
}

/**
 * Create a self-contained outside-close controller.
 * Returns `{ attach(), detach(), getState(), ...handlers }` for easy DOM wiring and unit testing.
 */
export function createSidebarOutsideCloseController({
  getRootEl,
  onClose,
  isOpen = () => true,
  hasBlockingModal = () => false,
  exemptSelector = DEFAULT_EXEMPT_SELECTOR,
  dragThresholdPx = OUTSIDE_CLOSE_DRAG_THRESHOLD_PX,
  dragGuardMs = OUTSIDE_CLOSE_DRAG_GUARD_MS,
  suppressClickMs = OUTSIDE_CLOSE_SUPPRESS_CLICK_MS,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  now = defaultNow,
  scheduleFallback = (fn) => setTimeout(fn, 0),
  cancelFallback = (id) => clearTimeout(id),
} = {}) {
  let attached = false;
  let activeGesture = null;
  let html5DragActive = false;
  let lastDragEndedAt = -Infinity;
  let lastSuppressedAt = -Infinity;
  let pendingRelease = null;
  let fallbackTimerId = null;

  const clearFallbackTimer = () => {
    if (fallbackTimerId != null) {
      cancelFallback(fallbackTimerId);
      fallbackTimerId = null;
    }
  };

  const clearPendingRelease = () => {
    clearFallbackTimer();
    pendingRelease = null;
  };

  const resetAll = () => {
    activeGesture = null;
    html5DragActive = false;
    clearPendingRelease();
  };

  const isInside = (event) => targetContains(getRootEl?.(), event?.target, event);
  const isExempt = (event) => isExemptTarget(event?.target, exemptSelector);
  const isBlocked = () => Boolean(hasBlockingModal?.());

  const performClose = (event) => {
    clearPendingRelease();
    if (!isOpen()) return false;
    if (html5DragActive || now() - lastDragEndedAt < dragGuardMs) return false;
    if (isBlocked()) return false;
    if (event && (isInside(event) || isExempt(event))) return false;
    onClose?.();
    return true;
  };

  const handleDown = (event, kind) => {
    if (!isOpen()) return;
    if (html5DragActive) return;
    // If PointerEvent already started tracking, skip the duplicate compatibility mousedown.
    if (kind === 'mouse' && activeGesture && activeGesture.kind === 'pointer') return;
    if (!isPrimaryButton(event)) {
      // Non-primary press (e.g. right-click) invalidates any pending close without closing.
      activeGesture = null;
      clearPendingRelease();
      return;
    }
    clearPendingRelease();
    const inside = isInside(event);
    const exempt = isExempt(event) || isBlocked();
    const pt = extractPoint(event);
    activeGesture = {
      kind,
      pointerId: kind === 'pointer' ? (event?.pointerId ?? null) : null,
      startX: pt.x,
      startY: pt.y,
      startedOutside: !inside && !exempt,
      dragged: false,
      selectionBefore: readSelectionText(doc),
    };
  };

  const matchesActiveGesture = (event, kind) => {
    if (!activeGesture) return false;
    if (kind === 'mouse' && activeGesture.kind === 'pointer') return false;
    if (kind === 'pointer' && activeGesture.kind === 'pointer') {
      if (activeGesture.pointerId != null && event?.pointerId != null && event.pointerId !== activeGesture.pointerId) {
        return false;
      }
    }
    return true;
  };

  const handleMove = (event, kind) => {
    if (!matchesActiveGesture(event, kind)) return;
    if (activeGesture.dragged) return;
    const pt = extractPoint(event);
    if (exceedsThreshold({ x: activeGesture.startX, y: activeGesture.startY }, pt, dragThresholdPx)) {
      activeGesture.dragged = true;
    }
  };

  const handleUp = (event, kind) => {
    if (!matchesActiveGesture(event, kind)) return;
    const gesture = activeGesture;
    activeGesture = null;

    if (!isOpen() || html5DragActive || now() - lastDragEndedAt < dragGuardMs) {
      lastSuppressedAt = now();
      clearPendingRelease();
      return;
    }

    const pt = extractPoint(event);
    const movedTooFar =
      gesture.dragged ||
      exceedsThreshold({ x: gesture.startX, y: gesture.startY }, pt, dragThresholdPx);
    const releasedInside = isInside(event);
    const releasedExempt = isExempt(event) || isBlocked();
    const selectionAfter = readSelectionText(doc);
    const createdSelection = Boolean(selectionAfter && selectionAfter !== gesture.selectionBefore);

    if (!gesture.startedOutside || movedTooFar || releasedInside || releasedExempt || createdSelection) {
      lastSuppressedAt = now();
      clearPendingRelease();
      return;
    }

    // Arm close for the imminent `click` event, with a zero-delay fallback in case
    // touch/pointerup targets suppress or omit `click` (e.g. disabled elements or PointerEvent-only tests).
    const releaseStamp = now();
    pendingRelease = {
      ts: releaseStamp,
      selectionBefore: gesture.selectionBefore,
    };
    clearFallbackTimer();
    fallbackTimerId = scheduleFallback(() => {
      fallbackTimerId = null;
      if (!pendingRelease || pendingRelease.ts !== releaseStamp) return;
      const selNow = readSelectionText(doc);
      if (selNow && selNow !== pendingRelease.selectionBefore) {
        clearPendingRelease();
        return;
      }
      performClose(null);
    });
  };

  const handleClick = (event) => {
    if (!isOpen()) {
      clearPendingRelease();
      return;
    }
    const ts = now();
    if (html5DragActive || ts - lastDragEndedAt < dragGuardMs) {
      clearPendingRelease();
      return;
    }
    if (isInside(event) || isExempt(event) || isBlocked()) {
      clearPendingRelease();
      return;
    }
    if (pendingRelease) {
      const selNow = readSelectionText(doc);
      const createdSelection = Boolean(selNow && selNow !== pendingRelease.selectionBefore);
      clearPendingRelease();
      if (createdSelection) {
        lastSuppressedAt = ts;
        return;
      }
      performClose(event);
      return;
    }
    // Suppress trailing click emitted after a cancelled/dragged/inside-started gesture.
    if (ts - lastSuppressedAt < suppressClickMs) {
      return;
    }
    // Programmatic/keyboard click outside with no preceding down/up gesture.
    if (!activeGesture) {
      performClose(event);
    }
  };

  const handleDragStart = () => {
    html5DragActive = true;
    if (activeGesture) {
      activeGesture.dragged = true;
    }
    lastSuppressedAt = now();
    clearPendingRelease();
  };

  const handleDragFinish = () => {
    html5DragActive = false;
    lastDragEndedAt = now();
    lastSuppressedAt = lastDragEndedAt;
    activeGesture = null;
    clearPendingRelease();
  };

  const handleCancel = () => {
    if (activeGesture) {
      activeGesture = null;
      lastSuppressedAt = now();
    }
    clearPendingRelease();
  };

  const onPointerDown = (e) => handleDown(e, 'pointer');
  const onPointerMove = (e) => handleMove(e, 'pointer');
  const onPointerUp = (e) => handleUp(e, 'pointer');
  const onMouseDown = (e) => handleDown(e, 'mouse');
  const onMouseMove = (e) => handleMove(e, 'mouse');
  const onMouseUp = (e) => handleUp(e, 'mouse');

  const attach = () => {
    if (attached || !doc || typeof doc.addEventListener !== 'function') return;
    attached = true;
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointerup', onPointerUp, true);
    doc.addEventListener('pointercancel', handleCancel, true);
    doc.addEventListener('mousedown', onMouseDown, true);
    doc.addEventListener('mousemove', onMouseMove, true);
    doc.addEventListener('mouseup', onMouseUp, true);
    doc.addEventListener('click', handleClick, true);
    doc.addEventListener('dragstart', handleDragStart, true);
    doc.addEventListener('drop', handleDragFinish, true);
    doc.addEventListener('dragend', handleDragFinish, true);
    win?.addEventListener?.('blur', handleCancel, false);
  };

  const detach = () => {
    if (!attached || !doc || typeof doc.removeEventListener !== 'function') {
      resetAll();
      return;
    }
    attached = false;
    doc.removeEventListener('pointerdown', onPointerDown, true);
    doc.removeEventListener('pointermove', onPointerMove, true);
    doc.removeEventListener('pointerup', onPointerUp, true);
    doc.removeEventListener('pointercancel', handleCancel, true);
    doc.removeEventListener('mousedown', onMouseDown, true);
    doc.removeEventListener('mousemove', onMouseMove, true);
    doc.removeEventListener('mouseup', onMouseUp, true);
    doc.removeEventListener('click', handleClick, true);
    doc.removeEventListener('dragstart', handleDragStart, true);
    doc.removeEventListener('drop', handleDragFinish, true);
    doc.removeEventListener('dragend', handleDragFinish, true);
    win?.removeEventListener?.('blur', handleCancel, false);
    resetAll();
  };

  return {
    attach,
    detach,
    getState: () => ({
      attached,
      activeGesture,
      html5DragActive,
      pendingRelease: Boolean(pendingRelease),
    }),
    // Exposed for direct unit testing
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onMouseDown,
    onMouseMove,
    onMouseUp,
    handleClick,
    handleDragStart,
    handleDragFinish,
    handleCancel,
  };
}
