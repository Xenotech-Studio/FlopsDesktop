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

import { ChangeSet } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { base64ToBytes, wrapKConvForWire } from "../flops-chat-ui/crypto/index.js";
import {
  consumeDocSessionUndoResetNotice,
  exportDocSessionUpdate,
  inspectDocSessionSyncState,
  isDocSessionMutatedWhileFrozen,
  markDocSessionCommitLockTerminal,
  markDocSessionInitialExportBaseline,
  seedDocSessionUpdate,
  setDocSessionCommitLock,
  setDocSessionReclaimFreeze,
} from "../flowdoc/cowriterDocSession.js";
import {
  clearFlowBaseUnconfirmedFailures,
  createFlowBaseCommitLockController,
  flowBaseApiFetch,
  getFlowBaseActivitySeq,
  getFlowBaseFailureSeq,
  inspectFlowBaseWriteState,
  subscribeFlowBaseWriteState,
  __resetFlowBaseWriteCoordinatorForTests,
} from "../flowdoc-editor-core/flowbase/flowBaseWriteCoordinator.js";
import {
  clearFlowtaskUnconfirmedFailures,
  createFlowtaskCommitLockController,
  getFlowtaskActivitySeq,
  getFlowtaskFailureSeq,
  inspectFlowtaskWriteState,
  subscribeFlowtaskWriteState,
  __resetFlowtaskWriteCoordinatorForTests,
} from "../flowtask-core/core/writeCoordinator.js";

/**
 * Explicit cross-window boundary notices for FlowDoc Yjs CRDT documents:
 * CRDT document state & unsynced offline queues transfer losslessly, while each
 * window's local Y.UndoManager undo/redo stack restarts from the handed-off snapshot.
 * Shown ONLY for non-read-only documents that actually have local edits / undo history.
 */
export const FLOWDOC_CROSS_WINDOW_UNDO_NOTICE =
  "文档已迁入当前窗口：正文内容已保留，跨窗口后本地撤销历史（Ctrl/Cmd+Z）将从当前状态重新累计。";
export const FLOWDOC_CROSS_WINDOW_UNDO_UNSYNCED_NOTICE =
  "文档已迁入当前窗口：正文与未同步改动已保留，跨窗口后本地撤销历史（Ctrl/Cmd+Z）将从当前状态重新累计。";

export {
  consumeDocSessionUndoResetNotice,
  setDocSessionReclaimFreeze as setCowriterDocReclaimFreeze,
  isDocSessionMutatedWhileFrozen as isCowriterDocMutatedWhileFrozen,
  markDocSessionInitialExportBaseline as markCowriterDocInitialExportBaseline,
  setDocSessionCommitLock as setCowriterDocCommitLock,
  markDocSessionCommitLockTerminal as markCowriterDocCommitLockTerminal,
  createFlowBaseCommitLockController,
  flowBaseApiFetch,
  getFlowBaseActivitySeq,
  getFlowBaseFailureSeq,
  inspectFlowBaseWriteState,
  clearFlowBaseUnconfirmedFailures,
  subscribeFlowBaseWriteState,
  createFlowtaskCommitLockController,
  getFlowtaskActivitySeq,
  getFlowtaskFailureSeq,
  inspectFlowtaskWriteState,
  clearFlowtaskUnconfirmedFailures,
  subscribeFlowtaskWriteState,
  __resetFlowBaseWriteCoordinatorForTests,
  __resetFlowtaskWriteCoordinatorForTests,
};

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

function isDocMutatingCodeMirrorArg(arg) {
  if (!arg || typeof arg !== "object") return false;
  if (Array.isArray(arg)) {
    return arg.some(isDocMutatingCodeMirrorArg);
  }
  // Transaction instance: check docChanged
  if (arg.docChanged === true) return true;
  // TransactionSpec: check `changes`
  if (arg.changes !== undefined && arg.changes !== null) return true;
  return false;
}

function isDocMutatingCodeMirrorDispatch(args) {
  for (const arg of args || []) {
    if (isDocMutatingCodeMirrorArg(arg)) return true;
  }
  return false;
}

function flattenCodeMirrorArgs(args) {
  const out = [];
  for (const arg of args || []) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        if (item !== undefined && item !== null) out.push(item);
      }
    } else if (arg !== undefined && arg !== null) {
      out.push(arg);
    }
  }
  return out;
}

function isRealCm6Transaction(item) {
  return Boolean(
    item &&
      typeof item === "object" &&
      item.startState &&
      item.changes &&
      typeof item.changes.map === "function" &&
      typeof item.changes.compose === "function",
  );
}

/**
 * Genuine data-source write lock for CodeMirror 6 `EditorView` during cross-window commit (G1a / H2 / H3):
 * - Intercepts ALL 3 CM6 mutation entry points: `view.dispatch(...)` (including official array
 *   overload `view.dispatch([tr])`), `view.setState(newState)` (used by `CocoderFileView.applyRemoteDoc`),
 *   and `view.update(transactions)`.
 * - During non-terminal verification, buffers doc-mutating ops and latches `mutatedWhileLocked`
 *   without mutating the editor buffer.
 * - On `unlock()`, replays ALL buffered ops losslessly using `@codemirror/state` `ChangeSet.map`
 *   composition so multiple pre-built `Transaction`s or shrinking `TransactionSpec`s built against
 *   the locked state NEVER throw `RangeError` or get silently dropped! Any unexpected replay error
 *   is surfaced (never silently swallowed).
 * - Once marked terminal (after main commits ownership), refuses all doc mutations across all 3
 *   entry points with `AUX_RECLAIM_COMMIT_LOCKED`.
 */
