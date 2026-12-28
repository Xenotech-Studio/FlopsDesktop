'use strict';

const crypto = require('node:crypto');
const psl = require('psl');
const { encodeCbor } = require('./cbor');

// Fixed 16-byte Flops Passkeys AAGUID (version-4 UUID bytes for authenticator metadata).
const FLOPS_PASSKEY_AAGUID = Buffer.from('f10b5a550e704c2a9b1e7f4a2026f10b', 'hex');

// Standard ASN.1 SPKI headers for raw 32-byte Ed25519 / X25519 public keys (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  if (typeof str !== 'string' || !str) throw new Error('invalid_base64url');
  return Buffer.from(str, 'base64url');
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function computeKeyFingerprint(signPubB64, encPubB64) {
  const signRaw = Buffer.from(signPubB64, 'base64');
  const encRaw = Buffer.from(encPubB64, 'base64');
  if (signRaw.length !== 32 || encRaw.length !== 32) throw new Error('invalid_device_pubkey');
  return crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from('flops-device-key-v1:'), signRaw, encRaw]))
    .digest('hex');
}

function generateDeviceIdentity() {
  const signPair = crypto.generateKeyPairSync('ed25519');
  const encPair = crypto.generateKeyPairSync('x25519');
  const signSpki = signPair.publicKey.export({ type: 'spki', format: 'der' });
  const encSpki = encPair.publicKey.export({ type: 'spki', format: 'der' });
  const signRaw = signSpki.subarray(signSpki.length - 32);
  const encRaw = encSpki.subarray(encSpki.length - 32);
  const signPubB64 = signRaw.toString('base64');
  const encPubB64 = encRaw.toString('base64');
  return {
    signPubKey: signPubB64,
    encPubKey: encPubB64,
    signPrivDerB64: signPair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    encPrivDerB64: encPair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
    keyFingerprint: computeKeyFingerprint(signPubB64, encPubB64),
  };
}

