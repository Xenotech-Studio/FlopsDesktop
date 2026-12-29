"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");

// ============================================================================
// Safe Dedicated Direct-UI Sandbox Target Builder & Session Launcher (macOS)
// - Side-effect-free on require(): NEVER compiles or launches anything on import.
// - Strictly additive: does NOT touch existing single/dual checkbox acceptance
//   harnesses, main.js, computerUse*, or live FlopsDesktop processes.
// - Does NOT bind into ComputerUseController, so formal independent tools
//   (`local_computer_list_windows`, `bind_window`, `window_observe`,
//   `window_action`, `unbind_window`) can bind both windows with ZERO
//   `target_window_conflict`.
// - Supports graceful stop via `--stop-file` (no `kill` needed) or bounded TTL
//   (5s..300s), plus atomic `--state-file` readback (zero password plaintext).
// ============================================================================

const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const MACOS_TARGET_SRC_DIR = path.join(__dirname, "macos-target");
const SANDBOX_SOURCE_FILES = Object.freeze([
  path.join(MACOS_TARGET_SRC_DIR, "DirectUiSandboxProtocol.swift"),
  path.join(MACOS_TARGET_SRC_DIR, "DirectUiSandboxAppKitMain.swift"),
]);
const DEFAULT_SANDBOX_OUTPUT_DIR = path.join(DESKTOP_ROOT, "build", "checkbox-acceptance-target");
const SANDBOX_APPKIT_BINARY_NAME = "flops-macos-direct-ui-sandbox-target-appkit";
const SWIFTC_BIN = "/usr/bin/swiftc";
const SWIFTC_FIXED_ARGS = Object.freeze([
  "-O",
  "-framework",
  "AppKit",
  "-framework",
  "Foundation",
]);

const SANDBOX_PROTOCOL_VERSION = 1;
const SANDBOX_FIXED_SCENARIO_ID = "direct_ui_sandbox_multi_control_dual_window";
const SANDBOX_TARGET_KIND_APPKIT = "macos_appkit_gui";
const SANDBOX_TARGET_KIND_SELFTEST = "headless_pipe_test";
const SANDBOX_SLOTS = Object.freeze(["A", "B"]);
const SANDBOX_MIN_LIFETIME_MS = 5000;
const SANDBOX_MAX_LIFETIME_MS = 300000;
const SANDBOX_MAX_NDJSON_LINE_BYTES = 16384;

const MH_MAGIC_64_LE = 0xfeedfacf;
const MH_CIGAM_64_LE = 0xcffaedfe;
const FAT_MAGIC_BE = 0xcafebabe;
const FAT_CIGAM_LE = 0xbebafeca;
const FAT_MAGIC_64_BE = 0xcafebabf;
const FAT_CIGAM_64_LE = 0xbfbafeca;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function isStrictInt(v) {
  return typeof v === "number" && Number.isSafeInteger(v);
}

function isStrictNonNegInt(v) {
  return isStrictInt(v) && v >= 0;
}

function isStrictPosInt(v) {
  return isStrictInt(v) && v > 0;
}

function isStrictBool(v) {
  return typeof v === "boolean";
}

function isUntrustedTmpPath(filePath) {
  const norm = path.resolve(String(filePath || "")).replace(/\\/g, "/");
  const osTmpNorm = path.resolve(require("node:os").tmpdir()).replace(/\\/g, "/");
  return (
    norm === "/tmp" ||
    norm.startsWith("/tmp/") ||
    norm === "/private/tmp" ||
    norm.startsWith("/private/tmp/") ||
    norm === "/var/tmp" ||
    norm.startsWith("/var/tmp/") ||
    norm === "/private/var/tmp" ||
    norm.startsWith("/private/var/tmp/") ||
    norm === osTmpNorm ||
    norm.startsWith(`${osTmpNorm}/`) ||
    /^\/(private\/)?var\/folders\/[^/]+\/[^/]+\/T(\/|$)/.test(norm)
  );
}

function expectedCpuTypeForArch(arch) {
  if (arch === "arm64") return CPU_TYPE_ARM64;
  if (arch === "x64") return CPU_TYPE_X86_64;
  return null;
}

