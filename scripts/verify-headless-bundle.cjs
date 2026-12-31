#!/usr/bin/env node
"use strict";

/**
 * Pre-release verification gate for staged Flops Headless bundles (CLI + Core).
 *
 * Verifies:
 * 1. Symlink portability (verifyLinks).
 * 2. Embedded CLI/Core version and changelog consistency against the checkout.
 * 3. Bundled certifi public CA PEM store in both flops-core and flops-cli.
 * 4. On macOS: every Mach-O binary/.so/.dylib contains the target architecture slice
 *    and has a minos deployment target <= MACOSX_DEPLOYMENT_TARGET (default 12.0).
 *    Note: Mach-O minos is a build-time gate and does NOT replace real-OS testing on
 *    older macOS releases.
 * 5. Real frozen-binary CLI/Core smoke checks, including starting frozen flops-core on
 *    an ephemeral loopback port with an isolated temp HOME and executing a real SRP-6a
 *    + Argon2id login challenge against a local loopback mock server.
 */

const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawn, spawnSync } = require("node:child_process");

const { verifyLinks, verifyCertifiBundle } = require("./bundle-portability.cjs");
const { DEFAULT_MACOS_DEPLOYMENT_TARGET } = require("./python-build-env.js");

const MACHO_MAGICS = new Set([
  0xfeedface, 0xcefaedfe,
  0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca,
  0xcafebabf, 0xbfbafeca,
]);

function parseVersionTuple(raw) {
  const cleaned = String(raw || "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split(".").map((part) => Number.parseInt(part, 10));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return null;
  return parts;
}

function compareVersionTuple(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const va = a[i] || 0;
    const vb = b[i] || 0;
    if (va !== vb) return va < vb ? -1 : 1;
  }
  return 0;
}

function parseMachoMinos(otoolOutput) {
  const lines = String(otoolOutput || "").split(/\r?\n/);
  let inBuildVersion = false;
  let inVersionMin = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("cmd ")) {
      inBuildVersion = line === "cmd LC_BUILD_VERSION";
      inVersionMin = line === "cmd LC_VERSION_MIN_MACOSX";
      continue;
    }
    if (inBuildVersion && line.startsWith("minos ")) {
      const ver = line.slice("minos ".length).trim();
      if (parseVersionTuple(ver)) return ver;
    }
    if (inVersionMin && line.startsWith("version ")) {
      const ver = line.slice("version ".length).trim();
      if (parseVersionTuple(ver)) return ver;
    }
  }
  return null;
}

function isMachoFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buf, 0, 4, 0);
    if (bytesRead < 4) return false;
    return MACHO_MAGICS.has(buf.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function walkRegularFiles(rootDir) {
  const out = [];
  function walk(current) {
    for (const name of fs.readdirSync(current)) {
      const full = path.join(current, name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) out.push(full);
    }
  }
  walk(rootDir);
  return out.sort();
}

function auditMacosMachoBinaries(stagedDir, {
  arch,
  maxMinos = DEFAULT_MACOS_DEPLOYMENT_TARGET,
  run = execFileSync,
} = {}) {
  const expectedSlice = arch === "x64" ? "x86_64" : arch;
  const maxTuple = parseVersionTuple(maxMinos);
  if (!maxTuple) {
    throw new Error(`Invalid max macOS deployment target: ${maxMinos}`);
  }
  const binDir = path.join(stagedDir, "bin");
  const files = walkRegularFiles(binDir);
  const histogram = {};
  const missingSlice = [];
  const missingMinos = [];
  const overMinos = [];
  let checked = 0;

  for (const filePath of files) {
    if (!isMachoFile(filePath)) continue;
    let archsOut;
    try {
      archsOut = String(run("/usr/bin/lipo", ["-archs", filePath], { encoding: "utf8" })).trim();
    } catch {
      // Non-Mach-O file sharing FAT_MAGIC (e.g., Java .class) is skipped.
      continue;
    }
    checked += 1;
    const rel = path.relative(binDir, filePath);
    const slices = archsOut.split(/\s+/).filter(Boolean);
    if (!slices.includes(expectedSlice)) {
      missingSlice.push({ file: rel, slices });
      continue;
    }
    const otoolOut = String(run("/usr/bin/otool", ["-arch", expectedSlice, "-l", filePath], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }));
    const minos = parseMachoMinos(otoolOut);
    if (!minos) {
      missingMinos.push(rel);
      continue;
    }
    histogram[minos] = (histogram[minos] || 0) + 1;
    const minosTuple = parseVersionTuple(minos);
    if (!minosTuple || compareVersionTuple(minosTuple, maxTuple) > 0) {
      overMinos.push({ file: rel, minos });
    }
  }

  if (checked === 0) {
    throw new Error(`No Mach-O binaries found under ${binDir}`);
  }
  if (missingSlice.length > 0) {
    const sample = missingSlice.slice(0, 10).map((x) => `${x.file} [${x.slices.join(",")}]`).join("; ");
    throw new Error(`Mach-O architecture mismatch (need ${expectedSlice}): ${missingSlice.length} file(s): ${sample}`);
  }
  if (missingMinos.length > 0) {
    throw new Error(`Mach-O missing LC_BUILD_VERSION/LC_VERSION_MIN_MACOSX: ${missingMinos.slice(0, 10).join(", ")}`);
  }
  if (overMinos.length > 0) {
    const sample = overMinos.slice(0, 10).map((x) => `${x.file} (minos ${x.minos})`).join("; ");
    throw new Error(
      `Mach-O minos exceeds macOS ${maxMinos} limit (${overMinos.length} file(s)): ${sample}`,
    );
  }
  return { checked, expectedSlice, maxMinos, histogram };
}

