const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const { DEFAULT_PRIMARY, resolvePrimaryFromSettings } = require("./quickOpenGlobalShortcut");
const {
  ZOOM_MIN: COBROWSER_ZOOM_MIN,
  ZOOM_MAX: COBROWSER_ZOOM_MAX,
  ZOOM_DEFAULT: COBROWSER_ZOOM_DEFAULT,
  normalizeZoom: normalizeCobrowserZoom,
} = require("./cobrowserZoom");
const {
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  normalizeMotionMode,
} = require("./motionPreference");

const SETTINGS_FILENAME = "settings.json";
const OPEN_CONVERSATIONS_FILENAME = "open-conversations.json";
const COMPOSER_DRAFTS_FILENAME = "composer-drafts.json";
const VIEWPORT_STATES_FILENAME = "viewport-states.json";
const LOCAL_SETTINGS_FILENAME = "local-settings.json";
const COBROWSER_FOLLOW_FILENAME = "cobrowser-follow.json";

const APPEARANCE_MODES = ["system", "light", "dark"];
const COBROWSER_MEMORY_SAVER_MODES = ["off", "test", "aggressive", "medium", "conservative"];
// Static/proven-restorable pages use the balanced Chrome-derived timeout by
// default. Dynamic pages still require a separate exact-origin trust decision.
const COBROWSER_MEMORY_SAVER_DEFAULT = "medium";

function normalizeAppearanceMode(value) {
  const v = typeof value === "string" ? value.trim().toLowerCase() : "";
  return APPEARANCE_MODES.includes(v) ? v : "system";
}

function normalizeCobrowserMemorySaverMode(value) {
  const mode = String(value == null ? "" : value).trim().toLowerCase();
  return COBROWSER_MEMORY_SAVER_MODES.includes(mode) ? mode : COBROWSER_MEMORY_SAVER_DEFAULT;
}

function resolveCobrowserMemorySaverPreference(data) {
  const source = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const explicit = source.cobrowserMemorySaverExplicit === true;
  return {
    // The explicit marker is the only reliable evidence of a user choice.
    // Older unmarked values may have been written as an implementation default
    // or by an unrelated settings write, so they migrate to today's default.
    mode: explicit
      ? normalizeCobrowserMemorySaverMode(source.cobrowserMemorySaverMode)
      : COBROWSER_MEMORY_SAVER_DEFAULT,
    explicit,
  };
}

// Dynamic-page reclamation is a separate, higher-risk opt-in. Trust is exact
// origin only: no wildcards, inherited subdomains, paths, credentials or
// non-web schemes. A redirect therefore has to match its own saved origin.
function normalizeMemorySaverTrustedOrigin(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw || raw.includes("*")) return "";
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return "";
    return url.origin;
  } catch (_error) {
    return "";
  }
}

function normalizeMemorySaverTrustedOrigins(value) {
  const result = [];
  for (const item of Array.isArray(value) ? value : []) {
    const origin = normalizeMemorySaverTrustedOrigin(item);
    if (origin && !result.includes(origin)) result.push(origin);
  }
  return result;
}

// 内建浏览器（Cobrowser）网页显示比例（webContents.setZoomFactor）。全局一份：cobrowser 窗口
// 跨对话共享同一持久化分区，每对话/每窗口存会互相冲突。缺省 1.0（100%）。
// 档位、上下限与归一化统一由 cobrowserZoom 提供，和两个渲染端菜单共用。

/** 设备模拟的外壳皮肤（none | squarescreen | iphone）。真源表在 browserView 的 DEVICE_SKINS，
 *  这里只管落盘时别写进脏值。 */
const DEVICE_SKIN_DEFAULT = "iphone";
function normalizeDeviceSkin(value) {
  const v = String(value == null ? "" : value).trim();
  return v === "none" || v === "squarescreen" || v === "iphone" ? v : DEVICE_SKIN_DEFAULT;
}

