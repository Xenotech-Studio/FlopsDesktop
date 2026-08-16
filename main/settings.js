const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { DEFAULT_PRIMARY, resolvePrimaryFromSettings } = require("./quickOpenGlobalShortcut");

const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";
const COMPOSER_DRAFTS_FILENAME = "composer-drafts.json";
const VIEWPORT_STATES_FILENAME = "viewport-states.json";
const LOCAL_SETTINGS_FILENAME = "local-settings.json";

const APPEARANCE_MODES = ["system", "light", "dark"];

function normalizeAppearanceMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return APPEARANCE_MODES.includes(v) ? v : "system";
}

// 内建浏览器（Cobrowser）网页显示比例（webContents.setZoomFactor）。全局一份：cobrowser 窗口
// 跨对话共享同一持久化分区，每对话/每窗口存会互相冲突。缺省 1.0（100%）。
// clamp 到 [0.25, 1.5]：0.25 是 Chromium 的 page-zoom 下限；上限给到 1.5 够放大无障碍需求。
const COBROWSER_ZOOM_MIN = 0.25;
const COBROWSER_ZOOM_MAX = 1.5;
const COBROWSER_ZOOM_DEFAULT = 1.0;

function normalizeCobrowserZoom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return COBROWSER_ZOOM_DEFAULT;
  const clamped = Math.min(COBROWSER_ZOOM_MAX, Math.max(COBROWSER_ZOOM_MIN, n));
  // 归一到两位小数，避免浮点脏值（0.7500000001）写盘。
  return Math.round(clamped * 100) / 100;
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

// 项目视口(pan/zoom)持久化——供 flowtask-core 的 ViewportStore 在 Desktop 端注入。
// 结构：{ [projectId]: { canvas: {x,y,zoom}, mode: {x,y,zoom} } }
// 'canvas' = 画布日常视口；'mode' = 模式切换快照。与 composer-drafts.json 同构。
function getViewportStatesPath() {
  return path.join(app.getPath("userData"), VIEWPORT_STATES_FILENAME);
}

function readViewportStates() {
  try {
    const p = getViewportStatesPath();
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch (_e) {
    return {};
  }
}

function readViewportState(projectId) {
  const states = readViewportStates();
  const key = String(projectId);
  const entry = states[key];
  return entry && typeof entry === "object" && !Array.isArray(entry) ? entry : {};
}

function writeViewportState(projectId, kind, viewport) {
  try {
    if (projectId == null) return;
    const k = kind === "mode" ? "mode" : "canvas";
    const states = readViewportStates();
    const key = String(projectId);
    const prev = states[key];
    const entry =
      prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {};
    if (viewport && typeof viewport === "object") {
      entry[k] = viewport;
    } else {
      delete entry[k];
    }
    if (Object.keys(entry).length > 0) {
      states[key] = entry;
    } else {
      delete states[key];
    }
    const p = getViewportStatesPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(states, null, 2), "utf8");
  } catch (_e) {
    // ignore
  }
}

// ── 本地偏好统一门面（window.localSettings 的落盘后端） ──────────────────
// 结构：单个扁平对象 { "layout.cowriter.docPaneWidth": 391, "view.paperMode": "pdf", ... }
// 键用点分命名空间，便于按命名空间批量清除（clearLocalSettingsNamespaces）。
// 只承载「纯本地视图偏好」；device.* / 加密密钥不走这里。
function getLocalSettingsPath() {
  return path.join(app.getPath("userData"), LOCAL_SETTINGS_FILENAME);
}

function readLocalSettings() {
  try {
    const p = getLocalSettingsPath();
    if (!fs.existsSync(p)) return {};
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return data && typeof data === "object" && !Array.isArray(data) ? data : {};
  } catch (_e) {
    return {};
  }
}

// patch: { [dotKey]: value } —— value === null 表示删除该键（对应 remove）。
// 返回合并后的全量对象（供 broadcast / 调用方使用）。
function writeLocalSettings(patch) {
  const current = readLocalSettings();
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return current;
  for (const [key, value] of Object.entries(patch)) {
    const k = typeof key === "string" ? key : "";
    if (!k) continue;
    if (value === null || value === undefined) {
      delete current[k];
    } else {
      current[k] = value;
    }
  }
  try {
    const p = getLocalSettingsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(current, null, 2), "utf8");
  } catch (_e) {
    // ignore
  }
  return current;
}

// 按命名空间前缀删除（清空本地偏好按钮）：命中 key === ns 或 key.startsWith(ns + '.')。
// 返回清除后的全量对象。
function clearLocalSettingsNamespaces(namespaces) {
  const nss = Array.isArray(namespaces) ? namespaces.filter((s) => typeof s === "string" && s) : [];
  const current = readLocalSettings();
  if (nss.length === 0) return current;
  for (const key of Object.keys(current)) {
    if (nss.some((ns) => key === ns || key.startsWith(ns + "."))) {
      delete current[key];
    }
  }
  try {
    const p = getLocalSettingsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(current, null, 2), "utf8");
  } catch (_e) {
    // ignore
  }
  return current;
}

// viewport 单独落 viewport-states.json；清空本地偏好时若含 'viewport' 命名空间一并清空。
function clearViewportStates() {
  try {
    const p = getViewportStatesPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({}, null, 2), "utf8");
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
        cobrowserZoom: COBROWSER_ZOOM_DEFAULT,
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
      cobrowserZoom: normalizeCobrowserZoom(data.cobrowserZoom),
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
      cobrowserZoom: COBROWSER_ZOOM_DEFAULT,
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
  COBROWSER_ZOOM_MIN,
  COBROWSER_ZOOM_MAX,
  COBROWSER_ZOOM_DEFAULT,
  normalizeCobrowserZoom,
  getSettingsPath,
  getOpenConversationsPath,
  readOpenConversations,
  writeOpenConversations,
  getComposerDraftsPath,
  readComposerDrafts,
  readComposerDraft,
  writeComposerDraft,
  VIEWPORT_STATES_FILENAME,
  getViewportStatesPath,
  readViewportStates,
  readViewportState,
  writeViewportState,
  clearViewportStates,
  LOCAL_SETTINGS_FILENAME,
  getLocalSettingsPath,
  readLocalSettings,
  writeLocalSettings,
  clearLocalSettingsNamespaces,
  readWindowCloseSetting,
  writeWindowCloseSetting,
};
