import { chatInstantEpoch } from "../flops-chat-ui/utils/formatMessageTime.js";

const hour = 60 * 60 * 1000;
const day = 24 * hour;

export function latestConversationInstant(messages) {
  const last = messages?.findLast(message =>
    (message?.role === "user" || message?.role === "assistant") &&
    message.isMeta !== true && message.kind !== "meta" && message.kind !== "task_event" &&
    message.kind !== "reasoning" &&
    !(message.role === "user" && typeof message.content === "string" &&
      message.content.trimStart().startsWith("<meta>"))
  );
  // A missing timestamp on the latest turn does not justify using an older turn.
  const timestamp = chatInstantEpoch(last?.metadata?.timestamp);
  const epoch = Number.isFinite(timestamp) ? timestamp : chatInstantEpoch(last?.created_at);
  return epoch > 0 && Number.isFinite(epoch) ? epoch : null;
}

export function conversationResumeSuggestion(epoch, now = Date.now()) {
  if (!Number.isFinite(epoch) || !Number.isFinite(now)) return null;
  const elapsed = now - epoch;
  if (elapsed < 3 * hour) return null;
  const unit = elapsed >= day ? day : hour;
  const amount = Math.floor(elapsed / unit);
  return {
    text: `${amount} ${unit === day ? "天" : "小时"}过去了，我们之前在聊什么来着？`,
    nextChange: epoch + (amount + 1) * unit,
  };
}

export function resolveReplySuggestionOptions(resumeText, modelOptions) {
  if (resumeText) return [resumeText];
  return modelOptions;
}

export function prependConversationResumeSuggestion(text, options) {
  if (!text) return options;
  return [...new Set([text, ...(options || [])])].slice(0, 3);
}
