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
    loadAddon: () => {
      const readSt = () => ({
        ok: true,
        abiVersion: 3,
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
      });
      return {
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 123, responsiblePid: 123 }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
        startMonitor: async () => ({ ok: true, listenerHealthy: true, faultListenerLost: false }),
        stopMonitor: async () => ({ ok: true }),
        moveMouse: (x, y) => { addonCalls.push(["move", x, y]); return { ok: true, x, y }; },
        clickMouse: (...a) => { addonCalls.push(["click", ...a]); return { ok: true }; },
        scrollMouse: (...a) => { addonCalls.push(["scroll", ...a]); return { ok: true }; },
        typeText: (t) => { addonCalls.push(["type", t]); return { ok: true }; },
        pressKey: (...a) => { addonCalls.push(["press", ...a]); return { ok: true }; },
      };
    },
  });

  const display = proto.collectDisplays(makeFakeScreen()).displays[0];
  const deniedCap = await backend.captureDisplay(display);
  assert.equal(deniedCap.ok, false);
  assert.equal(deniedCap.errorCode, "screen_recording_denied");
  assert.equal(addonCalls.length, 0, "must not call desktopCapturer when screenRecording is denied");

  const deniedMove = await backend.moveMouse({ globalLogicalX: 10, globalLogicalY: 20 });
  assert.equal(deniedMove.ok, false);
  assert.equal(deniedMove.errorCode, "accessibility_denied");
  assert.equal(addonCalls.length, 0);

  accessibilityGranted = true;
  screenRecordingGranted = true;

  const okCap = await backend.captureDisplay(display);
  assert.equal(okCap.ok, true);
  assert.equal(okCap.logical_width, 1512);
  assert.equal(okCap.base64, Buffer.from("fake-png").toString("base64"));

  assert.equal((await backend.moveMouse({ globalLogicalX: 10, globalLogicalY: 20 })).ok, true);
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
      body: { command: "mouse_click", args: { control_mode: "shared_hardware", x: 120, y: 240, button: "left", click_count: 2 } },
    });
    assert.equal(okClick.body.result.ok, true);
    assert.equal(okClick.body.result.click_count, 2);
    assert.equal(activities.length, 1);
    assert.match(activities[0].label, /双击/);
    assert.ok(hudActions.length >= 1);

    // 5. Emergency stop disables immediately
    controller.setEnabled(false);
    assert.equal(storedEnabled, false);
    const blockedAfterStop = await controller.execCommand("type", { control_mode: "shared_hardware", text: "hello" });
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
      control_mode: "shared_hardware",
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
      control_mode: "shared_hardware",
      x: 50,
      y: 50,
      expected_frame_generation: shot.frame_generation,
    });
    assert.equal(staleClick.ok, false);
    assert.equal(staleClick.errorCode, "stale_frame_generation");

    // 4. Foreground PID mismatch blocks typing into wrong window
    foregroundWindow = { pid: 9999, app_name: "Terminal", title: "zsh" };
    const wrongFg = await controller.execCommand("type", {
      control_mode: "shared_hardware",
      text: "rm -rf",
      expected_foreground_pid: 1111,
    });
    assert.equal(wrongFg.ok, false);
    assert.equal(wrongFg.errorCode, "foreground_window_changed");

    // 5. Old v1 callers (omitting expected_frame_generation) STILL cannot bypass cooldown or listener fault!
    cooldownRemainingMs = 1200;
    const v1DuringCooldown = await controller.execCommand("mouse_click", { control_mode: "shared_hardware", x: 10, y: 10 });
    assert.equal(v1DuringCooldown.ok, false);
    assert.equal(v1DuringCooldown.errorCode, "user_cooldown_active");
    assert.equal(v1DuringCooldown.retry_after_ms, 1200);
    cooldownRemainingMs = 0;

    listenerHealthy = false;
    faultListenerLost = true;
    const v1DuringFault = await controller.execCommand("type", { control_mode: "shared_hardware", text: "hello" });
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
    const preCancelledExec = await controller.execCommand("mouse_click", { control_mode: "shared_hardware", x: 20, y: 20 }, { taskId: "unrelated-git-query-99" });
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
      control_mode: "shared_hardware",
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
      control_mode: "shared_hardware",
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
  const outdatedMove = await outdatedMacBackend.moveMouse({ globalLogicalX: 10, globalLogicalY: 10 });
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
    const firstPromise = controller.execCommand("mouse_click", { control_mode: "shared_hardware", x: 20, y: 20 }, { taskId: "t-first" });
    const secondRes = await controller.execCommand("mouse_click", { control_mode: "shared_hardware", x: 30, y: 30 }, { taskId: "t-second" });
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
    const p1 = ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 10, y: 10 }, { taskId: "" });
    await ctrl.cancelActiveInput("", "ws_disconnected");
    if (typeof gateResolver === "function") gateResolver();
    const r1 = await p1;
    assert.equal(r1.ok, false);
    assert.equal(r1.errorCode, "cancelled");
    assert.equal(clickExecuted, 0, "global cancel during gate await must prevent native click");

    // P0-A(2): Emergency stop (setEnabled(false)) during gate await blocks input
    gateResolver = "hold";
    const p2 = ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 10, y: 10 }, { taskId: "t-stop" });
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
    loadAddon: () => {
      const readSt = () => ({
        ok: true,
        abiVersion: 3,
        accessibilityGranted: true,
        screenRecordingGranted: true,
        listenerHealthy: true,
        faultListenerLost: false,
      });
      return {
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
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
      };
    },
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
      loadAddon: () => {
        const readSt = () => ({
          ok: true,
          abiVersion: 3,
          accessibilityGranted: true,
          screenRecordingGranted: true,
          monitorRunning,
          listenerHealthy: monitorRunning && !faultLatched,
          faultListenerLost: faultLatched,
        });
        return {
          abiVersion: 3,
          setEventCallback: (cb) => {
            nativeEventCb = cb;
            return { ok: true };
          },
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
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
        };
      },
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

