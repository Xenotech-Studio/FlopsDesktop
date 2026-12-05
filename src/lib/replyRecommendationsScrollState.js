/**
 * Headroom-style scroll visibility controller for bottom-docked reply recommendation pills.
 *
 * Adapted for a bottom-anchored chat thread (bottom = latest messages, scrolling up = reading history):
 * - Scrolling UP past a hysteresis threshold while away from the bottom collapses the pills.
 * - Reversing and scrolling DOWN enough distance springs the pills back open WITHOUT needing to hit bottom.
 * - Returning near the bottom always expands the pills immediately.
 * - Micro-jitter, rubber-band overscroll, programmatic scrolls, streaming/layout geometry changes,
 *   and rapid direction wobbles are filtered out so the pills never flicker or misfire.
 */

export const DEFAULT_SCROLL_VISIBILITY_OPTIONS = Object.freeze({
  nearBottomExpandPx: 24,
  collapseMinAwayPx: 36,
  hideUpDistancePx: 44,
  showDownDistancePx: 56,
  noiseDeltaPx: 1.5,
  toggleCooldownMs: 220,
  programmaticGuardMs: 320,
  userGestureWindowMs: 900,
});

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  if (max <= min) return min;
  return Math.max(min, Math.min(max, value));
}

export function createReplyRecommendationsScrollController(customOptions = {}) {
  const opts = { ...DEFAULT_SCROLL_VISIBILITY_OPTIONS, ...customOptions };

  let collapsed = false;
  let initialized = false;
  let lastTop = 0;
  let lastScrollHeight = 0;
  let lastClientHeight = 0;
  let upAccum = 0;
  let downAccum = 0;
  let lastToggleAt = -Infinity;
  let programmaticUntil = -Infinity;
  let userGestureUntil = -Infinity;

  const syncBaseline = (top, scrollHeight, clientHeight) => {
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    lastTop = clamp(top, 0, maxScroll);
    lastScrollHeight = scrollHeight;
    lastClientHeight = clientHeight;
    initialized = true;
  };

  const resetAccumulators = () => {
    upAccum = 0;
    downAccum = 0;
  };

  return {
    get collapsed() {
      return collapsed;
    },

    /**
     * Reset state (e.g., conversation switch, new recommendations arrived, or Tab preview opened).
     * Returns whether `collapsed` changed.
     */
    reset({ scrollTop = 0, scrollHeight = 0, clientHeight = 0, expanded = true } = {}) {
      const prev = collapsed;
      collapsed = !expanded;
      resetAccumulators();
      lastToggleAt = -Infinity;
      programmaticUntil = -Infinity;
      userGestureUntil = -Infinity;
      if (scrollHeight > 0 || clientHeight > 0) {
        syncBaseline(scrollTop, scrollHeight, clientHeight);
      } else {
        initialized = false;
      }
      return collapsed !== prev;
    },

    /**
     * Force-expand (e.g., user pressed Tab to preview a suggestion or clicked Jump-to-Bottom).
     * Returns whether `collapsed` changed.
     */
    expand(now = Date.now()) {
      resetAccumulators();
      if (!collapsed) return false;
      collapsed = false;
      lastToggleAt = now;
      return true;
    },

    /**
     * Mark an upcoming/ongoing programmatic scroll so resulting scroll events are ignored.
     */
    noteProgrammaticScroll(now = Date.now(), durationMs = opts.programmaticGuardMs) {
      resetAccumulators();
      userGestureUntil = -Infinity;
      const until = now + Math.max(0, durationMs);
      if (until > programmaticUntil) programmaticUntil = until;
    },

    /**
     * Mark an explicit user scroll gesture (wheel, touch, keyboard scroll).
     * Immediately clears programmatic-scroll suppression so user takeover is instant.
     */
    noteUserGesture(now = Date.now()) {
      programmaticUntil = -Infinity;
      const until = now + opts.userGestureWindowMs;
      if (until > userGestureUntil) userGestureUntil = until;
    },

    /**
     * Record a layout/content resize without interpreting resulting scroll adjustments as user intent.
     */
    noteGeometryChange({ scrollTop = 0, scrollHeight = 0, clientHeight = 0, now = Date.now() } = {}) {
      // Streaming can resize the thread between steps of a real wheel gesture.
      if (now >= userGestureUntil) resetAccumulators();
      syncBaseline(scrollTop, scrollHeight, clientHeight);
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const prev = collapsed;
      if (maxScroll <= opts.collapseMinAwayPx) {
        resetAccumulators();
        collapsed = false;
        if (collapsed !== prev) lastToggleAt = now;
      }
      return collapsed !== prev;
    },

    /**
     * Process a scroll sample.
     * Returns `{ collapsed, changed }`.
     */
    onScroll({
      scrollTop,
      scrollHeight,
      clientHeight,
      now = Date.now(),
      suppressed = false,
    }) {
      const safeScrollHeight = Math.max(0, Number(scrollHeight) || 0);
      const safeClientHeight = Math.max(0, Number(clientHeight) || 0);
      const maxScroll = Math.max(0, safeScrollHeight - safeClientHeight);
      const clampedTop = clamp(Number(scrollTop) || 0, 0, maxScroll);
      const distFromBottom = maxScroll - clampedTop;
      const prevCollapsed = collapsed;

      // Non-scrollable or very short thread: keep recommendations expanded.
      if (maxScroll <= opts.collapseMinAwayPx) {
        syncBaseline(clampedTop, safeScrollHeight, safeClientHeight);
        resetAccumulators();
        collapsed = false;
        if (collapsed !== prevCollapsed) lastToggleAt = now;
        return { collapsed, changed: collapsed !== prevCollapsed };
      }

      if (!initialized) {
        syncBaseline(clampedTop, safeScrollHeight, safeClientHeight);
        return { collapsed, changed: false };
      }

      const geometryChanged =
        Math.abs(safeScrollHeight - lastScrollHeight) > 0.5 ||
        Math.abs(safeClientHeight - lastClientHeight) > 0.5;

      // Streaming / image decode / composer resize / virtualizer height adjustment:
      // never misinterpret scroll anchoring or bottom clamping as user scroll.
      if (geometryChanged || suppressed) {
        syncBaseline(clampedTop, safeScrollHeight, safeClientHeight);
        if (suppressed || now >= userGestureUntil) resetAccumulators();
        return { collapsed, changed: false };
      }

      const delta = clampedTop - lastTop;
      syncBaseline(clampedTop, safeScrollHeight, safeClientHeight);

      // Ignore programmatic scroll animations unless the user took over with a fresh gesture.
      if (now < programmaticUntil) {
        resetAccumulators();
        // If a programmatic snap brought us back near the bottom while collapsed, still expand cleanly.
        if (collapsed && distFromBottom <= opts.nearBottomExpandPx) {
          collapsed = false;
          lastToggleAt = now;
          return { collapsed, changed: true };
        }
        return { collapsed, changed: false };
      }

      // Near bottom always expands immediately (even if cooldown hasn't elapsed).
      if (distFromBottom <= opts.nearBottomExpandPx) {
        resetAccumulators();
        if (collapsed) {
          collapsed = false;
          lastToggleAt = now;
          return { collapsed, changed: true };
        }
        return { collapsed, changed: false };
      }

      // Filter sub-pixel / micro-jitter noise.
      if (Math.abs(delta) < opts.noiseDeltaPx) {
        return { collapsed, changed: false };
      }

      const cooldownElapsed = now - lastToggleAt >= opts.toggleCooldownMs;

      if (!collapsed) {
        if (delta < 0) {
          // User scrolling UP toward history.
          upAccum += -delta;
          downAccum = 0;
          if (
            cooldownElapsed &&
            distFromBottom >= opts.collapseMinAwayPx &&
            upAccum >= opts.hideUpDistancePx
          ) {
            collapsed = true;
            resetAccumulators();
            lastToggleAt = now;
          }
        } else {
          // Scrolling DOWN while expanded: decay upward progress so small wobble
          // doesn't wipe real upward reading, while real downward scroll clears it.
          upAccum = Math.max(0, upAccum - delta * 1.5);
        }
      } else {
        if (delta > 0) {
          // User scrolling DOWN toward latest messages (without needing to reach bottom).
          downAccum += delta;
          upAccum = 0;
          if (cooldownElapsed && downAccum >= opts.showDownDistancePx) {
            collapsed = false;
            resetAccumulators();
            lastToggleAt = now;
          }
        } else {
          // Continuing UP while collapsed: decay downward progress against micro-wobble.
          downAccum = Math.max(0, downAccum - (-delta) * 1.5);
        }
      }

      return { collapsed, changed: collapsed !== prevCollapsed };
    },
  };
}
