/**
 * Beacon presence API 客户端（Desktop）。
 *
 * 「有 session 即上报」：BeaconReporter 每 ~30s POST /api/beacon/ping 续 75s TTL，记录
 * 还活着 == 本机在线。base 用 session.server_base_url（Electron 渲染进程与 API 不同源，
 * 必须带完整 base），token 用 session.access_token 走 Bearer 鉴权。
 *
 * 说明：本项目 Desktop 走 webpack + babel（无 TypeScript preset / resolve.extensions 不含
 * .ts），故此文件用纯 JS；Web 侧（Vite）对应的是同名 beacon.ts。
 */

function beaconUrl(baseUrl, path) {
  // server_base_url 可能带尾斜杠；拼接前统一削掉，避免出现 //api。
  const base = String(baseUrl || "").trim().replace(/\/+$/, "");
  return `${base}${path}`;
}

/** upsert 一条设备记录并续 TTL。返回 fetch Promise（调用方 .catch 吞掉网络抖动即可）。 */
export function beaconPing({
  baseUrl,
  token,
  deviceId,
  platform,
  deviceName = "",
  state = "",
}) {
  const headers = { "Content-Type": "application/json" };
  const tok = String(token || "").trim();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  return fetch(beaconUrl(baseUrl, "/api/beacon/ping"), {
    method: "POST",
    headers,
    // keepalive：临关窗前打的最后一拍也能发出去（body 很小，远低于 64KB 上限）。
    keepalive: true,
    body: JSON.stringify({
      device_id: deviceId,
      platform,
      device_name: deviceName,
      state,
    }),
  });
}

/** 干净下线：删记录。best-effort（服务端也有 75s TTL 兜底）。 */
export function beaconLeave({ baseUrl, token, deviceId }) {
  const headers = { "Content-Type": "application/json" };
  const tok = String(token || "").trim();
  if (tok) headers.Authorization = `Bearer ${tok}`;
  return fetch(beaconUrl(baseUrl, "/api/beacon/leave"), {
    method: "POST",
    headers,
    keepalive: true,
    body: JSON.stringify({ device_id: deviceId }),
  });
}
