/**
 * Cross-window state handoff & unsaved/editing protection helpers for
 * CoCoder code files, FlowDoc documents, and FlowTask projects.
 *
 * Architecture note:
 * Unlike CoBrowser (native WebContentsView live reparenting), CoCoder / FlowDoc /
 * FlowTask live inside each BrowserWindow's React renderer and perform guarded
 * IN-MEMORY snapshot handoff + target-window reconstruction (never persisted to
 * disk, cleared immediately upon consumption or logout).
 */

import { EditorView } from "@codemirror/view";
import { base64ToBytes, wrapKConvForWire } from "../flops-chat-ui/crypto/index.js";
import {
  exportDocSessionUpdate,
  inspectDocSessionSyncState,
  seedDocSessionUpdate,
} from "../flowdoc/cowriterDocSession.js";

const MAIN_HANDOFF_CLEAN_TTL_MS = 5 * 60 * 1000;
const pendingMainReclaimHandoffs = new Map(); // itemKey -> { handoff, storedAt, persistent }
const mainReclaimListeners = new Set();

function isDirtyOrUnsyncedHandoff(handoff) {
  if (!handoff || typeof handoff !== "object") return false;
  if (handoff.kind === "cocoder" && handoff.dirty && typeof handoff.content === "string") return true;
  if (
    handoff.kind === "cowriter" &&
    ((Array.isArray(handoff.pendingQueueBase64) && handoff.pendingQueueBase64.length > 0) ||
      Number(handoff.pendingQueueCount || 0) > 0)
  ) {
    return true;
  }
  return false;
}

// Pure in-memory clean content digest & sticky dirty tracking per CoCoder fileKey.
// Never written to disk; cleared on logout.
const cocoderCleanBaselineDigests = new Map(); // fileKey -> digest string
const cocoderStickyDirtyKeys = new Set(); // fileKey -> true when observed dirty (survives offline SaveIndicator masking)

export function computeTextDigest(text) {
  const s = typeof text === "string" ? text : String(text ?? "");
  // Dual independent 32-bit FNV-1a hashes + length -> deterministic synchronous collision-resistant digest.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${s.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function recordCocoderCleanBaseline(fileKey, text) {
  const k = String(fileKey || "").trim();
  if (!k || typeof text !== "string") return "";
  const digest = computeTextDigest(text);
  cocoderCleanBaselineDigests.set(k, digest);
  return digest;
}

export function getCocoderCleanBaselineDigest(fileKey) {
  const k = String(fileKey || "").trim();
  return k ? cocoderCleanBaselineDigests.get(k) || "" : "";
}

export function clearCocoderCleanBaselines() {
  cocoderCleanBaselineDigests.clear();
  cocoderStickyDirtyKeys.clear();
}

export function makeAuxItemKey(kind, itemId, ownerConversationId = "") {
  const k = String(kind || "").trim().toLowerCase();
  const id = String(itemId || "").trim();
  const owner = String(ownerConversationId || "").trim();
  if (!k || !id) return "";
  if (k === "cobrowser") return `cobrowser:${id}`;
  if (owner) {
    const prefix = `${owner}::`;
    return id.startsWith(prefix) ? `${k}:${id}` : `${k}:${prefix}${id}`;
  }
  return `${k}:${id}`;
}

export function stashMainReclaimHandoff(itemKey, handoff) {
  const key = String(itemKey || "").trim();
  if (!key || !handoff || typeof handoff !== "object") return;
  pendingMainReclaimHandoffs.set(key, {
    handoff,
    storedAt: Date.now(),
    persistent: isDirtyOrUnsyncedHandoff(handoff),
  });
  for (const fn of mainReclaimListeners) {
    try { fn(key, handoff); } catch (_e) {}
  }
}

export function peekMainReclaimHandoff(itemKey) {
  const key = String(itemKey || "").trim();
  const entry = pendingMainReclaimHandoffs.get(key);
  if (!entry) return null;
  // Never expire unsaved CoCoder drafts or unsynced FlowDoc queues while logged in!
  if (!entry.persistent && Date.now() - entry.storedAt > MAIN_HANDOFF_CLEAN_TTL_MS) {
    pendingMainReclaimHandoffs.delete(key);
    return null;
  }
  return entry.handoff;
}

export function consumeMainReclaimHandoff(itemKey) {
  const key = String(itemKey || "").trim();
  const val = peekMainReclaimHandoff(key);
  if (val) pendingMainReclaimHandoffs.delete(key);
  return val;
}

export function subscribeMainReclaimHandoff(cb) {
  if (typeof cb !== "function") return () => {};
  mainReclaimListeners.add(cb);
  return () => mainReclaimListeners.delete(cb);
}

// Module-level transport pubkey cache for FlowDoc K_conv RSA-OAEP wrapping (cleared on logout/account switch).
let auxTransportPubkeyCache = { base: "", pem: "" };

export function clearAuxTransportPubkeyCache() {
  auxTransportPubkeyCache = { base: "", pem: "" };
}

/**
 * Shared production K_conv wire-wrapping helper matching main window's exact crypto contract:
 *  - calls `getConversationKConv({ conversation_id: convId })` (strict snake_case parameter)
 *  - verifies `k_conv_b64` string and conversation_id match
 *  - fetches `${serverBaseUrl}/api/transport/pubkey` and wraps raw key bytes via RSA-OAEP `wrapKConvForWire`
 *  - zeroes raw key bytes in `finally`
 *  - returns `null` on ANY failure (NEVER returns raw `k_conv_b64` or error response objects!).
 */
export function createAuxKConvWireGetter({
  conversationId,
  serverBaseUrl,
  getConversationKConv,
  getAuthHeaders,
  fetchFn = typeof fetch === "function" ? fetch : null,
} = {}) {
  const convId = String(conversationId || "").trim();
  const base = String(serverBaseUrl || "").trim().replace(/\/+$/, "");
  return async () => {
    if (!convId || !base || typeof getConversationKConv !== "function" || typeof fetchFn !== "function") {
      return null;
    }
    let keyBytes = null;
    try {
      const kconvRes = await getConversationKConv({ conversation_id: convId });
      const b64 = typeof kconvRes?.k_conv_b64 === "string" ? kconvRes.k_conv_b64.trim() : "";
      if (!b64 || (kconvRes?.conversation_id && String(kconvRes.conversation_id) !== convId)) {
        return null;
      }
      let pem = auxTransportPubkeyCache.base === base ? auxTransportPubkeyCache.pem : "";
      if (!pem) {
        const headers = typeof getAuthHeaders === "function" ? getAuthHeaders() : {};
        const res = await fetchFn(`${base}/api/transport/pubkey`, { headers, cache: "no-store" });
        if (!res || !res.ok) return null;
        const data = await res.json();
        pem = String(data?.pubkey_pem || "").trim();
        if (!pem) return null;
        auxTransportPubkeyCache = { base, pem };
      }
      keyBytes = base64ToBytes(b64);
      if (!keyBytes || keyBytes.length === 0) return null;
      return wrapKConvForWire(keyBytes, pem);
    } catch (_e) {
      return null;
    } finally {
      try { keyBytes?.fill(0); } catch (_e) {}
    }
  };
}

export function clearMainReclaimHandoffs() {
  pendingMainReclaimHandoffs.clear();
  cocoderCleanBaselineDigests.clear();
  cocoderStickyDirtyKeys.clear();
  clearAuxTransportPubkeyCache();
}

let lastMonotonicStatusTs = 0;

export function nextCocoderStatusTimestamp() {
  const now = Date.now();
  lastMonotonicStatusTs = now > lastMonotonicStatusTs ? now : lastMonotonicStatusTs + 1;
  return lastMonotonicStatusTs;
}

export function normalizeCocoderDeviceId(entry) {
  if (typeof entry === "string") return entry.trim();
  if (!entry || typeof entry !== "object") return "";
  return String(entry.deviceId || entry.device_id || entry.id || "").trim();
}

/**
 * Build an authoritative account-global CoCoder executor device status snapshot strictly from
 * the full `/api/local_executor/devices` response (`cocoderDevices`) and `devicesLoaded`.
 *
 * NEVER derives from conversation-local `cocoderOfflineDeviceIds`:
 * - `loaded: false` -> Unknown (do NOT falsely lock).
 * - `loaded: true`  -> Authoritative full list:
 *     - `onlineDeviceIds`: devices present with `online !== false`
 *     - `offlineDeviceIds`: devices explicitly present with `online === false`
 *     - Any device absent/disappeared from a loaded full list is NOT in `onlineDeviceIds`
 *       and therefore resolves to OFFLINE via `resolveCocoderDeviceOffline`.
 */
export function buildCocoderDeviceStatusSnapshot({
  cocoderDevices = [],
  devicesLoaded = false,
  updatedAt = 0,
} = {}) {
  if (!devicesLoaded) {
    return {
      loaded: false,
      onlineDeviceIds: [],
      offlineDeviceIds: [],
      updatedAt: 0,
      sig: "",
    };
  }
  const onlineSet = new Set();
  const offlineSet = new Set();
  for (const d of cocoderDevices || []) {
    const id = normalizeCocoderDeviceId(d);
    if (!id) continue;
    if (d && d.online === false) {
      if (!onlineSet.has(id)) offlineSet.add(id);
    } else {
      onlineSet.add(id);
      offlineSet.delete(id);
    }
  }
  const onlineDeviceIds = Array.from(onlineSet).sort();
  const offlineDeviceIds = Array.from(offlineSet).sort();
  const ts =
    Number.isFinite(Number(updatedAt)) && Number(updatedAt) > 0
      ? Math.floor(Number(updatedAt))
      : nextCocoderStatusTimestamp();
  const sig = `on:${onlineDeviceIds.join(",")}|off:${offlineDeviceIds.join(",")}`;
  return {
    loaded: true,
    onlineDeviceIds,
    offlineDeviceIds,
    updatedAt: ts,
    sig,
  };
}

