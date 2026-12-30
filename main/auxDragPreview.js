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
 * 1. Never persists or uploads webpage screenshots; clears image memory on every `hide()`.
 * 2. Fail-closed click-through (`setIgnoreMouseEvents(true)`) + `focusable: false` +
 *    `showInactive()` so the preview never steals focus or intercepts underlying
 *    window / chat-area hit-testing.
 * 3. macOS fullscreen-safe (`visibleOnFullScreen: true, skipTransformProcessType: true`
 *    + `type: 'panel'`); Windows mixed-DPI cross-display double-`setBounds` stabilization.
 */
function createAuxDragPreviewController({
  BrowserWindow,
  screen,
  appRoot,
  platform = process.platform,
  effectiveAppearanceIsDark = () => false,
  opacity = PREVIEW_OPACITY,
} = {}) {
  let win = null;
  let ready = false;
  let visible = false;
  let currentDragId = "";
  let currentMode = PREVIEW_MODES.WINDOW;
  let lastScaleFactor = null;
  let lastBounds = null;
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

  function enforcePreviewWindowProperties(bw, mode = currentMode) {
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
        const targetOpacity = mode === PREVIEW_MODES.CHIP
          ? CHIP_OPACITY
          : Math.max(0.1, Math.min(1, Number(opacity) || PREVIEW_OPACITY));
        bw.setOpacity(targetOpacity);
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
    if (!isAlive() || !ready || !pendingPayload) return;
    try {
      win.webContents.send("aux-preview:update", pendingPayload);
    } catch (_e) {}
    pendingPayload = null;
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

    win = bw;
    ready = false;
    visible = false;

    bw.webContents.once("did-finish-load", () => {
      if (win !== bw || bw.isDestroyed()) return;
      ready = true;
      flushPendingPayload();
    });

    bw.on("closed", () => {
      if (win === bw) {
        win = null;
        ready = false;
        visible = false;
        currentDragId = "";
        currentMode = PREVIEW_MODES.WINDOW;
        lastBounds = null;
        lastScaleFactor = null;
      }
    });

    enforcePreviewWindowProperties(bw);
    void bw.loadFile(previewPath).catch(() => {});
    return bw;
  }

  function show({
    dragId,
    mode = PREVIEW_MODES.WINDOW,
    title,
    url,
    faviconDataUrl = undefined,
    snapshotDataUrl = undefined,
    bounds,
  }) {
    clearHideTimer();
    const bw = ensureWindow();
    if (!bw || bw.isDestroyed()) return false;
    const nextMode = mode === PREVIEW_MODES.CHIP ? PREVIEW_MODES.CHIP : PREVIEW_MODES.WINDOW;
    if (!enforcePreviewWindowProperties(bw, nextMode)) return false;

    const nextDragId = String(dragId || "");
    const sessionChanged = nextDragId !== currentDragId;
    currentDragId = nextDragId;
    currentMode = nextMode;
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
      mode: nextMode,
      theme,
      platform,
      title: String(title || ""),
      url: String(url || ""),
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

    if (bounds) {
      applyBoundsStable(bw, bounds);
    }

    if (!visible) {
      try {
        if (typeof bw.showInactive === "function") {
          bw.showInactive();
        } else {
          bw.show();
        }
        visible = true;
      } catch (_e) {
        return false;
      }
    }
    return true;
  }

  function updateFavicon(dragId, faviconDataUrl) {
    const targetId = String(dragId || "");
    if (!targetId || targetId !== currentDragId) return false;
    if (!isAlive()) return false;
    const validFavicon =
      typeof faviconDataUrl === "string" && faviconDataUrl.startsWith("data:image/")
        ? faviconDataUrl
        : null;
    if (ready) {
      try {
        win.webContents.send("aux-preview:update", {
          dragId: targetId,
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
    if (!isAlive()) return false;
    const validSnap =
      typeof snapshotDataUrl === "string" && snapshotDataUrl.startsWith("data:image/")
        ? snapshotDataUrl
        : null;
    if (ready) {
      try {
        win.webContents.send("aux-preview:update", {
          dragId: targetId,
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
    if (!isAlive() || !visible || !bounds) return false;
    return applyBoundsStable(win, bounds);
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
      if (!isAlive()) {
        visible = false;
        if (clearImage) currentDragId = "";
        return;
      }
      if (clearImage && ready) {
        try {
          win.webContents.send("aux-preview:clear", { dragId: targetId });
        } catch (_e) {}
      }
      if (clearImage) {
        pendingPayload = null;
        currentDragId = "";
        currentMode = PREVIEW_MODES.WINDOW;
      }
      if (visible) {
        try {
          win.hide();
        } catch (_e) {}
        visible = false;
      }
    };

    if (Number.isFinite(Number(deferMs)) && Number(deferMs) > 0) {
      hideTimer = setTimeout(doHide, Number(deferMs));
      if (hideTimer.unref) hideTimer.unref();
      return true;
    }
    doHide();
    return true;
  }

  function destroy() {
    clearHideTimer();
    pendingPayload = null;
    currentDragId = "";
    visible = false;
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
    isVisible: () => visible && isAlive(),
    isPreviewWindow: (bw) => Boolean(bw && win && bw === win),
    getWindow: () => (isAlive() ? win : null),
    getLastBounds: () => (lastBounds ? { ...lastBounds } : null),
    getCurrentDragId: () => currentDragId,
    getCurrentMode: () => (visible && isAlive() ? currentMode : PREVIEW_MODES.NONE),
  };
}

module.exports = {
  createAuxDragPreviewController,
  PREVIEW_STAGE_PAD,
};
