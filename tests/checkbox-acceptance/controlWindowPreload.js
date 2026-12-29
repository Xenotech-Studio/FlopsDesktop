"use strict";

// ============================================================================
// Isolated Sandbox Preload for Dev-Host Offline Checkbox Acceptance Window
// - Runs ONLY in Electron's isolated preload world (contextIsolation: true, sandbox: true).
// - Uses ONLY require("electron").ipcRenderer (zero Node fs/path/child_process).
// - Exposes ZERO objects, bridges, or functions to the page main world (no contextBridge).
// - Listens directly on the 3 fixed buttons (#btn-launch, #btn-start, #btn-stop) for
//   browser-enforced e.isTrusted === true manual clicks and sends 0-argument messages
//   strictly over the per-window-commit private channels delivered to this committed main frame.
// - Buttons remain disabled until the trusted host completes did-finish-load verification
//   and delivers the per-commit bind token; never pretends to be connected.
// ============================================================================

const { ipcRenderer } = require("electron");

const HOST_BIND_CHANNEL = "flops-cu-acc:host:bind";

let initialized = false;
let boundToken = null;
let controlsDisabled = true;

let probeInput = null;
let statusEl = null;
let btnLaunch = null;
let btnStart = null;
let btnStop = null;

let windowBlurCount = 0;
let inputBlurCount = 0;
let documentVisibilityChanges = 0;
let lastBlurAtMs = null;

function setButtonsDisabled(disabled, message) {
  controlsDisabled = Boolean(disabled);
  if (btnLaunch) btnLaunch.disabled = controlsDisabled;
  if (btnStart) btnStart.disabled = controlsDisabled;
  if (btnStop) btnStop.disabled = controlsDisabled;
  if (statusEl && typeof message === "string") {
    statusEl.textContent = message;
  }
}

function readProbeSnapshot() {
  if (!probeInput) {
    return { observed: false, reason: "probe_input_missing" };
  }
  const selStart = typeof probeInput.selectionStart === "number" ? probeInput.selectionStart : null;
  const selEnd = typeof probeInput.selectionEnd === "number" ? probeInput.selectionEnd : null;
  return {
    observed: true,
    windowHasFocus: typeof document.hasFocus === "function" ? document.hasFocus() === true : false,
    inputFocused: document.activeElement === probeInput,
    selectionStart: selStart,
    selectionEnd: selEnd,
    windowBlurCount,
    inputBlurCount,
    documentVisibilityChanges,
    lastBlurAtMs,
  };
}

function attachDomListenersOnce() {
  if (initialized) return Boolean(probeInput && statusEl && btnLaunch && btnStart && btnStop);
  probeInput = document.getElementById("probe-input");
  statusEl = document.getElementById("status");
  btnLaunch = document.getElementById("btn-launch");
  btnStart = document.getElementById("btn-start");
  btnStop = document.getElementById("btn-stop");

  if (!probeInput || !statusEl || !btnLaunch || !btnStart || !btnStop) {
    setButtonsDisabled(true, "Blocked: required control page elements missing.");
    return false;
  }

  initialized = true;
  setButtonsDisabled(true, "Blocked: waiting for trusted host binding.");

  window.addEventListener("blur", () => {
    windowBlurCount += 1;
    lastBlurAtMs = Date.now();
  });
  probeInput.addEventListener("blur", () => {
    inputBlurCount += 1;
    lastBlurAtMs = Date.now();
  });
  document.addEventListener("visibilitychange", () => {
    documentVisibilityChanges += 1;
  });

  // Focus-preserving mousedown on Start Check & Stop (only for real trusted manual events)
  btnStart.addEventListener("mousedown", (e) => {
    if (e && e.isTrusted === true && !controlsDisabled && !btnStart.disabled) {
      e.preventDefault();
    }
  });
  btnStop.addEventListener("mousedown", (e) => {
    if (e && e.isTrusted === true && !controlsDisabled && !btnStop.disabled) {
      e.preventDefault();
    }
  });

  // Direct isolated-world click listeners: ONLY e.isTrusted === true manual clicks send 0-arg fixed actions
  btnLaunch.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || btnLaunch.disabled || !boundToken) return;
    ipcRenderer.send(`flops-cu-acc:action:launch_target:${boundToken}`);
  });
  btnStart.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || btnStart.disabled || !boundToken) return;
    ipcRenderer.send(`flops-cu-acc:action:start_check:${boundToken}`);
  });
  btnStop.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || btnStop.disabled || !boundToken) return;
    ipcRenderer.send(`flops-cu-acc:action:stop:${boundToken}`);
  });

  return true;
}

function handleHostBind(payload) {
  // Single-bind only per document load; reject malformed or duplicate binds
  if (boundToken !== null) return;
  const token = payload && typeof payload === "object" && typeof payload.bindToken === "string"
    ? payload.bindToken.trim()
    : "";
  if (!token || token.length < 16 || token.length > 128) {
    setButtonsDisabled(true, "Blocked: invalid host bind token.");
    return;
  }
  const domReady = attachDomListenersOnce();
  if (!domReady) {
    ipcRenderer.send(`flops-cu-acc:host:bind-ack:${token}`, { ok: false, reason: "dom_elements_missing" });
    return;
  }

  boundToken = token;
  setButtonsDisabled(false, "Idle — waiting for manual action.");

  // Read-only probe query handler (NO executeJavaScript, NO user gesture simulation)
  ipcRenderer.on(`flops-cu-acc:probe:req:${token}`, (_ev, req) => {
    if (!req || typeof req !== "object" || typeof req.reqId !== "string") return;
    if (req.op === "resetAndCaptureBefore") {
      windowBlurCount = 0;
      inputBlurCount = 0;
      documentVisibilityChanges = 0;
      lastBlurAtMs = null;
      ipcRenderer.send(`flops-cu-acc:probe:reply:${token}`, {
        reqId: req.reqId,
        snapshot: readProbeSnapshot(),
      });
      return;
    }
    if (req.op === "readState") {
      ipcRenderer.send(`flops-cu-acc:probe:reply:${token}`, {
        reqId: req.reqId,
        snapshot: readProbeSnapshot(),
      });
    }
  });

  ipcRenderer.on(`flops-cu-acc:status:${token}`, (_ev, msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.disableControls === true) {
      setButtonsDisabled(true, typeof msg.text === "string" ? msg.text : "Blocked: control window disabled.");
      return;
    }
    if (typeof msg.text === "string" && statusEl) {
      statusEl.textContent = msg.text;
    }
  });

  ipcRenderer.send(`flops-cu-acc:host:bind-ack:${token}`, { ok: true });
}

let pendingBindPayload = null;
ipcRenderer.on(HOST_BIND_CHANNEL, (_event, payload) => {
  if (document.readyState === "loading") {
    pendingBindPayload = payload;
    return;
  }
  handleHostBind(payload);
});

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    attachDomListenersOnce();
    if (pendingBindPayload !== null) {
      const p = pendingBindPayload;
      pendingBindPayload = null;
      handleHostBind(p);
    }
  });
} else {
  attachDomListenersOnce();
}
