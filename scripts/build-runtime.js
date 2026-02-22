#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");
const runtimeEntry = path.join(projectRoot, "python_core", "runtime.py");
const platformOutputDir = path.join(projectRoot, "build", "runtime", process.platform);
const tempDir = path.join(projectRoot, "build", ".pyinstaller");
const runtimeName = "flops-runtime";
const runtimeBinaryName = process.platform === "win32" ? `${runtimeName}.exe` : runtimeName;
const runtimeBinaryPath = path.join(platformOutputDir, runtimeBinaryName);

function runCommand(command, args, errorMessage) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(errorMessage);
  }
}

function ensurePyInstaller(pythonCommand) {
  const check = spawnSync(pythonCommand, ["-m", "PyInstaller", "--version"], {
    cwd: projectRoot,
    stdio: "ignore",
    env: process.env,
  });
  if (check.status !== 0) {
    throw new Error(
      `PyInstaller not found for ${pythonCommand}. Install it with "${pythonCommand} -m pip install pyinstaller".`,
    );
  }
}

function resolvePythonCommand() {
  if (process.env.PYTHON_EXECUTABLE) {
    return process.env.PYTHON_EXECUTABLE;
  }
  return process.platform === "win32" ? "python" : "python3";
}

function cleanTargetBinary() {
  if (fs.existsSync(runtimeBinaryPath)) {
    fs.rmSync(runtimeBinaryPath, { force: true });
  }
}

function main() {
  if (!fs.existsSync(runtimeEntry)) {
    throw new Error(`Runtime entry not found: ${runtimeEntry}`);
  }

  const pythonCommand = resolvePythonCommand();
  ensurePyInstaller(pythonCommand);

  fs.mkdirSync(platformOutputDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  cleanTargetBinary();

  runCommand(
    pythonCommand,
    [
      "-m",
      "PyInstaller",
      "--noconfirm",
      "--clean",
      "--onefile",
      "--name",
      runtimeName,
      "--distpath",
      platformOutputDir,
      "--workpath",
      path.join(tempDir, "work"),
      "--specpath",
      path.join(tempDir, "spec"),
      runtimeEntry,
    ],
    "Failed to build embedded Python runtime.",
  );

  if (!fs.existsSync(runtimeBinaryPath)) {
    throw new Error(`Built runtime not found at: ${runtimeBinaryPath}`);
  }

  console.log(`Embedded runtime ready: ${runtimeBinaryPath}`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
