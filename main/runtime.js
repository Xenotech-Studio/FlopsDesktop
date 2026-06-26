const { app, BrowserWindow } = require("electron");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const { requestRuntime, waitForRuntimeReady } = require("../bridge/runtimeClient");

const RUNTIME_POLL_INTERVAL_MS = 2000;

let runtimeProcess = null;
let runtimeOwnedByElectron = false;
let runtimeStatusTimer = null;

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
      args: [path.join(__dirname, "..", "python_core", "runtime.py")],
      cwd: path.join(__dirname, ".."),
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

/** 与交互式登录 shell 对齐的 PATH，供 Core 子进程继承（失败则沿用 process.env）。 */
function tryGetLoginPathForCore() {
  try {
    if (process.platform === "win32") {
      const sysRoot = process.env.SystemRoot || "C:\\Windows";
      const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      if (!fs.existsSync(psExe)) {
        return null;
      }
      const r = spawnSync(
        psExe,
        [
          "-NoLogo",
          "-NoProfile",
          "-Command",
          "$u=[Environment]::GetEnvironmentVariable('Path','User');$m=[Environment]::GetEnvironmentVariable('Path','Machine');if($m -and $u){$m+';'+$u}elseif($m){$m}else{$u}",
        ],
        { encoding: "utf8", timeout: 12000, windowsHide: true },
      );
      if (r.error || r.status !== 0) {
        return null;
      }
      const p = (r.stdout || "").replace(/\r/g, "").trim();
      return p || null;
    }
    const shell = process.env.SHELL || "/bin/zsh";
    if (!fs.existsSync(shell)) {
      return null;
    }
    const r = spawnSync(shell, ["-ilc", 'printf %s "$PATH"'], {
      encoding: "utf8",
      timeout: 12000,
    });
    if (r.error || r.status !== 0) {
      return null;
    }
    const p = (r.stdout || "").trim();
    return p || null;
  } catch (_e) {
    return null;
  }
}

/** 不传给 Core 子进程的环境变量名（桌面/CLI 自身版本等，Core 只认 python_core/version.txt）。 */
const CORE_SPAWN_STRIP_ENV_KEYS = new Set([
  "FLOPDESKTOP_CORE_VERSION",
  "FLOPS_DESKTOP_VERSION",
  "FLOPS_GUI_VERSION",
  "FLOPS_APP_VERSION",
  "FLOPS_CLI_VERSION",
  "npm_package_version",
]);

function buildCoreProcessEnv() {
  const next = { ...process.env };
  for (const k of CORE_SPAWN_STRIP_ENV_KEYS) {
    delete next[k];
  }
  const loginPath = tryGetLoginPathForCore();
  if (loginPath) {
    next.PATH = loginPath;
  }
  // Core stderr 是 pipe/inherit；关掉 Python 缓冲，确保 print(..., file=sys.stderr) 即时可见。
  next.PYTHONUNBUFFERED = "1";
  return next;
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

  // dev（!app.isPackaged）下即使 background 也把 Core stderr inherit 到 yarn dev 终端，
  // 否则 background 的 "ignore" 会把 [resume-core] 等 stderr 埋点全部丢进 /dev/null。
  // inherit 直接复用父进程 fd，没有 pipe 缓冲、不需要读端，detached+unref 后子进程仍持有该 fd。
  const devInheritStderr = !app.isPackaged && background;
  const spawned = spawn(launchTarget.command, launchTarget.args, {
    cwd: launchTarget.cwd,
    stdio: background
      ? (devInheritStderr ? ["ignore", "ignore", "inherit"] : "ignore")
      : ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32" || background,
    ...(process.platform === "win32" && { windowsHide: true }),
    env: buildCoreProcessEnv(),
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
      const text = data.toString();
      for (const line of text.split("\n")) {
        if (!line) continue;
        for (const win of BrowserWindow.getAllWindows()) {
          win.webContents
            .executeJavaScript(`console.log('[core]', ${JSON.stringify(line)});`)
            .catch(() => {});
        }
      }
    });

    runtimeProcess.on("exit", (code) => {
      console.log(`python runtime exited: ${code}`);
      runtimeProcess = null;
      runtimeOwnedByElectron = false;
    });

    runtimeOwnedByElectron = true;
  }
  const maxChecks = app.isPackaged ? 160 : 30;
  const checkIntervalMs = app.isPackaged ? 250 : 200;
  const ready = await waitForRuntimeReady(maxChecks, checkIntervalMs);
  if (!ready) {
    return { ok: false, mode: "failed_to_start" };
  }
  return { ok: true, mode: "started_new" };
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

async function startCoreServiceFromUi() {
  const serviceState = await ensureServiceProcess();
  if (!serviceState.ok) {
    return { ok: false, mode: serviceState.mode };
  }
  const ready = await waitForRuntimeReady(60, 200);
  return { ok: ready, mode: ready ? "service_running" : "service_start_timeout" };
}

async function reportExecutorOfflineBestEffort() {
  try {
    const reachable = await isRuntimeReachable();
    if (!reachable) {
      return { ok: false, mode: "runtime_unreachable" };
    }
    await requestRuntime("/core/executor/offline", {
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
    await requestRuntime("/core/runtime/shutdown", {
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
    return await requestRuntime("/core/runtime/info");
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

function startRuntimeStatusMonitor(onTick) {
  if (runtimeStatusTimer) {
    clearInterval(runtimeStatusTimer);
  }
  runtimeStatusTimer = setInterval(() => {
    onTick().catch(() => {});
  }, RUNTIME_POLL_INTERVAL_MS);
}

function stopRuntimeStatusMonitor() {
  if (runtimeStatusTimer) {
    clearInterval(runtimeStatusTimer);
    runtimeStatusTimer = null;
  }
}

module.exports = {
  RUNTIME_POLL_INTERVAL_MS,
  getRuntimeLaunchTarget,
  getPythonCommand,
  getPackagedRuntimeBinaryPath,
  isRuntimeReachable,
  startPythonRuntime,
  stopPythonRuntime,
  killRuntimeProcessTree,
  ensureServiceProcess,
  startCoreServiceFromUi,
  stopCoreServiceFromUi,
  restartCoreServiceFromUi,
  requestRuntimeWithAutoStart,
  requestRuntimeStatusOnly,
  reportExecutorOfflineBestEffort,
  requestRuntimeShutdownBestEffort,
  stopRuntimeGracefully,
  startRuntimeStatusMonitor,
  stopRuntimeStatusMonitor,
};
