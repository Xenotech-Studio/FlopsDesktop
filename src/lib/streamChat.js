export function withTimeout(promise, ms, message) {
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timerId);
  });
}

/**
 * 流式请求 /v1/chat/stream，按 SSE 解析并回调 onEvent(parsed)。
 * @param {string} runtimeBaseUrl - runtime 基地址（无尾斜杠亦可）
 * @param {object} payload - 请求体
 * @param {function} onEvent - 每条 data 解析后调用 onEvent(parsed)
 * @param {AbortSignal} [signal] - 可选 AbortSignal
 */
export async function streamChatMessage(runtimeBaseUrl, payload, onEvent, signal) {
  if (!runtimeBaseUrl) {
    throw new Error("Core bridge is not available");
  }
  const response = await fetch(`${runtimeBaseUrl.replace(/\/$/, "")}/v1/chat/stream`, {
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
