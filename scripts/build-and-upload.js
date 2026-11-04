#!/usr/bin/env node
/**
 * 构建桌面端并上传到 Flops 后端（写入 COS + Redis），版本默认未发布，需在 Web 后台点击「发布」后客户端才能检测到更新。
 * 配置优先级：FlopsDesktop/upload-config.json（已 gitignore）> 环境变量。
 * 配置文件格式：{ "FLOPS_SERVER_URL": "https://...", "FLOPS_ACCESS_TOKEN": "..." }
 *
 * 后端约定（macOS，按架构分两条记录）：
 * - platform=darwin-arm64（Apple 芯片）或 darwin-x64（Intel），由 release/ 目录或环境变量 FLOPS_DESKTOP_MAC_PLATFORM 判定。
 * - 同一架构同一版本两次 POST：artifact=zip、artifact=dmg，合并为一条记录。
 * - Apple 芯片自动更新：/api/desktop-update/latest-mac.yml；Intel：客户端 feed 指向 …/api/desktop-update-mac-x64。
 * - 若某版本缺少 zip 或 dmg 任一，则该版本视为损坏：Web 不展示、自动更新接口不返回该版本。
 */

const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const rootDir = path.resolve(__dirname, "..");
const releaseMeta = require("./release-metadata.js");
const rawBuildTarget = (process.argv[2] || "desktop").toLowerCase();
const buildTarget =
  rawBuildTarget === "quick"
    ? "quick"
    : rawBuildTarget === "desktop-mac-x64"
      ? "desktop-mac-x64"
      : "desktop";

