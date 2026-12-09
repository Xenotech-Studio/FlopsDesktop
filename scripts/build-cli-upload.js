#!/usr/bin/env node
/**
 * 构建 Headless 包（CLI + Core）并上传到 Flops 后端（COS + Redis），与 build-and-upload.js 使用相同鉴权。
 * 配置：FlopsDesktop/upload-config.json 或环境变量 FLOPS_SERVER_URL、FLOPS_ACCESS_TOKEN。
 *
 * 用法：在已产出 tar.gz 的平台（Linux/macOS）上执行
 *   yarn cli:build-upload
 *   node scripts/build-cli-upload.js [path/to/flops-headless-*.tar.gz]
 *
 * 若未传路径，则在 release/ 下查找与当前机器匹配的 flops-headless-{platform}-{arch}.tar.gz，
 * 并从文件名推断 variant（如 linux-x64）。
 */

const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const rootDir = path.resolve(__dirname, "..");
const releaseMeta = require("./release-metadata.js");
const configPath = path.join(rootDir, "upload-config.json");
const cliVersionPath = path.join(rootDir, "cli_version.txt");
let baseUrl = (process.env.FLOPS_SERVER_URL || "").trim().replace(/\/$/, "");
let token = (process.env.FLOPS_ACCESS_TOKEN || "").trim();
if (fs.existsSync(configPath)) {
  try {
    const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
    baseUrl = (data.FLOPS_SERVER_URL || data.serverUrl || baseUrl).trim().replace(/\/$/, "");
    token = (data.FLOPS_ACCESS_TOKEN || data.accessToken || token).trim();
  } catch (e) {
    console.warn("Warning: could not parse upload-config.json (configuration values omitted).");
  }
}

function getCliVersion() {
  const vFromEnv = String(process.env.FLOPS_CLI_VERSION || "").trim();
  if (vFromEnv) return vFromEnv;
  if (fs.existsSync(cliVersionPath)) {
    const v = String(fs.readFileSync(cliVersionPath, "utf8")).trim();
    if (v) return v;
  }
  return "0.0.2";
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    cwd: options.cwd || rootDir,
    env: options.env || process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

function platformArchToVariant(platformKey, archKey) {
  const p = String(platformKey || "").toLowerCase();
  const a = String(archKey || "").toLowerCase();
  if (p === "linux" && a === "x64") return "linux-x64";
  if (p === "linux" && a === "arm64") return "linux-arm64";
  if (p === "darwin" && a === "x64") return "darwin-x64";
  if (p === "darwin" && a === "arm64") return "darwin-arm64";
  if ((p === "win32" || p === "windows") && a === "x64") return "windows-x64";
  return null;
}

function parseVariantFromTarballName(filename) {
  const m = String(filename).match(/^flops-headless-([^/]+)\.(tar\.gz|tgz|zip)$/i);
  if (!m) return null;
  const rest = m[1].toLowerCase();
  const parts = rest.split("-");
  if (parts.length < 2) return null;
  const arch = parts.pop();
  const os = parts.join("-");
  return platformArchToVariant(os, arch);
}

const cliVersion = getCliVersion();

const argPath = process.argv[2];
let tarballPath;
let variant;

if (argPath) {
  tarballPath = path.isAbsolute(argPath) ? argPath : path.join(process.cwd(), argPath);
  variant = parseVariantFromTarballName(path.basename(tarballPath));
  if (!variant) {
    console.error("无法从文件名推断 variant，请使用 flops-headless-{os}-{arch}.{tar.gz|zip} 命名。");
    process.exit(1);
  }
} else {
  console.log("Running build-headless.js …");
  run(process.execPath, [path.join(rootDir, "scripts", "build-headless.js")], { cwd: rootDir });
  const releaseDir = path.join(rootDir, "release");
  const platformKey =
    process.platform === "darwin"
      ? "darwin"
      : process.platform === "win32"
        ? "win32"
        : "linux";
  const archKey = process.arch === "arm64" ? "arm64" : "x64";
  variant = platformArchToVariant(platformKey, archKey);
  const ext = process.platform === "win32" ? "zip" : "tar.gz";
  const name = `flops-headless-${platformKey}-${archKey}.${ext}`;
  tarballPath = path.join(releaseDir, name);
  if (!fs.existsSync(tarballPath)) {
    console.error("Expected package not found:", tarballPath);
    process.exit(1);
  }
}

if (!baseUrl || !token) {
  console.error("Missing FLOPS_SERVER_URL or FLOPS_ACCESS_TOKEN (or upload-config.json).");
  process.exit(1);
}

function uploadOne() {
  const filename = path.basename(tarballPath);
  const fileBuf = fs.readFileSync(tarballPath);
  const mime = filename.toLowerCase().endsWith(".zip") ? "application/zip" : "application/gzip";
  const fileBlob = new Blob([fileBuf], { type: mime });
  const form = new FormData();
  form.append("file", fileBlob, filename);
  form.append("version", cliVersion);
  form.append("variant", variant);
  const coreV = releaseMeta.readCoreVersion(rootDir);
  form.append("bundled_core_version", coreV);
  form.append("artifact_changelog_json", releaseMeta.readCliChangelogJsonString(rootDir));
  form.append("core_changelog_json", releaseMeta.readCoreChangelogJsonString(rootDir));
  return fetch(`${baseUrl}/api/admin/cli-releases/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    body: form,
  }).then(async (res) => {
    const body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body}`);
    return body;
  });
}

(async () => {
  console.log("Upload CLI headless:", tarballPath, "variant=", variant, "version=", cliVersion);
  try {
    await uploadOne();
    console.log("Upload OK — current state: BETA (uploaded but unpublished).");
    try {
      const response = await fetch(`${baseUrl}/api/cli/info`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const info = await response.json();
      const command = process.platform === "win32"
        ? info.install_pwsh_one_liner_beta : info.install_shell_one_liner_beta;
      if (command) console.log(`  Beta testers can install with:\n    ${command}`);
    } catch (error) {
      console.warn(`  Could not read the install command: ${error.message}`);
    }
    console.log("  Stable users will not see this version until you publish in Flops Web Admin → CLI 版本.");
  } catch (e) {
    console.error("Upload failed:", e.message || e);
    process.exit(1);
  }
})();
