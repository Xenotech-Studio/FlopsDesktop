const { app, BrowserWindow } = require("electron");
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const {
  RUNTIME_BASE_URL,
  requestRuntime,
  fetchRuntimeHealth,
  probeRuntimeHealth,
  waitForRuntimeReady,
} = require("../bridge/runtimeClient");
const coreProcess = require("./coreProcess");
const { decideStaleCoreUpgrade, readBundledCoreVersion } = require("./coreUpgradePolicy");
const browserView = require("./browserView");

const RUNTIME_POLL_INTERVAL_MS = 2000;

let runtimeProcess = null;
let runtimeOwnedByElectron = false;
let runtimeStatusTimer = null;
let staleCoreUpgradeChecked = false;
let computerUseBridgeProvider = null;

function setComputerUseBridgeProvider(fn) {
  computerUseBridgeProvider = typeof fn === "function" ? fn : null;
}

/**
 * 用户在设置页主动停掉了 Core —— 在此期间禁止任何自动重启。
 *
 * 没有这个闸门时「停止」几乎不可能观察到成功：requestRuntimeWithAutoStart 在
 * ipcHandlers 里有几十处调用，停完随便哪个后台请求失败都会立刻把 core 拉回来，
 * 而且是谁发的请求谁拉（dev Electron 拉起 python core、托盘拉起 flops-core 二进制），
 * 于是变成多来源 ping-pong。只有显式的 start / restart 才解除。
 */
let coreStoppedByUser = false;

