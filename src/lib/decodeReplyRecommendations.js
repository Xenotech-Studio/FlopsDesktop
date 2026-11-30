import { aesGcmDecrypt, base64ToBytes } from '../flops-chat-ui/crypto/aes.js';

const identityFields = ['conversation_id', 'run_id', 'assistant_msg_id', 'message_version', 'expires_at'];

function isCurrentEnvelope(payload) {
  return payload && ['conversation_id', 'run_id', 'assistant_msg_id'].every(
    field => typeof payload[field] === 'string' && payload[field].length > 0,
  ) && Number.isInteger(payload.message_version) && payload.message_version >= 0
    && Number.isFinite(payload.expires_at) && payload.expires_at * 1000 > Date.now();
}

export async function decodeReplyRecommendations(payload, getKey) {
  if (!isCurrentEnvelope(payload)) return null;
  const encrypted = Object.hasOwn(payload, 'ciphertext');
  let decoded = payload;
  if (encrypted) {
    if (typeof payload.ciphertext !== 'string' || Object.hasOwn(payload, 'options')) return null;
    try {
      const key = await getKey(payload.conversation_id);
      if (!key) return null;
      const bytes = aesGcmDecrypt(base64ToBytes(payload.ciphertext), key);
      decoded = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
    if (!decoded || !identityFields.every(field => decoded[field] === payload[field])) return null;
  }
  const { options } = decoded;
  if (!Array.isArray(options) || options.length < 1 || options.length > 3 ||
    options.some(option => typeof option !== 'string' || !option.trim() || /[\r\n]/.test(option)) ||
    new Set(options).size !== options.length || !isCurrentEnvelope(decoded)) return null;
  return { ...decoded, encrypted };
}
