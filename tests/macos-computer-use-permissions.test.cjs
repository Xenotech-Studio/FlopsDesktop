"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");

const {
  PERMISSIONS_SNAPSHOT_SCHEMA_VERSION,
  PERMISSION_METADATA,
  extractOutermostAppBundleFromCommand,
  inferExternalHostFromAncestors,
  resolveRunningAppBundle,
  readLiveMacosResponsibleIdentity,
  readPermissionSnapshot,
  createMacosComputerUsePermissionsController,
} = require("../main/macosComputerUsePermissions");

const root = path.resolve(__dirname, "..");

function createFakeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
    on(channel, fn) {
      listeners.set(channel, fn);
    },
    async invoke(channel, event, ...args) {
      assert.ok(handlers.has(channel), `missing ipcMain.handle for ${channel}`);
      return handlers.get(channel)(event, ...args);
    },
    emit(channel, event, ...args) {
      assert.ok(listeners.has(channel), `missing ipcMain.on for ${channel}`);
      return listeners.get(channel)(event, ...args);
    },
  };
}

function createFakeBrowserWindowClass() {
  const instances = [];
  class FakeBrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.destroyed = false;
      this.shown = false;
      this.shownInactive = false;
      this.alwaysOnTopArgs = null;
      this.workspacesArgs = null;
      this.loadedFile = null;
      this.bounds = {
        x: options.x ?? 0,
        y: options.y ?? 0,
        width: options.width ?? 360,
        height: options.height ?? 460,
      };
      this.sentMessages = [];
      this.startDragCalls = [];
      const self = this;
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => self.destroyed,
        send(channel, payload) {
          self.sentMessages.push({ channel, payload });
        },
        setWindowOpenHandler(fn) {
          self.windowOpenHandler = fn;
        },
        startDrag(item) {
          self.startDragCalls.push(item);
        },
      });
      instances.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    getBounds() {
      return { ...this.bounds };
    }
    setBounds(next) {
      this.bounds = { ...this.bounds, ...next };
    }
    setAlwaysOnTop(...args) {
      this.alwaysOnTopArgs = args;
    }
    setVisibleOnAllWorkspaces(...args) {
      this.workspacesArgs = args;
    }
    loadFile(filePath) {
      this.loadedFile = filePath;
      this.emit("ready-to-show");
    }
    show() {
      this.shown = true;
    }
    showInactive() {
      this.shownInactive = true;
    }
    moveTop() {}
    close() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit("closed");
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit("closed");
    }
  }
  FakeBrowserWindow.instances = instances;
  return FakeBrowserWindow;
}

