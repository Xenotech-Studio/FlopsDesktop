/**
 * Lightweight main-renderer bridge for CoBrowser webpage -> conversation APIs
 * (selection-quote ref builder & per-conversation showDocument host registry).
 *
 * Keeps `conversationId` scoping strictly explicit so aux-window requests
 * always route to the webpage's original `ownerConversationId` without
 * cross-contaminating whichever conversation happens to be active in main.
 */

const showDocHostsByConv = new Map();
const composerDraftHosts = new Set();
const latestFlushedDraftByConv = new Map(); // bucketKey -> { value, updatedAt }
const conflictBackupsByConv = new Map(); // bucketKey -> Array<{ id, conversationId, accountScope, value, updatedAt, sourceLabel, preview, snapshotKey }>
const unpersistedBackupsByConv = new Map(); // bucketKey -> Array<entry> pending durable disk write after a prior I/O failure
const backupMutationEpochByConv = new Map(); // bucketKey -> monotonic number
const draftWriteChainByConv = new Map(); // bucketKey -> Promise
let lastAllocatedDraftStamp = 0;

const CONFLICT_BACKUP_DISK_PREFIX = "__conflict_backup__:";
const CONFLICT_BACKUP_LS_PREFIX = "flops_composer_draft_conflict_v1:";

function cleanConvKey(cid) {
  return String(cid == null ? "" : cid).trim();
}

export function normalizeDraftAccountScope(accountScope) {
  return String(accountScope == null ? "" : accountScope).trim();
}

function makeDraftBucketKey(conversationId, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  if (!cid) return "";
  const scope = normalizeDraftAccountScope(accountScope);
  return scope ? `${scope}::${cid}` : cid;
}

export function getConflictBackupDiskKey(conversationId, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid || !scope) return "";
  return `${CONFLICT_BACKUP_DISK_PREFIX}${scope}:${cid}`;
}

export function getLegacyConflictBackupDiskKey(conversationId) {
  const cid = cleanConvKey(conversationId);
  return cid ? `${CONFLICT_BACKUP_DISK_PREFIX}${cid}` : "";
}

/**
 * B2: Strictly verifies whether a legacy (unscoped-key) disk or localStorage record
 * explicitly proves ownership by `scope`.
 * NEVER guesses ownership when `accountScope` is missing/empty or when `scope` is empty.
 */
export function doesLegacyRecordExplicitlyMatchScope(raw, accountScope = "") {
  const scope = normalizeDraftAccountScope(accountScope);
  if (!scope || !raw || typeof raw !== "object") return false;
  if (raw.conflictBackups === true && Array.isArray(raw.entries)) {
    const topScope = normalizeDraftAccountScope(raw.accountScope);
    if (topScope) {
      if (topScope !== scope) return false;
      for (const item of raw.entries) {
        if (!item || typeof item !== "object") continue;
        const itemScope = normalizeDraftAccountScope(item.accountScope);
        if (itemScope && itemScope !== scope) return false;
      }
      return true;
    }
    if (raw.entries.length === 0) return false;
    return raw.entries.every(
      (item) => item && typeof item === "object" && normalizeDraftAccountScope(item.accountScope) === scope,
    );
  }
  return normalizeDraftAccountScope(raw.accountScope) === scope;
}

function getLegacyConflictBackupLsKey(conversationId) {
  const cid = cleanConvKey(conversationId);
  return cid ? `${CONFLICT_BACKUP_LS_PREFIX}${cid}` : "";
}

function getBackupEpoch(bucketKey) {
  return backupMutationEpochByConv.get(bucketKey) || 0;
}

function bumpBackupEpoch(bucketKey) {
  const next = getBackupEpoch(bucketKey) + 1;
  backupMutationEpochByConv.set(bucketKey, next);
  return next;
}

export function extractComposerDraftPreviewText(value, maxLen = 72) {
  if (!value) return "";
  let text = "";
  if (typeof value === "string") {
    text = value;
  } else if (value && typeof value === "object" && Array.isArray(value.document)) {
    text = value.document
      .map((p) =>
        (Array.isArray(p?.children) ? p.children : [])
          .map((n) => (typeof n?.text === "string" ? n.text : n?.mention || n?.title || ""))
          .join(""),
      )
      .join(" ");
  }
  const normalized = String(text || "").replace(/\s+/g, " ").trim();
  if (normalized) {
    return normalized.length > maxLen ? `${normalized.slice(0, maxLen)}…` : normalized;
  }
  const attCount = Array.isArray(value?.attachments) ? value.attachments.length : 0;
  if (attCount > 0) return `[${attCount} 个附件]`;
  return "";
}

function normalizeConflictBackupEntry(rawEntry, { conversationId, accountScope = "" } = {}) {
  if (!rawEntry || typeof rawEntry !== "object") return null;
  const val = Object.prototype.hasOwnProperty.call(rawEntry, "value") ? rawEntry.value : rawEntry;
  if (val == null) return null;
  let snapshotKey = "";
  try {
    snapshotKey = typeof rawEntry.snapshotKey === "string" && rawEntry.snapshotKey
      ? rawEntry.snapshotKey
      : JSON.stringify(val);
  } catch (_e) {
    return null;
  }
  if (!snapshotKey || snapshotKey === "null") return null;
  const stamp = Number(rawEntry.updatedAt) || 0;
  return {
    id: typeof rawEntry.id === "string" && rawEntry.id ? rawEntry.id : `bk-${stamp || Date.now()}-${snapshotKey.length}`,
    conversationId: cleanConvKey(conversationId || rawEntry.conversationId),
    accountScope: normalizeDraftAccountScope(accountScope || rawEntry.accountScope),
    value: val,
    updatedAt: stamp,
    sourceLabel: String(rawEntry.sourceLabel || "另一视图"),
    preview: String(rawEntry.preview || extractComposerDraftPreviewText(val)),
    snapshotKey,
  };
}

function parseConflictBackupEnvelope(raw, { conversationId, accountScope = "" } = {}) {
  if (!raw) return [];
  const scope = normalizeDraftAccountScope(accountScope);
  if (raw && typeof raw === "object" && raw.conflictBackups === true && Array.isArray(raw.entries)) {
    const rawScope = normalizeDraftAccountScope(raw.accountScope);
    if (scope && rawScope && rawScope !== scope) return [];
    const out = [];
    for (const item of raw.entries) {
      const norm = normalizeConflictBackupEntry(item, { conversationId, accountScope: scope || rawScope });
      if (norm) out.push(norm);
    }
    return out;
  }
  const single = normalizeConflictBackupEntry(raw, { conversationId, accountScope: scope });
  return single ? [single] : [];
}

/**
 * Deduplicate conflict backup entries by `snapshotKey` WITHOUT truncating or evicting older entries.
 */
