#!/usr/bin/env node
/**
 * 构建完成后自动安装到本机：
 * - Windows: 在 release 目录找到 NSIS 安装包并静默安装（/S），会弹一次 UAC。
 * - macOS: 将 release/mac-arm64（或 mac）/FlopsDesktop.app 复制到 /Applications，会弹一次管理员密码。
 * 需先执行 yarn build（或 build:install 里的 build），再由 build:install 调用本脚本。
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const releaseDir = path.join(rootDir, "release");

function findMacApp() {
  if (!fs.existsSync(releaseDir)) return null;
  const subdirs = ["mac-arm64", "mac-x64", "mac"];
  for (const sub of subdirs) {
    const appPath = path.join(releaseDir, sub, "FlopsDesktop.app");
    if (fs.existsSync(appPath)) return appPath;
  }
  const names = fs.readdirSync(releaseDir);
  for (const name of names) {
    if (name.startsWith("mac")) {
      const appPath = path.join(releaseDir, name, "FlopsDesktop.app");
      if (fs.existsSync(appPath)) return appPath;
    }
  }
  return null;
}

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

let exitCode = 0;

if (process.platform === "darwin") {
  const appPath = findMacApp();
  if (!appPath) {
    console.error("release 目录下未找到 FlopsDesktop.app（请先执行 yarn build）");
    process.exit(1);
  }
  console.log("正在安装到 /Applications/FlopsDesktop.app（可能需要输入一次管理员密码）");
  // 用 osascript 提权复制，会弹一次密码框；路径传给 AppleScript 再 quoted form 避免空格/特殊字符问题
  const setPath = `set appPath to "${appPath.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const doCopy =
    'do shell script "rm -rf /Applications/FlopsDesktop.app; cp -R " & quoted form of appPath & " " & quoted form of "/Applications" with administrator privileges';
  const result = spawnSync("osascript", ["-e", setPath, "-e", doCopy], { stdio: "inherit", cwd: rootDir });
  exitCode = result.status != null ? result.status : (result.signal ? 1 : 0);
  if (exitCode === 0) console.log("已安装到 /Applications/FlopsDesktop.app");
  process.exit(exitCode);
}

if (process.platform !== "win32") {
  console.log("当前平台暂不支持自动安装，请从 release 目录手动安装。");
  process.exit(0);
}

const setupPath = findSetupExe();
if (!setupPath) {
  console.error("release 目录下未找到 FlopsDesktop Setup xxx.exe，请先执行 yarn build");
  process.exit(1);
}

console.log("正在静默安装:", path.basename(setupPath));

const quotedPath = setupPath.replace(/'/g, "''");
const ps = `Start-Process -FilePath '${quotedPath}' -ArgumentList '/S' -Verb RunAs -Wait -PassThru | ForEach-Object { exit $_.ExitCode }`;
const result = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps], {
  stdio: "inherit",
  cwd: rootDir,
});

exitCode = result.status !== undefined && result.status !== null ? result.status : (result.signal ? 1 : 0);
if (exitCode !== 0) {
  console.error("安装程序退出码:", exitCode);
}
process.exit(exitCode);
