const path = require("path");
const { BrowserWindow, screen } = require("electron");
const { computeQuickChatWindowPlacement } = require("./deskPetQuickChatGeometry");

/**
 * 桌宠（悬浮球）仅 Electron 主进程 + 本地 settings.json，不经 Flops Runtime「Core」HTTP。
 * 快捷对话为独立 BrowserWindow（`float-ball-quick`），与球窗分离。
 */
const FLOAT_BALL_WEB_HASH = "float-ball";
const FLOAT_BALL_QUICK_CHAT_HASH = "float-ball-quick";
/** 未在 settings.json 写 floatBallSize 时使用；改此常数后需重启整个应用才会生效 */
const DEFAULT_BALL_SIZE = 60;
const DEFAULT_BALL_STYLE = "orb";
const FLOAT_BALL_SIZE_BY_STYLE_KEY = "floatBallSizeByStyle";
const FLOAT_BALL_POS_BY_STYLE_KEY = "floatBallPosByStyle";
const DESK_PET_STYLE_SIZE_BOUNDS = {
  orb: { min: 40, max: 100, default: 60 },
  "cat-maid": { min: 120, max: 240, default: 168 },
};
const DESK_PET_STYLE_OPTIONS = [
  { id: "orb", label: "Orb（默认）" },
  { id: "cat-maid", label: "猫娘（趴趴）" },
];

let floatBallWindow = null;
let moveSaveTimer = null;
let deskPetQuickChatWindow = null;
/** 用户是否希望快捷对话窗打开（隐藏时仍为 true 则球移动时要跟贴） */
let deskPetQuickChatOpen = false;
let quickChatExpandExtraPx = 0;
const QUICK_CHAT_PANEL_MIN_H = 260;
const QUICK_CHAT_EXPAND_EXTRA = 360;
const QUICK_CHAT_PANEL_W = 280;
const QUICK_CHAT_GAP = 10;

let ctx = null;

function isFloatBallWindow(win) {
  return Boolean(win && win === floatBallWindow);
}

function isDeskPetQuickChatWindow(win) {
  return Boolean(win && win === deskPetQuickChatWindow);
}

function isDeskPetFloatingFamilyWindow(win) {
  return isFloatBallWindow(win) || isDeskPetQuickChatWindow(win);
}

function applyDeskPetQuickChatBounds() {
  if (!floatBallWindow || floatBallWindow.isDestroyed()) return;
  if (!deskPetQuickChatWindow || deskPetQuickChatWindow.isDestroyed()) return;
  const wb = floatBallWindow.getBounds();
  const sz = getBallSizePx();
  const { rect, layout } = computeQuickChatWindowPlacement({
    ballWindowBounds: wb,
    ballSize: sz,
    expandExtra: quickChatExpandExtraPx,
    panelWidth: QUICK_CHAT_PANEL_W,
    panelGap: QUICK_CHAT_GAP,
    panelMinHeight: QUICK_CHAT_PANEL_MIN_H,
  });
  try {
    deskPetQuickChatWindow.setBounds(rect);
  } catch (_e) {}
  try {
    const wc = deskPetQuickChatWindow.webContents;
    if (!wc.isDestroyed()) wc.send("app:deskPet:quick-chat-layout", layout);
  } catch (_e) {}
}

function repositionDeskPetQuickChatIfOpen() {
  if (!deskPetQuickChatOpen) return;
  applyDeskPetQuickChatBounds();
}

function destroyDeskPetQuickChatWindow() {
  deskPetQuickChatOpen = false;
  quickChatExpandExtraPx = 0;
  if (deskPetQuickChatWindow && !deskPetQuickChatWindow.isDestroyed()) {
    try {
      deskPetQuickChatWindow.destroy();
    } catch (_e) {}
  }
  deskPetQuickChatWindow = null;
}