export function createCocoderCommitLockController() {
  let locked = false;
  let terminal = false;
  let mutatedWhileLocked = false;
  let lockedView = null;
  let origDispatch = null;
  let origSetState = null;
  let origUpdate = null;
  let lockedBaseState = null;
  let reentrantInternal = false;
  const deferredOps = [];
  const replayErrors = [];

  const detachWrappers = () => {
    const view = lockedView;
    const orig = {
      dispatch: origDispatch,
      setState: origSetState,
      update: origUpdate,
    };
    if (view) {
      if (origDispatch && view.dispatch !== origDispatch) {
        try { view.dispatch = origDispatch; } catch (_e) {}
      }
      if (origSetState && view.setState !== origSetState) {
        try { view.setState = origSetState; } catch (_e) {}
      }
      if (origUpdate && view.update !== origUpdate) {
        try { view.update = origUpdate; } catch (_e) {}
      }
    }
    lockedView = null;
    origDispatch = null;
    origSetState = null;
    origUpdate = null;
    return { view, orig };
  };

  const makeTerminalErr = () => {
    const err = new Error("CoCoder EditorView is locked after cross-window handoff commit");
    err.code = "AUX_RECLAIM_COMMIT_LOCKED";
    return err;
  };

  const callInternal = (fn, ...args) => {
    reentrantInternal = true;
    try {
      return fn(...args);
    } finally {
      reentrantInternal = false;
    }
  };

  return {
    lock(containerEl, { file = null, deviceName = "", terminal: nextTerminal = false } = {}) {
      locked = true;
      if (nextTerminal) {
        terminal = true;
        deferredOps.length = 0;
      }
      if (!lockedView && containerEl) {
        const scope = findCocoderViewScopeForFile(containerEl, file, { deviceName });
        const found = scope ? findCocoderEditorViewInScope(scope) : null;
        if (found?.view && typeof found.view.dispatch === "function") {
          const view = found.view;
          lockedView = view;
          lockedBaseState = view.state || null;
          origDispatch = view.dispatch.bind(view);
          origSetState = typeof view.setState === "function" ? view.setState.bind(view) : null;
          origUpdate = typeof view.update === "function" ? view.update.bind(view) : null;

          view.dispatch = (...args) => {
            if (!locked || reentrantInternal) return callInternal(origDispatch, ...args);
            if (!isDocMutatingCodeMirrorDispatch(args)) {
              return callInternal(origDispatch, ...args);
            }
            mutatedWhileLocked = true;
            if (terminal) {
              throw makeTerminalErr();
            }
            deferredOps.push({ kind: "dispatch", args });
            return undefined;
          };

          if (origSetState) {
            view.setState = (nextState) => {
              if (!locked || reentrantInternal) return callInternal(origSetState, nextState);
              mutatedWhileLocked = true;
              if (terminal) {
                throw makeTerminalErr();
              }
              deferredOps.push({ kind: "setState", state: nextState });
              return undefined;
            };
          }

          if (origUpdate) {
            view.update = (transactions) => {
              if (!locked || reentrantInternal) return callInternal(origUpdate, transactions);
              if (!isDocMutatingCodeMirrorArg(transactions)) {
                return callInternal(origUpdate, transactions);
              }
              mutatedWhileLocked = true;
              if (terminal) {
                throw makeTerminalErr();
              }
              deferredOps.push({
                kind: "update",
                transactions: Array.isArray(transactions) ? transactions.slice() : [transactions],
              });
              return undefined;
            };
          }
        }
      }
    },
    markTerminal() {
      locked = true;
      terminal = true;
      deferredOps.length = 0;
    },
    unlock() {
      if (terminal) return false;
      locked = false;
      mutatedWhileLocked = false;
      const baseStateInit = lockedBaseState;
      lockedBaseState = null;
      const { view, orig } = detachWrappers();
      const pending = deferredOps.splice(0, deferredOps.length);
      replayErrors.length = 0;

      if (pending.length > 0 && view && orig.dispatch) {
        const hasRealState = Boolean(
          baseStateInit &&
            baseStateInit.doc &&
            typeof baseStateInit.doc.length === "number" &&
            typeof baseStateInit.changes === "function" &&
            typeof baseStateInit.update === "function",
        );
        let curBaseState = hasRealState ? baseStateInit : null;
        let accChanges = hasRealState ? ChangeSet.empty(baseStateInit.doc.length) : null;

        const replayMappedFromBase = (changesFromBase, { selection = null, effects = null, scrollIntoView = false } = {}) => {
          const mappedChanges = changesFromBase.map(accChanges, false);
          const spec = { changes: mappedChanges };
          if (selection && typeof selection.map === "function") {
            const mirrorMap = accChanges.map(changesFromBase, true);
            spec.selection = selection.map(mirrorMap);
          }
          if (Array.isArray(effects) && effects.length > 0) {
            spec.effects = effects;
          }
          if (scrollIntoView) spec.scrollIntoView = true;
          orig.dispatch(spec);
          accChanges = accChanges.compose(mappedChanges);
        };

        for (const op of pending) {
          try {
            if (op.kind === "setState") {
              if (orig.setState) {
                orig.setState(op.state);
                if (
                  view.state?.doc &&
                  typeof view.state.doc.length === "number" &&
                  typeof view.state.changes === "function" &&
                  typeof view.state.update === "function"
                ) {
                  curBaseState = view.state;
                  accChanges = ChangeSet.empty(view.state.doc.length);
                }
              }
              continue;
            }

            if (!hasRealState || !curBaseState || !accChanges) {
              if (op.kind === "update" && orig.update) orig.update(op.transactions);
              else orig.dispatch(...(op.args || []));
              continue;
            }

            const rawArgs = op.kind === "update" ? [op.transactions] : (op.args || []);
            const isTxArray = rawArgs.length === 1 && Array.isArray(rawArgs[0]);
            const isSingleTx = rawArgs.length === 1 && isRealCm6Transaction(rawArgs[0]);

            // N1 Form A: view.dispatch(spec1, spec2, ...) — compose all specs into one Transaction
            // against curBaseState first (falling back to sequential:true on spec[1..] if caller
            // addressed post-spec1 offsets without setting sequential:true), then map onto live view.state!
            if (op.kind === "dispatch" && !isTxArray && !isSingleTx) {
              let compositeTr = null;
              try {
                compositeTr = curBaseState.update(...rawArgs);
              } catch (err) {
                if (rawArgs.length > 1) {
                  const seqSpecs = rawArgs.map((s, idx) =>
                    idx > 0 && s && typeof s === "object" && !isRealCm6Transaction(s)
                      ? { ...s, sequential: true }
                      : s,
                  );
                  compositeTr = curBaseState.update(...seqSpecs);
                } else {
                  throw err;
                }
              }
              if (compositeTr) {
                if (compositeTr.startState === view.state) {
                  orig.dispatch(compositeTr);
                  accChanges = accChanges.compose(compositeTr.changes);
                } else {
                  replayMappedFromBase(compositeTr.changes, {
                    selection: compositeTr.selection,
                    effects: compositeTr.effects,
                    scrollIntoView: compositeTr.scrollIntoView,
                  });
                }
              }
              continue;
            }

            // N1 Form B: Single Transaction or Array of Transactions (including chained [tr1, tr2]
            // where tr[i].startState === tr[i-1].state) -> compose maximal chains starting from
            // curBaseState and map cleanly across accChanges via ChangeSet.map!
            const txList = isTxArray ? flattenCodeMirrorArgs([rawArgs[0]]) : rawArgs;
            let idx = 0;
            while (idx < txList.length) {
              const first = txList[idx];
              if (!isRealCm6Transaction(first)) {
                if (first && typeof first === "object" && first.changes !== undefined && first.changes !== null) {
                  const tr = curBaseState.update(first);
                  if (tr.startState === view.state) {
                    orig.dispatch(tr);
                    accChanges = accChanges.compose(tr.changes);
                  } else {
                    replayMappedFromBase(tr.changes, {
                      selection: tr.selection,
                      effects: tr.effects,
                      scrollIntoView: tr.scrollIntoView,
                    });
                  }
                } else {
                  orig.dispatch(first);
                }
                idx += 1;
                continue;
              }

              const chain = [first];
              let prevState = first.state;
              idx += 1;
              while (idx < txList.length && isRealCm6Transaction(txList[idx]) && txList[idx].startState === prevState) {
                chain.push(txList[idx]);
                prevState = txList[idx].state;
                idx += 1;
              }

              let chainChanges = chain[0].changes;
              let chainEffects = Array.isArray(chain[0].effects) ? chain[0].effects.slice() : [];
              let chainSelection = chain[0].selection || null;
              let chainScroll = Boolean(chain[0].scrollIntoView);
              for (let c = 1; c < chain.length; c += 1) {
                const t = chain[c];
                chainChanges = chainChanges.compose(t.changes);
                if (t.selection) {
                  chainSelection = t.selection;
                } else if (chainSelection && typeof chainSelection.map === "function") {
                  chainSelection = chainSelection.map(t.changes);
                }
                if (Array.isArray(t.effects) && t.effects.length > 0) {
                  chainEffects = chainEffects.concat(t.effects);
                }
                if (t.scrollIntoView) chainScroll = true;
              }

              if (chain[0].startState === view.state) {
                if (op.kind === "update" && orig.update) orig.update(chain);
                else orig.dispatch(chain.length === 1 ? chain[0] : chain);
                accChanges = accChanges.compose(chainChanges);
              } else {
                replayMappedFromBase(chainChanges, {
                  selection: chainSelection,
                  effects: chainEffects,
                  scrollIntoView: chainScroll,
                });
              }
            }
          } catch (err) {
            replayErrors.push(err);
            console.error("[aux] CoCoder commit-lock unlock replay failed:", err);
          }
        }
      }
      return replayErrors.length === 0;
    },
    wasMutatedWhileLocked() {
      return Boolean(mutatedWhileLocked || deferredOps.length > 0);
    },
    getReplayErrors() {
      return replayErrors.slice();
    },
    isLocked() {
      return Boolean(locked);
    },
    destroy() {
      locked = false;
      terminal = false;
      mutatedWhileLocked = false;
      lockedBaseState = null;
      deferredOps.length = 0;
      replayErrors.length = 0;
      detachWrappers();
    },
  };
}