test("Experimental direct checkbox vertical slice: default-OFF, isolated from HTTP /exec, strict target pinning, full safety gates, single dispatch, and uncertain-outcome semantics", async () => {
  const { EventEmitter } = require("node:events");

  // 0. Protocol validator strict checks
  assert.equal(proto.normalizeSetCheckboxArgs(null).errorCode, "invalid_arguments");
  assert.equal(
    proto.normalizeSetCheckboxArgs({
      target_checked: "true",
      expected_checked: false,
      expected_frame_generation: "g:1",
      expected_foreground_pid: 100,
      target: { pid: 200, window_title: "Prefs", element_title: "Enable" },
    }).errorCode,
    "invalid_arguments",
  );
  assert.equal(
    proto.normalizeSetCheckboxArgs({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: "",
      expected_foreground_pid: 100,
      target: { pid: 200, window_title: "Prefs", element_title: "Enable" },
    }).errorCode,
    "missing_frame_generation",
  );
  assert.equal(
    proto.normalizeSetCheckboxArgs({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: "g:1",
      target: { pid: 200, window_title: "Prefs", element_title: "Enable" },
    }).errorCode,
    "missing_foreground_pid",
  );
  assert.equal(
    proto.normalizeSetCheckboxArgs({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: "g:1",
      expected_foreground_pid: 100,
      target: { pid: 200, element_title: "Enable" },
    }).errorCode,
    "missing_target_identity",
  );
  assert.equal(
    proto.normalizeSetCheckboxArgs({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: "g:1",
      expected_foreground_pid: 100,
      target: { pid: 200, window_title: "Prefs" },
    }).errorCode,
    "missing_target_identity",
  );

  // 1. Default-OFF controller refuses experimentalSetCheckboxState even when master switch is ON
  {
    const defaultCtrl = createComputerUseController({
      platform: "darwin",
      screen: makeFakeScreen(),
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: true }),
        writeWindowCloseSetting: () => {},
      },
      backendOverride: {
        getStatus: () => ({ nativeAvailable: true, accessibility: { granted: true }, screenRecording: { granted: true }, listenerHealthy: true }),
        setCheckboxState: async () => { throw new Error("must not be called when feature is OFF"); },
      },
    });
    const denied = await defaultCtrl.experimentalSetCheckboxState({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: defaultCtrl.getFrameGeneration(),
      expected_foreground_pid: 1111,
      target: { pid: 2222, window_title: "Settings", element_identifier: "chk_auto" },
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.errorCode, "experimental_direct_ui_disabled");
    assert.equal(denied.dispatched, false);
    assert.equal(denied.side_effect_possible, false);
    defaultCtrl.destroy();
  }

  // 2. Enabled internal controller: full safety gates, HUD visibility, no cursor overlay, no mouse/key fallback,
  //    HTTP /exec isolation, already-at-target no-op, single dispatch, and uncertain/error outcome handling
  let storedEnabled = true;
  let listenerHealthy = true;
  let faultListenerLost = false;
  let cooldownRemainingMs = 0;
  let foregroundWindow = { pid: 1111, app_name: "UserEditor", title: "Draft" };
  let nextBackendResult = null;
  let nextBackendThrows = false;
  let gateHoldResolve = null;
  let mouseOrKeyFallbackCalls = 0;
  const checkboxCalls = [];
  const hudPayloads = [];
  const cursorPayloads = [];
  const activities = [];

  class FakeWindow {
    constructor() {
      this._destroyed = false;
      this._finish = [];
      this.webContents = {
        isDestroyed: () => this._destroyed,
        once: (ev, fn) => { if (ev === "did-finish-load") this._finish.push(fn); },
        send: (ch, payload) => {
          if (ch === "computer-use:hud:update") hudPayloads.push(payload);
          if (ch === "computer-use:cursor:update") cursorPayloads.push(payload);
        },
      };
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds() {}
    loadFile() { for (const fn of this._finish.splice(0)) fn(); }
    on() {}
    showInactive() {}
    hide() {}
    destroy() { this._destroyed = true; }
  }

  const fakeMainWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (ch, payload) => {
        if (ch === "computer-use:activity") activities.push(payload);
      },
    },
  };

  const ctrl = createComputerUseController({
    BrowserWindow: FakeWindow,
    screen: makeFakeScreen(),
    powerMonitor: new EventEmitter(),
    getMainWindow: () => fakeMainWindow,
    platform: "darwin",
    experimentalDirectUiEnabled: true,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: storedEnabled }),
      writeWindowCloseSetting: (p) => { storedEnabled = Boolean(p.computerUseEnabled); },
    },
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy,
        faultListenerLost,
        cooldownRemainingMs,
        controlEpoch: 1,
        foregroundWindow,
      }),
      startMonitor: async () => {
        if (gateHoldResolve === "hold") {
          await new Promise((r) => { gateHoldResolve = r; });
        }
        return listenerHealthy ? { ok: true, listenerHealthy: true } : { ok: false, errorCode: "input_listener_unavailable" };
      },
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => foregroundWindow,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      moveMouse: () => { mouseOrKeyFallbackCalls += 1; return { ok: true }; },
      clickMouse: () => { mouseOrKeyFallbackCalls += 1; return { ok: true }; },
      pressKey: () => { mouseOrKeyFallbackCalls += 1; return { ok: true }; },
      typeText: () => { mouseOrKeyFallbackCalls += 1; return { ok: true }; },
      setCheckboxState: async (payload) => {
        checkboxCalls.push(payload);
        if (nextBackendThrows) {
          nextBackendThrows = false;
          throw new Error("simulated AX worker crash");
        }
        return nextBackendResult;
      },
      destroy: () => {},
    },
  });

  const info = await ctrl.startBridgeServer();
  try {
    // 2a. Public HTTP /exec MUST NOT expose experimental_set_checkbox even when experimentalDirectUiEnabled=true
    const httpRes = await httpJson(`${info.url}/exec`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Flops-Computer-Use-Token": info.token },
      body: {
        command: "experimental_set_checkbox",
        args: {
          target_checked: true,
          expected_checked: false,
          expected_frame_generation: ctrl.getFrameGeneration(),
          expected_foreground_pid: 1111,
          target: { pid: 2222, window_title: "Prefs", element_identifier: "chk_1" },
        },
      },
    });
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.result.ok, false);
    assert.equal(httpRes.body.result.errorCode, "unknown_command");
    assert.equal(checkboxCalls.length, 0);

    const makeValidArgs = (overrides = {}) => ({
      target_checked: true,
      expected_checked: false,
      expected_frame_generation: ctrl.getFrameGeneration(),
      expected_foreground_pid: 1111, // Note: foreground PID (1111) can differ from background target PID (2222)
      target: {
        pid: 2222,
        window_title: "Target App Preferences",
        element_identifier: "enable_sync_checkbox",
        element_title: "Enable Sync",
      },
      ...overrides,
    });

    // 2b. macOS rejects handle-only window identity (no public CGWindowID lookup)
    const macHandleOnly = await ctrl.experimentalSetCheckboxState(
      makeValidArgs({ target: { pid: 2222, window_native_handle: 12345, element_title: "Enable Sync" } }),
    );
    assert.equal(macHandleOnly.ok, false);
    assert.equal(macHandleOnly.errorCode, "missing_target_identity");
    assert.equal(macHandleOnly.dispatched, false);

    // 2c. Master switch OFF -> blocked before dispatch
    storedEnabled = false;
    const whenDisabled = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(whenDisabled.ok, false);
    assert.equal(whenDisabled.errorCode, "computer_use_not_enabled");
    assert.equal(whenDisabled.dispatched, false);
    assert.equal(checkboxCalls.length, 0);
    storedEnabled = true;

    // 2d. Listener fault -> blocked fail-closed
    listenerHealthy = false;
    faultListenerLost = true;
    const whenFaulted = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(whenFaulted.ok, false);
    assert.equal(whenFaulted.errorCode, "input_listener_unavailable");
    assert.equal(whenFaulted.dispatched, false);
    listenerHealthy = true;
    faultListenerLost = false;

    // 2e. User cooldown -> blocked
    cooldownRemainingMs = 900;
    const whenCooldown = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(whenCooldown.ok, false);
    assert.equal(whenCooldown.errorCode, "user_cooldown_active");
    assert.equal(whenCooldown.dispatched, false);
    cooldownRemainingMs = 0;

    // 2f. Stale generation & foreground mismatch -> blocked
    const staleRes = await ctrl.experimentalSetCheckboxState(makeValidArgs({ expected_frame_generation: "stale:0" }));
    assert.equal(staleRes.ok, false);
    assert.equal(staleRes.errorCode, "stale_frame_generation");
    assert.equal(staleRes.dispatched, false);

    foregroundWindow = { pid: 9999, app_name: "Other", title: "Other" };
    const wrongFocus = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(wrongFocus.ok, false);
    assert.equal(wrongFocus.errorCode, "foreground_window_changed");
    assert.equal(wrongFocus.dispatched, false);
    foregroundWindow = { pid: 1111, app_name: "UserEditor", title: "Draft" };

    // 2g. Cancel during gate await -> blocked before backend call
    gateHoldResolve = "hold";
    const cancelPending = ctrl.experimentalSetCheckboxState(makeValidArgs(), { taskId: "cb-cancel-1" });
    await ctrl.cancelActiveInput("", "ws_disconnected");
    if (typeof gateHoldResolve === "function") gateHoldResolve();
    const cancelRes = await cancelPending;
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.errorCode, "cancelled");
    assert.equal(cancelRes.dispatched, false);
    assert.equal(checkboxCalls.length, 0);

    // 2h. Already in target state -> no dispatch, ok: true, side_effect_possible: false, HUD visible, no cursor overlay
    nextBackendResult = {
      ok: true,
      dispatched: false,
      changed: false,
      alreadyInTargetState: true,
      actualChecked: true,
      expectedChecked: true,
      targetChecked: true,
      sideEffectPossible: false,
      retrySafe: true,
      outcomeState: "already_in_target_state",
    };
    const alreadyRes = await ctrl.experimentalSetCheckboxState(
      makeValidArgs({ expected_checked: true, target_checked: true }),
    );
    assert.equal(alreadyRes.ok, true);
    assert.equal(alreadyRes.dispatched, false);
    assert.equal(alreadyRes.changed, false);
    assert.equal(alreadyRes.already_in_target_state, true);
    assert.equal(alreadyRes.actual_checked, true);
    assert.equal(alreadyRes.side_effect_possible, false);
    assert.equal(checkboxCalls.length, 1);
    assert.ok(hudPayloads.some((p) => /复选框/.test(p.label)));
    assert.equal(cursorPayloads.filter((p) => p.visible === true).length, 0, "direct UI checkbox must not display AI mouse cursor");

    // 2i. Verified single-dispatch transition (false -> true): advances frame_generation, side_effect_possible: true, retry_safe: false
    const genBeforeDispatch = ctrl.getFrameGeneration();
    nextBackendResult = {
      ok: true,
      dispatched: true,
      changed: true,
      alreadyInTargetState: false,
      actualChecked: true,
      expectedChecked: false,
      targetChecked: true,
      sideEffectPossible: true,
      retrySafe: false,
      outcomeState: "verified",
      matchedTarget: { pid: 2222, windowTitle: "Target App Preferences", elementIdentifier: "enable_sync_checkbox", role: "AXCheckBox" },
    };
    const okSet = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(okSet.ok, true);
    assert.equal(okSet.dispatched, true);
    assert.equal(okSet.changed, true);
    assert.equal(okSet.actual_checked, true);
    assert.equal(okSet.outcome_state, "verified");
    assert.equal(okSet.side_effect_possible, true);
    assert.equal(okSet.retry_safe, false);
    assert.notEqual(ctrl.getFrameGeneration(), genBeforeDispatch);
    assert.equal(checkboxCalls.length, 2, "must dispatch exactly once, never retry");

    // 2j. Pre-dispatch backend rejections (disabled / unsupported / ambiguous / state mismatch) -> dispatched: false
    for (const code of ["control_disabled", "unsupported_control", "unsupported_checkbox_state", "target_ambiguous", "checkbox_state_mismatch"]) {
      nextBackendResult = {
        ok: false,
        errorCode: code,
        error: `simulated ${code}`,
        dispatched: false,
        changed: false,
        actualChecked: code === "checkbox_state_mismatch" ? true : null,
        sideEffectPossible: false,
        retrySafe: true,
        outcomeState: "rejected_before_dispatch",
      };
      const rej = await ctrl.experimentalSetCheckboxState(makeValidArgs());
      assert.equal(rej.ok, false);
      assert.equal(rej.errorCode, code);
      assert.equal(rej.dispatched, false);
      assert.equal(rej.side_effect_possible, false);
    }

    // 2k. Dispatch returned error YET readback observed target state -> never mask error, never retry, mark side_effect_possible: true
    const callsBeforeErrEffect = checkboxCalls.length;
    nextBackendResult = {
      ok: false,
      errorCode: "dispatch_error_effect_observed",
      error: "AXPress returned kAXErrorCannotComplete yet readback observed true",
      dispatched: true,
      changed: true,
      actualChecked: true,
      dispatchErrorCode: "kAXErrorCannotComplete",
      sideEffectPossible: true,
      retrySafe: false,
      outcomeState: "dispatch_error_effect_observed",
    };
    const errEffect = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(errEffect.ok, false);
    assert.equal(errEffect.errorCode, "dispatch_error_effect_observed");
    assert.equal(errEffect.dispatched, true);
    assert.equal(errEffect.actual_checked, true);
    assert.equal(errEffect.dispatch_error_code, "kAXErrorCannotComplete");
    assert.equal(errEffect.side_effect_possible, true);
    assert.equal(errEffect.retry_safe, false);
    assert.equal(checkboxCalls.length, callsBeforeErrEffect + 1, "must NOT retry after dispatch error");

    // 2l. Dispatch happened but readback failed -> outcome_unknown, actual_checked: null, side_effect_possible: true
    nextBackendResult = {
      ok: false,
      errorCode: "outcome_unknown",
      error: "readback failed",
      dispatched: true,
      changed: null,
      actualChecked: null,
      sideEffectPossible: false, // Even if a buggy backend tried to claim no side effect, controller MUST enforce true!
      retrySafe: true,
      outcomeState: "unknown",
    };
    const unknownRes = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.errorCode, "outcome_unknown");
    assert.equal(unknownRes.dispatched, true);
    assert.equal(unknownRes.actual_checked, null);
    assert.equal(unknownRes.outcome_state, "unknown");
    assert.equal(unknownRes.side_effect_possible, true, "controller must never promise zero side effects after dispatch");
    assert.equal(unknownRes.retry_safe, false, "controller must never mark dispatched failure retry_safe");

    // 2m. Backend claims ok: true WITHOUT verified actualChecked === target_checked -> controller rejects fail-closed!
    nextBackendResult = { ok: true, dispatched: true, actualChecked: null };
    const unverifiedOk = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(unverifiedOk.ok, false);
    assert.equal(unverifiedOk.errorCode, "outcome_unknown");
    assert.equal(unverifiedOk.dispatched, true);
    assert.equal(unverifiedOk.side_effect_possible, true);

    // 2n. Backend throws -> normalized to outcome_unknown, dispatched: true, side_effect_possible: true
    nextBackendThrows = true;
    const thrownRes = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(thrownRes.ok, false);
    assert.equal(thrownRes.errorCode, "outcome_unknown");
    assert.equal(thrownRes.dispatched, true);
    assert.equal(thrownRes.side_effect_possible, true);
    assert.equal(thrownRes.retry_safe, false);

    // 2o. P0-1: Missing explicit dispatched boolean on ANY error (even 'cancelled' or 'input_listener_unavailable')
    //     MUST fail-closed to outcome_unknown (dispatched: true, retry_safe: false) — NEVER guessed false!
    for (const ambiguousCode of ["cancelled", "input_listener_unavailable", "helper_exec_failed"]) {
      nextBackendResult = { ok: false, errorCode: ambiguousCode, error: `simulated ${ambiguousCode} without dispatched proof` };
      const ambig = await ctrl.experimentalSetCheckboxState(makeValidArgs());
      assert.equal(ambig.ok, false);
      assert.equal(ambig.errorCode, "outcome_unknown");
      assert.equal(ambig.dispatched, true, `missing dispatched on ${ambiguousCode} must never guess false`);
      assert.equal(ambig.side_effect_possible, true);
      assert.equal(ambig.retry_safe, false);
    }

    // 2p. P1-4: Post-dispatch tri-state indeterminate diagnostic preserved (ok: false, dispatched: true, retry_safe: false)
    nextBackendResult = {
      ok: false,
      errorCode: "post_state_unsupported_indeterminate",
      error: "Checkbox transitioned to mixed/indeterminate after single dispatch.",
      dispatched: true,
      changed: null,
      actualChecked: null,
      sideEffectPossible: true,
      retrySafe: false,
      outcomeState: "post_state_unsupported_indeterminate",
    };
    const triRes = await ctrl.experimentalSetCheckboxState(makeValidArgs());
    assert.equal(triRes.ok, false);
    assert.equal(triRes.errorCode, "post_state_unsupported_indeterminate");
    assert.equal(triRes.outcome_state, "post_state_unsupported_indeterminate");
    assert.equal(triRes.dispatched, true);
    assert.equal(triRes.side_effect_possible, true);
    assert.equal(triRes.retry_safe, false);

    // 2q. P1-2: Foreground change observation recorded on BOTH success and failure (foreground_changed: true/false)
    let fgCallIndex = 0;
    const origGetFg = ctrl.getStateSnapshot; // keep reference
    assert.ok(origGetFg);
    assert.equal(okSet.foreground_changed, false);
    assert.equal(unknownRes.foreground_changed, false);

    // 2r. P1-3: HUD does NOT pop back up after setEnabled(false) during gate
    const hudCountBeforeDisable = hudPayloads.length;
    gateHoldResolve = "hold";
    const disabledDuringGateP = ctrl.experimentalSetCheckboxState(makeValidArgs(), { taskId: "cb-hud-disable" });
    ctrl.setEnabled(false);
    if (typeof gateHoldResolve === "function") gateHoldResolve();
    const disabledDuringGateRes = await disabledDuringGateP;
    assert.equal(disabledDuringGateRes.ok, false);
    assert.equal(disabledDuringGateRes.errorCode, "computer_use_not_enabled");
    assert.equal(disabledDuringGateRes.dispatched, false);
    assert.equal(hudPayloads.length, hudCountBeforeDisable, "HUD must not pop up after disable");
    assert.equal(fgCallIndex, 0);

    assert.equal(mouseOrKeyFallbackCalls, 0, "direct checkbox vertical slice must NEVER fall back to mouse/keyboard input");
    assert.ok(activities.some((a) => a.command === "experimental_set_checkbox"));
    assert.ok(activities.some((a) => a.command === "experimental_set_checkbox_uncertain"));
  } finally {
    ctrl.destroy();
  }
});

