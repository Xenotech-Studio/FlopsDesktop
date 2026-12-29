"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// ============================================================================
// macOS Dev-Accept Main-Process Host Identity Verifier (B4)
// - Electron 45 unpackaged builds MUST keep Contents/MacOS/Electron so
//   app.isPackaged remains strictly false (NEVER forged).
// - Replaces blind filename-suffix blacklisting on macOS hosts with OS-level
//   verification bound to:
//     1. Current running process actual execPath & PID (process.execPath / process.pid)
//     2. Fixed isolated dev-accept bundle path inside FlopsDesktop/build/dev-accept/
//     3. Fixed bundle ID studio.xenotech.flopsdesktop.dev-accept
//     4. Zero symlink substitution & zero App Translocation
//     5. Strict read-only /usr/bin/codesign verification on BOTH live PID and
//        on-disk bundle (no unsigned, no ad-hoc, non-empty Authority chain,
//        Info.plist bound, Sealed Resources present, matching CDHash/Executable)
//     6. Explicit 10-char Apple TeamIdentifier binding (never from process.env)
// - Unforgeable attestation: backed by a module-private WeakMap. Plain JS
//   objects, clones, and offline test simulations are strictly rejected on all
//   live runtime paths.
// - Read-only verification ONLY: NEVER signs binaries, mutates keychains,
//   touches TCC permissions, or launches GUI/Electron processes.
// ============================================================================

const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const MACOS_DEV_ACCEPT_BUNDLE_ID = "studio.xenotech.flopsdesktop.dev-accept";
const PINNED_MACOS_DEV_ACCEPT_TEAM_ID = "9WLTK2DC27";
const MACOS_LIVE_BUNDLE_ID = "studio.xenotech.flopsdesktop";
const MACOS_RAW_ELECTRON_BUNDLE_IDS = Object.freeze([
  "com.github.electron",
  "electron",
]);
const MACOS_DEV_ACCEPT_APP_NAME = "FlopsDesktopDevAccept.app";
const MACOS_DEV_ACCEPT_EXECUTABLE_NAME = "Electron";
const MACOS_DEV_ACCEPT_RELATIVE_SEGMENTS = Object.freeze([
  "build",
  "dev-accept",
  MACOS_DEV_ACCEPT_APP_NAME,
]);
const MACOS_IDENTITY_SOURCE = "macos_main_process_codesign";

const TEAM_ID_RE = /^[A-Z0-9]{10}$/;
const CDHASH_RE = /^[0-9a-f]{40,64}$/i;

function buildMacosDevAcceptRequirement(teamId = PINNED_MACOS_DEV_ACCEPT_TEAM_ID) {
  if (typeof teamId !== "string" || !TEAM_ID_RE.test(teamId)) {
    throw new Error("Invalid Apple TeamIdentifier for macOS code signing requirement.");
  }
  // Enforces:
  // 1. Sealed signing identifier == studio.xenotech.flopsdesktop.dev-accept
  // 2. Certificate chain anchored to Apple Root CA (anchor apple generic)
  // 3. Apple WWDR intermediate (1.2.840.113635.100.6.2.1, Apple Development) OR
  //    Apple Developer ID intermediate (1.2.840.113635.100.6.2.6, Developer ID Application)
  // 4. Leaf subject.OU == pinned trusted TeamIdentifier
  return (
    `identifier "${MACOS_DEV_ACCEPT_BUNDLE_ID}" and anchor apple generic and ` +
    `(certificate 1[field.1.2.840.113635.100.6.2.1] /* exists */ or ` +
    `certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */) and ` +
    `certificate leaf[subject.OU] = "${teamId}"`
  );
}

const MACOS_DEV_ACCEPT_REQUIREMENT = buildMacosDevAcceptRequirement(PINNED_MACOS_DEV_ACCEPT_TEAM_ID);

// Module-private unforgeable attestation registries.
// LIVE_MACOS_IDENTITY_ATTESTATIONS can ONLY be populated by verifyMacosDevAcceptHostIdentity().
// OFFLINE_TEST_MACOS_IDENTITY_ATTESTATIONS is strictly segregated and ALWAYS rejected on live paths.
const LIVE_MACOS_IDENTITY_ATTESTATIONS = new WeakMap();
const OFFLINE_TEST_MACOS_IDENTITY_ATTESTATIONS = new WeakMap();