function ensureDeskPetQuickChatWindow() {
  if (deskPetQuickChatWindow && !deskPetQuickChatWindow.isDestroyed()) return deskPetQuickChatWindow;
  if (!ctx) return null;
  const windowIconPath = ctx.getSelectedIconPath();
  const quick = new BrowserWindow({
    width: QUICK_CHAT_PANEL_W,
    height: QUICK_CHAT_PANEL_MIN_H,
    frame: false,
    transparent: true,
    roundedCorners: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    focusable: true,
    show: false,
    icon: ctx.fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      preload: path.join(ctx.appRoot, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  deskPetQuickChatWindow = quick;
  try {
    if (process.platform === "darwin") {
      quick.setAlwaysOnTop(true, "floating");
      quick.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else {
      quick.setVisibleOnAllWorkspaces(true);
    }
  } catch (_e) {}

  quick.on("closed", () => {
    deskPetQuickChatWindow = null;
    deskPetQuickChatOpen = false;
  });

  quick.webContents.once("did-finish-load", () => {
    if (!deskPetQuickChatOpen) return;
    if (!deskPetQuickChatWindow || deskPetQuickChatWindow.isDestroyed()) return;
    applyDeskPetQuickChatBounds();
    try {
      deskPetQuickChatWindow.show();
    } catch (_e) {}
    try {
      deskPetQuickChatWindow.focus();
    } catch (_e) {}
  });

  if (ctx.app.isPackaged) {
    quick.loadFile(path.join(ctx.appRoot, "dist", "index.html"), { hash: FLOAT_BALL_QUICK_CHAT_HASH });
  } else {
    quick.loadURL(`http://localhost:3000/#/${FLOAT_BALL_QUICK_CHAT_HASH}`);
  }

  return quick;
}

function showDeskPetQuickChat() {
  if (!floatBallWindow || floatBallWindow.isDestroyed()) return { ok: false, error: "no ball" };
  deskPetQuickChatOpen = true;
  quickChatExpandExtraPx = 0;
  const w = ensureDeskPetQuickChatWindow();
  if (!w) return { ok: false, error: "no ctx" };
  if (w.webContents.isLoading()) {
    return { ok: true, open: true };
  }
  applyDeskPetQuickChatBounds();
  try {
    w.show();
  } catch (_e) {}
  try {
    w.focus();
  } catch (_e) {}
  return { ok: true, open: true };
}

function hideDeskPetQuickChat() {
  deskPetQuickChatOpen = false;
  quickChatExpandExtraPx = 0;
  if (deskPetQuickChatWindow && !deskPetQuickChatWindow.isDestroyed()) {
    try {
      deskPetQuickChatWindow.hide();
    } catch (_e) {}
  }
  return { ok: true, open: false };
}

function readCfg() {
  if (!ctx) return { enabled: false, x: null, y: null };
  const s = ctx.settings.readWindowCloseSetting();
  const style = normalizeBallStyle(s.floatBallStyle);
  const pos = readStoredPosForStyle(s, style);
  return {
    enabled: s.floatBallEnabled === true,
    x: pos.x,
    y: pos.y,
  };
}

function getBallSizePx() {
  if (!ctx) return DEFAULT_BALL_SIZE;
  const s = ctx.settings.readWindowCloseSetting();
  const style = normalizeBallStyle(s.floatBallStyle);
  const bounds = getSizeBoundsByStyle(style);
  const stored = readStoredSizeForStyle(s, style, bounds);
  if (stored != null) return stored;
  return bounds.default;
}

function normalizeBallStyle(style) {
  const id = typeof style === "string" ? style.trim() : "";
  if (!id) return DEFAULT_BALL_STYLE;
  return DESK_PET_STYLE_OPTIONS.some((opt) => opt.id === id) ? id : DEFAULT_BALL_STYLE;
}

function getSizeBoundsByStyle(style) {
  const normalized = normalizeBallStyle(style);
  return DESK_PET_STYLE_SIZE_BOUNDS[normalized] || DESK_PET_STYLE_SIZE_BOUNDS[DEFAULT_BALL_STYLE];
}

function clampSizeByBounds(n, bounds) {
  const rounded = Math.round(Number(n));
  return Math.min(bounds.max, Math.max(bounds.min, rounded));
}

function readStoredSizeForStyle(settingsObj, style, bounds) {
  const byStyle = settingsObj && settingsObj[FLOAT_BALL_SIZE_BY_STYLE_KEY];
  if (byStyle && typeof byStyle === "object") {
    const styledRaw = byStyle[style];
    if (Number.isFinite(Number(styledRaw))) {
      return clampSizeByBounds(styledRaw, bounds);
    }
    // 已进入“分样式存储”模式后，不再回退 legacy 单值，避免跨样式继承尺寸。
    return null;
  }
  const legacyRaw = settingsObj && settingsObj.floatBallSize;
  if (Number.isFinite(Number(legacyRaw))) {
    return clampSizeByBounds(legacyRaw, bounds);
  }
  return null;
}

function writeStoredSizeForStyle(style, size) {
  if (!ctx) return;
  const s = ctx.settings.readWindowCloseSetting();
  const prev = s && s[FLOAT_BALL_SIZE_BY_STYLE_KEY];
  const nextMap = prev && typeof prev === "object" ? { ...prev } : {};
  nextMap[style] = size;
  ctx.settings.writeWindowCloseSetting({
    [FLOAT_BALL_SIZE_BY_STYLE_KEY]: nextMap,
    // 兼容旧版本逻辑：保留最近一次尺寸到 legacy 字段。
    floatBallSize: size,
  });
}

function readStoredPosForStyle(settingsObj, style) {
  const byStyle = settingsObj && settingsObj[FLOAT_BALL_POS_BY_STYLE_KEY];
  if (byStyle && typeof byStyle === "object") {
    const entry = byStyle[style];
    if (entry && typeof entry === "object") {
      const x = Number(entry.x);
      const y = Number(entry.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        return { x: Math.round(x), y: Math.round(y) };
      }
    }
    // 分样式模式下不回退 legacy，避免跨样式继承位置。
    return { x: null, y: null };
  }
  const legacyX = Number(settingsObj && settingsObj.floatBallX);
  const legacyY = Number(settingsObj && settingsObj.floatBallY);
  if (Number.isFinite(legacyX) && Number.isFinite(legacyY)) {
    return { x: Math.round(legacyX), y: Math.round(legacyY) };
  }
  return { x: null, y: null };
}

function writeStoredPosForStyle(style, x, y) {
  if (!ctx) return;
  const s = ctx.settings.readWindowCloseSetting();
  const prev = s && s[FLOAT_BALL_POS_BY_STYLE_KEY];
  const nextMap = prev && typeof prev === "object" ? { ...prev } : {};
  nextMap[style] = { x, y };
  ctx.settings.writeWindowCloseSetting({
    [FLOAT_BALL_POS_BY_STYLE_KEY]: nextMap,
    // 兼容旧版本：同步最近一次位置到 legacy 字段。
    floatBallX: x,
    floatBallY: y,
  });
}

function defaultBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const margin = 16;
  const sz = getBallSizePx();
  return {
    x: wa.x + wa.width - sz - margin,
    y: wa.y + wa.height - sz - margin,
    width: sz,
    height: sz,
  };
}

function configure(c) {
  ctx = c;
}

function destroyFloatBallWindow() {
  destroyDeskPetQuickChatWindow();
  if (moveSaveTimer) {
    clearTimeout(moveSaveTimer);
    moveSaveTimer = null;
  }
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    try {
      floatBallWindow.destroy();
    } catch (_e) {}
  }
  floatBallWindow = null;
}

function createFloatBallWindow() {
  if (!ctx) return null;
  if (floatBallWindow && !floatBallWindow.isDestroyed()) {
    floatBallWindow.show();
    try {
      floatBallWindow.focus();
    } catch (_e) {}
    return floatBallWindow;
  }

  const cfg = readCfg();
  const def = defaultBounds();
  const sz = getBallSizePx();
  const windowIconPath = ctx.getSelectedIconPath();
  const win = new BrowserWindow({
    width: sz,
    height: sz,
    x: cfg.x !== null ? Math.round(cfg.x) : def.x,
    y: cfg.y !== null ? Math.round(cfg.y) : def.y,
    frame: false,
    transparent: true,
    /** macOS / Win11 默认会给无边框窗加「系统圆角」，和内容圆叠在一起会像圆角矩形 */
    roundedCorners: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    hasShadow: false,
    focusable: true,
    show: false,
    icon: ctx.fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    webPreferences: {
      preload: path.join(ctx.appRoot, "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });

  floatBallWindow = win;
  try {
    if (process.platform === "darwin") {
      win.setAlwaysOnTop(true, "floating");
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } else {
      win.setVisibleOnAllWorkspaces(true);
    }
  } catch (_e) {}

  win.on("closed", () => {
    floatBallWindow = null;
  });

  const savePos = () => {
    if (!ctx || !floatBallWindow || floatBallWindow.isDestroyed()) return;
    try {
      const [bx, by] = floatBallWindow.getPosition();
      const style = normalizeBallStyle(ctx.settings.readWindowCloseSetting().floatBallStyle);
      writeStoredPosForStyle(style, bx, by);
    } catch (_e) {}
  };

  win.on("move", () => {
    repositionDeskPetQuickChatIfOpen();
    if (moveSaveTimer) clearTimeout(moveSaveTimer);
    moveSaveTimer = setTimeout(savePos, 400);
  });

  if (ctx.app.isPackaged) {
    win.loadFile(path.join(ctx.appRoot, "dist", "index.html"), { hash: FLOAT_BALL_WEB_HASH });
  } else {
    win.loadURL(`http://localhost:3000/#/${FLOAT_BALL_WEB_HASH}`);
  }

  win.once("ready-to-show", () => {
    if (!floatBallWindow || floatBallWindow.isDestroyed()) return;
    floatBallWindow.show();
  });

  return win;
}

function setEnabled(enabled) {
  if (!ctx) return;
  const on = Boolean(enabled);
  ctx.settings.writeWindowCloseSetting({ floatBallEnabled: on });
  if (on) {
    createFloatBallWindow();
  } else {
    destroyFloatBallWindow();
  }
  if (typeof ctx.onTrayMenuStale === "function") {
    ctx.onTrayMenuStale();
  }
}

function showIfEnabled() {
  if (!ctx) return;
  if (readCfg().enabled) {
    createFloatBallWindow();
  }
}

/** 销毁并重建悬浮窗（重新读 settings 里的 floatBallSize）；仅勾选开启时有效 */
function reloadFloatBallWindow() {
  if (!ctx) return;
  if (!readCfg().enabled) return;
  destroyFloatBallWindow();
  createFloatBallWindow();
  if (typeof ctx.onTrayMenuStale === "function") {
    ctx.onTrayMenuStale();
  }
}

function openMainWindow() {
  if (!ctx) return;
  if (typeof ctx.showMainWindow === "function") {
    ctx.showMainWindow();
  }
}

function getDeskPetSettingsPayload() {
  if (!ctx) {
    const bounds = getSizeBoundsByStyle(DEFAULT_BALL_STYLE);
    return {
      floatBallEnabled: false,
      floatBallSize: null,
      floatBallSizeEffective: bounds.default,
      floatBallSizeMin: bounds.min,
      floatBallSizeMax: bounds.max,
      floatBallSizeDefault: bounds.default,
      floatBallStyle: DEFAULT_BALL_STYLE,
      floatBallStyleDefault: DEFAULT_BALL_STYLE,
      floatBallStyleOptions: DESK_PET_STYLE_OPTIONS,
    };
  }
  const s = ctx.settings.readWindowCloseSetting();
  const style = normalizeBallStyle(s.floatBallStyle);
  const bounds = getSizeBoundsByStyle(style);
  const stored = readStoredSizeForStyle(s, style, bounds);
  return {
    floatBallEnabled: s.floatBallEnabled === true,
    floatBallSize: stored,
    floatBallSizeEffective: getBallSizePx(),
    floatBallSizeMin: bounds.min,
    floatBallSizeMax: bounds.max,
    floatBallSizeDefault: bounds.default,
    floatBallStyle: style,
    floatBallStyleDefault: DEFAULT_BALL_STYLE,
    floatBallStyleOptions: DESK_PET_STYLE_OPTIONS,
  };
}

function registerIpcHandlers(ipcMain) {
  ipcMain.handle("app:deskPet:getSettings", () => getDeskPetSettingsPayload());
  ipcMain.handle("app:deskPet:setFloatBallSize", (_event, payload) => {
    if (!ctx) return { ok: false, error: "not ready" };
    const n = Number(payload && payload.floatBallSize);
    if (!Number.isFinite(n)) {
      return { ok: false, error: "invalid size" };
    }
    const s = ctx.settings.readWindowCloseSetting();
    const style = normalizeBallStyle(s.floatBallStyle);
    const bounds = getSizeBoundsByStyle(style);
    const clamped = clampSizeByBounds(n, bounds);
    writeStoredSizeForStyle(style, clamped);
    reloadFloatBallWindow();
    return { ok: true, floatBallSize: clamped };
  });
  ipcMain.handle("app:deskPet:setStyle", (_event, payload) => {
    if (!ctx) return { ok: false, error: "not ready" };
    const style = normalizeBallStyle(payload && payload.floatBallStyle);
    ctx.settings.writeWindowCloseSetting({ floatBallStyle: style });
    reloadFloatBallWindow();
    return { ok: true, floatBallStyle: style };
  });
  ipcMain.handle("app:deskPet:moveBy", (_event, payload) => {
    const dx = Number(payload && payload.dx) || 0;
    const dy = Number(payload && payload.dy) || 0;
    if (!floatBallWindow || floatBallWindow.isDestroyed()) return { ok: false };
    if (dx === 0 && dy === 0) return { ok: true };
    try {
      const [x, y] = floatBallWindow.getPosition();
      floatBallWindow.setPosition(Math.round(x + dx), Math.round(y + dy));
    } catch (_e) {
      return { ok: false };
    }
    repositionDeskPetQuickChatIfOpen();
    return { ok: true };
  });
  ipcMain.handle("app:deskPet:toggleQuickChat", () => {
    if (deskPetQuickChatOpen) return hideDeskPetQuickChat();
    return showDeskPetQuickChat();
  });
  ipcMain.handle("app:deskPet:setQuickChatExpandExtra", (_event, payload) => {
    const expanded = Boolean(payload && payload.expanded);
    quickChatExpandExtraPx = expanded ? QUICK_CHAT_EXPAND_EXTRA : 0;
    if (deskPetQuickChatOpen) applyDeskPetQuickChatBounds();
    return { ok: true };
  });
  ipcMain.handle("app:deskPet:syncQuickChatLayout", () => {
    if (deskPetQuickChatOpen) applyDeskPetQuickChatBounds();
    return { ok: true };
  });
  ipcMain.handle("app:deskPet:openMain", () => {
    hideDeskPetQuickChat();
    openMainWindow();
    return { ok: true };
  });
  ipcMain.handle("app:deskPet:getState", () => ({
    enabled: readCfg().enabled,
  }));
  ipcMain.handle("app:deskPet:setEnabled", (_event, payload) => {
    const enabled = Boolean(payload && payload.enabled);
    setEnabled(enabled);
    return { enabled };
  });
  ipcMain.handle("app:deskPet:reload", () => {
    reloadFloatBallWindow();
    return { ok: true, size: getBallSizePx() };
  });
}

module.exports = {
  configure,
  isFloatBallWindow,
  isDeskPetFloatingFamilyWindow,
  destroyFloatBallWindow,
  setEnabled,
  showIfEnabled,
  reloadFloatBallWindow,
  registerIpcHandlers,
  getBallSizePx,
  DEFAULT_BALL_SIZE,
};