test("Platform adapters for direct checkbox state: macOS AX preflight/timeout/feature-detect & Windows UIA daemon NDJSON/timeout", async () => {
  const { EventEmitter } = require("node:events");

  function decodeWinCheckboxPayload(b64) {
    const raw = Buffer.from(b64, "base64").toString("utf8");
    const out = {};
    for (const line of raw.split("\n")) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const k = line.slice(0, idx);
      const v = line.slice(idx + 1);
      if (k.endsWith("_b64")) {
        out[k.slice(0, -4)] = v ? Buffer.from(v, "base64").toString("utf8") : "";
      } else if (k === "expected_checked" || k === "target_checked") {
        out[k] = v === "1";
      } else {
        out[k] = Number(v);
      }
    }
    return out;
  }

  // 1. macOS backend adapter: Accessibility gate, missing native export gate, forwarding, JS timeout -> cancelActive + control_busy until settle
  {
    let axGranted = false;
    let mode = "ok";
    let macCancelCount = 0;
    let releaseHangingMac = null;
    const nativePayloads = [];
    const macBackend = createMacosComputerUseBackend({
      loadAddon: () => {
        const readSt = () => ({
          ok: true,
          abiVersion: 3,
          accessibilityGranted: axGranted,
          screenRecordingGranted: true,
          listenerHealthy: true,
          faultListenerLost: false,
          secureInputActive: false,
          sessionLocked: false,
        });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        cancelActive: () => {
          macCancelCount += 1;
          return { ok: true, cancelSignaled: true, releasedInputs: [] };
        },
        setCheckboxState: (args) => {
          nativePayloads.push(args);
          if (mode === "hang") {
            return new Promise((resolve) => {
              releaseHangingMac = resolve;
            });
          }
          return Promise.resolve({
            ok: true,
            dispatched: true,
            changed: true,
            alreadyInTargetState: false,
            actualChecked: args.targetChecked,
            expectedChecked: args.expectedChecked,
            targetChecked: args.targetChecked,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "verified",
          });
        },
        };
      },
    });

    const denied = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_identifier: "chk_1",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.errorCode, "accessibility_denied");
    assert.equal(denied.dispatched, false);
    assert.equal(nativePayloads.length, 0);

    axGranted = true;
    const okRes = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      window_identifier: "win_prefs",
      element_identifier: "chk_1",
      element_title: "Auto Save",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.dispatched, true);
    assert.equal(okRes.actualChecked, true);
    assert.deepEqual(nativePayloads[0], {
      pid: 2222,
      expectedForegroundPid: 1111,
      windowTitle: "Prefs",
      windowIdentifier: "win_prefs",
      elementIdentifier: "chk_1",
      elementTitle: "Auto Save",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });

    // Outdated binary lacking setCheckboxState export fails closed with unsupported_operation
    const legacyMacBackend = createMacosComputerUseBackend({
      loadAddon: () => {
        const readSt = () => ({ ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true, listenerHealthy: true });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
          startMonitor: async () => ({ ok: true, listenerHealthy: true }),
          stopMonitor: async () => ({ ok: true }),
        };
      },
    });
    const unsupported = await legacyMacBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_title: "Auto Save",
      expectedChecked: false,
      targetChecked: true,
    });
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.errorCode, "unsupported_operation");
    assert.equal(unsupported.dispatched, false);

    // Hanging native setCheckboxState triggers JS timeout -> cancelActive() + outcome_unknown + blocks op2 with control_busy until settle
    mode = "hang";
    const timedOutMac = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_identifier: "chk_1",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(timedOutMac.ok, false);
    assert.equal(timedOutMac.errorCode, "outcome_unknown");
    assert.equal(timedOutMac.dispatched, true);
    assert.equal(timedOutMac.sideEffectPossible, true);
    assert.equal(timedOutMac.retrySafe, false);
    assert.equal(macCancelCount, 1, "macOS JS timeout must actively invoke cancelActive");

    const blockedOp2 = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_identifier: "chk_1",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(blockedOp2.ok, false);
    assert.equal(blockedOp2.errorCode, "control_busy");
    assert.equal(blockedOp2.dispatched, false);
    assert.equal(nativePayloads.length, 2, "must not call native setCheckboxState while op1 is unsettled");

    // Once hanging op1 settles, op3 succeeds cleanly (positive control)
    mode = "ok";
    releaseHangingMac({ ok: false, dispatched: true, outcomeState: "unknown", sideEffectPossible: true, retrySafe: false });
    await Promise.resolve();
    const okAfterDrain = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_identifier: "chk_1",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(okAfterDrain.ok, true);
    assert.equal(okAfterDrain.dispatched, true);

    // Destroyed macOS backend rejects cleanly
    macBackend.destroy();
    const afterDestroy = await macBackend.setCheckboxState({
      pid: 2222,
      expectedForegroundPid: 1111,
      window_title: "Prefs",
      element_title: "Auto Save",
      expectedChecked: false,
      targetChecked: true,
    });
    assert.equal(afterDestroy.ok, false);
    assert.equal(afterDestroy.errorCode, "cancelled");
    assert.equal(afterDestroy.dispatched, false);
  }

  // 2. Windows backend adapter: base64 UTF-8 wire encoding, timeout -> cancel + control_busy, legacy helper mapping, and destroyed guard
  {
    const decodedPayloads = [];
    const writtenCmds = [];
    let winMode = "ok"; // "ok" | "drop" | "legacy_unsupported"
    let lastDroppedId = null;
    let activeProc = null;
    class CheckboxWinProc extends EventEmitter {
      constructor() {
        super();
        activeProc = this;
        this.killed = false;
        this.stdout = new EventEmitter();
        this.stdin = {
          destroyed: false,
          write: (line) => {
            const parts = line.trim().split("\t");
            const [id, cmd, b64] = parts;
            writtenCmds.push(cmd);
            if (cmd === "status") {
              setImmediate(() => {
                this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, directUiCheckboxSupported: true, controlEpoch: 1 } })}\n`);
              });
            } else if (cmd === "cancel") {
              setImmediate(() => {
                this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, cancelSignaled: true, releasedInputs: [] } })}\n`);
              });
            } else if (cmd === "set-checkbox-b64") {
              const payload = decodeWinCheckboxPayload(b64);
              decodedPayloads.push(payload);
              if (winMode === "drop") {
                lastDroppedId = id;
                return;
              }
              if (winMode === "legacy_unsupported") {
                setImmediate(() => {
                  this.stdout.emit("data", `${JSON.stringify({ id, result: { ok: false, errorCode: "invalid_arguments", error: "unsupported command or argument count" } })}\n`);
                });
                return;
              }
              setImmediate(() => {
                this.stdout.emit(
                  "data",
                  `${JSON.stringify({
                    id,
                    result: {
                      ok: true,
                      dispatched: true,
                      changed: true,
                      alreadyInTargetState: false,
                      actualChecked: payload.target_checked,
                      expectedChecked: payload.expected_checked,
                      targetChecked: payload.target_checked,
                      sideEffectPossible: true,
                      retrySafe: false,
                      outcomeState: "verified",
                    },
                  })}\n`,
                );
              });
            }
          },
          end: () => { this.stdin.destroyed = true; },
        };
        setImmediate(() => {
          this.stdout.emit(
            "data",
            `${JSON.stringify({ event: "ready", status: { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, directUiCheckboxSupported: true, controlEpoch: 1 } })}\n`,
          );
        });
      }
      kill() { this.killed = true; }
    }

    const winBackend = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => new CheckboxWinProc(),
    });

    try {
      const okWin = await winBackend.setCheckboxState({
        pid: 4321,
        expectedForegroundPid: 1111,
        window_title: "系统设置\t偏好",
        window_identifier: "WinSettings",
        window_native_handle: 65536,
        element_identifier: "chk_dark_mode",
        element_title: "深色模式",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 300,
      });
      assert.equal(okWin.ok, true);
      assert.equal(okWin.dispatched, true);
      assert.equal(okWin.actualChecked, true);
      assert.equal(decodedPayloads.length, 1);
      assert.equal(decodedPayloads[0].pid, 4321);
      assert.equal(decodedPayloads[0].expected_foreground_pid, 1111);
      assert.equal(decodedPayloads[0].window_title, "系统设置\t偏好");
      assert.equal(decodedPayloads[0].element_title, "深色模式");
      assert.equal(decodedPayloads[0].window_native_handle, 65536);
      assert.equal(decodedPayloads[0].expected_checked, false);
      assert.equal(decodedPayloads[0].target_checked, true);

      // Legacy Windows helper returning invalid_arguments: unsupported command -> unsupported_operation, dispatched: false
      winMode = "legacy_unsupported";
      const legacyRes = await winBackend.setCheckboxState({
        pid: 4321,
        expectedForegroundPid: 1111,
        window_title: "系统设置",
        element_identifier: "chk_dark_mode",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 200,
      });
      assert.equal(legacyRes.ok, false);
      assert.equal(legacyRes.errorCode, "unsupported_operation");
      assert.equal(legacyRes.dispatched, false);

      // Timeout during Windows UIA call MUST send cancel, normalize to outcome_unknown, and block op2 with control_busy
      winMode = "drop";
      const timedOutWin = await winBackend.setCheckboxState({
        pid: 4321,
        expectedForegroundPid: 1111,
        window_title: "系统设置",
        element_identifier: "chk_dark_mode",
        expectedChecked: true,
        targetChecked: false,
        timeoutMs: 200,
      });
      assert.equal(timedOutWin.ok, false);
      assert.equal(timedOutWin.errorCode, "outcome_unknown");
      assert.equal(timedOutWin.dispatched, true);
      assert.equal(timedOutWin.sideEffectPossible, true);
      assert.equal(timedOutWin.retrySafe, false);
      assert.ok(writtenCmds.includes("cancel"), "Windows JS timeout must send cancel to daemon");

      const busyWin = await winBackend.setCheckboxState({
        pid: 4321,
        expectedForegroundPid: 1111,
        window_title: "系统设置",
        element_identifier: "chk_dark_mode",
        expectedChecked: true,
        targetChecked: false,
        timeoutMs: 200,
      });
      assert.equal(busyWin.ok, false);
      assert.equal(busyWin.errorCode, "control_busy");
      assert.equal(busyWin.dispatched, false);

      // Once late reply arrives for timed-out req, next call succeeds (positive control)
      winMode = "ok";
      activeProc.stdout.emit("data", `${JSON.stringify({ id: lastDroppedId, result: { ok: false, dispatched: true, outcomeState: "unknown" } })}\n`);
      const recoveredWin = await winBackend.setCheckboxState({
        pid: 4321,
        expectedForegroundPid: 1111,
        window_title: "系统设置",
        element_identifier: "chk_dark_mode",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 200,
      });
      assert.equal(recoveredWin.ok, true);
      assert.equal(recoveredWin.dispatched, true);
    } finally {
      winBackend.destroy();
    }

    // Destroyed Windows backend rejects without respawning daemon
    const afterWinDestroy = await winBackend.setCheckboxState({
      pid: 4321,
      expectedForegroundPid: 1111,
      window_title: "系统设置",
      element_identifier: "chk_dark_mode",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(afterWinDestroy.ok, false);
    assert.equal(afterWinDestroy.errorCode, "cancelled");
    assert.equal(afterWinDestroy.dispatched, false);
  }
});

