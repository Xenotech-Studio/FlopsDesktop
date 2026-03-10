#!/usr/bin/env node
/**
 * 构建桌面端并上传到 Flops 后端（写入 COS + Redis），版本默认未发布，需在 Web 后台点击「发布」后客户端才能检测到更新。
 * 配置优先级：FlopsDesktop/upload-config.json（已 gitignore）> 环境变量。
 * 配置文件格式：{ "FLOPS_SERVER_URL": "https://...", "FLOPS_ACCESS_TOKEN": "..." }
 */

const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const rootDir = path.resolve(__dirname, "..");
const buildTarget = (process.argv[2] || "desktop").toLowerCase() === "quick" ? "quick" : "desktop";

const configPath = path.join(rootDir, "upload-config.json");
let baseUrl = (process.env.FLOPS_SERVER_URL || "").trim().replace(/\/$/, "");
let token = (process.env.FLOPS_ACCESS_TOKEN || "").trim();
if (fs.existsSync(configPath)) {
  try {
    const data = JSON.parse(fs.readFileSync(configPath, "utf8"));
    baseUrl = (data.FLOPS_SERVER_URL || data.serverUrl || baseUrl).trim().replace(/\/$/, "");
    token = (data.FLOPS_ACCESS_TOKEN || data.accessToken || token).trim();
  } catch (e) {
    console.warn("Warning: could not parse upload-config.json, using env:", e.message);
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

// 2) 在 release 目录找当前平台的安装包（.exe 或 .dmg），优先匹配当前版本号
const releaseDir = path.join(rootDir, "release");
if (!fs.existsSync(releaseDir)) {
  console.error("release/ not found");
  process.exit(1);
}
const pkgVersion = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8")).version || "";
const files = fs.readdirSync(releaseDir);
const isWin = process.platform === "win32";
const candidates = isWin
  ? files.filter((f) => f.endsWith(".exe") && !f.toLowerCase().includes("uninstall"))
  : files.filter((f) => f.endsWith(".dmg"));
const installer = candidates.find((f) => pkgVersion && f.includes(pkgVersion)) || candidates[0];
if (!installer) {
  console.error(isWin ? "No .exe installer found in release/" : "No .dmg found in release/");
  process.exit(1);
}
if (pkgVersion && !installer.includes(pkgVersion)) {
  console.warn(`Warning: installer "${installer}" does not match package.json version "${pkgVersion}". Old build artifacts may be present in release/.`);
}
const installerPath = path.join(releaseDir, installer);
const platform = installer.endsWith(".exe") ? "win32" : "darwin";

if (!baseUrl || !token) {
  console.error("Missing FLOPS_SERVER_URL or FLOPS_ACCESS_TOKEN.");
  console.error("Create FlopsDesktop/upload-config.json (see Web 管理后台「桌面端版本」一键复制) or set env.");
  process.exit(1);
}

// 3) 上传（版本与 package.json 一致，便于后端记录）
const version = pkgVersion || null;

const { Transform } = require("stream");
const FormData = require("form-data");
const https = require("https");
const http = require("http");
const url = `${baseUrl}/api/admin/desktop-releases/upload`;
const isHttps = url.startsWith("https");
const form = new FormData();
form.append("file", fs.createReadStream(installerPath), { filename: installer });
form.append("platform", platform);
if (version) form.append("version", version);

let totalBytes = 0;
try {
  totalBytes = form.getLengthSync();
} catch (_) {
  totalBytes = fs.statSync(installerPath).size + 1024;
}

function formatBytes(n) {
  if (n >= 1024 * 1024 * 1024) return (n / (1024 * 1024 * 1024)).toFixed(1) + " GB";
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return n + " B";
}

const progressStream = new Transform({
  transform(chunk, _enc, cb) {
    progressStream.sent = (progressStream.sent || 0) + chunk.length;
    const pct = totalBytes > 0 ? Math.min(100, (progressStream.sent / totalBytes) * 100) : 0;
    const barLen = 24;
    const filled = Math.round((pct / 100) * barLen);
    const bar = "[" + "=".repeat(filled) + ">".repeat(filled < barLen ? 1 : 0) + " ".repeat(barLen - filled - (filled < barLen ? 1 : 0)) + "]";
    process.stdout.write(`\r 上传中 ${bar} ${pct.toFixed(1)}% (${formatBytes(progressStream.sent)} / ${formatBytes(totalBytes)})    `);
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

console.log("Uploading to", baseUrl, "...");
const request = (isHttps ? https : http).request(options, (res) => {
  process.stdout.write("\r" + " ".repeat(80) + "\r");
  let body = "";
  res.on("data", (c) => (body += c));
  function finish() {
    request.destroy();
    if (res.statusCode >= 200 && res.statusCode < 300) {
      console.log("Upload OK:", body);
      try {
        const j = JSON.parse(body);
        console.log(`Version ${j.version} (${j.platform || platform}) uploaded. Publish it in Flops Web Admin to enable auto-update.`);
      } catch (_) {}
      process.exit(0);
    } else {
      console.error("Upload failed:", res.statusCode, body);
      process.exit(1);
    }
  }
  res.on("end", finish);
  // 服务端已返回 200 但未正确关闭连接时，避免进程一直挂起（如反向代理 keep-alive）
  if (res.statusCode >= 200 && res.statusCode < 300) {
    res.setTimeout(5000, () => {
      if (body.length > 0) finish();
    });
  }
});
request.on("error", (e) => {
  process.stdout.write("\r" + " ".repeat(80) + "\r");
  console.error("Request error:", e.message);
  process.exit(1);
});
form.pipe(progressStream).pipe(request);
