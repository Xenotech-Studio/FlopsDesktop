/**
 * Shared pointer-driven tab drag controller for CoBrowser web tabs
 * (used identically by main window `CobrowserPane` and auxiliary windows
 * `AuxWorkspaceWindowRoot`).
 *
 * Replaces HTML5 `draggable` for web tabs so Electron never enters a blocking
 * native OS `NSDraggingSession` / Win32 `DoDragDrop` modal loop:
 * - Captures pointer IMMEDIATELY on `pointerdown` so crossing the bottom tab
 *   edge into a native `WebContentsView` within the first 5px never breaks drag
 *   initiation or leaks listeners.
 * - Clicks / active-tab address-bar toggle / keyboard Enter/Space remain untouched
 *   until pointer moves past `POINTER_DRAG_START_THRESHOLD_PX` (5px).
 * - Fast-drag race safe: `completed` (normal `pointerup`) is strictly separate from
 *   `cancelled`, so releasing before `ptrDragStart` IPC resolves STILL settles via
 *   `ptrDragEnd` instead of spuriously calling `ptrDragCancel`.
 * - Final-frame reorder flush: `pointerup` recomputes the reorder slot and local
 *   in-strip status from `upEv` so rapid drag-out -> drag-back -> release never
 *   drops the last frame.
 * - Lost capture / `(buttons & 1) === 0` / Escape / right-click / window blur /
 *   main-process cancel (`onPtrDragCancelled`) / unmount cleanly release capture
 *   and cancel with zero side effects.
 */

export const POINTER_DRAG_START_THRESHOLD_PX = 5;

const INTERACTIVE_DESCENDANT_SELECTOR = "button, a, input, select, textarea, [data-no-tab-toggle]";
const LOCAL_STRIP_REATTACH_PAD_X = 6;
const LOCAL_STRIP_REATTACH_PAD_Y = 5;
const LOCAL_STRIP_STAY_PAD_X = 12;
const LOCAL_STRIP_STAY_PAD_Y = 10;

function isPrimaryTabButton(el) {
  return Boolean(
    el &&
    el.tagName === "BUTTON" &&
    (el.getAttribute?.("role") === "tab" ||
      el.classList?.contains("cowriter-doc-tab-segment-main") ||
      el.hasAttribute?.("data-tab-drag-handle")),
  );
}

function resolvePrimaryTabButton(event, dragTarget = null) {
  if (!event) return null;
  const raw = event.target;
  const el = raw && raw.nodeType === 3 ? raw.parentElement : raw;
  if (!el || typeof el.closest !== "function") return null;
  const hit = el.closest(INTERACTIVE_DESCENDANT_SELECTOR);
  const boundary = dragTarget || event.currentTarget || null;
  if (!hit || hit === boundary) return null;
  if (!isPrimaryTabButton(hit)) return null;
  if (boundary && typeof boundary.contains === "function" && !boundary.contains(hit)) return null;
  return hit;
}

function isInteractiveDescendant(event, dragTarget = null) {
  if (!event) return false;
  const raw = event.target;
  const el = raw && raw.nodeType === 3 ? raw.parentElement : raw;
  if (!el || typeof el.closest !== "function") return false;
  const hit = el.closest(INTERACTIVE_DESCENDANT_SELECTOR);
  const boundary = dragTarget || event.currentTarget || null;
  if (!hit || hit === boundary) return false;
  // Allow dragging from a tab segment's primary <button role="tab"> body (FlowDoc / FlowTask /
  // CoCoder tab segments) while still excluding dismiss/close buttons and other interactive controls.
  if (isPrimaryTabButton(hit)) {
    return false;
  }
  return true;
}

export function serializeClientRect(el) {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  try {
    const r = el.getBoundingClientRect();
    if (!r || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
      return null;
    }
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  } catch (_e) {
    return null;
  }
}

/**
 * Returns the untransformed layout DOMRect for a tab element even while it is
 * horizontally translated during in-strip pointer dragging, so reorder slot
 * hit-testing and indicator placement remain strictly accurate with zero reflow.
 */
