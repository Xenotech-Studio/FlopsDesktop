import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDownToLine, BookOpen, FileCode2, FileText, FolderKanban, Globe, Mic, Plus, Table2, X } from "lucide-react";
import { CobrowserAddressBar, CobrowserTabItem } from "./CobrowserChromeShared.jsx";
import { CobrowserAddressTrailingControls, CobrowserBookmarkStarButton } from "./CobrowserAddressBarControls.jsx";
import CobrowserDialog from "./CobrowserDialog.jsx";

function AuxNonBrowserTabIcon({ item }) {
  if (!item) return null;
  const kind = String(item.kind || "").toLowerCase();
  if (kind === "cocoder") {
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cocoder" aria-hidden="true">
        <FileCode2 size={14} strokeWidth={2} />
        {item.meta?.dirty ? <span className="aux-tab-dirty-dot" title="有未保存改动" /> : null}
      </span>
    );
  }
  if (kind === "cowriter") {
    const docKind = String(item.meta?.docKind || "").toLowerCase();
    const Icon =
      docKind === "paper"
        ? BookOpen
        : docKind === "flowbase"
          ? Table2
          : docKind === "transcription"
            ? Mic
            : docKind === "webpage"
              ? Globe
              : FileText;
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--cowriter" aria-hidden="true">
        <Icon size={14} strokeWidth={2} />
      </span>
    );
  }
  if (kind === "coplanner") {
    return (
      <span className="aux-tab-kind-icon aux-tab-kind-icon--coplanner" aria-hidden="true">
        <FolderKanban size={14} strokeWidth={2} />
      </span>
    );
  }
  return null;
}
import ExternalReferenceCard from "./ExternalReferenceCard.jsx";
import ExternalWaitCard from "./ExternalWaitCard.jsx";
import { formatComposerDraftErrorNotice } from "../lib/cobrowserShowDocBridge.js";
import { computeTabReorderSlot } from "../flops-chat-ui/tabDragSession.js";
import {
  createCobrowserPointerTabDragController,
  getUntransformedTabRect,
  serializeClientRect,
} from "../lib/cobrowserPointerTabDrag.mjs";
import { ZOOM_DEFAULT, nextZoom, normalizeZoom } from "../lib/cobrowserZoom.mjs";
import { describeAuxIpcError, isMissingIpcHandlerError } from "../lib/auxIpcError.mjs";
import {
  inspectAuxSlotPreBlurGuard,
  setCowriterDocReclaimFreeze,
  isCowriterDocMutatedWhileFrozen,
  markCowriterDocInitialExportBaseline,
  setCowriterDocCommitLock,
  markCowriterDocCommitLockTerminal,
} from "../lib/auxWorkspaceHandoff.js";
import "./AuxWorkspaceWindowRoot.css";

function getInitialQueryParams() {
  try {
    const params = new URLSearchParams(window.location.search || "");
    return {
      platform: params.get("platform") || window.flopsAuxWindow?.platform || "",
      theme: params.get("theme") === "dark" ? "dark" : "light",
    };
  } catch (_e) {
    return {
      platform: window.flopsAuxWindow?.platform || "",
      theme: "light",
    };
  }
}

function getActiveItem(state) {
  if (!state || state.displayMode !== "active") return null;
  const items = Array.isArray(state.items) ? state.items : [];
  return items.find((i) => i.itemKey === state.activeItemKey) || items[0] || null;
}

function formatAddressUrl(raw) {
  const s = String(raw || "");
  if (!s || s === "about:blank" || s === "flops://newtab") return "";
  return s;
}

function escapeAttrVal(raw) {
  return String(raw || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Synchronous pre-blur DOM/ownership fallback guard for aux tab drags (pointer drag,
 * unmounted tabs, and HTML5 drag fallback).
 * Delegates `cowriter` and `coplanner` directly to the canonical
 * `inspectAuxSlotPreBlurGuard(slotEl, item)` in `auxWorkspaceHandoff.js` so aux
 * windows share 100% identical guard rules with main window (FlowBase dirty/inline/
 * dialogs, idle EditableTitle focus, ImageCropOverlay, scoped standalone FlowTask,
 * and fail-closed orphan editing portals).
 */
function capturePreBlurAuxNonBrowserGuard(viewportEl, item) {
  if (!item || !item.itemKey || item.kind === "cobrowser") return { ok: true };
  const kind = String(item.kind || "").toLowerCase();
  const slotSel = `.aux-kind-slot[data-aux-item-key="${escapeAttrVal(item.itemKey)}"]`;
  const slotEl = viewportEl?.querySelector?.(slotSel) || null;

  if (kind === "cowriter" || kind === "coplanner") {
    return inspectAuxSlotPreBlurGuard(slotEl, item, { action: "transfer" });
  }

  if (kind === "cocoder" && slotEl) {
    if (slotEl.querySelector?.(".aux-draft-recovery-banner")) {
      return {
        ok: false,
        blocked: true,
        reason: "unapplied_draft_conflict",
        userMessage: "该文件存在未处理的跨窗草稿或并发冲突，请先处理后再移出或收回。",
      };
    }
    if (slotEl.querySelector?.(".cocoder-ext-banner, .cocoder-view-extbanner")) {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_external_conflict_blocked",
        userMessage: "该文件存在未解决的外部修改冲突，请先处理冲突后再跨窗迁移。",
      };
    }
    if (slotEl.querySelector?.(".cocoder-save-indi--saving")) {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_saving_in_progress",
        userMessage: "该文件正在保存中，请等待保存完成后再跨窗迁移。",
      };
    }
    if (slotEl.querySelector?.(".cocoder-save-indi--error")) {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_save_error_blocked",
        userMessage: "该文件上次保存失败且有未落盘改动，请先重试保存后再跨窗迁移。",
      };
    }
  }
  return { ok: true };
}

/**
 * Real React root for Auxiliary Workspace Windows (`#/aux-workspace`).
 *
 * Shares the EXACT `.cowriter-doc-pane.left-pane-placeholder--cobrowser`,
 * `.cobrowser-bar`, `CobrowserTabItem`, `CobrowserAddressBar`, and `CobrowserDialog`
 * components and stylesheets (`src/app.css`, `src/cowriter-desktop.css`, `src/theme-desktop.css`)
 * with main window's `CobrowserPane` so visual styling stays 100% single-source.
 */
