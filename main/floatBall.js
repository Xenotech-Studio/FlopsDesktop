const fs = require("fs");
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
/** 首次落位、无保存坐标时相对工作区右下角的边距（与 defaultBounds 一致） */
const FLOAT_BALL_WORK_MARGIN = 16;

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

/** 快捷对话窗每次从 hide 到 show 时通知渲染层（用于重置仅内存中的 UI 状态，如焦点环） */
function notifyDeskPetQuickChatShown(wc) {
  if (!wc || wc.isDestroyed()) return;
  try {
    wc.send("app:deskPet:quick-chat-shown");
  } catch (_e) {}
}

let ctx = null;

/**
 * 与 appRoot 无关：相对本文件解析，避免 __dirname（main.js）与 deskpet-packs 相对关系不一致时读不到。
 * 打包后一般为 app.asar/main/floatBall.js → ../deskpet-packs（与 package.json files 一致）。
 */
function readDeskPetPackMeta(styleId) {
  if (!styleId || typeof styleId !== "string") return null;
  try {
    const rel = path.join(__dirname, "..", "deskpet-packs", styleId, "pack.meta.json");
    if (fs.existsSync(rel)) {
      return JSON.parse(fs.readFileSync(rel, "utf8"));
    }
    if (ctx && ctx.appRoot) {
      const fromRoot = path.join(ctx.appRoot, "deskpet-packs", styleId, "pack.meta.json");
      if (fs.existsSync(fromRoot)) {
        return JSON.parse(fs.readFileSync(fromRoot, "utf8"));
      }
    }
  } catch (_e) {
    return null;
  }
  return null;
}

