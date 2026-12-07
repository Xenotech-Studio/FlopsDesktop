import { chatInstantEpoch, formatMessageTime } from "../flops-chat-ui/utils/formatMessageTime.js";
import { isRawTaskEventInRunInjection } from "../flops-chat-ui/utils/assistantTurnBoundary.js";
import { subscribeUserTimeZone } from "./timeZoneState.js";

const TICK_INTERVAL_MS = 30_000;

/**
 * 复用 flops-chat-ui 的统一时间解析与账户时区配置（与用户消息时间同源）：
 * - 30 天内展示「刚刚 / N 分钟前 / N 小时前 / N 天前」；
 * - 30 天及以上回退到与用户消息同口径的账户时区日期时间；
 * - 无法解析的输入返回空串（绝不编造时间）。
 */
export function formatReplyCompletedRelativeTime(value, nowMs = Date.now()) {
  const epoch = chatInstantEpoch(value);
  if (!Number.isFinite(epoch)) return "";
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffMs = Math.max(0, now - epoch);
  const min = Math.floor(diffMs / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  return formatMessageTime(epoch);
}

export function formatReplyCompletedAbsoluteTime(value) {
  const epoch = chatInstantEpoch(value);
  if (!Number.isFinite(epoch)) return "";
  return formatMessageTime(epoch);
}

export function replyCompletedIsoDateTime(value) {
  const epoch = chatInstantEpoch(value);
  if (!Number.isFinite(epoch)) return "";
  return new Date(epoch).toISOString();
}

function isRawUserMetaOnly(msg) {
  if (!msg || msg.role !== "user") return false;
  if (msg.isMeta === true || msg.kind === "meta") return true;
  if (typeof msg.content === "string" && msg.content.trim().startsWith("<meta>")) return true;
  return false;
}

function isRawUserInjection(msg) {
  return Boolean(msg && msg.role === "user" && msg.arrival === "injection");
}

function isRawTaskEvent(msg) {
  return Boolean(msg && msg.role === "user" && msg.kind === "task_event");
}

function isRawTaskEventInjection(rawMessages, index, assistantGroup) {
  return isRawTaskEventInRunInjection(rawMessages, index, assistantGroup);
}

/**
 * 与 rawMessagesToLocal 保持完全一致的 assistant 分组与 run_id 切分规则，
 * 建立「窗口内原始下标 -> 该组起始 rawIndex（对应本地消息 _key）」映射。
 */
function mapWindowRawOffsetToGroupStartKey(rawMessages) {
  const rawOffsetToGroupKey = new Map();
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return rawOffsetToGroupKey;

  let assistantGroup = [];
  let groupStartRawIndex = -1;

  function flushAssistantGroup() {
    if (assistantGroup.length === 0) return;
    const hasRenderable = assistantGroup.some(
      ({ msg }) =>
        msg.role === "assistant" ||
        (msg.role === "user" && (isRawUserInjection(msg) || isRawTaskEvent(msg))),
    );
    if (hasRenderable && groupStartRawIndex >= 0) {
      for (const { rawIndex } of assistantGroup) {
        rawOffsetToGroupKey.set(rawIndex, groupStartRawIndex);
      }
    }
    assistantGroup = [];
    groupStartRawIndex = -1;
  }

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i];
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "system") continue;
    if (msg.role === "user") {
      if (isRawUserInjection(msg) && assistantGroup.length > 0) {
        assistantGroup.push({ msg, rawIndex: i });
        continue;
      }
      if (isRawTaskEvent(msg)) {
        if (isRawTaskEventInjection(rawMessages, i, assistantGroup) && assistantGroup.length > 0) {
          assistantGroup.push({ msg, rawIndex: i });
          continue;
        }
        flushAssistantGroup();
        continue;
      }
      if (isRawUserMetaOnly(msg)) continue;
      flushAssistantGroup();
      continue;
    }
    if (msg.role === "assistant" || msg.role === "tool") {
      if (msg.role === "assistant" && assistantGroup.length > 0 && msg.run_id != null) {
        const gr = assistantGroup.find((x) => x.msg.role === "assistant" && x.msg.run_id != null);
        if (gr && String(gr.msg.run_id) !== String(msg.run_id)) {
          flushAssistantGroup();
        }
      }
      if (assistantGroup.length === 0) groupStartRawIndex = i;
      assistantGroup.push({ msg, rawIndex: i });
    }
  }
  flushAssistantGroup();
  return rawOffsetToGroupKey;
}

