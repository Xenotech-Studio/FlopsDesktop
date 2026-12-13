import { fetchRuntimeCoreOrV1 } from "./runtimeCoreOrV1Fetch.js";
import { markSseConnected, markFirstSseEvent } from "./regenerateTimer.js";

export function withTimeout(promise, ms, message) {
  if (!isFinite(ms) || ms <= 0) return promise;
  let timerId;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timerId);
  });
}

/* server reload 实测：3s shutdown + ~1-3s startup + recovery sweep ≈ 5-8s。20×500=10s 兜底。 */
const CHAT_V2_RECONNECT_MAX = 20;
const CHAT_V2_RECONNECT_DELAY_MS = 500;

/**
 * 读空闲多久判定这条流已经死了。
 *
 * app 退到后台 / 机器休眠时，Core→server 的 TCP 被系统单方面回收，而 renderer→Core 的 loopback
 * 段仍开着：reader.read() 从此既不返回数据也不抛错也不 EOF，整条流永远挂着——UI 停在「正在回复」
 * 转圈，回到前台也不会自己好。没有任何 socket 事件能发现这种半开连接，只能靠「多久没动静」。
 *
 * 误判的代价很小：subscribe_only 重连是按 replay_from 游标续的（server reload 走的就是这条路），
 * 顶多多一次往返，不丢帧、不重复。故取一个宽松但远小于 Core 那侧 900s socket 超时的值。
 */
const CHAT_V2_IDLE_TIMEOUT_MS = 180000;

/** reader.read() 加读空闲超时；超时抛出 name="SseIdleTimeout" 的错误，由调用方转重连。 */
async function readWithIdleTimeout(reader, idleMs) {
  if (!isFinite(idleMs) || idleMs <= 0) return reader.read();
  const readPromise = reader.read();
  /* race 落到超时那侧时这个 read 仍挂着（随后多半被 cancel/abort 掉）；先挂一个空 catch，
     免得它日后 reject 时因为「没人接」冒成 unhandledrejection。 */
  readPromise.catch(() => {});
  let timerId;
  try {
    return await Promise.race([
      readPromise,
      new Promise((_, reject) => {
        timerId = setTimeout(() => {
          const err = new Error("SSE 读空闲超时");
          err.name = "SseIdleTimeout";
          reject(err);
        }, idleMs);
      }),
    ]);
  } finally {
    clearTimeout(timerId);
  }
}

/**
 * 流式请求本地 Core `POST /core/chat/stream`（SSE），由 Core 代理到服务器 `chat_v2`。
 * payload 可为：发消息、regenerate、或 subscribe_only 恢复（与 FlopsWeb 一致）。
 * 旧 Core 仅暴露 `/v1/chat/stream` 时自动回退。
 */
