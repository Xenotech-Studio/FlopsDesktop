// runtimeInfo 含不断变化的运行指标。聊天树只订阅实际用到的摘要，
// 设置页订阅完整快照，避免每 8 秒轮询都使所有常驻聊天面板重渲染。
function summarize(info) {
  if (!info) return null;
  const model = [
    info.chat?.model, info.chat?.model_name, info.model, info.model_name,
    info.executor?.model, info.executor?.model_name, info.runtime?.model, info.runtime?.model_name,
  ].find((value) => typeof value === "string" && value.trim());
  return {
    model: model?.trim() || "current-backend-model",
    runtime_up: typeof info.runtime_up === "boolean" ? info.runtime_up : info.ok === true,
    device: { workspace_root: info.device?.workspace_root },
  };
}

export function createRuntimeInfoStore() {
  let snapshot = null;
  let summary = null;
  const listeners = new Set();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    getSummary: () => summary,
    setSnapshot(next) {
      if (Object.is(snapshot, next)) return;
      snapshot = next;
      const candidate = summarize(next);
      if (
        (summary === null) !== (candidate === null) ||
        summary?.model !== candidate?.model ||
        summary?.runtime_up !== candidate?.runtime_up ||
        summary?.device.workspace_root !== candidate?.device.workspace_root
      ) summary = candidate;
      for (const listener of listeners) listener();
    },
  };
}
