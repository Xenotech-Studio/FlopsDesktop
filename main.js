const {
  app,
  BrowserWindow,
  Menu,
  Tray,
  ipcMain,
  nativeImage,
  dialog,
  shell,
  nativeTheme,
  globalShortcut,
  powerMonitor,
  screen,
  safeStorage,
  systemPreferences,
  desktopCapturer,
} = require("electron");
// Set the native default before any session/renderer is created. In Electron 45,
// session/WebContents UA overrides alone do not reach OOPIF JS and fetch.
// Preserve the existing policy (only remove Electron's product token), including
// real runtime/platform information and native Client Hints. This is app-wide;
// explicit device-emulation overrides still take precedence.
app.userAgentFallback = app.userAgentFallback.replace(/\sElectron\/[^\s]+/g, "");

const { execFile, spawnSync } = require("child_process");
const execFileAsync = require("node:util").promisify(execFile);
const fs = require("fs");
const path = require("path");
const businessNetwork = require('./main/businessNetwork');
const trayMenuHelper = require("./main/trayMenu");
const autoUpdater = require("electron-updater").autoUpdater;
const { createDesktopUpdaterController } = require("./main/desktopUpdater");

const { registerSystemVolume } = require("./main/systemVolume");

const settings = require("./main/settings");
const { createMotionPreferenceController } = require("./main/motionPreference");
const mainWindowState = require("./main/mainWindowState");
const launchAgent = require("./main/launchAgent");
const runtime = require("./main/runtime");
const portForwardControl = require("./main/portForwardControl");
const { registerIpcHandlers } = require("./main/ipcHandlers");
const conversationAudioRegistry = require("./main/conversationAudioRegistry");
const { installExternalUrlGuard, routeToRenderer } = require("./main/externalUrlGuard");
const browserView = require("./main/browserView");
const { warmupMacosFilesystemPrivacyProbes } = require("./main/macosFilesystemPrivacyProbe");
const { createMacosComputerUsePermissionsController } = require("./main/macosComputerUsePermissions");
const { createComputerUseController } = require("./main/computerUse");
const { registerNativeScroll } = require("./main/nativeScroll");
const { registerNativeWorkspaceKeys } = require("./main/nativeWorkspaceKeys");
const { installMacWorkspaceKeyRelay } = require("./main/macWorkspaceKeyRelay");
const { installComposerFocus } = require("./main/pageNavigationRelay");
let nativeScroll;
let nativeWorkspaceKeys;
let macosComputerUsePermissions = null;
let computerUse = null;
let macosYarnDevAcceptanceHost = null;
let motionPreferenceController = null;

function registerMotionWebContents(wc) {
  try {
    return motionPreferenceController ? motionPreferenceController.registerWebContents(wc) : false;
  } catch (_e) {
    return false;
  }
}

function isReducedMotionEffective() {
  try {
    return motionPreferenceController ? motionPreferenceController.isReducedMotionEffective() : false;
  } catch (_e) {
    return false;
  }
}

function getMacosYarnDevAcceptanceHost() {
  if (macosYarnDevAcceptanceHost !== null) return macosYarnDevAcceptanceHost;
  if (
    process.platform !== "darwin" ||
    app.isPackaged !== false ||
    IS_TRAY_STARTUP_MODE ||
    !process.argv.includes("--flops-development-instance")
  ) {
    macosYarnDevAcceptanceHost = false;
    return false;
  }
  try {
    const { createMacosYarnDevMainProcessHost } = require("./tests/checkbox-acceptance/yarnDevMenuAdapter");
    const host = createMacosYarnDevMainProcessHost({
      app,
      BrowserWindow,
      screen,
      dialog,
      getMainWindow,
      getComputerUse: () => computerUse,
      argv: process.argv,
    });
    macosYarnDevAcceptanceHost = host && host.isEligible() ? host : false;
  } catch (_e) {
    macosYarnDevAcceptanceHost = false;
  }
  return macosYarnDevAcceptanceHost;
}

// GPU 加速: Electron 默认 blocklist 会关掉 M 芯片的硬件合成，强制软件渲染
// 导致 FlowTask 画布平移/网页渲染严重卡顿；三条 flag 恢复 Metal 硬件路径。
//
// 但这三条 flag 是"无视黑名单强制开 GPU"——如果某台机器的驱动本身有问题（黑名单本来就是为了
// 保护这类机器），强制打开反而更容易撞上 GPU 进程崩溃，崩溃后 Chromium 会在本次运行内自动永久
// 回退软件渲染，是"只有这个 app 卡、其它软件不卡"的可疑成因之一（见 composerPerfDebug.js）。
// 设置页「输入框性能诊断」下有一个临时 A/B 对比开关：用户点一下就持久化这个标记位并重启，
// 下次启动这里读到就整个跳过强制开 GPU，改走官方 API 彻底关掉硬件加速（比裸 --disable-gpu
// 更彻底，一并挡掉 GPU 进程本身），拿"关掉后还卡不卡"当铁证，不用去解读一堆遥测数字。
const forceDisableGpuAccel = Boolean(settings.readWindowCloseSetting().forceDisableGpuAccel);
if (forceDisableGpuAccel) {
  app.disableHardwareAcceleration();
} else if (process.platform === "darwin") {
  app.commandLine.appendSwitch("ignore-gpu-blocklist");
  app.commandLine.appendSwitch("enable-gpu-rasterization");
  app.commandLine.appendSwitch("enable-oop-rasterization");
}

// 内建浏览器的「安全上下文白名单」：把用户点名的 http origin 交给 Chromium 当作安全来源。
//
// 为什么需要：WebCodecs / getUserMedia / 地理位置 / 通知 / Service Worker 只在**安全上下文**
// （https 或 localhost）暴露。而专业用户常常要访问 http://<局域网IP>:<port> 上自建的服务，
// 那种 origin 天生不安全，站点只能降级（例如高画质离线重渲染退回实时录屏）。
// 安全上下文是**按文档自身 origin** 判定的，不会因为宿主是 Electron 就沾光，所以除了这个
// 开关没有别的口子：webPreferences 没有对应字段（webSecurity:false 关的是同源策略，
// 不影响 isSecureContext），CDP 的 Security/Emulation 域也没有相应命令。
//
// 三条硬约束，都体现在这里的写法上：
//   ① **必须在 app ready 之前 append**（Electron 命令行开关的既定要求）——所以放在模块顶层，
//      与上面那三条 GPU flag 同处，早于任何 whenReady 逻辑；
//   ② **一个开关、值里逗号分隔多个 origin**。重复 append 同名开关只有最后一次生效，
//      所以必须 join 成一条，不能循环 append；
//   ③ 它是**进程级**的，对本应用所有 webContents 生效（含 cobrowser 的 WebContentsView）。
//      Electron 19+ 才真正把它传播到渲染子进程（electron/electron#33189），我们在 40.x。
// 因此它也**没法热切**：改完设置必须重启，UI 据 markTrustedInsecureOriginsApplied 记下的
// 这一份与当前存盘值比对，如实提示"重启后生效"。
//
// 读盘早于 ready 是安全的：app.getPath("userData") 在 ready 前即可用，且本应用不改 userData
// 路径。整体 try 兜底——配置读不出来最多是白名单不生效，绝不能让应用起不来。
try {
  const trustedInsecureOrigins = settings.normalizeTrustedInsecureOrigins(
    settings.readWindowCloseSetting().cobrowserTrustedInsecureOrigins,
  );
  if (trustedInsecureOrigins.length) {
    app.commandLine.appendSwitch("unsafely-treat-insecure-origin-as-secure", trustedInsecureOrigins.join(","));
  }
  settings.markTrustedInsecureOriginsApplied(trustedInsecureOrigins);
} catch (_e) {
  settings.markTrustedInsecureOriginsApplied([]);
}
const floatBall = require("./main/floatBall");
const quickOpenGlobal = require("./main/quickOpenGlobalShortcut");
const { installWindowCloseShortcut } = require("./main/windowCloseShortcut");
const { createAuxWorkspaceManager } = require("./main/auxWorkspaceManager");
const auxWorkspace = createAuxWorkspaceManager();
const { UI_LAYOUT_LOCAL_STORAGE_KEYS } = require("./main/uiLayoutCacheKeys");

