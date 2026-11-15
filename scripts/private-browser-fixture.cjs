'use strict';
const { EventEmitter } = require('node:events');
const { createEmbeddedPrivateBrowser } = require('../main/cobrowserPrivateEmbedded');
function fixture({ enhanced = false, applyProxy = async () => {}, externalAppRequests } = {}) {
  const handlers = new Map(), pages = [], sessions = [], messages = []; let id = 0;
  class WC extends EventEmitter {
    constructor() { super(); this.id = ++id; this.mainFrame = {}; this.ipc = new EventEmitter(); this.on('-run-dialog', function builtin() { /* disableDialogs showMessageBox */ }); this.navigationHistory = { canGoBack: () => false, canGoForward: () => false }; }
    isDestroyed() { return !!this.dead; } getURL() { return this.url || ''; } getTitle() { return 'PRIVATE-SENTINEL-TITLE'; }
    async loadURL(url) { this.emit('did-start-navigation', { isMainFrame: true, url }); this.url = url;
      this.emit('did-navigate', {}, url); this.emit('did-finish-load'); this.emit('did-stop-loading'); }
    stop() { this.emit('did-stop-loading'); }
    reload() { return this.loadURL(this.url); }
    setWindowOpenHandler(fn) { this.popup = fn; }
    close() { if (!this.dead) { this.dead = true; this.emit('destroyed'); } }
    send(channel, value) { messages.push({ channel, value }); }
  }
  class View {
    constructor(options) { this.options = options; this.webContents = options.webContents || new WC(); this.visible = false; pages.push(this); }
    setVisible(v) { this.visible = v; } setBounds(b) { this.bounds = b; }
  }
  const host = new EventEmitter(); host.webContents = new WC(); host.isDestroyed = () => !!host.dead;
  host.contentView = { children: [], addChildView(v) { this.children.push(v); }, removeChildView(v) { this.children = this.children.filter(x => x !== v); } };
  const electron = { WebContentsView: View, ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    dialog: { showMessageBox: async () => ({ response: 1 }) }, session: { fromPartition(partition, options) {
      const s = { partition, options, cleared: [], registerPreloadScript() {} }; sessions.push(s);
      s.webRequest = { onBeforeRequest: fn => { s.beforeRequest = fn; } };
      for (const key of ['clearStorageData','clearCache','clearAuthCache','closeAllConnections']) s[key] = async () => { s.cleared.push(key); };
      for (const key of ['setPermissionCheckHandler','setPermissionRequestHandler','setDevicePermissionHandler','setDisplayMediaRequestHandler']) s[key] = fn => { s[key + 'Fn'] = fn; };
      s.on = (key, fn) => { s[key] = fn; }; return s;
    } } };
  const controller = createEmbeddedPrivateBrowser({ electron, getHost: () => host, enhanced: () => enhanced, applyProxy, externalAppRequests, presentationChanged() {}, dialogRuntimeVersion: '45.0.0' });
  const invoke = (payload, sender = host.webContents, frame = sender.mainFrame) => handlers.get('cobrowserPrivate:embedded')({ sender, senderFrame: frame }, payload);
  const call = (action, extra = {}) => invoke({ conversationId: 'a', owner: 'owner-a', action, ...extra });
  const state = (cid = 'a') => messages.filter(m => m.value.conversationId === cid).at(-1)?.value;
  const layout = (sequence, extra = {}) => call('layout', { sequence, visible: true, pageVisible: true, bounds: { x: 1, y: 2, width: 800, height: 600 }, ...extra });
  return { controller, host, pages, sessions, messages, invoke, call, state, layout };
}
module.exports = { fixture };
