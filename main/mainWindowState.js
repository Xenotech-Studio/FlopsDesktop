"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAIN_WINDOW_STATE_FILENAME = "main-window-state.json";
const STATE_VERSION = 1;
const DEFAULT_DEBOUNCE_MS = 350;
const DEFAULT_DISPLAY_CHANGE_DEBOUNCE_MS = 150;
const MIN_VISIBLE_OVERLAP_WIDTH = 100;
const MIN_VISIBLE_OVERLAP_HEIGHT = 60;
const MIN_RUNTIME_VISIBLE_WIDTH = 120;
const MIN_RUNTIME_VISIBLE_HEIGHT = 80;
const MIN_TITLEBAR_VISIBLE_HEIGHT = 40;

function isWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== "linux") return false;
  const sessionType = String((env && env.XDG_SESSION_TYPE) || "").trim().toLowerCase();
  return sessionType === "wayland" || Boolean(env && env.WAYLAND_DISPLAY);
}

function sanitizeRect(rect) {
  if (!rect || typeof rect !== "object" || Array.isArray(rect)) return null;
  const x = Number(rect.x);
  const y = Number(rect.y);
  const width = Number(rect.width);
  const height = Number(rect.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  if (width <= 0 || height <= 0) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function rectsEqual(a, b) {
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function normalizeDisplayWorkArea(display) {
  if (!display || typeof display !== "object") return null;
  return sanitizeRect(display.workArea) || sanitizeRect(display.bounds);
}

function intersectRect(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  return { x: left, y: top, width, height, area: width * height };
}

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Clamp a rectangle into `workArea` (DIP coordinates).
 * Handles displays smaller than `minWidth`/`minHeight` by capping the effective minimum
 * to the display's `workArea` so bounds stay finite, non-inverted, and anchored in-view.
 */
function clampBoundsToWorkArea(rect, workArea, minWidth = 400, minHeight = 300) {
  const effectiveMinW = Math.min(Math.max(1, Math.round(minWidth)), workArea.width);
  const effectiveMinH = Math.min(Math.max(1, Math.round(minHeight)), workArea.height);
  const width = clamp(Math.round(rect.width), effectiveMinW, workArea.width);
  const height = clamp(Math.round(rect.height), effectiveMinH, workArea.height);
  const maxX = workArea.x + Math.max(0, workArea.width - width);
  const maxY = workArea.y + Math.max(0, workArea.height - height);
  const x = clamp(Math.round(rect.x), workArea.x, maxX);
  const y = clamp(Math.round(rect.y), workArea.y, maxY);
  return { x, y, width, height };
}

function centerBoundsInWorkArea(width, height, workArea, minWidth = 400, minHeight = 300) {
  const effectiveMinW = Math.min(Math.max(1, Math.round(minWidth)), workArea.width);
  const effectiveMinH = Math.min(Math.max(1, Math.round(minHeight)), workArea.height);
  const clampedW = clamp(Math.round(width), effectiveMinW, workArea.width);
  const clampedH = clamp(Math.round(height), effectiveMinH, workArea.height);
  const x = workArea.x + Math.floor((workArea.width - clampedW) / 2);
  const y = workArea.y + Math.floor((workArea.height - clampedH) / 2);
  return { x, y, width: clampedW, height: clampedH };
}

function parseStoredWindowState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const bounds = sanitizeRect(raw.bounds);
  if (!bounds) return null;
  const displayWorkArea = sanitizeRect(raw.displayWorkArea);
  return {
    version: STATE_VERSION,
    bounds,
    isMaximized: raw.isMaximized === true,
    ...(displayWorkArea ? { displayWorkArea } : {}),
  };
}

function readMainWindowState(filePath) {
  if (!filePath || typeof filePath !== "string") return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    return parseStoredWindowState(JSON.parse(raw));
  } catch (_e) {
    return null;
  }
}

function writeMainWindowState(filePath, state) {
  if (!filePath || typeof filePath !== "string") return false;
  const normalized = parseStoredWindowState(state);
  if (!normalized) return false;
  const payload = JSON.stringify(normalized, null, 2);
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (_renameErr) {
      // Fallback for Windows AV/file-lock transient rename failures.
      fs.writeFileSync(filePath, payload, "utf8");
      try {
        fs.unlinkSync(tmpPath);
      } catch (_unlinkErr) {}
    }
    return true;
  } catch (_e) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_cleanupErr) {}
    return false;
  }
}

