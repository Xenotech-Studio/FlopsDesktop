/**
 * Shared pointer-driven tab drag controller for CoBrowser web tabs
 * (used identically by main window `CobrowserPane` and auxiliary windows
 * `AuxWorkspaceWindowRoot`).
 *
 * Replaces HTML5 `draggable` for web tabs so Electron never enters a blocking
 * native OS `NSDraggingSession` / Win32 `DoDragDrop` modal loop:
 * - Clicks / active-tab address-bar toggle / keyboard Enter/Space remain untouched
 *   until pointer moves past `DRAG_START_DISTANCE_PX` (5px).
 * - Inside source tab strip: shows clean reorder insertion line, no window preview.
 * - Leaving strip into chat area: no preview flash; collapses any open preview and
 *   shows restrained chat reference drop feedback.
 * - Leaving strip elsewhere (for lossless-eligible live tabs): main process shows
 *   a translucent cursor-following window preview; live WebContentsView stays intact
 *   until mouse-up.
 * - Escape / right-click / pointercancel / window blur / unmount cleanly cancel
 *   with zero side effects.
 */

export const POINTER_DRAG_START_THRESHOLD_PX = 5;

const INTERACTIVE_DESCENDANT_SELECTOR = "button, a, input, select, textarea, [data-no-tab-toggle]";