/**
 * Pick the newer loaded account-global device status snapshot across two sources
 * (e.g. auxiliary window's own `useCocoderDeviceList` poller vs main-window IPC snapshot).
 * Unloaded/null snapshots are ignored so an unloaded source never masks a loaded one.
 */
export function pickLatestCocoderDeviceStatus(primary, secondary) {
  const a = primary && typeof primary === "object" && primary.loaded === true ? primary : null;
  const b = secondary && typeof secondary === "object" && secondary.loaded === true ? secondary : null;
  if (!a && !b) return null;
  if (a && !b) return a;
  if (!a && b) return b;
  const tsA = Number(a.updatedAt || 0);
  const tsB = Number(b.updatedAt || 0);
  return tsB > tsA ? b : a;
}

/**
 * Resolve whether `deviceId` should be locked offline given an account-global status snapshot:
 * - Unknown (`!statusSnapshot || statusSnapshot.loaded !== true`) -> `false` (do NOT falsely lock)
 * - Loaded & present in `onlineDeviceIds` -> `false` (ONLINE)
 * - Loaded & explicitly `online === false` OR disappeared/unbound from server list -> `true` (OFFLINE)
 */
export function resolveCocoderDeviceOffline(deviceId, statusSnapshot) {
  const cleanId = String(deviceId || "").trim();
  if (!cleanId) return false;
  if (!statusSnapshot || statusSnapshot.loaded !== true) {
    return false;
  }
  const onlineList = Array.isArray(statusSnapshot.onlineDeviceIds)
    ? statusSnapshot.onlineDeviceIds
    : [];
  return !onlineList.includes(cleanId);
}

/* ───────────────────────── CoCoder DOM / CM6 Handoff ───────────────────────── */

function cocoderFileKeyOf(file) {
  if (!file || typeof file !== "object") return "";
  if (file.key) return String(file.key).trim();
  const dev = String(file.deviceId || "").trim();
  const fp = String(file.path || "").trim();
  return dev && fp ? `${dev}:${fp}` : fp;
}

/**
 * Locate the exact mounted `.cocoder-view` DOM subtree for a specific file
 * (including background keep-alive `.cocoder-view--hidden` siblings in CocoderPane!).
 */
export function findCocoderViewScopeForFile(containerEl, file = null, { deviceName = "" } = {}) {
  if (!containerEl || typeof containerEl.querySelectorAll !== "function") return null;
  const views = Array.from(containerEl.querySelectorAll(".cocoder-view:not(.cocoder-view--empty)"));
  if (views.length === 0) return null;

  const targetPath = String(file?.path || "").trim();
  const targetDeviceId = String(file?.deviceId || "").trim();
  const targetDeviceName = String(deviceName || "").trim();

  if (targetPath) {
    const pathMatches = views.filter((v) => {
      const bc = v.querySelector(".cocoder-view-breadcrumb");
      return bc && String(bc.getAttribute("title") || "").trim() === targetPath;
    });
    if (pathMatches.length === 1) return pathMatches[0];
    if (pathMatches.length > 1) {
      const devMatch = pathMatches.find((v) => {
        const dc = v.querySelector(".cocoder-view-crumb--device");
        if (!dc) return false;
        const t = String(dc.getAttribute("title") || "");
        const txt = String(dc.textContent || "").trim();
        return (
          (targetDeviceName && (txt === targetDeviceName || t === `执行端：${targetDeviceName}`)) ||
          (targetDeviceId && (txt === targetDeviceId || t === `执行端：${targetDeviceId}`))
        );
      });
      return devMatch || pathMatches[0];
    }
    return null;
  }

  // No specific file passed (e.g. AuxCocoderItemHost has a single .cocoder-view)
  const visible = views.find((v) => !v.classList.contains("cocoder-view--hidden") && v.style.display !== "none");
  return visible || views[0];
}

function findCocoderEditorViewInScope(scopeEl) {
  if (!scopeEl || typeof scopeEl.querySelector !== "function") return null;
  const editorEl = scopeEl.querySelector(".cm-editor");
  if (!editorEl) return null;
  try {
    const view = EditorView.findFromDOM(editorEl);
    return view ? { view, editorEl } : null;
  } catch (_e) {
    return null;
  }
}

/**
 * Snapshot clean baselines for all mounted clean `.cocoder-view` instances inside a container.
 * Call periodically or on beforeinput/keydown capture so we always know the pre-edit baseline digest.
 */
export function snapshotCleanCocoderBaselinesInContainer(containerEl, files = [], deviceLabels = {}) {
  if (!containerEl || !Array.isArray(files)) return;
  for (const f of files) {
    if (!f || (f.kind && f.kind !== "file")) continue;
    const fk = cocoderFileKeyOf(f);
    if (!fk) continue;
    const scope = findCocoderViewScopeForFile(containerEl, f, { deviceName: deviceLabels?.[f.deviceId] || "" });
    if (!scope) continue;
    const dirtyIndi = Boolean(
      scope.querySelector(".cocoder-save-indi--dirty, .cocoder-save-indi--saving, .cocoder-save-indi--error"),
    );
    if (dirtyIndi) continue;
    const found = findCocoderEditorViewInScope(scope);
    if (found?.view) {
      try {
        recordCocoderCleanBaseline(fk, found.view.state.doc.toString());
      } catch (_e) {}
    }
  }
}

export function inspectCocoderDomState(
  containerEl,
  { safeMode = false, offline = false, file = null, deviceName = "" } = {},
) {
  const scope = findCocoderViewScopeForFile(containerEl, file, { deviceName });
  if (!scope) {
    return {
      hasScope: false,
      hasEditor: false,
      view: null,
      dirty: false,
      saving: false,
      saveError: false,
      saveStatus: "idle",
      extChanged: false,
      loadError: false,
      safeMode: Boolean(safeMode),
      offline: Boolean(offline),
      offlineDirty: false,
    };
  }
  const found = findCocoderEditorViewInScope(scope);
  const dirtyIndi = Boolean(scope.querySelector(".cocoder-save-indi--dirty"));
  const savingIndi = Boolean(scope.querySelector(".cocoder-save-indi--saving"));
  const errorIndi = Boolean(scope.querySelector(".cocoder-save-indi--error"));
  const extChanged = Boolean(scope.querySelector(".cocoder-ext-banner, .cocoder-view-extbanner"));
  const loadError = Boolean(scope.querySelector(".cocoder-view-hint--error, .cocoder-view-error"));
  const loadOffline = Boolean(scope.querySelector(".cocoder-view-hint--offline"));
  const domOffline = Boolean(offline || loadOffline || scope.classList.contains("cocoder-view--offline"));
  const fk = cocoderFileKeyOf(file);
  let dirty = dirtyIndi || savingIndi || errorIndi;
  if (dirty && fk) {
    cocoderStickyDirtyKeys.add(fk);
  } else if (!domOffline && !dirty && fk) {
    cocoderStickyDirtyKeys.delete(fk);
  }
  // Crucial: when executor goes offline, CocoderFileView's SaveIndicator renders
  // `.cocoder-save-indi--offline` INSTEAD OF `.cocoder-save-indi--dirty`!
  // Recover true dirty state from clean baseline digest comparison & sticky dirty tracking.
  if (domOffline && !dirty) {
    if (found?.view && fk) {
      const baseDigest = cocoderCleanBaselineDigests.get(fk);
      if (baseDigest) {
        try {
          if (computeTextDigest(found.view.state.doc.toString()) !== baseDigest) {
            dirty = true;
          }
        } catch (_e) {}
      }
    }
    if (!dirty && fk && cocoderStickyDirtyKeys.has(fk)) {
      dirty = true;
    }
  }
  const saveStatus = errorIndi
    ? "error"
    : savingIndi
      ? "saving"
      : dirty
        ? "dirty"
        : "idle";
  if (!dirty && !domOffline && found?.view && fk) {
    try {
      recordCocoderCleanBaseline(fk, found.view.state.doc.toString());
    } catch (_e) {}
  }
  return {
    hasScope: true,
    hasEditor: Boolean(found?.view),
    view: found?.view || null,
    dirty,
    saving: savingIndi,
    saveError: errorIndi,
    saveStatus,
    extChanged,
    loadError,
    loadOffline,
    safeMode: Boolean(safeMode),
    offline: domOffline,
    offlineDirty: Boolean(domOffline && dirty),
  };
}

