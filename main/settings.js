const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { DEFAULT_PRIMARY, resolvePrimaryFromSettings } = require("./quickOpenGlobalShortcut");

const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";
const COMPOSER_DRAFTS_FILENAME = "composer-drafts.json";

const APPEARANCE_MODES = ["system", "light", "dark"];

function normalizeAppearanceMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return APPEARANCE_MODES.includes(v) ? v : "system";
}

function normalizeFloatBallSizeByStyle(input) {
  if (!input || typeof input !== "object") return undefined;
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const id = typeof key === "string" ? key.trim() : "";
    if (!id) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) continue;
    out[id] = Math.round(n);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeFloatBallPosByStyle(input) {
  if (!input || typeof input !== "object") return undefined;
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    const id = typeof key === "string" ? key.trim() : "";
    if (!id || !value || typeof value !== "object") continue;
    const x = Number(value.x);
    const y = Number(value.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out[id] = { x: Math.round(x), y: Math.round(y) };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function getSettingsPath() {
  return path.join(app.getPath("userData"), SETTINGS_FILENAME);
}

function getOpenConversationsPath() {
  return path.join(app.getPath("userData"), OPEN_CONVERSATIONS_FILENAME);
}

function getComposerDraftsPath() {
  return path.join(app.getPath("userData"), COMPOSER_DRAFTS_FILENAME);
}

function readComposerDrafts() {
  try {
    const p = getComposerDraftsPath();
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch (_e) {
    return {};
  }
}

function readComposerDraft(conversationId) {
  const drafts = readComposerDrafts();
  const key = String(conversationId);
  return typeof drafts[key] === "string" ? drafts[key] : "";
}

function writeComposerDraft(conversationId, text) {
  try {
    const drafts = readComposerDrafts();
    const key = String(conversationId);
    const value = typeof text === "string" ? text.trim() : "";
    if (value) {
      drafts[key] = value;
    } else {
      delete drafts[key];
    }
    const p = getComposerDraftsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(drafts, null, 2), "utf8");
  } catch (_e) {
    // ignore
  }
}

function readOpenConversations() {
  try {
    const p = getOpenConversationsPath();
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (_e) {
    return [];
  }
}

function writeOpenConversations(list) {
  const data = Array.isArray(list) ? list : [];
  try {
    const p = getOpenConversationsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
    return data;
  } catch (_e) {
    return [];
  }
}

function readWindowCloseSetting() {
  try {
    const p = getSettingsPath();
    if (!fs.existsSync(p))
      return {
        destroyWindowOnClose: true,
        showModelPriceInDropdown: true,
        appIcon: "tray-icon",
        appearance: "system",
        floatBallEnabled: false,
        floatBallSize: undefined,
        floatBallSizeByStyle: undefined,
        floatBallPosByStyle: undefined,
        floatBallStyle: "orb",
        quickOpenGlobalPrimaryAccelerator: DEFAULT_PRIMARY,
      };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return {
      destroyWindowOnClose: typeof data.destroyWindowOnClose === "boolean" ? data.destroyWindowOnClose : true,
      showModelPriceInDropdown: data.showModelPriceInDropdown !== false,
      appIcon: typeof data.appIcon === "string" && data.appIcon.trim() ? data.appIcon.trim() : "tray-icon",
      appearance: normalizeAppearanceMode(data.appearance),
      floatBallEnabled: data.floatBallEnabled === true,
      floatBallX: typeof data.floatBallX === "number" && Number.isFinite(data.floatBallX) ? data.floatBallX : undefined,
      floatBallY: typeof data.floatBallY === "number" && Number.isFinite(data.floatBallY) ? data.floatBallY : undefined,
      floatBallSize:
        typeof data.floatBallSize === "number" && Number.isFinite(data.floatBallSize) ? data.floatBallSize : undefined,
      floatBallSizeByStyle: normalizeFloatBallSizeByStyle(data.floatBallSizeByStyle),
      floatBallPosByStyle: normalizeFloatBallPosByStyle(data.floatBallPosByStyle),
      floatBallStyle:
        typeof data.floatBallStyle === "string" && data.floatBallStyle.trim() ? data.floatBallStyle.trim() : "orb",
      quickOpenGlobalPrimaryAccelerator: resolvePrimaryFromSettings(data),
    };
  } catch (_error) {
    return {
      destroyWindowOnClose: true,
      showModelPriceInDropdown: true,
      appIcon: "tray-icon",
      appearance: "system",
      floatBallEnabled: false,
      floatBallSize: undefined,
      floatBallSizeByStyle: undefined,
      floatBallPosByStyle: undefined,
      floatBallStyle: "orb",
      quickOpenGlobalPrimaryAccelerator: DEFAULT_PRIMARY,
    };
  }
}

function writeWindowCloseSetting(value) {
  try {
    const p = getSettingsPath();
    const data = { ...readWindowCloseSetting(), ...value };
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8");
  } catch (_error) {
    // ignore
  }
}

module.exports = {
  SETTINGS_FILENAME,
  OPEN_CONVERSATIONS_FILENAME,
  COMPOSER_DRAFTS_FILENAME,
  APPEARANCE_MODES,
  normalizeAppearanceMode,
  getSettingsPath,
  getOpenConversationsPath,
  readOpenConversations,
  writeOpenConversations,
  getComposerDraftsPath,
  readComposerDrafts,
  readComposerDraft,
  writeComposerDraft,
  readWindowCloseSetting,
  writeWindowCloseSetting,
};