const DEFAULT_SERVER_URL = "https://flops.xenotech.studio";
const _updateBase = (process.env.FLOPS_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/$/, "");
/** Intel Mac 使用独立 feed，以便拉取 x64 的 latest-mac.yml（Apple 芯片仍为 /api/desktop-update）。 */
const _desktopUpdateFeedBase =
  process.platform === "darwin" && process.arch !== "arm64"
    ? `${_updateBase}/api/desktop-update-mac-x64`
    : `${_updateBase}/api/desktop-update`;
if (!app.isPackaged) {
  const _devYml = path.join(__dirname, "dev-app-update.yml");
  try {
    fs.writeFileSync(_devYml, `provider: generic\nurl: ${_desktopUpdateFeedBase}\n`, "utf8");
  } catch (_) {}
  autoUpdater.forceDevUpdateConfig = true;
}
autoUpdater.setFeedURL({ provider: "generic", url: _desktopUpdateFeedBase });

app.setName("FlopsDesktop");

/** 未打包（如 `yarn dev`）：不自动开 DevTools；F12 独立窗口、Shift+F12 窗口内右侧停靠 */
const IS_UNPACKAGED = !app.isPackaged;
const IS_SUPERVISED_DEV = process.platform === "darwin" && IS_UNPACKAGED &&
  process.argv.includes("--flops-dev-supervised");
const IS_TRAY_STARTUP_MODE = process.argv.includes("--tray-startup");
const TRAY_STARTUP_ARG = "--tray-startup";
const RUNTIME_DOWN_QUIT_THRESHOLD = 8;

/**
 * 全局「新开对话」：与渲染层 `app:quick-open-new-chat` 一致（欢迎页 + 聚焦居中输入）。
 * 主快捷键默认 Shift+Space，可在设置中修改；另固定尝试注册备用 Control+Shift+G（见 main/quickOpenGlobalShortcut.js）。
 * 主窗口未显示时：若桌宠已开启且快捷对话未打开，第一次快捷键只打开桌宠输入框；再按或快捷对话已开则打开主窗口并走欢迎页。
 */

if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
  try {
    app.setActivationPolicy("prohibited");
  } catch (_error) {}
}

if (!IS_TRAY_STARTUP_MODE) {
  const gotUiLock = app.requestSingleInstanceLock({ role: "ui" });
  if (!gotUiLock) {
    app.quit();
  } else {
    registerSystemVolume({ app, ipcMain, setDictationMuted: browserView.setDictationMuted });
  }
}

/** 主窗口默认尺寸（与 createWindow 一致；停靠 DevTools 时在宽度上加 MAIN_DEVTOOLS_DOCKED_EXTRA_WIDTH） */
const MAIN_WINDOW_DEFAULT_WIDTH = 815;
const MAIN_WINDOW_DEFAULT_HEIGHT = 650;
const MAIN_WINDOW_MIN_WIDTH = 400;
const MAIN_WINDOW_MIN_HEIGHT = 300;
const MAIN_DEVTOOLS_DOCKED_EXTRA_WIDTH = 700;

let mainWindow;
let mainWindowStateTracker = null;
const quickOpenDispatch = require("./main/quickOpenDispatch").createQuickOpenDispatch({
  ipcMain, getMainWindow: () => mainWindow, openLegacy: quickOpenNewChatFromGlobalShortcut,
});
const { createMacosBrowserOpenUrlController } = require("./main/macosBrowserOpenUrl");
const macosBrowserOpenUrl = createMacosBrowserOpenUrlController({
  platform: process.platform,
  isTrayStartupMode: IS_TRAY_STARTUP_MODE,
  isAppReady: () => app.isReady(),
  getMainWindow: () => mainWindow,
  ensureMainWindowVisible: () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
    } else {
      showMainWindow();
    }
  },
});
let tray = null;
let trayMenu = null;
let desktopUpdater = null;
let isQuitting = false;
let isForceQuitRequested = false;
let destroyWindowOnClose = true;
let lastOpenConversations = [];
let runtimeDownConsecutiveCount = 0;
/** 当前是否已对「窗口内停靠 DevTools」加宽主窗（仅 Shift+F12 路径；关闭任意 DevTools 时需恢复） */
let mainDockedDevToolsWidthBumpApplied = false;
let mainDevToolsResizeInProgress = false;
let mainDevToolsResizeSettleTimer = null;
/** 全局快捷唤起欢迎页的临时小窗态：未发生后续用户手动调整前，不覆盖持久化的窗口偏好 */
let welcomeDefaultOverrideActive = false;
let welcomeDefaultProgrammaticInProgress = false;
let welcomeDefaultProgrammaticSettleTimer = null;

function getMainWindowStateFilePath() {
  return path.join(app.getPath("userData"), mainWindowState.MAIN_WINDOW_STATE_FILENAME);
}

function beginDevToolsResizeSuppression() {
  mainDevToolsResizeInProgress = true;
  if (mainDevToolsResizeSettleTimer) clearTimeout(mainDevToolsResizeSettleTimer);
  mainDevToolsResizeSettleTimer = setTimeout(() => {
    mainDevToolsResizeSettleTimer = null;
    mainDevToolsResizeInProgress = false;
  }, 450);
}

function beginWelcomeDefaultOverride() {
  welcomeDefaultOverrideActive = true;
  welcomeDefaultProgrammaticInProgress = true;
  if (welcomeDefaultProgrammaticSettleTimer) clearTimeout(welcomeDefaultProgrammaticSettleTimer);
  welcomeDefaultProgrammaticSettleTimer = setTimeout(() => {
    welcomeDefaultProgrammaticSettleTimer = null;
    welcomeDefaultProgrammaticInProgress = false;
  }, 450);
}

function clearWelcomeDefaultOverride() {
  welcomeDefaultOverrideActive = false;
  welcomeDefaultProgrammaticInProgress = false;
  if (welcomeDefaultProgrammaticSettleTimer) {
    clearTimeout(welcomeDefaultProgrammaticSettleTimer);
    welcomeDefaultProgrammaticSettleTimer = null;
  }
}

function isMainWindowStatePersistenceSuppressed() {
  return Boolean(
    mainDockedDevToolsWidthBumpApplied ||
      mainDevToolsResizeInProgress ||
      welcomeDefaultOverrideActive ||
      welcomeDefaultProgrammaticInProgress,
  );
}

function flushMainWindowState() {
  try {
    mainWindowStateTracker?.flush();
  } catch (_e) {}
}

function getMainWindow() {
  return mainWindow;
}

/**
 * Executor / 桌面端：系统「选择文件夹」对话框（macOS securityScopedBookmarks）。
 * 必须于 app.ready 之前注册：若仅放在 registerIpcHandlers 且主流程 await 异常，会出现
 *「No handler registered for app:chooseDirectoryForFilesystemAccess」；与 Core 是否运行无关。
 */
