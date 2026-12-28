'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const { encodeCbor, decodeCbor } = require('../main/passkeys/cbor');
const {
  validateRpIdAndOrigin,
  verifyWebAuthnAssertionLocal,
  generateDeviceIdentity,
  wrapVaultKeyForDevice,
  unwrapVaultKeyEnvelope,
} = require('../main/passkeys/passkeyCrypto');
const { FlopsPasskeyStore } = require('../main/passkeys/FlopsPasskeyStore');
const { FlopsPasskeyAuthenticator } = require('../main/passkeys/FlopsPasskeyAuthenticator');
const { mergePasskeyPayloads } = require('../main/passkeys/FlopsPasskeySyncClient');
const { inspectWebAuthnCapabilities } = require('../main/webauthn/platformCapabilities');
const { createSystemWebAuthnManager } = require('../main/webauthn/systemWebAuthnManager');

function makeMockSafeStorage({ available = true, backend = 'gnome_libsecret' } = {}) {
  const key = crypto.randomBytes(32);
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString(str) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const ct = Buffer.concat([c.update(Buffer.from(str, 'utf8')), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), ct]);
    },
    decryptString(buf) {
      const b = Buffer.from(buf);
      const iv = b.subarray(0, 12);
      const tag = b.subarray(12, 28);
      const ct = b.subarray(28);
      const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
      d.setAuthTag(tag);
      return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
    },
  };
}

test('CBOR deterministic round-trip for COSE key map', () => {
  const x = crypto.randomBytes(32);
  const y = crypto.randomBytes(32);
  const input = new Map([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, x],
    [-3, y],
  ]);
  const encoded = encodeCbor(input);
  const decoded = decodeCbor(encoded);
  assert.equal(decoded.get(1), 2);
  assert.equal(decoded.get(3), -7);
  assert.equal(decoded.get(-1), 1);
  assert.deepEqual(decoded.get(-2), x);
  assert.deepEqual(decoded.get(-3), y);
});

test('strict RP ID and origin validation blocks spoofing and public suffixes', () => {
  assert.deepEqual(validateRpIdAndOrigin('npmjs.com', 'https://www.npmjs.com'), {
    rpId: 'npmjs.com',
    origin: 'https://www.npmjs.com',
  });
  assert.deepEqual(validateRpIdAndOrigin('localhost', 'http://localhost:8443', { allowLoopbackHttp: true }), {
    rpId: 'localhost',
    origin: 'http://localhost:8443',
  });
  assert.throws(() => validateRpIdAndOrigin('npmjs.com', 'https://evil-npmjs.com'), /rp_id_origin_mismatch/);
  assert.throws(() => validateRpIdAndOrigin('com', 'https://npmjs.com'), /rp_id_public_suffix_forbidden/);
  assert.throws(() => validateRpIdAndOrigin('github.io', 'https://alice.github.io'), /rp_id_public_suffix_forbidden/);
  assert.throws(() => validateRpIdAndOrigin('npmjs.com', 'http://www.npmjs.com'), /https_origin_required/);
});

test('device X25519 + Ed25519 vault key wrap/unwrap rejects tampered signatures', () => {
  const devA = generateDeviceIdentity();
  const devB = generateDeviceIdentity();
  const vaultKey = crypto.randomBytes(32);
  const env = wrapVaultKeyForDevice({
    userId: 'u_test_1',
    vaultId: 'pkv_12345678',
    keyEpoch: 1,
    vaultKey,
    approverDeviceId: 'dev_a',
    approverSignPrivDerB64: devA.signPrivDerB64,
    targetDeviceId: 'dev_b',
    targetSignPubKey: devB.signPubKey,
    targetEncPubKey: devB.encPubKey,
  });
  const opened = unwrapVaultKeyEnvelope({
    userId: 'u_test_1',
    deviceId: 'dev_b',
    deviceSignPubKey: devB.signPubKey,
    deviceEncPubKey: devB.encPubKey,
    deviceEncPrivDerB64: devB.encPrivDerB64,
    envelope: { ...env, wrapped_by_device_id: 'dev_a', wrapped_by_sign_pub_key: devA.signPubKey },
    approverSignPubKey: devA.signPubKey,
  });
  assert.deepEqual(opened, vaultKey);

  // Wrong approver key fails signature verification before decrypt.
  const attacker = generateDeviceIdentity();
  assert.throws(
    () =>
      unwrapVaultKeyEnvelope({
        userId: 'u_test_1',
        deviceId: 'dev_b',
        deviceSignPubKey: devB.signPubKey,
        deviceEncPubKey: devB.encPubKey,
        deviceEncPrivDerB64: devB.encPrivDerB64,
        envelope: { ...env, wrapped_by_device_id: 'dev_a', wrapped_by_sign_pub_key: attacker.signPubKey },
        approverSignPubKey: attacker.signPubKey,
      }),
    /invalid_envelope_signature/,
  );
});