const configPath = path.join(rootDir, "upload-config.json");
let baseUrl = (process.env.FLOPS_SERVER_URL || "").trim().replace(/\/$/, "");
let token = (process.env.FLOPS_ACCESS_TOKEN || "").trim();
if (fs.existsSync(configPath)) {
  try {
    const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
    baseUrl = (data.FLOPS_SERVER_URL || data.serverUrl || baseUrl).trim().replace(/\/$/, "");
    token = (data.FLOPS_ACCESS_TOKEN || data.accessToken || token).trim();
  } catch (e) {
    console.warn("Warning: could not parse upload-config.json, using env (configuration values omitted).");
  }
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

// 1) 先执行构建（desktop=完整/签名，quick=快速不签名）
console.log("Building desktop package (" + buildTarget + ")...");
run(process.execPath, [path.join(rootDir, "scripts", "build-all.js"), buildTarget]);

// 2) 确定要上传的文件。Windows: 一个 .exe；macOS: 必须同时有 .zip 和 .dmg，缺一即报错
const releaseDir = path.join(rootDir, "release");
if (!fs.existsSync(releaseDir)) {
  console.error("release/ not found");
  process.exit(1);
}
const pkgVersion = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")).version || "";
const files = fs.readdirSync(releaseDir);
const isWin = process.platform === "win32";

function detectMacDistributionPlatform() {
  const env = (process.env.FLOPS_DESKTOP_MAC_PLATFORM || "").trim().toLowerCase();
  if (env === "darwin-arm64" || env === "darwin-x64") return env;
  if (buildTarget === "desktop-mac-x64") return "darwin-x64";
  const hasArmDir = fs.existsSync(path.join(releaseDir, "mac-arm64"));
  const hasX64Dir = fs.existsSync(path.join(releaseDir, "mac-x64"));
  if (hasX64Dir && !hasArmDir) return "darwin-x64";
  if (hasArmDir && !hasX64Dir) return "darwin-arm64";
  if (hasArmDir && hasX64Dir) {
    return process.arch === "arm64" ? "darwin-arm64" : "darwin-x64";
  }
  if (fs.existsSync(path.join(releaseDir, "mac"))) return "darwin-arm64";
  return "darwin-arm64";
}

/** 要上传的项：{ path, filename, platform, artifact }，artifact 仅 macOS 有：zip | dmg */
let toUpload = [];
if (isWin) {
  const exes = files.filter((f) => f.endsWith(".exe") && !f.toLowerCase().includes("uninstall"));
  const exe = exes.find((f) => pkgVersion && f.includes(pkgVersion)) || exes[0];
  if (!exe) {
    console.error("No .exe installer found in release/");
    process.exit(1);
  }
  toUpload.push({ path: path.join(releaseDir, exe), filename: exe, platform: "win32", artifact: null });
} else {
  const zips = files.filter((f) => f.endsWith(".zip")).filter((f) => !pkgVersion || f.includes(pkgVersion));
  const dmgs = files.filter((f) => f.endsWith(".dmg")).filter((f) => !pkgVersion || f.includes(pkgVersion));
  const zipFile = zips.length > 0 ? zips[0] : null;
  const dmgFile = dmgs.length > 0 ? dmgs[0] : null;
  if (!zipFile || !dmgFile) {
    console.error("macOS 必须同时存在 .zip 和 .dmg 才能上传，缺一即视为损坏。");
    if (!zipFile) console.error("  - 缺少 .zip（应用内更新需要）");
    if (!dmgFile) console.error("  - 缺少 .dmg（Web 后台下载需要）");
    process.exit(1);
  }
  const macPlatform = detectMacDistributionPlatform();
  console.log("macOS upload platform:", macPlatform);
  toUpload.push({ path: path.join(releaseDir, zipFile), filename: zipFile, platform: macPlatform, artifact: "zip" });
  toUpload.push({ path: path.join(releaseDir, dmgFile), filename: dmgFile, platform: macPlatform, artifact: "dmg" });
}

// Validate the actual update ZIP before any upload, not merely a build directory.
if (!isWin) {
  run(process.execPath, [path.join(rootDir, 'scripts', 'verify-browser-release.cjs'),
    toUpload.find(x => x.artifact === 'zip').path, toUpload.find(x => x.artifact === 'dmg').path]);
}

if (!baseUrl || !token) {
  console.error("Missing FLOPS_SERVER_URL or FLOPS_ACCESS_TOKEN.");
  console.error("Create FlopsDesktop/upload-config.json (see Web 管理后台「桌面端版本」一键复制) or set env.");
  process.exit(1);
}

// 3) 逐个上传。后端需支持：macOS 两次请求（artifact=zip、artifact=dmg）合并为同一版本；仅当 zip+dmg 都存在时该版本才有效
const version = pkgVersion || null;
const { Transform } = require("stream");
const FormData = require("form-data");
const https = require("https");
const http = require("http");
const url = `${baseUrl}/api/admin/desktop-releases/upload`;
const isHttps = url.startsWith("https");

function formatBytes(n) {
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + " GB";
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}

function uploadOne(item) {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", fs.createReadStream(item.path), { filename: item.filename });
    form.append("platform", item.platform);
    if (version) form.append("version", version);
    if (item.artifact) form.append("artifact", item.artifact);
    const coreV = releaseMeta.readCoreVersion(rootDir);
    form.append("bundled_core_version", coreV);
    form.append("artifact_changelog_json", releaseMeta.readDesktopChangelogJsonString(rootDir));
    form.append("core_changelog_json", releaseMeta.readCoreChangelogJsonString(rootDir));

    let totalBytes = 0;
    try {
      totalBytes = form.getLengthSync();
    } catch (_) {
      totalBytes = fs.statSync(item.path).size + 1024;
    }

    const progressStream = new Transform({
      transform(chunk, _enc, cb) {
        progressStream.sent = (progressStream.sent || 0) + chunk.length;
        const pct = totalBytes > 0 ? Math.min(100, (progressStream.sent / totalBytes) * 100) : 0;
        const barLen = 24;
        const filled = Math.round((pct / 100) * barLen);
        const bar = "[" + "=".repeat(filled) + ">".repeat(filled < barLen ? 1 : 0) + " ".repeat(barLen - filled - (filled < barLen ? 1 : 0)) + "]";
        const label = item.artifact ? ` ${item.artifact}` : "";
        process.stdout.write(`\r 上传${label} ${bar} ${pct.toFixed(1)}% (${formatBytes(progressStream.sent)} / ${formatBytes(totalBytes)})    `);
        cb(null, chunk);
      },
    });

    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port || (isHttps ? 443 : 80),
      path: urlObj.pathname + urlObj.search,
      method: "POST",
      headers: {
        ...form.getHeaders(),
        Authorization: `Bearer ${token}`,
      },
    };

    const req = (isHttps ? https : http).request(options, (res) => {
      process.stdout.write("\r" + " ".repeat(80) + "\r");
      let body = "";
      res.on("data", (c) => (body += c));
      function finish() {
        req.destroy();
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${body}`));
        }
      }
      res.on("end", finish);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        res.setTimeout(5000, () => {
          if (body.length > 0) finish();
        });
      }
    });
    req.on("error", (e) => {
      process.stdout.write("\r" + " ".repeat(80) + "\r");
      reject(e);
    });
    form.pipe(progressStream).pipe(req);
  });
}

(async () => {
  console.log("Uploading to", baseUrl, "(" + toUpload.length + " file(s))...");
  for (let i = 0; i < toUpload.length; i++) {
    const label = toUpload[i].artifact ? ` (${toUpload[i].artifact})` : "";
    try {
      await uploadOne(toUpload[i]);
      console.log("Upload OK" + label + ":", toUpload[i].filename);
    } catch (e) {
      console.error("Upload failed" + label + ":", e.message || e);
      process.exit(1);
    }
  }
  console.log(`Version ${version || "(no version)"} uploaded. Publish it in Flops Web Admin to enable auto-update.`);
  process.exit(0);
})();
