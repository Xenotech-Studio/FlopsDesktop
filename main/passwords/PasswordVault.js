'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function seal(key, bytes, aad) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(JSON.stringify(aad)));
  return { nonce: nonce.toString('base64'), ciphertext: Buffer.concat([cipher.update(bytes), cipher.final()]).toString('base64'), tag: cipher.getAuthTag().toString('base64') };
}
function decode(s, length) {
  if (typeof s !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s)) throw new Error('vault_corrupt');
  const b = Buffer.from(s, 'base64');
  if (length && b.length !== length) throw new Error('vault_corrupt');
  return b;
}
function open(key, record, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, decode(record.nonce, 12));
  decipher.setAAD(Buffer.from(JSON.stringify(aad)));
  decipher.setAuthTag(decode(record.tag, 16));
  return Buffer.concat([decipher.update(decode(record.ciphertext)), decipher.final()]);
}
function validateCredential(c) {
  if (!c || typeof c.origin !== 'string' || typeof c.username !== 'string' || typeof c.password !== 'string' ||
      c.username.length > 4096 || !c.password || c.password.length > 16384) throw new Error('invalid_credential');
  const u = new URL(c.origin);
  if (u.protocol !== 'https:' || u.origin !== c.origin || u.username || u.password) throw new Error('invalid_origin');
}
class PasswordVault {
  constructor({ file, safeStorage, platform = process.platform, requireAuthorization = false, authorizationFile = null }) {
    this.file = file; this.safeStorage = safeStorage; this.platform = platform;
    this.data = null; this.dataKey = null;
    this.authorizationConfirmed = !requireAuthorization;
    this.authorizationFile = authorizationFile;
    // This is only a notice acknowledgement, never a substitute for decryption.
    if (requireAuthorization && authorizationFile) {
      try { this.authorizationConfirmed = fs.readFileSync(authorizationFile, 'utf8') === 'verified-v1'; } catch {}
    }
    this.requireAuthorization = requireAuthorization;
    this.authorizing = false;
  }
  available() {
    return this.safeStorage.isEncryptionAvailable() && !(this.platform === 'linux' &&
      (!this.safeStorage.getSelectedStorageBackend || ['basic_text', 'unknown'].includes(this.safeStorage.getSelectedStorageBackend())));
  }
  unlock() {
    if (this.dataKey) return;
    if (this.requireAuthorization && !this.authorizationConfirmed && !this.authorizing) throw new Error('secure_storage_authorization_required');
    try { if (!this.available()) throw new Error('secure_storage_unavailable'); }
    catch { this.setAuthorization(false); throw new Error('secure_storage_unavailable'); }
    let vaultKey;
    try {
      if (fs.existsSync(this.file)) {
        if (fs.lstatSync(this.file).isSymbolicLink() || fs.statSync(this.file).size > 16 * 1024 * 1024) throw new Error('vault_corrupt');
        const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        if (d.schemaVersion !== 1 || typeof d.vaultId !== 'string' || typeof d.keyId !== 'string' ||
            !Array.isArray(d.entries) || !Array.isArray(d.keyWraps) || d.entries.length > 10000) throw new Error('vault_corrupt');
        const local = d.keyWraps.find(w => w.kind === 'safeStorage-local');
        if (!local) throw new Error('vault_corrupt');
        vaultKey = decode(this.safeStorage.decryptString(decode(local.wrappedKey)), 32);
        const key = open(vaultKey, d.dataKeyWrap, [1, d.vaultId, d.keyId, 'data-key']);
        if (key.length !== 32) { key.fill(0); throw new Error('vault_corrupt'); }
        this.data = d; this.dataKey = key;
        // Authenticate every record before allowing any edit; never overwrite unreadable entries.
        this.preferences(); // Authenticate optional encrypted preferences on reopen.
        const ids = new Set();
        for (const r of d.entries) {
          if (!r.entryId || ids.has(r.entryId) || !Number.isSafeInteger(r.revision) || r.revision < 1) throw new Error('vault_corrupt');
          ids.add(r.entryId); validateCredential(this.read(r));
        }
      } else {
        vaultKey = crypto.randomBytes(32); this.dataKey = crypto.randomBytes(32);
        this.data = { schemaVersion: 1, vaultId: crypto.randomUUID(), keyId: crypto.randomUUID(),
          keyWraps: [{ kind: 'safeStorage-local', wrappedKey: this.safeStorage.encryptString(vaultKey.toString('base64')).toString('base64') }], entries: [] };
        // Availability alone is not permission: prove the wrapped key can be read
        // before creating any file. Never replace an unreadable existing vault.
        const verified = decode(this.safeStorage.decryptString(decode(this.data.keyWraps[0].wrappedKey)), 32);
        try { if (!verified.equals(vaultKey)) throw new Error('secure_storage_unavailable'); }
        finally { verified.fill(0); }
        this.data.dataKeyWrap = seal(vaultKey, this.dataKey, [1, this.data.vaultId, this.data.keyId, 'data-key']);
        this.persist(this.data);
      }
    } catch (error) {
      this.setAuthorization(false);
      this.lock();
      if (error.message === 'secure_storage_unavailable') throw error;
      throw new Error('vault_unavailable_or_corrupt');
    } finally { vaultKey?.fill(0); }
  }
  authorize() {
    // Retry must not reuse an in-memory key: actually decrypt the local wrap.
    this.lock(); this.authorizing = true;
    try { this.unlock(); this.setAuthorization(true); }
    finally { this.authorizing = false; }
  }
  setAuthorization(confirmed) {
    this.authorizationConfirmed = confirmed;
    if (!this.authorizationFile) return;
    const temporary = `${this.authorizationFile}.${crypto.randomUUID()}.tmp`;
    try {
      if (!confirmed) { fs.unlinkSync(this.authorizationFile); return; }
      fs.mkdirSync(path.dirname(this.authorizationFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(temporary, 'verified-v1', { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, this.authorizationFile);
    } catch { /* Notice persistence failure may repeat the notice, never bypass encryption. */ }
    finally { try { fs.unlinkSync(temporary); } catch {} }
  }
  persist(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temporary, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(data)); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
      fs.renameSync(temporary, this.file);
    } finally {
      if (fd != null) fs.closeSync(fd);
      try { fs.unlinkSync(temporary); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
  read(r) {
    const bytes = open(this.dataKey, r, [1, this.data.vaultId, r.entryId, r.revision]);
    try { return JSON.parse(bytes.toString('utf8')); } finally { bytes.fill(0); }
  }
  list(origin) {
    this.unlock();
    return this.data.entries.map(r => ({ entryId: r.entryId, ...this.read(r) }))
      .filter(c => !origin || c.origin === origin)
      .map(({ entryId, origin, username }) => ({ entryId, origin, username }));
  }
  get(entryId) {
    this.unlock(); const r = this.data.entries.find(r => r.entryId === entryId);
    if (!r) throw new Error('entry_not_found');
    return this.read(r);
  }
  save(credential) {
    validateCredential(credential); this.unlock();
    const previous = this.data.entries.find(r => {
      const c = this.read(r); return c.origin === credential.origin && c.username === credential.username;
    });
    const entryId = previous?.entryId || crypto.randomUUID();
    const revision = (previous?.revision || 0) + 1;
    const plaintext = Buffer.from(JSON.stringify({ origin: credential.origin, username: credential.username,
      password: credential.password, createdAt: previous ? this.read(previous).createdAt : Date.now(), updatedAt: Date.now() }));
    let encrypted;
    try { encrypted = seal(this.dataKey, plaintext, [1, this.data.vaultId, entryId, revision]); }
    finally { plaintext.fill(0); }
    const next = { ...this.data, entries: [...this.data.entries.filter(r => r.entryId !== entryId), { entryId, revision, ...encrypted }] };
    this.persist(next); this.data = next; return { entryId, updated: !!previous };
  }
  delete(entryId) {
    this.unlock();
    const next = { ...this.data, entries: this.data.entries.filter(r => r.entryId !== entryId) };
    this.persist(next); this.data = next;
  }
  preferences() {
    this.unlock();
    if (!this.data.preferences) return [];
    const bytes = open(this.dataKey, this.data.preferences, [1, this.data.vaultId, this.data.keyId, 'preferences']);
    try {
      const origins = JSON.parse(bytes.toString('utf8'));
      if (!Array.isArray(origins) || origins.length > 10000) throw new Error('vault_corrupt');
      for (const origin of origins) validateCredential({ origin, username: '', password: 'validation' });
      return origins;
    } finally { bytes.fill(0); }
  }
  neverSave(origin, disabled = true) {
    validateCredential({ origin, username: '', password: 'validation' });
    const origins = this.preferences().filter(o => o !== origin);
    if (disabled) origins.push(origin);
    if (origins.length > 10000) throw new Error('too_many_preferences');
    const next = { ...this.data, preferences: seal(this.dataKey, Buffer.from(JSON.stringify(origins)),
      [1, this.data.vaultId, this.data.keyId, 'preferences']) };
    this.persist(next); this.data = next;
  }
  lock() { this.dataKey?.fill(0); this.dataKey = null; this.data = null; }
}
module.exports = { PasswordVault, validateCredential, seal, open };
