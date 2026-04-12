import React, { useCallback, useRef } from "react";
import AppStreamMirrorMessages from "./AppStreamMirrorMessages.jsx";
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

  const handleRegenerateRef = useRef(handleRegenerate);
  handleRegenerateRef.current = handleRegenerate;
  const requestRegenerate = useCallback((afterUserIndex) => {
    void handleRegenerateRef.current?.(afterUserIndex);
  }, []);

  const handleSafetyDecisionRef = useRef(handleSafetyDecision);
  handleSafetyDecisionRef.current = handleSafetyDecision;
  const requestSafetyDecision = useCallback((payload) => {
    void handleSafetyDecisionRef.current?.(payload);
  }, []);

  return (
    <>
      <AppStreamMirrorMessages
        chatBottomRef={chatBottomRef}
        messages={messages}
        loading={loading}
        streamStatus={streamStatus}
        currentAssistantBlocks={currentAssistantBlocks}
        streamingText={streamingText}
        conversationId={conversationId}
        toolCardViewMode={toolCardViewMode}
        setToolCardMode={setToolCardMode}
        stickyExpandVisibleByKey={stickyExpandVisibleByKey}
        fileCardScrollRefs={fileCardScrollRefs}
        submittingSafetyReviewId={submittingSafetyReviewId}
        requestRegenerate={requestRegenerate}
        requestSafetyDecision={requestSafetyDecision}
      />

      <div className="chat-composer-wrap app-stream-mirror-composer-wrap">
        <div className="chat-composer-backdrop" aria-hidden="true" />
        <div className="chat-composer-chrome-parent">
          <div className="chat-composer-chrome">
            <div className="chat-input-container">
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
              <form onSubmit={handleSendMessage} className="chat-composer-inline-form">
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
            </div>
            <div className="chat-composer-model-agent-row composer-model-agent-mirror-row">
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
        </div>
      </div>
    </>
  );
}
