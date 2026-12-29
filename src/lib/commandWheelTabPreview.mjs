import { isConversationNavModifier } from '../utils/navModifiers.js';

const STEP_DISTANCE = 13.3;
const LINE_PIXELS = 14;
export const PREVIEW_CANCEL_EVENT = 'flops:conversation-preview-cancel';
// Minimum startup delay floor before the first OS repeat step (real macOS/Windows
// InitialKeyRepeat is typically 225–500ms) and fixed pacing interval between
// subsequent repeat steps (chosen at 80ms so both 33ms fast repeat and macOS
// default ~90ms repeat land in a steady ~85–100ms/tab cadence without halving).
export const KEYBOARD_REPEAT_DELAY_MS = 180;
export const KEYBOARD_REPEAT_INTERVAL_MS = 80;

const MODIFIER_NAMES = ['Meta', 'Ctrl', 'Alt', 'Shift'];
const activeEscapeHandlers = new Set();

export function hasActiveTabPreviewSession() {
  return activeEscapeHandlers.size > 0;
}

/**
 * If any conversation/workspace tab preview session is active and `event` is an
 * Escape press matching (or without extra unrelated modifiers beyond) the session's
 * held modifiers, cancel the preview and fully consume the Escape event so neither
 * Command+Escape (Settings) nor plain Escape (Sidebar) fires.
 */
export function consumeActiveTabPreviewEscape(event) {
  if (!event || activeEscapeHandlers.size === 0) return false;
  let consumed = false;
  for (const fn of [...activeEscapeHandlers]) {
    if (fn(event)) consumed = true;
  }
  return consumed;
}
const MODIFIER_KEY_TO_NAME = {
  Meta: 'Meta',
  Control: 'Ctrl',
  Alt: 'Alt',
  AltGraph: 'Alt',
  Shift: 'Shift',
};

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

function isModifierHeldOnEvent(event, mod) {
  if (!event) return false;
  if (mod === 'Meta') return !!event.metaKey;
  if (mod === 'Ctrl') return !!event.ctrlKey;
  if (mod === 'Alt') return !!event.altKey;
  if (mod === 'Shift') return !!event.shiftKey;
  return false;
}

/**
 * Determine which modifier(s) must remain held for a keyboard tab-preview session.
 * Returns null for non-keyboard calls, two-stroke chords, modifierless bindings (e.g. F7),
 * or events without the required modifier currently pressed (caller falls back to immediate switch).
 */
export function extractHeldModifiersForBinding(binding, event, mac = false) {
  if (!event) return null;
  if (typeof binding === 'string' && binding.trim()) {
    const strokes = binding.trim().split(/\s+/);
    if (strokes.length !== 1) return null;
    const normalized = strokes[0]
      .replace(/^Nav\+/, mac ? 'Meta+' : 'Alt+')
      .replace(/Mod/g, mac ? 'Meta' : 'Ctrl');
    const parts = normalized.split('+');
    if (parts.length < 2) return null;
    const mods = parts.slice(0, -1).filter((p) => MODIFIER_NAMES.includes(p));
    if (!mods.length) return null;
    if (!mods.every((m) => isModifierHeldOnEvent(event, m))) return null;
    return mods;
  }
  const fallback = mac ? 'Meta' : 'Alt';
  return isModifierHeldOnEvent(event, fallback) ? [fallback] : null;
}

function isAnyHeldModifierReleased(event, heldModifiers) {
  if (!Array.isArray(heldModifiers) || heldModifiers.length === 0) return true;
  const releasedKeyMod = MODIFIER_KEY_TO_NAME[event?.key] || '';
  for (const mod of heldModifiers) {
    if (releasedKeyMod === mod || !isModifierHeldOnEvent(event, mod)) return true;
  }
  return false;
}