ipcMain.handle("app:chooseDirectoryForFilesystemAccess", async () => {
  const win = typeof getMainWindow === "function" ? getMainWindow() : null;
  const bw = win && typeof win.isDestroyed === "function" && !win.isDestroyed() ? win : null;

  /** @type {import("electron").OpenDialogOptions} */
  const opts = {
    title: "授予文件夹访问",
    buttonLabel: "选择文件夹",
    properties: ["openDirectory"],
    message:
      process.platform === "darwin"
        ? "请选择本会话里 Executor 常读写的目录（例如你的工作区或其上级）。\n" +
            "若在 macOS 上首次访问受保护路径，可能会出现系统权限提示。"
        : "请选择本会话里 Executor 常读写的目录（例如你的工作区或其上级）。",
  };
  if (process.platform === "darwin") {
    opts.securityScopedBookmarks = true;
  }

  try {
    const result = await dialog.showOpenDialog(bw, opts);
    if (result.canceled) {
      return { ok: false, error: "cancelled" };
    }
    const filePaths = Array.isArray(result.filePaths) ? result.filePaths.filter(Boolean) : [];
    if (filePaths.length === 0) {
      return { ok: false, error: "cancelled" };
    }
    return { ok: true, paths: filePaths };
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
});

ipcMain.handle("app:warmMacosFilesystemPrivacyProbes", () => warmupMacosFilesystemPrivacyProbes());

/**
 * 与 tray「Quit」一致：before-quit 在 !isForceQuitRequested 时会 preventDefault；electron-updater
 * 的 quitAndInstall 须先设 isForceQuitRequested，否则安装流程不会真正退出。先停 Core 再装，减轻
 * 仅关主窗时子进程未退的残留（ARM 上更易遇到）。
 */
async function runQuitAndInstallUpdate() {
  flushMainWindowState();
  auxWorkspace.beginAppQuit("quit-and-install");
  isForceQuitRequested = true;
  try {
    await runtime.stopCoreServiceFromUi();
  } catch (_e) {}
  if (autoUpdater) {
    autoUpdater.quitAndInstall(false, true);
  }
}

/**
 * 重启应用（退出后自动起一个新实例）。
 *
 * 目前唯一的调用方是内建浏览器设置里的「安全上下文白名单」：那个白名单经
 * --unsafely-treat-insecure-origin-as-secure 在 ready 之前 append，而 Chromium 把它解析进
 * SecureOriginAllowlist 单例时**只解析一次就缓存**（ParseCmdlineIfNeeded 有 has_cmdline_been_parsed_
 * 守卫），首次解析发生在第一个渲染子进程启动时（= 主窗口创建那一刻）。所以运行时再 appendSwitch
 * 改不动它，销毁重建 WebContentsView 也没用（新 renderer 拿到的是缓存里的旧表）——**只能整个进程重启**。
 *
 * ① `isForceQuitRequested = true` 是关键，不是可选项：before-quit 在它为假时会 preventDefault
 *    并把窗口藏到后台（见文件末尾那个 handler）。不设它的表现是「点了重启，窗口没了，应用没重启」。
 * ② 先停 Core 再退，理由同 runQuitAndInstallUpdate：减轻子进程残留。
 * ③ 用 app.quit() 而不是官方示例里的 app.exit(0)：exit 会跳过 before-quit / will-quit，
 *    destroyTray、stopRuntimeStatusMonitor、桌宠窗口销毁、browserView.destroyAll 就都不跑了。
 *    既然已有 force-quit 机制，走 quit 更干净，也与上面更新安装那条路一致。
 *
 * 单实例锁的边角：本应用启动时 requestSingleInstanceLock({role:"ui"})，拿不到锁的实例会立刻退出。
 * app.relaunch() 的语义是「当前实例**退出后**再启动新实例」，锁随进程结束释放，正常不会撞车。
 * 万一实测发现重启后没起来，退路有二：改用 app.exit(0)（更快释放，但没有清理），
 * 或 app.relaunch({ args: process.argv.slice(1).concat(["--relaunch"]) }) 配合新实例侧短延时重试拿锁。
 */
async function relaunchApp({ coreAlreadyStopped = false } = {}) {
  flushMainWindowState();
  auxWorkspace.beginAppQuit("relaunch");
  isForceQuitRequested = true;
  if (!coreAlreadyStopped) {
    try { await runtime.stopCoreServiceFromUi(); } catch (_e) {}
  }
  if (IS_SUPERVISED_DEV) {
    // 由开发启动脚本在当前实例退出后重启，保留终端的退出控制。
    console.log("[flops-dev] relaunch requested");
  } else {
    app.relaunch();
  }
  app.quit();
}

const restartForNetwork = require('./main/networkRestart').createNetworkRestart({
  stopCore: () => runtime.stopCoreForNetworkRestart(),
  relaunch: () => relaunchApp({ coreAlreadyStopped: true }),
});

function resizeMainWindowForDockedDevTools(expanded) {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    beginDevToolsResizeSuppression();
    const [, h] = win.getSize();
    const w = expanded
      ? MAIN_WINDOW_DEFAULT_WIDTH + MAIN_DEVTOOLS_DOCKED_EXTRA_WIDTH
      : MAIN_WINDOW_DEFAULT_WIDTH;
    win.setSize(w, h, false);
  } catch (_e) {}
}

/**
 * 全局快捷键唤起欢迎页（居中输入）时：固定为默认小窗，不沿用 CoWriter 等放大后的尺寸。
 * 若 Shift+F12 停靠 DevTools 已加宽，则保持与 createWindow 一致的加宽宽度。
 */
function resizeMainWindowToWelcomeDefaultSize() {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  try {
    beginWelcomeDefaultOverride();
    if (win.isFullScreen()) {
      win.setFullScreen(false);
    }
    if (win.isMaximized()) {
      win.unmaximize();
    }
    const w = mainDockedDevToolsWidthBumpApplied
      ? MAIN_WINDOW_DEFAULT_WIDTH + MAIN_DEVTOOLS_DOCKED_EXTRA_WIDTH
      : MAIN_WINDOW_DEFAULT_WIDTH;
    win.setSize(w, MAIN_WINDOW_DEFAULT_HEIGHT, false);
    win.center();
  } catch (_e) {}
}

/** 开发者工具独立窗口；未打包时 F12、View 菜单共用 */
function toggleDevToolsDetached(focusedWindow) {
  const win = focusedWindow || getMainWindow();
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
      if (mainDockedDevToolsWidthBumpApplied) {
        mainDockedDevToolsWidthBumpApplied = false;
        resizeMainWindowForDockedDevTools(false);
      }
    } else {
      wc.openDevTools({ mode: "detach" });
    }
  } catch (_e) {}
}

/** 未打包时 Shift+F12：在主窗口右侧停靠打开/关闭；打开时主窗加宽 700px（与历史逻辑一致） */
function toggleDevToolsDockedRight(focusedWindow) {
  const win = focusedWindow || getMainWindow();
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    if (wc.isDevToolsOpened()) {
      wc.closeDevTools();
      if (mainDockedDevToolsWidthBumpApplied) {
        mainDockedDevToolsWidthBumpApplied = false;
        resizeMainWindowForDockedDevTools(false);
      }
    } else {
      const onOpened = () => {
        resizeMainWindowForDockedDevTools(true);
        mainDockedDevToolsWidthBumpApplied = true;
      };
      wc.once("devtools-opened", onOpened);
      wc.openDevTools({ mode: "right" });
    }
  } catch (_e) {}
}

/** 与渲染层 data-theme 一致：用于 Win 标题栏叠加层等系统 UI */
function effectiveAppearanceIsDark() {
  const s = settings.readWindowCloseSetting();
  const mode = settings.normalizeAppearanceMode(s.appearance);
  if (mode === "dark") return true;
  if (mode === "light") return false;
  return nativeTheme.shouldUseDarkColors;
}