function ed25519PubFromRaw(rawB64) {
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32) throw new Error('invalid_ed25519_pub');
  return crypto.createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function x25519PubFromRaw(rawB64) {
  const raw = Buffer.from(rawB64, 'base64');
  if (raw.length !== 32) throw new Error('invalid_x25519_pub');
  return crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function canonicalRequestMessage({ method, path, userId, deviceId, timestamp, nonce, rawBody }) {
  const bodyHash = crypto.createHash('sha256').update(rawBody || Buffer.alloc(0)).digest('hex');
  return Buffer.from(
    `flops-passkey-req-v1\n${String(method).toUpperCase()}\n${path}\n${userId}\n${deviceId}\n${timestamp}\n${nonce}\n${bodyHash}`,
    'utf8',
  );
}

function canonicalEnvelopeMessage({
  userId,
  vaultId,
  keyEpoch,
  wrappedByDeviceId,
  targetDeviceId,
  targetSignPubKey,
  targetEncPubKey,
  ephemeralPubKey,
  nonce,
  ciphertext,
  tag,
}) {
  return Buffer.from(
    `flops-passkey-envelope-v1\n${userId}\n${vaultId}\n${keyEpoch}\n` +
      `${wrappedByDeviceId}\n${targetDeviceId}\n${targetSignPubKey}\n${targetEncPubKey}\n` +
      `${ephemeralPubKey}\n${nonce}\n${ciphertext}\n${tag}`,
    'utf8',
  );
}

function signDeviceRequestHeaders({
  method,
  path,
  userId,
  deviceId,
  rawBody = Buffer.alloc(0),
  signPrivDerB64,
  timestamp = String(Math.floor(Date.now() / 1000)),
  nonce = crypto.randomBytes(16).toString('hex'),
}) {
  const privKey = crypto.createPrivateKey({
    key: Buffer.from(signPrivDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const msg = canonicalRequestMessage({ method, path, userId, deviceId, timestamp, nonce, rawBody });
  const sig = crypto.sign(null, msg, privKey).toString('base64');
  return {
    'X-Flops-Passkey-Device-Id': deviceId,
    'X-Flops-Passkey-Timestamp': String(timestamp),
    'X-Flops-Passkey-Nonce': nonce,
    'X-Flops-Passkey-Signature': sig,
  };
}

function deriveWrapKey(sharedSecret, { userId, vaultId, keyEpoch, targetDeviceId }) {
  const info = Buffer.from(`flops-passkey-wrap-v1:${userId}:${vaultId}:${keyEpoch}:${targetDeviceId}`, 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, Buffer.alloc(0), info, 32));
}

function wrapVaultKeyForDevice({
  userId,
  vaultId,
  keyEpoch,
  vaultKey,
  approverDeviceId,
  approverSignPrivDerB64,
  targetDeviceId,
  targetSignPubKey,
  targetEncPubKey,
}) {
  const ephPair = crypto.generateKeyPairSync('x25519');
  const ephSpki = ephPair.publicKey.export({ type: 'spki', format: 'der' });
  const ephPubB64 = ephSpki.subarray(ephSpki.length - 32).toString('base64');
  const shared = crypto.diffieHellman({
    privateKey: ephPair.privateKey,
    publicKey: x25519PubFromRaw(targetEncPubKey),
  });
  const wrapKey = deriveWrapKey(shared, { userId, vaultId, keyEpoch, targetDeviceId });
  const nonce = crypto.randomBytes(12);
  const aad = Buffer.from(`${userId}:${vaultId}:${keyEpoch}:${approverDeviceId}:${targetDeviceId}`, 'utf8');
  let ciphertextB64;
  let tagB64;
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, nonce);
    cipher.setAAD(aad);
    ciphertextB64 = Buffer.concat([cipher.update(vaultKey), cipher.final()]).toString('base64');
    tagB64 = cipher.getAuthTag().toString('base64');
  } finally {
    shared.fill(0);
    wrapKey.fill(0);
  }
  const nonceB64 = nonce.toString('base64');
  const sigMsg = canonicalEnvelopeMessage({
    userId,
    vaultId,
    keyEpoch,
    wrappedByDeviceId: approverDeviceId,
    targetDeviceId,
    targetSignPubKey,
    targetEncPubKey,
    ephemeralPubKey: ephPubB64,
    nonce: nonceB64,
    ciphertext: ciphertextB64,
    tag: tagB64,
  });
  const approverPriv = crypto.createPrivateKey({
    key: Buffer.from(approverSignPrivDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = crypto.sign(null, sigMsg, approverPriv).toString('base64');
  return {
    device_id: targetDeviceId,
    vault_id: vaultId,
    key_epoch: keyEpoch,
    target_sign_pub_key: targetSignPubKey,
    target_enc_pub_key: targetEncPubKey,
    ephemeral_pub_key: ephPubB64,
    nonce: nonceB64,
    ciphertext: ciphertextB64,
    tag: tagB64,
    signature,
  };
}

function unwrapVaultKeyEnvelope({
  userId,
  deviceId,
  deviceSignPubKey,
  deviceEncPubKey,
  deviceEncPrivDerB64,
  envelope,
  approverSignPubKey,
}) {
  const approverPub = ed25519PubFromRaw(approverSignPubKey || envelope.wrapped_by_sign_pub_key);
  const sigMsg = canonicalEnvelopeMessage({
    userId,
    vaultId: envelope.vault_id,
    keyEpoch: envelope.key_epoch,
    wrappedByDeviceId: envelope.wrapped_by_device_id,
    targetDeviceId: deviceId,
    targetSignPubKey: deviceSignPubKey,
    targetEncPubKey: deviceEncPubKey,
    ephemeralPubKey: envelope.ephemeral_pub_key,
    nonce: envelope.nonce,
    ciphertext: envelope.ciphertext,
    tag: envelope.tag,
  });
  const sigOk = crypto.verify(null, sigMsg, approverPub, Buffer.from(envelope.signature, 'base64'));
  if (!sigOk) throw new Error('invalid_envelope_signature');

  const encPriv = crypto.createPrivateKey({
    key: Buffer.from(deviceEncPrivDerB64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const shared = crypto.diffieHellman({
    privateKey: encPriv,
    publicKey: x25519PubFromRaw(envelope.ephemeral_pub_key),
  });
  const wrapKey = deriveWrapKey(shared, {
    userId,
    vaultId: envelope.vault_id,
    keyEpoch: envelope.key_epoch,
    targetDeviceId: deviceId,
  });
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', wrapKey, Buffer.from(envelope.nonce, 'base64'));
    decipher.setAAD(
      Buffer.from(`${userId}:${envelope.vault_id}:${envelope.key_epoch}:${envelope.wrapped_by_device_id}:${deviceId}`, 'utf8'),
    );
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]);
    if (plain.length !== 32) {
      plain.fill(0);
      throw new Error('invalid_vault_key_length');
    }
    return plain;
  } finally {
    shared.fill(0);
    wrapKey.fill(0);
  }
}

function sealPasskeyRecord(vaultKey, { vaultId, keyEpoch, credentialId }, payload) {
  const nonce = crypto.randomBytes(12);
  const aad = Buffer.from(JSON.stringify([1, vaultId, keyEpoch, credentialId]), 'utf8');
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', vaultKey, nonce);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]).toString('base64');
    return {
      nonce: nonce.toString('base64'),
      ciphertext,
      tag: cipher.getAuthTag().toString('base64'),
    };
  } finally {
    plaintext.fill(0);
  }
}

function openPasskeyRecord(vaultKey, { vaultId, keyEpoch, credentialId }, record) {
  const aad = Buffer.from(JSON.stringify([1, vaultId, keyEpoch, credentialId]), 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', vaultKey, Buffer.from(record.nonce, 'base64'));
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]);
  try {
    return JSON.parse(plain.toString('utf8'));
  } finally {
    plain.fill(0);
  }
}

function isIpLiteral(hostname) {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname) || hostname.includes(':');
}

function validateRpIdAndOrigin(rpId, origin, { allowLoopbackHttp = false } = {}) {
  let u;
  try {
    u = new URL(String(origin || ''));
  } catch {
    throw new Error('invalid_origin');
  }
  if (u.username || u.password || u.origin !== origin) throw new Error('invalid_origin');
  const host = u.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (u.protocol !== 'https:' && !(allowLoopbackHttp && isLoopback && u.protocol === 'http:')) {
    throw new Error('https_origin_required');
  }
  const effectiveRpId = String(rpId || host).trim().toLowerCase().replace(/\.$/, '');
  if (!effectiveRpId || effectiveRpId.length > 253) throw new Error('invalid_rp_id');

  if (effectiveRpId === host) {
    return { rpId: effectiveRpId, origin: u.origin };
  }
  if (isIpLiteral(host) || isIpLiteral(effectiveRpId)) {
    throw new Error('rp_id_origin_mismatch');
  }
  // Effective domain suffix rule: host must end with "." + rpId AND rpId must be a registrable domain (not a public suffix!).
  if (!host.endsWith(`.${effectiveRpId}`)) {
    throw new Error('rp_id_origin_mismatch');
  }
  const registrable = psl.get(effectiveRpId);
  if (!registrable) {
    throw new Error('rp_id_public_suffix_forbidden');
  }
  return { rpId: effectiveRpId, origin: u.origin };
}

function generateWebAuthnP256Credential() {
  const credentialIdBuf = crypto.randomBytes(32);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  if (x.length !== 32 || y.length !== 32) throw new Error('invalid_p256_coordinates');

  // COSE_Key EC2 P-256 ES256 (-7)
  const coseKeyMap = new Map([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);
  const cosePublicKeyBuf = encodeCbor(coseKeyMap);
  const spkiDerBuf = publicKey.export({ type: 'spki', format: 'der' });
  const pkcs8DerBuf = privateKey.export({ type: 'pkcs8', format: 'der' });

  return {
    credentialId: b64urlEncode(credentialIdBuf),
    credentialIdBuf,
    alg: -7,
    cosePublicKeyB64: cosePublicKeyBuf.toString('base64'),
    spkiPublicKeyB64: spkiDerBuf.toString('base64'),
    privateKeyPkcs8B64: pkcs8DerBuf.toString('base64'),
  };
}

function buildAuthenticatorData({
  rpId,
  signCount = 0,
  userPresent = true,
  userVerified = true,
  backupEligible = true,
  backupState = true,
  attestedCredentialData = null,
}) {
  const rpIdHash = sha256(Buffer.from(rpId, 'utf8'));
  let flags = 0;
  if (userPresent) flags |= 0x01;
  if (userVerified) flags |= 0x04;
  if (backupEligible) flags |= 0x08;
  if (backupState) flags |= 0x10;
  if (attestedCredentialData) flags |= 0x40;
  const header = Buffer.alloc(37);
  rpIdHash.copy(header, 0);
  header[32] = flags;
  header.writeUInt32BE(signCount >>> 0, 33);
  return attestedCredentialData ? Buffer.concat([header, attestedCredentialData]) : header;
}

function buildAttestationObject({
  rpId,
  credentialIdBuf,
  cosePublicKeyBuf,
  signCount = 0,
  userVerified = true,
  backupEligible = true,
  backupState = true,
}) {
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(credentialIdBuf.length, 0);
  const attestedCredentialData = Buffer.concat([FLOPS_PASSKEY_AAGUID, lenBuf, credentialIdBuf, cosePublicKeyBuf]);
  const authData = buildAuthenticatorData({
    rpId,
    signCount,
    userPresent: true,
    userVerified,
    backupEligible,
    backupState,
    attestedCredentialData,
  });
  const attObj = encodeCbor(
    new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]),
  );
  return { authData, attestationObject: attObj };
}

