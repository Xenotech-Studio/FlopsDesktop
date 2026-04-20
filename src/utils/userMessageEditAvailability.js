/**
 * 与 FlopsWeb ChatMessagesThread 对齐：流式进行中须允许点用户消息铅笔（loading 与 streaming 同时为 true 时不应仅因 loading 禁用）。
 * Desktop 无单独 streaming 布尔，用 streamStatus / 流式块 / streamingText 推断助手流是否已开始。
 */

export function isAssistantStreamActiveForUserEdit({ streamingText, currentAssistantBlocks, streamStatus }) {
  return (
    Boolean(String(streamingText || "").trim()) ||
    (Array.isArray(currentAssistantBlocks) && currentAssistantBlocks.length > 0) ||
    Boolean(String(streamStatus || "").trim())
  );
}

export function userMessageRegenDisabledConversationPanel({
  panelId,
  bootLoading,
  loading,
  streamingText,
  currentAssistantBlocks,
  streamStatus,
}) {
  const streamActive = isAssistantStreamActiveForUserEdit({
    streamingText,
    currentAssistantBlocks,
    streamStatus,
  });
  return !String(panelId || "").trim() || bootLoading || (loading && !streamActive);
}

export function userMessageRegenDisabledStreamMirror({
  conversationId,
  loading,
  streamingText,
  currentAssistantBlocks,
  streamStatus,
}) {
  const streamActive = isAssistantStreamActiveForUserEdit({
    streamingText,
    currentAssistantBlocks,
    streamStatus,
  });
  return !String(conversationId || "").trim() || (loading && !streamActive);
}