export function extractCocoderDomHandoff(
  containerEl,
  { safeMode = false, offline = false, file = null, deviceName = "", requireMounted = false } = {},
) {
  const st = inspectCocoderDomState(containerEl, { safeMode, offline, file, deviceName });
  if (!st.hasScope) {
    if (requireMounted) {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_view_not_mounted",
        userMessage: "该代码文件编辑器尚未就绪，已阻止跨窗迁移以防状态不一致。",
      };
    }
    if (offline) {
      return {
        ok: false,
        blocked: true,
        reason: "cocoder_offline_unmounted_blocked",
        userMessage: "该执行端当前离线且文件尚未完成加载，已阻止跨窗迁移。",
      };
    }
  }
  if (st.offlineDirty) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_offline_dirty_blocked",
      userMessage: "该执行端当前离线且文件存在未保存改动，已阻止跨窗迁移以保护未保存内容。",
    };
  }
  if (st.extChanged) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_external_conflict_blocked",
      userMessage: "该文件存在未解决的外部修改冲突，请先处理冲突后再跨窗迁移。",
    };
  }
  if (st.saving) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_saving_in_progress",
      userMessage: "该文件正在保存中，请等待保存完成后再跨窗迁移。",
    };
  }
  if (st.saveError) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_save_error_blocked",
      userMessage: "该文件上次保存失败且有未落盘改动，请先重试保存后再跨窗迁移。",
    };
  }
  if (st.dirty && !st.hasEditor) {
    return {
      ok: false,
      blocked: true,
      reason: "cocoder_dirty_editor_unavailable",
      userMessage: "无法读取未保存文件的编辑器缓冲，已阻止跨窗迁移以防丢失内容。",
    };
  }
  const view = st.view;
  const fk = cocoderFileKeyOf(file);
  const baseContentHash = fk ? getCocoderCleanBaselineDigest(fk) : "";
  const handoff = {
    kind: "cocoder",
    safeMode: Boolean(safeMode),
    dirty: st.dirty,
    saveStatus: st.saveStatus,
    ...(baseContentHash ? { baseContentHash, baseContentKnown: true } : { baseContentKnown: false }),
    ...(file ? { deviceId: file.deviceId || "", path: file.path || "", key: fk } : {}),
  };
  if (view) {
    try {
      const sel = view.state.selection.main;
      handoff.selection = { anchor: sel.anchor, head: sel.head };
      handoff.scrollTop = Math.round(view.scrollDOM?.scrollTop || 0);
      handoff.scrollLeft = Math.round(view.scrollDOM?.scrollLeft || 0);
      if (st.dirty) {
        handoff.content = view.state.doc.toString();
      }
    } catch (_e) {
      if (st.dirty) {
        return {
          ok: false,
          blocked: true,
          reason: "cocoder_extract_failed",
          userMessage: "提取未保存代码缓冲失败，已阻止跨窗迁移以防丢失内容。",
        };
      }
    }
  }
  return {
    ok: true,
    dirty: st.dirty,
    extChanged: st.extChanged,
    offlineDirty: st.offlineDirty,
    handoff,
  };
}

/**
 * Apply a transferred CoCoder snapshot (unsaved buffer, selection, scroll)
 * onto a mounted CocoderFileView once its CodeMirror EditorView finishes loading.
 *
 * Safety invariants:
 * - NEVER silently overwrite concurrent remote edits: compares loaded remote text
 *   against `handoff.baseContentHash` (recorded when clean before editing). If the
 *   remote file changed concurrently (or baseline is unknown), invokes `onConflict`
 *   instead of overwriting & auto-saving!
 * - NEVER silently drop an unsaved draft on slow load / load error: invokes
 *   `onTimeoutOrError` so the host keeps the draft in memory and blocks closing.
 */
export function applyCocoderDomHandoff(
  containerEl,
  handoff,
  { maxWaitMs = 12000, onApplied = null, onConflict = null, onTimeoutOrError = null } = {},
) {
  if (!containerEl || !handoff || typeof handoff !== "object") return () => {};
  let cancelled = false;
  const startedAt = Date.now();
  let timer = null;
  const targetFile = handoff.path ? { deviceId: handoff.deviceId || "", path: handoff.path } : null;

  const tryApply = () => {
    if (cancelled) return;
    const scope = findCocoderViewScopeForFile(containerEl, targetFile);
    if (scope) {
      const hasLoadErr = Boolean(scope.querySelector(".cocoder-view-hint--error, .cocoder-view-error"));
      const hasLoadOffline = Boolean(scope.querySelector(".cocoder-view-hint--offline"));
      if (hasLoadErr || hasLoadOffline) {
        if (handoff.dirty && typeof handoff.content === "string") {
          onTimeoutOrError?.({ reason: hasLoadOffline ? "load_offline" : "load_error", handoff });
        } else {
          onApplied?.({ ok: false, status: hasLoadOffline ? "load_offline" : "load_error" });
        }
        return;
      }
    }
    const found = scope ? findCocoderEditorViewInScope(scope) : null;
    if (!found?.view) {
      if (Date.now() - startedAt < maxWaitMs) {
        timer = setTimeout(tryApply, 60);
      } else if (handoff.dirty && typeof handoff.content === "string") {
        onTimeoutOrError?.({ reason: "load_timeout", handoff });
      } else {
        onApplied?.({ ok: false, status: "timeout" });
      }
      return;
    }
    const { view } = found;
    try {
      const curText = view.state.doc.toString();
      const fk = handoff.key || cocoderFileKeyOf(targetFile);
      let targetLen = view.state.doc.length;
      const spec = {};

      if (handoff.dirty && typeof handoff.content === "string") {
        if (curText === handoff.content) {
          // Source already persisted identical content; just restore selection/scroll.
          if (fk) recordCocoderCleanBaseline(fk, curText);
        } else {
          const curDigest = computeTextDigest(curText);
          const baselineMatches = Boolean(handoff.baseContentKnown && handoff.baseContentHash && curDigest === handoff.baseContentHash);
          if (!baselineMatches) {
            // Concurrent remote edit detected (or clean baseline unavailable):
            // NEVER silently overwrite remote file! Surface conflict recovery instead.
            if (typeof onConflict === "function") {
              onConflict({
                reason: handoff.baseContentKnown ? "remote_concurrent_edit" : "unknown_baseline",
                remoteText: curText,
                draftText: handoff.content,
                handoff,
              });
              return;
            }
            // No conflict handler provided: fail-safe by refusing to overwrite!
            onApplied?.({ ok: false, status: "conflict_blocked" });
            return;
          }
          if (fk) recordCocoderCleanBaseline(fk, curText);
          spec.changes = { from: 0, to: curText.length, insert: handoff.content };
          targetLen = handoff.content.length;
        }
      } else if (fk) {
        recordCocoderCleanBaseline(fk, curText);
      }

      if (handoff.selection && Number.isFinite(handoff.selection.anchor) && Number.isFinite(handoff.selection.head)) {
        spec.selection = {
          anchor: Math.max(0, Math.min(handoff.selection.anchor, targetLen)),
          head: Math.max(0, Math.min(handoff.selection.head, targetLen)),
        };
      }
      if (spec.changes || spec.selection) {
        view.dispatch(spec);
      }
      if (view.scrollDOM) {
        if (Number.isFinite(handoff.scrollTop)) view.scrollDOM.scrollTop = handoff.scrollTop;
        if (Number.isFinite(handoff.scrollLeft)) view.scrollDOM.scrollLeft = handoff.scrollLeft;
      }
      onApplied?.({ ok: true, status: spec.changes ? "applied" : "restored" });
    } catch (_e) {
      if (handoff.dirty && typeof handoff.content === "string") {
        onTimeoutOrError?.({ reason: "apply_exception", handoff });
      } else {
        onApplied?.({ ok: false, status: "error" });
      }
    }
  };

  timer = setTimeout(tryApply, 40);
  return () => {
    cancelled = true;
    if (timer) clearTimeout(timer);
  };
}

export async function checkCocoderCloseSafety(
  containerEl,
  {
    safeMode = false,
    offline = false,
    file = null,
    deviceName = "",
    hasUnappliedDraft = false,
    hasPendingDirtyHandoff = false,
  } = {},
) {
  if (hasUnappliedDraft) {
    return {
      ok: false,
      blocked: true,
      reason: "unapplied_draft_conflict",
      userMessage: "该文件存在未处理的跨窗草稿或并发冲突，请先在冲突横幅中处理后再关闭。",
    };
  }
  if (hasPendingDirtyHandoff) {
    return {
      ok: false,
      blocked: true,
      reason: "pending_dirty_handoff",
      userMessage: "该文件仍有尚未落地到编辑器的跨窗未保存草稿，已阻止关闭以防丢失内容。",
    };
  }
  const st = inspectCocoderDomState(containerEl, { safeMode, offline, file, deviceName });
  if (!st.dirty) return { ok: true };
  if (st.safeMode) {
    return {
      ok: false,
      blocked: true,
      reason: "unsaved_changes_safe_mode",
      userMessage: "保护模式已开启且文件有未保存改动，请先按 ⌘S / Ctrl+S 保存或收回主窗口后再关闭。",
    };
  }
  if (st.offline) {
    return {
      ok: false,
      blocked: true,
      reason: "unsaved_changes_offline",
      userMessage: "执行端当前离线且文件有未保存改动，已阻止关闭标签页以防丢失内容。",
    };
  }
  if (st.extChanged) {
    return {
      ok: false,
      blocked: true,
      reason: "external_conflict",
      userMessage: "文件存在未解决的外部修改冲突，请先处理冲突后再关闭。",
    };
  }
  if (st.view) {
    try {
      const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || "");
      st.view.contentDOM.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "s",
          code: "KeyS",
          metaKey: isMac,
          ctrlKey: !isMac,
          bubbles: true,
          cancelable: true,
        }),
      );
    } catch (_e) {}
  }
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 120));
    const now = inspectCocoderDomState(containerEl, { safeMode, offline, file, deviceName });
    if (!now.dirty) return { ok: true };
    if (now.saveStatus === "error" || now.extChanged) break;
  }
  return {
    ok: false,
    blocked: true,
    reason: "unsaved_save_failed",
    userMessage: "文件仍有未保存的改动（或保存失败），已阻止关闭标签页以保护内容。",
  };
}

/* ───────────────────────── FlowDoc Yjs / Queue Handoff ───────────────────────── */

const FLUSH_TIMEOUT_SENTINEL = Symbol("flowdoc_flush_timeout");

