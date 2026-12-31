"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_DISPLAY_CHANGE_DEBOUNCE_MS,
  isWaylandSession,
  sanitizeRect,
  rectsEqual,
  clampBoundsToWorkArea,
  centerBoundsInWorkArea,
  resolveInitialWindowState,
  computeDisplayChangeAdjustment,
} = require("./mainWindowState");
const { ZOOM_DEFAULT, normalizeZoom } = require("./cobrowserZoom");

const AUX_WORKSPACE_STATE_FILENAME = "aux-workspace-state.json";
const AUX_STATE_VERSION = 1;
const MAX_SCOPES = 5;
const MAX_WINDOWS_PER_SCOPE = 24;
const MAX_ITEMS_PER_CONVERSATION = 64;

const DEFAULT_AUX_WIDTH = 980;
const DEFAULT_AUX_HEIGHT = 720;
const MIN_AUX_WIDTH = 460;
const MIN_AUX_HEIGHT = 360;

const HOME_URL = "flops://newtab";
const STORAGE_KINDS = Object.freeze({
  SHARED_V2: "shared_v2",
  LEGACY_V1: "legacy_v1",
  LOCAL_NEWTAB: "local_newtab",
});
const VALID_STORAGE_KINDS = new Set(Object.values(STORAGE_KINDS));

const ITEM_VERDICT = Object.freeze({
  CONFIRMED_ALIVE: "confirmed_alive",
  CONFIRMED_CLOSED: "confirmed_closed",
  UNKNOWN_RETRYABLE: "unknown_retryable",
});

function cleanStr(raw) {
  return String(raw == null ? "" : raw).trim();
}

function normalizeServerBaseUrl(raw) {
  return cleanStr(raw).replace(/\/+$/, "");
}

function isNewtabUrl(raw) {
  const s = cleanStr(raw).toLowerCase().replace(/\/+$/, "");
  return s === HOME_URL || s === "about:blank";
}

function isNewtabId(raw) {
  return /^newtab-[a-f0-9]{16}$/.test(cleanStr(raw));
}

function isLegacySequentialWindowId(raw) {
  return /^win-\d+$/.test(cleanStr(raw));
}

function normalizeObjectId(raw) {
  const s = cleanStr(raw);
  if (!s) return "";
  const idx = s.lastIndexOf(":");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function formatGlobalWindowId(itemId, deviceId) {
  const shortId = normalizeObjectId(itemId);
  if (!shortId) return "";
  if (isNewtabId(shortId)) return shortId;
  const did = cleanStr(deviceId);
  return did ? `${did}:${shortId}` : shortId;
}

/**
 * Matches Flops server `cobrowser_store.migrate_legacy_window_to_shared`:
 *   tab_id = f"stab-legacy-{hashlib.sha256(wid.encode()).hexdigest()[:24]}"
 */
function deriveMigratedLegacySharedTabId(itemId, deviceId) {
  const gid = formatGlobalWindowId(itemId, deviceId);
  if (!gid || isNewtabId(gid)) return "";
  const digest = crypto.createHash("sha256").update(gid, "utf8").digest("hex").slice(0, 24);
  return `stab-legacy-${digest}`;
}

/**
 * Strict account + server + device scope key so auxiliary window state
 * never leaks across accounts, server environments, or distinct device IDs.
 */
function buildAuxScopeKey({ serverBaseUrl = "", userId = "", deviceId = "" } = {}) {
  const base = normalizeServerBaseUrl(serverBaseUrl);
  const uid = cleanStr(userId);
  const did = cleanStr(deviceId);
  if (!base || !uid || !did) return "";
  return JSON.stringify([base, uid, did]);
}

function normalizeItemRef(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = cleanStr(raw.kind).toLowerCase();
  if (kind !== "cobrowser") return null;
  const storageKind = cleanStr(raw.storageKind);
  if (!VALID_STORAGE_KINDS.has(storageKind)) return null;
  const sharedTabId = cleanStr(raw.sharedTabId);
  const itemId = normalizeObjectId(raw.itemId);
  if (storageKind === STORAGE_KINDS.SHARED_V2 && !sharedTabId) return null;
  if (storageKind === STORAGE_KINDS.LEGACY_V1 && (!itemId || isLegacySequentialWindowId(itemId))) return null;
  if (storageKind === STORAGE_KINDS.LOCAL_NEWTAB && !itemId) return null;
  return {
    kind: "cobrowser",
    storageKind,
    ...(sharedTabId ? { sharedTabId } : {}),
    ...(itemId ? { itemId } : {}),
  };
}

function itemIdentityKey(item) {
  if (!item || typeof item !== "object") return "";
  if (item.storageKind === STORAGE_KINDS.SHARED_V2 && item.sharedTabId) {
    return `shared_v2:${item.sharedTabId}`;
  }
  const id = normalizeObjectId(item.itemId);
  if (item.storageKind === STORAGE_KINDS.LEGACY_V1 && id) {
    return `legacy_v1:${id}`;
  }
  if (item.storageKind === STORAGE_KINDS.LOCAL_NEWTAB && id) {
    return `local_newtab:${id}`;
  }
  return "";
}

function itemMatchesRef(item, ref) {
  if (!item || !ref) return false;
  if (ref.storageKind && item.storageKind !== ref.storageKind) return false;
  if (ref.sharedTabId && item.sharedTabId) {
    return ref.sharedTabId === item.sharedTabId;
  }
  if (ref.itemId && item.itemId) {
    return normalizeObjectId(ref.itemId) === normalizeObjectId(item.itemId);
  }
  return false;
}

/**
 * Privacy-minimizing item sanitizer:
 * Only keeps opaque structural identifiers (no URLs, titles, tokens, cookies,
 * DOM snapshots, drafts, private tabs, management tabs, or unsupported kinds).
 */
function sanitizePersistedItem(raw, expectedOwnerConvId = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = cleanStr(raw.kind).toLowerCase();
  // Currently only ordinary CoBrowser tabs have a verified lossless aux path.
  if (kind !== "cobrowser") return null;

  const ownerConversationId = cleanStr(raw.ownerConversationId || expectedOwnerConvId);
  if (!ownerConversationId || ownerConversationId === "__global__") return null;
  if (expectedOwnerConvId && ownerConversationId !== expectedOwnerConvId) return null;

  const storageKind = cleanStr(raw.storageKind);
  if (!VALID_STORAGE_KINDS.has(storageKind)) return null;

  const itemId = normalizeObjectId(raw.itemId);
  const sharedTabId = cleanStr(raw.sharedTabId);
  const sharedGeneration = Math.floor(Number(raw.sharedGeneration) || 0);
  const instanceId = cleanStr(raw.instanceId);

  if (storageKind === STORAGE_KINDS.SHARED_V2) {
    if (!sharedTabId || sharedGeneration <= 0) return null;
    return {
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.SHARED_V2,
      ownerConversationId,
      sharedTabId,
      sharedGeneration,
      ...(itemId && !isLegacySequentialWindowId(itemId) ? { itemId } : {}),
      ...(instanceId ? { instanceId } : {}),
      isNewtab: raw.isNewtab === true,
    };
  }

  if (storageKind === STORAGE_KINDS.LEGACY_V1) {
    if (!itemId || isLegacySequentialWindowId(itemId)) return null;
    return {
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.LEGACY_V1,
      ownerConversationId,
      itemId,
      isNewtab: raw.isNewtab === true || isNewtabId(itemId),
    };
  }

  // STORAGE_KINDS.LOCAL_NEWTAB: pure local ordinary blank tab created in aux window.
  if (!itemId) return null;
  return {
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.LOCAL_NEWTAB,
    ownerConversationId,
    itemId,
    isNewtab: true,
  };
}

function sanitizePersistedWindow(raw, fallbackIdx = 0) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const bounds = sanitizeRect(raw.bounds);
  if (!bounds) return null;
  const displayWorkArea = sanitizeRect(raw.displayWorkArea);
  const slotId = cleanStr(raw.slotId || raw.auxWindowId) || `aux-slot-${fallbackIdx + 1}`;
  const rawConvMap = raw.conversations && typeof raw.conversations === "object" && !Array.isArray(raw.conversations)
    ? raw.conversations
    : {};
  const rawConvOrder = Array.isArray(raw.convOrder) ? raw.convOrder : Object.keys(rawConvMap);

  const convOrder = [];
  const conversations = {};
  const seenConvs = new Set();

  for (const rawCid of rawConvOrder) {
    const cid = cleanStr(rawCid);
    if (!cid || cid === "__global__" || seenConvs.has(cid)) continue;
    const bucket = rawConvMap[cid];
    if (!bucket || typeof bucket !== "object" || !Array.isArray(bucket.items)) continue;
    const items = [];
    const seenKeys = new Set();
    for (const rawItem of bucket.items) {
      if (items.length >= MAX_ITEMS_PER_CONVERSATION) break;
      const clean = sanitizePersistedItem(rawItem, cid);
      if (!clean) continue;
      const key = itemIdentityKey(clean);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(clean);
    }
    if (items.length === 0) continue;
    seenConvs.add(cid);
    convOrder.push(cid);

    const parsedActiveRef = normalizeItemRef(bucket.activeItemRef);
    const matchedActive = parsedActiveRef && items.find((it) => itemMatchesRef(it, parsedActiveRef));
    const activeItem = matchedActive || items[0];
    conversations[cid] = {
      activeItemRef: {
        kind: "cobrowser",
        storageKind: activeItem.storageKind,
        ...(activeItem.sharedTabId ? { sharedTabId: activeItem.sharedTabId } : {}),
        ...(activeItem.itemId ? { itemId: activeItem.itemId } : {}),
      },
      items,
    };
  }

  if (convOrder.length === 0) return null;

  const rawLastVisible = cleanStr(raw.lastVisibleConvId);
  const lastVisibleConvId = convOrder.includes(rawLastVisible) ? rawLastVisible : convOrder[0];

  return {
    slotId,
    bounds,
    isMaximized: raw.isMaximized === true,
    ...(displayWorkArea ? { displayWorkArea } : {}),
    zoomFactor: normalizeZoom(raw.zoomFactor == null ? ZOOM_DEFAULT : raw.zoomFactor),
    convOrder,
    lastVisibleConvId,
    conversations,
  };
}