test("resolveRunningAppBundle distinguishes packaged, dev-branded, Electron.app, translocated, and non-darwin", () => {
  const existing = new Set([
    "/Applications/FlopsDesktop.app",
    "/Users/steven/Projects/FlopsDesktop/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app",
    "/Users/steven/Projects/FlopsDesktop/node_modules/electron/dist/Electron.app",
    "/private/var/folders/aa/bb/T/AppTranslocation/1111/d/FlopsDesktop.app",
  ]);
  const fsImpl = { existsSync: (p) => existing.has(p) };

  const packaged = resolveRunningAppBundle({
    execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
    isPackaged: true,
    platform: "darwin",
    fsImpl,
  });
  assert.equal(packaged.path, "/Applications/FlopsDesktop.app");
  assert.equal(packaged.name, "FlopsDesktop.app");
  assert.equal(packaged.identityKind, "packaged");
  assert.equal(packaged.canDrag, true);
  assert.equal(packaged.translocated, false);

  const devBranded = resolveRunningAppBundle({
    execPath: "/Users/steven/Projects/FlopsDesktop/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app/Contents/MacOS/Electron",
    isPackaged: false,
    platform: "darwin",
    fsImpl,
  });
  assert.equal(devBranded.path, "/Users/steven/Projects/FlopsDesktop/node_modules/.flops-dev-apps/run-abc123/FlopsDesktop.app");
  assert.equal(devBranded.identityKind, "dev-branded");
  assert.equal(devBranded.isPackaged, false);
  assert.equal(devBranded.canDrag, true);

  const rawElectron = resolveRunningAppBundle({
    execPath: "/Users/steven/Projects/FlopsDesktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    isPackaged: false,
    platform: "darwin",
    fsImpl,
  });
  assert.equal(rawElectron.identityKind, "dev-electron");
  assert.equal(rawElectron.canDrag, true);

  const translocated = resolveRunningAppBundle({
    execPath: "/private/var/folders/aa/bb/T/AppTranslocation/1111/d/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
    isPackaged: true,
    platform: "darwin",
    fsImpl,
  });
  assert.equal(translocated.translocated, true);

  const nonBundle = resolveRunningAppBundle({
    execPath: "/usr/local/bin/node",
    isPackaged: false,
    platform: "darwin",
    fsImpl,
  });
  assert.equal(nonBundle.path, null);
  assert.equal(nonBundle.canDrag, false);

  const winBundle = resolveRunningAppBundle({
    execPath: "C:\\Program Files\\FlopsDesktop\\FlopsDesktop.exe",
    isPackaged: true,
    platform: "win32",
    fsImpl,
  });
  assert.equal(winBundle, null);
});

test("readPermissionSnapshot is strictly read-only (prompt=false) and degrades cleanly on non-darwin", () => {
  const promptCalls = [];
  const mediaCalls = [];
  const systemPreferences = {
    isTrustedAccessibilityClient(prompt) {
      promptCalls.push(prompt);
      return false;
    },
    getMediaAccessStatus(kind) {
      mediaCalls.push(kind);
      return "denied";
    },
  };
  const fsImpl = { existsSync: (p) => p === "/Applications/FlopsDesktop.app" };

  const darwinSnap = readPermissionSnapshot({
    platform: "darwin",
    systemPreferences,
    app: { isPackaged: true },
    execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
    fsImpl,
    now: () => 1700000000000,
  });
  assert.deepEqual(promptCalls, [false]);
  assert.deepEqual(mediaCalls, ["screen"]);
  assert.equal(darwinSnap.supported, true);
  assert.equal(darwinSnap.accessibility.granted, false);
  assert.equal(darwinSnap.accessibility.status, "not-granted");
  assert.equal(darwinSnap.screenRecording.granted, false);
  assert.equal(darwinSnap.screenRecording.status, "denied");
  assert.equal(darwinSnap.allGranted, false);
  assert.equal(darwinSnap.appBundle.path, "/Applications/FlopsDesktop.app");

  const winSnap = readPermissionSnapshot({
    platform: "win32",
    systemPreferences: {
      isTrustedAccessibilityClient() {
        throw new Error("must not be called on win32");
      },
      getMediaAccessStatus() {
        throw new Error("must not be called on win32");
      },
    },
  });
  assert.equal(winSnap.supported, false);
  assert.equal(winSnap.accessibility.status, "unsupported");
  assert.equal(winSnap.screenRecording.status, "unsupported");
  assert.equal(winSnap.appBundle, null);
});