const FLOWDOC_PORTALED_EDIT_OVERLAYS = [
  {
    selector: ".flowdoc-visual-panel",
    kind: "visual_edit",
    label: "可视化代码编辑面板",
  },
  {
    selector: ".flowdoc-equation-popover",
    kind: "equation_edit",
    label: "公式编辑框",
  },
  {
    selector: ".cowriter-webpage-config-modal",
    kind: "webpage_config",
    label: "配置网页",
  },
  {
    selector: ".feishu-sync-modal",
    kind: "feishu_sync",
    label: "飞书同步",
  },
  {
    selector: ".fdt-delete-dialog, [data-aux-tree-delete-dialog=\"true\"]",
    kind: "tree_delete_dialog",
    label: "删除确认",
    allowConvScopeMatch: true,
  },
];

const FLOWDOC_IN_CONTAINER_DIALOG_SELECTOR =
  '.paper-pdf-menu-dialog, .paper-html-translate-confirm-dialog, [aria-modal="true"]:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])';

const FLOWTASK_IN_CONTAINER_MODAL_SELECTOR =
  '.edit-project-modal, .delete-project-modal, .add-member-modal, .node-json-modal, .flow-chart-periodic-drop-dialog, .chore-region-calendar-modal, .modal-overlay > .modal-content, .ftc-modal, .ftc-dialog, [aria-modal="true"]:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])';

const FLOWTASK_PORTALED_MODALS = [
  {
    selector: ".edit-project-modal",
    kind: "edit_project_modal",
    label: "项目设置",
  },
  {
    selector: ".delete-project-modal",
    kind: "delete_project_modal",
    label: "删除项目",
  },
  {
    selector: ".add-member-modal",
    kind: "add_member_modal",
    label: "添加项目成员",
  },
  {
    selector: ".flow-chart-periodic-drop-dialog",
    kind: "periodic_drop_modal",
    label: "确认周期槽位",
  },
  {
    selector: ".chore-region-calendar-modal",
    kind: "chore_calendar_modal",
    label: "周期日历",
  },
  {
    selector: ".node-json-modal",
    kind: "node_json_modal",
    label: "查看节点 JSON",
  },
];

const NON_TEXT_INPUT_TYPES = new Set([
  "search",
  "checkbox",
  "radio",
  "button",
  "submit",
  "reset",
  "hidden",
  "file",
  "image",
]);

function queryAllMatching(root, selector) {
  if (!root || !selector) return [];
  if (typeof root.querySelectorAll === "function") {
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch (_e) {
      return [];
    }
  }
  if (typeof root.querySelector === "function") {
    try {
      const one = root.querySelector(selector);
      return one ? [one] : [];
    } catch (_e) {
      return [];
    }
  }
  return [];
}

function isNavigationTreeDrawer(el) {
  if (!el || typeof el !== "object") return false;
  if (el.classList?.contains?.("cowriter-flowdoc-tree-panel")) return true;
  const id = String(el.id || "");
  if (id === "cowriter-flowdoc-tree-panel" || id === "coplanner-project-tree-panel") return true;
  if (typeof el.closest === "function" && el.closest(".cowriter-flowdoc-tree-panel")) return true;
  return false;
}

function isDomNodeVisible(el) {
  if (!el || typeof el !== "object") return false;
  const ownerWin = el.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
  let cur = el;
  let depth = 0;
  while (cur && depth < 64) {
    depth += 1;
    if (cur.hidden === true) return false;
    if (typeof cur.hasAttribute === "function") {
      if (cur.hasAttribute("hidden") || cur.hasAttribute("inert")) return false;
    }
    if (typeof cur.getAttribute === "function" && cur.getAttribute("aria-hidden") === "true") {
      return false;
    }
    if (cur.inert === true) return false;
    const inlineDisplay = String(cur.style?.display || "").trim().toLowerCase();
    const inlineVisibility = String(cur.style?.visibility || "").trim().toLowerCase();
    if (inlineDisplay === "none" || inlineVisibility === "hidden" || inlineVisibility === "collapse") {
      return false;
    }
    if (ownerWin && typeof ownerWin.getComputedStyle === "function" && cur.nodeType === 1) {
      try {
        const cs = ownerWin.getComputedStyle(cur);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse")) {
          return false;
        }
      } catch (_e) {}
    }
    cur = cur.parentElement || null;
  }
  return true;
}

function isEditableFormControl(el) {
  if (!el || typeof el !== "object") return false;
  if (el.readOnly || el.disabled) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const inputType = String(el.getAttribute?.("type") || el.type || "text").trim().toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(inputType);
  }
  if (el.isContentEditable) return true;
  return false;
}

function isFixedOverlayElement(el) {
  if (!el || typeof el !== "object") return false;
  const inlinePos = String(el.style?.position || "").trim().toLowerCase();
  if (inlinePos === "fixed") return true;
  const ownerWin = el.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
  if (ownerWin && typeof ownerWin.getComputedStyle === "function" && el.nodeType === 1) {
    try {
      const cs = ownerWin.getComputedStyle(el);
      if (cs && cs.position === "fixed") return true;
    } catch (_e) {}
  }
  return false;
}

function getReactFiberForNode(el) {
  if (!el || typeof el !== "object") return null;
  try {
    const keys = Object.keys(el);
    for (let i = 0; i < keys.length; i += 1) {
      const k = keys[i];
      if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
        return el[k] || null;
      }
    }
  } catch (_e) {}
  return null;
}

function readOwnerAttrsFromElement(node) {
  if (!node || typeof node.getAttribute !== "function") {
    return { convId: "", docId: "", docIds: [], projectId: "" };
  }
  const convId = String(node.getAttribute("data-aux-owner-conv") || "").trim();
  const docId = String(node.getAttribute("data-aux-owner-doc") || "").trim();
  const projectId = String(node.getAttribute("data-aux-owner-project") || "").trim();
  const rawDocIds = String(node.getAttribute("data-aux-owner-doc-ids") || "").trim();
  const docIds = rawDocIds ? rawDocIds.split(",").map((s) => s.trim()).filter(Boolean) : [];
  return { convId, docId, docIds, projectId };
}

function resolveElementOwner(el, roots = []) {
  const validRoots = Array.isArray(roots) ? roots.filter(Boolean) : [];
  let convId = "";
  let docId = "";
  let docIds = [];
  let projectId = "";
  let hasExplicitDomOwner = false;
  let domInsideRoot = false;

  // 1) Walk DOM ancestors for explicit data-aux-owner-* attributes and root containment.
  let cur = el;
  let domDepth = 0;
  while (cur && domDepth < 64) {
    domDepth += 1;
    if (validRoots.some((r) => r === cur || (typeof r.contains === "function" && r.contains(cur)))) {
      domInsideRoot = true;
    }
    const attrs = readOwnerAttrsFromElement(cur);
    if (attrs.convId || attrs.docId || attrs.docIds.length || attrs.projectId) {
      if (!convId && attrs.convId) convId = attrs.convId;
      if (!docId && attrs.docId) docId = attrs.docId;
      if (!docIds.length && attrs.docIds.length) docIds = attrs.docIds;
      if (!projectId && attrs.projectId) projectId = attrs.projectId;
      if (!domInsideRoot) hasExplicitDomOwner = true;
    }
    cur = cur.parentElement || null;
  }

  // 2) Walk React Fiber return chain (traces createPortal(..., document.body) straight back to its owning host!).
  let hasFiber = false;
  let fiberInsideRoot = false;
  const componentNames = new Set();
  let fiber = getReactFiberForNode(el);
  if (fiber) {
    hasFiber = true;
    let fDepth = 0;
    while (fiber && fDepth < 240) {
      fDepth += 1;
      const typeObj = fiber.type;
      const compName =
        typeof typeObj === "function"
          ? typeObj.displayName || typeObj.name || ""
          : typeof typeObj === "object" && typeObj
            ? typeObj.displayName || typeObj.render?.displayName || typeObj.render?.name || ""
            : "";
      if (compName) componentNames.add(compName);

      const sn = fiber.stateNode;
      if (sn && typeof sn === "object" && sn.nodeType === 1) {
        if (validRoots.some((r) => r === sn || (typeof r.contains === "function" && r.contains(sn)))) {
          fiberInsideRoot = true;
        }
        const attrs = readOwnerAttrsFromElement(sn);
        if (!convId && attrs.convId) convId = attrs.convId;
        if (!docId && attrs.docId) docId = attrs.docId;
        if (!docIds.length && attrs.docIds.length) docIds = attrs.docIds;
        if (!projectId && attrs.projectId) projectId = attrs.projectId;
      }
      fiber = fiber.return || null;
    }
  }

  return {
    convId,
    docId,
    docIds,
    projectId,
    hasExplicitDomOwner,
    domInsideRoot,
    hasFiber,
    fiberInsideRoot,
    componentNames,
  };
}

function hasMultipleWorkspaceHostsInDoc(ownerDoc) {
  if (!ownerDoc || typeof ownerDoc.querySelectorAll !== "function") return false;
  try {
    if (ownerDoc.querySelectorAll(".chat-panel-layer").length > 1) return true;
    if (ownerDoc.querySelectorAll("[data-aux-item-key]").length > 1) return true;
    const convSet = new Set();
    for (const el of ownerDoc.querySelectorAll("[data-aux-owner-conv]")) {
      const c = String(el.getAttribute("data-aux-owner-conv") || "").trim();
      if (c) convSet.add(c);
      if (convSet.size > 1) return true;
    }
  } catch (_e) {}
  return false;
}

