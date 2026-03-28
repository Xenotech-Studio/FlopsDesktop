import React, { useCallback, useRef } from "react";
import {
  mergeDocumentBlocks,
  formatMessageTime,
  MarkdownContent,
  ToolBlockRenderer,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";
import AgentPicker from "./AgentPicker.jsx";
import ModelPicker from "./ModelPicker.jsx";
import { useComposerStackedLayout } from "../utils/useComposerStackedLayout.js";

/** 首条消息：tab 已出现但本轮流式仍由 App 状态驱动时的镜像 UI */
export default function AppStreamMirror({
  conversationId,
  messages,
  loading,
  streamStatus,
  currentAssistantBlocks,
  streamingText,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  handleSafetyDecision,
  submittingSafetyReviewId,
  chatBottomRef,
  pendingAttachments,
  handleRemoveAttachment,
  handlePickAttachments,
  attachmentInputRef,
  handleAttachmentSelected,
  messageInput,
  setMessageInput,
  canSend,
  handleSendMessage,
  handleStopCurrentRun,
  handleRegenerate,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  agentMenuRef,
  agentMenuOpen,
  setAgentMenuOpen,
  agentComposerDisplayLabel,
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
}) {
  const messageTextareaRef = useRef(null);
  const composerStacked = useComposerStackedLayout(messageInput, messageTextareaRef);

  const handleComposerKeyDown = useCallback(
    (e) => {
      if (e.key !== "Enter") return;
      if (e.shiftKey) return;
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (loading) return;
      if (!canSend) return;
      e.currentTarget.form?.requestSubmit();
    },
    [loading, canSend],
  );

  return (
    <>
      <div className="chat-area">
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
                          onClick={() => handleRegenerate(afterUserIndexErr)}
                          disabled={!conversationId || loading}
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
                  </div>
                );
              }
              const isUser = msg.role === "user";
              const isLastAssistant = !isUser && idx === lastAssistantIdx;
              const afterUserIndex =
                !isUser && msg.role === "assistant"
                  ? messages.slice(0, idx).filter((m) => m.role === "user").length - 1
                  : -1;
              const lastTextBlockIdx =
                !isUser && msg.role === "assistant" && msg.blocks?.length
                  ? (() => {
                      let last = -1;
                      msg.blocks.forEach((b, i) => {
                        if (b.type === "text") last = i;
                      });
                      return last;
                    })()
                  : -1;
              return (
                <div key={`${msg.role}-${idx}`} className={isUser ? "user-bubble-wrap" : "assistant-bubble-wrap"}>
                  {isUser && msg.metadata?.timestamp ? (
                    <div className="user-message-time">{formatMessageTime(msg.metadata.timestamp)}</div>
                  ) : null}
                  <div className={`bubble ${isUser ? "user-bubble" : "assistant-bubble"}`}>
                    {!isUser ? <span className="bubble-role">Flops</span> : null}
                    {!isUser && msg.blocks && msg.blocks.length > 0 ? (
                      <>
                        <div className="tool-cards-wrap">
                          {msg.blocks.map((block, blockIdx) =>
                            block.type === "text" ? (
                              <div key={`msg-text-${idx}-${blockIdx}`} className="assistant-text-block">
                                <MarkdownContent
                                  text={block.content}
                                  showCopyButton={isLastAssistant && blockIdx === lastTextBlockIdx}
                                  showRegenerateButton={blockIdx === lastTextBlockIdx}
                                  onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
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
                                onSafetyDecision={handleSafetyDecision}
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
                              onClick={() => handleRegenerate(afterUserIndex)}
                              disabled={!conversationId || loading}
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
                    ) : isUser ? (
                      msg.content
                    ) : (
                      <MarkdownContent
                        text={msg.content}
                        showCopyButton={isLastAssistant}
                        showRegenerateButton
                        onRegenerate={afterUserIndex >= 0 ? () => handleRegenerate(afterUserIndex) : undefined}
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
                            onRegenerate={() => handleRegenerate(noReplyAfterUserIndex)}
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
              {(() => {
                const streamBlocks =
                  currentAssistantBlocks.length > 0
                    ? mergeDocumentBlocks(currentAssistantBlocks)
                    : streamingText
                      ? mergeDocumentBlocks([{ type: "text", content: streamingText }])
                      : [];
                if (streamBlocks.length === 0) {
                  return (
                    <div className="tool-cards-wrap">
                      <div className="assistant-text-block">
                        <MarkdownContent text={streamingText || "Thinking..."} />
                      </div>
                    </div>
                  );
                }
                return (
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
                          onSafetyDecision={handleSafetyDecision}
                          submittingSafetyReviewId={submittingSafetyReviewId}
                        />
                      ),
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        ) : null}
        <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
      </div>

      {pendingAttachments.length > 0 ? (
        <div className="attachment-row">
          {pendingAttachments.map((file, index) => (
            <span key={`${file.name}-${index}`} className="attachment-chip">
              {file.name}
              <button
                type="button"
                onClick={() => handleRemoveAttachment(index)}
                className="attachment-chip-remove"
                aria-label={`移除 ${file.name}`}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}

      <div className="composer-stack app-stream-mirror-composer-stack">
        <form onSubmit={handleSendMessage} className="composer">
          <div className={`composer-pill${composerStacked ? " composer-pill--stacked" : ""}`}>
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              className="hidden-file-input"
              onChange={handleAttachmentSelected}
            />
            <button type="button" onClick={handlePickAttachments} className="attach-button" aria-label="Attach">
              <svg viewBox="0 0 24 24" fill="none" className="attach-icon" aria-hidden="true">
                <path d="M12 5V19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                <path d="M5 12H19" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            </button>
            <textarea
              ref={messageTextareaRef}
              className="composer-field"
              rows={1}
              value={messageInput}
              onChange={(e) => setMessageInput(e.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder="Type a message"
              disabled={loading}
              autoComplete="off"
              spellCheck
            />
            <button
              type={loading ? "button" : "submit"}
              onClick={loading ? handleStopCurrentRun : undefined}
              disabled={loading ? false : !canSend}
              className={`send-button${loading ? " is-stop" : ""}`}
              aria-label={loading ? "Stop" : "Send"}
            >
              {loading ? "■" : "↑"}
            </button>
          </div>
        </form>
        <div className="composer-model-usage-row composer-model-agent-mirror-row">
          <div className="composer-model-agent-inline">
            <ModelPicker
              menuRef={modelMenuRef}
              isOpen={modelMenuOpen}
              onOpenChange={setModelMenuOpen}
              selectedModel={selectedModel}
              selectedModelLabel={selectedModelLabel}
              options={effectiveModelOptions}
              modelPriceReference={modelPriceReference}
              showModelPriceInDropdown={showModelPriceInDropdown}
              onSelect={handleSelectModel}
            />
            <AgentPicker
              menuRef={agentMenuRef}
              isOpen={agentMenuOpen}
              onOpenChange={setAgentMenuOpen}
              readOnly
              displayLabel={agentComposerDisplayLabel}
              options={[]}
              selectedAgentId=""
              onSelect={() => {}}
            />
          </div>
        </div>
      </div>
    </>
  );
}
