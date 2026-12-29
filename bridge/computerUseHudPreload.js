"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const rootEl = document.documentElement;
  const actionEl = document.getElementById("cu-hud-action");
  const stopBtn = document.getElementById("cu-hud-stop");

  ipcRenderer.on("computer-use:hud:update", (_event, payload) => {
    if (!payload || typeof payload !== "object") return;
    if (typeof payload.label === "string") {
      if (actionEl) actionEl.textContent = payload.label;
      if (stopBtn) {
        stopBtn.title = payload.label ? `${payload.label}（点击立即停止）` : "立即停止 AI 桌面控制";
      }
    }
    if (typeof payload.dark === "boolean") {
      rootEl.dataset.theme = payload.dark ? "dark" : "light";
    }
    if (typeof payload.mode === "string" && payload.mode) {
      rootEl.dataset.mode = payload.mode;
    }
    if (typeof payload.state === "string" && payload.state) {
      rootEl.dataset.state = payload.state;
    } else {
      delete rootEl.dataset.state;
    }
  });

  if (stopBtn) {
    stopBtn.addEventListener("click", () => {
      void ipcRenderer.invoke("computer-use:hud:emergency-stop");
    });
  }
});
