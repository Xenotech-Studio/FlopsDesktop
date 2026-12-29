"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const {
  DESKTOP_ROOT,
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  MACOS_LIVE_BUNDLE_ID,
  MACOS_DEV_ACCEPT_EXECUTABLE_NAME,
  combineCodesignOutput,
  parseCodesignDetails,
} = require("./macosDevHostIdentity");

// ============================================================================
// Daily macOS `yarn dev` Host Identity Verifier (Separate from `dev-accept`)
// - Verifies a real unpackaged Electron 45 main process launched by repo
//   `scripts/dev-app.cjs`:
//     1. process.platform === "darwin" && process.type === "browser"
//     2. process.argv includes "--flops-development-instance" and ZERO forbidden
//        target/auto/http/token CLI arguments
//     3. process.execPath is strictly inside:
//        <FlopsDesktop>/node_modules/.flops-dev-apps/run-<id>/FlopsDesktop.app/Contents/MacOS/Electron
//        with ZERO symlink substitution across every path component, ZERO App
//        Translocation, ZERO raw Electron.app, ZERO /Applications, ZERO /tmp
//     4. Contents/Info.plist verified via read-only /usr/bin/plutil:
//        CFBundleIdentifier === "studio.xenotech.flopsdesktop",
//        CFBundleName === "FlopsDesktop", CFBundleExecutable === "Electron"
//     5. Read-only /usr/bin/codesign verification on BOTH live PID (`+<pid>`)
//        and on-disk bundle (`--verify --deep --strict`), rejecting unsigned
//        binaries, ambiguous merged output, raw Electron identifier, or
//        PID <-> bundle mismatch (Executable, Identifier, CDHash).
// - Strictly segregated WeakMap registry (`LIVE_YARN_DEV_ATTESTATIONS`):
//   NEVER enters or weakens `macosDevHostIdentity.js` (`dev-accept`) or
//   `devHostBootstrap.js` or Windows gates; plain objects and offline test
//   simulations are strictly rejected on all live runtime paths.
// - Read-only verification ONLY: NEVER signs binaries, touches TCC/keychain,
//   mutates userData/settings, or launches GUI/Electron processes.
// ============================================================================

const YARN_DEV_IDENTITY_SOURCE = "macos_yarn_dev_run_bundle";
const YARN_DEV_SWITCH_FLAG = "--flops-development-instance";
const YARN_DEV_APP_NAME = "FlopsDesktop.app";
const YARN_DEV_RUN_DIR_RE = /^run-[A-Za-z0-9._-]{1,64}$/;
const CDHASH_RE = /^[0-9a-f]{40,64}$/i;
const RAW_ELECTRON_IDS = Object.freeze(["com.github.electron", "electron"]);