function mergeConflictBackupEntries(existingList, incomingList) {
  const byKey = new Map();
  for (const item of [...(Array.isArray(existingList) ? existingList : []), ...(Array.isArray(incomingList) ? incomingList : [])]) {
    if (!item || typeof item.snapshotKey !== "string" || !item.snapshotKey || item.snapshotKey === "null") continue;
    const prev = byKey.get(item.snapshotKey);
    if (!prev || (Number(item.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
      byKey.set(item.snapshotKey, item);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

function isWriteResultOk(res) {
  return res === true || (Boolean(res) && typeof res === "object" && res.ok === true);
}

/**
 * Verified disk read helper for conflict backup keys (B3).
 * Prefers `getComposerDraftMeta` (which explicitly reports `{ ok: false, reason: "io-error" }`
 * on unreadable/corrupt disk files instead of pretending the file is empty), with clean
 * fallback to legacy `getComposerDraft` on older main processes.
 */
async function readDiskKeyVerified(coreApi, diskKey) {
  if (!diskKey) return { ok: false, reason: "draft-invalid-key", value: null, updatedAt: 0 };
  if (typeof coreApi?.getComposerDraftMeta === "function") {
    try {
      const meta = await coreApi.getComposerDraftMeta(diskKey);
      if (meta && typeof meta === "object") {
        if (meta.ok === false) {
          return {
            ok: false,
            reason: meta.reason === "io-error" ? "draft-io-error" : meta.reason || "draft-io-error",
            value: null,
            updatedAt: 0,
          };
        }
        if (Object.prototype.hasOwnProperty.call(meta, "draft")) {
          return {
            ok: true,
            value: meta.draft ?? null,
            updatedAt: Number.isFinite(Number(meta.updatedAt)) ? Number(meta.updatedAt) : 0,
          };
        }
      }
    } catch (err) {
      const msg = String(err?.message || err || "");
      if (!/No handler registered/i.test(msg) || typeof coreApi?.getComposerDraft !== "function") {
        return { ok: false, reason: "draft-io-error", value: null, updatedAt: 0 };
      }
    }
  }
  if (typeof coreApi?.getComposerDraft === "function") {
    try {
      const raw = await coreApi.getComposerDraft(diskKey);
      if (
        raw &&
        typeof raw === "object" &&
        raw.ok === false &&
        !Object.prototype.hasOwnProperty.call(raw, "value") &&
        !Object.prototype.hasOwnProperty.call(raw, "entries")
      ) {
        return {
          ok: false,
          reason: raw.reason === "io-error" ? "draft-io-error" : raw.reason || "draft-io-error",
          value: null,
          updatedAt: 0,
        };
      }
      return { ok: true, value: raw ?? null, updatedAt: 0 };
    } catch (_e) {
      return { ok: false, reason: "draft-io-error", value: null, updatedAt: 0 };
    }
  }
  return { ok: false, reason: "draft-read-unavailable", value: null, updatedAt: 0 };
}

/**
 * Verified disk write helper for conflict backup keys (P1-3 #1 + B2 + B3).
 * Uses `setComposerDraftDetailed` when available (with `No handler registered` fallback to
 * legacy boolean `setComposerDraft`), fails closed when write APIs are missing (NEVER returns
 * `{ ok: true }` without a real writer), and NEVER swallows boolean `false`, `io-error`, or rejections.
 */
async function writeDiskKeyVerified(coreApi, diskKey, payloadValue, stamp, { retryOnStale = true } = {}) {
  if (!diskKey) return { ok: false, reason: "draft-flush-failed" };
  if (typeof coreApi?.setComposerDraftDetailed !== "function" && typeof coreApi?.setComposerDraft !== "function") {
    return { ok: false, reason: "draft-flush-unavailable" };
  }
  const writeOnce = async (writeStamp) => {
    if (typeof coreApi?.setComposerDraftDetailed === "function") {
      try {
        return await coreApi.setComposerDraftDetailed(diskKey, payloadValue, writeStamp);
      } catch (err) {
        const msg = String(err?.message || err || "");
        if (/No handler registered/i.test(msg) && typeof coreApi?.setComposerDraft === "function") {
          return await coreApi.setComposerDraft(diskKey, payloadValue, writeStamp);
        }
        throw err;
      }
    }
    return await coreApi.setComposerDraft(diskKey, payloadValue, writeStamp);
  };

  let res;
  try {
    res = await writeOnce(stamp);
  } catch (_e) {
    return { ok: false, reason: "draft-flush-rejected" };
  }
  if (isWriteResultOk(res)) {
    return { ok: true, updatedAt: stamp };
  }
  if (retryOnStale && res && typeof res === "object" && res.reason === "stale-timestamp") {
    const currentStamp = Number(res.currentStamp) || 0;
    if (currentStamp > 0) {
      const retryStamp = allocateComposerDraftTimestamp(Math.max(stamp, currentStamp));
      try {
        res = await writeOnce(retryStamp);
      } catch (_e) {
        return { ok: false, reason: "draft-flush-rejected" };
      }
      if (isWriteResultOk(res)) {
        return { ok: true, updatedAt: retryStamp };
      }
    }
  }
  if (res && typeof res === "object" && res.reason === "io-error") {
    return { ok: false, reason: "draft-io-error" };
  }
  if (res && typeof res === "object" && res.reason === "stale-timestamp") {
    return { ok: false, reason: "draft-timestamp-conflict", currentStamp: Number(res.currentStamp) || 0 };
  }
  return { ok: false, reason: "draft-flush-failed" };
}

/**
 * Invokes main-process atomic conflict-backup read-modify-write when supported (B3).
 * Cleanly reports `{ supported: false }` on older/un-restarted main processes (`No handler registered`).
 */
async function tryAtomicMutateConflictBackups(coreApi, payload) {
  if (typeof coreApi?.mutateComposerDraftConflictBackups !== "function") {
    return { supported: false };
  }
  try {
    const res = await coreApi.mutateComposerDraftConflictBackups(payload);
    if (res && typeof res === "object" && res.ok === true) {
      const entries = Array.isArray(res.entries)
        ? res.entries
            .map((item) =>
              normalizeConflictBackupEntry(item, {
                conversationId: payload?.conversationId,
                accountScope: payload?.accountScope,
              }),
            )
            .filter(Boolean)
        : [];
      return {
        supported: true,
        ok: true,
        updatedAt: Number(res.updatedAt) || 0,
        entries,
      };
    }
    const reason = res && typeof res === "object" && res.reason === "io-error"
      ? "draft-io-error"
      : res && typeof res === "object" && typeof res.reason === "string"
        ? res.reason
        : "draft-flush-failed";
    return { supported: true, ok: false, reason };
  } catch (err) {
    const msg = String(err?.message || err || "");
    if (/No handler registered/i.test(msg)) {
      return { supported: false };
    }
    return { supported: true, ok: false, reason: "draft-flush-rejected" };
  }
}

function notifyHostsBackupsChanged(conversationId, accountScope, entries) {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const snapshot = Array.isArray(entries) ? entries.slice() : [];
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      host.onConflictBackupsChanged?.(snapshot);
    } catch (_e) {}
  }
}

/**
 * Per-(accountScope, conversationId) async serialization lock (R2-1 + P1-3).
 * Guarantees at most ONE disk write transaction (primary or conflict backup) is in flight
 * for a given conversation at a time.
 */
export function runSerializedComposerDraftWrite(conversationId, taskFn, accountScope = "") {
  const bucketKey = makeDraftBucketKey(conversationId, accountScope);
  if (!bucketKey || typeof taskFn !== "function") {
    return Promise.resolve().then(() => (typeof taskFn === "function" ? taskFn() : undefined));
  }
  const prev = draftWriteChainByConv.get(bucketKey) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => taskFn());
  const tracked = next.finally(() => {
    if (draftWriteChainByConv.get(bucketKey) === tracked) {
      draftWriteChainByConv.delete(bucketKey);
    }
  });
  draftWriteChainByConv.set(bucketKey, tracked);
  return next;
}

/**
 * Persist one or more conflicting drafts into the conversation's unlimited deduplicated
 * disk backup list inside `composer-drafts.json` (P1-1 + P1-2 + P1-3 + P2-1).
 *
 * - Writes ZERO new plaintext to `localStorage`.
 * - Preserves ALL existing deduplicated entries (NEVER truncates/evicts older drafts).
 * - Runs inside `runSerializedComposerDraftWrite` (unless `alreadySerialized: true`),
 *   verifies disk write result, and NEVER swallows I/O errors.
 */
export async function stashComposerDraftConflictBackups({
  conversationId,
  accountScope = "",
  items = [],
  coreApi = null,
  alreadySerialized = false,
} = {}) {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const bucketKey = makeDraftBucketKey(cid, scope);
  if (!cid || !scope || !bucketKey) return { ok: false, reason: "draft-invalid-scope", entries: [] };

  const incoming = [];
  for (const rawItem of Array.isArray(items) ? items : []) {
    if (!rawItem || rawItem.value == null) continue;
    const stamp = allocateComposerDraftTimestamp(Number(rawItem.updatedAt) || 0);
    const norm = normalizeConflictBackupEntry(
      { ...rawItem, updatedAt: stamp, conversationId: cid, accountScope: scope },
      { conversationId: cid, accountScope: scope },
    );
    if (norm) incoming.push(norm);
  }
  if (incoming.length === 0) {
    return { ok: true, entries: getComposerDraftConflictBackups(cid, scope) };
  }

  const exec = async () => {
    const diskKey = getConflictBackupDiskKey(cid, scope);
    const memExisting = conflictBackupsByConv.get(bucketKey) || [];
    const pendingUnpersisted = unpersistedBackupsByConv.get(bucketKey) || [];
    const itemsToSend = mergeConflictBackupEntries(pendingUnpersisted, incoming);
    const fallbackMemView = mergeConflictBackupEntries(memExisting, itemsToSend);

    // B3: Prefer atomic main-process read-modify-write so concurrent renderer windows NEVER overwrite each other
    // AND stale in-memory entries deleted by another window are NEVER resurrected.
    const atomicRes = await tryAtomicMutateConflictBackups(coreApi, {
      diskKey,
      conversationId: cid,
      accountScope: scope,
      op: "stash",
      items: itemsToSend,
      updatedAt: allocateComposerDraftTimestamp(),
    });
    if (atomicRes.supported) {
      if (!atomicRes.ok) {
        bumpBackupEpoch(bucketKey);
        unpersistedBackupsByConv.set(bucketKey, itemsToSend);
        conflictBackupsByConv.set(bucketKey, fallbackMemView);
        notifyHostsBackupsChanged(cid, scope, fallbackMemView);
        return { ok: false, reason: atomicRes.reason || "draft-io-error", entries: fallbackMemView };
      }
      if (atomicRes.updatedAt > 0) advanceComposerDraftWatermark(atomicRes.updatedAt);
      const finalEntries = atomicRes.entries;
      unpersistedBackupsByConv.delete(bucketKey);
      bumpBackupEpoch(bucketKey);
      conflictBackupsByConv.set(bucketKey, finalEntries);
      notifyHostsBackupsChanged(cid, scope, finalEntries);
      return { ok: true, updatedAt: atomicRes.updatedAt, entries: finalEntries };
    }

    // Fallback for older/un-restarted main processes: verified read + CAS re-read-on-stale-timestamp.
    // B3: NEVER treat a failed disk read as an empty list or clobber existing disk backups!
    const maxAttempts = 3;
    let lastReason = "draft-io-error";
    let lastMerged = fallbackMemView;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const readRes = await readDiskKeyVerified(coreApi, diskKey);
      if (!readRes.ok) {
        bumpBackupEpoch(bucketKey);
        unpersistedBackupsByConv.set(bucketKey, itemsToSend);
        conflictBackupsByConv.set(bucketKey, fallbackMemView);
        notifyHostsBackupsChanged(cid, scope, fallbackMemView);
        return { ok: false, reason: readRes.reason || "draft-io-error", entries: fallbackMemView };
      }
      const diskExisting = parseConflictBackupEnvelope(readRes.value, { conversationId: cid, accountScope: scope });
      const merged = mergeConflictBackupEntries(diskExisting, itemsToSend);
      lastMerged = merged;
      const writeStamp = allocateComposerDraftTimestamp(readRes.updatedAt);
      const envelope = {
        version: 2,
        conflictBackups: true,
        accountScope: scope,
        entries: merged,
      };
      const writeRes = await writeDiskKeyVerified(coreApi, diskKey, envelope, writeStamp, { retryOnStale: false });
      if (writeRes.ok) {
        if (writeRes.updatedAt > 0) advanceComposerDraftWatermark(writeRes.updatedAt);
        unpersistedBackupsByConv.delete(bucketKey);
        bumpBackupEpoch(bucketKey);
        conflictBackupsByConv.set(bucketKey, merged);
        notifyHostsBackupsChanged(cid, scope, merged);
        return { ok: true, updatedAt: writeRes.updatedAt, entries: merged };
      }
      lastReason = writeRes.reason || "draft-io-error";
      if (writeRes.reason === "draft-timestamp-conflict" && attempt < maxAttempts - 1) {
        if (writeRes.currentStamp > 0) advanceComposerDraftWatermark(writeRes.currentStamp);
        continue;
      }
      break;
    }
    bumpBackupEpoch(bucketKey);
    unpersistedBackupsByConv.set(bucketKey, itemsToSend);
    conflictBackupsByConv.set(bucketKey, lastMerged);
    notifyHostsBackupsChanged(cid, scope, lastMerged);
    return { ok: false, reason: lastReason, entries: lastMerged };
  };

  return alreadySerialized ? exec() : runSerializedComposerDraftWrite(cid, exec, scope);
}

export function stashComposerDraftConflictBackup({
  conversationId,
  accountScope = "",
  value,
  updatedAt = 0,
  sourceLabel = "另一视图",
  coreApi = null,
  alreadySerialized = false,
} = {}) {
  return stashComposerDraftConflictBackups({
    conversationId,
    accountScope,
    items: value != null ? [{ value, updatedAt, sourceLabel }] : [],
    coreApi,
    alreadySerialized,
  });
}

export function getComposerDraftConflictBackups(conversationId, accountScope = "") {
  const bucketKey = makeDraftBucketKey(conversationId, accountScope);
  if (!bucketKey) return [];
  const mem = conflictBackupsByConv.get(bucketKey);
  return Array.isArray(mem) ? mem.slice() : [];
}

/**
 * Load conflict backups for `(accountScope, conversationId)` from real disk (and read-only
 * migration of any pre-existing legacy `localStorage` entry from older builds).
 *
 * - Guards against zombie resurrection via `backupMutationEpochByConv` (P1-3 #2).
 * - NEVER deletes a legacy `localStorage` entry unless verified durable migration to
 *   `composer-drafts.json` succeeded (user constraint).
 */
export async function loadComposerDraftConflictBackups(conversationId, coreApi = null, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const bucketKey = makeDraftBucketKey(cid, scope);
  if (!cid || !scope || !bucketKey) return { ok: true, entries: [] };

  return runSerializedComposerDraftWrite(cid, async () => {
    const startEpoch = getBackupEpoch(bucketKey);
    const diskKey = getConflictBackupDiskKey(cid, scope);
    const legacyDiskKey = getLegacyConflictBackupDiskKey(cid);
    // B-3: NEVER seed from stale `conflictBackupsByConv` (which could resurrect entries deleted by another renderer!).
    // Only include genuinely unpersisted local entries (`unpersistedBackupsByConv`) alongside authoritative disk state.
    const collected = [...(unpersistedBackupsByConv.get(bucketKey) || [])];

    // B3: Verified disk read — NEVER silently treat an I/O/parse failure as an empty backup list!
    const primaryRead = await readDiskKeyVerified(coreApi, diskKey);
    if (!primaryRead.ok) {
      return {
        ok: false,
        reason: primaryRead.reason || "draft-io-error",
        entries: getComposerDraftConflictBackups(cid, scope),
      };
    }
    if (primaryRead.updatedAt > 0) advanceComposerDraftWatermark(primaryRead.updatedAt);
    collected.push(...parseConflictBackupEnvelope(primaryRead.value, { conversationId: cid, accountScope: scope }));

    // B2: Only inspect legacy disk key if its stored accountScope EXPLICITLY matches current scope.
    // Unknown-owner (unscoped) legacy disk backups are left 100% untouched (never displayed, migrated, or deleted).
    let legacyDiskMatchedEntries = [];
    if (legacyDiskKey && legacyDiskKey !== diskKey) {
      const legacyRead = await readDiskKeyVerified(coreApi, legacyDiskKey);
      if (legacyRead.ok && legacyRead.value && doesLegacyRecordExplicitlyMatchScope(legacyRead.value, scope)) {
        legacyDiskMatchedEntries = parseConflictBackupEnvelope(legacyRead.value, {
          conversationId: cid,
          accountScope: scope,
        });
        collected.push(...legacyDiskMatchedEntries);
      }
    }

    // B2: Read-only check for pre-existing legacy localStorage backup from prior builds (NEVER write new localStorage!).
    // Unknown-owner (unscoped) or other-account localStorage backups are left 100% untouched!
    let legacyLsEntries = [];
    const legacyLsKey = getLegacyConflictBackupLsKey(cid);
    try {
      if (legacyLsKey && typeof localStorage !== "undefined") {
        const rawLs = localStorage.getItem(legacyLsKey);
        if (rawLs) {
          const parsed = JSON.parse(rawLs);
          if (doesLegacyRecordExplicitlyMatchScope(parsed, scope)) {
            legacyLsEntries = parseConflictBackupEnvelope(parsed, { conversationId: cid, accountScope: scope });
            collected.push(...legacyLsEntries);
          }
        }
      }
    } catch (_e) {}

    if (getBackupEpoch(bucketKey) !== startEpoch) {
      return { ok: true, entries: getComposerDraftConflictBackups(cid, scope) };
    }

    let merged = mergeConflictBackupEntries([], collected);
    let migrationWriteFailed = false;
    let migrationFailReason = "draft-io-error";
    if ((legacyLsEntries.length > 0 || legacyDiskMatchedEntries.length > 0) && merged.length > 0) {
      const atomicMig = await tryAtomicMutateConflictBackups(coreApi, {
        diskKey,
        conversationId: cid,
        accountScope: scope,
        op: "stash",
        items: merged,
        updatedAt: allocateComposerDraftTimestamp(),
      });
      let migOk = false;
      if (atomicMig.supported) {
        migOk = Boolean(atomicMig.ok);
        if (migOk) {
          if (atomicMig.updatedAt > 0) advanceComposerDraftWatermark(atomicMig.updatedAt);
          merged = atomicMig.entries;
        } else {
          migrationFailReason = atomicMig.reason || "draft-io-error";
        }
      } else {
        const envelope = {
          version: 2,
          conflictBackups: true,
          accountScope: scope,
          entries: merged,
        };
        const writeRes = await writeDiskKeyVerified(coreApi, diskKey, envelope, allocateComposerDraftTimestamp());
        migOk = Boolean(writeRes.ok);
        if (!migOk) {
          migrationFailReason = writeRes.reason || "draft-io-error";
        }
      }
      if (migOk) {
        if (legacyLsEntries.length > 0) {
          try {
            if (typeof localStorage !== "undefined") {
              const rawAgain = localStorage.getItem(legacyLsKey);
              if (rawAgain && doesLegacyRecordExplicitlyMatchScope(JSON.parse(rawAgain), scope)) {
                localStorage.removeItem(legacyLsKey);
              }
            }
          } catch (_e) {}
        }
        if (legacyDiskMatchedEntries.length > 0 && legacyDiskKey && legacyDiskKey !== diskKey) {
          try {
            const recheckLegacy = await readDiskKeyVerified(coreApi, legacyDiskKey);
            if (recheckLegacy.ok && recheckLegacy.value && doesLegacyRecordExplicitlyMatchScope(recheckLegacy.value, scope)) {
              await writeDiskKeyVerified(coreApi, legacyDiskKey, null, allocateComposerDraftTimestamp());
            }
          } catch (_e) {}
        }
      } else {
        migrationWriteFailed = true;
      }
    }

    if (getBackupEpoch(bucketKey) !== startEpoch) {
      return { ok: true, entries: getComposerDraftConflictBackups(cid, scope) };
    }

    if (merged.length > 0) {
      conflictBackupsByConv.set(bucketKey, merged);
    } else {
      conflictBackupsByConv.delete(bucketKey);
    }
    notifyHostsBackupsChanged(cid, scope, merged);
    return {
      ok: !migrationWriteFailed,
      reason: migrationWriteFailed ? migrationFailReason : undefined,
      entries: merged,
    };
  }, scope);
}

/**
 * Remove specific `snapshotKeys` (or ALL entries when `snapshotKeys == null`) from a conversation's
 * conflict backup list.
 *
 * - Prefers atomic main-process mutation so concurrent renderer windows NEVER clobber each other (B3).
 * - Fallback reads disk first on partial removal (so post-lock-scrub partial remove NEVER wipes disk items!).
 * - NEVER clears in-memory entries or verified-owner legacy backups if disk write fails.
 * - NEVER deletes unscoped or other-account legacy disk / localStorage backups (B2).
 */
export async function removeComposerDraftConflictBackups({
  conversationId,
  accountScope = "",
  snapshotKeys = null,
  coreApi = null,
  alreadySerialized = false,
  onlyIfPresentOnDisk = false,
} = {}) {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const bucketKey = makeDraftBucketKey(cid, scope);
  if (!cid || !scope || !bucketKey) return { ok: false, reason: "draft-invalid-scope", entries: [] };

  const exec = async () => {
    const diskKey = getConflictBackupDiskKey(cid, scope);
    const legacyDiskKey = getLegacyConflictBackupDiskKey(cid);
    const current = conflictBackupsByConv.get(bucketKey) || [];
    const removeAll = snapshotKeys == null;
    const normalizedKeys = removeAll ? null : Array.from(snapshotKeys).filter(Boolean);
    const keySet = removeAll ? null : new Set(normalizedKeys);
    // Sec #4: Cross-renderer fast-check when caller had no in-memory backups yet — avoid unnecessary disk writes
    // on ordinary sends while still pruning backups created by another renderer window!
    if (onlyIfPresentOnDisk && !removeAll && keySet && keySet.size > 0) {
      const probeRead = await readDiskKeyVerified(coreApi, diskKey);
      if (!probeRead.ok) {
        return { ok: true, skipped: true, entries: current };
      }
      const probeEntries = parseConflictBackupEnvelope(probeRead.value, { conversationId: cid, accountScope: scope });
      const hasMatchOnDisk = probeEntries.some((item) => keySet.has(item.snapshotKey));
      if (!hasMatchOnDisk) {
        return { ok: true, skipped: true, entries: current.length > 0 ? current : probeEntries };
      }
    }
    // R1 (P1): Any locally unpersisted backups from a prior disk I/O failure that are NOT being removed
    // must be persisted onto disk and preserved in UI/memory rather than dropped when disk recovers!
    const pendingUnpersistedToKeep = removeAll
      ? []
      : (unpersistedBackupsByConv.get(bucketKey) || []).filter((item) => !keySet.has(item.snapshotKey));

    let remaining = null;
    let remainingUnpersisted = [];
    let unpersistedFlushFailedReason = "";

    const atomicRes = await tryAtomicMutateConflictBackups(coreApi, {
      diskKey,
      conversationId: cid,
      accountScope: scope,
      op: "remove",
      snapshotKeys: normalizedKeys,
      upsertItems: pendingUnpersistedToKeep,
      updatedAt: allocateComposerDraftTimestamp(),
    });
    if (atomicRes.supported) {
      if (!atomicRes.ok) {
        return { ok: false, reason: atomicRes.reason || "draft-io-error", entries: current };
      }
      if (atomicRes.updatedAt > 0) advanceComposerDraftWatermark(atomicRes.updatedAt);
      remaining = atomicRes.entries;

      // Defense-in-depth for an un-restarted main process that doesn't yet honor `upsertItems` on `remove`:
      // verify every `pendingUnpersistedToKeep` entry landed on disk; if missing, immediately stash it!
      if (pendingUnpersistedToKeep.length > 0) {
        const persistedKeys = new Set(remaining.map((item) => item.snapshotKey));
        const missingUnpersisted = pendingUnpersistedToKeep.filter((item) => !persistedKeys.has(item.snapshotKey));
        if (missingUnpersisted.length > 0) {
          const followUpStash = await tryAtomicMutateConflictBackups(coreApi, {
            diskKey,
            conversationId: cid,
            accountScope: scope,
            op: "stash",
            items: missingUnpersisted,
            updatedAt: allocateComposerDraftTimestamp(),
          });
          if (followUpStash.supported && followUpStash.ok) {
            if (followUpStash.updatedAt > 0) advanceComposerDraftWatermark(followUpStash.updatedAt);
            remaining = followUpStash.entries;
          } else {
            remainingUnpersisted = missingUnpersisted;
            unpersistedFlushFailedReason = followUpStash.reason || "draft-io-error";
            remaining = mergeConflictBackupEntries(remaining, missingUnpersisted);
          }
        }
      }
    } else {
      // Fallback for older/un-restarted main processes:
      // B3 + R1: For partial remove, MUST read current disk entries first (even if memory was scrubbed on lock!),
      // include any locally unpersisted entries from prior I/O errors (without resurrecting items deleted by
      // other renderers), and retry with re-read on stale-timestamp so concurrent renderer stashes are never wiped.
      const maxAttempts = 3;
      let lastReason = "draft-io-error";
      let succeeded = false;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        let baseEntries = [];
        let baseStamp = 0;
        if (!removeAll) {
          const readRes = await readDiskKeyVerified(coreApi, diskKey);
          if (!readRes.ok) {
            return { ok: false, reason: readRes.reason || "draft-io-error", entries: current };
          }
          baseStamp = readRes.updatedAt;
          const diskExisting = parseConflictBackupEnvelope(readRes.value, { conversationId: cid, accountScope: scope });
          baseEntries = mergeConflictBackupEntries(diskExisting, pendingUnpersistedToKeep);
        }
        const candidateRemaining = removeAll ? [] : baseEntries.filter((item) => !keySet.has(item.snapshotKey));
        const writeStamp = allocateComposerDraftTimestamp(baseStamp);
        const nextPayload =
          candidateRemaining.length > 0
            ? { version: 2, conflictBackups: true, accountScope: scope, entries: candidateRemaining }
            : null;
        const writeRes = await writeDiskKeyVerified(coreApi, diskKey, nextPayload, writeStamp, {
          retryOnStale: removeAll,
        });
        if (writeRes.ok) {
          if (writeRes.updatedAt > 0) advanceComposerDraftWatermark(writeRes.updatedAt);
          remaining = candidateRemaining;
          succeeded = true;
          break;
        }
        lastReason = writeRes.reason || "draft-io-error";
        if (!removeAll && writeRes.reason === "draft-timestamp-conflict" && attempt < maxAttempts - 1) {
          if (writeRes.currentStamp > 0) advanceComposerDraftWatermark(writeRes.currentStamp);
          continue;
        }
        break;
      }
      if (!succeeded) {
        return { ok: false, reason: lastReason, entries: current };
      }
    }

    // B2: Only clean up legacy disk / localStorage keys if their stored accountScope EXPLICITLY matches `scope`!
    if (remaining.length === 0 && legacyDiskKey && legacyDiskKey !== diskKey) {
      const legacyRead = await readDiskKeyVerified(coreApi, legacyDiskKey);
      if (legacyRead.ok && legacyRead.value && doesLegacyRecordExplicitlyMatchScope(legacyRead.value, scope)) {
        const legacyClearRes = await writeDiskKeyVerified(coreApi, legacyDiskKey, null, allocateComposerDraftTimestamp());
        if (!legacyClearRes.ok) {
          return { ok: false, reason: legacyClearRes.reason || "draft-io-error", entries: current };
        }
      }
    }

    if (remaining.length === 0) {
      const legacyLsKey = getLegacyConflictBackupLsKey(cid);
      try {
        if (legacyLsKey && typeof localStorage !== "undefined") {
          const rawLs = localStorage.getItem(legacyLsKey);
          if (rawLs) {
            const parsed = JSON.parse(rawLs);
            if (doesLegacyRecordExplicitlyMatchScope(parsed, scope)) {
              localStorage.removeItem(legacyLsKey);
            }
          }
        }
      } catch (_e) {}
    }

    bumpBackupEpoch(bucketKey);
    if (remainingUnpersisted.length > 0) {
      unpersistedBackupsByConv.set(bucketKey, remainingUnpersisted);
    } else {
      unpersistedBackupsByConv.delete(bucketKey);
    }
    if (remaining.length > 0) {
      conflictBackupsByConv.set(bucketKey, remaining);
    } else {
      conflictBackupsByConv.delete(bucketKey);
    }
    notifyHostsBackupsChanged(cid, scope, remaining);
    if (unpersistedFlushFailedReason) {
      return { ok: false, reason: unpersistedFlushFailedReason, entries: remaining };
    }
    return { ok: true, entries: remaining };
  };

  return alreadySerialized ? exec() : runSerializedComposerDraftWrite(cid, exec, scope);
}

