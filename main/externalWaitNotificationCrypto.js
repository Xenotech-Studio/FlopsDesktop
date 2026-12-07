const { createCipheriv, randomBytes } = require('node:crypto');
const { requestRuntime } = require('../bridge/runtimeClient');

async function getWaitNotificationKey(conversationId) {
  const result = await requestRuntime('/core/chat/kconv', {
    method: 'POST', timeoutMs: 5000,
    body: JSON.stringify({ conversation_id: conversationId }),
  });
  if (result?.conversation_id !== conversationId || typeof result.k_conv_b64 !== 'string') return undefined;
  const key = Buffer.from(result.k_conv_b64, 'base64');
  if (key.length === 32) return key;
  key.fill(0);
  return undefined;
}

async function canSealWaitNotification(conversationId) {
  const key = await getWaitNotificationKey(conversationId);
  key?.fill(0);
  return Boolean(key);
}

async function sealWaitNotification(conversationId, origin, phase, id, notification) {
  const key = await getWaitNotificationKey(conversationId);
  if (!key) return undefined;
  try {
    // The existing conversation field envelope: 12-byte nonce, ciphertext, 16-byte GCM tag.
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const payload = JSON.stringify({ conversationId, origin, phase, id, notification });
    return Buffer.concat([nonce, cipher.update(payload, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  } finally {
    key.fill(0);
  }
}

async function sealAgentWaitNotification(conversationId, agentId, origin, phase, id, notification) {
  const reply = await requestRuntime('/core/chat/wait_notification/seal', {
    method: 'POST', timeoutMs: 5000,
    body: JSON.stringify({ conversationId, agentId, origin, phase, id, notification }),
  });
  return typeof reply?.ciphertext === 'string' ? reply.ciphertext : undefined;
}

async function getWaitWakeWires(conversationId) {
  if (typeof conversationId !== 'string' || !conversationId) return {};
  try {
    const reply = await requestRuntime('/core/chat/wait_notification/wire', {
      method: 'POST', timeoutMs: 5000,
      body: JSON.stringify({ conversationId }),
    });
    const out = {};
    if (typeof reply?.k_conv_wire === 'string' && reply.k_conv_wire) out.k_conv_wire = reply.k_conv_wire;
    if (typeof reply?.k_agent_wire === 'string' && reply.k_agent_wire) out.k_agent_wire = reply.k_agent_wire;
    return out;
  } catch (_) {
    return {};
  }
}

async function createWaitCompletionKey(conversationId, origin, requestId, agentId = undefined) {
  if (typeof conversationId !== 'string' || !conversationId || typeof origin !== 'string' || !origin ||
      typeof requestId !== 'string' || !requestId) return undefined;
  try {
    const body = { conversationId, origin, requestId, ...(agentId ? { agentId } : {}) };
    const reply = await requestRuntime('/core/chat/wait_notification/completion_key', {
      method: 'POST', timeoutMs: 5000,
      body: JSON.stringify(body),
    });
    if (typeof reply?.pubkey === 'string' && reply.pubkey &&
        typeof reply?.key_ciphertext === 'string' && reply.key_ciphertext) {
      return { pubkey: reply.pubkey, keyCiphertext: reply.key_ciphertext };
    }
    return undefined;
  } catch (_) {
    return undefined;
  }
}

module.exports = {
  canSealWaitNotification, sealWaitNotification, sealAgentWaitNotification,
  getWaitWakeWires, createWaitCompletionKey,
};
