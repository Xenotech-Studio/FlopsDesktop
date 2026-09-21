const metaFlag = (value) => value === true || value === 1 || value === "true";

function isRealMessage(message) {
  return message && (message.role === "user" || message.role === "assistant") &&
    !metaFlag(message.isMeta) && !metaFlag(message.metadata?.isMeta) &&
    message.kind !== "task_event" && message.arrival !== "injection";
}

/** 只看本地已加载内容；raw 保留真实 role，避免 tool/注入被 UI 合并成 assistant 后误判。 */
export function hasConversationAgentMessages(messages = [], rawMessages = []) {
  if (rawMessages.some(isRealMessage)) return true;
  return messages.some((message) => {
    if (!isRealMessage(message)) return false;
    if (message.role === "user") return true;
    // 本地乐观回复还没落库；只有工具/事件的合成气泡不算真实 assistant 消息。
    if (Array.isArray(message.blocks) && message.blocks.length) {
      return message.blocks.some((block) => block.type === "text" || block.type === "thinking");
    }
    return Boolean(message.content && message.content !== "(empty)");
  });
}
