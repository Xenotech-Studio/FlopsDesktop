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
const latestFlushedDraftByConv = new Map(); // cid -> { value, updatedAt }
const conflictBackupByConv = new Map(); // cid -> { value, updatedAt, sourceLabel, preview, snapshotKey }
const draftWriteChainByConv = new Map(); // cid -> Promise
let lastAllocatedDraftStamp = 0;

const CONFLICT_BACKUP_DISK_PREFIX = "__conflict_backup__:";
const CONFLICT_BACKUP_LS_PREFIX = "flops_composer_draft_conflict_v1:";

function cleanConvKey(cid) {
  return String(cid == null ? "" : cid).trim();
}

export function getConflictBackupDiskKey(conversationId) {
  const cid = cleanConvKey(conversationId);
  return cid ? `${CONFLICT_BACKUP_DISK_PREFIX}${cid}` : "";
}

function getConflictBackupLsKey(conversationId) {
  const cid = cleanConvKey(conversationId);
  return cid ? `${CONFLICT_BACKUP_LS_PREFIX}${cid}` : "";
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

/**
 * Per-conversation async serialization lock (R2-1).
 * Guarantees at most ONE disk write transaction is in flight for a given conversationId at a time,
 * eliminating out-of-order re-entrant flushes and false stale-timestamp conflicts.
 */
export function runSerializedComposerDraftWrite(conversationId, taskFn) {
  const cid = cleanConvKey(conversationId);
  if (!cid || typeof taskFn !== "function") {
    return Promise.resolve().then(() => (typeof taskFn === "function" ? taskFn() : undefined));
  }
  const prev = draftWriteChainByConv.get(cid) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => taskFn());
  const tracked = next.finally(() => {
    if (draftWriteChainByConv.get(cid) === tracked) {
      draftWriteChainByConv.delete(cid);
    }
  });
  draftWriteChainByConv.set(cid, tracked);
  return next;
}

/**
 * Persist a recoverable conflict backup across unmount, dock close, project switch, and reload (R1).
 * Writes synchronously to in-memory map + localStorage mirror, and asynchronously to real disk
 * (`__conflict_backup__:${cid}` via standard `setComposerDraft`, compatible with BOTH new & old main).
 */
export function stashComposerDraftConflictBackup({
  conversationId,
  value,
  updatedAt = 0,
  sourceLabel = "另一视图",
  coreApi = null,
} = {}) {
  const cid = cleanConvKey(conversationId);
  if (!cid || value == null) return null;
  let snapshotKey = "";
  try {
    snapshotKey = JSON.stringify(value);
  } catch (_e) {
    return null;
  }
  if (!snapshotKey || snapshotKey === "null") return null;
  const stamp = allocateComposerDraftTimestamp(Number(updatedAt) || 0);
  const rec = {
    conversationId: cid,
    value,
    updatedAt: stamp,
    sourceLabel: String(sourceLabel || "另一视图"),
    preview: extractComposerDraftPreviewText(value),
    snapshotKey,
  };
  conflictBackupByConv.set(cid, rec);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(getConflictBackupLsKey(cid), JSON.stringify(rec));
    }
  } catch (_e) {}
  const diskKey = getConflictBackupDiskKey(cid);
  if (diskKey && typeof coreApi?.setComposerDraft === "function") {
    void Promise.resolve(coreApi.setComposerDraft(diskKey, value, stamp)).catch(() => {});
  }
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid) {
        host.onConflictBackupChanged?.(rec);
      }
    } catch (_e) {}
  }
  return rec;
}

export function getComposerDraftConflictBackup(conversationId) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return null;
  const mem = conflictBackupByConv.get(cid);
  if (mem) return mem;
  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(getConflictBackupLsKey(cid));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.value != null) {
          const rec = {
            conversationId: cid,
            value: parsed.value,
            updatedAt: Number(parsed.updatedAt) || 0,
            sourceLabel: String(parsed.sourceLabel || "另一视图"),
            preview: String(parsed.preview || extractComposerDraftPreviewText(parsed.value)),
            snapshotKey: String(parsed.snapshotKey || JSON.stringify(parsed.value)),
          };
          conflictBackupByConv.set(cid, rec);
          return rec;
        }
      }
    }
  } catch (_e) {}
  return null;
}