export function getUntransformedTabRect(el) {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const r = el.getBoundingClientRect();
  const tx = Number(el.dataset?.ptrDragTx);
  if (!Number.isFinite(tx) || tx === 0) return r;
  return {
    left: r.left - tx,
    right: r.right - tx,
    top: r.top,
    bottom: r.bottom,
    width: r.width,
    height: r.height,
    x: r.left - tx,
    y: r.top,
  };
}

function pointInClientRect(clientX, clientY, rect, padX = 0, padY = 0) {
  if (!rect || !Number.isFinite(clientX) || !Number.isFinite(clientY)) return false;
  return (
    clientX >= rect.x - padX &&
    clientX <= rect.x + rect.width + padX &&
    clientY >= rect.y - padY &&
    clientY <= rect.y + rect.height + padY
  );
}

function screenPointFromEvent(e) {
  if (!e) return null;
  const sx = Number(e.screenX);
  const sy = Number(e.screenY);
  if (Number.isFinite(sx) && Number.isFinite(sy)) {
    return { x: Math.round(sx), y: Math.round(sy) };
  }
  return null;
}

function prefersReducedMotionNow(win) {
  try {
    return Boolean(win && typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
  } catch (_e) {
    return false;
  }
}

export function createCobrowserPointerTabDragController({
  getAuxApi,
  onBlocked = null,
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  let active = null;
  let seq = 0;

  function cleanupListeners(session) {
    if (!session) return;
    if (session.rafId && win && typeof win.cancelAnimationFrame === "function") {
      try {
        win.cancelAnimationFrame(session.rafId);
      } catch (_e) {}
      session.rafId = 0;
    }
    const captureTarget = session.pointerCaptureEl || session.captureEl;
    if (captureTarget && session.onLostCapture) {
      try {
        captureTarget.removeEventListener?.("lostpointercapture", session.onLostCapture);
      } catch (_e) {}
    }
    if (captureTarget && session.pointerId != null) {
      try {
        if (captureTarget.hasPointerCapture?.(session.pointerId)) {
          captureTarget.releasePointerCapture(session.pointerId);
        }
      } catch (_e) {}
    }
    if (win && typeof win.removeEventListener === "function") {
      win.removeEventListener("pointermove", session.onMove, true);
      win.removeEventListener("pointerup", session.onUp, true);
      win.removeEventListener("pointercancel", session.onCancelEvent, true);
      win.removeEventListener("keydown", session.onKeyDown, true);
      win.removeEventListener("blur", session.onBlur, false);
      win.removeEventListener("contextmenu", session.onContextMenu, true);
    }
    if (session.docBodyPrevUserSelect !== undefined && typeof document !== "undefined" && document.body) {
      document.body.style.userSelect = session.docBodyPrevUserSelect;
    }
  }

  function computeInStripTranslateX(session, clientX) {
    if (!session || !Number.isFinite(clientX)) return 0;
    const el = session.captureEl;
    if (el && typeof el.getBoundingClientRect === "function") {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.width) && rect.width > 0) {
          const layoutLeft = rect.left - (session.appliedTranslateX || 0);
          const grabX = Number.isFinite(session.grabOffset?.x)
            ? session.grabOffset.x
            : session.startClientX - layoutLeft;
          return Math.round(clientX - grabX - layoutLeft);
        }
      } catch (_e) {}
    }
    return Math.round(clientX - session.startClientX);
  }

  function applyInStripHorizontalSlide(session, clientX) {
    if (!session || session.completed || session.cancelled) return;
    const el = session.captureEl;
    const nextTx = computeInStripTranslateX(session, clientX);
    session.appliedTranslateX = nextTx;
    session.inStripSliding = true;
    if (el) {
      try {
        if (el.dataset) {
          el.dataset.tabDragMode = "in-strip";
          el.dataset.ptrDragTx = String(nextTx);
        }
        if (el.style) {
          el.style.transform = `translate3d(${nextTx}px, 0, 0)`;
        }
      } catch (_e) {}
    }
  }

  function clearInStripHorizontalSlide(session, { detached = false } = {}) {
    if (!session) return;
    const el = session.captureEl;
    session.appliedTranslateX = 0;
    session.inStripSliding = false;
    if (el) {
      try {
        if (el.style) {
          el.style.transform = "";
        }
        if (el.dataset) {
          delete el.dataset.ptrDragTx;
          if (detached) {
            el.dataset.tabDragMode = "detached";
          } else {
            delete el.dataset.tabDragMode;
          }
        }
      } catch (_e) {}
    }
  }

  function finishLocalVisuals(session) {
    if (!session || !session.started || session.visualsCleared) return;
    session.visualsCleared = true;
    clearInStripHorizontalSlide(session, { detached: false });
    try {
      session.onDragActiveChange?.(false);
    } catch (_e) {}
    try {
      session.onReorderSlotChange?.(null);
    } catch (_e) {}
    try {
      session.onSuppressClickEnd?.();
    } catch (_e) {}
  }

  function cancelActive(reason = "cancelled", { notifyMain = true } = {}) {
    const s = active;
    if (!s || s.completed || s.cancelled) return;
    s.cancelled = true;
    active = null;
    cleanupListeners(s);
    finishLocalVisuals(s);
    if (s.started && notifyMain) {
      const aux = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (aux && typeof aux.ptrDragCancel === "function") {
        void Promise.resolve(s.startPromise)
          .then((res) => {
            const id = res?.dragId || s.dragId || "";
            if (!id) return null;
            return aux.ptrDragCancel(id, reason);
          })
          .catch(() => {});
      }
    }
  }

  function cancelFromMain(dragId = "", reason = "main-cancelled") {
    const s = active;
    if (!s || s.completed || s.cancelled) return;
    if (dragId && s.dragId && s.dragId !== dragId) return;
    cancelActive(reason, { notifyMain: false });
  }

  function begin(event, options = {}) {
    if (!event || !win) return false;
    if (event.defaultPrevented) return false;
    if (typeof event.button === "number" && event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    const targetEl = options.captureEl || event.currentTarget || null;
    if (isInteractiveDescendant(event, targetEl)) return false;

    const aux = typeof getAuxApi === "function" ? getAuxApi() : null;
    if (!aux || typeof aux.ptrDragStart !== "function") return false;

    if (active) cancelActive("superseded");

    const token = ++seq;
    let rawTabRect = null;
    try {
      const r = targetEl?.getBoundingClientRect?.();
      if (r && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0) {
        rawTabRect = r;
      }
    } catch (_e) {}
    const startClientX = Number(event.clientX) || 0;
    const startClientY = Number(event.clientY) || 0;
    const sourceTabSize = rawTabRect
      ? {
          width: Math.round(rawTabRect.width),
          height: Math.round(rawTabRect.height),
        }
      : null;
    const grabOffset = rawTabRect
      ? {
          x: Math.round(Math.max(0, Math.min(rawTabRect.width, startClientX - rawTabRect.left))),
          y: Math.round(Math.max(0, Math.min(rawTabRect.height, startClientY - rawTabRect.top))),
        }
      : null;
    const sourceContainerRect =
      typeof options.getSourceContainerRect === "function"
        ? options.getSourceContainerRect()
        : null;
    const sourceContainerSize =
      sourceContainerRect &&
      Number.isFinite(sourceContainerRect.width) &&
      Number.isFinite(sourceContainerRect.height) &&
      sourceContainerRect.width > 0 &&
      sourceContainerRect.height > 0
        ? {
            width: Math.round(sourceContainerRect.width),
            height: Math.round(sourceContainerRect.height),
          }
        : null;
    const sourceTabOffset =
      rawTabRect &&
      sourceContainerRect &&
      Number.isFinite(sourceContainerRect.x) &&
      Number.isFinite(sourceContainerRect.y)
        ? {
            x: Math.round(rawTabRect.left - sourceContainerRect.x),
            y: Math.round(rawTabRect.top - sourceContainerRect.y),
          }
        : null;

    // Keep `captureEl` on the outer tab capsule `<div>` for whole-pill geometry and horizontal
    // slide transforms, while targeting `setPointerCapture` at the inner primary `<button role="tab">`
    // when clicked (CoCoder / FlowDoc / FlowTask) so Blink's synthetic `click` / `dblclick` stays
    // on `<button>` instead of retargeting to the parent `<div>`!
    const pointerCaptureEl = resolvePrimaryTabButton(event, targetEl) || targetEl;

    const session = {
      token,
      pointerId: event.pointerId ?? null,
      captureEl: targetEl,
      pointerCaptureEl,
      startClientX,
      startClientY,
      lastClientX: startClientX,
      lastClientY: startClientY,
      appliedTranslateX: 0,
      inStripSliding: false,
      moveSeq: 0,
      grabOffset,
      sourceTabSize,
      sourceTabOffset,
      sourceContainerSize,
      started: false,
      completed: false,
      cancelled: false,
      visualsCleared: false,
      dragId: "",
      startPromise: null,
      lastPhase: "tab-strip",
      lastReorderSlot: null,
      pendingMoveEvent: null,
      rafId: 0,
      docBodyPrevUserSelect: undefined,
      onDragActiveChange: options.onDragActiveChange || null,
      onReorderSlotChange: options.onReorderSlotChange || null,
      onReorderCommit: options.onReorderCommit || null,
      onSuppressClickStart: options.onSuppressClickStart || null,
      onSuppressClickEnd: options.onSuppressClickEnd || null,
      onDropBlocked: options.onDropBlocked || null,
      getSourceTabStripRect: options.getSourceTabStripRect || null,
      getPreviewSize: options.getPreviewSize || null,
      computeReorderSlot: options.computeReorderSlot || null,
      buildStartPayload: options.buildStartPayload || null,
      onMove: null,
      onUp: null,
      onCancelEvent: null,
      onLostCapture: null,
      onKeyDown: null,
      onBlur: null,
      onContextMenu: null,
    };

    const isLocallyInStrip = (clientX, clientY, stripRect) => {
      if (!stripRect) return session.lastPhase === "tab-strip";
      const padX = session.lastPhase === "tab-strip" ? LOCAL_STRIP_STAY_PAD_X : LOCAL_STRIP_REATTACH_PAD_X;
      const padY = session.lastPhase === "tab-strip" ? LOCAL_STRIP_STAY_PAD_Y : LOCAL_STRIP_REATTACH_PAD_Y;
      return pointInClientRect(clientX, clientY, stripRect, padX, padY);
    };

    const flushMove = () => {
      session.rafId = 0;
      if (session.completed || session.cancelled || !session.started || !session.pendingMoveEvent) return;
      const moveEv = session.pendingMoveEvent;
      session.pendingMoveEvent = null;

      const stripRect = typeof session.getSourceTabStripRect === "function"
        ? session.getSourceTabStripRect()
        : null;
      const screenPoint = screenPointFromEvent(moveEv);
      const clientX = Number(moveEv.clientX);
      const clientY = Number(moveEv.clientY);
      if (Number.isFinite(clientX)) session.lastClientX = clientX;
      if (Number.isFinite(clientY)) session.lastClientY = clientY;

      const inStripLocal = isLocallyInStrip(clientX, clientY, stripRect);
      if (inStripLocal && Number.isFinite(clientX)) {
        applyInStripHorizontalSlide(session, clientX);
      } else {
        clearInStripHorizontalSlide(session, { detached: true });
      }

      let slot = null;
      if (
        inStripLocal &&
        typeof session.computeReorderSlot === "function" &&
        Number.isFinite(clientX)
      ) {
        slot = session.computeReorderSlot(clientX);
      }
      session.lastReorderSlot = slot;
      try {
        session.onReorderSlotChange?.(slot);
      } catch (_e) {}

      const auxNow = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (!auxNow || typeof auxNow.ptrDragMove !== "function") return;

      const reqMoveSeq = ++session.moveSeq;
      void Promise.resolve(session.startPromise)
        .then((startRes) => {
          if (session.completed || session.cancelled) return null;
          const dragId = startRes?.dragId || session.dragId || "";
          if (!dragId) return null;
          session.dragId = dragId;
          return auxNow.ptrDragMove({
            dragId,
            screenPoint,
            sourceTabStripRect: stripRect,
            hasSourceReorderSlot: Boolean(session.lastReorderSlot),
          });
        })
        .then((moveRes) => {
          if (session.completed || session.cancelled || !moveRes || !moveRes.ok) return;
          if (reqMoveSeq !== session.moveSeq) return;
          const nextPhase = String(moveRes.phase || "tab-strip");
          const prevPhase = session.lastPhase;
          session.lastPhase = nextPhase;
          if (nextPhase !== "tab-strip") {
            clearInStripHorizontalSlide(session, { detached: true });
            if (session.lastReorderSlot !== null) {
              session.lastReorderSlot = null;
              try {
                session.onReorderSlotChange?.(null);
              } catch (_e) {}
            }
          } else {
            if (!session.inStripSliding && Number.isFinite(session.lastClientX)) {
              applyInStripHorizontalSlide(session, session.lastClientX);
            }
            if (prevPhase !== "tab-strip" && typeof session.computeReorderSlot === "function" && Number.isFinite(session.lastClientX)) {
              const refreshed = session.computeReorderSlot(session.lastClientX);
              session.lastReorderSlot = refreshed;
              try {
                session.onReorderSlotChange?.(refreshed);
              } catch (_e) {}
            }
          }
        })
        .catch(() => {});
    };

    session.onMove = (moveEv) => {
      if (session.completed || session.cancelled) return;
      if (session.pointerId != null && moveEv.pointerId != null && moveEv.pointerId !== session.pointerId) {
        return;
      }
      // Recover immediately if primary button was released outside window without delivering `pointerup`.
      if (typeof moveEv.buttons === "number" && (moveEv.buttons & 1) === 0) {
        cancelActive("button-released-outside");
        return;
      }
      const dx = (Number(moveEv.clientX) || 0) - session.startClientX;
      const dy = (Number(moveEv.clientY) || 0) - session.startClientY;

      if (!session.started) {
        if (Math.hypot(dx, dy) < POINTER_DRAG_START_THRESHOLD_PX) return;
        session.started = true;
        if (typeof document !== "undefined" && document.body) {
          session.docBodyPrevUserSelect = document.body.style.userSelect;
          document.body.style.userSelect = "none";
        }
        try {
          session.onSuppressClickStart?.();
        } catch (_e) {}
        try {
          session.onDragActiveChange?.(true);
        } catch (_e) {}

        const stripRect = typeof session.getSourceTabStripRect === "function"
          ? session.getSourceTabStripRect()
          : null;
        const previewSize = typeof session.getPreviewSize === "function"
          ? session.getPreviewSize()
          : null;
        const basePayload = typeof session.buildStartPayload === "function"
          ? session.buildStartPayload()
          : {};
        const auxNow = typeof getAuxApi === "function" ? getAuxApi() : null;
        session.startPromise = Promise.resolve(
          auxNow?.ptrDragStart?.({
            ...basePayload,
            sourceTabStripRect: stripRect,
            previewSize,
            grabOffset: session.grabOffset,
            sourceTabSize: session.sourceTabSize,
            sourceTabOffset: session.sourceTabOffset,
            sourceContainerSize: session.sourceContainerSize,
            prefersReducedMotion: prefersReducedMotionNow(win),
            screenPoint: screenPointFromEvent(moveEv),
          }),
        )
          .then((res) => {
            if (res?.ok && res.dragId) {
              session.dragId = res.dragId;
            }
            // Only auto-cancel when explicitly CANCELLED before start returned —
            // NEVER when normally completed (`pointerup`)!
            if (session.cancelled && session.dragId && auxNow?.ptrDragCancel) {
              void Promise.resolve(auxNow.ptrDragCancel(session.dragId, "cancelled-before-start")).catch(() => {});
            }
            return res;
          })
          .catch(() => null);
      }

      session.pendingMoveEvent = moveEv;
      if (!session.rafId) {
        if (typeof win.requestAnimationFrame === "function") {
          session.rafId = win.requestAnimationFrame(flushMove);
        } else {
          flushMove();
        }
      }
    };

    session.onUp = (upEv) => {
      if (session.completed || session.cancelled) return;
      if (session.pointerId != null && upEv.pointerId != null && upEv.pointerId !== session.pointerId) {
        return;
      }
      session.completed = true;
      if (active === session) active = null;

      // Flush final pointer position & reorder slot BEFORE tearing down state so rapid
      // drags back into the tab strip never drop the final rAF frame!
      const stripRect = typeof session.getSourceTabStripRect === "function"
        ? session.getSourceTabStripRect()
        : null;
      const upClientX = Number(upEv.clientX);
      const upClientY = Number(upEv.clientY);
      let finalSlot = null;
      if (session.started && typeof session.computeReorderSlot === "function" && Number.isFinite(upClientX)) {
        if (isLocallyInStrip(upClientX, upClientY, stripRect)) {
          finalSlot = session.computeReorderSlot(upClientX);
        }
      }

      cleanupListeners(session);
      if (!session.started) return;

      finishLocalVisuals(session);

      const auxNow = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (!auxNow || typeof auxNow.ptrDragEnd !== "function") return;

      const endPoint = screenPointFromEvent(upEv);
      void Promise.resolve(session.startPromise)
        .then((startRes) => {
          if (session.cancelled) return null;
          const dragId = startRes?.dragId || session.dragId || "";
          if (!dragId) return null;
          return auxNow.ptrDragEnd({
            dragId,
            screenPoint: endPoint,
            sourceTabStripRect: stripRect,
            hasSourceReorderSlot: Boolean(finalSlot),
            prefersReducedMotion: prefersReducedMotionNow(win),
          });
        })
        .then((res) => {
          if (!res) return;
          if (res.action === "commit-source-reorder" && finalSlot) {
            try {
              session.onReorderCommit?.(finalSlot);
            } catch (_e) {}
            return;
          }
          if (res.blocked && res.userMessage) {
            try {
              session.onDropBlocked?.(res);
            } catch (_e) {}
            if (typeof onBlocked === "function") {
              onBlocked(res.userMessage, res);
            }
          }
        })
        .catch(() => {});
    };

    session.onCancelEvent = () => cancelActive("pointer-cancel");
    session.onLostCapture = () => {
      if (session.completed || session.cancelled) return;
      if (session.started) {
        cancelActive("lost-pointer-capture");
      } else {
        // Capture lost before drag threshold (e.g. OS stole focus): clean up listeners quietly.
        session.cancelled = true;
        if (active === session) active = null;
        cleanupListeners(session);
      }
    };
    session.onBlur = () => cancelActive("window-blur");
    session.onContextMenu = (ctxEv) => {
      if (session.started) {
        try {
          ctxEv.preventDefault();
        } catch (_e) {}
        cancelActive("context-menu");
      }
    };
    session.onKeyDown = (keyEv) => {
      if (keyEv && keyEv.key === "Escape") {
        if (session.started) {
          try {
            keyEv.preventDefault();
            keyEv.stopPropagation();
          } catch (_e) {}
        }
        cancelActive("escape");
      }
    };

    active = session;
    // Capture pointer IMMEDIATELY on pointerdown so moving <5px downward into an embedded
    // native WebContentsView still routes subsequent pointermove/pointerup to this controller.
    // Capturing on `pointerCaptureEl` (inner primary `<button role="tab">` when present, else
    // outer `targetEl`) preserves native Blink `click` & `dblclick` delivery on `<button>`.
    try {
      if (pointerCaptureEl && session.pointerId != null) {
        pointerCaptureEl.setPointerCapture?.(session.pointerId);
      }
      pointerCaptureEl?.addEventListener?.("lostpointercapture", session.onLostCapture);
    } catch (_e) {}

    win.addEventListener("pointermove", session.onMove, true);
    win.addEventListener("pointerup", session.onUp, true);
    win.addEventListener("pointercancel", session.onCancelEvent, true);
    win.addEventListener("keydown", session.onKeyDown, true);
    win.addEventListener("blur", session.onBlur, false);
    win.addEventListener("contextmenu", session.onContextMenu, true);
    return true;
  }

  return {
    begin,
    cancel: cancelActive,
    cancelFromMain,
    isActive: () => Boolean(active && active.started && !active.completed && !active.cancelled),
  };
}
