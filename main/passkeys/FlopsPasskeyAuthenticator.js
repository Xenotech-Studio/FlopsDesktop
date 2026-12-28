'use strict';

const {
  b64urlEncode,
  b64urlDecode,
  validateRpIdAndOrigin,
  generateWebAuthnP256Credential,
  buildAttestationObject,
  signWebAuthnAssertion,
} = require('./passkeyCrypto');

function normalizeIdList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item.id === 'string') return item.id;
      if (item && (Buffer.isBuffer(item.id) || item.id instanceof Uint8Array)) return b64urlEncode(item.id);
      return '';
    })
    .filter(Boolean);
}

/**
 * Standard WebAuthn Authenticator Engine for Flops Passkeys (ES256 / P-256).
 *
 * Security invariants:
 * - Strictly requires an unlocked, trusted, account-scoped `FlopsPasskeyStore`.
 * - Validates RP ID & origin strictly (HTTPS, effective domain suffix, PSL check).
 * - EVERY create/get ceremony MUST obtain explicit local human confirmation via
 *   `confirmLocalHuman` (never auto-approved, never callable by AI/remote/webpage).
 * - Private keys NEVER leave `FlopsPasskeyStore` / signing calls (never returned,
 *   never logged, never sent to webpage/server/AI).
 * - Browser webpage bridge is OFF by default (`browserWebAuthnBridgeEnabled = false`):
 *   Flops does NOT monkey-patch `navigator.credentials` or use CDP virtual authenticators.
 */
class FlopsPasskeyAuthenticator {
  constructor({
    store,
    confirmLocalHuman,
    onMutated = null,
    allowLoopbackHttp = false,
  }) {
    this.store = store;
    this.confirmLocalHuman = confirmLocalHuman;
    this.onMutated = onMutated;
    this.allowLoopbackHttp = allowLoopbackHttp;
    this.browserWebAuthnBridgeEnabled = false;
  }

  async makeCredential(options, context = {}) {
    if (context.initiator && context.initiator !== 'local-human') {
      throw Object.assign(new Error('NotAllowedError: remote_or_ai_forbidden'), { name: 'NotAllowedError' });
    }
    this.store.unlock();
    if (!this.store.hasVaultKey()) {
      throw Object.assign(new Error('NotAllowedError: vault_not_trusted'), { name: 'NotAllowedError' });
    }

    const { rpId, origin } = validateRpIdAndOrigin(options?.rp?.id, context.origin, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });
    if (context.crossOrigin) {
      throw Object.assign(new Error('NotAllowedError: cross_origin_create_forbidden'), { name: 'NotAllowedError' });
    }

    const pubKeyCredParams = Array.isArray(options?.pubKeyCredParams) ? options.pubKeyCredParams : [{ type: 'public-key', alg: -7 }];
    if (!pubKeyCredParams.some((p) => p && p.type === 'public-key' && p.alg === -7)) {
      throw Object.assign(new Error('NotSupportedError: only_es256_supported'), { name: 'NotSupportedError' });
    }

    const challengeB64Url = typeof options?.challenge === 'string'
      ? options.challenge
      : b64urlEncode(Buffer.from(options?.challenge || ''));
    if (!challengeB64Url) throw Object.assign(new Error('TypeError: challenge_required'), { name: 'TypeError' });

    const userHandle = typeof options?.user?.id === 'string'
      ? options.user.id
      : b64urlEncode(Buffer.from(options?.user?.id || ''));
    const userName = String(options?.user?.name || '').trim();
    const userDisplayName = String(options?.user?.displayName || userName || '').trim();
    if (!userHandle || !userName) {
      throw Object.assign(new Error('TypeError: user_required'), { name: 'TypeError' });
    }

    // Check excludeCredentials BEFORE prompting so we fail fast per WebAuthn spec.
    const excludeIds = new Set(normalizeIdList(options?.excludeCredentials));
    const existingForRp = this.store.listPasskeys({ rpId });
    if (existingForRp.some((item) => excludeIds.has(item.credentialId))) {
      throw Object.assign(new Error('InvalidStateError: credential_already_excluded'), { name: 'InvalidStateError' });
    }

    // Mandatory local human confirmation gate.
    const consent = await this.confirmLocalHuman({
      operation: 'create',
      relyingPartyId: rpId,
      origin,
      accountLabel: userDisplayName !== userName ? `${userDisplayName} (${userName})` : userName,
      windowId: context.windowId || null,
      wc: context.wc || null,
      frame: context.frame || null,
    });
    if (!consent || consent.accepted !== true || consent.verified !== true) {
      throw Object.assign(new Error(`NotAllowedError: ${consent?.reason || 'user_cancelled'}`), { name: 'NotAllowedError' });
    }

    // Re-check vault still unlocked after async human confirmation (guards against logout/lock during prompt).
    if (!this.store.hasVaultKey()) {
      throw Object.assign(new Error('NotAllowedError: vault_locked'), { name: 'NotAllowedError' });
    }

    const generated = generateWebAuthnP256Credential();
    const now = Date.now();
    const clientDataObj = {
      type: 'webauthn.create',
      challenge: challengeB64Url,
      origin,
      crossOrigin: false,
    };
    const clientDataJSON = Buffer.from(JSON.stringify(clientDataObj), 'utf8');
    const { authData, attestationObject } = buildAttestationObject({
      rpId,
      credentialIdBuf: generated.credentialIdBuf,
      cosePublicKeyBuf: Buffer.from(generated.cosePublicKeyB64, 'base64'),
      signCount: 0,
      userVerified: true,
      backupEligible: true,
      backupState: true,
    });