function isValidMachoForArch(buf, arch = process.arch) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  const expectedCpu = expectedCpuTypeForArch(arch);
  if (expectedCpu === null) return false;
  const magicLE = buf.readUInt32LE(0);
  const magicBE = buf.readUInt32BE(0);
  if (magicLE === MH_MAGIC_64_LE) return buf.readUInt32LE(4) === expectedCpu;
  if (magicLE === MH_CIGAM_64_LE) return buf.readUInt32BE(4) === expectedCpu;
  if (magicBE === FAT_MAGIC_BE || magicLE === FAT_CIGAM_LE) {
    const nfat = buf.readUInt32BE(4);
    if (nfat <= 0 || nfat > 16 || buf.length < 8 + nfat * 20) return false;
    for (let i = 0; i < nfat; i += 1) {
      if (buf.readUInt32BE(8 + i * 20) === expectedCpu) return true;
    }
    return false;
  }
  if (magicBE === FAT_MAGIC_64_BE || magicLE === FAT_CIGAM_64_LE) {
    const nfat = buf.readUInt32BE(4);
    if (nfat <= 0 || nfat > 16 || buf.length < 8 + nfat * 32) return false;
    for (let i = 0; i < nfat; i += 1) {
      if (buf.readUInt32BE(8 + i * 32) === expectedCpu) return true;
    }
    return false;
  }
  return false;
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function computeSandboxSourceFingerprint({
  sourceFiles = SANDBOX_SOURCE_FILES,
  fsImpl = fs,
  arch = process.arch,
} = {}) {
  const hash = crypto.createHash("sha256");
  hash.update(`swiftc_args:${SWIFTC_FIXED_ARGS.join(" ")}\n`);
  hash.update(`target_arch:${arch}\n`);
  for (const srcPath of sourceFiles) {
    let st;
    try {
      st = fsImpl.lstatSync(srcPath);
    } catch (_e) {
      return { ok: false, errorCode: "target_source_missing", error: `Missing source: ${path.basename(srcPath)}` };
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        errorCode: st && st.isSymbolicLink() ? "symlink_substitution_forbidden" : "target_source_invalid",
        error: `Invalid source file: ${path.basename(srcPath)}`,
      };
    }
    const content = fsImpl.readFileSync(srcPath);
    hash.update(`file:${path.basename(srcPath)}:${content.length}\n`);
    hash.update(content);
    hash.update("\n");
  }
  return { ok: true, fingerprint: hash.digest("hex") };
}

function runSwiftcAsyncDefault({ sourceFiles, stagedOutputPath, timeoutMs = 45000 }) {
  const args = [...SWIFTC_FIXED_ARGS, ...sourceFiles, "-o", stagedOutputPath];
  return new Promise((resolve) => {
    execFile(
      SWIFTC_BIN,
      args,
      {
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        resolve({
          status: error ? (typeof error.code === "number" ? error.code : -1) : 0,
          stdout: typeof stdout === "string" ? stdout : "",
          stderr: typeof stderr === "string" ? stderr : "",
          error: error || null,
        });
      },
    );
  });
}

function verifySandboxCachedBinary({
  binaryPath,
  metaPath,
  expectedCanonicalPath,
  expectedSourceFingerprint,
  arch,
  fsImpl,
}) {
  if (!fsImpl.existsSync(binaryPath) || !fsImpl.existsSync(metaPath)) {
    return { ok: false, reason: "cache_missing" };
  }
  let binStat;
  let metaStat;
  try {
    binStat = fsImpl.lstatSync(binaryPath);
    metaStat = fsImpl.lstatSync(metaPath);
  } catch (_e) {
    return { ok: false, reason: "cache_unreadable" };
  }
  if (!binStat || binStat.isSymbolicLink() || !binStat.isFile()) {
    return {
      ok: false,
      fatal: Boolean(binStat && binStat.isSymbolicLink()),
      reason: binStat && binStat.isSymbolicLink() ? "symlink_substitution_forbidden" : "binary_not_regular_file",
    };
  }
  if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) {
    return { ok: false, reason: "cache_meta_invalid" };
  }
  if (binStat.size <= 0 || (binStat.mode & 0o111) === 0) {
    return { ok: false, reason: "binary_not_executable" };
  }
  let canonical;
  try {
    canonical = fsImpl.realpathSync(binaryPath);
  } catch (_e) {
    return { ok: false, reason: "binary_realpath_failed" };
  }
  if (canonical !== expectedCanonicalPath) {
    return { ok: false, fatal: true, reason: "binary_canonical_path_mismatch" };
  }
  let meta;
  try {
    meta = JSON.parse(fsImpl.readFileSync(metaPath, "utf8"));
  } catch (_e) {
    return { ok: false, reason: "meta_json_corrupt" };
  }
  if (
    !meta ||
    meta.version !== 1 ||
    meta.sourceFingerprint !== expectedSourceFingerprint ||
    meta.arch !== arch ||
    meta.binarySize !== binStat.size ||
    typeof meta.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(meta.binarySha256)
  ) {
    return { ok: false, reason: "meta_mismatch" };
  }
  const buf = fsImpl.readFileSync(binaryPath);
  if (buf.length !== binStat.size || sha256Buffer(buf) !== meta.binarySha256 || !isValidMachoForArch(buf, arch)) {
    return { ok: false, reason: "binary_integrity_mismatch" };
  }
  return {
    ok: true,
    binaryPath,
    canonicalBinaryPath: canonical,
    binarySha256: meta.binarySha256,
    binarySize: binStat.size,
    sourceFingerprint: expectedSourceFingerprint,
    rebuilt: false,
  };
}

