"use strict";

const crypto = require("node:crypto");
const http = require("node:http");
const path = require("node:path");

const {
  isSupportedPlatform,
  normalizeModifiers,
  resolveKeyCode,
  normalizeButton,
  normalizeClickCount,
  normalizeScrollDeltas,
  normalizeTypeText,
  normalizeDragDuration,
  normalizeSetCheckboxArgs,
  normalizeWindowActionArgs,
  collectDisplays,
  computeDisplayTopologyHash,
  resolveDisplay,
  resolveDisplayPoint,
  describeActionForHud,
} = require("./computerUseProtocol");
const { createMacosComputerUseBackend } = require("./computerUseMacos");
const { createWindowsComputerUseBackend } = require("./computerUseWindows");
const {
  createComputerUseHud,
  DEFAULT_HUD_AUTO_HIDE_MS,
  DEFAULT_PREEMPT_STOP_GRACE_MS,
} = require("./computerUseHud");
const {
  createDirectUiSessionManager,
  normalizeTrustedSessionOwner,
} = require("./computerUseDirectUiSessions");
const { createSessionPointerOverlayManager } = require("./computerUsePointers");

const HUD_AUTO_HIDE_MS = DEFAULT_HUD_AUTO_HIDE_MS;
const PREEMPT_STOP_GRACE_MS = DEFAULT_PREEMPT_STOP_GRACE_MS;
const CURSOR_AUTO_HIDE_MS = 3500;
const MAX_CANCELLED_TASK_IDS = 128;
const MAX_CLEARED_VISUAL_HOLD_KEYS = 512;
const DEFAULT_VISUAL_HOLD_ORPHAN_TIMEOUT_MS = 30 * 60 * 1000;
const VISUAL_ID_HEX_RE = /^[0-9a-f]{32}$/;
const DEFAULT_SCREENSHOT_COMPOSE_DELAY_MS = 35;

function normalizeVisualHoldIdentity(rawOwner, rawRunId, rawVisualId) {
  const owner = normalizeTrustedSessionOwner(rawOwner);
  if (!owner) return null;
  if (typeof rawRunId !== "string") return null;
  const runId = rawRunId.trim();
  if (!runId || runId.length > 256) return null;
  if (typeof rawVisualId !== "string" || !VISUAL_ID_HEX_RE.test(rawVisualId)) return null;
  const key = JSON.stringify([owner.account_id, owner.conversation_id, runId, rawVisualId]);
  return Object.freeze({
    key,
    accountId: owner.account_id,
    conversationId: owner.conversation_id,
    runId,
    visualId: rawVisualId,
  });
}

const POINTER_OBSERVATION_KEYS = Object.freeze([
  "version",
  "observationValid",
  "windowComplete",
  "invalidReasons",
  "observedExternalMouseEvents",
  "observedOwnMouseEchoEvents",
  "controlEpochDelta",
  "netCursorDisplacement",
]);

const POINTER_OBSERVATION_INVALID_REASONS = Object.freeze([
  "listener_unhealthy",
  "listener_faulted",
  "listener_interrupted_or_recovered",
  "permission_missing",
  "timeout",
  "cancelled",
  "disconnected",
  "exception",
  "legacy_backend_missing_evidence",
  "pre_sample_unavailable",
  "post_sample_unavailable",
  "window_incomplete",
  "malformed_observation",
]);
const POINTER_OBSERVATION_INVALID_REASON_SET = new Set(POINTER_OBSERVATION_INVALID_REASONS);

function makeInvalidPointerObservation(reasons = []) {
  const unique = [];
  for (const r of Array.isArray(reasons) ? reasons : [reasons]) {
    if (typeof r === "string" && POINTER_OBSERVATION_INVALID_REASON_SET.has(r) && !unique.includes(r)) {
      unique.push(r);
    }
  }
  if (unique.length === 0) {
    unique.push("window_incomplete");
  }
  return {
    version: 1,
    observationValid: false,
    windowComplete: false,
    invalidReasons: unique,
    observedExternalMouseEvents: null,
    observedOwnMouseEchoEvents: null,
    controlEpochDelta: null,
    netCursorDisplacement: null,
  };
}

function mapControllerErrorCodeToPointerReason(code) {
  if (code === "accessibility_denied" || code === "input_desktop_unavailable" || code === "uipi_elevated_target") {
    return "permission_missing";
  }
  if (code === "input_listener_unavailable") return "listener_unhealthy";
  if (code === "operation_timeout" || code === "helper_timeout") return "timeout";
  if (code === "cancelled" || code === "interrupted_by_user") return "cancelled";
  if (code === "unsupported_operation") return "legacy_backend_missing_evidence";
  if (code === "native_exception" || code === "helper_exception") return "exception";
  return "window_incomplete";
}

function normalizePointerObservation(rawObs, extraInvalidReasons = []) {
  const extra = [];
  for (const r of Array.isArray(extraInvalidReasons) ? extraInvalidReasons : []) {
    if (typeof r === "string" && POINTER_OBSERVATION_INVALID_REASON_SET.has(r) && !extra.includes(r)) {
      extra.push(r);
    }
  }

  if (!rawObs || typeof rawObs !== "object" || Array.isArray(rawObs)) {
    return makeInvalidPointerObservation(extra.length > 0 ? extra : ["legacy_backend_missing_evidence"]);
  }

  const keys = Object.keys(rawObs);
  const hasExactKeys =
    keys.length === POINTER_OBSERVATION_KEYS.length &&
    POINTER_OBSERVATION_KEYS.every((k) => Object.prototype.hasOwnProperty.call(rawObs, k));

  const reasons = [...extra];
  const pushReason = (r) => {
    if (POINTER_OBSERVATION_INVALID_REASON_SET.has(r) && !reasons.includes(r)) {
      reasons.push(r);
    }
  };

  if (!hasExactKeys || rawObs.version !== 1 || typeof rawObs.observationValid !== "boolean" || typeof rawObs.windowComplete !== "boolean") {
    pushReason("malformed_observation");
  }

  if (!Array.isArray(rawObs.invalidReasons)) {
    pushReason("malformed_observation");
  } else {
    for (const item of rawObs.invalidReasons) {
      if (typeof item === "string" && POINTER_OBSERVATION_INVALID_REASON_SET.has(item)) {
        pushReason(item);
      } else {
        pushReason("malformed_observation");
      }
    }
  }

  const ext = rawObs.observedExternalMouseEvents;
  const own = rawObs.observedOwnMouseEchoEvents;
  const epDelta = rawObs.controlEpochDelta;
  const netDisp = rawObs.netCursorDisplacement;

  const isNonNegSafeInt = (v) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const isFiniteNonNegNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

  if (rawObs.observationValid === true) {
    if (!rawObs.windowComplete) pushReason("window_incomplete");
    if (!isNonNegSafeInt(ext) || !isNonNegSafeInt(own) || !isNonNegSafeInt(epDelta) || !isFiniteNonNegNum(netDisp)) {
      pushReason("malformed_observation");
    }
  } else {
    if ((ext !== null && !isNonNegSafeInt(ext)) ||
        (own !== null && !isNonNegSafeInt(own)) ||
        (epDelta !== null && !isNonNegSafeInt(epDelta)) ||
        (netDisp !== null && !isFiniteNonNegNum(netDisp))) {
      pushReason("malformed_observation");
    }
    if (reasons.length === 0) {
      pushReason(rawObs.windowComplete === false ? "window_incomplete" : "malformed_observation");
    }
  }

  if (reasons.length > 0 || rawObs.observationValid !== true || rawObs.windowComplete !== true) {
    return makeInvalidPointerObservation(reasons);
  }

  return {
    version: 1,
    observationValid: true,
    windowComplete: true,
    invalidReasons: [],
    observedExternalMouseEvents: ext,
    observedOwnMouseEchoEvents: own,
    controlEpochDelta: epDelta,
    netCursorDisplacement: netDisp,
  };
}

