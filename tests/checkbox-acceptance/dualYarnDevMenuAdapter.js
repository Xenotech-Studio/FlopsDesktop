"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  isUntrustedTmpPath,
  isRawElectronExecutable,
} = require("./harnessCore");
const {
  verifyMacosYarnDevHostIdentity,
} = require("./macosYarnDevIdentity");
const {
  DEFAULT_MACOS_TARGET_OUTPUT_DIR,
  MACOS_DUAL_APPKIT_TARGET_BINARY_NAME,
  ensureMacosDualAppKitTargetBuiltOnDemand,
} = require("./macosTargetBuilder");
const {
  createElectronControlWindowFactory,
} = require("./electronControlWindowFactory");
const {
  DUAL_FIXED_SCENARIO_ID,
  createDualCheckboxAcceptanceHarness,
} = require("./dualCheckboxAcceptanceHarness");

// ============================================================================
// Daily macOS `yarn dev` Dual-Target Concurrent Acceptance Menu Adapter
// - Side-effect-free on import and construction (zero codesign/swiftc/window).
// - All work runs ONLY after explicit local manual menu click.
// - Fixed non-/tmp dual AppKit target binary built on demand from repo Swift
//   sources (DualTargetProtocol.swift + DualAppKitTargetMain.swift).
// - Reuses the host's SAME official ComputerUseController (never auto-enables
//   master switch, never destroys controller, never relaxes 6-gate / overlap /
//   takeover / HUD standards).
// - Strict single-window / dual-window mutual exclusion via host coordinator.
// ============================================================================

const DEFAULT_DUAL_YARN_DEV_MENU_LABEL = "双窗并发复选框验收…";

const ALLOWED_DUAL_CONTROL_INTENTS = Object.freeze([
  "launch_targets",
  "start_quiet_round",
  "start_takeover_round",
  "stop",
]);

const ALLOWED_DUAL_MENU_CONTROLLER_OPTIONS = Object.freeze([
  "app",
  "BrowserWindow",
  "screen",
  "hostController",
  "argv",
  "canOpenGuard",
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
  "takeoverHumanReadyWaitMs",
  "takeoverTimeoutMs",
]);

const ALLOWED_MANUAL_TRIGGER_KEYS = Object.freeze([
  "userInitiated",
]);

function isStrictNonNegSafeInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isStrictOfficialDualHostController(ctrl) {
  return Boolean(
    ctrl &&
    typeof ctrl === "object" &&
    typeof ctrl.getStateSnapshot === "function" &&
    typeof ctrl.bindTrustedDirectUiSession === "function" &&
    typeof ctrl.unbindTrustedDirectUiSession === "function" &&
    typeof ctrl.executeScopedDirectUiCheckbox === "function" &&
    typeof ctrl.cancelScopedDirectUiSession === "function" &&
    typeof ctrl.readLiveForegroundWindowInternal === "function" &&
    typeof ctrl.getHudObservationInternal === "function" &&
    typeof ctrl.readMonotonicClockInternal === "function" &&
    typeof ctrl.getScopedDirectUiSnapshotInternal === "function",
  );
}

/**
 * Locked spawner that ONLY launches the exact verified fixed repo dual-target binary
 * (`FlopsDesktop/build/checkbox-acceptance-target/flops-macos-dual-checkbox-target-appkit`)
 * with zero CLI arguments. Rejects /tmp, symlinks, raw Electron, or arbitrary paths.
 */
function createLockedFixedDualTargetSpawner(expectedBinaryPath, expectedCanonicalBinaryPath) {
  const expectedResolved = path.resolve(expectedBinaryPath);
  const expectedCanonical = path.resolve(expectedCanonicalBinaryPath);
  const fixedDirResolved = path.resolve(DEFAULT_MACOS_TARGET_OUTPUT_DIR);
  const fixedPathExpected = path.join(fixedDirResolved, MACOS_DUAL_APPKIT_TARGET_BINARY_NAME);

  return function spawnLockedFixedDualTarget(executablePath, args, opts = {}) {
    if (
      typeof executablePath !== "string" ||
      path.resolve(executablePath) !== expectedResolved ||
      expectedResolved !== fixedPathExpected
    ) {
      const err = new Error("Refused to spawn non-fixed dual acceptance target executable.");
      err.errorCode = "untrusted_target_binary";
      throw err;
    }
    if (Array.isArray(args) && args.length > 0) {
      const err = new Error("Fixed dual acceptance target binary accepts zero CLI arguments.");
      err.errorCode = "forbidden_target_arguments";
      throw err;
    }
    if (isUntrustedTmpPath(expectedResolved) || isRawElectronExecutable(expectedResolved)) {
      const err = new Error("Refused untrusted /tmp or raw Electron dual target binary.");
      err.errorCode = "untrusted_target_binary";
      throw err;
    }
    const st = fs.lstatSync(expectedResolved);
    const real = fs.realpathSync(expectedResolved);
    if (!st || st.isSymbolicLink() || !st.isFile() || real !== expectedCanonical) {
      const err = new Error("Fixed dual acceptance target binary failed non-symlink canonical check.");
      err.errorCode = "symlink_substitution_forbidden";
      throw err;
    }
    return spawn(expectedResolved, [], {
      env: opts && opts.env ? opts.env : {},
      stdio: ["pipe", "pipe", "ignore"],
    });
  };
}

const DUAL_UI_PREFIX = "__DUAL_UI_V2__:";
const DUAL_RES_PREFIX = "__DUAL_RES_V2__:";

function encodeDualUiState(payload) {
  return `${DUAL_UI_PREFIX}${JSON.stringify(payload)}`;
}

function encodeDualResult(payload) {
  return `${DUAL_RES_PREFIX}${JSON.stringify(payload)}`;
}

function formatSecondsApprox(ms) {
  const sec = Math.max(0.1, Math.round((Number(ms) || 0) / 100) / 10);
  return Number.isInteger(sec) ? String(sec) : sec.toFixed(1);
}

const SAFE_DIAG_STATUS_SET = new Set(["passed", "failed", "unverified"]);

