import React from "react";
import "./ChatSkeleton.css";

/**
 * 聊天加载骨架屏：在「数据还没到」的时刻占位（首次打开拉首屏消息）。
 * 按真实气泡布局错落排列——assistant 左侧多行、user 右侧短行，柔和圆角 + 流动 shimmer。
 * 纯展示、aria-hidden，不参与交互/朗读。
 */
const PATTERN = [
  { role: "assistant", lines: [98, 94, 72] },
  { role: "user", lines: [52, 30] },
  { role: "assistant", lines: [96, 99, 90, 64] },
  { role: "user", lines: [40] },
  { role: "assistant", lines: [97, 82] },
  { role: "user", lines: [48, 26] },
];

/** 上滚占位：固定「右1 + 左3」一段对话剪影，代表「上面还有更早历史」。高度恒定，不随加载增减。 */
const OLDER_PATTERN = [
  { role: "assistant", lines: [96, 88, 66] },
  { role: "user", lines: [46] },
  { role: "assistant", lines: [98, 80] },
  { role: "assistant", lines: [95, 90, 70] },
];

/** 文档骨架：标题 + 副标题 + 若干段落（夹小标题），模拟 CoWriter 文档区，等文档水合时占位。 */
const DOC_PARAS = [
  [98, 94, 96, 82],
  [96, 90, 99, 88, 70],
  [94, 98, 84],
];

/** 文档目录侧栏骨架：一列深浅不一、带缩进的条目，模拟文档树。 */
const TREE_ITEMS = [92, 70, 78, 58, 84, 64, 74, 52, 88, 66];

export default function ChatSkeleton({ variant = "boot", count }) {
  if (variant === "tree") {
    return (
      <div className="chat-skeleton chat-skeleton--tree" aria-hidden="true">
        {TREE_ITEMS.map((w, i) => (
          <div
            key={i}
            className="chat-skeleton-line chat-skeleton-tree-item"
            style={{ width: `${w}%`, marginLeft: i % 3 === 2 ? "16px" : 0 }}
          />
        ))}
      </div>
    );
  }
  if (variant === "doc") {
    return (
      <div className="chat-skeleton chat-skeleton--doc" aria-hidden="true">
        <div className="chat-skeleton-doc-title" />
        <div className="chat-skeleton-doc-meta" />
        {DOC_PARAS.map((para, pi) => (
          <React.Fragment key={pi}>
            {pi > 0 ? (
              <div
                className="chat-skeleton-doc-head"
                style={{ width: pi === 2 ? "30%" : "44%" }}
              />
            ) : null}
            <div className="chat-skeleton-doc-para">
              {para.map((w, i) => (
                <div key={i} className="chat-skeleton-line" style={{ width: `${w}%` }} />
              ))}
            </div>
          </React.Fragment>
        ))}
      </div>
    );
  }
  const base = variant === "older" ? OLDER_PATTERN : PATTERN;
  const n = count ?? base.length;
  const items = [];
  for (let i = 0; i < n; i += 1) items.push(base[i % base.length]);
  return (
    <div className={`chat-skeleton chat-skeleton--${variant}`} aria-hidden="true">
      {items.map((it, i) => (
        <div key={i} className={`chat-skeleton-row chat-skeleton-row--${it.role}`}>
          <div className="chat-skeleton-bubble">
            {it.role === "assistant" ? <div className="chat-skeleton-pill" /> : null}
            {it.lines.map((w, j) => (
              <div key={j} className="chat-skeleton-line" style={{ width: `${w}%` }} />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
