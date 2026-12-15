/**
 * Pure helpers for:
 * 1) Cross-platform Cmd+E (macOS) / Ctrl+E (Windows/Linux) shortcut matching
 *    and context-priority checks for the composer quick device list.
 * 2) Quick device list search keyboard selection and IME composition guards.
 */

export const IME_POST_COMPOSITION_GUARD_MS = 50;

/**
 * Resolve runtime platform ("darwin" | "win32" | "linux" | ...).
 * Prefers explicit platform (e.g. coreApi.platform), then window.flopsCore.platform,
 * then navigator.platform.
 */
export function resolveShortcutPlatform(explicitPlatform) {
  if (typeof explicitPlatform === "string" && explicitPlatform.trim()) {
    return explicitPlatform.trim().toLowerCase();
  }
  const corePlatform =
    typeof window !== "undefined" ? window.flopsCore?.platform : undefined;
  if (typeof corePlatform === "string" && corePlatform.trim()) {
    return corePlatform.trim().toLowerCase();
  }
  const navPlatform =
    typeof globalThis !== "undefined" ? globalThis.navigator?.platform || "" : "";
  if (/Mac/i.test(navPlatform)) return "darwin";
  if (/Win/i.test(navPlatform)) return "win32";
  return "linux";
}

export function isMacShortcutPlatform(platform) {
  return resolveShortcutPlatform(platform) === "darwin";
}

/**
 * Guard against IME composition keys (active composition, keyCode 229, Process/Dead,
 * and post-compositionend Enter within 50ms on WebKit/Chromium).
 */
export function isImeShortcutEvent(
  event,
  { composing = false, compositionEndedAt = 0, now = Date.now } = {},
) {
  if (!event) return true;
  const native = event.nativeEvent || event;
  if (
    composing ||
    event.isComposing ||
    native.isComposing ||
    event.keyCode === 229 ||
    native.keyCode === 229 ||
    event.key === "Process" ||
    event.key === "Dead"
  ) {
    return true;
  }
  if (
    event.key === "Enter" &&
    compositionEndedAt > 0 &&
    now() - compositionEndedAt >= 0 &&
    now() - compositionEndedAt < IME_POST_COMPOSITION_GUARD_MS
  ) {
    return true;
  }
  return false;
}

/**
 * Match exact Command+<key> on macOS or Control+<key> on Windows/Linux.
 * - macOS: metaKey ONLY (never steals Ctrl+<key> Emacs shortcuts)
 * - Windows/Linux: ctrlKey ONLY (never steals Meta+<key> / Win+<key>)
 * - Rejects Shift/Alt combinations, auto-repeat, defaultPrevented, and IME events.
 */
function isPrimaryModLetterShortcutEvent(
  event,
  letter,
  { platform, composing = false, compositionEndedAt = 0, now = Date.now } = {},
) {
  if (!event || event.defaultPrevented || event.repeat) return false;
  if (isImeShortcutEvent(event, { composing, compositionEndedAt, now })) return false;
  if (event.altKey || event.shiftKey) return false;
  if (String(event.key || "").toLowerCase() !== letter) return false;

  const mac = isMacShortcutPlatform(platform);
  if (mac) {
    return Boolean(event.metaKey) && !event.ctrlKey;
  }
  return Boolean(event.ctrlKey) && !event.metaKey;
}

/**
 * Match exact Command+E on macOS or Control+E on Windows/Linux.
 */
export function isQuickDeviceListShortcutEvent(event, opts = {}) {
  return isPrimaryModLetterShortcutEvent(event, "e", opts);
}

/**
 * Match exact Command+F on macOS or Control+F on Windows/Linux.
 */
export function isQuickDeviceListFindShortcutEvent(event, opts = {}) {
  return isPrimaryModLetterShortcutEvent(event, "f", opts);
}

/**
 * Decide whether Command+F (macOS) / Control+F (Windows/Linux) should focus the
 * quick device list's top search box instead of falling through to global find.
 * Only active when this modal is open and topmost (no nested share/auth modal),
 * search box is available, and outside IME composition / editor / browser.
 */
