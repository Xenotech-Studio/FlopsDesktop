"use strict";

const {
  STANDALONE_FLOWTASK_CONV_ID,
  STORAGE_KINDS,
  buildAuxScopeKey,
  itemAllMatchKeys,
  itemMatchesRef,
  sanitizePersistedWindow,
  classifyRuntimeItemForPersistence,
  readAuxScopeWindows,
  readAuxScopeWindowsDetailed,
  rehydrateEncryptedScopeWindows,
  writeAuxScopeWindows,
  buildScopeSnapshotFromRuntime,
  reconcilePersistedAuxWindows,
  resolveAuxWindowCreationGeometry,
} = require("./auxWorkspaceStateStore");

const DEFAULT_FETCH_TIMEOUT_MS = 6000;
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([3000, 6000, 12000, 30000]);

function cleanStr(raw) {
  return String(raw == null ? "" : raw).trim();
}

function isAbortLikeError(err) {
  const name = cleanStr(err?.name);
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Strictly read-only conversation & tab authority fetcher against Flops server.
 *
 * Uses ONLY the dedicated authenticated read-only endpoint:
 *   `GET /api/cobrowser/restore-authority?conversation_id={cid}`
 * Expected success payload (HTTP 200):
 *   `{ ok: true, storage_verified: true, shared_tabs: [...], windows: [...] }`
 *
 * Fail-closed invariants:
 *  - NEVER falls back to legacy `GET /api/cobrowser/shared_tabs` or `GET /api/cobrowser/windows`
 *    (those endpoints swallow Redis errors into HTTP 200 `[]` and legacy `list_shared_tabs`
 *    can even call `srem` on stale keys when a read fails!).
 *  - Old servers returning HTTP 404 on `/api/cobrowser/restore-authority` are treated strictly
 *    as `status: "unknown"` (`restore_authority_unsupported_404`) -> persisted records are
 *    retained intact, never pruned as closed.
 *  - Any non-2xx, missing `storage_verified === true`, malformed JSON, timeout, or network
 *    error is strictly `status: "unknown"` (`UNKNOWN_RETRYABLE`).
 *  - Honest boundary: `storage_verified: true` proves no Redis read error was swallowed during
 *    that request; it does NOT claim detectability of catastrophic Redis data wipes, and
 *    per-conversation GETs are NOT an atomic cross-request snapshot.
 */
async function fetchConversationAuthority({
  fetchFn,
  serverBaseUrl,
  accessToken,
  conversationId,
  needsRestoreAuthority = true,
  needsFlowtaskProjects = false,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  parentSignal = null,
} = {}) {
  const base = cleanStr(serverBaseUrl).replace(/\/+$/, "");
  const token = cleanStr(accessToken);
  const cid = cleanStr(conversationId);
  if (typeof fetchFn !== "function" || !base || !token || !cid) {
    return {
      meta: { status: "unknown", reason: "missing_credentials" },
      sharedTabs: { status: "unknown", reason: "missing_credentials", authoritative: false },
      windows: { status: "unknown", reason: "missing_credentials", authoritative: false },
    };
  }

  const headers = { Authorization: `Bearer ${token}` };

  async function safeJsonGet(urlPath) {
    if (parentSignal?.aborted) {
      return { ok: false, httpStatus: 0, resOk: false, body: null, error: "aborted" };
    }
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const onParentAbort = () => {
      try { controller?.abort(); } catch (_e) {}
    };
    if (parentSignal && controller) {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
    const timer = controller && timeoutMs > 0
      ? setTimeout(() => { try { controller.abort(); } catch (_e) {} }, timeoutMs)
      : null;
    if (timer?.unref) timer.unref();
    try {
      const res = await fetchFn(`${base}${urlPath}`, {
        method: "GET",
        headers,
        ...(controller ? { signal: controller.signal } : {}),
      });
      let body = null;
      try {
        body = await res.json();
      } catch (_jsonErr) {
        body = null;
      }
      return { ok: true, httpStatus: Number(res?.status || 0), resOk: Boolean(res?.ok), body };
    } catch (err) {
      return {
        ok: false,
        httpStatus: 0,
        resOk: false,
        body: null,
        error: parentSignal?.aborted ? "aborted" : (isAbortLikeError(err) ? "timeout" : cleanStr(err?.message || "network_error")),
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal && controller) {
        try { parentSignal.removeEventListener("abort", onParentAbort); } catch (_e) {}
      }
    }
  }

  // Standalone FlowTask project scope: verify directly via read-only /api/flowtask/projects
  if (cid === STANDALONE_FLOWTASK_CONV_ID) {
    const projRes = await safeJsonGet("/api/flowtask/projects");
    if (projRes.ok && projRes.resOk && projRes.httpStatus === 200 && projRes.body != null) {
      const rows = Array.isArray(projRes.body)
        ? projRes.body
        : (Array.isArray(projRes.body?.projects) ? projRes.body.projects : null);
      if (rows) {
        return {
          meta: { status: "alive" },
          flowtaskProjects: { status: "ok", rows },
          sharedTabs: { status: "unknown", reason: "not_requested", authoritative: false },
          windows: { status: "unknown", reason: "not_requested", authoritative: false },
        };
      }
    }
    return {
      meta: { status: "alive" },
      flowtaskProjects: {
        status: "unknown",
        reason: !projRes.ok ? (projRes.error || "flowtask_network_error") : `flowtask_http_${projRes.httpStatus || "error"}`,
      },
      sharedTabs: { status: "unknown", reason: "not_requested", authoritative: false },
      windows: { status: "unknown", reason: "not_requested", authoritative: false },
    };
  }

  // 1. Conversation meta check (pure read-only, zero side effects)
  const metaRes = await safeJsonGet(`/api/conversations/${encodeURIComponent(cid)}/meta`);
  let meta;
  if (!metaRes.ok) {
    meta = { status: "unknown", reason: metaRes.error || "meta_network_error" };
  } else if (metaRes.resOk && metaRes.httpStatus === 200 && metaRes.body && typeof metaRes.body === "object") {
    const hasCowriterLayout = Object.prototype.hasOwnProperty.call(metaRes.body, "cowriter_layout");
    const cwLayout =
      metaRes.body.cowriter_layout && typeof metaRes.body.cowriter_layout === "object"
        ? metaRes.body.cowriter_layout
        : null;
    meta = { status: "alive", hasCowriterLayout, cowriterLayout: cwLayout };
  } else if (
    metaRes.httpStatus === 404 &&
    metaRes.body &&
    typeof metaRes.body === "object" &&
    cleanStr(metaRes.body.detail) === "Conversation not found"
  ) {
    meta = { status: "deleted", reason: "conversation_not_found" };
  } else {
    meta = {
      status: "unknown",
      reason: `meta_http_${metaRes.httpStatus || "error"}`,
    };
  }

  if (meta.status !== "alive") {
    return {
      meta,
      sharedTabs: { status: "unknown", reason: "skipped_on_meta", authoritative: false },
      windows: { status: "unknown", reason: "skipped_on_meta", authoritative: false },
    };
  }

  let flowtaskProjects = null;
  if (needsFlowtaskProjects) {
    const projRes = await safeJsonGet("/api/flowtask/projects");
    if (projRes.ok && projRes.resOk && projRes.httpStatus === 200 && projRes.body != null) {
      const rows = Array.isArray(projRes.body)
        ? projRes.body
        : (Array.isArray(projRes.body?.projects) ? projRes.body.projects : null);
      if (rows) {
        flowtaskProjects = { status: "ok", rows };
      }
    }
    if (!flowtaskProjects) {
      flowtaskProjects = {
        status: "unknown",
        reason: !projRes.ok ? (projRes.error || "flowtask_network_error") : `flowtask_http_${projRes.httpStatus || "error"}`,
      };
    }
  }

  if (!needsRestoreAuthority) {
    return {
      meta,
      ...(flowtaskProjects ? { flowtaskProjects } : {}),
      sharedTabs: { status: "unknown", reason: "not_requested", authoritative: false },
      windows: { status: "unknown", reason: "not_requested", authoritative: false },
    };
  }

  // 2. Dedicated authenticated read-only authority check (NEVER falls back to legacy list endpoints!)
  const authRes = await safeJsonGet(`/api/cobrowser/restore-authority?conversation_id=${encodeURIComponent(cid)}`);
  if (
    authRes.ok &&
    authRes.resOk &&
    authRes.httpStatus === 200 &&
    authRes.body &&
    authRes.body.ok === true &&
    authRes.body.storage_verified === true &&
    Array.isArray(authRes.body.shared_tabs) &&
    Array.isArray(authRes.body.windows)
  ) {
    // Defensive checks against in-flight v1->v2 migration, partial snapshots, missing/corrupt
    // rows, or conversation ownership mismatch (fail-closed -> UNKNOWN_RETRYABLE, never prune!).
    const body = authRes.body;
    const echoedCid = cleanStr(body.conversation_id);
    if (body.migrating === true || body.migration_in_progress === true) {
      return {
        meta,
        ...(flowtaskProjects ? { flowtaskProjects } : {}),
        sharedTabs: { status: "unknown", reason: "restore_authority_migrating", authoritative: false },
        windows: { status: "unknown", reason: "restore_authority_migrating", authoritative: false },
      };
    }
    if (body.partial === true || body.incomplete === true || body.snapshot_incomplete === true) {
      return {
        meta,
        ...(flowtaskProjects ? { flowtaskProjects } : {}),
        sharedTabs: { status: "unknown", reason: "restore_authority_partial", authoritative: false },
        windows: { status: "unknown", reason: "restore_authority_partial", authoritative: false },
      };
    }
    if (echoedCid && echoedCid !== cid) {
      return {
        meta,
        ...(flowtaskProjects ? { flowtaskProjects } : {}),
        sharedTabs: { status: "unknown", reason: "restore_authority_conversation_mismatch", authoritative: false },
        windows: { status: "unknown", reason: "restore_authority_conversation_mismatch", authoritative: false },
      };
    }
    const hasMalformedSharedRow = body.shared_tabs.some(
      (r) =>
        !r ||
        typeof r !== "object" ||
        !cleanStr(r.shared_tab_id) ||
        (cleanStr(r.conversation_id) && cleanStr(r.conversation_id) !== cid),
    );
    const hasMalformedWindowRow = body.windows.some(
      (r) =>
        !r ||
        typeof r !== "object" ||
        !cleanStr(r.window_id) ||
        (cleanStr(r.owner_conversation_id) && cleanStr(r.owner_conversation_id) !== cid),
    );
    if (hasMalformedSharedRow || hasMalformedWindowRow) {
      return {
        meta,
        ...(flowtaskProjects ? { flowtaskProjects } : {}),
        sharedTabs: { status: "unknown", reason: "restore_authority_malformed_or_foreign_row", authoritative: false },
        windows: { status: "unknown", reason: "restore_authority_malformed_or_foreign_row", authoritative: false },
      };
    }
    const closedSharedTabIds = Array.isArray(body.closed_shared_tab_ids)
      ? new Set(body.closed_shared_tab_ids.map((id) => cleanStr(id)).filter(Boolean))
      : undefined;
    const closedWindowIds = Array.isArray(body.closed_window_ids)
      ? new Set(body.closed_window_ids.map((id) => cleanStr(id)).filter(Boolean))
      : undefined;
    return {
      meta,
      ...(flowtaskProjects ? { flowtaskProjects } : {}),
      sharedTabs: {
        status: "ok",
        rows: body.shared_tabs,
        authoritative: true,
      },
      windows: {
        status: "ok",
        rows: body.windows,
        authoritative: true,
      },
      ...(closedSharedTabIds ? { closedSharedTabIds } : {}),
      ...(closedWindowIds ? { closedWindowIds } : {}),
    };
  }

  const failReason = !authRes.ok
    ? (authRes.error || "restore_authority_network_error")
    : authRes.httpStatus === 404
      ? "restore_authority_unsupported_404"
      : authRes.httpStatus !== 200
        ? `restore_authority_http_${authRes.httpStatus || "error"}`
        : "restore_authority_storage_unverified";

  return {
    meta,
    ...(flowtaskProjects ? { flowtaskProjects } : {}),
    sharedTabs: { status: "unknown", reason: failReason, authoritative: false },
    windows: { status: "unknown", reason: failReason, authoritative: false },
  };
}

function mergePendingWindowLists(basePending, extraPending) {
  const merged = [];
  const bySlot = new Map();
  for (const raw of [...(Array.isArray(basePending) ? basePending : []), ...(Array.isArray(extraPending) ? extraPending : [])]) {
    const clean = sanitizePersistedWindow(raw);
    if (!clean) continue;
    const existing = bySlot.get(clean.slotId);
    if (!existing) {
      bySlot.set(clean.slotId, clean);
      merged.push(clean);
      continue;
    }
    for (const cid of clean.convOrder) {
      if (!existing.convOrder.includes(cid)) {
        existing.convOrder.push(cid);
        existing.conversations[cid] = clean.conversations[cid];
      } else {
        const dest = existing.conversations[cid];
        const seen = new Set((dest.items || []).map((i) => JSON.stringify([i.storageKind, i.sharedTabId || "", i.itemId || ""])));
        for (const it of clean.conversations[cid]?.items || []) {
          const k = JSON.stringify([it.storageKind, it.sharedTabId || "", it.itemId || ""]);
          if (!seen.has(k)) {
            seen.add(k);
            dest.items.push(it);
          }
        }
      }
    }
  }
  return merged;
}

/**
 * Self-contained persistence + quit-freeze + account-scoped restore coordinator
 * for Auxiliary Workspace Windows (hardened against audit items B1–B4, N1–N5).
 */
function createAuxWorkspaceSessionController({
  getStateFilePath,
  fetchFn = typeof fetch === "function" ? fetch : null,
  getScreen = () => null,
  safeStorage = null,
  platform = process.platform,
  env = process.env,
  getLiveRuntimeWindows = () => [],
  getLiveHostedItemKeys = () => new Set(),
  getConsumedNewtabIds = () => new Set(),
  getLocallyClosedSharedTabs = () => new Map(),
  isNetworkBlocked = () => false,
  materializeAndDockWindow = async () => ({ ok: false, retryable: true }),
  onPersisted = null,
  onPersistError = null,
  onRestoreSettled = null,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  persistRetryDelayMs = 2000,
} = {}) {
  let activeIdentity = {
    serverBaseUrl: "",
    userId: "",
    deviceId: "",
    accessToken: "",
    scopeKey: "",
  };
  let appQuitting = false;
  let accountTransitioning = false;
  let restoreEpoch = 0;
  let inFlightEpoch = 0;
  let activeFetchController = null;
  let pendingRerunReason = "";
  let retryAttempt = 0;
  let retryTimer = null;
  let debounceSaveTimer = null;
  let persistRetryTimer = null;
  let persistDirty = false;
  let persistFailureCount = 0;
  let lastPersistError = null;
  let lastQuitPersistFailure = null;
  let secureStorageUnavailable = false;
  let pendingWindows = [];
  let cancelledSlots = new Set(); // N3: slots manually closed by user while partially restored
  let explicitlyDroppedItemIds = new Set(); // B-2: explicit user closes & confirmed-closed/deleted items allowed to drop even if locked/corrupt
  let restoredScopeKeys = new Set();
  let lastUnverifiedAbsenceCount = 0;
  let unsupportedAuthorityEndpoint = false;

  function abortActiveFetches() {
    if (activeFetchController) {
      try { activeFetchController.abort(); } catch (_e) {}
      activeFetchController = null;
    }
  }

  function resolveFilePath() {
    return typeof getStateFilePath === "function" ? cleanStr(getStateFilePath()) : cleanStr(getStateFilePath);
  }

  function clearRetryTimer() {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function clearDebounceSaveTimer() {
    if (debounceSaveTimer) {
      clearTimeout(debounceSaveTimer);
      debounceSaveTimer = null;
    }
  }

  function clearPersistRetryTimer() {
    if (persistRetryTimer) {
      clearTimeout(persistRetryTimer);
      persistRetryTimer = null;
    }
  }

  function schedulePersistRetry(reason = "persist-retry") {
    if (appQuitting || accountTransitioning || !activeIdentity.scopeKey) return;
    if (persistRetryTimer) return;
    const delay = Math.max(50, Number(persistRetryDelayMs) || 2000);
    persistRetryTimer = setTimeout(() => {
      persistRetryTimer = null;
      if (!persistDirty || isWriteFrozen() || !activeIdentity.scopeKey) return;
      persistNow(`retry:${reason}`);
    }, delay);
    if (persistRetryTimer.unref) persistRetryTimer.unref();
  }

  function isWriteFrozen() {
    return appQuitting || accountTransitioning;
  }

  function collectAlreadyLiveKeys(deviceId) {
    const keys = new Set();
    const extra = typeof getLiveHostedItemKeys === "function" ? getLiveHostedItemKeys() : null;
    if (extra instanceof Set || Array.isArray(extra)) {
      for (const k of extra) if (k) keys.add(String(k));
    }
    const liveWindows = typeof getLiveRuntimeWindows === "function" ? getLiveRuntimeWindows() : [];
    for (const w of Array.isArray(liveWindows) ? liveWindows : []) {
      for (const cid of w?.convOrder || []) {
        for (const pair of w?.itemsByConv?.[cid] || []) {
          const classified = classifyRuntimeItemForPersistence(pair?.item || pair, pair?.liveSummary || null);
          if (!classified) continue;
          for (const k of itemAllMatchKeys(classified, deviceId)) keys.add(k);
        }
      }
    }
    return keys;
  }

  function captureCurrentScopeWindows() {
    const live = typeof getLiveRuntimeWindows === "function" ? getLiveRuntimeWindows() : [];
    return buildScopeSnapshotFromRuntime({
      liveAuxWindows: live,
      unresolvedPendingWindows: pendingWindows,
      deviceId: activeIdentity.deviceId,
    });
  }

  function persistNow(reason = "manual") {
    clearDebounceSaveTimer();
    if (isWriteFrozen()) return { ok: false, frozen: true, reason };
    const scopeKey = activeIdentity.scopeKey;
    const filePath = resolveFilePath();
    if (!scopeKey || !filePath) return { ok: false, reason: "no_scope_or_path" };
    const windows = captureCurrentScopeWindows();
    const writeRes = writeAuxScopeWindows(filePath, scopeKey, windows, {
      safeStorage,
      platform,
      allowDropLockedItemIds: explicitlyDroppedItemIds.size > 0 ? explicitlyDroppedItemIds : null,
    });
    const ok = Boolean(writeRes && writeRes.ok === true);
    secureStorageUnavailable = Boolean(writeRes?.secureStorageUnavailable);
    if (ok) {
      persistDirty = false;
      lastPersistError = null;
      clearPersistRetryTimer();
    } else {
      persistDirty = true;
      persistFailureCount += 1;
      lastPersistError = {
        at: Date.now(),
        trigger: reason,
        code: cleanStr(writeRes?.reason || "write_failed"),
        message: cleanStr(writeRes?.error || ""),
      };
      try {
        console.warn("[aux-workspace-restore] persist failed:", lastPersistError);
      } catch (_e) {}
      if (typeof onPersistError === "function") {
        try { onPersistError({ ...lastPersistError, scopeKey, windowCount: windows.length, secureStorageUnavailable }); } catch (_e) {}
      }
      // Retry transient write failures automatically; do NOT spin forever on permanent errors.
      const nonRetryablePersistCodes = new Set([
        "store_corrupted",
        "unsupported_future_version",
        "lock_corrupted",
        "lock_unavailable",
      ]);
      if (!nonRetryablePersistCodes.has(lastPersistError.code)) {
        schedulePersistRetry(reason);
      }
    }
    if (typeof onPersisted === "function") {
      try {
        onPersisted({
          ok,
          reason,
          scopeKey,
          windowCount: windows.length,
          errorCode: ok ? "" : (lastPersistError?.code || "write_failed"),
          secureStorageUnavailable,
          persistDirty,
        });
      } catch (_e) {}
    }
    return {
      ok,
      scopeKey,
      windowCount: windows.length,
      reason,
      errorCode: ok ? "" : (lastPersistError?.code || "write_failed"),
      secureStorageUnavailable,
    };
  }

  function pruneItemsFromPendingWindows(dropIdSet) {
    if (!dropIdSet || dropIdSet.size === 0 || pendingWindows.length === 0) return;
    const nextPending = [];
    for (const win of pendingWindows) {
      if (!win || !win.conversations) continue;
      const nextConvOrder = [];
      const nextConversations = {};
      for (const cid of win.convOrder || []) {
        const bucket = win.conversations[cid];
        if (!bucket || !Array.isArray(bucket.items)) continue;
        const kept = bucket.items.filter((it) => {
          const id = cleanStr(it?.itemId);
          return !id || !dropIdSet.has(id);
        });
        if (kept.length === 0) continue;
        nextConvOrder.push(cid);
        const activeMatch = kept.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || kept[0];
        nextConversations[cid] = {
          activeItemRef: {
            kind: activeMatch.kind || "cobrowser",
            storageKind: activeMatch.storageKind,
            ...(activeMatch.sharedTabId ? { sharedTabId: activeMatch.sharedTabId } : {}),
            ...(activeMatch.itemId ? { itemId: activeMatch.itemId } : {}),
          },
          items: kept,
        };
      }
      if (nextConvOrder.length === 0) continue;
      nextPending.push({
        ...win,
        convOrder: nextConvOrder,
        lastVisibleConvId: nextConvOrder.includes(win.lastVisibleConvId) ? win.lastVisibleConvId : nextConvOrder[0],
        conversations: nextConversations,
      });
    }
    pendingWindows = nextPending;
  }

  /**
   * B-2: Record item IDs explicitly closed by the user (or confirmed deleted by server)
   * so locked/corrupt encrypted records for THOSE specific items are removed from both
   * `pendingWindows` and disk instead of resurrected, while all other locked/corrupt
   * records remain protected!
   */
  function markItemsExplicitlyClosed(itemIds) {
    if (!itemIds) return;
    const list = itemIds instanceof Set || Array.isArray(itemIds) ? itemIds : [itemIds];
    const added = new Set();
    for (const raw of list) {
      const id = cleanStr(raw);
      if (id) {
        explicitlyDroppedItemIds.add(id);
        added.add(id);
      }
    }
    if (added.size > 0) {
      pruneItemsFromPendingWindows(added);
    }
  }

  function unmarkItemsExplicitlyClosed(itemIds) {
    if (!itemIds) return;
    const list = itemIds instanceof Set || Array.isArray(itemIds) ? itemIds : [itemIds];
    for (const raw of list) {
      const id = cleanStr(raw);
      if (id) explicitlyDroppedItemIds.delete(id);
    }
  }

  function schedulePersist(reason = "debounced", delayMs = 350) {
    if (isWriteFrozen()) return;
    if (!activeIdentity.scopeKey) return;
    clearDebounceSaveTimer();
    debounceSaveTimer = setTimeout(() => {
      debounceSaveTimer = null;
      persistNow(reason);
    }, Math.max(0, Number(delayMs) || 0));
    if (debounceSaveTimer.unref) debounceSaveTimer.unref();
  }

  /**
   * N3: When user manually closes a partially restored aux window, cancel any pending
   * unresolved conversations for that `slotId` so it NEVER pops back up when the server recovers!
   */
  function cancelPendingSlot(slotId, reason = "manual-aux-close") {
    const sid = cleanStr(slotId);
    if (!sid || isWriteFrozen()) return false;
    cancelledSlots.add(sid);
    const matching = pendingWindows.filter((w) => w && w.slotId === sid);
    for (const win of matching) {
      for (const cid of win.convOrder || []) {
        for (const it of win.conversations?.[cid]?.items || []) {
          if (it?.itemId) explicitlyDroppedItemIds.add(cleanStr(it.itemId));
        }
      }
    }
    const before = pendingWindows.length;
    pendingWindows = pendingWindows.filter((w) => w && w.slotId !== sid);
    if (pendingWindows.length !== before) {
      persistNow(`cancel-pending:${reason}`);
      return true;
    }
    return false;
  }

  function beginAppQuit(reason = "app-quit") {
    if (appQuitting) return { ok: true, alreadyQuitting: true };
    clearRetryTimer();
    clearDebounceSaveTimer();
    clearPersistRetryTimer();
    pendingRerunReason = "";
    restoreEpoch += 1;
    abortActiveFetches();
    let flushed = { ok: false };
    if (activeIdentity.scopeKey && !accountTransitioning) {
      flushed = persistNow(reason);
      if (!flushed.ok) {
        lastQuitPersistFailure = {
          at: Date.now(),
          reason,
          code: cleanStr(flushed.errorCode || lastPersistError?.code || "quit_persist_failed"),
          message: cleanStr(lastPersistError?.message || ""),
        };
        try {
          console.error("[aux-workspace-restore] CRITICAL: failed to save aux workspace state during quit:", lastQuitPersistFailure);
        } catch (_e) {}
      } else {
        lastQuitPersistFailure = null;
      }
    }
    appQuitting = true;
    return { ok: true, frozen: true, flushed, quitPersistFailed: Boolean(lastQuitPersistFailure) };
  }

  function flushPersistedState(reason = "flush") {
    if (isWriteFrozen()) return { ok: false, frozen: true };
    return persistNow(reason);
  }

  function resetScopePersistenceHealth() {
    persistDirty = false;
    persistFailureCount = 0;
    lastPersistError = null;
    lastQuitPersistFailure = null;
    secureStorageUnavailable = false;
  }

  function notifyPersistenceStatusChanged(reason, scopeKey = "") {
    if (typeof onPersisted !== "function") return;
    try {
      onPersisted({
        ok: !persistDirty && !secureStorageUnavailable,
        reason,
        scopeKey,
        windowCount: pendingWindows.length,
        errorCode: lastPersistError?.code || "",
        secureStorageUnavailable,
        persistDirty,
      });
    } catch (_e) {}
  }

  /**
   * W2 + B-4: MUST be called BEFORE `browserView` marks `w._iconScopeRevoked = true`, so the
   * outgoing account's live aux windows are flushed cleanly before revocation/reclaim!
   * Also resets per-account persistence warning health so Account A's warning NEVER leaks to Account B!
   * Idempotent if called twice during the same logout/account-switch transition.
   */
  function beginAccountScopeTransition(reason = "account-change") {
    if (accountTransitioning) return;
    clearRetryTimer();
    clearDebounceSaveTimer();
    clearPersistRetryTimer();
    pendingRerunReason = "";
    restoreEpoch += 1;
    abortActiveFetches();
    const outgoingScopeKey = activeIdentity.scopeKey;
    if (outgoingScopeKey && !appQuitting) {
      persistNow(`pre-${reason}`);
    }
    if (outgoingScopeKey) {
      restoredScopeKeys.delete(outgoingScopeKey);
    }
    accountTransitioning = true;
    pendingWindows = [];
    cancelledSlots = new Set();
    explicitlyDroppedItemIds = new Set();
    lastUnverifiedAbsenceCount = 0;
    unsupportedAuthorityEndpoint = false;
    retryAttempt = 0;
    resetScopePersistenceHealth();
    activeIdentity = {
      serverBaseUrl: "",
      userId: "",
      deviceId: "",
      accessToken: "",
      scopeKey: "",
    };
    notifyPersistenceStatusChanged(`scope-reset:${reason}`, "");
  }

  function endAccountScopeTransition() {
    accountTransitioning = false;
  }

  function scheduleNextRetry(capturedEpoch) {
    clearRetryTimer();
    if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) return;
    if (!pendingWindows.length) return;
    const delays = Array.isArray(retryDelaysMs) && retryDelaysMs.length > 0 ? retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
    const idx = Math.min(retryAttempt, delays.length - 1);
    const delay = Math.max(50, Number(delays[idx]) || 3000);
    retryAttempt += 1;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) return;
      void runReconcileAndRestore("backoff-retry");
    }, delay);
    if (retryTimer.unref) retryTimer.unref();
  }

  async function runReconcileAndRestore(trigger = "identity") {
    if (appQuitting || accountTransitioning) {
      return { ok: false, skipped: true, reason: "frozen" };
    }
    const scopeKey = activeIdentity.scopeKey;
    if (!scopeKey || !activeIdentity.accessToken) {
      return { ok: false, skipped: true, reason: "unauthenticated" };
    }
    const capturedEpoch = restoreEpoch;
    // B1: Never silently swallow a retry trigger while a request is in-flight — queue rerun!
    if (inFlightEpoch === capturedEpoch) {
      pendingRerunReason = trigger || "queued-retry";
      return { ok: false, skipped: true, queuedRerun: true, reason: "in_flight" };
    }
    if (pendingWindows.length === 0) {
      return { ok: true, restoredCount: 0, pendingCount: 0 };
    }

    const capturedIdentity = { ...activeIdentity };

    if (typeof isNetworkBlocked === "function" && isNetworkBlocked()) {
      scheduleNextRetry(capturedEpoch);
      return { ok: false, deferred: true, reason: "network_blocked", pendingCount: pendingWindows.length };
    }

    inFlightEpoch = capturedEpoch;
    pendingRerunReason = "";
    abortActiveFetches();
    const fetchController = typeof AbortController === "function" ? new AbortController() : null;
    activeFetchController = fetchController;
    clearRetryTimer();
    try {
      // Fault-tolerance: re-attempt decrypting any previously locked `encryptedLocalUrl`
      // items in `pendingWindows` so recovery from `safeStorage unavailable -> available` works!
      const rehydrated = rehydrateEncryptedScopeWindows(
        resolveFilePath(),
        capturedIdentity.scopeKey,
        pendingWindows,
        { safeStorage, platform },
      );
      pendingWindows = rehydrated.windows;
      if (rehydrated.lockedCount > 0) {
        secureStorageUnavailable = true;
      } else if (rehydrated.decryptedCount > 0 && !persistDirty) {
        secureStorageUnavailable = false;
      }

      const snapshotPending = pendingWindows.filter((w) => w && !cancelledSlots.has(w.slotId));
      const convNeeds = new Map();
      for (const win of snapshotPending) {
        for (const cid of win.convOrder || []) {
          const items = win.conversations?.[cid]?.items || [];
          const prev = convNeeds.get(cid) || { needsAuthority: false, needsFlowtaskProjects: false };
          let needsAuthority = prev.needsAuthority;
          let needsFlowtaskProjects = prev.needsFlowtaskProjects;
          for (const it of items) {
            if (
              it.storageKind === STORAGE_KINDS.SHARED_V2 ||
              it.storageKind === STORAGE_KINDS.LEGACY_V1 ||
              it.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE
            ) {
              needsAuthority = true;
            }
            if (it.storageKind === STORAGE_KINDS.COPLANNER_PROJECT && cid !== STANDALONE_FLOWTASK_CONV_ID) {
              needsFlowtaskProjects = true;
            }
          }
          convNeeds.set(cid, { needsAuthority, needsFlowtaskProjects });
        }
      }

      const convChecksById = new Map();
      await Promise.all(
        Array.from(convNeeds.entries()).map(async ([cid, req]) => {
          const check = await fetchConversationAuthority({
            fetchFn,
            serverBaseUrl: capturedIdentity.serverBaseUrl,
            accessToken: capturedIdentity.accessToken,
            conversationId: cid,
            needsRestoreAuthority: req.needsAuthority,
            needsFlowtaskProjects: req.needsFlowtaskProjects,
            timeoutMs: fetchTimeoutMs,
            parentSignal: fetchController?.signal || null,
          });
          convChecksById.set(cid, check);
        }),
      );

      let anyAuthorityQueried = false;
      let allAuthorityUnsupported404 = true;
      for (const [cid, req] of convNeeds.entries()) {
        if (!req.needsAuthority) continue;
        const c = convChecksById.get(cid);
        if (c?.meta?.status === "alive") {
          anyAuthorityQueried = true;
          if (c?.sharedTabs?.reason !== "restore_authority_unsupported_404") {
            allAuthorityUnsupported404 = false;
          }
        }
      }
      unsupportedAuthorityEndpoint = Boolean(anyAuthorityQueried && allAuthorityUnsupported404);

      if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
        return { ok: false, aborted: true, reason: "epoch_changed" };
      }

      // B3: Filter against ALL currently live items right before reconciling so delayed retry
      //     NEVER duplicates or steals a tab the user already opened/moved!
      const alreadyLiveItemKeys = collectAlreadyLiveKeys(capturedIdentity.deviceId);
      const activeSnapshotPending = snapshotPending.filter((w) => !cancelledSlots.has(w.slotId));

      const reconciled = reconcilePersistedAuxWindows({
        persistedWindows: activeSnapshotPending,
        deviceId: capturedIdentity.deviceId,
        convChecksById,
        consumedNewtabIds: typeof getConsumedNewtabIds === "function" ? getConsumedNewtabIds() : new Set(),
        locallyClosedSharedTabs: typeof getLocallyClosedSharedTabs === "function" ? getLocallyClosedSharedTabs() : new Map(),
        alreadyLiveItemKeys,
      });

      lastUnverifiedAbsenceCount = reconciled.summary.unverifiedAbsenceCount || 0;

      const screenApi = typeof getScreen === "function" ? getScreen() : getScreen;
      let displays = [];
      let primaryDisplay = null;
      try {
        displays = screenApi?.getAllDisplays?.() || [];
        primaryDisplay = screenApi?.getPrimaryDisplay?.() || null;
      } catch (_e) {}

      // B2: NEVER clear `pendingWindows` before materialization succeeds!
      // Track `failedToMaterialize` AND any unattempted windows on exception/abort so nothing is ever lost.
      let restoredCount = 0;
      const failedToMaterialize = [];
      const toRestore = reconciled.windowsToRestore.slice();

      for (let idx = 0; idx < toRestore.length; idx += 1) {
        const winSpec = toRestore[idx];
        if (cancelledSlots.has(winSpec.slotId)) continue;
        if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
          // Retain unattempted windows in pendingWindows before exiting (never drop!)
          if (!appQuitting && !accountTransitioning) {
            const unattempted = toRestore.slice(idx);
            pendingWindows = mergePendingWindowLists(reconciled.pendingWindows, [...failedToMaterialize, ...unattempted]);
          }
          return { ok: false, aborted: true, reason: "epoch_changed" };
        }
        const resolvedGeometry = resolveAuxWindowCreationGeometry({
          savedWindow: winSpec,
          displays,
          primaryDisplay,
          platform,
          env,
        });
        let res = null;
        try {
          res = await materializeAndDockWindow({
            winSpec,
            resolvedGeometry,
            scopeKey: capturedIdentity.scopeKey,
            deviceId: capturedIdentity.deviceId,
          });
        } catch (err) {
          res = { ok: false, retryable: true, error: cleanStr(err?.message || "materialize_threw") };
        }
        if (res && res.ok) {
          restoredCount += 1;
        } else if (res?.permanent !== true) {
          // Default to retryable on failure/throw unless explicitly permanent!
          failedToMaterialize.push(winSpec);
        }
      }

      if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
        return { ok: false, aborted: true, reason: "epoch_changed" };
      }

      // Atomically commit remaining pending windows ONLY after materialization loop finishes!
      pendingWindows = mergePendingWindowLists(
        reconciled.pendingWindows.filter((w) => !cancelledSlots.has(w.slotId)),
        failedToMaterialize.filter((w) => !cancelledSlots.has(w.slotId)),
      );

      // B-2: Allow explicitly confirmed-closed/deleted items (e.g. deleted conversation 404)
      // to be dropped cleanly even if they held locked/corrupt encryptedLocalUrl!
      if (Array.isArray(reconciled.confirmedClosedItemIds) && reconciled.confirmedClosedItemIds.length > 0) {
        markItemsExplicitlyClosed(reconciled.confirmedClosedItemIds);
      }

      if (
        reconciled.summary.closedItemCount > 0 ||
        reconciled.prunedWindowSlotIds.length > 0 ||
        reconciled.summary.deduplicatedItemCount > 0 ||
        restoredCount > 0
      ) {
        persistNow(`reconcile:${trigger}`);
      }

      if (pendingWindows.length > 0 && !unsupportedAuthorityEndpoint) {
        scheduleNextRetry(capturedEpoch);
      } else if (pendingWindows.length === 0) {
        retryAttempt = 0;
      }

      const result = {
        ok: true,
        trigger,
        restoredCount,
        pendingCount: pendingWindows.length,
        prunedWindowSlotIds: reconciled.prunedWindowSlotIds,
        summary: reconciled.summary,
      };
      if (typeof onRestoreSettled === "function") {
        try { onRestoreSettled(result); } catch (_e) {}
      }
      return result;
    } finally {
      if (activeFetchController === fetchController) {
        activeFetchController = null;
      }
      if (inFlightEpoch === capturedEpoch) {
        inFlightEpoch = 0;
      }
      // B1: Immediately execute any queued rerun trigger (e.g. network online arrived mid-flight!)
      if (
        pendingRerunReason &&
        !appQuitting &&
        !accountTransitioning &&
        inFlightEpoch === 0 &&
        capturedEpoch === restoreEpoch &&
        pendingWindows.length > 0
      ) {
        const nextReason = pendingRerunReason;
        pendingRerunReason = "";
        void runReconcileAndRestore(nextReason);
      }
    }
  }

  async function onIdentityReady({ serverBaseUrl = "", userId = "", deviceId = "", accessToken = "" } = {}) {
    if (appQuitting) return { ok: false, skipped: true, reason: "quitting" };
    accountTransitioning = false;

    const base = cleanStr(serverBaseUrl).replace(/\/+$/, "");
    const uid = cleanStr(userId);
    const did = cleanStr(deviceId);
    const tok = cleanStr(accessToken);
    const nextScopeKey = buildAuxScopeKey({ serverBaseUrl: base, userId: uid, deviceId: did });

    if (!nextScopeKey || !tok) {
      return { ok: false, skipped: true, reason: "incomplete_identity" };
    }

    const prevScopeKey = activeIdentity.scopeKey;
    const prevToken = activeIdentity.accessToken;
    const scopeChanged = nextScopeKey !== prevScopeKey;
    const tokenChanged = !scopeChanged && tok !== prevToken;

    // N4: If caller switched accounts directly without calling beginAccountScopeTransition(),
    // flush outgoing scope first so Account A's open windows are preserved cleanly.
    if (scopeChanged && prevScopeKey) {
      persistNow("implicit-account-switch");
      restoredScopeKeys.delete(prevScopeKey);
    }

    activeIdentity = {
      serverBaseUrl: base,
      userId: uid,
      deviceId: did,
      accessToken: tok,
      scopeKey: nextScopeKey,
    };

    if (scopeChanged) {
      clearRetryTimer();
      clearPersistRetryTimer();
      pendingRerunReason = "";
      restoreEpoch += 1;
      abortActiveFetches();
      retryAttempt = 0;
      pendingWindows = [];
      cancelledSlots = new Set();
      explicitlyDroppedItemIds = new Set();
      lastUnverifiedAbsenceCount = 0;
      unsupportedAuthorityEndpoint = false;
      resetScopePersistenceHealth();
      if (!restoredScopeKeys.has(nextScopeKey)) {
        restoredScopeKeys.add(nextScopeKey);
        const filePath = resolveFilePath();
        const readRes = readAuxScopeWindowsDetailed(filePath, nextScopeKey, { safeStorage, platform });
        pendingWindows = readRes.windows;
        if (readRes.corrupted) {
          persistDirty = true;
          lastPersistError = {
            at: Date.now(),
            trigger: "identity-read",
            code: "store_corrupted",
            message: "existing aux workspace state file is corrupted; preserved to protect other accounts",
          };
        } else if (readRes.lockedCount > 0) {
          secureStorageUnavailable = true;
        }
      }
      notifyPersistenceStatusChanged("identity-scope-changed", nextScopeKey);
    } else if (tokenChanged) {
      // B1: New token arrived while an old-token request may be in-flight!
      // Immediately advance epoch + abort stale fetches so new token runs RIGHT NOW!
      clearRetryTimer();
      pendingRerunReason = "";
      restoreEpoch += 1;
      abortActiveFetches();
      retryAttempt = 0;
    }

    if (pendingWindows.length > 0) {
      retryAttempt = 0;
      return runReconcileAndRestore(
        scopeChanged ? "identity-init" : (tokenChanged ? "token-refresh" : "identity-refresh"),
      );
    }
    return { ok: true, restoredCount: 0, pendingCount: 0 };
  }

  function retryPendingRestore(reason = "external-retry") {
    if (appQuitting || accountTransitioning || !activeIdentity.scopeKey || pendingWindows.length === 0) {
      return Promise.resolve({ ok: true, skipped: true, pendingCount: pendingWindows.length });
    }
    retryAttempt = 0;
    return runReconcileAndRestore(reason);
  }

  function getStatus() {
    return {
      scopeKey: activeIdentity.scopeKey,
      appQuitting,
      accountTransitioning,
      restoreEpoch,
      restoreInFlight: inFlightEpoch !== 0 && inFlightEpoch === restoreEpoch,
      pendingWindowCount: pendingWindows.length,
      pendingSlotIds: pendingWindows.map((w) => w.slotId),
      lastUnverifiedAbsenceCount,
      unsupportedAuthorityEndpoint,
      persistDirty,
      persistFailureCount,
      lastPersistError,
      lastQuitPersistFailure,
      secureStorageUnavailable,
    };
  }

  function dispose() {
    clearRetryTimer();
    clearDebounceSaveTimer();
    clearPersistRetryTimer();
    pendingRerunReason = "";
    restoreEpoch += 1;
    abortActiveFetches();
  }

  return {
    onIdentityReady,
    retryPendingRestore,
    cancelPendingSlot,
    markItemsExplicitlyClosed,
    unmarkItemsExplicitlyClosed,
    persistNow,
    schedulePersist,
    flushPersistedState,
    beginAppQuit,
    beginAccountScopeTransition,
    endAccountScopeTransition,
    isAppQuitting: () => appQuitting,
    isWriteFrozen,
    getPendingWindows: () => pendingWindows.slice(),
    getStatus,
    dispose,
  };
}

module.exports = {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_RETRY_DELAYS_MS,
  fetchConversationAuthority,
  createAuxWorkspaceSessionController,
};
