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
 * 5. Stale intermediate refresh immunity (5B): tracks `ownSupersededTargets` (initial baseline
 *    + any previously confirmed targets superseded by newer local HTTP 200 confirmations) so
 *    delayed SSE/history refreshes from earlier moves never revert UI to an intermediate state,
 *    while genuinely external moves (5C) still sync immediately.
 */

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
} = {}) {
  /** Map<`${accountKey}\0${cid}`, Entry> */
  const entries = new Map();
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
        const prevConfirmedKey = entry.confirmed
          ? placementTargetKey(entry.confirmed.pid, entry.confirmed.fid)
          : placementTargetKey(entry.serverBasePid, entry.serverBaseFid);
        const newConfirmedKey = placementTargetKey(resolvedPid, resolvedFid);
        if (prevConfirmedKey && prevConfirmedKey !== newConfirmedKey) {
          entry.ownSupersededTargets.add(prevConfirmedKey);
        }
        // If we cycled back to a previously superseded target, the latest confirmation supersedes it.
        entry.ownSupersededTargets.delete(newConfirmedKey);

        entry.confirmed = {
          pid: resolvedPid,
          fid: resolvedFid,
          fallbackConv: next.fallbackConv || entry.confirmed?.fallbackConv || null,
          basePid: entry.serverBasePid,
          baseFid: entry.serverBaseFid,
        };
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
      ownSupersededTargets: new Set(),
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
   * - Ignores delayed intermediate snapshots belonging to `ownSupersededTargets` (5B).
   * - Adopts genuinely external server moves (5C) and clears overrides once server catches up.
   */
  const reconcile = ({ accountKey, historyList = [], conversationList = [] }) => {
    if (disposed) return;
    const byId = new Map();
    for (const c of historyList) {
      const id = c?.id != null ? String(c.id).trim() : '';
      if (id && !byId.has(id)) byId.set(id, c);
    }
    const openTabIds = new Set();
    for (const c of conversationList) {
      const id = c?.id != null ? String(c.id).trim() : '';
      if (id) openTabIds.add(id);
    }

    let changed = false;
    for (const [key, entry] of entries.entries()) {
      if (entry.accountKey !== accountKey) continue;
      const c = byId.get(entry.cid);
      if (c) {
        const srvPid = normPlacementId(c.flowtask_project_id);
        const srvFid = srvPid ? normPlacementId(c.flowtask_folder_id) : null;
        const srvKey = placementTargetKey(srvPid, srvFid);
        // Only advance raw serverBase when snapshot isn't a known stale superseded target.
        if (!entry.ownSupersededTargets.has(srvKey)) {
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
        entry.ownSupersededTargets.clear();
        entries.delete(key);
        changed = true;
        continue;
      }

      if (entry.ownSupersededTargets.has(srvKey)) {
        // Delayed refresh from our own earlier baseline / intermediate move (5B) — ignore!
        continue;
      }

      // Genuine external move (5C): server reports a target this client never confirmed in this sequence.
      entry.confirmed = undefined;
      entry.ownSupersededTargets.clear();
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