function readTrimmed(filePath) {
  return fs.readFileSync(filePath, "utf8").trim();
}

function verifyMetadata(stagedDir, rootDir) {
  const cliInternal = path.join(stagedDir, "bin", "flops-cli", "_internal");
  const coreInternal = path.join(stagedDir, "bin", "flops-core", "_internal");

  const bundledCliVer = readTrimmed(path.join(cliInternal, "cli_version.txt"));
  const expectedCoreVer = readTrimmed(path.join(cliInternal, "expected_core_version.txt"));
  const bundledCoreVer = readTrimmed(path.join(coreInternal, "python_core", "version.txt"));

  const repoCliVer = readTrimmed(path.join(rootDir, "cli_version.txt"));
  const repoCoreVer = readTrimmed(path.join(rootDir, "python_core", "version.txt"));

  if (!bundledCliVer || bundledCliVer !== repoCliVer) {
    throw new Error(`Bundled cli_version.txt mismatch: bundled=${bundledCliVer} repo=${repoCliVer}`);
  }
  if (!bundledCoreVer || bundledCoreVer !== repoCoreVer) {
    throw new Error(`Bundled python_core/version.txt mismatch: bundled=${bundledCoreVer} repo=${repoCoreVer}`);
  }
  if (expectedCoreVer !== bundledCoreVer) {
    throw new Error(`expected_core_version.txt mismatch: cli=${expectedCoreVer} core=${bundledCoreVer}`);
  }

  for (const rel of [
    path.join(cliInternal, "changelog.json"),
    path.join(coreInternal, "python_core", "changelog.json"),
  ]) {
    const parsed = JSON.parse(fs.readFileSync(rel, "utf8"));
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error(`Invalid bundled changelog.json: ${rel}`);
    }
  }

  return { cliVersion: bundledCliVer, coreVersion: bundledCoreVer };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpRequestJson(port, method, reqPath, payload) {
  return new Promise((resolve, reject) => {
    const body = payload !== undefined ? Buffer.from(JSON.stringify(payload), "utf8") : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        timeout: 20000,
        headers: body
          ? { "Content-Type": "application/json", "Content-Length": String(body.length) }
          : undefined,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode || 0, text, json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`HTTP timeout on ${method} ${reqPath}`)));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function execSpec(binaryPath, args, platform, arch) {
  if (platform === "darwin" && arch === "x64") {
    return { command: "/usr/bin/arch", args: ["-x86_64", binaryPath, ...args] };
  }
  return { command: binaryPath, args };
}

