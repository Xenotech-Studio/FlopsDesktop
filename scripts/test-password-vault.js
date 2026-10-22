'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { PasswordVault } = require('../main/passwords/PasswordVault');
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-vault-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const osKey = crypto.randomBytes(32);
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: str => { const nonce = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', osKey, nonce);
      const bytes = Buffer.concat([c.update(str), c.final()]); return Buffer.concat([nonce, c.getAuthTag(), bytes]); },
    decryptString: buf => { const c = crypto.createDecipheriv('aes-256-gcm', osKey, buf.subarray(0, 12));
      c.setAuthTag(buf.subarray(12, 28)); return Buffer.concat([c.update(buf.subarray(28)), c.final()]).toString(); },
  };
  const config = { file: path.join(dir, 'vault.json'), safeStorage, platform: 'darwin' };
  const vault = new PasswordVault(config); t.after(() => vault.lock());
  return { vault, config, dir };
}
const credential = { origin: 'https://accounts.example.com', username: 'synthetic-user', password: 'synthetic-password-ONLY' };
test('consent gates all safeStorage calls; retry proves decrypt and never creates plaintext', t => {
  const { config, dir } = setup(t);
  let available = false, decryptAllowed = false, calls = 0;
  const storage = { ...config.safeStorage,
    isEncryptionAvailable: () => { calls++; return available; },
    decryptString: bytes => { if (!decryptAllowed) throw Error('denied'); return config.safeStorage.decryptString(bytes); },
  };
  const options = { ...config, safeStorage: storage, requireAuthorization: true, authorizationFile: path.join(dir, 'access') };
  const vault = new PasswordVault(options);
  assert.throws(() => vault.list(), /authorization_required/); assert.equal(calls, 0);
  assert.throws(() => vault.authorize(), /secure_storage_unavailable/);
  assert.equal(fs.existsSync(config.file), false);
  available = true;
  assert.throws(() => vault.authorize(), /vault_unavailable_or_corrupt/);
  assert.equal(fs.existsSync(config.file), false, 'boolean true but decrypt denied must not persist');
  decryptAllowed = true; vault.authorize(); vault.save(credential); vault.lock();
  const bytes = fs.readFileSync(config.file);
  for (const value of Object.values(credential)) assert.equal(bytes.includes(Buffer.from(value)), false);
  const restarted = new PasswordVault(options);
  assert.equal(restarted.authorizationConfirmed, true);
  assert.equal(restarted.list().length, 1); restarted.lock();
  decryptAllowed = false;
  assert.throws(() => restarted.authorize(), /vault_unavailable_or_corrupt/);
  assert.deepEqual(fs.readFileSync(config.file), bytes, 'denied retry preserves original vault');
  assert.equal(fs.existsSync(options.authorizationFile), false);
  decryptAllowed = true; restarted.authorize(); assert.equal(restarted.list().length, 1); restarted.lock();
});
test('encrypted persistence, restart, update, delete and exact-origin filtering', t => {
  const { vault, config, dir } = setup(t);
  const saved = vault.save(credential);
  const raw = fs.readFileSync(config.file, 'utf8');
  for (const value of Object.values(credential)) assert.equal(raw.includes(value), false);
  assert.deepEqual(fs.readdirSync(dir), ['vault.json']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(config.file).mode & 0o777, 0o600);
  assert.equal(vault.list('https://example.com').length, 0);
  vault.lock();
  const reopened = new PasswordVault(config);
  assert.equal(reopened.get(saved.entryId).password, credential.password);
  const update = reopened.save({ ...credential, password: 'updated-synthetic' });
  assert.equal(update.entryId, saved.entryId); assert.equal(update.updated, true);
  assert.equal(reopened.list().length, 1);
  assert.notDeepEqual(JSON.parse(raw).entries[0].nonce, reopened.data.entries[0].nonce);
  reopened.delete(saved.entryId); reopened.lock(); assert.equal(reopened.list().length, 0); reopened.lock();
});
test('modified record, AAD, key wrapping and unavailable storage fail closed', t => {
  const { vault, config } = setup(t); vault.save(credential); vault.lock();
  const good = fs.readFileSync(config.file, 'utf8');
  for (const mutate of [d => { d.entries[0].revision++; }, d => { d.vaultId += 'x'; },
    d => { d.entries[0].ciphertext = 'AAAA'; }, d => { d.dataKeyWrap.tag = Buffer.alloc(16).toString('base64'); }]) {
    const d = JSON.parse(good); mutate(d); const bad = JSON.stringify(d); fs.writeFileSync(config.file, bad);
    assert.throws(() => vault.list(), /vault_unavailable_or_corrupt/);
    assert.equal(fs.readFileSync(config.file, 'utf8'), bad);
  }
  const plain = new PasswordVault({ ...config, platform: 'linux', safeStorage: { ...config.safeStorage, getSelectedStorageBackend: () => 'basic_text' } });
  assert.throws(() => plain.list(), /secure_storage_unavailable/);
  assert.throws(() => new PasswordVault({ ...config, safeStorage: { isEncryptionAvailable: () => false } }).list(), /secure_storage_unavailable/);
});
test('failed atomic write does not replace old file or live data', t => {
  const { vault, config } = setup(t); vault.save(credential);
  const before = fs.readFileSync(config.file, 'utf8');
  const original = fs.renameSync;
  try { fs.renameSync = () => { throw new Error('synthetic_disk_error'); };
    assert.throws(() => vault.save({ ...credential, password: 'new-synthetic' }), /synthetic_disk_error/);
  } finally { fs.renameSync = original; }
  assert.equal(fs.readFileSync(config.file, 'utf8'), before);
  assert.equal(vault.get(vault.list()[0].entryId).password, credential.password);
});
test('invalid origin and password cannot be persisted', t => {
  const { vault, config } = setup(t);
  for (const origin of ['http://example.com', 'https://example.com/path', 'https://user:pass@example.com', 'file:///tmp'])
    assert.throws(() => vault.save({ ...credential, origin }));
  assert.throws(() => vault.save({ ...credential, password: '' }));
  assert.equal(fs.existsSync(config.file), false);
});
test('never-save preferences are encrypted, survive restart and reject tampering', t => {
  const { vault, config } = setup(t);
  assert.deepEqual(vault.preferences(), []); // Old vaults have no preferences field.
  vault.neverSave(credential.origin); vault.lock();
  assert.deepEqual(vault.preferences(), [credential.origin]);
  const raw = fs.readFileSync(config.file, 'utf8');
  assert.equal(raw.includes(credential.origin), false);
  vault.neverSave(credential.origin, false); vault.lock(); assert.deepEqual(vault.preferences(), []);
  vault.lock(); const corrupt = JSON.parse(raw); corrupt.preferences.tag = Buffer.alloc(16).toString('base64');
  fs.writeFileSync(config.file, JSON.stringify(corrupt));
  assert.throws(() => vault.list(), /vault_unavailable_or_corrupt/);
  assert.equal(fs.readFileSync(config.file, 'utf8'), JSON.stringify(corrupt));
});