export function clearComposerDraftConflictBackup(conversationId, coreApi = null, accountScope = "") {
  return removeComposerDraftConflictBackups({
    conversationId,
    accountScope,
    snapshotKeys: null,
    coreApi,
  });
}

export function hasUnpersistedConflictBackups(conversationId, accountScope = "") {
  const bucketKey = makeDraftBucketKey(conversationId, accountScope);
  if (!bucketKey) return false;
  const list = unpersistedBackupsByConv.get(bucketKey);
  return Array.isArray(list) && list.length > 0;
}

/**
 * Retries persisting any locally unpersisted conflict backup entries after a prior disk I/O error (Sec #3a).
 */
export async function retryUnpersistedConflictBackups(conversationId, coreApi = null, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const bucketKey = makeDraftBucketKey(cid, scope);
  if (!cid || !scope || !bucketKey) return { ok: true, skipped: true, entries: [] };
  const pending = unpersistedBackupsByConv.get(bucketKey);
  if (!Array.isArray(pending) || pending.length === 0) {
    return { ok: true, skipped: true, entries: getComposerDraftConflictBackups(cid, scope) };
  }
  return stashComposerDraftConflictBackups({
    conversationId: cid,
    accountScope: scope,
    items: pending.slice(),
    coreApi,
  });
}

