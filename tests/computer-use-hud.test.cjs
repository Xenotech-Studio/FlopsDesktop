"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const root = path.resolve(__dirname, "..");
const { createComputerUseController } = require(path.join(root, "main/computerUse"));
const {
  STOP_DOCK_WIDTH,
  STOP_DOCK_HEIGHT,
} = require(path.join(root, "main/computerUseHud"));

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDualDisplayScreen() {
  const primary = {
    id: 1,
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
    workArea: { x: 0, y: 25, width: 1440, height: 835 },
    scaleFactor: 2,
    rotation: 0,
  };
  const secondaryNeg = {
    id: 2,
    bounds: { x: -1920, y: -120, width: 1920, height: 1080 },
    workArea: { x: -1920, y: -120, width: 1920, height: 1040 },
    scaleFactor: 1.5,
    rotation: 0,
  };
  const emitter = new EventEmitter();
  emitter.getPrimaryDisplay = () => primary;
  emitter.getAllDisplays = () => [primary, secondaryNeg];
  emitter.getCursorScreenPoint = () => ({ x: 400, y: 300 });
  return emitter;
}

function createWindowHarness({
  autoFinishLoad = true,
  hasSetIgnoreMouseEvents = true,
  throwOnIgnoreMouseEvents = false,
  throwOnIgnoreMouseEventsCallIndex = -1,
  borderStayHiddenOnShow = false,
  borderThrowOnShow = false,
  simulateCrossDpiDriftOnSecondDisplay = false,
} = {}) {
  const instances = [];

  class MockOverlayWindow extends EventEmitter {
    constructor(opts) {
      super();
      this.options = { ...opts };
      this.bounds = { x: opts.x, y: opts.y, width: opts.width, height: opts.height };
      this.boundsHistory = [{ ...this.bounds }];
      this._destroyed = false;
      this._visible = false;
      this.ignoreMouseEventsCalls = [];
      this.ignoreMouseEvents = false;
      this.showCalls = 0;
      this.showInactiveCalls = 0;
      this.hideCalls = 0;
      this.loadedFile = null;
      this.sentMessages = [];
      this.alwaysOnTopCalls = [];
      this.visibleOnAllWorkspacesCalls = [];
      this._pendingLoad = false;
      this._isBorder = opts.title === "Flops AI 桌面控制边框";

      const wc = new EventEmitter();
      wc.isDestroyed = () => this._destroyed;
      wc.send = (channel, payload) => {
        this.sentMessages.push({ channel, payload, at: Date.now() });
      };
      this.webContents = wc;

      if (hasSetIgnoreMouseEvents) {
        this.setIgnoreMouseEvents = (flag, options) => {
          this.ignoreMouseEventsCalls.push({ flag, options, visibleAtCall: this._visible });
          const idx = this.ignoreMouseEventsCalls.length - 1;
          if (throwOnIgnoreMouseEvents || idx === throwOnIgnoreMouseEventsCallIndex) {
            throw new Error("native_click_through_failed");
          }
          this.ignoreMouseEvents = Boolean(flag);
        };
      }

      instances.push(this);
    }

    isDestroyed() { return this._destroyed; }
    isVisible() { return !this._destroyed && this._visible; }
    setAlwaysOnTop(flag, level) { this.alwaysOnTopCalls.push({ flag, level }); }
    setVisibleOnAllWorkspaces(flag, opts) { this.visibleOnAllWorkspacesCalls.push({ flag, opts }); }
    getBounds() { return { ...this.bounds }; }
    setBounds(next) {
      this.boundsHistory.push({ ...next });
      if (this._isBorder && simulateCrossDpiDriftOnSecondDisplay && next.x < 0) {
        // Simulate stubborn Windows WM_DPICHANGED drift (off by 240px width) on moved border window
        this.bounds = { x: next.x, y: next.y, width: next.width - 240, height: next.height };
        return;
      }
      this.bounds = { ...next };
    }
    loadFile(filePath) {
      this.loadedFile = filePath;
      this._pendingLoad = true;
      if (autoFinishLoad) {
        this.finishLoad();
      }
    }
    finishLoad() {
      if (this._destroyed || !this._pendingLoad) return;
      this._pendingLoad = false;
      this.webContents.emit("did-finish-load");
    }
    showInactive() {
      this.showInactiveCalls += 1;
      if (this._isBorder && borderThrowOnShow) {
        throw new Error("border_show_failed");
      }
      if (this._isBorder && borderStayHiddenOnShow) {
        return;
      }
      if (!this._destroyed) {
        this._visible = true;
        this.emit("show");
      }
    }
    show() {
      this.showCalls += 1;
      if (!this._destroyed) {
        this._visible = true;
        this.emit("show");
      }
    }
    hide() {
      this.hideCalls += 1;
      this._visible = false;
    }
    destroy() {
      this._destroyed = true;
      this._visible = false;
      this.emit("closed");
    }
  }

  const byKind = () => {
    const borders = instances.filter((w) => String(w.loadedFile || "").endsWith("computer-use-border.html") || w.options.title === "Flops AI 桌面控制边框");
    const stops = instances.filter((w) => String(w.loadedFile || "").endsWith("computer-use-hud.html") || w.options.title === "Flops AI 桌面控制停止");
    const cursors = instances.filter((w) => String(w.loadedFile || "").endsWith("computer-use-cursor.html") || w.options.title === "Flops AI Visual Indicator");
    return {
      border: borders[borders.length - 1] || null,
      borders,
      stop: stops[stops.length - 1] || null,
      stops,
      cursor: cursors[cursors.length - 1] || null,
    };
  };

  return { MockOverlayWindow, instances, byKind };
}

function createTestEnv({
  platform = "darwin",
  initialEnabled = false,
  hudAutoHideMs = 120,
  preemptStopGraceMs = 120,
  visualHoldOrphanTimeoutMs = undefined,
  screenshotComposeDelayMs = 15,
  windowOpts = {},
  experimentalDirectUiEnabled = false,
  multiSessionDirectUiEnabled = false,
  backendCustom = {},
} = {}) {
  let storedEnabled = initialEnabled;
  let listenerHealthy = true;
  let faultListenerLost = false;
  let cooldownRemainingMs = 0;
  let controlEpoch = 1;
  let emitBackendEvent = null;
  const activities = [];
  const stateChanges = [];
  const ipcHandlers = new Map();

  const winHarness = createWindowHarness(windowOpts);
  const screen = makeDualDisplayScreen();
  const powerMonitor = new EventEmitter();

  const fakeMainWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (ch, payload) => {
        if (ch === "computer-use:activity") activities.push(payload);
        if (ch === "computer-use:state-changed") stateChanges.push(payload);
      },
    },
  };

  const ctrl = createComputerUseController({
    platform,
    BrowserWindow: winHarness.MockOverlayWindow,
    screen,
    powerMonitor,
    getMainWindow: () => fakeMainWindow,
    hudAutoHideMs,
    preemptStopGraceMs,
    ...(visualHoldOrphanTimeoutMs !== undefined ? { visualHoldOrphanTimeoutMs } : {}),
    screenshotComposeDelayMs,
    experimentalDirectUiEnabled,
    multiSessionDirectUiEnabled,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: storedEnabled }),
      writeWindowCloseSetting: (patch) => {
        if (Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
          storedEnabled = Boolean(patch.computerUseEnabled);
        }
      },
    },
    backendOverride: ({ onEvent }) => {
      emitBackendEvent = onEvent;
      return {
        getStatus: () => ({
          nativeAvailable: true,
          accessibility: { granted: true, status: "granted" },
          screenRecording: { granted: true, status: "granted" },
          inputDesktopAccessible: true,
          listenerHealthy,
          faultListenerLost,
          cooldownRemainingMs,
          controlEpoch,
          foregroundWindow: { pid: 5000, app_name: "SafeTarget", title: "Target" },
        }),
        startMonitor: async (opts) => {
          if (opts && opts.explicitReset === true) {
            listenerHealthy = true;
            faultListenerLost = false;
            cooldownRemainingMs = 0;
          }
          return listenerHealthy ? { ok: true, listenerHealthy: true } : { ok: false, errorCode: "input_listener_unavailable" };
        },
        stopMonitor: async () => ({ ok: true }),
        getForegroundWindow: async () => ({ pid: 5000, app_name: "SafeTarget", title: "Target" }),
        cancelActive: async () => ({ ok: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        captureDisplay: async (d) => ({
          ok: true,
          base64: Buffer.from("png").toString("base64"),
          display_id: d.display_id,
          logical_width: d.logical_width,
          logical_height: d.logical_height,
        }),
        moveMouse: async () => ({ ok: true }),
        clickMouse: async () => ({ ok: true }),
        dragMouse: async () => ({ ok: true, steps: 10 }),
        scrollMouse: async () => ({ ok: true }),
        typeText: async () => ({ ok: true }),
        pressKey: async () => ({ ok: true }),
        setCheckboxState: async (p) => ({
          ok: true,
          dispatched: true,
          changed: true,
          actualChecked: p.targetChecked,
          outcomeState: "verified",
          pointerObservation: {
            version: 1,
            observationValid: true,
            windowComplete: true,
            invalidReasons: [],
            observedExternalMouseEvents: 0,
            observedOwnMouseEchoEvents: 0,
            controlEpochDelta: 0,
            netCursorDisplacement: 0,
          },
        }),
        destroy: () => {},
        ...backendCustom,
      };
    },
  });

  ctrl.registerIpcHandlers({
    handle: (channel, fn) => ipcHandlers.set(channel, fn),
  });

  return {
    ctrl,
    winHarness,
    screen,
    powerMonitor,
    fakeMainWindow,
    activities,
    stateChanges,
    ipcHandlers,
    getEnabled: () => storedEnabled,
    setFault: (v) => { faultListenerLost = Boolean(v); listenerHealthy = !v; },
    setCooldown: (ms) => { cooldownRemainingMs = ms; },
    triggerBackendEvent: (ev) => {
      if (ev.event === "user_preempted") {
        controlEpoch += 1;
        cooldownRemainingMs = ev.retryAfterMs ?? 2000;
      } else if (ev.event === "listener_fault") {
        faultListenerLost = true;
        listenerHealthy = false;
      }
      emitBackendEvent?.({ controlEpoch, ...ev });
    },
  };
}