function hideAllWindowsToBackground() {
  // Flush before hiding: on macOS Electron 45, BrowserWindow.hide() does not reliably emit "hide",
  // so relying on the window "hide" event would drop pending debounced geometry updates on Cmd+Q.
  flushMainWindowState();
  macosComputerUsePermissions?.closeHelperWindow();
  auxWorkspace.hideAllForBackground();
  const windows = BrowserWindow.getAllWindows();
  for (const win of windows) {
    // 投屏宿主不能 hide：整窗隐藏会断掉合成，远端正在看的画面当场冻住（实测隐藏后零帧）。
    if (browserView.isCastHostWindow(win)) continue;
    if (!win.isDestroyed() && !floatBall.isDeskPetFloatingFamilyWindow(win) && !auxWorkspace.isAuxWindow(win) && !auxWorkspace.isPreviewWindow(win) && !auxWorkspace.isSpareWindow(win)) {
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

function reportOtherPathInstancesBestEffort() {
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
    console.warn(
      `[startup] another FlopsDesktop may be running at a different path; leaving it untouched (PID ${pid}): ${command}`,
    );
  }
}

async function clearMainWindowUiLayoutCacheFromMenu() {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) {
    await dialog.showMessageBox({
      type: "warning",
      title: "FlopsDesktop",
      message: "没有可用窗口",
      detail: "请先打开主窗口后再试。",
    });
    return;
  }
  const wc = win.webContents;
  if (!wc || wc.isDestroyed()) return;
  const script = `
    (function () {
      const keys = ${JSON.stringify(UI_LAYOUT_LOCAL_STORAGE_KEYS)};
      let removed = 0;
      try {
        for (const k of keys) {
          if (localStorage.getItem(k) != null) {
            localStorage.removeItem(k);
            removed++;
          }
        }
        return { ok: true, removed };
      } catch (e) {
        return { ok: false, error: String(e && e.message ? e.message : e) };
      }
    })()
  `;
  try {
    const result = await wc.executeJavaScript(script, true);
    if (result && result.ok) {
      await dialog.showMessageBox(win, {
        type: "info",
        title: "FlopsDesktop",
        message: "已清除界面布局本地缓存",
        detail:
          "已移除 CoWriter 等与分栏相关的本地记录。新打开或切换会话后将使用默认布局。\n若当前界面未立刻变化，可在「视图」中使用「重新加载」。",
      });
    } else {
      await dialog.showMessageBox(win, {
        type: "error",
        title: "FlopsDesktop",
        message: "清除失败",
        detail: String((result && result.error) || "unknown"),
      });
    }
  } catch (e) {
    await dialog.showMessageBox(win, {
      type: "error",
      title: "FlopsDesktop",
      message: "清除失败",
      detail: String(e && e.message ? e.message : e),
    });
  }
}

function setupMainMenu() {
  if (IS_TRAY_STARTUP_MODE) return;
  const devAcceptanceHost = getMacosYarnDevAcceptanceHost();
  const template = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "检查更新",
          click: () => {
            if (desktopUpdater && businessNetwork.status().gui_effective !== null) {
              void desktopUpdater.checkForUpdates({ source: "menu" });
            }
          },
        },
        ...(process.platform === "darwin"
          ? [
              { type: "separator" },
              {
                label: "清除界面布局缓存…",
                click: () => {
                  void clearMainWindowUiLayoutCacheFromMenu();
                },
              },
            ]
          : []),
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { type: "separator" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload", accelerator: null },
        { role: "forceReload" },
        {
          label: "Toggle Developer Tools",
          accelerator: process.platform === "darwin" ? "Alt+Command+I" : "Ctrl+Shift+I",
          click: (_item, browserWindow) => {
            toggleDevToolsDetached(browserWindow);
          },
        },
        ...(devAcceptanceHost
          ? [
              { type: "separator" },
              ...(typeof devAcceptanceHost.getViewMenuItemSpecs === "function"
                ? devAcceptanceHost.getViewMenuItemSpecs()
                : [devAcceptanceHost.getViewMenuItemSpec()]),
            ]
          : []),
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "close", accelerator: null }, { role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

const ASSETS_DIR = path.join(__dirname, "assets");
const TRAY_ICON_PATH = path.join(ASSETS_DIR, "tray-icon.png");
/** 托盘：与「默认」「细体无边框」设置共用，线为黑白稿，便于 Windows 明暗着色 / macOS Template */
const TRAY_ICON_LINED_PATH = path.join(ASSETS_DIR, "icon-thin.png");
const TRAY_ICON_SIZE = process.platform === "darwin" ? 20 : 48;

// 保留 tray-icon 设置 ID，兼容已保存的默认选项；窗口图标使用 iOS 同款源图。
const APP_ICON_PATH = path.join(ASSETS_DIR, "icon.png");
function getAppIconOptions() {
  return [
    { id: "tray-icon", label: "默认", path: APP_ICON_PATH },
    { id: "icon-thin", label: "细体无边框", path: TRAY_ICON_LINED_PATH },
  ].filter(option => fs.existsSync(option.path));
}

function getSelectedIconPath() {
  const setting = settings.readWindowCloseSetting();
  const found = getAppIconOptions().find(option => option.id === setting.appIcon);
  return found ? found.path : APP_ICON_PATH;
}

/**
 * SystemUsesLightTheme: 0 = 任务栏深色, 1 = 任务栏浅色（与「应用」主题的 AppsUseLightTheme 无关）。
 * 参考: https://stackoverflow.com/questions/60837862 — 键缺失时任务栏侧常按深色处理。
 * reg.exe 在部分区域设置/输出格式下难解析，优先用 PowerShell 取整数值。
 */
async function windowsSystemUsesLightThemeDword() {
  if (process.platform !== "win32") return null;
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  const psExe = path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    if (fs.existsSync(psExe)) {
      const out = await execFileAsync(
        psExe,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-ItemPropertyValue -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize' -Name SystemUsesLightTheme -ErrorAction SilentlyContinue | Write-Output",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 8000 },
      );
      if (typeof out.stdout === "string") {
        const stdout = out.stdout.replace(/^\uFEFF/, "");
        const line = stdout.split(/\r?\n/).find((s) => /^\s*(0x)?[0-9a-fA-F]+\s*$/i.test(s.trim()));
        if (line !== undefined) {
          const t = line.trim().toLowerCase();
          const n = t.startsWith("0x") ? Number.parseInt(t.slice(2), 16) : Number.parseInt(t, 10);
          if (Number.isFinite(n)) return n;
        }
      }
    }
  } catch (_e) {}

  try {
    const out = await execFileAsync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize", "/v", "SystemUsesLightTheme"],
      { encoding: "utf8", windowsHide: true, timeout: 5000 },
    );
    const text = `${out.stdout || ""}\n${out.stderr || ""}`;
    const lm = text.match(/SystemUsesLightTheme[^\r\n]*/i);
    if (lm) {
      const nm = lm[0].match(/(0x[0-9a-fA-F]+|\d+)/);
      if (nm) {
        const t = nm[1].toLowerCase();
        const n = t.startsWith("0x") ? Number.parseInt(t.slice(2), 16) : Number.parseInt(t, 10);
        if (Number.isFinite(n)) return n;
      }
    }
  } catch (_e) {}

  return null;
}

let windowsTaskbarDark = null;

/**
 * 托盘是否踩在深色任务栏上：注册表优先，其次 Electron 系统一体化 UI，再退回 shouldUseDarkColors。
 */
function windowsTrayUsesDarkTaskbar() {
  if (windowsTaskbarDark !== null) return windowsTaskbarDark;
  if (typeof nativeTheme.shouldUseDarkColorsForSystemIntegratedUI === "boolean") {
    return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI;
  }
  return nativeTheme.shouldUseDarkColors;
}

/**
 * 托盘位图：设置「默认」或「细体无边框」时都使用 icon-thin.png（存在时）。
 * 窗口图标仍用 getSelectedIconPath()（默认显示 iOS 白底图标、细体仍显示透明细线稿）。
 */
function getEffectiveTrayIconPath() {
  const basePath = getSelectedIconPath();
  if (fs.existsSync(TRAY_ICON_LINED_PATH)) {
    return TRAY_ICON_LINED_PATH;
  }
  return basePath;
}

/**
 * Windows：浅色任务栏黑标、深色任务栏白标。用于默认/细体在托盘上的统一细体稿。
 * getBitmap 为 BGRA、premultiplied alpha；部分环境下行可能有 padding，需按 stride 遍历。
 */
function windowsTrayMonochromeTint(resizedImg) {
  if (process.platform !== "win32") return resizedImg;
  const preferLightGlyph = windowsTrayUsesDarkTaskbar();
  const size = resizedImg.getSize();
  const width = size.width;
  const height = size.height;
  if (width === 0 || height === 0) return resizedImg;
  let bitmap;
  try {
    bitmap = resizedImg.getBitmap({ scaleFactor: 1 });
  } catch (_e) {
    return resizedImg;
  }
  if (!bitmap || bitmap.length === 0) return resizedImg;
  const tightBytes = width * height * 4;
  if (bitmap.length < tightBytes) return resizedImg;

  let packed;
  if (bitmap.length === tightBytes) {
    packed = Buffer.from(bitmap);
  } else {
    const stride = bitmap.length / height;
    if (!Number.isInteger(stride) || stride < width * 4) return resizedImg;
    packed = Buffer.alloc(tightBytes);
    for (let y = 0; y < height; y++) {
      bitmap.copy(packed, y * width * 4, y * stride, y * stride + width * 4);
    }
  }

  for (let i = 0; i < tightBytes; i += 4) {
    const a = packed[i + 3];
    if (a === 0) continue;
    if (preferLightGlyph) {
      const v = Math.round((255 * a) / 255);
      packed[i] = v;
      packed[i + 1] = v;
      packed[i + 2] = v;
    } else {
      packed[i] = 0;
      packed[i + 1] = 0;
      packed[i + 2] = 0;
    }
  }
  try {
    const tinted = nativeImage.createFromBitmap(packed, {
      width,
      height,
      scaleFactor: 1,
    });
    return tinted.isEmpty() ? resizedImg : tinted;
  } catch (_e) {
    return resizedImg;
  }
}

