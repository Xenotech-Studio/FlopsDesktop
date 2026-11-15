import { fetchDesktopApi } from "./clientCompat.js";

export const CAPTURE_LIMITS = { seconds: 86400, max_requests: 200, max_bytes: 134217728 };
// Survives menu unmount/reopen and conversation switching; never persists capture state.
const mutations = new Map();

async function request(cid, action = "") {
  const response = await fetchDesktopApi(`/api/conversations/${encodeURIComponent(cid)}/request-capture${action ? `/${action}` : ""}`, {
    method: action ? "POST" : "GET",
    headers: action === "start" ? { "Content-Type": "application/json" } : {},
    ...(action === "start" ? { body: JSON.stringify(CAPTURE_LIMITS) } : {}),
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const labels = { 401: "登录已失效，请重新登录", 403: "没有操作权限", 404: "对话不存在或无权访问", 409: "无法开启记录", 422: "记录限额参数无效", 503: "记录存储暂不可用" };
    const detail = typeof data?.detail === "string" ? data.detail : "";
    throw new Error(`${labels[response.status] || `请求失败（${response.status}）`}${detail ? `：${detail}` : ""}`);
  }
  if (typeof data?.enabled !== "boolean") throw new Error("记录状态响应无效");
  return data;
}

export async function readRequestCapture(cid) {
  // A POST may still be running after the menu was closed. Read only after it settles.
  await mutations.get(cid)?.catch(() => {});
  return request(cid);
}

export function changeRequestCapture(cid, enabled) {
  if (mutations.has(cid)) return Promise.reject(new Error("此对话的记录操作仍在进行，请稍后刷新状态"));
  const pending = request(cid, enabled ? "start" : "stop").finally(() => mutations.delete(cid));
  mutations.set(cid, pending);
  return pending;
}

export function captureStatusText(status) {
  if (!status) return "请求原文记录：状态未知";
  if (status.enabled) return "请求原文记录：已开启";
  if (status.last_reason === "disabled") return "请求原文记录：已停止";
  if (status.last_reason === "capacity") return "请求原文记录：容量额度已满";
  if (status.recorded >= status.max_requests) return "请求原文记录：次数额度已用完";
  if (status.stored_bytes >= status.max_bytes) return "请求原文记录：容量额度已满";
  if (status.expires_at && status.expires_at * 1000 <= Date.now()) return "请求原文记录：已到期";
  return "请求原文记录：未开启";
}