const FORBIDDEN_YARN_DEV_CLI_FLAGS = Object.freeze([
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

// Module-private unforgeable attestation registries strictly segregated from dev-accept!
const LIVE_YARN_DEV_ATTESTATIONS = new WeakMap();
const OFFLINE_YARN_DEV_ATTESTATIONS = new WeakMap();

function isUntrustedTmpPathLocal(filePath) {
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

function hasPathTraversalSegment(rawPath) {
  return String(rawPath || "").replace(/\\/g, "/").split("/").includes("..");
}

function isAppTranslocationPath(rawPath) {
  return String(rawPath || "").replace(/\\/g, "/").toLowerCase().includes("/apptranslocation/");
}

function findForbiddenCliFlag(argv) {
  const list = Array.isArray(argv) ? argv : [];
  for (const raw of list) {
    const token = String(raw || "").trim();
    const flag = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
    if (FORBIDDEN_YARN_DEV_CLI_FLAGS.includes(flag.toLowerCase())) {
      return flag;
    }
  }
  return null;
}

/**
 * Extracts and validates the `run-*` bundle path structure created by `scripts/dev-app.cjs`:
 *   <desktopRoot>/node_modules/.flops-dev-apps/run-<id>/FlopsDesktop.app/Contents/MacOS/Electron
 * Returns null if `execPath` does not strictly match this exact layout.
 */
function parseExpectedYarnDevBundlePaths(execPath, desktopRoot = DESKTOP_ROOT) {
  if (typeof execPath !== "string" || !execPath.trim() || execPath.includes("\0") || !path.isAbsolute(execPath)) {
    return null;
  }
  if (hasPathTraversalSegment(execPath)) {
    return null;
  }
  const resolvedRoot = path.resolve(String(desktopRoot || DESKTOP_ROOT));
  const nodeModulesDir = path.join(resolvedRoot, "node_modules");
  const devAppsParentDir = path.join(nodeModulesDir, ".flops-dev-apps");
  const resolvedExec = path.resolve(execPath);

  const rel = path.relative(devAppsParentDir, resolvedExec);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  const parts = rel.split(path.sep);
  if (parts.length !== 5) {
    return null;
  }
  const [runDirName, appName, contentsName, macOsName, binName] = parts;
  if (
    !YARN_DEV_RUN_DIR_RE.test(runDirName) ||
    appName !== YARN_DEV_APP_NAME ||
    contentsName !== "Contents" ||
    macOsName !== "MacOS" ||
    binName !== MACOS_DEV_ACCEPT_EXECUTABLE_NAME
  ) {
    return null;
  }
  const runDir = path.join(devAppsParentDir, runDirName);
  const bundlePath = path.join(runDir, YARN_DEV_APP_NAME);
  const contentsDir = path.join(bundlePath, "Contents");
  const macOsDir = path.join(contentsDir, "MacOS");
  const executablePath = path.join(macOsDir, MACOS_DEV_ACCEPT_EXECUTABLE_NAME);
  const infoPlistPath = path.join(contentsDir, "Info.plist");
  return Object.freeze({
    desktopRoot: resolvedRoot,
    nodeModulesDir,
    devAppsParentDir,
    runDirName,
    runDir,
    bundlePath,
    contentsDir,
    macOsDir,
    executablePath,
    infoPlistPath,
  });
}

const DEFAULT_PLUTIL_TIMEOUT_MS = 8000;
const DEFAULT_CODESIGN_PID_TIMEOUT_MS = 8000;
const DEFAULT_CODESIGN_BUNDLE_DEEP_TIMEOUT_MS = 30000;

function runSystemReadOnlyCommandAsync(command, args, { timeoutMs = DEFAULT_PLUTIL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    try {
      execFile(
        command,
        args,
        {
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          env: {
            PATH: "/usr/bin:/bin",
            LC_ALL: "C",
          },
        },
        (error, stdout, stderr) => {
          const status = error
            ? (typeof error.code === "number" ? error.code : -1)
            : 0;
          finish({
            status,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            error: error || null,
          });
        },
      );
    } catch (error) {
      finish({ status: -1, stdout: "", stderr: "", error });
    }
  });
}

function validateYarnDevParsedSignature(sig, { requireAppBundleFormat, requireBundleResources }) {
  if (!sig) {
    return {
      ok: false,
      errorCode: "unsigned_or_incomplete_signature",
      error: "macOS yarn dev code signature is missing.",
    };
  }
  if (sig.ambiguousOutput === true) {
    return {
      ok: false,
      errorCode: "codesign_output_ambiguous",
      error: "codesign inspection output contained conflicting duplicate fields.",
    };
  }
  if (!sig.executable || !sig.identifier || !CDHASH_RE.test(sig.cdHash)) {
    return {
      ok: false,
      errorCode: "unsigned_or_incomplete_signature",
      error: "macOS yarn dev code signature is missing or incomplete.",
    };
  }
  if (requireAppBundleFormat && !sig.format.toLowerCase().startsWith("app bundle")) {
    return {
      ok: false,
      errorCode: "invalid_bundle_signature_format",
      error: "Verified macOS yarn dev target is not a signed app bundle.",
    };
  }
  if (requireBundleResources) {
    if (sig.infoPlistNotBound === true || sig.infoPlistEntries <= 0) {
      return {
        ok: false,
        errorCode: "info_plist_not_bound_in_signature",
        error: "macOS yarn dev code signature does not bind Info.plist.",
      };
    }
    if (sig.sealedResourcesNone === true || sig.sealedResourcesBound !== true) {
      return {
        ok: false,
        errorCode: "sealed_resources_missing",
        error: "macOS yarn dev code signature does not seal bundle resources.",
      };
    }
  }
  const lowerId = sig.identifier.toLowerCase();
  if (RAW_ELECTRON_IDS.includes(lowerId)) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron signing identifier is strictly forbidden.",
    };
  }
  if (sig.identifier === MACOS_DEV_ACCEPT_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "isolated_dev_accept_bundle_mismatch",
      error: "Isolated dev-accept bundle ID must use the isolated dev-accept verifier, not the daily yarn dev menu verifier.",
    };
  }
  if (sig.identifier !== MACOS_LIVE_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "signing_identifier_mismatch",
      error: "macOS yarn dev signing identifier must equal studio.xenotech.flopsdesktop.",
    };
  }
  // scripts/dev-app.cjs signs the private run-* copy with ad-hoc (`Signature=adhoc`) OR a valid cert;
  // reject empty/corrupt signatures that have neither ad-hoc nor valid certificate signature size.
  if (!sig.isAdHoc && (sig.hasUnavailableAuthority || sig.authorities.length === 0 || sig.signatureSize <= 0)) {
    return {
      ok: false,
      errorCode: sig.hasUnavailableAuthority ? "authority_unavailable_or_invalid" : "unsigned_or_incomplete_signature",
      error: "macOS yarn dev signature is neither valid ad-hoc nor backed by a valid certificate chain.",
    };
  }
  return { ok: true };
}

