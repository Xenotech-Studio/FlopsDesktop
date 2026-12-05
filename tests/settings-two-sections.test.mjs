import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");

test("Desktop SettingsTab splits Web-shared preferences (general) and Desktop-only preferences (desktop)", () => {
  const src = fs.readFileSync(path.join(root, "src/components/SettingsTab.jsx"), "utf8");
  const css = fs.readFileSync(path.join(root, "src/app.css"), "utf8");

  // Sidebar groups
  assert.match(src, /id:\s*"shared",\s*label:\s*"通用"/);
  assert.match(src, /id:\s*"desktopOnly",\s*label:\s*"桌面端专属"/);
  assert.match(src, /id:\s*"general",\s*label:\s*"偏好设置"/);
  assert.match(src, /id:\s*"desktop",\s*label:\s*"桌面偏好"/);

  // Extract general block vs desktop block
  const generalStart = src.indexOf('{activeSection === "general" ? (');
  const desktopStart = src.indexOf('{activeSection === "desktop" ? (');
  const deskPetStart = src.indexOf('{activeSection === "deskPet" ? (');
  assert.ok(generalStart > 0 && desktopStart > generalStart && deskPetStart > desktopStart);

  const generalBlock = src.slice(generalStart, desktopStart);
  const desktopBlock = src.slice(desktopStart, deskPetStart);

  // Section 1 (Web-shared) includes all 6 Web-equivalent cards and NO desktop-only controls
  for (const expected of [
    "时区",
    "外观",
    "对话界面",
    "本机语音朗读",
    "<TtsVoiceSettings coreApi={coreApi} session={session} />",
    "用量金额显示",
  ]) {
    assert.ok(generalBlock.includes(expected), `general section missing: ${expected}`);
  }
  for (const forbidden of [
    "开机自动启动 Core Service",
    "<DictationDuckingSettings",
    "<TrackpadTabSwipeSettings",
    "<NetworkSettings",
    "<ComposerPerfDiagSettings",
  ]) {
    assert.ok(!generalBlock.includes(forbidden), `general section must not contain desktop-only: ${forbidden}`);
  }

  // Section 2 (Desktop-only) includes all Desktop-only cards
  for (const expected of [
    "启动与窗口",
    "开机自动启动 Core Service",
    "关闭窗口时保留后台",
    "应用图标",
    "全局呼出快捷键",
    "<DictationDuckingSettings />",
    "<TrackpadTabSwipeSettings />",
    "<NetworkSettings />",
    "工具与诊断",
    "命令行 CLI",
    "本地偏好缓存",
    "<ComposerPerfDiagSettings />",
  ]) {
    assert.ok(desktopBlock.includes(expected), `desktop section missing: ${expected}`);
  }

  // CSS constrained width rule covers both general and desktop
  assert.match(css, /\.settings-main--section-desktop \.settings-main-inner/);
});
