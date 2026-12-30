/**
 * Production drag-outcome guard coordinating `tabDragSession` (reorder &
 * Composer ref drop & Escape cancel) with main-process `auxWorkspace`
 * cross-window tear-off / dock.
 *
 * Key invariants (addresses B1-1 & B1-3):
 * 1. `tabDragSession.consumeForComposer()`, `commitReorder()`, and
 *    `cancelSession()` synchronously invoke `cleanupSession()` -> `onEnd()`
 *    BEFORE native `dragend` runs. Tracking `terminatedBeforeDragEnd` in
 *    `onEnd` (plus capture-phase Escape listener and `dropEffect !== 'none'`)
 *    guarantees Composer drops, Escape cancels, reorders, and accepted HTML5
 *    cross-window drops NEVER fall through to tear-off.
 * 2. Fast drag race: `endDrag` awaits `dragStartPromise` using a monotonic
 *    `dragToken` so `dragSession` in main process is ALWAYS cleanly settled or
 *    cancelled and never left dangling (no stuck `#drop-banner`).
 */

export function createCobrowserAuxDragGuard({
  getAuxWorkspace,
  onBlocked = null,
  win = typeof window !== "undefined" ? window : null,
} = {}) {
  let tokenSeq = 0;
  let active = null; // { token, startPromise, dragId, settledByTabSession, cancelledByKey, removeKeyListener }

  function detachKeyListener(entry) {
    if (entry && typeof entry.removeKeyListener === "function") {
      try {
        entry.removeKeyListener();
      } catch (_e) {}
      entry.removeKeyListener = null;
    }
  }

  function start(payload) {
    cancelCurrent();
    const aux = typeof getAuxWorkspace === "function" ? getAuxWorkspace() : null;
    const token = ++tokenSeq;
    const entry = {
      token,
      startPromise: null,
      dragId: "",
      settledByTabSession: false,
      acceptedByDropZone: false,
      cancelledByKey: false,
      handledByFinish: false,
      cancelDispatched: false,
      removeKeyListener: null,
    };

    function dispatchCancelOnce(dragId, reason = "immediate") {
      if (!dragId || entry.cancelDispatched) return null;
      entry.cancelDispatched = true;
      const auxNow = typeof getAuxWorkspace === "function" ? getAuxWorkspace() : null;
      if (auxNow && typeof auxNow.dragCancel === "function") {
        return Promise.resolve(auxNow.dragCancel(dragId, { reason })).catch(() => {});
      }
      return null;
    }

    if (win && typeof win.addEventListener === "function") {
      const onKeyDown = (e) => {
        if (e && e.key === "Escape" && active === entry) {
          entry.cancelledByKey = true;
          void Promise.resolve(entry.startPromise)
            .then((res) => dispatchCancelOnce(res?.dragSession?.dragId || entry.dragId || ""))
            .catch(() => {});
        }
      };
      win.addEventListener("keydown", onKeyDown, true);
      entry.removeKeyListener = () => win.removeEventListener("keydown", onKeyDown, true);
    }

    if (aux && typeof aux.dragStart === "function" && payload) {
      entry.startPromise = Promise.resolve(aux.dragStart(payload))
        .then((res) => {
          if (res?.ok && res.dragSession?.dragId) {
            entry.dragId = res.dragSession.dragId;
          }
          // Only auto-cancel here if aborted via cancelCurrent() (NOT handled by finishOnDragEnd).
          if (active !== entry && !entry.handledByFinish && entry.dragId) {
            void dispatchCancelOnce(entry.dragId);
          }
          return res;
        })
        .catch(() => null);
    }

    entry.dispatchCancelOnce = dispatchCancelOnce;
    active = entry;
    return token;
  }

  /**
   * Call inside `tabDragSession`'s `onCommitReorder` AND `onEnd`.
   * When `tabDragSession` ends BEFORE `dragend` (via Composer drop, Escape
   * cancel, or Reorder commit), `markTabSessionEnded(token)` flags it so
   * `finishOnDragEnd` will NOT treat it as a tear-off.
   */
  function markTabSessionEnded(token) {
    if (active && active.token === token) {
      active.settledByTabSession = true;
    }
  }

  /**
   * Call when an explicit aux tear-off / cross-window HTML5 drop zone accepted
   * the drag before `tabDragSession.cancelSession()` runs. Prevents `dragend`
   * from sending an immediate `dragCancel` that could race with `accept*Drop`.
   */
  function markAcceptedByDropZone(token) {
    if (active && (!token || active.token === token)) {
      active.acceptedByDropZone = true;
    }
  }

  function cancelCurrent() {
    const prev = active;
    if (!prev) return;
    active = null;
    detachKeyListener(prev);
    const aux = typeof getAuxWorkspace === "function" ? getAuxWorkspace() : null;
    if (aux && typeof aux.dragCancel === "function") {
      void Promise.resolve(prev.startPromise)
        .then((res) => {
          const id = res?.dragSession?.dragId || prev.dragId || "";
          if (id) return aux.dragCancel(id);
          return null;
        })
        .catch(() => {});
    }
  }

  /**
   * Call from the tab element's `onDragEnd(e)` BEFORE calling `tabDragSession.endSession()`.
   * At that exact moment:
   * - If Composer consumed the drop, or Reorder committed, or Escape cancelled,
   *   `tabDragSession` has ALREADY run `cleanupSession` -> `onEnd` ->
   *   `entry.settledByTabSession === true` (and `tabSessionStillActive === false`).
   * - If an aux window's HTML5 drop overlay accepted the drop, `dropEffect !== 'none'`.
   * - ONLY if none of those happened do we ask main process `dragComplete` to
   *   evaluate cross-window / out-of-window tear-off.
   */
  async function finishOnDragEnd({
    event = null,
    tabSessionStillActive = false,
  } = {}) {
    const entry = active;
    if (!entry) return { ok: true, action: "noop-no-entry" };
    entry.handledByFinish = true;
    active = null;
    detachKeyListener(entry);

    const dropEffect = String(event?.dataTransfer?.dropEffect || "none").toLowerCase();
    const immediateCancel = Boolean(
      entry.cancelledByKey ||
      (entry.settledByTabSession && !entry.acceptedByDropZone) ||
      (!tabSessionStillActive && !entry.acceptedByDropZone && dropEffect === "none"),
    );
    const acceptedExternalDrop = Boolean(
      !immediateCancel && (entry.acceptedByDropZone || dropEffect !== "none"),
    );
    const shouldNotTearOff = immediateCancel || acceptedExternalDrop;

    const screenPoint =
      event &&
      Number.isFinite(Number(event.screenX)) &&
      Number.isFinite(Number(event.screenY)) &&
      (Number(event.screenX) !== 0 || Number(event.screenY) !== 0)
        ? { x: Math.round(Number(event.screenX)), y: Math.round(Number(event.screenY)) }
        : null;

    const aux = typeof getAuxWorkspace === "function" ? getAuxWorkspace() : null;
    if (!aux) return { ok: true, action: "noop-no-aux" };

    const startRes = await Promise.resolve(entry.startPromise).catch(() => null);
    const dragId = startRes?.dragSession?.dragId || entry.dragId || "";
    if (!dragId) return { ok: true, action: "noop-no-drag-id" };

    if (shouldNotTearOff) {
      const cancelReason = immediateCancel ? "immediate" : "accepted-drop";
      await entry.dispatchCancelOnce(dragId, cancelReason);
      return {
        ok: true,
        action: entry.cancelledByKey
          ? "cancelled-by-escape"
          : acceptedExternalDrop
            ? "accepted-by-target-drop"
            : "settled-in-source",
      };
    }

    if (typeof aux.dragComplete !== "function") {
      return { ok: true, action: "noop-no-complete" };
    }
    const res = await Promise.resolve(
      aux.dragComplete({
        dragId,
        screenPoint,
        settledInSource: false,
        cancelled: false,
      }),
    ).catch(() => null);
    if (res?.blocked && res?.userMessage && typeof onBlocked === "function") {
      onBlocked(res.userMessage);
    }
    return res || { ok: true, action: "noop" };
  }

  return {
    start,
    markTabSessionEnded,
    markAcceptedByDropZone,
    cancelCurrent,
    finishOnDragEnd,
  };
}