export function shouldFocusQuickDeviceListSearch(
  event,
  {
    platform,
    open = false,
    searchAvailable = true,
    composing = false,
    compositionEndedAt = 0,
    now = Date.now,
    hasNestedModal = false,
    activeElement = null,
  } = {},
) {
  if (!open || !searchAvailable || hasNestedModal) return false;
  if (!isQuickDeviceListFindShortcutEvent(event, { platform, composing, compositionEndedAt, now })) {
    return false;
  }
  if (isEditorOrBrowserShortcutTarget(event.target, activeElement)) return false;
  return true;
}

const EDITOR_OR_BROWSER_SELECTOR = [
  // Code editors & integrated terminals (Cocoder / CodeMirror / Monaco / xterm)
  ".cm-editor",
  ".monaco-editor",
  ".xterm",
  ".left-pane-cocoder",
  '[data-left-pane-mode="cocoder"]',
  // Built-in browser (Cobrowser) chrome & embedded frames
  ".cobrowser-group-host",
  ".left-pane-placeholder--cobrowser",
  '[data-left-pane-mode="cobrowser"]',
  ".browser-addressbar",
  ".cobrowser-addressbar",
  "webview",
  "iframe",
  // Document / task editors (Cowriter / FlowDoc / Coplanner)
  ".cowriter-doc-pane-shell",
  ".cowriter-doc-pane",
  ".cowriter-rich-editor-wrap",
  '[data-left-pane-mode="cowriter"]',
  '[data-left-pane-mode="coplanner"]',
].join(",");

const BLOCKED_CONTEXT_SELECTOR = [
  EDITOR_OR_BROWSER_SELECTOR,
  // Sidebar / dialogs / menus / popups
  ".conv-sidebar",
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(",");

const EDITABLE_TARGET_SELECTOR =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"])';

const COMPOSER_ALLOW_SELECTOR =
  ".chat-composer-wrap,.composer-pill,.composer-field";

function matchesClosest(el, selector) {
  if (!el || typeof el.closest !== "function") return false;
  return Boolean(el.closest(selector));
}

/**
 * Determine whether the event target (or activeElement) belongs to a context that
 * owns its own Cmd/Ctrl+E behavior (code editor, terminal, browser, doc editor,
 * sidebar, modal/menu, or an editable control outside the conversation composer).
 */
export function isBlockedQuickDeviceListTarget(target, activeElement = null) {
  const candidates = [];
  if (target && typeof target.closest === "function") candidates.push(target);
  if (
    activeElement &&
    activeElement !== target &&
    typeof activeElement.closest === "function"
  ) {
    candidates.push(activeElement);
  }

  for (const el of candidates) {
    if (matchesClosest(el, BLOCKED_CONTEXT_SELECTOR)) return true;
    if (matchesClosest(el, EDITABLE_TARGET_SELECTOR)) {
      if (!matchesClosest(el, COMPOSER_ALLOW_SELECTOR)) return true;
    }
  }
  return false;
}

/**
 * Check whether the composer host element is currently mounted, visible, and
 * interactive (not hidden via display:none, inert, or aria-hidden="true").
 */
export function isComposerHostAvailable(hostEl) {
  if (!hostEl) return false;
  if (hostEl.isConnected === false) return false;
  if (matchesClosest(hostEl, "[inert]")) return false;
  if (matchesClosest(hostEl, '[aria-hidden="true"]')) return false;
  if (typeof hostEl.checkVisibility === "function") {
    return Boolean(hostEl.checkVisibility());
  }
  if (typeof hostEl.getClientRects === "function") {
    return hostEl.getClientRects().length > 0;
  }
  return true;
}

/**
 * Full decision gate for opening the quick device list via Cmd+E / Ctrl+E.
 */
export function shouldTriggerQuickDeviceListShortcut(
  event,
  {
    platform,
    composing = false,
    compositionEndedAt = 0,
    now = Date.now,
    active = true,
    modalOpen = false,
    hostEl = null,
    isBlockedOverlay = () => false,
    activeElement = null,
  } = {},
) {
  if (!active || modalOpen) return false;
  if (!isQuickDeviceListShortcutEvent(event, { platform, composing, compositionEndedAt, now })) {
    return false;
  }
  if (typeof isBlockedOverlay === "function" && isBlockedOverlay()) return false;
  if (hostEl && !isComposerHostAvailable(hostEl)) return false;
  if (isBlockedQuickDeviceListTarget(event.target, activeElement)) return false;
  return true;
}

/**
 * Determine whether the event target (or activeElement) belongs to a code editor,
 * terminal, built-in browser, or document/task editor that owns its own Cmd/Ctrl+E.
 */
export function isEditorOrBrowserShortcutTarget(target, activeElement = null) {
  const candidates = [];
  if (target && typeof target.closest === "function") candidates.push(target);
  if (
    activeElement &&
    activeElement !== target &&
    typeof activeElement.closest === "function"
  ) {
    candidates.push(activeElement);
  }
  for (const el of candidates) {
    if (matchesClosest(el, EDITOR_OR_BROWSER_SELECTOR)) return true;
  }
  return false;
}

/**
 * Determine whether another visible modal/alertdialog (e.g. nested DeviceShareModal
 * or an authorization dialog) is open alongside/above the quick device list modal.
 */
export function hasOtherVisibleModal(ownModalEl = null, doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelectorAll !== "function") return false;
  if (doc.querySelector?.(".device-share-modal-backdrop")) return true;
  const dialogs = doc.querySelectorAll(
    '[aria-modal="true"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])',
  );
  for (const el of dialogs) {
    if (ownModalEl && (el === ownModalEl || ownModalEl.contains?.(el))) continue;
    const rects = typeof el.getClientRects === "function" ? el.getClientRects() : [{ width: 1, height: 1 }];
    if (rects.length > 0) return true;
  }
  return false;
}