function makeTrayImage(isRunning) {
  const iconPath = getEffectiveTrayIconPath();
  let out = null;
  if (fs.existsSync(iconPath)) {
    try {
      const buf = fs.readFileSync(iconPath);
      const img = nativeImage.createFromBuffer(buf);
      const resized = img.resize({ width: TRAY_ICON_SIZE, height: TRAY_ICON_SIZE });
      if (!resized.isEmpty()) {
        const useMonochromeTint =
          process.platform === "win32" &&
          (path.resolve(iconPath) === path.resolve(TRAY_ICON_PATH) ||
            path.resolve(iconPath) === path.resolve(TRAY_ICON_LINED_PATH));
        out = useMonochromeTint ? windowsTrayMonochromeTint(resized) : resized;
      }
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

/** 将焦点交给主窗口内的网页（仅 BrowserWindow.focus 时，部分平台下 textarea.focus 不会生效） */
function focusMainWindowWebContents() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const wc = mainWindow.webContents;
  if (!wc || wc.isDestroyed() || typeof wc.focus !== "function") return;
  try {
    wc.focus();
  } catch (_e) {}
}

/** 桌宠聚焦时 Cmd/Ctrl+W、Cmd/Ctrl+Q（及 Win/Linux Alt+F4）转给主窗口的关闭/退出逻辑 */
function forwardCloseShortcutFromDeskPetToMain(action) {
  if (action === "quitApplication") {
    app.quit();
    return;
  }
  if (action === "closeWindow") {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    try {
      win.focus();
    } catch (_e) {}
    win.close();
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
  auxWorkspace.restoreHiddenFromBackground();
  mainWindow.focus();
  focusMainWindowWebContents();
}

/** 主窗口渲染进程导航（如打开设置指定分区）；早于 React 订阅时由 preload 缓冲 */
function sendMainNavigateToRenderer(payload) {
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (wc.isDestroyed()) return;
  const data = payload && typeof payload === "object" ? payload : {};
  const fire = () => {
    if (!wc.isDestroyed()) wc.send("app:main-navigate", data);
  };
  if (wc.isLoading()) {
    wc.once("did-finish-load", fire);
  } else {
    fire();
  }
}

/** 显示主窗口并通知渲染层切换标签（如设置 → 桌宠） */
function openMainWindowWithNavigate(navPayload) {
  if (!mainWindow) {
    createWindow();
  } else {
    showMainWindow();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.focus();
    } catch (_e) {}
    focusMainWindowWebContents();
  }
  sendMainNavigateToRenderer(navPayload || {});
}

function sendQuickOpenNewChatToRenderer() {
  const win = mainWindow;
  if (process.platform === "darwin") return quickOpenDispatch.request(win, "open");
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  if (wc.isDestroyed()) return;
  const fire = () => {
    if (!wc.isDestroyed()) wc.send("app:quick-open-new-chat");
  };
  if (wc.isLoading()) {
    wc.once("did-finish-load", fire);
  } else {
    fire();
  }
}

function isMainWindowVisibleForGlobalQuickOpen() {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
}

/**
 * 全局「新开对话」：主窗口已显示时与历史行为一致；
 * 主窗口未显示且桌宠球存在、快捷对话未开时，第一次只打开桌宠输入框；再按或桌宠未开则走主窗口欢迎页。
 */
function quickOpenNewChatFromGlobalShortcut() {
  if (isMainWindowVisibleForGlobalQuickOpen()) {
    return runQuickOpenNewChatMainWindowFlow();
  }
  if (floatBall.isDeskPetBallActive()) {
    if (!floatBall.isDeskPetQuickChatPanelOpen()) {
      floatBall.openDeskPetQuickChatFromGlobalShortcut();
      return;
    }
  }
  floatBall.hideDeskPetQuickChatIfOpen();
  return runQuickOpenNewChatMainWindowFlow();
}

function runQuickOpenNewChatMainWindowFlow() {
  const createdNew = !mainWindow;
  if (!mainWindow) {
    createWindow({ fromQuickOpenWin32: process.platform === "win32", useWelcomeDefaultSize: true });
  } else if (!mainWindow.isVisible()) {
    resizeMainWindowToWelcomeDefaultSize();
    showMainWindow();
  } else {
    showMainWindow();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.focus();
    } catch (_e) {}
    focusMainWindowWebContents();
  }
  if (!(createdNew && process.platform === "win32")) {
    return sendQuickOpenNewChatToRenderer();
  }
}

function registerGlobalQuickOpenShortcut() {
  quickOpenGlobal.registerQuickOpenGlobalShortcuts(globalShortcut, settings, process.platform === "darwin" ? quickOpenDispatch.trigger : quickOpenNewChatFromGlobalShortcut);
}

function reregisterGlobalQuickOpenShortcut() {
  registerGlobalQuickOpenShortcut();
}

function destroyTray() {
  if (tray) {
    tray.destroy();
    tray = null;
  }
  trayMenu = null;
  trayIconToken = null;
  trayMenuToken = null;
}

// 托盘当前已应用的状态。轮询每 2 秒调一次这里，若无条件 setImage + rebuildTrayMenu，
// Windows 上会持续触发外壳 UI 重绘，表现为整个应用窗口周期性掉帧。
// 图标与菜单状态分开缓存：仅网络增强/悬浮球状态变化时只重建菜单，不重绘图标。
let trayIconToken = null;
let trayMenuToken = null;
let lastRuntimeRunning = false;

function showTrayDialog(options) {
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
  if (!parent && process.platform === "darwin" && typeof app.focus === "function") {
    try {
      app.focus({ steal: true });
    } catch (_e) {}
  }
  return parent ? dialog.showMessageBox(parent, options) : dialog.showMessageBox(options);
}

const trayNetworkController = trayMenuHelper.createTrayNetworkController({
  getStatus: () => businessNetwork.status(),
  initialize: () => businessNetwork.initialize(),
  save: (value) => businessNetwork.save(value),
  restartForNetwork,
  isRuntimeRunning: () => lastRuntimeRunning,
  showMessageBox: showTrayDialog,
  onStateChange: ({ forceMenuRebuild } = {}) => {
    if (forceMenuRebuild) trayMenuToken = null;
    if (tray) ensureTrayVisible(true, { coreReachable: lastRuntimeRunning });
  },
});

function rebuildTrayMenu(isRuntimeRunning) {
  const floatBallOn = settings.readWindowCloseSetting().floatBallEnabled === true;
  const networkState = businessNetwork.status();
  trayMenu = Menu.buildFromTemplate(
    trayMenuHelper.buildTrayMenuTemplate({
      isRuntimeRunning,
      floatBallOn,
      networkState,
      busy: trayNetworkController.getBusy(),
      actions: {
        showMainWindow,
        setFloatBallEnabled: (enabled) => floatBall.setEnabled(enabled),
        reloadFloatBallWindow: () => floatBall.reloadFloatBallWindow(),
        toggleNetworkEnhancement: (nextValue) => trayNetworkController.toggleNetworkEnhancement(nextValue),
        confirmAndRestartNetworkEnhancement: () => trayNetworkController.confirmAndRestartNetworkEnhancement(),
        inspectNetworkUnavailable: () => trayNetworkController.inspectNetworkUnavailable(),
        restartCoreService: async () => {
          await runtime.restartCoreServiceFromUi();
          await refreshRuntimeIndicator();
        },
        quitApp: async () => {
          flushMainWindowState();
          auxWorkspace.beginAppQuit("tray-quit");
          isForceQuitRequested = true;
          isQuitting = true;
          await runtime.stopCoreServiceFromUi();
          app.quit();
        },
      },
    }),
  );
  trayMenuHelper.applyTrayMenuForPlatform({ tray, menu: trayMenu });
}

function ensureTrayVisible(keepTrayVisible, { coreReachable = keepTrayVisible } = {}) {
  const runtimeRunning = Boolean(coreReachable);
  lastRuntimeRunning = runtimeRunning;
  const floatBallOn = settings.readWindowCloseSetting().floatBallEnabled === true;
  const networkState = businessNetwork.status();
  const iconToken = keepTrayVisible ? (runtimeRunning ? "running" : "degraded") : "hidden";
  const menuToken = trayMenuHelper.buildTrayMenuToken({
    isRuntimeRunning: runtimeRunning,
    floatBallOn,
    networkState,
    busy: trayNetworkController.getBusy(),
  });

  if (!keepTrayVisible) {
    if (tray || trayIconToken !== iconToken || trayMenuToken !== menuToken) {
      destroyTray();
    }
    trayIconToken = iconToken;
    trayMenuToken = menuToken;
    return;
  }

  let iconChanged = false;
  if (!tray) {
    tray = new Tray(makeTrayImage(runtimeRunning));
    tray.setTitle("");
    tray.on("click", () => showMainWindow());
    tray.on("right-click", () => {
      if (trayMenu) tray.popUpContextMenu(trayMenu);
    });
    refreshTrayIconForSystemTheme();
    iconChanged = true;
  } else if (trayIconToken !== iconToken) {
    tray.setImage(makeTrayImage(runtimeRunning));
    tray.setTitle("");
    iconChanged = true;
  }
  trayIconToken = iconToken;

  if (iconChanged || trayMenuToken !== menuToken || !trayMenu) {
    trayMenuToken = menuToken;
    tray.setToolTip(trayMenuHelper.buildTrayTooltip(runtimeRunning, networkState));
    rebuildTrayMenu(runtimeRunning);
  }
}

let trayThemeRefreshRunning = false;
let trayThemeRefreshPending = false;

async function refreshTrayIconForSystemTheme() {
  if (process.platform !== "win32" || !tray) return;
  trayThemeRefreshPending = true;
  if (trayThemeRefreshRunning) return;
  trayThemeRefreshRunning = true;
  try {
    while (trayThemeRefreshPending && tray) {
      trayThemeRefreshPending = false;
      const prior = windowsTrayUsesDarkTaskbar();
      windowsTaskbarDark = (await windowsSystemUsesLightThemeDword()) !== 1;
      if (tray && prior !== windowsTaskbarDark) tray.setImage(makeTrayImage(true));
    }
  } catch (_error) {
    // The tray can be destroyed while the system theme query is in flight.
  } finally {
    trayThemeRefreshRunning = false;
  }
}

function onNativeThemeUpdated() {
  refreshTrayIconForSystemTheme();
}
nativeTheme.on("updated", onNativeThemeUpdated);

async function refreshRuntimeIndicator() {
  const running = await runtime.isRuntimeReachable();
  if (running && businessNetwork.status().gui_effective !== null) {
    await businessNetwork.initialize();
    void auxWorkspace.retryPendingRestore("business-network-ready");
  }
  // 投屏宿主排除在外：它常驻桌面之外、只为让被远端观看的网页保持合成，不代表"用户开着界面"。
  const hasVisibleWindows = BrowserWindow.getAllWindows().some(
    (win) => !win.isDestroyed() && win.isVisible() && !browserView.isCastHostWindow(win),
  );
  const hasMainWindow = mainWindow && !mainWindow.isDestroyed();

  if (running) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(true, { coreReachable: true });
    return;
  }
  if (hasVisibleWindows) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(false, { coreReachable: false });
    return;
  }
  if (hasMainWindow) {
    runtimeDownConsecutiveCount = 0;
    ensureTrayVisible(true, { coreReachable: false });
    return;
  }
  if (isQuitting) return;

  runtimeDownConsecutiveCount += 1;
  if (runtimeDownConsecutiveCount >= RUNTIME_DOWN_QUIT_THRESHOLD) {
    ensureTrayVisible(false, { coreReachable: false });
    auxWorkspace.beginAppQuit("runtime-down-quit");
    isForceQuitRequested = true;
    app.quit();
    return;
  }
  ensureTrayVisible(true, { coreReachable: false });
}