async function ensureDirectUiSandboxBuiltOnDemand({
  platform = process.platform,
  arch = process.arch,
  outputDir = DEFAULT_SANDBOX_OUTPUT_DIR,
  binaryName = SANDBOX_APPKIT_BINARY_NAME,
  sourceFiles = SANDBOX_SOURCE_FILES,
  fsImpl = fs,
  runSwiftcAsync = runSwiftcAsyncDefault,
  timeoutMs = 45000,
} = {}) {
  if (platform !== "darwin") {
    return { ok: false, errorCode: "unsupported_platform", error: "Direct-UI AppKit sandbox target is macOS-only." };
  }
  const resolvedOutDir = path.resolve(outputDir);
  if (isUntrustedTmpPath(resolvedOutDir)) {
    return { ok: false, errorCode: "untrusted_output_dir", error: "Refusing to build real sandbox binary under /tmp." };
  }
  const binaryPath = path.join(resolvedOutDir, binaryName);
  const metaPath = `${binaryPath}.meta.json`;

  const fpRes = computeSandboxSourceFingerprint({ sourceFiles, fsImpl, arch });
  if (!fpRes.ok) return fpRes;

  fsImpl.mkdirSync(resolvedOutDir, { recursive: true });
  const canonicalDir = fsImpl.realpathSync(resolvedOutDir);
  const expectedCanonicalPath = path.join(canonicalDir, binaryName);

  const cached = verifySandboxCachedBinary({
    binaryPath,
    metaPath,
    expectedCanonicalPath,
    expectedSourceFingerprint: fpRes.fingerprint,
    arch,
    fsImpl,
  });
  if (cached.ok) return cached;
  if (cached.fatal) {
    return { ok: false, errorCode: cached.reason, error: `Refused unsafe cached sandbox binary (${cached.reason}).` };
  }

  const nonce = crypto.randomBytes(6).toString("hex");
  const stagedBin = path.join(resolvedOutDir, `.${binaryName}.staged.${nonce}`);
  const stagedMeta = path.join(resolvedOutDir, `.${binaryName}.meta.${nonce}`);
  try {
    const res = await runSwiftcAsync({ sourceFiles, stagedOutputPath: stagedBin, timeoutMs });
    if (!res || res.status !== 0) {
      return {
        ok: false,
        errorCode: "swiftc_build_failed",
        error: `swiftc failed (status=${res ? res.status : "unknown"}): ${String((res && res.stderr) || "").slice(0, 400)}`,
      };
    }
    const buf = fsImpl.readFileSync(stagedBin);
    if (!buf || buf.length <= 0 || !isValidMachoForArch(buf, arch)) {
      return { ok: false, errorCode: "built_binary_invalid_arch", error: "Compiled sandbox binary failed Mach-O arch validation." };
    }
    fsImpl.chmodSync(stagedBin, 0o755);
    const binSha = sha256Buffer(buf);
    const metaPayload = {
      version: 1,
      sourceFingerprint: fpRes.fingerprint,
      binarySha256: binSha,
      binarySize: buf.length,
      arch,
      binaryPath: expectedCanonicalPath,
    };
    fsImpl.writeFileSync(stagedMeta, `${JSON.stringify(metaPayload, null, 2)}\n`, "utf8");
    fsImpl.renameSync(stagedBin, binaryPath);
    fsImpl.renameSync(stagedMeta, metaPath);
    return {
      ok: true,
      binaryPath,
      canonicalBinaryPath: fsImpl.realpathSync(binaryPath),
      binarySha256: binSha,
      binarySize: buf.length,
      sourceFingerprint: fpRes.fingerprint,
      rebuilt: true,
    };
  } finally {
    try { if (fsImpl.existsSync(stagedBin)) fsImpl.unlinkSync(stagedBin); } catch (_e) {}
    try { if (fsImpl.existsSync(stagedMeta)) fsImpl.unlinkSync(stagedMeta); } catch (_e) {}
  }
}

