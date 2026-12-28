import { fetchRuntimeCoreOrV1 } from "./runtimeCoreOrV1Fetch.js";
import { subscribeAppForeground } from "./appForeground.js";
import { normalizeClientPlatformKey } from "./desktopReleaseRealtimeAdapter.mjs";

import { updateResumeInbox } from "./conversationResumeInbox.js";

let replyUpdateEvents = false;
export const hasReplyUpdateEvents = () => replyUpdateEvents;

export function dispatchInboxHistoryEvent(event, account) {
  updateResumeInbox(event, account);
  if (event.type === "inbox_snapshot") {
    replyUpdateEvents = event.reply_update_events === true;
    window.dispatchEvent(new Event("flopsInboxReconnected"));
  }
  if (event.type === "reply_recommendations_changed" && event.conversation_id != null) {
    window.dispatchEvent(new CustomEvent(
      event.authorization_changed ? "flopsReplyAuthorizationChanged" : "flopsReplyUpdate",
      { detail: { conversationId: String(event.conversation_id).trim(), protected: event.protected } },
    ));
  }
  if (event.type === "sidebar_refresh" && (event.reason === "agent_keys" ||
    (event.reason === "conversation_agent" && !replyUpdateEvents))) {
    window.dispatchEvent(new Event("flopsReplyAuthorizationChanged"));
  }
  if (event.type === "conversation_history_changed" && event.conversation_id != null) {
    window.dispatchEvent(new CustomEvent("flopsInboxConversationHistoryChanged", {
      detail: { conversationId: String(event.conversation_id).trim() },
    }));
  }
}

/**
 * Construct the local Core inbox SSE request.
 * Desktop clients declare their strict platform (`win32` | `darwin-arm64` | `darwin-x64`)
 * via query param, header, and JSON body; non-desktop / unsupported callers omit it
 * completely to preserve full backward compatibility.
 */
export function buildInboxStreamRequest(desktopPlatform) {
  const platformKey = normalizeClientPlatformKey(desktopPlatform);
  if (!platformKey) {
    return {
      path: "/core/chat/inbox/stream",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    };
  }
  return {
    path: `/core/chat/inbox/stream?desktop_platform=${encodeURIComponent(platformKey)}`,
    headers: {
      "Content-Type": "application/json",
      "X-Flops-Desktop-Platform": platformKey,
    },
    body: JSON.stringify({ desktop_platform: platformKey }),
  };
}

/**
 * 常驻 inbox SSE：POST 本地 Core `/core/chat/inbox/stream`（桌面端附带严格平台声明），由 Core 代理到服务器
 * `/api/conversations/inbox/stream`。推送 inbox_snapshot(running/unread) + desktop_release_latest +
 * conversation_run / conversation_unread / sidebar_refresh（与 FlopsWeb 侧栏 inbox 同源）。
 *
 * desktop 范式：renderer 不直连 flops server，统一走本地 core runtime（与 chat_v2 流一致）。
 *
 * 单次连接读到底；断开 / 出错后由 runInboxStreamLoop 自动重连（这是常驻长连，不是一次性请求）。
 */
