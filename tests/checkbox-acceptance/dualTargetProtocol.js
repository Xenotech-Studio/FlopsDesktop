"use strict";

const {
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  timingSafeStringEqual,
  encodeParentFrame,
  createBoundedNdjsonParser,
} = require("./ndjsonProtocol");

const DUAL_FIXED_SCENARIO_ID = "dual_checkbox_concurrent_off_to_on_readback";
const DUAL_AX_PRESS_PATH = "accessibility_perform_press";
const DUAL_TARGET_SLOT_ENV_KEY = "FLOPS_ACCEPTANCE_TARGET_SLOT";
const DUAL_TARGET_SLOTS = Object.freeze(["A", "B"]);
const MAX_RECORDED_ACTION_INTERVALS = 16;

const ALLOWED_MONOTONIC_CLOCK_SOURCES = Object.freeze([
  "darwin_clock_uptime_raw_ns",
  "win32_qpc_monotonic_ns",
]);
const ALLOWED_MONOTONIC_CLOCK_SOURCE_SET = new Set(ALLOWED_MONOTONIC_CLOCK_SOURCES);

const ALLOWED_NON_CONTROL_INPUT_KINDS = Object.freeze([
  "none",
  "mouse_button",
  "mouse_scroll",
]);
const ALLOWED_NON_CONTROL_INPUT_KIND_SET = new Set(ALLOWED_NON_CONTROL_INPUT_KINDS);

// Fixed non-overlapping staggered window geometry (A, B, and 3rd control window)
const DUAL_FIXED_WINDOW_RECTS = Object.freeze({
  A: Object.freeze({ x: 40, y: 80, width: 380, height: 150 }),
  B: Object.freeze({ x: 480, y: 80, width: 380, height: 150 }),
  CONTROL: Object.freeze({ x: 40, y: 280, width: 520, height: 340 }),
});

const DUAL_TARGET_SPECS = Object.freeze({
  darwin: Object.freeze({
    A: Object.freeze({
      slot: "A",
      targetKind: MACOS_TARGET_KINDS.APPKIT_GUI,
      windowTitle: "FlopsDualCheckboxTarget-A",
      windowIdentifier: "flops.dual.target.win.A",
      elementIdentifier: "flops.dual.target.cb.A",
      elementTitle: "DualCheckboxA",
      windowNativeHandleRequired: false,
      windowNumberRequired: true,
      clockSource: "darwin_clock_uptime_raw_ns",
      windowRect: DUAL_FIXED_WINDOW_RECTS.A,
    }),
    B: Object.freeze({
      slot: "B",
      targetKind: MACOS_TARGET_KINDS.APPKIT_GUI,
      windowTitle: "FlopsDualCheckboxTarget-B",
      windowIdentifier: "flops.dual.target.win.B",
      elementIdentifier: "flops.dual.target.cb.B",
      elementTitle: "DualCheckboxB",
      windowNativeHandleRequired: false,
      windowNumberRequired: true,
      clockSource: "darwin_clock_uptime_raw_ns",
      windowRect: DUAL_FIXED_WINDOW_RECTS.B,
    }),
  }),
  win32: Object.freeze({
    A: Object.freeze({
      slot: "A",
      targetKind: WIN32_TARGET_KINDS.WIN32_GUI,
      windowTitle: "FlopsDualCheckboxTarget-A",
      windowIdentifier: "FlopsDualTarget_WinA",
      elementIdentifier: "2101",
      elementTitle: "DualCheckboxA",
      windowNativeHandleRequired: true,
      windowNumberRequired: false,
      clockSource: "win32_qpc_monotonic_ns",
      windowRect: DUAL_FIXED_WINDOW_RECTS.A,
    }),
    B: Object.freeze({
      slot: "B",
      targetKind: WIN32_TARGET_KINDS.WIN32_GUI,
      windowTitle: "FlopsDualCheckboxTarget-B",
      windowIdentifier: "FlopsDualTarget_WinB",
      elementIdentifier: "2102",
      elementTitle: "DualCheckboxB",
      windowNativeHandleRequired: true,
      windowNumberRequired: false,
      clockSource: "win32_qpc_monotonic_ns",
      windowRect: DUAL_FIXED_WINDOW_RECTS.B,
    }),
  }),
});