const SAFE_DIAGNOSTIC_CODES = new Set([
  // Native & controller checkbox / Direct-UI error codes
  "window_not_found",
  "window_ambiguous",
  "target_not_found",
  "target_ambiguous",
  "target_search_truncated",
  "target_window_conflict",
  "unsupported_control",
  "control_disabled",
  "unsupported_checkbox_state",
  "expected_checked_mismatch",
  "checkbox_state_mismatch",
  "target_mismatch",
  "pre_state_mismatch",
  "post_state_mismatch",
  "outcome_unknown",
  "dispatch_failed",
  "dispatch_error_effect_observed",
  "accessibility_denied",
  "input_listener_unavailable",
  "listener_fault",
  "session_locked",
  "secure_input_active",
  "operation_timeout",
  "control_busy",
  "cancelled",
  "interrupted_by_user",
  "user_preempted",
  "user_cooldown_active",
  "human_window_priority",
  "human_keyboard_conservative_pause",
  "pointer_target_window_unknown",
  "foreground_window_unavailable",
  "takeover_signal_unavailable",
  "takeover_signal_overflow",
  "takeover_signal_evidence_inconsistent",
  "computer_use_not_enabled",
  "multi_session_direct_ui_disabled",
  "experimental_direct_ui_disabled",
  "independent_direct_ui_unsupported",
  "hud_emergency_stop_unavailable",
  "hud_cross_display_conflict",
  "stale_frame_generation",
  "session_frame_mismatch",
  "binding_not_found",
  "binding_invalidated",
  "backend_error",
  "native_exception",
  "unsupported_operation",
  "invalid_arguments",
  "missing_target_identity",
  "invalid_target_identity",
  // Dual harness / overlap / readback codes
  "dual_quiet_round_failed",
  "dual_quiet_round_unverified",
  "dual_takeover_round_failed",
  "dual_takeover_round_unverified",
  "single_action_count_mismatch",
  "ax_perform_press_path_not_observed",
  "ax_perform_press_returned_false",
  "target_action_intervals_non_overlapping",
  "target_interval_non_positive_or_invalid",
  "target_state_unavailable",
  "clock_source_missing_or_invalid",
  "clock_source_mismatch",
  "target_post_read_failed",
  "controlled_target_unavailable",
  "controlled_target_exited",
  "controlled_target_stopped",
  "target_read_timeout",
  "target_stdin_write_failed",
  "invalid_state_frame",
  "dual_targets_not_ready",
  "targets_not_launched",
  "target_not_ready",
  "target_not_unchecked",
  "initial_action_count_nonzero",
  "initial_target_state_invalid",
  "keyboard_focus_unverified",
  "keyboard_focus_failed",
  "control_window_not_foreground",
  "control_window_not_focused",
  "input_not_focused",
  "focus_lost_during_countdown",
  "cancelled_by_focus_loss",
  "cancelled_by_focus_change",
  "cancelled_by_user_input",
  "cancelled_by_new_user_input",
  "cancelled_by_stop",
  "cancelled_by_close",
  "cancelled_by_disable",
  "cancelled_by_revoke",
  "cancelled_by_target_disconnect",
  "cooldown_wait_timeout",
  "cursor_displacement_exceeded",
  "missing_in_dispatch_cursor_samples",
  "missing_phased_cursor_samples",
  "cursor_sample_gap_exceeded",
  "hud_not_shown_during_run",
  "hud_label_not_matched_for_window",
  "real_hud_window_unavailable",
  "hud_window_visibility_signal_unavailable",
  "per_window_hud_evidence_unavailable",
  "takeover_ready_wait_timeout",
  "missing_human_input_on_a",
  "human_input_not_observed",
  "concurrent_controller_activity",
  "concurrent_acceptance_in_progress",
  "control_page_stop_button",
  "no_result",
]);

const SAFE_DIAGNOSTIC_STAGES = new Set([
  "harness_precheck_fg",
  "js_pre_hud_fg",
  "js_pre_dispatch_drain_fg",
  "js_signal_fg_keyboard",
  "js_signal_fg_pointer",
  "native_signal_fg",
  "native_worker_focused_app",
  "native_exclusive_focused_app",
]);

const SAFE_DIAGNOSTIC_AX_ERRORS = new Set([
  "kAXErrorFailure",
  "kAXErrorIllegalArgument",
  "kAXErrorInvalidUIElement",
  "kAXErrorInvalidUIElementObserver",
  "kAXErrorCannotComplete",
  "kAXErrorAttributeUnsupported",
  "kAXErrorActionUnsupported",
  "kAXErrorNotificationUnsupported",
  "kAXErrorNotImplemented",
  "kAXErrorAPIDisabled",
  "kAXErrorNoValue",
  "kAXErrorParameterizedAttributeUnsupported",
  "kAXErrorNotEnoughPrecision",
  "ax_syswide_null",
  "ax_focused_app_bad_type",
  "ax_focused_app_pid_invalid",
  "ax_novalue_tracker_uninstalled",
  "ax_novalue_tracker_empty",
  "ax_novalue_own_not_active",
  "ax_novalue_ext_frontmost_unconfirmed",
  "ax_novalue_target_frontmost_unreadable",
  "ax_novalue_focus_raced",
]);

function sanitizeDiagStatus(val) {
  return typeof val === "string" && SAFE_DIAG_STATUS_SET.has(val) ? val : "未知";
}

function sanitizeDiagCode(val, { allowNone = false } = {}) {
  if ((val === null || val === undefined || val === "") && allowNone) return "无";
  return typeof val === "string" && SAFE_DIAGNOSTIC_CODES.has(val) ? val : "未知";
}

function sanitizeDiagStage(val) {
  return typeof val === "string" && SAFE_DIAGNOSTIC_STAGES.has(val) ? val : "";
}

function sanitizeDiagAxError(val) {
  if (typeof val !== "string") return "";
  if (SAFE_DIAGNOSTIC_AX_ERRORS.has(val)) return val;
  if (/^kAXError\(-?\d{1,8}\)$/.test(val)) return val;
  return "";
}

function sanitizeActionCountDelta(val) {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 && val <= 1000
    ? String(val)
    : "未知";
}

function sanitizeCheckedState(val) {
  if (val === true) return "已勾";
  if (val === false) return "未勾";
  return "未知";
}

function sanitizeBoolTri(val) {
  if (val === true) return "true";
  if (val === false) return "false";
  return "未知";
}

function formatSafeCheckboxSideDetail(slot, cb) {
  if (!cb || typeof cb !== "object" || Array.isArray(cb)) {
    return `${slot}侧：状态=未知，计数增量=未知，回读=未知，控制器ok=未知，错误码=未知`;
  }
  const st = sanitizeDiagStatus(cb.status);
  const delta = sanitizeActionCountDelta(cb.action_count_delta);
  const afterChecked = sanitizeCheckedState(cb.after_checked);
  const ctrlOk = st === "passed" ? "true" : sanitizeBoolTri(cb.controller_ok);
  const errCode = st === "passed"
    ? "无"
    : sanitizeDiagCode(cb.controller_error_code != null ? cb.controller_error_code : cb.reason);
  const stage = st === "passed" ? "" : sanitizeDiagStage(cb.diagnostic_stage);
  const axErr = st === "passed" ? "" : sanitizeDiagAxError(cb.diagnostic_ax_error);
  const stageSuffix = stage ? `，阶段=${stage}` : "";
  const axSuffix = axErr ? `，AX=${axErr}` : "";
  return `${slot}侧：状态=${st}，计数增量=${delta}，回读=${afterChecked}，控制器ok=${ctrlOk}，错误码=${errCode}${stageSuffix}${axSuffix}`;
}

function describeQuietSideFailure(slot, cb) {
  if (cb && typeof cb.action_count_delta === "number" && cb.action_count_delta === 0) {
    return `${slot} 侧未完成勾选（计数为 0，未证实已操作）`;
  }
  return `${slot} 侧复选框勾选或回读核验未通过`;
}

