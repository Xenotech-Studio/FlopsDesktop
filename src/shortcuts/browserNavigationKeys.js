/** One bridge per shortcut host, not per conversation. Dispatch on window so a
 * stale host input focus cannot make the dispatcher treat page keys as typing.
 * Existing capture handlers, deduplication, scrolling and badge listeners own all
 * navigation semantics; this bridge never selects a conversation or workspace. */
export function mountBrowserNavigationKeys(browser) {
  return browser?.onNavigationKey?.(data => {
    if (!data || !['keydown', 'keyup'].includes(data.type)) return;
    window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
  }) || (() => {});
}