/**
 * Scrubs in-memory coordinator state on lock or logout (P2-1 + B-4).
 * - When BOTH `accountScope` and `conversationId` are provided: scrubs ONLY that single conversation bucket
 *   (used when a single encrypted conversation locks via `receiptAccess.locked`, NEVER wiping other unlocked
 *   conversations of the same account!).
 * - When only `accountScope` is provided: scrubs all buckets for that account (used on `k_user` lock or account switch).
 * - When both are empty: scrubs all buckets (used on logout).
 * NEVER blindly deletes unverified pre-existing `localStorage` entries or `composer-drafts.json` files.
 */
export function scrubComposerDraftCoordinatorMemory(accountScope = "", conversationId = "") {
  const scope = normalizeDraftAccountScope(accountScope);
  const cid = cleanConvKey(conversationId);
  if (!scope && !cid) {
    for (const bucketKey of conflictBackupsByConv.keys()) bumpBackupEpoch(bucketKey);
    for (const bucketKey of backupMutationEpochByConv.keys()) bumpBackupEpoch(bucketKey);
    conflictBackupsByConv.clear();
    unpersistedBackupsByConv.clear();
    latestFlushedDraftByConv.clear();
    return;
  }
  if (scope && cid) {
    const bucketKey = makeDraftBucketKey(cid, scope);
    if (!bucketKey) return;
    bumpBackupEpoch(bucketKey);
    conflictBackupsByConv.delete(bucketKey);
    unpersistedBackupsByConv.delete(bucketKey);
    latestFlushedDraftByConv.delete(bucketKey);
    return;
  }
  const prefix = `${scope}::`;
  for (const key of Array.from(conflictBackupsByConv.keys())) {
    if (key.startsWith(prefix)) {
      bumpBackupEpoch(key);
      conflictBackupsByConv.delete(key);
    }
  }
  for (const key of Array.from(unpersistedBackupsByConv.keys())) {
    if (key.startsWith(prefix)) {
      unpersistedBackupsByConv.delete(key);
    }
  }
  for (const key of Array.from(latestFlushedDraftByConv.keys())) {
    if (key.startsWith(prefix)) {
      latestFlushedDraftByConv.delete(key);
    }
  }
  for (const key of Array.from(backupMutationEpochByConv.keys())) {
    if (key.startsWith(prefix)) {
      bumpBackupEpoch(key);
    }
  }
}

