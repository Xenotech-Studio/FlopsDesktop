"use strict";

const { contextBridge, ipcRenderer } = require("electron");

// Per-window monotonic causal sequence for live-state & export-handoff ordering (D1/D3).
let auxLiveSeqCounter = 0;
const auxItemSeqByKey = new Map();
const auxExportReqMeta = new Map(); // reqId -> { itemKey, startSeq }

function nextAuxLiveSeq(itemKey) {
  const k = String(itemKey || "").trim();
  const next = ++auxLiveSeqCounter;
  if (k) auxItemSeqByKey.set(k, next);
  return next;
}

contextBridge.exposeInMainWorld("flopsAuxWindow", {
  platform: process.platform,
  ready: (payload) => ipcRenderer.invoke("aux:ready", payload && typeof payload === "object" ? payload : {}),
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
    return ipcRenderer.invoke("aux:report-item-live-state", { itemKey, ...base, reportSeq });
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
    return () => ipcRenderer.removeListener("aux:export-item-handoff", handler);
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
    return ipcRenderer.send("aux:export-item-handoff-result", {
      reqId,
      result: { ...base, exportSeq, exportStartSeq },
    });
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
