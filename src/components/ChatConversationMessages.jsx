import React, { Fragment, memo, useMemo } from "react";
import {
  mergeDocumentBlocks,
  MarkdownContent,
  ToolBlockRenderer,
  ToolPackageNavLineContent,
  ContextCompressDivider,
  UserMessageBubbleRow,
} from "../flops-chat-ui";
import DocumentBlockWrap from "./DocumentBlockWrap.jsx";
import { formatUsageTiny, formatUsageHoverDetail } from "../utils/formatUsage.js";
import { isToolPackageNav } from "../utils/chatToolPackageNav.js";

function arePropsEqual(prev, next) {
  return (
    prev.chatBottomRef === next.chatBottomRef &&
    prev.conversationDeleted === next.conversationDeleted &&
    prev.panelId === next.panelId &&
    prev.onRequestCloseTab === next.onRequestCloseTab &&
    prev.bootLoading === next.bootLoading &&
    prev.messages === next.messages &&
    prev.loading === next.loading &&
    prev.streamingText === next.streamingText &&
    prev.streamBlocksForUi === next.streamBlocksForUi &&
    prev.streamStatus === next.streamStatus &&
    prev.rawServerMessages === next.rawServerMessages &&
    prev.usageByAssistantIdx === next.usageByAssistantIdx &&
    prev.contextCompressPlacement === next.contextCompressPlacement &&
    prev.showTokenUsageInChat === next.showTokenUsageInChat &&
    prev.usageCurrencyDisplay === next.usageCurrencyDisplay &&
    prev.modelPriceReference === next.modelPriceReference &&
    prev.selectedModel === next.selectedModel &&
    prev.toolCardViewMode === next.toolCardViewMode &&
    prev.setToolCardMode === next.setToolCardMode &&
    prev.stickyExpandVisibleByKey === next.stickyExpandVisibleByKey &&
    prev.fileCardScrollRefs === next.fileCardScrollRefs &&
    prev.submittingSafetyReviewId === next.submittingSafetyReviewId &&
    prev.editingUserAfterIndex === next.editingUserAfterIndex &&
    prev.setEditingUserAfterIndex === next.setEditingUserAfterIndex &&
    prev.requestRegenerate === next.requestRegenerate &&
    prev.requestSafetyDecision === next.requestSafetyDecision &&
    prev.onActivateCowriterFromDoc === next.onActivateCowriterFromDoc &&
    prev.userMessageRegenDisabled === next.userMessageRegenDisabled
  );
}

