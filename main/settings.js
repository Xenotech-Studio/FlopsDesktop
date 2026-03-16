const { app } = require("electron");
const fs = require("fs");
const path = require("path");

const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";

function getSettingsPath() {
  return path.join(app.getPath("userData"), SETTINGS_FILENAME);
}

function getOpenConversationsPath() {
  return path.join(app.getPath("userData"), OPEN_CONVERSATIONS_FILENAME);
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
    if (!fs.existsSync(p)) return { destroyWindowOnClose: true, showModelPriceInDropdown: true, appIcon: "tray-icon" };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return {
      destroyWindowOnClose: typeof data.destroyWindowOnClose === "boolean" ? data.destroyWindowOnClose : true,
      showModelPriceInDropdown: data.showModelPriceInDropdown !== false,
      appIcon: typeof data.appIcon === "string" && data.appIcon.trim() ? data.appIcon.trim() : "tray-icon",
    };
  } catch (_error) {
    return { destroyWindowOnClose: true, showModelPriceInDropdown: true, appIcon: "tray-icon" };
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
  getSettingsPath,
  getOpenConversationsPath,
  readOpenConversations,
  writeOpenConversations,
  readWindowCloseSetting,
  writeWindowCloseSetting,
};
