"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// ============================================================================
// Injectable Real Electron 45 Control Window Factory (Test-Side Library ONLY)
// - ZERO require("electron") at module load, ZERO CLI / auto-launch entry.
// - Hardcodes BrowserWindow security webPreferences + isolated sandbox preload
//   so callers cannot relax contextIsolation/sandbox/nodeIntegration/webSecurity.
// - Installs ALL navigation/crash/close/window-open guards BEFORE initiating
//   ONE fixed own-page async load (controlPage.html), verifies exact URL commit
//   + did-finish-load + optional webContents.getLastWebPreferences(), and ONLY
//   THEN binds the final committed mainFrame & generation via per-WebContents
//   webContents.ipc (NEVER global ipcMain!).
// - Any initial-load failure, frame swap, second navigation, crash, mid-load
//   close, or missing preload bind-ack safely aborts and reclaims the window.
// ============================================================================

const CONTROL_PAGE_HTML_PATH = path.join(__dirname, "controlPage.html");
const CONTROL_WINDOW_PRELOAD_PATH = path.join(__dirname, "controlWindowPreload.js");
const EXPECTED_CONTROL_PAGE_URL = pathToFileURL(CONTROL_PAGE_HTML_PATH).href;

const DUAL_CONTROL_PAGE_HTML_PATH = path.join(__dirname, "dualControlPage.html");
const DUAL_CONTROL_WINDOW_PRELOAD_PATH = path.join(__dirname, "dualControlWindowPreload.js");
const EXPECTED_DUAL_CONTROL_PAGE_URL = pathToFileURL(DUAL_CONTROL_PAGE_HTML_PATH).href;

const HOST_BIND_CHANNEL = "flops-cu-acc:host:bind";

const FIXED_CONTROL_WINDOW_PROFILES = Object.freeze({
  single: Object.freeze({
    htmlPath: CONTROL_PAGE_HTML_PATH,
    preloadPath: CONTROL_WINDOW_PRELOAD_PATH,
    expectedUrl: EXPECTED_CONTROL_PAGE_URL,
    title: "Flops Offline Checkbox Acceptance (Dev Host)",
    bounds: Object.freeze({ width: 520, height: 420 }),
    intents: Object.freeze(["launch_target", "start_check", "stop"]),
  }),
  dual: Object.freeze({
    htmlPath: DUAL_CONTROL_PAGE_HTML_PATH,
    preloadPath: DUAL_CONTROL_WINDOW_PRELOAD_PATH,
    expectedUrl: EXPECTED_DUAL_CONTROL_PAGE_URL,
    title: "Flops 双窗并发复选框验收（开发宿主）",
    bounds: Object.freeze({ x: 920, y: 120, width: 520, height: 540 }),
    intents: Object.freeze(["launch_targets", "start_quiet_round", "start_takeover_round", "stop"]),
  }),
});

const CONTROL_WINDOW_WEB_PREFERENCES = Object.freeze({
  preload: CONTROL_WINDOW_PRELOAD_PATH,
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  webviewTag: false,
  nodeIntegrationInSubFrames: false,
  enableRemoteModule: false,
  spellcheck: false,
  navigateOnDragDrop: false,
  safeDialogs: true,
});

// Non-forgeable internal stamp proving a factory was constructed by this module
const TRUSTED_CONTROL_WINDOW_FACTORIES = new WeakSet();

function isTrustedControlWindowFactory(fn) {
  return typeof fn === "function" && TRUSTED_CONTROL_WINDOW_FACTORIES.has(fn);
}

function normalizeUrlForExactMatch(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return "";
  try {
    return new URL(s).href;
  } catch (_e) {
    return s;
  }
}

function reclaimWindowSafe(win) {
  if (!win || typeof win !== "object") return;
  try {
    const alive = typeof win.isDestroyed === "function" ? !win.isDestroyed() : true;
    if (alive) {
      if (typeof win.close === "function") {
        win.close();
      } else if (typeof win.destroy === "function") {
        win.destroy();
      }
    }
  } catch (_e) {
    /* ignore */
  }
}

/**
 * Re-verifies real BrowserWindow webPreferences whenever webContents.getLastWebPreferences()
 * exists on the Electron 45 WebContents instance. Fails closed on any relaxed/malformed value.
 */