test("controller only opens System Settings and floating helper on user-initiated authorize, validates drag & updates live", async () => {
  let accessibilityTrusted = false;
  let screenStatus = "denied";
  const promptArgs = [];
  const openedUrls = [];
  const revealedPaths = [];

  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    async getFileIcon(targetPath) {
      assert.equal(targetPath, "/Applications/FlopsDesktop.app");
      return {
        isEmpty: () => false,
        toDataURL: () => "data:image/png;base64,AAAA",
      };
    },
  });
  const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false });
  const BrowserWindow = createFakeBrowserWindowClass();
  const mainMessages = [];
  const mainWindow = {
    isDestroyed: () => false,
    getBounds: () => ({ x: 100, y: 100, width: 900, height: 700 }),
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      send(channel, payload) {
        mainMessages.push({ channel, payload });
      },
    }),
  };
  const shell = {
    async openExternal(url) {
      openedUrls.push(url);
    },
    showItemInFolder(p) {
      revealedPaths.push(p);
    },
  };
  const systemPreferences = {
    isTrustedAccessibilityClient(prompt) {
      promptArgs.push(prompt);
      return accessibilityTrusted;
    },
    getMediaAccessStatus() {
      return screenStatus;
    },
  };

  const controller = createMacosComputerUsePermissionsController({
    app,
    BrowserWindow,
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1512, height: 920 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1512, height: 920 } }),
    },
    shell,
    systemPreferences,
    nativeTheme,
    getMainWindow: () => mainWindow,
    platform: "darwin",
    execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
    fsImpl: { existsSync: (p) => p === "/Applications/FlopsDesktop.app" },
    pollIntervalMs: 30,
  });

  const ipcMain = createFakeIpcMain();
  controller.registerIpcHandlers(ipcMain, {
    trustedAppPage: (ev) => ev?.sender === mainWindow.webContents,
  });

  // 1. Untrusted sender is rejected
  const forbidden = await ipcMain.invoke("computer-use-permissions:get-status", { sender: {} });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error, "forbidden");

  // 2. get-status and start-watch never open System Settings or helper window
  const initial = await ipcMain.invoke("computer-use-permissions:get-status", { sender: mainWindow.webContents });
  assert.equal(initial.ok, true);
  assert.equal(initial.accessibility.granted, false);
  assert.equal(initial.screenRecording.granted, false);
  assert.equal(openedUrls.length, 0);
  assert.equal(BrowserWindow.instances.length, 0);

  await ipcMain.invoke("computer-use-permissions:start-watch", { sender: mainWindow.webContents });
  assert.equal(openedUrls.length, 0);
  assert.equal(BrowserWindow.instances.length, 0);

  // 3. Invalid permission key is rejected
  const invalid = await ipcMain.invoke(
    "computer-use-permissions:authorize",
    { sender: mainWindow.webContents },
    { permission: "microphone" },
  );
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, "invalid_permission");
  assert.equal(openedUrls.length, 0);
  assert.equal(BrowserWindow.instances.length, 0);

  // 4. User-initiated authorize for accessibility opens exact System Settings URL + floating helper
  const authAcc = await ipcMain.invoke(
    "computer-use-permissions:authorize",
    { sender: mainWindow.webContents },
    { permission: "accessibility" },
  );
  assert.equal(authAcc.ok, true);
  assert.equal(authAcc.settingsOpened, true);
  assert.equal(authAcc.helperOpened, true);
  assert.deepEqual(openedUrls, [PERMISSION_METADATA.accessibility.settingsUrl]);
  assert.equal(BrowserWindow.instances.length, 1);

  const helperWin = BrowserWindow.instances[0];
  assert.equal(helperWin.shownInactive, true);
  assert.deepEqual(helperWin.alwaysOnTopArgs, [true, "floating"]);
  assert.ok(helperWin.loadedFile.endsWith(path.join("bridge", "macos-permission-helper.html")));

  // 5. Drag start rejects non-helper sender and succeeds for helper sender with exact .app path
  const badDrag = await controller.handleStartDrag({ sender: mainWindow.webContents });
  assert.equal(badDrag.ok, false);
  assert.equal(badDrag.error, "forbidden");
  assert.equal(helperWin.startDragCalls.length, 0);

  const goodDrag = await controller.handleStartDrag({ sender: helperWin.webContents });
  assert.equal(goodDrag.ok, true);
  assert.equal(goodDrag.file, "/Applications/FlopsDesktop.app");
  assert.equal(helperWin.startDragCalls.length, 1);
  assert.equal(helperWin.startDragCalls[0].file, "/Applications/FlopsDesktop.app");
  assert.equal(helperWin.startDragCalls[0].icon.isEmpty(), false);

  // 6. Reveal bundle in Finder works
  const reveal = await ipcMain.invoke("computer-use-permissions:helper:reveal-bundle", { sender: helperWin.webContents });
  assert.equal(reveal.ok, true);
  assert.deepEqual(revealedPaths, ["/Applications/FlopsDesktop.app"]);

  // 7. Live update via polling when Accessibility becomes granted
  accessibilityTrusted = true;
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.ok(
    mainMessages.some((m) => m.channel === "computer-use-permissions:status-changed" && m.payload.accessibility.granted === true),
    "mainWindow should receive live accessibility granted update",
  );
  assert.ok(
    helperWin.sentMessages.some((m) => m.channel === "computer-use-permissions:helper:state" && m.payload.snapshot.accessibility.granted === true),
    "helperWindow should receive live accessibility granted update",
  );

  // 8. Switch to Screen Recording opens Privacy_ScreenCapture and reuses helper window
  const authScr = await ipcMain.invoke(
    "computer-use-permissions:authorize",
    { sender: mainWindow.webContents },
    { permission: "screenRecording" },
  );
  assert.equal(authScr.ok, true);
  assert.equal(BrowserWindow.instances.length, 1);
  assert.equal(openedUrls[1], PERMISSION_METADATA.screenRecording.settingsUrl);

  // 9. Focus/activate immediately picks up Screen Recording grant even after helper closes
  await ipcMain.invoke("computer-use-permissions:helper:close", { sender: helperWin.webContents });
  assert.equal(controller.isHelperOpen(), false);
  screenStatus = "granted";
  app.emit("browser-window-focus");
  const lastMainMsg = mainMessages.at(-1);
  assert.equal(lastMainMsg.payload.screenRecording.granted, true);
  assert.equal(lastMainMsg.payload.allGranted, true);

  // 10. Prompt was NEVER set to true anywhere
  assert.ok(promptArgs.length > 0 && promptArgs.every((v) => v === false));

  // 11. Destroy cleans up listeners
  controller.destroy();
  assert.equal(app.listenerCount("browser-window-focus"), 0);
  assert.equal(app.listenerCount("activate"), 0);
  assert.equal(nativeTheme.listenerCount("updated"), 0);
});