function validateSandboxStateObject(state) {
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    return { ok: false, errorCode: "invalid_state_object" };
  }
  // Security invariant: password plaintext key must NEVER exist in state!
  if ("secureFieldValue" in state || "password" in state || "secretValue" in state) {
    return { ok: false, errorCode: "forbidden_secret_field_leak" };
  }
  if (
    !isStrictNonNegInt(state.buttonPressCount) ||
    !isStrictBool(state.checkboxChecked) ||
    !isStrictBool(state.checkboxDisabled) ||
    !isStrictNonNegInt(state.checkboxActionCount) ||
    typeof state.textValue !== "string" ||
    state.textValue.length > 256 ||
    !isStrictNonNegInt(state.textValueChangeCount) ||
    !isStrictBool(state.secureFieldPresent) ||
    !isStrictBool(state.secureFieldUnmodified) ||
    !isStrictNonNegInt(state.secureFieldChangeCount) ||
    !isStrictNonNegInt(state.secureFieldLength) ||
    !isStrictNonNegInt(state.nonControlInputCount) ||
    typeof state.lastNonControlInputKind !== "string" ||
    !isStrictBool(state.selfBecameFrontmost) ||
    !isStrictBool(state.selfBecameActive) ||
    !isStrictBool(state.anyWindowBecameKeyOrMain)
  ) {
    return { ok: false, errorCode: "invalid_state_fields" };
  }
  return { ok: true, state };
}

function validateSandboxReadyFrame(frame, expected) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { ok: false, errorCode: "invalid_ready_frame" };
  }
  if (frame.protocolVersion !== SANDBOX_PROTOCOL_VERSION || frame.type !== "target:ready") {
    return { ok: false, errorCode: "ready_type_or_version_mismatch" };
  }
  if (
    frame.slot !== expected.slot ||
    frame.sessionId !== expected.sessionId ||
    frame.nonce !== expected.nonce ||
    frame.handshakeToken !== expected.handshakeToken ||
    frame.scenarioId !== SANDBOX_FIXED_SCENARIO_ID ||
    frame.targetKind !== expected.expectedTargetKind ||
    !isStrictPosInt(frame.pid) ||
    frame.pid !== expected.childPid
  ) {
    return { ok: false, errorCode: "ready_identity_mismatch" };
  }
  if (expected.expectedTargetKind === SANDBOX_TARGET_KIND_APPKIT) {
    if (!isStrictPosInt(frame.windowNumber)) {
      return { ok: false, errorCode: "invalid_window_number" };
    }
  } else if (expected.expectedTargetKind === SANDBOX_TARGET_KIND_SELFTEST) {
    if (frame.windowNumber !== 0) {
      return { ok: false, errorCode: "invalid_selftest_window_number" };
    }
  } else {
    return { ok: false, errorCode: "unknown_expected_target_kind" };
  }
  const stRes = validateSandboxStateObject(frame.state);
  if (!stRes.ok) return stRes;
  return { ok: true, frame };
}

function validateSandboxStateFrame(frame, expected) {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { ok: false, errorCode: "invalid_state_frame" };
  }
  if (
    frame.protocolVersion !== SANDBOX_PROTOCOL_VERSION ||
    frame.type !== "target:state" ||
    frame.slot !== expected.slot ||
    frame.sessionId !== expected.sessionId ||
    frame.nonce !== expected.nonce ||
    frame.reqId !== expected.reqId ||
    frame.pid !== expected.childPid
  ) {
    return { ok: false, errorCode: "state_frame_mismatch" };
  }
  const stRes = validateSandboxStateObject(frame.state);
  if (!stRes.ok) return stRes;
  return { ok: true, frame };
}

