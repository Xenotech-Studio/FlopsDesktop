#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const cliSource = path.join(rootDir, "python_cli", "flops_cli.py");
const platformKey = process.platform;
const cliDistDir = path.join(rootDir, "build", "cli", platformKey);
const workDir = path.join(rootDir, "build", ".pyinstaller-cli");
const bundleDirName = "flops-cli";
const binaryName = process.platform === "win32" ? "flops-cli.exe" : "flops-cli";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: rootDir, env: buildEnv });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

if (!fs.existsSync(cliSource)) {
  console.error(`cli source not found: ${cliSource}`);
  process.exit(1);
}

fs.mkdirSync(cliDistDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.rmSync(path.join(cliDistDir, bundleDirName), { recursive: true, force: true });
fs.rmSync(path.join(cliDistDir, binaryName), { recursive: true, force: true });

// PyInstaller 不自动收集非 .py 资源。cli 启动时读 cli_version.txt 报版本,
// 不显式 --add-data 进 _MEIPASS 的话,bundled 包内根本没这文件,fallback 0.0.0,
// 然后被 server min_supported_versions gate 直接 426。同理把 changelog.json 也带上。
const addDataSep = process.platform === "win32" ? ";" : ":";
const cliVersionTxt = path.join(rootDir, "cli_version.txt");
const cliChangelogJson = path.join(rootDir, "python_cli", "changelog.json");
const addDataArgs = [];
for (const absPath of [cliVersionTxt, cliChangelogJson]) {
  if (fs.existsSync(absPath)) {
    addDataArgs.push("--add-data", `${path.resolve(absPath)}${addDataSep}.`);
  }
}

// CLI 0.1.0+ 自动 restart core 决策依赖"打包时同包 core 版本":snapshot 当前
// python_core/version.txt 内容为 expected_core_version.txt 嵌入 cli bundle。
// 用户机器上若本地 core 版本 != 此值,且无 executor 后台任务时,cli 自动重启。
const coreVersionSrc = path.join(rootDir, "python_core", "version.txt");
const cliExtraDir = path.join(rootDir, "build", ".cli-extra");
fs.mkdirSync(cliExtraDir, { recursive: true });
const expectedCoreVersionPath = path.join(cliExtraDir, "expected_core_version.txt");
if (fs.existsSync(coreVersionSrc)) {
  fs.copyFileSync(coreVersionSrc, expectedCoreVersionPath);
  addDataArgs.push("--add-data", `${expectedCoreVersionPath}${addDataSep}.`);
}

const { createBuildEnvironment } = require("./python-build-env.js");
const { python: py, env: buildEnv } = createBuildEnvironment("cli", [
  path.join(rootDir, "python_core", "requirements.txt"),
  path.join(rootDir, "python_cli", "requirements.txt"),
]);
run(py, [
  "-I",
  "-m",
  "PyInstaller",
  "--noconfirm",
  "--clean",
  "--onedir",
  "--name",
  bundleDirName,
  "--distpath",
  cliDistDir,
  "--workpath",
  workDir,
  "--specpath",
  workDir,
  ...addDataArgs,
  // setuptools 84 起不再 vendor appdirs/packaging 到 pkg_resources.extern 下；
  // pkg_resources 的 PyInstaller runtime hook（pyi_rth_pkgres）在 pkg_resources/extern/__init__.py
  // 里用 load_module 动态 import 这两个包，AST 静态扫描追不到 → 不打包 → 运行时
  // ImportError: The 'appdirs' package is required，启动即崩。旧版 setuptools 靠 vendored
  // 模块侥幸能跑，构建机 setuptools 升级后就漏了，显式声明保底。
  // 显式收集 certifi 模块与 cacert.pem 数据文件（flops_cli -> shared/tls.py）。
  "--hidden-import=certifi",
  "--collect-data=certifi",
  "--hidden-import=yaml",
  "--hidden-import=appdirs",
  "--hidden-import=packaging",
  "--paths", rootDir,
  cliSource,
]);

const outputPath = path.join(cliDistDir, bundleDirName, binaryName);
if (!fs.existsSync(outputPath)) {
  console.error(`cli binary not generated: ${outputPath}`);
  process.exit(1);
}
console.log(`built cli binary: ${outputPath}`);
