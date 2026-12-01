import { base64ToBytes } from "../flops-chat-ui/crypto/aes.js";
import { decodeReplyRecommendations } from "./decodeReplyRecommendations.js";

export async function loadReplyRecommendations({ serverBase, conversationId, headers, signal, coreApi }) {
  const query = new URLSearchParams({ conversation_id: conversationId });
  const response = await fetch(`${serverBase}/api/chat/v2/reply-recommendations?${query}`, {
    headers, signal, cache: "no-store",
  });
  if (response.status >= 500) throw new Error("Recommendation request unavailable");
  if (!response.ok) return null;
  const payload = await response.json();
  if (!payload || payload.scope || signal.aborted || payload.conversation_id !== conversationId) return null;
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