function resolveExpectedMacosDevAcceptPaths(desktopRoot = DESKTOP_ROOT) {
  const resolvedRoot = path.resolve(String(desktopRoot || DESKTOP_ROOT));
  const buildDir = path.join(resolvedRoot, "build");
  const devAcceptDir = path.join(buildDir, "dev-accept");
  const bundlePath = path.join(devAcceptDir, MACOS_DEV_ACCEPT_APP_NAME);
  const contentsDir = path.join(bundlePath, "Contents");
  const macOsDir = path.join(contentsDir, "MacOS");
  const executablePath = path.join(macOsDir, MACOS_DEV_ACCEPT_EXECUTABLE_NAME);
  const infoPlistPath = path.join(contentsDir, "Info.plist");
  return Object.freeze({
    desktopRoot: resolvedRoot,
    buildDir,
    devAcceptDir,
    bundlePath,
    contentsDir,
    macOsDir,
    executablePath,
    infoPlistPath,
  });
}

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

function normalizeTrustedTeamIds({ trustedTeamId, trustedTeamIds } = {}) {
  const rawList = [];
  if (trustedTeamId !== undefined && trustedTeamId !== null) {
    if (typeof trustedTeamId !== "string") {
      return { ok: false, errorCode: "trusted_team_binding_required", error: "trustedTeamId must be a strict 10-character Apple TeamIdentifier." };
    }
    rawList.push(trustedTeamId);
  }
  if (trustedTeamIds !== undefined && trustedTeamIds !== null) {
    if (!Array.isArray(trustedTeamIds)) {
      return { ok: false, errorCode: "trusted_team_binding_required", error: "trustedTeamIds must be an array of strict 10-character Apple TeamIdentifiers." };
    }
    rawList.push(...trustedTeamIds);
  }
  if (rawList.length === 0) {
    return {
      ok: false,
      errorCode: "trusted_team_binding_required",
      error: "macOS host identity verification requires explicit trustedTeamId/trustedTeamIds binding (environment variables are never trusted).",
    };
  }
  const normalized = new Set();
  for (const item of rawList) {
    if (typeof item !== "string" || !TEAM_ID_RE.test(item)) {
      return {
        ok: false,
        errorCode: "trusted_team_binding_required",
        error: "Every trusted Apple TeamIdentifier must strictly match /^[A-Z0-9]{10}$/.",
      };
    }
    normalized.add(item);
  }
  return { ok: true, teamIds: normalized };
}

function runSystemReadOnlyCommand(command, args) {
  const res = spawnSync(command, args, {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: "/usr/bin:/bin",
      LC_ALL: "C",
    },
  });
  return {
    status: typeof res.status === "number" ? res.status : -1,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    error: res.error || null,
  };
}

function combineCodesignOutput(res) {
  const stderr = typeof res?.stderr === "string" ? res.stderr.trim() : "";
  const stdout = typeof res?.stdout === "string" ? res.stdout.trim() : "";
  if (stderr && stdout) {
    return `${stderr}\n${stdout}`;
  }
  return stderr || stdout;
}

/**
 * Strictly parses merged `/usr/bin/codesign -dv --verbose=4` output.
 * - Rejects ambiguous/conflicting duplicate scalar fields across stdout/stderr.
 * - Explicitly flags `Authority=(unavailable)` or placeholder parenthesized authorities.
 */
