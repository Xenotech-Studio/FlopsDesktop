'use strict';

const path = require('node:path');
const os = require('node:os');
const { FlopsPasskeyStore } = require('./FlopsPasskeyStore');
const { FlopsPasskeySyncClient } = require('./FlopsPasskeySyncClient');
const { FlopsPasskeyAuthenticator } = require('./FlopsPasskeyAuthenticator');
const { createSystemWebAuthnManager } = require('../webauthn/systemWebAuthnManager');

/**
 * Unified Passkey & WebAuthn Manager for FlopsDesktop CoBrowser:
 * - Path 1: System WebAuthn (`systemWebAuthnManager`: macOS Touch ID / Apple Passwords readiness + chooser, Windows native WebAuthn)
 * - Path 2: Flops Passkeys E2EE Vault + Cryptographic Device Trust + Sync + Standard WebAuthn Engine
 */
function createPasskeyManager({
  app,
  session,
  safeStorage,
  systemPreferences,
  powerMonitor,
  getParent = () => null,
  getWindowForFrame = () => null,
  onWaitingChange = () => {},
  onStateChange = () => {},
  fetchImpl = globalThis.fetch,
  storeBaseDir = null,
  promptOpener = null,
  registerMotionWebContents = null,
  allowLoopbackHttp = false,
  platform = process.platform,
} = {}) {
  const auth = {
    userId: '',
    serverBaseUrl: '',
    accessToken: '',
    deviceId: '',
    deviceName: os.hostname() || 'Flops Desktop',
  };

  const baseDir = storeBaseDir || path.join(app.getPath('userData'), 'flops-passkeys');
  const store = new FlopsPasskeyStore({ baseDir, safeStorage, platform });

  const systemWebAuthn = createSystemWebAuthnManager({
    app,
    session,
    systemPreferences,
    safeStorage,
    powerMonitor,
    getParent,
    getWindowForFrame,
    onWaitingChange,
    ...(promptOpener ? { promptOpener } : {}),
    ...(registerMotionWebContents ? { registerMotionWebContents } : {}),
    platform,
  });

  const syncClient = new FlopsPasskeySyncClient({
    store,
    getAuth: () => ({ ...auth }),
    fetchImpl,
    platform,
  });

  async function verifyLocalHumanBiometric(details) {
    if (platform === 'darwin' && typeof systemPreferences?.canPromptTouchID === 'function') {
      try {
        if (systemPreferences.canPromptTouchID()) {
          const reason = `confirm Flops passkey for ${details?.relyingPartyId || 'this site'}`;
          await systemPreferences.promptTouchID(reason);
          return true;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  const authenticator = new FlopsPasskeyAuthenticator({
    store,
    allowLoopbackHttp,
    confirmLocalHuman: (req) =>
      systemWebAuthn.requestLocalHumanConfirmation({
        ...req,
        verifyLocalHuman: verifyLocalHumanBiometric,
      }),
    onMutated: () => {
      onStateChange();
      if (auth.userId && auth.accessToken && auth.serverBaseUrl && store.hasVaultKey()) {
        void syncClient.syncRecords().then(() => onStateChange()).catch(() => {});
      }
    },
  });

  let cachedServerStatus = null;
  let lastSyncError = '';
  let lastSyncedAt = null;

  function setAuth(next = {}) {
    const prevUserId = auth.userId;
    const prevDeviceId = auth.deviceId;
    const tokenCleared = next.accessToken !== undefined && !String(next.accessToken || '').trim();
    const nextUserId = tokenCleared ? '' : (next.userId !== undefined ? String(next.userId || '').trim() : auth.userId);
    const nextBaseUrl = next.serverBaseUrl !== undefined ? String(next.serverBaseUrl || '').trim() : auth.serverBaseUrl;
    const nextToken = next.accessToken !== undefined ? String(next.accessToken || '').trim() : auth.accessToken;
    const nextDeviceId = next.deviceId !== undefined ? String(next.deviceId || '').trim() : auth.deviceId;

    const accountChanged = nextUserId !== prevUserId || tokenCleared || !nextUserId;
    auth.userId = nextUserId;
    auth.serverBaseUrl = nextBaseUrl;
    auth.accessToken = nextToken;
    auth.deviceId = nextDeviceId;

    if (accountChanged || nextDeviceId !== prevDeviceId) {
      store.lock();
      systemWebAuthn.cancelAll(tokenCleared || !nextUserId ? 'logout' : 'account_switched');
      cachedServerStatus = null;
      lastSyncError = '';
      lastSyncedAt = null;
      store.setAccount({ userId: auth.userId, deviceId: auth.deviceId });
      onStateChange();
    }
  }

  function lock(reason = 'manual_lock') {
    store.lock();
    systemWebAuthn.cancelAll(reason);
    onStateChange();
  }

  const onPowerLock = () => lock('screen_locked');
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('lock-screen', onPowerLock);
    powerMonitor.on('suspend', onPowerLock);
  }

  function getUiState() {
    const webauthn = systemWebAuthn.getStatus();
    const signedIn = Boolean(auth.userId && auth.accessToken && auth.serverBaseUrl);
    const unlocked = store.isUnlocked();
    let passkeys = [];
    let localMeta = null;
    let publicIdentity = null;
    if (unlocked) {
      localMeta = store.getVaultMeta();
      publicIdentity = store.getPublicIdentity();
      if (store.hasVaultKey()) {
        try {
          passkeys = store.listPasskeys();
        } catch {
          passkeys = [];
        }
      }
    }
    return {
      webauthn,
      flopsPasskeys: {
        signedIn,
        userId: auth.userId || null,
        safeStorageAvailable: store.available(),
        unlocked,
        hasVaultKey: store.hasVaultKey(),
        browserWebAuthnBridgeEnabled: authenticator.browserWebAuthnBridgeEnabled,
        localMeta,
        publicIdentity,
        serverStatus: cachedServerStatus,
        passkeys,
        lastSyncedAt,
        lastSyncError,
      },
    };
  }

  async function handleUiAction(action, payload = {}) {
    if (action === 'state') {
      systemWebAuthn.refreshCapabilities();
      if (auth.userId && auth.accessToken && auth.serverBaseUrl) {
        try {
          cachedServerStatus = await syncClient.getStatus();
          lastSyncError = '';
        } catch (err) {
          lastSyncError = err?.message || 'sync_status_failed';
        }
      }
      return { ok: true, ...getUiState() };
    }
    if (action === 'lock') {
      lock('manual_lock');
      return { ok: true, ...getUiState() };
    }
    if (action === 'unlock') {
      if (!auth.userId) throw new Error('account_required');
      store.setAccount({ userId: auth.userId, deviceId: auth.deviceId });
      store.unlock();
      if (auth.accessToken && auth.serverBaseUrl) {
        try {
          cachedServerStatus = await syncClient.getStatus();
          if (!store.hasVaultKey() && cachedServerStatus?.current_device?.status === 'trusted') {
            await syncClient.fetchAndUnwrapMyEnvelope();
          }
          if (store.hasVaultKey()) {
            await syncClient.syncRecords();
            lastSyncedAt = Date.now();
          }
          lastSyncError = '';
        } catch (err) {
          lastSyncError = err?.message || 'sync_failed';
        }
      }
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'enroll') {
      if (!auth.userId || !auth.accessToken || !auth.serverBaseUrl) throw new Error('auth_required');
      store.setAccount({ userId: auth.userId, deviceId: auth.deviceId });
      store.unlock();
      await syncClient.bootstrapOrEnroll();
      cachedServerStatus = await syncClient.getStatus();
      if (store.hasVaultKey()) {
        await syncClient.syncRecords();
        lastSyncedAt = Date.now();
      }
      lastSyncError = '';
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'sync') {
      if (!auth.userId || !auth.accessToken || !auth.serverBaseUrl) throw new Error('auth_required');
      store.unlock();
      cachedServerStatus = await syncClient.getStatus();
      if (!store.hasVaultKey() && cachedServerStatus?.current_device?.status === 'trusted') {
        await syncClient.fetchAndUnwrapMyEnvelope();
      }
      if (store.hasVaultKey()) {
        await syncClient.syncRecords();
        lastSyncedAt = Date.now();
      }
      cachedServerStatus = await syncClient.getStatus();
      lastSyncError = '';
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'approve-device') {
      store.unlock();
      const targetDeviceId = String(payload?.deviceId || '').trim();
      if (!targetDeviceId) throw new Error('invalid_device_id');
      const status = await syncClient.getStatus();
      const target = (status.devices || []).find((d) => d.device_id === targetDeviceId && d.status === 'pending');
      if (!target) throw new Error('target_device_not_pending');
      const verified = await verifyLocalHumanBiometric({ relyingPartyId: `批准可信设备 ${target.device_name || target.device_id}` });
      if (!verified) throw new Error('local_verification_cancelled');
      await syncClient.approvePendingDevice(target);
      cachedServerStatus = await syncClient.getStatus();
      lastSyncError = '';
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'revoke-device') {
      store.unlock();
      const targetDeviceId = String(payload?.deviceId || '').trim();
      if (!targetDeviceId) throw new Error('invalid_device_id');
      const verified = await verifyLocalHumanBiometric({ relyingPartyId: `撤销设备 ${targetDeviceId}` });
      if (!verified) throw new Error('local_verification_cancelled');
      await syncClient.revokeDeviceAndRotate(targetDeviceId);
      cachedServerStatus = await syncClient.getStatus();
      lastSyncError = '';
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'delete-passkey') {
      store.unlock();
      const credentialId = String(payload?.credentialId || '').trim();
      const existing = store.getDecryptedRecord(credentialId);
      if (!existing) throw new Error('credential_not_found');
      const now = Date.now();
      store.putDecryptedRecord(
        credentialId,
        {
          credentialId,
          rpId: existing.payload.rpId,
          deleted: true,
          deletedAt: now,
          updatedAt: now,
        },
        { revision: existing.meta.revision || 0, dirty: true, deleted: true },
      );
      if (auth.userId && auth.accessToken && auth.serverBaseUrl && store.hasVaultKey()) {
        try {
          await syncClient.syncRecords();
          cachedServerStatus = await syncClient.getStatus();
          lastSyncedAt = Date.now();
          lastSyncError = '';
        } catch (err) {
          lastSyncError = err?.message || 'sync_failed';
        }
      }
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    if (action === 'reset-vault') {
      if (payload?.confirmReset !== true) throw new Error('confirm_reset_required');
      store.unlock();
      const verified = await verifyLocalHumanBiometric({ relyingPartyId: '重设 Flops 通行密钥库' });
      if (!verified) throw new Error('local_verification_cancelled');
      await syncClient.resetVault();
      cachedServerStatus = await syncClient.getStatus();
      lastSyncedAt = Date.now();
      lastSyncError = '';
      onStateChange();
      return { ok: true, ...getUiState() };
    }
    throw new Error('unknown_passkey_action');
  }

  function dispose() {
    lock('disposed');
    systemWebAuthn.dispose();
    if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerMonitor.removeListener('lock-screen', onPowerLock);
      powerMonitor.removeListener('suspend', onPowerLock);
    }
  }

  return {
    configureSystemWebAuthn: (opts) => systemWebAuthn.configure(opts),
    systemWebAuthn,
    store,
    syncClient,
    authenticator,
    setAuth,
    lock,
    getUiState,
    handleUiAction,
    cancelForWebContents: (wc, reason) => systemWebAuthn.cancelForWebContents(wc, reason),
    cancelForWindowId: (windowId, reason) => systemWebAuthn.cancelForWindowId(windowId, reason),
    dispose,
  };
}

module.exports = { createPasskeyManager };