function waitForExit(child, timeoutMs = 5000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function runFrozenSrpArgon2Smoke(stagedDir, {
  platform,
  arch,
  expectedCoreVersion,
}) {
  const isWin = platform === "win32";
  const cliWrapper = path.join(stagedDir, "bin", isWin ? "flops.cmd" : "flops");
  const coreBinary = path.join(stagedDir, "bin", "flops-core", isWin ? "flops-core.exe" : "flops-core");

  const smokeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "flops-headless-smoke-"));
  const smokeEnv = {
    PATH: isWin ? process.env.PATH || "" : "/usr/bin:/bin",
    HOME: smokeRoot,
    USERPROFILE: smokeRoot,
    LOCALAPPDATA: smokeRoot,
    APPDATA: smokeRoot,
    TMPDIR: os.tmpdir(),
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    ...(isWin ? { SystemRoot: process.env.SystemRoot || "C:\\Windows", ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe" } : {}),
  };

  let mockServer = null;
  let coreProc = null;
  try {
    // 1. CLI & Core --help smoke
    for (const [label, binPath] of [["flops-cli", cliWrapper], ["flops-core", coreBinary]]) {
      const spec = isWin && binPath.endsWith(".cmd")
        ? { command: smokeEnv.ComSpec, args: ["/d", "/c", binPath, "--help"] }
        : execSpec(binPath, ["--help"], platform, arch);
      const res = spawnSync(spec.command, spec.args, {
        env: smokeEnv,
        encoding: "utf8",
        timeout: 30000,
      });
      if (res.error) throw res.error;
      if (res.status !== 0) {
        throw new Error(`${label} --help failed (status=${res.status}): ${(res.stderr || res.stdout || "").slice(0, 400)}`);
      }
    }

    // 2. Real frozen flops-core SRP-6a + Argon2id login challenge over loopback
    const received = {};
    mockServer = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        let body = {};
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch {}
        if (req.method === "POST" && req.url === "/api/srp/login/challenge") {
          received.challenge = body;
          const payload = JSON.stringify({
            session_id: "gate-srp-session-1",
            salt: "00112233445566778899aabbccddeeff",
            B: "1234567890abcdef".repeat(32),
          });
          res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
          res.end(payload);
          return;
        }
        if (req.method === "POST" && req.url === "/api/srp/login/proof") {
          received.proof = body;
          const payload = JSON.stringify({ detail: "gate_smoke_intercepted" });
          res.writeHead(401, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
          res.end(payload);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve, reject) => {
      mockServer.once("error", reject);
      mockServer.listen(0, "127.0.0.1", resolve);
    });
    const mockPort = mockServer.address().port;
    const corePort = await getFreePort();

    const spec = execSpec(coreBinary, ["--host", "127.0.0.1", "--port", String(corePort)], platform, arch);
    let stderrBuf = "";
    coreProc = spawn(spec.command, spec.args, {
      env: smokeEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    coreProc.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk.toString("utf8");
    });

    let health = null;
    for (let i = 0; i < 120; i++) {
      if (coreProc.exitCode !== null) break;
      try {
        const res = await httpRequestJson(corePort, "GET", "/health");
        if (res.status === 200 && res.json && res.json.ok) {
          health = res.json;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!health) {
      throw new Error(`Frozen flops-core failed /health (exit=${coreProc.exitCode}): ${stderrBuf.slice(0, 500)}`);
    }
    if (health.frozen !== true) {
      throw new Error(`Expected frozen=true from flops-core /health, got ${JSON.stringify(health)}`);
    }
    if (expectedCoreVersion && health.core_version !== expectedCoreVersion) {
      throw new Error(`Frozen flops-core /health version mismatch: got=${health.core_version} expected=${expectedCoreVersion}`);
    }

    const loginRes = await httpRequestJson(corePort, "POST", "/core/auth/login", {
      server_base_url: `http://127.0.0.1:${mockPort}`,
      user_id: "gate_smoke_user",
      password: "gate_smoke_password",
    });
    if (!received.challenge) {
      throw new Error(`SRP challenge did not reach loopback mock server (status=${loginRes.status}): ${loginRes.text.slice(0, 400)}`);
    }
    if (!received.proof) {
      throw new Error(`SRP/Argon2 proof failed inside frozen flops-core (status=${loginRes.status}): ${loginRes.text.slice(0, 400)}`);
    }
    const { session_id: sid, A, M1 } = received.proof;
    if (sid !== "gate-srp-session-1" || typeof A !== "string" || A.length < 256 || typeof M1 !== "string" || M1.length !== 64) {
      throw new Error(`Invalid SRP proof payload from frozen flops-core: ${JSON.stringify(received.proof).slice(0, 300)}`);
    }

    return {
      coreVersion: health.core_version,
      frozen: health.frozen,
      srpALength: A.length,
      srpM1Length: M1.length,
    };
  } finally {
    if (coreProc && coreProc.exitCode === null) {
      try { coreProc.kill("SIGTERM"); } catch {}
      await waitForExit(coreProc, 5000);
      if (coreProc.exitCode === null) {
        try { coreProc.kill("SIGKILL"); } catch {}
        await waitForExit(coreProc, 2000);
      }
    }
    if (mockServer) {
      await new Promise((r) => mockServer.close(() => r()));
    }
    fs.rmSync(smokeRoot, { recursive: true, force: true });
  }
}

async function verifyHeadlessBundle(stagedDir, {
  rootDir = path.resolve(__dirname, ".."),
  platform = process.platform,
  arch = process.arch,
  maxMacosMinos = String(process.env.MACOSX_DEPLOYMENT_TARGET || "").trim() || DEFAULT_MACOS_DEPLOYMENT_TARGET,
  skipRuntimeSmoke = false,
} = {}) {
  verifyLinks(stagedDir);
  const meta = verifyMetadata(stagedDir, rootDir);
  const caCore = verifyCertifiBundle(path.join(stagedDir, "bin", "flops-core"));
  const caCli = verifyCertifiBundle(path.join(stagedDir, "bin", "flops-cli"));

  let macho = null;
  if (platform === "darwin") {
    macho = auditMacosMachoBinaries(stagedDir, { arch, maxMinos: maxMacosMinos });
  }

  let smoke = null;
  if (!skipRuntimeSmoke) {
    smoke = await runFrozenSrpArgon2Smoke(stagedDir, {
      platform,
      arch,
      expectedCoreVersion: meta.coreVersion,
    });
  }

  return { meta, caCore, caCli, macho, smoke };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let stagedDir = null;
  let platform = process.platform;
  let arch = process.arch;
  let maxMacosMinos = String(process.env.MACOSX_DEPLOYMENT_TARGET || "").trim() || DEFAULT_MACOS_DEPLOYMENT_TARGET;
  let skipRuntimeSmoke = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--platform") platform = args[++i];
    else if (a === "--arch") arch = args[++i];
    else if (a === "--max-macos-minos") maxMacosMinos = args[++i];
    else if (a === "--skip-runtime-smoke") skipRuntimeSmoke = true;
    else if (!stagedDir) stagedDir = a;
    else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!stagedDir) {
    console.error("Usage: node scripts/verify-headless-bundle.cjs <stagedDir> [--platform <p>] [--arch <a>] [--max-macos-minos <v>] [--skip-runtime-smoke]");
    process.exit(2);
  }
  const absStaged = path.resolve(stagedDir);
  verifyHeadlessBundle(absStaged, { platform, arch, maxMacosMinos, skipRuntimeSmoke })
    .then((report) => {
      console.log(
        `[verify-headless-bundle] PASS metadata: cli=${report.meta.cliVersion} core=${report.meta.coreVersion}`,
      );
      console.log("[verify-headless-bundle] PASS portability links & certifi CA bundles (core+cli)");
      if (report.macho) {
        console.log(
          `[verify-headless-bundle] PASS Mach-O audit: ${report.macho.checked} binaries, slice=${report.macho.expectedSlice}, max_minos<=${report.macho.maxMinos}, histogram=${JSON.stringify(report.macho.histogram)}`,
        );
        console.log(
          "[verify-headless-bundle] Note: Mach-O minos verification is a build-time gate and does NOT replace real-OS testing on older macOS releases.",
        );
      }
      if (report.smoke) {
        console.log(
          `[verify-headless-bundle] PASS frozen runtime smoke: /health frozen=${report.smoke.frozen} core=${report.smoke.coreVersion}, SRP/Argon2 A(len=${report.smoke.srpALength}) M1(len=${report.smoke.srpM1Length})`,
        );
      }
    })
    .catch((err) => {
      console.error(`[verify-headless-bundle] FAIL: ${err && err.message ? err.message : err}`);
      process.exit(1);
    });
}

module.exports = {
  parseVersionTuple,
  compareVersionTuple,
  parseMachoMinos,
  auditMacosMachoBinaries,
  verifyMetadata,
  runFrozenSrpArgon2Smoke,
  verifyHeadlessBundle,
};