/**
 * Core daily macOS `yarn dev` host identity verification engine.
 * Shared verbatim by both the live verifier and offline unit-test evaluator.
 */
async function runMacosYarnDevIdentityVerification({
  platform,
  processType,
  pid,
  execPath,
  argv,
  desktopRoot,
  fsImpl,
  runCommand,
}) {
  if (platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "Daily macOS yarn dev acceptance host identity verifier only supports darwin.",
    };
  }
  if (processType !== "browser") {
    return {
      ok: false,
      errorCode: "main_process_required",
      error: "Daily macOS yarn dev acceptance may only run inside a real Electron browser main process (process.type === 'browser').",
    };
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return {
      ok: false,
      errorCode: "invalid_process_pid",
      error: "Current process PID must be a valid positive safe integer.",
    };
  }
  const argList = Array.isArray(argv) ? argv.map((x) => String(x || "")) : [];
  if (!argList.includes(YARN_DEV_SWITCH_FLAG)) {
    return {
      ok: false,
      errorCode: "yarn_dev_instance_flag_required",
      error: `Process must be launched by scripts/dev-app.cjs with ${YARN_DEV_SWITCH_FLAG}.`,
    };
  }
  const badFlag = findForbiddenCliFlag(argList);
  if (badFlag) {
    return {
      ok: false,
      errorCode: "forbidden_cli_argument",
      error: `CLI argument '${badFlag}' is strictly forbidden.`,
    };
  }

  if (typeof execPath !== "string" || !execPath.trim() || execPath.includes("\0") || !path.isAbsolute(execPath)) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "Current process executable path must be a valid absolute path.",
    };
  }
  if (hasPathTraversalSegment(execPath)) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "Process executable path must not contain path traversal segments.",
    };
  }
  const lowerExec = execPath.replace(/\\/g, "/").toLowerCase();
  if (isAppTranslocationPath(execPath)) {
    return {
      ok: false,
      errorCode: "app_translocation_forbidden",
      error: "App Translocation paths are strictly forbidden.",
    };
  }
  if (lowerExec.includes("/node_modules/electron/") || lowerExec.includes("/electron.app/")) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron executable or Electron.app bundle is strictly forbidden.",
    };
  }
  if (lowerExec.startsWith("/applications/")) {
    return {
      ok: false,
      errorCode: "installed_app_forbidden",
      error: "Installed /Applications bundle is strictly forbidden for yarn dev acceptance.",
    };
  }
  if (lowerExec.includes("/build/dev-accept/") || lowerExec.includes("/flopsdesktopdevaccept.app/")) {
    return {
      ok: false,
      errorCode: "isolated_dev_accept_bundle_mismatch",
      error: "Isolated dev-accept bundle must use verifyMacosDevAcceptHostIdentity(), not yarn dev menu verification.",
    };
  }
  if (isUntrustedTmpPathLocal(execPath)) {
    return {
      ok: false,
      errorCode: "untrusted_tmp_path_forbidden",
      error: "Executables under /tmp or /var/tmp are strictly forbidden.",
    };
  }

  if (
    !fsImpl ||
    typeof fsImpl.lstatSync !== "function" ||
    typeof fsImpl.realpathSync !== "function"
  ) {
    return {
      ok: false,
      errorCode: "identity_verifier_unavailable",
      error: "Filesystem inspection primitives are unavailable.",
    };
  }

  let canonicalDesktopRoot;
  try {
    canonicalDesktopRoot = fsImpl.realpathSync(path.resolve(String(desktopRoot || DESKTOP_ROOT)));
  } catch (_e) {
    return {
      ok: false,
      errorCode: "yarn_dev_bundle_not_found",
      error: "Cannot resolve FlopsDesktop root directory on disk.",
    };
  }

  const parsedRaw = parseExpectedYarnDevBundlePaths(execPath, desktopRoot);
  const parsedCanonical = parseExpectedYarnDevBundlePaths(execPath, canonicalDesktopRoot);
  const matched = parsedCanonical || parsedRaw;
  if (!matched) {
    return {
      ok: false,
      errorCode: "unexpected_yarn_dev_executable_path",
      error: "Current process path does not match repo node_modules/.flops-dev-apps/run-*/FlopsDesktop.app/Contents/MacOS/Electron.",
    };
  }
  const canonicalExpected = parseExpectedYarnDevBundlePaths(
    path.join(
      canonicalDesktopRoot,
      "node_modules",
      ".flops-dev-apps",
      matched.runDirName,
      YARN_DEV_APP_NAME,
      "Contents",
      "MacOS",
      MACOS_DEV_ACCEPT_EXECUTABLE_NAME,
    ),
    canonicalDesktopRoot,
  );

  // Strictly forbid symlink substitution on every component under node_modules/.flops-dev-apps
  const chainChecks = [
    { p: canonicalExpected.devAppsParentDir, kind: "dir" },
    { p: canonicalExpected.runDir, kind: "dir" },
    { p: canonicalExpected.bundlePath, kind: "dir" },
    { p: canonicalExpected.contentsDir, kind: "dir" },
    { p: canonicalExpected.macOsDir, kind: "dir" },
    { p: canonicalExpected.executablePath, kind: "file" },
    { p: canonicalExpected.infoPlistPath, kind: "file" },
  ];
  for (const item of chainChecks) {
    let st;
    try {
      st = fsImpl.lstatSync(item.p);
    } catch (_e) {
      return {
        ok: false,
        errorCode: "yarn_dev_bundle_not_found",
        error: "Expected yarn dev run-* app bundle structure is missing on disk.",
      };
    }
    if (!st || typeof st.isSymbolicLink !== "function" || st.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: "symlink_substitution_forbidden",
        error: "Symbolic link substitution inside node_modules/.flops-dev-apps/run-* is strictly forbidden.",
      };
    }
    if (item.kind === "dir" && (typeof st.isDirectory !== "function" || !st.isDirectory())) {
      return {
        ok: false,
        errorCode: "yarn_dev_bundle_not_found",
        error: "Expected directory component in yarn dev app bundle is invalid.",
      };
    }
    if (item.kind === "file" && (typeof st.isFile !== "function" || !st.isFile())) {
      return {
        ok: false,
        errorCode: "yarn_dev_bundle_not_found",
        error: "Expected file component in yarn dev app bundle is invalid.",
      };
    }
  }

  let execLstat;
  let realExecPath;
  let realBundlePath;
  let realPlistPath;
  try {
    const resolvedExec = path.resolve(execPath);
    execLstat = fsImpl.lstatSync(resolvedExec);
    realExecPath = fsImpl.realpathSync(resolvedExec);
    realBundlePath = fsImpl.realpathSync(canonicalExpected.bundlePath);
    realPlistPath = fsImpl.realpathSync(canonicalExpected.infoPlistPath);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "yarn_dev_bundle_not_found",
      error: "Cannot inspect current executable realpath on disk.",
    };
  }
  if (!execLstat || execLstat.isSymbolicLink() || !execLstat.isFile()) {
    return {
      ok: false,
      errorCode: "symlink_substitution_forbidden",
      error: "Current process executable must be a regular non-symlink file.",
    };
  }
  if (
    realExecPath !== canonicalExpected.executablePath ||
    realBundlePath !== canonicalExpected.bundlePath ||
    realPlistPath !== canonicalExpected.infoPlistPath
  ) {
    return {
      ok: false,
      errorCode: "symlink_substitution_forbidden",
      error: "Canonical paths do not match repo node_modules/.flops-dev-apps/run-* FlopsDesktop.app.",
    };
  }
  if (isAppTranslocationPath(realExecPath) || isAppTranslocationPath(realBundlePath)) {
    return {
      ok: false,
      errorCode: "app_translocation_forbidden",
      error: "App Translocation canonical path is strictly forbidden.",
    };
  }

  if (typeof runCommand !== "function") {
    return {
      ok: false,
      errorCode: "identity_verifier_unavailable",
      error: "Read-only system verification command runner is unavailable.",
    };
  }

  // Verify Contents/Info.plist via async bounded read-only /usr/bin/plutil
  const plistRes = await runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", realPlistPath], {
    timeoutMs: DEFAULT_PLUTIL_TIMEOUT_MS,
  });
  if (!plistRes || plistRes.error || plistRes.status !== 0) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "Failed to read yarn dev Info.plist via /usr/bin/plutil.",
    };
  }
  let plistObj;
  try {
    plistObj = JSON.parse(String(plistRes.stdout || ""));
  } catch (_e) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "yarn dev Info.plist did not parse as valid JSON.",
    };
  }
  if (!plistObj || typeof plistObj !== "object" || Array.isArray(plistObj)) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "yarn dev Info.plist is empty or malformed.",
    };
  }
  const plistBundleId = typeof plistObj.CFBundleIdentifier === "string" ? plistObj.CFBundleIdentifier.trim() : "";
  if (RAW_ELECTRON_IDS.includes(plistBundleId.toLowerCase())) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron CFBundleIdentifier is strictly forbidden.",
    };
  }
  if (plistBundleId === MACOS_DEV_ACCEPT_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "isolated_dev_accept_bundle_mismatch",
      error: "Isolated dev-accept CFBundleIdentifier must use isolated dev-accept mode.",
    };
  }
  if (plistBundleId !== MACOS_LIVE_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "bundle_id_mismatch",
      error: "yarn dev Info.plist CFBundleIdentifier must equal studio.xenotech.flopsdesktop.",
    };
  }
  if (plistObj.CFBundleName !== "FlopsDesktop") {
    return {
      ok: false,
      errorCode: "bundle_name_mismatch",
      error: "yarn dev Info.plist CFBundleName must equal FlopsDesktop.",
    };
  }
  if (plistObj.CFBundleExecutable !== MACOS_DEV_ACCEPT_EXECUTABLE_NAME) {
    return {
      ok: false,
      errorCode: "unexpected_bundle_executable",
      error: "yarn dev Info.plist CFBundleExecutable must remain 'Electron' so app.isPackaged stays false.",
    };
  }

  // System async bounded read-only codesign verification on BOTH live PID (+<pid>) and on-disk bundle (--deep --strict)
  const dynamicPidArg = `+${pid}`;
  const pidVerifyRes = await runCommand("/usr/bin/codesign", ["--verify", dynamicPidArg], {
    timeoutMs: DEFAULT_CODESIGN_PID_TIMEOUT_MS,
  });
  if (!pidVerifyRes || pidVerifyRes.error || pidVerifyRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_pid_verify_failed",
      error: "Live yarn dev process code signature verification failed (/usr/bin/codesign --verify +<pid>).",
    };
  }
  const pidDisplayRes = await runCommand("/usr/bin/codesign", ["-dv", "--verbose=4", dynamicPidArg], {
    timeoutMs: DEFAULT_CODESIGN_PID_TIMEOUT_MS,
  });
  if (!pidDisplayRes || pidDisplayRes.error || pidDisplayRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_pid_inspect_failed",
      error: "Live yarn dev process code signature inspection failed.",
    };
  }

  const bundleVerifyRes = await runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", realBundlePath], {
    timeoutMs: DEFAULT_CODESIGN_BUNDLE_DEEP_TIMEOUT_MS,
  });
  if (!bundleVerifyRes || bundleVerifyRes.error || bundleVerifyRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_bundle_verify_failed",
      error: "On-disk yarn dev run-* app bundle strict deep verification failed.",
    };
  }
  const bundleDisplayRes = await runCommand("/usr/bin/codesign", ["-dv", "--verbose=4", realBundlePath], {
    timeoutMs: DEFAULT_CODESIGN_PID_TIMEOUT_MS,
  });
  if (!bundleDisplayRes || bundleDisplayRes.error || bundleDisplayRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_bundle_inspect_failed",
      error: "On-disk yarn dev run-* app bundle signature inspection failed.",
    };
  }

  const pidSig = parseCodesignDetails(combineCodesignOutput(pidDisplayRes));
  const bundleSig = parseCodesignDetails(combineCodesignOutput(bundleDisplayRes));

  const pidSigCheck = validateYarnDevParsedSignature(pidSig, {
    requireAppBundleFormat: false,
    requireBundleResources: false,
  });
  if (!pidSigCheck.ok) return pidSigCheck;

  const bundleSigCheck = validateYarnDevParsedSignature(bundleSig, {
    requireAppBundleFormat: true,
    requireBundleResources: true,
  });
  if (!bundleSigCheck.ok) return bundleSigCheck;

  if (isAppTranslocationPath(pidSig.executable) || isAppTranslocationPath(bundleSig.executable)) {
    return {
      ok: false,
      errorCode: "app_translocation_forbidden",
      error: "Signed executable path indicates App Translocation, which is forbidden.",
    };
  }

  let realPidSigExec;
  let realBundleSigExec;
  let pidSigLstat;
  let bundleSigLstat;
  try {
    pidSigLstat = fsImpl.lstatSync(pidSig.executable);
    bundleSigLstat = fsImpl.lstatSync(bundleSig.executable);
    realPidSigExec = fsImpl.realpathSync(pidSig.executable);
    realBundleSigExec = fsImpl.realpathSync(bundleSig.executable);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "executable_path_mismatch",
      error: "Cannot canonicalize signed executable path reported by codesign.",
    };
  }
  if (!pidSigLstat || pidSigLstat.isSymbolicLink() || !bundleSigLstat || bundleSigLstat.isSymbolicLink()) {
    return {
      ok: false,
      errorCode: "symlink_substitution_forbidden",
      error: "Signed executable path reported by codesign must not be a symbolic link.",
    };
  }
  if (realPidSigExec !== canonicalExpected.executablePath || realBundleSigExec !== canonicalExpected.executablePath) {
    return {
      ok: false,
      errorCode: "executable_path_mismatch",
      error: "codesign Executable path for live PID or bundle does not match repo run-* FlopsDesktop.app.",
    };
  }
  if (
    pidSig.identifier !== bundleSig.identifier ||
    pidSig.cdHash.toLowerCase() !== bundleSig.cdHash.toLowerCase()
  ) {
    return {
      ok: false,
      errorCode: "pid_bundle_signature_mismatch",
      error: "Live running PID signature does not match verified on-disk yarn dev bundle.",
    };
  }

  return {
    ok: true,
    identity: Object.freeze({
      kind: "macos_yarn_dev_host_identity_v1",
      verified: true,
      isolatedDevAccept: false,
      source: YARN_DEV_IDENTITY_SOURCE,
      platform: "darwin",
      pid,
      runDirName: canonicalExpected.runDirName,
      executablePath: realExecPath,
      bundlePath: realBundlePath,
      bundleId: MACOS_LIVE_BUNDLE_ID,
      cdHash: pidSig.cdHash.toLowerCase(),
      isAdHocSigned: Boolean(bundleSig.isAdHoc),
      verifiedAtMs: Date.now(),
    }),
  };
}