function createWindow(options = {}) {
  mainDockedDevToolsWidthBumpApplied = false;
  mainDevToolsResizeInProgress = false;
  if (mainDevToolsResizeSettleTimer) {
    clearTimeout(mainDevToolsResizeSettleTimer);
    mainDevToolsResizeSettleTimer = null;
  }
  const fromQuickOpenWin32 = Boolean(options.fromQuickOpenWin32);
  const useWelcomeDefaultSize = Boolean(options.useWelcomeDefaultSize);
  if (useWelcomeDefaultSize) {
    beginWelcomeDefaultOverride();
  } else {
    clearWelcomeDefaultOverride();
  }

  const stateFilePath = getMainWindowStateFilePath();
  const creationState = mainWindowState.prepareWindowCreationState({
    filePath: stateFilePath,
    screen,
    defaults: {
      width: MAIN_WINDOW_DEFAULT_WIDTH,
      height: MAIN_WINDOW_DEFAULT_HEIGHT,
      minWidth: MAIN_WINDOW_MIN_WIDTH,
      minHeight: MAIN_WINDOW_MIN_HEIGHT,
    },
    useWelcomeDefaultSize,
  });
  const windowIconPath = getSelectedIconPath();
  /**
   * macOS：hiddenInset 保留原生红绿灯 + 可拖标题区，避免 frame:false 时网页盖住按钮。
   * Windows：frameless；标题栏按钮由渲染进程绘制（见 preload `windowMinimize` 等），顶栏右侧勿铺满 drag。
   * Linux：默认带系统标题栏。
   */
  /** Windows：先隐藏直到 ready-to-show，避免首帧未合成时欢迎页 CSS 动画被跳过或跑完才可见（与 Mac 观感对齐） */
  const win32DeferredShow = process.platform === "win32";
  const hideUntilMaximize = !win32DeferredShow && creationState.shouldRestoreMaximized;
  mainWindow = new BrowserWindow({
    ...creationState.browserWindowBounds,
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
    ...(process.platform === "darwin"
      ? {
          frame: true,
          titleBarStyle: "hiddenInset",
          trafficLightPosition: { x: 12, y: 12 },
        }
      : {}),
    ...(process.platform === "win32" ? { frame: false } : {}),
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    ...(win32DeferredShow
      ? { show: false, backgroundColor: effectiveAppearanceIsDark() ? "#121214" : "#ffffff" }
      : hideUntilMaximize
        ? { show: false }
        : {}),
    webPreferences: {
      preload: path.join(__dirname, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      /**
       * 关闭后台节流（所有平台）。Chromium 默认在窗口被遮挡/隐藏时把渲染进程的 setTimeout 限到 ~1s+、
       * 并完全暂停 requestAnimationFrame。挂起恢复的轮询（pollResumeRunAfterDecision，setTimeout(tick,100)）
       * 因此实测被拖到 ~2.3s 才发第二拍——不是 IPC 慢，是计时器晚触发。floatBall/quick 窗早已设此项，
       * 主窗此前只在 win32 deferred-show 时设，macOS 主窗被遮挡即中招。统一关掉，让恢复轮询准时。
       */
      backgroundThrottling: false,
    },
  });
  // AppKit owns Command+Backquote (Symbolic HotKey #27/#220) and Chromium's
  // RenderWidgetHostViewCocoa drops system-reserved hotkeys before before-input-event.
  // Prefer the process-local AppKit NSEvent monitor; keep before-input-event as fallback.
  registerMotionWebContents(mainWindow.webContents);
  if (!nativeWorkspaceKeys?.available) {
    installMacWorkspaceKeyRelay(mainWindow.webContents, () => mainWindow?.webContents);
  }

  if (hideUntilMaximize) {
    try {
      mainWindow.maximize();
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
    } catch (_e) {
      try {
        mainWindow.show();
      } catch (_showErr) {}
    }
  }

  mainWindowStateTracker = mainWindowState.attachMainWindowState(mainWindow, {
    filePath: stateFilePath,
    initialState: creationState.initialTrackedState,
    screen,
    isSuppressed: isMainWindowStatePersistenceSuppressed,
    onUserGeometryEvent: () => {
      if (welcomeDefaultOverrideActive && !welcomeDefaultProgrammaticInProgress && !mainDockedDevToolsWidthBumpApplied) {
        welcomeDefaultOverrideActive = false;
      }
    },
    deferInitialMaximize: win32DeferredShow && creationState.shouldRestoreMaximized,
    minWidth: MAIN_WINDOW_MIN_WIDTH,
    minHeight: MAIN_WINDOW_MIN_HEIGHT,
  });

  nativeScroll?.attach(mainWindow);
  nativeWorkspaceKeys?.attach(mainWindow);
  installComposerFocus(() => mainWindow?.webContents);

  if (win32DeferredShow) {
    mainWindow.once("ready-to-show", () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (creationState.shouldRestoreMaximized) {
        try {
          mainWindow.maximize();
        } catch (_e) {}
        if (!mainWindow.isVisible()) {
          mainWindow.show();
        }
        mainWindowStateTracker?.markInitialMaximizeApplied();
      } else {
        mainWindow.show();
      }
      try {
        mainWindow.focus();
      } catch (_e) {}
      focusMainWindowWebContents();
      /**
       * 下一事件循环再发 IPC：窗口已 show，Compositor 标记可见；避免欢迎页 CSS 动画在隐藏文档上跑完。
       * 冷启动发 replay-welcome-entrance；若本次窗口来自全局快捷键创建，则只发 quick-open-new-chat（避免双次 tick）。
       */
      setImmediate(() => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const wc = mainWindow.webContents;
        if (wc.isDestroyed()) return;
        if (fromQuickOpenWin32) {
          wc.send("app:quick-open-new-chat");
        } else {
          /**
           * 下一 macrotask 再发：保证 show 已完成；preload 会缓冲早于订阅的消息。
           */
          setTimeout(() => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const w = mainWindow.webContents;
            if (w.isDestroyed()) return;
            w.send("app:replay-welcome-entrance");
          }, 0);
        }
      });
    });
  }

  // 渲染层的 window.open / <a target="_blank">（聊天里的普通链接）：不再让 Electron 另起原生窗口，
  // http(s) 回传渲染层由当前对话在内建浏览器里开，其它 scheme 一律拒绝（见 main/externalUrlGuard.js）。
  installExternalUrlGuard(mainWindow, routeToRenderer(mainWindow));

  if (businessNetwork.status().gui_effective === null) {
    mainWindow.loadFile(path.join(__dirname, 'bridge/network-unavailable.html'));
  } else if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, "dist", "index.html"));
  } else {
    mainWindow.loadURL("http://localhost:4000");
  }

  mainWindow.webContents.on("devtools-closed", () => {
    if (mainDockedDevToolsWidthBumpApplied) {
      mainDockedDevToolsWidthBumpApplied = false;
      resizeMainWindowForDockedDevTools(false);
    }
  });

  if (IS_UNPACKAGED) {
    mainWindow.webContents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || input.key !== "F12") return;
      // 内嵌浏览器在屏幕上时这一下归它（它自己也挂了一份 before-input-event 在这个 webContents 上）。
      // **两份监听器互相拦不住** —— EventEmitter 会把注册的都跑一遍，preventDefault 只挡页面、
      // 不挡兄弟监听器，所以之前一次 F12 会同时开出网页的 devtools 和外壳自己的（用户实测报的）。
      // 让路而不是抢：屏幕上没有内嵌网页时，F12 仍旧开外壳的 devtools。
      if (browserView.willHandleDevToolsChord(input)) return;
      event.preventDefault();
      const wc = mainWindow.webContents;
      if (!wc || wc.isDestroyed()) return;
      if (input.shift) {
        toggleDevToolsDockedRight(mainWindow);
      } else {
        toggleDevToolsDetached(mainWindow);
      }
    });
  }

  if (process.platform === "win32" && mainWindow && !mainWindow.isDestroyed()) {
    const sendWinMaximized = () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try {
        mainWindow.webContents.send("app:window-maximized-state", {
          isMaximized: mainWindow.isMaximized(),
        });
      } catch (_e) {}
    };
    mainWindow.on("maximize", sendWinMaximized);
    mainWindow.on("unmaximize", sendWinMaximized);
    mainWindow.on("enter-full-screen", sendWinMaximized);
    mainWindow.on("leave-full-screen", sendWinMaximized);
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
        if (process.platform === "darwin" && app.dock && !auxWorkspace.hasVisibleWindows()) {
          app.dock.hide();
        }
      }
    }
  });

  mainWindow.on("closed", () => {
    macosBrowserOpenUrl.onMainWindowClosed();
    mainWindowStateTracker = null;
    mainWindow = null;
    if (process.platform === "darwin" && app.dock && !isQuitting && !auxWorkspace.hasVisibleWindows()) {
      app.dock.hide();
    }
  });
}