function normalizePackAlignInset(raw) {
  if (!raw || typeof raw !== "object") {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  const top = Number(raw.top);
  const right = Number(raw.right);
  const bottom = Number(raw.bottom);
  const left = Number(raw.left);
  return {
    top: Number.isFinite(top) ? top : 0,
    right: Number.isFinite(right) ? right : 0,
    bottom: Number.isFinite(bottom) ? bottom : 0,
    left: Number.isFinite(left) ? left : 0,
  };
}

/** 与 alignInset 相同参考边长（size.default）→ 乘 scale 得屏幕 px，供快捷对话几何使用 */
function scaledPackFourEdges(raw, scale) {
  const e = normalizePackAlignInset(raw);
  const sc = Number(scale);
  const k = Number.isFinite(sc) && sc > 0 ? sc : 1;
  return {
    top: e.top * k,
    right: e.right * k,
    bottom: e.bottom * k,
    left: e.left * k,
  };
}

function packAlignRefDefaultFromMeta(meta) {
  const d = meta && meta.size && meta.size.default;
  const n = Number(d);
  return Number.isFinite(n) && n > 0 ? n : 60;
}

/**
 * pack.meta.alignAnchor：显式指定 alignInset 作用在视觉球体的哪两条边。
 * 未写时：快捷对话布局里根据球窗 getBounds 相对工作区取 **最近边**（与几何模块 zone 判定一致）。
 */
function normalizeAlignAnchor(raw) {
  const def = { horizontal: "right", vertical: "bottom" };
  if (raw == null) return { ...def };
  if (typeof raw === "string") {
    const s = raw
      .trim()
      .toLowerCase()
      .replace(/\s+/g, "")
      .replace(/-/g, "");
    const corners = {
      bottomright: { horizontal: "right", vertical: "bottom" },
      bottomleft: { horizontal: "left", vertical: "bottom" },
      topright: { horizontal: "right", vertical: "top" },
      topleft: { horizontal: "left", vertical: "top" },
    };
    if (corners[s]) return { ...corners[s] };
    return { ...def };
  }
  if (typeof raw !== "object") return { ...def };
  const pickH = (v) => {
    const x = String(v == null ? "" : v)
      .trim()
      .toLowerCase();
    if (x === "none") return null;
    if (x === "left" || x === "right") return x;
    return def.horizontal;
  };
  const pickV = (v) => {
    const x = String(v == null ? "" : v)
      .trim()
      .toLowerCase();
    if (x === "none") return null;
    if (x === "top" || x === "bottom") return x;
    return def.vertical;
  };
  const hasH = Object.prototype.hasOwnProperty.call(raw, "horizontal");
  const hasV = Object.prototype.hasOwnProperty.call(raw, "vertical");
  return {
    horizontal: hasH ? pickH(raw.horizontal) : def.horizontal,
    vertical: hasV ? pickV(raw.vertical) : def.vertical,
  };
}

function hasExplicitPackAlignAnchor(meta) {
  if (!meta || typeof meta !== "object") return false;
  if (!Object.prototype.hasOwnProperty.call(meta, "alignAnchor")) return false;
  const a = meta.alignAnchor;
  if (a == null) return false;
  if (typeof a === "string" && !a.trim()) return false;
  return true;
}

function inferAlignAnchorFromNearestWorkEdges(wa, winX, winY, winW, winH) {
  const cx = winX + winW / 2;
  const cy = winY + winH / 2;
  const distLeft = cx - wa.x;
  const distRight = wa.x + wa.width - cx;
  const distTop = cy - wa.y;
  const distBottom = wa.y + wa.height - cy;
  return {
    horizontal: distRight <= distLeft ? "right" : "left",
    vertical: distBottom <= distTop ? "bottom" : "top",
  };
}

function readPackAlignParts(style) {
  const id = normalizeBallStyle(style);
  const meta = readDeskPetPackMeta(id);
  if (!meta) return null;
  const ins = normalizePackAlignInset(meta.alignInset);
  const ref = packAlignRefDefaultFromMeta(meta);
  return { meta, ins, ref };
}

/**
 * 快捷对话窗跟贴用：在球窗 getBounds 基础上，按 pack.meta.alignInset（相对 size.default，按窗宽缩放）
 * 与最近工作区边（或显式 alignAnchor）收缩出「视觉球体」屏幕矩形。
 */
function computeVisualBallScreenRect(style, wb) {
  const parts = readPackAlignParts(style);
  const vl = wb.x;
  const vt = wb.y;
  const vr = wb.x + wb.width;
  const vb = wb.y + wb.height;
  if (!parts) return { left: vl, top: vt, right: vr, bottom: vb };
  const { meta, ins, ref } = parts;
  const sz = Math.max(1, Math.round(wb.width) || 1);
  const scale = sz / Math.max(1, ref);
  let wa;
  try {
    const d = screen.getDisplayNearestPoint({
      x: Math.round(wb.x + wb.width / 2),
      y: Math.round(wb.y + wb.height / 2),
    });
    wa = d.workArea || d.bounds;
  } catch (_e) {
    wa = screen.getPrimaryDisplay().workArea;
  }
  const anchor = hasExplicitPackAlignAnchor(meta)
    ? normalizeAlignAnchor(meta.alignAnchor)
    : inferAlignAnchorFromNearestWorkEdges(wa, wb.x, wb.y, wb.width, wb.height);
  let l = vl;
  let t = vt;
  let r = vr;
  let b = vb;
  if (anchor.horizontal === "right") r -= ins.right * scale;
  else if (anchor.horizontal === "left") l += ins.left * scale;
  if (anchor.vertical === "bottom") b -= ins.bottom * scale;
  else if (anchor.vertical === "top") t += ins.top * scale;
  if (r < l) r = l;
  if (b < t) b = t;
  return { left: l, top: t, right: r, bottom: b };
}

function workAreaDefaultSeedTL(ballSizePx) {
  const wa = screen.getPrimaryDisplay().workArea;
  const sz = Math.max(1, Math.round(Number(ballSizePx)) || 1);
  return {
    x: wa.x + wa.width - sz - FLOAT_BALL_WORK_MARGIN,
    y: wa.y + wa.height - sz - FLOAT_BALL_WORK_MARGIN,
  };
}

/** 球窗仅用 settings 里的坐标（不含 alignInset）；alignInset 只影响快捷对话窗布局 */
function syncFloatBallWindowFromStoredPosition() {
  if (!ctx || !floatBallWindow || floatBallWindow.isDestroyed()) return;
  const b = floatBallWindow.getBounds();
  const sz = Math.max(1, b.width);
  const cfg = readCfg();
  const { x: rawX, y: rawY } = workAreaDefaultSeedTL(sz);
  const x = cfg.x !== null ? cfg.x : rawX;
  const y = cfg.y !== null ? cfg.y : rawY;
  try {
    floatBallWindow.setPosition(Math.round(x), Math.round(y));
  } catch (_e) {}
  repositionDeskPetQuickChatIfOpen();
}

/**
 * 识别「关窗口 / 退出应用」类快捷键（与主窗口菜单 Close、Quit 常用组合对齐）。
 * - 悬浮球窗：转交主窗口处理。
 * - 快捷对话窗：仅收起对话层，不退出应用、不转主窗口。
 */
function isCloseWindowChord(input) {
  const w = input.code === "KeyW" || String(input.key || "").toLowerCase() === "w";
  if (w) {
    if (process.platform === "darwin") {
      return Boolean(input.meta && !input.control && !input.alt);
    }
    return Boolean(
      (input.meta && !input.control && !input.alt) || (input.control && !input.meta && !input.alt),
    );
  }
  if (process.platform === "win32" || process.platform === "linux") {
    if (input.alt && !input.meta && input.code === "F4") return true;
  }
  return false;
}

function isQuitApplicationChord(input) {
  const q = input.code === "KeyQ" || String(input.key || "").toLowerCase() === "q";
  if (!q) return false;
  if (process.platform === "darwin") {
    return Boolean(input.meta && !input.control && !input.alt);
  }
  return Boolean(input.control && !input.meta && !input.alt);
}

function attachDeskPetCloseShortcutForward(wc) {
  if (!wc || typeof wc.on !== "function") return;
  wc.on("before-input-event", (event, input) => {
    if (!ctx || typeof ctx.forwardCloseShortcutFromDeskPetToMain !== "function") return;
    if (wc.isDestroyed()) return;
    if (input.isAutoRepeat || input.type !== "keyDown") return;
    if (isQuitApplicationChord(input)) {
      event.preventDefault();
      ctx.forwardCloseShortcutFromDeskPetToMain("quitApplication");
      return;
    }
    if (isCloseWindowChord(input)) {
      event.preventDefault();
      ctx.forwardCloseShortcutFromDeskPetToMain("closeWindow");
    }
  });
}

/** 快捷对话浮层：W/Q / Alt+F4 等只收起输入层，不关桌宠球、不转主窗口 */
function attachDeskPetQuickChatDismissOnly(wc) {
  if (!wc || typeof wc.on !== "function") return;
  wc.on("before-input-event", (event, input) => {
    if (wc.isDestroyed()) return;
    if (input.isAutoRepeat || input.type !== "keyDown") return;
    if (!isQuitApplicationChord(input) && !isCloseWindowChord(input)) return;
    event.preventDefault();
    hideDeskPetQuickChat();
  });
}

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
  if (!ctx) return;
  const wb = floatBallWindow.getBounds();
  const sz = getBallSizePx();
  const style = normalizeBallStyle(ctx.settings.readWindowCloseSetting().floatBallStyle);
  const ballVisualRect = computeVisualBallScreenRect(style, wb);
  const parts = readPackAlignParts(style);
  const ref = parts?.ref ?? 60;
  const meta = parts?.meta;
  const k = sz / Math.max(1, ref);
  const quickChatWorkEdgeInsetPx = scaledPackFourEdges(meta?.quickChatWorkEdgeOffset, k);
  const quickChatBallGapInsetPx = scaledPackFourEdges(meta?.quickChatBallGapOffset, k);
  const { rect, layout } = computeQuickChatWindowPlacement({
    ballWindowBounds: wb,
    ballSize: sz,
    ballVisualRect,
    quickChatWorkEdgeInsetPx,
    quickChatBallGapInsetPx,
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
  attachDeskPetQuickChatDismissOnly(quick.webContents);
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
    notifyDeskPetQuickChatShown(deskPetQuickChatWindow.webContents);
    try {
      deskPetQuickChatWindow.focus();
    } catch (_e) {}
  });

  if (ctx.app.isPackaged) {
    quick.loadFile(path.join(ctx.appRoot, "dist", "index.html"), { hash: FLOAT_BALL_QUICK_CHAT_HASH });
  } else {
    quick.loadURL(`http://localhost:4000/#/${FLOAT_BALL_QUICK_CHAT_HASH}`);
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
  notifyDeskPetQuickChatShown(w.webContents);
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

/** 桌宠悬浮球已开启且球窗存在（供全局快捷键分流） */
function isDeskPetBallActive() {
  if (!readCfg().enabled) return false;
  return Boolean(floatBallWindow && !floatBallWindow.isDestroyed());
}

/** 桌宠快捷对话处于「打开」状态（用户已点开或等价操作） */
function isDeskPetQuickChatPanelOpen() {
  return deskPetQuickChatOpen === true;
}

/** 全局快捷键：仅打开桌宠快捷对话（与单击球一致） */
function openDeskPetQuickChatFromGlobalShortcut() {
  return showDeskPetQuickChat();
}

/** 打开主窗口新开对话前收起桌宠输入层，避免叠在主窗口上 */
function hideDeskPetQuickChatIfOpen() {
  if (!deskPetQuickChatOpen) return;
  hideDeskPetQuickChat();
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

/** 返回悬浮球窗口左上角坐标（与 BrowserWindow 一致，不含 alignInset） */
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

/** x,y 为球窗左上角屏幕坐标（与 getBounds().x/.y 一致） */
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

/** 首次放置时球窗位置（不含 pack alignInset；跟贴偏移仅作用于快捷对话窗） */
function defaultBounds() {
  const sz = getBallSizePx();
  const { x: rawX, y: rawY } = workAreaDefaultSeedTL(sz);
  return {
    x: rawX,
    y: rawY,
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
    syncFloatBallWindowFromStoredPosition();
    floatBallWindow.show();
    try {
      floatBallWindow.focus();
    } catch (_e) {}
    return floatBallWindow;
  }

  const cfg = readCfg();
  const def = defaultBounds();
  const sz = getBallSizePx();
  const displayX = cfg.x !== null ? cfg.x : def.x;
  const displayY = cfg.y !== null ? cfg.y : def.y;
  const windowIconPath = ctx.getSelectedIconPath();
  const win = new BrowserWindow({
    width: sz,
    height: sz,
    x: Math.round(displayX),
    y: Math.round(displayY),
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
  attachDeskPetCloseShortcutForward(win.webContents);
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
      const b = floatBallWindow.getBounds();
      const style = normalizeBallStyle(ctx.settings.readWindowCloseSetting().floatBallStyle);
      writeStoredPosForStyle(style, Math.round(b.x), Math.round(b.y));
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
    win.loadURL(`http://localhost:4000/#/${FLOAT_BALL_WEB_HASH}`);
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

/** 原地改球窗边长（不销毁窗口），避免 Win/Linux 上销毁瞬间触发 window-all-closed → 误退出/误藏主窗 */
function applyFloatBallSizeInPlace(sizePx) {
  if (!floatBallWindow || floatBallWindow.isDestroyed()) return false;
  const sz = Math.max(1, Math.round(Number(sizePx)) || 1);
  const b = floatBallWindow.getBounds();
  try {
    floatBallWindow.setBounds({ x: b.x, y: b.y, width: sz, height: sz });
  } catch (_e) {
    return false;
  }
  repositionDeskPetQuickChatIfOpen();
  try {
    const wc = floatBallWindow.webContents;
    if (wc && !wc.isDestroyed()) {
      wc.send("app:deskPet:ball-size-applied", { floatBallSize: sz });
    }
  } catch (_e) {}
  return true;
}

/** 销毁并重建悬浮窗（样式切换等）；仅勾选开启时有效 */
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
    if (readCfg().enabled) {
      if (!applyFloatBallSizeInPlace(clamped)) {
        createFloatBallWindow();
      }
    }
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
  ipcMain.handle("app:deskPet:openMain", (_event, payload) => {
    hideDeskPetQuickChat();
    const nav = payload && typeof payload === "object" ? payload.navigate : null;
    if (nav && ctx && typeof ctx.openMainWindowWithNavigate === "function") {
      ctx.openMainWindowWithNavigate(nav);
    } else {
      openMainWindow();
    }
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
  isDeskPetBallActive,
  isDeskPetQuickChatPanelOpen,
  openDeskPetQuickChatFromGlobalShortcut,
  hideDeskPetQuickChatIfOpen,
};