export function hasComposingSiblingForConversation(conversationId, sourceToken, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      if (host.isComposing?.()) return true;
    } catch (_e) {}
  }
  return false;
}

export function getConflictingSiblingDrafts(conversationId, sourceToken, currentSnapshotKey, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return [];
  const results = [];
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      if (!host.hasDirtyDraft?.()) continue;
      const peerKey = typeof host.getDraftSnapshotKey === "function" ? host.getDraftSnapshotKey() : undefined;
      if (typeof currentSnapshotKey === "string" && typeof peerKey === "string" && peerKey === currentSnapshotKey) {
        continue;
      }
      const value = typeof host.getDraftValue === "function" ? host.getDraftValue() : null;
      if (value != null) {
        results.push({
          value,
          snapshotKey: typeof peerKey === "string" ? peerKey : JSON.stringify(value),
          preview: extractComposerDraftPreviewText(value),
          sourceLabel: String(host.getSourceLabel?.() || "另一视图"),
          updatedAt: Number(host.getDraftChangedAt?.()) || 0,
          fromBackup: false,
        });
      }
    } catch (_e) {}
  }
  return results;
}

export function getConflictingSiblingDraft(conversationId, sourceToken, currentSnapshotKey, accountScope = "") {
  return getConflictingSiblingDrafts(conversationId, sourceToken, currentSnapshotKey, accountScope)[0] || null;
}

export function hasAnyDirtySiblingForConversation(conversationId, sourceToken, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      if (host.hasDirtyDraft?.() || host.isComposing?.()) return true;
    } catch (_e) {}
  }
  return false;
}

/**
 * Renderer-wide strictly monotonic draft timestamp allocator (C4 + N1).
 * Prevents same-millisecond collisions across dual-mounted ChatTab + ProjectChatDock panels
 * and guarantees strict total ordering into main/settings.js (`stamp < currentStamp`).
 */
export function allocateComposerDraftTimestamp(minStamp = 0) {
  const next = Math.max(Date.now(), lastAllocatedDraftStamp + 1, (Number(minStamp) || 0) + 1);
  lastAllocatedDraftStamp = next;
  return next;
}

/**
 * Advances the monotonic watermark from a pre-existing on-disk timestamp (e.g., clock rollback
 * across restart) so subsequent user edits never collide with a future `updatedAt` in composer-drafts.json.
 */
export function advanceComposerDraftWatermark(stamp = 0) {
  const num = Number(stamp) || 0;
  if (num > lastAllocatedDraftStamp) {
    lastAllocatedDraftStamp = num;
  }
  return lastAllocatedDraftStamp;
}

export function getLastAllocatedComposerDraftTimestamp() {
  return lastAllocatedDraftStamp;
}

export function registerComposerDraftHost(host) {
  if (!host || typeof host !== "object") return () => {};
  composerDraftHosts.add(host);
  return () => {
    composerDraftHosts.delete(host);
  };
}

export function recordFlushedComposerDraft({
  conversationId,
  accountScope = "",
  value,
  updatedAt,
  sourceInstance = null,
  forceAdopt = false,
} = {}) {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  const bucketKey = makeDraftBucketKey(cid, scope);
  const stamp = Number(updatedAt) || 0;
  if (!bucketKey || stamp <= 0) return;
  if (stamp > lastAllocatedDraftStamp) lastAllocatedDraftStamp = stamp;
  const prev = latestFlushedDraftByConv.get(bucketKey);
  if (prev && stamp <= prev.updatedAt) return;
  latestFlushedDraftByConv.set(bucketKey, { value: value ?? null, updatedAt: stamp });
  for (const host of composerDraftHosts) {
    if (!host || (sourceInstance && host.token === sourceInstance)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      const hostScope = normalizeDraftAccountScope(host.getAccountScope?.());
      if (scope && hostScope && hostScope !== scope) continue;
      host.syncFromPeer?.({ value: value ?? null, updatedAt: stamp, forceAdopt: Boolean(forceAdopt) });
    } catch (_e) {}
  }
}

