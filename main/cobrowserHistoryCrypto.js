'use strict';
// Reuse the password vault's authenticated format; bulk snapshots run off the main thread.
const { parentPort } = require('node:worker_threads');
const { seal, open } = require('./passwords/PasswordVault');
parentPort.on('message', ({ id, action, key, bytes, record, aad }) => {
  const secret = Buffer.from(key); let plain;
  try {
    if (action === 'seal') { plain = Buffer.from(bytes); parentPort.postMessage({ id, result: seal(secret, plain, aad) }); }
    else { plain = open(secret, record, aad); parentPort.postMessage({ id, result: plain.toString('utf8') }); }
  } catch { parentPort.postMessage({ id, error: true }); }
  finally { secret.fill(0); plain?.fill(0); }
});
