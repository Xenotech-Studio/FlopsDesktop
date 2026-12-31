"use strict";

const {
  STORAGE_KINDS,
  buildAuxScopeKey,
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
 * Verified against `server.py`:
 *  - `GET /api/conversations/{cid}/meta`: pure read (does NOT clear unread or mutate state);
 *    returns HTTP 404 + JSON `{"detail": "Conversation not found"}` ONLY when conversation is
 *    truly absent/deleted for this user. Any proxy/gateway 404 (HTML or `"Not Found"`),
 *    401/403, 429, 5xx, or network error is strictly `status: "unknown"` (NEVER treated as closed!).
 *  - `GET /api/cobrowser/shared_tabs?conversation_id={cid}`: returns 200 + `{ ok: true, shared_tabs: [...] }`.
 *  - `GET /api/cobrowser/windows?conversation_id={cid}`: returns 200 + `{ ok: true, windows: [...] }`.
 */
async function fetchConversationAuthority({
  fetchFn,
  serverBaseUrl,
  accessToken,
  conversationId,
  needsSharedTabs = true,
  needsLegacyWindows = false,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  parentSignal = null,
} = {}) {
  const base = cleanStr(serverBaseUrl).replace(/\/+$/, "");
  const token = cleanStr(accessToken);
  const cid = cleanStr(conversationId);
  if (typeof fetchFn !== "function" || !base || !token || !cid) {
    return {
      meta: { status: "unknown", reason: "missing_credentials" },
      sharedTabs: { status: "unknown", reason: "missing_credentials" },
      windows: { status: "unknown", reason: "missing_credentials" },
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
      sharedTabs: { status: "unknown", reason: "skipped_on_meta" },
      windows: { status: "unknown", reason: "skipped_on_meta" },
    };
  }

  // 2. Fetch shared_tabs and/or legacy windows in parallel (read-only GETs)
  const [sharedRes, winRes] = await Promise.all([
    needsSharedTabs
      ? safeJsonGet(`/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(cid)}`)
      : Promise.resolve(null),
    needsLegacyWindows
      ? safeJsonGet(`/api/cobrowser/windows?conversation_id=${encodeURIComponent(cid)}`)
      : Promise.resolve(null),
  ]);

  let sharedTabs = { status: "unknown", reason: "not_requested" };
  if (sharedRes) {
    if (
      sharedRes.ok &&
      sharedRes.resOk &&
      sharedRes.httpStatus === 200 &&
      sharedRes.body &&
      sharedRes.body.ok !== false &&
      Array.isArray(sharedRes.body.shared_tabs)
    ) {
      sharedTabs = { status: "ok", rows: sharedRes.body.shared_tabs };
    } else {
      sharedTabs = {
        status: "unknown",
        reason: sharedRes.ok ? `shared_tabs_http_${sharedRes.httpStatus || "malformed"}` : (sharedRes.error || "shared_tabs_network_error"),
      };
    }
  }

  let windows = { status: "unknown", reason: "not_requested" };
  if (winRes) {
    if (
      winRes.ok &&
      winRes.resOk &&
      winRes.httpStatus === 200 &&
      winRes.body &&
      winRes.body.ok !== false &&
      Array.isArray(winRes.body.windows)
    ) {
      windows = { status: "ok", rows: winRes.body.windows };
    } else {
      windows = {
        status: "unknown",
        reason: winRes.ok ? `windows_http_${winRes.httpStatus || "malformed"}` : (winRes.error || "windows_network_error"),
      };
    }
  }

  return { meta, sharedTabs, windows };
}

/**
 * Self-contained persistence + quit-freeze + account-scoped restore coordinator
 * for Auxiliary Workspace Windows.
 *
 * Designed with clean dependency injection so it can be:
 *  1) Verified end-to-end in isolated Electron 45 tests without touching live user files;
 *  2) Wired into `auxWorkspaceManager.js` + `browserView.js` + `main.js` with minimal diff.
 */
function createAuxWorkspaceSessionController({
  getStateFilePath,
  fetchFn = typeof fetch === "function" ? fetch : null,
  getScreen = () => null,
  platform = process.platform,
  env = process.env,
  getLiveRuntimeWindows = () => [],
  getConsumedNewtabIds = () => new Set(),
  getLocallyClosedSharedTabs = () => new Map(),
  isNetworkBlocked = () => false,
  materializeAndDockWindow = async () => ({ ok: false }),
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
  let retryAttempt = 0;
  let retryTimer = null;
  let debounceSaveTimer = null;
  let pendingWindows = []; // unresolved windows for activeIdentity.scopeKey
  let restoredScopeKeys = new Set(); // scopes whose initial disk load already happened in this session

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

  function captureCurrentScopeWindows() {
    const live = typeof getLiveRuntimeWindows === "function" ? getLiveRuntimeWindows() : [];
    return buildScopeSnapshotFromRuntime({
      liveAuxWindows: live,
      unresolvedPendingWindows: pendingWindows,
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
   * MUST be called at the very start of real app quit (before Electron closes
   * BrowserWindows and fires `bw.on("close")`). Flushes final live geometry and
   * freezes all subsequent teardown mutations from erasing the saved session!
   */
  function beginAppQuit(reason = "app-quit") {
    if (appQuitting) return { ok: true, alreadyQuitting: true };
    clearRetryTimer();
    clearDebounceSaveTimer();
    restoreEpoch += 1;
    abortActiveFetches();
    let flushed = { ok: false };
    if (activeIdentity.scopeKey && !accountTransitioning) {
      flushed = persistNow(reason);
    }
    appQuitting = true;
    return { ok: true, frozen: true, flushed };
  }

  /**
   * Flush current state without freezing (e.g. macOS Cmd+Q hide-to-tray).
   */
  function flushPersistedState(reason = "flush") {
    if (isWriteFrozen()) return { ok: false, frozen: true };
    return persistNow(reason);
  }

  /**
   * Guarded account logout / account switch transition:
   *  1) Immediately invalidates any in-flight restore (`restoreEpoch++`) and aborts fetches.
   *  2) Flushes old scope ONCE before caller reclaims/closes old account's aux windows,
   *     then freezes writes during teardown so reclaiming old account's windows does NOT
   *     treat logout as user manually closing every aux window.
   *  3) Clears in-memory identity & pending queue and releases `restoredScopeKeys` for the
   *     outgoing scope so switching A -> B -> A cleanly restores A again without leaking to B.
   */
  function beginAccountScopeTransition(reason = "account-change") {
    clearRetryTimer();
    clearDebounceSaveTimer();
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
    if (inFlightEpoch === capturedEpoch) {
      return { ok: false, skipped: true, reason: "in_flight" };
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
    abortActiveFetches();
    const fetchController = typeof AbortController === "function" ? new AbortController() : null;
    activeFetchController = fetchController;
    clearRetryTimer();
    try {
      // Collect distinct conversations and what endpoints each needs.
      const convNeeds = new Map(); // cid -> { needsSharedTabs, needsLegacyWindows }
      for (const win of pendingWindows) {
        for (const cid of win.convOrder || []) {
          const items = win.conversations?.[cid]?.items || [];
          const need = convNeeds.get(cid) || { needsSharedTabs: false, needsLegacyWindows: false };
          for (const it of items) {
            if (it.storageKind === STORAGE_KINDS.SHARED_V2) {
              need.needsSharedTabs = true;
            } else if (it.storageKind === STORAGE_KINDS.LEGACY_V1) {
              need.needsLegacyWindows = true;
              need.needsSharedTabs = true; // check deterministic v1 -> v2 migration
            }
          }
          convNeeds.set(cid, need);
        }
      }

      const convChecksById = new Map();
      await Promise.all(
        Array.from(convNeeds.entries()).map(async ([cid, need]) => {
          const check = await fetchConversationAuthority({
            fetchFn,
            serverBaseUrl: capturedIdentity.serverBaseUrl,
            accessToken: capturedIdentity.accessToken,
            conversationId: cid,
            needsSharedTabs: need.needsSharedTabs,
            needsLegacyWindows: need.needsLegacyWindows,
            timeoutMs: fetchTimeoutMs,
            parentSignal: fetchController?.signal || null,
          });
          convChecksById.set(cid, check);
        }),
      );

      if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
        return { ok: false, aborted: true, reason: "epoch_changed" };
      }

      const reconciled = reconcilePersistedAuxWindows({
        persistedWindows: pendingWindows,
        deviceId: capturedIdentity.deviceId,
        convChecksById,
        consumedNewtabIds: typeof getConsumedNewtabIds === "function" ? getConsumedNewtabIds() : new Set(),
        locallyClosedSharedTabs: typeof getLocallyClosedSharedTabs === "function" ? getLocallyClosedSharedTabs() : new Map(),
      });

      // Keep unresolved items intact in `pendingWindows` (NEVER deleted on unknown/error!).
      pendingWindows = reconciled.pendingWindows;

      const screenApi = typeof getScreen === "function" ? getScreen() : getScreen;
      let displays = [];
      let primaryDisplay = null;
      try {
        displays = screenApi?.getAllDisplays?.() || [];
        primaryDisplay = screenApi?.getPrimaryDisplay?.() || null;
      } catch (_e) {}

      // Restore windows in Z-order ascending (bottom-to-top) using resolved multi-monitor geometry.
      let restoredCount = 0;
      const failedToMaterialize = [];
      for (const winSpec of reconciled.windowsToRestore) {
        if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
          return { ok: false, aborted: true, reason: "epoch_changed" };
        }
        const resolvedGeometry = resolveAuxWindowCreationGeometry({
          savedWindow: winSpec,
          displays,
          primaryDisplay,
          platform,
          env,
        });
        const res = await materializeAndDockWindow({
          winSpec,
          resolvedGeometry,
          scopeKey: capturedIdentity.scopeKey,
          deviceId: capturedIdentity.deviceId,
        });
        if (res && res.ok) {
          restoredCount += 1;
        } else if (res && res.retryable) {
          failedToMaterialize.push(winSpec);
        }
      }

      if (failedToMaterialize.length > 0) {
        pendingWindows = [...pendingWindows, ...failedToMaterialize];
      }

      if (appQuitting || accountTransitioning || capturedEpoch !== restoreEpoch) {
        return { ok: false, aborted: true, reason: "epoch_changed" };
      }

      // Persist updated state (prunes ONLY confirmed-closed items/windows; merges live + pending!).
      if (reconciled.summary.closedItemCount > 0 || reconciled.prunedWindowSlotIds.length > 0 || restoredCount > 0) {
        persistNow(`reconcile:${trigger}`);
      }

      if (pendingWindows.length > 0) {
        scheduleNextRetry(capturedEpoch);
      } else {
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
    }
  }

  /**
   * Called whenever `env.identify` supplies or refreshes credentials.
   * Safe against repeated calls with identical scope (token refresh retries pending queue
   * without re-reading disk and resurrecting windows the user already closed in this session!).
   */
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

    const scopeChanged = nextScopeKey !== activeIdentity.scopeKey;
    activeIdentity = {
      serverBaseUrl: base,
      userId: uid,
      deviceId: did,
      accessToken: tok,
      scopeKey: nextScopeKey,
    };

    if (scopeChanged) {
      clearRetryTimer();
      restoreEpoch += 1;
      abortActiveFetches();
      retryAttempt = 0;
      pendingWindows = [];
      if (!restoredScopeKeys.has(nextScopeKey)) {
        restoredScopeKeys.add(nextScopeKey);
        const filePath = resolveFilePath();
        const savedWindows = readAuxScopeWindows(filePath, nextScopeKey);
        pendingWindows = savedWindows;
      }
    }

    if (pendingWindows.length > 0) {
      retryAttempt = 0;
      return runReconcileAndRestore(scopeChanged ? "identity-init" : "identity-refresh");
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
    };
  }

  function dispose() {
    clearRetryTimer();
    clearDebounceSaveTimer();
    restoreEpoch += 1;
    abortActiveFetches();
  }

  return {
    onIdentityReady,
    retryPendingRestore,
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
