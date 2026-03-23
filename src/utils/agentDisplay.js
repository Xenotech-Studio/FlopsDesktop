/** 与 FlopsWeb Chat.jsx 一致：逻辑 agent id 的展示名 */
export function formatAgentDisplayLabel(agentId) {
  const s = String(agentId || "").trim();
  if (!s || s === "default") return "FLOPS";
  return s;
}