function isInteractiveDescendant(event) {
  if (!event) return false;
  const raw = event.target;
  const el = raw && raw.nodeType === 3 ? raw.parentElement : raw;
  if (!el || typeof el.closest !== "function") return false;
  const hit = el.closest(INTERACTIVE_DESCENDANT_SELECTOR);
  return Boolean(hit && hit !== event.currentTarget);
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

function screenPointFromEvent(e) {
  if (!e) return null;
  const sx = Number(e.screenX);
  const sy = Number(e.screenY);
  if (Number.isFinite(sx) && Number.isFinite(sy)) {
    return { x: Math.round(sx), y: Math.round(sy) };
  }
  return null;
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
    if (session.captureEl && session.pointerId != null) {
      try {
        if (session.captureEl.hasPointerCapture?.(session.pointerId)) {
          session.captureEl.releasePointerCapture(session.pointerId);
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

  function cancelActive(reason = "cancelled") {
    const s = active;
    if (!s || s.ended) return;
    s.ended = true;
    active = null;
    cleanupListeners(s);
    if (s.started) {
      try {
        s.onDragActiveChange?.(false);
      } catch (_e) {}
      try {
        s.onReorderSlotChange?.(null);
      } catch (_e) {}
      try {
        s.onSuppressClickEnd?.();
      } catch (_e) {}
      const aux = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (aux && typeof aux.ptrDragCancel === "function") {
        void Promise.resolve(s.startPromise)
          .then((res) => {
            const id = res?.dragId || s.dragId || "";
            return aux.ptrDragCancel(id, reason);
          })
          .catch(() => {});
      }
    }
  }

  function begin(event, options = {}) {
    if (!event || !win) return false;
    if (event.defaultPrevented) return false;
    if (typeof event.button === "number" && event.button !== 0) return false;
    if (event.metaKey || event.ctrlKey || event.altKey) return false;
    if (isInteractiveDescendant(event)) return false;

    const aux = typeof getAuxApi === "function" ? getAuxApi() : null;
    if (!aux || typeof aux.ptrDragStart !== "function") return false;

    if (active) cancelActive("superseded");

    const token = ++seq;
    const targetEl = event.currentTarget || null;
    const tabRect = serializeClientRect(targetEl);
    const startClientX = Number(event.clientX) || 0;
    const startClientY = Number(event.clientY) || 0;
    const grabOffset = tabRect
      ? {
          x: Math.max(0, Math.round(startClientX - tabRect.x)),
          y: Math.max(0, Math.round(startClientY - tabRect.y)),
        }
      : { x: 64, y: 14 };

    const session = {
      token,
      pointerId: event.pointerId ?? null,
      captureEl: targetEl,
      startClientX,
      startClientY,
      grabOffset,
      started: false,
      ended: false,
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
      getSourceTabStripRect: options.getSourceTabStripRect || null,
      getPreviewSize: options.getPreviewSize || null,
      computeReorderSlot: options.computeReorderSlot || null,
      buildStartPayload: options.buildStartPayload || null,
      onMove: null,
      onUp: null,
      onCancelEvent: null,
      onKeyDown: null,
      onBlur: null,
      onContextMenu: null,
    };

    const flushMove = () => {
      session.rafId = 0;
      if (session.ended || !session.started || !session.pendingMoveEvent) return;
      const moveEv = session.pendingMoveEvent;
      session.pendingMoveEvent = null;

      const stripRect = typeof session.getSourceTabStripRect === "function"
        ? session.getSourceTabStripRect()
        : null;
      const screenPoint = screenPointFromEvent(moveEv);

      // Optimistically compute local reorder slot only while inside source tab strip;
      // clear immediately whenever main process reports detached-preview or chat-ref!
      let slot = null;
      if (
        session.lastPhase === "tab-strip" &&
        typeof session.computeReorderSlot === "function" &&
        Number.isFinite(Number(moveEv.clientX))
      ) {
        slot = session.computeReorderSlot(Number(moveEv.clientX));
      }
      session.lastReorderSlot = slot;
      try {
        session.onReorderSlotChange?.(slot);
      } catch (_e) {}

      const auxNow = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (!auxNow || typeof auxNow.ptrDragMove !== "function") return;

      void Promise.resolve(session.startPromise)
        .then((startRes) => {
          if (session.ended) return null;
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
          if (session.ended || !moveRes || !moveRes.ok) return;
          const nextPhase = String(moveRes.phase || "tab-strip");
          const prevPhase = session.lastPhase;
          session.lastPhase = nextPhase;
          if (nextPhase !== "tab-strip") {
            if (session.lastReorderSlot !== null) {
              session.lastReorderSlot = null;
              try {
                session.onReorderSlotChange?.(null);
              } catch (_e) {}
            }
          } else if (prevPhase !== "tab-strip" && typeof session.computeReorderSlot === "function") {
            const refreshed = session.computeReorderSlot(Number(moveEv.clientX));
            session.lastReorderSlot = refreshed;
            try {
              session.onReorderSlotChange?.(refreshed);
            } catch (_e) {}
          }
        })
        .catch(() => {});
    };

    session.onMove = (moveEv) => {
      if (session.ended) return;
      if (session.pointerId != null && moveEv.pointerId != null && moveEv.pointerId !== session.pointerId) {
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
          if (session.captureEl && session.pointerId != null) {
            session.captureEl.setPointerCapture?.(session.pointerId);
          }
        } catch (_e) {}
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
            screenPoint: screenPointFromEvent(moveEv),
          }),
        )
          .then((res) => {
            if (res?.ok && res.dragId) {
              session.dragId = res.dragId;
            }
            if (session.ended && session.dragId && auxNow?.ptrDragCancel) {
              void Promise.resolve(auxNow.ptrDragCancel(session.dragId, "ended-before-start")).catch(() => {});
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
      if (session.ended) return;
      if (session.pointerId != null && upEv.pointerId != null && upEv.pointerId !== session.pointerId) {
        return;
      }
      session.ended = true;
      if (active === session) active = null;
      cleanupListeners(session);

      if (!session.started) return;

      const finalSlot = session.lastPhase === "tab-strip" ? session.lastReorderSlot : null;
      try {
        session.onDragActiveChange?.(false);
      } catch (_e) {}
      try {
        session.onReorderSlotChange?.(null);
      } catch (_e) {}
      try {
        session.onSuppressClickEnd?.();
      } catch (_e) {}

      const auxNow = typeof getAuxApi === "function" ? getAuxApi() : null;
      if (!auxNow || typeof auxNow.ptrDragEnd !== "function") return;

      const endPoint = screenPointFromEvent(upEv);
      void Promise.resolve(session.startPromise)
        .then((startRes) => {
          const dragId = startRes?.dragId || session.dragId || "";
          if (!dragId) return null;
          return auxNow.ptrDragEnd({
            dragId,
            screenPoint: endPoint,
            hasSourceReorderSlot: Boolean(finalSlot),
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
          if (res.blocked && res.userMessage && typeof onBlocked === "function") {
            onBlocked(res.userMessage);
          }
        })
        .catch(() => {});
    };

    session.onCancelEvent = () => cancelActive("pointer-cancel");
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
    isActive: () => Boolean(active && active.started && !active.ended),
  };
}