test('FlopsPasskeyStore enforces account isolation, refuses Linux basic_text, and zeroizes on lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-pk-store-'));
  try {
    const basicLinux = new FlopsPasskeyStore({
      baseDir: dir,
      safeStorage: makeMockSafeStorage({ available: true, backend: 'basic_text' }),
      platform: 'linux',
    });
    basicLinux.setAccount({ userId: 'u_a', deviceId: 'dev_1' });
    assert.equal(basicLinux.available(), false);
    assert.throws(() => basicLinux.unlock(), /secure_storage_unavailable/);

    const store = new FlopsPasskeyStore({
      baseDir: dir,
      safeStorage: makeMockSafeStorage(),
      platform: 'darwin',
    });
    store.setAccount({ userId: 'u_a', deviceId: 'dev_1' });
    store.setVaultKey({ vaultId: 'pkv_a', keyEpoch: 1, vaultKey: crypto.randomBytes(32) });
    store.putDecryptedRecord('cred_a_123456789012', {
      rpId: 'example.com',
      origin: 'https://example.com',
      userHandle: 'dXNlcg',
      userName: 'alice@example.com',
      userDisplayName: 'Alice',
      alg: -7,
      privateKeyPkcs8B64: 'SECRET_SHOULD_NOT_APPEAR_IN_LIST',
      signCount: 0,
      createdAt: 100,
      updatedAt: 100,
    });
    const listA = store.listPasskeys();
    assert.equal(listA.length, 1);
    assert.equal('privateKeyPkcs8B64' in listA[0], false);

    // Switch account -> previous vault is locked & account B cannot see account A's passkeys.
    store.setAccount({ userId: 'u_b', deviceId: 'dev_1' });
    assert.equal(store.isUnlocked(), false);
    assert.equal(store.hasVaultKey(), false);
    store.unlock();
    assert.deepEqual(store.listPasskeys(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FlopsPasskeyAuthenticator enforces local human confirmation, WebAuthn ES256 crypto, and rejects AI/remote', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-pk-auth-'));
  try {
    const store = new FlopsPasskeyStore({
      baseDir: dir,
      safeStorage: makeMockSafeStorage(),
      platform: 'darwin',
    });
    store.setAccount({ userId: 'u_local', deviceId: 'dev_mac' });
    store.setVaultKey({ vaultId: 'pkv_local', keyEpoch: 1, vaultKey: crypto.randomBytes(32) });

    let nextConsent = { accepted: true, verified: true, reason: 'confirmed' };
    const auth = new FlopsPasskeyAuthenticator({
      store,
      confirmLocalHuman: async () => nextConsent,
    });
    assert.equal(auth.browserWebAuthnBridgeEnabled, false);

    // Reject AI / remote initiator before prompting.
    await assert.rejects(
      () =>
        auth.makeCredential(
          {
            rp: { id: 'example.com', name: 'Example' },
            user: { id: 'dXNlcl8x', name: 'alice', displayName: 'Alice' },
            challenge: 'Y2hhbGxlbmdlMQ',
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
          },
          { origin: 'https://login.example.com', initiator: 'agent' },
        ),
      /remote_or_ai_forbidden/,
    );

    // Local human approved registration.
    const created = await auth.makeCredential(
      {
        rp: { id: 'example.com', name: 'Example' },
        user: { id: 'dXNlcl8x', name: 'alice', displayName: 'Alice' },
        challenge: 'Y2hhbGxlbmdlMQ',
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      },
      { origin: 'https://login.example.com', initiator: 'local-human' },
    );
    assert.equal(created.type, 'public-key');
    assert.ok(created.response.attestationObject.length > 50);
    assert.equal('privateKeyPkcs8B64' in created, false);

    // Duplicate registration with excludeCredentials rejected with InvalidStateError.
    await assert.rejects(
      () =>
        auth.makeCredential(
          {
            rp: { id: 'example.com', name: 'Example' },
            user: { id: 'dXNlcl8x', name: 'alice', displayName: 'Alice' },
            challenge: 'Y2hhbGxlbmdlMg',
            excludeCredentials: [{ type: 'public-key', id: created.id }],
          },
          { origin: 'https://login.example.com', initiator: 'local-human' },
        ),
      /InvalidStateError/,
    );

    // Local human approved assertion & independent RP cryptographic verification!
    const challenge = 'bG9naW5fY2hhbGxlbmdlXzEyMw';
    const assertion = await auth.getAssertion(
      {
        rpId: 'example.com',
        challenge,
        allowCredentials: [{ type: 'public-key', id: created.id }],
      },
      { origin: 'https://login.example.com', initiator: 'local-human' },
    );
    const verified = verifyWebAuthnAssertionLocal({
      rpId: 'example.com',
      expectedOrigin: 'https://login.example.com',
      expectedChallenge: challenge,
      clientDataJSON: assertion.response.clientDataJSON,
      authenticatorData: assertion.response.authenticatorData,
      signature: assertion.response.signature,
      spkiPublicKeyB64: created.response.publicKey.toString('base64'),
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.signCount, 1);
    assert.equal(verified.uv, true);

    // User cancellation blocks assertion cleanly.
    nextConsent = { accepted: false, reason: 'user_cancelled' };
    await assert.rejects(
      () =>
        auth.getAssertion(
          { rpId: 'example.com', challenge },
          { origin: 'https://login.example.com', initiator: 'local-human' },
        ),
      /user_cancelled/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergePasskeyPayloads preserves max signCount and tombstone deletion precedence', () => {
  const merged = mergePasskeyPayloads(
    { signCount: 4, updatedAt: 200, lastUsedAt: 200, label: 'Work', deleted: false },
    { signCount: 7, updatedAt: 150, lastUsedAt: 180, label: 'Old', deleted: false },
  );
  assert.equal(merged.signCount, 7);
  assert.equal(merged.label, 'Work');
  assert.equal(merged.deleted, false);

  const deletedMerged = mergePasskeyPayloads(
    { deleted: true, deletedAt: 300, updatedAt: 300 },
    { deleted: false, signCount: 8, updatedAt: 250 },
  );
  assert.equal(deletedMerged.deleted, true);
});

test('platformCapabilities accurately differentiates macOS entitlements and Windows native webauthn.dll', () => {
  const devMac = inspectWebAuthnCapabilities({
    platform: 'darwin',
    electronVersion: '45.0.0',
    app: { configureWebAuthn: () => {} },
    systemPreferences: { canPromptTouchID: () => true },
    safeStorage: makeMockSafeStorage(),
    macSigning: {
      isSigned: false,
      isAdHoc: true,
      teamId: '',
      bundleId: 'Electron',
      hasEmbeddedProvisioningProfile: false,
      entitlements: {},
    },
  });
  assert.equal(devMac.configureWebAuthnOptions, null);
  assert.equal(devMac.authenticators.applePasswordsThirdParty.status, 'needs_apple_entitlement');
  assert.equal(devMac.authenticators.macosTouchID.available, false);
  assert.equal(devMac.authenticators.flopsPasskeys.browserWebAuthnBridgeAvailable, false);

  const touchIdSignedMac = inspectWebAuthnCapabilities({
    platform: 'darwin',
    electronVersion: '45.0.0',
    app: { configureWebAuthn: () => {} },
    systemPreferences: { canPromptTouchID: () => true },
    safeStorage: makeMockSafeStorage(),
    macSigning: {
      isSigned: true,
      isAdHoc: false,
      teamId: '9WLTK2DC27',
      bundleId: 'studio.xenotech.flopsdesktop',
      hasEmbeddedProvisioningProfile: true,
      entitlements: {
        'com.apple.application-identifier': '9WLTK2DC27.studio.xenotech.flopsdesktop',
        'keychain-access-groups': ['9WLTK2DC27.studio.xenotech.flopsdesktop.webauthn'],
      },
    },
  });
  assert.equal(touchIdSignedMac.authenticators.macosTouchID.available, true);
  assert.equal(touchIdSignedMac.configureWebAuthnOptions.touchID.keychainAccessGroup, '9WLTK2DC27.studio.xenotech.flopsdesktop.webauthn');
  assert.equal(touchIdSignedMac.authenticators.applePasswordsThirdParty.available, false);

  const win11 = inspectWebAuthnCapabilities({
    platform: 'win32',
    electronVersion: '45.0.0',
    safeStorage: makeMockSafeStorage(),
    windowsRelease: '10.0.22631',
    existsSync: (p) => String(p).toLowerCase().endsWith('webauthn.dll'),
  });
  assert.equal(win11.authenticators.windowsHello.available, true);
  assert.equal(win11.nativeDefaultFlowPreserved, true);
});

test('systemWebAuthnManager handles chooser selection, account selection, navigation/tab-switch/lock cancel once-only', async () => {
  const mockSession = new EventEmitter();
  const mockPower = new EventEmitter();
  const mockWc = new EventEmitter();
  const mockFrame = { url: 'https://www.npmjs.com/login', isDestroyed: () => false, detached: false };
  const waitingHistory = [];
  let promptControl = null;

  const mgr = createSystemWebAuthnManager({
    platform: 'darwin',
    app: { configureWebAuthn: () => {} },
    session: mockSession,
    powerMonitor: mockPower,
    safeStorage: makeMockSafeStorage(),
    getWindowForFrame: () => ({ windowId: 'win_1', wc: mockWc }),
    onWaitingChange: (w) => waitingHistory.push(w),
    promptOpener: ({ details }) => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      promptControl = {
        details,
        choose: (val) => resolve({ accepted: true, selection: val }),
        cancel: () => resolve({ accepted: false, reason: 'user_cancelled' }),
      };
      return {
        promise,
        dismiss: (reason) => resolve({ accepted: false, reason }),
      };
    },
  });

  // 1. select-webauthn-authenticator -> user picks touchID
  const authResult = await new Promise((resolve) => {
    let calls = 0;
    mockSession.emit(
      'select-webauthn-authenticator',
      { relyingPartyId: 'npmjs.com', authenticators: ['platformPasskeys', 'touchID'], frame: mockFrame },
      (val) => {
        calls += 1;
        assert.equal(calls, 1);
        resolve(val);
      },
    );
    assert.equal(waitingHistory.at(-1)?.relyingPartyId, 'npmjs.com');
    promptControl.choose('touchID');
  });
  assert.equal(authResult, 'touchID');
  assert.equal(waitingHistory.at(-1), null);

  // 2. select-webauthn-account -> cancelled immediately on tab switch!
  const tabSwitchResult = await new Promise((resolve) => {
    let calls = 0;
    mockSession.emit(
      'select-webauthn-account',
      {},
      {
        relyingPartyId: 'npmjs.com',
        accounts: [{ credentialId: 'cred_1', name: 'alice', displayName: 'Alice' }],
        frame: mockFrame,
      },
      (val) => {
        calls += 1;
        assert.equal(calls, 1);
        resolve(val);
      },
    );
    mgr.cancelForWindowId('win_1', 'tab_switched');
  });
  assert.equal(tabSwitchResult, null);

  // 3. select-webauthn-account -> cancelled immediately on navigation!
  const navResult = await new Promise((resolve) => {
    mockSession.emit(
      'select-webauthn-account',
      {},
      {
        relyingPartyId: 'npmjs.com',
        accounts: [{ credentialId: 'cred_2', name: 'bob', displayName: 'Bob' }],
        frame: mockFrame,
      },
      (val) => resolve(val),
    );
    mockWc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  });
  assert.equal(navResult, null);

  // 4. select-webauthn-account -> cancelled immediately on screen lock!
  const lockResult = await new Promise((resolve) => {
    mockSession.emit(
      'select-webauthn-account',
      {},
      {
        relyingPartyId: 'npmjs.com',
        accounts: [{ credentialId: 'cred_3', name: 'carol', displayName: 'Carol' }],
        frame: mockFrame,
      },
      (val) => resolve(val),
    );
    mockPower.emit('lock-screen');
  });
  assert.equal(lockResult, null);

  mgr.dispose();
});
