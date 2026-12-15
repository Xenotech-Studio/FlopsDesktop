import { parseNavDigit } from "../utils/navModifiers.js";

export const SETTINGS_IME_POST_COMPOSITION_GUARD_MS = 50;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export function isSettingsTabNavModifier(e, { mac = false } = {}) {
  if (!e) return false;
  return mac
    ? Boolean(e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey)
    : Boolean(e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey);
}

export function isSettingsImeKeyEvent(
  e,
  { composing = false, compositionEndedAt = 0, now = Date.now } = {},
) {
  if (!e) return false;
  const native = e.nativeEvent || e;
  if (
    composing ||
    e.isComposing ||
    native.isComposing ||
    e.keyCode === 229 ||
    native.keyCode === 229 ||
    e.key === "Dead"
  ) {
    return true;
  }
  if (
    e.key === "Escape" &&
    compositionEndedAt > 0 &&
    now() - compositionEndedAt < SETTINGS_IME_POST_COMPOSITION_GUARD_MS
  ) {
    return true;
  }
  return false;
}

export function isTextEditableElement(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const type = String(el.type || "text").toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function") {
    const editableAncestor = el.closest(
      'textarea,[contenteditable]:not([contenteditable="false"]),.cm-editor,.xterm',
    );
    if (editableAncestor) return true;
    const inputAncestor = el.closest("input");
    if (inputAncestor) {
      const type = String(inputAncestor.type || "text").toLowerCase();
      return !NON_TEXT_INPUT_TYPES.has(type);
    }
  }
  return false;
}

export function isEmbeddedPageElement(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "IFRAME" || tag === "WEBVIEW") return true;
  return Boolean(typeof el.closest === "function" && el.closest("iframe,webview"));
}

export function hasOpenNativeOverlay(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  try {
    if (doc.querySelector("dialog:modal")) return true;
  } catch {
    /* ignore */
  }
  try {
    if (doc.querySelector("[popover]:popover-open")) return true;
  } catch {
    /* ignore */
  }
  return false;
}

export function isPlainSettingsEscape(e) {
  return Boolean(
    e &&
      !e.defaultPrevented &&
      !e.repeat &&
      e.key === "Escape" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey,
  );
}

/**
 * Resolve Settings-tab navigation shortcuts:
 * - macOS: Command + 1..9 direct jump, Command + ArrowUp/ArrowDown immediate cyclic step
 * - Windows/Linux: Control + 1..9 direct jump, Control + ArrowUp/ArrowDown immediate cyclic step
 *
 * ArrowUp/ArrowDown yields inside text-editable inputs so native cursor/paragraph shortcuts stay intact.
 */
export function resolveSettingsTabShortcut(
  e,
  {
    sectionIds = [],
    activeSection = "",
    mac = false,
    composing = false,
    compositionEndedAt = 0,
    now = Date.now,
    targetEditable = false,
  } = {},
) {
  if (!e || e.defaultPrevented || e.repeat) return null;
  if (isSettingsImeKeyEvent(e, { composing, compositionEndedAt, now })) return null;
  if (!isSettingsTabNavModifier(e, { mac })) return null;
  if (!Array.isArray(sectionIds) || sectionIds.length === 0) return null;

  const digit = parseNavDigit(e);
  if (digit != null) {
    if (digit < 1 || digit > sectionIds.length) return null;
    return {
      type: "select",
      sectionId: sectionIds[digit - 1],
      digit,
    };
  }

  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    if (targetEditable) return null;
    if (sectionIds.length < 2) return null;
    const delta = e.key === "ArrowUp" ? -1 : 1;
    const currentIndex = sectionIds.indexOf(activeSection);
    const nextIndex =
      currentIndex < 0
        ? delta > 0
          ? 0
          : sectionIds.length - 1
        : (currentIndex + delta + sectionIds.length) % sectionIds.length;
    return {
      type: "cycle",
      sectionId: sectionIds[nextIndex],
      delta,
    };
  }

  return null;
}

