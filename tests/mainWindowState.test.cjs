"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  MAIN_WINDOW_STATE_FILENAME,
  clampBoundsToWorkArea,
  parseStoredWindowState,
  readMainWindowState,
  writeMainWindowState,
  resolveInitialWindowState,
  computeDisplayChangeAdjustment,
  prepareWindowCreationState,
  attachMainWindowState,
} = require("../main/mainWindowState");

const DEFAULTS = { width: 815, height: 650, minWidth: 400, minHeight: 300 };

function makeDisplay(id, workArea, scaleFactor = 2) {
  return { id, bounds: { ...workArea }, workArea: { ...workArea }, scaleFactor };
}

function makeFakeScreen(displays, primaryIndex = 0) {
  const emitter = new EventEmitter();
  let list = displays.slice();
  let primaryIdx = primaryIndex;
  emitter.getAllDisplays = () => list.slice();
  emitter.getPrimaryDisplay = () => list[primaryIdx] || null;
  emitter.getDisplayMatching = (rect) => {
    let best = list[primaryIdx] || list[0] || null;
    let bestArea = -1;
    for (const d of list) {
      const wa = d.workArea || d.bounds;
      const w = Math.max(0, Math.min(rect.x + rect.width, wa.x + wa.width) - Math.max(rect.x, wa.x));
      const h = Math.max(0, Math.min(rect.y + rect.height, wa.y + wa.height) - Math.max(rect.y, wa.y));
      if (w * h > bestArea) {
        bestArea = w * h;
        best = d;
      }
    }
    return best;
  };
  emitter.setDisplays = (next, nextPrimaryIdx = 0) => {
    list = next.slice();
    primaryIdx = nextPrimaryIdx;
  };
  return emitter;
}

