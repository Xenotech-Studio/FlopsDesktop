'use strict';
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { classifyExternalUrl } = require('./cobrowserExternalApps');

// A dedicated local, sandboxed Flops UI. Not a browser tab: no agent registry,
// relay, screenshot/command endpoint or JS-dialog auto-answer policy can reach it.
function showExternalAppPrompt(host, details, electron = require('electron')) {
  const { BrowserWindow, shell, nativeTheme } = electron;
  const win = new BrowserWindow({ parent: host, modal: true, show: false, width: 480, height: 460,
    minWidth: 280, minHeight: 360, resizable: true, frame: false, transparent: true,
    title: 'Flops · 在本机打开 App', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, '../bridge/cobrowserExternalAppPreload.js'),
      partition: `external-app-${randomUUID()}`, sandbox: true, contextIsolation: true,
      nodeIntegration: false, devTools: false, spellcheck: false, navigateOnDragDrop: false } });
  let resolveDone, answered = false, closed = false;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const dismiss = () => { if (!win.isDestroyed()) win.destroy(); };
  const trusted = event => !closed && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.ipc.handle('external-app:details', event => trusted(event) ? { ...details, dark: nativeTheme.shouldUseDarkColors } : null);
  win.webContents.ipc.handle('external-app:answer', async (event, accept) => {
    if (!trusted(event) || typeof accept !== 'boolean' || answered) return { status: 'ignored' };
    if (!accept) { answered = true; dismiss(); return { status: 'cancelled' }; }
    if (details.kind !== 'external' || classifyExternalUrl(details.target).kind !== 'external') return { status: 'blocked' };
    answered = true;
    try {
      await shell.openExternal(details.target);
      return { status: 'handed-off', message: '已交给本机系统处理；无法确认 App 是否实际打开。' };
    } catch {
      // Electron errors can contain the private URL: never log or retain them.
      return { status: 'failed', message: '系统未能打开此链接。可能未安装对应 App、未注册此协议，或系统拒绝了请求。' };
    }
  });
  win.once('closed', () => { closed = true; resolveDone(); });
  win.webContents.once('render-process-gone', dismiss);
  win.once('ready-to-show', () => { if (!win.isDestroyed()) win.show(); });
  void win.loadFile(path.join(__dirname, '../bridge/cobrowser-external-app.html')).catch(dismiss);
  return { done, dismiss };
}
module.exports = { showExternalAppPrompt };