function getRuntimePort() {
  try {
    const parsed = new URL(RUNTIME_BASE_URL);
    if (parsed.port) {
      return Number.parseInt(parsed.port, 10);
    }
    return parsed.protocol === "https:" ? 443 : 80;
  } catch (_error) {
    return 18300;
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
  // 让 core 在 /health 与锁文件里自报"我是谁起的"。三种启动方式进程名各不相同，
  // 停止方靠这个字段才能在 UI 上说清"关掉的是开发模式 / 开机启动 / CLI 的 core"。
  next.FLOPS_CORE_LAUNCHER = app.isPackaged ? "desktop-packaged" : "desktop-dev";
  return next;
}

/**
 * SIGTERM → 等 → SIGKILL 地终结一个 Core。
 *
 * 先 SIGTERM 而不是直接 SIGKILL 是必须的：Core 的后台任务（start_new_session=True）
 * 与 PTY（os.setsid()）都不在它的进程组里，杀进程组带不走，只有 Core 收到 SIGTERM
 * 后自己跑的清理路径能收走它们。
 */
async function killRuntimeProcessTree(pid) {
  if (!pid) {
    return { ok: false, mode: "invalid_pid" };
  }
  return coreProcess.terminateCoreProcess(pid);
}

/** 端口上 core 的身份（新版含 pid/launcher）；不通返回 null。 */
async function getRuntimeIdentity() {
  return fetchRuntimeHealth();
}

async function isRuntimeReachable() {
  return Boolean(await fetchRuntimeHealth());
}

// 连接重置、超时以及无效响应都无法证明 Core 已退出。只有端口拒绝连接，
// 且锁文件没有指向仍存活的同端口进程时，才能判定本地服务已离线。
function isRuntimeOffline({ refused }) {
  if (!refused) return false;
  const lock = coreProcess.readCoreLockFile();
  if (!lock || (lock.port != null && lock.port !== getRuntimePort())) return true;
  try {
    process.kill(lock.pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

/**
 * 定位当前该被终结的 Core，按线索可靠性排序：
 * /health 自报 pid → 锁文件 → 按端口扫监听者。
 *
 * 返回数组而不是单个：Windows 上 SO_REUSEADDR 允许多个进程同时监听同一端口，
 * 历史版本可能留下不止一个实例，必须全部清掉。
 */
async function resolveCoreTargets() {
  const port = getRuntimePort();
  const seen = new Map();
  const add = (pid, extra) => {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0 || n === process.pid) {
      return;
    }
    if (!seen.has(n)) {
      seen.set(n, { pid: n, ...extra });
    }
  };

  const health = await fetchRuntimeHealth();
  if (health && health.pid) {
    add(health.pid, {
      launcher: health.launcher || "",
      coreVersion: health.core_version || "",
      exe: health.exe || "",
      source: "health",
    });
  }

  const lock = coreProcess.readCoreLockFile();
  if (lock && coreProcess.pidAlive(lock.pid)) {
    add(lock.pid, lock);
  }

  for (const pid of coreProcess.findListenerPidsOnPort(port)) {
    add(pid, { source: "port_scan" });
  }

  return [...seen.values()];
}

/**
 * 把当前 Electron 的浏览器反向通道地址推给已在运行的 core。
 *
 * 为什么需要：bridge 是每次 Electron 启动新建的（临时端口 + 每次重随机的 token），而地址**只在
 * spawn 那一刻**通过环境变量传给 core；core 又是 detached 起的、故意能活过 Electron（background
 * 模式下 unref + runtimeOwnedByElectron=false）。于是"只关掉 Electron、core 留着"再打开，新
 * Electron 会探到老 core 健康而不重启它（connected_existing），老 core 手里那份 env 却还指向
 * 已经死掉的旧端口 —— 每条浏览器命令都以 browser bridge unreachable 收场。
 *
 * core 一直在固定端口 18300 上（bridge/runtimeClient.js），Electron 本来就在用它调 /health、
 * /core/runtime/shutdown 等。这里就是在同一条既有通道上补一次通知。
 *
 * 失败一律不算错：旧版 core 没有这个端点会 404，那是预期内的（推不动就退回原来的行为）。
 */
async function pushBrowserBridgeToCore() {
  let info = null;
  try {
    info = browserView.getBridgeInfo();
  } catch (_error) {
    info = null;
  }
  if (!info || !info.url || !info.token) {
    return { ok: false, mode: "no_bridge" };
  }
  // core 此刻是健康的（调用方刚探过），但 requestRuntime 用的 fetch 没有超时；
  // 加一道 abort，别让启动流程被一个卡住的 core 拖住。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await requestRuntime("/core/browser-bridge/update", {
      method: "POST",
      body: JSON.stringify({ url: info.url, token: info.token }),
      signal: controller.signal,
    });
    const healthy = !!(res && res.healthy);
    console.log(`[browser-bridge] pushed to core: ${info.url} (healthy=${healthy})`);
    return { ok: true, mode: healthy ? "healthy" : "pushed_unverified" };
  } catch (error) {
    // 旧版 core：/core/browser-bridge/update 与 /v1 回退都 404 → 抛错。静默降级，
    // 行为与改动前完全一致（env 继承仍然有效，只是不覆盖"只重启 Electron"那一种情况）。
    console.log(`[browser-bridge] push skipped: ${(error && error.message) || error}`);
    return { ok: false, mode: "unsupported_or_unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

async function pushComputerUseBridgeToCore() {
  let info = null;
  try {
    info = computerUseBridgeProvider ? computerUseBridgeProvider() : null;
  } catch (_error) {
    info = null;
  }
  if (!info || !info.url || !info.token) {
    return { ok: false, mode: "no_bridge" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await requestRuntime("/core/computer-use-bridge/update", {
      method: "POST",
      body: JSON.stringify({ url: info.url, token: info.token }),
      signal: controller.signal,
    });
    const healthy = !!(res && res.healthy);
    console.log(`[computer-use-bridge] pushed to core: ${info.url} (healthy=${healthy})`);
    return { ok: true, mode: healthy ? "healthy" : "pushed_unverified" };
  } catch (error) {
    console.log(`[computer-use-bridge] push skipped: ${(error && error.message) || error}`);
    return { ok: false, mode: "unsupported_or_unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

async function startPythonRuntime(options = {}) {
  const state = await startPythonRuntimeInner(options);
  // 无论 core 是我们刚起的还是捡来的，都推一次：自己起的那份 env 本就正确，推送是幂等的空操作
  // 且顺带确认了通道健康；捡来的那份才是真正需要被纠正的。放在这里而不是各个 return 点，
  // 是为了让以后新增的启动路径自动被覆盖。
  if (state && state.ok) {
    await pushBrowserBridgeToCore();
    await pushComputerUseBridgeToCore();
  }
  return state;
}

async function maybeUpgradeIdleStaleCore() {
  if (staleCoreUpgradeChecked || !app.isPackaged) {
    return false;
  }
  staleCoreUpgradeChecked = true;
  const bundledCoreVersion = readBundledCoreVersion();
  if (!bundledCoreVersion) {
    return false;
  }
  const health = await fetchRuntimeHealth();
  if (!health) {
    return false;
  }
  let runtimeInfo = null;
  try {
    runtimeInfo = await requestRuntime("/core/runtime/info", { timeoutMs: 3000 });
  } catch (_error) {
    runtimeInfo = null;
  }
  const decision = decideStaleCoreUpgrade({
    isPackaged: app.isPackaged,
    bundledCoreVersion,
    health,
    runtimeInfo,
  });
  if (!decision.shouldRestart) {
    if (decision.reason === "tasks_active" || decision.reason === "running_tasks_unknown") {
      console.warn(
        `[runtime] running Core v${decision.runningVersion} < bundled v${decision.bundledCoreVersion}; ` +
        `skipping automatic restart (reason=${decision.reason}, tasks=${decision.runningTasks ?? "unknown"})`,
      );
    }
    return false;
  }
  console.log(
    `[runtime] upgrading idle Core v${decision.runningVersion} -> bundled v${decision.bundledCoreVersion} (0 running tasks)`,
  );
  const oldPid = Number(health.pid);
  await reportExecutorOfflineBestEffort();
  const shutdown = await requestRuntimeShutdownBestEffort(6000);
  if (!shutdown.ok || (await isRuntimeReachable())) {
    console.warn(`[runtime] cooperative shutdown for stale Core failed (${shutdown.mode}); keeping existing Core`);
    return false;
  }
  if (Number.isInteger(oldPid) && oldPid > 0) {
    await coreProcess.waitForPidExit(oldPid, 5000);
  }
  return !(await isRuntimeReachable());
}

async function startPythonRuntimeInner(options = {}) {
  const { forceRestart = false, background = false } = options;
  if (forceRestart) {
    await stopPythonRuntime();
  }

  if (runtimeProcess) {
    const healthy = await waitForRuntimeReady(10, 150);
    if (healthy) {
      return { ok: true, mode: "already_running" };
    }
  }

  const probe = await probeRuntimeHealth();
  if (probe.health) {
    const upgraded = await maybeUpgradeIdleStaleCore();
    if (!upgraded) {
      runtimeOwnedByElectron = false;
      return { ok: true, mode: "connected_existing" };
    }
  } else if (!isRuntimeOffline(probe)) {
    return { ok: false, mode: "runtime_unconfirmed" };
  }
  if (coreStoppedByUser && !forceRestart) {
    return { ok: false, mode: "stopped_by_user" };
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
  require("./businessNetwork").invalidateGateway();
  return { ok: true, mode: "started_new" };
}

async function ensureServiceProcess(options = {}) {
  const { userInitiated = false } = options;
  if (await isRuntimeReachable()) {
    const upgraded = await maybeUpgradeIdleStaleCore();
    if (!upgraded) {
      // 这条早退分支绕过了 startPythonRuntime —— 而它恰恰是"老 core 还活着"最常走的一条，
      // 也就是 bridge 地址最需要被纠正的那条。别漏。
      await pushBrowserBridgeToCore();
      await pushComputerUseBridgeToCore();
      return { ok: true, mode: "already_running" };
    }
  }
  if (coreStoppedByUser && !userInitiated) {
    return { ok: false, mode: "stopped_by_user" };
  }
  const runtimeState = await startPythonRuntime({ forceRestart: false, background: true });
  if (!runtimeState.ok) {
    return runtimeState;
  }
  return { ok: true, mode: "started_new" };
}

async function startCoreServiceFromUi() {
  // 显式启动即解除「用户已停止」闸门
  coreStoppedByUser = false;
  const serviceState = await ensureServiceProcess({ userInitiated: true });
  if (!serviceState.ok) {
    return { ok: false, mode: serviceState.mode };
  }
  const ready = await waitForRuntimeReady(60, 200);
  return { ok: ready, mode: ready ? "service_running" : "service_start_timeout" };
}

function isCoreStoppedByUser() {
  return coreStoppedByUser;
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

async function requestRuntimeShutdownBestEffort(waitMs = 6000) {
  try {
    const reachable = await isRuntimeReachable();
    if (!reachable) {
      return { ok: true, mode: "already_stopped" };
    }
    await requestRuntime("/core/runtime/shutdown", {
      method: "POST",
      body: JSON.stringify({}),
      timeoutMs: 5000,
    });
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (!(await isRuntimeReachable())) {
        return { ok: true, mode: "shutdown_confirmed" };
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    return { ok: false, mode: "shutdown_timeout" };
  } catch (_error) {
    return { ok: false, mode: "shutdown_failed" };
  }
}

/**
 * 停止 Core：定位 → 协作式 → 强杀，三段式。
 *
 * 三段缺一不可：
 * - 定位在最前，因为协作式一旦成功，进程就没了，事后无从知道刚才关掉的是谁的 core；
 *   UI 要能告诉用户"关掉的是开发模式 / 开机启动 / CLI 起的那个"。
 * - 协作式优先于强杀：只有 Core 自己能清掉它那些不在自身进程组里的后台任务与 PTY。
 * - 强杀兜底：Core 卡死时协作式永远等不到，旧实现到这里就放弃了（这就是"杀不掉"）。
 */
async function stopCoreServiceFromUi() {
  // 先立闸门：协作式关停要等几秒，这期间任何一个后台 IPC 失败都会把 core 拉回来。
  coreStoppedByUser = true;
  require("./businessNetwork").invalidateGateway();

  const targets = await resolveCoreTargets();
  const described = targets.map((t) => coreProcess.describeCoreTarget(t));

  await reportExecutorOfflineBestEffort();
  const shutdown = await requestRuntimeShutdownBestEffort();

  if (shutdown.ok && !(await isRuntimeReachable())) {
    // 协作式成功。仍要确认进程真的退了：端口空出来（server_close）与进程退出之间
    // 隔着一段清理，先给它走完；真卡在清理里不退的才补刀 —— 留着会挡住下次启动的
    // 单实例守卫。
    for (const target of targets) {
      await coreProcess.waitForPidExit(target.pid, 5000);
    }
    const lingering = targets.filter((t) => coreProcess.pidAlive(t.pid));
    for (const target of lingering) {
      await coreProcess.terminateCoreProcess(target.pid, { graceMs: 3000 });
    }
    return {
      ok: true,
      mode: shutdown.mode,
      stage: "cooperative",
      targets: described,
      killed: [],
    };
  }

  if (targets.length === 0) {
    // 协作式没成，又一个 pid 都定位不到：lsof/ss/netstat 都不可用的环境
    return {
      ok: false,
      mode: "target_unresolved",
      stage: "locate",
      targets: [],
      killed: [],
      detail:
        `Core 仍在 ${RUNTIME_BASE_URL} 上响应，但无法定位其进程。` +
        "请安装 lsof（macOS/Linux）或确保 ss/fuser 可用，或手动结束该进程。",
    };
  }

  const killed = [];
  for (const target of targets) {
    const result = await coreProcess.terminateCoreProcess(target.pid);
    if (result.ok && result.mode !== "already_gone") {
      killed.push(`${coreProcess.describeCoreTarget(target)} → ${result.mode}`);
    }
  }

  const stillUp = await isRuntimeReachable();
  if (stillUp) {
    return {
      ok: false,
      mode: "still_running_after_kill",
      stage: "force",
      targets: described,
      killed,
    };
  }
  return { ok: true, mode: "force_killed", stage: "force", targets: described, killed };
}

async function stopCoreForNetworkRestart() {
  return require('./networkRestart').stopVerifiedCore({
    blockAutoStart: () => { coreStoppedByUser = true; },
    getIdentity: fetchRuntimeHealth,
    listeners: () => coreProcess.findListenerPidsOnPort(getRuntimePort()),
    waitForPidExit: coreProcess.waitForPidExit,
    requestShutdown: identity => requestRuntime('/core/runtime/shutdown-verified', {
      method: 'POST', timeoutMs: 5000,
      body: JSON.stringify({ pid: identity.pid, shutdown_token: identity.shutdown_token }),
    }),
  });
}

async function restartCoreServiceFromUi() {
  const stopped = await stopCoreServiceFromUi();
  const started = await startCoreServiceFromUi();
  if (started.ok) {
    return started;
  }
  // 起不来时把停止阶段的信息带出去，否则 UI 只看到一个没有上下文的 start 失败
  return { ...started, stopStage: stopped.mode, targets: stopped.targets };
}

// 并发请求共享一次恢复，避免重复拉起 Core 或重复推送 bridge 地址。
let recoveryInFlight = null;
// 非拒连错误（如 ECONNRESET）共享轻量健康探测：绝不阻塞调用方等待桥接同步或 Core 完整重启。
let recoveryProbeInFlight = null;

async function recoverRuntime() {
  const state = await ensureServiceProcess();
  if (!state.ok) {
    return false;
  }
  // ensureServiceProcess 在 already_running（刚通过 isRuntimeReachable）与 started_new
  // （startPythonRuntimeInner 内部已完成 waitForRuntimeReady）均已确认就绪，避免再多等一轮 12s 轮询。
  if (state.mode === "already_running" || state.mode === "started_new") {
    return true;
  }
  return waitForRuntimeReady(60, 200);
}

async function probeAndTriggerNonRefusedRecovery() {
  // Core 仍健康（/health 200）：快速结束，不做 2.5s+2.5s 桥接推送也不跑 waitForRuntimeReady。
  if (await isRuntimeReachable()) {
    return;
  }
  // 第二次细分探测：区分“状态未确认（如 /health 也 ECONNRESET）”与“确认已离线（ECONNREFUSED 且无活锁）”。
  const probe = await probeRuntimeHealth();
  if (probe.health || !isRuntimeOffline(probe)) {
    return;
  }
  if (coreStoppedByUser) {
    return;
  }
  // Core 确实在请求中途崩溃离线：在后台单飞拉起新 Core，不阻塞已确定不重放的本次调用方等待整个启动流程。
  if (!recoveryInFlight) {
    recoveryInFlight = recoverRuntime()
      .catch(() => false)
      .finally(() => {
        recoveryInFlight = null;
      });
  }
}

function isLocalCoreConnectionRefusedError(error) {
  const code = String(error?.code || "").toUpperCase();
  return code === "ECONNREFUSED" || code === "WSAECONNREFUSED";
}

async function requestRuntimeWithAutoStart(pathname, init) {
  if (!pathname.startsWith('/core/runtime/') && !pathname.startsWith('/core/network/')) {
    require('./businessNetwork').requireReady();
  }
  init?.signal?.throwIfAborted();
  try {
    return await requestRuntime(pathname, init);
  } catch (_error) {
    // 主动取消不能触发自动启动或重试。
    init?.signal?.throwIfAborted();
    // Core 回了 HTTP 响应（业务错误，如 404/502/504）= 它活着，
    // 拉起 + 重试只会把一次失败放大成多次请求。
    if (_error?.coreError) {
      throw _error;
    }
    // 本地超时说明 TCP 已连上 Core（或正在等上游）：绝不走自动拉起或重放，
    // 否则 12s 超时会翻倍成 24s 打穿调用方预算，还会重放非幂等 POST / mark_read=True GET。
    if (_error?.code === "ETIMEDOUT") {
      throw _error;
    }
    // 用户刚在设置页停掉了 Core：这里有几十处调用点，任何一处自动重启都会让
    // 「停止」看上去没生效。要恢复请显式点启动/重启。
    if (coreStoppedByUser) {
      throw _error;
    }
    // 仅当首包被本机内核 TCP 拒连（ECONNREFUSED / WSAECONNREFUSED，请求字节从未送达 Core）
    // 才等待完整恢复并安全重放一次；对 ECONNRESET / socket hang up 等已建连后断流，
    // 绝不盲目重放非幂等请求，也只做轻量单飞健康探测（必要时后台拉起），不让调用方白等桥接推送或长轮询。
    if (!isLocalCoreConnectionRefusedError(_error)) {
      if (!recoveryInFlight) {
        if (!recoveryProbeInFlight) {
          recoveryProbeInFlight = probeAndTriggerNonRefusedRecovery().finally(() => {
            recoveryProbeInFlight = null;
          });
        }
        await recoveryProbeInFlight;
      }
      init?.signal?.throwIfAborted();
      throw _error;
    }
    if (!recoveryInFlight) {
      recoveryInFlight = recoverRuntime().finally(() => { recoveryInFlight = null; });
    }
    if (!await recoveryInFlight) {
      throw _error;
    }
    init?.signal?.throwIfAborted();
    return requestRuntime(pathname, init);
  }
}

async function requestRuntimeStatusOnly() {
  try {
    const info = await requestRuntime("/core/runtime/info?capabilities=background", { timeoutMs: 5000 });
    if (info.ok === true && info.runtime_up !== false) {
      return { ...info, runtime_up: true, details_state: "current" };
    }
  } catch {
    // A failed detail request says nothing about the local Core process.
  }
  const probe = await probeRuntimeHealth();
  if (probe.health) {
    return { ok: false, runtime_up: true, details_state: "retrying" };
  }
  if (isRuntimeOffline(probe)) {
    return { ok: false, runtime_up: false, details_state: "offline" };
  }
  return { ok: false, runtime_up: null, details_state: "unknown" };
}

async function stopRuntimeGracefully() {
  require("./businessNetwork").invalidateGateway();
  await reportExecutorOfflineBestEffort();
  const shutdown = await requestRuntimeShutdownBestEffort();
  if (shutdown.ok) {
    runtimeProcess = null;
    runtimeOwnedByElectron = false;
    return { ok: true, mode: shutdown.mode };
  }
  return stopPythonRuntime();
}

/**
 * 终结「本 Electron 亲手起的」那个 Core。
 *
 * 注意 runtimeProcess 只在 background=false 时才被赋值，而实际启动路径
 * （ensureServiceProcess）恒用 background=true —— 所以这条路平时走不到，
 * 真正的停止入口是 stopCoreServiceFromUi 的三段式。这里保留是给
 * forceRestart 与 stopRuntimeGracefully 的兜底。
 */
async function stopPythonRuntime() {
  if (runtimeProcess) {
    const pid = runtimeProcess.pid;
    runtimeProcess = null;
    runtimeOwnedByElectron = false;
    await killRuntimeProcessTree(pid);
    return { ok: true, mode: "stopped_owned_process" };
  }
  // 没有"自己的"进程时退回按端口/锁文件定位：core 是 detached 起的，
  // 上一次 Electron 留下的那个对本次进程而言就是"别人的 core"。
  const targets = await resolveCoreTargets();
  if (targets.length === 0) {
    return { ok: false, mode: "no_owned_process" };
  }
  for (const target of targets) {
    await coreProcess.terminateCoreProcess(target.pid);
  }
  return { ok: true, mode: "stopped_located_process" };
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
  getRuntimePort,
  isRuntimeReachable,
  getRuntimeIdentity,
  resolveCoreTargets,
  isCoreStoppedByUser,
  startPythonRuntime,
  stopPythonRuntime,
  killRuntimeProcessTree,
  ensureServiceProcess,
  startCoreServiceFromUi,
  stopCoreServiceFromUi,
  stopCoreForNetworkRestart,
  restartCoreServiceFromUi,
  pushBrowserBridgeToCore,
  pushComputerUseBridgeToCore,
  setComputerUseBridgeProvider,
  requestRuntimeWithAutoStart,
  requestRuntimeStatusOnly,
  reportExecutorOfflineBestEffort,
  requestRuntimeShutdownBestEffort,
  stopRuntimeGracefully,
  startRuntimeStatusMonitor,
  stopRuntimeStatusMonitor,
};