test("Windows direct checkbox pre-write cancel/disable gates (S2/S3) and positive dispatch control", async () => {
  const { EventEmitter } = require("node:events");
  const makeStatus = () => ({
    ok: true,
    platform: "win32",
    pid: 999,
    sessionId: 1,
    elevated: false,
    foregroundElevated: false,
    inputDesktopAccessible: true,
    daemonMode: true,
    listenerHealthy: true,
    hooksInstalled: true,
    rawInputInstalled: true,
    faultListenerLost: false,
    directUiCheckboxSupported: true,
    controlEpoch: 1,
    cooldownRemainingMs: 0,
    foregroundWindow: { pid: 4242, app_name: "PinnedApp.exe", title: "Pinned Window", window_id: 101 },
  });

  class WinProc extends EventEmitter {
    constructor(onWrite) {
      super();
      this.killed = false;
      this.stdout = new EventEmitter();
      this.stdin = {
        destroyed: false,
        write: (line) => { onWrite(line, this); return true; },
        end: () => { this.stdin.destroyed = true; },
      };
    }
    emitJson(obj) { this.stdout.emit("data", `${JSON.stringify(obj)}\n`); }
    kill() { this.killed = true; }
  }

  // 1. Positive control + S2A (daemon exit after stdin write -> outcome_unknown, dispatched: true, retry_safe: false)
  {
    let exitOnCheckbox = false;
    let checkboxWrites = 0;
    let enabled = true;
    const winBackend = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        const proc = new WinProc((line, p) => {
          const [id, cmd] = line.trim().split("\t");
          if (cmd === "status") setImmediate(() => p.emitJson({ id, result: makeStatus() }));
          else if (cmd === "foreground") setImmediate(() => p.emitJson({ id, result: { ok: true, foregroundWindow: makeStatus().foregroundWindow } }));
          else if (cmd === "set-checkbox-b64") {
            checkboxWrites += 1;
            if (exitOnCheckbox) {
              setImmediate(() => p.emit("exit", 1, null));
            } else {
              setImmediate(() => p.emitJson({ id, result: { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false } }));
            }
          }
        });
        setImmediate(() => proc.emitJson({ event: "ready", status: makeStatus() }));
        return proc;
      },
    });
    const ctrl = createComputerUseController({
      screen: makeFakeScreen(),
      platform: "win32",
      experimentalDirectUiEnabled: true,
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
        writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
      },
      backendOverride: winBackend,
    });
    try {
      const okPos = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Pinned Window", element_identifier: "chk_ok" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
      });
      assert.equal(okPos.ok, true);
      assert.equal(okPos.dispatched, true);
      assert.equal(okPos.foreground_changed, false);
      assert.equal(checkboxWrites, 1);

      exitOnCheckbox = true;
      const crashRes = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Pinned Window", element_identifier: "chk_ok" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
      });
      assert.equal(crashRes.ok, false);
      assert.equal(crashRes.errorCode, "outcome_unknown");
      assert.equal(crashRes.dispatched, true);
      assert.equal(crashRes.side_effect_possible, true);
      assert.equal(crashRes.retry_safe, false);
    } finally {
      ctrl.destroy();
    }
  }

  // 2. S3A (cancelActive while awaiting daemon ready) -> never writes set-checkbox-b64
  {
    const cmds = [];
    const winBackend = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        const proc = new WinProc((line, p) => {
          const [id, cmd] = line.trim().split("\t");
          cmds.push(cmd);
          if (cmd === "cancel") setImmediate(() => p.emitJson({ id, result: { ok: true, cancelSignaled: true, releasedInputs: [] } }));
        });
        setTimeout(() => proc.emitJson({ event: "ready", status: makeStatus() }), 25);
        return proc;
      },
    });
    try {
      const reqP = winBackend.setCheckboxState({
        pid: 4242,
        expectedForegroundPid: 4242,
        window_title: "Pinned Window",
        element_identifier: "chk_ok",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 300,
      });
      await Promise.resolve();
      const cancelP = winBackend.cancelActive("user_cancel");
      const [reqRes] = await Promise.all([reqP, cancelP]);
      assert.equal(reqRes.ok, false);
      assert.equal(reqRes.errorCode, "cancelled");
      assert.equal(reqRes.dispatched, false);
      assert.equal(cmds.includes("set-checkbox-b64"), false);
    } finally {
      winBackend.destroy();
    }
  }
});