function collectValidWorkAreas(displays, primaryDisplay) {
  const list = Array.isArray(displays) ? displays : [];
  const workAreas = [];
  for (const d of list) {
    const wa = normalizeDisplayWorkArea(d);
    if (wa) workAreas.push(wa);
  }
  const primaryWorkArea = normalizeDisplayWorkArea(primaryDisplay) || workAreas[0] || null;
  if (primaryWorkArea && !workAreas.some((wa) => rectsEqual(wa, primaryWorkArea))) {
    workAreas.unshift(primaryWorkArea);
  }
  return { workAreas, primaryWorkArea };
}

function findMatchingWorkArea(rect, workAreas, minOverlapW = MIN_VISIBLE_OVERLAP_WIDTH, minOverlapH = MIN_VISIBLE_OVERLAP_HEIGHT) {
  let best = null;
  let bestArea = 0;
  for (const wa of workAreas) {
    const inter = intersectRect(rect, wa);
    const reqW = Math.min(minOverlapW, rect.width, wa.width);
    const reqH = Math.min(minOverlapH, rect.height, wa.height);
    if (inter.width >= reqW && inter.height >= reqH && inter.area > bestArea) {
      bestArea = inter.area;
      best = wa;
    }
  }
  return best;
}

/**
 * Pure resolver for initial BrowserWindow options from persisted state and current displays.
 * Returns:
 *   - browserWindowBounds: `{ width, height }` or `{ x, y, width, height }` to pass to `new BrowserWindow`
 *   - normalBounds: `{ x, y, width, height } | null` seed for state tracking
 *   - isMaximized: `boolean` whether to maximize after creation
 *   - displayWorkArea: `{ x, y, width, height } | null`
 *   - hasSavedState: `boolean`
 */
function resolveInitialWindowState({
  saved,
  displays,
  primaryDisplay,
  defaults = { width: 815, height: 650, minWidth: 400, minHeight: 300 },
  platform = process.platform,
  env = process.env,
} = {}) {
  const defaultW = Math.max(1, Math.round(defaults.width || 815));
  const defaultH = Math.max(1, Math.round(defaults.height || 650));
  const minW = Math.max(1, Math.round(defaults.minWidth || 400));
  const minH = Math.max(1, Math.round(defaults.minHeight || 300));
  const validSaved = parseStoredWindowState(saved);
  const { workAreas, primaryWorkArea } = collectValidWorkAreas(displays, primaryDisplay);
  const wayland = isWaylandSession(platform, env);

  // No displays reported (headless / transition): never throw or compute NaN.
  if (!primaryWorkArea) {
    if (!validSaved) {
      return {
        browserWindowBounds: { width: defaultW, height: defaultH },
        normalBounds: null,
        isMaximized: false,
        displayWorkArea: null,
        hasSavedState: false,
      };
    }
    const width = Math.max(minW, validSaved.bounds.width);
    const height = Math.max(minH, validSaved.bounds.height);
    return {
      browserWindowBounds: { width, height },
      normalBounds: { ...validSaved.bounds, width, height },
      isMaximized: validSaved.isMaximized,
      displayWorkArea: validSaved.displayWorkArea || null,
      hasSavedState: true,
    };
  }

  // First launch or invalid persisted state: preserve historical centered default sizing.
  if (!validSaved) {
    const fitted = centerBoundsInWorkArea(defaultW, defaultH, primaryWorkArea, minW, minH);
    return {
      browserWindowBounds: { width: fitted.width, height: fitted.height },
      normalBounds: fitted,
      isMaximized: false,
      displayWorkArea: primaryWorkArea,
      hasSavedState: false,
    };
  }

  // Wayland prohibits setting/reading global window coordinates; restore size & maximized only.
  if (wayland) {
    const fitted = centerBoundsInWorkArea(validSaved.bounds.width, validSaved.bounds.height, primaryWorkArea, minW, minH);
    return {
      browserWindowBounds: { width: fitted.width, height: fitted.height },
      normalBounds: fitted,
      isMaximized: validSaved.isMaximized,
      displayWorkArea: primaryWorkArea,
      hasSavedState: true,
    };
  }

  if (validSaved.isMaximized && validSaved.displayWorkArea) {
    const maximizedWorkArea = findMatchingWorkArea(validSaved.displayWorkArea, workAreas);
    if (maximizedWorkArea) {
      const boundsOnMaximizedDisplay = findMatchingWorkArea(validSaved.bounds, [maximizedWorkArea]);
      const targetBounds = boundsOnMaximizedDisplay
        ? clampBoundsToWorkArea(validSaved.bounds, maximizedWorkArea, minW, minH)
        : centerBoundsInWorkArea(validSaved.bounds.width, validSaved.bounds.height, maximizedWorkArea, minW, minH);
      return {
        browserWindowBounds: targetBounds,
        normalBounds: targetBounds,
        isMaximized: true,
        displayWorkArea: maximizedWorkArea,
        hasSavedState: true,
      };
    }
  }

  const matchedWorkArea = findMatchingWorkArea(validSaved.bounds, workAreas);
  if (matchedWorkArea) {
    const clamped = clampBoundsToWorkArea(validSaved.bounds, matchedWorkArea, minW, minH);
    return {
      browserWindowBounds: clamped,
      normalBounds: clamped,
      isMaximized: validSaved.isMaximized,
      displayWorkArea: matchedWorkArea,
      hasSavedState: true,
    };
  }

  // Saved monitor is gone (e.g. external display unplugged): center & clamp on primary display.
  const fallback = centerBoundsInWorkArea(validSaved.bounds.width, validSaved.bounds.height, primaryWorkArea, minW, minH);
  return {
    browserWindowBounds: fallback,
    normalBounds: fallback,
    isMaximized: validSaved.isMaximized,
    displayWorkArea: primaryWorkArea,
    hasSavedState: true,
  };
}

