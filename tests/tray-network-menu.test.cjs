"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const trayMenu = require("../main/trayMenu");

const findById = (items, id) => items.find((item) => item.id === id);

test("tray menu template reflects off, active, pending-restart, and unavailable states", () => {
  const offItems = trayMenu.buildTrayMenuTemplate({
    isRuntimeRunning: true,
    floatBallOn: false,
    networkState: { version: 1, saved: false, gui_effective: false, core_effective: false, error: null },
  });
  const offToggle = findById(offItems, "network-enhancement-toggle");
  assert.equal(offToggle.type, "checkbox");
  assert.equal(offToggle.checked, false);
  assert.equal(offToggle.enabled, true);
  assert.equal(offToggle.label, "网络增强");
  assert.match(findById(offItems, "network-enhancement-status").label, /已关闭/);
  assert.equal(findById(offItems, "network-enhancement-restart"), undefined);

  const onItems = trayMenu.buildTrayMenuTemplate({
    isRuntimeRunning: true,
    floatBallOn: true,
    networkState: { version: 1, saved: true, gui_effective: true, core_effective: true, error: null },
  });
  const onToggle = findById(onItems, "network-enhancement-toggle");
  assert.equal(onToggle.checked, true);
  assert.equal(onToggle.label, "网络增强");
  assert.match(findById(onItems, "network-enhancement-status").label, /已开启/);
  assert.equal(findById(onItems, "network-enhancement-restart"), undefined);
  assert.match(
    trayMenu.buildTrayTooltip(true, { saved: true, gui_effective: true, core_effective: true }),
    /网络增强：已开启/,
  );

  const pendingItems = trayMenu.buildTrayMenuTemplate({
    isRuntimeRunning: true,
    floatBallOn: false,
    networkState: { version: 1, saved: true, gui_effective: false, core_effective: true, error: null },
  });
  assert.equal(findById(pendingItems, "network-enhancement-toggle").checked, true);
  assert.match(findById(pendingItems, "network-enhancement-toggle").label, /待重启生效/);
  assert.match(findById(pendingItems, "network-enhancement-status").label, /已保存开启.*GUI 关闭.*Core 开启/);
  const restartItem = findById(pendingItems, "network-enhancement-restart");
  assert.equal(restartItem.enabled, true);
  assert.match(restartItem.label, /立即重启/);
  assert.match(
    trayMenu.buildTrayTooltip(true, { saved: true, gui_effective: false, core_effective: false }),
    /待重启生效/,
  );

  const unavailableItems = trayMenu.buildTrayMenuTemplate({
    isRuntimeRunning: true,
    floatBallOn: false,
    networkState: { error: "Core 不支持网络设置，请升级 Core", gui_effective: null },
  });
  assert.equal(findById(unavailableItems, "network-enhancement-toggle"), undefined);
  const unavailItem = findById(unavailableItems, "network-enhancement-unavailable");
  assert.equal(unavailItem.type, undefined);
  assert.equal(unavailItem.enabled, true);
  assert.match(unavailItem.label, /不可用/);
  assert.match(findById(unavailableItems, "network-enhancement-status").label, /无法读取设置/);

  const stoppedItems = trayMenu.buildTrayMenuTemplate({
    isRuntimeRunning: false,
    floatBallOn: false,
    networkState: { saved: false, gui_effective: false, core_effective: false, error: null },
  });
  assert.equal(findById(stoppedItems, "network-enhancement-toggle"), undefined);
  assert.match(findById(stoppedItems, "network-enhancement-status").label, /Core 未运行/);
});

test("applyTrayMenuForPlatform keeps click/right-click on win32/darwin and binds setContextMenu on linux", () => {
  const calls = [];
  const fakeTray = { setContextMenu: (m) => calls.push(m) };
  const fakeMenu = { id: "menu" };

  trayMenu.applyTrayMenuForPlatform({ tray: fakeTray, menu: fakeMenu, platform: "win32" });
  trayMenu.applyTrayMenuForPlatform({ tray: fakeTray, menu: fakeMenu, platform: "darwin" });
  assert.equal(calls.length, 0);

  trayMenu.applyTrayMenuForPlatform({ tray: fakeTray, menu: fakeMenu, platform: "linux" });
  assert.deepEqual(calls, [fakeMenu]);
});

test("menu token changes only when tray-visible state changes", () => {
  const base = {
    isRuntimeRunning: true,
    floatBallOn: false,
    networkState: { saved: false, gui_effective: false, core_effective: false, error: null },
    busy: null,
  };
  const t1 = trayMenu.buildTrayMenuToken(base);
  const t2 = trayMenu.buildTrayMenuToken({ ...base, networkState: { ...base.networkState } });
  const t3 = trayMenu.buildTrayMenuToken({
    ...base,
    networkState: { ...base.networkState, saved: true },
  });
  const t4 = trayMenu.buildTrayMenuToken({ ...base, busy: "saving" });
  assert.equal(t1, t2);
  assert.notEqual(t1, t3);
  assert.notEqual(t1, t4);
});

