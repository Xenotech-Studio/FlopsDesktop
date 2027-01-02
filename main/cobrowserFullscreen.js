'use strict';
const { BrowserWindow, screen } = require('electron');

// HTML fullscreen is presentation, not a change to the shell's macOS Space.
function createFullscreenController({ main, hostForWindow, presented, casting, mount, layout, hideChrome }) {
  const records = new Map();
  let local = null;
  const resolveShell = (win) => {
    const candidate = typeof hostForWindow === 'function' ? hostForWindow(win) : null;
    if (candidate && !candidate.isDestroyed()) return candidate;
    const m = typeof main === 'function' ? main() : null;
    return m && !m.isDestroyed() ? m : null;
  };
  function exit(win, { request = true, relayout = true, restoreFocus = true } = {}) {
    const r = records.get(win);
    if (!r) return;
    records.delete(win);
    if (local === r) local = null;
    clearTimeout(r.shellVisibilityTimer);
    if (r.shell && r.onShellClosed) {
      for (const event of ['closed', 'hide', 'minimize']) r.shell.removeListener(event, r.onShellClosed);
    }
    if (r.onDisplayChanged) {
      screen.removeListener('display-metrics-changed', r.onDisplayChanged);
      screen.removeListener('display-removed', r.onDisplayChanged);
    }
    const focused = r.host && !r.host.isDestroyed() && r.host.isFocused();
    const wc = win.view.webContents;
    if (request && !wc.isDestroyed()) {
      void wc.executeJavaScript('if(document.fullscreenElement) document.exitFullscreen().catch(()=>{})').catch(() => {});
    }
    if (r.host && !r.borrowed && !r.host.isDestroyed()) {
      // Never destroy a host with a live page still attached to it.
      if (r.host.contentView.children.includes(win.view)) r.host.contentView.removeChildView(win.view);
      r.host.destroy();
    }
    if (relayout) layout();
    if (restoreFocus && relayout && focused && presented(win) && r.shell && !r.shell.isDestroyed()) {
      r.shell.focus(); if (!wc.isDestroyed()) wc.focus();
    }
  }
  function enter(win) {
    if (records.has(win)) return;
    if (casting(win) && !presented(win)) {
      // Keep the existing off-screen viewport/resolution and rendering lease.
      // Native fullscreen on this host would incorrectly expose it locally.
      records.set(win, { win, host: null });
      return;
    }
    if (!presented(win)) {
      void win.view.webContents.executeJavaScript('document.exitFullscreen().catch(()=>{})').catch(() => {});
      return;
    }
    if (local) exit(local.win, { relayout: false });
    const shell = resolveShell(win);
    if (!shell || shell.isDestroyed()) {
      void win.view.webContents.executeJavaScript('document.exitFullscreen().catch(()=>{})').catch(() => {});
      return;
    }
    const bounds = screen.getDisplayMatching(shell.getBounds()).bounds;
    // Moving a page out of an already-native-fullscreen Space can strand
    // Chromium's fullscreen promise. The shell is already screen-sized: cover
    // its UI in place instead, without changing its native fullscreen state.
    const borrowed = shell.isFullScreen();
    const host = borrowed ? shell : new BrowserWindow({ ...bounds, show: false, frame: false, fullscreenable: false,
      resizable: false, movable: false, minimizable: false, maximizable: false,
      skipTaskbar: true, roundedCorners: false, enableLargerThanScreen: true,
      backgroundColor: '#000000', webPreferences: { sandbox: true, contextIsolation: true } });
    const r = { win, host, shell, borrowed };
    records.set(win, r); local = r;
    r.onShellClosed = () => {
      if (shell.isDestroyed()) { exit(win, { restoreFocus: false }); return; }
      clearTimeout(r.shellVisibilityTimer);
      // macOS can transiently report hide/show while assigning window Spaces.
      r.shellVisibilityTimer = setTimeout(() => {
        if (records.get(win) === r && (!shell.isVisible() || shell.isMinimized())) exit(win, { restoreFocus: false });
      }, 100);
    };
    for (const event of ['closed', 'hide', 'minimize']) shell.on(event, r.onShellClosed);
    r.onDisplayChanged = () => layout();
    screen.on('display-metrics-changed', r.onDisplayChanged);
    screen.on('display-removed', r.onDisplayChanged);
    if (!borrowed) {
      host.setAlwaysOnTop(true, 'screen-saver');
      // Stay in this Space. Native-fullscreen shells use the in-place branch;
      // setVisibleOnAllWorkspaces would unnecessarily hide/show the whole app.
      host.on('close', event => { event.preventDefault(); exit(win); });
      host.on('closed', () => { if (records.get(win) === r) exit(win); });
      // Cmd+Tab must not leave a topmost cover over another app. Do not exit HTML
      // fullscreen during a focus transition: Chromium may still be entering it.
      host.on('blur', () => { if (!host.isDestroyed()) host.setAlwaysOnTop(false); });
      host.on('focus', () => { if (!host.isDestroyed()) host.setAlwaysOnTop(true, 'screen-saver'); });
    }
    if (typeof main === 'function' && shell === main()) hideChrome();
    if (!mount(win, host, 'html-fullscreen')) { exit(win); return; }
    if (!borrowed) host.setBounds(bounds);
    else host.contentView.addChildView(win.view);
    const content = host.getContentBounds();
    win.view.setBounds({ x: 0, y: 0, width: content.width, height: content.height });
    win.view.setVisible(true);
    win.view.webContents.setBackgroundThrottling(false);
    if (!borrowed) host.show();
    win.view.webContents.focus();
    layout();
  }
  function present(win) {
    const r = records.get(win);
    if (!r) return false;
    if (!r.host) {
      if (!casting(win) || presented(win)) exit(win, { relayout: false });
      return false;
    }
    const expectedShell = resolveShell(win);
    if (
      !presented(win) ||
      r.host.isDestroyed() ||
      !r.shell ||
      r.shell.isDestroyed() ||
      (expectedShell && r.shell !== expectedShell) ||
      (r.borrowed && !r.shell.isFullScreen())
    ) {
      exit(win, { relayout: false }); return false;
    }
    if (typeof main === 'function' && r.shell === main()) hideChrome();
    if (mount(win, r.host, 'html-fullscreen-reconcile')) {
      if (!r.borrowed) r.host.setBounds(screen.getDisplayMatching(r.shell.getBounds()).bounds);
      else if (r.host.contentView.children.at(-1) !== win.view) r.host.contentView.addChildView(win.view);
      const b = r.host.getContentBounds();
      if (typeof win.view.setBorderRadius === 'function') win.view.setBorderRadius(0);
      win._radius = 0; // Normal layout restores its own corner radius on exit.
      win.view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
      win.view.setVisible(true); win.view.webContents.setBackgroundThrottling(false);
      win._shown = true;
    }
    return true;
  }
  function track(win) {
    const wc = win.view.webContents;
    wc.on('enter-html-full-screen', () => enter(win));
    wc.on('leave-html-full-screen', () => exit(win, { request: false }));
    wc.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') exit(win);
    });
    wc.on('did-start-navigation', d => { if (d.isMainFrame && !d.isSameDocument) exit(win); });
    wc.on('render-process-gone', () => exit(win, { request: false }));
    wc.once('destroyed', () => exit(win, { request: false }));
  }
  function raise() {
    if (local?.borrowed && !local.host.isDestroyed() && local.host.contentView.children.includes(local.win.view) &&
        local.host.contentView.children.at(-1) !== local.win.view) local.host.contentView.addChildView(local.win.view);
  }
  return { track, present, exit, raise, isHost: host => !!local && !local.borrowed && local.host === host,
    hostFor: win => records.get(win)?.host || null };
}
module.exports = { createFullscreenController };
