/**
 * Desktop renderer motion preference runtime (zero webContents.debugger).
 *
 * Responsibilities (scoped strictly to the top-level desktop UI window):
 *   1. Maintains `html[data-motion-mode="all"|"system"|"reduce"]` and
 *      `html[data-motion="full"|"reduce"]` synchronously from boot.
 *   2. Wraps `window.matchMedia` ONLY for `prefers-reduced-motion` queries
 *      (including `(prefers-reduced-motion: reduce|no-preference)`, boolean
 *      `(prefers-reduced-motion)`, `not (...)`, and `screen/all/print and (...)`),
 *      with ZERO unbounded memory leaks (entries are retained ONLY while a listener
 *      or `onchange` handler is actively attached), full EventTarget semantics
 *      (`{ once, signal }`, `{ handleEvent }`, `MediaQueryList` prototype &
 *      `MediaQueryListEvent`), and verbatim passthrough for all other queries.
 *   3. Downgrades `behavior: "smooth"` -> `behavior: "auto"` on desktop-window
 *      `Element.prototype.scrollIntoView` / `scrollTo` / `scrollBy` / `scroll`
 *      and `window.scrollTo` / `scrollBy` / `scroll` ONLY when `data-motion === "reduce"`.
 *   4. Coordinates local optimistic updates (`beginLocalUpdate`) with remote main-process
 *      sync (`applyRemoteMode(mode, { seq })`) so rapid consecutive switches never
 *      transiently flicker back to a stale in-flight mode.
 */

export const MOTION_MODES = Object.freeze(["all", "system", "reduce"]);
export const MOTION_MODE_DEFAULT = "all";

const PRM_FULL_RE =
  /^(?:(not|only)\s+)?(?:(all|screen|print)\s+and\s+)?\(\s*prefers-reduced-motion(?:\s*:\s*(reduce|no-preference))?\s*\)$/i;

export function normalizeMotionMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return MOTION_MODES.includes(v) ? v : MOTION_MODE_DEFAULT;
}