function parseAuxWorkspaceStore(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const version = Number(raw.version);
  if (!Number.isInteger(version) || version < 1) return null;
  if (version > AUX_STATE_VERSION) {
    // Unknown future schema: preserve intact on disk rather than blindly wiping.
    return {
      version,
      unsupportedFutureVersion: true,
      scopes: {},
    };
  }
  const rawScopes = raw.scopes && typeof raw.scopes === "object" && !Array.isArray(raw.scopes)
    ? raw.scopes
    : {};
  const scopes = {};
  for (const [scopeKey, entry] of Object.entries(rawScopes)) {
    const key = cleanStr(scopeKey);
    if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawWindows = Array.isArray(entry.windows) ? entry.windows : [];
    const windows = [];
    const seenSlots = new Set();
    for (let i = 0; i < rawWindows.length; i += 1) {
      if (windows.length >= MAX_WINDOWS_PER_SCOPE) break;
      const win = sanitizePersistedWindow(rawWindows[i], i);
      if (!win) continue;
      if (seenSlots.has(win.slotId)) {
        win.slotId = `${win.slotId}-${windows.length + 1}`;
      }
      seenSlots.add(win.slotId);
      windows.push(win);
    }
    const updatedAt = Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0;
    scopes[key] = { updatedAt, windows };
  }
  return {
    version: AUX_STATE_VERSION,
    unsupportedFutureVersion: false,
    scopes,
  };
}

function pruneScopesLru(scopes, maxScopes = MAX_SCOPES) {
  const entries = Object.entries(scopes || {});
  if (entries.length <= maxScopes) return scopes;
  entries.sort((a, b) => (Number(b[1]?.updatedAt) || 0) - (Number(a[1]?.updatedAt) || 0));
  const kept = {};
  for (const [k, v] of entries.slice(0, maxScopes)) {
    kept[k] = v;
  }
  return kept;
}

function readAuxWorkspaceStore(filePath) {
  if (!filePath || typeof filePath !== "string") {
    return { version: AUX_STATE_VERSION, unsupportedFutureVersion: false, scopes: {} };
  }
  try {
    if (!fs.existsSync(filePath)) {
      return { version: AUX_STATE_VERSION, unsupportedFutureVersion: false, scopes: {} };
    }
    const rawText = fs.readFileSync(filePath, "utf8");
    const parsed = parseAuxWorkspaceStore(JSON.parse(rawText));
    if (!parsed) {
      return { version: AUX_STATE_VERSION, unsupportedFutureVersion: false, scopes: {}, corrupted: true };
    }
    return parsed;
  } catch (_e) {
    return { version: AUX_STATE_VERSION, unsupportedFutureVersion: false, scopes: {}, corrupted: true };
  }
}