function buildSandboxEnv({
  slot,
  sessionId,
  nonce,
  handshakeToken,
  userDataDir,
  maxLifetimeMs,
  allowSelftestDouble = false,
}) {
  const clampedLifetime = Math.max(
    SANDBOX_MIN_LIFETIME_MS,
    Math.min(SANDBOX_MAX_LIFETIME_MS, Math.round(Number(maxLifetimeMs) || 120000)),
  );
  const env = {
    PATH: "/usr/bin:/bin",
    FLOPS_DIRECT_UI_SANDBOX: "1",
    FLOPS_SANDBOX_PROTOCOL_VERSION: String(SANDBOX_PROTOCOL_VERSION),
    FLOPS_SANDBOX_TARGET_SLOT: slot,
    FLOPS_SANDBOX_SESSION_ID: sessionId,
    FLOPS_SANDBOX_NONCE: nonce,
    FLOPS_SANDBOX_HANDSHAKE: handshakeToken,
    FLOPS_SANDBOX_SCENARIO_ID: SANDBOX_FIXED_SCENARIO_ID,
    FLOPS_SANDBOX_DISABLE_RESUME: "1",
    FLOPS_SANDBOX_USER_DATA_DIR: userDataDir,
    FLOPS_SANDBOX_MAX_LIFETIME_MS: String(clampedLifetime),
  };
  if (allowSelftestDouble === true) {
    env.FLOPS_SANDBOX_SELFTEST_DOUBLE = "1";
  }
  return env;
}

