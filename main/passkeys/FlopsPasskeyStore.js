'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  generateDeviceIdentity,
  sealPasskeyRecord,
  openPasskeyRecord,
} = require('./passkeyCrypto');

function accountHash(userId) {
  return crypto.createHash('sha256').update(`flops-passkey-account-v1:${String(userId)}`).digest('hex').slice(0, 32);
}

/**
 * Per-Flops-account isolated local encrypted Passkey store.
 *
 * - Strictly isolated by `userId` (each account has its own vault file).
 * - Protects device identity private keys and `K_pk_vault` with OS `safeStorage`
 *   (refuses unavailable keyring or Linux `basic_text` — never falls back to plaintext).
 * - Stores passkey records encrypted with `K_pk_vault` (AES-256-GCM + AAD).
 * - Zeroizes in-memory keys on lock / logout / account switch / suspend.
 */
class FlopsPasskeyStore {
  constructor({ baseDir, safeStorage, platform = process.platform }) {
    this.baseDir = baseDir;
    this.safeStorage = safeStorage;
    this.platform = platform;
    this.userId = null;
    this.deviceId = null;
    this.state = null; // disk JSON
    this.vaultKey = null; // Buffer(32) when unlocked & vault provisioned
    this.deviceIdentity = null; // decrypted { signPubKey, encPubKey, signPrivDerB64, encPrivDerB64, keyFingerprint }
  }