function parseCodesignDetails(rawOutput) {
  const text = String(rawOutput || "");
  const lines = text.split(/\r?\n/);
  const parsed = {
    executable: "",
    identifier: "",
    format: "",
    teamId: "",
    signatureValue: "",
    signatureSize: 0,
    cdHash: "",
    authorities: [],
    hasUnavailableAuthority: false,
    isAdHoc: false,
    codeDirectoryFlagsRaw: "",
    infoPlistNotBound: false,
    infoPlistEntries: 0,
    sealedResourcesNone: false,
    sealedResourcesBound: false,
    ambiguousOutput: false,
    ambiguousKeys: [],
  };
  const seenScalars = new Map();
  const recordScalar = (key, value) => {
    if (seenScalars.has(key) && seenScalars.get(key) !== value) {
      parsed.ambiguousOutput = true;
      if (!parsed.ambiguousKeys.includes(key)) parsed.ambiguousKeys.push(key);
      return false;
    }
    seenScalars.set(key, value);
    return true;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("Executable=")) {
      const v = line.slice("Executable=".length).trim();
      if (recordScalar("Executable", v)) parsed.executable = v;
    } else if (line.startsWith("Identifier=")) {
      const v = line.slice("Identifier=".length).trim();
      if (recordScalar("Identifier", v)) parsed.identifier = v;
    } else if (line.startsWith("Format=")) {
      const v = line.slice("Format=".length).trim();
      if (recordScalar("Format", v)) parsed.format = v;
    } else if (line.startsWith("TeamIdentifier=")) {
      const v = line.slice("TeamIdentifier=".length).trim();
      if (recordScalar("TeamIdentifier", v)) parsed.teamId = v;
    } else if (line.startsWith("Signature=")) {
      const v = line.slice("Signature=".length).trim();
      if (recordScalar("Signature", v)) {
        parsed.signatureValue = v;
        if (v.toLowerCase() === "adhoc") {
          parsed.isAdHoc = true;
        }
      }
    } else if (line.startsWith("Signature size=")) {
      const v = line.slice("Signature size=".length).trim();
      if (recordScalar("Signature size", v)) {
        const n = Number.parseInt(v, 10);
        if (Number.isSafeInteger(n) && n > 0) {
          parsed.signatureSize = n;
        }
      }
    } else if (line.startsWith("CDHash=")) {
      const v = line.slice("CDHash=".length).trim();
      if (recordScalar("CDHash", v.toLowerCase())) parsed.cdHash = v;
    } else if (line.startsWith("Authority=")) {
      const auth = line.slice("Authority=".length).trim();
      const lowerAuth = auth.toLowerCase();
      if (
        !auth ||
        lowerAuth === "(unavailable)" ||
        lowerAuth === "none" ||
        (auth.startsWith("(") && auth.endsWith(")"))
      ) {
        parsed.hasUnavailableAuthority = true;
      } else {
        parsed.authorities.push(auth);
      }
    } else if (line.startsWith("CodeDirectory ")) {
      const m = line.match(/flags=([^\s]+)/);
      if (m && m[1]) {
        if (recordScalar("CodeDirectoryFlags", m[1])) {
          parsed.codeDirectoryFlagsRaw = m[1];
        }
        const lowerFlags = m[1].toLowerCase();
        if (lowerFlags.includes("adhoc") || lowerFlags.includes("linker-signed")) {
          parsed.isAdHoc = true;
        }
      }
    } else if (line.startsWith("Info.plist=")) {
      const val = line.slice("Info.plist=".length).trim().toLowerCase();
      recordScalar("Info.plist", `raw:${val}`);
      if (val === "not bound") {
        parsed.infoPlistNotBound = true;
      }
    } else if (line.startsWith("Info.plist entries=")) {
      const raw = line.slice("Info.plist entries=".length).trim();
      recordScalar("Info.plist", `entries:${raw}`);
      const n = Number.parseInt(raw, 10);
      if (Number.isSafeInteger(n) && n > 0) {
        parsed.infoPlistEntries = n;
      }
    } else if (line.startsWith("Sealed Resources=")) {
      const val = line.slice("Sealed Resources=".length).trim().toLowerCase();
      recordScalar("Sealed Resources", `raw:${val}`);
      if (val === "none") {
        parsed.sealedResourcesNone = true;
      }
    } else if (line.startsWith("Sealed Resources ")) {
      recordScalar("Sealed Resources", `line:${line}`);
      if (line.toLowerCase().includes("version=")) {
        parsed.sealedResourcesBound = true;
      }
    }
  }
  return parsed;
}

