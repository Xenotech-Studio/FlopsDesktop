"use strict";

const crypto = require("node:crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const { createAuxWorkspaceState, MAIN_HOST_ID, STANDALONE_FLOWTASK_CONV_ID } = require("./auxWorkspaceState");
const {
  AUX_WORKSPACE_STATE_FILENAME,
  attachAuxWindowGeometryTracker,
  itemMatchesRef,
} = require("./auxWorkspaceStateStore");

const SUPPORTED_COLLAB_KINDS = new Set(["cobrowser", "cocoder", "cowriter", "coplanner"]);
const NON_COBROWSER_KINDS = new Set(["cocoder", "cowriter", "coplanner"]);
const HANDOFF_TTL_MS = 60000;

function isInvalidCocoderFileKey(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return true;
  if (/^(git|lens|lensp|performance|term|pref):/i.test(s)) return true;
  if (/^term[-_]/i.test(s)) return true;
  const idx = s.indexOf(":");
  return idx <= 0 || idx >= s.length - 1;
}

function isCowriterDraftDocId(raw) {
  const s = String(raw == null ? "" : raw).trim();
  return /^__?cowriter[_-]?draft/i.test(s) || /^draft:/i.test(s) || s.startsWith("cowriter-create-draft:");
}
const { createAuxWorkspaceSessionController } = require("./auxWorkspaceRestore");
const { ZOOM_DEFAULT, normalizeZoom } = require("./cobrowserZoom");
const {
  DRAG_PHASES,
  PREVIEW_MODES,
  PREVIEW_OPACITY,
  HANDOFF_OPACITY_DURATION_MS,
  HANDOFF_TAB_SLIDE_DURATION_MS,
  HANDOFF_WARMUP_OPACITY,
  HANDOFF_MAX_WAIT_MS,
  HANDOFF_REVEAL_SETTLE_MS,
  normalizeRect,
  clientRectToScreenRect,
  computeWindowPreviewLayout,
  computePreviewBounds,
  computeChipPreviewBounds,
  resolvePointerDragTarget,
  resolvePointerDragDropAction,
  computeHandoffOpacitySteps,
} = require("./auxDragStateModel");
const { createAuxDragPreviewController } = require("./auxDragPreview");
const { createAuxWindowOcclusionChecker } = require("./auxWindowOcclusion");

const AUX_ROUTE_HASH = "aux-workspace";
const AUX_LIGHT_HTML_FILENAME = "aux-workspace.html";
const DEFAULT_DEV_SERVER_ORIGIN = "http://localhost:4000";

const DEFAULT_AUX_WIDTH = 980;
const DEFAULT_AUX_HEIGHT = 720;
const MIN_AUX_WIDTH = 460;
const MIN_AUX_HEIGHT = 360;
const DRAG_STALE_TIMEOUT_MS = 30000;
const DEFAULT_ACCEPTED_DROP_GRACE_MS = 600;
const SPARE_WARM_IDLE_DELAY_MS = 800;
const SPARE_REPLENISH_DELAY_MS = 450;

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
  let sessionCtrl = null;
  let systemLocked = false;
  let systemSuspended = false;
  let lastBroadcastPersistenceWarningKey = "";

  function isScreenLocked() {
    if (systemLocked || systemSuspended) return true;
    try {
      if (typeof deps?.powerMonitor?.getSystemIdleState === "function") {
        if (deps.powerMonitor.getSystemIdleState(1) === "locked") return true;
      }
    } catch (_e) {}
    return false;
  }

  function buildPersistenceWarning() {
    const st = sessionCtrl?.getStatus?.();
    if (!st) return null;
    if (st.secureStorageUnavailable) {
      return {
        code: "secure_storage_unavailable",
        message: "系统安全存储（钥匙串）暂不可用：未同步的本地网页不会降级为明文保存，将在安全存储恢复后自动重试并保留既有加密记录。",
        at: st.lastPersistError?.at || Date.now(),
        secureStorageUnavailable: true,
        persistDirty: Boolean(st.persistDirty),
      };
    }
    if (st.persistDirty && st.lastPersistError) {
      const code = String(st.lastPersistError.code || "write_failed");
      const msg = code === "store_corrupted"
        ? "检测到辅助窗口本地恢复文件异常，已原样保留以防覆盖其他账号数据；请检查文件状态后重试。"
        : code === "lock_corrupted"
          ? "检测到辅助窗口本地锁文件损坏，已安全停止写入以防并发覆盖其他账号数据；请确认无其他并发实例后检查本地状态目录。"
          : code === "lock_unavailable"
            ? "当前运行环境缺少本地文件锁组件（node:sqlite），辅助窗口恢复状态暂无法安全保存。"
            : code === "lock_timeout"
              ? "辅助窗口恢复状态保存暂时冲突（文件锁繁忙），系统正在自动重试保存。"
              : code === "lock_io_error"
                ? "辅助窗口本地锁文件读写异常，已保留当前窗口状态并将在文件系统恢复后自动重试。"
                : "辅助窗口恢复状态写入失败，已保留当前窗口状态并将在磁盘可用后自动重试。";
      return {
        code,
        message: msg,
        at: st.lastPersistError.at || Date.now(),
        secureStorageUnavailable: false,
        persistDirty: true,
      };
    }
    return null;
  }

  function syncPersistenceWarningToWindows() {
    const warning = buildPersistenceWarning();
    const key = warning ? `${warning.code}:${warning.persistDirty}:${warning.secureStorageUnavailable}` : "";
    if (key === lastBroadcastPersistenceWarningKey) return;
    lastBroadcastPersistenceWarningKey = key;
    broadcastAllAuxSnapshots();
    broadcastGlobalStateToMain();
  }
  let ipcRegistered = false;
  let shuttingDown = false;
  let nativeThemeHooked = false;
  let powerMonitorHooked = false;
  let escapeWebContentsHooked = false;
  const observedEscapeWebContents = new WeakSet();
  let dragTimeoutHandle = null;
  let acceptedDropGraceHandle = null;
  let spareAux = null; // At most 1 hidden, sensitive-data-free standby aux BrowserWindow
  let spareAuxWarmTimer = null;
  const devLightAuxUnsupportedOrigins = new Set();
  let relayRpcSeq = 0;
  const pendingMainRelays = new Map(); // reqId -> { resolve, timer }
  const pendingAuxRelays = new Map(); // reqId -> { auxId, resolve, timer }

  // Strictly in-memory session & live-state handoff stores (NEVER written to disk, cleared on logout/account switch).
  let currentSessionContext = null;
  let accountEpoch = 0;
  let liveStatusEpochSeq = 0;
  const handoffSnapshots = new Map(); // itemKey -> { kind, itemId, ownerConversationId, data, createdAt }
  const liveItemStatus = new Map(); // itemKey -> { dirty, editing, offline, offlineDirty, extChanged, blockedReason, blockedMessage, handoffSnapshot, statusEpoch, updatedAt }
  const liveItemStatusEpoch = new Map(); // itemKey -> monotonic epoch bumped on semantic status/dialog mutations
  const activeReclaimTrackers = new Map(); // itemKey -> Set<ReclaimTracker>

  // Main-window renderer handshake & durable reclaim-handoff ACK store (C1).
  let mainRendererReadyWcId = null;
  let mainRendererAckSupportedWcId = null;
  let mainRendererEverRegisteredAck = false;
  const mainReadyWaiters = new Set(); // { resolve, timer }
  let reclaimDeliverySeq = 0;
  const pendingMainReclaimDeliveries = new Map(); // deliveryId -> deliveryRecord
  const pendingReclaimAckWaiters = new Map(); // deliveryId -> { resolve, timer, expectedWcId, expectedStage }

  function bumpLiveStatusEpoch(itemKey) {
    const k = String(itemKey || "").trim();
    const next = ++liveStatusEpochSeq;
    if (k) liveItemStatusEpoch.set(k, next);
    return next;
  }

  function arePlainValuesEqual(a, b, depth = 0) {
    if (a === b) return true;
    if (a == null || b == null) return a === b;
    if (typeof a !== typeof b) return false;
    if (typeof a !== "object") return Number.isNaN(a) && Number.isNaN(b);
    if (depth > 8) return false;
    if (a instanceof Date || b instanceof Date) {
      if (!(a instanceof Date) || !(b instanceof Date)) return false;
      const ta = a.getTime();
      const tb = b.getTime();
      return ta === tb || (Number.isNaN(ta) && Number.isNaN(tb));
    }
    if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
      if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
      if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
      const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      for (let i = 0; i < ua.length; i += 1) {
        if (ua[i] !== ub[i]) return false;
      }
      return true;
    }
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      for (let i = 0; i < a.length; i += 1) {
        if (!arePlainValuesEqual(a[i], b[i], depth + 1)) return false;
      }
      return true;
    }
    const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
    const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!arePlainValuesEqual(a[k], b[k], depth + 1)) return false;
    }
    return true;
  }

  function areLiveStatusesEqual(prev, next) {
    if (!prev || !next) return false;
    return (
      Boolean(prev.dirty) === Boolean(next.dirty) &&
      Boolean(prev.editing) === Boolean(next.editing) &&
      Boolean(prev.offline) === Boolean(next.offline) &&
      Boolean(prev.offlineDirty) === Boolean(next.offlineDirty) &&
      Boolean(prev.extChanged) === Boolean(next.extChanged) &&
      String(prev.blockedReason || "") === String(next.blockedReason || "") &&
      String(prev.blockedMessage || "") === String(next.blockedMessage || "") &&
      String(prev.title || "") === String(next.title || "") &&
      String(prev.docKind || "") === String(next.docKind || "") &&
      arePlainValuesEqual(prev.handoffSnapshot || null, next.handoffSnapshot || null)
    );
  }

  function inferDirtyFromExportedHandoff(_kind, handoff, fallbackDirty = false) {
    if (handoff && typeof handoff === "object") {
      if (typeof handoff.dirty === "boolean") return handoff.dirty;
      if (typeof handoff.pendingQueueCount === "number") return handoff.pendingQueueCount > 0;
      if (Array.isArray(handoff.pendingQueueBase64)) return handoff.pendingQueueBase64.length > 0;
    }
    return Boolean(fallbackDirty);
  }

  function registerReclaimTracker(itemKey, kind, itemTitle = "") {
    const k = String(itemKey || "").trim();
    const tracker = {
      itemKey: k,
      kind: String(kind || "").trim().toLowerCase(),
      phase: "exporting", // "exporting" -> "exported" -> "final-verifying"
      exportedHandoff: null,
      exportedTitle: String(itemTitle || "").trim(),
      dirtyAtExport: false,
      exportSeq: 0,
      exportStartSeq: 0,
      exportPreloadId: "",
      tainted: false,
      taintReason: "",
      reportsDuringExport: [],
      reportsDuringFinalVerify: [],
    };
    if (!activeReclaimTrackers.has(k)) activeReclaimTrackers.set(k, new Set());
    activeReclaimTrackers.get(k).add(tracker);
    return tracker;
  }

  function unregisterReclaimTrackers(trackers) {
    for (const tracker of trackers || []) {
      if (!tracker) continue;
      const set = activeReclaimTrackers.get(tracker.itemKey);
      if (set) {
        set.delete(tracker);
        if (set.size === 0) activeReclaimTrackers.delete(tracker.itemKey);
      }
    }
  }

  function taintReclaimTrackers(itemKey, reason = "stale_during_reclaim") {
    const set = activeReclaimTrackers.get(String(itemKey || "").trim());
    if (!set) return;
    for (const tracker of set) {
      tracker.tainted = true;
      if (!tracker.taintReason) tracker.taintReason = reason;
    }
  }

  function isReportHazardousAgainstExport(tracker, payload, next, { checkMergedNext = true } = {}) {
    if (!payload || typeof payload !== "object") return false;
    const merged = checkMergedNext ? next : null;
    if (payload.editing === true || merged?.editing === true) return true;
    if (String(payload.blockedReason || "").trim() || String(merged?.blockedReason || "").trim()) return true;
    if (payload.extChanged === true || merged?.extChanged === true) return true;
    if (payload.offlineDirty === true || merged?.offlineDirty === true) return true;
    if (
      (payload.offline === true || merged?.offline === true) &&
      (payload.dirty === true || merged?.dirty === true || tracker.dirtyAtExport)
    ) {
      return true;
    }
    if (payload.docKind && String(payload.docKind).trim().toLowerCase() === "webpage") return true;
    const hasSnapshot = Boolean(payload.handoffSnapshot && typeof payload.handoffSnapshot === "object");
    // D2a: Non-delivery dirty report (dirty:true or dirty-state report on already-dirty item WITHOUT handoffSnapshot)
    // CANNOT prove uncommitted content did not change -> MUST fail-closed!
    if (payload.dirty === true && !hasSnapshot) {
      return true;
    }
    if (tracker.dirtyAtExport && payload.dirty !== undefined && !hasSnapshot) {
      return true;
    }
    if (payload.dirty !== undefined && Boolean(payload.dirty) !== Boolean(tracker.dirtyAtExport)) {
      return true;
    }
    // D5: Title change relative to exported item/handoff title is a state mutation -> taint!
    if (payload.title !== undefined) {
      const nextTitle = String(payload.title || "").trim();
      const expTitle = String(tracker.exportedTitle || "").trim();
      if (nextTitle && expTitle && nextTitle !== expTitle) {
        return true;
      }
    }
    if (hasSnapshot) {
      if (!tracker.exportedHandoff || !arePlainValuesEqual(tracker.exportedHandoff, payload.handoffSnapshot)) {
        return true;
      }
    }
    return false;
  }

  function resetItemCausalScope(itemKey) {
    const k = String(itemKey || "").trim();
    if (!k) return;
    const prev = liveItemStatus.get(k);
    if (!prev) return;
    liveItemStatus.set(k, {
      ...prev,
      lastCausalSeq: 0,
      lastCausalHostId: "",
      lastCausalPreloadId: "",
    });
  }

  function resetAuxWindowCausalScope(auxId) {
    const fullLayout = state.getAuxWindowFullLayout(auxId);
    if (!fullLayout) return;
    for (const cid of fullLayout.convOrder || []) {
      for (const it of fullLayout.itemsByConv?.[cid] || []) {
        if (it?.itemKey) resetItemCausalScope(it.itemKey);
      }
    }
  }

  function syncLiveStatusFromAuthoritativeExport(
    itemKey,
    kind,
    handoff,
    { exportSeq = 0, hostId = "", preloadInstanceId = "" } = {},
  ) {
    const prev = liveItemStatus.get(itemKey) || {};
    const dirtyAtExport = inferDirtyFromExportedHandoff(kind, handoff, Boolean(prev.dirty));
    const cleanHost = String(hostId || prev.lastCausalHostId || "").trim();
    const cleanPreloadId = String(preloadInstanceId || "").trim();
    const sameScope =
      cleanHost &&
      prev.lastCausalHostId === cleanHost &&
      (cleanPreloadId && prev.lastCausalPreloadId
        ? prev.lastCausalPreloadId === cleanPreloadId
        : !cleanPreloadId && !prev.lastCausalPreloadId);
    const prevSeq = sameScope ? Number(prev.lastCausalSeq || 0) : 0;
    const nextCausalSeq = exportSeq > 0 ? Math.max(prevSeq, exportSeq) : prevSeq;
    const next = {
      ...prev,
      dirty: dirtyAtExport,
      editing: false,
      // D4: Reset stale historical `offline: true` when authoritative online export succeeds!
      offline: Boolean(handoff && typeof handoff === "object" && handoff.offline === true),
      extChanged: false,
      offlineDirty: false,
      blockedReason: "",
      blockedMessage: "",
      ...(handoff && typeof handoff === "object" ? { handoffSnapshot: handoff } : {}),
      lastCausalSeq: nextCausalSeq,
      lastCausalHostId: cleanHost,
      lastCausalPreloadId: cleanPreloadId || (sameScope ? String(prev.lastCausalPreloadId || "") : ""),
      authoritativeExportAt: Date.now(),
      statusEpoch: liveItemStatusEpoch.get(itemKey) || prev.statusEpoch || 0,
      updatedAt: Date.now(),
    };
    liveItemStatus.set(itemKey, next);
    return dirtyAtExport;
  }

  function finalizeTrackerAfterExport(
    tracker,
    exportedHandoff,
    { exportSeq = 0, exportStartSeq = 0, preloadInstanceId = "", hostId = "", itemTitle = "" } = {},
  ) {
    if (!tracker) return false;
    const prevDirty = Boolean(liveItemStatus.get(tracker.itemKey)?.dirty);
    const dirtyAtExport = inferDirtyFromExportedHandoff(tracker.kind, exportedHandoff, prevDirty);
    tracker.exportedHandoff = exportedHandoff && typeof exportedHandoff === "object" ? exportedHandoff : null;
    tracker.exportedTitle = String(exportedHandoff?.title || itemTitle || tracker.exportedTitle || "").trim();
    tracker.dirtyAtExport = dirtyAtExport;
    tracker.exportSeq = Number.isFinite(Number(exportSeq)) && Number(exportSeq) > 0 ? Math.floor(Number(exportSeq)) : 0;
    tracker.exportStartSeq =
      Number.isFinite(Number(exportStartSeq)) && Number(exportStartSeq) >= 0 ? Math.floor(Number(exportStartSeq)) : 0;
    tracker.exportPreloadId = String(preloadInstanceId || "").trim();
    if (!tracker.tainted) {
      for (const rep of tracker.reportsDuringExport) {
        // D1/D1b/D3/F1: NEVER skip via `!rep.isSameAsPrev`! Only skip a report that is
        // causally proven by SAME preload instance sequence (`reportSeq <= exportStartSeq`) to have
        // been emitted strictly BEFORE `exportHandoff()` began!
        const samePreload =
          tracker.exportPreloadId && rep.preloadInstanceId
            ? rep.preloadInstanceId === tracker.exportPreloadId
            : !tracker.exportPreloadId && !rep.preloadInstanceId;
        const provablyBeforeExport =
          samePreload && rep.reportSeq > 0 && tracker.exportStartSeq > 0 && rep.reportSeq <= tracker.exportStartSeq;
        if (provablyBeforeExport) continue;
        if (isReportHazardousAgainstExport(tracker, rep.payload, rep.next, { checkMergedNext: false })) {
          tracker.tainted = true;
          tracker.taintReason = "stale_during_reclaim";
          break;
        }
      }
    }
    tracker.reportsDuringExport.length = 0;
    tracker.phase = "exported";
    if (!tracker.tainted) {
      syncLiveStatusFromAuthoritativeExport(tracker.itemKey, tracker.kind, tracker.exportedHandoff, {
        exportSeq: tracker.exportSeq,
        hostId,
        preloadInstanceId: tracker.exportPreloadId,
      });
    }
    return !tracker.tainted;
  }

  function setAuxReclaimFreeze(auxId, { active = false, reclaimId = "", itemKeys = [] } = {}) {
    const rec = hostWindows.get(String(auxId || "").trim());
    if (!rec || rec.closing || !rec.bw || rec.bw.isDestroyed() || rec.bw.webContents?.isDestroyed?.()) return;
    try {
      rec.bw.webContents.send("aux:reclaim-freeze", {
        active: Boolean(active),
        reclaimId: String(reclaimId || ""),
        itemKeys: Array.isArray(itemKeys) ? itemKeys.slice() : [],
      });
    } catch (_e) {}
  }

  function isStaleAuxPreloadInstance(hostRec, preloadInstanceId) {
    const plId = String(preloadInstanceId || "").trim();
    if (!plId || !hostRec) return false;
    if (hostRec.preloadInstanceId && plId !== hostRec.preloadInstanceId) return true;
    if (hostRec.retiredPreloadInstanceIds && hostRec.retiredPreloadInstanceIds.has(plId)) return true;
    return false;
  }

  function evaluateFinalVerifyResults(auxId, eligible, resultsByKey, batchPreloadId = "") {
    const driftedByKey = new Map();
    for (const { item, tracker } of eligible) {
      const finalRes = resultsByKey.get(item.itemKey);
      const finalPreloadId = String(finalRes?.preloadInstanceId || batchPreloadId || tracker.exportPreloadId || "").trim();
      const finalHandoff = finalRes?.handoff && typeof finalRes.handoff === "object" ? finalRes.handoff : null;
      if (!finalRes || finalRes.ok !== true || finalRes.blocked === true) {
        if (finalHandoff) {
          syncLiveStatusFromAuthoritativeExport(item.itemKey, item.kind, finalHandoff, {
            exportSeq: Number(finalRes?.exportSeq || 0),
            hostId: auxId,
            preloadInstanceId: finalPreloadId,
          });
        }
        tracker.reportsDuringFinalVerify.length = 0;
        tracker.phase = "exported";
        tracker.tainted = true;
        driftedByKey.set(item.itemKey, {
          reason: String(finalRes?.reason || "stale_during_reclaim"),
          userMessage:
            String(finalRes?.userMessage || "").trim() ||
            "提交前实时复核发现页面正在编辑、收到异步更新或状态异常，已安全保留在当前窗口以防丢失改动。",
        });
        continue;
      }

      const finalStartSeq = Number(finalRes.exportStartSeq || 0);
      for (const rep of tracker.reportsDuringFinalVerify) {
        const samePreload =
          finalPreloadId && rep.preloadInstanceId
            ? rep.preloadInstanceId === finalPreloadId
            : !finalPreloadId && !rep.preloadInstanceId;
        const provablyBeforeFinal =
          samePreload && rep.reportSeq > 0 && finalStartSeq > 0 && rep.reportSeq <= finalStartSeq;
        if (provablyBeforeFinal) continue;
        if (isReportHazardousAgainstExport(tracker, rep.payload, rep.next, { checkMergedNext: true })) {
          tracker.tainted = true;
          break;
        }
      }
      tracker.reportsDuringFinalVerify.length = 0;
      tracker.phase = "exported";

      const unchanged = arePlainValuesEqual(tracker.exportedHandoff || null, finalHandoff);
      if (tracker.tainted || !unchanged) {
        if (finalHandoff) {
          syncLiveStatusFromAuthoritativeExport(item.itemKey, item.kind, finalHandoff, {
            exportSeq: Number(finalRes.exportSeq || 0),
            hostId: auxId,
            preloadInstanceId: finalPreloadId,
          });
        }
        tracker.tainted = true;
        driftedByKey.set(item.itemKey, {
          reason: "stale_during_reclaim",
          userMessage: "提交前实时复核发现页面有新增编辑、未同步 CRDT 更新或状态变化，已安全保留在当前窗口以防丢失改动，请确认后重试。",
        });
      }
    }
    return driftedByKey;
  }

  /**
   * G1a / G1b / F2 / D2b Atomic Commit-Locked Pre-Commit Final Live Verification:
   * - Sends ONE atomic batch IPC `aux:verify-items-final` with `atomicCommit: true` (when preload
   *   supports it). The aux renderer engages genuine data-source write locks (`Y.Doc`, CodeMirror),
   *   runs full-batch convergence across ALL items (G1b), and replies via `ipcRenderer.sendSync`!
   * - While the aux renderer V8 thread is physically blocked inside `sendSync`, main executes
   *   `onAtomicCommit` synchronously (validating, committing state to mainWin, and returning
   *   `{ terminalDestroy, reclaimedKeys, unlockKeys }`), then destroys emptied windows on
   *   `setImmediate` BEFORE resolving the caller — eliminating the post-verify-to-destroy write gap!
   * - For unit-test mocks without real preload, falls back to parallel `Promise.all` + full-batch
   *   convergence + synchronous `onAtomicCommit`.
   */
  async function verifyItemsLiveBeforeCommit(
    auxId,
    itemsToVerify,
    trackersByKey,
    { startAccountEpoch = accountEpoch, timeoutMs = 3500, onAtomicCommit = null } = {},
  ) {
    const preDriftedByKey = new Map();
    const hostRec = hostWindows.get(String(auxId || "").trim());
    const eligible = [];
    for (const item of itemsToVerify || []) {
      if (!item || !item.itemKey || !NON_COBROWSER_KINDS.has(item.kind)) continue;
      const tracker = trackersByKey.get(item.itemKey);
      if (!tracker || tracker.tainted) {
        preDriftedByKey.set(item.itemKey, {
          reason: tracker?.taintReason || "stale_during_reclaim",
          userMessage: "收回校验期间页面编辑状态发生变化，已安全保留在当前窗口以防丢失改动，请确认后重试。",
        });
        continue;
      }
      eligible.push({ item, tracker });
    }
    if (eligible.length === 0) {
      if (typeof onAtomicCommit === "function") {
        const outcome = onAtomicCommit({ abortedForAccountChange: false, auxClosing: false, driftedByKey: preDriftedByKey });
        for (const fn of outcome?.deferDestroyTasks || []) {
          try { fn(); } catch (_e) {}
        }
        return {
          abortedForAccountChange: false,
          auxClosing: false,
          driftedByKey: preDriftedByKey,
          atomicCommitted: true,
          commitResult: outcome?.result,
        };
      }
      return { abortedForAccountChange: false, auxClosing: false, driftedByKey: preDriftedByKey, atomicCommitted: false };
    }
    if (accountEpoch !== startAccountEpoch) {
      return { abortedForAccountChange: true, auxClosing: false, driftedByKey: preDriftedByKey, atomicCommitted: false };
    }
    if (hostRec?.closing || shuttingDown) {
      return { abortedForAccountChange: false, auxClosing: true, driftedByKey: preDriftedByKey, atomicCommitted: false };
    }

    for (const { tracker } of eligible) {
      tracker.phase = "final-verifying";
      tracker.reportsDuringFinalVerify.length = 0;
    }

    const canBatchVerify = Boolean(
      hostRec &&
      !hostRec.closing &&
      hostRec.supportsMultiKindHosts &&
      hostRec.supportsBatchFinalVerify &&
      hostRec.ready &&
      hostRec.bw &&
      !hostRec.bw.isDestroyed(),
    );

    if (canBatchVerify) {
      const useSyncAtomic = typeof onAtomicCommit === "function";
      const relayRes = await requestAuxWindowRelay(
        auxId,
        "aux:verify-items-final",
        {
          items: eligible.map(({ item }) => ({
            itemKey: item.itemKey,
            kind: item.kind,
            itemId: item.itemId,
            ownerConversationId: item.ownerConversationId,
          })),
          timeoutMs,
          ...(useSyncAtomic ? { atomicCommit: true } : {}),
        },
        timeoutMs,
        useSyncAtomic
          ? {
              onSyncResult: (batchReply) => {
                const eligibleKeys = eligible.map(({ item }) => item.itemKey);
                if (accountEpoch !== startAccountEpoch) {
                  for (const { tracker } of eligible) {
                    tracker.reportsDuringFinalVerify.length = 0;
                    tracker.phase = "exported";
                  }
                  return {
                    returnValue: {
                      ok: false,
                      committed: false,
                      terminalDestroy: false,
                      reclaimedKeys: [],
                      unlockKeys: eligibleKeys,
                    },
                    finalResolution: {
                      __atomicSyncHandled: true,
                      abortedForAccountChange: true,
                      auxClosing: false,
                      driftedByKey: preDriftedByKey,
                      atomicCommitted: false,
                    },
                  };
                }
                if (hostRec?.closing || shuttingDown) {
                  for (const { tracker } of eligible) {
                    tracker.reportsDuringFinalVerify.length = 0;
                    tracker.phase = "exported";
                  }
                  return {
                    returnValue: {
                      ok: false,
                      committed: false,
                      terminalDestroy: false,
                      reclaimedKeys: [],
                      unlockKeys: [],
                    },
                    finalResolution: {
                      __atomicSyncHandled: true,
                      abortedForAccountChange: false,
                      auxClosing: true,
                      driftedByKey: preDriftedByKey,
                      atomicCommitted: false,
                    },
                  };
                }
                const combinedDrifted = new Map(preDriftedByKey);
                const batchPreloadId = String(batchReply?.preloadInstanceId || "").trim();
                if (!batchReply || batchReply.ok !== true || !batchReply.resultsByKey || typeof batchReply.resultsByKey !== "object") {
                  const reason = String(batchReply?.reason || "final_verify_failed");
                  const msg =
                    String(batchReply?.userMessage || "").trim() ||
                    "提交前批量实时复核失败，已安全保留当前窗口以防丢失改动。";
                  for (const { item, tracker } of eligible) {
                    tracker.reportsDuringFinalVerify.length = 0;
                    tracker.phase = "exported";
                    tracker.tainted = true;
                    combinedDrifted.set(item.itemKey, { reason, userMessage: msg });
                  }
                } else {
                  const resultsMap = new Map();
                  for (const { item } of eligible) {
                    resultsMap.set(item.itemKey, batchReply.resultsByKey[item.itemKey] || null);
                  }
                  const evalDrifted = evaluateFinalVerifyResults(auxId, eligible, resultsMap, batchPreloadId);
                  for (const [k, v] of evalDrifted.entries()) combinedDrifted.set(k, v);
                }
                const outcome = onAtomicCommit({
                  abortedForAccountChange: false,
                  auxClosing: false,
                  driftedByKey: combinedDrifted,
                });
                const reclaimedKeys = Array.isArray(outcome?.reclaimedKeys) ? outcome.reclaimedKeys : [];
                const reclaimedSet = new Set(reclaimedKeys);
                const unlockKeys = Array.isArray(outcome?.unlockKeys)
                  ? outcome.unlockKeys
                  : eligibleKeys.filter((k) => !reclaimedSet.has(k));
                return {
                  returnValue: {
                    ok: true,
                    committed: Boolean(outcome?.committed),
                    terminalDestroy: Boolean(outcome?.terminalDestroy),
                    reclaimedKeys,
                    unlockKeys,
                  },
                  deferDestroyTasks: Array.isArray(outcome?.deferDestroyTasks) ? outcome.deferDestroyTasks : [],
                  finalResolution: {
                    __atomicSyncHandled: true,
                    abortedForAccountChange: false,
                    auxClosing: false,
                    driftedByKey: combinedDrifted,
                    atomicCommitted: true,
                    commitResult: outcome?.result,
                  },
                };
              },
            }
          : {},
      );
      if (relayRes && relayRes.__atomicSyncHandled) {
        return relayRes;
      }
      // Timeout / send-failure / non-atomic path:
      if (accountEpoch !== startAccountEpoch) {
        return { abortedForAccountChange: true, auxClosing: false, driftedByKey: preDriftedByKey, atomicCommitted: false };
      }
      if (hostRec?.closing || shuttingDown) {
        return { abortedForAccountChange: false, auxClosing: true, driftedByKey: preDriftedByKey, atomicCommitted: false };
      }
      const combinedDrifted = new Map(preDriftedByKey);
      const batchPreloadId = String(relayRes?.preloadInstanceId || "").trim();
      if (!relayRes || relayRes.ok !== true || !relayRes.resultsByKey || typeof relayRes.resultsByKey !== "object") {
        const reason = String(relayRes?.reason || "final_verify_failed");
        const msg =
          String(relayRes?.userMessage || "").trim() ||
          "提交前批量实时复核失败，已安全保留当前窗口以防丢失改动。";
        for (const { item, tracker } of eligible) {
          tracker.reportsDuringFinalVerify.length = 0;
          tracker.phase = "exported";
          tracker.tainted = true;
          combinedDrifted.set(item.itemKey, { reason, userMessage: msg });
        }
      } else {
        const resultsMap = new Map();
        for (const { item } of eligible) {
          resultsMap.set(item.itemKey, relayRes.resultsByKey[item.itemKey] || null);
        }
        const evalDrifted = evaluateFinalVerifyResults(auxId, eligible, resultsMap, batchPreloadId);
        for (const [k, v] of evalDrifted.entries()) combinedDrifted.set(k, v);
      }
      if (useSyncAtomic) {
        const outcome = onAtomicCommit({ abortedForAccountChange: false, auxClosing: false, driftedByKey: combinedDrifted });
        for (const fn of outcome?.deferDestroyTasks || []) {
          try { fn(); } catch (_e) {}
        }
        return {
          abortedForAccountChange: false,
          auxClosing: false,
          driftedByKey: combinedDrifted,
          atomicCommitted: true,
          commitResult: outcome?.result,
        };
      }
      return { abortedForAccountChange: false, auxClosing: false, driftedByKey: combinedDrifted, atomicCommitted: false };
    }

    // Fallback for test mocks without real preload: run parallel Promise.all + G1b full-batch convergence!
    const runMockWave = async (targetItems, phaseName) => {
      let wave = 0;
      Promise.resolve().then(() => {
        if (wave === 0) wave = 1;
      });
      const macroTimer = setTimeout(() => {
        wave += 10;
      }, 0);
      const entries = await Promise.all(
        targetItems.map(async (item) => ({
          item,
          res: await prepareLiveHandoffFromAux(auxId, item, timeoutMs, {
            failClosedWhenUnready: true,
            phase: phaseName,
          }),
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

    const w1 = await runMockWave(eligible.map((e) => e.item), "final-verify");
    if (accountEpoch !== startAccountEpoch) {
      return { abortedForAccountChange: true, auxClosing: false, driftedByKey: preDriftedByKey, atomicCommitted: false };
    }
    if (hostRec?.closing || shuttingDown) {
      return { abortedForAccountChange: false, auxClosing: true, driftedByKey: preDriftedByKey, atomicCommitted: false };
    }
    const resultsByKey = new Map();
    for (const entry of w1.entries) {
      resultsByKey.set(entry.item.itemKey, entry.res);
    }
    let prevEntries = w1.entries;
    let prevMaxWave = w1.maxWave;
    for (let pass = 2; pass <= 3 && prevEntries.length > 1 && prevMaxWave >= 10; pass += 1) {
      const okItems = prevEntries.filter((e) => e.res?.ok === true).map((e) => e.item);
      if (okItems.length <= 1) break;
      const nextW = await runMockWave(okItems, `final-verify-confirm-${pass}`);
      if (accountEpoch !== startAccountEpoch) {
        return { abortedForAccountChange: true, auxClosing: false, driftedByKey: preDriftedByKey, atomicCommitted: false };
      }
      if (hostRec?.closing || shuttingDown) {
        return { abortedForAccountChange: false, auxClosing: true, driftedByKey: preDriftedByKey, atomicCommitted: false };
      }
      const prevByKey = new Map(prevEntries.map((e) => [e.item.itemKey, e.res]));
      for (const entry of nextW.entries) {
        const prevRes = prevByKey.get(entry.item.itemKey);
        const same =
          entry.res?.ok === true &&
          prevRes?.ok === true &&
          arePlainValuesEqual(prevRes?.handoff ?? null, entry.res?.handoff ?? null);
        if (!same) {
          resultsByKey.set(
            entry.item.itemKey,
            entry.res?.ok === false
              ? entry.res
              : {
                  ok: false,
                  blocked: true,
                  reason: "stale_during_reclaim",
                  handoff: entry.res?.handoff || null,
                  userMessage: "提交前多标签联合复核检测到异步写入变化，已安全保留当前窗口。",
                },
          );
        } else {
          resultsByKey.set(entry.item.itemKey, entry.res);
        }
      }
      prevEntries = nextW.entries.map((e) => ({ ...e, res: resultsByKey.get(e.item.itemKey) }));
      prevMaxWave = nextW.maxWave;
    }
    // H5: Strict fail-closed guard — never allow unconverged multi-item async batches to commit!
    if (prevEntries.length > 1 && prevMaxWave >= 10) {
      const stillOk = prevEntries.filter((e) => resultsByKey.get(e.item.itemKey)?.ok === true);
      if (stillOk.length > 1) {
        for (const e of stillOk) {
          resultsByKey.set(e.item.itemKey, {
            ok: false,
            blocked: true,
            reason: "stale_during_reclaim",
            handoff: e.res?.handoff || null,
            userMessage: "提交前多标签联合复核未能同步收敛，已安全保留当前窗口以防丢失改动。",
          });
        }
      }
    }

    const combinedDrifted = new Map(preDriftedByKey);
    const evalDrifted = evaluateFinalVerifyResults(auxId, eligible, resultsByKey, "");
    for (const [k, v] of evalDrifted.entries()) combinedDrifted.set(k, v);
    if (typeof onAtomicCommit === "function") {
      const outcome = onAtomicCommit({ abortedForAccountChange: false, auxClosing: false, driftedByKey: combinedDrifted });
      for (const fn of outcome?.deferDestroyTasks || []) {
        try { fn(); } catch (_e) {}
      }
      return {
        abortedForAccountChange: false,
        auxClosing: false,
        driftedByKey: combinedDrifted,
        atomicCommitted: true,
        commitResult: outcome?.result,
      };
    }
    return { abortedForAccountChange: false, auxClosing: false, driftedByKey: combinedDrifted, atomicCommitted: false };
  }

  function isAuxWindowMutating(auxId) {
    const id = String(auxId || "").trim();
    if (!id || id === MAIN_HOST_ID) return false;
    const rec = hostWindows.get(id);
    return Boolean(rec && (rec.reclaimInFlight || rec.closeCheckInFlight || rec.closing));
  }

  function invalidateMainRendererReady(wcId = null, reason = "main_renderer_reset") {
    if (wcId == null || mainRendererReadyWcId === wcId) {
      mainRendererReadyWcId = null;
    }
    if (wcId == null || mainRendererAckSupportedWcId === wcId) {
      mainRendererAckSupportedWcId = null;
    }
    for (const [deliveryId, waiter] of pendingReclaimAckWaiters.entries()) {
      if (wcId == null || waiter.expectedWcId == null || waiter.expectedWcId === wcId) {
        clearTimeout(waiter.timer);
        pendingReclaimAckWaiters.delete(deliveryId);
        waiter.resolve({ ok: false, reason });
      }
    }
  }

  function markMainRendererReady(mw, { supportsReclaimAck = false } = {}) {
    if (!mw || mw.isDestroyed() || !mw.webContents || mw.webContents.isDestroyed?.()) return;
    const wcId = mainWebContentsKey(mw);
    mainRendererReadyWcId = wcId;
    if (supportsReclaimAck) {
      mainRendererAckSupportedWcId = wcId;
      mainRendererEverRegisteredAck = true;
    }
    for (const waiter of [...mainReadyWaiters]) {
      mainReadyWaiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: true, wcId });
    }
  }

  function isMainFrameDocumentNavigation(detailsOrEvent, _url, isInPlace, isMainFrame) {
    if (detailsOrEvent && typeof detailsOrEvent === "object" && typeof detailsOrEvent.isMainFrame === "boolean") {
      return Boolean(detailsOrEvent.isMainFrame) && !Boolean(detailsOrEvent.isSameDocument);
    }
    if (typeof isMainFrame === "boolean") {
      return isMainFrame && !Boolean(isInPlace);
    }
    return false;
  }

  function mainWebContentsKey(mw) {
    if (!mw || !mw.webContents) return null;
    return mw.webContents.id != null ? mw.webContents.id : mw.webContents;
  }

  function isMainWindowBlankOrDestroyed(mw) {
    if (!mw || mw.isDestroyed() || !mw.webContents || mw.webContents.isDestroyed?.()) return true;
    try {
      if (typeof mw.webContents.getURL === "function") {
        const u = String(mw.webContents.getURL() || "").trim();
        if (!u || u === "about:blank") return true;
      }
    } catch (_e) {}
    return false;
  }

  function isMainRendererReady(mw) {
    // B1: Once this webContents has completed `aux:main-ready` (and no main-frame full navigation,
    // crash, or close has invalidated it), subresource / sub-iframe `isLoading()` MUST NOT mark it unready!
    if (isMainWindowBlankOrDestroyed(mw)) return false;
    const key = mainWebContentsKey(mw);
    return key != null && mainRendererReadyWcId != null && mainRendererReadyWcId === key;
  }

  function isMainWindowUnloaded(mw) {
    if (isMainRendererReady(mw)) return false;
    if (isMainWindowBlankOrDestroyed(mw)) return true;
    try {
      if (typeof mw.webContents.isLoadingMainFrame === "function") {
        if (mw.webContents.isLoadingMainFrame()) return true;
      } else if (typeof mw.webContents.isLoading === "function" && mw.webContents.isLoading()) {
        return true;
      }
    } catch (_e) {}
    return false;
  }

  function waitForMainRendererReady(mw, timeoutMs = 4500) {
    if (!mw || mw.isDestroyed()) {
      return Promise.resolve({ ok: false, reason: "main_window_unavailable" });
    }
    if (isMainRendererReady(mw)) {
      return Promise.resolve({ ok: true, wcId: mainWebContentsKey(mw) });
    }
    const ms =
      Number.isFinite(Number(deps?.mainReadyTimeoutMs)) && Number(deps.mainReadyTimeoutMs) >= 0
        ? Number(deps.mainReadyTimeoutMs)
        : timeoutMs;
    return new Promise((resolve) => {
      const entry = {
        resolve: (res) => {
          clearTimeout(entry.timer);
          mainReadyWaiters.delete(entry);
          resolve(res);
        },
        timer: setTimeout(() => {
          mainReadyWaiters.delete(entry);
          const curMw = getMainWindow();
          if (curMw && isMainRendererReady(curMw)) {
            resolve({ ok: true, wcId: mainWebContentsKey(curMw) });
          } else {
            resolve({ ok: false, reason: "main_window_not_ready" });
          }
        }, ms),
      };
      mainReadyWaiters.add(entry);
    });
  }

  function recordCommittedReclaimDelivery(
    {
      auxWindowId = "",
      reclaimedItems = [],
      reclaimHandoffByKey = null,
      activateInMain = true,
      preferredActiveItemKey = "",
      preferredActiveItemByConv = null,
      reclaimReason = "",
    } = {},
    deliveryIdOverride = "",
  ) {
    const items = Array.isArray(reclaimedItems) ? reclaimedItems : [];
    const handoffs = reclaimHandoffByKey && typeof reclaimHandoffByKey === "object" ? { ...reclaimHandoffByKey } : {};
    if (items.length === 0 && Object.keys(handoffs).length === 0) return "";
    const deliveryId = String(deliveryIdOverride || "").trim() || `reclaim-del-${++reclaimDeliverySeq}-${Date.now()}`;
    pendingMainReclaimDeliveries.set(deliveryId, {
      deliveryId,
      accountEpoch,
      createdAt: Date.now(),
      committed: true,
      auxWindowId: String(auxWindowId || ""),
      reclaimedItems: items.map((it) => ({ ...it })),
      reclaimHandoffByKey: handoffs,
      activateInMain: Boolean(activateInMain),
      preferredActiveItemKey: String(preferredActiveItemKey || ""),
      ...(preferredActiveItemByConv && typeof preferredActiveItemByConv === "object"
        ? { preferredActiveItemByConv: { ...preferredActiveItemByConv } }
        : {}),
      reclaimReason: String(reclaimReason || ""),
    });
    return deliveryId;
  }

  function buildPendingReclaimPayloadForMain() {
    const committed = [];
    const mergedHandoffs = {};
    const mergedItems = [];
    const deliveryIds = [];
    let activateInMain = false;
    let preferredActiveItemKey = "";
    const preferredActiveItemByConv = {};
    let reclaimReason = "";
    for (const rec of pendingMainReclaimDeliveries.values()) {
      if (!rec || !rec.committed || rec.accountEpoch !== accountEpoch) continue;
      committed.push(rec);
      deliveryIds.push(rec.deliveryId);
      if (rec.reclaimHandoffByKey) {
        Object.assign(mergedHandoffs, rec.reclaimHandoffByKey);
      }
      for (const it of rec.reclaimedItems || []) {
        if (it) mergedItems.push(it);
      }
      if (rec.activateInMain) activateInMain = true;
      if (rec.preferredActiveItemKey) preferredActiveItemKey = rec.preferredActiveItemKey;
      if (rec.preferredActiveItemByConv) {
        Object.assign(preferredActiveItemByConv, rec.preferredActiveItemByConv);
      }
      if (rec.reclaimReason) reclaimReason = rec.reclaimReason;
    }
    if (committed.length === 0) return null;
    return {
      pendingReclaimDeliveries: committed,
      pendingReclaimDeliveryIds: deliveryIds,
      ...(Object.keys(mergedHandoffs).length > 0 ? { reclaimHandoffByKey: mergedHandoffs } : {}),
      ...(mergedItems.length > 0 ? { reclaimedItems: mergedItems } : {}),
      activateInMain,
      ...(preferredActiveItemKey ? { preferredActiveItemKey } : {}),
      ...(Object.keys(preferredActiveItemByConv).length > 0 ? { preferredActiveItemByConv } : {}),
      ...(reclaimReason ? { reclaimReason } : {}),
    };
  }

  function abortStagedReclaimDelivery(mw, deliveryId) {
    const id = String(deliveryId || "").trim();
    if (!id) return;
    const waiter = pendingReclaimAckWaiters.get(id);
    if (waiter) {
      clearTimeout(waiter.timer);
      pendingReclaimAckWaiters.delete(id);
    }
    const rec = pendingMainReclaimDeliveries.get(id);
    if (rec && !rec.committed) {
      pendingMainReclaimDeliveries.delete(id);
    }
    if (mw && !mw.isDestroyed() && !mw.webContents?.isDestroyed?.()) {
      try {
        mw.webContents.send("aux:reclaim-handoff-abort", { deliveryId: id });
      } catch (_e) {}
    }
  }

  function stageAndAckReclaimDeliveryToMain(
    mw,
    { auxWindowId = "", items = [], reclaimHandoffByKey = {}, startAccountEpoch = accountEpoch, timeoutMs = 3500 } = {},
  ) {
    if (!mw || mw.isDestroyed() || mw.webContents?.isDestroyed?.()) {
      return Promise.resolve({ ok: false, reason: "main_window_unavailable" });
    }
    if (accountEpoch !== startAccountEpoch) {
      return Promise.resolve({ ok: false, reason: "account_changed_during_reclaim" });
    }
    const deliveryId = `reclaim-del-${++reclaimDeliverySeq}-${Date.now()}`;
    const handoffs = reclaimHandoffByKey && typeof reclaimHandoffByKey === "object" ? { ...reclaimHandoffByKey } : {};
    pendingMainReclaimDeliveries.set(deliveryId, {
      deliveryId,
      accountEpoch: startAccountEpoch,
      createdAt: Date.now(),
      committed: false,
      auxWindowId: String(auxWindowId || ""),
      reclaimedItems: (items || []).map((it) => ({
        itemKey: it.itemKey,
        kind: it.kind,
        itemId: it.itemId,
        ownerConversationId: it.ownerConversationId,
        title: it.title || "",
      })),
      reclaimHandoffByKey: handoffs,
    });
    const ackMs =
      Number.isFinite(Number(deps?.mainReclaimAckTimeoutMs)) && Number(deps.mainReclaimAckTimeoutMs) >= 0
        ? Number(deps.mainReclaimAckTimeoutMs)
        : timeoutMs;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingReclaimAckWaiters.delete(deliveryId);
        abortStagedReclaimDelivery(mw, deliveryId);
        resolve({ ok: false, reason: "main_window_ack_timeout" });
      }, ackMs);
      pendingReclaimAckWaiters.set(deliveryId, {
        expectedWcId: mainWebContentsKey(mw),
        expectedStage: "staged",
        timer,
        resolve: (res) => {
          clearTimeout(timer);
          pendingReclaimAckWaiters.delete(deliveryId);
          resolve(res);
        },
      });
      try {
        mw.webContents.send("aux:reclaim-handoff-stage", {
          deliveryId,
          auxWindowId: String(auxWindowId || ""),
          items: (items || []).map((it) => ({
            itemKey: it.itemKey,
            kind: it.kind,
            itemId: it.itemId,
            ownerConversationId: it.ownerConversationId,
            title: it.title || "",
          })),
          reclaimHandoffByKey: handoffs,
        });
      } catch (_err) {
        clearTimeout(timer);
        pendingReclaimAckWaiters.delete(deliveryId);
        abortStagedReclaimDelivery(mw, deliveryId);
        resolve({ ok: false, reason: "main_window_send_failed" });
      }
    });
  }

  function acknowledgeMainReclaimDelivery(deliveryIds, stage = "committed") {
    const list = Array.isArray(deliveryIds) ? deliveryIds : [deliveryIds];
    let acked = 0;
    for (const raw of list) {
      const id = String(raw || "").trim();
      if (!id) continue;
      const waiter = pendingReclaimAckWaiters.get(id);
      if (waiter) {
        waiter.resolve({ ok: true, deliveryId: id, stage });
        acked += 1;
      }
      const rec = pendingMainReclaimDeliveries.get(id);
      if (rec) {
        if (stage !== "staged" || rec.committed) {
          pendingMainReclaimDeliveries.delete(id);
          acked += 1;
        }
      }
    }
    return acked;
  }

  function sanitizeCocoderDeviceStatus(raw) {
    if (!raw || typeof raw !== "object" || raw.loaded !== true) return null;
    const onlineDeviceIds = Array.isArray(raw.onlineDeviceIds)
      ? Array.from(new Set(raw.onlineDeviceIds.map((x) => String(x || "").trim()).filter(Boolean))).sort()
      : [];
    const onlineSet = new Set(onlineDeviceIds);
    const offlineDeviceIds = Array.isArray(raw.offlineDeviceIds)
      ? Array.from(
          new Set(
            raw.offlineDeviceIds
              .map((x) => String(x || "").trim())
              .filter((id) => id && !onlineSet.has(id)),
          ),
        ).sort()
      : [];
    const updatedAt =
      Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0
        ? Math.floor(Number(raw.updatedAt))
        : Date.now();
    const sig = `on:${onlineDeviceIds.join(",")}|off:${offlineDeviceIds.join(",")}`;
    return {
      loaded: true,
      onlineDeviceIds,
      offlineDeviceIds,
      updatedAt,
      sig,
    };
  }

  function sanitizeSessionContext(raw) {
    if (!raw || typeof raw !== "object") return null;
    const server_base_url = String(raw.server_base_url || raw.serverBaseUrl || "").trim().replace(/\/+$/, "");
    const access_token = String(raw.access_token || raw.accessToken || "").trim();
    const user_id = String(raw.user_id || raw.userId || "").trim();
    const device_id = String(raw.device_id || raw.deviceId || "").trim();
    if (!server_base_url || !access_token || !user_id) return null;
    const nickname = String(raw.nickname || raw.display_name || "").trim();
    const time_zone = String(raw.time_zone || raw.timeZone || "").trim();
    const cocoderDeviceStatus = sanitizeCocoderDeviceStatus(raw.cocoderDeviceStatus);
    const offlineDeviceIds = cocoderDeviceStatus
      ? [...cocoderDeviceStatus.offlineDeviceIds]
      : Array.isArray(raw.offlineDeviceIds)
        ? Array.from(new Set(raw.offlineDeviceIds.map((x) => String(x || "").trim()).filter(Boolean))).sort()
        : [];
    return {
      server_base_url,
      access_token,
      user_id,
      device_id,
      offlineDeviceIds,
      ...(cocoderDeviceStatus ? { cocoderDeviceStatus } : {}),
      ...(nickname ? { nickname } : {}),
      ...(time_zone ? { time_zone } : {}),
    };
  }

  function notifyAuxWindow(auxId, message) {
    const rec = hostWindows.get(String(auxId || "").trim());
    const text = String(message || "").trim();
    if (!rec || !text || !rec.bw || rec.bw.isDestroyed() || rec.bw.webContents?.isDestroyed?.()) return;
    try {
      rec.bw.webContents.send("aux:notify", { message: text });
    } catch (_e) {}
  }

  async function prepareLiveHandoffFromAux(
    sourceAuxId,
    item,
    timeoutMs = 3500,
    { failClosedWhenUnready = false, phase = "initial" } = {},
  ) {
    const auxId = String(sourceAuxId || "").trim();
    const kind = String(item?.kind || "").trim().toLowerCase();
    if (!auxId || auxId === MAIN_HOST_ID || !NON_COBROWSER_KINDS.has(kind)) {
      return { ok: true, handoff: null, exportSeq: 0, exportStartSeq: 0 };
    }
    const srcRec = hostWindows.get(auxId);
    const mustFailClosed =
      failClosedWhenUnready ||
      !srcRec ||
      srcRec.closing ||
      Boolean(srcRec.everReady) ||
      Boolean(srcRec.ready && !srcRec.supportsMultiKindHosts) ||
      Boolean(srcRec.consumedHandoffKeys?.has?.(item?.itemKey)) ||
      liveItemStatus.has(item?.itemKey);
    if (!srcRec || !srcRec.supportsMultiKindHosts || !srcRec.ready || srcRec.closing || !srcRec.bw || srcRec.bw.isDestroyed()) {
      if (mustFailClosed) {
        const isNotReady = Boolean(srcRec && !srcRec.ready && !srcRec.closing);
        return {
          ok: false,
          blocked: true,
          reason: isNotReady ? "aux_window_not_ready" : "aux_live_export_unavailable",
          userMessage: isNotReady
            ? "辅助窗口尚未加载完成，暂无法校验未保存编辑状态，已安全保留标签页，请稍后重试。"
            : "当前窗口暂不支持实时校验该类型页面的编辑状态，已安全保留标签页以防丢失改动。",
        };
      }
      return { ok: true, handoff: null, exportSeq: 0, exportStartSeq: 0 };
    }
    const exported = await requestAuxWindowRelay(
      auxId,
      "aux:export-item-handoff",
      {
        itemKey: item.itemKey,
        kind,
        itemId: item.itemId,
        ownerConversationId: item.ownerConversationId,
        phase: String(phase || "initial"),
      },
      timeoutMs,
    );
    if (!exported || exported.ok !== true || exported.blocked === true) {
      const msg =
        String(exported?.userMessage || "").trim() ||
        "未能安全导出当前页面的实时编辑状态（可能正在编辑、有未关闭弹窗或响应超时），已阻止操作以保护内容。";
      return {
        ok: false,
        blocked: true,
        reason: String(exported?.reason || "export_handoff_failed"),
        userMessage: msg,
      };
    }
    return {
      ok: true,
      handoff: exported.handoff && typeof exported.handoff === "object" ? exported.handoff : null,
      exportSeq: Number.isFinite(Number(exported.exportSeq)) && Number(exported.exportSeq) > 0 ? Math.floor(Number(exported.exportSeq)) : 0,
      exportStartSeq: Number.isFinite(Number(exported.exportStartSeq)) && Number(exported.exportStartSeq) >= 0 ? Math.floor(Number(exported.exportStartSeq)) : 0,
      preloadInstanceId: String(exported.preloadInstanceId || "").trim(),
    };
  }

  function broadcastSessionContextToAux() {
    for (const rec of hostWindows.values()) {
      if (!rec.bw || rec.bw.isDestroyed() || !rec.ready) continue;
      try {
        rec.bw.webContents.send("aux:session-context", currentSessionContext ? { ...currentSessionContext } : null);
      } catch (_e) {}
    }
  }

  // Account-global authoritative CoCoder executor device status snapshot (NEVER conversation-local).
  // Protected by monotonic `updatedAt` against async out-of-order reports, and wiped on logout or account switch.
  let currentCocoderDeviceStatus = null;
  let lastDeviceStatusAccountSig = "";

  function updateSessionContext(patch) {
    if (patch === null) {
      currentCocoderDeviceStatus = null;
      lastDeviceStatusAccountSig = "";
      currentSessionContext = null;
      broadcastSessionContextToAux();
      return;
    }
    const p = patch && typeof patch === "object" ? { ...patch } : {};
    const nextUserId = String(p.user_id || p.userId || currentSessionContext?.user_id || "").trim();
    const nextServerBase = String(
      p.server_base_url || p.serverBaseUrl || currentSessionContext?.server_base_url || "",
    )
      .trim()
      .replace(/\/+$/, "")
      .toLowerCase();
    const nextAccountSig = nextUserId && nextServerBase ? `${nextUserId}@${nextServerBase}` : "";

    if (lastDeviceStatusAccountSig && nextAccountSig && nextAccountSig !== lastDeviceStatusAccountSig) {
      currentCocoderDeviceStatus = null;
      lastDeviceStatusAccountSig = nextAccountSig;
    } else if (!lastDeviceStatusAccountSig && nextAccountSig) {
      lastDeviceStatusAccountSig = nextAccountSig;
    }

    if (Object.prototype.hasOwnProperty.call(p, "cocoderDeviceStatus")) {
      const incoming = sanitizeCocoderDeviceStatus(p.cocoderDeviceStatus);
      delete p.cocoderDeviceStatus;
      if (incoming && nextAccountSig) {
        const prevTs = Number(currentCocoderDeviceStatus?.updatedAt || 0);
        if (incoming.updatedAt >= prevTs) {
          currentCocoderDeviceStatus = incoming;
        }
      }
    }
    delete p.deviceOfflinePatch;
    delete p.offlineDeviceIds;

    const merged = { ...(currentSessionContext || {}), ...p };
    if (currentCocoderDeviceStatus) {
      merged.cocoderDeviceStatus = currentCocoderDeviceStatus;
      merged.offlineDeviceIds = [...currentCocoderDeviceStatus.offlineDeviceIds];
    } else {
      delete merged.cocoderDeviceStatus;
      merged.offlineDeviceIds = [];
    }
    const next = sanitizeSessionContext(merged);
    if (!next) return;
    const prevJson = currentSessionContext ? JSON.stringify(currentSessionContext) : "";
    const nextJson = JSON.stringify(next);
    if (prevJson === nextJson) return;
    currentSessionContext = next;
    broadcastSessionContextToAux();
  }

  function storeHandoffSnapshot(itemKey, { kind, itemId, ownerConversationId, data } = {}) {
    const key = String(itemKey || "").trim();
    if (!key || !data || typeof data !== "object") return;
    handoffSnapshots.set(key, {
      kind: String(kind || ""),
      itemId: String(itemId || ""),
      ownerConversationId: String(ownerConversationId || ""),
      data,
      createdAt: Date.now(),
    });
  }

  function consumeHandoffSnapshot(itemKey) {
    const key = String(itemKey || "").trim();
    const entry = handoffSnapshots.get(key);
    if (!entry) return null;
    handoffSnapshots.delete(key);
    if (Date.now() - entry.createdAt > HANDOFF_TTL_MS) return null;
    return entry.data;
  }

  function clearVolatileRuntimeState() {
    handoffSnapshots.clear();
    liveItemStatus.clear();
    liveItemStatusEpoch.clear();
    for (const set of activeReclaimTrackers.values()) {
      for (const tracker of set) {
        tracker.tainted = true;
        if (!tracker.taintReason) tracker.taintReason = "account_changed_during_reclaim";
      }
    }
    ++liveStatusEpochSeq;
    // B5: Collect all staged deliveryIds before clearing so main renderer wipes its stagedReclaimDeliveries map!
    const abortedIds = new Set();
    for (const [deliveryId, rec] of pendingMainReclaimDeliveries.entries()) {
      if (rec && !rec.committed) abortedIds.add(deliveryId);
    }
    pendingMainReclaimDeliveries.clear();
    for (const [deliveryId, waiter] of pendingReclaimAckWaiters.entries()) {
      abortedIds.add(deliveryId);
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, reason: "cleared", deliveryId });
      pendingReclaimAckWaiters.delete(deliveryId);
    }
    const mw = getMainWindow();
    if (mw && !mw.isDestroyed() && !mw.webContents?.isDestroyed?.()) {
      for (const deliveryId of abortedIds) {
        try {
          mw.webContents.send("aux:reclaim-handoff-abort", { deliveryId, reason: "cleared" });
        } catch (_e) {}
      }
      try {
        mw.webContents.send("aux:reclaim-handoff-abort", { clearAll: true, reason: "cleared" });
      } catch (_e) {}
    }
    for (const [reqId, entry] of pendingAuxRelays.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, blocked: true, reason: "cleared" });
      pendingAuxRelays.delete(reqId);
    }
  }

  function requestAuxWindowRelay(auxId, channel, payload, timeoutMs = 4000, { onSyncResult = null } = {}) {
    const rec = hostWindows.get(String(auxId || "").trim());
    if (
      !rec ||
      rec.closing ||
      !rec.ready ||
      !rec.supportsMultiKindHosts ||
      !rec.bw ||
      rec.bw.isDestroyed() ||
      rec.bw.webContents?.isDestroyed?.()
    ) {
      return Promise.resolve({ ok: false, blocked: true, reason: "unsupported_close_kind" });
    }
    const reqId = `aux-win-rpc-${++relayRpcSeq}-${Date.now()}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingAuxRelays.delete(reqId);
        resolve({ ok: false, blocked: true, reason: "aux_relay_timeout" });
      }, timeoutMs);
      pendingAuxRelays.set(reqId, {
        auxId,
        resolve,
        timer,
        onSyncResult: typeof onSyncResult === "function" ? onSyncResult : null,
      });
      try {
        rec.bw.webContents.send(channel, { reqId, ...(payload || {}) });
      } catch (_e) {
        clearTimeout(timer);
        pendingAuxRelays.delete(reqId);
        resolve({ ok: false, blocked: true, reason: "aux_send_failed" });
      }
    });
  }

  function settleAuxWindowRelay(auxId, reqId, result) {
    const key = String(reqId || "");
    const entry = pendingAuxRelays.get(key);
    if (!entry || entry.auxId !== auxId) {
      return { settled: false, returnValue: { ok: false, committed: false } };
    }
    pendingAuxRelays.delete(key);
    clearTimeout(entry.timer);
    const normalized = result && typeof result === "object" ? result : { ok: false, blocked: true, reason: "invalid_reply" };
    if (typeof entry.onSyncResult === "function") {
      let syncResp;
      try {
        syncResp = entry.onSyncResult(normalized);
      } catch (_err) {
        entry.resolve({ ok: false, blocked: true, reason: "atomic_commit_error" });
        return { settled: true, returnValue: { ok: false, committed: false, terminalDestroy: false } };
      }
      const tasks = Array.isArray(syncResp?.deferDestroyTasks) ? syncResp.deferDestroyTasks : [];
      if (tasks.length > 0) {
        setImmediate(() => {
          for (const fn of tasks) {
            try { fn(); } catch (_e) {}
          }
          entry.resolve(syncResp.finalResolution);
        });
      } else {
        entry.resolve(syncResp.finalResolution);
      }
      return {
        settled: true,
        returnValue: syncResp?.returnValue || { ok: true, committed: false, terminalDestroy: false },
      };
    }
    entry.resolve(normalized);
    return { settled: true, returnValue: { ok: true } };
  }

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

  function expectedPackagedLightAuxPathname() {
    if (!deps?.appRoot) return "";
    try {
      return new URL(pathToFileURL(path.join(deps.appRoot, "dist", AUX_LIGHT_HTML_FILENAME)).href).pathname;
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
      // 1a. Packaged dedicated lightweight aux entry (`dist/aux-workspace.html`)
      const distLightPath = expectedPackagedLightAuxPathname();
      if (distLightPath && parsed.protocol === "file:" && parsed.pathname === distLightPath) {
        return true;
      }
      // 1b. Packaged / built legacy React app entry (`dist/index.html#/aux-workspace`)
      const distPath = expectedPackagedIndexPathname();
      if (distPath && parsed.protocol === "file:" && parsed.pathname === distPath && isAuxRouteHash(parsed.hash)) {
        return true;
      }
      // 2. Development webpack-dev-server entries (`http://localhost:4000/aux-workspace.html` or `/...#/aux-workspace`)
      const isPackaged = Boolean(deps?.app?.isPackaged);
      const devOrigin = String(deps?.devServerOrigin || DEFAULT_DEV_SERVER_ORIGIN);
      if (!isPackaged && parsed.origin === devOrigin) {
        if (parsed.pathname === `/${AUX_LIGHT_HTML_FILENAME}`) return true;
        if (parsed.pathname === "/" && isAuxRouteHash(parsed.hash)) return true;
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
    const wcKey = mainWebContentsKey(mw);
    mw.on("close", () => cancelIfMainDrag("main-closed"));
    mw.on("closed", () => invalidateMainRendererReady(wcKey, "main-closed"));
    try {
      // B1: Only invalidate main renderer readiness on genuine main-frame full document navigation/reload,
      // NEVER on child <iframe> or subresource loads (`did-start-loading` fires for iframes in Electron!).
      mw.webContents?.on?.("did-start-navigation", (detailsOrEv, url, isInPlace, isMainFrame) => {
        if (isMainFrameDocumentNavigation(detailsOrEv, url, isInPlace, isMainFrame)) {
          invalidateMainRendererReady(wcKey, "main-reloading");
        }
      });
      mw.webContents?.on?.("render-process-gone", () => invalidateMainRendererReady(wcKey, "main-renderer-gone"));
      mw.webContents?.on?.("destroyed", () => invalidateMainRendererReady(wcKey, "main-wc-destroyed"));
    } catch (_e) {}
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

  function isSpareWindow(bw) {
    return Boolean(bw && spareAux && spareAux.bw === bw && !bw.isDestroyed?.());
  }

  function isSpareCaller(event) {
    if (!spareAux || !spareAux.bw || spareAux.bw.isDestroyed()) return false;
    if (!event || !event.sender || event.sender.isDestroyed?.()) return false;
    if (event.senderFrame !== event.sender.mainFrame) return false;
    if (event.sender !== spareAux.bw.webContents) return false;
    let url = "";
    try { url = event.sender.getURL(); } catch (_e) {}
    return isAuxShellUrl(url);
  }

  function isSpareAuxEnabled() {
    if (shuttingDown || systemLocked || systemSuspended) return false;
    if (!deps?.BrowserWindow || !deps?.appRoot) return false;
    if (deps?.enableSpareAuxPrewarm === false) return false;
    if (deps?.enableSpareAuxPrewarm !== true && !ipcRegistered) return false;
    if (deps?.useStaticAuxShell === true && deps?.enableSpareAuxPrewarm !== true) return false;
    return true;
  }

  function clearSpareAuxWarmTimer() {
    if (spareAuxWarmTimer) {
      clearTimeout(spareAuxWarmTimer);
      spareAuxWarmTimer = null;
    }
  }

  function destroySpareAuxWindow(_reason = "destroy") {
    clearSpareAuxWarmTimer();
    const sp = spareAux;
    if (!sp) return;
    spareAux = null;
    try { sp.detachStandbyListeners?.(); } catch (_e) {}
    if (sp.bw && !sp.bw.isDestroyed()) {
      try { sp.bw.destroy(); } catch (_e) {}
    }
  }

  function sendSparePreloadKind(sp, kind) {
    const k = String(kind || "").trim().toLowerCase();
    if (!sp || !NON_COBROWSER_KINDS.has(k) || sp.preloadedMultiKind) return;
    if (!sp.bw || sp.bw.isDestroyed()) return;
    if (sp.ready) {
      sp.preloadedMultiKind = true;
      sp.pendingPreloadKind = "";
      try { sp.bw.webContents.send("aux:preload-kind", { kind: k }); } catch (_e) {}
    } else {
      sp.pendingPreloadKind = k;
    }
  }

  function loadAuxShellIntoWindow(bw, queryObj, fatalRef) {
    const { appRoot } = deps;
    const distLightPath = path.join(appRoot, "dist", AUX_LIGHT_HTML_FILENAME);
    const distIndexPath = path.join(appRoot, "dist", "index.html");
    const staticHtmlPath = path.join(appRoot, "bridge", "aux-workspace-window.html");

    if (deps?.useStaticAuxShell === true) {
      bw.webContents.on("did-fail-load", (_ev, errorCode, _desc, _validatedUrl, isMainFrame) => {
        if (!isMainFrame || errorCode === -3 || bw.isDestroyed()) return;
        fatalRef.onFail?.("aux-static-shell-load-failed");
      });
      void bw.loadFile(staticHtmlPath, { query: queryObj });
      return;
    }

    if (deps?.app?.isPackaged) {
      const hasLightDist = fs.existsSync(distLightPath);
      let fellBackToLegacyDist = false;
      bw.webContents.on("did-fail-load", (_ev, errorCode, _desc, _validatedUrl, isMainFrame) => {
        if (!isMainFrame || errorCode === -3 || bw.isDestroyed()) return;
        if (hasLightDist && !fellBackToLegacyDist && fs.existsSync(distIndexPath)) {
          fellBackToLegacyDist = true;
          void bw.loadFile(distIndexPath, { hash: `/${AUX_ROUTE_HASH}`, query: queryObj });
          return;
        }
        fatalRef.onFail?.("aux-packaged-shell-load-failed");
      });
      if (hasLightDist) {
        void bw.loadFile(distLightPath, { query: queryObj });
      } else {
        void bw.loadFile(distIndexPath, { hash: `/${AUX_ROUTE_HASH}`, query: queryObj });
      }
      return;
    }

    const devOrigin = String(deps?.devServerOrigin || DEFAULT_DEV_SERVER_ORIGIN);
    const qs = new URLSearchParams(queryObj).toString();
    const devLightUrl = `${devOrigin}/${AUX_LIGHT_HTML_FILENAME}?${qs}`;
    const devLegacyUrl = `${devOrigin}/?${qs}#/${AUX_ROUTE_HASH}`;
    const tryLightFirst = !devLightAuxUnsupportedOrigins.has(devOrigin);
    let fellBackToLegacyDev = !tryLightFirst;
    let fellBackToFile = false;

    const fallbackToLocalFile = () => {
      if (fellBackToFile || bw.isDestroyed()) return false;
      fellBackToFile = true;
      if (fs.existsSync(distLightPath)) {
        void bw.loadFile(distLightPath, { query: queryObj });
      } else if (fs.existsSync(distIndexPath)) {
        void bw.loadFile(distIndexPath, { hash: `/${AUX_ROUTE_HASH}`, query: queryObj });
      } else {
        void bw.loadFile(staticHtmlPath, { query: queryObj });
      }
      return true;
    };

    // If an older dev server or test HTTP server returns 404 for `/aux-workspace.html`,
    // transparently fall back to `/?...#/aux-workspace` and remember for this origin.
    bw.webContents.on("did-navigate", (_ev, navUrl, httpResponseCode) => {
      if (bw.isDestroyed() || fellBackToLegacyDev || fellBackToFile) return;
      if (Number(httpResponseCode) >= 400 && String(navUrl || "").startsWith(`${devOrigin}/${AUX_LIGHT_HTML_FILENAME}`)) {
        devLightAuxUnsupportedOrigins.add(devOrigin);
        fellBackToLegacyDev = true;
        void bw.loadURL(devLegacyUrl);
      }
    });

    bw.webContents.on("did-fail-load", (_ev, errorCode, _desc, validatedUrl, isMainFrame) => {
      if (!isMainFrame || bw.isDestroyed() || errorCode === -3) return;
      if (!fellBackToFile && String(validatedUrl || "").startsWith(devOrigin)) {
        fallbackToLocalFile();
        return;
      }
      fatalRef.onFail?.("aux-shell-load-failed");
    });

    void bw.loadURL(tryLightFirst ? devLightUrl : devLegacyUrl);
  }

  function ensureSpareAuxWindow({ initialBounds = null, preloadKind = "", reason = "" } = {}) {
    if (!isSpareAuxEnabled()) return null;
    if (spareAux && spareAux.bw && !spareAux.bw.isDestroyed() && spareAux.loadState !== "failed") {
      if (preloadKind) sendSparePreloadKind(spareAux, preloadKind);
      return spareAux;
    }
    if (spareAux) destroySpareAuxWindow("replace-stale");

    const { BrowserWindow, screen, appRoot, getSelectedIconPath, effectiveAppearanceIsDark } = deps;
    const isDark = typeof effectiveAppearanceIsDark === "function" ? Boolean(effectiveAppearanceIsDark()) : false;
    const normInit = normalizeRect(initialBounds);
    const bounds = clampWindowBoundsToDisplay(
      screen,
      normInit || { width: DEFAULT_AUX_WIDTH, height: DEFAULT_AUX_HEIGHT },
    );
    const iconPath = typeof getSelectedIconPath === "function" ? getSelectedIconPath() : "";
    const themeName = isDark ? "dark" : "light";

    let bw;
    try {
      bw = new BrowserWindow({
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
              trafficLightPosition: { x: 14, y: 15 },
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
    } catch (_e) {
      return null;
    }

    if (
      !bw ||
      !bw.webContents ||
      typeof bw.once !== "function" ||
      typeof bw.webContents.setWindowOpenHandler !== "function"
    ) {
      try { bw?.destroy?.(); } catch (_e) {}
      return null;
    }

    try {
      if (typeof bw.setOpacity === "function") bw.setOpacity(0);
    } catch (_e) {}

    // Identical hard security boundary as active aux windows.
    try { deps?.registerMotionWebContents?.(bw.webContents); } catch (_e) {}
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

    const fatalRef = {
      onFail: () => {
        if (spareAux && spareAux.bw === bw) {
          spareAux.loadState = "failed";
          destroySpareAuxWindow("spare-load-failed");
        }
      },
    };

    const sp = {
      bw,
      ready: false,
      readyToShow: false,
      supportsViewportStill: false,
      supportsMultiKindHosts: false,
      preloadedMultiKind: false,
      pendingPreloadKind: NON_COBROWSER_KINDS.has(String(preloadKind || "").toLowerCase())
        ? String(preloadKind).toLowerCase()
        : "",
      theme: themeName,
      loadState: "loading",
      reason,
      createdAt: Date.now(),
      fatalRef,
      detachStandbyListeners: null,
    };

    const onReadyToShow = () => {
      sp.readyToShow = true;
    };
    const onCrash = () => {
      if (spareAux === sp) {
        sp.loadState = "failed";
        destroySpareAuxWindow("spare-renderer-gone");
      }
    };
    const onClosed = () => {
      if (spareAux === sp) {
        spareAux = null;
      }
    };
    bw.once("ready-to-show", onReadyToShow);
    bw.webContents.on("render-process-gone", onCrash);
    bw.on("closed", onClosed);
    sp.detachStandbyListeners = () => {
      try { bw.removeListener?.("ready-to-show", onReadyToShow); } catch (_e) {}
      try { bw.webContents?.removeListener?.("render-process-gone", onCrash); } catch (_e) {}
      try { bw.removeListener?.("closed", onClosed); } catch (_e) {}
    };

    spareAux = sp;
    // Strictly sensitive-data-free standby query: NO auxId, NO user/session/tab payload!
    loadAuxShellIntoWindow(
      bw,
      { standby: "1", platform: process.platform, theme: themeName },
      fatalRef,
    );
    return sp;
  }

  function scheduleSpareAuxWarm(reason = "idle", delayMs = SPARE_WARM_IDLE_DELAY_MS) {
    if (!isSpareAuxEnabled()) return;
    if (spareAux && spareAux.bw && !spareAux.bw.isDestroyed() && spareAux.loadState !== "failed") return;
    clearSpareAuxWarmTimer();
    const wait = Number.isFinite(Number(deps?.spareAuxWarmDelayMs))
      ? Math.max(0, Math.round(Number(deps.spareAuxWarmDelayMs)))
      : Math.max(0, Math.round(Number(delayMs) || 0));
    spareAuxWarmTimer = setTimeout(() => {
      spareAuxWarmTimer = null;
      if (!isSpareAuxEnabled() || activePtrDrag) return;
      if (spareAux && spareAux.bw && !spareAux.bw.isDestroyed() && spareAux.loadState !== "failed") return;
      ensureSpareAuxWindow({ reason });
    }, wait);
    if (spareAuxWarmTimer.unref) spareAuxWarmTimer.unref();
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
      registerMotionWebContents: deps.registerMotionWebContents,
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

  function clearHandoffTimers(rec) {
    const h = rec?.handoff;
    if (!h) return;
    if (h.warmupTimer) {
      clearTimeout(h.warmupTimer);
      h.warmupTimer = null;
    }
    if (h.watchdogTimer) {
      clearTimeout(h.watchdogTimer);
      h.watchdogTimer = null;
    }
    if (Array.isArray(h.opacityTimers)) {
      for (const t of h.opacityTimers) {
        try { clearTimeout(t); } catch (_e) {}
      }
      h.opacityTimers = [];
    }
  }

  function clearPreviewForHandoff(auxId, dragId = "") {
    if (previewHandoffAuxId && (!auxId || previewHandoffAuxId === auxId)) {
      const expectedId = dragId || previewHandoffDragId;
      previewHandoffAuxId = "";
      previewHandoffDragId = "";
      try { dragPreview?.hide({ clearImage: true, expectedDragId: expectedId }); } catch (_e) {}
    }
  }

  function animateWindowOpacity(rec, { fromOpacity = PREVIEW_OPACITY, toOpacity = 1, reducedMotion = false, onComplete = null } = {}) {
    if (!rec || !rec.bw || rec.bw.isDestroyed() || rec.closing) {
      if (typeof onComplete === "function") onComplete();
      return;
    }
    if (Array.isArray(rec._opacityTimers)) {
      for (const t of rec._opacityTimers) {
        try { clearTimeout(t); } catch (_e) {}
      }
      rec._opacityTimers = [];
    }
    const bw = rec.bw;
    const durationMs = Number.isFinite(Number(deps?.handoffOpacityDurationMs))
      ? Number(deps.handoffOpacityDurationMs)
      : HANDOFF_OPACITY_DURATION_MS;
    const steps = computeHandoffOpacitySteps({
      fromOpacity,
      toOpacity,
      durationMs,
      reducedMotion,
    });
    const first = steps[0];
    if (first && typeof bw.setOpacity === "function") {
      try { bw.setOpacity(first.opacity); } catch (_e) {}
    }
    if (steps.length <= 1) {
      if (typeof onComplete === "function") onComplete();
      return;
    }
    rec._opacityTimers = [];
    for (let i = 1; i < steps.length; i += 1) {
      const step = steps[i];
      const isLast = i === steps.length - 1;
      const timer = setTimeout(() => {
        if (!rec || rec.closing || !rec.bw || rec.bw.isDestroyed()) return;
        if (typeof rec.bw.setOpacity === "function") {
          try { rec.bw.setOpacity(step.opacity); } catch (_e) {}
        }
        if (isLast) {
          rec._opacityTimers = [];
          if (typeof onComplete === "function") onComplete();
        }
      }, step.delayMs);
      if (timer.unref) timer.unref();
      rec._opacityTimers.push(timer);
      if (rec.handoff && Array.isArray(rec.handoff.opacityTimers)) {
        rec.handoff.opacityTimers.push(timer);
      }
    }
  }

  function applyExactBoundsIfDrifted(bw, targetBounds) {
    if (!bw || bw.isDestroyed() || !targetBounds || typeof bw.setBounds !== "function") return;
    let needsSet = true;
    try {
      if (typeof bw.getBounds === "function") {
        const cur = bw.getBounds();
        if (
          cur &&
          Math.abs(cur.x - targetBounds.x) <= 1 &&
          Math.abs(cur.y - targetBounds.y) <= 1 &&
          Math.abs(cur.width - targetBounds.width) <= 1 &&
          Math.abs(cur.height - targetBounds.height) <= 1
        ) {
          needsSet = false;
        }
      }
    } catch (_e) {}
    if (needsSet) {
      try { bw.setBounds(targetBounds); } catch (_e) {}
    }
  }

  function commitHandoffReveal(auxId, { forced = false } = {}) {
    const rec = hostWindows.get(auxId);
    const h = rec?.handoff;
    if (!rec || !h || h.stage === "animating" || h.stage === "done" || h.stage === "aborted") {
      clearPreviewForHandoff(auxId);
      return;
    }
    if (rec.closing || !rec.bw || rec.bw.isDestroyed()) {
      clearHandoffTimers(rec);
      h.stage = "aborted";
      rec.handoff = null;
      clearPreviewForHandoff(auxId, h.dragId);
      return;
    }

    clearHandoffTimers(rec);
    h.stage = "animating";
    const bw = rec.bw;
    const reduced = Boolean(h.reducedMotion || forced);

    // Ensure official window is shown & aligned at exact handoff bounds before preview clears.
    if (!rec.visible) {
      try {
        if (typeof bw.setOpacity === "function") bw.setOpacity(reduced ? 1 : h.fromOpacity);
      } catch (_e) {}
      applyExactBoundsIfDrifted(bw, h.targetBounds);
      try {
        if (rec.activateOnReady) {
          bw.show();
        } else {
          bw.showInactive();
        }
      } catch (_e) {}
      applyExactBoundsIfDrifted(bw, h.targetBounds);
      rec.visible = true;
      deps?.browserView?.applyBounds?.();
    } else {
      applyExactBoundsIfDrifted(bw, h.targetBounds);
    }

    // Step 1: Set official window to exact starting opacity (0.84 or 1.0 under reduced-motion)
    // BEFORE hiding the preview window so there is ZERO empty/invisible frame between them!
    animateWindowOpacity(rec, {
      fromOpacity: reduced ? 1 : h.fromOpacity,
      toOpacity: 1,
      reducedMotion: reduced,
      onComplete: () => {
        if (rec.handoff === h) {
          h.stage = "done";
          rec.handoff = null;
          sendAuxSnapshot(auxId);
          scheduleSpareAuxWarm("handoff-replenish", SPARE_REPLENISH_DELAY_MS);
        }
      },
    });

    // Step 2: Immediately clear & hide the click-through preview window (privacy-safe wipe).
    clearPreviewForHandoff(auxId, h.dragId);

    // Step 3: Focus official aux window in-place (without jumping bounds).
    if (rec.activateOnReady) {
      try { bw.focus?.(); } catch (_e) {}
    }

    // Step 4: Trigger horizontal tab settle slide inside aux window's tab row.
    if (rec.ready && bw.webContents && !bw.webContents.isDestroyed?.()) {
      try {
        bw.webContents.send("aux:handoff-play", {
          dragId: h.dragId,
          itemKey: h.itemKey,
          reducedMotion: reduced,
          durationMs: HANDOFF_TAB_SLIDE_DURATION_MS,
        });
      } catch (_e) {}
    }
    deps?.browserView?.applyBounds?.();
  }

  function maybeAdvanceHandoff(auxId) {
    const rec = hostWindows.get(auxId);
    const h = rec?.handoff;
    if (!rec || !h || h.stage !== "loading" || rec.closing || !rec.bw || rec.bw.isDestroyed()) return;

    // Visual readiness gate: CoBrowser waits for non-empty viewportBounds + shellReady;
    // React-hosted kinds (cocoder / cowriter / coplanner) render inside the shell DOM so
    // shellReady alone is sufficient without waiting for viewportBounds.
    const needsViewportBounds = !h.kind || h.kind === "cobrowser";
    if (!h.shellReady || (needsViewportBounds && !rec.viewportBounds)) return;

    h.stage = "warming";
    const bw = rec.bw;
    try {
      if (typeof bw.setOpacity === "function") bw.setOpacity(HANDOFF_WARMUP_OPACITY);
    } catch (_e) {}
    applyExactBoundsIfDrifted(bw, h.targetBounds);
    try {
      if (typeof bw.showInactive === "function") {
        bw.showInactive();
      } else {
        bw.show();
      }
    } catch (_e) {}
    applyExactBoundsIfDrifted(bw, h.targetBounds);
    rec.visible = true;

    // Reparent the LIVE WebContentsView into this aux window NOW while still imperceptible
    // underneath the always-on-top preview window (same WebContents id, zero reload!).
    deps?.browserView?.applyBounds?.();

    const settleMs = Number.isFinite(Number(deps?.handoffRevealSettleMs))
      ? Math.max(0, Math.round(Number(deps.handoffRevealSettleMs)))
      : HANDOFF_REVEAL_SETTLE_MS;
    if (settleMs <= 0) {
      commitHandoffReveal(auxId);
      return;
    }
    h.warmupTimer = setTimeout(() => {
      if (rec.handoff === h) h.warmupTimer = null;
      commitHandoffReveal(auxId);
    }, settleMs);
    if (h.warmupTimer.unref) h.warmupTimer.unref();
  }

  function abortHandoffWithRollback(auxId, reason = "handoff-failed") {
    const rec = hostWindows.get(auxId);
    const h = rec?.handoff;
    if (!rec || !h || h.stage === "done" || h.stage === "aborted") {
      clearPreviewForHandoff(auxId);
      return false;
    }
    clearHandoffTimers(rec);
    h.stage = "aborted";
    rec.handoff = null;
    clearPreviewForHandoff(auxId, h.dragId);

    // Safe atomic rollback: restore the live WebContentsView back to its prior host
    // (previous aux window if still alive, otherwise main window) without destroying it!
    const prev = h.prevPlacement;
    if (rec.bw && !rec.bw.isDestroyed()) {
      detachAllChildViewsFrom(rec.bw);
    }
    let rolledBackToPrevAux = false;
    if (
      prev &&
      prev.hostWindowId &&
      prev.hostWindowId !== MAIN_HOST_ID &&
      prev.hostWindowId !== auxId &&
      hostWindows.has(prev.hostWindowId)
    ) {
      try {
        const placedBack = state.placeItemInAux({
          kind: prev.kind,
          itemId: prev.itemId,
          ownerConversationId: prev.ownerConversationId,
          targetAuxWindowId: prev.hostWindowId,
          title: prev.title,
          url: prev.url,
          meta: prev.meta,
          canLosslessTransfer: true,
          activateInAux: true,
        });
        rolledBackToPrevAux = Boolean(placedBack?.ok);
      } catch (_e) {}
    }
    if (!rolledBackToPrevAux) {
      reclaimWholeAuxSafely(auxId, reason);
    } else {
      destroyAuxBrowserWindow(auxId);
      deps?.browserView?.applyBounds?.();
      broadcastAllAuxSnapshots();
      broadcastGlobalStateToMain();
    }
    return true;
  }

  function finalizeAllActiveHandoffsImmediate(reason = "interrupted") {
    for (const [auxId, rec] of hostWindows.entries()) {
      if (!rec) continue;
      if (Array.isArray(rec._opacityTimers) && rec._opacityTimers.length > 0) {
        for (const t of rec._opacityTimers) {
          try { clearTimeout(t); } catch (_e) {}
        }
        rec._opacityTimers = [];
        if (rec.bw && !rec.bw.isDestroyed() && typeof rec.bw.setOpacity === "function") {
          try { rec.bw.setOpacity(1); } catch (_e) {}
        }
      }
      if (!rec.handoff) continue;
      const h = rec.handoff;
      clearHandoffTimers(rec);
      h.stage = "done";
      rec.handoff = null;
      if (!rec.closing && rec.bw && !rec.bw.isDestroyed()) {
        if (typeof rec.bw.setOpacity === "function") {
          try { rec.bw.setOpacity(1); } catch (_e) {}
        }
        if (!rec.visible && (h.windowReadyToShow || rec.ready)) {
          rec.visible = true;
          try {
            if (rec.activateOnReady) rec.bw.show();
            else rec.bw.showInactive();
          } catch (_e) {}
          deps?.browserView?.applyBounds?.();
        }
        if (rec.ready && rec.bw.webContents && !rec.bw.webContents.isDestroyed?.()) {
          try {
            rec.bw.webContents.send("aux:handoff-play", {
              dragId: h.dragId,
              itemKey: h.itemKey,
              reducedMotion: true,
              durationMs: 0,
              reason,
            });
          } catch (_e) {}
        }
        sendAuxSnapshot(auxId);
      }
    }
    previewHandoffAuxId = "";
    previewHandoffDragId = "";
  }

  function cancelAllDragsForSystemEvent(reason = "system-interrupt") {
    finalizeAllActiveHandoffsImmediate(reason);
    if (activePtrDrag) {
      cancelPointerDrag(activePtrDrag.dragId, reason);
    } else {
      previewHandoffAuxId = "";
      previewHandoffDragId = "";
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      clearAllPtrDragFeedback();
    }
    // Physically destroy the transient preview BrowserWindow AND any pre-warmed spare aux
    // window on account switch / logout / lock-screen / suspend so no prior-account DOM,
    // module cache, or GPU compositor backing surface can survive across security boundaries.
    try { dragPreview?.destroy?.(); } catch (_e) {}
    destroySpareAuxWindow(`system:${reason}`);
    const legacyDrag = state.getDragSession();
    if (legacyDrag && state.clearDragSession(legacyDrag.dragId)) {
      broadcastDragState();
    }
  }

  function handleAccountScopeChanged({ authenticated = false, reason = "account-change", incomingAccountKey = "" } = {}) {
    accountEpoch += 1;
    cancelAllDragsForSystemEvent(`account:${reason}`);
    mainChatSurface = null;
    updateSessionContext(null);
    clearVolatileRuntimeState();
    // B-3: Clear prior account's main-window conversation tab order UNLESS the incoming
    // account's renderer already published its own order ahead of async `env.identify`!
    state.clearMainConversationOrderForAccountTransition(authenticated ? incomingAccountKey : "");
    // Flush & freeze outgoing scope before reclaiming old-account aux windows so
    // logout/account-switch never deletes the old user's isolated bucket and never leaks to next user.
    sessionCtrl?.beginAccountScopeTransition?.(reason);
    try {
      // Reclaim and close all authenticated conversation items (including standalone FlowTask)
      // from auxiliary windows so old-account pages never remain visible after logout/switch.
      const snap = state.getGlobalSnapshot();
      const accountPlacements = Object.values(snap.placements || {}).filter(
        (p) => p && p.ownerConversationId && p.ownerConversationId !== "__global__",
      );
      for (const p of accountPlacements) {
        try {
          reclaimItemToMain({ itemKey: p.itemKey, activateInMain: false, forceForAccountChange: true });
        } catch (_e) {}
      }
      return { ok: true, authenticated: Boolean(authenticated), reclaimedCount: accountPlacements.length };
    } finally {
      sessionCtrl?.endAccountScopeTransition?.();
    }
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
      if (session.eligible) {
        let isSoleTabAuxWindowDrag = false;
        if (session.sourceWindowId !== MAIN_HOST_ID) {
          const srcSnap = state.getAuxWindowSnapshot(session.sourceWindowId);
          const totalItemsInSrc = (srcSnap?.conversations || []).reduce((sum, c) => sum + c.itemCount, 0);
          isSoleTabAuxWindowDrag = totalItemsInSrc <= 1;
        }
        if (!isSoleTabAuxWindowDrag) {
          ensureSpareAuxWindow({
            initialBounds: previewBounds,
            preloadKind: session.kind,
            reason: "detached-preview",
          });
        }
      }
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
            kind: session.kind,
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
            kind: session.kind,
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
    let meta = payload?.meta && typeof payload.meta === "object" ? { ...payload.meta } : {};
    const handoffState = payload?.handoffState && typeof payload.handoffState === "object" ? payload.handoffState : null;
    let eligible = payload?.canLosslessTransfer !== false;
    let blockedReason = String(payload?.blockedReason || "").trim();
    let blockedCode = String(payload?.blockedCode || "").trim();
    let liveSummary = null;

    if (SUPPORTED_COLLAB_KINDS.has(kind) && itemId) {
      const v = validateTransfer({
        kind,
        itemId,
        ownerConversationId: ownerConv,
        title,
        url,
        meta,
        handoffState,
        canLosslessTransfer: eligible,
        blockedReason,
      });
      if (!v.ok) {
        eligible = false;
        blockedReason = blockedReason || v.userMessage || v.reason;
        blockedCode = blockedCode || String(v.reason || "").trim();
        if (kind === "cobrowser") {
          liveSummary = deps?.browserView?.getAuxWindowSummary?.(itemId) || null;
        }
      } else {
        ownerConv = v.ownerConversationId;
        title = v.title || title;
        url = v.url || url;
        meta = { ...meta, ...(v.meta || {}) };
        if (kind === "cobrowser") {
          liveSummary = deps?.browserView?.getAuxWindowSummary?.(itemId) || null;
        }
      }
    } else {
      eligible = false;
    }

    const refDescriptor = kind === "cobrowser"
      ? buildAuthoritativeRefDescriptor(sourceWindowId, payload, liveSummary)
      : (payload?.refDescriptor && typeof payload.refDescriptor === "object" ? payload.refDescriptor : null);
    const dragId = `ptr-drag-${++ptrDragSeq}`;
    // Immediately finalize any in-flight tear-off handoff & clear stale preview before starting a new drag!
    finalizeAllActiveHandoffsImmediate("new-drag-started");
    try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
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

    const defaultLabel = kind === "cocoder"
      ? "代码文件"
      : kind === "cowriter"
        ? "FlowDoc 文档"
        : kind === "coplanner"
          ? "FlowTask 项目"
          : "浏览器标签页";

    const session = {
      dragId,
      kind,
      itemId,
      itemKey: state.makeItemKey(kind, itemId, ownerConv),
      ownerConversationId: ownerConv,
      sourceWindowId,
      title: title || url || defaultLabel,
      url,
      meta,
      handoffState,
      eligible,
      blockedReason,
      blockedCode,
      refDescriptor,
      sourceTabStripClientRect: srcStrip,
      previewSize: scaledPreviewSize,
      grabOffset: scaledGrabOffset,
      sourceTabSize: scaledSourceTabSize,
      sourceTabOffset: scaledSourceTabOffset,
      sourceContainerSize: scaledSourceContainerSize,
      prefersReducedMotion:
        payload?.prefersReducedMotion !== undefined
          ? Boolean(payload.prefersReducedMotion)
          : Boolean(deps?.isReducedMotionEffective?.()),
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
    if ((eligible || Boolean(refDescriptor)) && itemId) {
      try {
        ensureDragPreview()?.warm?.();
      } catch (_e) {}
      if (kind === "cobrowser" && typeof deps?.browserView?.resolveAuxPreviewFavicon === "function") {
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
      if (NON_COBROWSER_KINDS.has(cur.kind)) {
        return reclaimItemToMainAsync({
          itemKey: cur.itemKey,
          activateInMain: true,
        }).then((reclaimed) => ({ ...reclaimed, action: reclaimed.ok ? "reclaim-to-main" : "blocked" }));
      }
      const reclaimed = reclaimItemToMain({
        itemKey: cur.itemKey,
        activateInMain: true,
      });
      return { ...reclaimed, action: reclaimed.ok ? "reclaim-to-main" : "cancel" };
    }

    if (decision.action === "move-to-aux") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const liveSrc =
        state.getItemPlacement(cur.kind, cur.itemId, cur.ownerConversationId)?.hostWindowId ||
        cur.sourceWindowId;
      if (liveSrc !== MAIN_HOST_ID && NON_COBROWSER_KINDS.has(cur.kind)) {
        return moveItemFromAuxSafely({
          kind: cur.kind,
          itemId: cur.itemId,
          ownerConversationId: cur.ownerConversationId,
          title: cur.title,
          url: cur.url,
          meta: cur.meta,
          handoffState: cur.handoffState,
          targetAuxWindowId: decision.targetAuxWindowId,
          dropPoint: pt,
          activateWindow: true,
          syncConversation: false,
        }).then((moved) => {
          if (!moved.ok && moved.userMessage) notifyAuxWindow(liveSrc, moved.userMessage);
          return { ...moved, action: moved.ok ? "move-to-aux" : "blocked" };
        });
      }
      const moved = detachOrMoveItem({
        kind: cur.kind,
        itemId: cur.itemId,
        ownerConversationId: cur.ownerConversationId,
        title: cur.title,
        url: cur.url,
        meta: cur.meta,
        handoffState: cur.handoffState,
        targetAuxWindowId: decision.targetAuxWindowId,
        dropPoint: pt,
        activateWindow: true,
        syncConversation: false,
      });
      return { ...moved, action: moved.ok ? "move-to-aux" : "blocked" };
    }

    if (decision.action === "tear-off-new-aux") {
      const reducedMotion = Boolean(
        payload?.prefersReducedMotion !== undefined
          ? payload.prefersReducedMotion
          : cur.prefersReducedMotion,
      );
      // Single-tab aux window dragged outside: reposition existing live aux window directly
      // without creating/destroying a BrowserWindow, preserving in-place opacity settle!
      if (cur.sourceWindowId !== MAIN_HOST_ID) {
        const srcSnap = state.getAuxWindowSnapshot(cur.sourceWindowId);
        const totalItemsInSrc = (srcSnap?.conversations || []).reduce((sum, c) => sum + c.itemCount, 0);
        const srcRec = hostWindows.get(cur.sourceWindowId);
        if (totalItemsInSrc <= 1 && srcRec?.bw && !srcRec.bw.isDestroyed()) {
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
          const previewWasVisible = Boolean(dragPreview?.isVisible?.());
          try {
            srcRec.bw.setBounds(clamped);
            if (previewWasVisible && !reducedMotion && typeof srcRec.bw.setOpacity === "function") {
              srcRec.bw.setOpacity(PREVIEW_OPACITY);
            }
            srcRec.bw.show();
            srcRec.bw.focus();
          } catch (_e) {}
          try { dragPreview?.hide({ clearImage: true, expectedDragId: cur.dragId }); } catch (_e) {}
          if (previewWasVisible) {
            animateWindowOpacity(srcRec, {
              fromOpacity: PREVIEW_OPACITY,
              toOpacity: 1,
              reducedMotion,
            });
          }
          return {
            ok: true,
            action: "repositioned-single-aux",
            auxWindowId: cur.sourceWindowId,
            bounds: clamped,
          };
        }
      }

      const previewWasVisible = Boolean(dragPreview?.isVisible?.());
      const tearOffHandoff = previewWasVisible
        ? {
            dragId: cur.dragId,
            kind: cur.kind,
            itemKey: cur.itemKey,
            itemId: cur.itemId,
            ownerConversationId: cur.ownerConversationId,
            sourceWindowId: cur.sourceWindowId,
            fromOpacity: PREVIEW_OPACITY,
            reducedMotion,
            sourceTabInsetX: Number.isFinite(cur.lastWindowTabInsetX) ? cur.lastWindowTabInsetX : null,
            sourceTabInsetY: Number.isFinite(cur.lastWindowTabInsetY) ? cur.lastWindowTabInsetY : null,
            sourceTabWidth: Number.isFinite(cur.lastWindowTabWidth) ? cur.lastWindowTabWidth : null,
            sourceTabHeight: Number.isFinite(cur.lastWindowTabHeight) ? cur.lastWindowTabHeight : null,
          }
        : null;

      const liveSrcTear =
        state.getItemPlacement(cur.kind, cur.itemId, cur.ownerConversationId)?.hostWindowId ||
        cur.sourceWindowId;
      if (liveSrcTear !== MAIN_HOST_ID && NON_COBROWSER_KINDS.has(cur.kind)) {
        return moveItemFromAuxSafely({
          kind: cur.kind,
          itemId: cur.itemId,
          ownerConversationId: cur.ownerConversationId,
          title: cur.title,
          url: cur.url,
          meta: cur.meta,
          handoffState: cur.handoffState,
          dropPoint: pt,
          targetBounds: decision.bounds,
          activateWindow: true,
          tearOffHandoff,
        }).then((detached) => {
          if (!detached.ok || !detached.isNewWindow || !detached.auxWindowId || !tearOffHandoff) {
            try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
          }
          if (!detached.ok && detached.userMessage) notifyAuxWindow(liveSrcTear, detached.userMessage);
          return { ...detached, action: detached.ok ? "tear-off-new-aux" : "blocked" };
        });
      }

      const detached = detachOrMoveItem({
        kind: cur.kind,
        itemId: cur.itemId,
        ownerConversationId: cur.ownerConversationId,
        title: cur.title,
        url: cur.url,
        meta: cur.meta,
        handoffState: cur.handoffState,
        dropPoint: pt,
        targetBounds: decision.bounds,
        activateWindow: true,
        tearOffHandoff,
      });
      if (!detached.ok || !detached.isNewWindow || !detached.auxWindowId || !tearOffHandoff) {
        try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      }
      return { ...detached, action: detached.ok ? "tear-off-new-aux" : "blocked" };
    }

    if (decision.action === "blocked") {
      try { dragPreview?.hide({ clearImage: true }); } catch (_e) {}
      const userMessage = String(cur.blockedReason || "").trim();
      const reason = String(cur.blockedCode || decision.reason || "ineligible-for-transfer").trim();
      if (userMessage) {
        if (cur.sourceWindowId !== MAIN_HOST_ID) {
          notifyAuxWindow(cur.sourceWindowId, userMessage);
        }
        return {
          ok: false,
          blocked: true,
          action: "blocked",
          reason,
          userMessage,
        };
      }
      return { ok: true, action: "cancel", reason };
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
    if (item && NON_COBROWSER_KINDS.has(item.kind)) {
      const live = liveItemStatus.get(item.itemKey);
      if (live) {
        return {
          ...item,
          title: live.title || item.title,
          meta: {
            ...item.meta,
            dirty: Boolean(live.dirty),
            editing: Boolean(live.editing),
            ...(live.blockedReason ? { blockedReason: live.blockedReason } : {}),
            ...(live.docKind ? { docKind: live.docKind } : {}),
          },
        };
      }
    }
    return item;
  }

  function enrichAuxSnapshot(snap) {
    const rec = snap?.auxWindowId ? hostWindows.get(snap.auxWindowId) : null;
    const h = rec?.handoff;
    const handoffPayload =
      h && (h.stage === "loading" || h.stage === "warming")
        ? {
            dragId: h.dragId,
            kind: h.kind || "",
            itemKey: h.itemKey,
            sourceTabInsetX: h.sourceTabInsetX,
            sourceTabWidth: h.sourceTabWidth,
            reducedMotion: Boolean(h.reducedMotion),
            durationMs: HANDOFF_TAB_SLIDE_DURATION_MS,
          }
        : null;
    const enrichedItems = (snap.items || []).map(enrichItem);
    const activeItem = enrichedItems.find((i) => i.itemKey === snap.activeItemKey) || enrichedItems[0] || null;
    let proxyState = null;
    try {
      proxyState = deps?.browserView?.getPublicProxyState?.(activeItem?.itemId) || null;
    } catch (_e) {}
    const persistenceWarning = buildPersistenceWarning();
    return {
      ...snap,
      items: enrichedItems,
      zoom: rec && Number.isFinite(rec.zoomFactor) ? rec.zoomFactor : ZOOM_DEFAULT,
      persistenceWarning,
      ...(proxyState ? { proxyState } : {}),
      ...(handoffPayload ? { handoff: handoffPayload } : {}),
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
        persistenceWarning: buildPersistenceWarning(),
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
    if (spareAux && spareAux.bw && !spareAux.bw.isDestroyed()) {
      spareAux.theme = theme;
      try { spareAux.bw.setBackgroundColor(bg); } catch (_e) {}
      if (spareAux.ready) {
        try { spareAux.bw.webContents.send("aux:theme-changed", { theme }); } catch (_e) {}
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
    try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-destroyed"); } catch (_e) {}
    if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
      cancelPointerDrag(activePtrDrag.dragId, "source-window-destroyed");
    }
    const rec = hostWindows.get(auxId);
    if (!rec) return;
    clearHandoffTimers(rec);
    if (Array.isArray(rec._opacityTimers)) {
      for (const t of rec._opacityTimers) {
        try { clearTimeout(t); } catch (_e) {}
      }
      rec._opacityTimers = [];
    }
    if (rec.handoff) {
      const hDragId = rec.handoff.dragId;
      rec.handoff.stage = "aborted";
      rec.handoff = null;
      clearPreviewForHandoff(auxId, hDragId);
    }
    rec.closing = true;
    rec.visible = false;
    try { rec.geometryTracker?.detach?.(); } catch (_e) {}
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

  function reclaimWholeAuxSafely(auxId, reason = "aux-window-closed", { freshHandoffByKey = null, deferPersist = false } = {}) {
    try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, reason); } catch (_e) {}
    const rec = hostWindows.get(auxId);
    if (rec) {
      clearHandoffTimers(rec);
      if (Array.isArray(rec._opacityTimers)) {
        for (const t of rec._opacityTimers) {
          try { clearTimeout(t); } catch (_e) {}
        }
        rec._opacityTimers = [];
      }
      if (rec.handoff) {
        const hDragId = rec.handoff.dragId;
        rec.handoff.stage = "aborted";
        rec.handoff = null;
        clearPreviewForHandoff(auxId, hDragId);
      }
    }
    if (rec?.bw && !rec.bw.isDestroyed()) {
      detachAllChildViewsFrom(rec.bw);
    }
    const closedSlotId = rec?.slotId || auxId;
    try { rec?.geometryTracker?.detach?.(); } catch (_e) {}
    const snapBefore = state.getAuxWindowSnapshot(auxId);
    const reclaimHandoffByKey = {};
    if (snapBefore) {
      const fullLayout = state.getAuxWindowFullLayout(auxId);
      for (const cid of fullLayout?.convOrder || []) {
        for (const it of fullLayout.itemsByConv?.[cid] || []) {
          if (!it || !NON_COBROWSER_KINDS.has(it.kind)) continue;
          const liveSnap =
            (freshHandoffByKey && Object.prototype.hasOwnProperty.call(freshHandoffByKey, it.itemKey)
              ? freshHandoffByKey[it.itemKey]
              : null) ||
            liveItemStatus.get(it.itemKey)?.handoffSnapshot ||
            consumeHandoffSnapshot(it.itemKey);
          if (liveSnap) reclaimHandoffByKey[it.itemKey] = liveSnap;
          liveItemStatus.delete(it.itemKey);
          handoffSnapshots.delete(it.itemKey);
        }
      }
    }
    const res = state.reclaimAuxWindow(auxId);
    hostWindows.delete(auxId);
    if ((res.reclaimed || []).length > 0 && !getMainWindow() && !sessionCtrl?.isAppQuitting?.() && !deps?.isAppQuitting?.()) {
      ensureMainWindowAvailable();
    }
    for (const item of res.reclaimed || []) {
      if (item.kind === "cobrowser") {
        try { deps?.browserView?.syncWindowZoom?.(item.itemId); } catch (_e) {}
      }
    }
    deps?.browserView?.applyBounds?.();
    const deliveryId = recordCommittedReclaimDelivery({
      auxWindowId: auxId,
      reclaimedItems: res.reclaimed || [],
      reclaimHandoffByKey,
      activateInMain: false,
      preferredActiveItemKey: res.previousActiveItemKey || "",
      preferredActiveItemByConv: res.previousActiveItemByConv || null,
      reclaimReason: reason,
    });
    broadcastGlobalStateToMain({
      reclaimedItems: res.reclaimed || [],
      ...(Object.keys(reclaimHandoffByKey).length > 0 ? { reclaimHandoffByKey } : {}),
      ...(deliveryId ? { reclaimDeliveryId: deliveryId } : {}),
      reclaimReason: reason,
    });
    // N3 + B-2: Manual close cancels any remaining pending convs for that slotId and marks
    // explicitly closed items so locked/corrupt encrypted records for them do not resurrect!
    if (!sessionCtrl?.isWriteFrozen?.()) {
      const closedIds = (res.reclaimed || []).map((it) => it?.itemId).filter(Boolean);
      if (closedIds.length > 0) sessionCtrl?.markItemsExplicitlyClosed?.(closedIds);
      sessionCtrl?.cancelPendingSlot?.(closedSlotId, reason);
    }
    if (!deferPersist) {
      sessionCtrl?.persistNow?.(reason);
    }
    syncMacDockAfterAuxClose();
    return res;
  }

  function resolveInheritedZoomForNewAux(sourceHostId = MAIN_HOST_ID) {
    const src = String(sourceHostId || MAIN_HOST_ID).trim() || MAIN_HOST_ID;
    if (src !== MAIN_HOST_ID) {
      const srcRec = hostWindows.get(src);
      if (srcRec && Number.isFinite(srcRec.zoomFactor) && srcRec.zoomFactor > 0) {
        return normalizeZoom(srcRec.zoomFactor);
      }
    }
    try {
      const mainZoom = Number(deps?.browserView?.getZoomForHost?.(""));
      if (Number.isFinite(mainZoom) && mainZoom > 0) {
        return normalizeZoom(mainZoom);
      }
    } catch (_e) {}
    return ZOOM_DEFAULT;
  }

  function createAuxBrowserWindow(
    auxId,
    {
      slotId = "",
      dropPoint = null,
      targetBounds = null,
      initialGeometry = null,
      restoreMaximized = false,
      initialZoomFactor = null,
      activate = true,
      tearOffHandoff = null,
      prevPlacement = null,
      sourceHostId = MAIN_HOST_ID,
      allowSpare = true,
    } = {},
  ) {
    const existing = hostWindows.get(auxId);
    if (existing && existing.bw && !existing.bw.isDestroyed()) {
      return existing;
    }
    const { BrowserWindow, screen, appRoot, getSelectedIconPath, effectiveAppearanceIsDark } = deps;
    const isDark = typeof effectiveAppearanceIsDark === "function" ? Boolean(effectiveAppearanceIsDark()) : false;
    const themeName = isDark ? "dark" : "light";
    const bgHex = isDark ? "#18181b" : "#ffffff";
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

    let claimedSpare = null;
    if (
      allowSpare !== false &&
      !restoreMaximized &&
      spareAux &&
      spareAux.bw &&
      !spareAux.bw.isDestroyed() &&
      spareAux.loadState !== "failed"
    ) {
      claimedSpare = spareAux;
      spareAux = null;
      clearSpareAuxWarmTimer();
      try { claimedSpare.detachStandbyListeners?.(); } catch (_e) {}
    }

    let bw;
    if (claimedSpare) {
      bw = claimedSpare.bw;
      if (claimedSpare.theme !== themeName) {
        try { bw.setBackgroundColor(bgHex); } catch (_e) {}
        if (claimedSpare.ready) {
          try { bw.webContents.send("aux:theme-changed", { theme: themeName }); } catch (_e) {}
        }
      }
      applyExactBoundsIfDrifted(bw, bounds);
    } else {
      // Explicitly NO `parent: mainWindow`: auxiliary windows are independent
      // non-main windows and must NOT be forcibly hidden/destroyed with mainWindow.
      bw = new BrowserWindow({
        ...bounds,
        minWidth: MIN_AUX_WIDTH,
        minHeight: MIN_AUX_HEIGHT,
        show: false,
        title: "Flops 辅助窗口",
        backgroundColor: bgHex,
        ...(process.platform === "darwin"
          ? {
              frame: true,
              titleBarStyle: "hiddenInset",
              trafficLightPosition: { x: 14, y: 15 },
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
      // from allowed aux shell URLs, open popups, attach webviews, or zoom.
      try { deps?.registerMotionWebContents?.(bw.webContents); } catch (_e) {}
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
    }

    const inheritedZoom =
      Number.isFinite(Number(initialZoomFactor)) && Number(initialZoomFactor) > 0
        ? normalizeZoom(initialZoomFactor)
        : resolveInheritedZoomForNewAux(sourceHostId);
    const rec = {
      id: auxId,
      // W5: Unique random slotId for newly created runtime aux windows so a window created
      // before `env.identify` never collides with a historical `aux-1` slotId from disk!
      slotId: String(slotId || "").trim() || `slot-${crypto.randomBytes(6).toString("hex")}`,
      bw,
      geometryTracker: null,
      restoreMaximized: Boolean(restoreMaximized),
      viewportBounds: null,
      ready: Boolean(claimedSpare?.ready),
      everReady: Boolean(claimedSpare?.ready),
      consumedHandoffKeys: new Set(),
      supportsViewportStill: Boolean(claimedSpare?.supportsViewportStill),
      supportsMultiKindHosts: Boolean(claimedSpare?.supportsMultiKindHosts),
      supportsBatchFinalVerify: Boolean(claimedSpare?.supportsBatchFinalVerify),
      preloadInstanceId: String(claimedSpare?.preloadInstanceId || ""),
      retiredPreloadInstanceIds: new Set(),
      promotedFromSpare: Boolean(claimedSpare),
      visible: false,
      closing: false,
      hiddenForBackground: false,
      zOrder: ++zOrderCounter,
      activateOnReady: activate !== false,
      zoomFactor: inheritedZoom,
      handoff: null,
      _opacityTimers: [],
    };
    rec.geometryTracker = attachAuxWindowGeometryTracker(bw, {
      initialGeometry: initialGeometry || { normalBounds: bounds, isMaximized: Boolean(restoreMaximized) },
      screen: deps.screen,
      isSuppressed: () => Boolean(rec.closing || shuttingDown || rec.handoff || sessionCtrl?.isWriteFrozen?.()),
      onGeometryChanged: () => sessionCtrl?.schedulePersist?.("geometry", 350),
      deferInitialMaximize: Boolean(restoreMaximized),
      minWidth: MIN_AUX_WIDTH,
      minHeight: MIN_AUX_HEIGHT,
      platform: deps?.platform || process.platform,
    });
    if (tearOffHandoff && tearOffHandoff.dragId) {
      rec.handoff = {
        ...tearOffHandoff,
        targetBounds: bounds,
        prevPlacement: prevPlacement || null,
        stage: "loading",
        windowReadyToShow: false,
        shellReady: false,
        warmupTimer: null,
        watchdogTimer: null,
        opacityTimers: [],
      };
      previewHandoffAuxId = auxId;
      previewHandoffDragId = tearOffHandoff.dragId;
      // If bounds were clamped to display workArea, align preview immediately so handoff has 0px jump.
      if (
        normTargetBounds &&
        (bounds.x !== normTargetBounds.x ||
          bounds.y !== normTargetBounds.y ||
          bounds.width !== normTargetBounds.width ||
          bounds.height !== normTargetBounds.height)
      ) {
        try { dragPreview?.move?.(bounds); } catch (_e) {}
      }
      try {
        if (typeof bw.setOpacity === "function") bw.setOpacity(0);
      } catch (_e) {}
      const maxWaitMs = Number.isFinite(Number(deps?.handoffMaxWaitMs)) && Number(deps.handoffMaxWaitMs) > 0
        ? Math.round(Number(deps.handoffMaxWaitMs))
        : HANDOFF_MAX_WAIT_MS;
      rec.handoff.watchdogTimer = setTimeout(() => {
        if (!rec.handoff || rec.handoff.stage === "done" || rec.handoff.stage === "aborted") return;
        rec.handoff.watchdogTimer = null;
        if (rec.closing || !rec.bw || rec.bw.isDestroyed()) {
          abortHandoffWithRollback(auxId, "handoff-timeout-destroyed");
          return;
        }
        // Degrade gracefully if aux shell took too long: never strand preview on screen.
        commitHandoffReveal(auxId, { forced: true });
      }, maxWaitMs);
      if (rec.handoff.watchdogTimer.unref) rec.handoff.watchdogTimer.unref();
    }
    hostWindows.set(auxId, rec);

    // B1 + F1a: Drop `ready` AND reset causal sequence scope ONLY on genuine main-frame full
    // document navigation/reload (NEVER on child <iframe> loads!), so post-reload preload seq=1,2...
    // is never poisoned by pre-reload `lastCausalSeq`!
    try {
      bw.webContents.on("did-start-navigation", (detailsOrEv, url, isInPlace, isMainFrame) => {
        if (rec.closing || shuttingDown) return;
        if (isMainFrameDocumentNavigation(detailsOrEv, url, isInPlace, isMainFrame)) {
          rec.ready = false;
          if (rec.preloadInstanceId) {
            rec.retiredPreloadInstanceIds?.add?.(rec.preloadInstanceId);
          }
          rec.preloadInstanceId = "";
          resetAuxWindowCausalScope(auxId);
        }
      });
    } catch (_e) {}

    // Shell renderer crash recovery: safely detach live CoBrowser views and reclaim to main!
    bw.webContents.on("render-process-gone", () => {
      if (rec.closing || shuttingDown) return;
      if (rec.handoff && rec.handoff.stage !== "done") {
        abortHandoffWithRollback(auxId, "aux-renderer-gone-during-handoff");
        return;
      }
      rec.closing = true;
      rec.visible = false;
      reclaimWholeAuxSafely(auxId, "aux-renderer-gone");
      if (!bw.isDestroyed()) {
        try { bw.destroy(); } catch (_e) {}
      }
    });

    bw.on("focus", () => {
      rec.zOrder = ++zOrderCounter;
      sessionCtrl?.schedulePersist?.("zorder", 350);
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
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-hidden"); } catch (_e) {}
      if (activePtrDrag && activePtrDrag.sourceWindowId === auxId) {
        cancelPointerDrag(activePtrDrag.dragId, "aux-hidden");
      }
      rec.visible = false;
      deps?.browserView?.applyBounds?.();
    });
    bw.on("minimize", () => {
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-minimized"); } catch (_e) {}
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
    // For windows hosting collaborative editors (CoCoder / FlowDoc / FlowTask), intercept `close`
    // via `event.preventDefault()` to synchronously gate and asynchronously export fresh live
    // handoffs (blocking close if any item is actively editing, has an open modal, offline-dirty,
    // or fails real-time export) instead of relying on stale periodic snapshots!
    bw.on("close", (event) => {
      if (rec.closing || shuttingDown || sessionCtrl?.isAppQuitting?.() || deps?.isAppQuitting?.()) return;
      if (rec.closeCheckInFlight || rec.reclaimInFlight) {
        if (typeof event?.preventDefault === "function") event.preventDefault();
        return;
      }
      const fullLayout = state.getAuxWindowFullLayout(auxId);
      const nonBrowserItems = [];
      if (fullLayout) {
        for (const cid of fullLayout.convOrder || []) {
          for (const it of fullLayout.itemsByConv?.[cid] || []) {
            if (it && NON_COBROWSER_KINDS.has(it.kind)) nonBrowserItems.push(it);
          }
        }
      }
      if (nonBrowserItems.length > 0 && typeof event?.preventDefault === "function") {
        // B3: Native system close MUST also fail-closed when non-browser editors are hosted
        // and the aux renderer is unready/reloading or lacks multi-kind live export support!
        if (!rec.ready || !rec.supportsMultiKindHosts) {
          event.preventDefault();
          const msg = !rec.ready
            ? "辅助窗口尚未加载完成，暂无法校验未保存编辑状态，已安全保留窗口，请稍后重试关闭。"
            : "当前窗口暂不支持实时校验该类型页面的编辑状态，已安全保留窗口以防丢失改动。";
          notifyAuxWindow(auxId, msg);
          return;
        }
        event.preventDefault();
        rec.closeCheckInFlight = true;
        const closeStartAccountEpoch = accountEpoch;
        const closeFreezeId = `aux-close-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        // F3: Native system close MUST ALSO freeze interactions and execute pre-commit final live
        // verification before destroying the aux window so debounced/CRDT edits are never lost!
        setAuxReclaimFreeze(auxId, {
          active: true,
          reclaimId: closeFreezeId,
          itemKeys: nonBrowserItems.map((it) => it.itemKey),
        });
        void (async () => {
          let collected = null;
          try {
            collected = await collectLiveHandoffsForAuxItems(auxId, nonBrowserItems, {
              stopOnFirstBlock: true,
              timeoutMs: 3500,
              startAccountEpoch: closeStartAccountEpoch,
            });
            if (accountEpoch !== closeStartAccountEpoch || collected.abortedForAccountChange) {
              rec.closeCheckInFlight = false;
              return;
            }
            if (collected.blockedEntries.length > 0) {
              rec.closeCheckInFlight = false;
              const first = collected.blockedEntries[0];
              focusAuxOnBlockedItem(auxId, first.item);
              const isUnsupportedLock =
                first.reason === "coplanner_commit_lock_unsupported" ||
                first.reason === "flowbase_commit_lock_unsupported";
              const label = String(first.item?.title || first.item?.itemId || "").trim();
              const closeMsg = isUnsupportedLock
                ? `已阻止关闭窗口：${label ? `「${label}」` : "当前标签页"}暂不支持无损跨窗校验，为防丢失未落盘的异步修改已安全保留原窗口；请先确认所有修改均已保存后再单独处理该标签页。`
                : first.userMessage;
              notifyAuxWindow(auxId, closeMsg);
              return;
            }
            const verifiedNonBrowser = nonBrowserItems.filter((it) => collected.verifiedKeys.has(it.itemKey));
            const finalCheck = await verifyItemsLiveBeforeCommit(auxId, verifiedNonBrowser, collected.trackersByKey, {
              startAccountEpoch: closeStartAccountEpoch,
              timeoutMs: 3500,
              onAtomicCommit: ({ driftedByKey }) => {
                if (driftedByKey.size > 0) {
                  return {
                    committed: false,
                    terminalDestroy: false,
                    reclaimedKeys: [],
                    unlockKeys: verifiedNonBrowser.map((it) => it.itemKey),
                    deferDestroyTasks: [],
                    result: { drifted: true },
                  };
                }
                rec.closeCheckInFlight = false;
                if (rec.closing || shuttingDown || sessionCtrl?.isAppQuitting?.() || deps?.isAppQuitting?.()) {
                  return {
                    committed: false,
                    terminalDestroy: false,
                    reclaimedKeys: [],
                    unlockKeys: [],
                    deferDestroyTasks: [],
                    result: { skipped: true },
                  };
                }
                rec.closing = true;
                rec.visible = false;
                reclaimWholeAuxSafely(auxId, "aux-window-closed", { freshHandoffByKey: collected.freshHandoffByKey, deferPersist: true });
                return {
                  committed: true,
                  terminalDestroy: true,
                  reclaimedKeys: verifiedNonBrowser.map((it) => it.itemKey),
                  unlockKeys: [],
                  deferDestroyTasks: [
                    () => {
                      sessionCtrl?.persistNow?.("aux-window-closed");
                      if (!bw.isDestroyed()) {
                        try { bw.destroy(); } catch (_e) {}
                      }
                    },
                  ],
                  result: { closed: true },
                };
              },
            });
            if (accountEpoch !== closeStartAccountEpoch || finalCheck.abortedForAccountChange || finalCheck.auxClosing) {
              rec.closeCheckInFlight = false;
              return;
            }
            if (finalCheck.driftedByKey.size > 0) {
              rec.closeCheckInFlight = false;
              const [firstKey, firstDrift] = finalCheck.driftedByKey.entries().next().value;
              const driftedItem = nonBrowserItems.find((it) => it.itemKey === firstKey);
              if (driftedItem) focusAuxOnBlockedItem(auxId, driftedItem);
              notifyAuxWindow(
                auxId,
                firstDrift?.userMessage || "关闭窗口前实时复核发现页面有新增编辑或状态变化，已安全保留窗口以防丢失改动。",
              );
              return;
            }
            if (!finalCheck.atomicCommitted) {
              rec.closeCheckInFlight = false;
              if (rec.closing || shuttingDown || sessionCtrl?.isAppQuitting?.() || deps?.isAppQuitting?.()) return;
              rec.closing = true;
              rec.visible = false;
              reclaimWholeAuxSafely(auxId, "aux-window-closed", { freshHandoffByKey: collected.freshHandoffByKey });
              if (!bw.isDestroyed()) {
                try { bw.destroy(); } catch (_e) {}
              }
            }
          } catch (_err) {
            rec.closeCheckInFlight = false;
            notifyAuxWindow(auxId, "关闭窗口前校验编辑状态失败，已安全保留窗口。");
          } finally {
            setAuxReclaimFreeze(auxId, { active: false, reclaimId: closeFreezeId, itemKeys: [] });
            collected?.releaseTrackers?.();
          }
        })();
        return;
      }
      rec.closing = true;
      rec.visible = false;
      reclaimWholeAuxSafely(auxId, "aux-window-closed");
    });

    bw.on("closed", () => {
      try { rec.geometryTracker?.detach?.(); } catch (_e) {}
      if (!rec.closing && !shuttingDown && !sessionCtrl?.isAppQuitting?.() && !deps?.isAppQuitting?.()) {
        rec.closing = true;
        rec.visible = false;
        reclaimWholeAuxSafely(auxId, "aux-window-closed");
      } else {
        hostWindows.delete(auxId);
        syncMacDockAfterAuxClose();
      }
    });

    const handleReadyToShow = () => {
      if (bw.isDestroyed() || rec.closing) return;
      if (rec.handoff && rec.handoff.stage !== "done" && rec.handoff.stage !== "aborted") {
        rec.handoff.windowReadyToShow = true;
        maybeAdvanceHandoff(auxId);
        return;
      }
      if (rec.restoreMaximized) {
        try { bw.maximize(); } catch (_e) {}
        rec.geometryTracker?.markInitialMaximizeApplied?.();
      }
      if (typeof bw.setOpacity === "function") {
        try { bw.setOpacity(1); } catch (_e) {}
      }
      rec.visible = true;
      if (rec.activateOnReady) {
        try { bw.show(); } catch (_e) {}
      } else {
        try { bw.showInactive(); } catch (_e) {}
      }
      if (rec.restoreMaximized && process.platform === "win32" && !bw.isDestroyed()) {
        try { bw.webContents.send("app:window-maximized-state", { isMaximized: bw.isMaximized() }); } catch (_e) {}
      }
      if (previewHandoffAuxId === auxId) {
        const expectedId = previewHandoffDragId;
        previewHandoffAuxId = "";
        previewHandoffDragId = "";
        try { dragPreview?.hide({ clearImage: true, expectedDragId: expectedId }); } catch (_e) {}
      }
      deps?.browserView?.applyBounds?.();
    };

    const onFatalLoadFailure = (reason) => {
      if (rec.handoff && rec.handoff.stage !== "done") {
        abortHandoffWithRollback(auxId, reason || "aux-shell-load-failed");
      }
    };

    if (claimedSpare) {
      claimedSpare.fatalRef.onFail = onFatalLoadFailure;
      if (!claimedSpare.readyToShow) {
        bw.once("ready-to-show", handleReadyToShow);
      } else if (rec.handoff) {
        rec.handoff.windowReadyToShow = true;
      }
      if (rec.ready) {
        if (currentSessionContext && !bw.isDestroyed()) {
          try { bw.webContents.send("aux:session-context", { ...currentSessionContext }); } catch (_e) {}
        }
        sendAuxSnapshot(auxId);
      }
      if (claimedSpare.readyToShow && !rec.handoff) {
        handleReadyToShow();
      }
    } else {
      bw.once("ready-to-show", handleReadyToShow);
      const queryObj = { auxId, platform: process.platform, theme: themeName };
      loadAuxShellIntoWindow(bw, queryObj, { onFail: onFatalLoadFailure });
    }

    return rec;
  }

  function validateTransfer({
    kind,
    itemId,
    ownerConversationId,
    title = "",
    url = "",
    meta = null,
    canLosslessTransfer = true,
    blockedReason = "",
  }) {
    const k = String(kind || "").trim().toLowerCase();
    const id = String(itemId || "").trim();
    const owner = String(ownerConversationId || "").trim();
    const safeMeta = meta && typeof meta === "object" ? { ...meta } : {};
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
    if (canLosslessTransfer === false) {
      return {
        ok: false,
        blocked: true,
        reason: String(blockedReason || "lossless_transfer_unavailable"),
        userMessage:
          String(blockedReason || "").trim() ||
          "当前页面状态尚不支持无损跨窗迁移，已阻止操作以保护未保存内容。",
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
      if (owner === "__global__" || owner === STANDALONE_FLOWTASK_CONV_ID) {
        return {
          ok: false,
          blocked: true,
          reason: "invalid_owner_conversation",
          userMessage: "CoCoder 代码文件必须归属于具体对话，已阻止迁移。",
        };
      }
      if (isInvalidCocoderFileKey(id) || (safeMeta.fileKind && safeMeta.fileKind !== "file")) {
        return {
          ok: false,
          blocked: true,
          reason: "cocoder_special_tab_not_supported",
          userMessage:
            "CoCoder 终端/Git/磁盘透镜/性能监控标签暂不支持无损跨窗迁移（需保护实时连接与扫描状态），已阻止拖出。",
        };
      }
      const liveSt = liveItemStatus.get(state.makeItemKey(k, id, owner));
      if (safeMeta.offlineDirty === true || (liveSt?.dirty && liveSt?.offline)) {
        return {
          ok: false,
          blocked: true,
          reason: "cocoder_offline_dirty_blocked",
          userMessage:
            "该执行端当前离线且文件存在未保存改动，已阻止跨窗迁移以保护未保存缓冲。",
        };
      }
      if (safeMeta.extChanged === true || liveSt?.extChanged === true) {
        return {
          ok: false,
          blocked: true,
          reason: "cocoder_external_conflict_blocked",
          userMessage:
            "该文件存在未解决的外部修改冲突，请先处理冲突后再跨窗迁移。",
        };
      }
      const colonIdx = id.indexOf(":");
      const deviceId = String(safeMeta.deviceId || id.slice(0, colonIdx)).trim();
      const filePath = String(safeMeta.path || safeMeta.filePath || id.slice(colonIdx + 1)).trim();
      const baseName = filePath.split(/[/\\]+/).filter(Boolean).pop() || filePath || id;
      return {
        ok: true,
        ownerConversationId: owner,
        title: String(title || safeMeta.name || baseName),
        url: "",
        meta: {
          ...safeMeta,
          fileKind: "file",
          deviceId,
          path: filePath,
          name: String(safeMeta.name || title || baseName),
          safeMode: Boolean(safeMeta.safeMode),
        },
      };
    }
    if (k === "cowriter") {
      if (owner === "__global__" || owner === STANDALONE_FLOWTASK_CONV_ID) {
        return {
          ok: false,
          blocked: true,
          reason: "invalid_owner_conversation",
          userMessage: "FlowDoc 协同文档必须归属于具体对话，已阻止迁移。",
        };
      }
      if (isCowriterDraftDocId(id)) {
        return {
          ok: false,
          blocked: true,
          reason: "cowriter_local_draft_not_ready",
          userMessage:
            "AI 正在流式创建中的文档草稿暂不支持跨窗迁移，待文档落库完成后可拖出。",
        };
      }
      const docKind = String(safeMeta.docKind || "").trim().toLowerCase();
      if (docKind === "webpage") {
        return {
          ok: false,
          blocked: true,
          reason: "cowriter_webpage_iframe_not_supported",
          userMessage:
            "内嵌网页类型 FlowDoc 文档暂不支持无损跨窗迁移（无法保留 iframe 实时状态），已阻止拖出。",
        };
      }
      if (safeMeta.activeModal === true || safeMeta.editingOverlay === true) {
        return {
          ok: false,
          blocked: true,
          reason: "cowriter_active_modal_blocked",
          userMessage:
            String(safeMeta.blockedMessage || "").trim() ||
            "当前 FlowDoc 文档可能有未关闭的弹窗，请先确认或关闭后再移到独立窗口。",
        };
      }
      return {
        ok: true,
        ownerConversationId: owner,
        title: String(title || safeMeta.title || "FlowDoc 文档"),
        url: "",
        meta: {
          ...safeMeta,
          ...(docKind ? { docKind } : {}),
        },
      };
    }
    if (k === "coplanner") {
      if (owner === "__global__") {
        return {
          ok: false,
          blocked: true,
          reason: "invalid_owner_conversation",
          userMessage: "FlowTask 项目不能归属到独立浏览会话，已阻止迁移。",
        };
      }
      const liveSt = liveItemStatus.get(state.makeItemKey(k, id, owner));
      if (safeMeta.editing === true || liveSt?.editing === true) {
        return {
          ok: false,
          blocked: true,
          reason: "coplanner_editing_in_progress",
          userMessage:
            String(liveSt?.blockedMessage || safeMeta.blockedMessage || "").trim() ||
            "当前 FlowTask 项目可能有正在编辑的内容或未关闭的弹窗，请先确认、取消或关闭后再移到独立窗口。",
        };
      }
      return {
        ok: true,
        ownerConversationId: owner,
        title: String(title || safeMeta.projectName || `项目 ${id}`),
        url: "",
        meta: {
          ...safeMeta,
          projectId: id,
        },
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
    title = "",
    url = "",
    meta = null,
    handoffState = null,
    canLosslessTransfer = true,
    blockedReason = "",
    targetAuxWindowId = "",
    dropPoint = null,
    targetBounds = null,
    activateWindow = true,
    activateInAux = true,
    syncConversation = false,
    tearOffHandoff = null,
    bypassMutationLock = false,
    deferDestroy = false,
    verifiedAuxMove = false,
  } = {}) {
    const validated = validateTransfer({
      kind,
      itemId,
      ownerConversationId,
      title,
      url,
      meta,
      canLosslessTransfer,
      blockedReason,
    });
    if (!validated.ok) return validated;

    const prevPlacement = state.getItemPlacement(kind, itemId, validated.ownerConversationId);
    const sourceHostId = prevPlacement?.hostWindowId || MAIN_HOST_ID;
    // Defense-in-depth invariant: NO call site may move a non-CoBrowser item OUT of an existing aux
    // window without passing through `moveItemFromAuxSafely` (freeze + live export + commit lock + sendSync).
    if (
      !verifiedAuxMove &&
      sourceHostId !== MAIN_HOST_ID &&
      NON_COBROWSER_KINDS.has(String(kind || "").toLowerCase()) &&
      (!targetAuxWindowId || targetAuxWindowId !== sourceHostId)
    ) {
      return {
        ok: false,
        blocked: true,
        reason: "cross_aux_move_requires_live_verify",
        userMessage: "跨窗口迁移必须经过实时校验，已阻止未经校验的迁移操作。",
      };
    }
    if (
      isAuxWindowMutating(targetAuxWindowId) ||
      (!bypassMutationLock && isAuxWindowMutating(sourceHostId))
    ) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "目标或来源辅助窗口正在收回或关闭校验中，请稍候再试。",
      };
    }
    const itemKey = state.makeItemKey(kind, itemId, validated.ownerConversationId);
    bumpLiveStatusEpoch(itemKey);
    taintReclaimTrackers(itemKey, "item_moved_during_reclaim");
    // F1b: Reset causal seq scope on detach/cross-aux move so the destination aux window's
    // fresh preload sequence (1, 2, ...) is never rejected against the previous aux window's counter!
    resetItemCausalScope(itemKey);
    const carryHandoff =
      handoffState && typeof handoffState === "object"
        ? handoffState
        : (NON_COBROWSER_KINDS.has(String(kind || "").toLowerCase())
            ? liveItemStatus.get(itemKey)?.handoffSnapshot || null
            : null);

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

    if (carryHandoff) {
      storeHandoffSnapshot(placed.itemKey, {
        kind: String(kind || "").toLowerCase(),
        itemId: String(itemId || ""),
        ownerConversationId: validated.ownerConversationId,
        data: carryHandoff,
      });
    }

    let auxRec;
    try {
      auxRec = createAuxBrowserWindow(placed.targetAuxWindowId, {
        dropPoint,
        targetBounds,
        activate: activateWindow,
        tearOffHandoff: placed.isNewWindow ? tearOffHandoff : null,
        prevPlacement,
        sourceHostId,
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
      if (deferDestroy) {
        const emptyRec = hostWindows.get(emptyId);
        if (emptyRec) emptyRec.closing = true;
      } else {
        destroyAuxBrowserWindow(emptyId);
      }
    }

    if (syncConversation) {
      syncActiveConversation({
        conversationId: validated.ownerConversationId,
        sourceWindowId: placed.targetAuxWindowId,
        userInitiated: true,
      });
    }

    if (kind === "cobrowser") {
      try { deps?.browserView?.syncWindowZoom?.(itemId); } catch (_e) {}
      if (itemId) sessionCtrl?.unmarkItemsExplicitlyClosed?.([itemId]);
    }
    deps?.browserView?.applyBounds?.();
    broadcastAllAuxSnapshots();
    broadcastGlobalStateToMain();
    if (!deferDestroy) {
      sessionCtrl?.persistNow?.("detach-or-move");
    }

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

  /**
   * Unified security gate for moving ANY non-CoBrowser item OUT of a hosting auxiliary window
   * (cross-aux move via `aux:detach-item`, `aux:open-subdoc-in-aux`, HTML5 drop, or pointer drag /
   * tear-off into a new aux window).
   * Enforces the EXACT same freeze + fail-closed live export + commit-lock + `sendSync` atomic
   * verification barrier as reclaim so NO entry point can bypass FlowTask/FlowBase/editing/CRDT/C3 guards!
   */
  async function moveItemFromAuxSafely(opts = {}) {
    const validated = validateTransfer(opts);
    if (!validated.ok) return validated;
    const k = String(opts.kind || "").trim().toLowerCase();
    const id = String(opts.itemId || "").trim();
    const owner = validated.ownerConversationId;
    const targetAuxId = String(opts.targetAuxWindowId || "").trim();
    const prevPlacement = state.getItemPlacement(k, id, owner);
    const sourceHostId = prevPlacement?.hostWindowId || MAIN_HOST_ID;

    if (
      !prevPlacement ||
      sourceHostId === MAIN_HOST_ID ||
      !NON_COBROWSER_KINDS.has(k) ||
      (targetAuxId && targetAuxId === sourceHostId)
    ) {
      return detachOrMoveItem(opts);
    }

    const srcRec = hostWindows.get(sourceHostId);
    if (isAuxWindowMutating(sourceHostId) || isAuxWindowMutating(targetAuxId) || shuttingDown) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "目标或来源辅助窗口正在收回或关闭校验中，请稍候再试。",
      };
    }

    const startAccountEpoch = accountEpoch;
    const tracker = registerReclaimTracker(prevPlacement.itemKey, prevPlacement.kind, prevPlacement.title || "");
    const freezeId = `move-aux-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (srcRec) srcRec.reclaimInFlight = true;
    setAuxReclaimFreeze(sourceHostId, { active: true, reclaimId: freezeId, itemKeys: [prevPlacement.itemKey] });
    try {
      const exported = await prepareLiveHandoffFromAux(sourceHostId, prevPlacement, 3500, {
        failClosedWhenUnready: true,
        phase: "initial",
      });
      if (accountEpoch !== startAccountEpoch) {
        const msg = "登录账号已切换，已取消本次跨窗迁移操作。";
        notifyAuxWindow(sourceHostId, msg);
        return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: msg };
      }
      if (srcRec?.closing || shuttingDown) {
        return { ok: false, blocked: false, reason: "aux_closing" };
      }
      if (!exported.ok) {
        notifyAuxWindow(sourceHostId, exported.userMessage);
        return { ...exported, blocked: true };
      }
      if (
        !finalizeTrackerAfterExport(tracker, exported.handoff, {
          exportSeq: exported.exportSeq,
          exportStartSeq: exported.exportStartSeq,
          preloadInstanceId: exported.preloadInstanceId,
          hostId: sourceHostId,
          itemTitle: prevPlacement.title || "",
        })
      ) {
        const msg = "迁移校验期间页面编辑状态发生变化，已安全保留在原窗口，请确认后重试。";
        notifyAuxWindow(sourceHostId, msg);
        return { ok: false, blocked: true, reason: "stale_during_reclaim", userMessage: msg };
      }
      const freshHandoff = exported.handoff || opts.handoffState || null;

      const finalCheck = await verifyItemsLiveBeforeCommit(
        sourceHostId,
        [prevPlacement],
        new Map([[prevPlacement.itemKey, tracker]]),
        {
          startAccountEpoch,
          timeoutMs: 3500,
          onAtomicCommit: ({ driftedByKey }) => {
            const drifted = driftedByKey.get(prevPlacement.itemKey);
            if (drifted || tracker?.tainted) {
              const msg = drifted?.userMessage || "迁移校验期间页面编辑状态发生变化，已安全保留在原窗口，请确认后重试。";
              notifyAuxWindow(sourceHostId, msg);
              return {
                committed: false,
                terminalDestroy: false,
                reclaimedKeys: [],
                unlockKeys: [prevPlacement.itemKey],
                deferDestroyTasks: [],
                result: { ok: false, blocked: true, reason: drifted?.reason || "stale_during_reclaim", userMessage: msg },
              };
            }
            const movedRes = detachOrMoveItem({
              ...opts,
              handoffState: freshHandoff,
              bypassMutationLock: true,
              deferDestroy: true,
              verifiedAuxMove: true,
            });
            const emptied = Array.isArray(movedRes?.emptiedAuxWindowIds) ? movedRes.emptiedAuxWindowIds : [];
            return {
              committed: Boolean(movedRes?.ok),
              terminalDestroy: emptied.includes(sourceHostId),
              reclaimedKeys: movedRes?.ok ? [prevPlacement.itemKey] : [],
              unlockKeys: movedRes?.ok ? [] : [prevPlacement.itemKey],
              deferDestroyTasks: [
                ...(movedRes?.ok ? [() => sessionCtrl?.persistNow?.("detach-or-move")] : []),
                ...emptied.map((emptyId) => () => destroyAuxBrowserWindow(emptyId)),
              ],
              result: movedRes,
            };
          },
        },
      );
      if (finalCheck.abortedForAccountChange) {
        const msg = "登录账号已切换，已取消本次跨窗迁移操作。";
        notifyAuxWindow(sourceHostId, msg);
        return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: msg };
      }
      if (finalCheck.auxClosing) {
        return { ok: false, blocked: false, reason: "aux_closing" };
      }
      if (finalCheck.atomicCommitted) {
        return finalCheck.commitResult;
      }
      const drifted = finalCheck.driftedByKey.get(prevPlacement.itemKey);
      if (drifted || tracker?.tainted) {
        const msg = drifted?.userMessage || "迁移校验期间页面编辑状态发生变化，已安全保留在原窗口，请确认后重试。";
        notifyAuxWindow(sourceHostId, msg);
        return { ok: false, blocked: true, reason: drifted?.reason || "stale_during_reclaim", userMessage: msg };
      }
      return detachOrMoveItem({
        ...opts,
        handoffState: freshHandoff,
        bypassMutationLock: true,
        verifiedAuxMove: true,
      });
    } finally {
      setAuxReclaimFreeze(sourceHostId, { active: false, reclaimId: freezeId, itemKeys: [] });
      unregisterReclaimTrackers([tracker]);
      if (srcRec) srcRec.reclaimInFlight = false;
    }
  }

  function validateCloseItem(rec) {
    if (!rec) {
      return { ok: false, blocked: true, reason: "item_not_in_aux", userMessage: "未找到待关闭的标签页。" };
    }
    if (SUPPORTED_COLLAB_KINDS.has(rec.kind)) {
      return { ok: true };
    }
    return {
      ok: false,
      blocked: true,
      reason: "unsupported_close_kind",
      userMessage: `暂不支持在辅助窗口直接关闭 ${rec.kind} 类型标签，已安全保留以防丢失未保存内容。`,
    };
  }

  async function closeItemInAux({ auxWindowId, itemKey, forceDeleted = false } = {}) {
    const auxId = String(auxWindowId || "").trim();
    const key = String(itemKey || "").trim();
    if (!auxId || !key) {
      return { ok: false, blocked: true, reason: "invalid_args", userMessage: "无效的标签页参数。" };
    }
    const existing = state.getItemByKey(key) || Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === key);
    if (!existing || existing.hostWindowId !== auxId) {
      return { ok: false, blocked: true, reason: "forbidden", userMessage: "该标签页不在此辅助窗口中。" };
    }
    if (isAuxWindowMutating(auxId)) {
      return { ok: false, blocked: true, reason: "reclaim_in_progress", userMessage: "当前窗口正在收回或关闭校验中，请稍候。" };
    }
    const check = validateCloseItem(existing);
    if (!check.ok) return check;
    try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-close-item"); } catch (_e) {}

    if (NON_COBROWSER_KINDS.has(existing.kind)) {
      const skipRelayForDeletedProject = forceDeleted === true && existing.kind === "coplanner";
      if (!skipRelayForDeletedProject) {
        // Fail-closed: ask the hosting aux renderer to flush/verify unsaved or active-edit state
        // BEFORE removing the item! If the renderer refuses, is unavailable, or times out, preserve it.
        const beforeRes = await requestAuxWindowRelay(
          auxId,
          "aux:before-close-item",
          {
            itemKey: existing.itemKey,
            kind: existing.kind,
            itemId: existing.itemId,
            ownerConversationId: existing.ownerConversationId,
          },
          5500,
        );
        if (!beforeRes || beforeRes.ok !== true) {
          return {
            ok: false,
            blocked: true,
            reason: String(beforeRes?.reason || "close_unverified"),
            userMessage:
              String(beforeRes?.userMessage || "").trim() ||
              "未能确认当前页面无未保存改动，已安全保留标签页。",
          };
        }
      }
      liveItemStatus.delete(existing.itemKey);
      handoffSnapshots.delete(existing.itemKey);
      const removed = state.removeDestroyedItem({ itemKey: existing.itemKey });
      for (const emptyId of removed.emptiedAuxWindowIds || []) {
        destroyAuxBrowserWindow(emptyId);
      }
      if (hostWindows.has(auxId)) sendAuxSnapshot(auxId);
      deps?.browserView?.applyBounds?.();
      broadcastGlobalStateToMain({
        closedAuxItems: [
          {
            itemKey: existing.itemKey,
            kind: existing.kind,
            itemId: existing.itemId,
            ownerConversationId: existing.ownerConversationId,
          },
        ],
      });
      sessionCtrl?.persistNow?.("close-item");
      return {
        ok: true,
        closed: true,
        itemKey: existing.itemKey,
        kind: existing.kind,
        itemId: existing.itemId,
        ownerConversationId: existing.ownerConversationId,
      };
    }

    if (typeof deps?.browserView?.closeAuxTab === "function") {
      const closingId = String(existing.itemId || "").trim();
      const closeRes = await deps.browserView.closeAuxTab(existing.itemId, existing.ownerConversationId);
      if (!closeRes || !closeRes.ok) {
        deps?.browserView?.applyBounds?.();
        return closeRes || { ok: false, blocked: true, reason: "close_failed", userMessage: "关闭网页失败，已安全保留页面。" };
      }
      if (closingId) {
        sessionCtrl?.markItemsExplicitlyClosed?.([closingId]);
      }
      // Ensure placement is cleaned up even if mock closeAuxTab did not invoke onWindowDestroyed.
      const stillThere = state.getItemPlacement(existing.kind, existing.itemId);
      if (stillThere) {
        const removed = state.removeDestroyedItem({ kind: existing.kind, itemId: existing.itemId });
        for (const emptyId of removed.emptiedAuxWindowIds || []) {
          destroyAuxBrowserWindow(emptyId);
        }
        if (hostWindows.has(auxId)) sendAuxSnapshot(auxId);
        deps?.browserView?.applyBounds?.();
        broadcastGlobalStateToMain();
        sessionCtrl?.persistNow?.("close-item");
      }
      return {
        ok: true,
        closed: true,
        itemKey: existing.itemKey,
        itemId: existing.itemId,
        ownerConversationId: existing.ownerConversationId,
      };
    }
    return { ok: false, blocked: true, reason: "close_unavailable", userMessage: "当前环境不支持关闭网页标签，已安全保留页面。" };
  }

  async function closeConversationInAux({ auxWindowId, conversationId } = {}) {
    const auxId = String(auxWindowId || "").trim();
    const convId = String(conversationId || "").trim();
    if (!auxId || !convId) {
      return { ok: false, blocked: true, reason: "invalid_args", closedItems: [], blockedItems: [] };
    }
    const snap = state.getAuxWindowSnapshot(auxId);
    if (!snap || !snap.conversations.some((c) => c.conversationId === convId)) {
      return { ok: false, blocked: true, reason: "conversation_not_in_aux", closedItems: [], blockedItems: [] };
    }
    if (isAuxWindowMutating(auxId)) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
        closedItems: [],
        blockedItems: [],
      };
    }
    const placements = Object.values(state.getGlobalSnapshot().placements).filter(
      (p) => p && p.hostWindowId === auxId && p.ownerConversationId === convId,
    );
    const closedItems = [];
    const blockedItems = [];
    for (const p of placements) {
      const res = await closeItemInAux({ auxWindowId: auxId, itemKey: p.itemKey });
      if (res && res.ok) {
        closedItems.push({ itemKey: p.itemKey, itemId: p.itemId, ownerConversationId: p.ownerConversationId });
      } else {
        blockedItems.push({
          itemKey: p.itemKey,
          itemId: p.itemId,
          reason: res?.reason || "blocked",
          userMessage: res?.userMessage || "部分页面未能关闭，已安全保留。",
        });
      }
    }
    return {
      ok: blockedItems.length === 0,
      blocked: blockedItems.length > 0,
      closedItems,
      blockedItems,
      userMessage: blockedItems[0]?.userMessage || "",
    };
  }

  function validateCobrowserForReclaim(rec) {
    if (!rec || rec.kind !== "cobrowser") return { ok: true };
    const id = String(rec.itemId || "").trim();
    if (!id) {
      return {
        ok: false,
        blocked: true,
        reason: "cobrowser_unavailable",
        userMessage: "缺少网页标签标识，暂无法安全收回。",
      };
    }
    let summary = null;
    if (typeof deps?.browserView?.isWindowAuxEligible === "function") {
      const check = deps.browserView.isWindowAuxEligible(id);
      if (!check || check.ok !== true) {
        return {
          ok: false,
          blocked: true,
          reason: String(check?.reason || "cobrowser_unavailable"),
          userMessage:
            String(check?.blockedReason || "").trim() ||
            "该网页标签当前不可用（实例已关闭或会话已失效），已阻止收回以避免异常状态。",
        };
      }
      summary = check.summary || null;
    }
    if (!summary && typeof deps?.browserView?.getAuxWindowSummary === "function") {
      summary = deps.browserView.getAuxWindowSummary(id) || null;
    }
    if (summary?.ownerConversationId && rec.ownerConversationId && summary.ownerConversationId !== rec.ownerConversationId) {
      return {
        ok: false,
        blocked: true,
        reason: "cobrowser_owner_mismatch",
        userMessage: "该网页标签的归属对话与当前状态不一致，已阻止收回以保护会话隔离。",
      };
    }
    const pendingDialog = summary?.pendingDialog || rec.meta?.pendingDialog || null;
    if (pendingDialog) {
      return {
        ok: false,
        blocked: true,
        reason: "cobrowser_pending_dialog_blocked",
        userMessage: "该网页有尚未处理的确认/提示对话框，请先处理对话框后再收回主窗口。",
      };
    }
    return { ok: true, summary };
  }

  function validateReclaim(rec, { forceForAccountChange = false, liveVerified = false } = {}) {
    if (!rec) {
      return { ok: false, blocked: true, reason: "item_not_in_aux", userMessage: "未找到待收回的标签页。" };
    }
    if (!SUPPORTED_COLLAB_KINDS.has(rec.kind)) {
      return {
        ok: false,
        blocked: true,
        reason: "lossless_reclaim_unavailable",
        userMessage: `暂不支持将 ${rec.kind} 类型标签无损收回，已安全保留以防丢失未保存内容。`,
      };
    }
    if (!forceForAccountChange && rec.kind === "cobrowser") {
      const cbCheck = validateCobrowserForReclaim(rec);
      if (!cbCheck.ok) return cbCheck;
    }
    if (!forceForAccountChange && !liveVerified && NON_COBROWSER_KINDS.has(rec.kind)) {
      const liveSt = liveItemStatus.get(rec.itemKey);
      if (liveSt?.blockedReason) {
        return {
          ok: false,
          blocked: true,
          reason: liveSt.blockedReason,
          userMessage: liveSt.blockedMessage || "当前页面正在编辑或存在冲突，暂无法无损收回主窗口，已安全保留。",
        };
      }
      if (rec.kind === "coplanner" && liveSt?.editing === true) {
        return {
          ok: false,
          blocked: true,
          reason: "coplanner_editing_in_progress",
          userMessage:
            String(liveSt?.blockedMessage || "").trim() ||
            "当前 FlowTask 项目可能有正在编辑的内容或未关闭的弹窗，请先确认、取消或关闭后再收回主窗口。",
        };
      }
    }
    return { ok: true };
  }

  function focusAuxOnBlockedItem(auxId, item) {
    if (!auxId || !item || !item.itemKey) return;
    try {
      if (item.ownerConversationId) {
        state.setActiveConversation({
          conversationId: item.ownerConversationId,
          sourceWindowId: auxId,
          userInitiated: true,
        });
      }
      state.selectInnerTabInAux(auxId, item.itemKey);
      sendAuxSnapshot(auxId);
    } catch (_e) {}
  }

  function formatBlockedReclaimSummary({ reclaimedCount = 0, blockedItems = [] } = {}) {
    if (!Array.isArray(blockedItems) || blockedItems.length === 0) return "";
    const first = blockedItems[0];
    const label = String(first?.title || first?.itemId || "").trim();
    const detail = String(first?.userMessage || "暂不支持无损收回，已安全保留在当前窗口。").trim();
    const labeledDetail = label && !detail.includes(label) ? `「${label}」：${detail}` : detail;
    if (reclaimedCount > 0) {
      return `已将 ${reclaimedCount} 个标签页收回主窗口；${blockedItems.length} 个暂不能安全收回，已保留在当前窗口（${labeledDetail}）`;
    }
    if (blockedItems.length > 1) {
      return `共 ${blockedItems.length} 个标签页暂不能安全收回，已保留在当前窗口（${labeledDetail}）`;
    }
    return labeledDetail;
  }

  /**
   * Shared live-handoff export & safety gate used by window close, conversation
   * reclaim, and whole-window reclaim so every path enforces the exact same
   * draft/modal/conflict/timeout protections.
   */
  async function collectLiveHandoffsForAuxItems(
    auxId,
    itemsList,
    { stopOnFirstBlock = false, timeoutMs = 3500, startAccountEpoch = accountEpoch } = {},
  ) {
    const freshHandoffByKey = {};
    const blockedByKey = new Map();
    const blockedEntries = [];
    const verifiedKeys = new Set();
    const exportedEpochByKey = new Map();
    const trackersByKey = new Map();
    const registeredTrackers = [];
    let released = false;
    const releaseTrackers = () => {
      if (released) return;
      released = true;
      unregisterReclaimTrackers(registeredTrackers);
    };
    let abortedForAccountChange = false;
    const srcRec = hostWindows.get(String(auxId || "").trim());
    const canLiveQuery = Boolean(
      srcRec &&
      !srcRec.closing &&
      srcRec.supportsMultiKindHosts &&
      srcRec.ready &&
      srcRec.bw &&
      !srcRec.bw.isDestroyed(),
    );

    try {
      for (const it of itemsList || []) {
        if (accountEpoch !== startAccountEpoch) {
          abortedForAccountChange = true;
          break;
        }
        if (!it || !it.itemKey) continue;
        if (!SUPPORTED_COLLAB_KINDS.has(it.kind)) {
          const chk = validateReclaim(it);
          const entry = {
            item: it,
            ok: false,
            blocked: true,
            reason: chk.reason || "lossless_reclaim_unavailable",
            userMessage: chk.userMessage || "该标签页暂不支持无损收回，已安全保留在当前窗口。",
          };
          blockedByKey.set(it.itemKey, entry);
          blockedEntries.push(entry);
          if (stopOnFirstBlock) break;
          continue;
        }
        if (!NON_COBROWSER_KINDS.has(it.kind)) {
          const cbCheck = validateCobrowserForReclaim(it);
          if (!cbCheck.ok) {
            const entry = {
              item: it,
              ok: false,
              blocked: true,
              reason: cbCheck.reason || "cobrowser_unavailable",
              userMessage: cbCheck.userMessage || "该网页标签当前不可用，已阻止收回。",
            };
            blockedByKey.set(it.itemKey, entry);
            blockedEntries.push(entry);
            if (stopOnFirstBlock) break;
            continue;
          }
          const cbTracker = registerReclaimTracker(it.itemKey, it.kind);
          cbTracker.phase = "exported";
          registeredTrackers.push(cbTracker);
          trackersByKey.set(it.itemKey, cbTracker);
          exportedEpochByKey.set(it.itemKey, liveItemStatusEpoch.get(it.itemKey) || 0);
          verifiedKeys.add(it.itemKey);
          continue;
        }
        // C3 Fail-Closed: NEVER fall back to stale/empty liveItemStatus when aux renderer cannot
        // answer real-time export queries (unready, reloading, or static fallback shell).
        if (!canLiveQuery) {
          const isNotReady = Boolean(srcRec && !srcRec.ready && !srcRec.closing);
          const entry = {
            item: it,
            ok: false,
            blocked: true,
            reason: isNotReady ? "aux_window_not_ready" : "aux_live_export_unavailable",
            userMessage: isNotReady
              ? "辅助窗口尚未加载完成，暂无法校验未保存编辑状态，已安全保留标签页，请稍后重试。"
              : "当前窗口不支持实时校验该类型页面的编辑状态，已安全保留标签页以防丢失改动。",
          };
          blockedByKey.set(it.itemKey, entry);
          blockedEntries.push(entry);
          if (stopOnFirstBlock) break;
          continue;
        }

        const tracker = registerReclaimTracker(it.itemKey, it.kind, it.title || "");
        registeredTrackers.push(tracker);
        trackersByKey.set(it.itemKey, tracker);
        const exported = await prepareLiveHandoffFromAux(auxId, it, timeoutMs, { failClosedWhenUnready: true, phase: "initial" });
        if (accountEpoch !== startAccountEpoch) {
          abortedForAccountChange = true;
          break;
        }
        if (!exported.ok) {
          const entry = {
            item: it,
            ok: false,
            blocked: true,
            reason: exported.reason || "export_handoff_failed",
            userMessage:
              exported.userMessage ||
              "未能安全导出当前页面的实时编辑状态，已阻止收回以保护内容。",
          };
          blockedByKey.set(it.itemKey, entry);
          blockedEntries.push(entry);
          if (stopOnFirstBlock) break;
          continue;
        }
        if (
          !finalizeTrackerAfterExport(tracker, exported.handoff, {
            exportSeq: exported.exportSeq,
            exportStartSeq: exported.exportStartSeq,
            preloadInstanceId: exported.preloadInstanceId,
            hostId: auxId,
            itemTitle: it.title || "",
          })
        ) {
          const entry = {
            item: it,
            ok: false,
            blocked: true,
            reason: "stale_during_reclaim",
            userMessage: "收回校验期间页面编辑状态发生变化，已安全保留在当前窗口以防丢失改动，请确认后重试。",
          };
          blockedByKey.set(it.itemKey, entry);
          blockedEntries.push(entry);
          if (stopOnFirstBlock) break;
          continue;
        }
        exportedEpochByKey.set(it.itemKey, liveItemStatusEpoch.get(it.itemKey) || 0);
        verifiedKeys.add(it.itemKey);
        if (exported.handoff) {
          freshHandoffByKey[it.itemKey] = exported.handoff;
        }
      }

      // C2a post-collection sweep: if an earlier item genuinely mutated/opened a modal/changed
      // uncommitted content while a later item was awaiting export, invalidate its stale export
      // and safely block it instead of clobbering newer edits/modals!
      if (!abortedForAccountChange && accountEpoch === startAccountEpoch) {
        const itemsByKey = new Map();
        for (const it of itemsList || []) {
          if (it?.itemKey) itemsByKey.set(it.itemKey, it);
        }
        for (const key of [...verifiedKeys]) {
          const tracker = trackersByKey.get(key);
          const item = itemsByKey.get(key);
          let staleReason = "";
          let staleMessage = "";
          if (tracker?.tainted) {
            staleReason = "stale_during_reclaim";
            staleMessage = "收回校验期间页面编辑状态发生变化，已安全保留在当前窗口以防丢失改动，请确认后重试。";
          } else if (item && item.kind === "cobrowser") {
            const cbNow = validateCobrowserForReclaim(item);
            if (!cbNow.ok) {
              staleReason = cbNow.reason || "cobrowser_unavailable";
              staleMessage = cbNow.userMessage || "收回期间网页状态发生变化，已安全保留在当前窗口。";
            }
          }
          if (staleReason) {
            verifiedKeys.delete(key);
            delete freshHandoffByKey[key];
            const entry = {
              item: item || { itemKey: key },
              ok: false,
              blocked: true,
              reason: staleReason,
              userMessage: staleMessage,
            };
            blockedByKey.set(key, entry);
            blockedEntries.push(entry);
          }
        }
      } else {
        abortedForAccountChange = true;
      }

      return {
        freshHandoffByKey,
        blockedByKey,
        blockedEntries,
        verifiedKeys,
        exportedEpochByKey,
        trackersByKey,
        releaseTrackers,
        abortedForAccountChange,
      };
    } catch (err) {
      releaseTrackers();
      throw err;
    }
  }

  function reclaimItemToMain({ kind, itemId, ownerConversationId = "", itemKey, activateInMain = true, handoffOverride = null, forceForAccountChange = false, bypassMutationLock = false, deliveryIdOverride = "", deferDestroy = false } = {}) {
    const existing = itemKey
      ? (state.getItemByKey(itemKey) || Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === itemKey))
      : state.getItemPlacement(kind, itemId, ownerConversationId);
    if (!existing) return { ok: false, reason: "item_not_in_aux" };

    if (!forceForAccountChange && !bypassMutationLock && isAuxWindowMutating(existing.hostWindowId)) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
      };
    }

    const reclaimCheck = validateReclaim(existing, { forceForAccountChange });
    if (!reclaimCheck.ok) return reclaimCheck;

    // Ensure main window exists so reclaimed page never becomes a headless orphan!
    if (!getMainWindow()) {
      ensureMainWindowAvailable();
    }

    const carryHandoff =
      handoffOverride && typeof handoffOverride === "object"
        ? handoffOverride
        : (NON_COBROWSER_KINDS.has(existing.kind)
            ? (liveItemStatus.get(existing.itemKey)?.handoffSnapshot || consumeHandoffSnapshot(existing.itemKey))
            : null);
    liveItemStatus.delete(existing.itemKey);
    handoffSnapshots.delete(existing.itemKey);

    const auxRec = hostWindows.get(existing.hostWindowId);
    const res = state.reclaimItemToMain({ itemKey: existing.itemKey });
    if (!res.ok) return res;

    for (const emptyId of res.emptiedAuxWindowIds || []) {
      if (deferDestroy) {
        const emptyRec = hostWindows.get(emptyId);
        if (emptyRec) emptyRec.closing = true;
      } else {
        destroyAuxBrowserWindow(emptyId);
      }
    }
    if (auxRec && auxRec.bw && !auxRec.bw.isDestroyed() && hostWindows.has(existing.hostWindowId) && !auxRec.closing) {
      sendAuxSnapshot(existing.hostWindowId);
    }

    if (activateInMain && res.kind === "cobrowser" && deps?.browserView?.execCommand) {
      void deps.browserView
        .execCommand("tab.activate", { id: res.itemId }, { origin: "user", conversationId: res.ownerConversationId })
        .catch(() => {});
    }

    if (res.kind === "cobrowser") {
      try { deps?.browserView?.syncWindowZoom?.(res.itemId); } catch (_e) {}
    }
    deps?.browserView?.applyBounds?.();
    broadcastAllAuxSnapshots();
    const reclaimedList = [
      {
        itemKey: res.itemKey,
        kind: res.kind,
        itemId: res.itemId,
        ownerConversationId: res.ownerConversationId,
      },
    ];
    const handoffMap = carryHandoff ? { [res.itemKey]: carryHandoff } : null;
    const deliveryId = !forceForAccountChange
      ? recordCommittedReclaimDelivery(
          {
            auxWindowId: existing.hostWindowId,
            reclaimedItems: reclaimedList,
            reclaimHandoffByKey: handoffMap,
            activateInMain: Boolean(activateInMain),
            preferredActiveItemKey: res.itemKey,
            reclaimReason: "user-reclaim",
          },
          deliveryIdOverride,
        )
      : "";
    broadcastGlobalStateToMain({
      reclaimedItems: reclaimedList,
      ...(handoffMap ? { reclaimHandoffByKey: handoffMap } : {}),
      ...(deliveryId ? { reclaimDeliveryId: deliveryId } : {}),
      activateInMain: Boolean(activateInMain),
      reclaimReason: "user-reclaim",
    });
    if (res.itemId && !sessionCtrl?.isWriteFrozen?.()) {
      sessionCtrl?.markItemsExplicitlyClosed?.([res.itemId]);
    }
    if (!deferDestroy) {
      sessionCtrl?.persistNow?.("reclaim-item");
    }

    return { ok: true, ...res };
  }

  async function reclaimItemToMainAsync({ kind, itemId, ownerConversationId = "", itemKey, activateInMain = true } = {}) {
    const existing = itemKey
      ? (state.getItemByKey(itemKey) || Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === itemKey))
      : state.getItemPlacement(kind, itemId, ownerConversationId);
    if (!existing) return { ok: false, reason: "item_not_in_aux" };

    const hostRec = hostWindows.get(existing.hostWindowId);
    if (isAuxWindowMutating(existing.hostWindowId)) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
      };
    }

    const startAccountEpoch = accountEpoch;
    let handoffOverride = null;
    let deliveryId = "";
    const tracker = NON_COBROWSER_KINDS.has(existing.kind)
      ? registerReclaimTracker(existing.itemKey, existing.kind, existing.title || "")
      : null;
    const freezeId = `reclaim-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (hostRec) hostRec.reclaimInFlight = true;
    if (NON_COBROWSER_KINDS.has(existing.kind)) {
      setAuxReclaimFreeze(existing.hostWindowId, { active: true, reclaimId: freezeId, itemKeys: [existing.itemKey] });
    }
    try {
      if (NON_COBROWSER_KINDS.has(existing.kind)) {
        const exported = await prepareLiveHandoffFromAux(existing.hostWindowId, existing, 3500, { phase: "initial" });
        if (accountEpoch !== startAccountEpoch) {
          return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。" };
        }
        if (!exported.ok) {
          notifyAuxWindow(existing.hostWindowId, exported.userMessage);
          return exported;
        }
        if (
          !finalizeTrackerAfterExport(tracker, exported.handoff, {
            exportSeq: exported.exportSeq,
            exportStartSeq: exported.exportStartSeq,
            preloadInstanceId: exported.preloadInstanceId,
            hostId: existing.hostWindowId,
            itemTitle: existing.title || "",
          })
        ) {
          const msg = "收回校验期间页面编辑状态发生变化，已安全保留在当前窗口，请确认后重试。";
          notifyAuxWindow(existing.hostWindowId, msg);
          return { ok: false, blocked: true, reason: "stale_during_reclaim", userMessage: msg };
        }
        handoffOverride = exported.handoff;

        const mainExistedBefore = Boolean(getMainWindow());
        const mw = ensureMainWindowAvailable();
        if (!mw || mw.isDestroyed()) {
          const msg = "主窗口不可用，已安全保留标签页。";
          notifyAuxWindow(existing.hostWindowId, msg);
          return { ok: false, blocked: true, reason: "main_window_unavailable", userMessage: msg };
        }
        const needMainAck = !mainExistedBefore || isMainWindowUnloaded(mw) || mainRendererEverRegisteredAck;
        if (needMainAck) {
          const readyRes = await waitForMainRendererReady(mw, 4500);
          if (accountEpoch !== startAccountEpoch) {
            return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。" };
          }
          if (!readyRes.ok) {
            const msg = "主窗口尚未就绪，已安全保留标签页，请稍后重试。";
            notifyAuxWindow(existing.hostWindowId, msg);
            return { ok: false, blocked: true, reason: "main_window_not_ready", userMessage: msg };
          }
          const peekSnap =
            handoffOverride ||
            liveItemStatus.get(existing.itemKey)?.handoffSnapshot ||
            handoffSnapshots.get(existing.itemKey)?.data ||
            null;
          const ackRes = await stageAndAckReclaimDeliveryToMain(mw, {
            auxWindowId: existing.hostWindowId,
            items: [existing],
            reclaimHandoffByKey: peekSnap ? { [existing.itemKey]: peekSnap } : {},
            startAccountEpoch,
            timeoutMs: 3500,
          });
          if (accountEpoch !== startAccountEpoch) {
            abortStagedReclaimDelivery(mw, ackRes?.deliveryId);
            return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。" };
          }
          if (!ackRes.ok) {
            const msg = "主窗口未确认接收页面草稿，已安全保留标签页，请稍后重试。";
            notifyAuxWindow(existing.hostWindowId, msg);
            return { ok: false, blocked: true, reason: ackRes.reason || "main_window_ack_timeout", userMessage: msg };
          }
          deliveryId = ackRes.deliveryId;
        }

        // Pre-commit final live verification + atomic commit while aux renderer is blocked in sendSync!
        const srcRecForVerify = hostWindows.get(existing.hostWindowId);
        if (srcRecForVerify && srcRecForVerify.supportsMultiKindHosts && srcRecForVerify.ready) {
          const finalCheck = await verifyItemsLiveBeforeCommit(
            existing.hostWindowId,
            [existing],
            new Map([[existing.itemKey, tracker]]),
            {
              startAccountEpoch,
              timeoutMs: 3500,
              onAtomicCommit: ({ driftedByKey }) => {
                const drifted = driftedByKey.get(existing.itemKey);
                if (drifted || tracker?.tainted) {
                  if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
                  const msg = drifted?.userMessage || "收回期间页面编辑状态发生变化，已安全保留在当前窗口，请确认后重试。";
                  notifyAuxWindow(existing.hostWindowId, msg);
                  return {
                    committed: false,
                    terminalDestroy: false,
                    reclaimedKeys: [],
                    unlockKeys: [existing.itemKey],
                    deferDestroyTasks: [],
                    result: { ok: false, blocked: true, reason: drifted?.reason || "stale_during_reclaim", userMessage: msg },
                  };
                }
                const committedRes = reclaimItemToMain({
                  itemKey: existing.itemKey,
                  activateInMain,
                  handoffOverride,
                  bypassMutationLock: true,
                  deliveryIdOverride: deliveryId,
                  deferDestroy: true,
                });
                const emptied = Array.isArray(committedRes?.emptiedAuxWindowIds) ? committedRes.emptiedAuxWindowIds : [];
                return {
                  committed: Boolean(committedRes?.ok),
                  terminalDestroy: emptied.includes(existing.hostWindowId),
                  reclaimedKeys: committedRes?.ok ? [existing.itemKey] : [],
                  unlockKeys: committedRes?.ok ? [] : [existing.itemKey],
                  deferDestroyTasks: [
                    ...(committedRes?.ok ? [() => sessionCtrl?.persistNow?.("reclaim-item")] : []),
                    ...emptied.map((id) => () => destroyAuxBrowserWindow(id)),
                  ],
                  result: committedRes,
                };
              },
            },
          );
          if (finalCheck.abortedForAccountChange) {
            if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
            return { ok: false, blocked: true, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。" };
          }
          if (finalCheck.auxClosing) {
            if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
            return { ok: false, blocked: false, reason: "aux_closing" };
          }
          if (finalCheck.atomicCommitted) {
            return finalCheck.commitResult;
          }
          const drifted = finalCheck.driftedByKey.get(existing.itemKey);
          if (drifted || tracker?.tainted) {
            if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
            const msg = drifted?.userMessage || "收回期间页面编辑状态发生变化，已安全保留在当前窗口，请确认后重试。";
            notifyAuxWindow(existing.hostWindowId, msg);
            return { ok: false, blocked: true, reason: drifted?.reason || "stale_during_reclaim", userMessage: msg };
          }
        } else if (tracker?.tainted) {
          if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
          const msg = "收回期间页面编辑状态发生变化，已安全保留在当前窗口，请确认后重试。";
          notifyAuxWindow(existing.hostWindowId, msg);
          return { ok: false, blocked: true, reason: "stale_during_reclaim", userMessage: msg };
        }
      }
      return reclaimItemToMain({
        itemKey: existing.itemKey,
        activateInMain,
        handoffOverride,
        bypassMutationLock: true,
        deliveryIdOverride: deliveryId,
      });
    } finally {
      if (NON_COBROWSER_KINDS.has(existing.kind)) {
        setAuxReclaimFreeze(existing.hostWindowId, { active: false, reclaimId: freezeId, itemKeys: [] });
      }
      if (tracker) unregisterReclaimTrackers([tracker]);
      if (hostRec) hostRec.reclaimInFlight = false;
    }
  }

  async function reclaimConversationToMainAsync({ auxWindowId, conversationId, activateInMain = true } = {}) {
    const auxId = String(auxWindowId || "").trim();
    const convId = String(conversationId || "").trim();
    if (!auxId || !convId) {
      return { ok: false, reason: "invalid_args", reclaimed: [], blockedItems: [] };
    }
    const hostRec = hostWindows.get(auxId);
    if (isAuxWindowMutating(auxId) || shuttingDown) {
      return {
        ok: false,
        blocked: true,
        partial: false,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
        reclaimed: [],
        blockedItems: [],
      };
    }
    const fullLayout = state.getAuxWindowFullLayout(auxId);
    const itemsInConv = fullLayout?.itemsByConv?.[convId] || [];
    const inspectedKeys = new Set(itemsInConv.map((it) => it?.itemKey).filter(Boolean));
    const startAccountEpoch = accountEpoch;
    const freezeId = `reclaim-conv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (hostRec) hostRec.reclaimInFlight = true;
    setAuxReclaimFreeze(auxId, { active: true, reclaimId: freezeId, itemKeys: [...inspectedKeys] });
    let collected = null;
    try {
      collected = await collectLiveHandoffsForAuxItems(auxId, itemsInConv, {
        stopOnFirstBlock: false,
        timeoutMs: 3500,
        startAccountEpoch,
      });
      if (accountEpoch !== startAccountEpoch || collected.abortedForAccountChange) {
        return {
          ok: false,
          blocked: true,
          partial: false,
          reason: "account_changed_during_reclaim",
          userMessage: "登录账号已切换，已取消本次收回操作，请重试。",
          reclaimed: [],
          blockedItems: [],
        };
      }
      const { freshHandoffByKey, blockedByKey, blockedEntries, verifiedKeys, trackersByKey } = collected;
      if (blockedByKey.size > 0 && blockedByKey.size === itemsInConv.length) {
        const first = blockedEntries[0];
        const msg = formatBlockedReclaimSummary({
          reclaimedCount: 0,
          blockedItems: blockedEntries.map((e) => ({
            itemKey: e.item.itemKey,
            itemId: e.item.itemId,
            title: e.item.title,
            reason: e.reason,
            userMessage: e.userMessage,
          })),
        });
        focusAuxOnBlockedItem(auxId, first.item);
        notifyAuxWindow(auxId, msg);
        return {
          ok: false,
          blocked: true,
          partial: false,
          reason: first.reason,
          userMessage: msg,
          reclaimed: [],
          blockedItems: blockedEntries.map((e) => ({
            itemKey: e.item.itemKey,
            kind: e.item.kind,
            itemId: e.item.itemId,
            ownerConversationId: e.item.ownerConversationId,
            title: e.item.title,
            reason: e.reason,
            userMessage: e.userMessage,
          })),
        };
      }

      const eligibleNonBrowser = itemsInConv.filter(
        (it) => it && NON_COBROWSER_KINDS.has(it.kind) && verifiedKeys.has(it.itemKey) && !blockedByKey.has(it.itemKey),
      );
      const mainExistedBefore = Boolean(getMainWindow());
      const mw = ensureMainWindowAvailable();
      if (!mw || mw.isDestroyed()) {
        const msg = "主窗口不可用，已安全保留当前窗口内所有标签页。";
        notifyAuxWindow(auxId, msg);
        return { ok: false, blocked: true, partial: false, reason: "main_window_unavailable", userMessage: msg, reclaimed: [], blockedItems: [] };
      }
      let deliveryId = "";
      const needMainAck = eligibleNonBrowser.length > 0 && (!mainExistedBefore || isMainWindowUnloaded(mw) || mainRendererEverRegisteredAck);
      if (needMainAck || !mainExistedBefore || isMainWindowUnloaded(mw)) {
        const readyRes = await waitForMainRendererReady(mw, 4500);
        if (accountEpoch !== startAccountEpoch) {
          return { ok: false, blocked: true, partial: false, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。", reclaimed: [], blockedItems: [] };
        }
        if (!readyRes.ok) {
          const msg = "主窗口尚未就绪，暂不能安全收回标签页，已保留在当前窗口，请稍后重试。";
          notifyAuxWindow(auxId, msg);
          return { ok: false, blocked: true, partial: false, reason: "main_window_not_ready", userMessage: msg, reclaimed: [], blockedItems: [] };
        }
      }
      if (needMainAck) {
        const stagedHandoffs = {};
        for (const it of eligibleNonBrowser) {
          const snap =
            freshHandoffByKey[it.itemKey] ||
            liveItemStatus.get(it.itemKey)?.handoffSnapshot ||
            handoffSnapshots.get(it.itemKey)?.data ||
            null;
          if (snap) stagedHandoffs[it.itemKey] = snap;
        }
        const ackRes = await stageAndAckReclaimDeliveryToMain(mw, {
          auxWindowId: auxId,
          items: eligibleNonBrowser,
          reclaimHandoffByKey: stagedHandoffs,
          startAccountEpoch,
          timeoutMs: 3500,
        });
        if (accountEpoch !== startAccountEpoch) {
          abortStagedReclaimDelivery(mw, ackRes?.deliveryId);
          return { ok: false, blocked: true, partial: false, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。", reclaimed: [], blockedItems: [] };
        }
        if (!ackRes.ok) {
          const msg = "主窗口未确认接收页面草稿，已安全保留当前窗口内所有标签页，请稍后重试。";
          notifyAuxWindow(auxId, msg);
          return { ok: false, blocked: true, partial: false, reason: ackRes.reason || "main_window_ack_timeout", userMessage: msg, reclaimed: [], blockedItems: [] };
        }
        deliveryId = ackRes.deliveryId;
      }

      const finalizeConversationCommitSync = (convDriftedByKey, { deferDestroy = false } = {}) => {
        const droppedStagedKeys = [];
        for (const key of [...verifiedKeys]) {
          const tracker = trackersByKey.get(key);
          const drifted = convDriftedByKey.get(key);
          const item = itemsInConv.find((x) => x?.itemKey === key);
          let staleReason = "";
          let staleMessage = "";
          if (tracker?.tainted || drifted) {
            staleReason = drifted?.reason || "stale_during_reclaim";
            staleMessage = drifted?.userMessage || "收回期间页面编辑状态发生变化，已安全保留在当前窗口，请确认后重试。";
          } else if (item && item.kind === "cobrowser") {
            const cbNow = validateCobrowserForReclaim(item);
            if (!cbNow.ok) {
              staleReason = cbNow.reason || "cobrowser_unavailable";
              staleMessage = cbNow.userMessage || "收回期间网页状态发生变化，已安全保留在当前窗口。";
            }
          }
          if (staleReason) {
            verifiedKeys.delete(key);
            delete freshHandoffByKey[key];
            droppedStagedKeys.push(key);
            const entry = {
              item: item || { itemKey: key },
              ok: false,
              blocked: true,
              reason: staleReason,
              userMessage: staleMessage,
            };
            blockedByKey.set(key, entry);
            blockedEntries.push(entry);
          }
        }
        // B2: If any staged key was invalidated post-ACK, abort the old multi-key staged delivery
        // so the partial commit issues a fresh deliveryId containing ONLY actually-reclaimed items!
        if (droppedStagedKeys.length > 0 && deliveryId) {
          abortStagedReclaimDelivery(mw, deliveryId);
          deliveryId = "";
        }

        if (verifiedKeys.size === 0) {
          if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
          const first = blockedEntries[0];
          const msg = formatBlockedReclaimSummary({
            reclaimedCount: 0,
            blockedItems: blockedEntries.map((e) => ({
              itemKey: e.item.itemKey,
              itemId: e.item.itemId,
              title: e.item.title,
              reason: e.reason,
              userMessage: e.userMessage,
            })),
          });
          if (first?.item) focusAuxOnBlockedItem(auxId, first.item);
          notifyAuxWindow(auxId, msg);
          return {
            committed: false,
            terminalDestroy: false,
            reclaimedKeys: [],
            unlockKeys: convVerifyItems.map((it) => it.itemKey),
            deferDestroyTasks: [],
            result: {
              ok: false,
              blocked: true,
              partial: false,
              reason: first?.reason || "reclaim_blocked",
              userMessage: msg,
              reclaimed: [],
              blockedItems: blockedEntries.map((e) => ({
                itemKey: e.item.itemKey,
                kind: e.item.kind,
                itemId: e.item.itemId,
                ownerConversationId: e.item.ownerConversationId,
                title: e.item.title,
                reason: e.reason,
                userMessage: e.userMessage,
              })),
            },
          };
        }

        const res = reclaimConversationToMain({
          auxWindowId: auxId,
          conversationId: convId,
          activateInMain,
          freshHandoffByKey,
          verifiedKeys,
          bypassMutationLock: true,
          deliveryIdOverride: deliveryId,
          deferDestroy,
          extraCanReclaim: (rec) => {
            if (blockedByKey.has(rec.itemKey)) return blockedByKey.get(rec.itemKey);
            if (!inspectedKeys.has(rec.itemKey)) {
              return {
                ok: false,
                blocked: true,
                reason: "item_added_during_reclaim",
                userMessage: "收回期间新移入的标签页尚未完成状态校验，已安全保留在当前窗口，请再次点击收回。",
              };
            }
            if (!verifiedKeys.has(rec.itemKey)) {
              return {
                ok: false,
                blocked: true,
                reason: "reclaim_unverified",
                userMessage: "该标签页未能通过实时校验，已安全保留在当前窗口。",
              };
            }
            return { ok: true };
          },
        });
        if (res?.blocked) {
          const msg = formatBlockedReclaimSummary({
            reclaimedCount: (res.reclaimed || []).length,
            blockedItems: res.blockedItems || [],
          });
          if (msg) res.userMessage = msg;
          const firstBlocked = blockedEntries[0]?.item || res.blockedItems?.[0];
          if (firstBlocked) focusAuxOnBlockedItem(auxId, firstBlocked);
          notifyAuxWindow(auxId, res.userMessage);
        }
        const reclaimedKeys = (res?.reclaimed || []).map((it) => it?.itemKey).filter(Boolean);
        const reclaimedSet = new Set(reclaimedKeys);
        const emptied = Array.isArray(res?.emptiedAuxWindowIds) ? res.emptiedAuxWindowIds : [];
        return {
          committed: reclaimedKeys.length > 0,
          terminalDestroy: emptied.includes(auxId),
          reclaimedKeys,
          unlockKeys: convVerifyItems.map((it) => it.itemKey).filter((k) => !reclaimedSet.has(k)),
          deferDestroyTasks: deferDestroy
            ? [
                ...(reclaimedKeys.length > 0 ? [() => sessionCtrl?.persistNow?.("reclaim-conversation")] : []),
                ...emptied.map((id) => () => destroyAuxBrowserWindow(id)),
              ]
            : [],
          result: res,
        };
      };

      // F4 / G1a: Always run pre-commit final live verification + atomic commit while aux renderer
      // is physically blocked in sendSync, regardless of `needMainAck`!
      const convVerifyItems = eligibleNonBrowser.filter((it) => verifiedKeys.has(it.itemKey));
      if (convVerifyItems.length > 0) {
        const finalCheck = await verifyItemsLiveBeforeCommit(auxId, convVerifyItems, trackersByKey, {
          startAccountEpoch,
          timeoutMs: 3500,
          onAtomicCommit: ({ driftedByKey }) => finalizeConversationCommitSync(driftedByKey, { deferDestroy: true }),
        });
        if (finalCheck.abortedForAccountChange) {
          if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
          return { ok: false, blocked: true, partial: false, reason: "account_changed_during_reclaim", userMessage: "登录账号已切换，已取消收回操作。", reclaimed: [], blockedItems: [] };
        }
        if (finalCheck.auxClosing) {
          if (deliveryId) abortStagedReclaimDelivery(mw, deliveryId);
          return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
        }
        if (finalCheck.atomicCommitted) {
          return finalCheck.commitResult;
        }
        return finalizeConversationCommitSync(finalCheck.driftedByKey, { deferDestroy: false }).result;
      }
      return finalizeConversationCommitSync(new Map(), { deferDestroy: false }).result;
    } finally {
      setAuxReclaimFreeze(auxId, { active: false, reclaimId: freezeId, itemKeys: [] });
      collected?.releaseTrackers?.();
      if (hostRec) hostRec.reclaimInFlight = false;
    }
  }

  function reclaimConversationToMain({
    auxWindowId,
    conversationId,
    activateInMain = true,
    freshHandoffByKey = null,
    extraCanReclaim = null,
    verifiedKeys = null,
    bypassMutationLock = false,
    deliveryIdOverride = "",
    deferDestroy = false,
  } = {}) {
    const auxId = String(auxWindowId || "").trim();
    const convId = String(conversationId || "").trim();
    if (!auxId || !convId) {
      return { ok: false, reason: "invalid_args", reclaimed: [], blockedItems: [] };
    }
    if (!bypassMutationLock && isAuxWindowMutating(auxId)) {
      return {
        ok: false,
        blocked: true,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
        reclaimed: [],
        blockedItems: [],
      };
    }
    const auxSnapBefore = state.getAuxWindowSnapshot(auxId);
    if (!auxSnapBefore || !auxSnapBefore.conversations.some((c) => c.conversationId === convId)) {
      return { ok: false, reason: "conversation_not_in_aux", reclaimed: [], blockedItems: [] };
    }

    if (!getMainWindow()) {
      ensureMainWindowAvailable();
    }

    const res = state.reclaimConversationInAux(auxId, convId, {
      canReclaimItem: (rec) => {
        if (typeof extraCanReclaim === "function") {
          const ex = extraCanReclaim(rec);
          if (ex && !ex.ok) return ex;
        }
        return validateReclaim(rec, { liveVerified: Boolean(verifiedKeys?.has?.(rec.itemKey)) });
      },
    });
    if (!res.reclaimed?.length && res.blocked) {
      return res;
    }

    const reclaimHandoffByKey = {};
    for (const item of res.reclaimed || []) {
      if (!NON_COBROWSER_KINDS.has(item.kind)) continue;
      const liveSnap =
        (freshHandoffByKey && Object.prototype.hasOwnProperty.call(freshHandoffByKey, item.itemKey)
          ? freshHandoffByKey[item.itemKey]
          : null) ||
        liveItemStatus.get(item.itemKey)?.handoffSnapshot ||
        consumeHandoffSnapshot(item.itemKey);
      if (liveSnap) reclaimHandoffByKey[item.itemKey] = liveSnap;
      liveItemStatus.delete(item.itemKey);
      handoffSnapshots.delete(item.itemKey);
    }

    for (const emptyId of res.emptiedAuxWindowIds || []) {
      if (deferDestroy) {
        const emptyRec = hostWindows.get(emptyId);
        if (emptyRec) emptyRec.closing = true;
      } else {
        destroyAuxBrowserWindow(emptyId);
      }
    }

    const reclaimed = res.reclaimed || [];
    if (reclaimed.length > 0) {
      if (activateInMain && deps?.browserView?.execCommand) {
        const preferredInConv =
          (res.previousActiveItemKey ? reclaimed.find((r) => r.itemKey === res.previousActiveItemKey) : null) ||
          reclaimed[0];
        if (preferredInConv && preferredInConv.kind === "cobrowser") {
          void deps.browserView
            .execCommand(
              "tab.activate",
              { id: preferredInConv.itemId },
              { origin: "user", conversationId: preferredInConv.ownerConversationId },
            )
            .catch(() => {});
        }
      }
      for (const item of reclaimed) {
        if (item.kind === "cobrowser") {
          try { deps?.browserView?.syncWindowZoom?.(item.itemId); } catch (_e) {}
        }
      }
      deps?.browserView?.applyBounds?.();
      broadcastAllAuxSnapshots();
      const deliveryId = recordCommittedReclaimDelivery(
        {
          auxWindowId: auxId,
          reclaimedItems: reclaimed,
          reclaimHandoffByKey,
          activateInMain: Boolean(activateInMain),
          preferredActiveItemKey: res.previousActiveItemKey || "",
          reclaimReason: "user-reclaim-conversation",
        },
        deliveryIdOverride,
      );
      broadcastGlobalStateToMain({
        reclaimedItems: reclaimed,
        ...(Object.keys(reclaimHandoffByKey).length > 0 ? { reclaimHandoffByKey } : {}),
        ...(deliveryId ? { reclaimDeliveryId: deliveryId } : {}),
        activateInMain: Boolean(activateInMain),
        preferredActiveItemKey: res.previousActiveItemKey || "",
        reclaimReason: "user-reclaim-conversation",
      });
      if (!sessionCtrl?.isWriteFrozen?.()) {
        const reclaimedIds = reclaimed.map((it) => it?.itemId).filter(Boolean);
        if (reclaimedIds.length > 0) sessionCtrl?.markItemsExplicitlyClosed?.(reclaimedIds);
      }
      if (!deferDestroy) {
        sessionCtrl?.persistNow?.("reclaim-conversation");
      }
    }

    return res;
  }

  /**
   * Reclaim ALL eligible tabs (across every conversation and every modality)
   * hosted by a single auxiliary window back to `main` under each item's
   * original `ownerConversationId`.
   * - Preserves live `WebContentsView` for all CoBrowser tabs (zero reload).
   * - Performs real-time live handoff export for CoCoder / FlowDoc / FlowTask.
   * - Fail-closed when aux renderer is unready/unsupported (C3), when main
   *   window is unready or does not ACK staged handoffs (C1), or when item
   *   state/account epoch changes mid-reclaim (C2).
   * - Any item that cannot safely migrate is preserved inside the aux window
   *   (never closed or destroyed) with a clear user-facing summary; the aux
   *   window closes automatically ONLY when all items are reclaimed.
   */
  async function reclaimWindowToMainAsync({ auxWindowId, activateInMain = true } = {}) {
    const auxId = String(auxWindowId || "").trim();
    if (!auxId) {
      return { ok: false, blocked: false, partial: false, reason: "invalid_args", reclaimed: [], blockedItems: [] };
    }
    const hostRec = hostWindows.get(auxId);
    if (hostRec?.closing || shuttingDown) {
      return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
    }
    if (isAuxWindowMutating(auxId)) {
      return {
        ok: false,
        blocked: true,
        partial: false,
        reason: "reclaim_in_progress",
        userMessage: "正在校验并收回标签页，请稍候。",
        reclaimed: [],
        blockedItems: [],
      };
    }

    const fullLayout = state.getAuxWindowFullLayout(auxId);
    if (!fullLayout) {
      return { ok: false, blocked: false, partial: false, reason: "aux_not_found", reclaimed: [], blockedItems: [] };
    }

    const allItems = [];
    for (const cid of fullLayout.convOrder || []) {
      for (const it of fullLayout.itemsByConv?.[cid] || []) {
        if (it && it.itemKey) allItems.push(it);
      }
    }
    if (allItems.length === 0) {
      return { ok: true, blocked: false, partial: false, auxWindowId: auxId, reclaimed: [], blockedItems: [], emptiedAuxWindowIds: [] };
    }

    const startAccountEpoch = accountEpoch;
    const freezeId = `reclaim-win-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-reclaim-window"); } catch (_e) {}
    if (hostRec) hostRec.reclaimInFlight = true;
    setAuxReclaimFreeze(auxId, { active: true, reclaimId: freezeId, itemKeys: allItems.map((it) => it.itemKey) });
    let stagedDeliveryId = "";
    let stagedMw = null;
    let collected = null;
    try {
      const inspectedKeys = new Set(allItems.map((it) => it.itemKey));
      collected = await collectLiveHandoffsForAuxItems(auxId, allItems, {
        stopOnFirstBlock: false,
        timeoutMs: 3500,
        startAccountEpoch,
      });
      if (accountEpoch !== startAccountEpoch || collected.abortedForAccountChange) {
        const msg = "登录账号已切换，已取消本次收回操作，请重试。";
        notifyAuxWindow(auxId, msg);
        return {
          ok: false,
          blocked: true,
          partial: false,
          reason: "account_changed_during_reclaim",
          userMessage: msg,
          reclaimed: [],
          blockedItems: [],
        };
      }
      if (hostRec?.closing || shuttingDown) {
        return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
      }

      const { freshHandoffByKey, blockedByKey, blockedEntries, verifiedKeys, trackersByKey } = collected;
      const eligibleItems = allItems.filter((it) => verifiedKeys.has(it.itemKey) && !blockedByKey.has(it.itemKey));

      if (eligibleItems.length === 0) {
        const blockedList = blockedEntries.map((e) => ({
          itemKey: e.item.itemKey,
          kind: e.item.kind,
          itemId: e.item.itemId,
          ownerConversationId: e.item.ownerConversationId,
          title: e.item.title,
          reason: e.reason,
          userMessage: e.userMessage,
        }));
        const msg = formatBlockedReclaimSummary({ reclaimedCount: 0, blockedItems: blockedList });
        if (blockedEntries[0]?.item) focusAuxOnBlockedItem(auxId, blockedEntries[0].item);
        notifyAuxWindow(auxId, msg);
        return {
          ok: false,
          blocked: true,
          partial: false,
          auxWindowId: auxId,
          reason: blockedEntries[0]?.reason || "reclaim_blocked",
          userMessage: msg,
          reclaimed: [],
          blockedItems: blockedList,
          emptiedAuxWindowIds: [],
        };
      }

      // C1: Ensure main window exists, is ready, and explicitly ACKs non-browser handoffs
      // BEFORE removing any items from state or destroying the aux window!
      const mainExistedBefore = Boolean(getMainWindow());
      const mw = ensureMainWindowAvailable();
      if (!mw || mw.isDestroyed()) {
        const msg = "主窗口不可用，已安全保留当前窗口内所有标签页。";
        notifyAuxWindow(auxId, msg);
        return {
          ok: false,
          blocked: true,
          partial: false,
          auxWindowId: auxId,
          reason: "main_window_unavailable",
          userMessage: msg,
          reclaimed: [],
          blockedItems: eligibleItems.map((it) => ({
            itemKey: it.itemKey,
            kind: it.kind,
            itemId: it.itemId,
            ownerConversationId: it.ownerConversationId,
            title: it.title,
            reason: "main_window_unavailable",
            userMessage: msg,
          })),
          emptiedAuxWindowIds: [],
        };
      }

      const eligibleNonBrowser = eligibleItems.filter((it) => NON_COBROWSER_KINDS.has(it.kind));
      const requireMainReady = eligibleNonBrowser.length > 0 || !mainExistedBefore || isMainWindowUnloaded(mw);
      if (requireMainReady) {
        const readyRes = await waitForMainRendererReady(mw, 4500);
        if (accountEpoch !== startAccountEpoch) {
          return {
            ok: false,
            blocked: true,
            partial: false,
            reason: "account_changed_during_reclaim",
            userMessage: "登录账号已切换，已取消本次收回操作，请重试。",
            reclaimed: [],
            blockedItems: [],
          };
        }
        if (hostRec?.closing || shuttingDown) {
          return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
        }
        if (!readyRes.ok) {
          const msg = "主窗口尚未就绪并确认接收页面状态，已安全保留当前窗口内所有标签页，请稍后重试。";
          notifyAuxWindow(auxId, msg);
          return {
            ok: false,
            blocked: true,
            partial: false,
            auxWindowId: auxId,
            reason: readyRes.reason || "main_window_not_ready",
            userMessage: msg,
            reclaimed: [],
            blockedItems: eligibleItems.map((it) => ({
              itemKey: it.itemKey,
              kind: it.kind,
              itemId: it.itemId,
              ownerConversationId: it.ownerConversationId,
              title: it.title,
              reason: readyRes.reason || "main_window_not_ready",
              userMessage: msg,
            })),
            emptiedAuxWindowIds: [],
          };
        }
      }

      if (eligibleNonBrowser.length > 0) {
        const stagedHandoffByKey = {};
        for (const it of eligibleNonBrowser) {
          const snap =
            (Object.prototype.hasOwnProperty.call(freshHandoffByKey, it.itemKey)
              ? freshHandoffByKey[it.itemKey]
              : null) ||
            liveItemStatus.get(it.itemKey)?.handoffSnapshot ||
            handoffSnapshots.get(it.itemKey)?.data ||
            null;
          if (snap) stagedHandoffByKey[it.itemKey] = snap;
        }
        stagedMw = mw;
        const ackRes = await stageAndAckReclaimDeliveryToMain(mw, {
          auxWindowId: auxId,
          items: eligibleNonBrowser,
          reclaimHandoffByKey: stagedHandoffByKey,
          startAccountEpoch,
          timeoutMs: 3500,
        });
        if (accountEpoch !== startAccountEpoch) {
          abortStagedReclaimDelivery(mw, ackRes?.deliveryId);
          return {
            ok: false,
            blocked: true,
            partial: false,
            reason: "account_changed_during_reclaim",
            userMessage: "登录账号已切换，已取消本次收回操作，请重试。",
            reclaimed: [],
            blockedItems: [],
          };
        }
        if (hostRec?.closing || shuttingDown) {
          abortStagedReclaimDelivery(mw, ackRes?.deliveryId);
          return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
        }
        if (!ackRes.ok) {
          const msg = "主窗口未确认接收页面草稿，已安全保留当前窗口内所有标签页，请稍后重试。";
          notifyAuxWindow(auxId, msg);
          return {
            ok: false,
            blocked: true,
            partial: false,
            auxWindowId: auxId,
            reason: ackRes.reason || "main_window_ack_timeout",
            userMessage: msg,
            reclaimed: [],
            blockedItems: eligibleItems.map((it) => ({
              itemKey: it.itemKey,
              kind: it.kind,
              itemId: it.itemId,
              ownerConversationId: it.ownerConversationId,
              title: it.title,
              reason: ackRes.reason || "main_window_ack_timeout",
              userMessage: msg,
            })),
            emptiedAuxWindowIds: [],
          };
        }
        stagedDeliveryId = ackRes.deliveryId;
      }

      const finalizeWindowCommitSync = (finalDriftedByKey, { deferDestroy = false } = {}) => {
        // Final C2a post-ACK mutation, live final-verify & CoBrowser re-check right before committing!
        const droppedAfterAckKeys = [];
        for (const key of [...verifiedKeys]) {
          const tracker = trackersByKey.get(key);
          const drifted = finalDriftedByKey.get(key);
          const item = allItems.find((x) => x.itemKey === key);
          let staleReason = "";
          let staleMessage = "";
          if (drifted || tracker?.tainted) {
            staleReason = drifted?.reason || "stale_during_reclaim";
            staleMessage = drifted?.userMessage || "收回校验期间页面编辑状态发生变化，已安全保留在当前窗口以防丢失改动，请确认后重试。";
          } else if (item && item.kind === "cobrowser") {
            const cbNow = validateCobrowserForReclaim(item);
            if (!cbNow.ok) {
              staleReason = cbNow.reason || "cobrowser_unavailable";
              staleMessage = cbNow.userMessage || "收回期间网页状态发生变化，已安全保留在当前窗口。";
            }
          }
          if (staleReason) {
            verifiedKeys.delete(key);
            delete freshHandoffByKey[key];
            droppedAfterAckKeys.push(key);
            const entry = {
              item: item || { itemKey: key },
              ok: false,
              blocked: true,
              reason: staleReason,
              userMessage: staleMessage,
            };
            blockedByKey.set(key, entry);
            blockedEntries.push(entry);
          }
        }
        // B2: If any staged key was dropped post-ACK, abort the old multi-key staged delivery BEFORE
        // committing remaining items so blocked items' stale handoffs can NEVER merge into mainWin!
        if (droppedAfterAckKeys.length > 0 && stagedDeliveryId) {
          abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
          stagedDeliveryId = "";
        }

        if (verifiedKeys.size === 0) {
          if (stagedDeliveryId) abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
          const blockedList = blockedEntries.map((e) => ({
            itemKey: e.item.itemKey,
            kind: e.item.kind,
            itemId: e.item.itemId,
            ownerConversationId: e.item.ownerConversationId,
            title: e.item.title,
            reason: e.reason,
            userMessage: e.userMessage,
          }));
          const msg = formatBlockedReclaimSummary({ reclaimedCount: 0, blockedItems: blockedList });
          if (blockedEntries[0]?.item) focusAuxOnBlockedItem(auxId, blockedEntries[0].item);
          notifyAuxWindow(auxId, msg);
          return {
            committed: false,
            terminalDestroy: false,
            reclaimedKeys: [],
            unlockKeys: nonBrowserToFinalVerify.map((it) => it.itemKey),
            deferDestroyTasks: [],
            result: {
              ok: false,
              blocked: true,
              partial: false,
              auxWindowId: auxId,
              reason: blockedEntries[0]?.reason || "reclaim_blocked",
              userMessage: msg,
              reclaimed: [],
              blockedItems: blockedList,
              emptiedAuxWindowIds: [],
            },
          };
        }

        const res = reclaimWindowToMain({
          auxWindowId: auxId,
          activateInMain,
          freshHandoffByKey,
          verifiedKeys,
          bypassMutationLock: true,
          deliveryIdOverride: stagedDeliveryId,
          deferDestroy,
          extraCanReclaim: (rec) => {
            if (blockedByKey.has(rec.itemKey)) return blockedByKey.get(rec.itemKey);
            // C2b: Block ANY newly added item (all kinds including cobrowser!) during in-flight reclaim.
            if (!inspectedKeys.has(rec.itemKey)) {
              return {
                ok: false,
                blocked: true,
                reason: "item_added_during_reclaim",
                userMessage: "收回期间新移入的标签页尚未完成状态校验，已安全保留在当前窗口，请再次点击收回。",
              };
            }
            if (!verifiedKeys.has(rec.itemKey)) {
              return {
                ok: false,
                blocked: true,
                reason: "reclaim_unverified",
                userMessage: "该标签页未能通过实时校验，已安全保留在当前窗口。",
              };
            }
            return { ok: true };
          },
        });
        if (!res?.reclaimed?.length && stagedDeliveryId) {
          abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
        }

        if (res?.blocked) {
          const msg = formatBlockedReclaimSummary({
            reclaimedCount: (res.reclaimed || []).length,
            blockedItems: res.blockedItems || [],
          });
          if (msg) res.userMessage = msg;
          const firstBlocked = blockedEntries[0]?.item || res.blockedItems?.[0];
          if (firstBlocked) focusAuxOnBlockedItem(auxId, firstBlocked);
          notifyAuxWindow(auxId, res.userMessage);
        }
        const reclaimedKeys = (res?.reclaimed || []).map((it) => it?.itemKey).filter(Boolean);
        const reclaimedSet = new Set(reclaimedKeys);
        const emptied = Array.isArray(res?.emptiedAuxWindowIds) ? res.emptiedAuxWindowIds : [];
        return {
          committed: reclaimedKeys.length > 0,
          terminalDestroy: emptied.includes(auxId),
          reclaimedKeys,
          unlockKeys: nonBrowserToFinalVerify.map((it) => it.itemKey).filter((k) => !reclaimedSet.has(k)),
          deferDestroyTasks: deferDestroy
            ? [
                ...(reclaimedKeys.length > 0 ? [() => sessionCtrl?.persistNow?.("reclaim-window")] : []),
                ...emptied.map((id) => () => destroyAuxBrowserWindow(id)),
              ]
            : [],
          result: res,
        };
      };

      // G1a / D2b / Async CRDT Pre-Commit Final Live Verification + Atomic Sync Commit right AFTER Stage ACK!
      const nonBrowserToFinalVerify = eligibleNonBrowser.filter((it) => verifiedKeys.has(it.itemKey));
      if (nonBrowserToFinalVerify.length > 0) {
        const finalCheck = await verifyItemsLiveBeforeCommit(auxId, nonBrowserToFinalVerify, trackersByKey, {
          startAccountEpoch,
          timeoutMs: 3500,
          onAtomicCommit: ({ driftedByKey }) => finalizeWindowCommitSync(driftedByKey, { deferDestroy: true }),
        });
        if (finalCheck.abortedForAccountChange) {
          if (stagedDeliveryId) abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
          return {
            ok: false,
            blocked: true,
            partial: false,
            reason: "account_changed_during_reclaim",
            userMessage: "登录账号已切换，已取消本次收回操作，请重试。",
            reclaimed: [],
            blockedItems: [],
          };
        }
        if (finalCheck.auxClosing) {
          if (stagedDeliveryId) abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
          return { ok: false, blocked: false, partial: false, reason: "aux_closing", reclaimed: [], blockedItems: [] };
        }
        if (finalCheck.atomicCommitted) {
          return finalCheck.commitResult;
        }
        return finalizeWindowCommitSync(finalCheck.driftedByKey, { deferDestroy: false }).result;
      }
      return finalizeWindowCommitSync(new Map(), { deferDestroy: false }).result;
    } catch (_err) {
      if (stagedDeliveryId) abortStagedReclaimDelivery(stagedMw, stagedDeliveryId);
      const msg = "收回窗口前校验页面状态失败，已安全保留当前窗口内所有标签页。";
      notifyAuxWindow(auxId, msg);
      return {
        ok: false,
        blocked: true,
        partial: false,
        reason: "reclaim_window_error",
        userMessage: msg,
        reclaimed: [],
        blockedItems: [],
      };
    } finally {
      setAuxReclaimFreeze(auxId, { active: false, reclaimId: freezeId, itemKeys: [] });
      collected?.releaseTrackers?.();
      if (hostRec) hostRec.reclaimInFlight = false;
    }
  }

  function reclaimWindowToMain({
    auxWindowId,
    activateInMain = true,
    freshHandoffByKey = null,
    extraCanReclaim = null,
    verifiedKeys = null,
    bypassMutationLock = false,
    deliveryIdOverride = "",
    deferDestroy = false,
  } = {}) {
    const auxId = String(auxWindowId || "").trim();
    if (!auxId) {
      return { ok: false, blocked: false, partial: false, reason: "invalid_args", reclaimed: [], blockedItems: [] };
    }
    if (!bypassMutationLock && isAuxWindowMutating(auxId)) {
      return {
        ok: false,
        blocked: true,
        partial: false,
        reason: "reclaim_in_progress",
        userMessage: "当前窗口正在收回或关闭校验中，请稍候。",
        reclaimed: [],
        blockedItems: [],
      };
    }
    const auxSnapBefore = state.getAuxWindowSnapshot(auxId);
    if (!auxSnapBefore) {
      return { ok: false, blocked: false, partial: false, reason: "aux_not_found", reclaimed: [], blockedItems: [] };
    }

    if (!getMainWindow()) {
      ensureMainWindowAvailable();
    }

    const res = state.reclaimAuxWindow(auxId, {
      canReclaimItem: (rec) => {
        if (typeof extraCanReclaim === "function") {
          const ex = extraCanReclaim(rec);
          if (ex && !ex.ok) return ex;
        }
        return validateReclaim(rec, { liveVerified: Boolean(verifiedKeys?.has?.(rec.itemKey)) });
      },
    });
    if (!res.reclaimed?.length && res.blocked) {
      const msg = formatBlockedReclaimSummary({
        reclaimedCount: 0,
        blockedItems: res.blockedItems || [],
      });
      if (msg) res.userMessage = msg;
      return res;
    }

    const reclaimHandoffByKey = {};
    for (const item of res.reclaimed || []) {
      if (!NON_COBROWSER_KINDS.has(item.kind)) continue;
      const liveSnap =
        (freshHandoffByKey && Object.prototype.hasOwnProperty.call(freshHandoffByKey, item.itemKey)
          ? freshHandoffByKey[item.itemKey]
          : null) ||
        liveItemStatus.get(item.itemKey)?.handoffSnapshot ||
        consumeHandoffSnapshot(item.itemKey);
      if (liveSnap) reclaimHandoffByKey[item.itemKey] = liveSnap;
      liveItemStatus.delete(item.itemKey);
      handoffSnapshots.delete(item.itemKey);
    }

    // L1: Do NOT call cancelPendingSlot here — only prune actually-reclaimed visible items
    // via markItemsExplicitlyClosed below so unresolved 503/encrypted pendingWindows stay safe!
    for (const emptyId of res.emptiedAuxWindowIds || []) {
      if (deferDestroy) {
        const emptyRec = hostWindows.get(emptyId);
        if (emptyRec) emptyRec.closing = true;
      } else {
        destroyAuxBrowserWindow(emptyId);
      }
    }

    const reclaimed = res.reclaimed || [];
    if (reclaimed.length > 0) {
      if (activateInMain && deps?.browserView?.execCommand) {
        const reclaimedByConv = new Map();
        for (const r of reclaimed) {
          const cid = r.ownerConversationId;
          if (!reclaimedByConv.has(cid)) reclaimedByConv.set(cid, []);
          reclaimedByConv.get(cid).push(r);
        }
        // H2: Only dispatch browser tab.activate when cobrowser is the preferred active modality for that conv!
        for (const [cid, convList] of reclaimedByConv.entries()) {
          const prevKeyForConv = res.previousActiveItemByConv?.[cid] || "";
          const preferredInConv =
            (prevKeyForConv ? convList.find((r) => r.itemKey === prevKeyForConv) : null) ||
            convList[0];
          if (preferredInConv && preferredInConv.kind === "cobrowser") {
            void deps.browserView
              .execCommand(
                "tab.activate",
                { id: preferredInConv.itemId },
                { origin: "user", conversationId: cid },
              )
              .catch(() => {});
          }
        }
      }
      for (const item of reclaimed) {
        if (item.kind === "cobrowser") {
          try { deps?.browserView?.syncWindowZoom?.(item.itemId); } catch (_e) {}
        }
      }
      deps?.browserView?.applyBounds?.();
      broadcastAllAuxSnapshots();
      const deliveryId = recordCommittedReclaimDelivery(
        {
          auxWindowId: auxId,
          reclaimedItems: reclaimed,
          reclaimHandoffByKey,
          activateInMain: Boolean(activateInMain),
          preferredActiveItemKey: res.previousActiveItemKey || "",
          preferredActiveItemByConv: res.previousActiveItemByConv || null,
          reclaimReason: "user-reclaim-window",
        },
        deliveryIdOverride,
      );
      broadcastGlobalStateToMain({
        reclaimedItems: reclaimed,
        ...(Object.keys(reclaimHandoffByKey).length > 0 ? { reclaimHandoffByKey } : {}),
        ...(deliveryId ? { reclaimDeliveryId: deliveryId } : {}),
        activateInMain: Boolean(activateInMain),
        preferredActiveItemKey: res.previousActiveItemKey || "",
        ...(res.previousActiveItemByConv ? { preferredActiveItemByConv: res.previousActiveItemByConv } : {}),
        reclaimReason: "user-reclaim-window",
      });
      if (!sessionCtrl?.isWriteFrozen?.()) {
        const reclaimedIds = reclaimed.map((it) => it?.itemId).filter(Boolean);
        if (reclaimedIds.length > 0) sessionCtrl?.markItemsExplicitlyClosed?.(reclaimedIds);
      }
      if (!deferDestroy) {
        sessionCtrl?.persistNow?.("reclaim-window");
      }
    }

    if (res.blocked) {
      const msg = formatBlockedReclaimSummary({
        reclaimedCount: reclaimed.length,
        blockedItems: res.blockedItems || [],
      });
      if (msg) res.userMessage = msg;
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
    sessionCtrl?.schedulePersist?.("sync-active-conv", 200);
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

  async function acceptExternalDropOnAux(targetAuxId, { dragId = "", activateWindow = true } = {}) {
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

    const moved = await moveItemFromAuxSafely({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      title: session.title,
      url: session.url,
      meta: session.meta,
      handoffState: session.meta?.__handoffState || null,
      targetAuxWindowId: targetAuxId,
      activateWindow,
      syncConversation: false,
    });
    return { ...moved, action: moved.ok ? "moved-to-existing-aux-drop" : "blocked" };
  }

  /**
   * Explicit HTML5 drop on mainWindow's CoBrowser reclaim drop overlay / tab strip.
   * Ensures aux -> main drag-back works reliably and exports real-time live handoffs
   * for non-CoBrowser editors (blocking if editing/unsafe).
   */
  async function acceptReclaimDropOnMain({ dragId = "", activateInMain = true } = {}) {
    const session = state.getDragSession();
    if (!session) return { ok: true, action: "noop-no-session" };
    if (dragId && session.dragId !== dragId) return { ok: true, action: "noop-stale-session" };
    if (session.sourceWindowId === MAIN_HOST_ID) return { ok: true, action: "noop-same-window" };

    state.clearDragSession(session.dragId);
    broadcastDragState();

    // B4: Enforce pre-blur HTML5 drag guard (`session.canLosslessTransfer === false`) BEFORE
    // attempting post-blur `reclaimItemToMainAsync`!
    if (session.canLosslessTransfer === false) {
      const msg =
        String(session.blockedReason || "").trim() ||
        "当前标签页有正在编辑的内容或未关闭弹窗，暂不支持无损收回主窗口，已安全保留。";
      notifyAuxWindow(session.sourceWindowId, msg);
      return {
        ok: false,
        blocked: true,
        action: "blocked",
        reason: String(session.meta?.__blockedCode || session.blockedReason || "lossless_transfer_unavailable"),
        userMessage: msg,
      };
    }

    if (NON_COBROWSER_KINDS.has(session.kind)) {
      const reclaimed = await reclaimItemToMainAsync({
        itemKey: session.itemKey,
        activateInMain,
      });
      return { ...reclaimed, action: reclaimed.ok ? "reclaimed-to-main-drop" : "blocked" };
    }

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
  async function acceptTearOffDropFromMain({ dragId = "", screenPoint = null, activateWindow = true } = {}) {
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
    const detached = await moveItemFromAuxSafely({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      title: session.title,
      url: session.url,
      meta: session.meta,
      handoffState: session.meta?.__handoffState || null,
      dropPoint: pt,
      activateWindow,
    });
    return { ...detached, action: detached.ok ? "torn-off-via-drop-zone" : "blocked" };
  }

  async function completeDrag({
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
      const moved = await moveItemFromAuxSafely({
        kind: session.kind,
        itemId: session.itemId,
        ownerConversationId: session.ownerConversationId,
        title: session.title,
        url: session.url,
        meta: session.meta,
        handoffState: session.meta?.__handoffState || null,
        targetAuxWindowId: topHit.windowId,
        dropPoint: pt,
        activateWindow,
        syncConversation: false,
      });
      return { ...moved, action: moved.ok ? "moved-to-existing-aux" : "blocked" };
    }
    if (topHit && topHit.kind === "main" && session.sourceWindowId !== MAIN_HOST_ID) {
      if (NON_COBROWSER_KINDS.has(session.kind)) {
        const reclaimed = await reclaimItemToMainAsync({
          itemKey: session.itemKey,
          activateInMain: true,
        });
        return { ...reclaimed, action: reclaimed.ok ? "reclaimed-to-main" : "blocked" };
      }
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
      const detached = await moveItemFromAuxSafely({
        kind: session.kind,
        itemId: session.itemId,
        ownerConversationId: session.ownerConversationId,
        title: session.title,
        url: session.url,
        meta: session.meta,
        handoffState: session.meta?.__handoffState || null,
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
    const torn = await moveItemFromAuxSafely({
      kind: session.kind,
      itemId: session.itemId,
      ownerConversationId: session.ownerConversationId,
      title: session.title,
      url: session.url,
      meta: session.meta,
      handoffState: session.meta?.__handoffState || null,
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
      const targetItem = state.getItemByKey(targetKey);
      // Defer reclaim to next tick so sibling before-input-event listeners (like
      // pageNavigationRelay) in the same EventEmitter tick still see isAuxHosted === true
      // and NEVER leak Mod+W to mainWindow!
      setImmediate(() => {
        if (targetItem && NON_COBROWSER_KINDS.has(targetItem.kind)) {
          void reclaimItemToMainAsync({ itemKey: targetKey, activateInMain: false }).catch(() => {});
        } else {
          reclaimItemToMain({ itemKey: targetKey, activateInMain: false });
        }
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
    sessionCtrl?.flushPersistedState?.("hide-to-background");
    destroySpareAuxWindow("background-hide");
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
        supportsViewportStill: Boolean(rec.supportsViewportStill),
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
    getHostWindow(auxId) {
      const rec = hostWindows.get(String(auxId || "").trim());
      return rec && rec.bw && !rec.bw.isDestroyed() ? rec.bw : null;
    },
    getViewportBounds(auxId) {
      const rec = hostWindows.get(String(auxId || "").trim());
      return rec?.viewportBounds || null;
    },
    getAllHostWindows() {
      const out = [];
      for (const rec of hostWindows.values()) {
        if (rec?.bw && !rec.bw.isDestroyed?.()) out.push(rec.bw);
      }
      return out;
    },
    getHostZoom(auxId) {
      const rec = hostWindows.get(String(auxId || "").trim());
      return rec && Number.isFinite(rec.zoomFactor) ? rec.zoomFactor : null;
    },
    setHostZoom(auxId, zoom) {
      const rec = hostWindows.get(String(auxId || "").trim());
      if (!rec) return null;
      rec.zoomFactor = normalizeZoom(zoom);
      sessionCtrl?.persistNow?.("zoom");
      return rec.zoomFactor;
    },
    onHostZoomChanged(auxId, zoom) {
      const rec = hostWindows.get(String(auxId || "").trim());
      if (rec && rec.bw && !rec.bw.isDestroyed() && rec.ready) {
        try { rec.bw.webContents.send("aux:zoom", { zoom: normalizeZoom(zoom) }); } catch (_e) {}
      }
    },
    onChromeVisibilityChanged(auxId, visible) {
      const rec = hostWindows.get(String(auxId || "").trim());
      if (rec && rec.bw && !rec.bw.isDestroyed() && rec.ready) {
        try { rec.bw.webContents.send("aux:chrome-visibility", { visible: Boolean(visible) }); } catch (_e) {}
      }
    },
    dockCreatedTabInAux(auxId, itemId, ownerConversationId) {
      const targetAuxId = String(auxId || "").trim();
      const wid = String(itemId || "").trim();
      const ownerConv = String(ownerConversationId || "").trim();
      const rec = hostWindows.get(targetAuxId);
      if (!rec || rec.closing || !rec.bw || rec.bw.isDestroyed() || !wid || !ownerConv) {
        return { ok: false, error: "aux_unavailable" };
      }
      const liveSummary = deps?.browserView?.getAuxWindowSummary?.(wid) || null;
      const placed = state.placeItemInAux({
        kind: "cobrowser",
        itemId: wid,
        ownerConversationId: liveSummary?.ownerConversationId || ownerConv,
        targetAuxWindowId: targetAuxId,
        title: liveSummary?.title || "新标签页",
        url: liveSummary?.url || "flops://newtab",
        meta: {
          loading: Boolean(liveSummary?.loading),
          canGoBack: Boolean(liveSummary?.canGoBack),
          canGoForward: Boolean(liveSummary?.canGoForward),
          faviconUrls: liveSummary?.faviconUrls || [],
          iconScopeEpoch: liveSummary?.iconScopeEpoch ?? null,
          iconDocSeq: liveSummary?.iconDocSeq ?? null,
          special: liveSummary?.special || "",
          sharedTabId: liveSummary?.sharedTabId || "",
          live: true,
        },
        canLosslessTransfer: true,
        activateInAux: true,
      });
      if (!placed.ok) return placed;
      try { deps?.browserView?.syncWindowZoom?.(wid); } catch (_e) {}
      deps?.browserView?.applyBounds?.();
      sendAuxSnapshot(targetAuxId);
      broadcastGlobalStateToMain();
      sessionCtrl?.persistNow?.("dock-created-tab");
      return { ok: true, auxWindowId: targetAuxId, itemId: wid, itemKey: placed.itemKey, ownerConversationId: placed.ownerConversationId };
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
      const prevPlacement = state.getItemPlacement("cobrowser", wid);
      const prevSharedId = String(prevPlacement?.meta?.sharedTabId || "");
      const prevSyncedAt = Number(prevPlacement?.meta?.metaSyncedAt || 0);
      const nextSharedId = String(summary.sharedTabId || "");
      const nextSyncedAt = Number(summary.metaSyncedAt || 0);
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
            sharedTabId: nextSharedId,
            sharedGeneration: Number(summary.sharedGeneration || 0),
            instanceId: String(summary.instanceId || ""),
            metaSyncedAt: nextSyncedAt,
            special: String(summary.special || ""),
            live: true,
          },
        },
      });
      if (changed) {
        const p = state.getItemPlacement("cobrowser", wid);
        if (p) {
          sendAuxSnapshot(p.hostWindowId);
          if (nextSharedId !== prevSharedId || (prevSyncedAt <= 0 && nextSyncedAt > 0)) {
            sessionCtrl?.schedulePersist?.("item-identity-upgraded", 350);
          }
        }
      }
    },
    onDialogChanged(wid, pendingDialog) {
      const p = state.getItemPlacement("cobrowser", wid);
      if (!p) return;
      const prevDialog = p.meta?.pendingDialog || null;
      const nextDialog = pendingDialog || null;
      if (arePlainValuesEqual(prevDialog, nextDialog)) return;
      bumpLiveStatusEpoch(p.itemKey);
      taintReclaimTrackers(p.itemKey, "cobrowser_pending_dialog_blocked");
      state.updateItemMetadata({
        kind: "cobrowser",
        itemId: wid,
        patch: { meta: { pendingDialog: nextDialog } },
      });
      sendAuxSnapshot(p.hostWindowId);
    },
    onWindowDestroyed(wid, _ownerConvId, opts) {
      const cleanWid = String(wid || "").trim();
      if (activePtrDrag && activePtrDrag.kind === "cobrowser" && activePtrDrag.itemId === cleanWid) {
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
      // B-2: Any live page destroyed while writes are NOT frozen (single-tab close, webpage
      // `window.close()`, or remote close) must not resurrect from corrupt/locked ciphertext!
      // App quit, account transitions, and Memory Saver shadow releases preserve server records.
      if (cleanWid && !sessionCtrl?.isWriteFrozen?.() && !opts?.memorySaverRelease) {
        sessionCtrl?.markItemsExplicitlyClosed?.([cleanWid]);
      }
      sessionCtrl?.persistNow?.("window-destroyed");
    },
    onBeforeAccountScopeChanged(info) {
      sessionCtrl?.beginAccountScopeTransition?.(String(info?.reason || "account-change"));
    },
    onAccountScopeChanged(info) {
      handleAccountScopeChanged(info || {});
    },
    onIdentityReady(identity) {
      if (identity && typeof identity === "object") {
        updateSessionContext(identity);
      }
      if (sessionCtrl && identity) {
        void sessionCtrl.onIdentityReady(identity);
      }
    },
  };

  function collectLiveRuntimeWindowsForStore() {
    const out = [];
    for (const [auxId, rec] of hostWindows.entries()) {
      if (!rec || rec.closing || !rec.bw || rec.bw.isDestroyed()) continue;
      const layout = state.getAuxWindowFullLayout(auxId);
      if (!layout || layout.convOrder.length === 0) continue;
      const geom = rec.geometryTracker?.captureNow?.() || {
        bounds: rec.bw.getBounds(),
        isMaximized: Boolean(rec.bw.isMaximized?.()),
      };
      const itemsByConv = {};
      for (const cid of layout.convOrder) {
        const list = layout.itemsByConv[cid] || [];
        itemsByConv[cid] = list.map((item) => ({
          item,
          liveSummary: item.kind === "cobrowser"
            ? deps?.browserView?.getAuxWindowSummary?.(item.itemId) || null
            : null,
        }));
      }
      out.push({
        slotId: rec.slotId || auxId,
        auxWindowId: auxId,
        zOrder: rec.zOrder,
        bounds: geom.bounds,
        isMaximized: Boolean(geom.isMaximized),
        displayWorkArea: geom.displayWorkArea || null,
        zoomFactor: rec.zoomFactor,
        convOrder: layout.convOrder,
        lastVisibleConvId: layout.lastVisibleConvId,
        itemsByConv,
        activeItemKeyByConv: layout.activeItemKeyByConv,
      });
    }
    return out;
  }

  async function restoreVerifiedAuxWindow({ winSpec, resolvedGeometry }) {
    if (!winSpec || !Array.isArray(winSpec.convOrder) || winSpec.convOrder.length === 0) {
      return { ok: false, reason: "empty_window" };
    }
    const hasAnyCobrowser = winSpec.convOrder.some((cid) =>
      (winSpec.conversations?.[cid]?.items || []).some((it) => !it?.kind || it.kind === "cobrowser"),
    );
    if (hasAnyCobrowser && typeof deps?.browserView?.materializeRestoredAuxTab !== "function") {
      return { ok: false, reason: "browser_view_unavailable", retryable: true };
    }

    // Reuse existing aux window if same slotId already exists (late partial-503 multi-conv merge).
    let targetAuxId = "";
    for (const [aid, rec] of hostWindows.entries()) {
      if (rec && rec.slotId === winSpec.slotId && !rec.closing && rec.bw && !rec.bw.isDestroyed()) {
        targetAuxId = aid;
        break;
      }
    }

    let placedCount = 0;
    let skippedAlreadyLiveCount = 0;
    let failedMaterializeCount = 0;
    const placedByConv = new Map();
    for (const cid of winSpec.convOrder) {
      const bucket = winSpec.conversations?.[cid];
      const items = Array.isArray(bucket?.items) ? bucket.items : [];
      const convPlaced = [];
      for (const resolvedItem of items) {
        const itemKind = String(resolvedItem?.kind || "cobrowser").toLowerCase();
        if (NON_COBROWSER_KINDS.has(itemKind)) {
          const existingPlacement = state.getItemPlacement(itemKind, resolvedItem.itemId, resolvedItem.ownerConversationId || cid);
          if (existingPlacement && existingPlacement.hostWindowId && existingPlacement.hostWindowId !== targetAuxId) {
            skippedAlreadyLiveCount += 1;
            continue;
          }
          const validated = validateTransfer({
            kind: itemKind,
            itemId: resolvedItem.itemId,
            ownerConversationId: resolvedItem.ownerConversationId || cid,
            title: resolvedItem.title || "",
            meta: {
              ...(resolvedItem.deviceId ? { deviceId: resolvedItem.deviceId } : {}),
              ...(resolvedItem.filePath ? { path: resolvedItem.filePath } : {}),
              ...(resolvedItem.docKind ? { docKind: resolvedItem.docKind } : {}),
            },
          });
          if (!validated.ok) {
            failedMaterializeCount += 1;
            continue;
          }
          const placed = state.placeItemInAux({
            kind: itemKind,
            itemId: resolvedItem.itemId,
            ownerConversationId: validated.ownerConversationId,
            targetAuxWindowId: targetAuxId,
            title: validated.title,
            url: "",
            meta: validated.meta,
            canLosslessTransfer: true,
            activateInAux: false,
          });
          if (!placed.ok) continue;
          if (!targetAuxId) targetAuxId = placed.targetAuxWindowId;
          placedCount += 1;
          convPlaced.push({ resolvedItem, itemId: resolvedItem.itemId, itemKey: placed.itemKey, kind: itemKind });
          continue;
        }
        const mat = deps.browserView.materializeRestoredAuxTab(resolvedItem, {
          initialZoomFactor: winSpec.zoomFactor,
        });
        if (!mat || !mat.ok || !mat.itemId) {
          if (mat?.skipped && mat?.reason === "already_live_in_main") {
            skippedAlreadyLiveCount += 1;
          } else {
            failedMaterializeCount += 1;
          }
          continue;
        }
        // Skip if user already moved this item into a different aux window while restore was pending.
        const existingPlacement = state.getItemPlacement("cobrowser", mat.itemId);
        if (existingPlacement && existingPlacement.hostWindowId && existingPlacement.hostWindowId !== targetAuxId) {
          skippedAlreadyLiveCount += 1;
          continue;
        }
        const summary = mat.summary || deps.browserView.getAuxWindowSummary?.(mat.itemId) || null;
        const placed = state.placeItemInAux({
          kind: "cobrowser",
          itemId: mat.itemId,
          ownerConversationId: summary?.ownerConversationId || resolvedItem.ownerConversationId,
          targetAuxWindowId: targetAuxId,
          title: summary?.title || resolvedItem.title || "",
          url: summary?.url || resolvedItem.url || "",
          meta: summary
            ? {
                loading: summary.loading,
                canGoBack: summary.canGoBack,
                canGoForward: summary.canGoForward,
                faviconUrls: summary.faviconUrls,
                iconScopeEpoch: summary.iconScopeEpoch,
                iconDocSeq: summary.iconDocSeq,
                devtoolsOpen: summary.devtoolsOpen,
                sharedTabId: summary.sharedTabId,
                sharedGeneration: summary.sharedGeneration,
                instanceId: summary.instanceId,
                metaSyncedAt: summary.metaSyncedAt,
                special: summary.special,
                live: true,
              }
            : { live: true },
          canLosslessTransfer: true,
          activateInAux: false,
        });
        if (!placed.ok) continue;
        if (!targetAuxId) targetAuxId = placed.targetAuxWindowId;
        placedCount += 1;
        convPlaced.push({ resolvedItem, itemId: mat.itemId, itemKey: placed.itemKey, kind: "cobrowser" });
      }
      if (convPlaced.length > 0) {
        placedByConv.set(cid, { bucket, convPlaced });
      }
    }

    if (placedCount === 0 || !targetAuxId) {
      if (skippedAlreadyLiveCount > 0 && failedMaterializeCount === 0) {
        return { ok: false, permanent: true, reason: "already_live_elsewhere" };
      }
      return { ok: false, retryable: true, reason: "no_items_materialized" };
    }

    // Restore per-conversation active tab selection.
    for (const [, entry] of placedByConv.entries()) {
      const { bucket, convPlaced } = entry;
      const activeMatch =
        convPlaced.find((p) => itemMatchesRef(p.resolvedItem, bucket?.activeItemRef)) ||
        convPlaced[0];
      if (activeMatch) {
        state.selectInnerTabInAux(targetAuxId, activeMatch.itemKey);
      }
    }

    // Restore window-level displayed conversation (without stealing main window focus/conversation).
    const preferredConv =
      placedByConv.has(winSpec.lastVisibleConvId)
        ? winSpec.lastVisibleConvId
        : Array.from(placedByConv.keys())[0];
    if (preferredConv && placedByConv.has(preferredConv)) {
      const { bucket, convPlaced } = placedByConv.get(preferredConv);
      const activeMatch =
        convPlaced.find((p) => itemMatchesRef(p.resolvedItem, bucket?.activeItemRef)) ||
        convPlaced[0];
      if (activeMatch) {
        state.selectInnerTabInAux(targetAuxId, activeMatch.itemKey);
      }
    }

    const isExistingHost = hostWindows.has(targetAuxId);
    if (!isExistingHost) {
      const targetBounds = resolvedGeometry?.browserWindowBounds || resolvedGeometry?.normalBounds || winSpec.bounds;
      createAuxBrowserWindow(targetAuxId, {
        slotId: winSpec.slotId,
        targetBounds,
        initialGeometry: {
          normalBounds: resolvedGeometry?.normalBounds || targetBounds,
          isMaximized: Boolean(resolvedGeometry?.isMaximized),
          displayWorkArea: resolvedGeometry?.displayWorkArea || winSpec.displayWorkArea || null,
        },
        restoreMaximized: Boolean(resolvedGeometry?.isMaximized),
        initialZoomFactor: winSpec.zoomFactor,
        activate: false,
        allowSpare: false,
      });
    }

    for (const [, entry] of placedByConv.entries()) {
      for (const p of entry.convPlaced) {
        if (!p.kind || p.kind === "cobrowser") {
          try { deps?.browserView?.syncWindowZoom?.(p.itemId); } catch (_e) {}
        }
      }
    }
    deps?.browserView?.applyBounds?.();
    broadcastAllAuxSnapshots();
    broadcastGlobalStateToMain();
    return { ok: true, auxWindowId: targetAuxId, placedCount };
  }

  function ensureSessionController() {
    if (sessionCtrl) {
      try { sessionCtrl.dispose(); } catch (_e) {}
      sessionCtrl = null;
    }
    const resolveStateFilePath = () => {
      if (typeof deps?.stateFilePath === "string" && deps.stateFilePath.trim()) return deps.stateFilePath.trim();
      if (deps?.app && typeof deps.app.getPath === "function") {
        try {
          return path.join(deps.app.getPath("userData"), AUX_WORKSPACE_STATE_FILENAME);
        } catch (_e) {}
      }
      return "";
    };
    sessionCtrl = createAuxWorkspaceSessionController({
      getStateFilePath: resolveStateFilePath,
      fetchFn: deps?.fetchFn || deps?.browserView?.fetchBusiness || (typeof fetch === "function" ? fetch : null),
      getScreen: () => deps?.screen || null,
      safeStorage: deps?.safeStorage || null,
      platform: deps?.platform || process.platform,
      getLiveRuntimeWindows: collectLiveRuntimeWindowsForStore,
      getLiveHostedItemKeys: () => {
        const out = new Set();
        // R-B2: Include ALL live non-revoked CoBrowser tabs open in EITHER main window OR aux windows!
        const allBrowserKeys = deps?.browserView?.getAllLiveItemKeys?.();
        if (allBrowserKeys instanceof Set || Array.isArray(allBrowserKeys)) {
          for (const k of allBrowserKeys) {
            if (k) out.add(String(k));
          }
        }
        const snap = state.getGlobalSnapshot();
        for (const p of Object.values(snap.placements || {})) {
          if (!p || !p.itemId) continue;
          out.add(`item_id:${p.itemId}`);
          const live = p.kind === "cobrowser" ? deps?.browserView?.getAuxWindowSummary?.(p.itemId) : null;
          if (live?.sharedTabId) out.add(`shared_v2:${live.sharedTabId}`);
        }
        return out;
      },
      getConsumedNewtabIds: () => deps?.browserView?.getConsumedNewtabIds?.() || new Set(),
      getLocallyClosedSharedTabs: () => deps?.browserView?.getLocallyClosedSharedTabs?.() || new Map(),
      isNetworkBlocked: () => Boolean(deps?.isNetworkBlocked?.()),
      materializeAndDockWindow: restoreVerifiedAuxWindow,
      onPersisted: () => {
        syncPersistenceWarningToWindows();
      },
      onPersistError: () => {
        syncPersistenceWarningToWindows();
      },
      onRestoreSettled: () => {
        syncPersistenceWarningToWindows();
      },
      ...(Array.isArray(deps?.restoreRetryDelaysMs) ? { retryDelaysMs: deps.restoreRetryDelaysMs } : {}),
      ...(Number.isFinite(Number(deps?.restoreFetchTimeoutMs)) ? { fetchTimeoutMs: Number(deps.restoreFetchTimeoutMs) } : {}),
    });
  }

  function configure(options) {
    deps = { ...(deps || {}), ...(options || {}) };
    ensureSessionController();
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
        deps.powerMonitor.on?.("lock-screen", () => {
          systemLocked = true;
          cancelAllDragsForSystemEvent("lock-screen");
        });
        deps.powerMonitor.on?.("unlock-screen", () => {
          systemLocked = false;
        });
        deps.powerMonitor.on?.("suspend", () => {
          systemSuspended = true;
          cancelAllDragsForSystemEvent("suspend");
        });
        deps.powerMonitor.on?.("resume", () => {
          systemSuspended = false;
        });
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
        try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-conv-switch"); } catch (_e) {}
        const snap = state.getAuxWindowSnapshot(auxId);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const reqAux = String(payload?.auxWindowId || "").trim();
      if (reqAux) {
        const snap = state.getAuxWindowSnapshot(reqAux);
        return snap ? { ok: true, state: enrichAuxSnapshot(snap) } : { ok: false, error: "not_found" };
      }
      const pendingReclaim = buildPendingReclaimPayloadForMain();
      return {
        ok: true,
        state: {
          ...state.getGlobalSnapshot(),
          persistenceWarning: buildPersistenceWarning(),
          ...(pendingReclaim || {}),
        },
      };
    });

    // Main-window ONLY: explicit readiness handshake & reclaim delivery ACK (C1).
    ipcMain.handle("aux:main-ready", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const mw = getMainWindow();
      markMainRendererReady(mw, { supportsReclaimAck: payload?.supportsReclaimAck !== false });
      const pendingReclaim = buildPendingReclaimPayloadForMain();
      return {
        ok: true,
        state: {
          ...state.getGlobalSnapshot(),
          persistenceWarning: buildPersistenceWarning(),
          ...(pendingReclaim || {}),
        },
      };
    });

    ipcMain.handle("aux:ack-reclaim-delivery", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const ids = Array.isArray(payload?.deliveryIds)
        ? payload.deliveryIds
        : (payload?.deliveryId ? [payload.deliveryId] : []);
      const stage = String(payload?.stage || "committed");
      const acked = acknowledgeMainReclaimDelivery(ids, stage);
      return { ok: true, acked };
    });

    ipcMain.handle("aux:ready", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) {
        if (isSpareCaller(event)) {
          spareAux.ready = true;
          if (payload && typeof payload === "object" && payload.supportsViewportStill === true) {
            spareAux.supportsViewportStill = true;
          }
          if (payload && typeof payload === "object" && payload.supportsMultiKindHosts === true) {
            spareAux.supportsMultiKindHosts = true;
          }
          if (payload && typeof payload === "object" && payload.supportsBatchFinalVerify === true) {
            spareAux.supportsBatchFinalVerify = true;
          }
          if (payload && typeof payload === "object" && payload.preloadInstanceId) {
            spareAux.preloadInstanceId = String(payload.preloadInstanceId).trim();
          }
          const isDarkNow = typeof deps?.effectiveAppearanceIsDark === "function"
            ? Boolean(deps.effectiveAppearanceIsDark())
            : Boolean(deps?.nativeTheme?.shouldUseDarkColors);
          const themeNow = isDarkNow ? "dark" : "light";
          if (spareAux.theme !== themeNow) {
            spareAux.theme = themeNow;
            try { spareAux.bw.setBackgroundColor(isDarkNow ? "#18181b" : "#ffffff"); } catch (_e) {}
            try { spareAux.bw.webContents.send("aux:theme-changed", { theme: themeNow }); } catch (_e) {}
          }
          if (spareAux.pendingPreloadKind) {
            sendSparePreloadKind(spareAux, spareAux.pendingPreloadKind);
          }
          // Standby spare receives ZERO account/session/state data until promoted.
          return { ok: true, standby: true };
        }
        return { ok: false, error: "forbidden" };
      }
      const rec = hostWindows.get(auxId);
      if (rec) {
        rec.ready = true;
        rec.everReady = true;
        if (payload && typeof payload === "object" && payload.supportsViewportStill === true) {
          rec.supportsViewportStill = true;
        }
        if (payload && typeof payload === "object" && payload.supportsMultiKindHosts === true) {
          rec.supportsMultiKindHosts = true;
        }
        if (payload && typeof payload === "object" && payload.supportsBatchFinalVerify === true) {
          rec.supportsBatchFinalVerify = true;
        }
        if (payload && typeof payload === "object" && payload.preloadInstanceId) {
          const nextPlId = String(payload.preloadInstanceId).trim();
          if (rec.preloadInstanceId && rec.preloadInstanceId !== nextPlId) {
            rec.retiredPreloadInstanceIds?.add?.(rec.preloadInstanceId);
            resetAuxWindowCausalScope(auxId);
          }
          rec.preloadInstanceId = nextPlId;
        }
        if (currentSessionContext && rec.bw && !rec.bw.isDestroyed()) {
          try {
            rec.bw.webContents.send("aux:session-context", { ...currentSessionContext });
          } catch (_e) {}
        }
        sendAuxSnapshot(auxId);
      }
      const snap = state.getAuxWindowSnapshot(auxId);
      return {
        ok: true,
        auxWindowId: auxId,
        ...(snap ? { state: enrichAuxSnapshot(snap) } : {}),
        session: currentSessionContext ? { ...currentSessionContext } : null,
      };
    });

    ipcMain.handle("aux:get-session-context", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      return { ok: true, session: currentSessionContext ? { ...currentSessionContext } : null };
    });

    ipcMain.handle("aux:consume-item-handoff", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemKey = String(payload?.itemKey || "").trim();
      const rec = state.getItemByKey(itemKey);
      if (!rec || rec.hostWindowId !== auxId) {
        return { ok: false, error: "forbidden" };
      }
      const handoff = consumeHandoffSnapshot(itemKey);
      const hostRec = hostWindows.get(auxId);
      if (hostRec?.consumedHandoffKeys) hostRec.consumedHandoffKeys.add(itemKey);
      return { ok: true, handoff };
    });

    ipcMain.handle("aux:report-item-live-state", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemKey = String(payload?.itemKey || "").trim();
      const rec = state.getItemByKey(itemKey);
      if (!rec || rec.hostWindowId !== auxId || !NON_COBROWSER_KINDS.has(rec.kind)) {
        return { ok: false, error: "forbidden" };
      }
      const hostRecForReport = hostWindows.get(auxId);
      const preloadInstanceId = String(payload?.preloadInstanceId || "").trim();
      // G3a: Reject any lagged report emitted by a retired or mismatched preload instance BEFORE
      // mutating `liveItemStatus`, `liveItemStatusEpoch`, or active reclaim trackers!
      if (isStaleAuxPreloadInstance(hostRecForReport, preloadInstanceId)) {
        return { ok: true, ignoredStalePreload: true, ignoredStaleSeq: true };
      }

      const hasPrev = liveItemStatus.has(itemKey);
      const prev = liveItemStatus.get(itemKey) || {};
      const reportSeq =
        Number.isFinite(Number(payload?.reportSeq)) && Number(payload.reportSeq) > 0
          ? Math.floor(Number(payload.reportSeq))
          : 0;
      const prevCausalSeq = Number(prev.lastCausalSeq || 0);
      const prevCausalHostId = String(prev.lastCausalHostId || "").trim();
      const prevCausalPreloadId = String(prev.lastCausalPreloadId || "").trim();

      // F1 + D3: Causal sequence comparison is STRICTLY scoped to the SAME (auxWindowId, preloadInstanceId).
      // After an aux reload or cross-aux move, the new preload instance starts cleanly at seq=1 and MUST NEVER
      // be dropped against the previous window/reload's higher counter!
      const sameCausalScope =
        prevCausalHostId === auxId &&
        (preloadInstanceId && prevCausalPreloadId
          ? prevCausalPreloadId === preloadInstanceId
          : !preloadInstanceId && !prevCausalPreloadId);

      if (reportSeq > 0 && prevCausalSeq > 0 && sameCausalScope && reportSeq < prevCausalSeq) {
        return { ok: true, ignoredStaleSeq: true };
      }

      const incomingSnap =
        payload?.handoffSnapshot && typeof payload.handoffSnapshot === "object"
          ? payload.handoffSnapshot
          : null;
      const prevSnap =
        prev.handoffSnapshot && typeof prev.handoffSnapshot === "object"
          ? prev.handoffSnapshot
          : null;
      const prevHasDirtyAuthExport =
        Boolean(prev.authoritativeExportAt > 0) &&
        (Boolean(prev.dirty) ||
          Boolean(prevSnap?.dirty) ||
          Number(prevSnap?.pendingQueueCount || 0) > 0 ||
          (Array.isArray(prevSnap?.pendingQueueBase64) && prevSnap.pendingQueueBase64.length > 0));
      const incomingDowngradesToClean =
        (payload?.dirty === false || (incomingSnap && incomingSnap.dirty === false)) &&
        Number(incomingSnap?.pendingQueueCount || 0) === 0 &&
        !(Array.isArray(incomingSnap?.pendingQueueBase64) && incomingSnap.pendingQueueBase64.length > 0);
      // D3 (unsequenced safety net): An unsequenced report (`reportSeq === 0`) arriving after an
      // authoritative dirty/queued export on the same host MUST NOT downgrade `liveItemStatus.handoffSnapshot`
      // back to `clean` (preserving crash-recovery data!), while still tainting any active reclaim tracker!
      const protectAuthoritativeCrashFallback =
        reportSeq === 0 &&
        prevHasDirtyAuthExport &&
        incomingDowngradesToClean &&
        (!prevCausalHostId || prevCausalHostId === auxId) &&
        (Boolean(hostRecForReport?.reclaimInFlight) || prevCausalSeq > 0);

      const nextCausalSeq =
        reportSeq > 0
          ? (sameCausalScope ? Math.max(prevCausalSeq, reportSeq) : reportSeq)
          : (sameCausalScope ? prevCausalSeq : 0);
      const next = {
        ...prev,
        ...(payload?.dirty !== undefined && !protectAuthoritativeCrashFallback ? { dirty: Boolean(payload.dirty) } : {}),
        ...(payload?.editing !== undefined ? { editing: Boolean(payload.editing) } : {}),
        ...(payload?.offline !== undefined ? { offline: Boolean(payload.offline) } : {}),
        ...(payload?.offlineDirty !== undefined ? { offlineDirty: Boolean(payload.offlineDirty) } : {}),
        ...(payload?.extChanged !== undefined ? { extChanged: Boolean(payload.extChanged) } : {}),
        ...(payload?.blockedReason !== undefined ? { blockedReason: String(payload.blockedReason || "") } : {}),
        ...(payload?.blockedMessage !== undefined ? { blockedMessage: String(payload.blockedMessage || "") } : {}),
        ...(payload?.title ? { title: String(payload.title) } : {}),
        ...(payload?.docKind ? { docKind: String(payload.docKind) } : {}),
        ...(incomingSnap && !protectAuthoritativeCrashFallback ? { handoffSnapshot: incomingSnap } : {}),
        lastCausalSeq: nextCausalSeq,
        lastCausalHostId: auxId,
        lastCausalPreloadId: preloadInstanceId || (sameCausalScope ? prevCausalPreloadId : ""),
        updatedAt: Date.now(),
      };
      const isSameAsPrev = hasPrev && areLiveStatusesEqual(prev, next);
      const nextEpoch = isSameAsPrev
        ? (liveItemStatusEpoch.get(itemKey) || prev.statusEpoch || 0)
        : bumpLiveStatusEpoch(itemKey);
      next.statusEpoch = nextEpoch;
      liveItemStatus.set(itemKey, next);

      // Notify any in-flight reclaim trackers watching this item:
      const trackers = activeReclaimTrackers.get(itemKey);
      if (trackers && trackers.size > 0) {
        for (const tracker of trackers) {
          if (tracker.phase === "exporting") {
            tracker.reportsDuringExport.push({ payload, next, prev, isSameAsPrev, reportSeq, preloadInstanceId });
          } else if (tracker.phase === "final-verifying") {
            tracker.reportsDuringFinalVerify.push({ payload, next, prev, isSameAsPrev, reportSeq, preloadInstanceId });
          } else if (!tracker.tainted && isReportHazardousAgainstExport(tracker, payload, next)) {
            tracker.tainted = true;
            tracker.taintReason = "stale_during_reclaim";
          }
        }
      }

      let metaChanged = false;
      if (payload?.title && payload.title !== rec.title) {
        metaChanged = state.updateItemMetadata({ itemKey, patch: { title: String(payload.title) } }) || metaChanged;
      }
      if (payload?.docKind && payload.docKind !== rec.meta?.docKind) {
        metaChanged = state.updateItemMetadata({ itemKey, patch: { meta: { docKind: String(payload.docKind) } } }) || metaChanged;
      }
      const dirtyChanged = Boolean(prev.dirty) !== Boolean(next.dirty) || Boolean(prev.editing) !== Boolean(next.editing);
      if (metaChanged || dirtyChanged) {
        sendAuxSnapshot(auxId);
        if (metaChanged) {
          broadcastGlobalStateToMain();
          sessionCtrl?.schedulePersist?.("item-meta-updated", 400);
        }
      }
      return { ok: true };
    });

    ipcMain.on("aux:before-close-item-result", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return;
      settleAuxWindowRelay(auxId, payload?.reqId, payload?.result);
    });

    ipcMain.on("aux:export-item-handoff-result", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return;
      if (isStaleAuxPreloadInstance(hostWindows.get(auxId), payload?.result?.preloadInstanceId)) {
        return;
      }
      settleAuxWindowRelay(auxId, payload?.reqId, payload?.result);
    });

    ipcMain.on("aux:verify-items-final-result", (event, payload) => {
      const auxId = getAuxCallerId(event);
      const isSync = Boolean(payload?.syncCommit);
      if (!auxId) {
        if (isSync) event.returnValue = { ok: false, committed: false, terminalDestroy: false };
        return;
      }
      if (isStaleAuxPreloadInstance(hostWindows.get(auxId), payload?.result?.preloadInstanceId)) {
        if (isSync) event.returnValue = { ok: false, committed: false, terminalDestroy: false, stalePreload: true };
        return;
      }
      const settled = settleAuxWindowRelay(auxId, payload?.reqId, payload?.result);
      if (isSync) {
        event.returnValue = settled?.returnValue || { ok: false, committed: false, terminalDestroy: false };
      }
    });

    ipcMain.handle("aux:open-external", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rawUrl = String(typeof payload === "string" ? payload : payload?.url || "").trim();
      let parsed;
      try {
        parsed = new URL(rawUrl);
      } catch (_e) {
        return { ok: false, error: "invalid_url" };
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "disallowed_protocol" };
      }
      try {
        const shellMod = deps?.shell || require("electron").shell;
        await shellMod.openExternal(parsed.toString());
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err?.message || "open_external_failed") };
      }
    });

    ipcMain.handle("aux:deliver-workspace-ref", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const itemKey = String(payload?.itemKey || "").trim();
      const rec = state.getItemByKey(itemKey);
      if (!rec || rec.hostWindowId !== auxId) return { ok: false, error: "forbidden" };
      const targetConversationId = String(payload?.conversationId || rec.ownerConversationId || "").trim();
      if (!targetConversationId || targetConversationId === "__global__" || targetConversationId === STANDALONE_FLOWTASK_CONV_ID) {
        return { ok: false, error: "no_target_conversation" };
      }
      const refDescriptor = payload?.refDescriptor;
      if (!refDescriptor || typeof refDescriptor !== "object") {
        return { ok: false, error: "invalid_ref" };
      }
      const mw = getMainWindow();
      if (!mw || mw.isDestroyed()) return { ok: false, error: "main_unavailable" };
      try {
        mw.webContents.send("aux:ptr-drag-commit-chat-ref", {
          dragId: `aux-ref-${Date.now()}`,
          targetConversationId,
          refDescriptor,
          screenPoint: null,
          clientPoint: null,
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err?.message || "deliver_failed") };
      }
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
      if (rec.handoff && rec.handoff.stage === "loading") {
        maybeAdvanceHandoff(auxId);
      }
      return { ok: true };
    });

    // Blackout Phase 2: Fail-closed viewport still capture strictly for the caller aux
    // window's currently presented live CoBrowser tab (防串账户/跨窗/锁屏泄露).
    ipcMain.handle("aux:capture-viewport-still", async (event, payload) => {
      if (event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, error: "forbidden", still: null };
      }
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden", still: null };
      if (isScreenLocked()) {
        return { ok: true, still: null, reason: "screen_locked" };
      }
      const rec = hostWindows.get(auxId);
      if (!rec || rec.closing || !rec.visible || !rec.bw || rec.bw.isDestroyed() || !rec.bw.isVisible() || rec.bw.isMinimized()) {
        return { ok: true, still: null, reason: "not_visible" };
      }
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!snap || snap.displayMode !== "active" || !snap.presentedItemKey) {
        return { ok: true, still: null, reason: "no_active_item" };
      }
      const activeItem = (snap.items || []).find((i) => i.itemKey === snap.presentedItemKey) || null;
      if (!activeItem || activeItem.kind !== "cobrowser" || !activeItem.itemId) {
        return { ok: true, still: null, reason: "not_cobrowser" };
      }
      const reqItemId = String(payload?.itemId || "").trim();
      if (reqItemId && reqItemId !== activeItem.itemId) {
        return { ok: false, error: "forbidden", still: null };
      }
      const placement = state.getItemPlacement("cobrowser", activeItem.itemId);
      if (!placement || placement.hostWindowId !== auxId || placement.itemKey !== snap.presentedItemKey) {
        return { ok: false, error: "forbidden", still: null };
      }
      if (typeof deps?.browserView?.captureAuxViewportStill !== "function") {
        return { ok: true, still: null, reason: "unsupported" };
      }
      const still = await deps.browserView.captureAuxViewportStill(activeItem.itemId);
      // Re-verify screen lock & placement after async capture to prevent mid-capture leaks!
      if (!still || isScreenLocked()) {
        return { ok: true, still: null };
      }
      const postPlacement = state.getItemPlacement("cobrowser", activeItem.itemId);
      const postSnap = state.getAuxWindowSnapshot(auxId);
      if (
        !postPlacement ||
        postPlacement.hostWindowId !== auxId ||
        !postSnap ||
        postSnap.presentedItemKey !== postPlacement.itemKey
      ) {
        return { ok: true, still: null };
      }
      return { ok: true, still };
    });

    ipcMain.handle("aux:handoff-shell-ready", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      if (!rec || !rec.handoff) return { ok: true, ignored: true };
      const reqDragId = String(payload?.dragId || "");
      if (reqDragId && rec.handoff.dragId && reqDragId !== rec.handoff.dragId) {
        return { ok: true, ignored: true };
      }
      if (payload?.reducedMotion === true) {
        rec.handoff.reducedMotion = true;
      }
      rec.handoff.shellReady = true;
      maybeAdvanceHandoff(auxId);
      return { ok: true, stage: rec.handoff?.stage || "done" };
    });

    // Main-window ONLY: aux windows cannot overwrite global conversation title map or order.
    ipcMain.handle("aux:set-conversation-titles", (event, titleMap) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      let orderRes = { changed: false, affectedAuxWindowIds: [] };
      let titlesOnly = titleMap;
      if (titleMap && typeof titleMap === "object") {
        const copy = { ...titleMap };
        if (Object.prototype.hasOwnProperty.call(copy, "__sessionMeta__")) {
          updateSessionContext(copy.__sessionMeta__);
          delete copy.__sessionMeta__;
        }
        if (Array.isArray(copy.__mainConvOrder__)) {
          const accountKey = typeof copy.__mainConvOrderAccountKey__ === "string"
            ? copy.__mainConvOrderAccountKey__
            : undefined;
          orderRes = state.setMainConversationOrder(copy.__mainConvOrder__, { accountKey });
          delete copy.__mainConvOrder__;
          delete copy.__mainConvOrderAccountKey__;
        }
        titlesOnly = copy;
      }
      const titlesChanged = state.setConversationTitles(titlesOnly);
      if (titlesChanged) {
        broadcastAllAuxSnapshots();
        broadcastGlobalStateToMain();
      } else if (orderRes.affectedAuxWindowIds.length > 0) {
        for (const auxId of orderRes.affectedAuxWindowIds) sendAuxSnapshot(auxId);
        broadcastGlobalStateToMain();
      }
      return { ok: true, changed: Boolean(titlesChanged || orderRes.changed) };
    });

    // Main-window ONLY: authoritative conversation tab order projection for multi-conv aux windows.
    ipcMain.handle("aux:set-conversation-order", (event, payload) => {
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const ids = Array.isArray(payload) ? payload : (Array.isArray(payload?.order) ? payload.order : []);
      const accountKey = !Array.isArray(payload) && typeof payload?.accountKey === "string"
        ? payload.accountKey
        : undefined;
      const res = state.setMainConversationOrder(ids, { accountKey });
      if (res.affectedAuxWindowIds.length > 0) {
        for (const auxId of res.affectedAuxWindowIds) sendAuxSnapshot(auxId);
        broadcastGlobalStateToMain();
      }
      return { ok: true, changed: res.changed };
    });

    // Main can sync any conversation; an aux window can ONLY sync a conversation
    // that actually belongs to its own `conversations` list!
    ipcMain.handle("aux:sync-conversation", (event, payload) => {
      const cid = String(payload?.conversationId || "").trim();
      if (!cid) return { ok: false, error: "invalid_conversation_id" };
      const auxId = getAuxCallerId(event);
      if (auxId) {
        try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-conv-switch"); } catch (_e) {}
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
    // Always routes through `moveItemFromAuxSafely` so moving ANY non-browser item OUT of an
    // existing aux window enforces the exact same freeze + live-export + commit-lock + sendSync gate!
    ipcMain.handle("aux:detach-item", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId, payload?.ownerConversationId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (!isMainCaller(event)) {
        return { ok: false, error: "forbidden" };
      }
      return moveItemFromAuxSafely({
        kind: payload?.kind,
        itemId: payload?.itemId,
        ownerConversationId: payload?.ownerConversationId,
        title: payload?.title || "",
        url: payload?.url || "",
        meta: payload?.meta || null,
        handoffState: payload?.handoffState || null,
        canLosslessTransfer: payload?.canLosslessTransfer !== false,
        blockedReason: payload?.blockedReason || "",
        targetAuxWindowId: payload?.targetAuxWindowId || "",
        dropPoint: payload?.dropPoint || null,
        activateWindow: payload?.activateWindow !== false,
        syncConversation: Boolean(payload?.syncConversation),
      });
    });

    // Main can reclaim any item; an aux window can ONLY reclaim items it owns!
    ipcMain.handle("aux:reclaim-item", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      const existing = payload?.itemKey
        ? (state.getItemByKey(payload.itemKey) || Object.values(state.getGlobalSnapshot().placements).find((p) => p.itemKey === payload.itemKey))
        : state.getItemPlacement(payload?.kind, payload?.itemId, payload?.ownerConversationId);
      if (auxId) {
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (!isMainCaller(event)) {
        return { ok: false, error: "forbidden" };
      }
      if (existing && NON_COBROWSER_KINDS.has(existing.kind)) {
        return reclaimItemToMainAsync({
          itemKey: existing.itemKey,
          activateInMain: payload?.activateInMain !== false,
        });
      }
      return reclaimItemToMain({
        kind: payload?.kind,
        itemId: payload?.itemId,
        ownerConversationId: payload?.ownerConversationId,
        itemKey: payload?.itemKey,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Aux window can reclaim ALL items of a held conversation in THIS aux window back to main.
    ipcMain.handle("aux:reclaim-conversation", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      const cid = String(payload?.conversationId || "").trim();
      if (!cid) return { ok: false, error: "invalid_conversation_id" };
      if (auxId) {
        const reqAuxId = String(payload?.auxWindowId || "").trim();
        if (reqAuxId && reqAuxId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
        try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-conv-switch"); } catch (_e) {}
        const snap = state.getAuxWindowSnapshot(auxId);
        const holdsConv = Boolean(snap?.conversations?.some((c) => c.conversationId === cid));
        if (!holdsConv) return { ok: false, error: "forbidden_conversation_not_in_aux" };
        return reclaimConversationToMainAsync({
          auxWindowId: auxId,
          conversationId: cid,
          activateInMain: payload?.activateInMain !== false,
        });
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const targetAuxId = String(payload?.auxWindowId || "").trim();
      if (!targetAuxId) return { ok: false, error: "invalid_aux_window_id" };
      return reclaimConversationToMainAsync({
        auxWindowId: targetAuxId,
        conversationId: cid,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Aux window can reclaim ALL items (across all conversations & modalities) in THIS aux window back to main.
    ipcMain.handle("aux:reclaim-window", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (auxId) {
        const reqAuxId = String(payload?.auxWindowId || "").trim();
        if (reqAuxId && reqAuxId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
        return reclaimWindowToMainAsync({
          auxWindowId: auxId,
          activateInMain: payload?.activateInMain !== false,
        });
      }
      if (!isMainCaller(event)) return { ok: false, error: "forbidden" };
      const targetAuxId = String(payload?.auxWindowId || "").trim();
      if (!targetAuxId) return { ok: false, error: "invalid_aux_window_id" };
      return reclaimWindowToMainAsync({
        auxWindowId: targetAuxId,
        activateInMain: payload?.activateInMain !== false,
      });
    });

    // Aux window ONLY: genuinely close a webpage tab (or all tabs of one conversation in THIS aux window),
    // honoring beforeunload/unsaved-content protection and never touching other conversations or main window.
    ipcMain.handle("aux:close-item", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      return closeItemInAux({
        auxWindowId: auxId,
        itemKey: payload?.itemKey,
        forceDeleted: payload?.forceDeleted === true,
      });
    });

    // Aux window ONLY: open a FlowDoc subdocument / linked document inside THIS aux window (same conversation).
    // Routes through `moveItemFromAuxSafely` so opening a doc currently hosted in ANOTHER aux window
    // can never rip it away bypassing that window's live export / commit-lock guard!
    ipcMain.handle("aux:open-subdoc-in-aux", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      if (isAuxWindowMutating(auxId)) {
        return { ok: false, blocked: true, reason: "reclaim_in_progress", userMessage: "当前窗口正在收回或关闭校验中，请稍候。" };
      }
      const docId = String(payload?.docId || "").trim();
      const convId = String(payload?.ownerConversationId || "").trim();
      if (!docId || !convId || convId === "__global__" || convId === STANDALONE_FLOWTASK_CONV_ID) {
        return { ok: false, error: "invalid_params" };
      }
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!snap || !snap.conversations.some((c) => c.conversationId === convId)) {
        return { ok: false, error: "forbidden_conversation_not_in_aux" };
      }
      const res = await moveItemFromAuxSafely({
        kind: "cowriter",
        itemId: docId,
        ownerConversationId: convId,
        title: String(payload?.title || docId),
        meta: { docKind: String(payload?.docKind || "").trim().toLowerCase() },
        targetAuxWindowId: auxId,
        activateWindow: true,
        activateInAux: true,
        syncConversation: false,
      });
      if (res?.ok) {
        broadcastGlobalStateToMain({
          openedSubdocs: [{ docId, ownerConversationId: convId, title: String(payload?.title || "") }],
        });
      }
      return res;
    });

    // Aux window ONLY: jump to a conversation in the main window (e.g. clicking a conversation
    // inside standalone FlowTask ProjectWorkspace Chats panel).
    ipcMain.handle("aux:focus-main-conversation", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const cid = String(payload?.conversationId || "").trim();
      if (!cid || cid === "__global__" || cid === STANDALONE_FLOWTASK_CONV_ID) {
        return { ok: false, error: "invalid_conversation_id" };
      }
      const mw = ensureMainWindowAvailable();
      if (!mw || mw.isDestroyed()) return { ok: false, error: "main_window_unavailable" };
      try {
        mw.webContents.send("aux:conversation-sync", {
          conversationId: cid,
          seq: Date.now(),
          sourceWindowId: auxId,
          stealFocus: true,
          clearUnread: false,
          openFromProjectWorkspace: true,
        });
        if (mw.isMinimized?.()) mw.restore();
        mw.show?.();
        mw.focus?.();
      } catch (_e) {}
      return { ok: true };
    });

    // Aux window ONLY: notify main window when a FlowTask project is edited or deleted from EditProjectModal.
    ipcMain.handle("aux:notify-project-mutated", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const projectId = String(payload?.projectId || "").trim();
      const action = String(payload?.action || "").trim();
      if (!projectId || (action !== "updated" && action !== "deleted")) {
        return { ok: false, error: "invalid_params" };
      }
      broadcastGlobalStateToMain({
        projectMutations: [
          {
            projectId,
            action,
            project: payload?.project && typeof payload.project === "object" ? payload.project : null,
          },
        ],
      });
      return { ok: true };
    });

    ipcMain.handle("aux:close-conversation", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      return closeConversationInAux({
        auxWindowId: auxId,
        conversationId: payload?.conversationId,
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
        try { deps?.browserView?.hideAuxChromeIfHosted?.(targetAuxId, "aux-tab-switch"); } catch (_e) {}
        sendAuxSnapshot(targetAuxId);
        deps?.browserView?.applyBounds?.();
        broadcastGlobalStateToMain();
        sessionCtrl?.persistNow?.("select-inner-tab");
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
      if (res.ok) {
        sendAuxSnapshot(auxId);
        sessionCtrl?.persistNow?.("reorder-inner-tab");
      }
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

    // Create a brand-new CoBrowser tab owned by THIS aux window's currently displayed conversation
    // (never leaking to main window's active conversation!) and dock it directly in this aux window.
    ipcMain.handle("aux:new-tab", async (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const snap = state.getAuxWindowSnapshot(auxId);
      const targetConvId = String(snap?.displayedConversationId || "").trim();
      if (!targetConvId) return { ok: false, error: "no_displayed_conversation" };
      if (typeof deps?.browserView?.execCommand !== "function") {
        return { ok: false, error: "unavailable" };
      }
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-new-tab"); } catch (_e) {}
      const hostRec = hostWindows.get(auxId);
      const hostZoom = hostRec && Number.isFinite(Number(hostRec.zoomFactor)) && Number(hostRec.zoomFactor) > 0
        ? Number(hostRec.zoomFactor)
        : null;
      const created = await deps.browserView.execCommand(
        "tab.new",
        {
          url: "flops://newtab",
          localFirst: true,
          ...(hostZoom != null ? { initialZoomFactor: hostZoom } : {}),
        },
        { origin: "user", conversationId: targetConvId },
      );
      if (!created || !created.ok || !created.id) {
        return { ok: false, error: created?.error || "new_tab_failed" };
      }
      return browserViewBridge.dockCreatedTabInAux(auxId, created.id, targetConvId);
    });

    ipcMain.handle("aux:toggle-chrome", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      const snap = state.getAuxWindowSnapshot(auxId);
      if (!rec || !snap) return { ok: false, error: "not_found" };
      const activeItem = (snap.items || []).find((i) => i.itemKey === snap.activeItemKey) || snap.items?.[0] || null;
      const gkey = String(snap.displayedConversationId || activeItem?.ownerConversationId || "").trim();
      if (!gkey) return { ok: false, error: "no_displayed_conversation" };
      if (typeof deps?.browserView?.toggleAuxChrome !== "function") {
        return { ok: false, error: "unavailable" };
      }
      return deps.browserView.toggleAuxChrome({
        auxId,
        gkey,
        itemId: activeItem?.itemId || "",
        mode: payload?.mode || "menu",
        anchorX: payload?.anchorX ?? null,
        bounds: payload?.bounds || rec.viewportBounds || null,
        page: payload?.page || null,
      });
    });

    ipcMain.handle("aux:dismiss-chrome", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-renderer-dismiss"); } catch (_e) {}
      return { ok: true };
    });

    ipcMain.handle("aux:set-zoom", (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      if (typeof deps?.browserView?.setAuxHostZoom !== "function") {
        const rec = hostWindows.get(auxId);
        if (!rec) return { ok: false, error: "not_found" };
        rec.zoomFactor = normalizeZoom(payload?.zoom);
        return { ok: true, zoom: rec.zoomFactor };
      }
      const zoom = deps.browserView.setAuxHostZoom(auxId, payload?.zoom);
      return { ok: true, zoom };
    });

    ipcMain.handle("aux:get-zoom", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const rec = hostWindows.get(auxId);
      return { ok: true, zoom: rec && Number.isFinite(rec.zoomFactor) ? rec.zoomFactor : ZOOM_DEFAULT };
    });

    ipcMain.handle("aux:list-bookmarks", async (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      if (typeof deps?.browserView?.listBookmarks !== "function") {
        return { ok: true, bookmarks: [] };
      }
      return deps.browserView.listBookmarks();
    });

    ipcMain.handle("aux:get-proxy-state", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const snap = state.getAuxWindowSnapshot(auxId);
      const activeItem = (snap?.items || []).find((i) => i.itemKey === snap.activeItemKey) || snap?.items?.[0] || null;
      const stateVal = deps?.browserView?.getPublicProxyState?.(activeItem?.itemId) || null;
      return { ok: true, state: stateVal };
    });

    ipcMain.handle("aux:get-ports-status", async (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      if (typeof deps?.getPortForwardStatus !== "function") {
        return { ok: false, error: "unavailable", message: "此版本 Desktop 不支持端口转发" };
      }
      try {
        const res = await deps.getPortForwardStatus();
        return res && typeof res === "object"
          ? res
          : { ok: false, error: "unavailable", message: "无法读取端口转发状态" };
      } catch (err) {
        return { ok: false, error: "port_status_failed", message: String(err?.message || err) };
      }
    });

    ipcMain.handle("aux:open-port-forward", (event) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-open-port-forward"); } catch (_e) {}
      if (typeof deps?.openPortForwardDialog === "function") {
        return deps.openPortForwardDialog({ fromAuxId: auxId });
      }
      const mw = ensureMainWindowAvailable();
      if (!mw || mw.isDestroyed() || mw.webContents?.isDestroyed?.()) {
        return { ok: false, error: "main_window_unavailable", userMessage: "主窗口当前不可用，无法打开端口转发。" };
      }
      try {
        mw.webContents.send("core:ports:open");
        if (mw.isMinimized?.()) mw.restore();
        mw.show?.();
        mw.focus?.();
      } catch (err) {
        return { ok: false, error: String(err?.message || "open_failed"), userMessage: "无法在主窗口打开端口转发。" };
      }
      return { ok: true };
    });

    ipcMain.handle("aux:open-management-tab", async (event, payload) => {
      const auxId = getAuxCallerId(event);
      if (!auxId) return { ok: false, error: "forbidden" };
      const snap = state.getAuxWindowSnapshot(auxId);
      const activeItem = (snap?.items || []).find((i) => i.itemKey === snap.activeItemKey) || snap?.items?.[0] || null;
      const conversationId = String(snap?.displayedConversationId || activeItem?.ownerConversationId || "").trim();
      if (typeof deps?.browserView?.openManagementTabFromAux !== "function") {
        return { ok: false, error: "unavailable", userMessage: "当前环境不支持在主窗口打开管理页。" };
      }
      try { deps?.browserView?.hideAuxChromeIfHosted?.(auxId, "aux-open-management-tab"); } catch (_e) {}
      return deps.browserView.openManagementTabFromAux({
        conversationId,
        kind: payload?.kind,
        subpage: payload?.subpage || "",
        origin: payload?.origin || "",
        targetWindowId: activeItem?.itemId || null,
      });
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
        if (isAuxWindowMutating(auxId)) {
          return { ok: false, blocked: true, reason: "reclaim_in_progress", userMessage: "当前窗口正在收回或关闭校验中，请稍候。" };
        }
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId, payload?.ownerConversationId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      }

      let canLossless = payload?.canLosslessTransfer !== false;
      let blockedReason = String(payload?.blockedReason || "").trim();
      let ownerConv = String(payload?.ownerConversationId || "").trim();
      let title = String(payload?.title || "");
      let url = String(payload?.url || "");
      let meta = payload?.meta && typeof payload.meta === "object" ? { ...payload.meta } : {};
      if (payload?.blockedCode) {
        meta.__blockedCode = String(payload.blockedCode).trim();
      }
      if (payload?.handoffState && typeof payload.handoffState === "object") {
        meta.__handoffState = payload.handoffState;
      }
      if (canLossless) {
        const v = validateTransfer({
          kind: payload?.kind,
          itemId: payload?.itemId,
          ownerConversationId: ownerConv,
          title,
          url,
          meta,
          canLosslessTransfer: canLossless,
          blockedReason,
        });
        if (!v.ok) {
          canLossless = false;
          blockedReason = v.userMessage || v.reason;
        } else {
          ownerConv = v.ownerConversationId;
          title = v.title || title;
          url = v.url || url;
          meta = { ...meta, ...(v.meta || {}) };
        }
      }
      const started = state.startDragSession({
        kind: payload?.kind,
        itemId: payload?.itemId,
        ownerConversationId: ownerConv,
        sourceWindowId,
        title,
        url,
        meta,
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
      if (isAuxWindowMutating(auxId)) {
        return { ok: false, blocked: true, reason: "reclaim_in_progress", userMessage: "目标辅助窗口正在收回或关闭校验中，请稍候。" };
      }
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
        if (isAuxWindowMutating(auxId)) {
          return { ok: false, blocked: true, reason: "reclaim_in_progress", userMessage: "当前窗口正在收回或关闭校验中，请稍候。" };
        }
        const existing = state.getItemPlacement(payload?.kind, payload?.itemId, payload?.ownerConversationId);
        if (!existing || existing.hostWindowId !== auxId) {
          return { ok: false, error: "forbidden" };
        }
      } else if (isMain && payload?.itemId) {
        const existing = state.getItemPlacement(payload?.kind || "cobrowser", payload.itemId, payload?.ownerConversationId);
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
        if (norm) {
          tabStripClientRects.set(callerId, norm);
          // On Windows, cold-starting the first transparent preview BrowserWindow on demand
          // can take 150-400ms+ (missing quick first drags). Pre-warm lazily once an active
          // tab strip mounts; security/logout/lock paths still destroy() and recreate cleanly.
          if ((deps?.platform || process.platform) === "win32" && !systemLocked && !systemSuspended) {
            try { ensureDragPreview()?.warm?.(); } catch (_e) {}
          }
          if (isMain && !systemLocked && !systemSuspended) {
            scheduleSpareAuxWarm("tab-strip-mounted", SPARE_WARM_IDLE_DELAY_MS);
          }
        } else {
          tabStripClientRects.delete(callerId);
        }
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

  function beginAppQuit(reason = "app-quit") {
    shuttingDown = true;
    destroySpareAuxWindow(`quit:${reason}`);
    const res = sessionCtrl ? sessionCtrl.beginAppQuit(reason) : { ok: true, frozen: true };
    if (res?.quitPersistFailed) {
      // B-4: Quit persist failure must never be silent; surface a non-blocking OS notification
      // if supported (without blocking app shutdown) plus stderr/banner sync.
      try {
        syncPersistenceWarningToWindows();
        const { Notification } = require("electron");
        if (typeof Notification?.isSupported === "function" && Notification.isSupported()) {
          new Notification({
            title: "Flops 辅助窗口恢复状态保存失败",
            body: buildPersistenceWarning()?.message || "退出时未能写入辅助窗口恢复快照，重启后可能无法完整恢复。",
          }).show();
        }
      } catch (_e) {}
    }
    return res;
  }

  function flushPersistedState(reason = "flush") {
    return sessionCtrl ? sessionCtrl.flushPersistedState(reason) : { ok: false };
  }

  function retryPendingRestore(reason = "external-retry") {
    return sessionCtrl ? sessionCtrl.retryPendingRestore(reason) : Promise.resolve({ ok: true, skipped: true });
  }

  function destroyAll() {
    beginAppQuit("destroy-all");
    sessionCtrl?.dispose?.();
    clearDragTimeout();
    clearPtrDragTimeout();
    clearVolatileRuntimeState();
    currentSessionContext = null;
    activePtrDrag = null;
    finalizeAllActiveHandoffsImmediate("destroy-all");
    previewHandoffAuxId = "";
    previewHandoffDragId = "";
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
    destroySpareAuxWindow("destroy-all");
    devLightAuxUnsupportedOrigins.clear();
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
    reclaimWindowToMain,
    reclaimWindowToMainAsync,
    closeItemInAux,
    closeConversationInAux,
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
    isSpareWindow,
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
    getSpareWindowForTest: () => (spareAux ? { ...spareAux } : null),
    ensureSpareAuxWindowForTest: (opts) => ensureSpareAuxWindow(opts),
    getGlobalSnapshot: () => state.getGlobalSnapshot(),
    getAuxWindowSnapshot: (auxId) => state.getAuxWindowSnapshot(auxId),
    getHostBrowserWindow: (auxId) => hostWindows.get(auxId)?.bw || null,
    getHostZoom: (auxId) => hostWindows.get(auxId)?.zoomFactor ?? null,
    beginAppQuit,
    flushPersistedState,
    retryPendingRestore,
    setMainConversationOrder: (ids) => {
      const res = state.setMainConversationOrder(Array.isArray(ids) ? ids : []);
      if (res.affectedAuxWindowIds.length > 0) {
        for (const auxId of res.affectedAuxWindowIds) sendAuxSnapshot(auxId);
        broadcastGlobalStateToMain();
      }
      return res;
    },
    getPersistenceStatus: () => sessionCtrl?.getStatus?.() || null,
    destroyAll,
    __state: state,
  };
}

module.exports = {
  createAuxWorkspaceManager,
  MAIN_HOST_ID,
};