function humanizeDualFailureReason(code, res, kind, takeoverReadyMs) {
  const c = String(code || "");
  if (c === "computer_use_not_enabled" || c === "cancelled_by_disable" || c === "cancelled_by_revoke") {
    return {
      summary: "桌面控制开关未开启或已关闭。",
      nextStep: "请先在设置页手动开启「桌面控制」开关，再点「打开 A、B 窗口」重试。",
      recommended: "launch",
    };
  }
  if (c === "targets_not_launched" || c === "controlled_target_unavailable" || c === "target_not_ready" || c === "controlled_target_exited") {
    return {
      summary: "A、B 测试窗口尚未打开或已关闭。",
      nextStep: "请先点「打开 A、B 窗口」，等两个测试窗出现后再开始测试。",
      recommended: "launch",
    };
  }
  if (
    c === "target_not_unchecked" ||
    c === "pre_state_mismatch" ||
    c === "expected_checked_mismatch" ||
    c === "initial_action_count_nonzero"
  ) {
    return {
      summary: "测试窗口已经被勾选过了，需要恢复未勾状态。",
      nextStep: "请先点「重开 A、B 窗口」恢复未勾，再继续测试。",
      recommended: "launch",
    };
  }
  if (
    c === "control_window_not_focused" ||
    c === "input_not_focused" ||
    c === "keyboard_focus_failed" ||
    c === "focus_lost_during_countdown" ||
    c === "cancelled_by_focus_loss"
  ) {
    return {
      summary: "测试过程中本窗口不在前台或失去了输入焦点。",
      nextStep: "请点击本测试窗口保持它在前台，再重试。",
      recommended: kind === "takeover" ? "takeover" : "quiet",
    };
  }
  if (
    c === "cancelled_by_user_input" ||
    c === "user_preempted" ||
    c === "user_cooldown_active" ||
    c === "cursor_displacement_exceeded"
  ) {
    return {
      summary: "检测到你在测试期间动了鼠标或键盘。",
      nextStep: "测「同时勾选」时请松开鼠标和键盘，可点「重开 A、B 窗口」后重试。",
      recommended: "launch",
    };
  }
  if (c === "cancelled_by_stop" || c === "control_page_stop_button") {
    return {
      summary: "已手动停止本次测试（桌面控制总开关未关闭）。",
      nextStep: "点「打开 A、B 窗口」可随时重新开始。",
      recommended: "launch",
    };
  }
  if (
    c === "takeover_ready_wait_timeout" ||
    c === "operation_timeout" ||
    c === "missing_human_input_on_a" ||
    c === "human_input_not_observed"
  ) {
    const sec = formatSecondsApprox(takeoverReadyMs);
    return {
      summary: `提示后约 ${sec} 秒内未检测到点击左边 A 窗口空白处，本次未执行勾选。`,
      nextStep: "请点「重开 A、B 窗口」，再点「测我来接手」，看到蓝色提示后立刻点左边 A 窗口空白处一次。",
      recommended: "launch",
    };
  }
  if (c === "concurrent_controller_activity" || c === "concurrent_acceptance_in_progress") {
    return {
      summary: "当前有其他桌面控制任务正在进行。",
      nextStep: "请等当前操作结束后再点按钮重试。",
      recommended: null,
    };
  }
  if (c === "listener_fault" || c === "input_listener_unavailable") {
    return {
      summary: "系统输入监听暂时不可用，已安全暂停。",
      nextStep: "请在设置页关闭再重新开启「桌面控制」，然后重试。",
      recommended: "launch",
    };
  }

  // Inspect structured check failure/unverified reasons for plain Chinese explanation
  if (kind === "quiet" && res && res.checks) {
    const cA = res.checks.target_a_six_gates || {};
    const cB = res.checks.target_b_six_gates || {};
    const cbA = cA.checkbox_state && typeof cA.checkbox_state === "object" ? cA.checkbox_state : null;
    const cbB = cB.checkbox_state && typeof cB.checkbox_state === "object" ? cB.checkbox_state : null;
    const ov = res.checks.target_action_interval_overlap || {};

    const aPassed = cbA?.status === "passed";
    const bPassed = cbB?.status === "passed";
    const aFailed = cbA?.status === "failed";
    const bFailed = cbB?.status === "failed";

    // Priority 1: Truthful A/B checkbox_state reporting — NEVER claim "A、B 均已操作" unless BOTH sides passed,
    // and NEVER conflate missing/unverified evidence with confirmed failure!
    if (aFailed && bFailed) {
      const bothZero = cbA.action_count_delta === 0 && cbB.action_count_delta === 0;
      return {
        summary: bothZero
          ? "A、B 两侧均未完成勾选（计数均为 0，未证实已操作）。"
          : "A、B 两侧复选框勾选或回读核验均未通过。",
        nextStep: "请展开下方技术详情查看 A、B 错误码，排查后点「重开 A、B 窗口」重试。",
        recommended: "launch",
      };
    }
    if (aFailed && bPassed) {
      return {
        summary: `${describeQuietSideFailure("A", cbA)}，B 侧已完成单次勾选。`,
        nextStep: "请展开下方技术详情查看 A 侧错误码，点「重开 A、B 窗口」后重试。",
        recommended: "launch",
      };
    }
    if (bFailed && aPassed) {
      return {
        summary: `A 侧已完成单次勾选，${describeQuietSideFailure("B", cbB)}。`,
        nextStep: "请展开下方技术详情查看 B 侧错误码，点「重开 A、B 窗口」后重试。",
        recommended: "launch",
      };
    }
    if (aFailed && !bPassed) {
      return {
        summary: `${describeQuietSideFailure("A", cbA)}，B 侧结果未知（缺少回读证据）。`,
        nextStep: "请展开下方技术详情查看原因，勿假定未证侧已生效，可点「重开 A、B 窗口」重试。",
        recommended: "launch",
      };
    }
    if (bFailed && !aPassed) {
      return {
        summary: `A 侧结果未知（缺少回读证据），${describeQuietSideFailure("B", cbB)}。`,
        nextStep: "请展开下方技术详情查看原因，勿假定未证侧已生效，可点「重开 A、B 窗口」重试。",
        recommended: "launch",
      };
    }
    if (!aPassed || !bPassed) {
      let summary = "A、B 两侧复选框状态未知（缺少回读证据，未证实已操作）。";
      if (aPassed && !bPassed) {
        summary = "A 侧已完成单次勾选，B 侧复选框状态未知（缺少回读证据）。";
      } else if (!aPassed && bPassed) {
        summary = "A 侧复选框状态未知（缺少回读证据），B 侧已完成单次勾选。";
      }
      return {
        summary,
        nextStep: "结果未证实，请展开技术详情查看原因，勿假定操作已生效，可点「重开 A、B 窗口」重试。",
        recommended: "launch",
      };
    }

    // Priority 2: Both A & B checkbox_state passed -> inspect focus, pointer, non-activation, and overlap
    if (cA.keyboard_focus?.status === "failed" || cA.control_foreground?.status === "failed") {
      return {
        summary: "测试过程中本窗口失去了前台或输入焦点。",
        nextStep: "请点「重开 A、B 窗口」，保持本窗口在前台后再测「测同时勾选」。",
        recommended: "launch",
      };
    }
    if (cA.pointer_displacement?.status === "failed" || cB.pointer_displacement?.status === "failed") {
      return {
        summary: "检测到鼠标发生了移动，未能证明无干扰勾选。",
        nextStep: "请点「重开 A、B 窗口」，点「测同时勾选」后松开鼠标再试。",
        recommended: "launch",
      };
    }
    if (cA.target_non_activation?.status === "failed" || cB.target_non_activation?.status === "failed") {
      return {
        summary: "A 或 B 测试窗口抢占了前台。",
        nextStep: "可点「重开 A、B 窗口」重试，并展开下方技术详情反馈。",
        recommended: "launch",
      };
    }
    if (ov.status && ov.status !== "passed") {
      if (ov.reason === "target_action_intervals_non_overlapping") {
        return {
          summary: "A、B 均已完成单次勾选，但未能证实两者在同一时刻重叠执行。",
          nextStep: "请点「重开 A、B 窗口」再测一次「测同时勾选」。",
          recommended: "launch",
        };
      }
      return {
        summary: "A、B 均已完成单次勾选，但未能取得有效的并发重叠证据（结果未证）。",
        nextStep: "请展开下方技术详情查看重叠判据，可点「重开 A、B 窗口」重试。",
        recommended: "launch",
      };
    }
    return {
      summary: "有核验条件未确认通过（结果未证）。",
      nextStep: "请点「重开 A、B 窗口」重试，或展开技术详情查看原因。",
      recommended: "launch",
    };
  }

  if (kind === "takeover" && res && res.checks) {
    const g1 = res.checks.human_input_on_a_non_control_before_dispatch || {};
    const g2 = res.checks.target_a_undispatched_no_action || {};
    const g3 = res.checks.target_b_single_action_verified || {};
    if (g1.status !== "passed") {
      const sec = formatSecondsApprox(takeoverReadyMs);
      return {
        summary: `未在约 ${sec} 秒内检测到点在左边 A 窗口的空白处。`,
        nextStep: "请点「重开 A、B 窗口」重试，看到蓝色提示后再点左边 A 窗口空白处一次（别点方框）。",
        recommended: "launch",
      };
    }
    if (g2.status !== "passed") {
      return {
        summary: "你接手后 A 窗口仍发生了勾选动作（可能点到了方框或拦截滞后）。",
        nextStep: "请点「重开 A、B 窗口」重试，注意只点 A 窗口空白处，别点方框。",
        recommended: "launch",
      };
    }
    if (g3.status !== "passed") {
      return {
        summary: "A 已停住，但 B 窗口未按预期完成单次后台勾选。",
        nextStep: "请点「重开 A、B 窗口」重试，或展开技术详情查看原因。",
        recommended: "launch",
      };
    }
  }

  return {
    summary: "本次测试未能完成或结果未确认。",
    nextStep: "请点「重开 A、B 窗口」后重试，或展开技术详情查看原因。",
    recommended: "launch",
  };
}

