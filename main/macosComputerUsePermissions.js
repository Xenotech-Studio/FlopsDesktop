"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { resolveMacosAddonPath } = require("./computerUseMacos");

let cachedNativeAddon = undefined;

function readLiveMacosResponsibleIdentity({
  platform = process.platform,
  appRoot = path.resolve(__dirname, ".."),
  arch = process.arch,
  loadAddon = require,
  fsImpl = fs,
} = {}) {
  if (platform !== "darwin") {
    return null;
  }
  try {
    let addon = cachedNativeAddon;
    if (addon === undefined) {
      const addonPath = resolveMacosAddonPath({ appRoot, arch, fsImpl });
      addon = fsImpl.existsSync(addonPath) ? loadAddon(addonPath) : null;
      cachedNativeAddon = addon;
    }
    if (!addon || typeof addon.getStatus !== "function") {
      return null;
    }
    const status = addon.getStatus();
    if (!status || status.ok !== true) {
      return null;
    }
    return {
      pid: Number.isInteger(status.pid) ? status.pid : process.pid,
      processPath: typeof status.processPath === "string" ? status.processPath : "",
      responsiblePid: Number.isInteger(status.responsiblePid) ? status.responsiblePid : -1,
      responsiblePath: typeof status.responsiblePath === "string" ? status.responsiblePath : "",
    };
  } catch (_e) {
    return null;
  }
}

const PERMISSION_KEYS = Object.freeze(["accessibility", "screenRecording"]);

const PERMISSION_METADATA = Object.freeze({
  accessibility: Object.freeze({
    id: "accessibility",
    label: "设备控制（辅助功能）",
    shortLabel: "辅助功能",
    settingsPaneName: "隐私与安全性 → 辅助功能",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    description: "允许控制鼠标与键盘输入，用于后续 Computer Use 设备操作。",
    needsRestartHint: false,
  }),
  screenRecording: Object.freeze({
    id: "screenRecording",
    label: "屏幕录制",
    shortLabel: "屏幕录制",
    settingsPaneName: "隐私与安全性 → 录屏与系统录音",
    settingsUrl: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    description: "允许读取屏幕画面，用于后续 Computer Use 视觉识别。",
    needsRestartHint: true,
  }),
});

const HELPER_WINDOW_WIDTH = 332;
const HELPER_WINDOW_HEIGHT = 384;
const HELPER_POLL_INTERVAL_MS = 1000;

function isSupportedPermissionKey(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PERMISSION_METADATA, value);
}

function getPermissionMetadata(permissionId) {
  return isSupportedPermissionKey(permissionId) ? PERMISSION_METADATA[permissionId] : null;
}

/**
 * 解析当前正在运行进程所属的 macOS `.app` bundle。
 *
 * 权限（Accessibility / Screen Recording）在 macOS TCC 中归属于实际运行的 app bundle：
 * - 打包版：`<安装目录>/FlopsDesktop.app`（如 `/Applications/FlopsDesktop.app`）
 * - `yarn dev`：`node_modules/.flops-dev-apps/run-<id>/FlopsDesktop.app`（ad-hoc 签名开发副本）
 * - 原生 `electron .`：`node_modules/electron/dist/Electron.app`
 *
 * 从 `process.execPath` 向上寻找包含 `Contents/MacOS/` 或 `Contents/Info.plist` 的 `.app` 目录，
 * 确保浮窗拖拽给系统设置的正是当前进程对应的真实 bundle，而不是写死路径。
 */
