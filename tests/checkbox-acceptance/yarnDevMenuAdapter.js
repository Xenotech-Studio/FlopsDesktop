"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  FIXED_SCENARIO_ID,
  FORBIDDEN_CLI_FLAGS,
  isUntrustedTmpPath,
  isRawElectronExecutable,
  createOfflineCheckboxAcceptanceHarness,
} = require("./harnessCore");
const {
  DESKTOP_ROOT,
} = require("./macosDevHostIdentity");
const {
  YARN_DEV_SWITCH_FLAG,
  parseExpectedYarnDevBundlePaths,
  verifyMacosYarnDevHostIdentity,
} = require("./macosYarnDevIdentity");
const {
  DEFAULT_MACOS_TARGET_OUTPUT_DIR,
  MACOS_APPKIT_TARGET_BINARY_NAME,
  ensureMacosAppKitTargetBuiltOnDemand,
} = require("./macosTargetBuilder");
const {
  createElectronControlWindowFactory,
} = require("./electronControlWindowFactory");

// ============================================================================
// Daily macOS `yarn dev` Manual Acceptance Menu Adapter (Side-Effect-Free Library)
// - ZERO side effects at module import or controller creation:
//   no direct Electron module import, no self-launch entry, no startup build,
//   no userData/port/settings mutation, no external IPC/HTTP/CLI target input.
// - All side effects (async OS codesign check, async on-demand AppKit target
//   build, ephemeral in-memory control window, isolated fixed child target
//   spawn) happen ONLY after an explicit local manual trigger from the macOS
//   dev menu.
// - Reuses the host's SAME official ComputerUseController, official master
//   switch (NEVER auto-enabled), real HUD, 6-channel acceptance evidence,
//   preemption/cooldown, emergency stop/disconnect, and privacy projection.
// - Strict concurrent controller interference guard: detects busy/concurrent
//   bridge actions while preserving real uncertain outcomes (including the 2
//   legitimate HUD updates emitted by ComputerUseController on an uncertain
//   dispatched checkbox call).
// - Does NOT modify main.js, production code, dev-accept isolated path,
//   Windows gates, or default-deny semantics.
// ============================================================================

const DEFAULT_YARN_DEV_MENU_LABEL = "后台复选框验收…";
const DEFAULT_DUAL_YARN_DEV_MENU_LABEL = "双窗并发复选框验收…";
const MAX_QUIT_CLEANUP_TIMEOUT_MS = 1000;

const SAFE_MENU_FAILURE_MESSAGES = Object.freeze({
  concurrent_acceptance_in_progress: "后台复选框验收正在打开或执行中，请稍候。",
  control_window_already_open: "后台复选框验收控制窗已打开。",
  single_acceptance_active: "单窗后台复选框验收正在打开或运行中，请先关闭后再打开双窗验收。",
  dual_acceptance_active: "双窗并发复选框验收正在打开或运行中，请先关闭后再打开单窗验收。",
  dual_adapter_unavailable: "当前环境缺少双窗并发验收适配器，暂无法打开双窗验收。",
  multi_session_direct_ui_disabled: "当前实例未启用内部并发直控能力，已拒绝打开双窗验收。",
  concurrent_controller_activity: "桌面控制正忙，已拒绝启动后台复选框验收，请稍后重试。",
  controller_state_unverifiable: "当前无法确认桌面控制状态，已拒绝打开验收窗口。",
  hud_observer_unavailable: "当前无法确认桌面控制 HUD 状态，已拒绝打开验收窗口。",
  invalid_host_controller: "桌面控制控制器尚未就绪，暂无法打开后台复选框验收。",
  main_process_required: "仅支持在 macOS 开发主进程中打开后台复选框验收。",
  unsupported_platform: "当前平台不支持 macOS 开发版后台复选框验收。",
  packaged_build_forbidden: "正式打包版禁止打开后台复选框验收。",
  yarn_dev_instance_flag_required: "仅允许通过仓内 yarn dev 启动的开发实例打开后台复选框验收。",
  unexpected_yarn_dev_executable_path: "当前实例不是仓内 scripts/dev-app.cjs 启动的开发副本，已拒绝打开。",
  codesign_pid_verify_failed: "开发实例进程签名核验未通过，已拒绝打开验收窗口。",
  codesign_bundle_verify_failed: "开发应用包深度签名核验未通过或超时，已拒绝打开验收窗口。",
  target_build_failed: "按需准备固定原生靶窗失败，请检查本机 Xcode/Swift 工具链。",
  target_build_in_progress: "固定原生靶窗正在构建中，请稍候重试。",
  control_window_open_failed: "无法打开临时验收控制窗，请重试。",
  menu_controller_disposed: "验收会话已关闭。",
});

function formatSafeMenuFailureNotice(errorCode) {
  const raw = typeof errorCode === "string" ? errorCode.trim() : "";
  const safeCode = /^[a-z0-9_:-]{1,64}$/i.test(raw) ? raw : "acceptance_open_failed";
  return SAFE_MENU_FAILURE_MESSAGES[safeCode] || `无法打开后台复选框验收窗口（错误码：${safeCode}）。`;
}

const ALLOWED_CONTROL_INTENTS = Object.freeze([
  "launch_target",
  "start_check",
  "stop",
]);

const ALLOWED_MENU_CONTROLLER_OPTIONS = Object.freeze([
  "app",
  "BrowserWindow",
  "screen",
  "hostController",
  "argv",
  "loadTimeoutMs",
  "bindAckTimeoutMs",
  "probeTimeoutMs",
  "settleCountdownMs",
  "maxCooldownWaitMs",
  "countdownPollIntervalMs",
  "postDispatchBlurSettleMs",
  "cursorPollIntervalMs",
  "maxAllowedCursorDeltaPx",
  "maxCursorSampleGapMs",
  "targetReadyTimeoutMs",
  "targetReadTimeoutMs",
  "maxTargetLifetimeMs",
  "shutdownGraceMs",
]);

const ALLOWED_MANUAL_TRIGGER_KEYS = Object.freeze([
  "userInitiated",
]);

const LEGITIMATE_CHECKBOX_ACTIVITY_COMMANDS = Object.freeze([
  "experimental_set_checkbox",
  "experimental_set_checkbox_uncertain",
]);

function isStrictNonNegSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function hasForbiddenCliFlag(argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (const raw of list) {
    const token = String(raw || "").trim();
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_CLI_FLAGS.includes(flag.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isStrictOfficialHostController(ctrl) {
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
 * Creates a locked spawner that will ONLY launch the exact verified fixed
 * self-built AppKit target binary with zero CLI arguments.
 * Rejects any external path, symlink, /tmp path, raw Electron path, or extra args.
 */
function createLockedFixedTargetSpawner(expectedBinaryPath, expectedCanonicalBinaryPath) {
  const expectedResolved = path.resolve(expectedBinaryPath);
  const expectedCanonical = path.resolve(expectedCanonicalBinaryPath);
  const fixedDirResolved = path.resolve(DEFAULT_MACOS_TARGET_OUTPUT_DIR);
  const fixedPathExpected = path.join(fixedDirResolved, MACOS_APPKIT_TARGET_BINARY_NAME);

  return function spawnLockedFixedTarget(executablePath, args, opts) {
    if (typeof executablePath !== "string" || path.resolve(executablePath) !== expectedResolved || expectedResolved !== fixedPathExpected) {
      const err = new Error("Refused to spawn non-fixed acceptance target executable.");
      err.errorCode = "untrusted_target_binary";
      throw err;
    }
    if (Array.isArray(args) && args.length > 0) {
      const err = new Error("Fixed acceptance target binary accepts zero CLI arguments.");
      err.errorCode = "forbidden_target_arguments";
      throw err;
    }
    if (isUntrustedTmpPath(expectedResolved) || isRawElectronExecutable(expectedResolved)) {
      const err = new Error("Refused untrusted /tmp or raw Electron target binary.");
      err.errorCode = "untrusted_target_binary";
      throw err;
    }
    const st = fs.lstatSync(expectedResolved);
    const real = fs.realpathSync(expectedResolved);
    if (!st || st.isSymbolicLink() || !st.isFile() || real !== expectedCanonical) {
      const err = new Error("Fixed acceptance target binary failed non-symlink canonical check.");
      err.errorCode = "symlink_substitution_forbidden";
      throw err;
    }
    return spawn(expectedResolved, [], opts);
  };
}

/**
 * Pure synchronous, zero-side-effect predicate for `setupMainMenu()` to decide
 * whether to display the daily macOS `yarn dev` manual acceptance menu item.
 * - Never invokes codesign, swiftc, filesystem writes, or IPC at startup.
 */
function canExposeMacosYarnDevMenu({
  app = null,
  argv = process.argv,
  platform = process.platform,
  processType = process.type,
  execPath = process.execPath,
  desktopRoot = DESKTOP_ROOT,
} = {}) {
  if (platform !== "darwin") return false;
  if (processType !== "browser") return false;
  if (!app || typeof app !== "object") return false;
  let isPackaged;
  try {
    isPackaged = app.isPackaged;
  } catch (_e) {
    return false;
  }
  if (isPackaged !== false) return false;
  const argList = Array.isArray(argv) ? argv.map((x) => String(x || "")) : [];
  if (!argList.includes(YARN_DEV_SWITCH_FLAG)) return false;
  if (hasForbiddenCliFlag(argList)) return false;
  return parseExpectedYarnDevBundlePaths(execPath, desktopRoot) !== null;
}

/**
 * Returns a static Electron menu item template descriptor with zero external
 * target parameters or auto-run behavior.
 */
function createMacosYarnDevMenuItemSpec({
  label = DEFAULT_YARN_DEV_MENU_LABEL,
  onManualClick,
} = {}) {
  if (typeof onManualClick !== "function") {
    const err = new Error("createMacosYarnDevMenuItemSpec requires an explicit onManualClick handler.");
    err.errorCode = "invalid_menu_click_handler";
    throw err;
  }
  return Object.freeze({
    label: String(label || DEFAULT_YARN_DEV_MENU_LABEL),
    click: () => {
      void Promise.resolve(onManualClick({ userInitiated: true })).catch(() => {});
    },
  });
}

/**
 * Concurrent interference guard for the shared daily `yarn dev` ComputerUseController.
 * - Rejects when `control_state === "injecting"`, when `last_activity` mutates to an
 *   external non-checkbox command, when `control_epoch` jumps, or when HUD shows
 *   unexpected concurrent activations.
 * - Explicitly accounts for ComputerUseController emitting 2 legitimate HUD updates
 *   on a single dispatched uncertain checkbox outcome (`experimental_set_checkbox` +
 *   `experimental_set_checkbox_uncertain`) so uncertain/no-retry results are NEVER masked.
 */
function createYarnDevConcurrentInterferenceGuard(hostController) {
  function readSnapshotSafe() {
    if (!isStrictOfficialHostController(hostController)) {
      return { ok: false, errorCode: "invalid_host_controller" };
    }
    let snap;
    let hud;
    try {
      snap = hostController.getStateSnapshot();
      hud = hostController.getHudObservationInternal();
    } catch (_e) {
      return { ok: false, errorCode: "controller_state_unverifiable" };
    }
    if (!snap || typeof snap !== "object" || Array.isArray(snap)) {
      return { ok: false, errorCode: "controller_state_unverifiable" };
    }
    if (!hud || typeof hud !== "object" || Array.isArray(hud)) {
      return { ok: false, errorCode: "hud_observer_unavailable" };
    }
    if (typeof snap.control_state !== "string" || !snap.control_state) {
      return { ok: false, errorCode: "controller_state_unverifiable" };
    }
    const lastActivityAt = snap.last_activity && typeof snap.last_activity === "object" && Number.isFinite(snap.last_activity.at)
      ? snap.last_activity.at
      : null;
    const lastActivityCommand = snap.last_activity && typeof snap.last_activity === "object"
      ? (typeof snap.last_activity.command === "string"
          ? snap.last_activity.command
          : (typeof snap.last_activity.action === "string" ? snap.last_activity.action : null))
      : null;
    const controlEpoch = Number.isSafeInteger(snap.control_epoch) ? snap.control_epoch : null;
    const hudShownSeq = Number.isSafeInteger(hud.actual_shown_seq) ? hud.actual_shown_seq : null;
    return {
      ok: true,
      snap,
      hud,
      controlState: snap.control_state,
      lastActivityAt,
      lastActivityCommand,
      controlEpoch,
      hudShownSeq,
    };
  }

  function captureIdleBaseline() {
    const cur = readSnapshotSafe();
    if (!cur.ok) return cur;
    if (cur.controlState === "injecting") {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Shared ComputerUseController is currently busy with another active operation.",
      };
    }
    return {
      ok: true,
      baseline: Object.freeze({
        lastActivityAt: cur.lastActivityAt,
        lastActivityCommand: cur.lastActivityCommand,
        controlEpoch: cur.controlEpoch,
        hudShownSeq: cur.hudShownSeq,
      }),
    };
  }

  function assertNoInterferenceBeforeDispatch(baseline) {
    if (!baseline || typeof baseline !== "object") {
      return {
        ok: false,
        errorCode: "controller_state_unverifiable",
        error: "Missing concurrent interference baseline.",
      };
    }
    const cur = readSnapshotSafe();
    if (!cur.ok) return cur;
    if (cur.controlState === "injecting") {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Shared ComputerUseController started another active operation before acceptance dispatch.",
      };
    }
    if (cur.lastActivityAt !== baseline.lastActivityAt || cur.lastActivityCommand !== baseline.lastActivityCommand) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Concurrent controller activity detected during acceptance settle window.",
      };
    }
    if (baseline.controlEpoch !== null && cur.controlEpoch !== baseline.controlEpoch) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Controller epoch changed during acceptance settle window.",
      };
    }
    if (baseline.hudShownSeq !== null && cur.hudShownSeq !== null && cur.hudShownSeq !== baseline.hudShownSeq) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Unexpected concurrent HUD activity occurred before acceptance dispatch.",
      };
    }
    return { ok: true };
  }

  function assertNoInterferenceAfterDispatch(baseline, checkRes = null) {
    if (!baseline || typeof baseline !== "object") {
      return {
        ok: false,
        errorCode: "controller_state_unverifiable",
        error: "Missing concurrent interference baseline.",
      };
    }
    const cur = readSnapshotSafe();
    if (!cur.ok) return cur;
    if (cur.controlState === "injecting") {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Shared ComputerUseController remains busy with concurrent activity after dispatch.",
      };
    }
    if (baseline.controlEpoch !== null && cur.controlEpoch !== baseline.controlEpoch) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Controller epoch changed during acceptance execution.",
      };
    }
    const activityChanged =
      cur.lastActivityAt !== baseline.lastActivityAt ||
      cur.lastActivityCommand !== baseline.lastActivityCommand;
    if (activityChanged && !LEGITIMATE_CHECKBOX_ACTIVITY_COMMANDS.includes(cur.lastActivityCommand)) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Concurrent non-checkbox controller activity ran during acceptance execution.",
      };
    }
    const isDispatchedUncertainOutcome = Boolean(
      checkRes &&
      checkRes.dispatched === true &&
      checkRes.ok === false &&
      cur.lastActivityCommand === "experimental_set_checkbox_uncertain",
    );
    const maxExpectedHudDelta = isDispatchedUncertainOutcome ? 2 : 1;
    if (
      baseline.hudShownSeq !== null &&
      cur.hudShownSeq !== null &&
      (cur.hudShownSeq - baseline.hudShownSeq) > maxExpectedHudDelta
    ) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Multiple concurrent HUD activations occurred during single checkbox acceptance.",
      };
    }
    return { ok: true };
  }

  return {
    readSnapshotSafe,
    captureIdleBaseline,
    assertNoInterferenceBeforeDispatch,
    assertNoInterferenceAfterDispatch,
  };
}