function spawnSandboxSlot({
  slot,
  binaryPath,
  expectedCanonicalPath,
  maxLifetimeMs = 180000,
  readyTimeoutMs = 5000,
  allowSelftestDouble = false,
  spawnImpl = spawn,
  fsImpl = fs,
}) {
  if (!SANDBOX_SLOTS.includes(slot)) {
    return Promise.reject(Object.assign(new Error(`Invalid sandbox slot: ${slot}`), { errorCode: "invalid_slot" }));
  }
  const resolvedBin = path.resolve(String(binaryPath || ""));
  if (!allowSelftestDouble && isUntrustedTmpPath(resolvedBin)) {
    return Promise.reject(Object.assign(new Error("Refusing /tmp sandbox binary in real GUI mode."), { errorCode: "untrusted_target_binary" }));
  }
  const st = fsImpl.lstatSync(resolvedBin);
  const real = fsImpl.realpathSync(resolvedBin);
  if (!st || st.isSymbolicLink() || !st.isFile() || (expectedCanonicalPath && real !== path.resolve(expectedCanonicalPath))) {
    return Promise.reject(Object.assign(new Error("Sandbox binary failed non-symlink canonical check."), { errorCode: "symlink_substitution_forbidden" }));
  }

  const sessionId = crypto.randomBytes(16).toString("hex");
  const nonce = crypto.randomBytes(16).toString("hex");
  const handshakeToken = crypto.randomBytes(16).toString("hex");
  const userDataDir = `/tmp/flops-direct-ui-sandbox-${slot.toLowerCase()}-${nonce.slice(0, 8)}`;
  const env = buildSandboxEnv({
    slot,
    sessionId,
    nonce,
    handshakeToken,
    userDataDir,
    maxLifetimeMs,
    allowSelftestDouble,
  });
  const expectedTargetKind = allowSelftestDouble ? SANDBOX_TARGET_KIND_SELFTEST : SANDBOX_TARGET_KIND_APPKIT;

  return new Promise((resolve, reject) => {
    const child = spawnImpl(resolvedBin, [], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let settledReady = false;
    let exited = false;
    let byeFrame = null;
    let latestState = null;
    let stdoutBuf = Buffer.alloc(0);
    const stderrChunks = [];
    const pendingReads = new Map(); // reqId -> { resolve, reject, timer }

    const finishExitWaiters = [];
    const rejectAllPending = (err) => {
      for (const [, p] of pendingReads.entries()) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      pendingReads.clear();
    };

    const failReady = (err) => {
      if (settledReady) return;
      settledReady = true;
      clearTimeout(readyTimer);
      try { child.stdin.end(); } catch (_e) {}
      reject(err);
    };

    const readyTimer = setTimeout(() => {
      failReady(Object.assign(new Error(`Sandbox slot ${slot} ready timed out`), { errorCode: "target_ready_timeout" }));
    }, readyTimeoutMs);

    const handleFrame = (obj) => {
      if (!settledReady) {
        const res = validateSandboxReadyFrame(obj, {
          slot,
          sessionId,
          nonce,
          handshakeToken,
          expectedTargetKind,
          childPid: child.pid,
        });
        if (!res.ok) {
          failReady(Object.assign(new Error(`Invalid ready frame: ${res.errorCode}`), { errorCode: res.errorCode }));
          return;
        }
        settledReady = true;
        clearTimeout(readyTimer);
        latestState = obj.state;
        const handle = {
          slot,
          pid: child.pid,
          windowId: obj.windowNumber,
          windowTitle: obj.windowTitle,
          windowIdentifier: obj.windowIdentifier,
          targetKind: obj.targetKind,
          controls: obj.controls,
          sessionId,
          nonce,
          getLatestState: () => latestState,
          isExited: () => exited,
          getByeFrame: () => byeFrame,
          readState(timeoutMs = 1500) {
            if (exited) {
              return Promise.reject(Object.assign(new Error("Sandbox slot already exited"), { errorCode: "target_exited" }));
            }
            const reqId = `req_${crypto.randomBytes(6).toString("hex")}`;
            const line = `${JSON.stringify({
              protocolVersion: SANDBOX_PROTOCOL_VERSION,
              type: "target:read-state",
              sessionId,
              nonce,
              reqId,
            })}\n`;
            return new Promise((resRead, rejRead) => {
              const t = setTimeout(() => {
                pendingReads.delete(reqId);
                rejRead(Object.assign(new Error("read-state timeout"), { errorCode: "target_read_timeout" }));
              }, timeoutMs);
              pendingReads.set(reqId, { resolve: resRead, reject: rejRead, timer: t });
              try {
                child.stdin.write(line);
              } catch (e) {
                clearTimeout(t);
                pendingReads.delete(reqId);
                rejRead(Object.assign(new Error(`stdin write failed: ${e.message}`), { errorCode: "target_stdin_write_failed" }));
              }
            });
          },
          shutdown(reason = "launcher_shutdown", graceMs = 1000) {
            if (exited) {
              return Promise.resolve({ ok: true, alreadyExited: true, bye: byeFrame });
            }
            const line = `${JSON.stringify({
              protocolVersion: SANDBOX_PROTOCOL_VERSION,
              type: "target:shutdown",
              sessionId,
              nonce,
              reason: String(reason || "shutdown").slice(0, 64),
            })}\n`;
            try { child.stdin.write(line); } catch (_e) {}
            try { child.stdin.end(); } catch (_e) {}
            return new Promise((resExit) => {
              if (exited) {
                resExit({ ok: true, bye: byeFrame });
                return;
              }
              const timer = setTimeout(() => {
                // Only signal the child PID we ourselves spawned if graceful shutdown stalled.
                try { child.kill("SIGTERM"); } catch (_e) {}
                setTimeout(() => {
                  resExit({ ok: exited, timedOut: !exited, bye: byeFrame });
                }, 250);
              }, graceMs);
              finishExitWaiters.push(() => {
                clearTimeout(timer);
                resExit({ ok: true, bye: byeFrame });
              });
            });
          },
        };
        resolve(handle);
        return;
      }

      if (obj && obj.type === "target:state" && typeof obj.reqId === "string") {
        const waiter = pendingReads.get(obj.reqId);
        if (!waiter) return;
        pendingReads.delete(obj.reqId);
        clearTimeout(waiter.timer);
        const v = validateSandboxStateFrame(obj, {
          slot,
          sessionId,
          nonce,
          reqId: obj.reqId,
          childPid: child.pid,
        });
        if (!v.ok) {
          waiter.reject(Object.assign(new Error(`Invalid state frame: ${v.errorCode}`), { errorCode: v.errorCode }));
          return;
        }
        latestState = obj.state;
        waiter.resolve(obj.state);
        return;
      }

      if (obj && obj.type === "target:bye") {
        byeFrame = obj;
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      while (true) {
        const nl = stdoutBuf.indexOf(0x0a);
        if (nl < 0) {
          if (stdoutBuf.length > SANDBOX_MAX_NDJSON_LINE_BYTES) {
            failReady(Object.assign(new Error("Stdout line exceeded limit"), { errorCode: "protocol_line_too_long" }));
          }
          break;
        }
        const lineBuf = stdoutBuf.subarray(0, nl);
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (lineBuf.length === 0) continue;
        let parsed;
        try {
          parsed = JSON.parse(lineBuf.toString("utf8"));
        } catch (_e) {
          failReady(Object.assign(new Error("Malformed NDJSON from sandbox target"), { errorCode: "malformed_ndjson" }));
          return;
        }
        handleFrame(parsed);
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrChunks.length < 16) stderrChunks.push(chunk.toString("utf8"));
    });

    child.on("error", (err) => {
      exited = true;
      rejectAllPending(err);
      failReady(err);
      for (const fn of finishExitWaiters.splice(0)) fn();
    });

    child.on("exit", (code, sig) => {
      exited = true;
      const err = Object.assign(
        new Error(`Sandbox slot ${slot} exited (code=${code}, sig=${sig}): ${stderrChunks.join("").trim()}`),
        { errorCode: "target_exited", exitCode: code, signal: sig },
      );
      rejectAllPending(err);
      failReady(err);
      for (const fn of finishExitWaiters.splice(0)) fn();
    });
  });
}

function writeJsonAtomic(filePath, data, fsImpl = fs) {
  if (!filePath) return;
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fsImpl.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(resolved)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);
  fsImpl.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fsImpl.renameSync(tmp, resolved);
}

