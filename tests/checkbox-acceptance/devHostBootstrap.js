"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  ACCEPTANCE_ENV_FLAG,
  FORBIDDEN_CLI_FLAGS,
  isUntrustedTmpPath,
  isRawElectronExecutable,
} = require("./harnessCore");
const {
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
  verifyMacosDevAcceptHostIdentity,
} = require("./macosDevHostIdentity");
const {
  createElectronControlWindowFactory,
} = require("./electronControlWindowFactory");
const {
  createDevHostCheckboxAcceptanceAdapter,
} = require("./devHostAdapter");

// ============================================================================
// macOS Dev-Accept Single-Entry Host Bootstrap (Side-Effect-Free Library ONLY)
// - ZERO side effects at module load: no direct Electron module import, no CLI entrypoint,
//   no auto-launch, no window creation, no target spawn, no settings/file writes.
// - Consolidates:
//     1. Pre-initialization isolation contract check (for future authorized
//        main.js wiring BEFORE default userData / SingletonLock / Core 18300 /
//        dev-app-update.yml / tray / floatBall / globalShortcut side effects);
//     2. Unforgeable live macOS main-process identity verification
//        (verifyMacosDevAcceptHostIdentity(), pinned Team ID 9WLTK2DC27);
//     3. Trusted Electron 45 control-window factory (createElectronControlWindowFactory);
//     4. Dev-host acceptance adapter bound to the official ComputerUseController
//        and visible HUD (NEVER auto-enables the master switch).
// - Fail-closed on ANY missing, ambiguous, non-main-process, packaged, or
//   unisolated condition. Caller overrides for identity/team/isPackaged/mock are
//   strictly rejected.
// ============================================================================

const ALLOWED_BOOTSTRAP_OPTION_KEYS = Object.freeze([
  "app",
  "BrowserWindow",
  "screen",
  "hostController",
  "targetExecutablePath",
  "defaultUserDataDir",
  "resumeDisabled",
  "officialSwitchBound",
  "env",
  "argv",
  "loadTimeoutMs",
  "bindAckTimeoutMs",
  "probeTimeoutMs",
]);

function isSharedDefaultUserDataDirStrict(dirPath) {
  const s = String(dirPath || "").replace(/\\/g, "/").toLowerCase();
  if (!s) return true;
  return (
    s.includes("/application support/electron") ||
    s.includes("/application support/flopsdesktop") ||
    s.includes("/appdata/roaming/electron") ||
    s.includes("/appdata/roaming/flopsdesktop")
  );
}

function hasPathTraversal(p) {
  return String(p || "").replace(/\\/g, "/").split("/").includes("..");
}

function findForbiddenCliFlag(argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (const raw of list) {
    const token = String(raw || "").trim();
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_CLI_FLAGS.includes(flag.toLowerCase())) {
      return flag;
    }
  }
  return null;
}

function readIsolatedUserDataSwitch(app, argv) {
  if (app && app.commandLine && typeof app.commandLine.getSwitchValue === "function") {
    try {
      const val = app.commandLine.getSwitchValue("user-data-dir");
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    } catch (_e) {
      return "";
    }
  }
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i] || "").trim();
    if (token.startsWith("--user-data-dir=")) {
      return token.slice("--user-data-dir=".length).trim();
    }
    if (token === "--user-data-dir" && i + 1 < list.length) {
      return String(list[i + 1] || "").trim();
    }
  }
  return "";
}

/**
 * Pure read-only pre-initialization isolation check intended for future authorized
 * main.js wiring BEFORE any top-level side effect runs (specifically before
 * settings.readWindowCloseSetting(), dev-app-update.yml writes, app.setName("FlopsDesktop"),
 * app.requestSingleInstanceLock(), browserView bridge, python_core runtime port 18300,
 * tray, floatBall, or globalShortcut registration).
 *
 * Returns { ok: false, errorCode, error } on ANY missing/ambiguous condition.
 * Performs ZERO filesystem/process/Electron mutations.
 */
