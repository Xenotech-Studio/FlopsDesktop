const { app, BrowserWindow, ipcMain } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const { requestRuntime, waitForRuntimeReady } = require("./bridge/runtimeClient");

// 是否打开开发者工具侧边栏
const OPEN_DEV_TOOLS = true;

let mainWindow;
let runtimeProcess = null;
let runtimeOwnedByElectron = false;

function getPythonCommand() {
  if (process.env.PYTHON_EXECUTABLE) {
    return process.env.PYTHON_EXECUTABLE;
  }
  return process.platform === "win32" ? "python" : "python3";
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

  const runtimeScript = path.join(__dirname, "python_core", "runtime_server.py");
  const pythonCommand = getPythonCommand();

  runtimeProcess = spawn(pythonCommand, [runtimeScript], {
    cwd: __dirname,
    stdio: ["ignore", "pipe", "pipe"],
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
  const ready = await waitForRuntimeReady(30, 200);
  if (!ready) {
    return { ok: false, mode: "failed_to_start" };
  }
  return { ok: true, mode: "started_new" };
}

function stopPythonRuntime() {
  if (runtimeProcess) {
    runtimeProcess.kill();
    runtimeProcess = null;
    runtimeOwnedByElectron = false;
    return { ok: true, mode: "stopped_owned_process" };
  }
  return { ok: false, mode: "no_owned_process" };
}

function registerIpcHandlers() {
  ipcMain.handle("core:auth:login", async (_event, payload) =>
    requestRuntime("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:auth:logout", async () =>
    requestRuntime("/v1/auth/logout", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:auth:session", async () => requestRuntime("/v1/auth/session"));
  ipcMain.handle("core:auth:validate", async () => requestRuntime("/v1/auth/validate"));
  ipcMain.handle("core:runtime:info", async () => requestRuntime("/v1/runtime/info"));
  ipcMain.handle("core:runtime:start", async () => startPythonRuntime({ forceRestart: false }));
  ipcMain.handle("core:runtime:restart", async () => startPythonRuntime({ forceRestart: true }));
  ipcMain.handle("core:runtime:stop", async () => stopPythonRuntime());
  ipcMain.handle("core:chat:listConversations", async () => requestRuntime("/v1/chat/conversations"));
  ipcMain.handle("core:chat:startConversation", async () =>
    requestRuntime("/v1/chat/start", {
      method: "POST",
      body: JSON.stringify({}),
    }),
  );

  ipcMain.handle("core:chat:send", async (_event, payload) =>
    requestRuntime("/v1/chat/send", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:cancel", async (_event, payload) =>
    requestRuntime("/v1/chat/cancel", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:chat:safetyDecision", async (_event, payload) =>
    requestRuntime("/v1/chat/safety/decision", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:model:getConfig", async () => requestRuntime("/v1/models/config"));
  ipcMain.handle("core:model:set", async (_event, payload) =>
    requestRuntime("/v1/models/select", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );

  ipcMain.handle("core:executor:getConfig", async () => requestRuntime("/v1/executor/config"));
  ipcMain.handle("core:executor:setConfig", async (_event, payload) =>
    requestRuntime("/v1/executor/config", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:execCommand", async (_event, payload) =>
    requestRuntime("/v1/executor/command", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:listFiles", async (_event, payload) =>
    requestRuntime("/v1/executor/files/list", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:readFile", async (_event, payload) =>
    requestRuntime("/v1/executor/files/read", {
      method: "POST",
      body: JSON.stringify(payload || {}),
    }),
  );
  ipcMain.handle("core:executor:detectRunSummary", async (_event, payload) =>
    requestRuntime("/v1/executor/project/run-summary", {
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

  mainWindow.loadURL("http://localhost:3000");

  if (OPEN_DEV_TOOLS) {
    mainWindow.webContents.openDevTools();
  }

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
});

app.on("before-quit", () => {
  stopPythonRuntime();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
