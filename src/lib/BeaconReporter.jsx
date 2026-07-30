import { useCallback, useEffect, useRef, useState } from "react";

import { lsGet, lsSet } from "./localSettings.js";
import { beaconPing, beaconLeave } from "./beacon.js";

/**
 * Beacon presence 上报器（Desktop，无渲染，headless）。
 *
 * 有 session 时每 30s 心跳一次刷新 75s TTL —— 记录还活着 == 本机在线（inbox SSE 可达）。
 * BrowserWindow focus/blur 即时补一拍更新 state（focused/blurred）；退出（onbeforeunload）
 * 用 fetch keepalive 走 /leave 干净下线（带 Bearer 头，即时生效，见下方注释）。
 *
 * device_id 铸一次存 localSettings（跨启动稳定）：`desktop_<uuid>`。device_name 取
 * localSettings 的 `deviceName`，缺省 "Desktop"（每拍现取，用户改名后无需重启即生效）。
 */

const PLATFORM = "desktop";
const HEARTBEAT_MS = 30000;

const DEVICE_ID_KEY = "beaconDeviceId";
const DEVICE_NAME_KEY = "deviceName";

function randomUuid() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch (_e) {
    /* fall through */
  }
  return `${Date.now().toString(16)}-${Math.floor(Math.random() * 1e12).toString(16)}`;
}

/** 读回已铸的 device_id，没有就生成 `desktop_<uuid>` 写回 localSettings。 */
function mintDeviceId() {
  const existing = String(lsGet(DEVICE_ID_KEY, "") || "").trim();
  if (existing) return existing;
  const id = `${PLATFORM}_${randomUuid()}`;
  lsSet(DEVICE_ID_KEY, id);
  return id;
}

function readDeviceName() {
  return String(lsGet(DEVICE_NAME_KEY, "") || "").trim() || "Desktop";
}

export default function BeaconReporter({ session }) {
  // deviceId 铸一次即定；useState 惰性初始化只跑一遍，避免每次渲染重读/重写 localSettings。
  const [deviceId] = useState(mintDeviceId);

  // session 经 ref 读取：心跳/焦点/退出回调都读最新值，但不因 token/base 变化而重挂监听。
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // 当前窗口焦点态：心跳与焦点回调据此填 state。初值取实时焦点。
  const focusedRef = useRef(typeof document !== "undefined" ? document.hasFocus() : true);

  const doPing = useCallback(() => {
    const s = sessionRef.current || {};
    const token = String(s.access_token || "").trim();
    if (!token) return; // 无 session 不上报（未登录 == 不在线）
    beaconPing({
      baseUrl: s.server_base_url,
      token,
      deviceId,
      platform: PLATFORM,
      deviceName: readDeviceName(),
      state: focusedRef.current ? "focused" : "blurred",
    }).catch(() => {});
  }, [deviceId]);

  // 心跳：随 session 出现而起、消失而停。token 作为依赖 —— 登录/登出即时启停。
  const token = String(session?.access_token || "").trim();
  useEffect(() => {
    if (!token) return undefined;
    doPing(); // 立即打一拍，不等首个 30s
    const timer = setInterval(doPing, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [token, doPing]);

  // 窗口 focus/blur：更新焦点态并即时补一拍（doPing 内部无 session 时自动 no-op）。
  useEffect(() => {
    const onFocus = () => {
      focusedRef.current = true;
      doPing();
    };
    const onBlur = () => {
      focusedRef.current = false;
      doPing();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [doPing]);

  // 退出：fetch keepalive 走 /leave 干净下线，即时生效（无需等 75s TTL 过期）。
  // 不用 navigator.sendBeacon —— 它加不了 Authorization 头，而 /leave 依赖 Bearer 鉴权
  // （不带头必 401）；fetch 能带 token，keepalive:true 让请求在页面卸载后仍完成。
  // baseUrl 用 session.server_base_url（Desktop 与 API 不同源，须完整 URL）。
  useEffect(() => {
    const onBeforeUnload = () => {
      const s = sessionRef.current || {};
      const token = String(s.access_token || "").trim();
      if (!token) return; // 未登录：没上报过，也无从 leave
      beaconLeave({
        baseUrl: s.server_base_url,
        token,
        deviceId,
      }).catch(() => {});
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [deviceId]);

  return null;
}
