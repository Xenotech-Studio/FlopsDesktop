'use strict';

const crypto = require('node:crypto');
const os = require('node:os');
const {
  signDeviceRequestHeaders,
  wrapVaultKeyForDevice,
  unwrapVaultKeyEnvelope,
  openPasskeyRecord,
} = require('./passkeyCrypto');

/**
 * Deterministic merge rule when two trusted devices concurrently modify the same credentialId:
 * - Independent registrations have distinct 32B random credentialIds so they NEVER collide.
 * - For updates to the same credentialId:
 *   - Explicit delete tombstone wins over stale non-delete updates when deletedAt >= other.updatedAt
 *     (or when both are deleted).
 *   - Otherwise keep the credential active with signCount = max(local, remote), lastUsedAt = max(...),
 *     and LWW label/userDisplayName by updatedAt.
 */
function mergePasskeyPayloads(localPayload, remotePayload) {
  const localDeleted = Boolean(localPayload?.deleted);
  const remoteDeleted = Boolean(remotePayload?.deleted);
  if (localDeleted && remoteDeleted) {
    return (localPayload.deletedAt || 0) >= (remotePayload.deletedAt || 0) ? localPayload : remotePayload;
  }
  if (localDeleted && !remoteDeleted) {
    if ((localPayload.deletedAt || localPayload.updatedAt || 0) >= (remotePayload.updatedAt || 0)) {
      return localPayload;
    }
  }
  if (remoteDeleted && !localDeleted) {
    if ((remotePayload.deletedAt || remotePayload.updatedAt || 0) >= (localPayload.updatedAt || 0)) {
      return remotePayload;
    }
  }
  const newer = (localPayload.updatedAt || 0) >= (remotePayload.updatedAt || 0) ? localPayload : remotePayload;
  const older = newer === localPayload ? remotePayload : localPayload;
  return {
    ...older,
    ...newer,
    deleted: false,
    signCount: Math.max(Number(localPayload.signCount || 0), Number(remotePayload.signCount || 0)),
    lastUsedAt: Math.max(Number(localPayload.lastUsedAt || 0), Number(remotePayload.lastUsedAt || 0)) || null,
    updatedAt: Math.max(Number(localPayload.updatedAt || 0), Number(remotePayload.updatedAt || 0)),
  };
}

class FlopsPasskeySyncClient {
  constructor({ store, getAuth, fetchImpl = globalThis.fetch, platform = process.platform }) {
    this.store = store;
    this.getAuth = getAuth;
    this.fetchImpl = fetchImpl;
    this.platform = platform;
  }

  _authContext() {
    const auth = this.getAuth?.() || {};
    const baseUrl = String(auth.serverBaseUrl || '').trim().replace(/\/+$/, '');
    const token = String(auth.accessToken || '').trim();
    const userId = String(auth.userId || '').trim();
    if (!baseUrl || !token || !userId) throw new Error('auth_required');
    return {
      baseUrl,
      token,
      userId,
      deviceName: String(auth.deviceName || os.hostname() || 'Flops Desktop').trim(),
    };
  }

