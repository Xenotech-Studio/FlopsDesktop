/**
 * Pure helpers for ConversationSidebar search auto-selection and IME guards.
 */

export const IME_POST_COMPOSITION_GUARD_MS = 50;

export function isImeKeyEvent(e, { composing = false, compositionEndedAt = 0, now = Date.now } = {}) {
  const native = e?.nativeEvent || e;
  if (composing || e?.isComposing || native?.isComposing || native?.keyCode === 229) {
    return true;
  }
  if (e?.key === 'Enter' && compositionEndedAt > 0 && now() - compositionEndedAt < IME_POST_COMPOSITION_GUARD_MS) {
    return true;
  }
  return false;
}

/**
 * Reconcile keyboard highlight index across query edits, empty results, and async list updates.
 * - Search mode (`searching === true`):
 *   · empty results → -1
 *   · query changed → 0 (always auto-select 1st result)
 *   · previous index < 0 (e.g. async results just arrived) → 0
 *   · previous item key still exists → preserve its updated index
 *   · previous item disappeared → 0
 * - Browse mode (`searching === false`):
 *   · query just cleared (`queryChanged`) → -1
 *   · otherwise clamp existing index into range (keeping -1 as -1)
 */
export function resolveSidebarHighlightIndex({
  searching,
  navItems,
  prevIndex,
  prevKey = null,
  queryChanged = false,
}) {
  const len = Array.isArray(navItems) ? navItems.length : 0;
  if (len === 0) return -1;
  if (!searching) {
    if (queryChanged || prevIndex < 0) return -1;
    return Math.min(prevIndex, len - 1);
  }
  if (queryChanged || prevIndex < 0) return 0;
  if (prevKey != null) {
    const kept = navItems.findIndex((it) => it?.key === prevKey);
    if (kept >= 0) return kept;
  }
  return 0;
}

export function stepSidebarHighlightIndex({ key, searching, navItems, highlightIndex }) {
  const len = Array.isArray(navItems) ? navItems.length : 0;
  if (key === 'ArrowDown') {
    if (!len) return { index: -1, focusTarget: null };
    if (highlightIndex < 0) {
      return { index: 0, focusTarget: searching ? 'keep' : 'body' };
    }
    return { index: Math.min(highlightIndex + 1, len - 1), focusTarget: 'keep' };
  }
  if (key === 'ArrowUp') {
    if (highlightIndex < 0) return { index: -1, focusTarget: null };
    if (highlightIndex === 0) {
      return searching
        ? { index: 0, focusTarget: 'keep' }
        : { index: -1, focusTarget: 'search' };
    }
    return { index: highlightIndex - 1, focusTarget: 'keep' };
  }
  return { index: highlightIndex, focusTarget: null };
}
