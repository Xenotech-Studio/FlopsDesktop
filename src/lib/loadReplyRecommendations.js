import { base64ToBytes } from "../flops-chat-ui/crypto/aes.js";
import { decodeReplyRecommendations } from "./decodeReplyRecommendations.js";

function isValidGeneratingMarker(payload, conversationId) {
  return Boolean(
    payload &&
    payload.status === "generating" &&
    payload.conversation_id === conversationId &&
    typeof payload.run_id === "string" && payload.run_id.length > 0 &&
    typeof payload.assistant_msg_id === "string" && payload.assistant_msg_id.length > 0 &&
    Number.isInteger(payload.message_version) && payload.message_version >= 0,
  );
}

export async function loadReplyRecommendations({ serverBase, conversationId, headers, signal, coreApi }) {
  const query = new URLSearchParams({ conversation_id: conversationId, include_status: "true" });
  const response = await fetch(`${serverBase}/api/chat/v2/reply-recommendations?${query}`, {
    headers, signal, cache: "no-store",
  });
  if (response.status >= 500) throw new Error("Recommendation request unavailable");
  if (!response.ok) return null;
  const payload = await response.json();
  if (!payload || payload.scope || signal.aborted || payload.conversation_id !== conversationId) return null;
  if (payload.status === "generating") {
    return isValidGeneratingMarker(payload, conversationId)
      ? {
          status: "generating",
          conversation_id: payload.conversation_id,
          run_id: payload.run_id,
          assistant_msg_id: payload.assistant_msg_id,
          message_version: payload.message_version,
        }
      : null;
  }
  const metadata = await coreApi?.getConversationMeta?.(conversationId);
  const conversation = metadata?.conversation;
  if (!conversation || signal.aborted ||
    Boolean(conversation.encrypted) !== Object.hasOwn(payload, "ciphertext")) return null;
  let key;
  try {
    return await decodeReplyRecommendations(payload, async id => {
      const result = await coreApi.getConversationKConv({ conversation_id: id });
      if (result?.conversation_id !== id || !result.k_conv_b64 || signal.aborted) return null;
      key = base64ToBytes(result.k_conv_b64);
      return key;
    });
  } finally {
    key?.fill(0);
  }
}
