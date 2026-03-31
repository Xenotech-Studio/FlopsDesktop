/** 从模型 ID 推断供应商（用于 allowlist 分组折叠） */
export function getProviderFromModelId(modelId) {
  if (!modelId || typeof modelId !== "string") return "其他";
  const id = String(modelId).trim();
  if (id.startsWith("openrouter/")) return "OpenRouter";
  if (id.startsWith("flops/")) return "Flops Resource Node";
  if (id.startsWith("minimax/")) return "MiniMax";
  if (id.startsWith("dashscope/")) return "DashScope（Qwen 直连）";
  if (id.startsWith("boundlessai/")) return "BoundlessAI";
  return "其他";
}

export function groupModelsByProvider(allModels) {
  const groups = {};
  for (const [label, modelId] of Object.entries(allModels || {})) {
    const p = getProviderFromModelId(modelId);
    if (!groups[p]) groups[p] = [];
    groups[p].push([label, modelId]);
  }
  return groups;
}