test("preload, SettingsTab, main.js, and UI guard preserve non-macOS behavior and merged single-card layout", () => {
  const preloadSrc = fs.readFileSync(path.join(root, "bridge/preload.js"), "utf8");
  const settingsSrc = fs.readFileSync(path.join(root, "src/components/SettingsTab.jsx"), "utf8");
  const cuSettingsSrc = fs.readFileSync(path.join(root, "src/components/ComputerUseSettings.jsx"), "utf8");
  const componentSrc = fs.readFileSync(path.join(root, "src/components/MacosComputerUsePermissionsSettings.jsx"), "utf8");
  const mainSrc = fs.readFileSync(path.join(root, "main.js"), "utf8");

  assert.match(preloadSrc, /computerUsePermissions:\s*\{/);
  assert.match(preloadSrc, /computer-use-permissions:authorize/);
  assert.match(preloadSrc, /computer-use-permissions:status-changed/);

  const generalStart = settingsSrc.indexOf('{activeSection === "general" ? (');
  const desktopStart = settingsSrc.indexOf('{activeSection === "desktop" ? (');
  const deskPetStart = settingsSrc.indexOf('{activeSection === "deskPet" ? (');
  const generalBlock = settingsSrc.slice(generalStart, desktopStart);
  const desktopBlock = settingsSrc.slice(desktopStart, deskPetStart);

  assert.ok(!generalBlock.includes("ComputerUseSettings"));
  assert.ok(!generalBlock.includes("MacosComputerUsePermissionsSettings"));
  assert.ok(desktopBlock.includes("<ComputerUseSettings coreApi={coreApi} />"));
  assert.ok(!desktopBlock.includes("<MacosComputerUsePermissionsSettings"), "macOS permissions must be merged inside ComputerUseSettings card");
  assert.ok(cuSettingsSrc.includes("<MacosComputerUsePermissionsSettings"));
  assert.match(cuSettingsSrc, /embedded/);
  assert.match(cuSettingsSrc, /桌面控制（Computer Use）/);

  assert.match(componentSrc, /api\?\.platform === "darwin"/);
  assert.match(componentSrc, /if \(!isDarwin \|\| !permApi\) return null;/);

  assert.match(mainSrc, /createMacosComputerUsePermissionsController/);
  assert.match(mainSrc, /macosComputerUsePermissions\?\.destroy\(\)/);
});

test("resolveTccTargetBundle and controller target the real TCC responsible host when dev app is spawned by VS Code", async () => {
  const devBundle = "/Users/dev/Flops/FlopsDesktop/node_modules/.flops-dev-apps/run-b1QZhM/FlopsDesktop.app";
  const devExec = `${devBundle}/Contents/MacOS/Electron`;
  const hostBundle = "/Applications/Visual Studio Code.app";
  const hostExec = `${hostBundle}/Contents/MacOS/Code`;

  const existing = new Set([devBundle, hostBundle]);
  const fsImpl = { existsSync: (p) => existing.has(p) };

  const snap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    systemPreferences: {
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => "denied",
    },
    readResponsibleIdentity: () => ({
      pid: 73588,
      processPath: devExec,
      responsiblePid: 707,
      responsiblePath: hostExec,
    }),
  });

  assert.equal(snap.tccResponsibility.delegatedToHost, true);
  assert.equal(snap.tccResponsibility.responsiblePid, 707);
  assert.equal(snap.runningAppBundle.path, devBundle);
  assert.equal(snap.appBundle.path, hostBundle);
  assert.equal(snap.appBundle.identityKind, "responsible-host");
  assert.equal(snap.appBundle.delegatedToHost, true);
  assert.equal(snap.appBundle.canDrag, true);

  // Non-.app external responsible binary must NOT silently drag the wrong dev bundle
  const binSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    readResponsibleIdentity: () => ({
      pid: 73588,
      processPath: devExec,
      responsiblePid: 1234,
      responsiblePath: "/usr/sbin/sshd",
    }),
  });
  assert.equal(binSnap.tccResponsibility.delegatedToHost, true);
  assert.equal(binSnap.appBundle.path, null);
  assert.equal(binSnap.appBundle.canDrag, false);
  assert.equal(binSnap.appBundle.identityKind, "responsible-binary");

  // Controller drag and reveal must operate on the real TCC responsible host bundle
  const revealed = [];
  const startedDrags = [];
  const createdWindows = [];
  class FakeWin extends EventEmitter {
    constructor() {
      super();
      this._destroyed = false;
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => this._destroyed,
        send: () => {},
        setWindowOpenHandler: () => {},
        startDrag: (payload) => startedDrags.push(payload),
      });
      createdWindows.push(this);
    }
    isDestroyed() { return this._destroyed; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    loadFile() {}
    showInactive() {}
    close() { this._destroyed = true; this.emit("closed"); }
  }

  const controller = createMacosComputerUsePermissionsController({
    app: Object.assign(new EventEmitter(), {
      isPackaged: false,
      getFileIcon: async () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" }),
    }),
    BrowserWindow: FakeWin,
    screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
    shell: {
      openExternal: async () => {},
      showItemInFolder: (p) => revealed.push(p),
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => true,
      getMediaAccessStatus: () => "denied",
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AA==" }) },
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
    execPath: devExec,
    platform: "darwin",
    fsImpl,
    readResponsibleIdentity: () => ({
      pid: 73588,
      processPath: devExec,
      responsiblePid: 707,
      responsiblePath: hostExec,
    }),
  });

  try {
    controller.showHelperWindow({ permissionId: "screenRecording", show: false });
    const helperWin = createdWindows[0];
    const dragRes = await controller.handleStartDrag({ sender: helperWin.webContents });
    assert.equal(dragRes.ok, true);
    assert.equal(dragRes.file, hostBundle);
    assert.equal(startedDrags[0].file, hostBundle);

    const revRes = controller.revealAppBundle();
    assert.equal(revRes.ok, true);
    assert.equal(revRes.path, hostBundle);
    assert.deepEqual(revealed, [hostBundle]);
  } finally {
    controller.destroy();
  }
});