async function streamInboxOnce(runtimeBaseUrl, onEvent, signal, options = {}) {
  const req = buildInboxStreamRequest(options?.desktopPlatform);
  const response = await fetchRuntimeCoreOrV1(runtimeBaseUrl, req.path, {
    method: "POST",
    headers: req.headers,
    body: req.body,
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`inbox stream failed: ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const dataLine = frame
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.startsWith("data:"));
      if (dataLine) {
        const raw = dataLine.slice(5).trim();
        if (raw) {
          let parsed = null;
          try {
            parsed = JSON.parse(raw);
          } catch (_e) {
            parsed = null;
          }
          if (parsed) onEvent(parsed);
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
  }
}

const INBOX_RECONNECT_DELAY_MS = 2000;
/** 卡死判定：服务端每 25s 发一次 keepalive（Core 转成 {type:"keepalive"} 帧），连丢两拍即判死 */
const INBOX_STALL_MS = 70000;
const INBOX_STALL_CHECK_MS = 15000;

/**
 * 启动常驻 inbox 流循环：断线后固定 2s 重连，直到 stop()。返回 stop 函数。
 *
 * 除了「读到底 / 报错」这条常规重连路径，还有两条主动掐断的路径，都是为了对付**半开死连接**
 * ——app 退到后台 / 机器休眠期间，Core→server 那段 TCP 被系统回收，而 renderer→Core 的 loopback
 * 段仍然打开：read() 永远既不返回数据也不返回 EOF，循环卡在那里，UI 从此收不到任何 inbox 事件
 * （表现为「退到后台再回来，对话不再加载新消息」）：
 *
 *  1. 回到前台 / 系统唤醒 → 无条件重建。重连本身很便宜，且服务端一连上就先补发 inbox_snapshot，
 *     正好把离开期间变化的 running/unread 一次性对齐，比试图判断「到底断没断」更可靠。
 *  2. keepalive 看门狗 → 连续 INBOX_STALL_MS 没听到任何动静就判死重连。仅在**确认见过**
 *     keepalive 帧后才启用：旧版 Core 会把 SSE 注释帧吞掉，那种情况下「静默」是正常的，
 *     不能据此判死（此时只剩路径 1 兜底，够用）。
 *
 * @param {string} runtimeBaseUrl  本地 core runtime
 * @param {(event:object)=>void} onEvent  解析后的 inbox 事件
 * @returns {() => void} stop
 */
export function runInboxStreamLoop(runtimeBaseUrl, onEvent, options = {}) {
  if (!runtimeBaseUrl) return () => {};
  let stopped = false;
  /** 当前这一条连接的 controller（每次重连换新）：stop 与主动掐断都作用于它 */
  let attemptAbort = null;
  /** 最近一次从流里读到任何东西（含 keepalive）的时刻；卡死判定的唯一依据 */
  let lastFrameAt = Date.now();
  /** 见过一次 keepalive 才敢把「静默」当成「死了」（见上方注释） */
  let keepaliveSeen = false;
  /** 正在等重连间隔时的提前唤醒钩子：前台回来立刻续，不干等满 2s */
  let wakeSleep = null;

  /** 掐断当前连接（若正在等重连则提前唤醒），让循环立刻走下一轮重建 */
  const dropConnection = () => {
    const ac = attemptAbort;
    attemptAbort = null;
    if (ac) {
      try {
        ac.abort();
      } catch (_e) {
        /* ignore */
      }
    }
    if (wakeSleep) {
      const wake = wakeSleep;
      wakeSleep = null;
      wake();
    }
  };

  const unsubscribeForeground = subscribeAppForeground(() => {
    if (stopped) return;
    lastFrameAt = Date.now(); // 重建在即，别让看门狗紧接着再掐一次
    dropConnection();
  });

  const stallTimer = setInterval(() => {
    if (stopped || !keepaliveSeen) return;
    if (Date.now() - lastFrameAt < INBOX_STALL_MS) return;
    lastFrameAt = Date.now();
    dropConnection();
  }, INBOX_STALL_CHECK_MS);

  (async () => {
    let connectionSeq = 0;
    while (!stopped) {
      const ac = new AbortController();
      const connectionId = ++connectionSeq;
      attemptAbort = ac;
      lastFrameAt = Date.now();
      try {
        await streamInboxOnce(
          runtimeBaseUrl,
          (event) => {
            if (stopped || ac.signal.aborted || attemptAbort !== ac) return;
            lastFrameAt = Date.now();
            // keepalive 只用于保活/探活，不是业务事件，不往上投递。
            if (event && event.type === "keepalive") {
              keepaliveSeen = true;
              return;
            }
            onEvent(event, { connectionId });
          },
          ac.signal,
          options,
        );
      } catch (_err) {
        // 静默：core 未起 / 网络抖动 / 主动掐断（AbortError）→ 一律等会儿重连
      }
      if (attemptAbort === ac) attemptAbort = null;
      if (stopped) break;
      if (typeof window !== "undefined") window.dispatchEvent(new Event("flopsInboxDisconnected"));
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, INBOX_RECONNECT_DELAY_MS);
        wakeSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  })();

  return () => {
    stopped = true;
    clearInterval(stallTimer);
    unsubscribeForeground();
    dropConnection();
  };
}