/** 内建浏览器的运行态偏好（仅运行模式 direct|proxy|auto 与手动代理选中的来源 ID）。
 *  所有代理来源与分流规则均来自账号在线方案，本机不存旧版代理地址、凭据或规则表。 */
function normalizeCobrowserProxy(value) {
  const src = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const mode = typeof src.mode === "string" && src.mode.trim() ? src.mode.trim() : "direct";
  const manualSourceId = typeof src.manualSourceId === "string" ? src.manualSourceId.trim().slice(0, 64) : "";
  return { mode, manualSourceId };
}
const COBROWSER_PROXY_DEFAULT = { mode: "direct", manualSourceId: "" };
/** 地址栏功能区里那颗代理按钮显不显示。**默认关**：没配过代理的人不该平白多一颗按钮；
 *  开关本身在「浏览器设置 → 代理」页顶部，配代理的人一眼就能看到。 */
const COBROWSER_PROXY_BUTTON_DEFAULT = false;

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

// ── 内建浏览器：网页调用外壳 API 的永久授权 ───────────────────────────────
// “允许当前全部操作”保存当时显式 scope 数组，不包含未来 API。
// 旧记录及旧客户端的 * 固定解释为 ["showDocument"]，保留已有打开文件权限。
// 形状：[{ origin, scopes: ["showDocument"], at: <ms>, grantSchemaVersion: 2 }]。
// 按 origin 隔离、同 origin 合并；读取兼容旧版，写入使用版本 2，可在安全设置撤销。
const {
  COBROWSER_WEB_API_SCOPES,
  WEB_API_GRANT_SCHEMA_VERSION,
  normalizeWebApiOrigin,
  normalizeWebApiScopes,
  normalizeWebApiGrants,
  webApiGranted,
} = require("./cobrowserWebApiGrants");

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

function readComposerDraftsStrict() {
  try {
    const p = getComposerDraftsPath();
    if (!fs.existsSync(p)) return { ok: true, data: {} };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, reason: "io-error", error: "invalid-composer-drafts-root" };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, reason: "io-error", error: String(e?.message || e || "io-error") };
  }
}

function readComposerDrafts() {
  const res = readComposerDraftsStrict();
  return res.ok ? res.data : {};
}

function readComposerDraftMeta(conversationId) {
  const readRes = readComposerDraftsStrict();
  if (!readRes.ok) {
    return { ok: false, reason: readRes.reason || "io-error", error: readRes.error, draft: null, updatedAt: 0 };
  }
  const drafts = readRes.data;
  const key = String(conversationId);
  const entry = drafts[key];
  // v1: { cid: "plain text" }; v2: { cid: { updatedAt, draft|null } }.
  if (typeof entry === "string") {
    return { ok: true, draft: entry, updatedAt: 0 };
  }
  if (entry && typeof entry === "object" && Object.prototype.hasOwnProperty.call(entry, "draft")) {
    return {
      ok: true,
      draft: entry.draft,
      updatedAt: Number.isFinite(Number(entry.updatedAt)) ? Number(entry.updatedAt) : 0,
    };
  }
  return { ok: true, draft: null, updatedAt: 0 };
}

function readComposerDraft(conversationId) {
  return readComposerDraftMeta(conversationId).draft;
}

function writeComposerDraftDetailed(conversationId, draft, updatedAt = Date.now()) {
  try {
    const readRes = readComposerDraftsStrict();
    if (!readRes.ok) {
      return { ok: false, reason: readRes.reason || "io-error", error: readRes.error };
    }
    const drafts = readRes.data;
    const key = String(conversationId);
    if (!key || key === "undefined" || key === "null") {
      return { ok: false, reason: "invalid-key", currentStamp: 0 };
    }
    const stamp = Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : Date.now();
    const current = drafts[key];
    const currentStamp = current && typeof current === "object" ? Number(current.updatedAt) || 0 : 0;
    // A delayed debounce/write from before send-clear must never resurrect the draft.
    if (stamp < currentStamp) {
      return { ok: false, reason: "stale-timestamp", currentStamp };
    }
    drafts[key] = { updatedAt: stamp, draft: draft == null ? null : draft };
    const p = getComposerDraftsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(drafts, null, 2), "utf8");
    fs.renameSync(tmp, p);
    return { ok: true, updatedAt: stamp };
  } catch (e) {
    return { ok: false, reason: "io-error", error: String(e?.message || e || "io-error") };
  }
}