test("controller saves pre-login toggle, supports later + explicit restart, and avoids prompt when reverted", async () => {
  let state = { version: 1, saved: false, gui_effective: false, core_effective: false, error: null };
  const dialogs = [];
  const savedCalls = [];
  let restarts = 0;
  let stateChanges = 0;
  let nextResponse = 1; // 稍后

  const controller = trayMenu.createTrayNetworkController({
    getStatus: () => state,
    initialize: async () => state,
    save: async (value) => {
      savedCalls.push(value);
      state = { ...state, saved: value, restart_required: value !== state.core_effective };
      return state;
    },
    restartForNetwork: async () => {
      restarts += 1;
      return { ok: true };
    },
    isRuntimeRunning: () => true,
    showMessageBox: async (opts) => {
      dialogs.push(opts);
      return { response: nextResponse };
    },
    onStateChange: () => {
      stateChanges += 1;
    },
  });

  // Enable -> save true -> user clicks 稍后
  const r1 = await controller.toggleNetworkEnhancement(true);
  assert.deepEqual(savedCalls, [true]);
  assert.equal(r1.ok, true);
  assert.equal(r1.pendingRestart, true);
  assert.equal(r1.restarted, false);
  assert.equal(restarts, 0);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].detail, /TLS 证书校验/);
  assert.ok(stateChanges >= 2);

  // Revert back to false before restarting -> matches gui/core effective, so no restart prompt
  const r2 = await controller.toggleNetworkEnhancement(false);
  assert.deepEqual(savedCalls, [true, false]);
  assert.equal(r2.ok, true);
  assert.equal(r2.pendingRestart, false);
  assert.equal(dialogs.length, 1);

  // Enable again -> 稍后 -> then explicit restart menu item -> 立即重启
  await controller.toggleNetworkEnhancement(true);
  assert.equal(restarts, 0);
  nextResponse = 0;
  const r3 = await controller.confirmAndRestartNetworkEnhancement();
  assert.equal(r3.ok, true);
  assert.equal(r3.restarted, true);
  assert.equal(restarts, 1);
  assert.equal(controller.getBusy(), "restarting");
});

test("controller handles save errors, restart errors, single-flight, and unavailable inspection cleanly", async () => {
  let state = { version: 1, saved: false, gui_effective: false, core_effective: false, error: null };
  let runtimeUp = true;
  const dialogs = [];
  let rebuildForces = 0;
  let releaseSave;

  const controller = trayMenu.createTrayNetworkController({
    getStatus: () => state,
    initialize: async () => state,
    save: async (value) => {
      if (releaseSave === "pending") {
        await new Promise((resolve) => {
          releaseSave = resolve;
        });
      }
      if (value === true) throw new Error("write failed");
      return { ...state, saved: null, error: "corrupt config" };
    },
    restartForNetwork: async () => {
      throw new Error("Core 端口归属不明确，已取消重启。");
    },
    isRuntimeRunning: () => runtimeUp,
    showMessageBox: async (opts) => {
      dialogs.push(opts);
      return { response: 0 };
    },
    onStateChange: ({ forceMenuRebuild } = {}) => {
      if (forceMenuRebuild) rebuildForces += 1;
    },
  });

  // Single-flight while saving
  releaseSave = "pending";
  const inFlight = controller.toggleNetworkEnhancement(true);
  assert.equal(controller.getBusy(), "saving");
  const concurrent = await controller.toggleNetworkEnhancement(true);
  assert.equal(concurrent.busy, true);
  releaseSave();
  const failedSave = await inFlight;
  assert.equal(failedSave.ok, false);
  assert.equal(controller.getBusy(), null);
  assert.equal(dialogs.at(-1).type, "error");
  assert.match(dialogs.at(-1).detail, /write failed/);
  assert.ok(rebuildForces >= 2);

  // Malformed/error response body treated as failure, not success
  const badBody = await controller.toggleNetworkEnhancement(false);
  assert.equal(badBody.ok, false);
  assert.match(dialogs.at(-1).detail, /corrupt config/);

  // Restart failure clears busy and reports real error
  const failedRestart = await controller.confirmAndRestartNetworkEnhancement();
  assert.equal(failedRestart.ok, false);
  assert.equal(controller.getBusy(), null);
  assert.equal(dialogs.at(-1).type, "error");
  assert.match(dialogs.at(-1).detail, /Core 端口归属不明确/);

  // Unavailable inspection when Core is stopped
  runtimeUp = false;
  const stoppedInspect = await controller.inspectNetworkUnavailable();
  assert.equal(stoppedInspect.reason, "core_not_running");
  assert.match(dialogs.at(-1).detail, /Core 服务未运行/);

  // Unavailable inspection when Core returns unsupported error, then recovers
  runtimeUp = true;
  state = { error: "Core 不支持网络设置，请升级 Core", gui_effective: null };
  const stillBad = await controller.inspectNetworkUnavailable();
  assert.equal(stillBad.recovered, false);
  assert.match(dialogs.at(-1).detail, /0\.2\.62/);

  state = { version: 1, saved: false, gui_effective: false, core_effective: false, error: null };
  const recovered = await controller.inspectNetworkUnavailable();
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovered, true);
  assert.equal(dialogs.at(-1).type, "info");
});

test("main.js and ipcHandlers.js wire trayMenu without weakening renderer restart guard", () => {
  const mainSrc = fs.readFileSync(path.resolve(__dirname, "../main.js"), "utf8");
  const ipcSrc = fs.readFileSync(path.resolve(__dirname, "../main/ipcHandlers.js"), "utf8");
  assert.match(mainSrc, /require\(["']\.\/main\/trayMenu["']\)/);
  assert.match(mainSrc, /createTrayNetworkController/);
  assert.match(mainSrc, /applyTrayMenuForPlatform/);
  assert.match(ipcSrc, /event\.sender !== win\.webContents \|\| event\.senderFrame !== event\.sender\.mainFrame/);
  assert.match(ipcSrc, /opts\.onTrayMenuStale\?\.\(\)/);
});
