#!/usr/bin/env node

const path = require("path");
const { spawnSync } = require("child_process");

const projectRoot = path.resolve(__dirname, "..");

function runStep(title, command, args) {
  console.log(`\n==> ${title}`);
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`${title} failed (exit code: ${result.status ?? "unknown"})`);
  }
}

function runNodeStep(title, scriptPath, args = []) {
  runStep(title, process.execPath, [scriptPath, ...args]);
}

function main() {
  console.log("Starting FlopsDesktop full build pipeline...");

  runNodeStep("Build embedded Python runtime", path.join(projectRoot, "scripts", "build-runtime.js"));
  runNodeStep("Build renderer assets", require.resolve("webpack-cli/bin/cli.js"), [
    "--config",
    "config/webpack.config.js",
    "--mode",
    "production",
  ]);
  runNodeStep("Package desktop installers", require.resolve("electron-builder/cli.js"), ["--publish", "never"]);

  console.log("\nBuild pipeline completed successfully.");
}

try {
  main();
} catch (error) {
  console.error(`\nBuild failed: ${error.message}`);
  process.exit(1);
}