/**
 * Unified user-facing Chinese warning messages for composer draft protection / save failures (M1).
 */
export function formatComposerDraftErrorNotice(reason) {
  switch (reason) {
    case "draft-conflict":
      return "同一对话存在多份不同的未保存草稿，已立即备份并保留全部内容";
    case "draft-io-error":
      return "草稿写入磁盘失败，当前内容已保留在输入框中，请稍后重试";
    case "draft-read-io-error":
      return "读取本地草稿失败，当前可继续输入，但为防止覆盖原有磁盘草稿已暂停自动保存，请重试读取";
    case "draft-timestamp-conflict":
      return "检测到该对话有更新的草稿版本，已阻止覆盖并保留当前输入";
    case "ime-composing":
      return "主窗口正在输入法组字中，请完成输入后再操作";
    case "draft-conflict-ime-blocked":
      return "另一视图正在输入法组字中，请等待其完成输入后再处理草稿冲突";
    case "draft-flush-failed":
    case "draft-flush-rejected":
    case "draft-flush-unavailable":
    case "draft-read-unavailable":
    case "draft-concurrent-edit":
      return "草稿尚未安全保存，已中止覆盖并保留当前输入";
    default:
      return "";
  }
}

/**
 * Unified conflict check invoked by EVERY save path (600ms debounce, empty clear,
 * isActive switch, unmount, and showDocument reveal) so dual-dirty conflicting drafts
 * on the same conversation can NEVER silently overwrite each other (B1 + R2-3).
 *
 * Separates genuine dual-dirty conflicts (`conflict: true`) from sibling IME composition
 * (`imePaused: true`), so typing Chinese in one view never pops a false conflict banner
 * or kills auto-save timers.
 */
export function inspectComposerDraftConflict(conversationId, sourceToken, currentSnapshotKey, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return { conflict: false, imePaused: false, reason: null, conflictingHosts: [] };
  const conflictingHosts = [];
  let imePaused = false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      if (host.isComposing?.()) {
        imePaused = true;
        continue;
      }
      if (!host.hasDirtyDraft?.()) continue;
      const peerKey = typeof host.getDraftSnapshotKey === "function" ? host.getDraftSnapshotKey() : undefined;
      if (typeof currentSnapshotKey !== "string" || typeof peerKey !== "string" || peerKey !== currentSnapshotKey) {
        conflictingHosts.push(host);
      }
    } catch (_e) {
      conflictingHosts.push(host);
    }
  }
  if (conflictingHosts.length > 0) {
    return {
      conflict: true,
      imePaused: false,
      reason: "draft-conflict",
      conflictingHosts,
    };
  }
  if (imePaused) {
    return {
      conflict: false,
      imePaused: true,
      reason: "ime-composing",
      conflictingHosts: [],
    };
  }
  return {
    conflict: false,
    imePaused: false,
    reason: null,
    conflictingHosts: [],
  };
}

/**
 * Notify all mounted panels for `(accountScope, conversationId)` about a draft conflict so every instance
 * cancels pending auto-debounce timers and displays an explicit non-blocking warning (B1 + M1).
 */
export function notifyComposerDraftConflict(conversationId, reason = "draft-conflict", accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return;
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      host.onDraftConflict?.(reason);
    } catch (_e) {}
  }
}

export function clearComposerDraftConflictForConversation(conversationId, accountScope = "") {
  const cid = cleanConvKey(conversationId);
  const scope = normalizeDraftAccountScope(accountScope);
  if (!cid) return;
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (normalizeDraftAccountScope(host.getAccountScope?.()) !== scope) continue;
      host.clearDraftNotice?.();
    } catch (_e) {}
  }
}

export function getLatestFlushedComposerDraft(conversationId, accountScope = "") {
  const bucketKey = makeDraftBucketKey(conversationId, accountScope);
  if (!bucketKey) return null;
  return latestFlushedDraftByConv.get(bucketKey) || null;
}

export function hasActiveImeComposition() {
  for (const host of composerDraftHosts) {
    try {
      if (host?.isComposing?.()) return true;
    } catch (_e) {}
  }
  return false;
}

/**
 * Flush and await EVERY pending debounced composer draft across mounted panels (C1 + C3 + N1).
 * - Groups mounted hosts by `conversationId` before flushing:
 *   - If any host is actively IME-composing, aborts safely (`ime-composing`).
 *   - If multiple instances of the SAME conversation are simultaneously dirty:
 *     - Identical canonical draft content -> flushes ONLY the highest-timestamp host and marks
 *       identical siblings synced (eliminates false stale-timestamp failures).
 *     - Different dirty draft content -> NEVER silently discards either draft; aborts safely with
 *       `reason: "draft-conflict"` so both panels remain mounted and both drafts stay intact.
 * - Returns `{ ok: true }` ONLY when every dirty draft genuinely persisted (never swallowing
 *   `io-error` / `false` / rejected IPC writes, and re-checking for concurrent edits during async IPC).
 */
export async function flushAllPendingComposerDrafts() {
  const maxPasses = 2;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const hosts = Array.from(composerDraftHosts);
    const composingCids = [];
    for (const host of hosts) {
      try {
        if (host?.isComposing?.()) {
          composingCids.push(cleanConvKey(host.getConversationId?.()));
        }
      } catch (_e) {}
    }
    if (composingCids.length > 0) {
      return {
        ok: false,
        reason: "ime-composing",
        failedConversationIds: composingCids.filter(Boolean),
      };
    }

    const byBucket = new Map();
    const ungrouped = [];
    for (const host of hosts) {
      if (!host || typeof host.flush !== "function") continue;
      const cid = cleanConvKey(host.getConversationId?.());
      const scope = normalizeDraftAccountScope(host.getAccountScope?.());
      const bucketKey = makeDraftBucketKey(cid, scope);
      if (!bucketKey) {
        ungrouped.push(host);
        continue;
      }
      let entry = byBucket.get(bucketKey);
      if (!entry) {
        entry = { cid, scope, list: [] };
        byBucket.set(bucketKey, entry);
      }
      entry.list.push(host);
    }

    const conflictBuckets = [];
    const flushPlans = []; // { cid, winner, identicalSiblings }

    for (const host of ungrouped) {
      flushPlans.push({ cid: "", winner: host, identicalSiblings: [] });
    }

    for (const { cid, scope, list: group } of byBucket.values()) {
      const dirtyHosts = group.filter((host) => {
        if (typeof host.hasDirtyDraft !== "function") return true;
        try {
          return Boolean(host.hasDirtyDraft());
        } catch (_e) {
          return true;
        }
      });
      if (dirtyHosts.length === 0) continue;
      if (dirtyHosts.length === 1) {
        flushPlans.push({ cid, winner: dirtyHosts[0], identicalSiblings: [] });
        continue;
      }

      // Multiple instances of the SAME (accountScope, conversationId) are simultaneously dirty!
      // Only deduplicate when ALL dirty instances hold the exact same canonical draft snapshot;
      // if two dirty instances hold DIFFERENT edits, persist ALL conflicting copies immediately
      // and abort safely without discarding either draft.
      let allIdentical = true;
      let firstKey = undefined;
      for (const host of dirtyHosts) {
        let key;
        try {
          key = typeof host.getDraftSnapshotKey === "function" ? host.getDraftSnapshotKey() : undefined;
        } catch (_e) {
          key = undefined;
        }
        if (typeof key !== "string") {
          allIdentical = false;
          break;
        }
        if (firstKey === undefined) {
          firstKey = key;
        } else if (key !== firstKey) {
          allIdentical = false;
          break;
        }
      }

      if (!allIdentical) {
        conflictBuckets.push({ cid, scope, dirtyHosts });
        continue;
      }

      let winner = dirtyHosts[0];
      let winnerStamp = Number(winner.getDraftChangedAt?.()) || 0;
      for (let i = 1; i < dirtyHosts.length; i += 1) {
        const candidate = dirtyHosts[i];
        const candidateStamp = Number(candidate.getDraftChangedAt?.()) || 0;
        if (candidateStamp > winnerStamp) {
          winner = candidate;
          winnerStamp = candidateStamp;
        }
      }
      flushPlans.push({
        cid,
        winner,
        // M2: snapshot each sibling's exact (stamp, snapshotKey) BEFORE async winner.flush()
        // so concurrent edits on a sibling during async I/O or future-clock retry are NEVER cleared!
        identicalSiblings: dirtyHosts
          .filter((h) => h !== winner)
          .map((sibling) => ({
            host: sibling,
            expectedStamp: Number(sibling.getDraftChangedAt?.()) || 0,
            expectedKey: firstKey,
          })),
      });
    }

    if (conflictBuckets.length > 0) {
      // P1-1: Persist ALL conflicting copies to real disk immediately (crash-safe!)
      for (const { cid, scope, dirtyHosts } of conflictBuckets) {
        const coreApi = dirtyHosts.map((h) => h.getCoreApi?.()).find(Boolean) || null;
        const items = dirtyHosts
          .map((h) => {
            try {
              const value = typeof h.getDraftValue === "function" ? h.getDraftValue() : null;
              if (value == null) return null;
              return {
                value,
                updatedAt: Number(h.getDraftChangedAt?.()) || 0,
                sourceLabel: String(h.getSourceLabel?.() || "另一视图"),
              };
            } catch (_e) {
              return null;
            }
          })
          .filter(Boolean);
        if (items.length > 0) {
          const stashRes = await stashComposerDraftConflictBackups({
            conversationId: cid,
            accountScope: scope,
            items,
            coreApi,
          });
          notifyComposerDraftConflict(cid, stashRes.ok ? "draft-conflict" : stashRes.reason || "draft-io-error", scope);
        } else {
          notifyComposerDraftConflict(cid, "draft-conflict", scope);
        }
      }
      return {
        ok: false,
        reason: "draft-conflict",
        failedConversationIds: conflictBuckets.map((b) => b.cid),
      };
    }

    const failed = [];
    const results = await Promise.all(
      flushPlans.map(async ({ cid, winner, identicalSiblings }) => {
        try {
          const res = await winner.flush();
          if (res && typeof res === "object" && res.ok === false) {
            return { ok: false, conversationId: cid, reason: res.reason || "draft-flush-failed" };
          }
          if (res === false) {
            return { ok: false, conversationId: cid, reason: "draft-flush-failed" };
          }
          const syncedAt = Number(res && typeof res === "object" ? res.updatedAt : 0) || Number(winner.getDraftChangedAt?.()) || 0;
          if (syncedAt > 0 && identicalSiblings.length > 0) {
            for (const item of identicalSiblings) {
              try {
                item.host?.markSyncedAt?.(syncedAt, item.expectedStamp, item.expectedKey);
              } catch (_e) {}
            }
          }
          return { ok: true };
        } catch (_e) {
          return { ok: false, conversationId: cid, reason: "draft-flush-rejected" };
        }
      }),
    );
    for (const r of results) {
      if (!r.ok) failed.push(r);
    }
    if (failed.length > 0) {
      return {
        ok: false,
        reason: failed[0].reason || "draft-flush-failed",
        failedConversationIds: failed.map((f) => f.conversationId).filter(Boolean),
      };
    }
    // Check if any panel received a concurrent edit while async IPC was in flight.
    let stillDirty = false;
    for (const host of composerDraftHosts) {
      try {
        if (host?.hasDirtyDraft?.()) {
          stillDirty = true;
          break;
        }
      } catch (_e) {}
    }
    if (!stillDirty) return { ok: true };
  }
  return { ok: false, reason: "draft-concurrent-edit", failedConversationIds: [] };
}

