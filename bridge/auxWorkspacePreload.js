"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("flopsAuxWindow", {
  platform: process.platform,
  ready: () => ipcRenderer.invoke("aux:ready"),
  getState: () => ipcRenderer.invoke("aux:get-state"),
  setViewportBounds: (bounds) => ipcRenderer.invoke("aux:set-viewport-bounds", bounds),
  syncConversation: (conversationId) =>
    ipcRenderer.invoke("aux:sync-conversation", { conversationId, userInitiated: true }),
  selectInnerTab: (itemKey) => ipcRenderer.invoke("aux:select-inner-tab", { itemKey }),
  reorderInnerTab: (conversationId, itemKey, toIndex) =>
    ipcRenderer.invoke("aux:reorder-inner-tab", { conversationId, itemKey, toIndex }),
  reclaimItem: (itemKey, activateInMain = true) =>
    ipcRenderer.invoke("aux:reclaim-item", { itemKey, activateInMain }),
  reclaimConversation: (conversationId, activateInMain = true) =>
    ipcRenderer.invoke("aux:reclaim-conversation", { conversationId, activateInMain }),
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
  onMaximizedState: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => cb(data);
    ipcRenderer.on("app:window-maximized-state", handler);
    return () => ipcRenderer.removeListener("app:window-maximized-state", handler);
  },
});