export async function streamChatMessage(runtimeBaseUrl, payload, onEvent, signal, onConnected) {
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
    let structured = null;
    try {
      const errorPayload = await response.json();
      if (errorPayload && errorPayload.error) {
        detail = errorPayload.error;
      }
      // FastAPI HTTPException 形态：{ detail: { error: "...", message, ... } }
      // 把 detail 完整带回去，让上层针对特定 error code（如 regenerate 二次确认）弹窗处理。
      if (
        errorPayload &&
        errorPayload.detail &&
        typeof errorPayload.detail === "object"
      ) {
        structured = errorPayload.detail;
        if (typeof structured.message === "string") {
          detail = structured.message;
        } else if (typeof structured.error === "string") {
          detail = structured.error;
        }
      }
    } catch (_e) {
      // Ignore parse error and use fallback message.
    }
    const err = new Error(detail);
    err.httpStatus = response.status;
    if (structured) {
      err.detail = structured;
    }
    throw err;
  }
  /* 连接已建立（HTTP 200）但还没开始读流：此刻 server 已处理完本次请求的副作用并写好 Redis
     （continue_agent 时即「剥除/删掉打断相关消息」），与 web Chat.jsx 首包流之前 refetch 同一时机。
     上层据此拉一次 canonical 对齐本地 messages，避免本地仍带打断文案 / 截断态。await 以保证对齐先于 replay。 */
  if (typeof onConnected === "function") {
    try {
      await onConnected();
    } catch (_e) {
      /* 对齐失败不阻断流式 */
    }
  }
  if (!response.body) {
    throw new Error("Runtime stream response has no body");
  }

  const reader = response.body.getReader();
  markSseConnected();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  while (true) {
    let readResult;
    try {
      readResult = await readWithIdleTimeout(reader, CHAT_V2_IDLE_TIMEOUT_MS);
    } catch (err) {
      /* server reload / 网络断开：reader.read() 抛错。AbortError 让上层处理；其他错误静默退出，
         由上层 streamChatV2SubscribeLoop 检测 completed=false 走 reconnect 分支。 */
      if (err?.name === "AbortError") throw err;
      if (err?.name === "SseIdleTimeout") {
        /* 半开死连接（后台/休眠期间上游 TCP 被回收，这边永远读不到东西也等不到 EOF）。
           不 fabricate v2_reload_pending —— 那是 server 热更新的文案，这里并没有热更新。
           静默收线交给上层按 replay_from 重订，用户至多看到一次几乎无感的续接。 */
        // eslint-disable-next-line no-console
        console.warn("[chat_v2 desktop] stream idle too long, treating as dead; will reconnect");
        try {
          reader.cancel();
        } catch (_e) {
          /* ignore */
        }
        break;
      }
      // eslint-disable-next-line no-console
      console.warn("[chat_v2 desktop] reader interrupted, will reconnect:", err?.message || err);
      /* 兜底：server 在 SIGKILL 之前来不及把 v2_reload_pending chunk 送出时，client 收不到该事件。
         reader 抛错时主动 fabricate 一个让上层 onEvent 显示 banner。 */
      try {
        onEvent({ type: "v2_reload_pending", message: "服务器热更新中，稍后将继续" });
      } catch (_e) {
        /* ignore */
      }
      break;
    }
    const { value, done } = readResult;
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
            markFirstSseEvent();
            const handled = onEvent(parsed);
            if (parsed.type === "history_revision" && parsed.before_output === true) await handled;
            if (signal?.aborted) return;
            // done 或本轮挂起等用户即收口：run 已 parked，不会再有新帧，主动 cancel reader 而非
            // 干等服务端关连接（与 streamChatV2SubscribeLoop 的 completed 判定保持同口径）。
            if (parsed.done === true || parsed.type === "suspended_awaiting_user") {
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
 * chat_v2 with auto-reconnect：第一次按 initialPayload 发（新消息 / regenerate / continue_agent），
 * 断后自动转 subscribe_only + replay_from 续上。无 initialPayload 时退化为纯 subscribe_only 模式
 * （等价于原 streamChatV2SubscribeLoop 行为）。
 *
 * onEvent 内捕获 conversation_id / v2_run.run_id 让欢迎页"创建会话 + 发首条消息"路径也能 reconnect。
 */
export async function streamChatV2SubscribeLoop(runtimeBaseUrl, init, onEvent, signal) {
  let conversation_id = String(init?.conversation_id || "").trim();
  let v2RunId = String(init?.run_id || "").trim();
  const initialPayload = init?.initialPayload || null;
  /* 仅首发（reconnectAttempt===0）连接建立后回调一次；reconnect(subscribe_only) 不再触发，
     对齐 web 的 `isContinueAgent && !isReconnect` 守卫，避免重连时重复 refetch 抖动。 */
  const onConnected = typeof init?.onConnected === "function" ? init.onConnected : null;
  let replayFrom = 0;
  for (let reconnectAttempt = 0; ; reconnectAttempt += 1) {
    if (signal?.aborted) return;
    let payload;
    if (reconnectAttempt === 0 && initialPayload) {
      payload = {
        ...(conversation_id ? { conversation_id } : {}),
        ...initialPayload,
      };
    } else {
      if (!v2RunId) {
        // eslint-disable-next-line no-console
        console.warn("[chat_v2 desktop] cannot reconnect: missing run_id");
        throw new Error("流中断且缺少 run_id，无法恢复");
      }
      if (!conversation_id) {
        // eslint-disable-next-line no-console
        console.warn("[chat_v2 desktop] cannot reconnect: missing conversation_id");
        throw new Error("流中断且缺少 conversation_id，无法恢复");
      }
      payload = {
        conversation_id,
        subscribe_only: true,
        run_id: v2RunId,
        replay_from: replayFrom,
      };
    }
    let completed = false;
    try {
      await streamChatMessage(
        runtimeBaseUrl,
        payload,
        (parsed) => {
          // 捕获 conversation_id（欢迎页创建新会话场景）+ v2_run.run_id（发完消息后由 server 推）
          if (parsed && typeof parsed === "object") {
            if (!conversation_id && typeof parsed.conversation_id === "string" && parsed.conversation_id) {
              conversation_id = parsed.conversation_id;
            }
            if (parsed.type === "v2_run" && typeof parsed.run_id === "string" && parsed.run_id) {
              v2RunId = parsed.run_id;
            }
          }
          if (parsed.type === "input_accepted") {
            onEvent(parsed);
            return; // Not a run-buffer event: do not advance its replay cursor.
          }
          const isLiveFrame =
            typeof parsed._replay_from === "number" && Number.isFinite(parsed._replay_from);
          const replayed =
            Boolean(payload.subscribe_only) &&
            !isLiveFrame &&
            parsed.type !== "conversation" &&
            parsed.type !== "v2_buffer_cursor" &&
            parsed.type !== "v2_reload_pending";
          if (isLiveFrame) {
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
          let returnEvent;
          // A historical start can outlive its worker after a server reload.
          // Resumed subscriptions render activity only from live heartbeats.
          if (!(payload.subscribe_only && parsed.type === "context_compaction_activity"
              && parsed.running === true && !isLiveFrame)) {
            returnEvent = onEvent(parsed, { replayed });
          }
          // 流终结判定：done:true，或本轮挂起等用户（suspended_awaiting_user）。后者 server 不一定
          // 附带 done:true——run 已 parked 等用户输入，再不会有新输出，但 SSE 会被服务端关闭。若不在此
          // 收口，loop 会把它当"断线"反复 reconnect（每次都 subscribe_only 重放同一挂起态 → 重跑
          // prepare_chat_stream → 重 resolve K_conv/K_agent → 重 GET conv-meta），正是 resume trace 里
          // submit 前那串重复拉取的根因。挂起即视作完成，让上层读 getSuspendedAwaitingUser() 去 park。
          if (parsed.done === true || parsed.type === "suspended_awaiting_user") completed = true;
          return returnEvent;
        },
        signal,
        reconnectAttempt === 0 ? onConnected : null,
      );
    } catch (err) {
      if (err?.name === "AbortError" || signal?.aborted) return;
      // reconnect 期间 server 还在重启，fetch 直接抛 NetworkError；当作"重试一次"
      if (reconnectAttempt === 0) throw err;
      // eslint-disable-next-line no-console
      console.warn(`[chat_v2 desktop] reconnect fetch failed (attempt ${reconnectAttempt}):`, err?.message || err);
    }
    if (signal?.aborted || completed) return;
    init?.onDisconnect?.();
    if (reconnectAttempt >= CHAT_V2_RECONNECT_MAX) {
      throw new Error("chat_v2 订阅重连次数已达上限");
    }
    // eslint-disable-next-line no-console
    console.warn(`[chat_v2 desktop] reconnecting (attempt ${reconnectAttempt + 1}) with run_id=${v2RunId}, replayFrom=${replayFrom}`);
    await new Promise((r) => setTimeout(r, CHAT_V2_RECONNECT_DELAY_MS));
  }
}
