import React from "react";
import { getDefaultToolCardViewMode } from "./utils.js";
import ToolCardFrame from "./ToolCardFrame.jsx";

/** 未注册自定义卡片的工具使用的默认卡片：仅展示 tool_name、args、result */
export default function DefaultToolCard({
  block,
  cardKey,
  conversationId,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  onSafetyDecision,
  submittingSafetyReviewId,
}) {
  const viewMode = toolCardViewMode[cardKey] ?? getDefaultToolCardViewMode(block.tool_name);

  const body = block.arguments ? (
    <div className="tool-card-body">args: {String(block.arguments)}</div>
  ) : null;

  return (
    <ToolCardFrame
      block={block}
      cardKey={cardKey}
      conversationId={conversationId}
      setToolCardMode={setToolCardMode}
      stickyExpandVisibleByKey={stickyExpandVisibleByKey}
      fileCardScrollRefs={fileCardScrollRefs}
      onSafetyDecision={onSafetyDecision}
      submittingSafetyReviewId={submittingSafetyReviewId}
      collapsedLabel={block.tool_name}
      isStreaming={false}
      headerMain={<span>{block.tool_name}</span>}
      viewMode={viewMode}
      showResult={true}
    >
      {body}
    </ToolCardFrame>
  );
}