function verifyRealWebPreferencesIfAvailable(win, {
  expectedEphemeralPartition = "",
  expectedPreloadPath = CONTROL_WINDOW_PRELOAD_PATH,
} = {}) {
  const wc = win && win.webContents;
  if (!wc || typeof wc.getLastWebPreferences !== "function") {
    return { ok: true, checked: false };
  }
  let prefs;
  try {
    prefs = wc.getLastWebPreferences();
  } catch (err) {
    return {
      ok: false,
      errorCode: "unverified_control_window_preferences",
      error: `webContents.getLastWebPreferences() threw: ${err?.message || err}`,
    };
  }
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
    return {
      ok: false,
      errorCode: "unverified_control_window_preferences",
      error: "webContents.getLastWebPreferences() returned empty or non-object preferences.",
    };
  }
  const partitionStr = typeof prefs.partition === "string" ? prefs.partition.trim() : "";
  const persistentPartitionForbidden = partitionStr.toLowerCase().startsWith("persist:");
  const missingOrWrongEphemeralPartition =
    Boolean(expectedEphemeralPartition) &&
    prefs.partition !== undefined &&
    partitionStr !== expectedEphemeralPartition;
  if (
    prefs.contextIsolation !== true ||
    prefs.nodeIntegration !== false ||
    prefs.sandbox !== true ||
    prefs.webSecurity !== true ||
    prefs.allowRunningInsecureContent === true ||
    prefs.webviewTag === true ||
    prefs.nodeIntegrationInSubFrames === true ||
    prefs.enableRemoteModule === true ||
    persistentPartitionForbidden ||
    missingOrWrongEphemeralPartition ||
    (prefs.preload !== undefined && path.resolve(String(prefs.preload)) !== path.resolve(expectedPreloadPath))
  ) {
    return {
      ok: false,
      errorCode: "insecure_control_window_preferences",
      error: "Real control window webPreferences failed strict isolation check.",
    };
  }
  return { ok: true, checked: true };
}