function normalizeMainConflictBackupEntry(rawEntry, { conversationId = "", accountScope = "" } = {}) {
  if (!rawEntry || typeof rawEntry !== "object") return null;
  const val = Object.prototype.hasOwnProperty.call(rawEntry, "value") ? rawEntry.value : rawEntry;
  if (val == null) return null;
  let snapshotKey = "";
  try {
    snapshotKey =
      typeof rawEntry.snapshotKey === "string" && rawEntry.snapshotKey
        ? rawEntry.snapshotKey
        : JSON.stringify(val);
  } catch (_e) {
    return null;
  }
  if (!snapshotKey || snapshotKey === "null") return null;
  const stamp = Number(rawEntry.updatedAt) || 0;
  return {
    id: typeof rawEntry.id === "string" && rawEntry.id ? rawEntry.id : `bk-${stamp || Date.now()}-${snapshotKey.length}`,
    conversationId: String(conversationId || rawEntry.conversationId || "").trim(),
    accountScope: String(accountScope || rawEntry.accountScope || "").trim(),
    value: val,
    updatedAt: stamp,
    sourceLabel: String(rawEntry.sourceLabel || "另一视图"),
    preview: String(rawEntry.preview || ""),
    snapshotKey,
  };
}

function inspectMainConflictBackupEntriesStrict(raw, { conversationId = "", accountScope = "" } = {}) {
  if (raw == null) return { ok: true, entries: [] };
  if (typeof raw !== "object") return { ok: false, reason: "scope-mismatch", entries: [] };
  const scope = String(accountScope || "").trim();
  if (!scope) return { ok: false, reason: "invalid-scope", entries: [] };
  if (raw.conflictBackups === true && Array.isArray(raw.entries)) {
    const rawScope = String(raw.accountScope || "").trim();
    if (!rawScope || rawScope !== scope) {
      return { ok: false, reason: "scope-mismatch", entries: [] };
    }
    const out = [];
    for (const item of raw.entries) {
      if (!item || typeof item !== "object") continue;
      const itemScope = String(item.accountScope || "").trim();
      if (itemScope && itemScope !== scope) {
        return { ok: false, reason: "scope-mismatch", entries: [] };
      }
      const norm = normalizeMainConflictBackupEntry(item, { conversationId, accountScope: scope });
      if (norm) out.push(norm);
    }
    return { ok: true, entries: out };
  }
  const rawScope = String(raw.accountScope || "").trim();
  if (!rawScope || rawScope !== scope) {
    return { ok: false, reason: "scope-mismatch", entries: [] };
  }
  const single = normalizeMainConflictBackupEntry(raw, { conversationId, accountScope: scope });
  return { ok: true, entries: single ? [single] : [] };
}

