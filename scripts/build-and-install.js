#!/usr/bin/env node
/**
 * 先构建桌面包，再静默安装并可选自动运行。
 * 用法: node build-and-install.js [quick]
 *   - 无参数: desktop 构建（完整）
 *   - quick: quick 构建（不签名，更快）
 */

const { spawnSync } = require("child_process");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const target = (process.argv[2] || "desktop").toLowerCase() === "quick" ? "quick" : "desktop";

const buildResult = spawnSync(process.execPath, [path.join(rootDir, "scripts", "build-all.js"), target], {
  stdio: "inherit",
  cwd: rootDir,
});

if (buildResult.status !== 0) {
  process.exit(buildResult.status ?? 1);
}

const installResult = spawnSync(process.execPath, [path.join(rootDir, "scripts", "install-silent.js")], {
  stdio: "inherit",
  cwd: rootDir,
});

process.exit(installResult.status !== undefined && installResult.status !== null ? installResult.status : 0);
