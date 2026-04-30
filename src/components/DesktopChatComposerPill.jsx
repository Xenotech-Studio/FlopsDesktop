import React, { useCallback } from "react";
import ComposerAttachWithFlowdoc from "./ComposerAttachWithFlowdoc.jsx";
import { useComposerStackedLayout } from "../utils/useComposerStackedLayout.js";

/**
 * 桌面端三个 composer 站点共用的 form + pill：
 * - 隐藏文件 input + 加号菜单（ComposerAttachWithFlowdoc）
 * - textarea（受控 value/onChange、Enter 提交、Shift+Enter 换行、IME 兼容）
 * - 发送 / 停止 按钮（按 loading 切态；showStopButton=false 仅显示发送）
 *
 * **不**包含附件预览行 / ref chip 行 —— 由各站点在外面渲染（welcome 与 panel 的 chrome 不一样）。
 *
 * Props 设计与三站点的 inline 旧实现一一对应；引入此组件后行为应严格不变。
 */
export default function DesktopChatComposerPill({
  value,
  onChange,
  onSubmit,
  onStop,
  loading = false,
  canSend,
  /** 同时禁 attach 按钮 + textarea；常用于「会话首屏 boot 加载未完成」 */
  disabled = false,
  /** 显式只禁 textarea；不传时跟随 disabled。welcome/mirror 传 false 让用户在流式期间继续打草稿 */
  textareaDisabled,
  attachmentInputRef,
  onAttachmentSelected,
  getAuthHeaders,
  flowdocTxBase,
  getConversationId,
  onPickFlowDocRef,
  messageTextareaRef,
  placeholder = "Type a message",
  /** 仅 panel/mirror 走「按钮在 loading 时切到 ■」；welcome 不允许打断这条流，传 false */
  showStopButton = true,
  className,
}) {
  const textareaDisabledFinal = typeof textareaDisabled === "boolean" ? textareaDisabled : disabled;
  const composerStacked = useComposerStackedLayout(value, messageTextareaRef);

  const handleKeyDown = useCallback(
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

  const isStopMode = Boolean(loading && showStopButton);

  return (
    <form onSubmit={onSubmit} className={className || "chat-composer-inline-form"}>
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
          setMessageInput={onChange}
          messageTextareaRef={messageTextareaRef}
          getAuthHeaders={getAuthHeaders}
          flowdocTxBase={flowdocTxBase}
          getConversationId={getConversationId}
          onPickFlowDocRef={onPickFlowDocRef}
        />
        <textarea
          ref={messageTextareaRef}
          className="composer-field"
          rows={1}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          disabled={textareaDisabledFinal}
          autoComplete="off"
          spellCheck
        />
        <button
          type={isStopMode ? "button" : "submit"}
          onClick={isStopMode ? onStop : undefined}
          disabled={isStopMode ? false : !canSend}
          className={`send-button${isStopMode ? " is-stop" : ""}`}
          aria-label={isStopMode ? "Stop" : "Send"}
        >
          {isStopMode ? "■" : "↑"}
        </button>
      </div>
    </form>
  );
}
