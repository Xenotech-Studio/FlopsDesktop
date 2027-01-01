'use strict';

const { randomUUID } = require('node:crypto');
const { inspectWebAuthnCapabilities } = require('./platformCapabilities');
const { openWebAuthnPrompt } = require('./webauthnPrompt');
const { buildQrMatrix } = require('./qrSvg');

const FIDO_QR_URI_RE = /^FIDO:\/\d{20,300}$/;

function frameOrigin(frame) {
  try {
    if (!frame || frame.isDestroyed?.() || frame.detached) return '';
    const u = new URL(frame.url || '');
    return u.origin === 'null' ? '' : u.origin;
  } catch {
    return '';
  }
}

function isFrameAlive(frame) {
  try {
    return Boolean(frame && !frame.isDestroyed?.() && !frame.detached);
  } catch {
    return false;
  }
}

function describeAuthenticator(name) {
  if (name === 'platformPasskeys') {
    return {
      value: 'platformPasskeys',
      label: 'Apple 密码 / 系统凭据提供方',
      description: '使用系统授权的通行密钥提供方（如 Apple 密码 / iCloud 钥匙串）。',
    };
  }
  if (name === 'touchID') {
    return {
      value: 'touchID',
      label: '本机 Touch ID（仅此 Mac）',
      description: '使用此 Mac 的 Secure Enclave 创建或验证仅绑定本机的凭据（不同步到 iCloud）。',
    };
  }
  return {
    value: String(name),
    label: String(name),
    description: '系统提供的 WebAuthn 认证器。',
  };
}

function formatAccountOption(acct) {
  const credId = String(acct?.credentialId || '');
  const shortId = credId.length > 14 ? `${credId.slice(0, 8)}…${credId.slice(-4)}` : credId;
  const primary = String(acct?.displayName || acct?.name || '未命名账号').trim();
  const secondary = acct?.name && acct?.displayName && acct.name !== acct.displayName
    ? `${acct.name} · ID ${shortId}`
    : `凭据 ID ${shortId}`;
  return {
    value: credId,
    label: primary,
    description: secondary,
  };
}

function buildUnavailableSummaries(capabilities, offeredValues = new Set()) {
  const out = [];
  const auths = capabilities?.authenticators || {};
  if (!offeredValues.has('platformPasskeys') && auths.applePasswordsThirdParty && !auths.applePasswordsThirdParty.available && capabilities.platform === 'darwin') {
    out.push({
      label: auths.applePasswordsThirdParty.label,
      reason: auths.applePasswordsThirdParty.reason,
    });
  }
  if (!offeredValues.has('touchID') && auths.macosTouchID && !auths.macosTouchID.available && capabilities.platform === 'darwin') {
    out.push({
      label: auths.macosTouchID.label,
      reason: auths.macosTouchID.reason,
    });
  }
  if (auths.flopsPasskeys && !auths.flopsPasskeys.browserWebAuthnBridgeAvailable) {
    out.push({
      label: auths.flopsPasskeys.label,
      reason: auths.flopsPasskeys.reason,
    });
  }
  return out;
}

/**
 * Manages system-native WebAuthn integration for CoBrowser on Electron 45+:
 * - Safe runtime capability inspection & opt-in `app.configureWebAuthn`
 * - `select-webauthn-authenticator` Chrome-like multi-method chooser
 * - `select-webauthn-account` discoverable credential picker
 * - Strict frame/tab/navigation/lock/logout lifecycle cancellation
 * - Non-sensitive waiting-for-user-confirmation state publication
 */