function evaluateMacosPreInitIsolation({
  platform = process.platform,
  processType = process.type,
  isPackaged,
  env = process.env,
  argv = [],
  userDataDir = "",
  cliUserDataDirSwitch = "",
  defaultUserDataDir = "",
  resumeDisabled = false,
} = {}) {
  if (platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "macOS dev-host acceptance bootstrap is strictly macOS (darwin) only.",
    };
  }
  if (processType !== "browser") {
    return {
      ok: false,
      errorCode: "main_process_required",
      error: "macOS dev-host acceptance bootstrap may ONLY run in a real Electron browser main process (process.type === 'browser').",
    };
  }
  if (isPackaged !== false) {
    return {
      ok: false,
      errorCode: isPackaged === true ? "packaged_build_forbidden" : "invalid_electron_app",
      error: "macOS dev-host acceptance bootstrap requires verified unpackaged Electron main process (app.isPackaged === false).",
    };
  }
  if (!env || typeof env !== "object" || env[ACCEPTANCE_ENV_FLAG] !== "1") {
    return {
      ok: false,
      errorCode: "test_build_flag_required",
      error: `Explicit ${ACCEPTANCE_ENV_FLAG}=1 dev acceptance flag is required.`,
    };
  }
  const badFlag = findForbiddenCliFlag(argv);
  if (badFlag) {
    return {
      ok: false,
      errorCode: "forbidden_cli_argument",
      error: `CLI argument '${badFlag}' is strictly forbidden.`,
    };
  }

  const trimmedUserData = typeof userDataDir === "string" ? userDataDir.trim() : "";
  const trimmedCliUserData = typeof cliUserDataDirSwitch === "string" ? cliUserDataDirSwitch.trim() : "";
  if (
    !trimmedUserData ||
    !path.isAbsolute(trimmedUserData) ||
    hasPathTraversal(trimmedUserData) ||
    isSharedDefaultUserDataDirStrict(trimmedUserData) ||
    isUntrustedTmpPath(trimmedUserData)
  ) {
    return {
      ok: false,
      errorCode: "missing_isolated_user_data",
      error: "Isolated non-default, non-/tmp absolute userData directory is required before main process initialization.",
    };
  }
  if (
    !trimmedCliUserData ||
    !path.isAbsolute(trimmedCliUserData) ||
    hasPathTraversal(trimmedCliUserData) ||
    path.resolve(trimmedCliUserData) !== path.resolve(trimmedUserData)
  ) {
    return {
      ok: false,
      errorCode: "user_data_dir_switch_mismatch",
      error: "Process must be launched with explicit --user-data-dir matching app.getPath('userData') so SingletonLock and settings are isolated before startup.",
    };
  }
  if (
    typeof defaultUserDataDir === "string" &&
    defaultUserDataDir.trim() &&
    path.resolve(trimmedUserData) === path.resolve(defaultUserDataDir.trim())
  ) {
    return {
      ok: false,
      errorCode: "missing_isolated_user_data",
      error: "Isolated userData directory MUST NOT equal the default FlopsDesktop userData directory.",
    };
  }
  if (resumeDisabled !== true) {
    return {
      ok: false,
      errorCode: "macos_resume_not_disabled",
      error: "macOS Resume/state restoration must be explicitly disabled.",
    };
  }
  return {
    ok: true,
    isolatedUserDataDir: path.resolve(trimmedUserData),
  };
}

