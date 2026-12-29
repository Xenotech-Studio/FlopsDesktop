"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

const proto = require("../main/computerUseProtocol");
const { createMacosComputerUseBackend } = require("../main/computerUseMacos");
const { createWindowsComputerUseBackend } = require("../main/computerUseWindows");
const { createComputerUseController } = require("../main/computerUse");

const root = path.resolve(__dirname, "..");

function makeFakeScreen({ scaleFactor = 2, dipScale = 1 } = {}) {
  const displays = [
    {
      id: 1001,
      label: "Built-in Retina Display",
      bounds: { x: 0, y: 0, width: 1512, height: 982 },
      workArea: { x: 0, y: 25, width: 1512, height: 957 },
      scaleFactor,
    },
    {
      id: 2002,
      label: "External 4K",
      bounds: { x: 1512, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1512, y: 25, width: 1920, height: 1055 },
      scaleFactor: 1.5,
    },
  ];
  return {
    getPrimaryDisplay: () => displays[0],
    getAllDisplays: () => displays,
    dipToScreenPoint: ({ x, y }) => ({ x: Math.round(x * dipScale), y: Math.round(y * dipScale) }),
  };
}

function httpJson(url, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method,
        headers,
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => { raw += chunk; });
        res.on("end", () => {
          resolve({ status: res.statusCode, body: JSON.parse(raw || "{}") });
        });
      },
    );
    req.on("error", reject);
    if (body != null) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

test("computerUseProtocol normalizes modifiers, keycodes, coordinates, scroll, and text across macOS and Windows", () => {
  const macMod = proto.normalizeModifiers(["primary", "shift"], "darwin");
  assert.equal(macMod.ok, true);
  assert.deepEqual(macMod.modifiers, ["cmd", "shift"]);
  assert.equal(macMod.mask, proto.MOD_SUPER | proto.MOD_SHIFT);

  const winMod = proto.normalizeModifiers(["primary", "alt"], "win32");
  assert.equal(winMod.ok, true);
  assert.deepEqual(winMod.modifiers, ["ctrl", "alt"]);
  assert.equal(winMod.mask, proto.MOD_CTRL | proto.MOD_ALT);

  assert.equal(proto.normalizeModifiers(["bogus"], "darwin").ok, false);

  assert.equal(proto.resolveKeyCode("Enter", "darwin").keyCode, 0x24);
  assert.equal(proto.resolveKeyCode("Enter", "win32").keyCode, 0x0d);
  assert.equal(proto.resolveKeyCode("a", "darwin").keyCode, 0x00);
  assert.equal(proto.resolveKeyCode("a", "win32").keyCode, 0x41);
  assert.equal(proto.resolveKeyCode("nonexistent_key", "darwin").ok, false);

  const screen = makeFakeScreen({ scaleFactor: 2, dipScale: 1.5 });
  const ptMac = proto.resolveDisplayPoint({ screenApi: screen, displayId: "2002", x: 100, y: 200, platform: "darwin" });
  assert.equal(ptMac.ok, true);
  assert.equal(ptMac.globalLogicalX, 1612);
  assert.equal(ptMac.globalLogicalY, 200);

  const ptWin = proto.resolveDisplayPoint({ screenApi: screen, displayId: "1001", x: 100, y: 200, platform: "win32" });
  assert.equal(ptWin.ok, true);
  assert.equal(ptWin.globalPhysicalX, 150);
  assert.equal(ptWin.globalPhysicalY, 300);

  const oob = proto.resolveDisplayPoint({ screenApi: screen, displayId: "1001", x: 2000, y: 50, platform: "darwin" });
  assert.equal(oob.ok, false);
  assert.equal(oob.errorCode, "coordinates_out_of_bounds");

  assert.equal(proto.normalizeScrollDeltas(0, 0).ok, false);
  const clamped = proto.normalizeScrollDeltas(99999, -99999);
  assert.equal(clamped.ok, true);
  assert.equal(clamped.deltaX, proto.MAX_SCROLL_DELTA);
  assert.equal(clamped.deltaY, -proto.MAX_SCROLL_DELTA);

  assert.equal(proto.normalizeTypeText("").ok, false);
  assert.equal(proto.normalizeTypeText("x".repeat(proto.MAX_TYPE_TEXT_LENGTH + 1)).errorCode, "text_too_long");
  assert.equal(proto.normalizeTypeText("你好 Flops").ok, true);
});

test("macOS backend enforces read-only TCC preflight before capture and input", async () => {
  let accessibilityGranted = false;
  let screenRecordingGranted = false;
  const addonCalls = [];

  const backend = createMacosComputerUseBackend({
    desktopCapturer: {
      async getSources() {
        addonCalls.push("capture");
        return [{
          display_id: "1001",
          thumbnail: {
            isEmpty: () => false,
            getSize: () => ({ width: 1512, height: 982 }),
            toPNG: () => Buffer.from("fake-png"),
          },
        }];
      },
    },
    systemPreferences: {
      isTrustedAccessibilityClient: (prompt) => {
        assert.equal(prompt, false);
        return accessibilityGranted;
      },
      getMediaAccessStatus: () => (screenRecordingGranted ? "granted" : "denied"),
    },
    loadAddon: () => ({
      abiVersion: 2,
      setEventCallback: () => ({ ok: true }),
      getStatus: () => ({
        ok: true,
        abiVersion: 2,
        pid: 123,
        processPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        responsiblePid: 123,
        responsiblePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        accessibilityGranted,
        screenRecordingGranted,
        listenAccessGranted: accessibilityGranted,
        monitorRunning: true,
        listenerHealthy: true,
        faultListenerLost: false,
        cursorX: 42,
        cursorY: 84,
      }),
      startMonitor: async () => ({ ok: true, listenerHealthy: true, faultListenerLost: false }),
      stopMonitor: async () => ({ ok: true }),
      moveMouse: (x, y) => { addonCalls.push(["move", x, y]); return { ok: true, x, y }; },
      clickMouse: (...a) => { addonCalls.push(["click", ...a]); return { ok: true }; },
      scrollMouse: (...a) => { addonCalls.push(["scroll", ...a]); return { ok: true }; },
      typeText: (t) => { addonCalls.push(["type", t]); return { ok: true }; },
      pressKey: (...a) => { addonCalls.push(["press", ...a]); return { ok: true }; },
    }),
  });

  const display = proto.collectDisplays(makeFakeScreen()).displays[0];
  const deniedCap = await backend.captureDisplay(display);
  assert.equal(deniedCap.ok, false);
  assert.equal(deniedCap.errorCode, "screen_recording_denied");
  assert.equal(addonCalls.length, 0, "must not call desktopCapturer when screenRecording is denied");

  const deniedMove = backend.moveMouse({ globalLogicalX: 10, globalLogicalY: 20 });
  assert.equal(deniedMove.ok, false);
  assert.equal(deniedMove.errorCode, "accessibility_denied");
  assert.equal(addonCalls.length, 0);

  accessibilityGranted = true;
  screenRecordingGranted = true;

  const okCap = await backend.captureDisplay(display);
  assert.equal(okCap.ok, true);
  assert.equal(okCap.logical_width, 1512);
  assert.equal(okCap.base64, Buffer.from("fake-png").toString("base64"));

  assert.equal(backend.moveMouse({ globalLogicalX: 10, globalLogicalY: 20 }).ok, true);
  assert.deepEqual(addonCalls[1], ["move", 10, 20]);
});

