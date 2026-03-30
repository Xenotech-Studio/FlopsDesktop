#!/usr/bin/env node
/**
 * 构建前生成 bundled-manifest.json：桌面应用版本、随包 Core 版本、桌面 changelog 中当前版本条目。
 * 供 Electron 主进程与上传脚本读取。
 */
const fs = require("fs");
const path = require("path");

const rootDir = path.resolve(__dirname, "..");
const pkgPath = path.join(rootDir, "package.json");
const coreVerPath = path.join(rootDir, "python_core", "version.txt");
const desktopChangelogPath = path.join(rootDir, "src", "changelog.json");
const outPath = path.join(rootDir, "bundled-manifest.json");

function readCoreVersion() {
  try {
    const t = fs.readFileSync(coreVerPath, "utf8").trim();
    const line = t.split(/\r?\n/)[0] || "";
    return line.trim() || "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function readCoreChangelogForVersion(coreVer) {
  try {
    const raw = fs.readFileSync(path.join(rootDir, "python_core", "changelog.json"), "utf8");
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    return arr.find((e) => e && String(e.version) === coreVer) || null;
  } catch {
    return null;
  }
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const desktopVersion = String(pkg.version || "").trim() || "0.0.0";
  const bundledCoreVersion = readCoreVersion();
  const coreChangelogEntry = readCoreChangelogForVersion(bundledCoreVersion);
  let desktopChangelogEntry = null;
  try {
    const arr = JSON.parse(fs.readFileSync(desktopChangelogPath, "utf8"));
    if (Array.isArray(arr)) {
      desktopChangelogEntry = arr.find((e) => e && String(e.version) === desktopVersion) || null;
    }
  } catch {
    desktopChangelogEntry = null;
  }
  const manifest = {
    desktop_version: desktopVersion,
    bundled_core_version: bundledCoreVersion,
    desktop_changelog_entry: desktopChangelogEntry,
    core_changelog_entry: coreChangelogEntry,
    generated_at: new Date().toISOString(),
  };
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2), "utf8");
  console.log("bundled-manifest.json:", bundledCoreVersion, "core /", desktopVersion, "desktop");
}

main();
