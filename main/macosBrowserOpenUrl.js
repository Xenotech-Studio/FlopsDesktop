'use strict';

/**
 * macOS normal-mode cold-start & warm-start HTTP(S) `open-url` coordinator.
 *
 * Security & scope invariants:
 * - Active ONLY on macOS (`darwin`) and ONLY outside tray startup mode (`!isTrayStartupMode`).
 * - Strictly accepts valid `http:` / `https:` URLs only; rejects `javascript:`, `file:`, `data:`,
 *   `flops:`, control characters, or malformed input.
 * - NEVER logs the received URL, NEVER turns it into an AI prompt, NEVER attaches it to any
 *   conversation, and NEVER syncs it to server or other devices.
 * - NEVER calls `shell.openExternal` for an OS-delivered URL (zero self-loop risk).
 * - Deduplicates rapid identical re-entry within a short window as an extra loop guard.
 */

const MAX_PENDING_URLS = 20;
const DEDUPE_WINDOW_MS = 500;
const TAKE_PENDING_CHANNEL = 'app:macosBrowserOpenUrl:takePending';
const OPEN_URL_EVENT_CHANNEL = 'app:macos-browser-open-url';

function sanitizeExternalHttpUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 8192 || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (!parsed.hostname) return '';
    return parsed.href;
  } catch {
    return '';
  }
}

function isTrustedMainFrame(event, win) {
  return Boolean(
    win &&
      !win.isDestroyed() &&
      !win.webContents.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame === win.webContents.mainFrame,
  );
}

function createMacosBrowserOpenUrlController({
  platform = process.platform,
  isTrayStartupMode = false,
  isAppReady = () => false,
  getMainWindow = () => null,
  ensureMainWindowVisible = () => {},
  now = () => Date.now(),
} = {}) {
  const enabled = platform === 'darwin' && !isTrayStartupMode;
  const pending = [];
  let rendererReady = false;
  let lastUrl = '';
  let lastAcceptedAt = 0;

  function pushUnique(url) {
    const t = now();
    if (url === lastUrl && t - lastAcceptedAt < DEDUPE_WINDOW_MS) {
      return false;
    }
    lastUrl = url;
    lastAcceptedAt = t;
    if (pending.length >= MAX_PENDING_URLS) pending.shift();
    pending.push(url);
    return true;
  }

  function flushToRenderer() {
    if (!enabled || !rendererReady || pending.length === 0) return 0;
    const win = getMainWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) {
      rendererReady = false;
      return 0;
    }
    let delivered = 0;
    while (pending.length > 0) {
      const url = pending.shift();
      try {
        win.webContents.send(OPEN_URL_EVENT_CHANNEL, { url, source: 'macos-open-url' });
        delivered += 1;
      } catch {
        pending.unshift(url);
        rendererReady = false;
        break;
      }
    }
    return delivered;
  }

  function handleIncomingUrl(rawUrl) {
    if (!enabled) return false;
    const url = sanitizeExternalHttpUrl(rawUrl);
    if (!url) return false;
    const accepted = pushUnique(url);
    if (!accepted) {
      if (isAppReady()) {
        try { ensureMainWindowVisible(); } catch {}
      }
      return true;
    }
    if (isAppReady()) {
      try { ensureMainWindowVisible(); } catch {}
      flushToRenderer();
    }
    return true;
  }

  function handleAppOpenUrl(event, rawUrl, { quitTray = null } = {}) {
    if (isTrayStartupMode) {
      event?.preventDefault?.();
      quitTray?.();
      return { handled: true, mode: 'tray-quit' };
    }
    if (platform !== 'darwin') {
      return { handled: false, mode: 'non-mac' };
    }
    const url = sanitizeExternalHttpUrl(rawUrl);
    if (!url) {
      return { handled: false, mode: 'ignored-scheme' };
    }
    event?.preventDefault?.();
    handleIncomingUrl(url);
    return { handled: true, mode: 'cobrowser-local', url };
  }

  function onMainWindowClosed() {
    rendererReady = false;
  }

  function registerIpcHandlers(ipcMain) {
    if (!ipcMain || typeof ipcMain.handle !== 'function') return;
    ipcMain.handle(TAKE_PENDING_CHANNEL, (event) => {
      if (!enabled) return { ok: true, urls: [] };
      const win = getMainWindow();
      if (!isTrustedMainFrame(event, win)) return { ok: false, urls: [] };
      rendererReady = true;
      const urls = pending.splice(0, pending.length);
      return { ok: true, urls };
    });
  }

  function pendingCount() {
    return pending.length;
  }

  function isRendererReady() {
    return rendererReady;
  }

  return {
    enabled,
    sanitizeExternalHttpUrl,
    handleIncomingUrl,
    handleAppOpenUrl,
    onMainWindowClosed,
    registerIpcHandlers,
    pendingCount,
    isRendererReady,
  };
}

function shouldRedirectOpenExternalToLocalBrowser({ platform = process.platform, app = null, url = '' } = {}) {
  if (platform !== 'darwin' || !app || typeof app.isDefaultProtocolClient !== 'function') return false;
  const safe = sanitizeExternalHttpUrl(url);
  if (!safe) return false;
  try {
    const scheme = new URL(safe).protocol.replace(/:$/, '');
    return Boolean(app.isDefaultProtocolClient(scheme));
  } catch {
    return false;
  }
}

module.exports = {
  TAKE_PENDING_CHANNEL,
  OPEN_URL_EVENT_CHANNEL,
  sanitizeExternalHttpUrl,
  createMacosBrowserOpenUrlController,
  shouldRedirectOpenExternalToLocalBrowser,
};
