/**
 * Normalize the API root for Desktop ConversationDraftVisibility requests.
 *
 * ChatTab passes `desktopApiBase` which already ends with `/api` (e.g. `"/api"` or
 * `"https://flops.xenotech.studio/api"`), whereas other callers may pass an origin
 * without `/api` (e.g. `"https://flops.xenotech.studio"`). Avoid duplicating `/api/api`.
 */
export function resolveDraftVisibilityApiRoot(apiBase) {
  const trimmed = String(apiBase || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed === "/api" || trimmed.endsWith("/api")) return trimmed;
  return `${trimmed}/api`;
}