function signWebAuthnAssertion({
  rpId,
  clientDataJsonBuf,
  privateKeyPkcs8B64,
  signCount,
  userVerified = true,
  backupEligible = true,
  backupState = true,
}) {
  const authData = buildAuthenticatorData({
    rpId,
    signCount,
    userPresent: true,
    userVerified,
    backupEligible,
    backupState,
  });
  const clientDataHash = sha256(clientDataJsonBuf);
  const signedBytes = Buffer.concat([authData, clientDataHash]);
  const privKey = crypto.createPrivateKey({
    key: Buffer.from(privateKeyPkcs8B64, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = crypto.sign('sha256', signedBytes, privKey);
  return { authenticatorData: authData, signature };
}

function verifyWebAuthnAssertionLocal({
  rpId,
  expectedOrigin,
  expectedChallenge,
  clientDataJSON,
  authenticatorData,
  signature,
  spkiPublicKeyB64,
  requireUserVerification = true,
}) {
  const clientDataBuf = Buffer.from(clientDataJSON);
  const clientData = JSON.parse(clientDataBuf.toString('utf8'));
  if (clientData.type !== 'webauthn.get') return { ok: false, error: 'invalid_type' };
  if (clientData.origin !== expectedOrigin) return { ok: false, error: 'origin_mismatch' };
  if (clientData.challenge !== expectedChallenge) return { ok: false, error: 'challenge_mismatch' };

  const authBuf = Buffer.from(authenticatorData);
  if (authBuf.length < 37) return { ok: false, error: 'authdata_too_short' };
  const expectedRpHash = sha256(Buffer.from(rpId, 'utf8'));
  if (!crypto.timingSafeEqual(authBuf.subarray(0, 32), expectedRpHash)) {
    return { ok: false, error: 'rpid_hash_mismatch' };
  }
  const flags = authBuf[32];
  const up = Boolean(flags & 0x01);
  const uv = Boolean(flags & 0x04);
  if (!up) return { ok: false, error: 'user_presence_missing' };
  if (requireUserVerification && !uv) return { ok: false, error: 'user_verification_missing' };

  const signCount = authBuf.readUInt32BE(33);
  const signedBytes = Buffer.concat([authBuf, sha256(clientDataBuf)]);
  const pubKey = crypto.createPublicKey({
    key: Buffer.from(spkiPublicKeyB64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const verified = crypto.verify('sha256', signedBytes, pubKey, Buffer.from(signature));
  if (!verified) return { ok: false, error: 'invalid_signature' };
  return { ok: true, signCount, flags, up, uv };
}

module.exports = {
  FLOPS_PASSKEY_AAGUID,
  b64urlEncode,
  b64urlDecode,
  sha256,
  computeKeyFingerprint,
  generateDeviceIdentity,
  canonicalRequestMessage,
  canonicalEnvelopeMessage,
  signDeviceRequestHeaders,
  wrapVaultKeyForDevice,
  unwrapVaultKeyEnvelope,
  sealPasskeyRecord,
  openPasskeyRecord,
  validateRpIdAndOrigin,
  generateWebAuthnP256Credential,
  buildAuthenticatorData,
  buildAttestationObject,
  signWebAuthnAssertion,
  verifyWebAuthnAssertionLocal,
};