for (const platform of ["darwin", "win32"]) {
  test(`[${platform}] Idle auth, state reads, physical input, and listener fault NEVER pop HUD or fabricate AI interruption`, async () => {
    const env = createTestEnv({ platform, initialEnabled: false });
    try {
      // 1. Read-only state & screen_info -> zero HUD windows
      env.ctrl.getStateSnapshot();
      await env.ctrl.execCommand("screen_info", {});
      assert.equal(env.winHarness.instances.length, 0);

      // 2. Enabling authorization ("开启授权") -> zero HUD windows
      env.ctrl.setEnabled(true);
      assert.equal(env.getEnabled(), true);
      assert.equal(env.winHarness.instances.length, 0);
      assert.equal(env.ctrl.getStateSnapshot().last_activity, null);

      // 3. Idle user mouse/keyboard movement (user_preempted while activeInputTask === null)
      const genBefore = env.ctrl.getFrameGeneration();
      env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 1800 });
      assert.notEqual(env.ctrl.getFrameGeneration(), genBefore, "safety frame_generation must still advance");
      assert.equal(env.winHarness.instances.length, 0, "idle user_preempted must NOT create or show HUD");
      assert.equal(env.activities.length, 0, "idle user_preempted must NOT lie that it interrupted AI");
      assert.equal(env.ctrl.getStateSnapshot().last_activity, null);
      assert.equal(env.ctrl.getStateSnapshot().control_state, "user_preempted_cooldown");

      // 4. Idle listener_fault -> no HUD popup, but settings card still gets fault_listener_lost state
      const genBeforeFault = env.ctrl.getFrameGeneration();
      env.triggerBackendEvent({ event: "listener_fault", errorCode: "input_listener_unavailable" });
      assert.notEqual(env.ctrl.getFrameGeneration(), genBeforeFault);
      assert.equal(env.winHarness.instances.length, 0, "idle listener_fault must NOT pop HUD");
      assert.equal(env.activities.length, 0);
      assert.equal(env.ctrl.getStateSnapshot().control_state, "fault_listener_lost");
    } finally {
      env.ctrl.destroy();
    }
  });

  test(`[${platform}] Fullscreen click-through border + bottom-left stop dock geometry, negative-origin multi-display switching, and strict IPC sender`, async () => {
    const env = createTestEnv({ platform, initialEnabled: true, hudAutoHideMs: 200 });
    try {
      // Execute on primary display (id=1)
      const fg = env.ctrl.getFrameGeneration();
      const r1 = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware",
        display_id: "1", x: 200, y: 150, expected_frame_generation: fg, expected_foreground_pid: 5000,
      });
      assert.equal(r1.ok, true);

      const { border, stop, cursor } = env.winHarness.byKind();
      assert.ok(border, "fullscreen border window must be created");
      assert.ok(stop, "bottom-left stop window must be created");
      assert.equal(border.options.focusable, false);
      assert.equal(stop.options.focusable, false);
      assert.equal(stop.options.acceptFirstMouse, true);

      // Must NOT be a 440x44 top pill
      assert.notEqual(stop.bounds.width, 440);
      assert.equal(stop.bounds.width, STOP_DOCK_WIDTH);
      assert.equal(stop.bounds.height, STOP_DOCK_HEIGHT);
      // Primary workArea { x:0, y:25, w:1440, h:835 } -> bottom-left: x=8, y=25+835-30-8=822
      assert.deepEqual(stop.bounds, { x: 8, y: 822, width: 92, height: 30 });
      // Border covers full primary logical bounds { x:0, y:0, w:1440, h:900 }
      assert.deepEqual(border.bounds, { x: 0, y: 0, width: 1440, height: 900 });
      assert.equal(border.ignoreMouseEvents, true);
      assert.ok(border.ignoreMouseEventsCalls.length >= 1);
      assert.equal(border.ignoreMouseEventsCalls[0].visibleAtCall, false, "setIgnoreMouseEvents(true) MUST happen before showInactive");
      assert.equal(border.showCalls, 0, "border must never call focus-stealing show()");
      assert.equal(stop.showCalls, 0, "stop dock must never call focus-stealing show()");
      assert.equal(cursor.showCalls, 0, "cursor overlay must never call focus-stealing show()");
      assert.equal(border.isVisible(), true);
      assert.equal(stop.isVisible(), true);
      const expectedWorkspaceOpts = platform === "darwin"
        ? { visibleOnFullScreen: true, skipTransformProcessType: true }
        : { visibleOnFullScreen: true };
      for (const [label, win] of [["border", border], ["stop", stop], ["cursor", cursor]]) {
        assert.deepEqual(
          win.visibleOnAllWorkspacesCalls,
          [{ flag: true, opts: expectedWorkspaceOpts }],
          `${platform} ${label} initial setVisibleOnAllWorkspaces options mismatch`,
        );
      }

      // Switch to negative-origin high-DPI secondary display (id=2) — reuses all 3 overlays without extra workspace calls
      const fg2 = env.ctrl.getFrameGeneration();
      const r2 = await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware",
        display_id: "2", x: 100, y: 80, expected_frame_generation: fg2, expected_foreground_pid: 5000,
      });
      assert.equal(r2.ok, true);
      for (const [label, win] of [["border", border], ["stop", stop], ["cursor", cursor]]) {
        assert.equal(
          win.visibleOnAllWorkspacesCalls.length,
          1,
          `${platform} ${label} reuse must not re-invoke setVisibleOnAllWorkspaces`,
        );
      }
      // Secondary full bounds { x:-1920, y:-120, w:1920, h:1080 }
      assert.deepEqual(border.bounds, { x: -1920, y: -120, width: 1920, height: 1080 });
      // Secondary workArea { x:-1920, y:-120, w:1920, h:1040 } -> bottom-left: x=-1912, y=-120+1040-30-8=882
      assert.deepEqual(stop.bounds, { x: -1912, y: 882, width: 92, height: 30 });
      // Border action tag dockOffset sits adjacent to bottom-left stop button inside border coordinates
      const lastBorderMsg = border.sentMessages[border.sentMessages.length - 1];
      assert.equal(lastBorderMsg.channel, "computer-use:border:update");
      assert.equal(lastBorderMsg.payload.active, true);
      assert.equal(lastBorderMsg.payload.dockOffset.left, 8 + 92 + 8);
      assert.equal(lastBorderMsg.payload.dockOffset.bottom, (-120 + 1080) - (882 + 30));

      // Strict IPC emergency-stop sender verification
      const stopHandler = env.ipcHandlers.get("computer-use:hud:emergency-stop");
      assert.equal((await stopHandler({ sender: border.webContents })).ok, false, "borderWindow must NOT invoke emergency-stop");
      assert.equal((await stopHandler({ sender: cursor.webContents })).ok, false, "cursorWindow must NOT invoke emergency-stop");
      assert.equal((await stopHandler({ sender: env.fakeMainWindow.webContents })).ok, false, "mainWindow must NOT use HUD-only stop channel");
      assert.equal((await stopHandler({ sender: {} })).ok, false, "forged sender must be rejected");
      assert.equal(env.getEnabled(), true);

      // Authentic stopWindow sender revokes authorization and immediately hides both windows
      const okStop = await stopHandler({ sender: stop.webContents });
      assert.equal(okStop.ok, true);
      assert.equal(env.getEnabled(), false);
      assert.equal(border.isVisible(), false);
      assert.equal(stop.isVisible(), false);
    } finally {
      env.ctrl.destroy();
    }
  });
}

test("Fail-closed click-through & strict observation: border failure NEVER passes full HUD observation, while degraded stop stays usable", async () => {
  // 1. setIgnoreMouseEvents throws on creation -> border destroyed, full observation strictly false, degraded stop still revokes auth!
  {
    const env = createTestEnv({
      platform: "darwin",
      initialEnabled: true,
      windowOpts: { throwOnIgnoreMouseEvents: true },
    });
    try {
      const r = await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 10, y: 10 });
      assert.equal(r.ok, true);
      const { border, stop } = env.winHarness.byKind();
      assert.ok(border, "border attempted creation");
      assert.equal(border.isDestroyed(), true, "border must be destroyed on click-through failure");
      assert.equal(border.showInactiveCalls, 0, "border must NEVER call showInactive when click-through failed");
      assert.equal(border.showCalls, 0, "border must NEVER call show when click-through failed");
      assert.ok(stop && stop.isVisible(), "compact stop button remains safely usable in degraded mode");

      const obs = env.ctrl.getHudObservationInternal();
      assert.equal(obs.border_click_through_ok, false);
      assert.equal(obs.border_window_alive, false);
      assert.equal(obs.border_window_visible, false);
      assert.equal(obs.window_alive, false, "must NOT claim full HUD alive from stop window alone");
      assert.equal(obs.window_visible, false, "must NOT claim full HUD visible from stop window alone");
      assert.equal(obs.content_loaded, false, "must NOT claim full HUD loaded from stop window alone");
      assert.equal(obs.actual_shown_seq, 0, "actual_shown_seq must NOT advance when border failed");
      assert.equal(obs.label_delivered_seq, 0, "label_delivered_seq must NOT advance when border failed");
      assert.equal(obs.degraded_stop_only, true);
      assert.equal(obs.stop_window_alive, true);
      assert.equal(obs.stop_window_visible, true);

      // Degraded emergency stop remains 100% functional
      const stopHandler = env.ipcHandlers.get("computer-use:hud:emergency-stop");
      const stopRes = await stopHandler({ sender: stop.webContents });
      assert.equal(stopRes.ok, true);
      assert.equal(env.getEnabled(), false);
      assert.equal(stop.isVisible(), false);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. setIgnoreMouseEvents missing completely -> same strict non-relaxed observation + usable degraded stop
  {
    const env = createTestEnv({
      platform: "win32",
      initialEnabled: true,
      windowOpts: { hasSetIgnoreMouseEvents: false },
    });
    try {
      const r = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 50, y: 50 });
      assert.equal(r.ok, true);
      const { border, stop } = env.winHarness.byKind();
      assert.ok(border);
      assert.equal(border.isDestroyed(), true);
      assert.equal(border.showInactiveCalls, 0);
      assert.ok(stop && stop.isVisible());
      const obs = env.ctrl.getHudObservationInternal();
      assert.equal(obs.window_visible, false);
      assert.equal(obs.actual_shown_seq, 0);
      assert.equal(obs.label_delivered_seq, 0);
      assert.equal(obs.degraded_stop_only, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 3. Border showInactive throws or stays hidden -> never advances actual_shown_seq or label_delivered_seq
  for (const flag of ["borderThrowOnShow", "borderStayHiddenOnShow"]) {
    const env = createTestEnv({
      platform: "darwin",
      initialEnabled: true,
      windowOpts: { [flag]: true },
    });
    try {
      await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 20, y: 20 });
      const { stop } = env.winHarness.byKind();
      assert.ok(stop && stop.isVisible(), `${flag}: degraded stop remains clickable`);
      const obs = env.ctrl.getHudObservationInternal();
      assert.equal(obs.window_visible, false, `${flag}: full HUD visible must be false`);
      assert.equal(obs.actual_shown_seq, 0, `${flag}: actual_shown_seq must not advance`);
      assert.equal(obs.label_delivered_seq, 0, `${flag}: label_delivered_seq must not advance`);
      assert.equal(obs.degraded_stop_only, true);
    } finally {
      env.ctrl.destroy();
    }
  }

  // 4. Cold-load asymmetry: stopWindow finishes loading while borderWindow is STILL unloaded -> content_loaded=false & label_delivered_seq=0
  {
    const env = createTestEnv({
      platform: "win32",
      initialEnabled: true,
      windowOpts: { autoFinishLoad: false },
    });
    try {
      await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 30, y: 30 });
      const { border, stop } = env.winHarness.byKind();
      stop.finishLoad();
      const obsHalf = env.ctrl.getHudObservationInternal();
      assert.equal(obsHalf.stop_content_loaded, true);
      assert.equal(obsHalf.border_content_loaded, false);
      assert.equal(obsHalf.content_loaded, false, "stopWindow loaded alone must NOT mark full HUD content_loaded");
      assert.equal(obsHalf.label_delivered_seq, 0, "stopWindow loaded alone must NOT advance label_delivered_seq");

      // Once borderWindow also finishes loading -> full delivery succeeds!
      border.finishLoad();
      const obsFull = env.ctrl.getHudObservationInternal();
      assert.equal(obsFull.content_loaded, true);
      assert.equal(obsFull.label_delivered_seq, 1);
      assert.equal(obsFull.delivered_command, "mouse_click");
    } finally {
      env.ctrl.destroy();
    }
  }

  // 5. setIgnoreMouseEvents succeeds on initial display, then throws on display switch -> border destroyed, never shown non-click-through
  {
    const env = createTestEnv({
      platform: "win32",
      initialEnabled: true,
      windowOpts: { throwOnIgnoreMouseEventsCallIndex: 2 },
    });
    try {
      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 10, y: 10 });
      const firstBorder = env.winHarness.byKind().border;
      assert.equal(firstBorder.isVisible(), true);
      const seqBefore = env.ctrl.getHudObservationInternal().actual_shown_seq;

      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "2", x: 10, y: 10 });
      assert.equal(firstBorder.isDestroyed(), true, "border failing click-through on display switch must be destroyed");
      assert.equal(firstBorder.isVisible(), false);
      assert.equal(env.ctrl.getHudObservationInternal().actual_shown_seq, seqBefore);
      assert.equal(env.ctrl.getHudObservationInternal().degraded_stop_only, true);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("Cross-DPI display switch stabilizes setBounds and recreates drifted border with fresh click-through", async () => {
  // 1. Scale change (2.0 -> 1.5) performs 2-pass setBounds stabilization on both border & stop
  {
    const env = createTestEnv({ platform: "win32", initialEnabled: true });
    try {
      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 20, y: 20 });
      const { border, stop } = env.winHarness.byKind();
      assert.equal(border.boundsHistory.length, 1);
      assert.equal(stop.boundsHistory.length, 1);

      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "2", x: 20, y: 20 });
      // Initial bounds (1) + 2 cross-DPI setBounds passes = 3 entries
      assert.equal(border.boundsHistory.length, 3, "border should run 2-pass setBounds on cross-DPI switch");
      assert.equal(stop.boundsHistory.length, 3, "stop dock should run 2-pass setBounds on cross-DPI switch");
      assert.deepEqual(border.bounds, { x: -1920, y: -120, width: 1920, height: 1080 });
      assert.deepEqual(stop.bounds, { x: -1912, y: 882, width: 92, height: 30 });
    } finally {
      env.ctrl.destroy();
    }
  }

  // 2. Stubborn cross-DPI drift past tolerance recreates border directly at target bounds with setIgnoreMouseEvents(true)
  //    and preserves platform-specific setVisibleOnAllWorkspaces options (darwin: skipTransformProcessType:true; win32: unchanged)
  for (const recreatePlatform of ["darwin", "win32"]) {
    const env = createTestEnv({
      platform: recreatePlatform,
      initialEnabled: true,
      windowOpts: { simulateCrossDpiDriftOnSecondDisplay: true },
    });
    try {
      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 20, y: 20 });
      const oldBorder = env.winHarness.byKind().border;

      await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "2", x: 20, y: 20 });
      const { border: newBorder, borders, stop, cursor } = env.winHarness.byKind();
      assert.equal(borders.length, 2, `${recreatePlatform}: drifted cross-DPI border must be recreated directly on target display`);
      assert.equal(oldBorder.isDestroyed(), true);
      assert.notEqual(newBorder, oldBorder);
      assert.deepEqual(newBorder.bounds, { x: -1920, y: -120, width: 1920, height: 1080 });
      assert.equal(newBorder.ignoreMouseEvents, true);
      assert.equal(newBorder.ignoreMouseEventsCalls[0].visibleAtCall, false);
      assert.equal(newBorder.showCalls, 0);
      assert.equal(newBorder.isVisible(), true);
      const expectedOpts = recreatePlatform === "darwin"
        ? { visibleOnFullScreen: true, skipTransformProcessType: true }
        : { visibleOnFullScreen: true };
      assert.deepEqual(newBorder.visibleOnAllWorkspacesCalls, [{ flag: true, opts: expectedOpts }]);
      assert.deepEqual(stop.visibleOnAllWorkspacesCalls, [{ flag: true, opts: expectedOpts }]);
      assert.deepEqual(cursor.visibleOnAllWorkspacesCalls, [{ flag: true, opts: expectedOpts }]);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("Screenshot refuses with control_busy BEFORE hiding overlays during active input, draining direct UI, or preempt_grace", async () => {
  let resolveDrag = null;
  let directUiBusy = false;
  let captureCalls = 0;

  const env = createTestEnv({
    platform: "darwin",
    initialEnabled: true,
    hudAutoHideMs: 300,
    preemptStopGraceMs: 250,
    backendCustom: {
      isDirectUiBusy: () => directUiBusy,
      dragMouse: () => new Promise((resolve) => { resolveDrag = resolve; }),
      captureDisplay: async (d) => {
        captureCalls += 1;
        return { ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height };
      },
    },
  });

  try {
    // 1. Active long input in flight -> screenshot returns control_busy without hiding border/stop/cursor
    const fg = env.ctrl.getFrameGeneration();
    const dragPromise = env.ctrl.execCommand("mouse_drag", { control_mode: "shared_hardware",
      display_id: "2", from_x: 10, from_y: 10, to_x: 100, to_y: 100,
      expected_frame_generation: fg, expected_foreground_pid: 5000,
    });
    await sleep(15);
    const { border, stop, cursor } = env.winHarness.byKind();
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);
    assert.equal(cursor.isVisible(), true);

    const busyDuringDrag = await env.ctrl.execCommand("screenshot", {});
    assert.equal(busyDuringDrag.ok, false);
    assert.equal(busyDuringDrag.errorCode, "control_busy");
    assert.equal(captureCalls, 0);
    assert.equal(border.isVisible(), true, "screenshot must NOT hide border during active input");
    assert.equal(stop.isVisible(), true, "screenshot must NOT hide stop dock during active input");
    assert.equal(cursor.isVisible(), true, "screenshot must NOT hide cursor during active input");
    assert.equal(border.hideCalls, 0);
    assert.equal(stop.hideCalls, 0);

    // 2. User preempts -> preempt_grace active -> screenshot returns control_busy without hiding grace stop button
    env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
    resolveDrag({ ok: false, errorCode: "interrupted_by_user" });
    await dragPromise;
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
    assert.equal(stop.isVisible(), true);

    const busyDuringGrace = await env.ctrl.execCommand("screenshot", {});
    assert.equal(busyDuringGrace.ok, false);
    assert.equal(busyDuringGrace.errorCode, "control_busy");
    assert.equal(captureCalls, 0);
    assert.equal(stop.isVisible(), true, "screenshot must NOT hide emergency stop during preempt_grace");

    // 3. Direct UI draining -> screenshot returns control_busy
    env.ctrl.setEnabled(false);
    env.ctrl.setEnabled(true);
    directUiBusy = true;
    const busyDuringDirectUi = await env.ctrl.execCommand("screenshot", {});
    assert.equal(busyDuringDirectUi.ok, false);
    assert.equal(busyDuringDirectUi.errorCode, "control_busy");
    assert.equal(captureCalls, 0);
  } finally {
    env.ctrl.destroy();
  }
});

