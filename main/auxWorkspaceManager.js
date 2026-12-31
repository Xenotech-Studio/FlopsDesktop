"use strict";

const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { createAuxWorkspaceState, MAIN_HOST_ID } = require("./auxWorkspaceState");
const {
  DRAG_PHASES,
  PREVIEW_MODES,
  normalizeRect,
  clientRectToScreenRect,
  computeWindowPreviewLayout,
  computePreviewBounds,
  computeChipPreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
} = require("./auxDragStateModel");
const { createAuxDragPreviewController } = require("./auxDragPreview");
const { createAuxWindowOcclusionChecker } = require("./auxWindowOcclusion");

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
  let powerMonitorHooked = false;
  let escapeWebContentsHooked = false;
  const observedEscapeWebContents = new WeakSet();
  let dragTimeoutHandle = null;
  let acceptedDropGraceHandle = null;
  let relayRpcSeq = 0;
  const pendingMainRelays = new Map(); // reqId -> { resolve, timer }

  // Pointer-driven Chrome-style tab drag state (in-memory only, zero disk persistence).
  let ptrDragSeq = 0;
  let activePtrDrag = null;
  let ptrDragTimeoutHandle = null;
  let dragPreview = null;
  let previewHandoffAuxId = "";
  let previewHandoffDragId = "";
  let mainChatSurface = null; // { conversationId, canAcceptRef, docVisible, clientRect }
  let mainDocVisible = true;
  let defaultOcclusionChecker = null;
  const tabStripClientRects = new Map(); // windowId -> clientRect
  let lastFeedbackWindowId = "";
  let lastFeedbackPhase = "";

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

  function hookEscapeOnWebContents(wc) {
    if (!wc || wc.isDestroyed?.() || observedEscapeWebContents.has(wc)) return;
    observedEscapeWebContents.add(wc);
    try {
      wc.on?.("before-input-event", (event, input) => {
        if (!activePtrDrag) return;
        if (input && input.type === "keyDown" && input.key === "Escape") {
          try { event.preventDefault(); } catch (_e) {}
          cancelPointerDrag(activePtrDrag.dragId, "escape-global");
        }
      });
    } catch (_e) {}
  }

  function observeMainWindowFocus(mw) {
    if (!mw || mw.isDestroyed() || observedMainWindows.has(mw)) return;
    observedMainWindows.add(mw);
    hookEscapeOnWebContents(mw.webContents);
    mw.on("focus", () => {
      mainZOrder = ++zOrderCounter;
    });
    const cancelIfMainDrag = (reason) => {
      if (activePtrDrag && activePtrDrag.sourceWindowId === MAIN_HOST_ID) {
        cancelPointerDrag(activePtrDrag.dragId, reason);
      }
    };
    mw.on("blur", () => cancelIfMainDrag("main-blur"));
    mw.on("minimize", () => cancelIfMainDrag("main-minimized"));
    mw.on("hide", () => {
      if (!mw.isDestroyed() && mw.isVisible?.()) return;
      cancelIfMainDrag("main-hidden");
    });
    mw.on("close", () => cancelIfMainDrag("main-closed"));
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

  function isPreviewWindow(bw) {
    return Boolean(dragPreview && dragPreview.isPreviewWindow(bw));
  }

  function ensureDragPreview() {
    if (dragPreview) return dragPreview;
    if (deps?.dragPreview) {
      dragPreview = deps.dragPreview;
      return dragPreview;
    }
    if (!deps?.BrowserWindow || !deps?.appRoot) return null;
    dragPreview = createAuxDragPreviewController({
      BrowserWindow: deps.PreviewBrowserWindow || deps.BrowserWindow,
      screen: deps.screen,
      appRoot: deps.appRoot,
      platform: deps.platform || process.platform,
      effectiveAppearanceIsDark: deps.effectiveAppearanceIsDark,
    });
    return dragPreview;
  }

  function clearPtrDragTimeout() {
    if (ptrDragTimeoutHandle) {
      clearTimeout(ptrDragTimeoutHandle);
      ptrDragTimeoutHandle = null;
    }
  }

  function sendPtrDragFeedbackToWindow(windowId, payload) {
    if (!windowId) return;
    if (windowId === MAIN_HOST_ID) {
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed()) {
        try {
          mw.webContents.send("aux:ptr-drag-feedback", payload);
        } catch (_e) {}
      }
      return;
    }
    const rec = hostWindows.get(windowId);
    if (rec && rec.bw && !rec.bw.isDestroyed() && rec.ready) {
      try {
        rec.bw.webContents.send("aux:ptr-drag-feedback", payload);
      } catch (_e) {}
    }
  }

  function clearAllPtrDragFeedback() {
    if (lastFeedbackWindowId) {
      sendPtrDragFeedbackToWindow(lastFeedbackWindowId, { active: false, phase: "idle" });
      lastFeedbackWindowId = "";
      lastFeedbackPhase = "";
    }
    // Also ensure main clears any chat-ref highlight cleanly.
    sendPtrDragFeedbackToWindow(MAIN_HOST_ID, { active: false, phase: "idle" });
  }

  function sendPtrDragCancelledToWindow(windowId, dragId, reason) {
    if (!windowId) return;
    const payload = { dragId: String(dragId || ""), reason: String(reason || "cancelled") };
    if (windowId === MAIN_HOST_ID) {
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed()) {
        try { mw.webContents.send("aux:ptr-drag-cancelled", payload); } catch (_e) {}
      }
      return;
    }
    const rec = hostWindows.get(windowId);
    if (rec && rec.bw && !rec.bw.isDestroyed() && rec.ready) {
      try { rec.bw.webContents.send("aux:ptr-drag-cancelled", payload); } catch (_e) {}
    }
  }

  function getWindowContentBounds(windowId) {
    try {
      const bw = windowId === MAIN_HOST_ID ? getMainWindow() : hostWindows.get(windowId)?.bw;
      if (!bw || bw.isDestroyed()) return null;
      if (typeof bw.getContentBounds === "function") return normalizeRect(bw.getContentBounds());
      if (typeof bw.getBounds === "function") return normalizeRect(bw.getBounds());
    } catch (_e) {}
    return null;
  }

  function getWindowZoomFactor(windowId) {
    try {
      const bw = windowId === MAIN_HOST_ID ? getMainWindow() : hostWindows.get(windowId)?.bw;
      const wc = bw && !bw.isDestroyed() ? bw.webContents : null;
      const z = wc && typeof wc.getZoomFactor === "function" ? Number(wc.getZoomFactor()) : 1;
      if (Number.isFinite(z) && z > 0.1 && z <= 10) return z;
    } catch (_e) {}
    return 1;
  }

  function resolveScreenPoint(payloadPoint) {
    const validPayload =
      payloadPoint &&
      Number.isFinite(Number(payloadPoint.x)) &&
      Number.isFinite(Number(payloadPoint.y))
        ? { x: Math.round(Number(payloadPoint.x)), y: Math.round(Number(payloadPoint.y)) }
        : null;
    if (deps?.usePayloadScreenPoint === true) {
      return validPayload;
    }
    try {
      const getter =
        typeof deps?.getCursorScreenPoint === "function"
          ? deps.getCursorScreenPoint
          : deps?.screen?.getCursorScreenPoint?.bind(deps.screen);
      const cur = getter ? getter() : null;
      if (cur && Number.isFinite(Number(cur.x)) && Number.isFinite(Number(cur.y))) {
        return { x: Math.round(Number(cur.x)), y: Math.round(Number(cur.y)) };
      }
    } catch (_e) {}
    // Fail closed in production: never accept untrusted renderer-supplied screen coordinates
    // when authoritative OS cursor sampling is unavailable.
    return null;
  }

  function buildScreenTabStrips() {
    const out = new Map();
    for (const [wid, clientRect] of tabStripClientRects.entries()) {
      if (wid === MAIN_HOST_ID && mainDocVisible === false) continue;
      const cb = getWindowContentBounds(wid);
      const zoom = getWindowZoomFactor(wid);
      const sr = clientRectToScreenRect(cb, clientRect, zoom);
      if (sr) out.set(wid, sr);
    }
    return out;
  }

  function buildScreenMainChatArea() {
    if (!mainChatSurface || !mainChatSurface.clientRect) return null;
    if (mainDocVisible === false || mainChatSurface.docVisible === false) return null;
    const mw = getMainWindow();
    if (!mw || mw.isDestroyed() || !mw.isVisible?.() || mw.isMinimized?.()) return null;
    const cb = getWindowContentBounds(MAIN_HOST_ID);
    const zoom = getWindowZoomFactor(MAIN_HOST_ID);
    const sr = clientRectToScreenRect(cb, mainChatSurface.clientRect, zoom);
    if (!sr) return null;
    return {
      conversationId: mainChatSurface.conversationId,
      canAcceptRef: Boolean(mainChatSurface.canAcceptRef),
      rect: sr,
    };
  }

  function computeDisplayWorkAreaForPoint(pt) {
    try {
      const disp =
        (pt && deps?.screen?.getDisplayNearestPoint?.(pt)) ||
        deps?.screen?.getPrimaryDisplay?.();
      return disp?.workArea || null;
    } catch (_e) {
      return null;
    }
  }

  function computeAllDisplayWorkAreas() {
    try {
      const all = deps?.screen?.getAllDisplays?.();
      if (!Array.isArray(all) || all.length === 0) return null;
      const rects = all.map((d) => normalizeRect(d?.workArea)).filter(Boolean);
      return rects.length > 0 ? rects : null;
    } catch (_e) {
      return null;
    }
  }

  function scaleSizeToScreen(rawSize, zoomFactor = 1) {
    if (!rawSize || typeof rawSize !== "object") return null;
    const w = Number(rawSize.width);
    const h = Number(rawSize.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
    const z = Number.isFinite(Number(zoomFactor)) && Number(zoomFactor) > 0 ? Number(zoomFactor) : 1;
    return {
      width: Math.max(1, Math.round(w * z)),
      height: Math.max(1, Math.round(h * z)),
    };
  }

  function scaleOffsetToScreen(rawOffset, zoomFactor = 1, { allowNegative = false } = {}) {
    if (!rawOffset || typeof rawOffset !== "object") return null;
    const x = Number(rawOffset.x);
    const y = Number(rawOffset.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const z = Number.isFinite(Number(zoomFactor)) && Number(zoomFactor) > 0 ? Number(zoomFactor) : 1;
    return {
      x: allowNegative ? Math.round(x * z) : Math.max(0, Math.round(x * z)),
      y: allowNegative ? Math.round(y * z) : Math.max(0, Math.round(y * z)),
    };
  }

  function screenToWindowClientPoint(windowId, screenPoint) {
    const cb = getWindowContentBounds(windowId);
    if (!cb || !screenPoint) return null;
    const zoom = getWindowZoomFactor(windowId);
    return {
      x: Math.round((Number(screenPoint.x) - cb.x) / zoom),
      y: Math.round((Number(screenPoint.y) - cb.y) / zoom),
    };
  }

  function cancelPointerDrag(dragId = "", reason = "cancelled") {
    const cur = activePtrDrag;
    if (!cur) return { ok: true, ignored: true };
    if (dragId && cur.dragId !== dragId) return { ok: true, ignored: true };
    activePtrDrag = null;
    previewHandoffAuxId = "";
    previewHandoffDragId = "";
    clearPtrDragTimeout();
    try { getActiveOcclusionChecker()?.onDragEnd?.(); } catch (_e) {}
    try {
      dragPreview?.hide({ clearImage: true });
    } catch (_e) {}
    clearAllPtrDragFeedback();
    sendPtrDragCancelledToWindow(cur.sourceWindowId, cur.dragId, reason);
    return { ok: true, cancelled: true, reason };
  }

  function cancelAllDragsForSystemEvent(reason = "system-interrupt") {
    if (activePtrDrag) {
      cancelPointerDrag(activePtrDrag.dragId, reason);
    } else {
      previewHandoffAuxId = "";
      previewHandoffDragId = "";
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      clearAllPtrDragFeedback();
    }
    // Physically destroy the transient preview BrowserWindow on account switch / logout /
    // lock-screen / suspend so no prior-account DOM or GPU compositor backing surface can
    // survive across security boundaries; the controller recreates a fresh window on next drag.
    try { dragPreview?.destroy?.(); } catch (_e) {}
    const legacyDrag = state.getDragSession();
    if (legacyDrag && state.clearDragSession(legacyDrag.dragId)) {
      broadcastDragState();
    }
  }

  function handleAccountScopeChanged({ authenticated = false, reason = "account-change" } = {}) {
    cancelAllDragsForSystemEvent(`account:${reason}`);
    mainChatSurface = null;
    // Reclaim and close all authenticated conversation items from auxiliary windows so
    // old-account pages never remain visible in detached aux windows after logout/switch.
    const snap = state.getGlobalSnapshot();
    const accountPlacements = Object.values(snap.placements || {}).filter(
      (p) => p && p.ownerConversationId && p.ownerConversationId !== "__global__",
    );
    for (const p of accountPlacements) {
      try {
        reclaimItemToMain({ itemKey: p.itemKey, activateInMain: false });
      } catch (_e) {}
    }
    return { ok: true, authenticated: Boolean(authenticated), reclaimedCount: accountPlacements.length };
  }

  function armPtrDragTimeout(dragId) {
    clearPtrDragTimeout();
    ptrDragTimeoutHandle = setTimeout(() => {
      ptrDragTimeoutHandle = null;
      if (activePtrDrag && activePtrDrag.dragId === dragId) {
        cancelPointerDrag(dragId, "timeout");
      }
    }, DRAG_STALE_TIMEOUT_MS);
    if (ptrDragTimeoutHandle.unref) ptrDragTimeoutHandle.unref();
  }

  function buildAuthoritativeRefDescriptor(sourceWindowId, payload, liveSummary) {
    const raw = payload?.refDescriptor && typeof payload.refDescriptor === "object" ? payload.refDescriptor : null;
    if (liveSummary && liveSummary.globalId) {
      const gid = String(liveSummary.globalId).trim();
      const colonIdx = gid.indexOf(":");
      const execId = colonIdx > 0 ? gid.slice(0, colonIdx) : String(raw?.executorId || "").trim();
      const url = String(liveSummary.url || payload?.url || "").trim();
      const title = String(liveSummary.title || payload?.title || url || "浏览器标签页").trim();
      return {
        kind: "browser_tab_full",
        windowId: gid,
        executorId: execId,
        url,
        title,
      };
    }
    // Aux windows MUST NEVER forge refDescriptor when main-process liveSummary is unavailable!
    if (sourceWindowId !== MAIN_HOST_ID) {
      return null;
    }
    if (raw && raw.kind === "browser_tab_full" && String(raw.windowId || "").trim()) {
      return {
        kind: "browser_tab_full",
        windowId: String(raw.windowId).trim(),
        executorId: String(raw.executorId || "").trim(),
        url: String(raw.url || payload?.url || "").trim(),
        title: String(raw.title || payload?.title || raw.url || "浏览器标签页").trim(),
      };
    }
    return null;
  }

  function getActiveOcclusionChecker() {
    if (deps?.occlusionChecker && typeof deps.occlusionChecker.evaluateOcclusion === "function") {
      return deps.occlusionChecker;
    }
    return defaultOcclusionChecker;
  }

  function inspectOcclusionForPointerDrag(session, screenPoint, topHit, sourceTabStripRect) {
    if (!topHit) return { occluded: false, unavailable: false, reason: "no_app_window" };
    const isCrossWindow = topHit.windowId !== session.sourceWindowId;

    // 100% occluded mainWindow (document.visibilityState === "hidden") is authoritatively hidden:
    // never accept cross-window chat drops, tab-strip merges, or top-54px reclaim fallback.
    if (topHit.windowId === MAIN_HOST_ID && mainDocVisible === false) {
      return { occluded: true, unavailable: false, reason: "main_doc_hidden" };
    }

    // Explicit test/host override hook (fail-closed on throw).
    if (typeof deps?.isPointOccludedByExternalApp === "function") {
      if (!isCrossWindow) return { occluded: false, unavailable: false, reason: "same_window_hook" };
      try {
        const occ = deps.isPointOccludedByExternalApp(screenPoint, topHit.bw, topHit.windowId) === true;
        return { occluded: occ, unavailable: false, reason: occ ? "hook_external_occluded" : "hook_clear" };
      } catch (_e) {
        return { occluded: true, unavailable: true, reason: "hook_error" };
      }
    }

    const checker = getActiveOcclusionChecker();
    if (!checker) {
      if (isCrossWindow) {
        return { occluded: true, unavailable: true, reason: "occlusion_checker_missing" };
      }
      const bwFocused = typeof topHit.bw?.isFocused === "function" ? Boolean(topHit.bw.isFocused()) : true;
      return bwFocused
        ? { occluded: false, unavailable: false, reason: "same_window_focused" }
        : { occluded: true, unavailable: true, reason: "same_window_unfocused_no_checker" };
    }

    // Never disrupt in-strip tab reordering inside the originating strip while still in TAB_STRIP.
    const inSourceStripNow =
      !isCrossWindow &&
      session.phase === DRAG_PHASES.TAB_STRIP &&
      sourceTabStripRect &&
      pointInRect(screenPoint, sourceTabStripRect);
    if (inSourceStripNow) return { occluded: false, unavailable: false, reason: "in_source_strip" };

    let res;
    try {
      res = checker.evaluateOcclusion(screenPoint, topHit.bw, topHit.windowId);
    } catch (_e) {
      res = { occluded: true, authoritative: false, reason: "occlusion_eval_error" };
    }

    if (res && res.authoritative === true) {
      return {
        occluded: res.occluded !== false,
        unavailable: false,
        reason: String(res.reason || (res.occluded !== false ? "external_occluded" : "target_on_top")),
      };
    }

    if (isCrossWindow || res?.finalQueryFailed === true) {
      // Query unavailable / final exact query failed or timed out: NEVER silently write to hidden
      // chat AND NEVER silently convert a drop over a Flops window into a surprise tear-off!
      return {
        occluded: true,
        unavailable: true,
        reason: String(res?.reason || "occlusion_query_unavailable"),
      };
    }

    // Same-window hit (outside source tab strip, e.g. dragging from main CoBrowser -> main Chat)
    // when OS occlusion query is unavailable: allow ONLY while the source window still holds focus.
    const bwFocused = typeof topHit.bw?.isFocused === "function" ? Boolean(topHit.bw.isFocused()) : true;
    return bwFocused
      ? { occluded: false, unavailable: false, reason: "same_window_focused_degraded" }
      : { occluded: true, unavailable: true, reason: String(res?.reason || "same_window_unfocused_degraded") };
  }

  function evaluatePointerDragAtPoint(session, screenPoint) {
    const srcContentBounds = getWindowContentBounds(session.sourceWindowId);
    const srcZoom = getWindowZoomFactor(session.sourceWindowId);
    const sourceTabStripRect = clientRectToScreenRect(
      srcContentBounds,
      session.sourceTabStripClientRect || tabStripClientRects.get(session.sourceWindowId) || null,
      srcZoom,
    );
    let topHit = findTopWindowAtPoint(screenPoint);
    session.occlusionUnavailableReason = "";
    if (topHit) {
      const occ = inspectOcclusionForPointerDrag(session, screenPoint, topHit, sourceTabStripRect);
      if (occ.occluded) {
        if (occ.unavailable) {
          session.occlusionUnavailableReason = occ.reason || "occlusion_query_unavailable";
          topHit = { windowId: "__occlusion_unavailable__" };
        } else {
          // Authoritatively occluded by an external / non-target window: neither source tab strip,
          // chat surface, nor target tab strip / 3b fallback can hijack a drop over another app.
          topHit = { windowId: "__external__" };
        }
      }
    }
    const mw = getMainWindow();
    const mainVisibleNow = Boolean(
      mainDocVisible !== false && mw && !mw.isDestroyed() && mw.isVisible?.() && !mw.isMinimized?.(),
    );
    const mainWindowRect = mainVisibleNow ? getWindowContentBounds(MAIN_HOST_ID) : null;
    const mainChatArea = buildScreenMainChatArea();
    const targetTabStrips = buildScreenTabStrips();

    const resolved = resolvePointerDragTarget({
      screenPoint,
      prevPhase: session.phase,
      sourceWindowId: session.sourceWindowId,
      sourceTabStripRect,
      eligibleForWindowPreview: Boolean(session.eligible && !session.occlusionUnavailableReason),
      hasRefDescriptor: Boolean(session.refDescriptor),
      topWindowHit: topHit,
      mainChatArea,
      mainWindowRect,
      targetTabStrips,
    });

    session.phase = resolved.phase;
    session.previewMode = resolved.previewMode || PREVIEW_MODES.NONE;
    session.targetWindowId = resolved.targetWindowId;
    session.targetConversationId = resolved.targetConversationId;
    session.lastScreenPoint = screenPoint;

    const preview = ensureDragPreview();
    if (resolved.previewMode === PREVIEW_MODES.WINDOW) {
      const workArea = computeDisplayWorkAreaForPoint(screenPoint);
      const layout = computeWindowPreviewLayout({
        screenPoint,
        grabOffset: session.grabOffset,
        sourceTabSize: session.sourceTabSize,
        sourceTabOffset: session.sourceTabOffset,
        sourceContainerSize: session.sourceContainerSize,
        title: session.title,
        size: session.previewSize,
        displayWorkArea: workArea,
        platform: deps?.platform || process.platform,
      });
      const previewBounds = layout.bounds;
      session.lastPreviewBounds = previewBounds;
      if (preview) {
        const tabLayoutChanged =
          session.lastWindowTabInsetX !== layout.tabInsetX ||
          session.lastWindowTabInsetY !== layout.tabInsetY ||
          session.lastWindowTabWidth !== layout.tabWidth ||
          session.lastWindowTabHeight !== layout.tabHeight;
        const needsShow =
          !preview.isVisible() ||
          preview.getCurrentDragId() !== session.dragId ||
          (typeof preview.getCurrentMode === "function" && preview.getCurrentMode() !== PREVIEW_MODES.WINDOW) ||
          tabLayoutChanged;
        if (needsShow) {
          session.lastWindowTabInsetX = layout.tabInsetX;
          session.lastWindowTabInsetY = layout.tabInsetY;
          session.lastWindowTabWidth = layout.tabWidth;
          session.lastWindowTabHeight = layout.tabHeight;
          preview.show({
            dragId: session.dragId,
            mode: PREVIEW_MODES.WINDOW,
            title: session.title,
            url: session.url,
            faviconDataUrl: session.faviconDataUrl,
            snapshotDataUrl: session.snapshotDataUrl,
            tabLeft: layout.tabInsetX,
            tabTop: layout.tabInsetY,
            tabWidth: layout.tabWidth,
            tabHeight: layout.tabHeight,
            bounds: previewBounds,
          });
        } else {
          preview.move(previewBounds);
        }
      }
    } else if (resolved.previewMode === PREVIEW_MODES.CHIP) {
      // Entering valid chat area: collapse expanded window preview into a compact
      // cursor-following webpage tab/chip pill preserving the exact original grab offset
      // (never overwrite `lastPreviewBounds`!).
      const workArea = computeDisplayWorkAreaForPoint(screenPoint);
      const chipBounds = computeChipPreviewBounds({
        screenPoint,
        title: session.title,
        grabOffset: session.grabOffset,
        sourceTabSize: session.sourceTabSize,
        displayWorkArea: workArea,
        allDisplayWorkAreas: computeAllDisplayWorkAreas(),
      });
      if (preview) {
        const needsShow =
          !preview.isVisible() ||
          preview.getCurrentDragId() !== session.dragId ||
          (typeof preview.getCurrentMode === "function" && preview.getCurrentMode() !== PREVIEW_MODES.CHIP);
        if (needsShow) {
          preview.show({
            dragId: session.dragId,
            mode: PREVIEW_MODES.CHIP,
            title: session.title,
            url: session.url,
            faviconDataUrl: session.faviconDataUrl,
            tabWidth: chipBounds.width,
            tabHeight: chipBounds.height,
            bounds: chipBounds,
          });
        } else {
          preview.move(chipBounds);
        }
      }
    } else if (preview && preview.isVisible()) {
      // Hide preview when returning to tab strip or entering invalid drop target; keep
      // snapshot & favicon in session memory so leaving restores instantaneously.
      preview.hide({ clearImage: false });
    }

    // Targeted feedback ONLY to the exact active drop target (NEVER broadcast "drop into me"
    // to other windows or tabs!).
    const nextFeedbackWindowId =
      resolved.phase === DRAG_PHASES.CHAT_REF
        ? MAIN_HOST_ID
        : resolved.phase === DRAG_PHASES.TARGET_TAB_STRIP
          ? resolved.targetWindowId
          : "";

    if (lastFeedbackWindowId && lastFeedbackWindowId !== nextFeedbackWindowId) {
      sendPtrDragFeedbackToWindow(lastFeedbackWindowId, { active: false, phase: "idle" });
    }
    if (nextFeedbackWindowId) {
      const clientPoint = screenToWindowClientPoint(nextFeedbackWindowId, screenPoint);
      sendPtrDragFeedbackToWindow(nextFeedbackWindowId, {
        active: true,
        dragId: session.dragId,
        phase: resolved.phase,
        sourceWindowId: session.sourceWindowId,
        targetWindowId: resolved.targetWindowId,
        targetConversationId: resolved.targetConversationId,
        title: session.title,
        url: session.url,
        screenPoint,
        clientPoint,
      });
      lastFeedbackWindowId = nextFeedbackWindowId;
      lastFeedbackPhase = resolved.phase;
    } else if (lastFeedbackPhase) {
      lastFeedbackWindowId = "";
      lastFeedbackPhase = "";
    }

    return resolved;
  }

  function startPointerDrag(callerId, payload) {
    if (activePtrDrag) {
      cancelPointerDrag(activePtrDrag.dragId, "superseded");
    }
    const kind = String(payload?.kind || "cobrowser").trim().toLowerCase();
    const itemId = String(payload?.itemId || "").trim();
    const sourceWindowId = String(callerId || MAIN_HOST_ID).trim() || MAIN_HOST_ID;

    if (sourceWindowId === MAIN_HOST_ID) {
      mainZOrder = ++zOrderCounter;
    } else {
      const srcRec = hostWindows.get(sourceWindowId);
      if (srcRec) srcRec.zOrder = ++zOrderCounter;
    }

    let ownerConv = String(payload?.ownerConversationId || "").trim();
    let title = String(payload?.title || "");
    let url = String(payload?.url || "");
    let eligible = payload?.canLosslessTransfer !== false;
    let blockedReason = String(payload?.blockedReason || "").trim();
    let liveSummary = null;

    if (kind === "cobrowser" && itemId) {
      const v = validateTransfer({ kind, itemId, ownerConversationId: ownerConv });
      if (!v.ok) {
        eligible = false;
        blockedReason = blockedReason || v.userMessage || v.reason;
        liveSummary = deps?.browserView?.getAuxWindowSummary?.(itemId) || null;
      } else {
        ownerConv = v.ownerConversationId;
        title = v.title || title;
        url = v.url || url;
        liveSummary = deps?.browserView?.getAuxWindowSummary?.(itemId) || null;
      }
    } else {
      eligible = false;
    }

    const refDescriptor = buildAuthoritativeRefDescriptor(sourceWindowId, payload, liveSummary);
    const dragId = `ptr-drag-${++ptrDragSeq}`;
    // Immediately cancel any stale deferred-hide handoff from an immediately preceding tear-off!
    previewHandoffAuxId = "";
    previewHandoffDragId = "";
    const srcStrip = normalizeRect(payload?.sourceTabStripRect);
    if (srcStrip) {
      tabStripClientRects.set(sourceWindowId, srcStrip);
    }
    const srcZoom = getWindowZoomFactor(sourceWindowId);
    const scaledSourceTabSize = scaleSizeToScreen(payload?.sourceTabSize, srcZoom);
    const scaledGrabOffset = scaleOffsetToScreen(payload?.grabOffset, srcZoom);
    const scaledSourceTabOffset = scaleOffsetToScreen(payload?.sourceTabOffset, srcZoom, { allowNegative: true });
    const scaledSourceContainerSize = scaleSizeToScreen(payload?.sourceContainerSize, srcZoom);
    const scaledPreviewSize = scaleSizeToScreen(payload?.previewSize, srcZoom);

    const session = {
      dragId,
      kind,
      itemId,
      itemKey: state.makeItemKey(kind, itemId),
      ownerConversationId: ownerConv,
      sourceWindowId,
      title: title || url || "浏览器标签页",
      url,
      eligible,
      blockedReason,
      refDescriptor,
      sourceTabStripClientRect: srcStrip,
      previewSize: scaledPreviewSize,
      grabOffset: scaledGrabOffset,
      sourceTabSize: scaledSourceTabSize,
      sourceTabOffset: scaledSourceTabOffset,
      sourceContainerSize: scaledSourceContainerSize,
      lastWindowTabInsetX: null,
      lastWindowTabInsetY: null,
      lastWindowTabWidth: null,
      lastWindowTabHeight: null,
      phase: DRAG_PHASES.TAB_STRIP,
      previewMode: PREVIEW_MODES.NONE,
      targetWindowId: sourceWindowId,
      targetConversationId: "",
      lastScreenPoint: resolveScreenPoint(payload?.screenPoint),
      lastPreviewBounds: null,
      faviconDataUrl: undefined,
      snapshotDataUrl: undefined,
      startedAt: Date.now(),
    };
    activePtrDrag = session;
    armPtrDragTimeout(dragId);
    try { getActiveOcclusionChecker()?.onDragStart?.(session.lastScreenPoint); } catch (_e) {}

    // Pre-warm preview window whenever tab can show either full window preview OR chat-area chip.
    if ((eligible || Boolean(refDescriptor)) && kind === "cobrowser" && itemId) {
      try {
        ensureDragPreview()?.warm?.();
      } catch (_e) {}
      if (typeof deps?.browserView?.resolveAuxPreviewFavicon === "function") {
        const isDark = Boolean(deps?.effectiveAppearanceIsDark?.());
        void Promise.resolve(deps.browserView.resolveAuxPreviewFavicon(itemId, { dark: isDark }))
          .then((dataUrl) => {
            if (!activePtrDrag || activePtrDrag.dragId !== dragId) return;
            activePtrDrag.faviconDataUrl = dataUrl || null;
            if (dragPreview && dragPreview.getCurrentDragId() === dragId) {
              dragPreview.updateFavicon?.(dragId, activePtrDrag.faviconDataUrl);
            }
          })
          .catch(() => {});
      }
    }

    // Grab in-memory live snapshot asynchronously for eligible tear-off tabs (never persisted!).
    if (eligible && kind === "cobrowser" && itemId) {
      if (typeof deps?.browserView?.captureAuxPreviewSnapshot === "function") {
        void Promise.resolve(deps.browserView.captureAuxPreviewSnapshot(itemId, 350))
          .then((dataUrl) => {
            if (!activePtrDrag || activePtrDrag.dragId !== dragId) return;
            activePtrDrag.snapshotDataUrl = dataUrl || null;
            if (dragPreview && dragPreview.getCurrentDragId() === dragId) {
              dragPreview.updateSnapshot(dragId, activePtrDrag.snapshotDataUrl);
            }
          })
          .catch(() => {});
      }
    }

    return {
      ok: true,
      dragId,
      eligible,
      blockedReason,
      phase: session.phase,
    };
  }

  function movePointerDrag(callerId, payload) {
    const cur = activePtrDrag;
    const reqDragId = String(payload?.dragId || "");
    if (!cur || (reqDragId && cur.dragId !== reqDragId)) {
      return { ok: false, ignored: true, reason: "no_active_drag" };
    }
    if (cur.sourceWindowId !== callerId) {
      return { ok: false, error: "forbidden" };
    }
    // P3-1: Ignore late move IPC frames arriving while endPointerDrag is awaiting final occlusion verification.
    if (cur.ending) {
      return { ok: true, ignored: true, reason: "drag_ending" };
    }
    const nextStrip = normalizeRect(payload?.sourceTabStripRect);
    if (nextStrip) {
      cur.sourceTabStripClientRect = nextStrip;
      tabStripClientRects.set(callerId, nextStrip);
    }
    const pt = resolveScreenPoint(payload?.screenPoint);
    if (!pt) {
      return { ok: true, phase: cur.phase, targetWindowId: cur.targetWindowId, targetConversationId: cur.targetConversationId };
    }
    armPtrDragTimeout(cur.dragId);
    try { getActiveOcclusionChecker()?.onDragMove?.(pt); } catch (_e) {}
    const resolved = evaluatePointerDragAtPoint(cur, pt);
    return {
      ok: true,
      dragId: cur.dragId,
      phase: resolved.phase,
      previewMode: resolved.previewMode || PREVIEW_MODES.NONE,
      targetWindowId: resolved.targetWindowId,
      targetConversationId: resolved.targetConversationId,
      showPreview: resolved.showPreview,
      showChatRef: resolved.showChatRef,
    };
  }

  function finalizeEndPointerDrag(cur, payload, pt) {
    if (activePtrDrag !== cur) {
      return { ok: true, action: "noop-cancelled" };
    }
    if (pt) {
      evaluatePointerDragAtPoint(cur, pt);
    }

    if (cur.occlusionUnavailableReason) {
      const detail = cur.occlusionUnavailableReason;
      activePtrDrag = null;
      clearPtrDragTimeout();
      clearAllPtrDragFeedback();
      try { getActiveOcclusionChecker()?.onDragEnd?.(); } catch (_e) {}
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const userMessage = "无法确认目标窗口是否被其他应用遮挡，已取消本次跨窗投放以保护对话与标签页状态。";
      sendPtrDragCancelledToWindow(cur.sourceWindowId, cur.dragId, "occlusion_check_unavailable");
      return {
        ok: false,
        blocked: true,
        action: "blocked",
        reason: "occlusion_check_unavailable",
        detail,
        userMessage,
      };
    }

    const decision = resolvePointerDragDropAction({
      phase: cur.phase,
      targetWindowId: cur.targetWindowId,
      targetConversationId: cur.targetConversationId,
      sourceWindowId: cur.sourceWindowId,
      eligibleForWindowPreview: cur.eligible,
      hasRefDescriptor: Boolean(cur.refDescriptor),
      hasSourceReorderSlot: Boolean(payload?.hasSourceReorderSlot),
      previewBounds: cur.lastPreviewBounds,
      screenPoint: pt,
    });

    activePtrDrag = null;
    clearPtrDragTimeout();
    clearAllPtrDragFeedback();
    try { getActiveOcclusionChecker()?.onDragEnd?.(); } catch (_e) {}

    if (decision.action === "insert-chat-ref") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const mw = getMainWindow();
      const clientPoint = screenToWindowClientPoint(MAIN_HOST_ID, pt);
      if (mw && !mw.isDestroyed()) {
        try {
          mw.webContents.send("aux:ptr-drag-commit-chat-ref", {
            dragId: cur.dragId,
            targetConversationId: decision.targetConversationId,
            refDescriptor: cur.refDescriptor,
            screenPoint: pt,
            clientPoint,
          });
        } catch (_e) {}
      }
      return {
        ok: true,
        action: "insert-chat-ref",
        targetConversationId: decision.targetConversationId,
      };
    }

    if (decision.action === "commit-source-reorder") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      return { ok: true, action: "commit-source-reorder" };
    }

    if (decision.action === "reclaim-to-main") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const reclaimed = reclaimItemToMain({
        itemKey: cur.itemKey,
        activateInMain: true,
      });
      return { ...reclaimed, action: reclaimed.ok ? "reclaim-to-main" : "cancel" };
    }

    if (decision.action === "move-to-aux") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const moved = detachOrMoveItem({
        kind: cur.kind,
        itemId: cur.itemId,
        ownerConversationId: cur.ownerConversationId,
        targetAuxWindowId: decision.targetAuxWindowId,
        dropPoint: pt,
        activateWindow: true,
        syncConversation: false,
      });
      return { ...moved, action: moved.ok ? "move-to-aux" : "blocked" };
    }

    if (decision.action === "tear-off-new-aux") {
      // Single-tab aux window dragged outside: reposition existing live aux window directly
      // without creating/destroying a BrowserWindow!
      if (cur.sourceWindowId !== MAIN_HOST_ID) {
        const srcSnap = state.getAuxWindowSnapshot(cur.sourceWindowId);
        const totalItemsInSrc = (srcSnap?.conversations || []).reduce((sum, c) => sum + c.itemCount, 0);
        const srcRec = hostWindows.get(cur.sourceWindowId);
        if (totalItemsInSrc <= 1 && srcRec?.bw && !srcRec.bw.isDestroyed()) {
          try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
          const curBounds = srcRec.bw.getBounds();
          const target = decision.bounds || {
            x: (pt?.x ?? curBounds.x) - curBounds.width / 2,
            y: (pt?.y ?? curBounds.y) - 24,
            width: curBounds.width,
            height: curBounds.height,
          };
          const clamped = clampWindowBoundsToDisplay(deps.screen, {
            ...target,
            width: curBounds.width,
            height: curBounds.height,
          });
          try {
            srcRec.bw.setBounds(clamped);
            srcRec.bw.show();
            srcRec.bw.focus();
          } catch (_e) {}
          return {
            ok: true,
            action: "repositioned-single-aux",
            auxWindowId: cur.sourceWindowId,
            bounds: clamped,
          };
        }
      }

      const detached = detachOrMoveItem({
        kind: cur.kind,
        itemId: cur.itemId,
        ownerConversationId: cur.ownerConversationId,
        dropPoint: pt,
        targetBounds: decision.bounds,
        activateWindow: true,
      });
      if (detached.ok && detached.isNewWindow && detached.auxWindowId && dragPreview?.isVisible?.()) {
        // Seamless handoff: hide preview when new aux window emits ready-to-show (max 240ms fallback),
        // strictly scoped to `cur.dragId` so a subsequent rapid drag can never inherit stale pixels or timers.
        previewHandoffAuxId = detached.auxWindowId;
        previewHandoffDragId = cur.dragId;
        dragPreview.hide({ clearImage: true, deferMs: 240, expectedDragId: cur.dragId });
      } else {
        try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      }
      return { ...detached, action: detached.ok ? "tear-off-new-aux" : "blocked" };
    }

    try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
    return { ok: true, action: "cancel", reason: decision.reason || "cancelled" };
  }

  function endPointerDrag(callerId, payload) {
    const cur = activePtrDrag;
    const reqDragId = String(payload?.dragId || "");
    if (!cur || (reqDragId && cur.dragId !== reqDragId)) {
      return { ok: true, action: "noop-no-session" };
    }
    if (cur.sourceWindowId !== callerId) {
      return { ok: false, error: "forbidden" };
    }
    if (cur.ending) {
      return { ok: true, action: "noop-ending" };
    }
    cur.ending = true;

    const nextStrip = normalizeRect(payload?.sourceTabStripRect);
    if (nextStrip) {
      cur.sourceTabStripClientRect = nextStrip;
      tabStripClientRects.set(callerId, nextStrip);
    }

    const pt = resolveScreenPoint(payload?.screenPoint) || cur.lastScreenPoint;
    const checker = typeof deps?.isPointOccludedByExternalApp === "function" ? null : getActiveOcclusionChecker();
    if (pt && checker && typeof checker.needsAsyncFinalEvaluation === "function" && checker.needsAsyncFinalEvaluation()) {
      return Promise.resolve(checker.prepareFinalEvaluation(pt))
        .catch(() => {})
        .then(() => finalizeEndPointerDrag(cur, payload, pt));
    }
    return finalizeEndPointerDrag(cur, payload, pt);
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
    tabStripClientRects.delete(auxId);
    if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
      cancelPointerDrag(activePtrDrag.dragId, "source-window-destroyed");
    }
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

  function createAuxBrowserWindow(auxId, { dropPoint = null, targetBounds = null, activate = true } = {}) {
    const existing = hostWindows.get(auxId);
    if (existing && existing.bw && !existing.bw.isDestroyed()) {
      return existing;
    }
    const { BrowserWindow, screen, appRoot, getSelectedIconPath, effectiveAppearanceIsDark } = deps;
    const isDark = typeof effectiveAppearanceIsDark === "function" ? Boolean(effectiveAppearanceIsDark()) : false;
    const normTargetBounds = normalizeRect(targetBounds);
    const desiredBounds = normTargetBounds
      ? normTargetBounds
      : dropPoint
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
    bw.on("blur", () => {
      if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
        cancelPointerDrag(activePtrDrag.dragId, "aux-blur");
      }
    });
    hookEscapeOnWebContents(bw.webContents);
    bw.on("show", () => {
      rec.visible = true;
      rec.hiddenForBackground = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("hide", () => {
      // On macOS, AppKit occlusion notifications can emit `hide` while bw.isVisible() is still true.
      // Ignore phantom occlusion hides; genuine hides have bw.isVisible() === false synchronously.
      if (!bw.isDestroyed() && bw.isVisible()) return;
      if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
        cancelPointerDrag(activePtrDrag.dragId, "aux-hidden");
      }
      rec.visible = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("minimize", () => {
      if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
        cancelPointerDrag(activePtrDrag.dragId, "aux-minimized");
      }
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
      if (previewHandoffAuxId === auxId) {
        const expectedId = previewHandoffDragId;
        previewHandoffAuxId = "";
        previewHandoffDragId = "";
        try { dragPreview?.hide({ clearImage: true, expectedDragId: expectedId }); } catch (_e) {}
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
    targetBounds = null,
    activateWindow = true,
    activateInAux = true,
    syncConversation = false,
  } = {}) {
    const validated = validateTransfer({ kind, itemId, ownerConversationId });
    if (!validated.ok) return validated;

    const prevPlacement = state.getItemPlacement(kind, itemId);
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

    let auxRec;
    try {
      auxRec = createAuxBrowserWindow(placed.targetAuxWindowId, {
        dropPoint,
        targetBounds,
        activate: activateWindow,
      });
    } catch (_err) {
      // Atomic rollback: NEVER leave live WebContentsView orphaned in state if BrowserWindow creation fails!
      try {
        if (prevPlacement && prevPlacement.hostWindowId && prevPlacement.hostWindowId !== MAIN_HOST_ID) {
          state.placeItemInAux({
            kind,
            itemId,
            ownerConversationId: prevPlacement.ownerConversationId,
            targetAuxWindowId: prevPlacement.hostWindowId,
            title: prevPlacement.title,
            url: prevPlacement.url,
            meta: prevPlacement.meta,
            canLosslessTransfer: true,
            activateInAux: true,
          });
        } else {
          state.reclaimItemToMain({ itemKey: placed.itemKey });
        }
      } catch (_rollbackErr) {}
      deps?.browserView?.applyBounds?.();
      broadcastAllAuxSnapshots();
      broadcastGlobalStateToMain();
      return {
        ok: false,
        blocked: true,
        reason: "create_aux_window_failed",
        userMessage: "创建独立辅助窗口失败，原网页已安全保留在原位置。",
      };
    }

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
    if (activePtrDrag) {
      cancelPointerDrag(activePtrDrag.dragId, "background-hide");
    } else {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
    }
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
      if (activePtrDrag && activePtrDrag.kind === "cobrowser" && activePtrDrag.itemId === String(wid || "")) {
        cancelPointerDrag(activePtrDrag.dragId, "page-destroyed");
      }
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
    onAccountScopeChanged(info) {
      handleAccountScopeChanged(info || {});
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
    if (deps.powerMonitor && !powerMonitorHooked) {
      powerMonitorHooked = true;
      try {
        deps.powerMonitor.on?.("lock-screen", () => cancelAllDragsForSystemEvent("lock-screen"));
        deps.powerMonitor.on?.("suspend", () => cancelAllDragsForSystemEvent("suspend"));
      } catch (_e) {}
    }
    if (deps.app && !escapeWebContentsHooked && typeof deps.app.on === "function") {
      escapeWebContentsHooked = true;
      try {
        deps.app.on("web-contents-created", (_event, wc) => hookEscapeOnWebContents(wc));
      } catch (_e) {}
    }
    if (
      typeof deps.isPointOccludedByExternalApp !== "function" &&
      !deps.occlusionChecker &&
      !defaultOcclusionChecker
    ) {
      defaultOcclusionChecker = createAuxWindowOcclusionChecker({
        appRoot: deps.appRoot || path.resolve(__dirname, ".."),
        resourcesPath: process.resourcesPath || "",
        isPackaged: Boolean(deps.app?.isPackaged),
        platform: deps.platform || process.platform,
        screen: deps.screen || null,
        getPreviewWindow: () => dragPreview?.getWindow?.() || null,
      });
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

    // Chrome-style pointer-driven tab drag IPC (minimal start / move / end / cancel + drop surfaces).
    ipcMain.handle("aux:ptr-drag-start", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const callerId = auxId || MAIN_HOST_ID;
      if (auxId) {
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (isMain && payload?.itemId) {
        const existing = state.getItemPlacement(payload?.kind || "cobrowser", payload.itemId);
        if (existing && existing.hostWindowId && existing.hostWindowId !== MAIN_HOST_ID) {
          return { ok: false, error: "item_hosted_in_aux" };
        }
      }
      return startPointerDrag(callerId, payload || {});
    });

    ipcMain.handle("aux:ptr-drag-move", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      return movePointerDrag(auxId || MAIN_HOST_ID, payload || {});
    });

    ipcMain.handle("aux:ptr-drag-end", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      return endPointerDrag(auxId || MAIN_HOST_ID, payload || {});
    });

    ipcMain.handle("aux:ptr-drag-cancel", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const callerId = auxId || MAIN_HOST_ID;
      if (activePtrDrag && activePtrDrag.sourceWindowId !== callerId) {
        return { ok: false, error: "forbidden" };
      }
      return cancelPointerDrag(String(payload?.dragId || ""), String(payload?.reason || "cancelled"));
    });

    ipcMain.handle("aux:update-drop-surfaces", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isMain = !auxId && isMainCaller(event);
      if (!auxId && !isMain) return { ok: false, error: "forbidden" };
      const callerId = auxId || MAIN_HOST_ID;
      if (payload && Object.prototype.hasOwnProperty.call(payload, "tabStripRect")) {
        const norm = normalizeRect(payload.tabStripRect);
        if (norm) tabStripClientRects.set(callerId, norm);
        else tabStripClientRects.delete(callerId);
      }
      if (isMain && payload && Object.prototype.hasOwnProperty.call(payload, "docVisible")) {
        mainDocVisible = payload.docVisible !== false;
      }
      if (isMain && payload && Object.prototype.hasOwnProperty.call(payload, "chatArea")) {
        const ca = payload.chatArea;
        const normRect = normalizeRect(ca?.rect);
        const cid = String(ca?.conversationId || "").trim();
        if (ca && Object.prototype.hasOwnProperty.call(ca, "docVisible")) {
          mainDocVisible = ca.docVisible !== false;
        }
        if (ca && cid && normRect) {
          mainChatSurface = {
            conversationId: cid,
            canAcceptRef: Boolean(ca.canAcceptRef),
            docVisible: ca.docVisible !== false,
            clientRect: normRect,
          };
        } else {
          mainChatSurface = null;
        }
      }
      return { ok: true };
    });

    ipcMain.handle("aux:reset-for-account-change", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      return handleAccountScopeChanged({
        authenticated: false,
        reason: String(payload?.reason || "logout"),
      });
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
    clearPtrDragTimeout();
    activePtrDrag = null;
    previewHandoffAuxId = "";
    mainChatSurface = null;
    mainDocVisible = true;
    tabStripClientRects.clear();
    if (defaultOcclusionChecker) {
      try { defaultOcclusionChecker.destroy(); } catch (_e) {}
      defaultOcclusionChecker = null;
    }
    if (dragPreview) {
      try { dragPreview.destroy(); } catch (_e) {}
      dragPreview = null;
    }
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
    isPreviewWindow,
    isAuxShellUrl,
    isTrustedHostWebContents,
    hasVisibleWindows,
    startPointerDrag,
    movePointerDrag,
    endPointerDrag,
    cancelPointerDrag,
    handleAccountScopeChanged,
    cancelAllDragsForSystemEvent,
    hookEscapeOnWebContents,
    setDropSurfacesForTest: ({ windowId = MAIN_HOST_ID, tabStripRect, chatArea, docVisible } = {}) => {
      if (tabStripRect !== undefined) {
        const norm = normalizeRect(tabStripRect);
        if (norm) tabStripClientRects.set(windowId, norm);
        else tabStripClientRects.delete(windowId);
      }
      if (windowId === MAIN_HOST_ID && docVisible !== undefined) {
        mainDocVisible = docVisible !== false;
      }
      if (windowId === MAIN_HOST_ID && chatArea !== undefined) {
        const norm = normalizeRect(chatArea?.rect);
        const cid = String(chatArea?.conversationId || "").trim();
        if (chatArea && Object.prototype.hasOwnProperty.call(chatArea, "docVisible")) {
          mainDocVisible = chatArea.docVisible !== false;
        }
        mainChatSurface = chatArea && cid && norm
          ? {
              conversationId: cid,
              canAcceptRef: Boolean(chatArea.canAcceptRef),
              docVisible: chatArea.docVisible !== false,
              clientRect: norm,
            }
          : null;
      }
    },
    hasProductionOcclusionChecker: () => Boolean(defaultOcclusionChecker),
    getOcclusionChecker: () => getActiveOcclusionChecker(),
    getDragPreviewController: () => dragPreview,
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
