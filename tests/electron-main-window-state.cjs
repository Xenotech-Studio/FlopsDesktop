"use strict";

// Isolated real Electron 45 E2E test for mainWindowState persistence & macOS Zoom/Maximize semantics.
// Runs in a temporary userData directory; never touches the live user FlopsDesktop instance.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { app, BrowserWindow, screen } = require("electron");

const mainWindowState = require("../main/mainWindowState");

const isolatedUserData = fs.mkdtempSync(path.join(os.tmpdir(), "flops-main-window-state-e2e-"));
app.setPath("userData", isolatedUserData);
app.on("window-all-closed", () => {});

const stateFilePath = path.join(isolatedUserData, mainWindowState.MAIN_WINDOW_STATE_FILENAME);
const DEFAULTS = { width: 815, height: 650, minWidth: 400, minHeight: 300 };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createManagedWindow({ useWelcomeDefaultSize = false, isSuppressed = () => false } = {}) {
  const creation = mainWindowState.prepareWindowCreationState({
    filePath: stateFilePath,
    screen,
    defaults: DEFAULTS,
    useWelcomeDefaultSize,
  });
  const hideUntilMaximize = process.platform !== "win32" && creation.shouldRestoreMaximized;
  const win = new BrowserWindow({
    ...creation.browserWindowBounds,
    minWidth: DEFAULTS.minWidth,
    minHeight: DEFAULTS.minHeight,
    ...(process.platform === "darwin"
      ? { frame: true, titleBarStyle: "hiddenInset", trafficLightPosition: { x: 12, y: 12 } }
      : {}),
    ...(hideUntilMaximize ? { show: false } : {}),
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  if (hideUntilMaximize) {
    win.maximize();
    if (!win.isVisible()) win.show();
  }
  const tracker = mainWindowState.attachMainWindowState(win, {
    filePath: stateFilePath,
    initialState: creation.initialTrackedState,
    screen,
    isSuppressed,
    minWidth: DEFAULTS.minWidth,
    minHeight: DEFAULTS.minHeight,
  });
  return { win, tracker, creation };
}

async function closeAndWait(win) {
  if (!win || win.isDestroyed()) return;
  const closed = new Promise((resolve) => win.once("closed", resolve));
  win.close();
  await closed;
}

async function main() {
  const primary = screen.getPrimaryDisplay();
  const wa = primary.workArea;
  const results = [];

  // 1. First launch without state file -> default 815x650 normal
  {
    const { win } = createManagedWindow();
    await win.loadURL("data:text/html,<div>first</div>");
    await wait(150);
    const b = win.getBounds();
    assert.equal(b.width, 815);
    assert.equal(b.height, 650);
    assert.equal(win.isMaximized(), false);
    assert.equal(win.isFullScreen(), false);

    // Move & resize to custom normal bounds, close immediately (before debounce) -> flush saves it
    const customNormal = {
      x: wa.x + 110,
      y: wa.y + 70,
      width: Math.min(940, wa.width - 140),
      height: Math.min(710, wa.height - 100),
    };
    win.setBounds(customNormal);
    await wait(100);
    await closeAndWait(win);

    const saved = mainWindowState.readMainWindowState(stateFilePath);
    assert.ok(saved, "state file should exist after close");
    assert.equal(saved.isMaximized, false);
    assert.deepEqual(saved.bounds, customNormal);
    results.push("1_first_launch_and_normal_bounds_persisted");

    // 2. Reopen restores exact normal position & size
    const { win: win2 } = createManagedWindow();
    await win2.loadURL(
      "data:text/html," +
        encodeURIComponent(
          '<style>html,body{margin:0;padding:0}#drag{-webkit-app-region:drag;height:28px;width:100%;background:#ddd}</style><div id="drag"></div>',
        ),
    );
    await wait(200);
    assert.deepEqual(win2.getBounds(), customNormal);
    assert.equal(win2.isMaximized(), false);
    results.push("2_normal_bounds_restored");

    // 3. macOS double-click on titlebar drag strip (or maximize fallback if non-darwin/untrusted) -> zoom fill workArea
    if (process.platform === "darwin") {
      win2.setAlwaysOnTop(true);
      app.focus({ steal: true });
      win2.focus();
      await wait(150);
      const b2 = win2.getBounds();
      const clickX = Math.round(b2.x + 280);
      const clickY = Math.round(b2.y + 14);
      const swiftSrc = `
import CoreGraphics
import Foundation
let src = CGEventSource(stateID: .hidSystemState)
let saved = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)
let pt = CGPoint(x: ${clickX}, y: ${clickY})
func post(_ type: CGEventType, _ clickState: Int64) {
  if let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left) {
    e.setIntegerValueField(.mouseEventClickState, value: clickState)
    e.post(tap: .cghidEventTap)
  }
}
post(.mouseMoved, 0); usleep(30000)
post(.leftMouseDown, 1); usleep(15000); post(.leftMouseUp, 1); usleep(45000)
post(.leftMouseDown, 2); usleep(15000); post(.leftMouseUp, 2); usleep(80000)
if let restore = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: saved, mouseButton: .left) {
  restore.post(tap: .cghidEventTap)
}
`;
      spawnSync("swift", ["-e", swiftSrc], { encoding: "utf8", timeout: 15000 });
      await wait(450);
      win2.setAlwaysOnTop(false);
    } else {
      win2.maximize();
      await wait(300);
    }
    assert.equal(win2.isMaximized(), true, "titlebar double-click should zoom/maximize window");
    assert.equal(win2.isFullScreen(), false, "zoom/maximize must NOT enter immersive fullscreen");
    await closeAndWait(win2);

    const savedMax = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedMax.isMaximized, true);
    assert.deepEqual(savedMax.bounds, customNormal, "normal restore bounds must NOT be overwritten by maximized bounds");
    results.push("3_macos_titlebar_dblclick_zoom_persisted_with_normal_bounds");

    // 4. Reopen restores maximized (non-fullscreen), and BOTH unmaximize and real macOS titlebar double-click return to exact customNormal!
    const { win: win3 } = createManagedWindow();
    await win3.loadURL(
      "data:text/html," +
        encodeURIComponent(
          '<style>html,body{margin:0;padding:0}#drag{-webkit-app-region:drag;height:28px;width:100%;background:#ddd}</style><div id="drag"></div>',
        ),
    );
    await wait(300);
    assert.equal(win3.isMaximized(), true);
    assert.equal(win3.isFullScreen(), false);
    assert.deepEqual(win3.getBounds(), wa);
    if (process.platform === "darwin") {
      win3.setAlwaysOnTop(true);
      app.focus({ steal: true });
      win3.focus();
      await wait(150);
      const b3 = win3.getBounds();
      const clickX = Math.round(b3.x + 320);
      const clickY = Math.round(b3.y + 14);
      const swiftSrc = `
import CoreGraphics
import Foundation
let src = CGEventSource(stateID: .hidSystemState)
let saved = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)
let pt = CGPoint(x: ${clickX}, y: ${clickY})
func post(_ type: CGEventType, _ clickState: Int64) {
  if let e = CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left) {
    e.setIntegerValueField(.mouseEventClickState, value: clickState)
    e.post(tap: .cghidEventTap)
  }
}
post(.mouseMoved, 0); usleep(30000)
post(.leftMouseDown, 1); usleep(15000); post(.leftMouseUp, 1); usleep(45000)
post(.leftMouseDown, 2); usleep(15000); post(.leftMouseUp, 2); usleep(80000)
if let restore = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: saved, mouseButton: .left) {
  restore.post(tap: .cghidEventTap)
}
`;
      spawnSync("swift", ["-e", swiftSrc], { encoding: "utf8", timeout: 15000 });
      await wait(450);
      win3.setAlwaysOnTop(false);
    } else {
      win3.unmaximize();
      await wait(400);
    }
    assert.equal(win3.isMaximized(), false);
    assert.deepEqual(win3.getBounds(), customNormal, "unmaximize after restart must restore saved small normal bounds");
    results.push("4_reopen_maximized_and_unmaximize_restores_small_normal_bounds");

    // 5. Maximized -> minimize -> restore -> close (regression for macOS Electron 45 getNormalBounds corruption)
    win3.maximize();
    await wait(400);
    win3.minimize();
    await wait(350);
    win3.restore();
    await wait(350);
    await closeAndWait(win3);
    const savedAfterMin = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterMin.isMaximized, true);
    assert.deepEqual(savedAfterMin.bounds, customNormal, "minimize/restore cycle must NOT corrupt saved normal bounds");
    results.push("5_maximized_minimize_restore_preserves_normal_bounds");

    // 6. Maximized -> native fullscreen -> close -> reopen must NOT restore into immersive fullscreen
    const { win: win4 } = createManagedWindow();
    await win4.loadURL("data:text/html,<div>fs-test</div>");
    await wait(250);
    win4.setFullScreen(true);
    await wait(900);
    assert.equal(win4.isFullScreen(), true);
    await closeAndWait(win4);
    // Wait for macOS native fullscreen Space teardown animation to return to the desktop Space.
    await wait(900);
    const savedAfterFs = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterFs.isMaximized, true);
    assert.deepEqual(savedAfterFs.bounds, customNormal);

    const { win: win5 } = createManagedWindow();
    await win5.loadURL("data:text/html,<div>after-fs</div>");
    await wait(300);
    assert.equal(win5.isFullScreen(), false, "reopen after closing in native fullscreen must NOT enter fullscreen");
    assert.equal(win5.isMaximized(), true);
    await closeAndWait(win5);
    results.push("6_native_fullscreen_never_corrupts_or_restores_immersive");

    // 6b. Normal -> native fullscreen -> close -> reopen restores normal bounds (NOT fullscreen, NOT maximized)
    mainWindowState.writeMainWindowState(stateFilePath, {
      version: 1,
      bounds: customNormal,
      isMaximized: false,
    });
    const { win: win4b } = createManagedWindow();
    await win4b.loadURL("data:text/html,<div>fs-normal-test</div>");
    await wait(200);
    win4b.setFullScreen(true);
    await wait(900);
    assert.equal(win4b.isFullScreen(), true);
    await closeAndWait(win4b);
    await wait(900);
    const savedAfterNormalFs = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterNormalFs.isMaximized, false);
    assert.deepEqual(savedAfterNormalFs.bounds, customNormal);
    const { win: win5b } = createManagedWindow();
    await win5b.loadURL("data:text/html,<div>after-normal-fs</div>");
    await wait(250);
    assert.equal(win5b.isFullScreen(), false);
    assert.equal(win5b.isMaximized(), false);
    assert.deepEqual(win5b.getBounds(), customNormal);
    await closeAndWait(win5b);
    results.push("6b_normal_native_fullscreen_restores_normal_bounds");

    // 6c. Maximized -> enter-full-screen -> exit-full-screen with flush during transient resize frame must NOT corrupt saved state
    mainWindowState.writeMainWindowState(stateFilePath, {
      version: 1,
      bounds: customNormal,
      isMaximized: true,
    });
    const { win: winFsExit, tracker: trackerFsExit } = createManagedWindow();
    await winFsExit.loadURL("data:text/html,<div>fs-exit-race</div>");
    await wait(250);
    const enteredFs = new Promise((resolve) => winFsExit.once("enter-full-screen", resolve));
    winFsExit.setFullScreen(true);
    await enteredFs;
    await wait(200);
    let flushedOnTransient = false;
    winFsExit.on("resize", () => {
      if (!winFsExit.isFullScreen() && !winFsExit.isMaximized() && !flushedOnTransient) {
        flushedOnTransient = true;
        trackerFsExit.flush();
      }
    });
    const leftFs = new Promise((resolve) => winFsExit.once("leave-full-screen", resolve));
    winFsExit.setFullScreen(false);
    await leftFs;
    await wait(250);
    const savedAfterFsExitRace = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterFsExitRace.isMaximized, true);
    assert.deepEqual(savedAfterFsExitRace.bounds, customNormal);
    await closeAndWait(winFsExit);
    results.push("6c_fullscreen_exit_transient_flush_preserves_maximized_and_normal_bounds");

    // 6d. Explicit flush() before win.hide() + immediate destroy (Cmd+Q hideAllWindowsToBackground timing)
    const preHideBounds = {
      x: wa.x + 150,
      y: wa.y + 85,
      width: Math.min(910, wa.width - 180),
      height: Math.min(690, wa.height - 140),
    };
    mainWindowState.writeMainWindowState(stateFilePath, {
      version: 1,
      bounds: customNormal,
      isMaximized: false,
    });
    const { win: winHideFlush, tracker: trackerHideFlush } = createManagedWindow();
    await winHideFlush.loadURL("data:text/html,<div>hide-flush</div>");
    await wait(150);
    winHideFlush.setBounds(preHideBounds);
    await wait(20); // well below 350ms debounce
    trackerHideFlush.flush();
    winHideFlush.hide();
    winHideFlush.destroy();
    const savedAfterHideFlush = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterHideFlush.isMaximized, false);
    assert.deepEqual(savedAfterHideFlush.bounds, preHideBounds);
    results.push("6d_flush_before_hide_persists_before_debounce");

    // Re-seed maximized preference before step 7
    mainWindowState.writeMainWindowState(stateFilePath, {
      version: 1,
      bounds: customNormal,
      isMaximized: true,
    });

    // 7. Programmatic welcome-default window (suppressed) must NOT overwrite maximized preference
    const { win: winWelcome } = createManagedWindow({ useWelcomeDefaultSize: true, isSuppressed: () => true });
    await winWelcome.loadURL("data:text/html,<div>welcome</div>");
    await wait(150);
    assert.equal(winWelcome.getBounds().width, 815);
    assert.equal(winWelcome.getBounds().height, 650);
    assert.equal(winWelcome.isMaximized(), false);
    await closeAndWait(winWelcome);
    const savedAfterWelcome = mainWindowState.readMainWindowState(stateFilePath);
    assert.equal(savedAfterWelcome.isMaximized, true);
    assert.deepEqual(savedAfterWelcome.bounds, customNormal);
    results.push("7_welcome_default_suppressed_preserves_user_preference");

    // 8. Off-screen coordinates on disk (unplugged external monitor) recover cleanly onto primary display
    mainWindowState.writeMainWindowState(stateFilePath, {
      version: 1,
      bounds: { x: 9500, y: 4200, width: 920, height: 700 },
      isMaximized: false,
    });
    const { win: winOffscreen } = createManagedWindow();
    await winOffscreen.loadURL("data:text/html,<div>offscreen</div>");
    await wait(150);
    const ob = winOffscreen.getBounds();
    assert.ok(ob.x >= wa.x && ob.x + ob.width <= wa.x + wa.width, `x out of workArea: ${JSON.stringify(ob)}`);
    assert.ok(ob.y >= wa.y && ob.y + ob.height <= wa.y + wa.height, `y out of workArea: ${JSON.stringify(ob)}`);
    await closeAndWait(winOffscreen);
    results.push("8_offscreen_unplugged_monitor_recovers_to_primary");

    // 9. Corrupt JSON on disk falls back cleanly to 815x650
    fs.writeFileSync(stateFilePath, "{corrupt json!!!", "utf8");
    const { win: winCorrupt } = createManagedWindow();
    await winCorrupt.loadURL("data:text/html,<div>corrupt</div>");
    await wait(150);
    assert.equal(winCorrupt.getBounds().width, 815);
    assert.equal(winCorrupt.getBounds().height, 650);
    assert.equal(winCorrupt.isMaximized(), false);
    await closeAndWait(winCorrupt);
    results.push("9_corrupt_json_fallback_ok");
  }

  console.log("PASS electron-main-window-state:", JSON.stringify(results));
}

app.whenReady()
  .then(main)
  .then(() => {
    fs.rmSync(isolatedUserData, { recursive: true, force: true });
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    try { fs.rmSync(isolatedUserData, { recursive: true, force: true }); } catch {}
    app.exit(1);
  });