/**
 * Pure check for runtime display topology/scaling changes.
 * Returns `null` when a normal window is already comfortably visible and fits its display
 * (so normal windows do NOT jump when unrelated monitors change or while spanning cleanly).
 * Returns adjusted `{ x, y, width, height }` only when the window is stranded off-screen,
 * its titlebar is unreachable, or it exceeds the display's shrunk workArea.
 */
function computeDisplayChangeAdjustment({
  currentBounds,
  displays,
  primaryDisplay,
  minWidth = 400,
  minHeight = 300,
  platform = process.platform,
  env = process.env,
} = {}) {
  if (isWaylandSession(platform, env)) return null;
  const rect = sanitizeRect(currentBounds);
  if (!rect) return null;
  const { workAreas, primaryWorkArea } = collectValidWorkAreas(displays, primaryDisplay);
  if (!primaryWorkArea) return null;

  for (const wa of workAreas) {
    const inter = intersectRect(rect, wa);
    const reqW = Math.min(MIN_RUNTIME_VISIBLE_WIDTH, rect.width, wa.width);
    const reqH = Math.min(MIN_RUNTIME_VISIBLE_HEIGHT, rect.height, wa.height);
    const titlebarVisibleMargin = Math.min(MIN_TITLEBAR_VISIBLE_HEIGHT, wa.height);
    const topReachable = rect.y >= wa.y && rect.y <= wa.y + wa.height - titlebarVisibleMargin;
    const fitsWorkArea = rect.width <= wa.width && rect.height <= wa.height;
    if (inter.width >= reqW && inter.height >= reqH && topReachable && fitsWorkArea) {
      return null;
    }
  }

  const matched = findMatchingWorkArea(rect, workAreas, 1, 1);
  if (matched) {
    const clamped = clampBoundsToWorkArea(rect, matched, minWidth, minHeight);
    return rectsEqual(clamped, rect) ? null : clamped;
  }

  const fallback = centerBoundsInWorkArea(rect.width, rect.height, primaryWorkArea, minWidth, minHeight);
  return rectsEqual(fallback, rect) ? null : fallback;
}