function doesElementBelongToTarget(
  el,
  target = {},
  roots = [],
  { allowConvScopeMatch = false, allowUnattributedSingleHost = true } = {},
) {
  const info = resolveElementOwner(el, roots);
  const targetConv = String(target.conversationId || "").trim();
  const targetDoc = String(target.docId || "").trim();
  const targetProj = String(target.projectId || "").trim();

  // Hard mismatch checks: explicit/fiber owner NEVER leaks across conversations, docs, or projects!
  if (targetConv && info.convId && info.convId !== targetConv) {
    return { matched: false, info };
  }
  if (targetDoc) {
    if (info.docId && info.docId !== targetDoc) {
      return { matched: false, info };
    }
    if (!allowConvScopeMatch && info.docIds.length > 0 && !info.docIds.includes(targetDoc)) {
      return { matched: false, info };
    }
  }
  if (targetProj && info.projectId && info.projectId !== targetProj) {
    return { matched: false, info };
  }

  // Element lives directly inside one of our DOM containers and didn't mismatch explicit owner.
  if (info.domInsideRoot) {
    return { matched: true, info };
  }

  // Element lives OUTSIDE roots (i.e., portaled to document.body).
  if (info.hasExplicitDomOwner) {
    const convMatched = Boolean(targetConv && info.convId && info.convId === targetConv);
    const docMatched = Boolean(
      targetDoc &&
      ((info.docId && info.docId === targetDoc) ||
        (info.docIds.length > 0 && info.docIds.includes(targetDoc))),
    );
    const projMatched = Boolean(targetProj && info.projectId && info.projectId === targetProj);
    if (docMatched || projMatched || (allowConvScopeMatch && convMatched)) {
      return { matched: true, info };
    }
    // If explicit owner only specified convId (no docId/projectId) and convId matches:
    if (convMatched && !info.docId && !info.projectId && !info.docIds.length) {
      return { matched: true, info };
    }
    return { matched: false, info };
  }

  if (info.hasFiber) {
    if (info.fiberInsideRoot) {
      return { matched: true, info };
    }
    if (targetDoc && info.docId === targetDoc) return { matched: true, info };
    if (targetProj && info.projectId === targetProj) return { matched: true, info };
    if (allowConvScopeMatch && targetConv && info.convId === targetConv) return { matched: true, info };
    return { matched: false, info };
  }

  // Pure synthetic non-React DOM node with NO data-aux-owner-* and NO React Fiber:
  const ownerDoc = el?.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (hasMultipleWorkspaceHostsInDoc(ownerDoc)) {
    return { matched: false, info };
  }
  return { matched: Boolean(allowUnattributedSingleHost), info };
}

function readDialogReadableLabel(el) {
  if (!el || typeof el !== "object") return "";
  const doc = el.ownerDocument || (typeof document !== "undefined" ? document : null);
  const clean = (raw) => {
    const t = String(raw || "").replace(/\s+/g, " ").trim();
    if (!t || t.length > 28) return "";
    return t;
  };
  if (typeof el.getAttribute === "function") {
    const ariaLabel = clean(el.getAttribute("aria-label"));
    if (ariaLabel) return ariaLabel;
    const labelledBy = String(el.getAttribute("aria-labelledby") || "").trim();
    if (labelledBy && doc && typeof doc.getElementById === "function") {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => doc.getElementById(id)?.textContent || "")
        .join(" ");
      const resolved = clean(parts);
      if (resolved) return resolved;
    }
  }
  if (typeof el.querySelector === "function") {
    const heading = el.querySelector("h1, h2, h3, [class*='title']");
    const headingText = clean(heading?.textContent || "");
    if (headingText) return headingText;
  }
  return "";
}

function actionVerbFor(action) {
  if (action === "close") return "关闭标签页";
  if (action === "reclaim") return "收回主窗口";
  if (action === "transfer") return "移出或收回";
  return "移到独立窗口";
}

export function formatFlowdocBlockerMessage(blocker, action = "move") {
  const verb = actionVerbFor(action);
  if (!blocker || !blocker.blocked) return "";
  switch (blocker.kind) {
    case "visual_edit":
      return `「可视化代码编辑面板」尚未关闭，请先点击保存或关闭后再${verb}。`;
    case "equation_edit":
      return `正在编辑公式，请先点击「确定」或按 Esc 完成公式编辑后再${verb}。`;
    case "webpage_config":
      return `「配置网页」弹窗尚未关闭，请先保存或关闭后再${verb}。`;
    case "feishu_sync":
      return `「飞书同步」弹窗尚未关闭，请先完成或关闭后再${verb}。`;
    case "paper_pdf_menu":
      return `「论文 PDF」弹窗尚未关闭，请先关闭后再${verb}。`;
    case "paper_retranslate_confirm":
      return `「重新翻译」确认弹窗尚未关闭，请先确认或取消后再${verb}。`;
    case "image_crop":
      return `图片裁剪尚未确认，请先按 Enter 确认或按 Esc 取消后再${verb}。`;
    case "tree_delete_dialog":
      return `「删除确认」弹窗尚未关闭，请先确认或取消后再${verb}。`;
    case "title_saving":
      return `文档标题正在保存中，请稍候片刻后再${verb}。`;
    case "title_editing":
      return `正在编辑文档标题，请先按 Enter 保存或按 Esc 取消后再${verb}。`;
    case "flowbase_dialog":
      if (blocker.label) {
        return `「${blocker.label}」弹窗尚未关闭，请先保存或关闭后再${verb}。`;
      }
      return `表格配置弹窗尚未关闭，请先保存或关闭后再${verb}。`;
    case "flowbase_inline_edit":
      return `表格中有正在编辑的单元格或重命名输入框，请先按 Enter 保存或按 Esc 取消后再${verb}。`;
    case "ime_composing":
      return `输入法正在组合输入，请先确认上屏或按 Esc 取消后再${verb}。`;
    default:
      if (blocker.label) {
        return `「${blocker.label}」弹窗尚未关闭，请先确认或关闭后再${verb}。`;
      }
      return `当前文档有尚未关闭的弹窗，请先关闭后再${verb}。`;
  }
}

function findTargetDocScope(containerEl, docId) {
  if (!containerEl || !docId || typeof containerEl.querySelectorAll !== "function") {
    return containerEl;
  }
  const layers = queryAllMatching(containerEl, ".cowriter-doc-session-layer");
  for (const layer of layers) {
    if (String(layer.getAttribute?.("data-aux-owner-doc") || "").trim() === String(docId)) {
      return layer;
    }
  }
  return containerEl;
}

function findFlowbaseFixedDialogInside(scopeEl) {
  if (!scopeEl || typeof scopeEl.querySelectorAll !== "function") return null;
  const divs = queryAllMatching(scopeEl, "div");
  for (const div of divs) {
    if (isNavigationTreeDrawer(div)) continue;
    if (!isDomNodeVisible(div)) continue;
    if (!isFixedOverlayElement(div)) continue;
    if (
      div.classList?.contains?.("cowriter-doc-floating-bar") ||
      div.classList?.contains?.("coplanner-focus-toast")
    ) {
      continue;
    }
    const hasForm = Boolean(
      div.querySelector?.(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select',
      ),
    );
    const textHead = String(div.textContent || "").slice(0, 60);
    const isKnownFlowbaseModalText = /新增字段|编辑字段|字段配置|选择图标/.test(textHead);
    if (!hasForm && !isKnownFlowbaseModalText) continue;
    let label = "";
    const match = textHead.match(/(新增字段|编辑字段|字段配置|选择图标)/);
    if (match) label = match[1];
    else label = readDialogReadableLabel(div);
    return { blocked: true, kind: "flowbase_dialog", label, element: div };
  }
  return null;
}

function findFlowdocInlineOrTitleBlocker(scopeEl, ownerDoc, { docKind = "" } = {}) {
  if (!scopeEl || !isDomNodeVisible(scopeEl)) return null;

  // 1) Active IME composition inside this doc scope
  if (
    scopeEl.getAttribute?.("data-aux-ime-composing") === "true" ||
    queryAllMatching(scopeEl, '[data-aux-ime-composing="true"]').some((el) => isDomNodeVisible(el))
  ) {
    return { blocked: true, kind: "ime_composing", label: "输入法组合输入", element: scopeEl };
  }

  // 2) EditableTitle saving / dirty / focused (title does NOT sync via Yjs; blur triggers async HTTP save)
  const savingTitles = queryAllMatching(scopeEl, '[data-editable-title-saving="true"]');
  for (const t of savingTitles) {
    if (isDomNodeVisible(t)) {
      return { blocked: true, kind: "title_saving", label: "文档标题", element: t };
    }
  }
  const dirtyTitles = queryAllMatching(scopeEl, '[data-editable-title-dirty="true"]');
  for (const t of dirtyTitles) {
    if (isDomNodeVisible(t)) {
      return { blocked: true, kind: "title_editing", label: "文档标题", element: t };
    }
  }
  const activeEl = ownerDoc ? ownerDoc.activeElement : null;
  if (
    activeEl &&
    typeof scopeEl.contains === "function" &&
    scopeEl.contains(activeEl) &&
    !isNavigationTreeDrawer(activeEl) &&
    isDomNodeVisible(activeEl)
  ) {
    if (
      activeEl.classList?.contains?.("doc-title-display") ||
      activeEl.getAttribute?.("data-editable-title-editing") === "true"
    ) {
      return { blocked: true, kind: "title_editing", label: "文档标题", element: activeEl };
    }
  }

  // 3) ImageCropOverlay active local draftCrop
  const crops = queryAllMatching(scopeEl, ".image-crop-overlay");
  for (const crop of crops) {
    if (isDomNodeVisible(crop)) {
      return { blocked: true, kind: "image_crop", label: "图片裁剪", element: crop };
    }
  }

  // 4) FlowBase (non-Yjs) field/config dialog + inline cell/rename edits
  const isFlowbase = String(docKind || "").trim().toLowerCase() === "flowbase" ||
    Boolean(scopeEl.querySelector?.(".flowbase-scroll"));
  const fixedDlg = findFlowbaseFixedDialogInside(scopeEl);
  if (fixedDlg) return fixedDlg;

  if (isFlowbase) {
    const inlineCells = queryAllMatching(
      scopeEl,
      'td [contenteditable="true"], td [contenteditable=""], td input, td textarea',
    );
    for (const el of inlineCells) {
      if (isNavigationTreeDrawer(el) || !isDomNodeVisible(el)) continue;
      if (el.tagName === "INPUT" && !isEditableFormControl(el)) continue;
      return { blocked: true, kind: "flowbase_inline_edit", label: "表格编辑", element: el };
    }
    if (
      activeEl &&
      typeof scopeEl.contains === "function" &&
      scopeEl.contains(activeEl) &&
      !isNavigationTreeDrawer(activeEl) &&
      isDomNodeVisible(activeEl) &&
      isEditableFormControl(activeEl) &&
      activeEl.getAttribute?.("data-slate-editor") !== "true"
    ) {
      return { blocked: true, kind: "flowbase_inline_edit", label: "表格编辑", element: activeEl };
    }
  }

  return null;
}