/**
 * Compute shortcut hint badges for each Settings tab in actual visual order.
 * - First 9 tabs get numeric badges 1..9.
 * - Executor gets its optional macOS shortcut label (e.g. "Esc").
 * - Cyclic previous / next tabs relative to activeSection get "up" / "down" direction arrows.
 */
export function computeSettingsTabBadges({
  sectionIds = [],
  activeSection = "",
  mac = false,
  executorCmdHint = "",
} = {}) {
  const badges = new Map();
  if (!Array.isArray(sectionIds) || sectionIds.length === 0) return badges;

  sectionIds.slice(0, 9).forEach((id, index) => {
    badges.set(id, { number: index + 1 });
  });

  if (mac && executorCmdHint && sectionIds.includes("executor")) {
    const existing = badges.get("executor") || {};
    badges.set("executor", { ...existing, label: executorCmdHint });
  }

  if (sectionIds.length >= 2) {
    const currentIndex = sectionIds.indexOf(activeSection);
    if (currentIndex >= 0) {
      const prevIndex = (currentIndex - 1 + sectionIds.length) % sectionIds.length;
      const nextIndex = (currentIndex + 1) % sectionIds.length;
      const prevId = sectionIds[prevIndex];
      const nextId = sectionIds[nextIndex];
      if (prevId !== activeSection) {
        badges.set(prevId, { ...(badges.get(prevId) || {}), direction: "up" });
      }
      if (nextId !== activeSection && nextId !== prevId) {
        badges.set(nextId, { ...(badges.get(nextId) || {}), direction: "down" });
      }
    }
  }

  return badges;
}

/**
 * Capture + bubble Escape controller for Settings main view.
 * Yields to:
 * - IME composition (including brief post-compositionend window)
 * - Modals / dropdowns / popovers / shortcut recording (via capture snapshot + live isBlocked)
 * - Embedded iframes / webviews
 * - Text inputs (first Esc blurs non-dirty text input instead of exiting; never discards unsaved drafts)
 */
export function createSettingsEscapeController({
  isBlocked = () => false,
  hasUnsavedDraft = () => false,
  onExitSettings = () => {},
  getActiveElement = () => (typeof document !== "undefined" ? document.activeElement : null),
  now = Date.now,
} = {}) {
  const blockedEvents = new WeakSet();
  let composing = false;
  let compositionEndedAt = 0;

  const onCompositionStart = () => {
    composing = true;
  };
  const onCompositionEnd = () => {
    composing = false;
    compositionEndedAt = now();
  };
  const clear = () => {
    composing = false;
  };

  const onCaptureKeyDown = (e) => {
    if (
      e &&
      e.key === "Escape" &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey
    ) {
      if (isBlocked(e)) blockedEvents.add(e);
    }
  };

  const onBubbleKeyDown = (e) => {
    if (!isPlainSettingsEscape(e)) return "ignored";
    if (isSettingsImeKeyEvent(e, { composing, compositionEndedAt, now })) return "ime";
    if (blockedEvents.has(e) || isBlocked(e)) return "blocked";

    const activeEl = getActiveElement?.() || null;
    if (isEmbeddedPageElement(e.target) || isEmbeddedPageElement(activeEl)) {
      return "embedded";
    }

    const unsaved = Boolean(hasUnsavedDraft?.());
    const editableTarget = isTextEditableElement(e.target);
    const editableActive = isTextEditableElement(activeEl);
    if (editableTarget || editableActive) {
      e.preventDefault?.();
      e.stopPropagation?.();
      if (!unsaved && editableActive && typeof activeEl?.blur === "function") {
        activeEl.blur();
        return "input-blur";
      }
      return unsaved ? "unsaved-draft" : "input-blur";
    }

    if (unsaved) {
      e.preventDefault?.();
      e.stopPropagation?.();
      return "unsaved-draft";
    }

    e.preventDefault?.();
    e.stopPropagation?.();
    onExitSettings?.();
    return "exit";
  };

  return {
    onCompositionStart,
    onCompositionEnd,
    onCaptureKeyDown,
    onBubbleKeyDown,
    clear,
    isComposing: () => composing,
    getCompositionEndedAt: () => compositionEndedAt,
  };
}
