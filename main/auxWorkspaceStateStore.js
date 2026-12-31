"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
let DatabaseSync = null;
try {
  ({ DatabaseSync } = require("node:sqlite"));
} catch (_e) {
  DatabaseSync = null;
}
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
const { seal, open } = require("./passwords/PasswordVault");
const { isSensitiveCallbackUrl } = require("./cobrowserSharedNavigation");

const AUX_WORKSPACE_STATE_FILENAME = "aux-workspace-state.json";
const AUX_STATE_VERSION = 1;
const MAX_SCOPES = 5;
const MAX_WINDOWS_PER_SCOPE = 24;
const MAX_CONVS_PER_WINDOW = 32;
const MAX_ITEMS_PER_CONVERSATION = 64;
const MAX_ID_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const MAX_STORE_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB upper bound against corrupt/oversized disk files
const STORE_FILE_MODE = 0o600;
const STORE_LOCK_TIMEOUT_MS = 2500;

const DEFAULT_AUX_WIDTH = 980;
const DEFAULT_AUX_HEIGHT = 720;
const MIN_AUX_WIDTH = 460;
const MIN_AUX_HEIGHT = 360;

const HOME_URL = "flops://newtab";
const STANDALONE_FLOWTASK_CONV_ID = "__flowtask__";
const VALID_ITEM_KINDS = new Set(["cobrowser", "cocoder", "cowriter", "coplanner"]);
const STORAGE_KINDS = Object.freeze({
  SHARED_V2: "shared_v2",
  LEGACY_V1: "legacy_v1",
  LOCAL_NEWTAB: "local_newtab",
  UNSYNCED_LOCAL_PAGE: "unsynced_local_page",
  COCODER_FILE: "cocoder_file",
  COWRITER_DOC: "cowriter_doc",
  COPLANNER_PROJECT: "coplanner_project",
});
const VALID_STORAGE_KINDS = new Set(Object.values(STORAGE_KINDS));

function isNonFileCocoderKey(raw) {
  const s = cleanStr(raw, MAX_URL_LENGTH);
  if (!s) return true;
  if (/^(git|lens|lensp|performance|term|pref):/i.test(s)) return true;
  if (/^term[-_]/i.test(s)) return true;
  // Real CoCoder file keys always carry `<deviceId>:<absPath>` (colon separator + non-empty path).
  const colonIdx = s.indexOf(":");
  if (colonIdx <= 0 || colonIdx >= s.length - 1) return true;
  return false;
}

function isCowriterDraftId(raw) {
  const s = cleanStr(raw, MAX_URL_LENGTH);
  return /^__?cowriter[_-]?draft/i.test(s) || /^draft:/i.test(s) || s.startsWith("cowriter-create-draft:");
}

function buildActiveItemRef(item) {
  if (!item || typeof item !== "object") return null;
  const kind = cleanStr(item.kind).toLowerCase() || "cobrowser";
  return {
    kind,
    storageKind: item.storageKind,
    ...(item.sharedTabId ? { sharedTabId: item.sharedTabId } : {}),
    ...(item.itemId ? { itemId: item.itemId } : {}),
  };
}

const ITEM_VERDICT = Object.freeze({
  CONFIRMED_ALIVE: "confirmed_alive",
  CONFIRMED_CLOSED: "confirmed_closed",
  UNKNOWN_RETRYABLE: "unknown_retryable",
});

function cleanStr(raw, maxLen = MAX_ID_LENGTH) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return "";
  return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizeServerBaseUrl(raw) {
  return cleanStr(raw, MAX_URL_LENGTH).replace(/\/+$/, "");
}

function isNewtabUrl(raw) {
  const s = cleanStr(raw, MAX_URL_LENGTH).toLowerCase().replace(/\/+$/, "");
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

/**
 * Privacy-safe http(s) URL sanitizer used ONLY for `unsynced_local_page`
 * (ordinary webpages not yet ACKed by server before quit).
 * Enforces `isSensitiveCallbackUrl` (shared CoBrowser privacy boundary) and rejects
 * non-http(s) schemes, embedded credentials, and sensitive OAuth/token callback URLs.
 * Note: even after sanitization, `unsynced_local_page` URLs are NEVER written in
 * plaintext to disk — they are encrypted via OS `safeStorage` + AES-256-GCM.
 */
function sanitizeUnsyncedLocalHttpUrl(raw) {
  const s = cleanStr(raw, MAX_URL_LENGTH);
  if (!s) return "";
  if (isSensitiveCallbackUrl(s)) return "";
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_e) {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password) return "";
  // Reject OAuth / token callback URLs to avoid persisting transient auth secrets.
  const sensitiveParamNames = new Set([
    "code",
    "token",
    "access_token",
    "id_token",
    "refresh_token",
    "session_token",
    "auth_token",
    "api_key",
    "apikey",
    "secret",
    "password",
    "passwd",
    "ticket",
    "samlresponse",
  ]);
  for (const [k] of parsed.searchParams.entries()) {
    if (sensitiveParamNames.has(String(k || "").toLowerCase())) {
      return "";
    }
  }
  return parsed.toString();
}

function isValidSealedRecord(raw) {
  return Boolean(
    raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    typeof raw.nonce === "string" &&
    raw.nonce.length > 0 &&
    raw.nonce.length <= 64 &&
    typeof raw.ciphertext === "string" &&
    raw.ciphertext.length > 0 &&
    raw.ciphertext.length <= 16384 &&
    typeof raw.tag === "string" &&
    raw.tag.length > 0 &&
    raw.tag.length <= 64,
  );
}

function isSafeStorageUsable(safeStorage, platform = process.platform) {
  if (!safeStorage || typeof safeStorage.encryptString !== "function" || typeof safeStorage.decryptString !== "function") {
    return false;
  }
  try {
    if (typeof safeStorage.isEncryptionAvailable === "function" && !safeStorage.isEncryptionAvailable()) {
      return false;
    }
    if (platform === "linux") {
      const backend = typeof safeStorage.getSelectedStorageBackend === "function"
        ? safeStorage.getSelectedStorageBackend()
        : "unknown";
      if (!backend || backend === "basic_text" || backend === "unknown") {
        return false;
      }
    }
    return true;
  } catch (_e) {
    return false;
  }
}

function unsyncedUrlAad(scopeKey, ownerConversationId, itemId) {
  return [AUX_STATE_VERSION, String(scopeKey || ""), String(ownerConversationId || ""), String(itemId || ""), "unsynced_local_url"];
}

function unwrapStoreDataKeyDetailed(wrappedDataKey, safeStorage, platform = process.platform) {
  if (!wrappedDataKey || typeof wrappedDataKey !== "string") {
    return { key: null, reason: "missing_wrapped_key" };
  }
  if (!isSafeStorageUsable(safeStorage, platform)) {
    return { key: null, reason: "secure_storage_unavailable" };
  }
  try {
    const rawBuf = Buffer.from(wrappedDataKey, "base64");
    const decryptedB64 = safeStorage.decryptString(rawBuf);
    const key = Buffer.from(String(decryptedB64 || ""), "base64");
    if (key.length !== 32) {
      key.fill(0);
      return { key: null, reason: "ciphertext_corrupt" };
    }
    return { key, reason: "ok" };
  } catch (_e) {
    return { key: null, reason: "secure_storage_unavailable" };
  }
}

function unwrapStoreDataKey(wrappedDataKey, safeStorage, platform = process.platform) {
  return unwrapStoreDataKeyDetailed(wrappedDataKey, safeStorage, platform).key;
}

function createWrappedStoreDataKey(safeStorage, platform = process.platform) {
  if (!isSafeStorageUsable(safeStorage, platform)) return null;
  const key = crypto.randomBytes(32);
  try {
    const wrappedBuf = safeStorage.encryptString(key.toString("base64"));
    const verified = Buffer.from(String(safeStorage.decryptString(wrappedBuf) || ""), "base64");
    try {
      if (!verified.equals(key)) {
        key.fill(0);
        return null;
      }
    } finally {
      verified.fill(0);
    }
    return { key, wrappedDataKey: Buffer.from(wrappedBuf).toString("base64") };
  } catch (_e) {
    key.fill(0);
    return null;
  }
}

function normalizeItemRef(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = cleanStr(raw.kind).toLowerCase();
  if (!VALID_ITEM_KINDS.has(kind)) return null;
  const storageKind = cleanStr(raw.storageKind);
  if (!VALID_STORAGE_KINDS.has(storageKind)) return null;
  if (kind === "cobrowser") {
    const sharedTabId = cleanStr(raw.sharedTabId);
    const itemId = normalizeObjectId(raw.itemId);
    if (storageKind === STORAGE_KINDS.SHARED_V2 && !sharedTabId) return null;
    if (storageKind === STORAGE_KINDS.LEGACY_V1 && (!itemId || isLegacySequentialWindowId(itemId))) return null;
    if (storageKind === STORAGE_KINDS.LOCAL_NEWTAB && !itemId) return null;
    if (storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE && (!itemId || isLegacySequentialWindowId(itemId))) return null;
    return {
      kind: "cobrowser",
      storageKind,
      ...(sharedTabId ? { sharedTabId } : {}),
      ...(itemId ? { itemId } : {}),
    };
  }
  const itemId = cleanStr(raw.itemId, MAX_URL_LENGTH);
  if (!itemId) return null;
  if (kind === "cocoder" && storageKind !== STORAGE_KINDS.COCODER_FILE) return null;
  if (kind === "cowriter" && storageKind !== STORAGE_KINDS.COWRITER_DOC) return null;
  if (kind === "coplanner" && storageKind !== STORAGE_KINDS.COPLANNER_PROJECT) return null;
  return { kind, storageKind, itemId };
}

