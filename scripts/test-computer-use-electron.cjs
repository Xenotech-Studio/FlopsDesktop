"use strict";

/**
 * Isolated real Electron 45 probe for macOS Computer Use:
 * - Launches with dedicated --user-data-dir=/tmp/flops-probe-...
 * - Loads real compiled native/computer-use/bin/<arch>/computer_use.node IN-PROCESS
 * - Strictly read-only TCC inspection: NEVER calls isTrustedAccessibilityClient(true),
 *   NEVER modifies TCC, NEVER touches user windows or sends real desktop mouse/key events
 *   to the live user desktop.
 * - Verifies Electron 45 loopback HTTP bridge <-> Python computer_use_bridge roundtrip.
 */

const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const path = require("node:path");
const execFileAsync = promisify(execFile);
const {
  app,
  BrowserWindow,
  desktopCapturer,
  nativeTheme,
  screen,
  systemPreferences,
} = require("electron");
const { createComputerUseController } = require("../main/computerUse");

async function main() {
  if (process.platform !== "darwin") {
    console.log("SKIP: macOS-only Electron probe");
    app.exit(0);
    return;
  }

  await app.whenReady();

  let enabled = false;
  const controller = createComputerUseController({
    app,
    BrowserWindow,
    screen,
    desktopCapturer,
    systemPreferences,
    nativeTheme,
    settings: {
      readWindowCloseSetting: () => ({ computerUseEnabled: enabled }),
      writeWindowCloseSetting: (patch) => {
        if (Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
          enabled = Boolean(patch.computerUseEnabled);
        }
      },
    },
    getMainWindow: () => null,
    appRoot: path.resolve(__dirname, ".."),
  });

  const bridge = await controller.startBridgeServer();
  assert.ok(bridge && bridge.url && bridge.token, "Computer Use bridge failed to start");

  try {
    // 1. Read-only real status & TCC responsible identity proof
    const snap = controller.getStateSnapshot();
    assert.equal(snap.ok, true);
    assert.equal(snap.supported, true);
    assert.equal(snap.platform, "darwin");
    assert.equal(snap.permissions.nativeAvailable, true, `native addon error: ${snap.permissions.nativeError}`);
    assert.ok(Array.isArray(snap.displays) && snap.displays.length >= 1);

    console.log("ELECTRON_PROBE_TCC_EVIDENCE:", JSON.stringify({
      pid: snap.permissions.responsibleIdentity.pid,
      processPath: snap.permissions.responsibleIdentity.processPath,
      responsiblePid: snap.permissions.responsibleIdentity.responsiblePid,
      responsiblePath: snap.permissions.responsibleIdentity.responsiblePath,
      accessibility: snap.permissions.accessibility,
      screenRecording: snap.permissions.screenRecording,
      displays: snap.displays.map((d) => ({
        display_id: d.display_id,
        is_primary: d.is_primary,
        logical_width: d.logical_width,
        logical_height: d.logical_height,
        scale_factor: d.scale_factor,
      })),
      cursor: snap.permissions.cursor,
    }));

    // 2. Real cross-process Python Core bridge roundtrip against this Electron 45 process
    const pyScript = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(path.resolve(__dirname, ".."))})
from python_core.shared.service import computer_use_bridge as b
assert b.computer_use_bridge_available() is True
assert b.computer_use_bridge_health_ok(force=True) is True
info = b.call_computer_use("screen_info", {})
assert info["ok"] is True
assert info["enabled"] is False
assert len(info["displays"]) >= 1
blocked = b.call_computer_use("screenshot", {})
assert blocked["ok"] is False
assert blocked["error_code"] == "computer_use_not_enabled"
print("PY_BRIDGE_ROUNDTRIP_OK", json.dumps({"displays": len(info["displays"]), "blocked": blocked["error_code"]}))
`;
    const { stdout } = await execFileAsync("python3", ["-c", pyScript], {
      encoding: "utf8",
      env: {
        ...process.env,
        FLOPS_COMPUTER_USE_BRIDGE_URL: bridge.url,
        FLOPS_COMPUTER_USE_BRIDGE_TOKEN: bridge.token,
      },
      timeout: 10000,
    });
    console.log(stdout.trim());

    // 3. Verify real Screen Recording preflight behavior when enabled (never fakes pass!)
    controller.setEnabled(true);
    if (!snap.permissions.screenRecording.granted) {
      const shotRes = await controller.execCommand("screenshot", {});
      assert.equal(shotRes.ok, false);
      assert.equal(shotRes.errorCode, "screen_recording_denied");
      console.log("SCREEN_RECORDING_PREFLIGHT_VERIFIED: correctly returned screen_recording_denied without prompting");
    } else {
      const shotRes = await controller.execCommand("screenshot", {});
      assert.equal(shotRes.ok, true);
      assert.ok(typeof shotRes.base64 === "string" && shotRes.base64.length > 100);
      console.log("SCREEN_RECORDING_LIVE_CAPTURE_OK:", JSON.stringify({
        display_id: shotRes.display_id,
        logical_width: shotRes.logical_width,
        logical_height: shotRes.logical_height,
        image_width: shotRes.image_width,
        image_height: shotRes.image_height,
      }));
    }

    console.log("PASS: Electron 45 Computer Use probe succeeded");
  } finally {
    controller.destroy();
  }
  app.exit(0);
}

main().catch((err) => {
  console.error("FAIL:", err);
  app.exit(1);
});
