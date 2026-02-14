#!/usr/bin/env node

const { spawnSync } = require("child_process");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const pythonScript = path.join(rootDir, "python_cli", "flops_cli.py");
const pythonCmd = process.platform === "win32" ? "python" : "python3";

const result = spawnSync(pythonCmd, [pythonScript, ...process.argv.slice(2)], {
  cwd: rootDir,
  stdio: "inherit",
});

if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 0);

