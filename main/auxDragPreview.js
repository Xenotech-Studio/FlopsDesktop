"use strict";

const path = require("path");
const { pathToFileURL } = require("url");
const {
  PREVIEW_DEFAULT_WIDTH,
  PREVIEW_DEFAULT_HEIGHT,
  PREVIEW_OPACITY,
  CHIP_OPACITY,
  PREVIEW_MODES,
  normalizeRect,
} = require("./auxDragStateModel");

const PREVIEW_STAGE_PAD = 12;

function boundsExceedTolerance(a, b, tol = 2) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) > tol ||
    Math.abs(a.y - b.y) > tol ||
    Math.abs(a.width - b.width) > tol ||
    Math.abs(a.height - b.height) > tol
  );
}

/**
 * Transient, strictly in-memory translucent floating window preview controller.
 *
 * Guarantees:
 * 1. Never persists or uploads webpage screenshots; clears image, favicon, and text DOM
 *    state on every `hide({ clearImage: true })`, and supports full `destroy()` on account
 *    switch / logout / lock-screen / suspend.
 * 2. Render-gated presentation: never calls `showInactive()` (or reveals non-zero opacity
 *    after a session/mode switch) until the preview renderer ACKs `aux-preview:rendered`
 *    for the exact `(dragId, renderSeq)` — preventing async IPC races from flashing stale
 *    title/URL/media frames.
 * 3. Fail-closed click-through (`setIgnoreMouseEvents(true)`) + `focusable: false` +
 *    `showInactive()` so the preview never steals focus or intercepts underlying
 *    window / chat-area hit-testing.
 * 4. macOS fullscreen-safe (`visibleOnFullScreen: true, skipTransformProcessType: true`
 *    + `type: 'panel'`); Windows mixed-DPI cross-display double-`setBounds` stabilization.
 */
