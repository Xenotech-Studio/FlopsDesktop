import { useCallback, useEffect, useRef } from "react";

import { lsGet } from "./localSettings.js";
import { beaconPing, beaconLeave } from "./beacon.js";

/**
 * Beacon presence 上报器（Desktop，无渲染，headless）。
 *
 * 有 session 时每 30s 心跳一次 —— 记录 state=online == 本机在线（inbox SSE 可达）。
 * BrowserWindow focus/blur 即时补一拍更新 focus 态；退出（onbeforeunload）用 fetch keepalive
 * 走 /leave 置 state=offline（带 Bearer 头，即时生效，见下方注释）。
 *
 * **device_id 复用 executor 身份**：不再自铸 `desktop_<uuid>`，直接用 `session.device_id`
 * （python_core 注入的执行器 `dev_<uuid>`，同时也是 remote_mic 的 desktop_device_id 与
 * X-Flops-Device-Id）—— 全端一个身份，beacon presence / 远程麦邀请 / 执行器目录彼此对齐。
 * device_name 取 localSettings 的 `deviceName`，缺省 "Desktop"（每拍现取，改名无需重启即生效）。
 */

const PLATFORM = "desktop";
const HEARTBEAT_MS = 30000;

const DEVICE_NAME_KEY = "deviceName";

/** executor 身份优先取 session.device_id；缺失时兜底 localSettings 里注入的 deviceId。 */
function resolveDeviceId(session) {
  return (
    String(session?.device_id || "").trim() ||
    String(lsGet("deviceId", "") || "").trim()
  );
}

function readDeviceName() {
  return String(lsGet(DEVICE_NAME_KEY, "") || "").trim() || "Desktop";
}

export default function BeaconReporter({ session }) {
  // session 经 ref 读取：心跳/焦点/退出回调都读最新值，但不因 token/base 变化而重挂监听。
  const sessionRef = useRef(session);
  sessionRef.current = session;

  // 当前窗口焦点态：心跳与焦点回调据此填 state。初值取实时焦点。
  const focusedRef = useRef(typeof document !== "undefined" ? document.hasFocus() : true);

  const doPing = useCallback(() => {
    const s = sessionRef.current || {};
    const token = String(s.access_token || "").trim();
    const deviceId = resolveDeviceId(s);
    if (!token || !deviceId) return; // 无 session / 无执行器身份不上报
    beaconPing({
      baseUrl: s.server_base_url,
      token,
      deviceId,
      platform: PLATFORM,
      deviceName: readDeviceName(),
      state: focusedRef.current ? "focused" : "blurred",
    }).catch(() => {});
  }, []);

  // 心跳：随 session 出现而起、消失而停。token + device_id 作为依赖 —— 登录/登出即时启停。
  const token = String(session?.access_token || "").trim();
  const deviceId = resolveDeviceId(session);
  useEffect(() => {
    if (!token || !deviceId) return undefined;
    doPing(); // 立即打一拍，不等首个 30s
    const timer = setInterval(doPing, HEARTBEAT_MS);
    return () => clearInterval(timer);
  }, [token, deviceId, doPing]);

  // 窗口 focus/blur：更新焦点态并即时补一拍（doPing 内部无 session/device_id 时自动 no-op）。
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

  // 退出：fetch keepalive 走 /leave 置 offline，即时生效（无需等心跳超时）。
  // 不用 navigator.sendBeacon —— 它加不了 Authorization 头，而 /leave 依赖 Bearer 鉴权
  // （不带头必 401）；fetch 能带 token，keepalive:true 让请求在页面卸载后仍完成。
  // baseUrl 用 session.server_base_url（Desktop 与 API 不同源，须完整 URL）。
  useEffect(() => {
    const onBeforeUnload = () => {
      const s = sessionRef.current || {};
      const token = String(s.access_token || "").trim();
      const deviceId = resolveDeviceId(s);
      if (!token || !deviceId) return; // 未登录 / 无身份：没上报过，也无从 leave
      beaconLeave({
        baseUrl: s.server_base_url,
        token,
        deviceId,
      }).catch(() => {});
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  return null;
}
