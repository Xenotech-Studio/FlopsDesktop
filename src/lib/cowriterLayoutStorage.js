/** Desktop：每会话 CoWriter 布局持久化（与 Web 结构兼容） */

import {
  COWRITER_PANE_MAX_WIDTH_CAP_PX,
  normalizeCowriterChromeTextPreset,
} from "../utils/cowriterEditorChromePreset.js";
import { lsGet, lsSet, lsGetJSON, lsSetJSON, LS_KEYS } from "./localSettings.js";

/** 主进程 macOS 菜单「清除界面布局缓存」删除的键须与此一致，见 `main/uiLayoutCacheKeys.js` */
export const CHAT_LAYOUT_STORAGE_KEY = "flops-desktop-conversation-layout-v1";

/** CoWriter 文档区分栏宽度（px），Web/Desktop 共用键名；与 FlopsWeb Chat.jsx 一致 */
export const COWRITER_DOC_PANE_WIDTH_STORAGE_KEY = "flopsCowriterDocPaneWidth";

export function readCowriterDocPaneWidthFromStorage() {
  try {
    const raw = lsGet(LS_KEYS.cowriterDocPaneWidth, null);
    if (raw == null || raw === "") return null;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n) || n < 280 || n > 4000) return null;
    return n;
  } catch {
    return null;
  }
}

export function persistCowriterDocPaneWidthPx(w) {
  try {
    const x = Math.round(Number(w));
    if (!Number.isFinite(x)) return;
    lsSet(LS_KEYS.cowriterDocPaneWidth, x);
  } catch {
    /* ignore */
  }
}

/**
 * flowbase 文档区分栏宽度独立持久化：与普通文档宽度分开，切换文档类型时各自记忆，
 * 且 flowbase 默认铺到宽版上限（避免多维表格被文档的窄宽度压局促），同时仍可拖拽调整。
 */
export const COWRITER_FLOWBASE_PANE_WIDTH_STORAGE_KEY = "flopsCowriterFlowbasePaneWidthPx";

export function readCowriterFlowbasePaneWidthFromStorage() {
  try {
    const raw = lsGet(LS_KEYS.cowriterFlowbasePaneWidth, null);
    if (raw == null || raw === "") return null;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n) || n < 280 || n > 4000) return null;
    return n;
  } catch {
    return null;
  }
}

export function persistCowriterFlowbasePaneWidthPx(w) {
  try {
    const x = Math.round(Number(w));
    if (!Number.isFinite(x)) return;
    lsSet(LS_KEYS.cowriterFlowbasePaneWidth, x);
  } catch {
    /* ignore */
  }
}

/**
 * extra wide 桶（内建浏览器 cobrowser 独占）的分栏宽度独立持久化：与 flowbase 宽版分开记忆，
 * 在浏览器里拖宽不会把项目 / Base 文档也一起拖宽，反之亦然。默认比宽版再宽一档（见
 * defaultCowriterXwidePaneWidthPx）。Desktop 独有：Web 没有 cobrowser，无需对齐。
 */
export const COWRITER_XWIDE_PANE_WIDTH_STORAGE_KEY = "flopsCowriterXwidePaneWidthPx";

export function readCowriterXwidePaneWidthFromStorage() {
  try {
    const raw = lsGet(LS_KEYS.cowriterXwidePaneWidth, null);
    if (raw == null || raw === "") return null;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n) || n < 280 || n > 4000) return null;
    return n;
  } catch {
    return null;
  }
}

export function persistCowriterXwidePaneWidthPx(w) {
  try {
    const x = Math.round(Number(w));
    if (!Number.isFinite(x)) return;
    lsSet(LS_KEYS.cowriterXwidePaneWidth, x);
  } catch {
    /* ignore */
  }
}

/** 与 FlopsWeb `cowriterPaneMetrics.js` 同 key */
export const COWRITER_CHAT_CONTENT_MAX_WIDTH_STORAGE_KEY = "flopsCowriterChatContentMaxWidthPx";
export const COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX = 450;
export const COWRITER_CHAT_CONTENT_MIN_PX = 360;
export const COWRITER_CHAT_CONTENT_HARD_MAX_PX = 1200;
/** 须与 cowriter-desktop.css `.chat-body--cowriter` 下 `--chat-cowriter-inline-pad` 一致 */
export const COWRITER_DESKTOP_CHAT_INLINE_PAD_PX = 10;
/** 须与 app.css `.chat-area` `--chat-area-scrollbar-gutter` / cowriter-desktop.css `--chat-main-scrollbar-gutter` 一致 */
export const COWRITER_DESKTOP_CHAT_SCROLLBAR_GUTTER_PX = 9;