function isConfirmEnterEvent(event, heldModifiers) {
  if (!event || event.defaultPrevented) return false;
  if (event.key !== 'Enter' && event.code !== 'Enter' && event.code !== 'NumpadEnter') return false;
  const allowed = new Set(Array.isArray(heldModifiers) ? heldModifiers : []);
  for (const mod of MODIFIER_NAMES) {
    if (isModifierHeldOnEvent(event, mod) && !allowed.has(mod)) return false;
  }
  return true;
}

function isCancelEscapeEvent(event, heldModifiers) {
  if (!event || event.defaultPrevented) return false;
  if (event.isComposing || event.keyCode === 229) return false;
  if (event.key !== 'Escape' && event.code !== 'Escape') return false;
  const allowed = new Set(Array.isArray(heldModifiers) ? heldModifiers : []);
  for (const mod of MODIFIER_NAMES) {
    if (isModifierHeldOnEvent(event, mod) && !allowed.has(mod)) return false;
  }
  return true;
}

function normalizeStepKeyName(key) {
  if (typeof key !== 'string') return '';
  const trimmed = key.trim();
  return trimmed ? trimmed.toLowerCase() : '';
}

function extractBindingKeyName(binding) {
  if (typeof binding !== 'string' || !binding.trim()) return '';
  const strokes = binding.trim().split(/\s+/);
  if (strokes.length !== 1) return '';
  const parts = strokes[0].split('+');
  return normalizeStepKeyName(parts[parts.length - 1] || '');
}

function createStepKeyEntry(delta, event, binding) {
  const code = typeof event?.code === 'string' ? event.code.trim() : '';
  const key = normalizeStepKeyName(event?.key);
  const bindingKey = extractBindingKeyName(binding);
  return { delta: delta < 0 ? -1 : 1, code, key, bindingKey };
}

function matchesStepKeyEvent(entry, event) {
  if (!entry || !event) return false;
  const evCode = typeof event.code === 'string' ? event.code.trim() : '';
  if (entry.code && evCode) return entry.code === evCode;
  const evKey = normalizeStepKeyName(event.key);
  if (!evKey) return false;
  return (!!entry.key && evKey === entry.key) || (!!entry.bindingKey && evKey === entry.bindingKey);
}

/**
 * Unified conversation tab preview controller shared by:
 * - macOS Command + wheel / trackpad scroll (mac only, identical to legacy attachCommandWheelTabPreview)
 * - Conversation prev/next keyboard shortcuts on all platforms (macOS Command+Arrows,
 *   Windows/Linux Alt+Arrows, and custom single-stroke modifier bindings)
 *
 * Highlights candidate tabs (including when returning to the active tab or clamping at edges),
 * commits ONCE when the held modifier is released, and cancels without committing on blur,
 * visibilitychange, pointerdown, unrelated keys/shortcuts, or stale tab mutations.
 */