test("Screenshot invalidated during compose delay or captureDisplay by preemption, fault, lock, display change, or cancel never re-lights HUD", async () => {
  const scenarios = [
    { name: "user_preempted", trigger: (env) => env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 }) },
    { name: "listener_fault", trigger: (env) => env.triggerBackendEvent({ event: "listener_fault", errorCode: "input_listener_unavailable" }) },
    { name: "lock-screen", trigger: (env) => env.powerMonitor.emit("lock-screen") },
    { name: "display-changed", trigger: (env) => env.screen.emit("display-metrics-changed") },
    { name: "cancel", trigger: (env) => { void env.ctrl.cancelActiveInput("", "user_cancel"); } },
  ];

  // Phase A: Interruption during compose delay (while overlays were hidden awaiting screenshotComposeDelayMs)
  for (const sc of scenarios) {
    const env = createTestEnv({
      platform: "darwin",
      initialEnabled: true,
      hudAutoHideMs: 300,
      screenshotComposeDelayMs: 35,
    });
    try {
      // Prime HUD visible so compose delay runs
      await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 40, y: 40 });
      const { border, stop } = env.winHarness.byKind();
      assert.equal(border.isVisible(), true);

      const shotPromise = env.ctrl.execCommand("screenshot", {});
      await sleep(10); // inside compose delay
      sc.trigger(env);
      const res = await shotPromise;
      assert.equal(res.ok, true, `compose:${sc.name} preserves screenshot return when still enabled`);
      assert.equal(border.isVisible(), false, `compose:${sc.name} must NOT re-light border`);
      assert.equal(stop.isVisible(), false, `compose:${sc.name} must NOT re-light stop dock`);
    } finally {
      env.ctrl.destroy();
    }
  }

  // Phase B: Interruption during backend.captureDisplay (preserves pre-capture frame_generation, never re-lights HUD)
  for (const sc of scenarios) {
    let resolveCap = null;
    const env = createTestEnv({
      platform: "win32",
      initialEnabled: true,
      hudAutoHideMs: 300,
      screenshotComposeDelayMs: 5,
      backendCustom: {
        captureDisplay: (d) => new Promise((resolve) => {
          resolveCap = () => resolve({
            ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
          });
        }),
      },
    });
    try {
      await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 40, y: 40 });
      const { border, stop } = env.winHarness.byKind();
      const shotPromise = env.ctrl.execCommand("screenshot", {});
      await sleep(20);
      assert.ok(resolveCap, `capture:${sc.name} should be inside captureDisplay`);
      const preCapGen = env.ctrl.getFrameGeneration();

      sc.trigger(env);
      const postEventGen = env.ctrl.getFrameGeneration();
      assert.notEqual(postEventGen, preCapGen, `capture:${sc.name} should advance frame_generation`);

      resolveCap();
      const res = await shotPromise;
      assert.equal(res.ok, true);
      assert.equal(res.frame_generation, preCapGen, `capture:${sc.name} must preserve pre-capture frame_generation semantics`);
      assert.equal(border.isVisible(), false, `capture:${sc.name} must NOT re-light border`);
      assert.equal(stop.isVisible(), false, `capture:${sc.name} must NOT re-light stop dock`);
    } finally {
      env.ctrl.destroy();
    }
  }
});

test("Moving mouse toward Emergency Stop: user_preempted hides border immediately, keeps stop in place on same display, never extends timer or jumps screen", async () => {
  let resolveDrag = null;
  const env = createTestEnv({
    platform: "darwin",
    initialEnabled: true,
    hudAutoHideMs: 300,
    preemptStopGraceMs: 90,
    backendCustom: {
      dragMouse: () => new Promise((resolve) => { resolveDrag = resolve; }),
    },
  });

  try {
    // Start a long drag on negative-origin secondary display (id=2)
    const fg = env.ctrl.getFrameGeneration();
    const dragPromise = env.ctrl.execCommand("mouse_drag", { control_mode: "shared_hardware",
      display_id: "2", from_x: 10, from_y: 10, to_x: 200, to_y: 200,
      expected_frame_generation: fg, expected_foreground_pid: 5000,
    });
    await sleep(15);

    const { border, stop, cursor } = env.winHarness.byKind();
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);
    const boundsBeforePreempt = { ...stop.bounds };
    assert.equal(boundsBeforePreempt.x, -1912);
    const boundsHistoryLenBefore = stop.boundsHistory.length;

    // User starts moving mouse toward the bottom-left stop button -> native user_preempted fires!
    env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
    assert.equal(border.isVisible(), false, "active border must hide immediately on preemption");
    assert.equal(cursor.isVisible(), false, "AI cursor must hide immediately on preemption");
    assert.equal(stop.isVisible(), true, "stop button must NOT flee when user moves mouse to click it");
    assert.deepEqual(stop.bounds, boundsBeforePreempt, "stop button must stay in exact same position on same display");
    assert.equal(stop.boundsHistory.length, boundsHistoryLenBefore, "must NOT move stop window to primary display");
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
    // Active task WAS running -> genuine interruption recorded
    assert.equal(env.activities[env.activities.length - 1].command, "user_preempted");

    // Backend settles with interrupted_by_user shortly after -> must NOT reset grace or re-show border
    resolveDrag({ ok: false, errorCode: "interrupted_by_user", releasedInputs: ["mouse:left"] });
    const dragRes = await dragPromise;
    assert.equal(dragRes.ok, false);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), true);

    // Continuous user mouse moves during grace MUST NOT infinitely extend the one-shot grace timer!
    for (let i = 0; i < 4; i += 1) {
      await sleep(30);
      env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
      assert.equal(border.isVisible(), false);
      assert.equal(stop.boundsHistory.length, boundsHistoryLenBefore, "repeated preemptions must never jump screen");
    }
    // Total elapsed ~120ms > 90ms grace -> stop button must have expired on schedule despite repeated events!
    assert.equal(stop.isVisible(), false, "one-shot grace timer must NOT be infinitely extended by mouse moves");
    assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "hidden");
  } finally {
    env.ctrl.destroy();
  }

  // Case B: User successfully clicks stop button during grace window -> revokes auth immediately
  {
    const env2 = createTestEnv({ platform: "win32", initialEnabled: true, hudAutoHideMs: 200, preemptStopGraceMs: 250 });
    try {
      await env2.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 100, y: 100 });
      const { border, stop } = env2.winHarness.byKind();
      const actCountBefore = env2.activities.length;
      // Preemption during post-action tail (activeInputTask === null):
      // drops border, keeps stop in place, does NOT fabricate "AI interrupted" activity!
      env2.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 2000 });
      assert.equal(border.isVisible(), false);
      assert.equal(stop.isVisible(), true);
      assert.equal(env2.activities.length, actCountBefore, "post-action preemption must not fabricate active AI interruption");

      const stopHandler = env2.ipcHandlers.get("computer-use:hud:emergency-stop");
      const stopRes = await stopHandler({ sender: stop.webContents });
      assert.equal(stopRes.ok, true);
      assert.equal(env2.getEnabled(), false);
      assert.equal(stop.isVisible(), false);
    } finally {
      env2.ctrl.destroy();
    }
  }
});

test("Long action stays lit throughout execution; continuous actions do not flicker; auto-hides after completion", async () => {
  let resolveSlow = null;
  const env = createTestEnv({
    platform: "darwin",
    initialEnabled: true,
    hudAutoHideMs: 50,
    backendCustom: {
      dragMouse: () => new Promise((resolve) => { resolveSlow = resolve; }),
    },
  });

  try {
    const fg = env.ctrl.getFrameGeneration();
    const dragPromise = env.ctrl.execCommand("mouse_drag", { control_mode: "shared_hardware",
      from_x: 10, from_y: 10, to_x: 120, to_y: 120,
      expected_frame_generation: fg, expected_foreground_pid: 5000,
    });
    await sleep(110); // > 2x hudAutoHideMs while action is still in flight!

    const { border, stop } = env.winHarness.byKind();
    assert.equal(border.isVisible(), true, "border must stay visible during long action");
    assert.equal(stop.isVisible(), true, "stop dock must stay visible during long action");
    assert.equal(border.hideCalls, 0);
    assert.equal(stop.hideCalls, 0);

    resolveSlow({ ok: true, steps: 20 });
    assert.equal((await dragPromise).ok, true);

    // Continuous next action within auto-hide tail -> no flicker (zero hide calls!)
    await sleep(20);
    const rClick = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 120, y: 120 });
    assert.equal(rClick.ok, true);
    assert.equal(border.hideCalls, 0, "continuous action must not flicker/hide border");
    assert.equal(stop.hideCalls, 0, "continuous action must not flicker/hide stop dock");

    // Wait past post-action continuation -> auto-hides cleanly
    await sleep(90);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);
  } finally {
    env.ctrl.destroy();
  }
});

