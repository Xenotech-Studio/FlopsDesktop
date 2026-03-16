const { app, dialog } = require("electron");
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const CLI_COMMAND_PATH = "/usr/local/bin/flops";
const CLI_SHIM_MARKER = "# FlopsDesktop CLI shim";

function getPackagedCliBinaryPath() {
  if (!app.isPackaged) {
    return null;
  }
  const binaryName = process.platform === "win32" ? "flops-cli.exe" : "flops-cli";
  const bundleDirName = "flops-cli";
  const candidates = [
    path.join(process.resourcesPath, "cli", process.platform, bundleDirName, binaryName),
    path.join(process.resourcesPath, "cli", bundleDirName, binaryName),
    path.join(process.resourcesPath, "cli", process.platform, binaryName),
    path.join(process.resourcesPath, "cli", binaryName),
  ];
  return candidates.find((candidatePath) => fs.existsSync(candidatePath)) || null;
}

function escapeShellArg(value) {
  return String(value).replace(/'/g, "'\\''");
}

function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function runWithMacAdminPrivileges(shellCommand) {
  const appleScript = `do shell script "${escapeAppleScriptString(shellCommand)}" with administrator privileges`;
  const result = spawnSync("osascript", ["-e", appleScript], { encoding: "utf8" });
  if (result.error) {
    return { ok: false, mode: `osascript_failed:${result.error.message}` };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim() || "unknown_error";
    return { ok: false, mode: `authorization_failed:${detail}` };
  }
  return { ok: true, mode: "authorized" };
}

function getCliShimScriptContent() {
  const cliBinaryPath = getPackagedCliBinaryPath();
  if (!cliBinaryPath) {
    return null;
  }
  const escapedCliBinary = escapeShellArg(cliBinaryPath);
  return [
    "#!/usr/bin/env bash",
    CLI_SHIM_MARKER,
    `'${escapedCliBinary}' "$@"`,
    "",
  ].join("\n");
}

function getCliInstallStatus() {
  if (process.platform !== "darwin") {
    return { supported: false, installed: false, reason: "unsupported_platform" };
  }
  if (!app.isPackaged) {
    return { supported: false, installed: false, reason: "dev_mode_unsupported" };
  }
  if (!fs.existsSync(CLI_COMMAND_PATH)) {
    return { supported: true, installed: false, path: CLI_COMMAND_PATH };
  }
  try {
    const content = fs.readFileSync(CLI_COMMAND_PATH, "utf8");
    return {
      supported: true,
      installed: content.includes(CLI_SHIM_MARKER),
      path: CLI_COMMAND_PATH,
    };
  } catch (_error) {
    return { supported: true, installed: true, path: CLI_COMMAND_PATH };
  }
}

function installCliCommand() {
  if (process.platform !== "darwin") {
    return { ok: false, mode: "unsupported_platform" };
  }
  if (!app.isPackaged) {
    return { ok: false, mode: "dev_mode_unsupported" };
  }
  const cliBinaryPath = getPackagedCliBinaryPath();
  if (!cliBinaryPath) {
    return { ok: false, mode: "cli_binary_missing" };
  }
  const shimContent = getCliShimScriptContent();
  if (!shimContent) {
    return { ok: false, mode: "shim_build_failed" };
  }
  try {
    const tempShimPath = path.join(app.getPath("userData"), "flops-cli-shim.tmp");
    fs.writeFileSync(tempShimPath, shimContent, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(tempShimPath, 0o755);
    const installCmd = `install -m 755 '${escapeShellArg(tempShimPath)}' '${escapeShellArg(CLI_COMMAND_PATH)}'`;
    const privilegedRun = runWithMacAdminPrivileges(installCmd);
    fs.rmSync(tempShimPath, { force: true });
    if (!privilegedRun.ok) {
      return { ok: false, mode: privilegedRun.mode, path: CLI_COMMAND_PATH };
    }
    return { ok: true, mode: "installed", path: CLI_COMMAND_PATH };
  } catch (error) {
    return { ok: false, mode: `install_failed:${error.message}`, path: CLI_COMMAND_PATH };
  }
}

function uninstallCliCommand() {
  if (process.platform !== "darwin") {
    return { ok: false, mode: "unsupported_platform" };
  }
  if (!fs.existsSync(CLI_COMMAND_PATH)) {
    return { ok: true, mode: "already_removed", path: CLI_COMMAND_PATH };
  }
  const removeCmd = `rm -f '${escapeShellArg(CLI_COMMAND_PATH)}'`;
  const privilegedRun = runWithMacAdminPrivileges(removeCmd);
  if (!privilegedRun.ok) {
    return { ok: false, mode: privilegedRun.mode, path: CLI_COMMAND_PATH };
  }
  return { ok: true, mode: "removed", path: CLI_COMMAND_PATH };
}

function showInfoDialog(message, detail) {
  dialog.showMessageBox({
    type: "info",
    title: "Flops CLI",
    message,
    detail,
  });
}

function showErrorDialog(message, detail) {
  dialog.showMessageBox({
    type: "error",
    title: "Flops CLI",
    message,
    detail,
  });
}

module.exports = {
  CLI_COMMAND_PATH,
  CLI_SHIM_MARKER,
  getPackagedCliBinaryPath,
  getCliShimScriptContent,
  getCliInstallStatus,
  installCliCommand,
  uninstallCliCommand,
  showInfoDialog,
  showErrorDialog,
};
