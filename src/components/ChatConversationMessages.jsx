import UserMessageImages, { InjectionAttachmentIndicators } from "../flops-chat-ui/UserMessageImages.jsx";
import { extractInjectionAttachments } from "../flops-chat-ui/userMessageMedia.js";
import { UserInjectionContent } from "../flops-chat-ui/UserMessageContent.jsx";
import { ToolCallDetailsContext } from "../flops-chat-ui/ToolBlock/toolCallDetailsContext.js";
import { injectionText, withoutPersistedInjections } from "../utils/injectionIdentity.mjs";
import { resolveRegenerateAnchor } from '../utils/regenerateRequest.mjs';
import React, { Fragment, memo, useCallback, useMemo } from "react";
import { ListPlus } from "lucide-react";
import {
  mergeDocumentBlocks,
  ToolBlockRenderer,
  ToolPackageNavLineContent,
  ContextCompressDivider,
  UserInjectionRecallButton,
  UserMessageBubbleRow,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";
import ThinkingBlock from "./ThinkingBlock.jsx";
import TaskEventCard from "./TaskEventCard.jsx";
import { formatUsageTiny, formatUsageHoverDetail } from "../utils/formatUsage.js";
import { isToolPackageNav } from "../utils/chatToolPackageNav.js";
import VirtualMessageList from "./VirtualMessageList.jsx";
import ChatSkeleton from "./ChatSkeleton.jsx";
import AssistantMarkdownWithRefs from "./AssistantMarkdownWithRefs.jsx";

/**
 * 工具卡 memo 边界：流式合帧后每帧仍会重新调用 renderBlock 产出所有块的 JSX，但块对象本身是不可变更新
 * （upsertToolBlock/upsertToolBlockByIndex 等一律 `.map()`/spread 出新对象，未变的块保持同一引用，见
 * createAssistantChatStreamSession.js）。renderBlock 里喂给它的其余 props 全部直接来自其 useCallback
 * 闭包（无内联对象/箭头函数），同一帧内引用恒定。故 block 按引用 memo 足够也安全：未变的工具卡（历史消息里的、
 * 或本轮更早已完成的）原样跳过重渲染，选中的卡片文本/终端输出不会被流式 tick 打断。
 */
const MemoToolBlockRenderer = memo(ToolBlockRenderer);

function arePropsEqual(prev, next) {
  return (
    prev.chatBottomRef === next.chatBottomRef &&
    prev.showAgentLoopDebug === next.showAgentLoopDebug &&
    prev.chatMessagesScrollRef === next.chatMessagesScrollRef &&
    prev.virtualMessageListRef === next.virtualMessageListRef &&
    prev.conversationDeleted === next.conversationDeleted &&
    prev.panelId === next.panelId &&
    prev.onRequestCloseTab === next.onRequestCloseTab &&
    prev.bootLoading === next.bootLoading &&
    prev.messages === next.messages &&
    prev.messageKeyOffset === next.messageKeyOffset &&
    prev.nonVirtual === next.nonVirtual &&
    prev.loading === next.loading &&
    prev.streamingText === next.streamingText &&
    prev.trailingThinkingText === next.trailingThinkingText &&
    prev.autoCompacting === next.autoCompacting &&
    prev.streamBlocksForUi === next.streamBlocksForUi &&
    prev.liveInjections === next.liveInjections &&
    prev.onRecallInjection === next.onRecallInjection &&
    prev.recallingInjectionIds === next.recallingInjectionIds &&
    prev.composerCanAct === next.composerCanAct &&
    prev.streamStatus === next.streamStatus &&
    prev.rawServerMessages === next.rawServerMessages &&
    prev.receiptAccess === next.receiptAccess &&
    prev.usageByAssistantIdx === next.usageByAssistantIdx &&
    prev.completedAtByAssistantIdx === next.completedAtByAssistantIdx &&
    prev.contextCompressPlacement === next.contextCompressPlacement &&
    prev.showTokenUsageInChat === next.showTokenUsageInChat &&
    prev.usageCurrencyDisplay === next.usageCurrencyDisplay &&
    prev.hideShortThinking === next.hideShortThinking &&
    prev.modelPriceReference === next.modelPriceReference &&
    prev.selectedModel === next.selectedModel &&
    prev.toolCardViewMode === next.toolCardViewMode &&
    prev.setToolCardMode === next.setToolCardMode &&
    prev.stickyExpandVisibleByKey === next.stickyExpandVisibleByKey &&
    prev.fileCardScrollRefs === next.fileCardScrollRefs &&
    prev.submittingSafetyReviewId === next.submittingSafetyReviewId &&
    prev.submittingAuthorizationId === next.submittingAuthorizationId &&
    prev.editingUserAfterIndex === next.editingUserAfterIndex &&
    prev.setEditingUserAfterIndex === next.setEditingUserAfterIndex &&
    prev.requestRegenerate === next.requestRegenerate &&
    prev.requestReprocess === next.requestReprocess &&
    prev.requestContinueAgent === next.requestContinueAgent &&
    prev.streamingContinuesLastAssistant === next.streamingContinuesLastAssistant &&
    prev.requestSafetyDecision === next.requestSafetyDecision &&
    prev.requestAuthorizationDecision === next.requestAuthorizationDecision &&
    prev.onActivateCowriterFromDoc === next.onActivateCowriterFromDoc &&
    prev.onFocusCoplannerTask === next.onFocusCoplannerTask &&
    prev.userMessageRegenDisabled === next.userMessageRegenDisabled &&
    prev.streamingFromResume === next.streamingFromResume &&
    prev.activeRunContinuesTurn === next.activeRunContinuesTurn &&
    prev.currentAssistantBlocks === next.currentAssistantBlocks &&
    prev.onEditComposerBridgeReady === next.onEditComposerBridgeReady &&
    prev.onEditComposerBridgeClear === next.onEditComposerBridgeClear &&
    prev.onShowMessageDetails === next.onShowMessageDetails &&
    prev.onOpenSubagentView === next.onOpenSubagentView &&
    prev.onOpenConversation === next.onOpenConversation
  );
}

function ChatConversationMessagesInner({
  showAgentLoopDebug = false,
  chatBottomRef,
  chatMessagesScrollRef,
  virtualMessageListRef,
  conversationDeleted,
  panelId,
  onRequestCloseTab,
  bootLoading,
  messages,
  messageKeyOffset,
  nonVirtual,
  loading,
  streamingText,
  trailingThinkingText = null,
  autoCompacting,
  streamBlocksForUi,
  liveInjections,
  onRecallInjection,
  recallingInjectionIds,
  composerCanAct = true,
  streamStatus,
  rawServerMessages,
  receiptAccess,
  usageByAssistantIdx,
  completedAtByAssistantIdx,
  contextCompressPlacement,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  hideShortThinking = false,
  modelPriceReference,
  selectedModel,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  submittingSafetyReviewId,
  submittingAuthorizationId,
  editingUserAfterIndex,
  setEditingUserAfterIndex,
  requestRegenerate,
  requestReprocess,
  requestContinueAgent,
  streamingContinuesLastAssistant = false,
  requestSafetyDecision,
  requestAuthorizationDecision,
  onActivateCowriterFromDoc,
  onFocusCoplannerTask,
  userMessageRegenDisabled,
  streamingFromResume = false,
  activeRunContinuesTurn = null,
  currentAssistantBlocks = [],
  onEditComposerBridgeReady,
  onEditComposerBridgeClear,
  onShowMessageDetails,
  onOpenSubagentView,
  onOpenConversation,
}) {
  const streamBlocksEffective = useMemo(() => {
    if (streamBlocksForUi.length > 0) return streamBlocksForUi;
    if (!autoCompacting && streamingText) return mergeDocumentBlocks([{ type: "text", content: streamingText }]);
    return [];
  }, [streamBlocksForUi, streamingText, autoCompacting]);

  const currentAssistantEffective = useMemo(() => {
    if (currentAssistantBlocks && currentAssistantBlocks.length > 0) return currentAssistantBlocks;
    if (!autoCompacting && streamingText) return [{ type: "text", content: streamingText }];
    return [];
  }, [currentAssistantBlocks, streamingText, autoCompacting]);

  const streamStatusLabel = useMemo(() => {
    if (streamStatus === "thinking") return "thinking";
    if (streamStatus === "checking_tools") return "checking tools";
    if (streamStatus === "tool_running" || streamStatus === "tool_result") return "calling tools";
    if (streamStatus === "awaiting_safety_confirmation") return "awaiting confirmation";
    if (streamStatus === "llm_retrying") return "connection dropped, auto-retrying";
    return "talking";
  }, [streamStatus]);

  const lastAssistantMessageIndex = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === "assistant") return i;
    }
    return -1;
  }, [messages]);

  // 末条是 assistant 才允许"继续生成"（与 web ChatMessagesThread 同款；按钮忙态交给 continueDisabled）
  const canContinueAgentTail =
    messages.length > 0 && messages[messages.length - 1]?.role === "assistant";
  // 继续生成进行中：流式接到最后一条 assistant 内，不另起底部气泡（streaming 在 desktop 即 loading）
  const mergeStreamIntoLastAssistant =
    Boolean(streamingContinuesLastAssistant) &&
    loading &&
    messages.length > 0 &&
    messages[messages.length - 1]?.role === "assistant";

  const conversation = useMemo(() => ({
    messages: rawServerMessages,
    bound_agent_id: receiptAccess?.agentId,
    locked_reason: receiptAccess?.locked ? "unavailable" : null,
  }), [rawServerMessages, receiptAccess]);

  const modelConfigSnapshot = useMemo(
    () => ({
      model_price_reference: modelPriceReference && typeof modelPriceReference === "object" ? modelPriceReference : {},
      selected_model: selectedModel,
    }),
    [modelPriceReference, selectedModel],
  );

  const renderBlock = useCallback(
    (
      block,
      blockIdx,
      keyPrefix,
      regenOpts = null,
      usageHint = null,
      usageHoverTitle = null,
      compressHint = null,
      onCompressClick = null,
      compressAriaLabel = null,
      cowriterFromDoc = undefined,
      deferredMarkdownOverride,
      onBlockContextMenu,
      onBlockDetails,
    ) => {
      if (block.type === "text") {
        const deferredMd =
          typeof deferredMarkdownOverride === "boolean"
            ? deferredMarkdownOverride
            : keyPrefix === "stream" || keyPrefix === "stream-cont"
              ? false
              : undefined;
        return (
          <div key={`${keyPrefix}-text-${blockIdx}`} className="assistant-text-block" onContextMenu={onBlockContextMenu} data-llm-index={block.llm_index != null ? block.llm_index : undefined}>
            <AssistantMarkdownWithRefs
              text={block.content}
              streaming={keyPrefix === "stream" || keyPrefix === "stream-cont"}
              unverified={Boolean(block._unverified)}
              onContextMenu={onBlockContextMenu}
              showCopyButton={regenOpts?.showCopyButton ?? false}
              showRegenerateButton={regenOpts?.showRegenerateButton ?? false}
              onRegenerate={regenOpts?.onRegenerate}
              regenerateDisabled={regenOpts?.disabled}
              showContinueAgentButton={regenOpts?.showContinueAgentButton ?? false}
              onContinueAgent={regenOpts?.onContinueAgent}
              continueAgentDisabled={regenOpts?.continueAgentDisabled}
              audio={regenOpts?.audio}
              audioConversationId={panelId}
              audioMessageId={regenOpts?.audioMessageId || ""}
              audioRunId={regenOpts?.audioRunId || ""}
              audioBlockIdx={regenOpts?.audioBlockIdx ?? 0}
              audioBlockCount={regenOpts?.audioBlockCount ?? 1}
              audioShowButton={regenOpts?.audioShowButton}
              audioCanSynthesize={Boolean(regenOpts?.audioCanSynthesize)}
              audioLiveStreaming={regenOpts?.audioLiveStreaming ?? false}
              onAudioStopLive={regenOpts?.onAudioStopLive}
              toolbarAfterActions={regenOpts?.toolbarAfterActions}
              usageHint={usageHint || undefined}
              usageHoverTitle={usageHoverTitle || undefined}
              compressHint={compressHint || undefined}
              onCompressClick={typeof onCompressClick === "function" ? onCompressClick : undefined}
              compressAriaLabel={
                typeof compressAriaLabel === "string" && compressAriaLabel.trim()
                  ? compressAriaLabel.trim()
                  : undefined
              }
              deferredMarkdown={deferredMd}
            />
          </div>
        );
      }
      if (block.type === "thinking") {
        return (
          <ThinkingBlock
            key={`${keyPrefix}-thinking-${blockIdx}`}
            block={block}
            hideShortThinking={hideShortThinking}
            onContextMenu={onBlockContextMenu}
          />
        );
      }
      if (block.type === "task_event") {
        return (
          <div key={`${keyPrefix}-taskevent-${blockIdx}`} className="task-event-inline">
            <TaskEventCard
              conversationId={panelId}
              conversationLocked={Boolean(conversation?.locked_reason || conversation?.lockedReason)}
              boundAgentId={conversation?.bound_agent_id}
              taskEvent={block.task_event}
              content={block.content}
              variant="injection"
              onOpenSubagentView={onOpenSubagentView}
              onOpenConversation={onOpenConversation}
            />
          </div>
        );
      }
      if (block.type === "user_injection") {
        const text = injectionText(block);
        const attachments = extractInjectionAttachments(block.content, block.metadata);
        if (!text && !attachments.length) return null;
        const body = <UserInjectionContent content={block.content} metadata={block.metadata} fallback={text} showImages={false} showAttachments={false} />;
        const recallId = block._recallable ? String(block.client_msg_id || block.id || "") : "";
        const canRecall = Boolean(recallId && !recallId.startsWith("tmp-") && typeof onRecallInjection === "function");
        const isRecalling = Boolean(recallId && recallingInjectionIds?.has?.(recallId));
        return (
          <div key={`${keyPrefix}-userinj-${blockIdx}`} className="user-injection-inline">
            <span className="user-injection-tag" role="img" aria-label="穿插" title="穿插">
              <ListPlus size={14} aria-hidden="true" />
            </span>
            <InjectionAttachmentIndicators attachments={attachments} />
            <div className="user-injection-text">{body}</div>
            {canRecall && (
              <UserInjectionRecallButton
                recalling={isRecalling}
                pending={Boolean(block.pending)}
                canAct={Boolean(composerCanAct)}
                onRecall={() => onRecallInjection(recallId)}
              />
            )}
            {attachments.length > 0 && <UserMessageImages images={attachments} compact />}
          </div>
        );
      }
      if (block.type === "document_block") {
        return (
          <div key={`${keyPrefix}-doc-${blockIdx}`} className="assistant-doc-block">
            <DocumentBlockWrap block={block} />
          </div>
        );
      }
      if (block.type === "tool") {
        if (isToolPackageNav(block.tool_name)) {
          return (
            <div key={`${keyPrefix}-tool-nav-${blockIdx}`} className="tool-package-nav-line" onContextMenu={onBlockContextMenu}>
              <ToolPackageNavLineContent
                name={block.tool_name}
                args={block.arguments}
                result={block.result}
                status={block.status}
              />
            </div>
          );
        }
        return (
          <ToolCallDetailsContext.Provider value={onBlockDetails}>
          <MemoToolBlockRenderer
            key={`${keyPrefix}-tool-${blockIdx}`}
            block={block}
            cardKey={`${keyPrefix}-tool-${blockIdx}`}
            conversationId={panelId}
            toolCardViewMode={toolCardViewMode}
            setToolCardMode={setToolCardMode}
            stickyExpandVisibleByKey={stickyExpandVisibleByKey}
            fileCardScrollRefs={fileCardScrollRefs}
            onSafetyDecision={requestSafetyDecision}
            submittingSafetyReviewId={submittingSafetyReviewId}
            onAuthorizationDecision={requestAuthorizationDecision}
            submittingAuthorizationId={submittingAuthorizationId}
            onActivateCowriterFromDoc={cowriterFromDoc}
            onFocusCoplannerTask={onFocusCoplannerTask}
            onOpenSubagentView={onOpenSubagentView}
              onOpenConversation={onOpenConversation}
          />
          </ToolCallDetailsContext.Provider>
        );
      }
      return null;
    },
    [
      panelId,
      toolCardViewMode,
      setToolCardMode,
      stickyExpandVisibleByKey,
      fileCardScrollRefs,
      requestSafetyDecision,
      submittingSafetyReviewId,
      requestAuthorizationDecision,
      submittingAuthorizationId,
      onActivateCowriterFromDoc,
      onFocusCoplannerTask,
      onOpenSubagentView,
      onOpenConversation,
      hideShortThinking,
      onRecallInjection,
      recallingInjectionIds,
      composerCanAct,
    ],
  );

  const renderErrorRow = useCallback(
    (idx) => {
      const msg = messages[idx];
      if (!msg || msg.role !== "error") return null;
      const anchor = resolveRegenerateAnchor(messages, idx);
      return (
        <div key={`error-${idx}`} className="chat-error-item">
          <p className="error-message">{msg.content}</p>
          {anchor ? (
            <div className="markdown-content-toolbar markdown-content-toolbar-end">
              <button
                type="button"
                className="markdown-regenerate-btn"
                onClick={() => requestRegenerate(anchor)}
                disabled={!panelId || loading}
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
    },
    [messages, panelId, loading, requestRegenerate],
  );

  return (
    <>
      {conversationDeleted ? (
        <div className="chat-conversation-deleted">
          <p className="chat-conversation-deleted-text">对话已删除，点击关闭</p>
          <button type="button" className="chat-conversation-deleted-close" onClick={() => onRequestCloseTab?.(panelId)}>
            关闭
          </button>
        </div>
      ) : null}
      {!conversationDeleted && bootLoading ? <ChatSkeleton /> : null}
      {!conversationDeleted && !bootLoading && messages.length === 0 ? (
        <div className="empty">No messages yet. Start with a greeting.</div>
      ) : null}
      {/* 与 web 端 conversationFetchLoading 守卫等价：bootLoading 期间不渲染 messages，
         避免 setMessages 落在 await applyCowriterLayout 之前时，先 paint 一帧"居中 + default 布局"
         再 paint 一帧 cowriter 布局——也就是"先对话居中、过一会儿才变成 cowriter 双栏"那个老 bug。 */}
      {!conversationDeleted && !bootLoading && messages.length > 0 ? (
        <VirtualMessageList
          showAgentLoopDebug={showAgentLoopDebug}
          ref={virtualMessageListRef}
          chatMessagesScrollRef={chatMessagesScrollRef}
          messages={messages}
          messageKeyOffset={messageKeyOffset}
          nonVirtual={nonVirtual}
          conversation={conversation}
          conversationId={panelId}
          conversationFetchLoading={false}
          lastAssistantMessageIndex={lastAssistantMessageIndex}
          contextCompressPlacement={contextCompressPlacement}
          modelConfigSnapshot={modelConfigSnapshot}
          usageByAssistantIdx={usageByAssistantIdx}
          completedAtByAssistantIdx={completedAtByAssistantIdx}
          showTokenUsageInChat={showTokenUsageInChat}
          usageCurrencyDisplay={usageCurrencyDisplay}
          onActivateCowriterFromDoc={onActivateCowriterFromDoc}
          requestRegenerate={requestRegenerate}
          requestReprocess={requestReprocess}
          requestContinueAgent={requestContinueAgent}
          loading={loading}
          streaming={loading}
          streamingFromResume={streamingFromResume}
          activeRunContinuesTurn={activeRunContinuesTurn}
          currentAssistantBlocks={withoutPersistedInjections(currentAssistantEffective, messages)}
          streamBlocks={withoutPersistedInjections(streamBlocksEffective, messages)}
          liveInjections={liveInjections}
          streamStatusLabel={autoCompacting ? null : streamStatusLabel}
          autoCompacting={autoCompacting}
          trailingThinkingText={trailingThinkingText}
          assistantBubbleName="Flops"
          editingUserAfterIndex={editingUserAfterIndex}
          setEditingUserAfterIndex={setEditingUserAfterIndex}
          onEditComposerBridgeReady={onEditComposerBridgeReady}
          onEditComposerBridgeClear={onEditComposerBridgeClear}
          mergeStreamIntoLastAssistant={mergeStreamIntoLastAssistant}
          canContinueAgentTail={canContinueAgentTail}
          renderBlock={renderBlock}
          renderErrorRow={renderErrorRow}
          userMessageRegenDisabled={userMessageRegenDisabled}
          onShowMessageDetails={onShowMessageDetails}
          onOpenSubagentView={onOpenSubagentView}
              onOpenConversation={onOpenConversation}
        />
      ) : null}
      <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
    </>
  );
}

const ChatConversationMessages = memo(ChatConversationMessagesInner, arePropsEqual);

export default ChatConversationMessages;
