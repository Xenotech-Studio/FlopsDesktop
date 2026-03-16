import React from "react";
import MarkdownContent from "./MarkdownContent.jsx";
import { ToolBlockRenderer } from "./ToolBlock/index.js";
import { formatMessageTime } from "./utils/formatMessageTime.js";

const STREAM_STATUS_LABELS = {
  thinking: "thinking",
  checking_tools: "checking tools",
  tool_running: "calling tools",
  tool_result: "calling tools",
  awaiting_safety_confirmation: "awaiting confirmation",
};

/**
 * 纯展示：消息列表 + 可选 loading 气泡。
 * 数据与回调均由宿主通过 props 传入，不依赖业务层。
 *
 * @param {Object} props
 * @param {Array} props.messages - [{ role, content?, blocks?, metadata? }, ...]
 * @param {Function} [props.renderDocumentBlock] - (block) => ReactNode，渲染 document_block
 * @param {string} [props.assistantLabel] - 助手名称，默认 "Flops"
 * @param {Function} [props.renderUserTime] - (msg) => ReactNode，默认 formatMessageTime(msg.metadata?.timestamp)
 * @param {boolean} [props.loading] - 是否显示 loading 气泡
 * @param {Array} [props.streamingBlocks] - loading 时的已合并 blocks（宿主侧 mergeDocumentBlocks 后传入）
 * @param {string} [props.streamingText] - loading 且无 blocks 时显示的占位文案
 * @param {string} [props.streamStatus] - loading 时状态文案 key（thinking / checking_tools / ...）
 * @param {Function} [props.onRegenerate] - (afterUserIndex: number) => void
 * @param {boolean} [props.regenerateDisabled]
 * @param {React.Ref} [props.chatBottomRef] - 列表底部锚点 ref
 * @param {string} [props.conversationId] - 透传 ToolBlock 安全确认
 * @param {Object} props.toolCardViewMode
 * @param {Function} props.setToolCardMode
 * @param {Object} props.stickyExpandVisibleByKey
 * @param {React.RefObject} props.fileCardScrollRefs
 * @param {Function} props.onSafetyDecision
 * @param {string} [props.submittingSafetyReviewId]
 * @param {Function} [props.renderError] - (msg, afterUserIndex) => ReactNode，error 条渲染，可选含重新回答按钮
 */
