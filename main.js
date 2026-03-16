const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, dialog, shell } = require("electron");
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const autoUpdater = require("electron-updater").autoUpdater;

const settings = require("./main/settings");
const cliInstall = require("./main/cliInstall");
const launchAgent = require("./main/launchAgent");
const runtime = require("./main/runtime");
const { registerIpcHandlers } = require("./main/ipcHandlers");

const DEFAULT_SERVER_URL = "http://flops.xenotech.studio";
const _updateBase = (process.env.FLOPS_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/$/, "");
const _updateFeedURL = `${_updateBase}/api/desktop-update`;
if (!app.isPackaged) {
  const _devYml = path.join(__dirname, "dev-app-update.yml");
  try {
    fs.writeFileSync(_devYml, `provider: generic\nurl: ${_updateFeedURL}\n`, "utf8");
  } catch (_) {}
  autoUpdater.forceDevUpdateConfig = true;
}
autoUpdater.setFeedURL({ provider: "generic", url: _updateFeedURL });

app.setName("FlopsDesktop");

const OPEN_DEV_TOOLS = !app.isPackaged;
const IS_TRAY_STARTUP_MODE = process.argv.includes("--tray-startup");
const TRAY_STARTUP_ARG = "--tray-startup";
const RUNTIME_DOWN_QUIT_THRESHOLD = 8;

if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
  try {
    app.setActivationPolicy("prohibited");
  } catch (_error) {}
}

if (!IS_TRAY_STARTUP_MODE) {
  const gotUiLock = app.requestSingleInstanceLock({ role: "ui" });
  if (!gotUiLock) {
    app.quit();
  }
}

let mainWindow;
let tray = null;
let trayMenu = null;
let isQuitting = false;
let isForceQuitRequested = false;
let destroyWindowOnClose = true;
let lastOpenConversations = [];
let runtimeDownConsecutiveCount = 0;

function getMainWindow() {
  return mainWindow;
}

function hideAllWindowsToBackground() {
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    if (!win.isDestroyed()) {
      win.hide();
    }
  }
  if (process.platform === "darwin" && app.dock) {
    app.dock.hide();
  }
}

function listFlopsDesktopProcessesBestEffort() {
  try {
    const result = spawnSync("pgrep", ["-fal", "FlopsDesktop"], { encoding: "utf8" });
    if (result.error || result.status !== 0 || !result.stdout) {
      return [];
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const match = line.match(/^(\d+)\s+(.+)$/);
        if (!match) return null;
        return { pid: Number.parseInt(match[1], 10), command: match[2] };
      })
      .filter(Boolean);
  } catch (_error) {
    return [];
  }
}

function cleanupOldPathInstancesBestEffort() {
  if (process.platform !== "darwin") return;
  const currentExecPath = String(process.execPath || "");
  if (!currentExecPath) return;
  const processes = listFlopsDesktopProcessesBestEffort();
  for (const procInfo of processes) {
    const pid = Number(procInfo && procInfo.pid);
    const command = String((procInfo && procInfo.command) || "");
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    if (!command.includes("/FlopsDesktop.app/Contents/MacOS/FlopsDesktop")) continue;
    if (command.includes(currentExecPath)) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch (_error) {}
  }
}