/**
 * Real callable daily macOS `yarn dev` main-process host identity verifier.
 * - Accepts NO caller overrides (never trusts booleans, paths, PIDs, env vars, or mocks).
 * - Returns an unforgeable frozen attestation registered ONLY in LIVE_YARN_DEV_ATTESTATIONS.
 */
async function verifyMacosYarnDevHostIdentity(options) {
  if (options !== undefined) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return {
        ok: false,
        errorCode: "invalid_identity_options",
        error: "verifyMacosYarnDevHostIdentity accepts no caller overrides.",
      };
    }
    const keys = Object.keys(options);
    if (keys.length > 0) {
      return {
        ok: false,
        errorCode: "forbidden_identity_override",
        error: `Option '${keys[0]}' is strictly forbidden in live macOS yarn dev host identity verification.`,
      };
    }
  }

  const res = await runMacosYarnDevIdentityVerification({
    platform: process.platform,
    processType: process.type,
    pid: process.pid,
    execPath: process.execPath,
    argv: process.argv,
    desktopRoot: DESKTOP_ROOT,
    fsImpl: fs,
    runCommand: runSystemReadOnlyCommandAsync,
  });
  if (!res.ok) {
    return res;
  }
  const attestation = Object.freeze({ ...res.identity });
  LIVE_YARN_DEV_ATTESTATIONS.set(
    attestation,
    Object.freeze({
      ...res.identity,
      attestationMode: "live_yarn_dev_verified",
    }),
  );
  return { ok: true, attestation };
}

