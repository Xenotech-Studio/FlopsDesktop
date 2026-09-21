import React, { useLayoutEffect, useRef } from "react";

function formatLastActive(iso) {
  if (!iso) return "暂无活动记录";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "暂无活动记录";
  return date.toLocaleString("zh-CN", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatTaskElapsed(startedAt, now) {
  const start = Date.parse(String(startedAt || ""));
  if (Number.isNaN(start)) return "运行中";
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `已运行 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `已运行 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `已运行 ${hours} 小时${remainingMinutes ? ` ${remainingMinutes} 分钟` : ""}`;
}

export default function ConversationTabHoverCard({ conversation, tasks, unread, streaming, now, style }) {
  const cardRef = useRef(null);
  useLayoutEffect(() => {
    const card = cardRef.current;
    const reposition = () => {
      const { width, height } = card.getBoundingClientRect();
      card.style.left = `${Math.max(8, Math.min(style.left, window.innerWidth - width - 8))}px`;
      card.style.top = `${Math.max(8, Math.min(style.top, window.innerHeight - height - 8))}px`;
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(card);
    window.addEventListener("resize", reposition);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [style.left, style.top]);
  let preview = typeof conversation?.preview === "string" ? conversation.preview.trim() : "";
  // 兼容旧服务端已截成 80 字符的工具结果，以及尚未解密的占位符。
  if (/^\{\s*"ok"\s*:/.test(preview) || preview === "[encrypted preview]") preview = "";
  if ([...preview.replace(/\s/g, "")].length <= 4) preview = "";
  try {
    const payload = JSON.parse(preview);
    if (payload && typeof payload === "object" && Object.hasOwn(payload, "ok")) preview = "";
  } catch { /* 普通正文或截断文本 */ }
  let overall = typeof conversation?.summary_overall === "string"
    ? conversation.summary_overall.trim()
    : "";
  let latest = typeof conversation?.summary_latest === "string"
    ? conversation.summary_latest.trim()
    : "";
  // 概括字段解密失败时保留服务端哨兵：别把密文占位符原样糊用户脸上，退化到 preview。
  if (overall === "[encrypted summary_overall]") overall = "";
  if (latest === "[encrypted summary_latest]") latest = "";
  return (
    <section
      ref={cardRef}
      role="tooltip"
      className="conversation-tab-hover-card"
      style={style}
      aria-label={`${conversation?.title || "新对话"}详情`}
    >
      <div className="conversation-tab-hover-title">{conversation?.title || "新对话"}</div>
      {overall || latest ? (
        <div className="conversation-tab-hover-summary">
          {overall ? <div className="conversation-tab-hover-summary-overall">{overall}</div> : null}
          {latest ? <div className="conversation-tab-hover-summary-latest">· {latest}</div> : null}
        </div>
      ) : (preview ? <div className="conversation-tab-hover-preview">{preview}</div> : null)}
      <div className="conversation-tab-hover-meta">
        <span>最后活跃 {formatLastActive(conversation?.updated_at)}</span>
        {unread ? <span className="conversation-tab-hover-unread">有未读消息</span> : null}
        {streaming ? <span>正在生成回复</span> : null}
      </div>
      {tasks.length > 0 ? (
        <div className="conversation-tab-hover-tasks">
          {tasks.map((task) => (
            <div className="conversation-tab-hover-task" key={task.id}>
              <span className="conversation-tab-hover-task-icon" aria-label="后台任务运行中">↻</span>
              <span className="conversation-tab-hover-task-name">{task.description || `后台任务 ${task.id.slice(0, 8)}`}</span>
              <span className="conversation-tab-hover-task-meta">{formatTaskElapsed(task.startedAt, now)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
