'use strict';

function isModWKeyDownInput(input, platform = process.platform) {
  if (!input || input.type !== 'keyDown') return false;
  if (input.isAutoRepeat || input.isComposing || input.key === 'Process') return false;
  if (input.alt || input.shift) return false;
  const mac = platform === 'darwin';
  if (mac ? (!input.meta || input.control) : (!input.control || input.meta)) return false;
  return input.code === 'KeyW' || String(input.key || '').toLowerCase() === 'w';
}

function findOwningBrowserWindow(wc, BrowserWindow) {
  if (!wc || !BrowserWindow) return null;
  try {
    const direct = BrowserWindow.fromWebContents?.(wc);
    if (direct && !direct.isDestroyed?.()) return direct;
  } catch {}
  try {
    for (const win of BrowserWindow.getAllWindows?.() || []) {
      if (!win || win.isDestroyed?.()) continue;
      if (win.webContents === wc) return win;
      const children = win.contentView?.children || [];
      if (children.some((child) => child?.webContents === wc)) return win;
    }
  } catch {}
  return null;
}

function isNetworkUnavailableUrl(url) {
  return /(?:^|\/)network-unavailable\.html(?:[?#]|$)/i.test(String(url || ''));
}

/**
 * Window -> Close uses `{ role: "close", accelerator: null }` so Cmd+W / Ctrl+W
 * reaches the main renderer's shortcut dispatcher for chat tabs. Secondary
 * BrowserWindows (Password Manager, Undocked/Detached DevTools, CoBrowser
 * non-borrowed HTML Fullscreen) and mainWindow's static offline fallback page
 * preserve native Mod+W window-close behavior here.
 */
function installWindowCloseShortcut({
  app,
  BrowserWindow,
  getMainWindow,
  isIgnoredWindow = () => false,
  onSecondaryWindowModW = null,
  platform = process.platform,
}) {
  if (!app?.on) return () => {};
  const attach = (wc) => {
    if (!wc?.on) return;
    const onInput = (event, input) => {
      if (!isModWKeyDownInput(input, platform)) return;
      if (wc.isDestroyed?.()) return;
      const mainWin = getMainWindow?.();
      const ownerWin = findOwningBrowserWindow(wc, BrowserWindow);
      if (ownerWin && isIgnoredWindow(ownerWin)) return;
      if (ownerWin && ownerWin !== mainWin) {
        event.preventDefault();
        try {
          if (typeof onSecondaryWindowModW === 'function' && onSecondaryWindowModW(ownerWin, wc) === true) {
            return;
          }
          ownerWin.close();
        } catch {}
        return;
      }
      if (!ownerWin && wc.getType?.() === 'devtools') {
        event.preventDefault();
        try {
          if (typeof wc.hostWebContents?.closeDevTools === 'function') {
            wc.hostWebContents.closeDevTools();
          } else {
            wc.close?.();
          }
        } catch {}
        return;
      }
      if (ownerWin && ownerWin === mainWin && wc === mainWin.webContents) {
        let url = '';
        try { url = wc.getURL?.() || ''; } catch {}
        if (isNetworkUnavailableUrl(url)) {
          event.preventDefault();
          try { mainWin.close(); } catch {}
        }
      }
    };
    wc.on('before-input-event', onInput);
    wc.once?.('destroyed', () => {
      wc.removeListener?.('before-input-event', onInput);
    });
  };
  const onCreated = (_event, wc) => attach(wc);
  app.on('web-contents-created', onCreated);
  return () => {
    app.removeListener?.('web-contents-created', onCreated);
  };
}

module.exports = {
  isModWKeyDownInput,
  findOwningBrowserWindow,
  isNetworkUnavailableUrl,
  installWindowCloseShortcut,
};