    this.store.putDecryptedRecord(
      generated.credentialId,
      {
        credentialId: generated.credentialId,
        rpId,
        origin,
        userHandle,
        userName,
        userDisplayName,
        label: String(options?.rp?.name || rpId),
        alg: generated.alg,
        cosePublicKeyB64: generated.cosePublicKeyB64,
        spkiPublicKeyB64: generated.spkiPublicKeyB64,
        privateKeyPkcs8B64: generated.privateKeyPkcs8B64,
        signCount: 0,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
        deleted: false,
      },
      { revision: 0, dirty: true, deleted: false },
    );

    if (typeof this.onMutated === 'function') {
      void Promise.resolve(this.onMutated('create', generated.credentialId)).catch(() => {});
    }

    // Standard WebAuthn response — NEVER contains privateKeyPkcs8B64!
    return {
      id: generated.credentialId,
      rawId: generated.credentialIdBuf,
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON,
        attestationObject,
        authenticatorData: authData,
        publicKey: Buffer.from(generated.spkiPublicKeyB64, 'base64'),
        publicKeyAlgorithm: generated.alg,
        transports: ['internal', 'hybrid'],
      },
    };
  }

  async getAssertion(options, context = {}) {
    if (context.initiator && context.initiator !== 'local-human') {
      throw Object.assign(new Error('NotAllowedError: remote_or_ai_forbidden'), { name: 'NotAllowedError' });
    }
    this.store.unlock();
    if (!this.store.hasVaultKey()) {
      throw Object.assign(new Error('NotAllowedError: vault_not_trusted'), { name: 'NotAllowedError' });
    }

    const { rpId, origin } = validateRpIdAndOrigin(options?.rpId, context.origin, {
      allowLoopbackHttp: this.allowLoopbackHttp,
    });

    const challengeB64Url = typeof options?.challenge === 'string'
      ? options.challenge
      : b64urlEncode(Buffer.from(options?.challenge || ''));
    if (!challengeB64Url) throw Object.assign(new Error('TypeError: challenge_required'), { name: 'TypeError' });

    const allowIds = normalizeIdList(options?.allowCredentials);
    let candidates = this.store.listPasskeys({ rpId });
    if (allowIds.length > 0) {
      const allowSet = new Set(allowIds);
      candidates = candidates.filter((c) => allowSet.has(c.credentialId));
    }
    if (candidates.length === 0) {
      throw Object.assign(new Error('NotAllowedError: no_matching_credential'), { name: 'NotAllowedError' });
    }

    let chosen = candidates[0];
    if (options?.selectedCredentialId) {
      const found = candidates.find((c) => c.credentialId === options.selectedCredentialId);
      if (!found) throw Object.assign(new Error('NotAllowedError: selected_credential_not_found'), { name: 'NotAllowedError' });
      chosen = found;
    }

    const consent = await this.confirmLocalHuman({
      operation: 'get',
      relyingPartyId: rpId,
      origin,
      accountLabel:
        chosen.userDisplayName && chosen.userDisplayName !== chosen.userName
          ? `${chosen.userDisplayName} (${chosen.userName})`
          : chosen.userName,
      windowId: context.windowId || null,
      wc: context.wc || null,
      frame: context.frame || null,
    });
    if (!consent || consent.accepted !== true || consent.verified !== true) {
      throw Object.assign(new Error(`NotAllowedError: ${consent?.reason || 'user_cancelled'}`), { name: 'NotAllowedError' });
    }

    // Re-read & verify vault still unlocked and credential not deleted/revoked during prompt.
    if (!this.store.hasVaultKey()) {
      throw Object.assign(new Error('NotAllowedError: vault_locked'), { name: 'NotAllowedError' });
    }
    const decrypted = this.store.getDecryptedRecord(chosen.credentialId);
    if (!decrypted || decrypted.meta.deleted || decrypted.payload.deleted || decrypted.payload.rpId !== rpId) {
      throw Object.assign(new Error('NotAllowedError: credential_unavailable'), { name: 'NotAllowedError' });
    }

    const nextSignCount = Number(decrypted.payload.signCount || 0) + 1;
    const clientDataObj = {
      type: 'webauthn.get',
      challenge: challengeB64Url,
      origin,
      crossOrigin: Boolean(context.crossOrigin),
    };
    const clientDataJSON = Buffer.from(JSON.stringify(clientDataObj), 'utf8');
    const { authenticatorData, signature } = signWebAuthnAssertion({
      rpId,
      clientDataJsonBuf: clientDataJSON,
      privateKeyPkcs8B64: decrypted.payload.privateKeyPkcs8B64,
      signCount: nextSignCount,
      userVerified: true,
      backupEligible: true,
      backupState: true,
    });

    const now = Date.now();
    this.store.putDecryptedRecord(
      chosen.credentialId,
      {
        ...decrypted.payload,
        signCount: nextSignCount,
        lastUsedAt: now,
        updatedAt: now,
      },
      { revision: decrypted.meta.revision || 0, dirty: true, deleted: false },
    );

    if (typeof this.onMutated === 'function') {
      void Promise.resolve(this.onMutated('get', chosen.credentialId)).catch(() => {});
    }

    return {
      id: chosen.credentialId,
      rawId: b64urlDecode(chosen.credentialId),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON,
        authenticatorData,
        signature,
        userHandle: b64urlDecode(decrypted.payload.userHandle),
      },
    };
  }
}

module.exports = { FlopsPasskeyAuthenticator };