function readAuxScopeWindows(filePath, scopeKey) {
  const key = cleanStr(scopeKey);
  if (!key) return [];
  const store = readAuxWorkspaceStore(filePath);
  if (store.unsupportedFutureVersion) return [];
  const entry = store.scopes[key];
  return entry && Array.isArray(entry.windows) ? entry.windows : [];
}

/**
 * Atomic write without any file-deletion syscalls (`renameSync` replaces in-place;
 * Windows AV-lock fallback writes directly to `filePath`).
 */
function writeAuxScopeWindows(filePath, scopeKey, windows, { now = Date.now() } = {}) {
  if (!filePath || typeof filePath !== "string") return false;
  const key = cleanStr(scopeKey);
  if (!key) return false;

  const existing = readAuxWorkspaceStore(filePath);
  if (existing.unsupportedFutureVersion) {
    return false;
  }

  const sanitizedWindows = [];
  const seenSlots = new Set();
  const list = Array.isArray(windows) ? windows : [];
  for (let i = 0; i < list.length; i += 1) {
    if (sanitizedWindows.length >= MAX_WINDOWS_PER_SCOPE) break;
    const w = sanitizePersistedWindow(list[i], i);
    if (!w) continue;
    if (seenSlots.has(w.slotId)) {
      w.slotId = `${w.slotId}-${sanitizedWindows.length + 1}`;
    }
    seenSlots.add(w.slotId);
    sanitizedWindows.push(w);
  }

  const nextScopes = { ...existing.scopes };
  if (sanitizedWindows.length > 0) {
    nextScopes[key] = {
      updatedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
      windows: sanitizedWindows,
    };
  } else {
    delete nextScopes[key];
  }

  const payloadObj = {
    version: AUX_STATE_VERSION,
    scopes: pruneScopesLru(nextScopes, MAX_SCOPES),
  };
  const payload = JSON.stringify(payloadObj, null, 2);
  const dir = path.dirname(filePath);
  const tmpPath = `${filePath}.tmp`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (_renameErr) {
      // Fallback for Windows AV/file-lock transient rename failures.
      fs.writeFileSync(filePath, payload, "utf8");
    }
    return true;
  } catch (_e) {
    return false;
  }
}

/**
 * Classify a live runtime item from `auxWorkspaceState` + `browserView.getAuxWindowSummary`
 * into its explicit storage kind, or `null` if ineligible for persistence.
 *
 * Explicitly separates:
 *   - `shared_v2` (server-backed v2 shared tab)
 *   - `legacy_v1` (server-backed v1 window record)
 *   - `local_newtab` (ordinary non-private local blank tab created inside an aux window)
 * Rejects:
 *   - private/incognito, internal management pages, non-cobrowser kinds,
 *     `__global__`, revoked-account tabs, `win-N` legacy sequential IDs,
 *     and unsynced local-only arbitrary website pages (would require persisting URLs).
 */
