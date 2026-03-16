import React from "react";
import { parseFileToolArgs, getDefaultToolCardViewMode } from "../utils.js";
import ToolCardFrame from "../ToolCardFrame.jsx";

/** local_edit_file 工具专用卡片：双栏替换前/替换后 */
export default function FileEditCard({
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

  const headerMain = (
    <>
      {fileArgs.pathDisplay ? (
        <>
          <span
            className="tool-card-header-filename"
            title={fileArgs.pathDisplay}
          >
            {fileArgs.pathDisplay}
          </span>
          {(fileArgs.oldString || fileArgs.newString) ? (
            <span className="tool-card-header-edit-summary">
              被替换:{" "}
              {fileArgs.oldString
                ? fileArgs.oldString.includes("\n")
                  ? `${fileArgs.oldString.split("\n")[0].slice(0, 40)}…`
                  : fileArgs.oldString.slice(0, 40)
                : "(空)"}
              {fileArgs.oldString.length > 40 || fileArgs.oldString.includes("\n")
                ? "…"
                : ""}
            </span>
          ) : null}
        </>
      ) : (
        <span>{block.tool_name}</span>
      )}
    </>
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

  const body =
    fileArgs.oldString || fileArgs.newString ? (
      <div
        className="tool-card-body tool-card-diff"
        onClick={(e) => e.stopPropagation()}
        ref={setScrollRef}
      >
        <div className="tool-card-diff-side tool-card-diff-old">
          <div className="tool-card-diff-label">替换前</div>
          <pre className="tool-card-diff-pre">{fileArgs.oldString || "(无)"}</pre>
        </div>
        <div className="tool-card-diff-side tool-card-diff-new">
          <div className="tool-card-diff-label">替换后</div>
          <pre className="tool-card-diff-pre">{fileArgs.newString || "(空)"}</pre>
        </div>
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
