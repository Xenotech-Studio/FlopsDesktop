const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { DEFAULT_PRIMARY, resolvePrimaryFromSettings } = require("./quickOpenGlobalShortcut");

const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";
const COMPOSER_DRAFTS_FILENAME = "composer-drafts.json";
const VIEWPORT_STATES_FILENAME = "viewport-states.json";
const LOCAL_SETTINGS_FILENAME = "local-settings.json";
const COBROWSER_FOLLOW_FILENAME = "cobrowser-follow.json";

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

/** 设备模拟的外壳皮肤（none | squarescreen | iphone）。真源表在 browserView 的 DEVICE_SKINS，
 *  这里只管落盘时别写进脏值。 */
const DEVICE_SKIN_DEFAULT = "iphone";
function normalizeDeviceSkin(value) {
  const v = String(value == null ? "" : value).trim();
  return v === "none" || v === "squarescreen" || v === "iphone" ? v : DEVICE_SKIN_DEFAULT;
}

/** 内建浏览器的代理配置（一台代理服务器 + 三种模式 + auto 的规则表）。
 *  结构由 main/cobrowserProxy.js 定义并二次规范化，这里只做"是不是个对象、别写进脏值"这一层。 */
function normalizeCobrowserProxy(value) {
  const src = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const server = src.server && typeof src.server === "object" ? src.server : {};
  const mode = typeof src.mode === "string" && src.mode.trim() ? src.mode.trim() : "direct";
  return {
    server: { ...server },
    mode,
    rules: Array.isArray(src.rules) ? src.rules.slice(0, 500) : [],
    fallback: src.fallback === "proxy" ? "proxy" : "direct",
  };
}
const COBROWSER_PROXY_DEFAULT = { server: {}, mode: "direct", rules: [], fallback: "direct" };
/** 地址栏功能区里那颗代理按钮显不显示。**默认关**：没配过代理的人不该平白多一颗按钮；
 *  开关本身在「浏览器设置 → 代理」页顶部，配代理的人一眼就能看到。 */
const COBROWSER_PROXY_BUTTON_DEFAULT = false;

function normalizeCobrowserZoom(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return COBROWSER_ZOOM_DEFAULT;
  const clamped = Math.min(COBROWSER_ZOOM_MAX, Math.max(COBROWSER_ZOOM_MIN, n));
  // 归一到两位小数，避免浮点脏值（0.7500000001）写盘。
  return Math.round(clamped * 100) / 100;
}

// ── 内建浏览器：视为安全上下文的 http origin 白名单 ────────────────────────────
// 交给 Chromium 的 --unsafely-treat-insecure-origin-as-secure（进程级启动开关）。
// 用途：WebCodecs / getUserMedia / 地理位置 / 通知 / Service Worker 这些 API 只在
// **安全上下文**（https 或 localhost）暴露，而专业用户常常要访问 http://<局域网IP>:<port>
// 上自建的服务 —— 那种 origin 天生不安全，功能只能降级。把它显式列进白名单即可解开。
//
// 校验必须严格，因为**写错了不会报错、只会静默不生效**，用户会以为自己开了：
//   · 必须能被 URL 解析出 http origin；https 直接拒（它本来就是安全上下文，进白名单无意义）；
//   · 含 `*` 的通配一律拒 —— Chromium 这个开关只认精确 origin，`http://192.168.*` 是纯粹的错觉；
//   · 路径/查询/用户名密码一律丢掉，只留 origin 本身；
//   · **端口必须与实际站点一致**（origin 含端口）。80 端口按 URL 规范会被规范化掉，
//     所以 `http://a.b:80` 与 `http://a.b` 归一到同一个值，两种写法都能用。
function normalizeTrustedInsecureOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  let u;
  try {
    u = new URL(raw);
  } catch (_e) {
    return "";
  }
  if (u.protocol !== "http:") return "";
  if (!u.hostname) return "";
  if (u.username || u.password) return "";
  // URL.origin 天然只保留 scheme://host[:port]，并规范掉默认端口 —— 正是我们要的形状。
  return u.origin;
}

/** 归一化整份白名单：数组或（逗号/空白分隔的）字符串都吃，静默丢掉非法项并去重。 */
function normalizeTrustedInsecureOrigins(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[\s,]+/)
      : [];
  const out = [];
  for (const item of list) {
    const origin = normalizeTrustedInsecureOrigin(item);
    if (origin && !out.includes(origin)) out.push(origin);
  }
  return out;
}