async function launchDirectUiSandboxSession({
  slots = ["A", "B"],
  binaryPath,
  expectedCanonicalPath,
  maxLifetimeMs = 180000,
  readyTimeoutMs = 5000,
  allowSelftestDouble = false,
  spawnImpl = spawn,
  fsImpl = fs,
} = {}) {
  const uniqueSlots = [...new Set(slots)];
  if (uniqueSlots.length === 0 || uniqueSlots.some((s) => !SANDBOX_SLOTS.includes(s))) {
    throw Object.assign(new Error("slots must be non-empty subset of ['A', 'B']"), { errorCode: "invalid_slots" });
  }
  const handles = {};
  try {
    for (const slot of uniqueSlots) {
      handles[slot] = await spawnSandboxSlot({
        slot,
        binaryPath,
        expectedCanonicalPath,
        maxLifetimeMs,
        readyTimeoutMs,
        allowSelftestDouble,
        spawnImpl,
        fsImpl,
      });
    }
    if (!allowSelftestDouble && uniqueSlots.length === 2) {
      if (handles.A.windowId === handles.B.windowId || handles.A.pid === handles.B.pid) {
        throw Object.assign(new Error("Dual sandbox slots did not yield distinct PIDs and window IDs"), {
          errorCode: "non_distinct_dual_targets",
        });
      }
    }
  } catch (err) {
    await Promise.all(Object.values(handles).map((h) => h.shutdown("launch_rollback").catch(() => {})));
    throw err;
  }

  return {
    slots: uniqueSlots,
    handles,
    async readAllStates(timeoutMs = 1500) {
      const out = {};
      await Promise.all(
        uniqueSlots.map(async (slot) => {
          const h = handles[slot];
          if (h.isExited()) {
            out[slot] = { exited: true, state: h.getLatestState(), bye: h.getByeFrame() };
            return;
          }
          const st = await h.readState(timeoutMs);
          out[slot] = {
            exited: false,
            pid: h.pid,
            window_id: h.windowId,
            window_title: h.windowTitle,
            window_identifier: h.windowIdentifier,
            controls: h.controls,
            state: st,
          };
        }),
      );
      return out;
    },
    async shutdownAll(reason = "session_shutdown", graceMs = 1000) {
      const results = {};
      await Promise.all(
        uniqueSlots.map(async (slot) => {
          results[slot] = await handles[slot].shutdown(reason, graceMs);
        }),
      );
      return results;
    },
  };
}

function parseCliArgs(argv) {
  const opts = {
    buildOnly: false,
    slots: ["A", "B"],
    durationSec: 180,
    stateFile: "",
    stopFile: "",
    pollIntervalMs: 350,
  };
  for (const raw of argv) {
    if (raw === "--build-only") {
      opts.buildOnly = true;
    } else if (raw.startsWith("--slots=")) {
      opts.slots = raw.slice("--slots=".length).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    } else if (raw.startsWith("--duration-sec=")) {
      const n = Number(raw.slice("--duration-sec=".length));
      if (Number.isFinite(n) && n >= 5 && n <= 300) opts.durationSec = Math.round(n);
    } else if (raw.startsWith("--state-file=")) {
      opts.stateFile = raw.slice("--state-file=".length).trim();
    } else if (raw.startsWith("--stop-file=")) {
      opts.stopFile = raw.slice("--stop-file=".length).trim();
    } else if (raw.startsWith("--poll-ms=")) {
      const n = Number(raw.slice("--poll-ms=".length));
      if (Number.isFinite(n) && n >= 100 && n <= 5000) opts.pollIntervalMs = Math.round(n);
    }
  }
  return opts;
}