test("Windows backend fails explicitly when helper is missing and forwards physical coords + UTF-8 base64 when present", async () => {
  const missingBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => false },
  });
  const missingStatus = missingBackend.getStatus();
  assert.equal(missingStatus.nativeAvailable, false);
  assert.equal(missingStatus.nativeErrorCode, "native_helper_missing");
  assert.equal(missingBackend.moveMouse({ globalPhysicalX: 10, globalPhysicalY: 20 }).errorCode, "native_helper_missing");

  const invocations = [];
  let desktopAccessible = true;
  const winBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    desktopCapturer: {
      async getSources() {
        return [{
          display_id: "1001",
          thumbnail: {
            isEmpty: () => false,
            getSize: () => ({ width: 1512, height: 982 }),
            toPNG: () => Buffer.from("win-png"),
          },
        }];
      },
    },
    runHelper: (_exe, args) => {
      invocations.push(args);
      if (args[0] === "status") {
        return JSON.stringify({
          ok: true,
          platform: "win32",
          pid: 555,
          sessionId: 1,
          elevated: false,
          inputDesktopAccessible: desktopAccessible,
          cursorX: 100,
          cursorY: 200,
          virtualLeft: 0,
          virtualTop: 0,
          virtualWidth: 3840,
          virtualHeight: 2160,
        });
      }
      return JSON.stringify({ ok: true });
    },
  });

  const status = winBackend.getStatus();
  assert.equal(status.nativeAvailable, true);
  assert.equal(status.elevated, false);
  assert.equal(status.foregroundElevated, null);
  assert.equal(status.inputDesktopAccessible, true);
  assert.match(status.uipiNotice, /UIPI/);

  assert.equal(winBackend.typeText("中文测试").ok, true);
  const typeCall = invocations.find((a) => a[0] === "type-b64");
  assert.ok(typeCall);
  assert.equal(Buffer.from(typeCall[1], "base64").toString("utf8"), "中文测试");

  // UIPI elevated target error returned via non-zero exit stdout JSON is preserved
  const uipiBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    runHelper: (_exe, args) => {
      if (args[0] === "status") {
        return JSON.stringify({
          ok: true,
          platform: "win32",
          pid: 555,
          sessionId: 1,
          elevated: false,
          foregroundElevated: true,
          inputDesktopAccessible: true,
        });
      }
      const err = new Error("Command failed");
      err.stdout = JSON.stringify({
        ok: false,
        errorCode: "uipi_elevated_target",
        error: "Foreground window is elevated (High Integrity); Windows UIPI blocks keyboard input from a non-elevated process.",
      });
      throw err;
    },
  });
  assert.equal(uipiBackend.getStatus().foregroundElevated, true);
  const uipiErr = uipiBackend.typeText("blocked");
  assert.equal(uipiErr.ok, false);
  assert.equal(uipiErr.errorCode, "uipi_elevated_target");

  desktopAccessible = false;
  const display = proto.collectDisplays(makeFakeScreen()).displays[0];
  const lockedCap = await winBackend.captureDisplay(display);
  assert.equal(lockedCap.ok, false);
  assert.equal(lockedCap.errorCode, "input_desktop_unavailable");
});

