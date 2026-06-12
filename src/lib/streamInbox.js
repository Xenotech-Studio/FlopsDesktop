import { fetchRuntimeCoreOrV1 } from "./runtimeCoreOrV1Fetch.js";

/**
 * 常驻 inbox SSE：POST 本地 Core `/core/chat/inbox/stream`（无 body），由 Core 代理到服务器
 * `/api/conversations/inbox/stream`。推送 inbox_snapshot(running/unread) + conversation_run /
 * conversation_unread / sidebar_refresh（与 FlopsWeb 侧栏 inbox 同源）。
 *
 * desktop 范式：renderer 不直连 flops server，统一走本地 core runtime（与 chat_v2 流一致）。
 *
 * 单次连接读到底；断开 / 出错后由 runInboxStreamLoop 自动重连（这是常驻长连，不是一次性请求）。
 */
async function streamInboxOnce(runtimeBaseUrl, onEvent, signal) {
  const response = await fetchRuntimeCoreOrV1(runtimeBaseUrl, "/core/chat/inbox/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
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

/**
 * 启动常驻 inbox 流循环：断线后固定 2s 重连，直到 stop()。返回 stop 函数。
 * @param {string} runtimeBaseUrl  本地 core runtime
 * @param {(event:object)=>void} onEvent  解析后的 inbox 事件
 * @returns {() => void} stop
 */
export function runInboxStreamLoop(runtimeBaseUrl, onEvent) {
  if (!runtimeBaseUrl) return () => {};
  let stopped = false;
  const controller = new AbortController();

  (async () => {
    while (!stopped) {
      try {
        await streamInboxOnce(runtimeBaseUrl, onEvent, controller.signal);
      } catch (err) {
        if (stopped || err?.name === "AbortError") break;
        // 静默：core 未起 / 网络抖动 → 等会儿重连
      }
      if (stopped) break;
      await new Promise((r) => setTimeout(r, INBOX_RECONNECT_DELAY_MS));
    }
  })();

  return () => {
    stopped = true;
    try {
      controller.abort();
    } catch (_e) {
      /* ignore */
    }
  };
}