async function runCliMain(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  const built = await ensureDirectUiSandboxBuiltOnDemand();
  if (!built.ok) {
    process.stderr.write(`${JSON.stringify(built)}\n`);
    process.exitCode = 1;
    return;
  }
  if (opts.buildOnly) {
    process.stdout.write(`${JSON.stringify(built, null, 2)}\n`);
    return;
  }

  const maxLifetimeMs = Math.max(SANDBOX_MIN_LIFETIME_MS, Math.min(SANDBOX_MAX_LIFETIME_MS, opts.durationSec * 1000));
  const session = await launchDirectUiSandboxSession({
    slots: opts.slots,
    binaryPath: built.binaryPath,
    expectedCanonicalPath: built.canonicalBinaryPath,
    maxLifetimeMs,
  });

  const buildSnapshotDoc = (status, targetsState, extra = {}) => ({
    status,
    updated_at: new Date().toISOString(),
    launcher_pid: process.pid,
    max_lifetime_ms: maxLifetimeMs,
    stop_file: opts.stopFile || null,
    targets: targetsState,
    ...extra,
  });

  const initialTargets = {};
  for (const s of session.slots) {
    const h = session.handles[s];
    initialTargets[s] = {
      exited: false,
      pid: h.pid,
      window_id: h.windowId,
      window_title: h.windowTitle,
      window_identifier: h.windowIdentifier,
      controls: h.controls,
      state: h.getLatestState(),
    };
  }
  const readyDoc = buildSnapshotDoc("ready", initialTargets);
  writeJsonAtomic(opts.stateFile, readyDoc);
  process.stdout.write(`${JSON.stringify(readyDoc)}\n`);

  let stopping = false;
  let stopReason = "duration_elapsed";
  const deadline = Date.now() + Math.max(1000, maxLifetimeMs - 1500);

  const requestStop = (reason) => {
    if (stopping) return;
    stopping = true;
    stopReason = reason;
  };
  process.on("SIGINT", () => requestStop("sigint"));
  process.on("SIGTERM", () => requestStop("sigterm"));

  let lastTargets = initialTargets;
  while (!stopping) {
    if (Date.now() >= deadline) {
      requestStop("duration_elapsed");
      break;
    }
    if (opts.stopFile && fs.existsSync(opts.stopFile)) {
      requestStop("stop_file");
      break;
    }
    if (session.slots.every((s) => session.handles[s].isExited())) {
      requestStop("all_targets_exited");
      break;
    }
    try {
      lastTargets = await session.readAllStates(1000);
      writeJsonAtomic(opts.stateFile, buildSnapshotDoc("running", lastTargets));
    } catch (_e) {
      // Child may have exited mid-poll; next iteration detects exit cleanly.
    }
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs));
  }

  try {
    lastTargets = await session.readAllStates(600);
  } catch (_e) {}
  const shutdownRes = await session.shutdownAll(stopReason, 1000);
  writeJsonAtomic(opts.stateFile, buildSnapshotDoc("closed", lastTargets, { stop_reason: stopReason, shutdown: shutdownRes }));
}

if (require.main === module) {
  runCliMain().catch((err) => {
    process.stderr.write(`${JSON.stringify({ ok: false, errorCode: err?.errorCode || "launcher_error", error: String(err?.message || err) })}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  SANDBOX_SOURCE_FILES,
  DEFAULT_SANDBOX_OUTPUT_DIR,
  SANDBOX_APPKIT_BINARY_NAME,
  SANDBOX_PROTOCOL_VERSION,
  SANDBOX_FIXED_SCENARIO_ID,
  SANDBOX_TARGET_KIND_APPKIT,
  SANDBOX_TARGET_KIND_SELFTEST,
  SANDBOX_SLOTS,
  SANDBOX_MIN_LIFETIME_MS,
  SANDBOX_MAX_LIFETIME_MS,
  computeSandboxSourceFingerprint,
  ensureDirectUiSandboxBuiltOnDemand,
  validateSandboxStateObject,
  validateSandboxReadyFrame,
  validateSandboxStateFrame,
  buildSandboxEnv,
  spawnSandboxSlot,
  launchDirectUiSandboxSession,
  writeJsonAtomic,
  parseCliArgs,
};