function createAuxDragPreviewController({
  BrowserWindow,
  screen,
  appRoot,
  platform = process.platform,
  effectiveAppearanceIsDark = () => false,
  registerMotionWebContents = null,
  opacity = PREVIEW_OPACITY,
} = {}) {
  let win = null;
  let ready = false;
  let desiredVisible = false;
  let presented = false;
  let osWindowShown = false;
  let currentDragId = "";
  let currentSessionSeq = 0;
  let currentMode = PREVIEW_MODES.WINDOW;
  let currentTabLeft = null;
  let currentTabTop = null;
  let currentTabWidth = null;
  let currentTabHeight = null;
  let nextRenderSeq = 0;
  let nextSessionSeq = 0;
  let awaitingRenderSeq = 0;
  let lastScaleFactor = null;
  let lastBounds = null;
  let pendingBounds = null;
  let pendingPayload = null;
  let hideTimer = null;

  function expectedHtmlPathname() {
    if (!appRoot) return "";
    try {
      return new URL(pathToFileURL(path.join(appRoot, "bridge", "aux-drag-preview.html")).href).pathname;
    } catch (_e) {
      return "";
    }
  }

  function isAlive() {
    return Boolean(win && !win.isDestroyed());
  }

  function clearHideTimer() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function targetOpacityForMode(mode) {
    return mode === PREVIEW_MODES.CHIP
      ? CHIP_OPACITY
      : Math.max(0.1, Math.min(1, Number(opacity) || PREVIEW_OPACITY));
  }

  function enforcePreviewWindowProperties(bw, mode = currentMode, { hiddenOpacity = false } = {}) {
    if (!bw || bw.isDestroyed()) return false;
    try {
      if (typeof bw.setIgnoreMouseEvents === "function") {
        bw.setIgnoreMouseEvents(true);
      } else {
        return false;
      }
    } catch (_e) {
      return false;
    }
    try {
      if (typeof bw.setOpacity === "function") {
        bw.setOpacity(hiddenOpacity ? 0 : targetOpacityForMode(mode));
      }
    } catch (_e) {}
    try {
      if (typeof bw.setAlwaysOnTop === "function") {
        bw.setAlwaysOnTop(true, platform === "darwin" ? "floating" : "screen-saver");
      }
    } catch (_e) {}
    try {
      if (typeof bw.setVisibleOnAllWorkspaces === "function") {
        bw.setVisibleOnAllWorkspaces(
          true,
          platform === "darwin"
            ? { visibleOnFullScreen: true, skipTransformProcessType: true }
            : { visibleOnFullScreen: true },
        );
      }
    } catch (_e) {}
    return true;
  }

  function expandForStageShadow(bounds) {
    const b = normalizeRect(bounds);
    if (!b) return null;
    return {
      x: b.x - PREVIEW_STAGE_PAD,
      y: b.y - PREVIEW_STAGE_PAD,
      width: b.width + PREVIEW_STAGE_PAD * 2,
      height: b.height + PREVIEW_STAGE_PAD * 2,
    };
  }

  function applyBoundsStable(bw, bounds) {
    const target = expandForStageShadow(bounds);
    if (!target || !bw || bw.isDestroyed()) return false;
    let nextScaleFactor = null;
    try {
      const disp = screen?.getDisplayMatching?.(target) || screen?.getPrimaryDisplay?.();
      nextScaleFactor = Number.isFinite(Number(disp?.scaleFactor)) ? Number(disp.scaleFactor) : null;
    } catch (_e) {}

    try {
      bw.setBounds(target);
    } catch (_e) {
      return false;
    }

    const scaleChanged = lastScaleFactor !== null && nextScaleFactor !== null && lastScaleFactor !== nextScaleFactor;
    let drifted = false;
    try {
      if (typeof bw.getBounds === "function") {
        drifted = boundsExceedTolerance(bw.getBounds(), target, 2);
      }
    } catch (_e) {}

    if (scaleChanged || drifted) {
      try {
        bw.setBounds(target);
      } catch (_e) {}
    }

    lastScaleFactor = nextScaleFactor;
    lastBounds = normalizeRect(bounds);
    return true;
  }

  function flushPendingPayload() {
    if (!isAlive() || !ready) return;
    if (!desiredVisible) {
      pendingPayload = null;
      try {
        win.webContents.send("aux-preview:clear", { dragId: "", renderSeq: ++nextRenderSeq });
      } catch (_e) {}
      return;
    }
    if (!pendingPayload) return;
    const payload = pendingPayload;
    pendingPayload = null;
    try {
      win.webContents.send("aux-preview:update", payload);
    } catch (_e) {}
  }

  function handleRenderedAck(bw, payload) {
    if (win !== bw || !bw || bw.isDestroyed()) return;
    if (!desiredVisible || !awaitingRenderSeq) return;
    if (!payload || typeof payload !== "object") return;
    const ackDragId = typeof payload.dragId === "string" ? payload.dragId : "";
    const ackSeq = Number(payload.renderSeq);
    if (!ackDragId || ackDragId !== currentDragId) return;
    if (!Number.isFinite(ackSeq) || ackSeq !== awaitingRenderSeq) return;

    awaitingRenderSeq = 0;
    if (!osWindowShown) {
      // Keep opacity=0 across showInactive() so macOS AppKit's initial orderFront
      // constrainFrameRect never visibly snaps a preview window upward near the Dock;
      // immediately re-apply exact pendingBounds while still invisible before revealing.
      if (!enforcePreviewWindowProperties(bw, currentMode, { hiddenOpacity: true })) {
        return;
      }
      if (pendingBounds) {
        applyBoundsStable(bw, pendingBounds);
      }
      try {
        if (typeof bw.showInactive === "function") {
          bw.showInactive();
        } else {
          bw.show();
        }
        osWindowShown = true;
      } catch (_e) {
        return;
      }
    }
    if (pendingBounds) {
      applyBoundsStable(bw, pendingBounds);
    }
    if (!enforcePreviewWindowProperties(bw, currentMode, { hiddenOpacity: false })) {
      return;
    }
    presented = true;
  }

  function attachRenderedListener(bw) {
    const wc = bw?.webContents;
    if (!wc) return;
    if (wc.ipc && typeof wc.ipc.on === "function") {
      wc.ipc.on("aux-preview:rendered", (_event, payload) => {
        handleRenderedAck(bw, payload);
      });
    } else if (typeof wc.on === "function") {
      wc.on("ipc-message", (_event, channel, payload) => {
        if (channel === "aux-preview:rendered") {
          handleRenderedAck(bw, payload);
        }
      });
    }
  }

  function ensureWindow() {
    if (isAlive()) return win;
    if (typeof BrowserWindow !== "function" || !appRoot) return null;

    const previewPath = path.join(appRoot, "bridge", "aux-drag-preview.html");
    const preloadPath = path.join(appRoot, "bridge", "auxDragPreviewPreload.js");

    const bw = new BrowserWindow({
      width: PREVIEW_DEFAULT_WIDTH + PREVIEW_STAGE_PAD * 2,
      height: PREVIEW_DEFAULT_HEIGHT + PREVIEW_STAGE_PAD * 2,
      frame: false,
      transparent: true,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: "#00000000",
      ...(platform === "darwin" ? { type: "panel" } : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    try { registerMotionWebContents?.(bw.webContents); } catch (_e) {}
    bw.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    bw.webContents.on("will-navigate", (event, targetUrl) => {
      try {
        const parsed = new URL(String(targetUrl || ""));
        if (parsed.protocol !== "file:" || parsed.pathname !== expectedHtmlPathname()) {
          event.preventDefault();
        }
      } catch (_e) {
        event.preventDefault();
      }
    });
    bw.webContents.on("will-attach-webview", (event) => event.preventDefault());
    bw.webContents.on("render-process-gone", () => {
      if (win === bw) {
        destroy();
      }
    });
    attachRenderedListener(bw);

    win = bw;
    ready = false;
    desiredVisible = false;
    presented = false;
    osWindowShown = false;
    awaitingRenderSeq = 0;

    bw.webContents.once("did-finish-load", () => {
      if (win !== bw || bw.isDestroyed()) return;
      ready = true;
      flushPendingPayload();
    });

    bw.on("closed", () => {
      if (win === bw) {
        win = null;
        ready = false;
        desiredVisible = false;
        presented = false;
        osWindowShown = false;
        awaitingRenderSeq = 0;
        currentDragId = "";
        currentSessionSeq = 0;
        currentMode = PREVIEW_MODES.WINDOW;
        currentTabLeft = null;
        currentTabTop = null;
        currentTabWidth = null;
        currentTabHeight = null;
        lastBounds = null;
        pendingBounds = null;
        pendingPayload = null;
        lastScaleFactor = null;
      }
    });

    enforcePreviewWindowProperties(bw, PREVIEW_MODES.WINDOW, { hiddenOpacity: true });
    void bw.loadFile(previewPath).catch(() => {});
    return bw;
  }

  function show({
    dragId,
    kind = "cobrowser",
    mode = PREVIEW_MODES.WINDOW,
    title,
    url,
    faviconDataUrl = undefined,
    snapshotDataUrl = undefined,
    tabLeft = undefined,
    tabTop = undefined,
    tabWidth = undefined,
    tabHeight = undefined,
    bounds,
  }) {
    clearHideTimer();
    const nextDragId = String(dragId || "");
    if (!nextDragId) return false;

    const bw = ensureWindow();
    if (!bw || bw.isDestroyed()) return false;
    const nextMode = mode === PREVIEW_MODES.CHIP ? PREVIEW_MODES.CHIP : PREVIEW_MODES.WINDOW;

    const normPositiveInt = (val) => {
      const n = Number(val);
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    };
    const normTabLeft = normPositiveInt(tabLeft);
    const normTabTop = normPositiveInt(tabTop);
    const normTabWidth = normPositiveInt(tabWidth);
    const normTabHeight = normPositiveInt(tabHeight);

    const sessionChanged = nextDragId !== currentDragId;
    const modeChanged = nextMode !== currentMode;
    const tabGeometryChanged =
      !sessionChanged &&
      !modeChanged &&
      nextMode === PREVIEW_MODES.WINDOW &&
      (normTabLeft !== currentTabLeft ||
        normTabTop !== currentTabTop ||
        normTabWidth !== currentTabWidth ||
        normTabHeight !== currentTabHeight);
    const wasPresented = presented;
    const needsRenderGate = !wasPresented || sessionChanged || modeChanged || tabGeometryChanged;

    if (!enforcePreviewWindowProperties(bw, nextMode, { hiddenOpacity: needsRenderGate })) {
      return false;
    }

    if (sessionChanged) {
      currentSessionSeq = ++nextSessionSeq;
      if (osWindowShown) {
        try {
          bw.hide();
        } catch (_e) {}
        osWindowShown = false;
      }
    }

    currentDragId = nextDragId;
    currentMode = nextMode;
    if (nextMode === PREVIEW_MODES.WINDOW) {
      currentTabLeft = normTabLeft;
      currentTabTop = normTabTop;
      currentTabWidth = normTabWidth;
      currentTabHeight = normTabHeight;
    } else if (sessionChanged) {
      currentTabLeft = null;
      currentTabTop = null;
      currentTabWidth = null;
      currentTabHeight = null;
    }
    desiredVisible = true;

    const normalizedBounds = bounds ? normalizeRect(bounds) : null;
    if (normalizedBounds) {
      pendingBounds = normalizedBounds;
      lastBounds = normalizedBounds;
    }

    // If switching window <-> chip OR cross-display tab layout compression while OS window
    // is already shown (at opacity 0), pre-apply bounds while invisible so getBounds() matches
    // immediately with zero clipped/shifted frame flash before renderer ACKs `aux-preview:rendered`.
    if (normalizedBounds && (!needsRenderGate || (osWindowShown && (modeChanged || tabGeometryChanged) && !sessionChanged))) {
      applyBoundsStable(bw, normalizedBounds);
    }

    const renderSeq = ++nextRenderSeq;
    if (needsRenderGate) {
      presented = false;
      awaitingRenderSeq = renderSeq;
    } else {
      awaitingRenderSeq = 0;
    }

    const theme = effectiveAppearanceIsDark?.() ? "dark" : "light";
    // Session isolation: whenever a new drag session starts (even inside a prior 240ms
    // deferred-hide window), ALWAYS force snapshotDataUrl & faviconDataUrl to null if not
    // yet ready so the preview renderer immediately wipes any previous tab's media from DOM & memory!
    const validSnap =
      typeof snapshotDataUrl === "string" && snapshotDataUrl.startsWith("data:image/")
        ? snapshotDataUrl
        : null;
    const validFavicon =
      typeof faviconDataUrl === "string" && faviconDataUrl.startsWith("data:image/")
        ? faviconDataUrl
        : null;
    const msg = {
      dragId: nextDragId,
      kind: String(kind || "cobrowser"),
      renderSeq,
      sessionSeq: currentSessionSeq,
      mode: nextMode,
      theme,
      platform,
      title: String(title || ""),
      url: String(url || ""),
      ...(Number.isFinite(Number(tabLeft)) && Number(tabLeft) > 0 ? { tabLeft: Math.round(Number(tabLeft)) } : {}),
      ...(Number.isFinite(Number(tabTop)) && Number(tabTop) > 0 ? { tabTop: Math.round(Number(tabTop)) } : {}),
      ...(Number.isFinite(Number(tabWidth)) && Number(tabWidth) > 0 ? { tabWidth: Math.round(Number(tabWidth)) } : {}),
      ...(Number.isFinite(Number(tabHeight)) && Number(tabHeight) > 0 ? { tabHeight: Math.round(Number(tabHeight)) } : {}),
      ...(sessionChanged || faviconDataUrl !== undefined ? { faviconDataUrl: validFavicon } : {}),
      ...(sessionChanged || snapshotDataUrl !== undefined ? { snapshotDataUrl: validSnap } : {}),
    };

    if (ready) {
      try {
        bw.webContents.send("aux-preview:update", msg);
      } catch (_e) {}
    } else {
      pendingPayload = sessionChanged ? msg : { ...(pendingPayload || {}), ...msg };
    }

    // NOTE: When `needsRenderGate` is true, `bw.showInactive()` / non-zero opacity reveal
    // is strictly gated on `handleRenderedAck` receiving `aux-preview:rendered` for
    // `(nextDragId, renderSeq)` — guaranteeing async IPC can NEVER flash stale DOM frames.
    return true;
  }

  function updateFavicon(dragId, faviconDataUrl) {
    const targetId = String(dragId || "");
    if (!targetId || targetId !== currentDragId) return false;
    if (!isAlive() || !desiredVisible) return false;
    const validFavicon =
      typeof faviconDataUrl === "string" && faviconDataUrl.startsWith("data:image/")
        ? faviconDataUrl
        : null;
    if (ready) {
      try {
        win.webContents.send("aux-preview:update", {
          dragId: targetId,
          sessionSeq: currentSessionSeq,
          faviconOnly: true,
          faviconDataUrl: validFavicon,
        });
      } catch (_e) {}
    } else if (pendingPayload && pendingPayload.dragId === targetId) {
      pendingPayload = { ...pendingPayload, faviconDataUrl: validFavicon };
    }
    return true;
  }

  function updateSnapshot(dragId, snapshotDataUrl) {
    const targetId = String(dragId || "");
    if (!targetId || targetId !== currentDragId) return false;
    if (!isAlive() || !desiredVisible) return false;
    const validSnap =
      typeof snapshotDataUrl === "string" && snapshotDataUrl.startsWith("data:image/")
        ? snapshotDataUrl
        : null;
    if (ready) {
      try {
        win.webContents.send("aux-preview:update", {
          dragId: targetId,
          sessionSeq: currentSessionSeq,
          snapshotOnly: true,
          snapshotDataUrl: validSnap,
        });
      } catch (_e) {}
    } else if (pendingPayload && pendingPayload.dragId === targetId) {
      // Preserve full initial payload (do NOT tag as snapshotOnly) so did-finish-load
      // renders title, url, AND the freshly captured in-memory snapshot atomically.
      pendingPayload = { ...pendingPayload, snapshotDataUrl: validSnap };
    }
    return true;
  }

  function move(bounds) {
    if (!isAlive() || !desiredVisible || !bounds) return false;
    const normalized = normalizeRect(bounds);
    if (!normalized) return false;
    pendingBounds = normalized;
    lastBounds = normalized;
    if (!osWindowShown) {
      // Still gated awaiting `aux-preview:rendered`; store latest bounds so the window
      // opens directly at the exact latest cursor position with zero jump.
      return true;
    }
    return applyBoundsStable(win, normalized);
  }

  function hide({ clearImage = true, deferMs = 0, expectedDragId = "" } = {}) {
    clearHideTimer();
    const targetId = String(expectedDragId || currentDragId || "");
    const doHide = () => {
      hideTimer = null;
      // Never let a deferred hide from an older drag session clobber a newly started session!
      if (expectedDragId && currentDragId && currentDragId !== targetId) {
        return;
      }
      const clearSeq = ++nextRenderSeq;
      desiredVisible = false;
      presented = false;
      awaitingRenderSeq = 0;
      pendingBounds = null;
      if (!isAlive()) {
        osWindowShown = false;
        if (clearImage) {
          pendingPayload = null;
          currentDragId = "";
          currentSessionSeq = 0;
          currentMode = PREVIEW_MODES.WINDOW;
          currentTabLeft = null;
          currentTabTop = null;
          currentTabWidth = null;
          currentTabHeight = null;
        }
        return;
      }
      try {
        if (typeof win.setOpacity === "function") win.setOpacity(0);
      } catch (_e) {}
      if (osWindowShown) {
        try {
          win.hide();
        } catch (_e) {}
        osWindowShown = false;
      }
      if (clearImage && ready) {
        try {
          win.webContents.send("aux-preview:clear", { dragId: targetId, renderSeq: clearSeq });
        } catch (_e) {}
      }
      if (clearImage) {
        pendingPayload = null;
        currentDragId = "";
        currentSessionSeq = 0;
        currentMode = PREVIEW_MODES.WINDOW;
        currentTabLeft = null;
        currentTabTop = null;
        currentTabWidth = null;
        currentTabHeight = null;
      }
    };

    // Only honor deferred handoff hide when the preview is actually presented on screen;
    // if still gated awaiting first render, cancel immediately so a late ACK cannot pop up post-drop.
    if (Number.isFinite(Number(deferMs)) && Number(deferMs) > 0 && osWindowShown && presented) {
      hideTimer = setTimeout(doHide, Number(deferMs));
      if (hideTimer.unref) hideTimer.unref();
      return true;
    }
    doHide();
    return true;
  }

  function destroy() {
    clearHideTimer();
    nextRenderSeq += 1;
    pendingPayload = null;
    pendingBounds = null;
    currentDragId = "";
    currentSessionSeq = 0;
    currentMode = PREVIEW_MODES.WINDOW;
    currentTabLeft = null;
    currentTabTop = null;
    currentTabWidth = null;
    currentTabHeight = null;
    desiredVisible = false;
    presented = false;
    osWindowShown = false;
    awaitingRenderSeq = 0;
    ready = false;
    if (isAlive()) {
      const bw = win;
      win = null;
      try {
        bw.destroy();
      } catch (_e) {}
    } else {
      win = null;
    }
  }

  return {
    warm: ensureWindow,
    show,
    updateSnapshot,
    updateFavicon,
    move,
    hide,
    destroy,
    isVisible: () => desiredVisible && isAlive(),
    isPresented: () => presented && desiredVisible && isAlive(),
    isPreviewWindow: (bw) => Boolean(bw && win && bw === win),
    getWindow: () => (isAlive() ? win : null),
    getLastBounds: () => (lastBounds ? { ...lastBounds } : null),
    getCurrentDragId: () => currentDragId,
    getCurrentMode: () => (desiredVisible && isAlive() ? currentMode : PREVIEW_MODES.NONE),
  };
}

module.exports = {
  createAuxDragPreviewController,
  PREVIEW_STAGE_PAD,
};
