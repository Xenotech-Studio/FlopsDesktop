"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { createAuxWorkspaceState, MAIN_HOST_ID } = require("./auxWorkspaceState");

const AUX_ROUTE_HASH = "aux-workspace";
const DEFAULT_DEV_SERVER_ORIGIN = "http://localhost:4000";

const DEFAULT_AUX_WIDTH = 980;
const DEFAULT_AUX_HEIGHT = 720;
const MIN_AUX_WIDTH = 460;
const MIN_AUX_HEIGHT = 360;
const DRAG_STALE_TIMEOUT_MS = 30000;
const DEFAULT_ACCEPTED_DROP_GRACE_MS = 600;

function pointInRect(pt, rect) {
  if (!pt || !rect) return false;
  const x = Number(pt.x);
  const y = Number(pt.y);
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= rect.x &&
    x <= rect.x + rect.width &&
    y >= rect.y &&
    y <= rect.y + rect.height
  );
}

function clampWindowBoundsToDisplay(screen, rawBounds) {
  const width = Math.max(MIN_AUX_WIDTH, Math.round(Number(rawBounds?.width) || DEFAULT_AUX_WIDTH));
  const height = Math.max(MIN_AUX_HEIGHT, Math.round(Number(rawBounds?.height) || DEFAULT_AUX_HEIGHT));
  let x = Math.round(Number(rawBounds?.x));
  let y = Math.round(Number(rawBounds?.y));
  try {
    const refPoint = Number.isFinite(x) && Number.isFinite(y)
      ? { x, y }
      : screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(refPoint) || screen.getPrimaryDisplay();
    const wa = display?.workArea || { x: 0, y: 0, width: 1440, height: 900 };
    const finalW = Math.min(width, wa.width);
    const finalH = Math.min(height, wa.height);
    if (!Number.isFinite(x)) x = Math.round(wa.x + (wa.width - finalW) / 2);
    if (!Number.isFinite(y)) y = Math.round(wa.y + (wa.height - finalH) / 2);
    x = Math.max(wa.x, Math.min(x, wa.x + wa.width - finalW));
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - finalH));
    return { x, y, width: finalW, height: finalH };
  } catch (_e) {
    return {
      x: Number.isFinite(x) ? x : 120,
      y: Number.isFinite(y) ? y : 100,
      width,
      height,
    };
  }
}