/**
 * Synchronous pre-blur snapshot helper for FlowDoc tab pointerdown:
 * Captures loss-prone inline states (EditableTitle dirty/focused/saving, FlowBase inline edit,
 * ImageCropOverlay, IME composing) BEFORE pointerdown shifts focus away.
 * Intentionally does NOT snapshot EquationPopover here because real EquationPopover commits
 * synchronously into Yjs on capture-phase mousedown right after pointerdown.
 */
export function inspectCowriterPreBlurBlocker(
  containerEl,
  { docId = "", conversationId = "", docKind = "", isActiveDoc = true } = {},
) {
  if (!containerEl || !isActiveDoc) {
    return { blocked: false, kind: "", label: "", element: null };
  }
  const ownerDoc = containerEl.ownerDocument || (typeof document !== "undefined" ? document : null);
  const scopeEl = findTargetDocScope(containerEl, docId);
  const hit = findFlowdocInlineOrTitleBlocker(scopeEl, ownerDoc, { docKind });
  if (hit) return hit;
  return { blocked: false, kind: "", label: "", element: null };
}

export function inspectCowriterBlockingState(
  containerEl,
  { docId = "", conversationId = "", docKind = "", isActiveDoc = true } = {},
) {
  const ownerDoc = containerEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const target = {
    conversationId: String(conversationId || "").trim(),
    docId: String(docId || "").trim(),
  };
  const scopeEl = findTargetDocScope(containerEl, target.docId);
  const roots = [scopeEl, containerEl].filter(Boolean);
  const containerVisible = containerEl ? isDomNodeVisible(containerEl) : false;
  const scopeVisible = scopeEl ? isDomNodeVisible(scopeEl) : false;

  // 1) Visible dialogs directly inside the document scope (ignoring hidden layers & directory tree drawer)
  if (scopeEl && scopeVisible) {
    const candidates = queryAllMatching(scopeEl, FLOWDOC_IN_CONTAINER_DIALOG_SELECTOR);
    for (const el of candidates) {
      if (isNavigationTreeDrawer(el)) continue;
      if (!isDomNodeVisible(el)) continue;
      const { matched } = doesElementBelongToTarget(el, target, roots);
      if (!matched) continue;
      if (el.classList?.contains?.("paper-pdf-menu-dialog")) {
        return { blocked: true, kind: "paper_pdf_menu", label: "论文 PDF", element: el };
      }
      if (el.classList?.contains?.("paper-html-translate-confirm-dialog")) {
        return { blocked: true, kind: "paper_retranslate_confirm", label: "重新翻译", element: el };
      }
      const label = readDialogReadableLabel(el);
      return { blocked: true, kind: "dialog", label, element: el };
    }

    // 2) Active title editing/saving, IME composition, image crop, and FlowBase dialogs/inline edits
    const inlineBlocker = findFlowdocInlineOrTitleBlocker(scopeEl, ownerDoc, { docKind });
    if (inlineBlocker) return inlineBlocker;
  }

  // 3) Known FlowDoc editing overlays rendered via createPortal(..., document.body).
  // Strictly scoped by explicit data-aux-owner-* OR React Fiber ancestry!
  // Checked even when containerEl is hidden (e.g., background aux tab during Reclaim All / Close Window)
  // so an inactive tab's still-open portaled modal is NEVER bypassed, while never leaking to other tabs/convs.
  if (ownerDoc) {
    const canFallbackUnattributed = Boolean(isActiveDoc && (!containerEl || containerVisible));
    for (const spec of FLOWDOC_PORTALED_EDIT_OVERLAYS) {
      const els = queryAllMatching(ownerDoc, spec.selector);
      for (const el of els) {
        if (!isDomNodeVisible(el)) continue;
        const { matched, info } = doesElementBelongToTarget(el, target, roots, {
          allowConvScopeMatch: Boolean(spec.allowConvScopeMatch),
          allowUnattributedSingleHost: canFallbackUnattributed,
        });
        if (!matched) continue;
        if (!canFallbackUnattributed && !info.hasExplicitDomOwner && !info.hasFiber) continue;
        return {
          blocked: true,
          kind: spec.kind,
          label: readDialogReadableLabel(el) || spec.label,
          element: el,
        };
      }
    }
  }

  return { blocked: false, kind: "", label: "", element: null };
}

export function extractCowriterDocHandoff(
  docId,
  conversationId,
  containerEl,
  { docKind = "", title = "", isActiveDoc = true } = {},
) {
  const cleanKind = String(docKind || "").trim().toLowerCase();
  if (cleanKind === "webpage") {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_webpage_iframe_not_supported",
      userMessage: "内嵌网页类型 FlowDoc 文档暂不支持移到独立窗口（无法保留网页实时状态），已取消操作。",
    };
  }
  const blocker = inspectCowriterBlockingState(containerEl, {
    docId,
    conversationId,
    docKind: cleanKind,
    isActiveDoc,
  });
  if (blocker.blocked) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_active_modal_blocked",
      blockerKind: blocker.kind,
      blockerLabel: blocker.label,
      userMessage: formatFlowdocBlockerMessage(blocker, "move"),
    };
  }
  const yjsExport = exportDocSessionUpdate(docId, conversationId);
  if (yjsExport && yjsExport.wsBufferedAmount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_ws_buffer_draining",
      userMessage: "文档仍有正在同步的内容，请稍等片刻后再移到独立窗口。",
    };
  }
  const scroller = containerEl?.querySelector?.(".cowriter-rich-editor-wrap, .paper-editor-scroll, .flowbase-scroll");
  const scrollTop = scroller ? Math.round(scroller.scrollTop || 0) : 0;
  return {
    ok: true,
    handoff: {
      kind: "cowriter",
      docId: String(docId || ""),
      docKind: cleanKind,
      title: String(title || ""),
      scrollTop,
      ...(yjsExport?.updateBase64 ? { yjsUpdateBase64: yjsExport.updateBase64 } : {}),
      pendingQueueBase64: Array.isArray(yjsExport?.pendingQueueBase64) ? yjsExport.pendingQueueBase64 : [],
      pendingQueueCount: Number(yjsExport?.pendingQueueCount || 0),
      updateCount: Number(yjsExport?.updateCount || 0),
      wsOpen: Boolean(yjsExport?.wsOpen),
    },
  };
}

export function applyCowriterDocHandoffBeforeMount(docId, conversationId, handoff) {
  if (!handoff || typeof handoff !== "object") return false;
  const hasUpdate = Boolean(handoff.yjsUpdateBase64);
  const hasQueue = Array.isArray(handoff.pendingQueueBase64) && handoff.pendingQueueBase64.length > 0;
  if (!hasUpdate && !hasQueue) return false;
  return seedDocSessionUpdate(docId, conversationId, handoff.yjsUpdateBase64 || "", handoff.pendingQueueBase64 || []);
}