function createComputerUseController(deps = {}) {
  const {
    app,
    BrowserWindow,
    screen,
    powerMonitor,
    desktopCapturer,
    systemPreferences,
    nativeTheme,
    settings,
    getMainWindow = () => null,
    effectiveAppearanceIsDark = () => Boolean(nativeTheme?.shouldUseDarkColors),
    registerMotionWebContents = null,
    platform = process.platform,
    arch = process.arch,
    appRoot = path.resolve(__dirname, ".."),
    addonPath = null,
    backendOverride = null,
    hudAutoHideMs = HUD_AUTO_HIDE_MS,
    preemptStopGraceMs = PREEMPT_STOP_GRACE_MS,
    cursorAutoHideMs = CURSOR_AUTO_HIDE_MS,
    visualHoldOrphanTimeoutMs = DEFAULT_VISUAL_HOLD_ORPHAN_TIMEOUT_MS,
    screenshotComposeDelayMs = DEFAULT_SCREENSHOT_COMPOSE_DELAY_MS,
    windowFrameTrackIntervalMs = 180,
    experimentalDirectUiEnabled = false,
    multiSessionDirectUiEnabled = false,
    windowDirectUiEnabled = (platform === "darwin"),
    requireExplicitSharedHardwareMode = true,
    humanReleaseIdleMs = 1500,
    defaultPostActionObserveAfterMs = 500,
    onWindowCollaborationDecision = null,
    now = () => Date.now(),
  } = deps;

  const supported = isSupportedPlatform(platform);
  const sessionNonce = crypto.randomBytes(4).toString("hex");

  let bridgeServer = null;
  let bridgeInfo = null;
  let latestScreenshotSeq = 0;
  let cursorWindow = null;
  let cursorBoundsKey = "";
  let cursorHideTimer = null;
  let cursorVisible = false;
  let lastCursorPayload = null;
  let lastActivity = null;
  let destroyed = false;

  // Dual generations: frame_generation tracks display/topology/preemption/power validity;
  // control_epoch tracks native preemption/cancellation epoch.
  let frameSeq = 1;
  let lastTopologyHash = "";
  let lastObservedNativeEpoch = 1;
  let globalCancelEpoch = 0;
  let toggleGen = 0;
  let activeInputTask = null; // { taskId, command, startedAt, cancelled, cancelReason }
  let screenListenersBound = false;
  let powerListenersBound = false;
  const cancelledTaskIds = new Set();
  const activeVisualHolds = new Map(); // key -> { key, display, displayIds: Set, label, command, mode, bindingId, bindingIds: Set, orderSeq, updatedAt, orphanTimer }
  const clearedVisualHoldKeys = new Set();
  const inFlightScreenshotVisualKeys = new Map(); // key -> count
  const inFlightIndependentVisualByKey = new Map(); // visualHoldKey -> Map<bindingId, count>
  const inFlightIndependentKeysByBinding = new Map(); // bindingId -> Map<visualHoldKey | "__no_hold__", count>
  const noHoldFrameTimersByBindingId = new Map(); // bindingId -> Timeout (bounded auto-hide when no visualHold is attached)
  let screenshotSuppressionDepth = 0;
  let suppressionWaveHudGen = 0;
  let suppressionWaveActionSeq = 0;
  let suppressionWaveFrameSeq = 0;
  let suppressionWaveToggleGen = 0;
  let suppressionWaveGlobalCancelEpoch = 0;
  let pendingLegacyScreenshotRestore = null; // metadata-only (NEVER holds image/base64)
  let visualHoldOrderSeq = 0;
  let visualEpoch = 0;
  let independentVisualEpoch = 0;

  function invalidatePendingScreenshotRestore() {
    pendingLegacyScreenshotRestore = null;
  }

  function getLatestVisualHoldEntry() {
    let latest = null;
    for (const entry of activeVisualHolds.values()) {
      if (!latest || (entry.orderSeq || 0) >= (latest.orderSeq || 0)) {
        latest = entry;
      }
    }
    return latest;
  }

  function getLatestVisualHoldKey() {
    const latest = getLatestVisualHoldEntry();
    return latest ? latest.key : null;
  }

  function canSyncActiveVisualHud() {
    return Boolean(
      !destroyed &&
      readEnabledSetting() &&
      activeVisualHolds.size > 0 &&
      !activeInputTask &&
      !(typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) &&
      !Boolean(directUiSessions?.hasInFlightOps?.()) &&
      screenshotSuppressionDepth === 0 &&
      hud.getMode() === "active",
    );
  }

  function rememberClearedVisualKey(key) {
    if (!key) return;
    clearedVisualHoldKeys.add(key);
    while (clearedVisualHoldKeys.size > MAX_CLEARED_VISUAL_HOLD_KEYS) {
      const oldest = clearedVisualHoldKeys.values().next().value;
      if (oldest === undefined) break;
      clearedVisualHoldKeys.delete(oldest);
    }
  }

  function deleteVisualHoldEntry(key) {
    const entry = activeVisualHolds.get(key);
    if (!entry) return false;
    if (entry.orphanTimer) {
      clearTimeout(entry.orphanTimer);
      entry.orphanTimer = null;
    }
    activeVisualHolds.delete(key);
    return true;
  }

  function clearNoHoldFrameTimer(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    const timer = noHoldFrameTimersByBindingId.get(bid);
    if (timer) {
      clearTimeout(timer);
      noHoldFrameTimersByBindingId.delete(bid);
    }
  }

  function clearAllNoHoldFrameTimers() {
    for (const timer of noHoldFrameTimersByBindingId.values()) {
      clearTimeout(timer);
    }
    noHoldFrameTimersByBindingId.clear();
  }

  function armNoHoldFrameAutoHide(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid || destroyed) return;
    clearNoHoldFrameTimer(bid);
    const hideMs = Number(hudAutoHideMs);
    if (!Number.isFinite(hideMs) || hideMs <= 0) return;
    const timer = setTimeout(() => {
      if (noHoldFrameTimersByBindingId.get(bid) !== timer) return;
      noHoldFrameTimersByBindingId.delete(bid);
      if (destroyed) return;
      if (hasActiveVisualHoldForBinding(bid) || hasNonClearedInFlightIndependentOpForBinding(bid)) return;
      const humanState = directUiSessions?.getBindingHumanControlState?.(bid);
      if (humanState === "paused_for_human") return;
      sessionPointers?.clearSessionPointer?.(bid);
      sessionPointers?.clearSessionWindowFrame?.(bid);
      syncStopOnlyHudsForIndependentSessions("no_hold_auto_hide");
      if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
        stopWindowFrameTracker();
      }
    }, hideMs);
    timer.unref?.();
    noHoldFrameTimersByBindingId.set(bid, timer);
  }

  function trackInFlightIndependentStart(bindingId, visualHoldKey) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    const keyTag = visualHoldKey ? String(visualHoldKey) : "__no_hold__";
    clearNoHoldFrameTimer(bid);
    let byKey = inFlightIndependentKeysByBinding.get(bid);
    if (!byKey) {
      byKey = new Map();
      inFlightIndependentKeysByBinding.set(bid, byKey);
    }
    byKey.set(keyTag, (byKey.get(keyTag) || 0) + 1);
    if (visualHoldKey) {
      let byBid = inFlightIndependentVisualByKey.get(keyTag);
      if (!byBid) {
        byBid = new Map();
        inFlightIndependentVisualByKey.set(keyTag, byBid);
      }
      byBid.set(bid, (byBid.get(bid) || 0) + 1);
    }
  }

  function trackInFlightIndependentEnd(bindingId, visualHoldKey) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return;
    const keyTag = visualHoldKey ? String(visualHoldKey) : "__no_hold__";
    const byKey = inFlightIndependentKeysByBinding.get(bid);
    if (byKey) {
      const next = (byKey.get(keyTag) || 0) - 1;
      if (next <= 0) byKey.delete(keyTag);
      else byKey.set(keyTag, next);
      if (byKey.size === 0) inFlightIndependentKeysByBinding.delete(bid);
    }
    if (visualHoldKey) {
      const byBid = inFlightIndependentVisualByKey.get(keyTag);
      if (byBid) {
        const next = (byBid.get(bid) || 0) - 1;
        if (next <= 0) byBid.delete(bid);
        else byBid.set(bid, next);
        if (byBid.size === 0) inFlightIndependentVisualByKey.delete(keyTag);
      }
    }
  }

  function hasActiveVisualHoldForBinding(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return false;
    for (const entry of activeVisualHolds.values()) {
      if (entry.bindingIds && entry.bindingIds.has(bid)) return true;
      if (entry.bindingId === bid) return true;
    }
    return false;
  }

  function hasNonClearedInFlightIndependentOpForBinding(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return false;
    const byKey = inFlightIndependentKeysByBinding.get(bid);
    if (!byKey || byKey.size === 0) return false;
    for (const keyTag of byKey.keys()) {
      if (keyTag === "__no_hold__" || !clearedVisualHoldKeys.has(keyTag)) {
        return true;
      }
    }
    return false;
  }

  function isBindingBlockedByClearedVisualHold(bindingId) {
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    if (!bid) return false;
    if (hasActiveVisualHoldForBinding(bid)) return false;
    const byKey = inFlightIndependentKeysByBinding.get(bid);
    if (!byKey || byKey.size === 0) return false;
    let hasAnyCleared = false;
    for (const keyTag of byKey.keys()) {
      if (keyTag === "__no_hold__" || !clearedVisualHoldKeys.has(keyTag)) {
        return false;
      }
      hasAnyCleared = true;
    }
    return hasAnyCleared;
  }

  function clearAllVisualHolds(_reason = "") {
    visualEpoch += 1;
    independentVisualEpoch += 1;
    invalidatePendingScreenshotRestore();
    clearAllNoHoldFrameTimers();
    if (activeVisualHolds.size === 0) return;
    for (const entry of activeVisualHolds.values()) {
      if (entry.orphanTimer) {
        clearTimeout(entry.orphanTimer);
        entry.orphanTimer = null;
      }
    }
    activeVisualHolds.clear();
  }

  function armVisualHoldOrphanTimer(key, entry) {
    if (entry.orphanTimer) {
      clearTimeout(entry.orphanTimer);
      entry.orphanTimer = null;
    }
    const orphanMs = Number(visualHoldOrphanTimeoutMs);
    if (Number.isFinite(orphanMs) && orphanMs > 0) {
      entry.orphanTimer = setTimeout(() => {
        if (activeVisualHolds.get(key) !== entry) return;
        const latestBeforeExpire = getLatestVisualHoldKey();
        const expiredDispId = entry.display?.display_id != null ? String(entry.display.display_id) : null;
        const expiredBindings = entry.bindingIds ? [...entry.bindingIds] : (entry.bindingId ? [entry.bindingId] : []);
        const expiredDispIds = entry.displayIds ? [...entry.displayIds] : (expiredDispId ? [expiredDispId] : []);
        activeVisualHolds.delete(key);
        if (!destroyed && expiredBindings.length > 0) {
          for (const bId of expiredBindings) {
            if (hasActiveVisualHoldForBinding(bId) || hasNonClearedInFlightIndependentOpForBinding(bId)) continue;
            clearNoHoldFrameTimer(bId);
            sessionPointers?.clearSessionPointer?.(bId);
            const humanState = directUiSessions?.getBindingHumanControlState?.(bId);
            if (humanState !== "paused_for_human") {
              sessionPointers?.clearSessionWindowFrame?.(bId);
            }
          }
          for (const dId of expiredDispIds) {
            hideIdleSecondaryHudsForDisplay(dId, "visual_hold_orphan_timeout");
          }
          syncStopOnlyHudsForIndependentSessions("visual_hold_orphan_timeout");
          if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
            stopWindowFrameTracker();
          }
        }
        if (
          !destroyed &&
          activeVisualHolds.size === 0 &&
          !activeInputTask &&
          !directUiSessions?.hasInFlightOps?.() &&
          !hasActiveIndependentFrameOnDisplay(hud.getActiveDisplayId()) &&
          screenshotSuppressionDepth === 0 &&
          hud.getMode() === "active"
        ) {
          hud.hideAll("visual_hold_orphan_timeout");
        } else if (
          canSyncActiveVisualHud() &&
          (latestBeforeExpire === key || (expiredDispId !== null && expiredDispId === hud.getActiveDisplayId()))
        ) {
          restoreHudFromRemainingVisualHolds();
        }
      }, orphanMs);
      entry.orphanTimer.unref?.();
    }
  }

  function touchExistingVisualHoldOrphanTimer(visualHold) {
    if (!visualHold || destroyed || !readEnabledSetting()) return false;
    if (clearedVisualHoldKeys.has(visualHold.key)) return false;
    const existing = activeVisualHolds.get(visualHold.key);
    if (!existing) return false;
    existing.updatedAt = now();
    armVisualHoldOrphanTimer(visualHold.key, existing);
    return true;
  }

  function acquireOrRefreshVisualHold(visualHold, { display, label, command, orderSeq, mode = "shared_hardware", bindingId = null } = {}) {
    if (!visualHold || destroyed || !readEnabledSetting()) return false;
    if (clearedVisualHoldKeys.has(visualHold.key)) return false;
    const nextOrderSeq = Number.isInteger(orderSeq) && orderSeq > 0 ? orderSeq : ++visualHoldOrderSeq;
    const existing = activeVisualHolds.get(visualHold.key);
    const cleanBid = bindingId ? String(bindingId) : null;
    const dispIdStr = display?.display_id != null ? String(display.display_id) : null;
    if (cleanBid) {
      clearNoHoldFrameTimer(cleanBid);
    }
    if (existing && nextOrderSeq < (existing.orderSeq || 0)) {
      // A newer action in the same segment already committed: refresh orphan timer in-place without downgrading display/label/order.
      if (cleanBid) {
        if (!existing.bindingIds) existing.bindingIds = new Set();
        existing.bindingIds.add(cleanBid);
      }
      if (dispIdStr) {
        if (!existing.displayIds) existing.displayIds = new Set();
        existing.displayIds.add(dispIdStr);
      }
      existing.updatedAt = now();
      armVisualHoldOrphanTimer(visualHold.key, existing);
      return true;
    }
    const mergedBindingIds = new Set(existing?.bindingIds || []);
    if (existing?.bindingId) mergedBindingIds.add(existing.bindingId);
    if (cleanBid) mergedBindingIds.add(cleanBid);
    const mergedDisplayIds = new Set(existing?.displayIds || []);
    if (existing?.display?.display_id != null) mergedDisplayIds.add(String(existing.display.display_id));
    if (dispIdStr) mergedDisplayIds.add(dispIdStr);
    if (existing && existing.orphanTimer) {
      clearTimeout(existing.orphanTimer);
      existing.orphanTimer = null;
    }
    const entry = {
      key: visualHold.key,
      display: display || null,
      displayIds: mergedDisplayIds,
      label: String(label || ""),
      command: command || null,
      mode: mode === "independent" ? "independent" : "shared_hardware",
      bindingId: cleanBid || existing?.bindingId || null,
      bindingIds: mergedBindingIds,
      orderSeq: nextOrderSeq,
      updatedAt: now(),
      orphanTimer: null,
    };
    armVisualHoldOrphanTimer(visualHold.key, entry);
    activeVisualHolds.set(visualHold.key, entry);
    return true;
  }

  function clearSharedVisualHolds(_reason = "user_preempted") {
    let removed = 0;
    for (const [key, entry] of [...activeVisualHolds.entries()]) {
      if (entry.mode !== "independent") {
        // Preserve any independent bindings still riding on this same run segment so turn-end visual_clear still clears them!
        if (entry.bindingIds && entry.bindingIds.size > 0) {
          entry.mode = "independent";
        } else {
          deleteVisualHoldEntry(key);
        }
        removed += 1;
      }
    }
    return removed;
  }

  function clearVisualHoldsForBinding(bindingId, _reason = "binding_cleared") {
    if (!bindingId) return 0;
    const bid = String(bindingId);
    clearNoHoldFrameTimer(bid);
    let removed = 0;
    for (const [key, entry] of [...activeVisualHolds.entries()]) {
      const hasBid = Boolean((entry.bindingIds && entry.bindingIds.has(bid)) || entry.bindingId === bid);
      if (!hasBid) continue;
      if (entry.bindingIds) entry.bindingIds.delete(bid);
      if (entry.bindingId === bid) {
        entry.bindingId = entry.bindingIds && entry.bindingIds.size > 0
          ? [...entry.bindingIds][entry.bindingIds.size - 1]
          : null;
      }
      if (entry.mode === "independent" && (!entry.bindingIds || entry.bindingIds.size === 0)) {
        deleteVisualHoldEntry(key);
      }
      removed += 1;
    }
    if (
      removed > 0 &&
      !destroyed &&
      activeVisualHolds.size === 0 &&
      !activeInputTask &&
      !directUiSessions?.hasInFlightOps?.() &&
      !hasActiveIndependentFrameOnDisplay(hud.getActiveDisplayId()) &&
      screenshotSuppressionDepth === 0 &&
      hud.getMode() === "active"
    ) {
      hud.hideAll("visual_clear");
    } else if (removed > 0 && canSyncActiveVisualHud()) {
      restoreHudFromRemainingVisualHolds();
    }
    return removed;
  }

  function hasIndependentVisualHolds() {
    for (const entry of activeVisualHolds.values()) {
      if (entry.mode === "independent") return true;
    }
    return false;
  }

  function restoreHudFromRemainingVisualHolds() {
    if (
      destroyed ||
      !readEnabledSetting() ||
      activeVisualHolds.size === 0 ||
      activeInputTask ||
      (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
      directUiSessions?.hasInFlightOps?.() ||
      screenshotSuppressionDepth > 0 ||
      hud.getMode() === "preempt_grace"
    ) {
      return false;
    }
    const latest = getLatestVisualHoldEntry();
    if (!latest) return false;
    let targetDisp = latest.display;
    if (targetDisp && screen) {
      const resolved = resolveDisplay(screen, targetDisp.display_id);
      if (resolved.ok) targetDisp = resolved.display;
    } else if (screen) {
      const resolved = resolveDisplay(screen, null);
      if (resolved.ok) targetDisp = resolved.display;
    }
    if (!targetDisp) return false;
    showHudActivity(latest.label || "AI 正在操作桌面", targetDisp, latest.command || "screenshot", {
      holdWhileInFlight: true,
      borderMode: latest.mode === "independent" ? "stop_only" : "fullscreen",
    });
    return true;
  }

  function clearVisualHold(rawSpec) {
    let ident = null;
    if (rawSpec && typeof rawSpec === "object") {
      if (typeof rawSpec.key === "string" && rawSpec.accountId && rawSpec.conversationId && rawSpec.runId && rawSpec.visualId) {
        ident = normalizeVisualHoldIdentity(
          { account_id: rawSpec.accountId, conversation_id: rawSpec.conversationId },
          rawSpec.runId,
          rawSpec.visualId,
        );
      } else {
        ident = normalizeVisualHoldIdentity(
          rawSpec.session_owner !== undefined ? rawSpec.session_owner : rawSpec.sessionOwner,
          rawSpec.run_id !== undefined ? rawSpec.run_id : rawSpec.runId,
          rawSpec.computer_use_visual_id !== undefined ? rawSpec.computer_use_visual_id : rawSpec.computerUseVisualId,
        );
      }
    }
    if (!ident) {
      return { ok: false, errorCode: "invalid_visual_clear_request" };
    }

    rememberClearedVisualKey(ident.key);
    const latestBeforeDelete = getLatestVisualHoldKey();
    const deletedEntry = activeVisualHolds.get(ident.key) || null;
    const deletedDispId = deletedEntry?.display?.display_id != null ? String(deletedEntry.display.display_id) : null;
    const deletedDispIds = new Set(deletedEntry?.displayIds || []);
    if (deletedDispId) deletedDispIds.add(deletedDispId);
    const inFlightIndepMap = inFlightIndependentVisualByKey.get(ident.key) || null;
    const matchedInFlightIndependent = Boolean(inFlightIndepMap && inFlightIndepMap.size > 0);
    const affectedBindingIds = new Set(deletedEntry?.bindingIds || []);
    if (deletedEntry?.bindingId) affectedBindingIds.add(deletedEntry.bindingId);
    if (inFlightIndepMap) {
      for (const bId of inFlightIndepMap.keys()) affectedBindingIds.add(bId);
    }

    const existed = deleteVisualHoldEntry(ident.key);
    const matchedInFlightInput = Boolean(activeInputTask && activeInputTask.visualHoldKey === ident.key);
    const matchedInFlightShot = (inFlightScreenshotVisualKeys.get(ident.key) || 0) > 0;
    const cleared = Boolean(existed || matchedInFlightInput || matchedInFlightShot || matchedInFlightIndependent);

    if (affectedBindingIds.size > 0) {
      for (const bId of affectedBindingIds) {
        if (hasActiveVisualHoldForBinding(bId) || hasNonClearedInFlightIndependentOpForBinding(bId)) {
          continue;
        }
        clearNoHoldFrameTimer(bId);
        sessionPointers?.clearSessionPointer?.(bId);
        // When this bound window is paused awaiting user collaboration choice (e.g. ask_user_question suspended the run),
        // keep the amber "paused" border visible so the user clearly sees which window is paused!
        // Explicit unbind / emergency stop / disable / destroy always clears the border directly.
        const humanState = directUiSessions?.getBindingHumanControlState?.(bId);
        if (humanState !== "paused_for_human") {
          sessionPointers?.clearSessionWindowFrame?.(bId);
        }
      }
      for (const dId of deletedDispIds) {
        hideIdleSecondaryHudsForDisplay(dId, "visual_clear");
      }
      syncStopOnlyHudsForIndependentSessions("visual_clear");
      if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
        stopWindowFrameTracker();
      }
    }

    if (
      (existed || matchedInFlightIndependent) &&
      !destroyed &&
      activeVisualHolds.size === 0 &&
      !activeInputTask &&
      !directUiSessions?.hasInFlightOps?.() &&
      !hasActiveIndependentFrameOnDisplay(hud.getActiveDisplayId()) &&
      screenshotSuppressionDepth === 0 &&
      hud.getMode() === "active"
    ) {
      hud.hideAll("visual_clear");
    } else if (
      existed &&
      canSyncActiveVisualHud() &&
      (latestBeforeDelete === ident.key || (deletedDispId !== null && deletedDispId === hud.getActiveDisplayId()))
    ) {
      restoreHudFromRemainingVisualHolds();
    }
    return { ok: true, cleared };
  }

  function rememberCancelledTaskId(taskId) {
    const id = String(taskId || "").trim();
    if (!id) return;
    cancelledTaskIds.add(id);
    while (cancelledTaskIds.size > MAX_CANCELLED_TASK_IDS) {
      const oldest = cancelledTaskIds.values().next().value;
      if (oldest === undefined) break;
      cancelledTaskIds.delete(oldest);
    }
  }

  let directUiSessions = null;
  let backend = null;
  let sessionPointers = null;
  const secondaryHudsByDisplayId = new Map(); // displayId -> createComputerUseHud instance (multi-display independent HUD/Stop!)
  const hudByOpId = new Map(); // opId -> hud instance owning that op

  function extractClickThroughHandle(win) {
    if (!win || win.isDestroyed?.() || typeof win.getNativeWindowHandle !== "function") return 0;
    try {
      const buf = win.getNativeWindowHandle();
      if (!Buffer.isBuffer(buf) || buf.length < 4) return 0;
      if (buf.length >= 8) {
        const v = Number(buf.readBigUInt64LE(0));
        return Number.isSafeInteger(v) && v > 0 ? v : 0;
      }
      const v = buf.readUInt32LE(0);
      return Number.isSafeInteger(v) && v > 0 ? v : 0;
    } catch (_e) {
      return 0;
    }
  }

  function syncClickThroughOverlayHwnds() {
    if (destroyed || !backend) return;
    const hasSetOverlay = typeof backend.setOverlayWindowIds === "function";
    const hasLegacySet = typeof backend.setClickThroughOverlayWindowIds === "function";
    if (!hasSetOverlay && !hasLegacySet) return;
    const clickThroughIds = [];
    const interactiveIds = [];
    const pushUnique = (target, arr) => {
      for (const id of Array.isArray(arr) ? arr : []) {
        if (Number.isSafeInteger(id) && id > 0 && !target.includes(id)) target.push(id);
      }
    };
    const collectFromHud = (h) => {
      pushUnique(
        clickThroughIds,
        typeof h?.getClickThroughOverlayWindowIds === "function" ? h.getClickThroughOverlayWindowIds() : [],
      );
      pushUnique(
        interactiveIds,
        typeof h?.getInteractiveOverlayWindowIds === "function" ? h.getInteractiveOverlayWindowIds() : [],
      );
    };
    collectFromHud(hud);
    for (const secHud of secondaryHudsByDisplayId.values()) {
      collectFromHud(secHud);
    }
    pushUnique(
      clickThroughIds,
      typeof sessionPointers?.getClickThroughOverlayWindowIds === "function"
        ? sessionPointers.getClickThroughOverlayWindowIds()
        : [],
    );
    pushUnique(
      interactiveIds,
      typeof sessionPointers?.getInteractiveOverlayWindowIds === "function"
        ? sessionPointers.getInteractiveOverlayWindowIds()
        : [],
    );
    const cursorId = extractClickThroughHandle(cursorWindow);
    if (cursorId > 0 && !clickThroughIds.includes(cursorId)) clickThroughIds.push(cursorId);
    try {
      if (hasSetOverlay) {
        backend.setOverlayWindowIds({ clickThroughIds, interactiveIds });
      } else {
        backend.setClickThroughOverlayWindowIds(clickThroughIds);
      }
    } catch (_e) {
      /* ignore */
    }
  }

  function hasVisualHoldOnDisplay(dispId) {
    for (const entry of activeVisualHolds.values()) {
      const dId = entry.display?.display_id != null ? String(entry.display.display_id) : "primary";
      if (dId === dispId) return true;
    }
    return false;
  }

  function hasActiveIndependentFrameOnDisplay(dispId) {
    if (!dispId) return false;
    const list = sessionPointers?.getActiveFrameDisplays?.() || [];
    return list.includes(String(dispId));
  }

  function resolveDisplayForWindowBounds(bounds) {
    const { displays } = collectDisplays(screen);
    if (!bounds || typeof bounds !== "object" || displays.length === 0) {
      return displays.find((d) => d.is_primary) || displays[0] || null;
    }
    const cx = (Number(bounds.x) || 0) + (Number(bounds.width) || 0) / 2;
    const cy = (Number(bounds.y) || 0) + (Number(bounds.height) || 0) / 2;
    for (const d of displays) {
      if (
        cx >= d.origin_x &&
        cx < d.origin_x + d.logical_width &&
        cy >= d.origin_y &&
        cy < d.origin_y + d.logical_height
      ) {
        return d;
      }
    }
    return displays.find((d) => d.is_primary) || displays[0] || null;
  }

  function collectOwnOverlayWindowIds() {
    const ids = [];
    const addFrom = (arr) => {
      for (const id of Array.isArray(arr) ? arr : []) {
        if (Number.isSafeInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
      }
    };
    addFrom(hud?.getClickThroughOverlayWindowIds?.());
    addFrom(hud?.getInteractiveOverlayWindowIds?.());
    for (const sec of secondaryHudsByDisplayId.values()) {
      addFrom(sec?.getClickThroughOverlayWindowIds?.());
      addFrom(sec?.getInteractiveOverlayWindowIds?.());
    }
    addFrom(sessionPointers?.getClickThroughOverlayWindowIds?.());
    addFrom(sessionPointers?.getInteractiveOverlayWindowIds?.());
    const cursorId = extractClickThroughHandle(cursorWindow);
    if (cursorId > 0 && !ids.includes(cursorId)) ids.push(cursorId);
    return ids;
  }

  function buildWindowFrameDisplayContext(bounds, preferredDisplayId = null) {
    const { displays } = collectDisplays(screen);
    let preferredDisplay = bounds ? resolveDisplayForWindowBounds(bounds) : null;
    if (!preferredDisplay && preferredDisplayId) {
      const resolved = resolveDisplay(screen, preferredDisplayId);
      if (resolved.ok) preferredDisplay = resolved.display;
    }
    if (!preferredDisplay && displays.length > 0) {
      preferredDisplay = displays.find((d) => d.is_primary) || displays[0] || null;
    }
    return { displays, preferredDisplay };
  }

  function syncStopOnlyHudsForIndependentSessions(reason = "independent_window_sync") {
    if (destroyed || !readEnabledSetting() || screenshotSuppressionDepth > 0) return;
    const activeFrameDispIds = new Set(sessionPointers?.getActiveFrameDisplays?.() || []);
    const { displays } = collectDisplays(screen);
    const dispById = new Map();
    for (const d of displays) {
      dispById.set(String(d.display_id ?? "primary"), d);
    }

    // Ensure every display hosting an active independent window border or occluded/minimized status chip
    // has a clickable Emergency Stop dock WITHOUT turning on a fullscreen border!
    for (const dispId of activeFrameDispIds) {
      const targetDisp = dispById.get(dispId);
      if (!targetDisp) continue;
      let targetHud = null;
      if (hud.getActiveDisplayId() === dispId || (hud.getMode() === "hidden" && !activeInputTask)) {
        targetHud = hud;
      } else {
        targetHud = getOrCreateSecondaryHudForDisplay(dispId);
      }
      if (targetHud.getMode() === "preempt_grace") continue;
      if (targetHud.getMode() === "hidden") {
        targetHud.showActive("AI 窗口独立模式", targetDisp, "bind_window", {
          holdWhileInFlight: true,
          borderMode: "stop_only",
        });
      }
    }

    // Hide idle stop_only HUDs on displays that no longer have any active independent frame, visual hold, or in-flight op.
    const primaryHudDispId = hud.getActiveDisplayId();
    if (
      hud.getMode() === "active" &&
      hud.getObservationInternal().border_mode === "stop_only" &&
      !activeInputTask &&
      hud.getActiveScopedCount() === 0 &&
      !hasVisualHoldOnDisplay(primaryHudDispId) &&
      !activeFrameDispIds.has(primaryHudDispId)
    ) {
      hud.hideAll(reason);
    }

    for (const [dId, sec] of secondaryHudsByDisplayId.entries()) {
      if (
        sec.getMode() === "active" &&
        sec.getActiveScopedCount() === 0 &&
        !hasVisualHoldOnDisplay(dId) &&
        !activeFrameDispIds.has(dId)
      ) {
        sec.hideAll(reason);
      }
    }
  }

  let windowFrameTrackerTimer = null;
  let windowFrameTrackerInFlight = false;
  let windowFrameTrackerGen = 0;

  function stopWindowFrameTracker() {
    windowFrameTrackerGen += 1;
    if (windowFrameTrackerTimer) {
      clearTimeout(windowFrameTrackerTimer);
      windowFrameTrackerTimer = null;
    }
    windowFrameTrackerInFlight = false;
  }

  function ensureWindowFrameTrackerRunning() {
    if (destroyed || !readEnabledSetting()) {
      stopWindowFrameTracker();
      return;
    }
    if (typeof backend?.queryWindowsVisibility !== "function") return;
    const intervalMs = Number(windowFrameTrackIntervalMs);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    const bindings = directUiSessions?.listActiveProductBindingsInternal?.() || [];
    const trackedCount = sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0;
    if (bindings.length === 0 || trackedCount === 0) {
      stopWindowFrameTracker();
      return;
    }
    if (windowFrameTrackerTimer || windowFrameTrackerInFlight) return;
    windowFrameTrackerTimer = setTimeout(() => {
      windowFrameTrackerTimer = null;
      void runWindowFrameTrackerTick();
    }, intervalMs);
    windowFrameTrackerTimer.unref?.();
  }

  async function runWindowFrameTrackerTick() {
    if (destroyed || !readEnabledSetting() || windowFrameTrackerInFlight) return;
    const bindings = directUiSessions?.listActiveProductBindingsInternal?.() || [];
    if (bindings.length === 0) {
      stopWindowFrameTracker();
      return;
    }
    if (screenshotSuppressionDepth > 0) {
      ensureWindowFrameTrackerRunning();
      return;
    }
    const myGen = windowFrameTrackerGen;
    windowFrameTrackerInFlight = true;
    try {
      const targets = bindings.map((b) => ({ pid: b.pid, windowId: b.windowId }));
      const res = await backend.queryWindowsVisibility({
        targets,
        excludeWindowIds: collectOwnOverlayWindowIds(),
      });
      if (destroyed || !readEnabledSetting() || myGen !== windowFrameTrackerGen || screenshotSuppressionDepth > 0) {
        return;
      }
      const visRows = res?.ok
        ? (Array.isArray(res.windows) ? res.windows : (Array.isArray(res.results) ? res.results : null))
        : null;
      if (!visRows) return;
      const byKey = new Map();
      for (const r of visRows) {
        byKey.set(`${Number(r.pid)}:${Number(r.window_id)}`, r);
      }
      const currentBindings = directUiSessions?.listActiveProductBindingsInternal?.() || [];
      const curFrameSnap = sessionPointers?.getWindowFramesSnapshotInternal?.();
      const curFramesByBid = new Map((curFrameSnap?.frames || []).map((f) => [f.binding_id, f]));
      const { displays } = collectDisplays(screen);

      for (const b of currentBindings) {
        const vis = byKey.get(`${b.pid}:${b.windowId}`);
        if (!vis) continue;
        if (!vis.exists || vis.visibility_reason === "window_closed") {
          sessionPointers?.clearSessionPointer?.(b.bindingId);
          sessionPointers?.clearSessionWindowFrame?.(b.bindingId);
          clearVisualHoldsForBinding(b.bindingId, "window_closed");
          continue;
        }
        const liveBounds = vis.bounds && Number(vis.bounds.width) > 0 && Number(vis.bounds.height) > 0
          ? vis.bounds
          : b.bounds;
        const liveOccluders = Array.isArray(vis.occluder_rects) ? vis.occluder_rects : [];
        const liveEdgeSegs = Array.isArray(vis.visible_edge_segments) ? vis.visible_edge_segments : null;
        const liveGlowSegs = Array.isArray(vis.glow_edge_segments) ? vis.glow_edge_segments : null;
        const preferredDisplay = resolveDisplayForWindowBounds(liveBounds)
          || (b.displayId ? resolveDisplay(screen, b.displayId).display : null)
          || displays.find((d) => d.is_primary)
          || displays[0]
          || null;
        const nextDisplayId = preferredDisplay ? String(preferredDisplay.display_id) : b.displayId;
        directUiSessions?.updateProductBindingGeometryInternal?.(b.bindingId, {
          bounds: liveBounds,
          displayId: nextDisplayId,
          visibleOnScreen: Boolean(vis.visible_on_screen),
          visibilityReason: vis.visibility_reason || (vis.visible_on_screen ? "visible" : "window_minimized_or_offscreen"),
          occluderRects: liveOccluders,
          visibleEdgeSegments: liveEdgeSegs,
          glowEdgeSegments: liveGlowSegs,
        });
        const prevFrame = curFramesByBid.get(b.bindingId);
        // Only update frames that are currently tracked (if a visual_clear explicitly hid this session's frame,
        // don't resurrect it unless a new bind/observe/action runs!).
        if (!prevFrame) continue;
        sessionPointers?.updateSessionWindowFrame?.(b.bindingId, {
          bounds: liveBounds,
          phase: b.phase || prevFrame.phase || "bound",
          collaborationActive: Boolean(b.collaborationActive),
          visibleOnScreen: Boolean(vis.visible_on_screen),
          visibilityReason: vis.visibility_reason || (vis.visible_on_screen ? "visible" : "window_minimized_or_offscreen"),
          occluderRects: liveOccluders,
          visibleEdgeSegments: liveEdgeSegs,
          glowEdgeSegments: liveGlowSegs,
          displays,
          preferredDisplay,
        });
      }
      syncStopOnlyHudsForIndependentSessions("window_visibility_sync");
    } catch (_e) {
      /* fail gracefully; next tick retries while bindings remain active */
    } finally {
      windowFrameTrackerInFlight = false;
      if (!destroyed && readEnabledSetting() && myGen === windowFrameTrackerGen) {
        const remaining = directUiSessions?.listActiveProductBindingsInternal?.() || [];
        const trackedCount = sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0;
        if (remaining.length > 0 && trackedCount > 0) {
          ensureWindowFrameTrackerRunning();
        } else {
          stopWindowFrameTracker();
        }
      }
    }
  }

  function restoreBoundWindowFramesAfterScreenshot() {
    if (destroyed || !readEnabledSetting() || screenshotSuppressionDepth > 0) return;
    const bindings = directUiSessions?.listActiveProductBindingsInternal?.() || [];
    if (bindings.length === 0) return;
    const { displays } = collectDisplays(screen);
    let restoredAny = false;
    for (const b of bindings) {
      const shouldRestore = Boolean(
        b.humanControlState === "paused_for_human" ||
        b.phase === "paused" ||
        hasActiveVisualHoldForBinding(b.bindingId) ||
        hasNonClearedInFlightIndependentOpForBinding(b.bindingId) ||
        noHoldFrameTimersByBindingId.has(b.bindingId),
      );
      if (!shouldRestore) continue;
      const preferredDisplay = resolveDisplayForWindowBounds(b.bounds)
        || (b.displayId ? resolveDisplay(screen, b.displayId).display : null)
        || displays.find((d) => d.is_primary)
        || displays[0]
        || null;
      sessionPointers?.updateSessionWindowFrame?.(b.bindingId, {
        bounds: b.bounds,
        phase: b.phase || "bound",
        actionName: b.actionName || null,
        collaborationActive: Boolean(b.collaborationActive),
        visibleOnScreen: b.lastVisibleOnScreen !== false,
        visibilityReason: b.lastVisibilityReason || (b.lastVisibleOnScreen !== false ? "visible" : "window_minimized_or_offscreen"),
        occluderRects: Array.isArray(b.lastOccluderRects) ? b.lastOccluderRects : [],
        visibleEdgeSegments: Array.isArray(b.lastVisibleEdgeSegments) ? b.lastVisibleEdgeSegments : null,
        glowEdgeSegments: Array.isArray(b.lastGlowEdgeSegments) ? b.lastGlowEdgeSegments : null,
        displays,
        preferredDisplay,
      });
      restoredAny = true;
    }
    syncStopOnlyHudsForIndependentSessions("screenshot_restore");
    if (restoredAny) {
      ensureWindowFrameTrackerRunning();
    }
  }

  function getOrCreateSecondaryHudForDisplay(dispId) {
    let sec = secondaryHudsByDisplayId.get(dispId);
    if (sec) return sec;
    sec = createComputerUseHud({
      BrowserWindow,
      platform,
      appRoot,
      isEnabled: () => !destroyed && supported && readEnabledSetting(),
      isDestroyed: () => destroyed,
      isDark: () => Boolean(effectiveAppearanceIsDark()),
      registerMotionWebContents,
      isActionInFlight: () => false,
      isScopedDirectUiActive: () => sec.getActiveScopedCount() > 0,
      hasVisualHold: () => hasVisualHoldOnDisplay(dispId) || hasActiveIndependentFrameOnDisplay(dispId),
      onClickThroughOverlayWindowsChanged: syncClickThroughOverlayHwnds,
      hudAutoHideMs,
      preemptStopGraceMs,
    });
    secondaryHudsByDisplayId.set(dispId, sec);
    return sec;
  }

  function resolveHudForDisplay(targetDisp, allowMultiDisplay = false) {
    if (!allowMultiDisplay || !targetDisp || typeof targetDisp !== "object") {
      return hud;
    }
    const dispId = targetDisp.display_id != null ? String(targetDisp.display_id) : "primary";
    if (hud.getMode() === "hidden" || hud.getActiveDisplayId() === dispId) {
      return hud;
    }
    return getOrCreateSecondaryHudForDisplay(dispId);
  }

  function hideAllHuds(reason) {
    hud.hideAll(reason);
    for (const sec of secondaryHudsByDisplayId.values()) {
      sec.hideAll(reason);
    }
    hudByOpId.clear();
  }

  function hideIdleSecondaryHudsForDisplay(dispId, reason) {
    const sec = secondaryHudsByDisplayId.get(dispId);
    if (!sec) return;
    if (
      sec.getActiveScopedCount() === 0 &&
      !hasVisualHoldOnDisplay(dispId) &&
      !hasActiveIndependentFrameOnDisplay(dispId) &&
      sec.getMode() === "active"
    ) {
      sec.hideAll(reason);
    }
  }

  function resolveDisplayForScreenPoint(screenX, screenY) {
    const { displays } = collectDisplays(screen);
    if (displays.length === 0) return null;
    for (const d of displays) {
      if (
        screenX >= d.origin_x &&
        screenX < d.origin_x + d.logical_width &&
        screenY >= d.origin_y &&
        screenY < d.origin_y + d.logical_height
      ) {
        return d;
      }
    }
    return displays.find((d) => d.is_primary) || displays[0] || null;
  }

  sessionPointers = createSessionPointerOverlayManager({
    BrowserWindow,
    platform,
    appRoot,
    isEnabled: () => !destroyed && supported && readEnabledSetting(),
    isDestroyed: () => destroyed,
    registerMotionWebContents,
    onClickThroughOverlayWindowsChanged: syncClickThroughOverlayHwnds,
    now,
  });

  const hud = createComputerUseHud({
    BrowserWindow,
    platform,
    appRoot,
    isEnabled: () => !destroyed && supported && readEnabledSetting(),
    isDestroyed: () => destroyed,
    isDark: () => Boolean(effectiveAppearanceIsDark()),
    registerMotionWebContents,
    isActionInFlight: () => Boolean(activeInputTask),
    isScopedDirectUiActive: () => Boolean(directUiSessions?.hasInFlightOps?.()),
    hasVisualHold: () => activeVisualHolds.size > 0 || hasActiveIndependentFrameOnDisplay(hud.getActiveDisplayId()),
    onClickThroughOverlayWindowsChanged: syncClickThroughOverlayHwnds,
    hudAutoHideMs,
    preemptStopGraceMs,
  });

  const handleBackendEvent = (ev) => {
    if (destroyed || !ev || typeof ev !== "object") return;
    if (ev.event === "user_preempted") {
      if (Number.isFinite(Number(ev.controlEpoch)) && Number(ev.controlEpoch) > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = Number(ev.controlEpoch);
      }
      bumpFrameGeneration("user_preempted");
      invalidatePendingScreenshotRestore();
      const isCasualMouseMove = ev.preemptKind === "mouse_move";
      const removedSharedHolds = clearSharedVisualHolds("user_preempted");
      // Shared-hardware preemption always advances shared visualEpoch (invalidating any in-flight
      // shared screenshot/input) without touching independentVisualEpoch used by window-scoped ops.
      visualEpoch += 1;
      hideAiCursor();
      const activeTask = activeInputTask;
      const hadActiveTask = Boolean(activeTask);
      const hasScopedInFlight = Boolean(directUiSessions?.hasInFlightOps?.());
      const hasIndepInFlight = inFlightIndependentKeysByBinding.size > 0;
      const hasIndepHolds = hasIndependentVisualHolds();

      // ALWAYS drain the bounded native critical takeover ring when scoped ops are in-flight,
      // OR when non-mouse_move physical input arrives while an independent product window is bound
      // (pure casual mouse_move with no op in-flight stays 0-overhead / 0 IPC!).
      const hasProductBindings = Boolean(directUiSessions?.hasActiveProductBindings?.());
      if (hasScopedInFlight || (!isCasualMouseMove && hasProductBindings)) {
        // Window-level human priority (pointer -> hit-tested window; keyboard -> event-time target
        // window when reliably attributable, or safe refusal when unattributable!).
        void directUiSessions.handlePhysicalInputForActiveOps(ev).catch(() => {});
      }

      // Only trigger global shared HUD preempt_grace when:
      // - a shared hardware task was active, OR
      // - no independent window-scoped ops/holds/bound frames remain to keep alive!
      const hasBoundFrames = (sessionPointers?.getActiveFrameDisplays?.().length || 0) > 0;
      if (hadActiveTask || (!hasScopedInFlight && !hasIndepInFlight && !hasIndepHolds && !hasBoundFrames)) {
        hud.onUserPreempted();
      } else if (removedSharedHolds > 0 && canSyncActiveVisualHud()) {
        restoreHudFromRemainingVisualHolds();
      }
      // Decouple safety preemption from heavy UI state broadcasts:
      // - Idle physical input: ZERO getStatus/readWindowCloseSetting/getAllDisplays/state-changed IPC/timers.
      // - Busy physical input: record interruption & broadcast state ONCE per interrupted activeInputTask.
      if (hadActiveTask && !activeTask.userPreemptNotified) {
        activeTask.userPreemptNotified = true;
        recordActivityOnly("user_preempted", {}, {
          phase: "interrupted",
          preemptKind: ev.preemptKind || "unknown",
          retryAfterMs: ev.retryAfterMs || 0,
        });
        broadcastState();
      }
    } else if (ev.event === "listener_fault") {
      if (Number.isFinite(Number(ev.controlEpoch)) && Number(ev.controlEpoch) > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = Number(ev.controlEpoch);
      }
      bumpFrameGeneration("listener_fault");
      stopWindowFrameTracker();
      clearAllVisualHolds("listener_fault");
      hideAiCursor();
      sessionPointers?.clearAllPointers?.("listener_fault");
      const activeTask = activeInputTask;
      const hadActiveTask = Boolean(activeTask);
      if (directUiSessions) {
        void directUiSessions.invalidateAllBindingsAndCancel("listener_fault").catch(() => {});
      }
      hud.onListenerFault();
      for (const sec of secondaryHudsByDisplayId.values()) {
        sec.onListenerFault();
      }
      if (hadActiveTask && !activeTask.listenerFaultNotified) {
        activeTask.listenerFaultNotified = true;
        recordActivityOnly("listener_fault", {}, {
          phase: "fault",
          errorCode: ev.errorCode || "input_listener_unavailable",
        });
      }
      broadcastState();
    }
  };

  backend = (typeof backendOverride === "function"
    ? backendOverride({ onEvent: handleBackendEvent })
    : backendOverride) || (
    platform === "darwin"
      ? createMacosComputerUseBackend({
          desktopCapturer,
          systemPreferences,
          appRoot,
          arch,
          addonPath,
          onEvent: handleBackendEvent,
        })
      : platform === "win32"
        ? createWindowsComputerUseBackend({
            desktopCapturer,
            appRoot,
            resourcesPath: process.resourcesPath || "",
            isPackaged: Boolean(app?.isPackaged),
            arch,
            platform,
            onDaemonEvent: handleBackendEvent,
            now,
          })
        : null
  );

  function getFrameGeneration() {
    return `${sessionNonce}:${frameSeq}`;
  }

  function bumpFrameGeneration(_reason = "") {
    frameSeq += 1;
    return getFrameGeneration();
  }

  function refreshTopologyFence() {
    const { displays } = supported && screen ? collectDisplays(screen) : { displays: [] };
    const hash = computeDisplayTopologyHash(displays);
    if (lastTopologyHash && hash !== lastTopologyHash) {
      bumpFrameGeneration("display_topology_changed");
    }
    lastTopologyHash = hash;
    return { displays, topologyHash: hash };
  }

  const onDisplayChanged = () => {
    if (destroyed) return;
    bumpFrameGeneration("display_changed");
    stopWindowFrameTracker();
    clearAllVisualHolds("display_changed");
    refreshTopologyFence();
    hideAiCursor();
    sessionPointers?.clearAllPointers?.("display_changed");
    if (directUiSessions) {
      void directUiSessions.invalidateAllBindingsAndCancel("display_changed").catch(() => {});
    }
    hideAllHuds("display_changed");
    broadcastState();
  };

  const onPowerLockOrSuspend = () => {
    if (destroyed) return;
    bumpFrameGeneration("power_lock_or_suspend");
    stopWindowFrameTracker();
    clearAllVisualHolds("session_locked");
    hideAiCursor();
    sessionPointers?.clearAllPointers?.("session_locked");
    if (directUiSessions) {
      void directUiSessions.invalidateAllBindingsAndCancel("session_locked").catch(() => {});
    }
    hideAllHuds("power_lock_or_suspend");
    void cancelActiveInput("", "session_locked").catch(() => {});
    broadcastState();
  };

  const onPowerUnlockOrResume = () => {
    if (destroyed) return;
    bumpFrameGeneration("power_unlock_or_resume");
    if (readEnabledSetting() && typeof backend?.startMonitor === "function") {
      void Promise.resolve(backend.startMonitor({ explicitReset: true }))
        .catch(() => {})
        .finally(() => {
          if (!destroyed) broadcastState();
        });
    } else {
      broadcastState();
    }
  };

  function bindScreenListeners() {
    if (screenListenersBound || !screen || typeof screen.on !== "function") return;
    screen.on("display-added", onDisplayChanged);
    screen.on("display-removed", onDisplayChanged);
    screen.on("display-metrics-changed", onDisplayChanged);
    screenListenersBound = true;
  }

  function unbindScreenListeners() {
    if (!screenListenersBound || !screen || typeof screen.removeListener !== "function") return;
    screen.removeListener("display-added", onDisplayChanged);
    screen.removeListener("display-removed", onDisplayChanged);
    screen.removeListener("display-metrics-changed", onDisplayChanged);
    screenListenersBound = false;
  }

  function bindPowerListeners() {
    if (powerListenersBound || !powerMonitor || typeof powerMonitor.on !== "function") return;
    powerMonitor.on("lock-screen", onPowerLockOrSuspend);
    powerMonitor.on("suspend", onPowerLockOrSuspend);
    powerMonitor.on("unlock-screen", onPowerUnlockOrResume);
    powerMonitor.on("resume", onPowerUnlockOrResume);
    powerListenersBound = true;
  }

  function unbindPowerListeners() {
    if (!powerListenersBound || !powerMonitor || typeof powerMonitor.removeListener !== "function") return;
    powerMonitor.removeListener("lock-screen", onPowerLockOrSuspend);
    powerMonitor.removeListener("suspend", onPowerLockOrSuspend);
    powerMonitor.removeListener("unlock-screen", onPowerUnlockOrResume);
    powerMonitor.removeListener("resume", onPowerUnlockOrResume);
    powerListenersBound = false;
  }

  bindScreenListeners();
  bindPowerListeners();

  function readEnabledSetting() {
    if (!supported) return false;
    try {
      const cfg = settings?.readWindowCloseSetting?.();
      return Boolean(cfg && cfg.computerUseEnabled === true);
    } catch (_e) {
      return false;
    }
  }

  function writeEnabledSetting(enabled) {
    if (!supported) return false;
    const next = Boolean(enabled);
    if (next && typeof backend?.hasNativeHelper === "function" && !backend.hasNativeHelper()) {
      broadcastState();
      return false;
    }
    const myToggleGen = ++toggleGen;
    try {
      settings?.writeWindowCloseSetting?.({ computerUseEnabled: next });
    } catch (_e) {
      /* ignore */
    }
    bumpFrameGeneration(next ? "enabled" : "disabled");
    if (!next) {
      // Immediately invalidate any in-flight task suspended in safety-gate await (P0-A)
      globalCancelEpoch += 1;
      stopWindowFrameTracker();
      clearAllVisualHolds("disabled");
      sessionPointers?.clearAllPointers?.("disabled");
      hideAllHuds("disabled");
      if (activeInputTask) {
        activeInputTask.cancelled = true;
        activeInputTask.cancelReason = "disabled";
      }
      if (directUiSessions) {
        void directUiSessions.invalidateAllBindingsAndCancel("disabled").catch(() => {});
      }
      // Ordered shutdown: stopMonitor on Windows sends emergency-release + shutdown with grace;
      // on macOS signal cancel + release then stop monitor ONLY if user hasn't re-enabled (P1-1).
      try {
        void backend?.cancelActive?.("disabled");
      } catch (_e) {
        /* ignore */
      }
      if (platform === "win32") {
        try {
          backend?.stopMonitor?.();
        } catch (_e) {
          /* ignore */
        }
      } else {
        try {
          void Promise.resolve(backend?.emergencyRelease?.("disabled"))
            .catch(() => {})
            .finally(() => {
              if (toggleGen !== myToggleGen || readEnabledSetting()) return;
              try {
                void Promise.resolve(backend?.stopMonitor?.()).catch(() => {});
              } catch (_e2) {
                /* ignore */
              }
            });
        } catch (_e) {
          /* ignore */
        }
      }
      hideHud("disabled");
      hideAiCursor();
    } else {
      try {
        void Promise.resolve(backend?.startMonitor?.({ explicitReset: true }))
          .catch(() => {})
          .finally(() => {
            if (!destroyed && toggleGen === myToggleGen) broadcastState();
          });
      } catch (_e) {
        /* ignore */
      }
    }
    broadcastState();
    return next;
  }

  function sendToMainWindow(channel, payload) {
    const win = typeof getMainWindow === "function" ? getMainWindow() : null;
    if (!win || win.isDestroyed?.() || !win.webContents || win.webContents.isDestroyed?.()) {
      return;
    }
    try {
      win.webContents.send(channel, payload);
    } catch (_e) {
      /* ignore */
    }
  }

  function observeNativeStatusEpoch(status) {
    if (status && Number.isFinite(Number(status.controlEpoch))) {
      const ep = Number(status.controlEpoch);
      if (ep > lastObservedNativeEpoch) {
        lastObservedNativeEpoch = ep;
        // Unconditionally invalidate frame_generation whenever native controlEpoch advances,
        // even if the user's cooldown already decayed to 0 before the next AI call.
        bumpFrameGeneration("native_epoch_advanced");
      }
    }
    return status;
  }

  function getBackendStatus(options = undefined) {
    if (!supported || !backend) {
      return {
        nativeAvailable: false,
        nativeError: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    const status = options !== undefined ? backend.getStatus(options) : backend.getStatus();
    return observeNativeStatusEpoch(status);
  }

  async function getBackendStatusAsync(options = undefined) {
    if (!supported || !backend) {
      return {
        nativeAvailable: false,
        nativeError: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    if (typeof backend.getStatusAsync === "function") {
      const status = await backend.getStatusAsync(options);
      return observeNativeStatusEpoch(status);
    }
    return getBackendStatus(options);
  }

  function computeControlState({ enabled, backendStatus }) {
    if (!supported || !enabled) return "disabled";
    if (backendStatus?.faultListenerLost || backendStatus?.listenerHealthy === false) {
      return "fault_listener_lost";
    }
    if (Number(backendStatus?.cooldownRemainingMs) > 0) {
      return "user_preempted_cooldown";
    }
    if (activeInputTask) return "injecting";
    return "armed_idle";
  }

  function computeReadinessSummary({ enabled, backendStatus }) {
    const listenerHealthy = backendStatus?.listenerHealthy === true && !backendStatus?.faultListenerLost;
    const cooldownRemainingMs = Number.isFinite(Number(backendStatus?.cooldownRemainingMs))
      ? Math.max(0, Number(backendStatus.cooldownRemainingMs))
      : 0;
    const controlState = computeControlState({ enabled, backendStatus });

    let readyForScreenshot = false;
    let readyForInput = false;
    if (supported && enabled) {
      if (platform === "darwin") {
        readyForScreenshot = Boolean(
          backendStatus?.nativeAvailable &&
          !backendStatus?.abiMismatch &&
          backendStatus?.screenRecording?.granted &&
          !backendStatus?.sessionLocked,
        );
        readyForInput = Boolean(
          backendStatus?.nativeAvailable &&
          !backendStatus?.abiMismatch &&
          backendStatus?.accessibility?.granted &&
          !backendStatus?.sessionLocked &&
          !backendStatus?.secureInputActive &&
          listenerHealthy &&
          cooldownRemainingMs === 0,
        );
      } else if (platform === "win32") {
        readyForScreenshot = Boolean(backendStatus?.nativeAvailable && backendStatus?.inputDesktopAccessible);
        readyForInput = Boolean(
          backendStatus?.nativeAvailable &&
          backendStatus?.inputDesktopAccessible &&
          listenerHealthy &&
          cooldownRemainingMs === 0,
        );
      }
    }
    return {
      listenerHealthy,
      cooldownRemainingMs,
      controlState,
      readyForScreenshot,
      readyForInput,
      ready: readyForScreenshot && readyForInput,
    };
  }

  function buildStateSnapshot({ enabled, backendStatus }) {
    const { displays, topologyHash } = refreshTopologyFence();
    const {
      listenerHealthy,
      cooldownRemainingMs,
      controlState,
      readyForScreenshot,
      readyForInput,
      ready,
    } = computeReadinessSummary({ enabled, backendStatus });

    return {
      ok: true,
      supported,
      platform,
      enabled,
      ready,
      ready_for_screenshot: readyForScreenshot,
      ready_for_input: readyForInput,
      control_state: controlState,
      frame_generation: getFrameGeneration(),
      display_topology_hash: topologyHash,
      control_epoch: Number.isFinite(Number(backendStatus?.controlEpoch)) ? Number(backendStatus.controlEpoch) : 1,
      listener_healthy: listenerHealthy,
      secure_input_active: Boolean(backendStatus?.secureInputActive),
      session_locked: Boolean(backendStatus?.sessionLocked),
      cooldown_remaining_ms: cooldownRemainingMs,
      foreground_window: backendStatus?.foregroundWindow || null,
      permissions: backendStatus,
      displays,
      window_direct_ui_supported: Boolean(
        windowDirectUiEnabled &&
        typeof backend?.supportsWindowDirectUi === "function" &&
        backend.supportsWindowDirectUi(),
      ),
      default_control_mode: windowDirectUiEnabled ? "independent_window" : "shared_hardware",
      explicit_shared_hardware_required: Boolean(requireExplicitSharedHardwareMode),
      window_borders_summary: (() => {
        const snap = sessionPointers?.getWindowFramesSnapshotInternal?.();
        if (!snap) {
          return { tracked_frame_count: 0, visible_frame_count: 0, occluded_or_minimized_count: 0, frames: [] };
        }
        return {
          tracked_frame_count: snap.tracked_frame_count,
          visible_frame_count: snap.visible_frame_count,
          occluded_or_minimized_count: snap.occluded_or_minimized_count,
          // Strictly privacy-safe projection: slot/color/phase/visibility/display ONLY (zero binding IDs, owners, titles, or app names!)
          frames: snap.frames.map((f) => ({
            slot_number: f.slot_number,
            accent_color: f.accent_color,
            phase: f.phase,
            visible_on_screen: f.visible_on_screen,
            visibility_reason: f.visibility_reason,
            occluder_count: f.occluder_count || 0,
            visible_edge_segment_count: f.visible_edge_segment_count || 0,
            visible_edge_length_px: f.visible_edge_length_px || 0,
            display_ids: [...(f.display_ids || [])],
          })),
        };
      })(),
      last_activity: lastActivity,
      bridge_listening: Boolean(bridgeInfo?.url),
      checked_at: now(),
    };
  }

  function getStateSnapshot() {
    const enabled = readEnabledSetting();
    const backendStatus = getBackendStatus();
    return buildStateSnapshot({ enabled, backendStatus });
  }

  async function getStateSnapshotAsync(options = {}) {
    const backendStatus = await getBackendStatusAsync(options);
    const enabled = readEnabledSetting();
    return buildStateSnapshot({ enabled, backendStatus });
  }

  let broadcastSeq = 0;

  function broadcastState() {
    const mySeq = ++broadcastSeq;
    if (typeof backend?.getStatusAsync === "function") {
      return getStateSnapshotAsync({ includeForegroundWindow: false, includeCursor: false })
        .then((state) => {
          if (destroyed || mySeq !== broadcastSeq) return state;
          sendToMainWindow("computer-use:state-changed", state);
          return state;
        })
        .catch(() => null);
    }
    const state = buildStateSnapshot({
      enabled: readEnabledSetting(),
      backendStatus: getBackendStatus({ includeForegroundWindow: false, includeCursor: false }),
    });
    sendToMainWindow("computer-use:state-changed", state);
    return state;
  }

  // ---- Visible AI Visual Cursor Overlay (Pure visual indicator — NOT a second OS physical mouse) ----

  function clearCursorTimer() {
    if (cursorHideTimer) {
      clearTimeout(cursorHideTimer);
      cursorHideTimer = null;
    }
  }

  function hideAiCursor() {
    const hadTimer = Boolean(cursorHideTimer);
    const hadPayload = lastCursorPayload !== null;
    if (!cursorVisible && !hadTimer && !hadPayload) {
      return;
    }
    clearCursorTimer();
    lastCursorPayload = null;
    if (!cursorVisible) {
      return;
    }
    if (!cursorWindow) {
      cursorVisible = false;
      return;
    }
    let isWinDestroyed = false;
    try {
      isWinDestroyed = Boolean(cursorWindow.isDestroyed?.());
    } catch (_e) {
      isWinDestroyed = false;
    }
    if (isWinDestroyed) {
      cursorWindow = null;
      cursorBoundsKey = "";
      cursorVisible = false;
      return;
    }
    try {
      if (cursorWindow.webContents && !cursorWindow.webContents.isDestroyed?.()) {
        cursorWindow.webContents.send("computer-use:cursor:update", { visible: false });
      }
    } catch (_e) {
      /* ignore IPC error; still hide cursor window independently */
    }
    try {
      cursorWindow.hide?.();
      cursorVisible = false;
    } catch (_e) {
      /* keep cursorVisible=true so next hideAiCursor() retries */
    }
  }

  function showAiCursor(targetDisplay, payload = {}) {
    if (destroyed || !supported || !targetDisplay || typeof BrowserWindow !== "function") return;
    const bounds = {
      x: Math.round(targetDisplay.origin_x),
      y: Math.round(targetDisplay.origin_y),
      width: Math.max(100, Math.round(targetDisplay.logical_width)),
      height: Math.max(100, Math.round(targetDisplay.logical_height)),
    };
    const nextBoundsKey = `${targetDisplay.display_id}:${bounds.x},${bounds.y},${bounds.width},${bounds.height},${targetDisplay.scale_factor || 1}`;

    if (!cursorWindow || cursorWindow.isDestroyed?.()) {
      cursorWindow = new BrowserWindow({
        ...bounds,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        focusable: false,
        alwaysOnTop: true,
        skipTaskbar: true,
        show: false,
        hasShadow: false,
        enableLargerThanScreen: true,
        title: "Flops AI Visual Indicator",
        webPreferences: {
          preload: path.join(appRoot, "bridge", "computerUseCursorPreload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
        },
      });
      cursorBoundsKey = nextBoundsKey;
      try { registerMotionWebContents?.(cursorWindow.webContents); } catch (_e) {}
      try {
        // Pure click-through without forwarding full-screen mouse moves to renderer
        cursorWindow.setIgnoreMouseEvents?.(true);
      } catch (_e) {
        /* ignore */
      }
      syncClickThroughOverlayHwnds();
      try {
        cursorWindow.setAlwaysOnTop?.(true, "screen-saver");
      } catch (_e) {
        /* ignore */
      }
      try {
        cursorWindow.setVisibleOnAllWorkspaces?.(
          true,
          platform === "darwin"
            ? { visibleOnFullScreen: true, skipTransformProcessType: true }
            : { visibleOnFullScreen: true },
        );
      } catch (_e) {
        /* ignore */
      }
      cursorWindow.on?.("closed", () => {
        cursorWindow = null;
        cursorBoundsKey = "";
        cursorVisible = false;
        lastCursorPayload = null;
        clearCursorTimer();
        syncClickThroughOverlayHwnds();
      });
      cursorWindow.webContents?.once?.("did-finish-load", () => {
        if (!cursorWindow || !cursorVisible || !lastCursorPayload || cursorWindow.isDestroyed?.()) return;
        try {
          cursorWindow.webContents.send("computer-use:cursor:update", lastCursorPayload);
        } catch (_e) {
          /* ignore */
        }
      });
      try {
        cursorWindow.loadFile(path.join(appRoot, "bridge", "computer-use-cursor.html"));
      } catch (_e) {
        /* ignore */
      }
    } else if (cursorBoundsKey !== nextBoundsKey) {
      cursorBoundsKey = nextBoundsKey;
      try {
        cursorWindow.setBounds?.(bounds);
      } catch (_e) {
        /* ignore */
      }
    }

    lastCursorPayload = { visible: true, ...payload };
    cursorVisible = true;
    try {
      if (cursorWindow.webContents && !cursorWindow.webContents.isDestroyed?.()) {
        cursorWindow.webContents.send("computer-use:cursor:update", lastCursorPayload);
      }
    } catch (_e) {
      /* ignore */
    }
    try {
      if (typeof cursorWindow.showInactive === "function") {
        cursorWindow.showInactive();
      } else {
        cursorWindow.show?.();
      }
    } catch (_e) {
      /* ignore */
    }

    clearCursorTimer();
    cursorHideTimer = setTimeout(() => {
      hideAiCursor();
    }, cursorAutoHideMs);
    cursorHideTimer.unref?.();
  }

  // ---- Dual-Window Activity HUD (Fullscreen Click-Through Border + Bottom-Left Stop Dock) ----

  function hideHud(reason = "hide") {
    hud.hideAll(reason);
  }

  function showHudActivity(label, targetDisplay, command = null, options = {}) {
    hud.showActive(label, targetDisplay, command, options);
  }

  function recordActivityOnly(command, args, extra = {}) {
    const label = describeActionForHud(command, args);
    lastActivity = { command, label, at: now(), phase: extra.phase || "start", ...extra };
    sendToMainWindow("computer-use:activity", lastActivity);
    return label;
  }

  function recordActivity(command, args, targetDisplay, extra = {}) {
    const label = recordActivityOnly(command, args, extra);
    showHudActivity(label, targetDisplay, command, {
      holdWhileInFlight: extra.holdWhileInFlight !== undefined ? Boolean(extra.holdWhileInFlight) : Boolean(activeInputTask),
    });
  }

  // Internal read-only observation helpers (no IPC/HTTP exposure; never mutate state or fall back to cached status).
  async function readLiveForegroundWindowInternal() {
    if (destroyed || !supported || !backend || typeof backend.getForegroundWindow !== "function") {
      return null;
    }
    try {
      const fg = await backend.getForegroundWindow();
      const pid = Number(fg?.pid);
      if (fg && typeof fg === "object" && Number.isInteger(pid) && pid > 0) {
        return { ...fg, pid };
      }
    } catch (_e) {
      /* fail closed: never fall back to cached backend status */
    }
    return null;
  }

  function getHudObservationInternal() {
    return hud.getObservationInternal();
  }

  function requireAuthorized() {
    if (!supported || !backend) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }
    if (!readEnabledSetting()) {
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "目标桌面端尚未开启「桌面控制（Computer Use）」授权开关。请先在 FlopsDesktop 设置页手动开启后再试。",
      };
    }
    return { ok: true };
  }

  async function requireInputSafetyGates(args = {}) {
    const auth = requireAuthorized();
    if (!auth.ok) return auth;

    // 1. Ensure physical-input monitor is alive (fail-closed!) — applies to BOTH v1 and v2 callers.
    // Note: do NOT pass explicitReset here so a prior listener fault cannot be silently auto-cleared.
    if (typeof backend?.startMonitor === "function") {
      const mon = await backend.startMonitor({ explicitReset: false });
      if (mon && mon.ok === false) {
        bumpFrameGeneration("listener_fault");
        return {
          ok: false,
          errorCode: mon.errorCode || "input_listener_unavailable",
          error: mon.error || "物理输入监听器不可用，已安全拒绝执行桌面控制（fail-closed）。",
          frame_generation: getFrameGeneration(),
        };
      }
    }

    const st = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
    if (st?.faultListenerLost || st?.listenerHealthy !== true) {
      bumpFrameGeneration("listener_fault");
      return {
        ok: false,
        errorCode: "input_listener_unavailable",
        error: "物理输入监听已失效（fail-closed），已暂停桌面输入以保护用户控制权。",
        frame_generation: getFrameGeneration(),
      };
    }

    // 2. User preemption cooldown gate — applies to BOTH v1 and v2 callers.
    const cooldownMs = Number.isFinite(Number(st?.cooldownRemainingMs)) ? Number(st.cooldownRemainingMs) : 0;
    if (cooldownMs > 0) {
      return {
        ok: false,
        errorCode: "user_cooldown_active",
        error: `检测到用户刚刚操作键鼠，AI 控制处于礼让冷却期（剩余 ${cooldownMs}ms），请冷却后重新截屏确认画面。`,
        retry_after_ms: cooldownMs,
        frame_generation: getFrameGeneration(),
      };
    }

    // 3. Optional frame generation fence (prevents stale-screenshot misclicks)
    refreshTopologyFence();
    if (args.expected_frame_generation != null && String(args.expected_frame_generation).trim() !== "") {
      const expected = String(args.expected_frame_generation).trim();
      const current = getFrameGeneration();
      if (expected !== current) {
        return {
          ok: false,
          errorCode: "stale_frame_generation",
          error: `动作基于过期画面代际（expected=${expected}, current=${current}），请重新调用 local_computer_screenshot 观察最新桌面。`,
          frame_generation: current,
          display_topology_hash: lastTopologyHash,
        };
      }
    }

    // 4. Optional foreground window PID verification (strict fail-closed when PID cannot be resolved!)
    if (args.expected_foreground_pid != null && args.expected_foreground_pid !== "") {
      const expectedPid = Number(args.expected_foreground_pid);
      if (Number.isInteger(expectedPid) && expectedPid > 0) {
        const fg = typeof backend?.getForegroundWindow === "function"
          ? await backend.getForegroundWindow()
          : (st?.foregroundWindow || null);
        if (!fg || !Number.isInteger(fg.pid) || fg.pid <= 0) {
          return {
            ok: false,
            errorCode: "foreground_window_unavailable",
            error: `无法可靠获取当前前台窗口 PID（期望 PID ${expectedPid}），已安全拒绝本次输入（fail-closed）。`,
            foreground_window: fg || null,
            frame_generation: getFrameGeneration(),
          };
        }
        if (fg.pid !== expectedPid) {
          return {
            ok: false,
            errorCode: "foreground_window_changed",
            error: `当前前台窗口已切换为「${fg.app_name || fg.pid}」（期望 PID ${expectedPid}），已取消本次输入以防误操作。`,
            foreground_window: fg,
            frame_generation: getFrameGeneration(),
          };
        }
      }
    }

    return { ok: true, status: st };
  }

  async function cancelActiveInput(taskId = "", reason = "cancelled") {
    const tid = String(taskId || "").trim();
    if (tid) {
      rememberCancelledTaskId(tid);
      if (pendingLegacyScreenshotRestore && pendingLegacyScreenshotRestore.taskId === tid) {
        invalidatePendingScreenshotRestore();
      }
      // Only cancel & bump frame_generation when tid matches the currently active input task;
      // unrelated or pre-arrival task cancellations MUST NOT destroy valid screenshot generations.
      if (!activeInputTask || activeInputTask.taskId !== tid) {
        return {
          ok: true,
          matched: false,
          recorded_pre_cancel: true,
          reason,
          frame_generation: getFrameGeneration(),
          released_inputs: [],
        };
      }
      activeInputTask.cancelled = true;
      activeInputTask.cancelReason = reason;
    } else {
      // Global cancel (WS disconnect / lock-screen / emergency stop): invalidate any task awaiting safety gates,
      // clear all visual holds, bound window frames/paused bars, idle trackers, AND cancel all active scoped ops!
      globalCancelEpoch += 1;
      stopWindowFrameTracker();
      clearAllVisualHolds(reason);
      sessionPointers?.clearAllPointers?.(reason);
      if (activeInputTask) {
        activeInputTask.cancelled = true;
        activeInputTask.cancelReason = reason;
      }
      if (directUiSessions) {
        void directUiSessions.invalidateAllBindingsAndCancel(reason).catch(() => {});
      }
    }

    bumpFrameGeneration(reason);
    hideAiCursor();
    if (!tid) {
      hideAllHuds(reason);
    } else if (activeInputTask?.visualHoldKey) {
      deleteVisualHoldEntry(activeInputTask.visualHoldKey);
      if (activeVisualHolds.size === 0 && !directUiSessions?.hasInFlightOps?.()) {
        hideHud(reason);
      }
    } else if (activeVisualHolds.size === 0 && !directUiSessions?.hasInFlightOps?.()) {
      hideHud(reason);
    }
    let releaseRes = { releasedInputs: [] };
    try {
      if (typeof backend?.cancelActive === "function") {
        releaseRes = await backend.cancelActive(reason);
      } else if (typeof backend?.emergencyRelease === "function") {
        releaseRes = await backend.emergencyRelease(reason);
      }
    } catch (_e) {
      /* ignore */
    }
    broadcastState();
    return {
      ok: true,
      matched: true,
      reason,
      cancel_signaled: releaseRes?.cancelSignaled !== false,
      release_deferred: Boolean(releaseRes?.releaseDeferred),
      frame_generation: getFrameGeneration(),
      released_inputs: Array.isArray(releaseRes?.releasedInputs) ? releaseRes.releasedInputs : [],
    };
  }

  function normalizeNativeOutcome(res, command, targetDisplay) {
    if (!res || typeof res !== "object") {
      return { ok: false, errorCode: "backend_error", error: "Empty computer-use backend result" };
    }
    if (res.ok) {
      return {
        ...res,
        frame_generation: getFrameGeneration(),
      };
    }
    const code = res.errorCode || res.error_code || "backend_error";
    if (code === "interrupted_by_user") {
      bumpFrameGeneration("interrupted_by_user");
      // Shared-hardware preemption MUST NOT wipe independent window visual holds belonging to other sessions!
      const removedSharedHolds = clearSharedVisualHolds("interrupted_by_user");
      visualEpoch += 1;
      hideAiCursor();
      const hasIndepOnPrimary = hasActiveIndependentFrameOnDisplay(hud.getActiveDisplayId()) || inFlightIndependentKeysByBinding.size > 0;
      if (hud.getObservationInternal().border_mode === "fullscreen" || !hasIndepOnPrimary) {
        hud.onUserPreempted();
      } else if (removedSharedHolds > 0 && canSyncActiveVisualHud()) {
        restoreHudFromRemainingVisualHolds();
      }
      recordActivityOnly("user_preempted", {}, {
        phase: "interrupted",
        released_inputs: res.releasedInputs || [],
      });
      broadcastState();
    } else if (code === "input_listener_unavailable") {
      bumpFrameGeneration("listener_fault");
      stopWindowFrameTracker();
      clearAllVisualHolds("listener_fault");
      hideAiCursor();
      sessionPointers?.clearAllPointers?.("listener_fault");
      if (directUiSessions) {
        void directUiSessions.invalidateAllBindingsAndCancel("listener_fault").catch(() => {});
      }
      hud.onListenerFault();
      for (const sec of secondaryHudsByDisplayId.values()) {
        sec.onListenerFault();
      }
      recordActivityOnly("listener_fault", {}, {
        phase: "fault",
        released_inputs: res.releasedInputs || [],
      });
      broadcastState();
    }
    return {
      ok: false,
      errorCode: code,
      error: res.error || `${command} failed`,
      frame_generation: getFrameGeneration(),
      ...(res.retryAfterMs != null ? { retry_after_ms: res.retryAfterMs } : {}),
      ...(res.preemptKind ? { preempt_kind: res.preemptKind } : {}),
      ...(Array.isArray(res.releasedInputs) ? { released_inputs: res.releasedInputs } : {}),
      ...(res.releaseIncomplete ? { release_incomplete: true } : {}),
      ...(typeof res.dispatched === "boolean" ? { dispatched: res.dispatched } : {}),
      ...(typeof res.side_effect_possible === "boolean" ? { side_effect_possible: res.side_effect_possible } : {}),
      ...(typeof res.retry_safe === "boolean" ? { retry_safe: res.retry_safe } : {}),
      ...(res.outcome_state != null ? { outcome_state: res.outcome_state } : {}),
      ...(res.changed !== undefined ? { changed: res.changed } : {}),
      ...(res.actual_checked !== undefined ? { actual_checked: res.actual_checked } : {}),
      ...(res.expected_checked !== undefined ? { expected_checked: res.expected_checked } : {}),
      ...(res.target_checked !== undefined ? { target_checked: res.target_checked } : {}),
      ...(res.dispatch_error_code ? { dispatch_error_code: res.dispatch_error_code } : {}),
      ...(res.matched_target ? { matched_target: res.matched_target } : {}),
      ...(res.foreground_changed !== undefined ? { foreground_changed: res.foreground_changed } : {}),
      ...(res.foreground_window_before !== undefined ? { foreground_window_before: res.foreground_window_before } : {}),
      ...(res.foreground_window_after !== undefined ? { foreground_window_after: res.foreground_window_after } : {}),
      ...(res.pointerObservation !== undefined ? { pointerObservation: res.pointerObservation } : {}),
    };
  }

  async function runGuardedInput(command, args, targetDisplay, taskId, execFn, visualHold = null) {
    const tid = String(taskId || "").trim();

    // Check pre-arrival cancellation before acquiring lock
    if (tid && cancelledTaskIds.has(tid)) {
      return {
        ok: false,
        errorCode: "cancelled",
        error: "Desktop control task was cancelled prior to execution.",
        frame_generation: getFrameGeneration(),
      };
    }

    // Acquire single-flight lock SYNCHRONOUSLY before any await to prevent concurrent /exec race
    if (activeInputTask) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: `桌面控制正在执行「${activeInputTask.command}」，请等待完成后再发起下一步操作。`,
        frame_generation: getFrameGeneration(),
      };
    }

    // Block all subsequent mouse/keyboard/checkbox actions BEFORE HUD, AI cursor, or backend invocation
    // while a previously timed-out direct UI operation has not yet drained/settled (B1)
    // OR while any independent scoped Direct-UI operation is active (v2 remains strictly exclusive!).
    if (
      (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
      Boolean(directUiSessions?.hasActiveOps?.())
    ) {
      return {
        ok: false,
        errorCode: "control_busy",
        error: "已有桌面控件直控操作正在执行或尚未排空，已拒绝共享键鼠操作以保持独占边界。",
        frame_generation: getFrameGeneration(),
      };
    }

    const myTask = {
      taskId: tid,
      command,
      startedAt: now(),
      cancelled: false,
      cancelReason: "",
      visualHoldKey: visualHold ? visualHold.key : null,
    };
    const startToggleGen = toggleGen;
    const startGlobalCancelEpoch = globalCancelEpoch;
    invalidatePendingScreenshotRestore();
    activeInputTask = myTask;
    broadcastState();
    try {
      const gate = await requireInputSafetyGates(args);
      if (!gate.ok) {
        if (gate.errorCode === "stale_frame_generation") {
          if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
            return {
              ok: false,
              errorCode: "computer_use_not_enabled",
              error: "目标桌面端已在等待安全门禁期间关闭「桌面控制（Computer Use）」开关，已拦截本次输入。",
              frame_generation: getFrameGeneration(),
            };
          }
          if (myTask.cancelled || globalCancelEpoch !== startGlobalCancelEpoch || (tid && cancelledTaskIds.has(tid))) {
            const cancelCode = myTask.cancelReason === "session_locked"
              ? "session_locked"
              : (myTask.cancelReason === "user_preempted" ? "user_preempted" : "cancelled");
            return {
              ok: false,
              errorCode: cancelCode,
              error: `Desktop control task was aborted (${myTask.cancelReason || "cancelled"}) while awaiting safety gates.`,
              frame_generation: getFrameGeneration(),
            };
          }
        }
        return gate;
      }

      // Re-check enabled state & global/per-task cancellation that may have arrived while awaiting safety gates (P0-A)
      const dispatchFrameSeq = frameSeq;
      const shouldAbortInput = () => {
        if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
          return {
            errorCode: "computer_use_not_enabled",
            error: "目标桌面端已关闭「桌面控制（Computer Use）」开关，已拦截本次输入。",
          };
        }
        if (myTask.cancelled || globalCancelEpoch !== startGlobalCancelEpoch || (tid && cancelledTaskIds.has(tid))) {
          const cancelCode = myTask.cancelReason === "session_locked"
            ? "session_locked"
            : (myTask.cancelReason === "user_preempted" ? "user_preempted" : "cancelled");
          return {
            errorCode: cancelCode,
            error: `Desktop control task was aborted (${myTask.cancelReason || "cancelled"}) before native dispatch.`,
          };
        }
        if (frameSeq !== dispatchFrameSeq) {
          return {
            errorCode: "cancelled",
            error: "Desktop control topology or preemption fence advanced before native dispatch.",
          };
        }
        return false;
      };
      const preDispatchAbort = shouldAbortInput();
      if (preDispatchAbort) {
        return {
          ok: false,
          errorCode: preDispatchAbort.errorCode,
          error: preDispatchAbort.error,
          frame_generation: getFrameGeneration(),
        };
      }

      const startVisualEpoch = visualEpoch;
      const raw = await execFn({ shouldAbort: shouldAbortInput });
      const normalized = normalizeNativeOutcome(raw, command, targetDisplay);
      if (
        normalized.ok &&
        visualHold &&
        !destroyed &&
        readEnabledSetting() &&
        visualEpoch === startVisualEpoch &&
        !clearedVisualHoldKeys.has(visualHold.key) &&
        hud.getMode() === "active"
      ) {
        acquireOrRefreshVisualHold(visualHold, {
          display: targetDisplay,
          label: lastActivity?.label || describeActionForHud(command, args),
          command,
        });
      }
      if (normalized.ok && typeof backend?.getForegroundWindow === "function") {
        try {
          const fg = await backend.getForegroundWindow();
          if (fg) normalized.foreground_window = fg;
        } catch (_e) {
          /* ignore */
        }
      }
      return normalized;
    } finally {
      if (activeInputTask === myTask) {
        activeInputTask = null;
        if (myTask.visualHoldKey && clearedVisualHoldKeys.has(myTask.visualHoldKey)) {
          if (
            activeVisualHolds.size === 0 &&
            !directUiSessions?.hasInFlightOps?.() &&
            screenshotSuppressionDepth === 0 &&
            hud.getMode() === "active"
          ) {
            hud.hideAll("visual_clear");
          } else if (canSyncActiveVisualHud()) {
            restoreHudFromRemainingVisualHolds();
          } else {
            hud.onActionFinished();
          }
        } else {
          hud.onActionFinished();
        }
      }
      broadcastState();
    }
  }

  async function execCommand(command, rawArgs = {}, meta = {}) {
    const cmd = String(command || "").trim();
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const taskId = meta?.taskId || args.task_id || "";
    // Visual hold identity MUST come strictly from trusted top-level envelope metadata (NEVER payload.args!).
    const visualHold = normalizeVisualHoldIdentity(
      meta?.sessionOwner,
      meta?.runId,
      meta?.computerUseVisualId,
    );

    if (!supported) {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: `Computer Use is not supported on platform '${platform}'.`,
      };
    }

    // Read-only status & display geometry (never captures pixels, never injects input, never lights or clears visual hold;
    // when carrying an already-alive valid segment, refreshes only its orphan timer in-place without changing order/label/screen)
    if (cmd === "screen_info") {
      if (visualHold) {
        touchExistingVisualHoldOrphanTimer(visualHold);
      }
      return getStateSnapshotAsync({ includeForegroundWindow: true, includeCursor: true });
    }

    const auth = requireAuthorized();
    if (!auth.ok) {
      return auth;
    }

    // ---- Product Window-Scoped Independent Computer Use Commands (Zero Real-Mouse Movement) ----

    if (cmd === "list_windows") {
      if (visualHold) {
        touchExistingVisualHoldOrphanTimer(visualHold);
      }
      if (!windowDirectUiEnabled || typeof backend?.listWindows !== "function") {
        return {
          ok: false,
          errorCode: "window_direct_ui_unsupported",
          error: "当前平台暂不支持独立窗口发现（Mac 需最新原生模块，Windows 待专项实现）。",
        };
      }
      const listRes = await backend.listWindows({
        excludeWindowIds: collectOwnOverlayWindowIds(),
        maxWindows: args.max_windows,
        includeOffscreen: Boolean(args.include_offscreen),
      });
      if (!listRes?.ok) return listRes;
      const windows = (Array.isArray(listRes.windows) ? listRes.windows : []).map((w) => {
        const disp = resolveDisplayForWindowBounds(w.bounds);
        return {
          window_id: w.window_id,
          pid: w.pid,
          app_name: w.app_name || "",
          bundle_id: w.bundle_id || "",
          title: w.title || "",
          is_on_screen: Boolean(w.is_on_screen),
          display_id: disp ? String(disp.display_id) : "",
          bounds: w.bounds || null,
        };
      });
      return {
        ok: true,
        mode: "independent_window",
        ax_trusted: Boolean(listRes.axTrusted),
        screen_recording_granted: Boolean(listRes.screenRecordingGranted),
        filtered_sensitive_count: Number(listRes.filteredSensitiveCount) || 0,
        windows,
      };
    }

    if (cmd === "bind_window") {
      if (!windowDirectUiEnabled || typeof backend?.listWindows !== "function") {
        return {
          ok: false,
          errorCode: "window_direct_ui_unsupported",
          error: "当前平台暂不支持独立窗口绑定。",
        };
      }
      const reqPid = Number(args.pid);
      const reqWinId = Number(args.window_id ?? args.window_number);
      if (!Number.isInteger(reqPid) || reqPid <= 0 || !Number.isSafeInteger(reqWinId) || reqWinId <= 0) {
        return {
          ok: false,
          errorCode: "invalid_arguments",
          error: "bind_window requires positive integer pid and window_id from local_computer_list_windows.",
        };
      }
      // Verify window exists & passes sensitive-window denylist via live native lookup!
      // Pass exact targetPid/targetWindowId so native macOS can use O(1) kCGWindowListOptionIncludingWindow
      // without being truncated by 64-window cap when >64 offscreen layer-0 windows exist.
      // For backends/mocks without exact-lookup support, probe on-screen windows first (consistent
      // with default list_windows) before falling back to includeOffscreen: true.
      const excludeWindowIds = collectOwnOverlayWindowIds();
      let listRes = await backend.listWindows({
        excludeWindowIds,
        includeOffscreen: false,
        maxWindows: 64,
        targetPid: reqPid,
        targetWindowId: reqWinId,
      });
      if (!listRes?.ok) return listRes;
      let matched = (Array.isArray(listRes.windows) ? listRes.windows : []).find(
        (w) => Number(w.pid) === reqPid && Number(w.window_id) === reqWinId,
      );
      if (!matched && listRes.exactLookup !== true) {
        const offscreenRes = await backend.listWindows({
          excludeWindowIds,
          includeOffscreen: true,
          maxWindows: 64,
          targetPid: reqPid,
          targetWindowId: reqWinId,
        });
        if (!offscreenRes?.ok) return offscreenRes;
        matched = (Array.isArray(offscreenRes.windows) ? offscreenRes.windows : []).find(
          (w) => Number(w.pid) === reqPid && Number(w.window_id) === reqWinId,
        );
      }
      if (!matched) {
        return {
          ok: false,
          errorCode: "target_not_found_or_sensitive",
          error: "目标窗口不存在、已关闭或属于受隐私保护的系统/密码管理窗口，拒绝绑定。",
        };
      }
      const disp = resolveDisplayForWindowBounds(matched.bounds);
      let liveBounds = matched.bounds || null;
      let liveVisible = matched.is_on_screen !== false;
      let liveVisReason = liveVisible ? "visible" : "window_minimized_or_offscreen";
      let liveOccluders = [];
      let liveEdgeSegs = null;
      let liveGlowSegs = null;
      if (typeof backend?.queryWindowsVisibility === "function") {
        try {
          const visRes = await backend.queryWindowsVisibility({
            targets: [{ pid: reqPid, windowId: reqWinId }],
            excludeWindowIds: collectOwnOverlayWindowIds(),
          });
          const visRows = visRes?.ok
            ? (Array.isArray(visRes.windows) ? visRes.windows : (Array.isArray(visRes.results) ? visRes.results : null))
            : null;
          const item = visRows
            ? visRows.find((r) => Number(r.pid) === reqPid && Number(r.window_id) === reqWinId)
            : null;
          if (item) {
            if (!item.exists || item.visibility_reason === "window_closed") {
              return {
                ok: false,
                errorCode: "target_not_found_or_sensitive",
                error: "目标窗口已关闭，无法绑定。",
              };
            }
            if (item.bounds && Number(item.bounds.width) > 0 && Number(item.bounds.height) > 0) {
              liveBounds = item.bounds;
            }
            liveVisible = Boolean(item.visible_on_screen);
            liveVisReason = item.visibility_reason || (liveVisible ? "visible" : "window_minimized_or_offscreen");
            liveOccluders = Array.isArray(item.occluder_rects) ? item.occluder_rects : [];
            liveEdgeSegs = Array.isArray(item.visible_edge_segments) ? item.visible_edge_segments : null;
            liveGlowSegs = Array.isArray(item.glow_edge_segments) ? item.glow_edge_segments : null;
          }
        } catch (_e) {
          /* fall back to matched.bounds / matched.is_on_screen */
        }
      }
      const liveDisp = resolveDisplayForWindowBounds(liveBounds) || disp;
      const bindRes = directUiSessions.bindWindowSession({
        sessionOwner: meta?.sessionOwner,
        windowInfo: {
          ...matched,
          bounds: liveBounds,
          is_on_screen: liveVisible,
          display_id: liveDisp ? String(liveDisp.display_id) : "",
        },
      });
      if (!bindRes?.ok) return bindRes;
      directUiSessions?.updateProductBindingGeometryInternal?.(bindRes.binding_id, {
        bounds: liveBounds,
        displayId: liveDisp ? String(liveDisp.display_id) : "",
        visibleOnScreen: liveVisible,
        visibilityReason: liveVisReason,
        occluderRects: liveOccluders,
        visibleEdgeSegments: liveEdgeSegs,
        glowEdgeSegments: liveGlowSegs,
      });
      // Binding alone MUST NOT light up a blue operation border or Emergency Stop dock!
      // Blue border semantics: window is bound AND the current agent round is actively performing Computer Use
      // (lit on window_observe / window_action and cleared immediately when the round ends/cancels/aborts).
      if (visualHold) {
        touchExistingVisualHoldOrphanTimer(visualHold);
      }
      const windowBorder = {
        mode: "window_scoped",
        phase: "bound",
        visible_on_screen: false,
        visibility_reason: "idle_bound",
        display_ids: [],
        status_chip: null,
      };
      return {
        ...bindRes,
        window_border: windowBorder,
      };
    }

    if (cmd === "unbind_window") {
      const bid = typeof args.binding_id === "string" ? args.binding_id.trim() : "";
      const res = await directUiSessions.unbindWindowSession({
        sessionOwner: meta?.sessionOwner,
        bindingId: bid,
        reason: "unbound",
      });
      if (res?.ok && bid) {
        clearVisualHoldsForBinding(bid, "unbound");
        syncStopOnlyHudsForIndependentSessions("unbound");
        if (
          (directUiSessions?.listActiveProductBindingsInternal?.().length || 0) === 0 ||
          (sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0
        ) {
          stopWindowFrameTracker();
        }
      }
      return res;
    }

    if (cmd === "window_observe") {
      const startIndependentVisualEpoch = independentVisualEpoch;
      const reqBid = typeof args.binding_id === "string" ? args.binding_id.trim() : "";
      const visualHoldKey = visualHold ? visualHold.key : null;
      const hadNoHoldTimerBefore = Boolean(reqBid && noHoldFrameTimersByBindingId.has(reqBid));
      const cleanupFailedIndependentOp = (targetBid, reasonTag) => {
        const cleanBid = typeof targetBid === "string" ? targetBid.trim() : "";
        if (!cleanBid) return;
        const humanStateNow = directUiSessions?.getBindingHumanControlState?.(cleanBid);
        if (humanStateNow === "paused_for_human") {
          ensureWindowFrameTrackerRunning();
          return;
        }
        const clearedDuringOp = Boolean(visualHoldKey && clearedVisualHoldKeys.has(visualHoldKey));
        if (!hasActiveVisualHoldForBinding(cleanBid) && !hasNonClearedInFlightIndependentOpForBinding(cleanBid)) {
          if (clearedDuringOp || !hadNoHoldTimerBefore) {
            clearNoHoldFrameTimer(cleanBid);
            sessionPointers?.clearSessionPointer?.(cleanBid);
            sessionPointers?.clearSessionWindowFrame?.(cleanBid);
            syncStopOnlyHudsForIndependentSessions(reasonTag);
            if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
              stopWindowFrameTracker();
            }
          } else {
            armNoHoldFrameAutoHide(cleanBid);
          }
        }
      };
      trackInFlightIndependentStart(reqBid, visualHoldKey);
      let obsRes;
      try {
        obsRes = await directUiSessions.observeBoundWindow({
          sessionOwner: meta?.sessionOwner,
          bindingId: args.binding_id,
          taskId,
          includeScreenshot: args.include_screenshot !== false,
          includeUiTree: args.include_ui_tree !== false,
          maxDepth: args.max_depth,
          maxNodes: args.max_nodes,
          timeoutMs: args.timeout_ms,
          collaborationDecision: args.collaboration_decision,
          waitForHumanRelease: Boolean(args.wait_for_human_release),
          waitTimeoutMs: args.wait_timeout_ms,
        });
      } catch (err) {
        trackInFlightIndependentEnd(reqBid, visualHoldKey);
        cleanupFailedIndependentOp(reqBid, "window_observe_threw");
        throw err;
      }
      trackInFlightIndependentEnd(reqBid, visualHoldKey);
      const resBid = (obsRes && typeof obsRes.binding_id === "string" && obsRes.binding_id.trim()) || reqBid;
      const humanStateAfter = resBid ? directUiSessions?.getBindingHumanControlState?.(resBid) : null;
      if (!obsRes?.ok) {
        cleanupFailedIndependentOp(resBid, "window_observe_failed");
        return obsRes;
      }
      const targetDisp = obsRes.targetDisplay || resolveDisplay(screen, obsRes.window?.display_id || null).display || null;
      const label = describeActionForHud("window_observe", { app_name: obsRes.window?.app_name || "" });
      const { targetDisplay: _unusedDisp, ...publicObs } = obsRes;
      if (visualHold) {
        if (
          !destroyed &&
          readEnabledSetting() &&
          independentVisualEpoch === startIndependentVisualEpoch &&
          !clearedVisualHoldKeys.has(visualHold.key) &&
          targetDisp
        ) {
          acquireOrRefreshVisualHold(visualHold, {
            display: targetDisp,
            label,
            command: "window_observe",
            mode: "independent",
            bindingId: obsRes.binding_id,
          });
          const targetHud = resolveHudForDisplay(targetDisp, true);
          if (!activeInputTask && screenshotSuppressionDepth === 0 && targetHud.getMode() !== "preempt_grace") {
            targetHud.showActive(label, targetDisp, "window_observe", {
              holdWhileInFlight: true,
              borderMode: "stop_only",
            });
          }
          syncStopOnlyHudsForIndependentSessions("window_observe");
          ensureWindowFrameTrackerRunning();
        } else if (
          resBid &&
          humanStateAfter !== "paused_for_human" &&
          !hasActiveVisualHoldForBinding(resBid) &&
          !hasNonClearedInFlightIndependentOpForBinding(resBid)
        ) {
          clearNoHoldFrameTimer(resBid);
          sessionPointers?.clearSessionPointer?.(resBid);
          sessionPointers?.clearSessionWindowFrame?.(resBid);
          if (publicObs.window_border) {
            publicObs.window_border = {
              ...publicObs.window_border,
              visible_on_screen: false,
              visibility_reason: "cleared",
              display_ids: [],
              status_chip: null,
            };
          }
          syncStopOnlyHudsForIndependentSessions("visual_clear");
        }
      } else {
        if (resBid && humanStateAfter !== "paused_for_human") {
          armNoHoldFrameAutoHide(resBid);
        }
        syncStopOnlyHudsForIndependentSessions("window_observe");
        ensureWindowFrameTrackerRunning();
      }
      return publicObs;
    }

    if (cmd === "window_action") {
      const startIndependentVisualEpoch = independentVisualEpoch;
      const reqBid = typeof args.binding_id === "string" ? args.binding_id.trim() : "";
      const visualHoldKey = visualHold ? visualHold.key : null;
      const hadNoHoldTimerBefore = Boolean(reqBid && noHoldFrameTimersByBindingId.has(reqBid));
      const cleanupFailedActionOp = (targetBid, reasonTag) => {
        const cleanBid = typeof targetBid === "string" ? targetBid.trim() : "";
        if (!cleanBid) return;
        const humanStateNow = directUiSessions?.getBindingHumanControlState?.(cleanBid);
        if (humanStateNow === "paused_for_human") {
          syncStopOnlyHudsForIndependentSessions("window_action_paused");
          ensureWindowFrameTrackerRunning();
          return;
        }
        const clearedDuringOp = Boolean(visualHoldKey && clearedVisualHoldKeys.has(visualHoldKey));
        if (!hasActiveVisualHoldForBinding(cleanBid) && !hasNonClearedInFlightIndependentOpForBinding(cleanBid)) {
          if (clearedDuringOp || !hadNoHoldTimerBefore) {
            clearNoHoldFrameTimer(cleanBid);
            sessionPointers?.clearSessionPointer?.(cleanBid);
            sessionPointers?.clearSessionWindowFrame?.(cleanBid);
            syncStopOnlyHudsForIndependentSessions(reasonTag);
            if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
              stopWindowFrameTracker();
            }
          } else {
            armNoHoldFrameAutoHide(cleanBid);
          }
        }
      };
      trackInFlightIndependentStart(reqBid, visualHoldKey);
      let actRes;
      try {
        actRes = await directUiSessions.executeWindowAction(args, {
          sessionOwner: meta?.sessionOwner,
          taskId,
        });
      } catch (err) {
        trackInFlightIndependentEnd(reqBid, visualHoldKey);
        cleanupFailedActionOp(reqBid, "window_action_threw");
        throw err;
      }
      trackInFlightIndependentEnd(reqBid, visualHoldKey);
      const targetDisp = actRes?.targetDisplay || null;
      const resBid = (actRes && typeof actRes.binding_id === "string" && actRes.binding_id.trim()) || reqBid;
      const humanStateAfter = resBid ? directUiSessions?.getBindingHumanControlState?.(resBid) : null;
      const publicAct = (actRes && typeof actRes === "object")
        ? (() => {
            const { targetDisplay: _unusedDisp, ...rest } = actRes;
            return rest;
          })()
        : actRes;
      if (actRes?.ok) {
        if (visualHold) {
          if (
            !destroyed &&
            readEnabledSetting() &&
            independentVisualEpoch === startIndependentVisualEpoch &&
            !clearedVisualHoldKeys.has(visualHold.key) &&
            targetDisp
          ) {
            const label = describeActionForHud("window_action", { action: actRes.action });
            acquireOrRefreshVisualHold(visualHold, {
              display: targetDisp,
              label,
              command: "window_action",
              mode: "independent",
              bindingId: actRes.binding_id,
            });
            const targetHud = resolveHudForDisplay(targetDisp, true);
            if (!activeInputTask && screenshotSuppressionDepth === 0 && targetHud.getMode() !== "preempt_grace") {
              targetHud.showActive(label, targetDisp, "window_action", {
                holdWhileInFlight: true,
                borderMode: "stop_only",
              });
            }
            syncStopOnlyHudsForIndependentSessions("window_action");
            ensureWindowFrameTrackerRunning();
          } else if (
            resBid &&
            humanStateAfter !== "paused_for_human" &&
            !hasActiveVisualHoldForBinding(resBid) &&
            !hasNonClearedInFlightIndependentOpForBinding(resBid)
          ) {
            clearNoHoldFrameTimer(resBid);
            sessionPointers?.clearSessionPointer?.(resBid);
            sessionPointers?.clearSessionWindowFrame?.(resBid);
            if (publicAct && typeof publicAct === "object" && publicAct.window_border) {
              publicAct.window_border = {
                ...publicAct.window_border,
                visible_on_screen: false,
                visibility_reason: "cleared",
                display_ids: [],
                status_chip: null,
              };
            }
            syncStopOnlyHudsForIndependentSessions("visual_clear");
          }
        } else {
          if (resBid && humanStateAfter !== "paused_for_human") {
            armNoHoldFrameAutoHide(resBid);
          }
          syncStopOnlyHudsForIndependentSessions("window_action");
          ensureWindowFrameTrackerRunning();
        }
      } else {
        cleanupFailedActionOp(resBid, "window_action_failed");
      }
      return publicAct;
    }

    // ---- Strict Explicit Shared-Hardware Mode Gate (NEVER silently hijack human pointer/keyboard!) ----
    const SHARED_HARDWARE_COMMANDS = new Set([
      "mouse_move",
      "mouse_click",
      "mouse_drag",
      "mouse_scroll",
      "type",
      "press_key",
    ]);
    if (SHARED_HARDWARE_COMMANDS.has(cmd) && requireExplicitSharedHardwareMode && args.control_mode !== "shared_hardware") {
      return {
        ok: false,
        errorCode: "shared_hardware_mode_required",
        error: "日常 Computer Use 默认使用窗口独立模式，绝不静默接管真人鼠标或键盘；确需使用共享真实硬件键鼠时必须显式传入 control_mode='shared_hardware'。",
        required_control_mode: "shared_hardware",
        command: cmd,
      };
    }

    if (cmd === "screenshot") {
      // Refuse screenshot BEFORE hiding overlays when an input action is active, direct UI is draining,
      // an independent scoped Direct-UI op is active, or the emergency-stop button is in preempt_grace!
      if (
        activeInputTask ||
        (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
        Boolean(directUiSessions?.hasActiveOps?.())
      ) {
        return {
          ok: false,
          errorCode: "control_busy",
          error: activeInputTask
            ? `桌面控制正在执行「${activeInputTask.command}」，已拒绝并发截屏以免隐藏活动提示。`
            : "当前存在独立或未排空的桌面控件操作，已拒绝并发截屏以免隐藏活动提示。",
          frame_generation: getFrameGeneration(),
        };
      }
      if (hud.getMode() === "preempt_grace") {
        return {
          ok: false,
          errorCode: "control_busy",
          error: "刚发生用户接管，急停按钮处于宽限保留期，已拒绝截屏以免隐藏急停入口。",
          frame_generation: getFrameGeneration(),
        };
      }
      const dispRes = resolveDisplay(screen, args.display_id);
      if (!dispRes.ok) return dispRes;

      const tid = String(taskId || "").trim();
      const startToggleGen = toggleGen;
      const startGlobalCancelEpoch = globalCancelEpoch;

      // Absorb any pre-existing native epoch/topology changes BEFORE snapshotting our screenshot baselines
      const preInitialStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
      if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
        return {
          ok: false,
          errorCode: "computer_use_not_enabled",
          error: "目标桌面端已关闭「桌面控制（Computer Use）」授权开关，已中止本次截屏。",
        };
      }
      if (tid && cancelledTaskIds.has(tid)) {
        return {
          ok: false,
          errorCode: "cancelled",
          error: "截屏任务在启动前已被取消，已中止本次截屏。",
        };
      }
      if (preInitialStatus?.abiMismatch) {
        return {
          ok: false,
          errorCode: "native_abi_mismatch",
          error: preInitialStatus.nativeError || "Loaded macOS computer_use.node ABI is outdated; rebuild native addon.",
        };
      }
      if (preInitialStatus?.sessionLocked) {
        return {
          ok: false,
          errorCode: "session_locked",
          error: "桌面会话当前处于锁屏或非活动状态，无法截屏。",
        };
      }
      if (
        activeInputTask ||
        (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
        Boolean(directUiSessions?.hasActiveOps?.()) ||
        hud.getMode() === "preempt_grace"
      ) {
        return {
          ok: false,
          errorCode: "control_busy",
          error: "截屏前状态检查期间已有新操作或抢占宽限生效，已拒绝并发截屏以免隐藏活动提示。",
          frame_generation: getFrameGeneration(),
        };
      }
      refreshTopologyFence();

      const startFrameSeq = frameSeq;
      const startVisualEpoch = visualEpoch;
      const myScreenshotSeq = ++latestScreenshotSeq;
      const myHoldOrderSeq = ++visualHoldOrderSeq;

      if (visualHold) {
        inFlightScreenshotVisualKeys.set(
          visualHold.key,
          (inFlightScreenshotVisualKeys.get(visualHold.key) || 0) + 1,
        );
      }

      let suppressionActive = false;
      const releaseSuppression = () => {
        if (!suppressionActive) return;
        suppressionActive = false;
        screenshotSuppressionDepth = Math.max(0, screenshotSuppressionDepth - 1);
      };

      const finalizeSuppressionWaveExit = (postStatus) => {
        if (screenshotSuppressionDepth !== 0) return;
        const pendingLegacy = pendingLegacyScreenshotRestore;
        pendingLegacyScreenshotRestore = null;

        if (
          destroyed ||
          !readEnabledSetting() ||
          toggleGen !== suppressionWaveToggleGen ||
          globalCancelEpoch !== suppressionWaveGlobalCancelEpoch ||
          frameSeq !== suppressionWaveFrameSeq ||
          hud.getGen() !== suppressionWaveHudGen ||
          hud.getActionSeq() !== suppressionWaveActionSeq ||
          activeInputTask ||
          (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
          Boolean(directUiSessions?.hasActiveOps?.()) ||
          hud.getMode() === "preempt_grace" ||
          postStatus?.faultListenerLost ||
          postStatus?.sessionLocked
        ) {
          return;
        }

        const validLegacy = Boolean(
          pendingLegacy &&
          pendingLegacy.toggleGen === toggleGen &&
          pendingLegacy.globalCancelEpoch === globalCancelEpoch &&
          pendingLegacy.visualEpoch === visualEpoch &&
          pendingLegacy.frameSeq === frameSeq &&
          !(pendingLegacy.taskId && cancelledTaskIds.has(pendingLegacy.taskId)),
        )
          ? pendingLegacy
          : null;

        const latestHold = getLatestVisualHoldEntry();
        if (latestHold && (!validLegacy || (latestHold.orderSeq || 0) >= (validLegacy.orderSeq || 0))) {
          restoreHudFromRemainingVisualHolds();
          restoreBoundWindowFramesAfterScreenshot();
          return;
        }

        if (validLegacy) {
          let targetDisp = validLegacy.display;
          if (targetDisp && screen) {
            const resolved = resolveDisplay(screen, targetDisp.display_id);
            if (resolved.ok) targetDisp = resolved.display;
          }
          if (targetDisp) {
            recordActivity("screenshot", validLegacy.argsSummary, targetDisp, {
              holdWhileInFlight: activeVisualHolds.size > 0,
            });
          }
        }
        restoreBoundWindowFramesAfterScreenshot();
      };

      try {
        // Hide AI cursor overlay, fullscreen gradient border, window borders, and bottom-left stop dock strictly for capture window
        // (preserves activeVisualHolds & bound product windows so they restore cleanly only after ALL overlapping captures exit!).
        const cursorWasVisible = Boolean(
          cursorVisible &&
          cursorWindow &&
          !cursorWindow.isDestroyed?.() &&
          (typeof cursorWindow.isVisible === "function" ? cursorWindow.isVisible() !== false : true),
        );
        const sessionOverlayWasVisible = (sessionPointers?.getSnapshotInternal?.().visible_overlay_displays?.length || 0) > 0;
        screenshotSuppressionDepth += 1;
        suppressionActive = true;
        hideAiCursor();
        sessionPointers?.clearAllPointers?.("screenshot");
        for (const sec of secondaryHudsByDisplayId.values()) {
          sec.suppressForScreenshot();
        }
        let hudWasVisible = false;
        if (
          screenshotSuppressionDepth === 1 ||
          hud.getMode() !== "hidden" ||
          (activeVisualHolds.size === 0 && startFrameSeq > suppressionWaveFrameSeq)
        ) {
          hudWasVisible = hud.suppressForScreenshot();
          suppressionWaveHudGen = hud.getGen();
          suppressionWaveActionSeq = hud.getActionSeq();
          suppressionWaveFrameSeq = startFrameSeq;
          suppressionWaveToggleGen = startToggleGen;
          suppressionWaveGlobalCancelEpoch = startGlobalCancelEpoch;
        }
        const hadOverlayVisible = Boolean(cursorWasVisible || sessionOverlayWasVisible || hudWasVisible);
        const startHudGen = suppressionWaveHudGen;

        if (hadOverlayVisible && screenshotComposeDelayMs > 0) {
          await new Promise((r) => setTimeout(r, screenshotComposeDelayMs));
        }
        if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
          return {
            ok: false,
            errorCode: "computer_use_not_enabled",
            error: "目标桌面端已关闭「桌面控制（Computer Use）」授权开关，已中止本次截屏。",
          };
        }
        if (
          activeInputTask ||
          (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
          Boolean(directUiSessions?.hasActiveOps?.()) ||
          hud.getMode() === "preempt_grace"
        ) {
          return {
            ok: false,
            errorCode: "control_busy",
            error: "截屏等待合成期间已有新操作或抢占宽限生效，已中止本次截屏。",
            frame_generation: getFrameGeneration(),
          };
        }

        // Sample frame_generation & topology BEFORE capturing pixels so mid-capture preemption/topology change
        // never stamps stale pixels with a newer generation!
        // Only re-probe native status if we actually yielded for compose delay; otherwise preInitialStatus is same-tick fresh.
        const preCapStatus = (hadOverlayVisible && screenshotComposeDelayMs > 0)
          ? await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false })
          : preInitialStatus;
        if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
          return {
            ok: false,
            errorCode: "computer_use_not_enabled",
            error: "目标桌面端已关闭「桌面控制（Computer Use）」授权开关，已中止本次截屏。",
          };
        }
        if (tid && cancelledTaskIds.has(tid)) {
          return {
            ok: false,
            errorCode: "cancelled",
            error: "截屏任务在捕获前已被取消，已中止本次截屏。",
          };
        }
        if (
          activeInputTask ||
          (typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) ||
          Boolean(directUiSessions?.hasActiveOps?.()) ||
          hud.getMode() === "preempt_grace"
        ) {
          return {
            ok: false,
            errorCode: "control_busy",
            error: "截屏状态探测期间已有新操作或抢占宽限生效，已中止本次截屏。",
            frame_generation: getFrameGeneration(),
          };
        }
        if (preCapStatus?.abiMismatch) {
          return {
            ok: false,
            errorCode: "native_abi_mismatch",
            error: preCapStatus.nativeError || "Loaded macOS computer_use.node ABI is outdated; rebuild native addon.",
          };
        }
        if (preCapStatus?.sessionLocked) {
          return {
            ok: false,
            errorCode: "session_locked",
            error: "桌面会话当前处于锁屏或非活动状态，已中止本次截屏。",
          };
        }
        const { topologyHash } = refreshTopologyFence();
        const capturedFrameGeneration = getFrameGeneration();
        const capFrameSeq = frameSeq;
        const interruptedDuringCompose = Boolean(
          frameSeq !== startFrameSeq ||
          hud.getGen() !== startHudGen ||
          globalCancelEpoch !== startGlobalCancelEpoch ||
          (tid && cancelledTaskIds.has(tid)) ||
          preCapStatus?.faultListenerLost ||
          preCapStatus?.sessionLocked,
        );

        const shouldAbortScreenshot = () => {
          if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
            return {
              errorCode: "computer_use_not_enabled",
              error: "目标桌面端已关闭「桌面控制（Computer Use）」授权开关，已中止本次截屏。",
            };
          }
          if (tid && cancelledTaskIds.has(tid)) {
            return {
              errorCode: "cancelled",
              error: "截屏任务已被取消，已中止本次截屏。",
            };
          }
          return false;
        };

        const isThisShotValid = (postStatus) => Boolean(
          !destroyed &&
          readEnabledSetting() &&
          toggleGen === startToggleGen &&
          globalCancelEpoch === startGlobalCancelEpoch &&
          !(tid && cancelledTaskIds.has(tid)) &&
          !interruptedDuringCompose &&
          frameSeq === capFrameSeq &&
          hud.getGen() === suppressionWaveHudGen &&
          hud.getActionSeq() === suppressionWaveActionSeq &&
          !activeInputTask &&
          !(typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()) &&
          !Boolean(directUiSessions?.hasActiveOps?.()) &&
          hud.getMode() !== "preempt_grace" &&
          !postStatus?.faultListenerLost &&
          !postStatus?.sessionLocked,
        );

        let cap;
        try {
          cap = await backend.captureDisplay(dispRes.display, { shouldAbort: shouldAbortScreenshot });
        } catch (err) {
          const postErrStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
          refreshTopologyFence();
          releaseSuppression();
          if (screenshotSuppressionDepth === 0) {
            finalizeSuppressionWaveExit(postErrStatus);
          }
          throw err;
        }

        // Re-sample status/topology AFTER capture so mid-capture preemption, fault, lock, display change,
        // cancel, revoke, or newer action invalidates stale HUD re-lighting without altering capturedFrameGeneration.
        const postCapStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
        refreshTopologyFence();
        const shotValid = isThisShotValid(postCapStatus);

        if (cap?.ok && shotValid) {
          const myVisualCleared = Boolean(visualHold && clearedVisualHoldKeys.has(visualHold.key));
          if (visualHold) {
            if (!myVisualCleared && visualEpoch === startVisualEpoch) {
              acquireOrRefreshVisualHold(visualHold, {
                display: dispRes.display,
                label: describeActionForHud("screenshot", args),
                command: "screenshot",
                orderSeq: myHoldOrderSeq,
              });
              recordActivityOnly("screenshot", args, { phase: "complete" });
            }
          } else if (!pendingLegacyScreenshotRestore || myScreenshotSeq >= pendingLegacyScreenshotRestore.seq) {
            pendingLegacyScreenshotRestore = {
              seq: myScreenshotSeq,
              orderSeq: myHoldOrderSeq,
              display: dispRes.display,
              argsSummary: { display_id: dispRes.display?.display_id },
              toggleGen: startToggleGen,
              globalCancelEpoch: startGlobalCancelEpoch,
              visualEpoch: startVisualEpoch,
              frameSeq: capFrameSeq,
              taskId: tid,
            };
          }
        }

        releaseSuppression();
        if (screenshotSuppressionDepth === 0) {
          finalizeSuppressionWaveExit(postCapStatus);
        }

        if (destroyed || !readEnabledSetting() || toggleGen !== startToggleGen) {
          return {
            ok: false,
            errorCode: "computer_use_not_enabled",
            error: "截屏期间已关闭「桌面控制（Computer Use）」授权开关，已丢弃本次画面。",
          };
        }
        if (tid && cancelledTaskIds.has(tid)) {
          return {
            ok: false,
            errorCode: "cancelled",
            error: "截屏任务已取消，已丢弃本次画面。",
          };
        }
        if (postCapStatus?.sessionLocked) {
          return {
            ok: false,
            errorCode: "session_locked",
            error: "截屏期间桌面会话已锁屏，已丢弃本次画面。",
          };
        }

        if (!cap?.ok) {
          return cap;
        }

        const fg = typeof backend?.getForegroundWindow === "function"
          ? await backend.getForegroundWindow()
          : (postCapStatus?.foregroundWindow || null);
        return {
          ...cap,
          frame_generation: capturedFrameGeneration,
          display_topology_hash: topologyHash,
          foreground_window: fg || null,
        };
      } finally {
        releaseSuppression();
        if (visualHold) {
          const prevCnt = inFlightScreenshotVisualKeys.get(visualHold.key) || 0;
          if (prevCnt <= 1) inFlightScreenshotVisualKeys.delete(visualHold.key);
          else inFlightScreenshotVisualKeys.set(visualHold.key, prevCnt - 1);
        }
      }
    }

    if (cmd === "mouse_move") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      return runGuardedInput("mouse_move", args, pt.display, taskId, async ({ shouldAbort }) => {
        showAiCursor(pt.display, { x: pt.localX, y: pt.localY, badge: "AI" });
        recordActivity("mouse_move", args, pt.display);
        const res = await backend.moveMouse(pt, { shouldAbort });
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          coordinate_space: "display_logical",
        };
      }, visualHold);
    }

    if (cmd === "mouse_click") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const btn = normalizeButton(args.button);
      if (!btn.ok) return btn;
      const cnt = normalizeClickCount(args.click_count);
      if (!cnt.ok) return cnt;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_click", args, pt.display, taskId, async ({ shouldAbort }) => {
        showAiCursor(pt.display, {
          x: pt.localX,
          y: pt.localY,
          badge: cnt.clickCount === 2 ? "AI 双击" : btn.button === "right" ? "AI 右键" : "AI 点击",
          ripple: true,
        });
        recordActivity("mouse_click", { ...args, button: btn.button, click_count: cnt.clickCount }, pt.display);
        const res = await backend.clickMouse(pt, {
          buttonIndex: btn.buttonIndex,
          clickCount: cnt.clickCount,
          modifierMask: mods.mask,
          restoreCursor,
          shouldAbort,
        });
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          button: btn.button,
          click_count: cnt.clickCount,
          modifiers: mods.modifiers,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      }, visualHold);
    }

    if (cmd === "mouse_drag") {
      const fromPt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.from_x,
        y: args.from_y,
        platform,
      });
      if (!fromPt.ok) return fromPt;
      const toPt = resolveDisplayPoint({
        screenApi: screen,
        displayId: fromPt.display.display_id,
        x: args.to_x,
        y: args.to_y,
        platform,
      });
      if (!toPt.ok) return toPt;
      const btn = normalizeButton(args.button);
      if (!btn.ok) return btn;
      const dur = normalizeDragDuration(args.duration_ms);
      if (!dur.ok) return dur;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_drag", args, fromPt.display, taskId, async ({ shouldAbort }) => {
        // Show AI drag path from start -> target
        showAiCursor(fromPt.display, {
          x: fromPt.localX,
          y: fromPt.localY,
          badge: "AI 拖拽",
          drag: { fromX: fromPt.localX, fromY: fromPt.localY },
        });
        recordActivity("mouse_drag", args, fromPt.display);
        if (typeof backend?.dragMouse !== "function") {
          return {
            ok: false,
            errorCode: "unsupported_operation",
            error: "Current computer-use backend does not implement dragMouse.",
          };
        }
        const res = await backend.dragMouse(fromPt, toPt, {
          buttonIndex: btn.buttonIndex,
          durationMs: dur.durationMs,
          modifierMask: mods.mask,
          restoreCursor,
          shouldAbort,
        });
        if (!res?.ok) return res;
        showAiCursor(fromPt.display, {
          x: toPt.localX,
          y: toPt.localY,
          badge: "AI 拖拽",
          drag: { fromX: fromPt.localX, fromY: fromPt.localY },
        });
        return {
          ok: true,
          display_id: fromPt.display.display_id,
          from_x: fromPt.localX,
          from_y: fromPt.localY,
          to_x: toPt.localX,
          to_y: toPt.localY,
          button: btn.button,
          duration_ms: dur.durationMs,
          modifiers: mods.modifiers,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      }, visualHold);
    }

    if (cmd === "mouse_scroll") {
      const pt = resolveDisplayPoint({
        screenApi: screen,
        displayId: args.display_id,
        x: args.x,
        y: args.y,
        platform,
      });
      if (!pt.ok) return pt;
      const deltas = normalizeScrollDeltas(args.delta_x, args.delta_y);
      if (!deltas.ok) return deltas;
      const restoreCursor = Boolean(args.restore_cursor);

      return runGuardedInput("mouse_scroll", args, pt.display, taskId, async ({ shouldAbort }) => {
        showAiCursor(pt.display, { x: pt.localX, y: pt.localY, badge: "AI 滚动" });
        recordActivity("mouse_scroll", args, pt.display);
        const res = await backend.scrollMouse(pt, {
          deltaX: deltas.deltaX,
          deltaY: deltas.deltaY,
          restoreCursor,
          shouldAbort,
        });
        if (!res?.ok) return res;
        return {
          ok: true,
          display_id: pt.display.display_id,
          x: pt.localX,
          y: pt.localY,
          delta_x: deltas.deltaX,
          delta_y: deltas.deltaY,
          cursor_restored: Boolean(res.cursorRestored),
          coordinate_space: "display_logical",
        };
      }, visualHold);
    }

    if (cmd === "type") {
      const textRes = normalizeTypeText(args.text);
      if (!textRes.ok) return textRes;
      const primary = resolveDisplay(screen, null);
      const disp = primary.ok ? primary.display : null;
      return runGuardedInput("type", args, disp, taskId, async ({ shouldAbort }) => {
        recordActivity("type", args, disp);
        const res = await backend.typeText(textRes.text, { shouldAbort });
        if (!res?.ok) return res;
        return {
          ok: true,
          char_count: textRes.text.length,
        };
      }, visualHold);
    }

    if (cmd === "press_key") {
      const keyRes = resolveKeyCode(args.key, platform);
      if (!keyRes.ok) return keyRes;
      const mods = normalizeModifiers(args.modifiers, platform);
      if (!mods.ok) return mods;
      const primary = resolveDisplay(screen, null);
      const disp = primary.ok ? primary.display : null;
      return runGuardedInput("press_key", args, disp, taskId, async ({ shouldAbort }) => {
        recordActivity("press_key", { key: keyRes.key, modifiers: mods.modifiers }, disp);
        const res = await backend.pressKey({ keyCode: keyRes.keyCode, modifierMask: mods.mask, shouldAbort });
        if (!res?.ok) return res;
        return {
          ok: true,
          key: keyRes.key,
          modifiers: mods.modifiers,
        };
      }, visualHold);
    }

    return {
      ok: false,
      errorCode: "unknown_command",
      error: `Unknown computer-use command: ${cmd}`,
    };
  }

  function normalizeLosslessNsString(raw) {
    if (typeof raw === "bigint") return raw >= 0n ? raw.toString() : null;
    if (typeof raw === "string" && /^[0-9]{1,20}$/.test(raw)) return raw;
    if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
    return null;
  }

  // Strictly normalizes native-provided worker timing (NEVER fabricates from JS Date.now/hrtime!).
  function normalizeWorkerTiming(rawTiming) {
    if (!rawTiming || typeof rawTiming !== "object" || Array.isArray(rawTiming)) return null;
    const clockSource = typeof rawTiming.clockSource === "string"
      ? rawTiming.clockSource
      : (typeof rawTiming.clock_source === "string" ? rawTiming.clock_source : "");
    if (clockSource !== "darwin_clock_uptime_raw_ns" && clockSource !== "win32_qpc_monotonic_ns") {
      return null;
    }
    const enterNs = normalizeLosslessNsString(rawTiming.enterNs ?? rawTiming.enter_ns);
    const exitNs = normalizeLosslessNsString(rawTiming.exitNs ?? rawTiming.exit_ns);
    if (!enterNs || !exitNs || BigInt(enterNs) <= 0n || BigInt(exitNs) < BigInt(enterNs)) {
      return null;
    }
    const rawDisp = rawTiming.dispatchStartNs ?? rawTiming.dispatch_start_ns;
    const dispatchStartNs = rawDisp == null ? null : normalizeLosslessNsString(rawDisp);
    return Object.freeze({
      clock_source: clockSource,
      enter_ns: enterNs,
      exit_ns: exitNs,
      dispatch_start_ns: dispatchStartNs,
    });
  }

  // Internal read-only native monotonic clock passthrough (NEVER falls back to JS time!).
  function readMonotonicClockInternal() {
    if (destroyed) {
      return { ok: false, errorCode: "controller_destroyed", error: "Controller destroyed." };
    }
    if (typeof backend?.readMonotonicClockInternal !== "function") {
      return {
        ok: false,
        errorCode: "monotonic_clock_unavailable",
        error: "Current backend does not expose readMonotonicClockInternal.",
      };
    }
    try {
      const res = backend.readMonotonicClockInternal();
      const nowNs = normalizeLosslessNsString(res?.nowNs ?? res?.now_ns);
      const clockSource = typeof res?.clockSource === "string"
        ? res.clockSource
        : (typeof res?.clock_source === "string" ? res.clock_source : "");
      if (
        res &&
        res.ok === true &&
        (clockSource === "darwin_clock_uptime_raw_ns" || clockSource === "win32_qpc_monotonic_ns") &&
        nowNs &&
        BigInt(nowNs) > 0n
      ) {
        return { ok: true, clockSource, nowNs };
      }
      return { ok: false, errorCode: "monotonic_clock_invalid", error: "Backend returned invalid monotonic clock sample." };
    } catch (_e) {
      return { ok: false, errorCode: "monotonic_clock_unavailable", error: "Failed to read native monotonic clock." };
    }
  }

  function normalizeDirectCheckboxBackendResult(raw, parsed, extraPointerReasons = []) {
    // Strict fail-closed invariant (P0-1): NEVER infer dispatched=false from an error code whitelist.
    // Only an explicit boolean raw.dispatched === false proves pre-dispatch rejection; anything else
    // (dropped reply, daemon crash/stop, napi_cancelled, timeout, exception) MUST be treated as outcome_unknown.
    if (!raw || typeof raw !== "object" || typeof raw.dispatched !== "boolean") {
      return {
        ok: false,
        errorCode: "outcome_unknown",
        error: raw?.error || "Direct checkbox operation ended without verifiable pre-dispatch proof; outcome is unknown and must not be retried blindly.",
        dispatched: true,
        changed: null,
        actual_checked: null,
        expected_checked: parsed.expected_checked,
        target_checked: parsed.target_checked,
        outcome_state: "unknown",
        side_effect_possible: true,
        retry_safe: false,
        pointerObservation: normalizePointerObservation(raw?.pointerObservation, [
          ...extraPointerReasons,
          raw?.pointerObservation ? "window_incomplete" : "malformed_observation",
        ]),
      };
    }

    const code = raw.errorCode || raw.error_code || "";
    const dispatched = raw.dispatched;
    const actualChecked = typeof raw.actualChecked === "boolean"
      ? raw.actualChecked
      : (typeof raw.actual_checked === "boolean" ? raw.actual_checked : null);
    const alreadyAtTarget = Boolean(raw.alreadyInTargetState || raw.already_in_target_state);
    const sideEffectPossible = dispatched ? true : Boolean(raw.sideEffectPossible ?? raw.side_effect_possible ?? false);
    const retrySafe = dispatched ? false : Boolean(raw.retrySafe ?? raw.retry_safe ?? true);
    const matchedTarget = raw.matchedTarget || raw.matched_target || null;
    const dispatchErrorCode = raw.dispatchErrorCode || raw.dispatch_error_code || null;
    const rawDiagStage = raw.diagnosticStage || raw.diagnostic_stage || "";
    const diagnosticStage = (typeof rawDiagStage === "string" && /^[a-z0-9_]{1,64}$/.test(rawDiagStage))
      ? rawDiagStage
      : null;
    const rawDiagAxError = raw.diagnosticAxError || raw.diagnostic_ax_error || "";
    const diagnosticAxError = (typeof rawDiagAxError === "string" && /^(kAXError[A-Za-z0-9_()+-]{1,48}|ax_[a-z0-9_]{1,48})$/.test(rawDiagAxError))
      ? rawDiagAxError
      : null;
    const workerTiming = normalizeWorkerTiming(raw.workerTiming || raw.worker_timing);

    const derivedPointerReasons = [...extraPointerReasons];
    if (!dispatched) {
      derivedPointerReasons.push(mapControllerErrorCodeToPointerReason(code));
    } else if (!raw.ok && (code === "operation_timeout" || code === "helper_timeout" || dispatchErrorCode === "timeout")) {
      derivedPointerReasons.push("timeout");
    } else if (!raw.ok && (code === "cancelled" || code === "interrupted_by_user")) {
      derivedPointerReasons.push("cancelled");
    } else if (!raw.ok && (code === "native_exception" || code === "helper_exception")) {
      derivedPointerReasons.push("exception");
    }
    const pointerObservation = normalizePointerObservation(raw.pointerObservation, derivedPointerReasons);

    if (raw.ok) {
      if (!dispatched && alreadyAtTarget) {
        return {
          ok: true,
          dispatched: false,
          changed: false,
          already_in_target_state: true,
          actual_checked: actualChecked !== null ? actualChecked : parsed.target_checked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "already_in_target_state",
          side_effect_possible: false,
          retry_safe: true,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
          pointerObservation,
        };
      }
      if (!dispatched) {
        return {
          ok: false,
          errorCode: "outcome_unknown",
          error: "Direct checkbox backend returned ok=true with dispatched=false without already_in_target_state proof.",
          dispatched: true,
          changed: null,
          actual_checked: actualChecked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "unknown",
          side_effect_possible: true,
          retry_safe: false,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
          pointerObservation: normalizePointerObservation(raw.pointerObservation, [...derivedPointerReasons, "window_incomplete"]),
        };
      }
      // Enforce strict post-dispatch readback confirmation: never claim ok without verified target state.
      if (actualChecked !== parsed.target_checked) {
        return {
          ok: false,
          errorCode: actualChecked === null ? "outcome_unknown" : "post_state_mismatch",
          error: actualChecked === null
            ? "Checkbox action was dispatched but post-state could not be confirmed; state is unknown and must not be retried blindly."
            : `Checkbox action was dispatched but readback state (${actualChecked}) did not match target_checked (${parsed.target_checked}).`,
          dispatched: true,
          changed: actualChecked === null ? null : actualChecked !== parsed.expected_checked,
          actual_checked: actualChecked,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: actualChecked === null ? "unknown" : "post_state_mismatch",
          side_effect_possible: true,
          retry_safe: false,
          ...(matchedTarget ? { matched_target: matchedTarget } : {}),
          pointerObservation,
        };
      }
      return {
        ok: true,
        dispatched: true,
        changed: true,
        already_in_target_state: false,
        actual_checked: actualChecked,
        expected_checked: parsed.expected_checked,
        target_checked: parsed.target_checked,
        outcome_state: raw.outcomeState || raw.outcome_state || "verified",
        side_effect_possible: true,
        retry_safe: false,
        ...(matchedTarget ? { matched_target: matchedTarget } : {}),
        worker_timing: workerTiming,
        pointerObservation,
      };
    }

    const normalizedCode = code || (dispatched ? "outcome_unknown" : "backend_error");
    const outcomeState = raw.outcomeState || raw.outcome_state || (dispatched ? "unknown" : "rejected_before_dispatch");
    const changed = raw.changed !== undefined
      ? raw.changed
      : (dispatched ? (actualChecked === null ? null : actualChecked !== parsed.expected_checked) : false);

    return {
      ok: false,
      errorCode: normalizedCode,
      error: raw.error || "Direct checkbox state operation failed.",
      dispatched,
      changed,
      actual_checked: actualChecked,
      expected_checked: parsed.expected_checked,
      target_checked: parsed.target_checked,
      outcome_state: outcomeState,
      side_effect_possible: sideEffectPossible,
      retry_safe: retrySafe,
      ...(dispatchErrorCode ? { dispatch_error_code: dispatchErrorCode } : {}),
      ...(diagnosticStage ? { diagnostic_stage: diagnosticStage } : {}),
      ...(diagnosticAxError ? { diagnostic_ax_error: diagnosticAxError } : {}),
      ...(matchedTarget ? { matched_target: matchedTarget } : {}),
      ...(raw.retryAfterMs != null ? { retryAfterMs: raw.retryAfterMs } : {}),
      ...(raw.preemptKind ? { preemptKind: raw.preemptKind } : {}),
      worker_timing: workerTiming,
      pointerObservation,
    };
  }

  async function sampleForegroundWindowBestEffort() {
    try {
      if (typeof backend?.getForegroundWindow === "function") {
        return (await backend.getForegroundWindow()) || null;
      }
      return getBackendStatus()?.foregroundWindow || null;
    } catch (_e) {
      return null;
    }
  }

  /**
   * Internal default-OFF experimental vertical slice: set a pinned standard checkbox to an explicit boolean state
   * via public platform accessibility APIs (macOS AX / Windows UIA), without system mouse/keyboard input or fallback.
   * Never exposed via public HTTP /exec or IPC.
   */
  async function experimentalSetCheckboxState(rawArgs = {}, meta = {}) {
    if (!experimentalDirectUiEnabled) {
      return {
        ok: false,
        errorCode: "experimental_direct_ui_disabled",
        error: "Experimental direct UI operations are disabled by default.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: makeInvalidPointerObservation(["window_incomplete"]),
      };
    }

    const auth = requireAuthorized();
    if (!auth.ok) {
      return {
        ...auth,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: makeInvalidPointerObservation([mapControllerErrorCodeToPointerReason(auth.errorCode)]),
      };
    }

    if (typeof backend?.setCheckboxState !== "function") {
      return {
        ok: false,
        errorCode: "unsupported_operation",
        error: "Current computer-use backend does not implement direct checkbox state setting.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: makeInvalidPointerObservation(["legacy_backend_missing_evidence"]),
      };
    }

    const parsed = normalizeSetCheckboxArgs(rawArgs);
    if (!parsed.ok) {
      return {
        ...parsed,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: makeInvalidPointerObservation(["window_incomplete"]),
      };
    }

    if (platform === "darwin" && !parsed.target.window_title && !parsed.target.window_identifier) {
      return {
        ok: false,
        errorCode: "missing_target_identity",
        error: "macOS public AX requires target.window_title or target.window_identifier to pin the target window.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: makeInvalidPointerObservation(["window_incomplete"]),
      };
    }

    const primary = resolveDisplay(screen, null);
    const disp = primary.ok ? primary.display : null;
    const taskId = meta?.taskId || rawArgs?.task_id || "";
    const gateArgs = {
      expected_frame_generation: parsed.expected_frame_generation,
      expected_foreground_pid: parsed.expected_foreground_pid,
    };

    const startToggleGen = toggleGen;
    const startGlobalCancelEpoch = globalCancelEpoch;
    const result = await runGuardedInput("experimental_set_checkbox", gateArgs, disp, taskId, async () => {
      const fgBefore = await sampleForegroundWindowBestEffort();
      const shouldAbort = () => (
        destroyed ||
        !readEnabledSetting() ||
        toggleGen !== startToggleGen ||
        globalCancelEpoch !== startGlobalCancelEpoch ||
        Boolean(activeInputTask && activeInputTask.cancelled) ||
        Boolean(taskId && cancelledTaskIds.has(String(taskId).trim()))
      );
      // Re-check enabled/cancel state right before showing HUD & entering native call (P1-3 & S3B/S3C)
      if (shouldAbort()) {
        hideHud();
        const code = !readEnabledSetting() ? "computer_use_not_enabled" : "cancelled";
        return {
          ok: false,
          errorCode: code,
          error: !readEnabledSetting()
            ? "目标桌面端已关闭「桌面控制（Computer Use）」开关，已拦截本次复选框操作。"
            : "复选框操作在进入平台执行前已被取消。",
          dispatched: false,
          changed: false,
          actual_checked: null,
          expected_checked: parsed.expected_checked,
          target_checked: parsed.target_checked,
          outcome_state: "rejected_before_dispatch",
          side_effect_possible: false,
          retry_safe: true,
          foreground_window_before: fgBefore,
          foreground_window_after: fgBefore,
          foreground_changed: false,
          pointerObservation: makeInvalidPointerObservation([code === "cancelled" ? "cancelled" : "window_incomplete"]),
        };
      }

      recordActivity("experimental_set_checkbox", parsed, disp);
      let raw;
      let backendThrew = false;
      try {
        raw = await backend.setCheckboxState({
          ...parsed.target,
          expectedForegroundPid: parsed.expected_foreground_pid,
          expectedChecked: parsed.expected_checked,
          targetChecked: parsed.target_checked,
          timeoutMs: parsed.timeout_ms,
          shouldAbort,
        });
      } catch (error) {
        backendThrew = true;
        raw = {
          ok: false,
          errorCode: "outcome_unknown",
          error: error?.message || String(error),
          dispatched: true,
          outcomeState: "unknown",
          sideEffectPossible: true,
          retrySafe: false,
          pointerObservation: makeInvalidPointerObservation(["exception"]),
        };
      }

      const postStatus = await getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false, coalesce: false });
      const postExtraPointerReasons = [];
      if (backendThrew) postExtraPointerReasons.push("exception");
      if (destroyed) postExtraPointerReasons.push("disconnected");
      if (postStatus?.faultListenerLost) postExtraPointerReasons.push("listener_faulted");
      else if (postStatus?.listenerHealthy === false) postExtraPointerReasons.push("listener_unhealthy");
      if (toggleGen !== startToggleGen || globalCancelEpoch !== startGlobalCancelEpoch || (activeInputTask && activeInputTask.cancelled)) {
        postExtraPointerReasons.push("cancelled");
      }

      const normalized = normalizeDirectCheckboxBackendResult(raw, parsed, postExtraPointerReasons);
      const fgAfter = await sampleForegroundWindowBestEffort();
      const beforePid = Number.isInteger(fgBefore?.pid) && fgBefore.pid > 0 ? fgBefore.pid : null;
      const afterPid = Number.isInteger(fgAfter?.pid) && fgAfter.pid > 0 ? fgAfter.pid : null;
      normalized.foreground_window_before = fgBefore;
      normalized.foreground_window_after = fgAfter;
      normalized.foreground_changed = (beforePid !== null && afterPid !== null) ? (beforePid !== afterPid) : null;

      if (normalized.dispatched) {
        // Any dispatched UI operation may have mutated UI state; advance frame generation so callers re-observe.
        bumpFrameGeneration("experimental_set_checkbox_dispatched");
        if (!readEnabledSetting()) {
          hideHud();
        } else if (!normalized.ok) {
          recordActivity("experimental_set_checkbox_uncertain", parsed, disp, {
            phase: "uncertain",
            errorCode: normalized.errorCode,
          });
        }
      } else {
        // Pre-dispatch no-op / rejection must not leave an active "setting checkbox" HUD lingering on screen.
        hideHud();
      }
      return normalized;
    });

    if (result && typeof result === "object" && result.dispatched === undefined) {
      return {
        ...result,
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        pointerObservation: normalizePointerObservation(result.pointerObservation, [
          mapControllerErrorCodeToPointerReason(result.errorCode),
        ]),
      };
    }
    if (result && typeof result === "object" && result.pointerObservation === undefined) {
      return {
        ...result,
        pointerObservation: normalizePointerObservation(null, [
          mapControllerErrorCodeToPointerReason(result.errorCode),
        ]),
      };
    }
    return result;
  }

  // ---- Internal Default-OFF Multi-Session Direct-UI Manager (Trusted Explicit Binding Only) ----
  directUiSessions = createDirectUiSessionManager({
    platform,
    sessionNonce,
    multiSessionDirectUiEnabled: Boolean(multiSessionDirectUiEnabled),
    windowDirectUiEnabled: Boolean(windowDirectUiEnabled),
    humanReleaseIdleMs,
    defaultPostActionObserveAfterMs,
    isEnabled: () => !destroyed && supported && readEnabledSetting(),
    isDestroyed: () => destroyed,
    isSharedV2Active: () => Boolean(activeInputTask),
    isExclusiveDirectUiBusy: () => Boolean(typeof backend?.isDirectUiBusy === "function" && backend.isDirectUiBusy()),
    getBackend: () => backend,
    getBackendStatus,
    getBackendStatusAsync,
    readMonotonicClockInternal,
    normalizeSetCheckboxArgs,
    normalizeDirectCheckboxBackendResult,
    normalizeWindowActionArgs,
    makeInvalidPointerObservation,
    mapControllerErrorCodeToPointerReason,
    resolveTargetDisplay: (displayId) => {
      const res = resolveDisplay(screen, displayId || null);
      return res.ok ? res.display : null;
    },
    ensureHudStopReady: async (opId, parsed, targetDisp, opts = {}) => {
      const hudCmd = opts.command || "experimental_set_checkbox";
      const label = recordActivityOnly(hudCmd, parsed);
      const targetHud = resolveHudForDisplay(targetDisp, Boolean(opts.allowMultiDisplay));
      hudByOpId.set(opId, targetHud);
      const res = await targetHud.ensureStopReadyForDisplay(label, targetDisp, hudCmd, { ...opts, opId });
      if (!res?.ok) {
        hudByOpId.delete(opId);
      }
      return { ...res, registered: Boolean(res?.ok) };
    },
    onScopedOpStart: (opId, parsed, targetDisp, hudCmd = "experimental_set_checkbox", opts = {}) => {
      const targetHud = resolveHudForDisplay(targetDisp, Boolean(opts.allowMultiDisplay));
      hudByOpId.set(opId, targetHud);
      const label = recordActivityOnly(hudCmd, parsed);
      targetHud.showActive(label, targetDisp, hudCmd, {
        holdWhileInFlight: true,
        borderMode: opts.borderMode || "fullscreen",
      });
    },
    onScopedOpUncertain: (opId, parsed, targetDisp, errorCode, hudCmd = "experimental_set_checkbox_uncertain") => {
      const label = recordActivityOnly(hudCmd, parsed, {
        phase: "uncertain",
        errorCode,
      });
      const targetHud = hudByOpId.get(opId) || hud;
      const remaining = targetHud.removeScopedOp(opId);
      if (remaining === 0 && !directUiSessions?.hasInFlightOps?.()) {
        targetHud.showActive(label, targetDisp, hudCmd, {
          holdWhileInFlight: false,
          borderMode: String(hudCmd || "").startsWith("window_") ? "stop_only" : "fullscreen",
        });
      }
    },
    onScopedBindingPreempted: (bindingId, reason) => {
      sessionPointers?.clearSessionPointer?.(bindingId);
      const humanState = directUiSessions?.getBindingHumanControlState?.(bindingId);
      if (humanState === "paused_for_human") {
        // Product window stays bound and preserves its amber paused border across visual-clear!
        clearVisualHoldsForBinding(bindingId, reason);
        syncStopOnlyHudsForIndependentSessions(reason || "preempted");
        ensureWindowFrameTrackerRunning();
        return;
      }
      if (humanState === "collaborating") {
        // Collaborating window yielded mid-round: keep visual hold entry intact so turn-end visual_clear
        // still clears the collaborating blue border cleanly!
        syncStopOnlyHudsForIndependentSessions(reason || "preempted");
        return;
      }
      sessionPointers?.clearSessionWindowFrame?.(bindingId);
      clearVisualHoldsForBinding(bindingId, reason);
      syncStopOnlyHudsForIndependentSessions(reason || "preempted");
      if (
        (directUiSessions?.listActiveProductBindingsInternal?.().length || 0) === 0 ||
        (sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0
      ) {
        stopWindowFrameTracker();
      }
    },
    onWindowPointerUpdate: (bindingId, opts = {}) => sessionPointers.updateSessionPointer(bindingId, {
      ...opts,
      resolveDisplayForPoint: resolveDisplayForScreenPoint,
    }),
    onWindowPointerClear: (bindingId, opts = {}) => {
      if (opts.releaseSlot) {
        sessionPointers.releaseSessionSlot(bindingId);
      } else {
        sessionPointers.clearSessionPointer(bindingId);
      }
    },
    onWindowFrameUpdate: (bindingId, opts = {}) => {
      if (opts?.phase !== "paused" && isBindingBlockedByClearedVisualHold(bindingId)) {
        sessionPointers.clearSessionWindowFrame(bindingId);
        syncStopOnlyHudsForIndependentSessions("visual_clear");
        return {
          mode: "window_scoped",
          phase: opts?.phase || "bound",
          visible_on_screen: false,
          visibility_reason: "cleared",
          display_ids: [],
          status_chip: null,
        };
      }
      const ctx = buildWindowFrameDisplayContext(opts.bounds || null, opts.displayId || null);
      const res = sessionPointers.updateSessionWindowFrame(bindingId, {
        ...opts,
        displays: ctx.displays,
        preferredDisplay: ctx.preferredDisplay,
      });
      syncStopOnlyHudsForIndependentSessions("window_frame_update");
      ensureWindowFrameTrackerRunning();
      return res;
    },
    onWindowFrameClear: (bindingId, opts = {}) => {
      clearNoHoldFrameTimer(bindingId);
      if (opts.releaseSlot) {
        sessionPointers.releaseSessionSlot(bindingId);
      } else {
        sessionPointers.clearSessionWindowFrame(bindingId);
      }
      syncStopOnlyHudsForIndependentSessions("window_frame_clear");
      if ((sessionPointers?.getWindowFramesSnapshotInternal?.()?.tracked_frame_count || 0) === 0) {
        stopWindowFrameTracker();
      }
    },
    isBindingVisuallyActive: (bindingId) => {
      const bid = typeof bindingId === "string" ? bindingId.trim() : "";
      if (!bid) return false;
      if (hasActiveVisualHoldForBinding(bid) || hasNonClearedInFlightIndependentOpForBinding(bid)) {
        return true;
      }
      if (noHoldFrameTimersByBindingId.has(bid)) {
        return true;
      }
      const snap = sessionPointers?.getWindowFramesSnapshotInternal?.();
      return Boolean(snap?.frames?.some((f) => f.binding_id === bid && f.phase !== "paused"));
    },
    onLastScopedOpPreempted: () => {
      // Last active scoped op was asynchronously preempted by human input:
      // hide active border immediately while preserving bottom-left Emergency Stop IN PLACE for one-shot grace
      // ONLY on displays that do not still host another unaffected bound independent window!
      const primaryDispId = hud.getActiveDisplayId();
      if (!primaryDispId || !hasActiveIndependentFrameOnDisplay(primaryDispId)) {
        hud.enterPreemptGraceInPlace();
      }
      for (const [dId, sec] of secondaryHudsByDisplayId.entries()) {
        if (sec.getMode() === "active" && !hasActiveIndependentFrameOnDisplay(dId)) {
          sec.enterPreemptGraceInPlace();
        }
      }
    },
    onScopedOpFinish: (opId, info = {}) => {
      const targetHud = hudByOpId.get(opId) || hud;
      hudByOpId.delete(opId);
      if (info.disabled || !readEnabledSetting()) {
        hideAllHuds("disabled");
        return;
      }
      if (info.preemptedByHuman && targetHud.getMode() === "preempt_grace") {
        // Keep one-shot in-place Emergency Stop grace alive!
        targetHud.removeScopedOp(opId);
        return;
      }
      const targetDispId = targetHud.getActiveDisplayId();
      const hasHoldHere = targetHud === hud
        ? (activeVisualHolds.size > 0 || hasActiveIndependentFrameOnDisplay(targetDispId))
        : (hasVisualHoldOnDisplay(targetDispId) || hasActiveIndependentFrameOnDisplay(targetDispId));
      const hideIfEmpty = Boolean(
        (!info.dispatched || info.lateDrained) &&
        targetHud.getActiveScopedCount() <= 1 &&
        !activeInputTask &&
        !hasHoldHere,
      );
      const remainingScoped = targetHud.removeScopedOp(opId, { hideIfEmpty });
      if (info.lateDrained && remainingScoped === 0) {
        syncStopOnlyHudsForIndependentSessions("late_drain_finished");
      }
      if (targetHud === hud && remainingScoped === 0 && canSyncActiveVisualHud()) {
        restoreHudFromRemainingVisualHolds();
      }
    },
    now,
  });

  function verifyBridgeToken(req, token) {
    const providedToken = String(req.headers["x-flops-computer-use-token"] || "");
    if (!providedToken || providedToken.length !== token.length) {
      return false;
    }
    try {
      return crypto.timingSafeEqual(Buffer.from(providedToken), Buffer.from(token));
    } catch (_e) {
      return false;
    }
  }

  function startBridgeServer() {
    if (!supported) {
      return Promise.resolve(null);
    }
    if (bridgeServer && bridgeInfo) {
      return Promise.resolve(bridgeInfo);
    }

    const token = crypto.randomBytes(32).toString("hex");
    bridgeServer = http.createServer((req, res) => {
      const send = (status, body) => {
        if (res.writableEnded) return;
        res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(body));
      };

      if (req.method === "GET" && req.url === "/health") {
        const helperPresent = typeof backend?.hasNativeHelper === "function"
          ? Boolean(backend.hasNativeHelper())
          : true;
        if (!helperPresent) {
          return send(200, {
            ok: false,
            supported: false,
            native_available: false,
            error_code: "native_helper_missing",
            platform,
            enabled: false,
            ready: false,
            control_state: "unavailable",
            listener_healthy: false,
            window_direct_ui_supported: false,
          });
        }
        const windowDirectUiSupported = Boolean(
          windowDirectUiEnabled &&
          typeof backend?.supportsWindowDirectUi === "function" &&
          backend.supportsWindowDirectUi(),
        );
        // Lightweight health response: avoid redundant blocking subprocess spawns when disabled
        const enabled = readEnabledSetting();
        if (!enabled) {
          return send(200, {
            ok: true,
            supported,
            native_available: true,
            platform,
            enabled: false,
            ready: false,
            control_state: "disabled",
            listener_healthy: false,
            window_direct_ui_supported: windowDirectUiSupported,
          });
        }
        // Non-blocking off-main-thread live status probe: keeps TCC/session/listener accuracy live
        // without blocking Electron CrBrowserMain or querying foreground AX / display topology.
        void getBackendStatusAsync({ includeForegroundWindow: false, includeCursor: false })
          .then((backendStatus) => {
            if (destroyed || res.writableEnded) return;
            const latestEnabled = readEnabledSetting();
            const summary = computeReadinessSummary({ enabled: latestEnabled, backendStatus });
            return send(200, {
              ok: true,
              supported,
              native_available: Boolean(backendStatus?.nativeAvailable),
              platform,
              enabled: latestEnabled,
              ready: summary.ready,
              control_state: summary.controlState,
              listener_healthy: summary.listenerHealthy,
              window_direct_ui_supported: windowDirectUiSupported,
            });
          })
          .catch(() => {
            if (destroyed || res.writableEnded) return;
            const latestEnabled = readEnabledSetting();
            return send(200, {
              ok: true,
              supported,
              native_available: false,
              platform,
              enabled: latestEnabled,
              ready: false,
              control_state: latestEnabled ? "fault_listener_lost" : "disabled",
              listener_healthy: false,
              window_direct_ui_supported: windowDirectUiSupported,
            });
          });
        return;
      }

      if (req.method !== "POST" || (req.url !== "/exec" && req.url !== "/cancel" && req.url !== "/visual-clear")) {
        return send(404, { ok: false, error: "not found" });
      }

      if (!verifyBridgeToken(req, token)) {
        return send(403, { ok: false, error: "forbidden" });
      }

      let raw = "";
      req.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 2 * 1024 * 1024) req.destroy();
      });
      req.on("end", async () => {
        let payload;
        try {
          payload = JSON.parse(raw || "{}");
        } catch (_e) {
          return send(400, { ok: false, error: "invalid json" });
        }

        if (req.url === "/visual-clear") {
          const visualIdent = normalizeVisualHoldIdentity(
            payload.session_owner,
            payload.run_id,
            payload.computer_use_visual_id,
          );
          if (!visualIdent) {
            return send(400, { ok: false, error: "invalid_visual_clear_request" });
          }
          const result = clearVisualHold(visualIdent);
          return send(200, { ok: true, result: { ok: true, cleared: Boolean(result.cleared) } });
        }

        if (req.url === "/cancel") {
          try {
            const reqSessionOwner = normalizeTrustedSessionOwner(payload.session_owner);
            const tid = String(payload.task_id || "").trim();
            const reason = payload.reason || "cancelled";
            const result = await cancelActiveInput(tid, reason);
            // If a per-task cancel carries a verified top-level session_owner, also cancel matching
            // scoped Direct-UI task strictly within that owner without affecting other sessions.
            if (tid && reqSessionOwner && directUiSessions) {
              await directUiSessions.cancelScopedDirectUiSession({
                sessionOwner: reqSessionOwner,
                taskId: tid,
                reason,
              });
            }
            return send(200, { ok: true, result });
          } catch (error) {
            return send(200, { ok: false, error: error?.message || String(error) });
          }
        }

        // Extract trusted session owner & visual hold ONLY from top-level envelope metadata (NEVER from payload.args!).
        const reqSessionOwner = normalizeTrustedSessionOwner(payload.session_owner);
        const reqRunId = typeof payload.run_id === "string" ? payload.run_id : "";
        const reqVisualId = typeof payload.computer_use_visual_id === "string" ? payload.computer_use_visual_id : "";
        // If client disconnects mid-flight during a drag/type/observe/action command, immediately abort!
        const reqTaskId = String(payload.task_id || "");
        const onPrematureClose = () => {
          if (res.writableEnded) return;
          if (activeInputTask && (!reqTaskId || activeInputTask.taskId === reqTaskId)) {
            void cancelActiveInput(reqTaskId, "connection_closed");
          }
          if (reqTaskId && reqSessionOwner && directUiSessions) {
            void directUiSessions.cancelScopedDirectUiSession({
              sessionOwner: reqSessionOwner,
              taskId: reqTaskId,
              reason: "connection_closed",
            });
          }
        };
        res.on("close", onPrematureClose);

        try {
          const result = await execCommand(payload.command, payload.args || {}, {
            taskId: reqTaskId,
            sessionOwner: reqSessionOwner,
            runId: reqRunId,
            computerUseVisualId: reqVisualId,
          });
          res.removeListener("close", onPrematureClose);
          return send(200, { ok: true, result });
        } catch (error) {
          res.removeListener("close", onPrematureClose);
          return send(200, { ok: false, error: error?.message || String(error) });
        }
      });
    });

    return new Promise((resolve) => {
      let settled = false;
      const finish = (info) => {
        if (settled) return;
        settled = true;
        resolve(info);
      };
      bridgeServer.on("error", (err) => {
        console.error(`[computer-use-bridge] server error: ${err && err.message}`);
        finish(null);
      });
      bridgeServer.listen(0, "127.0.0.1", () => {
        const addr = bridgeServer.address();
        const url = `http://127.0.0.1:${addr.port}`;
        bridgeInfo = { url, token };
        process.env.FLOPS_COMPUTER_USE_BRIDGE_URL = url;
        process.env.FLOPS_COMPUTER_USE_BRIDGE_TOKEN = token;
        console.log(`[computer-use-bridge] listening on ${url}`);
        // Auto-start physical input monitor when persisted setting is already enabled on launch/restart
        if (readEnabledSetting() && typeof backend?.startMonitor === "function") {
          void Promise.resolve(backend.startMonitor({ explicitReset: true }))
            .catch(() => {})
            .finally(() => {
              if (!destroyed) broadcastState();
            });
        }
        finish(bridgeInfo);
      });
    });
  }

  function stopBridgeServer() {
    try {
      if (bridgeServer) bridgeServer.close();
    } catch (_e) {
      /* ignore */
    }
    bridgeServer = null;
    bridgeInfo = null;
  }

  const collabOverlayInFlightByBindingId = new Set();

  async function handleWindowCollaborationOverlayDecision({ bindingId, decision } = {}) {
    if (destroyed) {
      return { ok: false, errorCode: "controller_destroyed", error: "桌面控制模块已关闭。" };
    }
    const bid = typeof bindingId === "string" ? bindingId.trim() : "";
    const dec = typeof decision === "string" ? decision.trim() : "";
    if (!bid || (dec !== "allow_for_binding" && dec !== "keep_paused" && dec !== "stop_unbind")) {
      return { ok: false, errorCode: "invalid_arguments", error: "无效的协作决策参数。" };
    }
    const meta = directUiSessions?.getBindingMetadataInternal?.(bid);
    if (!meta) {
      sessionPointers?.clearSessionWindowFrame?.(bid);
      return { ok: false, errorCode: "binding_not_found", error: "该窗口绑定已不存在或已解除。" };
    }
    if (collabOverlayInFlightByBindingId.has(bid)) {
      return { ok: false, errorCode: "decision_in_flight", error: "正在同步上一次操作，请稍候。" };
    }
    collabOverlayInFlightByBindingId.add(bid);
    const busyText = dec === "allow_for_binding"
      ? "正在通知对话恢复协作…"
      : (dec === "stop_unbind" ? "正在停止并解绑…" : "正在确认保持暂停…");
    sessionPointers?.updatePausedBarStatus?.(bid, { busy: true, status: busyText, error: "" });
    try {
      const owner = meta.owner || meta.sessionOwner || null;
      const interruptedDisp = Boolean(meta.lastInterruptedDispatched || meta.interruptedDispatched);
      if (dec === "stop_unbind") {
        // Always revoke local binding immediately so the user can stop AI even while offline.
        const unbindRes = await directUiSessions.unbindWindowSession({
          sessionOwner: owner,
          bindingId: bid,
          reason: "user_stopped_from_overlay",
        });
        clearVisualHoldsForBinding(bid, "user_stopped_from_overlay");
        syncStopOnlyHudsForIndependentSessions("user_stopped_from_overlay");
        if ((directUiSessions?.listActiveProductBindingsInternal?.().length || 0) === 0) {
          stopWindowFrameTracker();
        }
        let serverSync = null;
        if (typeof onWindowCollaborationDecision === "function" && owner?.conversation_id) {
          try {
            serverSync = await onWindowCollaborationDecision({
              conversation_id: owner.conversation_id,
              account_id: owner.account_id || "",
              binding_id: bid,
              decision: "stop_unbind",
              interrupted_dispatched: interruptedDisp,
              source: "window_overlay",
            });
          } catch (err) {
            serverSync = { ok: false, error: err?.message || String(err) };
          }
        }
        return {
          ok: Boolean(unbindRes?.ok !== false),
          decision: "stop_unbind",
          binding_id: bid,
          unbound: true,
          server_sync: serverSync,
        };
      }

      if (dec === "keep_paused") {
        if (meta.humanControlState !== "paused_for_human") {
          if (!hasActiveVisualHoldForBinding(bid) && !hasNonClearedInFlightIndependentOpForBinding(bid)) {
            sessionPointers?.clearSessionWindowFrame?.(bid);
          }
          return {
            ok: false,
            errorCode: "not_paused_for_human",
            error: "该窗口当前未处于暂停状态。",
          };
        }
        let serverSync = null;
        if (typeof onWindowCollaborationDecision === "function" && owner?.conversation_id) {
          try {
            serverSync = await onWindowCollaborationDecision({
              conversation_id: owner.conversation_id,
              account_id: owner.account_id || "",
              binding_id: bid,
              decision: "keep_paused",
              interrupted_dispatched: interruptedDisp,
              source: "window_overlay",
            });
          } catch (err) {
            serverSync = { ok: false, error: err?.message || String(err) };
          }
        }
        const okSync = !serverSync || serverSync.ok !== false;
        sessionPointers?.updatePausedBarStatus?.(bid, {
          busy: false,
          status: okSync ? "已保持暂停 · 你可继续操作，随时点击恢复协作" : "",
          error: okSync ? "" : `保持暂停，但同步对话失败：${serverSync.error || "网络不可用"}`,
        });
        return {
          ok: true,
          decision: "keep_paused",
          binding_id: bid,
          paused: true,
          server_sync: serverSync,
        };
      }

      // dec === "allow_for_binding": NEVER fake a resume when disconnected or unverified!
      if (!readEnabledSetting()) {
        sessionPointers?.updatePausedBarStatus?.(bid, {
          busy: false,
          error: "桌面控制开关已关闭，无法恢复协作。",
        });
        return { ok: false, errorCode: "computer_use_not_enabled", error: "桌面控制开关已关闭，无法恢复协作。" };
      }
      if (typeof onWindowCollaborationDecision !== "function" || !owner?.conversation_id) {
        sessionPointers?.updatePausedBarStatus?.(bid, {
          busy: false,
          error: "当前未连接对话服务，请在聊天窗口中确认恢复。",
        });
        return {
          ok: false,
          errorCode: "collaboration_bridge_unavailable",
          error: "当前未连接对话服务，请在聊天窗口中确认恢复。",
        };
      }

      let serverSync;
      try {
        serverSync = await onWindowCollaborationDecision({
          conversation_id: owner.conversation_id,
          account_id: owner.account_id || "",
          binding_id: bid,
          decision: "allow_for_binding",
          interrupted_dispatched: interruptedDisp,
          source: "window_overlay",
        });
      } catch (err) {
        const msg = err?.message || String(err);
        sessionPointers?.updatePausedBarStatus?.(bid, {
          busy: false,
          error: `同步对话失败（未恢复）：${msg}`,
        });
        return { ok: false, errorCode: "server_sync_failed", error: msg };
      }

      if (!serverSync || serverSync.ok !== true) {
        const msg = serverSync?.error || "服务端未能确认协作恢复";
        sessionPointers?.updatePausedBarStatus?.(bid, {
          busy: false,
          error: `恢复失败：${msg}`,
        });
        return {
          ok: false,
          errorCode: serverSync?.error_code || "server_sync_failed",
          error: msg,
          server_sync: serverSync || null,
        };
      }

      // Guard against concurrent chat decision (e.g. user clicked Stop or Keep Paused in chat first)
      if (serverSync.already_resolved && serverSync.resolved_decision && serverSync.resolved_decision !== "allow_for_binding") {
        if (serverSync.resolved_decision === "stop_unbind") {
          await directUiSessions.unbindWindowSession({
            sessionOwner: owner,
            bindingId: bid,
            reason: "already_stopped_in_chat",
          });
          clearVisualHoldsForBinding(bid, "already_stopped_in_chat");
          syncStopOnlyHudsForIndependentSessions("already_stopped_in_chat");
        } else {
          sessionPointers?.updatePausedBarStatus?.(bid, {
            busy: false,
            status: "已在对话中选择保持暂停",
            error: "",
          });
        }
        return {
          ok: true,
          decision: serverSync.resolved_decision,
          already_resolved: true,
          binding_id: bid,
          server_sync: serverSync,
        };
      }

      // Re-check binding still exists after await before unlocking local collaboration state
      if (destroyed || !readEnabledSetting()) {
        return { ok: false, errorCode: "computer_use_not_enabled", error: "桌面控制已停用。" };
      }
      const localRes = await directUiSessions.applyOverlayCollaborationDecision({
        bindingId: bid,
        decision: "allow_for_binding",
      });
      if (!localRes?.ok) {
        return { ...localRes, server_sync: serverSync };
      }
      return {
        ok: true,
        decision: "allow_for_binding",
        binding_id: bid,
        human_control_state: localRes.human_control_state,
        collaboration_active: Boolean(localRes.collaboration_active),
        resumed: Boolean(serverSync.resumed),
        already_resolved: Boolean(serverSync.already_resolved),
        server_sync: serverSync,
      };
    } finally {
      collabOverlayInFlightByBindingId.delete(bid);
    }
  }

  function registerIpcHandlers(ipcMain, { trustedAppPage = () => true } = {}) {
    ipcMain.handle("computer-use:get-state", async (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      return getStateSnapshotAsync({ includeForegroundWindow: false, includeCursor: true });
    });

    ipcMain.handle("computer-use:set-enabled", async (event, payload) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(Boolean(payload?.enabled));
      return getStateSnapshotAsync({ includeForegroundWindow: false, includeCursor: true });
    });

    ipcMain.handle("computer-use:emergency-stop", async (event) => {
      if (!trustedAppPage(event)) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return getStateSnapshotAsync({ includeForegroundWindow: false, includeCursor: true });
    });

    ipcMain.handle("computer-use:hud:emergency-stop", (event) => {
      let authorized = hud.isAuthorizedEmergencyStopSender(event);
      if (!authorized) {
        for (const sec of secondaryHudsByDisplayId.values()) {
          if (sec.isAuthorizedEmergencyStopSender(event)) {
            authorized = true;
            break;
          }
        }
      }
      if (!authorized) return { ok: false, error: "forbidden" };
      writeEnabledSetting(false);
      return { ok: true, enabled: false };
    });

    ipcMain.handle("computer-use:window-collab:decision", async (event, payload) => {
      const bid = typeof payload?.bindingId === "string" ? payload.bindingId.trim() : "";
      if (!bid || !sessionPointers?.isPausedBarWebContents?.(bid, event?.sender)) {
        return { ok: false, errorCode: "forbidden", error: "forbidden" };
      }
      return handleWindowCollaborationOverlayDecision({
        bindingId: bid,
        decision: payload?.decision,
      });
    });
  }

  function destroy() {
    destroyed = true;
    stopWindowFrameTracker();
    clearAllVisualHolds("destroy");
    inFlightScreenshotVisualKeys.clear();
    unbindScreenListeners();
    unbindPowerListeners();
    directUiSessions?.destroy?.();
    hud.destroy();
    for (const sec of secondaryHudsByDisplayId.values()) {
      sec.destroy();
    }
    secondaryHudsByDisplayId.clear();
    hudByOpId.clear();
    sessionPointers?.destroy?.();
    clearCursorTimer();
    // Delegate ordered emergencyRelease -> stopMonitor to backend.destroy() so daemon is not killed before releasing keys
    try {
      backend?.destroy?.();
    } catch (_e) {
      /* ignore */
    }
    if (cursorWindow && !cursorWindow.isDestroyed?.()) {
      try {
        cursorWindow.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    cursorWindow = null;
    cursorVisible = false;
    stopBridgeServer();
  }

  return {
    getBridgeInfo: () => bridgeInfo,
    getFrameGeneration,
    startBridgeServer,
    stopBridgeServer,
    getStateSnapshot,
    readLiveForegroundWindowInternal,
    getHudObservationInternal,
    getSessionPointersSnapshotInternal: () => sessionPointers.getSnapshotInternal(),
    getWindowFramesSnapshotInternal: () => sessionPointers.getWindowFramesSnapshotInternal(),
    getPausedBarSnapshotInternal: () => sessionPointers.getPausedBarSnapshotInternal(),
    handleWindowCollaborationOverlayDecision,
    getActiveHudDisplaysInternal: () => {
      const list = [];
      if (hud.getMode() !== "hidden" && hud.getActiveDisplayId()) {
        list.push(hud.getActiveDisplayId());
      }
      for (const [dId, sec] of secondaryHudsByDisplayId.entries()) {
        if (sec.getMode() !== "hidden" && !list.includes(dId)) {
          list.push(dId);
        }
      }
      return list;
    },
    readMonotonicClockInternal,
    setEnabled: writeEnabledSetting,
    cancelActiveInput,
    clearVisualHold,
    execCommand,
    experimentalSetCheckboxState,
    bindTrustedDirectUiSession: (spec) => directUiSessions.bindTrustedDirectUiSession(spec),
    unbindTrustedDirectUiSession: (spec) => directUiSessions.unbindTrustedDirectUiSession(spec),
    executeScopedDirectUiCheckbox: (args, meta) => directUiSessions.executeScopedDirectUiCheckbox(args, meta),
    cancelScopedDirectUiSession: (spec) => directUiSessions.cancelScopedDirectUiSession(spec),
    getScopedDirectUiSnapshotInternal: () => directUiSessions.getSnapshotInternal(),
    registerIpcHandlers,
    destroy,
  };
}

module.exports = {
  createComputerUseController,
  normalizeVisualHoldIdentity,
  DEFAULT_VISUAL_HOLD_ORPHAN_TIMEOUT_MS,
  POINTER_OBSERVATION_KEYS,
  POINTER_OBSERVATION_INVALID_REASONS,
  makeInvalidPointerObservation,
  normalizePointerObservation,
};
