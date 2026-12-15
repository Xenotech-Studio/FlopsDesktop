'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createExternalAppSurface } = require('./cobrowserExternalAppSurface');
const { classifyExternalUrl } = require('./cobrowserExternalApps');
const { isModWKeyDownInput } = require('./windowCloseShortcut');

// A dedicated local, sandboxed Flops UI. Not a browser tab: no agent registry,
// relay, screenshot/command endpoint or JS-dialog auto-answer policy can reach it.
function showExternalAppPrompt(host, details, electron = require('electron'), context) {
  const { shell, dialog } = electron;
  const win = createExternalAppSurface(host, context, electron, {
    preload: path.join(__dirname, '../bridge/cobrowserExternalAppPreload.js'),
    partition: `external-app-${randomUUID()}`, sandbox: true, contextIsolation: true,
    nodeIntegration: false, devTools: false, spellcheck: false, navigateOnDragDrop: false });
  let resolveDone, answered = false, closed = false, pending = false;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const finish = () => { if (closed && !pending) resolveDone(); };
  const dismiss = () => { if (!win.isDestroyed()) win.destroy(); };
  const trusted = event => !closed && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.on('before-input-event', (event, input) => {
    if (isModWKeyDownInput(input)) event.preventDefault();
  });
  win.webContents.ipc.handle('external-app:details', async event => { if (!trusted(event)) return null; const appearance = await win.details; return trusted(event) ? { ...details, ...appearance } : null; });
  win.webContents.ipc.handle('external-app:answer', async (event, accept) => {
    if (!trusted(event) || typeof accept !== 'boolean' || answered) return { status: 'ignored' };
    if (!accept) { answered = true; dismiss(); context?.onSettled?.(); return { status: 'cancelled' }; }
    if (details.kind !== 'external' || classifyExternalUrl(details.target).kind !== 'external') return { status: 'blocked' };
    answered = true;
    pending = true;
    // The main-process continuation owns the handoff, not the destroyed renderer.
    // Latch before closing so a late cancel/repeated click cannot change consent.
    dismiss();
    try {
      await shell.openExternal(details.target);
      context?.onSettled?.();
      return { status: 'handed-off' };
    } catch {
      context?.onSettled?.();
      // Never show/log the native error: it can contain a private URL. Failure
      // feedback is independent of the already-closed confirmation window.
      const options = { type: 'error', title: 'Flops · 无法打开 App',
        message: '系统未能打开此链接。',
        detail: '可能未安装对应 App、未注册此协议，或系统拒绝了请求。',
        buttons: ['好'], noLink: true };
      try {
        if (host && !host.isDestroyed()) await dialog.showMessageBox(host, options);
        else await dialog.showMessageBox(options);
      } catch { console.error('[external-app] Unable to display app-open failure feedback.'); }
      return { status: 'failed' };
    } finally { pending = false; finish(); }
  });
  win.once('closed', () => { closed = true; finish(); });
  win.webContents.once('render-process-gone', dismiss);
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
  void win.loadFile(path.join(__dirname, '../bridge/cobrowser-external-app.html')).catch(dismiss);
  return { done, dismiss, isPending: () => pending };
}
module.exports = { showExternalAppPrompt };
