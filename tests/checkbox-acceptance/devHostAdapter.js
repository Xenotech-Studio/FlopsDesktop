"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  ACCEPTANCE_ENV_FLAG,
  FIXED_SCENARIO_ID,
  NATIVE_TARGET_SPECS,
  isUntrustedTmpPath,
  isRawElectronExecutable,
  assertAcceptanceRuntimeAllowed,
  createOfflineCheckboxAcceptanceHarness,
} = require("./harnessCore");
const {
  CONTROL_PAGE_HTML_PATH,
  CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_CONTROL_PAGE_URL,
  CONTROL_WINDOW_WEB_PREFERENCES,
  isTrustedControlWindowFactory,
  verifyRealWebPreferencesIfAvailable,
  createElectronControlWindowFactory,
} = require("./electronControlWindowFactory");
const {
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
} = require("./macosDevHostIdentity");

// ============================================================================
// Headlessly-Testable Dev Host Adapter Layer for Offline Checkbox Acceptance
// - Library module ONLY (NOT a standalone launchable Electron probe / CLI).
// - Trusts ONLY host-process-verified context + injected official ComputerUseController
//   + a trusted Electron 45 window factory created by electronControlWindowFactory.js
//   (NEVER accepts arbitrary factories self-claiming security or renderer/env self-claims).
// - ZERO main-world action bridge, ZERO executeJavaScript, ZERO global ipcMain,
//   ZERO external HTTP/IPC, ZERO auto-enable/auto-launch/auto-run.
// - Preserves ALL 6 acceptance gates and ALL existing identity/isolation hard doors.
// ============================================================================

const CONTROL_PAGE_PROBE_SAMPLE_TEXT =
  "Flops offline acceptance focus probe text (non-sensitive)";

const ALLOWED_HOST_IDENTITY_SOURCES = Object.freeze([
  "host_app_bundle",
  "host_main_process",
]);

const ALLOWED_CONTROL_PAGE_INTENTS = Object.freeze([
  "launch_target",
  "start_check",
  "stop",
]);

const FORBIDDEN_INTENT_PAYLOAD_KEYS = Object.freeze([
  "pid",
  "target",
  "targetPid",
  "windowTitle",
  "window_title",
  "windowIdentifier",
  "window_identifier",
  "windowNativeHandle",
  "window_native_handle",
  "elementIdentifier",
  "element_identifier",
  "elementTitle",
  "element_title",
  "command",
  "args",
  "scenario",
  "scenarioId",
  "enableSwitch",
  "autoEnable",
  "trustedDevIdentity",
  "isolatedUserDataDir",
  "resumeDisabled",
]);

function isSharedDefaultUserDataDirLocal(dirPath) {
  const s = String(dirPath || "").replace(/\\/g, "/").toLowerCase();
  if (!s) return true;
  return (
    s.includes("/application support/electron") ||
    s.includes("/application support/flopsdesktop") ||
    s.includes("/appdata/roaming/electron") ||
    s.includes("/appdata/roaming/flopsdesktop")
  );
}

function isStrictNonNegSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isStrictDevHostController(ctrl) {
  return Boolean(
    ctrl &&
    typeof ctrl === "object" &&
    typeof ctrl.getStateSnapshot === "function" &&
    typeof ctrl.experimentalSetCheckboxState === "function" &&
    typeof ctrl.cancelActiveInput === "function" &&
    typeof ctrl.getBridgeInfo === "function" &&
    typeof ctrl.readLiveForegroundWindowInternal === "function" &&
    typeof ctrl.getHudObservationInternal === "function",
  );
}

/**
 * Strictly validates host-process-owned isolation, identity, controller, screen,
 * and trusted Electron 45 window factory provenance.
 * - NEVER accepts renderer or env self-claims as proof of trust.
 * - NEVER accepts arbitrary unverified controlWindowFactory functions.
 */