function ChatConversationMessagesInner({
  chatBottomRef,
  conversationDeleted,
  panelId,
  onRequestCloseTab,
  bootLoading,
  messages,
  loading,
  streamingText,
  streamBlocksForUi,
  streamStatus,
  rawServerMessages,
  usageByAssistantIdx,
  contextCompressPlacement,
  showTokenUsageInChat,
  usageCurrencyDisplay,
  modelPriceReference,
  selectedModel,
  toolCardViewMode,
  setToolCardMode,
  stickyExpandVisibleByKey,
  fileCardScrollRefs,
  submittingSafetyReviewId,
  editingUserAfterIndex,
  setEditingUserAfterIndex,
  requestRegenerate,
  requestSafetyDecision,
  onActivateCowriterFromDoc,
  userMessageRegenDisabled,
}) {
  const streamBlocksForLoadingBubble = useMemo(() => {
    if (streamBlocksForUi.length > 0) return streamBlocksForUi;
    if (streamingText) return mergeDocumentBlocks([{ type: "text", content: streamingText }]);
    return [];
  }, [streamBlocksForUi, streamingText]);

  const renderBlock = (
    block,
    blockIdx,
    keyPrefix,
    regenOpts = null,
    usageHint = null,
    usageHoverTitle = null,
    compressHint = null,
    onCompressClick = null,
    compressAriaLabel = null,
  ) => {
    if (block.type === "text") {
      return (
        <div key={`${keyPrefix}-text-${blockIdx}`} className="assistant-text-block">
          <MarkdownContent
            text={block.content}
            showCopyButton={regenOpts?.showCopyButton ?? false}
            showRegenerateButton={regenOpts?.showRegenerateButton ?? false}
            onRegenerate={regenOpts?.onRegenerate}
            regenerateDisabled={regenOpts?.disabled}
            usageHint={usageHint || undefined}
            usageHoverTitle={usageHoverTitle || undefined}
            compressHint={compressHint || undefined}
            onCompressClick={typeof onCompressClick === "function" ? onCompressClick : undefined}
            compressAriaLabel={
              typeof compressAriaLabel === "string" && compressAriaLabel.trim()
                ? compressAriaLabel.trim()
                : undefined
            }
          />
        </div>
      );
    }
    if (block.type === "document_block") {
      return (
        <div key={`${keyPrefix}-doc-${blockIdx}`} className="assistant-doc-block">
          文档块
        </div>
      );
    }
    if (block.type === "tool") {
      if (isToolPackageNav(block.tool_name)) {
        return (
          <div key={`${keyPrefix}-tool-nav-${blockIdx}`} className="tool-package-nav-line">
            <ToolPackageNavLineContent name={block.tool_name} args={block.arguments} />
          </div>
        );
      }
      return (
        <ToolBlockRenderer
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
          onActivateCowriterFromDoc={onActivateCowriterFromDoc}
        />
      );
    }
    return null;
  };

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
      {!conversationDeleted && bootLoading && messages.length === 0 ? <div className="empty">加载中…</div> : null}
      {!conversationDeleted && !bootLoading && messages.length === 0 ? (
        <div className="empty">No messages yet. Start with a greeting.</div>
      ) : null}
      {!conversationDeleted && messages.length > 0
        ? (() => {
            const lastMsg = messages[messages.length - 1];
            const showNoAssistantReplyHint = !loading && !bootLoading && lastMsg?.role === "user";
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
                  const segmentTiny =
                    showTokenUsageInChat && usageByAssistantIdx[idx]
                      ? formatUsageTiny(usageByAssistantIdx[idx], { currencyMode: usageCurrencyDisplay })
                      : "";
                  const segmentUsageHoverBase =
                    showTokenUsageInChat && usageByAssistantIdx[idx]
                      ? formatUsageHoverDetail(usageByAssistantIdx[idx], {
                          currencyMode: usageCurrencyDisplay,
                          modelPriceReference,
                          selectedModelId: selectedModel,
                          scope: "segment",
                        })
                      : "";
                  const ccPl = contextCompressPlacement;
                  const ccInside = ccPl?.kind === "insideAssistantBlocks" && ccPl.assistantMessageIndex === idx;
                  const ccBlockInsert =
                    ccInside && Array.isArray(msg.blocks) && msg.blocks.length > 0
                      ? Math.min(ccPl.insertBeforeBlockIndex, msg.blocks.length)
                      : -1;

                  if (isUser) {
                    const afterUserIndex = messages.slice(0, idx + 1).filter((m) => m.role === "user").length - 1;
                    return (
                      <Fragment key={`user-${idx}`}>
                        {contextCompressPlacement?.kind === "beforeIndex" &&
                        idx === contextCompressPlacement.insertBeforeIndex ? (
                          <ContextCompressDivider
                            activeSummary={contextCompressPlacement.activeSummary}
                            rawMessages={rawServerMessages}
                          />
                        ) : null}
                        <UserMessageBubbleRow
                          content={msg.content}
                          metadata={msg.metadata}
                          afterUserIndex={afterUserIndex}
                          requestRegenerate={requestRegenerate}
                          regenDisabled={userMessageRegenDisabled}
                          editingActive={editingUserAfterIndex === afterUserIndex}
                          onRequestEdit={() => setEditingUserAfterIndex(afterUserIndex)}
                          onDismissEdit={() => setEditingUserAfterIndex(null)}
                        />
                      </Fragment>
                    );
                  }

                  const regenDisabled = !panelId || loading || bootLoading;
                  const onRegenerateForThis = afterUserIndex >= 0 ? () => requestRegenerate(afterUserIndex) : undefined;
                  const canRegenerate = afterUserIndex >= 0;

                  return (
                    <div key={`assistant-${idx}`} className="assistant-bubble-wrap">
                      <div className="bubble assistant-bubble">
                        <span className="bubble-role">Flops</span>
                        {msg.blocks && msg.blocks.length > 0 ? (
                          <>
                            <div className="tool-cards-wrap">
                              {msg.blocks.map((block, blockIdx) => {
                                const regenOpts =
                                  block.type === "text" && blockIdx === lastTextBlockIdx
                                    ? {
                                        onRegenerate: onRegenerateForThis,
                                        disabled: regenDisabled,
                                        showCopyButton: true,
                                        showRegenerateButton: canRegenerate,
                                      }
                                    : null;
                                const usageHintForBlock =
                                  block.type === "text" && blockIdx === lastTextBlockIdx
                                    ? segmentTiny || undefined
                                    : undefined;
                                const usageHoverForBlock =
                                  block.type === "text" && blockIdx === lastTextBlockIdx
                                    ? segmentUsageHoverBase || undefined
                                    : undefined;
                                return (
                                  <Fragment key={`msg-${idx}-blkwrap-${blockIdx}`}>
                                    {ccInside && ccBlockInsert === blockIdx && blockIdx < msg.blocks.length ? (
                                      <ContextCompressDivider
                                        activeSummary={ccPl.activeSummary}
                                        rawMessages={rawServerMessages}
                                      />
                                    ) : null}
                                    {block.type === "document_block" ? (
                                      <DocumentBlockWrap key={`msg-doc-${idx}-${blockIdx}`} block={block} />
                                    ) : (
                                      renderBlock(
                                        block,
                                        blockIdx,
                                        `msg-${idx}`,
                                        regenOpts,
                                        usageHintForBlock,
                                        usageHoverForBlock,
                                        null,
                                        null,
                                        null,
                                      )
                                    )}
                                  </Fragment>
                                );
                              })}
                              {ccInside && ccBlockInsert >= msg.blocks.length ? (
                                <ContextCompressDivider
                                  activeSummary={ccPl.activeSummary}
                                  rawMessages={rawServerMessages}
                                />
                              ) : null}
                            </div>
                            {showTokenUsageInChat && segmentTiny && lastTextBlockIdx < 0 ? (
                              <div className="assistant-text-block assistant-usage-toolbar-only">
                                <MarkdownContent
                                  text=""
                                  usageHint={segmentTiny || undefined}
                                  usageHoverTitle={segmentUsageHoverBase || undefined}
                                />
                              </div>
                            ) : null}
                            {lastTextBlockIdx === -1 && afterUserIndex >= 0 ? (
                              <div className="markdown-content-toolbar markdown-content-toolbar-end">
                                <button
                                  type="button"
                                  className="markdown-regenerate-btn"
                                  onClick={() => requestRegenerate(afterUserIndex)}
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
                          </>
                        ) : (
                          <>
                            {ccInside && ccPl.insertBeforeBlockIndex <= 0 ? (
                              <ContextCompressDivider
                                activeSummary={ccPl.activeSummary}
                                rawMessages={rawServerMessages}
                              />
                            ) : null}
                            <div className="assistant-text-block">
                              <MarkdownContent
                                text={msg.content || ""}
                                showCopyButton={isLastAssistant}
                                showRegenerateButton={canRegenerate}
                                onRegenerate={onRegenerateForThis}
                                regenerateDisabled={regenDisabled}
                                usageHint={segmentTiny || undefined}
                                usageHoverTitle={segmentUsageHoverBase || undefined}
                              />
                            </div>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
                {contextCompressPlacement?.kind === "afterLastVisible" && messages.length > 0 ? (
                  <ContextCompressDivider
                    activeSummary={contextCompressPlacement.activeSummary}
                    rawMessages={rawServerMessages}
                  />
                ) : null}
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
                            regenerateDisabled={!panelId || loading}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </>
            );
          })()
        : null}
      {!conversationDeleted && loading ? (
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
              const streamBlocks = streamBlocksForLoadingBubble;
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
                    block.type === "document_block" ? (
                      <DocumentBlockWrap key={`stream-doc-${idx}`} block={block} />
                    ) : (
                      renderBlock(block, idx, "stream", null, undefined, undefined, null, null, null)
                    ),
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      ) : null}
      <div ref={chatBottomRef} aria-hidden="true" style={{ height: 0 }} />
    </>
  );
}

const ChatConversationMessages = memo(ChatConversationMessagesInner, arePropsEqual);

export default ChatConversationMessages;