  async _request(method, apiPath, body = null, { signed = true } = {}) {
    const { baseUrl, token, userId } = this._authContext();
    const rawBody = body !== null ? Buffer.from(JSON.stringify(body), 'utf8') : Buffer.alloc(0);
    const headers = {
      Authorization: `Bearer ${token}`,
    };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (signed) {
      const pub = this.store.getPublicIdentity();
      Object.assign(
        headers,
        signDeviceRequestHeaders({
          method,
          path: apiPath,
          userId,
          deviceId: pub.deviceId,
          rawBody,
          signPrivDerB64: this.store.getSigningPrivateKeyDerB64(),
        }),
      );
    }
    const res = await this.fetchImpl(`${baseUrl}${apiPath}`, {
      method,
      headers,
      body: body !== null ? rawBody : undefined,
      signal: AbortSignal.timeout(12000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    return { ok: res.ok, status: res.status, body: json };
  }

  async getStatus() {
    const pub = this.store.isUnlocked() ? this.store.getPublicIdentity() : null;
    const qs = pub?.deviceId ? `?device_id=${encodeURIComponent(pub.deviceId)}` : '';
    const r = await this._request('GET', `/api/passkeys/status${qs}`, null, { signed: false });
    if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `status_http_${r.status}`);
    return r.body;
  }

  async bootstrapOrEnroll() {
    this.store.unlock();
    const { deviceName } = this._authContext();
    const pub = this.store.getPublicIdentity();
    const candidateVaultId = this.store.getVaultMeta().vaultId || `pkv_${crypto.randomBytes(16).toString('hex')}`;
    const r = await this._request('POST', '/api/passkeys/devices/enroll', {
      device_id: pub.deviceId,
      device_name: deviceName,
      platform: this.platform,
      sign_pub_key: pub.signPubKey,
      enc_pub_key: pub.encPubKey,
      bootstrap_vault_id: candidateVaultId,
    });
    if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `enroll_http_${r.status}`);
    if (r.body.bootstrapped) {
      const vaultKey = crypto.randomBytes(32);
      try {
        this.store.setVaultKey({
          vaultId: r.body.vault.vault_id,
          keyEpoch: r.body.vault.key_epoch,
          vaultKey,
          clearRecords: false,
        });
      } finally {
        vaultKey.fill(0);
      }
    } else if (r.body.status === 'trusted' && !this.store.hasVaultKey()) {
      await this.fetchAndUnwrapMyEnvelope();
    }
    return r.body;
  }

  async approvePendingDevice(targetDevice) {
    this.store.unlock();
    if (!this.store.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    const { userId } = this._authContext();
    const pub = this.store.getPublicIdentity();
    const meta = this.store.getVaultMeta();
    const vaultKey = this.store.getVaultKeyCopy();
    let envelope;
    try {
      envelope = wrapVaultKeyForDevice({
        userId,
        vaultId: meta.vaultId,
        keyEpoch: meta.keyEpoch,
        vaultKey,
        approverDeviceId: pub.deviceId,
        approverSignPrivDerB64: this.store.getSigningPrivateKeyDerB64(),
        targetDeviceId: targetDevice.device_id,
        targetSignPubKey: targetDevice.sign_pub_key,
        targetEncPubKey: targetDevice.enc_pub_key,
      });
    } finally {
      vaultKey.fill(0);
    }
    const r = await this._request(
      'POST',
      `/api/passkeys/devices/${encodeURIComponent(targetDevice.device_id)}/approve`,
      envelope,
    );
    if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `approve_http_${r.status}`);
    return r.body;
  }

  async fetchAndUnwrapMyEnvelope() {
    this.store.unlock();
    const { userId } = this._authContext();
    const pub = this.store.getPublicIdentity();
    const r = await this._request('GET', '/api/passkeys/devices/me/envelope');
    if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `envelope_http_${r.status}`);
    if (!r.body?.envelope) return { ok: true, provisioned: false, vault: r.body?.vault || null };
    const env = r.body.envelope;
    const vaultKey = unwrapVaultKeyEnvelope({
      userId,
      deviceId: pub.deviceId,
      deviceSignPubKey: pub.signPubKey,
      deviceEncPubKey: pub.encPubKey,
      deviceEncPrivDerB64: this.store.getEncryptionPrivateKeyDerB64(),
      envelope: env,
      approverSignPubKey: env.wrapped_by_sign_pub_key,
    });
    try {
      const prevMeta = this.store.getVaultMeta();
      const changedVault = Boolean(prevMeta.vaultId && prevMeta.vaultId !== env.vault_id);
      this.store.setVaultKey({
        vaultId: env.vault_id,
        keyEpoch: env.key_epoch,
        vaultKey,
        clearRecords: changedVault,
      });
    } finally {
      vaultKey.fill(0);
    }
    return { ok: true, provisioned: true, vault: r.body.vault };
  }

