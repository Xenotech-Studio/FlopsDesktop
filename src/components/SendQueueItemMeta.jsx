import { ConversationRefChip } from "../flops-chat-ui/ConversationReferences.jsx";
import { isConversationRef } from "../flops-chat-ui/conversationReferences.js";
import React from "react";
import { describeRefChip } from "../utils/chatRefs.js";

/**
 * 待发队列条目的「引用 + 附件」紧凑行。
 * - refs: 条目 metadata.flops_refs 的完整 RefData 数组（只读，无 × ——移除只能整条删）
 * - attachments: 从 content 数组抽出的 [{ kind: "image"|"file", url, name }]
 *
 * 视觉沿用 composer 的 .ref-chip（同 ComposerRefChipRow / 历史气泡 inline pill），
 * 再压一档尺寸（.ref-chip--queue）：队列条目是小行，不是完整消息。
 */
export default function SendQueueItemMeta({ refs, attachments }) {
  const refList = Array.isArray(refs) ? refs.filter((r) => r && typeof r === "object") : [];
  const attList = Array.isArray(attachments) ? attachments.filter((a) => a && a.url) : [];
  if (refList.length === 0 && attList.length === 0) return null;
  return (
    <div className="send-queue-meta">
      {attList.map((att, i) =>
        att.kind === "image" ? (
          <img
            key={`a-${i}`}
            src={att.url}
            alt=""
            className="send-queue-thumb"
            title={att.name || "图片"}
            loading="lazy"
          />
        ) : (
          <span key={`a-${i}`} className="ref-chip ref-chip--queue" title={att.name || "附件"}>
            <span className="ref-chip__icon" aria-hidden="true">
              📎
            </span>
            <span className="ref-chip__title">{att.name || "附件"}</span>
          </span>
        ),
      )}
      {refList.map((ref, i) => {
        if (isConversationRef(ref)) return <ConversationRefChip key={ref.key || `r-${i}`} refData={ref} />;
        const { fullTitle, label, subtitle, isPointer, icon } = describeRefChip(ref);
        return (
          <span
            key={ref.key || `r-${i}`}
            className={`ref-chip ref-chip--queue${isPointer ? " ref-chip--pointer" : " ref-chip--excerpt"}`}
            title={`${fullTitle} · ${subtitle}`}
          >
            <span className="ref-chip__icon" aria-hidden="true">
              {icon}
            </span>
            <span className="ref-chip__title">{label}</span>
            <span className="ref-chip__sub">{subtitle}</span>
          </span>
        );
      })}
    </div>
  );
}