test("ComputerUseController enforces opt-in gate, token auth, visible HUD activity, and emergency stop", async () => {
  let storedEnabled = false;
  const activities = [];
  const stateChanges = [];
  const hudActions = [];

  class FakeHudWindow {
    constructor(opts) {
      this.options = opts;
      this._destroyed = false;
      this.visible = false;
      this._finishLoadListeners = [];
      this.webContents = {
        isDestroyed: () => this._destroyed,
        once: (ev, fn) => {
          if (ev === "did-finish-load") this._finishLoadListeners.push(fn);
        },
        send: (ch, payload) => {
          if (ch === "computer-use:hud:update") hudActions.push(payload.label);
        },
      };
    }
    isDestroyed() { return this._destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    loadFile() {
      for (const fn of this._finishLoadListeners.splice(0)) fn();
    }
    on() {}
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this._destroyed = true; this.visible = false; }
  }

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

  const controller = createComputerUseController({
    BrowserWindow: FakeHudWindow,
    screen: makeFakeScreen(),
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: storedEnabled }),
      writeWindowCloseSetting: (patch) => {
        if (Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
          storedEnabled = Boolean(patch.computerUseEnabled);
        }
      },
    },
    getMainWindow: () => fakeMainWindow,
    platform: "darwin",
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: true,
        faultListenerLost: false,
      }),
      captureDisplay: async (d) => ({
        ok: true,
        base64: Buffer.from("png").toString("base64"),
        display_id: d.display_id,
        logical_width: d.logical_width,
        logical_height: d.logical_height,
      }),
      moveMouse: () => ({ ok: true }),
      clickMouse: () => ({ ok: true }),
      scrollMouse: () => ({ ok: true }),
      typeText: () => ({ ok: true }),
      pressKey: () => ({ ok: true }),
    },
  });

  const info = await controller.startBridgeServer();
  assert.ok(info && info.url && info.token);

  try {
    // 1. Health endpoint works without auth
    const health = await httpJson(`${info.url}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.equal(health.body.enabled, false);

    // 2. Missing/invalid token is rejected with 403
    const forbidden = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": "wrong" },
      body: { command: "screen_info", args: {} },
    });
    assert.equal(forbidden.status, 403);

    // 3. Read-only screen_info works when disabled, but screenshot/input are blocked by opt-in gate
    const screenInfo = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { command: "screen_info", args: {} },
    });
    assert.equal(screenInfo.status, 200);
    assert.equal(screenInfo.body.result.enabled, false);
    assert.equal(screenInfo.body.result.displays.length, 2);

    const blockedShot = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { command: "screenshot", args: {} },
    });
    assert.equal(blockedShot.body.result.ok, false);
    assert.equal(blockedShot.body.result.errorCode, "computer_use_not_enabled");
    assert.equal(activities.length, 0, "must not record/show activity when disabled");

    // 4. Enable opt-in -> click executes, HUD + activity fire
    controller.setEnabled(true);
    const okClick = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { command: "mouse_click", args: { x: 120, y: 240, button: "left", click_count: 2 } },
    });
    assert.equal(okClick.body.result.ok, true);
    assert.equal(okClick.body.result.click_count, 2);
    assert.equal(activities.length, 1);
    assert.match(activities[0].label, /双击/);
    assert.ok(hudActions.length >= 1);

    // 5. Emergency stop disables immediately
    controller.setEnabled(false);
    assert.equal(storedEnabled, false);
    const blockedAfterStop = await controller.execCommand("type", { text: "hello" });
    assert.equal(blockedAfterStop.ok, false);
    assert.equal(blockedAfterStop.errorCode, "computer_use_not_enabled");
    assert.ok(stateChanges.length >= 2);
  } finally {
    controller.destroy();
  }
});

test("Unsupported platforms (linux) degrade cleanly and desktop wiring preserves existing features", async () => {
  const linuxCtrl = createComputerUseController({ platform: "linux" });
  assert.equal(await linuxCtrl.startBridgeServer(), null);
  const res = await linuxCtrl.execCommand("screen_info", {});
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, "unsupported_platform");

  const preloadSrc = fs.readFileSync(path.join(root, "bridge/preload.js"), "utf8");
  const settingsSrc = fs.readFileSync(path.join(root, "src/components/SettingsTab.jsx"), "utf8");
  const mainSrc = fs.readFileSync(path.join(root, "main.js"), "utf8");
  const pkgSrc = fs.readFileSync(path.join(root, "package.json"), "utf8");
  const gitignoreSrc = fs.readFileSync(path.join(root, ".gitignore"), "utf8");

  assert.match(preloadSrc, /computerUse:\s*\{/);
  assert.match(preloadSrc, /computer-use:set-enabled/);
  assert.match(settingsSrc, /<ComputerUseSettings coreApi=\{coreApi\} \/>/);
  assert.match(mainSrc, /createComputerUseController/);
  assert.match(mainSrc, /computerUse\?\.destroy\(\)/);
  assert.match(pkgSrc, /native\/computer-use\/bin\/\*\*\/\*\.node/);
  assert.match(pkgSrc, /computer-use\.exe/);
  assert.match(gitignoreSrc, /native\/computer-use\/bin\//);
});

test("Shared control enforces fail-closed listener gate, cooldown, frame_generation, foreground_pid, drag, AI cursor overlay, and POST /cancel even for v1 callers", async () => {
  const { EventEmitter } = require("node:events");
  let storedEnabled = true;
  let listenerHealthy = true;
  let faultListenerLost = false;
  let cooldownRemainingMs = 0;
  let controlEpoch = 1;
  let foregroundWindow = { pid: 1111, app_name: "SafeSandbox", title: "Test" };
  let releasedCalls = 0;
  let cancelCalls = 0;
  let dragCalls = [];
  const cursorEvents = [];
  const hudEvents = [];

  class FakeOverlayWindow {
    constructor(opts) {
      this.options = opts;
      this._destroyed = false;
      this.visible = false;
      this.ignoreMouseEvents = false;
      this._finish = [];
      this.webContents = {
        isDestroyed: () => this._destroyed,
        once: (ev, fn) => { if (ev === "did-finish-load") this._finish.push(fn); },
        send: (ch, payload) => {
          if (ch === "computer-use:cursor:update") cursorEvents.push(payload);
          if (ch === "computer-use:hud:update") hudEvents.push(payload);
        },
      };
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents(flag) { this.ignoreMouseEvents = Boolean(flag); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds() {}
    loadFile() { for (const fn of this._finish.splice(0)) fn(); }
    on() {}
    showInactive() { this.visible = true; }
    hide() { this.visible = false; }
    destroy() { this._destroyed = true; this.visible = false; }
  }

  const fakeScreen = Object.assign(new EventEmitter(), makeFakeScreen());
  const controller = createComputerUseController({
    BrowserWindow: FakeOverlayWindow,
    screen: fakeScreen,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: storedEnabled }),
      writeWindowCloseSetting: (patch) => {
        if (Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
          storedEnabled = Boolean(patch.computerUseEnabled);
        }
      },
    },
    platform: "darwin",
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy,
        faultListenerLost,
        cooldownRemainingMs,
        controlEpoch,
        foregroundWindow,
      }),
      startMonitor: () => (listenerHealthy ? { ok: true, listenerHealthy: true } : { ok: false, errorCode: "input_listener_unavailable" }),
      stopMonitor: () => ({ ok: true }),
      getForegroundWindow: () => foregroundWindow,
      cancelActive: () => { cancelCalls += 1; return { ok: true, releasedInputs: ["mouse:left"] }; },
      emergencyRelease: () => { releasedCalls += 1; return { ok: true, releasedInputs: ["modifier:cmd"] }; },
      captureDisplay: async (d) => ({
        ok: true,
        base64: Buffer.from("png").toString("base64"),
        display_id: d.display_id,
        logical_width: d.logical_width,
        logical_height: d.logical_height,
      }),
      moveMouse: () => ({ ok: true }),
      clickMouse: (_pt, opts) => ({ ok: true, cursorRestored: Boolean(opts.restoreCursor) }),
      dragMouse: (from, to, opts) => {
        dragCalls.push({ from, to, opts });
        return { ok: true, steps: 20 };
      },
      scrollMouse: () => ({ ok: true }),
      typeText: () => ({ ok: true }),
      pressKey: () => ({ ok: true }),
    },
  });

  const info = await controller.startBridgeServer();
  try {
    // 1. Screenshot returns frame_generation + display_topology_hash + foreground_window and hides AI cursor
    const shot = await controller.execCommand("screenshot", {});
    assert.equal(shot.ok, true);
    assert.ok(typeof shot.frame_generation === "string" && shot.frame_generation.includes(":"));
    assert.ok(typeof shot.display_topology_hash === "string" && shot.display_topology_hash.length === 12);
    assert.equal(shot.foreground_window.pid, 1111);

    // 2. Drag succeeds with valid expected_frame_generation and renders AI drag cursor overlay
    const dragOk = await controller.execCommand("mouse_drag", {
      from_x: 100,
      from_y: 100,
      to_x: 300,
      to_y: 250,
      duration_ms: 350,
      expected_frame_generation: shot.frame_generation,
      expected_foreground_pid: 1111,
    });
    assert.equal(dragOk.ok, true);
    assert.equal(dragCalls.length, 1);
    assert.ok(cursorEvents.some((e) => e.visible === true && e.drag && e.drag.fromX === 100));

    // 3. Stale frame_generation is rejected after display topology event
    fakeScreen.emit("display-metrics-changed");
    const staleClick = await controller.execCommand("mouse_click", {
      x: 50,
      y: 50,
      expected_frame_generation: shot.frame_generation,
    });
    assert.equal(staleClick.ok, false);
    assert.equal(staleClick.errorCode, "stale_frame_generation");

    // 4. Foreground PID mismatch blocks typing into wrong window
    foregroundWindow = { pid: 9999, app_name: "Terminal", title: "zsh" };
    const wrongFg = await controller.execCommand("type", {
      text: "rm -rf",
      expected_foreground_pid: 1111,
    });
    assert.equal(wrongFg.ok, false);
    assert.equal(wrongFg.errorCode, "foreground_window_changed");

    // 5. Old v1 callers (omitting expected_frame_generation) STILL cannot bypass cooldown or listener fault!
    cooldownRemainingMs = 1200;
    const v1DuringCooldown = await controller.execCommand("mouse_click", { x: 10, y: 10 });
    assert.equal(v1DuringCooldown.ok, false);
    assert.equal(v1DuringCooldown.errorCode, "user_cooldown_active");
    assert.equal(v1DuringCooldown.retry_after_ms, 1200);
    cooldownRemainingMs = 0;

    listenerHealthy = false;
    faultListenerLost = true;
    const v1DuringFault = await controller.execCommand("type", { text: "hello" });
    assert.equal(v1DuringFault.ok, false);
    assert.equal(v1DuringFault.errorCode, "input_listener_unavailable");
    assert.equal(controller.getStateSnapshot().control_state, "fault_listener_lost");

    listenerHealthy = true;
    faultListenerLost = false;

    // 6. POST /cancel for an UNRELATED idle task_id MUST NOT bump frame_generation or call backend.cancelActive
    const genBeforeUnrelatedCancel = controller.getFrameGeneration();
    const unrelatedCancelRes = await httpJson(`${info.url}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { task_id: "unrelated-git-query-99", reason: "cancel_tool" },
    });
    assert.equal(unrelatedCancelRes.status, 200);
    assert.equal(unrelatedCancelRes.body.result.matched, false);
    assert.equal(unrelatedCancelRes.body.result.recorded_pre_cancel, true);
    assert.equal(controller.getFrameGeneration(), genBeforeUnrelatedCancel);
    assert.equal(cancelCalls, 0);

    // Pre-cancelled task_id MUST be rejected before hitting native backend
    const preCancelledExec = await controller.execCommand("mouse_click", { x: 20, y: 20 }, { taskId: "unrelated-git-query-99" });
    assert.equal(preCancelledExec.ok, false);
    assert.equal(preCancelledExec.errorCode, "cancelled");

    // Global POST /cancel (empty task_id) bumps frame_generation and calls backend.cancelActive
    const cancelRes = await httpJson(`${info.url}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: { task_id: "", reason: "ws_disconnected" },
    });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.body.result.ok, true);
    assert.equal(cancelRes.body.result.matched, true);
    assert.equal(cancelCalls, 1);

    // 7. Foreground PID query returning null MUST fail-closed when expected_foreground_pid is specified
    foregroundWindow = null;
    const nullFg = await controller.execCommand("type", {
      text: "secret",
      expected_foreground_pid: 1111,
    });
    assert.equal(nullFg.ok, false);
    assert.equal(nullFg.errorCode, "foreground_window_unavailable");
    foregroundWindow = { pid: 1111, app_name: "SafeApp", title: "Window" };

    // 8. Native controlEpoch advancing after cooldown decayed to 0 STILL bumps frame_generation
    const shot2 = await controller.execCommand("screenshot", {});
    assert.equal(shot2.ok, true);
    controlEpoch += 1;
    cooldownRemainingMs = 0;
    const staleAfterEpoch = await controller.execCommand("mouse_click", {
      x: 50,
      y: 50,
      expected_frame_generation: shot2.frame_generation,
    });
    assert.equal(staleAfterEpoch.ok, false);
    assert.equal(staleAfterEpoch.errorCode, "stale_frame_generation");

    // 9. Disabling triggers emergencyRelease
    controller.setEnabled(false);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(releasedCalls >= 1);
  } finally {
    controller.destroy();
  }
});

test("Security regression checks: macOS fail-closed addon, powerMonitor lock/unlock, concurrent single-flight, and Windows daemon lifecycle", async () => {
  const { EventEmitter } = require("node:events");

  // A. Outdated macOS addon (even if it has legacy sync startMonitor!) MUST fail-closed with native_abi_mismatch (P0-D)
  const outdatedMacBackend = createMacosComputerUseBackend({
    loadAddon: () => ({
      getStatus: () => ({ ok: true, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true }),
      startMonitor: () => ({ ok: true, listenerHealthy: true }),
    }),
  });
  const outdatedStatus = outdatedMacBackend.getStatus();
  assert.equal(outdatedStatus.listenerHealthy, false);
  assert.equal(outdatedStatus.faultListenerLost, true);
  assert.equal(outdatedStatus.abiMismatch, true);
  const outdatedMon = await outdatedMacBackend.startMonitor();
  assert.equal(outdatedMon.ok, false);
  assert.equal(outdatedMon.errorCode, "native_abi_mismatch");
  const outdatedMove = outdatedMacBackend.moveMouse({ globalLogicalX: 10, globalLogicalY: 10 });
  assert.equal(outdatedMove.ok, false);
  assert.equal(outdatedMove.errorCode, "native_abi_mismatch");

  // B. powerMonitor lock-screen/unlock-screen and synchronous single-flight lock before async safety gates
  const fakeScreen = makeFakeScreen();
  const fakePower = new EventEmitter();
  let enabled = true;
  let releaseGateResolve = null;
  let cancelCount = 0;
  let startMonitorCalls = [];

  const controller = createComputerUseController({
    platform: "darwin",
    screen: fakeScreen,
    powerMonitor: fakePower,
    screenshotComposeDelayMs: 0,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => { enabled = Boolean(patch.computerUseEnabled); },
    },
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true },
        screenRecording: { granted: true },
        listenerHealthy: true,
        faultListenerLost: false,
        controlEpoch: 1,
        cooldownRemainingMs: 0,
        foregroundWindow: { pid: 100, app_name: "App" },
      }),
      startMonitor: async (opts) => {
        startMonitorCalls.push(opts || {});
        if (releaseGateResolve === "wait") {
          await new Promise((resolve) => { releaseGateResolve = resolve; });
        }
        return { ok: true, listenerHealthy: true };
      },
      stopMonitor: () => ({ ok: true }),
      getForegroundWindow: async () => ({ pid: 100, app_name: "App" }),
      cancelActive: async () => { cancelCount += 1; return { ok: true, releasedInputs: [] }; },
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      clickMouse: async () => ({ ok: true, cursorRestored: false }),
      destroy: () => {},
    },
  });

  try {
    // Synchronous single-flight lock: second overlapping request must get control_busy while first is awaiting startMonitor
    releaseGateResolve = "wait";
    const firstPromise = controller.execCommand("mouse_click", { x: 20, y: 20 }, { taskId: "t-first" });
    const secondRes = await controller.execCommand("mouse_click", { x: 30, y: 30 }, { taskId: "t-second" });
    assert.equal(secondRes.ok, false);
    assert.equal(secondRes.errorCode, "control_busy");
    if (typeof releaseGateResolve === "function") releaseGateResolve();
    const firstRes = await firstPromise;
    assert.equal(firstRes.ok, true);

    // powerMonitor lock-screen cancels & bumps frame_generation; unlock-screen bumps & explicitly resets monitor
    const genBeforeLock = controller.getFrameGeneration();
    fakePower.emit("lock-screen");
    await new Promise((r) => setTimeout(r, 15));
    assert.notEqual(controller.getFrameGeneration(), genBeforeLock);
    assert.ok(cancelCount >= 1);

    const genAfterLock = controller.getFrameGeneration();
    fakePower.emit("unlock-screen");
    await new Promise((r) => setTimeout(r, 15));
    assert.notEqual(controller.getFrameGeneration(), genAfterLock);
    assert.ok(startMonitorCalls.some((o) => o && o.explicitReset === true));
  } finally {
    controller.destroy();
  }

  // C. Windows daemon lifecycle: intentional stopMonitor MUST NOT emit listener_fault; startup timeout kills child; cooldown decays
  const events = [];
  const spawned = [];
  let fakeNow = 10000;

  class MockDaemonProc extends EventEmitter {
    constructor(autoReady = true) {
      super();
      this.killed = false;
      this.written = [];
      this.stdout = new EventEmitter();
      this.stdin = {
        destroyed: false,
        write: (s) => { this.written.push(s); },
        end: () => { this.stdin.destroyed = true; },
      };
      if (autoReady) {
        setImmediate(() => {
          this.stdout.emit(
            "data",
            `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1, cooldownRemainingMs: 1500 } })}\n`,
          );
        });
      }
    }
    kill() { this.killed = true; }
  }

  let nextAutoReady = true;
  const winBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    useDaemon: true,
    now: () => fakeNow,
    daemonStartupTimeoutMs: 40,
    onDaemonEvent: (ev) => events.push(ev),
    spawnImpl: () => {
      const p = new MockDaemonProc(nextAutoReady);
      spawned.push(p);
      return p;
    },
  });

  // C1: Startup timeout kills child (no leak)
  nextAutoReady = false;
  const timedOut = await winBackend.startMonitor();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.errorCode, "input_listener_unavailable");
  assert.ok(spawned[0].written.some((w) => w.includes("emergency-release") && w.includes("shutdown")));

  // C2: Healthy start -> cooldown decays -> intentional stopMonitor sends emergency-release + shutdown and does NOT emit listener_fault
  nextAutoReady = true;
  const startPromise = winBackend.startMonitor();
  // Respond to status query once ready
  setTimeout(() => {
    const p = spawned[1];
    p.stdout.emit("data", `${JSON.stringify({ id: "1", result: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1, cooldownRemainingMs: 1500 } })}\n`);
  }, 10);
  const started = await startPromise;
  assert.equal(started.ok, true);
  assert.equal(winBackend.getStatus().cooldownRemainingMs, 1500);
  fakeNow += 1600;
  assert.equal(winBackend.getStatus().cooldownRemainingMs, 0);

  winBackend.stopMonitor();
  // Old process exits cleanly after stopMonitor() -> MUST NOT emit listener_fault!
  spawned[1].emit("exit", 0);
  assert.equal(events.length, 0, "intentional stopMonitor must not emit listener_fault");
  assert.ok(spawned[1].written.some((w) => w.includes("emergency-release") && w.includes("shutdown")));
});

test("Re-review P0-A/C/D and P1-1/2 regressions: gate-await cancel/stop, rapid disable->enable toggle, Windows fault lock & hooksOk=false cleanup", async () => {
  const { EventEmitter } = require("node:events");

  // 1. P0-A: Emergency stop, WS disconnect, or lock-screen arriving during safety-gate await MUST block execFn()
  let enabled = true;
  let gateResolver = null;
  let clickExecuted = 0;
  let stopMonitorCount = 0;
  let releaseResolver = null;

  const ctrl = createComputerUseController({
    platform: "darwin",
    screen: makeFakeScreen(),
    powerMonitor: new EventEmitter(),
    screenshotComposeDelayMs: 0,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true },
        screenRecording: { granted: true },
        listenerHealthy: true,
        faultListenerLost: false,
        controlEpoch: 1,
        cooldownRemainingMs: 0,
        foregroundWindow: { pid: 100, app_name: "App" },
      }),
      startMonitor: async () => {
        if (gateResolver === "hold") {
          await new Promise((r) => { gateResolver = r; });
        }
        return { ok: true, listenerHealthy: true };
      },
      stopMonitor: async () => { stopMonitorCount += 1; return { ok: true }; },
      getForegroundWindow: async () => ({ pid: 100, app_name: "App" }),
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => {
        if (releaseResolver === "hold") {
          await new Promise((r) => { releaseResolver = r; });
        }
        return { ok: true, releasedInputs: [] };
      },
      clickMouse: async () => { clickExecuted += 1; return { ok: true }; },
      destroy: () => {},
    },
  });

  try {
    // P0-A(1): Global cancelActiveInput("", "ws_disconnected") during gate await blocks input (even with empty task_id!)
    gateResolver = "hold";
    const p1 = ctrl.execCommand("mouse_click", { x: 10, y: 10 }, { taskId: "" });
    await ctrl.cancelActiveInput("", "ws_disconnected");
    if (typeof gateResolver === "function") gateResolver();
    const r1 = await p1;
    assert.equal(r1.ok, false);
    assert.equal(r1.errorCode, "cancelled");
    assert.equal(clickExecuted, 0, "global cancel during gate await must prevent native click");

    // P0-A(2): Emergency stop (setEnabled(false)) during gate await blocks input
    gateResolver = "hold";
    const p2 = ctrl.execCommand("mouse_click", { x: 10, y: 10 }, { taskId: "t-stop" });
    ctrl.setEnabled(false);
    if (typeof gateResolver === "function") gateResolver();
    const r2 = await p2;
    assert.equal(r2.ok, false);
    assert.equal(r2.errorCode, "computer_use_not_enabled");
    assert.equal(clickExecuted, 0, "emergency stop during gate await must prevent native click");

    // P1-1: Rapid disable -> enable MUST NOT let old emergencyRelease().finally() kill new monitor
    enabled = true;
    stopMonitorCount = 0;
    releaseResolver = "hold";
    ctrl.setEnabled(false); // starts slow emergencyRelease
    ctrl.setEnabled(true);  // user rapidly re-enables before old emergencyRelease resolves
    if (typeof releaseResolver === "function") releaseResolver();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopMonitorCount, 0, "stale disable .finally() must not call stopMonitor after re-enable");
  } finally {
    ctrl.destroy();
  }

  // 2. P0-C & P1-2: Windows daemon crash -> explicitReset:false stays fail-closed; stopMonitor clears daemonStartPromise; hooksOk=false kills child
  const spawned = [];
  class WinMockProc extends EventEmitter {
    constructor(mode) {
      super();
      this.killed = false;
      this.written = [];
      this.stdout = new EventEmitter();
      this.stdin = {
        destroyed: false,
        write: (s) => {
          this.written.push(s);
          const parts = s.trim().split("\t");
          if (parts[1] === "status") {
            setImmediate(() => {
              this.stdout.emit("data", `${JSON.stringify({ id: parts[0], result: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1 } })}\n`);
            });
          }
        },
        end: () => { this.stdin.destroyed = true; },
      };
      if (mode === "ok") {
        setImmediate(() => {
          this.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1 } })}\n`);
        });
      } else if (mode === "hooks_failed") {
        setImmediate(() => {
          this.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: false, faultListenerLost: true, hooksInstalled: false, daemonMode: true, controlEpoch: 1 } })}\n`);
        });
      }
    }
    kill() { this.killed = true; }
  }

  const modes = ["hooks_failed", "ok", "pending", "ok"];
  let modeIdx = 0;
  const winBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    useDaemon: true,
    daemonStartupTimeoutMs: 200,
    spawnImpl: () => {
      const p = new WinMockProc(modes[modeIdx++] || "ok");
      spawned.push(p);
      return p;
    },
  });

  // P1-2(a): hooksOk === false immediately terminates broken daemon (no leak) & leaves daemonFaulted=true
  const hooksFail = await winBackend.startMonitor({ explicitReset: true });
  assert.equal(hooksFail.ok, false);
  assert.equal(hooksFail.errorCode, "input_listener_unavailable");
  assert.ok(spawned[0].written.some((w) => w.includes("shutdown")), "hooksOk=false child must be terminated immediately");

  // P0-C: Routine startMonitor({ explicitReset: false }) MUST NOT clear daemonFaulted or respawn daemon!
  const blockedRoutine = await winBackend.startMonitor({ explicitReset: false });
  assert.equal(blockedRoutine.ok, false);
  assert.equal(blockedRoutine.errorCode, "input_listener_unavailable");
  assert.equal(spawned.length, 1, "routine startMonitor must not respawn faulted daemon");

  // Explicit reset recovers cleanly; unexpected crash locks fault again
  const recovered = await winBackend.startMonitor({ explicitReset: true });
  assert.equal(recovered.ok, true);
  assert.equal(spawned.length, 2);
  spawned[1].emit("exit", 1); // unexpected crash -> sets daemonFaulted=true
  const afterCrashRoutine = await winBackend.startMonitor({ explicitReset: false });
  assert.equal(afterCrashRoutine.ok, false);
  assert.equal(afterCrashRoutine.errorCode, "input_listener_unavailable");
  assert.equal(spawned.length, 2, "must remain fail-closed after crash until explicitReset");

  // P1-2(b): stopMonitor() while startup is pending clears daemonStartPromise so immediate restart succeeds
  const pendingStart = winBackend.startMonitor({ explicitReset: true }); // spawns modes[2] = "pending"
  winBackend.stopMonitor(); // clears daemonStartPromise & stops spawned[2]
  spawned[2].emit("exit", 0);
  const pendingOut = await pendingStart;
  assert.equal(pendingOut.ok, false);
  const freshStart = await winBackend.startMonitor({ explicitReset: true }); // spawns modes[3] = "ok"
  assert.equal(freshStart.ok, true);
  assert.equal(spawned.length, 4);
  winBackend.destroy();
});

test("Windows daemon backend handles NDJSON commands, drag, and unsolicited user_preempted / listener_fault events", async () => {
  const { EventEmitter } = require("node:events");
  const written = [];
  const events = [];

  class FakeChildProc extends EventEmitter {
    constructor() {
      super();
      this.killed = false;
      this.stdout = new EventEmitter();
      this.stdin = {
        destroyed: false,
        write: (line) => {
          written.push(line);
          const parts = line.trim().split("\t");
          const [id, cmd] = parts;
          if (cmd === "drag") {
            setImmediate(() => {
              this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, steps: 18, controlEpoch: 2 } })}\n`);
            });
          } else if (cmd === "status") {
            setImmediate(() => {
              this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 2 } })}\n`);
            });
          } else if (cmd === "cancel") {
            setImmediate(() => {
              this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, releasedInputs: ["mouse:left"] } })}\n`);
            });
          }
        },
        end: () => {},
      };
    }
    kill() { this.killed = true; }
  }

  let fakeProc = null;
  const winBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    useDaemon: true,
    onDaemonEvent: (ev) => events.push(ev),
    spawnImpl: (_exe, args) => {
      assert.deepEqual(args, ["--daemon"]);
      fakeProc = new FakeChildProc();
      setImmediate(() => {
        fakeProc.stdout.emit(
          "data",
          `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1 } })}\n`,
        );
      });
      return fakeProc;
    },
  });

  try {
    const mon = await winBackend.startMonitor();
    assert.equal(mon.ok, true);
    assert.equal(mon.listenerHealthy, true);

    const dragRes = await winBackend.dragMouse(
      { globalPhysicalX: 100, globalPhysicalY: 200 },
      { globalPhysicalX: 400, globalPhysicalY: 500 },
      { buttonIndex: 0, durationMs: 300, modifierMask: 0 },
    );
    assert.equal(dragRes.ok, true);
    assert.ok(written.some((w) => w.includes("\tdrag\t100\t200\t400\t500\t0\t300\t0")));

    // Simulate unsolicited physical preemption event from Win32 hook thread
    fakeProc.stdout.emit(
      "data",
      `${JSON.stringify({ event: "user_preempted", controlEpoch: 3, preemptKind: "keyboard", retryAfterMs: 2000 })}\n`,
    );
    assert.equal(events.length, 1);
    assert.equal(events[0].event, "user_preempted");

    // Simulate silent unhook listener fault event -> status flips to listenerHealthy=false
    fakeProc.stdout.emit(
      "data",
      `${JSON.stringify({ event: "listener_fault", errorCode: "input_listener_unavailable" })}\n`,
    );
    const st = winBackend.getStatus();
    assert.equal(st.listenerHealthy, false);
    assert.equal(st.faultListenerLost, true);

    const cancelRes = await winBackend.cancelActive("cancel_tool");
    assert.deepEqual(cancelRes.releasedInputs, ["mouse:left"]);
  } finally {
    winBackend.destroy();
  }
});

