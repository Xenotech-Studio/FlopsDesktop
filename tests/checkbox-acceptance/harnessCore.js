"use strict";

const crypto = require("node:crypto");
const os = require("node:os");
const path = require("node:path");
const {
  createComputerUseController,
  POINTER_OBSERVATION_KEYS,
  POINTER_OBSERVATION_INVALID_REASONS,
} = require("../../main/computerUse");
const { describeActionForHud } = require("../../main/computerUseProtocol");
const {
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  encodeParentFrame,
  createBoundedNdjsonParser,
  validateReadyFrame,
  validateStateFrame,
  validateByeFrame,
} = require("./ndjsonProtocol");
const {
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
} = require("./macosDevHostIdentity");
const {
  validateLiveMacosYarnDevAttestation,
} = require("./macosYarnDevIdentity");

const ACCEPTANCE_ENV_FLAG = ENV_KEYS.ACCEPTANCE_FLAG;
const FIXED_SCENARIO_ID = "standard_checkbox_off_to_on_readback";
const POINTER_OBSERVATION_REASON_SET = new Set(POINTER_OBSERVATION_INVALID_REASONS);
const NATIVE_POINTER_OBSERVATION_LIMITATION =
  "async_native_event_delivery_cannot_prove_post_window_zero_movement";

function isStrictNonNegSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isStrictFiniteNonNegNumber(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/**
 * Strictly validates controllerResult.pointerObservation against the v1 8-key schema.
 * - Rejects missing, non-plain-object, extra/missing keys (including any leaked coordinates),
 *   wrong version/types, unknown invalidReasons, or contradictory valid/complete flags.
 * - ONLY returns status="passed" (verdict="no_motion_observed") when observationValid===true,
 *   windowComplete===true, invalidReasons.length===0, and ALL four metrics equal 0.
 * - Returns status="failed" (reason="native_pointer_motion_detected") whenever observation is valid+complete
 *   and ANY of external mouse events, own mouse echo events, controlEpochDelta, or netCursorDisplacement is non-zero.
 * - Returns ONLY explicitly allowlisted scalar fields (ZERO coordinates, ZERO unfiltered keys).
 */
function evaluateNativePointerObservation(rawObs) {
  const makeUnverified = (reason, invalidReasons = []) => ({
    status: "unverified",
    reason,
    detectedSignals: [],
    summary: {
      status: "unverified",
      reason,
      version: null,
      observation_valid: null,
      window_complete: null,
      invalid_reasons: invalidReasons,
      observed_external_mouse_events: null,
      observed_own_mouse_echo_events: null,
      control_epoch_delta: null,
      net_cursor_displacement: null,
      observation_limitation: NATIVE_POINTER_OBSERVATION_LIMITATION,
    },
    sanitizedRaw: null,
  });

  if (rawObs === undefined || rawObs === null) {
    return makeUnverified("native_pointer_observation_missing");
  }
  if (typeof rawObs !== "object" || Array.isArray(rawObs)) {
    return makeUnverified("native_pointer_observation_malformed");
  }

  const keys = Object.keys(rawObs);
  const exact8Keys =
    keys.length === POINTER_OBSERVATION_KEYS.length &&
    POINTER_OBSERVATION_KEYS.every((k) => Object.prototype.hasOwnProperty.call(rawObs, k));
  if (!exact8Keys) {
    return makeUnverified("native_pointer_observation_malformed");
  }

  if (
    rawObs.version !== 1 ||
    typeof rawObs.observationValid !== "boolean" ||
    typeof rawObs.windowComplete !== "boolean" ||
    !Array.isArray(rawObs.invalidReasons)
  ) {
    return makeUnverified("native_pointer_observation_malformed");
  }

  const filteredReasons = [];
  for (const item of rawObs.invalidReasons) {
    if (typeof item !== "string" || !POINTER_OBSERVATION_REASON_SET.has(item)) {
      return makeUnverified("native_pointer_observation_malformed");
    }
    if (!filteredReasons.includes(item)) {
      filteredReasons.push(item);
    }
  }

  const ext = rawObs.observedExternalMouseEvents;
  const own = rawObs.observedOwnMouseEchoEvents;
  const epochDelta = rawObs.controlEpochDelta;
  const netDisp = rawObs.netCursorDisplacement;

  if (rawObs.observationValid === true) {
    if (
      rawObs.windowComplete !== true ||
      filteredReasons.length > 0 ||
      !isStrictNonNegSafeInt(ext) ||
      !isStrictNonNegSafeInt(own) ||
      !isStrictNonNegSafeInt(epochDelta) ||
      !isStrictFiniteNonNegNumber(netDisp)
    ) {
      return makeUnverified("native_pointer_observation_malformed");
    }

    const sanitizedRaw = {
      version: 1,
      observationValid: true,
      windowComplete: true,
      invalidReasons: [],
      observedExternalMouseEvents: ext,
      observedOwnMouseEchoEvents: own,
      controlEpochDelta: epochDelta,
      netCursorDisplacement: netDisp,
    };

    const detectedSignals = [];
    if (ext > 0) detectedSignals.push("external_mouse_events");
    if (own > 0) detectedSignals.push("own_mouse_echo_events");
    if (epochDelta > 0) detectedSignals.push("control_epoch_delta");
    if (netDisp > 0) detectedSignals.push("net_cursor_displacement");

    if (detectedSignals.length === 0) {
      return {
        status: "passed",
        verdict: "no_motion_observed",
        detectedSignals: [],
        summary: {
          status: "no_motion_observed",
          version: 1,
          observation_valid: true,
          window_complete: true,
          invalid_reasons: [],
          observed_external_mouse_events: 0,
          observed_own_mouse_echo_events: 0,
          control_epoch_delta: 0,
          net_cursor_displacement: 0,
          observation_limitation: NATIVE_POINTER_OBSERVATION_LIMITATION,
        },
        sanitizedRaw,
      };
    }

    return {
      status: "failed",
      reason: "native_pointer_motion_detected",
      detectedSignals,
      summary: {
        status: "motion_detected",
        reason: "native_pointer_motion_detected",
        detected_signals: detectedSignals,
        version: 1,
        observation_valid: true,
        window_complete: true,
        invalid_reasons: [],
        observed_external_mouse_events: ext,
        observed_own_mouse_echo_events: own,
        control_epoch_delta: epochDelta,
        net_cursor_displacement: Number(netDisp.toFixed(3)),
        observation_limitation: NATIVE_POINTER_OBSERVATION_LIMITATION,
      },
      sanitizedRaw,
    };
  }

  // observationValid === false: validate nullable metric types, fail-closed as unverified
  if (
    (ext !== null && !isStrictNonNegSafeInt(ext)) ||
    (own !== null && !isStrictNonNegSafeInt(own)) ||
    (epochDelta !== null && !isStrictNonNegSafeInt(epochDelta)) ||
    (netDisp !== null && !isStrictFiniteNonNegNumber(netDisp))
  ) {
    return makeUnverified("native_pointer_observation_malformed");
  }

  const sanitizedInvalidRaw = {
    version: 1,
    observationValid: false,
    windowComplete: rawObs.windowComplete,
    invalidReasons: filteredReasons,
    observedExternalMouseEvents: ext,
    observedOwnMouseEchoEvents: own,
    controlEpochDelta: epochDelta,
    netCursorDisplacement: netDisp,
  };
  return {
    status: "unverified",
    reason: "native_pointer_observation_invalid",
    detectedSignals: [],
    summary: {
      status: "unverified",
      reason: "native_pointer_observation_invalid",
      version: 1,
      observation_valid: false,
      window_complete: rawObs.windowComplete,
      invalid_reasons: filteredReasons,
      observed_external_mouse_events: ext,
      observed_own_mouse_echo_events: own,
      control_epoch_delta: epochDelta,
      net_cursor_displacement: netDisp === null ? null : Number(netDisp.toFixed(3)),
      observation_limitation: NATIVE_POINTER_OBSERVATION_LIMITATION,
    },
    sanitizedRaw: sanitizedInvalidRaw,
  };
}

function extractPositivePid(fg) {
  if (!fg || typeof fg !== "object") return null;
  return Number.isSafeInteger(fg.pid) && fg.pid > 0 ? fg.pid : null;
}

const SAFE_ERROR_TEMPLATES = Object.freeze({
  foreground_window_changed: "Foreground window PID changed during checkbox acceptance.",
  foreground_window_unavailable: "Live foreground window PID could not be verified.",
  control_window_not_foreground: "Control window process is not the active foreground window.",
  outcome_unknown: "Direct checkbox operation ended with an unknown outcome; do not retry blindly.",
  computer_use_not_enabled: "Official Computer Use master switch is disabled.",
  accessibility_denied: "System accessibility permission is not granted.",
  screen_recording_denied: "System screen recording permission is not granted.",
  input_listener_unavailable: "Physical input listener is unavailable or faulted.",
  user_preempted: "Operation interrupted by physical user input.",
  interrupted_by_user: "Operation interrupted by physical user input.",
  cancelled: "Direct checkbox operation was cancelled.",
  control_busy: "Another desktop control operation is currently in progress.",
  operation_timeout: "Direct checkbox operation timed out.",
  helper_timeout: "Direct checkbox operation timed out.",
  stale_frame_generation: "Stale frame generation; re-observe before retrying.",
  experimental_direct_ui_disabled: "Experimental direct UI operations are disabled.",
  unsupported_operation: "Direct checkbox operation is not supported by the active backend.",
  dispatch_failed: "Direct checkbox dispatch failed; side effects cannot be ruled out.",
  dispatch_error_effect_observed: "Direct checkbox dispatch reported an error after state change was observed; do not retry blindly.",
  post_state_mismatch: "Post-dispatch checkbox state did not match expected target state.",
  post_state_unsupported_indeterminate: "Checkbox transitioned to an unsupported indeterminate state.",
  target_not_found: "Pinned acceptance target checkbox was not found.",
  control_disabled: "Pinned acceptance target checkbox is disabled.",
  checkbox_state_mismatch: "Pre-dispatch checkbox state did not match expected state.",
});

function formatSafeAcceptanceError(errorCode) {
  const raw = typeof errorCode === "string" ? errorCode.trim() : "";
  const safeCode = /^[a-z0-9_:-]{1,64}$/i.test(raw) ? raw : "acceptance_failed";
  return SAFE_ERROR_TEMPLATES[safeCode] || `Direct checkbox acceptance failed (${safeCode}).`;
}

/**
 * Minimal allowlist projection for controller state in getStatus().
 * Retains only non-sensitive scalar diagnostics and valid foreground PID; NEVER passes through
 * nested raw permission objects, foreground window titles, app names, bundle IDs, window IDs, or cursor coords.
 */
function projectControllerStateSummary(snap) {
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null;
  return {
    supported: typeof snap.supported === "boolean" ? snap.supported : null,
    platform: typeof snap.platform === "string" ? snap.platform : null,
    enabled: Boolean(snap.enabled),
    ready: typeof snap.ready === "boolean" ? snap.ready : null,
    control_state: typeof snap.control_state === "string" ? snap.control_state : null,
    listener_healthy: typeof snap.listener_healthy === "boolean" ? snap.listener_healthy : null,
    fault_listener_lost:
      typeof snap.fault_listener_lost === "boolean"
        ? snap.fault_listener_lost
        : (typeof snap.permissions?.faultListenerLost === "boolean" ? snap.permissions.faultListenerLost : null),
    control_epoch: isStrictNonNegSafeInt(snap.control_epoch) ? snap.control_epoch : null,
    cooldown_remaining_ms:
      typeof snap.cooldown_remaining_ms === "number" && Number.isFinite(snap.cooldown_remaining_ms)
        ? snap.cooldown_remaining_ms
        : null,
    frame_generation: typeof snap.frame_generation === "string" ? snap.frame_generation : null,
    accessibility_granted:
      typeof snap.permissions?.accessibility?.granted === "boolean"
        ? snap.permissions.accessibility.granted
        : (typeof snap.accessibility?.granted === "boolean" ? snap.accessibility.granted : null),
    screen_recording_granted:
      typeof snap.permissions?.screenRecording?.granted === "boolean"
        ? snap.permissions.screenRecording.granted
        : (typeof snap.screen_recording?.granted === "boolean" ? snap.screen_recording.granted : null),
    foreground_pid: extractPositivePid(snap.foreground_window),
  };
}

function sanitizeControllerResultForOutput(controllerResult, nativeEval) {
  if (!controllerResult || typeof controllerResult !== "object" || Array.isArray(controllerResult)) {
    return null;
  }
  const allowlistedKeys = [
    "ok",
    "errorCode",
    "dispatched",
    "changed",
    "already_in_target_state",
    "actual_checked",
    "expected_checked",
    "target_checked",
    "outcome_state",
    "side_effect_possible",
    "retry_safe",
    "dispatch_error_code",
    "foreground_changed",
    "frame_generation",
  ];
  const out = {};
  for (const k of allowlistedKeys) {
    if (Object.prototype.hasOwnProperty.call(controllerResult, k)) {
      out[k] = controllerResult[k];
    }
  }
  const fgBeforePid = extractPositivePid(controllerResult.foreground_window_before);
  const fgAfterPid = extractPositivePid(controllerResult.foreground_window_after);
  if (fgBeforePid !== null || Object.prototype.hasOwnProperty.call(controllerResult, "foreground_window_before")) {
    out.foreground_before_pid = fgBeforePid;
  }
  if (fgAfterPid !== null || Object.prototype.hasOwnProperty.call(controllerResult, "foreground_window_after")) {
    out.foreground_after_pid = fgAfterPid;
  }
  if (controllerResult.ok === false) {
    out.error = formatSafeAcceptanceError(controllerResult.errorCode || "acceptance_failed");
  }
  if (nativeEval && nativeEval.sanitizedRaw !== null) {
    out.pointerObservation = nativeEval.sanitizedRaw;
  }
  return out;
}

const FORBIDDEN_CLI_FLAGS = Object.freeze([
  "--pid",
  "--target",
  "--target-pid",
  "--window-title",
  "--window-id",
  "--window-handle",
  "--element-title",
  "--element-id",
  "--scenario",
  "--auto-enable",
  "--auto-run",
  "--http",
  "--token",
]);

const FORBIDDEN_CALLER_OPTION_KEYS = Object.freeze([
  "pid",
  "target",
  "window_title",
  "window_identifier",
  "window_native_handle",
  "element_title",
  "element_identifier",
  "expected_checked",
  "target_checked",
  "scenario",
]);

// Native non-activating target profiles aligned with production macos.mm (AXCheckBox) and windows.cc (Win32 UIA CheckBox).
// NOTE: Production matching rules are NOT relaxed; raw Electron HTML targets are intentionally NOT used.
const NATIVE_TARGET_SPECS = Object.freeze({
  darwin: Object.freeze({
    kind: "macos_appkit_non_activating",
    targetKind: MACOS_TARGET_KINDS.APPKIT_GUI,
    referenceSource: "tests/checkbox-acceptance/macos-target/AppKitTargetMain.swift + TargetProtocol.swift (non-activating AppKit NSButton checkbox over child stdin/stdout bounded NDJSON v1)",
    windowTitle: "FlopsCheckboxTarget-Standard",
    windowIdentifier: "flops.target.win.standard",
    windowNativeHandleRequired: false,
    elementIdentifier: "flops.target.cb.std_off",
    elementTitle: "StdCheckboxOff",
    requiresNonActivating: true,
  }),
  darwin_headless_pipe_test: Object.freeze({
    kind: "macos_headless_pipe_selftest_double",
    targetKind: MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST,
    referenceSource: "tests/checkbox-acceptance/macos-target/PipeTestMain.swift + TargetProtocol.swift (pure-Foundation CLI pipe selftest double; requires FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1; forbidden in live/host dispatch)",
    windowTitle: "FlopsCheckboxTarget-HeadlessPipeSelftest",
    windowIdentifier: "flops.target.win.headless_pipe_selftest",
    windowNativeHandleRequired: false,
    elementIdentifier: "flops.target.cb.headless_pipe_selftest",
    elementTitle: "HeadlessPipeSelftestCheckbox",
    requiresNonActivating: true,
  }),
  win32: Object.freeze({
    kind: "windows_win32_non_activating",
    targetKind: WIN32_TARGET_KINDS.WIN32_GUI,
    referenceSource: "native Win32 WS_EX_NOACTIVATE window with standard BUTTON BS_AUTOCHECKBOX (control ID 2001, caption FlopsTarget_NormalCheckbox) over child stdin/stdout bounded NDJSON v1; rejects FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1",
    windowTitle: "FlopsCheckboxTarget-Standard",
    windowIdentifier: "",
    windowNativeHandleRequired: true,
    elementIdentifier: "2001",
    elementTitle: "FlopsTarget_NormalCheckbox",
    requiresNonActivating: true,
  }),
  win32_headless_pipe_test: Object.freeze({
    kind: "windows_headless_pipe_selftest_double",
    targetKind: WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST,
    referenceSource: "Windows pure-CLI pipe selftest double (requires FLOPS_ACCEPTANCE_SELFTEST_DOUBLE=1; windowNativeHandle=0; distinct selftest IDs matching Mac CLI; forbidden in live/host dispatch)",
    windowTitle: "FlopsCheckboxTarget-HeadlessPipeSelftest",
    windowIdentifier: "flops.target.win.headless_pipe_selftest",
    windowNativeHandleRequired: false,
    elementIdentifier: "flops.target.cb.headless_pipe_selftest",
    elementTitle: "HeadlessPipeSelftestCheckbox",
    requiresNonActivating: true,
  }),
});

function isUntrustedTmpPath(filePath) {
  const norm = path.resolve(String(filePath || "")).replace(/\\/g, "/");
  return (
    norm === "/tmp" ||
    norm.startsWith("/tmp/") ||
    norm === "/private/tmp" ||
    norm.startsWith("/private/tmp/") ||
    norm === "/var/tmp" ||
    norm.startsWith("/var/tmp/") ||
    norm === "/private/var/tmp" ||
    norm.startsWith("/private/var/tmp/")
  );
}

function isRawElectronExecutable(execPath) {
  const s = String(execPath || "").replace(/\\/g, "/").toLowerCase();
  if (!s) return true;
  return (
    s.includes("/electron.app/") ||
    s.endsWith("/electron") ||
    s.endsWith("/electron.exe") ||
    s.includes("node_modules/electron/")
  );
}

function isSharedDefaultUserDataDir(dirPath) {
  const s = String(dirPath || "").replace(/\\/g, "/").toLowerCase();
  if (!s) return true;
  return (
    s.includes("/application support/electron") ||
    s.includes("/application support/flopsdesktop") ||
    s.includes("/appdata/roaming/electron") ||
    s.includes("/appdata/roaming/flopsdesktop")
  );
}

/**
 * Runtime gate for the offline acceptance harness.
 * - Headless mode (liveExecutionRequested === false, the default) requires unpackaged test build + explicit env flag
 *   and zero forbidden CLI arguments.
 * - Live execution is DENIED BY DEFAULT; requesting live execution additionally requires:
 *   1. Trusted non-raw-Electron dev app identity (no raw Electron / CLI TCC inheritance),
 *   2. Dedicated isolated temporary userData directory (never shared default profile),
 *   3. macOS Resume explicitly disabled,
 *   4. Official Computer Use switch bound (never auto-enabled),
 *   5. Non-/tmp trusted native target binary path.
 */
function assertAcceptanceRuntimeAllowed({
  isPackaged = false,
  env = process.env,
  argv = [],
  platform = process.platform,
  liveExecutionRequested = false,
  yarnDevMenuMode = false,
  trustedDevIdentity = null,
  yarnDevIdentity = null,
  controlProcessPid = undefined,
  isolatedUserDataDir = "",
  resumeDisabled = false,
  officialSwitchBound = false,
  hostControllerInjected = false,
  selftestPipeDoubleMode = false,
  targetExecutablePath = "",
} = {}) {
  if (isPackaged) {
    return {
      ok: false,
      errorCode: "packaged_build_forbidden",
      error: "Offline checkbox acceptance harness is strictly forbidden in packaged/release builds.",
    };
  }
  if (liveExecutionRequested && yarnDevMenuMode) {
    return {
      ok: false,
      errorCode: "conflicting_acceptance_modes",
      error: "Isolated liveExecutionRequested mode and daily yarnDevMenuMode are strictly mutually exclusive.",
    };
  }
  if (!yarnDevMenuMode && (!env || env[ACCEPTANCE_ENV_FLAG] !== "1")) {
    return {
      ok: false,
      errorCode: "test_build_flag_required",
      error: `Set ${ACCEPTANCE_ENV_FLAG}=1 explicitly in a local test build to use the offline acceptance harness.`,
    };
  }
  const args = Array.isArray(argv) ? argv : [];
  for (const raw of args) {
    const token = String(raw || "").trim();
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_CLI_FLAGS.includes(flag.toLowerCase())) {
      return {
        ok: false,
        errorCode: "forbidden_cli_argument",
        error: `CLI argument '${flag}' is forbidden; offline acceptance harness never accepts external target/auto flags.`,
      };
    }
  }

  if (targetExecutablePath && isUntrustedTmpPath(targetExecutablePath)) {
    return {
      ok: false,
      errorCode: "untrusted_tmp_binary_forbidden",
      error: "Running or trusting binaries from /tmp or /var/tmp is strictly forbidden.",
    };
  }

  if (selftestPipeDoubleMode === true) {
    if (liveExecutionRequested || yarnDevMenuMode || hostControllerInjected) {
      return {
        ok: false,
        errorCode: "selftest_double_forbidden_in_live_or_host",
        error: "CLI headless pipe selftest double is strictly forbidden in live execution or hostController dispatch paths.",
      };
    }
    if (platform !== "darwin" && platform !== "win32") {
      return {
        ok: false,
        errorCode: "selftest_double_unsupported_platform",
        error: `CLI headless pipe selftest double is only defined for darwin or win32 (got '${platform}').`,
      };
    }
  }

  // Separate strictly-gated daily macOS `yarn dev` manual menu acceptance path.
  // Does NOT weaken isolated `liveExecutionRequested` (`dev-accept`), Windows gates, or default-deny!
  if (yarnDevMenuMode === true) {
    if (platform !== "darwin") {
      return {
        ok: false,
        errorCode: "unsupported_platform",
        error: "Daily yarn dev manual menu acceptance mode is strictly macOS (darwin) only.",
      };
    }
    const yarnIdCheck = validateLiveMacosYarnDevAttestation(yarnDevIdentity, {
      ...(controlProcessPid !== undefined ? { expectedPid: controlProcessPid } : {}),
    });
    if (!yarnIdCheck.ok) {
      return {
        ok: false,
        errorCode: yarnIdCheck.errorCode,
        error: yarnIdCheck.error,
      };
    }
    if (officialSwitchBound !== true) {
      return {
        ok: false,
        errorCode: "official_switch_not_bound",
        error: "Daily yarn dev manual acceptance must bind to the official Computer Use master switch without auto-enabling.",
      };
    }
    if (hostControllerInjected !== true) {
      return {
        ok: false,
        errorCode: "host_controller_required",
        error: "Daily yarn dev manual acceptance requires injecting the host's existing official ComputerUseController.",
      };
    }
    if (!targetExecutablePath || !path.isAbsolute(targetExecutablePath) || isUntrustedTmpPath(targetExecutablePath) || isRawElectronExecutable(targetExecutablePath)) {
      return {
        ok: false,
        errorCode: "untrusted_target_binary",
        error: "Daily yarn dev manual acceptance requires a repo-built, non-/tmp, non-raw-Electron native non-activating target binary.",
      };
    }
    return { ok: true, mode: "macos_yarn_dev_manual_menu" };
  }

  if (!liveExecutionRequested) {
    return { ok: true, mode: selftestPipeDoubleMode ? "headless_pipe_selftest" : "headless_only" };
  }

  // Live execution is strictly opt-in and gated on trusted dev identity, isolated profile, disabled Resume, and official switch.
  // B4: On macOS, Electron 45 unpackaged builds MUST retain Contents/MacOS/Electron so app.isPackaged stays false.
  // macOS host identity MUST be an unforgeable OS-verified attestation produced by verifyMacosDevAcceptHostIdentity()
  // (plain objects, env vars, caller booleans, and offline simulated attestations are strictly rejected).
  // Windows preserves its existing host identity gate unchanged.
  if (platform === "darwin") {
    const macIdCheck = validateLiveMacosDevAcceptAttestation(trustedDevIdentity);
    if (!macIdCheck.ok) {
      return {
        ok: false,
        errorCode: macIdCheck.errorCode,
        error: macIdCheck.error,
      };
    }
  } else if (platform === "win32") {
    if (
      !trustedDevIdentity ||
      trustedDevIdentity.verified !== true ||
      trustedDevIdentity.isRawElectron === true ||
      isRawElectronExecutable(trustedDevIdentity.executablePath)
    ) {
      return {
        ok: false,
        errorCode: "untrusted_live_identity",
        error: "Live acceptance is blocked: requires a verified signed dev app identity (raw Electron / CLI identity is forbidden).",
      };
    }
  } else {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: `Live acceptance only supports darwin or win32 (got '${String(platform)}').`,
    };
  }
  if (!isolatedUserDataDir || isSharedDefaultUserDataDir(isolatedUserDataDir)) {
    return {
      ok: false,
      errorCode: "missing_isolated_user_data",
      error: "Live acceptance requires a dedicated isolated temporary userData directory outside default Electron/FlopsDesktop profiles.",
    };
  }
  if (resumeDisabled !== true) {
    return {
      ok: false,
      errorCode: "macos_resume_not_disabled",
      error: "Live acceptance requires macOS window Resume/state restoration to be explicitly disabled.",
    };
  }
  if (officialSwitchBound !== true) {
    return {
      ok: false,
      errorCode: "official_switch_not_bound",
      error: "Live acceptance must bind to the official Computer Use master switch without auto-enabling.",
    };
  }
  if (hostControllerInjected !== true) {
    return {
      ok: false,
      errorCode: "host_controller_required",
      error: "Live acceptance requires injecting the trusted host's existing ComputerUseController (never instantiate a standalone live controller).",
    };
  }
  if (!targetExecutablePath || isUntrustedTmpPath(targetExecutablePath) || isRawElectronExecutable(targetExecutablePath)) {
    return {
      ok: false,
      errorCode: "untrusted_target_binary",
      error: "Live acceptance requires a repo-built, non-/tmp, non-raw-Electron native non-activating target binary.",
    };
  }
  return { ok: true, mode: "live_verified_dev_host" };
}