function classifyRuntimeItemForPersistence(item, liveSummary) {
  if (!item || typeof item !== "object") return null;
  const kind = cleanStr(item.kind).toLowerCase();
  if (kind !== "cobrowser") return null;

  const ownerConversationId = cleanStr(liveSummary?.ownerConversationId || item.ownerConversationId);
  if (!ownerConversationId || ownerConversationId === "__global__") return null;

  if (liveSummary?.private === true || liveSummary?.isPrivate === true || liveSummary?.iconScopeRevoked === true) {
    return null;
  }
  const url = cleanStr(liveSummary?.url || item.url);
  if (/^flops:\/\/(passwords|settings|data|history|permissions)(?:[/?#]|$)/i.test(url)) {
    return null;
  }

  const itemId = normalizeObjectId(liveSummary?.id || item.itemId);
  const sharedTabId = cleanStr(liveSummary?.sharedTabId || item.meta?.sharedTabId);
  const sharedGeneration = Math.floor(Number(liveSummary?.sharedGeneration ?? item.meta?.sharedGeneration) || 0);
  const instanceId = cleanStr(liveSummary?.instanceId || item.meta?.instanceId);
  const special = cleanStr(liveSummary?.special || item.meta?.special);
  const localOnly = Boolean(liveSummary?.localOnly || item.meta?.localOnly);
  const metaSyncedAt = Number(liveSummary?.metaSyncedAt ?? item.meta?.metaSyncedAt) || 0;
  const isDefaultBlank = special === "newtab" || isNewtabId(itemId) || isNewtabUrl(url);

  // 1. Server-backed shared_tabs v2
  if (sharedTabId) {
    const gen = sharedGeneration > 0 ? sharedGeneration : 1;
    return sanitizePersistedItem({
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.SHARED_V2,
      ownerConversationId,
      sharedTabId,
      sharedGeneration: gen,
      itemId,
      instanceId,
      isNewtab: isDefaultBlank,
    }, ownerConversationId);
  }

  // 2. Local ordinary blank tab (e.g. created via `+` inside aux window and still on flops://newtab)
  if (isDefaultBlank && (metaSyncedAt <= 0 || localOnly)) {
    if (!itemId) return null;
    return sanitizePersistedItem({
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.LOCAL_NEWTAB,
      ownerConversationId,
      itemId,
      isNewtab: true,
    }, ownerConversationId);
  }

  // 3. Pure local-only non-blank tabs are never server-backed and we never persist private URLs.
  if (localOnly) return null;

  // 4. Server-backed legacy v1 window (including published server newtab)
  if (!itemId || isLegacySequentialWindowId(itemId)) return null;
  if (metaSyncedAt <= 0 && !isDefaultBlank) {
    // Still in-flight initial sync or awaiting shared claim — only persist once server-backed
    // or if explicitly marked synced, except published/newtab handled above.
    if (liveSummary?.awaitingSharedClaim) return null;
  }
  return sanitizePersistedItem({
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.LEGACY_V1,
    ownerConversationId,
    itemId,
    isNewtab: isDefaultBlank,
  }, ownerConversationId);
}

/**
 * Capture current live auxiliary windows ordered by `zOrder` ascending (bottom-to-top)
 * and merge any unresolved pending windows from offline/transient startup failures so
 * new user actions never wipe unverified historical windows.
 */
function buildScopeSnapshotFromRuntime({
  liveAuxWindows = [],
  unresolvedPendingWindows = [],
} = {}) {
  const sortedLive = [...(Array.isArray(liveAuxWindows) ? liveAuxWindows : [])]
    .sort((a, b) => (Number(a?.zOrder) || 0) - (Number(b?.zOrder) || 0));

  const out = [];
  const usedSlots = new Set();
  const claimedItemKeys = new Set();

  for (const entry of sortedLive) {
    if (!entry || !entry.bounds) continue;
    const convOrder = [];
    const conversations = {};
    const rawConvs = Array.isArray(entry.convOrder) ? entry.convOrder : [];

    for (const rawCid of rawConvs) {
      const cid = cleanStr(rawCid);
      if (!cid || cid === "__global__") continue;
      const rawItems = Array.isArray(entry.itemsByConv?.[cid]) ? entry.itemsByConv[cid] : [];
      const persistedItems = [];
      for (const pair of rawItems) {
        const classified = classifyRuntimeItemForPersistence(pair?.item || pair, pair?.liveSummary || null);
        if (!classified) continue;
        const key = itemIdentityKey(classified);
        if (!key || claimedItemKeys.has(key)) continue;
        claimedItemKeys.add(key);
        persistedItems.push(classified);
      }
      if (persistedItems.length === 0) continue;
      convOrder.push(cid);

      const activeKey = cleanStr(entry.activeItemKeyByConv?.[cid]);
      let activePersisted = persistedItems[0];
      if (activeKey) {
        const matchPair = rawItems.find((p) => cleanStr((p?.item || p)?.itemKey) === activeKey);
        if (matchPair) {
          const classifiedActive = classifyRuntimeItemForPersistence(
            matchPair.item || matchPair,
            matchPair.liveSummary || null,
          );
          if (classifiedActive) {
            const k = itemIdentityKey(classifiedActive);
            const found = persistedItems.find((it) => itemIdentityKey(it) === k);
            if (found) activePersisted = found;
          }
        }
      }
      conversations[cid] = {
        activeItemRef: {
          kind: "cobrowser",
          storageKind: activePersisted.storageKind,
          ...(activePersisted.sharedTabId ? { sharedTabId: activePersisted.sharedTabId } : {}),
          ...(activePersisted.itemId ? { itemId: activePersisted.itemId } : {}),
        },
        items: persistedItems,
      };
    }

    if (convOrder.length === 0) continue;
    const slotId = cleanStr(entry.slotId || entry.auxWindowId) || `aux-slot-${out.length + 1}`;
    const lastVisible = cleanStr(entry.lastVisibleConvId);
    const cleanWin = sanitizePersistedWindow({
      slotId,
      bounds: entry.bounds,
      isMaximized: entry.isMaximized === true,
      displayWorkArea: entry.displayWorkArea || null,
      zoomFactor: entry.zoomFactor,
      convOrder,
      lastVisibleConvId: convOrder.includes(lastVisible) ? lastVisible : convOrder[0],
      conversations,
    }, out.length);
    if (cleanWin) {
      usedSlots.add(cleanWin.slotId);
      out.push(cleanWin);
    }
  }

  // Merge unresolved pending windows (from offline/transient startup errors) without clobbering them.
  for (const rawPending of Array.isArray(unresolvedPendingWindows) ? unresolvedPendingWindows : []) {
    const clean = sanitizePersistedWindow(rawPending, out.length);
    if (!clean) continue;
    // Strip any items that were already materialized/moved into a live aux window.
    const filteredConvOrder = [];
    const filteredConvs = {};
    for (const cid of clean.convOrder) {
      const bucket = clean.conversations[cid];
      const remaining = (bucket?.items || []).filter((it) => !claimedItemKeys.has(itemIdentityKey(it)));
      if (remaining.length === 0) continue;
      filteredConvOrder.push(cid);
      const activeMatch = remaining.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || remaining[0];
      filteredConvs[cid] = {
        activeItemRef: {
          kind: "cobrowser",
          storageKind: activeMatch.storageKind,
          ...(activeMatch.sharedTabId ? { sharedTabId: activeMatch.sharedTabId } : {}),
          ...(activeMatch.itemId ? { itemId: activeMatch.itemId } : {}),
        },
        items: remaining,
      };
    }
    if (filteredConvOrder.length === 0) continue;
    // If the exact slotId is already live (partial restore + partial unknown in same multi-conv window),
    // merge the unresolved conversations into that live window entry on disk!
    if (usedSlots.has(clean.slotId)) {
      const target = out.find((w) => w.slotId === clean.slotId);
      if (target) {
        for (const cid of filteredConvOrder) {
          if (!target.convOrder.includes(cid)) {
            target.convOrder.push(cid);
            target.conversations[cid] = filteredConvs[cid];
          } else {
            const existingKeys = new Set(target.conversations[cid].items.map(itemIdentityKey));
            for (const it of filteredConvs[cid].items) {
              const k = itemIdentityKey(it);
              if (!existingKeys.has(k)) {
                existingKeys.add(k);
                target.conversations[cid].items.push(it);
              }
            }
          }
        }
      }
      continue;
    }
    out.push({
      ...clean,
      convOrder: filteredConvOrder,
      lastVisibleConvId: filteredConvOrder.includes(clean.lastVisibleConvId)
        ? clean.lastVisibleConvId
        : filteredConvOrder[0],
      conversations: filteredConvs,
    });
    usedSlots.add(clean.slotId);
  }

  return out;
}

/**
 * Pure server-authority evaluator for a single persisted item against verified server responses.
 *
 * Verified against Flops server (`server.py` + `backend/agent/tools/cobrowser_store.py`):
 *  - `GET /api/conversations/{cid}/meta`:
 *      * 200 -> `meta.status === "alive"`
 *      * 404 with JSON `detail === "Conversation not found"` -> `meta.status === "deleted"`
 *      * Anything else (proxy/HTML 404, 401, 403, 429, 5xx, timeout, network) -> `meta.status === "unknown"`
 *  - `GET /api/cobrowser/shared_tabs?conversation_id={cid}`:
 *      * 200 + `ok: true` + `Array.isArray(shared_tabs)` -> `sharedTabs.status === "ok"`
 *      * Anything else -> `sharedTabs.status === "unknown"`
 *  - `GET /api/cobrowser/windows?conversation_id={cid}`:
 *      * 200 + `ok: true` + `Array.isArray(windows)` -> `windows.status === "ok"`
 *      * Anything else -> `windows.status === "unknown"`
 *  - `generation` invariant: every server mutation requires exact `int(tab.generation) == int(generation)`.
 *  - `instances` invariant:
 *      * Website shared tab: `instances` must contain `device_id === deviceId` (otherwise this device's
 *        replica was closed via `/instances/close` and MUST NOT be resurrected).
 *      * Shared default newtab (`flops://newtab`): server deliberately stores `instances: []` until navigated.
 *  - `local_newtab` invariant:
 *      * Pure local blank tab has NO server record by design; judged solely by conversation liveness,
 *        NEVER penalized for absence in `shared_tabs` or `windows`!
 */
function evaluatePersistedItemAuthority(
  item,
  {
    deviceId = "",
    convCheck = null,
    consumedNewtabIds = null,
    locallyClosedSharedTabs = null,
  } = {},
) {
  const did = cleanStr(deviceId);
  if (!item || item.kind !== "cobrowser" || !did) {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "missing_context" };
  }
  if (!convCheck || typeof convCheck !== "object") {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "conv_check_missing" };
  }

  // Step 1: Authoritative conversation check first (handles deleted conversations even when
  // Redis `shared_tabs` was not cleaned by `clear_conversation`, and governs `local_newtab`).
  const metaStatus = convCheck.meta?.status || "unknown";
  if (metaStatus === "deleted") {
    return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "conversation_deleted" };
  }
  if (metaStatus !== "alive") {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: convCheck.meta?.reason || "meta_unknown" };
  }

  // Step 2: Pure local blank tab (`local_newtab`) — separate judgment from synced tabs!
  if (item.storageKind === STORAGE_KINDS.LOCAL_NEWTAB) {
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "local_newtab_alive",
      resolvedItem: {
        ...item,
        url: HOME_URL,
        title: "新标签页",
        isNewtab: true,
      },
    };
  }

  const sharedCheck = convCheck.sharedTabs || { status: "unknown" };
  const windowsCheck = convCheck.windows || { status: "unknown" };

  // Step 3: Synced shared_tabs v2
  if (item.storageKind === STORAGE_KINDS.SHARED_V2) {
    if (sharedCheck.status !== "ok" || !Array.isArray(sharedCheck.rows)) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: sharedCheck.reason || "shared_tabs_unknown" };
    }
    const row = sharedCheck.rows.find((r) => r && cleanStr(r.shared_tab_id) === item.sharedTabId);
    if (!row) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_deleted" };
    }
    const serverGen = Math.floor(Number(row.generation) || 0);
    if (item.sharedGeneration > 0 && serverGen > 0 && serverGen !== item.sharedGeneration) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_stale_generation" };
    }
    const canonicalUrl = cleanStr(row.canonical_url);
    const canonicalRevision = Math.floor(Number(row.canonical_revision) || 0);
    const title = cleanStr(row.title);
    const isSharedNewtab = isNewtabUrl(canonicalUrl);

    if (locallyClosedSharedTabs instanceof Map) {
      const closedGen = Math.floor(Number(locallyClosedSharedTabs.get(item.sharedTabId)) || 0);
      if (closedGen > 0 && closedGen === (serverGen || item.sharedGeneration)) {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_locally_closed" };
      }
    }

    const instances = Array.isArray(row.instances) ? row.instances : [];
    const localInst = instances.find((inst) => inst && cleanStr(inst.device_id) === did) || null;

    if (!isSharedNewtab) {
      if (!localInst) {
        // Explicit `/instances/close` on this device (or another device never opened it here):
        // DO NOT resurrect or auto-open a new device instance!
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_instance_closed_on_device" };
      }
      const resolvedInstanceId = cleanStr(localInst.instance_id || item.instanceId);
      const resolvedItemId = normalizeObjectId(resolvedInstanceId || item.itemId);
      if (!resolvedItemId) {
        return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "missing_instance_id" };
      }
      return {
        verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
        reason: "shared_v2_alive",
        resolvedItem: {
          ...item,
          storageKind: STORAGE_KINDS.SHARED_V2,
          itemId: resolvedItemId,
          instanceId: resolvedInstanceId,
          sharedGeneration: serverGen || item.sharedGeneration,
          sharedCanonicalRevision: canonicalRevision,
          sharedCanonicalUrl: canonicalUrl,
          url: canonicalUrl,
          title,
          isNewtab: false,
        },
      };
    }

    // Device-neutral shared newtab (`flops://newtab`) legitimately has `instances: []`.
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "shared_v2_newtab_alive",
      resolvedItem: {
        ...item,
        storageKind: STORAGE_KINDS.SHARED_V2,
        itemId: item.itemId || `newtab-${crypto.randomBytes(8).toString("hex")}`,
        instanceId: cleanStr(localInst?.instance_id || ""),
        sharedGeneration: serverGen || item.sharedGeneration,
        sharedCanonicalRevision: canonicalRevision,
        sharedCanonicalUrl: HOME_URL,
        url: HOME_URL,
        title: title || "新标签页",
        isNewtab: true,
      },
    };
  }

  // Step 4: Synced legacy v1 window (with deterministic v1 -> v2 migration upgrade check)
  if (item.storageKind === STORAGE_KINDS.LEGACY_V1) {
    const migratedTabId = deriveMigratedLegacySharedTabId(item.itemId, did);
    if (migratedTabId && sharedCheck.status === "ok" && Array.isArray(sharedCheck.rows)) {
      const migratedRow = sharedCheck.rows.find((r) => r && cleanStr(r.shared_tab_id) === migratedTabId);
      if (migratedRow) {
        // Upgraded to v2 while offline — re-evaluate under strict v2 authority rules!
        return evaluatePersistedItemAuthority(
          {
            kind: "cobrowser",
            storageKind: STORAGE_KINDS.SHARED_V2,
            ownerConversationId: item.ownerConversationId,
            sharedTabId: migratedTabId,
            sharedGeneration: Math.floor(Number(migratedRow.generation) || 1),
            itemId: item.itemId,
            isNewtab: isNewtabUrl(migratedRow.canonical_url),
          },
          { deviceId: did, convCheck, consumedNewtabIds, locallyClosedSharedTabs },
        );
      }
    }

    // Must have authoritative 200 on BOTH windows (and shared_tabs when migration check applies)
    // before declaring a legacy v1 tab confirmed closed.
    if (windowsCheck.status !== "ok" || !Array.isArray(windowsCheck.rows)) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: windowsCheck.reason || "windows_unknown" };
    }
    if (migratedTabId && sharedCheck.status !== "ok") {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: sharedCheck.reason || "shared_tabs_unknown_for_v1" };
    }

    const gid = formatGlobalWindowId(item.itemId, did);
    if (isNewtabId(item.itemId) && consumedNewtabIds instanceof Set && (consumedNewtabIds.has(item.itemId) || consumedNewtabIds.has(gid))) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "legacy_newtab_consumed" };
    }

    const rec = windowsCheck.rows.find((r) => {
      if (!r || typeof r !== "object") return false;
      if (normalizeObjectId(r.window_id) !== item.itemId) return false;
      return r.special === "newtab" || cleanStr(r.executor_id) === did;
    });
    if (!rec) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "legacy_v1_deleted" };
    }
    const recUrl = cleanStr(rec.url) || (rec.special === "newtab" ? HOME_URL : "");
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "legacy_v1_alive",
      resolvedItem: {
        ...item,
        storageKind: STORAGE_KINDS.LEGACY_V1,
        ownerConversationId: cleanStr(rec.owner_conversation_id || item.ownerConversationId),
        windowId: cleanStr(rec.window_id || gid),
        url: recUrl,
        title: cleanStr(rec.title),
        isNewtab: rec.special === "newtab" || isNewtabUrl(recUrl),
      },
    };
  }

  return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "unsupported_storage_kind" };
}

