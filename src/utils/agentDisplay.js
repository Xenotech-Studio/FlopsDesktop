/** 与 FlopsWeb Chat.jsx 一致：逻辑 agent id 的展示名 */
export function formatAgentDisplayLabel(agentId) {
  const s = String(agentId || "").trim();
  if (!s || s === "default") return "FLOPS";
  return s;
}

/**
 * 新建对话（「+」等入口）应绑定的 agent id：default 若仍在用户 agent 列表里则保持
 * default（向后兼容既有默认体验），否则落在列表第一个——顺序与设置页 agent-ids 一致。
 * 取不到列表（未登录/请求失败/列表为空）时返回空串，交由调用方按老路径不传该字段，
 * 不因此阻塞新建对话。
 */
export async function resolveNewConversationAgentId(coreApi) {
  try {
    if (!coreApi || typeof coreApi.getAgentIds !== "function") return "";
    const res = await coreApi.getAgentIds();
    const ids = Array.isArray(res?.agent_ids) ? res.agent_ids.map(String) : [];
    if (ids.includes("default")) return "default";
    if (ids.length > 0) return ids[0];
    return "";
  } catch {
    return "";
  }
}