export default function ChatMessageList({
  messages = [],
  renderDocumentBlock,
  assistantLabel = "Flops",
  renderUserTime = (msg) =>
    msg.metadata?.timestamp ? formatMessageTime(msg.metadata.timestamp) : null,
  loading = false,
  streamingBlocks = [],
  streamingText = "",
  streamStatus = "",
  onRegenerate,
  regenerateDisabled = false,
  chatBottomRef,
  conversationId,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  onSafetyDecision,
  submittingSafetyReviewId,
  renderError,
}) {
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "assistant") {
      lastAssistantIdx = i;
      break;
    }
  }

  function renderBlocks(blocks, msgKeyPrefix, cardKeyPrefix, isLastAssistant, onRegenerateForThis, regenDisabled, docBlockRenderer) {
    if (!blocks || blocks.length === 0) return null;
    let lastTextBlockIdx = -1;
    blocks.forEach((b, i) => {
      if (b.type === "text") lastTextBlockIdx = i;
    });
    const renderDoc = docBlockRenderer ?? renderDocumentBlock;

    return (
      <>
        <div className="tool-cards-wrap">
          {blocks.map((block, blockIdx) =>
            block.type === "text" ? (
              <div
                key={`${msgKeyPrefix}-text-${blockIdx}`}
                className="assistant-text-block"
              >
                <MarkdownContent
                  text={block.content}
                  showCopyButton={isLastAssistant && blockIdx === lastTextBlockIdx}
                  showRegenerateButton={blockIdx === lastTextBlockIdx}
                  onRegenerate={onRegenerateForThis}
                  regenerateDisabled={regenDisabled}
                />
              </div>
            ) : block.type === "document_block" ? (
              renderDoc ? (
                <div key={`${msgKeyPrefix}-doc-${blockIdx}`}>
                  {renderDoc(block)}
                </div>
              ) : null
            ) : (
              <ToolBlockRenderer
                key={`${msgKeyPrefix}-tool-${blockIdx}`}
                block={block}
                cardKey={`${cardKeyPrefix}-${blockIdx}`}
                conversationId={conversationId}
                toolCardViewMode={toolCardViewMode}
                setToolCardMode={setToolCardMode}
                stickyExpandVisibleByKey={stickyExpandVisibleByKey}
                fileCardScrollRefs={fileCardScrollRefs}
                onSafetyDecision={onSafetyDecision}
                submittingSafetyReviewId={submittingSafetyReviewId}
              />
            ),
          )}
        </div>
        {lastTextBlockIdx === -1 && onRegenerateForThis ? (
          <div className="markdown-content-toolbar markdown-content-toolbar-end">
            <button
              type="button"
              className="markdown-regenerate-btn"
              onClick={onRegenerateForThis}
              disabled={regenDisabled}
              title="重新回答"
              aria-label="重新回答"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                <path d="M3 3v5h5" />
              </svg>
            </button>
          </div>
        ) : null}
      </>
    );
  }

  return (
    <>
      {messages.length === 0 ? (
        <div className="empty">No messages yet. Start with a greeting.</div>
      ) : (
        messages.map((msg, idx) => {
          const isUser = msg.role === "user";
          const isLastAssistant = !isUser && idx === lastAssistantIdx;
          const afterUserIndex =
            !isUser && msg.role === "assistant"
              ? messages.slice(0, idx).filter((m) => m.role === "user").length - 1
              : -1;
          const onRegenerateForThis =
            typeof onRegenerate === "function" && afterUserIndex >= 0
              ? () => onRegenerate(afterUserIndex)
              : undefined;

          if (msg.role === "error") {
            if (renderError) {
              return (
                <div key={`error-${idx}`} className="chat-error-item">
                  {renderError(msg, afterUserIndex)}
                </div>
              );
            }
            return (
              <div key={`error-${idx}`} className="chat-error-item">
                <p className="error-message">{msg.content}</p>
              </div>
            );
          }

          return (
            <div
              key={`${msg.role}-${idx}`}
              className={isUser ? "user-bubble-wrap" : "assistant-bubble-wrap"}
            >
              {isUser && renderUserTime(msg) ? (
                <div className="user-message-time">{renderUserTime(msg)}</div>
              ) : null}
              <div className={`bubble ${isUser ? "user-bubble" : "assistant-bubble"}`}>
                {!isUser ? (
                  <span className="bubble-role">{assistantLabel}</span>
                ) : null}
                {!isUser && msg.blocks && msg.blocks.length > 0
                  ? renderBlocks(
                      msg.blocks,
                      `msg-${idx}`,
                      `msg-tool-${idx}`,
                      isLastAssistant,
                      onRegenerateForThis,
                      regenerateDisabled,
                      renderDocumentBlock,
                    )
                  : isUser
                    ? msg.content
                    : (
                      <MarkdownContent
                        text={msg.content}
                        showCopyButton={isLastAssistant}
                        showRegenerateButton
                        onRegenerate={onRegenerateForThis}
                        regenerateDisabled={regenerateDisabled}
                      />
                    )}
              </div>
            </div>
          );
        })
      )}

      {loading ? (
        <div className="assistant-bubble-wrap">
          <div className="bubble assistant-bubble">
            <span className="bubble-role">
              {assistantLabel} (
              {STREAM_STATUS_LABELS[streamStatus] || "talking"}
              )
            </span>
            {streamingBlocks.length === 0 ? (
              <div className="tool-cards-wrap">
                <div className="assistant-text-block">
                  <MarkdownContent text={streamingText || "Thinking..."} />
                </div>
              </div>
            ) : (
              renderBlocks(
                streamingBlocks,
                "stream",
                "stream-tool",
                false,
                undefined,
                true,
                renderDocumentBlock,
              )
            )}
          </div>
        </div>
      ) : null}

      {chatBottomRef ? (
        <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
      ) : null}
    </>
  );
}
