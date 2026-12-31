"use strict";

const {
  STORAGE_KINDS,
  buildAuxScopeKey,
  itemAllMatchKeys,
  sanitizePersistedWindow,
  classifyRuntimeItemForPersistence,
  readAuxScopeWindows,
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

  // 1. Conversation meta check (pure read-only, zero side effects)
  const metaRes = await safeJsonGet(`/api/conversations/${encodeURIComponent(cid)}/meta`);
  let meta;
  if (!metaRes.ok) {
    meta = { status: "unknown", reason: metaRes.error || "meta_network_error" };
  } else if (metaRes.resOk && metaRes.httpStatus === 200 && metaRes.body && typeof metaRes.body === "object") {
    meta = { status: "alive" };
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

  if (!needsRestoreAuthority) {
    return {
      meta,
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
    return {
      meta,
      sharedTabs: {
        status: "ok",
        rows: authRes.body.shared_tabs,
        authoritative: true,
      },
      windows: {
        status: "ok",
        rows: authRes.body.windows,
        authoritative: true,
      },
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
  platform = process.platform,
  env = process.env,
  getLiveRuntimeWindows = () => [],
  getLiveHostedItemKeys = () => new Set(),
  getConsumedNewtabIds = () => new Set(),
  getLocallyClosedSharedTabs = () => new Map(),
  isNetworkBlocked = () => false,
  materializeAndDockWindow = async () => ({ ok: false, retryable: true }),
  onPersisted = null,
  onRestoreSettled = null,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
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
  let pendingWindows = [];
  let cancelledSlots = new Set(); // N3: slots manually closed by user while partially restored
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
    const ok = writeAuxScopeWindows(filePath, scopeKey, windows);
    if (typeof onPersisted === "function") {
      try { onPersisted({ ok, reason, scopeKey, windowCount: windows.length }); } catch (_e) {}
    }
    return { ok, scopeKey, windowCount: windows.length, reason };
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
    pendingRerunReason = "";
    restoreEpoch += 1;
    abortActiveFetches();
    let flushed = { ok: false };
    if (activeIdentity.scopeKey && !accountTransitioning) {
      flushed = persistNow(reason);
    }
    appQuitting = true;
    return { ok: true, frozen: true, flushed };
  }

  function flushPersistedState(reason = "flush") {
    if (isWriteFrozen()) return { ok: false, frozen: true };
    return persistNow(reason);
  }

  /**
   * W2: MUST be called BEFORE `browserView` marks `w._iconScopeRevoked = true`, so the
   * outgoing account's live aux windows are flushed cleanly before revocation/reclaim!
   * Idempotent if called twice during the same logout/account-switch transition.
   */
  function beginAccountScopeTransition(reason = "account-change") {
    if (accountTransitioning) return;
    clearRetryTimer();
    clearDebounceSaveTimer();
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
    lastUnverifiedAbsenceCount = 0;
    unsupportedAuthorityEndpoint = false;
    retryAttempt = 0;
    activeIdentity = {
      serverBaseUrl: "",
      userId: "",
      deviceId: "",
      accessToken: "",
      scopeKey: "",
    };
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
      const snapshotPending = pendingWindows.filter((w) => w && !cancelledSlots.has(w.slotId));
      const convNeeds = new Map();
      for (const win of snapshotPending) {
        for (const cid of win.convOrder || []) {
          const items = win.conversations?.[cid]?.items || [];
          let needsAuthority = convNeeds.get(cid) || false;
          for (const it of items) {
            if (
              it.storageKind === STORAGE_KINDS.SHARED_V2 ||
              it.storageKind === STORAGE_KINDS.LEGACY_V1 ||
              it.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE
            ) {
              needsAuthority = true;
            }
          }
          convNeeds.set(cid, needsAuthority);
        }
      }

      const convChecksById = new Map();
      await Promise.all(
        Array.from(convNeeds.entries()).map(async ([cid, needsAuthority]) => {
          const check = await fetchConversationAuthority({
            fetchFn,
            serverBaseUrl: capturedIdentity.serverBaseUrl,
            accessToken: capturedIdentity.accessToken,
            conversationId: cid,
            needsRestoreAuthority: needsAuthority,
            timeoutMs: fetchTimeoutMs,
            parentSignal: fetchController?.signal || null,
          });
          convChecksById.set(cid, check);
        }),
      );

      let anyAuthorityQueried = false;
      let allAuthorityUnsupported404 = true;
      for (const [cid, needsAuthority] of convNeeds.entries()) {
        if (!needsAuthority) continue;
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
      pendingRerunReason = "";
      restoreEpoch += 1;
      abortActiveFetches();
      retryAttempt = 0;
      pendingWindows = [];
      cancelledSlots = new Set();
      lastUnverifiedAbsenceCount = 0;
      unsupportedAuthorityEndpoint = false;
      if (!restoredScopeKeys.has(nextScopeKey)) {
        restoredScopeKeys.add(nextScopeKey);
        const filePath = resolveFilePath();
        const savedWindows = readAuxScopeWindows(filePath, nextScopeKey);
        pendingWindows = savedWindows;
      }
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
    };
  }

  function dispose() {
    clearRetryTimer();
    clearDebounceSaveTimer();
    pendingRerunReason = "";
    restoreEpoch += 1;
    abortActiveFetches();
  }

  return {
    onIdentityReady,
    retryPendingRestore,
    cancelPendingSlot,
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