export async function loadComposerDraftConflictBackup(conversationId, coreApi = null) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return null;
  const existing = getComposerDraftConflictBackup(cid);
  if (existing) return existing;
  const diskKey = getConflictBackupDiskKey(cid);
  if (!diskKey || typeof coreApi?.getComposerDraft !== "function") return null;
  try {
    const raw = await coreApi.getComposerDraft(diskKey);
    if (!raw) return null;
    const snapshotKey = JSON.stringify(raw);
    if (!snapshotKey || snapshotKey === "null") return null;
    const rec = {
      conversationId: cid,
      value: raw,
      updatedAt: 0,
      sourceLabel: "另一视图",
      preview: extractComposerDraftPreviewText(raw),
      snapshotKey,
    };
    conflictBackupByConv.set(cid, rec);
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(getConflictBackupLsKey(cid), JSON.stringify(rec));
      }
    } catch (_e) {}
    return rec;
  } catch (_e) {
    return null;
  }
}

export function clearComposerDraftConflictBackup(conversationId, coreApi = null) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return;
  conflictBackupByConv.delete(cid);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(getConflictBackupLsKey(cid));
    }
  } catch (_e) {}
  const diskKey = getConflictBackupDiskKey(cid);
  if (diskKey && typeof coreApi?.setComposerDraft === "function") {
    const stamp = allocateComposerDraftTimestamp();
    void Promise.resolve(coreApi.setComposerDraft(diskKey, null, stamp)).catch(() => {});
  }
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid) {
        host.onConflictBackupChanged?.(null);
      }
    } catch (_e) {}
  }
}

export function hasComposingSiblingForConversation(conversationId, sourceToken) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid && host.isComposing?.()) {
        return true;
      }
    } catch (_e) {}
  }
  return false;
}

export function getConflictingSiblingDraft(conversationId, sourceToken, currentSnapshotKey) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return null;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
      if (!host.hasDirtyDraft?.()) continue;
      const peerKey = typeof host.getDraftSnapshotKey === "function" ? host.getDraftSnapshotKey() : undefined;
      if (typeof currentSnapshotKey === "string" && typeof peerKey === "string" && peerKey === currentSnapshotKey) {
        continue;
      }
      const value = typeof host.getDraftValue === "function" ? host.getDraftValue() : null;
      if (value != null) {
        return {
          value,
          preview: extractComposerDraftPreviewText(value),
          sourceLabel: String(host.getSourceLabel?.() || "另一视图"),
          updatedAt: Number(host.getDraftChangedAt?.()) || 0,
          fromBackup: false,
        };
      }
    } catch (_e) {}
  }
  return null;
}

export function hasAnyDirtySiblingForConversation(conversationId, sourceToken) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid && (host.hasDirtyDraft?.() || host.isComposing?.())) {
        return true;
      }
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
  value,
  updatedAt,
  sourceInstance = null,
  forceAdopt = false,
} = {}) {
  const key = cleanConvKey(conversationId);
  const stamp = Number(updatedAt) || 0;
  if (!key || stamp <= 0) return;
  if (stamp > lastAllocatedDraftStamp) lastAllocatedDraftStamp = stamp;
  const prev = latestFlushedDraftByConv.get(key);
  if (prev && stamp <= prev.updatedAt) return;
  latestFlushedDraftByConv.set(key, { value: value ?? null, updatedAt: stamp });
  for (const host of composerDraftHosts) {
    if (!host || (sourceInstance && host.token === sourceInstance)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === key) {
        host.syncFromPeer?.({ value: value ?? null, updatedAt: stamp, forceAdopt: Boolean(forceAdopt) });
      }
    } catch (_e) {}
  }
}

