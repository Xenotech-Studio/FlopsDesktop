'use strict';
const path = require('node:path');
const { app, BrowserWindow, WebContentsView, ipcMain, safeStorage, powerMonitor } = require('electron');
const { PasswordVault } = require('./PasswordVault');
const { PasswordService, originOf } = require('./PasswordService');
const { installFocusComposerKeyRelay } = require('../pageNavigationRelay');
const UI_CHANNEL = 'cobrowser:password-manager';

function createPasswordManager({ getParent, partition, onOpenManageTab = null, passkeyManager = null, registerMotionWebContents = null }) {
  const vault = new PasswordVault({ file: path.join(app.getPath('userData'), 'cobrowser-password-vault.json'), safeStorage, requireAuthorization: true,
    authorizationFile: path.join(app.getPath('userData'), 'cobrowser-password-access') });
  // Transient prompt BrowserWindow state (automatic login candidate / locked-vault autofill authorization / standalone open).
  let panel = null, view = null, target = null, candidate = null, timer = null;
  let uiGeneration = 0, promptOnly = false, saveMode = false, pendingFill = null;
  // Embedded CoBrowser management tab WebContentsView state (isolated from browser partition and mainWindow JS realm).
  let tabView = null, tabHost = null, tabTarget = null, tabCandidate = null, tabTimer = null;
  let tabGeneration = 0, tabSaveMode = false, tabVisible = false;

  const service = new PasswordService(ipcMain, { vault, onManage: (wc, entryId) => {
    if (!entryId && typeof onOpenManageTab === 'function') {
      onOpenManageTab(wc);
      return;
    }
    openPanel(wc, false, entryId);
  }, onCandidate: (wc, credential) => {
    if (candidate) return; // Never replace a confirmation being reviewed.
    // Decrypt only after the success heuristic; unchanged credentials never interrupt.
    try {
      if (vault.preferences().includes(credential.origin)) return;
      const existing = vault.list(credential.origin).find(e => e.username === credential.username);
      if (existing && vault.get(existing.entryId).password === credential.password) return;
    } catch { /* Preserve the candidate; the local panel explains authorization before any retry. */ }
    finally { if (!panel && !tabVisible) vault.lock(); }
    candidate = { wcId: wc.id, ...credential, expires: Date.now() + 120000 };
    clearTimeout(timer); timer = setTimeout(() => { candidate = null; if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } }, 120000);
    openPanel(wc, true);
    return true; // Only an accepted prompt starts the short-term suppression window.
  } });
  // Session preload coexists with the existing webpage reference preload (Electron 40).
  const preloadId = partition.registerPreloadScript({ type: 'frame', filePath: path.resolve(__dirname, '../../bridge/cobrowserPasswordPreload.js') });
  function refresh() { if (view && !view.webContents.isDestroyed()) view.webContents.send('passwords:refresh'); }
  function refreshTab() { if (tabView && !tabView.webContents.isDestroyed()) tabView.webContents.send('passwords:refresh'); }
  function hideTabSecrets() { if (tabView && !tabView.webContents.isDestroyed()) tabView.webContents.send('passwords:hide-secrets'); }
  function lockVaultIfIdle() { if (!panel && !tabVisible) vault.lock(); }
  function close() {
    if (panel && !panel.isDestroyed()) panel.close();
    candidate = null; clearTimeout(timer); lockVaultIfIdle();
  }
  function closeTabSurface() {
    tabGeneration++;
    const owned = tabView, host = tabHost;
    tabView = null; tabHost = null; tabTarget = null; tabCandidate = null;
    clearTimeout(tabTimer); tabTimer = null;
    tabSaveMode = false; tabVisible = false;
    if (owned) {
      try { if (host && !host.isDestroyed()) host.contentView.removeChildView(owned); } catch {}
      try { if (!owned.webContents.isDestroyed()) owned.webContents.close(); } catch {}
    }
    lockVaultIfIdle();
  }
  function ensureTabView() {
    if (tabView && !tabView.webContents.isDestroyed()) return tabView;
    const v = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true,
      nodeIntegration: false, preload: path.resolve(__dirname, '../../bridge/cobrowserPasswordUiPreload.js') } });
    tabView = v;
    try { registerMotionWebContents?.(v.webContents); } catch {}
    v.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    v.webContents.on('will-navigate', e => e.preventDefault());
    v.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && (input.meta || input.control) && !input.alt && String(input.key || '').toLowerCase() === 'r') {
        event.preventDefault();
        refreshTab();
      }
    });
    installFocusComposerKeyRelay(v.webContents, () => tabHost?.webContents, { trackManagedView: false });
    v.webContents.on('destroyed', () => {
      if (tabView === v) {
        tabView = null; tabHost = null; tabVisible = false;
        tabCandidate = null; clearTimeout(tabTimer); tabTimer = null; tabSaveMode = false;
        lockVaultIfIdle();
      }
    });
    v.webContents.loadFile(path.resolve(__dirname, '../../bridge/cobrowser-passwords.html'), { query: { surface: 'tab' } })
      .catch(() => { if (tabView === v) closeTabSurface(); });
    return v;
  }
  function syncTabSurface({ host = null, visible = false, bounds = null, targetWc } = {}) {
    if (targetWc !== undefined) {
      const nextTarget = targetWc && !targetWc.isDestroyed() ? targetWc : null;
      if (nextTarget !== tabTarget) {
        tabTarget = nextTarget;
        tabGeneration++;
        if (tabView && !tabView.webContents.isDestroyed()) refreshTab();
      }
    }
    const validBounds = !!bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y) && bounds.width > 0 && bounds.height > 0;
    if (!visible || !host || host.isDestroyed() || !validBounds) {
      const wasVisible = tabVisible;
      tabVisible = false;
      if (tabView) {
        try { tabView.setVisible(false); } catch {}
        hideTabSecrets();
      }
      if (wasVisible) lockVaultIfIdle();
      return false;
    }
    const v = ensureTabView();
    const wasVisible = tabVisible;
    if (tabHost !== host || !host.contentView.children.includes(v)) {
      if (tabHost && tabHost !== host && !tabHost.isDestroyed()) {
        try { tabHost.contentView.removeChildView(v); } catch {}
      }
      try { host.contentView.addChildView(v); } catch {}
      tabHost = host;
    }
    try {
      v.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
      v.setVisible(true);
    } catch {}
    tabVisible = true;
    if (!wasVisible) refreshTab();
    return true;
  }
  function pageOrigin(wc = target) { try { return wc && !wc.isDestroyed() ? originOf(wc.getURL()) : null; } catch { return null; } }
  function stateFor(isTab) {
    if (isTab) {
      if (tabCandidate && Date.now() >= tabCandidate.expires) { tabCandidate = null; tabSaveMode = false; }
      const origin = pageOrigin(tabTarget);
      return { origin, mode: tabSaveMode && tabCandidate ? 'save' : 'manage', entries: tabSaveMode && tabCandidate ? [] : vault.list(), neverSave: vault.preferences(),
        candidate: tabCandidate ? { origin: tabCandidate.origin, username: tabCandidate.username,
          updating: vault.list(tabCandidate.origin).some(e => e.username === tabCandidate.username) } : null };
    }
    if (candidate && Date.now() >= candidate.expires) candidate = null;
    const origin = pageOrigin(target);
    return { origin, mode: saveMode && candidate ? 'save' : 'manage', entries: saveMode && candidate ? [] : vault.list(), neverSave: vault.preferences(),
      candidate: candidate ? { origin: candidate.origin, username: candidate.username,
        updating: vault.list(candidate.origin).some(e => e.username === candidate.username) } : null };
  }
  function layout() {
    if (!panel || panel.isDestroyed()) return;
    panel.setSize(saveMode && candidate ? 470 : 520, saveMode && candidate ? 480 : 650);
    panel.setTitle(saveMode && candidate ? '保存网站密码' : '本机浏览器密码');
  }
  function openPanel(wc, prompt = false, entryId = null) {
    uiGeneration++;
    pendingFill = entryId ? { entryId, wcId: wc.id, epoch: service.page(wc).epoch } : null;
    if (!prompt) { candidate = null; clearTimeout(timer); }
    target = wc; saveMode = prompt; promptOnly = prompt;

    if (panel && !panel.isDestroyed()) { layout(); panel.show(); panel.focus(); refresh(); return; }
    panel = new BrowserWindow({ parent: getParent() || undefined, width: 520, height: 650,
      title: '本机浏览器密码', show: false, autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true,
      nodeIntegration: false, preload: path.resolve(__dirname, '../../bridge/cobrowserPasswordUiPreload.js') } });
    try { registerMotionWebContents?.(panel.webContents); } catch {}
    try { registerMotionWebContents?.(view.webContents); } catch {}
    panel.contentView.addChildView(view);
    const resize = () => { const [width, height] = panel.getContentSize(); view.setBounds({ x: 0, y: 0, width, height }); };
    resize(); panel.on('resize', resize); layout();
    const ownedView = view;
    panel.on('closed', () => {
      uiGeneration++;
      if (!ownedView.webContents.isDestroyed()) ownedView.webContents.close();
      panel = null; view = null; candidate = null; clearTimeout(timer); lockVaultIfIdle();
    });
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.webContents.on('will-navigate', e => e.preventDefault());
    view.webContents.loadFile(path.resolve(__dirname, '../../bridge/cobrowser-passwords.html'))
      .then(() => { if (panel && !panel.isDestroyed()) panel.show(); }).catch(close);
  }
  const handler = async (event, request) => {
    const isPanel = !!view && event.sender === view.webContents && event.senderFrame === view.webContents.mainFrame;
    const isTab = !!tabView && event.sender === tabView.webContents && event.senderFrame === tabView.webContents.mainFrame;
    if (!isPanel && !isTab) return { ok: false, error: 'forbidden' };
    try {
      const generation = isTab ? tabGeneration : uiGeneration;
      const assertActive = () => {
        if (isTab) { if (generation !== tabGeneration || !tabView || tabView.webContents.isDestroyed()) throw new Error("document_changed"); }
        else { if (generation !== uiGeneration || !view || view.webContents.isDestroyed()) throw new Error("document_changed"); }
      };
      const activeTarget = () => (isTab ? tabTarget : target);
      const { action, entryId, subAction, payload } = request || {};
      if (action === 'passkeys') {
        if (!passkeyManager) return { ok: false, error: 'passkeys_unavailable', platform: process.platform };
        try {
          return await passkeyManager.handleUiAction(String(subAction || 'state'), payload || {});
        } catch (err) {
          const allowed = new Set([
            'account_required',
            'auth_required',
            'secure_storage_unavailable',
            'passkey_store_corrupt',
            'vault_key_not_provisioned',
            'invalid_device_id',
            'target_device_not_pending',
            'local_verification_cancelled',
            'credential_not_found',
            'confirm_reset_required',
            'device_not_trusted',
            'device_not_registered',
            'device_key_mismatch',
            'revoked_key_cannot_reenroll',
            'pairing_expired',
            'epoch_mismatch',
            'revision_conflict',
            'sync_conflict_retries_exhausted',
            'unknown_passkey_action',
          ]);
          return {
            ok: false,
            error: allowed.has(err?.message) ? err.message : 'passkey_operation_failed',
            platform: process.platform,
          };
        }
      }
      if (action === 'authorize') {
        vault.authorize();
        if (!isTab && pendingFill) {
          const selection = pendingFill; pendingFill = null;
          if (!target || target.isDestroyed() || target.id !== selection.wcId || service.page(target).epoch !== selection.epoch) throw new Error('document_changed');
          await service.fillAccount(target, selection.entryId, assertActive);
        }
        return { ok: true, ...stateFor(isTab) };
      }
      if (action === 'state') return { ok: true, ...stateFor(isTab) };
      if (action === 'capture') {
        const wc = activeTarget();
        if (!pageOrigin(wc)) throw new Error('https_page_required');
        const origin = pageOrigin(wc);
        const epoch = service.page(wc).epoch;
        const c = await service.request(wc, 'capture'); assertActive();
        if (epoch !== service.page(wc).epoch || origin !== pageOrigin(wc)) throw new Error('document_changed');
        if (isTab) {
          tabSaveMode = true;
          tabCandidate = { ...c, origin, wcId: wc.id, expires: Date.now() + 120000 };
          clearTimeout(tabTimer); tabTimer = setTimeout(() => { tabCandidate = null; tabSaveMode = false; refreshTab(); }, 120000);
        } else {
          saveMode = true; promptOnly = false;
          candidate = { ...c, origin, wcId: wc.id, expires: Date.now() + 120000 };
          clearTimeout(timer); timer = setTimeout(() => { candidate = null; if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } }, 120000);
          layout();
        }
      } else if (action === 'reveal-candidate') {
        const cur = isTab ? tabCandidate : candidate;
        if (!cur || Date.now() >= cur.expires) throw new Error('candidate_expired');
        return { ok: true, password: cur.password };
      } else if (['save', 'dismiss', 'never'].includes(action)) {
        const cur = isTab ? tabCandidate : candidate;
        if (!cur || Date.now() >= cur.expires) throw new Error('candidate_expired');
        if (action === 'save') vault.save(cur);
        if (action === 'never') vault.neverSave(cur.origin);
        if (isTab) {
          tabCandidate = null; clearTimeout(tabTimer); tabTimer = null; tabSaveMode = false;
          if (action === 'save' || action === 'never') refresh();
        } else {
          candidate = null; clearTimeout(timer); saveMode = false;
          if (action === 'save' || action === 'never') refreshTab();
          if (promptOnly) { close(); return { ok: true, closed: true }; }
          layout();
        }
      } else if (action === 'allow-save') {
        const origin = String(entryId); vault.neverSave(origin, false);
        for (const p of service.pages.values()) p.login.forgetPrompt(origin);
        if (isTab) refresh(); else refreshTab();
      }
      else if (action === 'fill') {
        const wc = activeTarget();
        if (!wc || wc.isDestroyed()) throw new Error('page_closed');
        await service.fillAccount(wc, String(entryId), assertActive);
      } else if (action === 'delete') {
        const { origin, username } = vault.get(String(entryId));
        vault.delete(String(entryId));
        // Explicit deletion means the user may want to save this account again immediately.
        // Keep other accounts' dismissals and the independent never-save preference intact.
        for (const p of service.pages.values()) p.login.forgetPrompt(origin, username);
        if (isTab) refresh(); else refreshTab();
      }
      else if (action === 'reveal') return { ok: true, password: vault.get(String(entryId)).password };
      else throw new Error('unknown_action');
      return { ok: true, ...stateFor(isTab) };
    } catch (e) {
      // Never forward exception details containing paths, plaintext or raw IPC payloads.
      const known = new Set(['secure_storage_authorization_required', 'secure_storage_unavailable', 'vault_unavailable_or_corrupt', 'https_page_required',
        'document_changed', 'ambiguous_or_missing_form', 'fill_rejected', 'candidate_expired', 'preload_rejected', 'document_not_ready']);
      return { ok: false, error: known.has(e.message) ? e.message : 'password_operation_failed', platform: process.platform };
    }
  };
  ipcMain.handle(UI_CHANNEL, handler);
  const lock = () => {
    uiGeneration++; tabGeneration++; service.capturePaused = true;
    tabCandidate = null; clearTimeout(tabTimer); tabTimer = null; tabSaveMode = false;
    hideTabSecrets();
    if (panel && !panel.isDestroyed()) panel.close();
    candidate = null; clearTimeout(timer);
    vault.lock();
    for (const p of service.pages.values()) { p.permits.clear(); p.suggestion = null; p.login.reset(); try { p.wc.mainFrame.send('flops-password-probe:v1', { operation: 'unwatch' }); } catch {} }
  };
  const resume = () => { service.capturePaused = false; };
  powerMonitor.on('unlock-screen', resume); powerMonitor.on('resume', resume);
  powerMonitor.on('lock-screen', lock); powerMonitor.on('suspend', lock);
  return {
    bind(wc) { service.bind(wc); wc.once('destroyed', () => {
      if (candidate?.wcId === wc.id) { candidate = null; clearTimeout(timer); if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } }
      if (tabCandidate?.wcId === wc.id) { tabCandidate = null; clearTimeout(tabTimer); tabTimer = null; tabSaveMode = false; refreshTab(); }
      if (tabTarget === wc) { tabTarget = null; tabGeneration++; refreshTab(); }
    }); },
    open: wc => openPanel(wc),
    syncTabSurface,
    closeTabSurface,
    refreshTab,
    getTabView: () => tabView,
    dispose() { lock(); closeTabSurface(); service.dispose(); partition.unregisterPreloadScript(preloadId); ipcMain.removeHandler(UI_CHANNEL);
      powerMonitor.removeListener('unlock-screen', resume); powerMonitor.removeListener('resume', resume);
      powerMonitor.removeListener('lock-screen', lock); powerMonitor.removeListener('suspend', lock); },
  };
}
module.exports = { createPasswordManager };