function validateParsedSignature(sig, { trustedTeamIds, requireAppBundleFormat, requireBundleResources }) {
  if (!sig) {
    return {
      ok: false,
      errorCode: "unsigned_or_incomplete_signature",
      error: "macOS host code signature is missing.",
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
      error: "macOS host code signature is missing or incomplete.",
    };
  }
  if (requireAppBundleFormat && !sig.format.toLowerCase().startsWith("app bundle")) {
    return {
      ok: false,
      errorCode: "invalid_bundle_signature_format",
      error: "Verified macOS dev-accept target is not a signed app bundle.",
    };
  }
  if (sig.hasUnavailableAuthority === true) {
    return {
      ok: false,
      errorCode: "authority_unavailable_or_invalid",
      error: "macOS host code signature reported Authority=(unavailable) or invalid certificate authority.",
    };
  }
  if (
    sig.isAdHoc === true ||
    sig.signatureValue.toLowerCase() === "adhoc" ||
    sig.authorities.length === 0 ||
    sig.signatureSize <= 0
  ) {
    return {
      ok: false,
      errorCode: "adhoc_or_missing_authority_forbidden",
      error: "Unsigned or ad-hoc signed macOS bundles are strictly forbidden for live acceptance.",
    };
  }
  if (requireBundleResources) {
    if (sig.infoPlistNotBound === true || sig.infoPlistEntries <= 0) {
      return {
        ok: false,
        errorCode: "info_plist_not_bound_in_signature",
        error: "macOS host code signature does not bind Info.plist.",
      };
    }
    if (sig.sealedResourcesNone === true || sig.sealedResourcesBound !== true) {
      return {
        ok: false,
        errorCode: "sealed_resources_missing",
        error: "macOS host code signature does not seal bundle resources.",
      };
    }
  }
  const lowerId = sig.identifier.toLowerCase();
  if (MACOS_RAW_ELECTRON_BUNDLE_IDS.includes(lowerId)) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron signing identifier is strictly forbidden.",
    };
  }
  if (sig.identifier === MACOS_LIVE_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "live_app_bundle_id_forbidden",
      error: "Active production/dev FlopsDesktop bundle ID is strictly forbidden for offline acceptance.",
    };
  }
  if (sig.identifier !== MACOS_DEV_ACCEPT_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "signing_identifier_mismatch",
      error: "macOS host signing identifier does not match studio.xenotech.flopsdesktop.dev-accept.",
    };
  }
  if (!sig.teamId || sig.teamId.toLowerCase() === "not set" || !TEAM_ID_RE.test(sig.teamId)) {
    return {
      ok: false,
      errorCode: "missing_or_invalid_team_id",
      error: "macOS host code signature is missing a valid 10-character Apple TeamIdentifier.",
    };
  }
  if (!trustedTeamIds.has(sig.teamId)) {
    return {
      ok: false,
      errorCode: "untrusted_team_id",
      error: "macOS host code signature TeamIdentifier is not in the trusted team binding.",
    };
  }
  return { ok: true };
}

/**
 * Core macOS dev-accept identity verification engine.
 * Shared verbatim by BOTH the real live verifier and offline unit-test evaluator so
 * verification rules can NEVER diverge or be relaxed for tests.
 */