test("Screenshot hides cursor, border, and stop before capture; failed, revoked, superseded, or concurrent late screenshots never pollute HUD", async () => {
  const captureSnapshots = [];
  let pendingResolvers = [];

  const env = createTestEnv({
    platform: "win32",
    initialEnabled: true,
    hudAutoHideMs: 300,
    screenshotComposeDelayMs: 10,
    backendCustom: {
      captureDisplay: (d) => new Promise((resolve) => {
        const { border, stop, cursor } = env.winHarness.byKind();
        captureSnapshots.push({
          displayId: d.display_id,
          borderVisible: border ? border.isVisible() : false,
          stopVisible: stop ? stop.isVisible() : false,
          cursorVisible: cursor ? cursor.isVisible() : false,
        });
        pendingResolvers.push(resolve);
      }),
    },
  });

  try {
    // Prime all 3 overlays visible via mouse_click
    await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 80, y: 80 });
    const { border, stop, cursor } = env.winHarness.byKind();
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);
    assert.equal(cursor.isVisible(), true);

    // 1. Normal screenshot: all 3 overlays MUST be hidden before captureDisplay runs, then HUD lights up on success
    const shot1 = env.ctrl.execCommand("screenshot", {});
    await sleep(25);
    assert.equal(captureSnapshots.length, 1);
    assert.deepEqual(captureSnapshots[0], {
      displayId: "1",
      borderVisible: false,
      stopVisible: false,
      cursorVisible: false,
    });
    pendingResolvers.shift()({ ok: true, base64: "abc", display_id: "1", logical_width: 1440, logical_height: 900 });
    assert.equal((await shot1).ok, true);
    assert.equal(border.isVisible(), true, "successful screenshot shows brief visible feedback");
    assert.equal(stop.isVisible(), true);

    // 2. Failed screenshot: stays hidden
    const shotFail = env.ctrl.execCommand("screenshot", {});
    await sleep(25);
    pendingResolvers.shift()({ ok: false, errorCode: "capture_failed", error: "fail" });
    assert.equal((await shotFail).ok, false);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);

    // 3. Late screenshot superseded by a newer action MUST NOT overwrite newer action's HUD!
    const shotSlow = env.ctrl.execCommand("screenshot", { display_id: "1" });
    await sleep(25);
    const clickNewer = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 50, y: 50 });
    assert.equal(clickNewer.ok, true);
    assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_click");
    assert.equal(border.bounds.x, -1920);
    // Now slow screenshot resolves late
    pendingResolvers.shift()({ ok: true, base64: "late", display_id: "1", logical_width: 1440, logical_height: 900 });
    assert.equal((await shotSlow).ok, true);
    assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_click", "late screenshot must not overwrite newer action HUD");
    assert.equal(border.bounds.x, -1920, "late screenshot must not move border back to display 1");

    // 4. Concurrent screenshots (#A slow on display 1, #B fast on display 2): #A finishing late must NOT overwrite #B
    const shotA = env.ctrl.execCommand("screenshot", { display_id: "1" });
    await sleep(25);
    const shotB = env.ctrl.execCommand("screenshot", { display_id: "2" });
    await sleep(25);
    const resolveA = pendingResolvers.shift();
    const resolveB = pendingResolvers.shift();
    resolveB({ ok: true, base64: "b", display_id: "2", logical_width: 1920, logical_height: 1080 });
    assert.equal((await shotB).ok, true);
    assert.equal(border.bounds.x, -1920);
    resolveA({ ok: true, base64: "a", display_id: "1", logical_width: 1440, logical_height: 900 });
    assert.equal((await shotA).ok, true);
    assert.equal(border.bounds.x, -1920, "older concurrent screenshot must not overwrite newer screenshot HUD");

    // 5. Revoked mid-capture: late screenshot MUST NOT re-light HUD after authorization is disabled
    const shotRevoked = env.ctrl.execCommand("screenshot", { display_id: "1" });
    await sleep(25);
    env.ctrl.setEnabled(false);
    pendingResolvers.shift()({ ok: true, base64: "after-revoke", display_id: "1", logical_width: 1440, logical_height: 900 });
    await shotRevoked;
    assert.equal(border.isVisible(), false, "revoked screenshot must never re-light border");
    assert.equal(stop.isVisible(), false, "revoked screenshot must never re-light stop dock");
  } finally {
    env.ctrl.destroy();
  }
});

test("Cold-load delayed did-finish-load cannot bounce back after disable/lock/display-change/destroy; immediate cleanup works on all triggers", async () => {
  const env = createTestEnv({
    platform: "darwin",
    initialEnabled: true,
    hudAutoHideMs: 500,
    windowOpts: { autoFinishLoad: false },
  });

  try {
    await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 20, y: 20 });
    const { border, stop } = env.winHarness.byKind();
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);

    // While cold-loading, content_loaded must honestly report false & label_delivered_seq stays 0
    const obsCold = env.ctrl.getHudObservationInternal();
    assert.equal(obsCold.content_loaded, false);
    assert.equal(obsCold.label_delivered_seq, 0);

    // Disable BEFORE did-finish-load fires
    env.ctrl.setEnabled(false);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);

    // Late did-finish-load fires after disable -> MUST NOT bounce back or increment label_delivered_seq
    border.finishLoad();
    stop.finishLoad();
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);
    assert.equal(env.ctrl.getHudObservationInternal().label_delivered_seq, 0);

    // Re-enable -> now windows are warm-loaded -> next action delivers immediately
    env.ctrl.setEnabled(true);
    await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 40, y: 40 });
    const obsWarm = env.ctrl.getHudObservationInternal();
    assert.equal(obsWarm.window_visible, true);
    assert.equal(obsWarm.content_loaded, true);
    assert.equal(obsWarm.label_delivered_seq, 1);

    // Lock screen immediately hides both windows
    env.powerMonitor.emit("lock-screen");
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);

    // Display topology change immediately hides both windows
    await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 60, y: 60 });
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);
    env.screen.emit("display-metrics-changed");
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);

    // Controller destroy destroys both windows cleanly
    await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 80, y: 80 });
    env.ctrl.destroy();
    assert.equal(border.isDestroyed(), true);
    assert.equal(stop.isDestroyed(), true);
  } finally {
    env.ctrl.destroy();
  }
});

test("Background checkbox (experimentalSetCheckboxState) shows non-focus-stealing HUD, handles uncertain & pre-dispatch reject cleanly", async () => {
  let nextResult = null;
  const env = createTestEnv({
    platform: "darwin",
    initialEnabled: true,
    experimentalDirectUiEnabled: true,
    hudAutoHideMs: 250,
    backendCustom: {
      setCheckboxState: async (p) => nextResult(p),
    },
  });

  try {
    const baseArgs = () => ({
      target: { pid: 5000, window_title: "Target", element_identifier: "cb1" },
      expected_checked: false,
      target_checked: true,
      expected_frame_generation: env.ctrl.getFrameGeneration(),
      expected_foreground_pid: 5000,
    });

    // 1. Dispatched + verified -> border & stop visible, strict observation passes
    nextResult = (p) => ({
      ok: true, dispatched: true, changed: true, actualChecked: p.targetChecked, outcomeState: "verified",
      pointerObservation: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
    });
    const rOk = await env.ctrl.experimentalSetCheckboxState(baseArgs());
    assert.equal(rOk.ok, true);
    const obsOk = env.ctrl.getHudObservationInternal();
    assert.equal(obsOk.window_alive, true);
    assert.equal(obsOk.window_visible, true);
    assert.equal(obsOk.content_loaded, true);
    assert.equal(obsOk.delivered_command, "experimental_set_checkbox");
    assert.equal(obsOk.border_window_visible, true);
    assert.equal(obsOk.stop_window_visible, true);

    // 2. Dispatched + outcome_unknown -> delivers uncertain command label (never masks uncertainty)
    nextResult = () => ({
      ok: false, errorCode: "outcome_unknown", dispatched: true, changed: null, actualChecked: null, outcomeState: "unknown",
    });
    const rUnc = await env.ctrl.experimentalSetCheckboxState(baseArgs());
    assert.equal(rUnc.ok, false);
    assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "experimental_set_checkbox_uncertain");

    // 3. Pre-dispatch rejection -> immediately hides both HUD windows
    nextResult = () => ({
      ok: false, errorCode: "state_mismatch", dispatched: false, changed: false, actualChecked: true, outcomeState: "rejected_before_dispatch",
    });
    const rRej = await env.ctrl.experimentalSetCheckboxState(baseArgs());
    assert.equal(rRej.dispatched, false);
    assert.equal(env.ctrl.getHudObservationInternal().window_visible, false);
    assert.equal(env.ctrl.getHudObservationInternal().border_window_visible, false);
    assert.equal(env.ctrl.getHudObservationInternal().stop_window_visible, false);
  } finally {
    env.ctrl.destroy();
  }
});

test("Bridge HTML/preload & Settings copy preserve CSP, click-through border, legacy 440x44 compatibility, and no extra IPC channels", () => {
  const borderHtml = fs.readFileSync(path.join(root, "bridge/computer-use-border.html"), "utf8");
  const borderPreload = fs.readFileSync(path.join(root, "bridge/computerUseBorderPreload.js"), "utf8");
  const hudHtml = fs.readFileSync(path.join(root, "bridge/computer-use-hud.html"), "utf8");
  const hudPreload = fs.readFileSync(path.join(root, "bridge/computerUseHudPreload.js"), "utf8");
  const settingsJsx = fs.readFileSync(path.join(root, "src/components/ComputerUseSettings.jsx"), "utf8");

  // Border HTML: CSP, 2px gradient border, ~18px inner glow, pointer-events none, adjacent action tag
  assert.match(borderHtml, /Content-Security-Policy/);
  assert.match(borderHtml, /pointer-events:\s*none/);
  assert.match(borderHtml, /padding:\s*2px/);
  assert.match(borderHtml, /inset 0 0 18px/);
  assert.match(borderHtml, /#cu-border-action/);
  assert.match(borderHtml, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(borderHtml, /<script/i, "border HTML must not use inline scripts");

  // Border preload: read-only listener, zero ipcRenderer.invoke / send
  assert.match(borderPreload, /computer-use:border:update/);
  assert.doesNotMatch(borderPreload, /ipcRenderer\.(invoke|send|sendSync)/);

  // Stop dock HTML: non-pill compact button + legacy 440x44 media query preserving #cu-hud-stop & #cu-hud-action
  assert.match(hudHtml, /id="cu-hud-stop"/);
  assert.match(hudHtml, /id="cu-hud-action"/);
  assert.match(hudHtml, /@media \(min-width: 181px\)/);
  assert.doesNotMatch(hudHtml, /border-radius:\s*999px/);
  assert.doesNotMatch(hudHtml, /<script/i);

  // HUD preload: uses only existing computer-use:hud:emergency-stop IPC
  assert.match(hudPreload, /computer-use:hud:update/);
  assert.match(hudPreload, /computer-use:hud:emergency-stop/);

  // Settings copy updated away from top bar pill
  assert.doesNotMatch(settingsJsx, /桌面顶部持续显示可见提示条/);
  assert.match(settingsJsx, /蓝色渐变光边/);
  assert.match(settingsJsx, /左下角/);
});

test("Audit 38 #2: Concurrent scoped Direct-UI summarizes active ops on existing click-through border text, updates promptly on finish/revoke, preserves single-window/stop dock, and distinguishes IPC send vs renderer paint", async () => {
  const pendingResolvers = new Map();
  const nextSeq = 0;
  const winHarness = createWindowHarness({ autoFinishLoad: true });
  let enabled = true;
  const screen = makeDualDisplayScreen();
  const powerMonitor = new EventEmitter();
  const ctrl = createComputerUseController({
    platform: "darwin",
    multiSessionDirectUiEnabled: true,
    hudAutoHideMs: 180,
    BrowserWindow: winHarness.MockOverlayWindow,
    screen,
    powerMonitor,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => {
        if (patch && typeof patch.computerUseEnabled === "boolean") enabled = patch.computerUseEnabled;
      },
    },
    backendOverride: () => ({
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true },
        screenRecording: { granted: true },
        listenerHealthy: true,
        faultListenerLost: false,
        sessionLocked: false,
        secureInputActive: false,
        controlEpoch: 1,
        cooldownRemainingMs: 0,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => ({ pid: 9000, window_id: 90001 }),
      setEventCallback: () => {},
      supportsConcurrentDirectUi: () => true,
      setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, seq: nextSeq }),
      drainTakeoverSignals: () => ({ ok: true, watchActive: true, monitorGen: 1, nextSeq, latestSeq: nextSeq, signals: [] }),
      readMonotonicClockInternal: () => ({ ok: true, clockSource: "darwin_clock_uptime_raw_ns", nowNs: "10000000000000001000" }),
      cancelScopedDirectUi: (opId) => {
        const resolver = pendingResolvers.get(opId);
        if (resolver) {
          pendingResolvers.delete(opId);
          resolver({ ok: false, errorCode: "cancelled", dispatched: false, changed: false });
        }
        return { ok: true };
      },
      setScopedCheckboxState: (payload) => new Promise((resolve) => {
        pendingResolvers.set(payload.operationId, resolve);
      }),
      destroy: () => {},
    }),
  });

  try {
    const ownerA = { account_id: "acct_hud", conversation_id: "conv_hud_A" };
    const ownerB = { account_id: "acct_hud", conversation_id: "conv_hud_B" };
    const targetA = { pid: 6001, window_number: 7001, window_title: "WinA", element_identifier: "cbA", element_title: "AlphaBox" };
    const targetB = { pid: 6002, window_number: 7002, window_title: "WinB", element_identifier: "cbB", element_title: "BetaBox" };
    const bindA = ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerA, target: targetA });
    const bindB = ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: targetB });
    assert.equal(bindA.ok, true);
    assert.equal(bindB.ok, true);

    // 1. Start A alone -> existing click-through border shows A (single-op format unchanged)
    const pA = ctrl.executeScopedDirectUiCheckbox({
      target: targetA,
      expected_checked: false,
      target_checked: true,
      expected_frame_generation: bindA.session_frame_generation,
      timeout_ms: 1500,
    }, { sessionOwner: ownerA, bindingId: bindA.binding_id, taskId: "hud_A" });
    await sleep(20);
    const { border, stop } = winHarness.byKind();
    assert.ok(border && stop, "must reuse the single existing border + stop dock windows (no extra bar)");
    assert.equal(winHarness.instances.length, 2);
    assert.equal(border.ignoreMouseEvents, true);
    const obsA = ctrl.getHudObservationInternal();
    assert.equal(obsA.active_scoped_op_count, 1);
    assert.match(obsA.current_border_label, /AlphaBox/);
    assert.doesNotMatch(obsA.current_border_label, /并发/);
    assert.equal(obsA.renderer_paint_ack_available, false);
    assert.equal(obsA.actual_paint_verified, false);
    assert.equal(obsA.delivery_evidence_level, "main_ipc_sent_unverified_paint");

    // 2. Start B concurrently while A is STILL active -> border text summarizes BOTH A and B (never overwrites A!)
    const pB = ctrl.executeScopedDirectUiCheckbox({
      target: targetB,
      expected_checked: false,
      target_checked: true,
      expected_frame_generation: bindB.session_frame_generation,
      timeout_ms: 1500,
    }, { sessionOwner: ownerB, bindingId: bindB.binding_id, taskId: "hud_B" });
    await sleep(20);
    assert.equal(winHarness.instances.length, 2, "concurrent ops must NOT spawn additional HUD windows");
    const obsAB = ctrl.getHudObservationInternal();
    assert.equal(obsAB.active_scoped_op_count, 2);
    assert.match(obsAB.current_border_label, /并发 2 项/);
    assert.match(obsAB.current_border_label, /AlphaBox/);
    assert.match(obsAB.current_border_label, /BetaBox/);
    const lastBorderMsg = border.sentMessages[border.sentMessages.length - 1];
    assert.equal(lastBorderMsg.channel, "computer-use:border:update");
    assert.equal(lastBorderMsg.payload.label, obsAB.current_border_label);
    const latestHist = obsAB.delivered_label_history[obsAB.delivered_label_history.length - 1];
    assert.equal(latestHist.delivery_stage, "ipc_sent");
    assert.equal(latestHist.renderer_paint_verified, false);
    assert.equal(latestHist.active_count, 2);

    // 3. Finish A while B is still running -> border text IMMEDIATELY updates back to ONLY B!
    const [opIdA, opIdB] = [...pendingResolvers.keys()];
    const resolveA = pendingResolvers.get(opIdA);
    pendingResolvers.delete(opIdA);
    resolveA({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
    const resA1 = await pA;
    assert.equal(resA1.ok, true);
    const obsAfterA = ctrl.getHudObservationInternal();
    assert.equal(obsAfterA.active_scoped_op_count, 1);
    assert.match(obsAfterA.current_border_label, /BetaBox/);
    assert.doesNotMatch(obsAfterA.current_border_label, /AlphaBox/);
    assert.equal(border.isVisible(), true);
    assert.equal(stop.isVisible(), true);

    // 4. Finish B -> active count drops to 0 and post-action auto-hide works
    const resolveB = pendingResolvers.get(opIdB);
    pendingResolvers.delete(opIdB);
    resolveB({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
    const resB1 = await pB;
    assert.equal(resB1.ok, true);
    assert.equal(ctrl.getHudObservationInternal().active_scoped_op_count, 0);
    await sleep(230);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);

    // 5. Revoke mid-concurrent flight -> immediately clears active summary & hides both windows without forging history
    const pA2 = ctrl.executeScopedDirectUiCheckbox({
      target: targetA,
      expected_checked: true,
      target_checked: false,
      expected_frame_generation: resA1.session_frame_generation,
      timeout_ms: 1500,
    }, { sessionOwner: ownerA, bindingId: bindA.binding_id, taskId: "hud_A2" });
    const pB2 = ctrl.executeScopedDirectUiCheckbox({
      target: targetB,
      expected_checked: true,
      target_checked: false,
      expected_frame_generation: resB1.session_frame_generation,
      timeout_ms: 1500,
    }, { sessionOwner: ownerB, bindingId: bindB.binding_id, taskId: "hud_B2" });
    await sleep(20);
    assert.equal(ctrl.getHudObservationInternal().active_scoped_op_count, 2);
    const seqBeforeRevoke = ctrl.getHudObservationInternal().ipc_sent_seq;

    ctrl.setEnabled(false);
    await Promise.all([pA2, pB2]);
    const obsRevoked = ctrl.getHudObservationInternal();
    assert.equal(obsRevoked.active_scoped_op_count, 0);
    assert.equal(border.isVisible(), false);
    assert.equal(stop.isVisible(), false);
    assert.equal(obsRevoked.ipc_sent_seq, seqBeforeRevoke, "revocation must not forge additional IPC delivery history");
  } finally {
    ctrl.destroy();
  }
});

