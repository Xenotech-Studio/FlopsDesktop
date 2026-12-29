"use strict";

// ============================================================================
// Isolated Sandbox Preload for Dual-Target Concurrent Checkbox Acceptance Window
// - Runs ONLY in Electron's isolated preload world (contextIsolation: true, sandbox: true).
// - Uses ONLY require("electron").ipcRenderer (zero Node fs/path/child_process).
// - Exposes ZERO objects, bridges, or functions to the page main world (no contextBridge).
// - Listens directly on the 4 fixed buttons (#btn-launch, #btn-start-quiet,
//   #btn-start-takeover, #btn-stop) for browser-enforced e.isTrusted === true
//   manual clicks and sends 0-argument messages strictly over the per-window-commit
//   private channels delivered to this committed main frame.
// - Pre-start auto-selection runs ONLY on trusted manual click of Start Quiet /
//   Start Takeover when this document genuinely has focus and no run is in flight;
//   NEVER touches focus/selection during an active run or probe snapshot reads.
// ============================================================================

const { ipcRenderer } = require("electron");

const HOST_BIND_CHANNEL = "flops-cu-acc:host:bind";
const DUAL_UI_PREFIX = "__DUAL_UI_V2__:";
const DUAL_RES_PREFIX = "__DUAL_RES_V2__:";
const DEFAULT_PROBE_TEXT = "这里仅用于确认输入焦点不被打断";

let initialized = false;
let boundToken = null;
let controlsDisabled = true;
let runBusy = false;
let stoppingPending = false;

let probeInput = null;
let nextStepCardEl = null;
let nextStepEl = null;
let statusEl = null;
let quietResultEl = null;
let quietTechDetailsEl = null;
let quietTechDetailEl = null;
let takeoverResultEl = null;
let takeoverTechDetailsEl = null;
let takeoverTechDetailEl = null;
let techDetailEl = null;
let btnLaunch = null;
let btnStartQuiet = null;
let btnStartTakeover = null;
let btnStop = null;

let windowBlurCount = 0;
let inputBlurCount = 0;
let documentVisibilityChanges = 0;
let lastBlurAtMs = null;

function applyToneClass(el, baseClass, tone) {
  if (!el) return;
  const safeTone = ["info", "wait", "action", "ok", "warn"].includes(tone) ? tone : "";
  el.className = safeTone ? `${baseClass} tone-${safeTone}` : baseClass;
}

function setRecommendedButton(targetKey) {
  const map = {
    launch: btnLaunch,
    quiet: btnStartQuiet,
    takeover: btnStartTakeover,
  };
  for (const [k, btn] of Object.entries(map)) {
    if (!btn) continue;
    if (k === targetKey) btn.classList.add("recommended");
    else btn.classList.remove("recommended");
  }
}

function syncButtonDisabledState() {
  const lockActionButtons = controlsDisabled || runBusy || stoppingPending;
  if (btnLaunch) btnLaunch.disabled = lockActionButtons;
  if (btnStartQuiet) btnStartQuiet.disabled = lockActionButtons;
  if (btnStartTakeover) btnStartTakeover.disabled = lockActionButtons;
  // Stop button ALWAYS stays enabled whenever controls are bound (stop priority!)
  if (btnStop) btnStop.disabled = controlsDisabled;
}