/**
 * Lightweight DOM & Portal mutation watcher for hosts without a single in-memory CRDT/CM6 model
 * (e.g. non-Yjs FlowBase views and FlowTask project hosts). Detects any DOM/attribute/portal/input
 * mutation occurring while commit-locked so final verification fails closed (`stale_during_reclaim`)
 * and preserves the aux window safely.
 */
export function createDomMutationCommitLockController() {
  let locked = false;
  let terminal = false;
  let mutatedWhileLocked = false;
  let observer = null;
  let bodyObserver = null;
  let watchedContainer = null;
  const onDomMutate = () => {
    if (locked) mutatedWhileLocked = true;
  };
  const detachObservers = () => {
    try { observer?.disconnect?.(); } catch (_e) {}
    try { bodyObserver?.disconnect?.(); } catch (_e) {}
    observer = null;
    bodyObserver = null;
    if (watchedContainer) {
      try { watchedContainer.removeEventListener?.("input", onDomMutate, true); } catch (_e) {}
      try { watchedContainer.removeEventListener?.("change", onDomMutate, true); } catch (_e) {}
      watchedContainer = null;
    }
  };
  return {
    lock(containerEl, { terminal: nextTerminal = false } = {}) {
      locked = true;
      if (nextTerminal) terminal = true;
      if (!observer && containerEl && typeof MutationObserver !== "undefined") {
        watchedContainer = containerEl;
        try {
          observer = new MutationObserver(() => {
            if (locked) mutatedWhileLocked = true;
          });
          observer.observe(containerEl, {
            subtree: true,
            childList: true,
            attributes: true,
            characterData: true,
          });
        } catch (_e) {}
        try {
          const doc = containerEl.ownerDocument || (typeof document !== "undefined" ? document : null);
          if (doc?.body) {
            bodyObserver = new MutationObserver(() => {
              if (locked) mutatedWhileLocked = true;
            });
            bodyObserver.observe(doc.body, { childList: true });
          }
        } catch (_e) {}
        try { containerEl.addEventListener?.("input", onDomMutate, true); } catch (_e) {}
        try { containerEl.addEventListener?.("change", onDomMutate, true); } catch (_e) {}
      }
    },
    markMutated() {
      if (locked) mutatedWhileLocked = true;
    },
    markTerminal() {
      locked = true;
      terminal = true;
    },
    unlock() {
      if (terminal) return false;
      locked = false;
      mutatedWhileLocked = false;
      detachObservers();
      return true;
    },
    wasMutatedWhileLocked() {
      // N2: Synchronously drain MutationObserver queues (`takeRecords()`) so same-tick DOM
      // mutations occurring right before the synchronous pre-sendSync sweep are NEVER missed!
      if (locked) {
        try {
          const r1 = observer?.takeRecords?.();
          if (Array.isArray(r1) && r1.length > 0) mutatedWhileLocked = true;
        } catch (_e) {}
        try {
          const r2 = bodyObserver?.takeRecords?.();
          if (Array.isArray(r2) && r2.length > 0) mutatedWhileLocked = true;
        } catch (_e) {}
      }
      return Boolean(mutatedWhileLocked);
    },
    isLocked() {
      return Boolean(locked);
    },
    destroy() {
      locked = false;
      terminal = false;
      mutatedWhileLocked = false;
      detachObservers();
    },
  };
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
    selector: '[data-aux-modal-kind="visual_edit"], .flowdoc-visual-panel',
    kind: "visual_edit",
    label: "可视化代码编辑面板",
  },
  {
    selector: '[data-aux-modal-kind="equation_edit"], .flowdoc-equation-popover',
    kind: "equation_edit",
    label: "公式编辑框",
  },
  {
    selector: '[data-aux-modal-kind="webpage_config"], .cowriter-webpage-config-modal',
    kind: "webpage_config",
    label: "配置网页",
  },
  {
    selector: '[data-aux-modal-kind="feishu_sync"], .feishu-sync-modal',
    kind: "feishu_sync",
    label: "飞书同步",
  },
  {
    selector: '[data-aux-tree-delete-dialog="true"], .confirm-dialog-modal.fdt-delete-dialog',
    kind: "tree_delete_dialog",
    label: "删除确认",
  },
];

const FLOWDOC_IN_CONTAINER_DIALOG_SELECTOR =
  '[data-aux-modal-kind="paper_pdf_menu"], [data-aux-modal-kind="paper_retranslate_confirm"], .paper-pdf-menu-dialog, .paper-html-translate-confirm-dialog, [aria-modal="true"]:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])';

const FLOWTASK_IN_CONTAINER_MODAL_SELECTOR =
  '[data-aux-modal-kind="edit_project_modal"], [data-aux-modal-kind="delete_project_modal"], [data-aux-modal-kind="add_member_modal"], [data-aux-modal-kind="project_select_modal"], [data-aux-modal-kind="node_json_modal"], [data-aux-modal-kind="periodic_drop_modal"], [data-aux-modal-kind="chore_calendar_modal"], .edit-project-modal, .delete-project-modal, .add-member-modal, .node-json-modal, .flow-chart-periodic-drop-dialog, .chore-region-calendar-modal, .modal-overlay > .modal-content, .ftc-modal, .ftc-dialog, [aria-modal="true"]:not([aria-hidden="true"]), [role="dialog"]:not([aria-hidden="true"]), [role="alertdialog"]:not([aria-hidden="true"])';