const SAFE_AX_PRESS_ROUTES = new Set([
  "button",
  "cell",
  "button_action",
  "cell_action",
  "button_deferred_click",
  "cell_deferred_click",
  "button_action_deferred_click",
  "cell_action_deferred_click",
]);

function sanitizeAxPressRoute(val) {
  return typeof val === "string" && SAFE_AX_PRESS_ROUTES.has(val) ? val : "";
}

function sanitizeSignedNsString(val) {
  const s = typeof val === "bigint" ? val.toString() : (typeof val === "string" ? val.trim() : (typeof val === "number" && Number.isSafeInteger(val) ? String(val) : ""));
  return /^-?[0-9]{1,20}$/.test(s) ? s : "";
}

function formatSafeOverlapDiagSuffix(ov) {
  if (!ov || typeof ov !== "object") return "";
  const parts = [];
  const rA = sanitizeAxPressRoute(ov.target_a_route);
  const rB = sanitizeAxPressRoute(ov.target_b_route);
  if (rA || rB) parts.push(`route=${rA || "?"}/${rB || "?"}`);
  const dA = sanitizeSignedNsString(ov.target_a_duration_ns);
  const dB = sanitizeSignedNsString(ov.target_b_duration_ns);
  if (dA && dB) parts.push(`dur_ns=${dA}/${dB}`);
  const ovNs = sanitizeSignedNsString(ov.overlap_ns);
  if (ovNs) parts.push(`overlap_ns=${ovNs}`);
  const wOvNs = sanitizeSignedNsString(ov.worker_concurrency_diagnostic?.overlap_ns);
  if (wOvNs) parts.push(`worker_ov_ns=${wOvNs}`);
  return parts.length > 0 ? ` [${parts.join(", ")}]` : "";
}

function formatQuietRoundVerdictPayload(res, takeoverReadyMs) {
  if (!res || typeof res !== "object") {
    return encodeDualResult({ summary: "未通过：未收到测试结果。", detail: "errorCode=no_result", tone: "warn" });
  }
  if (res.ok === true && res.verified === true) {
    const ov = res.checks?.target_action_interval_overlap;
    const ovNs = ov && ov.overlap_ns ? ov.overlap_ns : "0";
    const hudNote = res.checks?.target_a_six_gates?.hud_visibility?.delivery_stage === "ipc_sent"
      ? "HUD 已确认主进程 IPC 发送（渲染绘制未独立回执）"
      : "HUD 已核验";
    return encodeDualResult({
      summary: "通过：A、B 同时完成勾选，鼠标和输入焦点都未被打断。",
      detail: `通过（PASS）\nA/B 各自 6 项全过\n靶端 AXPress 正交叠：${ovNs} ns\n${hudNote}`,
      tone: "ok",
    });
  }
  const code = sanitizeDiagCode(res.errorCode || "dual_quiet_round_unverified");
  const human = humanizeDualFailureReason(res.errorCode || "dual_quiet_round_unverified", res, "quiet", takeoverReadyMs);
  const cA = res.checks?.target_a_six_gates;
  const cB = res.checks?.target_b_six_gates;
  const ov = res.checks?.target_action_interval_overlap;
  const lines = [`未通过（${code}）`];
  if (res.checks && typeof res.checks === "object") {
    lines.push(formatSafeCheckboxSideDetail("A", cA?.checkbox_state));
    lines.push(formatSafeCheckboxSideDetail("B", cB?.checkbox_state));
    if (ov && typeof ov === "object") {
      const ovStatus = sanitizeDiagStatus(ov.status);
      const ovReason = ov.reason != null ? sanitizeDiagCode(ov.reason) : "";
      lines.push(`重叠判据：${ovStatus}${ovReason ? ` (${ovReason})` : ""}${formatSafeOverlapDiagSuffix(ov)}`);
    }
  }
  return encodeDualResult({
    summary: `未通过：${human.summary}`,
    detail: lines.join("\n"),
    tone: "warn",
  });
}