test("B1/B2 regressions: timeout interlock blocks all mouse/key/HUD/cursor until drained, stale reply cannot clear new lock, Windows destroy/legacy/stop-old-proc guards", async () => {
  const { EventEmitter } = require("node:events");

  class SpyWindow {
    constructor(hudOut, cursorOut) {
      this._destroyed = false;
      this._finish = [];
      this.webContents = {
        isDestroyed: () => this._destroyed,
        once: (ev, fn) => { if (ev === "did-finish-load") this._finish.push(fn); },
        send: (ch, payload) => {
          if (ch === "computer-use:hud:update") hudOut.push(payload);
          if (ch === "computer-use:cursor:update") cursorOut.push(payload);
        },
      };
    }
    isDestroyed() { return this._destroyed; }
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setContentProtection() {}
    setBounds() {}
    loadFile() { for (const fn of this._finish.splice(0)) fn(); }
    on() {}
    showInactive() {}
    hide() {}
    destroy() { this._destroyed = true; }
  }

  // 1. B1 macOS: timed-out unsettled checkbox blocks controller & direct adapter mouse/key/checkbox with ZERO HUD/cursor/native calls,
  //    preserves read-only/cancel/release/emergency-stop, and recovers cleanly once drained.
  {
    const hudEvents = [];
    const cursorEvents = [];
    let resolveSlowCheckbox = null;
    let nativeMouseKeyCalls = 0;
    let nativeCheckboxCalls = 0;
    let enabled = true;

    const macBackend = createMacosComputerUseBackend({
      systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => "granted" },
      loadAddon: () => {
        const readSt = () => ({
          ok: true,
          abiVersion: 3,
          accessibilityGranted: true,
          screenRecordingGranted: true,
          listenerHealthy: true,
          faultListenerLost: false,
          sessionLocked: false,
          secureInputActive: false,
          cooldownRemainingMs: 0,
          controlEpoch: 1,
          foregroundWindow: { pid: 4242, app_name: "App", title: "Win" },
        });
        return {
          abiVersion: 3,
          setEventCallback: () => ({ ok: true }),
          getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
          getStatus: readSt,
          getStatusAsync: async () => readSt(),
        startMonitor: async () => ({ ok: true, listenerHealthy: true }),
        stopMonitor: async () => ({ ok: true }),
        cancelActive: () => ({ ok: true, cancelSignaled: true, releasedInputs: [] }),
        emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
        moveMouse: () => { nativeMouseKeyCalls += 1; return { ok: true }; },
        clickMouse: () => { nativeMouseKeyCalls += 1; return { ok: true }; },
        pressKey: () => { nativeMouseKeyCalls += 1; return { ok: true }; },
        setCheckboxState: () => {
          nativeCheckboxCalls += 1;
          if (nativeCheckboxCalls === 1) {
            return new Promise((r) => { resolveSlowCheckbox = r; });
          }
          return Promise.resolve({
            ok: true,
            dispatched: true,
            changed: true,
            actualChecked: true,
            sideEffectPossible: true,
            retrySafe: false,
            outcomeState: "verified",
          });
        },
        };
      },
    });

    class MacSpyWin extends SpyWindow {
      constructor() { super(hudEvents, cursorEvents); }
    }
    const ctrl = createComputerUseController({
      BrowserWindow: MacSpyWin,
      screen: makeFakeScreen(),
      platform: "darwin",
      experimentalDirectUiEnabled: true,
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
        writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
      },
      backendOverride: macBackend,
    });

    try {
      const op1 = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Win", element_identifier: "chk_1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
        timeout_ms: 200,
      });
      assert.equal(op1.ok, false);
      assert.equal(op1.errorCode, "outcome_unknown");
      assert.equal(macBackend.isDirectUiBusy(), true);

      const hudBefore = hudEvents.length;
      const cursorBefore = cursorEvents.length;

      // Controller mouse/key/checkbox ALL blocked BEFORE HUD, AI cursor, or native calls
      const cClick = await ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 100, y: 100 });
      const cMove = await ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 120, y: 120 });
      const cKey = await ctrl.execCommand("press_key", { control_mode: "shared_hardware", key: "Enter" });
      const cCb = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Win", element_identifier: "chk_1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
      });
      for (const r of [cClick, cMove, cKey, cCb]) {
        assert.equal(r.ok, false);
        assert.equal(r.errorCode, "control_busy");
      }
      assert.equal(hudEvents.length, hudBefore, "blocked input must NOT pop HUD");
      assert.equal(cursorEvents.length, cursorBefore, "blocked input must NOT show AI cursor");

      // Direct adapter mouse/key calls ALSO rejected
      assert.equal((await macBackend.moveMouse({ globalLogicalX: 10, globalLogicalY: 10 })).errorCode, "control_busy");
      assert.equal((await macBackend.clickMouse({ globalLogicalX: 10, globalLogicalY: 10 }, { buttonIndex: 0, clickCount: 1, modifierMask: 0 })).errorCode, "control_busy");
      assert.equal((await macBackend.pressKey({ keyCode: 0x24, modifierMask: 0 })).errorCode, "control_busy");
      assert.equal(nativeMouseKeyCalls, 0);
      assert.equal(nativeCheckboxCalls, 1);

      // Read-only & cancel/release channels stay unblocked
      assert.equal((await ctrl.execCommand("screen_info", {})).ok, true);
      assert.equal(macBackend.getStatus().nativeAvailable, true);
      assert.equal(macBackend.cancelActive("probe").ok, true);
      assert.equal((await macBackend.emergencyRelease("probe")).ok, true);

      // Drain slow checkbox -> positive control: mouse_click & checkbox both succeed
      resolveSlowCheckbox({ ok: false, dispatched: true, outcomeState: "unknown", sideEffectPossible: true, retrySafe: false });
      await Promise.resolve();
      assert.equal(macBackend.isDirectUiBusy(), false);
      assert.equal((await ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 100, y: 100 })).ok, true);
      assert.equal(nativeMouseKeyCalls, 1);
      const okCbAfter = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Win", element_identifier: "chk_1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
      });
      assert.equal(okCbAfter.ok, true);
      assert.equal(nativeCheckboxCalls, 2);
    } finally {
      ctrl.destroy();
    }
  }

  // 2. B1 Windows: timeout interlock blocks mouse/key/HUD/cursor with ZERO stdin writes, stale id cannot clear lock, drain recovers
  {
    const hudEvents = [];
    const cursorEvents = [];
    let proc = null;
    let firstCheckboxId = null;
    let enabled = true;
    const makeNewStatus = () => ({
      ok: true,
      platform: "win32",
      pid: 999,
      sessionId: 1,
      elevated: false,
      foregroundElevated: false,
      inputDesktopAccessible: true,
      daemonMode: true,
      listenerHealthy: true,
      hooksInstalled: true,
      rawInputInstalled: true,
      faultListenerLost: false,
      directUiCheckboxSupported: true,
      controlEpoch: 1,
      cooldownRemainingMs: 0,
      foregroundWindow: { pid: 4242, app_name: "App.exe", title: "Win", window_id: 101 },
    });

    const winBackend = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        const p = new EventEmitter();
        p.killed = false;
        p.stdout = new EventEmitter();
        p.written = [];
        p.stdin = {
          destroyed: false,
          write: (line) => {
            p.written.push(line);
            const [id, cmd] = line.trim().split("\t");
            if (cmd === "status") setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: makeNewStatus() })}\n`));
            else if (cmd === "foreground") setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, foregroundWindow: makeNewStatus().foregroundWindow } })}\n`));
            else if (cmd === "cancel") setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, cancelSignaled: true, releasedInputs: [] } })}\n`));
            else if (cmd === "click" || cmd === "move" || cmd === "press") {
              setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true } })}\n`));
            } else if (cmd === "set-checkbox-b64") {
              if (!firstCheckboxId) {
                firstCheckboxId = id; // hold without replying -> triggers JS timeout
              } else {
                setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false } })}\n`));
              }
            }
          },
          end: () => { p.stdin.destroyed = true; },
        };
        p.kill = () => { p.killed = true; };
        proc = p;
        setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ event: "ready", status: makeNewStatus() })}\n`));
        return p;
      },
    });

    class WinSpyWin extends SpyWindow {
      constructor() { super(hudEvents, cursorEvents); }
    }
    const ctrl = createComputerUseController({
      BrowserWindow: WinSpyWin,
      screen: makeFakeScreen(),
      platform: "win32",
      experimentalDirectUiEnabled: true,
      settings: {
        readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
        writeWindowCloseSetting: (p) => { enabled = Boolean(p.computerUseEnabled); },
      },
      backendOverride: winBackend,
    });

    try {
      const op1 = await ctrl.experimentalSetCheckboxState({
        target: { pid: 4242, window_title: "Win", element_identifier: "chk_1" },
        expected_checked: false,
        target_checked: true,
        expected_frame_generation: ctrl.getFrameGeneration(),
        expected_foreground_pid: 4242,
        timeout_ms: 200,
      });
      assert.equal(op1.ok, false);
      assert.equal(op1.errorCode, "outcome_unknown");
      assert.equal(winBackend.isDirectUiBusy(), true);

      const writesBefore = proc.written.length;
      const hudBefore = hudEvents.length;
      const cursorBefore = cursorEvents.length;

      // Controller & direct adapter mouse/key calls ALL rejected with control_busy and ZERO new stdin writes
      assert.equal((await ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 50, y: 50 })).errorCode, "control_busy");
      assert.equal((await ctrl.execCommand("type", { control_mode: "shared_hardware", text: "abc" })).errorCode, "control_busy");
      assert.equal((await winBackend.moveMouse({ globalPhysicalX: 10, globalPhysicalY: 10 })).errorCode, "control_busy");
      assert.equal((await winBackend.pressKey({ keyCode: 0x0d, modifierMask: 0 })).errorCode, "control_busy");
      assert.equal(proc.written.length, writesBefore, "blocked mouse/key calls must write ZERO lines to daemon stdin");
      assert.equal(hudEvents.length, hudBefore);
      assert.equal(cursorEvents.length, cursorBefore);

      // Unrelated stale reply ID MUST NOT clear checkboxInFlight lock
      proc.stdout.emit("data", `${JSON.stringify({ id: "99999", result: { ok: true } })}\n`);
      assert.equal(winBackend.isDirectUiBusy(), true);
      assert.equal((await winBackend.moveMouse({ globalPhysicalX: 10, globalPhysicalY: 10 })).errorCode, "control_busy");

      // Matching late reply drains lock -> positive control succeeds
      proc.stdout.emit("data", `${JSON.stringify({ id: firstCheckboxId, result: { ok: false, dispatched: true, outcomeState: "unknown" } })}\n`);
      assert.equal(winBackend.isDirectUiBusy(), false);
      assert.equal((await ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 50, y: 50 })).ok, true);
    } finally {
      ctrl.destroy();
    }
  }

  // 3. B2 Windows: destroy() prevents ANY re-spawn; old helper omitting directUiCheckboxSupported blocked pre-flight;
  //    stopMonitor() while old process has not exited prevents cross-write & stale stdout/exit cannot clear new lock.
  {
    let spawnCount = 0;
    const procs = [];
    const makeProc = (includeCheckboxCap) => {
      spawnCount += 1;
      const p = new EventEmitter();
      p.killed = false;
      p.stdout = new EventEmitter();
      p.written = [];
      p.lastCheckboxId = null;
      p.stdin = {
        destroyed: false,
        write: (line) => {
          p.written.push(line);
          const [id, cmd] = line.trim().split("\t");
          if (cmd === "status") {
            const st = { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1, ...(includeCheckboxCap ? { directUiCheckboxSupported: true } : {}) };
            setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: st })}\n`));
          } else if (cmd === "set-checkbox-b64") {
            p.lastCheckboxId = id;
          } else if (cmd === "cancel") {
            setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ id, result: { ok: true, cancelSignaled: true, releasedInputs: [] } })}\n`));
          }
        },
        end: () => { p.stdin.destroyed = true; },
      };
      p.kill = () => { p.killed = true; };
      procs.push(p);
      const readyStatus = { ok: true, inputDesktopAccessible: true, listenerHealthy: true, daemonMode: true, controlEpoch: 1, ...(includeCheckboxCap ? { directUiCheckboxSupported: true } : {}) };
      setImmediate(() => p.stdout.emit("data", `${JSON.stringify({ event: "ready", status: readyStatus })}\n`));
      return p;
    };

    // 3a. Legacy helper omitting directUiCheckboxSupported -> blocked pre-flight with ZERO set-checkbox-b64 written
    const legacyWin = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => makeProc(false),
    });
    const legacyOut = await legacyWin.setCheckboxState({
      pid: 4242,
      expectedForegroundPid: 4242,
      window_title: "Win",
      element_identifier: "chk_1",
      expectedChecked: false,
      targetChecked: true,
      timeoutMs: 200,
    });
    assert.equal(legacyOut.ok, false);
    assert.equal(legacyOut.errorCode, "unsupported_operation");
    assert.equal(legacyOut.dispatched, false);
    assert.equal(procs[0].written.some((w) => w.includes("set-checkbox-b64")), false, "legacy helper without directUiCheckboxSupported must be rejected pre-flight");

    // 3b. destroy() prevents re-spawning daemon on startMonitor / moveMouse / setCheckboxState / getStatus
    const spawnsBeforeDestroy = spawnCount;
    legacyWin.destroy();
    assert.equal((await legacyWin.startMonitor({ explicitReset: true })).errorCode, "cancelled");
    assert.equal((await legacyWin.moveMouse({ globalPhysicalX: 1, globalPhysicalY: 1 })).errorCode, "cancelled");
    assert.equal((await legacyWin.setCheckboxState({ pid: 1, window_title: "W", element_title: "E", expectedChecked: false, targetChecked: true })).errorCode, "cancelled");
    assert.equal(legacyWin.getStatus().nativeAvailable, false);
    assert.equal(spawnCount, spawnsBeforeDestroy, "destroy() must never re-spawn daemon");

    // 3c. stopMonitor() while old proc1 has NOT exited yet -> no cross-writes to proc1 & old proc1 stdout/exit cannot clear proc2 lock
    const freshProcs = [];
    const winIso = createWindowsComputerUseBackend({
      fsImpl: { existsSync: () => true },
      useDaemon: true,
      spawnImpl: () => {
        const p = makeProc(true);
        freshProcs.push(p);
        return p;
      },
    });
    try {
      const p1Req = winIso.setCheckboxState({
        pid: 4242,
        expectedForegroundPid: 4242,
        window_title: "Win",
        element_identifier: "chk_1",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 300,
      });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.ok(freshProcs[0].lastCheckboxId, "proc1 received set-checkbox-b64");

      // Stop proc1 WITHOUT emitting exit on proc1 (old process still alive!)
      winIso.stopMonitor();
      const r1Stopped = await p1Req;
      assert.equal(r1Stopped.errorCode, "outcome_unknown");
      assert.equal(r1Stopped.dispatched, true);
      const proc1WritesAfterStop = freshProcs[0].written.length;

      // Start proc2 with new in-flight checkbox
      const p2Req = winIso.setCheckboxState({
        pid: 4242,
        expectedForegroundPid: 4242,
        window_title: "Win",
        element_identifier: "chk_2",
        expectedChecked: false,
        targetChecked: true,
        timeoutMs: 300,
      });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const proc2 = freshProcs[1];
      assert.ok(proc2.lastCheckboxId, "proc2 received set-checkbox-b64");
      assert.equal(winIso.isDirectUiBusy(), true);

      // Late stdout matching proc2's reqId + exit emitted by OLD proc1 MUST NOT clear proc2's lock or receive any new writes
      freshProcs[0].stdout.emit("data", `${JSON.stringify({ id: proc2.lastCheckboxId, result: { ok: true, dispatched: true, actualChecked: true } })}\n`);
      freshProcs[0].emit("exit", 0);
      assert.equal(winIso.isDirectUiBusy(), true, "old proc1 stdout/exit must NOT clear proc2 lock");
      assert.equal(freshProcs[0].written.length, proc1WritesAfterStop, "old proc1 must NEVER receive cross-writes after stopMonitor");

      // Real reply from proc2 resolves p2Req and clears lock cleanly
      proc2.stdout.emit("data", `${JSON.stringify({ id: proc2.lastCheckboxId, result: { ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified", sideEffectPossible: true, retrySafe: false } })}\n`);
      const r2Ok = await p2Req;
      assert.equal(r2Ok.ok, true);
      assert.equal(winIso.isDirectUiBusy(), false);
    } finally {
      winIso.destroy();
    }
  }
});