export function readCowriterChatContentMaxWidthFromStorage() {
  try {
    const raw = lsGet(LS_KEYS.cowriterChatContentMaxWidth, null);
    if (raw == null || raw === "") return null;
    const n = parseInt(String(raw).trim(), 10);
    if (!Number.isFinite(n)) return null;
    return n;
  } catch {
    return null;
  }
}

export function persistCowriterChatContentMaxWidthPx(w) {
  try {
    const x = Math.round(Number(w));
    if (!Number.isFinite(x)) return;
    lsSet(LS_KEYS.cowriterChatContentMaxWidth, x);
  } catch {
    /* ignore */
  }
}

export function clampCowriterChatContentMaxWidthPx(
  userPx,
  mainInnerWidthPx,
  inlinePadPx = COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
  scrollbarGutterPx = 0,
) {
  const min = COWRITER_CHAT_CONTENT_MIN_PX;
  const gutter = Math.max(0, Number(scrollbarGutterPx) || 0);
  const maxByMain =
    mainInnerWidthPx > 0
      ? Math.max(0, Math.floor(mainInnerWidthPx - 2 * inlinePadPx - gutter))
      : COWRITER_CHAT_CONTENT_HARD_MAX_PX;
  const max = Math.min(COWRITER_CHAT_CONTENT_HARD_MAX_PX, maxByMain);
  const x = Math.round(Number(userPx));
  if (max < min) return max;
  if (!Number.isFinite(x)) return Math.min(max, COWRITER_CHAT_CONTENT_MAX_DEFAULT_PX);
  return Math.max(min, Math.min(max, x));
}

/** 与 FlopsWeb `cowriterPaneMetrics.maxCowriterChatContentWidthForMainPx` 语义一致 */
export function maxCowriterChatContentWidthForMainPx(
  mainInnerWidthPx,
  inlinePadPx = COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
  scrollbarGutterPx = 0,
) {
  if (mainInnerWidthPx <= 0) return 0;
  const gutter = Math.max(0, Number(scrollbarGutterPx) || 0);
  const maxByMain = Math.max(0, Math.floor(mainInnerWidthPx - 2 * inlinePadPx - gutter));
  return Math.min(COWRITER_CHAT_CONTENT_HARD_MAX_PX, maxByMain);
}

export function cowriterChatMainOuterWidthPx(
  contentMaxPx,
  inlinePadPx = COWRITER_DESKTOP_CHAT_INLINE_PAD_PX,
  scrollbarGutterPx = 0,
) {
  const gutter = Math.max(0, Math.round(Number(scrollbarGutterPx) || 0));
  return Math.round(Number(contentMaxPx)) + 2 * inlinePadPx + gutter;
}

/** 与 cowriter-desktop.css 中 `.chat-body--cowriter .chat-body-main` 期望的最小宽度一致 */
export const CHAT_COWRITER_MIN_WIDTH_PX = 360;

/**
 * 与 cowriter-desktop.css 中 `.cowriter-doc-pane-shell` 左右 margin 之和一致
 * （--chat-doc-composer-inline + --chat-doc-cowriter-split-gap）
 */
export const COWRITER_DOC_SHELL_MARGIN_H_PX = 28;

