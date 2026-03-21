/** 与主进程 bridge/runtimeClient.js 一致：新 Core 用 /core/*，旧 Core 仅 /v1/* 时在 404 后重试。 */

const CORE_PREFIX = "/core";

export function legacyV1PathForCorePath(corePath) {
  if (!corePath || typeof corePath !== "string") return null;
  if (!corePath.startsWith(`${CORE_PREFIX}/`)) return null;
  return `/v1${corePath.slice(CORE_PREFIX.length)}`;
}

/**
 * @param {string} runtimeBaseUrl
 * @param {string} corePath 例如 `/core/chat/stream`
 * @param {RequestInit} [init]
 */
export async function fetchRuntimeCoreOrV1(runtimeBaseUrl, corePath, init) {
  const root = runtimeBaseUrl.replace(/\/$/, "");
  let res = await fetch(`${root}${corePath}`, init);
  const legacy = legacyV1PathForCorePath(corePath);
  if (res.status === 404 && legacy) {
    res = await fetch(`${root}${legacy}`, init);
  }
  return res;
}
