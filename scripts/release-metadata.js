/**
 * 供 build-and-upload / build-cli-upload 读取随包版本与 changelog JSON 字符串。
 * 桌面：`src/changelog.json`；CLI：`python_cli/changelog.json`；Core：`python_core/changelog.json`。
 * 上传时 artifact / core 均传**完整 JSON 数组**（整文件），服务端按次覆盖存储。
 */
const fs = require("fs");
const path = require("path");

function readText(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

function readCoreVersion(rootDir) {
  const raw = readText(path.join(rootDir, "python_core", "version.txt")).trim();
  const line = raw.split(/\r?\n/)[0] || "";
  return line.trim() || "0.0.0";
}

function readCoreChangelogJsonString(rootDir) {
  const raw = readText(path.join(rootDir, "python_core", "changelog.json")).trim();
  if (!raw) return "[]";
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? JSON.stringify(data) : "[]";
  } catch {
    return "[]";
  }
}

/** 上传用：整份桌面 changelog 数组（与 src/changelog.json 一致），每次覆盖服务端该字段 */
function readDesktopChangelogJsonString(rootDir) {
  const raw = readText(path.join(rootDir, "src", "changelog.json")).trim();
  if (!raw) return "[]";
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? JSON.stringify(data) : "[]";
  } catch {
    return "[]";
  }
}

/** 上传用：整份 CLI changelog 数组（与 python_cli/changelog.json 一致） */
function readCliChangelogJsonString(rootDir) {
  const raw = readText(path.join(rootDir, "python_cli", "changelog.json")).trim();
  if (!raw) return "[]";
  try {
    const data = JSON.parse(raw);
    return Array.isArray(data) ? JSON.stringify(data) : "[]";
  } catch {
    return "[]";
  }
}

function desktopChangelogEntryJson(rootDir, desktopVersion) {
  const raw = readText(path.join(rootDir, "src", "changelog.json"));
  if (!raw.trim()) return "{}";
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return "{}";
    const entry = arr.find((e) => e && String(e.version) === String(desktopVersion).trim());
    return JSON.stringify(entry || {});
  } catch {
    return "{}";
  }
}

function cliChangelogEntryJson(rootDir, cliVersion) {
  const raw = readText(path.join(rootDir, "python_cli", "changelog.json"));
  if (!raw.trim()) return "{}";
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return "{}";
    const entry = arr.find((e) => e && String(e.version) === String(cliVersion).trim());
    return JSON.stringify(entry || {});
  } catch {
    return "{}";
  }
}

function cliArtifactChangelogJson(rootDir, cliVersion, coreVersion) {
  return JSON.stringify({
    version: cliVersion,
    date: new Date().toISOString().slice(0, 10),
    changes: [`Headless CLI ${cliVersion}，内含 Core ${coreVersion}`],
  });
}

/** 上传用：若 python_cli/changelog.json 中有当前版本且含 changes，用该条；否则退回一句占位（兼容旧流程） */
function cliArtifactChangelogJsonForUpload(rootDir, cliVersion, coreVersion) {
  const entryStr = cliChangelogEntryJson(rootDir, cliVersion);
  try {
    const obj = JSON.parse(entryStr);
    if (
      obj &&
      String(obj.version || "").trim() &&
      Array.isArray(obj.changes) &&
      obj.changes.length > 0
    ) {
      return entryStr;
    }
  } catch {
    /* use fallback */
  }
  return cliArtifactChangelogJson(rootDir, cliVersion, coreVersion);
}

module.exports = {
  readCoreVersion,
  readCoreChangelogJsonString,
  readDesktopChangelogJsonString,
  readCliChangelogJsonString,
  desktopChangelogEntryJson,
  cliChangelogEntryJson,
  cliArtifactChangelogJson,
  cliArtifactChangelogJsonForUpload,
};
