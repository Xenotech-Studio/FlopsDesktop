'use strict';
const path = require('node:path');
const { app, BrowserWindow, WebContentsView, ipcMain, safeStorage, powerMonitor } = require('electron');
const { PasswordVault } = require('./PasswordVault');
const { PasswordService, originOf } = require('./PasswordService');
const UI_CHANNEL = 'cobrowser:password-manager';

function createPasswordManager({ getParent, partition }) {
  const vault = new PasswordVault({ file: path.join(app.getPath('userData'), 'cobrowser-password-vault.json'), safeStorage, requireAuthorization: true,
    authorizationFile: path.join(app.getPath('userData'), 'cobrowser-password-access') });
  let panel = null, view = null, target = null, candidate = null, timer = null;
  let uiGeneration = 0, promptOnly = false, saveMode = false, pendingFill = null;
  const service = new PasswordService(ipcMain, { vault, onManage: (wc, entryId) => openPanel(wc, false, entryId), onCandidate: (wc, credential) => {
    if (candidate) return; // Never replace a confirmation being reviewed.
    // Decrypt only after the success heuristic; unchanged credentials never interrupt.
    try {
      if (vault.preferences().includes(credential.origin)) return;
      const existing = vault.list(credential.origin).find(e => e.username === credential.username);
      if (existing && vault.get(existing.entryId).password === credential.password) return;
    } catch { /* Preserve the candidate; the local panel explains authorization before any retry. */ }
    finally { if (!panel) vault.lock(); }
    candidate = { wcId: wc.id, ...credential, expires: Date.now() + 120000 };
    clearTimeout(timer); timer = setTimeout(() => { candidate = null; if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } }, 120000);
    openPanel(wc, true);
    return true; // Only an accepted prompt starts the short-term suppression window.
  } });
  // Session preload coexists with the existing webpage reference preload (Electron 40).
  const preloadId = partition.registerPreloadScript({ type: 'frame', filePath: path.resolve(__dirname, '../../bridge/cobrowserPasswordPreload.js') });
  function refresh() { if (view && !view.webContents.isDestroyed()) view.webContents.send('passwords:refresh'); }
  function close() {
    if (panel && !panel.isDestroyed()) panel.close();
    candidate = null; clearTimeout(timer); vault.lock();
  }
  function pageOrigin() { try { return target && !target.isDestroyed() ? originOf(target.getURL()) : null; } catch { return null; } }
  function state() {
    if (candidate && Date.now() >= candidate.expires) candidate = null;
    const origin = pageOrigin();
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
    panel.contentView.addChildView(view);
    const resize = () => { const [width, height] = panel.getContentSize(); view.setBounds({ x: 0, y: 0, width, height }); };
    resize(); panel.on('resize', resize); layout();
    const ownedView = view;
    panel.on('closed', () => {
      uiGeneration++;
      if (!ownedView.webContents.isDestroyed()) ownedView.webContents.close();
      panel = null; view = null; candidate = null; clearTimeout(timer); vault.lock();
    });
    view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    view.webContents.on('will-navigate', e => e.preventDefault());
    view.webContents.loadFile(path.resolve(__dirname, '../../bridge/cobrowser-passwords.html'))
      .then(() => { if (panel && !panel.isDestroyed()) panel.show(); }).catch(close);
  }
  const handler = async (event, request) => {
    if (!view || event.sender !== view.webContents || event.senderFrame !== view.webContents.mainFrame) return { ok: false, error: 'forbidden' };
    try {
      const generation = uiGeneration;
      const assertActive = () => { if (generation !== uiGeneration || !view || view.webContents.isDestroyed()) throw new Error("document_changed"); };
      const { action, entryId } = request || {};
      if (action === 'authorize') {
        vault.authorize();
        if (pendingFill) {
          const selection = pendingFill; pendingFill = null;
          if (!target || target.isDestroyed() || target.id !== selection.wcId || service.page(target).epoch !== selection.epoch) throw new Error('document_changed');
          await service.fillAccount(target, selection.entryId, assertActive);
        }
        return { ok: true, ...state() };
      }
      if (action === 'state') return { ok: true, ...state() };
      if (action === 'capture') {
        if (!pageOrigin()) throw new Error('https_page_required');
        const origin = pageOrigin();
        const epoch = service.page(target).epoch;
        const c = await service.request(target, 'capture'); assertActive();
        if (epoch !== service.page(target).epoch || origin !== pageOrigin()) throw new Error('document_changed');
        saveMode = true; promptOnly = false;
        candidate = { ...c, origin, wcId: target.id, expires: Date.now() + 120000 };
        clearTimeout(timer); timer = setTimeout(() => { candidate = null; if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } }, 120000);
        layout();
      } else if (action === 'reveal-candidate') {
        if (!candidate || Date.now() >= candidate.expires) throw new Error('candidate_expired');
        return { ok: true, password: candidate.password };
      } else if (['save', 'dismiss', 'never'].includes(action)) {
        if (!candidate || Date.now() >= candidate.expires) throw new Error('candidate_expired');
        if (action === 'save') vault.save(candidate);
        if (action === 'never') vault.neverSave(candidate.origin);
        candidate = null; clearTimeout(timer); saveMode = false;
        if (promptOnly) { close(); return { ok: true, closed: true }; }
        layout();
      } else if (action === 'allow-save') {
        const origin = String(entryId); vault.neverSave(origin, false);
        for (const p of service.pages.values()) p.login.forgetPrompt(origin);
      }
      else if (action === 'fill') {
        if (!target || target.isDestroyed()) throw new Error('page_closed');
        await service.fillAccount(target, String(entryId), assertActive);
      } else if (action === 'delete') {
        const { origin, username } = vault.get(String(entryId));
        vault.delete(String(entryId));
        // Explicit deletion means the user may want to save this account again immediately.
        // Keep other accounts' dismissals and the independent never-save preference intact.
        for (const p of service.pages.values()) p.login.forgetPrompt(origin, username);
      }
      else if (action === 'reveal') return { ok: true, password: vault.get(String(entryId)).password };
      else throw new Error('unknown_action');
      return { ok: true, ...state() };
    } catch (e) {
      // Never forward exception details containing paths, plaintext or raw IPC payloads.
      const known = new Set(['secure_storage_authorization_required', 'secure_storage_unavailable', 'vault_unavailable_or_corrupt', 'https_page_required',
        'document_changed', 'ambiguous_or_missing_form', 'fill_rejected', 'candidate_expired', 'preload_rejected', 'document_not_ready']);
      return { ok: false, error: known.has(e.message) ? e.message : 'password_operation_failed', platform: process.platform };
    }
  };
  ipcMain.handle(UI_CHANNEL, handler);
  const lock = () => {
    uiGeneration++; service.capturePaused = true; close();
    for (const p of service.pages.values()) { p.permits.clear(); p.suggestion = null; p.login.reset(); try { p.wc.mainFrame.send('flops-password-probe:v1', { operation: 'unwatch' }); } catch {} }
  };
  const resume = () => { service.capturePaused = false; };
  powerMonitor.on('unlock-screen', resume); powerMonitor.on('resume', resume);
  powerMonitor.on('lock-screen', lock); powerMonitor.on('suspend', lock);
  return {
    bind(wc) { service.bind(wc); wc.once('destroyed', () => { if (candidate?.wcId === wc.id) { candidate = null; clearTimeout(timer); if (promptOnly) close(); else { saveMode = false; layout(); refresh(); } } }); },
    open: wc => openPanel(wc),
    dispose() { lock(); service.dispose(); partition.unregisterPreloadScript(preloadId); ipcMain.removeHandler(UI_CHANNEL);
      powerMonitor.removeListener('unlock-screen', resume); powerMonitor.removeListener('resume', resume);
      powerMonitor.removeListener('lock-screen', lock); powerMonitor.removeListener('suspend', lock); },
  };
}
module.exports = { createPasswordManager };