function setupMainMenu() {
  if (IS_TRAY_STARTUP_MODE) return;
  const cliStatus = cliInstall.getCliInstallStatus();
  const canInstall = Boolean(cliStatus.supported && !cliStatus.installed);
  const canUninstall = Boolean(cliStatus.supported && cliStatus.installed);
  const template = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "检查更新",
          click: () => {
            if (autoUpdater) autoUpdater.checkForUpdates().catch(() => {});
          },
        },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "CLI",
      submenu: [
        {
          label: "Install 'flops' Command",
          enabled: canInstall,
          click: () => {
            const result = cliInstall.installCliCommand();
            if (result.ok) {
              cliInstall.showInfoDialog("CLI command installed", "You can now run:\n\nflops --help");
            } else {
              cliInstall.showErrorDialog("Failed to install CLI command", `Target path: ${cliInstall.CLI_COMMAND_PATH}\n\n${result.mode}`);
            }
            setupMainMenu();
          },
        },
        {
          label: "Uninstall 'flops' Command",
          enabled: canUninstall,
          click: () => {
            const result = cliInstall.uninstallCliCommand();
            if (result.ok) {
              cliInstall.showInfoDialog("CLI command removed", `Removed: ${cliInstall.CLI_COMMAND_PATH}`);
            } else {
              cliInstall.showErrorDialog("Failed to remove CLI command", result.mode);
            }
            setupMainMenu();
          },
        },
        {
          label: "Show CLI Install Status",
          click: () => {
            const status = cliInstall.getCliInstallStatus();
            if (!status.supported) {
              cliInstall.showInfoDialog("CLI install is unavailable", `Reason: ${status.reason}`);
              return;
            }
            cliInstall.showInfoDialog(
              "CLI install status",
              status.installed ? `Installed at: ${cliInstall.CLI_COMMAND_PATH}` : `Not installed.\nTarget path: ${cliInstall.CLI_COMMAND_PATH}`,
            );
          },
        },
      ],
    },
    {
      label: "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "copy" }, { role: "paste" }],
    },
    {
      label: "View",
      submenu: [{ role: "reload" }, { role: "forceReload" }, { role: "toggleDevTools" }],
    },
    {
      label: "Window",
      submenu: [{ role: "close" }, { role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const ASSETS_DIR = path.join(__dirname, "assets");
const TRAY_ICON_PATH = path.join(ASSETS_DIR, "tray-icon.png");
const TRAY_ICON_SIZE = process.platform === "darwin" ? 20 : 48;

const APP_ICON_LABELS = {
  "tray-icon": "默认",
  "icon-alt": "彩色",
  "icon-thin": "细体无边框",
};

function getAppIconOptions() {
  const options = [];
  try {
    if (!fs.existsSync(ASSETS_DIR)) return options;
    const names = fs.readdirSync(ASSETS_DIR);
    for (const name of names) {
      if (!/\.png$/i.test(name)) continue;
      const id = name.replace(/\.png$/i, "");
      const fullPath = path.join(ASSETS_DIR, name);
      if (!fs.existsSync(fullPath)) continue;
      options.push({ id, label: APP_ICON_LABELS[id] || id, path: fullPath });
    }
  } catch (_e) {}
  if (options.length === 0) {
    options.push({ id: "tray-icon", label: "默认", path: TRAY_ICON_PATH });
  }
  return options;
}

function getSelectedIconPath() {
  const setting = settings.readWindowCloseSetting();
  const options = getAppIconOptions();
  const found = options.find((o) => o.id === setting.appIcon);
  return found ? found.path : TRAY_ICON_PATH;
}

function makeTrayImage(isRunning) {
  const iconPath = getSelectedIconPath();
  let out = null;
  if (fs.existsSync(iconPath)) {
    try {
      const buf = fs.readFileSync(iconPath);
      const img = nativeImage.createFromBuffer(buf);
      const resized = img.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
      if (!resized.isEmpty()) out = resized;
    } catch (_e) {}
  }
  if (!out) {
    const fill = isRunning ? "#22c55e" : "#9ca3af";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="6" fill="${fill}"/></svg>`;
    const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    out = nativeImage.createFromDataURL(dataUrl);
  }
  if (out && process.platform === "darwin" && typeof out.setTemplateImage === "function") {
    out.setTemplateImage(true);
  }
  return out;
}

async function applyAppIconToWindowAndTray() {
  const iconPath = getSelectedIconPath();
  let img = null;
  if (fs.existsSync(iconPath)) {
    try {
      img = nativeImage.createFromPath(iconPath);
      if (img.isEmpty()) img = null;
    } catch (_e) {}
  }
  if (mainWindow && !mainWindow.isDestroyed() && img && !img.isEmpty()) {
    mainWindow.setIcon(img);
  }
  if (tray) {
    const running = await runtime.isRuntimeReachable();
    tray.setImage(makeTrayImage(running));
  }
}

function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (process.platform === "darwin" && app.dock) {
    app.dock.show();
  }
  if (!mainWindow.isVisible()) {
    mainWindow.show();
  }
  mainWindow.focus();
}

function destroyTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
  trayMenu = null;
}

function rebuildTrayMenu(isRuntimeRunning) {
  trayMenu = Menu.buildFromTemplate([
    {
      label: "Open FlopsDesktop",
      click: () => showMainWindow(),
    },
    { type: "separator" },
    {
      label: "Restart Core Service",
      enabled: isRuntimeRunning,
      click: async () => {
        await runtime.restartCoreServiceFromUi();
        await refreshRuntimeIndicator();
      },
    },
    { type: "separator" },
    {
      label: "Quit Flops",
      click: async () => {
        isForceQuitRequested = true;
        isQuitting = true;
        await runtime.stopCoreServiceFromUi();
        app.quit();
      },
    },
  ]);
}

function ensureTrayVisible(isRuntimeRunning) {
  if (!isRuntimeRunning) {
    destroyTray();
    return;
  }
  if (!tray) {
    tray = new Tray(makeTrayImage(isRuntimeRunning));
    tray.setTitle("");
    tray.on("click", () => showMainWindow());
    tray.on("right-click", () => {
      if (trayMenu) tray.popUpContextMenu(trayMenu);
    });
  } else {
    tray.setImage(makeTrayImage(isRuntimeRunning));
    tray.setTitle("");
  }
  tray.setToolTip(`Flops Core: ${isRuntimeRunning ? "running" : "stopped"}`);
  rebuildTrayMenu(isRuntimeRunning);
}

async function refreshRuntimeIndicator() {
  const running = await runtime.isRuntimeReachable();
  const hasVisibleWindows = BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isVisible());
  const hasMainWindow = mainWindow && !mainWindow.isDestroyed();

  if (running) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(true);
    return;
  }
  if (hasVisibleWindows) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(false);
    return;
  }
  if (hasMainWindow) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(true);
    return;
  }
  if (isQuitting) return;

  runtimeDownConsecutiveCount += 1;
  if (runtimeDownConsecutiveCount >= RUNTIME_DOWN_QUIT_THRESHOLD) {
    ensureTrayVisible(false);
    isForceQuitRequested = true;
    app.quit();
    return;
  }
  ensureTrayVisible(true);
}

function createWindow() {
  const windowIconPath = getSelectedIconPath();
  mainWindow = new BrowserWindow({
    width: OPEN_DEV_TOOLS ? 1600 : 1200,
    height: 800,
    minWidth: 400,
    minHeight: 300,
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, "dist", "index.html"));
  } else {
    mainWindow.loadURL("http://localhost:3000");
  }

  if (OPEN_DEV_TOOLS) {
    mainWindow.webContents.once("did-finish-load", () => {
      mainWindow.webContents.openDevTools();
    });
  }

  if (process.platform === "darwin" && app.dock) {
    app.dock.show();
  }

  lastOpenConversations = settings.readOpenConversations();

  mainWindow.on("close", (event) => {
    settings.writeOpenConversations(lastOpenConversations);
    if (!isQuitting) {
      if (!destroyWindowOnClose) {
        event.preventDefault();
        mainWindow.hide();
        if (process.platform === "darwin" && app.dock) {
          app.dock.hide();
        }
      }
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    if (process.platform === "darwin" && app.dock && !isQuitting) {
      app.dock.hide();
    }
  });
}

function setupAutoUpdater() {
  if (!autoUpdater) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on("update-available", (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:update-available", { version: info.version });
    }
  });
  autoUpdater.on("update-not-available", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:update-not-available");
    }
  });
  autoUpdater.on("download-progress", (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:update-download-progress", progress);
    }
  });
  autoUpdater.on("update-downloaded", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:update-downloaded");
    }
    dialog
      .showMessageBox({
        type: "info",
        title: "更新已就绪",
        message: "新版本已下载完成，退出 Flops 后将自动安装更新。",
        buttons: ["退出并安装", "稍后"],
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall(false, true);
      })
      .catch(() => {});
  });
  autoUpdater.on("error", (err) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("app:update-error", { message: err.message });
    }
  });
}

app.whenReady().then(async () => {
  cleanupOldPathInstancesBestEffort();
  const winCloseSetting = settings.readWindowCloseSetting();
  destroyWindowOnClose = winCloseSetting.destroyWindowOnClose;

  if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
    app.setActivationPolicy("accessory");
    if (app.dock) {
      app.dock.hide();
    }
  }

  if (IS_TRAY_STARTUP_MODE) {
    await runtime.ensureServiceProcess();
    await refreshRuntimeIndicator();
    runtime.startRuntimeStatusMonitor(refreshRuntimeIndicator);
    registerIpcHandlers({
      ipcMain,
      app,
      getMainWindow,
      runtime,
      settings,
      launchAgent,
      getAppIconOptions,
      applyAppIconToWindowAndTray,
      setLastOpenConversations: (list) => {
        lastOpenConversations = list;
      },
      getDestroyWindowOnClose: () => destroyWindowOnClose,
      setDestroyWindowOnClose: (v) => {
        destroyWindowOnClose = v;
      },
      autoUpdater,
      updateBaseUrl: _updateBase,
      shell,
    });
    setupMainMenu();
    return;
  }

  launchAgent.refreshServiceLaunchAgentPathIfEnabledBestEffort();
  await runtime.ensureServiceProcess();
  await refreshRuntimeIndicator();
  runtime.startRuntimeStatusMonitor(refreshRuntimeIndicator);
  registerIpcHandlers({
    ipcMain,
    app,
    getMainWindow,
    runtime,
    settings,
    launchAgent,
    getAppIconOptions,
    applyAppIconToWindowAndTray,
    setLastOpenConversations: (list) => {
      lastOpenConversations = list;
    },
    getDestroyWindowOnClose: () => destroyWindowOnClose,
    setDestroyWindowOnClose: (v) => {
      destroyWindowOnClose = v;
    },
    autoUpdater,
    updateBaseUrl: _updateBase,
    shell,
  });
  setupMainMenu();
  createWindow();
  setupAutoUpdater();
});

app.on("before-quit", (event) => {
  if (!isForceQuitRequested) {
    event.preventDefault();
    isQuitting = false;
    hideAllWindowsToBackground();
    return;
  }
  isQuitting = true;
  runtime.stopRuntimeStatusMonitor();
  destroyTray();
});

app.on("window-all-closed", () => {
  if (process.platform === "darwin" && !isQuitting) {
    return;
  }
  app.quit();
});

app.on("activate", () => {
  if (!mainWindow) {
    createWindow();
    return;
  }
  showMainWindow();
});

app.on("open-file", (event) => {
  if (!IS_TRAY_STARTUP_MODE) return;
  event.preventDefault();
  app.quit();
});

app.on("open-url", (event) => {
  if (!IS_TRAY_STARTUP_MODE) return;
  event.preventDefault();
  app.quit();
});

app.on("second-instance", () => {
  if (IS_TRAY_STARTUP_MODE) return;
  showMainWindow();
});
