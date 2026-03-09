#!/usr/bin/env node
/**
 * 在 release 目录找到 NSIS 安装包并静默安装（/S）。
 * 需先执行 yarn build，再由 build:install 调用本脚本。
 * 安装目标为“为全体用户安装”（由 nsis.perMachine 决定）。
 * Windows 上会请求管理员权限（UAC 弹窗一次），否则静默安装会失败。
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const releaseDir = path.join(rootDir, "release");

function findSetupExe() {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
  const version = (pkg.version || "").trim();
  if (!version) {
    console.error("package.json 中未指定 version");
    return null;
  }
  const setupPath = path.join(releaseDir, `FlopsDesktop Setup ${version}.exe`);
  if (!fs.existsSync(setupPath)) {
    console.error(`未找到 ${path.basename(setupPath)}，请先执行 yarn build`);
    return null;
  }
  return setupPath;
}

const setupPath = findSetupExe();
if (!setupPath) {
  console.error("release 目录下未找到 FlopsDesktop Setup xxx.exe，请先执行 yarn build");
  process.exit(1);
}

console.log("正在静默安装:", path.basename(setupPath));

let result;
if (process.platform === "win32") {
  // 为全体用户安装需要管理员权限，用 PowerShell 提权并静默安装（会弹出一次 UAC）
  const quotedPath = setupPath.replace(/'/g, "''");
  const ps = `Start-Process -FilePath '${quotedPath}' -ArgumentList '/S' -Verb RunAs -Wait -PassThru | ForEach-Object { exit $_.ExitCode }`;
  result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
    stdio: "inherit",
    cwd: rootDir,
  });
} else {
  result = spawnSync(setupPath, ["/S"], {
    stdio: "inherit",
    cwd: rootDir,
  });
}

const exitCode = result.status !== undefined && result.status !== null ? result.status : (result.signal ? 1 : 0);
if (exitCode !== 0) {
  console.error("安装程序退出码:", exitCode);
  process.exit(exitCode);
}

process.exit(0);
