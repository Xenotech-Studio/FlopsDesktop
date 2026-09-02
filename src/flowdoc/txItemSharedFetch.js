/**
 * Cowriter / FlowDoc tx：`GET .../item/{id}` 的全局 in-flight 合并 + 8s 结果复用。
 * layout 解析（cowriterSubdocActivation）与 DocTreeManager.getItem 共用，避免同一 doc 连打两次相同 GET。
 *
 * ⚠️ 这是**渲染层**缓存，只可用来画界面（type / name / 已知标题兜底）。
 *
 * 两条铁律：
 *   1. 不得把这里读出来的东西当作任何写操作的**基准状态**。服务端才是唯一真源，且
 *      meta.subdocs 这类字段有多个写者（本端、别端/别标签页、agent 工具直接改服务端）。
 *      拿缓存做读改写 = lost update；曾经因此把整片内嵌文档指针写没过（见
 *      FlowDocServer 的 delete-subdoc 端点注释）。需要读改写就把它收进服务端做原子操作。
 *   2. 任何写操作之后必须作废对应 itemId，旁路改动（agent 改的是服务端 meta）由
 *      调用方点名作废。docTreeClient 的 update/delete/promote/deleteSubdoc 已内置。
 */

const inflight = new Map();
const recentJsonByKey = new Map();
const RECENT_JSON_TTL_MS = 8000;
const RECENT_JSON_MAX = 200;

function pruneRecentJson(now) {
  if (recentJsonByKey.size <= RECENT_JSON_MAX) return;
  const drop = recentJsonByKey.size - RECENT_JSON_MAX;
  const entries = [...recentJsonByKey.entries()].sort((a, b) => (a[1].t || 0) - (b[1].t || 0));
  for (let i = 0; i < drop; i += 1) recentJsonByKey.delete(entries[i][0]);
}

/**
 * 写操作后作废该 item 的 8s 结果缓存。
 * 没有这一步，改完 meta（公开分享 / 网页配置 / 新建内嵌文档）后 8s 内的 getItem 仍会拿到旧 JSON，
 * 把刚写对的状态又覆盖回去（表现为「开关拨了、菜单再打开又变回 OFF」）。
 * key 形如 `${baseUrl}\0${itemId}\0${conversationQuery}`，故按 itemId 段清掉所有 base/会话变体。
 */
export function invalidateFlowdocTxItemJson(itemId) {
  const iid = String(itemId ?? "").trim();
  if (!iid) return;
  for (const key of [...recentJsonByKey.keys()]) {
    if (key.split("\0")[1] === iid) recentJsonByKey.delete(key);
  }
}

/**
 * @param {{ baseUrl: string, itemId: string, conversationQuery: string, getAuthHeaders?: () => Record<string, string> }} opts
 * conversationQuery：'' 或 '?conversation_id=...'
 */
export async function fetchFlowdocTxItemGetJson({ baseUrl, itemId, conversationQuery, getAuthHeaders }) {
  const iid = String(itemId ?? "").trim();
  if (!iid) throw new Error("item id required");
  const b = String(baseUrl || "").replace(/\/$/, "");
  let q = String(conversationQuery || "");
  if (q && !q.startsWith("?")) q = `?${q}`;
  const key = `${b}\0${iid}\0${q}`;
  const now = Date.now();
  const hit = recentJsonByKey.get(key);
  if (hit && now - hit.t < RECENT_JSON_TTL_MS) {
    return hit.data;
  }

  const existing = inflight.get(key);
  if (existing) return existing;

  const p = (async () => {
    try {
      const headers = typeof getAuthHeaders === "function" ? { ...getAuthHeaders() } : {};
      const res = await fetch(`${b}/item/${encodeURIComponent(iid)}${q}`, { headers });
      const data = await res.json().catch(() => ({}));
      const t = Date.now();
      recentJsonByKey.set(key, { data, t });
      pruneRecentJson(t);
      return data;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}