test("Dual-platform native pointerObservation: strict 8-key schema, micro-movement visibility, fail-closed invalidations, and zero non-checkbox leakage", async () => {
  const {
    POINTER_OBSERVATION_KEYS,
    POINTER_OBSERVATION_INVALID_REASONS,
    normalizePointerObservation,
  } = require("../main/computerUse");

  const assertStrict8Keys = (po) => {
    assert.ok(po && typeof po === "object" && !Array.isArray(po), "pointerObservation must be a plain object");
    assert.deepEqual(Object.keys(po).sort(), [...POINTER_OBSERVATION_KEYS].sort(), "pointerObservation must have EXACTLY the 8 contract keys");
    assert.equal(po.version, 1);
    assert.equal(typeof po.observationValid, "boolean");
    assert.equal(typeof po.windowComplete, "boolean");
    assert.ok(Array.isArray(po.invalidReasons));
    for (const r of po.invalidReasons) {
      assert.ok(POINTER_OBSERVATION_INVALID_REASONS.includes(r), `invalid reason '${r}' must be in fixed enum`);
    }
    if (po.observationValid) {
      assert.equal(po.windowComplete, true);
      assert.deepEqual(po.invalidReasons, []);
      assert.ok(Number.isSafeInteger(po.observedExternalMouseEvents) && po.observedExternalMouseEvents >= 0);
      assert.ok(Number.isSafeInteger(po.observedOwnMouseEchoEvents) && po.observedOwnMouseEchoEvents >= 0);
      assert.ok(Number.isSafeInteger(po.controlEpochDelta) && po.controlEpochDelta >= 0);
      assert.ok(typeof po.netCursorDisplacement === "number" && Number.isFinite(po.netCursorDisplacement) && po.netCursorDisplacement >= 0);
    } else {
      assert.ok(po.invalidReasons.length >= 1, "invalid observation must include at least one fixed invalidReason");
      assert.equal(po.observedExternalMouseEvents, null);
      assert.equal(po.observedOwnMouseEchoEvents, null);
      assert.equal(po.controlEpochDelta, null);
      assert.equal(po.netCursorDisplacement, null);
    }
  };

  // 1. Direct unit tests for normalizePointerObservation
  // 1a. Valid zero-movement & valid bounce-back micro-movement (external mouse events > 0 even with netCursorDisplacement === 0)
  const poZero = normalizePointerObservation({
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: 0,
    observedOwnMouseEchoEvents: 0,
    controlEpochDelta: 0,
    netCursorDisplacement: 0,
  });
  assertStrict8Keys(poZero);
  assert.equal(poZero.observationValid, true);
  assert.equal(poZero.netCursorDisplacement, 0);

  const poBounce = normalizePointerObservation({
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: 3,
    observedOwnMouseEchoEvents: 1,
    controlEpochDelta: 0,
    netCursorDisplacement: 0,
  });
  assertStrict8Keys(poBounce);
  assert.equal(poBounce.observationValid, true);
  assert.equal(poBounce.observedExternalMouseEvents, 3);
  assert.equal(poBounce.observedOwnMouseEchoEvents, 1);

  // 1b. Legacy missing, extra key (e.g. raw coordinates leaked!), missing key, boolean version, negative count, NaN displacement, unknown reason -> ALL fail-closed invalid!
  const invalidPayloads = [
    { name: "missing_legacy", raw: undefined, expectReason: "legacy_backend_missing_evidence" },
    {
      name: "extra_coord_key_rejected",
      raw: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
        cursorX: 100,
      },
      expectReason: "malformed_observation",
    },
    {
      name: "bool_version",
      raw: {
        version: true, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
      expectReason: "malformed_observation",
    },
    {
      name: "negative_count",
      raw: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: -1, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
      expectReason: "malformed_observation",
    },
    {
      name: "nan_displacement",
      raw: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: Number.NaN,
      },
      expectReason: "malformed_observation",
    },
    {
      name: "unknown_reason_string",
      raw: {
        version: 1, observationValid: false, windowComplete: false, invalidReasons: ["custom_freeform_reason"],
        observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null,
      },
      expectReason: "malformed_observation",
    },
    {
      name: "interrupted_or_recovered",
      raw: {
        version: 1, observationValid: false, windowComplete: false, invalidReasons: ["listener_interrupted_or_recovered"],
        observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null,
      },
      expectReason: "listener_interrupted_or_recovered",
    },
  ];
  for (const { name, raw, expectReason } of invalidPayloads) {
    const norm = normalizePointerObservation(raw);
    assertStrict8Keys(norm);
    assert.equal(norm.observationValid, false, `${name}: must be invalid`);
    assert.ok(norm.invalidReasons.includes(expectReason), `${name}: expected '${expectReason}', got ${JSON.stringify(norm.invalidReasons)}`);
  }

  // 2. Controller integration: valid observation passes through; listener fault / legacy missing / throw / non-checkbox isolation
  let faulted = false;
  let nextCbRes = null;
  const fg = { pid: 5000, app_name: "Host", title: "Host" };
  const ctrl = createComputerUseController({
    platform: "darwin",
    screen: makeFakeScreen(),
    settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
    experimentalDirectUiEnabled: true,
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: !faulted,
        faultListenerLost: faulted,
        cooldownRemainingMs: 0,
        controlEpoch: 1,
        foregroundWindow: fg,
      }),
      startMonitor: async () => ({ ok: !faulted, listenerHealthy: !faulted }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => fg,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      moveMouse: async () => ({ ok: true, x: 10, y: 10 }),
      setCheckboxState: async () => {
        if (typeof nextCbRes === "function") return nextCbRes();
        return nextCbRes;
      },
      destroy: () => {},
    },
  });
  try {
    // Observe the cooled-down state after historical preemption (controlEpoch=5, cooldownRemainingMs=0)
    ctrl.getStateSnapshot();
    const makeArgs = () => ({
      target: { pid: 5001, window_title: "Target", element_identifier: "cb1" },
      expected_checked: false,
      target_checked: true,
      expected_frame_generation: ctrl.getFrameGeneration(),
      expected_foreground_pid: 5000,
    });

    // 2a. Valid native observation preserved cleanly
    nextCbRes = {
      ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
      sideEffectPossible: true, retrySafe: false,
      pointerObservation: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
    };
    const rOk = await ctrl.experimentalSetCheckboxState(makeArgs());
    assert.equal(rOk.ok, true);
    assertStrict8Keys(rOk.pointerObservation);
    assert.equal(rOk.pointerObservation.observationValid, true);

    // 2b. Legacy backend omitting pointerObservation -> ok:true semantics preserved, pointerObservation strictly invalid (legacy_backend_missing_evidence)
    nextCbRes = {
      ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
      sideEffectPossible: true, retrySafe: false,
    };
    const rLegacy = await ctrl.experimentalSetCheckboxState(makeArgs());
    assert.equal(rLegacy.ok, true);
    assertStrict8Keys(rLegacy.pointerObservation);
    assert.equal(rLegacy.pointerObservation.observationValid, false);
    assert.ok(rLegacy.pointerObservation.invalidReasons.includes("legacy_backend_missing_evidence"));

    // 2c. Listener fault occurring during dispatch invalidates pointerObservation even if backend claimed valid!
    nextCbRes = () => {
      faulted = true;
      return {
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        sideEffectPossible: true, retrySafe: false,
        pointerObservation: {
          version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
          observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
        },
      };
    };
    const rFaultDuring = await ctrl.experimentalSetCheckboxState(makeArgs());
    faulted = false;
    assertStrict8Keys(rFaultDuring.pointerObservation);
    assert.equal(rFaultDuring.pointerObservation.observationValid, false);
    assert.ok(rFaultDuring.pointerObservation.invalidReasons.includes("listener_faulted"));

    // 2d. Backend throws -> outcome_unknown + pointerObservation invalid with 'exception'
    nextCbRes = () => { throw new Error("boom"); };
    const rThrow = await ctrl.experimentalSetCheckboxState(makeArgs());
    assert.equal(rThrow.ok, false);
    assert.equal(rThrow.errorCode, "outcome_unknown");
    assertStrict8Keys(rThrow.pointerObservation);
    assert.equal(rThrow.pointerObservation.observationValid, false);
    assert.ok(rThrow.pointerObservation.invalidReasons.includes("exception"));

    // 2e. Non-checkbox command (mouse_move) MUST NOT carry pointerObservation
    const rMove = await ctrl.execCommand("mouse_move", {
      control_mode: "shared_hardware",
      x: 10, y: 10, expected_frame_generation: ctrl.getFrameGeneration(), expected_foreground_pid: 5000,
    });
    assert.equal(rMove.ok, true);
    assert.equal(Object.prototype.hasOwnProperty.call(rMove, "pointerObservation"), false);
  } finally {
    ctrl.destroy();
  }

  // 3. macOS adapter: legacy addon without pointerObservation & JS timeout both emit strict 8-key invalid pointerObservation
  let resolveSlowMac = null;
  const macBackend = createMacosComputerUseBackend({
    systemPreferences: { isTrustedAccessibilityClient: () => true },
    loadAddon: () => {
      const readSt = () => ({
        ok: true, abiVersion: 3, accessibilityGranted: true, screenRecordingGranted: true,
        listenerHealthy: true, faultListenerLost: false, controlEpoch: 1, cooldownRemainingMs: 0,
      });
      return {
        abiVersion: 3,
        setEventCallback: () => ({ ok: true }),
        getProcessIdentity: () => ({ ok: true, abiVersion: 3, pid: 1, responsiblePid: 1 }),
        getStatus: readSt,
        getStatusAsync: async () => readSt(),
      startMonitor: async () => ({ ok: true, listenerHealthy: true }),
      stopMonitor: async () => ({ ok: true }),
      cancelActive: () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      setCheckboxState: (args) => {
        if (args.elementIdentifier === "legacy_cb") {
          return Promise.resolve({ ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified" });
        }
        return new Promise((resolve) => { resolveSlowMac = resolve; });
      },
      };
    },
  });
  try {
    const rMacLegacy = await macBackend.setCheckboxState({
      pid: 100, expectedForegroundPid: 100, window_title: "W", element_identifier: "legacy_cb",
      expectedChecked: false, targetChecked: true, timeoutMs: 200,
    });
    assertStrict8Keys(rMacLegacy.pointerObservation);
    assert.equal(rMacLegacy.pointerObservation.observationValid, false);
    assert.ok(rMacLegacy.pointerObservation.invalidReasons.includes("legacy_backend_missing_evidence"));
  } finally {
    if (resolveSlowMac) resolveSlowMac({ ok: false, dispatched: true });
    macBackend.destroy();
  }

  // 4. Windows adapter: non-daemon mode (no WH_MOUSE_LL hooks) ALWAYS forces pointerObservation invalid (listener_unhealthy)
  const winNoDaemon = createWindowsComputerUseBackend({
    fsImpl: { existsSync: () => true },
    useDaemon: false,
    runHelper: () => JSON.stringify({
      ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
      sideEffectPossible: true, retrySafe: false,
      pointerObservation: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
    }),
  });
  try {
    const rWinOneShot = await winNoDaemon.setCheckboxState({
      pid: 200, expectedForegroundPid: 200, window_title: "W", element_identifier: "2001",
      expectedChecked: false, targetChecked: true, timeoutMs: 300,
    });
    assertStrict8Keys(rWinOneShot.pointerObservation);
    assert.equal(rWinOneShot.pointerObservation.observationValid, false);
    assert.ok(rWinOneShot.pointerObservation.invalidReasons.includes("listener_unhealthy"));
  } finally {
    winNoDaemon.destroy();
  }
});