const FLOWTASK_PORTALED_MODALS = [
  {
    selector: '[data-aux-modal-kind="edit_project_modal"], .edit-project-modal',
    kind: "edit_project_modal",
    label: "项目设置",
  },
  {
    selector: '[data-aux-modal-kind="delete_project_modal"], .delete-project-modal',
    kind: "delete_project_modal",
    label: "删除项目",
  },
  {
    selector: '[data-aux-modal-kind="add_member_modal"], .add-member-modal',
    kind: "add_member_modal",
    label: "添加项目成员",
  },
  {
    selector: '[data-aux-modal-kind="project_select_modal"]',
    kind: "project_select_modal",
    label: "选择项目",
  },
  {
    selector: '[data-aux-modal-kind="periodic_drop_modal"], .flow-chart-periodic-drop-dialog',
    kind: "periodic_drop_modal",
    label: "确认周期槽位",
  },
  {
    selector: '[data-aux-modal-kind="chore_calendar_modal"], .chore-region-calendar-modal',
    kind: "chore_calendar_modal",
    label: "周期日历",
  },
  {
    selector: '[data-aux-modal-kind="node_json_modal"], .node-json-modal',
    kind: "node_json_modal",
    label: "查看节点 JSON",
  },
  {
    selector: '[data-aux-modal-kind="task_completed_time_modal"]',
    kind: "task_completed_time_modal",
    label: "编辑完成时间",
  },
  {
    selector: '[data-aux-modal-kind="task_creator_modal"]',
    kind: "task_creator_modal",
    label: "编辑委托人",
  },
  {
    selector: '[data-aux-modal-kind="task_delegated_modal"]',
    kind: "task_delegated_modal",
    label: "选择被委托人",
  },
  {
    selector: '[data-aux-modal-kind="task_pick_modal"]',
    kind: "task_pick_modal",
    label: "关联任务选择",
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

function isEditableTextControl(el, { allowSelect = false } = {}) {
  if (!el || typeof el !== "object") return false;
  if (el.readOnly || el.disabled) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "SELECT") return Boolean(allowSelect);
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

function inferConversationIdFromRoots(roots = []) {
  for (const r of roots) {
    if (!r || typeof r !== "object") continue;
    const direct = typeof r.getAttribute === "function" ? String(r.getAttribute("data-aux-owner-conv") || "").trim() : "";
    if (direct) return direct;
    const ancestor = typeof r.closest === "function" ? r.closest("[data-aux-owner-conv]") : null;
    const ancVal = ancestor ? String(ancestor.getAttribute("data-aux-owner-conv") || "").trim() : "";
    if (ancVal) return ancVal;
    const child = typeof r.querySelector === "function" ? r.querySelector("[data-aux-owner-conv]") : null;
    const childVal = child ? String(child.getAttribute("data-aux-owner-conv") || "").trim() : "";
    if (childVal) return childVal;
  }
  return "";
}

/**
 * Pure explicit DOM ownership resolver (ZERO dependency on React private Fiber internals
 * or Terser-mangled function names).
 */
function resolveElementOwner(el, roots = []) {
  const validRoots = Array.isArray(roots) ? roots.filter(Boolean) : [];
  let convId = "";
  let docId = "";
  let docIds = [];
  let projectId = "";
  let hasExplicitDomOwner = false;
  let domInsideRoot = false;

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

  return {
    convId,
    docId,
    docIds,
    projectId,
    hasExplicitDomOwner,
    domInsideRoot,
  };
}

/**
 * Evaluates whether a modal/overlay belongs to `target` using ONLY stable explicit DOM
 * identity attributes (`data-aux-owner-*`) + DOM containment, with conservative fail-closed
 * protection for unattributed orphan editing portals on active visible hosts!
 *
 * Returns `{ matched, uncertainOwner, info }`:
 *  - Explicit foreign owner mismatch -> `{ matched: false }` (never cross-contaminates!)
 *  - Inside `roots` with no foreign mismatch -> `{ matched: true, uncertainOwner: false }`
 *  - Outside `roots` (portal) with explicit matching owner -> `{ matched: true, uncertainOwner: false }`
 *  - Outside `roots` (portal) with NO explicit owner attributes at all:
 *      - If `failClosedOnUnknownOwner` is true (active visible host) -> `{ matched: true, uncertainOwner: true }`
 *      - Else (inactive/hidden host) -> `{ matched: false, uncertainOwner: true }`
 */
function evaluateModalOwnership(
  el,
  target = {},
  roots = [],
  { failClosedOnUnknownOwner = false, knownInsideRoot = false } = {},
) {
  const info = resolveElementOwner(el, roots);
  const targetConv = String(target.conversationId || "").trim();
  const targetDoc = String(target.docId || "").trim();
  const targetProj = String(target.projectId || "").trim();

  // 1) Hard mismatch checks: explicit foreign owner NEVER leaks across conversations, docs, or projects.
  if (targetConv && info.convId && info.convId !== targetConv) {
    return { matched: false, uncertainOwner: false, info };
  }
  if (targetDoc) {
    if (info.docId && info.docId !== targetDoc) {
      return { matched: false, uncertainOwner: false, info };
    }
    if (info.docIds.length > 0 && !info.docIds.includes(targetDoc)) {
      return { matched: false, uncertainOwner: false, info };
    }
  }
  if (targetProj && info.projectId && info.projectId !== targetProj) {
    return { matched: false, uncertainOwner: false, info };
  }

  // 2) Element lives directly inside one of our DOM containers and didn't mismatch explicit owner.
  if (knownInsideRoot || info.domInsideRoot) {
    return { matched: true, uncertainOwner: false, info };
  }

  // 3) Element lives OUTSIDE roots (portaled to document.body) WITH explicit DOM owner attributes.
  if (info.hasExplicitDomOwner) {
    const convMatched = Boolean(targetConv && info.convId && info.convId === targetConv);
    const docMatched = Boolean(
      targetDoc &&
      ((info.docId && info.docId === targetDoc) ||
        (info.docIds.length > 0 && info.docIds.includes(targetDoc))),
    );
    const projMatched = Boolean(targetProj && info.projectId && info.projectId === targetProj);

    if (docMatched || projMatched) {
      return { matched: true, uncertainOwner: false, info };
    }
    // If the portal only carries convId (no docId/docIds/projectId) and convId matches:
    if (convMatched && !info.docId && !info.projectId && !info.docIds.length) {
      return { matched: true, uncertainOwner: false, info };
    }
    // If target didn't supply docId/projectId/convId to disambiguate, fall back to failClosedOnUnknownOwner:
    const targetMissingExpectedId =
      (Boolean(info.docId || info.docIds.length) && !targetDoc) ||
      (Boolean(info.projectId) && !targetProj) ||
      (Boolean(info.convId) && !targetConv && !docMatched && !projMatched);
    if (targetMissingExpectedId && failClosedOnUnknownOwner) {
      return { matched: true, uncertainOwner: true, info };
    }
    return { matched: false, uncertainOwner: false, info };
  }

  // 4) Portaled editing modal with ZERO explicit owner attributes (orphan / separate root / unattributed):
  // Conservative fail-closed when checking an active visible workspace so unsaved edits are NEVER silently dropped!
  if (failClosedOnUnknownOwner) {
    return { matched: true, uncertainOwner: true, info };
  }
  return { matched: false, uncertainOwner: true, info };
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
  if (blocker.uncertainOwner) {
    const name = blocker.label ? `「${blocker.label}」` : "";
    return `检测到尚未关闭的${name}弹窗（暂无法确认归属），为防丢失编辑内容已暂停操作，请先关闭后再${verb}。`;
  }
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
    case "flowbase_saving": {
      const targetName = blocker.label ? `「${blocker.label}」` : "多维表";
      return `${targetName}正在保存更改，请稍候片刻后再${verb}。`;
    }
    case "flowbase_dirty": {
      const targetName = blocker.label ? `「${blocker.label}」` : "多维表";
      return `${targetName}有尚未保存的更改，请先点击「保存」后再${verb}。`;
    }
    case "flowbase_dialog":
      if (blocker.label) {
        return `「${blocker.label}」弹窗尚未关闭，请先保存或关闭后再${verb}。`;
      }
      return `表格配置弹窗尚未关闭，请先保存或关闭后再${verb}。`;
    case "flowbase_inline_edit":
      return `表格中有正在编辑的单元格或重命名输入框，请先按 Enter 保存或按 Esc 取消后再${verb}。`;
    case "ime_composing":
      return `输入法正在组合输入，请先确认上屏或按 Esc 取消后再${verb}。`;
    case "embedded_subdoc":
      return `当前正在查看或编辑内嵌子文档，暂不支持无损跨窗迁移，请先切回主文档或保留在当前窗口后再${verb}。`;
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

  // 1) Explicit stable semantic markers from FlowBaseView / AppView
  const explicit = queryAllMatching(
    scopeEl,
    '[data-aux-modal-kind="flowbase_field_dialog"], [data-aux-modal-kind="flowbase_field_panel"], [data-aux-modal-kind="flowbase_icon_picker"]',
  );
  for (const el of explicit) {
    if (isNavigationTreeDrawer(el) || !isDomNodeVisible(el)) continue;
    const mk = String(el.getAttribute?.("data-aux-modal-kind") || "");
    const fallbackLabel =
      mk === "flowbase_field_panel"
        ? "字段配置"
        : mk === "flowbase_icon_picker"
          ? "选择图标"
          : "字段编辑";
    const textHead = String(el.textContent || "").slice(0, 40);
    const matchedTitle = textHead.match(/(新增字段|编辑字段|字段配置|选择图标)/);
    return {
      blocked: true,
      kind: "flowbase_dialog",
      label: matchedTitle ? matchedTitle[1] : readDialogReadableLabel(el) || fallbackLabel,
      element: el,
    };
  }

  // 2) Fallback inside FlowBase ONLY (never runs on rich-text docs so .toolbar is NEVER matched!)
  const divs = queryAllMatching(scopeEl, "div");
  for (const div of divs) {
    if (isNavigationTreeDrawer(div)) continue;
    if (!isDomNodeVisible(div)) continue;
    if (!isFixedOverlayElement(div)) continue;
    if (
      div.classList?.contains?.("cowriter-doc-floating-bar") ||
      div.classList?.contains?.("coplanner-focus-toast") ||
      div.classList?.contains?.("toolbar")
    ) {
      continue;
    }
    const hasForm = Boolean(
      div.querySelector?.(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea',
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

function hasImeComposingInScope(scopeEl, containerEl) {
  const candidates = [scopeEl, containerEl].filter(Boolean);
  for (const root of candidates) {
    if (root.getAttribute?.("data-aux-ime-composing") === "true" && isDomNodeVisible(root)) {
      return true;
    }
  }
  if (scopeEl && queryAllMatching(scopeEl, '[data-aux-ime-composing="true"]').some((el) => isDomNodeVisible(el))) {
    return true;
  }
  return false;
}

function findFlowdocInlineOrTitleBlocker(scopeEl, containerEl, ownerDoc, { docKind = "" } = {}) {
  if (!scopeEl || !isDomNodeVisible(scopeEl)) return null;

  // 1) Active IME composition inside this doc scope (or AuxFlowDocItemHost wrapper)
  if (hasImeComposingInScope(scopeEl, containerEl)) {
    return { blocked: true, kind: "ime_composing", label: "输入法组合输入", element: scopeEl };
  }

  // 1b) Embedded subdocument active (`subdocYdoc` / `subdocProvider` are per-mount & outside cowriterDocSession POOL):
  // Fail-closed so unpooled subdoc edits/sessions are NEVER silently dropped on window transfer/reclaim!
  const hasActiveSubdoc =
    scopeEl.getAttribute?.("data-aux-subdoc-active") === "true" ||
    queryAllMatching(
      scopeEl,
      '[data-aux-subdoc-active="true"], .cowriter-doc-pane-body--subdoc, .paper-subdoc-embed, .flowbase-subdoc-embed',
    ).some((el) => !isNavigationTreeDrawer(el) && isDomNodeVisible(el));
  if (hasActiveSubdoc) {
    return { blocked: true, kind: "embedded_subdoc", label: "内嵌子文档", element: scopeEl };
  }

  // 2) EditableTitle saving / dirty (title does NOT sync via Yjs; blur triggers async HTTP save).
  // Idle focus with zero edits (data-editable-title-editing="true" without dirty="true") does NOT over-block!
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
    isDomNodeVisible(activeEl) &&
    activeEl.classList?.contains?.("doc-title-display")
  ) {
    // React EditableTitle sets data-editable-title-managed="true" (and data-editable-title-dirty="true" on edit).
    // Only block uninstrumented legacy .doc-title-display without data-editable-title-managed/editing attribute.
    const hasReactInstrument =
      activeEl.getAttribute?.("data-editable-title-managed") === "true" ||
      activeEl.getAttribute?.("data-editable-title-editing") === "true";
    if (!hasReactInstrument) {
      return { blocked: true, kind: "title_editing", label: "文档标题", element: activeEl };
    }
  }

  // 3) ImageCropOverlay active local draftCrop
  const crops = queryAllMatching(scopeEl, '[data-aux-modal-kind="image_crop"], .image-crop-overlay');
  for (const crop of crops) {
    if (isDomNodeVisible(crop)) {
      return { blocked: true, kind: "image_crop", label: "图片裁剪", element: crop };
    }
  }

  // 4) FlowBase (non-Yjs) field/config dialog + unsaved dashboard/app dirty state + inline cell/rename edits.
  // STRICTLY gated to FlowBase so rich-text .toolbar (position:fixed + <select>) is NEVER misclassified!
  const isFlowbase =
    String(docKind || "").trim().toLowerCase() === "flowbase" ||
    Boolean(scopeEl.classList?.contains?.("flowbase-view")) ||
    Boolean(
      scopeEl.querySelector?.(
        ".flowbase-view, .flowbase-scroll, [data-aux-flowbase-dirty], [data-aux-flowbase-saving], [data-aux-flowbase-inline-edit]",
      ),
    );

  if (isFlowbase) {
    const fixedDlg = findFlowbaseFixedDialogInside(scopeEl);
    if (fixedDlg) return fixedDlg;

    const fbSaving = queryAllMatching(scopeEl, '[data-aux-flowbase-saving="true"]');
    for (const el of fbSaving) {
      if (!isNavigationTreeDrawer(el) && isDomNodeVisible(el)) {
        return {
          blocked: true,
          kind: "flowbase_saving",
          label: String(el.getAttribute?.("data-aux-flowbase-dirty-label") || "").trim() || "多维表",
          element: el,
        };
      }
    }

    const fbDirty = queryAllMatching(scopeEl, '[data-aux-flowbase-dirty="true"]');
    for (const el of fbDirty) {
      if (!isNavigationTreeDrawer(el) && isDomNodeVisible(el)) {
        return {
          blocked: true,
          kind: "flowbase_dirty",
          label: String(el.getAttribute?.("data-aux-flowbase-dirty-label") || "").trim() || "多维表",
          element: el,
        };
      }
    }

    const explicitInline = queryAllMatching(scopeEl, '[data-aux-flowbase-inline-edit="true"]');
    for (const el of explicitInline) {
      if (!isNavigationTreeDrawer(el) && isDomNodeVisible(el)) {
        return { blocked: true, kind: "flowbase_inline_edit", label: "表格编辑", element: el };
      }
    }

    const inlineCells = queryAllMatching(
      scopeEl,
      'td [contenteditable="true"], td [contenteditable=""], td input, td textarea',
    );
    for (const el of inlineCells) {
      if (isNavigationTreeDrawer(el) || !isDomNodeVisible(el)) continue;
      if (el.tagName === "INPUT" && !isEditableTextControl(el)) continue;
      return { blocked: true, kind: "flowbase_inline_edit", label: "表格编辑", element: el };
    }

    // Focused text input / textarea inside FlowBase (deliberately excludes toolbar filter <select>!)
    if (
      activeEl &&
      typeof scopeEl.contains === "function" &&
      scopeEl.contains(activeEl) &&
      !isNavigationTreeDrawer(activeEl) &&
      isDomNodeVisible(activeEl) &&
      isEditableTextControl(activeEl, { allowSelect: false }) &&
      activeEl.getAttribute?.("data-slate-editor") !== "true" &&
      !activeEl.classList?.contains?.("doc-title-display")
    ) {
      return { blocked: true, kind: "flowbase_inline_edit", label: "表格编辑", element: activeEl };
    }
  }

  return null;
}

/**
 * Synchronous pre-blur snapshot helper for FlowDoc tab pointerdown:
 * Captures loss-prone inline states (EditableTitle dirty/saving, FlowBase inline edit/dialog,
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
  const hit = findFlowdocInlineOrTitleBlocker(scopeEl, containerEl, ownerDoc, { docKind });
  if (hit) return hit;
  return { blocked: false, kind: "", label: "", element: null };
}

export function inspectCowriterBlockingState(
  containerEl,
  { docId = "", conversationId = "", docKind = "", isActiveDoc = true } = {},
) {
  const ownerDoc = containerEl?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const scopeEl = findTargetDocScope(containerEl, docId);
  const roots = [scopeEl, containerEl].filter(Boolean);
  const resolvedConvId = String(conversationId || "").trim() || inferConversationIdFromRoots(roots);
  const target = {
    conversationId: resolvedConvId,
    docId: String(docId || "").trim(),
  };
  const containerVisible = containerEl ? isDomNodeVisible(containerEl) : false;
  const scopeVisible = scopeEl ? isDomNodeVisible(scopeEl) : false;

  // 1) Visible dialogs directly inside the document scope (ignoring hidden layers & directory tree drawer)
  if (scopeEl && scopeVisible) {
    const candidates = queryAllMatching(scopeEl, FLOWDOC_IN_CONTAINER_DIALOG_SELECTOR);
    for (const el of candidates) {
      if (isNavigationTreeDrawer(el)) continue;
      if (!isDomNodeVisible(el)) continue;
      const { matched } = evaluateModalOwnership(el, target, roots, {
        failClosedOnUnknownOwner: false,
        knownInsideRoot: true,
      });
      if (!matched) continue;
      const mk = String(el.getAttribute?.("data-aux-modal-kind") || "");
      if (mk === "paper_pdf_menu" || el.classList?.contains?.("paper-pdf-menu-dialog")) {
        return { blocked: true, kind: "paper_pdf_menu", label: "论文 PDF", element: el };
      }
      if (mk === "paper_retranslate_confirm" || el.classList?.contains?.("paper-html-translate-confirm-dialog")) {
        return { blocked: true, kind: "paper_retranslate_confirm", label: "重新翻译", element: el };
      }
      const label = readDialogReadableLabel(el);
      return { blocked: true, kind: "dialog", label, element: el };
    }

    // 2) Active title dirty/saving, IME composition, image crop, and FlowBase dialogs/inline edits
    const inlineBlocker = findFlowdocInlineOrTitleBlocker(scopeEl, containerEl, ownerDoc, { docKind });
    if (inlineBlocker) return inlineBlocker;
  }

  // 3) Known FlowDoc editing overlays rendered via createPortal(..., document.body).
  // Strictly scoped by explicit DOM data-aux-owner-* attributes; conservative fail-closed on
  // unattributed orphan editing portals when checking an active visible doc!
  if (ownerDoc) {
    const failClosed = Boolean(isActiveDoc && (!containerEl || containerVisible));
    for (const spec of FLOWDOC_PORTALED_EDIT_OVERLAYS) {
      const els = queryAllMatching(ownerDoc, spec.selector);
      for (const el of els) {
        if (!isDomNodeVisible(el)) continue;
        const { matched, uncertainOwner } = evaluateModalOwnership(el, target, roots, {
          failClosedOnUnknownOwner: failClosed,
        });
        if (!matched) continue;
        return {
          blocked: true,
          kind: spec.kind,
          label: readDialogReadableLabel(el) || spec.label,
          uncertainOwner: Boolean(uncertainOwner),
          element: el,
        };
      }
    }
  }

  return { blocked: false, kind: "", label: "", element: null };
}

export function evaluateFlowBaseWriteBlocker(
  docId,
  { action = "reclaim", requireRegisteredHost = false } = {},
) {
  const cleanAction = action === "reclaim" || action === "transfer" || action === "close" ? action : "move";
  const verb = actionVerbFor(cleanAction);
  const ws = inspectFlowBaseWriteState({ docId });
  if (ws.opaqueSurface === "subdoc") {
    return {
      ok: false,
      blocked: true,
      reason: "flowbase_embedded_subdoc_active",
      userMessage: `多维表当前正打开内嵌子文档，暂不支持无损跨窗校验，已安全保留在当前窗口，请先切回数据表或仪表盘后再${verb}。`,
    };
  }
  if (ws.opaqueSurface === "app_view") {
    return {
      ok: false,
      blocked: true,
      reason: "flowbase_app_view_active",
      userMessage: `多维表当前正处于自定义应用页面（内含应用内部运行态），为防丢失页面状态已安全保留在当前窗口，请先切回数据表或仪表盘后再${verb}。`,
    };
  }
  if (ws.mutatedWhileLocked) {
    return {
      ok: false,
      blocked: true,
      reason: "stale_during_reclaim",
      userMessage: "收回锁定期间多维表收到异步写入或编辑，已安全保留当前窗口以防丢失改动。",
    };
  }
  if (ws.inFlightCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "flowbase_writes_in_flight",
      userMessage: `多维表有修改正在保存到服务器，请稍候保存完成后再${verb}。`,
    };
  }
  if (ws.unconfirmedFailureCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "flowbase_unconfirmed_write_failure",
      userMessage: `多维表存在未确认保存成功的修改，为防丢失改动已安全保留当前窗口，请重试保存或刷新确认后再${verb}。`,
    };
  }
  if (ws.dirtyCount > 0) {
    const label = ws.dirtyLabels.length ? `（${ws.dirtyLabels.join("、")}）` : "";
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_active_modal_blocked",
      blockerKind: "flowbase_dirty",
      blockerLabel: ws.dirtyLabels[0] || "多维表",
      userMessage: `多维表${label}存在未保存的编辑或正在进行的操作，请先保存或完成后再${verb}。`,
    };
  }
  if (requireRegisteredHost && !ws.hasRegisteredHost) {
    return {
      ok: false,
      blocked: true,
      reason: "flowbase_commit_lock_unsupported",
      userMessage:
        "多维表（FlowBase）在辅助窗口内暂不支持无损跨窗校验，为防丢失未落盘的异步修改，已安全保留在当前窗口（请保留在当前窗口继续使用，确认所有修改均已保存后再行处理）。",
    };
  }
  return null;
}

export function evaluateFlowtaskWriteBlocker(
  projectId,
  { action = "reclaim", requireRegisteredHost = false } = {},
) {
  const cleanAction = action === "reclaim" || action === "transfer" || action === "close" ? action : "move";
  const verb = actionVerbFor(cleanAction);
  const ws = inspectFlowtaskWriteState(projectId);
  if (ws.mutatedWhileLocked) {
    return {
      ok: false,
      blocked: true,
      reason: "stale_during_reclaim",
      userMessage: "收回锁定期间 FlowTask 项目收到异步写入或编辑，已安全保留当前窗口以防丢失改动。",
    };
  }
  if (ws.inFlightCount > 0 || ws.pendingGraphCommitCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_writes_in_flight",
      userMessage: `当前 FlowTask 项目有修改正在保存到服务器，请稍候保存完成后再${verb}。`,
    };
  }
  if (ws.unconfirmedFailureCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_unconfirmed_write_failure",
      userMessage: `当前 FlowTask 项目存在未确认保存成功的修改，为防丢失改动已安全保留当前窗口，请重试保存或刷新确认后再${verb}。`,
    };
  }
  if (ws.pendingBatchDeleteCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_editing_in_progress",
      blockerKind: "batch_delete_modal",
      blockerLabel: "批量删除确认",
      userMessage: `「批量删除确认」弹窗尚未处理，请先确认或取消后再${verb}。`,
    };
  }
  if (ws.activeInteractionCount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_editing_in_progress",
      blockerKind: "active_interaction",
      blockerLabel: "交互编辑",
      userMessage: `当前 FlowTask 项目有正在进行的编辑或交互操作，请先完成后再${verb}。`,
    };
  }
  if (requireRegisteredHost && !ws.hasRegisteredHost) {
    return {
      ok: false,
      blocked: true,
      reason: "coplanner_commit_lock_unsupported",
      userMessage:
        "FlowTask 项目视图在辅助窗口内暂不支持无损跨窗校验，为防丢失未落盘的异步修改，已安全保留在当前窗口（请保留在当前窗口继续使用，确认所有修改均已保存后再行处理）。",
    };
  }
  return null;
}

export function extractCowriterDocHandoff(
  docId,
  conversationId,
  containerEl,
  { docKind = "", title = "", isActiveDoc = true, action = "move" } = {},
) {
  const cleanKind = String(docKind || "").trim().toLowerCase();
  const cleanAction = action === "reclaim" || action === "transfer" || action === "close" ? action : "move";
  if (cleanKind === "webpage") {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_webpage_iframe_not_supported",
      userMessage:
        cleanAction === "reclaim"
          ? "内嵌网页类型 FlowDoc 文档暂不支持无损收回主窗口（无法保留网页实时状态），已安全保留在当前窗口。"
          : "内嵌网页类型 FlowDoc 文档暂不支持移到独立窗口（无法保留网页实时状态），已取消操作。",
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
      uncertainOwner: Boolean(blocker.uncertainOwner),
      userMessage: formatFlowdocBlockerMessage(blocker, cleanAction),
    };
  }
  // Genuine FlowBase business write-coordinator & commit-lock gate:
  // - Instrumented FlowBaseView hosts register in `flowBaseWriteCoordinator` and are verified for
  //   zero in-flight REST writes, zero unconfirmed remote write failures, zero dirty/editing state,
  //   and zero opaque sub-surfaces (custom AppView iframe / embedded subdoc).
  // - Uninstrumented/unmounted FlowBase hosts still fail closed on aux reclaim (`flowbase_commit_lock_unsupported`).
  const hasMountedFlowbase =
    cleanKind === "flowbase" ||
    Boolean(containerEl?.classList?.contains?.("flowbase-view")) ||
    Boolean(containerEl?.querySelector?.(".flowbase-view, .flowbase-scroll"));
  if (hasMountedFlowbase) {
    const fbBlocker = evaluateFlowBaseWriteBlocker(docId, {
      action: cleanAction,
      requireRegisteredHost: cleanAction === "reclaim",
    });
    if (fbBlocker) return fbBlocker;
  }
  const yjsExport = exportDocSessionUpdate(docId, conversationId);
  if (yjsExport && yjsExport.wsBufferedAmount > 0) {
    return {
      ok: false,
      blocked: true,
      reason: "cowriter_ws_buffer_draining",
      userMessage: `文档仍有正在同步的内容，请稍等片刻后再${actionVerbFor(cleanAction)}。`,
    };
  }
  const scroller = containerEl?.querySelector?.(".cowriter-rich-editor-wrap, .paper-editor-scroll, .flowbase-view, .flowbase-scroll");
  const scrollTop = scroller ? Math.round(scroller.scrollTop || 0) : 0;
  const hasYjsSession = Boolean(yjsExport);
  const pendingQueueCount = Number(yjsExport?.pendingQueueCount || 0);
  const hasLocalUndoHistory = Boolean(yjsExport && !yjsExport.readOnly && yjsExport.hasLocalUndoHistory);
  const undoResetNotice = hasLocalUndoHistory
    ? pendingQueueCount > 0
      ? FLOWDOC_CROSS_WINDOW_UNDO_UNSYNCED_NOTICE
      : FLOWDOC_CROSS_WINDOW_UNDO_NOTICE
    : "";
  return {
    ok: true,
    handoff: {
      kind: "cowriter",
      docId: String(docId || ""),
      docKind: cleanKind,
      title: String(title || ""),
      scrollTop,
      hasYjsSession,
      hasLocalUndoHistory,
      // Honest cross-window contract: Yjs CRDT content + offline queue transfer losslessly,
      // while local Y.UndoManager undo/redo history does NOT transfer across BrowserWindow instances.
      undoHistoryPreserved: false,
      ...(undoResetNotice ? { undoResetNotice } : {}),
      ...(yjsExport?.updateBase64 ? { yjsUpdateBase64: yjsExport.updateBase64 } : {}),
      pendingQueueBase64: Array.isArray(yjsExport?.pendingQueueBase64) ? yjsExport.pendingQueueBase64 : [],
      pendingQueueCount,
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
  const undoResetNotice =
    typeof handoff.undoResetNotice === "string" && handoff.undoResetNotice.trim()
      ? handoff.undoResetNotice.trim()
      : "";
  return seedDocSessionUpdate(docId, conversationId, handoff.yjsUpdateBase64 || "", handoff.pendingQueueBase64 || [], {
    undoResetNotice,
  });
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
      uncertainOwner: Boolean(blocker.uncertainOwner),
      userMessage: formatFlowdocBlockerMessage(blocker, "close"),
    };
  }
  const cleanKind = String(docKind || "").trim().toLowerCase();
  const hasMountedFlowbase =
    cleanKind === "flowbase" ||
    Boolean(containerEl?.classList?.contains?.("flowbase-view")) ||
    Boolean(containerEl?.querySelector?.(".flowbase-view, .flowbase-scroll"));
  if (hasMountedFlowbase) {
    const fbCloseBlocker = evaluateFlowBaseWriteBlocker(docId, {
      action: "close",
      requireRegisteredHost: false,
    });
    if (fbCloseBlocker) return fbCloseBlocker;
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

function classifyFlowtaskModal(el) {
  if (!el || typeof el !== "object") return { kind: "modal", label: "" };
  const mk = typeof el.getAttribute === "function" ? String(el.getAttribute("data-aux-modal-kind") || "").trim() : "";
  if (mk === "edit_project_modal" || el.classList?.contains?.("edit-project-modal")) {
    return { kind: "edit_project_modal", label: "项目设置" };
  }
  if (mk === "delete_project_modal" || el.classList?.contains?.("delete-project-modal")) {
    return { kind: "delete_project_modal", label: "删除项目" };
  }
  if (mk === "add_member_modal" || el.classList?.contains?.("add-member-modal")) {
    return { kind: "add_member_modal", label: readDialogReadableLabel(el) || "添加项目成员" };
  }
  if (mk === "project_select_modal") {
    return { kind: "project_select_modal", label: readDialogReadableLabel(el) || "选择项目" };
  }
  if (mk === "periodic_drop_modal" || el.classList?.contains?.("flow-chart-periodic-drop-dialog")) {
    return { kind: "periodic_drop_modal", label: "确认周期槽位" };
  }
  if (mk === "chore_calendar_modal" || el.classList?.contains?.("chore-region-calendar-modal")) {
    return { kind: "chore_calendar_modal", label: readDialogReadableLabel(el) || "周期日历" };
  }
  if (mk === "node_json_modal" || el.classList?.contains?.("node-json-modal")) {
    return { kind: "node_json_modal", label: "查看节点 JSON" };
  }
  if (mk === "task_completed_time_modal") {
    return { kind: "task_completed_time_modal", label: "编辑完成时间" };
  }
  if (mk === "task_creator_modal") {
    return { kind: "task_creator_modal", label: "编辑委托人" };
  }
  if (mk === "task_delegated_modal") {
    return { kind: "task_delegated_modal", label: "选择被委托人" };
  }
  if (mk === "task_pick_modal") {
    return { kind: "task_pick_modal", label: "关联任务选择" };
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
  if (st.uncertainOwner) {
    const name = st.blockerLabel ? `「${st.blockerLabel}」` : "";
    return `检测到尚未关闭的${name}弹窗（暂无法确认归属），为防丢失编辑内容已暂停操作，请先关闭后再${verb}。`;
  }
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

/**
 * Fallback scanner for legacy/uninstrumented fixed-overlay TaskInspector modals on document.body.
 * Instrumented TaskInspector modals carry `data-aux-modal-kind="task_*"` + explicit owner attributes
 * and are matched deterministically via FLOWTASK_PORTALED_MODALS above.
 */
function findLegacyUnattributedTaskInspectorOverlay(ownerDoc, visibleRoots, target, { failClosed = false } = {}) {
  if (!ownerDoc?.body?.children) return null;
  const bodyChildren = Array.from(ownerDoc.body.children);
  for (const child of bodyChildren) {
    if (!child || child.nodeType !== 1) continue;
    if (visibleRoots.some((r) => r === child || (typeof r.contains === "function" && r.contains(child)))) {
      continue;
    }
    if (isNavigationTreeDrawer(child) || isHarmlessPortalChrome(child)) continue;
    if (!isDomNodeVisible(child) || !isFixedOverlayElement(child)) continue;
    const heading = readDialogReadableLabel(child);
    const isKnownTaskInspectorLegacy =
      heading === "编辑完成时间" ||
      heading === "编辑委托人" ||
      Boolean(child.querySelector?.('input[placeholder*="搜索任务标题"], input[placeholder*="搜索用户"]'));
    if (!isKnownTaskInspectorLegacy) continue;
    const { matched, uncertainOwner } = evaluateModalOwnership(child, target, visibleRoots, {
      failClosedOnUnknownOwner: failClosed,
    });
    if (!matched) continue;
    return { ...classifyFlowtaskModal(child), uncertainOwner: Boolean(uncertainOwner) };
  }
  return null;
}

function scanOwnedPortaledFlowtaskModals(ownerDoc, roots, target, { failClosedOnUnknownOwner = false } = {}) {
  if (!ownerDoc) return null;
  for (const spec of FLOWTASK_PORTALED_MODALS) {
    const els = queryAllMatching(ownerDoc, spec.selector);
    for (const el of els) {
      if (!isDomNodeVisible(el)) continue;
      const { matched, uncertainOwner } = evaluateModalOwnership(el, target, roots, {
        failClosedOnUnknownOwner,
      });
      if (!matched) continue;
      return {
        kind: spec.kind,
        label: readDialogReadableLabel(el) || spec.label,
        uncertainOwner: Boolean(uncertainOwner),
      };
    }
  }
  return null;
}

function narrowStandaloneFlowtaskContainer(containerEl, conversationId = "") {
  if (!containerEl || typeof containerEl.querySelector !== "function") return containerEl;
  const isWorkspaceShell = Boolean(containerEl.classList?.contains?.("chat-project-workspace"));
  const isStandaloneConv = String(conversationId || "").trim() === "__flowtask__";
  if (!isWorkspaceShell && !isStandaloneConv) return containerEl;
  const mainSlot =
    containerEl.querySelector('[data-aux-standalone-flowtask-main="true"]') ||
    (isWorkspaceShell ? containerEl.querySelector(".project-workspace-split__main") : null);
  return mainSlot || containerEl;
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
  const scopedPrimary = narrowStandaloneFlowtaskContainer(containerEl, conversationId);
  const roots = [scopedPrimary, ...(Array.isArray(extraContainers) ? extraContainers : [])].filter(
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
  const resolvedConvId = String(conversationId || "").trim() || inferConversationIdFromRoots(roots);
  const target = {
    conversationId: resolvedConvId,
    projectId: String(projectId || "").trim(),
  };
  const ownerDoc = roots[0]?.ownerDocument || (typeof document !== "undefined" ? document : null);

  // Even when the host container is hidden (e.g., background aux FlowTask tab during Close Window / Reclaim All)
  // OR when checking an inactive project tab (isActiveProject === false):
  // ALWAYS check explicitly owned modals (both in-container and ALL portaled modals including TaskInspector!).
  if (!visibleRoots.length || !isActiveProject) {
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
            const cls = classifyFlowtaskModal(el);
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
      if (includePortals && ownerDoc) {
        const portaledHit = scanOwnedPortaledFlowtaskModals(ownerDoc, roots, target, {
          failClosedOnUnknownOwner: false,
        });
        if (portaledHit) {
          return {
            editing: true,
            hasModal: true,
            inlineEditingDom: false,
            focusedEditableInside: false,
            blockerKind: portaledHit.kind,
            blockerLabel: portaledHit.label,
          };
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
      const { matched, uncertainOwner } = evaluateModalOwnership(el, target, visibleRoots, {
        failClosedOnUnknownOwner: false,
        knownInsideRoot: true,
      });
      if (!matched) continue;
      modalBlocker = { ...classifyFlowtaskModal(el), uncertainOwner: Boolean(uncertainOwner) };
      break;
    }
    if (modalBlocker) break;
  }

  if (!modalBlocker && includePortals && ownerDoc) {
    modalBlocker = scanOwnedPortaledFlowtaskModals(ownerDoc, visibleRoots, target, {
      failClosedOnUnknownOwner: true,
    });
  }

  if (!modalBlocker && includePortals && ownerDoc) {
    modalBlocker = findLegacyUnattributedTaskInspectorOverlay(ownerDoc, visibleRoots, target, {
      failClosed: true,
    });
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
    isEditableTextControl(activeEl, { allowSelect: false })
  ) {
    if (visibleRoots.some((root) => typeof root.contains === "function" && root.contains(activeEl))) {
      const { matched } = evaluateModalOwnership(activeEl, target, visibleRoots, {
        failClosedOnUnknownOwner: false,
      });
      focusedEditableInside = matched;
    } else if (includePortals) {
      const { matched } = evaluateModalOwnership(activeEl, target, visibleRoots, {
        failClosedOnUnknownOwner: false,
      });
      if (matched) {
        focusedEditableInside = true;
      }
    }
  }

  const activeModal = Boolean(modalBlocker);
  let blockerKind = "";
  let blockerLabel = "";
  let uncertainOwner = false;
  if (activeModal) {
    blockerKind = modalBlocker.kind;
    blockerLabel = modalBlocker.label;
    uncertainOwner = Boolean(modalBlocker.uncertainOwner);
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
    uncertainOwner,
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
    action = "move",
    requireRegisteredHost = false,
  } = {},
) {
  const cleanAction = action === "reclaim" || action === "transfer" || action === "close" ? action : "move";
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
      uncertainOwner: Boolean(st.uncertainOwner),
      userMessage: formatFlowtaskBlockerMessage(st, cleanAction),
    };
  }
  const writeBlocker = evaluateFlowtaskWriteBlocker(projectId, {
    action: cleanAction,
    requireRegisteredHost,
  });
  if (writeBlocker) return writeBlocker;
  const scopedContainer = narrowStandaloneFlowtaskContainer(containerEl, conversationId);
  let resolvedTaskId = String(selectedTaskId || "").trim();
  if (!resolvedTaskId && scopedContainer && typeof scopedContainer.querySelector === "function") {
    const selectedNode = scopedContainer.querySelector(".react-flow__node.selected[data-id]");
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

/**
 * Canonical aux-window pre-blur / HTML5 drag fallback guard shared by AuxWorkspaceWindowRoot.
 * Eliminates rule drift between main window and auxiliary window (e.g., idle EditableTitle focus,
 * FlowBase dirty/inline/dialogs, ImageCropOverlay, and fail-closed orphan editing portals).
 */
export function inspectAuxSlotPreBlurGuard(slotEl, item, { action = "transfer" } = {}) {
  if (!item || typeof item !== "object") return { ok: true };
  const kind = String(item.kind || "").trim().toLowerCase();
  const ownerConv = String(item.ownerConversationId || "").trim();
  const itemId = String(item.itemId || "").trim();
  if (kind === "cowriter") {
    const docKind = String(item.meta?.docKind || "").trim().toLowerCase();
    if (docKind === "webpage") {
      return {
        ok: false,
        blocked: true,
        reason: "cowriter_webpage_iframe_not_supported",
        userMessage: "内嵌网页类型 FlowDoc 文档暂不支持跨窗迁移（无法保留 iframe 实时状态），已阻止拖出。",
      };
    }
    const isActiveDoc = Boolean(slotEl && isDomNodeVisible(slotEl));
    const blocker = inspectCowriterBlockingState(slotEl, {
      docId: itemId,
      conversationId: ownerConv,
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
        uncertainOwner: Boolean(blocker.uncertainOwner),
        userMessage: formatFlowdocBlockerMessage(blocker, action),
      };
    }
    const hasFlowbase =
      docKind === "flowbase" ||
      Boolean(slotEl?.classList?.contains?.("flowbase-view")) ||
      Boolean(slotEl?.querySelector?.(".flowbase-view, .flowbase-scroll"));
    if (hasFlowbase) {
      const fbBlocker = evaluateFlowBaseWriteBlocker(itemId, {
        action,
        requireRegisteredHost: false,
      });
      if (fbBlocker) return fbBlocker;
    }
    return { ok: true };
  }
  if (kind === "coplanner") {
    const isActiveProject = Boolean(slotEl && isDomNodeVisible(slotEl));
    const st = inspectFlowtaskEditingState(slotEl, {
      conversationId: ownerConv,
      projectId: itemId,
      isActiveProject,
    });
    if (st.editing) {
      return {
        ok: false,
        blocked: true,
        reason: "coplanner_editing_in_progress",
        blockerKind: st.blockerKind,
        blockerLabel: st.blockerLabel,
        uncertainOwner: Boolean(st.uncertainOwner),
        userMessage: formatFlowtaskBlockerMessage(st, action),
      };
    }
    const ftBlocker = evaluateFlowtaskWriteBlocker(itemId, {
      action,
      requireRegisteredHost: false,
    });
    if (ftBlocker) return ftBlocker;
    return { ok: true };
  }
  return { ok: true };
}