/**
 * Pure window-level reconciliation across all persisted aux windows for one scope:
 *  - Window with ALL items CONFIRMED_CLOSED -> NOT restored, pruned from disk.
 *  - Window with SOME items CONFIRMED_CLOSED + SOME CONFIRMED_ALIVE -> restored with
 *    remaining valid items in original order & ownership, active item falls back to
 *    left-neighbor / first surviving item; closed items pruned from disk.
 *  - Window with UNKNOWN_RETRYABLE items -> those items are NEVER deleted from disk;
 *    retained in `pendingWindows` and `nextPersistedWindows` until server confirms.
 */
function reconcilePersistedAuxWindows({
  persistedWindows = [],
  deviceId = "",
  convChecksById = {},
  consumedNewtabIds = null,
  locallyClosedSharedTabs = null,
} = {}) {
  const windowsToRestore = [];
  const pendingWindows = [];
  const nextPersistedWindows = [];
  const prunedWindowSlotIds = [];
  let closedItemCount = 0;
  let unknownItemCount = 0;
  let aliveItemCount = 0;

  for (const rawWin of Array.isArray(persistedWindows) ? persistedWindows : []) {
    const win = sanitizePersistedWindow(rawWin);
    if (!win) continue;

    const restoreConvOrder = [];
    const restoreConvs = {};
    const pendingConvOrder = [];
    const pendingConvs = {};
    const persistedConvOrder = [];
    const persistedConvs = {};

    for (const cid of win.convOrder) {
      const bucket = win.conversations[cid];
      if (!bucket || !Array.isArray(bucket.items)) continue;
      const convCheck = convChecksById instanceof Map ? convChecksById.get(cid) : convChecksById?.[cid];

      const origItems = bucket.items;
      const origActiveIdx = origItems.findIndex((it) => itemMatchesRef(it, bucket.activeItemRef));

      const aliveIndexed = [];
      const unknownItems = [];
      const persistedRemaining = [];

      for (let idx = 0; idx < origItems.length; idx += 1) {
        const it = origItems[idx];
        const evalRes = evaluatePersistedItemAuthority(it, {
          deviceId,
          convCheck,
          consumedNewtabIds,
          locallyClosedSharedTabs,
        });
        if (evalRes.verdict === ITEM_VERDICT.CONFIRMED_ALIVE && evalRes.resolvedItem) {
          aliveItemCount += 1;
          aliveIndexed.push({ origIdx: idx, item: evalRes.resolvedItem });
          persistedRemaining.push(sanitizePersistedItem(evalRes.resolvedItem, cid) || it);
        } else if (evalRes.verdict === ITEM_VERDICT.CONFIRMED_CLOSED) {
          closedItemCount += 1;
        } else {
          unknownItemCount += 1;
          unknownItems.push(it);
          persistedRemaining.push(it);
        }
      }

      if (aliveIndexed.length > 0) {
        restoreConvOrder.push(cid);
        // Preserve original active tab if still alive; otherwise left-neighbor fallback!
        let chosenAlive = aliveIndexed[0].item;
        if (origActiveIdx >= 0) {
          const exact = aliveIndexed.find((e) => e.origIdx === origActiveIdx);
          if (exact) {
            chosenAlive = exact.item;
          } else {
            let leftNeighbor = null;
            for (const e of aliveIndexed) {
              if (e.origIdx < origActiveIdx) leftNeighbor = e.item;
            }
            chosenAlive = leftNeighbor || aliveIndexed[0].item;
          }
        }
        restoreConvs[cid] = {
          activeItemRef: {
            kind: "cobrowser",
            storageKind: chosenAlive.storageKind,
            ...(chosenAlive.sharedTabId ? { sharedTabId: chosenAlive.sharedTabId } : {}),
            ...(chosenAlive.itemId ? { itemId: chosenAlive.itemId } : {}),
          },
          items: aliveIndexed.map((e) => e.item),
        };
      }

      if (unknownItems.length > 0) {
        pendingConvOrder.push(cid);
        const activeUnknown = unknownItems.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || unknownItems[0];
        pendingConvs[cid] = {
          activeItemRef: {
            kind: "cobrowser",
            storageKind: activeUnknown.storageKind,
            ...(activeUnknown.sharedTabId ? { sharedTabId: activeUnknown.sharedTabId } : {}),
            ...(activeUnknown.itemId ? { itemId: activeUnknown.itemId } : {}),
          },
          items: unknownItems,
        };
      }

      if (persistedRemaining.length > 0) {
        persistedConvOrder.push(cid);
        const activePersisted = persistedRemaining.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || persistedRemaining[0];
        persistedConvs[cid] = {
          activeItemRef: {
            kind: "cobrowser",
            storageKind: activePersisted.storageKind,
            ...(activePersisted.sharedTabId ? { sharedTabId: activePersisted.sharedTabId } : {}),
            ...(activePersisted.itemId ? { itemId: activePersisted.itemId } : {}),
          },
          items: persistedRemaining,
        };
      }
    }

    if (restoreConvOrder.length > 0) {
      windowsToRestore.push({
        slotId: win.slotId,
        bounds: win.bounds,
        isMaximized: win.isMaximized,
        ...(win.displayWorkArea ? { displayWorkArea: win.displayWorkArea } : {}),
        zoomFactor: win.zoomFactor,
        convOrder: restoreConvOrder,
        lastVisibleConvId: restoreConvOrder.includes(win.lastVisibleConvId)
          ? win.lastVisibleConvId
          : restoreConvOrder[0],
        conversations: restoreConvs,
      });
    }

    if (pendingConvOrder.length > 0) {
      pendingWindows.push({
        slotId: win.slotId,
        bounds: win.bounds,
        isMaximized: win.isMaximized,
        ...(win.displayWorkArea ? { displayWorkArea: win.displayWorkArea } : {}),
        zoomFactor: win.zoomFactor,
        convOrder: pendingConvOrder,
        lastVisibleConvId: pendingConvOrder.includes(win.lastVisibleConvId)
          ? win.lastVisibleConvId
          : pendingConvOrder[0],
        conversations: pendingConvs,
      });
    }

    if (persistedConvOrder.length > 0) {
      nextPersistedWindows.push({
        slotId: win.slotId,
        bounds: win.bounds,
        isMaximized: win.isMaximized,
        ...(win.displayWorkArea ? { displayWorkArea: win.displayWorkArea } : {}),
        zoomFactor: win.zoomFactor,
        convOrder: persistedConvOrder,
        lastVisibleConvId: persistedConvOrder.includes(win.lastVisibleConvId)
          ? win.lastVisibleConvId
          : persistedConvOrder[0],
        conversations: persistedConvs,
      });
    } else {
      prunedWindowSlotIds.push(win.slotId);
    }
  }

  return {
    windowsToRestore,
    pendingWindows,
    nextPersistedWindows,
    prunedWindowSlotIds,
    summary: {
      aliveItemCount,
      closedItemCount,
      unknownItemCount,
    },
  };
}