function readScreenSnapshot(screenApi) {
  if (!screenApi) return { displays: [], primaryDisplay: null };
  let displays = [];
  let primaryDisplay = null;
  try {
    if (typeof screenApi.getAllDisplays === "function") {
      displays = screenApi.getAllDisplays() || [];
    }
  } catch (_e) {}
  try {
    if (typeof screenApi.getPrimaryDisplay === "function") {
      primaryDisplay = screenApi.getPrimaryDisplay() || null;
    }
  } catch (_e) {}
  return { displays, primaryDisplay };
}

function getWorkAreaForRect(screenApi, rect) {
  if (!screenApi || !rect) return null;
  try {
    if (typeof screenApi.getDisplayMatching === "function") {
      const d = screenApi.getDisplayMatching(rect);
      const wa = normalizeDisplayWorkArea(d);
      if (wa) return wa;
    }
  } catch (_e) {}
  const { primaryDisplay } = readScreenSnapshot(screenApi);
  return normalizeDisplayWorkArea(primaryDisplay);
}

/**
 * Attach persistence & runtime display-change guarding to a BrowserWindow.
 *
 * Key macOS/Electron 45 invariants verified empirically:
 * 1. macOS titlebar double-click Zoom fires `maximize`/`unmaximize` and sets `isMaximized() === true`,
 *    keeping `isFullScreen() === false`.
 * 2. macOS zoom animates for ~250ms, emitting dozens of `resize` events with `isMaximized() === false`
 *    before `maximize` fires; debouncing `resize`/`move` (350ms) and cancelling on `maximize` avoids
 *    capturing mid-animation intermediate sizes as normal bounds.
 * 3. After maximized -> minimize or maximized -> native fullscreen on macOS Electron 45,
 *    `win.getNormalBounds()` gets overwritten to match the maximized `workArea` frame (`nb === cur`).
 *    We therefore keep `lastNormalBounds` in memory and only adopt `getNormalBounds()` during
 *    maximized state when it is valid and strictly distinct from the maximized frame (`!rectsEqual(nb, cur)`).
 */