/**
 * Full decision gate for toggling CLOSED an already-open quick device list modal
 * via Command+E (macOS) / Control+E (Windows/Linux).
 * - Triggers regardless of whether the search box or another control inside the modal has focus.
 * - Yields to nested sharing/authorization modals, IME composition, and editors/browsers.
 */
export function shouldToggleCloseQuickDeviceListModal(
  event,
  {
    platform,
    open = false,
    composing = false,
    compositionEndedAt = 0,
    now = Date.now,
    hasNestedModal = false,
    activeElement = null,
  } = {},
) {
  if (!open || hasNestedModal) return false;
  if (!isQuickDeviceListShortcutEvent(event, { platform, composing, compositionEndedAt, now })) {
    return false;
  }
  if (isEditorOrBrowserShortcutTarget(event.target, activeElement)) return false;
  return true;
}

/**
 * Check whether an element is a valid focus-restoration target after closing the modal.
 */
export function isRestorableFocusTarget(el, doc = typeof document !== "undefined" ? document : null) {
  if (!el || typeof el.focus !== "function") return false;
  if (doc && (el === doc.body || el === doc.documentElement)) return false;
  if (el.isConnected === false || el.disabled) return false;
  if (matchesClosest(el, "[inert]")) return false;
  if (matchesClosest(el, '[aria-hidden="true"]')) return false;
  if (matchesClosest(el, ".composer-device-list-modal")) return false;
  if (typeof el.checkVisibility === "function") {
    return Boolean(el.checkVisibility());
  }
  if (typeof el.getClientRects === "function") {
    return el.getClientRects().length > 0;
  }
  return true;
}

/**
 * Stable key for a device entry in the quick list.
 */
export function deviceItemKey(device) {
  if (!device || typeof device !== "object") return "";
  const id = String(device.device_id || "").trim();
  if (id) return id;
  return String(device.device_name || device.raw_device_id || "").trim();
}

/**
 * Reconcile keyboard highlight index across query changes and live refreshes:
 * - Empty list -> -1
 * - Active search query (`searching === true`):
 *   - query changed or prevIndex < 0 -> 0 (auto-select first match for Enter)
 *   - preserve prevKey if still present in filtered items, else 0
 * - Browse mode (`searching === false`):
 *   - query just cleared -> -1
 *   - preserve prevKey if still present, else clamp prevIndex (keeping -1 as -1)
 */
export function resolveDeviceSearchHighlightIndex({
  searching,
  items,
  prevIndex = -1,
  prevKey = "",
  queryChanged = false,
}) {
  const list = Array.isArray(items) ? items : [];
  const len = list.length;
  if (len === 0) return -1;

  if (!searching) {
    if (queryChanged || prevIndex < 0) return -1;
    if (prevKey) {
      const kept = list.findIndex((item) => deviceItemKey(item) === prevKey);
      if (kept >= 0) return kept;
    }
    return Math.min(prevIndex, len - 1);
  }

  if (queryChanged || prevIndex < 0) return 0;
  if (prevKey) {
    const kept = list.findIndex((item) => deviceItemKey(item) === prevKey);
    if (kept >= 0) return kept;
  }
  return Math.min(prevIndex, len - 1);
}