  async syncRecords() {
    this.store.unlock();
    if (!this.store.hasVaultKey()) {
      await this.fetchAndUnwrapMyEnvelope();
      if (!this.store.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    }

    // 1. Pull remote records and check for key_epoch rotation.
    let listRes = await this._request('GET', '/api/passkeys/records');
    if (!listRes.ok) throw new Error(listRes.body?.detail?.error || listRes.body?.detail || `records_http_${listRes.status}`);
    const remoteVault = listRes.body.vault;
    const localMeta = this.store.getVaultMeta();
    if (remoteVault.vault_id !== localMeta.vaultId || remoteVault.key_epoch > localMeta.keyEpoch) {
      await this.fetchAndUnwrapMyEnvelope();
      listRes = await this._request('GET', '/api/passkeys/records');
      if (!listRes.ok) throw new Error(listRes.body?.detail?.error || listRes.body?.detail || `records_http_${listRes.status}`);
    }

    const remoteById = new Map();
    for (const rec of listRes.body.records || []) {
      remoteById.set(rec.credential_id, rec);
    }

    // 2. Merge remote records into local store.
    const vk = this.store.getVaultKeyCopy();
    try {
      for (const [cid, remoteRec] of remoteById.entries()) {
        const localRaw = this.store.getRawRecord(cid);
        if (!localRaw) {
          this.store.putEncryptedRecordFromServer(remoteRec);
          continue;
        }
        if (!localRaw.dirty) {
          if (remoteRec.revision >= localRaw.revision || remoteRec.key_epoch > localRaw.key_epoch) {
            this.store.putEncryptedRecordFromServer(remoteRec);
          }
          continue;
        }
        // Both local dirty and remote updated: deterministic merge.
        const localPayload = openPasskeyRecord(
          vk,
          { vaultId: localRaw.vault_id, keyEpoch: localRaw.key_epoch, credentialId: cid },
          localRaw,
        );
        const remotePayload = openPasskeyRecord(
          vk,
          { vaultId: remoteRec.vault_id, keyEpoch: remoteRec.key_epoch, credentialId: cid },
          remoteRec,
        );
        const merged = mergePasskeyPayloads(localPayload, remotePayload);
        this.store.putDecryptedRecord(cid, merged, {
          revision: remoteRec.revision,
          dirty: true,
          deleted: Boolean(merged.deleted),
        });
      }
    } finally {
      vk.fill(0);
    }

    // 3. Push all dirty local records with CAS retry on 409 conflict.
    for (const raw of this.store.listRawRecords()) {
      if (!raw.dirty) continue;
      await this._pushRecordWithConflictRetry(raw.credential_id);
    }

    return {
      ok: true,
      vault: this.store.getVaultMeta(),
      passkeys: this.store.listPasskeys(),
    };
  }

  async _pushRecordWithConflictRetry(credentialId, maxAttempts = 3) {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const raw = this.store.getRawRecord(credentialId);
      if (!raw || !raw.dirty) return;
      const meta = this.store.getVaultMeta();
      const r = await this._request('PUT', `/api/passkeys/records/${encodeURIComponent(credentialId)}`, {
        vault_id: meta.vaultId,
        key_epoch: meta.keyEpoch,
        expected_revision: raw.revision || 0,
        deleted: Boolean(raw.deleted),
        nonce: raw.nonce,
        ciphertext: raw.ciphertext,
        tag: raw.tag,
      });
      if (r.ok) {
        this.store.putEncryptedRecordFromServer(r.body.record);
        return;
      }
      if (r.status === 409 && r.body?.detail?.error === 'revision_conflict' && r.body.detail.current_record) {
        const remoteRec = r.body.detail.current_record;
        const vk = this.store.getVaultKeyCopy();
        try {
          const localPayload = openPasskeyRecord(
            vk,
            { vaultId: raw.vault_id, keyEpoch: raw.key_epoch, credentialId },
            raw,
          );
          const remotePayload = openPasskeyRecord(
            vk,
            { vaultId: remoteRec.vault_id, keyEpoch: remoteRec.key_epoch, credentialId },
            remoteRec,
          );
          const merged = mergePasskeyPayloads(localPayload, remotePayload);
          this.store.putDecryptedRecord(credentialId, merged, {
            revision: remoteRec.revision,
            dirty: true,
            deleted: Boolean(merged.deleted),
          });
        } finally {
          vk.fill(0);
        }
        continue;
      }
      throw new Error(r.body?.detail?.error || r.body?.detail || `push_http_${r.status}`);
    }
    throw new Error('sync_conflict_retries_exhausted');
  }

