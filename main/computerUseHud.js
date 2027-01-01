"use strict";

const path = require("node:path");

const DEFAULT_HUD_AUTO_HIDE_MS = 2200;
const DEFAULT_PREEMPT_STOP_GRACE_MS = 2200;
const STOP_DOCK_WIDTH = 92;
const STOP_DOCK_HEIGHT = 30;
const STOP_DOCK_MARGIN_X = 8;
const STOP_DOCK_MARGIN_Y = 8;
const ACTION_TAG_GAP_X = 8;
const ACTION_TAG_MAX_WIDTH = 280;
const CONCURRENT_ACTION_TAG_MAX_WIDTH = 520;
const BOUNDS_DRIFT_TOLERANCE_PX = 2;

function normalizeScaleFactor(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

function computeBorderBounds(targetDisplay) {
  const originX = Number.isFinite(Number(targetDisplay?.origin_x)) ? Math.round(Number(targetDisplay.origin_x)) : 0;
  const originY = Number.isFinite(Number(targetDisplay?.origin_y)) ? Math.round(Number(targetDisplay.origin_y)) : 0;
  const width = Number.isFinite(Number(targetDisplay?.logical_width))
    ? Math.max(100, Math.round(Number(targetDisplay.logical_width)))
    : Math.max(100, Math.round(Number(targetDisplay?.work_area?.width) || 1280));
  const height = Number.isFinite(Number(targetDisplay?.logical_height))
    ? Math.max(100, Math.round(Number(targetDisplay.logical_height)))
    : Math.max(100, Math.round(Number(targetDisplay?.work_area?.height) || 800));
  return { x: originX, y: originY, width, height };
}

function computeStopDockBounds(targetDisplay) {
  const workArea = targetDisplay?.work_area || {
    x: Number.isFinite(Number(targetDisplay?.origin_x)) ? Number(targetDisplay.origin_x) : 0,
    y: Number.isFinite(Number(targetDisplay?.origin_y)) ? Number(targetDisplay.origin_y) : 0,
    width: Number.isFinite(Number(targetDisplay?.logical_width)) ? Number(targetDisplay.logical_width) : 1280,
    height: Number.isFinite(Number(targetDisplay?.logical_height)) ? Number(targetDisplay.logical_height) : 800,
  };
  const waX = Math.round(Number(workArea.x) || 0);
  const waY = Math.round(Number(workArea.y) || 0);
  const waW = Math.max(100, Math.round(Number(workArea.width) || 1280));
  const waH = Math.max(40, Math.round(Number(workArea.height) || 800));
  const width = Math.min(STOP_DOCK_WIDTH, Math.max(72, waW - STOP_DOCK_MARGIN_X * 2));
  const height = Math.min(STOP_DOCK_HEIGHT, Math.max(26, waH - STOP_DOCK_MARGIN_Y * 2));
  const x = Math.min(waX + waW - width, Math.max(waX, waX + STOP_DOCK_MARGIN_X));
  const y = Math.min(waY + waH - height, Math.max(waY, waY + waH - height - STOP_DOCK_MARGIN_Y));
  return { x, y, width, height };
}

function computeBorderDockOffset(borderBounds, stopBounds, options = {}) {
  const rawLeft = (stopBounds.x - borderBounds.x) + stopBounds.width + ACTION_TAG_GAP_X;
  const left = Math.min(Math.max(0, borderBounds.width - 120), Math.max(0, rawLeft));
  const rawBottom = (borderBounds.y + borderBounds.height) - (stopBounds.y + stopBounds.height);
  const bottom = Math.min(Math.max(0, borderBounds.height - stopBounds.height), Math.max(0, rawBottom));
  const availRight = Math.max(80, borderBounds.width - left - 16);
  const cap = Number(options?.activeCount) > 1 ? CONCURRENT_ACTION_TAG_MAX_WIDTH : ACTION_TAG_MAX_WIDTH;
  const maxWidth = Math.min(cap, availRight);
  return { left, bottom, height: stopBounds.height, maxWidth };
}

function makeBoundsKey(prefix, displayId, bounds, scaleFactor) {
  return `${prefix}:${displayId || "primary"}:${bounds.x},${bounds.y},${bounds.width},${bounds.height},${normalizeScaleFactor(scaleFactor)}`;
}

function boundsExceedTolerance(actual, target, tolerance = BOUNDS_DRIFT_TOLERANCE_PX) {
  if (!actual || typeof actual !== "object") return false;
  const ax = Number(actual.x);
  const ay = Number(actual.y);
  const aw = Number(actual.width);
  const ah = Number(actual.height);
  if (!Number.isFinite(ax) || !Number.isFinite(ay) || !Number.isFinite(aw) || !Number.isFinite(ah)) {
    return false;
  }
  return (
    Math.abs(ax - target.x) > tolerance ||
    Math.abs(ay - target.y) > tolerance ||
    Math.abs(aw - target.width) > tolerance ||
    Math.abs(ah - target.height) > tolerance
  );
}

function extractNativeWindowId(win) {
  if (!win || win.isDestroyed?.() || typeof win.getNativeWindowHandle !== "function") return 0;
  try {
    const buf = win.getNativeWindowHandle();
    if (!Buffer.isBuffer(buf) || buf.length < 4) return 0;
    if (buf.length >= 8) {
      const v = Number(buf.readBigUInt64LE(0));
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    }
    const v = buf.readUInt32LE(0);
    return Number.isSafeInteger(v) && v > 0 ? v : 0;
  } catch (_e) {
    return 0;
  }
}

function createComputerUseHud(deps = {}) {
  const {
    BrowserWindow,
    platform = process.platform,
    appRoot = path.resolve(__dirname, ".."),
    isEnabled = () => false,
    isDestroyed = () => false,
    isDark = () => false,
    registerMotionWebContents = null,
    isActionInFlight = () => false,
    isScopedDirectUiActive = () => false,
    hasVisualHold = () => false,
    onClickThroughOverlayWindowsChanged = null,
    hudAutoHideMs = DEFAULT_HUD_AUTO_HIDE_MS,
    preemptStopGraceMs = DEFAULT_PREEMPT_STOP_GRACE_MS,
  } = deps;

  let borderWindow = null;
  let borderBoundsKey = "";
  let borderScaleFactor = null;
  let borderContentLoaded = false;
  let borderClickThroughOk = false;

  let stopWindow = null;
  let stopBoundsKey = "";
  let stopScaleFactor = null;
  let stopContentLoaded = false;
  let activeDisplayId = null;
  const stopLoadWaiters = new Set();

  let hudMode = "hidden"; // "hidden" | "active" | "preempt_grace"
  let activeBorderMode = "fullscreen"; // "fullscreen" | "stop_only"
  let hudGen = 0;
  let hudActionSeq = 0;
  let activeShowGen = 0;
  let shownActiveGen = 0;
  let deliveredStopGen = 0;
  let deliveredBorderGen = 0;
  let labelCountedGen = 0;

  let hideTimer = null;
  let preemptGraceTimer = null;

  let lastStopPayload = null;
  let lastBorderPayload = null;
  let lastHudCommand = null;

  let hudActualShownSeq = 0;
  let hudLabelDeliveredSeq = 0;
  let hudDeliveredLabel = null;
  let hudDeliveredCommand = null;
  const MAX_DELIVERED_LABEL_HISTORY = 32;
  const deliveredLabelHistory = [];
  const MAX_PENDING_ACTIVE_DELIVERIES = 16;
  const pendingActiveDeliveries = [];
  const activeScopedOps = new Map(); // opId -> { opId, label, command, displayId, targetDisplay }
  let pendingDeliverySeq = 0;
  let showEventDepth = 0;
  let showEventSawSignal = false;

  function formatConcurrentActiveSummary() {
    const entries = [...activeScopedOps.values()];
    if (entries.length === 0) {
      return { label: "", activeLabels: [], activeCount: 0, command: null };
    }
    const activeLabels = entries.map((e) => e.label);
    const command = entries[entries.length - 1].command || null;
    if (entries.length === 1) {
      return {
        label: activeLabels[0],
        activeLabels,
        activeCount: 1,
        command,
      };
    }
    const preview = activeLabels.slice(0, 3).join(" · ");
    const suffix = activeLabels.length > 3 ? ` 等 ${activeLabels.length} 项` : "";
    return {
      label: `并发 ${activeLabels.length} 项：${preview}${suffix}`,
      activeLabels,
      activeCount: activeLabels.length,
      command,
    };
  }

  function recordIpcSentHistory({ label, activeLabels, command }) {
    hudLabelDeliveredSeq += 1;
    hudDeliveredLabel = label;
    hudDeliveredCommand = command || null;
    const normalizedActiveLabels = Array.isArray(activeLabels) && activeLabels.length > 0
      ? activeLabels.slice()
      : (label ? [label] : []);
    deliveredLabelHistory.push(Object.freeze({
      seq: hudLabelDeliveredSeq,
      shown_seq: hudActualShownSeq,
      label: hudDeliveredLabel,
      active_labels: Object.freeze(normalizedActiveLabels),
      active_count: normalizedActiveLabels.length,
      command: hudDeliveredCommand,
      delivery_stage: "ipc_sent",
      renderer_paint_verified: false,
    }));
    while (deliveredLabelHistory.length > MAX_DELIVERED_LABEL_HISTORY) {
      deliveredLabelHistory.shift();
    }
  }

  function clearPendingActiveDeliveries() {
    while (pendingActiveDeliveries.length > 0) {
      const entry = pendingActiveDeliveries.shift();
      if (entry) entry.aborted = true;
    }
  }

  function clearAllScopedTracking() {
    clearPendingActiveDeliveries();
    activeScopedOps.clear();
  }

  function removePendingDelivery(entry) {
    if (!entry) return;
    entry.aborted = true;
    const idx = pendingActiveDeliveries.indexOf(entry);
    if (idx >= 0) pendingActiveDeliveries.splice(idx, 1);
  }

  function removePendingDeliveriesByOpId(opId) {
    if (!opId) return;
    for (let i = pendingActiveDeliveries.length - 1; i >= 0; i -= 1) {
      if (pendingActiveDeliveries[i]?.opId === opId) {
        pendingActiveDeliveries[i].aborted = true;
        pendingActiveDeliveries.splice(i, 1);
      }
    }
  }

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function clearPreemptGraceTimer() {
    if (preemptGraceTimer) {
      clearTimeout(preemptGraceTimer);
      preemptGraceTimer = null;
    }
  }

  function clearAllTimers() {
    clearHideTimer();
    clearPreemptGraceTimer();
  }

  function isWindowAlive(win) {
    return Boolean(win && (typeof win.isDestroyed === "function" ? win.isDestroyed() === false : true));
  }

  function isWindowVisible(win) {
    if (!isWindowAlive(win)) return false;
    if (typeof win.isVisible === "function") return win.isVisible() === true;
    return null;
  }

  function safeHideWindow(win) {
    if (!isWindowAlive(win)) return;
    try {
      win.hide?.();
    } catch (_e) {
      /* ignore */
    }
  }

  function destroyBorderWindow() {
    const win = borderWindow;
    borderWindow = null;
    borderBoundsKey = "";
    borderScaleFactor = null;
    borderContentLoaded = false;
    borderClickThroughOk = false;
    try {
      onClickThroughOverlayWindowsChanged?.();
    } catch (_e) {
      /* ignore */
    }
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  function notifyStopLoadWaiters() {
    for (const fn of [...stopLoadWaiters]) {
      try {
        fn();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  function destroyStopWindow() {
    const win = stopWindow;
    stopWindow = null;
    stopBoundsKey = "";
    stopScaleFactor = null;
    stopContentLoaded = false;
    activeDisplayId = null;
    notifyStopLoadWaiters();
    if (win && !win.isDestroyed?.()) {
      try {
        win.destroy?.();
      } catch (_e) {
        /* ignore */
      }
    }
  }

  /**
   * Fail-closed native click-through enforcement for the fullscreen border window.
   * NEVER allow showing a fullscreen border unless setIgnoreMouseEvents(true) exists and succeeds.
   */
  function enforceBorderClickThrough(win) {
    if (!isWindowAlive(win) || typeof win.setIgnoreMouseEvents !== "function") {
      return false;
    }
    try {
      win.setIgnoreMouseEvents(true);
      return true;
    } catch (_e) {
      return false;
    }
  }

  function configureTopMost(win) {
    try {
      win.setAlwaysOnTop?.(true, "screen-saver");
    } catch (_e) {
      /* ignore */
    }
    try {
      win.setVisibleOnAllWorkspaces?.(
        true,
        platform === "darwin"
          ? { visibleOnFullScreen: true, skipTransformProcessType: true }
          : { visibleOnFullScreen: true },
      );
    } catch (_e) {
      /* ignore */
    }
  }

  /**
   * Apply bounds with mixed-DPI cross-display stabilization:
   * on Windows/Electron moving across different scale factors can rescale on the first setBounds call,
   * so re-apply once when scale factor changes or getBounds() drifts past tolerance.
   */
  function applyBoundsWithDpiStabilization(win, bounds, prevScaleFactor, nextScaleFactor) {
    if (!isWindowAlive(win) || typeof win.setBounds !== "function") {
      return { ok: true, drifted: false };
    }
    try {
      win.setBounds(bounds);
    } catch (_e) {
      return { ok: false, drifted: true };
    }
    const scaleChanged = prevScaleFactor !== null && prevScaleFactor !== nextScaleFactor;
    let drifted = false;
    if (typeof win.getBounds === "function") {
      try {
        drifted = boundsExceedTolerance(win.getBounds(), bounds);
      } catch (_e) {
        drifted = false;
      }
    }
    if (scaleChanged || drifted) {
      try {
        win.setBounds(bounds);
      } catch (_e) {
        return { ok: false, drifted: true };
      }
      if (typeof win.getBounds === "function") {
        try {
          drifted = boundsExceedTolerance(win.getBounds(), bounds);
        } catch (_e) {
          drifted = false;
        }
      } else {
        drifted = false;
      }
    }
    return { ok: true, drifted };
  }

  function deliverActivePayloadsIfReady() {
    if (hudMode !== "active" || isDestroyed() || !isEnabled() || activeShowGen <= 0) {
      clearPendingActiveDeliveries();
      return;
    }

    const borderActive = Boolean(
      isWindowAlive(borderWindow) &&
      borderClickThroughOk &&
      isWindowVisible(borderWindow) !== false,
    );
    const fullShown = shownActiveGen === activeShowGen;

    // Managed concurrent per-op deliveries (used by ensureStopReadyForDisplay):
    // Summarizes all still-active, non-aborted ops onto the existing click-through border text
    // once windows finish loading — never overwriting earlier active ops, never backfilling
    // revoked/aborted ops, and never forging history!
    if (pendingActiveDeliveries.length > 0) {
      const stopCanSend = Boolean(
        isWindowAlive(stopWindow) &&
        isWindowVisible(stopWindow) !== false &&
        stopContentLoaded &&
        stopWindow.webContents &&
        !stopWindow.webContents.isDestroyed?.(),
      );
      const borderCanSend = Boolean(
        borderActive &&
        borderContentLoaded &&
        borderWindow.webContents &&
        !borderWindow.webContents.isDestroyed?.(),
      );

      // First prune any aborted/revoked entries immediately so they are NEVER backfilled or summarized.
      for (let i = pendingActiveDeliveries.length - 1; i >= 0; i -= 1) {
        const entry = pendingActiveDeliveries[i];
        if (!entry || entry.aborted || (typeof entry.shouldAbort === "function" && entry.shouldAbort())) {
          if (entry) {
            entry.aborted = true;
            if (entry.opId) activeScopedOps.delete(entry.opId);
          }
          pendingActiveDeliveries.splice(i, 1);
        }
      }
      if (pendingActiveDeliveries.length === 0) {
        notifyStopLoadWaiters();
        return;
      }

      // If border is healthy & still cold-loading, wait for border did-finish-load before flushing
      // so both stop and border actually receive the active summary cleanly!
      if (!stopCanSend || (borderActive && !borderCanSend)) {
        return;
      }

      const batch = [];
      while (pendingActiveDeliveries.length > 0) {
        const entry = pendingActiveDeliveries.shift();
        if (!entry || entry.aborted || (typeof entry.shouldAbort === "function" && entry.shouldAbort())) {
          if (entry) {
            entry.aborted = true;
            if (entry.opId) activeScopedOps.delete(entry.opId);
          }
          continue;
        }
        batch.push(entry);
      }
      if (batch.length === 0 || hudMode !== "active" || isDestroyed() || !isEnabled()) {
        notifyStopLoadWaiters();
        return;
      }

      const summary = formatConcurrentActiveSummary();
      const latest = batch[batch.length - 1];
      const sendLabel = summary.label || latest.label;
      const sendActiveLabels = summary.activeLabels.length > 0 ? summary.activeLabels : [latest.label];
      const sendActiveCount = summary.activeCount > 0 ? summary.activeCount : 1;
      const sendCommand = summary.command || latest.command || null;
      const dockOffset = latest.targetDisplay
        ? computeBorderDockOffset(
            computeBorderBounds(latest.targetDisplay),
            computeStopDockBounds(latest.targetDisplay),
            { activeCount: sendActiveCount },
          )
        : latest.dockOffset;

      const stopPayload = {
        label: sendLabel,
        dark: latest.dark,
        mode: "compact",
        state: "active",
        command: sendCommand,
        activeCount: sendActiveCount,
        activeLabels: sendActiveLabels,
      };
      const borderPayload = {
        active: true,
        label: sendLabel,
        dark: latest.dark,
        state: "active",
        command: sendCommand,
        dockOffset,
        activeCount: sendActiveCount,
        activeLabels: sendActiveLabels,
      };
      lastStopPayload = stopPayload;
      lastBorderPayload = borderPayload;
      lastHudCommand = sendCommand;

      let stopSentOk = false;
      if (stopWindow.webContents && !stopWindow.webContents.isDestroyed?.()) {
        try {
          stopWindow.webContents.send("computer-use:hud:update", stopPayload);
          stopSentOk = true;
          deliveredStopGen = activeShowGen;
        } catch (_e) {
          stopSentOk = false;
        }
      }

      let borderSentOk = false;
      if (borderCanSend && borderWindow.webContents && !borderWindow.webContents.isDestroyed?.()) {
        try {
          borderWindow.webContents.send("computer-use:border:update", borderPayload);
          borderSentOk = true;
          deliveredBorderGen = activeShowGen;
        } catch (_e) {
          borderSentOk = false;
        }
      }

      const fullDelivered = Boolean(fullShown && stopSentOk && borderSentOk);
      for (const entry of batch) {
        entry.stopDelivered = stopSentOk;
        entry.fullDelivered = fullDelivered;
      }

      // Strict non-relaxed observation: ONLY advance label_delivered_seq & history when BOTH stop AND border
      // actually succeeded in main->renderer IPC send (explicitly tagged ipc_sent, paint unverified).
      if (fullDelivered) {
        labelCountedGen = activeShowGen;
        recordIpcSentHistory({
          label: sendLabel,
          activeLabels: sendActiveLabels,
          command: sendCommand,
        });
      }
      notifyStopLoadWaiters();
      return;
    }

    if (!lastStopPayload) {
      return;
    }

    if (
      isWindowAlive(stopWindow) &&
      stopContentLoaded &&
      deliveredStopGen !== activeShowGen &&
      stopWindow.webContents &&
      !stopWindow.webContents.isDestroyed?.()
    ) {
      try {
        stopWindow.webContents.send("computer-use:hud:update", lastStopPayload);
        deliveredStopGen = activeShowGen;
      } catch (_e) {
        /* ignore */
      }
    }

    if (
      borderActive &&
      borderContentLoaded &&
      deliveredBorderGen !== activeShowGen &&
      lastBorderPayload &&
      borderWindow.webContents &&
      !borderWindow.webContents.isDestroyed?.()
    ) {
      try {
        borderWindow.webContents.send("computer-use:border:update", lastBorderPayload);
        deliveredBorderGen = activeShowGen;
      } catch (_e) {
        /* ignore */
      }
    }

    // Strict non-relaxed observation: NEVER count label delivery unless BOTH the click-through
    // fullscreen border AND the bottom-left stop dock actually showed, finished loading, and received the payload.
    const stopReady = Boolean(
      isWindowAlive(stopWindow) &&
      isWindowVisible(stopWindow) !== false &&
      stopContentLoaded &&
      deliveredStopGen === activeShowGen,
    );
    const borderReady = Boolean(
      borderActive &&
      borderContentLoaded &&
      deliveredBorderGen === activeShowGen,
    );
    if (fullShown && stopReady && borderReady && labelCountedGen !== activeShowGen) {
      labelCountedGen = activeShowGen;
      recordIpcSentHistory({
        label: lastStopPayload.label,
        activeLabels: [lastStopPayload.label],
        command: lastHudCommand,
      });
    }
  }

  function createBorderWindow(borderBounds, nextBorderKey, nextScaleFactor) {
    borderContentLoaded = false;
    borderClickThroughOk = false;
    const win = new BrowserWindow({
      ...borderBounds,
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
      title: "Flops AI 桌面控制边框",
      webPreferences: {
        preload: path.join(appRoot, "bridge", "computerUseBorderPreload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    if (!enforceBorderClickThrough(win)) {
      try {
        win.destroy?.();
      } catch (_e) {
        /* ignore */
      }
      borderWindow = null;
      borderBoundsKey = "";
      borderScaleFactor = null;
      borderClickThroughOk = false;
      return false;
    }

    borderWindow = win;
    borderBoundsKey = nextBorderKey;
    borderScaleFactor = nextScaleFactor;
    borderClickThroughOk = true;
    try { registerMotionWebContents?.(win.webContents); } catch (_e) {}
    configureTopMost(win);
    try {
      onClickThroughOverlayWindowsChanged?.();
    } catch (_e) {
      /* ignore */
    }

    win.on?.("closed", () => {
      if (borderWindow === win) {
        borderWindow = null;
        borderBoundsKey = "";
        borderScaleFactor = null;
        borderContentLoaded = false;
        borderClickThroughOk = false;
        try {
          onClickThroughOverlayWindowsChanged?.();
        } catch (_e) {
          /* ignore */
        }
        deliverActivePayloadsIfReady();
        notifyStopLoadWaiters();
      }
    });

    win.webContents?.once?.("did-finish-load", () => {
      if (borderWindow !== win || !isWindowAlive(win)) return;
      borderContentLoaded = true;
      if (isDestroyed() || !isEnabled() || hudMode !== "active" || !borderClickThroughOk) {
        safeHideWindow(win);
        notifyStopLoadWaiters();
        return;
      }
      deliverActivePayloadsIfReady();
      notifyStopLoadWaiters();
    });

    try {
      win.loadFile?.(path.join(appRoot, "bridge", "computer-use-border.html"));
    } catch (_e) {
      /* ignore */
    }
    return true;
  }

  function ensureBorderWindow(borderBounds, nextBorderKey, nextScaleFactor) {
    if (typeof BrowserWindow !== "function") return false;
    if (!isWindowAlive(borderWindow)) {
      return createBorderWindow(borderBounds, nextBorderKey, nextScaleFactor);
    }

    if (!enforceBorderClickThrough(borderWindow)) {
      destroyBorderWindow();
      return false;
    }
    borderClickThroughOk = true;
    if (borderBoundsKey !== nextBorderKey) {
      const prevScale = borderScaleFactor;
      const moveRes = applyBoundsWithDpiStabilization(borderWindow, borderBounds, prevScale, nextScaleFactor);
      if (!moveRes.ok || moveRes.drifted) {
        // Cross-DPI fullscreen bounds still drifted after stabilization -> recreate cleanly on target display
        destroyBorderWindow();
        return createBorderWindow(borderBounds, nextBorderKey, nextScaleFactor);
      }
      borderBoundsKey = nextBorderKey;
      borderScaleFactor = nextScaleFactor;
      // Re-verify click-through after bounds update (fail-closed)
      if (!enforceBorderClickThrough(borderWindow)) {
        destroyBorderWindow();
        return false;
      }
    }
    return true;
  }

  function ensureStopWindow(stopBounds, nextStopKey, nextScaleFactor) {
    if (typeof BrowserWindow !== "function") return false;
    if (!isWindowAlive(stopWindow)) {
      stopContentLoaded = false;
      const win = new BrowserWindow({
        ...stopBounds,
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
        title: "Flops AI 桌面控制停止",
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseHudPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      stopWindow = win;
      stopBoundsKey = nextStopKey;
      stopScaleFactor = nextScaleFactor;
      try { registerMotionWebContents?.(win.webContents); } catch (_e) {}
      configureTopMost(win);
      try {
        onClickThroughOverlayWindowsChanged?.();
      } catch (_e) {
        /* ignore */
      }

      win.on?.("show", () => {
        if (stopWindow !== win || !isWindowAlive(win)) return;
        if (showEventDepth > 0) {
          showEventSawSignal = true;
        }
      });

      win.on?.("closed", () => {
        if (stopWindow === win) {
          stopWindow = null;
          stopBoundsKey = "";
          stopScaleFactor = null;
          stopContentLoaded = false;
          activeDisplayId = null;
          notifyStopLoadWaiters();
          try {
            onClickThroughOverlayWindowsChanged?.();
          } catch (_e) {
            /* ignore */
          }
          // Never leave an active fullscreen border without a clickable emergency-stop surface.
          if (hudMode !== "hidden") {
            hudGen += 1;
            hudMode = "hidden";
            clearAllTimers();
            clearAllScopedTracking();
            safeHideWindow(borderWindow);
          }
        }
      });

      win.webContents?.once?.("did-finish-load", () => {
        if (stopWindow !== win || !isWindowAlive(win)) return;
        stopContentLoaded = true;
        notifyStopLoadWaiters();
        if (isDestroyed() || !isEnabled() || hudMode === "hidden") {
          safeHideWindow(win);
          return;
        }
        if (hudMode === "preempt_grace") {
          if (lastStopPayload && win.webContents && !win.webContents.isDestroyed?.()) {
            try {
              win.webContents.send("computer-use:hud:update", lastStopPayload);
            } catch (_e) {
              /* ignore */
            }
          }
          return;
        }
        deliverActivePayloadsIfReady();
      });

      try {
        win.loadFile?.(path.join(appRoot, "bridge", "computer-use-hud.html"));
      } catch (_e) {
        /* ignore */
      }
      return true;
    }

    if (stopBoundsKey !== nextStopKey) {
      const prevScale = stopScaleFactor;
      applyBoundsWithDpiStabilization(stopWindow, stopBounds, prevScale, nextScaleFactor);
      stopBoundsKey = nextStopKey;
      stopScaleFactor = nextScaleFactor;
    }
    return true;
  }

  function anyActionInFlight() {
    return Boolean(isActionInFlight() || isScopedDirectUiActive());
  }

  function shouldHoldActive() {
    return Boolean(anyActionInFlight() || hasVisualHold());
  }

  function schedulePostActionHide() {
    clearHideTimer();
    if (hudMode !== "active" || isDestroyed() || shouldHoldActive()) return;
    if (!(hudAutoHideMs > 0)) return;
    const myGen = hudGen;
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (hudGen !== myGen || hudMode !== "active" || shouldHoldActive()) return;
      hideAll("auto_hide");
    }, hudAutoHideMs);
    hideTimer.unref?.();
  }

  function showActive(label, targetDisplay, command = null, options = {}) {
    if (isDestroyed() || !isEnabled() || typeof BrowserWindow !== "function") return;
    const stopOnly = options?.borderMode === "stop_only";
    const holdWhileInFlight = Boolean(options.holdWhileInFlight || shouldHoldActive());
    const dark = Boolean(isDark());
    const nextScaleFactor = normalizeScaleFactor(targetDisplay?.scale_factor);
    const borderBounds = computeBorderBounds(targetDisplay);
    const stopBounds = computeStopDockBounds(targetDisplay);
    const activeCountHint = options && options.managedDeliveryEntry ? Math.max(1, activeScopedOps.size) : 1;
    const dockOffset = computeBorderDockOffset(borderBounds, stopBounds, { activeCount: activeCountHint });
    const nextBorderKey = makeBoundsKey("border", targetDisplay?.display_id, borderBounds, nextScaleFactor);
    const nextStopKey = makeBoundsKey("stop", targetDisplay?.display_id, stopBounds, nextScaleFactor);
    const prevMode = hudMode;
    const prevDisplayId = activeDisplayId;
    const targetDispId = targetDisplay?.display_id != null ? String(targetDisplay.display_id) : "primary";

    clearAllTimers();
    hudGen += 1;
    hudActionSeq += 1;
    activeShowGen = hudGen;
    hudMode = "active";
    activeBorderMode = stopOnly ? "stop_only" : "fullscreen";

    lastHudCommand = command || null;
    lastStopPayload = {
      label: String(label || ""),
      dark,
      mode: "compact",
      state: "active",
      command: lastHudCommand,
    };
    lastBorderPayload = stopOnly
      ? {
          active: false,
          label: "",
          dark,
          state: "hidden",
          command: null,
          dockOffset: null,
        }
      : {
          active: true,
          label: String(label || ""),
          dark,
          state: "active",
          command: lastHudCommand,
          dockOffset,
        };

    // Always prepare fullscreen click-through border FIRST (unless stop_only window-scoped mode),
    // then clickable stop dock SECOND so stop dock stays above border in Z-order and degrades safely.
    const borderWasAlreadyVisibleSameDisplay = Boolean(
      !stopOnly &&
      prevMode === "active" &&
      prevDisplayId === targetDispId &&
      isWindowAlive(borderWindow) &&
      borderClickThroughOk &&
      borderBoundsKey === nextBorderKey &&
      isWindowVisible(borderWindow) === true,
    );
    const stopWasAlreadyVisibleSameDisplay = Boolean(
      prevMode === "active" &&
      prevDisplayId === targetDispId &&
      isWindowAlive(stopWindow) &&
      stopBoundsKey === nextStopKey &&
      isWindowVisible(stopWindow) === true,
    );

    if (stopOnly && isWindowAlive(borderWindow)) {
      try {
        if (borderWindow.webContents && !borderWindow.webContents.isDestroyed?.()) {
          borderWindow.webContents.send("computer-use:border:update", lastBorderPayload);
        }
      } catch (_e) {
        /* ignore */
      }
      safeHideWindow(borderWindow);
    }

    const borderReadyForShow = stopOnly ? false : ensureBorderWindow(borderBounds, nextBorderKey, nextScaleFactor);
    const stopReadyForShow = ensureStopWindow(stopBounds, nextStopKey, nextScaleFactor);
    if (!stopReadyForShow) {
      safeHideWindow(borderWindow);
      hudMode = "hidden";
      return;
    }

    // 1. Show border ONLY after verified click-through and with non-focus-stealing showInactive();
    //    when already visible on the exact same display, skip redundant showInactive() to avoid flicker/re-order.
    let borderShowOk = false;
    if (borderReadyForShow && isWindowAlive(borderWindow)) {
      if (borderWasAlreadyVisibleSameDisplay && borderBoundsKey === nextBorderKey && isWindowVisible(borderWindow) === true) {
        borderShowOk = true;
      } else if (!enforceBorderClickThrough(borderWindow) || typeof borderWindow.showInactive !== "function") {
        destroyBorderWindow();
      } else {
        try {
          borderWindow.showInactive();
          const bVis = isWindowVisible(borderWindow);
          borderShowOk = bVis !== false;
        } catch (_e) {
          borderShowOk = false;
          safeHideWindow(borderWindow);
        }
      }
    }

    // 2. Show clickable bottom-left stop dock (degraded emergency stop stays usable even if border failed)
    let stopShowOk = false;
    if (stopWasAlreadyVisibleSameDisplay && stopBoundsKey === nextStopKey && isWindowVisible(stopWindow) === true) {
      stopShowOk = true;
    } else {
      showEventDepth += 1;
      showEventSawSignal = false;
      try {
        if (typeof stopWindow.showInactive === "function") {
          stopWindow.showInactive();
        } else {
          stopWindow.show();
        }
        const vis = isWindowVisible(stopWindow);
        if (showEventSawSignal || vis === true || vis === null) {
          stopShowOk = vis !== false;
        }
      } catch (_e) {
        stopShowOk = false;
      } finally {
        showEventDepth -= 1;
      }
    }

    if (stopShowOk) {
      activeDisplayId = targetDisplay?.display_id != null ? String(targetDisplay.display_id) : "primary";
    } else {
      safeHideWindow(borderWindow);
      borderShowOk = false;
    }

    // 3. Strict complete-HUD visibility sequence: advance ONLY when BOTH border and stop actually showed
    const fullShowOk = Boolean(borderReadyForShow && borderClickThroughOk && borderShowOk && stopShowOk);
    if (fullShowOk) {
      shownActiveGen = activeShowGen;
      hudActualShownSeq += 1;
    }

    // 4. Deliver payloads AFTER show verification so failed show can never falsely advance label_delivered_seq
    const managedEntry = options && options.managedDeliveryEntry ? options.managedDeliveryEntry : null;
    if (managedEntry) {
      managedEntry.dark = dark;
      managedEntry.dockOffset = dockOffset;
      pendingActiveDeliveries.push(managedEntry);
      while (pendingActiveDeliveries.length > MAX_PENDING_ACTIVE_DELIVERIES) {
        const dropped = pendingActiveDeliveries.shift();
        if (dropped) dropped.aborted = true;
      }
      deliverActivePayloadsIfReady();
    } else {
      if (fullShowOk && isWindowAlive(borderWindow) && borderWindow.webContents && !borderWindow.webContents.isDestroyed?.()) {
        try {
          borderWindow.webContents.send("computer-use:border:update", lastBorderPayload);
          if (borderContentLoaded) deliveredBorderGen = activeShowGen;
        } catch (_e) {
          /* ignore */
        }
      }
      if (stopShowOk && isWindowAlive(stopWindow) && stopWindow.webContents && !stopWindow.webContents.isDestroyed?.()) {
        try {
          stopWindow.webContents.send("computer-use:hud:update", lastStopPayload);
          if (stopContentLoaded) deliveredStopGen = activeShowGen;
        } catch (_e) {
          /* ignore */
        }
      }
      deliverActivePayloadsIfReady();
    }

    if (!holdWhileInFlight) {
      schedulePostActionHide();
    }
  }

  function onActionFinished() {
    if (isDestroyed() || hudMode !== "active") return;
    if (shouldHoldActive()) return;
    schedulePostActionHide();
  }

  /**
   * Called on physical user input preemption or listener fault.
   * - If HUD is hidden (idle): STRICT NO-OP (never pop up, never start timer, never move screen).
   * - If HUD is already in preempt_grace: STRICT NO-OP (never extend timer, never move screen).
   * - If HUD is active: immediately drop active fullscreen glow border, keep bottom-left stop
   *   button IN PLACE at its existing bounds on the same display for a one-shot grace window so
   *   moving the mouse to click Emergency Stop never causes the button to flee or clicks to fall through.
   */
  function enterPreemptGrace(stateLabel = "已暂停 · 点击立即撤权") {
    if (isDestroyed()) return false;
    if (hudMode !== "active") {
      return false;
    }

    clearAllTimers();
    clearAllScopedTracking();
    hudGen += 1;
    hudMode = "preempt_grace";

    // Immediately hide active fullscreen glow border (and never send active state)
    if (isWindowAlive(borderWindow)) {
      lastBorderPayload = {
        active: false,
        label: "",
        dark: Boolean(isDark()),
        state: "preempted",
        command: null,
        dockOffset: null,
      };
      try {
        if (borderWindow.webContents && !borderWindow.webContents.isDestroyed?.()) {
          borderWindow.webContents.send("computer-use:border:update", lastBorderPayload);
        }
      } catch (_e) {
        /* ignore */
      }
      safeHideWindow(borderWindow);
    }

    if (!isWindowAlive(stopWindow) || isWindowVisible(stopWindow) === false || !isEnabled()) {
      safeHideWindow(stopWindow);
      hudMode = "hidden";
      return false;
    }

    // Keep stopWindow in place (do NOT call setBounds or move to another display!)
    lastStopPayload = {
      label: stateLabel,
      dark: Boolean(isDark()),
      mode: "compact",
      state: "preempted",
      command: null,
    };
    if (stopWindow.webContents && !stopWindow.webContents.isDestroyed?.()) {
      try {
        stopWindow.webContents.send("computer-use:hud:update", lastStopPayload);
      } catch (_e) {
        /* ignore */
      }
    }

    const myGen = hudGen;
    const graceMs = Math.max(0, Number(preemptStopGraceMs) || 0);
    if (graceMs === 0) {
      hideAll("preempt_grace_expired");
      return true;
    }
    preemptGraceTimer = setTimeout(() => {
      preemptGraceTimer = null;
      if (hudGen !== myGen || hudMode !== "preempt_grace") return;
      hideAll("preempt_grace_expired");
    }, graceMs);
    preemptGraceTimer.unref?.();
    return true;
  }

  function hideAll(_reason = "hide") {
    clearAllTimers();
    clearAllScopedTracking();
    hudGen += 1;
    hudMode = "hidden";
    activeDisplayId = null;
    safeHideWindow(borderWindow);
    safeHideWindow(stopWindow);
    notifyStopLoadWaiters();
  }

  function refreshActiveScopedSummary() {
    if (isDestroyed() || !isEnabled() || hudMode !== "active" || activeScopedOps.size === 0) {
      return false;
    }
    const summary = formatConcurrentActiveSummary();
    if (!summary.label) return false;
    const latestOp = [...activeScopedOps.values()][activeScopedOps.size - 1];
    const dockOffset = latestOp?.targetDisplay
      ? computeBorderDockOffset(
          computeBorderBounds(latestOp.targetDisplay),
          computeStopDockBounds(latestOp.targetDisplay),
          { activeCount: summary.activeCount },
        )
      : (lastBorderPayload?.dockOffset || null);
    const dark = Boolean(isDark());
    const stopPayload = {
      label: summary.label,
      dark,
      mode: "compact",
      state: "active",
      command: summary.command,
      activeCount: summary.activeCount,
      activeLabels: summary.activeLabels,
    };
    const borderPayload = {
      active: true,
      label: summary.label,
      dark,
      state: "active",
      command: summary.command,
      dockOffset,
      activeCount: summary.activeCount,
      activeLabels: summary.activeLabels,
    };
    lastStopPayload = stopPayload;
    lastBorderPayload = borderPayload;
    lastHudCommand = summary.command;

    const stopCanSend = Boolean(
      isWindowAlive(stopWindow) &&
      isWindowVisible(stopWindow) !== false &&
      stopContentLoaded &&
      stopWindow.webContents &&
      !stopWindow.webContents.isDestroyed?.(),
    );
    const borderCanSend = Boolean(
      isWindowAlive(borderWindow) &&
      borderClickThroughOk &&
      isWindowVisible(borderWindow) !== false &&
      borderContentLoaded &&
      borderWindow.webContents &&
      !borderWindow.webContents.isDestroyed?.(),
    );
    let stopSentOk = false;
    let borderSentOk = false;
    if (stopCanSend) {
      try {
        stopWindow.webContents.send("computer-use:hud:update", stopPayload);
        stopSentOk = true;
      } catch (_e) {
        stopSentOk = false;
      }
    }
    if (borderCanSend) {
      try {
        borderWindow.webContents.send("computer-use:border:update", borderPayload);
        borderSentOk = true;
      } catch (_e) {
        borderSentOk = false;
      }
    }
    if (stopSentOk && borderSentOk && shownActiveGen === activeShowGen) {
      recordIpcSentHistory({
        label: summary.label,
        activeLabels: summary.activeLabels,
        command: summary.command,
      });
    }
    return Boolean(stopSentOk || borderSentOk);
  }

  function removeScopedOp(opId, { hideIfEmpty = false } = {}) {
    if (opId != null && String(opId).trim()) {
      const key = String(opId);
      activeScopedOps.delete(key);
      removePendingDeliveriesByOpId(key);
    }
    if (isDestroyed() || !isEnabled()) return activeScopedOps.size;
    if (hudMode !== "active") return activeScopedOps.size;
    if (activeScopedOps.size > 0) {
      clearHideTimer();
      refreshActiveScopedSummary();
      return activeScopedOps.size;
    }
    if (hideIfEmpty) {
      hideAll("pre_dispatch_rejected");
    } else {
      onActionFinished();
    }
    return 0;
  }

  /**
   * Ensure the emergency-stop HUD is visibly shown and loaded on targetDisplay AND this op's
   * active label has actually been sent via IPC (summarized across all active concurrent ops on
   * the existing click-through border text) BEFORE entering native dispatch.
   * Refuses cross-display relocation while another scoped Direct-UI op holds another screen's emergency stop.
   */
  async function ensureStopReadyForDisplay(label, targetDisplay, command, { opId = null, timeoutMs = 800, shouldAbort = null, borderMode = "fullscreen" } = {}) {
    if (isDestroyed() || !isEnabled()) {
      return { ok: false, errorCode: "computer_use_not_enabled", error: "Desktop control is disabled." };
    }
    if (typeof BrowserWindow !== "function") {
      return {
        ok: false,
        errorCode: "hud_emergency_stop_unavailable",
        error: "BrowserWindow is unavailable; refusing silent Direct-UI dispatch without clickable emergency stop.",
      };
    }
    if (!targetDisplay || typeof targetDisplay !== "object") {
      return {
        ok: false,
        errorCode: "target_display_unavailable",
        error: "Unable to resolve target display for visible HUD / emergency stop.",
      };
    }
    const targetDispId = targetDisplay.display_id != null ? String(targetDisplay.display_id) : "primary";
    if (isScopedDirectUiActive() && activeDisplayId && activeDisplayId !== targetDispId && hudMode === "active") {
      return {
        ok: false,
        errorCode: "hud_cross_display_conflict",
        error: "Another active scoped Direct-UI operation holds the emergency-stop HUD on a different display; refusing to relocate emergency stop.",
      };
    }

    const scopedKey = (opId != null && String(opId).trim()) ? String(opId) : `scoped_${++pendingDeliverySeq}`;
    const opLabel = String(label || "");
    activeScopedOps.set(scopedKey, {
      opId: scopedKey,
      label: opLabel,
      command: command || null,
      displayId: targetDispId,
      targetDisplay,
    });
    const initialSummary = formatConcurrentActiveSummary();

    const deliveryEntry = {
      id: ++pendingDeliverySeq,
      opId: scopedKey,
      label: opLabel,
      command: command || null,
      displayId: targetDispId,
      targetDisplay,
      dark: Boolean(isDark()),
      dockOffset: null,
      shouldAbort,
      stopDelivered: false,
      fullDelivered: false,
      aborted: false,
    };

    const cleanupAbortedEntry = () => {
      removePendingDelivery(deliveryEntry);
      activeScopedOps.delete(scopedKey);
      if (hudMode === "active" && activeScopedOps.size > 0) {
        refreshActiveScopedSummary();
      }
    };

    showActive(initialSummary.label || opLabel, targetDisplay, command, {
      holdWhileInFlight: true,
      managedDeliveryEntry: deliveryEntry,
      borderMode,
    });

    const isEntryReady = () => {
      if (
        isDestroyed() ||
        !isEnabled() ||
        hudMode !== "active" ||
        activeDisplayId !== targetDispId ||
        !isWindowAlive(stopWindow) ||
        isWindowVisible(stopWindow) !== true ||
        stopContentLoaded !== true
      ) {
        return false;
      }
      if (!deliveryEntry.stopDelivered) return false;
      const borderNeedsLoad = Boolean(
        isWindowAlive(borderWindow) &&
        borderClickThroughOk &&
        isWindowVisible(borderWindow) !== false,
      );
      if (borderNeedsLoad) {
        return borderContentLoaded === true && !pendingActiveDeliveries.includes(deliveryEntry);
      }
      return true;
    };

    if (typeof shouldAbort === "function" && shouldAbort()) {
      cleanupAbortedEntry();
      return { ok: false, errorCode: "cancelled", error: "Aborted while preparing emergency-stop HUD." };
    }
    if (isEntryReady()) {
      return { ok: true, display_id: targetDispId, full_border_ready: Boolean(deliveryEntry.fullDelivered) };
    }
    if (!isWindowAlive(stopWindow) || isWindowVisible(stopWindow) !== true) {
      cleanupAbortedEntry();
      return {
        ok: false,
        errorCode: "hud_emergency_stop_unavailable",
        error: "Emergency-stop window failed to become visible; refusing silent Direct-UI dispatch.",
      };
    }

    const waitMs = Math.max(50, Math.min(1500, Math.round(Number(timeoutMs) || 800)));
    const ready = await new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        stopLoadWaiters.delete(onSignal);
        resolve(val);
      };
      const onSignal = () => {
        if (typeof shouldAbort === "function" && shouldAbort()) return finish("aborted");
        if (isEntryReady()) return finish("ready");
        if (isDestroyed() || !isEnabled() || hudMode !== "active" || !isWindowAlive(stopWindow)) return finish("lost");
      };
      stopLoadWaiters.add(onSignal);
      const timer = setTimeout(() => finish("timeout"), waitMs);
      onSignal();
    });

    if (ready === "aborted" || (typeof shouldAbort === "function" && shouldAbort())) {
      cleanupAbortedEntry();
      return { ok: false, errorCode: "cancelled", error: "Aborted while awaiting emergency-stop HUD readiness." };
    }
    if (ready === "ready" && isEntryReady()) {
      return { ok: true, display_id: targetDispId, full_border_ready: Boolean(deliveryEntry.fullDelivered) };
    }
    cleanupAbortedEntry();
    return {
      ok: false,
      errorCode: "hud_emergency_stop_unavailable",
      error: "Emergency-stop HUD did not finish loading/delivering label before dispatch deadline; refusing silent Direct-UI dispatch.",
    };
  }

  function suppressForScreenshot() {
    const borderWasVisible = isWindowAlive(borderWindow) && isWindowVisible(borderWindow) !== false;
    const stopWasVisible = isWindowAlive(stopWindow) && isWindowVisible(stopWindow) !== false;
    const wasVisible = Boolean(hudMode !== "hidden" || borderWasVisible || stopWasVisible);
    hideAll("screenshot");
    return wasVisible;
  }

  function isAuthorizedEmergencyStopSender(event) {
    return Boolean(
      isWindowAlive(stopWindow) &&
      stopWindow.webContents &&
      !stopWindow.webContents.isDestroyed?.() &&
      event?.sender === stopWindow.webContents,
    );
  }

  function getObservationInternal() {
    const hasBrowserWindow = typeof BrowserWindow === "function";
    const hasStop = Boolean(stopWindow);
    const stopAlive = hasStop
      ? (typeof stopWindow.isDestroyed === "function" ? stopWindow.isDestroyed() === false : null)
      : false;
    const stopVisible = stopAlive === true
      ? (typeof stopWindow.isVisible === "function" ? stopWindow.isVisible() === true : null)
      : (stopAlive === false ? false : null);

    const hasBorder = Boolean(borderWindow);
    const borderAlive = hasBorder
      ? (typeof borderWindow.isDestroyed === "function" ? borderWindow.isDestroyed() === false : null)
      : false;
    const borderVisible = borderAlive === true
      ? (typeof borderWindow.isVisible === "function" ? borderWindow.isVisible() === true : null)
      : (borderAlive === false ? false : null);

    // Never relax full-HUD observation to stop-window-only when fullscreen border failed or is unloaded:
    // degraded stop remains usable for safety, while full HUD visibility honestly reports false!
    const borderHealthy = Boolean(borderClickThroughOk && borderAlive === true);
    const windowAlive = (stopAlive === true && borderHealthy)
      ? true
      : ((stopAlive === false || !borderHealthy) ? false : null);
    const windowVisible = (stopVisible === true && borderClickThroughOk && borderVisible === true)
      ? true
      : ((stopVisible === false || !borderClickThroughOk || borderVisible === false) ? false : null);
    const contentLoaded = Boolean(
      stopAlive === true &&
      stopContentLoaded &&
      borderHealthy &&
      borderContentLoaded,
    );
    const degradedStopOnly = Boolean(stopAlive === true && stopVisible === true && (!borderHealthy || borderVisible !== true));

    return Object.freeze({
      observed: true,
      has_browser_window: hasBrowserWindow,
      window_alive: windowAlive,
      window_visible: windowVisible,
      content_loaded: contentLoaded,
      actual_shown_seq: hudActualShownSeq,
      label_delivered_seq: hudLabelDeliveredSeq,
      ipc_sent_seq: hudLabelDeliveredSeq,
      delivered_label: hudDeliveredLabel,
      delivered_command: hudDeliveredCommand,
      delivered_label_history: Object.freeze(deliveredLabelHistory.slice()),
      renderer_paint_ack_available: false,
      actual_paint_verified: false,
      delivery_evidence_level: "main_ipc_sent_unverified_paint",
      active_scoped_op_count: activeScopedOps.size,
      active_scoped_labels: Object.freeze([...activeScopedOps.values()].map((o) => o.label)),
      current_border_label: lastBorderPayload ? lastBorderPayload.label : null,
      hud_mode: hudMode,
      border_mode: activeBorderMode,
      degraded_stop_only: degradedStopOnly,
      border_click_through_ok: borderClickThroughOk,
      border_window_alive: borderAlive,
      border_window_visible: borderVisible,
      border_content_loaded: Boolean(borderAlive === true && borderContentLoaded),
      stop_window_alive: stopAlive,
      stop_window_visible: stopVisible,
      stop_content_loaded: Boolean(stopAlive === true && stopContentLoaded),
    });
  }

  function destroy() {
    clearAllTimers();
    clearAllScopedTracking();
    hudGen += 1;
    hudMode = "hidden";
    destroyBorderWindow();
    destroyStopWindow();
  }

  return {
    showActive,
    ensureStopReadyForDisplay,
    removeScopedOp,
    getActiveScopedCount: () => activeScopedOps.size,
    onActionFinished,
    onUserPreempted: () => {
      // If independent scoped Direct-UI operations remain active on unaffected windows,
      // keep HUD visibly lit so another conversation's ongoing action never loses visibility/stop!
      if (isScopedDirectUiActive()) return false;
      return enterPreemptGrace("已暂停 · 点击立即撤权");
    },
    enterPreemptGraceInPlace: () => enterPreemptGrace("已暂停 · 点击立即撤权"),
    onListenerFault: () => enterPreemptGrace("监听异常 · 点击立即撤权"),
    hideAll,
    suppressForScreenshot,
    isActiveOrGrace: () => hudMode !== "hidden",
    getMode: () => hudMode,
    getActiveDisplayId: () => activeDisplayId,
    getGen: () => hudGen,
    getActionSeq: () => hudActionSeq,
    isAuthorizedEmergencyStopSender,
    getObservationInternal,
    getClickThroughOverlayWindowIds: () => {
      const id = extractNativeWindowId(borderWindow);
      return id > 0 ? [id] : [];
    },
    getInteractiveOverlayWindowIds: () => {
      const id = extractNativeWindowId(stopWindow);
      return id > 0 ? [id] : [];
    },
    destroy,
  };
}

module.exports = {
  createComputerUseHud,
  computeBorderBounds,
  computeStopDockBounds,
  computeBorderDockOffset,
  DEFAULT_HUD_AUTO_HIDE_MS,
  DEFAULT_PREEMPT_STOP_GRACE_MS,
  STOP_DOCK_WIDTH,
  STOP_DOCK_HEIGHT,
};
