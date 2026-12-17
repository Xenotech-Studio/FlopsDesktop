/**
 * Per-(accountKey, cid) serialized & coalescing placement coordinator for ConversationSidebar.
 *
 * Guarantees:
 * 1. Strict per-(accountKey, cid) serialization: at most ONE `POST /placement` is ever
 *    in flight per conversation, eliminating out-of-order server overwrites (P2).
 * 2. Latest-intent coalescing: rapid drops `p1 -> p2 -> p3` while `p1` is in flight
 *    immediately show `p3` optimistically, coalesce intermediate `p2`, and dispatch `p3`
 *    once `p1` settles so server and UI always converge on the user's final intent.
 * 3. Confirmed-baseline rollback (P1): `confirmed` is ONLY updated on server HTTP 200.
 *    If concurrent/queued drops both fail (including fresh unsynced top tabs), UI rolls
 *    back strictly to the last server-confirmed placement (never to an unconfirmed failed
 *    optimistic value) and never leaves phantom overrides that block future refreshes.
 * 4. Strict account & credential isolation (4A/4B/4C): each queued/in-flight intent freezes
 *    its own `requestContext` (base URL + auth headers) at enqueue time; switching accounts
 *    immediately cancels unstarted queued requests for inactive accounts and `pump()` checks
 *    `isAccountActive(entry.accountKey)` before every network dispatch so an old account can
 *    NEVER fire a request using a new account's credentials or pollute the new account's UI.
 * 5. Causal refresh reconciliation (5B / 5C / 5D-2 / 5D-3 / ACCT_4B_4C_4D / NO_EPOCH_2 / NO_EPOCH_3):
 *    - Real `loadHistoryList()` in `src/index.js` stamps a process-local monotonic positive
 *      `historyFetchEpoch = nextPlacementCausalEpoch()` BEFORE awaiting `coreApi.listConversations()`
 *      (backed by SQLite-authoritative `GET /api/conversations`, updated synchronously by `POST /placement`).
 *    - Each HTTP 200 placement confirmation stamps `confirmedEpoch = nextPlacementCausalEpoch()`.
 *    - When a positive `historyFetchEpoch > 0` is provided:
 *        · `historyFetchEpoch < confirmedEpoch` → causally started BEFORE confirmation → ignore stale snapshot (5B).
 *        · `historyFetchEpoch >= confirmedEpoch` → causally started AFTER confirmation → authoritative!
 *          Immediately adopt server truth on the first refresh even if another device moved the
 *          conversation back to a historical target such as `Recent` (5D-2) or `p1` (5D-3).
 *    - When `historyFetchEpoch` is omitted / `null` / `<= 0` (standalone callers or switch-back initial frame):
 *        · Empty initial frame (`historyList.length === 0`) preserves confirmed overrides until this account's
 *          first authoritative history snapshot arrives (ACCT_4B_4C_4D).
 *        · Unrelated local list mutations (e.g. `prev.filter(...)` deleting another conversation) preserve the
 *          surviving item object reference and never burn fallback grace (NO_EPOCH_2).
 *        · Superseded historical targets on a genuinely new item snapshot receive a strictly bounded fallback
 *          grace (at most 1 new item snapshot within `STALE_REFRESH_FALLBACK_GRACE_MS`), never permanent suppression.
 */

export const STALE_REFRESH_FALLBACK_GRACE_MS = 3000;

let globalPlacementCausalEpoch = 0;

/**
 * Allocate the next process-local monotonic causal epoch shared between `loadHistoryList()`
 * starts and `POST /placement` HTTP 200 confirmations.
 */
export function nextPlacementCausalEpoch() {
  globalPlacementCausalEpoch += 1;
  return globalPlacementCausalEpoch;
}

export function currentPlacementCausalEpoch() {
  return globalPlacementCausalEpoch;
}