function validateDevHostVerification({
  hostVerification = null,
  hostController = null,
  screen = null,
  controlWindowFactory = null,
  env = process.env,
  argv = [],
  fsImpl = fs,
} = {}) {
  if (!hostVerification || typeof hostVerification !== "object" || Array.isArray(hostVerification)) {
    return {
      ok: false,
      errorCode: "host_verification_required",
      error: "Dev host adapter requires host-process-verified isolation and identity metadata.",
    };
  }

  if (hostVerification.selftestPipeDoubleMode === true) {
    return {
      ok: false,
      errorCode: "selftest_double_forbidden_in_live_or_host",
      error: "CLI pipe selftest double is strictly forbidden in dev host acceptance adapter.",
    };
  }

  if (hostVerification.isPackaged !== false) {
    return {
      ok: false,
      errorCode: "packaged_build_forbidden",
      error: "Dev host acceptance adapter requires host-verified isPackaged === false.",
    };
  }

  const platform = hostVerification.platform;
  if (platform !== "darwin" && platform !== "win32") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: `Dev host acceptance adapter only supports darwin or win32 (got '${String(platform)}').`,
    };
  }

  const controlProcessPid = hostVerification.controlProcessPid;
  if (!Number.isSafeInteger(controlProcessPid) || controlProcessPid <= 0) {
    return {
      ok: false,
      errorCode: "invalid_control_process_pid",
      error: "Dev host acceptance adapter requires a valid positive host controlProcessPid.",
    };
  }

  // Strictly verify host-owned app identity (NEVER accept renderer/env self-assertion or plain objects on macOS)
  const appId = hostVerification.appIdentity;
  if (platform === "darwin") {
    const macIdCheck = validateLiveMacosDevAcceptAttestation(appId, {
      expectedPid: controlProcessPid,
    });
    if (!macIdCheck.ok) {
      return {
        ok: false,
        errorCode: macIdCheck.errorCode,
        error: macIdCheck.error,
      };
    }
  } else {
    if (
      !appId ||
      typeof appId !== "object" ||
      appId.verified !== true ||
      !ALLOWED_HOST_IDENTITY_SOURCES.includes(appId.source) ||
      appId.isRawElectron !== false ||
      appId.translocated === true ||
      typeof appId.executablePath !== "string" ||
      !appId.executablePath.trim() ||
      isRawElectronExecutable(appId.executablePath)
    ) {
      return {
        ok: false,
        errorCode: "untrusted_live_identity",
        error: "Dev host acceptance adapter requires a host-verified non-raw-Electron dev app identity (renderer/env self-claims are rejected).",
      };
    }
  }

  // Strictly verify host-owned isolation facts
  const isolation = hostVerification.isolation;
  if (!isolation || typeof isolation !== "object") {
    return {
      ok: false,
      errorCode: "missing_host_isolation_verification",
      error: "Dev host acceptance adapter requires host-verified isolation context.",
    };
  }
  const isolatedUserDataDir = typeof isolation.isolatedUserDataDir === "string"
    ? isolation.isolatedUserDataDir.trim()
    : "";
  if (
    !isolatedUserDataDir ||
    !path.isAbsolute(isolatedUserDataDir) ||
    isSharedDefaultUserDataDirLocal(isolatedUserDataDir)
  ) {
    return {
      ok: false,
      errorCode: "missing_isolated_user_data",
      error: "Dev host acceptance adapter requires an absolute isolated temporary userData directory outside default profiles.",
    };
  }
  if (
    typeof isolation.defaultUserDataDir === "string" &&
    isolation.defaultUserDataDir.trim() &&
    path.resolve(isolatedUserDataDir) === path.resolve(isolation.defaultUserDataDir.trim())
  ) {
    return {
      ok: false,
      errorCode: "missing_isolated_user_data",
      error: "Isolated userData directory MUST NOT equal the host's default userData directory.",
    };
  }
  if (isolation.resumeDisabled !== true) {
    return {
      ok: false,
      errorCode: "macos_resume_not_disabled",
      error: "Dev host acceptance adapter requires host-verified Resume/state-restoration disabled (resumeDisabled === true).",
    };
  }
  if (isolation.officialSwitchBound !== true) {
    return {
      ok: false,
      errorCode: "official_switch_not_bound",
      error: "Dev host acceptance adapter requires binding to the real official Computer Use master switch without auto-enabling.",
    };
  }

  const targetExecutablePath = typeof hostVerification.targetExecutablePath === "string"
    ? hostVerification.targetExecutablePath.trim()
    : "";
  if (
    !targetExecutablePath ||
    !path.isAbsolute(targetExecutablePath) ||
    isUntrustedTmpPath(targetExecutablePath) ||
    isRawElectronExecutable(targetExecutablePath)
  ) {
    return {
      ok: false,
      errorCode: isUntrustedTmpPath(targetExecutablePath) ? "untrusted_tmp_binary_forbidden" : "untrusted_target_binary",
      error: "Dev host acceptance adapter requires an absolute, non-/tmp, non-raw-Electron native target binary path.",
    };
  }
  if (!fsImpl || typeof fsImpl.existsSync !== "function" || !fsImpl.existsSync(targetExecutablePath)) {
    return {
      ok: false,
      errorCode: "target_binary_not_found",
      error: `Verified native target binary does not exist on disk (${targetExecutablePath}).`,
    };
  }

  if (!isStrictDevHostController(hostController)) {
    return {
      ok: false,
      errorCode: "invalid_host_controller",
      error: "Dev host acceptance adapter requires the injected official ComputerUseController with live foreground and real HUD internal observers.",
    };
  }

  if (!screen || typeof screen.getCursorScreenPoint !== "function") {
    return {
      ok: false,
      errorCode: "cursor_screen_api_required",
      error: "Dev host acceptance adapter requires Electron screen.getCursorScreenPoint() for real live pointer sampling.",
    };
  }

  if (typeof controlWindowFactory !== "function") {
    return {
      ok: false,
      errorCode: "control_window_factory_required",
      error: "Dev host acceptance adapter requires a trusted controlWindowFactory created by createElectronControlWindowFactory().",
    };
  }

  if (!isTrustedControlWindowFactory(controlWindowFactory)) {
    return {
      ok: false,
      errorCode: "untrusted_control_window_factory",
      error: "Refused arbitrary controlWindowFactory: must be created via createElectronControlWindowFactory() so BrowserWindow security settings and isolated preload binding cannot be self-asserted.",
    };
  }

  const trustedDevIdentityForCore = platform === "darwin"
    ? appId
    : {
        verified: true,
        isRawElectron: false,
        executablePath: appId.executablePath,
      };

  // Chain into harnessCore's existing runtime gate without relaxing any condition
  const coreGate = assertAcceptanceRuntimeAllowed({
    isPackaged: false,
    env,
    argv,
    platform,
    liveExecutionRequested: true,
    trustedDevIdentity: trustedDevIdentityForCore,
    isolatedUserDataDir,
    resumeDisabled: true,
    officialSwitchBound: true,
    hostControllerInjected: true,
    selftestPipeDoubleMode: false,
    targetExecutablePath,
  });
  if (!coreGate.ok) {
    return coreGate;
  }

  return {
    ok: true,
    platform,
    controlProcessPid,
    isolatedUserDataDir,
    targetExecutablePath,
    trustedDevIdentity: platform === "darwin"
      ? appId
      : {
          verified: true,
          isRawElectron: false,
          executablePath: appId.executablePath,
          source: appId.source,
        },
  };
}