function formatTakeoverRoundVerdictPayload(res, takeoverReadyMs) {
  if (!res || typeof res !== "object") {
    return encodeDualResult({ summary: "未通过：未收到测试结果。", detail: "errorCode=no_result", tone: "warn" });
  }
  if (res.ok === true && res.verified === true) {
    const lead = res.checks?.human_input_on_a_non_control_before_dispatch?.lead_before_abort_cutoff_ns || "?";
    return encodeDualResult({
      summary: "通过：你接手后 A 立刻停住未勾，B 仍自动完成且未抢焦点。",
      detail: `通过（PASS）\nA 派发前拦截且零动作（提前 ${lead} ns）\nB 单次完成、未激活、未抢焦点、无 AI 鼠标回波`,
      tone: "ok",
    });
  }
  const code = res.errorCode || "dual_takeover_round_unverified";
  const human = humanizeDualFailureReason(code, res, "takeover", takeoverReadyMs);
  const g1 = res.checks?.human_input_on_a_non_control_before_dispatch;
  const g2 = res.checks?.target_a_undispatched_no_action;
  const g3 = res.checks?.target_b_single_action_verified;
  const detail = [
    g1 ? `A真人输入:${g1.status}${g1.reason ? `(${g1.reason})` : ""}` : "",
    g2 ? `A零派发:${g2.status}${g2.reason ? `(${g2.reason})` : ""}` : "",
    g3 ? `B单次达标:${g3.status}` : "",
  ].filter(Boolean).join(" | ");
  return encodeDualResult({
    summary: `未通过：${human.summary}`,
    detail: `未通过（${code}）${detail ? `\n${detail}` : ""}`,
    tone: "warn",
  });
}