function isPlainObject(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

function isStrictNonNegSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isStrictPosSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0;
}

function parseMonotonicNs(raw) {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : null;
  }
  if (typeof raw === "string" && /^[0-9]{1,20}$/.test(raw)) {
    return BigInt(raw);
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  return null;
}

function rectsOverlap(a, b) {
  if (!a || !b) return true;
  const aLeft = Number(a.x);
  const aTop = Number(a.y);
  const aRight = aLeft + Number(a.width);
  const aBottom = aTop + Number(a.height);
  const bLeft = Number(b.x);
  const bTop = Number(b.y);
  const bRight = bLeft + Number(b.width);
  const bBottom = bTop + Number(b.height);
  if (![aLeft, aTop, aRight, aBottom, bLeft, bTop, bRight, bBottom].every(Number.isFinite)) {
    return true;
  }
  return aLeft < bRight && bLeft < aRight && aTop < bBottom && bTop < aBottom;
}

function validateWindowRectMatches(actual, expected) {
  if (!isPlainObject(actual) || !isPlainObject(expected)) return false;
  return (
    actual.x === expected.x &&
    actual.y === expected.y &&
    actual.width === expected.width &&
    actual.height === expected.height
  );
}

const ALLOWED_AX_PRESS_ROUTES = Object.freeze([
  "button",
  "cell",
  "button_action",
  "cell_action",
  "button_deferred_click",
  "cell_deferred_click",
  "button_action_deferred_click",
  "cell_action_deferred_click",
]);
const ALLOWED_AX_PRESS_ROUTE_SET = new Set(ALLOWED_AX_PRESS_ROUTES);

function validateActionIntervals(rawIntervals) {
  if (!Array.isArray(rawIntervals) || rawIntervals.length > MAX_RECORDED_ACTION_INTERVALS) {
    return { ok: false, reason: "invalid_action_intervals" };
  }
  const normalized = [];
  let prevSeq = 0;
  for (const item of rawIntervals) {
    if (!isPlainObject(item)) return { ok: false, reason: "invalid_action_interval_entry" };
    if (!isStrictPosSafeInt(item.seq) || item.seq <= prevSeq) {
      return { ok: false, reason: "invalid_action_interval_seq" };
    }
    if (typeof item.path !== "string" || !item.path.trim()) {
      return { ok: false, reason: "invalid_action_interval_path" };
    }
    if (typeof item.performedOk !== "boolean") {
      return { ok: false, reason: "invalid_action_interval_performed_ok" };
    }
    const route = typeof item.route === "string" ? item.route.trim() : "";
    if (route && !ALLOWED_AX_PRESS_ROUTE_SET.has(route)) {
      return { ok: false, reason: "invalid_action_interval_route" };
    }
    const startNs = parseMonotonicNs(item.startNs);
    const endNs = parseMonotonicNs(item.endNs);
    if (startNs === null || endNs === null || startNs <= 0n || endNs < startNs) {
      return { ok: false, reason: "invalid_action_interval_timestamps" };
    }
    prevSeq = item.seq;
    normalized.push({
      seq: item.seq,
      path: item.path,
      route: route || "button",
      performedOk: item.performedOk,
      startNs,
      endNs,
    });
  }
  return { ok: true, intervals: normalized };
}

function validateDualReadyFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:ready") {
    return { ok: false, reason: "not_ready_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (!DUAL_TARGET_SLOTS.includes(msg.slot) || msg.slot !== expected.slot) {
    return { ok: false, reason: "slot_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!timingSafeStringEqual(msg.handshakeToken, expected.handshakeToken)) {
    return { ok: false, reason: "handshake_token_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  if (msg.platform !== expected.platform) {
    return { ok: false, reason: "platform_mismatch" };
  }
  if (msg.scenarioId !== DUAL_FIXED_SCENARIO_ID) {
    return { ok: false, reason: "scenario_mismatch" };
  }
  if (typeof msg.clockSource !== "string" || !ALLOWED_MONOTONIC_CLOCK_SOURCE_SET.has(msg.clockSource)) {
    return { ok: false, reason: "invalid_clock_source" };
  }
  if (expected.clockSource && msg.clockSource !== expected.clockSource) {
    return { ok: false, reason: "clock_source_mismatch" };
  }
  if (!validateWindowRectMatches(msg.windowRect, expected.windowRect)) {
    return { ok: false, reason: "window_rect_mismatch" };
  }

  let verifiedWindowNumber = 0;
  let verifiedWindowHandle = 0;
  if (expected.platform === "darwin") {
    if (msg.targetKind !== MACOS_TARGET_KINDS.APPKIT_GUI) {
      return { ok: false, reason: "target_kind_mismatch" };
    }
    if (!isStrictPosSafeInt(msg.windowNumber)) {
      return { ok: false, reason: "missing_positive_window_number" };
    }
    verifiedWindowNumber = msg.windowNumber;
  } else if (expected.platform === "win32") {
    if (msg.targetKind !== WIN32_TARGET_KINDS.WIN32_GUI) {
      return { ok: false, reason: "target_kind_mismatch" };
    }
    if (!isStrictPosSafeInt(msg.windowNativeHandle)) {
      return { ok: false, reason: "missing_window_native_handle" };
    }
    verifiedWindowHandle = msg.windowNativeHandle;
  } else {
    return { ok: false, reason: "unsupported_platform" };
  }

  if (msg.windowTitle !== expected.windowTitle) return { ok: false, reason: "window_title_mismatch" };
  if (String(msg.windowIdentifier || "") !== String(expected.windowIdentifier || "")) {
    return { ok: false, reason: "window_identifier_mismatch" };
  }
  if (msg.elementIdentifier !== expected.elementIdentifier) return { ok: false, reason: "element_identifier_mismatch" };
  if (msg.elementTitle !== expected.elementTitle) return { ok: false, reason: "element_title_mismatch" };
  if (msg.nonActivating !== true) return { ok: false, reason: "non_activating_required" };
  if (msg.checked !== false || msg.disabled !== false || msg.actionCount !== 0) {
    return { ok: false, reason: "initial_checkbox_state_invalid" };
  }
  if (
    msg.selfBecameFrontmost !== false ||
    msg.selfBecameActive !== false ||
    msg.anyWindowBecameKeyOrMain !== false
  ) {
    return { ok: false, reason: "initial_activation_telemetry_invalid" };
  }
  if (msg.nonControlInputCount !== 0 || msg.lastNonControlInputKind !== "none") {
    return { ok: false, reason: "initial_non_control_input_invalid" };
  }
  const lastInNs = parseMonotonicNs(msg.lastNonControlInputNs);
  if (lastInNs === null || lastInNs !== 0n) {
    return { ok: false, reason: "initial_non_control_input_invalid" };
  }
  const intervalsCheck = validateActionIntervals(msg.actionIntervals);
  if (!intervalsCheck.ok || intervalsCheck.intervals.length !== 0) {
    return { ok: false, reason: "initial_action_intervals_invalid" };
  }

  return {
    ok: true,
    slot: msg.slot,
    targetKind: msg.targetKind,
    clockSource: msg.clockSource,
    windowNumber: verifiedWindowNumber,
    windowNativeHandle: verifiedWindowHandle,
    windowId: expected.platform === "win32" ? verifiedWindowHandle : verifiedWindowNumber,
  };
}

function validateDualStateFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:state") {
    return { ok: false, reason: "not_state_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (msg.slot !== expected.slot) {
    return { ok: false, reason: "slot_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  if (typeof msg.reqId !== "string" || !msg.reqId) {
    return { ok: false, reason: "invalid_req_id" };
  }
  if (typeof msg.clockSource !== "string" || !ALLOWED_MONOTONIC_CLOCK_SOURCE_SET.has(msg.clockSource)) {
    return { ok: false, reason: "invalid_clock_source" };
  }
  if (expected.clockSource && msg.clockSource !== expected.clockSource) {
    return { ok: false, reason: "clock_source_mismatch" };
  }
  if (
    typeof msg.checked !== "boolean" ||
    typeof msg.disabled !== "boolean" ||
    !isStrictNonNegSafeInt(msg.actionCount) ||
    typeof msg.selfBecameFrontmost !== "boolean" ||
    typeof msg.selfBecameActive !== "boolean" ||
    typeof msg.anyWindowBecameKeyOrMain !== "boolean"
  ) {
    return { ok: false, reason: "invalid_state_fields" };
  }
  const intervalsCheck = validateActionIntervals(msg.actionIntervals);
  if (!intervalsCheck.ok) {
    return { ok: false, reason: intervalsCheck.reason };
  }
  if (
    !isStrictNonNegSafeInt(msg.nonControlInputCount) ||
    typeof msg.lastNonControlInputKind !== "string" ||
    !ALLOWED_NON_CONTROL_INPUT_KIND_SET.has(msg.lastNonControlInputKind)
  ) {
    return { ok: false, reason: "invalid_non_control_input_fields" };
  }
  const lastNonControlInputNs = parseMonotonicNs(msg.lastNonControlInputNs);
  if (lastNonControlInputNs === null) {
    return { ok: false, reason: "invalid_non_control_input_fields" };
  }

  return {
    ok: true,
    slot: msg.slot,
    reqId: msg.reqId,
    pid: msg.pid,
    clockSource: msg.clockSource,
    checked: msg.checked,
    disabled: msg.disabled,
    actionCount: msg.actionCount,
    selfBecameFrontmost: msg.selfBecameFrontmost,
    selfBecameActive: msg.selfBecameActive,
    anyWindowBecameKeyOrMain: msg.anyWindowBecameKeyOrMain,
    actionIntervals: intervalsCheck.intervals,
    nonControlInputCount: msg.nonControlInputCount,
    lastNonControlInputNs,
    lastNonControlInputKind: msg.lastNonControlInputKind,
  };
}

function validateDualByeFrame(msg, expected) {
  if (!isPlainObject(msg) || msg.type !== "target:bye") {
    return { ok: false, reason: "not_bye_frame" };
  }
  if (msg.protocolVersion !== PROTOCOL_VERSION) {
    return { ok: false, reason: "protocol_version_mismatch" };
  }
  if (msg.slot !== expected.slot) {
    return { ok: false, reason: "slot_mismatch" };
  }
  if (!timingSafeStringEqual(msg.sessionId, expected.sessionId)) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  if (!timingSafeStringEqual(msg.nonce, expected.nonce)) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (!Number.isInteger(msg.pid) || msg.pid !== expected.pid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  return { ok: true, reason: typeof msg.reason === "string" ? msg.reason : "" };
}

/**
 * Strictly evaluates target-side action interval overlap on the SAME monotonic clock source.
 * - Explicitly separates:
 *   1) js_promise_overlap_diagnostic (JS Promise concurrency — NEVER sufficient!)
 *   2) worker_concurrency_diagnostic (native worker concurrency — separate diagnostic, NEVER substitutes!)
 *   3) target_action_interval_overlap (HARD GATE: strictly positive overlapNs > 0 on target-side intervals!)
 * - Returns status="unverified" (NEVER "passed") when intervals do not strictly overlap or evidence/clockSource is missing/mismatched.
 */
function evaluateTargetActionOverlap({
  targetA = null,
  targetB = null,
  workerConcurrency = null,
  jsPromiseOverlapMs = null,
} = {}) {
  const jsDiag = {
    diagnostic_only: true,
    never_proves_target_overlap: true,
    observed: typeof jsPromiseOverlapMs === "number" && Number.isFinite(jsPromiseOverlapMs),
    overlap_ms: typeof jsPromiseOverlapMs === "number" && Number.isFinite(jsPromiseOverlapMs) ? jsPromiseOverlapMs : null,
  };

  let workerDiag = {
    diagnostic_only: true,
    never_substitutes_target_overlap: true,
    status: "unverified",
    reason: "worker_timing_source_missing",
    evidence_missing: true,
    overlap_ns: null,
  };
  if (isPlainObject(workerConcurrency)) {
    const wClockA = workerConcurrency.clockSourceA ?? workerConcurrency.clock_source_a;
    const wClockB = workerConcurrency.clockSourceB ?? workerConcurrency.clock_source_b;
    const aS = parseMonotonicNs(workerConcurrency.enterANs ?? workerConcurrency.enter_a_ns);
    const aE = parseMonotonicNs(workerConcurrency.exitANs ?? workerConcurrency.exit_a_ns);
    const bS = parseMonotonicNs(workerConcurrency.enterBNs ?? workerConcurrency.enter_b_ns);
    const bE = parseMonotonicNs(workerConcurrency.exitBNs ?? workerConcurrency.exit_b_ns);
    if (
      typeof wClockA === "string" &&
      wClockA === wClockB &&
      ALLOWED_MONOTONIC_CLOCK_SOURCE_SET.has(wClockA) &&
      aS !== null && aE !== null && bS !== null && bE !== null &&
      aS > 0n && aE > aS && bS > 0n && bE > bS
    ) {
      const wOv = (aE < bE ? aE : bE) - (aS > bS ? aS : bS);
      workerDiag = {
        diagnostic_only: true,
        never_substitutes_target_overlap: true,
        status: wOv > 0n ? "observed_overlapping" : "observed_non_overlapping",
        evidence_missing: false,
        clock_source: wClockA,
        overlap_ns: wOv.toString(),
      };
    } else {
      workerDiag = {
        diagnostic_only: true,
        never_substitutes_target_overlap: true,
        status: "unverified",
        reason: "worker_timing_evidence_invalid",
        evidence_missing: true,
        overlap_ns: null,
      };
    }
  }

  const makeUnverified = (reason, extra = {}) => ({
    status: "unverified",
    reason,
    clock_source: null,
    overlap_ns: null,
    target_a_duration_ns: null,
    target_b_duration_ns: null,
    js_promise_overlap_diagnostic: jsDiag,
    worker_concurrency_diagnostic: workerDiag,
    ...extra,
  });

  if (!targetA || !targetB || !targetA.ok || !targetB.ok) {
    return makeUnverified("target_state_unavailable");
  }
  const clockA = targetA.clockSource;
  const clockB = targetB.clockSource;
  if (
    typeof clockA !== "string" ||
    typeof clockB !== "string" ||
    !ALLOWED_MONOTONIC_CLOCK_SOURCE_SET.has(clockA) ||
    !ALLOWED_MONOTONIC_CLOCK_SOURCE_SET.has(clockB)
  ) {
    return makeUnverified("clock_source_missing_or_invalid");
  }
  if (clockA !== clockB) {
    return makeUnverified("clock_source_mismatch");
  }
  if (targetA.actionCount !== 1 || targetB.actionCount !== 1) {
    return makeUnverified("single_action_count_mismatch");
  }
  if (
    !Array.isArray(targetA.actionIntervals) ||
    !Array.isArray(targetB.actionIntervals) ||
    targetA.actionIntervals.length !== 1 ||
    targetB.actionIntervals.length !== 1
  ) {
    return makeUnverified("ax_perform_press_path_not_observed");
  }

  const intA = targetA.actionIntervals[0];
  const intB = targetB.actionIntervals[0];
  if (intA?.path !== DUAL_AX_PRESS_PATH || intB?.path !== DUAL_AX_PRESS_PATH) {
    return makeUnverified("ax_perform_press_path_not_observed", {
      clock_source: clockA,
    });
  }
  if (intA?.performedOk !== true || intB?.performedOk !== true) {
    // Preserve truthful diagnostic when AXPress / performClick did not prove synchronous coverage;
    // NEVER retry, synthesize a click, or relax to pass!
    const dA = (parseMonotonicNs(intA?.startNs) !== null && parseMonotonicNs(intA?.endNs) !== null)
      ? (parseMonotonicNs(intA.endNs) - parseMonotonicNs(intA.startNs)).toString()
      : null;
    const dB = (parseMonotonicNs(intB?.startNs) !== null && parseMonotonicNs(intB?.endNs) !== null)
      ? (parseMonotonicNs(intB.endNs) - parseMonotonicNs(intB.startNs)).toString()
      : null;
    return makeUnverified("ax_perform_press_returned_false", {
      clock_source: clockA,
      target_a_performed_ok: Boolean(intA?.performedOk),
      target_b_performed_ok: Boolean(intB?.performedOk),
      target_a_route: intA?.route || "button",
      target_b_route: intB?.route || "button",
      target_a_duration_ns: dA,
      target_b_duration_ns: dB,
    });
  }
  const aStart = parseMonotonicNs(intA?.startNs);
  const aEnd = parseMonotonicNs(intA?.endNs);
  const bStart = parseMonotonicNs(intB?.startNs);
  const bEnd = parseMonotonicNs(intB?.endNs);

  if (
    aStart === null || aEnd === null || bStart === null || bEnd === null ||
    aStart <= 0n || bStart <= 0n || aEnd <= aStart || bEnd <= bStart
  ) {
    return makeUnverified("target_interval_non_positive_or_invalid", {
      clock_source: clockA,
    });
  }

  const overlapStart = aStart > bStart ? aStart : bStart;
  const overlapEnd = aEnd < bEnd ? aEnd : bEnd;
  const overlapNs = overlapEnd - overlapStart;
  const durA = aEnd - aStart;
  const durB = bEnd - bStart;

  if (overlapNs <= 0n) {
    return {
      status: "unverified",
      reason: "target_action_intervals_non_overlapping",
      clock_source: clockA,
      overlap_ns: overlapNs.toString(),
      target_a_duration_ns: durA.toString(),
      target_b_duration_ns: durB.toString(),
      target_a_route: intA?.route || "button",
      target_b_route: intB?.route || "button",
      js_promise_overlap_diagnostic: jsDiag,
      worker_concurrency_diagnostic: workerDiag,
    };
  }

  return {
    status: "passed",
    clock_source: clockA,
    overlap_ns: overlapNs.toString(),
    target_a_duration_ns: durA.toString(),
    target_b_duration_ns: durB.toString(),
    target_a_route: intA?.route || "button",
    target_b_route: intB?.route || "button",
    js_promise_overlap_diagnostic: jsDiag,
    worker_concurrency_diagnostic: workerDiag,
  };
}

module.exports = {
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  DUAL_FIXED_SCENARIO_ID,
  DUAL_AX_PRESS_PATH,
  DUAL_TARGET_SLOT_ENV_KEY,
  DUAL_TARGET_SLOTS,
  MAX_RECORDED_ACTION_INTERVALS,
  ALLOWED_MONOTONIC_CLOCK_SOURCES,
  ALLOWED_NON_CONTROL_INPUT_KINDS,
  DUAL_FIXED_WINDOW_RECTS,
  DUAL_TARGET_SPECS,
  encodeParentFrame,
  createBoundedNdjsonParser,
  parseMonotonicNs,
  rectsOverlap,
  validateDualReadyFrame,
  validateDualStateFrame,
  validateDualByeFrame,
  evaluateTargetActionOverlap,
};