function ensureDesktopUpdater() {
  if (desktopUpdater) return desktopUpdater;
  desktopUpdater = createDesktopUpdaterController({
    app,
    autoUpdater,
    getMainWindow,
    runQuitAndInstallUpdate,
    businessNetwork,
    emitLegacyEvents: true,
    configureAutoUpdater: true,
  });
  desktopUpdater.attach();
  return desktopUpdater;
}

/**
 * 系统休眠唤醒 / 锁屏解锁 → 广播给所有 renderer。
 *
 * 睡眠期间 TCP 被系统单方面回收，醒来后 renderer 手里的长连（inbox SSE、对话 SSE）常是「半开」
 * 死连接：不报错、不 EOF、也再没数据。而合盖唤醒时窗口往往全程保持聚焦，renderer 侧的
 * focus/visibilitychange 一个都不会触发——只有主进程知道刚才睡过。收方见 src/lib/appForeground.js。
 */
function setupSystemResumeBroadcast() {
  const broadcast = (reason) => {
    BrowserWindow.getAllWindows().forEach((win) => {
      if (!win || win.isDestroyed()) return;
      try {
        win.webContents.send("app:system-resume", { reason });
      } catch (_e) {}
    });
  };
  powerMonitor.on("resume", () => {
    broadcast("system-resume");
    void auxWorkspace.retryPendingRestore("system-resume");
  });
  powerMonitor.on("unlock-screen", () => {
    broadcast("unlock-screen");
    void auxWorkspace.retryPendingRestore("unlock-screen");
  });
}