function validateBoundOfficialControllerWithHud(hostController) {
  if (
    !hostController ||
    typeof hostController !== "object" ||
    typeof hostController.getStateSnapshot !== "function" ||
    typeof hostController.experimentalSetCheckboxState !== "function" ||
    typeof hostController.cancelActiveInput !== "function" ||
    typeof hostController.getBridgeInfo !== "function" ||
    typeof hostController.readLiveForegroundWindowInternal !== "function" ||
    typeof hostController.getHudObservationInternal !== "function"
  ) {
    return {
      ok: false,
      errorCode: "invalid_host_controller",
      error: "Bootstrap requires the official ComputerUseController with live foreground and visible HUD internal observers.",
    };
  }
  let hudSnap;
  let stateSnap;
  try {
    hudSnap = hostController.getHudObservationInternal();
    stateSnap = hostController.getStateSnapshot();
  } catch (_e) {
    return {
      ok: false,
      errorCode: "host_controller_unreadable",
      error: "Failed to read non-mutating snapshot/HUD observation from official ComputerUseController.",
    };
  }
  if (!hudSnap || typeof hudSnap !== "object" || Array.isArray(hudSnap)) {
    return {
      ok: false,
      errorCode: "hud_observer_unavailable",
      error: "Official ComputerUseController did not expose a valid HUD observation snapshot.",
    };
  }
  if (!stateSnap || typeof stateSnap !== "object" || Array.isArray(stateSnap)) {
    return {
      ok: false,
      errorCode: "host_controller_unreadable",
      error: "Official ComputerUseController did not expose a valid state snapshot.",
    };
  }
  return { ok: true };
}

/**
 * macOS-only single-entry bootstrap combining:
 *   1. Real unpackaged Electron browser main-process & pre-init isolation gates,
 *   2. Real OS-level verifyMacosDevAcceptHostIdentity() (pinned Team ID 9WLTK2DC27),
 *   3. Official ComputerUseController + visible HUD binding (NEVER auto-enables switch),
 *   4. Trusted createElectronControlWindowFactory({ BrowserWindow }),
 *   5. createDevHostCheckboxAcceptanceAdapter(...) ready for manual user invocation.
 *
 * Strictly side-effect-free on failure; on success returns the unstarted adapter
 * without opening windows, launching targets, or enabling Computer Use.
 */
