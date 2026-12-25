"use strict";

const fs = require("fs");
const path = require("path");

function parseSemver(raw) {
  const text = String(raw || "").trim();
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

function readBundledCoreVersion(rootDir = path.join(__dirname, "..")) {
  const manifestPath = path.join(rootDir, "bundled-manifest.json");
  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const v = String(raw?.bundled_core_version || "").trim();
    return parseSemver(v) ? v : null;
  } catch (_err) {
    return null;
  }
}

/**
 * Decide whether a packaged Desktop app should cooperatively restart an
 * already-running Core binary on startup (e.g. after a DMG drag-and-drop
 * upgrade left an older Core running on port 18300).
 *
 * Fail-closed: NEVER restarts in dev mode, NEVER downgrades a newer Core,
 * NEVER touches a dev-launched Core, and NEVER interrupts when
 * `executor_running_tasks_count` is non-zero or unknown.
 */
function decideStaleCoreUpgrade({ isPackaged, bundledCoreVersion, health, runtimeInfo }) {
  if (!isPackaged) {
    return { shouldRestart: false, reason: "not_packaged" };
  }
  if (!parseSemver(bundledCoreVersion)) {
    return { shouldRestart: false, reason: "bundled_version_unknown" };
  }
  if (!health || typeof health !== "object") {
    return { shouldRestart: false, reason: "health_unavailable" };
  }
  if (String(health.launcher || "").trim() === "desktop-dev") {
    return { shouldRestart: false, reason: "dev_core_preserved" };
  }
  const runningVersion = String(runtimeInfo?.core_version || health.core_version || "").trim();
  const cmp = compareSemver(runningVersion, bundledCoreVersion);
  if (cmp === null) {
    return { shouldRestart: false, reason: "running_version_unknown" };
  }
  if (cmp >= 0) {
    return { shouldRestart: false, reason: "up_to_date", runningVersion, bundledCoreVersion };
  }
  if (!runtimeInfo || runtimeInfo.ok !== true) {
    return { shouldRestart: false, reason: "runtime_info_unavailable", runningVersion, bundledCoreVersion };
  }
  const runningTasks = runtimeInfo.executor_running_tasks_count;
  if (!Number.isInteger(runningTasks) || runningTasks < 0) {
    return { shouldRestart: false, reason: "running_tasks_unknown", runningVersion, bundledCoreVersion };
  }
  if (runningTasks > 0) {
    return {
      shouldRestart: false,
      reason: "tasks_active",
      runningVersion,
      bundledCoreVersion,
      runningTasks,
    };
  }
  return {
    shouldRestart: true,
    reason: "stale_idle_core",
    runningVersion,
    bundledCoreVersion,
    runningTasks: 0,
  };
}

module.exports = {
  parseSemver,
  compareSemver,
  readBundledCoreVersion,
  decideStaleCoreUpgrade,
};