function postBridgeJson(url, reqPath, bodyObj, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(reqPath, url);
    const body = typeof bodyObj === "string" ? bodyObj : JSON.stringify(bodyObj);
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    };
    if (token !== undefined) headers["x-flops-computer-use-token"] = token;
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: "POST", headers },
      (res) => {
        let raw = "";
        res.on("data", (c) => { raw += c; });
        res.on("end", () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_e) { parsed = raw; }
          resolve({ statusCode: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

for (const platform of ["darwin", "win32"]) {
  test(`[${platform}] Continuous-run visual hold & POST /visual-clear: persists past auto-hide, multi-session & same-run re-entry, auth/validation/forged-args, screenshot/input/preempt/global-cancel races, and orphan fallback`, async () => {
    const { DEFAULT_VISUAL_HOLD_ORPHAN_TIMEOUT_MS } = require(path.join(root, "main/computerUse"));
    assert.equal(DEFAULT_VISUAL_HOLD_ORPHAN_TIMEOUT_MS, 30 * 60 * 1000);

    let captureImpl = async (d) => ({
      ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
    });
    let dragImpl = async () => ({ ok: true, steps: 5 });
    let scopedImpl = async () => ({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
    const captureVisibilityLog = [];

    const env = createTestEnv({
      platform,
      initialEnabled: true,
      hudAutoHideMs: 45,
      preemptStopGraceMs: 120,
      screenshotComposeDelayMs: 5,
      multiSessionDirectUiEnabled: true,
      backendCustom: {
        captureDisplay: async (d) => {
          const { border, stop, cursor } = env.winHarness.byKind();
          captureVisibilityLog.push({
            border: border ? border.isVisible() : false,
            stop: stop ? stop.isVisible() : false,
            cursor: cursor ? cursor.isVisible() : false,
          });
          return captureImpl(d);
        },
        dragMouse: (...a) => dragImpl(...a),
        supportsConcurrentDirectUi: () => true,
        setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, latestSeq: 0 }),
        drainTakeoverSignals: async () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] }),
        setScopedCheckboxState: (...a) => scopedImpl(...a),
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
      },
    });

    const ownerA = { account_id: "acct-a", conversation_id: "conv-a" };
    const ownerB = { account_id: "acct-b", conversation_id: "conv-b" };
    const vid1 = "0123456789abcdef0123456789abcdef";
    const vid2 = "abcdef0123456789abcdef0123456789";
    const vidB = "fedcba9876543210fedcba9876543210";

    const bridge = await env.ctrl.startBridgeServer();
    assert.ok(bridge && bridge.url && bridge.token);

    try {
      // 1. Auth & validation on POST /visual-clear (strict token + exact 3 top-level fields)
      assert.equal((await postBridgeJson(bridge.url, "/visual-clear", { session_owner: ownerA, run_id: "r1", computer_use_visual_id: vid1 })).statusCode, 403);
      assert.equal((await postBridgeJson(bridge.url, "/visual-clear", { session_owner: ownerA, run_id: "r1", computer_use_visual_id: vid1 }, "wrong-token")).statusCode, 403);
      for (const badPayload of [
        {},
        { session_owner: ownerA, run_id: "r1" },
        { session_owner: ownerA, run_id: "", computer_use_visual_id: vid1 },
        { session_owner: { account_id: "acct-a" }, run_id: "r1", computer_use_visual_id: vid1 },
        { session_owner: ownerA, run_id: "r1", computer_use_visual_id: vid1.toUpperCase() },
        { session_owner: ownerA, run_id: "r1", computer_use_visual_id: "0123456789abcdef" },
        { session_owner: ownerA, run_id: "r1", computer_use_visual_id: `${vid1}a` },
      ]) {
        const badRes = await postBridgeJson(bridge.url, "/visual-clear", badPayload, bridge.token);
        assert.equal(badRes.statusCode, 400, `expected 400 for ${JSON.stringify(badPayload)}`);
        assert.equal(badRes.body.ok, false);
      }

      // 2. screen_info NEVER lights HUD even with full visual hold metadata
      const siIdle = await postBridgeJson(bridge.url, "/exec", {
        command: "screen_info",
        args: {},
        session_owner: ownerA,
        run_id: "run-1",
        computer_use_visual_id: vid1,
      }, bridge.token);
      assert.equal(siIdle.statusCode, 200);
      assert.equal(siIdle.body.result.ok, true);
      assert.equal(env.winHarness.instances.length, 0, "screen_info must NOT light HUD");

      // 3. Forged args or incomplete envelope (only run_id) -> falls back to legacy auto-hide (45ms)
      const forgedRes = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move",
        args: { control_mode: "shared_hardware", x: 20, y: 20, session_owner: ownerA, run_id: "run-forged", computer_use_visual_id: vid1 },
      }, bridge.token);
      assert.equal(forgedRes.body.result.ok, true);
      const { border, stop } = env.winHarness.byKind();
      assert.equal(border.isVisible(), true);
      await sleep(80);
      assert.equal(border.isVisible(), false, "forged args visual fields MUST NOT hold HUD past auto-hide");

      const onlyRunIdRes = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move",
        args: { control_mode: "shared_hardware", x: 25, y: 25 },
        session_owner: ownerA,
        run_id: "run-only",
      }, bridge.token);
      assert.equal(onlyRunIdRes.body.result.ok, true);
      assert.equal(border.isVisible(), true);
      await sleep(80);
      assert.equal(border.isVisible(), false, "envelope with only run_id (missing visual_id) MUST fall back to legacy auto-hide");

      // 4. Real visual hold: screenshot (clean capture!) -> persists > 3x hudAutoHideMs -> consecutive same-display actions
      //    do NOT hide/show/recreate -> screen_info does NOT extinguish -> explicit /visual-clear hides immediately & idempotently
      const shot1 = await postBridgeJson(bridge.url, "/exec", {
        command: "screenshot",
        args: { display_id: "1" },
        session_owner: ownerA,
        run_id: "run-1",
        computer_use_visual_id: vid1,
      }, bridge.token);
      assert.equal(shot1.body.result.ok, true);
      assert.deepEqual(captureVisibilityLog[captureVisibilityLog.length - 1], { border: false, stop: false, cursor: false }, "screenshot capture must stay unpolluted");
      assert.equal(border.isVisible(), true);
      assert.equal(stop.isVisible(), true);

      // Persist well past auto-hide (thinking / image-reading gap!)
      await sleep(120);
      assert.equal(border.isVisible(), true, "visual hold must persist past auto-hide across thinking gap");
      assert.equal(stop.isVisible(), true);

      // screen_info while held must NOT extinguish visual hold
      const siHeld = await postBridgeJson(bridge.url, "/exec", { command: "screen_info", args: {} }, bridge.token);
      assert.equal(siHeld.body.result.ok, true);
      assert.equal(border.isVisible(), true, "screen_info must NOT extinguish active visual hold");

      // Consecutive same-display actions: zero hide(), zero redundant showInactive(), zero window recreate!
      const hidesBefore = border.hideCalls;
      const stopHidesBefore = stop.hideCalls;
      const showInactiveBefore = border.showInactiveCalls;
      const stopShowInactiveBefore = stop.showInactiveCalls;
      const move1 = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move",
        args: { control_mode: "shared_hardware", display_id: "1", x: 30, y: 30 },
        session_owner: ownerA,
        run_id: "run-1",
        computer_use_visual_id: vid1,
      }, bridge.token);
      assert.equal(move1.body.result.ok, true);
      const click1 = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click",
        args: { control_mode: "shared_hardware", display_id: "1", x: 30, y: 30 },
        session_owner: ownerA,
        run_id: "run-1",
        computer_use_visual_id: vid1,
      }, bridge.token);
      assert.equal(click1.body.result.ok, true);
      assert.equal(border.hideCalls, hidesBefore, "same-display consecutive actions must not hide border");
      assert.equal(stop.hideCalls, stopHidesBefore, "same-display consecutive actions must not hide stop");
      assert.equal(border.showInactiveCalls, showInactiveBefore, "same-display consecutive actions must not redundantly call showInactive on border");
      assert.equal(stop.showInactiveCalls, stopShowInactiveBefore, "same-display consecutive actions must not redundantly call showInactive on stop");
      assert.equal(env.winHarness.byKind().borders.length, 1);
      assert.equal(env.winHarness.byKind().stops.length, 1);

      // Explicit /visual-clear hides immediately (cleared: true), repeat is idempotent (cleared: false)
      const clr1 = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-1", computer_use_visual_id: vid1,
      }, bridge.token);
      assert.equal(clr1.statusCode, 200);
      assert.deepEqual(clr1.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), false, "explicit visual-clear must immediately hide border");
      assert.equal(stop.isVisible(), false, "explicit visual-clear must immediately hide stop");

      const clr1Dup = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-1", computer_use_visual_id: vid1,
      }, bridge.token);
      assert.deepEqual(clr1Dup.body, { ok: true, result: { ok: true, cleared: false } });

      // 5. Same run re-entry with NEW vid2 + stale clear for vid1 NEVER hides vid2!
      const reEnter = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click",
        args: { control_mode: "shared_hardware", display_id: "1", x: 40, y: 40 },
        session_owner: ownerA,
        run_id: "run-1",
        computer_use_visual_id: vid2,
      }, bridge.token);
      assert.equal(reEnter.body.result.ok, true);
      assert.equal(border.isVisible(), true);
      const staleClear = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-1", computer_use_visual_id: vid1,
      }, bridge.token);
      assert.deepEqual(staleClear.body, { ok: true, result: { ok: true, cleared: false } });
      assert.equal(border.isVisible(), true, "stale clear for old segment MUST NOT extinguish new segment vid2");

      // 6. Multi-session isolation & NOT an injection lock: Session B executes freely while Session A holds vid2
      const clickB = await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click",
        args: { control_mode: "shared_hardware", display_id: "1", x: 50, y: 50 },
        session_owner: ownerB,
        run_id: "run-b",
        computer_use_visual_id: vidB,
      }, bridge.token);
      assert.equal(clickB.body.result.ok, true, "visual hold must NEVER act as an injection lock");
      // Cross-owner clear attempt fails to match -> cleared: false, HUD stays lit
      const wrongOwnerClear = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-b", computer_use_visual_id: vidB,
      }, bridge.token);
      assert.deepEqual(wrongOwnerClear.body, { ok: true, result: { ok: true, cleared: false } });
      assert.equal(border.isVisible(), true);
      // Clear A's vid2 -> cleared: true, HUD stays lit because B's vidB is still held!
      const clrA2 = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-1", computer_use_visual_id: vid2,
      }, bridge.token);
      assert.deepEqual(clrA2.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), true, "clearing A must NOT hide B's active visual hold");

      // 7. Failed screenshot while B holds vidB MUST restore HUD for B (never lose other segment!)
      captureImpl = async () => ({ ok: false, errorCode: "capture_failed", error: "transient" });
      const failShotWithB = await postBridgeJson(bridge.url, "/exec", {
        command: "screenshot",
        args: { display_id: "1" },
        session_owner: ownerA,
        run_id: "run-fail",
        computer_use_visual_id: "11111111111111111111111111111111",
      }, bridge.token);
      assert.equal(failShotWithB.body.result.ok, false);
      assert.equal(border.isVisible(), true, "failed screenshot MUST restore remaining active visual hold vidB");

      // Clear B -> HUD hides immediately; failed screenshot with NO active hold must stay hidden (no stranding!)
      const clrB = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "run-b", computer_use_visual_id: vidB,
      }, bridge.token);
      assert.deepEqual(clrB.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), false);

      const failShotEmpty = await postBridgeJson(bridge.url, "/exec", {
        command: "screenshot",
        args: { display_id: "1" },
        session_owner: ownerA,
        run_id: "run-fail-2",
        computer_use_visual_id: "22222222222222222222222222222222",
      }, bridge.token);
      assert.equal(failShotEmpty.body.result.ok, false);
      assert.equal(border.isVisible(), false, "failed screenshot without prior hold must NOT strand HUD");

      // 8. Clear arriving BEFORE screenshot completes -> cleared: true, screenshot completion MUST NOT re-light HUD!
      const vidEarlyShot = "33333333333333333333333333333333";
      let releaseCap = null;
      captureImpl = (d) => new Promise((resolve) => {
        releaseCap = () => resolve({
          ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
        });
      });
      const earlyShotP = postBridgeJson(bridge.url, "/exec", {
        command: "screenshot",
        args: { display_id: "1" },
        session_owner: ownerA,
        run_id: "run-early-shot",
        computer_use_visual_id: vidEarlyShot,
      }, bridge.token);
      await sleep(20);
      assert.ok(releaseCap);
      const clrEarlyShot = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-early-shot", computer_use_visual_id: vidEarlyShot,
      }, bridge.token);
      assert.deepEqual(clrEarlyShot.body, { ok: true, result: { ok: true, cleared: true } });
      releaseCap();
      assert.equal((await earlyShotP).body.result.ok, true);
      assert.equal(border.isVisible(), false, "visual-clear arriving before screenshot reply must block late re-light");
      captureImpl = async (d) => ({
        ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
      });

      // 9. Clear arriving BEFORE in-flight input finishes -> MUST NOT hide active emergency stop while dragging;
      //    hides IMMEDIATELY once drag completes!
      const vidEarlyInput = "44444444444444444444444444444444";
      let releaseDrag = null;
      dragImpl = () => new Promise((resolve) => { releaseDrag = () => resolve({ ok: true, steps: 8 }); });
      const dragP = postBridgeJson(bridge.url, "/exec", {
        command: "mouse_drag",
        args: { control_mode: "shared_hardware", display_id: "1", from_x: 10, from_y: 10, to_x: 90, to_y: 90 },
        session_owner: ownerA,
        run_id: "run-early-input",
        computer_use_visual_id: vidEarlyInput,
      }, bridge.token);
      await sleep(20);
      assert.ok(releaseDrag);
      assert.equal(border.isVisible(), true);
      assert.equal(stop.isVisible(), true);
      const clrDuringDrag = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-early-input", computer_use_visual_id: vidEarlyInput,
      }, bridge.token);
      assert.deepEqual(clrDuringDrag.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), true, "visual-clear MUST NOT hide active HUD while input action is executing");
      assert.equal(stop.isVisible(), true, "visual-clear MUST NOT hide emergency stop while input action is executing");
      releaseDrag();
      assert.equal((await dragP).body.result.ok, true);
      assert.equal(border.isVisible(), false, "after pre-cleared input finishes, HUD must hide immediately");
      assert.equal(stop.isVisible(), false);
      dragImpl = async () => ({ ok: true, steps: 5 });

      // 10. Parallel independent scoped Direct-UI active -> visual-clear on shared segment MUST NOT hide scoped op HUD!
      const vidWithScoped = "55555555555555555555555555555555";
      await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move",
        args: { control_mode: "shared_hardware", display_id: "1", x: 60, y: 60 },
        session_owner: ownerA,
        run_id: "run-scoped",
        computer_use_visual_id: vidWithScoped,
      }, bridge.token);
      assert.equal(border.isVisible(), true);
      let releaseScoped = null;
      scopedImpl = () => new Promise((resolve) => {
        releaseScoped = () => resolve({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
      });
      const scopedTarget = {
        pid: 7701,
        window_title: "ParallelWin",
        window_identifier: "pw-1",
        ...(platform === "darwin" ? { window_number: 8801 } : { window_native_handle: 8801 }),
        allowed_element_identifiers: ["cb-p1"],
      };
      const bindP = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: scopedTarget });
      assert.equal(bindP.ok, true);
      const scopedP = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...scopedTarget, element_identifier: "cb-p1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bindP.session_frame_generation,
      }, { sessionOwner: ownerB, bindingId: bindP.binding_id, taskId: "scoped-vh-1" });
      await sleep(25);
      assert.ok(releaseScoped);
      const clrWhileScoped = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-scoped", computer_use_visual_id: vidWithScoped,
      }, bridge.token);
      assert.deepEqual(clrWhileScoped.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), true, "visual-clear MUST NOT hide parallel scoped Direct-UI HUD");
      assert.equal(stop.isVisible(), true, "visual-clear MUST NOT hide parallel scoped Direct-UI emergency stop");
      releaseScoped();
      assert.equal((await scopedP).ok, true);
      await sleep(80);
      assert.equal(border.isVisible(), false);

      // 11. Safety triggers clear visual hold & preserve human preempt_grace:
      //     (a) user_preempted during thinking gap -> drops border, keeps stop in place for preempt_grace, clears visual hold
      const vidPreempt = "66666666666666666666666666666666";
      await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click",
        args: { control_mode: "shared_hardware", display_id: "2", x: 50, y: 50 },
        session_owner: ownerA,
        run_id: "run-preempt",
        computer_use_visual_id: vidPreempt,
      }, bridge.token);
      assert.equal(border.isVisible(), true);
      assert.equal(stop.isVisible(), true);
      const stopBoundsAtPreempt = { ...stop.bounds };
      env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse", retryAfterMs: 1500 });
      assert.equal(border.isVisible(), false, "preemption during visual hold must drop border immediately");
      assert.equal(stop.isVisible(), true, "preemption during visual hold must preserve stop button in place");
      assert.deepEqual(stop.bounds, stopBoundsAtPreempt);
      assert.equal(env.ctrl.getHudObservationInternal().hud_mode, "preempt_grace");
      // Clear after preemption returns cleared: false and does NOT kill preempt_grace!
      const clrAfterPreempt = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "run-preempt", computer_use_visual_id: vidPreempt,
      }, bridge.token);
      assert.deepEqual(clrAfterPreempt.body, { ok: true, result: { ok: true, cleared: false } });
      assert.equal(stop.isVisible(), true);
      await sleep(160);
      assert.equal(stop.isVisible(), false);

      //     (b) Global cancel (disconnect), lock-screen, display-changed, listener_fault, disable all clear visual holds
      const triggers = [
        { name: "global_cancel", vid: "77777777777777777777777777777771", fn: async () => { await env.ctrl.cancelActiveInput("", "ws_disconnect"); } },
        { name: "lock_screen", vid: "77777777777777777777777777777772", fn: async () => { env.powerMonitor.emit("lock-screen"); } },
        { name: "display_changed", vid: "77777777777777777777777777777773", fn: async () => { env.screen.emit("display-metrics-changed"); } },
        { name: "listener_fault", vid: "77777777777777777777777777777774", fn: async () => { env.triggerBackendEvent({ event: "listener_fault", errorCode: "input_listener_unavailable" }); } },
        { name: "disable_revoke", vid: "77777777777777777777777777777775", fn: async () => { env.ctrl.setEnabled(false); } },
      ];
      for (const t of triggers) {
        env.ctrl.setEnabled(true);
        // Reset mock listener health & cooldown via direct exec after startMonitor
        await postBridgeJson(bridge.url, "/exec", {
          command: "screenshot",
          args: { display_id: "1" },
          session_owner: ownerA,
          run_id: `run-${t.name}`,
          computer_use_visual_id: t.vid,
        }, bridge.token);
        assert.equal(border.isVisible(), true, `${t.name}: expected visual hold active before trigger`);
        await t.fn();
        assert.equal(border.isVisible(), false, `${t.name}: must immediately drop visual border`);
        // Verify visual hold entry was cleared
        const clrT = await postBridgeJson(bridge.url, "/visual-clear", {
          session_owner: ownerA, run_id: `run-${t.name}`, computer_use_visual_id: t.vid,
        }, bridge.token);
        assert.deepEqual(clrT.body, { ok: true, result: { ok: true, cleared: false } }, `${t.name}: trigger must have cleared visual hold`);
        if (t.name === "listener_fault") {
          await sleep(160);
        }
      }
    } finally {
      env.ctrl.destroy();
    }

    // 12. Independent orphan fallback timer (NO polling; refreshed on new visual action, auto-reclaims if clear signal lost!)
    {
      const envOrphan = createTestEnv({
        platform,
        initialEnabled: true,
        hudAutoHideMs: 30,
        visualHoldOrphanTimeoutMs: 120,
      });
      const vidOrphan = "88888888888888888888888888888888";
      try {
        const r1 = await envOrphan.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 10, y: 10 }, {
          sessionOwner: ownerA, runId: "run-orphan", computerUseVisualId: vidOrphan,
        });
        assert.equal(r1.ok, true);
        const { border, stop } = envOrphan.winHarness.byKind();
        await sleep(80); // > hudAutoHideMs(30), < orphan(120)
        assert.equal(border.isVisible(), true, "must stay lit past hudAutoHideMs before orphan timeout");
        // Refresh orphan timer with another action in same segment
        const r2 = await envOrphan.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 12, y: 12 }, {
          sessionOwner: ownerA, runId: "run-orphan", computerUseVisualId: vidOrphan,
        });
        assert.equal(r2.ok, true);
        await sleep(80); // 160ms total since r1, 80ms since r2 -> STILL lit because r2 refreshed orphan timer!
        assert.equal(border.isVisible(), true, "new action in same segment must refresh orphan fallback timer");
        await sleep(80); // 160ms since r2 > 120ms orphan timeout -> reclaimed cleanly!
        assert.equal(border.isVisible(), false, "orphan fallback must reclaim lost visual hold");
        assert.equal(stop.isVisible(), false);
      } finally {
        envOrphan.ctrl.destroy();
      }
    }
  });
}

