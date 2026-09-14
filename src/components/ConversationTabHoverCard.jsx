import React from "react";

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
  const preview = typeof conversation?.preview === "string" ? conversation.preview.trim() : "";
  return (
    <section
      className="conversation-tab-hover-card"
      style={style}
      aria-label={`${conversation?.title || "新对话"}详情`}
    >
      <div className="conversation-tab-hover-title">{conversation?.title || "新对话"}</div>
      {preview ? <div className="conversation-tab-hover-preview">{preview}</div> : null}
      <div className="conversation-tab-hover-meta">
        <span>最后活跃 {formatLastActive(conversation?.updated_at)}</span>
        {unread ? <span className="conversation-tab-hover-unread">有未读消息</span> : null}
        {streaming ? <span>正在生成回复</span> : null}
      </div>
      {tasks.length > 0 ? (
        <div className="conversation-tab-hover-tasks">
          <div className="conversation-tab-hover-tasks-heading">后台任务 · {tasks.length} 个运行中</div>
          {tasks.map((task) => (
            <div className="conversation-tab-hover-task" key={task.id}>
              <div className="conversation-tab-hover-task-name" title={task.description || task.id}>
                {task.description || `后台任务 ${task.id.slice(0, 8)}`}
              </div>
              <div className="conversation-tab-hover-task-meta">
                <span>{task.status === "running" ? "运行中" : task.status || "运行中"}</span>
                <span>{formatTaskElapsed(task.startedAt, now)}</span>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