/**
 * Validates an unforgeable daily macOS `yarn dev` live attestation against current process state.
 * - Strictly rejects plain objects, clones, `dev-accept` attestations, and offline simulations.
 */
function validateLiveMacosYarnDevAttestation(attestation, { expectedPid } = {}) {
  if (!attestation || typeof attestation !== "object") {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "macOS yarn dev menu acceptance requires an unforgeable attestation from verifyMacosYarnDevHostIdentity().",
    };
  }
  if (OFFLINE_YARN_DEV_ATTESTATIONS.has(attestation)) {
    return {
      ok: false,
      errorCode: "offline_mock_attestation_forbidden_in_live",
      error: "Offline simulated macOS yarn dev identity attestation is strictly forbidden on live runtime paths.",
    };
  }
  const record = LIVE_YARN_DEV_ATTESTATIONS.get(attestation);
  if (!record || record.attestationMode !== "live_yarn_dev_verified" || record.isolatedDevAccept !== false) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "Forged, plain-object, or wrong-mode macOS yarn dev host identity is strictly rejected.",
    };
  }
  if (process.platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "macOS yarn dev host identity attestation is only valid on darwin.",
    };
  }
  if (process.type !== "browser") {
    return {
      ok: false,
      errorCode: "main_process_required",
      error: "macOS yarn dev host identity attestation is only valid in Electron browser main process.",
    };
  }
  if (record.pid !== process.pid) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "macOS yarn dev attestation PID does not match current process.",
    };
  }
  if (expectedPid !== undefined && (!Number.isSafeInteger(expectedPid) || record.pid !== expectedPid)) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "macOS yarn dev attestation PID does not match host controlProcessPid.",
    };
  }
  if (record.bundleId !== MACOS_LIVE_BUNDLE_ID || !YARN_DEV_RUN_DIR_RE.test(record.runDirName)) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "macOS yarn dev attestation bundle/run directory binding is invalid.",
    };
  }
  let currentLstat;
  let currentRealExec;
  try {
    currentLstat = fs.lstatSync(process.execPath);
    currentRealExec = fs.realpathSync(process.execPath);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "Cannot re-verify current process executable path.",
    };
  }
  if (
    !currentLstat ||
    currentLstat.isSymbolicLink() ||
    !currentLstat.isFile() ||
    record.executablePath !== currentRealExec
  ) {
    return {
      ok: false,
      errorCode: "untrusted_yarn_dev_identity",
      error: "macOS yarn dev attestation executable path no longer matches current process.",
    };
  }
  return { ok: true, identity: record };
}