for (const platform of ["darwin", "win32"]) {
  test(`[${platform}] Multi-session cross-display visual clear & orphan reclaim follow remaining active display/label/stop without flicker or unsafe re-light`, async () => {
    let captureImpl = async (d) => ({
      ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
    });
    let dragImpl = async () => ({ ok: true, steps: 5 });
    let scopedImpl = async () => ({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });

    const env = createTestEnv({
      platform,
      initialEnabled: true,
      hudAutoHideMs: 45,
      preemptStopGraceMs: 120,
      screenshotComposeDelayMs: 5,
      multiSessionDirectUiEnabled: true,
      backendCustom: {
        captureDisplay: (d) => captureImpl(d),
        dragMouse: (...a) => dragImpl(...a),
        supportsConcurrentDirectUi: () => true,
        setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, latestSeq: 0 }),
        drainTakeoverSignals: async () => ({ ok: true, monitorGen: 1, nextSeq: 0, latestSeq: 0, overflowed: false, monitorGenMismatch: false, signals: [] }),
        setScopedCheckboxState: (...a) => scopedImpl(...a),
        cancelScopedDirectUi: async () => ({ ok: true, matched: true }),
      },
    });

    const ownerA = { account_id: "acct-a", conversation_id: "conv-a" };
    const ownerB = { account_id: "acct-b", conversation_id: "conv-b" };
    const bridge = await env.ctrl.startBridgeServer();
    assert.ok(bridge && bridge.url && bridge.token);

    try {
      // 1. Cross-display explicit clear: A on Display 1, B on Display 2 -> clear B -> HUD migrates back to Display 1 with A's label & stop!
      const vidA1 = "a1000000000000000000000000000001";
      const vidB1 = "b1000000000000000000000000000001";
      assert.equal((await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move", args: { control_mode: "shared_hardware", display_id: "1", x: 30, y: 30 },
        session_owner: ownerA, run_id: "r-a1", computer_use_visual_id: vidA1,
      }, bridge.token)).body.result.ok, true);
      assert.equal((await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click", args: { control_mode: "shared_hardware", display_id: "2", x: 40, y: 40 },
        session_owner: ownerB, run_id: "r-b1", computer_use_visual_id: vidB1,
      }, bridge.token)).body.result.ok, true);

      const { border, stop } = env.winHarness.byKind();
      assert.equal(border.bounds.x, -1920, "HUD border should be on Display 2 for B");
      assert.equal(stop.bounds.x, -1912, "HUD stop should be on Display 2 for B");

      const clrB1 = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "r-b1", computer_use_visual_id: vidB1,
      }, bridge.token);
      assert.deepEqual(clrB1.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.isVisible(), true);
      assert.equal(stop.isVisible(), true);
      assert.equal(border.bounds.x, 0, "clearing B on Display 2 MUST move border back to remaining active A on Display 1");
      assert.equal(stop.bounds.x, 8, "clearing B on Display 2 MUST move stop dock back to remaining active A on Display 1");
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_move", "HUD label/command must follow remaining A");

      // 2. Clearing non-active/older background Display 1 hold while newer Display 2 hold is active -> MUST NOT jump screen or flicker!
      const vidB2 = "b2000000000000000000000000000002";
      assert.equal((await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click", args: { control_mode: "shared_hardware", display_id: "2", x: 60, y: 60 },
        session_owner: ownerB, run_id: "r-b2", computer_use_visual_id: vidB2,
      }, bridge.token)).body.result.ok, true);
      assert.equal(border.bounds.x, -1920);
      const bShowBeforeBgClr = border.showInactiveCalls;
      const bHideBeforeBgClr = border.hideCalls;
      const clrA1 = await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "r-a1", computer_use_visual_id: vidA1,
      }, bridge.token);
      assert.deepEqual(clrA1.body, { ok: true, result: { ok: true, cleared: true } });
      assert.equal(border.bounds.x, -1920, "clearing background A must NOT jump away from active B on Display 2");
      assert.equal(stop.bounds.x, -1912);
      assert.equal(border.hideCalls, bHideBeforeBgClr);
      assert.equal(border.showInactiveCalls, bShowBeforeBgClr);
      await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "r-b2", computer_use_visual_id: vidB2,
      }, bridge.token);
      assert.equal(border.isVisible(), false);

      // 3. Same-display clear: A & B both on Display 1 -> clear B -> updates label to A with ZERO hide & ZERO redundant showInactive!
      const vidSameA = "a3000000000000000000000000000003";
      const vidSameB = "b3000000000000000000000000000003";
      await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_move", args: { control_mode: "shared_hardware", display_id: "1", x: 20, y: 20 },
        session_owner: ownerA, run_id: "r-sa", computer_use_visual_id: vidSameA,
      }, bridge.token);
      await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click", args: { control_mode: "shared_hardware", display_id: "1", x: 25, y: 25 },
        session_owner: ownerB, run_id: "r-sb", computer_use_visual_id: vidSameB,
      }, bridge.token);
      const hidesBeforeSame = border.hideCalls;
      const stopHidesBeforeSame = stop.hideCalls;
      const showsBeforeSame = border.showInactiveCalls;
      const stopShowsBeforeSame = stop.showInactiveCalls;
      await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "r-sb", computer_use_visual_id: vidSameB,
      }, bridge.token);
      assert.equal(border.isVisible(), true);
      assert.equal(border.bounds.x, 0);
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_move");
      assert.equal(border.hideCalls, hidesBeforeSame, "same-display clear must not hide border");
      assert.equal(stop.hideCalls, stopHidesBeforeSame, "same-display clear must not hide stop");
      assert.equal(border.showInactiveCalls, showsBeforeSame, "same-display clear must not redundantly call showInactive on border");
      assert.equal(stop.showInactiveCalls, stopShowsBeforeSame, "same-display clear must not redundantly call showInactive on stop");

      // 4. In-flight screenshot suppression: clearing B while screenshot is mid-capture MUST NOT re-light HUD mid-capture;
      //    once screenshot completes, HUD restores for remaining A on Display 1!
      const vidShotB = "b4000000000000000000000000000004";
      await postBridgeJson(bridge.url, "/exec", {
        command: "mouse_click", args: { control_mode: "shared_hardware", display_id: "2", x: 70, y: 70 },
        session_owner: ownerB, run_id: "r-shotb", computer_use_visual_id: vidShotB,
      }, bridge.token);
      assert.equal(border.bounds.x, -1920);
      let releaseCap = null;
      captureImpl = (d) => new Promise((resolve) => {
        releaseCap = () => resolve({
          ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
        });
      });
      const shotP = postBridgeJson(bridge.url, "/exec", {
        command: "screenshot", args: { display_id: "2" },
        session_owner: ownerB, run_id: "r-shotb", computer_use_visual_id: vidShotB,
      }, bridge.token);
      await sleep(20);
      assert.ok(releaseCap);
      assert.equal(border.isVisible(), false, "HUD must remain suppressed during captureDisplay");
      await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "r-shotb", computer_use_visual_id: vidShotB,
      }, bridge.token);
      assert.equal(border.isVisible(), false, "clear during screenshot suppression MUST NOT re-light HUD mid-capture");
      releaseCap();
      assert.equal((await shotP).body.result.ok, true);
      assert.equal(border.isVisible(), true, "after cleared B screenshot finishes, HUD must restore for remaining A");
      assert.equal(border.bounds.x, 0, "restored HUD must be on Display 1 for A");
      captureImpl = async (d) => ({
        ok: true, base64: "png", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height,
      });

      // 5. In-flight input on Display 2 cleared mid-drag while A holds Display 1:
      //    stays on Display 2 during drag (never moves active Stop), then migrates back to Display 1 on drag finish!
      const vidDragB = "b5000000000000000000000000000005";
      let releaseDrag = null;
      dragImpl = () => new Promise((resolve) => { releaseDrag = () => resolve({ ok: true, steps: 6 }); });
      const dragP = postBridgeJson(bridge.url, "/exec", {
        command: "mouse_drag", args: { control_mode: "shared_hardware", display_id: "2", from_x: 10, from_y: 10, to_x: 80, to_y: 80 },
        session_owner: ownerB, run_id: "r-dragb", computer_use_visual_id: vidDragB,
      }, bridge.token);
      await sleep(20);
      assert.ok(releaseDrag);
      assert.equal(border.bounds.x, -1920);
      await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerB, run_id: "r-dragb", computer_use_visual_id: vidDragB,
      }, bridge.token);
      assert.equal(border.bounds.x, -1920, "clearing B mid-drag MUST NOT relocate active drag HUD/Stop");
      assert.equal(stop.bounds.x, -1912);
      releaseDrag();
      assert.equal((await dragP).body.result.ok, true);
      assert.equal(border.isVisible(), true);
      assert.equal(border.bounds.x, 0, "once pre-cleared drag finishes, HUD must return to remaining active A on Display 1");
      assert.equal(stop.bounds.x, 8);
      dragImpl = async () => ({ ok: true, steps: 5 });

      // 6a. Cross-display scoped Direct-UI on Display 2 while A actively holds Display 1:
      //     strictly rejected by hud_cross_display_conflict and MUST NOT hide or relocate A's active HUD on Display 1!
      const scopedTargetD2 = {
        pid: 7702,
        window_title: "ScopedDisp2",
        window_identifier: "sd2-1",
        display_id: "2",
        ...(platform === "darwin" ? { window_number: 8802 } : { window_native_handle: 8802 }),
        allowed_element_identifiers: ["cb-d2"],
      };
      const bindD2 = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: scopedTargetD2 });
      assert.equal(bindD2.ok, true);
      const scopedConflictRes = await env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...scopedTargetD2, element_identifier: "cb-d2" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bindD2.session_frame_generation,
      }, { sessionOwner: ownerB, bindingId: bindD2.binding_id, taskId: "scoped-xd-conflict" });
      assert.equal(scopedConflictRes.ok, false);
      assert.equal(scopedConflictRes.errorCode, "hud_cross_display_conflict");
      assert.equal(border.isVisible(), true, "rejected cross-display scoped op MUST NOT hide A's active HUD");
      assert.equal(border.bounds.x, 0);

      // 6b. Same-display parallel scoped Direct-UI on Display 1 while A holds Display 1:
      //     runs cleanly; once scoped op finishes, HUD immediately restores A's label on Display 1!
      let releaseScoped = null;
      scopedImpl = () => new Promise((resolve) => {
        releaseScoped = () => resolve({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
      });
      const scopedTargetD1 = {
        pid: 7703,
        window_title: "ScopedDisp1",
        window_identifier: "sd1-1",
        display_id: "1",
        ...(platform === "darwin" ? { window_number: 8803 } : { window_native_handle: 8803 }),
        allowed_element_identifiers: ["cb-d1"],
      };
      const bindD1 = env.ctrl.bindTrustedDirectUiSession({ sessionOwner: ownerB, target: scopedTargetD1 });
      assert.equal(bindD1.ok, true);
      const scopedP = env.ctrl.executeScopedDirectUiCheckbox({
        target: { ...scopedTargetD1, element_identifier: "cb-d1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: bindD1.session_frame_generation,
      }, { sessionOwner: ownerB, bindingId: bindD1.binding_id, taskId: "scoped-xd-1" });
      await sleep(25);
      assert.ok(releaseScoped);
      assert.equal(border.isVisible(), true);
      assert.equal(border.bounds.x, 0);
      releaseScoped();
      assert.equal((await scopedP).ok, true);
      assert.equal(border.isVisible(), true);
      assert.equal(border.bounds.x, 0);
      assert.equal(stop.bounds.x, 8);
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_move", "after scoped op finishes, HUD must restore remaining A label");

      // Clean up A
      await postBridgeJson(bridge.url, "/visual-clear", {
        session_owner: ownerA, run_id: "r-sa", computer_use_visual_id: vidSameA,
      }, bridge.token);
      assert.equal(border.isVisible(), false);
    } finally {
      env.ctrl.destroy();
    }

    // 7. Cross-display orphan timeout reclaim: B on Display 2 expires while A on Display 1 still active -> follows A on Display 1!
    {
      const envOrphan = createTestEnv({
        platform,
        initialEnabled: true,
        hudAutoHideMs: 40,
        visualHoldOrphanTimeoutMs: 120,
      });
      const vidOrphA = "a6000000000000000000000000000006";
      const vidOrphB = "b6000000000000000000000000000006";
      try {
        // t=0: B acquires Display 2 (expires at t=120)
        assert.equal((await envOrphan.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 30, y: 30 }, {
          sessionOwner: ownerB, runId: "r-ob", computerUseVisualId: vidOrphB,
        })).ok, true);
        await sleep(50);
        // t=50: A acquires Display 1 (expires at t=170)
        assert.equal((await envOrphan.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 30, y: 30 }, {
          sessionOwner: ownerA, runId: "r-oa", computerUseVisualId: vidOrphA,
        })).ok, true);
        // t=55: Legacy mouse_click puts HUD onto Display 2 (without refreshing B's orphan timer!)
        assert.equal((await envOrphan.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 35, y: 35 })).ok, true);
        const { border, stop } = envOrphan.winHarness.byKind();
        assert.equal(border.bounds.x, -1920, "HUD should currently be on Display 2 before B expires");
        // Wait until t~140ms: B's orphan timer (120ms) has fired while A (170ms) is STILL alive!
        await sleep(85);
        assert.equal(border.isVisible(), true, "HUD must remain visible for still-active A after B orphan expires");
        assert.equal(border.bounds.x, 0, "after B orphan timeout on Display 2, HUD must follow remaining active A on Display 1");
        assert.equal(stop.bounds.x, 8);
        assert.equal(envOrphan.ctrl.getHudObservationInternal().delivered_command, "mouse_move");
        // Wait past A's orphan expiry -> hides cleanly!
        await sleep(80);
        assert.equal(border.isVisible(), false);
        assert.equal(stop.isVisible(), false);
      } finally {
        envOrphan.ctrl.destroy();
      }
    }
  });
}