function mergeMainConflictBackupEntries(existingList, incomingList) {
  const byKey = new Map();
  for (const item of [...(Array.isArray(existingList) ? existingList : []), ...(Array.isArray(incomingList) ? incomingList : [])]) {
    if (!item || typeof item.snapshotKey !== "string" || !item.snapshotKey || item.snapshotKey === "null") continue;
    const prev = byKey.get(item.snapshotKey);
    if (!prev || (Number(item.updatedAt) || 0) >= (Number(prev.updatedAt) || 0)) {
      byKey.set(item.snapshotKey, item);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
}

/**
 * Atomic single-threaded main-process read-modify-write for account-scoped conflict backup lists (B3 + R1 + R2).
 * - Strictly binds `diskKey === "__conflict_backup__:" + accountScope + ":" + conversationId` and fails closed
 *   if on-disk data belongs to a different/unknown scope (R2).
 * - Supports optional `upsertItems` during partial `remove` so previously unpersisted drafts from a prior I/O
 *   error are atomically persisted in the same transaction rather than lost when disk recovers (R1).
 * - Prevents concurrent renderer windows from overwriting each other's stashes or partial removals,
 *   fails closed on any disk read/parse error without wiping existing data, and never truncates entries.
 */
function mutateComposerDraftConflictBackups(payload = {}) {
  try {
    const diskKey = String(payload?.diskKey || "").trim();
    const cid = String(payload?.conversationId || "").trim();
    const scope = String(payload?.accountScope || "").trim();
    const op = String(payload?.op || "").trim();
    if (!diskKey || diskKey === "undefined" || diskKey === "null") {
      return { ok: false, reason: "invalid-key" };
    }
    if (!cid || cid === "undefined" || cid === "null") {
      return { ok: false, reason: "invalid-conversation-id" };
    }
    if (!scope) {
      return { ok: false, reason: "invalid-scope" };
    }
    const expectedDiskKey = `__conflict_backup__:${scope}:${cid}`;
    if (diskKey !== expectedDiskKey) {
      return { ok: false, reason: "key-scope-mismatch" };
    }
    if (op !== "stash" && op !== "remove") {
      return { ok: false, reason: "invalid-op" };
    }
    const readRes = readComposerDraftsStrict();
    if (!readRes.ok) {
      return { ok: false, reason: readRes.reason || "io-error", error: readRes.error };
    }
    const drafts = readRes.data;
    const current = drafts[diskKey];
    const currentStamp = current && typeof current === "object" ? Number(current.updatedAt) || 0 : 0;
    const currentDraft = current && typeof current === "object" && Object.prototype.hasOwnProperty.call(current, "draft")
      ? current.draft
      : null;
    const existingCheck = inspectMainConflictBackupEntriesStrict(currentDraft, { conversationId: cid, accountScope: scope });
    if (!existingCheck.ok) {
      return { ok: false, reason: existingCheck.reason || "scope-mismatch" };
    }
    const existing = existingCheck.entries;

    let nextEntries;
    if (op === "stash") {
      const incoming = [];
      for (const rawItem of Array.isArray(payload?.items) ? payload.items : []) {
        const norm = normalizeMainConflictBackupEntry(rawItem, { conversationId: cid, accountScope: scope });
        if (norm) incoming.push(norm);
      }
      nextEntries = mergeMainConflictBackupEntries(existing, incoming);
    } else {
      const removeAll = payload?.snapshotKeys == null;
      if (removeAll) {
        nextEntries = [];
      } else {
        const keySet = new Set((Array.isArray(payload.snapshotKeys) ? payload.snapshotKeys : []).filter(Boolean));
        const upserts = [];
        for (const rawItem of Array.isArray(payload?.upsertItems) ? payload.upsertItems : []) {
          const norm = normalizeMainConflictBackupEntry(rawItem, { conversationId: cid, accountScope: scope });
          if (norm && !keySet.has(norm.snapshotKey)) upserts.push(norm);
        }
        const mergedBeforeFilter = upserts.length > 0 ? mergeMainConflictBackupEntries(existing, upserts) : existing;
        nextEntries = mergedBeforeFilter.filter((item) => !keySet.has(item.snapshotKey));
      }
    }

    const reqStamp = Number.isFinite(Number(payload?.updatedAt)) ? Number(payload.updatedAt) : 0;
    const stamp = Math.max(currentStamp + 1, Date.now(), reqStamp);
    const nextDraft =
      nextEntries.length > 0
        ? { version: 2, conflictBackups: true, accountScope: scope, entries: nextEntries }
        : null;
    drafts[diskKey] = { updatedAt: stamp, draft: nextDraft };
    const p = getComposerDraftsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(drafts, null, 2), "utf8");
    fs.renameSync(tmp, p);
    return { ok: true, updatedAt: stamp, entries: nextEntries };
  } catch (e) {
    return { ok: false, reason: "io-error", error: String(e?.message || e || "io-error") };
  }
}

function writeComposerDraft(conversationId, draft, updatedAt = Date.now()) {
  return writeComposerDraftDetailed(conversationId, draft, updatedAt).ok;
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
        motionPreference: MOTION_MODE_DEFAULT,
        cobrowserZoom: COBROWSER_ZOOM_DEFAULT,
        cobrowserTrustedInsecureOrigins: [],
        cobrowserWebApiGrants: [],
        cobrowserDevtoolsDock: DEVTOOLS_DOCK_DEFAULT,
        cobrowserDevtoolsWidth: DEVTOOLS_WIDTH_DEFAULT,
        cobrowserDevtoolsHeight: DEVTOOLS_HEIGHT_DEFAULT,
        cobrowserMemorySaverMode: COBROWSER_MEMORY_SAVER_DEFAULT,
        cobrowserMemorySaverExplicit: false,
        cobrowserMemorySaverTrustedOrigins: [],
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
        computerUseEnabled: false,
      };
    const raw = fs.readFileSync(p, "utf8");
    const data = JSON.parse(raw);
    // v0.5.6 removed the remote-debugging based "enhanced" mode.  Remove the
    // retired preference in place while preserving unknown/newer settings.
    if (Object.prototype.hasOwnProperty.call(data, "cobrowserDevtoolsEnhanced")) {
      delete data.cobrowserDevtoolsEnhanced;
      try { fs.writeFileSync(p, JSON.stringify(data, null, 2), "utf8"); } catch (_e) {}
    }
    const memorySaver = resolveCobrowserMemorySaverPreference(data);
    return {
      destroyWindowOnClose: typeof data.destroyWindowOnClose === "boolean" ? data.destroyWindowOnClose : true,
      showModelPriceInDropdown: data.showModelPriceInDropdown !== false,
      appIcon: typeof data.appIcon === "string" && data.appIcon.trim() ? data.appIcon.trim() : "tray-icon",
      keymap: data.keymap && typeof data.keymap === "object" && !Array.isArray(data.keymap) ? data.keymap : {},
      appearance: normalizeAppearanceMode(data.appearance),
      motionPreference: normalizeMotionMode(data.motionPreference),
      cobrowserZoom: normalizeCobrowserZoom(data.cobrowserZoom),
      cobrowserTrustedInsecureOrigins: normalizeTrustedInsecureOrigins(data.cobrowserTrustedInsecureOrigins),
      cobrowserWebApiGrants: normalizeWebApiGrants(data.cobrowserWebApiGrants),
      cobrowserDevtoolsDock: normalizeDevtoolsDock(data.cobrowserDevtoolsDock),
      cobrowserDevtoolsWidth: normalizeDevtoolsSize(data.cobrowserDevtoolsWidth, DEVTOOLS_WIDTH_DEFAULT),
      cobrowserDevtoolsHeight: normalizeDevtoolsSize(data.cobrowserDevtoolsHeight, DEVTOOLS_HEIGHT_DEFAULT),
      cobrowserMemorySaverMode: memorySaver.mode,
      cobrowserMemorySaverExplicit: memorySaver.explicit,
      cobrowserMemorySaverTrustedOrigins: normalizeMemorySaverTrustedOrigins(data.cobrowserMemorySaverTrustedOrigins),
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
      computerUseEnabled: data.computerUseEnabled === true,
    };
  } catch (_error) {
    return {
      destroyWindowOnClose: true,
      showModelPriceInDropdown: true,
      appIcon: "tray-icon",
      appearance: "system",
      motionPreference: MOTION_MODE_DEFAULT,
      cobrowserZoom: COBROWSER_ZOOM_DEFAULT,
      cobrowserTrustedInsecureOrigins: [],
      cobrowserWebApiGrants: [],
      cobrowserDevtoolsDock: DEVTOOLS_DOCK_DEFAULT,
      cobrowserDevtoolsWidth: DEVTOOLS_WIDTH_DEFAULT,
      cobrowserDevtoolsHeight: DEVTOOLS_HEIGHT_DEFAULT,
      cobrowserMemorySaverMode: COBROWSER_MEMORY_SAVER_DEFAULT,
      cobrowserMemorySaverExplicit: false,
      cobrowserMemorySaverTrustedOrigins: [],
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
      computerUseEnabled: false,
    };
  }
}

