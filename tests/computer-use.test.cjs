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
      getStatus: () => ({
        ok: true,
        pid: 123,
        processPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        responsiblePid: 123,
        responsiblePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
        accessibilityGranted,
        screenRecordingGranted,
        cursorX: 42,
        cursorY: 84,
      }),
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