function isEditableDomElement(el) {
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const t = String(el.type || "text").toLowerCase();
    return !["button", "submit", "reset", "checkbox", "radio", "file", "range", "color"].includes(t);
  }
  if (el.isContentEditable) return true;
  try {
    if (typeof el.getAttribute === "function" && el.getAttribute("contenteditable") === "true") return true;
    if (typeof el.closest === "function" && el.closest('[contenteditable="true"]')) return true;
  } catch (_e) {}
  return false;
}

/**
 * Returns true if the user is actively typing or IME-composing inside the main window right now.
 * Used to prevent unconfirmed permanent-grant webpage scripts from yanking focus/unmounting
 * ProjectChatDock mid-keystroke without altering permanent grant semantics when idle or visible.
 */
export function isUserActivelyEditingInMain() {
  if (hasActiveImeComposition()) return true;
  if (typeof document === "undefined") return false;
  let focused = false;
  try {
    focused = typeof document.hasFocus === "function" ? Boolean(document.hasFocus()) : false;
  } catch (_e) {}
  if (!focused) return false;
  return isEditableDomElement(document.activeElement);
}

export function resetComposerDraftCoordinatorForTests() {
  latestFlushedDraftByConv.clear();
  conflictBackupsByConv.clear();
  unpersistedBackupsByConv.clear();
  backupMutationEpochByConv.clear();
  draftWriteChainByConv.clear();
  lastAllocatedDraftStamp = 0;
}

export function registerCobrowserShowDocHost(conversationId, host) {
  const key = cleanConvKey(conversationId);
  if (!key || !host) return () => {};
  let set = showDocHostsByConv.get(key);
  if (!set) {
    set = new Set();
    showDocHostsByConv.set(key, set);
  }
  set.add(host);
  return () => {
    const cur = showDocHostsByConv.get(key);
    if (!cur) return;
    cur.delete(host);
    if (cur.size === 0) {
      showDocHostsByConv.delete(key);
    }
  };
}

export function isShowDocHostVisibleAndInteractive(host) {
  if (!host) return false;
  try {
    if (typeof host.isVisibleAndInteractive === "function") {
      return Boolean(host.isVisibleAndInteractive());
    }
    if (typeof host.isActive === "function") {
      return Boolean(host.isActive());
    }
  } catch (_e) {}
  return false;
}

export function getCobrowserShowDocHost(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  const set = showDocHostsByConv.get(key);
  if (!set || set.size === 0) return null;
  let fallback = null;
  for (const host of set) {
    fallback = host;
    if (isShowDocHostVisibleAndInteractive(host)) {
      return host;
    }
  }
  return fallback;
}

function pickShowDocDeviceId(host, req) {
  const knownDevices = new Set((host?.getDevices?.() || []).map((d) => d?.deviceId).filter(Boolean));
  const localDev = String(host?.getLocalDeviceId?.() || "").trim();
  const reqDev = String(req?.deviceId || "").trim();
  return reqDev && (knownDevices.has(reqDev) || reqDev === localDev) ? reqDev : localDev;
}

/**
 * Pure read-only prepare handler for aux-window `showDocument` (runs BEFORE user approval).
 * NEVER navigates, opens tabs, clears workspaces/overlays, or steals focus.
 */
export async function handleAuxPrepareShowDocument({
  payload,
  canRevealConversation = null,
} = {}) {
  const cid = cleanConvKey(payload?.conversationId);
  const req = payload?.req;
  if (!cid || cid === "__global__" || !req?.path) {
    return { ok: false, hostAvailable: false, hostActive: false, canReveal: false };
  }
  const canReveal = Boolean(
    typeof canRevealConversation === "function" ? canRevealConversation(cid) : canRevealConversation,
  );
  const host = getCobrowserShowDocHost(cid);
  const hostVisible = isShowDocHostVisibleAndInteractive(host);
  if (!host || typeof host.resolvePath !== "function") {
    return { ok: true, hostAvailable: false, hostActive: false, canReveal };
  }
  try {
    const dev = pickShowDocDeviceId(host, req);
    const resolved = await host.resolvePath(dev, req.path);
    const stillVisible = isShowDocHostVisibleAndInteractive(getCobrowserShowDocHost(cid) || host);
    return {
      ok: true,
      hostAvailable: true,
      hostActive: stillVisible,
      canReveal,
      deviceId: dev,
      resolved,
    };
  } catch (_e) {
    return { ok: false, hostAvailable: true, hostActive: hostVisible, canReveal };
  }
}

/**
 * Delivery handler for user-approved (or explicitly site-granted) aux-window `showDocument`.
 *
 * Guarantees (D1 + D2):
 *  1. If the target conversation's real left-pane `ChatTab` host is currently hidden/unmounted
 *     (e.g., user is on Project page / ProjectChatDock / Docs / Settings / Standalone Browser /
 *     overlay / another conversation, or conversation is dock-only), attempts `revealConversation(cid)`
 *     to bring the target conversation into the real visible `ChatTab` without stealing OS focus.
 *  2. Strictly verifies AFTER reveal AND AFTER async `resolvePath` that a real left-pane host is
 *     mounted AND `isVisibleAndInteractive() === true`.
 *  3. If the host cannot become genuinely visible & interactive, returns failure truthfully
 *     (`conversation-inactive` / `unavailable`) for BOTH in-root and out-of-root paths —
 *     NEVER silently succeeds on a hidden panel, NEVER mutates background layout, and NEVER
 *     strands `CocoderAddRootModal` inside a `display: none; inert` subtree.
 */