/**
 * Minimal main-process wiring controller for daily macOS `yarn dev` manual acceptance.
 * - Construction is 100% side-effect-free (no codesign, no target build, no windows,
 *   no settings/userData/port/controller mutations).
 * - All work happens strictly inside `openFromManualMenuClick({ userInitiated: true })`.
 */
function createMacosYarnDevAcceptanceMenuController(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    const err = new Error("createMacosYarnDevAcceptanceMenuController requires an explicit options object.");
    err.errorCode = "invalid_menu_controller_options";
    throw err;
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_MENU_CONTROLLER_OPTIONS.includes(key)) {
      const err = new Error(`Forbidden option '${key}' in macOS yarn dev manual menu controller.`);
      err.errorCode = "forbidden_menu_adapter_override";
      throw err;
    }
  }

  const {
    app,
    BrowserWindow,
    screen,
    hostController,
    argv = process.argv,
    loadTimeoutMs = 5000,
    bindAckTimeoutMs = 1500,
    probeTimeoutMs = 1000,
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
  } = options;

  let disposed = false;
  let openingWindow = false;
  let actionInFlight = false;
  let boundWindow = null;
  let harness = null;
  let sessionGen = 0;
  let windowInstanceSeq = 0;
  let navigationGen = 0;
  let invalidatedReason = "";
  let hostWindowBlurCount = 0;
  let activeRunBaseline = null;
  let activeRunInterferenceAborted = false;
  let activeOpenPromise = null;
  let activeCleanupPromise = null;

  const interferenceGuard = createYarnDevConcurrentInterferenceGuard(hostController);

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

  function createSessionFocusProbe() {
    return {
      captureBefore: async () => {
        if (disposed || !isBoundWindowAlive()) {
          return { observed: false, reason: invalidatedReason || "control_window_not_open" };
        }
        hostWindowBlurCount = 0;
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
        };
      },
    };
  }

  /**
   * Reliably cancels any active run/controller input AND stops the controlled target
   * process, verifying target exit before reporting confirmation.
   * NEVER falsely claims the target closed if exit is unconfirmed!
   */
  async function stopHarnessAndTargetReliably(targetHarness, reason) {
    if (!targetHarness) {
      return {
        ok: true,
        stopped: true,
        target_closed_confirmed: true,
        reason,
      };
    }
    let runStop = null;
    try {
      runStop = await Promise.resolve(targetHarness.emergencyStop(reason));
    } catch (_e) {
      runStop = { ok: false, errorCode: "emergency_stop_failed" };
    }
    let targetStop = null;
    try {
      targetStop = await targetHarness.stopControlledTarget(reason);
    } catch (_e) {
      targetStop = { ok: false, stopped: false, errorCode: "target_stop_failed" };
    }
    const targetClosedConfirmed = Boolean(targetStop && targetStop.ok === true);
    if (!targetClosedConfirmed) {
      return {
        ok: false,
        stopped: false,
        target_closed_confirmed: false,
        errorCode: (targetStop && targetStop.errorCode) || "graceful_shutdown_timeout",
        error: (targetStop && targetStop.error) || "Controlled target exit could not be confirmed.",
        reason,
        run_stop: runStop,
        target_stop: targetStop,
      };
    }
    return {
      ok: true,
      stopped: true,
      target_closed_confirmed: true,
      reason,
      run_stop: runStop,
      target_stop: targetStop,
    };
  }

  async function stopAll({ reason = "manual_stop" } = {}) {
    pushStatusBestEffort(`Stopping (${reason})...`);
    const res = await stopHarnessAndTargetReliably(harness, reason);
    if (res.target_closed_confirmed) {
      pushStatusBestEffort("Stopped. Target closed.");
    } else {
      pushStatusBestEffort(`Stop requested; target exit NOT confirmed (${res.errorCode || "timeout"}).`);
    }
    return res;
  }

  async function runSingleCheckboxCheck({ userInitiated = false } = {}) {
    if (disposed || !harness) {
      return { ok: false, errorCode: "acceptance_session_not_ready", dispatched: false };
    }
    if (userInitiated !== true) {
      return { ok: false, errorCode: "manual_initiation_required", dispatched: false };
    }
    if (!isBoundWindowAlive()) {
      return { ok: false, errorCode: invalidatedReason || "control_window_not_open", dispatched: false };
    }
    if (actionInFlight) {
      return { ok: false, errorCode: "concurrent_acceptance_in_progress", dispatched: false };
    }

    const baseCheck = interferenceGuard.captureIdleBaseline();
    if (!baseCheck.ok) {
      pushStatusBestEffort(`Blocked: ${baseCheck.errorCode}`);
      return {
        ok: false,
        errorCode: baseCheck.errorCode,
        error: baseCheck.error || "Shared controller is busy or unreadable.",
        dispatched: false,
      };
    }
    const baseline = baseCheck.baseline;
    const activeHarness = harness;
    actionInFlight = true;
    activeRunBaseline = baseline;
    activeRunInterferenceAborted = false;
    try {
      const checkRes = await activeHarness.runStandardCheckboxCheck({
        userInitiated: true,
      });
      const isDispatchedFailure = Boolean(checkRes && checkRes.dispatched === true && checkRes.ok === false);
      if (activeRunInterferenceAborted) {
        if (isDispatchedFailure) {
          pushStatusBestEffort(`Result: ${checkRes.errorCode || "outcome_unknown"}`);
          return {
            ...checkRes,
            concurrent_interference_detected: true,
          };
        }
        pushStatusBestEffort("Blocked: concurrent_controller_activity");
        return {
          ok: false,
          verified: false,
          errorCode: "concurrent_controller_activity",
          error: "Concurrent activity on shared ComputerUseController interrupted acceptance.",
          dispatched: Boolean(checkRes && checkRes.dispatched),
          side_effect_possible: Boolean(checkRes && checkRes.side_effect_possible),
          retry_safe: checkRes && checkRes.dispatched ? false : true,
        };
      }
      const postCheck = interferenceGuard.assertNoInterferenceAfterDispatch(baseline, checkRes);
      if (!postCheck.ok) {
        if (isDispatchedFailure) {
          // NEVER mask a dispatched uncertain/failed checkbox outcome (preserve errorCode/side_effect_possible/retry_safe=false!)
          pushStatusBestEffort(`Result: ${checkRes.errorCode || "outcome_unknown"}`);
          return {
            ...checkRes,
            concurrent_interference_detected: true,
          };
        }
        pushStatusBestEffort(`Blocked: ${postCheck.errorCode}`);
        return {
          ...checkRes,
          ok: false,
          verified: false,
          errorCode: postCheck.errorCode,
          error: postCheck.error || "Concurrent controller activity detected after dispatch.",
        };
      }
      pushStatusBestEffort(checkRes.ok ? "PASS: all 6 channels verified." : `Result: ${checkRes.errorCode || "unverified"}`);
      return checkRes;
    } finally {
      activeRunBaseline = null;
      activeRunInterferenceAborted = false;
      actionInFlight = false;
    }
  }

  /**
   * Handles real two-argument `onAction(intent, senderMeta)` callbacks from
   * `electronControlWindowFactory`, validating sender webContents, committed
   * mainFrame, generation, trustedManualEvent, and fixed 3-intent allowlist.
   */
  async function handleControlAction(intent, senderMeta) {
    if (disposed) {
      return { ok: false, errorCode: "menu_controller_disposed", dispatched: false };
    }
    if (!isBoundWindowAlive()) {
      return { ok: false, errorCode: invalidatedReason || "control_window_invalidated", dispatched: false };
    }
    if (!senderMeta || typeof senderMeta !== "object" || Array.isArray(senderMeta)) {
      return { ok: false, errorCode: "untrusted_control_sender", dispatched: false };
    }
    if (senderMeta.senderWebContentsId !== boundWindow.webContentsId) {
      return { ok: false, errorCode: "untrusted_control_sender", dispatched: false };
    }
    if (senderMeta.isMainFrame !== true || senderMeta.frameRoutingId !== boundWindow.mainFrameRoutingId) {
      return { ok: false, errorCode: "untrusted_control_frame", dispatched: false };
    }
    if (
      boundWindow.mainFrameProcessId !== null &&
      senderMeta.frameProcessId !== boundWindow.mainFrameProcessId
    ) {
      return { ok: false, errorCode: "untrusted_control_frame", dispatched: false };
    }
    if (senderMeta.windowInstanceSeq !== windowInstanceSeq || senderMeta.navigationGen !== navigationGen) {
      return { ok: false, errorCode: "stale_control_window_event", dispatched: false };
    }
    if (senderMeta.trustedManualEvent !== true) {
      return { ok: false, errorCode: "manual_user_trigger_required", dispatched: false };
    }
    if (typeof intent !== "string" || !ALLOWED_CONTROL_INTENTS.includes(intent)) {
      return { ok: false, errorCode: "forbidden_control_page_intent", dispatched: false };
    }

    if (intent === "stop") {
      return await stopAll({ reason: "control_page_stop_button" });
    }
    if (!harness) {
      return { ok: false, errorCode: "acceptance_session_not_ready", dispatched: false };
    }
    if (intent === "launch_target") {
      if (actionInFlight) {
        return { ok: false, errorCode: "concurrent_acceptance_in_progress", dispatched: false };
      }
      const idleCheck = interferenceGuard.captureIdleBaseline();
      if (!idleCheck.ok) {
        pushStatusBestEffort(`Blocked: ${idleCheck.errorCode}`);
        return { ok: false, errorCode: idleCheck.errorCode, error: idleCheck.error, dispatched: false };
      }
      const activeHarness = harness;
      actionInFlight = true;
      try {
        pushStatusBestEffort("Launching isolated AppKit target...");
        const res = await activeHarness.launchControlledTarget();
        if (disposed || harness !== activeHarness) {
          await stopHarnessAndTargetReliably(activeHarness, "session_invalidated_during_launch");
          return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated", dispatched: false };
        }
        pushStatusBestEffort(res.ok ? `Target ready (PID ${res.pid}).` : `Target launch failed: ${res.errorCode}`);
        return res;
      } finally {
        actionInFlight = false;
      }
    }
    return await runSingleCheckboxCheck({ userInitiated: true });
  }

  /**
   * Explicit manual entry point called ONLY from the macOS dev menu item click.
   * Rejects any extra parameters (no external target/auto overrides).
   */
  async function openFromManualMenuClick(triggerOpts) {
    if (!triggerOpts || typeof triggerOpts !== "object" || Array.isArray(triggerOpts)) {
      return {
        ok: false,
        errorCode: "manual_initiation_required",
        error: "Daily macOS yarn dev acceptance requires an explicit local manual menu click.",
      };
    }
    for (const key of Object.keys(triggerOpts)) {
      if (!ALLOWED_MANUAL_TRIGGER_KEYS.includes(key)) {
        return {
          ok: false,
          errorCode: "forbidden_manual_trigger_argument",
          error: `Unexpected manual trigger argument '${key}' is forbidden; target and scenario are strictly fixed.`,
        };
      }
    }
    if (triggerOpts.userInitiated !== true) {
      return {
        ok: false,
        errorCode: "manual_initiation_required",
        error: "Daily macOS yarn dev acceptance requires userInitiated === true.",
      };
    }
    if (disposed) {
      return { ok: false, errorCode: "menu_controller_disposed", error: "Acceptance menu controller has been disposed." };
    }
    if (isBoundWindowAlive()) {
      const focused = typeof boundWindow.focusExisting === "function" ? boundWindow.focusExisting() : false;
      return {
        ok: true,
        mode: "macos_yarn_dev_manual_menu",
        scenario_id: FIXED_SCENARIO_ID,
        already_open: true,
        focused_existing: Boolean(focused),
        action_in_flight: actionInFlight,
        web_contents_id: boundWindow.webContentsId,
        main_frame_routing_id: boundWindow.mainFrameRoutingId,
        window_instance_seq: windowInstanceSeq,
        navigation_gen: navigationGen,
        ephemeral_session: true,
        control_window_open: true,
      };
    }
    if (openingWindow || actionInFlight) {
      return { ok: false, errorCode: "concurrent_acceptance_in_progress", error: "Acceptance window or run is already in progress." };
    }

    if (process.platform !== "darwin") {
      return { ok: false, errorCode: "unsupported_platform", error: "Daily yarn dev manual menu acceptance is macOS (darwin) only." };
    }
    if (process.type !== "browser") {
      return { ok: false, errorCode: "main_process_required", error: "Daily yarn dev manual menu acceptance requires an Electron browser main process." };
    }
    if (!app || typeof app !== "object") {
      return { ok: false, errorCode: "invalid_electron_app", error: "Real Electron main-process app object is required." };
    }
    let actualIsPackaged;
    try {
      actualIsPackaged = app.isPackaged;
    } catch (_e) {
      return { ok: false, errorCode: "invalid_electron_app", error: "Unable to read app.isPackaged." };
    }
    if (actualIsPackaged !== false) {
      return { ok: false, errorCode: "packaged_build_forbidden", error: "Daily yarn dev manual acceptance is forbidden in packaged builds." };
    }
    if (!isStrictOfficialHostController(hostController)) {
      return { ok: false, errorCode: "invalid_host_controller", error: "Official ComputerUseController with live foreground and HUD observers is required." };
    }
    if (typeof BrowserWindow !== "function") {
      return { ok: false, errorCode: "browser_window_constructor_required", error: "Real Electron BrowserWindow constructor is required." };
    }
    if (!screen || typeof screen.getCursorScreenPoint !== "function") {
      return { ok: false, errorCode: "cursor_screen_api_required", error: "Real Electron screen.getCursorScreenPoint() is required." };
    }

    const idleCheck = interferenceGuard.captureIdleBaseline();
    if (!idleCheck.ok) {
      return {
        ok: false,
        errorCode: idleCheck.errorCode,
        error: idleCheck.error || "Shared ComputerUseController is busy or unreadable.",
      };
    }

    openingWindow = true;
    sessionGen += 1;
    const mySessionGen = sessionGen;
    const nextSeq = windowInstanceSeq + 1;
    const nextNavGen = navigationGen + 1;
    let lastActionPromise = null;

    const doOpen = async () => {
      if (activeCleanupPromise) {
        try { await activeCleanupPromise; } catch (_e) { /* ignore */ }
      }
      if (disposed || sessionGen !== mySessionGen) {
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }

      // 1. Async non-blocking OS-level `scripts/dev-app.cjs` run-* host identity verification
      const idRes = await verifyMacosYarnDevHostIdentity();
      if (disposed || sessionGen !== mySessionGen) {
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }
      if (!idRes.ok) {
        return {
          ok: false,
          errorCode: idRes.errorCode,
          error: idRes.error,
        };
      }

      // 2. Async non-blocking on-demand AppKit target build/integrity-verified reuse
      const buildRes = await ensureMacosAppKitTargetBuiltOnDemand({
        platform: "darwin",
        outputDir: DEFAULT_MACOS_TARGET_OUTPUT_DIR,
      });
      if (disposed || sessionGen !== mySessionGen) {
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }
      if (!buildRes.ok) {
        return {
          ok: false,
          errorCode: buildRes.errorCode,
          error: buildRes.error,
        };
      }

      // 3. Construct harness bound to SAME official hostController + locked fixed target spawner
      const focusProbe = createSessionFocusProbe();
      const cursorSampler = () => {
        const pt = screen.getCursorScreenPoint();
        if (!pt || typeof pt !== "object") return null;
        return { x: pt.x, y: pt.y };
      };
      const foregroundWindowSampler = async () => await hostController.readLiveForegroundWindowInternal();
      const lockedSpawner = createLockedFixedTargetSpawner(buildRes.binaryPath, buildRes.canonicalBinaryPath);

      const nextHarness = createOfflineCheckboxAcceptanceHarness({
        isPackaged: false,
        env: process.env,
        argv,
        platform: "darwin",
        liveExecutionRequested: false,
        yarnDevMenuMode: true,
        yarnDevIdentity: idRes.attestation,
        officialSwitchBound: true,
        hostController,
        targetExecutablePath: buildRes.binaryPath,
        spawnImpl: lockedSpawner,
        controlProcessPid: process.pid,
        focusProbe,
        cursorSampler,
        foregroundWindowSampler,
        onCountdownTick: (info) => {
          if (activeRunBaseline) {
            const c = interferenceGuard.assertNoInterferenceBeforeDispatch(activeRunBaseline);
            if (!c.ok) {
              activeRunInterferenceAborted = true;
              void Promise.resolve(nextHarness.emergencyStop("concurrent_controller_activity")).catch(() => {});
              return;
            }
          }
          if (info && typeof info.remainingMs === "number") {
            pushStatusBestEffort(`Hands off: settling (${info.remainingMs}ms)...`);
          }
        },
        settleCountdownMs,
        maxCooldownWaitMs,
        countdownPollIntervalMs,
        postDispatchBlurSettleMs,
        cursorPollIntervalMs,
        maxAllowedCursorDeltaPx,
        maxCursorSampleGapMs,
        targetReadyTimeoutMs,
        targetReadTimeoutMs,
        maxTargetLifetimeMs,
        shutdownGraceMs,
      });

      // 4. Open control window with EPHEMERAL non-persistent in-memory session (zero userData disk writes)
      const controlWindowFactory = createElectronControlWindowFactory({
        BrowserWindow,
        useEphemeralSession: true,
        loadTimeoutMs,
        bindAckTimeoutMs,
        probeTimeoutMs,
      });

      const opened = await controlWindowFactory({
        windowInstanceSeq: nextSeq,
        navigationGen: nextNavGen,
        onAction: (intent, meta) => {
          lastActionPromise = handleControlAction(intent, meta);
          return lastActionPromise;
        },
        onBlur: () => {
          hostWindowBlurCount += 1;
        },
        onInvalidated: (reason) => {
          if (sessionGen !== mySessionGen || windowInstanceSeq !== nextSeq || navigationGen !== nextNavGen) return;
          navigationGen += 1;
          invalidatedReason = reason || "control_window_invalidated";
          boundWindow = null;
          const staleHarness = harness;
          harness = null;
          if (staleHarness) {
            let trackedInvalidationCleanup = null;
            trackedInvalidationCleanup = stopHarnessAndTargetReliably(staleHarness, `control_window_invalidated:${invalidatedReason}`)
              .catch(() => {})
              .finally(() => staleHarness.dispose().catch(() => {}))
              .finally(() => {
                if (activeCleanupPromise === trackedInvalidationCleanup) {
                  activeCleanupPromise = null;
                }
              });
            activeCleanupPromise = trackedInvalidationCleanup;
          }
        },
      });

      if (disposed || sessionGen !== mySessionGen) {
        if (opened && opened.ok && typeof opened.closeAndCleanup === "function") {
          opened.closeAndCleanup("menu_controller_disposed");
        }
        await stopHarnessAndTargetReliably(nextHarness, "menu_controller_disposed");
        await nextHarness.dispose();
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }

      if (!opened || !opened.ok) {
        invalidatedReason = (opened && opened.errorCode) || "control_window_open_failed";
        await nextHarness.dispose();
        return {
          ok: false,
          errorCode: invalidatedReason,
          error: (opened && opened.error) || "Failed to open ephemeral acceptance control window.",
        };
      }

      windowInstanceSeq = nextSeq;
      navigationGen = nextNavGen;
      invalidatedReason = "";
      hostWindowBlurCount = 0;
      harness = nextHarness;
      boundWindow = opened;

      return {
        ok: true,
        mode: "macos_yarn_dev_manual_menu",
        scenario_id: FIXED_SCENARIO_ID,
        web_contents_id: boundWindow.webContentsId,
        main_frame_routing_id: boundWindow.mainFrameRoutingId,
        window_instance_seq: windowInstanceSeq,
        navigation_gen: navigationGen,
        target_reused: Boolean(buildRes.reused),
        target_built: Boolean(buildRes.built),
        ephemeral_session: true,
        control_window_open: true,
        getLastActionPromise: () => lastActionPromise,
      };
    };

    const p = doOpen();
    activeOpenPromise = p;
    try {
      return await p;
    } finally {
      if (activeOpenPromise === p) {
        activeOpenPromise = null;
      }
      openingWindow = false;
    }
  }

  /**
   * Stops and cleans up any active/opening session when the app hides (e.g. macOS Cmd+Q hide),
   * WITHOUT permanently disposing the controller so the user can manually reopen it later.
   */
  function closeSessionForHide(reason = "app_hidden") {
    if (disposed) {
      return Promise.resolve({ ok: true, already_disposed: true, target_closed_confirmed: true });
    }
    sessionGen += 1;
    navigationGen += 1;
    invalidatedReason = reason;

    const win = boundWindow;
    boundWindow = null;
    if (win && typeof win.closeAndCleanup === "function") {
      try { win.closeAndCleanup(reason); } catch (_e) { /* ignore */ }
    }

    const h = harness;
    harness = null;
    const prevOpen = activeOpenPromise;
    const prevCleanup = activeCleanupPromise;

    const cleanupWork = (async () => {
      if (prevCleanup) {
        try { await prevCleanup; } catch (_e) { /* ignore */ }
      }
      if (prevOpen) {
        try { await prevOpen; } catch (_e) { /* ignore */ }
      }
      let stopRes = { ok: true, stopped: true, target_closed_confirmed: true };
      if (h) {
        stopRes = await stopHarnessAndTargetReliably(h, reason);
        try { await h.dispose(); } catch (_e) { /* ignore */ }
      }
      return stopRes;
    })().catch(() => ({ ok: false, stopped: false, target_closed_confirmed: false, errorCode: "hide_cleanup_failed" }));

    let trackedCleanup = null;
    trackedCleanup = cleanupWork.finally(() => {
      if (activeCleanupPromise === trackedCleanup) {
        activeCleanupPromise = null;
      }
    });
    activeCleanupPromise = trackedCleanup;
    return trackedCleanup;
  }

  function hasPendingCleanupOrSession() {
    return Boolean(
      openingWindow ||
      actionInFlight ||
      isBoundWindowAlive() ||
      harness !== null ||
      activeOpenPromise !== null ||
      activeCleanupPromise !== null,
    );
  }

  async function dispose() {
    if (disposed) {
      return { ok: true, already_disposed: true, target_closed_confirmed: true, host_controller_preserved: true };
    }
    disposed = true;
    sessionGen += 1;
    navigationGen += 1;
    invalidatedReason = "menu_controller_disposed";

    const win = boundWindow;
    boundWindow = null;
    if (win && typeof win.closeAndCleanup === "function") {
      try { win.closeAndCleanup("menu_controller_disposed"); } catch (_e) { /* ignore */ }
    }

    if (activeOpenPromise) {
      try { await activeOpenPromise; } catch (_e) { /* ignore */ }
    }
    if (activeCleanupPromise) {
      try { await activeCleanupPromise; } catch (_e) { /* ignore */ }
    }

    const h = harness;
    harness = null;
    let stopRes = { ok: true, stopped: true, target_closed_confirmed: true };
    if (h) {
      stopRes = await stopHarnessAndTargetReliably(h, "menu_controller_disposed");
      await h.dispose();
    }
    return {
      ok: stopRes.target_closed_confirmed,
      disposed: true,
      target_closed_confirmed: stopRes.target_closed_confirmed,
      ...(stopRes.target_closed_confirmed ? {} : { errorCode: stopRes.errorCode, error: stopRes.error }),
      host_controller_preserved: true,
    };
  }

  return {
    mode: "macos_yarn_dev_manual_menu",
    scenarioId: FIXED_SCENARIO_ID,
    openFromManualMenuClick,
    closeSessionForHide,
    hasPendingCleanupOrSession,
    stopAll,
    dispose,
    getStatus: () => ({
      mode: "macos_yarn_dev_manual_menu",
      disposed,
      opening_window: openingWindow,
      action_in_flight: actionInFlight,
      control_window_open: isBoundWindowAlive(),
      harness_status: harness ? harness.getStatus() : null,
    }),
  };
}