function attachMainWindowState(
  win,
  {
    filePath,
    initialState,
    screen: screenApi,
    saveFn = writeMainWindowState,
    isSuppressed = () => false,
    onUserGeometryEvent,
    deferInitialMaximize = false,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    displayChangeDebounceMs = DEFAULT_DISPLAY_CHANGE_DEBOUNCE_MS,
    minWidth = 400,
    minHeight = 300,
    platform = process.platform,
    env = process.env,
  } = {},
) {
  if (!win || typeof win.on !== "function") {
    return {
      flush() {},
      markInitialMaximizeApplied() {},
      getState() { return null; },
      detach() {},
    };
  }

  let saveTimer = null;
  let displayTimer = null;
  let detached = false;
  let dirty = false;
  let lastPersistedJson = null;
  let awaitingInitialMaximize = Boolean(deferInitialMaximize && initialState && initialState.isMaximized);
  let inNativeFullScreen = Boolean(typeof win.isFullScreen === "function" && win.isFullScreen());

  const state = {
    version: STATE_VERSION,
    bounds: sanitizeRect(initialState && initialState.normalBounds) || sanitizeRect(initialState && initialState.bounds),
    isMaximized: Boolean(initialState && initialState.isMaximized),
    displayWorkArea: sanitizeRect(initialState && initialState.displayWorkArea),
  };

  function isWindowFullscreen() {
    if (inNativeFullScreen) return true;
    if (typeof win.isFullScreen === "function" && win.isFullScreen()) return true;
    if (typeof win.isSimpleFullScreen === "function" && win.isSimpleFullScreen()) return true;
    return false;
  }

  function persistNow() {
    if (!state.bounds) return false;
    dirty = false;
    const serialized = JSON.stringify(state);
    if (serialized === lastPersistedJson) return false;
    try {
      const ok = Boolean(saveFn(filePath, state));
      if (ok) lastPersistedJson = serialized;
      return ok;
    } catch (_e) {
      return false;
    }
  }

  function clearSaveTimer() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
  }

  function clearDisplayTimer() {
    if (displayTimer) {
      clearTimeout(displayTimer);
      displayTimer = null;
    }
  }

  function captureSnapshot() {
    if (detached || (typeof win.isDestroyed === "function" && win.isDestroyed())) return false;
    if (awaitingInitialMaximize) return false;
    if (isSuppressed()) return false;
    if (typeof win.isMinimized === "function" && win.isMinimized()) return false;
    if (isWindowFullscreen()) return false;

    const maximized = typeof win.isMaximized === "function" && win.isMaximized();
    const cur = sanitizeRect(win.getBounds());

    if (maximized) {
      const nb = typeof win.getNormalBounds === "function" ? sanitizeRect(win.getNormalBounds()) : null;
      // Only adopt getNormalBounds() when it is distinct from the maximized frame (and not a stale
      // workArea copy left behind after minimize/fullscreen when we already hold smaller normal bounds).
      const isStaleWorkAreaCopy = Boolean(
        nb &&
          state.bounds &&
          state.displayWorkArea &&
          rectsEqual(nb, state.displayWorkArea) &&
          !rectsEqual(state.bounds, state.displayWorkArea),
      );
      if (nb && (!cur || !rectsEqual(nb, cur)) && !isStaleWorkAreaCopy) {
        state.bounds = nb;
      } else if (!state.bounds && (nb || cur)) {
        state.bounds = nb || cur;
      }
      state.isMaximized = true;
      const wa = getWorkAreaForRect(screenApi, cur || state.bounds);
      if (wa) state.displayWorkArea = wa;
      dirty = true;
      return true;
    }

    if (!cur) return false;
    state.bounds = cur;
    state.isMaximized = false;
    const wa = getWorkAreaForRect(screenApi, cur);
    if (wa) state.displayWorkArea = wa;
    dirty = true;
    return true;
  }

  function scheduleDebouncedSave() {
    if (detached || awaitingInitialMaximize) return;
    if (typeof onUserGeometryEvent === "function") {
      try {
        onUserGeometryEvent("resize-or-move");
      } catch (_e) {}
    }
    if (isSuppressed()) return;
    clearSaveTimer();
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (captureSnapshot()) {
        persistNow();
      }
    }, debounceMs);
  }

  function onMaximize() {
    if (detached) return;
    awaitingInitialMaximize = false;
    clearSaveTimer();
    if (typeof onUserGeometryEvent === "function") {
      try {
        onUserGeometryEvent("maximize");
      } catch (_e) {}
    }
    if (captureSnapshot()) {
      persistNow();
    }
  }

  function onUnmaximize() {
    if (detached) return;
    clearSaveTimer();
    if (typeof onUserGeometryEvent === "function") {
      try {
        onUserGeometryEvent("unmaximize");
      } catch (_e) {}
    }
    if (captureSnapshot()) {
      persistNow();
    }
  }

  function onEnterFullScreen() {
    if (detached) return;
    inNativeFullScreen = true;
    clearSaveTimer();
  }

  function onLeaveFullScreen() {
    if (detached) return;
    inNativeFullScreen = false;
    clearSaveTimer();
  }

  function flush() {
    if (detached) return;
    clearSaveTimer();
    const captured = captureSnapshot();
    if (captured || dirty) {
      persistNow();
    }
  }

  function handleDisplayChange() {
    if (detached || awaitingInitialMaximize) return;
    clearDisplayTimer();
    displayTimer = setTimeout(() => {
      displayTimer = null;
      if (detached || (typeof win.isDestroyed === "function" && win.isDestroyed())) return;
      if (typeof win.isMinimized === "function" && win.isMinimized()) return;
      if (isWindowFullscreen()) return;
      if (typeof win.isMaximized === "function" && win.isMaximized()) return;
      const { displays, primaryDisplay } = readScreenSnapshot(screenApi);
      const adjusted = computeDisplayChangeAdjustment({
        currentBounds: win.getBounds(),
        displays,
        primaryDisplay,
        minWidth,
        minHeight,
        platform,
        env,
      });
      if (adjusted && typeof win.setBounds === "function") {
        try {
          win.setBounds(adjusted);
        } catch (_e) {}
      }
    }, displayChangeDebounceMs);
  }

  function detach() {
    if (detached) return;
    detached = true;
    clearSaveTimer();
    clearDisplayTimer();
    try {
      win.removeListener("resize", scheduleDebouncedSave);
      win.removeListener("move", scheduleDebouncedSave);
      win.removeListener("maximize", onMaximize);
      win.removeListener("unmaximize", onUnmaximize);
      win.removeListener("enter-full-screen", onEnterFullScreen);
      win.removeListener("leave-full-screen", onLeaveFullScreen);
      win.removeListener("hide", flush);
      win.removeListener("close", flush);
      win.removeListener("closed", detach);
    } catch (_e) {}
    if (screenApi && typeof screenApi.removeListener === "function") {
      try {
        screenApi.removeListener("display-removed", handleDisplayChange);
        screenApi.removeListener("display-metrics-changed", handleDisplayChange);
      } catch (_e) {}
    }
  }

  win.on("resize", scheduleDebouncedSave);
  win.on("move", scheduleDebouncedSave);
  win.on("maximize", onMaximize);
  win.on("unmaximize", onUnmaximize);
  win.on("enter-full-screen", onEnterFullScreen);
  win.on("leave-full-screen", onLeaveFullScreen);
  win.on("hide", flush);
  win.on("close", flush);
  win.on("closed", detach);

  if (screenApi && typeof screenApi.on === "function") {
    screenApi.on("display-removed", handleDisplayChange);
    screenApi.on("display-metrics-changed", handleDisplayChange);
  }

  return {
    flush,
    markInitialMaximizeApplied() {
      awaitingInitialMaximize = false;
    },
    getState() {
      return state.bounds
        ? {
            version: state.version,
            bounds: { ...state.bounds },
            isMaximized: state.isMaximized,
            ...(state.displayWorkArea ? { displayWorkArea: { ...state.displayWorkArea } } : {}),
          }
        : null;
    },
    detach,
  };
}