test("Round-3 P1-new1 & P2-new1 race regressions: macOS serialized start/stop ordering & Windows synchronous spawn failure never latches daemonStartPromise", async () => {
  const { EventEmitter } = require("node:events");

  // 1. P1-new1: macOS rapid stopMonitor -> startMonitor (and start -> stop -> start) must never let a superseded stop kill the newer monitor
  const nativeOrder = [];
  let releaseFirstStart = null;
  let holdFirstStart = true;
  const macBackend = createMacosComputerUseBackend({
    loadAddon: () => ({
      abiVersion: 2,
      setEventCallback: () => ({ ok: true }),
      getStatus: () => ({
        ok: true,
        abiVersion: 2,
        accessibilityGranted: true,
        screenRecordingGranted: true,
        listenerHealthy: true,
        faultListenerLost: false,
      }),
      startMonitor: async (explicitReset) => {
        nativeOrder.push(`start:${explicitReset ? "reset" : "normal"}`);
        if (holdFirstStart) {
          holdFirstStart = false;
          await new Promise((r) => { releaseFirstStart = r; });
        }
        return { ok: true, listenerHealthy: true, faultListenerLost: false };
      },
      stopMonitor: async () => {
        nativeOrder.push("stop");
        return { ok: true, listenerHealthy: false };
      },
    }),
  });

  // Trigger initial slow start, let it enter native await, then queue stop followed immediately by re-start
  const pInit = macBackend.startMonitor({ explicitReset: true });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(typeof releaseFirstStart, "function", "initial startMonitor should be in flight");
  const pStop = macBackend.stopMonitor();
  const pRestart = macBackend.startMonitor({ explicitReset: true });
  releaseFirstStart();

  const [rInit, rStop, rRestart] = await Promise.all([pInit, pStop, pRestart]);
  assert.equal(rInit.ok, true);
  assert.equal(rStop.ok, true);
  assert.equal(rStop.superseded, true, "superseded stopMonitor must skip tearing down newer monitor");
  assert.equal(rRestart.ok, true);
  assert.deepEqual(nativeOrder, ["start:reset", "start:reset"], "superseded stop must not invoke addon.stopMonitor after re-start");

  // 2. P2-new1: Windows synchronous throw in spawnImpl MUST NOT permanently latch daemonStartPromise
  let spawnAttempts = 0;
  class RecoveryProc extends EventEmitter {
    constructor() {
      super();
      this.killed = false;
      this.stdout = new EventEmitter();
      this.stdin = {
        destroyed: false,
        write: (s) => {
          const parts = s.trim().split("\t");
          if (parts[1] === "status") {
            setImmediate(() => {
              this.stdout.emit("data", `${JSON.stringify({ id: parts[0], result: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1 } })}\n`);
            });
          }
        },
        end: () => { this.stdin.destroyed = true; },
      };
      setImmediate(() => {
        this.stdout.emit("data", `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1 } })}\n`);
      });
    }
    kill() { this.killed = true; }
  }

  const winBackend = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    useDaemon: true,
    spawnImpl: () => {
      spawnAttempts += 1;
      if (spawnAttempts === 1) {
        throw new Error("ENOENT synchronous spawn failure");
      }
      return new RecoveryProc();
    },
  });

  try {
    const firstTry = await winBackend.startMonitor({ explicitReset: true });
    assert.equal(firstTry.ok, false);
    assert.equal(firstTry.errorCode, "helper_exec_failed");
    assert.equal(spawnAttempts, 1);

    // Retry WITHOUT calling stopMonitor() -> must NOT reuse latched failed promise!
    const secondTry = await winBackend.startMonitor({ explicitReset: true });
    assert.equal(secondTry.ok, true);
    assert.equal(secondTry.listenerHealthy, true);
    assert.equal(spawnAttempts, 2);
  } finally {
    winBackend.destroy();
  }
});

