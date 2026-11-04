'use strict';
const crypto = require('node:crypto');
const path = require('node:path');
const { createPermissionManager } = require('./cobrowserPermissions');

const CHANNEL = 'cobrowserPrivate:command';
function webUrl(value) {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password ? u.href : null; } catch { return null; }
}

/** Product boundary: these pages NEVER enter browserView.windows/convs, server meta,
 * restore records, agent bridges, history, icon transport or the ordinary session.
 * Keep this controller local-only: no lookup/list/page/CDP export for agents.
 * This is NOT an OS sandbox against arbitrary same-user commands. A process-wide
 * remote-debugging endpoint can bypass it; the shell warns, without disabling use.
 */
function createPrivateBrowser({ electron, enhanced, dark, applyProxy }) {
  const { BrowserWindow, WebContentsView, session, ipcMain, dialog } = electron;
  let current = null, opening = null;
  const trusted = (event, s) => !!s && event.sender === s.host.webContents && event.senderFrame === event.sender.mainFrame;
  function publish(s) {
    if (s.closed || s.host.isDestroyed()) return;
    s.host.webContents.send('cobrowserPrivate:state', {
      tabs: [...s.tabs.values()].map(t => ({ id: t.id, title: t.title, url: t.url })), active: s.active,
      enhanced: enhanced(), dark: dark(), permissions: s.permissions.list(), error: s.error || '',
    });
  }
  function layout(s) {
    const [width, height] = s.host.getContentSize();
    for (const t of s.tabs.values()) {
      t.view.setBounds({ x: 0, y: 170, width, height: Math.max(0, height - 170) });
      t.view.setVisible(t.id === s.active && !s.overlay);
    }
  }
  function add(s, url = 'about:blank') {
    if (s.closed) return;
    const view = new WebContentsView({ webPreferences: {
      session: s.session, sandbox: true, contextIsolation: true, nodeIntegration: false,
      // No application preload, password capture/autofill, Web API, or agent bootstrap.
    } });
    const wc = view.webContents;
    const tab = { id: crypto.randomUUID(), view, url: '', title: '新无痕标签', recordHistory: false };
    s.tabs.set(tab.id, tab); s.active = tab.id; s.host.contentView.addChildView(view);
    const update = () => { if (wc.isDestroyed() || s.closed) return; tab.url = wc.getURL(); tab.title = wc.getTitle() || '新无痕标签'; publish(s); };
    wc.on('did-navigate', update); wc.on('did-navigate-in-page', update); wc.on('page-title-updated', update);
    wc.on('did-fail-load', (_e, code, _description, _url, main) => { if (main && code !== -3) { s.error = '页面未能加载，请检查地址或网络。'; publish(s); } });
    wc.on('will-navigate', (e, url) => { if (!webUrl(url)) e.preventDefault(); });
    wc.on('will-redirect', (e, url) => { if (!webUrl(url)) e.preventDefault(); });
    wc.setWindowOpenHandler(({ url }) => { const target = webUrl(url); if (target) add(s, target); return { action: 'deny' }; });
    wc.on('before-input-event', (e, input) => {
      if (input.type === 'keyDown' && (input.key === 'F12' || ((input.control || input.meta) && input.shift && input.key.toLowerCase() === 'i'))) {
        e.preventDefault(); wc.openDevTools({ mode: 'detach' });
      }
    });
    wc.on('will-prevent-unload', e => e.preventDefault());
    wc.on('destroyed', () => {
      s.tabs.delete(tab.id);
      try { s.host.contentView.removeChildView(view); } catch { /* Host may already be gone. */ }
      if (!s.closed) {
        if (s.active === tab.id) s.active = s.tabs.keys().next().value;
        if (!s.tabs.size) void discard(s); else { layout(s); publish(s); }
      }
    });
    layout(s); publish(s);
    void wc.loadURL(url).catch(() => { s.error = '页面未能加载。'; publish(s); });
    return tab;
  }
  async function confirmDiscard(s, all) {
    if (s.confirming || s.closed) return false;
    s.confirming = true;
    try {
      const { response } = await dialog.showMessageBox(s.host, { type: 'question', buttons: ['取消', '关闭'], defaultId: 0, cancelId: 0,
        message: all ? '关闭无痕会话？' : '关闭无痕标签？',
        detail: all ? '将丢弃本会话的 Cookie、网站存储和缓存。普通标签不受影响。' : '此标签将关闭；共享的网站数据在最后一个无痕标签关闭时丢弃。' });
      return response === 1;
    } finally { s.confirming = false; }
  }
  async function discard(s) {
    if (s.closed) return;
    s.closed = true;
    if (current === s) current = null; // Never reuse a retired partition, even if native cleanup fails.
    for (const t of [...s.tabs.values()]) if (!t.view.webContents.isDestroyed()) t.view.webContents.close({ waitForBeforeUnload: false });
    s.tabs.clear();
    if (!s.host.isDestroyed()) s.host.destroy();
    // Session has no destroy API. Close every page, clear its memory storage/network
    // state, then abandon the unique partition. Nothing touches persist:flopsbrowser.
    await Promise.allSettled([s.session.clearStorageData(), s.session.clearCache(), s.session.clearAuthCache(), s.session.closeAllConnections()]);
  }
  async function open() {
    if (current && !current.closed) { add(current); current.host.show(); current.host.focus(); return; }
    if (opening) { await opening; if (current) add(current); return; }
    opening = (async () => {
      const partition = `flops-private-${crypto.randomUUID()}`;
      const ses = session.fromPartition(partition, { cache: false });
      // No persistent permission records; even "always" is scoped to this session.
      const s = { session: ses, tabs: new Map(), active: null, closed: false, overlay: false };
      s.permissions = createPermissionManager({ profile: partition, allowedPage: wc => [...s.tabs.values()].some(t => t.view.webContents === wc),
        notify: () => { if (s.host) publish(s); } });
      ses.setPermissionCheckHandler((...args) => { try { return s.permissions.check(...args); } catch { return false; } });
      ses.setPermissionRequestHandler((wc, permission, callback, details) => {
        let answered = false;
        const reply = allowed => { if (!answered) { answered = true; callback(allowed === true); } };
        try { s.permissions.request(wc, permission, reply, details); } catch { reply(false); }
      });
      ses.setDevicePermissionHandler(() => false);
      ses.setDisplayMediaRequestHandler((_r, callback) => callback({}));
      // Downloads would create durable files/records; this first private session UI
      // deliberately blocks them, and says so rather than silently saving anything.
      ses.on('will-download', e => { e.preventDefault(); s.error = '本版无痕暂不支持下载；未保存文件。'; publish(s); });
      await applyProxy(ses); // fail closed: never silently bypass configured proxy on failure.
      s.host = new BrowserWindow({ width: 1100, height: 800, minWidth: 640, minHeight: 400, show: false, title: '无痕浏览',
        webPreferences: { partition: `flops-private-ui-${crypto.randomUUID()}`, preload: path.join(__dirname, '../bridge/cobrowserPrivatePreload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false } });
      current = s;
      s.host.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      s.host.webContents.on('will-navigate', e => e.preventDefault());
      s.host.on('resize', () => layout(s));
      s.host.on('close', e => { if (!s.closed) { e.preventDefault(); void confirmDiscard(s, true).then(ok => { if (ok) void discard(s); }); } });
      s.host.on('closed', () => { void discard(s); });
      await s.host.loadFile(path.join(__dirname, 'private-browser/index.html'));
      add(s); s.host.show();
    })();
    try { await opening; } catch { if (current) await discard(current); throw Error('无法打开临时浏览会话'); } finally { opening = null; }
  }
  ipcMain.handle(CHANNEL, async (event, payload = {}) => {
    const s = current;
    if (!trusted(event, s) || s.closed) return { ok: false, error: '未找到或不可用' };
    try {
      const t = s.tabs.get(payload.id || s.active), wc = t?.view.webContents;
      switch (payload.action) {
        case 'ready': publish(s); break;
        case 'new': add(s); break;
        case 'overlay': s.overlay = payload.value === true; layout(s); break;
        case 'permission': s.permissions.answer(payload); break;
        case 'activate': if (t) { s.active = t.id; layout(s); publish(s); } break;
        case 'close':
          if (t && await confirmDiscard(s, s.tabs.size === 1) && !s.closed) { if (s.tabs.size === 1) await discard(s); else wc.close(); }
          break;
        case 'navigate': { const url = webUrl(payload.url); if (!wc || !url) return { ok: false, error: '请输入 HTTP(S) 地址' }; s.error = ''; await wc.loadURL(url); break; }
        case 'back': if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack(); break;
        case 'forward': if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward(); break;
        case 'reload': wc?.reload(); break;
        case 'devtools': wc?.openDevTools({ mode: 'detach' }); break;
        default: return { ok: false, error: '未找到或不可用' };
      }
      return { ok: true };
    } catch { return { ok: false, error: '操作不可用' }; }
  });
  // Export only a user entry point, never IDs, views, sessions or a command dispatcher.
  return { open };
}
module.exports = { createPrivateBrowser, webUrl };