/**
 * Resolve restored BrowserWindow creation geometry for an aux window by reusing
 * `mainWindowState.resolveInitialWindowState` (handles multi-monitor overlap,
 * disconnected external monitors, maximized + `displayWorkArea`, and Wayland).
 */
function resolveAuxWindowCreationGeometry({
  savedWindow,
  displays,
  primaryDisplay,
  defaults = {
    width: DEFAULT_AUX_WIDTH,
    height: DEFAULT_AUX_HEIGHT,
    minWidth: MIN_AUX_WIDTH,
    minHeight: MIN_AUX_HEIGHT,
  },
  platform = process.platform,
  env = process.env,
} = {}) {
  const saved = savedWindow && sanitizeRect(savedWindow.bounds)
    ? {
        version: 1,
        bounds: sanitizeRect(savedWindow.bounds),
        isMaximized: savedWindow.isMaximized === true,
        ...(sanitizeRect(savedWindow.displayWorkArea)
          ? { displayWorkArea: sanitizeRect(savedWindow.displayWorkArea) }
          : {}),
      }
    : null;

  return resolveInitialWindowState({
    saved,
    displays,
    primaryDisplay,
    defaults,
    platform,
    env,
  });
}

function readScreenSnapshot(screenApi) {
  if (!screenApi) return { displays: [], primaryDisplay: null };
  let displays = [];
  let primaryDisplay = null;
  try {
    if (typeof screenApi.getAllDisplays === "function") displays = screenApi.getAllDisplays() || [];
  } catch (_e) {}
  try {
    if (typeof screenApi.getPrimaryDisplay === "function") primaryDisplay = screenApi.getPrimaryDisplay() || null;
  } catch (_e) {}
  return { displays, primaryDisplay };
}