function runMacosDevAcceptIdentityVerification({
  platform,
  pid,
  execPath,
  desktopRoot,
  trustedTeamId,
  trustedTeamIds,
  fsImpl,
  runCommand,
}) {
  if (platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "macOS dev-accept host identity verifier only supports darwin.",
    };
  }
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return {
      ok: false,
      errorCode: "invalid_process_pid",
      error: "Current process PID must be a valid positive safe integer.",
    };
  }

  const teamCheck = normalizeTrustedTeamIds({ trustedTeamId, trustedTeamIds });
  if (!teamCheck.ok) {
    return teamCheck;
  }
  const trustedTeamSet = teamCheck.teamIds;

  if (typeof execPath !== "string" || !execPath.trim() || execPath.includes("\0") || !path.isAbsolute(execPath)) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "Current process executable path must be a valid absolute path.",
    };
  }
  if (hasPathTraversalSegment(execPath)) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "Process executable path must not contain path traversal segments.",
    };
  }

  const normalizedSlashExec = execPath.replace(/\\/g, "/");
  const lowerExec = normalizedSlashExec.toLowerCase();
  if (isAppTranslocationPath(normalizedSlashExec)) {
    return {
      ok: false,
      errorCode: "app_translocation_forbidden",
      error: "App Translocation paths are strictly forbidden for macOS acceptance host identity.",
    };
  }
  if (lowerExec.includes("/node_modules/electron/") || lowerExec.includes("/electron.app/")) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron executable or Electron.app bundle is strictly forbidden.",
    };
  }
  if (
    lowerExec.includes("/.flops-dev-apps/") ||
    lowerExec.includes("/flopsdesktop.app/") ||
    lowerExec.startsWith("/applications/")
  ) {
    return {
      ok: false,
      errorCode: "live_or_dev_app_bundle_forbidden",
      error: "Active installed FlopsDesktop.app and yarn dev copies are strictly forbidden for offline acceptance.",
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

  const expectedRaw = resolveExpectedMacosDevAcceptPaths(desktopRoot);
  let canonicalDesktopRoot;
  try {
    canonicalDesktopRoot = fsImpl.realpathSync(expectedRaw.desktopRoot);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "dev_accept_bundle_not_found",
      error: "Cannot resolve FlopsDesktop root directory on disk.",
    };
  }
  const expectedCanonical = resolveExpectedMacosDevAcceptPaths(canonicalDesktopRoot);

  // Current process execPath must point directly to the fixed dev-accept bundle executable
  // (retaining Contents/MacOS/Electron so Electron 45 keeps app.isPackaged === false).
  const resolvedExec = path.resolve(execPath);
  if (resolvedExec !== expectedRaw.executablePath && resolvedExec !== expectedCanonical.executablePath) {
    return {
      ok: false,
      errorCode: "unexpected_dev_accept_executable_path",
      error: "Current process path does not match the fixed FlopsDesktopDevAccept.app/Contents/MacOS/Electron path.",
    };
  }

  // Strictly forbid symlink substitution on ANY component of the dev-accept bundle chain
  const chainChecks = [
    { p: expectedCanonical.buildDir, kind: "dir" },
    { p: expectedCanonical.devAcceptDir, kind: "dir" },
    { p: expectedCanonical.bundlePath, kind: "dir" },
    { p: expectedCanonical.contentsDir, kind: "dir" },
    { p: expectedCanonical.macOsDir, kind: "dir" },
    { p: expectedCanonical.executablePath, kind: "file" },
    { p: expectedCanonical.infoPlistPath, kind: "file" },
  ];
  for (const item of chainChecks) {
    let st;
    try {
      st = fsImpl.lstatSync(item.p);
    } catch (_e) {
      return {
        ok: false,
        errorCode: "dev_accept_bundle_not_found",
        error: "Fixed macOS dev-accept app bundle structure is missing on disk.",
      };
    }
    if (!st || typeof st.isSymbolicLink !== "function" || st.isSymbolicLink()) {
      return {
        ok: false,
        errorCode: "symlink_substitution_forbidden",
        error: "Symbolic link substitution inside the macOS dev-accept bundle path is strictly forbidden.",
      };
    }
    if (item.kind === "dir" && (typeof st.isDirectory !== "function" || !st.isDirectory())) {
      return {
        ok: false,
        errorCode: "dev_accept_bundle_not_found",
        error: "Expected directory component in macOS dev-accept bundle is invalid.",
      };
    }
    if (item.kind === "file" && (typeof st.isFile !== "function" || !st.isFile())) {
      return {
        ok: false,
        errorCode: "dev_accept_bundle_not_found",
        error: "Expected file component in macOS dev-accept bundle is invalid.",
      };
    }
  }

  // Verify rawExecPath itself is a regular non-symlink file resolving to canonical executable
  let execLstat;
  let realExecPath;
  let realBundlePath;
  let realPlistPath;
  try {
    execLstat = fsImpl.lstatSync(resolvedExec);
    realExecPath = fsImpl.realpathSync(resolvedExec);
    realBundlePath = fsImpl.realpathSync(expectedCanonical.bundlePath);
    realPlistPath = fsImpl.realpathSync(expectedCanonical.infoPlistPath);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "dev_accept_bundle_not_found",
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
    realExecPath !== expectedCanonical.executablePath ||
    realBundlePath !== expectedCanonical.bundlePath ||
    realPlistPath !== expectedCanonical.infoPlistPath
  ) {
    return {
      ok: false,
      errorCode: "symlink_substitution_forbidden",
      error: "Resolved canonical paths do not match the fixed macOS dev-accept app bundle.",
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

  // Verify Contents/Info.plist strictly via /usr/bin/plutil
  const plistRes = runCommand("/usr/bin/plutil", ["-convert", "json", "-o", "-", realPlistPath]);
  if (!plistRes || plistRes.error || plistRes.status !== 0) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "Failed to read macOS dev-accept Info.plist via /usr/bin/plutil.",
    };
  }
  let plistObj;
  try {
    plistObj = JSON.parse(String(plistRes.stdout || ""));
  } catch (_e) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "macOS dev-accept Info.plist did not parse as valid JSON.",
    };
  }
  if (!plistObj || typeof plistObj !== "object" || Array.isArray(plistObj)) {
    return {
      ok: false,
      errorCode: "info_plist_unreadable",
      error: "macOS dev-accept Info.plist is empty or malformed.",
    };
  }
  const plistBundleId = typeof plistObj.CFBundleIdentifier === "string" ? plistObj.CFBundleIdentifier.trim() : "";
  if (MACOS_RAW_ELECTRON_BUNDLE_IDS.includes(plistBundleId.toLowerCase())) {
    return {
      ok: false,
      errorCode: "raw_electron_forbidden",
      error: "Raw Electron CFBundleIdentifier is strictly forbidden.",
    };
  }
  if (plistBundleId === MACOS_LIVE_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "live_app_bundle_id_forbidden",
      error: "Active FlopsDesktop CFBundleIdentifier is strictly forbidden for offline acceptance.",
    };
  }
  if (plistBundleId !== MACOS_DEV_ACCEPT_BUNDLE_ID) {
    return {
      ok: false,
      errorCode: "bundle_id_mismatch",
      error: "Info.plist CFBundleIdentifier must equal studio.xenotech.flopsdesktop.dev-accept.",
    };
  }
  if (plistObj.CFBundleExecutable !== MACOS_DEV_ACCEPT_EXECUTABLE_NAME) {
    return {
      ok: false,
      errorCode: "unexpected_bundle_executable",
      error: "Info.plist CFBundleExecutable must remain 'Electron' so Electron 45 app.isPackaged stays false.",
    };
  }
  if (plistObj.NSQuitAlwaysKeepsWindows !== false) {
    return {
      ok: false,
      errorCode: "macos_resume_not_disabled_in_plist",
      error: "Info.plist NSQuitAlwaysKeepsWindows must be explicitly false.",
    };
  }

  // System code-signature verification SEPARATED cleanly between:
  // (A) Live dynamic process (`+<pid>` per macOS man codesign / SecCode.h kSecGuestAttributeDynamicCode):
  //     dynamic verify + designated Apple chain/identifier/team requirement `-R`, NO `--strict` and NO
  //     false bundle-resource requirement on inner Mach-O dynamic code;
  // (B) On-disk bundle (`realBundlePath`):
  //     full `--verify --deep --strict` + `-R` requirement + mandatory Format=app bundle, Info.plist bound,
  //     and Sealed Resources bound;
  // (C) Strict cross-match of Executable, Identifier, TeamIdentifier, and CDHash between PID and bundle.
  const pinnedTeamId = Array.from(trustedTeamSet)[0];
  if (trustedTeamSet.size !== 1 || !TEAM_ID_RE.test(pinnedTeamId)) {
    return {
      ok: false,
      errorCode: "trusted_team_binding_required",
      error: "macOS code signing requirement requires a single pinned 10-character Apple TeamIdentifier.",
    };
  }
  const requirement = buildMacosDevAcceptRequirement(pinnedTeamId);
  const requirementArg = `=${requirement}`;
  const dynamicPidArg = `+${pid}`;

  const pidVerifyRes = runCommand("/usr/bin/codesign", ["--verify", "-R", requirementArg, dynamicPidArg]);
  if (!pidVerifyRes || pidVerifyRes.error || pidVerifyRes.status !== 0) {
    return {
      ok: false,
      errorCode: pidVerifyRes && pidVerifyRes.status === 3 ? "codesign_requirement_failed" : "codesign_pid_verify_failed",
      error: pidVerifyRes && pidVerifyRes.status === 3
        ? "Live process failed Apple trusted chain / bundle ID / pinned TeamIdentifier requirement."
        : "Live process dynamic code signature verification failed (/usr/bin/codesign --verify -R <req> +<pid>).",
    };
  }
  const pidDisplayRes = runCommand("/usr/bin/codesign", ["-dv", "--verbose=4", dynamicPidArg]);
  if (!pidDisplayRes || pidDisplayRes.error || pidDisplayRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_pid_inspect_failed",
      error: "Live process code signature inspection failed (/usr/bin/codesign -dv --verbose=4 +<pid>).",
    };
  }

  const bundleVerifyRes = runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirementArg, realBundlePath]);
  if (!bundleVerifyRes || bundleVerifyRes.error || bundleVerifyRes.status !== 0) {
    return {
      ok: false,
      errorCode: bundleVerifyRes && bundleVerifyRes.status === 3 ? "codesign_requirement_failed" : "codesign_bundle_verify_failed",
      error: bundleVerifyRes && bundleVerifyRes.status === 3
        ? "On-disk dev-accept app bundle failed Apple trusted chain / bundle ID / pinned TeamIdentifier requirement."
        : "On-disk dev-accept app bundle strict deep verification failed.",
    };
  }
  const bundleDisplayRes = runCommand("/usr/bin/codesign", ["-dv", "--verbose=4", realBundlePath]);
  if (!bundleDisplayRes || bundleDisplayRes.error || bundleDisplayRes.status !== 0) {
    return {
      ok: false,
      errorCode: "codesign_bundle_inspect_failed",
      error: "On-disk dev-accept app bundle signature inspection failed.",
    };
  }

  const pidSig = parseCodesignDetails(combineCodesignOutput(pidDisplayRes));
  const bundleSig = parseCodesignDetails(combineCodesignOutput(bundleDisplayRes));

  const pidSigCheck = validateParsedSignature(pidSig, {
    trustedTeamIds: trustedTeamSet,
    requireAppBundleFormat: false,
    requireBundleResources: false,
  });
  if (!pidSigCheck.ok) return pidSigCheck;

  const bundleSigCheck = validateParsedSignature(bundleSig, {
    trustedTeamIds: trustedTeamSet,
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
  if (
    !pidSigLstat ||
    pidSigLstat.isSymbolicLink() ||
    !bundleSigLstat ||
    bundleSigLstat.isSymbolicLink()
  ) {
    return {
      ok: false,
      errorCode: "symlink_substitution_forbidden",
      error: "Signed executable path reported by codesign must not be a symbolic link.",
    };
  }
  if (realPidSigExec !== expectedCanonical.executablePath || realBundleSigExec !== expectedCanonical.executablePath) {
    return {
      ok: false,
      errorCode: "executable_path_mismatch",
      error: "codesign Executable path for live PID or bundle does not match the fixed dev-accept bundle executable.",
    };
  }
  if (
    pidSig.identifier !== bundleSig.identifier ||
    pidSig.teamId !== bundleSig.teamId ||
    pidSig.cdHash.toLowerCase() !== bundleSig.cdHash.toLowerCase()
  ) {
    return {
      ok: false,
      errorCode: "pid_bundle_signature_mismatch",
      error: "Live running PID signature does not match the verified on-disk dev-accept bundle signature.",
    };
  }

  return {
    ok: true,
    identity: Object.freeze({
      kind: "macos_dev_accept_host_identity_v1",
      verified: true,
      source: MACOS_IDENTITY_SOURCE,
      platform: "darwin",
      pid,
      executablePath: realExecPath,
      bundlePath: realBundlePath,
      bundleId: MACOS_DEV_ACCEPT_BUNDLE_ID,
      teamId: pidSig.teamId,
      cdHash: pidSig.cdHash.toLowerCase(),
      verifiedAtMs: Date.now(),
    }),
  };
}

/**
 * Real callable macOS main-process host identity verifier.
 * - Uses ONLY real OS state: process.platform, process.pid, process.execPath,
 *   fixed repo dev-accept bundle path, fixed bundle ID studio.xenotech.flopsdesktop.dev-accept,
 *   PINNED Apple TeamIdentifier 9WLTK2DC27 (callers CANNOT choose/override Team ID),
 *   real node:fs, real /usr/bin/codesign (-R Apple trusted chain requirement) & /usr/bin/plutil.
 * - Strictly rejects ANY option keys (never accepts caller-supplied team IDs, paths,
 *   PIDs, booleans, env vars, or mocked runners).
 * - Returns an unforgeable frozen attestation registered in LIVE_MACOS_IDENTITY_ATTESTATIONS.
 */
function verifyMacosDevAcceptHostIdentity(options) {
  if (options !== undefined) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      return {
        ok: false,
        errorCode: "invalid_identity_options",
        error: "verifyMacosDevAcceptHostIdentity accepts no caller overrides; team ID 9WLTK2DC27 is strictly pinned.",
      };
    }
    const keys = Object.keys(options);
    if (keys.length > 0) {
      return {
        ok: false,
        errorCode: "forbidden_identity_override",
        error: `Option '${keys[0]}' is forbidden in live macOS host identity verification; TeamIdentifier ${PINNED_MACOS_DEV_ACCEPT_TEAM_ID} and process identity are strictly pinned.`,
      };
    }
  }

  const res = runMacosDevAcceptIdentityVerification({
    platform: process.platform,
    pid: process.pid,
    execPath: process.execPath,
    desktopRoot: DESKTOP_ROOT,
    trustedTeamId: PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
    fsImpl: fs,
    runCommand: runSystemReadOnlyCommand,
  });
  if (!res.ok) {
    return res;
  }

  const attestation = Object.freeze({ ...res.identity });
  LIVE_MACOS_IDENTITY_ATTESTATIONS.set(
    attestation,
    Object.freeze({
      ...res.identity,
      attestationMode: "live_os_verified",
    }),
  );
  return { ok: true, attestation };
}

