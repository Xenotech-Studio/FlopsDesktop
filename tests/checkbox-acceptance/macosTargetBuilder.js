"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

// ============================================================================
// On-Demand Native AppKit Checkbox Target Builder (Zero Startup Overhead)
// - NEVER runs during `require()`, `prestart`, or normal `yarn dev` startup.
// - Invoked ONLY when the user manually initiates macOS acceptance.
// - Asynchronous bounded `/usr/bin/swiftc` execution (NEVER blocks Electron's
//   main-process event loop).
// - Fixed source files under tests/checkbox-acceptance/macos-target/
//   (TargetProtocol.swift + AppKitTargetMain.swift) and fixed gitignored,
//   non-packaged, non-/tmp output binary path:
//   FlopsDesktop/build/checkbox-acceptance-target/flops-macos-checkbox-target-appkit
// - Integrity-verified cache reuse: validates source SHA256, binary SHA256,
//   non-empty size, executable permission bits, canonical non-symlink path,
//   and Mach-O CPU architecture (`arm64` / `x64` / FAT). Any corruption,
//   truncation, wrong arch, missing +x, or stamp mismatch triggers atomic
//   staged rebuild + `fs.renameSync`.
// - NEVER launches the compiled AppKit binary.
// ============================================================================

const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const MACOS_TARGET_SRC_DIR = path.join(__dirname, "macos-target");
const MACOS_TARGET_SOURCE_FILES = Object.freeze([
  path.join(MACOS_TARGET_SRC_DIR, "TargetProtocol.swift"),
  path.join(MACOS_TARGET_SRC_DIR, "AppKitTargetMain.swift"),
]);
const MACOS_DUAL_TARGET_SOURCE_FILES = Object.freeze([
  path.join(MACOS_TARGET_SRC_DIR, "DualTargetProtocol.swift"),
  path.join(MACOS_TARGET_SRC_DIR, "DualAppKitTargetMain.swift"),
]);
const DEFAULT_MACOS_TARGET_OUTPUT_DIR = path.join(DESKTOP_ROOT, "build", "checkbox-acceptance-target");
const MACOS_APPKIT_TARGET_BINARY_NAME = "flops-macos-checkbox-target-appkit";
const MACOS_DUAL_APPKIT_TARGET_BINARY_NAME = "flops-macos-dual-checkbox-target-appkit";
const SWIFTC_BIN = "/usr/bin/swiftc";
const SWIFTC_FIXED_ARGS = Object.freeze([
  "-O",
  "-framework",
  "AppKit",
  "-framework",
  "Foundation",
]);

// Mach-O header constants for architecture verification
const MH_MAGIC_64_LE = 0xfeedfacf;
const MH_CIGAM_64_LE = 0xcffaedfe;
const FAT_MAGIC_BE = 0xcafebabe;
const FAT_CIGAM_LE = 0xbebafeca;
const FAT_MAGIC_64_BE = 0xcafebabf;
const FAT_CIGAM_64_LE = 0xbfbafeca;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

function expectedCpuTypeForArch(arch) {
  if (arch === "arm64") return CPU_TYPE_ARM64;
  if (arch === "x64") return CPU_TYPE_X86_64;
  return null;
}

/**
 * Validates that `buf` is a non-empty Mach-O 64-bit or FAT/Universal binary matching `arch`.
 */
function isValidMachoForArch(buf, arch = process.arch) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return false;
  const expectedCpu = expectedCpuTypeForArch(arch);
  if (expectedCpu === null) return false;

  const magicLE = buf.readUInt32LE(0);
  const magicBE = buf.readUInt32BE(0);

  if (magicLE === MH_MAGIC_64_LE) {
    return buf.readUInt32LE(4) === expectedCpu;
  }
  if (magicLE === MH_CIGAM_64_LE) {
    return buf.readUInt32BE(4) === expectedCpu;
  }
  if (magicBE === FAT_MAGIC_BE || magicLE === FAT_CIGAM_LE) {
    const nfat = buf.readUInt32BE(4);
    if (nfat <= 0 || nfat > 16 || buf.length < 8 + nfat * 20) return false;
    for (let i = 0; i < nfat; i += 1) {
      const cpu = buf.readUInt32BE(8 + i * 20);
      if (cpu === expectedCpu) return true;
    }
    return false;
  }
  if (magicBE === FAT_MAGIC_64_BE || magicLE === FAT_CIGAM_64_LE) {
    const nfat = buf.readUInt32BE(4);
    if (nfat <= 0 || nfat > 16 || buf.length < 8 + nfat * 32) return false;
    for (let i = 0; i < nfat; i += 1) {
      const cpu = buf.readUInt32BE(8 + i * 32);
      if (cpu === expectedCpu) return true;
    }
    return false;
  }
  return false;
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