export async function handleAuxDeliverShowDocument({
  payload,
  revealConversation = null,
  waitForVisibleHostMs = 1500,
  pollIntervalMs = 20,
} = {}) {
  const cid = cleanConvKey(payload?.conversationId);
  const req = payload?.req;
  if (!cid || cid === "__global__" || !req?.path) {
    return { success: false, reason: "unavailable" };
  }

  let host = getCobrowserShowDocHost(cid);
  let visible = isShowDocHostVisibleAndInteractive(host);

  if ((!host || !visible) && typeof revealConversation === "function") {
    // C3 + C5: Never yank/unmount during active IME composition. For unconfirmed permanent-grant
    // calls (`autoGranted === true`), or on legacy un-restarted main processes (`autoGranted === undefined`,
    // WITHOUT inferring from `expose` so explicit "永远允许" clicks are never misclassified!),
    // never interrupt active editing inside a focused main window.
    if (hasActiveImeComposition()) {
      return { success: false, reason: "conversation-inactive" };
    }
    if (payload?.autoGranted !== false && isUserActivelyEditingInMain()) {
      return { success: false, reason: "conversation-inactive" };
    }
    // C1: Flush & await every dirty debounced composer draft BEFORE unmounting/switching.
    // If ANY draft write fails (`false` or rejected) or races with concurrent typing, ABORT
    // reveal cleanly so the original page & draft stay intact and recoverable!
    const flushRes = await flushAllPendingComposerDrafts();
    if (!flushRes.ok) {
      return { success: false, reason: flushRes.reason || "draft-flush-failed" };
    }

    let revealAllowed = true;
    try {
      const res = await revealConversation(cid);
      if (res === false) revealAllowed = false;
    } catch (_e) {
      revealAllowed = false;
    }
    if (revealAllowed) {
      const deadline = Date.now() + Math.max(50, Number(waitForVisibleHostMs) || 1500);
      const stepMs = Math.max(5, Number(pollIntervalMs) || 20);
      while (Date.now() < deadline) {
        host = getCobrowserShowDocHost(cid);
        if (host && typeof host.isDeleted === "function" && host.isDeleted()) {
          return { success: false, reason: "unavailable" };
        }
        visible = isShowDocHostVisibleAndInteractive(host);
        const hydrated = !host || typeof host.isHydrated !== "function" || host.isHydrated();
        if (host && visible && hydrated) break;
        await new Promise((r) => setTimeout(r, stepMs));
      }
      host = getCobrowserShowDocHost(cid);
      visible = isShowDocHostVisibleAndInteractive(host);
    }
  }

  if (!host || typeof host.onShowDocument !== "function") {
    return { success: false, reason: "unavailable" };
  }
  if (typeof host.isDeleted === "function" && host.isDeleted()) {
    return { success: false, reason: "unavailable" };
  }
  if (!visible) {
    return { success: false, reason: "conversation-inactive" };
  }

  try {
    const dev = pickShowDocDeviceId(host, req);
    const resolved = await host.resolvePath?.(dev, req.path);
    if (!resolved || !resolved.exists) {
      return { success: false, reason: "not-found" };
    }
    if (resolved.kind !== "file" && resolved.kind !== "dir") {
      return { success: false, reason: "unsupported-kind" };
    }
    const liveHost = getCobrowserShowDocHost(cid) || host;
    if (!isShowDocHostVisibleAndInteractive(liveHost)) {
      return { success: false, reason: "conversation-inactive" };
    }
    const inRoots = Boolean(resolved.matchedRoot);
    const p = (inRoots ? resolved.openPath : "") || resolved.realPath || req.path;
    const lastSlash = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
    const suggestDir = resolved.kind === "dir" ? p : lastSlash > 0 ? p.slice(0, lastSlash) : p;
    const out = await liveHost.onShowDocument({
      deviceId: dev,
      path: p,
      realPath: resolved.realPath || "",
      kind: resolved.kind,
      selection: req.selection || null,
      origin: req.origin,
      inRoots,
      suggestDir,
    });
    return {
      success: Boolean(out?.success),
      reason: out?.reason || (out?.success ? "opened" : "declined"),
      kind: out?.kind || resolved.kind,
    };
  } catch (_e) {
    return { success: false, reason: "error" };
  }
}

/**
 * Resolve a webpage `showDocument` path on `deviceId` against `roots` for that device.
 * Used at conversation level (`ChatConversationPanel`) so `showDocument` works identically
 * even when `CobrowserPane` is unmounted (S4 / 2nd consecutive call after switching to Cocoder).
 */
export async function resolveCobrowserShowDocPath({
  deviceId,
  localDeviceId = "",
  conversationId = "",
  path: targetPath,
  roots = [],
  browser = null,
  session = null,
  fetchImpl = typeof fetch === "function" ? fetch : null,
  statFile = null,
  isPathWithinRoot = null,
} = {}) {
  const dev = String(deviceId || "").trim();
  const p = String(targetPath || "").trim();
  if (!dev || !p) return { ok: false, exists: false, kind: null, realPath: p, matchedRoot: null, openPath: "" };
  const devRoots = (Array.isArray(roots) ? roots : [])
    .filter((r) => r && r.deviceId === dev && r.path)
    .map((r) => String(r.path));
  const localDev = String(localDeviceId || "").trim();
  if (dev === localDev && browser && typeof browser.command === "function") {
    try {
      const res = await browser.command("showdoc.resolve", { path: p, roots: devRoots }, conversationId);
      const r = res && res.ok !== false && res.result && typeof res.result === "object" ? res.result : res;
      if (r && r.ok !== false && typeof r.exists === "boolean") return r;
    } catch (_e) {}
  } else if (dev !== localDev && session && session.server_base_url && typeof fetchImpl === "function") {
    const base = String(session.server_base_url || "").replace(/\/+$/, "");
    const tok = String(session.access_token || "").trim();
    if (base) {
      try {
        const resp = await fetchImpl(`${base}/api/cobrowser/exec`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
          },
          body: JSON.stringify({
            device_id: dev,
            conversation_id: conversationId,
            command: "showdoc.resolve",
            args: { path: p, roots: devRoots },
          }),
        });
        if (resp && resp.ok) {
          const res = await resp.json();
          const r = res && res.ok !== false && res.result && typeof res.result === "object" ? res.result : res;
          if (r && r.ok !== false && typeof r.exists === "boolean") return r;
        }
      } catch (_e) {}
    }
  }
  let exists = false;
  let kind = null;
  if (typeof statFile === "function") {
    try {
      await statFile({ deviceId: dev, path: p });
      exists = true;
      kind = "file";
    } catch (e) {
      const msg = String((e && e.message) || e || "");
      if (/not a file/i.test(msg)) {
        exists = true;
        kind = "dir";
      }
    }
  }
  const matched = typeof isPathWithinRoot === "function"
    ? devRoots.find((rp) => isPathWithinRoot(p, rp)) || null
    : null;
  return {
    ok: true,
    exists,
    kind,
    realPath: p,
    matchedRoot: matched ? { path: matched, realPath: matched } : null,
    openPath: matched ? p : "",
    degraded: true,
  };
}

export function buildSelectionQuoteRef(payload, formatTitle = (s) => s) {
  if (!payload || typeof payload !== "object") return null;
  const wid = String(payload.window_id || "").trim();
  const exact = String(payload.exact || "").trim();
  if (!wid || !exact) return null;
  const a = payload.anchors && typeof payload.anchors === "object" ? payload.anchors : {};
  const capturedAt = Number(payload.captured_at) || Math.floor(Date.now() / 1000);
  const pageTitle = String(payload.title || "").trim();
  const snippet = exact.replace(/\s+/g, " ").trim();
  const title = snippet.length > 40 ? `${snippet.slice(0, 40)}…` : snippet || pageTitle || "网页选区";
  return {
    key: `browser_tab_selection:${wid}:${capturedAt}`,
    kind: "browser_tab_selection",
    title,
    mention_text: `@${formatTitle(title)}`,
    content_md: exact,
    char_count: exact.length,
    captured_at: capturedAt,
    source: {
      window_id: wid,
      executor_id: String(payload.executor_id || ""),
      url: String(payload.url || ""),
      title: pageTitle,
      captured_at: capturedAt,
      text_quote: {
        exact,
        prefix: String(a.prefix || ""),
        suffix: String(a.suffix || ""),
      },
      selector: String(a.selector || ""),
      text_position:
        a.text_position && typeof a.text_position === "object"
          ? { start: Number(a.text_position.start) || 0, end: Number(a.text_position.end) || 0 }
          : null,
      scroll_ratio: Number(a.scroll_ratio) || 0,
    },
  };
}