/**
 * Creates the dev-host acceptance adapter bound exclusively to a trusted host's
 * existing ComputerUseController, Electron screen.getCursorScreenPoint(), and a trusted
 * Electron 45 control-window factory (createElectronControlWindowFactory).
 */
function createDevHostCheckboxAcceptanceAdapter(deps = {}) {
  const {
    hostVerification,
    hostController,
    screen,
    controlWindowFactory,
    env = process.env,
    argv = [],
    fsImpl = fs,
    spawnImpl = null,
    now = () => Date.now(),
    sleepImpl = undefined,
    onCountdownTick = null,
    settleCountdownMs = 2200,
    maxCooldownWaitMs = 3500,
    countdownPollIntervalMs = 50,
    postDispatchBlurSettleMs = 120,
    cursorPollIntervalMs = 15,
    maxAllowedCursorDeltaPx = 0.5,
    maxCursorSampleGapMs = undefined,
    targetReadyTimeoutMs = 5000,
    targetReadTimeoutMs = 1500,
    maxTargetLifetimeMs = 60000,
    shutdownGraceMs = 600,
  } = deps;

  const verified = validateDevHostVerification({
    hostVerification,
    hostController,
    screen,
    controlWindowFactory,
    env,
    argv,
    fsImpl,
  });
  if (!verified.ok) {
    const err = new Error(verified.error);
    err.errorCode = verified.errorCode;
    throw err;
  }

  let disposed = false;
  let openingWindow = false;
  let boundWindow = null;
  let windowInstanceSeq = 0;
  let navigationGen = 0;
  let invalidatedReason = "";
  let hostWindowBlurCount = 0;
  let lastHostBlurAtMs = null;
  let actionInFlight = false;

  function isBoundWindowAlive() {
    return Boolean(boundWindow && typeof boundWindow.isAlive === "function" && boundWindow.isAlive());
  }

  function readHostWindowFocused() {
    return Boolean(isBoundWindowAlive() && boundWindow.isFocused());
  }

  function pushStatusBestEffort(text) {
    if (!isBoundWindowAlive()) return;
    try {
      boundWindow.setStatusText(text);
    } catch (_e) {
      /* ignore */
    }
  }

  // Real focus probe combining host-side BrowserWindow focus/blur events with isolated preload DOM probe
  const focusProbe = {
    captureBefore: async () => {
      if (disposed || !isBoundWindowAlive()) {
        return { observed: false, reason: invalidatedReason || "control_window_not_open" };
      }
      hostWindowBlurCount = 0;
      lastHostBlurAtMs = null;
      const dom = await boundWindow.queryProbe("resetAndCaptureBefore");
      if (!dom || dom.observed !== true) return dom || { observed: false, reason: "control_page_probe_unobserved" };
      const hostFocused = readHostWindowFocused();
      return {
        observed: true,
        windowHasFocus: hostFocused && dom.windowHasFocus === true,
        inputFocused: hostFocused && dom.inputFocused === true,
        selectionStart: dom.selectionStart,
        selectionEnd: dom.selectionEnd,
      };
    },
    getLiveState: async () => {
      if (disposed || !isBoundWindowAlive()) {
        return { observed: false, reason: invalidatedReason || "control_window_closed" };
      }
      const dom = await boundWindow.queryProbe("readState");
      if (!dom || dom.observed !== true) return dom || { observed: false, reason: "control_page_probe_unobserved" };
      const hostFocused = readHostWindowFocused();
      return {
        observed: true,
        windowHasFocus: hostFocused && dom.windowHasFocus === true,
        inputFocused: hostFocused && dom.inputFocused === true,
        selectionStart: dom.selectionStart,
        selectionEnd: dom.selectionEnd,
        windowBlurCount: isStrictNonNegSafeInt(dom.windowBlurCount)
          ? Math.max(dom.windowBlurCount, hostWindowBlurCount)
          : dom.windowBlurCount,
        inputBlurCount: dom.inputBlurCount,
        documentVisibilityChanges: dom.documentVisibilityChanges,
      };
    },
    captureAfter: async () => {
      if (disposed || !isBoundWindowAlive()) {
        return { observed: false, reason: invalidatedReason || "control_window_closed" };
      }
      const dom = await boundWindow.queryProbe("readState");
      if (!dom || dom.observed !== true) return dom || { observed: false, reason: "control_page_probe_unobserved" };
      const hostFocused = readHostWindowFocused();
      return {
        observed: true,
        windowHasFocus: hostFocused && dom.windowHasFocus === true,
        inputFocused: hostFocused && dom.inputFocused === true,
        selectionStart: dom.selectionStart,
        selectionEnd: dom.selectionEnd,
        windowBlurCount: isStrictNonNegSafeInt(dom.windowBlurCount)
          ? Math.max(dom.windowBlurCount, hostWindowBlurCount)
          : dom.windowBlurCount,
        inputBlurCount: dom.inputBlurCount,
        documentVisibilityChanges: dom.documentVisibilityChanges,
        hostWindowBlurCount,
        lastHostBlurAtMs,
      };
    },
  };

  // Real live cursor sampler via Electron screen.getCursorScreenPoint() (NEVER cached, NEVER fabricated)
  const cursorSampler = () => {
    const pt = screen.getCursorScreenPoint();
    if (!pt || typeof pt !== "object" || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return null;
    }
    return { x: pt.x, y: pt.y };
  };

  const harness = createOfflineCheckboxAcceptanceHarness({
    isPackaged: false,
    env,
    argv,
    platform: verified.platform,
    liveExecutionRequested: true,
    trustedDevIdentity: verified.trustedDevIdentity,
    isolatedUserDataDir: verified.isolatedUserDataDir,
    resumeDisabled: true,
    officialSwitchBound: true,
    selftestPipeDoubleMode: false,
    targetExecutablePath: verified.targetExecutablePath,
    controlProcessPid: verified.controlProcessPid,
    fsImpl,
    ...(spawnImpl ? { spawnImpl } : {}),
    now,
    ...(sleepImpl ? { sleepImpl } : {}),
    hostController,
    focusProbe,
    cursorSampler,
    onCountdownTick: (tick) => {
      pushStatusBestEffort(
        tick.phase === "cooling_down"
          ? `Settling (${tick.remainingMs}ms remaining, cooldown=${tick.cooldownRemainingMs}ms)...`
          : "Countdown complete — dispatching single AX/UIA checkbox check...",
      );
      try {
        onCountdownTick?.(tick);
      } catch (_e) {
        /* ignore */
      }
    },
    settleCountdownMs,
    maxCooldownWaitMs,
    countdownPollIntervalMs,
    postDispatchBlurSettleMs,
    cursorPollIntervalMs,
    maxAllowedCursorDeltaPx,
    ...(maxCursorSampleGapMs !== undefined ? { maxCursorSampleGapMs } : {}),
    targetReadyTimeoutMs,
    targetReadTimeoutMs,
    maxTargetLifetimeMs,
    shutdownGraceMs,
  });

  async function launchTarget() {
    if (disposed) {
      return { ok: false, errorCode: "adapter_disposed", error: "Dev host acceptance adapter has been disposed." };
    }
    if (!isBoundWindowAlive()) {
      return {
        ok: false,
        errorCode: invalidatedReason || "control_window_not_open",
        error: "Open a verified dev host control window before launching the controlled target.",
      };
    }
    if (actionInFlight) {
      return { ok: false, errorCode: "control_action_in_progress", error: "Another manual acceptance action is already in progress." };
    }
    actionInFlight = true;
    try {
      const res = await harness.launchControlledTarget();
      pushStatusBestEffort(
        res.ok ? `Target ready (pid=${res.pid}). Focus probe input and click Start Check.` : `Target launch failed: ${res.errorCode}`,
      );
      return res;
    } finally {
      actionInFlight = false;
    }
  }

  async function stopTarget(reason = "manual_stop") {
    const res = await harness.stopControlledTarget(reason);
    pushStatusBestEffort(`Target stopped (${reason}).`);
    return res;
  }

  async function runSingleCheckboxCheck({ userInitiated = false } = {}) {
    if (disposed) {
      return { ok: false, errorCode: "adapter_disposed", error: "Dev host acceptance adapter has been disposed.", dispatched: false };
    }
    if (userInitiated !== true) {
      return {
        ok: false,
        errorCode: "manual_user_trigger_required",
        error: "Offline checkbox acceptance never auto-runs; explicit manual user trigger is required.",
        dispatched: false,
      };
    }
    if (!isBoundWindowAlive()) {
      return {
        ok: false,
        errorCode: invalidatedReason || "control_window_not_open",
        error: "Control window must remain open and un-navigated throughout the acceptance run.",
        dispatched: false,
      };
    }
    if (actionInFlight) {
      return {
        ok: false,
        errorCode: "control_action_in_progress",
        error: "Another manual acceptance action is already in progress.",
        dispatched: false,
      };
    }
    const hostSnap = hostController.getStateSnapshot();
    if (!hostSnap || hostSnap.enabled !== true) {
      pushStatusBestEffort("Blocked: Computer Use master switch is OFF in host settings.");
      return {
        ok: false,
        errorCode: "computer_use_not_enabled",
        error: "Official Computer Use master switch is OFF; dev host adapter refuses to auto-enable it.",
        dispatched: false,
      };
    }

    actionInFlight = true;
    try {
      const res = await harness.runStandardCheckboxCheck();
      pushStatusBestEffort(
        res.ok
          ? "PASSED: all 6 channels verified (no_motion_observed)."
          : `FAILED/UNVERIFIED: ${res.errorCode || "unknown"}`,
      );
      return res;
    } finally {
      actionInFlight = false;
    }
  }

  // Stop ALWAYS has top priority: immediately preempts any in-flight launch/countdown/run
  async function stopAll(reason = "manual_stop") {
    const stopRunRes = await harness.emergencyStop(reason);
    const stopTargetRes = await harness.stopControlledTarget(reason);
    pushStatusBestEffort(`Stopped (${reason}).`);
    return { ok: true, run_stop: stopRunRes, target_stop: stopTargetRes };
  }

  async function dispatchBoundHostAction(intent, senderMeta, payload = null) {
    if (disposed) {
      return { ok: false, errorCode: "adapter_disposed", error: "Dev host acceptance adapter has been disposed." };
    }
    if (!isBoundWindowAlive()) {
      return {
        ok: false,
        errorCode: invalidatedReason || "control_window_not_open",
        error: "Control window is closed, navigated away, or frame-swapped.",
      };
    }
    if (!senderMeta || typeof senderMeta !== "object" || Array.isArray(senderMeta)) {
      return { ok: false, errorCode: "untrusted_control_sender", error: "Missing host-verified sender metadata." };
    }
    if (senderMeta.senderWebContentsId !== boundWindow.webContentsId) {
      return {
        ok: false,
        errorCode: "untrusted_control_sender",
        error: "Control action rejected: sender webContents does not match the active control window.",
      };
    }
    if (senderMeta.isMainFrame !== true || senderMeta.frameRoutingId !== boundWindow.mainFrameRoutingId) {
      return {
        ok: false,
        errorCode: "untrusted_control_frame",
        error: "Control action rejected: senderFrame does not match the committed main frame.",
      };
    }
    if (
      boundWindow.mainFrameProcessId !== null &&
      senderMeta.frameProcessId !== boundWindow.mainFrameProcessId
    ) {
      return {
        ok: false,
        errorCode: "untrusted_control_frame",
        error: "Control action rejected: senderFrame processId does not match the committed main frame.",
      };
    }
    if (
      senderMeta.windowInstanceSeq !== windowInstanceSeq ||
      senderMeta.navigationGen !== navigationGen
    ) {
      return {
        ok: false,
        errorCode: "stale_control_window_event",
        error: "Control action rejected: stale event from a previous window instance or navigation generation.",
      };
    }
    if (senderMeta.trustedManualEvent !== true) {
      return {
        ok: false,
        errorCode: "manual_user_trigger_required",
        error: "Control action rejected: requires a trusted manual user click event.",
      };
    }
    if (typeof intent !== "string" || !ALLOWED_CONTROL_PAGE_INTENTS.includes(intent)) {
      return {
        ok: false,
        errorCode: "forbidden_control_intent",
        error: `Control intent '${String(intent)}' is forbidden; only fixed manual launch/start/stop intents are allowed.`,
      };
    }
    if (payload != null) {
      if (typeof payload !== "object" || Array.isArray(payload)) {
        return { ok: false, errorCode: "invalid_control_payload", error: "Control intent payload must be a plain object." };
      }
      for (const k of Object.keys(payload)) {
        if (FORBIDDEN_INTENT_PAYLOAD_KEYS.includes(k)) {
          return {
            ok: false,
            errorCode: "forbidden_control_payload_key",
            error: `Control intent key '${k}' is forbidden; renderer cannot override targets, commands, switches, or host trust.`,
          };
        }
      }
    }

    if (intent === "stop") {
      return stopAll("manual_stop");
    }
    if (intent === "launch_target") {
      return launchTarget();
    }
    return runSingleCheckboxCheck({ userInitiated: true });
  }

  /**
   * Asynchronously creates the control window via the trusted Electron 45 factory:
   * guards installed FIRST -> single fixed own-page load -> committed URL + did-finish-load
   * -> final mainFrame & generation bound + isolated preload bind-ack verified.
   */
  async function openControlWindow() {
    if (disposed) {
      return { ok: false, errorCode: "adapter_disposed", error: "Dev host acceptance adapter has been disposed." };
    }
    if (isBoundWindowAlive()) {
      return {
        ok: true,
        already_open: true,
        web_contents_id: boundWindow.webContentsId,
        main_frame_routing_id: boundWindow.mainFrameRoutingId,
        window_instance_seq: windowInstanceSeq,
        navigation_gen: navigationGen,
        scenario_id: FIXED_SCENARIO_ID,
      };
    }
    if (openingWindow) {
      return {
        ok: false,
        errorCode: "control_window_open_in_progress",
        error: "Control window is already loading.",
      };
    }

    openingWindow = true;
    const nextInstanceSeq = windowInstanceSeq + 1;
    const nextNavGen = navigationGen + 1;
    let lastActionPromise = null;
    try {
      const opened = await controlWindowFactory({
        windowInstanceSeq: nextInstanceSeq,
        navigationGen: nextNavGen,
        onAction: (intent, meta) => {
          lastActionPromise = dispatchBoundHostAction(intent, meta, null);
          return lastActionPromise;
        },
        onBlur: () => {
          hostWindowBlurCount += 1;
          lastHostBlurAtMs = now();
        },
        onInvalidated: (reason) => {
          if (boundWindow && windowInstanceSeq === nextInstanceSeq && navigationGen === nextNavGen) {
            navigationGen += 1;
            invalidatedReason = reason || "control_window_invalidated";
            boundWindow = null;
            void harness.emergencyStop(invalidatedReason).catch(() => {});
            void harness.stopControlledTarget(invalidatedReason).catch(() => {});
          }
        },
      });

      if (disposed) {
        if (opened && opened.ok && typeof opened.closeAndCleanup === "function") {
          opened.closeAndCleanup("adapter_disposed");
        }
        return { ok: false, errorCode: "adapter_disposed", error: "Adapter was disposed while control window was loading." };
      }

      if (!opened || !opened.ok) {
        invalidatedReason = opened?.errorCode || "control_window_load_failed";
        return {
          ok: false,
          errorCode: opened?.errorCode || "control_window_load_failed",
          error: opened?.error || "Failed to open verified dev host control window.",
        };
      }

      windowInstanceSeq = nextInstanceSeq;
      navigationGen = nextNavGen;
      invalidatedReason = "";
      hostWindowBlurCount = 0;
      lastHostBlurAtMs = null;
      boundWindow = opened;

      return {
        ok: true,
        already_open: false,
        web_contents_id: boundWindow.webContentsId,
        main_frame_routing_id: boundWindow.mainFrameRoutingId,
        main_frame_process_id: boundWindow.mainFrameProcessId,
        window_instance_seq: windowInstanceSeq,
        navigation_gen: navigationGen,
        expected_url: boundWindow.expectedUrl,
        scenario_id: FIXED_SCENARIO_ID,
        probe_sample_text: CONTROL_PAGE_PROBE_SAMPLE_TEXT,
        getLastActionPromise: () => lastActionPromise,
      };
    } finally {
      openingWindow = false;
    }
  }

  async function handleControlPageIntent(senderMeta, intent, payload = {}) {
    return dispatchBoundHostAction(intent, senderMeta, payload);
  }

  function getStatus() {
    const h = harness.getStatus();
    return {
      ...h,
      adapter_disposed: disposed,
      control_window_open: isBoundWindowAlive(),
      control_window_focused: readHostWindowFocused(),
      window_instance_seq: windowInstanceSeq,
      navigation_gen: navigationGen,
      invalidated_reason: invalidatedReason || null,
      host_window_blur_count: hostWindowBlurCount,
      host_identity_source: verified.trustedDevIdentity.source,
    };
  }

  async function dispose() {
    if (disposed) return { ok: true, already_disposed: true, host_controller_preserved: true };
    disposed = true;
    navigationGen += 1;
    invalidatedReason = "adapter_disposed";
    const toClose = boundWindow;
    boundWindow = null;

    const harnessRes = await harness.dispose();
    if (toClose && typeof toClose.closeAndCleanup === "function") {
      toClose.closeAndCleanup("adapter_disposed");
    }
    return {
      ok: true,
      already_disposed: false,
      harness_dispose: harnessRes,
      host_controller_preserved: true,
    };
  }

  return {
    mode: "dev_host_adapter",
    scenarioId: FIXED_SCENARIO_ID,
    nativeSpec: NATIVE_TARGET_SPECS[verified.platform],
    openControlWindow,
    launchTarget,
    stopTarget,
    runSingleCheckboxCheck,
    stopAll,
    handleControlPageIntent,
    getStatus,
    dispose,
    _getBoundWindowForTest: () => boundWindow,
  };
}

module.exports = {
  ACCEPTANCE_ENV_FLAG,
  FIXED_SCENARIO_ID,
  CONTROL_PAGE_PROBE_SAMPLE_TEXT,
  CONTROL_PAGE_HTML_PATH,
  CONTROL_WINDOW_PRELOAD_PATH,
  EXPECTED_CONTROL_PAGE_URL,
  CONTROL_WINDOW_WEB_PREFERENCES,
  ALLOWED_HOST_IDENTITY_SOURCES,
  ALLOWED_CONTROL_PAGE_INTENTS,
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
  verifyRealWebPreferencesIfAvailable,
  createElectronControlWindowFactory,
  validateDevHostVerification,
  createDevHostCheckboxAcceptanceAdapter,
};
