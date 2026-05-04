import { fetchRuntimeCoreOrV1 } from "./runtimeCoreOrV1Fetch.js";

export function withTimeout(promise, ms, message) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timerId);
  });
}

const CHAT_V2_RECONNECT_MAX = 8;
const CHAT_V2_RECONNECT_DELAY_MS = 300;

/**
 * 流式请求本地 Core `POST /core/chat/stream`（SSE），由 Core 代理到服务器 `chat_v2`。
 * payload 可为：发消息、regenerate、或 subscribe_only 恢复（与 FlopsWeb 一致）。
 * 旧 Core 仅暴露 `/v1/chat/stream` 时自动回退。
 */
export async function streamChatMessage(runtimeBaseUrl, payload, onEvent, signal) {
  if (!runtimeBaseUrl) {
    throw new Error("Core bridge is not available");
  }
  const response = await fetchRuntimeCoreOrV1(runtimeBaseUrl, "/core/chat/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!response.ok) {
    let detail = `Runtime stream failed: ${response.status}`;
    try {
      const errorPayload = await response.json();
      if (errorPayload && errorPayload.error) {
        detail = errorPayload.error;
      }
    } catch (_e) {
      // Ignore parse error and use fallback message.
    }
    throw new Error(detail);
  }
  if (!response.body) {
    throw new Error("Runtime stream response has no body");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let shouldStop = false;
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
          if (parsed) {
            onEvent(parsed);
            if (parsed.done === true) {
              shouldStop = true;
              break;
            }
          }
        }
      }
      boundary = buffer.indexOf("\n\n");
    }
    if (shouldStop) {
      try {
        reader.cancel();
      } catch (_e) {
        // ignore cancel errors
      }
      break;
    }
  }
}

/**
 * chat_v2 subscribe_only：断线后按 replay_from 重连，与 FlopsWeb 行为对齐。
 */
export async function streamChatV2SubscribeLoop(runtimeBaseUrl, { conversation_id, run_id }, onEvent, signal) {
  let replayFrom = 0;
  for (let reconnectAttempt = 0; ; reconnectAttempt += 1) {
    if (signal?.aborted) return;
    const payload = {
      conversation_id,
      subscribe_only: true,
      run_id,
      replay_from: reconnectAttempt === 0 ? 0 : replayFrom,
    };
    let completed = false;
    await streamChatMessage(
      runtimeBaseUrl,
      payload,
      (parsed) => {
        if (typeof parsed._replay_from === "number" && Number.isFinite(parsed._replay_from)) {
          replayFrom = parsed._replay_from;
        } else if (
          parsed.type === "v2_buffer_cursor" &&
          typeof parsed.replay_from === "number" &&
          Number.isFinite(parsed.replay_from)
        ) {
          replayFrom = parsed.replay_from;
        } else {
          replayFrom += 1;
        }
        onEvent(parsed);
        if (parsed.done === true) completed = true;
      },
      signal,
    );
    if (signal?.aborted || completed) return;
    if (reconnectAttempt >= CHAT_V2_RECONNECT_MAX) {
      throw new Error("chat_v2 订阅重连次数已达上限");
    }
    await new Promise((r) => setTimeout(r, CHAT_V2_RECONNECT_DELAY_MS));
  }
}
