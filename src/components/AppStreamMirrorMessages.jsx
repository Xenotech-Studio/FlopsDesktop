import React, { memo, useMemo } from "react";
import {
  mergeDocumentBlocks,
  MarkdownContent,
  ToolBlockRenderer,
  UserMessageBubbleRow,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";

function arePropsEqual(prev, next) {
  return (
    prev.chatBottomRef === next.chatBottomRef &&
    prev.messages === next.messages &&
    prev.loading === next.loading &&
    prev.streamStatus === next.streamStatus &&
    prev.currentAssistantBlocks === next.currentAssistantBlocks &&
    prev.streamingText === next.streamingText &&
    prev.conversationId === next.conversationId &&
    prev.editingUserAfterIndex === next.editingUserAfterIndex &&
    prev.setEditingUserAfterIndex === next.setEditingUserAfterIndex &&
    prev.toolCardViewMode === next.toolCardViewMode &&
    prev.setToolCardMode === next.setToolCardMode &&
    prev.stickyExpandVisibleByKey === next.stickyExpandVisibleByKey &&
    prev.fileCardScrollRefs === next.fileCardScrollRefs &&
    prev.submittingSafetyReviewId === next.submittingSafetyReviewId &&
    prev.requestRegenerate === next.requestRegenerate &&
    prev.requestSafetyDecision === next.requestSafetyDecision &&
    prev.userMessageRegenDisabled === next.userMessageRegenDisabled
  );
}

function AppStreamMirrorMessagesInner({
  chatBottomRef,
  messages,
  loading,
  streamStatus,
  currentAssistantBlocks,
  streamingText,
  conversationId,
  editingUserAfterIndex,
  setEditingUserAfterIndex,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  submittingSafetyReviewId,
  requestRegenerate,
  requestSafetyDecision,
  userMessageRegenDisabled,
}) {
  const streamBlocks = useMemo(() => {
    if (currentAssistantBlocks.length > 0) return mergeDocumentBlocks(currentAssistantBlocks);
    if (streamingText) return mergeDocumentBlocks([{ type: "text", content: streamingText }]);
    return [];
  }, [currentAssistantBlocks, streamingText]);

  return (
    <div className="chat-area">
      <div className="chat-area-scroll">
        <div className="chat-area-scroll-inner">
        {messages.length === 0 ? (
          <div className="empty">No messages yet. Start with a greeting.</div>
        ) : (
          (() => {
            const lastMsg = messages[messages.length - 1];
            const showNoAssistantReplyHint = !loading && lastMsg?.role === "user";
            const noReplyAfterUserIndex = showNoAssistantReplyHint
              ? messages.filter((m) => m.role === "user").length - 1
              : -1;
            let lastAssistantIdx = -1;
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i].role === "assistant") {
                lastAssistantIdx = i;
                break;
              }
            }
            return (
              <>
                {messages.map((msg, idx) => {
                  if (msg.role === "error") {
                    const afterUserIndexErr = messages.slice(0, idx).filter((m) => m.role === "user").length - 1;
                    return (
                      <div key={`${msg.role}-${idx}`} className="chat-error-item">
                        <p className="error-message">{msg.content}</p>
                        {afterUserIndexErr >= 0 ? (
                          <div className="markdown-content-toolbar markdown-content-toolbar-end">
                            <button
                              type="button"
                              className="markdown-regenerate-btn"
                              onClick={() => requestRegenerate(afterUserIndexErr)}
                              disabled={!conversationId || loading}
                              title="重新回答"
                              aria-label="重新回答"
                            >
                              <svg
                                width="16"
                                height="16"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                aria-hidden="true"
                              >
                                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                                <path d="M3 3v5h5" />
                              </svg>
                            </button>
                          </div>
                        ) : null}
                      </div>
                    );
                  }
                  if (msg.role === "user") {
                    const afterUserIndex = messages.slice(0, idx + 1).filter((m) => m.role === "user").length - 1;
                    return (
                      <UserMessageBubbleRow
                        key={`user-${idx}`}
                        content={msg.content}
                        metadata={msg.metadata}
                        afterUserIndex={afterUserIndex}
                        requestRegenerate={requestRegenerate}
                        regenDisabled={userMessageRegenDisabled}
                        editingActive={editingUserAfterIndex === afterUserIndex}
                        onRequestEdit={() => setEditingUserAfterIndex(afterUserIndex)}
                        onDismissEdit={() => setEditingUserAfterIndex(null)}
                      />
                    );
                  }
                  const isLastAssistant = idx === lastAssistantIdx;
                  const afterUserIndex =
                    msg.role === "assistant"
                      ? messages.slice(0, idx).filter((m) => m.role === "user").length - 1
                      : -1;
                  const lastTextBlockIdx =
                    msg.role === "assistant" && msg.blocks?.length
                      ? (() => {
                          let last = -1;
                          msg.blocks.forEach((b, i) => {
                            if (b.type === "text") last = i;
                          });
                          return last;
                        })()
                      : -1;
                  return (
                    <div key={`${msg.role}-${idx}`} className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <span className="bubble-role">Flops</span>
                        {msg.blocks && msg.blocks.length > 0 ? (
                          <>
                            <div className="tool-cards-wrap">
                              {msg.blocks.map((block, blockIdx) =>
                                block.type === "text" ? (
                                  <div key={`msg-text-${idx}-${blockIdx}`} className="assistant-text-block">
                                    <MarkdownContent
                                      text={block.content}
                                      showCopyButton={isLastAssistant && blockIdx === lastTextBlockIdx}
                                      showRegenerateButton={blockIdx === lastTextBlockIdx}
                                      onRegenerate={
                                        afterUserIndex >= 0 ? () => requestRegenerate(afterUserIndex) : undefined
                                      }
                                      regenerateDisabled={!conversationId || loading}
                                    />
                                  </div>
                                ) : block.type === "document_block" ? (
                                  <DocumentBlockWrap key={`msg-doc-${idx}-${blockIdx}`} block={block} />
                                ) : (
                                  <ToolBlockRenderer
                                    key={`msg-tool-${idx}-${blockIdx}`}
                                    block={block}
                                    cardKey={`mirror-msg-tool-${idx}-${blockIdx}`}
                                    conversationId={conversationId}
                                    toolCardViewMode={toolCardViewMode}
                                    setToolCardMode={setToolCardMode}
                                    stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                                    fileCardScrollRefs={fileCardScrollRefs}
                                    onSafetyDecision={requestSafetyDecision}
                                    submittingSafetyReviewId={submittingSafetyReviewId}
                                  />
                                ),
                              )}
                            </div>
                            {lastTextBlockIdx === -1 && afterUserIndex >= 0 ? (
                              <div className="markdown-content-toolbar markdown-content-toolbar-end">
                                <button
                                  type="button"
                                  className="markdown-regenerate-btn"
                                  onClick={() => requestRegenerate(afterUserIndex)}
                                  disabled={!conversationId || loading}
                                  title="重新回答"
                                  aria-label="重新回答"
                                >
                                  <svg
                                    width="16"
                                    height="16"
                                    viewBox="0 0 24 24"
                                    fill="none"
                                    stroke="currentColor"
                                    strokeWidth="2"
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    aria-hidden="true"
                                  >
                                    <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                                    <path d="M3 3v5h5" />
                                  </svg>
                                </button>
                              </div>
                            ) : null}
                          </>
                        ) : (
                          <MarkdownContent
                            text={msg.content}
                            showCopyButton={isLastAssistant}
                            showRegenerateButton
                            onRegenerate={
                              afterUserIndex >= 0 ? () => requestRegenerate(afterUserIndex) : undefined
                            }
                            regenerateDisabled={!conversationId || loading}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
                {showNoAssistantReplyHint && noReplyAfterUserIndex >= 0 ? (
                  <div className="assistant-bubble-wrap" key="no-assistant-reply-hint">
                    <div className="bubble assistant-bubble">
                      <span className="bubble-role">Flops</span>
                      <div className="tool-cards-wrap">
                        <div className="assistant-text-block assistant-empty-reply-block">
                          <MarkdownContent
                            text="Flops未回复任何内容"
                            showRegenerateButton
                            onRegenerate={() => requestRegenerate(noReplyAfterUserIndex)}
                            regenerateDisabled={!conversationId || loading}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            );
          })()
        )}
        {loading ? (
          <div className="assistant-bubble-wrap">
            <div className="bubble assistant-bubble">
              <span className="bubble-role">
                Flops (
                {streamStatus === "thinking"
                  ? "thinking"
                  : streamStatus === "checking_tools"
                    ? "checking tools"
                    : streamStatus === "tool_running" || streamStatus === "tool_result"
                      ? "calling tools"
                      : streamStatus === "awaiting_safety_confirmation"
                        ? "awaiting confirmation"
                        : "talking"}
                )
              </span>
              {streamBlocks.length === 0 ? (
                <div className="tool-cards-wrap">
                  <div className="assistant-text-block">
                    <MarkdownContent text={streamingText || "Thinking..."} />
                  </div>
                </div>
              ) : (
                <div className="tool-cards-wrap">
                  {streamBlocks.map((block, idx) =>
                    block.type === "text" ? (
                      <div key={`stream-text-${idx}`} className="assistant-text-block">
                        <MarkdownContent text={block.content} />
                      </div>
                    ) : block.type === "document_block" ? (
                      <DocumentBlockWrap key={`stream-doc-${idx}`} block={block} />
                    ) : (
                      <ToolBlockRenderer
                        key={`stream-tool-${idx}`}
                        block={block}
                        cardKey={`mirror-stream-tool-${idx}`}
                        conversationId={conversationId}
                        toolCardViewMode={toolCardViewMode}
                        setToolCardMode={setToolCardMode}
                        stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                        fileCardScrollRefs={fileCardScrollRefs}
                        onSafetyDecision={requestSafetyDecision}
                        submittingSafetyReviewId={submittingSafetyReviewId}
                      />
                    ),
                  )}
                </div>
              )}
            </div>
          </div>
        ) : null}
        <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
        </div>
      </div>
    </div>
  );
}

const AppStreamMirrorMessages = memo(AppStreamMirrorMessagesInner, arePropsEqual);

export default AppStreamMirrorMessages;
