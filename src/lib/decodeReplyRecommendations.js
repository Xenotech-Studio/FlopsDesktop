import { aesGcmDecrypt, base64ToBytes } from '../flops-chat-ui/crypto/aes.js';

const coreIdentityFields = ['conversation_id', 'run_id', 'assistant_msg_id', 'message_version'];

function hasValidIdentity(payload) {
  return Boolean(
    payload &&
    ['conversation_id', 'run_id', 'assistant_msg_id'].every(
      field => typeof payload[field] === 'string' && payload[field].length > 0,
    ) &&
    Number.isInteger(payload.message_version) &&
    payload.message_version >= 0,
  );
}

function isValidExpiry(value, { allowPersistent }) {
  if (allowPersistent) {
    return value == null || Number.isFinite(value);
  }
  return Number.isFinite(value) && value * 1000 > Date.now();
}

function isCurrentEnvelope(payload, { allowPersistent = false } = {}) {
  return hasValidIdentity(payload) && isValidExpiry(payload.expires_at, { allowPersistent });
}

export async function decodeReplyRecommendations(payload, getKey) {
  const persistent = payload?.persistent === true;
  if (!isCurrentEnvelope(payload, { allowPersistent: persistent })) return null;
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
    if (!decoded || !coreIdentityFields.every(field => decoded[field] === payload[field])) return null;
    if (!persistent) {
      if (decoded.expires_at !== payload.expires_at) return null;
    } else {
      // Encrypted persistent recommendations MUST carry persistent=true inside the K_conv-authenticated
      // ciphertext so an expired legacy record cannot be upgraded by mutating outer metadata.
      if (decoded.persistent !== true) return null;
      if (payload.expires_at != null && decoded.expires_at != null && decoded.expires_at !== payload.expires_at) {
        return null;
      }
    }
  }
  const { options } = decoded;
  if (!Array.isArray(options) || options.length < 1 || options.length > 3 ||
    options.some(option => typeof option !== 'string' || !option.trim() || /[\r\n]/.test(option)) ||
    new Set(options).size !== options.length || !isCurrentEnvelope(decoded, { allowPersistent: persistent })) return null;
  return persistent
    ? { ...decoded, encrypted, persistent: true, expires_at: null }
    : { ...decoded, encrypted, persistent: false };
}
