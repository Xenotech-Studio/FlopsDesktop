"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const actionEl = document.getElementById("cu-hud-action");
  const stopBtn = document.getElementById("cu-hud-stop");

  ipcRenderer.on("computer-use:hud:update", (_event, payload) => {
    if (actionEl && payload && typeof payload.label === "string") {
      actionEl.textContent = payload.label;
    }
    if (payload && typeof payload.dark === "boolean") {
      document.documentElement.dataset.theme = payload.dark ? "dark" : "light";
    }
  });

  if (stopBtn) {
    stopBtn.addEventListener("click", () => {
      void ipcRenderer.invoke("computer-use:hud:emergency-stop");
    });
  }
});