function itemIdentityKey(item) {
  if (!item || typeof item !== "object") return "";
  if (item.storageKind === STORAGE_KINDS.SHARED_V2 && item.sharedTabId) {
    return `shared_v2:${item.sharedTabId}`;
  }
  if (item.storageKind === STORAGE_KINDS.COCODER_FILE) {
    const owner = cleanStr(item.ownerConversationId);
    const id = cleanStr(item.itemId, MAX_URL_LENGTH);
    return owner && id ? `cocoder_file:${owner}::${id}` : "";
  }
  if (item.storageKind === STORAGE_KINDS.COWRITER_DOC) {
    const owner = cleanStr(item.ownerConversationId);
    const id = cleanStr(item.itemId, MAX_URL_LENGTH);
    return owner && id ? `cowriter_doc:${owner}::${id}` : "";
  }
  if (item.storageKind === STORAGE_KINDS.COPLANNER_PROJECT) {
    const owner = cleanStr(item.ownerConversationId);
    const id = cleanStr(item.itemId, MAX_URL_LENGTH);
    return owner && id ? `coplanner_project:${owner}::${id}` : "";
  }
  const id = normalizeObjectId(item.itemId);
  if (item.storageKind === STORAGE_KINDS.LEGACY_V1 && id) {
    return `legacy_v1:${id}`;
  }
  if (item.storageKind === STORAGE_KINDS.LOCAL_NEWTAB && id) {
    return `local_newtab:${id}`;
  }
  if (item.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE && id) {
    return `unsynced_local_page:${id}`;
  }
  return "";
}

/**
 * All canonical identity keys an item could match across storage-kind upgrades
 * (e.g. unsynced_local_page/legacy_v1 -> shared_v2 or itemId match).
 */
function itemAllMatchKeys(item, deviceId = "") {
  const keys = new Set();
  const primary = itemIdentityKey(item);
  if (primary) keys.add(primary);
  if (
    item?.storageKind === STORAGE_KINDS.COCODER_FILE ||
    item?.storageKind === STORAGE_KINDS.COWRITER_DOC ||
    item?.storageKind === STORAGE_KINDS.COPLANNER_PROJECT
  ) {
    return keys;
  }
  const sharedId = cleanStr(item?.sharedTabId);
  if (sharedId) keys.add(`shared_v2:${sharedId}`);
  const id = normalizeObjectId(item?.itemId);
  if (id) {
    keys.add(`item_id:${id}`);
    if (deviceId && !isNewtabId(id)) {
      const migrated = deriveMigratedLegacySharedTabId(id, deviceId);
      if (migrated) keys.add(`shared_v2:${migrated}`);
    }
  }
  const instId = normalizeObjectId(item?.instanceId);
  if (instId) keys.add(`item_id:${instId}`);
  return keys;
}

function itemMatchesRef(item, ref) {
  if (!item || !ref) return false;
  if (ref.kind && item.kind && ref.kind !== item.kind) return false;
  if (ref.sharedTabId && item.sharedTabId) {
    return ref.sharedTabId === item.sharedTabId;
  }
  if (ref.itemId && item.itemId) {
    if (item.kind && item.kind !== "cobrowser") {
      return cleanStr(ref.itemId, MAX_URL_LENGTH) === cleanStr(item.itemId, MAX_URL_LENGTH);
    }
    return normalizeObjectId(ref.itemId) === normalizeObjectId(item.itemId);
  }
  return false;
}

/**
 * Privacy-minimizing item sanitizer:
 * - For server-backed tabs (`shared_v2` / `legacy_v1`): ONLY opaque structural IDs
 *   (ZERO URLs, titles, tokens, cookies, DOM snapshots, drafts, private/management tabs).
 * - For `local_newtab`: ONLY opaque `itemId` + `ownerConversationId`.
 * - For `unsynced_local_page` (ordinary http(s) webpage not yet ACKed by server before quit):
 *   ONLY sanitized credential-free, non-OAuth `localUrl` inside `0o600` account-scoped file.
 * - Preserves `sharedGeneration: 0` when unknown (NEVER fabricates `1`, preventing false
 *   stale-generation eviction on `generation >= 2` tabs!).
 */