/**
 * Unified user-facing Chinese warning messages for composer draft protection / save failures (M1).
 */
export function formatComposerDraftErrorNotice(reason) {
  switch (reason) {
    case "draft-conflict":
      return "同一对话在多个视图存在不同的未保存草稿，已暂停自动覆盖并保留两份内容";
    case "draft-io-error":
      return "草稿写入磁盘失败，当前内容已保留在输入框中，请稍后重试";
    case "draft-timestamp-conflict":
      return "检测到该对话有更新的草稿版本，已阻止覆盖并保留当前输入";
    case "ime-composing":
      return "主窗口正在输入法组字中，请完成输入后再操作";
    case "draft-conflict-ime-blocked":
      return "另一视图正在输入法组字中，请等待其完成输入后再处理草稿冲突";
    case "draft-flush-failed":
    case "draft-flush-rejected":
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
export function inspectComposerDraftConflict(conversationId, sourceToken, currentSnapshotKey) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return { conflict: false, imePaused: false, reason: null, conflictingHosts: [] };
  const conflictingHosts = [];
  let imePaused = false;
  for (const host of composerDraftHosts) {
    if (!host || (sourceToken && host.token === sourceToken)) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) !== cid) continue;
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
 * Notify all mounted panels for `conversationId` about a draft conflict so every instance
 * cancels pending auto-debounce timers and displays an explicit non-blocking warning (B1 + M1).
 */
export function notifyComposerDraftConflict(conversationId, reason = "draft-conflict") {
  const cid = cleanConvKey(conversationId);
  if (!cid) return;
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid) {
        host.onDraftConflict?.(reason);
      }
    } catch (_e) {}
  }
}

export function clearComposerDraftConflictForConversation(conversationId) {
  const cid = cleanConvKey(conversationId);
  if (!cid) return;
  for (const host of composerDraftHosts) {
    if (!host) continue;
    try {
      if (cleanConvKey(host.getConversationId?.()) === cid) {
        host.clearDraftNotice?.();
      }
    } catch (_e) {}
  }
}

export function getLatestFlushedComposerDraft(conversationId) {
  const key = cleanConvKey(conversationId);
  if (!key) return null;
  return latestFlushedDraftByConv.get(key) || null;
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

    const byConv = new Map();
    const ungrouped = [];
    for (const host of hosts) {
      if (!host || typeof host.flush !== "function") continue;
      const cid = cleanConvKey(host.getConversationId?.());
      if (!cid) {
        ungrouped.push(host);
        continue;
      }
      let list = byConv.get(cid);
      if (!list) {
        list = [];
        byConv.set(cid, list);
      }
      list.push(host);
    }

    const conflictCids = [];
    const flushPlans = []; // { cid, winner, identicalSiblings }

    for (const host of ungrouped) {
      flushPlans.push({ cid: "", winner: host, identicalSiblings: [] });
    }

    for (const [cid, group] of byConv.entries()) {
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

      // Multiple instances of the SAME conversation are simultaneously dirty!
      // Only deduplicate when ALL dirty instances hold the exact same canonical draft snapshot;
      // if two dirty instances hold DIFFERENT edits, abort safely without discarding either draft.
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
        conflictCids.push(cid);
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

    if (conflictCids.length > 0) {
      for (const cid of conflictCids) {
        notifyComposerDraftConflict(cid, "draft-conflict");
      }
      return {
        ok: false,
        reason: "draft-conflict",
        failedConversationIds: conflictCids,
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
  conflictBackupByConv.clear();
  draftWriteChainByConv.clear();
  lastAllocatedDraftStamp = 0;
  try {
    if (typeof localStorage !== "undefined") {
      const toRemove = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.startsWith(CONFLICT_BACKUP_LS_PREFIX)) toRemove.push(k);
      }
      for (const k of toRemove) localStorage.removeItem(k);
    }
  } catch (_e) {}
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
