"use strict";

/**
 * Isolated real Electron 45 smoke verification for macOS Computer Use permissions
 * and the floating drag-helper BrowserWindow.
 *
 * Safety guarantees:
 * - Must be launched with a dedicated --user-data-dir=/tmp/flops-probe-...
 * - Strictly read-only: NEVER calls isTrustedAccessibilityClient(true), NEVER opens
 *   real System Settings, NEVER modifies TCC, NEVER displays a visible window.
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const {
  app,
  BrowserWindow,
  ipcMain,
  nativeImage,
  nativeTheme,
  screen,
  systemPreferences,
} = require("electron");
const {
  PERMISSION_METADATA,
  createMacosComputerUsePermissionsController,
} = require("../main/macosComputerUsePermissions");

async function main() {
  if (process.platform !== "darwin") {
    console.log("SKIP: macOS-only Electron smoke check");
    app.exit(0);
    return;
  }

  await app.whenReady();

  const openedUrls = [];
  const fakeShell = {
    async openExternal(url) {
      openedUrls.push(url);
    },
    showItemInFolder() {},
  };

  const controller = createMacosComputerUsePermissionsController({
    app,
    BrowserWindow,
    screen,
    shell: fakeShell,
    systemPreferences,
    nativeImage,
    nativeTheme,
    getMainWindow: () => null,
    getSelectedIconPath: () => path.join(__dirname, "..", "assets", "icon.png"),
    effectiveAppearanceIsDark: () => Boolean(nativeTheme.shouldUseDarkColors),
    relaunchApp: () => {},
    appRoot: path.resolve(__dirname, ".."),
  });

  controller.registerIpcHandlers(ipcMain, { trustedAppPage: () => true });

  try {
    // 1. Verify read-only snapshot against real Electron 45 systemPreferences APIs
    const snapshot = controller.getSnapshot();
    assert.equal(snapshot.supported, true);
    assert.equal(typeof snapshot.accessibility.granted, "boolean");
    assert.ok(
      ["granted", "denied", "restricted", "not-determined", "unknown"].includes(snapshot.screenRecording.status),
      `unexpected screenRecording status: ${snapshot.screenRecording.status}`,
    );
    assert.ok(snapshot.appBundle && snapshot.appBundle.path && snapshot.appBundle.path.endsWith(".app"));
    assert.equal(snapshot.appBundle.canDrag, true);

    // 2. Open helper window hidden (showHelper: false) via authorizePermission for Accessibility
    const accRes = await controller.authorizePermission("accessibility", {
      openSettings: true,
      openHelper: true,
      showHelper: false,
    });
    assert.equal(accRes.ok, true);
    assert.equal(accRes.settingsOpened, true);
    assert.equal(accRes.helperOpened, true);
    assert.deepEqual(openedUrls, [PERMISSION_METADATA.accessibility.settingsUrl]);

    const helperWin = controller.getHelperWindow();
    assert.ok(helperWin && !helperWin.isDestroyed());
    assert.equal(helperWin.isVisible(), false, "smoke probe must keep helper window hidden");

    if (helperWin.webContents.isLoading()) {
      await new Promise((resolve) => helperWin.webContents.once("did-finish-load", resolve));
    }
    // Wait for DOMContentLoaded async init IPC to complete rendering
    await new Promise((resolve) => setTimeout(resolve, 250));

    const domAcc = await helperWin.webContents.executeJavaScript(`(() => ({
      permName: document.getElementById("perm-name")?.textContent || "",
      badge: document.getElementById("perm-badge")?.textContent || "",
      draggable: document.getElementById("drag-card")?.draggable === true,
      bundlePath: document.getElementById("drag-card")?.dataset?.bundlePath || "",
      bundleText: document.getElementById("bundle-path")?.textContent || "",
      iconSrcPrefix: (document.getElementById("app-icon")?.getAttribute("src") || "").slice(0, 11),
      iconVisible: document.getElementById("app-icon")?.hidden === false,
      tabAccSelected: document.getElementById("tab-accessibility")?.getAttribute("aria-selected"),
      tabScrSelected: document.getElementById("tab-screenRecording")?.getAttribute("aria-selected"),
    }))()`);

    assert.equal(domAcc.permName, "设备控制（辅助功能）");
    assert.equal(domAcc.draggable, true);
    assert.equal(domAcc.bundlePath, snapshot.appBundle.path);
    assert.equal(domAcc.bundleText, snapshot.appBundle.path);
    assert.equal(domAcc.iconSrcPrefix, "data:image/");
    assert.equal(domAcc.iconVisible, true);
    assert.equal(domAcc.tabAccSelected, "true");
    assert.equal(domAcc.tabScrSelected, "false");

    // 3. Switch to Screen Recording via authorizePermission (still hidden, mocked shell)
    const scrRes = await controller.authorizePermission("screenRecording", {
      openSettings: true,
      openHelper: true,
      showHelper: false,
    });
    assert.equal(scrRes.ok, true);
    assert.equal(openedUrls[1], PERMISSION_METADATA.screenRecording.settingsUrl);

    await new Promise((resolve) => setTimeout(resolve, 150));

    const domScr = await helperWin.webContents.executeJavaScript(`(() => ({
      permName: document.getElementById("perm-name")?.textContent || "",
      tabAccSelected: document.getElementById("tab-accessibility")?.getAttribute("aria-selected"),
      tabScrSelected: document.getElementById("tab-screenRecording")?.getAttribute("aria-selected"),
    }))()`);

    assert.equal(domScr.permName, "屏幕录制");
    assert.equal(domScr.tabAccSelected, "false");
    assert.equal(domScr.tabScrSelected, "true");

    console.log(
      JSON.stringify(
        {
          ok: true,
          electron: process.versions.electron,
          appBundle: snapshot.appBundle,
          accessibility: snapshot.accessibility,
          screenRecording: snapshot.screenRecording,
          openedUrls,
          domAcc,
          domScr,
        },
        null,
        2,
      ),
    );
  } finally {
    controller.destroy();
  }

  app.exit(0);
}

main().catch((err) => {
  console.error(err);
  app.exit(1);
});
