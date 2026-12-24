/**
 * Lightweight renderer-side bridge for deep-linking from the `/` slash menu
 * to Desktop Settings → Skills without modifying SettingsTab.jsx.
 */

export const OPEN_SKILL_MANAGE_EVENT = "flops:open-skill-manage";

let _seq = 0;
/** @type {{ target: Record<string, any>, token: number } | null} */
let _pending = null;
/** @type {Set<(entry: { target: Record<string, any>, token: number }) => void>} */
const _listeners = new Set();

export function openDesktopSkillManage(target) {
  if (!target || typeof target !== "object") return null;
  _seq += 1;
  const entry = { target, token: _seq };
  _pending = entry;
  for (const fn of _listeners) {
    try {
      fn(entry);
    } catch {
      /* ignore listener errors */
    }
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    try {
      window.dispatchEvent(new CustomEvent(OPEN_SKILL_MANAGE_EVENT, { detail: entry }));
    } catch {
      /* ignore */
    }
  }
  return entry;
}

export function getPendingDesktopSkillManage() {
  return _pending;
}

export function clearPendingDesktopSkillManage(token) {
  if (_pending && (token === undefined || _pending.token === token)) {
    _pending = null;
  }
}

export function subscribeDesktopSkillManage(listener) {
  if (typeof listener !== "function") return () => {};
  _listeners.add(listener);
  return () => {
    _listeners.delete(listener);
  };
}
