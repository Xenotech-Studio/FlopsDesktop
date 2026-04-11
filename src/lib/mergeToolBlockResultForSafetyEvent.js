/** SSE safety_confirmation_required：合并 local_delete 预检到 block.result */

export function mergeToolBlockResultForSafetyEvent(prevResult, eventPayload) {
  const dp = eventPayload?.delete_pending;
  if (!dp || typeof dp !== "object") return prevResult;
  const base =
    prevResult && typeof prevResult === "object" && !Array.isArray(prevResult) ? prevResult : {};
  const next = {
    ...base,
    requires_double_check: true,
    delete_target: dp.delete_target != null ? dp.delete_target : base.delete_target,
    preflight_stats: dp.preflight_stats != null ? dp.preflight_stats : base.preflight_stats,
    description: dp.description != null ? dp.description : base.description,
  };
  const cwd = String(eventPayload?.cwd || "").trim();
  if (cwd) next.cwd = cwd;
  return next;
}
