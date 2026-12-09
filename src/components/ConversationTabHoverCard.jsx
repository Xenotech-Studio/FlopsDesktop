import { CLOUD_KIND, cloudTaskPresentation } from '../flops-chat-ui/backgroundTasks.js';
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Lock, LockOpen } from "lucide-react";
import { useBrowserOcclusionClaim } from "../lib/browserOcclusionRegistry.js";
import { anyCobrowserAnchorOverlaps } from "../lib/nativeViewportVisibility.js";
import { formatUserDateTime, parseUserInstantEpoch } from "../utils/userTime.js";

function formatLastActive(iso) {
  return formatUserDateTime(iso, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }) || "暂无活动记录";
}

function formatTaskElapsed(startedAt, now) {
  const start = parseUserInstantEpoch(startedAt);
  if (Number.isNaN(start)) return "运行中";
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `已运行 ${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `已运行 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `已运行 ${hours} 小时${remainingMinutes ? ` ${remainingMinutes} 分钟` : ""}`;
}

export default function ConversationTabHoverCard({ conversation, coreApi, tasks, unread, streaming, now, style }) {
  const cardRef = useRef(null);
  const [encrypted, setEncrypted] = useState(null);
  const conversationId = conversation?.id;
  useEffect(() => {
    if (!conversationId || !coreApi?.getConversationMeta) return undefined;
    let cancelled = false;
    setEncrypted(null);
    coreApi.getConversationMeta(conversationId).then((result) => {
      const value = result?.conversation?.encrypted;
      if (!cancelled && result?.ok === true && typeof value === "boolean") {
        setEncrypted(value);
      }
    }).catch(() => {
      // 元数据不可用时保持未知。
    });
    return () => { cancelled = true; };
  }, [coreApi, conversationId]);
  // 卡片本身 pointer-events:none（见 ChatTab.jsx 注释），nativeViewportVisibility 的
  // elementsFromPoint 探测天生看不见它——压没压在内建浏览器上改由这里主动量、主动认领
  // （见 browserOcclusionRegistry.js）。无重叠时 overlapsCobrowser 恒 false，零成本。
  const [overlapsCobrowser, setOverlapsCobrowser] = useState(false);
  useLayoutEffect(() => {
    const card = cardRef.current;
    const reposition = () => {
      const { width, height } = card.getBoundingClientRect();
      card.style.left = `${Math.max(8, Math.min(style.left, window.innerWidth - width - 8))}px`;
      card.style.top = `${Math.max(8, Math.min(style.top, window.innerHeight - height - 8))}px`;
      setOverlapsCobrowser(anyCobrowserAnchorOverlaps(card.getBoundingClientRect()));
    };
    reposition();
    const observer = new ResizeObserver(reposition);
    observer.observe(card);
    window.addEventListener("resize", reposition);
    // cobrowser 锚点可能因与本卡片无关的操作（侧边栏切换等）挪动/变尺寸；卡片存活期通常
    // 只有几秒，轮询兜底的代价可忽略不计（与 browserOcclusionRegistry 已接受的取舍一致）。
    const poll = window.setInterval(reposition, 300);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", reposition);
      window.clearInterval(poll);
    };
  }, [style.left, style.top]);
  useBrowserOcclusionClaim(overlapsCobrowser);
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
  const title = conversation?.title || "新对话";
  const EncryptionIcon = encrypted ? Lock : LockOpen;
  const encryptionLabel = encrypted ? "端到端加密" : "未端到端加密";
  return (
    <section
      ref={cardRef}
      role="tooltip"
      className="conversation-tab-hover-card"
      style={style}
      aria-label={encrypted === null ? `${title}详情` : `${title}详情，${encryptionLabel}`}
    >
      <div className="conversation-tab-hover-title">
        <span className="conversation-tab-hover-title-text">{title}</span>
        {encrypted !== null ? (
          <EncryptionIcon className="conversation-tab-hover-encryption" size={14} aria-hidden="true" />
        ) : null}
      </div>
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
              <span className="conversation-tab-hover-task-icon" aria-label="有未完成后台任务">↻</span>
              <span className="conversation-tab-hover-task-name">{task.description || `后台任务 ${task.id.slice(0, 8)}`}</span>
              <span className="conversation-tab-hover-task-meta" title={task.kind === CLOUD_KIND ? cloudTaskPresentation(task).detail : undefined}>{task.kind === CLOUD_KIND ? cloudTaskPresentation(task).label : formatTaskElapsed(task.startedAt, now)}</span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