function createMacosDualYarnDevAcceptanceMenuController(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    const err = new Error("createMacosDualYarnDevAcceptanceMenuController requires an explicit options object.");
    err.errorCode = "invalid_menu_controller_options";
    throw err;
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_DUAL_MENU_CONTROLLER_OPTIONS.includes(key)) {
      const err = new Error(`Forbidden option '${key}' in macOS dual yarn dev manual menu controller.`);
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
    canOpenGuard = null,
    loadTimeoutMs = 5000,
    bindAckTimeoutMs = 1500,
    probeTimeoutMs = 1000,
    settleCountdownMs = 2200,
    maxCooldownWaitMs = 3500,
    countdownPollIntervalMs = 50,
    postDispatchBlurSettleMs = 120,
    cursorPollIntervalMs = 15,
    maxAllowedCursorDeltaPx = 0.5,
    maxCursorSampleGapMs = 150,
    targetReadyTimeoutMs = 5000,
    targetReadTimeoutMs = 1500,
    maxTargetLifetimeMs = 60000,
    shutdownGraceMs = 600,
    takeoverHumanReadyWaitMs = 1500,
    takeoverTimeoutMs = 3000,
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
  let activeOpenPromise = null;
  let activeCleanupPromise = null;
  let stopGen = 0;
  let activeRunToken = 0;
  let activeRunStopGen = 0;
  let activeRunKind = "";
  let targetsState = "none"; // "none" | "fresh" | "used"
  let quietPassedOnce = false;
  let takeoverPassedOnce = false;

  function isBoundWindowAlive() {
    return Boolean(boundWindow && typeof boundWindow.isAlive === "function" && boundWindow.isAlive());
  }

  function readHostWindowFocused() {
    return Boolean(isBoundWindowAlive() && boundWindow.isFocused());
  }

  function pushStatusBestEffort(payload) {
    if (!isBoundWindowAlive()) return;
    try {
      if (typeof payload === "string") {
        boundWindow.setStatusText(payload);
      } else if (typeof boundWindow.setStatus === "function") {
        boundWindow.setStatus(payload);
      } else if (payload && typeof payload.text === "string") {
        boundWindow.setStatusText(payload.text);
      }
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

  function checkControllerIdleForDual() {
    if (!isStrictOfficialDualHostController(hostController)) {
      return { ok: false, errorCode: "invalid_host_controller", error: "Official multi-session ComputerUseController is required." };
    }
    let snap;
    let scopedSnap;
    try {
      snap = hostController.getStateSnapshot();
      scopedSnap = hostController.getScopedDirectUiSnapshotInternal();
    } catch (_e) {
      return { ok: false, errorCode: "controller_state_unverifiable", error: "Unable to read ComputerUseController state." };
    }
    if (!snap || typeof snap !== "object" || typeof snap.control_state !== "string") {
      return { ok: false, errorCode: "controller_state_unverifiable", error: "Invalid ComputerUseController state snapshot." };
    }
    if (!scopedSnap || scopedSnap.enabled !== true) {
      return {
        ok: false,
        errorCode: "multi_session_direct_ui_disabled",
        error: "Internal multiSessionDirectUiEnabled is not active on this controller.",
      };
    }
    if (snap.control_state === "injecting" || (scopedSnap.active_ops_count || 0) > 0 || (scopedSnap.draining_targets_count || 0) > 0) {
      return {
        ok: false,
        errorCode: "concurrent_controller_activity",
        error: "Shared ComputerUseController is currently busy with another active operation.",
      };
    }
    return { ok: true, snap, scopedSnap };
  }

  async function stopDualHarnessAndTargetsReliably(targetHarness, reason) {
    if (!targetHarness) {
      return {
        ok: true,
        stopped: true,
        target_closed_confirmed: true,
        reason,
      };
    }
    let stopRes = null;
    try {
      stopRes = await targetHarness.stopAllTargetsAndBindings(reason);
    } catch (_e) {
      stopRes = { ok: false, target_closed_confirmed: false, errorCode: "target_stop_failed" };
    }
    const targetClosedConfirmed = Boolean(stopRes && stopRes.ok === true && stopRes.target_closed_confirmed !== false);
    if (!targetClosedConfirmed) {
      return {
        ok: false,
        stopped: false,
        target_closed_confirmed: false,
        errorCode: (stopRes && stopRes.errorCode) || "graceful_shutdown_timeout",
        error: "Dual controlled targets exit could not be confirmed.",
        reason,
        stop_result: stopRes,
      };
    }
    return {
      ok: true,
      stopped: true,
      target_closed_confirmed: true,
      reason,
      stop_result: stopRes,
    };
  }

  function pushUiState(uiState, extras = {}) {
    pushStatusBestEffort({
      text: encodeDualUiState(uiState),
      ...extras,
    });
  }

  function currentLaunchButtonLabel() {
    return targetsState === "none" ? "打开 A、B 窗口" : "重开 A、B 窗口";
  }

  async function stopAll({ reason = "manual_stop" } = {}) {
    const myStopGen = ++stopGen;
    targetsState = "none";
    pushUiState({
      phase: "stopping",
      tone: "wait",
      running: true,
      recommended: null,
      launchLabel: "打开 A、B 窗口",
      nextStep: "正在停止本次测试，请稍候…",
      status: "正在停止本次测试并关闭 A、B 窗口…",
      detail: `stop_requested reason=${reason}`,
    });
    const res = await stopDualHarnessAndTargetsReliably(harness, reason);
    if (disposed || stopGen !== myStopGen) {
      return res;
    }
    if (res.target_closed_confirmed) {
      pushUiState({
        phase: "stopped",
        tone: "info",
        running: false,
        recommended: "launch",
        launchLabel: "打开 A、B 窗口",
        nextStep: "已停止本次测试（桌面控制总开关未关闭）。点「打开 A、B 窗口」可重新开始。",
        status: "已停止，A、B 测试窗口已关闭（桌面控制总开关未关闭）。",
        detail: `stopped reason=${reason} target_closed_confirmed=true`,
      });
    } else {
      pushUiState({
        phase: "stopped",
        tone: "warn",
        running: false,
        recommended: "launch",
        launchLabel: "打开 A、B 窗口",
        nextStep: "已请求停止测试，但测试窗口退出未完全确认。可稍候再点「打开 A、B 窗口」。",
        status: "已请求停止本次测试，测试窗口退出未完全确认。",
        detail: `stop_unconfirmed reason=${reason} errorCode=${res.errorCode || "timeout"}`,
      });
    }
    return res;
  }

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
    if (typeof intent !== "string" || !ALLOWED_DUAL_CONTROL_INTENTS.includes(intent)) {
      return { ok: false, errorCode: "forbidden_control_page_intent", dispatched: false };
    }

    if (intent === "stop") {
      return await stopAll({ reason: "control_page_stop_button" });
    }
    if (!harness) {
      pushUiState({
        phase: "error",
        tone: "warn",
        running: false,
        recommended: "launch",
        launchLabel: currentLaunchButtonLabel(),
        nextStep: "测试台尚未就绪，请关闭后重新打开。",
        status: "测试台尚未就绪，无法开始。",
        detail: "errorCode=acceptance_session_not_ready",
      });
      return { ok: false, errorCode: "acceptance_session_not_ready", dispatched: false };
    }
    if (actionInFlight) {
      return { ok: false, errorCode: "concurrent_acceptance_in_progress", dispatched: false };
    }

    const idleCheck = checkControllerIdleForDual();
    if (!idleCheck.ok) {
      const human = humanizeDualFailureReason(idleCheck.errorCode, null, "launch", takeoverHumanReadyWaitMs);
      pushUiState({
        phase: "error",
        tone: "warn",
        running: false,
        recommended: human.recommended,
        launchLabel: currentLaunchButtonLabel(),
        nextStep: human.nextStep,
        status: human.summary,
        detail: `rejected errorCode=${idleCheck.errorCode}`,
      });
      return { ok: false, errorCode: idleCheck.errorCode, error: idleCheck.error, dispatched: false };
    }

    const activeHarness = harness;
    const myStopGen = stopGen;
    const myRunToken = ++activeRunToken;
    activeRunStopGen = myStopGen;
    activeRunKind = intent;
    actionInFlight = true;
    const isCurrentRun = () => (
      !disposed &&
      stopGen === myStopGen &&
      activeRunToken === myRunToken &&
      harness === activeHarness
    );

    try {
      if (intent === "launch_targets") {
        pushUiState({
          phase: "launching",
          tone: "wait",
          running: true,
          recommended: null,
          launchLabel: currentLaunchButtonLabel(),
          nextStep: "正在打开左侧 A、B 两个测试窗口，请稍候…",
          status: "正在打开 A、B 测试窗口…",
          detail: "launching dual AppKit targets A & B",
        });
        const res = await activeHarness.launchDualTargetsAndBind();
        if (disposed || harness !== activeHarness) {
          await stopDualHarnessAndTargetsReliably(activeHarness, "session_invalidated_during_launch");
          return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated", dispatched: false };
        }
        if (!isCurrentRun()) {
          await stopDualHarnessAndTargetsReliably(activeHarness, "stopped_during_launch");
          return { ok: false, errorCode: "cancelled_by_stop", dispatched: false };
        }
        if (res.ok) {
          targetsState = "fresh";
          const recommendTakeover = quietPassedOnce && !takeoverPassedOnce;
          pushUiState({
            phase: "ready",
            tone: "info",
            running: false,
            recommended: recommendTakeover ? "takeover" : "quiet",
            launchLabel: "重开 A、B 窗口",
            nextStep: recommendTakeover
              ? "A、B 已恢复未勾！点「测我来接手」，先等蓝色提示再点左边 A 窗口空白处一次。"
              : "A、B 测试窗口已打开！点「测同时勾选」，然后松开鼠标和键盘等待完成。",
            status: "A、B 测试窗口已就绪（均为未勾选）。",
            detail: `targets_ready A(pid=${res.targets.A.pid}, wid=${res.targets.A.window_id}) B(pid=${res.targets.B.pid}, wid=${res.targets.B.window_id})`,
          });
        } else {
          targetsState = "none";
          const human = humanizeDualFailureReason(res.errorCode, res, "launch", takeoverHumanReadyWaitMs);
          pushUiState({
            phase: "error",
            tone: "warn",
            running: false,
            recommended: "launch",
            launchLabel: "打开 A、B 窗口",
            nextStep: human.nextStep,
            status: `打开测试窗口失败：${human.summary}`,
            detail: `launch_failed errorCode=${res.errorCode || "launch_failed"}`,
          });
        }
        return res;
      }

      if (intent === "start_quiet_round") {
        pushUiState({
          phase: "running_quiet",
          tone: "wait",
          running: true,
          recommended: null,
          launchLabel: currentLaunchButtonLabel(),
          nextStep: "请松开鼠标和键盘，不要移动，等待 A、B 同时勾选完成…",
          status: "正在准备「测同时勾选」，请松开鼠标和键盘…",
          detail: "quiet_round started",
        });
        const res = await activeHarness.runQuietOverlapRound();
        if (!isCurrentRun()) {
          return res;
        }
        if (res.ok && res.verified) {
          targetsState = "used";
          quietPassedOnce = true;
          pushUiState(
            {
              phase: "done",
              tone: "ok",
              running: false,
              recommended: "launch",
              launchLabel: "重开 A、B 窗口",
              nextStep: takeoverPassedOnce
                ? "两项测试全部通过！可关闭本窗口，或点「重开 A、B 窗口」再测一次。"
                : "「测同时勾选」已通过！点「重开 A、B 窗口」恢复未勾，再测「测我来接手」。",
              status: "测同时勾选通过：A、B 同时完成勾选，光标和输入焦点未受打扰。",
              detail: `quiet_round PASS overlap_ns=${res.checks?.target_action_interval_overlap?.overlap_ns || "0"}`,
            },
            { quietResultText: formatQuietRoundVerdictPayload(res, takeoverHumanReadyWaitMs) },
          );
        } else {
          if (targetsState === "fresh" && res.checks?.target_a_six_gates?.checkbox_state?.actual_checked === true) {
            targetsState = "used";
          }
          const human = humanizeDualFailureReason(res.errorCode, res, "quiet", takeoverHumanReadyWaitMs);
          const safeCode = sanitizeDiagCode(res.errorCode || "dual_quiet_round_unverified");
          const preStage = sanitizeDiagStage(res.diagnostic_stage);
          const cbA = res.checks?.target_a_six_gates?.checkbox_state;
          const cbB = res.checks?.target_b_six_gates?.checkbox_state;
          const detailLines = [`quiet_round errorCode=${safeCode}${preStage ? ` stage=${preStage}` : ""}`];
          if (res.checks && typeof res.checks === "object") {
            detailLines.push(formatSafeCheckboxSideDetail("A", cbA));
            detailLines.push(formatSafeCheckboxSideDetail("B", cbB));
          }
          pushUiState(
            {
              phase: "error",
              tone: "warn",
              running: false,
              recommended: human.recommended,
              launchLabel: currentLaunchButtonLabel(),
              nextStep: human.nextStep,
              status: `测同时勾选未通过：${human.summary}`,
              detail: detailLines.join("\n"),
            },
            { quietResultText: formatQuietRoundVerdictPayload(res, takeoverHumanReadyWaitMs) },
          );
        }
        return res;
      }

      // intent === "start_takeover_round"
      const secApprox = formatSecondsApprox(takeoverHumanReadyWaitMs);
      pushUiState({
        phase: "preparing_takeover",
        tone: "wait",
        running: true,
        recommended: null,
        launchLabel: currentLaunchButtonLabel(),
        nextStep: "正在准备，请先别点，等这里出现“现在点左边 A 窗口”提示…",
        status: "正在准备接手测试，请先等待提示…",
        detail: `takeover_round preparing (human_ready_wait=${Math.round(takeoverHumanReadyWaitMs)}ms, total_budget=${Math.round(takeoverTimeoutMs)}ms)`,
      });
      const res = await activeHarness.runTakeoverRound({
        human_ready_wait_ms: takeoverHumanReadyWaitMs,
        timeout_ms: takeoverTimeoutMs,
        onProtectedWindowEntered: ({ humanReadyWaitMs }) => {
          // Stop priority: never display late click prompt after stop / disposal / invalidation!
          if (!isCurrentRun()) return;
          const waitSec = formatSecondsApprox(humanReadyWaitMs);
          pushUiState({
            phase: "takeover_act_now",
            tone: "action",
            running: true,
            recommended: null,
            launchLabel: currentLaunchButtonLabel(),
            nextStep: `现在点左边 A 窗口的空白处一次，别点方框（约 ${waitSec} 秒）`,
            status: `现在点左边 A 窗口的空白处一次，别点方框（约 ${waitSec} 秒）`,
            detail: `已进入双保护窗口（${Math.round(humanReadyWaitMs)}ms 内，总预算 ${Math.round(takeoverTimeoutMs)}ms）`,
          });
        },
      });
      if (!isCurrentRun()) {
        return res;
      }
      if (res.ok && res.verified) {
        targetsState = "used";
        takeoverPassedOnce = true;
        pushUiState(
          {
            phase: "done",
            tone: "ok",
            running: false,
            recommended: quietPassedOnce ? null : "launch",
            launchLabel: "重开 A、B 窗口",
            nextStep: quietPassedOnce
              ? "两项测试全部通过！可以关闭本窗口，或点「重开 A、B 窗口」再测一次。"
              : "「测我来接手」已通过！点「重开 A、B 窗口」恢复未勾，再测「测同时勾选」。",
            status: "测我来接手通过：A 立刻停住未勾，B 自动完成且未抢焦点。",
            detail: `takeover_round PASS lead_ns=${res.checks?.human_input_on_a_non_control_before_dispatch?.lead_before_abort_cutoff_ns || "?"} (${secApprox}s window)`,
          },
          { takeoverResultText: formatTakeoverRoundVerdictPayload(res, takeoverHumanReadyWaitMs) },
        );
      } else {
        if (targetsState === "fresh" && res.checks?.target_b_single_action_verified?.status === "passed") {
          targetsState = "used";
        }
        const human = humanizeDualFailureReason(res.errorCode, res, "takeover", takeoverHumanReadyWaitMs);
        pushUiState(
          {
            phase: "error",
            tone: "warn",
            running: false,
            recommended: human.recommended,
            launchLabel: currentLaunchButtonLabel(),
            nextStep: human.nextStep,
            status: `测我来接手未通过：${human.summary}`,
            detail: `takeover_round errorCode=${res.errorCode || "dual_takeover_round_unverified"}`,
          },
          { takeoverResultText: formatTakeoverRoundVerdictPayload(res, takeoverHumanReadyWaitMs) },
        );
      }
      return res;
    } catch (err) {
      if (isCurrentRun()) {
        const code = (err && typeof err.errorCode === "string" && err.errorCode) || "unexpected_acceptance_error";
        pushUiState({
          phase: "error",
          tone: "warn",
          running: false,
          recommended: "launch",
          launchLabel: currentLaunchButtonLabel(),
          nextStep: "测试遇到意外错误，请点「重开 A、B 窗口」重试。",
          status: "测试遇到意外错误，已安全中止。",
          detail: `exception errorCode=${code}`,
        });
      }
      return { ok: false, errorCode: (err && err.errorCode) || "unexpected_acceptance_error", dispatched: false };
    } finally {
      if (activeRunToken === myRunToken) {
        activeRunKind = "";
      }
      actionInFlight = false;
    }
  }

  async function openFromManualMenuClick(triggerOpts) {
    if (!triggerOpts || typeof triggerOpts !== "object" || Array.isArray(triggerOpts)) {
      return {
        ok: false,
        errorCode: "manual_initiation_required",
        error: "Dual macOS yarn dev acceptance requires an explicit local manual menu click.",
      };
    }
    for (const key of Object.keys(triggerOpts)) {
      if (!ALLOWED_MANUAL_TRIGGER_KEYS.includes(key)) {
        return {
          ok: false,
          errorCode: "forbidden_manual_trigger_argument",
          error: `Unexpected manual trigger argument '${key}' is forbidden; targets and scenario are strictly fixed.`,
        };
      }
    }
    if (triggerOpts.userInitiated !== true) {
      return {
        ok: false,
        errorCode: "manual_initiation_required",
        error: "Dual macOS yarn dev acceptance requires userInitiated === true.",
      };
    }
    if (disposed) {
      return { ok: false, errorCode: "menu_controller_disposed", error: "Dual acceptance menu controller has been disposed." };
    }
    if (typeof canOpenGuard === "function") {
      const guardRes = canOpenGuard();
      if (guardRes && guardRes.ok === false) {
        return {
          ok: false,
          errorCode: guardRes.errorCode || "single_acceptance_active",
          error: guardRes.error || "Single-window acceptance is currently active; close it first.",
        };
      }
    }
    if (isBoundWindowAlive()) {
      const focused = typeof boundWindow.focusExisting === "function" ? boundWindow.focusExisting() : false;
      return {
        ok: true,
        mode: "macos_yarn_dev_dual_manual_menu",
        scenario_id: DUAL_FIXED_SCENARIO_ID,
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
      return { ok: false, errorCode: "concurrent_acceptance_in_progress", error: "Dual acceptance window or run is already in progress." };
    }
    if (process.platform !== "darwin") {
      return { ok: false, errorCode: "unsupported_platform", error: "Dual yarn dev manual menu acceptance is macOS (darwin) only." };
    }
    if (process.type !== "browser") {
      return { ok: false, errorCode: "main_process_required", error: "Dual yarn dev manual menu acceptance requires an Electron browser main process." };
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
      return { ok: false, errorCode: "packaged_build_forbidden", error: "Dual yarn dev manual acceptance is forbidden in packaged builds." };
    }
    if (!isStrictOfficialDualHostController(hostController)) {
      return {
        ok: false,
        errorCode: "invalid_host_controller",
        error: "Official ComputerUseController with independent scoped Direct-UI and monotonic clock APIs is required.",
      };
    }
    if (typeof BrowserWindow !== "function") {
      return { ok: false, errorCode: "browser_window_constructor_required", error: "Real Electron BrowserWindow constructor is required." };
    }
    if (!screen || typeof screen.getCursorScreenPoint !== "function") {
      return { ok: false, errorCode: "cursor_screen_api_required", error: "Real Electron screen.getCursorScreenPoint() is required." };
    }

    const idleCheck = checkControllerIdleForDual();
    if (!idleCheck.ok) {
      return idleCheck;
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
        return { ok: false, errorCode: idRes.errorCode, error: idRes.error };
      }

      // 2. Async non-blocking on-demand fixed dual AppKit target build (non-/tmp repo path)
      const buildRes = await ensureMacosDualAppKitTargetBuiltOnDemand({
        platform: "darwin",
        outputDir: DEFAULT_MACOS_TARGET_OUTPUT_DIR,
      });
      if (disposed || sessionGen !== mySessionGen) {
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }
      if (!buildRes.ok) {
        return { ok: false, errorCode: buildRes.errorCode, error: buildRes.error };
      }

      // 3. Construct dual acceptance harness bound to SAME official hostController + locked fixed dual spawner
      const focusProbe = createSessionFocusProbe();
      const cursorSampler = () => {
        const pt = screen.getCursorScreenPoint();
        if (!pt || typeof pt !== "object") return null;
        return { x: pt.x, y: pt.y };
      };
      const lockedSpawner = createLockedFixedDualTargetSpawner(buildRes.binaryPath, buildRes.canonicalBinaryPath);

      let nextHarness;
      try {
        nextHarness = createDualCheckboxAcceptanceHarness({
          mode: "live",
          allowLiveRun: true,
          platform: "darwin",
          isPackaged: false,
          executablePath: process.execPath,
          targetExecutablePath: buildRes.binaryPath,
          hostController,
          hostAttestation: idRes.attestation,
          controlProcessPid: process.pid,
          spawnImpl: lockedSpawner,
          focusProbe,
          cursorSampler,
          onCountdownTick: (info) => {
            if (!actionInFlight || activeRunKind !== "start_quiet_round" || stopGen !== activeRunStopGen) return;
            if (info && typeof info.remainingMs === "number") {
              const sec = formatSecondsApprox(info.remainingMs);
              pushUiState({
                phase: "running_quiet",
                tone: "wait",
                running: true,
                recommended: null,
                launchLabel: currentLaunchButtonLabel(),
                nextStep: `请松开鼠标和键盘，还有约 ${sec} 秒开始同时勾选…`,
                status: `请保持松开鼠标和键盘（剩余约 ${sec} 秒）…`,
                detail: `quiet_countdown remainingMs=${Math.round(info.remainingMs)}`,
              });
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
      } catch (err) {
        return {
          ok: false,
          errorCode: (err && typeof err.errorCode === "string" && err.errorCode) || "dual_harness_init_failed",
          error: (err && err.message) || "Failed to initialize dual acceptance harness.",
        };
      }

      // 4. Open 3rd control window with EPHEMERAL non-persistent in-memory session
      const controlWindowFactory = createElectronControlWindowFactory({
        BrowserWindow,
        profile: "dual",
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
            trackedInvalidationCleanup = stopDualHarnessAndTargetsReliably(staleHarness, `control_window_invalidated:${invalidatedReason}`)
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
        await stopDualHarnessAndTargetsReliably(nextHarness, "menu_controller_disposed");
        await nextHarness.dispose();
        return { ok: false, errorCode: disposed ? "menu_controller_disposed" : "control_window_invalidated" };
      }

      if (!opened || !opened.ok) {
        invalidatedReason = (opened && opened.errorCode) || "control_window_open_failed";
        await nextHarness.dispose();
        return {
          ok: false,
          errorCode: invalidatedReason,
          error: (opened && opened.error) || "Failed to open ephemeral dual acceptance control window.",
        };
      }

      windowInstanceSeq = nextSeq;
      navigationGen = nextNavGen;
      invalidatedReason = "";
      hostWindowBlurCount = 0;
      targetsState = "none";
      quietPassedOnce = false;
      takeoverPassedOnce = false;
      harness = nextHarness;
      boundWindow = opened;

      return {
        ok: true,
        mode: "macos_yarn_dev_dual_manual_menu",
        scenario_id: DUAL_FIXED_SCENARIO_ID,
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
        stopRes = await stopDualHarnessAndTargetsReliably(h, reason);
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
      stopRes = await stopDualHarnessAndTargetsReliably(h, "menu_controller_disposed");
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
    mode: "macos_yarn_dev_dual_manual_menu",
    scenarioId: DUAL_FIXED_SCENARIO_ID,
    openFromManualMenuClick,
    closeSessionForHide,
    hasPendingCleanupOrSession,
    stopAll,
    dispose,
    getStatus: () => ({
      mode: "macos_yarn_dev_dual_manual_menu",
      disposed,
      opening_window: openingWindow,
      action_in_flight: actionInFlight,
      control_window_open: isBoundWindowAlive(),
      harness_status: harness ? harness.getStatus() : null,
    }),
  };
}

function formatQuietRoundVerdictText(res) {
  const raw = formatQuietRoundVerdictPayload(res, 1500);
  try {
    return JSON.parse(raw.slice(DUAL_RES_PREFIX.length)).summary;
  } catch (_e) {
    return raw;
  }
}

function formatTakeoverRoundVerdictText(res) {
  const raw = formatTakeoverRoundVerdictPayload(res, 1500);
  try {
    return JSON.parse(raw.slice(DUAL_RES_PREFIX.length)).summary;
  } catch (_e) {
    return raw;
  }
}

module.exports = {
  DEFAULT_DUAL_YARN_DEV_MENU_LABEL,
  ALLOWED_DUAL_CONTROL_INTENTS,
  ALLOWED_DUAL_MENU_CONTROLLER_OPTIONS,
  isStrictOfficialDualHostController,
  createLockedFixedDualTargetSpawner,
  humanizeDualFailureReason,
  formatQuietRoundVerdictText,
  formatTakeoverRoundVerdictText,
  formatQuietRoundVerdictPayload,
  formatTakeoverRoundVerdictPayload,
  createMacosDualYarnDevAcceptanceMenuController,
};
