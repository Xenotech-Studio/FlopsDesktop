"use strict";

/**
 * Isolated real Electron 45 smoke & visual-layout verification for macOS Computer Use
 * permissions and the floating drag-helper BrowserWindow.
 *
 * Safety guarantees:
 * - Must be launched with a dedicated --user-data-dir=/tmp/flops-probe-...
 * - Strictly read-only: NEVER calls isTrustedAccessibilityClient(true), NEVER opens
 *   real System Settings, NEVER modifies TCC, NEVER displays a visible window.
 * - Optional: pass --capture-dir=/path/to/dir to write PNG screenshots of rendered
 *   helper states via webContents.capturePage() for visual inspection.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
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
  PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
  PERMISSION_METADATA,
  createMacosComputerUsePermissionsController,
} = require("../main/macosComputerUsePermissions");

function getArgValue(prefix) {
  const found = process.argv.find((a) => typeof a === "string" && a.startsWith(prefix));
  return found ? found.slice(prefix.length) : "";
}

async function inspectHelperDom(helperWin) {
  return helperWin.webContents.executeJavaScript(`(() => {
    const header = document.querySelector(".perm-helper-header")?.getBoundingClientRect();
    const tabs = document.querySelector(".perm-helper-tabs")?.getBoundingClientRect();
    const body = document.querySelector(".perm-helper-body");
    const bodyRect = body?.getBoundingClientRect();
    const footer = document.querySelector(".perm-helper-footer")?.getBoundingClientRect();
    const notes = Array.from(document.querySelectorAll(".perm-helper-note"))
      .filter((el) => !el.hidden)
      .map((el) => ({
        id: el.id,
        text: el.textContent || "",
        bottom: el.getBoundingClientRect().bottom,
      }));
    const dragCard = document.getElementById("drag-card");
    const appIcon = document.getElementById("app-icon");
    return {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      permName: document.getElementById("perm-name")?.textContent || "",
      badge: document.getElementById("perm-badge")?.textContent || "",
      guide: document.getElementById("perm-guide")?.textContent || "",
      draggable: dragCard?.draggable === true,
      dragDisabled: dragCard?.classList.contains("is-disabled") === true,
      dragPill: document.getElementById("drag-pill")?.textContent || "",
      bundleName: document.getElementById("bundle-name")?.textContent || "",
      bundlePath: dragCard?.dataset?.bundlePath || "",
      bundleText: document.getElementById("bundle-path")?.textContent || "",
      iconSrcPrefix: (appIcon?.getAttribute("src") || "").slice(0, 11),
      iconVisible: appIcon?.hidden === false,
      revealDisabled: document.getElementById("reveal-btn")?.disabled === true,
      relaunchHidden: document.getElementById("relaunch-btn")?.hidden === true,
      tabAccSelected: document.getElementById("tab-accessibility")?.getAttribute("aria-selected"),
      tabScrSelected: document.getElementById("tab-screenRecording")?.getAttribute("aria-selected"),
      bodyScrollHeight: body?.scrollHeight || 0,
      bodyClientHeight: body?.clientHeight || 0,
      headerBottom: header?.bottom || 0,
      tabsBottom: tabs?.bottom || 0,
      bodyBottom: bodyRect?.bottom || 0,
      footerTop: footer?.top || 0,
      footerBottom: footer?.bottom || 0,
      notes,
    };
  })()`);
}

function assertNoFooterOverlap(dom, label) {
  assert.ok(
    dom.footerTop >= dom.bodyBottom - 1,
    `${label}: footer (${dom.footerTop}) overlaps body (${dom.bodyBottom})`,
  );
  assert.ok(
    dom.footerBottom <= dom.innerHeight + 1,
    `${label}: footer bottom (${dom.footerBottom}) clips past viewport (${dom.innerHeight})`,
  );
  for (const note of dom.notes) {
    assert.ok(
      note.bottom <= dom.footerTop + 1,
      `${label}: note #${note.id} bottom (${note.bottom}) overlaps footer top (${dom.footerTop})`,
    );
  }
}

async function captureHelper(helperWin, captureDir, fileName) {
  if (!captureDir) return null;
  fs.mkdirSync(captureDir, { recursive: true });
  const img = await helperWin.webContents.capturePage();
  const outPath = path.join(captureDir, fileName);
  fs.writeFileSync(outPath, img.toPNG());
  return outPath;
}

async function renderSyntheticScenario({
  name,
  initPayload,
  windowWidth = 360,
  windowHeight = 460,
  captureDir = "",
}) {
  const appRoot = path.resolve(__dirname, "..");
  const htmlPath = path.join(appRoot, "bridge", "macos-permission-helper.html");
  const preloadPath = path.join(appRoot, "bridge", "macosPermissionHelperPreload.js");

  const win = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    frame: false,
    resizable: false,
    show: false,
    backgroundColor: initPayload.dark ? "#1c1d21" : "#ffffff",
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  ipcMain.removeHandler("computer-use-permissions:helper:init");
  ipcMain.removeHandler("computer-use-permissions:helper:fit-height");

  ipcMain.handle("computer-use-permissions:helper:init", (event) => {
    if (event.sender !== win.webContents) return null;
    return initPayload;
  });

  ipcMain.handle("computer-use-permissions:helper:fit-height", (event, payload) => {
    if (event.sender !== win.webContents) return { ok: false, error: "forbidden" };
    if (initPayload._disableFitHeight) {
      return { ok: false, error: "unsupported_old_main" };
    }
    const req = Math.max(320, Math.min(560, Math.ceil(Number(payload?.height) || windowHeight)));
    const b = win.getBounds();
    if (Math.abs(req - b.height) > 2) {
      win.setBounds({ x: b.x, y: b.y, width: b.width, height: req });
    }
    return { ok: true, height: req };
  });

  try {
    await win.loadFile(htmlPath);
    await new Promise((resolve) => setTimeout(resolve, 260));
    const dom = await inspectHelperDom(win);
    assertNoFooterOverlap(dom, name);
    const screenshot = await captureHelper(win, captureDir, `${name}.png`);
    return { dom, bounds: win.getBounds(), screenshot };
  } finally {
    ipcMain.removeHandler("computer-use-permissions:helper:init");
    ipcMain.removeHandler("computer-use-permissions:helper:fit-height");
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }
}

async function main() {
  if (process.platform !== "darwin") {
    console.log("SKIP: macOS-only Electron smoke check");
    app.exit(0);
    return;
  }

  await app.whenReady();
  // Keep app alive across sequential isolated helper window scenarios
  app.on("window-all-closed", (e) => e.preventDefault());
  const captureDir = getArgValue("--capture-dir=");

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
    effectiveAppearanceIsDark: () => false,
    relaunchApp: () => {},
    appRoot: path.resolve(__dirname, ".."),
  });

  controller.registerIpcHandlers(ipcMain, { trustedAppPage: () => true });

  const report = {
    ok: true,
    electron: process.versions.electron,
    scenarios: {},
  };

  try {
    // 1. Verify live read-only snapshot against real Electron 45 + native addon
    const snapshot = controller.getSnapshot();
    assert.equal(snapshot.supported, true);
    assert.equal(snapshot.schemaVersion, PERMISSIONS_SNAPSHOT_SCHEMA_VERSION);
    assert.equal(typeof snapshot.accessibility.granted, "boolean");
    assert.ok(
      ["granted", "denied", "restricted", "not-determined", "unknown"].includes(snapshot.screenRecording.status),
      `unexpected screenRecording status: ${snapshot.screenRecording.status}`,
    );
    assert.ok(
      ["system-api", "ancestor-heuristic", "packaged-launch-heuristic", "unverified"].includes(
        snapshot.tccResponsibility?.resolutionMethod,
      ),
    );

    // 2. Open real helper window hidden (showHelper: false) for Accessibility, then switch to Screen Recording
    const accRes = await controller.authorizePermission("accessibility", {
      openSettings: true,
      openHelper: true,
      showHelper: false,
    });
    assert.equal(accRes.ok, true);
    assert.deepEqual(openedUrls, [PERMISSION_METADATA.accessibility.settingsUrl]);

    const helperWin = controller.getHelperWindow();
    assert.ok(helperWin && !helperWin.isDestroyed());
    assert.equal(helperWin.isVisible(), false, "smoke probe must keep helper window hidden");

    if (helperWin.webContents.isLoading()) {
      await new Promise((resolve) => helperWin.webContents.once("did-finish-load", resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 260));

    const domAcc = await inspectHelperDom(helperWin);
    assert.equal(domAcc.permName, "设备控制（辅助功能）");
    assert.equal(domAcc.tabAccSelected, "true");
    assert.equal(domAcc.tabScrSelected, "false");
    assertNoFooterOverlap(domAcc, "live-accessibility");

    if (snapshot.appBundle?.canDrag) {
      assert.equal(domAcc.draggable, true);
      assert.equal(domAcc.bundlePath, snapshot.appBundle.path);
      assert.equal(domAcc.iconSrcPrefix, "data:image/");
      assert.equal(domAcc.iconVisible, true);
    }

    const scrRes = await controller.authorizePermission("screenRecording", {
      openSettings: true,
      openHelper: true,
      showHelper: false,
    });
    assert.equal(scrRes.ok, true);
    assert.equal(openedUrls[1], PERMISSION_METADATA.screenRecording.settingsUrl);
    await new Promise((resolve) => setTimeout(resolve, 260));

    const domScr = await inspectHelperDom(helperWin);
    assert.equal(domScr.permName, "屏幕录制");
    assert.equal(domScr.tabAccSelected, "false");
    assert.equal(domScr.tabScrSelected, "true");
    assertNoFooterOverlap(domScr, "live-screen-recording");
    const liveShot = await captureHelper(helperWin, captureDir, "01-live-screen-recording.png");

    report.live = {
      appBundle: snapshot.appBundle,
      runningAppBundle: snapshot.runningAppBundle,
      tccResponsibility: snapshot.tccResponsibility,
      accessibility: snapshot.accessibility,
      screenRecording: snapshot.screenRecording,
      bounds: helperWin.getBounds(),
      domAcc,
      domScr,
      screenshot: liveShot,
    };
  } finally {
    controller.destroy();
    // Clean IPC handlers registered by controller before running synthetic visual scenarios
    for (const ch of [
      "computer-use-permissions:get-status",
      "computer-use-permissions:start-watch",
      "computer-use-permissions:stop-watch",
      "computer-use-permissions:authorize",
      "computer-use-permissions:open-helper",
      "computer-use-permissions:close-helper",
      "computer-use-permissions:reveal-bundle",
      "computer-use-permissions:helper:init",
      "computer-use-permissions:helper:fit-height",
      "computer-use-permissions:helper:open-settings",
      "computer-use-permissions:helper:switch-permission",
      "computer-use-permissions:helper:refresh",
      "computer-use-permissions:helper:reveal-bundle",
      "computer-use-permissions:helper:relaunch",
      "computer-use-permissions:helper:close",
    ]) {
      ipcMain.removeHandler(ch);
    }
  }

  // Real icons for visual inspection scenarios (capture the real icon rendered in live scenario if VS Code)
  const flopsIconImg = nativeImage.createFromPath(path.join(__dirname, "..", "assets", "icon.png"));
  const flopsIconUrl = flopsIconImg && !flopsIconImg.isEmpty() ? flopsIconImg.resize({ width: 72, height: 72 }).toDataURL() : null;
  let vscodeIconUrl = report.live?.domScr?.iconSrcPrefix === "data:image/" && report.live?.appBundle?.path === "/Applications/Visual Studio Code.app"
    ? await (async () => {
        const tmp = path.join(require("node:os").tmpdir(), `flops-probe-vsicon-${process.pid}.png`);
        try {
          require("node:child_process").execFileSync("/usr/bin/sips", [
            "-s", "format", "png", "-Z", "72",
            "/Applications/Visual Studio Code.app/Contents/Resources/Code.icns",
            "--out", tmp,
          ]);
          const img = nativeImage.createFromBuffer(fs.readFileSync(tmp));
          return img && !img.isEmpty() ? img.toDataURL() : null;
        } catch (_e) {
          return null;
        } finally {
          try { fs.unlinkSync(tmp); } catch (_e) {}
        }
      })()
    : null;

  // Scenario A: VS Code dev delegated host (system-api verified)
  report.scenarios.devDelegatedVscode = await renderSyntheticScenario({
    name: "02-dev-delegated-vscode",
    captureDir,
    initPayload: {
      schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
      activePermission: "screenRecording",
      permissions: PERMISSION_METADATA,
      dark: false,
      iconDataUrl: vscodeIconUrl,
      canRelaunch: true,
      snapshot: {
        schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
        supported: true,
        accessibility: { id: "accessibility", granted: true, status: "granted" },
        screenRecording: { id: "screenRecording", granted: false, status: "denied" },
        allGranted: false,
        appBundle: {
          path: "/Applications/Visual Studio Code.app",
          name: "Visual Studio Code.app",
          displayName: "Visual Studio Code",
          isPackaged: true,
          identityKind: "responsible-host",
          translocated: false,
          canDrag: true,
          delegatedToHost: true,
          resolutionMethod: "system-api",
          verified: true,
        },
        tccResponsibility: {
          delegatedToHost: true,
          verified: true,
          resolutionMethod: "system-api",
        },
      },
    },
  });
  assert.equal(report.scenarios.devDelegatedVscode.dom.draggable, true);
  assert.equal(report.scenarios.devDelegatedVscode.dom.bundleName, "Visual Studio Code.app");
  assert.equal(report.scenarios.devDelegatedVscode.dom.relaunchHidden, true);

  // Scenario B: Packaged /Applications/FlopsDesktop.app (system-api self-owned)
  report.scenarios.packagedSelf = await renderSyntheticScenario({
    name: "03-packaged-flopsdesktop",
    captureDir,
    initPayload: {
      schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
      activePermission: "screenRecording",
      permissions: PERMISSION_METADATA,
      dark: false,
      iconDataUrl: flopsIconUrl,
      canRelaunch: true,
      snapshot: {
        schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
        supported: true,
        accessibility: { id: "accessibility", granted: true, status: "granted" },
        screenRecording: { id: "screenRecording", granted: false, status: "denied" },
        allGranted: false,
        appBundle: {
          path: "/Applications/FlopsDesktop.app",
          name: "FlopsDesktop.app",
          displayName: "FlopsDesktop",
          isPackaged: true,
          identityKind: "packaged",
          translocated: false,
          canDrag: true,
          delegatedToHost: false,
          resolutionMethod: "system-api",
          verified: true,
        },
        tccResponsibility: {
          delegatedToHost: false,
          verified: true,
          resolutionMethod: "system-api",
        },
      },
    },
  });
  assert.equal(report.scenarios.packagedSelf.dom.draggable, true);
  assert.equal(report.scenarios.packagedSelf.dom.bundleName, "FlopsDesktop.app");
  assert.equal(report.scenarios.packagedSelf.dom.relaunchHidden, false);

  // Scenario C: Unverified dev fallback (drag MUST be disabled, never show dev bundle as draggable)
  report.scenarios.unverifiedDev = await renderSyntheticScenario({
    name: "04-unverified-dev-disabled",
    captureDir,
    initPayload: {
      schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
      activePermission: "screenRecording",
      permissions: PERMISSION_METADATA,
      dark: false,
      iconDataUrl: null,
      canRelaunch: true,
      snapshot: {
        schemaVersion: PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
        supported: true,
        accessibility: { id: "accessibility", granted: false, status: "not-granted" },
        screenRecording: { id: "screenRecording", granted: false, status: "denied" },
        allGranted: false,
        appBundle: {
          path: null,
          name: "FlopsDesktop.app",
          displayName: "FlopsDesktop",
          isPackaged: false,
          identityKind: "unverified",
          translocated: false,
          canDrag: false,
          delegatedToHost: false,
          resolutionMethod: "unverified",
          verified: false,
        },
        tccResponsibility: {
          delegatedToHost: false,
          verified: false,
          resolutionMethod: "unverified",
        },
      },
    },
  });
  assert.equal(report.scenarios.unverifiedDev.dom.draggable, false);
  assert.equal(report.scenarios.unverifiedDev.dom.dragDisabled, true);
  assert.equal(report.scenarios.unverifiedDev.dom.revealDisabled, true);

  // Scenario D: Stale main process mismatch inside old 332x384 window (simulating live PID 73588)
  report.scenarios.staleMainMismatch = await renderSyntheticScenario({
    name: "05-stale-main-mismatch-332x384",
    captureDir,
    windowWidth: 332,
    windowHeight: 384,
    initPayload: {
      _disableFitHeight: true,
      activePermission: "screenRecording",
      permissions: PERMISSION_METADATA,
      dark: false,
      iconDataUrl: flopsIconUrl,
      canRelaunch: true,
      snapshot: {
        supported: true,
        accessibility: { id: "accessibility", granted: true, status: "granted" },
        screenRecording: { id: "screenRecording", granted: false, status: "denied" },
        allGranted: false,
        appBundle: {
          path: "/Users/steven/Projects/FlowSeries/Flops/FlopsDesktop/node_modules/.flops-dev-apps/run-b1QZhM/FlopsDesktop.app",
          name: "FlopsDesktop.app",
          displayName: "FlopsDesktop",
          isPackaged: false,
          identityKind: "dev-branded",
          translocated: false,
          canDrag: true,
        },
      },
    },
  });
  assert.equal(report.scenarios.staleMainMismatch.dom.draggable, false);
  assert.equal(report.scenarios.staleMainMismatch.dom.dragDisabled, true);
  assert.equal(report.scenarios.staleMainMismatch.dom.revealDisabled, true);
  assert.equal(report.scenarios.staleMainMismatch.dom.relaunchHidden, true);
  assert.ok(!report.scenarios.staleMainMismatch.dom.bundleText.includes("run-b1QZhM"));

  console.log(JSON.stringify(report, null, 2));
  app.exit(0);
}

main().catch((err) => {
  console.error(err);
  app.exit(1);
});
