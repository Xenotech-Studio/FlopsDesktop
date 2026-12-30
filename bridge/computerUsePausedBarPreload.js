"use strict";

const { ipcRenderer } = require("electron");

window.addEventListener("DOMContentLoaded", () => {
  const labelEl = document.getElementById("bar-label");
  const statusEl = document.getElementById("status-line");
  const allowBtn = document.getElementById("btn-allow");
  const keepBtn = document.getElementById("btn-keep");
  const stopBtn = document.getElementById("btn-stop");

  let currentBindingId = "";
  let inFlight = false;

  function setButtonsDisabled(disabled) {
    const flag = Boolean(disabled);
    if (allowBtn) allowBtn.disabled = flag;
    if (keepBtn) keepBtn.disabled = flag;
    if (stopBtn) stopBtn.disabled = flag;
  }

  function renderStatus(text, isError = false) {
    if (!statusEl) return;
    const msg = typeof text === "string" ? text.trim() : "";
    if (!msg) {
      statusEl.textContent = "";
      statusEl.className = "";
      return;
    }
    statusEl.textContent = msg;
    statusEl.className = isError ? "visible error" : "visible";
  }

  ipcRenderer.on("computer-use:paused-bar:update", (_event, payload) => {
    if (!payload || typeof payload !== "object") return;
    if (typeof payload.bindingId === "string" && payload.bindingId.trim()) {
      currentBindingId = payload.bindingId.trim();
    }
    const slotNum = Number.isInteger(Number(payload.slotNumber)) && Number(payload.slotNumber) > 0
      ? Number(payload.slotNumber)
      : 1;
    if (labelEl) {
      labelEl.textContent = `AI #${slotNum} 已暂停`;
    }
    inFlight = Boolean(payload.busy);
    setButtonsDisabled(inFlight);
    if (typeof payload.errorText === "string" && payload.errorText.trim()) {
      renderStatus(payload.errorText, true);
    } else if (typeof payload.statusText === "string" && payload.statusText.trim()) {
      renderStatus(payload.statusText, false);
    } else {
      renderStatus("", false);
    }
  });

  async function sendDecision(event, decision) {
    if (!event || event.isTrusted !== true) return;
    if (inFlight || !currentBindingId) return;
    inFlight = true;
    setButtonsDisabled(true);
    renderStatus(decision === "allow_for_binding" ? "正在恢复协作…" : (decision === "stop_unbind" ? "正在停止…" : "已保持暂停…"), false);
    try {
      const res = await ipcRenderer.invoke("computer-use:window-collab:decision", {
        bindingId: currentBindingId,
        decision,
      });
      if (!res || res.ok !== true) {
        inFlight = false;
        setButtonsDisabled(false);
        renderStatus(res?.error || "操作未同步，请重试或在对话中确认", true);
      } else if (decision === "keep_paused") {
        inFlight = false;
        setButtonsDisabled(false);
        renderStatus(res.statusText || "已保持暂停，随时可点击继续协作", false);
      }
    } catch (_err) {
      inFlight = false;
      setButtonsDisabled(false);
      renderStatus("操作未同步，请重试或在对话中确认", true);
    }
  }

  if (allowBtn) {
    allowBtn.addEventListener("click", (ev) => { void sendDecision(ev, "allow_for_binding"); });
  }
  if (keepBtn) {
    keepBtn.addEventListener("click", (ev) => { void sendDecision(ev, "keep_paused"); });
  }
  if (stopBtn) {
    stopBtn.addEventListener("click", (ev) => { void sendDecision(ev, "stop_unbind"); });
  }
});