test("macOS startMonitor preserves queued explicitReset across concurrent routine start without leaking across stop, failure, destroy, or new listener fault", async () => {
  function createControllableMacBackend() {
    let faultLatched = true;
    let monitorRunning = false;
    let nativeEventCb = null;
    const calls = [];
    let stopGate = null;
    let startGate = null;
    let nextStartBehavior = "normal"; // "normal" | "fail" | "throw" | "stale_ok"
    const forwardedEvents = [];

    const backend = createMacosComputerUseBackend({
      onEvent: (ev) => forwardedEvents.push(ev),
      loadAddon: () => ({
        abiVersion: 2,
        setEventCallback: (cb) => {
          nativeEventCb = cb;
          return { ok: true };
        },
        getStatus: () => ({
          ok: true,
          abiVersion: 2,
          accessibilityGranted: true,
          screenRecordingGranted: true,
          monitorRunning,
          listenerHealthy: monitorRunning && !faultLatched,
          faultListenerLost: faultLatched,
        }),
        startMonitor: async (explicitReset) => {
          calls.push(`start:${explicitReset ? "reset" : "normal"}`);
          if (startGate === "hold") {
            await new Promise((resolve) => { startGate = resolve; });
          }
          const behavior = nextStartBehavior;
          nextStartBehavior = "normal";
          if (behavior === "throw") {
            faultLatched = true;
            monitorRunning = false;
            throw new Error("simulated native startMonitor throw");
          }
          if (behavior === "fail") {
            faultLatched = true;
            monitorRunning = false;
            return {
              ok: false,
              listenerHealthy: false,
              faultListenerLost: true,
              errorCode: "input_listener_unavailable",
              error: "simulated native startMonitor failure",
            };
          }
          if (behavior === "stale_ok") {
            return { ok: true, listenerHealthy: true, faultListenerLost: false };
          }
          if (faultLatched && !explicitReset) {
            return {
              ok: false,
              listenerHealthy: false,
              faultListenerLost: true,
              errorCode: "input_listener_unavailable",
              error: "fault latched; explicit reset required",
            };
          }
          if (explicitReset) {
            faultLatched = false;
          }
          monitorRunning = true;
          return { ok: true, listenerHealthy: true, faultListenerLost: false };
        },
        stopMonitor: async () => {
          calls.push("stop");
          if (stopGate === "hold") {
            await new Promise((resolve) => { stopGate = resolve; });
          }
          monitorRunning = false;
          return { ok: true, listenerHealthy: false, faultListenerLost: faultLatched };
        },
        cancelActive: () => ({ ok: true, cancelSignaled: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      }),
    });

    const flushMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    return {
      backend,
      calls,
      forwardedEvents,
      setFaultLatched: (v) => { faultLatched = Boolean(v); },
      setNextStartBehavior: (b) => { nextStartBehavior = b; },
      holdNextStop: () => { stopGate = "hold"; },
      releaseStop: () => {
        assert.equal(typeof stopGate, "function", "expected stopMonitor to be in flight");
        const r = stopGate;
        stopGate = null;
        r();
      },
      holdNextStart: () => { startGate = "hold"; },
      releaseStart: () => {
        assert.equal(typeof startGate, "function", "expected startMonitor to be in flight");
        const r = startGate;
        startGate = null;
        r();
      },
      emitListenerFault: () => {
        faultLatched = true;
        monitorRunning = false;
        assert.equal(typeof nativeEventCb, "function", "native event callback should be registered");
        nativeEventCb({ event: "listener_fault", errorCode: "input_listener_unavailable", controlEpoch: 99 });
      },
      flushMicrotasks,
    };
  }

  // 1. Success: stop in flight -> explicit start(true) queued -> routine start(false) arrives ->
  //    explicit start is NOT overwritten, runs once with reset, routine start awaits and receives result,
  //    and subsequent routine start(false) does NOT inherit explicitReset.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus(); // ensure addon loaded
    env.holdNextStop();
    const pStop = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    const pRoutine = env.backend.startMonitor({ explicitReset: false });
    env.releaseStop();

    const [rStop, rExplicit, rRoutine] = await Promise.all([pStop, pExplicit, pRoutine]);
    assert.equal(rStop.ok, true);
    assert.equal(rExplicit.ok, true, "queued explicit reset must not be cancelled by routine start");
    assert.equal(rExplicit.listenerHealthy, true);
    assert.equal(rRoutine.ok, true, "routine start should await in-flight explicit start and get its result");
    assert.equal(rRoutine.listenerHealthy, true);
    assert.deepEqual(env.calls, ["stop", "start:reset"]);

    // Subsequent routine start after settlement must NOT inherit explicitReset
    env.setFaultLatched(true);
    const rAfter = await env.backend.startMonitor({ explicitReset: false });
    assert.equal(rAfter.ok, false);
    assert.equal(rAfter.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["stop", "start:reset", "start:normal"]);
    env.backend.destroy();
  }

  // 2. Failure (both { ok: false } and thrown error): routine caller faithfully gets failure,
  //    and subsequent routine start(false) does NOT inherit explicitReset.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStop();
    env.setNextStartBehavior("fail");
    const pStop = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    const pRoutine = env.backend.startMonitor({ explicitReset: false });
    env.releaseStop();

    const [, rExplicit, rRoutine] = await Promise.all([pStop, pExplicit, pRoutine]);
    assert.equal(rExplicit.ok, false);
    assert.equal(rExplicit.errorCode, "input_listener_unavailable");
    assert.equal(rRoutine.ok, false);
    assert.equal(rRoutine.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["stop", "start:reset"]);

    // Subsequent routine start must stay normal (not elevated to reset)
    const rAfterFail = await env.backend.startMonitor({ explicitReset: false });
    assert.equal(rAfterFail.ok, false);
    assert.equal(rAfterFail.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["stop", "start:reset", "start:normal"]);

    // Same when native startMonitor throws
    env.holdNextStop();
    env.setNextStartBehavior("throw");
    const pStop2 = env.backend.stopMonitor();
    await env.flushMicrotasks();
    const pExplicitThrow = env.backend.startMonitor({ explicitReset: true });
    const pRoutineThrow = env.backend.startMonitor({ explicitReset: false });
    env.releaseStop();

    const [, rExplicitThrow, rRoutineThrow] = await Promise.all([pStop2, pExplicitThrow, pRoutineThrow]);
    assert.equal(rExplicitThrow.ok, false);
    assert.equal(rExplicitThrow.errorCode, "input_listener_unavailable");
    assert.equal(rRoutineThrow.ok, false);
    assert.equal(rRoutineThrow.errorCode, "input_listener_unavailable");

    const rAfterThrow = await env.backend.startMonitor({ explicitReset: false });
    assert.equal(rAfterThrow.ok, false);
    assert.deepEqual(env.calls, ["stop", "start:reset", "start:normal", "stop", "start:reset", "start:normal"]);
    env.backend.destroy();
  }

  // 3. Stop truncation: stop1 in flight -> explicit start(true) -> routine start(false) -> stop2 ->
  //    both queued starts are cancelled without calling native startMonitor, and later routine start(false) does NOT reset.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStop();
    const pStop1 = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    const pRoutine = env.backend.startMonitor({ explicitReset: false });
    const pStop2 = env.backend.stopMonitor();
    env.releaseStop();

    const [rStop1, rExplicit, rRoutine, rStop2] = await Promise.all([pStop1, pExplicit, pRoutine, pStop2]);
    assert.equal(rStop1.ok, true);
    assert.equal(rExplicit.ok, false);
    assert.equal(rExplicit.errorCode, "cancelled");
    assert.equal(rRoutine.ok, false);
    assert.equal(rRoutine.errorCode, "cancelled");
    assert.equal(rStop2.ok, true);
    assert.deepEqual(env.calls, ["stop", "stop"], "truncated explicit start must not invoke native startMonitor");

    // Subsequent routine start after stop2 must NOT inherit cancelled explicitReset
    const rAfterStop = await env.backend.startMonitor({ explicitReset: false });
    assert.equal(rAfterStop.ok, false);
    assert.equal(rAfterStop.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["stop", "stop", "start:normal"]);
    env.backend.destroy();
  }

  // 4a. New listener_fault while explicit start is queued behind stop:
  //     must abort queued explicit reset (never call addon.startMonitor(true)), fail closed for both callers,
  //     and keep subsequent routine start(false) fail-closed until a fresh explicitReset arrives after the fault.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStop();
    const pStop = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    const pRoutineBeforeFault = env.backend.startMonitor({ explicitReset: false });
    env.emitListenerFault();
    const pRoutineAfterFault = env.backend.startMonitor({ explicitReset: false });
    env.releaseStop();

    const [, rExplicit, rRoutineBefore, rRoutineAfter] = await Promise.all([
      pStop,
      pExplicit,
      pRoutineBeforeFault,
      pRoutineAfterFault,
    ]);
    assert.equal(rExplicit.ok, false);
    assert.equal(rExplicit.faultListenerLost, true);
    assert.equal(rExplicit.errorCode, "input_listener_unavailable");
    assert.equal(rRoutineBefore.ok, false);
    assert.equal(rRoutineBefore.faultListenerLost, true);
    assert.equal(rRoutineBefore.errorCode, "input_listener_unavailable");
    assert.equal(rRoutineAfter.ok, false);
    assert.equal(rRoutineAfter.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["stop", "start:normal"], "queued explicit start invalidated by new fault must not run start:reset");
    assert.equal(env.forwardedEvents.length, 1);

    // Fresh explicit reset issued AFTER the new fault recovers cleanly
    const rFreshExplicit = await env.backend.startMonitor({ explicitReset: true });
    assert.equal(rFreshExplicit.ok, true);
    assert.equal(rFreshExplicit.listenerHealthy, true);
    assert.deepEqual(env.calls, ["stop", "start:normal", "start:reset"]);
    env.backend.destroy();
  }

  // 4b. New listener_fault while explicit start is already in-flight inside native startMonitor(true):
  //     both in-flight callers fail closed even if native returns stale ok, and routine start after fault runs normal (fails closed).
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStart();
    env.setNextStartBehavior("stale_ok");

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    await env.flushMicrotasks();
    const pRoutineJoined = env.backend.startMonitor({ explicitReset: false });
    env.emitListenerFault();
    const pRoutineAfterFault = env.backend.startMonitor({ explicitReset: false });
    env.releaseStart();

    const [rExplicit, rJoined, rAfterFault] = await Promise.all([pExplicit, pRoutineJoined, pRoutineAfterFault]);
    assert.equal(rExplicit.ok, false);
    assert.equal(rExplicit.faultListenerLost, true);
    assert.equal(rExplicit.errorCode, "input_listener_unavailable");
    assert.equal(rJoined.ok, false);
    assert.equal(rJoined.faultListenerLost, true);
    assert.equal(rJoined.errorCode, "input_listener_unavailable");
    assert.equal(rAfterFault.ok, false);
    assert.equal(rAfterFault.errorCode, "input_listener_unavailable");
    assert.deepEqual(env.calls, ["start:reset", "start:normal"]);
    env.backend.destroy();
  }

  // 5. Destroy truncation: destroy() immediately invalidates queued explicit start and prevents post-destroy reset leak.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStop();
    const pStop = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pExplicit = env.backend.startMonitor({ explicitReset: true });
    const pRoutine = env.backend.startMonitor({ explicitReset: false });
    env.backend.destroy();
    env.releaseStop();

    const [, rExplicit, rRoutine] = await Promise.all([pStop, pExplicit, pRoutine]);
    assert.equal(rExplicit.ok, false);
    assert.equal(rExplicit.errorCode, "cancelled");
    assert.equal(rRoutine.ok, false);
    assert.equal(rRoutine.errorCode, "cancelled");

    const rPostDestroy = await env.backend.startMonitor({ explicitReset: false });
    assert.equal(rPostDestroy.ok, false);
    assert.equal(rPostDestroy.errorCode, "cancelled");
    assert.ok(!env.calls.includes("start:reset"), "destroy() must prevent queued explicit reset from running");
    assert.ok(!env.calls.includes("start:normal"), "post-destroy startMonitor must not invoke native startMonitor");
  }

  // 6. Reverse order (no elevation of routine start): stop in flight -> routine start(false) queued first ->
  //    explicit start(true) arrives -> routine start is cancelled (not elevated) and explicit start runs start:reset.
  {
    const env = createControllableMacBackend();
    env.backend.getStatus();
    env.holdNextStop();
    const pStop = env.backend.stopMonitor();
    await env.flushMicrotasks();

    const pRoutineFirst = env.backend.startMonitor({ explicitReset: false });
    const pExplicitSecond = env.backend.startMonitor({ explicitReset: true });
    const pRoutineThird = env.backend.startMonitor({ explicitReset: false });
    env.releaseStop();

    const [, rRoutineFirst, rExplicitSecond, rRoutineThird] = await Promise.all([
      pStop,
      pRoutineFirst,
      pExplicitSecond,
      pRoutineThird,
    ]);
    assert.equal(rRoutineFirst.ok, false);
    assert.equal(rRoutineFirst.errorCode, "cancelled");
    assert.equal(rExplicitSecond.ok, true);
    assert.equal(rRoutineThird.ok, true);
    assert.deepEqual(env.calls, ["stop", "start:reset"]);
    env.backend.destroy();
  }
});