function isValidHostController(ctrl) {
  return Boolean(
    ctrl &&
    typeof ctrl === "object" &&
    typeof ctrl.getStateSnapshot === "function" &&
    typeof ctrl.experimentalSetCheckboxState === "function" &&
    typeof ctrl.cancelActiveInput === "function" &&
    typeof ctrl.getBridgeInfo === "function",
  );
}

function sleepMs(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms));
  });
}

function createOfflineCheckboxAcceptanceHarness(deps = {}) {
  const {
    isPackaged = false,
    env = process.env,
    argv = [],
    platform = process.platform,
    liveExecutionRequested = false,
    yarnDevMenuMode = false,
    trustedDevIdentity = null,
    yarnDevIdentity = null,
    isolatedUserDataDir = "",
    resumeDisabled = false,
    officialSwitchBound = false,
    selftestPipeDoubleMode = false,
    targetExecutablePath = "",
    controlProcessPid = process.pid,
    tmpDir = os.tmpdir(),
    fsImpl = null,
    spawnImpl = null,
    randomBytesImpl = crypto.randomBytes,
    now = () => Date.now(),
    sleepImpl = sleepMs,
    createController = createComputerUseController,
    hostController = null,   // Existing trusted host ComputerUseController; NEVER mutated (switch/settings) or destroyed by this harness!
    controllerDeps = {},
    foregroundWindowSampler = null, // Optional async () => ({ pid, ... }) for live foreground verification
    // Independent evidence observers (if omitted, their respective checks are marked 'unverified' and CANNOT pass!)
    focusProbe = null,       // { captureBefore(), captureAfter(), getLiveState?() }
    hudObserver = null,      // { resetRun(), getVisibilitySnapshot() -> { observed, shownDuringRun, windowVisible, labelMatched } }
    cursorSampler = null,    // () => { x, y } | null (live pointer poll; NOT stale cached daemon status)
    onCountdownTick = null,
    settleCountdownMs = 2200,
    maxCooldownWaitMs = 3500,
    countdownPollIntervalMs = 50,
    postDispatchBlurSettleMs = 120,
    cursorPollIntervalMs = 15,
    maxAllowedCursorDeltaPx = 0.5,
    maxCursorSampleGapMs = Math.max(250, cursorPollIntervalMs * 10),
    maxNdjsonLineBytes = MAX_NDJSON_LINE_BYTES,
    targetReadyTimeoutMs = 5000,
    targetReadTimeoutMs = 1500,
    maxTargetLifetimeMs = 60000,
    shutdownGraceMs = 600,
  } = deps;

  const hasHostController = hostController != null;
  if (hasHostController && !isValidHostController(hostController)) {
    const err = new Error("Injected hostController is missing required ComputerUseController methods.");
    err.errorCode = "invalid_host_controller";
    throw err;
  }

  const gate = assertAcceptanceRuntimeAllowed({
    isPackaged,
    env,
    argv,
    platform,
    liveExecutionRequested,
    yarnDevMenuMode,
    trustedDevIdentity,
    yarnDevIdentity,
    controlProcessPid,
    isolatedUserDataDir,
    resumeDisabled,
    officialSwitchBound,
    hostControllerInjected: hasHostController,
    selftestPipeDoubleMode,
    targetExecutablePath,
  });
  if (!gate.ok) {
    const err = new Error(gate.error);
    err.errorCode = gate.errorCode;
    throw err;
  }

  const nativeSpec = selftestPipeDoubleMode === true
    ? (platform === "darwin"
        ? NATIVE_TARGET_SPECS.darwin_headless_pipe_test
        : (platform === "win32" ? NATIVE_TARGET_SPECS.win32_headless_pipe_test : null))
    : (NATIVE_TARGET_SPECS[platform] || null);
  if (!nativeSpec) {
    const err = new Error(`Unsupported platform '${platform}' for offline checkbox acceptance harness.`);
    err.errorCode = "unsupported_platform";
    throw err;
  }
  const expectedTargetKind = nativeSpec.targetKind || "";

  // Strictly isolated in-memory master switch ONLY when no hostController is injected (headless standalone mock mode).
  // When hostController is injected, the harness NEVER mutates the host's real switch/settings and NEVER destroys it!
  let inMemoryEnabled = false;
  let disposed = false;
  let launchingPromise = null;
  let pendingLaunch = null; // { candidate, finishAbort(code, error) } while waiting for target:ready
  let boundTarget = null;   // { proc, pid, sessionId, nonce, handshakeToken, identity, windowNativeHandle, alive, shuttingDown, pendingReads, expiryTimer, userDataDir, parser }
  let activeRun = null;     // { cancelled, cancelCode, cancelReason }
  let readSeq = 0;

  const isolatedSettings = {
    readWindowCloseSetting: () => ({ computerUseEnabled: inMemoryEnabled }),
    writeWindowCloseSetting: (patch) => {
      if (patch && Object.prototype.hasOwnProperty.call(patch, "computerUseEnabled")) {
        inMemoryEnabled = Boolean(patch.computerUseEnabled);
      }
    },
  };

  // Reuse injected host controller directly; otherwise create isolated headless controller (never starts HTTP bridge, never auto-enables)
  const controller = hasHostController
    ? hostController
    : createController({
        ...controllerDeps,
        platform,
        settings: isolatedSettings,
        experimentalDirectUiEnabled: true,
        now,
      });

  function cancelActiveRun(code, reason) {
    if (activeRun && !activeRun.cancelled) {
      activeRun.cancelled = true;
      activeRun.cancelCode = code;
      activeRun.cancelReason = reason;
    }
  }

  function cleanupDirBestEffort(dirPath) {
    if (!dirPath || !fsImpl || typeof fsImpl.rmSync !== "function") return;
    if (isSharedDefaultUserDataDir(dirPath)) return;
    try {
      fsImpl.rmSync(dirPath, { recursive: true, force: true });
    } catch (_e) {
      /* ignore */
    }
  }

  function invalidateBoundTarget(target, reason) {
    if (!target) return;
    if (target.expiryTimer) {
      clearTimeout(target.expiryTimer);
      target.expiryTimer = null;
    }
    target.alive = false;
    for (const [, entry] of target.pendingReads.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, errorCode: "controlled_target_exited", error: `Controlled target exited (${reason}).` });
    }
    target.pendingReads.clear();
    if (boundTarget === target) {
      boundTarget = null;
    }
    cancelActiveRun("cancelled_by_target_disconnect", `Controlled target disconnected/exited (${reason}).`);
  }

  function isTargetLive(target) {
    if (!target || target !== boundTarget || !target.alive || target.shuttingDown) return false;
    const p = target.proc;
    if (!p || !Number.isInteger(p.pid) || p.pid <= 0 || p.pid !== target.pid) return false;
    if (p.killed || p.exitCode !== null || p.signalCode !== null) return false;
    if (!p.stdin || p.stdin.destroyed || p.stdin.writableEnded) return false;
    if (!p.stdout || p.stdout.destroyed) return false;
    return true;
  }

  function writeNdjsonToChild(proc, frame, { endStdin = false } = {}) {
    if (!proc || !proc.stdin || proc.stdin.destroyed || proc.stdin.writableEnded || typeof proc.stdin.write !== "function") {
      return { ok: false, error: "Child stdin pipe is not writable." };
    }
    try {
      const encoded = encodeParentFrame(frame);
      if (endStdin && typeof proc.stdin.end === "function") {
        proc.stdin.end(encoded, "utf8");
      } else {
        proc.stdin.write(encoded, "utf8");
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: "Failed to write NDJSON frame to controlled target stdin." };
    }
  }

  /**
   * Graceful shutdown ONLY (never immediately force-kills right after requesting shutdown).
   * Handles BOTH an already-bound target AND an in-flight launching target whose target:ready has not arrived yet.
   * Sends bounded NDJSON target:shutdown + ends child stdin, then waits up to shutdownGraceMs for normal exit.
   */
  async function stopControlledTarget(reason = "manual_stop") {
    const activePending = pendingLaunch;
    const target = boundTarget || activePending?.candidate || null;
    if (!target) return { ok: true, stopped: false, graceful: true };
    const proc = target.proc;
    const pid = target.pid;
    const targetDir = target.userDataDir;
    target.shuttingDown = true;

    const alreadyExited = !proc || proc.killed || proc.exitCode !== null || proc.signalCode !== null;
    const exitedPromise = alreadyExited
      ? Promise.resolve(true)
      : new Promise((resolve) => {
          let done = false;
          const finish = (exited) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(exited);
          };
          const timer = setTimeout(() => finish(false), Math.max(10, shutdownGraceMs));
          proc.once?.("exit", () => finish(true));
          proc.once?.("close", () => finish(true));
        });

    if (activePending && activePending.candidate === target) {
      activePending.finishAbort(
        disposed ? "harness_disposed" : "cancelled_by_stop",
        `Controlled target launch aborted before ready (${reason}).`,
      );
    } else {
      invalidateBoundTarget(target, reason);
    }

    if (alreadyExited) {
      cleanupDirBestEffort(targetDir);
      return { ok: true, stopped: true, pid, graceful: true };
    }

    const sent = writeNdjsonToChild(
      proc,
      {
        type: "target:shutdown",
        sessionId: target.sessionId,
        nonce: target.nonce,
        reason: String(reason || "manual_stop"),
      },
      { endStdin: true },
    );
    if (!sent.ok) {
      try {
        proc.kill?.("SIGTERM");
      } catch (_e) {
        /* ignore */
      }
    }

    const exitedGracefully = await exitedPromise;
    if (exitedGracefully) {
      cleanupDirBestEffort(targetDir);
    }
    return {
      ok: exitedGracefully,
      stopped: exitedGracefully,
      pid,
      graceful: exitedGracefully,
      ...(exitedGracefully ? {} : { errorCode: "graceful_shutdown_timeout", error: `Controlled target PID ${pid} did not exit within ${shutdownGraceMs}ms grace period; force-kill withheld.` }),
    };
  }

  function launchControlledTarget() {
    if (disposed) {
      return Promise.resolve({
        ok: false,
        errorCode: "harness_disposed",
        error: "Offline acceptance harness has been disposed.",
      });
    }
    if (launchingPromise) {
      return Promise.resolve({
        ok: false,
        errorCode: "controlled_target_launch_in_progress",
        error: "A controlled target launch is already in progress; refusing concurrent spawn.",
      });
    }
    if (isTargetLive(boundTarget)) {
      return Promise.resolve({
        ok: false,
        errorCode: "controlled_target_already_running",
        error: "A controlled acceptance target process is already bound; stop it before launching a new one.",
      });
    }
    if (typeof spawnImpl !== "function") {
      return Promise.resolve({
        ok: false,
        errorCode: "headless_only_no_live_launcher",
        error: "No live target launcher is configured in headless-only mode; supply a verified repo-built native target adapter for live execution.",
      });
    }
    if (targetExecutablePath && isUntrustedTmpPath(targetExecutablePath)) {
      return Promise.resolve({
        ok: false,
        errorCode: "untrusted_tmp_binary_forbidden",
        error: "Refusing to spawn target binary located under /tmp or /var/tmp.",
      });
    }

    const sessionId = randomBytesImpl(16).toString("hex");
    const nonce = randomBytesImpl(16).toString("hex");
    const handshakeToken = randomBytesImpl(16).toString("hex");
    const lifetimeMs = Math.max(5000, Math.min(120000, Math.round(Number(maxTargetLifetimeMs) || 60000)));
    const targetUserDataDir = path.join(tmpDir, `flops-checkbox-accept-target-${sessionId.slice(0, 12)}`);
    const identity = Object.freeze({
      scenarioId: FIXED_SCENARIO_ID,
      platform,
      expectedTargetKind,
      windowTitle: nativeSpec.windowTitle,
      windowIdentifier: nativeSpec.windowIdentifier,
      windowNativeHandleRequired: Boolean(nativeSpec.windowNativeHandleRequired),
      elementIdentifier: nativeSpec.elementIdentifier,
      elementTitle: nativeSpec.elementTitle,
    });

    // Hygiene: NEVER inherit polluted FLOPS_ACCEPTANCE_SELFTEST_DOUBLE from parent environment.
    // Set it to "1" ONLY when parent itself explicitly runs in trusted headless_pipe_test mode.
    const sanitizedParentEnv = { ...env };
    delete sanitizedParentEnv[ENV_KEYS.SELFTEST_DOUBLE];

    const childEnv = {
      ...sanitizedParentEnv,
      [ENV_KEYS.ACCEPTANCE_FLAG]: "1",
      [ENV_KEYS.PROTOCOL_VERSION]: String(PROTOCOL_VERSION),
      [ENV_KEYS.SESSION_ID]: sessionId,
      [ENV_KEYS.NONCE]: nonce,
      [ENV_KEYS.HANDSHAKE_TOKEN]: handshakeToken,
      [ENV_KEYS.SCENARIO_ID]: FIXED_SCENARIO_ID,
      [ENV_KEYS.MAX_LIFETIME_MS]: String(lifetimeMs),
      [ENV_KEYS.USER_DATA_DIR]: targetUserDataDir,
      [ENV_KEYS.DISABLE_RESUME]: "1",
      ...(expectedTargetKind === MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST
        ? { [ENV_KEYS.SELFTEST_DOUBLE]: "1" }
        : {}),
    };

    const launchWork = new Promise((resolve) => {
      let proc;
      try {
        proc = spawnImpl(targetExecutablePath || "native-checkbox-target", [], {
          env: childEnv,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: false,
        });
      } catch (error) {
        resolve({
          ok: false,
          errorCode: "controlled_target_spawn_failed",
          error: "Failed to spawn controlled acceptance target process.",
        });
        return;
      }

      if (!proc || !Number.isInteger(proc.pid) || proc.pid <= 0) {
        resolve({
          ok: false,
          errorCode: "controlled_target_spawn_failed",
          error: "Spawned controlled target did not provide a valid positive PID.",
        });
        return;
      }
      if (!proc.stdin || typeof proc.stdin.write !== "function" || !proc.stdout || typeof proc.stdout.on !== "function") {
        try {
          proc.kill?.("SIGTERM");
        } catch (_e) {
          /* ignore */
        }
        resolve({
          ok: false,
          errorCode: "controlled_target_pipe_unavailable",
          error: "Spawned controlled target did not expose stdin/stdout pipes for bounded NDJSON protocol.",
        });
        return;
      }

      const candidate = {
        proc,
        pid: proc.pid,
        sessionId,
        nonce,
        handshakeToken,
        identity,
        targetKind: "",
        windowNumber: 0,
        windowNativeHandle: 0,
        alive: false,
        shuttingDown: false,
        byeReceived: false,
        pendingReads: new Map(),
        expiryTimer: null,
        userDataDir: targetUserDataDir,
        parser: null,
      };

      let settled = false;
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (pendingLaunch && pendingLaunch.candidate === candidate) {
          pendingLaunch = null;
        }
        resolve(res);
      };

      const finishAbortWithoutWrite = (code, error) => {
        candidate.shuttingDown = true;
        finish({ ok: false, errorCode: code, error });
        invalidateBoundTarget(candidate, code);
      };

      const requestGracefulAbort = (code, error) => {
        finishAbortWithoutWrite(code, error);
        const sent = writeNdjsonToChild(
          proc,
          {
            type: "target:shutdown",
            sessionId: candidate.sessionId,
            nonce: candidate.nonce,
            reason: String(code || "abort"),
          },
          { endStdin: true },
        );
        if (!sent.ok) {
          try {
            proc.kill?.("SIGTERM");
          } catch (_e) {
            /* ignore */
          }
        }
      };

      pendingLaunch = { candidate, finishAbort: finishAbortWithoutWrite };

      // Guard against re-entrant dispose() during spawnImpl()
      if (disposed) {
        requestGracefulAbort("harness_disposed", "Offline acceptance harness was disposed during target spawn.");
        return;
      }

      const readyTimer = setTimeout(() => {
        requestGracefulAbort(
          "controlled_target_timeout",
          `Controlled acceptance target did not complete bounded NDJSON handshake within ${targetReadyTimeoutMs}ms.`,
        );
      }, targetReadyTimeoutMs);
      readyTimer.unref?.();

      const parser = createBoundedNdjsonParser({
        maxLineBytes: maxNdjsonLineBytes,
        onMessage: (msg) => {
          if (msg.type === "target:ready") {
            if (disposed || candidate.shuttingDown) {
              requestGracefulAbort(
                disposed ? "harness_disposed" : "cancelled_by_stop",
                "Rejected late target:ready after harness dispose or stop.",
              );
              return;
            }
            if (settled) {
              requestGracefulAbort("controlled_target_protocol_error", "Received duplicate target:ready frame after handshake.");
              return;
            }
            const readyCheck = validateReadyFrame(msg, {
              sessionId: candidate.sessionId,
              nonce: candidate.nonce,
              handshakeToken: candidate.handshakeToken,
              pid: candidate.pid,
              platform: identity.platform,
              expectedTargetKind: identity.expectedTargetKind,
              scenarioId: identity.scenarioId,
              windowTitle: identity.windowTitle,
              windowIdentifier: identity.windowIdentifier,
              windowNativeHandleRequired: identity.windowNativeHandleRequired,
              elementIdentifier: identity.elementIdentifier,
              elementTitle: identity.elementTitle,
            });
            if (!readyCheck.ok) {
              requestGracefulAbort(
                "controlled_target_verification_failed",
                `Controlled acceptance target failed handshake verification (${readyCheck.reason}).`,
              );
              return;
            }
            candidate.targetKind = readyCheck.targetKind;
            candidate.windowNumber = readyCheck.windowNumber;
            candidate.windowNativeHandle = readyCheck.windowNativeHandle;
            candidate.alive = true;
            boundTarget = candidate;

            // Auto-expiry watchdog: gracefully stops target when max lifetime elapses
            candidate.expiryTimer = setTimeout(() => {
              if (boundTarget === candidate) {
                void stopControlledTarget("duration_elapsed");
              }
            }, lifetimeMs);
            candidate.expiryTimer.unref?.();

            finish({
              ok: true,
              protocol_version: PROTOCOL_VERSION,
              session_id: candidate.sessionId,
              pid: candidate.pid,
              scenario_id: FIXED_SCENARIO_ID,
              target_kind: candidate.targetKind || nativeSpec.kind,
              window_number: candidate.windowNumber,
              window_title: identity.windowTitle,
              window_identifier: identity.windowIdentifier,
              element_identifier: identity.elementIdentifier,
              element_title: identity.elementTitle,
              window_native_handle: candidate.windowNativeHandle,
              initial_checked: false,
              non_activating: true,
              max_lifetime_ms: lifetimeMs,
            });
            return;
          }

          if (msg.type === "target:state") {
            const stateCheck = validateStateFrame(msg, {
              sessionId: candidate.sessionId,
              nonce: candidate.nonce,
              pid: candidate.pid,
            });
            if (!stateCheck.ok) {
              if (msg.reqId != null && candidate.pendingReads.has(String(msg.reqId))) {
                const entry = candidate.pendingReads.get(String(msg.reqId));
                candidate.pendingReads.delete(String(msg.reqId));
                clearTimeout(entry.timer);
                entry.resolve({
                  ok: false,
                  errorCode: "controlled_target_verification_failed",
                  error: `Target state reply failed verification (${stateCheck.reason}).`,
                });
              }
              return;
            }
            if (!candidate.pendingReads.has(stateCheck.reqId)) {
              return;
            }
            const entry = candidate.pendingReads.get(stateCheck.reqId);
            candidate.pendingReads.delete(stateCheck.reqId);
            clearTimeout(entry.timer);
            entry.resolve({
              ok: true,
              checked: stateCheck.checked,
              disabled: stateCheck.disabled,
              actionCount: stateCheck.actionCount,
              selfBecameFrontmost: stateCheck.selfBecameFrontmost,
              selfBecameActive: stateCheck.selfBecameActive,
              anyWindowBecameKeyOrMain: stateCheck.anyWindowBecameKeyOrMain,
              pid: stateCheck.pid,
            });
            return;
          }

          if (msg.type === "target:bye") {
            const byeCheck = validateByeFrame(msg, {
              sessionId: candidate.sessionId,
              nonce: candidate.nonce,
              pid: candidate.pid,
            });
            if (byeCheck.ok) {
              candidate.byeReceived = true;
              invalidateBoundTarget(candidate, `bye:${byeCheck.reason || "shutdown"}`);
            }
          }
        },
        onProtocolError: ({ code, message }) => {
          if (!settled) {
            requestGracefulAbort("controlled_target_protocol_error", `${code}: ${message}`);
          } else if (!candidate.shuttingDown) {
            requestGracefulAbort("controlled_target_protocol_error", `${code}: ${message}`);
          }
        },
      });
      candidate.parser = parser;

      const onTerminated = (why) => {
        if (!settled) {
          requestGracefulAbort("controlled_target_exited", `Controlled target terminated before ready (${why}).`);
        } else {
          invalidateBoundTarget(candidate, why);
          cleanupDirBestEffort(candidate.userDataDir);
        }
      };

      proc.stdout.on("data", (chunk) => parser.push(chunk));
      proc.stdout.on("end", () => {
        parser.end();
        onTerminated("stdout_eof");
      });
      proc.stdout.on("error", () => onTerminated("stdout_error"));
      proc.stdin.on("error", () => {
        if (!candidate.shuttingDown) {
          onTerminated("stdin_error");
        }
      });

      proc.on("exit", (code, sig) => onTerminated(`exit:${code}:${sig || ""}`));
      proc.on("close", (code, sig) => onTerminated(`close:${code}:${sig || ""}`));
      proc.on("error", () => onTerminated("proc_error"));
    });

    const trackedLaunch = launchWork.finally(() => {
      if (launchingPromise === trackedLaunch) {
        launchingPromise = null;
      }
    });
    launchingPromise = trackedLaunch;
    return trackedLaunch;
  }

  function readControlledTargetState(target) {
    if (!isTargetLive(target)) {
      return Promise.resolve({
        ok: false,
        errorCode: "controlled_target_unavailable",
        error: "Controlled acceptance target is not running or NDJSON pipe is unavailable.",
      });
    }
    const reqId = String(++readSeq);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        target.pendingReads.delete(reqId);
        resolve({
          ok: false,
          errorCode: "controlled_target_read_timeout",
          error: `Timed out reading ground-truth checkbox state from controlled target (${targetReadTimeoutMs}ms).`,
        });
      }, targetReadTimeoutMs);
      timer.unref?.();
      target.pendingReads.set(reqId, { resolve, timer });
      const sent = writeNdjsonToChild(target.proc, {
        type: "target:read-state",
        sessionId: target.sessionId,
        nonce: target.nonce,
        reqId,
      });
      if (!sent.ok) {
        clearTimeout(timer);
        target.pendingReads.delete(reqId);
        resolve({
          ok: false,
          errorCode: "controlled_target_pipe_failed",
          error: sent.error || "Failed to write target:read-state NDJSON frame.",
        });
      }
    });
  }

  function setMasterEnabled(enabled) {
    if (disposed) return false;
    if (hasHostController) {
      // STRICT: Never overwrite real host switch/settings when hostController is injected!
      return {
        ok: false,
        errorCode: "host_controller_switch_read_only",
        error: "Cannot mutate master switch on injected hostController; user must toggle the official Computer Use switch directly in the host UI.",
      };
    }
    const next = Boolean(enabled);
    if (!next) {
      cancelActiveRun("cancelled_by_stop", "Master switch was disabled during acceptance run.");
    }
    return controller.setEnabled(next);
  }

  function emergencyStop() {
    if (disposed) return { ok: true };
    cancelActiveRun("cancelled_by_stop", "Emergency stop triggered during acceptance run.");
    if (!hasHostController) {
      controller.setEnabled(false);
    }
    return controller.cancelActiveInput("", "emergency_stop");
  }

  function getStatus() {
    const snap = controller.getStateSnapshot();
    const targetLive = isTargetLive(boundTarget);
    return {
      ok: true,
      mode: gate.mode,
      disposed,
      scenario_id: FIXED_SCENARIO_ID,
      native_target_spec: nativeSpec,
      bridge_listening: Boolean(controller.getBridgeInfo()),
      master_enabled: Boolean(snap?.enabled),
      controller_state: projectControllerStateSummary(snap),
      controlled_target: targetLive
        ? {
            alive: true,
            pid: boundTarget.pid,
            window_title: boundTarget.identity.windowTitle,
            window_identifier: boundTarget.identity.windowIdentifier,
            element_identifier: boundTarget.identity.elementIdentifier,
            element_title: boundTarget.identity.elementTitle,
            window_native_handle: boundTarget.windowNativeHandle,
          }
        : { alive: false, pid: null },
    };
  }

  function isNonNegativeStrictInt(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
  }

  function isValidSelectionRange(start, end) {
    return isNonNegativeStrictInt(start) && isNonNegativeStrictInt(end) && end >= start;
  }

  function sampleCursorPoint(phase) {
    if (typeof cursorSampler !== "function") {
      return { ok: false, phase, reason: "cursor_sampler_not_configured", at: now() };
    }
    let pt;
    try {
      pt = cursorSampler();
    } catch (_err) {
      return { ok: false, phase, reason: "cursor_sampler_threw", at: now() };
    }
    if (
      !pt ||
      typeof pt !== "object" ||
      typeof pt.x !== "number" ||
      typeof pt.y !== "number" ||
      !Number.isFinite(pt.x) ||
      !Number.isFinite(pt.y)
    ) {
      return { ok: false, phase, reason: "cursor_sample_invalid_coordinates", at: now() };
    }
    return { ok: true, point: { x: pt.x, y: pt.y, at: now(), phase } };
  }

  async function sampleLiveForegroundWindow() {
    // STRICT: NEVER fall back to cached controller.getStateSnapshot().foreground_window,
    // and project immediately to { pid } ONLY so no external window title/app/bundle/window_id enters harness state!
    const projectPidOnly = (fg) => {
      const pid = extractPositivePid(fg);
      return pid !== null ? { pid } : null;
    };
    // 1. Explicit foregroundWindowSampler (if configured)
    if (typeof foregroundWindowSampler === "function") {
      try {
        return projectPidOnly(await foregroundWindowSampler());
      } catch (_e) {
        /* fail closed */
      }
      return null;
    }
    // 2. Controller's internal real-time backend-only reader (macOS addon / Windows daemon live query, zero cache fallback)
    if (typeof controller?.readLiveForegroundWindowInternal === "function") {
      try {
        return projectPidOnly(await controller.readLiveForegroundWindowInternal());
      } catch (_e) {
        /* fail closed */
      }
      return null;
    }
    // 3. Fallback for mock hostController/backendOverride in tests without readLiveForegroundWindowInternal
    if (hasHostController) {
      if (typeof hostController.getForegroundWindow === "function") {
        try {
          return projectPidOnly(await hostController.getForegroundWindow());
        } catch (_e) {
          /* fail closed */
        }
      }
      return null;
    }
    const backend = controllerDeps?.backendOverride;
    if (typeof backend?.getForegroundWindow === "function") {
      try {
        return projectPidOnly(await backend.getForegroundWindow());
      } catch (_e) {
        /* fail closed */
      }
    }
    return null;
  }

  /**
   * Manually triggered single-scenario acceptance test:
   * 1. Visible settle countdown waiting for the manual click's physical cooldown to finish;
   *    ANY new user input, focus change, master disable/stop, close, or target disconnect cancels immediately (NEVER auto-retries).
   * 2. After settle, captures fresh real-time snapshot & verifies control-window foreground + own textbox focus + target pre-state.
   * 3. Dispatches ONCE via official controller.experimentalSetCheckboxState while continuously polling cursor displacement.
   * 4. Waits postDispatchBlurSettleMs for late async blur events, then evaluates ALL 6 evidence channels independently.
   *    Missing evidence in ANY channel is marked 'unverified' and CANNOT pass!
   */
  async function runStandardCheckboxCheck(callerOpts = {}) {
    if (disposed) {
      return {
        ok: false,
        verified: false,
        errorCode: "harness_disposed",
        error: "Offline acceptance harness has been disposed.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }
    if (activeRun) {
      return {
        ok: false,
        verified: false,
        errorCode: "acceptance_run_in_progress",
        error: "An offline checkbox acceptance run is already active.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    if (callerOpts && typeof callerOpts === "object") {
      for (const forbidden of FORBIDDEN_CALLER_OPTION_KEYS) {
        if (Object.prototype.hasOwnProperty.call(callerOpts, forbidden) && callerOpts[forbidden] !== undefined) {
          return {
            ok: false,
            verified: false,
            errorCode: "arbitrary_target_forbidden",
            error: `Caller-supplied '${forbidden}' is forbidden; offline acceptance harness only operates on its own fixed built-in checkbox.`,
            dispatched: false,
            side_effect_possible: false,
            retry_safe: true,
          };
        }
      }
    }

    const initialSnap = controller.getStateSnapshot();
    if (!initialSnap.enabled) {
      return {
        ok: false,
        verified: false,
        errorCode: "computer_use_not_enabled",
        error: "Computer Use master switch is OFF. Enable it manually before running the offline acceptance check.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    const target = boundTarget;
    if (!isTargetLive(target)) {
      return {
        ok: false,
        verified: false,
        errorCode: "controlled_target_unavailable",
        error: "No live verified controlled target window is bound; launch the built-in target first.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }
    if (
      selftestPipeDoubleMode ||
      target.targetKind === MACOS_TARGET_KINDS.HEADLESS_PIPE_TEST ||
      target.targetKind === WIN32_TARGET_KINDS.HEADLESS_PIPE_TEST
    ) {
      return {
        ok: false,
        verified: false,
        errorCode: "selftest_double_dispatch_forbidden",
        error: "Refusing to dispatch checkbox acceptance against a CLI headless_pipe_test selftest double.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
      };
    }

    // Focus probe MUST be configured and focused BEFORE countdown begins (fail-closed pre-dispatch)
    if (!focusProbe || typeof focusProbe.captureBefore !== "function" || typeof focusProbe.captureAfter !== "function") {
      return {
        ok: false,
        verified: false,
        scenario_id: FIXED_SCENARIO_ID,
        errorCode: "keyboard_focus_unverified",
        error: "Self-page keyboard focus probe is unavailable; keyboard focus is unverified and acceptance cannot pass.",
        dispatched: false,
        side_effect_possible: false,
        retry_safe: true,
        checks: {
          keyboard_focus: { status: "unverified", reason: "focus_probe_not_configured" },
        },
      };
    }

    const myRun = { cancelled: false, cancelCode: null, cancelReason: null };
    const pinnedSessionId = target.sessionId;
    activeRun = myRun;

    const makeCancelledPreResult = (code, error, extra = {}) => ({
      ok: false,
      verified: false,
      scenario_id: FIXED_SCENARIO_ID,
      errorCode: code,
      error,
      dispatched: false,
      side_effect_possible: false,
      retry_safe: true,
      ...extra,
    });

    try {
      // ---- Phase 1: Visible Settle Countdown (waits out manual-click cooldown; cancels on ANY new input/focus/stop/close/disconnect) ----
      const countdownStartMs = now();
      const targetSettleEndMs = countdownStartMs + Math.max(0, Math.round(Number(settleCountdownMs) || 0));
      const hardWaitDeadlineMs = countdownStartMs + Math.max(settleCountdownMs, Math.round(Number(maxCooldownWaitMs) || 3500));
      const baselineControlEpoch = Number(initialSnap.control_epoch) || 1;
      let prevCooldownRemaining = Number(initialSnap.cooldown_remaining_ms) || 0;

      // Synchronous invariant recheck used after EVERY async wait and in the exact same sync stack before dispatch
      const verifyPreDispatchInvariants = ({ postCountdown = false, preRead = null } = {}) => {
        if (disposed) {
          return { ok: false, result: makeCancelledPreResult("cancelled_by_close", "Acceptance harness closed before dispatch.") };
        }
        if (myRun.cancelled) {
          return {
            ok: false,
            result: makeCancelledPreResult(myRun.cancelCode || "cancelled", myRun.cancelReason || "Acceptance run cancelled before dispatch."),
          };
        }
        if (!isTargetLive(target) || boundTarget !== target || target.sessionId !== pinnedSessionId) {
          return {
            ok: false,
            result: makeCancelledPreResult("cancelled_by_target_disconnect", "Controlled target exited, disconnected, or session changed before dispatch."),
          };
        }
        const curSnap = controller.getStateSnapshot();
        if (!curSnap || curSnap.enabled !== true) {
          return {
            ok: false,
            result: makeCancelledPreResult("cancelled_by_stop", "Computer Use master switch turned OFF before dispatch."),
          };
        }
        const curEpoch = Number(curSnap.control_epoch) || 1;
        const curCooldown = Number(curSnap.cooldown_remaining_ms) || 0;
        if (curEpoch > baselineControlEpoch) {
          return {
            ok: false,
            result: makeCancelledPreResult("cancelled_by_new_user_input", "New physical user input detected before dispatch; cancelled cleanly without auto-retry."),
          };
        }
        if (postCountdown && curCooldown > 0) {
          return {
            ok: false,
            result: makeCancelledPreResult("cancelled_by_new_user_input", "Physical input cooldown became active again before dispatch; cancelled cleanly without auto-retry."),
          };
        }
        if (preRead !== null) {
          if (!preRead || preRead.ok !== true) {
            return {
              ok: false,
              result: makeCancelledPreResult(preRead?.errorCode || "controlled_target_unavailable", preRead?.error || "Pre-read failed."),
            };
          }
          if (preRead.disabled === true) {
            return {
              ok: false,
              result: makeCancelledPreResult("control_disabled", "Controlled target checkbox is disabled before dispatch."),
            };
          }
          if (preRead.disabled !== false) {
            return {
              ok: false,
              result: makeCancelledPreResult("controlled_target_verification_failed", "Controlled target checkbox pre-read did not confirm disabled === false."),
            };
          }
          if (preRead.checked !== false) {
            return {
              ok: false,
              result: makeCancelledPreResult(
                "checkbox_state_mismatch",
                `Controlled target checkbox pre-state is ${preRead.checked} (expected false).`,
                { actual_checked: preRead.checked },
              ),
            };
          }
          if (preRead.actionCount !== 0) {
            return {
              ok: false,
              result: makeCancelledPreResult(
                "checkbox_initial_action_count_mismatch",
                `Controlled target checkbox initial actionCount is ${preRead.actionCount} (strictly required 0).`,
                { actual_action_count: preRead.actionCount },
              ),
            };
          }
        }
        return { ok: true, snap: curSnap, curCooldown };
      };

      const initialFocus = await focusProbe.captureBefore();
      {
        const inv = verifyPreDispatchInvariants();
        if (!inv.ok) return inv.result;
      }
      if (
        !initialFocus ||
        initialFocus.observed !== true ||
        initialFocus.windowHasFocus !== true ||
        initialFocus.inputFocused !== true ||
        !isValidSelectionRange(initialFocus.selectionStart, initialFocus.selectionEnd)
      ) {
        return makeCancelledPreResult(
          "keyboard_focus_unverified",
          "User must manually focus the built-in non-sensitive probe textbox before starting the countdown.",
          { checks: { keyboard_focus: { status: "unverified", reason: "probe_input_not_focused_before_run", before: initialFocus } } },
        );
      }

      let countdownTicks = 0;
      while (true) {
        const invLoop = verifyPreDispatchInvariants();
        if (!invLoop.ok) return invLoop.result;

        // Detect cooldown rebound (new physical input) during countdown
        const curCooldown = invLoop.curCooldown;
        if (curCooldown > prevCooldownRemaining + 50) {
          return makeCancelledPreResult(
            "cancelled_by_new_user_input",
            "New physical user input detected during settle countdown; cancelled cleanly without auto-retry.",
          );
        }
        prevCooldownRemaining = curCooldown;

        // Detect focus change or invalid focus evidence during countdown (never coerce missing counters to 0)
        const liveFocus = typeof focusProbe.getLiveState === "function"
          ? await focusProbe.getLiveState()
          : await focusProbe.captureAfter();
        const invAfterLiveFocus = verifyPreDispatchInvariants();
        if (!invAfterLiveFocus.ok) return invAfterLiveFocus.result;
        if (
          !liveFocus ||
          liveFocus.observed !== true ||
          typeof liveFocus.windowHasFocus !== "boolean" ||
          typeof liveFocus.inputFocused !== "boolean" ||
          !isNonNegativeStrictInt(liveFocus.windowBlurCount) ||
          !isNonNegativeStrictInt(liveFocus.inputBlurCount) ||
          !isNonNegativeStrictInt(liveFocus.documentVisibilityChanges) ||
          !isValidSelectionRange(liveFocus.selectionStart, liveFocus.selectionEnd)
        ) {
          return makeCancelledPreResult(
            "keyboard_focus_unverified",
            "Focus probe returned missing or invalid evidence during settle countdown; cancelled without auto-retry.",
            { checks: { keyboard_focus: { status: "unverified", reason: "invalid_or_missing_focus_evidence", live: liveFocus } } },
          );
        }
        if (
          liveFocus.windowHasFocus !== true ||
          liveFocus.inputFocused !== true ||
          liveFocus.windowBlurCount > 0 ||
          liveFocus.inputBlurCount > 0 ||
          liveFocus.documentVisibilityChanges > 0
        ) {
          return makeCancelledPreResult(
            "cancelled_by_focus_change",
            "Control window or probe textbox lost focus during settle countdown; cancelled without auto-retry.",
          );
        }

        const curNow = now();
        const remainingSettleMs = Math.max(0, targetSettleEndMs - curNow);
        const remainingMs = Math.max(remainingSettleMs, curCooldown);
        countdownTicks += 1;
        try {
          onCountdownTick?.({
            phase: remainingMs > 0 ? "cooling_down" : "ready",
            tick: countdownTicks,
            remainingMs,
            cooldownRemainingMs: curCooldown,
          });
        } catch (_e) {
          /* ignore */
        }

        if (remainingSettleMs === 0 && curCooldown === 0) {
          break;
        }
        if (curNow >= hardWaitDeadlineMs) {
          return makeCancelledPreResult(
            "cooldown_wait_timeout",
            `Physical input cooldown did not clear within ${maxCooldownWaitMs}ms; cancelled without auto-retry.`,
          );
        }
        await sleepImpl(Math.max(1, countdownPollIntervalMs));
      }

      // ---- Phase 2: Fresh Real-Time Snapshot AFTER Countdown ----
      {
        const inv = verifyPreDispatchInvariants({ postCountdown: true });
        if (!inv.ok) return inv.result;
      }

      // Fresh real-time foreground window check: MUST belong to the real control-window process!
      const liveFgBefore = await sampleLiveForegroundWindow();
      {
        const inv = verifyPreDispatchInvariants({ postCountdown: true });
        if (!inv.ok) return inv.result;
      }
      const fgPidBefore = Number(liveFgBefore?.pid);
      if (!Number.isInteger(fgPidBefore) || fgPidBefore <= 0) {
        return makeCancelledPreResult(
          "foreground_window_unavailable",
          "Cannot determine live foreground window PID after settle countdown.",
          { checks: { control_foreground: { status: "unverified", reason: "live_foreground_pid_unavailable" } } },
        );
      }
      if (Number.isInteger(controlProcessPid) && controlProcessPid > 0 && fgPidBefore !== controlProcessPid) {
        return makeCancelledPreResult(
          "control_window_not_foreground",
          `Control process (PID ${controlProcessPid}) is not foreground (actual PID ${fgPidBefore}); refusing dispatch.`,
          { checks: { control_foreground: { status: "failed", expected_control_pid: controlProcessPid, actual_pid: fgPidBefore } } },
        );
      }

      // Fresh focus baseline immediately before dispatch (resets blur counters right before dispatch)
      const focusBefore = await focusProbe.captureBefore();
      {
        const inv = verifyPreDispatchInvariants({ postCountdown: true });
        if (!inv.ok) return inv.result;
      }
      if (
        !focusBefore ||
        focusBefore.observed !== true ||
        focusBefore.windowHasFocus !== true ||
        focusBefore.inputFocused !== true ||
        !isValidSelectionRange(focusBefore.selectionStart, focusBefore.selectionEnd)
      ) {
        return makeCancelledPreResult(
          "cancelled_by_focus_change",
          "Probe textbox was no longer focused immediately before dispatch.",
        );
      }

      // Target ground-truth pre-read (strict checked===false, disabled===false, actionCount===0)
      const preRead = await readControlledTargetState(target);
      {
        const inv = verifyPreDispatchInvariants({ postCountdown: true, preRead });
        if (!inv.ok) return inv.result;
      }

      // Prepare HUD visibility observation BEFORE dispatch:
      // - If explicit hudObserver is supplied: await hudObserver.resetRun() (sync throw / async reject / missing = failure).
      // - Otherwise, if controller exposes read-only monotonic getHudObservationInternal(): capture pure read-only baseline seqs!
      const useControllerHudObservation =
        !hudObserver && typeof controller?.getHudObservationInternal === "function";
      let hudBaselineObs = null;
      let hudResetSucceeded = false;
      let hudResetReason = null;
      let hudResetError = null;
      if (useControllerHudObservation) {
        try {
          const baseObs = controller.getHudObservationInternal();
          if (
            baseObs &&
            baseObs.observed === true &&
            Number.isInteger(baseObs.actual_shown_seq) &&
            Number.isInteger(baseObs.label_delivered_seq)
          ) {
            hudBaselineObs = baseObs;
            hudResetSucceeded = true;
          } else {
            hudResetReason = "real_hud_visibility_observer_unavailable";
          }
        } catch (_err) {
          hudResetReason = "real_hud_visibility_observer_unavailable";
        }
      } else if (!hudObserver || typeof hudObserver.getVisibilitySnapshot !== "function") {
        hudResetReason = "real_hud_visibility_observer_unavailable";
      } else if (typeof hudObserver.resetRun !== "function") {
        hudResetReason = "hud_reset_unavailable";
      } else {
        try {
          const resetRes = await hudObserver.resetRun();
          if (resetRes === false || (resetRes && typeof resetRes === "object" && resetRes.ok === false)) {
            hudResetReason = "hud_reset_failed";
          } else {
            hudResetSucceeded = true;
          }
        } catch (_err) {
          hudResetReason = "hud_reset_failed";
        }
      }

      // FINAL SAME-SYNC-STACK RECHECK immediately before cursor pre-sample & controller.experimentalSetCheckboxState (ZERO awaits between here and dispatch!)
      const finalPreCheck = verifyPreDispatchInvariants({ postCountdown: true, preRead });
      if (!finalPreCheck.ok) {
        return finalPreCheck.result;
      }
      const freshSnap = finalPreCheck.snap;

      // ---- Phase 3: Phased Continuous Multi-Point Cursor Polling (pre / in_dispatch / post) ----
      const cursorSamples = [];
      const cursorPhases = { pre: [], in_dispatch: [], post: [] };
      const cursorSampleErrors = [];
      const recordCursorSample = (phase) => {
        if (typeof cursorSampler !== "function") return;
        const sample = sampleCursorPoint(phase);
        if (sample.ok) {
          cursorSamples.push(sample.point);
          cursorPhases[phase].push(sample.point);
        } else {
          cursorSampleErrors.push(sample);
        }
      };
      recordCursorSample("pre"); // pre-dispatch baseline sample

      let currentSamplingPhase = "in_dispatch";
      let pollingActive = true;
      let cursorTimer = null;
      if (typeof cursorSampler === "function") {
        cursorTimer = setInterval(() => {
          if (pollingActive) recordCursorSample(currentSamplingPhase);
        }, Math.max(5, cursorPollIntervalMs));
        cursorTimer.unref?.();
      }

      const pinnedTarget = {
        pid: target.pid,
        window_title: target.identity.windowTitle,
        ...(target.identity.windowIdentifier ? { window_identifier: target.identity.windowIdentifier } : {}),
        element_identifier: target.identity.elementIdentifier,
        element_title: target.identity.elementTitle,
        ...(platform === "win32" && target.windowNativeHandle > 0
          ? { window_native_handle: target.windowNativeHandle }
          : {}),
      };

      let controllerResult;
      try {
        // Strictly capture in_dispatch samples ONLY while experimentalSetCheckboxState promise is unsettled
        currentSamplingPhase = "in_dispatch";
        const dispatchPromise = controller.experimentalSetCheckboxState({
          target: pinnedTarget,
          expected_checked: false,
          target_checked: true,
          expected_frame_generation: freshSnap.frame_generation,
          expected_foreground_pid: fgPidBefore,
          timeout_ms: Number.isFinite(Number(callerOpts?.timeout_ms)) ? Number(callerOpts.timeout_ms) : 1500,
        });
        try {
          controllerResult = await dispatchPromise;
        } finally {
          currentSamplingPhase = "post";
        }
        recordCursorSample("post"); // immediate post-dispatch sample
        // Wait postDispatchBlurSettleMs so delayed async OS/Chromium blur events are captured before reading focusAfter!
        if (postDispatchBlurSettleMs > 0) {
          await sleepImpl(postDispatchBlurSettleMs);
        }
        recordCursorSample("post"); // post-settle sample
      } finally {
        pollingActive = false;
        if (cursorTimer) clearInterval(cursorTimer);
      }

      // ---- Phase 4: Evaluate ALL Independent Evidence Channels (missing evidence => 'unverified', NEVER false pass!) ----

      // Channel 1: Real control-window process foreground check
      const liveFgAfter = await sampleLiveForegroundWindow();
      const fgPidAfter = Number(liveFgAfter?.pid);
      let controlForegroundCheck;
      if (!Number.isInteger(fgPidAfter) || fgPidAfter <= 0 || controllerResult?.foreground_changed === null || controllerResult?.foreground_changed === undefined) {
        controlForegroundCheck = {
          status: "unverified",
          reason: "post_dispatch_foreground_pid_unavailable",
          expected_control_pid: controlProcessPid,
          before_pid: fgPidBefore,
          after_pid: Number.isInteger(fgPidAfter) && fgPidAfter > 0 ? fgPidAfter : null,
        };
      } else if (fgPidAfter === controlProcessPid && controllerResult.foreground_changed === false) {
        controlForegroundCheck = {
          status: "passed",
          expected_control_pid: controlProcessPid,
          before_pid: fgPidBefore,
          after_pid: fgPidAfter,
          foreground_changed: false,
        };
      } else {
        controlForegroundCheck = {
          status: "failed",
          expected_control_pid: controlProcessPid,
          before_pid: fgPidBefore,
          after_pid: fgPidAfter,
          foreground_changed: true,
        };
      }

      // Channel 2: Own textbox keyboard focus + selection + delayed blur check (strict non-negative integers; never coerce missing to 0)
      let focusAfter = null;
      try {
        focusAfter = await focusProbe.captureAfter();
      } catch (_e) {
        focusAfter = null;
      }
      let keyboardFocusCheck;
      if (
        !focusAfter ||
        focusAfter.observed !== true ||
        typeof focusAfter.windowHasFocus !== "boolean" ||
        typeof focusAfter.inputFocused !== "boolean" ||
        !isNonNegativeStrictInt(focusAfter.windowBlurCount) ||
        !isNonNegativeStrictInt(focusAfter.inputBlurCount) ||
        !isNonNegativeStrictInt(focusAfter.documentVisibilityChanges) ||
        !isValidSelectionRange(focusAfter.selectionStart, focusAfter.selectionEnd)
      ) {
        keyboardFocusCheck = {
          status: "unverified",
          reason: !focusAfter ? "post_dispatch_focus_probe_unavailable" : "invalid_or_missing_focus_evidence",
          blur_settle_ms: postDispatchBlurSettleMs,
          before: focusBefore,
          after: focusAfter,
        };
      } else {
        const selectionPreserved =
          focusAfter.selectionStart === focusBefore.selectionStart &&
          focusAfter.selectionEnd === focusBefore.selectionEnd;
        const visibilityUnchanged = focusAfter.documentVisibilityChanges === 0;
        const preserved = Boolean(
          focusAfter.windowHasFocus === true &&
          focusAfter.inputFocused === true &&
          focusAfter.windowBlurCount === 0 &&
          focusAfter.inputBlurCount === 0 &&
          visibilityUnchanged &&
          selectionPreserved,
        );
        keyboardFocusCheck = {
          status: preserved ? "passed" : "failed",
          blur_settle_ms: postDispatchBlurSettleMs,
          selection_preserved: selectionPreserved,
          visibility_unchanged: visibilityUnchanged,
          window_blur_count: focusAfter.windowBlurCount,
          input_blur_count: focusAfter.inputBlurCount,
          document_visibility_changes: focusAfter.documentVisibilityChanges,
          before: focusBefore,
          after: focusAfter,
        };
      }

      // Channel 3: Single checkbox state change + target ground-truth readback
      const postRead = isTargetLive(target) ? await readControlledTargetState(target) : { ok: false, errorCode: "controlled_target_exited" };
      const preActionCount = preRead.actionCount;
      const postActionCount = postRead.ok ? postRead.actionCount : null;
      const actionDelta = (Number.isInteger(preActionCount) && Number.isInteger(postActionCount))
        ? (postActionCount - preActionCount)
        : null;
      let checkboxStateCheck;
      if (!postRead.ok || typeof postRead.checked !== "boolean" || actionDelta === null) {
        checkboxStateCheck = {
          status: "unverified",
          reason: !postRead.ok ? (postRead.errorCode || "target_post_read_failed") : "missing_action_count_or_checked_evidence",
          before_checked: preRead.checked,
          after_checked: postRead.ok ? postRead.checked : null,
          action_count_delta: actionDelta,
        };
      } else if (
        controllerResult?.ok === true &&
        controllerResult?.dispatched === true &&
        controllerResult?.actual_checked === true &&
        postRead.checked === true &&
        actionDelta === 1
      ) {
        checkboxStateCheck = {
          status: "passed",
          before_checked: false,
          after_checked: true,
          action_count_delta: 1,
        };
      } else {
        checkboxStateCheck = {
          status: "failed",
          before_checked: preRead.checked,
          after_checked: postRead.checked,
          action_count_delta: actionDelta,
          controller_ok: Boolean(controllerResult?.ok),
        };
      }

      // Channel 4: REAL HUD visibility signal (resetRun / monotonic baseline MUST isolate prior runs; strict label match; memory last_activity CANNOT substitute!)
      const postSnap = controller.getStateSnapshot();
      const lastActivityPresent = Boolean(postSnap.last_activity && postSnap.last_activity.command === "experimental_set_checkbox");
      let hudVisibilityCheck;
      if (useControllerHudObservation) {
        let hudAfterObs = null;
        try {
          hudAfterObs = controller.getHudObservationInternal();
        } catch (_e) {
          hudAfterObs = null;
        }
        const expectedHudLabel = describeActionForHud("experimental_set_checkbox", {
          target: pinnedTarget,
          target_checked: true,
        });
        if (!hudResetSucceeded || !hudBaselineObs || !hudAfterObs || hudAfterObs.observed !== true) {
          hudVisibilityCheck = {
            status: "unverified",
            reason: hudResetReason || "real_hud_visibility_observer_unavailable",
            observation_source: "controller_internal_monotonic_baseline",
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (hudAfterObs.has_browser_window !== true) {
          hudVisibilityCheck = {
            status: "unverified",
            reason: "real_hud_window_unavailable",
            observation_source: "controller_internal_monotonic_baseline",
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (typeof hudAfterObs.window_alive !== "boolean" || typeof hudAfterObs.window_visible !== "boolean") {
          hudVisibilityCheck = {
            status: "unverified",
            reason: "hud_window_visibility_signal_unavailable",
            observation_source: "controller_internal_monotonic_baseline",
            window_alive: hudAfterObs.window_alive,
            window_visible: hudAfterObs.window_visible,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (
          hudAfterObs.window_alive !== true ||
          hudAfterObs.window_visible !== true ||
          hudAfterObs.actual_shown_seq <= hudBaselineObs.actual_shown_seq
        ) {
          hudVisibilityCheck = {
            status: "failed",
            observation_source: "controller_internal_monotonic_baseline",
            window_alive: hudAfterObs.window_alive,
            window_visible: hudAfterObs.window_visible,
            shown_during_run: hudAfterObs.actual_shown_seq > hudBaselineObs.actual_shown_seq,
            shown_seq_before: hudBaselineObs.actual_shown_seq,
            shown_seq_after: hudAfterObs.actual_shown_seq,
            label_matched: false,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (hudAfterObs.content_loaded !== true) {
          hudVisibilityCheck = {
            status: "unverified",
            reason: "hud_content_not_loaded_unverified",
            observation_source: "controller_internal_monotonic_baseline",
            window_alive: true,
            window_visible: true,
            content_loaded: false,
            shown_during_run: true,
            shown_seq_before: hudBaselineObs.actual_shown_seq,
            shown_seq_after: hudAfterObs.actual_shown_seq,
            label_seq_before: hudBaselineObs.label_delivered_seq,
            label_seq_after: hudAfterObs.label_delivered_seq,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (
          hudAfterObs.label_delivered_seq <= hudBaselineObs.label_delivered_seq ||
          hudAfterObs.delivered_command !== "experimental_set_checkbox" ||
          hudAfterObs.delivered_label !== expectedHudLabel
        ) {
          hudVisibilityCheck = {
            status: "failed",
            observation_source: "controller_internal_monotonic_baseline",
            window_alive: true,
            window_visible: true,
            content_loaded: true,
            shown_during_run: true,
            label_matched: false,
            expected_label: expectedHudLabel,
            delivered_label: hudAfterObs.delivered_label,
            delivered_command: hudAfterObs.delivered_command,
            label_seq_before: hudBaselineObs.label_delivered_seq,
            label_seq_after: hudAfterObs.label_delivered_seq,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else {
          hudVisibilityCheck = {
            status: "passed",
            observation_source: "controller_internal_monotonic_baseline",
            window_alive: true,
            window_visible: true,
            content_loaded: true,
            shown_during_run: true,
            label_matched: true,
            shown_seq_before: hudBaselineObs.actual_shown_seq,
            shown_seq_after: hudAfterObs.actual_shown_seq,
            label_seq_before: hudBaselineObs.label_delivered_seq,
            label_seq_after: hudAfterObs.label_delivered_seq,
            delivered_label: hudAfterObs.delivered_label,
            renderer_paint_ack_available: Boolean(hudAfterObs.renderer_paint_ack_available),
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        }
      } else if (!hudResetSucceeded) {
        hudVisibilityCheck = {
          status: "unverified",
          reason: hudResetReason || "hud_reset_failed",
          reset_succeeded: false,
          ...(hudResetError ? { error: hudResetError } : {}),
          last_activity_present_diagnostic_only: lastActivityPresent,
        };
      } else {
        let hudSnap = null;
        try {
          hudSnap = await hudObserver.getVisibilitySnapshot();
        } catch (_e) {
          hudSnap = null;
        }
        if (!hudSnap || hudSnap.observed !== true || typeof hudSnap.shownDuringRun !== "boolean" || typeof hudSnap.windowVisible !== "boolean") {
          hudVisibilityCheck = {
            status: "unverified",
            reason: "real_hud_visibility_observer_unavailable",
            reset_succeeded: true,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (typeof hudSnap.labelMatched !== "boolean") {
          hudVisibilityCheck = {
            status: "unverified",
            reason: "hud_label_matched_unverified",
            reset_succeeded: true,
            shown_during_run: hudSnap.shownDuringRun,
            window_visible: hudSnap.windowVisible,
            label_matched: null,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else if (hudSnap.shownDuringRun === true && hudSnap.windowVisible === true && hudSnap.labelMatched === true) {
          hudVisibilityCheck = {
            status: "passed",
            reset_succeeded: true,
            shown_during_run: true,
            window_visible: true,
            label_matched: true,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        } else {
          hudVisibilityCheck = {
            status: "failed",
            reset_succeeded: true,
            shown_during_run: hudSnap.shownDuringRun,
            window_visible: hudSnap.windowVisible,
            label_matched: hudSnap.labelMatched,
            last_activity_present_diagnostic_only: lastActivityPresent,
          };
        }
      }

      // Channel 5: Phased continuous multi-point cursor max displacement + native v1 8-key pointerObservation.
      // Hard gates:
      // 1) Keep ALL phased sampling requirements (pre / in_dispatch / post, zero errors/gaps); native summary NEVER
      //    substitutes for missing in_dispatch or broken polling samples, and ZERO artificial delays are added.
      // 2) Strict v1 8-key native validation; ONLY valid+complete with all 4 counters/displacement === 0 merges with
      //    polling pass into verdict="no_motion_observed".
      // 3) Any non-zero native external mouse event / own echo / epoch delta / net displacement FAILS even if polling
      //    max_displacement_px===0 and netCursorDisplacement===0 (catches inter-poll micro-movement & snap-back).
      // 4) Missing/malformed/invalid native observation is unverified and NEVER downgrades an explicit polling failure.
      // 5) ZERO raw cursor coordinates and ZERO unfiltered fields are returned.
      const phaseCounts = {
        pre: cursorPhases.pre.length,
        in_dispatch: cursorPhases.in_dispatch.length,
        post: cursorPhases.post.length,
      };
      let maxDisp = 0;
      let endDisp = 0;
      let maxSampleGapMs = 0;
      if (cursorSamples.length >= 2) {
        const base = cursorSamples[0];
        for (let i = 1; i < cursorSamples.length; i += 1) {
          const d = Math.hypot(cursorSamples[i].x - base.x, cursorSamples[i].y - base.y);
          if (d > maxDisp) maxDisp = d;
          const gap = cursorSamples[i].at - cursorSamples[i - 1].at;
          if (Number.isFinite(gap) && gap > maxSampleGapMs) maxSampleGapMs = gap;
        }
        const last = cursorSamples[cursorSamples.length - 1];
        endDisp = Math.hypot(last.x - base.x, last.y - base.y);
      }

      let pollingCheck;
      if (typeof cursorSampler !== "function") {
        pollingCheck = {
          status: "unverified",
          reason: "cursor_sampler_not_configured",
          sample_count: 0,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (cursorSamples.length >= 2 && maxDisp > maxAllowedCursorDeltaPx) {
        pollingCheck = {
          status: "failed",
          reason: "polling_cursor_displacement_exceeded",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: cursorSampleErrors.length,
          poll_interval_ms: cursorPollIntervalMs,
          end_displacement_px: Number(endDisp.toFixed(3)),
          max_displacement_px: Number(maxDisp.toFixed(3)),
          max_allowed_px: maxAllowedCursorDeltaPx,
          max_sample_gap_ms: maxSampleGapMs,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (cursorSampleErrors.length > 0) {
        pollingCheck = {
          status: "unverified",
          reason: "cursor_sampler_error_or_invalid_sample",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: cursorSampleErrors.length,
          sample_errors: cursorSampleErrors.slice(0, 5),
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (phaseCounts.pre < 1) {
        pollingCheck = {
          status: "unverified",
          reason: "missing_pre_dispatch_cursor_sample",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (phaseCounts.in_dispatch < 1) {
        pollingCheck = {
          status: "unverified",
          reason: "missing_in_dispatch_cursor_sample",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (phaseCounts.post < 1) {
        pollingCheck = {
          status: "unverified",
          reason: "missing_post_dispatch_cursor_sample",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else if (maxSampleGapMs > maxCursorSampleGapMs) {
        pollingCheck = {
          status: "unverified",
          reason: "cursor_sampling_gap_detected",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          max_sample_gap_ms: maxSampleGapMs,
          max_allowed_sample_gap_ms: maxCursorSampleGapMs,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      } else {
        pollingCheck = {
          status: "passed",
          sample_count: cursorSamples.length,
          phase_counts: phaseCounts,
          sample_error_count: 0,
          poll_interval_ms: cursorPollIntervalMs,
          end_displacement_px: Number(endDisp.toFixed(3)),
          max_displacement_px: Number(maxDisp.toFixed(3)),
          max_allowed_px: maxAllowedCursorDeltaPx,
          max_sample_gap_ms: maxSampleGapMs,
          sampling_limitation: "discrete_polling_cannot_prove_sub_interval_zero_movement",
        };
      }

      const nativePointerEval = evaluateNativePointerObservation(controllerResult?.pointerObservation);
      let cursorDisplacementCheck;
      if (pollingCheck.status === "failed") {
        // Explicit polling failure MUST NEVER be overridden or downgraded by native summary (zero/missing/invalid)
        cursorDisplacementCheck = {
          ...pollingCheck,
          status: "failed",
          polling_status: "failed",
          native_pointer_observation: nativePointerEval.summary,
        };
      } else if (pollingCheck.status === "passed") {
        if (nativePointerEval.status === "passed") {
          cursorDisplacementCheck = {
            ...pollingCheck,
            status: "passed",
            verdict: "no_motion_observed",
            polling_status: "passed",
            native_pointer_observation: nativePointerEval.summary,
          };
        } else if (nativePointerEval.status === "failed") {
          cursorDisplacementCheck = {
            ...pollingCheck,
            status: "failed",
            reason: "native_pointer_motion_detected",
            detected_signals: nativePointerEval.detectedSignals,
            polling_status: "passed",
            native_pointer_observation: nativePointerEval.summary,
          };
        } else {
          cursorDisplacementCheck = {
            ...pollingCheck,
            status: "unverified",
            reason: nativePointerEval.reason,
            polling_status: "passed",
            native_pointer_observation: nativePointerEval.summary,
          };
        }
      } else {
        // pollingCheck.status === "unverified":
        // - If native explicitly proved motion, mark FAILED (never pass or hide proven motion).
        // - Otherwise keep UNVERIFIED with the original polling failure reason (native zero NEVER substitutes for missing samples).
        if (nativePointerEval.status === "failed") {
          cursorDisplacementCheck = {
            ...pollingCheck,
            status: "failed",
            reason: "native_pointer_motion_detected",
            detected_signals: nativePointerEval.detectedSignals,
            polling_status: "unverified",
            polling_reason: pollingCheck.reason,
            native_pointer_observation: nativePointerEval.summary,
          };
        } else {
          cursorDisplacementCheck = {
            ...pollingCheck,
            status: "unverified",
            polling_status: "unverified",
            native_pointer_observation: nativePointerEval.summary,
          };
        }
      }

      // Channel 6: Target non-activation check (mandatory; ALL three activation booleans MUST explicitly be false)
      let targetNonActivationCheck;
      if (
        postRead.ok &&
        typeof postRead.selfBecameFrontmost === "boolean" &&
        typeof postRead.selfBecameActive === "boolean" &&
        typeof postRead.anyWindowBecameKeyOrMain === "boolean"
      ) {
        const stayedPassive =
          postRead.selfBecameFrontmost === false &&
          postRead.selfBecameActive === false &&
          postRead.anyWindowBecameKeyOrMain === false;
        targetNonActivationCheck = {
          status: stayedPassive ? "passed" : "failed",
          self_became_frontmost: postRead.selfBecameFrontmost,
          self_became_active: postRead.selfBecameActive,
          any_window_became_key_or_main: postRead.anyWindowBecameKeyOrMain,
        };
      } else {
        targetNonActivationCheck = {
          status: "unverified",
          reason: !postRead.ok ? (postRead.errorCode || "target_post_read_failed") : "target_non_activation_telemetry_unavailable",
        };
      }

      const checks = {
        control_foreground: controlForegroundCheck,
        keyboard_focus: keyboardFocusCheck,
        checkbox_state: checkboxStateCheck,
        hud_visibility: hudVisibilityCheck,
        cursor_displacement: cursorDisplacementCheck,
        target_non_activation: targetNonActivationCheck,
      };

      const requiredCheckNames = [
        "control_foreground",
        "keyboard_focus",
        "checkbox_state",
        "hud_visibility",
        "cursor_displacement",
        "target_non_activation",
      ];
      const allRequiredPassed = requiredCheckNames.every((k) => checks[k].status === "passed");
      const verified = Boolean(controllerResult?.ok === true && allRequiredPassed);

      let failCode = null;
      let failMsg = null;
      if (!verified) {
        if (controllerResult?.ok === false) {
          failCode = controllerResult.errorCode || "acceptance_failed";
          failMsg = formatSafeAcceptanceError(failCode);
        } else if (cursorDisplacementCheck.status === "failed") {
          failCode = "cursor_moved_during_dispatch";
          failMsg = cursorDisplacementCheck.reason === "native_pointer_motion_detected"
            ? `Native pointer observation detected motion during dispatch (signals=${(cursorDisplacementCheck.detected_signals || []).join(",")}, net_cursor_displacement=${cursorDisplacementCheck.native_pointer_observation?.net_cursor_displacement}).`
            : `Pointer moved during dispatch (max_displacement_px=${cursorDisplacementCheck.max_displacement_px}, end_displacement_px=${cursorDisplacementCheck.end_displacement_px}).`;
        } else if (keyboardFocusCheck.status === "failed") {
          failCode = "keyboard_focus_lost";
          failMsg = "Self-built foreground probe textbox lost focus/selection or saw blur during/after dispatch.";
        } else if (controlForegroundCheck.status === "failed") {
          failCode = "foreground_window_changed";
          failMsg = "Control window process did not remain foreground during dispatch.";
        } else if (hudVisibilityCheck.status === "failed") {
          failCode = "hud_not_visible";
          failMsg = "Real HUD window visibility was not confirmed during dispatch.";
        } else if (checkboxStateCheck.status === "failed") {
          failCode = "checkbox_single_transition_failed";
          failMsg = `Target checkbox did not perform a single false->true transition (after=${checkboxStateCheck.after_checked}, delta=${checkboxStateCheck.action_count_delta}).`;
        } else if (targetNonActivationCheck.status === "failed") {
          failCode = "target_window_activated";
          failMsg = "Target non-activating window became frontmost/active/key during dispatch.";
        } else {
          const unverifiedChannels = requiredCheckNames.filter((k) => checks[k].status === "unverified");
          failCode = "acceptance_evidence_unverified";
          failMsg = `Acceptance cannot pass because evidence is unverified for: ${unverifiedChannels.join(", ")}.`;
        }
      }

      return {
        ok: verified,
        verified,
        scenario_id: FIXED_SCENARIO_ID,
        countdown_ticks: countdownTicks,
        controller_result: sanitizeControllerResultForOutput(controllerResult, nativePointerEval),
        checks,
        dispatched: Boolean(controllerResult?.dispatched),
        side_effect_possible: Boolean(controllerResult?.side_effect_possible),
        retry_safe: Boolean(controllerResult?.retry_safe),
        foreground_changed: controllerResult?.foreground_changed ?? null,
        ...(verified ? {} : { errorCode: failCode, error: failMsg }),
      };
    } finally {
      if (activeRun === myRun) {
        activeRun = null;
      }
    }
  }

  async function dispose() {
    if (disposed) return { ok: true };
    disposed = true;
    cancelActiveRun("cancelled_by_close", "Offline acceptance harness disposed.");
    const stopRes = await stopControlledTarget("harness_dispose");
    // STRICT: NEVER destroy an injected hostController! Only destroy our own isolated headless controller.
    if (!hasHostController) {
      try {
        controller.destroy();
      } catch (_e) {
        /* ignore */
      }
    }
    if (isolatedUserDataDir) {
      cleanupDirBestEffort(isolatedUserDataDir);
    }
    return { ok: true, target_stop: stopRes, host_controller_preserved: hasHostController };
  }

  return {
    mode: gate.mode,
    protocolVersion: PROTOCOL_VERSION,
    hasHostController,
    scenarioId: FIXED_SCENARIO_ID,
    nativeSpec,
    controller,
    getStatus,
    setMasterEnabled,
    emergencyStop,
    launchControlledTarget,
    stopControlledTarget,
    runStandardCheckboxCheck,
    dispose,
  };
}

module.exports = {
  ACCEPTANCE_ENV_FLAG,
  PROTOCOL_VERSION,
  MAX_NDJSON_LINE_BYTES,
  ENV_KEYS,
  MACOS_TARGET_KINDS,
  WIN32_TARGET_KINDS,
  FIXED_SCENARIO_ID,
  FORBIDDEN_CLI_FLAGS,
  NATIVE_TARGET_SPECS,
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  isUntrustedTmpPath,
  isRawElectronExecutable,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
  assertAcceptanceRuntimeAllowed,
  evaluateNativePointerObservation,
  createOfflineCheckboxAcceptanceHarness,
};