function resolveRunningAppBundle({
  execPath = process.execPath,
  isPackaged = false,
  platform = process.platform,
  fsImpl = fs,
} = {}) {
  if (platform !== "darwin") {
    return null;
  }
  const raw = typeof execPath === "string" ? execPath.trim() : "";
  if (!raw) {
    return {
      path: null,
      name: "",
      displayName: "FlopsDesktop",
      isPackaged: Boolean(isPackaged),
      identityKind: "unknown",
      translocated: false,
      canDrag: false,
    };
  }

  const normalized = path.resolve(raw);
  let bundlePath = null;

  // 优先匹配标准 macOS app bundle 路径：<bundle>.app/Contents/MacOS/<binary>
  const macosMatch = normalized.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  if (macosMatch && macosMatch[1]) {
    bundlePath = macosMatch[1];
  } else {
    // 兜底：向上查找最近一层含 Contents/Info.plist 的 .app 目录
    let cursor = path.dirname(normalized);
    for (let depth = 0; depth < 8; depth += 1) {
      if (cursor.endsWith(".app")) {
        const plistPath = path.join(cursor, "Contents", "Info.plist");
        try {
          if (fsImpl.existsSync(plistPath)) {
            bundlePath = cursor;
            break;
          }
        } catch (_e) {
          /* ignore */
        }
      }
      const parent = path.dirname(cursor);
      if (!parent || parent === cursor) break;
      cursor = parent;
    }
  }

  if (!bundlePath) {
    return {
      path: null,
      name: path.basename(normalized),
      displayName: "FlopsDesktop",
      isPackaged: Boolean(isPackaged),
      identityKind: "unknown",
      translocated: false,
      canDrag: false,
    };
  }

  let exists = false;
  try {
    exists = Boolean(fsImpl.existsSync(bundlePath));
  } catch (_e) {
    exists = false;
  }

  const bundleName = path.basename(bundlePath);
  const displayName = bundleName.replace(/\.app$/i, "") || "FlopsDesktop";
  const packaged = Boolean(isPackaged);
  let identityKind = "dev-other";
  if (packaged) {
    identityKind = "packaged";
  } else if (bundlePath.includes(`${path.sep}.flops-dev-apps${path.sep}`) || bundlePath.includes("/.flops-dev-apps/")) {
    identityKind = "dev-branded";
  } else if (bundleName.toLowerCase() === "electron.app") {
    identityKind = "dev-electron";
  }

  return {
    path: bundlePath,
    name: bundleName,
    displayName,
    isPackaged: packaged,
    identityKind,
    translocated: /\/AppTranslocation\//i.test(bundlePath),
    canDrag: exists,
  };
}

function normalizeScreenRecordingStatus(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "granted" || s === "denied" || s === "restricted" || s === "not-determined") {
    return s;
  }
  return "unknown";
}

function resolveTccTargetBundle({
  runningAppBundle,
  responsibleIdentity = null,
  platform = process.platform,
  pid = process.pid,
  fsImpl = fs,
} = {}) {
  if (platform !== "darwin") {
    return {
      appBundle: null,
      tccResponsibility: null,
    };
  }

  const baseBundle = runningAppBundle
    ? { ...runningAppBundle, delegatedToHost: false }
    : null;

  if (!responsibleIdentity || typeof responsibleIdentity !== "object") {
    return {
      appBundle: baseBundle,
      tccResponsibility: {
        pid,
        processPath: "",
        responsiblePid: null,
        responsiblePath: "",
        delegatedToHost: false,
        verified: false,
      },
    };
  }

  const selfPid = Number.isInteger(responsibleIdentity.pid) ? responsibleIdentity.pid : pid;
  const respPid = Number.isInteger(responsibleIdentity.responsiblePid)
    ? responsibleIdentity.responsiblePid
    : -1;
  const selfPath = typeof responsibleIdentity.processPath === "string" ? responsibleIdentity.processPath.trim() : "";
  const respPath = typeof responsibleIdentity.responsiblePath === "string" ? responsibleIdentity.responsiblePath.trim() : "";

  const hasExternalResponsible = Boolean(respPid > 0 && respPid !== selfPid && respPath);
  if (!hasExternalResponsible) {
    return {
      appBundle: baseBundle,
      tccResponsibility: {
        pid: selfPid,
        processPath: selfPath,
        responsiblePid: respPid > 0 ? respPid : selfPid,
        responsiblePath: respPath || selfPath,
        delegatedToHost: false,
        verified: respPid > 0,
      },
    };
  }

  const hostBundle = resolveRunningAppBundle({
    execPath: respPath,
    isPackaged: true,
    platform,
    fsImpl,
  });

  // Same .app bundle (e.g. helper process inside the same bundle): not delegated to an external host.
  if (hostBundle?.path && baseBundle?.path && path.resolve(hostBundle.path) === path.resolve(baseBundle.path)) {
    return {
      appBundle: baseBundle,
      tccResponsibility: {
        pid: selfPid,
        processPath: selfPath,
        responsiblePid: respPid,
        responsiblePath: respPath,
        delegatedToHost: false,
        verified: true,
      },
    };
  }

  const delegatedBundle = hostBundle?.path
    ? {
        ...hostBundle,
        identityKind: "responsible-host",
        delegatedToHost: true,
      }
    : {
        path: null,
        name: path.basename(respPath) || "Unknown Host",
        displayName: path.basename(respPath) || "Unknown Host",
        isPackaged: false,
        identityKind: "responsible-binary",
        translocated: false,
        canDrag: false,
        delegatedToHost: true,
      };

  return {
    appBundle: delegatedBundle,
    tccResponsibility: {
      pid: selfPid,
      processPath: selfPath,
      responsiblePid: respPid,
      responsiblePath: respPath,
      delegatedToHost: true,
      verified: true,
    },
  };
}

