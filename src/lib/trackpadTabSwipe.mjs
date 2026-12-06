const PHASE_BEGAN = 1;
const PHASE_CHANGED = 4;
const PHASE_ENDED = 8;
const PHASE_CANCELLED = 16;
const INTENT_DISTANCE = 10;
const TAB_DISTANCE = 108;
const TAB_HYSTERESIS = 12;
const MISSING_END_MS = 1500;

const EXCLUDED = [
  'iframe', 'webview', 'embed', 'object', '.cobrowser-viewport-wrap',
  '.cm-editor', '.monaco-editor', '.xterm', '.react-flow', '.ProseMirror',
  'input', 'textarea', '[contenteditable="true"]', '[inert]', '[aria-hidden="true"]',
  '[aria-modal="true"]', '[role="menu"]',
].join(',');

export function conversationSwipeRegion(root, target) {
  const region = target?.closest(".chat-body-main, .cowriter-doc-pane-shell, .cowriter-external-tree-wrap");
  return region && root?.contains(region) && region.closest(".chat-panel-layer.is-active")
    ? region : null;
}

export function allowsTabSwipe(target, region, deltaX) {
  if (!target || !region?.contains(target) || target.closest(EXCLUDED)) return false;
  if (!deltaX) return true;
  const view = region.ownerDocument.defaultView;
  for (let node = target; node; node = node.parentElement) {
    const overflow = node.scrollWidth - node.clientWidth;
    if (overflow > 1) {
      const { overflowX, direction } = view.getComputedStyle(node);
      if (/^(auto|scroll|overlay)$/.test(overflowX)) {
        const left = direction === 'rtl' ? -overflow : 0;
        const right = direction === 'rtl' ? 0 : overflow;
        if (deltaX < 0 ? node.scrollLeft > left + 1 : node.scrollLeft < right - 1) return false;
      }
    }
    if (node === region) break;
  }
  return true;
}

function usable(sample) {
  return sample.kind === 'wheel' && sample.hasPrecise && !sample.ctrlKey && !sample.metaKey &&
    Number.isFinite(sample.deltaX) && Number.isFinite(sample.deltaY);
}

// AppKit owns gesture lifetime and distance. DOM owns hit testing and synchronous cancellation.
export function attachTrackpadTabSwipe({ view, bridge, read, preview, commit }) {
  if (!bridge?.available) return () => {};
  const doc = view.document;
  let gesture = null;
  let timer = null;

  function reset() {
    view.clearTimeout(timer);
    if (gesture?.candidate) preview(null);
    gesture = null;
  }

  function valid(current) {
    const next = read();
    return next?.activeKey === current.activeKey &&
      next?.items.length === current.items.length &&
      next.items.every((item, index) => item.key === current.items[index].key);
  }

  function onSample(sample) {
    if (sample.kind !== 'wheel' || sample.momentumPhase !== 0) return;
    if (sample.phase & PHASE_CANCELLED) return reset();
    if (sample.phase & PHASE_ENDED) {
      const candidate = gesture?.candidate;
      const shouldCommit = candidate && candidate.item.key !== gesture.snapshot.activeKey &&
        candidate.isPresented?.() && valid(gesture.snapshot);
      reset();
      if (shouldCommit) commit(candidate.item);
      return;
    }
    if (!usable(sample) || sample.phase === 0) {
      reset();
      return;
    }

    if (sample.phase & PHASE_BEGAN) {
      reset();
      const snapshot = read();
      const target = doc.elementFromPoint(sample.clientX, sample.clientY);
      const region = snapshot?.regionFor(target);
      const startIndex = snapshot?.items.findIndex(item => item.key === snapshot.activeKey);
      if (!region || !(startIndex >= 0) || snapshot.items.length < 2 ||
          !allowsTabSwipe(target, region, 0)) return;
      gesture = {
        snapshot, region, startIndex, x: 0, y: 0, steps: 0, claimed: false, candidate: null,
        allowsLeft: allowsTabSwipe(target, region, -1),
        allowsRight: allowsTabSwipe(target, region, 1),
      };
    } else if (!(sample.phase & PHASE_CHANGED)) return;
    if (!gesture) return;

    view.clearTimeout(timer);
    timer = view.setTimeout(reset, MISSING_END_MS);
    gesture.x -= sample.deltaX;
    gesture.y -= sample.deltaY;
    if (!gesture.claimed) {
      const x = Math.abs(gesture.x);
      const y = Math.abs(gesture.y);
      if (Math.max(x, y) < INTENT_DISTANCE) return;
      if (x < y * 1.5 || !(gesture.x < 0 ? gesture.allowsLeft : gesture.allowsRight)) return reset();
      gesture.claimed = true;
    }

    const { items } = gesture.snapshot;
    // Cap at the ends so reversing direction responds immediately.
    gesture.x = Math.max(-gesture.startIndex * TAB_DISTANCE,
      Math.min((items.length - 1 - gesture.startIndex) * TAB_DISTANCE, gesture.x));
    const magnitude = Math.abs(gesture.x);
    const direction = Math.sign(gesture.x);
    const previous = Math.sign(gesture.steps) === direction ? Math.abs(gesture.steps) : 0;
    const distance = magnitude < previous * TAB_DISTANCE ? magnitude + TAB_HYSTERESIS : magnitude;
    const stepCount = Math.round(distance / TAB_DISTANCE);
    const steps = direction * stepCount;
    if (steps === gesture.steps) return;
    gesture.steps = steps;
    const item = items[gesture.startIndex + steps];
    const candidate = { item, isPresented: null };
    gesture.candidate = candidate;
    preview(item, isPresented => {
      if (gesture?.candidate === candidate) candidate.isPresented = isPresented;
    });
  }

  function onWheel(event) {
    if (gesture?.claimed && !valid(gesture.snapshot)) reset();
    if (!gesture?.claimed || !event.cancelable || event.ctrlKey || event.metaKey ||
        !gesture.region.contains(event.target) || event.target.closest?.(EXCLUDED)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  const unsubscribe = bridge.onEvent(onSample);
  doc.addEventListener('wheel', onWheel, { capture: true, passive: false });
  view.addEventListener('blur', reset);
  doc.addEventListener('visibilitychange', reset);
  doc.addEventListener('pointerdown', reset, true);
  return () => {
    unsubscribe();
    doc.removeEventListener('wheel', onWheel, true);
    view.removeEventListener('blur', reset);
    doc.removeEventListener('visibilitychange', reset);
    doc.removeEventListener('pointerdown', reset, true);
    reset();
  };
}
