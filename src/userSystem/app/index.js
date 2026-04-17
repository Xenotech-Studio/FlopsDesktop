/**
 * Desktop 薄封装：路径与 FlopsWeb `src/userSystem/app` 一致，供 `DocTreeManager` 等与 Flops 网关交互的模块使用。
 * 登录态来自 Python core → React `session`，由 ChatConversationPanel 调用 syncFlopsDesktopAuthSession 同步。
 */

let _session = null;

/**
 * @param {object|null|undefined} session - 与 coreApi.session() / ChatConversationPanel 的 session 同结构
 */
export function syncFlopsDesktopAuthSession(session) {
  _session = session && typeof session === "object" ? session : null;
}

/**
 * @param {{ includeContentType?: boolean }} [options]
 * @returns {Record<string, string>}
 */
export function getAuthHeaders(options = {}) {
  const includeContentType = options.includeContentType !== false;
  const h = {};
  if (includeContentType) {
    h["Content-Type"] = "application/json";
  }
  const tok = String(_session?.access_token || "").trim();
  const dev = String(_session?.device_id || "").trim();
  if (tok) h.Authorization = `Bearer ${tok}`;
  if (dev) h["X-Flops-Device-Id"] = dev;
  return h;
}
