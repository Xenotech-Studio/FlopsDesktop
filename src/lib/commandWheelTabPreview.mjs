import { isConversationNavModifier } from '../utils/navModifiers.js';

const STEP_DISTANCE = 13.3;
const LINE_PIXELS = 14;

// Surfaces that own Command+wheel zoom or must not switch conversation tabs underneath.
export const COMMAND_WHEEL_EXCLUDED = [
  'iframe', 'webview', 'embed', 'object',
  '.cobrowser-viewport-wrap',
  '.paper-pdfjs-scroll',
  '.paper-html-processed-scroll',
  '.react-flow',
  '.conv-sidebar',
  '[inert]', '[aria-hidden="true"]', '[aria-modal="true"]', '[role="menu"]',
].join(',');

export function allowsCommandWheelTabPreview(target, root) {
  return !!target && !!root?.contains?.(target) && !target.closest?.(COMMAND_WHEEL_EXCLUDED);
}

export function normalizeWheelStepDelta(event) {
  const dx = Number(event?.deltaX) || 0;
  const dy = Number(event?.deltaY) || 0;
  const raw = Math.abs(dx) > Math.abs(dy) ? dx : dy;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  const unit = event.deltaMode === 1 ? LINE_PIXELS : event.deltaMode === 2 ? STEP_DISTANCE : 1;
  const scaled = raw * unit;
  // Cap each single wheel event to one tab step so a discrete mouse notch
  // (40/100/120px or 3 lines) advances one conversation without skipping.
  return Math.max(-STEP_DISTANCE, Math.min(STEP_DISTANCE, scaled));
}

// macOS-only: hold Command + mouse wheel or trackpad scroll to continuously
// preview conversation tabs (same conversation layer as Command+1..9 and
// Command+Arrows, highlighting even when returning to the active tab) and
// confirm on Command release. Other platforms install nothing.
export function attachCommandWheelTabPreview({ view, mac = false, read, preview, commit }) {
  const doc = view?.document;
  if (!mac || !view || !doc) return () => {};

  let session = null;

  function valid(current) {
    const next = read();
    return !!next &&
      next.activeKey === current.activeKey &&
      next.items.length === current.items.length &&
      next.items.every((item, index) => item.key === current.items[index].key);
  }

  function cancel() {
    if (!session) return;
    if (session.candidate) preview(null);
    session = null;
  }

  function onKeyDown(event) {
    if (session && event.key !== 'Meta') cancel();
  }

  function onKeyUp(event) {
    if (!session) return;
    if (event.key !== 'Meta' && event.metaKey) return;
    const { snapshot, candidate } = session;
    const shouldCommit = !!candidate && candidate.key !== snapshot.activeKey && valid(snapshot);
    cancel();
    if (shouldCommit) commit(candidate);
  }

  function onWheel(event) {
    if (!isConversationNavModifier(event, { isMac: true })) {
      cancel();
      return;
    }
    // Yield to local Command+wheel zoom handlers (PDF, Paper HTML, remote canvas, modals).
    if (event.defaultPrevented) {
      cancel();
      return;
    }

    if (!session) {
      const snapshot = read();
      const startIndex = snapshot?.items?.findIndex(item => item.key === snapshot.activeKey) ?? -1;
      if (!snapshot || !(startIndex >= 0) || snapshot.items.length < 2 ||
          !allowsCommandWheelTabPreview(event.target, snapshot.root)) return;
      session = { snapshot, index: startIndex, accum: 0, candidate: null };
    } else if (!valid(session.snapshot) || !allowsCommandWheelTabPreview(event.target, session.snapshot.root)) {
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
  view.addEventListener('blur', cancel);
  doc.addEventListener('visibilitychange', cancel);
  doc.addEventListener('pointerdown', cancel, true);

  return () => {
    view.removeEventListener('keydown', onKeyDown, true);
    view.removeEventListener('keyup', onKeyUp, true);
    view.removeEventListener('wheel', onWheel, false);
    view.removeEventListener('blur', cancel);
    doc.removeEventListener('visibilitychange', cancel);
    doc.removeEventListener('pointerdown', cancel, true);
    cancel();
  };
}
