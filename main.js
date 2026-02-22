const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, dialog } = require("electron");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { requestRuntime, waitForRuntimeReady } = require("./bridge/runtimeClient");

// 是否打开开发者工具侧边栏
const OPEN_DEV_TOOLS = !app.isPackaged;
const RUNTIME_POLL_INTERVAL_MS = 2000;
const IS_SERVICE_MODE = process.argv.includes("--service");
const SERVICE_PID_FILE = "core-service.pid";
const SERVICE_LAUNCH_AGENT_LABEL = "com.flops.desktop.service";
const CLI_COMMAND_PATH = "/usr/local/bin/flops";
const CLI_SHIM_MARKER = "# FlopsDesktop CLI shim";

if (IS_SERVICE_MODE) {
  const gotServiceLock = app.requestSingleInstanceLock({ role: "service" });
  if (!gotServiceLock) {
    app.quit();
  }
}

let mainWindow;
let runtimeProcess = null;
let runtimeOwnedByElectron = false;
let tray = null;
let runtimeStatusTimer = null;
let isQuitting = false;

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
  if (IS_SERVICE_MODE) {
    return;
  }
  const cliStatus = getCliInstallStatus();
  const canInstall = Boolean(cliStatus.supported && !cliStatus.installed);
  const canUninstall = Boolean(cliStatus.supported && cliStatus.installed);
  const template = [
    {
      label: app.name,
      submenu: [{ role: "about" }, { type: "separator" }, { role: "quit" }],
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
      submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function spawnDetachedDesktop(args = []) {
  const spawnArgs = app.isPackaged ? args : [app.getAppPath(), ...args];
  const child = spawn(process.execPath, spawnArgs, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
}

function getServiceLaunchArgs() {
  return ["--service"];
}

function getServiceLaunchAgentPlistPath() {
  return path.join(app.getPath("home"), "Library", "LaunchAgents", `${SERVICE_LAUNCH_AGENT_LABEL}.plist`);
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
  const programArgs = [process.execPath, ...getServiceLaunchArgs()]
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
  try {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, buildServiceLaunchAgentPlist(), "utf8");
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

function disableLegacyLoginItemBestEffort() {
  try {
    app.setLoginItemSettings({
      openAtLogin: false,
      path: process.execPath,
      args: getServiceLaunchArgs(),
    });
  } catch (_error) {
    // ignore legacy settings cleanup errors
  }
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

function wasOpenedAtLoginBestEffort() {
  try {
    const settings = app.getLoginItemSettings();
    return Boolean(settings && settings.wasOpenedAtLogin);
  } catch (_error) {
    return false;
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
    args: getServiceLaunchArgs(),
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
    args: getServiceLaunchArgs(),
  });
  return getCoreServiceStartupStatus();
}

function getServicePidFilePath() {
  return path.join(app.getPath("userData"), SERVICE_PID_FILE);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function readServicePid() {
  try {
    const pidPath = getServicePidFilePath();
    if (!fs.existsSync(pidPath)) {
      return null;
    }
    const value = fs.readFileSync(pidPath, "utf8").trim();
    const pid = Number.parseInt(value, 10);
    return isPidAlive(pid) ? pid : null;
  } catch (_error) {
    return null;
  }
}

function writeServicePid() {
  try {
    const pidPath = getServicePidFilePath();
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, String(process.pid), "utf8");
  } catch (error) {
    console.error(`failed to write service pid file: ${error.message}`);
  }
}

function removeServicePidFile() {
  try {
    const pidPath = getServicePidFilePath();
    if (fs.existsSync(pidPath)) {
      fs.rmSync(pidPath, { force: true });
    }
  } catch (_error) {
    // ignore cleanup failure
  }
}

async function ensureServiceProcess() {
  if (IS_SERVICE_MODE) {
    return { ok: true, mode: "already_service_process" };
  }
  const servicePid = readServicePid();
  if (servicePid) {
    return { ok: true, mode: "already_running", pid: servicePid };
  }
  try {
    spawnDetachedDesktop(getServiceLaunchArgs());
    for (let i = 0; i < 40; i += 1) {
      const pid = readServicePid();
      if (pid) {
        return { ok: true, mode: "started_new", pid };
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { ok: false, mode: "pid_not_ready" };
  } catch (error) {
    console.error(`failed to launch service process: ${error.message}`);
    return { ok: false, mode: "spawn_failed" };
  }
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

function makeTrayImage(isRunning) {
  const fill = isRunning ? "#22c55e" : "#9ca3af";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="10" cy="10" r="6" fill="${fill}"/></svg>`;
  const dataUrl = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  return nativeImage.createFromDataURL(dataUrl);
}

function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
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
}

function rebuildTrayMenu(isRuntimeRunning) {
  if (!tray) {
    return;
  }
  const menu = Menu.buildFromTemplate([
    {
      label: "Open FlopsDesktop",
      click: () => {
        try {
          spawnDetachedDesktop([]);
        } catch (error) {
          console.error(`failed to launch ui process: ${error.message}`);
        }
      },
    },
    { type: "separator" },
    {
      label: "Start Core Service",
      enabled: !isRuntimeRunning,
      click: async () => {
        await startPythonRuntime({ forceRestart: false });
        await refreshRuntimeIndicator();
      },
    },
    {
      label: "Stop Core Service",
      enabled: isRuntimeRunning,
      click: async () => {
        await stopRuntimeGracefully();
        await refreshRuntimeIndicator();
      },
    },
    {
      label: "Restart Core Service",
      enabled: isRuntimeRunning,
      click: async () => {
        await restartPythonRuntime();
        await refreshRuntimeIndicator();
      },
    },
    { type: "separator" },
    {
      label: "Quit Flops",
      click: async () => {
        isQuitting = true;
        await stopRuntimeGracefully();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
}

function ensureTrayVisible(isRuntimeRunning) {
  if (!IS_SERVICE_MODE) {
    return;
  }
  if (!tray) {
    tray = new Tray(makeTrayImage(isRuntimeRunning));
    tray.setTitle("Flops");
    tray.on("click", () => {
      try {
        spawnDetachedDesktop([]);
      } catch (error) {
        console.error(`failed to launch ui process: ${error.message}`);
      }
    });
  } else {
    tray.setImage(makeTrayImage(isRuntimeRunning));
    tray.setTitle("Flops");
  }
  tray.setToolTip(`FlopsDesktop Core: ${isRuntimeRunning ? "running" : "stopped"}`);
  rebuildTrayMenu(isRuntimeRunning);
}

async function refreshRuntimeIndicator() {
  if (!IS_SERVICE_MODE) {
    return;
  }
  const running = await isRuntimeReachable();
  ensureTrayVisible(running);
}

function startRuntimeStatusMonitor() {
  if (!IS_SERVICE_MODE) {
    return;
  }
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
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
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
  const { forceRestart = false } = options;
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

  runtimeProcess = spawn(launchTarget.command, launchTarget.args, {
    cwd: launchTarget.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });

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
  // Packaged PyInstaller onefile runtime can take noticeably longer on first launch.
  const maxChecks = app.isPackaged ? 160 : 30;
  const checkIntervalMs = app.isPackaged ? 250 : 200;
  const ready = await waitForRuntimeReady(maxChecks, checkIntervalMs);
  if (!ready) {
    return { ok: false, mode: "failed_to_start" };
  }
  return { ok: true, mode: "started_new" };
}

async function restartPythonRuntime() {
  await stopRuntimeGracefully();
  return startPythonRuntime({ forceRestart: false });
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
  await requestRuntimeShutdownBestEffort();
  const servicePid = readServicePid();
  if (!servicePid) {
    return { ok: true, mode: "service_not_running" };
  }
  try {
    process.kill(servicePid, "SIGTERM");
  } catch (error) {
    return { ok: false, mode: `signal_failed:${error.message}` };
  }

  for (let i = 0; i < 50; i += 1) {
    if (!isPidAlive(servicePid)) {
      removeServicePidFile();
      return { ok: true, mode: "stopped" };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  return { ok: false, mode: "stop_timeout" };
}

async function restartCoreServiceFromUi() {
  await stopCoreServiceFromUi();
  return startCoreServiceFromUi();
}

async function requestRuntimeWithAutoStart(pathname, init) {
  try {
    return await requestRuntime(pathname, init);
  } catch (_error) {
    const state = IS_SERVICE_MODE ? await startPythonRuntime({ forceRestart: false }) : await startCoreServiceFromUi();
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
  ipcMain.handle("core:chat:listConversations", async () => requestRuntimeWithAutoStart("/v1/chat/conversations"));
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
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: OPEN_DEV_TOOLS ? 1600 : 1200,
    height: 800,
    minWidth: 400,
    minHeight: 300,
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
    mainWindow.webContents.openDevTools();
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  if (IS_SERVICE_MODE && process.platform === "darwin" && app.dock) {
    app.dock.hide();
  }

  if (IS_SERVICE_MODE) {
    writeServicePid();
    const runtimeState = await startPythonRuntime();
    if (!runtimeState.ok) {
      console.error("Python core runtime failed to start in time.");
    }
    await refreshRuntimeIndicator();
    startRuntimeStatusMonitor();
    return;
  }

  if (process.platform === "darwin" && wasOpenedAtLoginBestEffort()) {
    await ensureServiceProcess();
    app.quit();
    return;
  }

  await ensureServiceProcess();
  registerIpcHandlers();
  setupMainMenu();
  createWindow();
});

app.on("before-quit", () => {
  isQuitting = true;
  if (!IS_SERVICE_MODE) {
    return;
  }
  stopRuntimeStatusMonitor();
  reportExecutorOfflineBestEffort().catch(() => {});
  stopPythonRuntime();
  destroyTray();
  removeServicePidFile();
});

app.on("window-all-closed", () => {
  if (IS_SERVICE_MODE) {
    return;
  }
  app.quit();
});

app.on("activate", () => {
  if (IS_SERVICE_MODE) {
    return;
  }
  if (!mainWindow) {
    createWindow();
    return;
  }
  showMainWindow();
});

process.on("SIGTERM", () => {
  if (IS_SERVICE_MODE) {
    isQuitting = true;
    app.quit();
  }
});

process.on("SIGINT", () => {
  if (IS_SERVICE_MODE) {
    isQuitting = true;
    app.quit();
  }
});
