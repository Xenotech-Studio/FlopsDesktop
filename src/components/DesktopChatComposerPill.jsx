import React, { useCallback, useRef } from "react";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedForSlate } from "../utils/useComposerStackedForSlate.js";
import MiniSlateComposer from "./MiniSlateComposer.jsx";

/**
 * 桌面端 composer：与 FlopsWeb 对齐的 Slate 内联 ref/skill pill + 加号菜单 + 发送。
 */
export default function DesktopChatComposerPill({
  composerRef,
  composerSnapshot,
  onComposerChange,
  onSubmit,
  onStop,
  loading = false,
  canSend,
  disabled = false,
  textareaDisabled,
  attachmentInputRef,
  onAttachmentSelected,
  getAuthHeaders,
  flowdocTxBase,
  getConversationId,
  onPickFlowDocRef,
  onPasteText,
  placeholder = "Type a message",
  showStopButton = true,
  className,
}) {
  const formRef = useRef(null);
  const textareaDisabledFinal = typeof textareaDisabled === "boolean" ? textareaDisabled : disabled;
  const composerStacked = useComposerStackedForSlate({
    isEmpty: composerSnapshot.isEmpty,
    isMultiline: composerSnapshot.isMultiline,
  });

  const isEmpty = Boolean(composerSnapshot.isEmpty);
  const handleComposerSend = useCallback(() => {
    // P2：跑动中有字 → 入待发队列（提交走 onSubmit 分流）；空则不动（停止只走按钮）
    if (loading) {
      if (isEmpty) return;
      formRef.current?.requestSubmit();
      return;
    }
    if (!canSend) return;
    formRef.current?.requestSubmit();
  }, [loading, canSend, isEmpty]);

  // 仅在跑动中且 composer 为空时才是「停止」；跑动中有字则是「入队发送」(↑)
  const isStopMode = Boolean(loading && showStopButton && isEmpty);

  return (
    <form ref={formRef} onSubmit={onSubmit} className={className || "chat-composer-inline-form"}>
      <div className={`composer-pill${composerStacked ? " composer-pill--stacked" : ""}`}>
        <input
          ref={attachmentInputRef}
          type="file"
          accept="*/*"
          multiple
          className="hidden-file-input"
          onChange={onAttachmentSelected}
        />
        <ComposerAttachWithFlowdoc
          disabled={disabled}
          attachmentInputRef={attachmentInputRef}
          getAuthHeaders={getAuthHeaders}
          flowdocTxBase={flowdocTxBase}
          getConversationId={getConversationId}
          onPickFlowDocRef={onPickFlowDocRef}
          composerRef={composerRef}
        />
        <div className="composer-input-wrap">
          <MiniSlateComposer
            ref={composerRef}
            disabled={textareaDisabledFinal}
            placeholder={placeholder}
            onChange={onComposerChange}
            onSend={handleComposerSend}
            onPasteText={onPasteText}
          />
        </div>
        <button
          type={isStopMode ? "button" : "submit"}
          onClick={isStopMode ? onStop : undefined}
          disabled={isStopMode ? false : loading ? isEmpty : !canSend}
          className={`send-button${isStopMode ? " is-stop" : ""}`}
          aria-label={isStopMode ? "Stop" : "Send"}
        >
          {isStopMode ? "■" : "↑"}
        </button>
      </div>
    </form>
  );
}