function sanitizePersistedItem(raw, expectedOwnerConvId = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = cleanStr(raw.kind).toLowerCase();
  if (!VALID_ITEM_KINDS.has(kind)) return null;

  const ownerConversationId = cleanStr(raw.ownerConversationId || expectedOwnerConvId);
  if (!ownerConversationId || ownerConversationId === "__global__") return null;
  if (ownerConversationId === STANDALONE_FLOWTASK_CONV_ID && kind !== "coplanner") return null;
  if (expectedOwnerConvId && ownerConversationId !== expectedOwnerConvId) return null;

  const storageKind = cleanStr(raw.storageKind);
  if (!VALID_STORAGE_KINDS.has(storageKind)) return null;

  if (kind === "cocoder") {
    if (storageKind !== STORAGE_KINDS.COCODER_FILE) return null;
    const fileKey = cleanStr(raw.itemId, MAX_URL_LENGTH);
    if (!fileKey || isNonFileCocoderKey(fileKey)) return null;
    const deviceId = cleanStr(raw.deviceId);
    const filePath = cleanStr(raw.filePath, MAX_URL_LENGTH);
    const title = cleanStr(raw.title);
    return {
      kind: "cocoder",
      storageKind: STORAGE_KINDS.COCODER_FILE,
      ownerConversationId,
      itemId: fileKey,
      ...(deviceId ? { deviceId } : {}),
      ...(filePath ? { filePath } : {}),
      ...(title ? { title } : {}),
    };
  }

  if (kind === "cowriter") {
    if (storageKind !== STORAGE_KINDS.COWRITER_DOC) return null;
    const docId = cleanStr(raw.itemId);
    if (!docId || isCowriterDraftId(docId)) return null;
    const docKind = cleanStr(raw.docKind).toLowerCase();
    if (docKind === "webpage") return null;
    const title = cleanStr(raw.title);
    return {
      kind: "cowriter",
      storageKind: STORAGE_KINDS.COWRITER_DOC,
      ownerConversationId,
      itemId: docId,
      ...(docKind ? { docKind } : {}),
      ...(title ? { title } : {}),
    };
  }

  if (kind === "coplanner") {
    if (storageKind !== STORAGE_KINDS.COPLANNER_PROJECT) return null;
    const projectId = cleanStr(raw.itemId);
    if (!projectId) return null;
    const title = cleanStr(raw.title);
    return {
      kind: "coplanner",
      storageKind: STORAGE_KINDS.COPLANNER_PROJECT,
      ownerConversationId,
      itemId: projectId,
      ...(title ? { title } : {}),
    };
  }

  const itemId = normalizeObjectId(raw.itemId);
  const sharedTabId = cleanStr(raw.sharedTabId);
  const rawGen = Math.floor(Number(raw.sharedGeneration) || 0);
  const sharedGeneration = rawGen > 0 ? rawGen : 0; // 0 = unknown, never forge 1
  const instanceId = cleanStr(raw.instanceId);

  if (storageKind === STORAGE_KINDS.SHARED_V2) {
    if (!sharedTabId) return null;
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

  if (storageKind === STORAGE_KINDS.LOCAL_NEWTAB) {
    if (!itemId) return null;
    return {
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.LOCAL_NEWTAB,
      ownerConversationId,
      itemId,
      isNewtab: true,
    };
  }

  // STORAGE_KINDS.UNSYNCED_LOCAL_PAGE
  if (!itemId || isLegacySequentialWindowId(itemId)) return null;
  const encryptedLocalUrl = isValidSealedRecord(raw.encryptedLocalUrl)
    ? {
        nonce: raw.encryptedLocalUrl.nonce,
        ciphertext: raw.encryptedLocalUrl.ciphertext,
        tag: raw.encryptedLocalUrl.tag,
      }
    : null;
  const localUrl = sanitizeUnsyncedLocalHttpUrl(raw.localUrl || raw.url);
  if (!encryptedLocalUrl && !localUrl) return null;
  return {
    kind: "cobrowser",
    storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
    ownerConversationId,
    itemId,
    ...(localUrl ? { localUrl } : {}),
    ...(encryptedLocalUrl ? { encryptedLocalUrl } : {}),
    isNewtab: false,
  };
}

function sanitizePersistedWindow(raw, fallbackIdx = 0, crossWindowSeenKeys = null) {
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
    if (convOrder.length >= MAX_CONVS_PER_WINDOW) break;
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
      if (crossWindowSeenKeys instanceof Set) {
        const allKeys = itemAllMatchKeys(clean);
        let duplicateAcrossWindows = false;
        for (const k of allKeys) {
          if (crossWindowSeenKeys.has(k)) {
            duplicateAcrossWindows = true;
            break;
          }
        }
        if (duplicateAcrossWindows) continue;
        for (const k of allKeys) crossWindowSeenKeys.add(k);
      }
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
      activeItemRef: buildActiveItemRef(activeItem),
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
    return {
      version,
      unsupportedFutureVersion: true,
      scopes: {},
    };
  }
  const wrappedDataKey = typeof raw.wrappedDataKey === "string" && raw.wrappedDataKey.length > 0 && raw.wrappedDataKey.length <= 4096
    ? raw.wrappedDataKey
    : "";
  const rawScopes = raw.scopes && typeof raw.scopes === "object" && !Array.isArray(raw.scopes)
    ? raw.scopes
    : {};
  const scopes = {};
  for (const [scopeKey, entry] of Object.entries(rawScopes)) {
    const key = cleanStr(scopeKey, MAX_URL_LENGTH);
    if (!key || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawWindows = Array.isArray(entry.windows) ? entry.windows : [];
    const windows = [];
    const seenSlots = new Set();
    const crossWindowSeenKeys = new Set();
    for (let i = 0; i < rawWindows.length; i += 1) {
      if (windows.length >= MAX_WINDOWS_PER_SCOPE) break;
      const win = sanitizePersistedWindow(rawWindows[i], i, crossWindowSeenKeys);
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
    ...(wrappedDataKey ? { wrappedDataKey } : {}),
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
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_STORE_FILE_BYTES) {
      return { version: AUX_STATE_VERSION, unsupportedFutureVersion: false, scopes: {}, corrupted: true };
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

function decryptScopeWindows(windows, scopeKey, wrappedDataKey, { safeStorage = null, platform = process.platform } = {}) {
  const list = Array.isArray(windows) ? windows : [];
  let keyResult = null;
  const resolveKey = () => {
    if (!keyResult) {
      keyResult = unwrapStoreDataKeyDetailed(wrappedDataKey, safeStorage, platform);
    }
    return keyResult;
  };
  let decryptedCount = 0;
  let lockedCount = 0;
  let corruptCount = 0;
  try {
    const out = [];
    for (let i = 0; i < list.length; i += 1) {
      const win = list[i];
      if (!win || !win.conversations) continue;
      const nextConvOrder = [];
      const nextConversations = {};
      for (const cid of win.convOrder || []) {
        const bucket = win.conversations[cid];
        if (!bucket || !Array.isArray(bucket.items)) continue;
        const nextItems = [];
        for (const item of bucket.items) {
          if (!item) continue;
          if (item.storageKind !== STORAGE_KINDS.UNSYNCED_LOCAL_PAGE) {
            nextItems.push(item);
            continue;
          }
          // R-B3: Never trust plaintext `localUrl` from disk; ONLY decrypt authenticated
          // `encryptedLocalUrl` bound to exact `(version, scopeKey, ownerConvId, itemId)`.
          if (!isValidSealedRecord(item.encryptedLocalUrl)) continue;
          const resolved = resolveKey();
          if (!resolved.key) {
            // Fault tolerance: preserve existing ciphertext intact when safeStorage is
            // temporarily unavailable/locked so later saves NEVER drop it indirectly!
            lockedCount += 1;
            nextItems.push({
              kind: "cobrowser",
              storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
              ownerConversationId: item.ownerConversationId || cid,
              itemId: item.itemId,
              encryptedLocalUrl: item.encryptedLocalUrl,
              decryptStatus: resolved.reason || "secure_storage_unavailable",
              isNewtab: false,
            });
            continue;
          }
          try {
            const plain = open(
              resolved.key,
              item.encryptedLocalUrl,
              unsyncedUrlAad(scopeKey, item.ownerConversationId || cid, item.itemId),
            ).toString("utf8");
            const cleanUrl = sanitizeUnsyncedLocalHttpUrl(plain);
            if (!cleanUrl) {
              corruptCount += 1;
              nextItems.push({
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
                ownerConversationId: item.ownerConversationId || cid,
                itemId: item.itemId,
                encryptedLocalUrl: item.encryptedLocalUrl,
                decryptStatus: "ciphertext_corrupt",
                isNewtab: false,
              });
              continue;
            }
            decryptedCount += 1;
            nextItems.push({
              kind: "cobrowser",
              storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
              ownerConversationId: item.ownerConversationId || cid,
              itemId: item.itemId,
              localUrl: cleanUrl,
              encryptedLocalUrl: item.encryptedLocalUrl,
              decryptStatus: "ok",
              isNewtab: false,
            });
          } catch (_decryptErr) {
            // Existing ciphertext corrupt / tampered / wrong key -> preserve verbatim & surface!
            corruptCount += 1;
            nextItems.push({
              kind: "cobrowser",
              storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
              ownerConversationId: item.ownerConversationId || cid,
              itemId: item.itemId,
              encryptedLocalUrl: item.encryptedLocalUrl,
              decryptStatus: "ciphertext_corrupt",
              isNewtab: false,
            });
          }
        }
        if (nextItems.length === 0) continue;
        nextConvOrder.push(cid);
        const activeMatch =
          nextItems.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || nextItems[0];
        nextConversations[cid] = {
          activeItemRef: buildActiveItemRef(activeMatch),
          items: nextItems,
        };
      }
      if (nextConvOrder.length === 0) continue;
      out.push({
        ...win,
        convOrder: nextConvOrder,
        lastVisibleConvId: nextConvOrder.includes(win.lastVisibleConvId) ? win.lastVisibleConvId : nextConvOrder[0],
        conversations: nextConversations,
      });
    }
    return { windows: out, decryptedCount, lockedCount, corruptCount };
  } finally {
    if (keyResult?.key) keyResult.key.fill(0);
  }
}

function rehydrateEncryptedScopeWindows(filePath, scopeKey, windows, { safeStorage = null, platform = process.platform } = {}) {
  const key = cleanStr(scopeKey, MAX_URL_LENGTH);
  const list = Array.isArray(windows) ? windows : [];
  if (!key || list.length === 0) {
    return { windows: list, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  const hasEncrypted = list.some((w) =>
    (w?.convOrder || []).some((cid) =>
      (w?.conversations?.[cid]?.items || []).some(
        (it) => it && it.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE && isValidSealedRecord(it.encryptedLocalUrl) && !it.localUrl,
      ),
    ),
  );
  if (!hasEncrypted) {
    return { windows: list, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  const store = readAuxWorkspaceStore(filePath);
  return decryptScopeWindows(list, key, store.wrappedDataKey || "", { safeStorage, platform });
}

function readAuxScopeWindowsDetailed(filePath, scopeKey, { safeStorage = null, platform = process.platform } = {}) {
  const key = cleanStr(scopeKey, MAX_URL_LENGTH);
  if (!key) {
    return { windows: [], corrupted: false, unsupportedFutureVersion: false, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  const store = readAuxWorkspaceStore(filePath);
  if (store.unsupportedFutureVersion) {
    return { windows: [], corrupted: false, unsupportedFutureVersion: true, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  if (store.corrupted) {
    return { windows: [], corrupted: true, unsupportedFutureVersion: false, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  const entry = store.scopes[key];
  if (!entry || !Array.isArray(entry.windows)) {
    return { windows: [], corrupted: false, unsupportedFutureVersion: false, decryptedCount: 0, lockedCount: 0, corruptCount: 0 };
  }
  const decrypted = decryptScopeWindows(entry.windows, key, store.wrappedDataKey || "", { safeStorage, platform });
  return {
    windows: decrypted.windows,
    corrupted: false,
    unsupportedFutureVersion: false,
    decryptedCount: decrypted.decryptedCount,
    lockedCount: decrypted.lockedCount,
    corruptCount: decrypted.corruptCount,
  };
}

function readAuxScopeWindows(filePath, scopeKey, { safeStorage = null, platform = process.platform } = {}) {
  return readAuxScopeWindowsDetailed(filePath, scopeKey, { safeStorage, platform }).windows;
}

function sleepBriefSyncMs(ms) {
  const wait = Math.max(1, Math.min(80, Math.floor(Number(ms) || 10)));
  try {
    if (typeof SharedArrayBuffer === "function" && typeof Atomics?.wait === "function") {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
      return;
    }
  } catch (_e) {}
  const until = Date.now() + wait;
  while (Date.now() < until) {
    // Bounded fallback when Atomics.wait is disallowed.
  }
}

/**
 * Cross-platform OS-kernel mutual exclusion lock backed by Node/Electron built-in
 * `node:sqlite` (`BEGIN IMMEDIATE` acquires OS byte-range locking via POSIX `fcntl`
 * on macOS/Linux and `LockFileEx` on Windows).
 *
 * File lifecycle & safety guarantees (B-1 / BLK-2):
 *  - `PRAGMA journal_mode = PERSIST` keeps a bounded fixed file pair (`.lock.db` +
 *    `.lock.db-journal`) across normal commits. Note that SQLite's C layer may still
 *    clean up its own temporary hot-journal / temp files during crash recovery or I/O
 *    fallback; application JS code never deletes project files or user data.
 *  - OS kernel automatically releases the lock on process crash / `SIGKILL` / reboot:
 *    no PID files, no PID-reuse deadlock, no stale-timeout guessing, no dual-waiter TOCTOU.
 *  - A live holder paused for any duration is NEVER stolen; waiters respect `timeoutMs`
 *    and fail cleanly with `{ ok: false, reason: "lock_timeout" }`.
 *  - Empty 0-byte `.lock.db` initializes cleanly under OS lock.
 *  - Corrupt / non-SQLite `.lock.db` (`SQLITE_NOTADB` / `SQLITE_CORRUPT`) FAILS CLOSED
 *    with `{ ok: false, reason: "lock_corrupted", corrupted: true }`: we NEVER rename
 *    `.lock.db` out from under a potentially live concurrent holder, preventing inode-split
 *    mutual-exclusion bypass and lost JSON updates while leaving `aux-workspace-state.json`
 *    untouched and surfacing an explicit persistence warning.
 */
function withStoreFileLock(filePath, fn, { timeoutMs = STORE_LOCK_TIMEOUT_MS } = {}) {
  if (typeof DatabaseSync !== "function") {
    return { ok: false, reason: "lock_unavailable", error: "node:sqlite DatabaseSync unavailable" };
  }
  const dir = path.dirname(filePath);
  const lockDbPath = `${filePath}.lock.db`;
  const effectiveTimeoutMs = Math.max(50, Number(timeoutMs) || STORE_LOCK_TIMEOUT_MS);
  const deadline = Date.now() + effectiveTimeoutMs;

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    return { ok: false, reason: "mkdir_failed", error: String(err?.code || err?.message || "mkdir_error") };
  }

  while (true) {
    const remainingMs = Math.max(10, deadline - Date.now());
    let db = null;
    let inTx = false;
    let needsCommit = false;
    try {
      db = new DatabaseSync(lockDbPath, { timeout: remainingMs });
      db.exec("PRAGMA journal_mode = PERSIST");
      db.exec("BEGIN IMMEDIATE");
      inTx = true;
      try {
        if (fs.statSync(lockDbPath).size === 0) {
          db.exec("CREATE TABLE IF NOT EXISTS _lock (id INTEGER PRIMARY KEY)");
          needsCommit = true;
        }
      } catch (_statErr) {}
      try { fs.chmodSync(lockDbPath, STORE_FILE_MODE); } catch (_chmodErr) {}
    } catch (err) {
      if (inTx && db) {
        try { db.exec("ROLLBACK"); } catch (_rbErr) {}
      }
      if (db) {
        try { db.close(); } catch (_closeErr) {}
      }
      const errcode = Number(err?.errcode);
      const msg = String(err?.message || "");
      const isBusy = errcode === 5 || errcode === 6 || /database is locked|database is busy/i.test(msg);
      if (isBusy) {
        if (Date.now() < deadline) continue;
        return { ok: false, reason: "lock_timeout", error: "timed out waiting for OS store lock" };
      }
      const isCorrupt = errcode === 26 || errcode === 11 || /not a database|malformed|corrupt/i.test(msg);
      if (isCorrupt) {
        // BLK-2: Fail closed — NEVER rename `.lock.db` while a peer may hold a live lock on it.
        return {
          ok: false,
          reason: "lock_corrupted",
          corrupted: true,
          error: "aux workspace lock database is corrupted; refusing to replace it unsafely",
        };
      }
      return {
        ok: false,
        reason: "lock_io_error",
        error: String(err?.code || err?.message || "lock_error"),
      };
    }

    try {
      return fn();
    } finally {
      try {
        db.exec(needsCommit ? "COMMIT" : "ROLLBACK");
      } catch (_txErr) {
        try { db.exec("ROLLBACK"); } catch (_rbErr) {}
      }
      try { db.close(); } catch (_closeErr) {}
      if (needsCommit) {
        try { fs.chmodSync(lockDbPath, STORE_FILE_MODE); } catch (_chmodErr) {}
        try { fs.chmodSync(`${lockDbPath}-journal`, STORE_FILE_MODE); } catch (_chmodErr) {}
      }
    }
  }
}

function renameAtomicWithRetry(srcPath, dstPath, { attempts = 4 } = {}) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(srcPath, dstPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = String(err?.code || "");
      // Windows concurrent unlocked reader / AV scan can briefly raise EPERM/EBUSY on MoveFileEx.
      if ((code === "EPERM" || code === "EBUSY") && i + 1 < attempts) {
        sleepBriefSyncMs(15 * (i + 1));
        continue;
      }
      throw err;
    }
  }
  if (lastErr) throw lastErr;
}

function writeTextDurable0600(targetPath, payload) {
  const fd = fs.openSync(targetPath, "wx", STORE_FILE_MODE);
  try {
    fs.writeSync(fd, payload, 0, "utf8");
    try { fs.fsyncSync(fd); } catch (_fsyncErr) {}
  } finally {
    fs.closeSync(fd);
  }
  try { fs.chmodSync(targetPath, STORE_FILE_MODE); } catch (_chmodErr) {}
}

/**
 * Transactional, cross-process locked, durable atomic write (`0o600` + `fsync`
 * + unique PID/nonce temp file + `renameSync`) backed by OS-level SQLite locking.
 *
 * R-B3: Encrypts `unsynced_local_page` URLs via OS `safeStorage` + AES-256-GCM
 *       (AAD-bound to `(version, scopeKey, convId, itemId)`); NEVER writes plaintext URLs.
 * R-B4: Serializes Read-Modify-Write across processes with crash-safe lock recovery,
 *       NEVER overwrites a corrupted existing store file (protects other accounts),
 *       and returns structured `{ ok, reason, error, secureStorageUnavailable }`.
 */
function writeAuxScopeWindows(
  filePath,
  scopeKey,
  windows,
  {
    now = Date.now(),
    safeStorage = null,
    platform = process.platform,
    lockTimeoutMs = STORE_LOCK_TIMEOUT_MS,
    allowDropLockedItemIds = null,
  } = {},
) {
  if (!filePath || typeof filePath !== "string") {
    return { ok: false, reason: "invalid_path" };
  }
  const key = cleanStr(scopeKey, MAX_URL_LENGTH);
  if (!key) {
    return { ok: false, reason: "invalid_scope_key" };
  }

  return withStoreFileLock(
    filePath,
    () => {
      const existing = readAuxWorkspaceStore(filePath);
      if (existing.unsupportedFutureVersion) {
        return { ok: false, reason: "unsupported_future_version" };
      }
      if (existing.corrupted) {
        // R-B4: NEVER overwrite a corrupted store file — doing so would wipe other accounts' scopes!
        return {
          ok: false,
          reason: "store_corrupted",
          corrupted: true,
          error: "existing aux workspace state file is corrupted; preserved to protect other accounts",
        };
      }

      const sanitizedWindows = [];
      const seenSlots = new Set();
      const crossWindowSeenKeys = new Set();
      const list = Array.isArray(windows) ? windows : [];
      for (let i = 0; i < list.length; i += 1) {
        if (sanitizedWindows.length >= MAX_WINDOWS_PER_SCOPE) break;
        const w = sanitizePersistedWindow(list[i], i, crossWindowSeenKeys);
        if (!w) continue;
        if (seenSlots.has(w.slotId)) {
          w.slotId = `${w.slotId}-${sanitizedWindows.length + 1}`;
        }
        seenSlots.add(w.slotId);
        sanitizedWindows.push(w);
      }

      // Encrypt any NEW `unsynced_local_page` URLs via OS safeStorage + AES-256-GCM; NEVER write plaintext URLs!
      let wrappedDataKey = existing.wrappedDataKey || "";
      let dataKey = null;
      let secureStorageUnavailable = false;
      let unpersistedUnsyncedCount = 0;
      const needsEncryption = sanitizedWindows.some((w) =>
        (w.convOrder || []).some((cid) =>
          (w.conversations?.[cid]?.items || []).some(
            (it) => it && it.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE && !isValidSealedRecord(it.encryptedLocalUrl),
          ),
        ),
      );
      const existingScopeWindows = existing.scopes?.[key]?.windows || [];
      const existingHasEncrypted = existingScopeWindows.some((w) =>
        (w?.convOrder || []).some((cid) =>
          (w?.conversations?.[cid]?.items || []).some(
            (it) => it && it.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE && isValidSealedRecord(it.encryptedLocalUrl),
          ),
        ),
      );

      if (needsEncryption || existingHasEncrypted) {
        if (wrappedDataKey) {
          dataKey = unwrapStoreDataKey(wrappedDataKey, safeStorage, platform);
        }
        if (!dataKey && !wrappedDataKey && needsEncryption) {
          const created = createWrappedStoreDataKey(safeStorage, platform);
          if (created) {
            dataKey = created.key;
            wrappedDataKey = created.wrappedDataKey;
          }
        }
        if (!dataKey && needsEncryption) {
          secureStorageUnavailable = true;
        }
      }

      let diskWindows = [];
      const writtenItemIds = new Set();
      let preservedLockedCount = 0;
      try {
        for (const win of sanitizedWindows) {
          const nextConvOrder = [];
          const nextConversations = {};
          for (const cid of win.convOrder || []) {
            const bucket = win.conversations?.[cid];
            if (!bucket || !Array.isArray(bucket.items)) continue;
            const diskItems = [];
            for (const item of bucket.items) {
              if (!item) continue;
              if (item.storageKind !== STORAGE_KINDS.UNSYNCED_LOCAL_PAGE) {
                if (item.itemId) writtenItemIds.add(item.itemId);
                diskItems.push(item);
                continue;
              }
              if (isValidSealedRecord(item.encryptedLocalUrl)) {
                if (item.itemId) writtenItemIds.add(item.itemId);
                diskItems.push({
                  kind: "cobrowser",
                  storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
                  ownerConversationId: item.ownerConversationId || cid,
                  itemId: item.itemId,
                  encryptedLocalUrl: item.encryptedLocalUrl,
                  isNewtab: false,
                });
                continue;
              }
              if (!dataKey || !item.localUrl) {
                // Fail-closed: NEVER downgrade unsynced URL to plaintext, AND do NOT mark as written
                // so any existing sealed ciphertext for this itemId on disk is preserved verbatim!
                secureStorageUnavailable = true;
                unpersistedUnsyncedCount += 1;
                continue;
              }
              const sealed = seal(
                dataKey,
                Buffer.from(item.localUrl, "utf8"),
                unsyncedUrlAad(key, item.ownerConversationId || cid, item.itemId),
              );
              if (item.itemId) writtenItemIds.add(item.itemId);
              diskItems.push({
                kind: "cobrowser",
                storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
                ownerConversationId: item.ownerConversationId || cid,
                itemId: item.itemId,
                encryptedLocalUrl: sealed,
                isNewtab: false,
              });
            }
            if (diskItems.length === 0) continue;
            nextConvOrder.push(cid);
            const activeMatch =
              diskItems.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || diskItems[0];
            nextConversations[cid] = {
              activeItemRef: buildActiveItemRef(activeMatch),
              items: diskItems,
            };
          }
          if (nextConvOrder.length === 0) continue;
          diskWindows.push({
            ...win,
            convOrder: nextConvOrder,
            lastVisibleConvId: nextConvOrder.includes(win.lastVisibleConvId) ? win.lastVisibleConvId : nextConvOrder[0],
            conversations: nextConversations,
          });
        }

        // Fault-tolerance guard: NEVER indirectly drop an existing locked or corrupt
        // `encryptedLocalUrl` record in `existing.scopes[key]` when saving other windows
        // or switching accounts while safeStorage is unavailable or ciphertext is unreadable!
        const allowedDropSet = allowDropLockedItemIds instanceof Set ? allowDropLockedItemIds : null;
        if (existingHasEncrypted) {
          const bySlot = new Map(diskWindows.map((w) => [w.slotId, w]));
          for (const prevWin of existingScopeWindows) {
            if (!prevWin || !prevWin.conversations) continue;
            for (const cid of prevWin.convOrder || []) {
              const prevBucket = prevWin.conversations[cid];
              if (!prevBucket || !Array.isArray(prevBucket.items)) continue;
              for (const prevItem of prevBucket.items) {
                if (!prevItem || prevItem.storageKind !== STORAGE_KINDS.UNSYNCED_LOCAL_PAGE) continue;
                if (!isValidSealedRecord(prevItem.encryptedLocalUrl)) continue;
                if (writtenItemIds.has(prevItem.itemId)) continue;
                if (allowedDropSet && allowedDropSet.has(prevItem.itemId)) continue;
                // Check whether this existing ciphertext is currently unreadable (safeStorage locked OR corrupt tag).
                let unreadable = !dataKey;
                if (!unreadable) {
                  try {
                    const plain = open(
                      dataKey,
                      prevItem.encryptedLocalUrl,
                      unsyncedUrlAad(key, prevItem.ownerConversationId || cid, prevItem.itemId),
                    ).toString("utf8");
                    if (!sanitizeUnsyncedLocalHttpUrl(plain)) unreadable = true;
                  } catch (_e) {
                    unreadable = true;
                  }
                }
                if (!unreadable) continue;

                // Preserve unreadable ciphertext verbatim!
                preservedLockedCount += 1;
                const preservedItem = {
                  kind: "cobrowser",
                  storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
                  ownerConversationId: prevItem.ownerConversationId || cid,
                  itemId: prevItem.itemId,
                  encryptedLocalUrl: prevItem.encryptedLocalUrl,
                  isNewtab: false,
                };
                let destWin = bySlot.get(prevWin.slotId);
                if (!destWin) {
                  destWin = {
                    slotId: prevWin.slotId,
                    bounds: prevWin.bounds,
                    isMaximized: prevWin.isMaximized === true,
                    ...(prevWin.displayWorkArea ? { displayWorkArea: prevWin.displayWorkArea } : {}),
                    zoomFactor: prevWin.zoomFactor,
                    convOrder: [],
                    lastVisibleConvId: prevWin.lastVisibleConvId || cid,
                    conversations: {},
                  };
                  bySlot.set(destWin.slotId, destWin);
                  diskWindows.push(destWin);
                }
                if (!destWin.convOrder.includes(cid)) {
                  destWin.convOrder.push(cid);
                }
                if (!destWin.conversations[cid]) {
                  destWin.conversations[cid] = {
                    activeItemRef: {
                      kind: "cobrowser",
                      storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
                      itemId: preservedItem.itemId,
                    },
                    items: [preservedItem],
                  };
                } else {
                  destWin.conversations[cid].items.push(preservedItem);
                }
              }
            }
          }
        }
      } finally {
        if (dataKey) dataKey.fill(0);
      }

      // Preserve all other accounts' scopes untouched.
      const nextScopes = {};
      for (const [sKey, sEntry] of Object.entries(existing.scopes || {})) {
        if (sKey === key) continue;
        nextScopes[sKey] = sEntry;
      }
      if (diskWindows.length > 0) {
        nextScopes[key] = {
          updatedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
          windows: diskWindows,
        };
      }

      const payloadObj = {
        version: AUX_STATE_VERSION,
        ...(wrappedDataKey ? { wrappedDataKey } : {}),
        scopes: pruneScopesLru(nextScopes, MAX_SCOPES),
      };
      const payload = JSON.stringify(payloadObj, null, 2);
      if (Buffer.byteLength(payload, "utf8") > MAX_STORE_FILE_BYTES) {
        return { ok: false, reason: "payload_too_large" };
      }

      const dir = path.dirname(filePath);
      const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
      try {
        fs.mkdirSync(dir, { recursive: true });
        writeTextDurable0600(tmpPath, payload);
        renameAtomicWithRetry(tmpPath, filePath);
        try { fs.chmodSync(filePath, STORE_FILE_MODE); } catch (_chmodErr) {}
        if (unpersistedUnsyncedCount > 0) {
          // Other windows & existing encrypted records were preserved, but new unsynced URL(s)
          // could NOT be safely encrypted — surface explicit failure (never silently claim ok!).
          return {
            ok: false,
            partialSaved: true,
            reason: "secure_storage_unavailable",
            error: "OS safeStorage unavailable; unsynced local webpage URL was not written in plaintext",
            secureStorageUnavailable: true,
            unpersistedUnsyncedCount,
            preservedLockedCount,
          };
        }
        return { ok: true, reason: "ok", secureStorageUnavailable, preservedLockedCount };
      } catch (err) {
        // Rename failure leaves `filePath` untouched; move stray tmp to fixed failed sink (zero unlinkSync).
        try { fs.renameSync(tmpPath, `${filePath}.failed.tmp`); } catch (_e) {}
        return {
          ok: false,
          reason: "write_failed",
          error: String(err?.code || err?.message || "write_error"),
          secureStorageUnavailable,
          unpersistedUnsyncedCount,
          preservedLockedCount,
        };
      }
    },
    { timeoutMs: lockTimeoutMs },
  );
}

/**
 * Classify a live runtime item into its explicit storage kind, or `null` if ineligible.
 *
 * Explicitly separates:
 *   - `shared_v2` (server-backed v2 shared tab; `sharedGeneration: 0` if unknown — NEVER forged to 1!)
 *   - `legacy_v1` (server-ACKed v1 window record: `metaSyncedAt > 0`)
 *   - `local_newtab` (ordinary non-private local blank tab created inside an aux window)
 *   - `unsynced_local_page` (ordinary non-private http(s) webpage not yet ACKed by server:
 *     `!sharedTabId && metaSyncedAt <= 0 && !isDefaultBlank && !localOnly`, preventing false
 *     "confirmed closed" deletion while honoring privacy boundaries)
 * Rejects:
 *   - private/incognito, internal management pages, non-cobrowser kinds,
 *     `__global__`, revoked-account tabs, `win-N` legacy sequential IDs,
 *     and explicit `localOnly` non-blank tabs.
 */
function classifyRuntimeItemForPersistence(item, liveSummary) {
  if (!item || typeof item !== "object") return null;
  const kind = cleanStr(item.kind).toLowerCase();
  if (!VALID_ITEM_KINDS.has(kind)) return null;

  const ownerConversationId = cleanStr(liveSummary?.ownerConversationId || item.ownerConversationId);
  if (!ownerConversationId || ownerConversationId === "__global__") return null;

  if (kind === "cocoder") {
    const fileKey = cleanStr(item.itemId, MAX_URL_LENGTH);
    if (!fileKey || isNonFileCocoderKey(fileKey)) return null;
    if (item.meta?.fileKind && item.meta.fileKind !== "file") return null;
    return sanitizePersistedItem({
      kind: "cocoder",
      storageKind: STORAGE_KINDS.COCODER_FILE,
      ownerConversationId,
      itemId: fileKey,
      deviceId: cleanStr(item.meta?.deviceId),
      filePath: cleanStr(item.meta?.path || item.meta?.filePath, MAX_URL_LENGTH),
      title: cleanStr(item.title),
    }, ownerConversationId);
  }

  if (kind === "cowriter") {
    const docId = cleanStr(item.itemId);
    if (!docId || isCowriterDraftId(docId)) return null;
    const docKind = cleanStr(item.meta?.docKind).toLowerCase();
    if (docKind === "webpage") return null;
    return sanitizePersistedItem({
      kind: "cowriter",
      storageKind: STORAGE_KINDS.COWRITER_DOC,
      ownerConversationId,
      itemId: docId,
      docKind,
      title: cleanStr(item.title),
    }, ownerConversationId);
  }

  if (kind === "coplanner") {
    const projectId = cleanStr(item.itemId);
    if (!projectId) return null;
    return sanitizePersistedItem({
      kind: "coplanner",
      storageKind: STORAGE_KINDS.COPLANNER_PROJECT,
      ownerConversationId,
      itemId: projectId,
      title: cleanStr(item.title),
    }, ownerConversationId);
  }

  if (liveSummary?.private === true || liveSummary?.isPrivate === true || liveSummary?.iconScopeRevoked === true) {
    return null;
  }
  const url = cleanStr(liveSummary?.url || item.url, MAX_URL_LENGTH);
  if (/^flops:\/\/(passwords|settings|data|history|permissions)(?:[/?#]|$)/i.test(url)) {
    return null;
  }

  const itemId = normalizeObjectId(liveSummary?.id || item.itemId);
  const sharedTabId = cleanStr(liveSummary?.sharedTabId || item.meta?.sharedTabId);
  const rawGen = Math.floor(Number(liveSummary?.sharedGeneration ?? item.meta?.sharedGeneration) || 0);
  const sharedGeneration = rawGen > 0 ? rawGen : 0; // N2: NEVER forge 1 when generation is unknown!
  const instanceId = cleanStr(liveSummary?.instanceId || item.meta?.instanceId);
  const special = cleanStr(liveSummary?.special || item.meta?.special);
  const localOnly = Boolean(liveSummary?.localOnly || item.meta?.localOnly);
  const metaSyncedAt = Number(liveSummary?.metaSyncedAt ?? item.meta?.metaSyncedAt) || 0;
  const isDefaultBlank = special === "newtab" || isNewtabId(itemId) || isNewtabUrl(url);

  // 1. Server-backed shared_tabs v2
  if (sharedTabId) {
    return sanitizePersistedItem({
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.SHARED_V2,
      ownerConversationId,
      sharedTabId,
      sharedGeneration,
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

  // 3. Explicit localOnly non-blank tabs are never server-backed or persisted.
  if (localOnly) return null;

  if (!itemId || isLegacySequentialWindowId(itemId)) return null;

  // 4. Server-ACKed legacy v1 window (including published server newtab)
  if (metaSyncedAt > 0) {
    return sanitizePersistedItem({
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.LEGACY_V1,
      ownerConversationId,
      itemId,
      isNewtab: isDefaultBlank,
    }, ownerConversationId);
  }

  // 5. B4: Ordinary http(s) webpage not yet ACKed by server (e.g. quit within 800ms debounce,
  //    offline navigation, or in-flight shared popup claim). Classify as `unsynced_local_page`
  //    so it is NEVER misclassified as `legacy_v1` and falsely deleted as "closed on server"!
  if (!isDefaultBlank) {
    return sanitizePersistedItem({
      kind: "cobrowser",
      storageKind: STORAGE_KINDS.UNSYNCED_LOCAL_PAGE,
      ownerConversationId,
      itemId,
      localUrl: url,
      isNewtab: false,
    }, ownerConversationId);
  }

  return null;
}

/**
 * Capture current live auxiliary windows ordered by `zOrder` ascending (bottom-to-top)
 * and merge any unresolved pending windows from offline/transient startup failures so
 * new user actions never wipe unverified historical windows.
 */
function buildScopeSnapshotFromRuntime({
  liveAuxWindows = [],
  unresolvedPendingWindows = [],
  deviceId = "",
} = {}) {
  const sortedLive = [...(Array.isArray(liveAuxWindows) ? liveAuxWindows : [])]
    .sort((a, b) => (Number(a?.zOrder) || 0) - (Number(b?.zOrder) || 0));

  const out = [];
  const usedSlots = new Set();
  const claimedKeys = new Set();

  function hasAnyClaimedKey(item) {
    for (const k of itemAllMatchKeys(item, deviceId)) {
      if (claimedKeys.has(k)) return true;
    }
    return false;
  }

  function claimItemKeys(item) {
    for (const k of itemAllMatchKeys(item, deviceId)) {
      claimedKeys.add(k);
    }
  }

  for (const entry of sortedLive) {
    if (!entry || !entry.bounds) continue;
    const convOrder = [];
    const conversations = {};
    const rawConvs = Array.isArray(entry.convOrder) ? entry.convOrder : [];

    for (const rawCid of rawConvs) {
      if (convOrder.length >= MAX_CONVS_PER_WINDOW) break;
      const cid = cleanStr(rawCid);
      if (!cid || cid === "__global__") continue;
      const rawItems = Array.isArray(entry.itemsByConv?.[cid]) ? entry.itemsByConv[cid] : [];
      const persistedItems = [];
      for (const pair of rawItems) {
        if (persistedItems.length >= MAX_ITEMS_PER_CONVERSATION) break;
        const classified = classifyRuntimeItemForPersistence(pair?.item || pair, pair?.liveSummary || null);
        if (!classified) continue;
        if (hasAnyClaimedKey(classified)) continue;
        claimItemKeys(classified);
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
        activeItemRef: buildActiveItemRef(activePersisted),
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

  // Merge unresolved pending windows without clobbering them or duplicating already-live items.
  for (const rawPending of Array.isArray(unresolvedPendingWindows) ? unresolvedPendingWindows : []) {
    const clean = sanitizePersistedWindow(rawPending, out.length);
    if (!clean) continue;
    const filteredConvOrder = [];
    const filteredConvs = {};
    for (const cid of clean.convOrder) {
      const bucket = clean.conversations[cid];
      const remaining = (bucket?.items || []).filter((it) => !hasAnyClaimedKey(it));
      if (remaining.length === 0) continue;
      for (const it of remaining) claimItemKeys(it);
      filteredConvOrder.push(cid);
      const activeMatch = remaining.find((it) => itemMatchesRef(it, bucket.activeItemRef)) || remaining[0];
      filteredConvs[cid] = {
        activeItemRef: buildActiveItemRef(activeMatch),
        items: remaining,
      };
    }
    if (filteredConvOrder.length === 0) continue;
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
 * Key server invariants (verified against `server.py` + `cobrowser_store.py`):
 *  - `GET /api/conversations/{cid}/meta`:
 *      * 200 -> `meta.status === "alive"`
 *      * 404 with JSON `detail === "Conversation not found"` -> `meta.status === "deleted"`
 *      * Anything else -> `meta.status === "unknown"` (`UNKNOWN_RETRYABLE`)
 *  - N5 fail-closed empty-list safety:
 *      * Unpatched `list_shared_tabs` / `list_conversation_windows` swallow Redis errors into
 *        HTTP 200 `[]`. Therefore an ABSENT row is treated as `CONFIRMED_CLOSED` ONLY when the
 *        endpoint explicitly attests `authoritative === true` (strict Redis error propagation).
 *      * When `authoritative !== true`:
 *          - Present row with matching generation & local instance -> `CONFIRMED_ALIVE`
 *          - Present row with stale generation or missing local instance -> `CONFIRMED_CLOSED`
 *            (the row itself was read from Redis!)
 *          - Absent row (including `[]`) -> `UNKNOWN_RETRYABLE` (`unverified_absence_non_authoritative_server`)
 *            so persisted records are NEVER deleted on an unverified empty response!
 *  - B4:
 *      * `local_newtab` checks `consumedNewtabIds` before restoring!
 *      * `unsynced_local_page` checks if it upgraded on server; otherwise restores honestly
 *        as a local ordinary webpage (never falsely closed for lacking a server record!).
 *  - N2:
 *      * `sharedGeneration === 0` (unknown) does NOT trigger false stale-generation eviction.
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
  if (!item || !VALID_ITEM_KINDS.has(item.kind) || !did) {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "missing_context" };
  }
  if (!convCheck || typeof convCheck !== "object") {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "conv_check_missing" };
  }

  // Standalone FlowTask project window (`ownerConversationId === "__flowtask__"`)
  if (item.kind === "coplanner" && item.ownerConversationId === STANDALONE_FLOWTASK_CONV_ID) {
    const projCheck = convCheck.flowtaskProjects;
    if (!projCheck || projCheck.status !== "ok" || !Array.isArray(projCheck.rows)) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: projCheck?.reason || "flowtask_projects_unknown" };
    }
    const found = projCheck.rows.find((p) => p && cleanStr(p.id) === cleanStr(item.itemId));
    if (!found) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "flowtask_project_deleted" };
    }
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "flowtask_project_alive",
      resolvedItem: {
        ...item,
        title: cleanStr(found.name) || item.title || item.itemId,
      },
    };
  }

  // Step 1: Authoritative conversation check first.
  const metaStatus = convCheck.meta?.status || "unknown";
  if (metaStatus === "deleted") {
    return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "conversation_deleted" };
  }
  if (metaStatus !== "alive") {
    return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: convCheck.meta?.reason || "meta_unknown" };
  }

  // Non-CoBrowser collaborative editor tabs verified against live conversation + authoritative cowriter_layout.
  // Supports BOTH modern bucketed format (no `layout_mode`, sub-buckets `cocoder`/`cowriter`/`coplanner`)
  // AND legacy single-slot format (`layout_mode: "cowriter" | "cocoder" | "coplanner" | "default"` with
  // top-level `doc_ids` / `project_ids` / `open_files`).
  // Strictly distinguishes:
  //   1. Missing `cowriter_layout` key on /meta (unknown / legacy server) -> UNKNOWN_RETRYABLE (never prune!)
  //   2. Authoritative `cowriter_layout` present (including `{}` / `null` / `default` / popped sub-bucket)
  //      -> CONFIRMED_CLOSED if item/bucket is absent (never resurrect!)
  //   3. Explicitly present in layout (+ FlowTask project existence check for coplanner) -> CONFIRMED_ALIVE.
  const hasAuthoritativeLayout =
    convCheck.meta?.hasCowriterLayout === true ||
    (convCheck.meta?.cowriterLayout != null && typeof convCheck.meta.cowriterLayout === "object");

  if (item.storageKind === STORAGE_KINDS.COCODER_FILE) {
    if (!hasAuthoritativeLayout) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "cowriter_layout_missing_from_meta" };
    }
    const layout = convCheck.meta?.cowriterLayout;
    if (!layout || typeof layout !== "object") {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_layout_cleared" };
    }
    const legacyMode = cleanStr(layout.layout_mode);
    if (legacyMode) {
      if (legacyMode !== "cocoder") {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_legacy_mode_closed" };
      }
      if (Array.isArray(layout.project_ids) && layout.project_ids.length === 0) {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_roots_removed_in_layout" };
      }
      const openFiles = Array.isArray(layout.open_files) ? layout.open_files : [];
      if (!openFiles.includes(item.itemId)) {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_file_closed_in_layout" };
      }
      return {
        verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
        reason: "cocoder_file_alive",
        resolvedItem: { ...item },
      };
    }
    const cc = layout.cocoder && typeof layout.cocoder === "object" ? layout.cocoder : null;
    if (!cc) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_bucket_closed_in_layout" };
    }
    if (Array.isArray(cc.project_ids) && cc.project_ids.length === 0) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_roots_removed_in_layout" };
    }
    const openFiles = Array.isArray(cc.open_files) ? cc.open_files : [];
    if (!openFiles.includes(item.itemId)) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cocoder_file_closed_in_layout" };
    }
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "cocoder_file_alive",
      resolvedItem: { ...item },
    };
  }

  if (item.storageKind === STORAGE_KINDS.COWRITER_DOC) {
    if (!hasAuthoritativeLayout) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "cowriter_layout_missing_from_meta" };
    }
    const layout = convCheck.meta?.cowriterLayout;
    const legacyMode = layout && typeof layout === "object" ? cleanStr(layout.layout_mode) : "";
    const docIds = legacyMode
      ? (legacyMode === "cowriter" && Array.isArray(layout.doc_ids) ? layout.doc_ids : [])
      : (layout && typeof layout === "object" && Array.isArray(layout.cowriter?.doc_ids)
          ? layout.cowriter.doc_ids
          : []);
    if (!docIds.includes(item.itemId)) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "cowriter_doc_closed_in_layout" };
    }
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "cowriter_doc_alive",
      resolvedItem: { ...item },
    };
  }

  if (item.storageKind === STORAGE_KINDS.COPLANNER_PROJECT) {
    if (!hasAuthoritativeLayout) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "cowriter_layout_missing_from_meta" };
    }
    const layout = convCheck.meta?.cowriterLayout;
    const legacyMode = layout && typeof layout === "object" ? cleanStr(layout.layout_mode) : "";
    const projectIds = legacyMode
      ? (legacyMode === "coplanner" && Array.isArray(layout.project_ids)
          ? layout.project_ids.map((x) => cleanStr(x))
          : [])
      : (layout && typeof layout === "object" && Array.isArray(layout.coplanner?.project_ids)
          ? layout.coplanner.project_ids.map((x) => cleanStr(x))
          : []);
    if (!projectIds.includes(cleanStr(item.itemId))) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "coplanner_project_closed_in_layout" };
    }
    const ftCheck = convCheck.flowtaskProjects;
    if (ftCheck) {
      if (ftCheck.status !== "ok" || !Array.isArray(ftCheck.rows)) {
        return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: ftCheck.reason || "flowtask_projects_unknown" };
      }
      const found = ftCheck.rows.find((p) => p && cleanStr(p.id) === cleanStr(item.itemId));
      if (!found) {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "flowtask_project_deleted" };
      }
      return {
        verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
        reason: "coplanner_project_alive",
        resolvedItem: {
          ...item,
          title: cleanStr(found.name) || item.title || item.itemId,
        },
      };
    }
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "coplanner_project_alive",
      resolvedItem: { ...item },
    };
  }

  const gid = item.itemId ? formatGlobalWindowId(item.itemId, did) : "";
  const isConsumedNewtab = Boolean(
    item.itemId &&
      isNewtabId(item.itemId) &&
      consumedNewtabIds instanceof Set &&
      (consumedNewtabIds.has(item.itemId) || (gid && consumedNewtabIds.has(gid))),
  );

  // Step 2: Pure local blank tab (`local_newtab`) — separate judgment from synced tabs,
  //         WITH B4 consumedNewtabIds check so consumed default pages NEVER resurrect!
  if (item.storageKind === STORAGE_KINDS.LOCAL_NEWTAB) {
    if (isConsumedNewtab) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "local_newtab_consumed" };
    }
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

  // Step 3: Unsynced ordinary webpage (`unsynced_local_page`) — B4 + R-B3!
  // R-B3 STRICT GATE: When authoritative server state is UNKNOWN (e.g. old server 404,
  // 503, timeout, offline, or non-authoritative 200), NEVER resurrect prematurely!
  // Retain as `UNKNOWN_RETRYABLE` until server authority is verified (`authoritative === true`).
  if (item.storageKind === STORAGE_KINDS.UNSYNCED_LOCAL_PAGE) {
    if (
      sharedCheck.status !== "ok" ||
      sharedCheck.authoritative !== true ||
      !Array.isArray(sharedCheck.rows) ||
      windowsCheck.status !== "ok" ||
      windowsCheck.authoritative !== true ||
      !Array.isArray(windowsCheck.rows)
    ) {
      return {
        verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE,
        reason: sharedCheck.reason || windowsCheck.reason || "unsynced_authority_unknown",
      };
    }

    const migratedTabId = deriveMigratedLegacySharedTabId(item.itemId, did);
    // Check optional server-supplied tombstones (if backend reports closed IDs) or local close cache.
    const closedSharedSet = convCheck.closedSharedTabIds instanceof Set ? convCheck.closedSharedTabIds : null;
    const closedWinSet = convCheck.closedWindowIds instanceof Set ? convCheck.closedWindowIds : null;
    if (
      (migratedTabId && closedSharedSet && closedSharedSet.has(migratedTabId)) ||
      (closedWinSet && (closedWinSet.has(item.itemId) || (gid && closedWinSet.has(gid)))) ||
      (migratedTabId && locallyClosedSharedTabs instanceof Map && locallyClosedSharedTabs.has(migratedTabId))
    ) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "unsynced_page_closed_after_sync" };
    }

    const matchedShared = sharedCheck.rows.find((r) => {
      if (!r || typeof r !== "object") return false;
      if (migratedTabId && cleanStr(r.shared_tab_id) === migratedTabId) return true;
      const insts = Array.isArray(r.instances) ? r.instances : [];
      return insts.some((inst) => inst && cleanStr(inst.device_id) === did && normalizeObjectId(inst.instance_id) === item.itemId);
    });
    if (matchedShared) {
      // Delegates to SHARED_V2 evaluation (which ALSO rejects if this device's instance was closed!).
      return evaluatePersistedItemAuthority(
        {
          kind: "cobrowser",
          storageKind: STORAGE_KINDS.SHARED_V2,
          ownerConversationId: item.ownerConversationId,
          sharedTabId: cleanStr(matchedShared.shared_tab_id),
          sharedGeneration: Math.floor(Number(matchedShared.generation) || 0),
          itemId: item.itemId,
          isNewtab: isNewtabUrl(matchedShared.canonical_url),
        },
        { deviceId: did, convCheck, consumedNewtabIds, locallyClosedSharedTabs },
      );
    }

    const matchedWin = windowsCheck.rows.find(
      (r) => r && normalizeObjectId(r.window_id) === item.itemId && cleanStr(r.executor_id) === did,
    );
    if (matchedWin) {
      const recUrl = cleanStr(matchedWin.url, MAX_URL_LENGTH) || item.localUrl;
      return {
        verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
        reason: "unsynced_upgraded_to_legacy_v1",
        resolvedItem: {
          kind: "cobrowser",
          storageKind: STORAGE_KINDS.LEGACY_V1,
          ownerConversationId: cleanStr(matchedWin.owner_conversation_id || item.ownerConversationId),
          itemId: item.itemId,
          windowId: cleanStr(matchedWin.window_id || gid),
          url: recUrl,
          title: cleanStr(matchedWin.title),
          isNewtab: matchedWin.special === "newtab" || isNewtabUrl(recUrl),
        },
      };
    }

    if (!item.localUrl) {
      return {
        verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE,
        reason: cleanStr(item.decryptStatus) || "unsynced_local_url_locked",
      };
    }
    return {
      verdict: ITEM_VERDICT.CONFIRMED_ALIVE,
      reason: "unsynced_local_page_alive",
      resolvedItem: {
        ...item,
        url: item.localUrl,
        title: "",
        isNewtab: false,
      },
    };
  }

  // Step 4: Synced shared_tabs v2
  if (item.storageKind === STORAGE_KINDS.SHARED_V2) {
    if (sharedCheck.status !== "ok" || !Array.isArray(sharedCheck.rows)) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: sharedCheck.reason || "shared_tabs_unknown" };
    }
    const row = sharedCheck.rows.find((r) => r && cleanStr(r.shared_tab_id) === item.sharedTabId);
    if (!row) {
      // N5 fail-closed: only treat absence as CONFIRMED_CLOSED when server explicitly attests
      // strict Redis error propagation (`authoritative === true`)!
      if (sharedCheck.authoritative !== true) {
        return {
          verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE,
          reason: "unverified_absence_non_authoritative_server",
        };
      }
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_deleted" };
    }
    const rowConvId = cleanStr(row.conversation_id);
    if (rowConvId && rowConvId !== item.ownerConversationId) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: "shared_tab_conversation_mismatch" };
    }
    const serverGen = Math.floor(Number(row.generation) || 0);
    // N2: Only reject on generation mismatch when saved generation was actually known (> 0).
    if (item.sharedGeneration > 0 && serverGen > 0 && serverGen !== item.sharedGeneration) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_stale_generation" };
    }
    const canonicalUrl = cleanStr(row.canonical_url, MAX_URL_LENGTH);
    const canonicalRevision = Math.floor(Number(row.canonical_revision) || 0);
    const title = cleanStr(row.title);
    const isSharedNewtab = isNewtabUrl(canonicalUrl);

    if (locallyClosedSharedTabs instanceof Map) {
      const closedGen = Math.floor(Number(locallyClosedSharedTabs.get(item.sharedTabId)) || 0);
      const effectiveGen = serverGen || item.sharedGeneration;
      if (closedGen > 0 && effectiveGen > 0 && closedGen === effectiveGen) {
        return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "shared_tab_locally_closed" };
      }
    }

    const instances = Array.isArray(row.instances) ? row.instances : [];
    const localInst = instances.find((inst) => inst && cleanStr(inst.device_id) === did) || null;

    if (!isSharedNewtab) {
      if (!localInst) {
        // Row was read from Redis and explicitly lacks this device's instance -> closed via /instances/close!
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

  // Step 5: Synced legacy v1 window (with deterministic v1 -> v2 migration upgrade check)
  if (item.storageKind === STORAGE_KINDS.LEGACY_V1) {
    const migratedTabId = deriveMigratedLegacySharedTabId(item.itemId, did);
    if (migratedTabId && sharedCheck.status === "ok" && Array.isArray(sharedCheck.rows)) {
      const migratedRow = sharedCheck.rows.find((r) => r && cleanStr(r.shared_tab_id) === migratedTabId);
      if (migratedRow) {
        return evaluatePersistedItemAuthority(
          {
            kind: "cobrowser",
            storageKind: STORAGE_KINDS.SHARED_V2,
            ownerConversationId: item.ownerConversationId,
            sharedTabId: migratedTabId,
            sharedGeneration: Math.floor(Number(migratedRow.generation) || 0),
            itemId: item.itemId,
            isNewtab: isNewtabUrl(migratedRow.canonical_url),
          },
          { deviceId: did, convCheck, consumedNewtabIds, locallyClosedSharedTabs },
        );
      }
    }

    if (windowsCheck.status !== "ok" || !Array.isArray(windowsCheck.rows)) {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: windowsCheck.reason || "windows_unknown" };
    }
    if (migratedTabId && sharedCheck.status !== "ok") {
      return { verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE, reason: sharedCheck.reason || "shared_tabs_unknown_for_v1" };
    }

    if (isConsumedNewtab) {
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "legacy_newtab_consumed" };
    }

    const rec = windowsCheck.rows.find((r) => {
      if (!r || typeof r !== "object") return false;
      if (normalizeObjectId(r.window_id) !== item.itemId) return false;
      return r.special === "newtab" || cleanStr(r.executor_id) === did;
    });
    if (!rec) {
      // N5 fail-closed: only declare legacy v1 tab CONFIRMED_CLOSED when BOTH windows & shared_tabs
      // endpoints explicitly attest strict Redis error propagation (`authoritative === true`)!
      if (windowsCheck.authoritative !== true || (migratedTabId && sharedCheck.authoritative !== true)) {
        return {
          verdict: ITEM_VERDICT.UNKNOWN_RETRYABLE,
          reason: "unverified_absence_non_authoritative_server",
        };
      }
      return { verdict: ITEM_VERDICT.CONFIRMED_CLOSED, reason: "legacy_v1_deleted" };
    }
    const recUrl = cleanStr(rec.url, MAX_URL_LENGTH) || (rec.special === "newtab" ? HOME_URL : "");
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
 *  - B3: Deduplicates items BOTH across windows AND against `alreadyLiveItemKeys`
 *    (so delayed retries NEVER duplicate or steal tabs already hosted in live windows!).
 *  - N3: Conversation-atomic deferral — if ANY item inside a `(window, conv)` bucket is
 *    `UNKNOWN_RETRYABLE`, defers that whole conversation bucket atomically (preserving exact
 *    tab order & active selection!) instead of splitting `[shared_v2, local_newtab]`.
 *  - N5: Non-authoritative empty responses yield `UNKNOWN_RETRYABLE` and increment
 *    `summary.unverifiedAbsenceCount` so callers never falsely claim full-close confirmation.
 */
function reconcilePersistedAuxWindows({
  persistedWindows = [],
  deviceId = "",
  convChecksById = {},
  consumedNewtabIds = null,
  locallyClosedSharedTabs = null,
  alreadyLiveItemKeys = null,
} = {}) {
  const windowsToRestore = [];
  const pendingWindows = [];
  const nextPersistedWindows = [];
  const prunedWindowSlotIds = [];
  const confirmedClosedItemIds = [];
  let closedItemCount = 0;
  let unknownItemCount = 0;
  let unverifiedAbsenceCount = 0;
  let deduplicatedItemCount = 0;
  let aliveItemCount = 0;

  const claimedKeys = new Set(alreadyLiveItemKeys instanceof Set ? alreadyLiveItemKeys : (Array.isArray(alreadyLiveItemKeys) ? alreadyLiveItemKeys : []));
  const crossWindowSanitizeSeen = new Set();

  function isAlreadyClaimed(item) {
    for (const k of itemAllMatchKeys(item, deviceId)) {
      if (claimedKeys.has(k)) return true;
    }
    return false;
  }

  function markClaimed(item) {
    for (const k of itemAllMatchKeys(item, deviceId)) {
      claimedKeys.add(k);
    }
  }

  for (const rawWin of Array.isArray(persistedWindows) ? persistedWindows : []) {
    const win = sanitizePersistedWindow(rawWin, 0, crossWindowSanitizeSeen);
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

      const evalList = [];
      let convHasUnknown = false;
      for (let idx = 0; idx < origItems.length; idx += 1) {
        const it = origItems[idx];
        // B3: If item is ALREADY live in runtime or claimed by an earlier window, skip it!
        if (isAlreadyClaimed(it)) {
          deduplicatedItemCount += 1;
          continue;
        }
        const evalRes = evaluatePersistedItemAuthority(it, {
          deviceId,
          convCheck,
          consumedNewtabIds,
          locallyClosedSharedTabs,
        });
        if (evalRes.verdict === ITEM_VERDICT.CONFIRMED_ALIVE && evalRes.resolvedItem) {
          if (isAlreadyClaimed(evalRes.resolvedItem)) {
            deduplicatedItemCount += 1;
            continue;
          }
        }
        if (evalRes.verdict === ITEM_VERDICT.UNKNOWN_RETRYABLE) {
          convHasUnknown = true;
          if (evalRes.reason === "unverified_absence_non_authoritative_server") {
            unverifiedAbsenceCount += 1;
          }
        }
        evalList.push({ origIdx: idx, rawItem: it, evalRes });
      }

      if (convHasUnknown) {
        // N3: Conversation-atomic deferral! Keep all non-closed items in exact original order
        // (dropping only items that were authoritatively CONFIRMED_CLOSED) so mixed buckets like
        // [shared_v2, local_newtab] never scramble order or active focus while waiting on 503!
        const deferredItems = [];
        for (const entry of evalList) {
          if (entry.evalRes.verdict === ITEM_VERDICT.CONFIRMED_CLOSED) {
            closedItemCount += 1;
            if (entry.rawItem?.itemId) confirmedClosedItemIds.push(entry.rawItem.itemId);
            continue;
          }
          unknownItemCount += 1;
          const keepItem =
            entry.evalRes.verdict === ITEM_VERDICT.CONFIRMED_ALIVE && entry.evalRes.resolvedItem
              ? (sanitizePersistedItem(entry.evalRes.resolvedItem, cid) || entry.rawItem)
              : entry.rawItem;
          deferredItems.push({ origIdx: entry.origIdx, item: keepItem });
          markClaimed(keepItem);
        }
        if (deferredItems.length > 0) {
          let chosenDeferred = deferredItems[0].item;
          if (origActiveIdx >= 0) {
            const exact = deferredItems.find((e) => e.origIdx === origActiveIdx);
            if (exact) {
              chosenDeferred = exact.item;
            } else {
              let leftNeighbor = null;
              for (const e of deferredItems) {
                if (e.origIdx < origActiveIdx) leftNeighbor = e.item;
              }
              chosenDeferred = leftNeighbor || deferredItems[0].item;
            }
          }
          const activeRef = buildActiveItemRef(chosenDeferred);
          const itemsArr = deferredItems.map((e) => e.item);
          pendingConvOrder.push(cid);
          pendingConvs[cid] = { activeItemRef: activeRef, items: itemsArr };
          persistedConvOrder.push(cid);
          persistedConvs[cid] = { activeItemRef: activeRef, items: itemsArr };
        }
        continue;
      }

      // All items in this conversation settled definitively (CONFIRMED_ALIVE or CONFIRMED_CLOSED).
      const aliveIndexed = [];
      const persistedRemaining = [];
      for (const entry of evalList) {
        if (entry.evalRes.verdict === ITEM_VERDICT.CONFIRMED_ALIVE && entry.evalRes.resolvedItem) {
          aliveItemCount += 1;
          aliveIndexed.push({ origIdx: entry.origIdx, item: entry.evalRes.resolvedItem });
          const cleanPersisted = sanitizePersistedItem(entry.evalRes.resolvedItem, cid) || entry.rawItem;
          persistedRemaining.push(cleanPersisted);
          markClaimed(entry.rawItem);
          markClaimed(entry.evalRes.resolvedItem);
        } else if (entry.evalRes.verdict === ITEM_VERDICT.CONFIRMED_CLOSED) {
          closedItemCount += 1;
          if (entry.rawItem?.itemId) confirmedClosedItemIds.push(entry.rawItem.itemId);
        }
      }

      if (aliveIndexed.length > 0) {
        restoreConvOrder.push(cid);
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
        const activeRef = buildActiveItemRef(chosenAlive);
        restoreConvs[cid] = {
          activeItemRef: activeRef,
          items: aliveIndexed.map((e) => e.item),
        };
        persistedConvOrder.push(cid);
        persistedConvs[cid] = {
          activeItemRef: activeRef,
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
    confirmedClosedItemIds,
    summary: {
      aliveItemCount,
      closedItemCount,
      unknownItemCount,
      unverifiedAbsenceCount,
      deduplicatedItemCount,
    },
  };
}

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
  MAX_WINDOWS_PER_SCOPE,
  MAX_CONVS_PER_WINDOW,
  MAX_ITEMS_PER_CONVERSATION,
  MAX_STORE_FILE_BYTES,
  STORE_FILE_MODE,
  DEFAULT_AUX_WIDTH,
  DEFAULT_AUX_HEIGHT,
  MIN_AUX_WIDTH,
  MIN_AUX_HEIGHT,
  HOME_URL,
  STANDALONE_FLOWTASK_CONV_ID,
  STORAGE_KINDS,
  ITEM_VERDICT,
  isNewtabUrl,
  isNewtabId,
  isLegacySequentialWindowId,
  normalizeObjectId,
  formatGlobalWindowId,
  deriveMigratedLegacySharedTabId,
  buildAuxScopeKey,
  sanitizeUnsyncedLocalHttpUrl,
  itemIdentityKey,
  itemAllMatchKeys,
  itemMatchesRef,
  sanitizePersistedItem,
  sanitizePersistedWindow,
  parseAuxWorkspaceStore,
  readAuxWorkspaceStore,
  readAuxScopeWindows,
  readAuxScopeWindowsDetailed,
  rehydrateEncryptedScopeWindows,
  writeAuxScopeWindows,
  withStoreFileLock,
  isSafeStorageUsable,
  classifyRuntimeItemForPersistence,
  buildScopeSnapshotFromRuntime,
  evaluatePersistedItemAuthority,
  reconcilePersistedAuxWindows,
  resolveAuxWindowCreationGeometry,
  attachAuxWindowGeometryTracker,
  isWaylandSession,
  sanitizeRect,
  rectsEqual,
  clampBoundsToWorkArea,
  centerBoundsInWorkArea,
  computeDisplayChangeAdjustment,
};