app.whenReady().then(async () => {
  businessNetwork.installStartupGate();
  installWindowCloseShortcut({
    app,
    BrowserWindow,
    getMainWindow,
    isIgnoredWindow: (win) => floatBall.isDeskPetFloatingFamilyWindow(win) || auxWorkspace.isPreviewWindow(win) || auxWorkspace.isSpareWindow(win),
    onSecondaryWindowModW: (win) => auxWorkspace.handleSecondaryWindowModW(win),
  });
  nativeScroll = registerNativeScroll({ app, ipcMain, getMainWindow });
  nativeWorkspaceKeys = registerNativeWorkspaceKeys({ app, getMainWindow });
  reportOtherPathInstancesBestEffort();
  const winCloseSetting = settings.readWindowCloseSetting();
  destroyWindowOnClose = winCloseSetting.destroyWindowOnClose;
  motionPreferenceController = createMotionPreferenceController({
    initialMode: settings.normalizeMotionMode(winCloseSetting.motionPreference),
    systemPreferences,
  });
  // 内建浏览器反向通道：须在 spawn python_core 之前起好（await 确保 env 已写入），
  // 端口/token 才能随 env 继承给 Core。
  browserView.configure({ getMainWindow, app, appRoot: __dirname, registerMotionWebContents });
  auxWorkspace.configure({
    app,
    BrowserWindow,
    screen,
    safeStorage,
    ipcMain,
    nativeTheme,
    powerMonitor,
    getMainWindow,
    ensureMainWindow: () => {
      if (!mainWindow || mainWindow.isDestroyed()) createWindow();
      return mainWindow;
    },
    browserView,
    getPortForwardStatus: () => portForwardControl.request({ op: "status" }, 20000, runtime.getRuntimeLaunchTarget()),
    appRoot: __dirname,
    getSelectedIconPath,
    effectiveAppearanceIsDark,
    registerMotionWebContents,
    isReducedMotionEffective,
    isAppQuitting: () => Boolean(isQuitting || isForceQuitRequested),
    isNetworkBlocked: () => businessNetwork.status().gui_effective === null,
  });
  await browserView.startBridgeServer();
  computerUse = createComputerUseController({
    app,
    BrowserWindow,
    screen,
    powerMonitor,
    desktopCapturer,
    systemPreferences,
    nativeTheme,
    settings,
    getMainWindow,
    effectiveAppearanceIsDark,
    registerMotionWebContents,
    appRoot: __dirname,
    onWindowCollaborationDecision: async (payload) => {
      const p = payload && typeof payload === "object" ? payload : {};
      const bodyPayload = {
        conversation_id: p.conversation_id || p.conversationId || "",
        account_id: p.account_id || p.accountId || "",
        binding_id: p.binding_id || p.bindingId || "",
        decision: p.decision || "",
        interrupted_dispatched: Boolean(
          p.interrupted_dispatched !== undefined ? p.interrupted_dispatched : p.interruptedDispatched,
        ),
        source: p.source || "window_overlay",
      };
      return runtime.requestRuntimeWithAutoStart(
        "/core/chat/computer_use/collaboration_decision",
        {
          method: "POST",
          body: JSON.stringify(bodyPayload),
          timeoutMs: 15000,
        },
      );
    },
    ...(getMacosYarnDevAcceptanceHost()
      ? {
          experimentalDirectUiEnabled: true,
          ...(getMacosYarnDevAcceptanceHost().supportsDualAcceptance?.()
            ? { multiSessionDirectUiEnabled: true }
            : {}),
        }
      : {}),
  });
  await computerUse.startBridgeServer();
  runtime.setComputerUseBridgeProvider(() => computerUse?.getBridgeInfo?.() || null);
  // 启动即把持久化的外壳主题下发到进程级 nativeTheme.themeSource，使内嵌浏览器
  // （WebContentsView）网页的 prefers-color-scheme 一开始就跟随外壳主题而非操作系统。
  // 之后的切换由 ipcHandlers 的 core:settings:setAppearance 同步。
  try {
    nativeTheme.themeSource = settings.normalizeAppearanceMode(winCloseSetting.appearance);
  } catch (_e) {}

  if (IS_TRAY_STARTUP_MODE && process.platform === "darwin") {
    app.setActivationPolicy("accessory");
    if (app.dock) {
      app.dock.hide();
    }
  }

  floatBall.configure({
    app,
    appRoot: __dirname,
    fs,
    settings,
    getSelectedIconPath,
    showMainWindow,
    openMainWindowWithNavigate,
    forwardCloseShortcutFromDeskPetToMain,
    registerMotionWebContents,
    onTrayMenuStale: refreshRuntimeIndicator,
  });

  macosComputerUsePermissions = createMacosComputerUsePermissionsController({
    app,
    BrowserWindow,
    screen,
    shell,
    systemPreferences,
    nativeImage,
    nativeTheme,
    getMainWindow,
    getSelectedIconPath,
    effectiveAppearanceIsDark,
    registerMotionWebContents,
    relaunchApp,
    appRoot: __dirname,
  });

  const updater = ensureDesktopUpdater();

  if (IS_TRAY_STARTUP_MODE) {
    await runtime.ensureServiceProcess().catch(error => console.error("Core startup:", error.message));
    await businessNetwork.initialize();
    if (businessNetwork.status().gui_effective !== null) {
      void auxWorkspace.retryPendingRestore("business-network-ready");
    }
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
      desktopUpdater: updater,
      runQuitAndInstallUpdate,
      relaunchApp,
      restartForNetwork,
      onTrayMenuStale: () => {
        if (tray) ensureTrayVisible(true, { coreReachable: lastRuntimeRunning });
      },
      updateBaseUrl: _updateBase,
      shell,
      reregisterGlobalQuickOpenShortcut,
      macosComputerUsePermissions,
      computerUse,
      isAuxWindow: (win) => auxWorkspace.isAuxWindow(win),
      onAppearanceChanged: () => auxWorkspace.syncTheme(),
      onMotionPreferenceChanged: (next) => motionPreferenceController?.setMode(next),
    });
    floatBall.registerIpcHandlers(ipcMain);
    browserView.registerIpcHandlers(ipcMain);
    auxWorkspace.registerIpcHandlers(ipcMain);
    conversationAudioRegistry.registerIpcHandlers(ipcMain, { getMainWindow });
    setupMainMenu();
    registerGlobalQuickOpenShortcut();
    if (businessNetwork.status().gui_effective !== null) floatBall.showIfEnabled();
    return;
  }

  launchAgent.refreshServiceLaunchAgentPathIfEnabledBestEffort();
  await runtime.ensureServiceProcess().catch(error => console.error("Core startup:", error.message));
  await businessNetwork.initialize();
  if (businessNetwork.status().gui_effective !== null) {
    void auxWorkspace.retryPendingRestore("business-network-ready");
  }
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
    desktopUpdater: updater,
    runQuitAndInstallUpdate,
    relaunchApp,
    restartForNetwork,
    onTrayMenuStale: () => {
      if (tray) ensureTrayVisible(true, { coreReachable: lastRuntimeRunning });
    },
    updateBaseUrl: _updateBase,
    shell,
    reregisterGlobalQuickOpenShortcut,
    macosComputerUsePermissions,
    computerUse,
    onOpenExternalSelfLoopFallback: (url) => macosBrowserOpenUrl.handleIncomingUrl(url),
    isAuxWindow: (win) => auxWorkspace.isAuxWindow(win),
    onAppearanceChanged: () => auxWorkspace.syncTheme(),
    onMotionPreferenceChanged: (next) => motionPreferenceController?.setMode(next),
  });
  macosBrowserOpenUrl.registerIpcHandlers(ipcMain);
  floatBall.registerIpcHandlers(ipcMain);
  browserView.registerIpcHandlers(ipcMain);
  auxWorkspace.registerIpcHandlers(ipcMain);
  conversationAudioRegistry.registerIpcHandlers(ipcMain, { getMainWindow });
  setupMainMenu();
  setupSystemResumeBroadcast();
  createWindow();
  if (businessNetwork.status().gui_effective !== null) floatBall.showIfEnabled();
  registerGlobalQuickOpenShortcut();
});

app.on("hide", () => {
  flushMainWindowState();
});

app.on("will-quit", () => {
  flushMainWindowState();
  macosComputerUsePermissions?.destroy();
  computerUse?.destroy();
  conversationAudioRegistry.clear();
  globalShortcut.unregisterAll();
  auxWorkspace.destroyAll();
  browserView.destroyAll();
  motionPreferenceController?.destroy();
});

app.on("before-quit", (event) => {
  flushMainWindowState();
  if (!isForceQuitRequested) {
    event.preventDefault();
    isQuitting = false;
    auxWorkspace.flushPersistedState("before-quit-hide");
    if (macosYarnDevAcceptanceHost) {
      macosYarnDevAcceptanceHost.handleAppHide();
    }
    hideAllWindowsToBackground();
    return;
  }
  if (macosYarnDevAcceptanceHost && macosYarnDevAcceptanceHost.interceptBeforeForceQuit(event, () => app.quit())) {
    return;
  }
  isQuitting = true;
  auxWorkspace.beginAppQuit("before-quit");
  macosComputerUsePermissions?.destroy();
  computerUse?.destroy();
  floatBall.destroyFloatBallWindow();
  runtime.stopRuntimeStatusMonitor();
  destroyTray();
});

if (IS_SUPERVISED_DEV) {
  // Ctrl+C 关闭启动脚本的管道，走完整的桌面退出流程，保留独立运行的 Core。
  process.stdin.once("end", () => {
    if (isForceQuitRequested) return;
    auxWorkspace.beginAppQuit("supervised-dev-exit");
    isForceQuitRequested = true;
    app.quit();
  });
  process.stdin.resume();
}

app.on("session-end", () => {
  flushMainWindowState();
  auxWorkspace.beginAppQuit("session-end");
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

app.on("open-url", (event, url) => {
  macosBrowserOpenUrl.handleAppOpenUrl(event, url, { quitTray: () => app.quit() });
});

app.on("second-instance", () => {
  if (IS_TRAY_STARTUP_MODE) return;
  showMainWindow();
});