function setButtonsDisabled(disabled, message, nextStepText) {
  controlsDisabled = Boolean(disabled);
  if (controlsDisabled) {
    runBusy = false;
    stoppingPending = false;
    setRecommendedButton(null);
  }
  syncButtonDisabledState();
  if (statusEl && typeof message === "string") {
    statusEl.textContent = message;
    applyToneClass(statusEl, "", controlsDisabled ? "warn" : "");
  }
  if (nextStepEl && typeof nextStepText === "string") {
    nextStepEl.textContent = nextStepText;
    applyToneClass(nextStepCardEl, "next-card", controlsDisabled ? "warn" : "info");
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

/**
 * Safe pre-start focus & selection helper:
 * - Invoked ONLY inside a browser-enforced e.isTrusted === true click handler on
 *   #btn-start-quiet or #btn-start-takeover, strictly BEFORE sending IPC and strictly
 *   when no run is in flight (`!runBusy && !stoppingPending`).
 * - NEVER fakes focus when the window/document itself does not have focus.
 * - Preserves any existing non-empty user selection in #probe-input.
 */
function prepareProbeSelectionBeforeTrustedStart() {
  if (controlsDisabled || runBusy || stoppingPending || !probeInput) return false;
  if (typeof document.hasFocus !== "function" || document.hasFocus() !== true) {
    return false;
  }
  if (!probeInput.value) {
    probeInput.value = DEFAULT_PROBE_TEXT;
  }
  const alreadyFocused = document.activeElement === probeInput;
  const selStart = typeof probeInput.selectionStart === "number" ? probeInput.selectionStart : 0;
  const selEnd = typeof probeInput.selectionEnd === "number" ? probeInput.selectionEnd : 0;
  if (!alreadyFocused && typeof probeInput.focus === "function") {
    probeInput.focus();
  }
  if (selEnd <= selStart && typeof probeInput.setSelectionRange === "function") {
    probeInput.setSelectionRange(0, probeInput.value.length);
  }
  return true;
}

function applyStructuredResult(raw, summaryEl, detailsEl, detailEl) {
  if (!summaryEl || typeof raw !== "string") return;
  if (raw.startsWith(DUAL_RES_PREFIX)) {
    try {
      const parsed = JSON.parse(raw.slice(DUAL_RES_PREFIX.length));
      if (parsed && typeof parsed === "object") {
        summaryEl.textContent = typeof parsed.summary === "string" ? parsed.summary : "";
        applyToneClass(summaryEl, "result-summary", parsed.tone || "");
        if (detailsEl && detailEl) {
          const detailText = typeof parsed.detail === "string" ? parsed.detail.trim() : "";
          detailEl.textContent = detailText;
          detailsEl.hidden = detailText.length === 0;
        }
        return;
      }
    } catch (_e) {
      /* fall through to plain text */
    }
  }
  summaryEl.textContent = raw;
  applyToneClass(summaryEl, "result-summary", "");
  if (detailsEl && detailEl) {
    detailEl.textContent = "";
    detailsEl.hidden = true;
  }
}

function applyStructuredUiStatus(raw) {
  if (typeof raw !== "string") return;
  if (raw.startsWith(DUAL_UI_PREFIX)) {
    try {
      const parsed = JSON.parse(raw.slice(DUAL_UI_PREFIX.length));
      if (parsed && typeof parsed === "object") {
        // While a manual stop is in flight, drop any late non-stop status (never urge user to click after stop!)
        if (stoppingPending && parsed.phase !== "stopped" && parsed.phase !== "stopping") {
          return;
        }
        if (parsed.phase === "stopped") {
          stoppingPending = false;
          runBusy = false;
        } else if (typeof parsed.running === "boolean") {
          runBusy = parsed.running;
        }
        if (typeof parsed.launchLabel === "string" && parsed.launchLabel && btnLaunch) {
          btnLaunch.textContent = parsed.launchLabel;
        }
        if (typeof parsed.nextStep === "string" && nextStepEl) {
          nextStepEl.textContent = parsed.nextStep;
          applyToneClass(nextStepCardEl, "next-card", parsed.tone || "info");
        }
        if (typeof parsed.status === "string" && statusEl) {
          statusEl.textContent = parsed.status;
          applyToneClass(statusEl, "", parsed.tone || "");
        }
        if (typeof parsed.detail === "string" && parsed.detail && techDetailEl) {
          techDetailEl.textContent = parsed.detail;
        }
        if ("recommended" in parsed) {
          setRecommendedButton(parsed.recommended);
        }
        syncButtonDisabledState();
        return;
      }
    } catch (_e) {
      /* fall through to plain text */
    }
  }
  if (stoppingPending) return;
  if (statusEl) {
    statusEl.textContent = raw;
    applyToneClass(statusEl, "", "");
  }
}

function attachDomListenersOnce() {
  if (initialized) {
    return Boolean(
      probeInput &&
      statusEl &&
      quietResultEl &&
      takeoverResultEl &&
      btnLaunch &&
      btnStartQuiet &&
      btnStartTakeover &&
      btnStop,
    );
  }
  probeInput = document.getElementById("probe-input");
  nextStepCardEl = document.getElementById("next-step-card");
  nextStepEl = document.getElementById("next-step");
  statusEl = document.getElementById("status");
  quietResultEl = document.getElementById("quiet-result");
  quietTechDetailsEl = document.getElementById("quiet-tech-details");
  quietTechDetailEl = document.getElementById("quiet-tech-detail");
  takeoverResultEl = document.getElementById("takeover-result");
  takeoverTechDetailsEl = document.getElementById("takeover-tech-details");
  takeoverTechDetailEl = document.getElementById("takeover-tech-detail");
  techDetailEl = document.getElementById("tech-detail");
  btnLaunch = document.getElementById("btn-launch");
  btnStartQuiet = document.getElementById("btn-start-quiet");
  btnStartTakeover = document.getElementById("btn-start-takeover");
  btnStop = document.getElementById("btn-stop");

  if (
    !probeInput ||
    !statusEl ||
    !quietResultEl ||
    !takeoverResultEl ||
    !btnLaunch ||
    !btnStartQuiet ||
    !btnStartTakeover ||
    !btnStop
  ) {
    setButtonsDisabled(true, "测试台加载不完整，请关闭后重新打开。", "测试台异常，请关闭后重新打开。");
    return false;
  }

  initialized = true;
  setButtonsDisabled(true, "正在连接测试台，请稍候…", "正在连接测试台，请稍候…");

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

  // Focus-preserving mousedown on Quiet, Takeover & Stop (strictly e.isTrusted === true)
  for (const btn of [btnStartQuiet, btnStartTakeover, btnStop]) {
    btn.addEventListener("mousedown", (e) => {
      if (e && e.isTrusted === true && !controlsDisabled && !btn.disabled) {
        e.preventDefault();
      }
    });
  }

  // Direct isolated-world click listeners: ONLY e.isTrusted === true manual clicks send 0-arg fixed actions
  btnLaunch.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || runBusy || stoppingPending || btnLaunch.disabled || !boundToken) return;
    runBusy = true;
    syncButtonDisabledState();
    ipcRenderer.send(`flops-cu-acc:action:launch_targets:${boundToken}`);
  });
  btnStartQuiet.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || runBusy || stoppingPending || btnStartQuiet.disabled || !boundToken) return;
    prepareProbeSelectionBeforeTrustedStart();
    runBusy = true;
    syncButtonDisabledState();
    ipcRenderer.send(`flops-cu-acc:action:start_quiet_round:${boundToken}`);
  });
  btnStartTakeover.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || runBusy || stoppingPending || btnStartTakeover.disabled || !boundToken) return;
    prepareProbeSelectionBeforeTrustedStart();
    runBusy = true;
    syncButtonDisabledState();
    ipcRenderer.send(`flops-cu-acc:action:start_takeover_round:${boundToken}`);
  });
  btnStop.addEventListener("click", (e) => {
    if (!e || e.isTrusted !== true || controlsDisabled || btnStop.disabled || !boundToken) return;
    stoppingPending = true;
    runBusy = false;
    setRecommendedButton(null);
    syncButtonDisabledState();
    if (nextStepEl) {
      nextStepEl.textContent = "正在停止本次测试，请稍候…";
      applyToneClass(nextStepCardEl, "next-card", "wait");
    }
    if (statusEl) {
      statusEl.textContent = "正在停止本次测试并关闭 A、B 窗口…";
      applyToneClass(statusEl, "", "wait");
    }
    ipcRenderer.send(`flops-cu-acc:action:stop:${boundToken}`);
  });

  return true;
}