function makeFakeWindow({
  bounds = { x: 100, y: 100, width: 815, height: 650 },
  normalBounds,
  maximized = false,
  minimized = false,
  fullScreen = false,
  simpleFullScreen = false,
  visible = true,
} = {}) {
  const win = new EventEmitter();
  win._bounds = { ...bounds };
  win._normalBounds = normalBounds ? { ...normalBounds } : { ...bounds };
  win._maximized = maximized;
  win._minimized = minimized;
  win._fullScreen = fullScreen;
  win._simpleFullScreen = simpleFullScreen;
  win._visible = visible;
  win._destroyed = false;
  win.setBoundsCalls = [];
  win.maximizeCalls = 0;

  win.isDestroyed = () => win._destroyed;
  win.isMaximized = () => win._maximized;
  win.isMinimized = () => win._minimized;
  win.isFullScreen = () => win._fullScreen;
  win.isSimpleFullScreen = () => win._simpleFullScreen;
  win.isVisible = () => win._visible;
  win.getBounds = () => ({ ...win._bounds });
  win.getNormalBounds = () => ({ ...win._normalBounds });
  win.setBounds = (rect) => {
    win.setBoundsCalls.push({ ...rect });
    win._bounds = { ...rect };
    if (!win._maximized && !win._fullScreen) {
      win._normalBounds = { ...rect };
    }
  };
  win.maximize = () => {
    win.maximizeCalls += 1;
    win._maximized = true;
    win._visible = true;
    win.emit("maximize");
  };
  return win;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test("first launch without saved state uses default 815x650 without x/y and not maximized", () => {
  const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 });
  const res = resolveInitialWindowState({
    saved: null,
    displays: [primary],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(res.browserWindowBounds, { width: 815, height: 650 });
  assert.equal(res.isMaximized, false);
  assert.equal(res.hasSavedState, false);
  assert.equal("x" in res.browserWindowBounds, false);
  assert.equal("y" in res.browserWindowBounds, false);
});

test("corrupt, truncated, or invalid state files fall back cleanly to defaults", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-corrupt-"));
  try {
    const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
    fs.writeFileSync(filePath, "{not valid json", "utf8");
    assert.equal(readMainWindowState(filePath), null);

    fs.writeFileSync(filePath, JSON.stringify({ bounds: { x: 10, y: 20, width: 0, height: 600 } }), "utf8");
    assert.equal(readMainWindowState(filePath), null);

    fs.writeFileSync(filePath, JSON.stringify({ bounds: { x: "bad", y: 20, width: 800, height: 600 } }), "utf8");
    assert.equal(readMainWindowState(filePath), null);

    assert.equal(parseStoredWindowState(null), null);
    assert.equal(parseStoredWindowState([]), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("normal position/size (including negative external monitor DIP coords) restores accurately", () => {
  const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
  const leftExternal = makeDisplay(2, { x: -1920, y: 0, width: 1920, height: 1055 }, 1);
  const saved = {
    version: 1,
    bounds: { x: -1600, y: 120, width: 1100, height: 760 },
    isMaximized: false,
  };
  const res = resolveInitialWindowState({
    saved,
    displays: [primary, leftExternal],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(res.browserWindowBounds, { x: -1600, y: 120, width: 1100, height: 760 });
  assert.equal(res.isMaximized, false);
  assert.deepEqual(res.displayWorkArea, leftExternal.workArea);
});

test("external display disconnected falls back centered & clamped inside primary workArea while preserving maximized flag", () => {
  const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
  const savedOnUnplugged = {
    version: 1,
    bounds: { x: 2200, y: 100, width: 1800, height: 1000 },
    isMaximized: true,
  };
  const res = resolveInitialWindowState({
    saved: savedOnUnplugged,
    displays: [primary],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(res.browserWindowBounds, { x: 0, y: 33, width: 1512, height: 891 });
  assert.equal(res.isMaximized, true);

  const smallerNormalOnUnplugged = {
    version: 1,
    bounds: { x: -1400, y: 200, width: 920, height: 700 },
    isMaximized: false,
  };
  const res2 = resolveInitialWindowState({
    saved: smallerNormalOnUnplugged,
    displays: [primary],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(res2.browserWindowBounds, {
    x: Math.floor((1512 - 920) / 2),
    y: 33 + Math.floor((891 - 700) / 2),
    width: 920,
    height: 700,
  });
  assert.equal(res2.isMaximized, false);
});

test("display scale/resolution shrink clamps oversized bounds into new DIP workArea without pushing titlebar off-screen", () => {
  const shrunkPrimary = makeDisplay(1, { x: 0, y: 33, width: 1280, height: 760 }, 2);
  const savedBeforeScale = {
    version: 1,
    bounds: { x: 500, y: 200, width: 1400, height: 850 },
    isMaximized: false,
  };
  const res = resolveInitialWindowState({
    saved: savedBeforeScale,
    displays: [shrunkPrimary],
    primaryDisplay: shrunkPrimary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(res.browserWindowBounds, { x: 0, y: 33, width: 1280, height: 760 });
});

test("screen smaller than app minWidth/minHeight stays finite, anchored, and never exceeds workArea", () => {
  const tiny = makeDisplay(1, { x: 10, y: 24, width: 320, height: 240 }, 1);
  const clamped = clampBoundsToWorkArea({ x: 500, y: 500, width: 815, height: 650 }, tiny.workArea, 400, 300);
  assert.deepEqual(clamped, { x: 10, y: 24, width: 320, height: 240 });

  const firstLaunchTiny = resolveInitialWindowState({
    saved: null,
    displays: [tiny],
    primaryDisplay: tiny,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(firstLaunchTiny.browserWindowBounds, { width: 320, height: 240 });
  assert.deepEqual(firstLaunchTiny.normalBounds, { x: 10, y: 24, width: 320, height: 240 });
});

test("no displays available falls back safely without crashing", () => {
  const noSaved = resolveInitialWindowState({
    saved: null,
    displays: [],
    primaryDisplay: null,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(noSaved.browserWindowBounds, { width: 815, height: 650 });
  assert.equal(noSaved.isMaximized, false);

  const withSaved = resolveInitialWindowState({
    saved: { bounds: { x: 120, y: 100, width: 960, height: 720 }, isMaximized: true },
    displays: [],
    primaryDisplay: null,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.deepEqual(withSaved.browserWindowBounds, { width: 960, height: 720 });
  assert.equal("x" in withSaved.browserWindowBounds, false);
  assert.equal(withSaved.isMaximized, true);
});

test("Linux Wayland omits x/y coordinates and skips runtime position adjustment", () => {
  const primary = makeDisplay(1, { x: 0, y: 0, width: 1920, height: 1080 }, 1);
  const res = resolveInitialWindowState({
    saved: { bounds: { x: 200, y: 150, width: 1000, height: 700 }, isMaximized: true },
    displays: [primary],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "linux",
    env: { XDG_SESSION_TYPE: "wayland" },
  });
  assert.deepEqual(res.browserWindowBounds, { width: 1000, height: 700 });
  assert.equal(res.isMaximized, true);

  const runtimeAdj = computeDisplayChangeAdjustment({
    currentBounds: { x: 0, y: 0, width: 1000, height: 700 },
    displays: [primary],
    primaryDisplay: primary,
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0" },
  });
  assert.equal(runtimeAdj, null);
});

test("runtime display changes do NOT jump normal visible windows, only recover off-screen or oversized ones", () => {
  const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
  const external = makeDisplay(2, { x: 1512, y: 0, width: 1920, height: 1055 }, 1);

  // Normal window comfortably on primary (even slightly spanning onto external) -> MUST NOT jump
  const spanningNormal = computeDisplayChangeAdjustment({
    currentBounds: { x: 1200, y: 120, width: 800, height: 600 },
    displays: [primary, external],
    primaryDisplay: primary,
  });
  assert.equal(spanningNormal, null);

  // External removed while window was comfortably on primary -> MUST NOT jump
  const stillOnPrimary = computeDisplayChangeAdjustment({
    currentBounds: { x: 140, y: 100, width: 900, height: 680 },
    displays: [primary],
    primaryDisplay: primary,
  });
  assert.equal(stillOnPrimary, null);

  // External removed while window was on external -> pulled back centered onto primary
  const stranded = computeDisplayChangeAdjustment({
    currentBounds: { x: 1800, y: 140, width: 920, height: 700 },
    displays: [primary],
    primaryDisplay: primary,
  });
  assert.deepEqual(stranded, {
    x: Math.floor((1512 - 920) / 2),
    y: 33 + Math.floor((891 - 700) / 2),
    width: 920,
    height: 700,
  });

  // Display scale shrinks smaller than current normal window -> clamped to fit
  const shrunk = makeDisplay(1, { x: 0, y: 33, width: 1024, height: 640 }, 2);
  const oversized = computeDisplayChangeAdjustment({
    currentBounds: { x: 100, y: 100, width: 1200, height: 800 },
    displays: [shrunk],
    primaryDisplay: shrunk,
  });
  assert.deepEqual(oversized, { x: 0, y: 33, width: 1024, height: 640 });
});

test("macOS maximize animation, minimize/fullscreen corruption guard, and close/reopen preserve small normal restore bounds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-mac-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
    const fakeScreen = makeFakeScreen([primary]);
    const normalRect = { x: 120, y: 113, width: 920, height: 700 };
    const workAreaRect = { x: 0, y: 33, width: 1512, height: 891 };
    const win = makeFakeWindow({ bounds: normalRect, normalBounds: normalRect });

    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: { normalBounds: normalRect, isMaximized: false, displayWorkArea: workAreaRect },
      screen: fakeScreen,
      debounceMs: 60,
      displayChangeDebounceMs: 20,
      platform: "darwin",
    });

    // Simulate macOS zoom animation: mid-flight resize frames with isMaximized=false followed by maximize
    win._bounds = { x: 60, y: 70, width: 1200, height: 800 };
    win._normalBounds = { x: 60, y: 70, width: 1200, height: 800 };
    win.emit("resize");
    await wait(20);
    win._bounds = workAreaRect;
    win._normalBounds = normalRect;
    win._maximized = true;
    win.emit("maximize");

    let persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Simulate macOS Electron 45 bug (Probe 3): maximized -> minimize corrupts getNormalBounds() to workArea
    win._minimized = true;
    win._maximized = false;
    win._normalBounds = workAreaRect;
    win.emit("minimize");
    // Close while minimized must NOT overwrite isMaximized or normal bounds
    win.emit("close");
    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Simulate restore from minimized where getNormalBounds() remains stuck at workArea
    win._minimized = false;
    win._maximized = true;
    win._normalBounds = workAreaRect;
    win.emit("maximize");
    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Simulate entering native immersive fullscreen from maximized -> closing must NOT persist fullscreen
    win._fullScreen = true;
    win._maximized = false;
    win._bounds = { x: 0, y: 33, width: 1512, height: 949 };
    win._normalBounds = workAreaRect;
    win.emit("close");
    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Verify reopening from persisted state restores maximized + exact small normal bounds
    const reopen = prepareWindowCreationState({
      filePath,
      screen: fakeScreen,
      defaults: DEFAULTS,
      platform: "darwin",
    });
    assert.equal(reopen.shouldRestoreMaximized, true);
    assert.deepEqual(reopen.browserWindowBounds, normalRect);
    assert.deepEqual(reopen.initialTrackedState.normalBounds, normalRect);

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows deferred ready-to-show maximize and -8px maximized border bounds do not corrupt normal state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-win-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 0, width: 1920, height: 1040 }, 1.25);
    const fakeScreen = makeFakeScreen([primary]);
    const savedNormal = { x: 180, y: 120, width: 1024, height: 720 };
    writeMainWindowState(filePath, {
      version: 1,
      bounds: savedNormal,
      isMaximized: true,
      displayWorkArea: primary.workArea,
    });

    const creation = prepareWindowCreationState({
      filePath,
      screen: fakeScreen,
      defaults: DEFAULTS,
      platform: "win32",
    });
    assert.equal(creation.shouldRestoreMaximized, true);
    assert.deepEqual(creation.browserWindowBounds, savedNormal);

    // Windows creates hidden window first (show: false); spurious resize before ready-to-show must NOT clear isMaximized
    const win = makeFakeWindow({
      bounds: savedNormal,
      normalBounds: savedNormal,
      maximized: false,
      visible: false,
    });
    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: creation.initialTrackedState,
      screen: fakeScreen,
      deferInitialMaximize: true,
      debounceMs: 30,
      platform: "win32",
    });

    win.emit("resize");
    await wait(60);
    assert.equal(readMainWindowState(filePath).isMaximized, true);

    // ready-to-show calls maximize() on Windows, yielding -8px maximized bounds
    win._bounds = { x: -8, y: -8, width: 1936, height: 1056 };
    win._normalBounds = savedNormal;
    win.maximize();
    tracker.markInitialMaximizeApplied();

    // Closing while maximized on Windows must keep savedNormal, NOT {-8, -8, 1936, 1056}
    win.emit("close");
    const persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, savedNormal);

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("suppressed programmatic resizes (welcome default / docked DevTools) never overwrite saved preferences", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-suppress-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
    const fakeScreen = makeFakeScreen([primary]);
    const savedNormal = { x: 140, y: 110, width: 1000, height: 740 };
    writeMainWindowState(filePath, {
      version: 1,
      bounds: savedNormal,
      isMaximized: true,
      displayWorkArea: primary.workArea,
    });

    // Global quick-open welcome window preserves default small size and keeps saved state intact
    const welcomeCreation = prepareWindowCreationState({
      filePath,
      screen: fakeScreen,
      defaults: DEFAULTS,
      useWelcomeDefaultSize: true,
      platform: "darwin",
    });
    assert.deepEqual(welcomeCreation.browserWindowBounds, { width: 815, height: 650 });
    assert.equal(welcomeCreation.shouldRestoreMaximized, false);
    assert.deepEqual(welcomeCreation.initialTrackedState.normalBounds, savedNormal);
    assert.equal(welcomeCreation.initialTrackedState.isMaximized, true);

    let suppressed = true;
    const win = makeFakeWindow({ bounds: { x: 348, y: 150, width: 815, height: 650 } });
    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: welcomeCreation.initialTrackedState,
      screen: fakeScreen,
      isSuppressed: () => suppressed,
      debounceMs: 30,
      platform: "darwin",
    });

    // Closing while suppressed must leave prior maximized preference untouched on disk
    win.emit("resize");
    await wait(60);
    win.emit("close");
    let persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, savedNormal);

    // Once user manually adjusts window (unsuppressed), new normal bounds ARE persisted
    suppressed = false;
    win._bounds = { x: 200, y: 140, width: 980, height: 710 };
    win._normalBounds = { x: 200, y: 140, width: 980, height: 710 };
    win.emit("move");
    win.emit("close");
    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, false);
    assert.deepEqual(persisted.bounds, { x: 200, y: 140, width: 980, height: 710 });

    // Docked DevTools +700px bump (suppressed) must NOT overwrite {200,140,980,710}
    suppressed = true;
    win._bounds = { x: 200, y: 140, width: 1515, height: 710 };
    win._normalBounds = { x: 200, y: 140, width: 1515, height: 710 };
    win.emit("resize");
    await wait(60);
    win.emit("close");
    persisted = readMainWindowState(filePath);
    assert.deepEqual(persisted.bounds, { x: 200, y: 140, width: 980, height: 710 });

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime display-removed handler repositions stranded normal window and leaves maximized/normal-visible windows alone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-disp-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
    const external = makeDisplay(2, { x: 1512, y: 0, width: 1920, height: 1055 }, 1);
    const fakeScreen = makeFakeScreen([primary, external]);

    const win = makeFakeWindow({ bounds: { x: 1700, y: 120, width: 900, height: 680 } });
    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: { normalBounds: win.getBounds(), isMaximized: false, displayWorkArea: external.workArea },
      screen: fakeScreen,
      debounceMs: 30,
      displayChangeDebounceMs: 20,
      platform: "darwin",
    });

    // External display removed -> stranded window is pulled back onto primary
    fakeScreen.setDisplays([primary], 0);
    fakeScreen.emit("display-removed", {}, external);
    await wait(60);
    assert.equal(win.setBoundsCalls.length, 1);
    assert.deepEqual(win.getBounds(), {
      x: Math.floor((1512 - 900) / 2),
      y: 33 + Math.floor((891 - 680) / 2),
      width: 900,
      height: 680,
    });

    // Subsequent unrelated display-metrics-changed while window is comfortably visible -> NO extra setBounds
    fakeScreen.emit("display-metrics-changed", {}, primary, ["scaleFactor"]);
    await wait(60);
    assert.equal(win.setBoundsCalls.length, 1);

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("native fullscreen exit transient frame before leave-full-screen must not corrupt maximized or normal bounds", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-fsexit-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
    const fakeScreen = makeFakeScreen([primary]);
    const normalRect = { x: 140, y: 123, width: 920, height: 680 };
    const workAreaRect = { x: 0, y: 33, width: 1512, height: 891 };
    const win = makeFakeWindow({ bounds: workAreaRect, normalBounds: normalRect, maximized: true });

    writeMainWindowState(filePath, {
      version: 1,
      bounds: normalRect,
      isMaximized: true,
      displayWorkArea: workAreaRect,
    });

    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: { normalBounds: normalRect, isMaximized: true, displayWorkArea: workAreaRect },
      screen: fakeScreen,
      debounceMs: 30,
      platform: "darwin",
    });

    // Enter native fullscreen
    win._fullScreen = true;
    win._maximized = false;
    win._bounds = { x: 0, y: 33, width: 1512, height: 949 };
    win.emit("enter-full-screen");

    // Simulate macOS Electron 45 exit-fullscreen transient frame:
    // isFullScreen() and isMaximized() both flip false ~550ms BEFORE leave-full-screen fires,
    // with getBounds() === getNormalBounds() === workArea!
    win._fullScreen = false;
    win._maximized = false;
    win._bounds = workAreaRect;
    win._normalBounds = workAreaRect;
    win.emit("resize");
    tracker.flush();
    await wait(50);

    let persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Fullscreen exit completes -> window settles back to maximized with normalRect
    win._maximized = true;
    win._bounds = workAreaRect;
    win._normalBounds = normalRect;
    win.emit("leave-full-screen");
    tracker.flush();

    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);

    // Even if subsequent unmaximize happens after leave-full-screen, normal updates persist cleanly
    win._maximized = false;
    win._bounds = { x: 200, y: 150, width: 960, height: 700 };
    win._normalBounds = { x: 200, y: 150, width: 960, height: 700 };
    win.emit("unmaximize");
    persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, false);
    assert.deepEqual(persisted.bounds, { x: 200, y: 150, width: 960, height: 700 });

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("maximized window restores onto saved displayWorkArea monitor even when normal bounds originated on primary", () => {
  const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
  const external = makeDisplay(2, { x: 1512, y: 0, width: 2560, height: 1415 }, 1);
  const saved = {
    version: 1,
    bounds: { x: 140, y: 123, width: 920, height: 680 },
    isMaximized: true,
    displayWorkArea: external.workArea,
  };

  // Both monitors connected -> spawns centered on external so maximize() fills external
  const res = resolveInitialWindowState({
    saved,
    displays: [primary, external],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.equal(res.isMaximized, true);
  assert.deepEqual(res.displayWorkArea, external.workArea);
  assert.equal(res.browserWindowBounds.x, 1512 + Math.floor((2560 - 920) / 2));
  assert.equal(res.browserWindowBounds.y, Math.floor((1415 - 680) / 2));
  assert.equal(res.browserWindowBounds.width, 920);
  assert.equal(res.browserWindowBounds.height, 680);

  // External unplugged -> falls back to primary with original normal bounds preserved
  const resUnplugged = resolveInitialWindowState({
    saved,
    displays: [primary],
    primaryDisplay: primary,
    defaults: DEFAULTS,
    platform: "darwin",
  });
  assert.equal(resUnplugged.isMaximized, true);
  assert.deepEqual(resUnplugged.displayWorkArea, primary.workArea);
  assert.deepEqual(resUnplugged.browserWindowBounds, { x: 140, y: 123, width: 920, height: 680 });
});

test("stale workArea normalBounds copy after Dock/workArea height change does not overwrite smaller normal bounds", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-stale-nb-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const oldWa = { x: 0, y: 33, width: 1512, height: 891 };
    const newWa = { x: 0, y: 33, width: 1512, height: 949 };
    const normalRect = { x: 140, y: 123, width: 920, height: 680 };
    const fakeScreen = makeFakeScreen([makeDisplay(1, newWa, 2)]);
    const win = makeFakeWindow({ bounds: newWa, normalBounds: oldWa, maximized: true });

    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: { normalBounds: normalRect, isMaximized: true, displayWorkArea: oldWa },
      screen: fakeScreen,
      debounceMs: 30,
      platform: "darwin",
    });

    tracker.flush();
    const persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, true);
    assert.deepEqual(persisted.bounds, normalRect);
    assert.deepEqual(persisted.displayWorkArea, newWa);

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("explicit flush() before hide/quit synchronously persists pending move/resize even if hide event never fires", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flops-mws-flush-hide-"));
  const filePath = path.join(dir, MAIN_WINDOW_STATE_FILENAME);
  try {
    const primary = makeDisplay(1, { x: 0, y: 33, width: 1512, height: 891 }, 2);
    const fakeScreen = makeFakeScreen([primary]);
    const initialRect = { x: 60, y: 93, width: 815, height: 650 };
    const movedRect = { x: 210, y: 150, width: 980, height: 720 };
    const win = makeFakeWindow({ bounds: initialRect, normalBounds: initialRect });

    writeMainWindowState(filePath, {
      version: 1,
      bounds: initialRect,
      isMaximized: false,
      displayWorkArea: primary.workArea,
    });

    const tracker = attachMainWindowState(win, {
      filePath,
      initialState: { normalBounds: initialRect, isMaximized: false, displayWorkArea: primary.workArea },
      screen: fakeScreen,
      debounceMs: 350,
      platform: "darwin",
    });

    win.setBounds(movedRect);
    win.emit("move");
    win.emit("resize");
    // Simulate Cmd+Q -> before-quit -> flushMainWindowState() BEFORE win.hide() (without waiting for debounce or "hide" event)
    tracker.flush();
    win._visible = false;
    win._destroyed = true;

    const persisted = readMainWindowState(filePath);
    assert.equal(persisted.isMaximized, false);
    assert.deepEqual(persisted.bounds, movedRect);

    tracker.detach();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
