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
  cliSource,
]);

const outputPath = path.join(cliDistDir, bundleDirName, binaryName);
if (!fs.existsSync(outputPath)) {
  console.error(`cli binary not generated: ${outputPath}`);
  process.exit(1);
}
console.log(`built cli binary: ${outputPath}`);
