const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, dialog, shell } = require("electron");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const { requestRuntime, waitForRuntimeReady } = require("./bridge/runtimeClient");
const autoUpdater = require("electron-updater").autoUpdater;
const DEFAULT_SERVER_URL = "http://flops.xenotech.studio";
const _updateBase = (process.env.FLOPS_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/$/, "");
const _updateFeedURL = `${_updateBase}/api/desktop-update`;
if (!app.isPackaged) {
  const _devYml = path.join(__dirname, "dev-app-update.yml");
  try { fs.writeFileSync(_devYml, `provider: generic\nurl: ${_updateFeedURL}\n`, "utf8"); } catch (_) {}
  autoUpdater.forceDevUpdateConfig = true;
}
autoUpdater.setFeedURL({ provider: "generic", url: _updateFeedURL });

app.setName("FlopsDesktop");

// 是否打开开发者工具侧边栏
const OPEN_DEV_TOOLS = !app.isPackaged;
const RUNTIME_POLL_INTERVAL_MS = 2000;
const IS_TRAY_STARTUP_MODE = process.argv.includes("--tray-startup");
const SERVICE_LAUNCH_AGENT_LABEL = "com.flops.desktop.service";
const TRAY_STARTUP_ARG = "--tray-startup";
const CLI_COMMAND_PATH = "/usr/local/bin/flops";
const CLI_SHIM_MARKER = "# FlopsDesktop CLI shim";
const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";

function getSettingsPath() {
  return path.join(app.getPath("userData"), SETTINGS_FILENAME);
}

function getOpenConversationsPath() {
  return path.join(app.getPath("userData"), OPEN_CONVERSATIONS_FILENAME);
}

function readOpenConversations() {
  try {
    const p = getOpenConversationsPath();
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (_e) {
    return [];
  }
}

let lastOpenConversations = [];

function writeOpenConversations(list) {
  const data = Array.isArray(list) ? list : [];
  lastOpenConversations = data;
  try {
    const p = getOpenConversationsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
    return data;
  } catch (_e) {
    return [];
  }
}

function readWindowCloseSetting() {
  try {
    const p = getSettingsPath();
    if (!fs.existsSync(p)) return { destroyWindowOnClose: true, showModelPriceInDropdown: true, appIcon: "tray-icon" };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return {
      destroyWindowOnClose: typeof data.destroyWindowOnClose === "boolean" ? data.destroyWindowOnClose : true,
      showModelPriceInDropdown: data.showModelPriceInDropdown !== false,
      appIcon: typeof data.appIcon === "string" && data.appIcon.trim() ? data.appIcon.trim() : "tray-icon",
    };
  } catch (_error) {
    return { destroyWindowOnClose: true, showModelPriceInDropdown: true, appIcon: "tray-icon" };
  }
}

function writeWindowCloseSetting(value) {
  try {
    const p = getSettingsPath();
    const data = { ...readWindowCloseSetting(), ...value };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
  } catch (_error) {
    // ignore
  }
}

let destroyWindowOnClose = true;

if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
  try {
    app.setActivationPolicy("prohibited");
  } catch (_error) {
    // ignore if policy cannot be applied this early
  }
}

if (!IS_TRAY_STARTUP_MODE) {
  const gotUiLock = app.requestSingleInstanceLock({ role: "ui" });
  if (!gotUiLock) {
    app.quit();
  }
}

let mainWindow;
let runtimeProcess = null;
let runtimeOwnedByElectron = false;
let tray = null;
let trayMenu = null;
let runtimeStatusTimer = null;
let isQuitting = false;
let isForceQuitRequested = false;
// 主窗口、托盘、内核等是不同步进程；runtime 暂时不可达时不立刻退出，连续多次失败后再退
let runtimeDownConsecutiveCount = 0;
const RUNTIME_DOWN_QUIT_THRESHOLD = 8;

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

function getPackagedCliBinaryPath() {
  if (!app.isPackaged) {
    return null;
  }
  const binaryName = process.platform === "win32" ? "flops-cli.exe" : "flops-cli";
  const bundleDirName = "flops-cli";
  const candidates = [
    path.join(process.resourcesPath, "cli", process.platform, bundleDirName, binaryName),
    path.join(process.resourcesPath, "cli", bundleDirName, binaryName),
    path.join(process.resourcesPath, "cli", process.platform, binaryName),
    path.join(process.resourcesPath, "cli", binaryName),
  ];
  return candidates.find((candidatePath) => fs.existsSync(candidatePath)) || null;
}

