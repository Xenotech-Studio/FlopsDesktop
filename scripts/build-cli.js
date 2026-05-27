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
  const result = spawnSync(command, args, { stdio: "inherit", cwd: rootDir });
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

const py = process.platform === "win32" ? "python" : "python3";
run(py, [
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
  cliSource,
]);

const outputPath = path.join(cliDistDir, bundleDirName, binaryName);
if (!fs.existsSync(outputPath)) {
  console.error(`cli binary not generated: ${outputPath}`);
  process.exit(1);
}
console.log(`built cli binary: ${outputPath}`);
