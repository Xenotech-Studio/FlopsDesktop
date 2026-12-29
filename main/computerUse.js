"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");

const {
  isSupportedPlatform,
  normalizeModifiers,
  resolveKeyCode,
  normalizeButton,
  normalizeClickCount,
  normalizeScrollDeltas,
  normalizeTypeText,
  normalizeDragDuration,
  normalizeSetCheckboxArgs,
  collectDisplays,
  computeDisplayTopologyHash,
  resolveDisplay,
  resolveDisplayPoint,
  describeActionForHud,
} = require("./computerUseProtocol");
const { createMacosComputerUseBackend } = require("./computerUseMacos");
const { createWindowsComputerUseBackend } = require("./computerUseWindows");

const HUD_WIDTH = 440;
const HUD_HEIGHT = 44;
const HUD_AUTO_HIDE_MS = 3500;
const CURSOR_AUTO_HIDE_MS = 3500;
const MAX_CANCELLED_TASK_IDS = 128;
const DEFAULT_SCREENSHOT_COMPOSE_DELAY_MS = 35;

function createComputerUseController(deps = {}) {
  const {
    app,
    BrowserWindow,
    screen,
    powerMonitor,
    desktopCapturer,
    systemPreferences,
    nativeTheme,
    settings,
    getMainWindow = () => null,
    effectiveAppearanceIsDark = () => Boolean(nativeTheme?.shouldUseDarkColors),
    platform = process.platform,
    arch = process.arch,
    appRoot = path.resolve(__dirname, ".."),
    addonPath = null,
    backendOverride = null,
    hudAutoHideMs = HUD_AUTO_HIDE_MS,
    cursorAutoHideMs = CURSOR_AUTO_HIDE_MS,
    screenshotComposeDelayMs = DEFAULT_SCREENSHOT_COMPOSE_DELAY_MS,
    experimentalDirectUiEnabled = false,
    now = () => Date.now(),
  } = deps;

  const supported = isSupportedPlatform(platform);
  const sessionNonce = crypto.randomBytes(4).toString("hex");

  let bridgeServer = null;
  let bridgeInfo = null;
  let hudWindow = null;
  let hudHideTimer = null;
  let lastHudPayload = null;
  let cursorWindow = null;
  let cursorBoundsKey = "";
  let cursorHideTimer = null;
  let lastCursorPayload = null;
  let lastActivity = null;
  let destroyed = false;

  // Dual generations: frame_generation tracks display/topology/preemption/power validity;
  // control_epoch tracks native preemption/cancellation epoch.
  let frameSeq = 1;
  let lastTopologyHash = "";
  let lastObservedNativeEpoch = 1;
  let globalCancelEpoch = 0;
  let toggleGen = 0;
  let activeInputTask = null; // { taskId, command, startedAt, cancelled, cancelReason }
  let screenListenersBound = false;
  let powerListenersBound = false;
  const cancelledTaskIds = new Set();

  function rememberCancelledTaskId(taskId) {
    const id = String(taskId || "").trim();
    if (!id) return;
    cancelledTaskIds.add(id);
    while (cancelledTaskIds.size > MAX_CANCELLED_TASK_IDS) {
      const oldest = cancelledTaskIds.values().next().value;
      if (oldest === undefined) break;
      cancelledTaskIds.delete(oldest);
    }
  }

  const handleBackendEvent = (ev) => {
    if (destroyed || !ev || typeof ev !== "object") return;
    if (ev.event === "user_preempted") {
      if (Number.isFinite(Number(ev.controlEpoch)) && Number(ev.controlEpoch) > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = Number(ev.controlEpoch);
      }
      bumpFrameGeneration("user_preempted");
      hideAiCursor();
      const primary = resolveDisplay(screen, null);
      recordActivity("user_preempted", {}, primary.ok ? primary.display : null, {
        phase: "interrupted",
        preemptKind: ev.preemptKind || "unknown",
        retryAfterMs: ev.retryAfterMs || 0,
      });
      broadcastState();
    } else if (ev.event === "listener_fault") {
      if (Number.isFinite(Number(ev.controlEpoch)) && Number(ev.controlEpoch) > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = Number(ev.controlEpoch);
      }
      bumpFrameGeneration("listener_fault");
      hideAiCursor();
      const primary = resolveDisplay(screen, null);
      recordActivity("listener_fault", {}, primary.ok ? primary.display : null, {
        phase: "fault",
        errorCode: ev.errorCode || "input_listener_unavailable",
      });
      broadcastState();
    }
  };

  const backend = backendOverride || (
    platform === "darwin"
      ? createMacosComputerUseBackend({
          desktopCapturer,
          systemPreferences,
          appRoot,
          arch,
          addonPath,
          onEvent: handleBackendEvent,
        })
      : platform === "win32"
        ? createWindowsComputerUseBackend({
            desktopCapturer,
            appRoot,
            resourcesPath: process.resourcesPath || "",
            isPackaged: Boolean(app?.isPackaged),
            arch,
            onDaemonEvent: handleBackendEvent,
            now,
          })
        : null
  );

  function getFrameGeneration() {
    return `${sessionNonce}:${frameSeq}`;
  }

  function bumpFrameGeneration(_reason = "") {
    frameSeq += 1;
    return getFrameGeneration();
  }

  function refreshTopologyFence() {
    const { displays } = supported && screen ? collectDisplays(screen) : { displays: [] };
    const hash = computeDisplayTopologyHash(displays);
    if (lastTopologyHash && hash !== lastTopologyHash) {
      bumpFrameGeneration("display_topology_changed");
    }
    lastTopologyHash = hash;
    return { displays, topologyHash: hash };
  }

  const onDisplayChanged = () => {
    if (destroyed) return;
    bumpFrameGeneration("display_changed");
    refreshTopologyFence();
    hideAiCursor();
    broadcastState();
  };

  const onPowerLockOrSuspend = () => {
    if (destroyed) return;
    bumpFrameGeneration("power_lock_or_suspend");
    hideAiCursor();
    void cancelActiveInput("", "session_locked").catch(() => {});
    broadcastState();
  };

  const onPowerUnlockOrResume = () => {
    if (destroyed) return;
    bumpFrameGeneration("power_unlock_or_resume");
    if (readEnabledSetting() && typeof backend?.startMonitor === "function") {
      void Promise.resolve(backend.startMonitor({ explicitReset: true }))
        .catch(() => {})
        .finally(() => {
          if (!destroyed) broadcastState();
        });
    } else {
      broadcastState();
    }
  };

  function bindScreenListeners() {
    if (screenListenersBound || !screen || typeof screen.on !== "function") return;
    screen.on("display-added", onDisplayChanged);
    screen.on("display-removed", onDisplayChanged);
    screen.on("display-metrics-changed", onDisplayChanged);
    screenListenersBound = true;
  }

  function unbindScreenListeners() {
    if (!screenListenersBound || !screen || typeof screen.removeListener !== "function") return;
    screen.removeListener("display-added", onDisplayChanged);
    screen.removeListener("display-removed", onDisplayChanged);
    screen.removeListener("display-metrics-changed", onDisplayChanged);
    screenListenersBound = false;
  }

  function bindPowerListeners() {
    if (powerListenersBound || !powerMonitor || typeof powerMonitor.on !== "function") return;
    powerMonitor.on("lock-screen", onPowerLockOrSuspend);
    powerMonitor.on("suspend", onPowerLockOrSuspend);
    powerMonitor.on("unlock-screen", onPowerUnlockOrResume);
    powerMonitor.on("resume", onPowerUnlockOrResume);
    powerListenersBound = true;
  }

  function unbindPowerListeners() {
    if (!powerListenersBound || !powerMonitor || typeof powerMonitor.removeListener !== "function") return;
    powerMonitor.removeListener("lock-screen", onPowerLockOrSuspend);
    powerMonitor.removeListener("suspend", onPowerLockOrSuspend);
    powerMonitor.removeListener("unlock-screen", onPowerUnlockOrResume);
    powerMonitor.removeListener("resume", onPowerUnlockOrResume);
    powerListenersBound = false;
  }

  bindScreenListeners();
  bindPowerListeners();

  function readEnabledSetting() {
    if (!supported) return false;
    try {
      const cfg = settings?.readWindowCloseSetting?.();
      return Boolean(cfg && cfg.computerUseEnabled === true);
    } catch (_e) {
      return false;
    }
  }

  function writeEnabledSetting(enabled) {
    if (!supported) return false;
    const next = Boolean(enabled);
    const myToggleGen = ++toggleGen;
    try {
      settings?.writeWindowCloseSetting?.({ computerUseEnabled: next });
    } catch (_e) {
      /* ignore */
    }
    bumpFrameGeneration(next ? "enabled" : "disabled");
    if (!next) {
      // Immediately invalidate any in-flight task suspended in safety-gate await (P0-A)
      globalCancelEpoch += 1;
      if (activeInputTask) {
        activeInputTask.cancelled = true;
        activeInputTask.cancelReason = "disabled";
      }
      // Ordered shutdown: stopMonitor on Windows sends emergency-release + shutdown with grace;
      // on macOS signal cancel + release then stop monitor ONLY if user hasn't re-enabled (P1-1).
      try {
        void backend?.cancelActive?.("disabled");
      } catch (_e) {
        /* ignore */
      }
      if (platform === "win32") {
        try {
          backend?.stopMonitor?.();
        } catch (_e) {
          /* ignore */
        }
      } else {
        try {
          void Promise.resolve(backend?.emergencyRelease?.("disabled"))
            .catch(() => {})
            .finally(() => {
              if (toggleGen !== myToggleGen || readEnabledSetting()) return;
              try {
                void Promise.resolve(backend?.stopMonitor?.()).catch(() => {});
              } catch (_e2) {
                /* ignore */
              }
            });
        } catch (_e) {
          /* ignore */
        }
      }
      hideHud();
      hideAiCursor();
    } else {
      try {
        void Promise.resolve(backend?.startMonitor?.({ explicitReset: true }))
          .catch(() => {})
          .finally(() => {
            if (!destroyed && toggleGen === myToggleGen) broadcastState();
          });
      } catch (_e) {
        /* ignore */
      }
    }
    broadcastState();
    return next;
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

  function getBackendStatus() {
    if (!supported || !backend) {
      return {
        nativeAvailable: false,
        nativeError: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    const status = backend.getStatus();
    if (status && Number.isFinite(Number(status.controlEpoch))) {
      const ep = Number(status.controlEpoch);
      if (ep > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = ep;
        // Unconditionally invalidate frame_generation whenever native controlEpoch advances,
        // even if the user's cooldown already decayed to 0 before the next AI call.
        bumpFrameGeneration("native_epoch_advanced");
      }
    }
    return status;
  }

  function computeControlState({ enabled, backendStatus }) {
    if (!supported || !enabled) return "disabled";
    if (backendStatus?.faultListenerLost || backendStatus?.listenerHealthy === false) {
      return "fault_listener_lost";
    }
    if (Number(backendStatus?.cooldownRemainingMs) > 0) {
      return "user_preempted_cooldown";
    }
    if (activeInputTask) return "injecting";
    return "armed_idle";
  }

  function getStateSnapshot() {
    const enabled = readEnabledSetting();
    const backendStatus = getBackendStatus();
    const { displays, topologyHash } = refreshTopologyFence();
    const listenerHealthy = backendStatus?.listenerHealthy === true && !backendStatus?.faultListenerLost;
    const cooldownRemainingMs = Number.isFinite(Number(backendStatus?.cooldownRemainingMs))
      ? Math.max(0, Number(backendStatus.cooldownRemainingMs))
      : 0;
    const controlState = computeControlState({ enabled, backendStatus });

    let readyForScreenshot = false;
    let readyForInput = false;
    if (supported && enabled) {
      if (platform === "darwin") {
        readyForScreenshot = Boolean(backendStatus.screenRecording?.granted && !backendStatus.sessionLocked);
        readyForInput = Boolean(
          backendStatus.nativeAvailable &&
          backendStatus.accessibility?.granted &&
          !backendStatus.sessionLocked &&
          !backendStatus.secureInputActive &&
          listenerHealthy &&
          cooldownRemainingMs === 0,
        );
      } else if (platform === "win32") {
        readyForScreenshot = Boolean(!backendStatus.nativeAvailable || backendStatus.inputDesktopAccessible);
        readyForInput = Boolean(
          backendStatus.nativeAvailable &&
          backendStatus.inputDesktopAccessible &&
          listenerHealthy &&
          cooldownRemainingMs === 0,
        );
      }
    }

    return {
      ok: true,
      supported,
      platform,
      enabled,
      ready: readyForScreenshot && readyForInput,
      ready_for_screenshot: readyForScreenshot,
      ready_for_input: readyForInput,
      control_state: controlState,
      frame_generation: getFrameGeneration(),
      display_topology_hash: topologyHash,
      control_epoch: Number.isFinite(Number(backendStatus?.controlEpoch)) ? Number(backendStatus.controlEpoch) : 1,
      listener_healthy: listenerHealthy,
      secure_input_active: Boolean(backendStatus?.secureInputActive),
      session_locked: Boolean(backendStatus?.sessionLocked),
      cooldown_remaining_ms: cooldownRemainingMs,
      foreground_window: backendStatus?.foregroundWindow || null,
      permissions: backendStatus,
      displays,
      last_activity: lastActivity,
      bridge_listening: Boolean(bridgeInfo?.url),
      checked_at: now(),
    };
  }

  function broadcastState() {
    const state = getStateSnapshot();
    sendToMainWindow("computer-use:state-changed", state);
    return state;
  }

  // ---- Visible AI Visual Cursor Overlay (Pure visual indicator — NOT a second OS physical mouse) ----

  function clearCursorTimer() {
    if (cursorHideTimer) {
      clearTimeout(cursorHideTimer);
      cursorHideTimer = null;
    }
  }

  function hideAiCursor() {
    clearCursorTimer();
    if (!cursorWindow || cursorWindow.isDestroyed?.()) return;
    try {
      if (cursorWindow.webContents && !cursorWindow.webContents.isDestroyed?.()) {
        cursorWindow.webContents.send("computer-use:cursor:update", { visible: false });
      }
      cursorWindow.hide?.();
    } catch (_e) {
      /* ignore */
    }
  }

  function showAiCursor(targetDisplay, payload = {}) {
    if (destroyed || !supported || !targetDisplay || typeof BrowserWindow !== "function") return;
    const bounds = {
      x: Math.round(targetDisplay.origin_x),
      y: Math.round(targetDisplay.origin_y),
      width: Math.max(100, Math.round(targetDisplay.logical_width)),
      height: Math.max(100, Math.round(targetDisplay.logical_height)),
    };
    const nextBoundsKey = `${targetDisplay.display_id}:${bounds.x},${bounds.y},${bounds.width},${bounds.height},${targetDisplay.scale_factor || 1}`;

    if (!cursorWindow || cursorWindow.isDestroyed?.()) {
      cursorWindow = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        show: false,
        hasShadow: false,
        enableLargerThanScreen: true,
        title: "Flops AI Visual Indicator",
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseCursorPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      cursorBoundsKey = nextBoundsKey;
      try {
        // Pure click-through without forwarding full-screen mouse moves to renderer
        cursorWindow.setIgnoreMouseEvents?.(true);
      } catch (_e) {
        /* ignore */
      }
      try {
        cursorWindow.setAlwaysOnTop?.(true, "screen-saver");
      } catch (_e) {
        /* ignore */
      }
      try {
        cursorWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      } catch (_e) {
        /* ignore */
      }
      cursorWindow.on?.("closed", () => {
        cursorWindow = null;
        cursorBoundsKey = "";
        clearCursorTimer();
      });
      cursorWindow.webContents?.once?.("did-finish-load", () => {
        if (!cursorWindow || cursorWindow.isDestroyed?.() || !lastCursorPayload) return;
        try {
          cursorWindow.webContents.send("computer-use:cursor:update", lastCursorPayload);
        } catch (_e) {
          /* ignore */
        }
      });
      try {
        cursorWindow.loadFile(path.join(appRoot, "bridge", "computer-use-cursor.html"));
      } catch (_e) {
        /* ignore */
      }
    } else if (cursorBoundsKey !== nextBoundsKey) {
      cursorBoundsKey = nextBoundsKey;
      try {
        cursorWindow.setBounds?.(bounds);
      } catch (_e) {
        /* ignore */
      }
    }

    lastCursorPayload = { visible: true, ...payload };
    try {
      if (cursorWindow.webContents && !cursorWindow.webContents.isDestroyed?.()) {
        cursorWindow.webContents.send("computer-use:cursor:update", lastCursorPayload);
      }
      if (typeof cursorWindow.showInactive === "function") {
        cursorWindow.showInactive();
      } else {
        cursorWindow.show?.();
      }
    } catch (_e) {
      /* ignore */
    }

    clearCursorTimer();
    cursorHideTimer = setTimeout(() => {
      hideAiCursor();
    }, cursorAutoHideMs);
    cursorHideTimer.unref?.();
  }

  // ---- Top Activity HUD ----

  function computeHudBounds(targetDisplay) {
    const workArea = targetDisplay?.work_area || { x: 0, y: 0, width: 1280, height: 800 };
    const width = Math.min(HUD_WIDTH, Math.max(260, workArea.width - 32));
    const x = Math.round(workArea.x + (workArea.width - width) / 2);
    const y = Math.round(workArea.y + 8);
    return { x, y, width, height: HUD_HEIGHT };
  }

  function clearHudTimer() {
    if (hudHideTimer) {
      clearTimeout(hudHideTimer);
      hudHideTimer = null;
    }
  }

  function hideHud() {
    clearHudTimer();
    if (!hudWindow || hudWindow.isDestroyed?.()) return;
    try {
      hudWindow.hide();
    } catch (_e) {
      /* ignore */
    }
  }

  function showHudActivity(label, targetDisplay) {
    if (destroyed || !supported || !readEnabledSetting() || typeof BrowserWindow !== "function") return;
    const bounds = computeHudBounds(targetDisplay);
    const dark = Boolean(effectiveAppearanceIsDark());

    if (!hudWindow || hudWindow.isDestroyed?.()) {
      hudWindow = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        acceptFirstMouse: true,
        alwaysOnTop: true,
        skipTaskbar: true,
        show: false,
        hasShadow: false,
        title: "Flops AI 桌面控制",
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseHudPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      try {
        hudWindow.setAlwaysOnTop?.(true, "screen-saver");
      } catch (_e) {
        /* ignore */
      }
      try {
        hudWindow.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
      } catch (_e) {
        /* ignore */
      }
      hudWindow.on?.("closed", () => {
        hudWindow = null;
        clearHudTimer();
      });
      hudWindow.webContents?.once?.("did-finish-load", () => {
        if (destroyed || !readEnabledSetting() || !hudWindow || hudWindow.isDestroyed?.() || !lastHudPayload) return;
        try {
          hudWindow.webContents.send("computer-use:hud:update", lastHudPayload);
        } catch (_e) {
          /* ignore */
        }
      });
      try {
        hudWindow.loadFile(path.join(appRoot, "bridge", "computer-use-hud.html"));
      } catch (_e) {
        /* ignore */
      }
    } else {
      try {
        hudWindow.setBounds(bounds);
      } catch (_e) {
        /* ignore */
      }
    }

    lastHudPayload = { label, dark };
    try {
      if (hudWindow.webContents && !hudWindow.webContents.isDestroyed?.()) {
        hudWindow.webContents.send("computer-use:hud:update", lastHudPayload);
      }
      if (typeof hudWindow.showInactive === "function") {
        hudWindow.showInactive();
      } else {
        hudWindow.show();
      }
    } catch (_e) {
      /* ignore */
    }

    clearHudTimer();
    hudHideTimer = setTimeout(() => {
      hideHud();
    }, hudAutoHideMs);
    hudHideTimer.unref?.();
  }

  function recordActivity(command, args, targetDisplay, extra = {}) {
    const label = describeActionForHud(command, args);
    lastActivity = { command, label, at: now(), phase: extra.phase || "start", ...extra };
    showHudActivity(label, targetDisplay);
    sendToMainWindow("computer-use:activity", lastActivity);
  }

  function requireAuthorized() {
    if (!supported || !backend) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    if (!readEnabledSetting()) {
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。请先在 FlopsDesktop 设置页手动开启后再试。",
      };
    }
    return { ok: true };
  }

  async function requireInputSafetyGates(args = {}) {
    const auth = requireAuthorized();
    if (!auth.ok) return auth;

    // 1. Ensure physical-input monitor is alive (fail-closed!) — applies to BOTH v1 and v2 callers.
    // Note: do NOT pass explicitReset here so a prior listener fault cannot be silently auto-cleared.
    if (typeof backend?.startMonitor === "function") {
      const mon = await backend.startMonitor({ explicitReset: false });
      if (mon && mon.ok === false) {
        bumpFrameGeneration("listener_fault");
        return {
          ok: false,
          errorCode: mon.errorCode || "input_listener_unavailable",
          error: mon.error || "物理输入监听器不可用，已安全拒绝执行桌面控制（fail-closed）。",
          frame_generation: getFrameGeneration(),
        };
      }
    }

    const st = getBackendStatus();
    if (st?.faultListenerLost || st?.listenerHealthy !== true) {
      bumpFrameGeneration("listener_fault");
      return {
        ok: false,
        errorCode: "input_listener_unavailable",
        error: "物理输入监听已失效（fail-closed），已暂停桌面输入以保护用户控制权。",
        frame_generation: getFrameGeneration(),
      };
    }

    // 2. User preemption cooldown gate — applies to BOTH v1 and v2 callers.
    const cooldownMs = Number.isFinite(Number(st?.cooldownRemainingMs)) ? Number(st.cooldownRemainingMs) : 0;
    if (cooldownMs > 0) {
      return {
        ok: false,
        errorCode: "user_cooldown_active",
        error: `检测到用户刚刚操作键鼠，AI 控制处于礼让冷却期（剩余 ${cooldownMs}ms），请冷却后重新截屏确认画面。`,
        retry_after_ms: cooldownMs,
        frame_generation: getFrameGeneration(),
      };
    }

    // 3. Optional frame generation fence (prevents stale-screenshot misclicks)
    refreshTopologyFence();
    if (args.expected_frame_generation != null && String(args.expected_frame_generation).trim() !== "") {
      const expected = String(args.expected_frame_generation).trim();
      const current = getFrameGeneration();
      if (expected !== current) {
        return {
          ok: false,
          errorCode: "stale_frame_generation",
          error: `动作基于过期画面代际（expected=${expected}, current=${current}），请重新调用 local_computer_screenshot 观察最新桌面。`,
          frame_generation: current,
          display_topology_hash: lastTopologyHash,
        };
      }
    }

    // 4. Optional foreground window PID verification (strict fail-closed when PID cannot be resolved!)
    if (args.expected_foreground_pid != null && args.expected_foreground_pid !== "") {
      const expectedPid = Number(args.expected_foreground_pid);
      if (Number.isInteger(expectedPid) && expectedPid > 0) {
        const fg = typeof backend?.getForegroundWindow === "function"
          ? await backend.getForegroundWindow()
          : (st?.foregroundWindow || null);
        if (!fg || !Number.isInteger(fg.pid) || fg.pid <= 0) {
          return {
            ok: false,
            errorCode: "foreground_window_unavailable",
            error: `无法可靠获取当前前台窗口 PID（期望 PID ${expectedPid}），已安全拒绝本次输入（fail-closed）。`,
            foreground_window: fg || null,
            frame_generation: getFrameGeneration(),
          };
        }
        if (fg.pid !== expectedPid) {
          return {
            ok: false,
            errorCode: "foreground_window_changed",
            error: `当前前台窗口已切换为「${fg.app_name || fg.pid}」（期望 PID ${expectedPid}），已取消本次输入以防误操作。`,
            foreground_window: fg,
            frame_generation: getFrameGeneration(),
          };
        }
      }
    }

    return { ok: true, status: st };
  }

  async function cancelActiveInput(taskId = "", reason = "cancelled") {
    const tid = String(taskId || "").trim();
    if (tid) {
      rememberCancelledTaskId(tid);
      // Only cancel & bump frame_generation when tid matches the currently active input task;
      // unrelated or pre-arrival task cancellations MUST NOT destroy valid screenshot generations.
      if (!activeInputTask || activeInputTask.taskId !== tid) {
        return {
          ok: true,
          matched: false,
          recorded_pre_cancel: true,
          reason,
          frame_generation: getFrameGeneration(),
          released_inputs: [],
        };
      }
      activeInputTask.cancelled = true;
      activeInputTask.cancelReason = reason;
    } else {
      // Global cancel (WS disconnect / lock-screen / emergency stop): invalidate any task awaiting safety gates!
      globalCancelEpoch += 1;
      if (activeInputTask) {
        activeInputTask.cancelled = true;
        activeInputTask.cancelReason = reason;
      }
    }

    bumpFrameGeneration(reason);
    hideAiCursor();
    let releaseRes = { releasedInputs: [] };
    try {
      if (typeof backend?.cancelActive === "function") {
        releaseRes = await backend.cancelActive(reason);
      } else if (typeof backend?.emergencyRelease === "function") {
        releaseRes = await backend.emergencyRelease(reason);
      }
    } catch (_e) {
      /* ignore */
    }
    broadcastState();
    return {
      ok: true,
      matched: true,
      reason,
      cancel_signaled: releaseRes?.cancelSignaled !== false,
      release_deferred: Boolean(releaseRes?.releaseDeferred),
      frame_generation: getFrameGeneration(),
      released_inputs: Array.isArray(releaseRes?.releasedInputs) ? releaseRes.releasedInputs : [],
    };
  }

  function normalizeNativeOutcome(res, command, targetDisplay) {
    if (!res || typeof res !== "object") {
      return { ok: false, errorCode: "backend_error", error: "Empty computer-use backend result" };
    }
    if (res.ok) {
      return {
        ...res,
        frame_generation: getFrameGeneration(),
      };
    }
    const code = res.errorCode || res.error_code || "backend_error";
    if (code === "interrupted_by_user") {
      bumpFrameGeneration("interrupted_by_user");
      hideAiCursor();
      recordActivity("user_preempted", {}, targetDisplay, {
        phase: "interrupted",
        released_inputs: res.releasedInputs || [],
      });
      broadcastState();
    } else if (code === "input_listener_unavailable") {
      bumpFrameGeneration("listener_fault");
      hideAiCursor();
      recordActivity("listener_fault", {}, targetDisplay, {
        phase: "fault",
        released_inputs: res.releasedInputs || [],
      });
      broadcastState();
    }
    return {
      ok: false,
      errorCode: code,
      error: res.error || `${command} failed`,
      frame_generation: getFrameGeneration(),
      ...(res.retryAfterMs != null ? { retry_after_ms: res.retryAfterMs } : {}),
      ...(res.preemptKind ? { preempt_kind: res.preemptKind } : {}),
      ...(Array.isArray(res.releasedInputs) ? { released_inputs: res.releasedInputs } : {}),
      ...(res.releaseIncomplete ? { release_incomplete: true } : {}),
      ...(typeof res.dispatched === "boolean" ? { dispatched: res.dispatched } : {}),
      ...(typeof res.side_effect_possible === "boolean" ? { side_effect_possible: res.side_effect_possible } : {}),
      ...(typeof res.retry_safe === "boolean" ? { retry_safe: res.retry_safe } : {}),
      ...(res.outcome_state != null ? { outcome_state: res.outcome_state } : {}),
      ...(res.changed !== undefined ? { changed: res.changed } : {}),
      ...(res.actual_checked !== undefined ? { actual_checked: res.actual_checked } : {}),
      ...(res.expected_checked !== undefined ? { expected_checked: res.expected_checked } : {}),
      ...(res.target_checked !== undefined ? { target_checked: res.target_checked } : {}),
      ...(res.dispatch_error_code ? { dispatch_error_code: res.dispatch_error_code } : {}),
      ...(res.matched_target ? { matched_target: res.matched_target } : {}),
      ...(res.foreground_changed !== undefined ? { foreground_changed: res.foreground_changed } : {}),
      ...(res.foreground_window_before !== undefined ? { foreground_window_before: res.foreground_window_before } : {}),
      ...(res.foreground_window_after !== undefined ? { foreground_window_after: res.foreground_window_after } : {}),
    };
  }

  async function runGuardedInput(command, args, targetDisplay, taskId, execFn) {
    const tid = String(taskId || "").trim();

    // Check pre-arrival cancellation before acquiring lock
    if (tid && cancelledTaskIds.has(tid)) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "Desktop control task was cancelled prior to execution.",
        frame_generation: getFrameGeneration(),
      };
    }

    // Acquire single-flight lock SYNCHRONOUSLY before any await to prevent concurrent /exec race
    if (activeInputTask) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: `桌面控制正在执行「${activeInputTask.command}」，请等待完成后再发起下一步操作。`,
        frame_generation: getFrameGeneration(),
      };
    }

    // Block all subsequent mouse/keyboard/checkbox actions BEFORE HUD, AI cursor, or backend invocation
    // while a previously timed-out direct UI operation has not yet drained/settled (B1).
    if (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "前序桌面控件操作尚未排空完成，已拒绝新的桌面控制操作。",
        frame_generation: getFrameGeneration(),
      };
    }

    const myTask = { taskId: tid, command, startedAt: now(), cancelled: false, cancelReason: "" };
    const startGlobalCancelEpoch = globalCancelEpoch;
    activeInputTask = myTask;
    broadcastState();
    try {
      const gate = await requireInputSafetyGates(args);
      if (!gate.ok) {
        if (gate.errorCode === "stale_frame_generation") {
          if (!readEnabledSetting()) {
            return {
              ok: false,
              errorCode: "computer_use_not_enabled",
              error: "目标桌面端已在等待安全门禁期间关闭「桌面控制（Computer Use）」开关，已拦截本次输入。",
              frame_generation: getFrameGeneration(),
            };
          }
          if (myTask.cancelled || globalCancelEpoch !== startGlobalCancelEpoch || (tid && cancelledTaskIds.has(tid))) {
            const cancelCode = myTask.cancelReason === "session_locked" ? "session_locked" : "cancelled";
            return {
              ok: false,
              errorCode: cancelCode,
              error: `Desktop control task was aborted (${myTask.cancelReason || "cancelled"}) while awaiting safety gates.`,
              frame_generation: getFrameGeneration(),
            };
          }
        }
        return gate;
      }

      // Re-check enabled state & global/per-task cancellation that may have arrived while awaiting safety gates (P0-A)
      if (!readEnabledSetting()) {
        return {
          ok: false,
          errorCode: "computer_use_not_enabled",
          error: "目标桌面端已在等待安全门禁期间关闭「桌面控制（Computer Use）」开关，已拦截本次输入。",
          frame_generation: getFrameGeneration(),
        };
      }
      if (myTask.cancelled || globalCancelEpoch !== startGlobalCancelEpoch || (tid && cancelledTaskIds.has(tid))) {
        const cancelCode = myTask.cancelReason === "session_locked" ? "session_locked" : "cancelled";
        return {
          ok: false,
          errorCode: cancelCode,
          error: `Desktop control task was aborted (${myTask.cancelReason || "cancelled"}) while awaiting safety gates.`,
          frame_generation: getFrameGeneration(),
        };
      }

      const raw = await execFn();
      const normalized = normalizeNativeOutcome(raw, command, targetDisplay);
      if (normalized.ok && typeof backend?.getForegroundWindow === "function") {
        try {
          const fg = await backend.getForegroundWindow();
          if (fg) normalized.foreground_window = fg;
        } catch (_e) {
          /* ignore */
        }
      }
      return normalized;
    } finally {
      if (activeInputTask === myTask) {
        activeInputTask = null;
      }
      broadcastState();
    }
  }

  async function execCommand(command, rawArgs = {}, meta = {}) {
    const cmd = String(command || "").trim();
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const taskId = meta?.taskId || args.task_id || "";

    if (!supported) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }

    // Read-only status & display geometry (never captures pixels or injects input)
    if (cmd === "screen_info") {
      return getStateSnapshot();
    }

    const auth = requireAuthorized();
    if (!auth.ok) {
      return auth;
    }

    if (cmd === "screenshot") {
      const dispRes = resolveDisplay(screen, args.display_id);
      if (!dispRes.ok) return dispRes;
      // Hide BOTH AI cursor overlay and top HUD, and wait one compositor frame so neither pollutes pixels
      const hadOverlayVisible = Boolean(
        (cursorWindow && !cursorWindow.isDestroyed?.()) ||
        (hudWindow && !hudWindow.isDestroyed?.()),
      );
      hideAiCursor();
      hideHud();
      if (hadOverlayVisible && screenshotComposeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, screenshotComposeDelayMs));
      }
      // Sample frame_generation & topology BEFORE capturing pixels so mid-capture preemption/topology change
      // never stamps stale pixels with a newer generation!
      getBackendStatus();
      const { topologyHash } = refreshTopologyFence();
      const capturedFrameGeneration = getFrameGeneration();
      const cap = await backend.captureDisplay(dispRes.display);
      if (!cap?.ok) return cap;
      recordActivity("screenshot", args, dispRes.display);
      const fg = typeof backend?.getForegroundWindow === "function"
        ? await backend.getForegroundWindow()
        : (getBackendStatus()?.foregroundWindow || null);
      return {
        ...cap,
        frame_generation: capturedFrameGeneration,
        display_topology_hash: topologyHash,
        foreground_window: fg || null,
      };
    }

    if (cmd === "mouse_move") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      return runGuardedInput("mouse_move", args, pt.display, taskId, async () => {
        showAiCursor(pt.display, { x: pt.localX, y: pt.localY, badge: "AI" });
        recordActivity("mouse_move", args, pt.display);
        const res = await backend.moveMouse(pt);
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          coordinate_space: "display_logical",
        };
      });
    }

    if (cmd === "mouse_click") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const btn = normalizeButton(args.button);
      if (!btn.ok) return btn;
      const cnt = normalizeClickCount(args.click_count);
      if (!cnt.ok) return cnt;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_click", args, pt.display, taskId, async () => {
        showAiCursor(pt.display, {
          x: pt.localX,
          y: pt.localY,
          badge: cnt.clickCount === 2 ? "AI 双击" : btn.button === "right" ? "AI 右键" : "AI 点击",
          ripple: true,
        });
        recordActivity("mouse_click", { ...args, button: btn.button, click_count: cnt.clickCount }, pt.display);
        const res = await backend.clickMouse(pt, {
          buttonIndex: btn.buttonIndex,
          clickCount: cnt.clickCount,
          modifierMask: mods.mask,
          restoreCursor,
        });
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          button: btn.button,
          click_count: cnt.clickCount,
          modifiers: mods.modifiers,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      });
    }

    if (cmd === "mouse_drag") {
      const fromPt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.from_x,
        y: args.from_y,
        platform,
      });
      if (!fromPt.ok) return fromPt;
      const toPt = resolveDisplayPoint({
        screenApi: screen,
        displayId: fromPt.display.display_id,
        x: args.to_x,
        y: args.to_y,
        platform,
      });
      if (!toPt.ok) return toPt;
      const btn = normalizeButton(args.button);
      if (!btn.ok) return btn;
      const dur = normalizeDragDuration(args.duration_ms);
      if (!dur.ok) return dur;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_drag", args, fromPt.display, taskId, async () => {
        // Show AI drag path from start -> target
        showAiCursor(fromPt.display, {
          x: fromPt.localX,
          y: fromPt.localY,
          badge: "AI 拖拽",
          drag: { fromX: fromPt.localX, fromY: fromPt.localY },
        });
        recordActivity("mouse_drag", args, fromPt.display);
        if (typeof backend?.dragMouse !== "function") {
          return {
            ok: false,
            errorCode: "unsupported_operation",
            error: "Current computer-use backend does not implement dragMouse.",
          };
        }
        const res = await backend.dragMouse(fromPt, toPt, {
          buttonIndex: btn.buttonIndex,
          durationMs: dur.durationMs,
          modifierMask: mods.mask,
          restoreCursor,
        });
        if (!res?.ok) return res;
        showAiCursor(fromPt.display, {
          x: toPt.localX,
          y: toPt.localY,
          badge: "AI 拖拽",
          drag: { fromX: fromPt.localX, fromY: fromPt.localY },
        });
        return {
          ok: true,
          display_id: fromPt.display.display_id,
          from_x: fromPt.localX,
          from_y: fromPt.localY,
          to_x: toPt.localX,
          to_y: toPt.localY,
          button: btn.button,
          duration_ms: dur.durationMs,
          modifiers: mods.modifiers,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      });
    }

    if (cmd === "mouse_scroll") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const deltas = normalizeScrollDeltas(args.delta_x, args.delta_y);
      if (!deltas.ok) return deltas;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_scroll", args, pt.display, taskId, async () => {
        showAiCursor(pt.display, { x: pt.localX, y: pt.localY, badge: "AI 滚动" });
        recordActivity("mouse_scroll", args, pt.display);
        const res = await backend.scrollMouse(pt, {
          deltaX: deltas.deltaX,
          deltaY: deltas.deltaY,
          restoreCursor,
        });
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          delta_x: deltas.deltaX,
          delta_y: deltas.deltaY,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      });
    }

    if (cmd === "type") {
      const textRes = normalizeTypeText(args.text);
      if (!textRes.ok) return textRes;
      const primary = resolveDisplay(screen, null);
      const disp = primary.ok ? primary.display : null;
      return runGuardedInput("type", args, disp, taskId, async () => {
        recordActivity("type", args, disp);
        const res = await backend.typeText(textRes.text);
        if (!res?.ok) return res;
        return {
          ok: true,
          char_count: textRes.text.length,
        };
      });
    }

    if (cmd === "press_key") {
      const keyRes = resolveKeyCode(args.key, platform);
      if (!keyRes.ok) return keyRes;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const primary = resolveDisplay(screen, null);
      const disp = primary.ok ? primary.display : null;
      return runGuardedInput("press_key", args, disp, taskId, async () => {
        recordActivity("press_key", { key: keyRes.key, modifiers: mods.modifiers }, disp);
        const res = await backend.pressKey({ keyCode: keyRes.keyCode, modifierMask: mods.mask });
        if (!res?.ok) return res;
        return {
          ok: true,
          key: keyRes.key,
          modifiers: mods.modifiers,
        };
      });
    }

    return {
      ok: false,
      errorCode: "unknown_command",
      error: `Unknown computer-use command: ${cmd}`,
    };
  }

  function normalizeDirectCheckboxBackendResult(raw, parsed) {
    // Strict fail-closed invariant (P0-1): NEVER infer dispatched=false from an error code whitelist.
    // Only an explicit boolean raw.dispatched === false proves pre-dispatch rejection; anything else
    // (dropped reply, daemon crash/stop, napi_cancelled, timeout, exception) MUST be treated as outcome_unknown.
    if (!raw || typeof raw !== "object" || typeof raw.dispatched !== "boolean") {
      return {
        ok: false,
        errorCode: "outcome_unknown",
        error: raw?.error || "Direct checkbox operation ended without verifiable pre-dispatch proof; outcome is unknown and must not be retried blindly.",
        dispatched: true,
        changed: null,
        actual_checked: null,
        expected_checked: parsed.expected_checked,
        target_checked: parsed.target_checked,
        outcome_state: "unknown",
        side_effect_possible: true,
        retry_safe: false,
      };
    }

    const code = raw.errorCode || raw.error_code || "";
    const dispatched = raw.dispatched;
    const actualChecked = typeof raw.actualChecked === "boolean"
      ? raw.actualChecked
      : (typeof raw.actual_checked === "boolean" ? raw.actual_checked : null);
    const alreadyAtTarget = Boolean(raw.alreadyInTargetState || raw.already_in_target_state);
    const sideEffectPossible = dispatched ? true : Boolean(raw.sideEffectPossible ?? raw.side_effect_possible ?? false);
    const retrySafe = dispatched ? false : Boolean(raw.retrySafe ?? raw.retry_safe ?? true);
    const matchedTarget = raw.matchedTarget || raw.matched_target || null;
    const dispatchErrorCode = raw.dispatchErrorCode || raw.dispatch_error_code || null;

    if (raw.ok) {
      if (!dispatched && alreadyAtTarget) {
        return {
          ok: true,
          dispatched: false,
          changed: false,
          already_in_target_state: true,
          actual_checked: actualChecked !== null ? actualChecked : parsed.target_checked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "already_in_target_state",
          side_effect_possible: false,
          retry_safe: true,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
        };
      }
      if (!dispatched) {
        return {
          ok: false,
          errorCode: "outcome_unknown",
          error: "Direct checkbox backend returned ok=true with dispatched=false without already_in_target_state proof.",
          dispatched: true,
          changed: null,
          actual_checked: actualChecked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "unknown",
          side_effect_possible: true,
          retry_safe: false,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
        };
      }
      // Enforce strict post-dispatch readback confirmation: never claim ok without verified target state.
      if (actualChecked !== parsed.target_checked) {
        return {
          ok: false,
          errorCode: actualChecked === null ? "outcome_unknown" : "post_state_mismatch",
          error: actualChecked === null
            ? "Checkbox action was dispatched but post-state could not be confirmed; state is unknown and must not be retried blindly."
            : `Checkbox action was dispatched but readback state (${actualChecked}) did not match target_checked (${parsed.target_checked}).`,
          dispatched: true,
          changed: actualChecked === null ? null : actualChecked !== parsed.expected_checked,
          actual_checked: actualChecked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: actualChecked === null ? "unknown" : "post_state_mismatch",
          side_effect_possible: true,
          retry_safe: false,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
        };
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        already_in_target_state: false,
        actual_checked: actualChecked,
        expected_checked: parsed.expected_checked,
        target_checked: parsed.target_checked,
        outcome_state: raw.outcomeState || raw.outcome_state || "verified",
        side_effect_possible: true,
        retry_safe: false,
        ...(matchedTarget ? { matched_target: matchedTarget } : {}),
      };
    }

    const normalizedCode = code || (dispatched ? "outcome_unknown" : "backend_error");
    const outcomeState = raw.outcomeState || raw.outcome_state || (dispatched ? "unknown" : "rejected_before_dispatch");
    const changed = raw.changed !== undefined
      ? raw.changed
      : (dispatched ? (actualChecked === null ? null : actualChecked !== parsed.expected_checked) : false);

    return {
      ok: false,
      errorCode: normalizedCode,
      error: raw.error || "Direct checkbox state operation failed.",
      dispatched,
      changed,
      actual_checked: actualChecked,
      expected_checked: parsed.expected_checked,
      target_checked: parsed.target_checked,
      outcome_state: outcomeState,
      side_effect_possible: sideEffectPossible,
      retry_safe: retrySafe,
      ...(dispatchErrorCode ? { dispatch_error_code: dispatchErrorCode } : {}),
      ...(matchedTarget ? { matched_target: matchedTarget } : {}),
      ...(raw.retryAfterMs != null ? { retryAfterMs: raw.retryAfterMs } : {}),
      ...(raw.preemptKind ? { preemptKind: raw.preemptKind } : {}),
    };
  }

  async function sampleForegroundWindowBestEffort() {
    try {
      if (typeof backend?.getForegroundWindow === "function") {
        return (await backend.getForegroundWindow()) || null;
      }
      return getBackendStatus()?.foregroundWindow || null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Internal default-OFF experimental vertical slice: set a pinned standard checkbox to an explicit boolean state
   * via public platform accessibility APIs (macOS AX / Windows UIA), without system mouse/keyboard input or fallback.
   * Never exposed via public HTTP /exec or IPC.
   */
  async function experimentalSetCheckboxState(rawArgs = {}, meta = {}) {
    if (!experimentalDirectUiEnabled) {
      return {
        ok: false,
        errorCode: "experimental_direct_ui_disabled",
        error: "Experimental direct UI operations are disabled by default.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    const auth = requireAuthorized();
    if (!auth.ok) {
      return {
        ...auth,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    if (typeof backend?.setCheckboxState !== "function") {
      return {
        ok: false,
        errorCode: "unsupported_operation",
        error: "Current computer-use backend does not implement direct checkbox state setting.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    const parsed = normalizeSetCheckboxArgs(rawArgs);
    if (!parsed.ok) {
      return {
        ...parsed,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    if (platform === "darwin" && !parsed.target.window_title && !parsed.target.window_identifier) {
      return {
        ok: false,
        errorCode: "missing_target_identity",
        error: "macOS public AX requires target.window_title or target.window_identifier to pin the target window.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    const primary = resolveDisplay(screen, null);
    const disp = primary.ok ? primary.display : null;
    const taskId = meta?.taskId || rawArgs?.task_id || "";
    const gateArgs = {
      expected_frame_generation: parsed.expected_frame_generation,
      expected_foreground_pid: parsed.expected_foreground_pid,
    };

    const startToggleGen = toggleGen;
    const startGlobalCancelEpoch = globalCancelEpoch;
    const result = await runGuardedInput("experimental_set_checkbox", gateArgs, disp, taskId, async () => {
      const fgBefore = await sampleForegroundWindowBestEffort();
      const shouldAbort = () => (
        destroyed ||
        !readEnabledSetting() ||
        toggleGen !== startToggleGen ||
        globalCancelEpoch !== startGlobalCancelEpoch ||
        Boolean(activeInputTask && activeInputTask.cancelled) ||
        Boolean(taskId && cancelledTaskIds.has(String(taskId).trim()))
      );
      // Re-check enabled/cancel state right before showing HUD & entering native call (P1-3 & S3B/S3C)
      if (shouldAbort()) {
        hideHud();
        const code = !readEnabledSetting() ? "computer_use_not_enabled" : "cancelled";
        return {
          ok: false,
          errorCode: code,
          error: !readEnabledSetting()
            ? "目标桌面端已关闭「桌面控制（Computer Use）」开关，已拦截本次复选框操作。"
            : "复选框操作在进入平台执行前已被取消。",
          dispatched: false,
          changed: false,
          actual_checked: null,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "rejected_before_dispatch",
          side_effect_possible: false,
          retry_safe: true,
          foreground_window_before: fgBefore,
          foreground_window_after: fgBefore,
          foreground_changed: false,
        };
      }

      recordActivity("experimental_set_checkbox", parsed, disp);
      let raw;
      try {
        raw = await backend.setCheckboxState({
          ...parsed.target,
          expectedForegroundPid: parsed.expected_foreground_pid,
          expectedChecked: parsed.expected_checked,
          targetChecked: parsed.target_checked,
          timeoutMs: parsed.timeout_ms,
          shouldAbort,
        });
      } catch (error) {
        raw = {
          ok: false,
          errorCode: "outcome_unknown",
          error: error?.message || String(error),
          dispatched: true,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
        };
      }
      const normalized = normalizeDirectCheckboxBackendResult(raw, parsed);
      const fgAfter = await sampleForegroundWindowBestEffort();
      const beforePid = Number.isInteger(fgBefore?.pid) && fgBefore.pid > 0 ? fgBefore.pid : null;
      const afterPid = Number.isInteger(fgAfter?.pid) && fgAfter.pid > 0 ? fgAfter.pid : null;
      normalized.foreground_window_before = fgBefore;
      normalized.foreground_window_after = fgAfter;
      normalized.foreground_changed = (beforePid !== null && afterPid !== null) ? (beforePid !== afterPid) : null;

      if (normalized.dispatched) {
        // Any dispatched UI operation may have mutated UI state; advance frame generation so callers re-observe.
        bumpFrameGeneration("experimental_set_checkbox_dispatched");
        if (!readEnabledSetting()) {
          hideHud();
        } else if (!normalized.ok) {
          recordActivity("experimental_set_checkbox_uncertain", parsed, disp, {
            phase: "uncertain",
            errorCode: normalized.errorCode,
          });
        }
      } else {
        // Pre-dispatch no-op / rejection must not leave an active "setting checkbox" HUD lingering on screen.
        hideHud();
      }
      return normalized;
    });

    if (result && typeof result === "object" && result.dispatched === undefined) {
      return {
        ...result,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }
    return result;
  }

  function verifyBridgeToken(req, token) {
    const providedToken = String(req.headers["x-flops-computer-use-token"] || "");
    if (!providedToken || providedToken.length !== token.length) {
      return false;
    }
    try {
      return crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(token));
    } catch (_e) {
      return false;
    }
  }

  function startBridgeServer() {
    if (!supported) {
      return Promise.resolve(null);
    }
    if (bridgeServer && bridgeInfo) {
      return Promise.resolve(bridgeInfo);
    }

    const token = crypto.randomBytes(32).toString("hex");
    bridgeServer = http.createServer((req, res) => {
      const send = (status, body) => {
        if (res.writableEnded) return;
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && req.url === "/health") {
        // Lightweight health response: avoid redundant blocking subprocess spawns when disabled
        const enabled = readEnabledSetting();
        if (!enabled) {
          return send(200, {
            ok: true,
            supported,
            platform,
            enabled: false,
            ready: false,
            control_state: "disabled",
            listener_healthy: false,
          });
        }
        const snap = getStateSnapshot();
        return send(200, {
          ok: true,
          supported: snap.supported,
          platform: snap.platform,
          enabled: snap.enabled,
          ready: snap.ready,
          control_state: snap.control_state,
          listener_healthy: snap.listener_healthy,
        });
      }

      if (req.method !== "POST" || (req.url !== "/exec" && req.url !== "/cancel")) {
        return send(404, { ok: false, error: "not found" });
      }

      if (!verifyBridgeToken(req, token)) {
        return send(403, { ok: false, error: "forbidden" });
      }

      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) req.destroy();
      });
      req.on("end", async () => {
        let payload;
        try {
          payload = JSON.parse(raw || "{}");
        } catch (_e) {
          return send(400, { ok: false, error: "invalid json" });
        }

        if (req.url === "/cancel") {
          try {
            const result = await cancelActiveInput(payload.task_id || "", payload.reason || "cancelled");
            return send(200, { ok: true, result });
          } catch (error) {
            return send(200, { ok: false, error: error?.message || String(error) });
          }
        }

        // If client disconnects mid-flight during a drag/type command, immediately abort and release held keys!
        const reqTaskId = String(payload.task_id || "");
        const onPrematureClose = () => {
          if (!res.writableEnded && activeInputTask && (!reqTaskId || activeInputTask.taskId === reqTaskId)) {
            void cancelActiveInput(reqTaskId, "connection_closed");
          }
        };
        res.on("close", onPrematureClose);

        try {
          const result = await execCommand(payload.command, payload.args || {}, { taskId: reqTaskId });
          res.removeListener("close", onPrematureClose);
          return send(200, { ok: true, result });
        } catch (error) {
          res.removeListener("close", onPrematureClose);
          return send(200, { ok: false, error: error?.message || String(error) });
        }
      });
    });

    return new Promise((resolve) => {
      let settled = false;
      const finish = (info) => {
        if (settled) return;
        settled = true;
        resolve(info);
      };
      bridgeServer.on("error", (err) => {
        console.error(`[computer-use-bridge] server error: ${err && err.message}`);
        finish(null);
      });
      bridgeServer.listen(0, "127.0.0.1", () => {
        const addr = bridgeServer.address();
        const url = `http://127.0.0.1:${addr.port}`;
        bridgeInfo = { url, token };
        process.env.FLOPS_COMPUTER_USE_BRIDGE_URL = url;
        process.env.FLOPS_COMPUTER_USE_BRIDGE_TOKEN = token;
        console.log(`[computer-use-bridge] listening on ${url}`);
        // Auto-start physical input monitor when persisted setting is already enabled on launch/restart
        if (readEnabledSetting() && typeof backend?.startMonitor === "function") {
          void Promise.resolve(backend.startMonitor({ explicitReset: true }))
            .catch(() => {})
            .finally(() => {
              if (!destroyed) broadcastState();
            });
        }
        finish(bridgeInfo);
      });
    });
  }

  function stopBridgeServer() {
    try {
      if (bridgeServer) bridgeServer.close();
    } catch (_e) {
      /* ignore */
    }
    bridgeServer = null;
    bridgeInfo = null;
  }

  function registerIpcHandlers(ipcMain, { trustedAppPage = () => true } = {}) {
    ipcMain.handle("computer-use:get-state", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:set-enabled", (event, payload) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(Boolean(payload?.enabled));
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:emergency-stop", (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return getStateSnapshot();
    });

    ipcMain.handle("computer-use:hud:emergency-stop", (event) => {
      const isHudSender = Boolean(hudWindow && !hudWindow.isDestroyed?.() && event?.sender === hudWindow.webContents);
      if (!isHudSender) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return { ok: true, enabled: false };
    });
  }

  function destroy() {
    destroyed = true;
    unbindScreenListeners();
    unbindPowerListeners();
    clearHudTimer();
    clearCursorTimer();
    // Delegate ordered emergencyRelease -> stopMonitor to backend.destroy() so daemon is not killed before releasing keys
    try {
      backend?.destroy?.();
    } catch (_e) {
      /* ignore */
    }
    if (cursorWindow && !cursorWindow.isDestroyed?.()) {
      try {
        cursorWindow.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    cursorWindow = null;
    if (hudWindow && !hudWindow.isDestroyed?.()) {
      try {
        hudWindow.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    hudWindow = null;
    stopBridgeServer();
  }

  return {
    getBridgeInfo: () => bridgeInfo,
    getFrameGeneration,
    startBridgeServer,
    stopBridgeServer,
    getStateSnapshot,
    setEnabled: writeEnabledSetting,
    cancelActiveInput,
    execCommand,
    experimentalSetCheckboxState,
    registerIpcHandlers,
    destroy,
  };
}

module.exports = {
  createComputerUseController,
};
