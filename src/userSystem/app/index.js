/**
 * Desktop 与 FlopsWeb 的 `src/userSystem/app` 路径对齐；子模块 PaperEditor 依赖 `getAuthHeaders`。
 * 实现由 `ChatConversationPanel` 在挂载时通过 `setAuthHeadersGetter` 注入（等同 Web 的静态 utils）。
 */

let getAuthHeadersImpl = () => ({});

export function setAuthHeadersGetter(fn) {
  getAuthHeadersImpl = typeof fn === "function" ? fn : () => ({});
}

export function getAuthHeaders() {
  return getAuthHeadersImpl();
}