function readRawSettingsObjectStrict(filePath) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return {};
    throw err;
  }
  if (!stat.isFile()) {
    const err = new Error(`settings path is not a regular file: ${filePath}`);
    err.code = "EISDIR";
    throw err;
  }
  // Enforce write-permission check explicitly before atomic temp-file rename (POSIX rename only
  // checks parent directory permissions and would otherwise overwrite a 0o444 read-only file).
  fs.accessSync(filePath, fs.constants.W_OK);
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const parseErr = new Error(`settings.json JSON 已损坏，拒绝覆盖写入：${err.message}`);
    parseErr.code = "ECORRUPT";
    throw parseErr;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const shapeErr = new Error("settings.json 根节点不是对象，拒绝覆盖写入");
    shapeErr.code = "ECORRUPT";
    throw shapeErr;
  }
  return parsed;
}

function writeWindowCloseSettingStrict(value) {
  const p = getSettingsPath();
  const dir = path.dirname(p);
  const existingRaw = readRawSettingsObjectStrict(p);
  const data = { ...existingRaw, ...(value && typeof value === "object" ? value : {}) };
  if (Object.prototype.hasOwnProperty.call(data, "motionPreference")) {
    data.motionPreference = normalizeMotionMode(data.motionPreference);
  }
  if (Object.prototype.hasOwnProperty.call(data, "cobrowserWebApiGrants")) {
    data.cobrowserWebApiGrants = normalizeWebApiGrants(data.cobrowserWebApiGrants);
  }
  if (Object.prototype.hasOwnProperty.call(data, "cobrowserMemorySaverTrustedOrigins")) {
    data.cobrowserMemorySaverTrustedOrigins = normalizeMemorySaverTrustedOrigins(data.cobrowserMemorySaverTrustedOrigins);
  }
  const serialized = JSON.stringify(data, null, 2);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(p)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}`,
  );
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    try {
      fs.fsyncSync(fd);
    } catch (_e) {
      // Some virtual filesystems do not support fsync; atomic rename still protects against partial writes.
    }
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, p);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_e) {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_e) {}
    throw err;
  }
  return data;
}

function writeWindowCloseSetting(value) {
  try {
    const p = getSettingsPath();
    const data = { ...readWindowCloseSetting(), ...value };
    data.motionPreference = normalizeMotionMode(data.motionPreference);
    data.cobrowserWebApiGrants = normalizeWebApiGrants(data.cobrowserWebApiGrants);
    data.cobrowserMemorySaverTrustedOrigins = normalizeMemorySaverTrustedOrigins(data.cobrowserMemorySaverTrustedOrigins);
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
  MOTION_MODES,
  MOTION_MODE_DEFAULT,
  normalizeMotionMode,
  COBROWSER_MEMORY_SAVER_MODES,
  COBROWSER_MEMORY_SAVER_DEFAULT,
  normalizeCobrowserMemorySaverMode,
  resolveCobrowserMemorySaverPreference,
  normalizeMemorySaverTrustedOrigin,
  normalizeMemorySaverTrustedOrigins,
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
  normalizeTrustedInsecureOrigin,
  normalizeTrustedInsecureOrigins,
  COBROWSER_WEB_API_SCOPES,
  WEB_API_GRANT_SCHEMA_VERSION,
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
  readComposerDraftMeta,
  writeComposerDraft,
  writeComposerDraftDetailed,
  mutateComposerDraftConflictBackups,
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
  writeWindowCloseSettingStrict,
};
