"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const rootEl = document.documentElement;
  const actionBox = document.getElementById("cu-border-action");
  const actionText = document.getElementById("cu-border-action-text");

  ipcRenderer.on("computer-use:border:update", (_event, payload) => {
    if (!payload || typeof payload !== "object") return;
    if (typeof payload.dark === "boolean") {
      rootEl.dataset.theme = payload.dark ? "dark" : "light";
    }
    const isActive = payload.active !== false;
    rootEl.dataset.active = isActive ? "1" : "0";

    const dock = payload.dockOffset;
    if (dock && typeof dock === "object") {
      if (Number.isFinite(Number(dock.left))) {
        rootEl.style.setProperty("--dock-left", `${Math.round(Number(dock.left))}px`);
      }
      if (Number.isFinite(Number(dock.bottom))) {
        rootEl.style.setProperty("--dock-bottom", `${Math.round(Number(dock.bottom))}px`);
      }
      if (Number.isFinite(Number(dock.height))) {
        rootEl.style.setProperty("--dock-height", `${Math.round(Number(dock.height))}px`);
      }
      if (Number.isFinite(Number(dock.maxWidth))) {
        rootEl.style.setProperty("--dock-max-width", `${Math.round(Number(dock.maxWidth))}px`);
      }
    }

    const label = typeof payload.label === "string" ? payload.label.trim() : "";
    if (actionText) {
      actionText.textContent = label;
    }
    if (actionBox) {
      actionBox.classList.toggle("has-label", Boolean(isActive && label));
    }
  });
});
