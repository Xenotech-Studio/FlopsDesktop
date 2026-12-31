#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { copyBundle, verifyLinks } = require("./bundle-portability.cjs");

const rootDir = path.resolve(__dirname, "..");
const platformKey = process.platform;
const archKey = process.arch;
const binDir = path.join(rootDir, "build", "headless", "bin");
const releaseDir = path.join(rootDir, "release");
const runtimeBinaryName = process.platform === "win32" ? "flops-core.exe" : "flops-core";
const cliBinaryName = process.platform === "win32" ? "flops-cli.exe" : "flops-cli";
const runtimeBundleName = "flops-core";
const cliBundleName = "flops-cli";
const commandName = process.platform === "win32" ? "flops.cmd" : "flops";
const runtimeBuiltPath = path.join(rootDir, "build", "runtime", platformKey, runtimeBundleName);
const cliBuiltPath = path.join(rootDir, "build", "cli", platformKey, cliBundleName);

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    cwd: options.cwd || rootDir,
    env: { ...process.env, COPYFILE_DISABLE: "1" },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status || 1);
  }
}

function writeFile(filePath, content, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (mode) {
    fs.chmodSync(filePath, mode);
  }
}

run("node", [path.join("scripts", "build-runtime.js")], { cwd: rootDir });
run("node", [path.join("scripts", "build-cli.js")], { cwd: rootDir });

fs.mkdirSync(binDir, { recursive: true });
fs.rmSync(path.join(binDir, runtimeBundleName), { recursive: true, force: true });
fs.rmSync(path.join(binDir, cliBundleName), { recursive: true, force: true });

const runtimeTargetPath = path.join(binDir, runtimeBundleName);
const cliTargetPath = path.join(binDir, cliBundleName);
copyBundle(runtimeBuiltPath, runtimeTargetPath);
copyBundle(cliBuiltPath, cliTargetPath);

if (process.platform === "win32") {
  writeFile(
    path.join(binDir, commandName),
    "@echo off\r\n\"%~dp0flops-cli\\flops-cli.exe\" %*\r\n",
  );
} else {
  writeFile(
    path.join(binDir, commandName),
    [
      "#!/usr/bin/env bash",
      "set -e",
      "",
      '# Resolve symlink so "flops" works from ~/.local/bin',
      'SOURCE="${BASH_SOURCE[0]}"',
      'while [ -h "$SOURCE" ]; do',
      '  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"',
      '  SOURCE="$(readlink "$SOURCE")"',
      '  [[ "$SOURCE" != /* ]] && SOURCE="$DIR/$SOURCE"',
      "done",
      'DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"',
      '"$DIR/flops-cli/flops-cli" "$@"',
      "",
    ].join("\n"),
    0o755,
  );
}

const packageDirName = `flops-headless-${platformKey}-${archKey}`;
const stagedDir = path.join(rootDir, "build", "headless", packageDirName);
const stagedBin = path.join(stagedDir, "bin");
fs.rmSync(stagedDir, { recursive: true, force: true });
fs.mkdirSync(stagedBin, { recursive: true });

for (const dirname of [runtimeBundleName, cliBundleName]) {
  copyBundle(path.join(binDir, dirname), path.join(stagedBin, dirname));
}
const commandSource = path.join(binDir, commandName);
const commandTarget = path.join(stagedBin, commandName);
fs.copyFileSync(commandSource, commandTarget);
if (process.platform !== "win32") {
  fs.chmodSync(commandTarget, 0o755);
  fs.chmodSync(path.join(stagedBin, runtimeBundleName, runtimeBinaryName), 0o755);
  fs.chmodSync(path.join(stagedBin, cliBundleName, cliBinaryName), 0o755);
}

writeFile(
  path.join(stagedDir, "README.md"),
  [
    "# Flops Headless Bundle",
    "",
    "- `bin/flops-core/`: Flops Core runtime bundle",
    "- `bin/flops-cli/`: Flops CLI bundle",
    "- `bin/flops`: convenience command wrapper",
    "",
    "Run commands with:",
    "",
    "```bash",
    "./bin/flops --help",
    "```",
    "",
  ].join("\n"),
);

fs.mkdirSync(releaseDir, { recursive: true });
verifyLinks(stagedDir);
run(process.execPath, [
  path.join("scripts", "verify-headless-bundle.cjs"),
  stagedDir,
  "--platform",
  platformKey,
  "--arch",
  archKey,
], { cwd: rootDir });

if (process.platform === "win32") {
  // 用系统自带 PowerShell Compress-Archive，避免引第三方 archiver 依赖。
  // -Path 指向 stagedDir 时,zip 内根级是 packageDirName/...,与 Linux/macOS 下
  // tar -C <parent> <dirname> 的产物结构一致,服务端按目录名 strip-prefix 的行为不变。
  const archiveName = `${packageDirName}.zip`;
  const archivePath = path.join(releaseDir, archiveName);
  fs.rmSync(archivePath, { force: true });
  const psQuote = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const psCmd =
    "$ErrorActionPreference='Stop'; " +
    `Compress-Archive -Path ${psQuote(stagedDir)} -DestinationPath ${psQuote(archivePath)} -Force`;
  run("powershell", ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psCmd]);
  console.log(`headless archive generated: ${archivePath}`);
  process.exit(0);
}

const archiveName = `${packageDirName}.tar.gz`;
run("tar", ["-czf", path.join(releaseDir, archiveName), "-C", path.dirname(stagedDir), packageDirName]);
console.log(`headless archive generated: ${path.join(releaseDir, archiveName)}`);
