/**
 * Active chat composer focus registry and safety guards for Mod+T (Cmd+T / Ctrl+T).
 *
 * Guarantees:
 * - Never bypasses blocking authorization / confirmation / modal dialogs.
 * - Never focuses a hidden, inert, deleted, read-only, or inactive conversation composer
 *   (including hidden main chat tabs behind Project/Docs workspaces).
 * - When reclaiming native OS focus from an embedded Electron WebContentsView (CoBrowser),
 *   reclaims main-window WebContents focus and re-verifies focus after window focus arrives
 *   without bypassing any dialog that opens in the meantime.
 */

export function hasBlockingComposerFocusOverlay(
  doc = typeof document !== "undefined" ? document : null,
  { isEscClaimActive, hasVisibleAriaModal } = {},
) {
  if (typeof isEscClaimActive === "function" && isEscClaimActive()) return true;
  if (typeof hasVisibleAriaModal === "function" && hasVisibleAriaModal()) return true;
  if (!doc || typeof doc.querySelector !== "function") return false;
  if (doc.querySelector("dialog:modal")) return true;
  if (typeof doc.querySelectorAll === "function") {
    for (const el of doc.querySelectorAll(".cobrowser-jsdialog")) {
      if (typeof el.getClientRects === "function" && el.getClientRects().length > 0) return true;
    }
  }
  return false;
}

export function isVisibleFocusableHost(el) {
  if (!el) return false;
  if (el.isConnected === false) return false;
  if (typeof el.closest === "function" && el.closest('[inert], [aria-hidden="true"]')) return false;
  if (typeof el.getClientRects === "function" && el.getClientRects().length === 0) return false;
  return true;
}

export function createActiveComposerFocusRegistry() {
  const entries = new Set();
  let cleanupPendingFollowUp = null;

  const cancelPendingFollowUp = () => {
    if (cleanupPendingFollowUp) {
      cleanupPendingFollowUp();
      cleanupPendingFollowUp = null;
    }
  };

  const resolveTarget = () => {
    let found = null;
    for (const entry of entries) {
      if (!entry || typeof entry.canFocus !== "function" || typeof entry.focus !== "function") continue;
      if (!entry.canFocus()) continue;
      const container = typeof entry.getContainer === "function" ? entry.getContainer() : null;
      if (!isVisibleFocusableHost(container)) continue;
      found = entry;
    }
    return found;
  };

  const register = (entry) => {
    if (!entry) return () => {};
    entries.add(entry);
    return () => {
      entries.delete(entry);
    };
  };

  const focusActive = ({
    isBlocked = () => false,
    reclaimNativeFocus,
    win = typeof window !== "undefined" ? window : null,
    setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
  } = {}) => {
    if (isBlocked()) return false;
    const target = resolveTarget();
    if (!target) return false;

    cancelPendingFollowUp();
    if (typeof reclaimNativeFocus === "function") reclaimNativeFocus();
    target.focus();

    if (win && typeof win.addEventListener === "function" && setTimeoutFn && clearTimeoutFn) {
      let active = true;
      let fallbackTimer = null;
      let expireTimer = null;

      const teardown = () => {
        if (!active) return;
        active = false;
        win.removeEventListener("focus", onWindowFocus);
        if (fallbackTimer !== null) clearTimeoutFn(fallbackTimer);
        if (expireTimer !== null) clearTimeoutFn(expireTimer);
        if (cleanupPendingFollowUp === teardown) cleanupPendingFollowUp = null;
      };

      const refocusIfStillValid = () => {
        if (!active) return;
        if (isBlocked()) {
          teardown();
          return;
        }
        const current = resolveTarget();
        if (current !== target) {
          teardown();
          return;
        }
        target.focus();
      };

      const onWindowFocus = () => {
        refocusIfStillValid();
        teardown();
      };

      win.addEventListener("focus", onWindowFocus, { once: true });
      fallbackTimer = setTimeoutFn(() => {
        fallbackTimer = null;
        refocusIfStillValid();
      }, 25);
      expireTimer = setTimeoutFn(teardown, 180);
      cleanupPendingFollowUp = teardown;
    }

    return true;
  };

  return {
    register,
    resolveTarget,
    focusActive,
    cancelPendingFollowUp,
  };
}

export const activeComposerFocusRegistry = createActiveComposerFocusRegistry();
