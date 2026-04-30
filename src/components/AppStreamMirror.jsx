import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AppStreamMirrorMessages from "./AppStreamMirrorMessages.jsx";
import PendingImageAttachmentsRow from "./PendingImageAttachmentsRow.jsx";
import AgentPicker from "./AgentPicker.jsx";
import ModelPicker from "./ModelPicker.jsx";
import { userMessageRegenDisabledStreamMirror } from "../utils/userMessageEditAvailability.js";
import DesktopChatComposerPill from "./DesktopChatComposerPill.jsx";
import ComposerRefChipRow from "./ComposerRefChipRow.jsx";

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
  attachmentInputRef,
  handleAttachmentSelected,
  getAuthHeaders,
  flowdocTxBase,
  messageInput,
  setMessageInput,
  canSend,
  handleSendMessage,
  handleStopCurrentRun,
  handleRegenerate,
  /** 上层 useComposerRefs 提供：与 ChatTab 欢迎页共享，发送时由 index.js handleSendMessage 读取 */
  composerPendingRefs = [],
  onPickFlowDocRef,
  onRemoveComposerRef,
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
  const [editingUserAfterIndex, setEditingUserAfterIndex] = useState(null);
  const messageTextareaRef = useRef(null);

  const getConversationIdMirror = useCallback(() => String(conversationId || "").trim(), [conversationId]);

  useEffect(() => {
    setEditingUserAfterIndex(null);
  }, [conversationId]);

  const handleRegenerateRef = useRef(handleRegenerate);
  handleRegenerateRef.current = handleRegenerate;
  const requestRegenerate = useCallback((afterUserIndex, editedMessage) => {
    void handleRegenerateRef.current?.(afterUserIndex, editedMessage);
  }, []);

  const handleSafetyDecisionRef = useRef(handleSafetyDecision);
  handleSafetyDecisionRef.current = handleSafetyDecision;
  const requestSafetyDecision = useCallback((payload) => {
    void handleSafetyDecisionRef.current?.(payload);
  }, []);

  const userMessageRegenDisabled = useMemo(
    () =>
      userMessageRegenDisabledStreamMirror({
        conversationId,
        loading,
        streamingText,
        currentAssistantBlocks,
        streamStatus,
      }),
    [conversationId, loading, streamingText, currentAssistantBlocks, streamStatus],
  );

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
        editingUserAfterIndex={editingUserAfterIndex}
        setEditingUserAfterIndex={setEditingUserAfterIndex}
        toolCardViewMode={toolCardViewMode}
        setToolCardMode={setToolCardMode}
        stickyExpandVisibleByKey={stickyExpandVisibleByKey}
        fileCardScrollRefs={fileCardScrollRefs}
        submittingSafetyReviewId={submittingSafetyReviewId}
        requestRegenerate={requestRegenerate}
        requestSafetyDecision={requestSafetyDecision}
        userMessageRegenDisabled={userMessageRegenDisabled}
      />

      <div className="chat-composer-wrap app-stream-mirror-composer-wrap">
        <div className="chat-composer-backdrop" aria-hidden="true" />
        <div className="chat-composer-chrome-parent">
          <div className="chat-composer-chrome">
            <div className="chat-input-container">
              <PendingImageAttachmentsRow items={pendingAttachments} onRemove={handleRemoveAttachment} />
              <ComposerRefChipRow items={composerPendingRefs} onRemove={onRemoveComposerRef} />
              <DesktopChatComposerPill
                value={messageInput}
                onChange={setMessageInput}
                onSubmit={handleSendMessage}
                onStop={handleStopCurrentRun}
                loading={loading}
                canSend={canSend}
                disabled={loading}
                textareaDisabled={false}
                attachmentInputRef={attachmentInputRef}
                onAttachmentSelected={handleAttachmentSelected}
                getAuthHeaders={getAuthHeaders}
                flowdocTxBase={flowdocTxBase}
                getConversationId={getConversationIdMirror}
                onPickFlowDocRef={onPickFlowDocRef}
                messageTextareaRef={messageTextareaRef}
              />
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