export async function checkCowriterCloseSafety(
  docId,
  conversationId,
  containerEl,
  { docKind = "", isActiveDoc = true } = {},
) {
  const blocker = inspectCowriterBlockingState(containerEl, {
    docId,
    conversationId,
    docKind,
    isActiveDoc,
  });
  if (blocker.blocked) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_active_modal_blocked",
      blockerKind: blocker.kind,
      blockerLabel: blocker.label,
      userMessage: formatFlowdocBlockerMessage(blocker, "close"),
    };
  }
  const st = inspectDocSessionSyncState(docId, conversationId);
  if (!st.hasSession || st.readOnly) return { ok: true };

  // Unattached handoff queue still waiting for WS provider -> never allow closing!
  if (st.pendingHandoffQueueCount > 0 && !st.hasProvider) {
    return {
      ok: false,
      blocked: true,
      reason: "unsynced_handoff_queue",
      userMessage: "文档仍有尚未同步到服务器的本地改动，已阻止关闭标签页以防丢失内容。",
    };
  }

  // Drain pending outgoing queue / socket send buffer first
  if (st.pendingQueueCount > 0 || st.wsBufferedAmount > 0) {
    if (st.wsOpen && typeof st.flushQueue === "function") {
      try { st.flushQueue(); } catch (_e) {}
    }
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const cur = inspectDocSessionSyncState(docId, conversationId);
      if (cur.wsOpen && cur.pendingQueueCount > 0 && typeof cur.flushQueue === "function") {
        try { cur.flushQueue(); } catch (_e) {}
      }
      if (cur.pendingQueueCount === 0 && cur.wsBufferedAmount === 0) break;
    }
    const afterDrain = inspectDocSessionSyncState(docId, conversationId);
    if (afterDrain.pendingQueueCount > 0 || afterDrain.wsBufferedAmount > 0) {
      return {
        ok: false,
        blocked: true,
        reason: "unsynced_doc_changes",
        userMessage: "文档有尚未同步到服务器的本地改动（当前离线或网络不稳定），已阻止关闭标签页以防丢失内容。",
      };
    }
  }

  // Fail-closed snapshot flush check whenever local edits occurred or connection/sync is uncertain.
  const latest = inspectDocSessionSyncState(docId, conversationId);
  const needsConfirmedFlush = latest.updateCount > 0 || !latest.synced || !latest.wsOpen;
  if (typeof latest.flushSnapshot === "function") {
    let flushTimer = null;
    try {
      const result = await Promise.race([
        latest.flushSnapshot({ wsDrainTimeoutMs: 1500 }),
        new Promise((resolve) => {
          flushTimer = setTimeout(() => resolve(FLUSH_TIMEOUT_SENTINEL), 4000);
        }),
      ]);
      if (flushTimer) clearTimeout(flushTimer);
      if (result === FLUSH_TIMEOUT_SENTINEL || !result) {
        if (needsConfirmedFlush) {
          return {
            ok: false,
            blocked: true,
            reason: result === FLUSH_TIMEOUT_SENTINEL ? "flowdoc_flush_timeout" : "flowdoc_flush_failed",
            userMessage:
              result === FLUSH_TIMEOUT_SENTINEL
                ? "文档同步快照超时，无法确认本地改动已落库，已阻止关闭标签页。"
                : "文档同步快照失败，无法确认本地改动已落库，已阻止关闭标签页。",
          };
        }
      }
    } catch (_e) {
      if (flushTimer) clearTimeout(flushTimer);
      if (needsConfirmedFlush) {
        return {
          ok: false,
          blocked: true,
          reason: "flowdoc_flush_error",
          userMessage: "文档同步快照异常，已阻止关闭标签页以防丢失内容。",
        };
      }
    }
  } else if (latest.updateCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "flowdoc_flush_unavailable",
      userMessage: "文档同步通道未就绪，已阻止关闭标签页以防丢失本地改动。",
    };
  }
  return { ok: true };
}

/* ───────────────────────── FlowTask Real Editing Guard ───────────────────────── */

function classifyFlowtaskModal(el, ownerInfo = null) {
  if (!el || typeof el !== "object") return { kind: "modal", label: "" };
  const comps = ownerInfo?.componentNames;
  if (el.classList?.contains?.("edit-project-modal") || comps?.has?.("EditProjectModal")) {
    return { kind: "edit_project_modal", label: "项目设置" };
  }
  if (el.classList?.contains?.("delete-project-modal") || comps?.has?.("DeleteProjectModal")) {
    return { kind: "delete_project_modal", label: "删除项目" };
  }
  if (el.classList?.contains?.("add-member-modal") || comps?.has?.("AddProjectMemberModal")) {
    return { kind: "add_member_modal", label: readDialogReadableLabel(el) || "添加项目成员" };
  }
  if (el.classList?.contains?.("flow-chart-periodic-drop-dialog")) {
    return { kind: "periodic_drop_modal", label: "确认周期槽位" };
  }
  if (el.classList?.contains?.("chore-region-calendar-modal") || comps?.has?.("ChoreRegionCalendarModal")) {
    return { kind: "chore_calendar_modal", label: readDialogReadableLabel(el) || "周期日历" };
  }
  if (el.classList?.contains?.("node-json-modal") || comps?.has?.("NodeJsonModal")) {
    return { kind: "node_json_modal", label: "查看节点 JSON" };
  }
  if (comps?.has?.("EditCompletedTimeModal")) {
    return { kind: "task_completed_time_modal", label: "编辑完成时间" };
  }
  if (comps?.has?.("EditCreatorModal")) {
    return { kind: "task_creator_modal", label: "编辑委托人" };
  }
  if (comps?.has?.("ProjectSelectModal")) {
    return { kind: "project_select_modal", label: readDialogReadableLabel(el) || "选择项目" };
  }
  const heading = readDialogReadableLabel(el);
  if (heading === "编辑完成时间") return { kind: "task_completed_time_modal", label: heading };
  if (heading === "编辑委托人") return { kind: "task_creator_modal", label: heading };
  if (el.querySelector?.('input[placeholder*="搜索任务标题"]')) {
    return { kind: "task_pick_modal", label: "关联任务选择" };
  }
  if (el.querySelector?.('input[placeholder*="搜索用户"]')) {
    return { kind: "task_delegated_modal", label: "选择被委托人" };
  }
  return { kind: "modal", label: heading };
}

export function formatFlowtaskBlockerMessage(st, action = "move") {
  const verb = actionVerbFor(action);
  if (!st || !st.editing) return "";
  switch (st.blockerKind) {
    case "edit_project_modal":
      return `「项目设置」弹窗尚未关闭，请先保存或关闭后再${verb}。`;
    case "delete_project_modal":
      return `「删除项目」确认弹窗尚未关闭，请先确认或取消后再${verb}。`;
    case "add_member_modal":
      return `「${st.blockerLabel || "添加项目成员"}」弹窗尚未关闭，请先确认或关闭后再${verb}。`;
    case "project_select_modal":
      return `「${st.blockerLabel || "移动任务"}」弹窗尚未关闭，请先确认或取消后再${verb}。`;
    case "periodic_drop_modal":
      return `「确认周期槽位」弹窗尚未关闭，请先点击确定或取消后再${verb}。`;
    case "chore_calendar_modal":
      return `「${st.blockerLabel || "周期日历"}」弹窗尚未关闭，请先关闭后再${verb}。`;
    case "node_json_modal":
      return `「查看节点 JSON」弹窗尚未关闭，请先关闭后再${verb}。`;
    case "task_completed_time_modal":
      return `「编辑完成时间」弹窗尚未关闭，请先保存或取消后再${verb}。`;
    case "task_creator_modal":
      return `「编辑委托人」弹窗尚未关闭，请先保存或取消后再${verb}。`;
    case "task_delegated_modal":
      return `「选择被委托人」弹窗尚未关闭，请先完成选择或关闭后再${verb}。`;
    case "task_pick_modal":
      return `「关联任务选择」弹窗尚未关闭，请先完成选择或关闭后再${verb}。`;
    case "canvas_node_edit":
      return `正在画布中编辑任务标题，请先按 Enter 提交或按 Esc 取消后再${verb}。`;
    case "inspector_inline_edit":
      return `正在编辑任务详情内容，请先点空白处保存或按 Esc 取消后再${verb}。`;
    case "ime_composing":
      return `输入法正在组合输入，请先确认上屏或按 Esc 取消后再${verb}。`;
    case "focused_input":
      return `当前项目中有正在输入的内容尚未提交，请先完成输入或点空白处失焦后再${verb}。`;
    case "modal":
      if (st.blockerLabel) {
        return `「${st.blockerLabel}」弹窗尚未关闭，请先确认或关闭后再${verb}。`;
      }
      return `当前项目有尚未关闭的弹窗，请先关闭后再${verb}。`;
    default:
      return `当前 FlowTask 项目可能有正在编辑的内容或未关闭的弹窗，请先确认、取消或关闭后再${verb}。`;
  }
}

function isHarmlessPortalChrome(el) {
  if (!el || typeof el !== "object") return true;
  const role = String(el.getAttribute?.("role") || "").trim().toLowerCase();
  if (role === "tooltip" || role === "menu" || role === "status") return true;
  if (
    el.classList?.contains?.("tooltip-portal") ||
    el.classList?.contains?.("edge-tooltip") ||
    el.classList?.contains?.("coplanner-focus-toast") ||
    el.classList?.contains?.("aux-nav-notice")
  ) {
    return true;
  }
  return false;
}

function findOwnedPortaledTaskInspectorOverlay(ownerDoc, visibleRoots, target) {
  if (!ownerDoc?.body?.children) return null;
  const bodyChildren = Array.from(ownerDoc.body.children);
  for (const child of bodyChildren) {
    if (!child || child.nodeType !== 1) continue;
    if (visibleRoots.some((r) => r === child || (typeof r.contains === "function" && r.contains(child)))) {
      continue;
    }
    if (isNavigationTreeDrawer(child) || isHarmlessPortalChrome(child)) continue;
    if (!isDomNodeVisible(child)) continue;
    if (!isFixedOverlayElement(child)) continue;

    const { matched, info } = doesElementBelongToTarget(child, target, visibleRoots, {
      allowUnattributedSingleHost: false,
    });
    if (matched) {
      // Confirm it is actually an interactive modal overlay (not a passive floating tip)
      const isModalLike =
        Boolean(child.querySelector?.("input, textarea, select, [role='dialog'], [aria-modal='true']")) ||
        info.componentNames.has("EditCompletedTimeModal") ||
        info.componentNames.has("EditCreatorModal") ||
        info.componentNames.has("ChoreRegionCalendarModal") ||
        info.componentNames.has("EditProjectModal") ||
        info.componentNames.has("DeleteProjectModal") ||
        info.componentNames.has("NodeJsonModal") ||
        String(child.style?.zIndex || "") === "10000";
      if (isModalLike) {
        return classifyFlowtaskModal(child, info);
      }
    } else if (!info.hasFiber && !info.hasExplicitDomOwner && !hasMultipleWorkspaceHostsInDoc(ownerDoc)) {
      // Non-React synthetic DOM fallback for known TaskInspector portaled modals (e.g. EditCompletedTimeModal)
      const heading = readDialogReadableLabel(child);
      if (
        heading === "编辑完成时间" ||
        heading === "编辑委托人" ||
        child.querySelector?.('input[placeholder*="搜索任务标题"], input[placeholder*="搜索用户"]')
      ) {
        return classifyFlowtaskModal(child, info);
      }
    }
  }
  return null;
}