export function readChatLayoutMap() {
  try {
    const parsed = lsGetJSON(LS_KEYS.conversationLayoutMap, {});
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function persistChatLayoutEntry(conversationId, entry) {
  const cid = String(conversationId || "").trim();
  if (!cid) return;
  const map = readChatLayoutMap();
  map[cid] = entry;
  try {
    lsSetJSON(LS_KEYS.conversationLayoutMap, map);
  } catch {
    /* ignore */
  }
}

/** 从 localStorage 条目解析 Cowriter 多文档（兼容仅 cowriterDocId 的旧数据） */
export function normalizeCowriterLayoutFromSaved(saved) {
  if (!saved || saved.layoutMode !== "cowriter") return null;
  if (Array.isArray(saved.cowriterDocIds) && saved.cowriterDocIds.length > 0) {
    const ids = [
      ...new Set(saved.cowriterDocIds.map((x) => String(x || "").trim()).filter(Boolean)),
    ];
    if (!ids.length) return null;
    let active = String(saved.cowriterActiveDocId || saved.cowriterDocId || ids[0] || "").trim();
    if (!ids.includes(active)) active = ids[0];
    return { ids, active };
  }
  const one = String(saved.cowriterDocId || "").trim();
  return one ? { ids: [one], active: one } : null;
}

/**
 * 左侧文档区默认宽度（与 FlopsWeb cowriterPaneMetrics 一致）
 * @param {string} [chromeTextPreset]
 */
export function defaultCowriterPaneWidthPx(chromeTextPreset = "default") {
  const p = normalizeCowriterChromeTextPreset(chromeTextPreset);
  if (typeof window === "undefined") {
    if (p === "small") return 530;
    if (p === "compact") return 530;
    return 530;
  }
  const cap = maxCowriterPaneWidthPx(p);
  if (p === "default") {
    return Math.min(530, cap);
  }
  return Math.min(530, cap);
}

/** 宽版面（flowbase 多维表格、论文双语阅读等宽内容类型）的 pane 宽度上限（与 FlopsWeb 一致） */
export const FLOWBASE_PANE_MAX_WIDTH_CAP_PX = 1400;

/** 宽版（flowbase）与 extra wide（xwide）在 JS 侧都不设固定上限：天花板只由行宽兜底
 *  （maxCowriterPaneWidthForRow：行宽 − 文档壳边距 − 聊天列最小宽 360）决定。
 *  两档的区别在默认宽度与各自独立的记忆，不在 cap。 */
export const PANE_WIDTH_UNCAPPED_PX = 99999;

/**
 * @param {string} [chromeTextPreset]
 * @param {string} [docKind] 'document' | 'paper' | 'flowbase' | 'xwide' | '' — 宽内容类型用更大的上限
 */
export function maxCowriterPaneWidthPx(chromeTextPreset = "default", docKind = "") {
  const p = normalizeCowriterChromeTextPreset(chromeTextPreset);
  // flowbase / xwide 不限宽度，填满可用空间（论文双语阅读并入宽版路径时也折算为 flowbase）
  if (docKind === "flowbase" || docKind === "xwide") return PANE_WIDTH_UNCAPPED_PX;
  const cap = COWRITER_PANE_MAX_WIDTH_CAP_PX[p] ?? COWRITER_PANE_MAX_WIDTH_CAP_PX.default;
  if (typeof window === "undefined") return cap;
  return Math.min(cap, Math.floor(window.innerWidth * 0.72));
}

/**
 * @param {number} rowInnerWidthPx `.chat-body` 行内容宽度
 * @param {string} [chromeTextPreset]
 * @param {string} [docKind]
 */
export function maxCowriterPaneWidthForRow(rowInnerWidthPx, chromeTextPreset = "default", docKind = "") {
  const row = Math.floor(Number(rowInnerWidthPx));
  if (!Number.isFinite(row) || row <= 0) return maxCowriterPaneWidthPx(chromeTextPreset, docKind);
  const byChat = row - COWRITER_DOC_SHELL_MARGIN_H_PX - CHAT_COWRITER_MIN_WIDTH_PX;
  const maxByRow = Math.max(0, byChat);
  return Math.min(maxCowriterPaneWidthPx(chromeTextPreset, docKind), maxByRow);
}

/**
 * 用户保存的文档宽度与当前行宽下的「有效」展示宽度（不修改用户保存值）。
 * @param {number} userW
 * @param {number} rowInnerWidthPx
 * @param {string} [chromeTextPreset]
 * @param {string} [docKind]
 */
export function effectiveCowriterPaneWidthPx(userW, rowInnerWidthPx, chromeTextPreset = "default", docKind = "") {
  const maxAllowed = maxCowriterPaneWidthForRow(rowInnerWidthPx, chromeTextPreset, docKind);
  // flowbase 与普通文档一样复用各自持久化的拖拽宽度（flowbase 走独立的宽 cap），
  // 只用 min 钳到行宽兜底；不再钉死为 maxAllowed，从而让分隔条对 flowbase 也可拖拽。
  const u = Math.round(Number(userW));
  if (!Number.isFinite(u)) return maxAllowed;
  return Math.min(u, maxAllowed);
}

/**
 * 窗口行宽变化时更新普通 Cowriter 的「用户宽度 state」。已固定的偏好原样保留，窗口约束只交给
 * effectiveCowriterPaneWidthPx；未固定时继续按产品既有默认公式响应窗口宽度。
 */
export function cowriterPanePreferenceForRowPx(
  userW,
  pinned,
  rowInnerWidthPx,
  chromeTextPreset = "default",
) {
  if (pinned) return userW;
  return clampCowriterPaneWidthPx(
    defaultCowriterPaneWidthPx(chromeTextPreset),
    rowInnerWidthPx,
    chromeTextPreset,
  );
}

/**
 * flowbase / coplanner 宽区默认宽度占窗口宽的比例。
 * 之前默认铺到本类型上限（99999 → 有效值被行宽钳成 row-388，几乎占满整行，偏宽）；
 * 改为按窗口宽度取一个更收敛的比例默认，整体收窄一档。仍可手动拖更宽（flowbase 拖拽 cap 不限）。
 */
export const FLOWBASE_PANE_DEFAULT_WIDTH_RATIO = 0.55;

/** 宽版默认宽度给右侧（聊天列 + 边距）留的余量；extra wide 留得更少 → 分栏默认更宽。 */
export const FLOWBASE_PANE_DEFAULT_RESERVE_PX = 500;
/** 420 = 聊天列约 392px（> 最小 360）+ 文档壳边距 28：浏览器默认尽量宽，但聊天列不贴着下限。 */
export const XWIDE_PANE_DEFAULT_RESERVE_PX = 420;

/**
 * flowbase 文档区默认宽度：按窗口宽度的固定比例给一个收敛默认（受本类型上限兜底），可再拖宽/拖窄。
 * @param {string} [chromeTextPreset]
 */
export function defaultCowriterFlowbasePaneWidthPx(chromeTextPreset = "default") {
  const p = normalizeCowriterChromeTextPreset(chromeTextPreset);
  const cap = maxCowriterPaneWidthPx(p, "flowbase");
  if (typeof window === "undefined") return cap;
  return Math.min(cap, window.innerWidth - FLOWBASE_PANE_DEFAULT_RESERVE_PX);
}

/**
 * extra wide（cobrowser）默认宽度：与宽版同一套公式，只是给聊天列留的余量更小（420 vs 500），
 * 首次进入浏览器就比项目 / Base 文档宽一档；之后仍由行宽兜底钳制、可拖拽。
 * @param {string} [chromeTextPreset]
 */
export function defaultCowriterXwidePaneWidthPx(chromeTextPreset = "default") {
  const p = normalizeCowriterChromeTextPreset(chromeTextPreset);
  const cap = maxCowriterPaneWidthPx(p, "xwide");
  if (typeof window === "undefined") return cap;
  return Math.min(cap, window.innerWidth - XWIDE_PANE_DEFAULT_RESERVE_PX);
}

/**
 * 拖拽或初始化时钳制「用户设定」的文档宽度。
 * @param {number} w
 * @param {number} [rowInnerWidthPx] 若缺省或无效，仅按全局 min/max（与旧行为一致）
 * @param {string} [chromeTextPreset]
 * @param {string} [docKind]
 */
export function clampCowriterPaneWidthPx(w, rowInnerWidthPx, chromeTextPreset = "default", docKind = "") {
  if (rowInnerWidthPx == null || !Number.isFinite(Number(rowInnerWidthPx)) || Number(rowInnerWidthPx) <= 0) {
    const min = 320;
    const max = maxCowriterPaneWidthPx(chromeTextPreset, docKind);
    return Math.max(min, Math.min(max, Math.round(Number(w))));
  }
  const maxAllowed = maxCowriterPaneWidthForRow(rowInnerWidthPx, chromeTextPreset, docKind);
  const minAllowed = Math.min(320, maxAllowed);
  const x = Math.round(Number(w));
  if (!Number.isFinite(x)) return minAllowed;
  return Math.max(minAllowed, Math.min(maxAllowed, x));
}