function createSystemWebAuthnManager({
  app = null,
  session = null,
  systemPreferences = null,
  safeStorage = null,
  powerMonitor = null,
  getParent = () => null,
  getWindowForFrame = () => null,
  onWaitingChange = () => {},
  promptOpener = openWebAuthnPrompt,
  registerMotionWebContents = null,
  capabilityInspector = inspectWebAuthnCapabilities,
  electron = null,
  platform = process.platform,
  experimentalHybridQr = process.env.FLOPS_EXPERIMENTAL_WEBAUTHN_HYBRID_QR === '1',
} = {}) {
  const openPrompt = (opts) =>
    promptOpener(
      registerMotionWebContents
        ? { ...(opts || {}), registerMotionWebContents }
        : opts,
    );
  const hybridQrAdapterEnabled = platform === 'darwin' && experimentalHybridQr === true;
  let capabilities = capabilityInspector({ platform, app, systemPreferences, safeStorage });
  let configured = false;
  let configuredOptions = null;
  let configureError = '';
  const pending = new Map(); // id -> { id, kind, relyingPartyId, origin, windowId, wc, frame, dismiss, settle }
  let disposed = false;

  function publishWaiting() {
    const first = [...pending.values()][0] || null;
    if (!first) {
      onWaitingChange(null);
      return;
    }
    onWaitingChange({
      active: true,
      requestId: first.id,
      kind: first.kind,
      relyingPartyId: first.relyingPartyId,
      origin: first.origin,
      windowId: first.windowId || null,
      message: first.message,
      at: first.at,
    });
  }

  function refreshCapabilities() {
    capabilities = capabilityInspector({ platform, app, systemPreferences, safeStorage });
    return getStatus();
  }

  function configure({ overrideOptions = null } = {}) {
    if (configured) return { ok: true, configuredOptions, configureError };
    const opts = overrideOptions || capabilities.configureWebAuthnOptions;
    if (platform === 'darwin' && opts && typeof app?.configureWebAuthn === 'function') {
      try {
        app.configureWebAuthn(opts);
        configured = true;
        configuredOptions = opts;
        configureError = '';
      } catch (err) {
        configured = false;
        configuredOptions = null;
        configureError = err?.message || 'configure_webauthn_failed';
      }
    }
    return { ok: !configureError, configured, configuredOptions, configureError };
  }

  function attachLifecycleCleanup(entry, wc, frame) {
    const cleanups = [];
    if (wc && typeof wc.on === 'function') {
      const onNav = (event) => {
        if (event?.isSameDocument) return;
        if (!event || event.isMainFrame || event.frame === frame) {
          entry.cancel('navigation');
        }
      };
      const onGone = () => entry.cancel('renderer_gone');
      const onDestroyed = () => entry.cancel('webcontents_destroyed');
      wc.on('did-start-navigation', onNav);
      wc.once('render-process-gone', onGone);
      wc.once('destroyed', onDestroyed);
      cleanups.push(() => {
        try { wc.removeListener('did-start-navigation', onNav); } catch {}
        try { wc.removeListener('render-process-gone', onGone); } catch {}
        try { wc.removeListener('destroyed', onDestroyed); } catch {}
      });
    }
    const frameWatch = frame
      ? setInterval(() => {
          if (!isFrameAlive(frame)) entry.cancel('frame_destroyed');
        }, 250)
      : null;
    frameWatch?.unref?.();
    if (frameWatch) cleanups.push(() => clearInterval(frameWatch));
    return () => {
      for (const fn of cleanups) fn();
    };
  }

  function handleSelectAuthenticator(event, callback) {
    let called = false;
    const replyOnce = (val) => {
      if (called) return;
      called = true;
      try {
        callback(val ?? null);
      } catch {}
    };

    if (disposed) {
      replyOnce(null);
      return;
    }

    const relyingPartyId = String(event?.relyingPartyId || '').trim();
    const authenticators = Array.isArray(event?.authenticators) ? event.authenticators.map(String) : [];
    const frame = event?.frame || null;
    if (!relyingPartyId || authenticators.length === 0 || (frame && !isFrameAlive(frame))) {
      replyOnce(null);
      return;
    }

    const origin = frameOrigin(frame);
    const winMeta = getWindowForFrame(frame) || null;
    const wc = winMeta?.wc || null;
    const id = randomUUID();

    const offeredSet = new Set(authenticators);
    const promptDetails = {
      kind: 'select-authenticator',
      title: '选择通行密钥验证方式',
      subtitle: '请在本机确认要用于此站点的验证方式。',
      relyingPartyId,
      origin,
      options: authenticators.map(describeAuthenticator),
      unavailableOptions: buildUnavailableSummaries(capabilities, offeredSet),
    };

    let cleanupLifecycle = () => {};
    let handle = null;
    const entry = {
      id,
      kind: 'select-authenticator',
      relyingPartyId,
      origin,
      windowId: winMeta?.windowId || null,
      wc,
      frame,
      at: Date.now(),
      message: `正在等待本机本人选择 ${relyingPartyId} 的通行密钥方式…`,
      cancel(reason = 'cancelled') {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanupLifecycle();
        try { handle?.dismiss?.(reason); } catch {}
        replyOnce(null);
        publishWaiting();
      },
    };

    pending.set(id, entry);
    cleanupLifecycle = attachLifecycleCleanup(entry, wc, frame);
    publishWaiting();

    try {
      handle = openPrompt({
        parent: getParent(),
        details: promptDetails,
        ...(electron ? { electron } : {}),
      });
      Promise.resolve(handle.promise)
        .then((res) => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanupLifecycle();
          if (res?.accepted === true && authenticators.includes(res.selection) && (!frame || isFrameAlive(frame))) {
            replyOnce(res.selection);
          } else {
            replyOnce(null);
          }
          publishWaiting();
        })
        .catch(() => {
          entry.cancel('prompt_error');
        });
    } catch {
      entry.cancel('prompt_open_failed');
    }
  }

  function handleSelectAccount(_event, details, callback) {
    let called = false;
    const replyOnce = (val) => {
      if (called) return;
      called = true;
      try {
        callback(val ?? null);
      } catch {}
    };

    if (disposed) {
      replyOnce(null);
      return;
    }

    const relyingPartyId = String(details?.relyingPartyId || '').trim();
    const accounts = Array.isArray(details?.accounts) ? details.accounts : [];
    const frame = details?.frame || null;
    if (!relyingPartyId || accounts.length === 0 || (frame && !isFrameAlive(frame))) {
      replyOnce(null);
      return;
    }

    const origin = frameOrigin(frame);
    const winMeta = getWindowForFrame(frame) || null;
    const wc = winMeta?.wc || null;
    const id = randomUUID();
    const validIds = new Set(accounts.map((a) => String(a?.credentialId || '')).filter(Boolean));

    const promptDetails = {
      kind: 'select-account',
      title: '选择通行密钥账号',
      subtitle: '请在本机确认要用于登录此站点的通行密钥账号。',
      relyingPartyId,
      origin,
      options: accounts.map(formatAccountOption),
      unavailableOptions: [],
    };

    let cleanupLifecycle = () => {};
    let handle = null;
    const entry = {
      id,
      kind: 'select-account',
      relyingPartyId,
      origin,
      windowId: winMeta?.windowId || null,
      wc,
      frame,
      at: Date.now(),
      message: `正在等待本机本人选择 ${relyingPartyId} 的通行密钥账号…`,
      cancel(reason = 'cancelled') {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanupLifecycle();
        try { handle?.dismiss?.(reason); } catch {}
        replyOnce(null);
        publishWaiting();
      },
    };

    pending.set(id, entry);
    cleanupLifecycle = attachLifecycleCleanup(entry, wc, frame);
    publishWaiting();

    try {
      handle = openPrompt({
        parent: getParent(),
        details: promptDetails,
        ...(electron ? { electron } : {}),
      });
      Promise.resolve(handle.promise)
        .then((res) => {
          if (!pending.has(id)) return;
          pending.delete(id);
          cleanupLifecycle();
          if (res?.accepted === true && validIds.has(res.selection) && (!frame || isFrameAlive(frame))) {
            replyOnce(res.selection);
          } else {
            replyOnce(null);
          }
          publishWaiting();
        })
        .catch(() => {
          entry.cancel('prompt_error');
        });
    } catch {
      entry.cancel('prompt_open_failed');
    }
  }

  /**
   * Registers an external local-human confirmation entry (used by FlopsPasskeyAuthenticator)
   * so waiting-banner & tab-switch/lock/logout cancellation stay unified.
   */
  async function requestLocalHumanConfirmation({
    operation,
    relyingPartyId,
    origin,
    accountLabel,
    windowId = null,
    wc = null,
    frame = null,
    verifyLocalHuman = null,
  }) {
    if (disposed) return { accepted: false, reason: 'disposed' };
    if (frame && !isFrameAlive(frame)) return { accepted: false, reason: 'frame_destroyed' };
    const id = randomUUID();
    const isCreate = operation === 'create';
    const promptDetails = {
      kind: 'flops-passkey-confirm',
      title: isCreate ? '创建新的 Flops 通行密钥' : '使用 Flops 通行密钥验证',
      subtitle: isCreate
        ? '此网站请求创建一把独立的新通行密钥并端到端加密同步到你的可信设备。'
        : '此网站请求使用你已保存的 Flops 通行密钥签名验证身份。',
      relyingPartyId,
      origin,
      accountLabel: accountLabel || '',
      operationLabel: isCreate ? '注册新通行密钥 (WebAuthn create)' : '登录 / 二步验证 (WebAuthn get)',
      confirmLabel: isCreate ? '本机确认创建' : '本机确认使用',
      unavailableOptions: [],
    };

    let cleanupLifecycle = () => {};
    let handle = null;
    const entry = {
      id,
      kind: 'flops-passkey-confirm',
      relyingPartyId,
      origin,
      windowId,
      wc,
      frame,
      at: Date.now(),
      message: isCreate
        ? `正在等待本机本人确认在 ${relyingPartyId} 创建 Flops 通行密钥…`
        : `正在等待本机本人确认在 ${relyingPartyId} 使用 Flops 通行密钥…`,
      cancel(reason = 'cancelled') {
        if (!pending.has(id)) return;
        pending.delete(id);
        cleanupLifecycle();
        try { handle?.dismiss?.(reason); } catch {}
        publishWaiting();
      },
    };

    pending.set(id, entry);
    cleanupLifecycle = attachLifecycleCleanup(entry, wc, frame);
    publishWaiting();

    try {
      handle = openPrompt({
        parent: getParent(),
        details: promptDetails,
        verifyLocalHuman,
        ...(electron ? { electron } : {}),
      });
      const res = await handle.promise;
      if (!pending.has(id)) {
        return { accepted: false, reason: 'cancelled' };
      }
      pending.delete(id);
      cleanupLifecycle();
      publishWaiting();
      if (frame && !isFrameAlive(frame)) {
        return { accepted: false, reason: 'frame_destroyed' };
      }
      return res?.accepted === true
        ? { accepted: true, verified: true, reason: 'confirmed' }
        : { accepted: false, reason: res?.reason || 'user_cancelled' };
    } catch {
      entry.cancel('prompt_error');
      return { accepted: false, reason: 'prompt_error' };
    }
  }

  function cancelForWebContents(wc, reason = 'tab_switched') {
    if (!wc) return;
    for (const entry of [...pending.values()]) {
      if (entry.wc === wc) entry.cancel(reason);
    }
  }

  function cancelForWindowId(windowId, reason = 'tab_switched') {
    if (!windowId) return;
    for (const entry of [...pending.values()]) {
      if (entry.windowId === windowId) entry.cancel(reason);
    }
  }

  function cancelAll(reason = 'cancelled') {
    for (const entry of [...pending.values()]) {
      entry.cancel(reason);
    }
  }

  // ── Thin Experimental Hybrid QR Adapter (Default OFF; macOS opt-in only) ──
  // Isolated single adapter point: if official unpatched Electron is used (including
  // after upgrading to v46/v47+), these events simply never fire and zero other
  // authenticators are affected. Delete this block once upstream Electron supports hybrid QR.
  let activeHybridEntry = null;

  function handleHybridQr(_event, details, cancelCallback) {
    let cancelled = false;
    const cancelOnce = () => {
      if (cancelled) return;
      cancelled = true;
      try { cancelCallback?.(); } catch {}
    };

    if (disposed || !hybridQrAdapterEnabled) {
      cancelOnce();
      return;
    }

    const relyingPartyId = String(details?.relyingPartyId || '').trim();
    const qrUri = String(details?.qrUri || '').trim();
    const frame = details?.frame || null;
    // Strict FIDO hybrid URI validation; never log qrUri or forward it to webpage/AI/remote.
    if (!relyingPartyId || !FIDO_QR_URI_RE.test(qrUri) || (frame && !isFrameAlive(frame))) {
      cancelOnce();
      return;
    }

    let qrMatrix;
    try {
      qrMatrix = buildQrMatrix(qrUri);
    } catch {
      cancelOnce();
      return;
    }

    if (activeHybridEntry) {
      activeHybridEntry.cancel('superseded');
    }

    const origin = frameOrigin(frame);
    const winMeta = getWindowForFrame(frame) || null;
    const wc = winMeta?.wc || null;
    const id = randomUUID();

    const promptDetails = {
      kind: 'hybrid-qr',
      title: '使用附近 iPhone 扫码验证',
      subtitle: '此站点请求通过标准 FIDO Hybrid（蓝牙近距 + 手机确认）验证你的身份。',
      relyingPartyId,
      origin,
      operationLabel: '手机通行密钥登录 (WebAuthn get · 仅实验路径)',
      qrMatrix,
      status: 'waiting_scan',
      unavailableOptions: [],
    };

    let cleanupLifecycle = () => {};
    let handle = null;
    const entry = {
      id,
      kind: 'hybrid-qr',
      relyingPartyId,
      origin,
      windowId: winMeta?.windowId || null,
      wc,
      frame,
      at: Date.now(),
      message: `正在等待附近 iPhone 扫码确认 ${relyingPartyId}…`,
      updateStatus(status) {
        try { handle?.updateStatus?.(status); } catch {}
      },
      closeFromEngine(reason = 'completed') {
        if (!pending.has(id)) return;
        pending.delete(id);
        if (activeHybridEntry === entry) activeHybridEntry = null;
        cleanupLifecycle();
        try { handle?.dismiss?.(reason); } catch {}
        publishWaiting();
      },
      cancel(reason = 'cancelled') {
        if (!pending.has(id)) return;
        pending.delete(id);
        if (activeHybridEntry === entry) activeHybridEntry = null;
        cleanupLifecycle();
        try { handle?.dismiss?.(reason); } catch {}
        cancelOnce();
        publishWaiting();
      },
    };

    activeHybridEntry = entry;
    pending.set(id, entry);
    cleanupLifecycle = attachLifecycleCleanup(entry, wc, frame);
    publishWaiting();

    try {
      handle = openPrompt({
        parent: getParent(),
        details: promptDetails,
        ...(electron ? { electron } : {}),
      });
      Promise.resolve(handle.promise)
        .then(() => {
          // Prompt closed or user clicked Cancel: trigger Chromium native cancellation.
          entry.cancel('user_cancelled');
        })
        .catch(() => {
          entry.cancel('prompt_error');
        });
    } catch {
      entry.cancel('prompt_open_failed');
    }
  }

  function handleHybridQrStatus(_event, details) {
    if (!activeHybridEntry) return;
    const rpId = String(details?.relyingPartyId || '').trim();
    if (rpId && rpId !== activeHybridEntry.relyingPartyId) return;
    activeHybridEntry.updateStatus(String(details?.status || 'waiting_scan'));
  }

  function handleHybridQrClosed(_event, details) {
    if (!activeHybridEntry) return;
    const rpId = String(details?.relyingPartyId || '').trim();
    if (rpId && rpId !== activeHybridEntry.relyingPartyId) return;
    activeHybridEntry.closeFromEngine(String(details?.reason || 'closed'));
  }

  if (session && typeof session.on === 'function') {
    session.on('select-webauthn-authenticator', handleSelectAuthenticator);
    session.on('select-webauthn-account', handleSelectAccount);
    if (hybridQrAdapterEnabled) {
      session.on('webauthn-hybrid-qr', handleHybridQr);
      session.on('webauthn-hybrid-qr-status', handleHybridQrStatus);
      session.on('webauthn-hybrid-qr-closed', handleHybridQrClosed);
    }
  }

  const onSystemLock = () => cancelAll('screen_locked');
  if (powerMonitor && typeof powerMonitor.on === 'function') {
    powerMonitor.on('lock-screen', onSystemLock);
    powerMonitor.on('suspend', onSystemLock);
  }

  function getStatus() {
    return {
      ...capabilities,
      configured,
      configuredOptions,
      configureError,
      experimentalHybridQrAdapterEnabled: hybridQrAdapterEnabled,
      pendingCount: pending.size,
      waiting: [...pending.values()][0]
        ? {
            requestId: [...pending.values()][0].id,
            kind: [...pending.values()][0].kind,
            relyingPartyId: [...pending.values()][0].relyingPartyId,
            origin: [...pending.values()][0].origin,
            windowId: [...pending.values()][0].windowId,
            message: [...pending.values()][0].message,
          }
        : null,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAll('disposed');
    if (session && typeof session.removeListener === 'function') {
      session.removeListener('select-webauthn-authenticator', handleSelectAuthenticator);
      session.removeListener('select-webauthn-account', handleSelectAccount);
      if (hybridQrAdapterEnabled) {
        session.removeListener('webauthn-hybrid-qr', handleHybridQr);
        session.removeListener('webauthn-hybrid-qr-status', handleHybridQrStatus);
        session.removeListener('webauthn-hybrid-qr-closed', handleHybridQrClosed);
      }
    }
    if (powerMonitor && typeof powerMonitor.removeListener === 'function') {
      powerMonitor.removeListener('lock-screen', onSystemLock);
      powerMonitor.removeListener('suspend', onSystemLock);
    }
  }

  return {
    configure,
    refreshCapabilities,
    getStatus,
    requestLocalHumanConfirmation,
    cancelForWebContents,
    cancelForWindowId,
    cancelAll,
    handleSelectAuthenticator,
    handleSelectAccount,
    dispose,
  };
}

module.exports = {
  createSystemWebAuthnManager,
  describeAuthenticator,
  formatAccountOption,
};
