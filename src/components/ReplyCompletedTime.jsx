import React, { useSyncExternalStore } from "react";
import {
  formatReplyCompletedAbsoluteTime,
  formatReplyCompletedRelativeTime,
  getRelativeTimeClockSnapshot,
  replyCompletedIsoDateTime,
  subscribeRelativeTimeClock,
} from "../utils/replyCompletionTime.js";

/**
 * 回复末尾操作栏的回合结束相对时间（位于操作按钮之后，样式与用户消息时间一致，悬停展示账户时区完整时间）。
 * 通过模块级共享时钟定时刷新，不触发消息正文或列表重渲染。
 */
export default function ReplyCompletedTime({ timestamp, nowMs }) {
  useSyncExternalStore(
    subscribeRelativeTimeClock,
    getRelativeTimeClockSnapshot,
    getRelativeTimeClockSnapshot,
  );
  if (timestamp == null || timestamp === "") return null;
  const label = formatReplyCompletedRelativeTime(timestamp, nowMs);
  if (!label) return null;
  const absoluteTitle = formatReplyCompletedAbsoluteTime(timestamp);
  const isoDateTime = replyCompletedIsoDateTime(timestamp);
  return (
    <time
      className="markdown-reply-completed-time"
      dateTime={isoDateTime || undefined}
      title={absoluteTitle || undefined}
    >
      {label}
    </time>
  );
}
