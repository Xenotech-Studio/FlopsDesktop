'use strict';
const path = require('node:path');

// Main-process, application-local macOS key monitor for workspace prefix
// shortcuts (Command + physical key left of 1, plus held-prefix digits 1-9)
// and focus-scoped Command+Escape (claiming Symbolic HotKey #260 / Game Overlay
// strictly while the main window is active & key). Works without Accessibility
// access, without mutating system shortcut settings, and without affecting any
// other application.
function registerNativeWorkspaceKeys({
  app,
  getMainWindow,
  load = require,
  platform = process.platform,
  arch = process.arch,
}) {
  let addon = null;
  let available = false;
  let windowNumber = null;
  let detachCurrentWindow = null;

  function deliver(data) {
    if (!data || data.windowNumber !== windowNumber) return;
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed() || !win.isVisible()) return;
    win.webContents.send('browser:navigation-key', {
      type: data.type === 'keyup' ? 'keyup' : 'keydown',
      key: String(data.key || ''),
      code: String(data.code || ''),
      repeat: !!data.repeat,
      metaKey: !!data.metaKey,
      altKey: !!data.altKey,
      ctrlKey: !!data.ctrlKey,
      shiftKey: !!data.shiftKey,
    });
  }

  if (platform === 'darwin') {
    try {
      addon = load(path.join(__dirname, '../native/mac-workspace-keys/bin', arch, 'workspace_key_monitor.node'));
      available = addon.start(deliver) === true;
      if (!available) throw new Error('Native workspace key monitor did not start');
      console.log(`[native-workspace-keys] ready: ${arch}, ${app.isPackaged ? 'packaged' : 'development'}`);
    } catch (error) {
      addon?.stop?.();
      addon = null;
      available = false;
      console.error('[native-workspace-keys] unavailable; falling back to before-input-event:', error.message);
    }
  }

  function attach(win) {
    detachCurrentWindow?.();
    detachCurrentWindow = null;
    if (!available || !win || win.isDestroyed?.()) return;
    windowNumber = addon.setWindow(win.getNativeWindowHandle());
    const onFocusOrShow = () => { addon?.syncHotKeys?.(); };
    const onBlurOrHide = () => {
      addon?.resetPrefix?.();
      addon?.syncHotKeys?.();
    };
    const onClosed = () => {
      windowNumber = null;
      addon?.resetPrefix?.();
      addon?.syncHotKeys?.();
      detachCurrentWindow?.();
      detachCurrentWindow = null;
    };
    win.on?.('focus', onFocusOrShow);
    win.on?.('show', onFocusOrShow);
    win.on?.('blur', onBlurOrHide);
    win.on?.('hide', onBlurOrHide);
    win.once?.('closed', onClosed);
    detachCurrentWindow = () => {
      win.removeListener?.('focus', onFocusOrShow);
      win.removeListener?.('show', onFocusOrShow);
      win.removeListener?.('blur', onBlurOrHide);
      win.removeListener?.('hide', onBlurOrHide);
      win.removeListener?.('closed', onClosed);
    };
  }

  function stop() {
    detachCurrentWindow?.();
    detachCurrentWindow = null;
    windowNumber = null;
    addon?.stop?.();
  }

  app.once('will-quit', stop);
  return { attach, stop, get available() { return available; } };
}

module.exports = { registerNativeWorkspaceKeys };