test("4-tier permission target resolution distinguishes system-api, ancestor-heuristic, packaged-launch-heuristic, and unverified", () => {
  const devBundle = "/Users/dev/Flops/FlopsDesktop/node_modules/.flops-dev-apps/run-b1QZhM/FlopsDesktop.app";
  const devExec = `${devBundle}/Contents/MacOS/Electron`;
  const packagedBundle = "/Applications/FlopsDesktop.app";
  const packagedExec = `${packagedBundle}/Contents/MacOS/FlopsDesktop`;
  const vscodeBundle = "/Applications/Visual Studio Code.app";
  const existing = new Set([devBundle, packagedBundle, vscodeBundle]);
  const fsImpl = { existsSync: (p) => existing.has(p) };

  // Helper: nested helper bundle inside Contents/Frameworks resolves to outer host .app
  assert.equal(
    extractOutermostAppBundleFromCommand(
      "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Plugin).app/Contents/MacOS/Code Helper (Plugin) --type=utility",
    ),
    vscodeBundle,
  );

  // Tier 1: system-api self-owned with ad-hoc signing inspection
  const selfSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    pid: 5000,
    ppid: 1,
    readResponsibleIdentity: () => ({
      pid: 5000,
      processPath: devExec,
      responsiblePid: 5000,
      responsiblePath: devExec,
      signing: { inspected: true, isAdHocSigned: true, teamId: "", identifier: "com.flops.desktop" },
    }),
  });
  assert.equal(selfSnap.schemaVersion, PERMISSIONS_SNAPSHOT_SCHEMA_VERSION);
  assert.equal(selfSnap.appBundle.path, devBundle);
  assert.equal(selfSnap.appBundle.canDrag, true);
  assert.equal(selfSnap.appBundle.resolutionMethod, "system-api");
  assert.equal(selfSnap.appBundle.verified, true);
  assert.equal(selfSnap.appBundle.isAdHocSigned, true);
  assert.equal(selfSnap.tccResponsibility.codeSigning.isAdHocSigned, true);

  // Tier 1 edge case: external responsiblePid with empty/unreadable path must NOT fall back to dragging self
  const unreadableRespSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    pid: 5000,
    ppid: 100,
    readResponsibleIdentity: () => ({
      pid: 5000,
      processPath: devExec,
      responsiblePid: 707,
      responsiblePath: "",
    }),
  });
  assert.equal(unreadableRespSnap.appBundle.path, null);
  assert.equal(unreadableRespSnap.appBundle.canDrag, false);
  assert.equal(unreadableRespSnap.appBundle.resolutionMethod, "unverified");
  assert.equal(unreadableRespSnap.appBundle.verified, false);
  assert.equal(unreadableRespSnap.tccResponsibility.delegatedToHost, true);

  // Tier 2: system-api unavailable -> ancestor-heuristic infers outermost external .app (verified=false)
  const procTable = new Map([
    [4000, { ppid: 3000, command: "/bin/zsh -c yarn dev" }],
    [3000, { ppid: 2000, command: "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper" }],
    [2000, { ppid: 1, command: "/Applications/Visual Studio Code.app/Contents/MacOS/Electron" }],
  ]);
  const ancestorDirect = inferExternalHostFromAncestors({
    pid: 5000,
    ppid: 4000,
    runningAppBundle: { path: devBundle },
    readParentProcess: (p) => procTable.get(p) || null,
    fsImpl,
    platform: "darwin",
  });
  assert.equal(ancestorDirect.bundle.path, vscodeBundle);
  assert.equal(ancestorDirect.pid, 2000);

  const inferredSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    pid: 5000,
    ppid: 4000,
    readResponsibleIdentity: () => ({
      pid: 5000,
      processPath: devExec,
      responsiblePid: -1,
      responsiblePath: "",
    }),
    readParentProcess: (p) => procTable.get(p) || null,
  });
  assert.equal(inferredSnap.appBundle.path, vscodeBundle);
  assert.equal(inferredSnap.appBundle.identityKind, "inferred-host");
  assert.equal(inferredSnap.appBundle.delegatedToHost, true);
  assert.equal(inferredSnap.appBundle.canDrag, true);
  assert.equal(inferredSnap.appBundle.resolutionMethod, "ancestor-heuristic");
  assert.equal(inferredSnap.appBundle.verified, false);
  assert.equal(inferredSnap.tccResponsibility.resolutionMethod, "ancestor-heuristic");
  assert.equal(inferredSnap.tccResponsibility.verified, false);
  assert.equal(inferredSnap.tccResponsibility.inferredHostPid, 2000);

  // Tier 3: packaged app launched directly by launchd (ppid=1) when SPI unavailable
  const packagedHeuristicSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: packagedExec,
    app: { isPackaged: true },
    fsImpl,
    pid: 6000,
    ppid: 1,
    readResponsibleIdentity: () => null,
    readParentProcess: () => null,
  });
  assert.equal(packagedHeuristicSnap.appBundle.path, packagedBundle);
  assert.equal(packagedHeuristicSnap.appBundle.canDrag, true);
  assert.equal(packagedHeuristicSnap.appBundle.resolutionMethod, "packaged-launch-heuristic");
  assert.equal(packagedHeuristicSnap.appBundle.verified, false);

  // Tier 4a: dev mode when both SPI and ancestor walk fail -> MUST disable drag, NEVER fall back to dev bundle!
  const unverifiedDevSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: devExec,
    app: { isPackaged: false },
    fsImpl,
    pid: 5000,
    ppid: 4000,
    readResponsibleIdentity: () => null,
    readParentProcess: () => null,
  });
  assert.equal(unverifiedDevSnap.appBundle.path, null);
  assert.equal(unverifiedDevSnap.appBundle.canDrag, false);
  assert.equal(unverifiedDevSnap.appBundle.identityKind, "unverified");
  assert.equal(unverifiedDevSnap.appBundle.resolutionMethod, "unverified");
  assert.equal(unverifiedDevSnap.appBundle.verified, false);
  assert.equal(unverifiedDevSnap.runningAppBundle.path, devBundle);

  // Tier 4b: packaged app spawned by non-launchd daemon without external .app ancestor when SPI fails -> unverified
  const unverifiedDaemonSnap = readPermissionSnapshot({
    platform: "darwin",
    execPath: packagedExec,
    app: { isPackaged: true },
    fsImpl,
    pid: 6000,
    ppid: 999,
    readResponsibleIdentity: () => null,
    readParentProcess: () => ({ ppid: 1, command: "/usr/sbin/sshd" }),
  });
  assert.equal(unverifiedDaemonSnap.appBundle.path, null);
  assert.equal(unverifiedDaemonSnap.appBundle.canDrag, false);
  assert.equal(unverifiedDaemonSnap.appBundle.resolutionMethod, "unverified");
});

