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

const pendingAgentReceipts = new Set();

function wakeAgentWaitNotification(context, waitId, phase, id, fields) {
  const agentId = fields.notification_agent_id;
  const ciphertext = fields.notification_agent_ciphertext;
  if (!agentId || !ciphertext) return;
  const job = JSON.stringify([context.conversationId, waitId, phase]);
  if (pendingAgentReceipts.has(job)) return;
  pendingAgentReceipts.add(job);
  const body = JSON.stringify({
    conversationId: context.conversationId, agentId, origin: context.origin,
    phase, id, ciphertext, waitId,
  });
  const advance = async () => {
    try {
      const reply = await requestRuntime('/core/chat/wait_notification/open', {
        method: 'POST', timeoutMs: 20000, body,
      });
      if (reply?.summaryPending) {
        setTimeout(advance, 1800).unref();
        return;
      }
    } catch (_) {
      // A later card mount can resume the durable job after Core reconnects.
    }
    pendingAgentReceipts.delete(job);
  };
  void advance();
}

module.exports = { canSealWaitNotification, sealWaitNotification, sealAgentWaitNotification, wakeAgentWaitNotification };
