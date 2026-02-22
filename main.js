const { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage } = require("electron");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { requestRuntime, waitForRuntimeReady } = require("./bridge/runtimeClient");

// 是否打开开发者工具侧边栏
const OPEN_DEV_TOOLS = !app.isPackaged;
const RUNTIME_POLL_INTERVAL_MS = 2000;

let mainWindow;
let runtimeProcess = null;
let runtimeOwnedByElectron = false;
let tray = null;
let runtimeStatusTimer = null;
let isQuitting = false;

function getPythonCommand() {
  if (process.env.PYTHON_EXECUTABLE) {
    return process.env.PYTHON_EXECUTABLE;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function getPackagedRuntimeBinaryPath() {
  const binaryName = process.platform === "win32" ? "flops-runtime.exe" : "flops-runtime";
  const candidates = [
    path.join(process.resourcesPath, "runtime", process.platform, binaryName),
    path.join(process.resourcesPath, "runtime", binaryName),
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

function hideMainWindow() {
  if (mainWindow && mainWindow.isVisible()) {
    mainWindow.hide();
  }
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
    { label: "Open FlopsDesktop", click: showMainWindow },
    { type: "separator" },
    {
      label: "Start Runtime",
      enabled: !isRuntimeRunning,
      click: async () => {
        await startPythonRuntime({ forceRestart: false });
        await refreshRuntimeIndicator();
      },
    },
    {
      label: "Stop Runtime",
      enabled: isRuntimeRunning,
      click: async () => {
        await stopRuntimeGracefully();
        await refreshRuntimeIndicator();
      },
    },
    {
      label: "Restart Runtime",
      enabled: isRuntimeRunning,
      click: async () => {
        await restartPythonRuntime();
        await refreshRuntimeIndicator();
      },
    },
    { type: "separator" },
    {
      label: "Quit",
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
  if (!isRuntimeRunning) {
    destroyTray();
    return;
  }
  if (!tray) {
    tray = new Tray(makeTrayImage(true));
    tray.setTitle("Flops");
    tray.on("click", showMainWindow);
  } else {
    tray.setImage(makeTrayImage(true));
    tray.setTitle("Flops");
  }
  tray.setToolTip("FlopsDesktop Runtime: running");
  rebuildTrayMenu(true);
}

async function refreshRuntimeIndicator() {
  const running = await isRuntimeReachable();
  ensureTrayVisible(running);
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

async function requestRuntimeWithAutoStart(pathname, init) {
  try {
    return await requestRuntime(pathname, init);
  } catch (_error) {
    const state = await startPythonRuntime({ forceRestart: false });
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

async function stopRuntimeGracefully() {
  await reportExecutorOfflineBestEffort();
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
    const res = await startPythonRuntime({ forceRestart: false });
    await refreshRuntimeIndicator();
    return res;
  });
  ipcMain.handle("core:runtime:restart", async () => {
    const res = await restartPythonRuntime();
    await refreshRuntimeIndicator();
    return res;
  });
  ipcMain.handle("core:runtime:stop", async () => {
    const res = await stopRuntimeGracefully();
    await refreshRuntimeIndicator();
    return res;
  });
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

  mainWindow.on("close", (event) => {
    if (!isQuitting) {
      event.preventDefault();
      hideMainWindow();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  const runtimeState = await startPythonRuntime();
  if (!runtimeState.ok) {
    console.error("Python core runtime failed to start in time.");
  }
  registerIpcHandlers();
  createWindow();
  await refreshRuntimeIndicator();
  startRuntimeStatusMonitor();
});

app.on("before-quit", () => {
  isQuitting = true;
  stopRuntimeStatusMonitor();
  reportExecutorOfflineBestEffort().catch(() => {});
  stopPythonRuntime();
  destroyTray();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (!mainWindow) {
    createWindow();
    return;
  }
  showMainWindow();
});
