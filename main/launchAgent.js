const { app } = require("electron");
const fs = require("fs");
const path = require("path");

const SERVICE_LAUNCH_AGENT_LABEL = "com.flops.desktop.service";
const TRAY_STARTUP_ARG = "--tray-startup";

function getServiceLaunchAgentPlistPath() {
  return path.join(app.getPath("home"), "Library", "LaunchAgents", `${SERVICE_LAUNCH_AGENT_LABEL}.plist`);
}

function getServiceLaunchAgentRuntimeTarget() {
  if (!app.isPackaged) {
    return null;
  }
  return {
    program: process.execPath,
    args: [TRAY_STARTUP_ARG],
    cwd: path.dirname(process.execPath),
  };
}

function escapePlistXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildServiceLaunchAgentPlist() {
  const runtimeTarget = getServiceLaunchAgentRuntimeTarget();
  if (!runtimeTarget) {
    return null;
  }
  const programArgs = [runtimeTarget.program, ...runtimeTarget.args]
    .map((arg) => `    <string>${escapePlistXml(arg)}</string>`)
    .join("\n");
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${SERVICE_LAUNCH_AGENT_LABEL}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    programArgs,
    "  </array>",
    "  <key>WorkingDirectory</key>",
    `  <string>${escapePlistXml(runtimeTarget.cwd)}</string>`,
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <false/>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

function installServiceLaunchAgent() {
  const plistPath = getServiceLaunchAgentPlistPath();
  const plistContent = buildServiceLaunchAgentPlist();
  if (!plistContent) {
    return { ok: false, mode: "runtime_binary_missing", path: plistPath };
  }
  try {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plistContent, "utf8");
    return { ok: true, path: plistPath };
  } catch (error) {
    return { ok: false, mode: `launch_agent_write_failed:${error.message}`, path: plistPath };
  }
}

function uninstallServiceLaunchAgent() {
  const plistPath = getServiceLaunchAgentPlistPath();
  try {
    if (fs.existsSync(plistPath)) {
      fs.rmSync(plistPath, { force: true });
    }
    return { ok: true, path: plistPath };
  } catch (error) {
    return { ok: false, mode: `launch_agent_remove_failed:${error.message}`, path: plistPath };
  }
}

function refreshServiceLaunchAgentPathIfEnabledBestEffort() {
  if (!app.isPackaged || process.platform !== "darwin") {
    return;
  }
  const plistPath = getServiceLaunchAgentPlistPath();
  if (!fs.existsSync(plistPath)) {
    return;
  }
  try {
    const current = fs.readFileSync(plistPath, "utf8");
    const expected = buildServiceLaunchAgentPlist();
    if (!expected || current === expected) {
      return;
    }
    fs.writeFileSync(plistPath, expected, "utf8");
  } catch (_error) {
    // ignore refresh failure
  }
}

function disableLegacyLoginItemBestEffort() {
  try {
    app.setLoginItemSettings({
      openAtLogin: false,
      path: process.execPath,
      args: [],
    });
  } catch (_error) {
    // ignore legacy settings cleanup errors
  }
}

function getCoreServiceStartupStatus() {
  if (!app.isPackaged) {
    return { ok: true, supported: false, enabled: false, reason: "dev_mode_unsupported" };
  }
  if (process.platform === "darwin") {
    const plistPath = getServiceLaunchAgentPlistPath();
    return {
      ok: true,
      supported: true,
      enabled: fs.existsSync(plistPath),
      mode: "launch_agent",
      path: plistPath,
    };
  }
  const settings = app.getLoginItemSettings({
    path: process.execPath,
    args: [TRAY_STARTUP_ARG],
  });
  return { ok: true, supported: true, enabled: Boolean(settings.openAtLogin) };
}

function setCoreServiceStartupEnabled(enabled) {
  if (!app.isPackaged) {
    return { ok: true, supported: false, enabled: false, reason: "dev_mode_unsupported" };
  }
  if (process.platform === "darwin") {
    disableLegacyLoginItemBestEffort();
    const result = enabled ? installServiceLaunchAgent() : uninstallServiceLaunchAgent();
    if (!result.ok) {
      return {
        ok: false,
        supported: true,
        enabled: Boolean(enabled),
        mode: result.mode,
        path: result.path,
      };
    }
    return getCoreServiceStartupStatus();
  }
  app.setLoginItemSettings({
    openAtLogin: Boolean(enabled),
    openAsHidden: true,
    path: process.execPath,
    args: [TRAY_STARTUP_ARG],
  });
  return getCoreServiceStartupStatus();
}

module.exports = {
  SERVICE_LAUNCH_AGENT_LABEL,
  TRAY_STARTUP_ARG,
  getServiceLaunchAgentPlistPath,
  getServiceLaunchAgentRuntimeTarget,
  buildServiceLaunchAgentPlist,
  installServiceLaunchAgent,
  uninstallServiceLaunchAgent,
  refreshServiceLaunchAgentPathIfEnabledBestEffort,
  disableLegacyLoginItemBestEffort,
  getCoreServiceStartupStatus,
  setCoreServiceStartupEnabled,
};