/**
 * Validates an unforgeable macOS live host identity attestation against CURRENT process state.
 * - Rejects ALL plain objects, clones, prototypes, and offline-test simulated attestations.
 * - Re-verifies current process.platform, process.pid, optional expectedPid, and live process.execPath.
 */
function validateLiveMacosDevAcceptAttestation(attestation, { expectedPid } = {}) {
  if (!attestation || typeof attestation !== "object") {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "macOS live acceptance requires an unforgeable host identity attestation from verifyMacosDevAcceptHostIdentity().",
    };
  }
  if (OFFLINE_TEST_MACOS_IDENTITY_ATTESTATIONS.has(attestation)) {
    return {
      ok: false,
      errorCode: "offline_mock_attestation_forbidden_in_live",
      error: "Offline simulated macOS host identity attestation is strictly forbidden on live runtime paths.",
    };
  }
  const record = LIVE_MACOS_IDENTITY_ATTESTATIONS.get(attestation);
  if (!record || record.attestationMode !== "live_os_verified") {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "Forged or plain-object macOS host identity is strictly rejected.",
    };
  }
  if (process.platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "macOS live host identity attestation is only valid on darwin.",
    };
  }
  if (record.pid !== process.pid) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "macOS host identity attestation PID does not match the current process.",
    };
  }
  if (expectedPid !== undefined && (!Number.isSafeInteger(expectedPid) || record.pid !== expectedPid)) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "macOS host identity attestation PID does not match host controlProcessPid.",
    };
  }
  if (record.bundleId !== MACOS_DEV_ACCEPT_BUNDLE_ID || record.teamId !== PINNED_MACOS_DEV_ACCEPT_TEAM_ID) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "macOS host identity attestation bundle/team binding does not match pinned dev-accept identity.",
    };
  }
  let currentRealExec;
  let currentExecLstat;
  let expectedCanonical;
  try {
    currentExecLstat = fs.lstatSync(process.execPath);
    currentRealExec = fs.realpathSync(process.execPath);
    const canonicalRoot = fs.realpathSync(DESKTOP_ROOT);
    expectedCanonical = resolveExpectedMacosDevAcceptPaths(canonicalRoot);
  } catch (_e) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "Unable to re-verify current process executable path against fixed dev-accept bundle.",
    };
  }
  if (
    !currentExecLstat ||
    currentExecLstat.isSymbolicLink() ||
    !currentExecLstat.isFile() ||
    record.executablePath !== currentRealExec ||
    record.executablePath !== expectedCanonical.executablePath ||
    record.bundlePath !== expectedCanonical.bundlePath
  ) {
    return {
      ok: false,
      errorCode: "untrusted_live_identity",
      error: "macOS host identity attestation executable path no longer matches current process.",
    };
  }
  return { ok: true, identity: record };
}