export function inspectFlowtaskEditingState(
  containerEl,
  {
    conversationId = "",
    projectId = "",
    extraContainers = [],
    isActiveProject = true,
    includePortals = true,
  } = {},
) {
  const roots = [containerEl, ...(Array.isArray(extraContainers) ? extraContainers : [])].filter(
    (el) => el && typeof el.querySelector === "function",
  );
  if (!roots.length) {
    return {
      editing: false,
      hasModal: false,
      inlineEditingDom: false,
      focusedEditableInside: false,
      blockerKind: "",
      blockerLabel: "",
    };
  }

  const visibleRoots = roots.filter((r) => isDomNodeVisible(r));
  const target = {
    conversationId: String(conversationId || "").trim(),
    projectId: String(projectId || "").trim(),
  };

  if (!visibleRoots.length) {
    // Even if the FlowTask host container is hidden (e.g., background aux tab during Close Window / Reclaim All),
    // check visible portaled modals in document.body that explicitly or via React Fiber belong to this host.
    const ownerDoc = roots[0]?.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (includePortals && ownerDoc && target.projectId) {
      for (const spec of FLOWTASK_PORTALED_MODALS) {
        for (const el of queryAllMatching(ownerDoc, spec.selector)) {
          if (!isDomNodeVisible(el)) continue;
          const { matched, info } = doesElementBelongToTarget(el, target, roots, {
            allowUnattributedSingleHost: false,
          });
          if (matched && (info.hasExplicitDomOwner || info.hasFiber)) {
            return {
              editing: true,
              hasModal: true,
              inlineEditingDom: false,
              focusedEditableInside: false,
              blockerKind: spec.kind,
              blockerLabel: readDialogReadableLabel(el) || spec.label,
            };
          }
        }
      }
    }
    return {
      editing: false,
      hasModal: false,
      inlineEditingDom: false,
      focusedEditableInside: false,
      blockerKind: "",
      blockerLabel: "",
    };
  }

  // Even for an INACTIVE project tab (isActiveProject === false), ALWAYS check modals explicitly
  // owned by this projectId (e.g. proj-2's open EditProjectModal while proj-1 is active!).
  if (!isActiveProject) {
    if (target.projectId) {
      for (const root of visibleRoots) {
        const modalCandidates = queryAllMatching(root, FLOWTASK_IN_CONTAINER_MODAL_SELECTOR);
        for (const el of modalCandidates) {
          if (isNavigationTreeDrawer(el) || !isDomNodeVisible(el)) continue;
          const info = resolveElementOwner(el, visibleRoots);
          if (
            info.projectId === target.projectId &&
            (!target.conversationId || !info.convId || info.convId === target.conversationId)
          ) {
            const cls = classifyFlowtaskModal(el, info);
            return {
              editing: true,
              hasModal: true,
              inlineEditingDom: false,
              focusedEditableInside: false,
              blockerKind: cls.kind,
              blockerLabel: cls.label,
            };
          }
        }
      }
      if (includePortals) {
        const ownerDoc = visibleRoots[0]?.ownerDocument || (typeof document !== "undefined" ? document : null);
        if (ownerDoc) {
          for (const spec of FLOWTASK_PORTALED_MODALS) {
            for (const el of queryAllMatching(ownerDoc, spec.selector)) {
              if (!isDomNodeVisible(el)) continue;
              const info = resolveElementOwner(el, visibleRoots);
              if (
                info.projectId === target.projectId &&
                (!target.conversationId || !info.convId || info.convId === target.conversationId)
              ) {
                return {
                  editing: true,
                  hasModal: true,
                  inlineEditingDom: false,
                  focusedEditableInside: false,
                  blockerKind: spec.kind,
                  blockerLabel: readDialogReadableLabel(el) || spec.label,
                };
              }
            }
          }
        }
      }
    }
    return {
      editing: false,
      hasModal: false,
      inlineEditingDom: false,
      focusedEditableInside: false,
      blockerKind: "",
      blockerLabel: "",
    };
  }

  let modalBlocker = null;
  for (const root of visibleRoots) {
    const modalCandidates = queryAllMatching(root, FLOWTASK_IN_CONTAINER_MODAL_SELECTOR);
    for (const el of modalCandidates) {
      if (isNavigationTreeDrawer(el)) continue;
      if (!isDomNodeVisible(el)) continue;
      const { matched, info } = doesElementBelongToTarget(el, target, visibleRoots);
      if (!matched) continue;
      modalBlocker = classifyFlowtaskModal(el, info);
      break;
    }
    if (modalBlocker) break;
  }

  const ownerDoc = visibleRoots[0]?.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (!modalBlocker && includePortals && ownerDoc) {
    for (const spec of FLOWTASK_PORTALED_MODALS) {
      const els = queryAllMatching(ownerDoc, spec.selector);
      for (const el of els) {
        if (!isDomNodeVisible(el)) continue;
        const { matched, info } = doesElementBelongToTarget(el, target, visibleRoots, {
          allowUnattributedSingleHost: true,
        });
        if (!matched) continue;
        modalBlocker = {
          kind: spec.kind,
          label: readDialogReadableLabel(el) || spec.label,
        };
        break;
      }
      if (modalBlocker) break;
    }
  }

  if (!modalBlocker && includePortals && ownerDoc) {
    modalBlocker = findOwnedPortaledTaskInspectorOverlay(ownerDoc, visibleRoots, target);
  }

  // Real FlowTask inline editing components & IME:
  // - EditableNode.jsx renders `.editable-node textarea` (with class `nowheel`)
  // - EditableText.jsx renders `<textarea class="et-edit ...">`
  let inlineKind = "";
  for (const root of visibleRoots) {
    if (
      root.getAttribute?.("data-aux-ime-composing") === "true" ||
      queryAllMatching(root, '[data-aux-ime-composing="true"]').some((el) => isDomNodeVisible(el))
    ) {
      inlineKind = "ime_composing";
      break;
    }
    const canvasEdits = queryAllMatching(root, ".editable-node textarea");
    if (canvasEdits.some((el) => !isNavigationTreeDrawer(el) && isDomNodeVisible(el))) {
      inlineKind = "canvas_node_edit";
      break;
    }
    const inspectorEdits = queryAllMatching(root, "textarea.et-edit");
    if (inspectorEdits.some((el) => !isNavigationTreeDrawer(el) && isDomNodeVisible(el))) {
      inlineKind = "inspector_inline_edit";
      break;
    }
  }
  const inlineEditingDom = Boolean(inlineKind);

  const activeEl = ownerDoc ? ownerDoc.activeElement : null;
  let focusedEditableInside = false;
  if (
    activeEl &&
    !isNavigationTreeDrawer(activeEl) &&
    isDomNodeVisible(activeEl) &&
    isEditableFormControl(activeEl)
  ) {
    if (visibleRoots.some((root) => typeof root.contains === "function" && root.contains(activeEl))) {
      const { matched } = doesElementBelongToTarget(activeEl, target, visibleRoots);
      focusedEditableInside = matched;
    } else if (includePortals) {
      // Focused editable control inside a portaled modal owned by this FlowTask host!
      const { matched } = doesElementBelongToTarget(activeEl, target, visibleRoots, {
        allowUnattributedSingleHost: false,
      });
      if (matched) {
        focusedEditableInside = true;
      }
    }
  }

  const activeModal = Boolean(modalBlocker);
  let blockerKind = "";
  let blockerLabel = "";
  if (activeModal) {
    blockerKind = modalBlocker.kind;
    blockerLabel = modalBlocker.label;
  } else if (inlineEditingDom) {
    blockerKind = inlineKind;
  } else if (focusedEditableInside) {
    blockerKind = "focused_input";
  }

  return {
    editing: activeModal || inlineEditingDom || focusedEditableInside,
    hasModal: activeModal,
    inlineEditingDom,
    focusedEditableInside,
    blockerKind,
    blockerLabel,
  };
}

export function extractFlowtaskHandoff(
  containerEl,
  {
    conversationId = "",
    projectId = "",
    title = "",
    activeSubTab = "",
    selectedTaskId = "",
    extraContainers = [],
    isActiveProject = true,
    includePortals = true,
  } = {},
) {
  const st = inspectFlowtaskEditingState(containerEl, {
    conversationId,
    projectId,
    extraContainers,
    isActiveProject,
    includePortals,
  });
  if (st.editing) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_editing_in_progress",
      blockerKind: st.blockerKind,
      blockerLabel: st.blockerLabel,
      userMessage: formatFlowtaskBlockerMessage(st, "move"),
    };
  }
  let resolvedTaskId = String(selectedTaskId || "").trim();
  if (!resolvedTaskId && containerEl && typeof containerEl.querySelector === "function") {
    const selectedNode = containerEl.querySelector(".react-flow__node.selected[data-id]");
    if (selectedNode) {
      resolvedTaskId = String(selectedNode.getAttribute("data-id") || "").trim();
    }
  }
  return {
    ok: true,
    handoff: {
      kind: "coplanner",
      projectId: String(projectId || ""),
      title: String(title || ""),
      ...(activeSubTab ? { activeSubTab: String(activeSubTab) } : {}),
      ...(resolvedTaskId ? { selectedTaskId: resolvedTaskId } : {}),
    },
  };
}