/**
 * Offline unit-test evaluator ONLY.
 * Exercises the exact same verification engine with injected temp FS / read-only command fixtures,
 * storing its output exclusively in OFFLINE_YARN_DEV_ATTESTATIONS so it can NEVER enter live paths.
 */
async function verifyMacosYarnDevHostIdentityOfflineForTests({
  platform = "darwin",
  processType = "browser",
  pid,
  execPath,
  argv = [YARN_DEV_SWITCH_FLAG],
  desktopRoot,
  fsImpl = fs,
  runCommand,
} = {}) {
  const res = await runMacosYarnDevIdentityVerification({
    platform,
    processType,
    pid,
    execPath,
    argv,
    desktopRoot,
    fsImpl,
    runCommand,
  });
  if (!res.ok) {
    return res;
  }
  const attestation = Object.freeze({ ...res.identity });
  OFFLINE_YARN_DEV_ATTESTATIONS.set(
    attestation,
    Object.freeze({
      ...res.identity,
      attestationMode: "offline_yarn_dev_simulated",
    }),
  );
  return { ok: true, attestation };
}

module.exports = {
  YARN_DEV_IDENTITY_SOURCE,
  YARN_DEV_SWITCH_FLAG,
  YARN_DEV_APP_NAME,
  YARN_DEV_RUN_DIR_RE,
  parseExpectedYarnDevBundlePaths,
  verifyMacosYarnDevHostIdentity,
  validateLiveMacosYarnDevAttestation,
  verifyMacosYarnDevHostIdentityOfflineForTests,
};
