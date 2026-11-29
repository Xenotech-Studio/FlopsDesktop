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
    runtime_up: info.runtime_up === undefined ? info.ok === true : info.runtime_up,
    device: { workspace_root: info.device?.workspace_root },
  };
}

export function createRuntimeInfoStore() {
  let snapshot = null;
  let summary = null;
  const listeners = new Set();
  let requested = 0;
  let applied = 0;
  let lastDetails = null;
  return {
    async refresh(load) {
      const request = ++requested;
      const next = await load();
      if (request < applied) return;
      applied = request;
      if (next.details_state === "current") lastDetails = next;
      if (next.details_state === "offline") lastDetails = null;
      setSnapshot(
        next.details_state === "retrying" || next.details_state === "unknown"
          ? { ...lastDetails, ...next }
          : next,
      );
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    getSummary: () => summary,
    setSnapshot,
  };

  function setSnapshot(next) {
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
  }
}