  async revokeDeviceAndRotate(targetDeviceId) {
    this.store.unlock();
    if (!this.store.hasVaultKey()) throw new Error('vault_key_not_provisioned');
    await this.syncRecords();

    const status = await this.getStatus();
    const { userId } = this._authContext();
    const pub = this.store.getPublicIdentity();
    const meta = this.store.getVaultMeta();
    const newKeyEpoch = meta.keyEpoch + 1;
    const newVaultKey = crypto.randomBytes(32);

    try {
      const survivingOthers = (status.devices || []).filter(
        (d) => d.status === 'trusted' && d.device_id !== targetDeviceId && d.device_id !== pub.deviceId,
      );
      const envelopes = survivingOthers.map((d) =>
        wrapVaultKeyForDevice({
          userId,
          vaultId: meta.vaultId,
          keyEpoch: newKeyEpoch,
          vaultKey: newVaultKey,
          approverDeviceId: pub.deviceId,
          approverSignPrivDerB64: this.store.getSigningPrivateKeyDerB64(),
          targetDeviceId: d.device_id,
          targetSignPubKey: d.sign_pub_key,
          targetEncPubKey: d.enc_pub_key,
        }),
      );
      const { reencrypted, nextRecords } = this.store.reencryptAllForRotation({ newKeyEpoch, newVaultKey });
      const body =
        targetDeviceId === pub.deviceId
          ? {} // Self-revoke without rotating for self
          : {
              vault_id: meta.vaultId,
              new_key_epoch: newKeyEpoch,
              envelopes,
              reencrypted_records: reencrypted,
            };
      const r = await this._request(
        'POST',
        `/api/passkeys/devices/${encodeURIComponent(targetDeviceId)}/revoke`,
        body,
      );
      if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `revoke_http_${r.status}`);
      if (targetDeviceId !== pub.deviceId) {
        this.store.commitRotation({ newKeyEpoch, newVaultKey, nextRecords });
      } else {
        this.store.lock();
      }
      return r.body;
    } finally {
      newVaultKey.fill(0);
    }
  }

  async resetVault() {
    this.store.unlock();
    const { deviceName } = this._authContext();
    const pub = this.store.rotateDeviceIdentity();
    const newVaultId = `pkv_${crypto.randomBytes(16).toString('hex')}`;
    const r = await this._request('POST', '/api/passkeys/vault/reset', {
      confirm_reset: true,
      new_vault_id: newVaultId,
      device_id: pub.deviceId,
      device_name: deviceName,
      platform: this.platform,
      sign_pub_key: pub.signPubKey,
      enc_pub_key: pub.encPubKey,
    });
    if (!r.ok) throw new Error(r.body?.detail?.error || r.body?.detail || `reset_http_${r.status}`);
    const vaultKey = crypto.randomBytes(32);
    try {
      this.store.setVaultKey({
        vaultId: newVaultId,
        keyEpoch: 1,
        vaultKey,
        clearRecords: true,
      });
    } finally {
      vaultKey.fill(0);
    }
    return r.body;
  }
}

module.exports = { FlopsPasskeySyncClient, mergePasskeyPayloads };