/**
 * 严格只读地查询两项 macOS 权限状态。
 *
 * - Accessibility：`systemPreferences.isTrustedAccessibilityClient(false)`（prompt 固定 false，绝不弹窗）
 * - Screen Recording：`systemPreferences.getMediaAccessStatus("screen")`（封装 CGPreflightScreenCaptureAccess，绝不弹窗）
 * - TCC 真实责任归属：优先通过进程内 native addon 查询 `responsibility_get_pid_responsible_for_pid`；
 *   当开发实例由 VS Code / Terminal / iTerm 等宿主拉起时，将真实 TCC 责任宿主暴露为 `appBundle`，
 *   避免引导用户把临时 `.flops-dev-apps/run-*` 拖进系统设置却始终不生效。
 */
function readPermissionSnapshot({
  platform = process.platform,
  systemPreferences = null,
  app = null,
  execPath = process.execPath,
  fsImpl = fs,
  helperOpen = false,
  activePermission = null,
  now = () => Date.now(),
  readResponsibleIdentity = undefined,
  appRoot = path.resolve(__dirname, ".."),
} = {}) {
  const checkedAt = now();
  if (platform !== "darwin") {
    return {
      supported: false,
      platform,
      accessibility: {
        id: "accessibility",
        granted: false,
        status: "unsupported",
      },
      screenRecording: {
        id: "screenRecording",
        granted: false,
        status: "unsupported",
      },
      allGranted: false,
      appBundle: null,
      runningAppBundle: null,
      tccResponsibility: null,
      helperOpen: false,
      activePermission: null,
      checkedAt,
    };
  }

  let accessibilityGranted = false;
  let accessibilityStatus = "unknown";
  try {
    if (typeof systemPreferences?.isTrustedAccessibilityClient === "function") {
      accessibilityGranted = Boolean(systemPreferences.isTrustedAccessibilityClient(false));
      accessibilityStatus = accessibilityGranted ? "granted" : "not-granted";
    }
  } catch (_e) {
    accessibilityGranted = false;
    accessibilityStatus = "unknown";
  }

  let screenStatus = "unknown";
  let screenGranted = false;
  try {
    if (typeof systemPreferences?.getMediaAccessStatus === "function") {
      screenStatus = normalizeScreenRecordingStatus(systemPreferences.getMediaAccessStatus("screen"));
      screenGranted = screenStatus === "granted";
    }
  } catch (_e) {
    screenStatus = "unknown";
    screenGranted = false;
  }

  const runningAppBundle = resolveRunningAppBundle({
    execPath,
    isPackaged: Boolean(app?.isPackaged),
    platform,
    fsImpl,
  });

  let responsibleIdentity = null;
  if (typeof readResponsibleIdentity === "function") {
    try {
      responsibleIdentity = readResponsibleIdentity();
    } catch (_e) {
      responsibleIdentity = null;
    }
  } else if (readResponsibleIdentity === undefined && execPath === process.execPath) {
    responsibleIdentity = readLiveMacosResponsibleIdentity({ platform, appRoot, fsImpl });
  }

  const { appBundle, tccResponsibility } = resolveTccTargetBundle({
    runningAppBundle,
    responsibleIdentity,
    platform,
    fsImpl,
  });

  return {
    supported: true,
    platform,
    accessibility: {
      id: "accessibility",
      granted: accessibilityGranted,
      status: accessibilityStatus,
    },
    screenRecording: {
      id: "screenRecording",
      granted: screenGranted,
      status: screenStatus,
    },
    allGranted: accessibilityGranted && screenGranted,
    appBundle,
    runningAppBundle,
    tccResponsibility,
    helperOpen: Boolean(helperOpen),
    activePermission: isSupportedPermissionKey(activePermission) ? activePermission : null,
    checkedAt,
  };
}

