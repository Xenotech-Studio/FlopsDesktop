import { refKindIcon } from "../flops-chat-ui/refKindIcon.js";
import React from "react";

/**
 * 待发送 flops_refs chip 行。三个桌面 composer 站点共用。
 * - items: useComposerRefs 的 pendingRefs（{ key, label, subtitle, isPointer }[]）
 * - onRemove(key): × 时回调，清掉 chip 并同步清掉 textarea 里首个匹配 mention_text
 * - 不渲染（return null）当 items 为空，避免空容器影响垂直布局
 */
export default function ComposerRefChipRow({ items, onRemove }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div className="ref-chip-row" role="list" aria-label="待发送引用">
      {items.map((item) => (
        <div
          key={item.key}
          className={`ref-chip${item.isPointer ? " ref-chip--pointer" : " ref-chip--excerpt"}`}
          role="listitem"
        >
          <span className="ref-chip__icon" aria-hidden="true">
            {refKindIcon(item.kind)}
          </span>
          <span className="ref-chip__title">{item.label}</span>
          <span className="ref-chip__sub">{item.subtitle}</span>
          <button
            type="button"
            className="ref-chip__remove"
            onClick={() => onRemove?.(item.key)}
            aria-label="移除引用"
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