/**
 * Resolve & prepare initial BrowserWindow geometry options for `createWindow`.
 * When `useWelcomeDefaultSize` is true (global quick-open welcome window), preserves the
 * existing centered default small window without applying saved maximize state, while still
 * seeding `normalBounds` from disk if present so user preferences remain intact.
 */
function prepareWindowCreationState({
  filePath,
  screen: screenApi,
  defaults = { width: 815, height: 650, minWidth: 400, minHeight: 300 },
  useWelcomeDefaultSize = false,
  platform = process.platform,
  env = process.env,
} = {}) {
  const saved = readMainWindowState(filePath);
  const { displays, primaryDisplay } = readScreenSnapshot(screenApi);
  const resolved = resolveInitialWindowState({
    saved,
    displays,
    primaryDisplay,
    defaults,
    platform,
    env,
  });

  if (useWelcomeDefaultSize) {
    const welcomeResolved = resolveInitialWindowState({
      saved: null,
      displays,
      primaryDisplay,
      defaults,
      platform,
      env,
    });
    return {
      browserWindowBounds: welcomeResolved.browserWindowBounds,
      shouldRestoreMaximized: false,
      initialTrackedState: resolved.hasSavedState
        ? {
            normalBounds: resolved.normalBounds,
            isMaximized: resolved.isMaximized,
            displayWorkArea: resolved.displayWorkArea,
          }
        : {
            normalBounds: welcomeResolved.normalBounds,
            isMaximized: false,
            displayWorkArea: welcomeResolved.displayWorkArea,
          },
    };
  }

  return {
    browserWindowBounds: resolved.browserWindowBounds,
    shouldRestoreMaximized: resolved.isMaximized,
    initialTrackedState: {
      normalBounds: resolved.normalBounds,
      isMaximized: resolved.isMaximized,
      displayWorkArea: resolved.displayWorkArea,
    },
  };
}

module.exports = {
  MAIN_WINDOW_STATE_FILENAME,
  STATE_VERSION,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_DISPLAY_CHANGE_DEBOUNCE_MS,
  isWaylandSession,
  sanitizeRect,
  rectsEqual,
  clampBoundsToWorkArea,
  centerBoundsInWorkArea,
  parseStoredWindowState,
  readMainWindowState,
  writeMainWindowState,
  resolveInitialWindowState,
  computeDisplayChangeAdjustment,
  prepareWindowCreationState,
  attachMainWindowState,
};
