#!/usr/bin/env node
/**
 * 构建桌面端并上传到 Flops 后端（写入 COS + Redis），版本默认未发布，需在 Web 后台点击「发布」后客户端才能检测到更新。
 * 环境变量：
 *   FLOPS_SERVER_URL  必填，例如 https://api.xenotech.studio
 *   FLOPS_ACCESS_TOKEN  必填，steven 账号的 Bearer Token（登录后获取）
 */

const { spawnSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const rootDir = path.resolve(__dirname, "..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    cwd: options.cwd || rootDir,
    env: options.env || process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

// 1) 先执行完整 desktop 构建
console.log("Building desktop package...");
run(process.execPath, [path.join(rootDir, "scripts", "build-all.js"), "desktop"]);

// 2) 在 release 目录找 exe
const releaseDir = path.join(rootDir, "release");
if (!fs.existsSync(releaseDir)) {
  console.error("release/ not found");
  process.exit(1);
}
const files = fs.readdirSync(releaseDir);
const exe = files.find((f) => f.endsWith(".exe") && !f.toLowerCase().includes("uninstall"));
if (!exe) {
  console.error("No .exe installer found in release/");
  process.exit(1);
}
const exePath = path.join(releaseDir, exe);

const baseUrl = (process.env.FLOPS_SERVER_URL || "").trim().replace(/\/$/, "");
const token = (process.env.FLOPS_ACCESS_TOKEN || "").trim();
if (!baseUrl || !token) {
  console.error("Set FLOPS_SERVER_URL and FLOPS_ACCESS_TOKEN (steven login token)");
  process.exit(1);
}

// 3) 上传（版本与 package.json 一致，便于后端记录）
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const version = (pkg.version || "").trim() || null;

const FormData = require("form-data");
const https = require("https");
const http = require("http");
const url = `${baseUrl}/api/admin/desktop-releases/upload`;
const isHttps = url.startsWith("https");
const form = new FormData();
form.append("file", fs.createReadStream(exePath), { filename: exe });
if (version) form.append("version", version);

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

const request = (isHttps ? https : http).request(options, (res) => {
  let body = "";
  res.on("data", (c) => (body += c));
  res.on("end", () => {
    if (res.statusCode >= 200 && res.statusCode < 300) {
      console.log("Upload OK:", body);
      try {
        const j = JSON.parse(body);
        console.log(`Version ${j.version} uploaded. Publish it in Flops Web Admin to enable auto-update.`);
      } catch (_) {}
    } else {
      console.error("Upload failed:", res.statusCode, body);
      process.exit(1);
    }
  });
});
request.on("error", (e) => {
  console.error("Request error:", e.message);
  process.exit(1);
});
form.pipe(request);