/**
 * Minimal main-process host wrapper for FlopsDesktop/main.js.
 * Keeps main.js ultra-small while encapsulating:
 * - Unified eligibility gate (`canExposeMacosYarnDevMenu`)
 * - Lazy controller creation ONLY on explicit manual View menu click
 * - Safe, concise user feedback dialog on open failure (never leaks raw errors)
 * - Immediate stop & cleanup on Cmd+Q hide (reopenable afterwards)
 * - Bounded one-shot quit cleanup (<= 1000ms) before computerUse.destroy(),
 *   with ZERO delay when the acceptance menu was never used.
 */
function tryLoadDualYarnDevAdapter() {
  try {
    const mod = require("./dualYarnDevMenuAdapter");
    if (mod && typeof mod.createMacosDualYarnDevAcceptanceMenuController === "function") {
      return mod;
    }
  } catch (_e) {
    /* dual adapter optional; absence cleanly disables dual menu & multiSessionDirectUiEnabled */
  }
  return null;
}

function createMacosYarnDevMainProcessHost({
  app,
  BrowserWindow,
  screen,
  dialog = null,
  getMainWindow = null,
  getComputerUse,
  argv = process.argv,
  platform = process.platform,
  createMenuController = createMacosYarnDevAcceptanceMenuController,
  createDualMenuController = undefined,
} = {}) {
  const dualAdapterMod = createDualMenuController === undefined ? tryLoadDualYarnDevAdapter() : null;
  const resolvedCreateDualMenuController =
    typeof createDualMenuController === "function"
      ? createDualMenuController
      : (dualAdapterMod ? dualAdapterMod.createMacosDualYarnDevAcceptanceMenuController : null);

  let menuController = null;
  let dualMenuController = null;
  let quitCleanupPromise = null;
  let quitState = "idle"; // "idle" -> "pending" -> "done"
  let hideRequestedSeq = 0;
  let failureDialogInFlight = false;

  function isEligible() {
    return canExposeMacosYarnDevMenu({ app, argv, platform });
  }

  function supportsDualAcceptance() {
    return Boolean(isEligible() && typeof resolvedCreateDualMenuController === "function");
  }

  function isEligibleSheetParentWindow(win) {
    if (!win || typeof win !== "object") return false;
    try {
      if (typeof win.isDestroyed === "function" && win.isDestroyed()) return false;
      if (typeof win.isVisible === "function" && !win.isVisible()) return false;
      if (typeof win.isMinimized === "function" && win.isMinimized()) return false;
      return true;
    } catch (_e) {
      return false;
    }
  }

  function resolveSafeSheetParentWindow() {
    if (typeof getMainWindow === "function") {
      try {
        const mw = getMainWindow();
        if (isEligibleSheetParentWindow(mw)) return mw;
      } catch (_e) {
        /* ignore */
      }
    }
    return null;
  }

  function showSafeFailureDialogBestEffort(errorCode, title = "后台复选框验收") {
    const message = formatSafeMenuFailureNotice(errorCode);
    if (!dialog || typeof dialog.showMessageBox !== "function") return;
    if (failureDialogInFlight) return;
    const parentWin = resolveSafeSheetParentWindow();
    // Critical macOS safety invariant:
    // On darwin, parentless `dialog.showMessageBox(options)` (or a hidden/minimized parent window)
    // runs an app-modal `-[NSAlert runModal]` nested runloop on the main thread, which freezes
    // Electron's Node/libuv event loop and causes the loopback Computer Use HTTP bridge to time out.
    // ONLY attach an async non-blocking window sheet to a verified visible, non-minimized mainWindow;
    // when no eligible parent window exists on darwin, log the allowlisted notice non-blockingly instead.
    if (platform === "darwin" && !parentWin) {
      try {
        console.warn(`[checkbox-acceptance] ${title}: ${message}`);
      } catch (_e) {
        /* ignore */
      }
      return;
    }
    const opts = {
      type: "warning",
      title,
      message,
      buttons: ["确定"],
    };
    failureDialogInFlight = true;
    try {
      void Promise.resolve(
        parentWin ? dialog.showMessageBox(parentWin, opts) : dialog.showMessageBox(opts),
      )
        .catch(() => {})
        .finally(() => {
          failureDialogInFlight = false;
        });
    } catch (_e) {
      failureDialogInFlight = false;
    }
  }

  async function handleManualMenuClick() {
    if (!isEligible()) {
      showSafeFailureDialogBestEffort("unexpected_yarn_dev_executable_path");
      return { ok: false, errorCode: "unexpected_yarn_dev_executable_path" };
    }
    if (dualMenuController && dualMenuController.hasPendingCleanupOrSession()) {
      showSafeFailureDialogBestEffort("dual_acceptance_active");
      return { ok: false, errorCode: "dual_acceptance_active" };
    }
    const hostController = typeof getComputerUse === "function" ? getComputerUse() : null;
    if (!isStrictOfficialHostController(hostController)) {
      showSafeFailureDialogBestEffort("invalid_host_controller");
      return { ok: false, errorCode: "invalid_host_controller" };
    }
    if (!menuController) {
      try {
        menuController = createMenuController({
          app,
          BrowserWindow,
          screen,
          hostController,
          argv,
        });
      } catch (err) {
        const code = (err && typeof err.errorCode === "string" && err.errorCode) || "acceptance_open_failed";
        showSafeFailureDialogBestEffort(code);
        return { ok: false, errorCode: code };
      }
    }
    const startHideSeq = hideRequestedSeq;
    let res;
    try {
      res = await menuController.openFromManualMenuClick({ userInitiated: true });
    } catch (err) {
      res = {
        ok: false,
        errorCode: (err && typeof err.errorCode === "string" && err.errorCode) || "control_window_open_failed",
      };
    }
    if (!res || !res.ok) {
      const code = (res && res.errorCode) || "control_window_open_failed";
      const suppressedByHideOrQuit =
        hideRequestedSeq !== startHideSeq ||
        quitCleanupPromise !== null ||
        code === "menu_controller_disposed";
      if (!suppressedByHideOrQuit) {
        showSafeFailureDialogBestEffort(code);
      }
    }
    return res;
  }

  async function handleManualDualMenuClick() {
    if (!isEligible()) {
      showSafeFailureDialogBestEffort("unexpected_yarn_dev_executable_path", "双窗并发复选框验收");
      return { ok: false, errorCode: "unexpected_yarn_dev_executable_path" };
    }
    if (typeof resolvedCreateDualMenuController !== "function") {
      showSafeFailureDialogBestEffort("dual_adapter_unavailable", "双窗并发复选框验收");
      return { ok: false, errorCode: "dual_adapter_unavailable" };
    }
    if (menuController && menuController.hasPendingCleanupOrSession()) {
      showSafeFailureDialogBestEffort("single_acceptance_active", "双窗并发复选框验收");
      return { ok: false, errorCode: "single_acceptance_active" };
    }
    const hostController = typeof getComputerUse === "function" ? getComputerUse() : null;
    if (!isStrictOfficialHostController(hostController)) {
      showSafeFailureDialogBestEffort("invalid_host_controller", "双窗并发复选框验收");
      return { ok: false, errorCode: "invalid_host_controller" };
    }
    if (!dualMenuController) {
      try {
        dualMenuController = resolvedCreateDualMenuController({
          app,
          BrowserWindow,
          screen,
          hostController,
          argv,
          canOpenGuard: () => (
            menuController && menuController.hasPendingCleanupOrSession()
              ? { ok: false, errorCode: "single_acceptance_active" }
              : { ok: true }
          ),
        });
      } catch (err) {
        const code = (err && typeof err.errorCode === "string" && err.errorCode) || "acceptance_open_failed";
        showSafeFailureDialogBestEffort(code, "双窗并发复选框验收");
        return { ok: false, errorCode: code };
      }
    }
    const startHideSeq = hideRequestedSeq;
    let res;
    try {
      res = await dualMenuController.openFromManualMenuClick({ userInitiated: true });
    } catch (err) {
      res = {
        ok: false,
        errorCode: (err && typeof err.errorCode === "string" && err.errorCode) || "control_window_open_failed",
      };
    }
    if (!res || !res.ok) {
      const code = (res && res.errorCode) || "control_window_open_failed";
      const suppressedByHideOrQuit =
        hideRequestedSeq !== startHideSeq ||
        quitCleanupPromise !== null ||
        code === "menu_controller_disposed";
      if (!suppressedByHideOrQuit) {
        showSafeFailureDialogBestEffort(code, "双窗并发复选框验收");
      }
    }
    return res;
  }

  function getViewMenuItemSpec() {
    return createMacosYarnDevMenuItemSpec({
      label: DEFAULT_YARN_DEV_MENU_LABEL,
      onManualClick: () => handleManualMenuClick(),
    });
  }

  function getViewMenuItemSpecs() {
    const items = [getViewMenuItemSpec()];
    if (supportsDualAcceptance()) {
      items.push(
        createMacosYarnDevMenuItemSpec({
          label: DEFAULT_DUAL_YARN_DEV_MENU_LABEL,
          onManualClick: () => handleManualDualMenuClick(),
        }),
      );
    }
    return items;
  }

  function handleAppHide() {
    if (!menuController && !dualMenuController) return Promise.resolve({ ok: true, noop: true });
    hideRequestedSeq += 1;
    const tasks = [];
    if (menuController) tasks.push(Promise.resolve(menuController.closeSessionForHide("app_hidden")).catch(() => ({ ok: false })));
    if (dualMenuController) tasks.push(Promise.resolve(dualMenuController.closeSessionForHide("app_hidden")).catch(() => ({ ok: false })));
    return Promise.all(tasks).then((results) => ({
      ok: results.every((r) => r && r.ok !== false),
      results,
    }));
  }

  function needsQuitCleanup() {
    return Boolean(
      (menuController && menuController.hasPendingCleanupOrSession()) ||
      (dualMenuController && dualMenuController.hasPendingCleanupOrSession()),
    );
  }

  function runBoundedQuitCleanup(maxWaitMs = MAX_QUIT_CLEANUP_TIMEOUT_MS) {
    if (quitCleanupPromise) return quitCleanupPromise;
    if (!menuController && !dualMenuController) {
      return Promise.resolve({ ok: true, noop: true, timed_out: false });
    }
    const boundedMs = Math.min(
      MAX_QUIT_CLEANUP_TIMEOUT_MS,
      Math.max(10, Number.isFinite(Number(maxWaitMs)) ? Number(maxWaitMs) : MAX_QUIT_CLEANUP_TIMEOUT_MS),
    );
    const singleCtrl = menuController;
    const dualCtrl = dualMenuController;
    quitCleanupPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (out) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(out);
      };
      const timer = setTimeout(() => {
        finish({ ok: false, timed_out: true, errorCode: "quit_cleanup_timeout" });
      }, boundedMs);
      const disposeTasks = [];
      if (singleCtrl) disposeTasks.push(Promise.resolve().then(() => singleCtrl.dispose()));
      if (dualCtrl) disposeTasks.push(Promise.resolve().then(() => dualCtrl.dispose()));
      Promise.all(disposeTasks)
        .then((results) => finish({ ok: results.every((r) => Boolean(r && r.ok)), timed_out: false, results }))
        .catch(() => finish({ ok: false, timed_out: false, errorCode: "quit_cleanup_error" }));
    });
    return quitCleanupPromise;
  }

  function interceptBeforeForceQuit(event, triggerQuit) {
    if (quitState === "done") return false;
    if (quitState === "pending") {
      try { event?.preventDefault?.(); } catch (_e) { /* ignore */ }
      return true;
    }
    if (!needsQuitCleanup()) {
      quitState = "done";
      return false;
    }
    quitState = "pending";
    try { event?.preventDefault?.(); } catch (_e) { /* ignore */ }
    runBoundedQuitCleanup(MAX_QUIT_CLEANUP_TIMEOUT_MS).finally(() => {
      quitState = "done";
      try {
        if (typeof triggerQuit === "function") triggerQuit();
      } catch (_e) {
        /* ignore */
      }
    });
    return true;
  }

  return {
    isEligible,
    supportsDualAcceptance,
    getViewMenuItemSpec,
    getViewMenuItemSpecs,
    handleManualMenuClick,
    handleManualDualMenuClick,
    handleAppHide,
    needsQuitCleanup,
    runBoundedQuitCleanup,
    interceptBeforeForceQuit,
  };
}

module.exports = {
  DEFAULT_YARN_DEV_MENU_LABEL,
  DEFAULT_DUAL_YARN_DEV_MENU_LABEL,
  MAX_QUIT_CLEANUP_TIMEOUT_MS,
  SAFE_MENU_FAILURE_MESSAGES,
  ALLOWED_MENU_CONTROLLER_OPTIONS,
  formatSafeMenuFailureNotice,
  canExposeMacosYarnDevMenu,
  createMacosYarnDevMenuItemSpec,
  createYarnDevConcurrentInterferenceGuard,
  createMacosYarnDevAcceptanceMenuController,
  createMacosYarnDevMainProcessHost,
};