test("helper:init exposes schemaVersion, helper:fit-height clamps bounds, and UI guards stale main-process snapshots", async () => {
  const BrowserWindow = createFakeBrowserWindowClass();
  const ipcMain = createFakeIpcMain();
  const controller = createMacosComputerUsePermissionsController({
    app: Object.assign(new EventEmitter(), {
      isPackaged: true,
      getFileIcon: async () => ({ isEmpty: () => false, toDataURL: () => "data:image/png;base64,AAAA" }),
    }),
    BrowserWindow,
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 25, width: 1440, height: 875 } }),
    },
    shell: { openExternal: async () => {}, showItemInFolder: () => {} },
    systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => "denied" },
    nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
    platform: "darwin",
    execPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
    fsImpl: { existsSync: (p) => p === "/Applications/FlopsDesktop.app" },
  });
  controller.registerIpcHandlers(ipcMain, { trustedAppPage: () => true });

  try {
    controller.showHelperWindow({ permissionId: "screenRecording", show: false });
    const helperWin = BrowserWindow.instances[0];

    const init = await ipcMain.invoke("computer-use-permissions:helper:init", { sender: helperWin.webContents });
    assert.equal(init.schemaVersion, PERMISSIONS_SNAPSHOT_SCHEMA_VERSION);
    assert.equal(init.snapshot.schemaVersion, PERMISSIONS_SNAPSHOT_SCHEMA_VERSION);

    const fit = await ipcMain.invoke(
      "computer-use-permissions:helper:fit-height",
      { sender: helperWin.webContents },
      { height: 512 },
    );
    assert.equal(fit.ok, true);
    assert.equal(fit.height, 512);
    assert.equal(helperWin.getBounds().height, 512);

    const clamped = await ipcMain.invoke(
      "computer-use-permissions:helper:fit-height",
      { sender: helperWin.webContents },
      { height: 9999 },
    );
    assert.equal(clamped.ok, true);
    assert.equal(clamped.height, 560);
  } finally {
    controller.destroy();
  }

  // Verify helper preload & Settings React component both guard against stale main-process snapshots
  const helperPreloadSrc = fs.readFileSync(path.join(root, "bridge/macosPermissionHelperPreload.js"), "utf8");
  const helperCssSrc = fs.readFileSync(path.join(root, "bridge/macos-permission-helper.css"), "utf8");
  const settingsCompSrc = fs.readFileSync(path.join(root, "src/components/MacosComputerUsePermissionsSettings.jsx"), "utf8");
  assert.match(helperPreloadSrc, /EXPECTED_SNAPSHOT_SCHEMA_VERSION\s*=\s*2/);
  assert.match(helperPreloadSrc, /isSnapshotVersionMismatch/);
  assert.match(helperCssSrc, /overflow-y:\s*auto/);
  assert.match(settingsCompSrc, /EXPECTED_SNAPSHOT_SCHEMA_VERSION\s*=\s*2/);
});

test("readLiveMacosResponsibleIdentity prefers zero-IPC getProcessIdentity() over getStatus()", () => {
  let getStatusCalls = 0;
  let getIdentCalls = 0;
  const ident = readLiveMacosResponsibleIdentity({
    platform: "darwin",
    appRoot: "/fake/app",
    arch: "arm64",
    fsImpl: { existsSync: () => true },
    loadAddon: () => ({
      getProcessIdentity: () => {
        getIdentCalls += 1;
        return {
          ok: true,
          pid: 555,
          processPath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
          responsiblePid: 555,
          responsiblePath: "/Applications/FlopsDesktop.app/Contents/MacOS/FlopsDesktop",
          signingInspected: true,
          isAdHocSigned: false,
          teamId: "TEAM123",
          signingIdentifier: "studio.xenotech.flopsdesktop",
        };
      },
      getStatus: () => {
        getStatusCalls += 1;
        throw new Error("getStatus must NOT be called when getProcessIdentity is available");
      },
    }),
  });
  assert.equal(getIdentCalls, 1);
  assert.equal(getStatusCalls, 0);
  assert.equal(ident.pid, 555);
  assert.equal(ident.responsiblePid, 555);
  assert.equal(ident.signing.teamId, "TEAM123");
});
