/** One bridge per shortcut host, not per conversation. Dispatch on window so a
 * stale host input focus cannot make the dispatcher treat page keys as typing.
 * Existing capture handlers, deduplication, scrolling and badge listeners own all
 * navigation semantics; this bridge never selects a conversation or workspace. */
import { PREVIEW_CANCEL_EVENT } from "../lib/commandWheelTabPreview.mjs";

export function mountBrowserNavigationKeys(browser) {
  return browser?.onNavigationKey?.(data => {
    if (!data || !['keydown', 'keyup'].includes(data.type)) return;
    // Synthetic blur/navigation lifecycle clears from pageNavigationRelay emit bare
    // `{ type: 'keyup', key: 'Meta' }` without code/modifier flags: cancel any pending
    // tab preview before dispatching the badge-clearing keyup so focus loss never commits.
    if (data.type === 'keyup' && !('code' in data) && !('metaKey' in data)) {
      window.dispatchEvent(new Event(PREVIEW_CANCEL_EVENT));
    }
    window.dispatchEvent(new KeyboardEvent(data.type, { ...data, bubbles: true, cancelable: true }));
  }) || (() => {});
}