// ── 内建浏览器：网页调用外壳 API（window.flops.*）的永久授权 ────────────────────
// 网页经注入的 window.flops.showDocument 请求「在 Cocoder 里打开本地路径」时，默认每次都弹
// 确认卡；用户可在卡上选「永远允许此站点」，粒度两档：本类操作（scope = "showDocument"）或
// 全部操作（scope = "*"，含将来新增的 API）。授权存本机 settings（是"这台机器上的我信任它"），
// 设置弹窗「安全」页可查看 / 撤销。
//
// 形状：[{ origin: "https://a.b", scopes: ["showDocument"] | ["*"], at: <ms> }]，origin 唯一。
// origin 用 URL.origin 归一（http 与 https 都可：网页在哪个 origin 上跑，授权就记哪个）。
const COBROWSER_WEB_API_SCOPES = ["showDocument"];

function normalizeWebApiOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  let u;
  try {
    u = new URL(raw);
  } catch (_e) {
    return "";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "";
  if (!u.hostname || u.username || u.password) return "";
  return u.origin;
}

function normalizeWebApiScopes(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out = [];
  for (const item of list) {
    const s = String(item == null ? "" : item).trim();
    if (s === "*") return ["*"]; // 全部 = 覆盖其它任何单项
    if (COBROWSER_WEB_API_SCOPES.includes(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

/** 归一化整份授权表：非法项静默丢掉、同 origin 合并、无 scope 的条目丢掉。 */
function normalizeWebApiGrants(value) {
  const list = Array.isArray(value) ? value : [];
  const byOrigin = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const origin = normalizeWebApiOrigin(item.origin);
    const scopes = normalizeWebApiScopes(item.scopes);
    if (!origin || scopes.length === 0) continue;
    const prev = byOrigin.get(origin);
    const at = Number.isFinite(Number(item.at)) ? Number(item.at) : 0;
    if (!prev) {
      byOrigin.set(origin, { origin, scopes, at });
    } else {
      byOrigin.set(origin, { origin, scopes: normalizeWebApiScopes([...prev.scopes, ...scopes]), at: Math.max(prev.at, at) });
    }
  }
  return Array.from(byOrigin.values());
}

/** 某 origin 是否已获某类操作的永久授权（"*" 通吃）。 */
function webApiGranted(grants, origin, scope) {
  const o = normalizeWebApiOrigin(origin);
  if (!o) return false;
  const g = (Array.isArray(grants) ? grants : []).find((x) => x && x.origin === o);
  if (!g) return false;
  return g.scopes.includes("*") || g.scopes.includes(String(scope || ""));
}

/** 本次进程启动时**实际 append 进命令行**的那一份（main.js 在 ready 之前写入）。
 *
 *  之所以要单独记一份：这个开关是启动参数，改了设置**必须重启**才生效。存了什么和
 *  正在生效的是什么可以不一致，UI 得能如实告诉用户「已保存，重启后生效」，
 *  而不是让人以为点完保存就好了。 */
let appliedTrustedInsecureOrigins = [];
function markTrustedInsecureOriginsApplied(list) {
  appliedTrustedInsecureOrigins = Array.isArray(list) ? list.slice() : [];
}
function getAppliedTrustedInsecureOrigins() {
  return appliedTrustedInsecureOrigins.slice();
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

// ── Cobrowser「视图跟随 agent」开关（per-对话，本机偏好）───────────────────
// 结构：{ [conversationId]: false }。与 composer-drafts.json 同构，但**只记 false**：
// 默认是跟随（true），所以只有"关掉了"这件事需要落盘，文件因此恒定很小、且新对话零成本。
//
// **刻意不同步到服务端**：这个开关的唯一执行点是主进程里 agent 命令改不改 conv.activeWindowId，
// 那件事发生在**持有浏览器窗口的这台机器**上。落服务端会造出第二个真源，而收益是零 ——
// 视图目标判定本来就是"本机优先"（见 src/lib/cobrowserRouting.js），远端那份根本用不上。
//
// getConv() 每建一个对话条目都要读它，而 getConv 是热路径，所以整表懒加载进内存一次，
// 之后只在写入时同步内存 + 落盘。
function getCobrowserFollowPath() {
  return path.join(app.getPath("userData"), COBROWSER_FOLLOW_FILENAME);
}

let cobrowserFollowCache = null;

function readCobrowserFollowMap() {
  if (cobrowserFollowCache) return cobrowserFollowCache;
  let data = {};
  try {
    const p = getCobrowserFollowPath();
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed;
    }
  } catch (_e) {
    data = {};
  }
  cobrowserFollowCache = data;
  return cobrowserFollowCache;
}

/** 该对话的视图是否跟随 agent。**默认 true**（＝历史行为：agent 换标签，视图跟着换）。 */
function readCobrowserFollow(conversationId) {
  const map = readCobrowserFollowMap();
  return map[String(conversationId)] === false ? false : true;
}

function writeCobrowserFollow(conversationId, follow) {
  const map = readCobrowserFollowMap();
  const key = String(conversationId);
  if (follow === false) map[key] = false;
  else delete map[key]; // 回到默认值就把条目删掉，别让文件无限长
  try {
    const p = getCobrowserFollowPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(map, null, 2), "utf8");
  } catch (_e) {
    // ignore：落盘失败只影响下次启动的记忆，本次会话内的内存值仍然生效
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

// 内建浏览器开发者工具的停靠形态与尺寸。全局一份（不按对话/标签分）：这是"我习惯把 devtools
// 放哪儿、多宽"的个人偏好，与具体在调哪个页面无关，跟 cobrowserZoom 同理。
const DEVTOOLS_DOCKS = ["right", "left", "bottom", "undock"];
const DEVTOOLS_DOCK_DEFAULT = "right";
const DEVTOOLS_WIDTH_DEFAULT = 380;
const DEVTOOLS_HEIGHT_DEFAULT = 320;

// 开发者工具「增强模式」：开启后启动时打开一个**仅限本机**的 CDP 调试端口，让 devtools 前端
// 走 WebSocket 直连被调试页面（而不是 Electron 的进程内桥）。收益是我们能自己拼 devtools URL、
// 带上 can_dock=true —— 于是 DevTools 自带的 Dock side / Close 按钮、停靠分界线全部回来。
//
// **为什么必须是开关、且默认关**：那个端口意味着本机任何进程都能连上来完全控制这个浏览器
// （读 cookie/localStorage = 所有登录态、执行任意 JS、截屏）。网页那一侧我们已经堵死
// （remote-allow-origins 只放行 devtools://devtools，网页的 Origin 进不来），但同机其它进程
// 这条仍在。所以谁需要谁自己开；且命令行开关没有热切的可能，改了必须重启。
function normalizeDevtoolsEnhanced(v) {
  return v === true;
}

/** 本次进程启动时**真正 append 了调试端口**的那一份（main.js 在 ready 之前写入）。
 *  与 appliedTrustedInsecureOrigins 同理：存了什么与正在生效的是什么可以不一致，
 *  UI 要能如实说"已保存，重启后生效"。 */
let appliedDevtoolsEnhanced = false;
function markDevtoolsEnhancedApplied(v) {
  appliedDevtoolsEnhanced = v === true;
}
function getAppliedDevtoolsEnhanced() {
  return appliedDevtoolsEnhanced;
}

function normalizeDevtoolsDock(v) {
  const s = String(v || "").trim();
  return DEVTOOLS_DOCKS.includes(s) ? s : DEVTOOLS_DOCK_DEFAULT;
}

/** 尺寸只做「是不是个正经数」的规整，真正的夹取在 browserView 按当前视口算（视口宽高会变，
 *  落盘的值不该被某一次的视口尺寸永久钳死）。 */
function normalizeDevtoolsSize(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 120 && n <= 4000 ? Math.round(n) : fallback;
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
        cobrowserTrustedInsecureOrigins: [],
        cobrowserWebApiGrants: [],
        cobrowserDevtoolsDock: DEVTOOLS_DOCK_DEFAULT,
        cobrowserDevtoolsWidth: DEVTOOLS_WIDTH_DEFAULT,
        cobrowserDevtoolsHeight: DEVTOOLS_HEIGHT_DEFAULT,
        cobrowserDevtoolsEnhanced: false,
        cobrowserDeviceSkin: DEVICE_SKIN_DEFAULT,
        cobrowserProxy: COBROWSER_PROXY_DEFAULT,
        cobrowserProxyButton: COBROWSER_PROXY_BUTTON_DEFAULT,
        floatBallEnabled: false,
        floatBallSize: undefined,
        floatBallSizeByStyle: undefined,
        floatBallPosByStyle: undefined,
        floatBallStyle: "orb",
        quickOpenGlobalPrimaryAccelerator: DEFAULT_PRIMARY,
        forceDisableGpuAccel: false,
      };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    return {
      destroyWindowOnClose: typeof data.destroyWindowOnClose === "boolean" ? data.destroyWindowOnClose : true,
      showModelPriceInDropdown: data.showModelPriceInDropdown !== false,
      appIcon: typeof data.appIcon === "string" && data.appIcon.trim() ? data.appIcon.trim() : "tray-icon",
      appearance: normalizeAppearanceMode(data.appearance),
      cobrowserZoom: normalizeCobrowserZoom(data.cobrowserZoom),
      cobrowserTrustedInsecureOrigins: normalizeTrustedInsecureOrigins(data.cobrowserTrustedInsecureOrigins),
      cobrowserWebApiGrants: normalizeWebApiGrants(data.cobrowserWebApiGrants),
      cobrowserDevtoolsDock: normalizeDevtoolsDock(data.cobrowserDevtoolsDock),
      cobrowserDevtoolsWidth: normalizeDevtoolsSize(data.cobrowserDevtoolsWidth, DEVTOOLS_WIDTH_DEFAULT),
      cobrowserDevtoolsHeight: normalizeDevtoolsSize(data.cobrowserDevtoolsHeight, DEVTOOLS_HEIGHT_DEFAULT),
      cobrowserDevtoolsEnhanced: normalizeDevtoolsEnhanced(data.cobrowserDevtoolsEnhanced),
      cobrowserDeviceSkin: normalizeDeviceSkin(data.cobrowserDeviceSkin),
      cobrowserProxy: normalizeCobrowserProxy(data.cobrowserProxy),
      cobrowserProxyButton: data.cobrowserProxyButton === true,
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
      // composer 性能诊断的 GPU A/B 对比开关：true 时 main.js 顶部跳过强制开 GPU 的三条 flag，
      // 改走 app.disableHardwareAcceleration()。必须在 app.whenReady 之前读到，见 main.js。
      forceDisableGpuAccel: data.forceDisableGpuAccel === true,
    };
  } catch (_error) {
    return {
      destroyWindowOnClose: true,
      showModelPriceInDropdown: true,
      appIcon: "tray-icon",
      appearance: "system",
      cobrowserZoom: COBROWSER_ZOOM_DEFAULT,
      cobrowserTrustedInsecureOrigins: [],
      cobrowserWebApiGrants: [],
      cobrowserDevtoolsDock: DEVTOOLS_DOCK_DEFAULT,
      cobrowserDevtoolsWidth: DEVTOOLS_WIDTH_DEFAULT,
      cobrowserDevtoolsHeight: DEVTOOLS_HEIGHT_DEFAULT,
      cobrowserDevtoolsEnhanced: false,
      cobrowserDeviceSkin: DEVICE_SKIN_DEFAULT,
      cobrowserProxy: COBROWSER_PROXY_DEFAULT,
      cobrowserProxyButton: COBROWSER_PROXY_BUTTON_DEFAULT,
      floatBallEnabled: false,
      floatBallSize: undefined,
      floatBallSizeByStyle: undefined,
      floatBallPosByStyle: undefined,
      floatBallStyle: "orb",
      quickOpenGlobalPrimaryAccelerator: DEFAULT_PRIMARY,
      forceDisableGpuAccel: false,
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
  DEVTOOLS_DOCKS,
  DEVTOOLS_DOCK_DEFAULT,
  DEVTOOLS_WIDTH_DEFAULT,
  DEVTOOLS_HEIGHT_DEFAULT,
  normalizeDevtoolsDock,
  normalizeDeviceSkin,
  normalizeCobrowserProxy,
  normalizeDevtoolsSize,
  normalizeDevtoolsEnhanced,
  markDevtoolsEnhancedApplied,
  getAppliedDevtoolsEnhanced,
  normalizeTrustedInsecureOrigin,
  normalizeTrustedInsecureOrigins,
  COBROWSER_WEB_API_SCOPES,
  normalizeWebApiOrigin,
  normalizeWebApiScopes,
  normalizeWebApiGrants,
  webApiGranted,
  markTrustedInsecureOriginsApplied,
  getAppliedTrustedInsecureOrigins,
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
  COBROWSER_FOLLOW_FILENAME,
  getCobrowserFollowPath,
  readCobrowserFollow,
  writeCobrowserFollow,
  LOCAL_SETTINGS_FILENAME,
  getLocalSettingsPath,
  readLocalSettings,
  writeLocalSettings,
  clearLocalSettingsNamespaces,
  readWindowCloseSetting,
  writeWindowCloseSetting,
};