/**
 * 将服务端 usage_runs[].completed_at 精确映射到本地渲染列表的 assistant 下标。
 *
 * 口径原则：
 * 1. 仅采信可解析的真实 completed_at（由服务端 _finish_run 在回合收尾写入），绝不回退到用户发送时间或客户端猜测；
 * 2. 优先按 run_id 精确匹配（跨窗口分页、流式刚结束尚未 hydrate、多轮/续跑/重答均零错位）；
 * 3. 仅对「continue_agent 原地续写」或「历史无 run_id 的老消息」允许按 last_message_index - viewStart 回退，
 *    且禁止非 continue_agent 的旧 run_id 覆盖已有不同 run_id 的消息（防重答后串旧时间）。
 */
export function resolveCompletedAtByAssistantIdx({
  messages,
  rawServerMessages,
  usageRuns,
  viewStart = 0,
}) {
  const out = {};
  if (!Array.isArray(messages) || messages.length === 0) return out;
  if (!Array.isArray(usageRuns) || usageRuns.length === 0) return out;

  const runIdToLocalIdx = new Map();
  const groupKeyToLocalIdx = new Map();
  for (let idx = 0; idx < messages.length; idx++) {
    const m = messages[idx];
    if (!m || m.role !== "assistant") continue;
    const rid = m.run_id != null ? String(m.run_id).trim() : "";
    if (rid) runIdToLocalIdx.set(rid, idx);
    if (typeof m._key === "number" && Number.isFinite(m._key)) {
      groupKeyToLocalIdx.set(m._key, idx);
    }
  }

  const rawOffsetToGroupKey = mapWindowRawOffsetToGroupStartKey(rawServerMessages);
  const windowOffset = Number.isFinite(viewStart) ? viewStart : 0;

  for (const run of usageRuns) {
    if (!run || typeof run !== "object") continue;
    const completedAt = typeof run.completed_at === "string" ? run.completed_at.trim() : "";
    if (!completedAt || !Number.isFinite(chatInstantEpoch(completedAt))) continue;

    const rid = run.run_id != null ? String(run.run_id).trim() : "";
    if (rid && runIdToLocalIdx.has(rid)) {
      out[runIdToLocalIdx.get(rid)] = completedAt;
      continue;
    }

    const rawIdx = run.last_message_index;
    if (typeof rawIdx !== "number" || !Number.isInteger(rawIdx) || rawIdx < 0) continue;
    const localRawIdx = rawIdx - windowOffset;
    if (!rawOffsetToGroupKey.has(localRawIdx)) continue;
    const groupKey = rawOffsetToGroupKey.get(localRawIdx);
    const localIdx = groupKeyToLocalIdx.get(groupKey);
    if (localIdx == null) continue;
    const targetMsg = messages[localIdx];
    if (!targetMsg || targetMsg.role !== "assistant") continue;

    const targetRid = targetMsg.run_id != null ? String(targetMsg.run_id).trim() : "";
    if (targetRid && run.continue_agent !== true) {
      // 目标消息已有自己的 run_id，不允许非 continue_agent 的其他 run_id 覆盖
      continue;
    }
    out[localIdx] = completedAt;
  }

  return out;
}

// ── 轻量共享时钟：所有 ReplyCompletedTime 共用一个 30s 定时器 + 切回前台/时区切换立即刷新 ──
const clockListeners = new Set();
let clockSnapshot = `${Math.floor(Date.now() / TICK_INTERVAL_MS)}:0`;
let clockTimer = null;
let tzUnsubscribe = null;
let tzRevision = 0;

function emitClockTick() {
  const next = `${Math.floor(Date.now() / TICK_INTERVAL_MS)}:${tzRevision}`;
  if (next === clockSnapshot) return;
  clockSnapshot = next;
  for (const listener of clockListeners) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

function handleVisibilityOrFocus() {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  emitClockTick();
}

function startSharedClock() {
  if (clockTimer != null) return;
  clockSnapshot = `${Math.floor(Date.now() / TICK_INTERVAL_MS)}:${tzRevision}`;
  if (typeof window !== "undefined") {
    clockTimer = window.setInterval(emitClockTick, TICK_INTERVAL_MS);
    window.addEventListener("focus", handleVisibilityOrFocus);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityOrFocus);
  }
  tzUnsubscribe = subscribeUserTimeZone(() => {
    tzRevision += 1;
    emitClockTick();
  });
}

function stopSharedClock() {
  if (clockTimer != null && typeof window !== "undefined") {
    window.clearInterval(clockTimer);
    window.removeEventListener("focus", handleVisibilityOrFocus);
  }
  clockTimer = null;
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleVisibilityOrFocus);
  }
  if (tzUnsubscribe) {
    tzUnsubscribe();
    tzUnsubscribe = null;
  }
}

export function subscribeRelativeTimeClock(listener) {
  if (typeof listener !== "function") return () => {};
  clockListeners.add(listener);
  if (clockListeners.size === 1) startSharedClock();
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) stopSharedClock();
  };
}

export function getRelativeTimeClockSnapshot() {
  return clockSnapshot;
}
