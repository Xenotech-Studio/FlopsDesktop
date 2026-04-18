#!/usr/bin/env node

const { spawnSync } = require("child_process");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    cwd: options.cwd || rootDir,
    env: options.env || process.env,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

function runNodeScript(scriptName) {
  run(process.execPath, [path.join(rootDir, "scripts", scriptName)]);
}

function runRendererBuild() {
  run(process.execPath, [
    require.resolve("webpack-cli/bin/cli.js"),
    "--config",
    "config/webpack.config.js",
    "--mode",
    "production",
  ]);
}

function runDesktopBuild(options = {}) {
  const { quick = false, macElectronArch = null } = options;
  const baseEnv = quick
    ? {
        ...process.env,
        CSC_IDENTITY_AUTO_DISCOVERY: "false",
        CSC_FOR_PULL_REQUEST: "true",
      }
    : process.env;
  // 强制 Node 优先使用 IPv4，避免 electron-builder 下载时 DNS/连接卡住
  const nodeOpts = [baseEnv.NODE_OPTIONS, "--dns-result-order=ipv4first"].filter(Boolean).join(" ");
  const env = { ...baseEnv, NODE_OPTIONS: nodeOpts };
  const ebArgs = [require.resolve("electron-builder/cli.js"), "--publish", "never"];
  if (process.platform === "darwin" && macElectronArch === "x64") {
    ebArgs.push("--x64");
  } else if (process.platform === "darwin" && macElectronArch === "arm64") {
    ebArgs.push("--arm64");
  }
  run(process.execPath, ebArgs, { env });
}

function printUsage() {
  console.log(
    [
      "Usage:",
      "  yarn build [target]",
      "",
      "Targets:",
      "  desktop          Build runtime + renderer + desktop package with signing (default)",
      "  desktop-mac-x64  Same as desktop but Electron/mac target x64 (Intel) installer",
      "  quick            Build desktop package without signing",
      "  headless         Build CLI + core headless bundle",
    ].join("\n"),
  );
}

const rawArg = String(process.argv[2] || "").trim().toLowerCase();
const target = rawArg || "desktop";

if (target === "help" || target === "--help" || target === "-h") {
  printUsage();
  process.exit(0);
}

if (target === "headless") {
  runNodeScript("build-headless.js");
  process.exit(0);
}

if (target === "desktop") {
  runNodeScript("build-runtime.js");
  runNodeScript("build-cli.js");
  runNodeScript("write-bundled-manifest.js");
  runRendererBuild();
  runNodeScript("generate-icon-ico.js");
  runDesktopBuild();
  process.exit(0);
}

if (target === "quick") {
  runNodeScript("build-runtime.js");
  runNodeScript("build-cli.js");
  runNodeScript("write-bundled-manifest.js");
  runRendererBuild();
  runNodeScript("generate-icon-ico.js");
  runDesktopBuild({ quick: true });
  process.exit(0);
}

if (target === "desktop-mac-x64") {
  // Electron 打 x64；随包 PyInstaller 仍为本机架构，完整 Intel 安装包建议在 Intel Mac 或 x64 CI 上构建。
  runNodeScript("build-runtime.js");
  runNodeScript("build-cli.js");
  runNodeScript("write-bundled-manifest.js");
  runRendererBuild();
  runNodeScript("generate-icon-ico.js");
  runDesktopBuild({ macElectronArch: "x64" });
  process.exit(0);
}

console.error(`Unknown build target: ${target}`);
printUsage();
process.exit(1);
