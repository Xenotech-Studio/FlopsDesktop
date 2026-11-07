'use strict';
const path = require('node:path');
const { registerScrollDiagnostics } = require('./scrollDiagnostics');

// Only the main application renderer gets the read-only capability. WebContentsView
// overlays and other native windows must not drive a canvas behind their contents.
function registerNativeScroll({ app, ipcMain, getMainWindow, load = require, platform = process.platform, arch = process.arch }) {
  let addon = null, available = false, windowNumber = null;
  let measuring = false;
  const authorized = event => {
    const win = getMainWindow();
    return !!win && !win.isDestroyed() && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame;
  };
  ipcMain.on('native-scroll:available', event => { event.returnValue = available && authorized(event); });
  const setTiming = value => {
    measuring = value;
    addon?.setTimingEnabled?.(value);
  };
  registerScrollDiagnostics({ app, ipcMain, authorized, setTiming });
  function deliver(data) {
    if (data.windowNumber !== windowNumber) return; // queued event from a closed/replaced window
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !win.isVisible()) return;
    // Do not leak/route gestures on embedded browser native views to the shell.
    for (const view of win.contentView.children) {
      if (view === win.webContentsView || view.getVisible?.() === false) continue;
      const b = view.getBounds();
      if (data.clientX >= b.x && data.clientX < b.x+b.width && data.clientY >= b.y && data.clientY < b.y+b.height) return;
    }
    const scale = win.webContents.getZoomFactor();
    win.webContents.send('native-scroll:event', { ...data, clientX:data.clientX/scale, clientY:data.clientY/scale, deltaX:data.deltaX/scale, deltaY:data.deltaY/scale,
      ...(measuring ? { perfSentAt: performance.timeOrigin + performance.now() } : {}) });
  }
  if (platform === 'darwin') {
    try {
      addon = load(path.join(__dirname, '../native/scroll/bin', arch, 'scroll_monitor.node'));
      available = addon.start(deliver) === true;
      if (!available) throw new Error('Native monitor did not start');
      console.log(`[native-scroll] ready: ${arch}, ${app.isPackaged ? 'packaged' : 'development'}`);
    } catch (error) {
      addon?.stop(); addon = null; available = false;
      console.error('[native-scroll] unavailable; legacy wheel zoom:', error.message);
    }
  }
  function attach(win) {
    // Reload/crash discards the Console collector; do not leave native timing on.
    win.webContents.on?.('did-start-navigation', (_event, _url, _inPlace, mainFrame) => {
      if (mainFrame && measuring) setTiming(false);
    });
    win.webContents.on?.('render-process-gone', () => { if (measuring) setTiming(false); });
    if (!available) return;
    windowNumber = addon.setWindow(win.getNativeWindowHandle());
  }
  app.once('will-quit', () => { addon?.stop(); });
  return { attach, get available() { return available; } };
}
module.exports = { registerNativeScroll };
