export const EXTREME_COMPACTION_MODE = "extreme_latest_run";

export function readManualCompactionCapability(payload) {
  const headers = payload && typeof payload === "object" ? payload._response_headers : null;
  const modesRaw = String(headers?.["X-Flops-Compaction-Modes"] || "");
  const requestStatus = String(headers?.["X-Flops-Compaction-Request-Status"] || "").trim();
  const modes = new Set(modesRaw.split(",").map((value) => value.trim()).filter(Boolean));
  return {
    extreme: requestStatus === "1" && modes.has("standard") && modes.has(EXTREME_COMPACTION_MODE),
  };
}

export function createManualCompactionRequestId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  throw new Error("当前环境无法生成压缩请求标识");
}