function handleHostBind(payload) {
  if (boundToken !== null) return;
  const token = payload && typeof payload === "object" && typeof payload.bindToken === "string"
    ? payload.bindToken.trim()
    : "";
  if (!token || token.length < 16 || token.length > 128) {
    setButtonsDisabled(true, "测试台连接验证失败，请关闭后重新打开。", "连接失败，请关闭本窗口重试。");
    return;
  }
  const domReady = attachDomListenersOnce();
  if (!domReady) {
    ipcRenderer.send(`flops-cu-acc:host:bind-ack:${token}`, { ok: false, reason: "dom_elements_missing" });
    return;
  }

  boundToken = token;
  runBusy = false;
  stoppingPending = false;
  setButtonsDisabled(
    false,
    "已就绪：先点「打开 A、B 窗口」开始。",
    "先确认设置页已开启「桌面控制」，再点「打开 A、B 窗口」。",
  );
  setRecommendedButton("launch");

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
      setButtonsDisabled(
        true,
        typeof msg.text === "string" ? msg.text : "测试台已关闭，请重新从菜单打开。",
        "测试台已关闭，请重新从菜单打开。",
      );
      return;
    }
    if (typeof msg.text === "string") {
      applyStructuredUiStatus(msg.text);
    }
    if (typeof msg.quietResultText === "string") {
      applyStructuredResult(msg.quietResultText, quietResultEl, quietTechDetailsEl, quietTechDetailEl);
    }
    if (typeof msg.takeoverResultText === "string") {
      applyStructuredResult(msg.takeoverResultText, takeoverResultEl, takeoverTechDetailsEl, takeoverTechDetailEl);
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