function snapshotSignature(snapshot) {
  if (!snapshot) return "";
  return JSON.stringify([
    snapshot.supported,
    snapshot.accessibility?.granted,
    snapshot.accessibility?.status,
    snapshot.screenRecording?.granted,
    snapshot.screenRecording?.status,
    snapshot.helperOpen,
    snapshot.activePermission,
    snapshot.appBundle?.path,
    snapshot.appBundle?.canDrag,
    snapshot.appBundle?.delegatedToHost,
    snapshot.runningAppBundle?.path,
    snapshot.tccResponsibility?.responsiblePid,
  ]);
}

function computeHelperWindowBounds({ screen, mainWindow, width = HELPER_WINDOW_WIDTH, height = HELPER_WINDOW_HEIGHT }) {
  const margin = 24;
  let workArea = { x: 0, y: 0, width: 1440, height: 900 };
  try {
    let display = null;
    if (mainWindow && typeof mainWindow.isDestroyed === "function" && !mainWindow.isDestroyed()) {
      const bounds = mainWindow.getBounds();
      display = screen?.getDisplayMatching?.(bounds) || null;
    }
    if (!display) {
      const point = screen?.getCursorScreenPoint?.();
      display = point ? screen?.getDisplayNearestPoint?.(point) : null;
    }
    if (!display) {
      display = screen?.getPrimaryDisplay?.() || null;
    }
    if (display?.workArea) {
      workArea = display.workArea;
    }
  } catch (_e) {
    /* fallback workArea */
  }

  const w = Math.min(width, Math.max(260, workArea.width - margin * 2));
  const h = Math.min(height, Math.max(260, workArea.height - margin * 2));
  const rawX = workArea.x + workArea.width - w - margin;
  const rawY = workArea.y + Math.round((workArea.height - h) * 0.28);
  const x = Math.max(workArea.x + margin, Math.min(rawX, workArea.x + workArea.width - w - margin));
  const y = Math.max(workArea.y + margin, Math.min(rawY, workArea.y + workArea.height - h - margin));
  return { x, y, width: w, height: h };
}