function getWorkAreaForRect(screenApi, rect) {
  if (!screenApi || !rect) return null;
  try {
    if (typeof screenApi.getDisplayMatching === "function") {
      const d = screenApi.getDisplayMatching(rect);
      const wa = sanitizeRect(d?.workArea) || sanitizeRect(d?.bounds);
      if (wa) return wa;
    }
  } catch (_e) {}
  const { primaryDisplay } = readScreenSnapshot(screenApi);
  return sanitizeRect(primaryDisplay?.workArea) || sanitizeRect(primaryDisplay?.bounds);
}

/**
 * Per-aux-window geometry & display-change tracker modeled directly on
 * `mainWindowState.attachMainWindowState` (including macOS Electron 45 Zoom/
 * Maximize `lastNormalBounds` protection, 350ms resize/move debounce, fullscreen
 * ignore, and runtime `display-removed` / `display-metrics-changed` adjustment).
 */
function attachAuxWindowGeometryTracker(
  win,
  {
    initialGeometry = null,
    screen: screenApi = null,
    isSuppressed = () => false,
    onGeometryChanged = null,
    deferInitialMaximize = false,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    displayChangeDebounceMs = DEFAULT_DISPLAY_CHANGE_DEBOUNCE_MS,
    minWidth = MIN_AUX_WIDTH,
    minHeight = MIN_AUX_HEIGHT,
    platform = process.platform,
    env = process.env,
  } = {},
) {
  const geom = {
    bounds: sanitizeRect(initialGeometry?.normalBounds) || sanitizeRect(initialGeometry?.bounds) || null,
    isMaximized: Boolean(initialGeometry?.isMaximized),
    displayWorkArea: sanitizeRect(initialGeometry?.displayWorkArea) || null,
  };

  if (!win || typeof win.on !== "function") {
    return {
      captureNow() { return geom.bounds ? { ...geom, bounds: { ...geom.bounds } } : null; },
      getGeometry() { return geom.bounds ? { ...geom, bounds: { ...geom.bounds } } : null; },
      markInitialMaximizeApplied() {},
      detach() {},
    };
  }

  let debounceTimer = null;
  let displayTimer = null;
  let detached = false;
  let awaitingInitialMaximize = Boolean(deferInitialMaximize && geom.isMaximized);
  let inNativeFullScreen = Boolean(typeof win.isFullScreen === "function" && win.isFullScreen());

  function isFullscreen() {
    if (inNativeFullScreen) return true;
    if (typeof win.isFullScreen === "function" && win.isFullScreen()) return true;
    if (typeof win.isSimpleFullScreen === "function" && win.isSimpleFullScreen()) return true;
    return false;
  }

  function clearDebounce() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearDisplayTimer() {
    if (displayTimer) {
      clearTimeout(displayTimer);
      displayTimer = null;
    }
  }

  function captureNow() {
    if (detached || (typeof win.isDestroyed === "function" && win.isDestroyed())) return getGeometry();
    if (awaitingInitialMaximize || isSuppressed()) return getGeometry();
    if (typeof win.isMinimized === "function" && win.isMinimized()) return getGeometry();
    if (isFullscreen()) return getGeometry();

    const maximized = typeof win.isMaximized === "function" && win.isMaximized();
    const cur = sanitizeRect(typeof win.getBounds === "function" ? win.getBounds() : null);

    if (maximized) {
      const nb = typeof win.getNormalBounds === "function" ? sanitizeRect(win.getNormalBounds()) : null;
      const isStaleWorkAreaCopy = Boolean(
        nb &&
          geom.bounds &&
          geom.displayWorkArea &&
          rectsEqual(nb, geom.displayWorkArea) &&
          !rectsEqual(geom.bounds, geom.displayWorkArea),
      );
      if (nb && (!cur || !rectsEqual(nb, cur)) && !isStaleWorkAreaCopy) {
        geom.bounds = nb;
      } else if (!geom.bounds && (nb || cur)) {
        geom.bounds = nb || cur;
      }
      geom.isMaximized = true;
      const wa = getWorkAreaForRect(screenApi, cur || geom.bounds);
      if (wa) geom.displayWorkArea = wa;
      return getGeometry();
    }

    if (cur) {
      geom.bounds = cur;
      geom.isMaximized = false;
      const wa = getWorkAreaForRect(screenApi, cur);
      if (wa) geom.displayWorkArea = wa;
    }
    return getGeometry();
  }

  function getGeometry() {
    if (!geom.bounds) return null;
    return {
      bounds: { ...geom.bounds },
      isMaximized: geom.isMaximized,
      ...(geom.displayWorkArea ? { displayWorkArea: { ...geom.displayWorkArea } } : {}),
    };
  }

  function notify(reason) {
    if (typeof onGeometryChanged === "function") {
      try { onGeometryChanged(getGeometry(), reason); } catch (_e) {}
    }
  }

  function scheduleDebounced() {
    if (detached || awaitingInitialMaximize || isSuppressed()) return;
    clearDebounce();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      captureNow();
      notify("move-or-resize");
    }, debounceMs);
    if (debounceTimer.unref) debounceTimer.unref();
  }

  function onMaximize() {
    if (detached) return;
    awaitingInitialMaximize = false;
    clearDebounce();
    captureNow();
    notify("maximize");
  }

  function onUnmaximize() {
    if (detached) return;
    clearDebounce();
    captureNow();
    notify("unmaximize");
  }

  function onEnterFullScreen() {
    if (detached) return;
    inNativeFullScreen = true;
    clearDebounce();
  }

  function onLeaveFullScreen() {
    if (detached) return;
    inNativeFullScreen = false;
    clearDebounce();
  }

  function handleDisplayChange() {
    if (detached || awaitingInitialMaximize) return;
    clearDisplayTimer();
    displayTimer = setTimeout(() => {
      displayTimer = null;
      if (detached || (typeof win.isDestroyed === "function" && win.isDestroyed())) return;
      if (typeof win.isMinimized === "function" && win.isMinimized()) return;
      if (isFullscreen()) return;
      if (typeof win.isMaximized === "function" && win.isMaximized()) return;
      const { displays, primaryDisplay } = readScreenSnapshot(screenApi);
      const adjusted = computeDisplayChangeAdjustment({
        currentBounds: typeof win.getBounds === "function" ? win.getBounds() : null,
        displays,
        primaryDisplay,
        minWidth,
        minHeight,
        platform,
        env,
      });
      if (adjusted && typeof win.setBounds === "function") {
        try { win.setBounds(adjusted); } catch (_e) {}
      }
    }, displayChangeDebounceMs);
    if (displayTimer.unref) displayTimer.unref();
  }

  function detach() {
    if (detached) return;
    detached = true;
    clearDebounce();
    clearDisplayTimer();
    try {
      win.removeListener("resize", scheduleDebounced);
      win.removeListener("move", scheduleDebounced);
      win.removeListener("maximize", onMaximize);
      win.removeListener("unmaximize", onUnmaximize);
      win.removeListener("enter-full-screen", onEnterFullScreen);
      win.removeListener("leave-full-screen", onLeaveFullScreen);
      win.removeListener("closed", detach);
    } catch (_e) {}
    if (screenApi && typeof screenApi.removeListener === "function") {
      try {
        screenApi.removeListener("display-removed", handleDisplayChange);
        screenApi.removeListener("display-metrics-changed", handleDisplayChange);
      } catch (_e) {}
    }
  }

  win.on("resize", scheduleDebounced);
  win.on("move", scheduleDebounced);
  win.on("maximize", onMaximize);
  win.on("unmaximize", onUnmaximize);
  win.on("enter-full-screen", onEnterFullScreen);
  win.on("leave-full-screen", onLeaveFullScreen);
  win.on("closed", detach);

  if (screenApi && typeof screenApi.on === "function") {
    screenApi.on("display-removed", handleDisplayChange);
    screenApi.on("display-metrics-changed", handleDisplayChange);
  }

  return {
    captureNow,
    getGeometry,
    markInitialMaximizeApplied() {
      awaitingInitialMaximize = false;
    },
    detach,
  };
}

