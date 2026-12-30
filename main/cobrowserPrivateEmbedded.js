'use strict';
const crypto = require('node:crypto');
const { installDialogs, registerDialogPreload, FLAG: DIALOG_FLAG } = require('./cobrowserDialogs');
const { registerAppRegionPreload, installAppRegionGuard } = require('./cobrowserAppRegion');
const { createPermissionManager } = require('./cobrowserPermissions');
const { webUrl } = require('./cobrowserPrivate');
const { installExternalAppNavigation, handleExternalAppPermission, classifyExternalUrl } = require('./cobrowserExternalApps');
const { createNavigation, navigationOverlay } = require('./cobrowserNavigation');
const { navigationAddress } = require('./cobrowserNavigationProjection');
const { installFocusComposerKeyRelay } = require('./pageNavigationRelay');
const { observeBeforeRequest } = require('./cobrowserWebRequest');
const { createFailureTracker } = require('./cobrowserProxyFailures');

// Local presentation only. NEVER register these views in browserView windows/convs,
// metadata, history, icons, relay, capture or CDP helpers. This is an application
// boundary, NOT an OS sandbox against arbitrary same-user commands / global CDP.
function createEmbeddedPrivateBrowser({ electron, getHost, applyProxy, registerProxy = null, updateProxyRules = null, retireProxy = null, openProxySettings = null, getProxyContext = () => ({ mode: 'direct', ephemeral: true, failClosed: false, applyError: '', blockedByRequestGate: false, sources: [], effectiveAuto: { kind: 'online_active', readonly: false, sources: [] } }), presentationChanged, externalAppRequests, dialogRuntimeVersion = process.versions.electron }) {
  const { WebContentsView, session, ipcMain, dialog } = electron;
  const groups = new Map(), surfaces = new Map(), queues = new Map(), observed = new WeakSet();
  let revision = 0;
  let quitting = false;
  // Do not introduce a late cancellable dialog after the application's existing
  // before-quit handlers have already flushed/closed encrypted stores.
  electron.app?.on('before-quit', event => { quitting = !event.defaultPrevented; });
  const validHost = h => h && !h.isDestroyed();
  const trusted = e => validHost(getHost()) && e.sender === getHost().webContents && e.senderFrame === e.sender.mainFrame;
  function snapshot(cid) {
    const g = groups.get(cid);
    const proxyCtx = typeof getProxyContext === 'function' ? getProxyContext(g?.session || null) : { mode: 'direct', ephemeral: true, failClosed: false, applyError: '', blockedByRequestGate: false, sources: [], effectiveAuto: { kind: 'online_active', readonly: false, sources: [] } };
    return { conversationId: cid, revision, selected: !!g?.selected, error: g?.error || '',
      active: g?.active || null, proxyFailuresOpen: !!g?.proxyFailuresOpen,
      proxyFailuresOpenRevision: g?.proxyFailuresOpenRevision || 0,
      proxy: { ...proxyCtx, ephemeral: true },
      tabs: g ? [...g.tabs.values()].map(t => ({ id: t.id, title: t.title,
        url: navigationAddress(t.navigation?.snapshot(), t.url),
        navigation: t.navigation?.snapshot() || null, pendingDialog: t.dialogs?.pending || null,
        failures: g.failures ? g.failures.list(t.id) : [],
        canGoBack: t.wc.navigationHistory.canGoBack(), canGoForward: t.wc.navigationHistory.canGoForward() })) : [],
      permissions: g?.permissions.list() || { requests: [], labels: {} } };
  }
  function publish(cid) {
    const host = surfaces.get(cid)?.host;
    if (validHost(host)) host.webContents.send('cobrowserPrivate:state', snapshot(cid));
  }
  function presenting() {
    // One local viewport owner. Visibility comes ONLY from trusted shell leases,
    // never from an ordinary/agent view.setVisible or a conversation's active ID.
    return [...surfaces.values()].reverse().find(s => s.visible && validHost(s.host)) || null;
  }
  function blocksOrdinary() { const s = presenting(); return !!s && !!groups.get(s.cid)?.selected; }
  function reconcile() {
    try {
    // Synchronous hide -> bounds -> show transaction, no asynchronous native show.
    // Every delayed callback re-enters here and reads the latest revision/owner.
    const epoch = revision, surface = presenting();
    for (const g of groups.values()) for (const t of g.tabs.values()) t.view.setVisible(false);
    if (!surface) return;
    const g = groups.get(surface.cid), b = surface.bounds;
    if (!g?.selected || !b || !surface.pageVisible || g.permissions.list().requests.length || g.confirming || g.proxyFailuresOpen) return;
    const t = g.tabs.get(g.active);
    if (!t || t.wc.isDestroyed() || epoch !== revision) return;
    if (t.dialogs?.pending || navigationOverlay(t.navigation?.snapshot())) return;
    // Blank private tabs use the shell's data-free start surface, never the
    // ordinary home document / its bookmark preload or cached native pixels.
    if (!t.url || t.url === 'about:blank') return;
    if (t.host !== surface.host) {
      if (validHost(t.host)) t.host.contentView.removeChildView(t.view);
      surface.host.contentView.addChildView(t.view); t.host = surface.host;
    }
    t.view.setBounds(b);
    if (epoch === revision && g.selected) t.view.setVisible(true);
    } finally { require('./cobrowserExternalAppSurface').syncExternalAppSurface(getHost()); }
  }
  function changed(cid) { revision++; presentationChanged(); reconcile(); if (cid) publish(cid); }
  async function dispose(cid) {
    const g = groups.get(cid);
    if (!g || g.closed) return;
    g.closed = true; groups.delete(cid); changed(cid);
    g.proxyFailuresOpen = false;
    g.tempProxyRules.length = 0;
    // Arm retirement request gate synchronously BEFORE detaching listeners so there
    // is zero unprotected gap and no duplicate onBeforeRequest detach/attach cycle.
    let retirePromise = Promise.resolve();
    if (typeof retireProxy === 'function') {
      try {
        retirePromise = Promise.resolve(retireProxy(g.session));
      } catch (err) {
        retirePromise = Promise.reject(err);
      }
    }
    g.unsubBeforeRequest?.();
    g.failures?.dispose();
    for (const t of [...g.tabs.values()]) {
      t.dialogs.cancel('session-closed');
      try { if (validHost(t.host)) t.host.contentView.removeChildView(t.view); } catch {}
      if (!t.wc.isDestroyed()) t.wc.close({ waitForBeforeUnload: false });
    }
    g.tabs.clear();
    // Electron has no Session.destroy(). Clear and retire this unique memory
    // partition (including wiping its native proxy PAC); never reuse it.
    await Promise.allSettled([
      retirePromise,
      ...['clearStorageData', 'clearCache', 'clearAuthCache', 'closeAllConnections'].map(name => Promise.resolve().then(() => g.session[name]())),
    ]);
  }
  function resetHostPresentation(host) {
    if (!host) return;
    let touched = false;
    for (const s of surfaces.values()) {
      if (s.host !== host) continue;
      if (s.visible || s.pageVisible || s.owner) touched = true;
      s.visible = false;
      s.pageVisible = false;
      if (s.owner) {
        s.retired.add(s.owner);
        s.owner = null;
      }
    }
    if (touched) changed();
  }
  function observe(host) {
    if (observed.has(host)) return;
    observed.add(host);
    let confirmingClose = false, closeApproved = false;
    host.on('close', event => {
      // The app's existing close-to-background handler runs first. Hiding is not
      // destruction and must not discard a conversation's temporary identity.
      if (quitting || event.defaultPrevented || closeApproved || ![...groups.values()].some(g => g.host === host)) return;
      event.preventDefault();
      if (confirmingClose) return;
      confirmingClose = true;
      void dialog.showMessageBox(host, { type: 'question', buttons: ['取消', '关闭'], defaultId: 0, cancelId: 0,
        message: '关闭窗口并结束无痕会话？', detail: '将丢弃此窗口内各对话的无痕数据，普通浏览不受影响。' }).then(({ response }) => {
        if (response === 1 && validHost(host)) { closeApproved = true; host.close(); }
      }).catch(() => {}).finally(() => { confirmingClose = false; });
    });
    host.once('closed', () => {
      for (const [cid, s] of surfaces) if (s.host === host) { surfaces.delete(cid); void dispose(cid); }
      changed();
    });
    const resetOnReload = details => {
      const d = details && typeof details === 'object' ? details : {};
      if (d.isMainFrame === false || d.isSameDocument) return;
      resetHostPresentation(host); // Hide on shell reload/navigation; keep private tabs alive for re-bind.
    };
    host.webContents.on('did-start-navigation', resetOnReload);
    host.webContents.on('did-navigate', () => resetHostPresentation(host));
    host.webContents.on('render-process-gone', () => {
      resetHostPresentation(host); // Hide on shell crash; no private pixels on a stale geometry lease.
    });
  }
  async function ensure(cid, owner) {
    if (groups.has(cid)) return groups.get(cid);
    const s = surfaces.get(cid);
    if (!s || s.owner !== owner || !validHost(s.host)) throw Error('unavailable');
    const partition = `flops-private-${crypto.randomUUID()}`;
    const ses = session.fromPartition(partition, { cache: false });
    registerDialogPreload(ses);
    registerAppRegionPreload(ses);
    const g = { cid, host: s.host, session: ses, tabs: new Map(), selected: false, active: null, closed: false, tempProxyRules: [], proxyFailuresOpen: false, proxyFailuresOpenRevision: 0 };
    g.unsubBeforeRequest = observeBeforeRequest(ses, details => {
      for (const t of g.tabs.values()) if (t.wc.id === details.webContentsId) t.navigation.request(details);
    });
    g.failures = createFailureTracker(() => { if (!g.closed) publish(cid); });
    g.failures.wire(ses);
    g.permissions = createPermissionManager({ profile: partition,
      allowedPage: wc => !g.closed && [...g.tabs.values()].some(t => t.wc === wc),
      notify: () => changed(cid) });
    ses.setPermissionCheckHandler((...args) => { try { return g.permissions.check(...args); } catch { return false; } });
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      if (handleExternalAppPermission(wc, permission, callback, details)) return;
      let replied = false;
      const reply = v => { if (!replied) { replied = true; callback(v === true); } };
      try { g.permissions.request(wc, permission, reply, details); } catch { reply(false); }
    });
    ses.setDevicePermissionHandler(() => false);
    ses.setDisplayMediaRequestHandler((_r, callback) => callback({}));
    ses.on('will-download', event => { event.preventDefault(); g.error = '本版无痕不支持下载；未保存文件。'; publish(cid); });
    try {
      const validateLease = () => !g.closed && surfaces.get(cid)?.owner === owner && validHost(s.host);
      if (typeof registerProxy === 'function') {
        const reg = await registerProxy(ses, { onSync: () => { if (!g.closed) publish(cid); }, validate: validateLease });
        if (!reg?.ok) throw Error('unavailable');
      } else {
        await applyProxy(ses, g.tempProxyRules);
      }
      if (!validateLease()) throw Error('unavailable');
      groups.set(cid, g); return g;
    } catch {
      g.closed = true;
      let retirePromise = Promise.resolve();
      if (typeof retireProxy === 'function') {
        try {
          retirePromise = Promise.resolve(retireProxy(ses));
        } catch (err) {
          retirePromise = Promise.reject(err);
        }
      }
      g.unsubBeforeRequest?.();
      g.failures?.dispose();
      await Promise.allSettled([
        retirePromise,
        ses.clearStorageData(), ses.clearCache(), ses.closeAllConnections(),
      ]);
      throw Error('unavailable');
    }
  }
  function add(g, url = 'about:blank', popupOptions, navigationOptions, externalPopupOwner) {
    if (g.closed) return;
    const view = new WebContentsView({ ...(popupOptions?.webContents ? { webContents: popupOptions.webContents } : {}), webPreferences: { session: g.session, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, additionalArguments: [DIALOG_FLAG] } });
    const wc = view.webContents;
    installAppRegionGuard(wc);
    const externalApps = installExternalAppNavigation(wc, { getHost, getNavigation: () => t.navigation, requests: externalAppRequests,
      getPresentation: () => { const surface = presenting();
        return g.selected && surface?.cid === g.cid && g.active === t.id && surface.bounds
          ? { bounds: surface.bounds, view } : null; } });
    const t = { id: crypto.randomUUID(), view, wc, host: null, title: '无痕标签', url: '', recordHistory: false };
    t.dialogs = installDialogs(wc, { runtimeVersion: dialogRuntimeVersion, changed: pending => {
      if (pending) { try { getHost()?.webContents.focus(); } catch {} }
      // The destroyed handler below removes the tab before publishing. Touching
      // its native view from inside WebContents destruction can re-enter teardown.
      if (!g.closed && !wc.isDestroyed()) changed(g.cid);
    } });
    g.tabs.set(t.id, t); g.active = t.id; g.selected = true;
    g.failures?.track(wc, t.id);
    t.navigation = createNavigation(wc, { externalProtocol: url => classifyExternalUrl(url).kind !== 'web', onStop: () => g.failures?.markStop(wc), changed: () => { if (!g.closed) changed(g.cid); } });
    if (externalPopupOwner) t.navigation.ownPopup({ close: () => {
      const opener = g.tabs.get(externalPopupOwner.opener.id);
      if (opener !== externalPopupOwner.opener || !opener.navigation.sameIdentity(externalPopupOwner.document)) return;
      if (g.active === t.id) g.active = opener.id;
      wc.close({ waitForBeforeUnload: false });
    } });
    const update = () => {
      if (g.closed || wc.isDestroyed()) return;
      t.url = wc.getURL();
      const title = wc.getTitle();
      t.title = !t.url || t.url === 'about:blank' ? '无痕标签' : title && title !== 'about:blank' ? title : t.url;
      changed(g.cid);
    };
    for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(event, update);
    wc.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') { event.preventDefault(); wc.openDevTools({ mode: 'detach' }); }
    });
    installFocusComposerKeyRelay(wc, () => getHost()?.webContents, { trackManagedView: false });
    wc.on('will-navigate', (event, url) => { if ((event.url || url) !== 'about:blank' && !webUrl(event.url || url) && classifyExternalUrl(event.url || url).kind !== 'external') event.preventDefault(); });
    wc.on('will-redirect', (event, url) => { if ((event.url || url) !== 'about:blank' && !webUrl(event.url || url) && classifyExternalUrl(event.url || url).kind !== 'external') event.preventDefault(); });
    wc.setWindowOpenHandler(details => {
      if (g.closed || externalApps.windowOpen(details)) return { action: 'deny' };
      const target = details.url === 'about:blank' || !details.url ? 'about:blank' : webUrl(details.url);
      if (!target) return { action: 'deny' };
      const openerDocument = t.navigation.identity();
      const inheritExternalInput = externalApps.popupInput();
      return { action: 'allow', outlivesOpener: true,
        overrideBrowserWindowOptions: { webPreferences: { session: g.session, sandbox: true, contextIsolation: true,
          nodeIntegration: false, nodeIntegrationInSubFrames: false, additionalArguments: [DIALOG_FLAG] } },
        createWindow: options => {
          // Adopt Chromium's guest so window.open('') followed by location assignment
          // keeps its WindowProxy, opener, session and native navigation lifecycle.
          try {
            const tab = add(g, target, options, {
              ...(details.referrer ? { httpReferrer: details.referrer } : {}),
              ...(details.postBody ? { postData: details.postBody.data,
                extraHeaders: `content-type: ${details.postBody.contentType}${details.postBody.boundary ? `; boundary=${details.postBody.boundary}` : ''}` } : {}),
            }, { opener: t, document: openerDocument });
            inheritExternalInput(tab.wc);
            return tab.wc;
          } catch {
            // Electron expects the supplied guest back until it attaches its own
            // lifecycle handlers; close only this guest after that stack unwinds.
            const guest = options?.webContents;
            if (guest && !guest.isDestroyed()) {
              setImmediate(() => { if (!guest.isDestroyed()) guest.close(); });
              return guest;
            }
            return undefined;
          }
        },
      };
    });
    wc.on('destroyed', () => {
      g.tabs.delete(t.id);
      try { if (validHost(t.host)) t.host.contentView.removeChildView(view); } catch {}
      if (g.closed) return;
      if (g.active === t.id) g.active = g.tabs.keys().next().value;
      if (!g.tabs.size) void dispose(g.cid); else changed(g.cid);
    });
    changed(g.cid);
    if (!popupOptions?.webContents) t.navigation.load(url, navigationOptions);
    return t;
  }
  function enqueue(cid, task) {
    const next = (queues.get(cid) || Promise.resolve()).catch(() => {}).then(task);
    queues.set(cid, next);
    void next.finally(() => { if (queues.get(cid) === next) queues.delete(cid); }).catch(() => {});
    return next;
  }
  async function openFor(cid) {
    const owner = surfaces.get(cid)?.owner;
    if (!owner) throw Error('unavailable');
    return enqueue(cid, async () => { const g = await ensure(cid, owner); add(g); });
  }
  ipcMain.handle('cobrowserPrivate:embedded', async (event, payload = {}) => {
    const unavailable = { ok: false, error: '未找到或不可用' };
    if (!trusted(event)) return unavailable;
    const cid = typeof payload.conversationId === 'string' ? payload.conversationId : '';
    const owner = typeof payload.owner === 'string' ? payload.owner : '';
    if (!cid || cid.length > 200 || !owner || owner.length > 100) return unavailable;
    const host = getHost();
    // Control-plane leases are applied synchronously, even while close confirmation
    // or navigation is awaiting a promise. Retired owners cannot resurrect a pane.
    if (payload.action === 'bind') {
      const old = surfaces.get(cid);
      if (old?.retired?.has(owner)) return unavailable;
      const retired = old?.retired || new Set();
      if (old?.owner && old.owner !== owner) retired.add(old.owner);
      surfaces.delete(cid);
      surfaces.set(cid, { cid, owner, host, retired, sequence: -1, visible: false, pageVisible: false, bounds: null });
      observe(host); changed(cid); return { ok: true, state: snapshot(cid) };
    }
    const s = surfaces.get(cid);
    if (!s || s.host !== host || s.owner !== owner) return unavailable;
    if (payload.action === 'layout' || payload.action === 'unbind') {
      if (!Number.isSafeInteger(payload.sequence) || payload.sequence <= s.sequence) return unavailable;
      s.sequence = payload.sequence;
      if (payload.action === 'unbind') { s.visible = false; s.retired.add(owner); s.owner = null; }
      else {
        const b = payload.bounds;
        s.visible = payload.visible === true;
        s.pageVisible = payload.pageVisible === true;
        s.bounds = b && ['x','y','width','height'].every(k => Number.isFinite(b[k])) && b.width > 0 && b.height > 0
          ? { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) } : null;
      }
      changed(); return { ok: true };
    }
    try {
      return await enqueue(cid, async () => {
        if (surfaces.get(cid)?.owner !== owner) return unavailable;
        if (payload.action === 'new') { add(await ensure(cid, owner)); return { ok: true }; }
        const g = groups.get(cid), t = g?.tabs.get(payload.id || g.active);
        if (!g || g.closed) return unavailable;
        switch (payload.action) {
          case 'select': g.selected = payload.selected === true; changed(cid); break;
          case 'activate': if (!t) return unavailable; g.active = t.id; g.proxyFailuresOpen = false; changed(cid); break;
          case 'proxyFailuresPanel': {
            const nextOpen = payload.open === true;
            if (nextOpen && !g.proxyFailuresOpen) g.proxyFailuresOpenRevision += 1;
            g.proxyFailuresOpen = nextOpen;
            changed(cid);
            break;
          }
          case 'applyProxyFailures': {
            if (!t || !Array.isArray(payload.domains)) return unavailable;
            const selected = new Set(payload.domains.slice(0, 20).map(String));
            const rows = (g.failures ? g.failures.list(t.id) : []).filter(row => selected.has(row.domain));
            if (!rows.length) return unavailable;
            const target = String(payload.target || '').trim();
            const ctx = typeof getProxyContext === 'function' ? getProxyContext(g.session) : { sources: [], failClosed: false };
            if (ctx?.failClosed) {
              const reason = ctx.applyError || ctx.effectiveAuto?.kind || 'no_active_preference';
              return { ok: false, reason, error: reason };
            }
            const validSourceIds = new Set((ctx?.sources || []).map(x => String(x.id)));
            if (target !== 'direct' && !validSourceIds.has(target)) return { ok: false, reason: 'invalid_source', error: 'invalid_source' };
            // Ephemeral in-memory rules for this temporary private session only:
            // never written to disk, ordinary profile, or online proxy preferences.
            const byPattern = new Map(rows.map(row => [row.pattern, { type: 'host', pattern: row.pattern, target }]));
            const handled = new Set();
            const nextRules = [];
            for (const rule of g.tempProxyRules) {
              if (!byPattern.has(rule.pattern)) { nextRules.push(rule); continue; }
              if (!handled.has(rule.pattern)) nextRules.push(byPattern.get(rule.pattern));
              handled.add(rule.pattern);
            }
            for (const row of rows) {
              if (!handled.has(row.pattern)) nextRules.push(byPattern.get(row.pattern));
              handled.add(row.pattern);
            }
            if (nextRules.length > 100) return { ok: false, reason: 'limit' };
            const validateLease = () => !g.closed && surfaces.get(cid)?.owner === owner && validHost(s.host);
            if (typeof updateProxyRules === 'function') {
              const applied = await updateProxyRules(g.session, nextRules, { validate: validateLease, target });
              if (!applied?.ok) {
                const reason = applied?.reason || applied?.error || '';
                return reason ? { ok: false, reason, error: applied?.error || reason } : unavailable;
              }
            } else {
              const prevRules = g.tempProxyRules;
              await applyProxy(g.session, nextRules);
              if (!validateLease()) {
                if (!g.closed) { try { await applyProxy(g.session, prevRules); } catch {} }
                return unavailable;
              }
            }
            if (!validateLease()) return unavailable;
            g.tempProxyRules = nextRules;
            g.failures?.acknowledge(t.id, rows);
            g.proxyFailuresOpen = false;
            changed(cid);
            if (t.url && t.url !== 'about:blank' && t.navigation?.snapshot?.().method === 'GET') {
              t.navigation.retry();
            }
            break;
          }
          case 'openProxySettings': {
            g.proxyFailuresOpen = false;
            g.selected = false;
            changed(cid);
            const opened = typeof openProxySettings === 'function' ? openProxySettings(cid) : false;
            return { ok: Boolean(opened) };
          }
          case 'permission': g.permissions.answer(payload); break;
          case 'dialog': return t?.dialogs.answer(payload) || unavailable;
          case 'close': {
            if (!t) return unavailable;
            g.confirming = true; changed(cid);
            let response;
            try { ({ response } = await dialog.showMessageBox(host, { type: 'question', buttons: ['取消','关闭'], defaultId: 0, cancelId: 0,
              message: '关闭无痕标签？', detail: g.tabs.size === 1 ? '将丢弃本对话无痕会话的数据，普通浏览不受影响。' : '最后一个无痕标签关闭时将丢弃本会话数据。' })); }
            finally { g.confirming = false; changed(cid); }
            if (response === 1 && !g.closed && surfaces.get(cid)?.owner === owner) {
              t.dialogs.cancel('tab-closed');
              t.wc.close({ waitForBeforeUnload: false });
            }
            break;
          }
          case 'navigate': { const url = webUrl(payload.url); if (!t || !url) return unavailable; t.navigation.load(url); break; }
          case 'back': if (t?.wc.navigationHistory.canGoBack()) t.wc.navigationHistory.goBack(); break;
          case 'forward': if (t?.wc.navigationHistory.canGoForward()) t.wc.navigationHistory.goForward(); break;
          case 'reload': if (!t) return unavailable; return t.navigation.retry();
          case 'stop': if (!t) return unavailable; t.navigation.stop(); break;
          case 'devtools': t?.wc.openDevTools({ mode: 'detach' }); break;
          default: return unavailable;
        }
        return { ok: true };
      });
    } catch { return unavailable; }
  });
  // Internal presentation controls only; never export IDs/views/lookup to a bridge.
  return { openFor, blocksOrdinary, reconcile, resetHostPresentation };
}
module.exports = { createEmbeddedPrivateBrowser };
