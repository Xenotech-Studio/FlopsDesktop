"use strict";

const path = require("path");
const { createAuxWorkspaceState, MAIN_HOST_ID } = require("./auxWorkspaceState");

const DEFAULT_AUX_WIDTH = 980;
const DEFAULT_AUX_HEIGHT = 720;
const MIN_AUX_WIDTH = 460;
const MIN_AUX_HEIGHT = 360;
const TEAR_OFF_VERTICAL_THRESHOLD_PX = 36;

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
  // auxWindowId -> { id, bw, viewportBounds, ready, visible, closing, zOrder }
  const hostWindows = new Map();
  let zOrderCounter = 1;
  let deps = null;
  let ipcRegistered = false;
  let shuttingDown = false;

  function getMainWindow() {
    try {
      const mw = deps?.getMainWindow?.();
      return mw && !mw.isDestroyed() ? mw : null;
    } catch (_e) {
      return null;
    }
  }

  function findAuxIdByWebContents(wc) {
    if (!wc) return "";
    for (const [auxId, rec] of hostWindows.entries()) {
      if (rec.bw && !rec.bw.isDestroyed() && rec.bw.webContents === wc) {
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

  function isTrustedHostWebContents(wc) {
    if (!wc) return false;
    const mw = getMainWindow();
    if (mw && mw.webContents === wc) return true;
    return Boolean(findAuxIdByWebContents(wc));
  }

  function hasVisibleWindows() {
    for (const rec of hostWindows.values()) {
      if (rec.bw && !rec.bw.isDestroyed() && rec.bw.isVisible()) return true;
    }
    return false;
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

  function broadcastDragState() {
    const drag = state.getDragSession();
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
    hostWindows.delete(auxId);
    const bw = rec.bw;
    if (bw && !bw.isDestroyed()) {
      // CRITICAL: detach live WebContentsViews BEFORE destroying host BrowserWindow!
      detachAllChildViewsFrom(bw);
      try {
        bw.removeAllListeners("close");
        bw.removeAllListeners("closed");
        bw.destroy();
      } catch (_e) {}
    }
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

    const rec = {
      id: auxId,
      bw,
      viewportBounds: null,
      ready: false,
      visible: false,
      closing: false,
      zOrder: ++zOrderCounter,
      activateOnReady: activate !== false,
    };
    hostWindows.set(auxId, rec);

    bw.on("focus", () => {
      rec.zOrder = ++zOrderCounter;
    });
    bw.on("show", () => {
      rec.visible = true;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("hide", () => {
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
    // Detach child WebContentsViews FIRST, reclaim all items to main under their
    // original ownerConversationId, then allow the empty shell window to close.
    bw.on("close", () => {
      if (rec.closing || shuttingDown) return;
      rec.closing = true;
      detachAllChildViewsFrom(bw);
      const res = state.reclaimAuxWindow(auxId);
      hostWindows.delete(auxId);
      deps?.browserView?.applyBounds?.();
      broadcastGlobalStateToMain({
        reclaimedItems: res.reclaimed || [],
        reclaimReason: "aux-window-closed",
      });
    });

    bw.on("closed", () => {
      if (!rec.closing && !shuttingDown) {
        const res = state.reclaimAuxWindow(auxId);
        hostWindows.delete(auxId);
        deps?.browserView?.applyBounds?.();
        broadcastGlobalStateToMain({
          reclaimedItems: res.reclaimed || [],
          reclaimReason: "aux-window-closed",
        });
      } else {
        hostWindows.delete(auxId);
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

    void bw.loadFile(path.join(appRoot, "bridge", "aux-workspace-window.html"), {
      query: { auxId, platform: process.platform, theme: isDark ? "dark" : "light" },
    });

    return rec;
  }

  function validateTransfer({ kind, itemId, ownerConversationId, meta = null }) {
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
      activateInAux: true,
    });
    if (!placed.ok) return placed;

    const auxRec = createAuxBrowserWindow(placed.targetAuxWindowId, {
      dropPoint,
      activate: activateWindow,
    });

    // Clean up any source aux window that became empty after aux1 -> aux2 move.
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

    // Reconcile native WebContentsView attachment & bounds immediately.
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

  function reclaimItemToMain({ kind, itemId, itemKey, activateInMain = true } = {}) {
    const existing = itemKey
      ? Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === itemKey)
      : state.getItemPlacement(kind, itemId);
    if (!existing) return { ok: false, reason: "item_not_in_aux" };

    // Remove native child view from its aux window BEFORE destroying if empty.
    const auxRec = hostWindows.get(existing.hostWindowId);
    const res = state.reclaimItemToMain({ itemKey: existing.itemKey });
    if (!res.ok) return res;

    for (const emptyId of res.emptiedAuxWindowIds || []) {
      destroyAuxBrowserWindow(emptyId);
    }
    if (auxRec && auxRec.bw && !auxRec.bw.isDestroyed() && hostWindows.has(existing.hostWindowId)) {
      // applyBounds will remount the reclaimed view back into mainWindow if presented.
      sendAuxSnapshot(existing.hostWindowId);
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

    // Also refresh initiating aux window so its own UI reflects the switch.
    if (sourceWindowId && sourceWindowId !== MAIN_HOST_ID) {
      sendAuxSnapshot(sourceWindowId);
    }
    broadcastGlobalStateToMain();
    deps?.browserView?.applyBounds?.();
    return res;
  }

  function findHitWindowAtPoint(screenPoint, excludeWindowId = "") {
    if (!screenPoint) return null;
    // Check aux windows in reverse zOrder (most recently focused first).
    const sortedAux = [...hostWindows.values()]
      .filter((r) => r.id !== excludeWindowId && r.bw && !r.bw.isDestroyed() && r.bw.isVisible())
      .sort((a, b) => b.zOrder - a.zOrder);
    for (const rec of sortedAux) {
      try {
        if (pointInRect(screenPoint, rec.bw.getBounds())) {
          return { windowId: rec.id, kind: "aux", bw: rec.bw };
        }
      } catch (_e) {}
    }
    if (excludeWindowId !== MAIN_HOST_ID) {
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed() && mw.isVisible()) {
        try {
          if (pointInRect(screenPoint, mw.getBounds())) {
            return { windowId: MAIN_HOST_ID, kind: "main", bw: mw };
          }
        } catch (_e) {}
      }
    }
    return null;
  }

  function completeDrag({
    dragId = "",
    screenPoint = null,
    settledInSource = false,
    sourceTabBarScreenRect = null,
    activateWindow = true,
  } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) {
      return { ok: true, action: "noop-stale-session" };
    }
    state.clearDragSession(session.dragId);
    broadcastDragState();

    if (settledInSource) {
      return { ok: true, action: "noop-settled-in-source" };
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

    // 1. Check if dropped on another existing window (aux or main).
    const hit = findHitWindowAtPoint(pt, session.sourceWindowId);
    if (hit && hit.kind === "aux") {
      const moved = detachOrMoveItem({
        kind: session.kind,
        itemId: session.itemId,
        ownerConversationId: session.ownerConversationId,
        targetAuxWindowId: hit.windowId,
        dropPoint: pt,
        activateWindow,
        syncConversation: false,
      });
      return { ...moved, action: moved.ok ? "moved-to-existing-aux" : "blocked" };
    }
    if (hit && hit.kind === "main" && session.sourceWindowId !== MAIN_HOST_ID) {
      const reclaimed = reclaimItemToMain({
        itemKey: session.itemKey,
        activateInMain: true,
      });
      return { ...reclaimed, action: reclaimed.ok ? "reclaimed-to-main" : "noop" };
    }

    // 2. Check if dropped far enough from source tab strip / outside source window -> tear off!
    if (session.sourceWindowId === MAIN_HOST_ID) {
      const mw = getMainWindow();
      let outsideMain = false;
      if (mw && !mw.isDestroyed()) {
        try {
          outsideMain = !pointInRect(pt, mw.getBounds());
        } catch (_e) {}
      }
      let farFromTabBar = false;
      if (sourceTabBarScreenRect) {
        const dy = Math.max(
          0,
          sourceTabBarScreenRect.y - pt.y,
          pt.y - (sourceTabBarScreenRect.y + sourceTabBarScreenRect.height),
        );
        const dx = Math.max(
          0,
          sourceTabBarScreenRect.x - pt.x,
          pt.x - (sourceTabBarScreenRect.x + sourceTabBarScreenRect.width),
        );
        farFromTabBar = dy >= TEAR_OFF_VERTICAL_THRESHOLD_PX || dx >= TEAR_OFF_VERTICAL_THRESHOLD_PX;
      }
      if (!outsideMain && !farFromTabBar) {
        return { ok: true, action: "noop-inside-source" };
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

    // Source was an aux window -> check if dropped outside its own bounds to tear off into another new aux window.
    const srcRec = hostWindows.get(session.sourceWindowId);
    let outsideSrcAux = true;
    if (srcRec?.bw && !srcRec.bw.isDestroyed()) {
      try {
        outsideSrcAux = !pointInRect(pt, srcRec.bw.getBounds());
      } catch (_e) {}
    }
    if (!outsideSrcAux) {
      return { ok: true, action: "noop-inside-source-aux" };
    }
    const srcSnap = state.getAuxWindowSnapshot(session.sourceWindowId);
    const totalItemsInSrc = (srcSnap?.conversations || []).reduce((sum, c) => sum + c.itemCount, 0);
    if (totalItemsInSrc <= 1) {
      // Single-tab aux window dragged outside itself: just move that window to drop point instead of recreating!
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
      // Safe temporary default: Mod+W reclaims active inner tab back to main instead of destroying it.
      reclaimItemToMain({ itemKey: snap.presentedItemKey, activateInMain: false });
      return true;
    }
    try { bw.close(); } catch (_e) {}
    return true;
  }

  function focusAuxWindow(auxId) {
    const rec = hostWindows.get(String(auxId || "").trim());
    if (!rec || !rec.bw || rec.bw.isDestroyed()) return false;
    try {
      if (rec.bw.isMinimized()) rec.bw.restore();
      rec.bw.show();
      rec.bw.focus();
      return true;
    } catch (_e) {
      return false;
    }
  }

  // Bridge registered into main/browserView.js so applyBounds / memorySaver / gcSweep stay coherent.
  const browserViewBridge = {
    getPresentation(wid) {
      const placement = state.getItemPlacement("cobrowser", wid);
      if (!placement) return null;
      const auxId = placement.hostWindowId;
      const rec = hostWindows.get(auxId);
      if (!rec || !rec.bw || rec.bw.isDestroyed()) return null;
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!snap || snap.presentedItemKey !== placement.itemKey) return null;
      return {
        auxWindowId: auxId,
        hostWindow: rec.bw,
        bounds: rec.viewportBounds,
        visible: Boolean(rec.visible && rec.viewportBounds && !rec.closing),
        ownerConversationId: placement.ownerConversationId,
      };
    },
    isHosted(wid) {
      return Boolean(state.getItemPlacement("cobrowser", wid));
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
  }

  function registerIpcHandlers(ipcMain) {
    if (ipcRegistered || !ipcMain) return;
    ipcRegistered = true;

    const assertTrusted = (event) =>
      Boolean(event && event.senderFrame === event.sender?.mainFrame && isTrustedHostWebContents(event.sender));

    ipcMain.handle("aux:get-state", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      const callerAuxId = findAuxIdByWebContents(event.sender);
      if (callerAuxId) {
        const snap = state.getAuxWindowSnapshot(callerAuxId);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      const reqAux = String(payload?.auxWindowId || "").trim();
      if (reqAux) {
        const snap = state.getAuxWindowSnapshot(reqAux);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      return { ok: true, state: state.getGlobalSnapshot() };
    });

    ipcMain.handle("aux:ready", (event) => {
      const auxId = findAuxIdByWebContents(event.sender);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      if (rec) {
        rec.ready = true;
        sendAuxSnapshot(auxId);
      }
      return { ok: true, auxWindowId: auxId };
    });

    ipcMain.handle("aux:set-viewport-bounds", (event, bounds) => {
      const auxId = findAuxIdByWebContents(event.sender);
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

    ipcMain.handle("aux:set-conversation-titles", (event, titleMap) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      if (state.setConversationTitles(titleMap)) {
        broadcastAllAuxSnapshots();
      }
      return { ok: true };
    });

    ipcMain.handle("aux:sync-conversation", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      const callerAuxId = findAuxIdByWebContents(event.sender);
      const sourceWindowId = callerAuxId || MAIN_HOST_ID;
      return syncActiveConversation({
        conversationId: payload?.conversationId,
        sourceWindowId,
        userInitiated: payload?.userInitiated !== false,
      });
    });

    ipcMain.handle("aux:detach-item", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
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

    ipcMain.handle("aux:reclaim-item", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      return reclaimItemToMain({
        kind: payload?.kind,
        itemId: payload?.itemId,
        itemKey: payload?.itemKey,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    ipcMain.handle("aux:focus-window", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      return { ok: focusAuxWindow(payload?.auxWindowId) };
    });

    ipcMain.handle("aux:select-inner-tab", (event, payload) => {
      const auxId = findAuxIdByWebContents(event.sender) || String(payload?.auxWindowId || "").trim();
      if (!assertTrusted(event) || !auxId) return { ok: false, error: "forbidden" };
      const res = state.selectInnerTabInAux(auxId, payload?.itemKey);
      if (res.ok) {
        sendAuxSnapshot(auxId);
        deps?.browserView?.applyBounds?.();
        broadcastGlobalStateToMain();
      }
      return res;
    });

    ipcMain.handle("aux:reorder-inner-tab", (event, payload) => {
      const auxId = findAuxIdByWebContents(event.sender);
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
      const auxId = findAuxIdByWebContents(event.sender);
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
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      const callerAuxId = findAuxIdByWebContents(event.sender);
      const sourceWindowId = callerAuxId || MAIN_HOST_ID;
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
      if (started.ok) broadcastDragState();
      return started;
    });

    ipcMain.handle("aux:drag-complete", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      return completeDrag({
        dragId: payload?.dragId,
        screenPoint: payload?.screenPoint || null,
        settledInSource: Boolean(payload?.settledInSource),
        sourceTabBarScreenRect: payload?.sourceTabBarScreenRect || null,
        activateWindow: payload?.activateWindow !== false,
      });
    });

    ipcMain.handle("aux:drag-cancel", (event, payload) => {
      if (!assertTrusted(event)) return { ok: false, error: "forbidden" };
      state.clearDragSession(payload?.dragId || "");
      broadcastDragState();
      return { ok: true };
    });
  }

  function destroyAll() {
    shuttingDown = true;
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
    syncActiveConversation,
    completeDrag,
    handleSecondaryWindowModW,
    focusAuxWindow,
    isAuxWindow,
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
