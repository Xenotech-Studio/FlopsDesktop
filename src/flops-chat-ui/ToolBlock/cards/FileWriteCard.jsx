import React from "react";
import { parseFileToolArgs, getDefaultToolCardViewMode } from "../utils.js";
import ToolCardFrame from "../ToolCardFrame.jsx";

/** local_write_file 工具专用卡片：写入内容预览 */
export default function FileWriteCard({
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
  const fileArgs = parseFileToolArgs(block);
  const isStreaming = block.status === "pending" || block.status === "running";

  const collapsedLabel = fileArgs.pathDisplay
    ? `${block.tool_name} · ${fileArgs.pathDisplay}`
    : block.tool_name;

  const headerMain = fileArgs.pathDisplay ? (
    <span
      className="tool-card-header-filename"
      title={fileArgs.pathDisplay}
    >
      {fileArgs.pathDisplay}
    </span>
  ) : (
    <span>{block.tool_name}</span>
  );

  const setScrollRef = (el) => {
    if (!fileCardScrollRefs?.current) return;
    if (!el) {
      if (cardKey.startsWith("stream-tool-")) delete fileCardScrollRefs.current[cardKey];
      return;
    }
    if (cardKey.startsWith("stream-tool-") && isStreaming)
      fileCardScrollRefs.current[cardKey] = el;
    else if (cardKey.startsWith("stream-tool-")) delete fileCardScrollRefs.current[cardKey];
  };

  const body = fileArgs.pathDisplay ? (
    <div
      className="tool-card-body tool-card-write-preview"
      onClick={(e) => e.stopPropagation()}
      ref={setScrollRef}
    >
      {fileArgs.content ? (
        <pre className="tool-card-diff-pre">
          {fileArgs.content.length > 2000
            ? `${fileArgs.content.slice(0, 2000)}\n… (共 ${fileArgs.content.length} 字符)`
            : fileArgs.content}
        </pre>
      ) : block.status === "pending" || block.status === "running" ? (
        <span className="tool-card-body-muted">内容生成中…</span>
      ) : (
        <span className="tool-card-body-muted">无内容预览</span>
      )}
    </div>
  ) : (block.arguments || block.status === "pending" || block.status === "waiting") ? (
    <div className="tool-card-body">
      <span className="tool-card-body-muted">
        {fileArgs.pathDisplay ? "参数解析中…" : "等待参数…"}
      </span>
    </div>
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
      collapsedLabel={collapsedLabel}
      isStreaming={isStreaming}
      headerMain={headerMain}
      viewMode={viewMode}
      showResult={false}
    >
      {body}
    </ToolCardFrame>
  );
}