/**
 * Offline unit-test evaluator ONLY.
 * Exercises the EXACT SAME runMacosDevAcceptIdentityVerification() core rules with
 * injected temp filesystem / read-only command fixtures, while storing its result
 * exclusively in OFFLINE_TEST_MACOS_IDENTITY_ATTESTATIONS so it can NEVER pass
 * validateLiveMacosDevAcceptAttestation() or enter any live acceptance path.
 */
function verifyMacosDevAcceptHostIdentityOfflineForTests({
  platform = "darwin",
  pid,
  execPath,
  desktopRoot,
  trustedTeamId = PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
  trustedTeamIds,
  fsImpl = fs,
  runCommand,
} = {}) {
  const res = runMacosDevAcceptIdentityVerification({
    platform,
    pid,
    execPath,
    desktopRoot,
    trustedTeamId,
    trustedTeamIds,
    fsImpl,
    runCommand,
  });
  if (!res.ok) {
    return res;
  }
  const attestation = Object.freeze({ ...res.identity });
  OFFLINE_TEST_MACOS_IDENTITY_ATTESTATIONS.set(
    attestation,
    Object.freeze({
      ...res.identity,
      attestationMode: "offline_test_simulated",
    }),
  );
  return { ok: true, attestation };
}

module.exports = {
  DESKTOP_ROOT,
  MACOS_DEV_ACCEPT_BUNDLE_ID,
  PINNED_MACOS_DEV_ACCEPT_TEAM_ID,
  MACOS_DEV_ACCEPT_REQUIREMENT,
  MACOS_LIVE_BUNDLE_ID,
  MACOS_DEV_ACCEPT_APP_NAME,
  MACOS_DEV_ACCEPT_EXECUTABLE_NAME,
  MACOS_DEV_ACCEPT_RELATIVE_SEGMENTS,
  MACOS_IDENTITY_SOURCE,
  buildMacosDevAcceptRequirement,
  resolveExpectedMacosDevAcceptPaths,
  combineCodesignOutput,
  parseCodesignDetails,
  verifyMacosDevAcceptHostIdentity,
  validateLiveMacosDevAcceptAttestation,
  verifyMacosDevAcceptHostIdentityOfflineForTests,
};