function createAuxWorkspaceManager() {
  const state = createAuxWorkspaceState();
  // auxWindowId -> { id, bw, viewportBounds, ready, visible, closing, zOrder, hiddenForBackground }
  const hostWindows = new Map();
  let zOrderCounter = 1;
  let mainZOrder = 1;
  const observedMainWindows = new WeakSet();
  let deps = null;
  let ipcRegistered = false;
  let shuttingDown = false;
  let nativeThemeHooked = false;
  let dragTimeoutHandle = null;
  let acceptedDropGraceHandle = null;
  let relayRpcSeq = 0;
  const pendingMainRelays = new Map(); // reqId -> { resolve, timer }

  function expectedStaticAuxShellPathname() {
    if (!deps?.appRoot) return "";
    try {
      return new URL(pathToFileURL(path.join(deps.appRoot, "bridge", "aux-workspace-window.html")).href).pathname;
    } catch (_e) {
      return "";
    }
  }

  function expectedPackagedIndexPathname() {
    if (!deps?.appRoot) return "";
    try {
      return new URL(pathToFileURL(path.join(deps.appRoot, "dist", "index.html")).href).pathname;
    } catch (_e) {
      return "";
    }
  }

  function isAuxRouteHash(rawHash) {
    const clean = String(rawHash || "").replace(/^#\/?/, "");
    return clean === AUX_ROUTE_HASH;
  }

  function isAuxShellUrl(rawUrl) {
    try {
      const parsed = new URL(String(rawUrl || ""));
      // 1. Packaged / built React app entry (`dist/index.html#/aux-workspace`)
      const distPath = expectedPackagedIndexPathname();
      if (distPath && parsed.protocol === "file:" && parsed.pathname === distPath && isAuxRouteHash(parsed.hash)) {
        return true;
      }
      // 2. Development webpack-dev-server React entry (`http://localhost:4000/...#/aux-workspace`)
      const isPackaged = Boolean(deps?.app?.isPackaged);
      const devOrigin = String(deps?.devServerOrigin || DEFAULT_DEV_SERVER_ORIGIN);
      if (!isPackaged && parsed.origin === devOrigin && parsed.pathname === "/" && isAuxRouteHash(parsed.hash)) {
        return true;
      }
      // 3. Static HTML fallback (`bridge/aux-workspace-window.html`, used when offline/headless without dev server)
      const staticPath = expectedStaticAuxShellPathname();
      if (staticPath && parsed.protocol === "file:" && parsed.pathname === staticPath) {
        return true;
      }
      return false;
    } catch (_e) {
      return false;
    }
  }

  function observeMainWindowFocus(mw) {
    if (!mw || mw.isDestroyed() || observedMainWindows.has(mw)) return;
    observedMainWindows.add(mw);
    mw.on("focus", () => {
      mainZOrder = ++zOrderCounter;
    });
    if (mw.isFocused?.()) mainZOrder = ++zOrderCounter;
  }

  function getMainWindow() {
    try {
      const mw = deps?.getMainWindow?.();
      if (mw && !mw.isDestroyed()) {
        observeMainWindowFocus(mw);
        return mw;
      }
      return null;
    } catch (_e) {
      return null;
    }
  }

  function ensureMainWindowAvailable() {
    const existing = getMainWindow();
    if (existing) return existing;
    try {
      const created = deps?.ensureMainWindow?.();
      if (created && !created.isDestroyed()) {
        observeMainWindowFocus(created);
        return created;
      }
    } catch (_e) {}
    return getMainWindow();
  }

  /**
   * Strictly verifies BOTH BrowserWindow ownership AND that the webContents has
   * NOT navigated away from `bridge/aux-workspace-window.html`.
   */
  function findAuxIdByWebContents(wc) {
    if (!wc || wc.isDestroyed?.()) return "";
    for (const [auxId, rec] of hostWindows.entries()) {
      if (rec.bw && !rec.bw.isDestroyed() && rec.bw.webContents === wc) {
        let url = "";
        try { url = wc.getURL(); } catch (_e) {}
        if (!isAuxShellUrl(url)) return "";
        return auxId;
      }
    }
    return "";
  }

  function findAuxIdByBrowserWindow(bw) {
    if (!bw) return "";
    for (const [auxId, rec] of hostWindows.entries()) {
      if (rec.bw === bw) return auxId;
    }
    return "";
  }

  function isAuxWindow(bw) {
    return Boolean(findAuxIdByBrowserWindow(bw));
  }

  function isMainCaller(event) {
    if (!event || !event.sender || event.sender.isDestroyed?.()) return false;
    if (event.senderFrame !== event.sender.mainFrame) return false;
    const mw = getMainWindow();
    return Boolean(mw && event.sender === mw.webContents);
  }

  function getAuxCallerId(event) {
    if (!event || !event.sender || event.sender.isDestroyed?.()) return "";
    if (event.senderFrame !== event.sender.mainFrame) return "";
    return findAuxIdByWebContents(event.sender);
  }

  function isTrustedHostWebContents(wc) {
    if (!wc || wc.isDestroyed?.()) return false;
    const mw = getMainWindow();
    if (mw && mw.webContents === wc) return true;
    return Boolean(findAuxIdByWebContents(wc));
  }

  function hasVisibleWindows() {
    for (const rec of hostWindows.values()) {
      if (rec.bw && !rec.bw.isDestroyed() && rec.visible && rec.bw.isVisible()) return true;
    }
    return false;
  }

  function syncMacDockAfterAuxClose() {
    if (process.platform !== "darwin" || !deps?.app?.dock || shuttingDown) return;
    const mw = getMainWindow();
    const mainVisible = Boolean(mw && !mw.isDestroyed() && mw.isVisible());
    if (!mainVisible && !hasVisibleWindows()) {
      try { deps.app.dock.hide(); } catch (_e) {}
    }
  }

  function enrichItem(item) {
    if (!item) return item;
    if (item.kind === "cobrowser" && deps?.browserView?.getAuxWindowSummary) {
      const live = deps.browserView.getAuxWindowSummary(item.itemId);
      if (live) {
        return {
          ...item,
          title: live.title || item.title,
          url: live.url || item.url,
          meta: {
            ...item.meta,
            loading: live.loading,
            canGoBack: live.canGoBack,
            canGoForward: live.canGoForward,
            faviconUrls: live.faviconUrls,
            iconScopeEpoch: live.iconScopeEpoch,
            iconDocSeq: live.iconDocSeq,
            pendingDialog: live.pendingDialog,
            navigationError: live.navigationError || null,
            devtoolsOpen: live.devtoolsOpen,
            special: live.special,
            sharedTabId: live.sharedTabId,
            live: true,
          },
        };
      }
    }
    return item;
  }

  function enrichAuxSnapshot(snap) {
    return {
      ...snap,
      items: (snap.items || []).map(enrichItem),
    };
  }

  function sendAuxSnapshot(auxId) {
    const rec = hostWindows.get(auxId);
    if (!rec || !rec.bw || rec.bw.isDestroyed() || !rec.ready) return;
    const snap = state.getAuxWindowSnapshot(auxId);
    if (!snap) return;
    try {
      rec.bw.webContents.send("aux:state", enrichAuxSnapshot(snap));
    } catch (_e) {}
  }

  function broadcastGlobalStateToMain(extra = null) {
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed()) return;
    try {
      mw.webContents.send("aux:global-state", {
        ...state.getGlobalSnapshot(),
        ...(extra && typeof extra === "object" ? extra : {}),
      });
    } catch (_e) {}
  }

  function broadcastAllAuxSnapshots() {
    for (const auxId of hostWindows.keys()) {
      sendAuxSnapshot(auxId);
    }
  }

  function clearAcceptedDropGraceTimer() {
    if (acceptedDropGraceHandle) {
      clearTimeout(acceptedDropGraceHandle);
      acceptedDropGraceHandle = null;
    }
  }

  function clearDragTimeout() {
    if (dragTimeoutHandle) {
      clearTimeout(dragTimeoutHandle);
      dragTimeoutHandle = null;
    }
    clearAcceptedDropGraceTimer();
  }

  function armDragTimeout(dragId) {
    clearDragTimeout();
    dragTimeoutHandle = setTimeout(() => {
      dragTimeoutHandle = null;
      if (state.clearDragSession(dragId)) {
        broadcastDragState();
      }
    }, DRAG_STALE_TIMEOUT_MS);
    if (dragTimeoutHandle.unref) dragTimeoutHandle.unref();
  }

  function armAcceptedDropGraceTimer(dragId) {
    clearAcceptedDropGraceTimer();
    const graceMs = Number.isFinite(Number(deps?.acceptedDropGraceMs)) && Number(deps.acceptedDropGraceMs) > 0
      ? Number(deps.acceptedDropGraceMs)
      : DEFAULT_ACCEPTED_DROP_GRACE_MS;
    acceptedDropGraceHandle = setTimeout(() => {
      acceptedDropGraceHandle = null;
      const cur = state.getDragSession();
      if (cur && cur.dragId === dragId && state.clearDragSession(dragId)) {
        broadcastDragState();
      }
    }, graceMs);
    if (acceptedDropGraceHandle.unref) acceptedDropGraceHandle.unref();
  }

  function broadcastDragState() {
    const drag = state.getDragSession();
    if (!drag) clearDragTimeout();
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed() || !rec.ready) continue;
      try {
        rec.bw.webContents.send("aux:drag-state", {
          active: Boolean(drag),
          drag,
        });
      } catch (_e) {}
    }
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed()) {
      try {
        mw.webContents.send("aux:drag-state", {
          active: Boolean(drag),
          drag,
        });
      } catch (_e) {}
    }
  }

  function syncTheme() {
    const isDark = typeof deps?.effectiveAppearanceIsDark === "function"
      ? Boolean(deps.effectiveAppearanceIsDark())
      : Boolean(deps?.nativeTheme?.shouldUseDarkColors);
    const theme = isDark ? "dark" : "light";
    const bg = isDark ? "#18181b" : "#ffffff";
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed()) continue;
      try { rec.bw.setBackgroundColor(bg); } catch (_e) {}
      if (rec.ready) {
        try { rec.bw.webContents.send("aux:theme-changed", { theme }); } catch (_e) {}
      }
    }
  }

  function detachAllChildViewsFrom(bw) {
    if (!bw || bw.isDestroyed()) return;
    try {
      const children = [...(bw.contentView?.children || [])];
      for (const child of children) {
        try {
          bw.contentView.removeChildView(child);
        } catch (_e) {}
      }
    } catch (_e) {}
  }

  function destroyAuxBrowserWindow(auxId) {
    const rec = hostWindows.get(auxId);
    if (!rec) return;
    rec.closing = true;
    rec.visible = false;
    hostWindows.delete(auxId);
    const bw = rec.bw;
    if (bw && !bw.isDestroyed()) {
      // Detach live WebContentsViews BEFORE destroying host BrowserWindow!
      detachAllChildViewsFrom(bw);
      try {
        bw.removeAllListeners("close");
        bw.removeAllListeners("closed");
        bw.destroy();
      } catch (_e) {}
    }
    syncMacDockAfterAuxClose();
  }

  function reclaimWholeAuxSafely(auxId, reason = "aux-window-closed") {
    const rec = hostWindows.get(auxId);
    if (rec?.bw && !rec.bw.isDestroyed()) {
      detachAllChildViewsFrom(rec.bw);
    }
    const res = state.reclaimAuxWindow(auxId);
    hostWindows.delete(auxId);
    if ((res.reclaimed || []).length > 0 && !getMainWindow()) {
      ensureMainWindowAvailable();
    }
    deps?.browserView?.applyBounds?.();
    broadcastGlobalStateToMain({
      reclaimedItems: res.reclaimed || [],
      reclaimReason: reason,
    });
    syncMacDockAfterAuxClose();
    return res;
  }

  function createAuxBrowserWindow(auxId, { dropPoint = null, activate = true } = {}) {
    const existing = hostWindows.get(auxId);
    if (existing && existing.bw && !existing.bw.isDestroyed()) {
      return existing;
    }
    const { BrowserWindow, screen, appRoot, getSelectedIconPath, effectiveAppearanceIsDark } = deps;
    const isDark = typeof effectiveAppearanceIsDark === "function" ? Boolean(effectiveAppearanceIsDark()) : false;
    const desiredBounds = dropPoint
      ? {
          x: Math.round(Number(dropPoint.x) - DEFAULT_AUX_WIDTH / 2),
          y: Math.round(Number(dropPoint.y) - 24),
          width: DEFAULT_AUX_WIDTH,
          height: DEFAULT_AUX_HEIGHT,
        }
      : {
          width: DEFAULT_AUX_WIDTH,
          height: DEFAULT_AUX_HEIGHT,
        };
    const bounds = clampWindowBoundsToDisplay(screen, desiredBounds);
    const iconPath = typeof getSelectedIconPath === "function" ? getSelectedIconPath() : "";

    // Explicitly NO `parent: mainWindow`: auxiliary windows are independent
    // non-main windows and must NOT be forcibly hidden/destroyed with mainWindow.
    const bw = new BrowserWindow({
      ...bounds,
      minWidth: MIN_AUX_WIDTH,
      minHeight: MIN_AUX_HEIGHT,
      show: false,
      title: "Flops 辅助窗口",
      backgroundColor: isDark ? "#18181b" : "#ffffff",
      ...(process.platform === "darwin"
        ? {
            frame: true,
            titleBarStyle: "hiddenInset",
            trafficLightPosition: { x: 12, y: 12 },
          }
        : {}),
      ...(process.platform === "win32" ? { frame: false } : {}),
      ...(iconPath ? { icon: iconPath } : {}),
      webPreferences: {
        preload: path.join(appRoot, "bridge", "auxWorkspacePreload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    // Hard security boundary (B2): aux shell webContents may NEVER navigate away
    // from bridge/aux-workspace-window.html, open popups, attach webviews, or zoom.
    bw.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    bw.webContents.on("will-navigate", (event, targetUrl) => {
      if (!isAuxShellUrl(targetUrl)) {
        event.preventDefault();
      }
    });
    bw.webContents.on("will-attach-webview", (event) => {
      event.preventDefault();
    });
    bw.webContents.on("did-finish-load", () => {
      if (bw.isDestroyed()) return;
      try {
        void Promise.resolve(bw.webContents.setVisualZoomLevelLimits(1, 1)).catch(() => {});
        bw.webContents.setZoomFactor(1);
      } catch (_e) {}
    });

    const rec = {
      id: auxId,
      bw,
      viewportBounds: null,
      ready: false,
      visible: false,
      closing: false,
      hiddenForBackground: false,
      zOrder: ++zOrderCounter,
      activateOnReady: activate !== false,
    };
    hostWindows.set(auxId, rec);

    // Shell renderer crash recovery: safely detach live CoBrowser views and reclaim to main!
    bw.webContents.on("render-process-gone", () => {
      if (rec.closing || shuttingDown) return;
      rec.closing = true;
      rec.visible = false;
      reclaimWholeAuxSafely(auxId, "aux-renderer-gone");
      if (!bw.isDestroyed()) {
        try { bw.destroy(); } catch (_e) {}
      }
    });

    bw.on("focus", () => {
      rec.zOrder = ++zOrderCounter;
    });
    bw.on("show", () => {
      rec.visible = true;
      rec.hiddenForBackground = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("hide", () => {
      // On macOS, AppKit occlusion notifications can emit `hide` while bw.isVisible() is still true.
      // Ignore phantom occlusion hides; genuine hides have bw.isVisible() === false synchronously.
      if (!bw.isDestroyed() && bw.isVisible()) return;
      rec.visible = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("minimize", () => {
      rec.visible = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("restore", () => {
      rec.visible = true;
      deps?.browserView?.applyBounds?.();
    });

    if (process.platform === "win32") {
      const sendMax = () => {
        if (!bw.isDestroyed()) {
          try {
            bw.webContents.send("app:window-maximized-state", { isMaximized: bw.isMaximized() });
          } catch (_e) {}
        }
      };
      bw.on("maximize", sendMax);
      bw.on("unmaximize", sendMax);
    }

    // Safe temporary default: closing an aux window NEVER destroys live pages.
    bw.on("close", () => {
      if (rec.closing || shuttingDown) return;
      rec.closing = true;
      rec.visible = false;
      reclaimWholeAuxSafely(auxId, "aux-window-closed");
    });

    bw.on("closed", () => {
      if (!rec.closing && !shuttingDown) {
        rec.closing = true;
        rec.visible = false;
        reclaimWholeAuxSafely(auxId, "aux-window-closed");
      } else {
        hostWindows.delete(auxId);
        syncMacDockAfterAuxClose();
      }
    });

    bw.once("ready-to-show", () => {
      if (bw.isDestroyed() || rec.closing) return;
      rec.visible = true;
      if (rec.activateOnReady) {
        try { bw.show(); } catch (_e) {}
      } else {
        try { bw.showInactive(); } catch (_e) {}
      }
      deps?.browserView?.applyBounds?.();
    });

    const themeName = isDark ? "dark" : "light";
    const queryObj = { auxId, platform: process.platform, theme: themeName };
    const distIndexPath = path.join(appRoot, "dist", "index.html");
    const staticHtmlPath = path.join(appRoot, "bridge", "aux-workspace-window.html");

    if (deps?.useStaticAuxShell === true) {
      void bw.loadFile(staticHtmlPath, { query: queryObj });
    } else if (deps?.app?.isPackaged) {
      void bw.loadFile(distIndexPath, { hash: `/${AUX_ROUTE_HASH}`, query: queryObj });
    } else {
      const devOrigin = String(deps?.devServerOrigin || DEFAULT_DEV_SERVER_ORIGIN);
      const qs = new URLSearchParams(queryObj).toString();
      const devUrl = `${devOrigin}/?${qs}#/${AUX_ROUTE_HASH}`;
      let fellBack = false;
      bw.webContents.on("did-fail-load", (_ev, errorCode, _desc, validatedUrl, isMainFrame) => {
        if (!isMainFrame || fellBack || bw.isDestroyed()) return;
        if (String(validatedUrl || "").startsWith(devOrigin) && errorCode !== -3) {
          fellBack = true;
          if (fs.existsSync(distIndexPath)) {
            void bw.loadFile(distIndexPath, { hash: `/${AUX_ROUTE_HASH}`, query: queryObj });
          } else {
            void bw.loadFile(staticHtmlPath, { query: queryObj });
          }
        }
      });
      void bw.loadURL(devUrl);
    }

    return rec;
  }

  function validateTransfer({ kind, itemId, ownerConversationId }) {
    const k = String(kind || "").trim().toLowerCase();
    const id = String(itemId || "").trim();
    const owner = String(ownerConversationId || "").trim();
    if (!k || !id) {
      return { ok: false, blocked: true, reason: "invalid_item", userMessage: "无效的标签页标识。" };
    }
    if (!owner) {
      return {
        ok: false,
        blocked: true,
        reason: "missing_owner_conversation",
        userMessage: "缺少标签所属对话，已阻止迁移以避免归属丢失。",
      };
    }
    if (k === "cobrowser") {
      const check = deps?.browserView?.isWindowAuxEligible?.(id);
      if (!check || !check.ok) {
        return {
          ok: false,
          blocked: true,
          reason: "cobrowser_not_live",
          userMessage:
            check?.blockedReason ||
            "该 CoBrowser 标签暂无本机存活 WebContentsView，已阻止拖出以避免重建丢状态。",
        };
      }
      const realOwner = check.summary.ownerConversationId;
      if (realOwner && realOwner !== owner) {
        return {
          ok: false,
          blocked: true,
          reason: "owner_mismatch",
          userMessage: "标签实际所属对话与请求不一致，已阻止操作以防止跨对话串归属。",
        };
      }
      return {
        ok: true,
        ownerConversationId: realOwner || owner,
        title: check.summary.title,
        url: check.summary.url,
        meta: {
          loading: check.summary.loading,
          canGoBack: check.summary.canGoBack,
          canGoForward: check.summary.canGoForward,
          faviconUrls: check.summary.faviconUrls,
          iconScopeEpoch: check.summary.iconScopeEpoch,
          iconDocSeq: check.summary.iconDocSeq,
          pendingDialog: check.summary.pendingDialog,
          navigationError: check.summary.navigationError || null,
          devtoolsOpen: check.summary.devtoolsOpen,
          sharedTabId: check.summary.sharedTabId,
          special: check.summary.special,
          live: true,
        },
      };
    }
    if (k === "cocoder") {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_lossless_not_ready",
        userMessage:
          "CoCoder 编辑器/终端标签暂未开放跨窗迁移（需保护未保存缓冲与实时 PTY 终端连接，避免数据丢失）。",
      };
    }
    if (k === "cowriter") {
      return {
        ok: false,
        blocked: true,
        reason: "cowriter_lossless_not_ready",
        userMessage:
          "CoWriter 文档标签暂未开放跨窗迁移（需避免丢失本地撤销栈、未落盘草稿或 iframe 内嵌页面状态）。",
      };
    }
    return {
      ok: false,
      blocked: true,
      reason: "unsupported_kind",
      userMessage: `暂不支持将 ${k} 类型标签无损迁出到独立辅助窗口。`,
    };
  }

  function detachOrMoveItem({
    kind,
    itemId,
    ownerConversationId,
    targetAuxWindowId = "",
    dropPoint = null,
    activateWindow = true,
    activateInAux = true,
    syncConversation = false,
  } = {}) {
    const validated = validateTransfer({ kind, itemId, ownerConversationId });
    if (!validated.ok) return validated;

    const placed = state.placeItemInAux({
      kind,
      itemId,
      ownerConversationId: validated.ownerConversationId,
      targetAuxWindowId,
      title: validated.title,
      url: validated.url,
      meta: validated.meta,
      canLosslessTransfer: true,
      activateInAux: Boolean(activateInAux),
    });
    if (!placed.ok) return placed;

    const auxRec = createAuxBrowserWindow(placed.targetAuxWindowId, {
      dropPoint,
      activate: activateWindow,
    });

    for (const emptyId of placed.emptiedAuxWindowIds || []) {
      destroyAuxBrowserWindow(emptyId);
    }

    if (syncConversation) {
      syncActiveConversation({
        conversationId: validated.ownerConversationId,
        sourceWindowId: placed.targetAuxWindowId,
        userInitiated: true,
      });
    }

    deps?.browserView?.applyBounds?.();
    broadcastAllAuxSnapshots();
    broadcastGlobalStateToMain();

    if (activateWindow && !placed.isNewWindow && auxRec.bw && !auxRec.bw.isDestroyed()) {
      try {
        if (auxRec.bw.isMinimized()) auxRec.bw.restore();
        auxRec.bw.show();
        auxRec.bw.focus();
      } catch (_e) {}
    }

    return {
      ok: true,
      auxWindowId: placed.targetAuxWindowId,
      itemKey: placed.itemKey,
      ownerConversationId: placed.ownerConversationId,
      isNewWindow: placed.isNewWindow,
      emptiedAuxWindowIds: placed.emptiedAuxWindowIds,
    };
  }

  function validateReclaim(rec) {
    if (!rec) {
      return { ok: false, blocked: true, reason: "item_not_in_aux", userMessage: "未找到待收回的标签页。" };
    }
    if (rec.kind === "cobrowser") {
      return { ok: true };
    }
    // Future / unimplemented collaborative editor kinds must fail closed instead of destroying unsaved state.
    return {
      ok: false,
      blocked: true,
      reason: "lossless_reclaim_unavailable",
      userMessage: `暂不支持将 ${rec.kind} 类型标签无损收回，已安全保留以防丢失未保存内容。`,
    };
  }

  function reclaimItemToMain({ kind, itemId, itemKey, activateInMain = true } = {}) {
    const existing = itemKey
      ? Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === itemKey)
      : state.getItemPlacement(kind, itemId);
    if (!existing) return { ok: false, reason: "item_not_in_aux" };

    const reclaimCheck = validateReclaim(existing);
    if (!reclaimCheck.ok) return reclaimCheck;

    // Ensure main window exists so reclaimed page never becomes a headless orphan!
    if (!getMainWindow()) {
      ensureMainWindowAvailable();
    }

    const auxRec = hostWindows.get(existing.hostWindowId);
    const res = state.reclaimItemToMain({ itemKey: existing.itemKey });
    if (!res.ok) return res;

    for (const emptyId of res.emptiedAuxWindowIds || []) {
      destroyAuxBrowserWindow(emptyId);
    }
    if (auxRec && auxRec.bw && !auxRec.bw.isDestroyed() && hostWindows.has(existing.hostWindowId)) {
      sendAuxSnapshot(existing.hostWindowId);
    }

    if (activateInMain && res.kind === "cobrowser" && deps?.browserView?.execCommand) {
      void deps.browserView
        .execCommand("tab.activate", { id: res.itemId }, { origin: "user", conversationId: res.ownerConversationId })
        .catch(() => {});
    }

    deps?.browserView?.applyBounds?.();
    broadcastAllAuxSnapshots();
    broadcastGlobalStateToMain({
      reclaimedItems: [
        {
          itemKey: res.itemKey,
          kind: res.kind,
          itemId: res.itemId,
          ownerConversationId: res.ownerConversationId,
        },
      ],
      activateInMain: Boolean(activateInMain),
      reclaimReason: "user-reclaim",
    });

    return { ok: true, ...res };
  }

  function reclaimConversationToMain({ auxWindowId, conversationId, activateInMain = true } = {}) {
    const auxId = String(auxWindowId || "").trim();
    const convId = String(conversationId || "").trim();
    if (!auxId || !convId) {
      return { ok: false, reason: "invalid_args", reclaimed: [], blockedItems: [] };
    }
    const auxSnapBefore = state.getAuxWindowSnapshot(auxId);
    if (!auxSnapBefore || !auxSnapBefore.conversations.some((c) => c.conversationId === convId)) {
      return { ok: false, reason: "conversation_not_in_aux", reclaimed: [], blockedItems: [] };
    }

    if (!getMainWindow()) {
      ensureMainWindowAvailable();
    }

    const res = state.reclaimConversationInAux(auxId, convId, {
      canReclaimItem: validateReclaim,
    });
    if (!res.reclaimed?.length && res.blocked) {
      return res;
    }

    for (const emptyId of res.emptiedAuxWindowIds || []) {
      destroyAuxBrowserWindow(emptyId);
    }

    const reclaimed = res.reclaimed || [];
    if (reclaimed.length > 0) {
      if (activateInMain && deps?.browserView?.execCommand) {
        const preferred =
          reclaimed.find((r) => r.itemKey === res.previousActiveItemKey && r.kind === "cobrowser") ||
          reclaimed.find((r) => r.kind === "cobrowser");
        if (preferred) {
          void deps.browserView
            .execCommand(
              "tab.activate",
              { id: preferred.itemId },
              { origin: "user", conversationId: preferred.ownerConversationId },
            )
            .catch(() => {});
        }
      }
      deps?.browserView?.applyBounds?.();
      broadcastAllAuxSnapshots();
      broadcastGlobalStateToMain({
        reclaimedItems: reclaimed,
        activateInMain: Boolean(activateInMain),
        reclaimReason: "user-reclaim-conversation",
      });
    }

    return res;
  }

  function syncActiveConversation({ conversationId, sourceWindowId = MAIN_HOST_ID, userInitiated = true } = {}) {
    const res = state.setActiveConversation({ conversationId, sourceWindowId, userInitiated });
    if (!res.ok) return res;
    if (!res.changed) return res;

    // Passive dispatch: NEVER call focus() or show() on any target window!
    for (const target of res.targets) {
      if (target.windowId === MAIN_HOST_ID) {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
          try {
            mw.webContents.send("aux:conversation-sync", {
              conversationId: res.activeConversationId,
              seq: res.seq,
              sourceWindowId: res.sourceWindowId,
              stealFocus: false,
              clearUnread: false,
            });
          } catch (_e) {}
        }
      } else {
        sendAuxSnapshot(target.windowId);
      }
    }

    if (sourceWindowId && sourceWindowId !== MAIN_HOST_ID) {
      sendAuxSnapshot(sourceWindowId);
    }
    broadcastGlobalStateToMain();
    deps?.browserView?.applyBounds?.();
    return res;
  }

  /**
   * Unified Z-order window hit-testing INCLUDING `mainWindow` AND `sourceWindowId`.
   * Never skips the source window, preventing background windows from stealing
   * drops that actually landed inside the foreground source window!
   */
  function findTopWindowAtPoint(screenPoint) {
    if (!screenPoint) return null;
    const candidates = [];
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed() || !rec.visible || !rec.bw.isVisible()) continue;
      try {
        candidates.push({
          windowId: rec.id,
          kind: "aux",
          bw: rec.bw,
          zOrder: rec.zOrder,
          focused: Boolean(rec.bw.isFocused?.()),
          bounds: rec.bw.getBounds(),
        });
      } catch (_e) {}
    }
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed() && mw.isVisible()) {
      try {
        candidates.push({
          windowId: MAIN_HOST_ID,
          kind: "main",
          bw: mw,
          zOrder: mainZOrder,
          focused: Boolean(mw.isFocused?.()),
          bounds: mw.getBounds(),
        });
      } catch (_e) {}
    }
    candidates.sort((a, b) => (b.zOrder - a.zOrder) || (Number(b.focused) - Number(a.focused)));
    for (const c of candidates) {
      if (pointInRect(screenPoint, c.bounds)) return c;
    }
    return null;
  }

  function acceptExternalDropOnAux(targetAuxId, { dragId = "", activateWindow = true } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) return { ok: true, action: "noop-stale-session" };
    if (session.sourceWindowId === targetAuxId) return { ok: true, action: "noop-same-window" };

    state.clearDragSession(session.dragId);
    broadcastDragState();

    if (session.canLosslessTransfer === false) {
      return {
        ok: false,
        blocked: true,
        action: "blocked",
        reason: session.blockedReason || "lossless_transfer_unavailable",
        userMessage:
          session.blockedReason || "当前标签页暂不支持无损跨窗口迁移，已阻止操作以保护状态。",
      };
    }

    const moved = detachOrMoveItem({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      targetAuxWindowId: targetAuxId,
      activateWindow,
      syncConversation: false,
    });
    return { ...moved, action: moved.ok ? "moved-to-existing-aux-drop" : "blocked" };
  }

  /**
   * Explicit HTML5 drop on mainWindow's CoBrowser reclaim drop overlay / tab strip.
   * Ensures aux -> main drag-back works reliably even when mainWindow hosts a live
   * native WebContentsView (which yields via useBrowserOcclusionClaim during drag).
   */
  function acceptReclaimDropOnMain({ dragId = "", activateInMain = true } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) return { ok: true, action: "noop-stale-session" };
    if (session.sourceWindowId === MAIN_HOST_ID) return { ok: true, action: "noop-same-window" };

    state.clearDragSession(session.dragId);
    broadcastDragState();

    const reclaimed = reclaimItemToMain({
      itemKey: session.itemKey,
      activateInMain,
    });
    return { ...reclaimed, action: reclaimed.ok ? "reclaimed-to-main-drop" : "noop" };
  }

  /**
   * Explicit HTML5 drop on mainWindow's dedicated tear-off drop zone.
   * Enables single-monitor maximized/fullscreen main windows to drag tabs into a new
   * auxiliary window without colliding with tab reorder, Composer drop, or Escape cancel.
   */
  function acceptTearOffDropFromMain({ dragId = "", screenPoint = null, activateWindow = true } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) return { ok: true, action: "noop-stale-session" };
    if (session.sourceWindowId !== MAIN_HOST_ID) return { ok: true, action: "noop-not-main-source" };

    state.clearDragSession(session.dragId);
    broadcastDragState();

    if (session.canLosslessTransfer === false) {
      return {
        ok: false,
        blocked: true,
        action: "blocked",
        reason: session.blockedReason || "lossless_transfer_unavailable",
        userMessage:
          session.blockedReason || "当前标签页暂不支持无损跨窗口迁移，已阻止操作以保护状态。",
      };
    }

    let pt = screenPoint;
    if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) {
      try {
        pt = deps?.screen?.getCursorScreenPoint?.() || null;
      } catch (_e) {
        pt = null;
      }
    }
    const detached = detachOrMoveItem({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      dropPoint: pt,
      activateWindow,
    });
    return { ...detached, action: detached.ok ? "torn-off-via-drop-zone" : "blocked" };
  }

  function completeDrag({
    dragId = "",
    screenPoint = null,
    settledInSource = false,
    cancelled = false,
    activateWindow = true,
  } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) {
      return { ok: true, action: "noop-stale-session" };
    }
    state.clearDragSession(session.dragId);
    broadcastDragState();

    if (cancelled || settledInSource) {
      return { ok: true, action: cancelled ? "noop-cancelled" : "noop-settled-in-source" };
    }

    if (session.canLosslessTransfer === false) {
      return {
        ok: false,
        blocked: true,
        action: "blocked",
        reason: session.blockedReason || "lossless_transfer_unavailable",
        userMessage:
          session.blockedReason || "当前标签页暂不支持无损跨窗口迁移，已阻止操作以保护状态。",
      };
    }

    let pt = screenPoint;
    if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) {
      try {
        pt = deps?.screen?.getCursorScreenPoint?.() || null;
      } catch (_e) {
        pt = null;
      }
    }
    if (!pt) return { ok: true, action: "noop-no-point" };

    // 1. Unified topmost hit check (includes sourceWindowId!).
    // If cursor landed inside the foreground source window itself -> safe NO-OP!
    const topHit = findTopWindowAtPoint(pt);
    if (topHit && topHit.windowId === session.sourceWindowId) {
      return { ok: true, action: "noop-inside-source-window" };
    }

    // 2. Topmost hit is a DIFFERENT app window -> dock into that window or reclaim to main!
    if (topHit && topHit.kind === "aux" && topHit.windowId !== session.sourceWindowId) {
      const moved = detachOrMoveItem({
        kind: session.kind,
        itemId: session.itemId,
        ownerConversationId: session.ownerConversationId,
        targetAuxWindowId: topHit.windowId,
        dropPoint: pt,
        activateWindow,
        syncConversation: false,
      });
      return { ...moved, action: moved.ok ? "moved-to-existing-aux" : "blocked" };
    }
    if (topHit && topHit.kind === "main" && session.sourceWindowId !== MAIN_HOST_ID) {
      const reclaimed = reclaimItemToMain({
        itemKey: session.itemKey,
        activateInMain: true,
      });
      return { ...reclaimed, action: reclaimed.ok ? "reclaimed-to-main" : "noop" };
    }

    // 3. Dropped on desktop space outside ALL app windows -> tear off!
    if (session.sourceWindowId === MAIN_HOST_ID) {
      // Extra guard: verify cursor is truly outside mainWindow bounds even if mainWindow was hidden.
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed() && mw.isVisible()) {
        try {
          if (pointInRect(pt, mw.getBounds())) {
            return { ok: true, action: "noop-inside-main" };
          }
        } catch (_e) {}
      }
      const detached = detachOrMoveItem({
        kind: session.kind,
        itemId: session.itemId,
        ownerConversationId: session.ownerConversationId,
        dropPoint: pt,
        activateWindow,
      });
      return { ...detached, action: detached.ok ? "torn-off-new-aux" : "blocked" };
    }

    // Source was an aux window and cursor is outside it -> tear off into a new aux window (or reposition if single tab).
    const srcRec = hostWindows.get(session.sourceWindowId);
    if (srcRec?.bw && !srcRec.bw.isDestroyed() && srcRec.visible) {
      try {
        if (pointInRect(pt, srcRec.bw.getBounds())) {
          return { ok: true, action: "noop-inside-source-aux" };
        }
      } catch (_e) {}
    }
    const srcSnap = state.getAuxWindowSnapshot(session.sourceWindowId);
    const totalItemsInSrc = (srcSnap?.conversations || []).reduce((sum, c) => sum + c.itemCount, 0);
    if (totalItemsInSrc <= 1) {
      if (srcRec?.bw && !srcRec.bw.isDestroyed()) {
        const b = srcRec.bw.getBounds();
        const nextBounds = clampWindowBoundsToDisplay(deps.screen, {
          x: pt.x - b.width / 2,
          y: pt.y - 24,
          width: b.width,
          height: b.height,
        });
        try { srcRec.bw.setBounds(nextBounds); } catch (_e) {}
      }
      return { ok: true, action: "repositioned-single-aux" };
    }
    const torn = detachOrMoveItem({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      dropPoint: pt,
      activateWindow,
    });
    return { ...torn, action: torn.ok ? "torn-off-from-aux" : "blocked" };
  }

  function handleSecondaryWindowModW(bw) {
    const auxId = findAuxIdByBrowserWindow(bw);
    if (!auxId) return false;
    const snap = state.getAuxWindowSnapshot(auxId);
    if (snap && snap.presentedItemKey) {
      const targetKey = snap.presentedItemKey;
      // Defer reclaim to next tick so sibling before-input-event listeners (like
      // pageNavigationRelay) in the same EventEmitter tick still see isAuxHosted === true
      // and NEVER leak Mod+W to mainWindow!
      setImmediate(() => {
        reclaimItemToMain({ itemKey: targetKey, activateInMain: false });
      });
      return true;
    }
    // Safe temporary default: when aux is in empty-for-active-conversation state,
    // Mod+W does NOT close the whole window and wipe preserved groups!
    return true;
  }

  function focusAuxWindow(auxId) {
    const rec = hostWindows.get(String(auxId || "").trim());
    if (!rec || !rec.bw || rec.bw.isDestroyed()) return false;
    try {
      if (rec.bw.isMinimized()) rec.bw.restore();
      rec.visible = true;
      rec.hiddenForBackground = false;
      rec.bw.show();
      rec.bw.focus();
      rec.zOrder = ++zOrderCounter;
      return true;
    } catch (_e) {
      return false;
    }
  }

  function hideAllForBackground() {
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed()) continue;
      if (rec.visible || rec.bw.isVisible()) {
        rec.hiddenForBackground = true;
        rec.visible = false;
        try { rec.bw.hide(); } catch (_e) {}
      }
    }
    deps?.browserView?.applyBounds?.();
  }

  function restoreHiddenFromBackground() {
    let restoredAny = false;
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed() || !rec.hiddenForBackground) continue;
      rec.hiddenForBackground = false;
      rec.visible = true;
      try { rec.bw.showInactive(); } catch (_e) {}
      restoredAny = true;
    }
    if (restoredAny) deps?.browserView?.applyBounds?.();
  }

  function requestMainWindowRelay(channel, payload, timeoutMs = 12000) {
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed() || !mw.webContents || mw.webContents.isDestroyed()) {
      return Promise.resolve({ success: false, reason: "unavailable" });
    }
    const reqId = `aux-rpc-${++relayRpcSeq}-${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingMainRelays.delete(reqId);
        resolve({ success: false, reason: "unavailable" });
      }, timeoutMs);
      if (timer.unref) timer.unref();
      pendingMainRelays.set(reqId, { resolve, timer });
      try {
        mw.webContents.send(channel, { reqId, ...payload });
      } catch (_e) {
        clearTimeout(timer);
        pendingMainRelays.delete(reqId);
        resolve({ success: false, reason: "unavailable" });
      }
    });
  }

  function settleMainWindowRelay(reqId, result) {
    const entry = pendingMainRelays.get(String(reqId || ""));
    if (!entry) return false;
    pendingMainRelays.delete(String(reqId || ""));
    clearTimeout(entry.timer);
    entry.resolve(result && typeof result === "object" ? result : { success: false, reason: "unavailable" });
    return true;
  }

  function broadcastExternalWebApi(channel, byAuxMap) {
    for (const [auxId, rec] of hostWindows.entries()) {
      if (!rec.bw || rec.bw.isDestroyed() || !rec.ready) continue;
      const list = byAuxMap instanceof Map ? byAuxMap.get(auxId) || [] : [];
      try {
        rec.bw.webContents.send(channel, list);
      } catch (_e) {}
    }
  }

  const browserViewBridge = {
    getPresentation(wid) {
      const placement = state.getItemPlacement("cobrowser", wid);
      if (!placement) return null;
      const auxId = placement.hostWindowId;
      const rec = hostWindows.get(auxId);
      if (!rec || !rec.bw || rec.bw.isDestroyed()) return null;
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!snap || snap.presentedItemKey !== placement.itemKey) return null;
      const bwShown = Boolean(rec.bw.isVisible() && !rec.bw.isMinimized());
      return {
        auxWindowId: auxId,
        hostWindow: rec.bw,
        bounds: rec.viewportBounds,
        presented: Boolean(rec.visible && bwShown && !rec.closing),
        visible: Boolean(rec.visible && bwShown && rec.viewportBounds && !rec.closing),
        ownerConversationId: placement.ownerConversationId,
      };
    },
    isHosted(wid) {
      return Boolean(state.getItemPlacement("cobrowser", wid));
    },
    getHostAuxId(wid) {
      const placement = state.getItemPlacement("cobrowser", wid);
      return placement && placement.hostWindowId && placement.hostWindowId !== MAIN_HOST_ID
        ? placement.hostWindowId
        : "";
    },
    onShowDocumentAborted(wid, ownerConversationId, requestId) {
      const mw = getMainWindow();
      if (!mw || mw.isDestroyed() || !mw.webContents || mw.webContents.isDestroyed()) return;
      try {
        mw.webContents.send("aux:cancel-showdoc", {
          windowId: String(wid || ""),
          conversationId: String(ownerConversationId || ""),
          requestId: String(requestId || ""),
        });
      } catch (_e) {}
    },
    isConversationHosted(gkey) {
      const snap = state.getGlobalSnapshot();
      return Object.values(snap.placements).some(
        (p) => p.kind === "cobrowser" && p.ownerConversationId === gkey,
      );
    },
    isTrustedHostWebContents(wc) {
      return isTrustedHostWebContents(wc);
    },
    getAuxIdForWebContents(wc) {
      return findAuxIdByWebContents(wc);
    },
    broadcastExternalWebApi,
    onAuxPopupCreated(openerWid, childWid, ownerConvId, { foreground = true } = {}) {
      const p = state.getItemPlacement("cobrowser", openerWid);
      if (!p) return;
      // Dock child popup into the same aux window when opener lives in an aux window!
      // Preserve foreground=false (Cmd/middle-click background tab) without stealing focus or active tab.
      detachOrMoveItem({
        kind: "cobrowser",
        itemId: childWid,
        ownerConversationId: ownerConvId || p.ownerConversationId,
        targetAuxWindowId: p.hostWindowId,
        activateWindow: Boolean(foreground),
        activateInAux: Boolean(foreground),
        syncConversation: false,
      });
    },
    onWindowStateChanged(wid, summary) {
      if (!summary) return;
      const changed = state.updateItemMetadata({
        kind: "cobrowser",
        itemId: wid,
        patch: {
          title: summary.title,
          url: summary.url,
          meta: {
            loading: summary.loading,
            canGoBack: summary.canGoBack,
            canGoForward: summary.canGoForward,
            faviconUrls: summary.faviconUrls,
            iconScopeEpoch: summary.iconScopeEpoch,
            iconDocSeq: summary.iconDocSeq,
            pendingDialog: summary.pendingDialog,
            pendingShowDocument: summary.pendingShowDocument || null,
            navigationError: summary.navigationError || null,
            devtoolsOpen: summary.devtoolsOpen,
            live: true,
          },
        },
      });
      if (changed) {
        const p = state.getItemPlacement("cobrowser", wid);
        if (p) sendAuxSnapshot(p.hostWindowId);
      }
    },
    onDialogChanged(wid, pendingDialog) {
      const p = state.getItemPlacement("cobrowser", wid);
      if (!p) return;
      state.updateItemMetadata({
        kind: "cobrowser",
        itemId: wid,
        patch: { meta: { pendingDialog: pendingDialog || null } },
      });
      sendAuxSnapshot(p.hostWindowId);
    },
    onWindowDestroyed(wid) {
      const removed = state.removeDestroyedItem({ kind: "cobrowser", itemId: wid });
      if (!removed.ok) return;
      for (const emptyId of removed.emptiedAuxWindowIds || []) {
        destroyAuxBrowserWindow(emptyId);
      }
      if (removed.previousHostId && hostWindows.has(removed.previousHostId)) {
        sendAuxSnapshot(removed.previousHostId);
      }
      broadcastGlobalStateToMain();
    },
  };

  function configure(options) {
    deps = { ...(deps || {}), ...(options || {}) };
    if (deps.browserView?.setAuxHostBridge) {
      deps.browserView.setAuxHostBridge(browserViewBridge);
    }
    if (deps.nativeTheme && !nativeThemeHooked) {
      nativeThemeHooked = true;
      deps.nativeTheme.on("updated", () => syncTheme());
    }
    getMainWindow();
  }

  function registerIpcHandlers(ipcMain) {
    if (ipcRegistered || !ipcMain) return;
    ipcRegistered = true;

    ipcMain.handle("aux:get-state", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const snap = state.getAuxWindowSnapshot(auxId);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const reqAux = String(payload?.auxWindowId || "").trim();
      if (reqAux) {
        const snap = state.getAuxWindowSnapshot(reqAux);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      return { ok: true, state: state.getGlobalSnapshot() };
    });

    ipcMain.handle("aux:ready", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      if (rec) {
        rec.ready = true;
        sendAuxSnapshot(auxId);
      }
      return { ok: true, auxWindowId: auxId };
    });

    ipcMain.handle("aux:set-viewport-bounds", (event, bounds) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      if (!rec) return { ok: false, error: "not_found" };
      if (
        bounds &&
        Number.isFinite(Number(bounds.width)) &&
        Number.isFinite(Number(bounds.height)) &&
        Number(bounds.width) > 0 &&
        Number(bounds.height) > 0
      ) {
        rec.viewportBounds = {
          x: Math.round(Number(bounds.x) || 0),
          y: Math.round(Number(bounds.y) || 0),
          width: Math.round(Number(bounds.width)),
          height: Math.round(Number(bounds.height)),
        };
      } else {
        rec.viewportBounds = null;
      }
      deps?.browserView?.applyBounds?.();
      return { ok: true };
    });

    // Main-window ONLY: aux windows cannot overwrite global conversation title map.
    ipcMain.handle("aux:set-conversation-titles", (event, titleMap) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      if (state.setConversationTitles(titleMap)) {
        broadcastAllAuxSnapshots();
      }
      return { ok: true };
    });

    // Main can sync any conversation; an aux window can ONLY sync a conversation
    // that actually belongs to its own `conversations` list!
    ipcMain.handle("aux:sync-conversation", (event, payload) => {
      const cid = String(payload?.conversationId || "").trim();
      if (!cid) return { ok: false, error: "invalid_conversation_id" };
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const snap = state.getAuxWindowSnapshot(auxId);
        const holdsConv = Boolean(snap?.conversations?.some((c) => c.conversationId === cid));
        if (!holdsConv) return { ok: false, error: "forbidden_conversation_not_in_aux" };
        return syncActiveConversation({
          conversationId: cid,
          sourceWindowId: auxId,
          userInitiated: payload?.userInitiated !== false,
        });
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      return syncActiveConversation({
        conversationId: cid,
        sourceWindowId: MAIN_HOST_ID,
        userInitiated: payload?.userInitiated !== false,
      });
    });

    // Main-window ONLY (or aux window moving an item it already owns).
    ipcMain.handle("aux:detach-item", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (!isMainCaller(event)) {
        return { ok: false, error: "forbidden" };
      }
      return detachOrMoveItem({
        kind: payload?.kind,
        itemId: payload?.itemId,
        ownerConversationId: payload?.ownerConversationId,
        targetAuxWindowId: payload?.targetAuxWindowId || "",
        dropPoint: payload?.dropPoint || null,
        activateWindow: payload?.activateWindow !== false,
        syncConversation: Boolean(payload?.syncConversation),
      });
    });

    // Main can reclaim any item; an aux window can ONLY reclaim items it owns!
    ipcMain.handle("aux:reclaim-item", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const existing = payload?.itemKey
          ? Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === payload.itemKey)
          : state.getItemPlacement(payload?.kind, payload?.itemId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (!isMainCaller(event)) {
        return { ok: false, error: "forbidden" };
      }
      return reclaimItemToMain({
        kind: payload?.kind,
        itemId: payload?.itemId,
        itemKey: payload?.itemKey,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Aux window can reclaim ALL items of a held conversation in THIS aux window back to main.
    ipcMain.handle("aux:reclaim-conversation", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const cid = String(payload?.conversationId || "").trim();
      if (!cid) return { ok: false, error: "invalid_conversation_id" };
      if (auxId) {
        const snap = state.getAuxWindowSnapshot(auxId);
        const holdsConv = Boolean(snap?.conversations?.some((c) => c.conversationId === cid));
        if (!holdsConv) return { ok: false, error: "forbidden_conversation_not_in_aux" };
        return reclaimConversationToMain({
          auxWindowId: auxId,
          conversationId: cid,
          activateInMain: payload?.activateInMain !== false,
        });
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const targetAuxId = String(payload?.auxWindowId || "").trim();
      if (!targetAuxId) return { ok: false, error: "invalid_aux_window_id" };
      return reclaimConversationToMain({
        auxWindowId: targetAuxId,
        conversationId: cid,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Main-window ONLY (or aux focusing itself).
    ipcMain.handle("aux:focus-window", (event, payload) => {
      const reqId = String(payload?.auxWindowId || "").trim();
      const auxId = getAuxCallerId(event);
      if (auxId) {
        if (reqId !== auxId) return { ok: false, error: "forbidden" };
        return { ok: focusAuxWindow(auxId) };
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      return { ok: focusAuxWindow(reqId) };
    });

    // Aux window ONLY for its own tabs (or main explicitly selecting for a target aux).
    ipcMain.handle("aux:select-inner-tab", (event, payload) => {
      const auxId = getAuxCallerId(event);
      let targetAuxId = auxId;
      if (!auxId) {
        if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
        targetAuxId = String(payload?.auxWindowId || "").trim();
      }
      if (!targetAuxId) return { ok: false, error: "forbidden" };
      const res = state.selectInnerTabInAux(targetAuxId, payload?.itemKey);
      if (res.ok) {
        sendAuxSnapshot(targetAuxId);
        deps?.browserView?.applyBounds?.();
        broadcastGlobalStateToMain();
      }
      return res;
    });

    ipcMain.handle("aux:reorder-inner-tab", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const res = state.reorderInnerTabInAux(
        auxId,
        payload?.conversationId,
        payload?.itemKey,
        payload?.toIndex,
      );
      if (res.ok) sendAuxSnapshot(auxId);
      return res;
    });

    ipcMain.handle("aux:browser-action", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemId = String(payload?.itemId || "").trim();
      const placement = state.getItemPlacement("cobrowser", itemId);
      if (!placement || placement.hostWindowId !== auxId) {
        return { ok: false, error: "item_not_in_this_aux" };
      }
      const res = await deps?.browserView?.operateAuxWindow?.(itemId, payload?.action, payload?.args || {});
      sendAuxSnapshot(auxId);
      return res || { ok: false, error: "unavailable" };
    });

    ipcMain.handle("aux:drag-start", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const sourceWindowId = auxId || MAIN_HOST_ID;
      if (auxId) {
        const srcRec = hostWindows.get(auxId);
        if (srcRec) srcRec.zOrder = ++zOrderCounter;
      } else {
        mainZOrder = ++zOrderCounter;
      }

      // Aux window may only initiate drag for an item it currently hosts.
      if (auxId) {
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      }

      let canLossless = payload?.canLosslessTransfer !== false;
      let blockedReason = String(payload?.blockedReason || "").trim();
      let ownerConv = String(payload?.ownerConversationId || "").trim();
      let title = String(payload?.title || "");
      let url = String(payload?.url || "");
      if (canLossless) {
        const v = validateTransfer({
          kind: payload?.kind,
          itemId: payload?.itemId,
          ownerConversationId: ownerConv,
        });
        if (!v.ok) {
          canLossless = false;
          blockedReason = v.userMessage || v.reason;
        } else {
          ownerConv = v.ownerConversationId;
          title = v.title || title;
          url = v.url || url;
        }
      }
      const started = state.startDragSession({
        kind: payload?.kind,
        itemId: payload?.itemId,
        ownerConversationId: ownerConv,
        sourceWindowId,
        title,
        url,
        canLosslessTransfer: canLossless,
        blockedReason,
      });
      if (started.ok) {
        armDragTimeout(started.dragSession.dragId);
        broadcastDragState();
      }
      return started;
    });

    // Explicit HTML5 drop on an aux window's full-viewport drop overlay!
    ipcMain.handle("aux:accept-external-drop", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      return acceptExternalDropOnAux(auxId, {
        dragId: payload?.dragId || "",
        activateWindow: payload?.activateWindow !== false,
      });
    });

    // Explicit HTML5 drop on mainWindow's CoBrowser reclaim drop overlay / tab strip!
    ipcMain.handle("aux:accept-reclaim-drop", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      return acceptReclaimDropOnMain({
        dragId: payload?.dragId || "",
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Explicit HTML5 drop on mainWindow's dedicated tear-off drop zone (works in maximized/fullscreen)!
    ipcMain.handle("aux:accept-tear-off-drop", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      return acceptTearOffDropFromMain({
        dragId: payload?.dragId || "",
        screenPoint: payload?.screenPoint || null,
        activateWindow: payload?.activateWindow !== false,
      });
    });

    ipcMain.handle("aux:drag-complete", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const callerId = auxId || MAIN_HOST_ID;
      const cur = state.getDragSession();
      if (cur && cur.sourceWindowId !== callerId) {
        return { ok: false, error: "forbidden" };
      }
      return completeDrag({
        dragId: payload?.dragId,
        screenPoint: payload?.screenPoint || null,
        settledInSource: Boolean(payload?.settledInSource),
        cancelled: Boolean(payload?.cancelled),
        activateWindow: payload?.activateWindow !== false,
      });
    });

    ipcMain.handle("aux:drag-cancel", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const callerId = auxId || MAIN_HOST_ID;
      const cur = state.getDragSession();
      if (cur && cur.sourceWindowId !== callerId) {
        return { ok: false, error: "forbidden" };
      }
      const dragId = String(payload?.dragId || "");
      const reason = String(payload?.reason || "immediate");
      if (reason === "accepted-drop") {
        // Cross-process HTML5 `drop` (target renderer) and `dragend` (source renderer)
        // have no cross-process FIFO ordering. Never clear `dragSession` immediately
        // when `dropEffect !== 'none'`; hold a short grace window so the target window's
        // `aux:accept-*-drop` succeeds regardless of arrival order, while drops accepted
        // by third-party apps still auto-clean cleanly after the grace timeout.
        if (cur && (!dragId || cur.dragId === dragId)) {
          armAcceptedDropGraceTimer(cur.dragId);
          return { ok: true, deferred: true, dragId: cur.dragId };
        }
        return { ok: true, deferred: false };
      }
      if (!cur || (dragId && cur.dragId !== dragId)) {
        return { ok: true, deferred: false, ignored: true };
      }
      clearAcceptedDropGraceTimer();
      if (state.clearDragSession(dragId)) {
        broadcastDragState();
      }
      return { ok: true, deferred: false };
    });

    // Aux window -> main window authoritative external reference composer delivery.
    // Never trusts renderer-supplied ref payloads: looks up the authoritative claimed ref in browserView.
    ipcMain.handle("aux:deliver-external-reference", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { success: false, reason: "forbidden" };
      const id = String(payload?.id || "").trim();
      const conversationId = String(payload?.conversationId || "").trim();
      if (!id || !conversationId) return { success: false, reason: "invalid_params" };
      const pending = deps?.browserView?.getPendingExternalReference?.(id);
      if (!pending || pending.conversationId !== conversationId) {
        return { success: false, reason: "cancelled" };
      }
      const pres = browserViewBridge.getPresentation(pending.windowId);
      if (!pres || !pres.presented || pres.auxWindowId !== auxId) {
        return { success: false, reason: "forbidden" };
      }
      const ref = deps?.browserView?.getClaimedExternalReference?.(id, conversationId);
      if (!ref) return { success: false, reason: "cancelled" };
      return requestMainWindowRelay("aux:deliver-external-reference", {
        conversationId,
        windowId: pending.windowId,
        ref,
      });
    });

    ipcMain.on("aux:deliver-external-reference-result", (event, payload) => {
      if (!isMainCaller(event)) return;
      settleMainWindowRelay(payload?.reqId, payload?.result);
    });

    // Aux window showDocument prepare + decide (path resolution, grant check, and main-host execution).
    ipcMain.handle("aux:showdoc-prepare", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemId = String(payload?.itemId || "").trim();
      const placement = state.getItemPlacement("cobrowser", itemId);
      if (!placement || placement.hostWindowId !== auxId) {
        return { ok: false, error: "forbidden" };
      }
      const summary = deps?.browserView?.getAuxWindowSummary?.(itemId);
      const req = summary?.pendingShowDocument || null;
      if (!req || (payload?.requestId && req.requestId !== payload.requestId)) {
        return { ok: false, error: "no_pending_showdoc" };
      }
      const granted = Boolean(deps?.browserView?.isWebApiGranted?.(req.origin, "showDocument"));
      let resolved = null;
      let resolvedViaHost = false;
      let hostAvailable = false;
      let hostActive = true;
      let resolvedDeviceId = String(req.deviceId || "").trim();
      try {
        const hostPrep = await requestMainWindowRelay(
          "aux:prepare-showdoc",
          {
            conversationId: placement.ownerConversationId,
            itemId,
            requestId: req.requestId,
            req,
          },
          4000,
        );
        if (hostPrep && hostPrep.ok) {
          hostAvailable = Boolean(hostPrep.hostAvailable);
          hostActive = hostPrep.hostActive !== false;
          if (hostPrep.deviceId) resolvedDeviceId = String(hostPrep.deviceId);
          if (hostPrep.resolved && typeof hostPrep.resolved === "object") {
            resolved = hostPrep.resolved;
            resolvedViaHost = true;
          }
        }
      } catch (_e) {}
      if (!resolvedViaHost) {
        try {
          resolved = await deps?.browserView?.execCommand?.(
            "showdoc.resolve",
            { path: req.path, roots: Array.isArray(payload?.roots) ? payload.roots : [] },
            { origin: "user", conversationId: placement.ownerConversationId },
          );
        } catch (_e) {
          resolved = null;
        }
      }
      return {
        ok: true,
        granted,
        req,
        resolved,
        resolvedViaHost,
        hostAvailable,
        hostActive,
        deviceId: resolvedDeviceId,
        ownerConversationId: placement.ownerConversationId,
      };
    });

    ipcMain.on("aux:prepare-showdoc-result", (event, payload) => {
      if (!isMainCaller(event)) return;
      settleMainWindowRelay(payload?.reqId, payload?.result);
    });

    ipcMain.handle("aux:showdoc-decide", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemId = String(payload?.itemId || "").trim();
      const requestId = String(payload?.requestId || "").trim();
      const placement = state.getItemPlacement("cobrowser", itemId);
      if (!placement || placement.hostWindowId !== auxId || !requestId) {
        return { ok: false, error: "forbidden" };
      }
      const summary = deps?.browserView?.getAuxWindowSummary?.(itemId);
      const req = summary?.pendingShowDocument || null;
      if (!req || req.requestId !== requestId) {
        return { ok: false, error: "no_pending_showdoc" };
      }
      const accept = payload?.accept === true;
      const alreadyGranted = Boolean(deps?.browserView?.isWebApiGranted?.(req.origin, "showDocument"));
      const grantChoice = String(payload?.grant || "once");
      if (!accept) {
        await deps?.browserView?.execCommand?.(
          "showdoc.answer",
          { id: itemId, requestId, success: false, reason: "declined", expose: alreadyGranted },
          { origin: "user", conversationId: placement.ownerConversationId },
        );
        sendAuxSnapshot(auxId);
        return { ok: true, settled: true, success: false, reason: "declined" };
      }
      if (grantChoice === "showDocument" || grantChoice === "all-current") {
        try {
          deps?.browserView?.saveWebApiGrant?.(req.origin, grantChoice);
        } catch (_e) {}
      }
      const expose = alreadyGranted || grantChoice === "showDocument" || grantChoice === "all-current";
      // Match showDocument's 180s lifecycle so out-of-root CocoderAddRootModal selection is never
      // cut off prematurely at 15s; hiding/switching/closing aux still cancels immediately via applyBounds.
      const out = await requestMainWindowRelay(
        "aux:deliver-showdoc",
        {
          conversationId: placement.ownerConversationId,
          itemId,
          requestId,
          req,
          expose,
          autoGranted: grantChoice === "granted",
        },
        175000,
      );
      await deps?.browserView?.execCommand?.(
        "showdoc.answer",
        {
          id: itemId,
          requestId,
          success: out?.success === true,
          reason: out?.reason || (out?.success ? "opened" : "unavailable"),
          expose,
          kind: out?.kind || null,
        },
        { origin: "user", conversationId: placement.ownerConversationId },
      );
      sendAuxSnapshot(auxId);
      return { ok: true, settled: true, ...out };
    });

    ipcMain.on("aux:deliver-showdoc-result", (event, payload) => {
      if (!isMainCaller(event)) return;
      settleMainWindowRelay(payload?.reqId, payload?.result);
    });
  }

  function destroyAll() {
    shuttingDown = true;
    clearDragTimeout();
    for (const auxId of Array.from(hostWindows.keys())) {
      destroyAuxBrowserWindow(auxId);
    }
    for (const auxId of state.listAuxWindowIds()) {
      state.reclaimAuxWindow(auxId);
    }
    shuttingDown = false;
  }

  return {
    configure,
    registerIpcHandlers,
    detachOrMoveItem,
    reclaimItemToMain,
    reclaimConversationToMain,
    syncActiveConversation,
    acceptExternalDropOnAux,
    acceptReclaimDropOnMain,
    acceptTearOffDropFromMain,
    completeDrag,
    handleSecondaryWindowModW,
    focusAuxWindow,
    hideAllForBackground,
    restoreHiddenFromBackground,
    syncTheme,
    isAuxWindow,
    isAuxShellUrl,
    isTrustedHostWebContents,
    hasVisibleWindows,
    getGlobalSnapshot: () => state.getGlobalSnapshot(),
    getAuxWindowSnapshot: (auxId) => state.getAuxWindowSnapshot(auxId),
    getHostBrowserWindow: (auxId) => hostWindows.get(auxId)?.bw || null,
    destroyAll,
    __state: state,
  };
}

module.exports = {
  createAuxWorkspaceManager,
  MAIN_HOST_ID,
};