function defaultNow() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function normPlacementId(v) {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

export function placementTargetKey(pid, fid) {
  const np = normPlacementId(pid);
  const nf = np ? normPlacementId(fid) : null;
  return `${np || ''}::${nf || ''}`;
}

/**
 * Compute the UI override map `{ [cid]: { pid, fid, fallbackConv? } }` for an account
 * from internal per-cid entries.
 */
function buildOverridesSnapshot(entriesByKey, accountKey) {
  const out = {};
  for (const entry of entriesByKey.values()) {
    if (entry.accountKey !== accountKey) continue;
    const active = entry.queued || entry.inFlight || entry.confirmed;
    if (!active) continue;
    out[entry.cid] = active.fallbackConv
      ? { pid: active.pid, fid: active.fid, fallbackConv: active.fallbackConv }
      : { pid: active.pid, fid: active.fid };
  }
  return out;
}

/**
 * Create a placement coordinator bound to an abstract transport & React state callbacks.
 */
export function createPlacementCoordinator({
  executeRequest,
  onOverridesChange,
  onConfirmed = null,
  onError = null,
  onClearError = null,
  isAccountActive = () => true,
  now = defaultNow,
  nextCausalEpoch = nextPlacementCausalEpoch,
  staleGraceMs = STALE_REFRESH_FALLBACK_GRACE_MS,
} = {}) {
  /** Map<`${accountKey}\0${cid}`, Entry> */
  const entries = new Map();
  /** Map<accountKey, Array> — tracks latest historyList reference seen per account */
  const lastHistoryRefByAccount = new Map();
  /** Map<accountKey, Map<cid, object>> — tracks latest item object reference seen per cid */
  const lastHistoryItemsByAccount = new Map();
  let disposed = false;

  const mapKey = (accountKey, cid) => `${accountKey}\0${cid}`;

  const emitOverrides = (accountKey) => {
    if (disposed) return;
    onOverridesChange?.(buildOverridesSnapshot(entries, accountKey), accountKey);
  };

  const pruneIfEmpty = (key, entry) => {
    if (!entry.inFlight && !entry.queued && !entry.confirmed) {
      entries.delete(key);
    }
  };

  /** Determine what the server's last known confirmed target is for `entry`. */
  const confirmedBaselineOf = (entry) => {
    if (entry.confirmed) {
      return {
        pid: entry.confirmed.pid,
        fid: entry.confirmed.fid,
        targetKey: placementTargetKey(entry.confirmed.pid, entry.confirmed.fid),
      };
    }
    return {
      pid: entry.serverBasePid,
      fid: entry.serverBaseFid,
      targetKey: placementTargetKey(entry.serverBasePid, entry.serverBaseFid),
    };
  };

  const canSkipMatchingBaseline = (entry, targetKey) => {
    if (!entry.confirmed && !entry.serverKnown) return false;
    return confirmedBaselineOf(entry).targetKey === targetKey;
  };

  const pump = async (key, entry) => {
    if (disposed || entry.inFlight) return;

    while (!disposed && entry.queued) {
      // Defense-in-depth (4A): never dispatch a queued request after switching away from its account.
      if (!isAccountActive(entry.accountKey)) {
        entry.queued = null;
        pruneIfEmpty(key, entry);
        emitOverrides(entry.accountKey);
        return;
      }

      const next = entry.queued;
      entry.queued = null;

      // If previous step failed (or already settled) and the server's known confirmed state
      // ALREADY equals this queued target, skip the unnecessary HTTP call.
      if (canSkipMatchingBaseline(entry, next.targetKey)) {
        emitOverrides(entry.accountKey);
        continue;
      }

      entry.inFlight = next;
      if (isAccountActive(entry.accountKey)) {
        onClearError?.(entry.accountKey);
      }
      emitOverrides(entry.accountKey);

      let ok = false;
      let errMessage = '';
      let resolvedPid = next.pid;
      let resolvedFid = next.fid;
      try {
        const result = await executeRequest({
          accountKey: entry.accountKey,
          cid: entry.cid,
          pid: next.pid,
          fid: next.fid,
          requestContext: next.requestContext || null,
        });
        if (result && typeof result === 'object') {
          if (Object.prototype.hasOwnProperty.call(result, 'flowtask_project_id')) {
            resolvedPid = normPlacementId(result.flowtask_project_id);
          }
          if (Object.prototype.hasOwnProperty.call(result, 'flowtask_folder_id')) {
            resolvedFid = resolvedPid ? normPlacementId(result.flowtask_folder_id) : null;
          }
        }
        ok = true;
      } catch (e) {
        errMessage = e?.message || String(e);
      }

      if (disposed) return;

      entry.inFlight = null;

      if (ok) {
        const confirmedEpoch = nextCausalEpoch();
        const confirmedAt = now();
        const prevConfirmedKey = entry.confirmed
          ? placementTargetKey(entry.confirmed.pid, entry.confirmed.fid)
          : placementTargetKey(entry.serverBasePid, entry.serverBaseFid);
        const newConfirmedKey = placementTargetKey(resolvedPid, resolvedFid);
        if (prevConfirmedKey && prevConfirmedKey !== newConfirmedKey) {
          entry.staleTargetGrace.set(prevConfirmedKey, {
            remaining: 1,
            expiresAt: confirmedAt + staleGraceMs,
          });
        }
        // Latest confirmation supersedes any prior stale-grace entry for the same target.
        entry.staleTargetGrace.delete(newConfirmedKey);

        entry.confirmed = {
          pid: resolvedPid,
          fid: resolvedFid,
          confirmedEpoch,
          confirmedAt,
          fallbackConv: next.fallbackConv || entry.confirmed?.fallbackConv || null,
        };
        if (lastHistoryRefByAccount.has(entry.accountKey)) {
          entry.lastReconciledHistoryRef = lastHistoryRefByAccount.get(entry.accountKey);
        }
        const latestItemRef = lastHistoryItemsByAccount.get(entry.accountKey)?.get(entry.cid);
        if (latestItemRef !== undefined) {
          entry.lastReconciledItemRef = latestItemRef;
        }
        if (isAccountActive(entry.accountKey)) {
          onConfirmed?.({
            accountKey: entry.accountKey,
            cid: entry.cid,
            pid: resolvedPid,
            fid: resolvedFid,
            hasMoreQueued: Boolean(entry.queued),
          });
        } else {
          // Account was switched away while in-flight: drop any lingering queued intent immediately.
          entry.queued = null;
        }
        emitOverrides(entry.accountKey);
      } else {
        // Request failed: `entry.confirmed` is NEVER mutated to the failed optimistic value!
        if (!isAccountActive(entry.accountKey)) {
          entry.queued = null;
          pruneIfEmpty(key, entry);
          emitOverrides(entry.accountKey);
          return;
        }
        if (entry.queued) {
          // User already issued a newer target; drop the stale error and immediately
          // run the latest queued intent (unless it already equals known confirmed baseline).
          if (canSkipMatchingBaseline(entry, entry.queued.targetKey)) {
            entry.queued = null;
            pruneIfEmpty(key, entry);
            emitOverrides(entry.accountKey);
            return;
          }
          emitOverrides(entry.accountKey);
          continue;
        }
        // Final user intent failed -> roll back UI cleanly to `entry.confirmed` (or server historyList).
        pruneIfEmpty(key, entry);
        emitOverrides(entry.accountKey);
        onError?.({
          accountKey: entry.accountKey,
          cid: entry.cid,
          pid: next.pid,
          fid: next.fid,
          message: errMessage,
        });
        return;
      }
    }

    pruneIfEmpty(key, entry);
    emitOverrides(entry.accountKey);
  };

  /**
   * Enqueue a user placement intent for `(accountKey, cid)`.
   *
   * `serverPid` / `serverFid` should reflect the raw `historyList` server values (NOT optimistic).
   * `requestContext` freezes session credentials (base URL + auth headers) at enqueue time.
   */
  const enqueue = ({
    accountKey,
    cid,
    pid,
    fid,
    serverPid = null,
    serverFid = null,
    inHistory = true,
    fallbackConv = null,
    requestContext = null,
  }) => {
    if (disposed || !cid) return false;
    if (!isAccountActive(accountKey)) return false;

    const nextPid = normPlacementId(pid);
    const nextFid = nextPid ? normPlacementId(fid) : null;
    const targetKey = placementTargetKey(nextPid, nextFid);
    const key = mapKey(accountKey, cid);

    const existing = entries.get(key);
    const normServerPid = normPlacementId(serverPid);
    const normServerFid = normServerPid ? normPlacementId(serverFid) : null;

    if (existing) {
      if (inHistory) {
        existing.serverKnown = true;
        existing.serverBasePid = normServerPid;
        existing.serverBaseFid = normServerFid;
      }
      // Deduplicate against current effective target (`queued ?? inFlight ?? confirmed`).
      const effective = existing.queued || existing.inFlight || existing.confirmed;
      if (effective && placementTargetKey(effective.pid, effective.fid) === targetKey) {
        return false;
      }
      const nextFallback =
        fallbackConv ||
        existing.queued?.fallbackConv ||
        existing.inFlight?.fallbackConv ||
        existing.confirmed?.fallbackConv ||
        null;
      existing.queued = {
        pid: nextPid,
        fid: nextFid,
        targetKey,
        fallbackConv: inHistory ? null : nextFallback,
        requestContext,
      };
      onClearError?.(accountKey);
      emitOverrides(accountKey);
      if (!existing.inFlight) {
        void pump(key, existing);
      }
      return true;
    }

    // No existing entry: if conversation is already in historyList with this exact placement, no-op.
    if (inHistory && placementTargetKey(normServerPid, normServerFid) === targetKey) {
      return false;
    }

    const entry = {
      accountKey,
      cid,
      serverKnown: Boolean(inHistory),
      serverBasePid: normServerPid,
      serverBaseFid: normServerFid,
      staleTargetGrace: new Map(),
      lastReconciledHistoryRef: lastHistoryRefByAccount.has(accountKey)
        ? lastHistoryRefByAccount.get(accountKey)
        : null,
      lastReconciledItemRef: lastHistoryItemsByAccount.get(accountKey)?.get(cid) ?? null,
      confirmed: undefined,
      inFlight: null,
      queued: {
        pid: nextPid,
        fid: nextFid,
        targetKey,
        fallbackConv: inHistory ? null : fallbackConv,
        requestContext,
      },
    };
    entries.set(key, entry);
    onClearError?.(accountKey);
    emitOverrides(accountKey);
    void pump(key, entry);
    return true;
  };

  /**
   * Immediately cancel all unstarted `queued` requests belonging to non-active accounts (4A).
   * Already in-flight requests keep their frozen credentials and settle strictly inside their
   * own account bucket without touching the newly active account.
   */
  const setActiveAccount = (activeAccountKey) => {
    if (disposed) return;
    const touchedInactiveAccounts = new Set();
    for (const [key, entry] of entries.entries()) {
      if (entry.accountKey === activeAccountKey) continue;
      if (entry.queued) {
        entry.queued = null;
        touchedInactiveAccounts.add(entry.accountKey);
        pruneIfEmpty(key, entry);
      }
    }
    for (const acct of touchedInactiveAccounts) {
      emitOverrides(acct);
    }
  };

  /**
   * Reconcile settled entries against a fresh `historyList` + `conversationList` snapshot.
   * - Never touches entries with active `inFlight` or `queued` work.
   * - When `historyFetchEpoch` is provided (real `index.js` `loadHistoryList()`):
   *     · `historyFetchEpoch >= confirmedEpoch` → causally authoritative post-confirm truth;
   *       immediately clears local override and adopts server placement (fixes 5D-2 / 5D-3 on refresh #1!).
   *     · `historyFetchEpoch < confirmedEpoch` → causally pre-confirm stale fetch; ignored (fixes 5B).
   * - When `historyFetchEpoch` is omitted (standalone harness callers):
   *     · Bounded 1-shot + TTL fallback grace protects single delayed intermediate refresh (5B)
   *       while guaranteeing subsequent / post-TTL refreshes always converge (fixes 5D-2 / 5D-3).
   */
  const reconcile = ({
    accountKey,
    historyList = [],
    conversationList = [],
    historyFetchEpoch = null,
  }) => {
    if (disposed) return;
    lastHistoryRefByAccount.set(accountKey, historyList);

    const byId = new Map();
    for (const c of historyList) {
      const id = c?.id != null ? String(c.id).trim() : '';
      if (id && !byId.has(id)) byId.set(id, c);
    }
    lastHistoryItemsByAccount.set(accountKey, byId);
    const openTabIds = new Set();
    for (const c of conversationList) {
      const id = c?.id != null ? String(c.id).trim() : '';
      if (id) openTabIds.add(id);
    }

    const hasCausalEpoch =
      typeof historyFetchEpoch === 'number' && Number.isFinite(historyFetchEpoch) && historyFetchEpoch > 0;
    const currentNow = now();

    let changed = false;
    for (const [key, entry] of entries.entries()) {
      if (entry.accountKey !== accountKey) continue;

      const isNewHistoryRef = historyList !== entry.lastReconciledHistoryRef;
      entry.lastReconciledHistoryRef = historyList;

      const c = byId.get(entry.cid);
      const isNewItemSnapshot = Boolean(c && c !== entry.lastReconciledItemRef);
      if (c) {
        entry.lastReconciledItemRef = c;
      }

      const confirmedEpoch = entry.confirmed?.confirmedEpoch ?? null;
      const isAuthoritativePostConfirm = Boolean(
        entry.confirmed && hasCausalEpoch && confirmedEpoch != null && historyFetchEpoch >= confirmedEpoch,
      );
      const isPreConfirmSnapshot = Boolean(
        entry.confirmed && hasCausalEpoch && confirmedEpoch != null && historyFetchEpoch < confirmedEpoch,
      );

      if (c) {
        const srvPid = normPlacementId(c.flowtask_project_id);
        const srvFid = srvPid ? normPlacementId(c.flowtask_folder_id) : null;
        const srvKey = placementTargetKey(srvPid, srvFid);
        const graceForKey = entry.staleTargetGrace.get(srvKey);
        const isBoundedStale = Boolean(
          !hasCausalEpoch && graceForKey && graceForKey.remaining > 0 && currentNow <= graceForKey.expiresAt,
        );
        const isUnchangedNoEpochItem = !hasCausalEpoch && Boolean(entry.confirmed) && !isNewItemSnapshot;
        if (!isPreConfirmSnapshot && !isBoundedStale && !isUnchangedNoEpochItem) {
          entry.serverKnown = true;
          entry.serverBasePid = srvPid;
          entry.serverBaseFid = srvFid;
        }
        // Once present in historyList, no synthetic fallbackConv is needed.
        if (entry.confirmed?.fallbackConv) {
          entry.confirmed.fallbackConv = null;
          changed = true;
        }
        if (entry.inFlight?.fallbackConv) {
          entry.inFlight.fallbackConv = null;
          changed = true;
        }
        if (entry.queued?.fallbackConv) {
          entry.queued.fallbackConv = null;
          changed = true;
        }
      }

      // Never discard an active in-flight or queued operation on background history refresh.
      if (entry.inFlight || entry.queued) continue;

      if (!entry.confirmed) {
        entries.delete(key);
        changed = true;
        continue;
      }

      if (!c) {
        // Fresh tab confirmed via HTTP 200 but not yet synced to historyList: keep while tab stays open.
        if (entry.confirmed.fallbackConv && openTabIds.has(entry.cid)) continue;
        // Account switch-back / uninitialized empty first frame (`historyList = []` without a causal epoch):
        // preserve confirmed overrides until an authoritative snapshot loads for this account (ACCT_4B_4C_4D).
        if (!hasCausalEpoch && historyList.length === 0) continue;
        // Pre-confirmation stale snapshot cannot disprove a newer local HTTP 200 confirmation.
        if (isPreConfirmSnapshot) continue;
        entries.delete(key);
        changed = true;
        continue;
      }

      const srvPid = normPlacementId(c.flowtask_project_id);
      const srvFid = srvPid ? normPlacementId(c.flowtask_folder_id) : null;
      const srvKey = placementTargetKey(srvPid, srvFid);
      const confirmedKey = placementTargetKey(entry.confirmed.pid, entry.confirmed.fid);

      if (srvKey === confirmedKey) {
        // Server caught up to our latest confirmed placement!
        entry.confirmed = undefined;
        entry.staleTargetGrace.clear();
        entries.delete(key);
        changed = true;
        continue;
      }

      if (hasCausalEpoch) {
        if (isPreConfirmSnapshot) {
          // Causally started BEFORE our local HTTP 200 confirmation -> stale snapshot, ignore (5B).
          continue;
        }
        if (isAuthoritativePostConfirm) {
          // Causally started AFTER our local HTTP 200 confirmation -> authoritative truth (5C / 5D-2 / 5D-3)!
          entry.confirmed = undefined;
          entry.staleTargetGrace.clear();
          entries.delete(key);
          changed = true;
          continue;
        }
      }

      // Fallback mode (no positive historyFetchEpoch supplied): ignore re-renders where neither the
      // list array nor this conversation's item object changed (e.g. unrelated local delete via filter, NO_EPOCH_2).
      if (!isNewHistoryRef || !isNewItemSnapshot) {
        continue;
      }

      const grace = entry.staleTargetGrace.get(srvKey);
      if (grace && grace.remaining > 0 && currentNow <= grace.expiresAt) {
        // Consume strictly bounded 1-shot grace for a single delayed intermediate refresh (5B).
        grace.remaining -= 1;
        if (grace.remaining <= 0) {
          entry.staleTargetGrace.delete(srvKey);
        }
        continue;
      }

      // Grace exhausted / expired / unseen target -> adopt authoritative server truth (5C / 5D-2 / 5D-3)!
      entry.confirmed = undefined;
      entry.staleTargetGrace.clear();
      entries.delete(key);
      changed = true;
    }

    if (changed) {
      emitOverrides(accountKey);
    }
  };

  const hasPending = (accountKey, cid) => {
    const entry = entries.get(mapKey(accountKey, cid));
    return Boolean(entry && (entry.inFlight || entry.queued));
  };

  const dispose = () => {
    disposed = true;
    entries.clear();
    lastHistoryRefByAccount.clear();
    lastHistoryItemsByAccount.clear();
  };

  return {
    enqueue,
    setActiveAccount,
    reconcile,
    hasPending,
    dispose,
    getOverrides: (accountKey) => buildOverridesSnapshot(entries, accountKey),
  };
}