/**
 * Step highlight index on ArrowDown / ArrowUp inside the quick device list.
 */
export function stepDeviceSearchHighlightIndex({
  key,
  searching = false,
  items,
  highlightIndex = -1,
}) {
  const len = Array.isArray(items) ? items.length : 0;
  if (len === 0) return -1;
  if (key === "ArrowDown") {
    if (highlightIndex < 0) return 0;
    return highlightIndex + 1 < len ? highlightIndex + 1 : 0;
  }
  if (key === "ArrowUp") {
    if (highlightIndex < 0) return len - 1;
    if (highlightIndex === 0) return searching ? len - 1 : -1;
    return highlightIndex - 1;
  }
  return highlightIndex;
}

export const DEVICE_CARD_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "textarea:not(:disabled)",
  "select:not(:disabled)",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Check whether an interactive control inside a device card is actually focusable
 * in the current rendered DOM (visible, not inside a collapsed <details>, not
 * disabled/inert/aria-hidden).
 */
export function isCardControlFocusable(el) {
  if (!el || typeof el.focus !== "function") return false;
  if (el.isConnected === false || el.disabled) return false;
  if (typeof el.getAttribute === "function") {
    if (el.getAttribute("aria-disabled") === "true") return false;
    const tabIndexAttr = el.getAttribute("tabindex");
    if (tabIndexAttr !== null && Number(tabIndexAttr) < 0) return false;
  }
  if (matchesClosest(el, "[inert]")) return false;
  if (matchesClosest(el, '[aria-hidden="true"]')) return false;
  if (typeof el.checkVisibility === "function") {
    return Boolean(el.checkVisibility());
  }
  if (typeof el.getClientRects === "function") {
    return el.getClientRects().length > 0;
  }
  return true;
}

/**
 * Collect focusable controls inside a single device card in native DOM order.
 */
export function getCardFocusableElements(cardEl) {
  if (!cardEl || typeof cardEl.querySelectorAll !== "function") return [];
  const raw = Array.from(cardEl.querySelectorAll(DEVICE_CARD_FOCUSABLE_SELECTOR));
  return raw.filter((el) => isCardControlFocusable(el));
}

/**
 * Resolve the DOM `.device-card` corresponding to the current highlight state.
 * Matches by stable `data-device-key` / `data-device-id` first (resilient against
 * live polls or filter transitions), then by live index.
 */
export function resolveHighlightedCardElement(containerEl, { index = -1, key = "" } = {}) {
  if (!containerEl || typeof containerEl.querySelectorAll !== "function") return null;
  const cards = Array.from(containerEl.querySelectorAll(".device-card"));
  if (cards.length === 0) return null;

  if (key) {
    const matched = cards.find((card) => {
      if (typeof card.getAttribute !== "function") return false;
      return (
        card.getAttribute("data-device-key") === key ||
        card.getAttribute("data-device-id") === key
      );
    });
    if (matched) return matched;
  }

  if (index >= 0 && index < cards.length) {
    return cards[index];
  }

  if (index >= 0 || key) {
    const marked =
      typeof containerEl.querySelector === "function"
        ? containerEl.querySelector('.device-card[data-keyboard-selected="true"]')
        : null;
    if (marked) return marked;
  }

  return null;
}

/**
 * Compute the next focusable target inside the currently highlighted device card
 * for Tab (forward) or Shift+Tab (backward).
 * - Entering from outside the card: Tab -> first control, Shift+Tab -> last control.
 * - Already inside the card: cycles within the card in native DOM order (reverse for Shift+Tab).
 * - Returns null when the card has no focusable controls.
 */
export function resolveCardTabTarget({ cardFocusables, activeElement = null, shiftKey = false }) {
  const list = Array.isArray(cardFocusables) ? cardFocusables : [];
  if (list.length === 0) return null;
  const currentIndex = activeElement ? list.indexOf(activeElement) : -1;
  if (currentIndex < 0) {
    return shiftKey ? list[list.length - 1] : list[0];
  }
  const delta = shiftKey ? -1 : 1;
  return list[(currentIndex + delta + list.length) % list.length];
}