export function createConversationTabPreview({
  view,
  mac = false,
  enableWheel = mac,
  enableKeyboardRepeat = false,
  repeatDelayMs = KEYBOARD_REPEAT_DELAY_MS,
  repeatIntervalMs = KEYBOARD_REPEAT_INTERVAL_MS,
  now: customNow = null,
  read,
  preview,
  commit,
  isStepEvent = null,
}) {
  const doc = view?.document;
  if (!view || !doc) {
    return {
      stepByKeyboard: () => ({ handled: false, fallbackImmediate: true }),
      cancel: () => {},
      dispose: () => {},
    };
  }

  const nowFn = typeof customNow === 'function'
    ? customNow
    : () => (typeof view.performance?.now === 'function' ? view.performance.now() : Date.now());
  const resolvedRepeatDelayMs = Number.isFinite(repeatDelayMs) && repeatDelayMs >= 0
    ? repeatDelayMs
    : KEYBOARD_REPEAT_DELAY_MS;
  const resolvedRepeatIntervalMs = Number.isFinite(repeatIntervalMs) && repeatIntervalMs > 0
    ? repeatIntervalMs
    : KEYBOARD_REPEAT_INTERVAL_MS;

  let session = null;
  let lastHandledStepEvent = null;

  function clearKeyboardHold() {
    if (session) {
      session.activePress = null;
    }
  }

  // Long-press repeat is strictly gated on real OS `keydown (repeat: true)` events
  // rather than a blind timer armed on `repeat: false`. On macOS, AppKit's
  // -[NSApplication sendEvent:] drops NSEventTypeKeyUp while Command (Meta) is held;
  // gating on real repeat events guarantees a short tap while holding Command NEVER
  // runs away even when keyup is swallowed or a live dev main process was not restarted.
  function handleRepeatKeyDown(event) {
    if (!enableKeyboardRepeat || !session || !session.activePress) return false;
    if (!matchesStepKeyEvent(session.activePress, event)) return false;
    if (!session.heldModifiers.every((mod) => isModifierHeldOnEvent(event, mod))) {
      cancel();
      return false;
    }
    if (!valid(session.snapshot)) {
      cancel();
      return false;
    }
    const ts = nowFn();
    const active = session.activePress;
    if (!active.repeating) {
      if (ts - active.pressedAt < resolvedRepeatDelayMs) return false;
      active.repeating = true;
    } else if (ts - active.lastStepAt < resolvedRepeatIntervalMs) {
      return false;
    }
    active.lastStepAt = ts;
    const step = active.delta;
    const nextIndex = Math.max(0, Math.min(session.snapshot.items.length - 1, session.index + step));
    if (nextIndex === session.index) return false;
    session.index = nextIndex;
    session.candidate = session.snapshot.items[nextIndex];
    preview(session.candidate);
    return true;
  }

  function handleStepKeyUp(event) {
    if (!session || !session.activePress) return;
    if (matchesStepKeyEvent(session.activePress, event)) {
      session.activePress = null;
    }
  }

  function valid(current) {
    const next = read();
    return !!next &&
      next.activeKey === current.activeKey &&
      next.items.length === current.items.length &&
      next.items.every((item, index) => item.key === current.items[index].key);
  }

  function cancel() {
    lastHandledStepEvent = null;
    activeEscapeHandlers.delete(tryConsumeEscape);
    if (!session) return;
    session.activePress = null;
    if (session.candidate) preview(null);
    session = null;
  }

  function tryConsumeEscape(event) {
    if (!session || !isCancelEscapeEvent(event, session.heldModifiers)) return false;
    cancel();
    if (event.cancelable) event.preventDefault();
    event.stopPropagation?.();
    event.stopImmediatePropagation?.();
    return true;
  }

  function activateSession(nextSession) {
    session = nextSession;
    activeEscapeHandlers.add(tryConsumeEscape);
  }

  function onKeyDown(event) {
    if (event && event === lastHandledStepEvent) {
      lastHandledStepEvent = null;
      return;
    }
    if (!session) return;
    if (event.isComposing || event.keyCode === 229) {
      cancel();
      return;
    }
    const modName = MODIFIER_KEY_TO_NAME[event.key] || '';
    if (modName) {
      // Allow repeats of an already-held session modifier; adding an extra modifier
      // (e.g. Command + Shift for workspace nav) cancels preview cleanly.
      if (!session.heldModifiers.includes(modName)) cancel();
      return;
    }
    if (typeof isStepEvent === 'function' && isStepEvent(event)) {
      // Keep the preview session alive for subsequent step presses and consume OS key-repeat
      // without leaking cursor jumps into the composer/editor; when keyboard hold-repeat is
      // enabled, real OS repeat events advance preview at a fixed cadence.
      if (event.repeat) {
        if (event.cancelable) event.preventDefault();
        event.stopPropagation?.();
        handleRepeatKeyDown(event);
      }
      return;
    }
    if (session.candidate && isConfirmEnterEvent(event, session.heldModifiers)) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();
      const { snapshot, candidate } = session;
      const shouldCommit = !!candidate && candidate.key !== snapshot.activeKey && valid(snapshot);
      cancel();
      if (shouldCommit) commit(candidate);
      return;
    }
    if (tryConsumeEscape(event)) return;
    cancel();
  }

  function onKeyUp(event) {
    if (!session) return;
    if (isAnyHeldModifierReleased(event, session.heldModifiers)) {
      const { snapshot, candidate } = session;
      const shouldCommit = !!candidate && candidate.key !== snapshot.activeKey && valid(snapshot);
      cancel();
      if (shouldCommit) commit(candidate);
      return;
    }
    handleStepKeyUp(event);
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
      activateSession({ snapshot, index: startIndex, accum: 0, candidate: null, heldModifiers: ['Meta'], activePress: null });
    } else if (!valid(session.snapshot) || !allowsCommandWheelTabPreview(event.target, session.snapshot.root)) {
      cancel();
      return;
    } else {
      clearKeyboardHold();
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

  function stepByKeyboard(delta, event, { binding } = {}) {
    if (event?.repeat) {
      if (event.cancelable) event.preventDefault();
      event.stopPropagation?.();
      lastHandledStepEvent = event;
      if (enableKeyboardRepeat) handleRepeatKeyDown(event);
      return { handled: true, candidate: session?.candidate ?? null };
    }
    const heldModifiers = extractHeldModifiersForBinding(binding, event, mac);
    if (!heldModifiers) {
      cancel();
      return { handled: false, fallbackImmediate: true };
    }
    const snapshot = read();
    if (!snapshot) {
      cancel();
      return { handled: true, blocked: true, candidate: null };
    }
    const startIndex = snapshot.items?.findIndex(item => item.key === snapshot.activeKey) ?? -1;
    if (!(startIndex >= 0) || snapshot.items.length < 2) {
      cancel();
      return { handled: true, candidate: null };
    }

    if (session && !valid(session.snapshot)) {
      cancel();
    }
    if (!session) {
      activateSession({ snapshot, index: startIndex, accum: 0, candidate: null, heldModifiers, activePress: null });
    } else {
      session.heldModifiers = heldModifiers;
      session.accum = 0;
    }

    const step = delta < 0 ? -1 : 1;
    const nextIndex = Math.max(0, Math.min(session.snapshot.items.length - 1, session.index + step));
    session.index = nextIndex;
    session.candidate = session.snapshot.items[nextIndex];
    lastHandledStepEvent = event;
    preview(session.candidate);

    if (enableKeyboardRepeat) {
      const entry = createStepKeyEntry(step, event, binding);
      const ts = nowFn();
      session.activePress = {
        ...entry,
        pressedAt: ts,
        repeating: false,
        lastStepAt: ts,
      };
    }

    return { handled: true, candidate: session.candidate };
  }

  view.addEventListener('keydown', onKeyDown, true);
  view.addEventListener('keyup', onKeyUp, true);
  if (enableWheel) {
    view.addEventListener('wheel', onWheel, { capture: false, passive: false });
  }
  view.addEventListener('blur', cancel);
  view.addEventListener(PREVIEW_CANCEL_EVENT, cancel);
  doc.addEventListener('visibilitychange', cancel);
  doc.addEventListener('pointerdown', cancel, true);

  function dispose() {
    view.removeEventListener('keydown', onKeyDown, true);
    view.removeEventListener('keyup', onKeyUp, true);
    if (enableWheel) {
      view.removeEventListener('wheel', onWheel, false);
    }
    view.removeEventListener('blur', cancel);
    view.removeEventListener(PREVIEW_CANCEL_EVENT, cancel);
    doc.removeEventListener('visibilitychange', cancel);
    doc.removeEventListener('pointerdown', cancel, true);
    cancel();
  }

  return { stepByKeyboard, cancel, dispose };
}

// macOS-only legacy entry preserved for existing callers and tests:
// hold Command + mouse wheel or trackpad scroll to preview and confirm on release.
export function attachCommandWheelTabPreview({ view, mac = false, read, preview, commit }) {
  if (!mac || !view || !view.document) return () => {};
  return createConversationTabPreview({ view, mac, enableWheel: true, read, preview, commit }).dispose;
}
