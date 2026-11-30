const { createCipheriv, randomBytes } = require('node:crypto');
const { requestRuntime } = require('../bridge/runtimeClient');

async function sealWaitNotification(conversationId, origin, phase, id, notification) {
  if (!Object.keys(notification).length) return undefined;
  const result = await requestRuntime('/core/chat/kconv', {
    method: 'POST', timeoutMs: 5000,
    body: JSON.stringify({ conversation_id: conversationId }),
  });
  if (result?.conversation_id !== conversationId || typeof result.k_conv_b64 !== 'string') return undefined;
  const key = Buffer.from(result.k_conv_b64, 'base64');
  try {
    if (key.length !== 32) return undefined;
    // The existing conversation field envelope: 12-byte nonce, ciphertext, 16-byte GCM tag.
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const payload = JSON.stringify({ conversationId, origin, phase, id, notification });
    return Buffer.concat([nonce, cipher.update(payload, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64');
  } finally {
    key.fill(0);
  }
}

module.exports = { sealWaitNotification };
