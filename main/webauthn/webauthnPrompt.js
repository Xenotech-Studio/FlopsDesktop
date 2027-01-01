'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');

/**
 * Dedicated local sandboxed confirmation / chooser window for WebAuthn & Flops Passkeys.
 *
 * Security boundary:
 * - Isolated ephemeral partition, sandbox=true, contextIsolation=true, nodeIntegration=false.
 * - Never registered in CoBrowser tab registry, never accessible to webpage, AI, or remote relay.
 * - Settles strictly once; auto-cancels on close, render-process-gone, timeout, or external dismiss.
 */
function openWebAuthnPrompt({
  parent = null,
  details,
  electron = require('electron'),
  verifyLocalHuman = null,
  registerMotionWebContents = null,
  timeoutMs = 120000,
} = {}) {
  const { BrowserWindow } = electron;
  const win = new BrowserWindow({
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    modal: false,
    width: 470,
    height: details?.kind === 'hybrid-qr' ? 540 : (details?.unavailableOptions?.length ? 470 : 370),
    resizable: false,
    minimizable: false,
    maximizable: false,
    show: false,
    autoHideMenuBar: true,
    title: details?.title || 'Flops · 通行密钥确认',
    webPreferences: {
      preload: path.join(__dirname, '../../bridge/cobrowserWebauthnPromptPreload.js'),
      partition: `webauthn-prompt-${randomUUID()}`,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      spellcheck: false,
      navigateOnDragDrop: false,
    },
  });
  try { registerMotionWebContents?.(win.webContents); } catch (_) {}

  let settled = false;
  let verifying = false;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
  });

  const timer = setTimeout(() => {
    finish({ accepted: false, reason: 'timeout' });
  }, timeoutMs);
  timer.unref?.();

  function safeClose() {
    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {}
  }

  function finish(result) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    safeClose();
    resolvePromise(result);
  }

  const trusted = (event) =>
    !settled &&
    !win.isDestroyed() &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame;

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-attach-webview', (event) => event.preventDefault());

  win.webContents.ipc.handle('webauthn-prompt:details', (event) => {
    if (!trusted(event)) return null;
    return details;
  });

  win.webContents.ipc.handle('webauthn-prompt:respond', async (event, payload) => {
    if (!trusted(event) || settled || verifying) return { ok: false };
    const accepted = payload?.accepted === true;
    if (!accepted) {
      finish({ accepted: false, reason: 'user_cancelled' });
      return { ok: true };
    }
    if (details?.kind === 'select-authenticator' || details?.kind === 'select-account') {
      const selection = typeof payload?.selection === 'string' ? payload.selection : '';
      const validValues = new Set((details.options || []).map((o) => o.value));
      if (!validValues.has(selection)) {
        return { ok: false, error: '无效的选项，请重新选择。' };
      }
      finish({ accepted: true, selection, reason: 'selected' });
      return { ok: true };
    }
    if (typeof verifyLocalHuman === 'function') {
      verifying = true;
      try {
        const verified = await verifyLocalHuman(details);
        if (settled) return { ok: false };
        if (!verified) {
          verifying = false;
          return { ok: false, error: '本机身份验证未通过或已取消。' };
        }
      } catch {
        verifying = false;
        return { ok: false, error: '本机身份验证失败，请重试或取消。' };
      }
    }
    finish({ accepted: true, verified: true, reason: 'confirmed' });
    return { ok: true };
  });

  win.once('closed', () => finish({ accepted: false, reason: 'window_closed' }));
  win.webContents.once('render-process-gone', () => finish({ accepted: false, reason: 'renderer_gone' }));
  win.once('ready-to-show', () => {
    if (!settled && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });

  void win
    .loadFile(path.join(__dirname, '../../bridge/cobrowser-webauthn-prompt.html'))
    .catch(() => finish({ accepted: false, reason: 'load_failed' }));

  return {
    promise,
    updateStatus(status) {
      if (settled || win.isDestroyed() || win.webContents.isDestroyed()) return;
      try {
        win.webContents.send('webauthn-prompt:status', { status: String(status || '') });
      } catch {}
    },
    dismiss(reason = 'cancelled') {
      finish({ accepted: false, reason });
    },
    isSettled: () => settled,
  };
}

module.exports = { openWebAuthnPrompt };