function hasPathTraversal(rawPath) {
  return String(rawPath || "").replace(/\\/g, "/").split("/").includes("..");
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function computeMacosAppKitTargetSourceFingerprint({
  sourceFiles = MACOS_TARGET_SOURCE_FILES,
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
      return {
        ok: false,
        errorCode: "target_source_missing",
        error: `Required Swift target source file is missing (${path.basename(srcPath)}).`,
      };
    }
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        errorCode: st && st.isSymbolicLink() ? "symlink_substitution_forbidden" : "target_source_invalid",
        error: `Required Swift target source must be a regular non-symlink file (${path.basename(srcPath)}).`,
      };
    }
    const content = fsImpl.readFileSync(srcPath);
    hash.update(`file:${path.basename(srcPath)}:${content.length}\n`);
    hash.update(content);
    hash.update("\n");
  }
  return { ok: true, fingerprint: hash.digest("hex") };
}

function defaultRunSwiftcBuildAsync({ sourceFiles, stagedOutputPath, timeoutMs = 45000 }) {
  const args = [
    ...SWIFTC_FIXED_ARGS,
    ...sourceFiles,
    "-o",
    stagedOutputPath,
  ];
  return new Promise((resolve) => {
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve(payload);
    };
    try {
      execFile(
        SWIFTC_BIN,
        args,
        {
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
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

function checkExecutablePermission(filePath, stat, fsImpl) {
  if (!stat || (stat.mode & 0o111) === 0) return false;
  if (typeof fsImpl.accessSync === "function" && fs.constants && typeof fs.constants.X_OK === "number") {
    try {
      fsImpl.accessSync(filePath, fs.constants.X_OK);
    } catch (_e) {
      return false;
    }
  }
  return true;
}

function verifyCachedBinaryIntegrity({
  binaryPath,
  metaPath,
  expectedCanonicalBinaryPath,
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
  if (binStat.size <= 0) {
    return { ok: false, reason: "binary_empty" };
  }
  if (!checkExecutablePermission(binaryPath, binStat, fsImpl)) {
    return { ok: false, reason: "binary_not_executable" };
  }
  let canonicalActualPath;
  try {
    canonicalActualPath = fsImpl.realpathSync(binaryPath);
  } catch (_e) {
    return { ok: false, reason: "binary_realpath_failed" };
  }
  if (canonicalActualPath !== expectedCanonicalBinaryPath) {
    return { ok: false, reason: "binary_path_mismatch" };
  }

  let meta;
  try {
    meta = JSON.parse(String(fsImpl.readFileSync(metaPath, "utf8") || ""));
  } catch (_e) {
    return { ok: false, reason: "cache_meta_corrupt" };
  }
  if (
    !meta ||
    typeof meta !== "object" ||
    meta.version !== 1 ||
    meta.sourceFingerprint !== expectedSourceFingerprint ||
    meta.arch !== arch ||
    meta.binaryPath !== expectedCanonicalBinaryPath ||
    meta.binarySize !== binStat.size ||
    typeof meta.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(meta.binarySha256)
  ) {
    return { ok: false, reason: "cache_meta_mismatch" };
  }

  let binBytes;
  try {
    binBytes = fsImpl.readFileSync(binaryPath);
  } catch (_e) {
    return { ok: false, reason: "binary_read_failed" };
  }
  if (binBytes.length !== binStat.size || binBytes.length <= 0) {
    return { ok: false, reason: "binary_size_mismatch" };
  }
  if (!isValidMachoForArch(binBytes, arch)) {
    return { ok: false, reason: "binary_arch_or_format_invalid" };
  }
  const actualSha = sha256Buffer(binBytes);
  if (actualSha !== meta.binarySha256) {
    return { ok: false, reason: "binary_hash_mismatch" };
  }
  return { ok: true, binarySha256: actualSha, binarySize: binBytes.length };
}

const inFlightBuildPromises = new Map();

async function ensureMacosAppKitBinaryBuiltOnDemand({
  binaryName,
  platform = process.platform,
  arch = process.arch,
  outputDir = DEFAULT_MACOS_TARGET_OUTPUT_DIR,
  sourceFiles = MACOS_TARGET_SOURCE_FILES,
  fsImpl = fs,
  runBuild = defaultRunSwiftcBuildAsync,
  timeoutMs = 45000,
} = {}) {
  if (platform !== "darwin") {
    return {
      ok: false,
      errorCode: "unsupported_platform",
      error: "macOS AppKit checkbox target builder only supports darwin.",
    };
  }
  if (expectedCpuTypeForArch(arch) === null) {
    return {
      ok: false,
      errorCode: "unsupported_architecture",
      error: `Unsupported macOS target architecture '${String(arch)}'.`,
    };
  }
  const trimmedOutDir = typeof outputDir === "string" ? outputDir.trim() : "";
  if (
    !trimmedOutDir ||
    !path.isAbsolute(trimmedOutDir) ||
    hasPathTraversal(trimmedOutDir) ||
    isUntrustedTmpPathLocal(trimmedOutDir)
  ) {
    return {
      ok: false,
      errorCode: isUntrustedTmpPathLocal(trimmedOutDir) ? "untrusted_tmp_binary_forbidden" : "invalid_target_output_dir",
      error: "Target build output directory must be an absolute non-/tmp directory.",
    };
  }

  const fpRes = computeMacosAppKitTargetSourceFingerprint({ sourceFiles, fsImpl, arch });
  if (!fpRes.ok) {
    return fpRes;
  }
  const expectedFingerprint = fpRes.fingerprint;
  const resolvedOutDir = path.resolve(trimmedOutDir);
  const binaryPath = path.join(resolvedOutDir, binaryName);
  const metaPath = `${binaryPath}.meta.json`;

  if (inFlightBuildPromises.has(binaryPath)) {
    return {
      ok: false,
      errorCode: "target_build_in_progress",
      error: "On-demand native target build is already in progress.",
    };
  }

  const runOnce = async () => {
    if (fsImpl.existsSync(resolvedOutDir)) {
      const dirStat = fsImpl.lstatSync(resolvedOutDir);
      if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return {
          ok: false,
          errorCode: dirStat && dirStat.isSymbolicLink() ? "symlink_substitution_forbidden" : "invalid_target_output_dir",
          error: "Target build output directory must be a real non-symlink directory.",
        };
      }
    } else {
      fsImpl.mkdirSync(resolvedOutDir, { recursive: true, mode: 0o755 });
    }

    const canonicalOutDir = fsImpl.realpathSync(resolvedOutDir);
    const canonicalBinaryPath = path.join(canonicalOutDir, binaryName);

    // Check existing binary with full integrity verification (source+binary hash, size, +x, arch, canonical path)
    const cacheCheck = verifyCachedBinaryIntegrity({
      binaryPath,
      metaPath,
      expectedCanonicalBinaryPath: canonicalBinaryPath,
      expectedSourceFingerprint: expectedFingerprint,
      arch,
      fsImpl,
    });
    if (cacheCheck.fatal) {
      return {
        ok: false,
        errorCode: cacheCheck.reason,
        error: "Existing target binary path failed strict non-symlink check.",
      };
    }
    if (cacheCheck.ok) {
      return {
        ok: true,
        reused: true,
        built: false,
        binaryPath,
        canonicalBinaryPath,
        fingerprint: expectedFingerprint,
        binarySha256: cacheCheck.binarySha256,
        arch,
      };
    }

    const stagedOutputPath = path.join(
      resolvedOutDir,
      `.${binaryName}.stage-${process.pid}-${crypto.randomBytes(6).toString("hex")}`,
    );
    const stagedMetaPath = `${stagedOutputPath}.meta.json`;

    const cleanupStaged = () => {
      try { if (fsImpl.existsSync(stagedOutputPath)) fsImpl.unlinkSync(stagedOutputPath); } catch (_e) { /* ignore */ }
      try { if (fsImpl.existsSync(stagedMetaPath)) fsImpl.unlinkSync(stagedMetaPath); } catch (_e) { /* ignore */ }
    };

    try {
      const buildRes = await runBuild({
        sourceFiles: [...sourceFiles],
        stagedOutputPath,
        timeoutMs,
      });
      if (!buildRes || buildRes.error || buildRes.status !== 0) {
        cleanupStaged();
        return {
          ok: false,
          errorCode: "target_build_failed",
          error: "On-demand Swift AppKit target build failed.",
        };
      }
      const stagedStat = fsImpl.lstatSync(stagedOutputPath);
      if (!stagedStat || stagedStat.isSymbolicLink() || !stagedStat.isFile() || stagedStat.size <= 0) {
        cleanupStaged();
        return {
          ok: false,
          errorCode: "target_build_failed",
          error: "Compiled staged target binary is missing, empty, or invalid.",
        };
      }
      fsImpl.chmodSync?.(stagedOutputPath, 0o755);
      const stagedPostChmodStat = fsImpl.lstatSync(stagedOutputPath);
      if (!checkExecutablePermission(stagedOutputPath, stagedPostChmodStat, fsImpl)) {
        cleanupStaged();
        return {
          ok: false,
          errorCode: "target_build_failed",
          error: "Compiled staged target binary is not executable.",
        };
      }
      const stagedBytes = fsImpl.readFileSync(stagedOutputPath);
      if (!isValidMachoForArch(stagedBytes, arch)) {
        cleanupStaged();
        return {
          ok: false,
          errorCode: "target_build_arch_mismatch",
          error: `Compiled staged target binary does not match Mach-O architecture '${arch}'.`,
        };
      }
      const binarySha256 = sha256Buffer(stagedBytes);
      const metaPayload = JSON.stringify(
        {
          version: 1,
          sourceFingerprint: expectedFingerprint,
          binarySha256,
          binarySize: stagedBytes.length,
          arch,
          binaryPath: canonicalBinaryPath,
        },
        null,
        2,
      ) + "\n";

      fsImpl.writeFileSync(stagedMetaPath, metaPayload, { encoding: "utf8", mode: 0o644 });
      fsImpl.renameSync(stagedOutputPath, binaryPath);
      fsImpl.renameSync(stagedMetaPath, metaPath);
      return {
        ok: true,
        reused: false,
        built: true,
        binaryPath,
        canonicalBinaryPath,
        fingerprint: expectedFingerprint,
        binarySha256,
        arch,
      };
    } catch (_err) {
      cleanupStaged();
      return {
        ok: false,
        errorCode: "target_build_failed",
        error: "On-demand Swift AppKit target build threw an unexpected error.",
      };
    }
  };

  const p = runOnce();
  inFlightBuildPromises.set(binaryPath, p);
  try {
    return await p;
  } finally {
    if (inFlightBuildPromises.get(binaryPath) === p) {
      inFlightBuildPromises.delete(binaryPath);
    }
  }
}

/**
 * Lazily ensures the fixed macOS AppKit non-activating checkbox target binary is
 * built and verified against source hash + binary hash + arch + +x + non-empty + canonical path.
 * - Strictly rejects /tmp output paths and symlink substitution.
 * - Async non-blocking swiftc build via staged output + atomic renameSync.
 */
async function ensureMacosAppKitTargetBuiltOnDemand(opts = {}) {
  return ensureMacosAppKitBinaryBuiltOnDemand({
    ...opts,
    binaryName: MACOS_APPKIT_TARGET_BINARY_NAME,
    sourceFiles: opts.sourceFiles || MACOS_TARGET_SOURCE_FILES,
  });
}

/**
 * Lazily ensures the fixed macOS AppKit dual-target concurrent checkbox binary is
 * built from DualTargetProtocol.swift + DualAppKitTargetMain.swift (non-/tmp repo path).
 */
async function ensureMacosDualAppKitTargetBuiltOnDemand(opts = {}) {
  return ensureMacosAppKitBinaryBuiltOnDemand({
    ...opts,
    binaryName: MACOS_DUAL_APPKIT_TARGET_BINARY_NAME,
    sourceFiles: opts.sourceFiles || MACOS_DUAL_TARGET_SOURCE_FILES,
  });
}

module.exports = {
  MACOS_TARGET_SRC_DIR,
  MACOS_TARGET_SOURCE_FILES,
  MACOS_DUAL_TARGET_SOURCE_FILES,
  DEFAULT_MACOS_TARGET_OUTPUT_DIR,
  MACOS_APPKIT_TARGET_BINARY_NAME,
  MACOS_DUAL_APPKIT_TARGET_BINARY_NAME,
  SWIFTC_BIN,
  SWIFTC_FIXED_ARGS,
  isValidMachoForArch,
  computeMacosAppKitTargetSourceFingerprint,
  ensureMacosAppKitTargetBuiltOnDemand,
  ensureMacosDualAppKitTargetBuiltOnDemand,
};
