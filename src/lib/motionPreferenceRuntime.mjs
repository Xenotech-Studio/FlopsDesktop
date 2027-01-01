/**
 * Desktop renderer motion preference runtime (zero webContents.debugger).
 *
 * Responsibilities (scoped strictly to the top-level desktop UI window):
 *   1. Maintains `html[data-motion-mode="all"|"system"|"reduce"]` and
 *      `html[data-motion="full"|"reduce"]` synchronously from boot.
 *   2. Wraps `window.matchMedia` ONLY for `(prefers-reduced-motion: reduce|no-preference)`
 *      queries so JS in both the desktop repo and read-only submodules (`TopBarWidgets`,
 *      `ReplyRecommendations`, `AuxWorkspaceWindowRoot`, `globalTabFocusNav`,
 *      `shortcutFocusCue`, `cobrowserPointerTabDrag`, `FloatBallOrbVisual`) observes
 *      the exact 3-mode effective preference and receives real `change` events.
 *      Every other media query (`prefers-color-scheme`, `forced-colors`, `print`, etc.)
 *      is forwarded verbatim to the native `matchMedia`.
 *   3. Downgrades `behavior: "smooth"` -> `behavior: "auto"` on desktop-window
 *      `Element.prototype.scrollIntoView`, `scrollTo`, `scrollBy`, and `window.scrollTo`/`scrollBy`
 *      ONLY when `data-motion === "reduce"`, covering desktop & submodule smooth scrolls
 *      without modifying submodules or affecting cross-origin iframes.
 */

export const MOTION_MODES = Object.freeze(["all", "system", "reduce"]);
export const MOTION_MODE_DEFAULT = "all";

const PRM_QUERY_RE = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/i;

export function normalizeMotionMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MOTION_MODES.includes(v) ? v : MOTION_MODE_DEFAULT;
}

export function readInitialMotionMode(api) {
  try {
    if (api && typeof api.getMotionPreferenceSync === "function") {
      const res = api.getMotionPreferenceSync();
      if (res && typeof res.motionPreference === "string") {
        return normalizeMotionMode(res.motionPreference);
      }
    }
  } catch (_e) {}
  return MOTION_MODE_DEFAULT;
}

function normalizeScrollOptionsForReducedMotion(arg) {
  if (!arg || typeof arg !== "object") return arg;
  if (arg.behavior !== "smooth") return arg;
  return { ...arg, behavior: "auto" };
}

