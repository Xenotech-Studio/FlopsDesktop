"use strict";

const { contextBridge, ipcRenderer } = require("electron");

// Per-window/per-reload monotonic causal sequence for live-state & export-handoff ordering (F1/D1/D3).
const auxPreloadInstanceId =
  typeof globalThis !== "undefined" &&
  globalThis.crypto &&
  typeof globalThis.crypto.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : `aux-pl-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
let auxLiveSeqCounter = 0;
let auxInternalReqSeq = 0;
const auxItemSeqByKey = new Map();
const auxExportReqMeta = new Map(); // reqId -> { itemKey, startSeq }
const auxVerifyReqMeta = new Map(); // reqId -> { items, startSeqByKey, atomicCommit }
const auxExportListeners = new Set();
const auxVerifyFinalListeners = new Set();
const auxInternalExportResolvers = new Map(); // subReqId -> resolve

function canonicalHandoffKey(val) {
  if (val === null || val === undefined) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalHandoffKey).join(",")}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalHandoffKey(val[k])}`).join(",")}}`;
}

function nextAuxLiveSeq(itemKey) {
  const k = String(itemKey || "").trim();
  const next = ++auxLiveSeqCounter;
  if (k) auxItemSeqByKey.set(k, next);
  return next;
}

function runInternalSubExport(item, phase, timeoutMs = 3000) {
  if (auxExportListeners.size === 0) {
    return Promise.resolve({
      ok: false,
      blocked: true,
      reason: "export_listener_missing",
      userMessage: "辅助窗口未注册实时状态导出器，已安全保留标签页。",
    });
  }
  const subReqId = `aux-sub-exp-${++auxInternalReqSeq}-${Date.now()}`;
  const itemKey = String(item?.itemKey || "").trim();
  const startSeq = auxItemSeqByKey.get(itemKey) || 0;
  auxExportReqMeta.set(subReqId, { itemKey, startSeq });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      auxInternalExportResolvers.delete(subReqId);
      auxExportReqMeta.delete(subReqId);
      resolve({
        ok: false,
        blocked: true,
        reason: "final_verify_timeout",
        userMessage: "提交前实时复核超时，已安全保留当前窗口。",
      });
    }, Math.max(500, Number(timeoutMs) || 3000));
    auxInternalExportResolvers.set(subReqId, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
    const payload = {
      reqId: subReqId,
      itemKey,
      kind: item?.kind,
      itemId: item?.itemId,
      ownerConversationId: item?.ownerConversationId,
      phase,
    };
    for (const cb of [...auxExportListeners]) {
      try {
        cb(payload);
      } catch (_e) {}
    }
  });
}

// Single-batch atomic pre-commit final verification IPC listener (F2 / G1b / G2):
// Records per-item causal startSeq BEFORE dispatching to renderer's registered `onVerifyItemsFinal`
// (so production `AuxWorkspaceWindowRoot` always carries exact `exportStartSeq`/`exportSeq` for G2),
// or orchestrates an atomic parallel batch + full-batch convergence pass across `onExportItemHandoff`.
ipcRenderer.on("aux:verify-items-final", (_e, data) => {
  const reqId = String(data?.reqId || "").trim();
  if (!reqId) return;
  const items = Array.isArray(data?.items) ? data.items : [];
  const startSeqByKey = new Map();
  for (const it of items) {
    const k = String(it?.itemKey || "").trim();
    if (k) startSeqByKey.set(k, auxItemSeqByKey.get(k) || 0);
  }
  const atomicCommit = Boolean(data?.atomicCommit);
  if (auxVerifyFinalListeners.size > 0) {
    auxVerifyReqMeta.set(reqId, { items, startSeqByKey, atomicCommit });
    for (const cb of [...auxVerifyFinalListeners]) {
      try {
        cb(data);
      } catch (_err) {}
    }
    return;
  }
  const timeoutMs = Number(data?.timeoutMs) || 3000;
  const sendVerifyReply = (resultObj) => {
    const payload = { reqId, result: resultObj };
    if (atomicCommit) {
      try {
        ipcRenderer.sendSync("aux:verify-items-final-result", { ...payload, syncCommit: true });
      } catch (_err) {}
      return;
    }
    ipcRenderer.send("aux:verify-items-final-result", payload);
  };
  void (async () => {
    try {
      const runBatchWave = async (targetItems, phaseName) => {
        let wave = 0;
        Promise.resolve().then(() => {
          if (wave === 0) wave = 1;
        });
        const macroTimer = setTimeout(() => {
          wave += 10;
        }, 0);
        const entries = await Promise.all(
          targetItems.map(async (it) => {
            const res = await runInternalSubExport(it, phaseName, timeoutMs);
            return { item: it, res, settledWave: wave };
          }),
        );
        clearTimeout(macroTimer);
        let maxWave = 0;
        for (const entry of entries) {
          if (entry.settledWave > maxWave) maxWave = entry.settledWave;
        }
        return { entries, maxWave };
      };

      const w1 = await runBatchWave(items, "final-verify");
      const resultsByKey = {};
      for (const entry of w1.entries) {
        resultsByKey[entry.item.itemKey] = entry.res;
      }

      // G1b: If a multi-item batch spanned an async macrotask, re-verify ALL ok items in the batch
      // (NEVER skip Item 2 / maxWave items!) and require simultaneous single-wave convergence.
      let prevEntries = w1.entries;
      let prevMaxWave = w1.maxWave;
      for (let pass = 2; pass <= 3 && prevEntries.length > 1 && prevMaxWave >= 10; pass += 1) {
        const okItems = prevEntries.filter((e) => e.res?.ok === true).map((e) => e.item);
        if (okItems.length <= 1) break;
        const nextW = await runBatchWave(okItems, `final-verify-confirm-${pass}`);
        const prevByKey = new Map(prevEntries.map((e) => [e.item.itemKey, e.res]));
        for (const entry of nextW.entries) {
          const prevRes = prevByKey.get(entry.item.itemKey);
          const same =
            entry.res?.ok === true &&
            prevRes?.ok === true &&
            canonicalHandoffKey(prevRes?.handoff ?? null) === canonicalHandoffKey(entry.res?.handoff ?? null);
          if (!same) {
            resultsByKey[entry.item.itemKey] =
              entry.res?.ok === false
                ? entry.res
                : {
                    ok: false,
                    blocked: true,
                    reason: "stale_during_reclaim",
                    handoff: entry.res?.handoff || null,
                    exportSeq: entry.res?.exportSeq,
                    exportStartSeq: entry.res?.exportStartSeq,
                    preloadInstanceId: auxPreloadInstanceId,
                    userMessage: "提交前多标签联合复核检测到异步写入变化，已安全保留当前窗口。",
                  };
          } else {
            resultsByKey[entry.item.itemKey] = entry.res;
          }
        }
        prevEntries = nextW.entries.map((e) => ({ ...e, res: resultsByKey[e.item.itemKey] }));
        prevMaxWave = nextW.maxWave;
      }
      // H5: Strict fail-closed guard — never allow unconverged multi-item async batches to commit!
      if (prevEntries.length > 1 && prevMaxWave >= 10) {
        const stillOk = prevEntries.filter((e) => resultsByKey[e.item.itemKey]?.ok === true);
        if (stillOk.length > 1) {
          for (const e of stillOk) {
            resultsByKey[e.item.itemKey] = {
              ok: false,
              blocked: true,
              reason: "stale_during_reclaim",
              handoff: e.res?.handoff || null,
              exportSeq: e.res?.exportSeq,
              exportStartSeq: e.res?.exportStartSeq,
              preloadInstanceId: auxPreloadInstanceId,
              userMessage: "提交前多标签联合复核未能同步收敛，已安全保留当前窗口以防丢失改动。",
            };
          }
        }
      }

      sendVerifyReply({
        ok: true,
        resultsByKey,
        preloadInstanceId: auxPreloadInstanceId,
      });
    } catch (_err) {
      sendVerifyReply({
        ok: false,
        blocked: true,
        reason: "final_verify_error",
        userMessage: "提交前实时复核出现异常，已安全保留当前窗口。",
        preloadInstanceId: auxPreloadInstanceId,
      });
    }
  })();
});

contextBridge.exposeInMainWorld("flopsAuxWindow", {
  platform: process.platform,
  preloadInstanceId: auxPreloadInstanceId,
  ready: (payload) =>
    ipcRenderer.invoke("aux:ready", {
      ...(payload && typeof payload === "object" ? payload : {}),
      preloadInstanceId: auxPreloadInstanceId,
      supportsBatchFinalVerify: true,
    }),
  getState: () => ipcRenderer.invoke("aux:get-state"),
  setViewportBounds: (bounds) => ipcRenderer.invoke("aux:set-viewport-bounds", bounds),
  captureViewportStill: (itemId) => ipcRenderer.invoke("aux:capture-viewport-still", { itemId }),
  notifyHandoffReady: (payload) => ipcRenderer.invoke("aux:handoff-shell-ready", payload || {}),
  onPreloadKind: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:preload-kind", handler);
    return () => ipcRenderer.removeListener("aux:preload-kind", handler);
  },
  onHandoffPlay: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:handoff-play", handler);
    return () => ipcRenderer.removeListener("aux:handoff-play", handler);
  },
  syncConversation: (conversationId) =>
    ipcRenderer.invoke("aux:sync-conversation", { conversationId, userInitiated: true }),
  selectInnerTab: (itemKey) => ipcRenderer.invoke("aux:select-inner-tab", { itemKey }),
  reorderInnerTab: (conversationId, itemKey, toIndex) =>
    ipcRenderer.invoke("aux:reorder-inner-tab", { conversationId, itemKey, toIndex }),
  reclaimItem: (itemKey, activateInMain = true) =>
    ipcRenderer.invoke("aux:reclaim-item", { itemKey, activateInMain }),
  reclaimConversation: (conversationId, activateInMain = true) =>
    ipcRenderer.invoke("aux:reclaim-conversation", { conversationId, activateInMain }),
  reclaimWindow: (activateInMain = true) =>
    ipcRenderer.invoke("aux:reclaim-window", { activateInMain }),
  closeItem: (itemKey, opts = {}) =>
    ipcRenderer.invoke("aux:close-item", { itemKey, ...(opts && typeof opts === "object" ? opts : {}) }),
  closeConversation: (conversationId) =>
    ipcRenderer.invoke("aux:close-conversation", { conversationId }),
  iconAsset: (payload) => ipcRenderer.invoke("browser:iconAsset", payload),
  externalWaitAction: (payload) => ipcRenderer.invoke("browser:externalWaitAction", payload),
  onExternalWaits: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:external-waits", handler);
    return () => ipcRenderer.removeListener("aux:external-waits", handler);
  },
  externalReferenceAction: (payload) => ipcRenderer.invoke("browser:externalReferenceAction", payload),
  onExternalReferences: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:external-references", handler);
    return () => ipcRenderer.removeListener("aux:external-references", handler);
  },
  deliverExternalReference: (payload) => ipcRenderer.invoke("aux:deliver-external-reference", payload),
  prepareShowDocument: (payload) => ipcRenderer.invoke("aux:showdoc-prepare", payload),
  decideShowDocument: (payload) => ipcRenderer.invoke("aux:showdoc-decide", payload),
  browserAction: (itemId, action, args = {}) =>
    ipcRenderer.invoke("aux:browser-action", { itemId, action, args }),
  newTab: () => ipcRenderer.invoke("aux:new-tab"),
  toggleChrome: (payload) => ipcRenderer.invoke("aux:toggle-chrome", payload || {}),
  dismissChrome: () => ipcRenderer.invoke("aux:dismiss-chrome"),
  setZoom: (zoom) => ipcRenderer.invoke("aux:set-zoom", { zoom }),
  getZoom: () => ipcRenderer.invoke("aux:get-zoom"),
  listBookmarks: () => ipcRenderer.invoke("aux:list-bookmarks"),
  getProxyState: () => ipcRenderer.invoke("aux:get-proxy-state"),
  getPortsStatus: () => ipcRenderer.invoke("aux:get-ports-status"),
  openPortForward: () => ipcRenderer.invoke("aux:open-port-forward"),
  openManagementTab: (payload) => ipcRenderer.invoke("aux:open-management-tab", payload || {}),
  onBookmarksChanged: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("browser:bookmarks-changed", handler);
    return () => ipcRenderer.removeListener("browser:bookmarks-changed", handler);
  },
  onProxyState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("cobrowserProxy:state", handler);
    return () => ipcRenderer.removeListener("cobrowserProxy:state", handler);
  },
  onZoom: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:zoom", handler);
    return () => ipcRenderer.removeListener("aux:zoom", handler);
  },
  onChromeVisibility: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:chrome-visibility", handler);
    return () => ipcRenderer.removeListener("aux:chrome-visibility", handler);
  },
  dragStart: (payload) => ipcRenderer.invoke("aux:drag-start", payload),
  dragComplete: (payload) => ipcRenderer.invoke("aux:drag-complete", payload),
  dragCancel: (dragId, opts) =>
    ipcRenderer.invoke("aux:drag-cancel", { dragId, ...(opts && typeof opts === "object" ? opts : {}) }),
  ptrDragStart: (payload) => ipcRenderer.invoke("aux:ptr-drag-start", payload),
  ptrDragMove: (payload) => ipcRenderer.invoke("aux:ptr-drag-move", payload),
  ptrDragEnd: (payload) => ipcRenderer.invoke("aux:ptr-drag-end", payload),
  ptrDragCancel: (dragId, reason = "cancelled") =>
    ipcRenderer.invoke("aux:ptr-drag-cancel", { dragId, reason }),
  updateDropSurfaces: (payload) => ipcRenderer.invoke("aux:update-drop-surfaces", payload || {}),
  acceptExternalDrop: (dragId) => ipcRenderer.invoke("aux:accept-external-drop", { dragId }),
  onPtrDragFeedback: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:ptr-drag-feedback", handler);
    return () => ipcRenderer.removeListener("aux:ptr-drag-feedback", handler);
  },
  onPtrDragCancelled: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:ptr-drag-cancelled", handler);
    return () => ipcRenderer.removeListener("aux:ptr-drag-cancelled", handler);
  },
  windowMinimize: () => ipcRenderer.invoke("app:window:minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("app:window:toggleMaximize"),
  windowClose: () => ipcRenderer.invoke("app:window:close"),
  windowGetMaximized: () => ipcRenderer.invoke("app:window:getMaximized"),
  onState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:state", handler);
    return () => ipcRenderer.removeListener("aux:state", handler);
  },
  onDragState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:drag-state", handler);
    return () => ipcRenderer.removeListener("aux:drag-state", handler);
  },
  onThemeChanged: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:theme-changed", handler);
    return () => ipcRenderer.removeListener("aux:theme-changed", handler);
  },
  getMotionPreferenceSync: () => {
    try {
      const res = ipcRenderer.sendSync("core:settings:getMotionPreferenceSync");
      return res && typeof res.motionPreference === "string" ? res : { motionPreference: "all" };
    } catch (_e) {
      return { motionPreference: "all" };
    }
  },
  onMotionPreferenceChanged: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("core:settings:motionPreferenceChanged", handler);
    return () => ipcRenderer.removeListener("core:settings:motionPreferenceChanged", handler);
  },
  onMaximizedState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:window-maximized-state", handler);
    return () => ipcRenderer.removeListener("app:window-maximized-state", handler);
  },
  // Multi-kind collaborative editor support (CoCoder / FlowDoc / FlowTask)
  getSessionContext: () => ipcRenderer.invoke("aux:get-session-context"),
  onSessionContext: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:session-context", handler);
    return () => ipcRenderer.removeListener("aux:session-context", handler);
  },
  consumeItemHandoff: (itemKey) => ipcRenderer.invoke("aux:consume-item-handoff", { itemKey }),
  reportItemLiveState: (itemKey, patch) => {
    const base = patch && typeof patch === "object" ? patch : {};
    const explicitSeq = Number(base.reportSeq);
    let reportSeq;
    if (Number.isFinite(explicitSeq) && explicitSeq > 0) {
      reportSeq = Math.floor(explicitSeq);
      if (reportSeq > auxLiveSeqCounter) auxLiveSeqCounter = reportSeq;
    } else {
      reportSeq = nextAuxLiveSeq(itemKey);
    }
    return ipcRenderer.invoke("aux:report-item-live-state", {
      itemKey,
      ...base,
      reportSeq,
      preloadInstanceId: auxPreloadInstanceId,
    });
  },
  onBeforeCloseItem: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:before-close-item", handler);
    return () => ipcRenderer.removeListener("aux:before-close-item", handler);
  },
  replyBeforeCloseItem: (reqId, result) =>
    ipcRenderer.send("aux:before-close-item-result", { reqId, result }),
  onExportItemHandoff: (cb) => {
    if (typeof cb !== "function") return () => {};
    auxExportListeners.add(cb);
    const handler = (_e, data) => {
      const reqId = String(data?.reqId || "").trim();
      const itemKey = String(data?.itemKey || "").trim();
      if (reqId) {
        auxExportReqMeta.set(reqId, {
          itemKey,
          startSeq: auxItemSeqByKey.get(itemKey) || 0,
        });
      }
      cb(data);
    };
    ipcRenderer.on("aux:export-item-handoff", handler);
    return () => {
      auxExportListeners.delete(cb);
      ipcRenderer.removeListener("aux:export-item-handoff", handler);
    };
  },
  replyExportItemHandoff: (reqId, result) => {
    const id = String(reqId || "").trim();
    const meta = id ? auxExportReqMeta.get(id) : null;
    if (id) auxExportReqMeta.delete(id);
    const base = result && typeof result === "object" ? result : {};
    const explicitExportSeq = Number(base.exportSeq);
    const exportSeq =
      Number.isFinite(explicitExportSeq) && explicitExportSeq > 0
        ? Math.floor(explicitExportSeq)
        : (meta?.itemKey ? nextAuxLiveSeq(meta.itemKey) : ++auxLiveSeqCounter);
    const explicitStartSeq = Number(base.exportStartSeq);
    const exportStartSeq =
      Number.isFinite(explicitStartSeq) && explicitStartSeq >= 0
        ? Math.floor(explicitStartSeq)
        : (meta ? meta.startSeq : 0);
    const stamped = {
      ...base,
      exportSeq,
      exportStartSeq,
      preloadInstanceId: auxPreloadInstanceId,
    };
    const internalResolve = id ? auxInternalExportResolvers.get(id) : null;
    if (internalResolve) {
      auxInternalExportResolvers.delete(id);
      internalResolve(stamped);
      return;
    }
    return ipcRenderer.send("aux:export-item-handoff-result", {
      reqId,
      result: stamped,
    });
  },
  onVerifyItemsFinal: (cb) => {
    if (typeof cb !== "function") return () => {};
    auxVerifyFinalListeners.add(cb);
    return () => auxVerifyFinalListeners.delete(cb);
  },
  replyVerifyItemsFinal: (reqId, result) => {
    const id = String(reqId || "").trim();
    const meta = id ? auxVerifyReqMeta.get(id) : null;
    if (id) auxVerifyReqMeta.delete(id);
    const base = result && typeof result === "object" ? result : {};
    let stampedResultsByKey = base.resultsByKey;
    if (base.resultsByKey && typeof base.resultsByKey === "object") {
      stampedResultsByKey = {};
      for (const [k, rawEntry] of Object.entries(base.resultsByKey)) {
        const entry = rawEntry && typeof rawEntry === "object" ? rawEntry : {};
        const explicitExportSeq = Number(entry.exportSeq);
        const exportSeq =
          Number.isFinite(explicitExportSeq) && explicitExportSeq > 0
            ? Math.floor(explicitExportSeq)
            : nextAuxLiveSeq(k);
        const explicitStartSeq = Number(entry.exportStartSeq);
        const recordedStartSeq = meta?.startSeqByKey?.has(k)
          ? meta.startSeqByKey.get(k)
          : auxItemSeqByKey.get(k) || 0;
        const exportStartSeq =
          Number.isFinite(explicitStartSeq) && explicitStartSeq >= 0
            ? Math.floor(explicitStartSeq)
            : recordedStartSeq;
        stampedResultsByKey[k] = {
          ...entry,
          exportSeq,
          exportStartSeq,
          preloadInstanceId: auxPreloadInstanceId,
        };
      }
    }
    const payload = {
      reqId: id,
      result: {
        ...base,
        ...(stampedResultsByKey ? { resultsByKey: stampedResultsByKey } : {}),
        preloadInstanceId: auxPreloadInstanceId,
      },
    };
    if (meta?.atomicCommit) {
      try {
        const syncOutcome = ipcRenderer.sendSync("aux:verify-items-final-result", {
          ...payload,
          syncCommit: true,
        });
        return syncOutcome && typeof syncOutcome === "object" ? syncOutcome : { ok: false, committed: false };
      } catch (_err) {
        return { ok: false, committed: false, error: "sync_commit_failed" };
      }
    }
    ipcRenderer.send("aux:verify-items-final-result", payload);
    return { ok: true, async: true };
  },
  onReclaimFreeze: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:reclaim-freeze", handler);
    return () => ipcRenderer.removeListener("aux:reclaim-freeze", handler);
  },
  openExternal: (url) => ipcRenderer.invoke("aux:open-external", { url }),
  deliverWorkspaceRef: (payload) => ipcRenderer.invoke("aux:deliver-workspace-ref", payload || {}),
  openSubdocInAux: (payload) => ipcRenderer.invoke("aux:open-subdoc-in-aux", payload || {}),
  focusMainConversation: (conversationId) =>
    ipcRenderer.invoke("aux:focus-main-conversation", { conversationId }),
  notifyProjectMutated: (payload) =>
    ipcRenderer.invoke("aux:notify-project-mutated", payload || {}),
  onNotify: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("aux:notify", handler);
    return () => ipcRenderer.removeListener("aux:notify", handler);
  },
  getUserInfo: (userId) => ipcRenderer.invoke("core:user:get", userId),
  getConversationKConv: (payload) => ipcRenderer.invoke("core:chat:getConversationKConv", payload),
  fileDownload: {
    start: (payload) => ipcRenderer.invoke("file-download:start", payload),
    getState: (payload) => ipcRenderer.invoke("file-download:get-state", payload),
    showInFolder: (payload) => ipcRenderer.invoke("file-download:show-in-folder", payload),
    cancel: (payload) => ipcRenderer.invoke("file-download:cancel", payload),
    onProgress: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("file-download:progress", handler);
      return () => ipcRenderer.removeListener("file-download:progress", handler);
    },
  },
  getViewportState: (projectId) => ipcRenderer.invoke("core:viewportState:get", projectId),
  setViewportState: (projectId, kind, vp) =>
    ipcRenderer.invoke("core:viewportState:set", { projectId, kind, vp }),
});

// Narrow, minimal flopsCore facade for shared FlowDoc / download components inside aux windows
// (Editor.jsx collaborator lookup, installDownloadInterceptor.js native download safety net,
// and encrypted conversation K_conv lookup). Does NOT expose privileged global window controls.
contextBridge.exposeInMainWorld("flopsCore", {
  platform: process.platform,
  openExternal: (url) => ipcRenderer.invoke("aux:open-external", { url }),
  getUserInfo: (userId) => ipcRenderer.invoke("core:user:get", userId),
  getConversationKConv: (payload) => ipcRenderer.invoke("core:chat:getConversationKConv", payload),
  fileDownload: {
    start: (payload) => ipcRenderer.invoke("file-download:start", payload),
    getState: (payload) => ipcRenderer.invoke("file-download:get-state", payload),
    showInFolder: (payload) => ipcRenderer.invoke("file-download:show-in-folder", payload),
    cancel: (payload) => ipcRenderer.invoke("file-download:cancel", payload),
    onProgress: (cb) => {
      if (typeof cb !== "function") return () => {};
      const handler = (_e, data) => cb(data);
      ipcRenderer.on("file-download:progress", handler);
      return () => ipcRenderer.removeListener("file-download:progress", handler);
    },
  },
});

// Expose unified localSettings facade inside aux windows so CoCoder / FlowDoc / FlowTask
// read and write the exact same client preferences as the main window.
(function exposeAuxLocalSettings() {
  let cache = {};
  let hydrated = false;
  const listeners = new Set();
  const hydrate = () => {
    if (hydrated) return;
    hydrated = true;
    try {
      const snap = ipcRenderer.sendSync("localSettings:hydrate");
      if (snap && typeof snap === "object") cache = { ...snap };
    } catch (_e) {
      cache = {};
    }
  };
  ipcRenderer.on("localSettings:changed", (_e, patch) => {
    if (!patch || typeof patch !== "object") return;
    if (patch.__cleared) {
      hydrated = false;
      hydrate();
    } else {
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined) delete cache[k];
        else cache[k] = v;
      }
    }
    for (const fn of listeners) {
      try { fn(patch); } catch (_e) {}
    }
  });
  let pendingPatch = {};
  let flushTimer = null;
  const scheduleFlush = () => {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      const batch = pendingPatch;
      pendingPatch = {};
      if (Object.keys(batch).length > 0) {
        try { ipcRenderer.send("localSettings:set", batch); } catch (_e) {}
      }
    }, 80);
  };
  contextBridge.exposeInMainWorld("localSettings", {
    get: (key, fallback = undefined) => {
      hydrate();
      return Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : fallback;
    },
    set: (key, value) => {
      hydrate();
      if (value === undefined || value === null) {
        delete cache[key];
        pendingPatch[key] = null;
      } else {
        cache[key] = value;
        pendingPatch[key] = value;
      }
      scheduleFlush();
    },
    remove: (key) => {
      hydrate();
      delete cache[key];
      pendingPatch[key] = null;
      scheduleFlush();
    },
    onChanged: (cb) => {
      if (typeof cb !== "function") return () => {};
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  });
})();
