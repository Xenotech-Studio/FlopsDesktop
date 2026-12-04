'use strict';

/** Pure argument validation for CoBrowser `navigate` commands (agent, UI, relay).
 *
 * `url` and `action` express mutually exclusive intents:
 * - opening a URL / search query (`url`, optionally with `new_tab: true`)
 * - acting on an existing page (`action`: back | forward | reload | stop)
 *
 * Rejecting contradictory or empty payloads up front prevents silently ignoring
 * `url` or manufacturing blank `flops://newtab` / `about:blank` tabs. */
const NAVIGATE_ACTIONS = new Set(['back', 'forward', 'reload', 'stop']);

function validateNavigateArgs(rawArgs) {
  const a = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
  const url = typeof a.url === 'string' ? a.url.trim() : '';
  const action = typeof a.action === 'string' ? a.action.trim() : '';
  const newTab = !!a.new_tab;
  const windowId = a.window_id != null ? String(a.window_id).trim() : '';

  if (action && !NAVIGATE_ACTIONS.has(action)) {
    return {
      ok: false,
      error: `invalid navigate action: ${action} (expected one of: back, forward, reload, stop)`,
    };
  }
  if (url && action) {
    return {
      ok: false,
      error: 'url 与 action 互斥：打开网页请只传 url，不要同时传 action',
    };
  }
  if (!url && !action) {
    return {
      ok: false,
      error: 'navigate 需要提供 url 或 action（二选一）',
    };
  }
  if (newTab && action) {
    return {
      ok: false,
      error: 'new_tab 与 action 互斥：new_tab 仅用于配合 url 打开新标签页',
    };
  }
  if (newTab && windowId) {
    return {
      ok: false,
      error: 'new_tab 与 window_id 互斥：要在指定窗口里导航就别传 new_tab',
    };
  }
  return { ok: true, url, action, newTab, windowId };
}

module.exports = {
  NAVIGATE_ACTIONS,
  validateNavigateArgs,
};
