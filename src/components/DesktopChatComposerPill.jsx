import React, { useCallback, useEffect, useRef, useState } from "react";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedForSlate } from "../utils/useComposerStackedForSlate.js";
import MiniSlateComposer from "./MiniSlateComposer.jsx";
import { VoiceDictationSession } from "../utils/voiceDictation.js";

/**
 * 桌面端 composer：与 FlopsWeb 对齐的 Slate 内联 ref/skill pill + 加号菜单 + 发送。
 * 发送键空闲时（没字、没附件、没跑动）化身麦克风按钮，点击启动实时语音听写。
 */
export default function DesktopChatComposerPill({
  composerRef,
  composerSnapshot,
  onComposerChange,
  onSubmit,
  onComposerKeyDown,
  onStop,
  loading = false,
  canSend,
  disabled = false,
  textareaDisabled,
  attachmentInputRef,
  onAttachmentSelected,
  getAuthHeaders,
  token = "",
  serverBaseUrl = "",
  flowdocTxBase,
  getConversationId,
  onPickFlowDocRef,
  onPasteText,
  placeholder = "Type a message",
  showStopButton = true,
  className,
  pendingAttachments = [],
  conversationId,
}) {
  const formRef = useRef(null);
  const textareaDisabledFinal = typeof textareaDisabled === "boolean" ? textareaDisabled : disabled;
  const composerStacked = useComposerStackedForSlate({
    isEmpty: composerSnapshot.isEmpty,
    isMultiline: composerSnapshot.isMultiline,
  });

  const isEmpty = Boolean(composerSnapshot.isEmpty);

  const handleComposerSend = useCallback(() => {
    if (loading) {
      if (isEmpty) return;
      formRef.current?.requestSubmit();
      return;
    }
    if (!canSend) return;
    formRef.current?.requestSubmit();
  }, [loading, canSend, isEmpty]);

  const isStopMode = Boolean(loading && showStopButton && isEmpty);

  // -------------------- 语音听写 --------------------
  const [dictationState, setDictationState] = useState("idle");
  const [dictationError, setDictationError] = useState("");
  const dictationSessionRef = useRef(null);
  const dictationErrorTimerRef = useRef(null);

  const flashDictationError = useCallback((message) => {
    setDictationError(message);
    if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    dictationErrorTimerRef.current = setTimeout(() => setDictationError(""), 4000);
  }, []);

  const stopDictationSession = useCallback(
    (commit) => {
      const session = dictationSessionRef.current;
      if (!session) return;
      if (commit) {
        session.stop();
        setDictationState("finalizing");
      } else {
        session.cancel();
        dictationSessionRef.current = null;
        composerRef.current?.dictationCancel();
        setDictationState("idle");
      }
    },
    [composerRef],
  );

  const onMicClick = useCallback(async () => {
    if (dictationState === "finalizing") return;
    if (dictationState === "recording" || dictationState === "starting") {
      stopDictationSession(true);
      return;
    }
    setDictationState("starting");
    composerRef.current?.dictationBegin();
    const session = new VoiceDictationSession({
      token,
      serverBaseUrl,
      onResult: (text) => {
        composerRef.current?.dictationUpdate(text);
      },
      onDone: (finalText) => {
        if (dictationSessionRef.current === session) dictationSessionRef.current = null;
        composerRef.current?.dictationCommit(finalText || "");
        setDictationState("idle");
        requestAnimationFrame(() => composerRef.current?.focus());
      },
      onError: (message) => {
        if (dictationSessionRef.current === session) dictationSessionRef.current = null;
        composerRef.current?.dictationCommit(session.lastText || "");
        setDictationState("idle");
        flashDictationError(message);
      },
    });
    dictationSessionRef.current = session;
    await session.start();
    if (dictationSessionRef.current === session && session.state === "recording") {
      setDictationState("recording");
    }
  }, [dictationState, stopDictationSession, composerRef, token, serverBaseUrl, flashDictationError]);

  // 切换对话 / 卸载时放弃进行中的听写
  useEffect(() => {
    return () => {
      if (dictationSessionRef.current) {
        dictationSessionRef.current.cancel();
        dictationSessionRef.current = null;
      }
      if (dictationErrorTimerRef.current) clearTimeout(dictationErrorTimerRef.current);
    };
  }, [conversationId]);

  const dictationActive = dictationState !== "idle";
  const composerMicMode =
    !dictationActive && !loading && isEmpty && pendingAttachments.length === 0;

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
            onKeyDown={onComposerKeyDown}
            onPasteText={onPasteText}
          />
        </div>
        {dictationError ? (
          <div className="composer-dictation-error" role="alert">
            {dictationError}
          </div>
        ) : null}
        <button
          type={dictationActive || composerMicMode ? "button" : isStopMode ? "button" : "submit"}
          onClick={
            dictationActive || composerMicMode
              ? onMicClick
              : isStopMode
                ? onStop
                : undefined
          }
          disabled={
            dictationActive
              ? dictationState === "finalizing"
              : composerMicMode
                ? disabled
                : isStopMode
                  ? false
                  : loading
                    ? isEmpty
                    : !canSend
          }
          className={`send-button${isStopMode && !dictationActive ? " is-stop" : ""}${
            dictationActive ? " is-dictation" : ""
          }${dictationState === "finalizing" ? " is-finalizing" : ""}`}
          aria-label={
            dictationActive
              ? dictationState === "finalizing"
                ? "正在定稿…"
                : "结束语音输入"
              : composerMicMode
                ? "语音输入"
                : isStopMode
                  ? "Stop"
                  : "Send"
          }
          title={
            dictationActive ? "结束语音输入" : composerMicMode ? "语音输入" : undefined
          }
        >
          {dictationActive || composerMicMode ? (
            <svg viewBox="0 0 24 24" fill="none" className="mic-icon" aria-hidden="true">
              <rect x="9" y="3" width="6" height="11" rx="3" stroke="currentColor" strokeWidth="1.5" />
              <path
                d="M5.5 11.5a6.5 6.5 0 0 0 13 0"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
              <path d="M12 18v3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
          ) : isStopMode ? (
            "■"
          ) : (
            "↑"
          )}
        </button>
      </div>
    </form>
  );
}
