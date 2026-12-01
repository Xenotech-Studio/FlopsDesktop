import { fetchDesktopApi } from "./clientCompat.js";

export async function readReplyRecommendationHistory(conversationId, params, signal) {
  const query = new URLSearchParams(params);
  const response = await fetchDesktopApi(
    `/api/conversations/${encodeURIComponent(conversationId)}/reply-recommendation-history?${query}`,
    { signal, cache: "no-store" },
  );
  if (!response.ok) throw new Error("无法读取回复建议记录");
  const page = await response.json();
  if (!Array.isArray(page?.records)) throw new Error("回复建议记录格式错误");
  return page;
}

export async function exportReplyRecommendationHistory(conversationId, signal) {
  const records = [];
  let after = "";
  do {
    const page = await readReplyRecommendationHistory(conversationId, { include_options: "true", after }, signal);
    records.push(...page.records);
    if (!page.next_after) return records;
    if (typeof page.next_after !== "string" || page.next_after <= after) throw new Error("回复建议分页无效");
    after = page.next_after;
  } while (after);
  return records;
}