function createMacosComputerUsePermissionsController(deps = {}) {
  const {
    app,
    BrowserWindow,
    screen,
    shell,
    systemPreferences,
    nativeImage,
    nativeTheme,
    getMainWindow = () => null,
    getSelectedIconPath = () => null,
    effectiveAppearanceIsDark = () => Boolean(nativeTheme?.shouldUseDarkColors),
    relaunchApp = null,
    platform = process.platform,
    execPath = process.execPath,
    fsImpl = fs,
    appRoot = path.resolve(__dirname, ".."),
    pollIntervalMs = HELPER_POLL_INTERVAL_MS,
    now = () => Date.now(),
    readResponsibleIdentity = undefined,
  } = deps;

  let helperWindow = null;
  let activePermission = "accessibility";
  let pollTimer = null;
  let lastBroadcastSignature = "";
  let focusListenersBound = false;
  let themeListenerBound = false;
  let destroyed = false;
  const watchedSenders = new Set();
  const cachedIcons = new Map();

  function isHelperWindow(win) {
    return Boolean(win && helperWindow && !helperWindow.isDestroyed?.() && win === helperWindow);
  }

  function isHelperOpen() {
    return Boolean(helperWindow && !helperWindow.isDestroyed?.());
  }

  function getSnapshot() {
    return readPermissionSnapshot({
      platform,
      systemPreferences,
      app,
      execPath,
      fsImpl,
      helperOpen: isHelperOpen(),
      activePermission: isHelperOpen() ? activePermission : null,
      now,
      readResponsibleIdentity,
      appRoot,
    });
  }

  function sendToMainWindow(channel, payload) {
    const win = typeof getMainWindow === "function" ? getMainWindow() : null;
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
      return;
    }
    try {
      win.webContents.send(channel, payload);
    } catch (_e) {
      /* ignore */
    }
  }

  function sendToHelperWindow(channel, payload) {
    if (!helperWindow || helperWindow.isDestroyed?.() || !helperWindow.webContents || helperWindow.webContents.isDestroyed?.()) {
      return;
    }
    try {
      helperWindow.webContents.send(channel, payload);
    } catch (_e) {
      /* ignore */
    }
  }

  function broadcastSnapshot({ force = false } = {}) {
    const snap = getSnapshot();
    const sig = snapshotSignature(snap);
    if (!force && sig === lastBroadcastSignature) {
      return snap;
    }
    lastBroadcastSignature = sig;
    sendToMainWindow("computer-use-permissions:status-changed", snap);
    sendToHelperWindow("computer-use-permissions:helper:state", {
      snapshot: snap,
      activePermission,
      dark: Boolean(effectiveAppearanceIsDark()),
    });
    return snap;
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    if (destroyed || platform !== "darwin") return;
    if (pollTimer) return;
    pollTimer = setInterval(() => {
      if (!isHelperOpen()) {
        stopPolling();
        return;
      }
      broadcastSnapshot();
    }, pollIntervalMs);
    pollTimer.unref?.();
  }

  const onAppFocusOrActivate = () => {
    if (destroyed || platform !== "darwin") return;
    if (!isHelperOpen() && watchedSenders.size === 0) return;
    broadcastSnapshot();
  };

  function syncFocusListeners() {
    const shouldBind = !destroyed && platform === "darwin" && (isHelperOpen() || watchedSenders.size > 0);
    if (shouldBind && !focusListenersBound && typeof app?.on === "function") {
      app.on("browser-window-focus", onAppFocusOrActivate);
      app.on("activate", onAppFocusOrActivate);
      focusListenersBound = true;
    } else if (!shouldBind && focusListenersBound && typeof app?.removeListener === "function") {
      app.removeListener("browser-window-focus", onAppFocusOrActivate);
      app.removeListener("activate", onAppFocusOrActivate);
      focusListenersBound = false;
    }
  }

  const onNativeThemeUpdated = () => {
    if (!isHelperOpen()) return;
    sendToHelperWindow("computer-use-permissions:helper:theme", {
      dark: Boolean(effectiveAppearanceIsDark()),
    });
  };

  function ensureThemeListener() {
    if (themeListenerBound || typeof nativeTheme?.on !== "function") return;
    nativeTheme.on("updated", onNativeThemeUpdated);
    themeListenerBound = true;
  }

  function removeThemeListener() {
    if (!themeListenerBound || typeof nativeTheme?.removeListener !== "function") return;
    nativeTheme.removeListener("updated", onNativeThemeUpdated);
    themeListenerBound = false;
  }

  async function resolveDragIcon(bundlePath) {
    const cacheKey = bundlePath || "__fallback__";
    if (cachedIcons.has(cacheKey)) {
      return cachedIcons.get(cacheKey);
    }

    let img = null;
    if (bundlePath && typeof app?.getFileIcon === "function") {
      try {
        const fetched = await app.getFileIcon(bundlePath, { size: "normal" });
        if (fetched && typeof fetched.isEmpty === "function" && !fetched.isEmpty()) {
          img = fetched;
        }
      } catch (_e) {
        img = null;
      }
    }

    if (!img && nativeImage && typeof nativeImage.createFromPath === "function") {
      const candidates = [
        typeof getSelectedIconPath === "function" ? getSelectedIconPath() : null,
        path.join(appRoot, "assets", "icon.png"),
      ].filter(Boolean);
      for (const candidate of candidates) {
        try {
          if (!fsImpl.existsSync(candidate)) continue;
          const loaded = nativeImage.createFromPath(candidate);
          if (loaded && typeof loaded.isEmpty === "function" && !loaded.isEmpty()) {
            img = typeof loaded.resize === "function" ? loaded.resize({ width: 48, height: 48 }) : loaded;
            break;
          }
        } catch (_e) {
          /* try next */
        }
      }
    }

    if (img) {
      cachedIcons.set(cacheKey, img);
    }
    return img;
  }

  async function resolveIconDataUrl(bundlePath) {
    try {
      const img = await resolveDragIcon(bundlePath);
      if (img && typeof img.toDataURL === "function") {
        const dataUrl = img.toDataURL();
        if (typeof dataUrl === "string" && dataUrl.startsWith("data:image/")) {
          return dataUrl;
        }
      }
    } catch (_e) {
      /* ignore */
    }
    return null;
  }

  async function openSystemSettingsPane(permissionId) {
    if (platform !== "darwin") {
      return { ok: false, error: "unsupported_platform" };
    }
    const meta = getPermissionMetadata(permissionId);
    if (!meta) {
      return { ok: false, error: "invalid_permission" };
    }
    if (typeof shell?.openExternal !== "function") {
      return { ok: false, error: "shell_unavailable" };
    }
    try {
      await shell.openExternal(meta.settingsUrl);
      return { ok: true, url: meta.settingsUrl };
    } catch (error) {
      return { ok: false, error: error?.message || String(error), url: meta.settingsUrl };
    }
  }

  function showHelperWindow({ permissionId = activePermission, show = true } = {}) {
    if (destroyed || platform !== "darwin") {
      return { ok: false, error: "unsupported_platform" };
    }
    if (isSupportedPermissionKey(permissionId)) {
      activePermission = permissionId;
    }

    if (isHelperOpen()) {
      broadcastSnapshot({ force: true });
      if (show) {
        try {
          if (typeof helperWindow.showInactive === "function") {
            helperWindow.showInactive();
          } else if (typeof helperWindow.show === "function") {
            helperWindow.show();
          }
          helperWindow.moveTop?.();
        } catch (_e) {
          /* ignore */
        }
      }
      startPolling();
      syncFocusListeners();
      return { ok: true, reused: true };
    }

    if (typeof BrowserWindow !== "function") {
      return { ok: false, error: "browser_window_unavailable" };
    }

    const bounds = computeHelperWindowBounds({
      screen,
      mainWindow: typeof getMainWindow === "function" ? getMainWindow() : null,
    });
    const dark = Boolean(effectiveAppearanceIsDark());
    const htmlPath = path.join(appRoot, "bridge", "macos-permission-helper.html");
    const preloadPath = path.join(appRoot, "bridge", "macosPermissionHelperPreload.js");

    helperWindow = new BrowserWindow({
      ...bounds,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      title: "FlopsDesktop 权限引导",
      backgroundColor: dark ? "#1c1d21" : "#ffffff",
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    try {
      helperWindow.setAlwaysOnTop?.(true, "floating");
    } catch (_e) {
      /* ignore */
    }
    try {
      helperWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } catch (_e) {
      /* ignore */
    }

    const wc = helperWindow.webContents;
    try {
      wc?.setWindowOpenHandler?.(() => ({ action: "deny" }));
      wc?.on?.("will-navigate", (event, url) => {
        if (!String(url || "").includes("macos-permission-helper.html")) {
          event.preventDefault();
        }
      });
    } catch (_e) {
      /* ignore */
    }

    helperWindow.once("ready-to-show", () => {
      if (!isHelperOpen()) return;
      if (show) {
        try {
          if (typeof helperWindow.showInactive === "function") {
            helperWindow.showInactive();
          } else {
            helperWindow.show();
          }
        } catch (_e) {
          /* ignore */
        }
      }
    });

    helperWindow.on("closed", () => {
      helperWindow = null;
      stopPolling();
      syncFocusListeners();
      broadcastSnapshot({ force: true });
    });

    ensureThemeListener();
    startPolling();
    syncFocusListeners();

    // 预热拖拽图标缓存，避免 dragstart 同步路径等待异步 I/O
    const bundle = getSnapshot().appBundle;
    if (bundle?.path) {
      resolveDragIcon(bundle.path).catch(() => {});
    }

    try {
      helperWindow.loadFile(htmlPath);
    } catch (_e) {
      /* ignore */
    }

    broadcastSnapshot({ force: true });
    return { ok: true, reused: false };
  }

  function closeHelperWindow() {
    if (!isHelperOpen()) {
      stopPolling();
      syncFocusListeners();
      return { ok: true, closed: false };
    }
    const win = helperWindow;
    try {
      win.close();
    } catch (_e) {
      try {
        win.destroy();
      } catch (_destroyErr) {
        /* ignore */
      }
      helperWindow = null;
      stopPolling();
      syncFocusListeners();
    }
    return { ok: true, closed: true };
  }

  async function authorizePermission(permissionId, options = {}) {
    if (platform !== "darwin") {
      return { ok: false, error: "unsupported_platform", snapshot: getSnapshot() };
    }
    if (!isSupportedPermissionKey(permissionId)) {
      return { ok: false, error: "invalid_permission", snapshot: getSnapshot() };
    }

    activePermission = permissionId;
    const settingsResult = options.openSettings === false
      ? { ok: true, skipped: true }
      : await openSystemSettingsPane(permissionId);
    const helperResult = options.openHelper === false
      ? { ok: true, skipped: true }
      : showHelperWindow({ permissionId, show: options.showHelper !== false });
    const snapshot = broadcastSnapshot({ force: true });

    return {
      ok: Boolean(settingsResult.ok || helperResult.ok),
      permission: permissionId,
      settingsOpened: Boolean(settingsResult.ok && !settingsResult.skipped),
      settingsError: settingsResult.ok ? null : settingsResult.error || null,
      helperOpened: Boolean(helperResult.ok && !helperResult.skipped),
      helperError: helperResult.ok ? null : helperResult.error || null,
      snapshot,
    };
  }

  function revealAppBundle() {
    if (platform !== "darwin") {
      return { ok: false, error: "unsupported_platform" };
    }
    const bundle = getSnapshot().appBundle;
    if (!bundle?.path || !bundle.canDrag) {
      return { ok: false, error: "bundle_not_found" };
    }
    if (typeof shell?.showItemInFolder !== "function") {
      return { ok: false, error: "shell_unavailable" };
    }
    try {
      shell.showItemInFolder(bundle.path);
      return { ok: true, path: bundle.path };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  async function handleStartDrag(event) {
    if (platform !== "darwin") {
      return { ok: false, error: "unsupported_platform" };
    }
    if (!isHelperOpen() || !event?.sender || event.sender !== helperWindow.webContents) {
      return { ok: false, error: "forbidden" };
    }
    const bundle = getSnapshot().appBundle;
    if (!bundle?.path || !bundle.canDrag) {
      return { ok: false, error: "bundle_not_found" };
    }
    const icon = await resolveDragIcon(bundle.path);
    if (!icon || (typeof icon.isEmpty === "function" && icon.isEmpty())) {
      return { ok: false, error: "drag_icon_unavailable" };
    }
    if (typeof event.sender.startDrag !== "function") {
      return { ok: false, error: "start_drag_unavailable" };
    }
    try {
      event.sender.startDrag({
        file: bundle.path,
        icon,
      });
      return { ok: true, file: bundle.path };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  }

  function registerWatcher(sender) {
    if (!sender) return;
    if (!watchedSenders.has(sender)) {
      watchedSenders.add(sender);
      sender.once?.("destroyed", () => {
        watchedSenders.delete(sender);
        syncFocusListeners();
      });
    }
    syncFocusListeners();
  }

  function unregisterWatcher(sender) {
    if (!sender) return;
    watchedSenders.delete(sender);
    syncFocusListeners();
  }

  function registerIpcHandlers(ipcMain, { trustedAppPage = () => true } = {}) {
    const isHelperSender = (event) => Boolean(isHelperOpen() && event?.sender === helperWindow.webContents);

    ipcMain.handle("computer-use-permissions:get-status", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      const snapshot = broadcastSnapshot({ force: false });
      return { ok: true, ...snapshot };
    });

    ipcMain.handle("computer-use-permissions:start-watch", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      registerWatcher(event.sender);
      const snapshot = broadcastSnapshot({ force: false });
      return { ok: true, ...snapshot };
    });

    ipcMain.handle("computer-use-permissions:stop-watch", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      unregisterWatcher(event.sender);
      return { ok: true };
    });

    ipcMain.handle("computer-use-permissions:authorize", async (event, payload) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return authorizePermission(payload?.permission);
    });

    ipcMain.handle("computer-use-permissions:open-helper", (event, payload) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      const perm = isSupportedPermissionKey(payload?.permission) ? payload.permission : activePermission;
      const result = showHelperWindow({ permissionId: perm, show: true });
      return { ...result, snapshot: getSnapshot() };
    });

    ipcMain.handle("computer-use-permissions:close-helper", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return closeHelperWindow();
    });

    ipcMain.handle("computer-use-permissions:reveal-bundle", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return revealAppBundle();
    });

    // ---- 置顶拖拽浮窗专用 IPC（仅允许 helperWindow.webContents 调用） ----

    ipcMain.handle("computer-use-permissions:helper:init", async (event) => {
      if (!isHelperSender(event)) return null;
      const snapshot = getSnapshot();
      const iconDataUrl = await resolveIconDataUrl(snapshot.appBundle?.path || null);
      return {
        snapshot,
        activePermission,
        permissions: PERMISSION_METADATA,
        dark: Boolean(effectiveAppearanceIsDark()),
        iconDataUrl,
        canRelaunch: typeof relaunchApp === "function",
      };
    });

    ipcMain.handle("computer-use-permissions:helper:open-settings", async (event, payload) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      const perm = isSupportedPermissionKey(payload?.permission) ? payload.permission : activePermission;
      activePermission = perm;
      const result = await openSystemSettingsPane(perm);
      const snapshot = broadcastSnapshot({ force: true });
      return { ...result, snapshot };
    });

    ipcMain.handle("computer-use-permissions:helper:switch-permission", async (event, payload) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      if (!isSupportedPermissionKey(payload?.permission)) {
        return { ok: false, error: "invalid_permission" };
      }
      activePermission = payload.permission;
      const settingsResult = payload?.openSettings === false
        ? { ok: true, skipped: true }
        : await openSystemSettingsPane(activePermission);
      const snapshot = broadcastSnapshot({ force: true });
      return {
        ok: Boolean(settingsResult.ok),
        activePermission,
        settingsOpened: Boolean(settingsResult.ok && !settingsResult.skipped),
        snapshot,
      };
    });

    ipcMain.handle("computer-use-permissions:helper:refresh", (event) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      const snapshot = broadcastSnapshot({ force: true });
      return { ok: true, snapshot };
    });

    ipcMain.handle("computer-use-permissions:helper:reveal-bundle", (event) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      return revealAppBundle();
    });

    ipcMain.handle("computer-use-permissions:helper:relaunch", (event) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      if (typeof relaunchApp !== "function") {
        return { ok: false, error: "relaunch_unavailable" };
      }
      relaunchApp();
      return { ok: true };
    });

    ipcMain.handle("computer-use-permissions:helper:close", (event) => {
      if (!isHelperSender(event)) return { ok: false, error: "forbidden" };
      return closeHelperWindow();
    });

    ipcMain.on("computer-use-permissions:helper:start-drag", (event) => {
      void handleStartDrag(event);
    });
  }

  function destroy() {
    destroyed = true;
    stopPolling();
    watchedSenders.clear();
    syncFocusListeners();
    removeThemeListener();
    if (helperWindow && !helperWindow.isDestroyed?.()) {
      try {
        helperWindow.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    helperWindow = null;
  }

  return {
    getSnapshot,
    authorizePermission,
    showHelperWindow,
    closeHelperWindow,
    openSystemSettingsPane,
    revealAppBundle,
    handleStartDrag,
    broadcastSnapshot,
    registerIpcHandlers,
    isHelperWindow,
    isHelperOpen,
    getHelperWindow: () => helperWindow,
    destroy,
  };
}

module.exports = {
  PERMISSION_KEYS,
  PERMISSION_METADATA,
  HELPER_WINDOW_WIDTH,
  HELPER_WINDOW_HEIGHT,
  HELPER_POLL_INTERVAL_MS,
  isSupportedPermissionKey,
  getPermissionMetadata,
  resolveRunningAppBundle,
  resolveTccTargetBundle,
  readLiveMacosResponsibleIdentity,
  normalizeScreenRecordingStatus,
  readPermissionSnapshot,
  computeHelperWindowBounds,
  createMacosComputerUsePermissionsController,
};