test("Native pointerObservation obsCancelled & 4-scenario boundary regression (macos.mm & windows.cc): historical preemption vs explicit cancel vs in-window movement vs listener fault", async () => {
  const macSrc = fs.readFileSync(path.resolve(__dirname, "../native/computer-use/macos.mm"), "utf8");
  const winSrc = fs.readFileSync(path.resolve(__dirname, "../native/computer-use/windows.cc"), "utf8");

  // 1. Constrain native C++/ObjC++ source directly so obsCancelled NEVER regresses to reading global gCancelRequested
  //    and checkbox paths NEVER clear global gCancelRequested or add post-readback sync fences/sleeps.
  const extractObsSection = (src, startMarker, endMarker, label) => {
    const s = src.indexOf(startMarker);
    assert.ok(s >= 0, `${label}: missing start marker '${startMarker}'`);
    const e = src.indexOf(endMarker, s);
    assert.ok(e > s, `${label}: missing end marker '${endMarker}'`);
    return src.slice(s, e);
  };

  const macCbObs = extractObsSection(
    macSrc,
    "// 5. Direct native pointer observation pre-window snapshot",
    "if (actErr != kAXErrorSuccess)",
    "macos.mm",
  );
  const winCbObs = extractObsSection(
    winSrc,
    "// 5. Direct native pointer observation pre-window snapshot",
    "const std::string dispatchErr =",
    "windows.cc",
  );

  for (const [label, block] of [["macos.mm", macCbObs], ["windows.cc", winCbObs]]) {
    const obsCancelledLine = block.split(/\r?\n/).find((l) => l.includes("const bool obsCancelled ="));
    assert.ok(obsCancelledLine, `${label}: must define const bool obsCancelled`);
    assert.ok(
      obsCancelledLine.includes("gCancelSeq.load") && obsCancelledLine.includes("expectedCancelSeq"),
      `${label}: obsCancelled must check gCancelSeq against expectedCancelSeq, got: ${obsCancelledLine}`,
    );
    assert.equal(
      obsCancelledLine.includes("gCancelRequested"),
      false,
      `${label}: obsCancelled must NOT read global gCancelRequested (historical preemption breaks clean runs)`,
    );
    assert.ok(
      block.includes("const uint64_t obsPreEpoch = enqueueEpoch;"),
      `${label}: obsPreEpoch must anchor to CAS-verified enqueueEpoch`,
    );
    assert.equal(
      block.includes("gCancelRequested.store(false"),
      false,
      `${label}: checkbox observation path must NEVER clear global gCancelRequested`,
    );
    // Verify NO trailing-event sleep/wait/fence is injected between post-readback and obsPost sampling
    const postIdx = block.indexOf("Direct native pointer observation post-window snapshot");
    const reasonsIdx = block.indexOf("std::vector<std::string> reasons;");
    assert.ok(postIdx >= 0 && reasonsIdx > postIdx, `${label}: missing post-window snapshot block`);
    const postBlock = block.slice(postIdx, reasonsIdx);
    assert.equal(/\bsleep_for\b|\bSleep\s*\(|\busleep\s*\(|\bCFRunLoopRunInMode\b/.test(postBlock), false, `${label}: must not add sleep/sync fence before obsPost`);
  }

  // Also verify SetCheckboxState (macOS) & RunUiaCheckboxWorker (Windows) NEVER clear gCancelRequested anywhere
  const macSetCbFn = macSrc.slice(macSrc.indexOf("napi_value SetCheckboxState("));
  assert.equal(macSetCbFn.includes("gCancelRequested.store(false"), false, "macos.mm SetCheckboxState must never clear gCancelRequested");
  const winRunUiaFn = extractObsSection(winSrc, "std::string RunUiaCheckboxWorker(", "std::string HandleSetCheckboxCommand(", "windows.cc");
  assert.equal(winRunUiaFn.includes("gCancelRequested.store(false"), false, "windows.cc RunUiaCheckboxWorker must never clear gCancelRequested");

  // 2. Verify all 4 behavioral scenarios end-to-end through ComputerUseController + pointerObservation normalization:
  //    (a) Historical preemption after cooldown cleared -> observationValid: true (NOT cancelled)
  //    (b) Explicit cancel during this round -> observationValid: false with 'cancelled'
  //    (c) In-window user mouse movement (no explicit cancel, no fault) -> observationValid: true with real non-zero movement metrics
  //    (d) Listener fault during window -> observationValid: false with 'listener_faulted' (NOT 'cancelled')
  let mockEpoch = 5; // simulates historical user preemptions that already cooled down (cooldownRemainingMs === 0)
  let mockFaulted = false;
  let mockCbImpl = null;
  const fg = { pid: 6100, app_name: "Host", title: "Host" };
  const ctrl = createComputerUseController({
    platform: "darwin",
    screen: makeFakeScreen(),
    settings: { readWindowCloseSetting: () => ({ computerUseEnabled: true }), writeWindowCloseSetting: () => {} },
    experimentalDirectUiEnabled: true,
    backendOverride: {
      getStatus: () => ({
        nativeAvailable: true,
        accessibility: { granted: true, status: "granted" },
        screenRecording: { granted: true, status: "granted" },
        listenerHealthy: !mockFaulted,
        faultListenerLost: mockFaulted,
        cooldownRemainingMs: 0,
        controlEpoch: mockEpoch,
        foregroundWindow: fg,
      }),
      startMonitor: async () => ({ ok: !mockFaulted, listenerHealthy: !mockFaulted }),
      stopMonitor: async () => ({ ok: true }),
      getForegroundWindow: async () => fg,
      cancelActive: async () => ({ ok: true, releasedInputs: [] }),
      emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
      setCheckboxState: async (payload) => mockCbImpl(payload),
      destroy: () => {},
    },
  });

  try {
    // Observe the cooled-down state after historical preemption (controlEpoch=5, cooldownRemainingMs=0)
    ctrl.getStateSnapshot();
    const makeArgs = () => ({
      target: { pid: 6101, window_title: "Target", element_identifier: "cb1" },
      expected_checked: false,
      target_checked: true,
      expected_frame_generation: ctrl.getFrameGeneration(),
      expected_foreground_pid: 6100,
    });

    // (a) Historical preemption already cooled down -> valid clean observation
    mockCbImpl = async () => ({
      ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
      sideEffectPossible: true, retrySafe: false,
      pointerObservation: {
        version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
        observedExternalMouseEvents: 0, observedOwnMouseEchoEvents: 0, controlEpochDelta: 0, netCursorDisplacement: 0,
      },
    });
    const rHistorical = await ctrl.experimentalSetCheckboxState(makeArgs());
    assert.equal(rHistorical.ok, true);
    assert.equal(rHistorical.pointerObservation.observationValid, true);
    assert.deepEqual(rHistorical.pointerObservation.invalidReasons, []);
    assert.equal(rHistorical.pointerObservation.controlEpochDelta, 0);
    assert.equal(rHistorical.pointerObservation.observedExternalMouseEvents, 0);

    // (b) Explicit cancel during this round -> invalid with 'cancelled'
    let releaseCancelCb = null;
    mockCbImpl = async () => {
      await new Promise((r) => { releaseCancelCb = r; });
      return {
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        sideEffectPossible: true, retrySafe: false,
        pointerObservation: {
          version: 1, observationValid: false, windowComplete: false, invalidReasons: ["cancelled"],
          observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null,
        },
      };
    };
    const pCancel = ctrl.experimentalSetCheckboxState(makeArgs(), { taskId: "obs-cancel-task" });
    await new Promise((r) => setImmediate(r));
    await ctrl.cancelActiveInput("obs-cancel-task", "user_cancel");
    releaseCancelCb();
    const rCancel = await pCancel;
    assert.equal(rCancel.pointerObservation.observationValid, false);
    assert.ok(rCancel.pointerObservation.invalidReasons.includes("cancelled"));

    // (c) In-window user mouse movement (no explicit cancel, listener healthy) -> observationValid: true, exposes real movement!
    mockCbImpl = async () => {
      mockEpoch += 1; // user moved mouse across preemption threshold mid-window
      return {
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        sideEffectPossible: true, retrySafe: false,
        pointerObservation: {
          version: 1, observationValid: true, windowComplete: true, invalidReasons: [],
          observedExternalMouseEvents: 4, observedOwnMouseEchoEvents: 0, controlEpochDelta: 1, netCursorDisplacement: 14.25,
        },
      };
    };
    const rUserMove = await ctrl.experimentalSetCheckboxState(makeArgs());
    assert.equal(rUserMove.ok, true);
    assert.equal(rUserMove.pointerObservation.observationValid, true);
    assert.deepEqual(rUserMove.pointerObservation.invalidReasons, []);
    assert.equal(rUserMove.pointerObservation.observedExternalMouseEvents, 4);
    assert.equal(rUserMove.pointerObservation.controlEpochDelta, 1);
    assert.equal(rUserMove.pointerObservation.netCursorDisplacement, 14.25);

    // (d) Listener fault during window -> observationValid: false with 'listener_faulted' (NOT 'cancelled')
    mockCbImpl = async () => {
      mockFaulted = true;
      return {
        ok: true, dispatched: true, changed: true, actualChecked: true, outcomeState: "verified",
        sideEffectPossible: true, retrySafe: false,
        pointerObservation: {
          version: 1, observationValid: false, windowComplete: false, invalidReasons: ["listener_faulted", "listener_unhealthy"],
          observedExternalMouseEvents: null, observedOwnMouseEchoEvents: null, controlEpochDelta: null, netCursorDisplacement: null,
        },
      };
    };
    const rFault = await ctrl.experimentalSetCheckboxState(makeArgs());
    mockFaulted = false;
    assert.equal(rFault.pointerObservation.observationValid, false);
    assert.ok(rFault.pointerObservation.invalidReasons.includes("listener_faulted"));
    assert.equal(rFault.pointerObservation.invalidReasons.includes("cancelled"), false);
  } finally {
    ctrl.destroy();
  }
});

for (const testPlatform of ["darwin", "win32"]) {
  test(`Idle & busy user_preempted burst decoupling (${testPlatform}): 0 idle IPC/queries/timers, 1 busy broadcast, safety & scoped takeover immediate`, async () => {
    let emitEvent = null;
    let getStatusCalls = 0;
    let readSettingCalls = 0;
    let getAllDisplaysCalls = 0;
    let stateChangedEvents = [];
    let activityEvents = [];
    let mockEpoch = 1;
    let mockCooldownMs = 0;
    let mockFaulted = false;
    let releasePendingClick = null;
    let releaseScopedOp = null;
    let drainTakeoverCalls = 0;
    let scopedSignalSeq = 0;
    let pendingScopedSignals = [];

    const createdWindows = [];
    class MockOverlayWindow {
      constructor(opts = {}) {
        this.opts = opts;
        this.title = opts.title || "";
        this._visible = false;
        this._destroyed = false;
        this._listeners = new Map();
        this.hideCalls = 0;
        this.showCalls = 0;
        this.isDestroyedCalls = 0;
        this.isVisibleCalls = 0;
        this.throwOnSend = false;
        this.throwOnHide = false;
        this.sent = [];
        this.webContents = {
          id: createdWindows.length + 100,
          _listeners: new Map(),
          isDestroyed: () => this._destroyed,
          once: (ev, fn) => {
            if (!this.webContents._listeners.has(ev)) this.webContents._listeners.set(ev, []);
            this.webContents._listeners.get(ev).push(fn);
          },
          send: (channel, payload) => {
            if (this.throwOnSend) {
              throw new Error("simulated_cursor_ipc_send_failure");
            }
            this.sent.push({ channel, payload });
          },
        };
        createdWindows.push(this);
      }
      isDestroyed() {
        this.isDestroyedCalls += 1;
        return this._destroyed;
      }
      isVisible() {
        this.isVisibleCalls += 1;
        return this._visible;
      }
      setIgnoreMouseEvents() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      setBounds() {}
      getNativeWindowHandle() { return Buffer.alloc(8); }
      loadFile() {
        const fns = this.webContents._listeners.get("did-finish-load") || [];
        this.webContents._listeners.set("did-finish-load", []);
        for (const fn of fns) fn();
      }
      showInactive() {
        this.showCalls += 1;
        this._visible = true;
      }
      show() {
        this.showCalls += 1;
        this._visible = true;
      }
      hide() {
        this.hideCalls += 1;
        if (this.throwOnHide) {
          throw new Error("simulated_cursor_hide_failure");
        }
        this._visible = false;
      }
      on(ev, fn) {
        if (!this._listeners.has(ev)) this._listeners.set(ev, []);
        this._listeners.get(ev).push(fn);
      }
      destroy() {
        this._destroyed = true;
        this._visible = false;
      }
    }

    const mockMainWin = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: (channel, payload) => {
          if (channel === "computer-use:state-changed") stateChangedEvents.push(payload);
          if (channel === "computer-use:activity") activityEvents.push(payload);
        },
      },
    };

    const mockDisplay = {
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    };

    const ctrl = createComputerUseController({
      platform: testPlatform,
      appRoot: path.resolve(__dirname, ".."),
      BrowserWindow: MockOverlayWindow,
      getMainWindow: () => mockMainWin,
      hudAutoHideMs: 25,
      cursorAutoHideMs: 25,
      preemptStopGraceMs: 200,
      multiSessionDirectUiEnabled: true,
      settings: {
        readWindowCloseSetting: () => {
          readSettingCalls += 1;
          return { computerUseEnabled: true };
        },
        writeWindowCloseSetting: () => {},
      },
      screen: {
        getPrimaryDisplay: () => mockDisplay,
        getAllDisplays: () => {
          getAllDisplaysCalls += 1;
          return [mockDisplay];
        },
        on: () => {},
        removeListener: () => {},
      },
      backendOverride: ({ onEvent }) => {
        emitEvent = onEvent;
        return {
          getStatus: () => {
            getStatusCalls += 1;
            return {
              supported: true,
              platform: testPlatform,
              accessibility: true,
              screenRecording: true,
              nativeReady: true,
              listenerHealthy: !mockFaulted,
              faultListenerLost: mockFaulted,
              controlEpoch: mockEpoch,
              cooldownRemainingMs: mockCooldownMs,
              sessionLocked: false,
              capabilities: {
                canMovePointer: true,
                canClick: true,
                canScroll: true,
                canType: true,
                canDrag: true,
                canObservePointer: true,
                canDirectUiCheckbox: true,
                canScopedDirectUiConcurrent: true,
              },
            };
          },
          startMonitor: async () => ({ ok: !mockFaulted, listenerHealthy: !mockFaulted }),
          stopMonitor: async () => ({ ok: true }),
          getForegroundWindow: async () => ({
            pid: 9000,
            window_id: 99000,
            window_title: "Human App",
            app_name: "HumanApp",
          }),
          getPointerTargetWindow: async () => ({
            valid: true,
            pid: 9101,
            window_id: 4101,
          }),
          supportsConcurrentDirectUi: () => true,
          setScopedTakeoverWatch: () => ({ ok: true, watchActive: true, monitorGen: 1, latestSeq: scopedSignalSeq }),
          drainTakeoverSignals: async () => {
            drainTakeoverCalls += 1;
            const out = pendingScopedSignals.splice(0, pendingScopedSignals.length);
            return {
              ok: true,
              monitorGen: 1,
              nextSeq: scopedSignalSeq,
              latestSeq: scopedSignalSeq,
              overflowed: false,
              monitorGenMismatch: false,
              signals: out,
            };
          },
          cancelActive: async () => ({ ok: true, releasedInputs: [] }),
          emergencyRelease: async () => ({ ok: true, releasedInputs: [] }),
          moveMouse: async () => ({ ok: true }),
          clickMouse: async () => {
            await new Promise((r) => { releasePendingClick = r; });
            return { ok: false, errorCode: "user_preempted", retryAfterMs: 1200 };
          },
          setScopedCheckboxState: async () => {
            await new Promise((r) => { releaseScopedOp = r; });
            return {
              ok: false,
              errorCode: "human_window_priority",
              dispatched: false,
              outcomeState: "rejected_before_dispatch",
              sideEffectPossible: false,
              retrySafe: true,
            };
          },
          cancelScopedDirectUi: async () => {
            if (releaseScopedOp) releaseScopedOp();
            return { ok: true, matched: true };
          },
          destroy: () => {},
        };
      },
    });

    const resetCounters = () => {
      getStatusCalls = 0;
      readSettingCalls = 0;
      getAllDisplaysCalls = 0;
      stateChangedEvents = [];
      activityEvents = [];
      for (const w of createdWindows) {
        w.hideCalls = 0;
        w.isDestroyedCalls = 0;
        w.isVisibleCalls = 0;
        w.sent = [];
      }
    };

    try {
      // 1. Warm up HUD & AI cursor via a real mouse_move, then let both auto-hide
      const moveRes = await ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 40, y: 40 });
      assert.equal(moveRes.ok, true);
      await new Promise((r) => setTimeout(r, 60));

      const cursorWin = createdWindows.find((w) => w.title === "Flops AI Visual Indicator");
      assert.ok(cursorWin, "AI cursor window should have been created during warm-up");
      assert.equal(cursorWin.isVisible(), false, "AI cursor should be hidden after auto-hide");
      assert.equal(ctrl.getHudObservationInternal().hud_mode, "hidden", "HUD should be hidden after auto-hide");

      // 2. Idle 1,000 user_preempted burst (post-warm-up) -> ZERO expensive calls, ZERO IPC, ZERO repeat hides/timers
      resetCounters();
      const frameBeforeIdle = ctrl.getFrameGeneration();
      for (let i = 0; i < 1000; i += 1) {
        mockEpoch += 1;
        emitEvent({
          event: "user_preempted",
          preemptKind: i % 2 === 0 ? "mouse_move" : "keyboard",
          controlEpoch: mockEpoch,
          retryAfterMs: 1500,
        });
      }
      assert.equal(getStatusCalls, 0, `${testPlatform}: idle burst must trigger 0 getStatus calls`);
      assert.equal(readSettingCalls, 0, `${testPlatform}: idle burst must trigger 0 readWindowCloseSetting calls`);
      assert.equal(getAllDisplaysCalls, 0, `${testPlatform}: idle burst must trigger 0 getAllDisplays calls`);
      assert.equal(stateChangedEvents.length, 0, `${testPlatform}: idle burst must trigger 0 state-changed IPC`);
      assert.equal(activityEvents.length, 0, `${testPlatform}: idle burst must trigger 0 activity IPC`);
      for (const w of createdWindows) {
        assert.equal(w.hideCalls, 0, `${testPlatform}: idle burst must trigger 0 repeat hide() on ${w.title}`);
        assert.equal(w.sent.length, 0, `${testPlatform}: idle burst must trigger 0 IPC sends on ${w.title}`);
      }
      assert.equal(cursorWin.isDestroyedCalls, 0, `${testPlatform}: idle burst must trigger 0 cursorWin.isDestroyed() queries`);
      assert.equal(cursorWin.isVisibleCalls, 0, `${testPlatform}: idle burst must trigger 0 cursorWin.isVisible() queries`);

      // Wait to confirm NO delayed backfill timer fires after idle burst
      await new Promise((r) => setTimeout(r, 45));
      assert.equal(getStatusCalls, 0, `${testPlatform}: no backfill timer getStatus`);
      assert.equal(readSettingCalls, 0, `${testPlatform}: no backfill timer readWindowCloseSetting`);
      assert.equal(getAllDisplaysCalls, 0, `${testPlatform}: no backfill timer getAllDisplays`);
      assert.equal(stateChangedEvents.length, 0, `${testPlatform}: no backfill timer state-changed`);
      assert.equal(cursorWin.isDestroyedCalls, 0, `${testPlatform}: no backfill timer cursorWin.isDestroyed()`);
      assert.equal(cursorWin.isVisibleCalls, 0, `${testPlatform}: no backfill timer cursorWin.isVisible()`);

      // 2b. hideAiCursor exception resilience:
      //     (i) webContents.send throwing MUST still execute cursorWindow.hide() independently (no stranded visible cursor)
      //     (ii) cursorWindow.hide() throwing MUST keep cursorVisible=true so the next hideAiCursor() retries and succeeds,
      //          and subsequent 1000 idle events return to 0 window queries & 0 hide()!
      const moveResSendFail = await ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 45, y: 45 });
      assert.equal(moveResSendFail.ok, true);
      assert.equal(cursorWin._visible, true);
      resetCounters();
      cursorWin.throwOnSend = true;
      emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: ++mockEpoch, retryAfterMs: 1200 });
      cursorWin.throwOnSend = false;
      assert.equal(cursorWin.hideCalls, 1, `${testPlatform}: IPC send throw must NOT skip independent cursorWindow.hide()`);
      assert.equal(cursorWin._visible, false, `${testPlatform}: cursor window must actually be hidden after IPC send error`);

      const moveResHideFail = await ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 48, y: 48 });
      assert.equal(moveResHideFail.ok, true);
      assert.equal(cursorWin._visible, true);
      resetCounters();
      cursorWin.throwOnHide = true;
      emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: ++mockEpoch, retryAfterMs: 1200 });
      assert.equal(cursorWin.hideCalls, 1, `${testPlatform}: first hide attempt should have run and thrown`);
      assert.equal(cursorWin._visible, true, `${testPlatform}: cursor still visible after failed hide`);
      // Next event MUST retry hide() and succeed once throwOnHide clears!
      cursorWin.throwOnHide = false;
      emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: ++mockEpoch, retryAfterMs: 1200 });
      assert.equal(cursorWin.hideCalls, 2, `${testPlatform}: failed hide must allow retry on subsequent hideAiCursor`);
      assert.equal(cursorWin._visible, false, `${testPlatform}: cursor must be hidden after retry`);
      // After successful retry, 1000 idle events must again make 0 window queries & 0 hides!
      resetCounters();
      for (let i = 0; i < 1000; i += 1) {
        emitEvent({ event: "user_preempted", preemptKind: "mouse_move", controlEpoch: ++mockEpoch, retryAfterMs: 1200 });
      }
      assert.equal(cursorWin.isDestroyedCalls, 0, `${testPlatform}: post-retry idle burst must trigger 0 cursorWin.isDestroyed()`);
      assert.equal(cursorWin.isVisibleCalls, 0, `${testPlatform}: post-retry idle burst must trigger 0 cursorWin.isVisible()`);
      assert.equal(cursorWin.hideCalls, 0, `${testPlatform}: post-retry idle burst must trigger 0 cursorWin.hide()`);
      assert.equal(cursorWin.sent.length, 0, `${testPlatform}: post-retry idle burst must trigger 0 cursorWin IPC sends`);

      // Safety fences & live explicit queries still work immediately!
      const frameAfterIdle = ctrl.getFrameGeneration();
      assert.notEqual(frameAfterIdle, frameBeforeIdle, "idle user_preempted must still advance frame_generation");

      const staleRes = await ctrl.execCommand("mouse_move", {
        control_mode: "shared_hardware",
        x: 50,
        y: 50,
        expected_frame_generation: frameBeforeIdle,
      });
      assert.equal(staleRes.ok, false);
      assert.equal(staleRes.errorCode, "stale_frame_generation");

      mockCooldownMs = 1200;
      const cooldownRes = await ctrl.execCommand("mouse_move", { control_mode: "shared_hardware", x: 50, y: 50 });
      assert.equal(cooldownRes.ok, false);
      assert.equal(cooldownRes.errorCode, "user_cooldown_active");
      mockCooldownMs = 0;

      // Explicit state query / screen_info remains live
      resetCounters();
      const snap = ctrl.getStateSnapshot();
      assert.equal(snap.ok, true);
      assert.ok(getStatusCalls >= 1, "explicit getStateSnapshot must call live getStatus");
      assert.ok(readSettingCalls >= 1, "explicit getStateSnapshot must read live enabled setting");
      assert.ok(getAllDisplaysCalls >= 1, "explicit getStateSnapshot must enumerate live displays");

      resetCounters();
      const infoRes = await ctrl.execCommand("screen_info", {});
      assert.equal(infoRes.ok, true);
      assert.ok(getStatusCalls >= 1, "explicit screen_info must call live getStatus");

      // 3. Busy 1,000 user_preempted burst during in-flight activeInputTask -> ONCE, not 1,000!
      const clickPromise = ctrl.execCommand("mouse_click", { control_mode: "shared_hardware", x: 100, y: 100 }, { taskId: "busy-burst-1" });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      assert.ok(releasePendingClick, "mouse_click should be in flight");
      assert.equal(ctrl.getHudObservationInternal().hud_mode, "active");
      assert.equal(cursorWin.isVisible(), true);

      resetCounters();
      for (let i = 0; i < 1000; i += 1) {
        mockEpoch += 1;
        emitEvent({
          event: "user_preempted",
          preemptKind: "mouse_move",
          controlEpoch: mockEpoch,
          retryAfterMs: 1200,
        });
      }
      assert.equal(activityEvents.length, 1, `${testPlatform}: busy burst must record user_preempted ONCE`);
      assert.equal(activityEvents[0].command, "user_preempted");
      assert.equal(stateChangedEvents.length, 1, `${testPlatform}: busy burst must broadcast state ONCE`);
      assert.equal(getStatusCalls, 1, `${testPlatform}: busy burst must call getStatus ONCE`);
      assert.equal(cursorWin.hideCalls, 1, `${testPlatform}: busy burst must hide AI cursor ONCE`);
      assert.equal(ctrl.getHudObservationInternal().hud_mode, "preempt_grace", "HUD must immediately enter preempt_grace");

      releasePendingClick();
      const clickRes = await clickPromise;
      assert.equal(clickRes.ok, false);
      assert.equal(clickRes.errorCode, "user_preempted");

      // 4. listener_fault while idle STILL broadcasts immediately (never suppressed)
      resetCounters();
      mockFaulted = true;
      mockEpoch += 1;
      const frameBeforeFault = ctrl.getFrameGeneration();
      emitEvent({
        event: "listener_fault",
        controlEpoch: mockEpoch,
        errorCode: "input_listener_unavailable",
      });
      assert.notEqual(ctrl.getFrameGeneration(), frameBeforeFault);
      assert.equal(stateChangedEvents.length, 1, `${testPlatform}: listener_fault must broadcast immediately`);
      assert.equal(stateChangedEvents[0].control_state, "fault_listener_lost");
      mockFaulted = false;

      // 5. Concurrent scoped Direct-UI active -> user_preempted immediately triggers per-window takeover WITHOUT state-changed storm
      const scopedOwner = { account_id: "acct-1", conversation_id: "conv-burst-a" };
      const scopedTarget = {
        pid: 9101,
        window_title: "Target A",
        window_identifier: "win-burst-a",
        ...(testPlatform === "darwin" ? { window_number: 4101 } : { window_native_handle: 4101 }),
        allowed_element_identifiers: ["cb-a"],
      };
      const bindRes = ctrl.bindTrustedDirectUiSession({
        sessionOwner: scopedOwner,
        target: scopedTarget,
      });
      assert.equal(bindRes.ok, true, `bindTrustedDirectUiSession failed: ${JSON.stringify(bindRes)}`);

      const scopedPromise = ctrl.executeScopedDirectUiCheckbox({
        target: { ...scopedTarget, element_identifier: "cb-a" },
        expected_frame_generation: bindRes.session_frame_generation,
        expected_checked: false,
        target_checked: true,
      }, { sessionOwner: scopedOwner, bindingId: bindRes.binding_id, taskId: "scoped-burst-1" });

      for (let t = 0; t < 40 && !releaseScopedOp; t += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      assert.ok(releaseScopedOp, "scoped Direct-UI op should be in flight");

      resetCounters();
      const drainsBefore = drainTakeoverCalls;
      scopedSignalSeq += 1;
      pendingScopedSignals.push({
        seq: scopedSignalSeq,
        kind: "mouse_button",
        point: { x: 100, y: 100 },
        hitWindow: { valid: true, pid: 9101, window_id: 4101 },
        fgWindow: { pid: 9000, window_id: 99000 },
      });
      emitEvent({
        event: "user_preempted",
        preemptKind: "mouse_button",
        controlEpoch: ++mockEpoch,
        retryAfterMs: 1200,
      });

      const scopedRes = await scopedPromise;
      assert.equal(scopedRes.ok, false);
      assert.ok(drainTakeoverCalls > drainsBefore, `${testPlatform}: scoped takeover must drain immediately on user_preempted`);
      assert.equal(stateChangedEvents.length, 0, `${testPlatform}: scoped takeover must not trigger idle broadcastState storm`);
    } finally {
      ctrl.destroy();
    }
  });
}
