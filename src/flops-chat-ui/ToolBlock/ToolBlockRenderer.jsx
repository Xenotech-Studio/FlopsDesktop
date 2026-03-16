import React from "react";
import { getToolCard } from "./registry.js";
import DefaultToolCard from "./DefaultToolCard.jsx";

export default function ToolBlockRenderer({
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
  const CustomCard = getToolCard(block.tool_name);
  if (CustomCard) {
    return (
      <CustomCard
        block={block}
        cardKey={cardKey}
        conversationId={conversationId}
        toolCardViewMode={toolCardViewMode}
        setToolCardMode={setToolCardMode}
        stickyExpandVisibleByKey={stickyExpandVisibleByKey}
        fileCardScrollRefs={fileCardScrollRefs}
        onSafetyDecision={onSafetyDecision}
        submittingSafetyReviewId={submittingSafetyReviewId}
      />
    );
  }
  return (
    <DefaultToolCard
      block={block}
      cardKey={cardKey}
      conversationId={conversationId}
      toolCardViewMode={toolCardViewMode}
      setToolCardMode={setToolCardMode}
      stickyExpandVisibleByKey={stickyExpandVisibleByKey}
      fileCardScrollRefs={fileCardScrollRefs}
      onSafetyDecision={onSafetyDecision}
      submittingSafetyReviewId={submittingSafetyReviewId}
    />
  );
}
