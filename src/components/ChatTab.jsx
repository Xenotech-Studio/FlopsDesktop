import React, { useCallback } from "react";
import {
  mergeDocumentBlocks,
  formatMessageTime,
  MarkdownContent,
  ToolBlockRenderer,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";
import ModelPicker from "./ModelPicker.jsx";

export default function ChatTab({
  session,
  historyDropdownOpen,
  setHistoryDropdownOpen,
  historyDropdownRef,
  historyList,
  conversationList,
  conversationId,
  persistedOpenConversations,
  switchToConversation,
  closeConversationTab,
  handleDeleteConversation,
  handleStartConversation,
  tabContextMenu,
  setTabContextMenu,
  tabContextMenuRef,
  pendingAttachments,
  handleRemoveAttachment,
  handlePickAttachments,
  attachmentInputRef,
  handleAttachmentSelected,
  messageInput,
  setMessageInput,
  canSend,
  loading,
  handleSendMessage,
  handleStopCurrentRun,
  handleRegenerate,
  messages,
  streamStatus,
  currentAssistantBlocks,
  streamingText,
  toolCardViewMode,
  setToolCardViewMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  handleSafetyDecision,
  submittingSafetyReviewId,
  chatBottomRef,
  modelMenuRef,
  modelMenuOpen,
  setModelMenuOpen,
  selectedModel,
  selectedModelLabel,
  effectiveModelOptions,
  modelPriceReference,
  showModelPriceInDropdown,
  handleSelectModel,
}) {
  const setToolCardMode = useCallback(
    (k, m) => {
      setToolCardViewMode((prev) => {
        if (prev[k] === m) return prev;
        return { ...prev, [k]: m };
      });
    },
    [setToolCardViewMode],
  );

  if (historyDropdownOpen) {
    return (
      <div className="conversation-history-view" ref={historyDropdownRef}>
        <div className="conversation-history-view-inner">
          <div className="conversation-history-head">
            <h2 className="conversation-history-panel-title">历史对话</h2>
          </div>
          {historyList.length === 0 ? (
            <div className="conversation-history-empty">暂无历史对话</div>
          ) : (
            <div className="conversation-history-list">
              {historyList.map((c) => (
                <div
                  key={c.id}
                  className={`conversation-history-row${conversationId === c.id ? " is-active" : ""}${(conversationList.some((x) => x.id === c.id) || persistedOpenConversations.some((x) => x.id === c.id)) ? " is-open" : ""}`}
                >
                  <button
                    type="button"
                    className="conversation-history-item"
                    onClick={() => switchToConversation(c.id)}
                  >
                    <span className="conversation-history-title">{c.title}</span>
                  </button>
                  <button
                    type="button"
                    className="conversation-history-delete"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDeleteConversation(c.id);
                    }}
                    title="删除对话（不可恢复）"
                    aria-label="删除此对话"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="3 6 5 6 21 6" />
                      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      <line x1="10" y1="11" x2="10" y2="17" />
                      <line x1="14" y1="11" x2="14" y2="17" />
                    </svg>
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="conversation-history-footer">
            <button
              type="button"
              className="conversation-history-close"
              onClick={() => setHistoryDropdownOpen(false)}
              title="关闭"
              aria-label="关闭"
            >
              <svg className="conversation-history-close-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (conversationList.length === 0) {
    return (
      <div className="chat-empty-stage">
        <h1 className="welcome-title">Hi, {session?.user_id ?? "用户"}</h1>
        <p className="welcome-subtitle">欢迎来到 Flops。输入第一句话开始对话。</p>
        {pendingAttachments.length > 0 ? (
          <div className="attachment-row attachment-row-empty">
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
        <div className="composer-empty-row">
          <form onSubmit={handleSendMessage} className="composer-centered">
            <div className="composer-pill">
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
              <input
                className="composer-field"
                value={messageInput}
                onChange={(e) => setMessageInput(e.target.value)}
                placeholder="输入你的第一句话..."
                disabled={loading}
              />
              <button type="submit" disabled={!canSend} className="send-button" aria-label="Send">
                ↑
              </button>
            </div>
          </form>
          <button
            type="button"
            className="composer-empty-history-btn"
            onClick={() => setHistoryDropdownOpen(true)}
            title="历史对话"
            aria-label="历史对话"
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 6h13" />
              <path d="M8 12h13" />
              <path d="M8 18h13" />
              <path d="M3 6h.01" />
              <path d="M3 12h.01" />
              <path d="M3 18h.01" />
            </svg>
          </button>
        </div>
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
          extraClassName="model-row-empty"
        />
      </div>
    );
  }

  // conversationList.length > 0: conversation bar + chat area + composer
  return (
    <>
      <div className="conversation-bar" ref={historyDropdownRef}>
        <div className="conversation-tabs-wrap">
          <div className="conversation-tabs">
            {conversationList.map((c) => (
              <button
                key={c.id}
                type="button"
                className={`conversation-tab${conversationId === c.id ? " is-active" : ""}`}
                onClick={() => switchToConversation(c.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabContextMenu({ id: c.id, x: e.clientX, y: e.clientY });
                }}
                title={c.title}
              >
                <span className="conversation-tab-label">{c.title}</span>
                <span className="conversation-tab-close" aria-hidden="true">
                  <span
                    className="conversation-tab-close-hit"
                    role="button"
                    tabIndex={-1}
                    aria-label="关闭此对话"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeConversationTab(c.id);
                    }}
                  >
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </span>
                  <span className="conversation-tab-close-gradient" />
                </span>
              </button>
            ))}
          </div>
        </div>
        {tabContextMenu ? (
          <div
            ref={tabContextMenuRef}
            className="conversation-tab-context-menu"
            style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
            role="menu"
            aria-label="对话 tab 菜单"
          >
            <button
              type="button"
              role="menuitem"
              className="conversation-tab-context-menu-item"
              onClick={() => {
                closeConversationTab(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              关闭
            </button>
            <button
              type="button"
              role="menuitem"
              className="conversation-tab-context-menu-item"
              onClick={() => {
                handleDeleteConversation(tabContextMenu.id);
                setTabContextMenu(null);
              }}
            >
              删除
            </button>
          </div>
        ) : null}
        <div className="conversation-bar-actions">
          <button
            type="button"
            className="conversation-icon-btn"
            onClick={handleStartConversation}
            title="新建对话"
            aria-label="新建对话"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            className="conversation-icon-btn"
            onClick={() => setHistoryDropdownOpen(true)}
            title="历史对话"
            aria-label="历史对话"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 6h13" />
              <path d="M8 12h13" />
              <path d="M8 18h13" />
              <path d="M3 6h.01" />
              <path d="M3 12h.01" />
              <path d="M3 18h.01" />
            </svg>
          </button>
        </div>
      </div>

      <div className="chat-area">
        {messages.length === 0 ? (
          <div className="empty">No messages yet. Start with a greeting.</div>
        ) : (() => {
          let lastAssistantIdx = -1;
          for (let i = messages.length - 1; i >= 0; i--) {
            if (messages[i].role === "assistant") {
              lastAssistantIdx = i;
              break;
            }
          }
          return messages.map((msg, idx) => {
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
                          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                          <path d="M3 3v5h5"/>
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
                              cardKey={`msg-tool-${idx}-${blockIdx}`}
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
                              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>
                              <path d="M3 3v5h5"/>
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
          });
        })()}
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
                          cardKey={`stream-tool-${idx}`}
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

      <form onSubmit={handleSendMessage} className="composer">
        <div className="composer-pill">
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
          <input
            className="composer-field"
            value={messageInput}
            onChange={(e) => setMessageInput(e.target.value)}
            placeholder="Type a message"
            disabled={loading}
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
    </>
  );
}