function isSameMainFrame(senderFrame, committedFrame, expectedUrl, currentMainFrame) {
  if (!senderFrame || typeof senderFrame !== "object") return false;
  if (!committedFrame || typeof committedFrame !== "object") return false;
  if (senderFrame.parent !== null && senderFrame.parent !== undefined) return false;

  const senderUrl = normalizeUrlForExactMatch(senderFrame.url);
  if (senderUrl !== expectedUrl) return false;

  if (!Number.isInteger(senderFrame.routingId) || senderFrame.routingId !== committedFrame.routingId) {
    return false;
  }
  if (
    Number.isInteger(committedFrame.processId) &&
    senderFrame.processId !== committedFrame.processId
  ) {
    return false;
  }
  if (
    Number.isInteger(committedFrame.frameTreeNodeId) &&
    senderFrame.frameTreeNodeId !== committedFrame.frameTreeNodeId
  ) {
    return false;
  }

  // Also ensure the window's live mainFrame has not swapped away from committedFrame
  if (currentMainFrame && typeof currentMainFrame === "object") {
    if (
      currentMainFrame !== committedFrame &&
      (
        currentMainFrame.routingId !== committedFrame.routingId ||
        (Number.isInteger(committedFrame.processId) && currentMainFrame.processId !== committedFrame.processId)
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Creates a trusted injectable Electron 45 control-window factory using the host's BrowserWindow class.
 * Never imports Electron on its own and never spawns standalone windows without explicit caller invocation.
 */
function createElectronControlWindowFactory({
  BrowserWindow,
  profile = "single",
  useEphemeralSession = false,
  loadTimeoutMs = 5000,
  bindAckTimeoutMs = 1500,
  probeTimeoutMs = 1000,
  randomBytesImpl = crypto.randomBytes,
} = {}) {
  if (typeof BrowserWindow !== "function") {
    const err = new Error("createElectronControlWindowFactory requires a valid Electron BrowserWindow constructor.");
    err.errorCode = "browser_window_constructor_required";
    throw err;
  }
  const activeProfile = FIXED_CONTROL_WINDOW_PROFILES[profile];
  if (!activeProfile) {
    const err = new Error(`Unsupported control window profile '${String(profile)}'.`);
    err.errorCode = "invalid_control_window_profile";
    throw err;
  }

  async function openBoundControlWindow({
    windowInstanceSeq,
    navigationGen,
    onAction,
    onBlur,
    onInvalidated,
  } = {}) {
    if (typeof onAction !== "function") {
      return { ok: false, errorCode: "invalid_action_handler", error: "onAction callback is required." };
    }

    const expectedUrl = normalizeUrlForExactMatch(activeProfile.expectedUrl);
    // Ephemeral non-persistent in-memory partition (strictly NO 'persist:' prefix -> zero userData disk writes)
    const ephemeralPartition = useEphemeralSession === true
      ? `flops-cu-acc-mem-${randomBytesImpl(8).toString("hex")}`
      : "";
    const basePrefs = {
      ...CONTROL_WINDOW_WEB_PREFERENCES,
      preload: activeProfile.preloadPath,
    };
    const webPreferences = ephemeralPartition
      ? { ...basePrefs, partition: ephemeralPartition }
      : basePrefs;
    let win;
    try {
      win = new BrowserWindow({
        ...activeProfile.bounds,
        show: true,
        title: activeProfile.title,
        autoHideMenuBar: true,
        webPreferences,
      });
    } catch (err) {
      return {
        ok: false,
        errorCode: "control_window_creation_failed",
        error: `Failed to construct control BrowserWindow: ${err?.message || err}`,
      };
    }

    const wc = win && win.webContents;
    if (
      !win ||
      typeof win.isDestroyed !== "function" ||
      typeof win.isFocused !== "function" ||
      typeof win.loadURL !== "function" ||
      !wc ||
      !Number.isInteger(wc.id) ||
      !wc.ipc ||
      typeof wc.ipc.on !== "function" ||
      typeof wc.ipc.removeListener !== "function"
    ) {
      reclaimWindowSafe(win);
      return {
        ok: false,
        errorCode: "invalid_control_window",
        error: "Electron BrowserWindow instance is missing required webContents.ipc / lifecycle APIs.",
      };
    }

    const preLoadPrefCheck = verifyRealWebPreferencesIfAvailable(win, {
      expectedEphemeralPartition: ephemeralPartition,
      expectedPreloadPath: activeProfile.preloadPath,
    });
    if (!preLoadPrefCheck.ok) {
      reclaimWindowSafe(win);
      return preLoadPrefCheck;
    }

    let initialCommitted = false;
    let finishedLoad = false;
    let invalidated = false;
    let invalidationReason = "";
    let committedMainFrame = null;
    let bindToken = null;
    let probeSeq = 0;
    const pendingProbes = new Map();
    const ipcCleanups = [];
    const wcListeners = [];
    const winListeners = [];

    const addWcListener = (ev, fn) => {
      if (typeof wc.on === "function") {
        wc.on(ev, fn);
        wcListeners.push([ev, fn]);
      }
    };
    const addWinListener = (ev, fn) => {
      if (typeof win.on === "function") {
        win.on(ev, fn);
        winListeners.push([ev, fn]);
      }
    };
    const addScopedIpcListener = (channel, fn) => {
      wc.ipc.on(channel, fn);
      ipcCleanups.push([channel, fn]);
    };

    function rejectAllPendingProbes(reason) {
      for (const [, entry] of pendingProbes.entries()) {
        clearTimeout(entry.timer);
        entry.resolve({ observed: false, reason });
      }
      pendingProbes.clear();
    }

    function detachAll() {
      for (const [ch, fn] of ipcCleanups.splice(0)) {
        try { wc.ipc.removeListener(ch, fn); } catch (_e) { /* ignore */ }
      }
      for (const [ev, fn] of wcListeners.splice(0)) {
        try { wc.removeListener?.(ev, fn); } catch (_e) { /* ignore */ }
      }
      for (const [ev, fn] of winListeners.splice(0)) {
        try { win.removeListener?.(ev, fn); } catch (_e) { /* ignore */ }
      }
    }

    let abortLoad = null;
    function invalidate(reason, { closeWindow = true, notifyAdapter = true } = {}) {
      if (invalidated) return;
      invalidated = true;
      invalidationReason = reason;
      rejectAllPendingProbes(reason);
      if (committedMainFrame && bindToken && typeof committedMainFrame.send === "function") {
        try {
          committedMainFrame.send(`flops-cu-acc:status:${bindToken}`, {
            disableControls: true,
            text: `Blocked: ${reason}`,
          });
        } catch (_e) {
          /* ignore */
        }
      }
      detachAll();
      if (typeof abortLoad === "function") {
        const fn = abortLoad;
        abortLoad = null;
        fn(reason);
      }
      if (closeWindow) {
        reclaimWindowSafe(win);
      }
      if (notifyAdapter && typeof onInvalidated === "function") {
        try {
          onInvalidated(reason);
        } catch (_e) {
          /* ignore */
        }
      }
    }

    // STEP 1: Install ALL guards BEFORE calling win.loadURL(expectedUrl)!
    if (typeof wc.setWindowOpenHandler === "function") {
      try {
        wc.setWindowOpenHandler(() => ({ action: "deny" }));
      } catch (_e) {
        /* ignore */
      }
    }
    addWcListener("will-attach-webview", (event) => {
      try { event?.preventDefault?.(); } catch (_e) { /* ignore */ }
      invalidate("control_window_webview_forbidden", { closeWindow: true });
    });

    addWcListener("will-navigate", (event, url) => {
      const targetUrl = normalizeUrlForExactMatch(url);
      if (!initialCommitted && targetUrl === expectedUrl) {
        return; // Allow ONLY the single initial own-page navigation
      }
      try { event?.preventDefault?.(); } catch (_e) { /* ignore */ }
      invalidate("control_window_navigated", { closeWindow: true });
    });

    addWcListener("did-start-navigation", (...args) => {
      // Electron 45 supports both (event, url, isInPlace, isMainFrame) and Event object payload
      let url = "";
      let isMainFrame = true;
      if (args.length >= 2 && typeof args[1] === "string") {
        url = args[1];
        if (typeof args[3] === "boolean") isMainFrame = args[3];
      } else if (args[0] && typeof args[0] === "object") {
        url = args[0].url || "";
        if (typeof args[0].isMainFrame === "boolean") isMainFrame = args[0].isMainFrame;
      }
      if (!isMainFrame) return;
      const targetUrl = normalizeUrlForExactMatch(url);
      if (initialCommitted || targetUrl !== expectedUrl) {
        invalidate("control_window_navigated", { closeWindow: true });
      }
    });

    addWcListener("did-navigate", (_event, url) => {
      const targetUrl = normalizeUrlForExactMatch(url);
      if (initialCommitted || targetUrl !== expectedUrl) {
        invalidate("control_window_navigated", { closeWindow: true });
        return;
      }
      initialCommitted = true;
    });

    addWcListener("did-navigate-in-page", (_event, _url, isMainFrame = true) => {
      if (isMainFrame !== false) {
        invalidate("control_window_navigated", { closeWindow: true });
      }
    });

    addWcListener("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame = true) => {
      if (isMainFrame === false) return;
      invalidate(`control_window_load_failed:${errorCode || errorDescription || validatedURL || "unknown"}`, { closeWindow: true });
    });

    addWcListener("render-process-gone", () => {
      invalidate("control_window_render_gone", { closeWindow: true });
    });

    addWinListener("blur", () => {
      if (invalidated) return;
      try { onBlur?.(); } catch (_e) { /* ignore */ }
    });

    addWinListener("closed", () => {
      invalidate("control_window_closed", { closeWindow: false });
    });

    // STEP 2: Initiate ONE fixed own-page async load and await commit + did-finish-load
    const loadResult = await new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortLoad = null;
        resolve(res);
      };
      abortLoad = (reason) => finish({ ok: false, errorCode: reason.startsWith("control_window_") ? reason : "control_window_load_aborted", error: `Control window aborted during initial load (${reason}).` });

      const timer = setTimeout(() => {
        invalidate("control_window_load_timeout", { closeWindow: true, notifyAdapter: false });
        finish({ ok: false, errorCode: "control_window_load_timeout", error: `Control page did not finish loading within ${loadTimeoutMs}ms.` });
      }, loadTimeoutMs);

      addWcListener("did-finish-load", () => {
        if (invalidated) return;
        finishedLoad = true;
        if (!initialCommitted) {
          invalidate("control_window_commit_missing", { closeWindow: true, notifyAdapter: false });
          finish({ ok: false, errorCode: "control_window_commit_missing", error: "did-finish-load fired without verified expected URL commit." });
          return;
        }
        finish({ ok: true });
      });

      try {
        Promise.resolve(win.loadURL(expectedUrl)).catch((err) => {
          invalidate("control_window_load_rejected", { closeWindow: true, notifyAdapter: false });
          finish({ ok: false, errorCode: "control_window_load_failed", error: `win.loadURL rejected: ${err?.message || err}` });
        });
      } catch (err) {
        invalidate("control_window_load_threw", { closeWindow: true, notifyAdapter: false });
        finish({ ok: false, errorCode: "control_window_load_failed", error: `win.loadURL threw: ${err?.message || err}` });
      }
    });

    if (!loadResult.ok || invalidated || !finishedLoad || !initialCommitted || win.isDestroyed()) {
      invalidate(loadResult.errorCode || invalidationReason || "control_window_load_failed", { closeWindow: true, notifyAdapter: false });
      return {
        ok: false,
        errorCode: loadResult.errorCode || "control_window_load_failed",
        error: loadResult.error || "Control window initial load failed.",
      };
    }

    // Re-check real webPreferences AFTER load if available
    const postLoadPrefCheck = verifyRealWebPreferencesIfAvailable(win, {
      expectedEphemeralPartition: ephemeralPartition,
      expectedPreloadPath: activeProfile.preloadPath,
    });
    if (!postLoadPrefCheck.ok) {
      invalidate(postLoadPrefCheck.errorCode, { closeWindow: true, notifyAdapter: false });
      return postLoadPrefCheck;
    }

    // STEP 3: Bind FINAL committed mainFrame AFTER did-finish-load
    const finalMainFrame = wc.mainFrame;
    if (
      !finalMainFrame ||
      typeof finalMainFrame !== "object" ||
      typeof finalMainFrame.send !== "function" ||
      !Number.isInteger(finalMainFrame.routingId) ||
      (finalMainFrame.parent !== null && finalMainFrame.parent !== undefined) ||
      normalizeUrlForExactMatch(finalMainFrame.url) !== expectedUrl
    ) {
      invalidate("control_window_main_frame_invalid", { closeWindow: true, notifyAdapter: false });
      return {
        ok: false,
        errorCode: "control_window_main_frame_invalid",
        error: "Committed mainFrame failed final URL/identity verification after did-finish-load.",
      };
    }
    committedMainFrame = finalMainFrame;
    bindToken = randomBytesImpl(16).toString("hex");

    const verifyEventOrigin = (event) => {
      if (invalidated || win.isDestroyed()) return { ok: false, errorCode: "control_window_not_open" };
      if (!event || event.sender !== wc) return { ok: false, errorCode: "untrusted_control_sender" };
      if (!isSameMainFrame(event.senderFrame, committedMainFrame, expectedUrl, wc.mainFrame)) {
        return { ok: false, errorCode: "untrusted_control_frame" };
      }
      return { ok: true };
    };

    // Register ONLY the fixed parameterless per-WebContents private channels for this profile (NEVER global ipcMain!)
    for (const intent of activeProfile.intents) {
      addScopedIpcListener(`flops-cu-acc:action:${intent}:${bindToken}`, (event) => {
        const origin = verifyEventOrigin(event);
        if (!origin.ok) return;
        void Promise.resolve(
          onAction(intent, {
            senderWebContentsId: wc.id,
            isMainFrame: true,
            frameRoutingId: committedMainFrame.routingId,
            frameProcessId: Number.isInteger(committedMainFrame.processId) ? committedMainFrame.processId : null,
            windowInstanceSeq,
            navigationGen,
            trustedManualEvent: true, // Guaranteed by isolated sandbox preload's e.isTrusted === true + zero main-world bridge
          }),
        ).catch(() => {});
      });
    }

    // Read-only probe reply listener (correlated by reqId, strictly from committed mainFrame)
    addScopedIpcListener(`flops-cu-acc:probe:reply:${bindToken}`, (event, payload) => {
      const origin = verifyEventOrigin(event);
      if (!origin.ok) return;
      if (!payload || typeof payload !== "object" || typeof payload.reqId !== "string") return;
      const entry = pendingProbes.get(payload.reqId);
      if (!entry) return;
      pendingProbes.delete(payload.reqId);
      clearTimeout(entry.timer);
      entry.resolve(payload.snapshot && typeof payload.snapshot === "object" ? payload.snapshot : { observed: false, reason: "invalid_probe_reply" });
    });

    // Send ONE private bind message strictly to the committed mainFrame and await bind-ack
    const bindAckResult = await new Promise((resolve) => {
      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, errorCode: "preload_bind_ack_timeout", error: `Isolated preload did not acknowledge bind within ${bindAckTimeoutMs}ms.` });
      }, bindAckTimeoutMs);

      addScopedIpcListener(`flops-cu-acc:host:bind-ack:${bindToken}`, (event, ack) => {
        const origin = verifyEventOrigin(event);
        if (!origin.ok) return;
        if (ack && ack.ok === true) {
          finish({ ok: true });
        } else {
          finish({
            ok: false,
            errorCode: "preload_bind_failed",
            error: `Isolated preload rejected host bind (${ack?.reason || "unknown"}).`,
          });
        }
      });

      try {
        committedMainFrame.send(HOST_BIND_CHANNEL, { bindToken });
      } catch (err) {
        finish({ ok: false, errorCode: "preload_bind_send_failed", error: `Failed to send bind token to committed mainFrame: ${err?.message || err}` });
      }
    });

    if (!bindAckResult.ok || invalidated || win.isDestroyed()) {
      invalidate(bindAckResult.errorCode || invalidationReason || "preload_bind_failed", { closeWindow: true, notifyAdapter: false });
      return {
        ok: false,
        errorCode: bindAckResult.errorCode || "preload_bind_failed",
        error: bindAckResult.error || "Preload bind handshake failed.",
      };
    }

    function queryProbe(op) {
      if (invalidated || win.isDestroyed() || !committedMainFrame || !bindToken) {
        return Promise.resolve({ observed: false, reason: invalidated ? invalidationReason : "control_window_not_open" });
      }
      // Verify live mainFrame has not swapped since bind
      if (!isSameMainFrame(committedMainFrame, committedMainFrame, expectedUrl, wc.mainFrame)) {
        invalidate("control_window_frame_swapped", { closeWindow: true });
        return Promise.resolve({ observed: false, reason: "control_window_frame_swapped" });
      }
      const reqId = `probe-${++probeSeq}`;
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingProbes.delete(reqId);
          resolve({ observed: false, reason: "control_page_probe_timeout" });
        }, probeTimeoutMs);
        pendingProbes.set(reqId, { resolve, timer });
        try {
          committedMainFrame.send(`flops-cu-acc:probe:req:${bindToken}`, { reqId, op });
        } catch (_e) {
          pendingProbes.delete(reqId);
          clearTimeout(timer);
          resolve({ observed: false, reason: "control_page_probe_send_failed" });
        }
      });
    }

    function setStatus(payload) {
      if (invalidated || win.isDestroyed() || !committedMainFrame || !bindToken) return;
      if (!payload || typeof payload !== "object") return;
      const msg = {};
      if (typeof payload.text === "string") msg.text = payload.text;
      if (typeof payload.quietResultText === "string") msg.quietResultText = payload.quietResultText;
      if (typeof payload.takeoverResultText === "string") msg.takeoverResultText = payload.takeoverResultText;
      if (Object.keys(msg).length === 0) return;
      try {
        committedMainFrame.send(`flops-cu-acc:status:${bindToken}`, msg);
      } catch (_e) {
        /* ignore */
      }
    }

    function setStatusText(text) {
      setStatus({ text: String(text || "") });
    }

    return {
      ok: true,
      profile,
      webContentsId: wc.id,
      mainFrameRoutingId: committedMainFrame.routingId,
      mainFrameProcessId: Number.isInteger(committedMainFrame.processId) ? committedMainFrame.processId : null,
      expectedUrl,
      isAlive: () => !invalidated && !win.isDestroyed() && isSameMainFrame(committedMainFrame, committedMainFrame, expectedUrl, wc.mainFrame),
      isFocused: () => {
        if (invalidated || win.isDestroyed()) return false;
        try { return win.isFocused() === true; } catch (_e) { return false; }
      },
      focusExisting: () => {
        if (invalidated || win.isDestroyed()) return false;
        try {
          if (typeof win.isMinimized === "function" && win.isMinimized()) {
            win.restore?.();
          }
          if (typeof win.isVisible === "function" && !win.isVisible()) {
            win.show?.();
          }
          if (typeof win.moveTop === "function") {
            win.moveTop();
          }
          if (typeof win.focus === "function") {
            win.focus();
          }
          return true;
        } catch (_e) {
          return false;
        }
      },
      queryProbe,
      setStatus,
      setStatusText,
      closeAndCleanup: (reason = "adapter_disposed") => {
        invalidate(reason, { closeWindow: true, notifyAdapter: false });
      },
      // Internal read-only inspection for tests (never exposed to renderer)
      _windowRef: win,
    };
  }

  TRUSTED_CONTROL_WINDOW_FACTORIES.add(openBoundControlWindow);
  return openBoundControlWindow;
}

module.exports = {
  CONTROL_PAGE_HTML_PATH,
  CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_CONTROL_PAGE_URL,
  DUAL_CONTROL_PAGE_HTML_PATH,
  DUAL_CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_DUAL_CONTROL_PAGE_URL,
  FIXED_CONTROL_WINDOW_PROFILES,
  HOST_BIND_CHANNEL,
  CONTROL_WINDOW_WEB_PREFERENCES,
  isTrustedControlWindowFactory,
  verifyRealWebPreferencesIfAvailable,
  createElectronControlWindowFactory,
};