for (const platform of ["darwin", "win32"]) {
  test(`[${platform}] Overlapping concurrent screenshots restore cleanly only at depth 0 without mid-capture re-light, wrong display, or stale revival`, async () => {
    const mkMeta = (tag) => ({
      sessionOwner: { account_id: "acct-ov", conversation_id: `conv-${tag}` },
      runId: `run-${tag}`,
      computerUseVisualId: tag.repeat(32),
    });

    async function runOverlapCase(mode) {
      const pendingCaps = [];
      const env = createTestEnv({
        platform,
        initialEnabled: true,
        screenshotComposeDelayMs: 0,
        hudAutoHideMs: 45,
        preemptStopGraceMs: 120,
        backendCustom: {
          captureDisplay: (d) => new Promise((resolve, reject) => {
            pendingCaps.push({
              display: d,
              resolveOk: () => resolve({
                ok: true,
                base64: "Zml4dHVyZQ==",
                display_id: d.display_id,
                logical_width: d.logical_width,
                logical_height: d.logical_height,
              }),
              resolveFail: () => resolve({ ok: false, errorCode: "capture_failed", error: "synthetic failure" }),
              rejectErr: () => reject(new Error("synthetic_capture_throw")),
            });
          }),
        },
      });
      const readHud = () => {
        const { border, stop } = env.winHarness.byKind();
        return {
          borderVisible: Boolean(border?.isVisible()),
          stopVisible: Boolean(stop?.isVisible()),
          borderX: border?.bounds?.x ?? null,
          stopX: stop?.bounds?.x ?? null,
          mode: env.ctrl.getHudObservationInternal().hud_mode,
        };
      };

      try {
        // Pre-establish segment A on Display 1 (x=0)
        const init = await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 12, y: 12 }, mkMeta("a"));
        assert.equal(init.ok, true);
        assert.deepEqual(readHud(), { borderVisible: true, stopVisible: true, borderX: 0, stopX: 8, mode: "active" });

        // Start overlapping screenshots: oldShot (A, disp1) then newShot (B, disp2)
        const oldShot = env.ctrl.execCommand("screenshot", { display_id: "1" }, mkMeta("a"));
        const newShot = env.ctrl.execCommand("screenshot", { display_id: "2" }, mkMeta("b"));
        for (let i = 0; i < 10 && pendingCaps.length < 2; i += 1) {
          await Promise.resolve();
        }
        assert.equal(pendingCaps.length, 2);
        // Both captures in-flight -> HUD strictly suppressed
        assert.equal(readHud().borderVisible, false);
        assert.equal(readHud().stopVisible, false);

        if (mode === "clear-b-before-b") {
          assert.equal(env.ctrl.clearVisualHold(mkMeta("b")).cleared, true);
        }
        if (mode === "clear-both") {
          assert.equal(env.ctrl.clearVisualHold(mkMeta("a")).cleared, true);
          assert.equal(env.ctrl.clearVisualHold(mkMeta("b")).cleared, true);
        }

        // Resolve/reject newShot (B) FIRST while oldShot (A) is still in-flight!
        if (mode === "fail-b") {
          pendingCaps[1].resolveFail();
        } else if (mode === "throw-b") {
          pendingCaps[1].rejectErr();
        } else {
          pendingCaps[1].resolveOk();
        }
        if (mode === "throw-b") {
          await assert.rejects(newShot, /synthetic_capture_throw/);
        } else {
          const rNew = await newShot;
          assert.equal(rNew.ok, mode !== "fail-b");
        }

        // CRITICAL: While oldShot is STILL capturing, HUD MUST NOT re-light mid-capture!
        const midState = readHud();
        assert.equal(midState.borderVisible, false, `${mode}: HUD border must stay hidden while other screenshot is still capturing`);
        assert.equal(midState.stopVisible, false, `${mode}: HUD stop must stay hidden while other screenshot is still capturing`);

        if (mode === "post-clear-b") {
          assert.equal(env.ctrl.clearVisualHold(mkMeta("b")).cleared, true);
        } else if (mode === "preempt") {
          env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 60 });
        } else if (mode === "revoke") {
          env.ctrl.setEnabled(false);
        } else if (mode === "global-cancel") {
          await env.ctrl.cancelActiveInput("", "ws_disconnect");
        } else if (mode === "display-changed") {
          env.screen.emit("display-metrics-changed");
        } else if (mode === "listener-fault") {
          env.triggerBackendEvent({ event: "listener_fault", errorCode: "input_listener_unavailable" });
        } else if (mode === "lock-screen") {
          env.powerMonitor.emit("lock-screen");
        } else if (mode === "new-action-and-preempt-grace") {
          // A newer real input starts & finishes on Display 2, then user preempts into preempt_grace before oldShot returns!
          const actRes = await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 30, y: 30 });
          assert.equal(actRes.ok, true);
          assert.equal(readHud().borderVisible, true);
          assert.equal(readHud().borderX, -1920);
          env.triggerBackendEvent({ event: "user_preempted", preemptKind: "mouse_move", retryAfterMs: 60 });
          assert.equal(readHud().mode, "preempt_grace");
          assert.equal(readHud().stopVisible, true);
        }

        // Now finish oldShot (A)
        if (mode === "throw-a") {
          pendingCaps[0].rejectErr();
          await assert.rejects(oldShot, /synthetic_capture_throw/);
        } else if (mode === "revoke") {
          pendingCaps[0].resolveOk();
          const rOld = await oldShot;
          assert.equal(rOld.ok, false, "revoked screenshot must NOT return pixels after setEnabled(false)");
          assert.equal(rOld.errorCode, "computer_use_not_enabled");
          assert.equal(rOld.base64, undefined);
        } else {
          pendingCaps[0].resolveOk();
          const rOld = await oldShot;
          assert.equal(rOld.ok, true);
        }

        return readHud();
      } finally {
        env.ctrl.destroy();
      }
    }

    // 1. Both succeed -> restores latest valid op (B on Display 2)
    assert.deepEqual(await runOverlapCase("both-ok"), { borderVisible: true, stopVisible: true, borderX: -1920, stopX: -1912, mode: "active" });
    // 2. B fails or throws -> restores remaining valid A on Display 1
    assert.deepEqual(await runOverlapCase("fail-b"), { borderVisible: true, stopVisible: true, borderX: 0, stopX: 8, mode: "active" });
    assert.deepEqual(await runOverlapCase("throw-b"), { borderVisible: true, stopVisible: true, borderX: 0, stopX: 8, mode: "active" });
    // 3. B succeeds, then A throws -> restores B on Display 2
    assert.deepEqual(await runOverlapCase("throw-a"), { borderVisible: true, stopVisible: true, borderX: -1920, stopX: -1912, mode: "active" });
    // 4. B cleared before or after B returns -> restores remaining A on Display 1
    assert.deepEqual(await runOverlapCase("clear-b-before-b"), { borderVisible: true, stopVisible: true, borderX: 0, stopX: 8, mode: "active" });
    assert.deepEqual(await runOverlapCase("post-clear-b"), { borderVisible: true, stopVisible: true, borderX: 0, stopX: 8, mode: "active" });
    // 5. Both cleared -> stays hidden (never revives cleared segments)
    assert.equal((await runOverlapCase("clear-both")).borderVisible, false);
    // 6. Mid-overlap preemption / revoke / global cancel / display change / listener fault / lock screen -> stays hidden
    for (const badMode of ["preempt", "revoke", "global-cancel", "display-changed", "listener-fault", "lock-screen"]) {
      const after = await runOverlapCase(badMode);
      assert.equal(after.borderVisible, false, `${badMode}: late screenshot must NEVER revive border`);
      assert.equal(after.stopVisible, false, `${badMode}: late screenshot must NEVER revive stop`);
    }
    // 7. New action + preempt_grace -> late oldShot must NOT overwrite or steal emergency stop grace!
    const graceAfter = await runOverlapCase("new-action-and-preempt-grace");
    assert.equal(graceAfter.borderVisible, false);
    assert.equal(graceAfter.stopVisible, true);
    assert.equal(graceAfter.mode, "preempt_grace");

    // 8. Legacy (no visualHold) overlapping screenshots: stay hidden mid-capture, restore latest display at depth 0, and auto-hide!
    {
      const caps = [];
      const envLegacy = createTestEnv({
        platform,
        initialEnabled: true,
        screenshotComposeDelayMs: 0,
        hudAutoHideMs: 45,
        backendCustom: {
          captureDisplay: (d) => new Promise((resolve) => {
            caps.push(() => resolve({ ok: true, base64: "legacy", display_id: d.display_id, logical_width: d.logical_width, logical_height: d.logical_height }));
          }),
        },
      });
      try {
        const s1 = envLegacy.ctrl.execCommand("screenshot", { display_id: "1" });
        const s2 = envLegacy.ctrl.execCommand("screenshot", { display_id: "2" });
        for (let i = 0; i < 10 && caps.length < 2; i += 1) {
          await Promise.resolve();
        }
        assert.equal(caps.length, 2);
        caps[1]();
        await s2;
        const { border, stop } = envLegacy.winHarness.byKind();
        assert.equal(Boolean(border?.isVisible()), false, "legacy overlap must stay hidden while s1 is still capturing");
        caps[0]();
        await s1;
        const afterWin = envLegacy.winHarness.byKind();
        assert.equal(afterWin.border.isVisible(), true);
        assert.equal(afterWin.stop.isVisible(), true);
        assert.equal(afterWin.border.bounds.x, -1920, "legacy overlap should display latest valid screenshot display");
        await sleep(75);
        assert.equal(afterWin.border.isVisible(), false, "legacy screenshot must still auto-hide after hudAutoHideMs");
        assert.equal(afterWin.stop.isVisible(), false);
      } finally {
        envLegacy.ctrl.destroy();
      }
    }
  });

  test(`[${platform}] screen_info with valid active segment renews orphan timer in-place without changing order, display, label, or lighting HUD`, async () => {
    const env = createTestEnv({
      platform,
      initialEnabled: true,
      hudAutoHideMs: 35,
      visualHoldOrphanTimeoutMs: 120,
    });
    const metaA = {
      sessionOwner: { account_id: "acct-si", conversation_id: "conv-a" },
      runId: "run-si-a",
      computerUseVisualId: "a9000000000000000000000000000009",
    };
    const metaB = {
      sessionOwner: { account_id: "acct-si", conversation_id: "conv-b" },
      runId: "run-si-b",
      computerUseVisualId: "b9000000000000000000000000000009",
    };
    const metaCold = {
      sessionOwner: { account_id: "acct-si", conversation_id: "conv-cold" },
      runId: "run-si-cold",
      computerUseVisualId: "c9000000000000000000000000000009",
    };

    try {
      // 1. Cold screen_info with valid visualHold MUST NOT open hold or light HUD!
      const coldRes = await env.ctrl.execCommand("screen_info", {}, metaCold);
      assert.equal(coldRes.ok, true);
      assert.equal(env.winHarness.instances.length, 0, "cold screen_info must not create or light HUD");

      // 2. Establish A on Display 1 (mouse_move), then B on Display 2 (mouse_click)
      assert.equal((await env.ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", display_id: "1", x: 20, y: 20 }, metaA)).ok, true);
      assert.equal((await env.ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", display_id: "2", x: 30, y: 30 }, metaB)).ok, true);
      const { border, stop } = env.winHarness.byKind();
      assert.equal(border.isVisible(), true);
      assert.equal(border.bounds.x, -1920, "HUD should be on Display 2 for newer B");
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_click");

      // 3. At t=75ms (< 120ms): screen_info for older A renews ONLY A's orphan timer in-place!
      //    Must NOT switch screen to Display 1, NOT change label/command, NOT call showInactive/hide!
      await sleep(75);
      const borderShowsBefore = border.showInactiveCalls;
      const stopShowsBefore = stop.showInactiveCalls;
      const borderHidesBefore = border.hideCalls;
      const siRes = await env.ctrl.execCommand("screen_info", {}, metaA);
      assert.equal(siRes.ok, true);
      assert.equal(border.bounds.x, -1920, "screen_info for A must NOT steal screen from B");
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_click", "screen_info for A must NOT overwrite B's HUD label/command");
      assert.equal(border.showInactiveCalls, borderShowsBefore);
      assert.equal(stop.showInactiveCalls, stopShowsBefore);
      assert.equal(border.hideCalls, borderHidesBefore);

      // 4. At t~145ms (> B's 120ms orphan expiry, < A's renewed 75+120=195ms expiry):
      //    B expires naturally, and A is STILL alive thanks to screen_info in-place renewal -> HUD cleanly moves to A on Display 1!
      await sleep(70);
      assert.equal(border.isVisible(), true, "A must still be alive past original 120ms after screen_info renewed its orphan timer");
      assert.equal(border.bounds.x, 0, "after B expires, renewed A must take over on Display 1");
      assert.equal(stop.bounds.x, 8);
      assert.equal(env.ctrl.getHudObservationInternal().delivered_command, "mouse_move", "A's original command/label must be intact");

      // 5. Clear A, then send screen_info with cleared A -> must NOT revive A or light HUD!
      assert.equal(env.ctrl.clearVisualHold(metaA).cleared, true);
      assert.equal(border.isVisible(), false);
      const siCleared = await env.ctrl.execCommand("screen_info", {}, metaA);
      assert.equal(siCleared.ok, true);
      assert.equal(border.isVisible(), false, "screen_info with cleared segment must NOT revive HUD");
      assert.equal(stop.isVisible(), false);
    } finally {
      env.ctrl.destroy();
    }
  });
}
