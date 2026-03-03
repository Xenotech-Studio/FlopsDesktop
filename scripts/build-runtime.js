#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const rootDir = path.resolve(__dirname, "..");
const runtimeSource = path.join(rootDir, "python_core", "runtime.py");
const platformKey = process.platform;
const runtimeDistDir = path.join(rootDir, "build", "runtime", platformKey);
const workDir = path.join(rootDir, "build", ".pyinstaller-runtime");
const bundleDirName = "flops-core";
const binaryName = process.platform === "win32" ? "flops-core.exe" : "flops-core";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit", cwd: rootDir });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

if (!fs.existsSync(runtimeSource)) {
  console.error(`runtime source not found: ${runtimeSource}`);
  process.exit(1);
}

fs.mkdirSync(runtimeDistDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.rmSync(path.join(runtimeDistDir, bundleDirName), { recursive: true, force: true });
fs.rmSync(path.join(runtimeDistDir, binaryName), { recursive: true, force: true });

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
  runtimeDistDir,
  "--workpath",
  workDir,
  "--specpath",
  workDir,
  runtimeSource,
]);

const outputPath = path.join(runtimeDistDir, bundleDirName, binaryName);
if (!fs.existsSync(outputPath)) {
  console.error(`runtime binary not generated: ${outputPath}`);
  process.exit(1);
}
console.log(`built runtime binary: ${outputPath}`);