export function installDesktopMotionRuntime(win = typeof window !== "undefined" ? window : null, initialMode = MOTION_MODE_DEFAULT) {
  if (!win || typeof win !== "object" || !win.document) return null;

  if (win.__flopsMotion && typeof win.__flopsMotion.applyMode === "function") {
    win.__flopsMotion.applyMode(initialMode);
    return win.__flopsMotion;
  }

  const doc = win.document;
  const origMatchMedia =
    typeof win.matchMedia === "function" ? win.matchMedia.bind(win) : null;
  const nativeReduceMq = origMatchMedia ? origMatchMedia("(prefers-reduced-motion: reduce)") : null;

  const state = {
    mode: normalizeMotionMode(initialMode),
    reduced: false,
    subscribers: new Set(),
    mqlNotifiers: new Set(),
  };

  function computeReduced(mode) {
    if (mode === "all") return false;
    if (mode === "reduce") return true;
    return Boolean(nativeReduceMq && nativeReduceMq.matches);
  }

  function applyMode(nextMode) {
    const mode = normalizeMotionMode(nextMode);
    const prevMode = state.mode;
    const prevReduced = state.reduced;
    const nextReduced = computeReduced(mode);
    state.mode = mode;
    state.reduced = nextReduced;

    const root = doc.documentElement;
    if (root) {
      root.dataset.motionMode = mode;
      root.dataset.motion = nextReduced ? "reduce" : "full";
    }

    if (prevReduced !== nextReduced) {
      for (const notify of [...state.mqlNotifiers]) {
        try {
          notify(nextReduced);
        } catch (_e) {}
      }
    }
    if (prevMode !== mode || prevReduced !== nextReduced) {
      for (const fn of [...state.subscribers]) {
        try {
          fn({ mode, reduced: nextReduced, effectiveMotion: nextReduced ? "reduce" : "full" });
        } catch (_e) {}
      }
    }
    return {
      ok: true,
      mode,
      reduced: nextReduced,
      effectiveMotion: nextReduced ? "reduce" : "full",
    };
  }

  function reset() {
    const root = doc.documentElement;
    if (root) {
      delete root.dataset.motionMode;
      delete root.dataset.motion;
    }
    return { ok: true };
  }

  if (nativeReduceMq) {
    const onNativeChange = () => {
      if (state.mode === "system") {
        applyMode("system");
      }
    };
    if (typeof nativeReduceMq.addEventListener === "function") {
      nativeReduceMq.addEventListener("change", onNativeChange);
    } else if (typeof nativeReduceMq.addListener === "function") {
      nativeReduceMq.addListener(onNativeChange);
    }
  }

  // Wrap matchMedia ONLY for (prefers-reduced-motion: reduce|no-preference)
  if (origMatchMedia) {
    win.matchMedia = function flopsDesktopMatchMedia(query) {
      const m = typeof query === "string" ? query.trim().match(PRM_QUERY_RE) : null;
      if (!m) return origMatchMedia(query);
      const wantReduce = m[1].toLowerCase() === "reduce";
      const listeners = new Set();
      const mql = {
        media: query,
        get matches() {
          return wantReduce ? state.reduced : !state.reduced;
        },
        onchange: null,
        addEventListener(type, fn) {
          if (type === "change" && typeof fn === "function") listeners.add(fn);
        },
        removeEventListener(type, fn) {
          if (type === "change") listeners.delete(fn);
        },
        addListener(fn) {
          if (typeof fn === "function") listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        },
        dispatchEvent(ev) {
          for (const fn of [...listeners]) {
            try {
              fn.call(mql, ev);
            } catch (_e) {}
          }
          if (typeof mql.onchange === "function") {
            try {
              mql.onchange.call(mql, ev);
            } catch (_e) {}
          }
          return true;
        },
      };
      const notify = () => {
        const ev = { type: "change", media: query, matches: mql.matches };
        mql.dispatchEvent(ev);
      };
      state.mqlNotifiers.add(notify);
      return mql;
    };
  }

  // Downgrade smooth scrolling ONLY in this desktop window when effective motion is "reduce"
  const ElementProto = win.Element && win.Element.prototype;
  if (ElementProto && !ElementProto.__flopsMotionScrollWrapped) {
    ElementProto.__flopsMotionScrollWrapped = true;
    const origScrollIntoView = ElementProto.scrollIntoView;
    if (typeof origScrollIntoView === "function") {
      ElementProto.scrollIntoView = function flopsScrollIntoView(arg) {
        if (state.reduced && arg && typeof arg === "object" && arg.behavior === "smooth") {
          return origScrollIntoView.call(this, normalizeScrollOptionsForReducedMotion(arg));
        }
        return arguments.length === 0 ? origScrollIntoView.call(this) : origScrollIntoView.call(this, arg);
      };
    }
    const origElScrollTo = ElementProto.scrollTo;
    if (typeof origElScrollTo === "function") {
      ElementProto.scrollTo = function flopsElScrollTo(...args) {
        if (state.reduced && args.length === 1 && args[0] && typeof args[0] === "object" && args[0].behavior === "smooth") {
          return origElScrollTo.call(this, normalizeScrollOptionsForReducedMotion(args[0]));
        }
        return origElScrollTo.apply(this, args);
      };
    }
    const origElScrollBy = ElementProto.scrollBy;
    if (typeof origElScrollBy === "function") {
      ElementProto.scrollBy = function flopsElScrollBy(...args) {
        if (state.reduced && args.length === 1 && args[0] && typeof args[0] === "object" && args[0].behavior === "smooth") {
          return origElScrollBy.call(this, normalizeScrollOptionsForReducedMotion(args[0]));
        }
        return origElScrollBy.apply(this, args);
      };
    }
  }
  if (!win.__flopsMotionWinScrollWrapped) {
    win.__flopsMotionWinScrollWrapped = true;
    const origWinScrollTo = typeof win.scrollTo === "function" ? win.scrollTo.bind(win) : null;
    if (origWinScrollTo) {
      win.scrollTo = function flopsWinScrollTo(...args) {
        if (state.reduced && args.length === 1 && args[0] && typeof args[0] === "object" && args[0].behavior === "smooth") {
          return origWinScrollTo(normalizeScrollOptionsForReducedMotion(args[0]));
        }
        return origWinScrollTo(...args);
      };
    }
    const origWinScrollBy = typeof win.scrollBy === "function" ? win.scrollBy.bind(win) : null;
    if (origWinScrollBy) {
      win.scrollBy = function flopsWinScrollBy(...args) {
        if (state.reduced && args.length === 1 && args[0] && typeof args[0] === "object" && args[0].behavior === "smooth") {
          return origWinScrollBy(normalizeScrollOptionsForReducedMotion(args[0]));
        }
        return origWinScrollBy(...args);
      };
    }
  }

  const runtime = {
    getMode: () => state.mode,
    isReduced: () => state.reduced,
    getEffectiveMotion: () => (state.reduced ? "reduce" : "full"),
    applyMode,
    reset,
    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      state.subscribers.add(fn);
      return () => state.subscribers.delete(fn);
    },
  };

  win.__flopsMotion = runtime;
  win.__flopsApplyMotionPreference = applyMode;
  win.__flopsResetMotionPreference = reset;

  // Apply synchronously immediately before first paint / initial React render
  applyMode(initialMode);
  return runtime;
}

export function isDesktopReducedMotion(win = typeof window !== "undefined" ? window : null) {
  if (!win) return false;
  if (win.__flopsMotion && typeof win.__flopsMotion.isReduced === "function") {
    return Boolean(win.__flopsMotion.isReduced());
  }
  const attr = win.document?.documentElement?.dataset?.motion;
  if (attr === "full") return false;
  if (attr === "reduce") return true;
  try {
    return Boolean(typeof win.matchMedia === "function" && win.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
  } catch (_e) {
    return false;
  }
}
