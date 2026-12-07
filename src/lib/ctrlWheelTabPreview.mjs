const STEP_DISTANCE = 54;
const LINE_PIXELS = 18;

// Surfaces that own Ctrl+wheel zoom or must not switch conversation tabs underneath.
export const CTRL_WHEEL_EXCLUDED = [
  'iframe', 'webview', 'embed', 'object',
  '.cobrowser-viewport-wrap',
  '.paper-pdfjs-scroll',
  '.paper-html-processed-scroll',
  '.react-flow',
  '.conv-sidebar',
  '[inert]', '[aria-hidden="true"]', '[aria-modal="true"]', '[role="menu"]',
].join(',');

export function allowsCtrlWheelTabPreview(target, root) {
  return !!target && !!root?.contains?.(target) && !target.closest?.(CTRL_WHEEL_EXCLUDED);
}

export function normalizeWheelStepDelta(event) {
  const dx = Number(event?.deltaX) || 0;
  const dy = Number(event?.deltaY) || 0;
  const raw = Math.abs(dx) > Math.abs(dy) ? dx : dy;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  const unit = event.deltaMode === 1 ? LINE_PIXELS : event.deltaMode === 2 ? STEP_DISTANCE : 1;
  const scaled = raw * unit;
  // Cap each single wheel event to one tab step so a discrete mouse notch
  // (54/100/120px or 3 lines) advances exactly one conversation without skipping.
  return Math.max(-STEP_DISTANCE, Math.min(STEP_DISTANCE, scaled));
}

// Physical Control key + mouse wheel or trackpad scroll continuously previews
// conversation tabs (highlighting even when scrolling back to the active tab)
// and confirms on Control release. Synthetic ctrlKey wheel events from trackpad
// pinch-to-zoom have no preceding Control keydown and are ignored.
export function attachCtrlWheelTabPreview({ view, read, preview, commit }) {
  const doc = view?.document;
  if (!view || !doc) return () => {};

  let ctrlHeld = false;
  let session = null;

  function valid(current) {
    const next = read();
    return !!next &&
      next.activeKey === current.activeKey &&
      next.items.length === current.items.length &&
      next.items.every((item, index) => item.key === current.items[index].key);
  }

  function cancel() {
    if (session) {
      if (session.candidate) preview(null);
      session = null;
    }
  }

  function resetAll() {
    ctrlHeld = false;
    cancel();
  }

  function onKeyDown(event) {
    if (event.key === 'Control') {
      if (!event.metaKey && !event.altKey) {
        ctrlHeld = true;
      } else {
        resetAll();
      }
      return;
    }
    if (!session) return;
    if (event.key === 'Escape') {
      event.preventDefault?.();
      event.stopPropagation?.();
      cancel();
      return;
    }
    if (event.metaKey || event.altKey) {
      cancel();
    }
  }

  function onKeyUp(event) {
    if (event.key !== 'Control') return;
    ctrlHeld = false;
    if (!session) return;
    const { snapshot, candidate } = session;
    const shouldCommit = !!candidate && candidate.key !== snapshot.activeKey && valid(snapshot);
    cancel();
    if (shouldCommit) commit(candidate);
  }

  function onWheel(event) {
    if (!event.ctrlKey) {
      if (ctrlHeld || session) resetAll();
      return;
    }
    // Ignore trackpad pinch-to-zoom (synthetic ctrlKey without physical Control keydown)
    // and multi-modifier chords.
    if (!ctrlHeld || event.metaKey || event.altKey) {
      cancel();
      return;
    }
    // Yield to any local Ctrl+wheel zoom handler (PDF, Paper HTML, remote canvas, ReactFlow, modals).
    if (event.defaultPrevented) {
      cancel();
      return;
    }

    if (!session) {
      const snapshot = read();
      const startIndex = snapshot?.items?.findIndex(item => item.key === snapshot.activeKey) ?? -1;
      if (!snapshot || !(startIndex >= 0) || snapshot.items.length < 2 ||
          !allowsCtrlWheelTabPreview(event.target, snapshot.root)) return;
      session = { snapshot, index: startIndex, accum: 0, candidate: null };
    } else if (!valid(session.snapshot) || !allowsCtrlWheelTabPreview(event.target, session.snapshot.root)) {
      cancel();
      return;
    }

    if (event.cancelable) event.preventDefault();
    event.stopPropagation?.();

    const delta = normalizeWheelStepDelta(event);
    if (!delta) return;

    if (session.accum !== 0 && Math.sign(delta) !== Math.sign(session.accum)) {
      session.accum = 0;
    }
    session.accum += delta;

    while (Math.abs(session.accum) >= STEP_DISTANCE) {
      const step = Math.sign(session.accum);
      session.accum -= step * STEP_DISTANCE;
      const nextIndex = Math.max(0, Math.min(session.snapshot.items.length - 1, session.index + step));
      if (nextIndex === session.index) {
        session.accum = 0;
        if (!session.candidate) {
          session.candidate = session.snapshot.items[session.index];
          preview(session.candidate);
        }
        break;
      }
      session.index = nextIndex;
      session.candidate = session.snapshot.items[session.index];
      preview(session.candidate);
    }
  }

  view.addEventListener('keydown', onKeyDown, true);
  view.addEventListener('keyup', onKeyUp, true);
  view.addEventListener('wheel', onWheel, { capture: false, passive: false });
  view.addEventListener('blur', resetAll);
  doc.addEventListener('visibilitychange', resetAll);
  doc.addEventListener('pointerdown', cancel, true);

  return () => {
    view.removeEventListener('keydown', onKeyDown, true);
    view.removeEventListener('keyup', onKeyUp, true);
    view.removeEventListener('wheel', onWheel, false);
    view.removeEventListener('blur', resetAll);
    doc.removeEventListener('visibilitychange', resetAll);
    doc.removeEventListener('pointerdown', cancel, true);
    resetAll();
  };
}