module.exports = {
  AUX_WORKSPACE_STATE_FILENAME,
  AUX_STATE_VERSION,
  MAX_SCOPES,
  DEFAULT_AUX_WIDTH,
  DEFAULT_AUX_HEIGHT,
  MIN_AUX_WIDTH,
  MIN_AUX_HEIGHT,
  HOME_URL,
  STORAGE_KINDS,
  ITEM_VERDICT,
  isNewtabUrl,
  isNewtabId,
  isLegacySequentialWindowId,
  normalizeObjectId,
  formatGlobalWindowId,
  deriveMigratedLegacySharedTabId,
  buildAuxScopeKey,
  itemIdentityKey,
  itemMatchesRef,
  sanitizePersistedItem,
  sanitizePersistedWindow,
  parseAuxWorkspaceStore,
  readAuxWorkspaceStore,
  readAuxScopeWindows,
  writeAuxScopeWindows,
  classifyRuntimeItemForPersistence,
  buildScopeSnapshotFromRuntime,
  evaluatePersistedItemAuthority,
  reconcilePersistedAuxWindows,
  resolveAuxWindowCreationGeometry,
  attachAuxWindowGeometryTracker,
  // Re-export geometry utilities used by callers/tests
  isWaylandSession,
  sanitizeRect,
  rectsEqual,
  clampBoundsToWorkArea,
  centerBoundsInWorkArea,
  computeDisplayChangeAdjustment,
};
