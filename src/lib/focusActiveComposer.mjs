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

export const COMPOSER_FOCUS_CUE_CLASS = "composer-pill--shortcut-focus-cue";
const COMPOSER_FOCUS_CUE_ANIMATION_PREFIX = "composerShortcutFocus";
const COMPOSER_FOCUS_CUE_FALLBACK_MS = 720;
const COMPOSER_FOCUS_CUE_REDUCED_FALLBACK_MS = 420;
const activePillCueCleanups = new WeakMap();

function resolveComposerPillElement(container) {
  if (!container) return null;
  if (typeof container.matches === "function" && container.matches(".composer-pill")) return container;
  if (typeof container.querySelector === "function") return container.querySelector(".composer-pill");
  return null;
}

function prefersReducedMotionNow(win = typeof window !== "undefined" ? window : null) {
  try {
    return Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
  } catch {
    return false;
  }
}

export function clearComposerPillFocusCue(container) {
  const pill = resolveComposerPillElement(container);
  if (!pill) return false;
  const cleanup = activePillCueCleanups.get(pill);
  if (cleanup) {
    cleanup();
    return true;
  }
  pill.classList?.remove?.(COMPOSER_FOCUS_CUE_CLASS);
  return false;
}

/**
 * Trigger a one-shot, re-triggerable shortcut focus cue on the target composer pill.
 * Cleans up on animationend or fallback timeout so the cue never stays stuck.
 */
export function triggerComposerPillFocusCue(
  container,
  {
    win = typeof window !== "undefined" ? window : null,
    setTimeoutFn = typeof setTimeout === "function" ? setTimeout : null,
    clearTimeoutFn = typeof clearTimeout === "function" ? clearTimeout : null,
  } = {},
) {
  const pill = resolveComposerPillElement(container);
  if (!pill || !pill.classList) return false;

  const prior = activePillCueCleanups.get(pill);
  if (prior) prior();

  pill.classList.remove(COMPOSER_FOCUS_CUE_CLASS);
  // Single synchronous reflow to restart the CSS keyframe cleanly on rapid repeat triggers.
  void pill.offsetWidth;
  if (pill.dataset) {
    const nextSeq = (Number(pill.dataset.focusCueSeq) || 0) + 1;
    pill.dataset.focusCueSeq = String(nextSeq);
  }
  pill.classList.add(COMPOSER_FOCUS_CUE_CLASS);

  let cleaned = false;
  let timer = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    pill.classList.remove(COMPOSER_FOCUS_CUE_CLASS);
    pill.removeEventListener?.("animationend", onAnimationEnd);
    if (timer !== null && clearTimeoutFn) clearTimeoutFn(timer);
    if (activePillCueCleanups.get(pill) === cleanup) activePillCueCleanups.delete(pill);
  };
  const onAnimationEnd = (event) => {
    if (event?.target && event.target !== pill) return;
    const name = String(event?.animationName || "");
    if (name && !name.startsWith(COMPOSER_FOCUS_CUE_ANIMATION_PREFIX)) return;
    cleanup();
  };

  // Listen only to animationend (not animationcancel): Chromium delivers a prior
  // animation's animationcancel asynchronously after a synchronous remove/reflow/add
  // restart, which would prematurely strip the restarted cue. The fallback timer
  // handles hidden/interrupted cleanup reliably.
  pill.addEventListener?.("animationend", onAnimationEnd);
  if (setTimeoutFn) {
    const fallbackMs = prefersReducedMotionNow(win)
      ? COMPOSER_FOCUS_CUE_REDUCED_FALLBACK_MS
      : COMPOSER_FOCUS_CUE_FALLBACK_MS;
    timer = setTimeoutFn(cleanup, fallbackMs);
  }
  activePillCueCleanups.set(pill, cleanup);
  return true;
}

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
    if (typeof target.triggerFocusCue === "function") target.triggerFocusCue();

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