  available() {
    if (!this.safeStorage || typeof this.safeStorage.isEncryptionAvailable !== 'function') return false;
    try {
      if (!this.safeStorage.isEncryptionAvailable()) return false;
      if (this.platform === 'linux') {
        const backend = typeof this.safeStorage.getSelectedStorageBackend === 'function'
          ? this.safeStorage.getSelectedStorageBackend()
          : 'unknown';
        if (backend === 'basic_text' || backend === 'unknown') return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  fileFor(userId) {
    if (!userId) throw new Error('account_required');
    return path.join(this.baseDir, `${accountHash(userId)}.json`);
  }

  _persist(userId, data) {
    const file = this.fileFor(userId);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(tmp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, file);
    } finally {
      if (fd != null) fs.closeSync(fd);
      try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }

  _sealLocalSecret(secretObj) {
    const raw = JSON.stringify(secretObj);
    return this.safeStorage.encryptString(raw).toString('base64');
  }

  _openLocalSecret(wrappedB64) {
    const raw = this.safeStorage.decryptString(Buffer.from(wrappedB64, 'base64'));
    return JSON.parse(raw);
  }

  setAccount({ userId, deviceId }) {
    const nextUser = String(userId || '').trim() || null;
    const nextDev = String(deviceId || '').trim() || null;
    if (nextUser !== this.userId || nextDev !== this.deviceId) {
      this.lock();
      this.userId = nextUser;
      this.deviceId = nextDev;
    }
  }

  isUnlocked() {
    return Boolean(this.userId && this.deviceIdentity && this.state);
  }

  hasVaultKey() {
    return Boolean(this.vaultKey && this.vaultKey.length === 32 && this.state?.vaultId);
  }

  unlock() {
    if (!this.userId) throw new Error('account_required');
    if (!this.available()) throw new Error('secure_storage_unavailable');
    if (this.isUnlocked()) return;

    const file = this.fileFor(this.userId);
    if (fs.existsSync(file)) {
      if (fs.lstatSync(file).isSymbolicLink() || fs.statSync(file).size > 32 * 1024 * 1024) {
        throw new Error('passkey_store_corrupt');
      }
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (disk.schemaVersion !== 1 || disk.accountHash !== accountHash(this.userId)) {
        throw new Error('passkey_store_corrupt');
      }
      const identity = this._openLocalSecret(disk.wrappedDeviceIdentity);
      if (!identity?.signPubKey || !identity?.signPrivDerB64 || !identity?.encPubKey || !identity?.encPrivDerB64) {
        throw new Error('passkey_store_corrupt');
      }
      let vk = null;
      if (disk.wrappedVaultKey) {
        const unwrapped = this._openLocalSecret(disk.wrappedVaultKey);
        vk = Buffer.from(unwrapped.vaultKeyB64, 'base64');
        if (vk.length !== 32) {
          vk.fill(0);
          throw new Error('passkey_store_corrupt');
        }
      }
      this.state = disk;
      this.deviceIdentity = identity;
      this.vaultKey = vk;
      return;
    }

    // Fresh local device identity for this account (not yet trusted on server).
    const identity = generateDeviceIdentity();
    const disk = {
      schemaVersion: 1,
      accountHash: accountHash(this.userId),
      deviceId: this.deviceId || `dev_${crypto.randomBytes(12).toString('hex')}`,
      vaultId: null,
      keyEpoch: 0,
      wrappedDeviceIdentity: this._sealLocalSecret(identity),
      wrappedVaultKey: null,
      records: {}, // credentialId -> { credential_id, vault_id, key_epoch, revision, deleted, nonce, ciphertext, tag, updated_by_device_id, updated_at, dirty }
    };
    this._persist(this.userId, disk);
    this.state = disk;
    this.deviceIdentity = identity;
    this.vaultKey = null;
  }

  getDeviceId() {
    this.unlock();
    return this.deviceId || this.state.deviceId;
  }

  getPublicIdentity() {
    this.unlock();
    return {
      deviceId: this.getDeviceId(),
      signPubKey: this.deviceIdentity.signPubKey,
      encPubKey: this.deviceIdentity.encPubKey,
      keyFingerprint: this.deviceIdentity.keyFingerprint,
    };
  }

  getSigningPrivateKeyDerB64() {
    this.unlock();
    return this.deviceIdentity.signPrivDerB64;
  }

  getEncryptionPrivateKeyDerB64() {
    this.unlock();
    return this.deviceIdentity.encPrivDerB64;
  }

  rotateDeviceIdentity() {
    this.unlock();
    const identity = generateDeviceIdentity();
    const next = {
      ...this.state,
      deviceId: this.getDeviceId(),
      vaultId: null,
      keyEpoch: 0,
      wrappedDeviceIdentity: this._sealLocalSecret(identity),
      wrappedVaultKey: null,
      records: {},
    };
    this._persist(this.userId, next);
    if (this.vaultKey) this.vaultKey.fill(0);
    this.vaultKey = null;
    this.deviceIdentity = identity;
    this.state = next;
    return this.getPublicIdentity();
  }

  setVaultKey({ vaultId, keyEpoch, vaultKey, clearRecords = false }) {
    this.unlock();
    if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== 32) throw new Error('invalid_vault_key');
    const copy = Buffer.from(vaultKey);
    const next = {
      ...this.state,
      deviceId: this.getDeviceId(),
      vaultId: String(vaultId),
      keyEpoch: Number(keyEpoch),
      wrappedVaultKey: this._sealLocalSecret({ vaultKeyB64: copy.toString('base64') }),
      records: clearRecords ? {} : { ...(this.state.records || {}) },
    };
    this._persist(this.userId, next);
    if (this.vaultKey) this.vaultKey.fill(0);
    this.vaultKey = copy;
    this.state = next;
  }

  getVaultMeta() {
    this.unlock();
    return {
      vaultId: this.state.vaultId,
      keyEpoch: this.state.keyEpoch || 0,
      hasVaultKey: this.hasVaultKey(),
      deviceId: this.getDeviceId(),
    };
  }

  getVaultKeyCopy() {
    this.unlock();
    if (!this.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    return Buffer.from(this.vaultKey);
  }

  /**
   * Put or update a decrypted passkey payload into the local encrypted store.
   * Private key material is sealed immediately under `K_pk_vault`.
   */
  putDecryptedRecord(credentialId, payload, { revision = 0, dirty = true, deleted = false, updatedByDeviceId = '' } = {}) {
    this.unlock();
    if (!this.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    const sealed = sealPasskeyRecord(
      this.vaultKey,
      { vaultId: this.state.vaultId, keyEpoch: this.state.keyEpoch, credentialId },
      payload,
    );
    const rec = {
      credential_id: credentialId,
      vault_id: this.state.vaultId,
      key_epoch: this.state.keyEpoch,
      revision,
      deleted: Boolean(deleted),
      ...sealed,
      updated_by_device_id: updatedByDeviceId || this.getDeviceId(),
      updated_at: Date.now() / 1000,
      dirty: Boolean(dirty),
    };
    const next = {
      ...this.state,
      records: { ...(this.state.records || {}), [credentialId]: rec },
    };
    this._persist(this.userId, next);
    this.state = next;
    return rec;
  }

  putEncryptedRecordFromServer(serverRec) {
    this.unlock();
    if (!this.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    // Authenticate ciphertext before accepting into local store.
    openPasskeyRecord(
      this.vaultKey,
      {
        vaultId: serverRec.vault_id,
        keyEpoch: serverRec.key_epoch,
        credentialId: serverRec.credential_id,
      },
      serverRec,
    );
    const next = {
      ...this.state,
      records: {
        ...(this.state.records || {}),
        [serverRec.credential_id]: {
          ...serverRec,
          dirty: false,
        },
      },
    };
    this._persist(this.userId, next);
    this.state = next;
  }

  getRawRecord(credentialId) {
    this.unlock();
    return this.state.records?.[credentialId] || null;
  }

  getDecryptedRecord(credentialId) {
    this.unlock();
    if (!this.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    const rec = this.state.records?.[credentialId];
    if (!rec) return null;
    const payload = openPasskeyRecord(
      this.vaultKey,
      { vaultId: rec.vault_id, keyEpoch: rec.key_epoch, credentialId: rec.credential_id },
      rec,
    );
    return { meta: rec, payload };
  }

  listPasskeys({ rpId = null, includeDeleted = false } = {}) {
    this.unlock();
    if (!this.hasVaultKey()) return [];
    const out = [];
    for (const rec of Object.values(this.state.records || {})) {
      if (!includeDeleted && rec.deleted) continue;
      const payload = openPasskeyRecord(
        this.vaultKey,
        { vaultId: rec.vault_id, keyEpoch: rec.key_epoch, credentialId: rec.credential_id },
        rec,
      );
      if (!includeDeleted && payload.deleted) continue;
      if (rpId && payload.rpId !== rpId) continue;
      // NEVER expose privateKeyPkcs8B64 in list results!
      out.push({
        credentialId: rec.credential_id,
        rpId: payload.rpId,
        origin: payload.origin,
        userHandle: payload.userHandle,
        userName: payload.userName,
        userDisplayName: payload.userDisplayName,
        label: payload.label || '',
        alg: payload.alg,
        signCount: payload.signCount || 0,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt,
        lastUsedAt: payload.lastUsedAt || null,
        deleted: Boolean(rec.deleted || payload.deleted),
        revision: rec.revision,
        dirty: Boolean(rec.dirty),
      });
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return out;
  }

  listRawRecords() {
    this.unlock();
    return Object.values(this.state.records || {});
  }

  reencryptAllForRotation({ newKeyEpoch, newVaultKey }) {
    this.unlock();
    if (!this.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    const reencrypted = [];
    const nextRecords = {};
    for (const rec of Object.values(this.state.records || {})) {
      const payload = openPasskeyRecord(
        this.vaultKey,
        { vaultId: rec.vault_id, keyEpoch: rec.key_epoch, credentialId: rec.credential_id },
        rec,
      );
      const sealed = sealPasskeyRecord(
        newVaultKey,
        { vaultId: this.state.vaultId, keyEpoch: newKeyEpoch, credentialId: rec.credential_id },
        payload,
      );
      reencrypted.push({
        credential_id: rec.credential_id,
        deleted: Boolean(rec.deleted || payload.deleted),
        ...sealed,
      });
      nextRecords[rec.credential_id] = {
        ...rec,
        key_epoch: newKeyEpoch,
        revision: (rec.revision || 0) + 1,
        deleted: Boolean(rec.deleted || payload.deleted),
        ...sealed,
        dirty: false,
      };
    }
    return { reencrypted, nextRecords };
  }

  commitRotation({ newKeyEpoch, newVaultKey, nextRecords }) {
    this.unlock();
    const copy = Buffer.from(newVaultKey);
    const next = {
      ...this.state,
      keyEpoch: Number(newKeyEpoch),
      wrappedVaultKey: this._sealLocalSecret({ vaultKeyB64: copy.toString('base64') }),
      records: nextRecords,
    };
    this._persist(this.userId, next);
    if (this.vaultKey) this.vaultKey.fill(0);
    this.vaultKey = copy;
    this.state = next;
  }

  lock() {
    if (this.vaultKey) {
      this.vaultKey.fill(0);
      this.vaultKey = null;
    }
    this.deviceIdentity = null;
    this.state = null;
  }
}

module.exports = { FlopsPasskeyStore, accountHash };