function escapeShellArg(value) {
  return String(value).replace(/'/g, "'\\''");
}

function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function runWithMacAdminPrivileges(shellCommand) {
  const appleScript = `do shell script "${escapeAppleScriptString(shellCommand)}" with administrator privileges`;
  const result = spawnSync("osascript", ["-e", appleScript], { encoding: "utf8" });
  if (result.error) {
    return { ok: false, mode: `osascript_failed:${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim() || "unknown_error";
    return { ok: false, mode: `authorization_failed:${detail}` };
  }
  return { ok: true, mode: "authorized" };
}

function getCliShimScriptContent() {
  const cliBinaryPath = getPackagedCliBinaryPath();
  if (!cliBinaryPath) {
    return null;
  }
  const escapedCliBinary = escapeShellArg(cliBinaryPath);
  return [
    "#!/usr/bin/env bash",
    CLI_SHIM_MARKER,
    `'${escapedCliBinary}' "$@"`,
    "",
  ].join("\n");
}

function getCliInstallStatus() {
  if (process.platform !== "darwin") {
    return { supported: false, installed: false, reason: "unsupported_platform" };
  }
  if (!app.isPackaged) {
    return { supported: false, installed: false, reason: "dev_mode_unsupported" };
  }
  if (!fs.existsSync(CLI_COMMAND_PATH)) {
    return { supported: true, installed: false, path: CLI_COMMAND_PATH };
  }
  try {
    const content = fs.readFileSync(CLI_COMMAND_PATH, "utf8");
    return {
      supported: true,
      installed: content.includes(CLI_SHIM_MARKER),
      path: CLI_COMMAND_PATH,
    };
  } catch (_error) {
    return { supported: true, installed: true, path: CLI_COMMAND_PATH };
  }
}

function installCliCommand() {
  if (process.platform !== "darwin") {
    return { ok: false, mode: "unsupported_platform" };
  }
  if (!app.isPackaged) {
    return { ok: false, mode: "dev_mode_unsupported" };
  }
  const cliBinaryPath = getPackagedCliBinaryPath();
  if (!cliBinaryPath) {
    return { ok: false, mode: "cli_binary_missing" };
  }
  const shimContent = getCliShimScriptContent();
  if (!shimContent) {
    return { ok: false, mode: "shim_build_failed" };
  }
  try {
    const tempShimPath = path.join(app.getPath("userData"), "flops-cli-shim.tmp");
    fs.writeFileSync(tempShimPath, shimContent, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(tempShimPath, 0o755);
    const installCmd = `install -m 755 '${escapeShellArg(tempShimPath)}' '${escapeShellArg(CLI_COMMAND_PATH)}'`;
    const privilegedRun = runWithMacAdminPrivileges(installCmd);
    fs.rmSync(tempShimPath, { force: true });
    if (!privilegedRun.ok) {
      return { ok: false, mode: privilegedRun.mode, path: CLI_COMMAND_PATH };
    }
    return { ok: true, mode: "installed", path: CLI_COMMAND_PATH };
  } catch (error) {
    return { ok: false, mode: `install_failed:${error.message}`, path: CLI_COMMAND_PATH };
  }
}

function uninstallCliCommand() {
  if (process.platform !== "darwin") {
    return { ok: false, mode: "unsupported_platform" };
  }
  if (!fs.existsSync(CLI_COMMAND_PATH)) {
    return { ok: true, mode: "already_removed", path: CLI_COMMAND_PATH };
  }
  const removeCmd = `rm -f '${escapeShellArg(CLI_COMMAND_PATH)}'`;
  const privilegedRun = runWithMacAdminPrivileges(removeCmd);
  if (!privilegedRun.ok) {
    return { ok: false, mode: privilegedRun.mode, path: CLI_COMMAND_PATH };
  }
  return { ok: true, mode: "removed", path: CLI_COMMAND_PATH };
}

function showInfoDialog(message, detail) {
  dialog.showMessageBox({
    type: "info",
    title: "Flops CLI",
    message,
    detail,
  });
}

function showErrorDialog(message, detail) {
  dialog.showMessageBox({
    type: "error",
    title: "Flops CLI",
    message,
    detail,
  });
}

function setupMainMenu() {
  if (IS_TRAY_STARTUP_MODE) {
    return;
  }
  const cliStatus = getCliInstallStatus();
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
            const result = installCliCommand();
            if (result.ok) {
              showInfoDialog("CLI command installed", `You can now run:\n\nflops --help`);
            } else {
              showErrorDialog(
                "Failed to install CLI command",
                `Target path: ${CLI_COMMAND_PATH}\n\n${result.mode}`,
              );
            }
            setupMainMenu();
          },
        },
        {
          label: "Uninstall 'flops' Command",
          enabled: canUninstall,
          click: () => {
            const result = uninstallCliCommand();
            if (result.ok) {
              showInfoDialog("CLI command removed", `Removed: ${CLI_COMMAND_PATH}`);
            } else {
              showErrorDialog("Failed to remove CLI command", result.mode);
            }
            setupMainMenu();
          },
        },
        {
          label: "Show CLI Install Status",
          click: () => {
            const status = getCliInstallStatus();
            if (!status.supported) {
              showInfoDialog("CLI install is unavailable", `Reason: ${status.reason}`);
              return;
            }
            showInfoDialog(
              "CLI install status",
              status.installed
                ? `Installed at: ${CLI_COMMAND_PATH}`
                : `Not installed.\nTarget path: ${CLI_COMMAND_PATH}`,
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
        if (!match) {
          return null;
        }
        return {
          pid: Number.parseInt(match[1], 10),
          command: match[2],
        };
      })
      .filter(Boolean);
  } catch (_error) {
    return [];
  }
}

function cleanupOldPathInstancesBestEffort() {
  if (process.platform !== "darwin") {
    return;
  }
  const currentExecPath = String(process.execPath || "");
  if (!currentExecPath) {
    return;
  }
  const processes = listFlopsDesktopProcessesBestEffort();
  for (const procInfo of processes) {
    const pid = Number(procInfo && procInfo.pid);
    const command = String((procInfo && procInfo.command) || "");
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      continue;
    }
    if (!command.includes("/FlopsDesktop.app/Contents/MacOS/FlopsDesktop")) {
      continue;
    }
    if (command.includes(currentExecPath)) {
      continue;
    }
    try {
      process.kill(pid, "SIGTERM");
    } catch (_error) {
      // ignore cleanup failures
    }
  }
}

function getServiceLaunchAgentPlistPath() {
  return path.join(app.getPath("home"), "Library", "LaunchAgents", `${SERVICE_LAUNCH_AGENT_LABEL}.plist`);
}

function getServiceLaunchAgentRuntimeTarget() {
  if (!app.isPackaged) {
    return null;
  }
  return {
    program: process.execPath,
    args: [TRAY_STARTUP_ARG],
    cwd: path.dirname(process.execPath),
  };
}

function escapePlistXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildServiceLaunchAgentPlist() {
  const runtimeTarget = getServiceLaunchAgentRuntimeTarget();
  if (!runtimeTarget) {
    return null;
  }
  const programArgs = [runtimeTarget.program, ...runtimeTarget.args]
    .map((arg) => `    <string>${escapePlistXml(arg)}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${SERVICE_LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    programArgs,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapePlistXml(runtimeTarget.cwd)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function installServiceLaunchAgent() {
  const plistPath = getServiceLaunchAgentPlistPath();
  const plistContent = buildServiceLaunchAgentPlist();
  if (!plistContent) {
    return { ok: false, mode: "runtime_binary_missing", path: plistPath };
  }
  try {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plistContent, "utf8");
    return { ok: true, path: plistPath };
  } catch (error) {
    return { ok: false, mode: `launch_agent_write_failed:${error.message}`, path: plistPath };
  }
}

function uninstallServiceLaunchAgent() {
  const plistPath = getServiceLaunchAgentPlistPath();
  try {
    if (fs.existsSync(plistPath)) {
      fs.rmSync(plistPath, { force: true });
    }
    return { ok: true, path: plistPath };
  } catch (error) {
    return { ok: false, mode: `launch_agent_remove_failed:${error.message}`, path: plistPath };
  }
}

function refreshServiceLaunchAgentPathIfEnabledBestEffort() {
  if (!app.isPackaged || process.platform !== "darwin") {
    return;
  }
  const plistPath = getServiceLaunchAgentPlistPath();
  if (!fs.existsSync(plistPath)) {
    return;
  }
  try {
    const current = fs.readFileSync(plistPath, "utf8");
    const expected = buildServiceLaunchAgentPlist();
    if (!expected || current === expected) {
      return;
    }
    fs.writeFileSync(plistPath, expected, "utf8");
  } catch (_error) {
    // ignore refresh failure
  }
}

function disableLegacyLoginItemBestEffort() {
  try {
    app.setLoginItemSettings({
      openAtLogin: false,
      path: process.execPath,
      args: [],
    });
  } catch (_error) {
    // ignore legacy settings cleanup errors
  }
}

function getCoreServiceStartupStatus() {
  if (!app.isPackaged) {
    return { ok: true, supported: false, enabled: false, reason: "dev_mode_unsupported" };
  }
  if (process.platform === "darwin") {
    const plistPath = getServiceLaunchAgentPlistPath();
    return {
      ok: true,
      supported: true,
      enabled: fs.existsSync(plistPath),
      mode: "launch_agent",
      path: plistPath,
    };
  }
  const settings = app.getLoginItemSettings({
    path: process.execPath,
    args: [TRAY_STARTUP_ARG],
  });
  return { ok: true, supported: true, enabled: Boolean(settings.openAtLogin) };
}

function setCoreServiceStartupEnabled(enabled) {
  if (!app.isPackaged) {
    return { ok: true, supported: false, enabled: false, reason: "dev_mode_unsupported" };
  }
  if (process.platform === "darwin") {
    disableLegacyLoginItemBestEffort();
    const result = enabled ? installServiceLaunchAgent() : uninstallServiceLaunchAgent();
    if (!result.ok) {
      return {
        ok: false,
        supported: true,
        enabled: Boolean(enabled),
        mode: result.mode,
        path: result.path,
      };
    }
    return getCoreServiceStartupStatus();
  }
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    openAsHidden: true,
    path: process.execPath,
    args: [TRAY_STARTUP_ARG],
  });
  return getCoreServiceStartupStatus();
}

async function ensureServiceProcess() {
  if (await isRuntimeReachable()) {
    return { ok: true, mode: "already_running" };
  }
  const runtimeState = await startPythonRuntime({ forceRestart: false, background: true });
  if (!runtimeState.ok) {
    return runtimeState;
  }
  return { ok: true, mode: "started_new" };
}

function getPythonCommand() {
  if (process.env.PYTHON_EXECUTABLE) {
    return process.env.PYTHON_EXECUTABLE;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function getPackagedRuntimeBinaryPath() {
  const binaryNames = process.platform === "win32" ? ["flops-core.exe", "flops-runtime.exe"] : ["flops-core", "flops-runtime"];
  const bundleNames = ["flops-core", "flops-runtime"];
  const candidates = [
    ...bundleNames.flatMap((bundleName) =>
      binaryNames.map((binaryName) => path.join(process.resourcesPath, "runtime", process.platform, bundleName, binaryName)),
    ),
    ...bundleNames.flatMap((bundleName) =>
      binaryNames.map((binaryName) => path.join(process.resourcesPath, "runtime", bundleName, binaryName)),
    ),
    ...binaryNames.map((binaryName) => path.join(process.resourcesPath, "runtime", process.platform, binaryName)),
    ...binaryNames.map((binaryName) => path.join(process.resourcesPath, "runtime", binaryName)),
  ];
  return candidates.find((candidatePath) => fs.existsSync(candidatePath)) || null;
}

function getRuntimeLaunchTarget() {
  if (!app.isPackaged) {
    return {
      command: getPythonCommand(),
      args: [path.join(__dirname, "python_core", "runtime.py")],
      cwd: __dirname,
      label: "python-source",
    };
  }

  const runtimeBinaryPath = getPackagedRuntimeBinaryPath();
  if (!runtimeBinaryPath) {
    return null;
  }

  return {
    command: runtimeBinaryPath,
    args: [],
    cwd: path.dirname(runtimeBinaryPath),
    label: "packaged-runtime",
  };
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

const ASSETS_DIR = path.join(__dirname, "assets");
const TRAY_ICON_PATH = path.join(ASSETS_DIR, "tray-icon.png");
// macOS 菜单栏标准 22pt，用 22px；Windows/Linux 可稍大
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
      options.push({
        id,
        label: APP_ICON_LABELS[id] || id,
        path: fullPath,
      });
    }
  } catch (_e) {
    // ignore
  }
  if (options.length === 0) {
    options.push({ id: "tray-icon", label: "默认", path: TRAY_ICON_PATH });
  }
  return options;
}

function getSelectedIconPath() {
  const setting = readWindowCloseSetting();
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
    } catch (_e) {
      // fallback to SVG below
    }
  }
  if (!out) {
    const fill = isRunning ? "#22c55e" : "#9ca3af";
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="6" fill="${fill}"/></svg>`;
    const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
    out = nativeImage.createFromDataURL(dataUrl);
  }
  // macOS 菜单栏图标需设为 template，系统才会按浅/深色栏着色（白/黑）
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
    } catch (_e) {
      // ignore
    }
  }
  if (mainWindow && !mainWindow.isDestroyed() && img && !img.isEmpty()) {
    mainWindow.setIcon(img);
  }
  if (tray) {
    const running = await isRuntimeReachable();
    tray.setImage(makeTrayImage(running));
  }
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
        await restartCoreServiceFromUi();
        await refreshRuntimeIndicator();
      },
    },
    { type: "separator" },
    {
      label: "Quit Flops",
      click: async () => {
        isForceQuitRequested = true;
        isQuitting = true;
        await stopCoreServiceFromUi();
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
      if (trayMenu) {
        tray.popUpContextMenu(trayMenu);
      }
    });
  } else {
    tray.setImage(makeTrayImage(isRuntimeRunning));
    tray.setTitle("");
  }
  tray.setToolTip(`Flops Core: ${isRuntimeRunning ? "running" : "stopped"}`);
  rebuildTrayMenu(isRuntimeRunning);
}

async function refreshRuntimeIndicator() {
  const running = await isRuntimeReachable();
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
  // 主窗口还在（含未完全显示/加载中）时不因 runtime 不可达退出，避免启动几秒内闪退
  if (hasMainWindow) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(true);
    return;
  }
  if (isQuitting) {
    return;
  }

  runtimeDownConsecutiveCount += 1;
  if (runtimeDownConsecutiveCount >= RUNTIME_DOWN_QUIT_THRESHOLD) {
    ensureTrayVisible(false);
    isForceQuitRequested = true;
    app.quit();
    return;
  }
  ensureTrayVisible(true);
}

function startRuntimeStatusMonitor() {
  if (runtimeStatusTimer) {
    clearInterval(runtimeStatusTimer);
  }
  runtimeStatusTimer = setInterval(() => {
    refreshRuntimeIndicator().catch(() => {});
  }, RUNTIME_POLL_INTERVAL_MS);
}

function stopRuntimeStatusMonitor() {
  if (runtimeStatusTimer) {
    clearInterval(runtimeStatusTimer);
    runtimeStatusTimer = null;
  }
}

function killRuntimeProcessTree(pid) {
  if (!pid) {
    return;
  }
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch (_error) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (_innerError) {
      return;
    }
  }
  setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (_error) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (_innerError) {
        // ignore if process already exited
      }
    }
  }, 1000).unref();
}

async function isRuntimeReachable() {
  try {
    await requestRuntime("/health");
    return true;
  } catch (_error) {
    return false;
  }
}

async function startPythonRuntime(options = {}) {
  const { forceRestart = false, background = false } = options;
  if (forceRestart) {
    stopPythonRuntime();
  }

  if (runtimeProcess) {
    const healthy = await waitForRuntimeReady(10, 150);
    if (healthy) {
      return { ok: true, mode: "already_running" };
    }
  }

  if (await isRuntimeReachable()) {
    runtimeOwnedByElectron = false;
    return { ok: true, mode: "connected_existing" };
  }

  const launchTarget = getRuntimeLaunchTarget();
  if (!launchTarget) {
    return { ok: false, mode: "runtime_binary_missing" };
  }

  const spawned = spawn(launchTarget.command, launchTarget.args, {
    cwd: launchTarget.cwd,
    stdio: background ? "ignore" : ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32" || background,
    ...(process.platform === "win32" && { windowsHide: true }),
    env: { ...process.env, FLOPDESKTOP_CORE_VERSION: app.getVersion() },
  });

  if (background) {
    spawned.unref();
    runtimeOwnedByElectron = false;
  } else {
    runtimeProcess = spawned;
    runtimeProcess.on("error", (error) => {
      console.error(`python runtime process error: ${error.message}`);
    });

    runtimeProcess.stdout.on("data", (data) => {
      process.stdout.write(`[python-core] ${data}`);
    });
    runtimeProcess.stderr.on("data", (data) => {
      process.stderr.write(`[python-core] ${data}`);
    });

    runtimeProcess.on("exit", (code) => {
      console.log(`python runtime exited: ${code}`);
      runtimeProcess = null;
      runtimeOwnedByElectron = false;
    });

    runtimeOwnedByElectron = true;
  }
  // Packaged PyInstaller onefile runtime can take noticeably longer on first launch.
  const maxChecks = app.isPackaged ? 160 : 30;
  const checkIntervalMs = app.isPackaged ? 250 : 200;
  const ready = await waitForRuntimeReady(maxChecks, checkIntervalMs);
  if (!ready) {
    return { ok: false, mode: "failed_to_start" };
  }
  return { ok: true, mode: "started_new" };
}

async function startCoreServiceFromUi() {
  const serviceState = await ensureServiceProcess();
  if (!serviceState.ok) {
    return { ok: false, mode: serviceState.mode };
  }
  const ready = await waitForRuntimeReady(60, 200);
  return { ok: ready, mode: ready ? "service_running" : "service_start_timeout" };
}

async function stopCoreServiceFromUi() {
  await reportExecutorOfflineBestEffort();
  const shutdown = await requestRuntimeShutdownBestEffort();
  if (shutdown.ok) {
    return { ok: true, mode: shutdown.mode };
  }
  return { ok: false, mode: shutdown.mode };
}

async function restartCoreServiceFromUi() {
  await stopCoreServiceFromUi();
  return startCoreServiceFromUi();
}

async function requestRuntimeWithAutoStart(pathname, init) {
  try {
    return await requestRuntime(pathname, init);
  } catch (_error) {
    const state = await startCoreServiceFromUi();
    if (!state.ok) {
      throw _error;
    }
    return requestRuntime(pathname, init);
  }
}

async function requestRuntimeStatusOnly() {
  try {
    return await requestRuntime("/v1/runtime/info");
  } catch (_error) {
    return {
      ok: false,
      runtime_up: false,
      has_session: false,
      executor: {
        registered: false,
        last_success_at: null,
        last_attempt_at: null,
        last_error: "runtime_unreachable",
      },
    };
  }
}

async function reportExecutorOfflineBestEffort() {
  try {
    const reachable = await isRuntimeReachable();
    if (!reachable) {
      return { ok: false, mode: "runtime_unreachable" };
    }
    await requestRuntime("/v1/executor/offline", {
      method: "POST",
      body: JSON.stringify({}),
    });
    return { ok: true, mode: "reported" };
  } catch (_error) {
    return { ok: false, mode: "report_failed" };
  }
}

async function requestRuntimeShutdownBestEffort() {
  try {
    const reachable = await isRuntimeReachable();
    if (!reachable) {
      return { ok: true, mode: "already_stopped" };
    }
    await requestRuntime("/v1/runtime/shutdown", {
      method: "POST",
      body: JSON.stringify({}),
    });
    for (let i = 0; i < 30; i += 1) {
      const up = await isRuntimeReachable();
      if (!up) {
        return { ok: true, mode: "shutdown_confirmed" };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { ok: false, mode: "shutdown_timeout" };
  } catch (_error) {
    return { ok: false, mode: "shutdown_failed" };
  }
}

async function stopRuntimeGracefully() {
  await reportExecutorOfflineBestEffort();
  const shutdown = await requestRuntimeShutdownBestEffort();
  if (shutdown.ok) {
    runtimeProcess = null;
    runtimeOwnedByElectron = false;
    return { ok: true, mode: shutdown.mode };
  }
  return stopPythonRuntime();
}

function stopPythonRuntime() {
  if (runtimeProcess) {
    killRuntimeProcessTree(runtimeProcess.pid);
    runtimeProcess = null;
    runtimeOwnedByElectron = false;
    return { ok: true, mode: "stopped_owned_process" };
  }
  return { ok: false, mode: "no_owned_process" };
}

function registerIpcHandlers() {
  ipcMain.handle("core:auth:login", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:auth:logout", async () =>
    requestRuntimeWithAutoStart("/v1/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:auth:session", async () => requestRuntimeWithAutoStart("/v1/auth/session"));
  ipcMain.handle("core:auth:validate", async () => requestRuntimeWithAutoStart("/v1/auth/validate"));
  ipcMain.handle("core:runtime:info", async () => requestRuntimeStatusOnly());
  ipcMain.handle("core:runtime:start", async () => {
    const res = await startCoreServiceFromUi();
    return res;
  });
  ipcMain.handle("core:runtime:restart", async () => {
    const res = await restartCoreServiceFromUi();
    return res;
  });
  ipcMain.handle("core:runtime:stop", async () => {
    const res = await stopCoreServiceFromUi();
    return res;
  });
  ipcMain.handle("core:startup:get", async () => getCoreServiceStartupStatus());
  ipcMain.handle("core:startup:set", async (_event, payload) =>
    setCoreServiceStartupEnabled(Boolean(payload && payload.enabled)),
  );
  ipcMain.handle("core:settings:getWindowCloseBehavior", () => {
    const s = readWindowCloseSetting();
    return { destroyWindowOnClose: s.destroyWindowOnClose };
  });
  ipcMain.handle("core:settings:setWindowCloseBehavior", (_event, payload) => {
    const v = Boolean(payload && payload.destroyWindowOnClose);
    destroyWindowOnClose = v;
    writeWindowCloseSetting({ destroyWindowOnClose: v });
    return { destroyWindowOnClose: v };
  });
  ipcMain.handle("core:settings:getShowModelPriceInDropdown", () => {
    const s = readWindowCloseSetting();
    return { showModelPriceInDropdown: s.showModelPriceInDropdown !== false };
  });
  ipcMain.handle("core:settings:setShowModelPriceInDropdown", (_event, payload) => {
    const v = payload && payload.showModelPriceInDropdown !== false;
    writeWindowCloseSetting({ showModelPriceInDropdown: v });
    return { showModelPriceInDropdown: v };
  });
  ipcMain.handle("core:settings:getAppIcon", () => {
    const s = readWindowCloseSetting();
    return { appIcon: s.appIcon };
  });
  ipcMain.handle("core:settings:getAppIconOptions", () => getAppIconOptions());
  ipcMain.handle("core:settings:setAppIcon", async (_event, payload) => {
    const id = payload && typeof payload.appIcon === "string" ? payload.appIcon.trim() : "";
    const options = getAppIconOptions();
    const valid = options.some((o) => o.id === id);
    const toSet = valid ? id : "tray-icon";
    writeWindowCloseSetting({ appIcon: toSet });
    await applyAppIconToWindowAndTray();
    return { appIcon: toSet };
  });
  ipcMain.handle("core:openConversations:get", () => readOpenConversations());
  ipcMain.handle("core:openConversations:set", (_event, list) => writeOpenConversations(list));
  ipcMain.handle("core:chat:listConversations", async () => requestRuntimeWithAutoStart("/v1/chat/conversations"));
  ipcMain.handle("core:chat:getConversation", async (_event, conversationId) =>
    requestRuntimeWithAutoStart(`/v1/chat/conversations/${encodeURIComponent(conversationId)}`));
  ipcMain.handle("core:chat:deleteConversation", async (_event, conversationId) =>
    requestRuntimeWithAutoStart(`/v1/chat/conversations/${encodeURIComponent(conversationId)}`, { method: "DELETE" }));
  ipcMain.handle("core:chat:startConversation", async () =>
    requestRuntimeWithAutoStart("/v1/chat/start", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:chat:send", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/send", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:cancel", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/cancel", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:safetyDecision", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/chat/safety/decision", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:getConfig", async () => requestRuntimeWithAutoStart("/v1/models/config"));
  ipcMain.handle("core:model:set", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/models/select", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:setAllowlist", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/models/allowlist", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:executor:getConfig", async () => requestRuntimeWithAutoStart("/v1/executor/config"));
  ipcMain.handle("core:executor:setConfig", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/config", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:execCommand", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/command", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:listFiles", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/files/list", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:readFile", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/files/read", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:detectRunSummary", async (_event, payload) =>
    requestRuntimeWithAutoStart("/v1/executor/project/run-summary", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("app:getVersion", () => app.getVersion());
  ipcMain.handle("app:checkForUpdates", () => {
    autoUpdater.checkForUpdates().catch((err) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:update-error", { message: err?.message || "检查更新失败" });
      }
    });
    return { ok: true };
  });
  ipcMain.handle("app:quitAndInstall", () => {
    if (autoUpdater) autoUpdater.quitAndInstall(false, true);
  });
  ipcMain.handle("app:getVersionHistory", async () => {
    const platform = process.platform === "win32" ? "win32" : "darwin";
    const url = `${_updateBase}/api/desktop-update/releases?platform=${platform}`;
    return new Promise((resolve) => {
      const mod = url.startsWith("https") ? https : http;
      mod
        .get(url, (res) => {
          let body = "";
          res.on("data", (chunk) => (body += chunk));
          res.on("end", () => {
            try {
              const data = JSON.parse(body);
              resolve({ ok: true, releases: Array.isArray(data) ? data : [] });
            } catch (_e) {
              resolve({ ok: false, releases: [], error: "解析失败" });
            }
          });
        })
        .on("error", (err) => {
          resolve({ ok: false, releases: [], error: err.message || "网络错误" });
        });
    });
  });
  ipcMain.handle("app:downloadVersion", async (_event, payload) => {
    const { version, filename } = payload || {};
    if (!version || !filename) {
      return { ok: false, error: "参数缺失" };
    }
    const downloadUrl = `${_updateBase}/api/desktop-update/${encodeURIComponent(filename)}`;
    const tmpDir = app.getPath("temp");
    const destPath = path.join(tmpDir, filename);

    return new Promise((resolve) => {
      const doRequest = (url, redirectCount) => {
        if (redirectCount > 5) {
          resolve({ ok: false, error: "重定向次数过多" });
          return;
        }
        const reqMod = url.startsWith("https") ? https : http;
        reqMod
          .get(url, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
              doRequest(res.headers.location, redirectCount + 1);
              return;
            }
            if (res.statusCode !== 200) {
              resolve({ ok: false, error: `HTTP ${res.statusCode}` });
              return;
            }
            const fileStream = fs.createWriteStream(destPath);
            const totalBytes = parseInt(res.headers["content-length"] || "0", 10);
            let downloaded = 0;
            res.on("data", (chunk) => {
              downloaded += chunk.length;
              fileStream.write(chunk);
              if (totalBytes > 0 && mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send("app:version-download-progress", {
                  version,
                  percent: Math.round((downloaded / totalBytes) * 100),
                });
              }
            });
            res.on("end", () => {
              fileStream.end(() => {
                shell.openPath(destPath).then(() => {
                  resolve({ ok: true, path: destPath });
                });
              });
            });
            res.on("error", (err) => {
              fileStream.end();
              resolve({ ok: false, error: err.message || "下载失败" });
            });
          })
          .on("error", (err) => {
            resolve({ ok: false, error: err.message || "网络错误" });
          });
      };
      doRequest(downloadUrl, 0);
    });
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

  lastOpenConversations = readOpenConversations();

  mainWindow.on("close", (event) => {
    writeOpenConversations(lastOpenConversations);
    if (!isQuitting) {
      const setting = readWindowCloseSetting();
      if (!setting.destroyWindowOnClose) {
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

app.whenReady().then(async () => {
  cleanupOldPathInstancesBestEffort();
  const winCloseSetting = readWindowCloseSetting();
  destroyWindowOnClose = winCloseSetting.destroyWindowOnClose;

  if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
    app.setActivationPolicy("accessory");
    if (app.dock) {
      app.dock.hide();
    }
  }

  if (IS_TRAY_STARTUP_MODE) {
    await ensureServiceProcess();
    await refreshRuntimeIndicator();
    startRuntimeStatusMonitor();
    registerIpcHandlers();
    setupMainMenu();
    return;
  }

  refreshServiceLaunchAgentPathIfEnabledBestEffort();
  await ensureServiceProcess();
  await refreshRuntimeIndicator();
  startRuntimeStatusMonitor();
  registerIpcHandlers();
  setupMainMenu();
  createWindow();
  setupAutoUpdater();
});

app.on("before-quit", (event) => {
  if (!isForceQuitRequested) {
    // Intercept Cmd+Q: hide all GUI windows but keep tray resident.
    event.preventDefault();
    isQuitting = false;
    hideAllWindowsToBackground();
    return;
  }
  isQuitting = true;
  stopRuntimeStatusMonitor();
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
  if (!IS_TRAY_STARTUP_MODE) {
    return;
  }
  event.preventDefault();
  app.quit();
});

app.on("open-url", (event) => {
  if (!IS_TRAY_STARTUP_MODE) {
    return;
  }
  event.preventDefault();
  app.quit();
});

app.on("second-instance", () => {
  if (IS_TRAY_STARTUP_MODE) {
    return;
  }
  showMainWindow();
});

