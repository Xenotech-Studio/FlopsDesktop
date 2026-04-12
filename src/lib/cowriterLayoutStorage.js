/** Desktop：每会话 CoWriter 布局持久化（与 Web 结构兼容） */

/** 主进程 macOS 菜单「清除界面布局缓存」删除的键须与此一致，见 `main/uiLayoutCacheKeys.js` */
export const CHAT_LAYOUT_STORAGE_KEY = "flops-desktop-conversation-layout-v1";

/** 与 cowriter-desktop.css 中 `.chat-body--cowriter .chat-body-main` 期望的最小宽度一致 */
export const CHAT_COWRITER_MIN_WIDTH_PX = 360;

/**
 * 与 cowriter-desktop.css 中 `.cowriter-doc-pane-shell` 左右 margin 之和一致
 * （--chat-doc-composer-inline + --chat-doc-cowriter-split-gap）
 */
export const COWRITER_DOC_SHELL_MARGIN_H_PX = 28;

export function readChatLayoutMap() {
  try {
    const raw = localStorage.getItem(CHAT_LAYOUT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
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
    localStorage.setItem(CHAT_LAYOUT_STORAGE_KEY, JSON.stringify(map));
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

/** 左侧文档区默认宽度（与窗口成比例；不持久化，每次进入 CoWriter 用当前公式） */
export function defaultCowriterPaneWidthPx() {
  if (typeof window === "undefined") return 600;
  const w = window.innerWidth;
  return Math.min(Math.round(w * 0.58), 720);
}

export function maxCowriterPaneWidthPx() {
  if (typeof window === "undefined") return 920;
  return Math.min(960, Math.floor(window.innerWidth * 0.72));
}

/**
 * 在「文档壳 + 左右 margin + 聊天列至少 CHAT_COWRITER_MIN_WIDTH_PX」约束下，
 * 文档内容区（inline width）允许的最大像素。
 * @param {number} rowInnerWidthPx `.chat-body` 行内容宽度
 */
export function maxCowriterPaneWidthForRow(rowInnerWidthPx) {
  const row = Math.floor(Number(rowInnerWidthPx));
  if (!Number.isFinite(row) || row <= 0) return maxCowriterPaneWidthPx();
  const byChat = row - COWRITER_DOC_SHELL_MARGIN_H_PX - CHAT_COWRITER_MIN_WIDTH_PX;
  const maxByRow = Math.max(0, byChat);
  return Math.min(maxCowriterPaneWidthPx(), maxByRow);
}

/**
 * 用户保存的文档宽度与当前行宽下的「有效」展示宽度（不修改用户保存值）。
 * @param {number} userW
 * @param {number} rowInnerWidthPx
 */
export function effectiveCowriterPaneWidthPx(userW, rowInnerWidthPx) {
  const maxAllowed = maxCowriterPaneWidthForRow(rowInnerWidthPx);
  const u = Math.round(Number(userW));
  if (!Number.isFinite(u)) return maxAllowed;
  return Math.min(u, maxAllowed);
}

/**
 * 拖拽或初始化时钳制「用户设定」的文档宽度。
 * @param {number} w
 * @param {number} [rowInnerWidthPx] 若缺省或无效，仅按全局 min/max（与旧行为一致）
 */
export function clampCowriterPaneWidthPx(w, rowInnerWidthPx) {
  if (rowInnerWidthPx == null || !Number.isFinite(Number(rowInnerWidthPx)) || Number(rowInnerWidthPx) <= 0) {
    const min = 320;
    const max = maxCowriterPaneWidthPx();
    return Math.max(min, Math.min(max, Math.round(Number(w))));
  }
  const maxAllowed = maxCowriterPaneWidthForRow(rowInnerWidthPx);
  const minAllowed = Math.min(320, maxAllowed);
  const x = Math.round(Number(w));
  if (!Number.isFinite(x)) return minAllowed;
  return Math.max(minAllowed, Math.min(maxAllowed, x));
}