function bootstrapMacosDevHostAcceptance(options) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return {
      ok: false,
      errorCode: "invalid_bootstrap_options",
      error: "bootstrapMacosDevHostAcceptance requires an explicit options object from the Electron main process.",
    };
  }
  for (const key of Object.keys(options)) {
    if (!ALLOWED_BOOTSTRAP_OPTION_KEYS.includes(key)) {
      return {
        ok: false,
        errorCode: "forbidden_bootstrap_override",
        error: `Unexpected bootstrap option '${key}' is strictly forbidden (no identity/team/isPackaged/mock/auto-enable overrides allowed).`,
      };
    }
  }

  const {
    app,
    BrowserWindow,
    screen,
    hostController,
    targetExecutablePath,
    defaultUserDataDir = "",
    resumeDisabled = false,
    officialSwitchBound = false,
    env = process.env,
    argv = process.argv,
    loadTimeoutMs,
    bindAckTimeoutMs,
    probeTimeoutMs,
  } = options;

  if (!app || typeof app !== "object" || typeof app.getPath !== "function") {
    return {
      ok: false,
      errorCode: "invalid_electron_app",
      error: "Real Electron main-process app object with getPath('userData') and isPackaged === false is required.",
    };
  }

  let actualIsPackaged;
  let actualUserDataDir;
  try {
    actualIsPackaged = app.isPackaged;
    actualUserDataDir = app.getPath("userData");
  } catch (_e) {
    return {
      ok: false,
      errorCode: "invalid_electron_app",
      error: "Failed to read isPackaged/userData from Electron app.",
    };
  }

  const cliUserDataDirSwitch = readIsolatedUserDataSwitch(app, argv);
  const preInit = evaluateMacosPreInitIsolation({
    platform: process.platform,
    processType: process.type,
    isPackaged: actualIsPackaged,
    env,
    argv,
    userDataDir: actualUserDataDir,
    cliUserDataDirSwitch,
    defaultUserDataDir,
    resumeDisabled,
  });
  if (!preInit.ok) {
    return preInit;
  }

  if (officialSwitchBound !== true) {
    return {
      ok: false,
      errorCode: "official_switch_not_bound",
      error: "Bootstrap requires binding to the real official Computer Use master switch without auto-enabling.",
    };
  }

  const ctrlCheck = validateBoundOfficialControllerWithHud(hostController);
  if (!ctrlCheck.ok) {
    return ctrlCheck;
  }

  if (typeof BrowserWindow !== "function") {
    return {
      ok: false,
      errorCode: "browser_window_constructor_required",
      error: "Real Electron BrowserWindow constructor is required.",
    };
  }
  if (!screen || typeof screen.getCursorScreenPoint !== "function") {
    return {
      ok: false,
      errorCode: "cursor_screen_api_required",
      error: "Real Electron screen.getCursorScreenPoint() is required.",
    };
  }

  const trimmedTarget = typeof targetExecutablePath === "string" ? targetExecutablePath.trim() : "";
  if (
    !trimmedTarget ||
    !path.isAbsolute(trimmedTarget) ||
    hasPathTraversal(trimmedTarget) ||
    isUntrustedTmpPath(trimmedTarget) ||
    isRawElectronExecutable(trimmedTarget)
  ) {
    return {
      ok: false,
      errorCode: isUntrustedTmpPath(trimmedTarget) ? "untrusted_tmp_binary_forbidden" : "untrusted_target_binary",
      error: "Bootstrap requires an absolute, non-/tmp, non-raw-Electron native target binary path.",
    };
  }
  let targetStat;
  try {
    targetStat = fs.lstatSync(trimmedTarget);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "target_binary_not_found",
      error: "Verified native target binary does not exist on disk.",
    };
  }
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isFile()) {
    return {
      ok: false,
      errorCode: targetStat && targetStat.isSymbolicLink() ? "symlink_substitution_forbidden" : "untrusted_target_binary",
      error: "Native target binary must be a regular non-symlink file.",
    };
  }

  // Real OS-level main-process host identity verification (pinned Team ID 9WLTK2DC27; zero caller overrides)
  const idRes = verifyMacosDevAcceptHostIdentity();
  if (!idRes.ok) {
    return {
      ok: false,
      errorCode: idRes.errorCode,
      error: idRes.error,
    };
  }

  let controlWindowFactory;
  let adapter;
  try {
    controlWindowFactory = createElectronControlWindowFactory({
      BrowserWindow,
      ...(loadTimeoutMs !== undefined ? { loadTimeoutMs } : {}),
      ...(bindAckTimeoutMs !== undefined ? { bindAckTimeoutMs } : {}),
      ...(probeTimeoutMs !== undefined ? { probeTimeoutMs } : {}),
    });

    adapter = createDevHostCheckboxAcceptanceAdapter({
      hostVerification: {
        isPackaged: false,
        platform: "darwin",
        controlProcessPid: process.pid,
        targetExecutablePath: trimmedTarget,
        appIdentity: idRes.attestation,
        isolation: {
          isolatedUserDataDir: preInit.isolatedUserDataDir,
          defaultUserDataDir,
          resumeDisabled: true,
          officialSwitchBound: true,
        },
      },
      hostController,
      screen,
      controlWindowFactory,
      env,
      argv,
    });
  } catch (err) {
    return {
      ok: false,
      errorCode: (err && typeof err.errorCode === "string" && err.errorCode) || "bootstrap_failed",
      error: "Failed to initialize macOS dev-host checkbox acceptance adapter.",
    };
  }

  return {
    ok: true,
    mode: "macos_dev_host_bootstrap",
    bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID,
    teamId: PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
    isolatedUserDataDir: preInit.isolatedUserDataDir,
    adapter,
  };
}

module.exports = {
  ACCEPTANCE_ENV_FLAG,
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
  ALLOWED_BOOTSTRAP_OPTION_KEYS,
  evaluateMacosPreInitIsolation,
  bootstrapMacosDevHostAcceptance,
};