export function parsePrefersReducedMotionQuery(query) {
  if (typeof query !== "string") return null;
  const trimmed = query.trim();
  const m = trimmed.match(PRM_FULL_RE);
  if (!m) return null;
  const qualifier = m[1] ? m[1].toLowerCase() : "";
  const mediaType = m[2] ? m[2].toLowerCase() : "";
  const value = m[3] ? m[3].toLowerCase() : "";
  // Bare `(prefers-reduced-motion)` is true when value is `reduce` (Media Queries Level 5 boolean context)
  const baseWantReduce = value === "no-preference" ? false : true;
  return {
    negated: qualifier === "not",
    mediaType,
    baseWantReduce,
  };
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

function normalizeCapture(options) {
  return typeof options === "boolean" ? options : Boolean(options && typeof options === "object" && options.capture);
}

function invokeListener(listener, mql, ev) {
  if (typeof listener === "function") {
    listener.call(mql, ev);
  } else if (listener && typeof listener.handleEvent === "function") {
    listener.handleEvent(ev);
  }
}

export function installDesktopMotionRuntime(
  win = typeof window !== "undefined" ? window : null,
  initialMode = MOTION_MODE_DEFAULT,
) {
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
    localInFlight: 0,
    lastRemoteSeq: 0,
    subscribers: new Set(),
    // ONLY holds active notifiers for MQL objects that currently have >=1 listener or onchange!
    activeNotifiers: new Set(),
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
      for (const notify of [...state.activeNotifiers]) {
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

  function applyRemoteMode(nextMode, meta = null) {
    const incomingSeq = Number(meta && meta.seq);
    if (Number.isFinite(incomingSeq) && incomingSeq > 0) {
      if (incomingSeq < state.lastRemoteSeq) {
        return {
          ok: true,
          ignored: "stale-seq",
          mode: state.mode,
          effectiveMotion: state.reduced ? "reduce" : "full",
        };
      }
      state.lastRemoteSeq = incomingSeq;
    }
    if (state.localInFlight > 0) {
      return {
        ok: true,
        ignored: "local-in-flight",
        mode: state.mode,
        effectiveMotion: state.reduced ? "reduce" : "full",
      };
    }
    return applyMode(nextMode);
  }

  function beginLocalUpdate(nextMode) {
    state.localInFlight += 1;
    let ended = false;
    applyMode(nextMode);
    return function endLocalUpdate(finalMode = null) {
      if (ended) return;
      ended = true;
      state.localInFlight = Math.max(0, state.localInFlight - 1);
      if (typeof finalMode === "string") {
        applyMode(finalMode);
      }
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

  function createChangeEvent(media, matches) {
    if (typeof win.MediaQueryListEvent === "function") {
      try {
        return new win.MediaQueryListEvent("change", { media, matches });
      } catch (_e) {}
    }
    return { type: "change", media, matches };
  }

  function createManagedMql(query, parsed) {
    const typeMql = parsed.mediaType && origMatchMedia ? origMatchMedia(parsed.mediaType) : null;
    const computeMatches = () => {
      const featureMatch = parsed.baseWantReduce ? state.reduced : !state.reduced;
      const typeMatch = typeMql ? Boolean(typeMql.matches) : true;
      const combined = typeMatch && featureMatch;
      return parsed.negated ? !combined : combined;
    };

    const records = []; // { listener, capture, once, signal, onAbort }
    let onchangeFn = null;
    let lastDispatchedMatches = computeMatches();
    let typeListenerAttached = false;

    const proto =
      win.MediaQueryList && typeof win.MediaQueryList.prototype === "object"
        ? win.MediaQueryList.prototype
        : Object.prototype;
    const mql = Object.create(proto);

    const onTypeChange = () => notify();

    function syncActiveRegistration() {
      const active = records.length > 0 || typeof onchangeFn === "function";
      if (active) {
        if (!state.activeNotifiers.has(notify)) {
          lastDispatchedMatches = computeMatches();
          state.activeNotifiers.add(notify);
        }
        if (typeMql && !typeListenerAttached) {
          typeListenerAttached = true;
          if (typeof typeMql.addEventListener === "function") {
            typeMql.addEventListener("change", onTypeChange);
          } else if (typeof typeMql.addListener === "function") {
            typeMql.addListener(onTypeChange);
          }
        }
      } else {
        state.activeNotifiers.delete(notify);
        if (typeMql && typeListenerAttached) {
          typeListenerAttached = false;
          if (typeof typeMql.removeEventListener === "function") {
            typeMql.removeEventListener("change", onTypeChange);
          } else if (typeof typeMql.removeListener === "function") {
            typeMql.removeListener(onTypeChange);
          }
        }
      }
    }

    function removeRecordAt(index) {
      if (index < 0 || index >= records.length) return;
      const [rec] = records.splice(index, 1);
      if (rec && rec.signal && rec.onAbort) {
        try {
          rec.signal.removeEventListener("abort", rec.onAbort);
        } catch (_e) {}
      }
      syncActiveRegistration();
    }

    function findRecordIndex(listener, capture) {
      return records.findIndex((r) => r.listener === listener && r.capture === capture);
    }

    function notify() {
      const currentMatches = computeMatches();
      if (currentMatches === lastDispatchedMatches) return;
      lastDispatchedMatches = currentMatches;
      const ev = createChangeEvent(query, currentMatches);
      dispatch(ev);
    }

    function dispatch(ev) {
      const snapshot = records.slice();
      for (const rec of snapshot) {
        const idx = records.indexOf(rec);
        if (idx === -1) continue;
        if (rec.once) {
          removeRecordAt(idx);
        }
        try {
          invokeListener(rec.listener, mql, ev);
        } catch (_e) {}
      }
      const handler = onchangeFn;
      if (typeof handler === "function") {
        try {
          handler.call(mql, ev);
        } catch (_e) {}
      }
      return true;
    }

    Object.defineProperties(mql, {
      media: {
        enumerable: true,
        configurable: true,
        get() {
          return query;
        },
      },
      matches: {
        enumerable: true,
        configurable: true,
        get() {
          return computeMatches();
        },
      },
      onchange: {
        enumerable: true,
        configurable: true,
        get() {
          return onchangeFn;
        },
        set(fn) {
          onchangeFn = typeof fn === "function" ? fn : null;
          syncActiveRegistration();
        },
      },
      addEventListener: {
        configurable: true,
        value(type, listener, options) {
          if (type !== "change") return;
          if (typeof listener !== "function" && !(listener && typeof listener.handleEvent === "function")) return;
          const capture = normalizeCapture(options);
          const once = Boolean(options && typeof options === "object" && options.once);
          const signal = options && typeof options === "object" ? options.signal : null;
          if (signal && signal.aborted) return;
          if (findRecordIndex(listener, capture) !== -1) return;
          const rec = { listener, capture, once, signal, onAbort: null };
          if (signal && typeof signal.addEventListener === "function") {
            rec.onAbort = () => {
              removeRecordAt(records.indexOf(rec));
            };
            signal.addEventListener("abort", rec.onAbort, { once: true });
          }
          records.push(rec);
          syncActiveRegistration();
        },
      },
      removeEventListener: {
        configurable: true,
        value(type, listener, options) {
          if (type !== "change") return;
          const capture = normalizeCapture(options);
          removeRecordAt(findRecordIndex(listener, capture));
        },
      },
      addListener: {
        configurable: true,
        value(fn) {
          mql.addEventListener("change", fn, false);
        },
      },
      removeListener: {
        configurable: true,
        value(fn) {
          mql.removeEventListener("change", fn, false);
        },
      },
      dispatchEvent: {
        configurable: true,
        value(ev) {
          return dispatch(ev || createChangeEvent(query, computeMatches()));
        },
      },
    });

    return mql;
  }

  // Wrap matchMedia ONLY for prefers-reduced-motion queries
  if (origMatchMedia) {
    win.matchMedia = function flopsDesktopMatchMedia(query) {
      const parsed = parsePrefersReducedMotionQuery(query);
      if (!parsed) return origMatchMedia(query);
      return createManagedMql(String(query), parsed);
    };
  }

  // Downgrade smooth scrolling ONLY in this desktop window when effective motion is "reduce"
  const wrapScrollMethod = (obj, name) => {
    const orig = obj && typeof obj[name] === "function" ? obj[name] : null;
    if (!orig) return;
    obj[name] = function flopsScrollWrapper(...args) {
      if (state.reduced && args.length === 1 && args[0] && typeof args[0] === "object" && args[0].behavior === "smooth") {
        return orig.call(this, normalizeScrollOptionsForReducedMotion(args[0]));
      }
      return orig.apply(this, args);
    };
  };

  const ElementProto = win.Element && win.Element.prototype;
  if (ElementProto && !ElementProto.__flopsMotionScrollWrapped) {
    ElementProto.__flopsMotionScrollWrapped = true;
    wrapScrollMethod(ElementProto, "scrollIntoView");
    wrapScrollMethod(ElementProto, "scrollTo");
    wrapScrollMethod(ElementProto, "scrollBy");
    wrapScrollMethod(ElementProto, "scroll");
  }
  if (!win.__flopsMotionWinScrollWrapped) {
    win.__flopsMotionWinScrollWrapped = true;
    wrapScrollMethod(win, "scrollTo");
    wrapScrollMethod(win, "scrollBy");
    wrapScrollMethod(win, "scroll");
  }

  const runtime = {
    getMode: () => state.mode,
    isReduced: () => state.reduced,
    getEffectiveMotion: () => (state.reduced ? "reduce" : "full"),
    getActiveMatchMediaListenerCount: () => state.activeNotifiers.size,
    applyMode,
    applyRemoteMode,
    beginLocalUpdate,
    reset,
    subscribe(fn) {
      if (typeof fn !== "function") return () => {};
      state.subscribers.add(fn);
      return () => state.subscribers.delete(fn);
    },
  };

  win.__flopsMotion = runtime;
  win.__flopsApplyMotionPreference = (mode, meta) => runtime.applyRemoteMode(mode, meta);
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
