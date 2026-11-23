import React, { useSyncExternalStore } from "react";
import UsageHoverTooltip from "../flops-chat-ui/UsageHoverTooltip.jsx";
import {
  formatReplyCompletedAbsoluteTime,
  formatReplyCompletedRelativeTime,
  getRelativeTimeClockSnapshot,
  replyCompletedIsoDateTime,
  subscribeRelativeTimeClock,
} from "../utils/replyCompletionTime.js";

/**
 * 回复末尾操作栏的回合结束相对时间：
 * - 悬停/聚焦背景反馈与左侧操作按钮一致；
 * - 复用 UsageHoverTooltip（portal + viewportAware）无延迟自绘具体结束时间，不叠加原生 title；
 * - 通过模块级共享时钟定时刷新，不触发消息正文或列表重渲染。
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
  const absoluteText = formatReplyCompletedAbsoluteTime(timestamp);
  const isoDateTime = replyCompletedIsoDateTime(timestamp);
  const timeEl = <time dateTime={isoDateTime || undefined}>{label}</time>;

  if (!absoluteText) {
    return <span className="markdown-reply-completed-time">{timeEl}</span>;
  }

  return (
    <UsageHoverTooltip
      content={`工作完成于：${absoluteText}`}
      className="markdown-reply-completed-time"
      panelClassName="reply-completed-time-tooltip"
      placement="above"
      align="start"
      showDelayMs={0}
      hideDelayMs={0}
      viewportAware
      openOnFocus
    >
      {timeEl}
    </UsageHoverTooltip>
  );
}
