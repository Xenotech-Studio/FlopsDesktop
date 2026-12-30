"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/**
 * Minimal sandboxed preload for the transient, in-memory tab-drag preview window.
 * Strictly read-only presentation channel — no navigation, no storage, no network.
 */
contextBridge.exposeInMainWorld("flopsDragPreview", {
  onUpdate: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("aux-preview:update", handler);
    return () => ipcRenderer.removeListener("aux-preview:update", handler);
  },
  onClear: (cb) => {
    if (typeof cb !== "function") return () => {};
    const handler = (_e, data) => {
      try {
        cb(data);
      } catch (_err) {}
    };
    ipcRenderer.on("aux-preview:clear", handler);
    return () => ipcRenderer.removeListener("aux-preview:clear", handler);
  },
});