export default function AuxWorkspaceWindowRoot({ loadMultiKindHosts = null } = {}) {
  const aux = typeof window !== "undefined" ? window.flopsAuxWindow : null;
  const initMeta = useMemo(() => getInitialQueryParams(), []);
  const platform = initMeta.platform;
  const isDarwin = platform === "darwin";
  const isWin32 = platform === "win32";

  const [auxState, setAuxState] = useState(null);
  const [sessionContext, setSessionContext] = useState(null);
  const [auxCocoderDeviceStatus, setAuxCocoderDeviceStatus] = useState(null);
  const [mountedCollabItems, setMountedCollabItems] = useState({});
  const [multiKindModule, setMultiKindModule] = useState(null);
  const [multiKindLoadFailed, setMultiKindLoadFailed] = useState(false);
  const [preloadMultiKindRequested, setPreloadMultiKindRequested] = useState(false);
  const multiKindModuleRef = useRef(null);
  multiKindModuleRef.current = multiKindModule;
  const lastSessionAccountSigRef = useRef("");
  const multiKindLoadStartedRef = useRef(false);
  const auxBootstrapDoneRef = useRef(false);
  const handoffNotifiedDragIdRef = useRef("");
  const [incomingHtml5Drag, setIncomingHtml5Drag] = useState(null);
  const [incomingTabStripDrop, setIncomingTabStripDrop] = useState(false);
  const hostHandlersRef = useRef(new Map()); // itemKey -> { beforeClose, exportHandoff }

  const registerHostHandlers = useCallback((itemKey, handlers) => {
    const key = String(itemKey || "").trim();
    if (!key || !handlers) return () => {};
    hostHandlersRef.current.set(key, handlers);
    return () => {
      if (hostHandlersRef.current.get(key) === handlers) {
        hostHandlersRef.current.delete(key);
      }
    };
  }, []);
  const [reorderDropLeft, setReorderDropLeft] = useState(null);
  const [maximized, setMaximized] = useState(false);
  const [navNotice, setNavNotice] = useState("");
  const [addressDraft, setAddressDraft] = useState("");
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressBarHidden, setAddressBarHidden] = useState(false);
  const [reloadPressed, setReloadPressed] = useState(false);
  const [draggingItemKey, setDraggingItemKey] = useState("");
  const [handoffSettling, setHandoffSettling] = useState(false);
  const [creatingTab, setCreatingTab] = useState(false);
  const [reclaimingWindow, setReclaimingWindow] = useState(false);
  const reclaimingWindowRef = useRef(false);
  const [bookmarks, setBookmarks] = useState([]);
  const [proxyState, setProxyState] = useState({ mode: "direct", buttonEnabled: false });
  const [chromeMenuOpen, setChromeMenuOpen] = useState(false);
  const [tabContextMenu, setTabContextMenu] = useState(null);
  const tabContextMenuRef = useRef(null);
  const [auxZoom, setAuxZoom] = useState(ZOOM_DEFAULT);
  const auxZoomRef = useRef(ZOOM_DEFAULT);
  auxZoomRef.current = auxZoom;
  const [externalRefBusy, setExternalRefBusy] = useState(false);
  const [externalRefOverlayVisible, setExternalRefOverlayVisible] = useState(false);
  const [externalWaitBusy, setExternalWaitBusy] = useState(false);
  const [showDocCard, setShowDocCard] = useState(null);
  const [viewportStill, setViewportStill] = useState(undefined);
  const [viewportStillPainted, setViewportStillPainted] = useState(false);
  const showDocHandledRef = useRef("");

  const auxPortsBridge = useMemo(() => {
    if (!aux || typeof aux.getPortsStatus !== "function") return null;
    return { status: () => aux.getPortsStatus() };
  }, [aux]);
  const auxWebApiBrowser = useMemo(() => {
    if (!aux) return null;
    const hasRefs = typeof aux.externalReferenceAction === "function" && typeof aux.onExternalReferences === "function";
    const hasWaits = typeof aux.externalWaitAction === "function" && typeof aux.onExternalWaits === "function";
    if (!hasRefs && !hasWaits) return null;
    return {
      ...(hasRefs
        ? {
            externalReferenceAction: (payload) =>
              Promise.resolve()
                .then(() => aux.externalReferenceAction(payload))
                .catch((err) => {
                  if (!isMissingIpcHandlerError(err)) {
                    console.error("[aux] externalReferenceAction error:", err);
                  }
                  return { ok: false, error: err?.message || "external_reference_failed" };
                }),
            onExternalReferences: (cb) => aux.onExternalReferences(cb),
          }
        : {}),
      ...(hasWaits
        ? {
            externalWaitAction: (payload) =>
              Promise.resolve()
                .then(() => aux.externalWaitAction(payload))
                .catch((err) => {
                  if (!isMissingIpcHandlerError(err)) {
                    console.error("[aux] externalWaitAction error:", err);
                  }
                  return { ok: false, error: err?.message || "external_wait_failed" };
                }),
            onExternalWaits: (cb) => aux.onExternalWaits(cb),
          }
        : {}),
    };
  }, [aux]);

  const paneContainerRef = useRef(null);
  const viewportRef = useRef(null);
  const tabBarRef = useRef(null);
  const innerTabsTrackRef = useRef(null);
  const bookmarkBtnRef = useRef(null);
  const bookmarkListBtnRef = useRef(null);
  const proxyBtnRef = useRef(null);
  const moreBtnRef = useRef(null);
  const noticeTimerRef = useRef(null);
  const reloadTimerRef = useRef(null);
  const auxStateRef = useRef(null);
  auxStateRef.current = auxState;
  const pointerDragRef = useRef(null);
  const handoffSlideRef = useRef({
    dragId: "",
    itemKey: "",
    deltaX: 0,
    reducedMotion: false,
    durationMs: 180,
    played: false,
    tabEl: null,
    timer: null,
    onEnd: null,
  });

  const clearHandoffTabSlide = useCallback(() => {
    const h = handoffSlideRef.current;
    if (h.timer) {
      clearTimeout(h.timer);
      h.timer = null;
    }
    if (h.tabEl) {
      if (h.onEnd) {
        try { h.tabEl.removeEventListener("transitionend", h.onEnd); } catch (_e) {}
      }
      try {
        h.tabEl.style.transform = "";
        delete h.tabEl.dataset.handoffSlide;
      } catch (_e) {}
      h.tabEl = null;
    }
    h.onEnd = null;
    h.played = false;
    setHandoffSettling(false);
  }, []);

  // Source-window drag tracking for aux -> main / aux -> aux2 / same-window reorder
  const activeDragTokenRef = useRef(0);
  const activeDragIdRef = useRef("");
  const activeDragItemKeyRef = useRef("");
  const activeDragStartPromiseRef = useRef(null);
  const html5PreBlurGuardRef = useRef(null);
  const dropSettledInSelfRef = useRef(false);
  const dragCancelledInSelfRef = useRef(false);

  const showNavNotice = useCallback((msg) => {
    const text = String(msg || "").trim();
    if (!text) return;
    setNavNotice(text);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNavNotice("");
    }, 3600);
  }, []);

  const reportAuxIpcError = useCallback(
    (tag, err, { fallbackMessage, oldMainMessage = "", notify = true, channelPrefix = "aux:" } = {}) => {
      const info = describeAuxIpcError(err, { fallbackMessage, oldMainMessage, channelPrefix });
      if (!info.isOldMain) {
        console.error(`[aux] ${tag} error:`, err);
      }
      if (notify && info.message) {
        showNavNotice(info.message);
      }
      return info;
    },
    [showNavNotice],
  );

  const handleOpenPortForward = useCallback(async () => {
    if (!aux?.openPortForward) return;
    try {
      const res = await aux.openPortForward();
      if (res && res.ok === false) {
        console.error("[aux] openPortForward failed:", res);
        showNavNotice(res.userMessage || (res.error ? `打开端口转发失败：${res.error}` : "打开端口转发失败"));
      }
    } catch (err) {
      reportAuxIpcError("openPortForward", err, {
        fallbackMessage: "打开端口转发失败",
        oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可打开端口转发",
      });
    }
  }, [aux, showNavNotice, reportAuxIpcError]);

  const handleOpenManagementTab = useCallback(
    async (payload, label = "管理页") => {
      if (!aux?.openManagementTab) return;
      try {
        const res = await aux.openManagementTab(payload);
        if (res && res.ok === false) {
          console.error("[aux] openManagementTab failed:", res);
          showNavNotice(res.userMessage || (res.error ? `打开${label}失败：${res.error}` : `无法打开${label}`));
        }
      } catch (err) {
        reportAuxIpcError("openManagementTab", err, {
          fallbackMessage: `打开${label}失败`,
          oldMainMessage: `当前运行的主进程版本较旧，重启应用后即可打开${label}`,
        });
      }
    },
    [aux, showNavNotice, reportAuxIpcError],
  );

  // Theme sync with main window (drives html[data-theme="dark"] rules in app.css/theme-desktop.css)
  useEffect(() => {
    document.documentElement.dataset.theme = initMeta.theme;
    if (!aux?.onThemeChanged) return undefined;
    return aux.onThemeChanged((payload) => {
      document.documentElement.dataset.theme = payload?.theme === "dark" ? "dark" : "light";
    });
  }, [aux, initMeta.theme]);

  // Windows maximize state sync
  useEffect(() => {
    if (!isWin32 || !aux) return undefined;
    void aux.windowGetMaximized?.().then((res) => {
      setMaximized(Boolean(res?.isMaximized));
    }).catch(() => {});
    return aux.onMaximizedState?.((payload) => {
      setMaximized(Boolean(payload?.isMaximized));
    });
  }, [aux, isWin32]);

  // Subscribe to main-process aux state + cross-window drag state
  useEffect(() => {
    if (!aux) return undefined;
    let alive = true;
    const fetchAuxBootstrapData = () => {
      if (auxBootstrapDoneRef.current) return;
      auxBootstrapDoneRef.current = true;
      void Promise.resolve()
        .then(() => aux.getSessionContext?.())
        .then((res) => {
          if (alive && res?.ok && res.session && typeof res.session === "object") {
            setSessionContext(res.session);
          }
        })
        .catch(() => {});
      void Promise.resolve()
        .then(() => aux.listBookmarks?.())
        .then((res) => {
          if (alive && Array.isArray(res?.bookmarks)) setBookmarks(res.bookmarks);
        })
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] listBookmarks error:", err);
        });
      void Promise.resolve()
        .then(() => aux.getProxyState?.())
        .then((res) => {
          if (alive && res?.state && typeof res.state === "object") setProxyState(res.state);
        })
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] getProxyState error:", err);
        });
      void Promise.resolve()
        .then(() => aux.getZoom?.())
        .then((res) => {
          const z = Number(res?.zoom);
          if (alive && Number.isFinite(z) && z > 0) {
            auxZoomRef.current = z;
            setAuxZoom(z);
          }
        })
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] getZoom error:", err);
        });
    };
    const offState = aux.onState?.((nextState) => {
      if (!alive) return;
      setAuxState(nextState);
      if (nextState?.auxWindowId) {
        fetchAuxBootstrapData();
      }
      const nextZ = Number(nextState?.zoom);
      if (Number.isFinite(nextZ) && nextZ > 0) {
        auxZoomRef.current = nextZ;
        setAuxZoom(nextZ);
      }
      if (nextState?.proxyState && typeof nextState.proxyState === "object") {
        setProxyState(nextState.proxyState);
      }
    });
    const offPreloadKind = aux.onPreloadKind?.((payload) => {
      if (!alive) return;
      const k = String(payload?.kind || "").trim().toLowerCase();
      if (k === "cocoder" || k === "cowriter" || k === "coplanner") {
        setPreloadMultiKindRequested(true);
      }
    });
    const offBookmarks = aux.onBookmarksChanged?.((payload) => {
      if (alive && Array.isArray(payload?.bookmarks)) setBookmarks(payload.bookmarks);
    });
    const offProxy = aux.onProxyState?.((st) => {
      if (alive && st && typeof st === "object") setProxyState(st);
    });
    const offZoom = aux.onZoom?.((payload) => {
      const z = Number(payload?.zoom);
      if (alive && Number.isFinite(z) && z > 0) {
        auxZoomRef.current = z;
        setAuxZoom(z);
      }
    });
    const offChromeVis = aux.onChromeVisibility?.((payload) => {
      if (alive) setChromeMenuOpen(Boolean(payload?.visible));
    });
    const offPtrFeedback = aux.onPtrDragFeedback?.((payload) => {
      if (!alive) return;
      const curAuxId = auxStateRef.current?.auxWindowId || "";
      const isTargetedStrip = Boolean(
        payload &&
        payload.active &&
        payload.phase === "target-tab-strip" &&
        curAuxId &&
        payload.targetWindowId === curAuxId,
      );
      setIncomingTabStripDrop(isTargetedStrip);
    });
    const offPtrCancelled = aux.onPtrDragCancelled?.((payload) => {
      if (!alive) return;
      pointerDragRef.current?.cancelFromMain?.(payload?.dragId || "", payload?.reason || "main-cancelled");
    });
    const offSession = aux.onSessionContext?.((nextSession) => {
      if (!alive) return;
      const normalized = nextSession && typeof nextSession === "object" ? nextSession : null;
      const nextSig = normalized
        ? `${String(normalized.user_id || "").trim()}@${String(normalized.server_base_url || "").trim().replace(/\/+$/, "").toLowerCase()}`
        : "";
      const prevSig = lastSessionAccountSigRef.current;
      // On logout (null) OR cross-account switch, immediately wipe ALL module-level singletons
      // (flowtaskCoreInit._session, file_to_url.remoteBase, cowriterDocSession POOL, CoCoder baselines,
      // and transport pubkey cache) even when this aux window stays alive hosting a `__global__` tab!
      if (!normalized || (prevSig && nextSig && prevSig !== nextSig)) {
        try { multiKindModuleRef.current?.resetAuxMultiKindSingletons?.(); } catch (_e) {}
        setAuxCocoderDeviceStatus(null);
      }
      lastSessionAccountSigRef.current = nextSig;
      setSessionContext(normalized);
    });
    const offDragState = aux.onDragState?.((payload) => {
      if (!alive) return;
      const curAuxId = auxStateRef.current?.auxWindowId || "";
      if (payload?.active && payload.drag && payload.drag.sourceWindowId !== curAuxId) {
        setIncomingHtml5Drag(payload.drag);
      } else {
        setIncomingHtml5Drag(null);
      }
    });
    const offBeforeClose = aux.onBeforeCloseItem?.(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      const itemKey = String(payload?.itemKey || "").trim();
      if (!reqId) return;
      const handler = hostHandlersRef.current.get(itemKey)?.beforeClose;
      if (typeof handler !== "function") {
        aux.replyBeforeCloseItem?.(reqId, {
          ok: false,
          blocked: true,
          reason: "host_not_mounted",
          userMessage: "页面尚未完成挂载，暂不能安全关闭，已保留标签页。",
        });
        return;
      }
      try {
        const res = await handler();
        aux.replyBeforeCloseItem?.(reqId, res && typeof res === "object" ? res : { ok: false, blocked: true });
      } catch (_e) {
        aux.replyBeforeCloseItem?.(reqId, {
          ok: false,
          blocked: true,
          reason: "before_close_error",
          userMessage: "校验未保存状态时出现异常，已安全保留标签页。",
        });
      }
    });
    const offNotify = aux.onNotify?.((payload) => {
      if (!alive || !payload) return;
      const msg = typeof payload === "string" ? payload : String(payload.message || payload.userMessage || "").trim();
      if (msg) showNavNotice(msg);
    });
    const frozenKeysRef = { current: new Set() };
    const frozenCowriterDocsRef = { current: [] }; // Array<{ docId, convId }>
    const activeFreezeReclaimIdRef = { current: "" };
    const commitLockEpochRef = { current: 0 };
    const commitLockedItemsRef = { current: new Map() }; // itemKey -> { itemKey, kind, itemId, ownerConversationId, ownerReqId, lockEpoch }
    const canonicalPlainVal = (val) => {
      if (val === null || val === undefined) return "null";
      if (typeof val !== "object") return JSON.stringify(val);
      if (Array.isArray(val)) return `[${val.map(canonicalPlainVal).join(",")}]`;
      const keys = Object.keys(val).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalPlainVal(val[k])}`).join(",")}}`;
    };
    const parseCowriterItemKey = (itemKey) => {
      const k = String(itemKey || "").trim();
      if (!k.startsWith("cowriter:")) return null;
      const rest = k.slice("cowriter:".length);
      const sep = rest.indexOf("::");
      if (sep <= 0) return null;
      return { convId: rest.slice(0, sep), docId: rest.slice(sep + 2) };
    };
    const lockItemDataSourceForCommit = (it, ownerReqId, lockEpoch) => {
      const itemKey = String(it?.itemKey || "").trim();
      if (!itemKey) return;
      const kind = String(it?.kind || "").trim().toLowerCase();
      commitLockedItemsRef.current.set(itemKey, {
        itemKey,
        kind,
        itemId: String(it?.itemId || "").trim(),
        ownerConversationId: String(it?.ownerConversationId || "").trim(),
        ownerReqId: String(ownerReqId || ""),
        lockEpoch: Number(lockEpoch || 0),
      });
      if (kind === "cowriter") {
        const parsed = parseCowriterItemKey(itemKey);
        const docId = String(it?.itemId || parsed?.docId || "").trim();
        const convId = String(it?.ownerConversationId || parsed?.convId || "").trim();
        if (docId) {
          try { setCowriterDocCommitLock?.(docId, convId, true); } catch (_e) {}
        }
      }
      const handlers = hostHandlersRef.current.get(itemKey);
      if (typeof handlers?.setReclaimCommitLock === "function") {
        try { handlers.setReclaimCommitLock(true, { terminal: false }); } catch (_e) {}
      }
    };
    const isStillLockOwner = (itemKey, ownerReqId, lockEpoch) => {
      if (!ownerReqId) return true;
      const cur = commitLockedItemsRef.current.get(itemKey);
      return Boolean(cur && cur.ownerReqId === ownerReqId && cur.lockEpoch === lockEpoch);
    };
    const markItemCommitLockTerminal = (itOrKey, ownerReqId = "", lockEpoch = 0) => {
      const itemKey = typeof itOrKey === "string" ? itOrKey.trim() : String(itOrKey?.itemKey || "").trim();
      if (!itemKey) return;
      if (ownerReqId && !isStillLockOwner(itemKey, ownerReqId, lockEpoch)) return;
      const info = commitLockedItemsRef.current.get(itemKey);
      const parsed = parseCowriterItemKey(itemKey);
      if (info?.kind === "cowriter" || parsed) {
        const docId = String(info?.itemId || parsed?.docId || "").trim();
        const convId = String(info?.ownerConversationId || parsed?.convId || "").trim();
        if (docId) {
          try { markCowriterDocCommitLockTerminal?.(docId, convId); } catch (_e) {}
        }
      }
      const handlers = hostHandlersRef.current.get(itemKey);
      if (typeof handlers?.markReclaimCommitTerminal === "function") {
        try { handlers.markReclaimCommitTerminal(); } catch (_e) {}
      } else if (typeof handlers?.setReclaimCommitLock === "function") {
        try { handlers.setReclaimCommitLock(true, { terminal: true }); } catch (_e) {}
      }
    };
    const unlockItemDataSourceAfterAbort = (itemKey, ownerReqId = "", lockEpoch = 0) => {
      const key = String(itemKey || "").trim();
      if (!key) return;
      // H4: NEVER allow a timed-out / superseded reclaim to strip a newer reclaim's live commit lock!
      if (ownerReqId && !isStillLockOwner(key, ownerReqId, lockEpoch)) return;
      const info = commitLockedItemsRef.current.get(key);
      commitLockedItemsRef.current.delete(key);
      const parsed = parseCowriterItemKey(key);
      if (info?.kind === "cowriter" || parsed) {
        const docId = String(info?.itemId || parsed?.docId || "").trim();
        const convId = String(info?.ownerConversationId || parsed?.convId || "").trim();
        if (docId) {
          try { setCowriterDocCommitLock?.(docId, convId, false); } catch (_e) {}
        }
      }
      const handlers = hostHandlersRef.current.get(key);
      if (typeof handlers?.setReclaimCommitLock === "function") {
        try { handlers.setReclaimCommitLock(false); } catch (_e) {}
      }
    };
    const releaseAllNonTerminalCommitLocks = () => {
      for (const key of [...commitLockedItemsRef.current.keys()]) {
        unlockItemDataSourceAfterAbort(key);
      }
    };
    const syncFrozenDomAttrs = () => {
      try {
        if (typeof document !== "undefined" && document.documentElement) {
          if (frozenKeysRef.current.size > 0) {
            document.documentElement.setAttribute("data-aux-reclaim-frozen", "true");
          } else {
            document.documentElement.removeAttribute("data-aux-reclaim-frozen");
          }
        }
        const slots = document.querySelectorAll?.(".aux-kind-slot[data-aux-item-key]") || [];
        for (const slot of slots) {
          const k = String(slot.getAttribute?.("data-aux-item-key") || "").trim();
          if (k && frozenKeysRef.current.has(k)) {
            slot.setAttribute("data-aux-reclaim-frozen", "true");
          } else {
            slot.removeAttribute("data-aux-reclaim-frozen");
          }
        }
      } catch (_e) {}
    };
    // F3: Full-window capture-phase interaction freeze covering ALL slots, document.body React Portals,
    // tab-bar switches, window-level keyboard shortcuts, IME composition, input/change/submit, and contextmenu!
    // Intentionally does NOT call `.blur()` so already-open inline editors stay intact if partial reclaim blocks.
    const reclaimFreezeEvents = [
      "beforeinput",
      "input",
      "keydown",
      "keypress",
      "keyup",
      "paste",
      "cut",
      "drop",
      "compositionstart",
      "compositionupdate",
      "compositionend",
      "change",
      "submit",
      "pointerdown",
      "pointerup",
      "mousedown",
      "mouseup",
      "click",
      "dblclick",
      "contextmenu",
    ];
    let freezeListenersAttached = false;
    const blockFrozenInteraction = (ev) => {
      if (frozenKeysRef.current.size === 0) return;
      try { ev.preventDefault?.(); } catch (_e) {}
      try { ev.stopImmediatePropagation?.(); } catch (_e) {}
    };
    const releaseCowriterDocFreezes = () => {
      for (const pair of frozenCowriterDocsRef.current) {
        try { setCowriterDocReclaimFreeze?.(pair.docId, pair.convId, false); } catch (_e) {}
      }
      frozenCowriterDocsRef.current = [];
    };
    const setReclaimFreezeActive = (active, itemKeys, reclaimId = "") => {
      const rid = String(reclaimId || "").trim();
      if (active) {
        activeFreezeReclaimIdRef.current = rid;
        const nextSet = new Set(
          (Array.isArray(itemKeys) ? itemKeys : []).map((k) => String(k || "").trim()).filter(Boolean),
        );
        frozenKeysRef.current = nextSet;
        releaseCowriterDocFreezes();
        const frozenDocs = [];
        for (const k of nextSet) {
          const parsed = parseCowriterItemKey(k);
          if (parsed) {
            try { setCowriterDocReclaimFreeze?.(parsed.docId, parsed.convId, true); } catch (_e) {}
            frozenDocs.push(parsed);
          }
        }
        frozenCowriterDocsRef.current = frozenDocs;
        if (nextSet.size > 0 && !freezeListenersAttached && typeof document !== "undefined") {
          for (const type of reclaimFreezeEvents) {
            document.addEventListener(type, blockFrozenInteraction, true);
          }
          freezeListenersAttached = true;
        }
      } else {
        // H4: Ignore stale unfreeze from an older reclaimId when a newer reclaim has already taken freeze ownership!
        if (rid && activeFreezeReclaimIdRef.current && rid !== activeFreezeReclaimIdRef.current) {
          return;
        }
        activeFreezeReclaimIdRef.current = "";
        frozenKeysRef.current = new Set();
        releaseAllNonTerminalCommitLocks();
        releaseCowriterDocFreezes();
        if (freezeListenersAttached && typeof document !== "undefined") {
          for (const type of reclaimFreezeEvents) {
            document.removeEventListener(type, blockFrozenInteraction, true);
          }
          freezeListenersAttached = false;
        }
      }
      syncFrozenDomAttrs();
    };
    const offReclaimFreeze = aux.onReclaimFreeze?.((payload) => {
      if (!alive || !payload || typeof payload !== "object") return;
      setReclaimFreezeActive(Boolean(payload.active), payload.itemKeys, payload.reclaimId);
    });
    const exportSingleItemForVerify = async (it) => {
      const itemKey = String(it?.itemKey || "").trim();
      const kind = String(it?.kind || "").trim().toLowerCase();
      const handlers = hostHandlersRef.current.get(itemKey);
      const handler = handlers?.exportHandoff;
      let res;
      if (typeof handler !== "function") {
        res = { ok: true, handoff: null, notMounted: true };
      } else {
        try {
          const raw = await handler();
          res = raw && typeof raw === "object"
            ? raw
            : { ok: false, blocked: true, reason: "export_invalid_result", userMessage: "导出当前页面实时状态失败，已阻止操作以防丢失改动。" };
        } catch (_e) {
          res = { ok: false, blocked: true, reason: "export_handoff_error", userMessage: "导出当前页面实时状态时出现异常，已阻止操作以防丢失改动。" };
        }
      }
      // G1a / F2: Check genuine data-source write-lock violation flags (Y.Doc CRDT + CodeMirror view.dispatch)
      if (kind === "cowriter" && isCowriterDocMutatedWhileFrozen?.(it?.itemId, it?.ownerConversationId)) {
        return {
          ok: false,
          blocked: true,
          reason: "stale_during_reclaim",
          handoff: res?.handoff || null,
          userMessage: "收回冻结期间文档收到异步更新或编辑，已安全保留当前窗口以防丢失内容。",
        };
      }
      if (typeof handlers?.wasMutatedWhileLocked === "function" && handlers.wasMutatedWhileLocked()) {
        return {
          ok: false,
          blocked: true,
          reason: "stale_during_reclaim",
          handoff: res?.handoff || null,
          userMessage: "收回锁定期间编辑器收到异步写入，已安全保留当前窗口以防丢失内容。",
        };
      }
      return res;
    };
    const offVerifyItemsFinal = aux.onVerifyItemsFinal?.(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      if (!reqId) return;
      const items = Array.isArray(payload?.items) ? payload.items : [];
      const myEpoch = ++commitLockEpochRef.current;
      // G1a / H4: Engage genuine data-source write locks stamped with (reqId, myEpoch) BEFORE exporting!
      for (const it of items) {
        lockItemDataSourceForCommit(it, reqId, myEpoch);
      }
      const applyCommitOutcomeLocks = (outcome) => {
        if (!outcome || typeof outcome !== "object" || outcome.async === true) return;
        if (outcome.terminalDestroy === true) {
          for (const it of items) {
            markItemCommitLockTerminal(it, reqId, myEpoch);
          }
          return;
        }
        const reclaimedSet = new Set(
          (Array.isArray(outcome.reclaimedKeys) ? outcome.reclaimedKeys : []).map((k) => String(k || "").trim()),
        );
        for (const it of items) {
          const k = String(it?.itemKey || "").trim();
          if (!k) continue;
          if (reclaimedSet.has(k)) {
            markItemCommitLockTerminal(k, reqId, myEpoch);
          } else {
            unlockItemDataSourceAfterAbort(k, reqId, myEpoch);
          }
        }
      };
      try {
        const runVerifyWave = async (targetItems) => {
          let wave = 0;
          Promise.resolve().then(() => {
            if (wave === 0) wave = 1;
          });
          const macroTimer = setTimeout(() => {
            wave += 10;
          }, 0);
          const entries = await Promise.all(
            targetItems.map(async (it) => ({
              item: it,
              res: await exportSingleItemForVerify(it),
              settledWave: wave,
            })),
          );
          clearTimeout(macroTimer);
          let maxWave = 0;
          for (const entry of entries) {
            if (entry.settledWave > maxWave) maxWave = entry.settledWave;
          }
          return { entries, maxWave };
        };

        const w1 = await runVerifyWave(items);
        const resultsByKey = {};
        for (const entry of w1.entries) {
          resultsByKey[entry.item.itemKey] = entry.res;
        }

        // G1b / H5: Full-batch convergence across ALL items (NEVER skip Item 2 / maxWave items!).
        // A multi-item batch ONLY succeeds when all ok items settle within a single synchronous wave
        // (zero macrotask interleaving) with identical snapshots; if pass 3 still spans async
        // macrotasks across multiple items, FAIL-CLOSED (`stale_during_reclaim`)!
        let prevEntries = w1.entries;
        let prevMaxWave = w1.maxWave;
        for (let pass = 2; pass <= 3 && prevEntries.length > 1 && prevMaxWave >= 10; pass += 1) {
          const okItems = prevEntries.filter((e) => e.res?.ok === true).map((e) => e.item);
          if (okItems.length <= 1) break;
          const nextW = await runVerifyWave(okItems);
          const prevByKey = new Map(prevEntries.map((e) => [e.item.itemKey, e.res]));
          for (const entry of nextW.entries) {
            const prevRes = prevByKey.get(entry.item.itemKey);
            const same =
              entry.res?.ok === true &&
              prevRes?.ok === true &&
              canonicalPlainVal(prevRes?.handoff ?? null) === canonicalPlainVal(entry.res?.handoff ?? null);
            if (!same) {
              resultsByKey[entry.item.itemKey] =
                entry.res?.ok === false
                  ? entry.res
                  : {
                      ok: false,
                      blocked: true,
                      reason: "stale_during_reclaim",
                      handoff: entry.res?.handoff || null,
                      userMessage: "提交前多标签联合复核检测到异步写入变化，已安全保留当前窗口以防丢失改动。",
                    };
            } else {
              resultsByKey[entry.item.itemKey] = entry.res;
            }
          }
          prevEntries = nextW.entries.map((e) => ({ ...e, res: resultsByKey[e.item.itemKey] }));
          prevMaxWave = nextW.maxWave;
        }
        // H5: Strict fail-closed guard — never allow unconverged multi-item async batches to commit!
        if (prevEntries.length > 1 && prevMaxWave >= 10) {
          const stillOk = prevEntries.filter((e) => resultsByKey[e.item.itemKey]?.ok === true);
          if (stillOk.length > 1) {
            for (const e of stillOk) {
              resultsByKey[e.item.itemKey] = {
                ok: false,
                blocked: true,
                reason: "stale_during_reclaim",
                handoff: e.res?.handoff || null,
                userMessage: "提交前多标签联合复核未能同步收敛，已安全保留当前窗口以防丢失改动。",
              };
            }
          }
        }

        // H1/H2/H5 Final synchronous pre-sendSync mutation sweep on the exact same tick as sendSync:
        for (const it of items) {
          const k = String(it?.itemKey || "").trim();
          if (!k || resultsByKey[k]?.ok !== true) continue;
          const kind = String(it?.kind || "").trim().toLowerCase();
          const handlers = hostHandlersRef.current.get(k);
          if (kind === "cowriter" && isCowriterDocMutatedWhileFrozen?.(it?.itemId, it?.ownerConversationId)) {
            resultsByKey[k] = {
              ok: false,
              blocked: true,
              reason: "stale_during_reclaim",
              handoff: resultsByKey[k]?.handoff || null,
              userMessage: "收回锁定期间文档发生异步写入，已安全保留当前窗口以防丢失内容。",
            };
          } else if (typeof handlers?.wasMutatedWhileLocked === "function" && handlers.wasMutatedWhileLocked()) {
            resultsByKey[k] = {
              ok: false,
              blocked: true,
              reason: "stale_during_reclaim",
              handoff: resultsByKey[k]?.handoff || null,
              userMessage: "收回锁定期间页面发生异步写入或状态变更，已安全保留当前窗口以防丢失内容。",
            };
          }
        }

        const commitOutcome = aux.replyVerifyItemsFinal?.(reqId, { ok: true, resultsByKey });
        applyCommitOutcomeLocks(commitOutcome);
      } catch (_e) {
        const commitOutcome = aux.replyVerifyItemsFinal?.(reqId, {
          ok: false,
          blocked: true,
          reason: "final_verify_error",
          userMessage: "提交前实时复核时出现异常，已安全保留当前窗口。",
        });
        applyCommitOutcomeLocks(commitOutcome);
      }
    });
    const offExportHandoff = aux.onExportItemHandoff?.(async (payload) => {
      const reqId = String(payload?.reqId || "").trim();
      const itemKey = String(payload?.itemKey || "").trim();
      if (!reqId) return;
      const handler = hostHandlersRef.current.get(itemKey)?.exportHandoff;
      if (typeof handler !== "function") {
        // Item was never activated/mounted in this aux renderer -> no local edits exist.
        aux.replyExportItemHandoff?.(reqId, { ok: true, handoff: null, notMounted: true });
        return;
      }
      try {
        const res = await handler();
        const normalized =
          res && typeof res === "object"
            ? res
            : { ok: false, blocked: true, reason: "export_invalid_result", userMessage: "导出当前页面实时状态失败，已阻止操作以防丢失改动。" };
        // G3b: After initial export completes for a FlowDoc item, baseline CRDT mutation tracking to the
        // exact version already captured inside this initial snapshot (never false-blocking pre-export syncs!).
        if (payload?.phase === "initial" && normalized.ok === true) {
          const kind = String(payload?.kind || "").trim().toLowerCase();
          const parsed = kind === "cowriter" || itemKey.startsWith("cowriter:") ? parseCowriterItemKey(itemKey) : null;
          const docId = String(payload?.itemId || parsed?.docId || "").trim();
          const convId = String(payload?.ownerConversationId || parsed?.convId || "").trim();
          if (docId && (kind === "cowriter" || parsed)) {
            try { markCowriterDocInitialExportBaseline?.(docId, convId); } catch (_e) {}
          }
        }
        aux.replyExportItemHandoff?.(reqId, normalized);
      } catch (_e) {
        aux.replyExportItemHandoff?.(reqId, {
          ok: false,
          blocked: true,
          reason: "export_handoff_error",
          userMessage: "导出当前页面实时状态时出现异常，已阻止操作以防丢失改动。",
        });
      }
    });
    const offHandoffPlay = aux.onHandoffPlay?.((payload) => {
      if (!alive || !payload || typeof payload !== "object") return;
      const h = handoffSlideRef.current;
      if (!h.dragId || (payload.dragId && payload.dragId !== h.dragId)) return;
      if (h.played) return;
      h.played = true;
      const reduced = Boolean(
        payload.reducedMotion ||
        h.reducedMotion ||
        (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches),
      );
      const tabEl = h.tabEl;
      if (reduced || !tabEl || Math.abs(h.deltaX) <= 1) {
        clearHandoffTabSlide();
        return;
      }
      const durationMs = Math.max(40, Math.round(Number(payload.durationMs) || h.durationMs || 180));
      try {
        void tabEl.offsetWidth;
        tabEl.dataset.handoffSlide = "animating";
        tabEl.style.transform = "translate3d(0px, 0, 0)";
      } catch (_e) {
        clearHandoffTabSlide();
        return;
      }
      const finish = (ev) => {
        if (ev && ev.propertyName && ev.propertyName !== "transform") return;
        clearHandoffTabSlide();
      };
      h.onEnd = finish;
      try { tabEl.addEventListener("transitionend", finish); } catch (_e) {}
      h.timer = setTimeout(() => finish(null), durationMs + 70);
    });
    void Promise.resolve()
      .then(() => aux.ready?.({ supportsViewportStill: true, supportsMultiKindHosts: true }))
      .then((res) => {
        if (!alive) return;
        // Standby spare window: remain completely data-free until promoted via `aux:state`.
        if (res?.ok && res.standby === true) {
          return;
        }
        if (res?.ok && res.session && typeof res.session === "object") {
          setSessionContext(res.session);
        }
        if (res?.ok && res.state) {
          setAuxState(res.state);
        }
        if (res?.ok) {
          fetchAuxBootstrapData();
        }
      })
      .catch((err) => {
        if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] ready error:", err);
      });
    return () => {
      alive = false;
      offState?.();
      offPreloadKind?.();
      offBookmarks?.();
      offProxy?.();
      offZoom?.();
      offChromeVis?.();
      offPtrFeedback?.();
      offPtrCancelled?.();
      offSession?.();
      offDragState?.();
      offNotify?.();
      offBeforeClose?.();
      offExportHandoff?.();
      offVerifyItemsFinal?.();
      offReclaimFreeze?.();
      setReclaimFreezeActive(false, []);
      offHandoffPlay?.();
    };
  }, [aux, clearHandoffTabSlide, showNavNotice]);

  const usePointerTabDrag = Boolean(aux && typeof aux.ptrDragStart === "function");
  if (!pointerDragRef.current) {
    pointerDragRef.current = createCobrowserPointerTabDragController({
      getAuxApi: () => aux,
      onBlocked: (msg) => showNavNotice(msg),
    });
  }
  useEffect(() => () => {
    pointerDragRef.current?.cancel?.("unmount");
    clearHandoffTabSlide();
  }, [clearHandoffTabSlide]);

  // Report aux tab strip client rect so main process can detect Chrome-style tab-strip merge
  // WITHOUT showing any full-viewport "drop into me" overlay on other windows.
  const syncDropSurface = useCallback(() => {
    if (!aux?.updateDropSurfaces) return;
    const rect = serializeClientRect(tabBarRef.current || innerTabsTrackRef.current);
    void aux.updateDropSurfaces({ tabStripRect: rect }).catch(() => {});
  }, [aux]);

  useLayoutEffect(() => {
    syncDropSurface();
    const rafId = requestAnimationFrame(() => syncDropSurface());
    return () => cancelAnimationFrame(rafId);
  }, [syncDropSurface, auxState?.showConversationBar, auxState?.items?.length]);

  useEffect(() => {
    const el = tabBarRef.current;
    if (!el) return undefined;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncDropSurface()) : null;
    if (ro) ro.observe(el);
    window.addEventListener("resize", syncDropSurface);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncDropSurface);
      void aux?.updateDropSurfaces?.({ tabStripRect: null }).catch(() => {});
    };
  }, [aux, syncDropSurface]);

  // Prevent unintended browser drop navigation in aux shell document without popping overlays.
  useEffect(() => {
    const preventNav = (e) => {
      e.preventDefault();
    };
    document.addEventListener("dragover", preventNav);
    document.addEventListener("drop", preventNav);
    return () => {
      document.removeEventListener("dragover", preventNav);
      document.removeEventListener("drop", preventNav);
    };
  }, []);

  useEffect(() => () => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
  }, []);

  const activeItem = useMemo(() => getActiveItem(auxState), [auxState]);

  // Keep mounted React collaborative editor hosts (CoCoder / FlowDoc / FlowTask) alive across
  // tab & conversation switches inside THIS aux window; only unmount when removed from this window.
  useEffect(() => {
    if (!auxState) return;
    const hostedKeys = Array.isArray(auxState.allHostedItemKeys)
      ? new Set(auxState.allHostedItemKeys)
      : new Set((auxState.items || []).map((i) => i.itemKey));
    const visibleItems = Array.isArray(auxState.items) ? auxState.items : [];
    setMountedCollabItems((prev) => {
      let changed = false;
      const next = {};
      for (const [k, existing] of Object.entries(prev)) {
        if (hostedKeys.has(k)) {
          next[k] = existing;
        } else {
          changed = true;
        }
      }
      for (const it of visibleItems) {
        if (!it || it.kind === "cobrowser" || !it.itemKey) continue;
        const prevItem = next[it.itemKey];
        if (
          !prevItem ||
          prevItem.title !== it.title ||
          prevItem.meta?.docKind !== it.meta?.docKind ||
          prevItem.meta?.dirty !== it.meta?.dirty
        ) {
          next[it.itemKey] = it;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [auxState]);

  const hasMountedCollabItems = Object.keys(mountedCollabItems).length > 0;
  const hasMountedCocoderItems = useMemo(
    () => Object.values(mountedCollabItems).some((it) => it && it.kind === "cocoder"),
    [mountedCollabItems],
  );
  const sessionAccountSig = sessionContext
    ? `${String(sessionContext.user_id || "").trim()}@${String(sessionContext.server_base_url || "").trim().replace(/\/+$/, "").toLowerCase()}`
    : "";
  useEffect(() => {
    if (!hasMountedCocoderItems) setAuxCocoderDeviceStatus(null);
  }, [hasMountedCocoderItems]);
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if ((!hasMountedCollabItems && !preloadMultiKindRequested) || multiKindModule || multiKindLoadStartedRef.current) return undefined;
    if (typeof loadMultiKindHosts !== "function") return undefined;
    multiKindLoadStartedRef.current = true;
    setMultiKindLoadFailed(false);
    void Promise.resolve(loadMultiKindHosts())
      .then((mod) => {
        if (isMountedRef.current && mod) setMultiKindModule(mod);
      })
      .catch((err) => {
        multiKindLoadStartedRef.current = false;
        if (isMountedRef.current) setMultiKindLoadFailed(true);
        console.error("[aux] failed to load multi-kind hosts:", err);
      });
    return undefined;
  }, [hasMountedCollabItems, preloadMultiKindRequested, multiKindModule, loadMultiKindHosts]);

  const activeNavError = activeItem?.kind === "cobrowser" ? (activeItem?.meta?.navigationError || null) : null;
  const activeDialog = activeItem?.meta?.pendingDialog || null;
  const activeShowDoc = activeItem?.meta?.pendingShowDocument || null;
  const showDocAskVisible = Boolean(showDocCard && showDocCard.phase === "ask");
  const externalWaitOverlayVisible = Boolean(
    externalWaitBusy && !activeDialog && !showDocCard && !externalRefBusy,
  );
  // Blackout Phase 2: Match main-window `viewportStill` capture-before-yield pattern.
  // Only true overlays that require native WebContentsView to yield trigger a still capture;
  // granted auto-insertReference and granted showDocument (phase="host") never trigger it.
  const stillReason = activeDialog
    ? `dialog:${String(activeDialog.requestId || activeDialog.at || "1")}`
    : showDocAskVisible
      ? `showdoc:${String(showDocCard?.requestId || "1")}`
      : externalRefOverlayVisible
        ? "external-reference"
        : externalWaitOverlayVisible
          ? "external-wait"
          : tabContextMenu
            ? "context-menu"
            : "";

  const activeItemIdForStill = activeItem?.kind === "cobrowser" ? String(activeItem.itemId || "") : "";
  const canCaptureStill = Boolean(
    aux &&
    stillReason &&
    activeItemIdForStill &&
    auxState?.displayMode === "active" &&
    !activeNavError,
  );

  useEffect(() => {
    if (!canCaptureStill) {
      setViewportStill(undefined);
      setViewportStillPainted(false);
      return undefined;
    }
    let alive = true;
    setViewportStill(undefined);
    setViewportStillPainted(false);
    void (async () => {
      let img = null;
      try {
        if (typeof aux.captureViewportStill === "function") {
          const r = await aux.captureViewportStill(activeItemIdForStill);
          img = (r && typeof r.still === "string" && r.still) ? r.still : null;
        }
      } catch (_e) {
        img = null;
      }
      if (alive && img && typeof Image === "function") {
        try {
          const preload = new Image();
          preload.src = img;
          if (typeof preload.decode === "function") {
            await Promise.race([
              preload.decode().catch(() => {}),
              new Promise((resolve) => setTimeout(resolve, 120)),
            ]);
          }
        } catch (_e) {}
      }
      if (alive) setViewportStill(img);
    })();
    return () => {
      alive = false;
    };
    // Intentionally omit `stillReason`: consecutive overlay transitions on the same active tab
    // (e.g. external-reference -> external-wait) must keep the already-painted still on screen
    // instead of briefly un-yielding the native WebContentsView over the incoming overlay.
  }, [aux, canCaptureStill, activeItemIdForStill]);

  // Wait until Chromium has actually composited the painted still image (or fallback card)
  // onto the aux window surface BEFORE asking main process to hide the native WebContentsView.
  useEffect(() => {
    if (!canCaptureStill || viewportStill === undefined) {
      setViewportStillPainted(false);
      return undefined;
    }
    let cancelled = false;
    let raf1 = 0;
    let raf2 = 0;
    let timer = null;
    if (typeof requestAnimationFrame === "function") {
      raf1 = requestAnimationFrame(() => {
        if (cancelled) return;
        raf2 = requestAnimationFrame(() => {
          if (!cancelled) setViewportStillPainted(true);
        });
      });
    } else {
      timer = setTimeout(() => {
        if (!cancelled) setViewportStillPainted(true);
      }, 0);
    }
    return () => {
      cancelled = true;
      if (raf1 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf1);
      if (raf2 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf2);
      if (timer) clearTimeout(timer);
    };
  }, [canCaptureStill, viewportStill]);

  const shouldYieldForStill = Boolean(stillReason && viewportStill !== undefined && viewportStillPainted);

  const notifyShowDocOutcome = useCallback(
    (res) => {
      if (!res || res.success !== false) return;
      const draftNotice = formatComposerDraftErrorNotice(res.reason);
      if (draftNotice) {
        showNavNotice(draftNotice);
      } else if (res.reason === "conversation-inactive") {
        showNavNotice("主窗口当前无法切换至该对话，请先完成当前操作后重试");
      } else if (res.reason === "unavailable") {
        showNavNotice("未能在主窗口定位到该对话的工作区");
      }
    },
    [showNavNotice],
  );

  // Orchestrate window.flops.showDocument right inside this aux window (never hides in main DOM!)
  const showDocCardRef = useRef(null);
  showDocCardRef.current = showDocCard;
  useEffect(() => {
    if (!aux || !activeItem || !activeShowDoc?.requestId) {
      showDocHandledRef.current = "";
      setShowDocCard(null);
      return undefined;
    }
    const itemId = activeItem.itemId;
    const reqId = activeShowDoc.requestId;
    if (showDocHandledRef.current === reqId) return undefined;
    showDocHandledRef.current = reqId;
    let alive = true;
    let settled = false;
    void (async () => {
      const prep = await aux.prepareShowDocument?.({ itemId, requestId: reqId }).catch(() => null);
      if (!alive || !prep?.ok) return;
      if (prep.granted) {
        setShowDocCard({
          itemId,
          requestId: reqId,
          origin: prep.req.origin,
          path: prep.req.path,
          resolved: prep.resolved,
          resolvedViaHost: Boolean(prep.resolvedViaHost),
          hostAvailable: Boolean(prep.hostAvailable),
          hostActive: prep.hostActive !== false,
          phase: "host",
          grant: "granted",
        });
        const res = await aux.decideShowDocument?.({ itemId, requestId: reqId, accept: true, grant: "granted" }).catch(() => null);
        settled = true;
        if (alive) {
          notifyShowDocOutcome(res);
          setShowDocCard((c) => (c && c.requestId === reqId ? null : c));
        }
        return;
      }
      setShowDocCard({
        itemId,
        requestId: reqId,
        origin: prep.req.origin,
        path: prep.req.path,
        resolved: prep.resolved,
        resolvedViaHost: Boolean(prep.resolvedViaHost),
        hostAvailable: Boolean(prep.hostAvailable),
        hostActive: prep.hostActive !== false,
        phase: "ask",
        grant: "once",
        busy: false,
      });
    })();
    return () => {
      alive = false;
      // B2-c: if the user switches aux tabs/conversations while an ask card is pending,
      // cancel immediately instead of leaving win.pendingShowDocument hanging for 180s.
      const cur = showDocCardRef.current;
      if (!settled && cur && cur.requestId === reqId && cur.phase === "ask" && !cur.busy) {
        void aux.decideShowDocument?.({ itemId, requestId: reqId, accept: false }).catch(() => {});
      }
    };
  }, [aux, activeItem?.itemId, activeShowDoc?.requestId, notifyShowDocOutcome]);

  // B2-c: Escape dismisses a pending showDocument confirmation card cleanly.
  useEffect(() => {
    if (!aux || !showDocCard || showDocCard.phase !== "ask" || showDocCard.busy) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== "Escape" || e.repeat) return;
      e.preventDefault();
      const cur = showDocCard;
      setShowDocCard((c) => (c && c.requestId === cur.requestId ? { ...c, busy: true } : c));
      void aux.decideShowDocument?.({ itemId: cur.itemId, requestId: cur.requestId, accept: false }).finally(() => {
        setShowDocCard((c) => (c && c.requestId === cur.requestId ? null : c));
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [aux, showDocCard]);

  const handleAuxExternalRefInsert = useCallback(
    async (_ref, isCurrent, req) => {
      if (!aux || !req?.id || !req?.conversationId || !isCurrent()) {
        return { success: false, reason: "cancelled" };
      }
      const res = await aux.deliverExternalReference?.({
        id: req.id,
        conversationId: req.conversationId,
      });
      return res && typeof res === "object" ? res : { success: false, reason: "unavailable" };
    },
    [aux],
  );

  const toggleAddressBar = useCallback(() => {
    setAddressBarHidden((prev) => !prev);
  }, []);

  useEffect(() => {
    if (addressBarHidden) {
      setEditingAddress(false);
    }
  }, [addressBarHidden]);

  // Keep address bar synchronized when user is not editing
  useEffect(() => {
    if (!editingAddress) {
      setAddressDraft(formatAddressUrl(activeItem?.url));
    }
  }, [activeItem?.itemKey, activeItem?.url, editingAddress]);

  // Keep document title synchronized
  useEffect(() => {
    if (!auxState) return;
    const convLabel = auxState.displayedConversationTitle || auxState.displayedConversationId || "当前对话";
    if (activeItem) {
      const kindFallback =
        activeItem.kind === "cocoder"
          ? "CoCoder"
          : activeItem.kind === "cowriter"
            ? "FlowDoc"
            : activeItem.kind === "coplanner"
              ? "FlowTask"
              : "CoBrowser";
      document.title = `${activeItem.title || activeItem.url || kindFallback} · Flops 辅助窗口`;
    } else {
      document.title = `Flops 辅助窗口 · ${convLabel}`;
    }
  }, [auxState, activeItem]);

  // Sync native WebContentsView bounds — live pages in aux windows stay visible during
  // other windows' tab drags (never hidden by a full-viewport "drop into me" overlay).
  const syncViewportBounds = useCallback(() => {
    if (!aux || !auxState) return;
    const hasNativePage = Boolean(
      activeItem &&
      activeItem.kind === "cobrowser" &&
      auxState.displayMode === "active" &&
      !activeNavError &&
      !shouldYieldForStill,
    );
    if (!hasNativePage) {
      void Promise.resolve()
        .then(() => aux.setViewportBounds?.(null))
        .then((res) => {
          if (res && res.ok === false && res.error && res.error !== "not_found") {
            console.error("[aux] setViewportBounds(null) failed:", res);
          }
        })
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] setViewportBounds(null) error:", err);
        });
      return;
    }
    const el = viewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      void Promise.resolve()
        .then(() => aux.setViewportBounds?.(null))
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] setViewportBounds(empty) error:", err);
        });
      return;
    }
    void Promise.resolve()
      .then(() =>
        aux.setViewportBounds?.({
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        }),
      )
      .then((res) => {
        if (res && res.ok === false && res.error && res.error !== "not_found") {
          console.error("[aux] setViewportBounds failed:", res);
        }
      })
      .catch((err) => {
        if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] setViewportBounds error:", err);
      });
  }, [aux, auxState, activeItem, activeNavError, shouldYieldForStill, addressBarHidden]);

  useLayoutEffect(() => {
    syncViewportBounds();
    const rafId = requestAnimationFrame(() => syncViewportBounds());
    return () => cancelAnimationFrame(rafId);
  }, [syncViewportBounds]);

  // Tear-off handoff: pin the newly detached tab horizontally at its preview
  // release position BEFORE first visible frame, sync viewport bounds, wait for
  // real host mount on non-CoBrowser kinds (never revealing a blank empty frame!),
  // then notify main process that the aux shell is layout/paint ready for seamless swap.
  useLayoutEffect(() => {
    const handoff = auxState?.handoff;
    if (!aux || !handoff || !handoff.dragId) {
      handoffNotifiedDragIdRef.current = "";
      return undefined;
    }

    const targetKey = String(handoff.itemKey || "");
    const reduced = Boolean(
      handoff.reducedMotion ||
      (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches),
    );

    if (handoffSlideRef.current.dragId !== handoff.dragId) {
      clearHandoffTabSlide();
      const track = innerTabsTrackRef.current;
      const tabEl = track && targetKey
        ? Array.from(track.querySelectorAll(".browser-tab")).find((el) => el.dataset.itemKey === targetKey) || null
        : null;
      let deltaX = 0;
      if (!reduced && tabEl && Number.isFinite(Number(handoff.sourceTabInsetX))) {
        try {
          const resting = tabEl.getBoundingClientRect();
          if (resting && Number.isFinite(resting.left) && resting.width > 0) {
            const winW = Math.round(window.innerWidth || 0);
            let targetStartX = Math.round(Number(handoff.sourceTabInsetX));
            if (winW > 0) {
              const maxStartX = Math.max(1, Math.round(winW - resting.width - 8));
              targetStartX = Math.max(1, Math.min(maxStartX, targetStartX));
            }
            const rawDelta = Math.round(targetStartX - resting.left);
            deltaX = Math.abs(rawDelta) <= 1 ? 0 : rawDelta;
          }
        } catch (_e) {}
      }

      handoffSlideRef.current = {
        dragId: handoff.dragId,
        itemKey: targetKey,
        deltaX,
        reducedMotion: reduced,
        durationMs: Number(handoff.durationMs) || 140,
        played: false,
        tabEl: Math.abs(deltaX) > 1 ? tabEl : null,
        timer: null,
        onEnd: null,
      };

      if (!reduced && tabEl && Math.abs(deltaX) > 1) {
        try {
          tabEl.dataset.handoffSlide = "pinned";
          tabEl.style.transform = `translate3d(${deltaX}px, 0, 0)`;
        } catch (_e) {}
        setHandoffSettling(true);
      }
    }

    syncViewportBounds();
    if (handoffNotifiedDragIdRef.current === handoff.dragId) return undefined;

    const handoffKind = String(handoff.kind || activeItem?.kind || "").toLowerCase();
    const isNonBrowserHandoff = handoffKind === "cocoder" || handoffKind === "cowriter" || handoffKind === "coplanner";
    if (isNonBrowserHandoff && typeof loadMultiKindHosts === "function" && !multiKindLoadFailed) {
      if (!multiKindModule || !mountedCollabItems[targetKey]) {
        return undefined;
      }
      const vpEl = viewportRef.current;
      const mountedSlot = vpEl ? vpEl.querySelector(".aux-kind-slot:not([hidden])") : null;
      if (!mountedSlot) {
        return undefined;
      }
    }

    let cancelled = false;
    const notify = () => {
      if (cancelled || handoffNotifiedDragIdRef.current === handoff.dragId) return;
      handoffNotifiedDragIdRef.current = handoff.dragId;
      syncViewportBounds();
      void aux.notifyHandoffReady?.({
        dragId: handoff.dragId,
        itemKey: targetKey,
        deltaX: handoffSlideRef.current.deltaX,
        reducedMotion: reduced,
      }).catch(() => {});
    };
    const rafId = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => notify())
      : 0;
    if (!rafId) notify();
    return () => {
      cancelled = true;
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
    };
  }, [
    aux,
    auxState?.handoff?.dragId,
    auxState?.handoff?.itemKey,
    auxState?.handoff?.kind,
    activeItem?.kind,
    loadMultiKindHosts,
    multiKindModule,
    multiKindLoadFailed,
    mountedCollabItems,
    syncViewportBounds,
    clearHandoffTabSlide,
  ]);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return undefined;
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => syncViewportBounds()) : null;
    if (ro) ro.observe(el);
    window.addEventListener("resize", syncViewportBounds);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncViewportBounds);
    };
  }, [syncViewportBounds]);

  const handleBrowserAction = useCallback(
    async (action, args = {}) => {
      if (!aux || !activeItem) return null;
      try {
        const res = await aux.browserAction(activeItem.itemId, action, args);
        if (res && !res.ok && res.error) {
          console.error(`[aux] browserAction(${action}) failed:`, res);
          const msg =
            res.error === "disallowed_protocol" || res.error === "internal_management_url_disallowed"
              ? "出于安全限制，辅助窗口地址栏仅允许访问 http/https 网页或搜索词。"
              : `操作失败：${res.error}`;
          showNavNotice(msg);
        }
        return res;
      } catch (err) {
        reportAuxIpcError(`browserAction(${action})`, err, {
          fallbackMessage: "页面操作失败",
          oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可执行此操作",
        });
        return { ok: false, error: err?.message || "browser_action_error" };
      }
    },
    [aux, activeItem, showNavNotice, reportAuxIpcError],
  );

  const handleReload = useCallback(
    (hard) => {
      setReloadPressed(true);
      if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
      reloadTimerRef.current = setTimeout(() => {
        reloadTimerRef.current = null;
        setReloadPressed(false);
      }, 360);
      void handleBrowserAction("reload", { hard: Boolean(hard) });
    },
    [handleBrowserAction],
  );

  const handleAddressSubmit = useCallback(
    (val) => {
      const target = String(val || "").trim();
      setEditingAddress(false);
      if (!target) return;
      void handleBrowserAction("navigate", { url: target });
    },
    [handleBrowserAction],
  );

  const handleDialogAnswer = useCallback(
    async (accept, promptText, requestId) => {
      if (!aux || !activeItem) return { ok: false };
      return aux.browserAction(activeItem.itemId, "dialog.answer", {
        requestId: requestId || activeDialog?.requestId,
        accept: Boolean(accept),
        ...(promptText !== undefined ? { promptText } : {}),
      });
    },
    [aux, activeItem, activeDialog],
  );

  const handleNewTab = useCallback(async () => {
    if (!aux?.newTab || creatingTab || !auxStateRef.current?.displayedConversationId) return;
    setCreatingTab(true);
    try {
      const res = await aux.newTab();
      if (res && res.ok === false) {
        console.error("[aux] newTab failed:", res);
        showNavNotice(res.userMessage || (res.error ? `新建标签页失败：${res.error}` : "新建标签页失败"));
      }
    } catch (err) {
      reportAuxIpcError("newTab", err, {
        fallbackMessage: "新建标签页失败",
        oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可在辅助窗口新建标签页",
      });
    } finally {
      setCreatingTab(false);
    }
  }, [aux, creatingTab, showNavNotice, reportAuxIpcError]);

  const computeChromeToggleViewport = useCallback((btnRef) => {
    const vp = viewportRef.current;
    const rect = vp ? vp.getBoundingClientRect() : null;
    const bounds =
      rect && rect.width > 0 && rect.height > 0
        ? {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }
        : null;
    const btnRect = btnRef?.current?.getBoundingClientRect?.() || null;
    const anchorX =
      btnRect && bounds
        ? Math.round(btnRect.right - bounds.x)
        : null;
    return { anchorX, bounds };
  }, []);

  const toggleAuxChromeMode = useCallback(
    async (mode, btnRef, page = null) => {
      if (!aux?.toggleChrome) return;
      const { anchorX, bounds } = computeChromeToggleViewport(btnRef);
      try {
        const res = await aux.toggleChrome({
          mode,
          bounds,
          ...(anchorX != null ? { anchorX } : {}),
          ...(page ? { page } : {}),
        });
        if (res && res.ok === false) {
          setChromeMenuOpen(false);
          console.error(`[aux] toggleChrome(${mode}) failed:`, res);
          showNavNotice(res.userMessage || (res.error ? `打开菜单失败：${res.error}` : "无法打开菜单"));
          return;
        }
        setChromeMenuOpen(Boolean(res?.visible));
      } catch (err) {
        setChromeMenuOpen(false);
        reportAuxIpcError(`toggleChrome(${mode})`, err, {
          fallbackMessage: "打开菜单失败",
          oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可使用该菜单",
        });
      }
    },
    [aux, computeChromeToggleViewport, showNavNotice, reportAuxIpcError],
  );

  const applyAuxZoom = useCallback(
    (next) => {
      if (!aux?.setZoom || !Number.isFinite(Number(next))) return;
      const z = normalizeZoom(next);
      auxZoomRef.current = z;
      setAuxZoom(z);
      void Promise.resolve()
        .then(() => aux.setZoom(z))
        .then((res) => {
          if (res && res.ok === false) {
            console.error("[aux] setZoom failed:", res);
            showNavNotice(res.userMessage || (res.error ? `调整显示比例失败：${res.error}` : "调整显示比例失败"));
            return;
          }
          const applied = Number(res?.zoom);
          if (Number.isFinite(applied) && applied > 0) {
            auxZoomRef.current = applied;
            setAuxZoom(applied);
          }
        })
        .catch((err) => {
          reportAuxIpcError("setZoom", err, {
            fallbackMessage: "调整显示比例失败",
            oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可调整显示比例",
          });
        });
    },
    [aux, showNavNotice, reportAuxIpcError],
  );

  // Dismiss right-click tab context menu on outside pointer/click, Escape, blur, or conversation/tab switch.
  useEffect(() => {
    setTabContextMenu(null);
  }, [auxState?.displayedConversationId, auxState?.activeItemKey]);

  useEffect(() => {
    if (!tabContextMenu) return undefined;
    const close = () => setTabContextMenu(null);
    const onOutside = (ev) => {
      if (tabContextMenuRef.current?.contains(ev.target)) return;
      close();
    };
    const onKey = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        close();
      }
    };
    document.addEventListener("mousedown", onOutside, true);
    document.addEventListener("click", onOutside, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("mousedown", onOutside, true);
      document.removeEventListener("click", onOutside, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", close);
    };
  }, [tabContextMenu]);

  const handleCloseInnerItem = useCallback(
    async (itemKey) => {
      if (!aux || !itemKey) return;
      try {
        const res = await aux.closeItem?.(itemKey);
        if (res?.blocked) {
          if (res.reason && res.reason !== "beforeunload_prevented" && res.reason !== "pending_confirmation") {
            console.error("[aux] closeItem blocked:", res);
          }
          showNavNotice(res.userMessage || (res.error ? `关闭标签页失败：${res.error}` : "未能关闭标签页，已安全保留页面。"));
        } else if (res && res.ok === false) {
          console.error("[aux] closeItem failed:", res);
          showNavNotice(res.userMessage || (res.error ? `关闭标签页失败：${res.error}` : "关闭标签页失败，已安全保留页面。"));
        }
      } catch (err) {
        reportAuxIpcError("closeItem", err, {
          fallbackMessage: "关闭标签页失败",
          oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可关闭标签页",
        });
      }
    },
    [aux, showNavNotice, reportAuxIpcError],
  );

  const handleCloseConversationTabs = useCallback(
    async (conversationId) => {
      if (!aux || !conversationId) return;
      try {
        const res = await aux.closeConversation?.(conversationId);
        if (res?.blocked) {
          console.warn("[aux] closeConversation partially/fully blocked:", res);
          showNavNotice(res.userMessage || (res.error ? `关闭该对话标签失败：${res.error}` : "部分页面未能关闭，已安全保留。"));
        } else if (res && res.ok === false) {
          console.error("[aux] closeConversation failed:", res);
          showNavNotice(res.userMessage || (res.error ? `关闭该对话标签失败：${res.error}` : "关闭该对话标签失败，已安全保留页面。"));
        }
      } catch (err) {
        reportAuxIpcError("closeConversation", err, {
          fallbackMessage: "关闭该对话标签失败",
          oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可关闭该对话标签",
        });
      }
    },
    [aux, showNavNotice, reportAuxIpcError],
  );

  // Clicking anywhere in the aux shell outside toolbar buttons dismisses the open chrome menu.
  useEffect(() => {
    if (!chromeMenuOpen) return undefined;
    const onDown = (ev) => {
      if (moreBtnRef.current?.contains(ev.target)) return;
      if (proxyBtnRef.current?.contains(ev.target)) return;
      if (bookmarkBtnRef.current?.contains(ev.target)) return;
      if (bookmarkListBtnRef.current?.contains(ev.target)) return;
      void Promise.resolve()
        .then(() => aux?.dismissChrome?.())
        .then((res) => {
          if (res && res.ok === false && res.error) {
            console.error("[aux] dismissChrome failed:", res);
          }
        })
        .catch((err) => {
          if (!isMissingIpcHandlerError(err, "aux:")) {
            console.error("[aux] dismissChrome error:", err);
          }
        });
      setChromeMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [aux, chromeMenuOpen]);

  // Aux shell keyboard shortcuts: Cmd/Ctrl+T (new tab in displayed conversation) and
  // Cmd/Ctrl+0/+/- (per-aux-window webpage zoom — NEVER scales shell UI!).
  useEffect(() => {
    if (!aux) return undefined;
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === "t" || e.key === "T") {
        if (e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        void handleNewTab();
        return;
      }
      const direction = e.key === "0" ? "reset"
        : ["+", "="].includes(e.key) ? "in" : e.key === "-" ? "out" : null;
      if (!direction) return;
      e.preventDefault();
      e.stopPropagation();
      if (direction === "reset") applyAuxZoom(ZOOM_DEFAULT);
      else applyAuxZoom(nextZoom(auxZoomRef.current, direction === "in" ? 1 : -1));
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [aux, handleNewTab, applyAuxZoom]);

  const renderWinControls = () => {
    if (!isWin32 || !aux) return null;
    return (
      <div className="aux-win-controls">
        <button
          type="button"
          className="aux-win-btn"
          title="最小化"
          aria-label="最小化"
          onClick={() => void Promise.resolve().then(() => aux.windowMinimize?.()).catch((err) => {
            if (!isMissingIpcHandlerError(err)) console.error("[aux] windowMinimize error:", err);
          })}
        >
          —
        </button>
        <button
          type="button"
          className="aux-win-btn"
          title={maximized ? "还原" : "最大化"}
          aria-label={maximized ? "还原" : "最大化"}
          onClick={() => void Promise.resolve().then(() => aux.windowToggleMaximize?.()).catch((err) => {
            if (!isMissingIpcHandlerError(err)) console.error("[aux] windowToggleMaximize error:", err);
          })}
        >
          {maximized ? "❐" : "□"}
        </button>
        <button
          type="button"
          className="aux-win-btn aux-win-btn--close"
          title="关闭窗口（收回页面到主窗口）"
          aria-label="关闭窗口"
          onClick={() => void Promise.resolve().then(() => aux.windowClose?.()).catch((err) => {
            if (!isMissingIpcHandlerError(err)) console.error("[aux] windowClose error:", err);
          })}
        >
          ×
        </button>
      </div>
    );
  };

  const showConvBar = Boolean(auxState?.showConversationBar);
  const conversations = Array.isArray(auxState?.conversations) ? auxState.conversations : [];
  const items = Array.isArray(auxState?.items) ? auxState.items : [];
  const isEmptyAux = auxState?.displayMode === "empty" && items.length === 0;
  const isActiveCobrowser = Boolean(activeItem && activeItem.kind === "cobrowser");
  const hasCobrowserInConv = items.some((i) => i && i.kind === "cobrowser");
  const showToolbar = Boolean(!addressBarHidden && !isEmptyAux && isActiveCobrowser);
  const showNewBrowserTabBtn = Boolean(auxState?.displayedConversationId && (isActiveCobrowser || hasCobrowserInConv));
  const activeUrl = String(activeItem?.url || "");
  const canBookmarkActive = Boolean(activeUrl && activeUrl !== "flops://newtab" && activeUrl !== "about:blank");
  const bookmarked = Boolean(canBookmarkActive && bookmarks.some((item) => item.url === activeUrl));
  const proxyOn = Boolean(proxyState && proxyState.mode && proxyState.mode !== "direct");
  const proxyModeLabel =
    proxyState?.mode === "proxy" ? "代理" : proxyState?.mode === "auto" ? "自动切换" : "直接连接";
  const singleConv = !showConvBar && conversations.length === 1 ? conversations[0] : null;
  const singleConvLabel = singleConv ? singleConv.title || singleConv.conversationId || "" : "";
  const matchesMainConversation = auxState?.matchesMainConversation !== false;
  const activeConversationTitle =
    auxState?.displayedConversationTitle ||
    conversations.find((c) => c.conversationId === activeItem?.ownerConversationId)?.title ||
    activeItem?.ownerConversationId ||
    "";

  return (
    <div
      id="app"
      className={[
        "aux-workspace-shell",
        isDarwin ? "aux-workspace-shell--darwin" : "",
        isWin32 ? "aux-workspace-shell--win32" : "",
        showConvBar ? "aux-workspace-shell--multi-conv" : "aux-workspace-shell--single-conv",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      {/* Layer 1: Conversation tabs (shown ONLY when this aux window holds >= 2 conversations) */}
      <div
        id="conv-bar"
        className={`aux-conv-bar${showConvBar ? "" : " is-hidden"}`}
        role="tablist"
        aria-label="对话切换"
      >
        <div id="conv-tabs" className="aux-conv-tabs">
          {showConvBar
            ? conversations.map((conv) => (
                <div
                  key={conv.conversationId}
                  role="tab"
                  tabIndex={0}
                  aria-selected={Boolean(conv.active)}
                  data-conversation-id={conv.conversationId}
                  className={`aux-conv-tab${conv.active ? " is-active" : ""}`}
                  onClick={() => void Promise.resolve().then(() => aux?.syncConversation?.(conv.conversationId)).catch((err) => {
                    reportAuxIpcError("syncConversation", err, { fallbackMessage: "切换对话失败", oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可切换对话" });
                  })}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const r = e.currentTarget.getBoundingClientRect();
                    setTabContextMenu({
                      kind: "conversation",
                      conversationId: conv.conversationId,
                      label: conv.title || conv.conversationId,
                      placement: {
                        top: Math.round(r.bottom + 4),
                        left: Math.max(8, Math.min(Math.round(r.left), Math.max(8, (window.innerWidth || 600) - 230))),
                      },
                    });
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void Promise.resolve().then(() => aux?.syncConversation?.(conv.conversationId)).catch((err) => {
                        reportAuxIpcError("syncConversation", err, { fallbackMessage: "切换对话失败", oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可切换对话" });
                      });
                    }
                  }}
                >
                  <span className="aux-conv-label">{conv.title || conv.conversationId}</span>
                  <span className="aux-conv-count">{conv.itemCount}</span>
                  <button
                    type="button"
                    className="aux-conv-reclaim-btn aux-conv-close-btn"
                    data-close-conversation-id={conv.conversationId}
                    title={`关闭「${conv.title || conv.conversationId}」在此辅助窗口中的页面（不删除对话，不影响主窗口）`}
                    aria-label={`关闭「${conv.title || conv.conversationId}」在此辅助窗口中的页面`}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCloseConversationTabs(conv.conversationId);
                    }}
                  >
                    <X size={12} strokeWidth={2.2} aria-hidden />
                  </button>
                </div>
              ))
            : null}
        </div>
        {showConvBar ? renderWinControls() : null}
      </div>

      {/* Right-click context menu for Layer-1 conversation tabs & Layer-2 webpage tabs */}
      {tabContextMenu ? (
        <div
          ref={tabContextMenuRef}
          className="webpage-header-subtab-dropdown cobrowser-tab-ctx-dropdown aux-tab-ctx-menu"
          data-testid="aux-tab-context-menu"
          style={{
            position: "fixed",
            top: tabContextMenu.placement.top,
            left: tabContextMenu.placement.left,
          }}
          role="menu"
          aria-label={tabContextMenu.kind === "conversation" ? "对话标签操作" : "网页标签操作"}
          onClick={(e) => e.stopPropagation()}
        >
          {tabContextMenu.kind === "conversation" ? (
            <>
              <button
                type="button"
                role="menuitem"
                data-action="reclaim-conversation"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const cid = tabContextMenu.conversationId;
                  setTabContextMenu(null);
                  void Promise.resolve()
                    .then(() => aux?.reclaimConversation?.(cid, true))
                    .then((res) => {
                      if (res?.blocked) {
                        showNavNotice(res.userMessage || "未能收回该对话页面");
                      } else if (res && res.ok === false) {
                        console.error("[aux] reclaimConversation failed:", res);
                        showNavNotice(res.userMessage || (res.error ? `收回失败：${res.error}` : "未能收回该对话页面"));
                      }
                    })
                    .catch((err) => {
                      reportAuxIpcError("reclaimConversation", err, {
                        fallbackMessage: "收回该对话页面失败",
                        oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可收回该对话页面",
                      });
                    });
                }}
              >
                <ArrowDownToLine size={12} className="cobrowser-tab-ctx-dropdown__icon" aria-hidden />
                <span>收回该对话页面到主窗口</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="close-conversation"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const cid = tabContextMenu.conversationId;
                  setTabContextMenu(null);
                  void handleCloseConversationTabs(cid);
                }}
              >
                <X size={12} className="cobrowser-tab-ctx-dropdown__icon" aria-hidden />
                <span>关闭该对话在此窗口的页面</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                data-action="reclaim-item"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const key = tabContextMenu.itemKey;
                  setTabContextMenu(null);
                  void Promise.resolve()
                    .then(() => aux?.reclaimItem?.(key, true))
                    .then((res) => {
                      if (res?.blocked) {
                        showNavNotice(res.userMessage || "未能收回该页面");
                      } else if (res && res.ok === false) {
                        console.error("[aux] reclaimItem failed:", res);
                        showNavNotice(res.userMessage || (res.error ? `收回失败：${res.error}` : "未能收回该页面"));
                      }
                    })
                    .catch((err) => {
                      reportAuxIpcError("reclaimItem", err, {
                        fallbackMessage: "收回页面失败",
                        oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可收回页面",
                      });
                    });
                }}
              >
                <ArrowDownToLine size={12} className="cobrowser-tab-ctx-dropdown__icon" aria-hidden />
                <span>收回主窗口</span>
              </button>
              <button
                type="button"
                role="menuitem"
                data-action="close-item"
                className="webpage-header-subtab-dropdown__item"
                onClick={() => {
                  const key = tabContextMenu.itemKey;
                  setTabContextMenu(null);
                  void handleCloseInnerItem(key);
                }}
              >
                <X size={12} className="cobrowser-tab-ctx-dropdown__icon" aria-hidden />
                <span>关闭标签页</span>
              </button>
            </>
          )}
        </div>
      ) : null}

      {/* Main collaborative workspace shell — reuses EXACT FlopsDesktop classes & shared components! */}
      <aside
        ref={paneContainerRef}
        className={`cowriter-doc-pane left-pane-placeholder left-pane-placeholder--cobrowser aux-workspace-pane${
          activeItem && activeItem.kind !== "cobrowser" ? ` aux-workspace-pane--${activeItem.kind}` : ""
        }`}
        data-addressbar-hidden={addressBarHidden ? "true" : "false"}
        data-active-kind={activeItem?.kind || "empty"}
        aria-label="辅助工作区"
        onDragOver={(e) => {
          if (!incomingHtml5Drag) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        }}
        onDrop={(e) => {
          if (!incomingHtml5Drag) return;
          e.preventDefault();
          e.stopPropagation();
          const dragId = incomingHtml5Drag.dragId;
          setIncomingHtml5Drag(null);
          void Promise.resolve()
            .then(() => aux?.acceptExternalDrop?.(dragId))
            .then((res) => {
              if (res?.blocked) {
                showNavNotice(res.userMessage || "无法将该页面移入此辅助窗口");
              }
            })
            .catch(() => {});
        }}
      >
        {/* Layer 2: REAL shared .cowriter-doc-floating-bar.cobrowser-bar + <CobrowserTabItem> */}
        <div
          ref={tabBarRef}
          className="cowriter-doc-floating-bar cobrowser-bar aux-floating-bar"
          data-handoff-settling={handoffSettling ? "true" : undefined}
        >
          <div className="cowriter-doc-tabs" role="tablist" aria-label="协同工作区标签页">
            <div className="cobrowser-tab-rail">
              {singleConvLabel && singleConv ? (
                <div className="cobrowser-lead-controls">
                  <button
                    id="single-conv-badge"
                    type="button"
                    className={`aux-single-conv-badge${!matchesMainConversation ? " is-diverged" : ""}`}
                    data-matches-main={matchesMainConversation ? "true" : "false"}
                    title={
                      matchesMainConversation
                        ? `页面所属对话：${singleConvLabel}（点击同步主窗口）`
                        : `页面所属对话：${singleConvLabel}（与主窗口当前对话不同，点击将主窗口切回此对话）`
                    }
                    onClick={() => void Promise.resolve().then(() => aux?.syncConversation?.(singleConv.conversationId)).catch((err) => {
                      reportAuxIpcError("syncConversation", err, { fallbackMessage: "同步对话失败", oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可同步对话" });
                    })}
                  >
                    {singleConvLabel}
                  </button>
                </div>
              ) : null}
              <div className="cowriter-doc-tabs-scroll">
                <div
                  id="inner-tabs"
                  ref={innerTabsTrackRef}
                  className="cowriter-doc-tabs-track cobrowser-tabs-track aux-inner-tabs-track"
                >
                  {reorderDropLeft != null ? (
                    <div className="cobrowser-tab-drop-line" style={{ left: reorderDropLeft }} aria-hidden="true" />
                  ) : null}
                  {items.map((item, idx) => {
                    const isActive = Boolean(activeItem && item.itemKey === activeItem.itemKey);
                    const isDragging = draggingItemKey === item.itemKey;
                    const isBrowser = item.kind === "cobrowser";
                    const kindLabel =
                      item.kind === "cocoder"
                        ? "代码文件"
                        : item.kind === "cowriter"
                          ? "FlowDoc 文档"
                          : item.kind === "coplanner"
                            ? "FlowTask 项目"
                            : "网页";
                    return (
                      <CobrowserTabItem
                        key={item.itemKey}
                        tabId={item.itemKey}
                        label={item.title || item.url || "Untitled"}
                        active={isActive}
                        dragging={isDragging}
                        draggable={!usePointerTabDrag}
                        title={`${item.title || item.url || ""}\n类型：${kindLabel}\n所属对话：${item.ownerConversationId}`}
                        dataAttributes={{
                          "data-item-key": item.itemKey,
                          "data-item-kind": item.kind,
                        }}
                        icon={!isBrowser ? <AuxNonBrowserTabIcon item={item} /> : null}
                        iconProps={
                          isBrowser
                            ? {
                                local: true,
                                newtab: item.url === "flops://newtab",
                                loading: Boolean(item.meta?.loading),
                                urls: Array.isArray(item.meta?.faviconUrls) ? item.meta.faviconUrls : [],
                                pageUrl: item.url || "",
                                scopeEpoch: item.meta?.iconScopeEpoch ?? null,
                                windowId: item.itemId || "",
                                docSeq: item.meta?.iconDocSeq ?? null,
                              }
                            : null
                        }
                        closeTitle="关闭标签页"
                        closeAriaLabel="关闭标签页"
                        canToggleActiveClick={isBrowser}
                        onClick={() => void Promise.resolve().then(() => aux?.selectInnerTab?.(item.itemKey)).catch((err) => {
                          reportAuxIpcError("selectInnerTab", err, { fallbackMessage: "切换标签页失败", oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可切换标签页" });
                        })}
                        onActiveClick={isBrowser ? toggleAddressBar : undefined}
                        onClose={() => void handleCloseInnerItem(item.itemKey)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          const r = e.currentTarget.getBoundingClientRect();
                          setTabContextMenu({
                            kind: "item",
                            itemKey: item.itemKey,
                            label: item.title || item.url || "Untitled",
                            placement: {
                              top: Math.round(r.bottom + 4),
                              left: Math.max(8, Math.min(Math.round(r.left), Math.max(8, (window.innerWidth || 600) - 210))),
                            },
                          });
                        }}
                        onPointerDown={
                          usePointerTabDrag
                            ? (e, clickSuppressor) => {
                                let preBlurExport = null;
                                let preBlurFallback = null;
                                let isMountedCowriterSlot = false;
                                if (!isBrowser) {
                                  preBlurFallback = capturePreBlurAuxNonBrowserGuard(viewportRef.current, item);
                                  const handlers = hostHandlersRef.current.get(item.itemKey);
                                  // M2: Skip heavy Yjs full-state encoding on plain FlowDoc tab-switch clicks;
                                  // `capturePreBlurAuxNonBrowserGuard` delegates to `inspectAuxSlotPreBlurGuard`
                                  // synchronously before blur, and main-process drop commit still runs full export.
                                  const skipHeavyClickExport = String(item.kind || "").toLowerCase() === "cowriter";
                                  isMountedCowriterSlot = Boolean(
                                    skipHeavyClickExport &&
                                      viewportRef.current?.querySelector?.(
                                        `.aux-kind-slot[data-aux-item-key="${escapeAttrVal(item.itemKey)}"]`,
                                      ),
                                  );
                                  if (preBlurFallback.ok !== false && typeof handlers?.exportHandoffSync === "function") {
                                    try {
                                      const syncRes = handlers.exportHandoffSync();
                                      if (syncRes && typeof syncRes === "object") preBlurExport = syncRes;
                                    } catch (_err) {
                                      preBlurExport = {
                                        ok: false,
                                        blocked: true,
                                        reason: "export_handoff_error",
                                        userMessage: "导出当前页面实时状态时出现异常，已阻止移出以防丢失改动。",
                                      };
                                    }
                                  } else if (
                                    preBlurFallback.ok !== false &&
                                    !skipHeavyClickExport &&
                                    typeof handlers?.exportHandoff === "function"
                                  ) {
                                    // Invoke the host's real exportHandoff synchronously on pointerdown BEFORE blur.
                                    // CoPlanner/CoCoder hosts perform lightweight DOM/owner inspection synchronously
                                    // before returning the Promise, settling in the next microtask before 5px pointermove.
                                    try {
                                      void Promise.resolve(handlers.exportHandoff())
                                        .then((res) => {
                                          if (res && typeof res === "object") preBlurExport = res;
                                        })
                                        .catch(() => {
                                          preBlurExport = {
                                            ok: false,
                                            blocked: true,
                                            reason: "export_handoff_error",
                                            userMessage: "导出当前页面实时状态时出现异常，已阻止移出以防丢失改动。",
                                          };
                                        });
                                    } catch (_err) {
                                      preBlurExport = {
                                        ok: false,
                                        blocked: true,
                                        reason: "export_handoff_error",
                                        userMessage: "导出当前页面实时状态时出现异常，已阻止移出以防丢失改动。",
                                      };
                                    }
                                  }
                                }
                                pointerDragRef.current?.begin(e, {
                                  getSourceTabStripRect: () => serializeClientRect(tabBarRef.current || innerTabsTrackRef.current),
                                  getSourceContainerRect: () =>
                                    serializeClientRect(paneContainerRef.current) || {
                                      x: 0,
                                      y: 0,
                                      width: Math.round(window.innerWidth || 920),
                                      height: Math.round(window.innerHeight || 660),
                                    },
                                  getPreviewSize: () => {
                                    const pane = serializeClientRect(paneContainerRef.current);
                                    return pane
                                      ? { width: pane.width, height: pane.height }
                                      : {
                                          width: Math.round(window.innerWidth || 920),
                                          height: Math.round(window.innerHeight || 660),
                                        };
                                  },
                                  buildStartPayload: () => {
                                    if (isBrowser) {
                                      return {
                                        kind: item.kind,
                                        itemId: item.itemId,
                                        ownerConversationId: item.ownerConversationId,
                                        title: item.title,
                                        url: item.url,
                                        meta: item.meta || {},
                                        canLosslessTransfer: item.url !== "flops://newtab",
                                      };
                                    }
                                    const liveCheck =
                                      preBlurExport && typeof preBlurExport === "object"
                                        ? preBlurExport
                                        : preBlurFallback && preBlurFallback.ok === false
                                          ? preBlurFallback
                                          : isMountedCowriterSlot && preBlurFallback && preBlurFallback.ok === true
                                            ? preBlurFallback
                                            : null;
                                    if (liveCheck && liveCheck.ok === false) {
                                      return {
                                        kind: item.kind,
                                        itemId: item.itemId,
                                        ownerConversationId: item.ownerConversationId,
                                        title: item.title,
                                        url: item.url,
                                        meta: item.meta || {},
                                        handoffState: null,
                                        canLosslessTransfer: false,
                                        blockedCode: String(liveCheck.reason || "").trim(),
                                        blockedReason:
                                          String(liveCheck.userMessage || "").trim() ||
                                          "当前页面有正在编辑的内容或未关闭弹窗，已阻止移出以保护未保存内容。",
                                      };
                                    }
                                    if (liveCheck && liveCheck.ok === true) {
                                      setNavNotice("");
                                      return {
                                        kind: item.kind,
                                        itemId: item.itemId,
                                        ownerConversationId: item.ownerConversationId,
                                        title: item.title,
                                        url: item.url,
                                        meta: { ...(item.meta || {}), editing: false },
                                        handoffState:
                                          liveCheck.handoff && typeof liveCheck.handoff === "object"
                                            ? liveCheck.handoff
                                            : null,
                                        canLosslessTransfer: true,
                                        blockedCode: "",
                                        blockedReason: "",
                                      };
                                    }
                                    // Unmounted non-browser tab (never activated in this aux window): no local edits exist.
                                    const fallbackBlocked = Boolean(item.meta?.editing);
                                    if (!fallbackBlocked) setNavNotice("");
                                    return {
                                      kind: item.kind,
                                      itemId: item.itemId,
                                      ownerConversationId: item.ownerConversationId,
                                      title: item.title,
                                      url: item.url,
                                      meta: item.meta || {},
                                      canLosslessTransfer: !fallbackBlocked,
                                      blockedCode: fallbackBlocked ? "editing_in_progress" : "",
                                      blockedReason: fallbackBlocked
                                        ? "当前页面有正在编辑的内容或未关闭弹窗，请先确认或关闭后再移出。"
                                        : "",
                                    };
                                  },
                                  computeReorderSlot: (clientX) => {
                                    const track = innerTabsTrackRef.current;
                                    if (!track) return null;
                                    const els = Array.from(track.querySelectorAll(".browser-tab"));
                                    if (els.length <= 1) return null;
                                    const fromIndex = els.findIndex((el) => el.dataset.itemKey === item.itemKey);
                                    return computeTabReorderSlot({
                                      rects: els.map((el) => getUntransformedTabRect(el)),
                                      fromIndex,
                                      clientX,
                                      trackLeft: track.getBoundingClientRect().left,
                                      indicatorWidth: 3,
                                    });
                                  },
                                  onDragActiveChange: (isActiveDrag) => {
                                    if (isActiveDrag) clearHandoffTabSlide();
                                    setDraggingItemKey(isActiveDrag ? item.itemKey : "");
                                  },
                                  onReorderSlotChange: (slot) => {
                                    setReorderDropLeft(slot ? slot.left : null);
                                  },
                                  onReorderCommit: (slot) => {
                                    if (!slot || typeof slot.toIndexAfterRemoval !== "number") return;
                                    void Promise.resolve().then(() => aux?.reorderInnerTab?.(item.ownerConversationId, item.itemKey, slot.toIndexAfterRemoval)).catch((err) => {
                                      if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] reorderInnerTab error:", err);
                                    });
                                  },
                                  onSuppressClickStart: () => clickSuppressor?.markDragStart?.(),
                                  onSuppressClickEnd: () => clickSuppressor?.markDragEnd?.(),
                                });
                              }
                            : () => {
                                // HTML5 drag fallback: capture pre-blur guard on pointerdown BEFORE mousedown blurs active inputs!
                                html5PreBlurGuardRef.current = !isBrowser
                                  ? {
                                      itemKey: item.itemKey,
                                      at: Date.now(),
                                      result: capturePreBlurAuxNonBrowserGuard(viewportRef.current, item),
                                    }
                                  : null;
                              }
                        }
                        onDragStart={
                          usePointerTabDrag
                            ? undefined
                            : (e) => {
                                dropSettledInSelfRef.current = false;
                                dragCancelledInSelfRef.current = false;
                                activeDragItemKeyRef.current = item.itemKey;
                                activeDragIdRef.current = "";
                                const token = ++activeDragTokenRef.current;
                                setDraggingItemKey(item.itemKey);
                                try {
                                  e.dataTransfer.setData("application/x-flops-aux-tab", item.itemKey);
                                  e.dataTransfer.effectAllowed = "move";
                                } catch (_err) {}
                                const preCaptured = html5PreBlurGuardRef.current;
                                html5PreBlurGuardRef.current = null;
                                const preGuard =
                                  preCaptured &&
                                  preCaptured.itemKey === item.itemKey &&
                                  Date.now() - preCaptured.at < 2000
                                    ? preCaptured.result
                                    : null;
                                const liveGuard = !isBrowser
                                  ? capturePreBlurAuxNonBrowserGuard(viewportRef.current, item)
                                  : { ok: true };
                                const html5Fallback =
                                  preGuard && preGuard.ok === false
                                    ? preGuard
                                    : liveGuard;
                                activeDragStartPromiseRef.current = aux
                                  ?.dragStart?.({
                                    kind: item.kind,
                                    itemId: item.itemId,
                                    ownerConversationId: item.ownerConversationId,
                                    title: item.title,
                                    url: item.url,
                                    canLosslessTransfer: html5Fallback.ok !== false,
                                    blockedCode: html5Fallback.ok === false ? String(html5Fallback.reason || "") : "",
                                    blockedReason: html5Fallback.ok === false ? (html5Fallback.userMessage || "") : "",
                                  })
                                  .then((res) => {
                                    if (token === activeDragTokenRef.current && res?.ok && res.dragSession) {
                                      activeDragIdRef.current = res.dragSession.dragId;
                                    }
                                    return res;
                                  })
                                  .catch(() => null);
                              }
                        }
                        onDragOver={
                          usePointerTabDrag
                            ? undefined
                            : (e) => {
                                if (!activeDragItemKeyRef.current || activeDragItemKeyRef.current === item.itemKey) return;
                                e.preventDefault();
                                e.stopPropagation();
                                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                              }
                        }
                        onDrop={
                          usePointerTabDrag
                            ? undefined
                            : (e) => {
                                if (!activeDragItemKeyRef.current || activeDragItemKeyRef.current === item.itemKey) return;
                                e.preventDefault();
                                e.stopPropagation();
                                dropSettledInSelfRef.current = true;
                                void Promise.resolve().then(() => aux?.reorderInnerTab?.(item.ownerConversationId, activeDragItemKeyRef.current, idx)).catch((err) => {
                                  if (!isMissingIpcHandlerError(err, "aux:")) console.error("[aux] reorderInnerTab error:", err);
                                });
                              }
                        }
                        onDragEnd={
                          usePointerTabDrag
                            ? undefined
                            : (e) => {
                                setDraggingItemKey("");
                                const startPromise = activeDragStartPromiseRef.current;
                                const knownId = activeDragIdRef.current;
                                const settled = dropSettledInSelfRef.current;
                                const cancelled = dragCancelledInSelfRef.current;
                                const dropEffect = String(e?.dataTransfer?.dropEffect || "none").toLowerCase();
                                const screenPoint =
                                  e &&
                                  Number.isFinite(e.screenX) &&
                                  Number.isFinite(e.screenY) &&
                                  (e.screenX !== 0 || e.screenY !== 0)
                                    ? { x: Math.round(e.screenX), y: Math.round(e.screenY) }
                                    : null;

                                activeDragStartPromiseRef.current = null;
                                activeDragIdRef.current = "";
                                activeDragItemKeyRef.current = "";
                                dropSettledInSelfRef.current = false;
                                dragCancelledInSelfRef.current = false;

                                void Promise.resolve(startPromise).then((res) => {
                                  const dragId = res?.dragSession?.dragId || knownId || "";
                                  if (!dragId) return;
                                  if (cancelled || settled) {
                                    void aux?.dragCancel?.(dragId, { reason: "immediate" });
                                    return;
                                  }
                                  if (dropEffect !== "none") {
                                    void aux?.dragCancel?.(dragId, { reason: "accepted-drop" });
                                    return;
                                  }
                                  void aux?.dragComplete?.({
                                    dragId,
                                    screenPoint,
                                    settledInSource: false,
                                    cancelled: false,
                                  });
                                });
                              }
                        }
                      />
                    );
                  })}
                  {incomingTabStripDrop ? (
                    <div
                      className="aux-tab-incoming-line"
                      data-testid="aux-tab-strip-insert-line"
                      aria-hidden="true"
                    />
                  ) : null}
                </div>
              </div>
              {showNewBrowserTabBtn ? (
                <button
                  type="button"
                  className="browser-tab-new"
                  disabled={creatingTab}
                  onClick={() => void handleNewTab()}
                  title="新建标签页"
                  aria-label="新建标签页"
                >
                  <Plus size={15} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
          <div className="cowriter-doc-close-slot cobrowser-actions aux-bar-actions">
            {(activeItem || items.length > 0 || (Array.isArray(auxState?.allHostedItemKeys) && auxState.allHostedItemKeys.length > 0)) ? (
              <button
                id="btn-reclaim-active"
                type="button"
                className="cobrowser-control-btn aux-reclaim-btn"
                disabled={reclaimingWindow}
                title="将当前窗口内全部标签页无损收回主窗口（不关闭页面、不改变对话归属）"
                aria-label="将当前窗口内全部标签页收回主窗口"
                onMouseDown={(e) => {
                  // Prevent stealing focus / blurring active inline editors (FlowTask/FlowDoc)
                  // before `aux:reclaim-window` inspects live editing state!
                  e.preventDefault();
                }}
                onClick={() => {
                  if (reclaimingWindowRef.current) return;
                  if (typeof aux?.reclaimWindow !== "function") {
                    showNavNotice("当前运行的主进程版本较旧，重启应用后即可一键收回全部页面");
                    return;
                  }
                  reclaimingWindowRef.current = true;
                  setReclaimingWindow(true);
                  void Promise.resolve()
                    .then(() => aux.reclaimWindow(true))
                    .then((res) => {
                      if (res?.blocked) {
                        showNavNotice(res.userMessage || "部分标签页暂不能安全收回，已保留在当前窗口");
                      } else if (res && res.ok === false) {
                        console.error("[aux] reclaimWindow failed:", res);
                        showNavNotice(res.userMessage || (res.error ? `收回失败：${res.error}` : "未能收回窗口内全部页面"));
                      } else {
                        setNavNotice("");
                      }
                    })
                    .catch((err) => {
                      reportAuxIpcError("reclaimWindow", err, {
                        fallbackMessage: "收回全部页面失败",
                        oldMainMessage: "当前运行的主进程版本较旧，重启应用后即可一键收回全部页面",
                      });
                    })
                    .finally(() => {
                      reclaimingWindowRef.current = false;
                      setReclaimingWindow(false);
                    });
                }}
              >
                <ArrowDownToLine size={13} strokeWidth={2.2} aria-hidden />
                <span>收回主窗</span>
              </button>
            ) : null}
            {!showConvBar ? renderWinControls() : null}
          </div>
        </div>

        {/* REAL shared <CobrowserAddressBar> (.browser-addressbar.cobrowser-addressbar) */}
        {showToolbar ? (
          <CobrowserAddressBar
            id="browser-toolbar"
            canGoBack={Boolean(activeItem?.meta?.canGoBack)}
            canGoForward={Boolean(activeItem?.meta?.canGoForward)}
            canStop={Boolean(activeItem?.meta?.loading)}
            reloadPressed={reloadPressed}
            onBack={() => void handleBrowserAction("back")}
            onForward={() => void handleBrowserAction("forward")}
            onReload={handleReload}
            onStop={() => void handleBrowserAction("stop")}
            address={addressDraft}
            placeholder="输入网址或搜索内容"
            onAddressChange={(val) => {
              setEditingAddress(true);
              setAddressDraft(val);
            }}
            onAddressFocus={(e) => {
              setEditingAddress(true);
              e.target.select();
            }}
            onAddressBlur={() => {
              setEditingAddress(false);
              setAddressDraft(formatAddressUrl(activeItem?.url));
            }}
            onAddressSubmit={handleAddressSubmit}
            addressSuffix={
              <CobrowserBookmarkStarButton
                buttonRef={bookmarkBtnRef}
                bookmarked={bookmarked}
                disabled={!canBookmarkActive}
                title={
                  !canBookmarkActive
                    ? "默认页不能收藏"
                    : bookmarked
                      ? "编辑收藏"
                      : "添加收藏"
                }
                onClick={() =>
                  void toggleAuxChromeMode("bookmark", bookmarkBtnRef, {
                    url: activeUrl,
                    title: activeItem?.title || activeUrl,
                  })
                }
              />
            }
            trailingControls={
              <CobrowserAddressTrailingControls
                portForwardVisible={showToolbar && Boolean(auxPortsBridge)}
                portsBridge={auxPortsBridge}
                onOpenPortForward={handleOpenPortForward}
                showProxy={Boolean(proxyState?.buttonEnabled)}
                proxyBtnRef={proxyBtnRef}
                proxyModeLabel={proxyModeLabel}
                proxyOn={proxyOn}
                onProxyClick={() => void toggleAuxChromeMode("proxy", proxyBtnRef)}
                passwordsDisabled={!aux?.openManagementTab}
                onPasswordsClick={() => void handleOpenManagementTab({ kind: "passwords" }, "密码管理")}
                bookmarkListBtnRef={bookmarkListBtnRef}
                onBookmarkListClick={() => void toggleAuxChromeMode("bookmarks", bookmarkListBtnRef)}
                moreBtnRef={moreBtnRef}
                moreExpanded={chromeMenuOpen}
                onMoreClick={() => void toggleAuxChromeMode("menu", moreBtnRef)}
              />
            }
          />
        ) : null}

        {auxState?.persistenceWarning?.message ? (
          <div
            id="persistence-warning"
            className="aux-nav-notice"
            role="alert"
            data-aux-persistence-warning={auxState.persistenceWarning.code || "error"}
          >
            {auxState.persistenceWarning.message}
          </div>
        ) : null}

        {navNotice ? (
          <div id="nav-notice" className="aux-nav-notice" role="alert">
            {navNotice}
          </div>
        ) : null}

        {/* Native WebContentsView viewport host + React collaborative editor hosts + overlays */}
        <div id="viewport" className="cobrowser-viewport-wrap aux-viewport" ref={viewportRef}>
          {hasMountedCocoderItems && multiKindModule?.AuxCocoderDevicePoller && sessionContext ? (
            <multiKindModule.AuxCocoderDevicePoller
              key={sessionAccountSig || "anon"}
              session={sessionContext}
              active
              onStatus={setAuxCocoderDeviceStatus}
            />
          ) : null}
          {hasMountedCollabItems && multiKindModule
            ? Object.values(mountedCollabItems).map((hostedItem) => {
                const isItemActive = Boolean(
                  !isEmptyAux &&
                  activeItem &&
                  activeItem.itemKey === hostedItem.itemKey,
                );
                if (hostedItem.kind === "cocoder" && multiKindModule.AuxCocoderItemHost) {
                  const Host = multiKindModule.AuxCocoderItemHost;
                  return (
                    <Host
                      key={hostedItem.itemKey}
                      item={hostedItem}
                      active={isItemActive}
                      session={sessionContext}
                      auxDeviceStatus={auxCocoderDeviceStatus}
                      aux={aux}
                      registerHandlers={registerHostHandlers}
                      onNotify={showNavNotice}
                    />
                  );
                }
                if (hostedItem.kind === "cowriter" && multiKindModule.AuxFlowDocItemHost) {
                  const Host = multiKindModule.AuxFlowDocItemHost;
                  return (
                    <Host
                      key={hostedItem.itemKey}
                      item={hostedItem}
                      active={isItemActive}
                      session={sessionContext}
                      aux={aux}
                      registerHandlers={registerHostHandlers}
                      onNotify={showNavNotice}
                    />
                  );
                }
                if (hostedItem.kind === "coplanner" && multiKindModule.AuxFlowTaskItemHost) {
                  const Host = multiKindModule.AuxFlowTaskItemHost;
                  return (
                    <Host
                      key={hostedItem.itemKey}
                      item={hostedItem}
                      active={isItemActive}
                      session={sessionContext}
                      aux={aux}
                      registerHandlers={registerHostHandlers}
                      onNotify={showNavNotice}
                    />
                  );
                }
                return null;
              })
            : null}
          {stillReason && viewportStill ? (
            <img className="cobrowser-viewport-still" src={viewportStill} alt="" draggable={false} />
          ) : null}
          {stillReason && viewportStill === null ? (
            <div
              className="aux-viewport-still-fallback"
              role="status"
              style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", pointerEvents: "none", color: "var(--text-secondary)" }}
            >
              关闭浮层后恢复网页显示
            </div>
          ) : null}
          <section
            id="empty-state"
            className={`aux-empty-state${isEmptyAux ? "" : " is-hidden"}`}
            role="status"
          >
            <div className="aux-empty-card">
              <div id="empty-title" className="aux-empty-title">
                此辅助窗口暂无页面
              </div>
              <p id="empty-desc" className="aux-empty-desc">
                可将主窗口的网页、代码文件、FlowDoc 文档或 FlowTask 项目拖入此处，或关闭此窗口。
              </p>
            </div>
          </section>

          <section
            id="error-state"
            className={`aux-empty-state${!isEmptyAux && activeNavError ? "" : " is-hidden"}`}
            role="alert"
          >
            <div className="aux-empty-card">
              <div id="error-title" className="aux-empty-title">
                {activeNavError?.crashed ? "网页渲染进程已崩溃" : "页面加载失败"}
              </div>
              <p id="error-desc" className="aux-empty-desc">
                {activeNavError?.errorDescription || "无法加载目标网页，可点击下方重试。"}
              </p>
              <div className="aux-empty-links">
                <button
                  id="error-retry-btn"
                  type="button"
                  className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary"
                  onClick={() => void handleBrowserAction("reload", { hard: true })}
                >
                  重新加载
                </button>
              </div>
            </div>
          </section>

          {activeDialog ? (
            <CobrowserDialog
              key={activeDialog.requestId}
              dialog={activeDialog}
              onAnswer={handleDialogAnswer}
              active
            />
          ) : null}

          {auxWebApiBrowser ? (
            <>
              <ExternalReferenceCard
                browser={auxWebApiBrowser}
                conversationId={activeItem?.ownerConversationId || ""}
                windowId={activeItem?.itemId || ""}
                active={Boolean(activeItem && auxState?.displayMode === "active")}
                blocked={Boolean(activeDialog || showDocCard)}
                targetConversationTitle={activeConversationTitle}
                matchesMainConversation={matchesMainConversation}
                onInsert={handleAuxExternalRefInsert}
                onBusy={setExternalRefBusy}
                onOverlayVisible={setExternalRefOverlayVisible}
              />
              <ExternalWaitCard
                browser={auxWebApiBrowser}
                conversationId={activeItem?.ownerConversationId || ""}
                windowId={activeItem?.itemId || ""}
                active={Boolean(activeItem && auxState?.displayMode === "active")}
                blocked={Boolean(activeDialog || showDocCard || externalRefBusy)}
                targetConversationTitle={activeConversationTitle}
                matchesMainConversation={matchesMainConversation}
                onBusy={setExternalWaitBusy}
              />
            </>
          ) : null}

          {showDocCard && showDocCard.phase === "ask" ? (
            <div className="cobrowser-jsdialog" role="alertdialog" aria-modal="true" aria-label="网页请求打开本地路径">
              <div className="cobrowser-jsdialog-card cobrowser-showdoc-card" tabIndex={-1}>
                <div className="cobrowser-jsdialog-title">
                  {activeConversationTitle
                    ? `网页请求在对话「${activeConversationTitle}」的 Cocoder 中打开路径`
                    : "网页请求在 Cocoder 中打开本地路径"}
                </div>
                {activeConversationTitle && (!matchesMainConversation || !showDocCard.hostActive) ? (
                  <p className="cobrowser-jsdialog-hint" data-aux-target-diverged="true">
                    {!matchesMainConversation
                      ? `目标对话：「${activeConversationTitle}」（与主窗口当前显示的对话不同，确认后将在主窗口切换至此对话）`
                      : `目标对话：「${activeConversationTitle}」（主窗口当前不在对话视图，确认后将切换至该对话）`}
                  </p>
                ) : null}
                <p className="cobrowser-jsdialog-msg cobrowser-showdoc-path" title={showDocCard.path}>
                  {showDocCard.path}
                </p>
                <p className="cobrowser-showdoc-status">
                  {showDocCard.resolved?.exists
                    ? `目标${showDocCard.resolved.kind === "dir" ? "目录" : "文件"}存在于${showDocCard.resolvedViaHost ? "目标执行端" : "本机"}`
                    : "路径不存在或暂无法访问"}
                </p>
                <label className="cobrowser-showdoc-row">
                  <span>授权</span>
                  <select
                    value={showDocCard.grant}
                    disabled={Boolean(showDocCard.busy)}
                    onChange={(e) => setShowDocCard((c) => (c ? { ...c, grant: e.target.value } : c))}
                  >
                    <option value="once">仅本次</option>
                    <option value="showDocument">永远允许此站点打开本地路径</option>
                    <option value="all-current">永远允许当前全部操作（打开路径、插入引用；不含未来新增）</option>
                  </select>
                </label>
                <div className="cobrowser-jsdialog-actions">
                  <button
                    type="button"
                    className="cobrowser-jsdialog-btn"
                    disabled={Boolean(showDocCard.busy)}
                    onClick={() => {
                      const cur = showDocCard;
                      setShowDocCard((c) => (c ? { ...c, busy: true } : c));
                      void aux?.decideShowDocument?.({ itemId: cur.itemId, requestId: cur.requestId, accept: false }).finally(() => {
                        setShowDocCard((c) => (c && c.requestId === cur.requestId ? null : c));
                      });
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="cobrowser-jsdialog-btn cobrowser-jsdialog-btn--primary"
                    disabled={Boolean(showDocCard.busy || !showDocCard.resolved?.exists)}
                    onClick={() => {
                      const cur = showDocCard;
                      setShowDocCard((c) => (c ? { ...c, busy: true, phase: "host" } : c));
                      void Promise.resolve(
                        aux?.decideShowDocument?.({
                          itemId: cur.itemId,
                          requestId: cur.requestId,
                          accept: true,
                          grant: cur.grant,
                        }),
                      )
                        .then((res) => {
                          notifyShowDocOutcome(res);
                        })
                        .catch(() => {
                          showNavNotice("打开请求失败，请稍后重试");
                        })
                        .finally(() => {
                          setShowDocCard((c) => (c && c.requestId === cur.requestId ? null : c));
                        });
                    }}
                  >
                    打开
                  </button>
                </div>
                <p className="cobrowser-jsdialog-hint">来自 {showDocCard.origin} 的请求</p>
              </div>
            </div>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
