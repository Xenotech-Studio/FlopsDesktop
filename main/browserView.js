/**
 * 内建浏览器（browser use / Cobrowser）—— 用 Electron 原生 WebContentsView 把主窗口当浏览器用。
 *
 * 架构定位见 docs/cobrowser-architecture.md：浏览器是 executor 上的一种本地资源，物理绑定在这台
 * 执行设备；本主进程是资源宿主。消费者有三类——Agent（回环 HTTP+token）、同机 UI（IPC 后门，
 * 原生层叠零传输）、跨机 UI（server 中继，待实现）。
 *
 * 原子对象 = 浏览器窗口（Browser Window，一个 tab / 独立窗口），完全对标 FlowDoc 文件的归属权：
 *  - 客观归属（不可变）：窗口在哪台 executor（executorId）。本注册表只装本机窗口。
 *  - 主观归属（多对多，可查）：ownerConversationId（打开它的对话）+ sharedWith（额外引用它的对话）。
 *  - 双向可查：对话→窗口（windows.forConversation）/ 窗口→对话（conversations.forWindow）。
 *  - 被动窗口：站点 window.open / target=_blank 新建的窗口也纳入注册（passive 标记）。
 *
 * 数据模型：
 *  - windows: Map<windowId, WindowRec>  资源注册表（客观资源）
 *  - convs:   Map<convId,  ConvRec>     对话视图态（消费者列；显隐/锚点 per-conversation）
 * 一个窗口 = 一个 WebContentsView（一个原生对象一个位置）：同一时刻至多被一个对话“呈现”。
 *
 * 登录保活：本执行端所有窗口共用 persist:flopsbrowser 分区（一台机器一份登录态，跨对话共享）。
 */

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { businessFetch, requestOptions } = require('./businessNetwork');
const { pathToFileURL } = require("url");
const {
  app,
  BrowserWindow,
  WebContentsView,
  View,
  webContents: electronWebContents,
  protocol,
  session,
  Menu,
  clipboard,
  shell,
  nativeTheme,
  desktopCapturer,
  safeStorage,
  powerMonitor,
  systemPreferences,
} = require("electron");
const { safeType } = require('./cobrowserTyping');
const { AsyncLocalStorage } = require('node:async_hooks');
const { HistoryStore } = require('./cobrowserHistory');
const { bindHistory } = require('./cobrowserHistoryNavigation');
const { installExternalAppNavigation, handleExternalAppPermission, classifyExternalUrl } = require('./cobrowserExternalApps');
const { createNavigation, navigationOverlay, navigationFailure } = require('./cobrowserNavigation');
const { SHARED_GESTURE_TTL_MS, isSensitiveCallbackUrl, isFreshGestureBudget } = require('./cobrowserSharedNavigation');
const { validateNavigateArgs } = require('./cobrowserNavigateValidation');
const { navigationAddress } = require('./cobrowserNavigationProjection');
const { installPageNavigationRelay, installFrameNavigation, NAVIGATION_BINDING } = require('./pageNavigationRelay');
const { isModWKeyDownInput } = require('./windowCloseShortcut');
const { installMemorySaverSignals, MEMORY_SIGNAL_BINDING } = require('./cobrowserMemorySignals');
const { createMemoryLiveClock } = require('./cobrowserMemoryLiveClock');
const { attachConsoleLog, operateConsoleLog } = require('./cobrowserConsoleLog');
const { MemoryReleaseCoordinator, closeWebContentsSafely } = require('./cobrowserMemoryRelease');
const { installMacWorkspaceKeyRelay } = require('./macWorkspaceKeyRelay');
const {
  DEFAULT_MODE: MEMORY_SAVER_DEFAULT_MODE,
  modeConfig: memorySaverModeConfig,
  normalizeMode: normalizeMemorySaverMode,
  protectionReasons: memorySaverProtectionReasons,
  selectDiscardCandidate,
  sweepIntervalMs: memorySaverSweepIntervalMs,
  sweepIntervalTicks: memorySaverSweepIntervalTicks,
} = require('./cobrowserMemorySaver');
const historyContext = new AsyncLocalStorage();
let browserHistory = null; // Resolve userData after main.js has set the application name.
let historyLifecycleInstalled = false;
function historyIntent(win) {
  const intent = historyContext.getStore();
  if (win && intent?.mutating) win._historySource = intent.origin;
  return win;
}
const settings = require("./settings");
const { createDataManager, originOf: dataOrigin } = require('./cobrowserData');
const { createPermissionManager } = require('./cobrowserPermissions');
const permissionFile = path.join(app.getPath('userData'), 'cobrowser-permissions.json');
const browserPermissions = createPermissionManager({
  profile: 'persist:flopsbrowser',
  read: () => JSON.parse(fs.readFileSync(permissionFile, 'utf8')),
  write: records => {
    const tmp = `${permissionFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(records), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, permissionFile);
  },
  allowedPage: wc => [...windows.values()].some(w => w.view.webContents === wc),
  notify: () => {
    const first = browserPermissions.list().requests[0];
    if (first && (!chromeView.visible || !['data', 'site'].includes(chromeView.mode))) {
      const win = [...windows.values()].find(w => w.view.webContents.id === first.wcId);
      const conv = win && presentingConvForWindow(win.id);
      if (conv) showChromeView(presentingConvKeyForWindow(win.id) || groupKeyOf(win.ownerConversationId), 'permissions');
    }
  },
  stop: async pages => {
    for (const wc of pages) {
      if (wc.isDestroyed()) continue;
      const win = [...windows.values()].find(w => w.view.webContents === wc);
      if (!win) continue;
      rememberRestoreInfo(win.id, { url: wc.getURL(), title: wc.getTitle(), ownerConvId: win.ownerConversationId });
      const stopped = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('capture stop not confirmed')), 5000);
        wc.once('destroyed', () => { clearTimeout(timer); resolve(); });
      });
      // Terminate the document, not just its grant or JS-visible tracks. Preserve server tab metadata.
      destroyWindow(win.id, { forget: false });
      await stopped;
    }
  },
});
let permissionsInstalled = false;
function ensureBrowserPermissions() {
  if (permissionsInstalled) return;
  const ses = session.fromPartition(BROWSER_PARTITION);
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    try { return browserPermissions.check(wc, permission, origin, details); } catch { return false; }
  });
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (handleExternalAppPermission(wc, permission, callback, details)) return;
    let answered = false;
    const reply = granted => { if (!answered) { answered = true; callback(granted === true); } };
    try { browserPermissions.request(wc, permission, reply, details); } catch { reply(false); }
  });
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    let answered = false;
    const reply = streams => { if (!answered) { answered = true; callback(streams); } };
    try {
      if (!request.frame || !request.userGesture || !request.videoRequested) { reply({}); return; }
      const win = [...windows.values()].find(w => w.view.webContents.mainFrame.framesInSubtree.includes(request.frame));
      if (!win) { reply({}); return; }
      const wc = win.view.webContents, frameUrl = request.frame.url;
      let navigated = false;
      const invalidate = () => { navigated = true; };
      wc.on('did-start-navigation', invalidate);
      // No thumbnails and no implicit first-screen selection. Audio sharing is intentionally not enabled.
      let sources;
      try { sources = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false }); }
      finally { wc.removeListener('did-start-navigation', invalidate); }
      if (navigated || wc.isDestroyed() || !request.frame || request.frame.url !== frameUrl) { reply({}); return; }
      browserPermissions.chooseScreen(wc, { securityOrigin: request.securityOrigin }, sources, id => {
        const source = sources.find(s => s.id === id);
        reply(source ? { video: source } : {});
      });
    } catch { reply({}); }
  }, { useSystemPicker: false });
  permissionsInstalled = true;
}
let dataInspector = null;
const browserData = createDataManager({
  session: () => session.fromPartition(BROWSER_PARTITION),
  userData: app.getPath('userData'),
  tabs: () => [...windows.values()].filter(w => !w.view.webContents.isDestroyed()).map(w => ({ id: w.id, url: w.view.webContents.getURL() })),
  measure: async origin => {
    if (!dataInspector || dataInspector.webContents.isDestroyed()) {
      dataInspector = new WebContentsView({ webPreferences: { partition: BROWSER_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } });
      dataInspector.webContents.debugger.attach('1.3');
    }
    // No loadURL: query storage without contacting the website.
    const query = async (method, params) => {
      let timer;
      try { return await Promise.race([dataInspector.webContents.debugger.sendCommand(method, params), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('storage query timeout')), 2500); })]); }
      finally { clearTimeout(timer); }
    };
    const result = await query('Storage.getUsageAndQuota', { origin });
    const breakdown = (result.usageBreakdown || []).map(x => ({ type: x.storageType, bytes: x.usage }));
    try {
      const local = await query('DOMStorage.getDOMStorageItems', { storageId: { securityOrigin: origin, isLocalStorage: true } });
      breakdown.push({ type: 'LocalStorage（UTF-16 估算）', bytes: (local.entries || []).reduce((n, pair) => n + pair.reduce((s, x) => s + String(x).length * 2, 0), 0) });
    } catch { breakdown.push({ type: 'LocalStorage', bytes: null }); }
    breakdown.push({ type: 'SessionStorage / 活跃 Blob', bytes: null });
    return { usage: result.usage, breakdown };
  },
  clearSessionStorage: async origin => {
    for (const w of windows.values()) {
      const wc = w.view.webContents;
      if (wc.isDestroyed() || !wc.mainFrame.framesInSubtree.some(frame => dataOrigin(frame.url) === origin)) continue;
      if (!ensureDebugger(w)) throw Error('无法验证 SessionStorage');
      const storageId = { securityOrigin: origin, isLocalStorage: false };
      await cdpBounded(w, 'DOMStorage.clear', { storageId });
      const result = await cdpBounded(w, 'DOMStorage.getDOMStorageItems', { storageId });
      if (result.entries?.length) throw Error('SessionStorage 已被重新写入');
    }
  },
  captureIconScope: () => getIconAccountScope(),
  beginIconClear: ({ action, origin, scopeId } = {}) => {
    beginIconCacheClear({ action, origin, scopeId });
  },
  clearIconCache: ({ action, origin, scopeId } = {}) => {
    if (action === 'httpCache') clearAllPersistentIconCaches();
    else if (origin) invalidateOriginIcons(origin, { scopeId });
    broadcastIconVariants('clear');
  },
  trash: file => shell.trashItem(file),
  legacyInUse: async file => {
    if (electronWebContents.getAllWebContents().some(wc => wc.session.getStoragePath() === file)) return true;
    if (process.platform !== 'darwin') return true;
    const { spawnSync } = require('node:child_process');
    const result = spawnSync('/usr/sbin/lsof', ['-t', '+D', file], { encoding: 'utf8', timeout: 5000 });
    return !!result.error || result.status !== 1 || !!result.stdout.trim() || !!result.stderr.trim();
  },
});
const conversationAudioRegistry = require("./conversationAudioRegistry");
const { DictationTabAudio } = require("./dictationTabAudio");
const dictationTabAudio = new DictationTabAudio();
const { insertRelative, alignLocalOrder } = require('./cobrowserTabOrder');
let tabInsertionSequence = 0;
const pageFirstPaint = require('./cobrowserFirstPaint').createFirstPaintGate({
  createCover: () => new View(),
  color: () => nativeTheme.shouldUseDarkColors ? '#191919' : '#fafafa', // cobrowser-home.html
  mountCover: (cover, win) => {
    const host = getMainWindow();
    if (!host || host.isDestroyed()) return false;
    const children = host.contentView.children;
    if (!children.includes(cover) || children.indexOf(cover) < children.indexOf(win.view)) {
      // Bookmark replacement already has real newtab pixels on top. Insert the
      // solid fallback beneath those pixels, never flash it over the old page.
      const previous = newtabHandoff.previousFor(win);
      const previousIndex = children.indexOf(previous?.view);
      host.contentView.addChildView(cover, previousIndex >= 0 ? previousIndex : undefined);
      markPageOrderDirty();
    }
    return true;
  },
  removeCover: cover => {
    cover.setVisible(false);
    for (const host of BrowserWindow.getAllWindows()) {
      if (host.contentView.children.includes(cover)) host.contentView.removeChildView(cover);
    }
  },
  attached: win => viewAttached(getMainWindow(), win.view),
  eligible: win => win._bootstrapDone && !!win.view.webContents.getURL() &&
    (win.view.webContents.getURL() !== 'about:blank' || win.requestedUrl === 'about:blank'),
  frame: async win => {
    const wc = win.view.webContents;
    // Readback requests composition even if the native page is occluded by our
    // cover. Nonempty alone is insufficient: bootstrap/blank buffers count too.
    await wc.capturePage();
    const painted = await wc.executeJavaScriptInIsolatedWorld(COBROWSER_ISOLATED_WORLD, [{
      code: `document.readyState !== 'loading' && (performance.getEntriesByType('paint').some(e => e.name === 'first-paint') || ${win.requestedUrl === 'about:blank'} && location.href === 'about:blank')`,
    }]);
    if (!painted) return false;
    return !(await wc.capturePage()).isEmpty();
  },
  layout: () => applyBounds(),
});
const newtabHandoff = require('./cobrowserNewtabHandoff').createNewtabHandoff({
  presentation: win => presentingConvForWindow(win.id),
  attached: win => viewAttached(getMainWindow(), win.view),
  raise: (old, child) => {
    const host = getMainWindow();
    if (!host || host.isDestroyed()) return false;
    const children = host.contentView.children;
    try {
      if (children.indexOf(old.view) < children.indexOf(child.view)) {
        host.contentView.addChildView(old.view); // Reorder in place, never detach the cover.
        markPageOrderDirty();
      }
      return true;
    } catch (error) {
      logView('newtab-cover-raise-failed', { wid: old.id, error: String(error?.message || error) });
      return false;
    }
  },
  frame: async win => {
    if (!pageFirstPaint.ready(win)) throw new Error('replacement first paint pending');
  },
  retire: win => setImmediate(() => destroyWindow(win.id, { forget: false })),
  layout: () => applyBounds(),
});
const htmlFullscreen = require('./cobrowserFullscreen').createFullscreenController({
  main: () => getMainWindow(),
  hostForWindow: win => getAuxPresentation(win.id)?.hostWindow || getMainWindow(),
  presented: win => !!presentingConvForWindow(win.id) || !!getAuxPresentation(win.id)?.visible,
  casting: win => !!win._castHosted && !!win._frameStream,
  mount: (...args) => mountPage(...args),
  layout: () => applyBounds(),
  hideChrome: () => hideChromeView('html-fullscreen'),
});
const { createPasswordManager } = require("./passwords/passwordManager");
const { createPasskeyManager } = require("./passkeys/passkeyManager");
const proxyRefresh = require('./cobrowserProxyRefresh').createProxyRefresh({
  current: () => [...windows.values()].find(w => presentingConvForWindow(w.id)) || null,
  alive: w => windows.get(w.id) === w && ![...convs.values()].some(c => c._closingIds?.has(w.id)),
  eligible: w => !isDefaultPageWindow(w),
  reload: (w, { url, committed }) => {
    if (!w._bootstrapDone) { w._pendingNavUrl = url; return; }
    if (committed) w.view.webContents.reload();
    else {
      // Chromium can coalesce loadURL with the identical uncommitted request.
      // Cancel that GET first, then reissue its target through the new proxy.
      cobrowserProxy.markStop(w.view.webContents);
      w.view.webContents.stop();
      w.navigation.load(url);
    }
  },
});
const INTERNAL_MANAGEMENT_HOSTS = new Set(["passwords", "settings", "history", "data", "permissions"]);
const INTERNAL_SETTINGS_SUBPAGES = new Set(["", "proxy", "performance", "data", "history", "permissions", "security", "devtools"]);
const LEGACY_SETTINGS_SUBPAGES = new Set(["history", "data", "permissions"]);
function isInternalManagementUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!/^flops:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return u.protocol.toLowerCase() === "flops:" && INTERNAL_MANAGEMENT_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}
const passwordTabSurface = {
  gkey: null,
  active: false,
  visible: false,
  bounds: null,
  corners: null,
  targetWindowId: null,
};
const pendingManagementOpens = new Map(); // requestId -> { resolve, timer }

function settlePendingManagementOpen(requestId, result) {
  const id = String(requestId || "").trim();
  if (!id) return false;
  const entry = pendingManagementOpens.get(id);
  if (!entry) return false;
  pendingManagementOpens.delete(id);
  if (entry.timer) clearTimeout(entry.timer);
  try {
    entry.resolve(result && typeof result === "object" ? result : { ok: Boolean(result) });
  } catch (_e) {}
  return true;
}

function emitOpenManagementTab({ conversationId, kind, subpage = "", origin = "", targetWindowId = null, requestId = "" }) {
  const rawKind = String(kind || "").trim().toLowerCase();
  const normalizedKind = LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? "settings" : rawKind;
  if (normalizedKind !== "passwords" && normalizedKind !== "settings") return false;
  const normalizedSubpage = normalizedKind === "settings"
    ? (LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? rawKind : String(subpage || "").trim().toLowerCase())
    : "";
  if (normalizedKind === "settings" && !INTERNAL_SETTINGS_SUBPAGES.has(normalizedSubpage)) return false;
  const mw = getMainWindow();
  if (!mw || mw.isDestroyed() || mw.webContents.isDestroyed()) return false;
  mw.webContents.send("cobrowserManagement:open", {
    conversationId: groupKeyOf(conversationId),
    kind: normalizedKind,
    ...(normalizedKind === "settings" ? { subpage: normalizedSubpage } : {}),
    origin: normalizedKind === "settings" && normalizedSubpage === "data" ? String(origin || "") : "",
    targetWindowId: normalizedKind === "passwords" ? (targetWindowId || null) : null,
    ...(requestId ? { requestId: String(requestId) } : {}),
  });
  return true;
}

function emitOpenManagementTabWithAck({ conversationId, kind, subpage = "", origin = "", targetWindowId = null, timeoutMs = 6000 } = {}) {
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingManagementOpens.delete(requestId);
      resolve({
        ok: false,
        error: "main_unresponsive",
        userMessage: "主窗口未能响应管理页请求，请切回主窗口重试。",
      });
    }, Math.max(500, Number(timeoutMs) || 6000));
    timer.unref?.();
    pendingManagementOpens.set(requestId, { resolve, timer });
    const sent = emitOpenManagementTab({
      conversationId,
      kind,
      subpage,
      origin,
      targetWindowId,
      requestId,
    });
    if (!sent) {
      settlePendingManagementOpen(requestId, {
        ok: false,
        error: "main_window_unavailable",
        userMessage: "主窗口当前不可用，无法打开管理页。",
      });
    }
  });
}
let passwordManager = null;
let passkeyManager = null;
let lastPasskeyAuth = { userId: "", serverBaseUrl: "", accessToken: "", deviceId: "" };
let lastWebAuthnWaiting = null;
function findWindowByFrame(frame) {
  if (!frame) return null;
  for (const [, w] of windows) {
    const wc = w?.view?.webContents;
    if (!wc || wc.isDestroyed()) continue;
    try {
      if (wc.mainFrame === frame) return { windowId: w.id, wc };
      for (const f of wc.mainFrame?.framesInSubtree || []) {
        if (f === frame) return { windowId: w.id, wc };
      }
    } catch {}
  }
  return null;
}
function ensurePasskeyManager() {
  if (!passkeyManager) {
    passkeyManager = createPasskeyManager({
      app,
      session: session.fromPartition(BROWSER_PARTITION),
      safeStorage,
      systemPreferences,
      powerMonitor,
      getParent: getMainWindow,
      getWindowForFrame: findWindowByFrame,
      onWaitingChange: (waiting) => {
        lastWebAuthnWaiting = waiting || null;
        const wc = getMainWindow()?.webContents;
        try { if (wc && !wc.isDestroyed()) wc.send("browser:webauthnWaiting", lastWebAuthnWaiting); } catch (_) {}
      },
      onStateChange: () => {
        passwordManager?.refreshTab?.();
      },
      registerMotionWebContents: (wc) => deps?.registerMotionWebContents?.(wc),
      fetchImpl: businessFetch,
    });
    passkeyManager.configureSystemWebAuthn();
    if (lastPasskeyAuth.userId || lastPasskeyAuth.deviceId) {
      passkeyManager.setAuth(lastPasskeyAuth);
    }
  }
  return passkeyManager;
}
function ensurePasswordManager() {
  const passkeys = ensurePasskeyManager();
  if (!passwordManager) passwordManager = createPasswordManager({
    getParent: getMainWindow,
    partition: session.fromPartition(BROWSER_PARTITION),
    passkeyManager: passkeys,
    registerMotionWebContents: (wc) => deps?.registerMotionWebContents?.(wc),
    onOpenManageTab: (wc) => {
      const win = [...windows.values()].find(w => w.view.webContents === wc) || null;
      const gkey = win ? (presentingConvKeyForWindow(win.id) || groupKeyOf(win.ownerConversationId)) : GLOBAL_GROUP;
      emitOpenManagementTab({ conversationId: gkey, kind: "passwords", targetWindowId: win?.id || null });
    },
  });
  return passwordManager;
}
const { createExternalReferenceRequests } = require("./externalReferenceRequests");
const { webApiGrantSelection } = require("./cobrowserWebApiGrants");
function dispatchExternalWebApiLists(mainChannel, auxChannel, requests) {
  const mainList = [];
  const byAux = new Map();
  for (const r of Array.isArray(requests) ? requests : []) {
    if (!r) continue;
    if (isAuxHosted(r.windowId)) {
      const pres = getAuxPresentation(r.windowId);
      if (pres && pres.presented && pres.auxWindowId) {
        if (!byAux.has(pres.auxWindowId)) byAux.set(pres.auxWindowId, []);
        byAux.get(pres.auxWindowId).push(r);
      }
    } else {
      mainList.push(r);
    }
  }
  const wc = getMainWindow()?.webContents;
  try { if (wc && !wc.isDestroyed()) wc.send(mainChannel, mainList); } catch (_) {}
  try { auxHostBridge?.broadcastExternalWebApi?.(auxChannel, byAux); } catch (_) {}
}
const externalRequests = createExternalReferenceRequests({
  notify: (requests) => {
    dispatchExternalWebApiLists("browser:externalReferences", "aux:external-references", requests);
  },
  grants: (origin) => settings.webApiGranted(settings.readWindowCloseSetting().cobrowserWebApiGrants, origin, "insertReference"),
  saveGrant: (origin) => settings.writeWindowCloseSetting({ cobrowserWebApiGrants: settings.normalizeWebApiGrants([
    ...(settings.readWindowCloseSetting().cobrowserWebApiGrants || []),
    { origin, ...webApiGrantSelection("all-current"), at: Date.now() },
  ]) }),
  isCurrent: (context) => {
    const win = windows.get(context.windowId);
    const docOk = !!win && !win.view.webContents.isDestroyed() && win._navSeq === context.documentId
      && win.view.webContents.mainFrame.url === context.documentUrl;
    if (!docOk) return false;
    if (isAuxHosted(context.windowId)) {
      const auxPres = getAuxPresentation(context.windowId);
      if (!auxPres || !auxPres.presented) return false;
      const ownerCid = groupKeyOf(auxPres.ownerConversationId || win.ownerConversationId);
      return !!ownerCid && ownerCid !== GLOBAL_GROUP && ownerCid === context.conversationId;
    }
    return true;
  },
});
// Consent is per request. Follow-up IPC is independently bound to the approved document.
const { createExternalWaitRequests } = require("./externalWaitRequests");
function serverBase() { return serverSync.baseUrl ? serverSync.baseUrl.replace(/\/+$/, '') : ''; }
let waitSession = 0;
let waitUserId = '';
function waitDocument(win, frame) {
  if (!win || !frame || frame !== win.view.webContents.mainFrame || win._waitNavigating) return null;
  try {
    const origin = new URL(frame.url).origin;
    if (!/^https?:\/\//.test(origin)) return null;
    return { windowId: win.id, documentId: win._navSeq, origin, session: waitSession };
  } catch (_) { return null; }
}
function isWaitDocumentCurrent(context) {
  const win = windows.get(context.windowId);
  if (!win || win.view.webContents.isDestroyed()) return false;
  const current = waitDocument(win, win.view.webContents.mainFrame);
  return current?.documentId === context.documentId && current.origin === context.origin &&
    current.session === context.session;
}
function waitTransport() { return { base: serverBase(), token: serverSync.token }; }
const waitTransports = new WeakMap();
async function postWait(path, payload, { base, token } = waitTransport()) {
  if (!base || !token) return { ok: false };
  const res = await businessFetch(`${base}/api/cobrowser/waits${path}`, {
    method: 'POST', redirect: 'error',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(8000),
  });
  if (res.ok) return { ok: true, body: await res.json(), base };
  if (path === '/authorize' && res.status >= 500) throw new Error('ambiguous wait authorization');
  const body = await res.json().catch(() => ({}));
  return { ok: false, error: body?.error, field: body?.field, retryAfterMs: Number(body?.retry_after) * 1000 || undefined };
}
async function cleanupWait(path, payload, context) {
  const original = waitTransports.get(context);
  if (!original) return;
  for (const delay of [0, 500, 2000]) {
    if (delay) await waitMs(delay);
    const auth = context.session === waitSession ? waitTransport() : original;
    try {
      if ((await postWait(path, payload, auth)).ok) return;
    } catch (_) {}
  }
}
const {
  canSealWaitNotification, sealWaitNotification, sealAgentWaitNotification,
  getWaitWakeWires, createWaitCompletionKey,
} = require('./externalWaitNotificationCrypto');
async function waitNotificationPolicy(context, auth) {
  if (!auth.base || !auth.token) return undefined;
  try {
    const response = await businessFetch(`${auth.base}/api/conversations/${encodeURIComponent(context.conversationId)}/meta`, {
      headers: { Authorization: `Bearer ${auth.token}` }, redirect: 'error', cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return undefined;
    const meta = await response.json();
    const { encrypted, bound_agent_id: bound, agent_profile: agent } = meta;
    if (encrypted === true) return 'encrypted';
    if (encrypted !== false) {
      // A fresh legacy conversation can omit encrypted. Accept only the verified,
      // unbound shape with no encryption envelope markers.
      return encrypted == null && meta.id === context.conversationId &&
        (bound == null || bound === '') && !agent?.agent_id && agent?.encrypted !== true &&
        !['k_conv_blob', 'title_ciphertext', 'k_conv_source', 'k_conv_parent'].some(field => Object.hasOwn(meta, field))
        ? 'plain' : undefined;
    }
    if (bound == null || bound === '') return 'plain';
    if (agent?.agent_id !== bound) return undefined;
    if (agent.encrypted === true && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(bound)) return 'protected-agent:' + bound;
    // A missing record and an unencrypted profile both omit encrypted.
    if (agent.encrypted === false ||
        (agent.encrypted === undefined && (agent.display_name || agent.call_name))) return 'plain';
    return undefined;
  } catch (_) { return undefined; }
}
async function prepareWaitNotification(context, phase, id, notification, mode) {
  if (mode === 'plain') return { notification };
  if (context.session !== waitSession) return {};
  try {
    if (mode?.startsWith('protected-agent:')) {
      const agentId = mode.slice('protected-agent:'.length);
      const ciphertext = await sealAgentWaitNotification(context.conversationId, agentId, context.origin, phase, id, notification);
      if (!ciphertext) return {};
      return Object.keys(notification).length
        ? { notification_agent_id: agentId, notification_agent_ciphertext: ciphertext }
        : { notification_agent_id: agentId };
    }
    if (mode !== 'encrypted') return {};
    if (!Object.keys(notification).length) {
      return await canSealWaitNotification(context.conversationId) ? { notification_encrypted: true } : {};
    }
    const ciphertext = await sealWaitNotification(context.conversationId, context.origin, phase, id, notification);
    return ciphertext ? { notification_encrypted: true, notification_ciphertext: ciphertext } : {};
  } catch (_) { return {}; }
}
const externalWaits = createExternalWaitRequests({
  previewNotification: async context => {
    const policy = await waitNotificationPolicy(context, waitTransport());
    if (policy?.startsWith('protected-agent:')) {
      const fields = await prepareWaitNotification(context, 'registered', 'probe', {}, policy);
      return fields.notification_agent_id ? policy : 'protected-agent-unavailable';
    }
    if (policy !== 'encrypted') return policy;
    try {
      if (context.session === waitSession && await canSealWaitNotification(context.conversationId)) return policy;
    } catch (_) {}
    return 'encrypted-unavailable';
  },
  notify: (requests) => {
    dispatchExternalWebApiLists("browser:externalWaits", "aux:external-waits", requests);
  },
  isCurrent: context => {
    if (!isWaitDocumentCurrent(context)) return false;
    if (isAuxHosted(context.windowId)) {
      const auxPres = getAuxPresentation(context.windowId);
      if (!auxPres || !auxPres.presented) return false;
      const win = getWindow(context.windowId);
      const ownerCid = win ? groupKeyOf(auxPres.ownerConversationId || win.ownerConversationId) : null;
      return !!ownerCid && ownerCid !== GLOBAL_GROUP && ownerCid === context.conversationId;
    }
    if (embeddedPrivateBrowser?.blocksOrdinary()) return false;
    const conv = convs.get(context.conversationId);
    const presented = presentingConvKeyForWindow(context.windowId);
    // The consent card covers the same selected viewport while its native view yields.
    return !!conv && conv.activeWindowId === context.windowId && !conv._closingIds?.has(context.windowId) &&
      hasArea(conv.bounds) && (presented === context.conversationId ||
        (presented == null && conv.paneVisible && conv.waitCardYieldWindowId === context.windowId));
  },
  authorize: async (context, parsed, stillPending, previewPolicy) => {
    const auth = waitTransport();
    waitTransports.set(context, auth);
    const payload = { mode: parsed.mode, conversation_id: context.conversationId, origin: context.origin,
      request_id: parsed.requestId, title: '网站任务',
      lease_seconds: parsed.leaseSeconds, max_duration_seconds: parsed.maxDurationSeconds };
    let notificationPolicy;
    let completionSealPubkey;
    if (parsed.notification !== undefined) {
      // Agent sealing checks the current binding, lock state, and key in Core.
      // Keep the main-process check for policies that don't use that seal.
      const currentPolicy = previewPolicy?.startsWith('protected-agent:')
        ? previewPolicy
        : await waitNotificationPolicy(context, auth);
      if (!stillPending()) return { ok: false };
      const fields = currentPolicy === previewPolicy
        ? await prepareWaitNotification(context, 'registered', parsed.requestId, parsed.notification, currentPolicy)
        : {};
      if (!stillPending()) return { ok: false };
      if (Object.keys(fields).length) {
        notificationPolicy = currentPolicy;
        Object.assign(payload, fields, { notification_consent: true });
        if (parsed.mode === 'backend' && context.session === waitSession &&
            (currentPolicy === 'encrypted' || currentPolicy?.startsWith('protected-agent:'))) {
          const agentId = currentPolicy.startsWith('protected-agent:')
            ? currentPolicy.slice('protected-agent:'.length) : undefined;
          const completionKey = await createWaitCompletionKey(
            context.conversationId, context.origin, parsed.requestId, agentId,
          );
          if (!stillPending()) return { ok: false };
          if (completionKey) {
            payload.notification_completion_pubkey = completionKey.pubkey;
            payload.notification_completion_key_ciphertext = completionKey.keyCiphertext;
            completionSealPubkey = completionKey.pubkey;
          }
        }
      }
    }
    if (parsed.mode === 'frontend' && context.session === waitSession) {
      const wires = await getWaitWakeWires(context.conversationId);
      if (!stillPending()) return { ok: false };
      Object.assign(payload, wires);
    }
    let reply;
    try { reply = await postWait('/authorize', payload, auth); }
    catch (error) {
      if (!stillPending()) throw error;
      if (notificationPolicy && await waitNotificationPolicy(context, auth) !== notificationPolicy) throw error;
      if (!stillPending()) throw error;
      reply = await postWait('/authorize', payload, auth);
      if (!reply.ok && parsed.mode === 'frontend') throw error;
    }
    if (!reply.ok) return reply;
    const { body, base } = reply;
    if (parsed.mode === 'frontend') {
      if (body?.mode !== 'frontend' || body.state !== 'active' || !body.wait_id ||
          !body.lease_expires_at || !Number.isFinite(body.heartbeat_interval_ms)) throw new Error('invalid wait receipt');
      return { ok: true, waitId: body.wait_id, leaseExpiresAt: body.lease_expires_at,
        heartbeatIntervalMs: body.heartbeat_interval_ms, notificationPolicy };
    }
    return { ok: true, waitId: body.wait_id, claimCode: body.claim_code, claimExpiresAt: body.claim_expires_at,
      endpoint: `${base}/api/external-waits`,
      ...(completionSealPubkey ? { notificationSealPubkey: completionSealPubkey } : {}) };
  },
  update: async (waitId, operation, payload, binding) => {
    const auth = waitTransport();
    const context = binding.context;
    const { notification, ...bodyPayload } = payload;
    if (notification !== undefined && binding.notificationPolicy &&
        await waitNotificationPolicy(context, auth) === binding.notificationPolicy) {
      if (!isWaitDocumentCurrent(context)) return { ok: false, error: 'cancelled' };
      // Reuse the exact ciphertext for a lost-response retry. Keep only a digest and ciphertext.
      const normalized = JSON.stringify(Object.entries(notification).sort());
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify([payload.completion_id, payload.outcome, normalized])).digest('hex');
      if (binding.notificationRetry?.fingerprint !== fingerprint) {
        const fields = await prepareWaitNotification(context, 'terminal', waitId, notification, binding.notificationPolicy);
        if (!Object.hasOwn(fields, 'notification')) binding.notificationRetry = { fingerprint, fields };
        Object.assign(bodyPayload, fields);
      } else Object.assign(bodyPayload, binding.notificationRetry.fields);
    }
    if (operation === 'complete' && context.session === waitSession) {
      const wires = await getWaitWakeWires(context.conversationId);
      if (!isWaitDocumentCurrent(context)) return { ok: false, error: 'cancelled' };
      Object.assign(bodyPayload, wires);
    }
    if (!isWaitDocumentCurrent(context)) return { ok: false, error: 'cancelled' };
    const reply = await postWait(`/${encodeURIComponent(waitId)}/${operation}`, bodyPayload, auth);
    if (!reply.ok) return reply;
    const body = reply.body;
    if (body?.wait_id !== waitId) return { ok: false };
    return { ok: true, leaseExpiresAt: body.lease_expires_at, state: body.state,
      resultBody: body.result_body, idempotent: body.idempotent };
  },
  revoke: (waitId, context) => cleanupWait(`/${encodeURIComponent(waitId)}/revoke`, undefined, context),
  cancelAuthorization: (context, requestId) => cleanupWait('/cancel-authorization', {
    conversation_id: context.conversationId, origin: context.origin, request_id: requestId,
  }, context),
});
const { consumedNewtabs, consumeNewtab } = require("./cobrowserNewtabConsumption");
const { agentBrowserResult } = require("./cobrowserAgentResult");
const cobrowserProxy = require("./cobrowserProxy");
const { failureDomain } = require("./cobrowserProxyFailures");
const { createBookmarkManager, safeIconUrl } = require("./cobrowserBookmarks");
const { inspectFavicons } = require("./tabFavicons");
const {
  iconAsset,
  rememberVariants,
  markPageThemeScoped,
  invalidatePageIcons,
  setIconAccountScope,
  getIconAccountScope,
  getIconAccountScopeEpoch,
  beginIconCacheClear,
  invalidateOriginIcons,
  clearAllPersistentIconCaches,
} = require('./siteIconAssets');
const { pageIdentity } = require('./siteIconCache');
function broadcastIconVariants(reason = 'variants', extra = {}) {
  const payload = { reason, epoch: getIconAccountScopeEpoch(), ...extra };
  for (const target of [getMainWindow()?.webContents, chromeView.view?.webContents,
    ...[...windows.values()].filter(w => w.special === 'newtab').map(w => w.view?.webContents)]) {
    if (target && !target.isDestroyed()) target.send('browser:iconVariants', payload);
  }
}
const { mergeTabIconCandidates } = require('./tabIconCandidates');
const videoCodec = require("./cobrowserCodec");
const viewLog = require("./cobrowserViewLog");
const { logView } = viewLog;
const { DEFER_PLAYBACK_JS, RELEASE_PLAYBACK_JS } = require("./cobrowserPlayback");
const COBROWSER_ISOLATED_WORLD = 1001;
const { installDialogs, registerDialogPreload, FLAG: DIALOG_FLAG } = require('./cobrowserDialogs');
const { registerAppRegionPreload, installAppRegionGuard } = require('./cobrowserAppRegion');

// Privileged asynchronous transport for window.flops.showDocument.
// JS dialogs use cobrowserDialogs; register this scheme before app ready.
const DIALOG_SCHEME = "flops-dlg";
try {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: DIALOG_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true },
    },
  ]);
} catch (_e) {
  // Already registered or app ready; showDocument reports transport failure.
}

// ── 模块状态 ────────────────────────────────────────────────────────────────
let deps = { getMainWindow: () => null, app: null };
let bridgeServer = null;
let bridgeInfo = null; // { url, token }

// 内建浏览器网页显示比例（page zoom）。全局一份（见 settings.normalizeCobrowserZoom 注释）。
// f<1 = 缩小：CSS 布局视口变宽、页面重排、窄面板里看到更多内容。configure() 时从设置回灌。
// Electron 的 zoom 按 origin 存，跨 origin 导航会回默认，所以必须在建窗 + 每次导航后反复应用。
let cobrowserZoom = settings.COBROWSER_ZOOM_DEFAULT;

// ── 快照代数（snapshot generation）─────────────────────────────────────────────
/** 全局单调递增的采样序号。每次 read/query/hover 跑重编号快照就取一个新值存进 win.snapshotGen，
 *  返回给 agent 的 ref 带上它（g<gen>:<n>）。click/type/hover 消费 ref 时校验：gen 不匹配 → 硬报错
 *  「ref 已过期」，把「query/read 重排后旧 ref 静默指向别的元素」从静默错位升级为显式错误。
 *
 *  **为什么全局而非 per-conv/per-window 计数**：两个窗口若各从 1 起算，gen 会撞（winA 的 g2:17 拿到
 *  winB 上校验 gen 相等却指向别的元素 —— 正是要防的静默错位）。全局取号保证任意两次采样的 gen 唯一；
 *  存到 win 上则保证「读 B 不会让 A 的 ref 失效」（A 的 DOM 没被动过）。 */
let snapshotSeq = 0;

const { nextZoom: stepCobrowserZoom, ZOOM_DEFAULT: COBROWSER_ZOOM_DEFAULT_VALUE } = require("./cobrowserZoom");

function getZoomForHost(hostAuxId = "") {
  const auxId = String(hostAuxId || "").trim();
  if (auxId && auxId !== "main") {
    try {
      const auxZoom = Number(auxHostBridge?.getHostZoom?.(auxId));
      if (Number.isFinite(auxZoom) && auxZoom > 0) {
        return settings.normalizeCobrowserZoom(auxZoom);
      }
    } catch (_e) {}
  }
  return cobrowserZoom;
}

function effectiveZoomForWindow(win) {
  if (!win) return cobrowserZoom;
  if (win._deviceEmulation) return 1;
  const hostAuxId = auxHostBridge?.getHostAuxId?.(win.id) || "";
  return getZoomForHost(hostAuxId);
}

/** 把当前宿主窗口的网页显示比例应用到某个窗口的 webContents。纯 webContents API，不需 debugger。 */
function applyZoom(win) {
  try {
    if (win && win.view && win.view.webContents && !win.view.webContents.isDestroyed()) {
      const wc = win.view.webContents;
      // Enforce Chromium per-WebContents isolated zoom mode before applying factor so
      // same-origin pages across main and independent aux windows never sync via HostZoomMap.
      if (typeof wc.setZoomMode === "function") {
        try { wc.setZoomMode("isolated"); } catch (_e) {}
      }
      const hostAuxId = auxHostBridge?.getHostAuxId?.(win.id) || "";
      const targetZoom = win._deviceEmulation ? 1 : getZoomForHost(hostAuxId);
      wc.setZoomFactor(targetZoom);
      win._zoomHostKey = hostAuxId;
    }
  } catch (_e) {}
}

function syncWindowZoom(rawWid) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win) return false;
  applyZoom(win);
  return true;
}

/** 改主窗口全局缩放：归一 → 落盘 → 回灌缓存 → 应用到主窗口托管的所有活窗口（不影响独立辅助窗口）。
 *
 *  缩放档位（ZOOM_LADDER）与步进现在只在渲染层算：⋮ 菜单发的是**绝对目标值**（view.setZoom），
 *  主进程不再从「方向」推档位，故这里不留 ladder。 */
function setCobrowserZoomAll(value) {
  cobrowserZoom = settings.normalizeCobrowserZoom(value);
  try {
    settings.writeWindowCloseSetting({ cobrowserZoom });
  } catch (_e) {}
  for (const [, win] of windows) {
    if (!isAuxHosted(win.id)) applyZoom(win);
  }
  broadcastChromeZoom(""); // 仅当 chrome view 挂在主窗口时同步读数
  // 外壳那份 zoom state 也要跟着走（跨机下拉的读数 / 步进起点）：主窗口改缩放时广播给主窗口。
  try {
    const mw = getMainWindow();
    if (mw && mw.webContents && !mw.webContents.isDestroyed()) {
      mw.webContents.send("browser:zoom", { zoom: cobrowserZoom });
    }
  } catch (_e) {}
  return cobrowserZoom;
}

/** 改指定独立辅助窗口的网页显示缩放比例：仅作用于该辅窗托管的标签，不落盘、不改主窗、不广播主窗。 */
function setAuxHostZoom(auxId, value) {
  const targetAuxId = String(auxId || "").trim();
  if (!targetAuxId || targetAuxId === "main") {
    return setCobrowserZoomAll(value);
  }
  const next = settings.normalizeCobrowserZoom(value);
  try {
    auxHostBridge?.setHostZoom?.(targetAuxId, next);
  } catch (_e) {}
  for (const [, win] of windows) {
    const hostId = auxHostBridge?.getHostAuxId?.(win.id) || "";
    if (hostId === targetAuxId) applyZoom(win);
  }
  broadcastChromeZoom(targetAuxId);
  try {
    auxHostBridge?.onHostZoomChanged?.(targetAuxId, next);
  } catch (_e) {}
  return next;
}

const { BROWSER_PARTITION } = require('./cobrowserSession');
// Stable across executors and installations; only resolve at the navigation boundary.
const HOME_URL = "flops://newtab";

function homePageUrl() {
  // cobrowser-home.html is a standalone bridge document whose sibling script
  // siteIconPresentation.js lives in bridge/ (shipped in both dev and packaged builds).
  return pathToFileURL(path.join(chromeAppRoot(), "bridge", "cobrowser-home.html")).href;
}

// Include pre-neutral default-page entities during the migration/reap grace period.
function isDefaultPageWindow(win) {
  return !!win && (win.special === "newtab" || publicPageUrl(win.view.webContents.getURL()) === HOME_URL);
}

function publicPageUrl(url) {
  return url === homePageUrl() ? HOME_URL : url;
}

// 浏览器状态（cookie / localStorage / IndexedDB）**按执行端共享**：一台机器一个罐子，
// 这台机器上所有对话的浏览器窗口共用 persist:flopsbrowser。
//
// 曾经按对话分罐（persist:flopsbrowser:{convId}），换来对话间的登录隔离。实际代价远大于收益：
// 内建浏览器的定位是「我的浏览器」，人对它的预期就是登录一次到处能用；分罐之后每开一个新对话
// 就是一个全新的匿名浏览器，同一个站点要反复登录，用户感受是「重启后登录态全丢、像无痕浏览」
// （其实没丢，只是留在了上一个对话的罐子里 —— 磁盘上因此堆着一堆各存了一份 bing/msn/linkedin
// 的 Partitions 目录）。真需要多身份隔离，那也该是用户显式选的能力（类似 Chrome profile），
// 而不是隐式跟着对话走。
// 隐藏 = **只挪走，不改尺寸**。
//
// 这里曾经是一个完整矩形 {0,0,1280,800}：隐藏时把 view 整个按这个矩形重设。于是"隐藏"顺手
// 变成了"缩放到 1280×800"，页面被重新布局一次；再显示时又按锚点布局回去。用户看到的就是
// 画面周期性抽搐一下、页内容重排一次又弹回来 —— 而触发隐藏/显示翻转的是渲染层每 15s 轮询
// （devices / serverWindows 换新数组 → routing 换新对象 → 可见性 effect 依赖变化 → React
// 先跑 cleanup 的 setVisible(false) 再跑 body 的 setVisible(true)）。两条 IPC 背靠背，中间
// 偶尔插进一次 layout 就显形，所以是"偶尔抽一下"而不是每次都抖。
//
// 现在只改 x/y 把 view 移出可视区，宽高沿用它当前的值：隐藏不再是一次 resize，页面 layout
// 不被打断，抽搐从根上消失。这对所有隐藏路径都成立，不只是那条轮询链。
const HIDDEN_ORIGIN = { x: -10000, y: -10000 };
// 从没上过屏的窗口没有尺寸可沿用（新建的 WebContentsView bounds 是 0×0）。0×0 视口会让页面
// layout 塌缩，导致 read 元素测量 / click 坐标 / 截图在窗口非前台时全部失效（agent 在聊天页
// 离屏驱动浏览器的主流程），所以给一个体面的初始视口。
const DEFAULT_HIDDEN_SIZE = { width: 1280, height: 800 };

/** 隐藏位的 bounds：移出屏幕，**保持窗口当前宽高**（没有则用默认视口）。 */
function hiddenBoundsFor(win) {
  let w = 0;
  let h = 0;
  try {
    const b = win.view.getBounds();
    w = Number(b && b.width) || 0;
    h = Number(b && b.height) || 0;
  } catch (_e) {}
  if (!(w > 0 && h > 0)) {
    w = DEFAULT_HIDDEN_SIZE.width;
    h = DEFAULT_HIDDEN_SIZE.height;
  }
  return { x: HIDDEN_ORIGIN.x, y: HIDDEN_ORIGIN.y, width: Math.round(w), height: Math.round(h) };
}

// ── 投屏宿主窗口：被远端观看、但本机没在显示的网页，寄养在这里保持合成 ─────────────
//
// **为什么必须有它**：隐藏的 WebContentsView 不再被合成，于是
//   · `Page.startScreencast` 一帧都不推（实测：隐藏后只收到首帧，之后 2s 零帧）；
//   · `Page.captureScreenshot` 每次要 **~1075ms**（可见时 ~75ms）——Chromium 等不到新合成帧，
//     每次都走"强制取一帧"的慢路，这正是跨机看画面只有 ~1fps 的真因（不是轮询间隔）。
// 实测过的四种隐藏形态（setVisible(false) / bounds 挪到 -10000 / 整窗 hide / 最小化）全军覆没，
// 只有两种仍满速合成：view 被另一个 view 完全盖住（92fps）、**整窗挪到桌面之外**（92fps）。
// 取后者：开一个 show 但坐标在桌面外的 BrowserWindow，把被观看的 view 临时 reparent 进去。
// reparent 实测 0ms、webContents 不重建、页面 JS 状态与 URL 原样（见 docs 第十九节）。
const CAST_HOST_POS = { x: -12000, y: 0 };
let castHostWin = null;
/** 寄养在投屏宿主里的窗口 id 集合。 */
const castHosted = new Set();

function ensureCastHostWindow() {
  if (castHostWin && !castHostWin.isDestroyed()) return castHostWin;
  const isMac = process.platform === "darwin";
  castHostWin = new BrowserWindow({
    x: CAST_HOST_POS.x,
    y: CAST_HOST_POS.y,
    width: DEFAULT_HIDDEN_SIZE.width,
    height: DEFAULT_HIDDEN_SIZE.height,
    // show 必须为真（hide/最小化都会断掉合成），但不要抢焦点、不进任务栏/窗口菜单。
    // macOS AppKit 会把 showInactive 拉回主屏，并把 setPosition(-12000, 0) clamp 到屏左缘露出 ~40px；
    // 在 macOS 启用 opacity: 0 + hiddenInMissionControl: true（跨平台加 hasShadow: false / 禁最大化最小化全屏），
    // 实测 Page.startScreencast 满速、Page.captureScreenshot / capturePage 与 CDP 键鼠命中均正常，且全程不可见无露边。
    show: false,
    focusable: false,
    skipTaskbar: true,
    frame: false,
    transparent: false,
    hasShadow: false,
    fullscreenable: false,
    minimizable: false,
    maximizable: false,
    ...(isMac ? { opacity: 0, hiddenInMissionControl: true } : {}),
    webPreferences: { offscreen: false, backgroundThrottling: false },
  });
  try {
    castHostWin.setIgnoreMouseEvents(true);
    if (isMac) {
      if (typeof castHostWin.setOpacity === "function") castHostWin.setOpacity(0);
      if (typeof castHostWin.excludedFromShownWindowsMenu === "boolean") {
        castHostWin.excludedFromShownWindowsMenu = true;
      }
    }
  } catch (_e) {}
  // showInactive 而不是 show：前者不激活、不抢前台，但窗口是"可见"的，合成照跑。
  try {
    castHostWin.showInactive();
    castHostWin.setPosition(CAST_HOST_POS.x, CAST_HOST_POS.y);
  } catch (_e) {}
  const host = castHostWin;
  host.on("closed", () => {
    if (castHostWin !== host) return;
    castHostWin = null;
    for (const wid of castHosted) {
      const win = windows.get(wid);
      if (win) {
        win._castHosted = false;
        logView("cast-host-closed", { wid, host: host.id });
        scheduleMountRetry(win);
      }
    }
    castHosted.clear();
  });
  return castHostWin;
}

/** 这个 BrowserWindow 是不是投屏宿主？——main.js 的"隐藏所有窗口""有没有可见窗口"要排除它。 */
function isCastHostWindow(w) {
  return htmlFullscreen.isHost(w) || videoCodec.isCodecWindow(w) || !!(w && castHostWin && !castHostWin.isDestroyed() && w === castHostWin);
}

function destroyCastHostIfIdle() {
  if (!castHostWin || castHostWin.isDestroyed() || castHosted.size) return;
  const w = castHostWin;
  castHostWin = null;
  try {
    w.destroy();
  } catch (_e) {}
}

function viewAttached(host, view) {
  return !!host && !host.isDestroyed() && host.contentView.children.includes(view);
}

let embeddedPrivateBrowser = null;
let auxHostBridge = null;
function setAuxHostBridge(bridge) {
  auxHostBridge = bridge && typeof bridge === "object" ? bridge : null;
}
function getAuxPresentation(wid) {
  try {
    return auxHostBridge?.getPresentation?.(wid) || null;
  } catch (_e) {
    return null;
  }
}
function isAuxHosted(wid) {
  try {
    return Boolean(auxHostBridge?.isHosted?.(wid));
  } catch (_e) {
    return false;
  }
}
/**
 * N1 recovery helper: if an authoritative server close/delete already mutated or removed
 * `win.sharedTabId` on the server, yet the live `WebContentsView` must be preserved
 * (for example, the user dragged/reclaimed the tab back to the main window while the
 * close POST was in flight), detach the window from the dead cloud identity and mark it
 * as an unsynced local-only window (`sharedTabId = ""`, `_localOnly = true`, `_syncedAt = 0`).
 *
 * Without this, main window's `CobrowserPane.jsx` skips any local tab carrying a non-empty
 * `sharedTabId` (`if (t.sharedTabId) continue;`), turning the reclaimed live page invisible.
 */
function preserveRescuedLocalWindowAfterServerDelete(win, targetConv, closedSharedTab = null) {
  if (!win) return;
  if (win.sharedTabId) {
    win.sharedTabId = "";
    win.sharedGeneration = 0;
    win.sharedCanonicalRevision = 0;
    win.sharedCanonicalUrl = "";
    win.instanceId = "";
  }
  win._localOnly = true;
  win._syncedAt = 0;
  applyBounds();
  broadcastConvState(targetConv, closedSharedTab ? { closedSharedTab } : undefined);
}

/**
 * Unified aux-window tab close (`×` button on Layer-2 webpage tabs & Layer-1 conv tabs).
 *
 * Strictly matches main window's actual production close semantics (`CobrowserPane.jsx`
 * `deleteSharedTabs` / `closeOne` / `tab.close` + `destroyWindow`):
 *  - Ordinary webpages, pages containing iframes, pages currently loading, pages with
 *    CDP unavailable, and pages with harmless or non-modal listeners close directly
 *    without aux-only pre-check blocks or extra confirmation modals.
 *  - `shared_tabs_v2` (single-device and multi-device) calls `POST /api/cobrowser/shared_tabs/delete_batch`
 *    directly on `×`, matching `CobrowserPane.jsx`'s `onClose={() => void deleteSharedTabs([shared], ...)}`.
 *  - Published default tabs & synced legacy v1 tabs call `POST /api/cobrowser/windows/close`
 *    (tolerating 403 as already removed and honoring `action === "unshared"`).
 *  - Unpublished local default tabs & local-only/standalone tabs close locally without server POST.
 *  - Server failures (500 / network error / timeout / malformed non-JSON / `ok: false`) NEVER
 *    destroy the live `WebContentsView` and keep the page visibly mounted with honest error reporting.
 *  - N2 mid-flight drag/reclaim protection: checks `hostAuxId` BOTH before mutating POST (zero POST
 *    if moved during preflight GET) AND after POST completes (never destroys a transferred page;
 *    runs N1 `preserveRescuedLocalWindowAfterServerDelete` so the reclaimed page stays visible in main).
 */
async function closeAuxTab(rawWid, ownerConversationId = "") {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win) return { ok: false, blocked: true, reason: "window_not_found", userMessage: "未找到待关闭的标签页。" };
  if (win._auxCloseInFlight) {
    return { ok: false, blocked: true, reason: "close_in_progress", userMessage: "该标签页正在关闭中。" };
  }

  win._auxCloseInFlight = true;
  const entryAuxId = (() => {
    try { return String(auxHostBridge?.getHostAuxId?.(wid) || ""); } catch (_e) { return ""; }
  })();

  try {
    const targetConv = groupKeyOf(ownerConversationId || win.ownerConversationId);
    const wc = win.view && win.view.webContents;

    const hasSharedIdentity = Boolean(win.sharedTabId);
    const isPublishedNewtab = Boolean(isNewtabId(wid) && !pendingNewtabPublications.has(wid) && win._syncedAt);
    const isSyncedLegacy = Boolean(
      !hasSharedIdentity &&
      !isNewtabId(wid) &&
      !win._localOnly &&
      targetConv !== GLOBAL_GROUP &&
      win._syncedAt &&
      syncEnabled(),
    );

    const checkStillHostedInSameAux = () => {
      if (getWindow(wid) !== win) return false;
      if (!isAuxHosted(wid)) return false;
      if (entryAuxId) {
        try {
          const curAuxId = String(auxHostBridge?.getHostAuxId?.(wid) || "");
          if (curAuxId !== entryAuxId) return false;
        } catch (_e) {
          return false;
        }
      }
      return true;
    };

    let closedSharedTab = null;
    let serverUnsharedOnly = false;
    let serverMutated = false;
    let shouldForgetLegacy = false;

    if (hasSharedIdentity) {
      if (!syncEnabled() || !selfExecutorId) {
        applyBounds();
        return {
          ok: false,
          blocked: true,
          reason: "server_sync_unavailable",
          userMessage: "删除共享标签失败：缺少连接信息，已保留页面。",
        };
      }
      const base = String(serverSync.baseUrl || "").replace(/\/+$/, "");
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` };
      let sharedRow = null;
      try {
        const listRes = await businessFetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(targetConv)}`, {
          headers: { Authorization: headers.Authorization },
          signal: AbortSignal.timeout(5000),
        });
        if (!listRes.ok) {
          throw new Error(`HTTP ${listRes.status}`);
        }
        let listData = null;
        try { listData = await listRes.json(); } catch (_e) { listData = null; }
        if (!listData || typeof listData !== "object" || !Array.isArray(listData.shared_tabs)) {
          throw new Error("invalid_server_response");
        }
        sharedRow = listData.shared_tabs.find((r) => r && String(r.shared_tab_id || "") === String(win.sharedTabId)) || null;
      } catch (err) {
        applyBounds();
        return {
          ok: false,
          blocked: true,
          reason: "server_close_failed",
          error: String(err?.message || err),
          userMessage: "删除共享标签失败（网络或服务器未接受请求），已保留页面。",
        };
      }

      // N2 check #1: if tab was dragged/reclaimed during preflight GET, abort with zero server POST.
      if (!checkStillHostedInSameAux()) {
        applyBounds();
        return {
          ok: false,
          blocked: true,
          serverMutated: false,
          reason: "close_cancelled_moved",
          userMessage: "该标签页已离开此辅助窗口，已取消关闭并保留页面。",
        };
      }

      if (!sharedRow) {
        // Already deleted on server (e.g. concurrent close on another device).
        closedSharedTab = {
          sharedTabId: String(win.sharedTabId),
          generation: Number(win.sharedGeneration || 0),
          mode: "deleted",
        };
        serverMutated = true;
      } else {
        const effectiveGen = Number(sharedRow.generation || win.sharedGeneration || 0);
        try {
          const delRes = await businessFetch(`${base}/api/cobrowser/shared_tabs/delete_batch`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              conversation_id: targetConv,
              targets: [{ shared_tab_id: win.sharedTabId, generation: effectiveGen }],
            }),
            signal: AbortSignal.timeout(5000),
          });
          let delData = null;
          let validJson = false;
          try {
            delData = await delRes.json();
            validJson = delData !== null && typeof delData === "object";
          } catch (_e) {
            validJson = false;
          }
          if (!delRes.ok || !validJson || delData.ok === false) {
            throw new Error(String(delData?.detail || delData?.error || (!delRes.ok ? `HTTP ${delRes.status}` : "invalid_server_response")));
          }
          const convObj = convs.get(targetConv);
          if (convObj && delData.shared_selection && typeof delData.shared_selection === "object") {
            convObj._sharedSelection = delData.shared_selection;
          }
          closedSharedTab = {
            sharedTabId: String(win.sharedTabId),
            generation: effectiveGen,
            mode: "deleted",
          };
          serverMutated = true;
        } catch (err) {
          applyBounds();
          return {
            ok: false,
            blocked: true,
            reason: "server_close_failed",
            error: String(err?.message || err),
            userMessage: "删除共享标签失败（网络或服务器未接受请求），已保留页面。",
          };
        }
      }
    } else if (isNewtabId(wid)) {
      const pending = pendingNewtabPublications.get(wid);
      if (pending || !win._syncedAt) {
        if (pending) pending.cancelled = true;
      } else {
        if (!syncEnabled()) {
          applyBounds();
          return {
            ok: false,
            blocked: true,
            reason: "server_sync_unavailable",
            userMessage: "无法连接默认页的服务端记录，已保留页面。",
          };
        }
        if (!checkStillHostedInSameAux()) {
          applyBounds();
          return {
            ok: false,
            blocked: true,
            serverMutated: false,
            reason: "close_cancelled_moved",
            userMessage: "该标签页已离开此辅助窗口，已取消关闭并保留页面。",
          };
        }
        try {
          const base = String(serverSync.baseUrl || "").replace(/\/+$/, "");
          const res = await businessFetch(`${base}/api/cobrowser/windows/close`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` },
            body: JSON.stringify({ conversation_id: targetConv, window_id: wid }),
            signal: AbortSignal.timeout(5000),
          });
          if (res.status !== 403 && !res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          serverMutated = true;
        } catch (err) {
          applyBounds();
          return {
            ok: false,
            blocked: true,
            reason: "server_close_failed",
            error: String(err?.message || err),
            userMessage: "关闭默认页失败（网络或服务器未接受请求），已保留页面。",
          };
        }
      }
    } else if (isSyncedLegacy) {
      if (!checkStillHostedInSameAux()) {
        applyBounds();
        return {
          ok: false,
          blocked: true,
          serverMutated: false,
          reason: "close_cancelled_moved",
          userMessage: "该标签页已离开此辅助窗口，已取消关闭并保留页面。",
        };
      }
      try {
        const base = String(serverSync.baseUrl || "").replace(/\/+$/, "");
        const res = await businessFetch(`${base}/api/cobrowser/windows/close`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` },
          body: JSON.stringify({ conversation_id: targetConv, window_id: globalWindowId(wid) }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.status !== 403 && !res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        let data = null;
        if (res.status !== 403) {
          try { data = await res.json(); } catch (_e) { throw new Error("invalid_server_response"); }
          if (data !== null && typeof data === "object" && data.ok === false) {
            throw new Error(String(data.detail || data.error || "close_rejected"));
          }
        }
        if (String(data?.action || "") === "unshared") {
          serverUnsharedOnly = true;
        }
        serverMutated = true;
      } catch (err) {
        applyBounds();
        return {
          ok: false,
          blocked: true,
          reason: "server_close_failed",
          error: String(err?.message || err),
          userMessage: "关闭标签页失败（网络或服务器未接受请求），已保留页面。",
        };
      }
    } else {
      shouldForgetLegacy = !win._localOnly && !isNewtabId(wid);
    }

    // N2 check #2: if the user dragged/reclaimed the tab out of this aux window while the
    // server POST was in flight, NEVER destroy the transferred live WebContentsView!
    // Apply N1 recovery so the transferred page remains visible in main window's tab bar.
    if (!checkStillHostedInSameAux()) {
      if (serverMutated && getWindow(wid) === win && (!wc || !wc.isDestroyed())) {
        preserveRescuedLocalWindowAfterServerDelete(win, targetConv, closedSharedTab);
      } else {
        applyBounds();
      }
      return {
        ok: false,
        blocked: true,
        serverMutated,
        reason: "close_cancelled_moved",
        userMessage: serverMutated
          ? "关闭请求提交期间标签页已移出此窗口，已保留活体页面未关闭（原云端记录已同步移除）。"
          : "该标签页已离开此辅助窗口，已取消关闭并保留页面。",
      };
    }

    if (win._sharedClaimTimer) {
      clearTimeout(win._sharedClaimTimer);
      win._sharedClaimTimer = null;
    }
    if (win._backgroundClaimTimer) {
      clearTimeout(win._backgroundClaimTimer);
      win._backgroundClaimTimer = null;
    }

    const conv = convs.get(targetConv);
    if (conv) {
      const wasActive = conv.activeWindowId === wid;
      const nextActive = wasActive ? fallbackActiveWindowId(conv, wid) : null;
      conv.windowIds = conv.windowIds.filter((x) => x !== wid);
      if (wasActive) {
        conv.activeWindowId = nextActive;
        if (!nextActive) conv._presentationSource = "user";
      }
      if (conv.agentWindowId === wid) conv.agentWindowId = null;
      touchConv(targetConv);
    }
    win.sharedWith.delete(targetConv);

    if (!serverUnsharedOnly && !convsReferencingWindow(wid).length) {
      // Exact same entity teardown as main window's sharedtab.reap / window.reap / tab.close.
      destroyWindow(wid, { forget: shouldForgetLegacy });
    } else {
      applyBounds();
      if (!hasSharedIdentity) markWindowDirty(wid);
      if (auxHostBridge) {
        try { auxHostBridge.onWindowDestroyed?.(wid, targetConv); } catch (_e) {}
      }
    }
    broadcastConvState(targetConv, closedSharedTab ? { closedSharedTab } : undefined);
    return {
      ok: true,
      closed: true,
      id: wid,
      ownerConversationId: targetConv,
      ...(closedSharedTab ? { sharedCloseMode: closedSharedTab.mode, sharedTabId: closedSharedTab.sharedTabId } : {}),
    };
  } finally {
    if (win) win._auxCloseInFlight = false;
  }
}

function getAuxWindowSummary(rawWid) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win || !win.view || !win.view.webContents || win.view.webContents.isDestroyed()) return null;
  const wc = win.view.webContents;
  let canGoBack = false;
  let canGoForward = false;
  let liveUrl = win.url || "";
  let liveTitle = win.title || "";
  let loading = Boolean(win.documentLoading);
  try {
    canGoBack = Boolean(wc.navigationHistory?.canGoBack?.());
    canGoForward = Boolean(wc.navigationHistory?.canGoForward?.());
    liveUrl = publicPageUrl(wc.getURL() || win.url || "");
    liveTitle = wc.getTitle() || win.title || "";
    loading = loading || wc.isLoading() || wc.isLoadingMainFrame();
  } catch (_e) {}
  const navSnap = win.navigation?.snapshot?.() || null;
  const navError = navigationOverlay(navSnap)
    ? {
        failed: true,
        crashed: navSnap?.status === "crashed" || navSnap?.error?.category === "crash",
        errorCode: String(navSnap?.error?.code || ""),
        errorDescription: String(
          (navSnap?.status === "crashed" && navSnap?.error?.reason
            ? `渲染进程异常退出 (${navSnap.error.reason})`
            : "") ||
          navSnap?.error?.reason ||
          navSnap?.error?.code ||
          "页面加载失败或渲染异常",
        ),
        url: String(navSnap?.requestedUrl || navSnap?.finalUrl || liveUrl || ""),
      }
    : null;
  return {
    id: win.id,
    globalId: globalWindowId(win.id),
    ownerConversationId: groupKeyOf(win.ownerConversationId),
    sharedTabId: win.sharedTabId || "",
    sharedGeneration: Number(win.sharedGeneration || 0),
    instanceId: win.instanceId || "",
    executorId: win.executorId || selfExecutorId || "",
    metaSyncedAt: Number(win._syncedAt || 0),
    awaitingSharedClaim: Boolean(win._awaitingSharedClaim),
    iconScopeRevoked: Boolean(win._iconScopeRevoked),
    isPrivate: false,
    special: win.special || "",
    localOnly: Boolean(win._localOnly),
    title: liveTitle,
    url: navigationAddress(navSnap, liveUrl) || liveUrl,
    loading,
    canGoBack,
    canGoForward,
    faviconUrls: Array.isArray(win.faviconUrls) ? win.faviconUrls.slice() : [],
    iconScopeEpoch: win._iconScopeEpoch || 0,
    iconDocSeq: win._iconDocGen || 0,
    pendingDialog: win.pendingDialog || null,
    pendingShowDocument: win.pendingShowDocument || null,
    navigationError: navError,
    devtoolsOpen: isWindowDevToolsOpen(win),
    live: true,
  };
}
function isWindowAuxEligible(rawWid) {
  const wid = normalizeObjectId(rawWid);
  if (!wid) {
    return { ok: false, blockedReason: "缺少浏览器标签标识，无法无损迁移。" };
  }
  const win = getWindow(wid);
  if (!win || !win.view || !win.view.webContents || win.view.webContents.isDestroyed()) {
    return {
      ok: false,
      blockedReason: "该标签页目前没有本机存活的浏览器实例（可能处于休眠态或位于远端设备），已阻止拖出以避免重建丢失上下文。",
    };
  }
  if (win._iconScopeRevoked) {
    return {
      ok: false,
      blockedReason: "该标签页归属的登录会话已变更，已阻止跨窗迁移以保护账号隔离。",
    };
  }
  if (isDefaultPageWindow(win) && !win.sharedTabId) {
    return {
      ok: false,
      blockedReason: "空白默认新标签页没有需要保留的网页状态，请先打开具体网址后再移入独立辅助窗口。",
    };
  }
  return { ok: true, summary: getAuxWindowSummary(wid) };
}

/**
 * R-B2: Collect ALL live, non-revoked CoBrowser item identity keys currently open
 * in EITHER the main window OR any auxiliary window, so delayed restart restoration
 * NEVER duplicates or steals a webpage the user already opened in the main window!
 */
function getAllLiveItemKeys() {
  const keys = new Set();
  for (const win of windows.values()) {
    if (!win || !win.view?.webContents || win.view.webContents.isDestroyed()) continue;
    if (win._iconScopeRevoked) continue;
    const objId = normalizeObjectId(win.id);
    if (objId) {
      keys.add(`item_id:${objId}`);
      if (!isLegacyWindowId(objId) && !isNewtabId(objId)) {
        keys.add(`legacy_v1:${objId}`);
        const gid = globalWindowId(objId);
        if (gid && !isNewtabId(gid)) {
          const digest = crypto.createHash("sha256").update(gid, "utf8").digest("hex").slice(0, 24);
          keys.add(`shared_v2:stab-legacy-${digest}`);
        }
      }
    }
    if (win.sharedTabId) {
      keys.add(`shared_v2:${String(win.sharedTabId).trim()}`);
    }
    const instId = normalizeObjectId(win.instanceId);
    if (instId) {
      keys.add(`instance_id:${instId}`);
      keys.add(`item_id:${instId}`);
    }
  }
  return keys;
}

/**
 * Strictly local materialization for a verified aux tab during restart restoration.
 * NEVER calls `/shared_tabs/open`, `/shared_tabs/instances/open`, `/shared_tabs/select`,
 * `/windows/open`, or `/windows/sync`; reuses already-aux-hosted views 1:1 and NEVER
 * steals a webpage that is already live in the main window (R-B2)!
 */
function materializeRestoredAuxTab(resolvedItem, { initialZoomFactor = null } = {}) {
  if (!resolvedItem || typeof resolvedItem !== "object") {
    return { ok: false, reason: "invalid_item" };
  }
  const ownerConvId = groupKeyOf(resolvedItem.ownerConversationId);
  if (!ownerConvId || ownerConvId === GLOBAL_GROUP) {
    return { ok: false, reason: "invalid_owner_conversation" };
  }
  const storageKind = String(resolvedItem.storageKind || "").trim();
  const zoom = Number.isFinite(Number(initialZoomFactor)) && Number(initialZoomFactor) > 0
    ? settings.normalizeCobrowserZoom(initialZoomFactor)
    : null;

  let win = null;
  if (storageKind === "shared_v2") {
    const tabId = String(resolvedItem.sharedTabId || "").trim();
    const generation = Math.floor(Number(resolvedItem.sharedGeneration) || 0);
    const canonicalRevision = Math.floor(Number(resolvedItem.sharedCanonicalRevision) || 0);
    const instanceId = String(resolvedItem.instanceId || "").trim();
    const targetUrl = String(resolvedItem.url || HOME_URL).trim() || HOME_URL;
    if (!tabId) return { ok: false, reason: "missing_shared_identity" };

    // 1:1 check against existing views; retire revoked prior-account views first,
    // and NEVER steal a view that is already live in the main window (R-B2)!
    const existingByShared = [...windows.values()].find(
      (w) => w && w.sharedTabId === tabId && !w.view?.webContents?.isDestroyed?.(),
    ) || null;
    if (existingByShared && existingByShared._iconScopeRevoked) {
      destroyWindow(existingByShared.id, { forget: false });
    } else if (existingByShared) {
      if (!isAuxHosted(existingByShared.id)) {
        return { ok: false, skipped: true, reason: "already_live_in_main" };
      }
      win = existingByShared;
    }
    if (!win && instanceId) {
      const byInst = getWindow(normalizeObjectId(instanceId));
      if (byInst && !byInst.view?.webContents?.isDestroyed?.()) {
        if (byInst._iconScopeRevoked) destroyWindow(byInst.id, { forget: false });
        else if (!isAuxHosted(byInst.id)) return { ok: false, skipped: true, reason: "already_live_in_main" };
        else win = byInst;
      }
    }

    if (!win) {
      if (resolvedItem.isNewtab || normalizeUrl(targetUrl) === homePageUrl()) {
        const presetId = isNewtabId(resolvedItem.itemId)
          ? resolvedItem.itemId
          : `newtab-${crypto.randomBytes(8).toString("hex")}`;
        win = createWindow({
          ownerConvId,
          url: HOME_URL,
          passive: false,
          id: presetId,
          suppressLegacySync: true,
          initialZoomFactor: zoom,
        });
        win._syncedAt = 0;
        win.sharedTabId = tabId;
        win.sharedGeneration = generation;
        win.sharedCanonicalRevision = canonicalRevision;
        win.sharedCanonicalUrl = HOME_URL;
      } else {
        const objId = normalizeObjectId(instanceId || resolvedItem.itemId);
        if (!objId || isLegacyWindowId(objId)) return { ok: false, reason: "invalid_shared_instance_id" };
        win = ensureSession(objId, {
          ownerConvId,
          url: targetUrl,
          title: String(resolvedItem.title || ""),
          sharedTabId: tabId,
          sharedGeneration: generation,
          sharedCanonicalRevision: canonicalRevision,
          sharedCanonicalUrl: targetUrl,
          instanceId,
          initialZoomFactor: zoom,
        });
      }
    }
    attachWindowToConv(ownerConvId, win.id, { active: false, origin: "user" });
    syncDirty.delete(win.id);
    broadcastConvState(ownerConvId);
    return { ok: true, itemId: win.id, summary: getAuxWindowSummary(win.id) };
  }

  if (storageKind === "legacy_v1") {
    const rawId = String(resolvedItem.windowId || resolvedItem.itemId || "").trim();
    const objId = normalizeObjectId(rawId);
    if (!objId || isLegacyWindowId(objId)) return { ok: false, reason: "invalid_legacy_id" };
    const existingV1 = getWindow(objId);
    if (existingV1 && !existingV1.view?.webContents?.isDestroyed?.()) {
      if (existingV1._iconScopeRevoked) {
        destroyWindow(existingV1.id, { forget: false });
      } else if (!isAuxHosted(existingV1.id)) {
        return { ok: false, skipped: true, reason: "already_live_in_main" };
      }
    }
    const targetUrl = String(resolvedItem.url || HOME_URL).trim() || HOME_URL;
    win = ensureSession(objId, {
      ownerConvId,
      url: targetUrl,
      title: String(resolvedItem.title || ""),
      initialZoomFactor: zoom,
    });
    if (!win._syncedAt) win._syncedAt = nowMs();
    attachWindowToConv(ownerConvId, win.id, { active: false, origin: "user" });
    syncDirty.delete(win.id);
    broadcastConvState(ownerConvId);
    return { ok: true, itemId: win.id, summary: getAuxWindowSummary(win.id) };
  }

  if (storageKind === "local_newtab") {
    const presetId = isNewtabId(resolvedItem.itemId)
      ? resolvedItem.itemId
      : `newtab-${crypto.randomBytes(8).toString("hex")}`;
    win = getWindow(presetId);
    if (win && !win.view?.webContents?.isDestroyed?.()) {
      if (win._iconScopeRevoked) {
        destroyWindow(win.id, { forget: false });
        win = null;
      } else if (!isAuxHosted(win.id)) {
        return { ok: false, skipped: true, reason: "already_live_in_main" };
      }
    } else if (win) {
      win = null;
    }
    if (!win) {
      win = createWindow({
        ownerConvId,
        url: HOME_URL,
        passive: false,
        id: presetId,
        suppressLegacySync: true,
        initialZoomFactor: zoom,
      });
      win._syncedAt = 0;
    }
    attachWindowToConv(ownerConvId, win.id, { active: false, origin: "user" });
    syncDirty.delete(win.id);
    broadcastConvState(ownerConvId);
    return { ok: true, itemId: win.id, summary: getAuxWindowSummary(win.id) };
  }

  if (storageKind === "unsynced_local_page") {
    const objId = normalizeObjectId(resolvedItem.itemId);
    const targetUrl = String(resolvedItem.url || resolvedItem.localUrl || "").trim();
    if (!objId || isLegacyWindowId(objId) || !/^https?:\/\//i.test(targetUrl)) {
      return { ok: false, reason: "invalid_unsynced_local_page" };
    }
    const existingUnsynced = getWindow(objId);
    if (existingUnsynced && !existingUnsynced.view?.webContents?.isDestroyed?.()) {
      if (existingUnsynced._iconScopeRevoked) {
        destroyWindow(existingUnsynced.id, { forget: false });
      } else if (!isAuxHosted(existingUnsynced.id)) {
        return { ok: false, skipped: true, reason: "already_live_in_main" };
      }
    }
    win = ensureSession(objId, {
      ownerConvId,
      url: targetUrl,
      title: "",
      initialZoomFactor: zoom,
    });
    attachWindowToConv(ownerConvId, win.id, { active: false, origin: "user" });
    syncDirty.delete(win.id);
    broadcastConvState(ownerConvId);
    return { ok: true, itemId: win.id, summary: getAuxWindowSummary(win.id) };
  }

  return { ok: false, reason: "unsupported_storage_kind" };
}
/**
 * Fail-closed viewport still capture strictly for an aux-hosted live CoBrowser page.
 * Mirrors main-window `view.viewportStill` while enforcing account-scope isolation,
 * non-revoked session, non-WebAuthn/non-navOverlay guards BOTH before and after capture.
 */
async function captureAuxViewportStill(rawWid) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  const checkEligible = () => {
    if (!win || windows.get(win.id) !== win) return false;
    if (!win.view || !win.view.webContents || win.view.webContents.isDestroyed()) return false;
    if (!isAuxHosted(win.id)) return false;
    if (win._iconScopeRevoked) return false;
    if (groupKeyOf(win.ownerConversationId) !== GLOBAL_GROUP) {
      if (getIconAccountScope() === "signed-out") return false;
      if (win._ownerIconScopeEpoch && win._ownerIconScopeEpoch !== getIconAccountScopeEpoch()) return false;
    }
    if (navigationOverlay(win.navigation?.snapshot())) return false;
    if (lastWebAuthnWaiting?.windowId && lastWebAuthnWaiting.windowId === wid) return false;
    return true;
  };
  if (!checkEligible()) return null;
  if (win.pendingDialog && win._dialogStill) {
    return win._dialogStill;
  }
  const still = await captureViewportStill(win);
  if (!still || !checkEligible()) return null;
  return still;
}

async function captureAuxPreviewSnapshot(rawWid, timeoutMs = 180) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win || !win.view || !win.view.webContents || win.view.webContents.isDestroyed()) return null;
  // Fail-closed privacy guard: never capture revoked-account pages, active JS dialogs,
  // pending showDocument confirmations, or active WebAuthn/passkey prompts.
  if (win._iconScopeRevoked) return null;
  if (win.pendingDialog || win.pendingShowDocument) return null;
  if (lastWebAuthnWaiting?.windowId && lastWebAuthnWaiting.windowId === wid) return null;
  if (navigationOverlay(win.navigation?.snapshot())) return null;
  const sequence = win.navigation?.snapshot()?.sequence;
  const limitMs = Math.max(40, Math.min(1000, Number(timeoutMs) || 180));
  try {
    const img = await Promise.race([
      win.view.webContents.capturePage(),
      waitMs(limitMs).then(() => null),
    ]);
    if (!img || img.isEmpty()) return null;
    if (
      win._iconScopeRevoked ||
      win.pendingDialog ||
      win.pendingShowDocument ||
      (lastWebAuthnWaiting?.windowId && lastWebAuthnWaiting.windowId === wid) ||
      navigationOverlay(win.navigation?.snapshot()) ||
      sequence !== win.navigation?.snapshot()?.sequence
    ) {
      return null;
    }
    return "data:image/jpeg;base64," + img.toJPEG(68).toString("base64");
  } catch (_e) {
    return null;
  }
}

async function resolveAuxPreviewFavicon(rawWid, { dark = false } = {}) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win) return null;
  const scopeEpoch = getIconAccountScopeEpoch();
  if (
    win._iconScopeRevoked ||
    getIconAccountScope() === "signed-out" ||
    win._ownerIconScopeEpoch !== scopeEpoch ||
    win._iconScopeEpoch !== scopeEpoch
  ) {
    return null;
  }
  const pageUrl = publicPageUrl(win._faviconPageUrl || win.url || "");
  if (!pageUrl) return null;
  try {
    const cached = await iconAsset({
      pageUrl,
      dark: Boolean(dark),
      purpose: "tab",
      cacheOnly: true,
    });
    const firstCached = cached?.candidates?.find(
      (c) => typeof c?.data === "string" && c.data.startsWith("data:image/"),
    );
    if (firstCached) return firstCached.data;
  } catch (_e) {}
  return null;
}

function resolveSafeAuxNavUrl(rawInput) {
  const s = String(rawInput || "").trim();
  if (!s) return { ok: false, error: "empty_url" };
  if (typeof isInternalManagementUrl === "function" && isInternalManagementUrl(s)) {
    return { ok: false, error: "internal_management_url_disallowed" };
  }
  if (/^https?:\/\//i.test(s)) {
    try {
      const parsed = new URL(s);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "disallowed_protocol" };
      }
      return { ok: true, url: parsed.toString() };
    } catch (_e) {
      return { ok: false, error: "invalid_url" };
    }
  }
  // Check bare host[:port][/path] BEFORE generic scheme regex so inputs like
  // `localhost:3000` or `example.com:8080/api` are not misclassified as schemes.
  if (
    !/\s/.test(s) &&
    /^(localhost(?::\d{1,5})?|(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?|\[[0-9a-fA-F:]+\](?::\d{1,5})?|[^/:@\s]+\.[^/:@\s]+(?::\d{1,5})?)(\/.*|\?.*|#.*)?$/i.test(s)
  ) {
    const scheme = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?([/?#]|$)/i.test(s) ? "http://" : "https://";
    try {
      const parsed = new URL(`${scheme}${s}`);
      return { ok: true, url: parsed.toString() };
    } catch (_e) {
      return { ok: false, error: "invalid_url" };
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
    return { ok: false, error: "disallowed_protocol" };
  }
  return { ok: true, url: `https://www.bing.com/search?q=${encodeURIComponent(s)}` };
}
async function operateAuxWindow(rawWid, action, args = {}) {
  const wid = normalizeObjectId(rawWid);
  const win = getWindow(wid);
  if (!win || !win.view || !win.view.webContents || win.view.webContents.isDestroyed()) {
    return { ok: false, error: "window_not_live" };
  }
  const wc = win.view.webContents;
  try {
    switch (String(action || "")) {
      case "back":
        if (wc.navigationHistory?.canGoBack?.()) {
          grantIconProductNavigation(win, { source: "back" });
          if (win.sharedTabId) {
            win._sharedGestureBudget = true;
            win._sharedGestureAt = nowMs();
          }
          wc.navigationHistory.goBack();
        }
        return { ok: true };
      case "forward":
        if (wc.navigationHistory?.canGoForward?.()) {
          grantIconProductNavigation(win, { source: "forward" });
          if (win.sharedTabId) {
            win._sharedGestureBudget = true;
            win._sharedGestureAt = nowMs();
          }
          wc.navigationHistory.goForward();
        }
        return { ok: true };
      case "reload":
        reloadPage(win, Boolean(args?.hard));
        return { ok: true };
      case "stop":
        wc.stop();
        return { ok: true };
      case "navigate": {
        const rawUrl = String(args?.url || "").trim();
        const checked = resolveSafeAuxNavUrl(rawUrl);
        if (!checked.ok) return checked;
        if (win.sharedTabId) {
          win._sharedGestureBudget = true;
          win._sharedGestureAt = nowMs();
          promoteSharedDefaultWindow(win);
          void publishSharedCanonicalFromGesture(win, checked.url);
        }
        grantIconProductNavigation(win, { expectedUrl: checked.url, source: "aux-addressbar" });
        await requestNavigation(win, checked.url, { origin: "user" });
        return { ok: true, url: checked.url };
      }
      case "devtools":
        toggleWindowDevTools(win);
        return { ok: true, devtoolsOpen: isWindowDevToolsOpen(win) };
      case "focus":
        wc.focus();
        return { ok: true };
      case "dialog.answer": {
        if (!win.pendingDialog || !win.dialogs) return { ok: false, error: "no_pending_dialog" };
        const reqId = String(args?.requestId || win.pendingDialog.requestId || "");
        const answered = win.dialogs.answer({
          requestId: reqId,
          accept: Boolean(args?.accept),
          promptText: args?.promptText,
          reason: "answer",
        });
        applyBounds();
        return { ok: Boolean(answered) };
      }
      default:
        return { ok: false, error: "unsupported_action" };
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}
function pageBounds(win, bounds, reason) {
  // Delayed ordinary mount/recovery callbacks must not cover a private surface.
  // Off-screen casting retains its own geometry and ordinary capture target.
  if (embeddedPrivateBrowser?.blocksOrdinary() && !win._castHosted && !isAuxHosted(win.id)) bounds = hiddenBoundsFor(win);
  const before = win.view.getBounds();
  try { win.view.setBounds(bounds); }
  catch (error) {
    logView("bounds-failed", { wid: win.id, bounds, reason, error: String(error?.message || error) });
    throw error;
  }
  const changed = Object.keys(bounds).some(k => before[k] !== bounds[k]);
  if (changed) {
    logView("bounds", { wid: win.id, before, bounds, reason });
  }
  return changed;
}

// Equal bounds are a native no-op, not a repaint request. Run after layout and
// visibility updates, and recheck current intent when rapid tab switches race us.
function schedulePageRepaint(win) {
  if (win._repaintTimer) return;
  win._repaintTimer = setTimeout(() => {
    win._repaintTimer = null;
    try {
      if (windows.get(win.id) !== win || win.view.webContents.isDestroyed() ||
          (!isAuxHosted(win.id) && embeddedPrivateBrowser?.blocksOrdinary()) || navigationOverlay(win.navigation?.snapshot())) return;
      const auxPres = getAuxPresentation(win.id);
      const auxVisible = Boolean(
        auxPres &&
        auxPres.visible &&
        auxPres.hostWindow &&
        !auxPres.hostWindow.isDestroyed() &&
        hasArea(auxPres.bounds) &&
        viewAttached(auxPres.hostWindow, win.view) &&
        win.view.getVisible(),
      );
      const conv = auxVisible ? null : presentingConvForWindow(win.id);
      if (!auxVisible && (!conv || !hasArea(conv.bounds) || !viewAttached(getMainWindow(), win.view) || !win.view.getVisible())) return;
      const wc = win.view.webContents;
      if (typeof wc.invalidate === "function") {
        wc.invalidate();
        logView("repaint", { wid: win.id });
      }
    } catch (error) {
      logView("repaint-failed", { wid: win.id, error: String(error?.message || error) });
    }
  }, 0);
}

function detachPage(host, win, reason) {
  if (!viewAttached(host, win.view)) return;
  try { host.contentView.removeChildView(win.view); }
  catch (error) {
    logView("detach-failed", { wid: win.id, host: host.id, reason, error: String(error?.message || error) });
    throw error;
  }
  logView("detach", { wid: win.id, host: host.id, reason });
}

function markPageOrderDirty() {
  cornerMasks.orderDirty = true;
  splitterView.orderDirty = true;
  deviceBarView.orderDirty = true;
  if (chromeView.visible) chromeView.orderDirty = true;
}

/** Retry the current layout intent, never a captured destination that may be stale after a tab switch. */
function scheduleMountRetry(win) {
  if (win._mountRetryTimer) return;
  const attempt = win._mountFailures || 1;
  const delay = [50, 150, 300][attempt - 1] || 1000;
  logView("attach-retry", { wid: win.id, attempt, delay });
  win._mountRetryTimer = setTimeout(() => {
    win._mountRetryTimer = null;
    if (windows.get(win.id) === win && !win.view.webContents.isDestroyed()) applyBounds();
  }, delay);
}

/** Preserve the WebContents and its page state, rebuilding only the parent-child attachment. */
function mountPage(win, host, reason) {
  if (!win || !win.view || !win.view.webContents || win.view.webContents.isDestroyed()) return false;
  if (navigationOverlay(win.navigation?.snapshot())) { win.view.setVisible(false); return false; }
  // Ordinary home pages contain real bookmarks. A delayed recovery must never
  // attach one above private UI, even while the private page has no native pixels.
  if (host === getMainWindow() && embeddedPrivateBrowser?.blocksOrdinary()) {
    win.view.setVisible(false);
    detachPage(host, win, 'private-presentation');
    return false;
  }
  if (viewAttached(host, win.view)) {
    clearTimeout(win._mountRetryTimer);
    win._mountRetryTimer = null;
    win._mountFailures = 0;
    return true;
  }
  // Do not turn unrelated layout calls into an unbounded hot retry loop.
  if (win._mountRetryTimer) return false;
  try {
    if (!host || host.isDestroyed()) throw new Error("destination window unavailable");
    const recovering = (win._mountFailures || 0) >= 3;
    if (recovering) logView("attach-recovery", { wid: win.id, host: host.id, reason });
    // Rebuild the attachment from actual parents, not cached cast flags. On recovery,
    // detach any remaining native child relation before asking Electron to attach again.
    for (const parent of BrowserWindow.getAllWindows()) {
      if (parent !== host || recovering) detachPage(parent, win, reason);
    }
    host.contentView.addChildView(win.view);
    if (!viewAttached(host, win.view)) throw new Error("addChildView did not attach page");
    logView("attach", { wid: win.id, host: host.id, reason, recovered: recovering,
      failures: win._mountFailures || 0 });
    win._mountFailures = 0;
    win._shown = false;
    markPageOrderDirty();
    return true;
  } catch (error) {
    win._mountFailures = (win._mountFailures || 0) + 1;
    logView("ATTACH_FAILED", { wid: win.id, host: host?.id, reason,
      attempt: win._mountFailures, error: String(error?.message || error) });
    console.error("[cobrowser] page attachment failed", win.id, reason, error.message);
    scheduleMountRetry(win);
    return false;
  }
}

/** Move an offscreen page to the rendering host; commit ownership only after attachment. */
function moveToCastHost(win) {
  if (!win || !win.view) return false;
  try {
    const host = ensureCastHostWindow();
    if (!mountPage(win, host, "cast")) return false;
    castHosted.add(win.id);
    win._castHosted = true;
    const b = hiddenBoundsFor(win);
    const size = { width: b.width, height: b.height };
    host.setBounds({ x: CAST_HOST_POS.x, y: CAST_HOST_POS.y, ...size });
    pageBounds(win, { x: 0, y: 0, ...size }, "cast");
    win.view.setVisible(true);
    return true;
  } catch (error) {
    logView("cast-failed", { wid: win.id, error: String(error?.message || error) });
    scheduleMountRetry(win);
    return false;
  }
}

/** Also repairs orphaned pages whose cached cast flags were already lost. */
function returnFromCastHost(win) {
  const wasCast = win._castHosted || castHosted.has(win.id);
  const auxPres = isAuxHosted(win.id) ? getAuxPresentation(win.id) : null;
  const destHost =
    auxPres?.hostWindow && !auxPres.hostWindow.isDestroyed()
      ? auxPres.hostWindow
      : getMainWindow();
  if (!mountPage(win, destHost, wasCast ? "cast-return" : "main-reconcile")) return false;
  castHosted.delete(win.id);
  win._castHosted = false;
  if (wasCast) logView("cast-return", { wid: win.id, host: destHost?.id });
  destroyCastHostIfIdle();
  return true;
}

/**
 * H1b: Detach a view that is no longer hosted by any aux window from any still-alive
 * aux BrowserWindow (e.g. partial reclaim while navigationOverlay / htmlFullscreen /
 * privatePresented / close-pending causes `applyBounds` to skip `returnFromCastHost`).
 */
function detachFromNonMainHosts(win, reason) {
  if (!win || !win.view) return;
  const mw = getMainWindow();
  const fsHost = htmlFullscreen.hostFor(win);
  for (const host of BrowserWindow.getAllWindows()) {
    if (!host || host.isDestroyed() || host === mw || host === castHostWin || host === fsHost) continue;
    if (viewAttached(host, win.view)) {
      detachPage(host, win, reason);
    }
  }
}

const GLOBAL_GROUP = "__global__";
// 客观归属：本机 executor id（由渲染层 env.identify 注入；未知时为 null）。
let selfExecutorId = null;

// ── 窗口资源注册表（客观资源，本 executor 机器）──────────────────────────────
// windowId -> {
//   id, view, debuggerAttached,
//   executorId,                 // 客观归属：本机 executor id
//   ownerConversationId,        // 主观第一归属：打开它的对话
//   sharedWith: Set<convId>,    // 主观多对多：额外引用它的对话
//   url, title, passive, createdAt, lastAgentAt, _shown,
// }
// ── tab-object 与 tab-session 两层 ─────────────────────────────────────────────
// **object**：「在这台 executor 上用浏览器打开某个页面」这件事本身。身份稳定，落服务端，
//   跨设备可见、跨进程重启存活。url/title 是它的**状态**（会随导航变），不是它的身份。
// **session**：活着的 WebContentsView 实例。只存在于本进程内存，随进程退出/GC/关闭而消亡。
//
// 这个 Map 就是二者的连接点：key = object id（稳定），value = 当前 session。
//   windows.has(objId) === true   → 该 object 当前有活 session（至多一个）
//   windows.has(objId) === false  → object 仍存在（服务端有记录），只是没有活 session
// 因此 **object → session 的引用不需要单独字段、也绝不落服务端**：它就是这个 Map 的成员关系，
// 由持有资源的那个进程实时回答。落服务端只会立刻变陈旧（进程崩溃时没人去清）。
// 进程重启 → Map 为空 → 所有 object 的 session 引用自然归零，无需任何清理动作。
const windows = new Map();

/** object id：一次分配、永不改变，与进程生命周期彻底脱钩。
 *
 *  旧实现是 `win-${++windowSeq}` 的**进程内自增**，重启即归零，直接把 session 的 ID 当成了
 *  object 的 ID，造成两个静默损坏：
 *   A. 重启后新窗口又叫 win-1，上报时 set 覆盖掉上个进程留下的同名记录 —— 两个无关页面被合并；
 *   B. 恢复影子标签走 tab.new 拿到新序号 → 新记录，原记录既不删也不复用 —— 同一页面出现重复。 */
function newWindowObjectId() {
  return `win-${crypto.randomBytes(8).toString("hex")}`;
}

/** 判断是不是旧的进程内自增 ID（win-1、win-27…）。这类 ID 不可复用作 object 身份。 */
function isLegacyWindowId(id) {
  return /^win-\d+$/.test(String(id || ""));
}

/** 去掉服务端记录里的执行端前缀，取回本机 object id。UI 传下来的是 `{executorId}:{objId}`。 */
/** **接收外部 window_id 的统一入口**：剥掉执行端前缀，得到主进程 windows Map 用的短 id。
 *
 *  两种书写形式指的是同一个窗口：
 *    短    `win-<16hex>`              —— windows Map 的键，也是主进程各命令的入参出参
 *    完整  `{executor_id}:win-<16hex>` —— 服务端存储与跨设备视图用的形式（上报时拼出，
 *                                        cobrowser_store.normalize_record 再兜一层）
 *
 *  **前缀不是唯一性的来源**，别把它当成命名空间隔离来理解：短 id 是 `crypto.randomBytes(8)`
 *  ——64 位随机，本身就全局唯一。前缀承担的是另外两件事：
 *    ① **自解释**：人和 agent 扫一眼就知道这个窗口长在哪台执行端，不必再去查一次注册表；
 *    ② **legacy 兜底**：早期用过进程内自增 id（`win-1`、`win-27`，见 isLegacyWindowId），
 *       那种才会跨机相撞，cobrowser_store 那条「避免不同机器的 win-1 互相覆盖」说的是它们。
 *
 *  规则很简单：**凡是接收外部 window_id 的入口，一律先过这个函数**。agent 手里的 id 可能
 *  来自任意一种来源（工具返回值、服务端记录、引用、前端面板），而工具描述里都叫 window_id、
 *  它分辨不出来 —— 与其要求调用方转换，不如在边界上一律归一。
 *
 *  取**最后一个**冒号之后，所以执行端 id 自身含冒号也不会切错。 */
function normalizeObjectId(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const i = s.lastIndexOf(":");
  return i >= 0 ? s.slice(i + 1) : s;
}

function isNewtabId(id) {
  return /^newtab-[a-f0-9]{16}$/.test(String(id || ""));
}

/** 拼出完整形式：给 agent / 服务端 / 跨设备视图用的那一种。
 *  之所以对外优先给完整形式，不是因为短 id 不够唯一（它是 64 位随机），而是因为完整形式
 *  **自带「在哪台机器上」这条信息**，agent 拿到就能直接用、不必再查一次。
 *  selfExecutorId 尚未注入（env.identify 之前）时退化成短 id —— 那时也确实没有前缀可拼。 */

function globalWindowId(shortId) {
  const sid = String(shortId || "").trim();
  if (!sid) return "";
  if (isNewtabId(sid)) return sid;
  return selfExecutorId ? `${selfExecutorId}:${sid}` : sid;
}

/** 按 window_id 定位一个窗口；**windowId 为空则回落「本对话的当前窗口」**。
 *
 *  「当前窗口」按 `opts.origin` 取：agent → 它自己的工作窗口（ensureAgentWindow），
 *  其它 → 用户视图那一个（ensureActiveWindow）。跟随关掉时这两者可以不是同一个窗口 ——
 *  agent 在后台标签干活，而人在看自己的页面，各问各的指针（见 getConv 的 agentWindowId 注释）。
 *
 *  两种书写形式都吃（见 normalizeObjectId：同一个窗口，前缀只是限定词）。本机注册表里找不到时，去服务端记录里捞该窗口的
 *  url 并 **就地恢复** —— window 是持久对象、session 只是短命的 WebContentsView，所以引用一个
 *  已经睡着（进程重启过 / 被 GC）的标签页应该把它唤回来，而不是回一句 no such window。
 *  这条恢复路径与「影子标签点一下就回来」是同一套（ensureSession + 服务端记录里的 url）。
 *
 *  **返回 `{ win }` 或 `{ error }`，二者恰有其一。** 之所以不只返回 window|null：越界与不存在
 *  是两种不同的失败，agent 需要能区分（一个是「换个窗口」，一个是「窗口没了」），糊成一个
 *  null 就只能给出同一句含糊的错误。 */
async function resolveWindow(gkey, windowId, opts = {}) {
  const wid = normalizeObjectId(windowId);
  if (!wid) {
    const win = opts.origin === "agent" ? await ensureAgentWindow(gkey, opts) : await ensureActiveWindow(gkey, opts);
    return { win: historyIntent(win) };
  }

  const conv = getConv(gkey);
  const alive = getWindow(wid);
  if (alive) {
    // **归属校验：只允许访问本对话的标签页。**
    // 判据用 conv.windowIds 而不是 win.ownerConversationId —— 前者同时涵盖「本对话拥有的」和
    // 「共享进本对话的」（attachWindowToConv 会把 wid 推进 windowIds、并把本对话加进
    // win.sharedWith，两边一起维护）。所以 shared_with 含本对话的窗口天然算可访问，
    // 与 tab.activate 既有的 `conv.windowIds.includes(a.id)` 是同一套语义。
    if (!conv.windowIds.includes(wid)) {
      return { error: `window not in this conversation: ${windowId}（该窗口属于别的对话；用 local_browser_windows 查看本对话有哪些窗口）` };
    }
    return { win: historyIntent(alive) };
  }

  // 没有活 session：查服务端记录拿 url 再恢复。fetchConvRecords 只返回**本对话**的记录，
  // 所以走到这一步的窗口天生就不越界。查不到就不硬造一个空白页 —— 那会让「引用了一个不存在
  // 的窗口」静默变成「凭空开了个 about:blank」，比报错更难查。
  const recs = await fetchConvRecords(gkey);
  const rec = recs.find((r) => normalizeObjectId(r.window_id) === wid);
  if (!rec) return { error: `no such window: ${windowId}` };
  const restored = ensureSession(wid, {
    ownerConvId: groupKeyOf(rec.owner_conversation_id || gkey),
    url: rec.url,
  });
  // 恢复出来必须**纳入本对话**：否则它不在 conv.windowIds 里，下一条命令会被上面那道归属
  // 校验拒掉 —— 恢复完却用不了。active:false：唤醒一个后台标签不该抢走用户正在看的那一个。
  if (restored) attachWindowToConv(gkey, restored.id, { active: false });
  return restored ? { win: historyIntent(restored) } : { error: `no such window: ${windowId}` };
}

// ── 对话视图态（消费者列，每对话一列）─────────────────────────────────────────
// convId -> {
//   windowIds: [],            // 该对话引用的窗口有序表（= 标签条；owner + shared）
//   activeWindowId,           // 【视图】该对话列当前前台窗口 = 用户看到的那一个
//   agentWindowId,            // 【agent】agent 的当前工作窗口；null = 回落 activeWindowId
//   followAgent,              // 用户视图是否跟随 agent 的目标窗口（per-对话，默认 true）
//   visible, bounds,          // 该对话列显隐 + 锚点矩形（per-conversation，互不影响）
//   controlHolder,            // idle|agent（agent 变更类命令期间的瞬时态）
//   lastActivity,             // 生命周期 GC 判据（ms）
//   uiRefs,                   // 挂载中的 UI 消费者引用计数（>0 时 GC 不回收）
// }
const convs = new Map();

// idle-TTL GC：回收”孤儿对话”（无 UI 消费者、且空闲超时）——多为 agent 在从未被 UI 打开的对话里
// 用了浏览器却无人回收的组。有 UI 挂载（uiRefs>0）或当前可见的对话永不被回收。
// 无 UI 的孤儿组用更短的 TTL（agent 会话结束后很快回收）；有过 UI 但已卸载的用长 TTL 兜底。
// 浏览器窗口是 **executor 上的资源，归属「对话」**（agent 的工作上下文），不归属任何 UI。
// 消费者（agent 工具 / 本机 UI / 远端中继）只 attach/detach，谁都不拥有它。
// 生命周期只由三件事决定：
//   ① 显式关闭（agent 的 local_browser_tabs op=close，或用户点标签 ×）
//   ② 对话被删除（conversation.clearStorage）
//   ③ 纯 idle 兜底 —— 就是下面这个 TTL
//
// ── idle TTL 的取值依据 ───────────────────────────────────────────────────────
// 这是个工程判断，没有实测数据，所以把权衡写清楚，并留 env 可调。
//
// 被回收的代价（决定下限）：object 记录留在服务端，下次 agent 命中会按原 URL + 原 owner
//   重新绑定一个 session（见 ensureActiveWindow），**登录态因此保留**。真正丢的是 URL 之外的
//   页内状态——滚动位置、表单已填内容、SPA 的客户端状态。所以「被回收」现在是**可恢复的降级**，
//   不再是上一版那种「agent 静默换了个空白工作台」的硬故障，下限可以比过去激进。
// 不回收的代价（决定上限）：每个窗口是一个 Chromium 渲染进程，几十到上百 MB，全压在用户自己
//   （或另一台执行端）的机器上。
// 因此取值只需覆盖「同一件事的自然间隔」：用户问一句、走开吃个饭回来接着问，是 1~2 小时量级；
// 隔夜再回来本就该算新一轮，丢掉页内状态可以接受。**默认 2 小时**。
//
// 需要校准时不必改代码：设环境变量 FLOPS_COBROWSER_IDLE_TTL_MIN（分钟）。
// 夹在 [5 分钟, 24 小时]：太小会让正常多轮对话频繁丢页内状态，太大等于没有兜底。
const IDLE_TTL_MS = (() => {
  const DEFAULT_MIN = 120;
  const raw = Number(process.env.FLOPS_COBROWSER_IDLE_TTL_MIN);
  const min = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MIN;
  return Math.max(5, Math.min(24 * 60, min)) * 60 * 1000;
})();
// 常驻维护心跳的句柄（60s 一拍：实体对账 + 分频的 idle GC）。见 startMaintenanceTimer。
let maintenanceTimer = null;

const MUTATING_COMMANDS = new Set([
  "navigate",
  "click",
  "hover",
  "type",
  "press_key",
  "scroll",
  "drag",
  "tab.new",
  "tab.close",
  "tab.activate",
]);
// **dialog.handle 刻意不在此列**。变更类命令在派发前会 await setInputShield()，而护盾是靠
// executeJavaScript 注入的 —— JS 对话框挂起时渲染器被阻塞，那句 await 永远不会返回，
// 于是这条专门用来解除阻塞的命令会把自己锁死。别"顺手补全"。

const COMMAND_LABELS = {
  navigate: "导航",
  read: "读取页面",
  query: "查询元素",
  "dialog.handle": "应答弹窗",
  click: "点击",
  hover: "悬停",
  type: "输入",
  press_key: "按键",
  scroll: "滚动",
  drag: "拖拽",
  screenshot: "截图",
  "tab.new": "新建窗口",
  "tab.close": "关闭窗口",
  "tab.activate": "切换窗口",
  "tab.list": "列出窗口",
  wait: "等待",
  "wait.change": "等待画面变化",
  get_state: "读取状态",
};

function configure(options) {
  deps = { ...deps, ...options };
  if (!historyLifecycleInstalled) {
    historyLifecycleInstalled = true;
    browserHistory = new HistoryStore({ directory: path.join(app.getPath('userData'), 'cobrowser-history'), safeStorage });
    void browserHistory.flush().catch(() => {});
    const retentionTimer = setInterval(() => { void browserHistory.flush().catch(() => {}); }, 3600000);
    retentionTimer.unref();
    let flushedForQuit = false;
    app.on('before-quit', event => {
      if (event.defaultPrevented || flushedForQuit) return;
      event.preventDefault(); clearInterval(retentionTimer);
      void browserHistory.close().catch(() => {}).finally(() => { flushedForQuit = true; app.quit(); });
    });
  }
  ensureBrowserPermissions();
  // 协议处理器要在**任何页面加载之前**就位。configure 由 main.js 在 whenReady 里第一时间调用，
  // 早于 startBridgeServer 与任何 createWindow，正合适。
  ensureDialogProtocol();
  // 下载接管同样要早于任何页面加载：没挂钩子时 Electron 的默认行为是弹**系统 Save 对话框**，
  // 那是个 agent 碰不到、还盖在应用上的原生 sheet（CDP 只能接管 alert/confirm/prompt）。
  ensureDownloadHandler();
  // 回灌持久化的全局缩放，供随后建的窗口首帧就用（applyZoom 在建窗/导航时读它）。
  try {
    const st = settings.readWindowCloseSetting();
    cobrowserZoom = settings.normalizeCobrowserZoom(st.cobrowserZoom);
    deviceSkinId = settings.normalizeDeviceSkin(st.cobrowserDeviceSkin);
  } catch (_e) {}
  // 外壳侧的 F12（焦点在 React UI 上时）。此刻主窗口可能还没建出来——那就等第一个网页
  // 建出来时再挂（createWindow 里也会调一次），两处都是幂等的。
  ensureShellDevToolsShortcut();
  ensureMainWindowLifecycleHooks();
  // 系统主题一变，中缝那条线要跟着 devtools 顶栏改色。
  watchThemeForSeamLine();
  // 代理情景：读盘 + 挂 407 认证钩子 + 把上次那个情景应用回本分区（重启保持）。
  cobrowserProxy.configure({
    getPartition: () => BROWSER_PARTITION,
    captureRefresh: () => proxyRefresh.capture(),
    onApplied: context => proxyRefresh.applied(context),
    onSettled: () => proxyRefresh.settled(),
    onRendererAuth: (p) => {
      const dev = String(p?.deviceId || "").trim();
      const tok = String(p?.accessToken || "").trim();
      if (!dev && tok) return;
      void execCommand(
        "env.identify",
        {
          executorId: dev,
          serverBaseUrl: String(p?.serverBaseUrl || "").trim(),
          accessToken: tok,
          userId: String(p?.userId || "").trim(),
        },
        { origin: "user" },
      ).catch(() => {});
    },
    onChange: (st) => {
      applyBounds(); // Failure entry can change the proxy menu height.
      sendChromePresent(); // 代理下拉里那组要跟着高亮
      broadcastProxyState(st); // 地址栏那颗按钮要跟着变色/显隐
    },
  });
}

// ── 工具函数 ─────────────────────────────────────────────────────────────────

function nowMs() {
  return Date.now();
}

// Per-object history survives release/recreate inside this main-process run.
// It is intentionally local: freeing a WebContentsView must not mutate another
// device's shared-tab instance or turn transient runtime state into server data.
const memorySaverHistory = new Map();
const memorySaverStatus = {
  releasedCount: 0,
  lastReleasedAt: 0,
  lastReleasedId: "",
  lastSweepAt: 0,
  lastScannedCount: 0,
  lastEligibleCount: 0,
  lastProtectionCounts: {},
};
let memorySaverSweepInFlight = false;
const memoryLiveClock = createMemoryLiveClock();
const memoryReleaseCoordinator = new MemoryReleaseCoordinator();

function memoryLiveNow() {
  return memoryLiveClock.now();
}

function currentMemorySaverMode() {
  try {
    return normalizeMemorySaverMode(settings.readWindowCloseSetting().cobrowserMemorySaverMode);
  } catch (_e) {
    return MEMORY_SAVER_DEFAULT_MODE;
  }
}

function currentMemorySaverTrustedOrigins() {
  try {
    return new Set(settings.normalizeMemorySaverTrustedOrigins(
      settings.readWindowCloseSetting().cobrowserMemorySaverTrustedOrigins,
    ));
  } catch (_e) {
    return new Set();
  }
}

function currentMemorySaverPageOrigin() {
  try {
    const win = presentedWindow();
    const url = win?.view?.webContents?.getURL() || '';
    return settings.normalizeMemorySaverTrustedOrigin(url);
  } catch (_e) {
    return '';
  }
}

function memorySaverPublicState() {
  const preference = settings.readWindowCloseSetting();
  const mode = currentMemorySaverMode();
  const config = memorySaverModeConfig(mode);
  const trustedOrigins = [...currentMemorySaverTrustedOrigins()];
  const currentOrigin = currentMemorySaverPageOrigin();
  return {
    mode,
    explicit: preference.cobrowserMemorySaverExplicit === true,
    timeoutMs: Number.isFinite(config.timeoutMs) ? config.timeoutMs : 0,
    maxRevisits: config.maxRevisits,
    sweepIntervalMs: memorySaverSweepIntervalMs(mode),
    liveSessions: windows.size,
    trustedOrigins,
    currentOrigin,
    currentOriginTrusted: !!currentOrigin && trustedOrigins.includes(currentOrigin),
    ...memorySaverStatus,
  };
}

function memoryHistoryFor(id) {
  const key = String(id || "");
  let history = memorySaverHistory.get(key);
  if (!history) {
    history = { revisits: 0, lastReleasedAt: 0, lastRestoredAt: 0 };
    memorySaverHistory.set(key, history);
  }
  return history;
}

function noteMemoryUse(win, at = memoryLiveNow()) {
  if (!win) return;
  win._memoryLastUsedAt = Math.max(Number(win._memoryLastUsedAt || 0), Number(at || 0));
}

function noteMemoryVisibility(win, visible, at = memoryLiveNow()) {
  if (!win) return;
  const wasVisible = win._memoryVisible === true;
  win._memoryVisible = visible === true;
  if (visible) {
    if (!wasVisible && Number(win._memoryBackgroundSince || 0) > 0) {
      const history = memoryHistoryFor(win.id);
      history.revisits += 1;
    }
    win._memoryBackgroundSince = 0;
    noteMemoryUse(win, at);
  } else if (wasVisible || !Number(win._memoryBackgroundSince || 0)) {
    win._memoryBackgroundSince = Number(at || memoryLiveNow());
  }
}

function setMemoryInspectionFailure(win, code) {
  if (!win) return;
  win._memoryInspectionFailed = true;
  win._memoryInspectionFailure = String(code || 'unknown');
}

function clearMemoryInspectionFailure(win) {
  if (!win) return;
  win._memoryInspectionFailed = false;
  win._memoryInspectionFailure = '';
}

function resetDocumentMemorySignals(win) {
  if (!win) return;
  win._memoryUserEdits = false;
  win._memoryFormInteraction = false;
  win._memoryUserInteraction = false;
  win._memoryDynamicContent = false;
  win._memoryBackgroundActivity = false;
  win._memoryBackgroundActivityAt = 0;
  win._memoryMediaPlaying = 0;
  win._memoryDocumentSignalsReady = false;
  win._memorySignalsReadyObserved = false;
  win._memoryInputBeforeSignalReady = false;
  // Registration failure persists until a confirmed document-start install.
  // A late injection cannot prove what happened earlier in the document.
  if (win._memorySignalsInstalled) clearMemoryInspectionFailure(win);
  else setMemoryInspectionFailure(win, 'signals-not-installed');
}

function getMainWindow() {
  try {
    const win = deps.getMainWindow && deps.getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  } catch (_e) {
    return null;
  }
}

/** 恢复设备模拟前的普通 UA；应用启动时已在 main.js 统一原生 fallback。
 * 普通页面不再单独覆盖 WC UA：Electron 45 的覆盖无法传到 OOPIF 的 JS/fetch。
 * 保留运行时版本/平台与原生 metadata，不为普通浏览构造 CDP metadata。 */
function buildChromeUserAgent() {
  return session.fromPartition(BROWSER_PARTITION).getUserAgent().replace(/\sElectron\/[^\s]+/g, "");
}

function roundRect(r) {
  return {
    x: Math.round(r.x || 0),
    y: Math.round(r.y || 0),
    width: Math.max(0, Math.round(r.width || 0)),
    height: Math.max(0, Math.round(r.height || 0)),
  };
}

function hasArea(b) {
  return !!b && Number(b.width) > 0 && Number(b.height) > 0;
}

function groupKeyOf(conversationId) {
  const s = String(conversationId == null ? "" : conversationId).trim();
  return s || GLOBAL_GROUP;
}

function getConv(gkey) {
  const key = gkey || GLOBAL_GROUP;
  let c = convs.get(key);
  if (!c) {
    c = {
      windowIds: [],
      /** 【视图】用户在这一列里看到哪个窗口。**只有它决定上屏**（见 applyBounds / presentingConvForWindow）。 */
      activeWindowId: null,
      /** 【agent】agent 的当前工作窗口 —— 它不带 window_id 时操作的那一个。
       *
       *  **为什么必须和视图分成两个字段**：从前只有 activeWindowId，一个字段同时表示
       *  「用户看到哪一个」和「agent 默认操作哪一个」。于是 agent 每开一个新标签、每切一次标签，
       *  用户正在读的页面都会被顶掉 —— 这正是"跟随开关"要治的病。而如果反过来只保留视图那一个、
       *  让 agent 也读它，跟随关掉时 agent 开完新标签紧接着的 read 就会去读**用户正在看的那一页**，
       *  工具链直接坏掉。所以两个指针都得有。
       *
       *  null = 从未被 agent 动过 → 一律回落 activeWindowId（见 agentWindowOf / ensureAgentWindow），
       *  于是「没开过跟随开关的对话」行为与从前逐字节相同。 */
      agentWindowId: null,
      /** 用户视图是否跟随 agent 的目标窗口。默认 true（＝历史行为），落盘见 settings.readCobrowserFollow。 */
      followAgent: (() => {
        try {
          return settings.readCobrowserFollow(key);
        } catch (_e) {
          return true;
        }
      })(),
      /** 当前本机视图 activeWindowId 的驱动来源（'user' | 'follow'）及单调序号。
       *  仅供渲染层对齐「跟随 Agent 本机画面 ↔ 标签选中 ↔ 地址栏」，绝不覆盖跨设备共享选中态。 */
      _presentationSource: "user",
      _presentationSeq: 0,
      /** 用户侧切换单调序号（按渲染器会话 epoch 隔离）：丢弃弱网/乱序迟到的旧 tab.activate / sharedtab.default。 */
      _lastUserSwitchEpoch: "",
      _lastUserSwitchSeq: 0,
      /** agent 命令在飞的计数 + 最后一次结束时刻 —— 给 window.open 做归因用（见 agentJustActed）。 */
      _agentCmdInFlight: 0,
      _agentCmdEndedAt: 0,
      /** 派生值：visibleOwners 非空即可见。**不要直接写它**，走 view.setVisible。 */
      visible: false,
      /** 「谁在要求这一组可见」。**必须是集合而不是布尔**：同一个会话组可能同时有多个 UI 消费者，
       *  布尔就是「最后写者生效」—— 各自的 effect 谁后跑谁说了算，而其中一些判定跑在 rAF 里
       *  （视口可见性探测），顺序根本不可控，历史上表现为偶发黑屏。改成集合之后：一边撤销不影响
       *  另一边，顺序无关。（当前只剩 cobrowser 左栏一个消费者，集合语义留着不动。） */
      visibleOwners: new Set(),
      bounds: null,
      /** 分栏容器自身是否在屏及矩形（独立于网页视图让位/共享选择卡，专供 chrome 菜单定位）。 */
      paneVisible: false,
      paneBounds: null,
      controlHolder: "idle",
      lastActivity: nowMs(),
      lastAgentAt: 0, // 最后一次 agent 工具调用；GC 的主判据（见 gcSweep）
      uiRefs: 0,
    };
    convs.set(key, c);
  }
  return c;
}

function touchConv(gkey) {
  const c = convs.get(gkey);
  if (c) c.lastActivity = nowMs();
}

// Opt-in, bounded local diagnostics. Never inspect page contents, URL/title,
// cookies, storage or credentials; the logger replaces every identity with a
// session-local short id before writing.
const uiPresentationState = new Map();
const presentationSignatures = new Map();
function recordPresentation(gkey, event, extra = {}) {
  if (!viewLog.enabled()) return;
  const key = groupKeyOf(gkey);
  const conv = convs.get(key);
  const host = getMainWindow();
  const ui = uiPresentationState.get(key) || {};
  const childViews = [];
  try {
    const pageByView = new Map([...windows.values()].map(win => [win.view, win]));
    for (const view of host?.contentView?.children || []) {
      const page = pageByView.get(view);
      childViews.push({
        kind: page ? 'page' : 'aux',
        wid: page?.id || null,
        sharedId: page?.sharedTabId || null,
        visible: typeof view.getVisible === 'function' ? view.getVisible() : false,
        bounds: typeof view.getBounds === 'function' ? view.getBounds() : null,
      });
    }
  } catch (_) {}
  const fields = {
    conversationId: key,
    activeWindowId: conv?.activeWindowId || null,
    agentWindowId: conv?.agentWindowId || null,
    sharedId: conv?._sharedSelection?.shared_tab_id || null,
    uiActiveWindowId: ui.activeWindowId || null,
    uiSharedId: ui.sharedId || null,
    followAgent: !!conv?.followAgent,
    childViews,
    ...extra,
  };
  const signature = JSON.stringify(fields);
  const signatureKey = `${key}:${event}`;
  if (event === 'layout-state' && presentationSignatures.get(signatureKey) === signature) return;
  presentationSignatures.set(signatureKey, signature);
  logView(event, fields);
}

/** 「这一步的 window.open 是 agent 弄出来的吗」—— 站点自发的弹窗没有 origin，只能按时序归因。
 *
 *  依据：agent 的 click / type(submit) / press(Enter) / navigate 经 CDP 派发后，站点的
 *  window.open 在同一拍就被 setWindowOpenHandler 接住 —— execCommand 里那套
 *  windowIdsBefore/after 差集（用来回报 new_window_ids）本来就建立在这个前提上。
 *  1.5s 宽限给异步弹窗（setTimeout(() => window.open(...))、fetch 回来再开）兜底。
 *
 *  真实本机手势和 Chromium 的 background-tab disposition 会在 popup handler 中优先于这条
 *  启发式；否则用户在此时间窗内 Cmd-click 会被 execCommand 的跟随收尾错误拉到前台。 */
const AGENT_ACT_GRACE_MS = 1500;
const HUMAN_POPUP_GESTURE_GRACE_MS = 1500;
function agentJustActed(conv) {
  if (!conv) return false;
  if ((conv._agentCmdInFlight || 0) > 0) return true;
  return nowMs() - (conv._agentCmdEndedAt || 0) < AGENT_ACT_GRACE_MS;
}

function getWindow(wid) {
  return windows.get(wid) || null;
}

/** 引用某窗口的对话（以 conv.windowIds 为权威成员关系）。 */
function convsReferencingWindow(wid) {
  const out = [];
  for (const [cid, conv] of convs) {
    if (conv.windowIds.includes(wid)) out.push(cid);
  }
  return out;
}

/** 当前“呈现”某窗口的对话：列可见 + 把它设为活动 + 有有效锚点。至多一个。 */
/** 此刻**真正画在屏幕上**的那个内嵌网页（至多一个）。presentingConvForWindow 的反向查询。
 *
 *  给外壳侧的 F12 用：键落在 React UI 里时，主进程得自己回答"用户正在看哪一页"。判据与
 *  applyBounds 一致（对话列可见 + 有有效锚点 + 有活动窗口），所以答案与眼睛看到的必然一致。 */
function presentedWindow() {
  for (const [, conv] of convs) {
    if (!conv.visible || !hasArea(conv.bounds)) continue;
    const w = conv.activeWindowId ? getWindow(conv.activeWindowId) : null;
    if (w) return w;
  }
  return null;
}

/** F12 / ⌥⌘I / Ctrl+Shift+I —— 开发者工具的按键判定。
 *
 *  mac 上两种组合都认：⌥⌘I 是 Chrome/Safari 的惯例，⌘⇧I 是右键菜单里那条「检查元素」标注的
 *  （也是 Electron 默认菜单的写法）。用户按哪个都该开，没必要让他记我们选了哪一种。 */
function isDevToolsChord(input) {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat) return false;
  if (input.key === "F12") return true;
  if (String(input.key || "").toLowerCase() !== "i") return false;
  if (process.platform === "darwin") return !!(input.meta && (input.alt || input.shift));
  return !!(input.control && input.shift && !input.meta);
}

/** 刷新快捷键 → null（不是）或 { hard }（hard = 忽略缓存的强制刷新）。
 *  mac：⌘R / ⇧⌘R；其它：Ctrl+R / Ctrl+Shift+R，以及 F5 / Ctrl+F5 / Shift+F5（Windows 浏览器惯例；mac 上 F5 不算）。
 *  带 ⌥/Alt 的一律不认——那是别的组合（⌥⌘R 之类），别把它吞了。 */
function reloadChordOf(input) {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat) return null;
  const key = String(input.key || "");
  if (key === "F5") {
    if (process.platform === "darwin" || input.meta || input.alt) return null;
    return { hard: !!(input.shift || input.control) };
  }
  if (key.toLowerCase() !== "r" || input.alt) return null;
  if (process.platform === "darwin") {
    if (!input.meta || input.control) return null;
    return { hard: !!input.shift };
  }
  if (!input.control || input.meta) return null;
  return { hard: !!input.shift };
}

/** 刷新**这一页**：只动网页 view 的 webContents。chrome view / 设备外壳 / devtools 都是我们自己的
 *  常驻 UI 页，"刷新"对它们没有意义，任何入口都不该刷到它们。 */
function reloadPage(win, hard, { publish = true } = {}) {
  const wc = win && win.view && win.view.webContents;
  if (!wc || wc.isDestroyed()) return false;
  try {
    if (publish && win.sharedTabId && !isDefaultPageWindow(win) && syncEnabled()) void businessFetch(`${serverSync.baseUrl.replace(/\/+$/, '')}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(win.ownerConversationId || '')}`, { headers: { Authorization: `Bearer ${serverSync.token}` }, signal: AbortSignal.timeout(4000) }).then(r => r.ok ? r.json() : null).then(data => { const tab = data?.shared_tabs?.find(x => x.shared_tab_id === win.sharedTabId); if (tab) return businessFetch(`${serverSync.baseUrl.replace(/\/+$/, '')}/api/cobrowser/shared_tabs/reload`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serverSync.token}` }, body: JSON.stringify({ conversation_id: win.ownerConversationId, shared_tab_id: win.sharedTabId, generation: win.sharedGeneration, canonical_revision: tab.canonical_revision, device_id: selfExecutorId, hard: !!hard }), signal: AbortSignal.timeout(4000) }); }).catch(() => {});
    grantIconProductNavigation(win, { source: hard ? 'reload-hard' : 'reload' });
    if (win.navigation) {
      const res = win.navigation.retry(hard);
      if (!res.ok) win._iconProductNavGrant = null;
      return res.ok;
    }
    if (hard) wc.reloadIgnoringCache();
    else wc.reload();
    return true;
  } catch (_e) {
    if (win) win._iconProductNavGrant = null;
    return false;
  }
}

// ── 内嵌开发者工具：devtools 装进**我们自己的 WebContentsView**，嵌在网页右侧 ─────────────
//
// 为什么不是 Electron 的原生 dock（mode:'right'），也不是可跟随的独立窗口——两条路都实测过：
//   · `mode:'right'`：主窗口 contentBounds、网页 view 的 bounds、我们的子 view 数量**全都不变**，
//     devtools 是 Chromium 挂在**宿主窗口**上的内部图层。也就是说它画在整个应用窗口的右侧、
//     盖住我们的 React UI，而我们的布局对它一无所知、不会给它让位。那不是"浏览器内的右边"。
//   · `mode:'detach'`：打开后 `BrowserWindow.getAllWindows()` **一个新窗口都没有**——那是个原生
//     窗口，不作为 BrowserWindow 暴露，公开 API 拿不到句柄，也就无从 setBounds 跟随。
//   · `setDevToolsWebContents(我们自建 view 的 webContents)`：devtools 前端**真的**加载进我们的
//     view（URL 实测为 devtools://devtools/bundled/devtools_app.html?...），位置尺寸完全由我们
//     控制，天然落进 applyBounds 这个单一布局出口。选它。
//
// **注意 `wc.isDevToolsOpened()` 对这种自定义宿主恒为 false**（Electron 不跟踪它），所以开关状态
// 只能由我们自己记（win._devtoolsView），任何地方都别去问那个 API。
const DEVTOOLS_DEFAULT_WIDTH = 380;
const DEVTOOLS_DEFAULT_HEIGHT = 320;
const DEVTOOLS_MIN_WIDTH = 280;
const DEVTOOLS_MIN_HEIGHT = 160;
const DEVTOOLS_MAX_RATIO = 0.6; // devtools 最多占视口的六成，剩下的留给网页
// 中缝的厚度 = 命中区。视觉上只画贴着 devtools 那一侧的 1px（见 splitter 页面）：
// 画在正中的话，靠 devtools 那半边剩下的透明像素会透出外壳底色，紧挨着面板就成了一条缝
// —— 用户实测报的正是它。余下的透明缓冲全部甩到网页那一侧（白底上看不出来）。
const SPLITTER_THICKNESS = 3;

function normalizeDock(v) {
  const s = String(v || "").trim();
  return s === "left" || s === "bottom" || s === "undock" ? s : "right";
}

/** 读一次落盘的 devtools 偏好（形态 + 尺寸）。首次开 devtools 时用它初始化那个窗口的状态。 */
function readDevtoolsPrefs() {
  try {
    const s = settings.readWindowCloseSetting();
    return {
      dock: normalizeDock(s.cobrowserDevtoolsDock),
      width: Number(s.cobrowserDevtoolsWidth) || DEVTOOLS_DEFAULT_WIDTH,
      height: Number(s.cobrowserDevtoolsHeight) || DEVTOOLS_DEFAULT_HEIGHT,
    };
  } catch (_e) {
    return { dock: "right", width: DEVTOOLS_DEFAULT_WIDTH, height: DEVTOOLS_DEFAULT_HEIGHT };
  }
}

function clampSpan(want, total, min, fallback) {
  const max = Math.floor(Number(total || 0) * DEVTOOLS_MAX_RATIO);
  if (max < 120) return 0; // 视口太小，这一轮不分栏（宁可不显示，也不把网页挤成一条缝）
  const w = Number(want) || fallback;
  return Math.max(Math.min(min, max), Math.min(w, max));
}

// ── 设备模拟（devtools 左上角那颗「切换设备工具栏」）──────────────────────────
//
// **为什么要我们自己做**（实测，Chromium 144）：devtools 的设备模拟 UI（DeviceModeView：设备下拉、
// 旋转、DPR、那圈手机外框）住在 AdvancedApp 的 deviceModeView 里，而这块 widget 只在**停靠态**才
// 显示；独立窗口态它被 hideMain 藏起来，改由一个叫 toolbox 的**另开窗口**
// （devtools://…/device_mode_emulation_frame.html）来承载 —— 那个 window.open 正是我们拦掉的那个
// 空白弹窗，而且就算放它出来，Electron 也只能给它一个真 BrowserWindow，塞不回我们的 view 树里。
// 我们又必须钉住"独立窗口态"（前端一进停靠布局就会给被调试页面排预留区，见 syncDevToolsDockState），
// 于是那颗按钮点下去只是翻了它自己一个空转的开关：实测点完 toggled=true，但 device-mode-toolbar /
// device-mode-view 一个都没长出来，页面 innerWidth / dpr / UA 全无变化。
//
// 所以按钮由我们接管：点击经 console 桥回传，主进程用**自己那条 CDP**（webContents.debugger，
// 与 devtools 的 ws 会话并存，早先验过）下 Emulation.*，并把网页 view 收成一条手机宽的列。
// 实测过的两种下法，选了后者：
//   · setDeviceMetricsOverride(393x852, scale=0.73) + view 收到 286x620 —— **不行**：scale 只作用于
//     截图，合成到 view 上仍是 1:1，于是只看得见手机版面的左上角（抓图四角三白一蓝）；
//   · 宽=393、高=当前可用高（Chrome 的 Responsive 就是这么跟着视口走的）—— 页面 innerWidth 393、
//     dpr 3、touch 5 点、iPhone UA，抓图 786x1240 = view×dpr，四角全是内容色，严丝合缝。
const DEVICE_UA = {
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  android:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36",
};
/** 设备栏里那几个预设。**唯一真源在这里**，渲染层从 present payload 里拿，不各写一份。 */
const DEVICE_PRESETS = [
  { id: "iphone-se", label: "iPhone SE", w: 375, h: 667, dpr: 2, ua: DEVICE_UA.iphone },
  { id: "iphone-15", label: "iPhone 15 Pro", w: 393, h: 852, dpr: 3, ua: DEVICE_UA.iphone },
  { id: "pixel-7", label: "Pixel 7", w: 412, h: 915, dpr: 2.6, ua: DEVICE_UA.android },
  { id: "ipad-mini", label: "iPad mini", w: 768, h: 1024, dpr: 2, ua: DEVICE_UA.ipad },
  { id: "ipad-pro", label: 'iPad Pro 11"', w: 834, h: 1194, dpr: 2, ua: DEVICE_UA.ipad },
];
const DEVICE_DEFAULT_ID = "iphone-15";
const DEVICE_ZOOM_LADDER = [0.5, 0.75, 1, 1.25, 1.5];
const DEVICE_MIN_SPAN = 200;
const DEVICE_MAX_SPAN = 2560;
const DEVICE_BAR_H = 36; // 设备栏（我们自己画的那条）占的高度
/** 外壳皮肤表。**唯一真源在这里**，设备栏从 present payload 里拿，渲染层不另写一份。
 *  所有数值都是固定像素、不随缩放变 —— 它是 chrome，不是内容。
 *    pad          机身外的余量（给投影和侧键）
 *    bezelX/Top/Bottom  边框带厚度（屏幕 = 机身内缩这几个数）
 *    radius       机身圆角
 *    screenRadius 屏幕圆角（>0 才需要在网页之上贴四个圆角楔子）
 *    island       顶部灵动岛（也是压在网页之上的一块贴片）
 *    keys         侧键
 *
 *  squarescreen 的上下边框**必须 ≥ 机身圆角**：这样圆弧整个落在屏幕上沿之上/下沿之下，
 *  中间是笔直的边，直角屏幕与圆角机身不会在同一高度上打架（用户明确要求的那一条）。 */
const DEVICE_SKINS = [
  { id: "none", label: "无边框", pad: 16, bezelX: 0, bezelTop: 0, bezelBottom: 0, radius: 6, screenRadius: 0, island: false, keys: false },
  { id: "squarescreen", label: "方屏", pad: 10, bezelX: 14, bezelTop: 38, bezelBottom: 38, radius: 30, screenRadius: 0, island: false, keys: false },
  { id: "iphone", label: "iPhone", pad: 12, bezelX: 13, bezelTop: 13, bezelBottom: 13, radius: 48, screenRadius: 35, island: true, keys: true },
];
const DEVICE_SKIN_DEFAULT = "iphone";
/** 灵动岛（屏幕坐标系内，固定像素）：宽 × 高 × 距屏幕上沿。 */
const DEVICE_ISLAND = { w: 118, h: 34, top: 11 };
/** 边框窄到这个数以下就不画听筒条/home 条/侧键（会顶到屏幕上）。 */
const DEVICE_SHELL_SLIM = 12;

/** 当前皮肤（全局一份，落盘在 settings）。 */
let deviceSkinId = DEVICE_SKIN_DEFAULT;
function deviceSkin() {
  return DEVICE_SKINS.find((x) => x.id === deviceSkinId) || DEVICE_SKINS[DEVICE_SKINS.length - 1];
}
const DEVICE_TOUCH_POINTS = 5;

function devicePreset(id) {
  return DEVICE_PRESETS.find((d) => d.id === id) || DEVICE_PRESETS.find((d) => d.id === DEVICE_DEFAULT_ID);
}
function clampSpan2(v, fallback) {
  const n = Math.round(Number(v) || 0);
  if (!n) return fallback;
  return Math.max(DEVICE_MIN_SPAN, Math.min(DEVICE_MAX_SPAN, n));
}
/** 当前设备（含自定义尺寸）。第一次用时按默认预设建。 */
function deviceOf(win) {
  if (!win._device) {
    const p = devicePreset(DEVICE_DEFAULT_ID);
    win._device = { id: p.id, w: p.w, h: p.h, dpr: p.dpr, ua: p.ua };
  }
  return win._device;
}

/** 设备模拟的几何：一条设备栏 + 一块居中的设备画面。
 *
 *  缩放用的是 **Emulation.setDeviceMetricsOverride 里的 scale**。四角打 marker 的对照实测
 *  （view 197x426、设备 393x852，看得见右下角那块 marker 才算真缩放，只看得见左上角就是裁剪）：
 *    · setZoomFactor(0.5)          → 只有左上角 marker，其余三角是页面底色 = **裁剪，没缩放**；
 *    · setPageScaleFactor(0.5)     → 同上，无效；
 *    · metrics{scale:0.5}          → **四角 marker 全在** = 整块设备视口按 50% 合成进这块 view；
 *    · metrics{scale:0.5} 但 view 给设备原尺寸 → 内容只占 view 左上四分之一（说明 view 必须
 *      恰好等于 设备×scale）。
 *  （早先一版误判成"scale 只作用于截图"，是因为那次的测试页只有单色背景，裁剪与缩放看起来一样。）
 *
 *  于是关系恒为：view = 视口 × scale，metrics.scale = 我们说的"显示缩放"，zoomFactor 一律 1
 *  （全局那档缩放在模拟态下让位，两个一起写会叠乘）。 */
/** 这块地方最多能把设备缩放到多大还完整装得下。 */
function deviceFitScale(d, area) {
  if (!area || !hasArea(area) || !(d.w > 0) || !(d.h > 0)) return 1;
  return Math.min(area.width / d.w, area.height / d.h);
}

function deviceLayout(rect, win) {
  const bar = { x: rect.x, y: rect.y, width: rect.width, height: Math.min(DEVICE_BAR_H, rect.height) };
  const area = { x: rect.x, y: rect.y + bar.height, width: rect.width, height: Math.max(0, rect.height - bar.height) };
  const d = deviceOf(win);
  // 外壳（边框 + 投影留白）**先占地**：屏幕能用的是扣掉它之后剩下的，否则边框会被面板边裁掉。
  const sh = deviceSkin();
  const padX = sh.pad + sh.bezelX;
  const inner = {
    x: area.x + padX,
    y: area.y + sh.pad + sh.bezelTop,
    width: Math.max(1, area.width - padX * 2),
    height: Math.max(1, area.height - (sh.pad + sh.bezelTop) - (sh.pad + sh.bezelBottom)),
  };
  const fit = deviceFitScale(d, inner);
  // "适应" = 装得下的最大倍率，但不放大过 1:1；手动档 = 用户选的那个数。
  const want = typeof win._deviceZoom === "number" && win._deviceZoom > 0 ? win._deviceZoom : Math.min(1, fit);
  // **手动档也夹到装得下为止。** 超出去只有两种下场：要么画面被面板裁掉（用户报的"戳出去"），
  // 要么像上一版那样把视口压小去迁就面板（用户报的"内容扁了"）—— 两个都不能要。
  // 想真的"超出 + 滚动"就得用 metrics 的 viewport 子矩形渲染，实测**点击坐标会错**
  // （偏移 y=300 后点 view 的 (100,100)，页面收到的还是 (100,100)，既没缩放也没偏移），
  // 一个点不准的浏览器没法用，所以这条路不走。
  const zoom = Math.max(0.1, Math.min(want, fit));
  const fw = Math.max(1, Math.min(inner.width, Math.round(d.w * zoom)));
  const fh = Math.max(1, Math.min(inner.height, Math.round(d.h * zoom)));
  // 屏幕（= 网页 view）居中；外壳把它整个包住，一起居中在 area 里。
  const shellW = fw + padX * 2;
  const shellH = fh + (sh.pad + sh.bezelTop) + (sh.pad + sh.bezelBottom);
  const shell = {
    x: area.x + Math.round((area.width - shellW) / 2),
    y: area.y + Math.round((area.height - shellH) / 2),
    width: shellW,
    height: shellH,
  };
  const frame = { x: shell.x + padX, y: shell.y + sh.pad + sh.bezelTop, width: fw, height: fh };
  return { bar, area, inner, shell, frame, zoom, want, capped: want - zoom > 0.005, skin: sh };
}

/** 开着设备模拟时，网页 view 收成居中的那块设备画面（四周留白露出外壳底色 = Chrome 那圈灰）。 */
function deviceFrameRect(rect, win) {
  if (!win || !win._deviceEmulation || !hasArea(rect)) return rect;
  const L = deviceLayout(rect, win);
  // 算出来的实际倍率记下来给设备栏显示（present 那边拿不到面板矩形，自己算不了）
  win._deviceZoomEff = L.zoom;
  win._deviceZoomCapped = L.capped;
  return L.frame;
}

/** 一次算齐：网页矩形、devtools 矩形、中缝矩形、拖拽轴向。**分栏几何的唯一出处**——
 *  applyBounds、拖拽换算、⋮ 菜单都从这里读，不各算各的。
 *
 *  dev 为 null = 这一轮不分栏（没开 devtools / 独立窗口形态 / 视口太小），网页占满整块。 */
function devtoolsLayout(anchor, win) {
  const none = { page: anchor, dev: null, seam: null, axis: "col" };
  if (!win || !win._devtoolsView || !hasArea(anchor)) return none;
  const dock = normalizeDock(win._devtoolsDock);
  if (dock === "undock") return none; // 独立窗口：网页占满，几何由那个窗口自己管
  // **三块严丝合缝排开：page | seam | dev，总和恰好等于锚点矩形**，那条缝是有意画出来的分隔条
  // （Chrome 的 dock 分隔条也是这么一条）。
  //
  // **但网页要多伸 SPLITTER_THICKNESS-1 个像素、钻到中缝底下。** 中缝这条 view 只画贴着 devtools
  // 那一侧的 1px，其余像素是透明的命中区；不让网页垫在下面的话，那几个透明像素透出的是**外壳
  // 底色**（.cobrowser-viewport-anchor 没有自己的背景，就是面板的浅色）—— 网页浅色时看不出来，
  // 一旦网页整片深色（用户在 devtools 里选中 html 根节点、蓝色高亮盖满网页）就是一条浅色缝，
  // 用户报的正是它。垫上之后，网页之外只剩那画出来的 1px。
  // 透明能不能真的合成？能 —— 反圆角遮罩 cornerMasks 与 ⋮ 下拉 chromeView 都是这么盖在网页上的。
  // 代价：网页最靠缝的这 2px 被中缝吃掉鼠标事件（等于把拖拽命中区做宽了一点），可以接受。
  const LINE_PX = 1; // 中缝真正画出来的那一条，见 bridge/cobrowser-splitter.html
  if (dock === "bottom") {
    const h = clampSpan(win._devtoolsHeight, anchor.height, DEVTOOLS_MIN_HEIGHT, DEVTOOLS_DEFAULT_HEIGHT);
    if (!h) return { ...none, axis: "row" };
    const pageH = Math.max(0, anchor.height - h - SPLITTER_THICKNESS);
    return {
      page: { ...anchor, height: Math.max(0, anchor.height - h - LINE_PX) },
      dev: { x: anchor.x, y: anchor.y + pageH + SPLITTER_THICKNESS, width: anchor.width, height: h },
      seam: { x: anchor.x, y: anchor.y + pageH, width: anchor.width, height: SPLITTER_THICKNESS },
      axis: "row",
    };
  }
  const w = clampSpan(win._devtoolsWidth, anchor.width, DEVTOOLS_MIN_WIDTH, DEVTOOLS_DEFAULT_WIDTH);
  if (!w) return none;
  if (dock === "left") {
    // 线画在中缝的左沿（贴 devtools），网页从线右边一格起，垫住剩下的透明像素。
    return {
      page: { ...anchor, x: anchor.x + w + LINE_PX, width: Math.max(0, anchor.width - w - LINE_PX) },
      dev: { x: anchor.x, y: anchor.y, width: w, height: anchor.height },
      seam: { x: anchor.x + w, y: anchor.y, width: SPLITTER_THICKNESS, height: anchor.height },
      axis: "col",
    };
  }
  const pageW = Math.max(0, anchor.width - w - SPLITTER_THICKNESS);
  return {
    page: { ...anchor, width: Math.max(0, anchor.width - w - LINE_PX) },
    dev: { x: anchor.x + pageW + SPLITTER_THICKNESS, y: anchor.y, width: w, height: anchor.height },
    seam: { x: anchor.x + pageW, y: anchor.y, width: SPLITTER_THICKNESS, height: anchor.height },
    axis: "col",
  };
}

function isWindowDevToolsOpen(win) {
  return !!(win && (win._devtoolsView || win._devtoolsDetached));
}

// ── 为什么这里没有 Chrome 那组「Dock side / Close」（试过了，此路不通，别再走一遍）──────
//
// devtools 前端要不要渲染那组控件，取决于它启动时读到的 URL 参数 can_dock —— 而 Electron 生成
// 的 devtools URL 里 **can_dock 恒为空**（原生 detach 与自建宿主两种模式都一样，实测）。
// 于是前端认定"宿主不支持停靠"，⋮ 菜单里只剩一句 "DevTools is undocked"。
//
// 唯一能改到那个参数的时机是**加载之前**，而 URL 由 Electron 内部拼、我们插不进去。退而求其次
// 「加载完再用改过的 URL 重载一次」确实能让那组 UI 长出来（曾以此实现，见 git 历史 fb29aed），
// 但**代价是 devtools 与页面的连接断掉**——实测对照（Elements 树里找被调试页面的标记）：
//     不重载：<html><head></head><body><h1 id="m">HELLO_MARKER_42</h1>…  ✓ 连着
//     重载  ：""                                                          ✗ 空壳
// 重载后再补一次 setDevToolsWebContents + openDevTools 重新绑定，同样是空壳。
// 原因是 Electron 只为**它自己发起的那次导航**建立 inspector 会话，我们一 loadURL 就把它换掉了。
// 用户看到的症状正是这个：devtools 界面在、但左边一片空（Elements 树没有内容），
// "根本没跟主页面联动"。
//
// 现代 devtools 是 ESM、内部对象（DockController 等）不挂全局，也没法在运行时把 canDock 打开。
// 所以普通模式不能冒充 Chromium 原生宿主控件；我们在 DevTools 同一顶栏补一组明确标成应用宿主的
// Dock / Close 控件（底层仍调用 setWindowDevToolsDock / closeWindowDevTools），外壳 ⋮ 只作备用入口。
// 面板本体与调试连接仍是 Electron 标准 DevTools，不需要为此开进程级调试端口。
// **能连上页面的 devtools 才是 devtools**，这条取舍没有第二种选法。

// ── 中缝拖拽条 ────────────────────────────────────────────────────────────────
/** 网页与 devtools 之间那条可拖的缝。**只能是原生 view，不能是 DOM**：外壳的 DOM 永远盖不住
 *  WebContentsView（cornerMasks / chromeView 之所以也做成原生 view，是同一个原因）。
 *
 *  拖拽期间会把这条窄条**临时放大成沿缝的一条带**（不着色、只吃鼠标）：不这么做的话，指针稍微
 *  快一点离开那几个像素，事件就落到网页 view 上、拖拽当场断掉——原生 view 之间没有 DOM 那种
 *  pointer capture 可用。放大是这套方案能跟手的关键。
 *
 *  坐标一律用 **screenX/screenY**：拖拽中这条 view 自己的几何在变，页面内坐标系跟着变，
 *  只有屏幕坐标是稳的。 */
const splitterView = {
  view: null,
  ready: false,
  visible: false,
  axis: "", // 已下发给页面的轴向（col/row），变了才 executeJavaScript
  dragging: false,
  drag: null, // { wid, dock, startX, startY, startW, startH }
  orderDirty: true,
  /** 那条线的颜色：从 devtools 顶栏量回来的（见 SEAM_LINE_COLOR_JS），null = 还没量到，
   *  页面用自己那套 @media 兜底值。 */
  lineColor: null,
  /** 拖拽期间已下发的「线在放大带里的偏移」（px）；null = 还没发过。 */
  linePos: null,
};

function ensureSplitterView() {
  if (splitterView.view) return splitterView.view;
  const v = new WebContentsView({
    webPreferences: {
      preload: path.join(chromeAppRoot(), "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  try {
    v.setBackgroundColor("#00000000");
  } catch (_e) {}
  splitterView.view = v;
  splitterView.orderDirty = true;
  try { deps?.registerMotionWebContents?.(v.webContents); } catch (_e) {}
  v.webContents.on("did-finish-load", () => {
    splitterView.ready = true;
    // **首开 F12 的坑**：applySplitterBounds 会先于这次 did-finish-load 跑（view 刚建、页面还在载），
    // 那一轮的类名下发不出去；而它只在"类名变了"时才发，于是页面永远停在 HTML 里那个默认的
    // class="col" —— 没有 side-* 就没有任何 background 规则，线一条都不画（用户报的"首开没有分界线"）。
    // 所以：类名照常记在 splitterView.axis 上（不管 ready 与否），页面一就绪就把记着的那份补发。
    sendSplitterClass(splitterView.axis);
    splitterView.linePos = null; // 内联的 --line-pos 随重载没了，下一帧重发
    pushSeamLineColor(); // 内联样式随重载丢了，补一次
  });
  try {
    void v.webContents.loadFile(path.join(chromeAppRoot(), "bridge", "cobrowser-splitter.html"));
  } catch (_e) {}
  return v;
}

function raiseSplitterView() {
  const mainWin = getMainWindow();
  if (!mainWin || !splitterView.view) return;
  try {
    mainWin.contentView.addChildView(splitterView.view); // 重复 add = 提到最顶（同 cornerMasks）
    splitterView.orderDirty = false;
  } catch (_e) {}
}

/** 把轴向/侧别类名下发给中缝页面。页面没就绪时不发 —— did-finish-load 会拿 splitterView.axis 补。 */
function sendSplitterClass(cls) {
  const v = splitterView.view;
  if (!v || !splitterView.ready || !cls) return;
  try {
    void v.webContents.executeJavaScript(`document.body.className=${JSON.stringify(cls)}`);
  } catch (_e) {}
}

// ── 中缝那条线的颜色：跟 devtools 顶栏走 ──────────────────────────────────────
// 用户要"分界线跟 devtools header 一样的颜色"。**不硬编码**（硬编码必然跟着 Chromium 改版飘），
// 直接去前端量那块顶栏的 computed background-color。
//
// 实测要点（探针，Electron 40 / Chromium 144）：
//  · .tabbed-pane-header 在 **shadow DOM 里**（document.querySelector 够不着，逐层穿 shadowRoot
//    才命中，depth=1）—— 所以下面这段是个带 shadowRoot 递归的查找，不是一句选择器；
//  · 亮色读到 color(srgb 0.878275 0.910588 0.964078)（≈#e0e8f6），暗色 rgb(0, 63, 102)；
//  · 与窗口 active/inactive **无关**（两种 body class 下同值），所以不必跟焦点，只在
//    「devtools 打开」和「系统主题变化」两处读；
//  · devtools 前端主题跟系统走（uiTheme 没设 = systemPreferred），nativeTheme 一变它**不用重载**
//    就换色（实测），我们跟着 nativeTheme 的 updated 重读即可。
const SEAM_LINE_COLOR_JS = `(() => {
  const ok = (c) => !!c && c !== "transparent" && !/rgba\\(0, 0, 0, 0\\)/.test(c);
  const seen = new Set();
  const find = (root, depth) => {
    if (!root || depth > 6 || seen.has(root)) return null;
    seen.add(root);
    let els = [];
    try { els = root.querySelectorAll("*"); } catch (e) { return null; }
    for (const el of els) {
      const cn = el.className;
      const cls = String((cn && cn.baseVal !== undefined ? cn.baseVal : cn) || "");
      if (/\\btabbed-pane-header\\b/.test(cls)) {
        const r = el.getBoundingClientRect();
        // 认的是**最顶上那条横贯的顶栏**，不是抽屉（Console 那半扇）里的同名元素
        if (r.y < 8 && r.width > 40 && r.height > 12 && r.height < 60) {
          const bg = getComputedStyle(el).backgroundColor;
          if (ok(bg)) return { via: "tabbed-pane-header", color: bg };
        }
      }
      if (el.shadowRoot) { const hit = find(el.shadowRoot, depth + 1); if (hit) return hit; }
    }
    return null;
  };
  const hit = find(document, 0);
  if (hit) return hit;
  // 顶栏还没搭出来（刚 loadURL 那会儿）：先用 devtools 自己的底色变量顶一阵，随后重试。
  const v = getComputedStyle(document.body).getPropertyValue("--sys-color-cdt-base-container").trim();
  if (ok(v)) return { via: "--sys-color-cdt-base-container", color: v };
  const b = getComputedStyle(document.body).backgroundColor;
  return ok(b) ? { via: "body", color: b } : null;
})()`;

/** 读回来的值要塞进中缝页面的 CSS 自定义属性，先做一道形状校验（不是安全边界，是防脏值）。 */
function looksLikeCssColor(s) {
  const v = String(s || "").trim();
  return !!v && v.length < 120 && /^[#a-z0-9(),.%/\s-]+$/i.test(v) && !/[;{}<>]/.test(v);
}

/** 拖拽期间告诉页面「那条线该画在这条放大带的第几个像素」。
 *
 *  静止态页面自己就知道（线贴着 devtools 那一侧，见 side-* 规则）；一旦放大成带，页面的坐标系
 *  与真实中缝就脱钩了 —— 几何只有主进程手里有。所以逐帧把带内偏移发过去：
 *    offset = 真实中缝在带里的位置，再加上"线在中缝里的位置"（右/下停靠贴末像素，左停靠贴首像素）。
 *  值没变就不发（夹到上下限时中缝不动，这里自然也静默）。 */
function sendSplitterLinePos(offset, side) {
  const v = splitterView.view;
  if (!v || !splitterView.ready) return;
  const px = Math.max(0, Math.round(offset) + (side === "left" ? 0 : SPLITTER_THICKNESS - 1));
  if (splitterView.linePos === px) return;
  splitterView.linePos = px;
  try {
    v.webContents.send("cobrowserSplitter:line", px);
  } catch (_e) {}
}

/** 把当前线色下发给中缝页面。内联在 :root 上，压过页面里那两条 @media 兜底规则。 */
function pushSeamLineColor() {
  const v = splitterView.view;
  if (!v || !splitterView.ready || !splitterView.lineColor) return;
  try {
    void v.webContents.executeJavaScript(
      `document.documentElement.style.setProperty("--line", ${JSON.stringify(splitterView.lineColor)})`,
    );
  } catch (_e) {}
}

function setSeamLineColor(color) {
  if (!looksLikeCssColor(color) || color === splitterView.lineColor) return;
  splitterView.lineColor = color;
  pushSeamLineColor();
}

function anyWindowWithDevTools() {
  for (const win of windows.values()) if (win && win._devtoolsView) return win;
  return null;
}

async function readDevToolsHeaderColor(win) {
  const wc = win && win._devtoolsView && win._devtoolsView.webContents;
  if (!wc || wc.isDestroyed()) return null;
  try {
    const r = await wc.executeJavaScript(SEAM_LINE_COLOR_JS);
    return r && looksLikeCssColor(r.color) ? r : null;
  } catch (_e) {
    return null;
  }
}

/** 重试式重读。两条路等的**不是一回事**，靠 stopOnHit 区分：
 *
 *  · 开 devtools（stopOnHit=true）：等的是**顶栏出现** —— loadURL 落地那一刻只读得到 CSS 变量，
 *    ~300ms 后才有 .tabbed-pane-header。读到顶栏本体就收工。
 *  · 换主题（stopOnHit=false）：等的是**颜色变化**，这时顶栏一直都在。实测切主题后
 *    **0ms 读到的还是旧色，50ms 才变**；早停就把旧色永久留下 —— 用户报的"分界线不跟着亮暗
 *    实时切换"正是它（updated 事件本身是照发的，devtools 也确实自己换了色，就是我们读早了）。
 *
 *  一直读不到就留着 CSS 变量那个近似值，再不行中缝页面里还有一套 @media 硬编码兜底。 */
function scheduleSeamLineColorSync(win, delays = [250, 800, 2000, 5000], stopOnHit = true) {
  const [ms, ...rest] = delays;
  if (ms == null) return;
  setTimeout(() => {
    void readDevToolsHeaderColor(win).then((hit) => {
      if (hit) setSeamLineColor(hit.color);
      const settled = stopOnHit && hit && hit.via === "tabbed-pane-header";
      if (!settled && rest.length) scheduleSeamLineColorSync(win, rest, stopOnHit);
    });
  }, ms);
}

/** 中缝该跟哪一个 devtools 走：优先此刻上屏的那一页（缝本来就画在它旁边）。 */
function windowForSeamLine() {
  const p = presentedWindow();
  if (p && p._devtoolsView) return p;
  return anyWindowWithDevTools();
}

/** 主题一变（外壳里切亮/暗会写进程级 nativeTheme.themeSource，见 ipcHandlers 的 setAppearance），
 *  devtools 自己就换色（不重载，实测 ~50ms 到位），中缝跟着重读。
 *  **整串跑完、不早停** —— 理由见 scheduleSeamLineColorSync。 */
let iconThemeValue = nativeTheme.shouldUseDarkColors;
let iconThemeEpoch = 0;
function currentIconThemeEpoch() {
  const value = nativeTheme.shouldUseDarkColors;
  if (value !== iconThemeValue) { iconThemeValue = value; iconThemeEpoch++; }
  return iconThemeEpoch;
}
function watchThemeForSeamLine() {
  if (watchThemeForSeamLine.wired) return;
  watchThemeForSeamLine.wired = true;
  try {
    nativeTheme.on("updated", () => {
      // Event/updated delivery can interleave: don't cancel new-theme events.
      currentIconThemeEpoch();
      broadcastIconVariants('theme');
      const win = windowForSeamLine();
      if (win) scheduleSeamLineColorSync(win, [80, 250, 700, 1500], false);
    });
  } catch (_e) {}
}

/** 拖拽期间的加宽带：沿缝方向铺满，垂直方向各留 DRAG_BAND_PX，且不超出视口。 */
// 拖拽时向两侧各放大这么多来接住鼠标。**收得很小是有原因的**：这条 view 的透明在实际合成里
// 靠不住（用户实测：放大后是一整块灰矩形），所以放大范围必须小到"万一画出底色也不碍眼"。
// 30px 足够兜住正常拖速——而且拖拽中缝本来就跟着光标走，光标只有在夹到上下限时才会离开它。
const DRAG_BAND_PX = 30;
function dragBandRect(seam, axis, full) {
  if (!seam || !full) return null;
  if (axis === "row") {
    const y = Math.max(full.y, seam.y - DRAG_BAND_PX);
    const bottom = Math.min(full.y + full.height, seam.y + seam.height + DRAG_BAND_PX);
    return { x: seam.x, y, width: seam.width, height: Math.max(seam.height, bottom - y) };
  }
  const x = Math.max(full.x, seam.x - DRAG_BAND_PX);
  const right = Math.min(full.x + full.width, seam.x + seam.width + DRAG_BAND_PX);
  return { x, y: seam.y, width: Math.max(seam.width, right - x), height: seam.height };
}

/** rect=null 表示这一轮不需要中缝（没分栏 / 下屏）。拖拽中会加宽成沿缝的一条带。 */
function applySplitterBounds(rect, axis, full, side) {
  // 拖拽进行中绝不撤掉这条 view：拖到极限时 devtoolsLayout 可能算出"这一轮不分栏"（seam 为 null），
  // 一撤 view 就再也收不到 mouseup —— 主进程会永远停在铺满整块的拖拽态上，网页从此点不动。
  if (!rect && splitterView.dragging && splitterView.view) {
    try {
      splitterView.view.setVisible(true);
    } catch (_e) {}
    return;
  }
  if (!rect) {
    if (splitterView.view && splitterView.visible) {
      splitterView.visible = false;
      try {
        splitterView.view.setVisible(false);
      } catch (_e) {}
    }
    return;
  }
  const v = ensureSplitterView();
  // 样式类先于几何下发：反过来的话，view 已经放大、页面还停在静止态的底色上，
  // 那几帧就是一整块灰 —— 正是用户看到的"拖起来变成灰色大矩形"。
  const sideCls = side === "left" ? " side-left" : side === "bottom" ? " side-bottom" : " side-right";
  const wantCls = `${axis === "row" ? "row" : "col"}${sideCls}${splitterView.dragging ? " dragging" : ""}`;
  if (splitterView.axis !== wantCls) {
    // 先记账再下发：页面还没 ready 时也要记住，好让 did-finish-load 补发（见那边的注释）。
    splitterView.axis = wantCls;
    if (splitterView.ready) sendSplitterClass(wantCls);
  }
  // 拖拽期间把这条缝**适度**放大来接住鼠标（指针一快就会离开这 3px，原生 view 之间没有 DOM 那种
  // pointer capture）。**只放大成沿缝的一条带，不再铺满整块视口**：铺满意味着这条 view 要在
  // 拖拽全程盖住两边的内容，一旦它的透明没能合成，用户看到的就是整块糊住——而拖拽恰恰是最需要
  // 看清两边宽度的时候。带宽 ±DRAG_BAND 足够跟上正常拖速，视觉影响也只在缝附近。
  const band = splitterView.dragging && full ? dragBandRect(rect, axis, full) : null;
  const target = band || rect;
  // 线的位置**先于**几何下发，理由同类名：反过来的话会有几帧线还停在上一处。
  if (band) sendSplitterLinePos(axis === "row" ? rect.y - band.y : rect.x - band.x, side);
  try {
    v.setBounds(roundRect(target));
    v.setVisible(true);
    splitterView.visible = true;
  } catch (_e) {}
  if (splitterView.orderDirty) raiseSplitterView();
}

// ── 独立窗口形态（undock）──────────────────────────────────────────────────────
/** 把 devtools view 搬进一个**我们自建的** BrowserWindow。
 *
 *  为什么不用 Electron 原生的 detach 窗口：那个窗口不作为 BrowserWindow 暴露（实测
 *  `getAllWindows()` 里根本没有它），拿不到句柄 → 位置、尺寸、标题、关闭统统不可控。
 *  而 WebContentsView **可以跨窗口搬家**（实测：removeChildView + addChildView 之后 devtools
 *  仍然连着页面、还能再搬回来），于是自建窗口是更好的那条路。 */
function ensureUndockWindow(win) {
  if (win._devtoolsWindow && !win._devtoolsWindow.isDestroyed()) return win._devtoolsWindow;
  const w = new BrowserWindow({
    width: 900,
    height: 640,
    title: "开发者工具",
    backgroundColor: "#1e1e1e",
    show: true,
  });
  win._devtoolsWindow = w;
  // 主窗口没了，若该页面属于主窗口（非辅助窗口宿主），独立 devtools 跟着关掉；
  // 若该页面正宿主在独立辅助窗口中，主窗口关闭不应杀死辅助窗口的 DevTools！
  // 同时绑定被调试页面自身的 destroyed 事件，避免产生孤儿 DevTools 窗口。
  try {
    const inspectedWc = win.view && win.view.webContents;
    if (inspectedWc && !inspectedWc.isDestroyed()) {
      inspectedWc.once("destroyed", () => {
        try {
          if (w && !w.isDestroyed()) w.destroy();
        } catch (_e) {}
      });
    }
  } catch (_e) {}
  try {
    const mainWin = getMainWindow();
    if (mainWin) {
      mainWin.once("closed", () => {
        try {
          if (isAuxHosted(win.id)) return;
          if (w && !w.isDestroyed()) w.destroy();
        } catch (_e) {}
      });
    }
  } catch (_e) {}
  const layout = () => {
    try {
      const b = w.getContentBounds();
      if (win._devtoolsView) win._devtoolsView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
    } catch (_e) {}
  };
  w.on("resize", layout);
  w.on("closed", () => {
    // 关掉这个窗口 = 关掉 devtools（与浏览器的一贯语义一致）。窗口销毁时它的子 view 也随之作废，
    // 所以这里只清状态、不再去 removeChildView。
    win._devtoolsWindow = null;
    win._devtoolsView = null;
    try {
      const wc = win.view && win.view.webContents;
      if (wc && !wc.isDestroyed()) wc.closeDevTools();
    } catch (_e) {}
    applyBounds();
  });
  setTimeout(layout, 0);
  return w;
}

/** 切换 devtools 的停靠形态。devtools 没开着时只记偏好（下次开就按它来）。 */
function setWindowDevToolsDock(win, dock) {
  let next = normalizeDock(dock);
  const prev = normalizeDock(win && win._devtoolsDock);
  if (!win) return false;
  // Aux-hosted pages cannot dock onto the main window's splitter; keep them undocked
  // without clobbering the user's preferred dock side for main-window tabs.
  if (isAuxHosted(win.id) && next !== "undock") {
    next = "undock";
    win._devtoolsDock = "undock";
    syncDevToolsDockState(win);
    return true;
  }
  win._devtoolsDock = next;
  try {
    settings.writeWindowCloseSetting({ cobrowserDevtoolsDock: next });
  } catch (_e) {}
  if (!win._devtoolsView || next === prev) {
    applyBounds();
    return true;
  }
  const mainWin = getMainWindow();
  if (next === "undock") {
    const w = ensureUndockWindow(win);
    try {
      if (mainWin) mainWin.contentView.removeChildView(win._devtoolsView);
    } catch (_e) {}
    try {
      w.contentView.addChildView(win._devtoolsView);
      const b = w.getContentBounds();
      win._devtoolsView.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
      if (typeof win._devtoolsView.setVisible === "function") win._devtoolsView.setVisible(true);
    } catch (_e) {}
  } else if (prev === "undock") {
    const w = win._devtoolsWindow;
    win._devtoolsWindow = null;
    try {
      if (w && !w.isDestroyed()) w.contentView.removeChildView(win._devtoolsView);
    } catch (_e) {}
    try {
      if (mainWin) mainWin.contentView.addChildView(win._devtoolsView);
    } catch (_e) {}
    // 先摘 closed 监听再销毁：那个回调是给"用户自己关窗口"用的（= 关 devtools），
    // 这里是"搬回内嵌"，不能顺手把 devtools 也关了。
    try {
      if (w && !w.isDestroyed()) {
        w.removeAllListeners("closed");
        w.destroy();
      }
    } catch (_e) {}
    // 重新回到主窗口视图树的最顶，遮罩/chrome/中缝都要再提一次层。
    cornerMasks.orderDirty = true;
    splitterView.orderDirty = true;
    if (deviceBarView.visible) deviceBarView.orderDirty = true;
    if (chromeView.visible) chromeView.orderDirty = true;
  }
  applyBounds();
  syncDevToolsDockState(win); // 让 devtools 自己的 Dock side 菜单也跟着高亮到新形态
  return true;
}

// ── devtools 自带 Dock side / Close 的意图回传 ────────────────────────────────
//
// Chromium 前端若长出原生按钮，**切换动作它自己做不到** —— dock 是宿主的事，它只能
// "请求"。实测它的请求方式有两条，都接住（换边未必重新调 setIsDocked，所以 currentDockState
// 那条才是主判据）：
//   · InspectorFrontendHost.setIsDocked([bool, null])
//   · localStorage.currentDockState = "right"|"left"|"bottom"|"undocked"
// 回传用带前缀的 console.log —— devtools:// 页面上 preload 靠不住，console-message 实测可用。
// 收到之后调我们自己的 setWindowDevToolsDock / closeWindowDevTools：**前端表达意图，我们执行**。
const DEVTOOLS_DOCK_MARK = "__FLOPS_DEVTOOLS__";
/** 装桥后的静默窗口：前端加载完会**自己写一次** currentDockState（外部宿主下写的是 "undocked"），
 *  那不是用户意图，照单执行的话每次开 devtools 都会立刻弹成独立窗口。 */
const DEVTOOLS_DOCK_SETTLE_MS = 1500;
const DEVTOOLS_DOCK_BRIDGE_JS = `(() => {
  if (window.__flopsDockBridge) return "already";
  window.__flopsDockBridge = true;
  const emit = (kind, value) => { try { console.log(${JSON.stringify(DEVTOOLS_DOCK_MARK)} + kind + ":" + value); } catch (e) {} };
  const readSide = () => { try { return String(JSON.parse(localStorage.getItem("currentDockState") || '""') || ""); } catch (e) { return ""; } };
  try {
    const ls = window.localStorage;
    const orig = ls.setItem.bind(ls);
    ls.setItem = (k, v) => {
      if (k === "currentDockState") {
        let side = String(v == null ? "" : v);
        try { side = String(JSON.parse(v)); } catch (e) { side = side.replace(/"/g, ""); }
        // 主进程自己回写 undocked 时不要当成用户意图往回报，否则会被理解成"用户要独立窗口"。
        if (window.__flopsDockQuiet) return orig(k, v);
        emit("dock", side);
        // **永远钉在 undocked**：前端若在**加载时**读到停靠态，就会在自己的 root 里给"被调试
        // 页面"预留一块（实测 380 宽的视口里，面板只占右侧 250、左边 151 空着 —— 那正是用户
        // 报的"左边 1/3 空 DOM"）。真正的停靠由我们的原生 view 做，所以前端必须一直以为自己
        // 是独立窗口，才会铺满分给它的那块。它这一刻的内存状态爱是什么是什么，不落盘就行。
        return orig(k, JSON.stringify("undocked"));
      }
      return orig(k, v);
    };
  } catch (e) {}
  const host = window.InspectorFrontendHost;
  if (host) {
    if (typeof host.setIsDocked === "function") {
      const o = host.setIsDocked.bind(host);
      host.setIsDocked = (...a) => { const r = o(...a); emit("dock", readSide() || (a[0] ? "right" : "undocked")); return r; };
    }
    // 工具栏那颗关闭键。**不透传原方法**：它关不掉我们这个 view，真正的关闭由主进程负责。
    if (typeof host.closeWindow === "function") host.closeWindow = () => { emit("close", "1"); };
  }
  // ── 顶栏关闭键：普通模式没有 Chromium 宿主的 Close，我们只补这一颗 ──────────────
  // 插在 .tabbed-pane-header 的末尾：那是个 display:flex 的行，三个孩子分别是
  // 左工具栏(0 0 auto) / 标签区(1 1 auto) / 右工具栏(0 0 auto)，追加一个 flex:0 0 auto 的按钮
  // 就自然落在最右、标签区自己让位（实测 390 宽的面板里按钮落在 x=362、26x26，没有溢出）。
  // 颜色一律走 devtools 自己的设计变量，明暗主题都跟着它走；变量没了才回落到写死的灰。
  // 点击不走 InspectorFrontendHost.closeWindow（外部宿主下它关不掉我们这个 view，实测），
  // 而是复用上面那条 console 回传通道，由主进程调 closeWindowDevTools。
  const mountCloseControl = () => {
    const findHeader = (root, d) => {
      if (!root || d > 6) return null;
      let els = []; try { els = root.querySelectorAll("*"); } catch (e) { return null; }
      for (const el of els) {
        const cn = el.className;
        const cls = String((cn && cn.baseVal !== undefined ? cn.baseVal : cn) || "");
        if (/(^| )tabbed-pane-header( |$)/.test(cls)) {
          const r = el.getBoundingClientRect();
          if (r.y < 8 && r.width > 40) return el; // 最顶上那条，不是抽屉里的同名元素
        }
        if (el.shadowRoot) { const h = findHeader(el.shadowRoot, d + 1); if (h) return h; }
      }
      return null;
    };
    const header = findHeader(document, 0);
    if (!header) return false;
    const root = header.getRootNode();
    if (root.querySelector && root.querySelector("#__flops-devtools-host-controls")) return true;
    const st = document.createElement("style");
    st.textContent =
      '#__flops-devtools-host-controls{position:relative;flex:0 0 auto;height:26px;margin:0 2px 0 0;' +
      'display:inline-flex;align-items:center;gap:0}' +
      '#__flops-devtools-host-controls>button{width:26px;height:26px;padding:0;' +
      'display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:4px;' +
      'background:transparent;cursor:pointer;color:var(--sys-color-on-surface-subtle,#5f6368)}' +
      '#__flops-devtools-host-controls>button:hover{background:var(--sys-color-state-hover-on-subtle,rgba(31,31,31,.06))}' +
      '#__flops-devtools-host-controls>button:active{background:var(--sys-color-state-ripple-neutral-on-subtle,rgba(31,31,31,.12))}' +
      '#__flops-devtools-host-controls svg{width:16px;height:16px;display:block}';
    const controls = document.createElement("div");
    controls.id = "__flops-devtools-host-controls";
    window.__flopsHostControls = controls;
    const closeBtn = document.createElement("button");
    closeBtn.id = "__flops-close-devtools";
    closeBtn.title = "Close DevTools";
    closeBtn.setAttribute("aria-label", "Close DevTools");
    closeBtn.innerHTML =
      '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round">' +
      '<path d="M5 5l10 10M15 5L5 15"/></svg>';
    closeBtn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); emit("close", "1"); });
    controls.appendChild(closeBtn);
    header.appendChild(st);
    header.appendChild(controls);
    return true;
  };
  // ── 左上角那颗「切换设备工具栏」：接管它 ──────────────────────────────────
  // 它自己那套（DeviceModeView）在独立窗口态是藏起来的，点了只翻一个空转的开关 —— 所以我们
  // 截下点击、回传给主进程，由主进程用自己那条 CDP 真的去模拟（见 DEVICE_EMULATION 那段）。
  // 用 capture 阶段监听：前端的处理器照跑不误（它翻它的空转开关），我们只是搭个便车。
  const deviceBtn = () => {
    const out = [];
    const seen = new Set();
    const visit = (root, d) => {
      if (!root || d > 8 || out.length || seen.has(root)) return;
      seen.add(root);
      if (root.shadowRoot) visit(root.shadowRoot, d + 1);
      let els = []; try { els = root.querySelectorAll("*"); } catch (e) { return; }
      for (const el of els) {
        const j = el.getAttribute ? el.getAttribute("jslog") : null;
        if (j && j.indexOf("emulation.toggle-device-mode") >= 0) { out.push(el); return; }
        if (el.shadowRoot) visit(el.shadowRoot, d + 1);
      }
    };
    visit(document, 0);
    return out[0] || null;
  };
  const paintDevice = () => {
    const b = deviceBtn();
    if (b) { try { b.toggled = !!window.__flopsRealDevice; } catch (e) {} }
    return !!b;
  };
  window.__flopsPaintDevice = paintDevice;
  // 这颗按钮的点击**在 document 捕获阶段就吃掉**，前端自己那套处理器根本收不到。
  // 不这么做就是两家人同时往同一个 target 写 Emulation.*：实测前端会按它自己记着的设备
  // （上次选的 Nexus 5）改 UA、和我们的覆盖打架。吃掉之后实测：按钮状态不动、
  // emulation.show-device-mode 不变、页面视口/UA 全无变化 —— 干净地只剩我们一家。
  const isDeviceBtn = (t) => {
    let n = t;
    while (n) {
      const j = n.getAttribute ? n.getAttribute("jslog") : null;
      if (j && j.indexOf("emulation.toggle-device-mode") >= 0) return true;
      n = n.parentNode || n.host;
    }
    return false;
  };
  for (const type of ["pointerdown", "mousedown", "click", "pointerup", "mouseup"]) {
    document.addEventListener(type, (e) => {
      const t = e.composedPath ? e.composedPath()[0] : e.target;
      if (!isDeviceBtn(t)) return;
      e.stopImmediatePropagation();
      e.preventDefault();
      if (type === "click") { emit("device", "toggle"); setTimeout(paintDevice, 0); }
    }, true);
  }
  // 前端自己那份"设备模式开着"的记忆钉死在 false：万一历史版本留下 true，它会在加载时自己去模拟。
  try { window.__flopsDockQuiet = true; localStorage.setItem("emulation.show-device-mode", "false"); }
  catch (e) {} finally { window.__flopsDockQuiet = false; }
  const wireDevice = () => paintDevice();
  // 顶栏是异步搭的（实测：loadURL 落地那一刻还没有，~300ms 才有），所以铺一串重试，成了就收工。
  // 页面重载（切形态那次）后是新文档，桥整份会重注，这里自然跟着重挂 —— 不用另设监听。
  (() => {
    let left = [0, 200, 600, 1500, 3000];
    const tick = () => { if (!left.length) return; const ms = left.shift();
      setTimeout(() => { const a = mountCloseControl(); const b = wireDevice(); if (!a || !b) tick(); }, ms); };
    tick();
  })();
  // ── Dock side 那四颗图标的高亮：改 DOM，不碰前端状态机（原因见外面那段长注释）──────
  // 菜单是**每次打开现搭**的，且这四颗是 <devtools-button>，写它的 toggled 属性就会重渲染
  // （实测：内部 <button> 的 class 立刻多/少一个 "toggled"）。所以只要在菜单挂上 body 的那一刻
  // 把 toggled 改到真实那一项即可 —— 布局状态机全程不知情，自然也不会去排预留区。
  const dockButtons = (from) => {
    const out = []; const seen = new Set();
    const visit = (root, d) => {
      if (!root || d > 8 || out.length >= 4 || seen.has(root)) return;
      seen.add(root);
      // **起点自己也要查**：菜单挂上 body 的那个节点，内容就在它**自己的** shadow root 里
      // （实测链路：devtools-button ← … ← div.soft-context-menu ← div.widget ← #shadow(div.vbox)
      // ← 那个 body 子节点）。只查后代的话，从它出发一个也找不到 —— 这坑踩过一次。
      const rj = root.getAttribute ? root.getAttribute("jslog") : null;
      if (rj && rj.indexOf("current-dock-state-") >= 0) out.push(root);
      if (root.shadowRoot) visit(root.shadowRoot, d + 1);
      let els = []; try { els = root.querySelectorAll("*"); } catch (e) { return; }
      for (const el of els) {
        const j = el.getAttribute ? el.getAttribute("jslog") : null;
        if (j && j.indexOf("current-dock-state-") >= 0) out.push(el);
        if (out.length >= 4) return;
        if (el.shadowRoot) visit(el.shadowRoot, d + 1);
      }
    };
    visit(from || document, 0);
    return out;
  };
  // ── 普通模式把应用宿主 Dock side 放进 DevTools 自己的 ⋮ soft menu ─────────
  // Electron 45 的菜单结构不是公开 API，所以只在同时识别出 role=menu、soft-context-menu 与
  // get-devtools-mcp/main.toggle-drawer 版本锚点时动手；任何结构变化都直接返回 false，不移除、
  // 不包裹 DevTools 原节点。此时浏览器地址栏 ⋮ 的停靠入口仍可用，是刻意保留的降级路径。
  const patchMainMenu = (from) => {
    try {
      const all = []; const seen = new Set();
      const visit = (root, d) => {
        if (!root || d > 8 || seen.has(root)) return;
        seen.add(root);
        if (root.nodeType === 1) all.push(root);
        if (root.shadowRoot) visit(root.shadowRoot, d + 1);
        for (const el of root.querySelectorAll ? root.querySelectorAll("*") : []) {
          all.push(el);
          if (el.shadowRoot) visit(el.shadowRoot, d + 1);
        }
      };
      visit(from || document, 0);
      const agentItem = all.find((el) => String(el.getAttribute?.("jslog") || "").includes("get-devtools-mcp"));
      const knownAction = all.find((el) => String(el.getAttribute?.("jslog") || "").includes("main.toggle-drawer"));
      const anchor = agentItem || knownAction;
      const menu = anchor && anchor.parentElement;
      if (!menu || menu.getAttribute("role") !== "menu" || !menu.classList.contains("soft-context-menu")) return false;

      // 当前 Electron 45 的推广项只打开安装说明，不改变任何 Agent 权限。按稳定的 jslog context
      // 隐藏而不按英文文案匹配，避免语言切换误伤；未来标识变化就不隐藏，也不影响菜单本身。
      if (agentItem) {
        agentItem.hidden = true;
        agentItem.setAttribute("aria-hidden", "true");
        agentItem.tabIndex = -1;
        window.__flopsAgentPromoHidden = true;
      }

      // 若 Chromium 未来恢复原生 Dock side，绝不重复插入；只做推广项隐藏和真实态高亮。
      if (dockButtons(menu).length >= 4) {
        window.__flopsMenuDockRow = null;
        window.__flopsMenuRoot = menu;
        return true;
      }
      if (menu.querySelector("#__flops-devtools-dock-row")) return true;

      const outer = document.createElement("div");
      outer.id = "__flops-devtools-dock-row";
      outer.className = "soft-context-menu-item force-white-icons";
      outer.setAttribute("role", "menuitem");
      outer.setAttribute("aria-label", "Dock side");
      outer.tabIndex = -1;
      const custom = document.createElement("div");
      custom.className = "soft-context-menu-custom-item";
      const row = document.createElement("div");
      row.className = "flex-auto flex-centered location-menu";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", "Dock side");
      row.setAttribute("jslog", "Item; context: dock-side; track: keydown: ArrowDown|ArrowLeft|ArrowRight");
      const title = document.createElement("span");
      title.className = "dockside-title";
      title.textContent = "Dock side";
      const style = document.createElement("style");
      style.textContent =
        '#__flops-devtools-dock-row,#__flops-devtools-dock-row .soft-context-menu-custom-item,' +
        '#__flops-devtools-dock-row .location-menu,#__flops-devtools-dock-row .__flops-dock-toolbar,' +
        '#__flops-devtools-dock-row .__flops-dock-button{pointer-events:auto!important}' +
        '#__flops-devtools-dock-row .__flops-dock-toolbar{display:inline-flex;align-items:center;margin-left:auto}' +
        '#__flops-devtools-dock-row .__flops-dock-button{width:28px;height:28px;padding:0;display:inline-flex;' +
        'align-items:center;justify-content:center;border:0;border-radius:4px;background:transparent;cursor:pointer;' +
        'color:var(--sys-color-on-surface-subtle,#5f6368)}' +
        '#__flops-devtools-dock-row .__flops-dock-button:hover{' +
        'background:var(--sys-color-state-hover-on-subtle,rgba(31,31,31,.06))}' +
        '#__flops-devtools-dock-row .__flops-dock-button[data-active="1"]{' +
        'background:var(--sys-color-tonal-container,#d3e3fd);color:var(--sys-color-primary,#0b57d0)}' +
        '#__flops-devtools-dock-row .__flops-dock-button svg{width:18px;height:18px;display:block}';
      const toolbar = document.createElement("div");
      toolbar.className = "__flops-dock-toolbar";
      toolbar.setAttribute("role", "toolbar");
      toolbar.setAttribute("aria-label", "Dock side");
      const choices = [
        ["undock", '<rect x="3" y="6" width="10" height="10" rx="1.5"/><path d="M7 6V3h10v10h-4"/>', "Undock into separate window"],
        ["left", '<rect x="2.5" y="3" width="15" height="14" rx="1.5"/><path d="M8 3v14"/>', "Dock to left"],
        ["bottom", '<rect x="2.5" y="3" width="15" height="14" rx="1.5"/><path d="M2.5 11h15"/>', "Dock to bottom"],
        ["right", '<rect x="2.5" y="3" width="15" height="14" rx="1.5"/><path d="M12 3v14"/>', "Dock to right"],
      ];
      const buttons = [];
      const closeSoftMenu = () => {
        try { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, composed: true })); }
        catch (e) {}
      };
      for (const [side, icon, label] of choices) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "__flops-dock-button";
        button.dataset.flopsDock = side;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.setAttribute("aria-pressed", "false");
        button.setAttribute("jslog", "Toggle; track: click; context: current-dock-state-" + side);
        button.innerHTML = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4">' + icon + '</svg>';
        button.addEventListener("click", (event) => {
          event.preventDefault(); event.stopPropagation();
          closeSoftMenu();
          emit("host-dock", side);
        });
        toolbar.appendChild(button);
        buttons.push(button);
      }
      row.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        const active = buttons.findIndex((button) => button.matches(":focus-within") || button === document.activeElement);
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        const next = Math.max(0, Math.min(buttons.length - 1, (active < 0 ? 0 : active) + delta));
        try { buttons[next].focus(); } catch (e) {}
        event.preventDefault(); event.stopPropagation();
      });
      row.appendChild(title);
      row.appendChild(toolbar);
      custom.appendChild(style);
      custom.appendChild(row);
      outer.appendChild(custom);
      menu.insertBefore(outer, agentItem || menu.firstChild);
      window.__flopsInstallDockPointerRoot?.(menu.getRootNode());
      // SoftContextMenu 会在它自己的封装根里消费真实鼠标事件；直接塞进去的 DOM 能画出来，
      // 却不是它 action model 的一部分。把四个透明命中面放到 DevTools 顶层文档，严格覆盖
      // 图标矩形，让真实输入不再先经过 SoftContextMenu。视觉、焦点和 aria 仍由原行承担。
      try {
        window.__flopsDockHitOverlay?.remove();
        const overlay = document.createElement("div");
        overlay.id = "__flops-devtools-dock-hit-overlay";
        overlay.setAttribute("aria-hidden", "true");
        overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
        for (const button of buttons) {
          const rect = button.getBoundingClientRect();
          const hit = document.createElement("button");
          hit.type = "button";
          hit.tabIndex = -1;
          hit.dataset.flopsDockHit = button.dataset.flopsDock;
          hit.setAttribute("aria-hidden", "true");
          hit.style.cssText = "position:fixed;pointer-events:auto;opacity:0;margin:0;padding:0;border:0;cursor:pointer;" +
            "left:" + rect.left + "px;top:" + rect.top + "px;width:" + rect.width + "px;height:" + rect.height + "px";
          hit.addEventListener("pointerdown", (event) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            window.__flopsDockHitAt = Date.now();
            emit("host-dock", hit.dataset.flopsDockHit);
            overlay.remove();
            try {
              menu.dispatchEvent(new KeyboardEvent("keydown", {
                key: "Escape", code: "Escape", bubbles: true, composed: true,
              }));
            } catch (e) {}
          }, true);
          overlay.appendChild(hit);
        }
        document.body.appendChild(overlay);
        window.__flopsDockHitOverlay = overlay;
      } catch (e) {}
      window.__flopsMenuDockRow = outer;
      window.__flopsMenuRoot = menu;
      paintDock(outer);
      return true;
    } catch (e) {
      return false;
    }
  };
  window.__flopsPatchMainMenu = patchMainMenu;
  if (!window.__flopsDockPointerNavigation) {
    window.__flopsDockPointerNavigation = true;
    // SoftContextMenu 会在 pointerdown 阶段先关闭菜单；若只等 button.click，真实鼠标的
    // mouseup 到来时自定义行已经被移除。程序调用 element.click() 不经过这条路径，曾让
    // 回归探针误通过。只在我们自己的按钮命中时于 document capture 最早处理，其他原生
    // 菜单项完全不受影响。console-message 是同步发出的宿主意图，随后再让菜单正常收起。
    const onDockPointerDown = (event) => {
      if (event.button !== 0) return;
      const path = event.composedPath ? event.composedPath() : [];
      const button = path.find((node) => node?.dataset?.flopsDock);
      const row = window.__flopsMenuDockRow;
      if (!button || !row?.isConnected || !path.includes(row)) return;
      const side = String(button.dataset.flopsDock || "");
      if (!/^(undock|left|bottom|right)$/.test(side)) return;
      const now = Date.now();
      if (window.__flopsDockPointerSide === side && window.__flopsDockPointerAt
          && now - window.__flopsDockPointerAt < 250) return;
      window.__flopsDockPointerSide = side;
      window.__flopsDockPointerAt = now;
      event.preventDefault();
      event.stopImmediatePropagation();
      emit("host-dock", side);
      try {
        window.__flopsMenuRoot?.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape", code: "Escape", bubbles: true, composed: true,
        }));
      } catch (e) {}
    };
    // CDP/assistive input can produce either sequence; de-duplicate the paired pointer/mouse events.
    const roots = new WeakSet();
    window.__flopsInstallDockPointerRoot = (root) => {
      if (!root?.addEventListener || roots.has(root)) return;
      roots.add(root);
      root.addEventListener("pointerdown", onDockPointerDown, true);
      root.addEventListener("mousedown", onDockPointerDown, true);
    };
    window.__flopsInstallDockPointerRoot(document);
    window.__flopsInstallDockPointerRoot(window.__flopsMenuRoot?.getRootNode());
    document.addEventListener("pointerdown", (event) => {
      const overlay = window.__flopsDockHitOverlay;
      if (!overlay?.isConnected) return;
      const path = event.composedPath ? event.composedPath() : [];
      if (!path.includes(overlay)) setTimeout(() => overlay.remove(), 0);
    }, true);
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") window.__flopsDockHitOverlay?.remove();
    }, true);
  }
  if (!window.__flopsDockKeyNavigation) {
    window.__flopsDockKeyNavigation = true;
    document.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const row = window.__flopsMenuDockRow;
      const path = event.composedPath ? event.composedPath() : [];
      if (!row?.isConnected || !path.includes(row)) return;
      const buttons = [...row.querySelectorAll("[data-flops-dock]")];
      const active = buttons.findIndex((button) => button.matches(":focus"));
      const delta = event.key === "ArrowLeft" ? -1 : 1;
      const next = Math.max(0, Math.min(buttons.length - 1, (active < 0 ? 0 : active) + delta));
      try { buttons[next]?.focus(); } catch (e) {}
      event.preventDefault(); event.stopImmediatePropagation();
    }, true);
  }
  const paintDock = (from) => {
    const want = String(window.__flopsRealDock || "");
    if (!want) return 0;
    let n = 0;
    for (const b of dockButtons(from)) {
      const j = b.getAttribute("jslog") || "";
      const i = j.indexOf("current-dock-state-");
      const side = j.slice(i + "current-dock-state-".length).split(/[^a-z]/)[0];
      try {
        const active = side === want;
        b.toggled = active;
        if (b.dataset && b.dataset.flopsDock) b.dataset.active = active ? "1" : "0";
        if (b.hasAttribute?.("aria-pressed")) b.setAttribute("aria-pressed", active ? "true" : "false");
        n++;
      } catch (e) {}
    }
    return n;
  };
  window.__flopsPaintDock = paintDock;
  try {
    // **只看 body 的直接子节点，且只在新挂上来的那棵子树里找**：菜单是一层 glass pane 挂到
    // body 上的，这样 devtools 自己那些高频 DOM 变动（Elements/Console）一概不惊动，
    // 而挂上来的若是 tooltip 之类，遍历范围也就那么点大。
    new MutationObserver((records) => {
      for (const rec of records) {
        for (const node of rec.addedNodes || []) {
          if (!node || node.nodeType !== 1) continue;
          patchMainMenu(node);
          paintDock(node);
          setTimeout(() => { patchMainMenu(node); paintDock(node); }, 60); // 菜单内容异步填充，补一拍
        }
      }
      if (window.__flopsDockHitOverlay?.isConnected && !window.__flopsMenuDockRow?.isConnected) {
        window.__flopsDockHitOverlay.remove();
      }
    }).observe(document.body, { childList: true });
  } catch (e) {}
  return "ok";
})()`;

function wireDevToolsDockBridge(win, view) {
  const wc = view && view.webContents;
  if (!wc || wc.isDestroyed()) return;
  // 注入本体每次加载都要做（重载后是新文档，上一份补丁没了）；下面的监听只挂一次。
  win._devtoolsBridgeAt = nowMs();
  try {
    void wc.executeJavaScript(DEVTOOLS_DOCK_BRIDGE_JS);
  } catch (_e) {}
  // 新文档上补一次「真实形态」，否则那四颗图标的高亮要等到下一次换边才对得上。
  syncDevToolsDockState(win);
  syncDevToolsDeviceState(win);
  if (view._flopsDockBridged) return;
  view._flopsDockBridged = true;
  wc.on("console-message", (...args) => {
    // 这个事件的签名在 Electron 各版本间有两种形态，两种都吃。
    const msg = typeof args[1] === "string" ? args[1] : args[2] || (args[0] && args[0].message) || "";
    const s = String(msg || "");
    const i = s.indexOf(DEVTOOLS_DOCK_MARK);
    if (i < 0) return;
    const rest = s.slice(i + DEVTOOLS_DOCK_MARK.length);
    const sep = rest.indexOf(":");
    if (sep < 0) return;
    onDevToolsDockIntent(win, rest.slice(0, sep), rest.slice(sep + 1));
  });
  // 重载（含上面那次一次性修复）之后要重新注入补丁。
  wc.on("did-finish-load", () => wireDevToolsDockBridge(win, view));
}

function onDevToolsDockIntent(win, kind, value) {
  if (!win || !isWindowDevToolsOpen(win)) return;
  if (kind === "close") {
    closeWindowDevTools(win);
    return;
  }
  // 设备模拟：前端那颗按钮只是个空转开关（见 DEVICE_EMULATION 那段），真值和执行都在我们这边。
  // 放在静默窗之前：它只由**真实点击**触发，不会像 currentDockState 那样在加载时被前端自己写一次。
  if (kind === "device") {
    void setDeviceEmulation(win, !win._deviceEmulation);
    return;
  }
  if (kind !== "host-dock" && nowMs() - (win._devtoolsBridgeAt || 0) < DEVTOOLS_DOCK_SETTLE_MS) return; // 见 DEVTOOLS_DOCK_SETTLE_MS
  const side = String(value || "").trim();
  const dock = side === "undocked" || side === "undock" ? "undock" : side === "left" || side === "bottom" || side === "right" ? side : "";
  if (!dock || dock === normalizeDock(win._devtoolsDock)) return;
  setWindowDevToolsDock(win, dock);
  // **换完必须让前端重载一次。** 它一旦自己进了停靠态，就会在自己的 root 里给"被调试页面"
  // 预留一块（实测 380 宽的视口里面板只剩 250、另一侧空着）—— 那块留白正是用户看到的问题。
  // 重载后它回到 undocked、重新铺满我们分给它的矩形；ws 连接写在 URL 里，重载不断线（实测）。
  // 只有**前端发起**的换边需要这一下（F12 直接开的那次它没进过停靠布局，自然不用重载）。
  const wc = win._devtoolsView && win._devtoolsView.webContents;
  if (wc && !wc.isDestroyed() && wc.getURL().includes("ws=")) {
    syncDevToolsDockState(win); // 先把持久值钉回 undocked，再重载才有意义
    setTimeout(() => {
      try {
        if (!wc.isDestroyed()) wc.reload();
      } catch (_e) {}
    }, 120);
  }
}

/** 我们自己（⋮ 菜单 / F12）改了形态时，把 devtools 前端对齐：**落盘值恒为 undocked**（布局），
 *  **高亮走真实形态**（显示）。两者为什么必须分开走，见下面这段实测记录。
 *
 *  ── 为什么高亮不能靠写 currentDockState 来做（实测，Electron 40 / Chromium 144）──────
 *  · 高亮的数据源是 **DockController 的内存态**（dockSide()），不是 localStorage：
 *    启动后把 currentDockState 直写成 "right"，菜单重开高亮**纹丝不动**，仍是 Undock。
 *  · localStorage 只在**启动时**被读一次用来初始化 DockController，之后没有任何监听
 *    （直写既不改高亮、也不改布局 —— 布局那半边同样实测无变化，root 里没冒出预留区）。
 *  · 那能不能直接改 DockController？ 够得着实例（devtools 前端是 ESM，但
 *    `await import("./ui/legacy/legacy.js")` 能拿到 DockController），可是 dockSide 是**真私有
 *    字段** `#dockSide`：实例上的自有属性只有 listeners / closeButton / currentDockStateSetting /
 *    lastDockStateSetting，改不到。
 *  · 走公开方法 setDockSide("right") 呢？ 高亮确实对了，但**布局当场跟着塌**：body class
 *    从 "undocked" 变成 "right"，root 里的 split widget 在 390 宽的视口里变成 401 —— 前端开始
 *    按"我被停靠了、要给被调试页面留位置"排版，正是用户当初报的那块空白。高亮与布局在
 *    DockController 里是**同一个状态**，从状态机这一侧没有分开的余地。
 *
 *  所以走 DOM：菜单每次打开都是现搭的，四颗按钮是 <devtools-button>，写它的 toggled 属性就重渲染
 *  （实测内部 <button> 的 class 立刻多一个 "toggled"）。我们在菜单挂到 body 的那一刻改高亮，
 *  状态机全程不知情。读不到那四颗（将来 jslog 变了）就什么都不做，退回旧行为。 */
function syncDevToolsDockState(win) {
  const wc = win && win._devtoolsView && win._devtoolsView.webContents;
  if (!wc || wc.isDestroyed()) return;
  const real = normalizeDock(win._devtoolsDock);
  try {
    void wc.executeJavaScript(
      // 落盘恒 undocked：前端若在**加载时**读到停靠态，就会在自己的 root 里给"被调试页面"留白
      // （实测 380 宽视口里面板只占右侧 250）。真正的停靠由我们的原生 view 做。
      `try { window.__flopsDockQuiet = true; localStorage.setItem("currentDockState", ${JSON.stringify(
        JSON.stringify("undocked"),
      )}); } finally { window.__flopsDockQuiet = false; }
       window.__flopsRealDock = ${JSON.stringify(real)};
       if (window.__flopsPaintDock) window.__flopsPaintDock();`,
    );
  } catch (_e) {}
}

/** 把「设备模拟开着没有」推给 devtools 那颗按钮的高亮（它自己那份状态是空转的，不能信）。 */
function syncDevToolsDeviceState(win) {
  const wc = win && win._devtoolsView && win._devtoolsView.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    void wc.executeJavaScript(
      `window.__flopsRealDevice = ${win._deviceEmulation ? "true" : "false"};
       if (window.__flopsPaintDevice) window.__flopsPaintDevice();`,
    );
  } catch (_e) {}
}

function openWindowDevTools(win) {
  if (!win || isWindowDevToolsOpen(win)) return true;
  const wc = win.view && win.view.webContents;
  const mainWin = getMainWindow();
  const auxHosted = isAuxHosted(win.id);
  if (!wc || wc.isDestroyed()) return false;
  // 兜底：将来某版 Electron 若拿掉 setDevToolsWebContents，退回独立窗口（能用 > 好看）。
  if (typeof wc.setDevToolsWebContents !== "function" || (!mainWin && !auxHosted)) {
    try {
      wc.openDevTools({ mode: "detach" });
      win._devtoolsDetached = true;
      return true;
    } catch (_e) {
      return false;
    }
  }
  let view = null;
  try {
    view = new WebContentsView({ webPreferences: {} });
    // **必须拦掉 devtools 前端自己的 window.open**：它启动时会开一个
    // devtools://…/device_mode_emulation_frame.html（设备模拟外框）。我们这个 view 是普通
    // WebContentsView，没有 window-open 策略时 Electron 就按默认行为**给它开一个真窗口**——
    // 800×600、标题 "DevTools"、里面只有个空外框。用户看到的"一片空白的弹窗"就是它
    // （实测：loadURL 返回那一刻 BrowserWindow 数 1→2，新增窗口的 URL 正是那个 frame）。
    // devtools 内部页面一律不许外弹；真正的外部链接（文档、issue）交给系统浏览器。
    try {
      view.webContents.setWindowOpenHandler(({ url }) => {
        const u = String(url || "");
        if (u.startsWith("devtools://")) return { action: "deny" };
        if (/^https?:/i.test(u)) {
          try {
            void shell.openExternal(u);
          } catch (_e2) {}
        }
        return { action: "deny" };
      });
    } catch (_e) {}
    if (auxHosted) {
      const undockWin = ensureUndockWindow(win);
      undockWin.contentView.addChildView(view);
      const b = undockWin.getContentBounds();
      view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
      wc.setDevToolsWebContents(view.webContents);
      wc.openDevTools({ mode: "detach" });
      wireDevToolsDockBridge(win, view);
      win._devtoolsView = view;
      win._devtoolsDock = "undock";
      return true;
    }
    mainWin.contentView.addChildView(view);
    // 先摆到屏外：bounds 由随后的 applyBounds 统一给（单一出口，这里不自作主张）。
    view.setBounds({ x: HIDDEN_ORIGIN.x, y: HIDDEN_ORIGIN.y, width: DEVTOOLS_DEFAULT_WIDTH, height: 480 });
    wc.setDevToolsWebContents(view.webContents);
    // 宿主已被换成我们的 view，这句只是"打开"；mode 在这条路上不起作用，给 detach 是为了
    // 不让 Electron 再去动主窗口的布局。
    wc.openDevTools({ mode: "detach" });
    // 普通进程内桥不会给 URL 加 can_dock，Chromium 因而不画原生宿主控件；注入同顶栏的
    // 应用宿主控件，不改 URL、不重载前端，调试连接保持为标准 Electron 路径。
    wireDevToolsDockBridge(win, view);
    win._devtoolsView = view;
    // 形态与尺寸沿用上次的选择（落盘在 settings，全局一份 —— 见 settings.js 那段注释）。
    const prefs = readDevtoolsPrefs();
    if (!win._devtoolsDock) win._devtoolsDock = prefs.dock;
    if (!win._devtoolsWidth) win._devtoolsWidth = prefs.width;
    if (!win._devtoolsHeight) win._devtoolsHeight = prefs.height;
    // 中缝那条线跟 devtools 顶栏同色 —— 前端搭好顶栏要一小会儿，所以是重试式的读。
    scheduleSeamLineColorSync(win);
    // 新加的子 view 在最上层，会盖住反圆角遮罩、chrome view 与中缝 —— 标脏，让 applyBounds 重新提层。
    cornerMasks.orderDirty = true;
    splitterView.orderDirty = true;
    if (deviceBarView.visible) deviceBarView.orderDirty = true;
    if (chromeView.visible) chromeView.orderDirty = true;
    if (normalizeDock(win._devtoolsDock) === "undock") {
      // 上次就是独立窗口形态：直接搬过去（setWindowDevToolsDock 里那半段逻辑）。
      win._devtoolsDock = "right"; // 先假装内嵌，好让 setWindowDevToolsDock 走"搬出去"的分支
      setWindowDevToolsDock(win, "undock");
      return true;
    }
    applyBounds();
    return true;
  } catch (_e) {
    try {
      if (view && mainWin) mainWin.contentView.removeChildView(view);
    } catch (_e2) {}
    try {
      if (view) view.webContents.close();
    } catch (_e2) {}
    win._devtoolsView = null;
    return false;
  }
}

function closeWindowDevTools(win, { relayout = true } = {}) {
  if (!win) return false;
  // 设备模拟的开关就长在 devtools 顶栏上，devtools 一关就没处点了 —— 顺手收回，别让页面卡在手机版面。
  if (win._deviceEmulation) void setDeviceEmulation(win, false);
  const wc = win.view && win.view.webContents;
  try {
    if (wc && !wc.isDestroyed()) wc.closeDevTools();
  } catch (_e) {}
  win._devtoolsDetached = false;
  const view = win._devtoolsView;
  win._devtoolsView = null;
  // 独立窗口形态：先摘 closed 监听（那是给"用户关窗口"用的，会反过来清 devtools 状态），
  // 再销毁窗口——否则回调会在我们清理的中途再跑一遍。
  const dtWin = win._devtoolsWindow;
  win._devtoolsWindow = null;
  if (dtWin && !dtWin.isDestroyed()) {
    try {
      dtWin.removeAllListeners("closed");
      dtWin.destroy();
    } catch (_e) {}
  }
  if (view) {
    try {
      const mainWin = getMainWindow();
      if (mainWin) mainWin.contentView.removeChildView(view);
    } catch (_e) {}
    try {
      view.webContents.close();
    } catch (_e) {}
  }
  if (relayout) applyBounds(); // 网页收回整块视口
  return true;
}

/** 这块 view 此刻的倍率，以及按它反推出来的**模拟视口**。
 *
 *  关系恒为 view = 视口 × zoom。"适应"时视口就是设备标称尺寸；手动倍率下如果设备装不进这块地方，
 *  view 会被裁到可用大小 —— 这时**视口跟着 view 缩**（= Chrome 的 Responsive），而不是保持标称、
 *  把下半截切掉看不见。设备栏会把实际视口标出来。 */
function deviceViewMetrics(win) {
  const d = deviceOf(win);
  let b = null;
  try {
    b = win.view.getBounds();
  } catch (_e) {}
  // 倍率从 view 反推（frame = round(设备宽 × zoom)，见 deviceLayout），这样与实际几何严格一致。
  const zoom = b && b.width > 0 && d.w > 0 ? b.width / d.w : 1;
  // **视口恒等于用户设定的设备尺寸**，绝不跟着面板缩：一缩页面就按更窄的版面重排，
  // 内容当场变形（用户报的"内容按剩下的区域排版、扁了"就是上一版这么干的）。
  // 装不下由 deviceLayout 夹倍率来解决，不动视口。
  return { zoom, width: d.w, height: d.h, dpr: d.dpr };
}

/** 下完 metrics 之后把 view 的尺寸抖一下（-1px 再回来）。
 *
 *  **不抖 scale 就不生效。** 实测（右下角放 marker，看得见才算真缩放）：
 *    首次下发（此前刚改过 view 尺寸）→ 生效；
 *    clear 之后原样重下、view 尺寸没变      → **不生效，只裁剪**；
 *    页面重载后重下（= 我们导航后补发那条路）→ **不生效**；
 *    重下两次                              → 仍不生效；
 *    重下之后把 view 尺寸抖一下              → 生效。
 *  也就是说 Chromium 是在**尺寸变化**那一刻才把 scale 纳入合成的。用户报的"改百分比没缩小 /
 *  画面戳出去"，除了语义问题，还有一半是这个：开模拟时我们会重载页面，重载后补发的那次就哑了。 */
function nudgeDeviceView(win) {
  let b = null;
  try {
    b = win.view.getBounds();
  } catch (_e) {}
  if (!hasArea(b)) return;
  try {
    pageBounds(win, { ...b, width: Math.max(1, b.width - 1) }, "devtools-refresh");
  } catch (_e) {}
  setTimeout(() => {
    try {
      if (win.view && !win.view.webContents.isDestroyed()) pageBounds(win, b, "devtools-restore");
    } catch (_e) {}
  }, 30);
}

/** applyBounds 每帧都会走到，所以算出来一样就不发。 */
function syncDeviceMetrics(win) {
  if (!win || !win._deviceEmulation) return;
  const m = deviceViewMetrics(win);
  const key = `${m.width}x${m.height}@${m.dpr}z${Math.round(m.zoom * 1000)}`;
  if (win._deviceMetricsKey === key) return;
  win._deviceMetricsKey = key;
  win._deviceAppliedScale = m.zoom;
  void cdp(win, "Emulation.setDeviceMetricsOverride", {
    width: m.width,
    height: m.height,
    deviceScaleFactor: m.dpr,
    mobile: true,
    scale: m.zoom, // ← 缩放就靠它（对照实测见 deviceLayout 上面那段）
  })
    .then(() => nudgeDeviceView(win)) // ← 抖一下 scale 才真的进合成，见 nudgeDeviceView
    .catch(() => {});
  applyZoom(win); // 模拟态下把 zoomFactor 摁回 1，别和 scale 叠乘
}

/** 把三样覆盖重下一遍（导航后用）。 */
function reapplyDeviceEmulation(win) {
  if (!win || !win._deviceEmulation || !ensureDebugger(win)) return;
  const d = deviceOf(win);
  win._deviceMetricsKey = null;
  syncDeviceMetrics(win);
  void cdp(win, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: DEVICE_TOUCH_POINTS }).catch(() => {});
  void cdp(win, "Emulation.setUserAgentOverride", { userAgent: d.ua }).catch(() => {});
}

/** 开/关设备模拟。视口尺寸、触摸、UA 一起换，然后重载 —— UA 嗅探与 touch 检测多半在加载时就定了，
 *  不重载的话页面还是那副桌面样子（Chrome 的设备模式同样会提示"需要重新加载"）。 */
async function setDeviceEmulation(win, on) {
  if (!win || !win.view || win.view.webContents.isDestroyed()) return false;
  const want = !!on;
  if (win._deviceEmulation === want) return true;
  if (!ensureDebugger(win)) return false;
  if (want && !win._uaBeforeEmulation) win._uaBeforeEmulation = win.view.webContents.getUserAgent();
  win._deviceEmulation = want;
  win._deviceMetricsKey = null;
  if (want && !win._deviceZoom) win._deviceZoom = "fit";
  const d = deviceOf(win);
  applyBounds(); // 先把 view 摆成设备画面 / 放回整块，metrics 与 zoom 跟着这块几何走
  try {
    if (want) {
      syncDeviceMetrics(win);
      await cdp(win, "Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: DEVICE_TOUCH_POINTS });
      await cdp(win, "Emulation.setEmitTouchEventsForMouse", { enabled: true, configuration: "mobile" }).catch(() => {});
      await cdp(win, "Emulation.setUserAgentOverride", { userAgent: d.ua });
    } else {
      win._deviceAppliedScale = 1;
      await cdp(win, "Emulation.clearDeviceMetricsOverride");
      await cdp(win, "Emulation.setTouchEmulationEnabled", { enabled: false });
      await cdp(win, "Emulation.setEmitTouchEventsForMouse", { enabled: false, configuration: "desktop" }).catch(() => {});
      // Clear the device-only CDP override, then restore Electron's native metadata as well as UA.
      await cdp(win, "Emulation.setUserAgentOverride", { userAgent: "" });
      win.view.webContents.setUserAgent(win._uaBeforeEmulation || buildChromeUserAgent());
      applyZoom(win); // 回到全局缩放
    }
  } catch (_e) {}
  syncDevToolsDeviceState(win); // devtools 那颗按钮的高亮跟着我们的真值走
  sendDevicePresent();
  try {
    win.view.webContents.reload();
  } catch (_e) {}
  return true;
}

/** 换设备 / 改自定义尺寸 / 旋转。尺寸变化不必重载；**UA 变了才重载**（换机型可能跨平台）。 */
async function setDeviceSpec(win, spec) {
  if (!win || !win._deviceEmulation) return false;
  const cur = deviceOf(win);
  const preset = spec && spec.id ? devicePreset(spec.id) : null;
  const next = preset
    ? { id: preset.id, w: preset.w, h: preset.h, dpr: preset.dpr, ua: preset.ua }
    : {
        id: "custom",
        w: clampSpan2(spec && spec.w, cur.w),
        h: clampSpan2(spec && spec.h, cur.h),
        dpr: Number(spec && spec.dpr) > 0 ? Number(spec.dpr) : cur.dpr,
        ua: cur.ua,
      };
  const uaChanged = next.ua !== cur.ua;
  win._device = next;
  win._deviceMetricsKey = null;
  applyBounds();
  syncDeviceMetrics(win);
  if (uaChanged) {
    try {
      await cdp(win, "Emulation.setUserAgentOverride", { userAgent: next.ua });
      win.view.webContents.reload();
    } catch (_e) {}
  }
  sendDevicePresent();
  return true;
}

/** 换外壳皮肤（全局，落盘）。几何跟着变（边框厚度不同 → 可用区域不同 → 倍率也可能变）。 */
function setDeviceSkin(id) {
  const next = settings.normalizeDeviceSkin(id);
  if (next === deviceSkinId) return true;
  deviceSkinId = next;
  deviceShellView.styleKey = "";
  screenOverlay.styleKey = "";
  hideScreenOverlays(); // 新皮肤要不要贴片由 applyBounds 重新决定
  try {
    settings.writeWindowCloseSetting({ cobrowserDeviceSkin: next });
  } catch (_e) {}
  applyBounds();
  for (const win of windows.values()) if (win && win._deviceEmulation) syncDeviceMetrics(win);
  sendDevicePresent();
  return true;
}

/** 显示缩放。"fit" = 整台设备装进可用区域；手动档装不下时会被夹小（见 deviceLayout）。 */
function setDeviceZoom(win, zoom) {
  if (!win || !win._deviceEmulation) return false;
  win._deviceZoom = zoom === "fit" ? "fit" : Math.max(0.25, Math.min(3, Number(zoom) || 1));
  win._deviceMetricsKey = null;
  applyBounds();
  syncDeviceMetrics(win);
  sendDevicePresent();
  return true;
}

/** F12 与右键菜单共用的落点。开关状态用我们自己的记录（见上面那段注释）。
 *
 *  **与我们自己的 CDP 会话可以并存**（实测，Electron 38 / Chromium 140）：dialog 接管与截图走
 *  `webContents.debugger.attach()`，devtools 走它自己的通道，两者互不驱逐——
 *    · devtools 已开 → `debugger.attach("1.3")` 成功、`Page.enable` 成功；
 *    · 先 attach 再开 devtools → `debugger.isAttached()` 仍为 true，且没有收到 detach 事件。
 *  所以不需要在开 devtools 前后做任何拆装。真万一将来某版 Chromium 改成互斥，两边也都已经是
 *  防御式的：ensureDebugger 的 try/catch 会返回 false，debugger 的 "detach" 事件会把
 *  debuggerAttached 置回 false 并放行挂起的对话框——降级而已，不会崩。 */
function toggleWindowDevTools(win) {
  if (!win) return false;
  return isWindowDevToolsOpen(win) ? closeWindowDevTools(win) : openWindowDevTools(win);
}

/** 外壳（React UI）那一侧的 F12。**只在屏幕上确实有内嵌网页时才拦这个键**。
 *
 *  为什么外壳也要挂一份：网页 view 的 before-input-event 只在焦点在网页里时才触发，而"刚打开
 *  浏览器分栏、还没点进页面"时焦点还在 React UI 上，那一下 F12 没人接。这一份补的就是那个缺口。
 *
 *  屏幕上没有内嵌网页时**不拦**（不 preventDefault、什么都不做）：F12 在外壳里保持原样，
 *  我们不擅自把它变成"开应用自己的 devtools"——那是另一件事，该由应用层显式决定。
 *
 *  用 before-input-event 而不是 globalShortcut：后者是全局抢占，应用没聚焦时也吃掉 F12，
 *  对一个这么常用的键太霸道。范式与 floatBall.js 里那两处转发一致。 */
const shellDevToolsHooked = new WeakSet();
const mainLifecycleHooked = new WeakSet();
const mainNavigationState = { active: false, wc: null, departingFrame: null };

function clearMainNavigationState(wc) {
  if (!wc || mainNavigationState.wc === wc) {
    mainNavigationState.active = false;
    mainNavigationState.wc = null;
    mainNavigationState.departingFrame = null;
  }
}

/**
 * 主窗口顶层文档重载/导航/渲染进程失效时，只收起主窗口上的原生展示态（不销毁/不重载网页，
 * 不动登录态、音频、跨机投屏与后台 agent 租约 —— applyBounds 会按需把远端/agent 窗口迁到 castHost）。
 */
function resetMainWindowPresentation(reason, { expectedWc = null } = {}) {
  const mainWin = getMainWindow();
  const currentWc = mainWin && !mainWin.isDestroyed() ? mainWin.webContents : null;
  if (expectedWc && currentWc && currentWc !== expectedWc) return;
  let hadPresentation = false;
  for (const [, conv] of convs) {
    if (conv.visible || conv.visibleOwners?.size || conv.paneVisible || conv.uiRefs || conv.waitCardYieldWindowId) {
      hadPresentation = true;
    }
    if (conv.visibleOwners) conv.visibleOwners.clear();
    conv.visible = false;
    conv.paneVisible = false;
    conv.uiRefs = 0;
    conv.waitCardYieldWindowId = null;
  }
  if (passwordTabSurface.active || passwordTabSurface.visible) hadPresentation = true;
  passwordTabSurface.gkey = null;
  passwordTabSurface.active = false;
  passwordTabSurface.visible = false;
  passwordTabSurface.bounds = null;
  passwordTabSurface.corners = null;
  passwordTabSurface.targetWindowId = null;
  if (chromeView.visible) hadPresentation = true;
  try { hideChromeView(reason); } catch (_e) {}
  try { embeddedPrivateBrowser?.resetHostPresentation?.(mainWin); } catch (_e) {}
  if (hadPresentation) logView("main-presentation-reset", { reason });
  applyBounds();
}

function ensureMainWindowLifecycleHooks() {
  const mainWin = getMainWindow();
  const wc = mainWin && mainWin.webContents;
  if (!wc || wc.isDestroyed() || mainLifecycleHooked.has(wc)) return;
  mainLifecycleHooked.add(wc);
  try {
    wc.on("did-start-navigation", (details) => {
      const d = details && typeof details === "object" ? details : {};
      if (d.isMainFrame === false || d.isSameDocument) return;
      mainNavigationState.active = true;
      mainNavigationState.wc = wc;
      try { mainNavigationState.departingFrame = wc.mainFrame || null; } catch (_e) { mainNavigationState.departingFrame = null; }
      resetMainWindowPresentation("main-did-start-navigation", { expectedWc: wc });
    });
    wc.on("did-navigate", () => {
      clearMainNavigationState(wc);
      // 再次幂等复位：兜住 did-start-navigation 到提交之间旧文档可能已发出的末班展示态，确保新文档从零起步。
      resetMainWindowPresentation("main-did-navigate", { expectedWc: wc });
    });
    wc.on("did-fail-load", (_e, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame !== false) clearMainNavigationState(wc);
    });
    wc.on("did-stop-loading", () => {
      try {
        if (!wc.isDestroyed() && !wc.isLoadingMainFrame()) clearMainNavigationState(wc);
      } catch (_e) {
        clearMainNavigationState(wc);
      }
    });
    wc.on("render-process-gone", () => {
      clearMainNavigationState(wc);
      resetMainWindowPresentation("main-renderer-gone", { expectedWc: wc });
    });
    wc.on("destroyed", () => {
      clearMainNavigationState(wc);
      resetMainWindowPresentation("main-destroyed", { expectedWc: wc });
    });
  } catch (_e) {}
}

function isStaleMainPresentationIpc(event, command, args) {
  const mainWc = getMainWindow()?.webContents;
  if (!event || !mainWc || event.sender !== mainWc) return false;
  const a = args && typeof args === "object" ? args : {};
  const isShowingPresentation =
    (command === "view.setVisible" && Boolean(a.visible)) ||
    (command === "view.setPanePresence" && Boolean(a.visible)) ||
    command === "view.setBounds" ||
    command === "conversation.attachUI";
  if (!isShowingPresentation) return false;
  try {
    if (event.senderFrame && event.senderFrame !== mainWc.mainFrame) return true;
  } catch (_e) {
    return true;
  }
  return Boolean(
    mainNavigationState.active &&
    mainNavigationState.wc === mainWc &&
    (!mainNavigationState.departingFrame || event.senderFrame === mainNavigationState.departingFrame),
  );
}

function ensureShellDevToolsShortcut() {
  const mainWin = getMainWindow();
  const wc = mainWin && mainWin.webContents;
  if (!wc || wc.isDestroyed() || shellDevToolsHooked.has(wc)) return;
  shellDevToolsHooked.add(wc);
  try {
    wc.on("before-input-event", (event, input) => {
      if (!isDevToolsChord(input)) return;
      const win = presentedWindow();
      if (!win) return;
      event.preventDefault();
      toggleWindowDevTools(win);
    });
  } catch (_e) {}
}

/** 外壳那一侧的 ⌘R / ⇧⌘R（Ctrl+R / Ctrl+Shift+R / F5）：**焦点在网页 view 上**时刷那一页。
 *
 *  网页有焦点时不拦的话，这两下落到应用菜单的 reload / forceReload role 上——那两个 role 作用在
 *  "焦点所在的 BrowserWindow"——即使 WebContentsView 拿着焦点，BrowserWindow 仍是外壳，整个
 *  Flops 界面被刷掉而网页纹丝不动，所以要 preventDefault 连菜单加速键一起挡。
 *
 *  但外壳钩子只在**外壳 webContents 持有焦点**时触发——那正是焦点在聊天输入框等 React UI 上的
 *  时刻，此刻 ⌘R / ⇧⌘R 的意思是刷外壳 / 刷软件（应用菜单 role 的原有行为），绝不能被屏幕上恰好
 *  摆着的网页抢走（实测回归：cobrowser 开着时 ⌘R 永远刷网页，对话与软件都刷不了）。因此这里加
 *  焦点守卫：网页 view 真正持有焦点才拦，其余一律放行。范式同 ensureShellDevToolsShortcut。 */
const shellReloadHooked = new WeakSet();
function ensureShellReloadShortcut() {
  const mainWin = getMainWindow();
  const wc = mainWin && mainWin.webContents;
  if (!wc || wc.isDestroyed() || shellReloadHooked.has(wc)) return;
  shellReloadHooked.add(wc);
  try {
    wc.on("before-input-event", (event, input) => {
      const chord = reloadChordOf(input);
      if (!chord) return;
      const win = presentedWindow();
      if (!win) return;
      const pageWc = win.view && win.view.webContents;
      if (!pageWc || pageWc.isDestroyed() || !pageWc.isFocused()) return;
      event.preventDefault();
      reloadPage(win, chord.hard);
    });
  } catch (_e) {}
}

function presentingConvForWindow(wid) {
  if (isAuxHosted(wid)) return null;
  if (embeddedPrivateBrowser?.blocksOrdinary()) return null;
  for (const [, conv] of convs) {
    if (conv.visible && conv.activeWindowId === wid && !conv._closingIds?.has(wid) && hasArea(conv.bounds)) return conv;
  }
  return null;
}

function releasePresentedPlayback(win) {
  if (!presentingConvForWindow(win.id) && !getAuxPresentation(win.id)?.presented && !win._frameStream) return;
  try {
    for (const frame of win.view.webContents.mainFrame.framesInSubtree) {
      void frame.executeJavaScript(RELEASE_PLAYBACK_JS).catch(() => {});
    }
  } catch (_e) {}
}

/** 与 presentingConvForWindow 同判据，但返回**对话 key**（供把选区引用路由回正在看它的那个对话的 composer）。 */
function presentingConvKeyForWindow(wid) {
  if (isAuxHosted(wid)) return null;
  if (embeddedPrivateBrowser?.blocksOrdinary()) return null;
  for (const [cid, conv] of convs) {
    if (conv.visible && conv.activeWindowId === wid && hasArea(conv.bounds)) return cid;
  }
  return null;
}

/**
 * Returns the conversation key that is actively presenting `wid` to the user —
 * either in `mainWindow` OR actively presented in a visible auxiliary workspace window
 * (including while the aux window temporarily yields native view bounds for a confirmation card/dialog).
 * Keeps `presentingConvKeyForWindow` strictly main-window-only for main layout logic.
 */
function activePresentedConvKeyForWindow(wid) {
  const mainCid = presentingConvKeyForWindow(wid);
  if (mainCid) return mainCid;
  const auxPres = getAuxPresentation(wid);
  if (auxPres && auxPres.presented) {
    const win = getWindow(wid);
    if (win) return groupKeyOf(auxPres.ownerConversationId || win.ownerConversationId);
  }
  return null;
}

/** 「引用选中文字给 AI」：就地算选区多重锚点 → 连同观测属性推给渲染层，由对应对话的 CobrowserPane
 *  拼成 browser_tab_selection ref 落进 composer。内容级引用**必须带摘录**（exact），选区易失。 */
async function quoteSelectionToComposer(win, params) {
  const wc = win && win.view && win.view.webContents;
  if (!wc) return;
  const exactSel = String((params && params.selectionText) || "");
  let anchors = null;
  try {
    anchors = await wc.executeJavaScriptInIsolatedWorld(COBROWSER_ISOLATED_WORLD, [{ code: SELECTION_ANCHOR_JS(exactSel, Number(params && params.x) || 0, Number(params && params.y) || 0) }]);
  } catch (_e) {}
  const exact = String((anchors && anchors.exact) || exactSel || "");
  if (!exact.trim()) return;
  const cid = presentingConvKeyForWindow(win.id) || groupKeyOf(win.ownerConversationId);
  const payload = {
    conversationId: cid,
    window_id: win.id,
    executor_id: selfExecutorId || "",
    url: String((anchors && anchors.url) || win.url || ""),
    title: String((anchors && anchors.title) || win.title || ""),
    captured_at: Math.floor(nowMs() / 1000),
    exact,
    anchors: anchors || null,
  };
  try {
    const mw = getMainWindow();
    if (mw && mw.webContents && !mw.webContents.isDestroyed()) {
      mw.webContents.send("browser:selection-quote", payload);
    }
  } catch (_e) {}
}

// ── 显隐 / 锚点 ──────────────────────────────────────────────────────────────
/**
 * 每个窗口按“呈现它的那个对话列”的 bounds/visible 定位；无对话呈现 → 移出屏幕且不可见，
 * **但保持原有宽高**（既保住页面 layout 供 agent 离屏操作，又不会因隐藏而重排页面）。
 * 显隐/锚点是 per-conversation 的，一个对话列隐藏自己绝不波及别的对话列（黑屏根因修复）。
 */
// ── 底部反圆角遮罩（E1）────────────────────────────────────────────────────
/** 为什么要这两个小 view，而不是给浏览器视图设圆角。
 *
 *  诉求是「网页铺满、**顶部两角直角**（无缝衔接上方 header）、**底部两角大圆角**（随外壳卡片
 *  弯过去）」。这是逐角非对称形状，而 View.setBorderRadius **只吃一个数字** —— 逐角的对象 /
 *  数组 / 字符串形式实测全被原生绑定拒（TypeError: conversion failure）；查了最新版官方文档
 *  （Electron 43，本项目 40.10.6）依然是单个数字，明写 no per-corner。升级也解决不了。
 *
 *  而统一圆角削不平顶部：要把圆角顶部「变直」只能裁掉或盖住顶部那 R 像素，两条都等于**永久
 *  隐藏网页最上面 R 像素**（站点导航栏被切一截）；而底部要不戳出外壳的 27px 圆角，R 又必须
 *  ≥27。所以统一圆角 = 顶部两个 27px 的缺口，或者牺牲网页顶部 27px。都不能接受。
 *
 *  于是反过来做：**浏览器视图半径 0、完全铺满**（顶部天然就是直角），在左下 / 右下各叠一个
 *  很小的透明 WebContentsView，画「方块挖掉四分之一圆」的反圆角、填面板背景色，把下摆**遮**
 *  成圆的。一个网页像素都不丢。
 *
 *  为什么遮罩必须是 WebContentsView 而不是廉价的普通 View：反圆角是**凹**形，而普通 View 只
 *  能是纯色 + 统一圆角的圆角矩形（凸形），拼不出凹角。凹形需要真正的渲染面。
 *
 *  已知代价（都是原生 view 的固有行为）：
 *   - **两个角落会吃掉点击** —— 看不见网页但点上去仍打到遮罩上，不会穿透到底下的 DOM。
 *     Electron 文档对 setBorderRadius 也写了同样的话。角落里一般没有可点的东西。
 *   - 每个 WebContentsView 是一个独立渲染进程，两个角落 = 两个进程。
 *
 *  全局只有一对：主窗口同一时刻至多一个浏览器视图上屏（visibleGroupKey 是单例），
 *  所以遮罩跟着「当前上屏的那个矩形」走，不必按窗口/对话各建一对。
 */
const cornerMasks = {
  bl: null,
  br: null,
  /** 已加载的形状签名（corner|radius|color），变了才重新 loadURL —— 每帧重载会闪。 */
  loaded: { bl: "", br: "" },
  visible: false,
  /** 新建浏览器视图会插到遮罩上面，需要把遮罩重新提到最顶。 */
  orderDirty: true,
};

/** 颜色来自渲染层，要进 CSS —— 必须白名单校验，不能直接拼进 data URL。 */
function safeCssColor(v) {
  const s = String(v || "").trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*(,\s*[\d.]+\s*)?\)$/.test(s)) return s;
  return "#ffffff";
}

/** 投影串同样要进 CSS，同样只做白名单校验。getComputedStyle 序列化出来的值只会含
 *  数字/颜色函数/逗号这些字符，出现别的一律当作不可信，退回「不画投影」。 */
function safeCssShadow(v) {
  const s = String(v || "").trim();
  if (!s || s === "none") return "";
  if (s.length > 600) return "";
  return /^[0-9a-zA-Z\s.,%()#/_-]+$/.test(s) ? s : "";
}

/** 遮罩页：**把外壳的那个角原样重建一遍**，而不是「画一块底色」。
 *
 *  上一版在这里刷面板白，方向根本就是错的：视口是**齐平**贴着外壳边的，网页那个方角是捅到
 *  外壳**外面**去了；「视口方角内、圆弧外」那块楔形根本不属于面板，那里本该是**聊天区底色 +
 *  外壳的三层投影**。刷面板白的结果就是一块白方角戳在圆角之外、压住阴影。
 *
 *  正确做法：放一个 div 复刻外壳那个角 —— 同样的圆角半径、同样的 box-shadow，另外三边远远伸出
 *  遮罩之外，于是在遮罩这个小窗口里唯一可见的边界就是那条圆弧。两条 CSS 性质让它成立：
 *   1. **外投影天生只画在 border box 之外** → 圆弧内部保持透明，网页照常透出来（不必再做挖洞）；
 *   2. 在真实投影**之后**追加一层 `0 0 0 <大> <聊天区底色>`，把外壳之外填成正确底色，
 *      且这一层同样沿 border-radius 走。box-shadow 先列的画在上面，所以真投影压在底色之上。
 *
 *  **投影被遮罩边界裁掉不会出现断裂**：越过边界之后，DOM 画的真投影就接上了 —— 同一条弧线、
 *  同一组投影参数。反过来，把遮罩放大到能容下整片投影才是错的：那样我们的投影会和 DOM 的真
 *  投影在外壳外面重叠画两遍。 */
function cornerMaskUrl(corner, radius, chatBg, shadow) {
  const isLeft = corner === "bl";
  const r = Math.max(1, Math.round(radius));
  // 伸出量只要远大于遮罩尺寸即可：遮罩是 r×r（约 27px），400 绰绰有余。
  const OUT = 400;
  const side = isLeft ? `left:0;right:-${OUT}px;` : `right:0;left:-${OUT}px;`;
  const radiusProp = isLeft ? "border-bottom-left-radius" : "border-bottom-right-radius";
  const layers = [shadow, `0 0 0 ${OUT}px ${chatBg}`].filter(Boolean).join(",");
  const html =
    '<!doctype html><meta charset="utf-8"><style>' +
    "html,body{margin:0;padding:0;height:100%;background:transparent;overflow:hidden}" +
    "#s{position:absolute;top:-" +
    OUT +
    "px;bottom:0;" +
    side +
    radiusProp +
    ":" +
    r +
    "px;background:transparent;box-shadow:" +
    layers +
    "}" +
    "</style><div id=s></div>";
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function makeCornerMask() {
  const v = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  try {
    // 透明背景：view 与页面两侧都要透，缺一边都会糊成一块实色。
    v.setBackgroundColor("#00000000");
  } catch (_e) {}
  return v;
}

function raiseCornerMasks() {
  const mainWin = getMainWindow();
  if (!mainWin || !cornerMasks.bl || !cornerMasks.br) return;
  try {
    // 重复 addChildView = 提到最顶（Electron 文档明确语义），无需 removeChildView。
    mainWin.contentView.addChildView(cornerMasks.bl);
    mainWin.contentView.addChildView(cornerMasks.br);
    cornerMasks.orderDirty = false;
  } catch (_e) {}
}

function hideCornerMasks() {
  if (!cornerMasks.visible) return;
  cornerMasks.visible = false;
  for (const k of ["bl", "br"]) {
    try {
      if (cornerMasks[k]) cornerMasks[k].setVisible(false);
    } catch (_e) {}
  }
}

/** 把遮罩贴到当前上屏的视口矩形的两个下角；target 为 null 表示没有需要遮的视口。 */
function applyCornerMasks(target) {
  if (!target) {
    hideCornerMasks();
    return;
  }
  const mainWin = getMainWindow();
  if (!mainWin) return;
  const { rect, corners } = target;
  // color 是**聊天区**底色（外壳背后那层），不是面板背景 —— 见 cornerMaskUrl 的注释。
  const color = safeCssColor(corners.color);
  const shadow = safeCssShadow(corners.shadow);
  // 半径不能超过视口的一半，否则两个遮罩会重叠、形状也不再是「角」。
  const cap = Math.floor(Math.min(rect.width, rect.height) / 2);
  const radii = { bl: Math.min(Math.max(0, Math.round(corners.bl) || 0), cap), br: Math.min(Math.max(0, Math.round(corners.br) || 0), cap) };

  if (!cornerMasks.bl) {
    cornerMasks.bl = makeCornerMask();
    cornerMasks.br = makeCornerMask();
    cornerMasks.orderDirty = true;
  }

  for (const k of ["bl", "br"]) {
    const view = cornerMasks[k];
    const r = radii[k];
    if (!view) continue;
    if (r <= 0) {
      try {
        view.setVisible(false);
      } catch (_e) {}
      continue;
    }
    const sig = `${k}|${r}|${color}|${shadow}`;
    if (cornerMasks.loaded[k] !== sig) {
      cornerMasks.loaded[k] = sig;
      // 半径 / 底色 / 投影任一变了才重载（明暗切换会全变；拖拽改宽度都不变，所以不会白闪）
      try {
        void view.webContents.loadURL(cornerMaskUrl(k, r, color, shadow));
      } catch (_e) {}
    }
    try {
      view.setBounds({
        x: k === "bl" ? rect.x : rect.x + rect.width - r,
        y: rect.y + rect.height - r,
        width: r,
        height: r,
      });
      view.setVisible(true);
    } catch (_e) {}
  }
  cornerMasks.visible = true;
  if (cornerMasks.orderDirty) raiseCornerMasks();
}

function destroyCornerMasks() {
  for (const k of ["bl", "br"]) {
    const v = cornerMasks[k];
    cornerMasks[k] = null;
    cornerMasks.loaded[k] = "";
    if (!v) continue;
    try {
      const mainWin = getMainWindow();
      if (mainWin) mainWin.contentView.removeChildView(v);
    } catch (_e) {}
    try {
      v.webContents.close();
    } catch (_e) {}
  }
  cornerMasks.visible = false;
  cornerMasks.orderDirty = true;
}

// ── chrome view（浏览器自有 UI 的独立叠加视图）─────────────────────────────────
/** 一个独立的 WebContentsView，专门承载浏览器**自己**的 UI（⋮ 缩放菜单、设置弹窗）。
 *
 *  它是网页 view 的**兄弟**（同为 contentView 的子 view），不是网页 view 的子级，于是：
 *   - 能盖到网页 view 之外（菜单可上移、部分探出视口顶）——页面内注入版被 view bounds 物理
 *     裁剪，出不了视口，这是它做不到的那一点；
 *   - 网页 view 保持实时合成、**不冻结**（区别于外壳 DOM 浮层的「抓定格图 + 藏原生 view」）；
 *   - 独立 zoomFactor 恒 1.0（从不 setZoomFactor，不跟网页缩放）；
 *   - 页面**零感知**：不同进程、零注入，PDF / 错误页 / about:blank 同样可用。
 *
 *  骨架照抄 cornerMasks（见上）：**全局一个、懒建、复用、不销毁**（主窗口同一时刻至多一个视口
 *  上屏，visibleGroupKey 单例，跟着「当前上屏矩形」走即可），透明背景 #00000000，
 *  backgroundThrottling:false，重复 addChildView 提层 + orderDirty 标记。
 *
 *  **透明 view 仍吃点击**（cornerMasks 注释已述）：bounds 覆盖多大就吃多大范围的点击，与透明无关。
 *  所以 menu 模式的矩形必须**紧凑**（右上角一小块，探出视口顶的部分开着时会吃掉那一条的点击，
 *  瞬态可接受）；settings 模式矩形 = 整块视口，吃掉页面点击正是 modal 该有的语义。
 *
 *  内容加载沿用浮球窗口的成例（floatBall.js）：dev 走 http://localhost:4000/#/<hash>，
 *  prod 走 loadFile(dist/index.html,{hash})，preload 用主窗口那一份 bridge/preload.js —— 于是
 *  chrome root 直接拿到 window.flopsCore（缩放/设置数据复用现有 API），无需另造桥。 */
const CHROME_ROUTE_HASH = "cobrowser-chrome";
const CHROME_MENU_W = 240;
const CHROME_MENU_BASE_H = 414; // 缩放 + DevTools 停靠/尺寸提示 + 4 段分隔 + 10 项菜单
// 代理下拉是固定三项（直连 / 走代理 / 自动切换）+ 分隔线 + 「设置…」：
// 3×30 + 9 + 30 + 上下 padding —— 这条 view 是透明的，覆盖多大就吃多大点击，不能给多。
const CHROME_PROXY_H = 3 * 30 + 9 + 30 + 12;
const CHROME_BOOKMARK_W = 380;
const CHROME_BOOKMARK_H = 284;
const CHROME_BOOKMARKS_W = 420;
const CHROME_BOOKMARKS_H = 480;
const CHROME_MENU_MARGIN = 8; // 菜单距视口右缘
/** 菜单四周多放出来的一圈，专门给 box-shadow 用。
 *  **WebContentsView 会把内容裁在自己的 bounds 里**，view 恰好只包住菜单本体时，那圈阴影
 *  画在盒子外面、正好落在裁剪线外 —— 用户看到的"阴影被截断"就是它（右、下两侧尤其明显，
 *  因为菜单贴着视口右缘，左侧阴影还剩一点在 view 内）。放出这一圈，阴影才有地方画。 */
const CHROME_SHADOW_PAD = 28;
// ── 手机外壳：设备模拟时垫在网页 view **底下**的那圈边框 ─────────────────────
//
// 为什么垫在底下、而不是像中缝那样盖在上面：盖上去的话中间那块虽然能画成透明，但**鼠标事件照样
// 被它吃掉**（WebContentsView 没有 setIgnoreMouseEvents），网页就点不动了。垫在底下则完全不碰输入——
// 中间被网页 view 严丝合缝盖住，露出来的只有四周那一圈。代价是每次让它上屏都要把网页 view 提一次层。
const deviceShellView = {
  view: null,
  visible: false,
  ready: false,
  /** 已下发给页面的几何指纹（边框尺寸变了才重发 CSS 变量）。 */
  styleKey: "",
  /** 当前被提到外壳之上的那个网页 view 属于哪个窗口。换标签页时要重提。 */
  overWid: null,
  /** 已经把这条 view 挂进了哪个主窗口的视图树（null = 还没挂）。 */
  host: null,
};

function ensureDeviceShellView() {
  if (deviceShellView.view) return deviceShellView.view;
  const v = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  try {
    v.setBackgroundColor("#00000000"); // 投影留白那一圈要透出面板底色
  } catch (_e) {}
  deviceShellView.view = v;
  deviceShellView.styleKey = "";
  try { deps?.registerMotionWebContents?.(v.webContents); } catch (_e) {}
  v.webContents.on("did-finish-load", () => {
    deviceShellView.ready = true;
    deviceShellView.styleKey = ""; // 几何重新下发一次（下一轮 applyBounds 会补）
    applyBounds();
  });
  try {
    void v.webContents.loadFile(path.join(chromeAppRoot(), "bridge", "cobrowser-device-shell.html"));
  } catch (_e) {}
  return v;
}

/** 把「机身在这块 view 里的位置」+ 边框厚度 + 皮肤下发过去。算出来没变就不发。 */
function sendDeviceShellStyle(area, shell) {
  const v = deviceShellView.view;
  if (!v || !deviceShellView.ready || !area || !shell) return;
  const sh = deviceSkin();
  const x = shell.x - area.x;
  const y = shell.y - area.y;
  const slim = sh.bezelTop > 0 && Math.min(sh.bezelTop, sh.bezelBottom) < DEVICE_SHELL_SLIM;
  const cls = `skin-${sh.id === "squarescreen" ? "square" : sh.id}${slim ? " slim" : ""}`;
  const key = `${cls}|${x},${y},${shell.width},${shell.height}|${sh.pad}|${sh.bezelX}|${sh.bezelTop}|${sh.bezelBottom}|${sh.radius}|${sh.screenRadius}`;
  if (deviceShellView.styleKey === key) return;
  deviceShellView.styleKey = key;
  try {
    void v.webContents.executeJavaScript(
      `(() => { const r = document.documentElement.style;
        r.setProperty("--x", "${x}px");
        r.setProperty("--y", "${y}px");
        r.setProperty("--w", "${shell.width}px");
        r.setProperty("--h", "${shell.height}px");
        r.setProperty("--pad", "${sh.pad}px");
        r.setProperty("--bezel-x", "${sh.bezelX}px");
        r.setProperty("--bezel-top", "${sh.bezelTop}px");
        r.setProperty("--bezel-bottom", "${sh.bezelBottom}px");
        r.setProperty("--radius", "${sh.radius}px");
        r.setProperty("--screen-radius", "${sh.screenRadius}px");
        document.body.className = ${JSON.stringify(cls)};
        return "ok"; })()`,
    );
  } catch (_e) {}
}

/** area=null 表示这一轮不显示（没在模拟 / 下屏）。
 *  view 铺的是**设备栏以下的整块可用区域**（底衬要铺满，手机四周才不是白花花一片），
 *  机身画在里面的 shell 矩形上。win = 正在被模拟的那个窗口（它的网页 view 要压在外壳之上）。 */
function applyDeviceShellBounds(area, shell, win) {
  if (!area || !shell) {
    if (deviceShellView.view && deviceShellView.visible) {
      deviceShellView.visible = false;
      deviceShellView.overWid = null;
      try {
        deviceShellView.view.setVisible(false);
      } catch (_e) {}
    }
    return;
  }
  const v = ensureDeviceShellView();
  const mainWin = getMainWindow();
  // 需要重新挂/提层的三种情形：还没挂进视图树（**第一版就漏了这一步，view 建了却从没 addChildView，
  // 于是根本不上屏 —— 用户看到的"没有边框"就是它**）；主窗口换了（关掉再从 dock 拉起来）；
  // 换了标签页（新那个网页 view 若是外壳之前建的，层序上就在外壳底下，会被整块机身盖住）。
  const needAttach = mainWin && deviceShellView.host !== mainWin;
  const needRaise = needAttach || !deviceShellView.visible || deviceShellView.overWid !== (win && win.id);
  if (needAttach) {
    try {
      mainWin.contentView.addChildView(v);
      deviceShellView.host = mainWin;
    } catch (_e) {}
  }
  try {
    v.setBounds(roundRect(area));
    v.setVisible(true);
    deviceShellView.visible = true;
  } catch (_e) {}
  sendDeviceShellStyle(area, shell);
  // 外壳必须在网页 view **之下**（addChildView = 提到最顶），随后本轮 applyBounds 末尾会把
  // 遮罩/中缝/设备栏/chrome 依次再提回去。
  if (needRaise && win && win.view) {
    try {
      if (mainWin) {
        mainWin.contentView.addChildView(win.view);
        logView("attach-reorder", { wid: win.id, host: mainWin.id, reason: "device-shell" });
      }
    } catch (_e) {}
    deviceShellView.overWid = win.id;
    screenOverlay.orderDirty = true; // 网页 view 提层了，贴片要重新压回它上面
    cornerMasks.orderDirty = true;
    splitterView.orderDirty = true;
    deviceBarView.orderDirty = true;
    if (chromeView.visible) chromeView.orderDirty = true;
  }
}

// ── 屏幕之上的小贴片：四个圆角楔子 + 灵动岛（iPhone skin 专用）────────────────
//
// 网页 view 是矩形、切不出圆角屏，所以在四个角各压一块"外边框内透明"的贴片假装圆角；灵动岛同理，
// 它必须压在网页内容之上。**只在真正要着色的那几小块放 view**：整块盖住屏幕的话，透明区域的鼠标
// 事件也会被吃掉（WebContentsView 没有 setIgnoreMouseEvents），网页就点不动了。
const SCREEN_OVERLAY_PARTS = ["tl", "tr", "bl", "br", "island"];
const screenOverlay = {
  views: {}, // part -> WebContentsView
  ready: {}, // part -> bool
  visible: false,
  orderDirty: true,
  host: null,
  styleKey: "",
};

function ensureScreenOverlayPart(part) {
  if (screenOverlay.views[part]) return screenOverlay.views[part];
  const v = new WebContentsView({
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  });
  try {
    v.setBackgroundColor("#00000000"); // 圆弧之内要透出网页
  } catch (_e) {}
  screenOverlay.views[part] = v;
  screenOverlay.ready[part] = false;
  try { deps?.registerMotionWebContents?.(v.webContents); } catch (_e) {}
  v.webContents.on("did-finish-load", () => {
    screenOverlay.ready[part] = true;
    screenOverlay.styleKey = ""; // 重新下发一次
    applyBounds();
  });
  try {
    void v.webContents.loadFile(path.join(chromeAppRoot(), "bridge", "cobrowser-device-overlay.html"));
  } catch (_e) {}
  return v;
}

function sendScreenOverlayStyle(radius) {
  const key = `${radius}`;
  if (screenOverlay.styleKey === key) return;
  let allReady = true;
  for (const part of SCREEN_OVERLAY_PARTS) if (!screenOverlay.ready[part]) allReady = false;
  if (!allReady) return;
  screenOverlay.styleKey = key;
  for (const part of SCREEN_OVERLAY_PARTS) {
    const v = screenOverlay.views[part];
    if (!v) continue;
    try {
      void v.webContents.executeJavaScript(
        `(() => { document.documentElement.style.setProperty("--r", "${radius}px");
          document.body.className = ${JSON.stringify(part)}; return "ok"; })()`,
      );
    } catch (_e) {}
  }
}

/** 按当前 skin 与屏幕矩形算出各贴片的位置；不需要贴片时返回 null。 */
function screenOverlayPlan(frame) {
  const sk = deviceSkin();
  if (!hasArea(frame)) return null;
  const r = Math.max(0, Math.min(sk.screenRadius, Math.floor(Math.min(frame.width, frame.height) / 2)));
  const wantIsland = !!sk.island && frame.width > DEVICE_ISLAND.w + 24 && frame.height > DEVICE_ISLAND.h * 3;
  if (!r && !wantIsland) return null;
  const rects = {};
  if (r > 0) {
    rects.tl = { x: frame.x, y: frame.y, width: r, height: r };
    rects.tr = { x: frame.x + frame.width - r, y: frame.y, width: r, height: r };
    rects.bl = { x: frame.x, y: frame.y + frame.height - r, width: r, height: r };
    rects.br = { x: frame.x + frame.width - r, y: frame.y + frame.height - r, width: r, height: r };
  }
  if (wantIsland) {
    rects.island = {
      x: frame.x + Math.round((frame.width - DEVICE_ISLAND.w) / 2),
      y: frame.y + DEVICE_ISLAND.top,
      width: DEVICE_ISLAND.w,
      height: DEVICE_ISLAND.h,
    };
  }
  return { rects, radius: r };
}

function hideScreenOverlays() {
  if (!screenOverlay.visible) return;
  screenOverlay.visible = false;
  for (const part of SCREEN_OVERLAY_PARTS) {
    const v = screenOverlay.views[part];
    if (!v) continue;
    try {
      v.setVisible(false);
    } catch (_e) {}
  }
}

function applyScreenOverlays(plan) {
  if (!plan) {
    hideScreenOverlays();
    return;
  }
  const mainWin = getMainWindow();
  const needAttach = mainWin && screenOverlay.host !== mainWin;
  for (const part of SCREEN_OVERLAY_PARTS) {
    const rect = plan.rects[part];
    if (!rect) {
      const v = screenOverlay.views[part];
      if (v) {
        try {
          v.setVisible(false);
        } catch (_e) {}
      }
      continue;
    }
    const v = ensureScreenOverlayPart(part);
    if (needAttach || screenOverlay.orderDirty) {
      try {
        if (mainWin) mainWin.contentView.addChildView(v); // 重复 add = 提到最顶（同 cornerMasks）
      } catch (_e) {}
    }
    try {
      v.setBounds(roundRect(rect));
      v.setVisible(true);
    } catch (_e) {}
  }
  if (needAttach) screenOverlay.host = mainWin;
  screenOverlay.orderDirty = false;
  screenOverlay.visible = true;
  sendScreenOverlayStyle(plan.radius);
}

function destroyScreenOverlays() {
  const mainWin = getMainWindow();
  for (const part of SCREEN_OVERLAY_PARTS) {
    const v = screenOverlay.views[part];
    screenOverlay.views[part] = null;
    screenOverlay.ready[part] = false;
    if (!v) continue;
    try {
      if (mainWin) mainWin.contentView.removeChildView(v);
    } catch (_e) {}
    try {
      v.webContents.close();
    } catch (_e) {}
  }
  screenOverlay.visible = false;
  screenOverlay.orderDirty = true;
  screenOverlay.host = null;
  screenOverlay.styleKey = "";
}

function destroyDeviceShellView() {
  const v = deviceShellView.view;
  deviceShellView.view = null;
  deviceShellView.visible = false;
  deviceShellView.ready = false;
  deviceShellView.styleKey = "";
  deviceShellView.host = null;
  deviceShellView.overWid = null;
  if (!v) return;
  try {
    const mainWin = getMainWindow();
    if (mainWin) mainWin.contentView.removeChildView(v);
  } catch (_e) {}
  try {
    v.webContents.close();
  } catch (_e) {}
}

// ── 设备栏：设备模拟时我们自己画的那条工具条 ─────────────────────────────────
//
// 为什么又是一个原生 view：外壳 DOM 盖不住 WebContentsView（同 cornerMasks / chromeView / 中缝）。
// 与 chromeView **分开**：那个是模态语义的（⋮ 菜单/设置，点页面就收），设备栏要在整个模拟期间一直在。
// 它占设备画面上方那一条（DEVICE_BAR_H），设备画面居中摆在余下的地方 —— 见 deviceLayout。
const DEVICE_ROUTE_HASH = "cobrowser-device";
const deviceBarView = {
  view: null,
  ready: false,
  visible: false,
  orderDirty: true,
  pendingPresent: null,
  /** 上一次推给栏的内容指纹（窗口/设备/缩放/栏宽），变了才重推。 */
  presentKey: "",
};

function ensureDeviceBarView() {
  if (deviceBarView.view) return deviceBarView.view;
  const v = new WebContentsView({
    webPreferences: {
      preload: path.join(chromeAppRoot(), "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  try {
    v.setBackgroundColor("#00000000");
  } catch (_e) {}
  deviceBarView.view = v;
  deviceBarView.orderDirty = true;
  try { deps?.registerMotionWebContents?.(v.webContents); } catch (_e) {}
  v.webContents.on("did-finish-load", () => {
    deviceBarView.ready = true;
    const p = deviceBarView.pendingPresent;
    deviceBarView.pendingPresent = null;
    if (p) {
      try {
        v.webContents.send("cobrowserDevice:present", p);
      } catch (_e) {}
    } else {
      sendDevicePresent();
    }
  });
  try {
    if (app && app.isPackaged) {
      void v.webContents.loadFile(path.join(chromeAppRoot(), "dist", "index.html"), { hash: DEVICE_ROUTE_HASH });
    } else {
      void v.webContents.loadURL(`http://localhost:4000/#/${DEVICE_ROUTE_HASH}`);
    }
  } catch (_e) {}
  return v;
}

/** 设备栏该显示什么：当前设备、缩放、预设表（真源在主进程，渲染层不另写一份）。 */
function sendDevicePresent() {
  const win = presentedWindow();
  if (!deviceBarView.view) return;
  const emulating = !!(win && win._deviceEmulation);
  const d = emulating ? deviceOf(win) : null;
  const m = emulating ? deviceViewMetrics(win) : null;
  const payload = {
    emulating,
    device: d ? { id: d.id, w: d.w, h: d.h, dpr: d.dpr } : null,
    viewport: m ? { w: m.width, h: m.height } : null, // 恒等于设备标称尺寸（见 deviceViewMetrics）
    zoomMode: emulating ? (win._deviceZoom === "fit" ? "fit" : "manual") : "fit",
    /** 用户点的那一档（"适应"时为 null）。 */
    requested: emulating && typeof win._deviceZoom === "number" ? win._deviceZoom : null,
    /** 实际生效的倍率：手动档装不下时会被夹小，栏里要如实标出来。 */
    zoom: m ? m.zoom : 1,
    capped: !!(emulating && win._deviceZoomCapped),
    presets: DEVICE_PRESETS.map((x) => ({ id: x.id, label: x.label, w: x.w, h: x.h })),
    skin: deviceSkinId,
    skins: DEVICE_SKINS.map((x) => ({ id: x.id, label: x.label })),
    ladder: DEVICE_ZOOM_LADDER,
  };
  if (deviceBarView.ready) {
    try {
      const wc = deviceBarView.view.webContents;
      if (wc && !wc.isDestroyed()) wc.send("cobrowserDevice:present", payload);
    } catch (_e) {}
  } else {
    deviceBarView.pendingPresent = payload;
  }
}

function raiseDeviceBarView() {
  const mainWin = getMainWindow();
  if (!mainWin || !deviceBarView.view) return;
  try {
    mainWin.contentView.addChildView(deviceBarView.view);
    deviceBarView.orderDirty = false;
  } catch (_e) {}
}

/** rect=null 表示这一轮不显示（没在模拟 / 下屏）。 */
function applyDeviceBarBounds(rect) {
  if (!rect) {
    deviceBarView.presentKey = "";
    if (deviceBarView.view && deviceBarView.visible) {
      deviceBarView.visible = false;
      try {
        deviceBarView.view.setVisible(false);
      } catch (_e) {}
    }
    return;
  }
  const v = ensureDeviceBarView();
  try {
    v.setBounds(roundRect(rect));
    v.setVisible(true);
    deviceBarView.visible = true;
  } catch (_e) {}
  // 刚露面、换了标签页、面板尺寸变了（"适应"的百分比会跟着变）都要重推一次；
  // 其余每帧（比如拖中缝）算出来的 key 一样，就不发 —— applyBounds 是热路径。
  const win = presentedWindow();
  const d = win && win._deviceEmulation ? deviceOf(win) : null;
  const key = d
    ? `${win.id}|${d.id}|${d.w}x${d.h}|${win._deviceZoom}|${Math.round((win._deviceZoomEff || 0) * 1000)}|${rect.width}x${rect.height}`
    : "";
  if (key && deviceBarView.presentKey !== key) {
    deviceBarView.presentKey = key;
    sendDevicePresent();
  }
  if (deviceBarView.orderDirty) raiseDeviceBarView();
}

function destroyDeviceBarView() {
  const v = deviceBarView.view;
  deviceBarView.view = null;
  deviceBarView.ready = false;
  deviceBarView.visible = false;
  deviceBarView.orderDirty = true;
  if (!v) return;
  try {
    const mainWin = getMainWindow();
    if (mainWin) mainWin.contentView.removeChildView(v);
  } catch (_e) {}
  try {
    v.webContents.close();
  } catch (_e) {}
}

const chromeView = {
  view: null,
  /** 内容已 loadURL/loadFile 过（懒建时置位）。 */
  loaded: false,
  /** 渲染层已 did-finish-load、可安全 send present（否则先挂 pendingPresent 等 flush）。 */
  ready: false,
  visible: false,
  mode: "menu", // "menu" | "proxy" | "bookmark" | "bookmarks" | "settings"
  /** proxy 下拉的锚点：触发按钮右缘相对视口左沿的 x（外壳量好传过来），null = 按 ⋮ 那样右对齐。 */
  anchorX: null,
  /** settings 模式打开时先落在哪一页（"proxy" | "security"）。 */
  settingsPage: "",
  page: null,
  /** 当前呈现给哪个对话视口（gkey）。 */
  gkey: null,
  /** 当前挂在哪个宿主窗口："" = 主窗口，非空 = 独立辅助窗口 auxWindowId。 */
  hostAuxId: "",
  /** 独立辅助窗口打开菜单时明确绑定的活动标签 windowId。 */
  hostItemId: "",
  /** 独立辅助窗口打开菜单时的视口矩形。 */
  hostBounds: null,
  pendingPresent: null,
  /** 新建网页 view / 遮罩重排会把 chrome view 压下去，需要重新提到最顶。 */
  orderDirty: true,
};

function chromeHostWindow() {
  if (chromeView.hostAuxId) {
    const hw = auxHostBridge?.getHostWindow?.(chromeView.hostAuxId) || null;
    return hw && !hw.isDestroyed() ? hw : null;
  }
  const mw = getMainWindow();
  return mw && !mw.isDestroyed() ? mw : null;
}

function chromeTargetWindow() {
  if (chromeView.hostAuxId && chromeView.hostItemId) {
    const w = getWindow(chromeView.hostItemId);
    if (w && !w.view?.webContents?.isDestroyed?.()) return w;
  }
  return activeWindowOf(chromeView.gkey || "");
}

const bookmarkManager = createBookmarkManager({ app, getServer: () => serverSync });

function collectBroadcastHostWindows() {
  const seen = new Set();
  const add = (w) => {
    if (w && !w.isDestroyed?.() && w.webContents && !w.webContents.isDestroyed?.()) {
      seen.add(w);
    }
  };
  try {
    for (const w of BrowserWindow.getAllWindows()) add(w);
  } catch (_e) {}
  try { add(getMainWindow()); } catch (_e) {}
  try {
    const auxWins = auxHostBridge?.getAllHostWindows?.();
    if (Array.isArray(auxWins)) {
      for (const w of auxWins) add(w);
    }
  } catch (_e) {}
  return seen;
}

function broadcastBookmarksChanged(bookmarks) {
  try {
    for (const win of windows.values()) {
      const wc = win.view.webContents;
      if (!wc.isDestroyed() && wc.getURL() === homePageUrl()) wc.send("browser:bookmarks-changed", { bookmarks });
    }
    for (const w of collectBroadcastHostWindows()) {
      w.webContents.send("browser:bookmarks-changed", { bookmarks });
    }
  } catch (_e) {}
}

function chromeAppRoot() {
  return deps.appRoot || path.join(__dirname, "..");
}

let chromePrewarmTimer = null;

function scheduleChromePrewarm() {
  if (chromeView.view || chromePrewarmTimer) return;
  if (embeddedPrivateBrowser?.blocksOrdinary()) return;
  chromePrewarmTimer = setTimeout(() => {
    chromePrewarmTimer = null;
    if (!chromeView.view && getMainWindow() && !getMainWindow().isDestroyed()) {
      ensureChromeView();
    }
  }, 150);
  if (chromePrewarmTimer.unref) chromePrewarmTimer.unref();
}

function ensureChromeView() {
  if (chromePrewarmTimer) {
    clearTimeout(chromePrewarmTimer);
    chromePrewarmTimer = null;
  }
  if (chromeView.view) return chromeView.view;
  const v = new WebContentsView({
    webPreferences: {
      preload: path.join(chromeAppRoot(), "bridge", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      // **不设 partition**：chrome UI 走默认 session（与主窗口一致），不进网页那个持久化分区。
    },
  });
  try {
    v.setBackgroundColor("#00000000");
    v.setVisible(false);
  } catch (_e) {}
  chromeView.view = v;
  chromeView.orderDirty = true;
  try { deps?.registerMotionWebContents?.(v.webContents); } catch (_e) {}
  // ⌘R / ⇧⌘R 落在 chrome view 里（⋮ 菜单 / 设置弹窗有焦点）时也刷正在看的那一页，别让它掉到应用菜单的
  // reload role 上去刷外壳。chrome view 自己是常驻 UI 页，任何入口都不刷它。
  // ⌘W / Ctrl+W 落在 chrome view 弹窗上时也不得误关背景对话 tab 或主窗。
  v.webContents.on("before-input-event", (event, input) => {
    if (isModWKeyDownInput(input)) {
      event.preventDefault();
      return;
    }
    if (input.type === "keyDown" && (input.control || input.meta) && !input.alt) {
      const zDir = input.key === "0" ? "reset" : ["+", "="].includes(input.key) ? "in" : input.key === "-" ? "out" : null;
      if (zDir) {
        event.preventDefault();
        const hostAuxId = chromeView.hostAuxId || "";
        const curZ = getZoomForHost(hostAuxId);
        const nextZ = zDir === "reset" ? COBROWSER_ZOOM_DEFAULT_VALUE : stepCobrowserZoom(curZ, zDir === "in" ? 1 : -1);
        if (hostAuxId) setAuxHostZoom(hostAuxId, nextZ);
        else setCobrowserZoomAll(nextZ);
        return;
      }
    }
    const chord = reloadChordOf(input);
    if (!chord) return;
    const win = chromeTargetWindow() || presentedWindow();
    if (!win) return;
    event.preventDefault();
    reloadPage(win, chord.hard);
  });
  try {
    if (deps?.chromeViewUrl) {
      void v.webContents.loadURL(String(deps.chromeViewUrl));
    } else if (app && app.isPackaged) {
      const dedicatedHtml = path.join(chromeAppRoot(), "dist", "cobrowser-chrome.html");
      if (fs.existsSync(dedicatedHtml)) {
        void v.webContents.loadFile(dedicatedHtml);
      } else {
        void v.webContents.loadFile(path.join(chromeAppRoot(), "dist", "index.html"), { hash: CHROME_ROUTE_HASH });
      }
    } else {
      const dedicatedUrl = "http://localhost:4000/cobrowser-chrome.html";
      const legacyUrl = `http://localhost:4000/#/${CHROME_ROUTE_HASH}`;
      v.webContents.on("did-navigate", (_e, navUrl, httpResponseCode) => {
        if (navUrl === dedicatedUrl && httpResponseCode >= 400 && !v.webContents.isDestroyed()) {
          void v.webContents.loadURL(legacyUrl);
        }
      });
      void v.webContents.loadURL(dedicatedUrl);
    }
    chromeView.loaded = true;
  } catch (_e) {}
  return v;
}

/** 代理状态推给所有渲染窗口（地址栏那颗按钮的显隐与颜色靠它）。 */
function broadcastProxyState(st) {
  try {
    for (const w of collectBroadcastHostWindows()) {
      w.webContents.send("cobrowserProxy:state", st);
    }
  } catch (_e) {}
}

function activeWindowUrl(w) {
  if (!w) return "";
  const docUrl = w.view?.webContents?.getURL?.() || w.url || "";
  return navigationAddress(w.navigation?.snapshot(), docUrl, !w._bootstrapDone ? w.requestedUrl : "") || docUrl;
}

/** 把「让 chrome UI 渲染什么」推给它。渲染层还没 ready 时先挂起，cobrowserChrome:ready 再 flush。 */
function sendChromePresent() {
  if (!chromeView.view) return;
  if (!chromeView.visible) {
    chromeView.pendingPresent = null;
    return;
  }
  const needProxy = chromeView.mode === "proxy" || chromeView.mode === "proxyFailures";
  const needBookmarks = chromeView.mode === "bookmark" || chromeView.mode === "bookmarks";
  const activeWin = chromeTargetWindow();
  const activePage = (!needProxy && chromeView.page) || (activeWin
    ? { url: activeWindowUrl(activeWin), title: activeWin.view?.webContents?.getTitle?.() || activeWin.title || "", iconCandidates: activeWin.iconCandidates || [] }
    : null);
  const hostAuxId = chromeView.hostAuxId || "";
  const payload = {
    mode: chromeView.mode,
    openRevision: chromeView.openRevision || 0,
    zoom: getZoomForHost(hostAuxId),
    groupKey: chromeView.gkey || "",
    hostAuxId,
    hostItemId: chromeView.hostItemId || "",
    shadowPad: CHROME_SHADOW_PAD, // 页面按它内缩菜单本体（见 chromeBoundsFor）
    ...(needProxy ? { proxy: cobrowserProxy.publicState(activeWin?.id), activeProxyDomain: failureDomain(activePage?.url || "") } : {}),
    ...(needBookmarks ? { cachedBookmarks: bookmarkManager.readCache() } : {}),
    settingsPage: chromeView.settingsPage || "",
    activePage,
    devtools: activeWin ? { open: isWindowDevToolsOpen(activeWin), dock: normalizeDock(activeWin._devtoolsDock) } : { open: false, dock: "right" },
  };
  if (chromeView.ready) {
    try {
      const wc = chromeView.view.webContents;
      if (wc && !wc.isDestroyed()) wc.send("cobrowserChrome:present", payload);
    } catch (_e) {}
  } else {
    chromeView.pendingPresent = payload;
  }
}

/** 缩放变了、且 chrome 菜单开在对应宿主窗口上 → 把新读数推给它。 */
function broadcastChromeZoom(targetHostAuxId = "") {
  if (!chromeView.view || !chromeView.visible || !chromeView.ready) return;
  const wantHost = String(targetHostAuxId || "");
  if ((chromeView.hostAuxId || "") !== wantHost) return;
  try {
    const wc = chromeView.view.webContents;
    if (wc && !wc.isDestroyed()) wc.send("cobrowserChrome:zoom", { zoom: getZoomForHost(wantHost) });
  } catch (_e) {}
}

/** 重复 addChildView = 提到最顶（Electron 文档明确语义），跨宿主先从旧窗口摘除再挂入当前宿主。 */
function raiseChromeView() {
  const host = chromeHostWindow();
  if (!host || !chromeView.view) return;
  try {
    for (const bw of BrowserWindow.getAllWindows()) {
      if (bw !== host && !bw.isDestroyed() && bw.contentView?.children?.includes(chromeView.view)) {
        try { bw.contentView.removeChildView(chromeView.view); } catch (_e) {}
      }
    }
    host.contentView.addChildView(chromeView.view);
    chromeView.orderDirty = false;
  } catch (_e) {}
}

function parseOptionalAnchorX(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 菜单矩形：右上角、上移探出视口顶；settings 矩形 = 整块视口。 */
function chromeBoundsFor(rect, mode) {
  if (["settings", "data", "site", "permissions", "history"].includes(mode)) {
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }
  const desiredW = mode === "proxyFailures" ? 400 : mode === "bookmark" ? CHROME_BOOKMARK_W : mode === "bookmarks" ? CHROME_BOOKMARKS_W : CHROME_MENU_W;
  const w = Math.min(desiredW, rect.width);
  let desiredH = mode === "bookmark" ? CHROME_BOOKMARK_H : mode === "bookmarks" ? CHROME_BOOKMARKS_H : CHROME_MENU_BASE_H;
  if (mode === "proxy" || mode === "proxyFailures") {
    const active = chromeTargetWindow();
    const proxyState = cobrowserProxy.publicState(active?.id);
    const failureRows = proxyState.failures.length;
    const effectiveAuto = proxyState.effectiveAuto || {};
    const hasCurrentDomain =
      proxyState.mode === "auto" &&
      effectiveAuto.kind === "online_active" &&
      !!failureDomain(activeWindowUrl(active));
    const hasManualPicker =
      proxyState.mode === "proxy" &&
      effectiveAuto.kind === "online_active" &&
      Array.isArray(effectiveAuto.sources) &&
      effectiveAuto.sources.length > 0;
    const proxyAlert =
      effectiveAuto.kind !== "online_active" &&
      (proxyState.mode !== "direct" || ["revoked", "deleted", "approval_required"].includes(proxyState.online?.active?.status || ""));
    desiredH = mode === "proxyFailures"
      ? (w < 360 ? 340 : 270) + Math.min(6, failureRows) * 44
      : CHROME_PROXY_H + (proxyAlert ? 86 : 0) + (hasManualPicker ? 40 : 0) + (failureRows ? 30 : 0) + (hasCurrentDomain ? 40 : 0);
  }
  const h = Math.min(desiredH, rect.height);
  // 代理/收藏下拉挂在**触发它的那颗按钮**下面（外壳把按钮右缘的 x 传过来）；⋮ 菜单照旧右对齐视口。
  // 注意不能直接 Number(null)（会变 0 并把下拉钉到视口最左缘），必须用 parseOptionalAnchorX 保留 null 兜底。
  const anchor = ["proxy", "proxyFailures", "bookmark", "bookmarks"].includes(mode)
    ? parseOptionalAnchorX(chromeView.anchorX)
    : null;
  let x = anchor == null ? rect.x + rect.width - w - CHROME_MENU_MARGIN : rect.x + anchor - w;
  if (x < rect.x) x = rect.x;
  if (x + w > rect.x + rect.width) x = rect.x + rect.width - w;
  // 菜单顶边贴视口顶（≈ 地址栏里 ⋮ 按钮的下沿），从这里**向下**展开——像传统下拉菜单。
  // 此前上移探出视口顶会盖住 ⋮ 按钮本身（用户实测反馈），改为不探出、右对齐视口右沿。
  // 上移探出视口顶 4px：贴在 ⋮ 按钮下方一点点（不再紧贴按钮下沿，留一点呼吸空间）。
  const y = rect.y - 4;
  // view 四周各放出 CHROME_SHADOW_PAD 给阴影；菜单本体在页面里按同样的量内缩，位置不变。
  // 探出视口也没关系：这条 view 是主窗口的子 view，只被**窗口**裁，不被视口裁。
  const pad = CHROME_SHADOW_PAD;
  return { x: x - pad, y: y - pad, width: w + pad * 2, height: h + pad * 2 };
}

function resolveChromeRect() {
  if (chromeView.hostAuxId) {
    const hw = chromeHostWindow();
    if (!hw || !hw.isVisible() || hw.isMinimized()) return null;
    const pres = chromeView.hostItemId ? getAuxPresentation(chromeView.hostItemId) : null;
    const rect = pres?.bounds || chromeView.hostBounds || auxHostBridge?.getViewportBounds?.(chromeView.hostAuxId) || null;
    return hasArea(rect) ? roundRect(rect) : null;
  }
  if (embeddedPrivateBrowser?.blocksOrdinary()) return null;
  if (passwordTabSurface.active && passwordTabSurface.visible && hasArea(passwordTabSurface.bounds)) {
    return roundRect(passwordTabSurface.bounds);
  }
  const targetConv = chromeView.gkey ? convs.get(chromeView.gkey) : null;
  if (targetConv) {
    const rect = targetConv.paneVisible
      ? (targetConv.paneBounds || targetConv.bounds)
      : (targetConv.visible ? targetConv.bounds : null);
    if (hasArea(rect)) return roundRect(rect);
  }
  for (const [, conv] of convs) {
    const rect = conv.paneVisible
      ? (conv.paneBounds || conv.bounds)
      : (conv.visible ? conv.bounds : null);
    if (hasArea(rect)) return roundRect(rect);
  }
  return null;
}

/** 把 chrome view 贴到当前上屏视口矩形上；无上屏视口 → 隐藏。由 applyBounds / applyChromeOnly 调度。 */
function applyChromeBounds(rect) {
  if (!chromeView.hostAuxId && embeddedPrivateBrowser?.blocksOrdinary()) { hideChromeView('private-presentation'); return; }
  if (!chromeView.view || !chromeView.visible) return;
  if (!rect || !hasArea(rect)) {
    hideChromeView("no-viewport");
    return;
  }
  // Never reveal an unhydrated WebContentsView before cobrowserChrome:ready — prevents cold-boot blank flash.
  if (!chromeView.ready) {
    try { chromeView.view.setVisible(false); } catch (_e) {}
    return;
  }
  try {
    chromeView.view.setBounds(chromeBoundsFor(rect, chromeView.mode));
    chromeView.view.setVisible(true);
  } catch (_e) {}
  const host = chromeHostWindow();
  if (chromeView.orderDirty || (host && host.contentView.children.at(-1) !== chromeView.view)) raiseChromeView();
}

/** Fast-path layout for chromeView toggles/mode switches without re-laying out every browser tab. */
function applyChromeOnly() {
  applyChromeBounds(resolveChromeRect());
}

function showChromeView(gkey, mode) {
  if (!chromeView.hostAuxId && embeddedPrivateBrowser?.blocksOrdinary()) { hideChromeView('private-presentation'); return; }
  ensureChromeView();
  chromeView.openRevision = (chromeView.openRevision || 0) + 1;
  if (gkey) chromeView.gkey = gkey;
  chromeView.mode = ["settings", "data", "site", "permissions", "history", "proxy", "proxyFailures", "bookmark", "bookmarks"].includes(mode) ? mode : "menu";
  chromeView.visible = true;
  chromeView.orderDirty = true;
  sendChromePresent();
  applyChromeOnly();
  if (chromeView.hostAuxId) {
    try { auxHostBridge?.onChromeVisibilityChanged?.(chromeView.hostAuxId, true); } catch (_e) {}
  }
}

function hideChromeView(_reason) {
  if (!chromeView.view || !chromeView.visible) return;
  const prevAuxId = chromeView.hostAuxId || "";
  chromeView.visible = false;
  chromeView.pendingPresent = null;
  chromeView.anchorX = null;
  chromeView.hostAuxId = "";
  chromeView.hostItemId = "";
  chromeView.hostBounds = null;
  try {
    chromeView.view.setVisible(false);
  } catch (_e) {}
  if (chromeView.ready) {
    try {
      const wc = chromeView.view.webContents;
      if (wc && !wc.isDestroyed()) wc.send("cobrowserChrome:present", null);
    } catch (_e) {}
  }
  if (prevAuxId) {
    try { auxHostBridge?.onChromeVisibilityChanged?.(prevAuxId, false); } catch (_e) {}
  }
}

function toggleAuxChrome({ auxId, gkey, itemId = "", mode = "menu", anchorX = null, bounds = null, page = null } = {}) {
  const targetAuxId = String(auxId || "").trim();
  if (!targetAuxId) return { ok: false, visible: false };
  const want = ["proxy", "bookmark", "bookmarks"].includes(mode) ? mode : "menu";
  if (chromeView.visible && chromeView.hostAuxId === targetAuxId && chromeView.mode === want) {
    hideChromeView("aux-toggle");
    return { ok: true, visible: false };
  }
  const prevAuxId = chromeView.hostAuxId || "";
  if (prevAuxId && prevAuxId !== targetAuxId) {
    try { auxHostBridge?.onChromeVisibilityChanged?.(prevAuxId, false); } catch (_e) {}
  }
  chromeView.hostAuxId = targetAuxId;
  chromeView.hostItemId = String(itemId || "").trim();
  chromeView.hostBounds = bounds && hasArea(bounds) ? roundRect(bounds) : null;
  chromeView.anchorX = parseOptionalAnchorX(anchorX);
  chromeView.page = page && typeof page === "object"
    ? {
        url: String(page.url || ""),
        title: String(page.title || ""),
        iconCandidates: Array.isArray(page.iconCandidates) ? page.iconCandidates.slice(0, 12).map(safeIconUrl).filter(Boolean) : [],
      }
    : null;
  if (want === "bookmark" && chromeView.hostItemId) {
    const target = getWindow(chromeView.hostItemId);
    if (target?.view?.webContents && !target.view.webContents.isDestroyed()) {
      if (chromeView.page) chromeView.page.iconCandidates = target.iconCandidates || [];
      try { target.view.webContents.send("browser:requestIcons", { includeSiteIcon: true }); } catch (_e) {}
    }
  }
  showChromeView(groupKeyOf(gkey), want);
  return { ok: true, visible: chromeView.visible };
}

function hideAuxChromeIfHosted(auxId, reason = "aux-dismiss") {
  const targetAuxId = String(auxId || "").trim();
  if (!targetAuxId || !chromeView.visible || chromeView.hostAuxId !== targetAuxId) return false;
  hideChromeView(reason);
  return true;
}

/** ⋮ 开关：开着就收起，否则以 menu 模式打开。 */
function toggleChromeView(gkey, mode) {
  const want = ["proxy", "bookmark", "bookmarks"].includes(mode) ? mode : "menu";
  // 已经开着同一种 → 收起；开着另一种（⋮ 开着又点了代理按钮）→ 直接换模式，不必先关再开。
  if (chromeView.visible && chromeView.mode === want) {
    hideChromeView("toggle");
    return { ok: true, visible: false };
  }
  showChromeView(gkey, want);
  return { ok: true, visible: chromeView.visible };
}

/** 渲染层请求切模式（菜单里点「设置…」→ settings：把 view 从菜单小矩形放大到整块视口）。 */
function chromeSetMode(mode, page) {
  if (!chromeView.view || !chromeView.visible) return;
  chromeView.openRevision = (chromeView.openRevision || 0) + 1;
  chromeView.mode = ["settings", "data", "site", "permissions", "history", "proxy", "proxyFailures", "bookmark", "bookmarks"].includes(mode) ? mode : "menu";
  if (chromeView.mode === "settings") chromeView.settingsPage = String(page || "");
  chromeView.orderDirty = true;
  sendChromePresent();
  applyChromeOnly();
}

function destroyChromeView() {
  if (chromePrewarmTimer) {
    clearTimeout(chromePrewarmTimer);
    chromePrewarmTimer = null;
  }
  const v = chromeView.view;
  chromeView.view = null;
  chromeView.loaded = false;
  chromeView.ready = false;
  chromeView.visible = false;
  chromeView.orderDirty = true;
  chromeView.anchorX = null;
  chromeView.page = null;
  if (!v) return;
  try {
    const mainWin = getMainWindow();
    if (mainWin) mainWin.contentView.removeChildView(v);
  } catch (_e) {}
  try {
    v.webContents.close();
  } catch (_e) {}
}

/** 把某个窗口的内嵌 devtools 摆到 rect；rect 为 null = 这一轮不该上屏（挪到屏外并隐藏）。
 *  与网页 view 同一套做法：不销毁、只挪走，切回来就在。 */
function applyDevToolsBounds(win, rect) {
  const view = win && win._devtoolsView;
  if (!view) return;
  try {
    if (rect && hasArea(rect)) {
      view.setBounds(roundRect(rect));
      if (typeof view.setVisible === "function") view.setVisible(true);
    } else {
      const cur = view.getBounds ? view.getBounds() : null;
      view.setBounds({
        x: HIDDEN_ORIGIN.x,
        y: HIDDEN_ORIGIN.y,
        width: Math.max(1, Math.round((cur && cur.width) || DEVTOOLS_DEFAULT_WIDTH)),
        height: Math.max(1, Math.round((cur && cur.height) || 480)),
      });
      if (typeof view.setVisible === "function") view.setVisible(false);
    }
  } catch (_e) {}
}

const presentationWindows = new WeakSet();
function observePresentationWindow() {
  const host = getMainWindow();
  if (!host || host.isDestroyed() || presentationWindows.has(host)) return;
  presentationWindows.add(host);
  for (const event of ["show", "restore"]) host.on(event, () => {
    logView("main-window-visible", { host: host.id, reason: event });
    if (getMainWindow() === host && !host.isDestroyed()) {
      for (const win of windows.values()) win._shown = false;
      applyBounds();
    }
  });
}

function cancelUnpresentedShowDocuments() {
  for (const win of windows.values()) {
    if (!win.pendingShowDocument) continue;
    if (isAuxHosted(win.id)) {
      const auxPres = getAuxPresentation(win.id);
      if (!auxPres || !auxPres.presented) {
        abortShowDocument(win, "cancelled");
      }
    }
  }
}

function applyBounds() {
  observePresentationWindow();
  externalWaits.cancelUnpresented();
  externalRequests.cancelUnpresented();
  cancelUnpresentedShowDocuments();
  if (passkeyManager && lastWebAuthnWaiting?.windowId && !presentingConvForWindow(lastWebAuthnWaiting.windowId) && !getAuxPresentation(lastWebAuthnWaiting.windowId)?.visible) {
    passkeyManager.cancelForWindowId(lastWebAuthnWaiting.windowId, "tab_switched");
  }
  const privatePresented = embeddedPrivateBrowser?.blocksOrdinary() === true;
  if (privatePresented) {
    for (const win of windows.values()) {
      if (!isAuxHosted(win.id)) htmlFullscreen.exit(win, { relayout: false, restoreFocus: false });
    }
  }
  // 外壳侧 F12 的挂钩点之三：主窗口可能是**后建的/重建的**（关掉所有窗口再从 dock 拉起来），
  // 那时 configure 早跑完了、也未必有新网页要建。applyBounds 每次显隐/切标签都会走，
  // 拿它当兜底最稳；本体只是一次 WeakSet 查询，可忽略不计。
  ensureShellDevToolsShortcut();
  /** 本轮该把底部反圆角遮罩贴到哪个矩形上（至多一个上屏视口，见 cornerMasks 注释）。 */
  let maskTarget = null;
  /** 当前上屏视口矩形（chrome view 跟着它走；单例，至多一个）。 */
  let chromeRect = null;
  /** 网页与 devtools 之间的中缝（拖拽条）；seamFull = 拖拽期间铺满用的整块视口。 */
  let seamRect = null;
  let seamAxis = "col";
  let seamSide = "right";
  let seamFull = null;
  /** 设备模拟那条工具栏（至多一个上屏视口，同 chromeRect）。 */
  let deviceBarRect = null;
  /** 设备模拟的手机外壳：底衬铺满的那块区域、机身矩形、所属窗口。 */
  let deviceShellArea = null;
  let deviceShellRect = null;
  let deviceShellWin = null;
  /** 屏幕圆角/灵动岛那几块贴片。 */
  let overlayPlan = null;
  // Install opaque native pixels before the old selection is hidden and before
  // any new WebContentsView is made visible (including bootstrap about:blank).
  for (const [wid, win] of windows) {
    if (navigationOverlay(win.navigation?.snapshot())) { pageFirstPaint.cancel(win); continue; }
    if (isAuxHosted(wid)) {
      const auxPres = getAuxPresentation(wid);
      const auxOnscreen = Boolean(
        auxPres &&
        auxPres.visible &&
        !win.pendingDialog &&
        auxPres.hostWindow &&
        !auxPres.hostWindow.isDestroyed() &&
        hasArea(auxPres.bounds),
      );
      noteMemoryVisibility(win, auxOnscreen);
      pageFirstPaint.cancel(win);
      continue;
    }
    const conv = presentingConvForWindow(wid);
    const onscreen = !!conv && hasArea(conv.bounds);
    noteMemoryVisibility(win, onscreen && !privatePresented);
    const page = onscreen ? devtoolsLayout(roundRect(conv.bounds), win).page : null;
    pageFirstPaint.prepare(win, onscreen ? roundRect(deviceFrameRect(page, win)) : hiddenBoundsFor(win), onscreen);
  }
  for (const [wid, win] of windows) {
    if (isAuxHosted(wid)) {
      const auxPres = getAuxPresentation(wid);
      const blockedByOverlay = Boolean(
        navigationOverlay(win.navigation?.snapshot()) ||
        (win.pendingDialog && win._dialogStillReady && !auxPres?.supportsViewportStill),
      );
      const auxOnscreen = Boolean(
        !blockedByOverlay &&
        auxPres &&
        auxPres.visible &&
        auxPres.hostWindow &&
        !auxPres.hostWindow.isDestroyed() &&
        hasArea(auxPres.bounds),
      );
      if (htmlFullscreen.present(win)) { applyDevToolsBounds(win, null); continue; }
      const agentBusy = [...convs.values()].some(c => c._agentCmdInFlight > 0 && c.windowIds.includes(wid));
      const throttle = !(auxOnscreen || win._frameStream || agentBusy);
      try {
        const wc = win.view.webContents;
        if (wc.getBackgroundThrottling() !== throttle) {
          wc.setBackgroundThrottling(throttle);
        }
      } catch (_e) {}
      if (!auxOnscreen && (win._frameStream || agentBusy)) {
        moveToCastHost(win);
        continue;
      }
      if (auxOnscreen) {
        if (win._castHosted || castHosted.has(wid)) {
          castHosted.delete(wid);
          win._castHosted = false;
          destroyCastHostIfIdle();
        }
        if (mountPage(win, auxPres.hostWindow, "aux-layout")) {
          const rect = roundRect(auxPres.bounds);
          const boundsChanged = pageBounds(win, rect, "aux-layout");
          if (typeof win.view.setBorderRadius === "function" && win._radius !== 0) {
            win.view.setBorderRadius(0);
            win._radius = 0;
          }
          if (typeof win.view.setVisible === "function") win.view.setVisible(true);
          if (win._zoomHostKey !== auxPres.auxWindowId) applyZoom(win);
          if (win._shown !== true || boundsChanged) schedulePageRepaint(win);
          win._shown = true;
        }
      } else {
        if (typeof win.view.setVisible === "function") win.view.setVisible(false);
        try { pageBounds(win, hiddenBoundsFor(win), "aux-hidden"); } catch (_e) {}
        win._shown = false;
      }
      if (normalizeDock(win._devtoolsDock) !== "undock") applyDevToolsBounds(win, null);
      continue;
    }
    if (navigationOverlay(win.navigation?.snapshot())) {
      htmlFullscreen.exit(win, { relayout: false, restoreFocus: false });
      detachFromNonMainHosts(win, "aux-reclaim-nav-overlay");
      pageFirstPaint.cancel(win);
      newtabHandoff.cancel(win);
      win.view.setVisible(false);
      applyDevToolsBounds(win, null);
      win._shown = false;
      const visibleConv = privatePresented ? null : presentingConvForWindow(wid);
      if (visibleConv && hasArea(visibleConv.bounds)) chromeRect = roundRect(visibleConv.bounds);
      continue; // No cast-host, native cover or recovery callback may obscure error UI.
    }
    if (htmlFullscreen.present(win)) { applyDevToolsBounds(win, null); continue; }
    detachFromNonMainHosts(win, "aux-reclaim-reconcile");
    const conv = privatePresented ? null : presentingConvForWindow(wid) || newtabHandoff.coverFor(win);
    const onscreen = !!conv && hasArea(conv.bounds);
    // A rendering lease is not a tab selection: agent reads must not start media.
    const agentBusy = [...convs.values()].some(c => c._agentCmdInFlight > 0 && c.windowIds.includes(wid));
    const throttle = !(onscreen || win._frameStream || agentBusy);
    try {
      const wc = win.view.webContents;
      if (wc.getBackgroundThrottling() !== throttle) {
        wc.setBackgroundThrottling(throttle);
        logView("throttle", { wid, throttle, onscreen, agentBusy, streaming: !!win._frameStream });
        // Electron 40 can retain 'visible' when re-enabling throttling while
        // already hidden. Refresh visibility off-screen, before final layout.
        if (throttle) {
          pageBounds(win, hiddenBoundsFor(win), "throttle-hidden");
          win.view.setVisible(true);
          win.view.setVisible(false);
        }
      }
    } catch (error) { logView("throttle-failed", { wid, error: String(error?.message || error) }); }
    if ((onscreen && win._shown !== true) || (!onscreen && win._frameStream && !win._castHosted)) releasePresentedPlayback(win);
    // 远端观看或 agent 操作离屏页 → 寄养到屏外宿主保持合成；仅关节流仍可能让
    // 从未合成过的后台页 captureScreenshot 挂起。agent 租约不放行媒体播放。
    if (!onscreen && (win._frameStream || agentBusy)) {
      moveToCastHost(win);
      continue;
    }
    if (privatePresented) {
      win.view.setVisible(false);
      applyDevToolsBounds(win, null);
      detachFromNonMainHosts(win, 'aux-reclaim-private-presentation');
      detachPage(getMainWindow(), win, 'private-presentation');
      win._shown = false;
      continue;
    }
    // A close awaiting metadata is reversible, but must not leave pixels in the
    // local viewport. Do not let attachment recovery remount that retained view.
    if (!onscreen && [...convs.values()].some(c => c._closingIds?.has(wid))) {
      win.view.setVisible(false);
      applyDevToolsBounds(win, null);
      detachFromNonMainHosts(win, 'aux-reclaim-close-pending');
      detachPage(getMainWindow(), win, 'close-pending');
      win._shown = false;
      continue;
    }
    // Reconcile actual membership even when a failed return lost its cached flag.
    if (onscreen && !viewAttached(getMainWindow(), win.view)) {
      if (!win._mountRetryTimer) logView("VISIBLE_BUT_UNATTACHED", {
        wid, bounds: win.view.getBounds(), castHosted: !!win._castHosted,
        visible: win.view.getVisible(), owners: [...conv.visibleOwners],
      });
    }
    if (!returnFromCastHost(win)) continue;
    // 上屏用对话列的锚点矩形；下屏只换坐标、沿用当前尺寸 —— 隐藏不是一次 resize。
    const anchor = onscreen ? roundRect(conv.bounds) : null;
    // 内嵌 devtools 开着 → 按停靠形态把锚点矩形一分为二（右/左/下），网页拿剩下那块。
    const layout = onscreen ? devtoolsLayout(anchor, win) : { page: null, dev: null, seam: null, axis: "col" };
    const real = onscreen ? roundRect(deviceFrameRect(layout.page, win)) : hiddenBoundsFor(win);
    // devtools view 与网页 view 同进退：宿主下屏（切标签/收面板/被弹窗让位）它也跟着离屏，
    // 否则会留一条 devtools 悬在别的标签页上面。独立窗口形态不归这里管（它在自己的窗口里）。
    if (normalizeDock(win._devtoolsDock) !== "undock") applyDevToolsBounds(win, layout.dev);
    if (onscreen && win._deviceEmulation && hasArea(layout.page)) {
      const L = deviceLayout(layout.page, win);
      deviceBarRect = L.bar;
      deviceShellArea = L.area;
      deviceShellRect = L.shell;
      deviceShellWin = win;
      overlayPlan = screenOverlayPlan(L.frame);
    }
    if (onscreen && layout.seam) {
      seamRect = layout.seam;
      seamAxis = layout.axis;
      seamSide = normalizeDock(win._devtoolsDock); // 线要贴着 devtools 那一侧画
      seamFull = anchor; // 拖拽期间铺满这块，见 applySplitterBounds
    }
    try {
      // Returning from the cast host/recovering a lost attachment can put the
      // page above the prepass cover. Restore cover order before showing it.
      pageFirstPaint.prepare(win, real, onscreen);
      const boundsChanged = pageBounds(win, real, "layout");
      if (onscreen && win._zoomHostKey !== "") applyZoom(win);
      // 模拟中的视口尺寸必须与这块 view 一模一样，否则页面按更大的版面排、view 只露出左上角。
      if (onscreen && win._deviceEmulation) syncDeviceMetrics(win);
      // 浏览器视图自身的圆角。cobrowser 分栏现在传 0（铺满 + 顶部直角），底部两角由
      // cornerMasks 那两个反圆角遮罩来做 —— 原因见 cornerMasks 的长注释。这条通路仍然保留：
      // 它是逐消费者的（将来若有场景需要统一圆角，改传值即可）。
      const radius = onscreen ? Math.max(0, Number(conv && conv.radius) || 0) : 0;
      if (typeof win.view.setBorderRadius === "function" && win._radius !== radius) {
        win.view.setBorderRadius(radius);
        win._radius = radius;
      }
      if (win.view.getVisible() !== onscreen) logView("visibility", { wid, visible: onscreen });
      if (typeof win.view.setVisible === "function") win.view.setVisible(onscreen);
      if (onscreen && (win._shown !== true || boundsChanged)) schedulePageRepaint(win);
      win._shown = onscreen;
      // 遮罩跟着上屏的那个视口走。窗口下屏 / 视口被弹窗或浮层藏起来时 onscreen 为 false，
      // 遮罩也就跟着隐藏 —— 否则它会浮在 DOM 定格图和弹窗上面，露出两个突兀的小方块。
      //
      // **这两个用的是 anchor（整块视口）而不是压窄后的网页矩形**，devtools 开着时也一样：
      //  · 反圆角遮罩做的是**分栏容器**的底部两个圆角，容器的几何没变；改用网页矩形的话，
      //    右下那块楔形会落到网页与 devtools 的接缝上，正中间冒出一个小方块；
      //  · chrome view（⋮ 下拉）锚的是 DOM 地址栏右端那颗按钮，那一行横跨整个分栏、
      //    不因 devtools 分走右侧而移动。
      if (onscreen && conv && conv.corners) maskTarget = { rect: anchor, corners: conv.corners };
      if (onscreen) chromeRect = anchor;
    } catch (error) { logView("layout-failed", { wid, error: String(error?.message || error) }); }
  }
  pageFirstPaint.afterLayout();
  newtabHandoff.afterLayout();
  const passwordSurfaceShown = !privatePresented && passwordTabSurface.active && passwordTabSurface.visible && hasArea(passwordTabSurface.bounds);
  if (passwordSurfaceShown) {
    const targetWin = passwordTabSurface.targetWindowId ? getWindow(normalizeObjectId(passwordTabSurface.targetWindowId)) : null;
    const shown = ensurePasswordManager().syncTabSurface({
      host: getMainWindow(),
      visible: true,
      bounds: roundRect(passwordTabSurface.bounds),
      targetWc: targetWin && !targetWin.view.webContents.isDestroyed() ? targetWin.view.webContents : null,
    });
    if (shown) {
      const rect = roundRect(passwordTabSurface.bounds);
      const conv = passwordTabSurface.gkey ? convs.get(passwordTabSurface.gkey) : null;
      const corners = passwordTabSurface.corners || conv?.corners || null;
      if (!maskTarget && corners) maskTarget = { rect, corners };
      if (!chromeRect) chromeRect = rect;
      cornerMasks.orderDirty = true;
      if (chromeView.visible) chromeView.orderDirty = true;
    }
  } else if (passwordManager) {
    passwordManager.syncTabSurface({ host: getMainWindow(), visible: false, bounds: null });
  }
  // 遮罩重排（重复 addChildView 提顶）会压住 chrome view 与中缝 —— 记下来，好让它们在其后再提一次。
  const masksWereDirty = cornerMasks.orderDirty;
  applyCornerMasks(maskTarget);
  if (masksWereDirty) {
    splitterView.orderDirty = true;
    if (deviceBarView.visible) deviceBarView.orderDirty = true;
    if (chromeView.visible) chromeView.orderDirty = true;
  }
  // 中缝在 chrome view **之前**摆：⋮ 菜单/设置弹窗该盖在拖拽条之上（它是模态语义）。
  // 外壳要在中缝/设备栏**之前**摆：它垫在最底下，摆完可能会把网页 view 提层，随后那几个再提回去。
  applyDeviceShellBounds(deviceShellArea, deviceShellRect, deviceShellWin);
  // 贴片压在网页 view 之上、其余覆盖层之下（遮罩/中缝/设备栏/chrome 随后各自再提一次）。
  applyScreenOverlays(overlayPlan);
  syncAgentActivityOverlay();
  applySplitterBounds(seamRect, seamAxis, seamFull, seamSide);
  applyDeviceBarBounds(deviceBarRect);
  // Chrome menus belong to the visible CoBrowser pane even when no live page is
  // presented (e.g., 0 tabs, shared-choice card, failed/loading page, or dialog/occlusion yield).
  if (!privatePresented && !chromeRect) {
    const targetConv = chromeView.gkey ? convs.get(chromeView.gkey) : null;
    if (targetConv) {
      const rect = targetConv.paneVisible
        ? (targetConv.paneBounds || targetConv.bounds)
        : (targetConv.visible ? targetConv.bounds : null);
      if (hasArea(rect)) chromeRect = roundRect(rect);
    } else {
      for (const [, conv] of convs) {
        const rect = conv.paneVisible
          ? (conv.paneBounds || conv.bounds)
          : (conv.visible ? conv.bounds : null);
        if (hasArea(rect)) {
          chromeRect = roundRect(rect);
          break;
        }
      }
    }
  }
  applyChromeBounds(chromeView.hostAuxId ? resolveChromeRect() : chromeRect);
  htmlFullscreen.raise(); // Native-fullscreen shell: page covers every auxiliary view.
  embeddedPrivateBrowser?.reconcile();
  require('./cobrowserExternalAppSurface').syncExternalAppSurface(getMainWindow());
  for (const [gkey, conv] of convs) {
    if (conv.visible || conv.paneVisible) recordPresentation(gkey, 'layout-state');
  }
}

// ── 广播 ─────────────────────────────────────────────────────────────────────
/** 单个窗口对渲染层的投影。
 *
 *  **canGoBack / canGoForward 必须在这里**，不能只放进 get_state 的返回值：
 *  这个函数经 convWindowsPayload 同时供给两条路 —— 本机的 browser:state 广播
 *  （导航事件一触发就推）与跨机中继的命令回包（get_state / frame.grab / tab.*）。
 *  补在这里，本机和远端的前进/后退按钮一次性都拿到实时状态。
 *
 *  此前只有 get_state 带这两个字段，而 get_state 只在挂载/切执行端时被调一次，
 *  页面内导航根本不会触发它 —— 于是按钮永远停在「新窗口没有历史」那一刻的 false。 */
function windowSummary(win, conv) {
  const navigation = win.navigation?.snapshot() || null;
  let title = "";
  let url = "";
  let loading = false;
  let canGoBack = false;
  let canGoForward = false;
  try {
    const wc = win.view.webContents;
    title = wc.getTitle() || "";
    url = publicPageUrl(wc.getURL() || "");
    const restoring = pendingRestorePresentation(win, url);
    if (restoring) { url = win.url || win.requestedUrl || url; title = win.title || title; }
    if ((!title || title === 'about:blank') && usableRestoreUrl(url)) title = win.title || '';
    loading = !!win.documentLoading || (restoring && !win._bootstrapDone) || !!win._restoreLookup;
    // navigationHistory 是新 API，旧 Electron 上取 wc 自身的同名方法（与 get_state 同款兜底）。
    canGoBack = wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack();
    canGoForward = wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward();
  } catch (_e) {}
  return {
    id: win.id,
    navigation,
    globalId: globalWindowId(win.id),
    metaSyncedAt: win._syncedAt || 0,
    insertion: win._insertion || null,
    metaSyncError: win._metaSyncError || "",
    // A v2 shared tab is not this device-local object id. Returning both lets
    // UI/relay retain existing window APIs while selecting by shared identity.
    sharedTabId: win.sharedTabId || "",
    sharedGeneration: Number(win.sharedGeneration || 0),
    instanceId: win.instanceId || "",
    awaitingSharedClaim: !!win._awaitingSharedClaim,
    iconCandidates: !win._iconScopeRevoked && win._ownerIconScopeEpoch === getIconAccountScopeEpoch() && win._iconScopeEpoch === getIconAccountScopeEpoch() ? (win.iconCandidates || []) : [],
    faviconUrls: !win._iconScopeRevoked && win._ownerIconScopeEpoch === getIconAccountScopeEpoch() && win._iconScopeEpoch === getIconAccountScopeEpoch() ? (win.faviconUrls || []) : [],
    iconScopeEpoch: !win._iconScopeRevoked && win._ownerIconScopeEpoch === getIconAccountScopeEpoch() && win._iconScopeEpoch === getIconAccountScopeEpoch() ? win._iconScopeEpoch : 0,
    iconDocSeq: win._iconDocGen || 0,
    audible: !!win.audible,
    dictationMuted: !!win.dictationMuted,
    needsRestore: !!win._restoreEligible && isBlankPage(win.view.webContents.getURL()) && !usableRestoreUrl(win.requestedUrl),
    special: win.special || "",
    title,
    url: publicPageUrl(navigationAddress(navigation, url, !win._bootstrapDone ? win.requestedUrl : '')),
    // 页面是空白（下载型链接把导航转成了下载）时，把**建窗时请求的那个地址**兜底给出来。
    // 否则 agent 只看得到一个 about:blank，永远追不回那个链接。
    ...((!url || url === "about:blank") && win.requestedUrl && win.requestedUrl !== "about:blank"
      ? { requested_url: win.requestedUrl }
      : {}),
    loading,
    canGoBack,
    canGoForward,
    // 挂起的 JS 对话框。放在 windowSummary 里，read/get_state/hover/frame.grab 与本机广播
    // 就都自动带上了 —— agent 点完「删除」，下一次 read 自然看见「有个 confirm 在等你」，
    // 不需要另造一个「查有没有弹窗」的探测工具；UI 也用同一份数据画确认条。
    pendingDialog: win.pendingDialog || null,
    // 页面请求「在 Cocoder 打开本地路径」（window.flops.showDocument）。同 pendingDialog 的下发方式：
    // 本机广播与远端 get_state 轮询都自动带上，查看端据此画确认卡 / 自动执行（已永久授权的站点）。
    pendingShowDocument: win.pendingShowDocument || null,
    // 只在刚发生后的一小段时间内上报：它是「你上一步可能被静默取消了」的提示，
    // 过了这阵子还挂着只会误导后面无关的操作。
    lastAutoDismissedDialog:
      win.lastAutoDismissedDialog && nowMs() - win.lastAutoDismissedDialog.at < AUTO_DISMISS_REPORT_MS
        ? win.lastAutoDismissedDialog
        : null,
    passive: !!win.passive,
    active: conv ? conv.activeWindowId === win.id : false,
  };
}

function convWindowsPayload(conv) {
  const tabs = [];
  for (const wid of conv.windowIds) {
    if (conv._closingIds?.has(wid)) continue;
    const win = getWindow(wid);
    if (win && !consumedNewtabs(selfExecutorId).has(globalWindowId(win.id))) tabs.push(windowSummary(win, conv));
  }
  // 顶层再给一份**当前活动窗口**的挂起对话框：调用方（agent / UI）关心的几乎总是它，
  // 不必自己去 tabs 里按 activeId 翻一遍。
  const act = conv.activeWindowId ? getWindow(conv.activeWindowId) : null;
  return {
    executorId: selfExecutorId,
    consumedNewtabIds: [...consumedNewtabs(selfExecutorId)],
    tabs,
    activeId: conv.activeWindowId,
    // agent 的工作标签（跟随关掉时可以不是 activeId）。面板据此在那个标签上点一颗小点 ——
    // 否则"agent 在后台干活"对用户就是全然不可见的，只剩一句状态药丸。
    agentActiveId: conv.agentWindowId || conv.activeWindowId,
    pendingDialog: (act && act.pendingDialog) || null,
    // Memory-only relay of a server mutation response, not a second authority.
    // Inbox/GET values share the revision domain and supersede it naturally.
    sharedSelection: conv._sharedSelection || null,
    presentationSource: conv._presentationSource === "follow" ? "follow" : "user",
    presentationSeq: Number(conv._presentationSeq || 0),
  };
}

/** 向渲染层广播某对话列的状态（窗口列表 / 导航态 / agent 瞬时态 / 视图跟随开关）。 */
function broadcastConvState(gkey, extra = null) {
  if (chromeView.visible && chromeView.gkey === gkey && ["proxy", "proxyFailures"].includes(chromeView.mode)) {
    applyBounds();
    sendChromePresent();
  }
  const win = getMainWindow();
  if (!win) return;
  const conv = convs.get(gkey);
  if (!conv) return;
  try {
    win.webContents.send("browser:state", {
      groupKey: gkey,
      controlHolder: conv.controlHolder,
      followAgent: !!conv.followAgent,
      ...convWindowsPayload(conv),
      ...(extra && typeof extra === "object" ? extra : {}),
    });
    recordPresentation(gkey, 'state-broadcast');
  } catch (_e) {}
}

/** 某窗口状态变化时，广播给所有引用它的对话列（导航/标题变化会影响它们的标签条）。 */
function broadcastWindowConvs(wid) {
  for (const cid of convsReferencingWindow(wid)) broadcastConvState(cid);
  if (auxHostBridge && isAuxHosted(wid)) {
    try {
      auxHostBridge.onWindowStateChanged?.(wid, getAuxWindowSummary(wid));
    } catch (_e) {}
  }
}

/** 广播 agent 操作事件（协同可视化）：command/label/ref/tabId/phase(start|end)。 */
function broadcastActivity(gkey, payload) {
  const conv = convs.get(groupKeyOf(gkey));
  if (conv) {
    const item = {
      id: String(payload.id || ''),
      command: String(payload.command || ''), label: String(payload.label || payload.command || ''),
      phase: payload.phase === 'start' ? 'start' : 'end',
      ref: payload.ref == null ? null : String(payload.ref), ok: payload.ok !== false, ts: Date.now(),
      tabId: String(payload.tabId || ''),
      runId: String(payload.runId || conv._agentActivityRunId || ''),
    };
    const log = conv._agentActivityLog || [];
    const existing = item.id ? log.findIndex(entry => entry.id === item.id) : -1;
    conv._agentActivityLog = (existing >= 0
      ? log.map((entry, index) => index === existing ? item : entry)
      : [item, ...log]).slice(0, 30);
    syncAgentActivityOverlay();
  }
  const win = getMainWindow();
  if (!win) return;
  try {
    win.webContents.send("browser:agent-activity", { groupKey: gkey, ...payload });
  } catch (_e) {}
}

// The activity log belongs to the native browser surface, not the Desktop
// renderer's flex layout. This transparent child window floats above the
// WebContentsView and is entirely mouse-through. It never enters the untrusted
// website's DOM, JavaScript world, storage or process.
const AGENT_ACTIVITY_BRIDGE_MARK = '__FLOPS_AGENT_ACTIVITY__:';
const agentActivityOverlay = { win: null, gkey: '', signature: '', interactive: false };

function setAgentActivityOverlayInteractive(interactive) {
  const overlay = agentActivityOverlay.win;
  const next = interactive === true;
  if (!overlay || overlay.isDestroyed() || agentActivityOverlay.interactive === next) return;
  agentActivityOverlay.interactive = next;
  overlay.setIgnoreMouseEvents(!next, { forward: true });
}

function ensureAgentActivityOverlay() {
  const mainWin = getMainWindow();
  if (!mainWin || mainWin.isDestroyed()) return null;
  if (agentActivityOverlay.win && !agentActivityOverlay.win.isDestroyed()) return agentActivityOverlay.win;
  const overlay = new BrowserWindow({
    parent: mainWin, title: 'Flops Agent Activity', show: false, width: 320, height: 180, frame: false, transparent: true,
    focusable: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, hasShadow: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  overlay.setIgnoreMouseEvents(true, { forward: true });
  try { deps?.registerMotionWebContents?.(overlay.webContents); } catch (_e) {}
  overlay.webContents.on('console-message', (...args) => {
    const message = typeof args[1] === 'string' ? args[1] : args[2] || args[0]?.message || '';
    const text = String(message || '');
    if (!text.startsWith(AGENT_ACTIVITY_BRIDGE_MARK) || agentActivityOverlay.win !== overlay) return;
    const intent = text.slice(AGENT_ACTIVITY_BRIDGE_MARK.length);
    if (intent === 'interactive:1') setAgentActivityOverlayInteractive(true);
    else if (intent === 'interactive:0') setAgentActivityOverlayInteractive(false);
    else if (intent === 'clear' && agentActivityOverlay.gkey) clearAgentActivityDisplay(agentActivityOverlay.gkey);
  });
  overlay.webContents.once('did-finish-load', () => {
    agentActivityOverlay.signature = '';
    syncAgentActivityOverlay();
  });
  void overlay.loadFile(path.join(chromeAppRoot(), 'bridge', 'cobrowser-agent-activity.html'));
  overlay.on('closed', () => {
    if (agentActivityOverlay.win === overlay) Object.assign(agentActivityOverlay,
      { win: null, gkey: '', signature: '', interactive: false });
  });
  agentActivityOverlay.win = overlay;
  return overlay;
}

function hideAgentActivityOverlay() {
  const overlay = agentActivityOverlay.win;
  setAgentActivityOverlayInteractive(false);
  if (overlay && !overlay.isDestroyed()) overlay.hide();
  agentActivityOverlay.gkey = '';
}

function clearAgentActivityDisplay(gkey) {
  const key = groupKeyOf(gkey);
  const conv = convs.get(key);
  if (!conv) return;
  const tabId = String(conv.activeWindowId || '');
  const runId = String(conv._agentActivityRunId || '');
  conv._agentActivityLog = (conv._agentActivityLog || []).filter((item) =>
    String(item.tabId || '') !== tabId || (runId && String(item.runId || '') !== runId));
  if (agentActivityOverlay.gkey === key) hideAgentActivityOverlay();
}

function visibleAgentActivityItems(conv, page) {
  const tabId = String(page?.id || '');
  const runId = String(conv?._agentActivityRunId || '');
  return (conv?._agentActivityLog || []).filter((item) =>
    String(item.tabId || '') === tabId && (!runId || String(item.runId || '') === runId));
}

function clearAgentActivity(gkey, runId = '') {
  const key = groupKeyOf(gkey);
  const conv = convs.get(key);
  if (!conv) return;
  if (runId) {
    if (conv._agentActivityRunId && conv._agentActivityRunId !== runId) return;
    if (conv._agentVisualRunId && conv._agentVisualRunId !== runId) return;
    if (!conv._agentActivityRunId && conv._agentVisualRetiredRuns?.has(runId)) return;
  }
  conv._agentActivityLog = [];
  conv._agentActivityRunId = '';
  if (agentActivityOverlay.gkey === key) hideAgentActivityOverlay();
}

function syncAgentActivityOverlay() {
  const mainWin = getMainWindow();
  if (!mainWin || mainWin.isDestroyed() || mainWin.isMinimized()) return hideAgentActivityOverlay();
  let selected = null;
  for (const [gkey, conv] of convs) {
    const rect = conv.paneVisible ? (conv.paneBounds || conv.bounds) : (conv.visible ? conv.bounds : null);
    const page = conv.activeWindowId ? getWindow(conv.activeWindowId) : null;
    const actuallyPresented = page && presentingConvForWindow(page.id) === conv && page.view.getVisible();
    const items = actuallyPresented ? visibleAgentActivityItems(conv, page) : [];
    if (actuallyPresented && hasArea(rect) && items.length) {
      selected = { gkey, conv, rect: roundRect(rect), items };
    }
  }
  if (!selected) return hideAgentActivityOverlay();
  const overlay = ensureAgentActivityOverlay();
  if (!overlay) return;
  const items = selected.items.slice(0, 6);
  const width = Math.min(selected.rect.width, Math.min(340, Math.max(120, selected.rect.width - 24)));
  // Reserve the bottom action row inside this tightly scoped native window.
  // It stays fully mouse-through until a forwarded move actually hits a bubble.
  const height = Math.min(270, Math.max(76, items.length * 36 + 42));
  const content = mainWin.getContentBounds();
  overlay.setBounds({
    x: Math.round(content.x + selected.rect.x + 12),
    y: Math.round(content.y + selected.rect.y + selected.rect.height - height - 12), width, height,
  }, false);
  const payload = { items, dark: nativeTheme.shouldUseDarkColors };
  const signature = JSON.stringify(payload);
  if (signature !== agentActivityOverlay.signature) {
    agentActivityOverlay.signature = signature;
    void overlay.webContents.executeJavaScript(`window.renderAgentActivity(${signature})`).catch(() => {});
  }
  agentActivityOverlay.gkey = selected.gkey;
  if (!overlay.isVisible()) overlay.showInactive();
}

// ── 服务端同步（跨设备可见 + 重启可恢复）──────────────────────────────────────
// 注册表本身是**本机主进程内存**，这里把它的元数据（窗口归属/URL/标题）镜像到服务器，解决两件事：
//   1. 跨设备可见：另一台设备打开同一对话，能看到这个对话在别的执行端上开过哪些窗口；
//   2. 重启可恢复：主进程退出后，窗口列表还在，UI 可据此**惰性**重建（点了才真开，见 §恢复）。
// 同步的是元数据，**不含 cookie/登录态**——那些留在本机 persist:flopsbrowser 分区里，不出这台机器。
//
// 凭据来自渲染层的 env.identify（与 executorId 同一注入点）：主进程本身没有用户 token。
let serverSync = { baseUrl: "", token: "" };
// A local-instance close is presentation state, not a shared-tab tombstone.
// Keep it separately so a queued pre-close relay command cannot recreate the
// WebContentsView.  A later explicit /instances/open is accepted only after
// the authoritative list again contains this device.
const locallyClosedSharedTabs = new Map(); // sharedTabId -> generation
const syncDirty = new Set(); // 待上报的 windowId
const syncRemoved = new Set(); // 待删除的 windowId
let syncTimer = null;

const SYNC_DEBOUNCE_MS = 800; // 导航一次会连打 did-start/stop-loading/title-updated 等多枪，必须合并

function syncEnabled() {
  return !!(serverSync.baseUrl && serverSync.token && selfExecutorId);
}

function clearSharedGestureBudget(win) {
  if (!win) return;
  win._sharedGestureBudget = false;
  win._sharedGestureAt = 0;
}

// Minimal account-scope icon guard:
// - Normal same-account tabs (!win._iconScopeRevoked && _ownerIconScopeEpoch === currentEpoch)
//   keep ownership across all standard in-page navigations, links, redirects, and reloads.
// - After an account switch/logout, existing documents are revoked so uncertain-ownership
//   old pages cannot write icons into the new account's cache (webpage behavior and user
//   state are untouched). Re-authorizing a revoked tab only happens on an explicit
//   browser-initiated product navigation/reload/history action (no gesture guessing).
const ICON_PRODUCT_NAV_GRANT_TTL_MS = 10_000;

function canonicalIconNavUrl(rawUrl) {
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) return '';
  try {
    const parsed = new URL(normalized);
    parsed.hash = '';
    return parsed.href;
  } catch {
    return normalized;
  }
}

function exactNavUrl(rawUrl) {
  const normalized = normalizeUrl(rawUrl);
  if (!normalized) return '';
  try {
    return new URL(normalized).href;
  } catch {
    return normalized;
  }
}

function clearIconNavGrants(win) {
  if (!win) return;
  win._iconProductNavGrant = null;
}

function grantIconProductNavigation(win, { expectedUrl = null, source = 'product', ttlMs = ICON_PRODUCT_NAV_GRANT_TTL_MS } = {}) {
  if (!win) return null;
  if (getIconAccountScope() === 'signed-out') {
    win._iconProductNavGrant = null;
    return null;
  }
  const grant = {
    epoch: getIconAccountScopeEpoch(),
    source: String(source || 'product'),
    expectedUrl: expectedUrl ? canonicalIconNavUrl(expectedUrl) : null,
    expiresAt: nowMs() + Math.max(100, Number(ttlMs) || ICON_PRODUCT_NAV_GRANT_TTL_MS),
  };
  win._iconProductNavGrant = grant;
  return grant;
}

function consumeIconProductGrant(win, { url = '', rendererInitiated = false } = {}) {
  if (!win || getIconAccountScope() === 'signed-out') return false;
  const currentEpoch = getIconAccountScopeEpoch();
  const now = nowMs();
  const navUrl = String(url || '');
  if (!navUrl || navUrl.startsWith('about:')) return false;

  const product = win._iconProductNavGrant;
  if (!product) return false;
  if (product.epoch !== currentEpoch || now > product.expiresAt) {
    win._iconProductNavGrant = null;
    return false;
  }
  if (rendererInitiated) return false;
  const targetUrl = canonicalIconNavUrl(navUrl);
  if (product.expectedUrl && product.expectedUrl !== targetUrl) return false;
  win._iconProductNavGrant = null;
  return true;
}

function getActiveRedirectAlias(win, liveUrl) {
  const alias = win?._redirectAlias;
  if (!alias || alias.navSeq !== win._navSeq) return null;
  const cleanLive = publicPageUrl(liveUrl || "");
  if (!cleanLive || isSensitiveCallbackUrl(cleanLive)) return null;
  // Preserve fragment/hash: even a hash-only pushState on a 302 landing page
  // must invalidate the redirect alias so new route titles/icons never overwrite apex.
  if (exactNavUrl(cleanLive) !== exactNavUrl(alias.landingUrl)) return null;
  return alias;
}

function resolveSharedTitlePublishUrl(win, liveUrl) {
  const cleanLive = publicPageUrl(liveUrl || "");
  if (!cleanLive || isSensitiveCallbackUrl(cleanLive)) return "";
  const canonicalUrl = publicPageUrl(win?.sharedCanonicalUrl || "");
  if (!canonicalUrl) return cleanLive;
  if (cleanLive === canonicalUrl || exactNavUrl(cleanLive) === exactNavUrl(canonicalUrl)) {
    return canonicalUrl;
  }
  // Only while the exact committed redirect landing document from canonicalUrl is
  // still active (cleared on any subsequent navigation or path/hash pushState)
  // publish the title under canonicalUrl so the server's canonical_url check accepts it.
  const alias = getActiveRedirectAlias(win, cleanLive);
  if (alias && exactNavUrl(alias.fromUrl) === exactNavUrl(canonicalUrl)) {
    return canonicalUrl;
  }
  return cleanLive;
}

// Single serialized, versioned convergence loop per tab for authoritative shared-tab title sync.
// Guarantees:
//  - At most one in-flight POST /title or GET /shared_tabs reconcile per tab (older responses
//    can never overtake and overwrite a newer title).
//  - Concurrent title updates during a delayed 409 reconcile coalesce and re-sample live
//    (revision, url, title) so the latest valid title always converges instead of being dropped.
//  - Unpublished local routes (canonical_url mismatch) record _sharedTitleNoMatch and stop
//    cleanly without overwriting the old canonical_url or retrying infinitely.
async function runSharedTitleConvergence(win) {
  if (!win || win._sharedTitleRunning) return;
  win._sharedTitleRunning = true;
  try {
    let steps = 0;
    const MAX_STEPS = 6;
    while (win._sharedTitleDirty && steps < MAX_STEPS) {
      win._sharedTitleDirty = false;
      steps += 1;

      if (!win.sharedTabId || !syncEnabled()) return;
      if (win._sharedPublishChain) await win._sharedPublishChain.catch(() => {});

      const wc = win.view?.webContents;
      const scopeEpoch = getIconAccountScopeEpoch();
      if (!wc || wc.isDestroyed?.() || win._iconScopeRevoked || win._ownerIconScopeEpoch !== scopeEpoch) return;

      const navSeq = win._navSeq;
      const sharedTabId = win.sharedTabId;
      const sharedGeneration = Number(win.sharedGeneration || 0);
      const liveUrl = publicPageUrl(wc.getURL() || "");
      const publishUrl = resolveSharedTitlePublishUrl(win, liveUrl);
      const title = String(wc.getTitle() || "").trim();
      const revision = Number(win.sharedCanonicalRevision || 0);
      if (!revision || !publishUrl || !title || title === "about:blank") continue;

      const stillOwned = () => !wc.isDestroyed?.()
        && !win._iconScopeRevoked
        && win._ownerIconScopeEpoch === scopeEpoch
        && getIconAccountScopeEpoch() === scopeEpoch
        && win.sharedTabId === sharedTabId
        && Number(win.sharedGeneration || 0) === sharedGeneration;

      const base = serverSync.baseUrl.replace(/\/+$/, "");
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` };
      const res = await businessFetch(`${base}/api/cobrowser/shared_tabs/title`, {
        method: "POST", headers,
        body: JSON.stringify({ shared_tab_id: sharedTabId, generation: sharedGeneration,
          canonical_revision: revision, url: publishUrl, title }),
        signal: AbortSignal.timeout(4000),
      });
      if (!stillOwned()) return;

      if (res && res.ok) {
        win._sharedTitleNoMatch = null;
        // If nothing actually changed while POST was in flight, avoid redundant duplicate POSTs.
        if (win._sharedTitleDirty) {
          const curUrl = publicPageUrl(wc.getURL() || "");
          const curTitle = String(wc.getTitle() || "").trim();
          const curRev = Number(win.sharedCanonicalRevision || 0);
          if (curUrl === liveUrl && curTitle === title && curRev === revision) {
            win._sharedTitleDirty = false;
          }
        }
        continue;
      }

      if (!res || res.status !== 409) return;

      const noMatch = win._sharedTitleNoMatch;
      if (noMatch && noMatch.serverRev === revision && noMatch.liveUrl === liveUrl) {
        win._sharedTitleDirty = false;
        continue;
      }

      // Single serialized reconcile against authoritative server state.
      const listed = await businessFetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(win.ownerConversationId || '')}`, {
        headers: { Authorization: `Bearer ${serverSync.token}` }, signal: AbortSignal.timeout(4000),
      });
      if (!stillOwned()) return;
      const list = listed?.ok ? await listed.json().catch(() => null) : null;
      if (!stillOwned()) return;
      if (win._navSeq !== navSeq) continue;

      const tab = Array.isArray(list?.shared_tabs)
        ? list.shared_tabs.find((x) => x?.shared_tab_id === sharedTabId && Number(x.generation || 0) === sharedGeneration)
        : null;
      if (!tab) return;

      const serverRev = Number(tab.canonical_revision || 0);
      const serverUrl = publicPageUrl(tab.canonical_url || "");
      const localRev = Number(win.sharedCanonicalRevision || 0);
      if (serverRev >= Math.max(revision, localRev) && serverUrl) {
        win.sharedCanonicalRevision = serverRev;
        win.sharedCanonicalUrl = serverUrl;
      }

      // Re-sample latest live state AFTER reconcile so any title updates that arrived
      // while GET /shared_tabs was in flight coalesce and converge on the next step.
      const freshLiveUrl = publicPageUrl(wc.getURL() || "");
      const freshPublishUrl = resolveSharedTitlePublishUrl(win, freshLiveUrl);
      const freshTitle = String(wc.getTitle() || "").trim();
      const freshRev = Number(win.sharedCanonicalRevision || 0);
      const activeServerUrl = publicPageUrl(win.sharedCanonicalUrl || "");

      // Clear any dirty flag raised during reconcile before deciding whether a real change
      // warrants another convergence step (prevents infinite retries on identical 409 state).
      win._sharedTitleDirty = false;
      if (!freshRev || !freshPublishUrl || !freshTitle || freshTitle === "about:blank") continue;
      if (freshPublishUrl !== activeServerUrl) {
        win._sharedTitleNoMatch = { serverRev: freshRev, liveUrl: freshLiveUrl };
        continue;
      }
      win._sharedTitleNoMatch = null;
      if (freshRev !== revision || freshPublishUrl !== publishUrl || freshTitle !== title) {
        win._sharedTitleDirty = true;
      }
    }
  } catch (_e) {
    /* title display falls back locally while offline */
  } finally {
    win._sharedTitleRunning = false;
  }
}

function scheduleSharedTitlePublish(win) {
  if (!win?.sharedTabId || !syncEnabled()) return;
  win._sharedTitleVersion = (win._sharedTitleVersion || 0) + 1;
  win._sharedTitleDirty = true;
  if (win._sharedTitleRunning) return;
  clearTimeout(win._sharedTitleTimer);
  win._sharedTitleTimer = setTimeout(() => {
    win._sharedTitleTimer = null;
    void runSharedTitleConvergence(win);
  }, 180);
  win._sharedTitleTimer.unref?.();
}

function promoteSharedDefaultWindow(win, instanceId = "") {
  if (!win?.sharedTabId) return;
  if (win.special === "newtab") {
    win.special = "";
    win.executorId = selfExecutorId || win.executorId;
    try { win.view?.setBackgroundColor?.("#ffffff"); } catch (_e) {}
  }
  if (instanceId && !win.instanceId) win.instanceId = String(instanceId);
}

async function publishSharedCanonicalFromGesture(win, url) {
  // A single fresh physical gesture authorizes at most one top-level publish.
  // Redirect chains and sensitive auth/OAuth callbacks receive no broadcast
  // and remain local to this device so login sessions stay device-independent.
  if (!win?.sharedTabId || !syncEnabled()) return;
  const allowed = isFreshGestureBudget(win._sharedGestureBudget, win._sharedGestureAt, nowMs(), SHARED_GESTURE_TTL_MS);
  clearSharedGestureBudget(win);
  if (!allowed) return;
  const cleanUrl = publicPageUrl(url || '');
  if (!cleanUrl || !/^https?:/i.test(cleanUrl) || isSensitiveCallbackUrl(cleanUrl)) return;
  const publish = async () => {
    try {
      const base = serverSync.baseUrl.replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${serverSync.token}` };
      const listed = await businessFetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(win.ownerConversationId || '')}`, { headers, signal: AbortSignal.timeout(4000) });
      const list = listed.ok ? await listed.json() : null;
      const tab = Array.isArray(list?.shared_tabs) ? list.shared_tabs.find((x) => x?.shared_tab_id === win.sharedTabId) : null;
      if (!tab || Number(tab.generation || 0) !== Number(win.sharedGeneration || 0)) return;
      if (publicPageUrl(tab.canonical_url || '') === cleanUrl) {
        const serverRev = Number(tab.canonical_revision || 0);
        if (serverRev) {
          win.sharedCanonicalRevision = Math.max(Number(win.sharedCanonicalRevision || 0), serverRev);
          win.sharedCanonicalUrl = String(tab.canonical_url || cleanUrl);
          scheduleSharedTitlePublish(win);
        }
        return;
      }
      const published = await businessFetch(`${base}/api/cobrowser/shared_tabs/navigate`, {
        method: 'POST', headers,
        body: JSON.stringify({ shared_tab_id: win.sharedTabId, generation: tab.generation,
          base_revision: tab.canonical_revision, url: cleanUrl, source: 'explicit', device_id: selfExecutorId }), signal: AbortSignal.timeout(4000),
      });
      // A navigation may still proceed locally when the network is unavailable,
      // but do not make a rejected v2 write indistinguishable from a successful
      // cross-device publication.  URLs deliberately stay out of diagnostics.
      if (!published.ok) console.warn('[shared-tab] canonical publish rejected', { status: published.status, tab: win.sharedTabId });
      else {
        const body = await published.json().catch(() => null);
        const revision = Number(body?.shared_tab?.canonical_revision || 0);
        if (revision) {
          win.sharedCanonicalRevision = Math.max(Number(win.sharedCanonicalRevision || 0), revision);
          win.sharedCanonicalUrl = String(body?.shared_tab?.canonical_url || cleanUrl);
          scheduleSharedTitlePublish(win);
        }
      }
    } catch (_e) { /* navigation is local even if publication races/fails */ }
  };
  win._sharedPublishChain = (win._sharedPublishChain || Promise.resolve()).then(publish, publish);
  return win._sharedPublishChain;
}

async function acceptSharedOpenAfterLocalClose(tabId, generation, conversationId, expectedInstanceId = "") {
  if (Number(locallyClosedSharedTabs.get(tabId) || 0) !== Number(generation || 0)) return { accepted: true, canonicalUrl: "" };
  if (!syncEnabled()) return { accepted: false, canonicalUrl: "" };
  try {
    const base = serverSync.baseUrl.replace(/\/+$/, '');
    const res = await businessFetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(conversationId || '')}`, {
      headers: { Authorization: `Bearer ${serverSync.token}` }, signal: AbortSignal.timeout(4000),
    });
    const data = res.ok ? await res.json() : null;
    const tab = data?.shared_tabs?.find((row) => row?.shared_tab_id === tabId && Number(row.generation || 0) === Number(generation || 0));
    const row = (tab?.instances || []).find((item) => item?.device_id === selfExecutorId);
    if (!row) return { accepted: false, canonicalUrl: "" };
    if (expectedInstanceId && row.instance_id && String(row.instance_id) !== String(expectedInstanceId)) {
      return { accepted: false, canonicalUrl: "" };
    }
    locallyClosedSharedTabs.delete(tabId);
    return { accepted: true, canonicalUrl: String(tab?.canonical_url || "") };
  } catch { return { accepted: false, canonicalUrl: "" }; }
}

/** 全局组（__global__，无对话上下文的调用归到这里）不属于任何对话，不进服务端对话索引。
 *
 *  注意判据是**归属**（有没有 owner 对话），与分区无关 —— 分区改成全机共享后这条依然成立：
 *  服务端记录按对话索引（cobrowser:conv:{uid}:{cid}），UI 与 agent 也只按 conversation_id 查，
 *  一条没有对话的记录进去就是永远查不到的孤儿数据。所以这里不跟着分区一起改。 */
function syncableWindow(win) {
  // Shared-tab v2 is stored through its own contract. Never mirror its local
  // instance into v1 /windows/sync, or a stale legacy client could recreate a
  // device-bound substitute for the shared identity.
  return !!win && !win._localOnly && !win._awaitingSharedClaim && !win.sharedTabId && win.special !== "newtab" && win.ownerConversationId && win.ownerConversationId !== GLOBAL_GROUP;
}

async function claimSharedPopup(win, { foreground }) {
  if (!win || win.sharedTabId || !syncEnabled() || !win.ownerConversationId) return !!win?.sharedTabId;
  if (win._sharedClaimInFlight) return false;
  win._sharedClaimInFlight = true;
  win._sharedClaimMutationId ||= crypto.randomUUID();
  try {
    const base = serverSync.baseUrl.replace(/\/+$/, '');
    const res = await businessFetch(`${base}/api/cobrowser/shared_tabs/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serverSync.token}` }, body: JSON.stringify({ conversation_id: win.ownerConversationId, device_id: selfExecutorId, url: win.requestedUrl || win.url, mutation_id: win._sharedClaimMutationId, select: !!foreground }), signal: AbortSignal.timeout(8000) });
    const body = await res.json(); const tab = body?.shared_tab;
    if (!res.ok || !tab?.shared_tab_id) throw new Error(`shared popup claim rejected (${res.status})`);
    win.sharedTabId = String(tab.shared_tab_id); win.sharedGeneration = Number(tab.generation || 0); win.sharedCanonicalRevision = Number(tab.canonical_revision || 0); win.sharedCanonicalUrl = String(tab.canonical_url || ''); win.instanceId = String((tab.instances || []).find((x) => x.device_id === selfExecutorId)?.instance_id || '');
    win._awaitingSharedClaim = false;
    win._sharedClaimAttempts = 0;
    clearTimeout(win._sharedClaimTimer); win._sharedClaimTimer = null;
    // `/open` already returns the authoritative post-CAS selection. Do not
    // discard it and wait for the independently scheduled user inbox: during
    // that gap the popup view is foreground while the rail still highlights
    // its opener. The renderer applies the same revision guard as inbox/GET.
    const conv = convs.get(groupKeyOf(win.ownerConversationId));
    if (conv && body?.selection && typeof body.selection === 'object') conv._sharedSelection = body.selection;
    // Background popups also change presentation identity (legacy local row ->
    // shared chip). Always publish the transition; cloud selection itself still
    // comes from the authoritative response/inbox stream.
    broadcastConvState(groupKeyOf(win.ownerConversationId));
    scheduleSharedTitlePublish(win);
    return true;
  } catch (error) {
    // A transient offline/5xx response used to strand the guest forever in
    // `_awaitingSharedClaim`: its native view was active, while the old cloud
    // chip stayed selected and the new local row showed the blue agent dot.
    // Retry the exact same mutation id so an ambiguous committed response is
    // idempotent and can never mint another shared identity.
    if (windows.get(win.id) === win && !win.view.webContents.isDestroyed()) {
      const attempt = Math.min(8, Number(win._sharedClaimAttempts || 0) + 1);
      win._sharedClaimAttempts = attempt;
      const delay = Math.min(30000, 250 * (2 ** (attempt - 1)));
      clearTimeout(win._sharedClaimTimer);
      win._sharedClaimTimer = setTimeout(() => {
        win._sharedClaimTimer = null;
        void claimSharedPopup(win, { foreground });
      }, delay);
      win._sharedClaimTimer.unref?.();
      console.warn('[shared-tab] popup claim retry scheduled', { windowId: win.id, attempt, delay, error: String(error?.message || error) });
    }
    return false;
  } finally {
    win._sharedClaimInFlight = false;
  }
}

// A native OpenURLFromTab callback can run before the originating Cmd-click's
// mouse/key release. Publishing the shared identity in that interval inserts a
// new React chip underneath the still-live pointer; the release then selects
// that chip through the real cloud-selection path and legitimately foregrounds
// the page. Keep only the metadata publication behind the physical gesture.
// The WebContents already exists (and remains hidden), so this neither delays
// navigation nor changes the foreground-popup path.
function claimBackgroundPopupAfterGesture(win, opener) {
  const beganAt = nowMs();
  const releaseGraceMs = 300;
  const maxWaitMs = 1500;
  const attempt = () => {
    if (windows.get(win.id) !== win || win.view.webContents.isDestroyed()) return;
    const sinceInput = nowMs() - Number(opener?._humanPopupGestureAt || 0);
    const gestureLive = !!opener?._humanMetaDown || !!opener?._humanPointerDown || sinceInput < releaseGraceMs;
    if (gestureLive && nowMs() - beganAt < maxWaitMs) {
      win._backgroundClaimTimer = setTimeout(attempt, 25);
      win._backgroundClaimTimer.unref?.();
      return;
    }
    win._backgroundClaimTimer = null;
    void claimSharedPopup(win, { foreground: false });
  };
  attempt();
}

/** 主进程 session → tab-object 记录。上报的是 **object**（身份 + 归属 + url/title 状态），
 *  不含任何 session 引用：session 是否活着由持有它的进程实时回答（见 windows Map 注释），
 *  落库只会立刻陈旧。window_id 仍带 {executorId} 前缀，保持服务端按执行端索引的能力。 */
function windowRecord(win) {
  return {
    window_id: `${selfExecutorId}:${win.id}`,
    executor_id: selfExecutorId,
    owner_conversation_id: win.ownerConversationId,
    shared_with: Array.from(win.sharedWith || []),
    url: win.url || "",
    title: win.title || "",
    passive: !!win.passive,
    created_at: win.createdAt || 0,
    updated_at: nowMs(),
    insert_after: win._insertion && !win._insertion.before ? win._insertion.anchor : undefined,
    insert_before: win._insertion?.before ? win._insertion.anchor : undefined,
  };
}

function scheduleSync() {
  if (!syncEnabled()) return;
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    void flushSync();
  }, SYNC_DEBOUNCE_MS);
}

function markWindowDirty(wid) {
  const win = getWindow(wid);
  if (!syncableWindow(win)) return;
  syncDirty.add(wid);
  syncRemoved.delete(wid);
  scheduleSync();
}

/** 窗口被显式关闭 → 删服务端记录。**立即上报，不进 800ms 防抖。**
 *
 *  防抖是为了合并「一次导航连打 did-start/stop-loading/page-title-updated 等多枪」这类**高频更新**
 *  （见 SYNC_DEBOUNCE_MS 注释）。而显式关闭是用户动作：低频、且是终态，没有可合并的后续。
 *  拖那 800ms 只会让别的设备晚一拍才看到这个窗口消失——叠加对端 15s 的列表轮询，最坏要等
 *  近 16 秒，观感就是「关掉了还挂在那儿」。
 *
 *  已排队的防抖定时器一并取消：flushSync 会把 dirty 与 removed 一起发走，留着只会多打一次空请求。 */
function markWindowRemoved(wid, ownerConvId) {
  if (!ownerConvId || ownerConvId === GLOBAL_GROUP) return;
  syncDirty.delete(wid);
  syncRemoved.add(wid);
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  void flushSync();
}

async function postSync(payload) {
  if (!syncEnabled()) return null;
  const base = String(serverSync.baseUrl).replace(/\/+$/, "");
  try {
    const res = await businessFetch(`${base}/api/cobrowser/windows/sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` },
      body: JSON.stringify({ executor_id: selfExecutorId, ...payload }),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_e) {
    // 网络抖动/离线：本轮丢弃即可。下一次窗口变化会重新上报，启动期的全量对账也会兜底。
    return null;
  }
}

/** 下行通路（与 postSync 对称）：读该对话在**本执行端**上的 tab-object 记录。
 *
 *  只用于冷路径——「对话当前一个活 session 都没有，但服务端记录说它开过窗口」。带 3s 超时，
 *  拿不到就退回新建，绝不让 agent 的工具调用挂在网络上。返回按最近更新排序。 */
// 负缓存：只缓存「查不到记录」和「查询失败」两种结果。查到记录的情况不必缓存——那一定紧跟着
// 一次恢复，之后对话就有活 session，根本走不回这条冷路径。没有它的话，一个从没开过浏览器的
// 对话里 agent 每条命令都要白等一次网络往返（离线时是满 3 秒超时），非常显眼。
const convRecordsMiss = new Map(); // convId -> 记录此次 miss 的时间戳
const CONV_RECORDS_MISS_TTL_MS = 30 * 1000;

async function fetchConvRecords(convId, { force = false } = {}) {
  if (!syncEnabled()) return [];
  const missAt = convRecordsMiss.get(convId) || 0;
  if (!force && nowMs() - missAt < CONV_RECORDS_MISS_TTL_MS) return [];
  const base = String(serverSync.baseUrl).replace(/\/+$/, "");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  try {
    const res = await businessFetch(`${base}/api/cobrowser/windows?conversation_id=${encodeURIComponent(convId)}`, {
      headers: { Authorization: `Bearer ${serverSync.token}` },
      signal: ac.signal,
    });
    if (!res.ok) {
      convRecordsMiss.set(convId, nowMs());
      return [];
    }
    const data = await res.json();
    const list = Array.isArray(data && data.windows) ? data.windows : [];
    const mine = list
      .filter((w) => !consumedNewtabs(selfExecutorId).has(w?.window_id))
      .filter((w) => w && w.url && (w.special === "newtab" || String(w.executor_id || "") === String(selfExecutorId || "")))
      .sort((a, b) => Number(b.updated_at || 0) - Number(a.updated_at || 0));
    if (mine.length) convRecordsMiss.delete(convId);
    else convRecordsMiss.set(convId, nowMs());
    for (const rec of mine) {
      const live = getWindow(normalizeObjectId(rec.window_id));
      if (!live || !usableRestoreUrl(live.url)) rememberRestoreInfo(rec.window_id, { url: rec.url, title: rec.title, ownerConvId: rec.owner_conversation_id });
    }
    return mine;
  } catch (_e) {
    // 离线/超时也记 miss：否则每条 agent 命令都要白等满 3 秒。
    convRecordsMiss.set(convId, nowMs());
    return [];
  } finally {
    clearTimeout(timer);
  }
}

/** 拉「本执行端名下现存的 window_id 全集」（跨对话）。**对账的输入面。**
 *
 *  与 fetchConvRecords 的分工：那条按对话查、要完整记录去恢复某一个窗口；这条按执行端查、
 *  只要 id，问的是「我手上这些实体，meta 还认哪些」。必须**跨对话**——本机实体分散在多个
 *  对话里，按单个对话查得到的是局部集合，拿它去对账会把别的对话的窗口全判成多余。
 *
 *  **返回 null = 这一轮不可信**（离线/超时/HTTP 失败/返回体不是数组），与「返回空数组」严格
 *  区分：空数组是「meta 说你名下一个窗口都没有」，是一个有效结论；null 是没有结论。
 *  reconcileEntities 见 null 直接跳过这一轮——把两者混同就会在断网时把所有窗口杀光。 */
async function fetchExecutorWindowIds() {
  if (!syncEnabled()) return null;
  const base = String(serverSync.baseUrl).replace(/\/+$/, "");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 5000);
  try {
    const res = await businessFetch(
      `${base}/api/cobrowser/executor_windows?executor_id=${encodeURIComponent(selfExecutorId)}`,
      { headers: { Authorization: `Bearer ${serverSync.token}` }, signal: ac.signal }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.ok === false || !Array.isArray(data.window_ids)) return null;
    return data.window_ids.map((x) => String(x || "")).filter(Boolean);
  } catch (_e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 新建的实体在这段时间内豁免对账（见 reconcileEntities）。 */
const RECONCILE_GRACE_MS = 8000;

/** 实体向 meta 看齐：**meta 里没有的实体，销毁**。60s 一轮（见 maintenance timer）。
 *
 *  这是「标签条 = 对话 meta 的即时投影」这套模型在执行端的那一半。标签的开/关由 UI 直接写
 *  服务端 meta（与本机在不在线无关），本机实体反过来向 meta 看齐：
 *    - **多退**：meta 里没有的实体 → 销毁（就是这个函数）；
 *    - **少补**：meta 里有而本机没有的 → **不在这里补**。补是按需的（用户点影子标签 / agent
 *      引用到它才恢复），批量重开一台机器上所有记录会静默发一堆请求、触发一片登录弹窗。
 *
 *  ── 三道安全门，少一道都会误杀 ──────────────────────────────────────────────
 *  ① **拉取失败直接返回**（ids === null）。断网时「meta 说你没有窗口」这句话根本不成立。
 *  ② **destroy-only，且绝不因空集全删**：这里只按「逐个实体在不在集合里」判，空集合确实会
 *     导致全部销毁——那正是「这个用户在这台机器上的标签全被关掉了」的正确结果。真正要防的是
 *     **假空集**，那由 ① 挡住（拉不到不是空集）。
 *  ③ **两道时序门**，防止杀掉「刚建出来、meta 还没来得及知道」的窗口：
 *     - `_syncedAt > 0`：从没上报成功过的实体（离线期间新建的）不参与对账；
 *     - `_syncedAt < pullStartedAt`：上报发生在这次拉取之后 → 这份快照本来就看不见它；
 *     - `now - createdAt > GRACE`：刚建的实体（防抖 800ms + 网络往返）一律豁免 8 秒。
 *
 *  销毁一律 `forget:false`：**meta 那一份已经没了**（正因如此才走到这里），再 forget 一次
 *  等于对着不存在的记录多发一条删除；更糟的是「unshare 掉最后一个引用」那种情况下会把别人
 *  刚接手的记录删掉。实体的死不该反过来动 meta —— 那是这次改造的核心边界。 */
async function reconcileEntities() {
  if (!syncEnabled()) return;
  const pullStartedAt = nowMs();
  const ids = await fetchExecutorWindowIds();
  if (!ids) return; // 门 ①
  const live = new Set(ids.map((x) => normalizeObjectId(x)).filter(Boolean));
  const now = nowMs();
  for (const [wid, win] of Array.from(windows)) {
    // 全局组（无 owner 对话）的窗口从不上报，meta 里当然没有它——不是"被关掉了"。
    if (!syncableWindow(win) && win.special !== "newtab") continue;
    if (!(win._syncedAt > 0) || win._syncedAt >= pullStartedAt) continue; // 门 ③
    if (now - (win.createdAt || 0) <= RECONCILE_GRACE_MS) continue; // 门 ③
    if (live.has(wid)) continue;
    destroyWindow(wid, { forget: false }); // 门 ②
  }
}

/** 本执行端新开/恢复出窗口时清掉该对话的 miss 标记：下次真需要恢复时不会被负缓存挡住。 */
function invalidateConvRecordsMiss(convId) {
  convRecordsMiss.delete(groupKeyOf(convId));
}

async function flushSync() {
  if (!syncEnabled()) return;
  const upsert = [];
  const upsertIds = [];
  for (const wid of syncDirty) {
    const win = getWindow(wid);
    if (syncableWindow(win)) {
      const anchor = normalizeObjectId(win._insertion?.anchor || '');
      if (pendingNewtabPublications.has(anchor)) { scheduleSync(); continue; }
      upsert.push(windowRecord(win));
      upsertIds.push(wid);
    }
  }
  const removed = Array.from(syncRemoved).map((wid) => `${selfExecutorId}:${wid}`);
  for (const wid of upsertIds) syncDirty.delete(wid);
  syncRemoved.clear();
  if (!upsert.length && !removed.length) return;
  const res = await postSync({ upsert, removed });
  // ACK 回写：**服务端确认收下之后**才记 _syncedAt（postSync 网络失败回 null）。
  // 这是 reconcileEntities 敢按 meta 回收实体的唯一凭据，见 _syncedAt 字段注释。
  if (res && res.ok !== false) {
    const at = nowMs();
    for (const wid of upsertIds) {
      const win = getWindow(wid);
      if (win) {
        win._syncedAt = at;
        broadcastWindowConvs(wid);
      }
    }
  }
}

// 这里曾有一个 reconcileSync（把本机存活窗口整体上报、让服务端清掉本执行端名下多余记录，即
// /windows/sync 的 full_reconcile）。**已删除**，它自始至终没有调用方，而且方向是反的：那是
// 「实体是权威、meta 向实体看齐」，与现在的模型正好相反——meta 才是标签成员关系的权威，实体
// 向它看齐（见 reconcileEntities）。留着一个方向相反的对账原语，早晚有人顺手接上，一接就会把
// 「离线期间在别的设备上开的标签」「本机还没恢复出 session 的影子标签」整批删掉。
// 服务端 replace_executor_windows 及 full_reconcile 分支保留（显式修复场景的入口），只是没有
// 任何执行端代码会去触发它。

// ── 窗口生命周期（资源注册表）─────────────────────────────────────────────────
/** 建一个 session。`id` 用于**把新 session 绑回一个已存在的 object**（恢复影子标签）；
 *  不传则新建 object。直接调用它不做 1:1 检查——请走 ensureSession。 */
/** 网页内容区右键菜单。Electron 的 webContents **默认不弹任何上下文菜单** —— 必须自己监听
 *  context-menu 事件、按 params 拼一个 Menu 再 popup。这里按浏览器习惯给：导航 + 链接/图片 +
 *  编辑（按 editFlags 启停）+ 检查元素。所有动作走 webContents 显式方法，不依赖 role 的焦点推断。 */
function buildPageContextMenu(win, params) {
  const wc = win && win.view && win.view.webContents;
  if (!wc) return null;
  const nav = wc.navigationHistory || null;
  const canBack = nav ? nav.canGoBack() : wc.canGoBack();
  const canFwd = nav ? nav.canGoForward() : wc.canGoForward();
  const ef = params.editFlags || {};
  const linkURL = params.linkURL || "";
  const isImage = params.mediaType === "image" && params.srcURL;
  // accelerator 仅作**右侧快捷键提示**（弹出菜单不注册快捷键，registerAccelerator:false 显式声明）；
  // 实际按键由 Chromium 在页面里处理（Alt+←/→ 导航、Ctrl+C/V/X/A 编辑本就生效），这里只是显示对齐浏览器习惯。
  const t = [
    { label: "后退", accelerator: "Alt+Left", registerAccelerator: false, enabled: !!canBack, click: () => { try { if (!canBack) return; if (win.sharedTabId) { win._sharedGestureBudget = true; win._sharedGestureAt = nowMs(); } grantIconProductNavigation(win, { source: 'back' }); nav ? nav.goBack() : wc.goBack(); } catch (_e) { win._iconProductNavGrant = null; } } },
    { label: "前进", accelerator: "Alt+Right", registerAccelerator: false, enabled: !!canFwd, click: () => { try { if (!canFwd) return; if (win.sharedTabId) { win._sharedGestureBudget = true; win._sharedGestureAt = nowMs(); } grantIconProductNavigation(win, { source: 'forward' }); nav ? nav.goForward() : wc.goForward(); } catch (_e) { win._iconProductNavGrant = null; } } },
    { label: "重新加载", accelerator: "CmdOrCtrl+R", registerAccelerator: false, click: () => reloadPage(win, false) },
    { label: "强制重新加载（忽略缓存）", accelerator: "Shift+CmdOrCtrl+R", registerAccelerator: false, click: () => reloadPage(win, true) },
  ];
  if (params.selectionText) {
    // 内容级引用入口：把选中文字连同多重锚点引用给 AI（browser_tab_selection）。
    t.push({ type: "separator" });
    t.push({ label: "引用选中文字给 AI", click: () => { void quoteSelectionToComposer(win, params); } });
  }
  if (linkURL) {
    t.push({ type: "separator" });
    t.push({
      label: "在新标签页打开链接",
      click: () => {
        try {
          const child = createWindow({ ownerConvId: win.ownerConversationId, url: linkURL, passive: true, suppressLegacySync: true });
          attachWindowToConv(win.ownerConversationId, child.id, { active: true, insertAfter: globalWindowId(win.id) });
          broadcastConvState(groupKeyOf(win.ownerConversationId));
          void claimSharedPopup(child, { foreground: true });
        } catch (_e) {}
      },
    });
    t.push({ label: "复制链接地址", click: async () => { try { await clipboard.writeText(linkURL); } catch (_e) {} } });
  }
  if (isImage) {
    t.push({ type: "separator" });
    t.push({ label: "复制图片", click: () => { try { wc.copyImageAt(params.x, params.y); } catch (_e) {} } });
    t.push({ label: "复制图片地址", click: async () => { try { await clipboard.writeText(params.srcURL); } catch (_e) {} } });
  }
  if (params.isEditable) {
    t.push({ type: "separator" });
    t.push({ label: "剪切", accelerator: "CmdOrCtrl+X", registerAccelerator: false, enabled: !!ef.canCut, click: () => { try { wc.cut(); } catch (_e) {} } });
    t.push({ label: "复制", accelerator: "CmdOrCtrl+C", registerAccelerator: false, enabled: !!ef.canCopy, click: () => { try { wc.copy(); } catch (_e) {} } });
    t.push({ label: "粘贴", accelerator: "CmdOrCtrl+V", registerAccelerator: false, enabled: !!ef.canPaste, click: () => { try { wc.paste(); } catch (_e) {} } });
    t.push({ label: "全选", accelerator: "CmdOrCtrl+A", registerAccelerator: false, enabled: ef.canSelectAll !== false, click: () => { try { wc.selectAll(); } catch (_e) {} } });
  } else if (params.selectionText) {
    t.push({ type: "separator" });
    t.push({ label: "复制", accelerator: "CmdOrCtrl+C", registerAccelerator: false, click: () => { try { wc.copy(); } catch (_e) {} } });
  }
  t.push({ type: "separator" });
  // 检查元素 = 开 devtools 并定位到右键那个元素；下面那条是"只开 devtools"（与 F12 同一个落点）。
  // 两条都留：前者是右键菜单的既有语义，后者让 F12 这件事在菜单里可见（快捷键不写在任何界面上，
  // 用户就只能靠猜）。accelerator 在这里只作显示，不注册（registerAccelerator:false）。
  t.push({ label: "检查元素", accelerator: "CmdOrCtrl+Shift+I", registerAccelerator: false, click: () => { try { wc.inspectElement(params.x || 0, params.y || 0); } catch (_e) {} } });
  t.push({
    // 状态问我们自己：wc.isDevToolsOpened() 对自定义 devtools 宿主恒为 false（见 openWindowDevTools）。
    label: isWindowDevToolsOpen(win) ? "关闭开发者工具" : "开发者工具",
    accelerator: "F12",
    registerAccelerator: false,
    click: () => toggleWindowDevTools(win),
  });
  return Menu.buildFromTemplate(t);
}

function browserPagePreferences(initialZoomFactor = null) {
  const ses = session.fromPartition(BROWSER_PARTITION);
  registerDialogPreload(ses);
  registerAppRegionPreload(ses);
  const startZoom = Number.isFinite(Number(initialZoomFactor)) && Number(initialZoomFactor) > 0
    ? settings.normalizeCobrowserZoom(initialZoomFactor)
    : cobrowserZoom;
  return {
    preload: path.join(__dirname, "..", "bridge", "cobrowserWebApiPreload.js"),
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false, // preserve Blink prompt, including initial empty frames
    sandbox: true,
    disableHtmlFullscreenWindowResize: true,
    backgroundThrottling: true,
    additionalArguments: ["--flops-cobrowser", DIALOG_FLAG],
    // 全机共用一个持久化分区：登录一次，这台机器上所有对话的窗口都认。
    partition: BROWSER_PARTITION,
    // 新建窗口首帧即带目标宿主缩放，避免 isolated 模式下首次加载先 100% 或主窗比例再跳回辅窗缩放。
    zoomFactor: startZoom,
  };
}

function isLiveWebContents(contents) {
  try {
    return !!contents && electronWebContents.fromId(contents.id) === contents && !contents.isDestroyed();
  } catch { return false; }
}

function popupNavigationOptions({ referrer, postBody }) {
  return {
    ...(referrer ? { httpReferrer: referrer } : {}),
    ...(postBody ? {
      postData: postBody.data,
      extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ""}`,
    } : {}),
  };
}

function createWindow({ ownerConvId, url, passive, id: presetId, popupOptions, navigationOptions, recordHistory = true, externalPopupOwner, suppressLegacySync = false, localOnly = false, allowWithoutMain = false,
  sharedTabId = "", sharedGeneration = 0, sharedCanonicalRevision = 0, sharedCanonicalUrl = "", instanceId = "", iconScopeRevoked = false, initialZoomFactor = null }) {
  const passwords = ensurePasswordManager();
  const mainWin = getMainWindow();
  if (!mainWin && !allowWithoutMain) throw new Error("main window not available");

  // window.open supplies a live guest; OpenURLFromTab (Cmd/middle click) does not.
  // Never pass BrowserWindowConstructorOptions wholesale: even an explicitly
  // undefined webContents property makes WebContentsView's type check throw.
  const guest = popupOptions?.webContents;
  if (guest != null && !isLiveWebContents(guest)) throw new Error("invalid popup WebContents");
  const view = new WebContentsView({
    ...(guest ? { webContents: guest } : {}),
    webPreferences: { ...popupOptions?.webPreferences, ...browserPagePreferences(initialZoomFactor) },
  });
  // Native newtab uses the cover's theme color; ordinary transparent documents
  // keep the browser's white default rather than getting black text on dark gray.
  view.setBackgroundColor(normalizeUrl(url) === homePageUrl()
    ? (nativeTheme.shouldUseDarkColors ? '#191919' : '#fafafa') : '#ffffff');

  if (typeof installAppRegionGuard === "function") installAppRegionGuard(view.webContents);
  passwords.bind(view.webContents);
  const id = presetId || newWindowObjectId();
  const win = {
    id,
    view,
    debuggerAttached: false,
    executorId: isNewtabId(id) ? "" : selfExecutorId,
    special: isNewtabId(id) ? "newtab" : "",
    ownerConversationId: ownerConvId,
    // v2 shared identity is distinct from this local WebContentsView object.
    // Only metadata is retained here; browser storage remains device-local.
    sharedTabId: String(sharedTabId || ""),
    sharedGeneration: Number(sharedGeneration || 0),
    sharedCanonicalRevision: Number(sharedCanonicalRevision || 0),
    sharedCanonicalUrl: String(sharedCanonicalUrl || ""),
    instanceId: String(instanceId || ""),
    sharedWith: new Set(),
    url: publicPageUrl(normalizeUrl(url)),
    /** 建窗时**请求**的那个地址（url 字段只反映导航后的 wc.getURL()）。
     *
     *  为什么要单独记：下载型链接（target=_blank + Content-Disposition: attachment）会让
     *  Chromium 把导航转成下载、文档停在 about:blank —— 于是 wc.getURL() 是 about:blank，
     *  而**原始地址在系统里再无第二处留存**（元素侧也不给 href）。agent 因此彻底追不回
     *  "刚才那个链接指向哪"。记下来，windowSummary 在 url 为空/about:blank 时兜底暴露它。 */
    requestedUrl: String(url || ""),
    _restoreTarget: usableRestoreUrl(url) ? publicPageUrl(normalizeUrl(url)) : null,
    title: "",
    // One current-document presentation list is derived from Chromium's
    // favicon event plus the preload's theme/manifest/touch-icon discovery.
    faviconUrls: [],
    _faviconEventUrls: [],
    iconCandidates: [],
    iconThemeCandidates: [],
    iconScheme: '',
    // Basic account-scope icon isolation:
    // - _ownerIconScopeEpoch binds the currently committed top-level document.
    // - Account switch/logout revokes existing documents so uncertain-ownership old
    //   pages cannot write into the new account's cache (webpage behavior untouched).
    // - Child popups inherit their opener's icon-cache revocation state.
    // - Explicit browser-initiated product navigation/reload/history actions under
    //   the new account can safely re-authorize via _iconProductNavGrant -> did-navigate.
    _ownerIconScopeEpoch: (iconScopeRevoked || getIconAccountScope() === 'signed-out') ? 0 : getIconAccountScopeEpoch(),
    _iconScopeEpoch: 0,
    _iconScopeRevoked: Boolean(iconScopeRevoked) || getIconAccountScope() === 'signed-out',
    _pendingNavScopeEpoch: 0,
    _pendingNavSeq: 0,
    _iconProductNavGrant: null,
    _pendingRedirectFromUrl: '',
    _redirectAlias: null,
    _faviconHasSchemeMedia: false,
    _iconDocGen: 0,
    passive: !!passive,
    _awaitingSharedClaim: !!suppressLegacySync,
    _localOnly: !!localOnly,
    createdAt: nowMs(),
    // Electron exposes no Chrome PageNode/DiscardEligibilityPolicy. Keep the
    // product-observable subset beside the local session and fail closed when
    // a signal cannot be established.
    _memoryLastUsedAt: memoryLiveNow(),
    _memoryBackgroundSince: memoryLiveNow(),
    _memoryVisible: false,
    _memoryUserEdits: false,
    _memoryFormInteraction: false,
    _memoryUserInteraction: false,
    _memoryDynamicContent: false,
    _memoryBackgroundActivity: false,
    _memoryBackgroundActivityAt: 0,
    _memoryLastAudibleAt: 0,
    _memoryMediaPlaying: 0,
    _memoryActiveDownloads: 0,
    _memoryAgentOperations: 0,
    _memoryReleasing: false,
    _memorySignalsInstalled: false,
    _memoryDocumentSignalsReady: false,
    _memorySignalsReadyObserved: false,
    _memoryInputBeforeSignalReady: false,
    _memoryInspectionFailed: true,
    _memoryInspectionFailure: 'signals-not-installed',
    /** 服务端**确认收下**这条记录的时刻（flushSync 拿到 ACK 才写）。0 = 从未同步成功。
     *
     *  只为一件事存在：reconcileEntities 的准入门。「meta 里没有它」对一个从没上报成功过的窗口
     *  什么都不能说明（离线时刚建的窗口本来就不在 meta 里），只有对上报成功过的窗口，
     *  这句话才等价于「它已经被谁关掉了」。少了这道门，离线新建的窗口会被下一轮对账当场杀掉。 */
    _syncedAt: isNewtabId(id) ? nowMs() : 0,
    lastAgentAt: 0,
    /** 本窗口最近一次 read/query/hover 采样的代数（见 snapshotSeq）。ref 校验的比较基准。 */
    snapshotGen: 0,
    /** 当前挂起的 JS 对话框（alert/confirm/beforeunload），由 CDP 事件维护；无则 null。 */
    pendingDialog: null,
    /** 页面经 window.flops.showDocument 发起、正等查看端裁决的「在 Cocoder 打开本地路径」请求；无则 null。
     *  见 onShowDocumentRequest。与 pendingDialog 同走 dialogWaiters 挂起表 + windowSummary 下发。 */
    pendingShowDocument: null,
    /** showDocument 限流：最近一分钟内的请求时间戳。 */
    _showDocTimes: [],
    /** 最近一次被兜底自动取消的对话框（供 agent 察觉「我以为成功了其实被取消了」）。 */
    lastAutoDismissedDialog: null,
    _dialogHooked: false,
    _pageEnabled: false,
    _pageEnablePromise: null,
    /** 建窗 bootstrap（about:blank → CDP 注册 → 目标 URL，见 bootstrapWindow）的 promise 与完成标记。
     *  bootstrap 未完成前**不许**从外部对这个 wc 直接 loadURL —— 走 requestNavigation。 */
    _bootstrap: null,
    _bootstrapDone: false,
    /** bootstrap 期间被 requestNavigation 记下的地址：注册完成后由 bootstrap 代为发出（替代建窗时的目标）。 */
    _pendingNavUrl: null,
    /** Page.addScriptToEvaluateOnNewDocument 的脚本**全部确认注册**的时刻；0 = 尚未 / 失败。
     *  did-navigate 的兜底补注入据此判断该文档是否已被 CDP 注册覆盖（见 createWindow 里那段监听）。 */
    _newDocScriptsAt: 0,
    /** 最近一次顶层非同文档导航的**发起**时刻（did-start-navigation）。与 _newDocScriptsAt 比较：
     *  发起早于注册完成的导航，其文档可能先于注册创建 → 需要兜底补注入。 */
    _lastNavStartAt: 0,
    /** 顶层非同文档导航的发起计数。bootstrap 用它判断「about:blank 之后有没有别人插进来导航」。 */
    _navSeq: 0,
    /** 注入脚本用它向主进程表明"我是哪个窗口"。每窗一份、随机，避免别的窗口冒名应答。 */
    _dialogNonce: crypto.randomBytes(16).toString("hex"),
    /** agent 预声明策略被就地应答掉的最近一条（供工具返回值留痕）。 */
    lastOverriddenDialog: null,
    /** 弹窗背景板（data:image/jpeg）。只在有挂起弹窗时非空，应答即清。 */
    _dialogStill: null,
    _shown: false,
    /** 内嵌 devtools（我们自建的 WebContentsView）。null = 没开。**开关状态的唯一事实源**——
     *  wc.isDevToolsOpened() 对自定义宿主恒为 false，见 openWindowDevTools。 */
    _devtoolsView: null,
    /** devtools 那一栏的宽度（px）。将来做中缝拖拽就是改这个值 + applyBounds。 */
    _devtoolsWidth: 0,
    /** 退化路径：setDevToolsWebContents 不可用时开的独立 devtools 窗口（我们控制不了它的位置）。 */
    _devtoolsDetached: false,
  };
  const wc = view.webContents;
  // Starts at ordinary window-session creation, before the requested page is
  // bootstrapped. Private views are created by a separate module and never pass here.
  attachConsoleLog(win);
  const externalApps = installExternalAppNavigation(wc, { getHost: () => getAuxPresentation(win.id)?.hostWindow || getMainWindow(),
    getNavigation: () => win.navigation,
    getPresentation: () => {
      const ap = getAuxPresentation(win.id);
      if (ap?.visible && hasArea(ap.bounds)) return { bounds: roundRect(ap.bounds), view };
      const conv = presentingConvForWindow(win.id);
      return conv && !win._castHosted ? { bounds: roundRect(conv.bounds), view } : null;
    },
    allowInternal: target => isDefaultPageWindow(win) && target === homePageUrl() });
  try {
    win.dialogs = installDialogs(wc, {
      changed: pending => {
        win.pendingDialog = pending;
        win._dialogStill = null;
        win._dialogStillReady = false;
        if (pending) {
          // Publish immediately: capture must never gate an answer to a blocked page.
          if (!isAuxHosted(win.id)) {
            try { getMainWindow()?.webContents.focus(); } catch {}
          }
          void captureViewportStill(win).then(still => {
            if (win.pendingDialog?.requestId !== pending.requestId) return;
            win._dialogStill = still;
            win._dialogStillReady = true;
            if (isAuxHosted(win.id)) {
              try { auxHostBridge?.onDialogChanged?.(win.id, pending || null); } catch {}
              applyBounds();
            }
            broadcastWindowConvs(win.id);
          });
        }
        if (isAuxHosted(win.id)) {
          try { auxHostBridge?.onDialogChanged?.(win.id, pending || null); } catch {}
          applyBounds();
        }
        broadcastWindowConvs(win.id);
      },
      answered: record => {
        if (record.reason === 'agent-policy') win.lastOverriddenDialog = record;
        else if (record.reason !== 'answer') win.lastAutoDismissedDialog = record;
      },
    });
  } catch (error) {
    // A rejected runtime must not leave a reusable window without navigation.
    try { wc.close({ waitForBeforeUnload: false }); } catch {}
    throw error;
  }
  windows.set(id, win);
  const memoryHistory = memoryHistoryFor(id);
  if (memoryHistory.lastReleasedAt > memoryHistory.lastRestoredAt) {
    memoryHistory.lastRestoredAt = nowMs();
  }
  pageFirstPaint.track(win);
  htmlFullscreen.track(win);
  proxyRefresh.track(win, { url: String(url || ''), post: !!navigationOptions?.postData });
  win.navigation = createNavigation(wc, {
    externalProtocol: url => classifyExternalUrl(url).kind !== 'web',
    enabled: () => win._bootstrapDone && !isDefaultPageWindow(win),
    // A one-shot retry is allowed only while the exact proxy application
    // generation remains installed. Route/auth changes settle elsewhere.
    automaticRetryKey: () => cobrowserProxy.routingGeneration(),
    onStop: () => cobrowserProxy.markStop(wc),
    changed: state => {
      win.documentLoading = state.loading;
      if (navigationOverlay(state) || state.status === 'cancelled' || state.externalHandoff) {
        pageFirstPaint.cancel(win);
        newtabHandoff.cancel(win);
        win._dialogStill = null;
        if (navigationFailure(state)) stopFrameStream(win);
      } else if (state.status === 'loading' && win._navigationSequence !== state.sequence) {
        pageFirstPaint.cancel(win); pageFirstPaint.track(win);
      }
      win._navigationSequence = state.sequence;
      // State goes only through live normal-tab payloads, never markWindowDirty
      // or restore/history stores. Private controllers have a different callback.
      queueMicrotask(() => { if (!wc.isDestroyed()) { applyBounds(); broadcastWindowConvs(id); } });
    },
  });
  if (externalPopupOwner) win.navigation.ownPopup({ close: () => {
    const opener = windows.get(externalPopupOwner.openerId);
    if (!opener || opener.view.webContents !== externalPopupOwner.opener ||
        !opener.navigation.sameIdentity(externalPopupOwner.document)) return;
    for (const conv of convs.values()) {
      if (conv.activeWindowId === id && conv.windowIds.includes(opener.id)) conv.activeWindowId = opener.id;
      if (conv.agentWindowId === id) conv.agentWindowId = opener.id;
    }
    destroyWindow(id, { forget: true });
  } });
  cobrowserProxy.trackPage(wc, id);
  const refreshIconBytes = (pageUrl, urls) => {
    invalidatePageIcons(pageUrl, urls);
    broadcastIconVariants('reload');
  };
  const reconcileTabIconCandidates = () => {
    const themeUrls = win.iconScheme === (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
      ? win.iconThemeCandidates : [];
    win.faviconUrls = mergeTabIconCandidates(win._faviconEventUrls, themeUrls, win.iconCandidates);
    return win.faviconUrls;
  };
  win.documentLoading = wc.isLoadingMainFrame(); // adopted window.open guests may already be navigating
  // Playback events also fire for silent media. Chromium's audible transition
  // event covers actual sound (including Web Audio), without polling each tab.
  const readAudible = () => !wc.isDestroyed() && wc.isCurrentlyAudible() && !wc.isAudioMuted();
  win.audible = readAudible();
  win._audioConversationId = null;
  let audibleTimer = null;
  const scheduleAudioState = (audibleNow) => {
    if (audibleNow && !win._audioConversationId) {
      // Presentation is only an attribution preference, not a prerequisite:
      // a hidden conversation can start/resume sound without becoming visible.
      const cid = presentingConvKeyForWindow(id) || groupKeyOf(win.ownerConversationId);
      if (cid !== GLOBAL_GROUP) win._audioConversationId = cid;
    }
    clearTimeout(audibleTimer);
    audibleTimer = null;
    const applyAudioState = () => {
      audibleTimer = null;
      if (wc.isDestroyed() || windows.get(id) !== win) return;
      if (audibleNow) {
        win._memoryLastAudibleAt = memoryLiveNow();
        noteMemoryUse(win);
      }
      if (win._audioConversationId) {
        conversationAudioRegistry.report({
          sourceId: `cobrowser:${id}`,
          conversationId: win._audioConversationId,
          audible: audibleNow,
          ownerId: `cobrowser:${id}`,
        });
        // Silence releases the registry's audible contribution, not attribution.
        // Clearing this ID used to strand the next audible transition after a
        // conversation switch: presentingConvKeyForWindow then returns null.
      }
      if (win.audible !== audibleNow) {
        win.audible = audibleNow;
        broadcastWindowConvs(id);
      }
    };
    // Sound starts immediately, including cancelling a pending registry stop.
    // Only silence waits 80ms here to keep the per-tab indicator from flickering.
    if (audibleNow) applyAudioState();
    else audibleTimer = setTimeout(applyAudioState, 80);
  };
  wc.on('audio-state-changed', (event) => {
    // Keep the transition's payload through the debounce; visibility/layout
    // changes must not reassign the source or substitute a later sample.
    scheduleAudioState(Boolean(event?.audible) && !wc.isAudioMuted());
  });
  wc.on('media-started-playing', () => {
    win._memoryMediaPlaying = Math.max(1, Number(win._memoryMediaPlaying || 0) + 1);
    noteMemoryUse(win);
  });
  wc.on('media-paused', () => {
    win._memoryMediaPlaying = Math.max(0, Number(win._memoryMediaPlaying || 0) - 1);
  });
  // Adopted window.open guests may already be audible before listeners attach.
  scheduleAudioState(win.audible);
  dictationTabAudio.register(wc, (muted) => {
    win.dictationMuted = muted;
    scheduleAudioState(readAudible());
    broadcastWindowConvs(id);
  });
  wc.once('destroyed', () => {
    clearTimeout(audibleTimer);
    conversationAudioRegistry.release(`cobrowser:${id}`);
    win._audioConversationId = null;
  });
  wc.on('page-favicon-updated', async (_event, urls) => {
    if (win._bootstrapDone && !win._memoryVisible && !win.documentLoading) {
      win._memoryBackgroundActivity = true;
      win._memoryBackgroundActivityAt = memoryLiveNow();
    }
    const seq = win._navSeq;
    const pageUrl = wc.getURL();
    const request = win._faviconRequest = (win._faviconRequest || 0) + 1;
    const theme = currentIconThemeEpoch();
    const scopeEpoch = getIconAccountScopeEpoch();
    if (getIconAccountScope() === 'signed-out' || win._iconScopeRevoked || win._ownerIconScopeEpoch !== scopeEpoch) return;
    try {
      // Coalesce JS replacing multiple links; invalidate old work at event arrival.
      await new Promise(resolve => setTimeout(resolve, 40));
      if (wc.isDestroyed() || request !== win._faviconRequest || theme !== currentIconThemeEpoch()
          || win._iconScopeRevoked || win._ownerIconScopeEpoch !== scopeEpoch || scopeEpoch !== getIconAccountScopeEpoch()) return;
      const inspected = await inspectFavicons(wc, urls);
      const ranked = inspected?.urls || [];
      const hasSchemeMedia = Boolean(inspected?.hasSchemeMedia);
      if (wc.isDestroyed() || wc.getURL() !== pageUrl || seq !== win._navSeq || request !== win._faviconRequest
          || theme !== currentIconThemeEpoch() || win._iconScopeRevoked
          || win._ownerIconScopeEpoch !== scopeEpoch || scopeEpoch !== getIconAccountScopeEpoch()) return;
      const prevKey = JSON.stringify([win._faviconPageUrl || '', win.faviconUrls || []]);
      win._iconScopeEpoch = scopeEpoch;
      win._faviconHasSchemeMedia = Boolean(win._faviconHasSchemeMedia || hasSchemeMedia);
      if (win._faviconHasSchemeMedia) {
        markPageThemeScoped(pageUrl, nativeTheme.shouldUseDarkColors ? 'dark' : 'light', scopeEpoch);
      }
      win._faviconEventUrls = ranked;
      reconcileTabIconCandidates();
      win._faviconPageUrl = pageUrl;
      if (JSON.stringify([pageUrl, win.faviconUrls || []]) !== prevKey) win._iconDocGen = (win._iconDocGen || 0) + 1;
      rememberRestoreInfo(win.id, { url: publicPageUrl(pageUrl), title: win.title, faviconUrls: win.faviconUrls, ownerConvId: win.ownerConversationId });
      broadcastWindowConvs(id);
      refreshIconBytes(pageUrl, win.faviconUrls);
    } catch { /* navigation/destruction or unavailable icons: silent fallback */ }
  });
  // Local home document only; neither websites nor subframes can read the collection.
  wc.ipc.handle("browser:homeBookmarks", (event, action, url) => {
    if (event.senderFrame !== wc.mainFrame || wc.getURL() !== homePageUrl()) return null;
    if (action === "cache") return { bookmarks: bookmarkManager.readCache() };
    if (action === "icon") return iconAsset(url);
    if (action === "list") return bookmarkManager.list();
    if (action === "open" && safeIconUrl(url)) {
      const child = openFromNewtab(win, url);
      getMainWindow()?.webContents?.send("browser:bookmark-opened", { groupKey: groupKeyOf(win.ownerConversationId), windowId: child.id });
      return { ok: true };
    }
    return null;
  });
  wc.ipc.on("browser:pageIcons", (event, data) => {
    if (event.senderFrame !== wc.mainFrame || data?.pageUrl !== wc.getURL() || !Array.isArray(data.urls)) return;
    const scopeEpoch = getIconAccountScopeEpoch();
    if (getIconAccountScope() === 'signed-out' || win._iconScopeRevoked || win._ownerIconScopeEpoch !== scopeEpoch) return;
    const urls = [...new Set(data.urls.slice(0, 12).map(safeIconUrl).filter(Boolean))];
    const themeUrls = [...new Set((Array.isArray(data.themeUrls) ? data.themeUrls : []).slice(0, 12).map(safeIconUrl).filter(Boolean))];
    const scheme = data.scheme === 'dark' ? 'dark' : 'light';
    if (scheme !== (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')) return;
    if (data.hasSchemeMedia || themeUrls.length > 0) {
      win._faviconHasSchemeMedia = true;
      markPageThemeScoped(data.pageUrl, scheme, scopeEpoch);
    }
    rememberVariants(data.pageUrl, urls, themeUrls, scheme, scopeEpoch);
    if (win._iconScopeEpoch === scopeEpoch
        && win._faviconPageUrl === data.pageUrl
        && JSON.stringify([urls, themeUrls, scheme]) === JSON.stringify([win.iconCandidates || [], win.iconThemeCandidates || [], win.iconScheme])) return;
    const prevKey = JSON.stringify([win._faviconPageUrl || '', win.faviconUrls || []]);
    const refreshVariants = themeUrls.length > 0 || win.iconThemeCandidates?.length > 0;
    win._iconScopeEpoch = scopeEpoch;
    win._faviconPageUrl = data.pageUrl;
    win.iconCandidates = urls;
    win.iconThemeCandidates = themeUrls;
    win.iconScheme = scheme;
    reconcileTabIconCandidates();
    if (JSON.stringify([data.pageUrl, win.faviconUrls || []]) !== prevKey) win._iconDocGen = (win._iconDocGen || 0) + 1;
    if (refreshVariants) broadcastIconVariants('variants');
    broadcastWindowConvs(id);
    markWindowDirty(id);
    if (chromeView.page?.url === data.pageUrl) chromeView.page = { ...chromeView.page, iconCandidates: urls };
    if (chromeView.mode === "bookmark") sendChromePresent();
  });
  // about:blank popups inherit the opener's preferences, ignoring override flags.
  // Ask by sender identity, not a popup-only flag. Playback state is sampled at
  // document start too: a foreground module awaiting play() must not deadlock
  // waiting for dom-ready to release its promise.
  wc.ipc.on("browser:popupScripts", (event) => {
    const top = event.senderFrame === wc.mainFrame;
    const sources = [];
    if (!presentingConvForWindow(win.id) && !getAuxPresentation(win.id)?.presented && !win._frameStream) sources.push(DEFER_PLAYBACK_JS);
    // Discovery is public; method execution retains its own origin/scope checks.
    const webApi = top && !!originOfUrl(event.senderFrame.url);
    const zoomFactor = effectiveZoomForWindow(win);
    event.returnValue = {
      isolated: newDocumentScripts(win).join(";\n"),
      source: sources.join(";\n"),
      webApi: webApi ? WEB_API_JS(win._dialogNonce) : "",
      zoomFactor,
    };
  });
  try {
    wc.debugger.on("detach", () => {
      win.debuggerAttached = false;
      win._pageEnabled = false;
      win._pageEnablePromise = null;
      // 会话没了，addScriptToEvaluateOnNewDocument 的注册也随之作废：之后的新文档只能靠
      // did-navigate 兜底补注入（见 injectNewDocumentScriptsLate），把「已注册」标记清掉让它接管。
      win._newDocScriptsAt = 0;
      win._memorySignalsInstalled = false;
      win._memoryDocumentSignalsReady = false;
      setMemoryInspectionFailure(win, 'debugger-detached');
      // Dialog ownership is independent of CDP; keep pending native replies.
      abortDialogWaiters(win.id); // asynchronous showDocument requests only
    });
  } catch (_e) {}

  wc.on("destroyed", () => { externalRequests.abort(win.id, true); externalWaits.abort(win.id, true); });
  wc.on("render-process-gone", () => {
    externalRequests.abort(win.id, true);
    externalWaits.abort(win.id, true);
    win.documentLoading = false;
    broadcastWindowConvs(id);
  });

  // 被动窗口：站点 window.open / target=_blank → 不弹独立 OS 窗口，纳入注册表作为“被动窗口”，
  // 客观归属本机，主观第一归属沿用父窗的 owner 对话；挂进窗口列，按 disposition 决定是否前台。
  try {
    wc.setWindowOpenHandler((details) => {
      try {
        if (externalApps.windowOpen(details)) return { action: "deny" };
        const { url: openUrl } = details;
        if ((!getMainWindow() && !isAuxHosted(win.id)) || wc.isDestroyed()) return { action: "deny" };
        if (isDefaultPageWindow(win) && openUrl && openUrl !== "about:blank") {
          // The local home replica is consumed; preserve that explicit search path.
          openFromNewtab(win, openUrl);
          return { action: "deny" };
        }
        const ownerKey = groupKeyOf(win.ownerConversationId);
        // A physical click wins over the agent timing heuristic. Without this,
        // Cmd-click during an agent command is attributed to the agent; its
        // background popup advances agentWindowId and follow mode later puts
        // that WebContentsView on screen even though Chromium requested a
        // background-tab disposition.
        const background = details.disposition === "background-tab";
        const physicalGesture = nowMs() - Number(win._humanPopupGestureAt || 0) < HUMAN_POPUP_GESTURE_GRACE_MS;
        // Chromium's background disposition is itself authoritative: neither a
        // human nor an agent Cmd/middle-click may advance the presented or
        // agent pointer and later be pulled foreground by follow mode.
        const origin = background || physicalGesture ? "user" : agentJustActed(convs.get(ownerKey)) ? "agent" : "user";
        recordPresentation(ownerKey, 'popup-request', {
          wid: win.id,
          disposition: details.disposition || 'default',
          background,
          physicalGesture,
          origin,
          metaDown: !!win._humanMetaDown,
          controlDown: !!win._humanControlDown,
          pointerDown: !!win._humanPointerDown,
        });
        const openerDocument = win.navigation.identity();
        const inheritExternalInput = externalApps.popupInput();
        // Child popups inherit their opener document's icon-cache permission so a
        // revoked old-account page cannot write icons into the new account via window.open.
        const openerIconRevoked = Boolean(win._iconScopeRevoked) || win._ownerIconScopeEpoch !== getIconAccountScopeEpoch();
        return {
          action: "allow",
          outlivesOpener: true,
          overrideBrowserWindowOptions: { webPreferences: browserPagePreferences() },
          createWindow: (options) => {
            let child;
            let guest;
            try {
              guest = options?.webContents;
              child = createWindow({
                ownerConvId: win.ownerConversationId,
                url: openUrl || "about:blank",
                passive: true,
                popupOptions: options,
                externalPopupOwner: { openerId: win.id, opener: wc, document: openerDocument },
                navigationOptions: popupNavigationOptions(details),
                recordHistory: win.recordHistory !== false,
                suppressLegacySync: true,
                allowWithoutMain: isAuxHosted(win.id),
                iconScopeRevoked: openerIconRevoked,
              });
              recordPresentation(ownerKey, 'popup-native-created', {
                wid: win.id,
                childId: child.id,
                disposition: details.disposition || 'default',
                background,
                physicalGesture,
                origin,
              });
              child._historySource = origin;
              child._popupOrigin = origin;
              child._backgroundPopup = background;
              // Cmd/middle-click requests a background tab: keep the user's
              // current view selected. Foreground agent popups still advance
              // its own pointer; follow mode independently decides visibility.
              const active = origin === "agent" || !background;
              attachWindowToConv(win.ownerConversationId, child.id, { active, origin, insertAfter: globalWindowId(win.id) });
              if (isAuxHosted(win.id)) {
                try { auxHostBridge?.onAuxPopupCreated?.(win.id, child.id, win.ownerConversationId, { foreground: active }); } catch (_e) {}
              }
              if (background) {
                // OpenURLFromTab (a plain link Cmd/middle-click, unlike a
                // target=_blank guest) makes the adopted WebContentsView
                // visible once more after createWindow returns. Reassert the
                // registry's selected-view layout on the next main-loop turn,
                // before the compositor can present that background page over
                // the still-selected opener.
                child.view.setVisible(false);
                pageBounds(child, hiddenBoundsFor(child), "background-popup-create");
                const enforceHidden = () => setImmediate(() => {
                  if (windows.get(child.id) !== child || child.view.webContents.isDestroyed() || !child._backgroundPopup) return;
                  child.view.setVisible(false);
                  pageBounds(child, hiddenBoundsFor(child), "background-popup-lifecycle");
                  applyBounds();
                });
                for (const event of ["did-start-loading", "dom-ready", "did-finish-load"]) child.view.webContents.on(event, enforceHidden);
                enforceHidden();
              }
              recordPresentation(ownerKey, 'popup-attached', {
                wid: win.id,
                childId: child.id,
                disposition: details.disposition || 'default',
                background,
                physicalGesture,
                origin,
              });
              broadcastConvState(ownerKey);
              inheritExternalInput(child.view.webContents);
              if (background) claimBackgroundPopupAfterGesture(child, win);
              else void claimSharedPopup(child, { foreground: active });
              return child.view.webContents;
            } catch (error) {
              console.warn("[browser] popup creation failed", error?.message || "unknown error");
              setImmediate(() => {
                try {
                  if (child) destroyWindow(child.id, { forget: true });
                  else if (isLiveWebContents(guest)) guest.close();
                } catch {}
              });
              // A createWindow callback cannot return {action:'deny'}. Electron
              // requires the identical guest when one exists, then installs lifecycle
              // listeners on it. Return it and defer close until that work completes.
              if (isLiveWebContents(guest)) {
                return guest;
              }
              // Electron 40's no-guest branch does not inspect the return value.
              return undefined;
            }
          },
        };
      } catch (error) {
        console.warn("[browser] popup request rejected", error?.message || "unknown error");
        return { action: "deny" };
      }
    });
  } catch (_e) {}

  // Legacy default-page replicas never acquire a device-owned URL. A v2
  // shared default page is different: it is a real local instance whose
  // identity survives its first navigation.
  wc.on("will-navigate", (event, nextUrl) => {
    if (!isDefaultPageWindow(win) || win.sharedTabId) {
      if (!event.defaultPrevented) {
        if (win.sharedTabId) win.requestedUrl = String(nextUrl || "");
        void publishSharedCanonicalFromGesture(win, nextUrl);
      }
      return;
    }
    if (event.defaultPrevented || normalizeUrl(nextUrl) === homePageUrl()) return;
    event.preventDefault();
    if (externalApps.windowOpen({ url: nextUrl })) return;
    openFromNewtab(win, nextUrl);
  });

  const onNav = ({ skipZoom = false } = {}) => {
    if (navigationFailure(win.navigation?.snapshot())) { broadcastWindowConvs(id); return; }
    try {
      const nextUrl = publicPageUrl(wc.getURL() || "");
      if (!pendingRestorePresentation(win, nextUrl)) {
        win.url = nextUrl;
        const nextTitle = wc.getTitle();
        win.title = nextTitle && nextTitle !== 'about:blank' ? nextTitle : win.title || '';
        if (!isBlankPage(nextUrl)) win._restoreTarget = null;
        rememberRestoreInfo(win.id, { url: win.url, title: win.title, ownerConvId: win.ownerConversationId, faviconUrls: win.faviconUrls });
      }
    } catch (_e) {}
    // 每次导航提交后重设 zoom：Electron 的 zoom 按 origin 存，跨 origin 会回默认（100%）。
    // 注意：不能在导航尚未提交的 did-start-loading / did-start-navigation 期间调 setZoomFactor ——
    // Electron 45 合成器在 pending 导航期收到 setZoomFactor 会把当前可见旧页面瞬间弹回 100% 直到新文档首绘；
    // 文档首帧缩放由 webPreferences.zoomFactor + preload webFrame.setZoomFactor 同步锁住，提交后由这里兜底。
    if (!skipZoom) applyZoom(win);
    // 设备模拟同理，而且还多一层：devtools 前端连着同一个 target，它自己那套设备模式是关的，
    // 页面一重载它就会把 metrics 覆盖清掉（实测：重载后 dpr 从 3 掉回 2）。所以每次导航补一遍。
    if (win._deviceEmulation) reapplyDeviceEmulation(win);
    broadcastWindowConvs(id);
    markWindowDirty(id); // 防抖合并后上报（一次导航会连打多个事件）
  };
  // Local-only fields: never add history entries to tab metadata or relay payloads.
  win._historySource ||= historyContext.getStore()?.origin || 'user';
  // Future private sessions set this false BEFORE navigation/binding.
  win.recordHistory = recordHistory && !!wc.session.getStoragePath();
  const humanInput = (event, input) => {
    noteMemoryUse(win);
    if (!win._memorySignalsReadyObserved) win._memoryInputBeforeSignalReady = true;
    const type = String(input?.type || event?.type || '');
    const key = String(input?.key || '');
    const expectedAgentMouse = matchesExpectedAgentMouse(win._agentExpectedMouse, type, input);
    // Electron observes top-level keyboard/mouse input even if the isolated
    // binding is unavailable. Treat both human and automated page input as
    // potentially stateful; Agent activity can leave SPA state behind too.
    win._memoryUserInteraction = true;
    if (expectedAgentMouse) return;
    win._humanInputEpoch = Number(win._humanInputEpoch || 0) + 1;
    if (!agentJustActed(convs.get(groupKeyOf(win.ownerConversationId)))) win._historySource = 'user';
    // One-shot only: link-click/Enter can publish its immediate destination,
    // but the automatic redirect sequence which follows cannot overwrite it.
    if (type === 'keyDown' && key === 'Meta') win._humanMetaDown = true;
    if (type === 'keyUp' && key === 'Meta') win._humanMetaDown = false;
    if (type === 'keyDown' && key === 'Control') win._humanControlDown = true;
    if (type === 'keyUp' && key === 'Control') win._humanControlDown = false;
    if (type === 'mouseDown') win._humanPointerDown = true;
    if (type === 'mouseUp') win._humanPointerDown = false;
    if (type === 'mouseDown' || (type === 'keyDown' && (key === 'Enter' || key === 'Meta'))) {
      // Electron's before-mouse/input events precede setWindowOpenHandler for
      // genuine local gestures. CDP agent input does not pass through this
      // hook, so this disambiguates a real Cmd-click from the agent grace
      // window without changing genuine agent popup/follow semantics.
      win._humanPopupGestureAt = nowMs();
      win._sharedGestureBudget = true;
      win._sharedGestureAt = nowMs();
    }
    if (['mouseDown', 'mouseUp'].includes(type) ||
        (['keyDown', 'keyUp'].includes(type) && ['Meta', 'Control', 'Enter'].includes(key))) {
      const modifiers = Array.isArray(input?.modifiers) ? input.modifiers.map(String) : [];
      recordPresentation(groupKeyOf(win.ownerConversationId), 'input', {
        wid: win.id,
        inputType: type,
        key: ['Meta', 'Control', 'Enter'].includes(key) ? key : 'other',
        metaDown: !!win._humanMetaDown || modifiers.includes('meta'),
        controlDown: !!win._humanControlDown || modifiers.includes('control'),
        pointerDown: !!win._humanPointerDown,
      });
    }
  };
  wc.on('before-input-event', humanInput);
  wc.on('before-mouse-event', humanInput);
  wc.on('did-redirect-navigation', (details) => {
    if (details?.isMainFrame === true) clearSharedGestureBudget(win);
  });
  bindHistory(wc, { store: browserHistory, tab: win.id, source: () => win._historySource,
    allowed: () => win.recordHistory !== false && !isDefaultPageWindow(win) && win.navigation.historyAllowed() });
  wc.on("page-title-updated", (_event) => {
    if (win._bootstrapDone && !win._memoryVisible && !win.documentLoading) {
      win._memoryBackgroundActivity = true;
      win._memoryBackgroundActivityAt = memoryLiveNow();
    }
    onNav({ skipZoom: true });
    scheduleSharedTitlePublish(win);
  });
  wc.on("did-navigate", () => onNav());
  // 顶层换了文档：发起 showDocument 的那个页面已经不在了，挂着的请求按中止放行（查看端的卡也随之消失）。
  // 只挂 did-navigate（新文档），同文档的 hash 导航不算。
  wc.on("did-navigate", () => abortShowDocument(win, "navigated"));
  // 注入兜底（见 injectNewDocumentScriptsLate）：记下每次顶层新文档导航的**发起**时刻，提交时与
  // CDP 注册完成时刻比较 —— 发起早于注册的导航，其文档可能在注册之前就创建了（同进程：文档创建
  // 早于注册；跨进程：推测 RFH 在发起时就已挂上 CDP 会话、拿不到之后才注册的脚本），那份文档
  // addScriptToEvaluateOnNewDocument 覆盖不到，只能事后补。判据取「发起」而不是「提交」是刻意
  // 保守：多补一次是幂等空转，漏补一次就是 window.flops 不存在 / 弹原生 alert。
  wc.on("did-start-navigation", (details) => {
    const d = details && typeof details === "object" ? details : {};
    if (d.isMainFrame === false || d.isSameDocument) return;
    win._lastVisualViewportScale = 1;
    // 不在此处调 applyZoom(win)：导航提交前调 setZoomFactor 会触发合成器短暂弹回 100%（见 onNav 注释）。
    resetDocumentMemorySignals(win);
    win._waitNavigating = true;
    externalWaits.abort(win.id);
    if (classifyExternalUrl(d.url).kind !== 'web') return;
    refreshIconBytes(win._faviconPageUrl || win.url, [...(win.faviconUrls || []), ...(win.iconCandidates || [])]);
    // Retain a known icon on reload, not on another document (even same origin).
    try {
      if (!(!win._bootstrapDone && d.url === 'about:blank') && (new URL(d.url).href !== win._faviconPageUrl || !/^https?:/.test(d.url))) {
        win._faviconEventUrls = [];
      }
    } catch { win._faviconEventUrls = []; }
    win.documentLoading = true;
    win.iconCandidates = [];
    win.iconThemeCandidates = [];
    win.iconScheme = '';
    win._faviconHasSchemeMedia = false;
    reconcileTabIconCandidates();
    externalRequests.abort(win.id);
    win._lastNavStartAt = nowMs();
    win._navSeq += 1;
    win._iconDocGen = (win._iconDocGen || 0) + 1;
    win._sharedTitleVersion = (win._sharedTitleVersion || 0) + 1;
    win._sharedTitleNoMatch = null;
    win._redirectAlias = null;
    const startedUrl = publicPageUrl(d.url || '');
    win._pendingRedirectFromUrl = /^https?:$/i.test((() => { try { return new URL(startedUrl).protocol; } catch { return ''; } })())
      ? startedUrl : '';
    // Authorize this top-level navigation only if either:
    //  (a) the currently committed document is ALREADY owned by the current signed-in
    //      account (normal browsing: in-page link clicks, site redirects, reloads), OR
    //  (b) the WebContents was revoked (e.g. leftover old-account page) AND this exact
    //      navigation consumes an explicit browser-initiated product navigation/reload grant.
    const currentEpoch = getIconAccountScopeEpoch();
    const isAboutUrl = String(d.url || '').startsWith('about:');
    if (getIconAccountScope() !== 'signed-out' && !isAboutUrl) {
      const alreadyOwned = !win._iconScopeRevoked && win._ownerIconScopeEpoch === currentEpoch;
      const reauthorized = alreadyOwned
        ? (consumeIconProductGrant(win, { url: d.url, rendererInitiated: !!d.initiator }), true)
        : consumeIconProductGrant(win, { url: d.url, rendererInitiated: !!d.initiator });
      if (reauthorized) {
        win._pendingNavScopeEpoch = currentEpoch;
        win._pendingNavSeq = win._navSeq;
      } else {
        win._pendingNavScopeEpoch = 0;
        win._pendingNavSeq = 0;
      }
    } else {
      win._pendingNavScopeEpoch = 0;
      win._pendingNavSeq = 0;
    }
    broadcastWindowConvs(id);
  });
  wc.on("did-fail-load", (_e, errorCode, _desc, _url, isMainFrame) => {
    if (isMainFrame === true && errorCode !== -3 && !wc.isLoadingMainFrame()) {
      win._pendingNavScopeEpoch = 0;
      win._pendingNavSeq = 0;
    }
  });
  wc.on("did-navigate", (_e, navUrl) => {
    win._waitNavigating = false;
    // Only a top-level document authorized at navigation start AND committed
    // under the current signed-in account re-authorizes a reused WebContents.
    const u = String(navUrl || "");
    const landingUrl = publicPageUrl(u);
    const fromUrl = win._pendingRedirectFromUrl || '';
    win._pendingRedirectFromUrl = '';
    if (fromUrl && landingUrl && !u.startsWith("about:") && !isSensitiveCallbackUrl(landingUrl)
        && canonicalIconNavUrl(fromUrl) !== canonicalIconNavUrl(landingUrl)) {
      win._redirectAlias = { fromUrl, landingUrl, navSeq: win._navSeq };
    } else {
      win._redirectAlias = null;
    }
    const currentEpoch = getIconAccountScopeEpoch();
    if (win._iconProductNavGrant && (win._iconProductNavGrant.epoch !== currentEpoch || nowMs() > win._iconProductNavGrant.expiresAt)) {
      win._iconProductNavGrant = null;
    }
    if (u && !u.startsWith("about:") && getIconAccountScope() !== 'signed-out'
        && win._pendingNavSeq === win._navSeq
        && win._pendingNavScopeEpoch === currentEpoch) {
      win._iconScopeRevoked = false;
      win._ownerIconScopeEpoch = currentEpoch;
      win._iconScopeEpoch = 0;
      win._pendingNavScopeEpoch = 0;
      win._pendingNavSeq = 0;
      win._iconDocGen = (win._iconDocGen || 0) + 1;
      // Re-request icons on committed top-level navigation so BFCache restores
      // (back/forward) re-publish the restored document's <link rel="icon">.
      try { wc.send("browser:requestIcons"); } catch (_e) {}
    } else if (win._pendingNavSeq === win._navSeq) {
      win._pendingNavScopeEpoch = 0;
      win._pendingNavSeq = 0;
    }
    // Once a top-level document commits, any unconsumed gesture budget from
    // the previous document (e.g. a sensitive callback skipped by the gate)
    // must not leak into automatic pushState/replaceState on the new page.
    // Publish first: explicit Chromium history back/forward commits here and
    // do not emit will-navigate. The publisher consumes the one-shot budget
    // synchronously; ordinary clicks already consumed it in will-navigate.
    void publishSharedCanonicalFromGesture(win, navUrl);
    clearSharedGestureBudget(win);
    if (!u || u.startsWith("about:")) return; // about:blank 上没有页面脚本，无需注入
    if (win._newDocScriptsAt > 0 && win._lastNavStartAt >= win._newDocScriptsAt) return; // 注册在先，CDP 已覆盖
    void injectNewDocumentScriptsLate(win, u);
  });
  wc.on("did-navigate-in-page", (_e, navUrl, isMainFrame) => {
    if (isMainFrame) {
      // Same-document navigation is SPA/history state that a URL reload cannot
      // prove it will reconstruct, even when it was triggered programmatically.
      win._memoryDynamicContent = true;
      win._sharedTitleNoMatch = null;
      if (win._redirectAlias && exactNavUrl(navUrl) !== exactNavUrl(win._redirectAlias.landingUrl)) {
        win._redirectAlias = null;
      }
      if (win._iconProductNavGrant && (
        win._iconProductNavGrant.source === 'back'
        || win._iconProductNavGrant.source === 'forward'
        || (win._iconProductNavGrant.expectedUrl && win._iconProductNavGrant.expectedUrl === canonicalIconNavUrl(navUrl))
      )) {
        win._iconProductNavGrant = null;
      }
      const prevExact = exactNavUrl(win._faviconPageUrl || win.url);
      const nextExact = exactNavUrl(navUrl);
      if (nextExact && nextExact !== prevExact) {
        // Same-document route change (path OR hash pushState): bump icon doc
        // generation so stale previous-route IPC requests cannot commit, while
        // keeping current candidates alive for SPAs that keep the same favicon.
        win._iconDocGen = (win._iconDocGen || 0) + 1;
        win._faviconPageUrl = String(navUrl || '');
      }
    }
    onNav();
    if (isMainFrame) void publishSharedCanonicalFromGesture(win, navUrl);
  });
  wc.on("did-navigate-in-page", () => wc.send("browser:requestIcons"));
  wc.on("did-start-loading", () => {
    win.documentLoading = win._bootstrapDone ? !!win.navigation.snapshot().loading : wc.isLoadingMainFrame();
    onNav({ skipZoom: true });
  });
  wc.on("did-stop-loading", () => { if (!wc.isLoadingMainFrame()) win._waitNavigating = false; win.documentLoading = !!win.navigation.snapshot().loading; onNav(); });
  wc.on("did-finish-load", () => { win.documentLoading = !!win.navigation.snapshot().loading; onNav(); scheduleSharedTitlePublish(win); });
  wc.on("dom-ready", () => releasePresentedPlayback(win));
  wc.on("did-frame-finish-load", () => releasePresentedPlayback(win));

  // Chromium reports Ctrl+wheel intent; the renderer owns the menu's zoom ladder.
  // Electron >=44 supports isolated mode: apply page zoom normally, scoped to this
  // webContents. Older runtimes still report wheel intent via zoom-changed.
  // Never make tab creation depend on this optional API.
  if (typeof wc.setZoomMode === "function") wc.setZoomMode("isolated");
  const zoomShortcut = (direction) => {
    if (!["in", "out", "reset"].includes(direction)) return;
    if (typeof isAuxHosted === "function" && isAuxHosted(win.id)) {
      const hostAuxId = auxHostBridge?.getHostAuxId?.(win.id) || "";
      if (hostAuxId) {
        const curZ = getZoomForHost(hostAuxId);
        const nextZ = direction === "reset"
          ? COBROWSER_ZOOM_DEFAULT_VALUE
          : stepCobrowserZoom(curZ, direction === "in" ? 1 : -1);
        setAuxHostZoom(hostAuxId, nextZ);
      }
      return;
    }
    const groupKey = presentingConvKeyForWindow(win.id);
    if (!groupKey) return;
    getMainWindow()?.webContents?.send("browser:zoom-shortcut", { groupKey, windowId: win.id, direction });
  };
  wc.on("zoom-changed", (_event, direction) => zoomShortcut(direction));
  wc.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || !(input.control || input.meta) || input.alt) return;
    const macCommand = process.platform === "darwin" && input.meta && !input.control;
    const physicalZoom = input.code === "Equal" ? "in" : input.code === "Minus" ? "out" : null;
    // The shifted physical keys belong to the DOM bridge, where IME state is available.
    if (macCommand && input.shift && physicalZoom) return;
    const direction = (macCommand && !input.shift && physicalZoom) ||
      (input.key === "0" ? "reset" : ["+", "="].includes(input.key) ? "in" : input.key === "-" ? "out" : null);
    if (!direction) return;
    event.preventDefault();
    zoomShortcut(direction);
  });
  // Chromium's wheel zoom gesture uses Ctrl. The isolated preload adds Command-only
  // wheel support; subframes use the same behavior in an isolated binding.
  wc.on("ipc-message", (_event, channel, direction) => {
    if (channel === "browser:zoom-shortcut") zoomShortcut(direction);
  });

  // F12 / ⌥⌘I / Ctrl+Shift+I → 开这一页的 devtools。
  //
  // **必须走 before-input-event**：网页里的按键默认全被页面自己吃掉，主进程收不到；而这条钩子
  // 在按键交给页面**之前**触发，正是浏览器外壳该有的拦截位置（F12 本就属于外壳，不属于页面）。
  // 目标不用猜——事件来自哪个 webContents，就开哪一页的 devtools。
  wc.on("before-input-event", (event, input) => {
    if (!isDevToolsChord(input)) return;
    event.preventDefault();
    toggleWindowDevTools(win);
  });

  // ⌘R / ⇧⌘R（Ctrl+R / Ctrl+Shift+R / F5 / Ctrl+F5）→ 刷新 / 强制刷新（忽略缓存）**这一页**。
  //
  // 必须拦：不拦，这两下会落到应用菜单的 reload / forceReload role 上，而那两个 role 作用在"焦点所在的
  // BrowserWindow"——即外壳（React UI）自己，整个 Flops 界面被刷掉（实测：焦点在网页 view 里时
  // forceReload role 触发的是外壳的 did-start-loading，网页纹丝不动）。用户在网页里按刷新，意思只可能
  // 是刷这张网页。事件来自哪个 webContents 就刷哪一页，与 F12 同一路。
  wc.on("before-input-event", (event, input) => {
    const chord = reloadChordOf(input);
    if (!chord) return;
    event.preventDefault();
    reloadPage(win, chord.hard);
  });

  // Isolated DOM capture (top preload / frame binding) decides editability synchronously. A
  // before-input-event handler cannot inspect the focused DOM without an async
  // round trip (and preventing first would already break native text editing).
  win._relayPageNavigation = installPageNavigationRelay(wc, () => getMainWindow()?.webContents, {
    shouldRelay: () => !htmlFullscreen.hostFor(win) && !isAuxHosted(win.id),
  });
  win._relayMacWorkspaceKeys = installMacWorkspaceKeyRelay(
    wc,
    () => (isAuxHosted(win.id) ? null : getMainWindow()?.webContents),
    { relayCommandD: true, relayCommandEscape: true },
  );
  win._zoomShortcut = zoomShortcut;

  // 外壳那一侧的同款快捷键（焦点还在 React UI 上时兜底）。挂一次即可，WeakSet 去重。
  ensureShellDevToolsShortcut();
  ensureShellReloadShortcut();

  // 网页内容区右键菜单：Electron 默认不弹，须自己 popup。省略 x/y → 弹在鼠标当前位置
  //（避免把「相对视图」的坐标错当成「相对窗口」坐标）。
  wc.on("context-menu", (_e, params) => {
    try {
      const menu = buildPageContextMenu(win, params);
      const targetWin = getAuxPresentation(win.id)?.hostWindow || getMainWindow();
      if (menu && targetWin && !targetWin.isDestroyed()) menu.popup({ window: targetWin });
    } catch (_e2) {}
  });

  // chrome view（⋮ 菜单 / 设置）开着时用户点回网页 → 页面获焦 → 收起 chrome view。
  // 这是**零注入**的关闭主触发（见 chromeView 注释）：不依赖往页面里塞任何东西。
  wc.on("focus", () => {
    try {
      if (chromeView.visible) hideChromeView("page-focus");
    } catch (_e2) {}
  });

  try {
    view.setVisible(false);
    if (mainWin && !mainWin.isDestroyed()) mountPage(win, mainWin, "create");
    // 新加的子 view 在最顶层，会压住底部遮罩和中缝 —— 标记待重排，下一次 applyBounds 把它们提回去。
    // 中缝这条**必须**提回去：网页现在垫在它底下 2px（见 devtoolsLayout），被网页压住那条线就没了。
    cornerMasks.orderDirty = true;
    splitterView.orderDirty = true;
    deviceBarView.orderDirty = true;
  } catch (e) {
    windows.delete(id);
    setImmediate(() => { try { wc.close(); } catch {} });
    throw e;
  }

  // 首帧就带上全局缩放（about:blank 起就生效；后续导航由 onNav 反复重设）。
  applyZoom(win);

  const target = win.special === "newtab" ? HOME_URL : (url && String(url).trim() ? String(url).trim() : HOME_URL);
  if (guest) {
    // Chromium owns the initial navigation (including about:blank then w.location).
    // Running bootstrapWindow here would overwrite it and break the WindowProxy.
    // Popup navigation cannot wait for asynchronous CDP registration. Its sandbox
    // preload obtains only its own scripts, before page scripts run.
    win._bootstrapDone = true;
    win.navigation.begin(wc.getURL() || target, navigationOptions?.postData ? 'POST' : null);
    ensureDebugger(win);
    win._bootstrap = installNewDocumentScripts(win).catch((e) => {
      console.warn(`[browser] popup script registration failed: ${e.message}`);
    });
  } else {
    win._bootstrap = bootstrapWindow(win, target, navigationOptions);
  }
  // Clear any pending Memory Saver close marker if unload was cancelled or the page navigated on
  // (covering both cross-document navigation and SPA in-page history.pushState/replaceState).
  wc.on("will-prevent-unload", () => {
    win._memoryReleasePendingClose = false;
  });
  wc.on("did-navigate", () => {
    win._memoryReleasePendingClose = false;
  });
  wc.on("did-navigate-in-page", () => {
    win._memoryReleasePendingClose = false;
  });
  // window.close() can destroy native contents outside our tab.close path (both popups and regular tabs).
  // However, if Memory Saver initiated wc.close() and timed out before Chromium finished teardown,
  // this delayed `destroyed` event is a Memory Saver release and MUST use `forget: false` so server
  // v1/v2 records remain restorable as shadow tabs!
  wc.once("destroyed", () => setImmediate(() => {
    if (windows.get(id) !== win) return;
    if (win._memoryReleasing || win._memoryReleasePendingClose) {
      win._memoryReleasePendingClose = false;
      const history = memoryHistoryFor(win.id);
      history.lastReleasedAt = nowMs();
      destroyWindow(id, { forget: false, alreadyClosed: true, memorySaverRelease: true });
      memorySaverStatus.releasedCount += 1;
      memorySaverStatus.lastReleasedAt = history.lastReleasedAt;
      memorySaverStatus.lastReleasedId = win.id;
      return;
    }
    destroyWindow(id, { forget: true, alreadyClosed: true });
  }));
  markWindowDirty(id); // 先登记；url/title 由随后的 onNav 补齐
  return win;
}

// Keep native modified-link gestures out of SPA click/auxclick routers. Some
// sites remember keydown rather than checking the click's modifiers: if focus
// arrived with Command already held, they pushState AND open a native tab.
// will-navigate cannot cancel pushState. Stop only propagation, NOT the default
// action, so Chromium still owns target/referrer/noopener and popup disposition.
// No window.open/history replacement; ordinary clicks and non-links are untouched.
const MODIFIED_LINK_GESTURE_JS = `(() => {
  if (window.__flopsModifiedLinkInstalled) return;
  window.__flopsModifiedLinkInstalled = true;
  const preserveNativeLink = (event) => {
    if (!event.isTrusted || event.defaultPrevented || event.altKey) return;
    const modifiedLeft = event.button === 0 && (event.shiftKey || ${process.platform === "darwin" ? "event.metaKey" : "event.ctrlKey"});
    if (!modifiedLeft && event.button !== 1) return;
    const link = event.composedPath().find(node =>
      node && (node.localName === 'a' || node.localName === 'area') && node.hasAttribute('href'));
    if (!link || link.isContentEditable || link.hasAttribute('download')) return;
    if (link.protocol !== 'http:' && link.protocol !== 'https:') return;
    event.stopImmediatePropagation();
  };
  window.addEventListener('click', preserveNativeLink, true);
  window.addEventListener('auxclick', preserveNativeLink, true);
})();`;

/** Default utilities run in an isolated world. Public API, dialogs and media
 * interception are separately enabled by document-start policy or an action. */
function newDocumentScripts(win) {
  return [MODIFIED_LINK_GESTURE_JS];
}

/** 经 CDP 把脚本注册到「之后创建的每个文档」。**全部确认注册**才返回 true 并记下时刻。
 *
 *  cdpBounded 超时/出错都**不抛**（返回 {__timeout}/{__error}），此前这里的调用一律不看返回值——
 *  注册没落地也照样往下走去 loadURL(目标)，而且一个字不吭。现在按返回值判定并打日志：
 *  注册失败的文档由 did-navigate 的兜底补注入接住（见 injectNewDocumentScriptsLate）。 */
async function installNewDocumentScripts(win) {
  const results = [];
  results.push(await installFrameNavigation((method, params) => cdpBounded(win, method, params, 2000), process.platform === 'darwin'));
  try {
    const memoryResult = await installMemorySaverSignals((method, params) => cdpBounded(win, method, params, 2000));
    results.push(memoryResult);
    win._memorySignalsInstalled = true;
    // A normal window registers before its target document exists. Adopted
    // popups already have a live document, so runImmediately must produce a
    // top-frame ready signal before that current document is trusted. Any input
    // observed before ready keeps the popup fail-closed until its next document.
    if (!win._bootstrapDone) clearMemoryInspectionFailure(win);
    else if (win._memorySignalsReadyObserved && !win._memoryInputBeforeSignalReady) {
      clearMemoryInspectionFailure(win);
      win._memoryDocumentSignalsReady = true;
    } else {
      setMemoryInspectionFailure(win, win._memoryInputBeforeSignalReady
        ? 'interaction-before-signals' : 'current-document-unverified');
    }
  } catch (error) {
    win._memorySignalsInstalled = false;
    win._memoryDocumentSignalsReady = false;
    setMemoryInspectionFailure(win, 'top-signal-install-failed');
    results.push({ __error: String(error?.message || error) });
  }
  // The top-frame sandbox preload installs utilities in Electron world 1001.
  // Subframes retain Blink APIs; navigation capture runs in its own isolated world.
  results.push(await cdpBounded(win, "Page.addScriptToEvaluateOnNewDocument", {
    source: `if (window !== window.top && document.visibilityState === 'hidden') { ${DEFER_PLAYBACK_JS} }`,
  }, 2000));
  const failed = results.filter((r) => !r || r.__timeout || r.__error || !r.identifier);
  if (failed.length) {
    console.warn(
      `[browser] addScriptToEvaluateOnNewDocument on ${win.id}: ${failed.length}/${results.length} not confirmed ` +
        `(${failed.map((r) => (r && (r.__error || (r.__timeout ? "timeout" : "no identifier"))) || "empty").join("; ")}); ` +
        `late injection cannot make memory reclamation eligible`,
    );
    return false;
  }
  win._newDocScriptsAt = nowMs();
  return true;
}

/** 建窗 bootstrap：about:blank → attach → Page.enable → 注册文档脚本 → 目标 URL。
 *
 *  **必须在 loadURL(目标) 之前把脚本注册好**：addScriptToEvaluateOnNewDocument 只对**注册之后创建的
 *  文档**生效（实测：注册晚于加载开始时，那个文档不受保护，页面照样弹原生框）。
 *  而 Page.enable 在**尚未加载任何文档**的 view 上会**永久挂住**（也是实测踩到的），
 *  所以顺序只能是：about:blank → attach → Page.enable → addScript → 目标 URL。三步缺一不可。
 *
 *  **这条链在建窗后是异步跑的，任何人都不能在它跑完之前对这个 wc 发导航。** loadURL 的 promise
 *  一看到主 frame 开始了另一次导航就以 ERR_ABORTED 拒绝 —— 于是 `await loadURL("about:blank")`
 *  抛出、直接跳过整段注册，末尾那句 loadURL(目标) 又把外来那次导航冲掉：结果是**页面没注入且
 *  落到旧地址**。此前 navigate 命令恢复一个已死窗口（ensureSession → createWindow）后紧接着就
 *  直接 loadURL，踩的正是这条（独立探针可稳定复现）。外部导航请走 requestNavigation：
 *  bootstrap 未完成时它只把地址记成 override，由这里在注册完成后**只发一次**导航。
 *
 *  返回的 promise 在目标 URL **已发出**（不是已加载完）时 resolve，永不 reject。 */
async function bootstrapWindow(win, target, navigationOptions) {
  const wc = win.view.webContents;
  let blankAborted = false;
  let navSeqAfterBlank = -1; // about:blank 加载完时的导航计数；-1 = 没走到那一步
  try {
    await wc.loadURL("about:blank");
    navSeqAfterBlank = win._navSeq;
    if (ensureDebugger(win)) {
      await ensureDebuggerReady(win);
      if (!win._pageEnabled) console.warn(`[browser] Page.enable on ${win.id} not confirmed within budget; registering scripts anyway`);
      await installNewDocumentScripts(win);
    } else {
      console.warn(`[browser] debugger attach failed on ${win.id}; page scripts will only be injected late (did-navigate)`);
    }
  } catch (e) {
    // CDP document scripts have a late-injection fallback. JS dialog ownership
    // was installed before navigation and does not depend on this bootstrap.
    const msg = String((e && e.message) || e);
    blankAborted = /ERR_ABORTED/.test(msg);
    if (!wc.isDestroyed()) console.warn(`[browser] bootstrap of ${win.id} interrupted: ${msg}`);
  }
  // 以下到 loadURL 之间不能有 await：requestNavigation 依赖「_bootstrapDone 翻真」与「消费
  // _pendingNavUrl」处在同一个同步段里，否则会漏掉恰好落在中间的那次请求。
  win._bootstrapDone = true;
  const override = win._pendingNavUrl;
  win._pendingNavUrl = null;
  if (wc.isDestroyed()) return;
  let dest = target;
  if (override) {
    dest = override;
    win.requestedUrl = String(override); // 建窗请求的地址已被这次导航替代（见字段注释）
  } else if (blankAborted || (navSeqAfterBlank >= 0 && win._navSeq !== navSeqAfterBlank)) {
    // 有外来的导航插了进来（不经 requestNavigation 的直接 loadURL）：要么打断了 about:blank，
    // 要么落在 about:blank 之后、注册完成之前。那次导航表达的才是最新意图，别再用建窗时的目标
    // 把它冲掉。它的文档由 did-navigate 兜底补注入。
    return;
  }
  try {
    if (isDefaultPageWindow(win)) void wc.loadURL(normalizeUrl(dest), override ? undefined : navigationOptions).catch(() => {});
    else win.navigation.load(normalizeUrl(dest), override ? undefined : navigationOptions);
  } catch (_e) {}
}

function openFromNewtab(win, url, origin = "user", conversationId = win.ownerConversationId) {
  // A v2 shared default page is already the tab identity and its local
  // WebContentsView instance. It deliberately uses the same flops://newtab
  // document as a legacy neutral page, but must never take the legacy
  // replacement path: that would create an untagged child which the renderer
  // later migrates into a second shared identity. Navigate this instance in
  // place instead. The home-page IPC has no dependable browser input event,
  // so count its click as the one explicit navigation publication.  Publish
  // *before* issuing the local load: relying on Chromium's later
  // `will-navigate` loses this path when the privileged home IPC replaces the
  // document without emitting that event. The gesture budget is consumed by
  // the publisher, making the eventual will-navigate (and redirects) a no-op.
  if (win?.sharedTabId) {
    win._sharedGestureBudget = true;
    win._sharedGestureAt = nowMs();
    promoteSharedDefaultWindow(win);
    broadcastWindowConvs(win.id);
    void publishSharedCanonicalFromGesture(win, url);
    void requestNavigation(win, url);
    return win;
  }
  // Several queued clicks can arrive before the home WebContents is destroyed.
  const replacement = win._newtabReplacementId && getWindow(win._newtabReplacementId);
  if (replacement) return replacement;
  if (!selfExecutorId) throw new Error("Local executor identity is required to navigate a default page");
  const child = createWindow({ ownerConvId: conversationId, url, passive: false, recordHistory: win.recordHistory !== false });
  child._historySource = origin === 'agent' ? 'agent' : 'user';
  win._newtabReplacementId = child.id;
  newtabHandoff.begin(win, child);
  // Create first so a creation failure leaves the home page usable. Retire only this replica.
  consumeNewtab(selfExecutorId, globalWindowId(win.id));
  attachWindowToConv(conversationId, child.id, { active: true, origin, insertBefore: globalWindowId(win.id) });
  // The consumed replica stays as a visual cover until the mounted replacement
  // has painted its target document. Metadata ACK does not control this handoff.
  broadcastConvState(conversationId);
  return child;
}

/** 对某窗口发一次导航，**尊重 bootstrap 的顺序**（为什么必须尊重见 bootstrapWindow）。
 *  bootstrap 未完成 → 记成 override，由 bootstrap 在注册完成后代发；返回的 promise 在那次导航
 *  已发出时 resolve。已完成 → 直接 loadURL。两种情况调用方都可以紧接着 waitForIdle。 */

function requestNavigation(win, url, { restore = false } = {}) {
  proxyRefresh.intent(win);
  win._restoreIntent = (win._restoreIntent || 0) + 1;
  if (!restore) win._restoreTarget = null;
  win.requestedUrl = String(url || '');
  if (isDefaultPageWindow(win) && !win.sharedTabId && normalizeUrl(url) !== homePageUrl()) {
    const child = openFromNewtab(win, url);
    return child._bootstrap || Promise.resolve();
  }
  if (win?.sharedTabId && normalizeUrl(url) !== homePageUrl()) {
    promoteSharedDefaultWindow(win);
  }
  grantIconProductNavigation(win, { expectedUrl: url, source: restore ? 'restore' : 'navigate' });
  if (!win._bootstrapDone) {
    win._pendingNavUrl = String(url || "");
    return win._bootstrap || Promise.resolve();
  }
  try {
    win.navigation.load(normalizeUrl(url));
  } catch (_e) {
    win._iconProductNavGrant = null;
  }
  return Promise.resolve();
}

/** 兜底：把新文档脚本**事后**注入到已提交的顶层文档里（主世界 executeJavaScript）。
 *
 *  只在 CDP 注册覆盖不到这份文档时才走到这里（判据见 createWindow 里的 did-navigate 监听）：
 *  注册失败/超时、bootstrap 被外来导航打断、或该导航发起早于注册完成。它比 document-start 晚
 *  （页面 head 里的内联脚本可能已经跑过），所以是安全网而不是主路径 —— 但对「页面启动后再查
 *  window.flops」「稍后才调 confirm」这类常见用法足够。脚本各自幂等，重复注入是空转。 */
async function injectNewDocumentScriptsLate(win, url) {
  const wc = win.view.webContents;
  if (!wc || wc.isDestroyed()) return;
  try {
    await wc.executeJavaScriptInIsolatedWorld(COBROWSER_ISOLATED_WORLD, [{ code: newDocumentScripts(win).join(";\n") }]);
    console.log(`[browser] late-injected page scripts on ${win.id} (${url.slice(0, 120)})`);
  } catch (e) {
    // 特殊文档（chrome-error:// / PDF 查看器等）不接受 executeJavaScript，这些页面本也用不上注入。
    console.warn(`[browser] late injection on ${win.id} failed: ${String((e && e.message) || e)}`);
  }
}

// Only explicit local '+' creates these jobs; normal replica sync never republishes
// shared default pages. Stable IDs make retries safe after an ambiguous timeout.
const pendingNewtabPublications = new Map();
function publishLocalNewtab(win) {
  const job = { win, cancelled: false, attempt: 0, record: null };
  pendingNewtabPublications.set(win.id, job);
  const run = async () => {
    try {
      if (!syncEnabled()) throw Error('offline');
      const base = serverSync.baseUrl.replace(/\/+$/, '');
      const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${serverSync.token}` };
      if (!job.record) {
        // A rapid '+' can anchor on another unpublished default page. Preserve
        // causal publication order without blocking local creation/attachment.
        const parent = pendingNewtabPublications.get(normalizeObjectId(win._insertion?.anchor || ''));
        if (parent && !parent.record && !parent.cancelled) {
          setTimeout(run, 50).unref();
          return;
        }
        const anchor = getWindow(normalizeObjectId(win._insertion?.anchor || ''));
        if (syncableWindow(anchor) && globalWindowId(anchor.id) === win._insertion?.anchor && !anchor._syncedAt) {
          // The current tab may itself be an unpublished popup/replacement.
          // Its normal sync must ACK before a newtab can reference its position.
          markWindowDirty(anchor.id);
          setTimeout(run, 50).unref();
          return;
        }
        const res = await businessFetch(`${base}/api/cobrowser/windows/open`, {
          method: 'POST', headers, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ conversation_id: win.ownerConversationId, url: HOME_URL, window_id: win.id,
            insert_after: win._insertion?.anchor }),
        });
        if (!res.ok) throw Error('publish rejected');
        job.record = (await res.json())?.window;
      }
      const rec = job.record;
      if (rec?.window_id !== win.id || rec?.special !== 'newtab') {
        // Old servers allocate another identity. Clean it up instead of showing
        // duplicate tabs or pretending that the local identity was persisted.
        if (isNewtabId(rec?.window_id)) {
          const closed = await businessFetch(`${base}/api/cobrowser/windows/close`, {
            method: 'POST', headers, signal: AbortSignal.timeout(5000),
            body: JSON.stringify({ conversation_id: win.ownerConversationId, window_id: rec.window_id }),
          });
          if (!closed.ok) throw Error('old server cleanup pending');
        }
        win._metaSyncError = '新标签页尚未同步：请先更新服务端。';
        pendingNewtabPublications.delete(win.id);
        broadcastWindowConvs(win.id);
        return;
      }
      if (job.cancelled) {
        const closed = await businessFetch(`${base}/api/cobrowser/windows/close`, {
          method: 'POST', headers, signal: AbortSignal.timeout(5000),
          body: JSON.stringify({ conversation_id: win.ownerConversationId, window_id: win.id }),
        });
        if (!closed.ok) throw Error('close pending');
      } else {
        win._syncedAt = nowMs();
        win._metaSyncError = '';
        broadcastWindowConvs(win.id);
      }
      pendingNewtabPublications.delete(win.id);
    } catch (_e) {
      win._metaSyncError = '新标签页尚未同步，正在重试。';
      broadcastWindowConvs(win.id);
      setTimeout(run, Math.min(30000, 1000 * 2 ** Math.min(job.attempt++, 5))).unref();
    }
  };
  void run();
}

async function createDefaultSession(ownerConvId, localFirst = false, insertAfter = '', initialZoomFactor = null) {
  // No conversation means no shared tab-object (e.g. standalone bridge probes).
  if (ownerConvId === GLOBAL_GROUP) return createWindow({ ownerConvId, url: "about:blank", passive: false, initialZoomFactor });
  if (localFirst) {
    const win = createWindow({ ownerConvId, url: HOME_URL, passive: false,
      id: `newtab-${crypto.randomBytes(8).toString('hex')}`, initialZoomFactor });
    win._syncedAt = 0;
    if (insertAfter) win._insertion = { anchor: insertAfter, before: false, sequence: ++tabInsertionSequence };
    publishLocalNewtab(win);
    return win;
  }
  if (!syncEnabled()) throw new Error("创建默认页需要连接服务端");
  const res = await businessFetch(`${serverSync.baseUrl.replace(/\/+$/, "")}/api/cobrowser/windows/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` },
    body: JSON.stringify({ conversation_id: ownerConvId, url: HOME_URL, insert_after: insertAfter }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error("创建默认页失败");
  const data = await res.json();
  const rec = data && data.window;
  if (!rec || rec.special !== "newtab" || !isNewtabId(rec.window_id)) {
    throw new Error("服务端尚未支持无设备默认页，请更新服务端");
  }
  return ensureSession(rec.window_id, { ownerConvId, url: HOME_URL });
}

/** **1:1 约束的唯一强制点**：一个 object 同一时刻至多一个活 session。
 *
 *  - 该 object 已有活 session → **复用**，绝不再开一个；
 *  - 没有（进程重启过 / 被 GC / 被关过）→ 用**同一个 object id** 建新 session 回填。
 *
 *  这解决了「两个对话同时点同一个 object 的影子标签」：两边都落到同一个活 session 上，
 *  第二个调用者只是把它 attach 进自己的对话列（多对话共享窗口的既有语义），而不是各开一个。
 *  JS 主进程单线程，且 createWindow 里 id 分配与 windows.set 之间没有 await，
 *  所以这里的 check-then-create 相对事件循环是原子的，不需要额外加锁。
 *
 *  传入 legacy id（旧的进程内自增 win-N）时不可复用作身份：分配新 object id，
 *  换一个新的 object id 重开（旧记录的清理由一次性脚本负责，不在运行时做）。 */

const restoreInfo = new Map();
const pendingRestores = new Map();
const isBlankPage = url => !url || url === 'about:blank';
const usableRestoreUrl = url => !!url && url !== 'about:blank' && url !== HOME_URL && url !== homePageUrl();
function pendingRestorePresentation(win, url) {
  return isBlankPage(url) && (!!win._restoreTarget || (!win._bootstrapDone && usableRestoreUrl(win.requestedUrl)));
}
function rememberRestoreInfo(id, info) {
  if (!usableRestoreUrl(info.url)) return;
  const key = globalWindowId(normalizeObjectId(id));
  const previous = restoreInfo.get(key) || {};
  const old = previous.url === info.url ? previous : {};
  restoreInfo.set(key, { ...old, ...info, title: info.title || old.title || '' });
  if (restoreInfo.size > 1000) restoreInfo.delete(restoreInfo.keys().next().value);
}
function repairBlankSession(win, info) {
  if (!win || win.special === 'newtab' || !usableRestoreUrl(info.url) ||
      !isBlankPage(win.view.webContents.getURL()) || usableRestoreUrl(win.requestedUrl)) return;
  win._restoreTarget = info.url;
  win.url = info.url; win.title = info.title || win.title || '';
  win.requestedUrl = info.url; // claim before awaiting: concurrent repairs become no-ops
  win.documentLoading = true;
  void requestNavigation(win, info.url, { restore: true });
  broadcastWindowConvs(win.id);
}
async function restoreSession(id, info, conversationId) {
  const wid = normalizeObjectId(id);
  // An ordinary tab belongs to exactly one executor. Never clone a remote ID locally.
  if (String(id).includes(':') && !isNewtabId(wid) && String(id) !== globalWindowId(wid)) throw Error('Restore must be routed to the owning executor');
  const alive = getWindow(wid);
  const intent = alive?._restoreIntent || 0;
  const cached = restoreInfo.get(globalWindowId(wid)) || {};
  let picked = { ...cached, ...info, url: usableRestoreUrl(info.url) ? info.url : cached.url || info.url };
  if (!usableRestoreUrl(picked.url) && picked.url !== HOME_URL && !isNewtabId(wid) &&
      (!alive || isBlankPage(alive.view.webContents.getURL()))) {
    if (pendingRestores.has(wid)) return pendingRestores.get(wid).promise;
    const job = { cancelled: false };
    const task = (async () => {
      const records = await fetchConvRecords(conversationId, { force: true });
      const rec = records.find(r => normalizeObjectId(r.window_id) === wid);
      if (rec) picked = { ...picked, url: rec.url, title: rec.title, ownerConvId: rec.owner_conversation_id || picked.ownerConvId };
      // A later user navigation/close always wins over delayed metadata.
      if (job.cancelled) return null;
      if (getWindow(wid) !== alive || (alive && (alive._restoreIntent || 0) !== intent)) return getWindow(wid);
      return ensureSession(id, picked);
    })();
    job.promise = task; pendingRestores.set(wid, job);
    if (alive) { alive._restoreLookup = task; broadcastWindowConvs(wid); }
    try { return await task; } finally { pendingRestores.delete(wid); if (alive) { alive._restoreLookup = null; broadcastWindowConvs(wid); } }
  }
  return ensureSession(id, picked);
}

function ensureSession(rawObjectId, { ownerConvId, url, passive = false, title = '', faviconUrls,
  sharedTabId = '', sharedGeneration = 0, sharedCanonicalRevision = 0, sharedCanonicalUrl = '', instanceId = '', localOnly = false, initialZoomFactor = null } = {}) {
  pruneDeadWindows();
  const objId = normalizeObjectId(rawObjectId);
  if (objId && consumedNewtabs(selfExecutorId).has(globalWindowId(objId))) {
    throw new Error("This default page was already consumed on this device; open a new tab instead");
  }
  if (objId && !isLegacyWindowId(objId)) {
    const alive = getWindow(objId);
    const cached = restoreInfo.get(globalWindowId(objId)) || {};
    const info = { ownerConvId: cached.ownerConvId || ownerConvId, url: usableRestoreUrl(url) || isNewtabId(objId) ? url : cached.url || url, title: title || cached.title || '', faviconUrls: faviconUrls || (cached.url === url ? cached.faviconUrls : []) };
    rememberRestoreInfo(objId, info);
    if (alive) { repairBlankSession(alive, info); return alive; }
    const win = createWindow({ ownerConvId: info.ownerConvId, url: info.url, passive, id: objId,
      sharedTabId, sharedGeneration, sharedCanonicalRevision, sharedCanonicalUrl, instanceId, initialZoomFactor });
    win.title = info.title; win._faviconEventUrls = info.faviconUrls || []; win.faviconUrls = info.faviconUrls || []; win._restoreEligible = true;
    win._iconScopeEpoch = info.faviconUrls?.length && getIconAccountScope() !== 'signed-out' ? getIconAccountScopeEpoch() : 0;
    win._faviconPageUrl = info.url;
    return win;
  }
  // legacy id（早期的进程内自增 win-N）：不可复用作 object 身份，分配一个新的。
  // 这里**不做任何服务端清理** —— legacy 记录由一次性脚本
  // backend/scripts/purge_legacy_cobrowser.py 统一清掉，代码里不留常驻清理机制。
  return createWindow({ ownerConvId, url, passive, localOnly, initialZoomFactor });
}

/** 把窗口挂进某对话（owner 或 share）；asShare=false 由调用语义决定（owner 打开 vs 引用）。
 *
 *  `active:true` 的落点按 **origin** 分岔 —— 这是「视图跟随 agent」开关的两个落点之一：
 *   - `user`（人点＋/点标签/右键新标签/切设备/远端中继输入）→ 视图与 agent 指针**一起**走。
 *     人的手势永远抢前台，**不受跟随开关影响**；agent 的默认目标跟着人走也是旧行为
 *     （那时两者本就是同一个字段）。
 *   - `agent` → **只动 agent 指针**，不碰用户视图。视图要不要跟过去，由 execCommand 末尾
 *     按 conv.followAgent 统一决定（见那里的注释）—— 分散在每个 attach 点各判一次跟随，
 *     必然漏掉只读命令那一半（read/query/screenshot 根本不走这里）。
 *
 *  `|| !conv.activeWindowId` 兜底对两种 origin 都保留：视图一个窗口都没有（空态）时，
 *  显示 agent 刚开的那个是净收益 —— 没有任何"正在看的页面"会被跳走。 */
function attachWindowToConv(cid, wid, { active = false, origin = "user", insertAfter = '', insertBefore = '' } = {}) {
  const gkey = groupKeyOf(cid);
  const conv = getConv(gkey);
  const win = getWindow(wid);
  if (!win) return false;
  if (!conv.windowIds.includes(wid)) {
    const anchor = insertBefore || insertAfter;
    const at = conv.windowIds.indexOf(normalizeObjectId(anchor));
    const previous = at > 0 ? globalWindowId(conv.windowIds[at - 1]) : '';
    const next = at >= 0 && at + 1 < conv.windowIds.length ? globalWindowId(conv.windowIds[at + 1]) : '';
    conv.windowIds = insertRelative(conv.windowIds, wid, normalizeObjectId(anchor), !!insertBefore);
    if (anchor && !win._insertion) win._insertion = { anchor, before: !!insertBefore, previous, next, sequence: ++tabInsertionSequence };
  }
  if (win.ownerConversationId !== gkey) win.sharedWith.add(gkey);
  if (!conv._closingIds?.has(wid) && (active || !conv.activeWindowId)) {
    if (origin === "agent") {
      conv.agentWindowId = wid;
      if (!conv.activeWindowId) {
        conv.activeWindowId = wid;
        conv._presentationSource = "follow";
        conv._presentationSeq = (conv._presentationSeq || 0) + 1;
      }
    } else {
      conv.activeWindowId = wid;
      conv._presentationSource = "user";
      // 人的手势也把 agent 的默认目标带过去（旧行为：那时两者本就是同一个字段）—— 于是用户
      // 打开一个标签再说「读一下这一页」时，不带 window_id 的命令落在他看的那一页上。
      // **但 agent 正在动手时不动它**（agentJustActed）：否则用户中途点一下别的标签，就能把
      // agent 的下一条 type/click 甩到另一个窗口上去 —— 在填表单/登录的场景里那是会写坏东西的。
      if (!agentJustActed(conv) || !conv.agentWindowId) conv.agentWindowId = wid;
    }
  }
  touchConv(gkey);
  applyBounds();
  if (origin === 'user' && active) proxyRefresh.activate(win);
  markWindowDirty(wid); // sharedWith 变了：服务端的对话索引要跟着长出这条引用
  // 这个对话从此有记录了：清掉负缓存，免得窗口稍后死掉时恢复被 30s 内的旧结论挡住。
  invalidateConvRecordsMiss(gkey);
  return true;
}

/** 把窗口从某对话解引用；无任何对话再引用 → 销毁其 WebContentsView。 */
/** 关掉/摘掉 `wid` 之后，这一列的视图该落到哪个窗口上。**左邻优先。**
 *
 *  旧行为是 `windowIds[0]`（整串的最左边），与用户开标签的方式对不上：新标签总是开在当前
 *  标签的**右边**（父 → 子，`attachWindowToConv` 就是往后 push），所以关掉一个标签时，
 *  直觉上该回到它**左边**那个 —— 那多半正是把它开出来的"父"标签。回落到队首等于每关一个
 *  子标签就被甩回最左端，用户还得自己点回来。
 *
 *  取的是**位置**上的左邻（`windowIds` 就是这一列的排布顺序），不是时间上的最近使用：
 *   - 左边逐个往前找第一个**有活 session**的；没有就向右找（被关的是最左那个时走这条）；
 *   - 两边都没有活 session（都是等待恢复的 object）→ 退回位置上的左邻，点一下即可恢复；
 *   - 一个都不剩 → null（空态）。
 *
 *  **调用点必须在从 windowIds 摘掉 wid 之前**：位置信息就在那个列表里，摘完就无从谈起"左邻"。 */
function fallbackActiveWindowId(conv, wid) {
  const list = Array.isArray(conv.windowIds) ? conv.windowIds.filter(id => id === wid || !conv._closingIds?.has(id)) : [];
  const rest = list.filter((x) => x !== wid);
  if (!rest.length) return null;
  const i = list.indexOf(wid);
  if (i < 0) return rest.includes(conv.activeWindowId) ? conv.activeWindowId : rest[0];
  for (let k = i - 1; k >= 0; k--) if (list[k] !== wid && getWindow(list[k])) return list[k];
  for (let k = i + 1; k < list.length; k++) if (list[k] !== wid && getWindow(list[k])) return list[k];
  // 删掉下标 i 之后，i 之前的元素下标不变 —— 所以 rest[i-1] 就是位置上的左邻。
  return rest[Math.max(0, i - 1)] || null;
}

function detachWindowFromConv(cid, wid) {
  const gkey = groupKeyOf(cid);
  const conv = convs.get(gkey);
  const win = getWindow(wid);
  if (conv) {
    // 回落目标必须在摘掉它之前算（见 fallbackActiveWindowId）。
    const wasActive = conv.activeWindowId === wid;
    const nextActive = wasActive ? fallbackActiveWindowId(conv, wid) : null;
    conv.windowIds = conv.windowIds.filter((x) => x !== wid);
    if (wasActive) {
      conv.activeWindowId = nextActive;
      if (!nextActive) conv._presentationSource = "user";
    }
    // agent 指针置 null 即回落视图那一个（agentWindowOf / ensureAgentWindow 都按 null 回落）。
    // 比替它猜一个稳：agent 的下一条命令会自己解析出该用哪个窗口。
    if (conv.agentWindowId === wid) conv.agentWindowId = null;
    touchConv(gkey);
  }
  if (win) win.sharedWith.delete(gkey);
  if (!convsReferencingWindow(wid).length) {
    // 显式关闭（tab.close / unshare 掉最后一个引用）→ 服务端记录一并删除，不留影子标签。
    destroyWindow(wid, { forget: true });
  } else {
    applyBounds();
    markWindowDirty(wid); // unshare：服务端要把这条引用从该对话索引里摘掉
  }
  return true;
}

/** 销毁窗口的 WebContentsView。
 *
 *  `forget` 决定**服务端记录**的去留，这是「重启可恢复」的关键分水岭：
 *   - forget=true（用户显式关闭标签 / unshare 掉最后一个引用）→ 连服务端记录一起删；
 *   - forget=false（应用退出、idle-GC 回收、面板卸载）→ 只回收本机原生资源，**服务端记录保留**。
 *  默认 false：应用退出走的是 destroyAll → 若默认删记录，退出即清空，"重启可恢复"就是空话。 */
function destroyWindow(wid, { forget = false, alreadyClosed = false, memorySaverRelease = false } = {}) {
  const win = getWindow(wid);
  if (!win) return false;
  win._memoryReleasePendingClose = false;
  conversationAudioRegistry.release(`cobrowser:${wid}`);
  win._audioConversationId = null;
  htmlFullscreen.exit(win, { request: false, relayout: false });
  // 先取 owner——下面 windows.delete 之后就查不到了。
  if (forget && win.special !== "newtab") markWindowRemoved(wid, win.ownerConversationId);
  // Release native dialog callbacks before destroying their renderer.
  externalRequests.abort(wid, true);
  externalWaits.abort(wid, true);
  passkeyManager?.cancelForWindowId(wid, "window_closed");
  win.dialogs?.cancel("window-closed");
  abortDialogWaiters(wid);
  cancelWaitsForWindow(wid);
  // 内嵌 devtools 跟着宿主一起走：不清的话它会作为一个孤儿子 view 留在主窗口上，
  // 位置还停在最后一次 applyBounds 给的地方（一条挂在别的标签页上的调试面板）。
  // relayout:false —— 本函数末尾本来就会调 applyBounds，不必多跑一趟。
  if (isWindowDevToolsOpen(win)) closeWindowDevTools(win, { relayout: false });
  // 推流中的窗口：先停流（ack 在途帧、放掉长轮询），再把 view 从投屏宿主接回来——
  // 否则下面那句 removeChildView 对着主窗口做，而 view 其实挂在宿主上，宿主里就留一个孤儿。
  stopFrameStream(win);
  try {
    if (win.debuggerAttached) win.view.webContents.debugger.detach();
  } catch (_e) {}
  try {
    clearTimeout(win._mountRetryTimer);
    clearTimeout(win._repaintTimer);
    clearTimeout(win._sharedClaimTimer);
    clearTimeout(win._sharedTitleTimer);
    for (const host of BrowserWindow.getAllWindows()) detachPage(host, win, "destroy");
    castHosted.delete(wid);
    win._castHosted = false;
  } catch (error) { logView("detach-failed", { wid, error: String(error?.message || error) }); }
  if (!alreadyClosed) {
    try {
      win.view.webContents.close();
    } catch (_e) {}
  }
  windows.delete(wid);
  if (auxHostBridge) {
    try {
      auxHostBridge.onWindowDestroyed?.(wid, win.ownerConversationId, { memorySaverRelease: Boolean(memorySaverRelease) });
    } catch (_e) {}
  }
  // 从所有引用它的对话里摘除，修活动，广播。
  //
  // **调用方注意：别在调用本函数之前先把 wid 从 conv.windowIds 里摘掉。** 下面这个 affected
  // 列表是现算的，它同时决定了「广播给哪些对话」——提前摘干净，affected 就是空的，视图确实
  // 变了却一条广播都不发，渲染层于是永远停在旧快照上（死标签不消失、activeId 指着不存在的窗口）。
  // 判据额外认 active/agent 指针：万一某个对话的 windowIds 已被别处摘掉、指针却还指着它，
  // 这里也要修好并广播，而不是把一个悬空指针留在那儿。
  const affected = [];
  for (const [cid, conv] of convs) {
    if (conv.windowIds.includes(wid) || conv.activeWindowId === wid || conv.agentWindowId === wid) {
      // 左邻优先的回落，且必须在摘掉 wid 之前算（见 fallbackActiveWindowId）。
      const wasActive = conv.activeWindowId === wid;
      const nextActive = wasActive ? fallbackActiveWindowId(conv, wid) : null;
      conv.windowIds = conv.windowIds.filter((x) => x !== wid);
      if (wasActive) {
        conv.activeWindowId = nextActive;
        if (!nextActive) conv._presentationSource = "user";
      }
      if (conv.agentWindowId === wid) conv.agentWindowId = null; // 回落视图指针，见 detachWindowFromConv
      affected.push(cid);
    }
  }
  applyBounds();
  for (const cid of affected) broadcastConvState(cid);
  return true;
}

function pruneDeadWindows() {
  for (const [wid, win] of Array.from(windows)) {
    let dead = false;
    try {
      dead = !win.view || !win.view.webContents || win.view.webContents.isDestroyed();
    } catch (_e) {
      dead = true;
    }
    if (dead) {
      windows.delete(wid);
  if (auxHostBridge) {
    try {
      auxHostBridge.onWindowDestroyed?.(wid, win.ownerConversationId, { memorySaverRelease: Boolean(memorySaverRelease) });
    } catch (_e) {}
  }
      for (const [, conv] of convs) {
        if (conv.windowIds.includes(wid)) {
          const wasActive = conv.activeWindowId === wid;
          const nextActive = wasActive ? fallbackActiveWindowId(conv, wid) : null; // 左邻优先，摘之前算
          conv.windowIds = conv.windowIds.filter((x) => x !== wid);
          if (wasActive) conv.activeWindowId = nextActive;
          if (conv.agentWindowId === wid) conv.agentWindowId = null; // 回落视图指针，见 detachWindowFromConv
        }
      }
    }
  }
}

/** 取（必要时恢复/创建）某对话的**视图**窗口（用户看到的那一个）；agent 侧请走 ensureAgentWindow。
 *
 *  下面三处 attachWindowToConv 都不传 origin（＝按 user 处理，两个指针一起设），这是刻意的：
 *  它们只在「这一列一个可用窗口都没有」时才会走到，此时不存在"用户正在看的页面被跳走"的问题，
 *  把刚恢复/新建的那个同时设为视图与 agent 的当前窗口是唯一合理的结果。
 *
 *  对话一个活 session 都没有时（进程重启过、被 idle-GC 回收过），**先按服务端 tab-object 记录
 *  恢复**，恢复不到才新建。旧实现直接 createWindow(HOME_URL)：agent 上一轮开的页面、登录态、
 *  滚动位置全没了，却拿到一个"看起来正常"的空白窗口 —— 静默换工作台，比报错难查得多。
 *
 *  只恢复**最近更新的那一条**：批量重开 N 页会静默发一堆请求、触发登录弹窗。其余记录仍是
 *  影子标签，由 agent（tab.list 能看到）或用户按需恢复。 */
async function ensureActiveWindow(cid, { createIfMissing = true, includeDefaultPages = true } = {}) {
  const gkey = groupKeyOf(cid);
  const conv = getConv(gkey);
  pruneDeadWindows();
  if (conv.windowIds.length && conv.windowIds.every(id => conv._closingIds?.has(id))) return null;
  if (!conv.windowIds.length) {
    const recs = (await fetchConvRecords(gkey)).filter((r) => includeDefaultPages || r.special !== "newtab");
    // await 期间可能有并发命令已经恢复过了——重查一次，避免重复恢复。
    if (conv.windowIds.length) {
      return getWindow(conv.activeWindowId) || getWindow(conv.windowIds[0]) || null;
    }
    if (recs.length) {
      const r = recs[0];
      // 走 ensureSession：1:1 约束 + 用记录里的原 owner（归属不能被「谁恢复了它」改写）。
      const win = ensureSession(r.window_id, {
        ownerConvId: groupKeyOf(r.owner_conversation_id || gkey),
        url: r.url,
      });
      attachWindowToConv(gkey, win.id, { active: true });
      broadcastConvState(gkey);
      return win;
    }
    // 没有任何记录可恢复。createIfMissing=false 时保持空态（UI 的「为查看而激活」走这条：
    // 有 object 就恢复，没有就老实空着——UI 不凭空创建资源）。
    if (!createIfMissing) return null;
    const win = await createDefaultSession(gkey);
    attachWindowToConv(gkey, win.id, { active: true });
    broadcastConvState(gkey);
    return win;
  }
  if (!conv.activeWindowId || conv._closingIds?.has(conv.activeWindowId) || !conv.windowIds.includes(conv.activeWindowId)) {
    conv.activeWindowId = conv.windowIds.find(id => !conv._closingIds?.has(id)) || null;
  }
  // conv.windowIds 里可能留着「object 还在、session 已死」的条目（进程重启后由服务端记录恢复
  // 挂回来的）。此时按同一个 object id 重新绑定一个 session，而不是另起炉灶——否则 agent 的
  // 工作台会被静默换成一个全新的空窗口，而原 object 变成永远追不回的影子。
  const active = getWindow(conv.activeWindowId);
  if (active) return active;
  const win = await restoreSession(conv.activeWindowId, { ownerConvId: gkey }, gkey);
  if (!win) return null;
  attachWindowToConv(gkey, win.id, { active: true });
  broadcastConvState(gkey);
  return win;
}

function activeWindowOf(cid) {
  const conv = convs.get(groupKeyOf(cid));
  if (!conv || !conv.activeWindowId) return null;
  return getWindow(conv.activeWindowId);
}

/** 【agent 视角】当前工作窗口：agent 指针优先，未设/已死则回落用户视图那一个（＝旧行为）。
 *
 *  凡是「agent 不带 window_id 时该操作谁」的问题都问这个，而不是 activeWindowOf ——
 *  后者现在只表示"用户看到哪一个"，跟随关掉时两者可以是不同的窗口。 */
function agentWindowOf(cid) {
  const conv = convs.get(groupKeyOf(cid));
  const w = conv && conv.agentWindowId ? getWindow(conv.agentWindowId) : null;
  return w || activeWindowOf(cid);
}

/** ensureActiveWindow 的 agent 版：指针指着的窗口活着就用它，否则退回老路。
 *
 *  中间那一档（object 还在 windowIds 里、但 session 已死）必须按**同一个 object id** 重新绑
 *  session，与 ensureActiveWindow 里那一段同理：否则 agent 的工作台会被静默换成别的窗口，
 *  而原 object 变成再也追不回的影子。 */
async function ensureAgentWindow(cid, opts = {}) {
  const gkey = groupKeyOf(cid);
  const conv = getConv(gkey);
  const wid = conv.agentWindowId;
  if (wid) {
    if (conv.windowIds.includes(wid)) {
      const alive = getWindow(wid);
      if (alive) return alive;
      const win = await restoreSession(wid, { ownerConvId: gkey }, gkey);
      if (win) {
        attachWindowToConv(gkey, win.id, { active: true, origin: "agent" });
        broadcastConvState(gkey);
        return win;
      }
    } else {
      // 指针越界（那个窗口被关掉 / 从本对话 unshare 了）：清掉，回落视图指针。
      conv.agentWindowId = null;
    }
  }
  return ensureActiveWindow(cid, opts);
}

/** 释放整个对话视图态：解引用其所有窗口（无人再引用者销毁），删除 conv。 */
/** **销毁**某对话的浏览器资源：解引用其全部窗口，无其它对话引用者销毁 session，删除对话视图态。
 *
 *  这是**破坏性**操作，只允许三个调用方：idle-TTL GC、对话被永久删除、应用退出。
 *  **UI 的挂载/卸载绝不能调它** —— UI 只是消费者，用 conversation.detachUI 减引用计数即可。
 *  （旧实现里会话面板卸载会走 group.destroy 到这里，等于人类关掉面板就把 agent 正在用的
 *   窗口拆了。函数原名 releaseConversation 太温和，改名以免再被误当作「释放引用」。） */
function destroyConversationResources(cid) {
  const gkey = groupKeyOf(cid);
  const conv = convs.get(gkey);
  if (!conv) return false;
  for (const wid of [...conv.windowIds]) {
    // 直接摘除本对话引用；无其它对话引用则销毁。
    if (getWindow(wid)) getWindow(wid).sharedWith.delete(gkey);
    conv.windowIds = conv.windowIds.filter((x) => x !== wid);
    if (!convsReferencingWindow(wid).length) destroyWindow(wid);
  }
  convs.delete(gkey);
  uiPresentationState.delete(gkey);
  for (const key of presentationSignatures.keys()) if (key.startsWith(`${gkey}:`)) presentationSignatures.delete(key);
  applyBounds();
  return true;
}

function memoryPermissionRisk(win) {
  try {
    const wc = win.view.webContents;
    const page = new URL(wc.getURL());
    const list = browserPermissions.list();
    if ((list.requests || []).some((request) => Number(request.wcId) === Number(wc.id))) return true;
    const protectedTypes = new Set(['camera', 'microphone', 'screen', 'notifications', 'geolocation']);
    return (list.records || []).some((record) => {
      if (record.value !== 'allow' || !protectedTypes.has(record.type)) return false;
      try { return new URL(record.topSite).hostname === page.hostname; } catch { return false; }
    });
  } catch (_e) {
    // Permission state is a Chrome protection input. If it cannot be read,
    // conservatively keep the page alive.
    return true;
  }
}

async function inspectMemoryCandidate(win) {
  const wc = win?.view?.webContents;
  if (!wc || wc.isDestroyed()) return { inspectionFailed: true, inspectionFailure: 'webcontents-unavailable' };
  try {
    let page;
    try {
      page = await Promise.race([
        wc.executeJavaScriptInIsolatedWorld(COBROWSER_ISOLATED_WORLD, [{
          code: `({
          contentType: String(document.contentType || ''),
          pictureInPicture: !!document.pictureInPictureElement,
          scriptCount: document.scripts.length,
          hasInteractiveSurface: !!document.querySelector('form,input,textarea,select,button,canvas,audio,video,embed,object,details,dialog,[contenteditable],[draggable="true"],[onclick],[onchange],[onsubmit]'),
          hasHistoryState: history.state != null,
          hasModifiedFormState: [...document.querySelectorAll('input,textarea,select')].some(control => {
            if (control instanceof HTMLInputElement) {
              if (control.type === 'file') return !!control.files?.length;
              if (control.type === 'checkbox' || control.type === 'radio') return control.checked !== control.defaultChecked;
              return control.value !== control.defaultValue;
            }
            if (control instanceof HTMLTextAreaElement) return control.value !== control.defaultValue;
            if (control instanceof HTMLSelectElement) {
              return [...control.options].some(option => option.selected !== option.defaultSelected);
            }
            return true;
          }),
          })`,
        }]),
        new Promise((_, reject) => setTimeout(() => reject(new Error('page inspection timeout')), 1500)),
      ]);
    } catch (error) {
      return {
        inspectionFailed: true,
        inspectionFailure: String(error?.message || '').includes('timeout')
          ? 'dom-inspection-timeout' : 'dom-inspection-error',
      };
    }
    const runtime = await cdpBounded(win, 'Runtime.evaluate', {
      expression: `({ hasBeforeUnload: typeof window.onbeforeunload === 'function' })`,
      returnByValue: true,
    }, 1500);
    const windowObject = await cdpBounded(win, 'Runtime.evaluate', { expression: 'window' }, 1500);
    if (runtime?.__error || runtime?.__timeout) return {
      inspectionFailed: true,
      inspectionFailure: runtime?.__timeout ? 'runtime-evaluate-timeout' : 'runtime-evaluate-error',
    };
    if (windowObject?.__error || windowObject?.__timeout || !windowObject?.result?.objectId) return {
      inspectionFailed: true,
      inspectionFailure: windowObject?.__timeout ? 'window-object-timeout' : 'window-object-error',
    };
    const listeners = await cdpBounded(win, 'DOMDebugger.getEventListeners', {
      objectId: windowObject.result.objectId,
    }, 1500);
    if (listeners?.__error || listeners?.__timeout || !Array.isArray(listeners?.listeners)) {
      return {
        inspectionFailed: true,
        inspectionFailure: listeners?.__timeout ? 'event-listeners-timeout' : 'event-listeners-error',
      };
    }
    if (!Number.isInteger(page?.scriptCount) ||
        typeof page?.hasInteractiveSurface !== 'boolean' ||
        typeof page?.hasHistoryState !== 'boolean' ||
        typeof page?.hasModifiedFormState !== 'boolean' ||
        typeof page?.contentType !== 'string') {
      return { inspectionFailed: true, inspectionFailure: 'invalid-inspection-result' };
    }
    return {
      inspectionFailed: false,
      pdf: String(page?.contentType || '').toLowerCase() === 'application/pdf',
      pictureInPicture: page?.pictureInPicture === true,
      userEdits: page?.hasModifiedFormState === true,
      dynamicDocument: Number(page?.scriptCount || 0) > 0 ||
        page?.hasInteractiveSurface === true || page?.hasHistoryState === true,
      beforeUnloadHandler: runtime?.result?.value?.hasBeforeUnload === true ||
        listeners.listeners.some((listener) => listener?.type === 'beforeunload'),
    };
  } catch (_e) {
    return { inspectionFailed: true, inspectionFailure: 'unexpected-inspection-error' };
  }
}

function memoryIdentityState(win, currentPublicUrl) {
  // Other hard guards own these cases. Avoid counting one lightweight default
  // page as both "default" and "identity not persisted" in diagnostics.
  if (isDefaultPageWindow(win) || win?._localOnly) return { persisted: true, failure: '' };
  if (win?.sharedTabId) {
    if (!win.instanceId) return { persisted: false, failure: 'shared-instance-missing' };
    if (!win.sharedCanonicalUrl) return { persisted: false, failure: 'shared-canonical-missing' };
    if (exactNavUrl(currentPublicUrl) !== exactNavUrl(publicPageUrl(win.sharedCanonicalUrl))) {
      // A local redirect or unpublished navigation cannot be restored safely
      // from the shared canonical record. Keep the renderer until identity and
      // current URL converge; never guess which URL should win.
      return { persisted: false, failure: 'shared-url-not-canonical' };
    }
    return { persisted: true, failure: '' };
  }
  if (!syncableWindow(win)) return { persisted: false, failure: 'not-syncable' };
  if (!(Number(win._syncedAt || 0) > 0)) return { persisted: false, failure: 'sync-ack-pending' };
  return { persisted: true, failure: '' };
}

function snapshotMemoryCandidate(win, inspection = {}, { ignoreCurrentRelease = false } = {}) {
  const wc = win?.view?.webContents;
  let url = '';
  let visible = !!win?._memoryVisible || !!win?._shown;
  let loading = !!win?.documentLoading;
  let audible = !!win?.audible;
  let captureOrDeviceRisk = false;
  let devtoolsOpen = false;
  let hasSubframes = true;
  try {
    url = wc.getURL() || win.url || '';
    visible = visible || (typeof win.view.getVisible === 'function' && win.view.getVisible());
    loading = loading || wc.isLoading() || wc.isLoadingMainFrame();
    audible = audible || (wc.isCurrentlyAudible() && !wc.isAudioMuted());
    captureOrDeviceRisk = typeof wc.isBeingCaptured !== 'function' || wc.isBeingCaptured();
    devtoolsOpen = isWindowDevToolsOpen(win) || wc.isDevToolsOpened();
    hasSubframes = !wc.mainFrame || wc.mainFrame.framesInSubtree.length !== 1;
  } catch (_e) {
    return { id: win?.id, localEntity: true, inspectionFailed: true };
  }
  let invalidUrl = false;
  let internalPage = false;
  try {
    const parsed = new URL(url);
    internalPage = !['http:', 'https:'].includes(parsed.protocol);
  } catch (_e) {
    invalidUrl = true;
  }
  // activeWindowId is only a selection remembered inside a conversation. A
  // selected tab in a hidden conversation is still a background tab. Protect
  // only the tab actually presented on screen; Agent work has its own guard.
  const active = !!presentingConvForWindow(win.id) || isAuxHosted(win.id);
  const history = memoryHistoryFor(win.id);
  const currentPublicUrl = publicPageUrl(url);
  let currentOrigin = '';
  try { currentOrigin = new URL(currentPublicUrl).origin; } catch (_e) {}
  const trustedDynamicOrigin = !!currentOrigin && currentMemorySaverTrustedOrigins().has(currentOrigin);
  const identity = memoryIdentityState(win, currentPublicUrl);
  return {
    id: win.id,
    win,
    localEntity: true,
    identityPersisted: identity.persisted,
    identityFailure: identity.failure,
    localOnly: !!win._localOnly,
    defaultPage: isDefaultPageWindow(win),
    // The release path takes this lock before its final safety inspection. That
    // inspection must ignore its own lock while every other caller still sees
    // release-in-flight and is rejected by the coordinator/entry guard.
    releasing: !ignoreCurrentRelease && !!win._memoryReleasing,
    visible,
    active,
    agentOperating: Number(win._memoryAgentOperations || 0) > 0,
    loading,
    audible,
    lastAudibleAt: Number(win._memoryLastAudibleAt || 0),
    mediaPlaying: Number(win._memoryMediaPlaying || 0) > 0,
    activeDownloads: Number(win._memoryActiveDownloads || 0),
    captureOrDeviceRisk,
    streaming: !!win._frameStream || !!win._castHosted,
    pendingDialog: !!win.pendingDialog,
    pendingShowDocument: !!win.pendingShowDocument,
    fullscreen: htmlFullscreen.present(win),
    devtoolsOpen,
    formInteraction: !!win._memoryFormInteraction,
    userEdits: !!win._memoryUserEdits || inspection.userEdits === true,
    userInteraction: !!win._memoryUserInteraction,
    dynamicDocument: !!win._memoryDynamicContent || inspection.dynamicDocument === true,
    trustedDynamicOrigin,
    hasSubframes,
    signalsReady: win._memoryDocumentSignalsReady === true,
    // Initial title/favicon publication is ordinary navigation fallout, not a
    // reason to pin a proven-static document forever. Keep a quiet-period
    // guard; interaction/script/edit signals remain document-lifetime guards.
    backgroundActivity: !!win._memoryBackgroundActivity &&
      memoryLiveNow() - Number(win._memoryBackgroundActivityAt || 0) < 60 * 1000,
    permissionRisk: memoryPermissionRisk(win),
    pdf: inspection.pdf === true || /\.pdf(?:$|[?#])/i.test(url),
    pictureInPicture: inspection.pictureInPicture === true,
    invalidUrl,
    internalPage,
    inspectionFailed: !!win._memoryInspectionFailed || inspection.inspectionFailed === true,
    inspectionFailure: win._memoryInspectionFailed
      ? String(win._memoryInspectionFailure || 'unknown')
      : String(inspection.inspectionFailure || ''),
    beforeUnloadHandler: inspection.beforeUnloadHandler === true,
    backgroundSince: Number(win._memoryBackgroundSince || 0),
    lastUsedAt: Number(win._memoryLastUsedAt || 0),
    revisits: Number(history.revisits || 0),
    createdAt: Number(win.createdAt || 0),
  };
}

async function releaseMemoryCandidate(candidate, { closeTimeoutMs } = {}) {
  const win = candidate?.win;
  if (!win || windows.get(win.id) !== win) return false;
  return memoryReleaseCoordinator.run(win.id, async () => {
    if (windows.get(win.id) !== win || win._memoryReleasing) return false;
    win._memoryReleasing = true;
    try {
      const url = win.view.webContents.getURL() || win.url || win.requestedUrl || '';
      const title = win.view.webContents.getTitle() || win.title || '';
      rememberRestoreInfo(win.id, {
        url,
        title,
        ownerConvId: win.ownerConversationId,
        faviconUrls: win.faviconUrls || [],
      });
      if (!win.sharedTabId) {
        const syncStartedAt = nowMs();
        markWindowDirty(win.id);
        await flushSync();
        if (windows.get(win.id) !== win || Number(win._syncedAt || 0) < syncStartedAt) {
          // URL/identity was not durably acknowledged; keeping the renderer is
          // cheaper than restoring the wrong page later.
          if (windows.get(win.id) === win) markWindowDirty(win.id);
          return false;
        }
      }
      const liveNow = memoryLiveNow();
      const latest = snapshotMemoryCandidate(win, await inspectMemoryCandidate(win), { ignoreCurrentRelease: true });
      if (memorySaverProtectionReasons(latest, { now: liveNow, mode: currentMemorySaverMode() }).length) return false;
      const wc = win.view.webContents;
      let preventedByBeforeUnload = false;
      let closeThrew = false;
      const onPreventUnload = () => {
        preventedByBeforeUnload = true;
        win._memoryReleasePendingClose = false;
      };
      wc.once('will-prevent-unload', onPreventUnload);
      win._memoryReleasePendingClose = true;
      let closed = false;
      try {
        const effectiveTimeout = Number.isFinite(Number(closeTimeoutMs)) && Number(closeTimeoutMs) > 0
          ? Number(closeTimeoutMs)
          : undefined;
        closed = await closeWebContentsSafely(wc, effectiveTimeout, {
          onCloseError: () => {
            closeThrew = true;
            win._memoryReleasePendingClose = false;
          },
        });
      } finally {
        try { wc.removeListener('will-prevent-unload', onPreventUnload); } catch (_e) {}
      }
      if (!closed) {
        if (preventedByBeforeUnload || closeThrew) {
          win._memoryReleasePendingClose = false;
          return false;
        }
        // Boundary race: closeWebContentsSafely timed out, and Chromium finished destroying wc
        // before this microtask resumed (before wc.once('destroyed')'s setImmediate ran).
        // Complete the Memory Saver release right here with `forget: false` so server metadata
        // is preserved and releasedCount is accounted for without risking a `forget: true` fallback!
        if (wc.isDestroyed() && windows.get(win.id) === win) {
          win._memoryReleasePendingClose = false;
          const history = memoryHistoryFor(win.id);
          history.lastReleasedAt = nowMs();
          destroyWindow(win.id, { forget: false, alreadyClosed: true, memorySaverRelease: true });
          memorySaverStatus.releasedCount += 1;
          memorySaverStatus.lastReleasedAt = history.lastReleasedAt;
          memorySaverStatus.lastReleasedId = win.id;
          return true;
        }
        // Still tearing down asynchronously after timeout -> keep `_memoryReleasePendingClose = true`
        // so the delayed `wc.once('destroyed')` preserves server metadata with `forget: false`.
        return false;
      }
      win._memoryReleasePendingClose = false;
      if (windows.get(win.id) !== win) return false;
      const history = memoryHistoryFor(win.id);
      history.lastReleasedAt = nowMs();
      destroyWindow(win.id, { forget: false, alreadyClosed: true, memorySaverRelease: true });
      memorySaverStatus.releasedCount += 1;
      memorySaverStatus.lastReleasedAt = history.lastReleasedAt;
      memorySaverStatus.lastReleasedId = win.id;
      return true;
    } finally {
      if (windows.get(win.id) === win) win._memoryReleasing = false;
    }
  });
}

function memoryProtectionDiagnosticKey(candidate, reason) {
  if (reason === 'identity-not-persisted') {
    return `identity-not-persisted:${candidate?.identityFailure || 'unknown'}`;
  }
  if (reason === 'inspection-failed') {
    return `inspection-failed:${candidate?.inspectionFailure || 'unknown'}`;
  }
  return reason;
}

async function memorySaverSweep() {
  if (memorySaverSweepInFlight) return false;
  const mode = currentMemorySaverMode();
  if (mode === 'off') return false;
  memorySaverSweepInFlight = true;
  memorySaverStatus.lastSweepAt = nowMs();
  try {
    const liveNow = memoryLiveNow();
    const cheap = [...windows.values()].map((win) => snapshotMemoryCandidate(win));
    memorySaverStatus.lastScannedCount = cheap.length;
    const cheapReasons = new Map(cheap.map((candidate) => [candidate.id,
      memorySaverProtectionReasons(candidate, { now: liveNow, mode })]));
    const ordered = cheap
      .filter((candidate) => !cheapReasons.get(candidate.id).length)
      .sort((a, b) => Number(a.lastUsedAt || 0) - Number(b.lastUsedAt || 0));
    const inspected = [];
    for (const candidate of ordered) {
      const win = windows.get(candidate.id);
      if (!win) continue;
      inspected.push(snapshotMemoryCandidate(win, await inspectMemoryCandidate(win)));
    }
    const finalById = new Map(inspected.map((candidate) => [candidate.id, candidate]));
    const finalCandidates = cheap.map((candidate) => finalById.get(candidate.id) || candidate);
    const finalReasons = finalCandidates.map((candidate) => finalById.has(candidate.id)
      ? memorySaverProtectionReasons(candidate, { now: liveNow, mode })
      : cheapReasons.get(candidate.id));
    const selected = selectDiscardCandidate(inspected, { now: liveNow, mode });
    memorySaverStatus.lastEligibleCount = finalReasons.filter((reasons) => !reasons.length).length;
    const protectionCounts = {};
    for (let index = 0; index < finalReasons.length; index += 1) {
      for (const reason of finalReasons[index]) {
        const key = memoryProtectionDiagnosticKey(finalCandidates[index], reason);
        protectionCounts[key] = Number(protectionCounts[key] || 0) + 1;
      }
    }
    memorySaverStatus.lastProtectionCounts = protectionCounts;
    return selected ? releaseMemoryCandidate(selected) : false;
  } finally {
    memorySaverSweepInFlight = false;
  }
}

// idle-TTL GC：回收无 UI 消费者且空闲超时的孤儿对话。
function gcSweep() {
  const now = nowMs();
  for (const [gkey, conv] of Array.from(convs)) {
    // 有消费者正在用 → 不回收。注意这与「UI 拥有资源」不是一回事：
    // 有 UI 在看**不延长**寿命判据之外的东西，没有 UI 也**绝不缩短**寿命（hadUI 分档已删除）。
    if ((conv.uiRefs || 0) > 0) continue;
    if (conv.visible) continue;
    if (auxHostBridge?.isConversationHosted?.(gkey)) continue;
    // 判据是最后一次**真实使用**——agent 工具调用或用户操作，与「有没有人看过」无关。
    const lastUse = Math.max(conv.lastAgentAt || 0, conv.lastActivity || 0);
    if (now - lastUse <= IDLE_TTL_MS) continue;
    destroyConversationResources(gkey);
  }
}

/** 常驻维护心跳：60s 一拍。
 *
 *  两件事挂在同一个定时器上，各自的周期不同，用计数分频：
 *   - 每拍：reconcileEntities（实体向 meta 看齐）。60s 是**兜底**周期，不是主通路 ——
 *     正常关标签时 UI 会立刻补一条 window.reap，实体当场就没了；这一拍管的是漏掉的那些
 *     （执行端当时离线、UI 那条 best-effort 请求失败、别的设备关的标签）。
 *   - 每 5 拍（5 分钟）：gcSweep（idle-TTL 回收孤儿对话），周期与改造前一致。
 *   - 内存节省：生产档仍每 5 拍扫描；测试档每拍扫描，使 3 分钟门槛最多再等 1 分钟。
 *
 *  合成一个定时器而不是两个：这两件事都是"闲时维护"，分开只是多一个要记得 start/stop 的句柄。 */
const MAINTENANCE_TICK_MS = 60 * 1000;
const GC_SWEEP_EVERY_TICKS = 5;
let maintenanceTicks = 0;
let memoryPowerHooksInstalled = false;
const onMemoryPowerSuspend = () => memoryLiveClock.suspend();
const onMemoryPowerResume = () => memoryLiveClock.resume();

function installMemoryPowerHooks() {
  if (memoryPowerHooksInstalled) return;
  powerMonitor.on('suspend', onMemoryPowerSuspend);
  powerMonitor.on('resume', onMemoryPowerResume);
  memoryPowerHooksInstalled = true;
}

function removeMemoryPowerHooks() {
  if (!memoryPowerHooksInstalled) return;
  powerMonitor.removeListener('suspend', onMemoryPowerSuspend);
  powerMonitor.removeListener('resume', onMemoryPowerResume);
  memoryPowerHooksInstalled = false;
}

function startMaintenanceTimer() {
  if (maintenanceTimer) return;
  installMemoryPowerHooks();
  maintenanceTicks = 0;
  maintenanceTimer = setInterval(() => {
    memoryLiveNow();
    maintenanceTicks += 1;
    // 对账是 async 的，但这里刻意不 await：它自带超时与失败即跳过，没有需要串行的后续。
    try {
      void reconcileEntities();
    } catch (_e) {}
    if (maintenanceTicks % GC_SWEEP_EVERY_TICKS === 0) {
      try {
        gcSweep();
      } catch (_e) {}
    }
    const memorySweepEveryTicks = memorySaverSweepIntervalTicks(
      currentMemorySaverMode(), MAINTENANCE_TICK_MS);
    if (maintenanceTicks % memorySweepEveryTicks === 0) {
      try {
        void memorySaverSweep();
      } catch (_e) {}
    }
  }, MAINTENANCE_TICK_MS);
  if (maintenanceTimer.unref) maintenanceTimer.unref();
}

function stopMaintenanceTimer() {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  removeMemoryPowerHooks();
}

function normalizeUrl(input) {
  const s = String(input || "").trim();
  if (!s || s === HOME_URL || s === `${HOME_URL}/`) return homePageUrl();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s) || s.startsWith("about:")) return s;
  if (/^[^\s/]+\.[^\s/]+/.test(s)) return `https://${s}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(s)}`;
}

// ── webContents.debugger（进程内 CDP）──────────────────────────────────────────
// Web content owns its color scheme. A missing declaration does not imply dark
// support: dark UA canvas colors can make author-styled black text unreadable.
// nativeTheme still supplies prefers-color-scheme; application UI keeps its theme.

/** 在页面里就地计算「选区多重锚点」（W3C Web Annotation 式）。经 webContents.executeJavaScript
 *  **按需**求值（右键「引用选中文字」时才跑，不常驻注入），IIFE 直接把锚点对象回给主进程。
 *
 *  **不用 window.getSelection()**：它对 shadow DOM 里的选区一律返回折叠/空（Chromium 行为），
 *  msn.cn 这类 Web Components 站点正文全在 shadow root 里 → 旧版恒 return null、整份锚点为空、
 *  scroll_ratio 落成 0。改用右键事件已可靠给到的 selectionText(exact) + 命中坐标(x,y)：exact 去
 *  「穿透 shadow/iframe 的深度全文」搜位置（prefix/suffix/text_position），坐标经 elementFromPoint
 *  逐层穿透定位命中元素（selector / 滚动容器 / rect）。
 *
 *  返回 { exact, prefix, suffix, selector, text_position:{start,end}, scroll_ratio, url, title }，
 *  与 browser_tab_selection 的 source 结构对齐；exact 为空返回 null。多重锚点供 refetch 降级链
 *  （text_quote → selector → text_position → scroll_ratio → 只跳 URL）在选区漂移后仍能回到现场。 */
const SELECTION_ANCHOR_JS = (exact, cx, cy) => `(function () {
  try {
    var EXACT = ${JSON.stringify(String(exact || ""))};
    var CX = ${Number(cx) || 0}, CY = ${Number(cy) || 0}, CTX = 32;
    if (!EXACT || !EXACT.trim()) return null;
    var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, svg: 1, SVG: 1 };
    // 深度全文：穿透 shadow DOM / 同源 iframe（与 read 的 deepText 同源）。selectionchange/getSelection
    // 对 shadow 选区是盲的，所以位置改由「exact 在深度全文里的下标」来定，绕开 getSelection。
    function deepText(root, cap) {
      var parts = [], budget = cap;
      (function walk(node) {
        if (budget <= 0 || !node) return;
        var nt = node.nodeType;
        if (nt === 3) { var v = node.nodeValue; if (v) { var s = v.replace(/\\s+/g, " "); parts.push(s); budget -= s.length; } return; }
        if (nt !== 1) return;
        var tag = node.tagName; if (SKIP[tag]) return;
        try { var st = getComputedStyle(node); if (st && (st.display === "none" || st.visibility === "hidden")) return; } catch (e) {}
        if (node.shadowRoot) { for (var c = node.shadowRoot.firstChild; c; c = c.nextSibling) walk(c); }
        if (tag === "IFRAME") { try { var d = node.contentDocument; if (d && d.body) walk(d.body); } catch (e) {} return; }
        for (var ch = node.firstChild; ch; ch = ch.nextSibling) walk(ch);
      })(root);
      return parts.join("");
    }
    // 命中坐标（右键点就在选区内）经 open shadow root 逐层穿透，定位最深的命中元素。
    function deepElementFromPoint(x, y) {
      var el = null; try { el = document.elementFromPoint(x, y); } catch (e) {}
      var g = 0;
      while (el && el.shadowRoot && g++ < 20) {
        var inner = null; try { inner = el.shadowRoot.elementFromPoint(x, y); } catch (e) {}
        if (!inner || inner === el) break; el = inner;
      }
      return el;
    }
    // composed 父：跨 shadow 边界用 host 继续上溯。
    function cparent(el) { if (!el) return null; if (el.parentElement) return el.parentElement; var r = el.getRootNode && el.getRootNode(); return (r && r.host) || null; }
    function cssPath(el) {
      if (el && el.nodeType !== 1) el = el.parentElement;
      var parts = [], g = 0;
      while (el && el.nodeType === 1 && parts.length < 8 && g++ < 50) {
        var s = el.nodeName.toLowerCase();
        if (el.id) { try { s += "#" + CSS.escape(el.id); } catch (e) { s += "#" + el.id; } parts.unshift(s); break; }
        var p = el.parentElement;
        if (p) { var same = Array.prototype.filter.call(p.children, function (c) { return c.nodeName === el.nodeName; }); if (same.length > 1) s += ":nth-of-type(" + (Array.prototype.indexOf.call(same, el) + 1) + ")"; }
        parts.unshift(s); el = cparent(el);
      }
      return parts.join(" > ");
    }
    function clamp01(v) { return Math.min(1, Math.max(0, v)); }
    function scrollableAncestor(el) {
      var n = el && el.nodeType === 1 ? el : (el && el.parentElement);
      while (n && n !== document.body && n !== document.documentElement) {
        try { var oy = getComputedStyle(n).overflowY; if ((oy === "auto" || oy === "scroll" || oy === "overlay") && n.scrollHeight - n.clientHeight > 1) return n; } catch (e) {}
        n = cparent(n);
      }
      return null;
    }

    var el = deepElementFromPoint(CX, CY);

    // text_position / prefix / suffix：深度全文里按「空白折叠」匹配 exact。
    var start = 0, end = 0, prefix = "", suffix = "";
    try {
      var full = deepText(document.body || document.documentElement, 1000000).replace(/\\s+/g, " ");
      var exN = EXACT.replace(/\\s+/g, " ").trim();
      var idx = exN ? full.indexOf(exN) : -1;
      if (idx >= 0) { start = idx; end = idx + exN.length; prefix = full.slice(Math.max(0, start - CTX), start); suffix = full.slice(end, end + CTX); }
    } catch (e) {}

    // scroll_ratio = 命中元素在其滚动容器内容里的绝对纵向位置 / 可滚动高度（滚到此比例即把选区带回视口）。
    // 优先内层 overflow 滚动容器（跨 shadow）；无则退回 window/文档（msn.cn 实测是 window 在滚）。
    var sr = 0;
    try {
      var rect = el ? el.getBoundingClientRect() : null;
      var sc = scrollableAncestor(el);
      if (rect && sc) {
        var scRect = sc.getBoundingClientRect();
        var within = (rect.top - scRect.top) + sc.scrollTop;
        var m = sc.scrollHeight - sc.clientHeight;
        sr = m > 0 ? clamp01(within / m) : 0;
      } else if (rect) {
        var de = document.documentElement;
        var absTop = rect.top + (window.scrollY || (document.scrollingElement ? document.scrollingElement.scrollTop : 0) || de.scrollTop || 0);
        var max = (de.scrollHeight || 0) - (window.innerHeight || 0);
        sr = max > 0 ? clamp01(absTop / max) : 0;
      }
    } catch (e) {}

    var selector = "";
    try { selector = cssPath(el); } catch (e) {}

    return { exact: EXACT, prefix: prefix, suffix: suffix, selector: selector,
      text_position: { start: start, end: end }, scroll_ratio: sr,
      url: location.href, title: document.title || "" };
  } catch (e) { return null; }
})()`;

// ── 网页 → 外壳：window.flops.showDocument ────────────────────────────────────
/** 注入到**页面主世界**、只装在顶层 frame 的公开 API。
 *  普通 HTTP(S) 顶层网页由 preload 在 document-start 安装；调用时仍按 origin/scope 授权。
 *
 *  形状照 LSP 的 window/showDocument：
 *      window.flops.showDocument({ uri | path, deviceId?, selection? })
 *        → Promise<{ success: boolean, reason?: string, kind?: "file"|"dir" }>
 *    · uri  : file:///abs/path（或直接给绝对路径 path）；相对路径 / ~ 一律不收（相对谁不明确）
 *    · deviceId: 可选。页面若知道路径在哪台执行端就填；不填 = 由查看端决定（默认与本标签页同一台）
 *    · selection: { start:{line,character}, end:{line,character} }（零基，同 LSP）→ 打开后定位到行
 *
 *  通道：fetch('flops-dlg://show-document/?n=<nonce>&u=…')——使用特权协议
 *  （bypassCSP，页面 CSP 管不着），但这次是**异步**的：页面不需要冻住等人点。主进程按 nonce
 *  找到窗口、核对请求的 Origin 头与窗口顶层 origin 一致，挂起等查看端裁决（确认卡 / 已授权站点自动
 *  执行），有结果才回应。
 *
 *  只在顶层 frame 安装：第三方 iframe 里 window.flops 为 undefined，明确不支持子 frame 发起。
 *  nonce 只在闭包里、不挂到 window 上。它的作用是"我是哪个窗口"，不是页面的能力凭证——
 *  来源身份靠浏览器自己写的 Origin 头，页面伪造不了。 */
const WEB_API_JS = (nonce) => `(function () {
  try { if (window.top !== window) return; } catch (e) { return; }
  if (window.flops) return;   // 幂等：导航重放 / 重复注入都安全
  var NONCE = ${JSON.stringify(String(nonce || ""))};
  function showDocument(params) {
    var p = params && typeof params === 'object' ? params : {};
    var uri = p.uri != null ? String(p.uri) : (p.path != null ? String(p.path) : '');
    var q = '?n=' + encodeURIComponent(NONCE) + '&u=' + encodeURIComponent(uri);
    if (p.deviceId != null && String(p.deviceId)) q += '&d=' + encodeURIComponent(String(p.deviceId));
    if (p.selection && typeof p.selection === 'object') {
      try { q += '&s=' + encodeURIComponent(JSON.stringify(p.selection)); } catch (e) {}
    }
    return fetch('${DIALOG_SCHEME}://show-document/' + q, { method: 'GET', cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) { return j && typeof j === 'object' ? j : { success: false, reason: 'bad-response' }; })
      .catch(function () { return { success: false, reason: 'unavailable' }; });
  }
  function insertReference(params) {
    try {
      if (!window.__flopsReferenceBridge) return Promise.resolve({ success: false, reason: 'unavailable' });
      return window.__flopsReferenceBridge.insert(params).catch(function () { return { success: false, reason: 'unavailable' }; });
    } catch (e) { return Promise.resolve({ success: false, reason: 'invalid_params' }); }
  }
  function waitForTask(params) {
    try {
      if (!window.__flopsReferenceBridge || !window.__flopsReferenceBridge.waitForTask) return Promise.resolve({ success: false, reason: 'unavailable' });
      return window.__flopsReferenceBridge.waitForTask(params).catch(function () { return { success: false, reason: 'unavailable' }; });
    } catch (e) { return Promise.resolve({ success: false, reason: 'invalid_params' }); }
  }
  function reportTask(method, waitId, options) {
    try {
      if (!window.__flopsReferenceBridge || !window.__flopsReferenceBridge[method]) return Promise.resolve({ success: false, reason: 'unavailable' });
      return window.__flopsReferenceBridge[method](waitId, options).catch(function () { return { success: false, reason: 'unavailable' }; });
    } catch (e) { return Promise.resolve({ success: false, reason: 'invalid_params' }); }
  }
  var api = Object.freeze({ version: 1, waitNotificationVersion: 1, waitEncryptedNotificationVersion: 1, waitBackendSealedNotificationVersion: 1, showDocument: showDocument, insertReference: insertReference, waitForTask: waitForTask,
    heartbeatTask: function (waitId, options) { return reportTask('heartbeatTask', waitId, options); },
    finishTask: function (waitId, options) { return reportTask('finishTask', waitId, options); },
    siteWaitControl: function (waitId) { return reportTask('siteWaitControl', waitId); } });
  try { Object.defineProperty(window, 'flops', { value: api, writable: false, configurable: false, enumerable: false }); }
  catch (e) { window.flops = api; }
})()`;

// Pending asynchronous showDocument requests (JS dialogs live in cobrowserDialogs).
const dialogWaiters = new Map();
let dialogReqSeq = 0;
let dialogProtocolReady = false;
/** 抓一张「页面此刻的样子」当视口定格图。
 *
 *  两个消费场景，同一张图：① 弹窗挂起（页面冻着等应答）② DOM 浮层要浮到视口上（原生视图
 *  必须让位）。两者都得先把画面留住再把原生视图挪开，否则面板会闪出一块空白。
 *
 *  **必须用 webContents.capturePage()，绝不能用本文件里的 capturePng()** —— 后者先试 CDP 的
 *  Page.captureScreenshot，而那条路在渲染器被同步对话框阻塞时**永远不返回**（实测 /tmp/dp17：
 *  4004ms 超时仍 pending）。capturePage 取的是合成器手上已有的那一帧，冻着照样拿得到：实测
 *  20ms 返回，中心像素与冻结前的基线**完全一致**。
 *
 *  为什么一张静态图就够：弹窗弹出时页面**真的**是静止的（JS 线程正在等待对话框应答，什么都动不了），
 *  所以定格与"实时画面"在视觉上没有任何区别。叠一个透明 WebContentsView 来保持"真·实时"，
 *  换到的是同一张画面，却要多管一个原生 view 的生命周期、层级、尺寸同步和一套独立的弹窗 UI。
 *
 *  另一条路（DOM 半透明遮罩盖住原生视图）是不可能的，已实测：主窗口的 contentView.children 里
 *  **只有子 view**，BrowserWindow 自己的 webContents 不在其中 —— 它是窗口底层，任何 addChildView
 *  的 view 都合成在它之上，没有哪个 index 能把浏览器视图塞到 DOM 底下。 */
async function captureViewportStill(win) {
  if (!win || windows.get(win.id) !== win) return null;
  const sequence = win.navigation?.snapshot().sequence;
  if (navigationOverlay(win.navigation?.snapshot())) return null;
  try {
    const img = await Promise.race([win.view.webContents.capturePage(), waitMs(1000).then(() => null)]);
    if (!img || img.isEmpty() || navigationOverlay(win.navigation?.snapshot()) || sequence !== win.navigation?.snapshot().sequence) return null;
    // JPEG 而非 PNG：一次性背景板，体积远比保真重要（1280×800 的 PNG 动辄几百 KB）。
    return "data:image/jpeg;base64," + img.toJPEG(72).toString("base64");
  } catch (_e) {
    return null; // 抓不到就退回空背景 —— 比让弹窗迟迟不出现要好
  }
}

/** 抓一张**反映当前实时状态**的定格图（用 CDP 截图，会强制离屏渲染当前 DOM/布局）。
 *
 *  与 captureViewportStill（capturePage 取合成器已有帧）的区别：调缩放时原生视图正 setVisible(false)
 *  让位，capturePage 拿到的往往是旧帧；CDP Page.captureScreenshot 对隐藏视图照样离屏渲染（frame.grab
 *  同理），能抓到缩放后的新画面。**仅限页面未冻结的场景**（overlay/缩放）——弹窗冻结时 CDP 会永久
 *  挂起（见 captureViewportStill 注释），那条路仍走 capturePage。 */
async function captureViewportStillFresh(win) {
  if (!win || windows.get(win.id) !== win) return null;
  const sequence = win.navigation?.snapshot().sequence;
  if (navigationOverlay(win.navigation?.snapshot())) return null;
  try {
    if (ensureDebugger(win)) {
      const res = await Promise.race([
        cdp(win, "Page.captureScreenshot", { format: "jpeg", quality: 72, captureBeyondViewport: false }),
        waitMs(1000).then(() => null),
      ]);
      if (res && res.data && !navigationOverlay(win.navigation?.snapshot()) && sequence === win.navigation?.snapshot().sequence) return "data:image/jpeg;base64," + res.data;
    }
  } catch (_e) {}
  return captureViewportStill(win); // 兜底：debugger 不可用 / CDP 失败
}

function dialogJson(obj) {
  return new Response(JSON.stringify(obj), {
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" },
  });
}

function findWindowByDialogNonce(nonce) {
  if (!nonce) return null;
  for (const win of windows.values()) if (win._dialogNonce === nonce) return win;
  return null;
}

// ── 下载接管 ─────────────────────────────────────────────────────────────────
//
// **不挂 will-download 的后果是死锁**：Electron 默认行为是弹系统 Save 对话框——那是 OS 原生
// sheet，不是 DOM，我们那套 CDP 弹窗接管（Page 域，只管 alert/confirm/prompt）对它完全无效。
// agent 没有任何工具能关掉它，而它还盖在应用上挡着用户。任何下载型链接都会踩到。
//
// 接管之后：自动落盘到 userData/downloads/<对话>/，并分两个阶段把事件推给 agent
// （触发时 + 完成时，见 reportDownloadEvent）。中途进度**不推**：下载是秒级到分钟级的事，
// 每变一次就塞一条 isMeta 会把对话冲垮；agent 需要时自己 local_read_file / 看目录即可。
let downloadHandlerAttached = false;

/** 每对话一个下载目录。对话 id 直接做目录名不安全（可能含 / 等），做一次保守净化。 */
function downloadDirFor(gkey) {
  const safe = String(gkey || GLOBAL_GROUP).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || GLOBAL_GROUP;
  const dir = path.join(app.getPath("userData"), "downloads", safe);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** 同名文件不覆盖：a.zip → a (1).zip → a (2).zip，与浏览器习惯一致。 */
function uniqueSavePath(dir, filename) {
  const base = String(filename || "download").replace(/[/\\]/g, "_") || "download";
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let p = path.join(dir, base);
  for (let i = 1; i < 1000 && fs.existsSync(p); i += 1) p = path.join(dir, `${stem} (${i})${ext}`);
  return p;
}

/** 找出触发下载的那个窗口（webContents 反查注册表）。 */
function windowByWebContents(wc) {
  if (!wc) return null;
  for (const [, win] of windows) {
    try {
      if (win.view && win.view.webContents === wc) return win;
    } catch (_e) {}
  }
  return null;
}

function ensureDownloadHandler() {
  if (downloadHandlerAttached) return;
  let ses;
  try {
    ses = session.fromPartition(BROWSER_PARTITION);
  } catch (_e) {
    return;
  }
  if (!ses) return;
  downloadHandlerAttached = true;
  ses.on("will-download", (_event, item, wc) => {
    let gkey = GLOBAL_GROUP;
    let srcWin = null;
    try {
      srcWin = windowByWebContents(wc);
      if (srcWin) {
        gkey = presentingConvKeyForWindow(srcWin.id) || groupKeyOf(srcWin.ownerConversationId);
        srcWin._memoryActiveDownloads = Number(srcWin._memoryActiveDownloads || 0) + 1;
        noteMemoryUse(srcWin);
      }
    } catch (_e) {}

    const id = `bdl-${crypto.randomBytes(8).toString("hex")}`;
    let savePath = "";
    try {
      savePath = uniqueSavePath(downloadDirFor(gkey), item.getFilename());
      // 设了 savePath 就不会弹系统对话框——这一句是整个接管的要害。
      item.setSavePath(savePath);
    } catch (_e) {}

    const url = (() => {
      try {
        return item.getURL() || "";
      } catch (_e) {
        return "";
      }
    })();
    const filename = (() => {
      try {
        return item.getFilename() || "";
      } catch (_e) {
        return "";
      }
    })();
    const totalBytes = (() => {
      try {
        return Number(item.getTotalBytes()) || 0;
      } catch (_e) {
        return 0;
      }
    })();

    // ① 触发阶段：立刻告诉 agent「下载开始了，会落到哪」。**不等 done** —— 大文件可能要很久，
    //    而 agent 此刻多半正卡在"我点了一下，什么都没发生"的困惑里。
    reportDownloadEvent({
      taskId: id,
      phase: "started",
      conversationId: gkey,
      url,
      filename,
      savePath,
      totalBytes,
    });

    item.once("done", (_e2, state) => {
      if (srcWin) srcWin._memoryActiveDownloads = Math.max(0, Number(srcWin._memoryActiveDownloads || 0) - 1);
      let receivedBytes = 0;
      try {
        receivedBytes = Number(item.getReceivedBytes()) || 0;
      } catch (_e3) {}
      // ② 完成阶段。**task_id 必须与 started 那条相同**（都用 id）：前端「运行中后台任务」圆点
      //    （tab ⏳）按 task_id 配对——running 增量点亮、终态增量按同一 id 熄灭。曾用 `${id}-done`
      //    让两阶段 id 不同，导致 started 点亮的 bdl-X 永远等不到匹配的熄灭增量、tab 一直转圈。
      //    服务端 SETNX 去重已改为按 (task_id, phase) 复合键，同 id 两阶段都能处理、不会被当重发丢弃。
      reportDownloadEvent({
        taskId: id,
        phase: "done",
        conversationId: gkey,
        url,
        filename,
        savePath,
        totalBytes,
        receivedBytes,
        state: String(state || ""),
      });
      // 下载型链接常以 target=_blank 打开：站点先开一个窗口，服务端回 Content-Disposition，
      // Chromium 把导航转成下载，那个窗口就永远停在 about:blank。留着只会污染标签条、
      // 并让 agent 以为"打开了一个空页面"。这里顺手收掉——只收**被动且确实空白**的那种。
      try {
        if (srcWin && srcWin.passive && windows.has(srcWin.id)) {
          const cur = srcWin.view.webContents.getURL() || "";
          if (!cur || cur === "about:blank") destroyWindow(srcWin.id, { forget: true });
        }
      } catch (_e4) {}
    });
  });
}

/** 把下载事件送去执行端 core（127.0.0.1:18300），由它经既有 WS 异步事件通道转发给服务端，
 *  最终以 isMeta 消息穿插进对话 / 或在会话空闲时自主唤起一轮 run。
 *
 *  **为什么绕这一圈**：isMeta 那条链路的起点在执行端（bg_task_registry 的 async_event_sender
 *  → WS → server → pending_task_events → drain 成 isMeta），主进程根本不在链路上，也没有
 *  用户 token。而主进程本来就在用 HTTP 调 core（见 main/runtime.js），复用这条通路最省。
 *  fire-and-forget：core 没起来/没登录时下载照常完成，只是 agent 收不到通知，不该因此报错。 */
function reportDownloadEvent(payload) {
  postToCore("/core/browser/download_event", payload);
}

/** 把一条事件 fire-and-forget 地送去执行端 core。下载与等待共用。 */
function postToCore(pathname, payload) {
  try {
    const body = Buffer.from(JSON.stringify(payload || {}), "utf8");
    const base = process.env.FLOPS_RUNTIME_URL || "http://127.0.0.1:18300";
    const u = new URL(pathname, base);
    const req = http.request(
      {
        ...requestOptions(),
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": body.length },
        timeout: 5000,
      },
      (res) => res.resume(),
    );
    req.on("error", () => {});
    req.on("timeout", () => req.destroy());
    req.end(body);
  } catch (_e) {}
}

// ── 等待画面变化 ─────────────────────────────────────────────────────────────
//
// 场景：agent 弹出一个"请扫码"之类的界面，需要**真人做完某件事**页面才会变。此前它只能在
// LLM 层反复调 read 轮询——每轮一次完整往返，等几分钟就是几十次调用，用户还看着它空转。
//
// **watcher 放在主进程**（页面就在这一层），完成/超时经 HTTP → core → 既有 WS 事件通道回报，
// 与下载事件同一条已验证的链路。**刻意不注册进 bg_task_registry**：那套东西与真实子进程
// 深度耦合（_watch_proc 里 proc.wait()、stop 走进程组、log 文件读 tail），塞一个"没有进程的
// 等待"进去要同时伪造 proc / log / exit_code 三样，收益只有 local_task_list 能看见它。
// 取消改由本模块的 wait.cancel 提供，代价小得多。
const activeWaits = new Map(); // waitId -> { cancelled: bool, closed: bool, windowId: string }

/** 窗口没了 → 取消挂在它身上的后台 wait。**由 destroyWindow 统一调用。**
 *
 *  少了这一句，被关掉（或被 reconcileEntities 回收掉）的窗口上那个 watcher 会继续空转到超时：
 *  sampleWaitState 的每一次取样都会静默失败（webContents 已销毁），于是它既不会命中条件、
 *  也察觉不到自己在等一个已经不存在的页面，最长能空跑 30 分钟。
 *
 *  标 closed（而不是复用 cancelled 的静默语义）是为了让结果**照常回报**一条 isMeta：
 *  agent 发起后台等待后就在等这条事件，它并不知道标签被人关了——静默丢弃等于让它永远等下去。
 *  wait.cancel 那条路仍然静默，因为那是 agent 自己发的，它当然知道。 */
function cancelWaitsForWindow(wid) {
  if (!wid) return;
  for (const [, rec] of activeWaits) {
    if (rec && rec.windowId === wid && !rec.cancelled) {
      rec.cancelled = true;
      rec.closed = true;
    }
  }
}

/** 页面可见文本。判定「画面变了」用它取 hash —— 比像素 diff 便宜得多，也比只看 URL 灵敏
 *  （SPA 扫码成功常常不换 URL，只是弹层消失）。截断 20k 字符：再长对"变没变"没有增益。 */
const WAIT_TEXT_JS = `(() => {
  try {
    const t = (document.body && document.body.innerText) || '';
    return t.replace(/\\s+/g, ' ').trim().slice(0, 20000);
  } catch (e) { return ''; }
})()`;

const selectorPresentJS = (sel) =>
  `(() => { try { return !!document.querySelector(${JSON.stringify(String(sel))}); } catch (e) { return null; } })()`;

function hashText(s) {
  return crypto.createHash("sha1").update(String(s || ""), "utf8").digest("hex");
}

/** 采一次样：URL + 文本 hash + 各 selector 是否存在。 */
async function sampleWaitState(win, until) {
  const out = { url: "", textHash: "", selectors: {} };
  try {
    out.url = win.view.webContents.getURL() || "";
  } catch (_e) {}
  if (until.text_changed) {
    try {
      out.textHash = hashText(await jsInWinBounded(win, WAIT_TEXT_JS, 3000));
    } catch (_e) {}
  }
  for (const key of ["selector_appears", "selector_gone"]) {
    const sel = until[key];
    if (!sel) continue;
    try {
      out.selectors[sel] = await jsInWinBounded(win, selectorPresentJS(sel), 3000);
    } catch (_e) {
      out.selectors[sel] = null;
    }
  }
  return out;
}

/** 拿当前样本与基线比：命中任一条件即返回原因，否则返回 ""。 */
function matchWaitCondition(until, base, cur) {
  if (until.url_changed && base.url && cur.url && cur.url !== base.url) {
    return `url_changed:${cur.url}`;
  }
  if (until.selector_appears && cur.selectors[until.selector_appears] === true) {
    return `selector_appears:${until.selector_appears}`;
  }
  if (until.selector_gone && cur.selectors[until.selector_gone] === false) {
    return `selector_gone:${until.selector_gone}`;
  }
  if (until.text_changed && base.textHash && cur.textHash && cur.textHash !== base.textHash) {
    return "text_changed";
  }
  return "";
}

/** 等待主循环。返回 { changed, reason, url, title, elapsed_seconds, timed_out, cancelled }。
 *
 *  文本变化要求**连续两次采样一致**才算数：页面上有时钟、轮播、倒计时的话，单次比较会一直
 *  "变"，等于秒回一个假阳性。URL / selector 是离散事件，不需要这道防抖。 */
async function runWaitLoop(win, until, timeoutMs, pollMs, waitId) {
  const started = nowMs();
  const base = await sampleWaitState(win, until);
  let pendingReason = "";
  let interval = Math.max(250, pollMs);
  while (nowMs() - started < timeoutMs) {
    const rec = waitId ? activeWaits.get(waitId) : null;
    if (rec && rec.cancelled) {
      return {
        changed: false,
        cancelled: true,
        // closed = 窗口被销毁导致的取消（见 cancelWaitsForWindow）：这一种要照常回报给 agent。
        closed: !!rec.closed,
        reason: rec.closed ? "window_closed" : "",
        elapsed_seconds: Math.round((nowMs() - started) / 1000),
      };
    }
    await waitMs(interval);
    interval = Math.min(3000, Math.round(interval * 1.3)); // 退避：人类动作是秒级，不必越等越密
    let cur;
    try {
      cur = await sampleWaitState(win, until);
    } catch (_e) {
      continue;
    }
    const reason = matchWaitCondition(until, base, cur);
    if (!reason) {
      pendingReason = "";
      continue;
    }
    if (reason === "text_changed") {
      // 防抖：要求**连续两拍内容彼此一致、且都与原始基线不同** —— 即"页面确实变了并且稳定
      // 下来了"。基线**不能**跟着更新：那样第一拍会把新内容当成新基线，第二拍页面稳定时反而
      // 比不出差异，真正的一次性变化被永久吞掉；而时钟/轮播这种每拍都不同的页面倒会立刻命中。
      // （这正是上一版的写法，两个方向都反了。）
      if (!pendingReason || pendingReason !== cur.textHash) {
        pendingReason = cur.textHash;
        continue;
      }
    }
    let title = "";
    try {
      title = win.view.webContents.getTitle() || "";
    } catch (_e) {}
    return {
      changed: true,
      reason,
      url: cur.url,
      title,
      elapsed_seconds: Math.round((nowMs() - started) / 1000),
    };
  }
  let url = "";
  try {
    url = win.view.webContents.getURL() || "";
  } catch (_e) {}
  return { changed: false, timed_out: true, url, elapsed_seconds: Math.round((nowMs() - started) / 1000) };
}

/** 后台模式的结果回报：与下载事件同一条通道（core → WS → server → isMeta）。 */
function reportWaitEvent(payload) {
  postToCore("/core/browser/wait_event", payload);
}

/** 注册协议处理器。**必须在任何页面加载之前**完成，由 configure() 在 app ready 后立即调用。 */
function ensureDialogProtocol() {
  if (dialogProtocolReady) return;
  try {
    // 视图跑在 persist:flopsbrowser 分区里，处理器就必须注册在**那个 session** 上；
    // 注册到 defaultSession 对这些视图不生效。
    session.fromPartition(BROWSER_PARTITION).protocol.handle(DIALOG_SCHEME, (req) => onDialogRequest(req));
    dialogProtocolReady = true;
  } catch (e) {
    console.error("[browser] dialog protocol register failed:", (e && e.message) || e);
  }
}

/** Asynchronous webpage showDocument transport; retired dialog URLs fail explicitly. */
async function onDialogRequest(req) {
  let u;
  try { u = new URL(req.url); } catch { return dialogJson({ success: false, reason: 'bad-url' }); }
  if (u.host !== 'show-document') return dialogJson({ success: false, reason: 'unsupported-request' });
  const win = findWindowByDialogNonce(u.searchParams.get('n') || '');
  if (!win) return dialogJson({ success: false, reason: 'unknown-window' });
  return onShowDocumentRequest(req, u, win);
}

/** 窗口销毁 / debugger 掉线时，把它挂起的请求全部按取消放行 —— 否则那个页面会一直冻着。 */
function abortDialogWaiters(winId) {
  // 只调 finish，**不要先 delete**：finish 靠 map 里还在不在来保证「只应答一次」，
  // 先删掉的话它会直接 return，那个 promise 永远悬着 —— 正是我们想避免的死冻。
  for (const entry of Array.from(dialogWaiters.values())) {
    if (entry.winId === winId) {
      try {
        entry.finish(false, null);
      } catch (_e) {}
    }
  }
}

// ── 网页请求「在 Cocoder 打开本地路径」（window.flops.showDocument）────────────────
/** 查看端多久没裁决就按超时放行。比对话框略长：这条路上可能要弹目录选择框、让人改路径。 */
const SHOW_DOCUMENT_TIMEOUT_MS = 180 * 1000;
/** 每窗口每分钟最多几次请求。 */
const SHOW_DOCUMENT_RATE_PER_MIN = 10;
/** 未获永久授权的站点收到的**否定**应答统一延迟到至少这么久才回：把"立刻被拒（路径不存在 / 不在根内，
 *  查看端自动否决）"与"人看了卡才拒"在时序上抹平一点，别让站点靠响应时间探测本地文件。 */
const SHOW_DOCUMENT_MASKED_NEGATIVE_FLOOR_MS = 1500;

function headerOf(req, name) {
  try {
    return String((req && req.headers && req.headers.get(name)) || "").trim();
  } catch (_e) {
    return "";
  }
}

function originOfUrl(u) {
  try {
    const x = new URL(String(u || ""));
    if (x.protocol !== "http:" && x.protocol !== "https:") return "";
    return x.origin;
  } catch (_e) {
    return "";
  }
}

/** 把 uri / path 解析成一条**绝对路径**字符串（不碰文件系统）。收：file:///abs、file://localhost/abs、
 *  POSIX 绝对路径、Windows 盘符路径。拒：相对路径、~、其它 scheme。返回 "" 表示非法。 */
function parseShowDocumentTarget(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return "";
  if (/^file:/i.test(s)) {
    let u;
    try {
      u = new URL(s);
    } catch (_e) {
      return "";
    }
    if (u.host && u.host !== "localhost") return "";
    let p;
    try {
      p = decodeURIComponent(u.pathname);
    } catch (_e) {
      return "";
    }
    // file:///C:/x → C:/x（Windows 盘符前面那个 / 是 URI 语法带的）
    if (/^\/[a-zA-Z]:[/\\]/.test(p)) p = p.slice(1);
    return isAbsoluteFsPath(p) ? p : "";
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s) && !/^[a-zA-Z]:[/\\]/.test(s)) return ""; // 别的 scheme
  return isAbsoluteFsPath(s) ? s : "";
}

function isAbsoluteFsPath(p) {
  return /^(\/|[a-zA-Z]:[/\\])/.test(String(p || ""));
}

function parseShowDocumentSelection(raw) {
  if (!raw) return null;
  try {
    const sel = JSON.parse(String(raw));
    const st = sel && sel.start && Number.isFinite(Number(sel.start.line)) ? Number(sel.start.line) : null;
    if (st == null || st < 0) return null;
    const en = sel.end && Number.isFinite(Number(sel.end.line)) ? Math.max(st, Number(sel.end.line)) : st;
    // LSP 零基 → 编辑器一基
    return { lineStart: Math.floor(st) + 1, lineEnd: Math.floor(en) + 1 };
  } catch (_e) {
    return null;
  }
}

/** 协议处理器：flops-dlg://show-document/?n=<nonce>&u=<uri>&d=<deviceId>&s=<selection>
 *
 *  安全层次（缺一不可）：
 *    0. nonce ↔ 存活窗口（调用方已查好传进来）；请求的 Origin 头必须 == 该窗口**此刻**顶层 origin
 *       （挡住第三方 iframe 借宿主窗口的 nonce 发请求）；每窗口同时只挂一个、每分钟限次。
 *    1. 路径形状合法（绝对路径 / file URI），**不在这里碰文件系统**——查看端决定在哪台执行端解析。
 *    2. 挂起 → 查看端（本机 / 远端）按授权表决定是自动执行还是弹卡；路径是否落在 Cocoder 根内、
 *       realpath / stat 都由查看端经 showdoc.resolve 在目标执行端上做。
 *    3. 应答经 showdoc.answer 回来：未授权站点的否定应答一律抹成 declined（不区分不存在 / 不在根内 /
 *       人拒绝），且至少延迟 SHOW_DOCUMENT_MASKED_NEGATIVE_FLOOR_MS 才回。 */
async function onShowDocumentRequest(req, u, win) {
  const q = u.searchParams;
  const pageOrigin = originOfUrl(win.view && !win.view.webContents.isDestroyed() ? win.view.webContents.getURL() : win.url);
  // 来源核对。自定义协议的请求头里**没有** Origin / Referer（实测只有 accept 与 user-agent），但 Request 对象的
  // referrer 属性是有的（Chromium 自己填的，页面 JS 改不了）：有就必须与窗口此刻的顶层 origin 一致；没有
  // （站点 Referrer-Policy: no-referrer）就只靠 nonce——它只装在顶层 frame 的闭包里，跨域 iframe 拿不到。
  let reqOrigin = "";
  try {
    reqOrigin = originOfUrl(req.referrer || "");
  } catch (_e) {}
  if (!pageOrigin || (reqOrigin && reqOrigin !== pageOrigin)) return dialogJson({ success: false, reason: "forbidden" });
  if (isAuxHosted(win.id) && !getAuxPresentation(win.id)?.presented) {
    return dialogJson({ success: false, reason: "cancelled" });
  }
  if (win.pendingShowDocument) return dialogJson({ success: false, reason: "busy" });
  const now = nowMs();
  win._showDocTimes = (win._showDocTimes || []).filter((t) => now - t < 60 * 1000);
  if (win._showDocTimes.length >= SHOW_DOCUMENT_RATE_PER_MIN) return dialogJson({ success: false, reason: "busy" });
  win._showDocTimes.push(now);

  const targetPath = parseShowDocumentTarget(q.get("u"));
  if (!targetPath) return dialogJson({ success: false, reason: "invalid-path" });

  const requestId = `s${++dialogReqSeq}`;
  return await new Promise((resolve) => {
    let done = false;
    const finish = (accepted, extra) => {
      if (done || !dialogWaiters.has(requestId)) return; // 只应答一次
      done = true;
      clearTimeout(entry.timer);
      dialogWaiters.delete(requestId);
      if (win.pendingShowDocument && win.pendingShowDocument.requestId === requestId) {
        win.pendingShowDocument = null;
        broadcastWindowConvs(win.id); // 让查看端把卡收起来
      }
      const x = extra && typeof extra === "object" ? extra : {};
      if (accepted) {
        resolve(dialogJson({ success: true, ...(x.kind ? { kind: x.kind } : {}) }));
        return;
      }
      // 未授权站点：抹平原因 + 时序地板。授权站点（expose）：如实返回，方便它自己的开发者调试。
      const reason = x.expose ? String(x.reason || "declined") : "declined";
      const elapsed = nowMs() - now;
      const wait = x.expose ? 0 : Math.max(0, SHOW_DOCUMENT_MASKED_NEGATIVE_FLOOR_MS - elapsed);
      setTimeout(() => resolve(dialogJson({ success: false, reason })), wait);
    };
    const entry = {
      finish,
      winId: win.id,
      timer: setTimeout(() => finish(false, { reason: "timeout", expose: true }), SHOW_DOCUMENT_TIMEOUT_MS),
    };
    dialogWaiters.set(requestId, entry);
    win.pendingShowDocument = {
      requestId,
      origin: pageOrigin,
      url: win.url || "",
      path: targetPath,
      uri: String(q.get("u") || ""),
      // 页面声称的执行端（可选）。查看端只把它当默认值，仍要核对它是不是自己认识的设备。
      deviceId: String(q.get("d") || "").trim(),
      selection: parseShowDocumentSelection(q.get("s")),
      at: now,
    };
    broadcastWindowConvs(win.id); // 查看端据此弹卡 / 自动执行
  });
}

/** 中止某窗口挂起的 showDocument（顶层导航 / 窗口销毁走 abortDialogWaiters 亦会覆盖到）。 */
function abortShowDocument(win, reason) {
  const p = win && win.pendingShowDocument;
  if (!p) return;
  const reqId = p.requestId;
  const entry = dialogWaiters.get(reqId);
  if (entry) {
    try {
      entry.finish(false, { reason: reason || "aborted", expose: true });
    } catch (_e) {}
  } else {
    win.pendingShowDocument = null;
  }
  if (isAuxHosted(win.id)) {
    try {
      auxHostBridge?.onShowDocumentAborted?.(win.id, groupKeyOf(win.ownerConversationId), reqId);
    } catch (_e) {}
  }
}

/** 在**本机**文件系统上解析一条路径并判定它落在哪个根内。查看端把目标执行端的根列表一并发来，
 *  两边都 realpath 后按分段前缀比对：根内的符号链接指向根外 → realpath 后不在根内 → 不命中（防逃逸）。
 *  返回 { ok, exists, kind:"file"|"dir"|"other"|null, realPath, matchedRoot:{ path, realPath }|null, openPath }。
 *  openPath = 以 matchedRoot.path（用户加根时的写法）为前缀重新拼出的路径——Cocoder 的 tab key /
 *  树节点都按根的原始写法索引，用它才能对上。 */
async function resolveShowDocumentPath(rawPath, roots) {
  const input = String(rawPath || "").trim();
  if (!isAbsoluteFsPath(input)) return { ok: false, error: "invalid-path" };
  const resolved = path.resolve(input);
  let realPath = "";
  let kind = null;
  try {
    realPath = await fs.promises.realpath(resolved);
    const st = await fs.promises.stat(realPath);
    kind = st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch (_e) {
    return { ok: true, exists: false, kind: null, realPath: "", matchedRoot: null, openPath: "" };
  }
  const list = Array.isArray(roots) ? roots.map((r) => String(r || "").trim()).filter(Boolean) : [];
  let matched = null;
  for (const r of list) {
    let rr = "";
    try {
      rr = await fs.promises.realpath(path.resolve(r));
    } catch (_e) {
      continue; // 根本身已不存在：跳过
    }
    if (fsPathWithin(realPath, rr)) {
      matched = { path: r, realPath: rr };
      break;
    }
  }
  let openPath = "";
  if (matched) {
    // 相对段按原始大小写取（不能用 canonicalFsPath——它为了比较把大小写压平了）
    const rel = stripFirmlink(realPath).slice(stripFirmlink(matched.realPath).length);
    openPath = matched.path.replace(/[/\\]+$/, "") + rel;
  }
  return { ok: true, exists: true, kind, realPath, matchedRoot: matched, openPath };
}

/** 分隔符归一 + 去尾斜杠 + macOS 的 /System/Volumes/Data 固件链接剥成 /（同一目录的两种拼法，realpath 不会互相归一）。 */
function stripFirmlink(p) {
  let s = String(p || "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "darwin" && s.startsWith("/System/Volumes/Data/")) s = s.slice("/System/Volumes/Data".length);
  return s;
}

/** 比较用的规范形：stripFirmlink 之上再压平大小写（Windows / macOS 默认卷大小写不敏感）。 */
function canonicalFsPath(p) {
  const s = stripFirmlink(p);
  return process.platform === "darwin" || process.platform === "win32" ? s.toLowerCase() : s;
}

function fsPathWithin(childReal, rootReal) {
  const c = canonicalFsPath(childReal);
  const r = canonicalFsPath(rootReal);
  if (!c || !r) return false;
  return c === r || c.startsWith(r + "/");
}

/** Policy stays in the main process; no renderer evaluation while it is blocked. */
async function setDialogPolicy(win, policy) {
  return win.dialogs?.setPolicy(policy) === true;
}

function restoreDialogs(win) {
  if (!win || win._dialogUsers) return;
  win.dialogs?.setPolicy('ask');
}

// Remote input retains the same lifetime dialog controller and resets agent policy.
async function prepareRemoteDialogInput(win) {
  return await ensureDebuggerReady(win) && await setDialogPolicy(win, 'ask');
}

/** 读走「agent 预声明策略被就地应答掉」的那条记录（读后即清，避免下一次动作重复上报）。
 *
 *  记录由主进程 dialog controller 写入，不需要在已阻塞的页面里执行脚本。 */
function takeOverriddenDialog(win) {
  const m = win.lastOverriddenDialog || null;
  win.lastOverriddenDialog = null;
  return m;
}

const AUTO_DISMISS_REPORT_MS = 2 * 60 * 1000;

async function handleDialog(win, args = {}) {
  return win.dialogs?.answer(args) || { ok: false, error: 'dialog adapter unavailable' };
}

/** CDP provides page/debug/screencast events, never dialog presentation ownership. */
function ensureDebugger(win) {
  // Defense in depth: private WebContents are never ordinary registry members.
  if (!win || windows.get(win.id) !== win) return false;
  if (win.debuggerAttached) return true;
  try {
    const dbg = win.view.webContents.debugger;
    dbg.attach("1.3");
    win.debuggerAttached = true;
    if (!win._dialogHooked) {
      win._dialogHooked = true;
      dbg.on("message", (_event, method, params) => {
        if (method === 'Target.attachedToTarget' && params?.targetInfo?.type === 'iframe') {
          const send = (name, args) => dbg.sendCommand(name, args, params.sessionId);
          void installFrameNavigation(send, process.platform === 'darwin')
            .catch(error => { if (!win.view.webContents.isDestroyed()) console.warn('[browser] iframe navigation utility unavailable:', error.message); });
          void installMemorySaverSignals(send).catch(error => {
            setMemoryInspectionFailure(win, 'frame-signal-install-failed');
            if (!win.view.webContents.isDestroyed()) console.warn('[browser] iframe memory signals unavailable:', error.message);
          });
          return;
        }
        if (method === 'Runtime.bindingCalled' && params?.name === NAVIGATION_BINDING) {
          try {
            const payload = JSON.parse(params.payload);
            if (payload.kind === 'navigation') win._relayPageNavigation?.(payload.data);
            else if (payload.kind === 'zoom') win._zoomShortcut?.(payload.data);
          } catch {}
          return;
        }
        if (method === 'Runtime.bindingCalled' && params?.name === MEMORY_SIGNAL_BINDING) {
          try {
            const payload = JSON.parse(params.payload);
            if (payload.kind === 'ready' && payload.top === true) {
              win._memorySignalsReadyObserved = true;
              if (win._memorySignalsInstalled &&
                  win._memoryInspectionFailure === 'current-document-unverified' &&
                  !win._memoryInputBeforeSignalReady) {
                clearMemoryInspectionFailure(win);
              }
              if (win._memorySignalsInstalled && !win._memoryInspectionFailed) {
                win._memoryDocumentSignalsReady = true;
              }
            } else if (payload.kind === 'user-edit') {
              if (!win._memorySignalsReadyObserved) win._memoryInputBeforeSignalReady = true;
              win._memoryUserEdits = true;
              win._memoryFormInteraction = true;
              win._memoryUserInteraction = true;
              noteMemoryUse(win);
            } else if (payload.kind === 'form-interaction') {
              if (!win._memorySignalsReadyObserved) win._memoryInputBeforeSignalReady = true;
              win._memoryFormInteraction = true;
              win._memoryUserInteraction = true;
              noteMemoryUse(win);
            } else if (payload.kind === 'user-interaction') {
              if (!win._memorySignalsReadyObserved) win._memoryInputBeforeSignalReady = true;
              win._memoryUserInteraction = true;
              noteMemoryUse(win);
            } else if (payload.kind === 'dynamic-content') {
              win._memoryDynamicContent = true;
            }
          } catch {}
          return;
        }
        // **热路径**：Page.enable 之后 lifecycle 事件（frameNavigated/loadEventFired…）会密集推送，
        // 这里必须第一时间按前缀弹开，不做任何多余工作。
        if (!method || method.charCodeAt(0) !== 80 /* 'P' */) return;
        // 推流热路径：开流时每合成一帧来一条，必须排在最前面，且不做任何多余工作。
        if (method === "Page.screencastFrame") {
          onScreencastFrame(win, params || {});
          return;
        }
        // Electron's -run-dialog callback owns all JS dialogs. CDP observations
        // must not overwrite or clear that ownership.
      });
    }
    // 命令不需要 enable，事件才需要。截图（Page.captureScreenshot）此前一直没 enable 也能用。
    // 这里是 fire-and-forget，**存下 promise** 供 ensureDebuggerReady 等待（见那里的注释）。
    if (!win._pageEnablePromise) {
      win._pageEnablePromise = cdp(win, "Page.enable").then(
        async () => {
          win._pageEnabled = true;
          if (win._bootstrapDone) {
            try { await installNewDocumentScripts(win); } catch (error) { console.warn('[browser] frame utilities unavailable:', error.message); }
          }
        },
        () => { win._pageEnablePromise = null; },   // 失败则允许下次重试
      );
    }
    return true;
  } catch (_e) {
    win.debuggerAttached = false;
    return false;
  }
}

/** 确保 debugger 已挂且 Page 域开始投递调试/画面事件；dialog controller 独立工作。
 *
 *  **注意超时兜底不是可选的**：实测在「尚未加载任何文档」的 WebContentsView 上发 Page.enable
 *  会**永久挂住**（探针在这里死过一次，日志停在 attach 之后就再无输出）。本函数的调用方都已
 *  经过 ensureActiveWindow、窗口必有文档，但仍加上限，避免任何边角情况把命令拖死。 */
async function ensureDebuggerReady(win) {
  if (!ensureDebugger(win)) return false;
  if (win._pageEnabled) return true;
  if (win._pageEnablePromise) {
    await Promise.race([win._pageEnablePromise, waitMs(1500)]);
  }
  return true;
}

async function cdp(win, method, params) {
  if (!win || windows.get(win.id) !== win) throw Error('window unavailable');
  return win.view.webContents.debugger.sendCommand(method, params || {});
}

// ── 帧推流（跨机看画面）：Page.startScreencast ────────────────────────────────────
//
// 与老的 frame.grab 轮询的区别：帧由 Chromium 在**合成那一刻**就编码好推过来，取帧方只是把
// 队列里最新的一张拿走。实测（同一动画页，1200x800）：
//   · captureScreenshot：可见 ~75ms/帧、隐藏 ~1075ms/帧，JPEG q50 ≈ 32.6KB
//   · startScreencast  ：满速 ~92fps，JPEG q60 ≈ 9.2KB（小 3.5 倍 —— 它编的是合成器的缩放帧）
//   · 静止页面 3s 只推 1 帧（没有新合成就没有帧）→ 不动的页面带宽几乎为零
//
// **背压是懒 ack 做的**：CDP 规定未 ack 的帧最多 3 张（实测正是 3 张后停推，补 ack 立即恢复）。
// 我们**只在帧被取走时才 ack**，于是 Chromium 的产帧速率自动收敛到观看端的消费速率 ——
// 看得慢就编得少，省的是执行端的 CPU。取走时把被跳过的旧帧一并 ack（它们已经没用了）。
const VP9_BITRATES = [4000000, 2500000, 1500000, 900000, 600000];
const FRAME_STREAM_IDLE_MS = 6000; // 这么久没人来取帧就自动停（面板关了/切走了/网断了）

// ── 自适应画质（抄自 HoloViewerPy 的工程做法：发送端梯度 + 跟不上就降档）─────────────────
//
// 为什么需要：真实网页一帧 1600 宽 q55 ≈ **157KB**（实测 Wikipedia 持续滚动），滚动时产帧
// 13fps 就是 17Mbps——公网上的执行端上行根本吃不下。而静止页面 3s 只产 1 帧，带宽近零。
// 也就是说"贵"只发生在运动的那几秒，正好是人眼对清晰度最不敏感的那几秒。
//
// 档位：降档时先降质量（便宜、无重排），到底了再降分辨率；升档反过来（先恢复分辨率）。
// 与 HoloViewerPy 的 bitrate/scale 两级梯度同构。
// 档位是一张**实测排好序的 (scale, quality) 表**，不是两个独立旋钮。
//
// 为什么不是两个旋钮：实测同一张真实网页持续滚动（Wikipedia，1440x900 视口）——
//   质量轴（宽固定 1600）：q70 196KB → q55 162 → q40 138 → q30 119 → q20 96
//   尺寸轴（质量固定 55）：1.0 161KB → 0.7 96 → 0.5 55 → 0.4 37
// **一个 scale 档（−41%）比 quality 从 70 砍到 20（−51%，而且糊得没法看）还管用。**
// 原先"先降 4 档质量再碰尺寸"的梯度把步数全浪费在弱杠杆上（实测 5Mbps 链路下降了两档、
// 每帧 161.3KB → 160.4KB，等于没降）。现在直接按实测字节数排一张单调递减的表。
const FRAME_LADDER = [
  { scale: 1.0, quality: 55 }, // ≈161KB —— 顶档
  { scale: 0.7, quality: 55 }, // ≈96KB  （−41%）
  { scale: 0.7, quality: 40 }, // ≈80KB  （−50%）
  { scale: 0.5, quality: 55 }, // ≈55KB  （−66%）
  { scale: 0.5, quality: 30 }, // ≈38KB  （−76%）—— 底档
];
// 判据：查看端实测的 transportMs（一次往返耗时 − 执行端为等新帧阻塞的时间），即"这一帧在网络上
// 真正花掉的时间"。查看端并发 2 条取帧，所以达成帧间隔 ≈ transportMs/2：
//   · >170ms → 帧率已掉到 12fps 以下 → 降档（超出两倍就一次降两档，掉得快、回得慢）
//   · <70ms  → 帧率在 28fps 以上，还有余量 → 升档
// 用绝对阈值而不是"与最小值之差"：实测发现帧大小都差不多时，最小值≈当前值，差值恒等于 0，
// 自校准会把"每帧都很贵"误判成"一切正常"。绝对阈值直接表达"我要大约 12fps"，RTT 38ms 远在其内。
const FRAME_ADAPT_WINDOW = 6;        // 每积累这么多帧结算一次（6 帧 ≈ 0.5~1s，降档要跟得上手）
const FRAME_TRANSPORT_DOWN_MS = 170;
const FRAME_TRANSPORT_UP_MS = 70;
const FRAME_IDLE_RESTORE_MS = 1200; // 这么久没产新帧 = 页面静止 → 把画质恢复一档

function streamStateOf(win) {
  if (!win._frameStream) {
    win._frameStream = {
      /** 收到但还没 ack 的帧，最多 3 张（CDP 的在途上限）。取帧时取最后一张、ack 全部。 */
      pending: [],
      clients: new Map(),
      lastSource: null,
      legacyPollAt: 0,
      /** 等帧的长轮询 resolver 列表。 */
      waiters: [],
      started: false,
      /** 最近一次"有人来取帧"的时刻，idle 看门狗据此停流。 */
      lastPollAt: nowMs(),
      /** 调用方要求的"满画质"上限；实际下发的是它乘上当前档位（见 effectiveCapture）。 */
      opts: { quality: 55, maxWidth: 1600, maxHeight: 1200 },
      /** 当前档位（0 = 顶档满画质，与 HoloViewerPy 的 adaptive 初值同思路）。 */
      step: 0,
      /** 本结算窗口内：交付帧数、查看端报上来的 transportMs 累计。 */
      delivered: 0,
      transportSum: 0,
      /** 最近一次收到新合成帧的时刻，用来判定"页面静止"。 */
      lastFrameAt: 0,
      /** 累计统计，供探针/日志读。 */
      totalDelivered: 0,
      totalBytes: 0,
      seq: 0,
    };
  }
  return win._frameStream;
}

/** 当前档位折算出的真实抓帧参数。质量直接取档位值（不超过调用方上限），尺寸按 scale 缩。 */
function effectiveCapture(st) {
  // VP9 needs a clear source. Adapt its bitrate, not the text's spatial resolution.
  if ([...st.clients.values()].some((client) => client.codec === "vp9")) {
    return { quality: 90, maxWidth: st.opts.maxWidth, maxHeight: st.opts.maxHeight };
  }
  const lv = FRAME_LADDER[Math.max(0, Math.min(FRAME_LADDER.length - 1, st.step))];
  return {
    quality: Math.min(st.opts.quality, lv.quality),
    maxWidth: Math.max(160, Math.round(st.opts.maxWidth * lv.scale)),
    maxHeight: Math.max(120, Math.round(st.opts.maxHeight * lv.scale)),
  };
}

/** 换档：stop + start 重开 screencast（startScreencast 重复调用不保证改参数，稳妥起见重开）。
 *  在途帧一并 ack 掉——它们是旧档位的，留着只会让下一帧更晚。 */
async function applyCaptureLadder(win) {
  const st = win._frameStream;
  if (!st || !st.started) return;
  const cap = effectiveCapture(st);
  ackFrames(win, st.pending.splice(0));
  try {
    await cdp(win, "Page.stopScreencast");
    await cdp(win, "Page.startScreencast", { format: "jpeg", ...cap, everyNthFrame: 1 });
  } catch (_e) {
    st.started = false;
  }
}

/** 结算一个窗口期，决定升/降档。判据见上面常量处的长注释（查看端实测传输开销，不是丢帧率）。
 *  降档先降质量（便宜、不重排），到底再降分辨率；升档反过来先恢复分辨率。
 *  返回 true 表示档位变了（调用方去重开 screencast）。 */
function adaptFrameLadder(st) {
  if ([...st.clients.values()].some((client) => client.codec === "vp9")) { st.delivered = 0; st.transportSum = 0; return false; }
  if (st.delivered < FRAME_ADAPT_WINDOW) return false;
  const avg = st.transportSum / st.delivered;
  const before = st.step;
  if (avg > FRAME_TRANSPORT_DOWN_MS) {
    // 掉得快：超出阈值两倍说明差得远，一次降两档，别让用户在中间档位上多卡几秒。
    st.step = Math.min(FRAME_LADDER.length - 1, st.step + (avg > FRAME_TRANSPORT_DOWN_MS * 2 ? 2 : 1));
  } else if (avg < FRAME_TRANSPORT_UP_MS) {
    st.step = Math.max(0, st.step - 1); // 回得慢：一次只升一档，避免在阈值附近来回跳
  }
  st.delivered = 0;
  st.transportSum = 0;
  return st.step !== before;
}

/** screencast 事件入口（挂在 ensureDebugger 那一份 debugger.on("message") 里）。 */
function onScreencastFrame(win, params) {
  const st = win._frameStream;
  if (!st) {
    // 已经停流但事件还在路上：直接 ack 掉，别把 Chromium 的在途窗口占死。
    try {
      cdp(win, "Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => {});
    } catch (_e) {}
    return;
  }
  const meta = params.metadata || {};
  st.seq += 1;
  st.lastFrameAt = nowMs();
  st.pending.push({
    sessionId: params.sessionId,
    base64: params.data || "",
    seq: st.seq,
    at: nowMs(),
    scrollY: Number(meta.scrollOffsetY) || 0,
    cssW: Math.round(Number(meta.deviceWidth) || 0),
    cssH: Math.round(Number(meta.deviceHeight) || 0),
  });
  st.lastSource = st.pending[st.pending.length - 1];
  // 兜底：协议上限是 3，真多出来就把最旧的 ack 掉（宁可丢帧也不让队列长）。
  while (st.pending.length > 3) ackFrames(win, st.pending.splice(0, 1));
  const w = st.waiters.shift();
  if (w) w();
}

function ackFrames(win, frames) {
  for (const f of frames) {
    try {
      cdp(win, "Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
    } catch (_e) {}
  }
}

/** 开流（幂等）。窗口不在屏时顺带寄养到投屏宿主——不然一帧都不会来。 */
async function startFrameStream(win, opts) {
  if (navigationOverlay(win.navigation?.snapshot())) return false;
  const st = streamStateOf(win);
  st.opts = {
    quality: Math.max(20, Math.min(90, Number(opts && opts.quality) || st.opts.quality)),
    maxWidth: Math.max(160, Math.min(3840, Number(opts && opts.maxWidth) || st.opts.maxWidth)),
    maxHeight: Math.max(120, Math.min(2160, Number(opts && opts.maxHeight) || st.opts.maxHeight)),
  };
  st.lastPollAt = nowMs();
  if (st.started) return true;
  if (!ensureDebugger(win)) return false;
  await ensureDebuggerReady(win); // Page 域事件没开起来就收不到 screencastFrame
  if (navigationOverlay(win.navigation?.snapshot())) return false;
  applyBounds(); // _frameStream 已置位：不在屏的窗口这一下会被搬进投屏宿主
  releasePresentedPlayback(win); // 也覆盖已因 agent 租约寄养、此刻才开始被远端观看的窗口
  if (!await setDialogPolicy(win, "ask")) return false;
  if (navigationOverlay(win.navigation?.snapshot())) return false;
  try {
    await cdp(win, "Page.startScreencast", {
      format: "jpeg",
      ...effectiveCapture(st), // 画质随档位走，见 adaptFrameLadder
      everyNthFrame: 1, // 节流交给懒 ack，不在这里砍（砍了就是固定降帧，看起来一卡一卡）
    });
    st.started = true;
    if (navigationOverlay(win.navigation?.snapshot()) || win._frameStream !== st) {
      if (win._frameStream === st) stopFrameStream(win);
      else if (!win._frameStream) void cdp(win, "Page.stopScreencast").catch(() => {});
      return false;
    }
  } catch (_e) {
    return false;
  }
  if (!frameIdleTimer) frameIdleTimer = setInterval(sweepIdleFrameStreams, 2000);
  return true;
}

/** 停流：ack 掉在途帧、唤醒等待者、把 view 送回主窗口。 */
function stopFrameStream(win) {
  const st = win && win._frameStream;
  if (!st) return;
  win._frameStream = null;
  restoreDialogs(win);
  if (st.started) {
    try {
      cdp(win, "Page.stopScreencast").catch(() => {});
    } catch (_e) {}
  }
  for (const client of st.clients.values()) videoCodec.close(client.streamId);
  st.clients.clear();
  ackFrames(win, st.pending.splice(0));
  for (const w of st.waiters.splice(0)) w();
  if (win._castHosted) {
    returnFromCastHost(win);
    applyBounds();
  }
}

let frameIdleTimer = null;
function sweepIdleFrameStreams() {
  // 主窗口没了（用户关掉了应用界面）→ 一律停流。否则投屏宿主作为"还活着的窗口"会挡住
  // window-all-closed（Win/Linux 上应用因此不退出），而远端那边还在傻等帧。
  const mainWin = getMainWindow();
  const noShell = !mainWin || mainWin.isDestroyed();
  let any = false;
  for (const [, win] of windows) {
    const st = win._frameStream;
    if (!st) continue;
    for (const [id, client] of st.clients) {
      if (nowMs() - client.at > FRAME_STREAM_IDLE_MS) { videoCodec.close(client.streamId); st.clients.delete(id); }
    }
    if (noShell || nowMs() - st.lastPollAt > FRAME_STREAM_IDLE_MS) stopFrameStream(win);
    else any = true;
  }
  if (!any && frameIdleTimer) {
    clearInterval(frameIdleTimer);
    frameIdleTimer = null;
  }
}

/** 取一帧：有就立刻给，没有就等到 timeoutMs。返回 null = 这段时间内没有新帧（页面没动）。 */
async function takeFrame(win, timeoutMs, transportMs, client = null, keyframe = false) {
  const st = streamStateOf(win);
  st.lastPollAt = nowMs();
  const waitStart = nowMs();
  // A joining viewer or a lost response can recover even when the page is static.
  // Only independent JPEG sources may be skipped; encoded deltas are never skipped.
  if (client && !st.pending.length && st.lastSource && (keyframe || st.lastSource.seq > client.sourceSeq)) {
    return { ...st.lastSource, waitMs: 0 };
  }
  if (!st.pending.length) {
    const ms = Math.max(0, Math.min(5000, Number(timeoutMs) || 0));
    if (ms > 0) {
      await new Promise((resolve) => {
        let done = false;
        const fire = () => {
          if (done) return;
          done = true;
          // **必须把自己从队列里摘掉**：超时自行了结的等待者如果留在 waiters 里，就成了一枚哑弹——
          // 新帧到达时 onScreencastFrame 做 waiters.shift() 正好弹出它，调用无副作用，**真正在等的
          // 那条取帧连接没被叫醒**，这一帧只能干等到它自己 400ms 超时。页面越是静止（正是用户将要
          // 点击的那一刻），哑弹攒得越多，点下去越慢。实测这一条就吃掉输入延迟的三分之二：
          // 理想链路下 total 98ms→36ms、"产帧到被取走"66ms→0ms。
          const i = st.waiters.indexOf(fire);
          if (i >= 0) st.waiters.splice(i, 1);
          resolve();
        };
        st.waiters.push(fire);
        setTimeout(fire, ms);
      });
    }
  }
  if (!st.pending.length) {
    // 这一拍没有新帧 = 页面静止。静止时不该停在运动期压下去的低画质上：
    // 隔一会儿就往回升一档，等用户停下来看清楚（升档本身只在真静止时发生，不会和降档打架）。
    if (![...st.clients.values()].some((c) => c.codec === "vp9") && st.lastFrameAt && nowMs() - st.lastFrameAt > FRAME_IDLE_RESTORE_MS) {
      const beforeIdle = st.step;
      st.step = Math.max(0, st.step - 1);
      st.delivered = 0;
      st.transportSum = 0;
      if (st.step !== beforeIdle) {
        st.lastFrameAt = nowMs(); // 换档会产一张新帧，别让它立刻再触发一次
        void applyCaptureLadder(win);
      }
    }
    return null;
  }
  // 只要最新的那一张；被跳过的旧帧一并 ack（它们已经过期，ack 是为了放开在途窗口）。
  const frames = st.pending.splice(0);
  const latest = frames[frames.length - 1];
  latest.waitMs = nowMs() - waitStart; // 查看端要拿它从往返耗时里扣掉
  ackFrames(win, frames);
  st.delivered += 1;
  // 查看端随**下一次**请求把上一帧的 transportMs 带上来；首帧没有，按 0 计（不触发降档）。
  const t = Number(transportMs);
  st.transportSum += Number.isFinite(t) && t >= 0 && t < 30000 ? t : 0;
  st.totalDelivered += 1;
  st.totalBytes += latest.base64.length;
  if (adaptFrameLadder(st)) void applyCaptureLadder(win);
  return latest;
}

/** Negotiate without adding relay commands: old cores already pass frame.* args.
 * Each viewer owns an encoder chain; an old JPEG viewer cannot consume its deltas.
 */
async function frameClient(win, args) {
  const st = streamStateOf(win);
  const id = typeof args.viewer_id === "string" ? args.viewer_id.slice(0, 160) : "";
  if (!id) { st.legacyPollAt = nowMs(); return null; }
  let client = st.clients.get(id);
  if (!client) {
    if (st.clients.size >= 8) return null; // bounded resources; return JPEG to excess viewers
    client = { streamId: crypto.randomBytes(12).toString("hex"), codec: "jpeg", seq: 0, sourceSeq: 0,
      step: 0, samples: [], tail: Promise.resolve(), at: nowMs(), failed: false };
    st.clients.set(id, client);
  }
  client.at = nowMs();
  if (args.codec === "vp9" && client.codec !== "vp9" && !client.failed) {
    try {
      // Publish the promise before yielding so a second request cannot open twice.
      if (!client.opening) client.opening = videoCodec.open(client.streamId);
      await client.opening;
      if (win._frameStream !== st || !st.clients.has(id)) { videoCodec.close(client.streamId); return null; }
      client.codec = "vp9";
      if (st.started) await applyCaptureLadder(win);
    } catch (error) { client.failed = true; client.fallbackReason = String(error.message || error); }
  } else if (args.codec === "jpeg" && client.codec === "vp9") {
    client.codec = "jpeg";
    videoCodec.close(client.streamId);
    if (st.started) await applyCaptureLadder(win);
  }
  return client;
}

async function takeVideoFrame(win, client, args) {
  // The viewer uses one pump. Serialize defensively on the executor as well.
  const previous = client.tail;
  let release;
  client.tail = new Promise((resolve) => { release = resolve; });
  await previous;
  try {
    if (!win._frameStream || client.codec !== "vp9") return null;
    const recover = !!args.keyframe || Number(args.after_seq) !== client.seq;
    const source = await takeFrame(win, args.timeout_ms == null ? 400 : args.timeout_ms, -1, client, recover);
    if (!source || !win._frameStream) return null;
    const feedback = Number(args.transport_ms);
    if (Number.isFinite(feedback) && feedback >= 0 && feedback < 30000) {
      client.samples.push(feedback);
      if (client.samples.length >= FRAME_ADAPT_WINDOW) {
        const avg = client.samples.reduce((sum, value) => sum + value, 0) / client.samples.length;
        client.step = Math.max(0, Math.min(VP9_BITRATES.length - 1, client.step + (avg > 170 ? 1 : avg < 70 ? -1 : 0)));
        client.samples = [];
      }
    }
    try {
      const encoded = await videoCodec.encode(client.streamId, source.base64, {
        bitrate: VP9_BITRATES[client.step], keyframe: recover || client.seq === 0,
        timestamp: (client.seq + 1) * 33333,
      });
      client.seq++;
      client.sourceSeq = source.seq;
      return { ...encoded, codec: "vp9", streamId: client.streamId, seq: client.seq,
        cssW: source.cssW, cssH: source.cssH, scrollY: source.scrollY, waitMs: source.waitMs };
    } catch (error) {
      // Continue with this independent JPEG; never strand the viewer on a broken chain.
      client.codec = "jpeg"; client.failed = true;
      client.fallbackReason = String(error.message || error);
      videoCodec.close(client.streamId);
      if (win._frameStream) void applyCaptureLadder(win);
      return { ...source, codec: "jpeg", fallbackReason: client.fallbackReason };
    }
  } finally { release(); }
}

/** 有上限的 CDP 调用：超时返回 `{__timeout: true}` 而**不抛错**。
 *
 *  为什么必须有：`Input.dispatchMouseEvent` 要等**渲染器 ack** 才 resolve，而页面在 click 处理
 *  器里调 `confirm()` 时渲染器是冻结的 —— 这条 ack 永远不来。实测（/tmp/dp8）：
 *      mouseMoved 1ms ✓ / mousePressed 0ms ✓ / **mouseReleased 卡满 3000ms 仍 pending**
 *  于是 agent 那次 local_browser_click 一直显示「执行中」，直到人手动点掉弹窗才返回 ——
 *  它拿不到 pendingDialog，也就永远没机会自己应答。
 *
 *  关键在于：**Page.javascriptDialogOpening 早在 mouseReleased 挂住时就已经到达**（实测同上），
 *  pendingDialog 那时已经填好。所以超时放弃不丢任何信息，纯粹是停止空等。
 *  同一实测还确认 handleJavaScriptDialog 在输入命令挂着时仍能 0ms 返回（通道无队头阻塞）。
 *
 *  超时后那个 promise 会一直挂到对话框被应答；挂个空 catch 免得它日后 reject 变成
 *  unhandled rejection。 */
async function cdpBounded(win, method, params, ms = 1500) {
  if (!win || windows.get(win.id) !== win) return { __error: 'window unavailable' };
  // **reject 必须转成值**，不能只挂 .catch()：`.catch()` 返回的是**新** promise，原 promise 仍会
  // 把下面的 Promise.race 一起带崩。后果不是理论上的 —— 派发若 reject（例如「No dialog is
  // showing」这类），clickRef 会掉进它的 catch、回落到 `el.click()`，**同一个按钮被点第二次**。
  const p = win.view.webContents.debugger
    .sendCommand(method, params || {})
    .then((v) => v, (e) => ({ __error: String((e && e.message) || e) }));
  let timer = null;
  try {
    return await Promise.race([
      p,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __timeout: true }), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ── 页面读取 / 操作（executeJavaScript 注入）─────────────────────────────────
/** tier1：**语义**可交互元素。标签/role/tabindex 这类由页面明确声明的交互意图。
 *
 *  注意 [onclick] 这一项在现代站点上**恒定匹配 0 个**：它只匹配内联 HTML 属性 onclick="…"，
 *  而 React/Vue/Svelte 全都走 addEventListener 或事件委托。保留它只为兜住老式页面，
 *  别把它当成「我们已经覆盖了自定义点击元素」——那正是 tier2 存在的原因。 */
const TIER1_SEL = [
  "a", "button", "input", "textarea", "select", "summary", "label[for]",
  "[role=button]", "[role=link]", "[role=tab]", "[role=menuitem]",
  "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=option]", "[role=treeitem]",
  "[role=checkbox]", "[role=radio]", "[role=switch]", "[role=combobox]",
  "[role=gridcell]", "[role=row]",
  '[contenteditable=""]', "[contenteditable=true]",
  "[onclick]", '[tabindex]:not([tabindex="-1"])', "[aria-haspopup]", '[draggable="true"]',
].join(",");

const SNAPSHOT_JS = (maxChars, maxEls) => `(() => {
  const MAX_CHARS = ${maxChars};
  const MAX_ELS = ${maxEls};
  // tier2 扫描的节点上限：getComputedStyle 每个节点都要付一次样式解析，几千个已经够覆盖
  // 首屏结构；超了如实回报 scan_truncated，而不是悄悄少给几个 ref。
  const MAX_SCAN = 4000;
  const T1 = ${JSON.stringify(TIER1_SEL)};

  // References live only in this isolated world; never annotate the shared DOM.
  globalThis.__flopsRefs = new Map();

  const rectOf = (el) => { try { return el.getBoundingClientRect(); } catch (e) { return null; } };
  const isVisible = (el) => {
    const r = rectOf(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    let st; try { st = window.getComputedStyle(el); } catch (e) { return false; }
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };
  const isPointer = (el) => {
    try { return window.getComputedStyle(el).cursor === 'pointer'; } catch (e) { return false; }
  };
  const labelOf = (el) => {
    let t = '';
    try { t = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('name') || el.value || el.innerText || el.textContent || ''; } catch (e) {}
    t = String(t).replace(/\\s+/g, ' ').trim();
    return t.length > 120 ? t.slice(0, 120) + '…' : t;
  };

  // ── 阶段一：只读收集。不碰 DOM —— setAttribute 会让样式/布局失效，与
  //    getBoundingClientRect/getComputedStyle 交替就是经典读写抖动，扫几千节点会很慢。
  const cands = [];
  const t1set = new Set();
  for (const el of document.querySelectorAll(T1)) {
    if (!isVisible(el)) continue;
    t1set.add(el);
    cands.push({ el, via: 'semantic', label: labelOf(el) });
  }

  // tier2：cursor:pointer 启发式。开发者给某块加 pointer 手型，就是在明说「这里能点」——
  // 这是唯一不依赖框架实现细节、又几乎必然存在的信号（查事件监听器反而不行：React 把 listener
  // 绑在根容器上，对列表项本身查出来是空的）。
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  let scanned = 0;
  let scanTruncated = false;
  for (const el of document.querySelectorAll('*')) {
    if (scanned++ >= MAX_SCAN) { scanTruncated = true; break; }
    if (t1set.has(el)) continue;
    // tier1 元素内部的装饰节点（按钮里的 svg/span）不重复发号
    try { if (el.closest(T1)) continue; } catch (e) {}
    if (!isPointer(el)) continue;
    // **pointer 边界**：cursor 会被后代继承，一行里整条链都是 pointer。只取最外层那个
    // （父不是 pointer），否则一行就能炸出十几个 ref。
    const par = el.parentElement;
    if (par && isPointer(par)) continue;
    if (!isVisible(el)) continue;
    const r = rectOf(el);
    if (r && r.width * r.height > vw * vh * 0.8) continue; // 整页容器/遮罩，不是「一个可点的东西」
    const lb = labelOf(el);
    if (!lb) continue; // 既无文本又无 aria-label 的空 div
    cands.push({ el, via: 'pointer', label: lb });
  }

  // 文档序排列：tier1/tier2 分开收集会打乱顺序，而 agent 是按视觉/阅读顺序理解列表的。
  try {
    cands.sort((x, y) =>
      x.el.compareDocumentPosition(y.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
  } catch (e) {}

  const total = cands.length;
  const take = cands.slice(0, MAX_ELS);

  // ── 阶段二：统一写 ref（与阶段一的读分开）
  const elements = take.map((c, idx) => {
    const ref = idx + 1;
    globalThis.__flopsRefs.set(ref, c.el);
    const tag = c.el.tagName.toLowerCase();
    const item = { ref, tag, via: c.via };
    let type = '';
    try { type = c.el.getAttribute('type') || ''; } catch (e) {}
    if (type) item.type = type;
    if (c.label) item.label = c.label;
    if (tag === 'input' || tag === 'textarea') {
      try { item.value = String(c.el.value || '').slice(0, 200); } catch (e) {}
    }
    return item;
  });

  // innerText 不穿透 shadow DOM / 同源 iframe —— msn.cn 这类 Web Components 站点正文全在 shadow root 里，
  // 只取 document.body.innerText 会漏掉整篇正文（截图有、文本没有，query 也搜不到）。这里做穿透式深度提取。
  const SKIP_TAG = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, svg: 1, SVG: 1 };
  const BLOCK_TAG = { P:1,DIV:1,SECTION:1,ARTICLE:1,LI:1,UL:1,OL:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,TR:1,HEADER:1,FOOTER:1,MAIN:1,ASIDE:1,NAV:1,BLOCKQUOTE:1,FIGCAPTION:1,PRE:1,HR:1 };
  const deepText = (root) => {
    const parts = [];
    let budget = MAX_CHARS * 4; // 远大于 MAX_CHARS（后面还要截断）；防超大页把主线程拖死
    const walk = (node) => {
      if (budget <= 0 || !node) return;
      const nt = node.nodeType;
      if (nt === 3) { const v = node.nodeValue; if (v) { const s = v.replace(/\\s+/g, ' '); parts.push(s); budget -= s.length; } return; }
      if (nt !== 1) return;
      const tag = node.tagName;
      if (SKIP_TAG[tag]) return;
      let hidden = false;
      try { const st = window.getComputedStyle(node); if (st && (st.display === 'none' || st.visibility === 'hidden')) hidden = true; } catch (e) {}
      if (hidden) return;
      if (tag === 'BR') { parts.push('\\n'); return; }
      if (node.shadowRoot) { for (let c = node.shadowRoot.firstChild; c; c = c.nextSibling) walk(c); }
      if (tag === 'IFRAME') { try { const d = node.contentDocument; if (d && d.body) walk(d.body); } catch (e) {} return; }
      for (let c = node.firstChild; c; c = c.nextSibling) walk(c);
      if (BLOCK_TAG[tag]) parts.push('\\n');
    };
    try { walk(root); } catch (e) {}
    return parts.join('');
  };
  let text = '';
  try { text = deepText(document.body || document.documentElement); } catch (e) {}
  // 兜底：深度提取意外为空时回退 innerText，至少不劣于旧行为。
  if (!text || !text.trim()) { try { text = (document.body ? document.body.innerText : '') || ''; } catch (e) {} }
  text = text.replace(/[ \\t\\u00a0]+/g, ' ').replace(/ *\\n */g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  let truncated = false;
  if (text.length > MAX_CHARS) { text = text.slice(0, MAX_CHARS); truncated = true; }
  return {
    url: location.href,
    title: document.title,
    text,
    text_truncated: truncated,
    elements,
    // 超过 MAX_ELS 时如实告知还有多少 —— 此前是静默截断，agent 无从知道自己只看到了一部分。
    elements_total: total,
    elements_truncated: total > elements.length,
    scan_truncated: scanTruncated,
    scroll: { y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight - window.innerHeight) },
  };
})()`;

/**
 * 按 selector / 文本查任意元素，并**当场分配 ref**。
 *
 *  存在的理由：在此之前 ref 只由 read 的「可交互判定」发放，于是那套判定漏掉的元素
 *  （div + React onClick 的列表项是重灾区——[onclick] 只匹配内联 HTML 属性，对合成事件恒为空）
 *  不是「清单里看不到」而是**在整个工具体系里不存在**：无法寻址、无法 hover、无法 click。
 *  摘要器同时当了守门人，是设计缺陷。这里把「寻址」从「可交互判定」里解耦出来：判定规则再怎么
 *  漏，agent 都有一条确定的出路够到任何元素。
 *
 *  刻意**不做成 evaluate(js)**：那是信任边界上大得多的一跳。这是固定形状的查询，能力上界清晰。
 *
 *  默认不按可见性过滤，而是**如实回报 visible**：「按钮存在但 opacity:0」正是 agent 需要知道的事实
 *  （说明要先 hover），过滤掉反而把线索抹了。
 */
const QUERY_JS = ({ selector, text, limit, visible_only, within }) => `(() => {
  const LIMIT = ${Number(limit) || 50};
  const SEL = ${JSON.stringify(String(selector || ""))};
  const TXT = ${JSON.stringify(String(text || ""))};
  const root = ${within == null ? 'document' : refSelectorLiteral(within)};
  if (!root) return { error: 'within 对应的元素不存在或已脱离页面，请重新 query 获取 ref' };
  globalThis.__flopsRefs = new Map();
  const rectOf = (el) => { try { return el.getBoundingClientRect(); } catch (e) { return null; } };
  const isVisible = (el) => {
    const r = rectOf(el);
    if (!r || r.width <= 0 || r.height <= 0) return false;
    let st; try { st = window.getComputedStyle(el); } catch (e) { return false; }
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    return true;
  };
  const labelOf = (el) => {
    let t = '';
    try { t = el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.value || el.innerText || el.textContent || ''; } catch (e) {}
    t = String(t).replace(/\\s+/g, ' ').trim();
    return t.length > 120 ? t.slice(0, 120) + '…' : t;
  };
  let nodes = [];
  if (SEL) {
    try { nodes = Array.from(root.querySelectorAll(SEL)); }
    catch (e) { return { error: 'invalid selector: ' + ((e && e.message) || String(e)) }; }
  } else if (TXT) {
    nodes = Array.from(root.querySelectorAll(${within == null ? "'body *'" : "'*'"}));
  } else {
    return { error: 'query 需要 selector 或 text 之一' };
  }
  if (TXT) {
    const needle = TXT.toLowerCase();
    nodes = nodes.filter((el) => {
      let t = '';
      try { t = (el.textContent || '').toLowerCase(); } catch (e) { return false; }
      if (t.indexOf(needle) < 0) return false;
      // 只取**最内层**命中：任一子元素也含这段文本就跳过自己，否则从 body 到目标的整条祖先链
      // 都会命中，返回一堆无用的外层容器。
      for (const ch of el.children) {
        let ct = '';
        try { ct = (ch.textContent || '').toLowerCase(); } catch (e) {}
        if (ct.indexOf(needle) >= 0) return false;
      }
      return true;
    });
  }
  if (${visible_only === true}) nodes = nodes.filter(isVisible);
  const total = nodes.length;
  const take = nodes.slice(0, LIMIT);
  // 两阶段：先只读测量，再统一写 ref。setAttribute 会让样式/布局失效，与
  // getBoundingClientRect/getComputedStyle 交替进行就是经典的读写抖动。
  const measured = take.map((el) => {
    const r = rectOf(el) || { left: 0, top: 0, width: 0, height: 0 };
    let cls = '';
    try {
      const c = el.className;
      cls = String(c && c.baseVal !== undefined ? c.baseVal : (c || ''));
    } catch (e) {}
    return {
      tag: el.tagName.toLowerCase(),
      class: cls.slice(0, 160),
      label: labelOf(el),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
      visible: isVisible(el),
    };
  });
  const elements = measured.map((m, i) => {
    const ref = i + 1;
    globalThis.__flopsRefs.set(ref, take[i]);
    return { ref, ...m };
  });
  return { matched: total, returned: elements.length, truncated: total > elements.length, elements };
})()`;

async function jsInWin(win, script) {
  if (!win || windows.get(win.id) !== win) throw Error('window unavailable');
  if (navigationFailure(win.navigation?.snapshot())) throw Error('navigation_failed');
  return win.view.webContents.executeJavaScriptInIsolatedWorld(COBROWSER_ISOLATED_WORLD, [{ code: script }], true);
}

function refSelectorLiteral(ref) {
  const n = Number(ref);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid ref: ${ref}（须为 read 返回的整数编号，先调用 read 获取）`);
  }
  return `(() => { const el = globalThis.__flopsRefs?.get(${n}); return el?.isConnected ? el : null; })()`;
}

// ── ref 代数编解码 ─────────────────────────────────────────────────────────────
/** 取下一个采样代数并记到 win 上（read/query/hover 跑重编号快照前调用）。 */
function bumpSnapshotGen(win) {
  win.snapshotGen = ++snapshotSeq;
  return win.snapshotGen;
}

/** 给一份快照结果里的 elements[].ref 打上代数标（number → "g<gen>:<n>" 字符串），并挂 snapshot_gen。
 *  元素映射留在 isolated world；代数只活在主进程 + 返回给 agent 的 ref 串里。 */
function encodeSnapshotRefs(gen, snapLike) {
  if (!snapLike || typeof snapLike !== "object") return snapLike;
  if (Array.isArray(snapLike.elements)) {
    for (const el of snapLike.elements) {
      if (el && el.ref != null) el.ref = `g${gen}:${el.ref}`;
    }
  }
  snapLike.snapshot_gen = gen;
  return snapLike;
}

/** 解析并校验 agent 传来的 ref，返回可喂给 refSelectorLiteral 的**纯数字**（空 ref 返回 null）。
 *
 *  - `g<gen>:<n>`：校验 gen === win.snapshotGen，不匹配即**硬报错**（把静默错位升级为显式错误）；
 *  - 纯数字（旧习惯 / 向后兼容）：按**当前** gen 解析，不做过期校验（平滑过渡）；
 *  - 其它：报格式错误。 */
function assertRefFresh(win, rawRef) {
  if (rawRef == null || rawRef === "") return null;
  const s = String(rawRef).trim();
  const m = /^g(\d+):(\d+)$/.exec(s);
  if (m) {
    const gen = Number(m[1]);
    const n = Number(m[2]);
    if (gen !== win.snapshotGen) {
      throw new Error(
        `ref 已过期：${rawRef} 来自第 ${gen} 次采样，当前是第 ${win.snapshotGen} 次` +
          `（页面已被 read / query / hover 重新采样，ref 编号已重排）。请重新 local_browser_read 或 ` +
          `local_browser_query 取最新 ref 再操作 —— **切勿沿用旧 ref 盲点**，旧编号很可能已指向另一个元素。`,
      );
    }
    return n;
  }
  if (/^\d+$/.test(s)) return Number(s); // 向后兼容：纯数字按当前 gen 解析
  throw new Error(`invalid ref: ${rawRef}（须为 read/query 返回的 ref，形如 "g3:17"）`);
}

async function rectForRef(win, ref, { scroll = true } = {}) {
  const sel = refSelectorLiteral(ref);
  const js = `(() => {
    const el = ${sel};
    if (!el) return null;
    const viewport = { left: 0, top: 0, right: document.documentElement.clientWidth, bottom: document.documentElement.clientHeight };
    const intersects = (r, box = viewport) => r.right > box.left && r.bottom > box.top && r.left < box.right && r.top < box.bottom;
    const canScroll = (v) => v === 'auto' || v === 'scroll';
    let r = el.getBoundingClientRect();
    // Never perturb an already visible target. scrollIntoView may set offsets on
    // overflow:hidden React Flow ancestors which Chromium normalizes on mousemove.
    if (${scroll ? "true" : "false"} && !intersects(r)) {
      let node = el.parentElement;
      while (node && node !== document.body && node !== document.documentElement) {
        const cs = getComputedStyle(node), nr = node.getBoundingClientRect();
        let dx = 0, dy = 0;
        if (canScroll(cs.overflowX) && node.scrollWidth > node.clientWidth) {
          if (r.left < nr.left) dx = r.left - nr.left; else if (r.right > nr.right) dx = r.right - nr.right;
        }
        if (canScroll(cs.overflowY) && node.scrollHeight > node.clientHeight) {
          if (r.top < nr.top) dy = r.top - nr.top; else if (r.bottom > nr.bottom) dy = r.bottom - nr.bottom;
        }
        if (dx || dy) { node.scrollBy({ left: dx, top: dy, behavior: 'instant' }); r = el.getBoundingClientRect(); }
        node = node.parentElement;
      }
      let dx = 0, dy = 0;
      if (r.left < 0) dx = r.left; else if (r.right > viewport.right) dx = r.right - viewport.right;
      if (r.top < 0) dy = r.top; else if (r.bottom > viewport.bottom) dy = r.bottom - viewport.bottom;
      if (dx || dy) { window.scrollBy({ left: dx, top: dy, behavior: 'instant' }); r = el.getBoundingClientRect(); }
    }
    const st = window.getComputedStyle(el);
    const visible = r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) !== 0;
    // 回显用：click 成功后把「实际点中的是这个元素」交给 agent 事后核对（clicked_label/href）。
    let label = '';
    try { label = (el.getAttribute('aria-label') || el.value || el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120); } catch (e) {}
    let href = '';
    try { href = el.tagName === 'A' ? (el.href || el.getAttribute('href') || '') : ''; } catch (e) {}
    const candidates = [[.5,.5],[.25,.25],[.75,.25],[.25,.75],[.75,.75]];
    let point = null;
    for (const c of candidates) {
      const x = r.left + r.width*c[0], y = r.top + r.height*c[1];
      if (x < 0 || y < 0 || x >= viewport.right || y >= viewport.bottom) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === el || el.contains(hit))) { point = { x, y }; break; }
    }
    return { x: point && point.x, y: point && point.y, hit: !!point, w: r.width, h: r.height,
      visible: visible && intersects(r), tag: el.tagName.toLowerCase(), label: label, href: href,
      vvs: Number(window.visualViewport?.scale) || 1 };
  })()`;
  // 有上限：渲染器没响应时不该无声地拖到 bridge 超时（见 waitForPaintFrame 注释）。
  const measured = await jsInWinBounded(win, js, 5000);
  if (Number(measured?.vvs) > 0) win._lastVisualViewportScale = Number(measured.vvs);
  return measured;
}

/** agent 点击/输入时只加瞬态高亮；滚动由 rectForRef 的安全 nearest 策略负责。 */
async function highlightRef(win, ref) {
  try {
    const sel = refSelectorLiteral(ref);
    await jsInWinBounded(
      win,
      `(() => {
        const el = ${sel};
        if (!el) return false;
        const prev = el.getAttribute('style');
        const mark = 'outline:2px solid #4f8cff;outline-offset:2px;box-shadow:0 0 0 4px rgba(79,140,255,0.35);transition:outline-color .3s,box-shadow .3s;';
        el.setAttribute('style', (prev ? prev + ';' : '') + mark);
        setTimeout(() => {
          try {
            if (prev == null) el.removeAttribute('style');
            else el.setAttribute('style', prev);
          } catch (e) {}
        }, 900);
        return true;
      })()`,
    );
  } catch (_e) {}
}

/** 有上限的页内注入：超时就放弃，**绝不永久挂起调用方**。
 *
 *  为什么必须有这东西：executeJavaScript 依赖渲染器执行 JS，而 JS 对话框挂起时渲染器是冻结的，
 *  那个 promise 永远不会 resolve。execCommand 的 finally 里有一句 `await setInputShield(win,false)`
 *  卸护盾 —— 于是 agent 点了「删除」触发 confirm 之后，**它自己那次 click 调用会一直挂到
 *  兜底 dismiss（30s）才返回**，拿回一个迟到的 ok:true，既不知道弹过窗、也不知道那个 confirm
 *  已被自动取消，很可能以为删除成功了。
 *
 *  这不是弹窗专属的问题：任何让渲染器卡住的情况（死循环脚本、debugger 断点、极慢的同步 XHR）
 *  都会踩到同一处。所以上限加在这里，而不是在弹窗那条路上打补丁。 */
async function jsInWinBounded(win, script, ms = 3000) {
  if (!win || windows.get(win.id) !== win) return { __error: 'window unavailable' };
  let timer = null;
  try {
    return await Promise.race([
      jsInWin(win, script),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** agent 操作期间的页内输入护盾（WebContentsView 无 setIgnoreMouseEvents）。 */
async function setInputShield(win, on) {
  try {
    if (on) {
      await jsInWinBounded(
        win,
        `(() => {
          let s = document.getElementById('__flops_agent_shield__');
          if (!s) {
            s = document.createElement('div');
            s.id = '__flops_agent_shield__';
            s.style.cssText = 'position:fixed;inset:0;z-index:2147483647;cursor:progress;background:transparent;';
            s.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
            s.addEventListener('keydown', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
            (document.body || document.documentElement).appendChild(s);
          }
          s.style.pointerEvents = 'auto';
          return true;
        })()`,
      );
    } else {
      await jsInWinBounded(
        win,
        `(() => { const s = document.getElementById('__flops_agent_shield__'); if (s) s.remove(); return true; })()`,
      );
    }
  } catch (_e) {}
}

async function shieldPassThrough(win) {
  try {
    await jsInWinBounded(
      win,
      `(() => { const s = document.getElementById('__flops_agent_shield__'); if (s) s.style.pointerEvents = 'none'; return true; })()`,
    );
  } catch (_e) {}
}

const AGENT_VISUAL_ID = '__flops_agent_control_visual__';
const AGENT_VISUAL_DEFAULT_POINT = Object.freeze({ relativeX: 0.6, relativeY: 0.6 });
const AGENT_VISUAL_COMMANDS = new Set([
  'navigate', 'read', 'query', 'screenshot', 'console', 'wait.change',
  'click', 'hover', 'type', 'press_key', 'scroll', 'drag', 'dialog.handle',
  'tab.new', 'tab.activate', 'tab.close',
  'input.click', 'input.move', 'input.scroll', 'input.key', 'input.type',
]);

const MAX_RETIRED_VISUAL_RUNS = 64;

function recordRetiredVisualRun(conv, runId) {
  if (!conv || !runId) return;
  conv._agentVisualRetiredRuns ||= new Set();
  conv._agentVisualRetiredRuns.delete(runId);
  conv._agentVisualRetiredRuns.add(runId);
  while (conv._agentVisualRetiredRuns.size > MAX_RETIRED_VISUAL_RUNS) {
    const oldest = conv._agentVisualRetiredRuns.values().next().value;
    conv._agentVisualRetiredRuns.delete(oldest);
  }
}

function activateVisualRun(conv, runId) {
  if (!conv || !runId) return;
  const prev = String(conv._agentVisualRunId || '');
  if (prev && prev !== runId) recordRetiredVisualRun(conv, prev);
  conv._agentVisualRetiredRuns?.delete(runId);
  conv._agentVisualRunId = runId;
  conv._agentActivityRunId = runId;
  conv._agentVisualEpoch = (conv._agentVisualEpoch || 0) + 1;
}

async function setAgentControlVisual(win, active, point = null, runId = undefined, convKey = undefined, opts = {}) {
  if (!win) return { ok: true, cleared: !active };
  if (!active) {
    const expectedGen = opts?.expectedGen != null ? Number(opts.expectedGen) : null;
    const expectedRunId = opts?.expectedRunId !== undefined ? String(opts.expectedRunId || '') : null;
    if (expectedGen !== null && Number(win._agentVisualGen || 0) !== expectedGen) {
      return { ok: true, cleared: false, superseded: true };
    }
    if (expectedRunId !== null && win._agentControlVisual && String(win._agentControlVisual.runId || '') !== expectedRunId) {
      return { ok: true, cleared: false, superseded: true };
    }
    const goneBefore = windows.get(win.id) !== win || !win.view?.webContents || win.view.webContents.isDestroyed() || navigationFailure(win.navigation?.snapshot());
    if (goneBefore) {
      if (expectedGen === null || Number(win._agentVisualGen || 0) === expectedGen) {
        win._agentControlVisual = null;
      }
      return { ok: true, cleared: true };
    }
    let removed = false;
    try {
      const genGuard = expectedGen !== null ? String(expectedGen) : '';
      const res = await jsInWinBounded(win, `(() => {
        const id = ${JSON.stringify(AGENT_VISUAL_ID)};
        const expectedGen = ${JSON.stringify(genGuard)};
        const root = document.getElementById(id);
        if (!root) return true;
        if (expectedGen && root.dataset && root.dataset.visualGen && root.dataset.visualGen !== expectedGen) {
          return 'superseded';
        }
        root.remove();
        return !document.getElementById(id);
      })()`);
      if (res === 'superseded') return { ok: true, cleared: false, superseded: true };
      removed = res === true;
    } catch (_e) {
      removed = false;
    }
    if (expectedGen !== null && Number(win._agentVisualGen || 0) !== expectedGen) {
      return { ok: true, cleared: false, superseded: true };
    }
    if (!removed) {
      const goneAfter = windows.get(win.id) !== win || !win.view?.webContents || win.view.webContents.isDestroyed() || navigationFailure(win.navigation?.snapshot());
      if (goneAfter) {
        win._agentControlVisual = null;
        return { ok: true, cleared: true };
      }
      // Keep _agentControlVisual intact on genuine DOM clear failure so retries can re-attempt it.
      return { ok: false, cleared: false, windowId: win.id, error: 'visual_dom_clear_failed' };
    }
    win._agentControlVisual = null;
    return { ok: true, cleared: true };
  }
  const previousRunId = win._agentControlVisual?.runId || '';
  const previousConvKey = win._agentControlVisual?.convKey || '';
  // Reads enter browser-control state without sending input. Keep the last real
  // pointer position for this tab, or draw a viewport-relative marker the first
  // time. This is display state only: no CDP mouse event reaches the page.
  const visualPoint = point || win._agentControlVisual?.point || AGENT_VISUAL_DEFAULT_POINT;
  const nextRunId = runId === undefined ? previousRunId : String(runId || '');
  const nextConvKey = convKey === undefined ? previousConvKey : String(convKey || '');
  const visualGen = Number(win._agentVisualGen || 0) + 1;
  win._agentVisualGen = visualGen;
  win._agentControlVisual = { point: visualPoint, runId: nextRunId, convKey: nextConvKey, gen: visualGen };
  const corners = presentingConvForWindow(win.id)?.corners || null;
  const bottomLeftRadius = Math.max(0, Number(corners?.bl) || 0);
  const bottomRightRadius = Math.max(0, Number(corners?.br) || 0);
  try {
    const res = await jsInWinBounded(win, `(() => {
      const id = ${JSON.stringify(AGENT_VISUAL_ID)};
      let root = document.getElementById(id);
      if (!root) {
        root = document.createElement('div');
        root.id = id; root.setAttribute('aria-hidden', 'true');
        root.style.cssText = 'position:fixed;inset:0;z-index:2147483646;pointer-events:none!important;user-select:none!important;contain:layout style paint;';
        root.innerHTML = '<div data-border></div><div data-cursor></div>';
        root.querySelector('[data-border]').style.cssText =
          'position:absolute;inset:2px;border:2px solid rgba(84,156,255,.95);border-radius:0;box-shadow:inset 0 0 18px rgba(67,139,255,.38),0 0 12px rgba(67,139,255,.35);';
        const cursor = root.querySelector('[data-cursor]');
        cursor.style.cssText = 'position:absolute;width:25px;height:25px;display:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));transform:translate(-2px,-2px);';
        cursor.innerHTML = '<svg width="25" height="25" viewBox="0 0 25 25" aria-hidden="true" style="overflow:visible"><path d="M4.13 2.03 L18.03 6.81 Q22.67 8.41 18.68 11.26 L18.26 11.56 Q14.35 14.35 11.56 18.26 L11.26 18.68 Q8.41 22.67 6.81 18.03 L2.03 4.13 Q0.92 0.92 4.13 2.03Z" fill="#4f8cff" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/></svg>';
        (document.body || document.documentElement).appendChild(root);
      }
      if (root.dataset) root.dataset.visualGen = ${JSON.stringify(String(visualGen))};
      root.querySelector('[data-border]').style.borderRadius =
        '0 0 ${bottomRightRadius}px ${bottomLeftRadius}px';
      const cursor = root.querySelector('[data-cursor]');
      const p = ${JSON.stringify(visualPoint)};
      const x = p && Number.isFinite(p.x) ? p.x
        : p && Number.isFinite(p.relativeX) ? innerWidth * p.relativeX : NaN;
      const y = p && Number.isFinite(p.y) ? p.y
        : p && Number.isFinite(p.relativeY) ? innerHeight * p.relativeY : NaN;
      if (Number.isFinite(x) && Number.isFinite(y)) {
        // The SVG's symmetric rounded pointer nose apex is at (2,2) and translate(-2,-2)
        // anchors it exactly on the trusted CDP coordinate. Near an edge the
        // body mirrors inward across (2,2), so the visible hotspot never drifts.
        const safeX = Math.max(2, Math.min(Math.max(2, innerWidth - 2), x));
        const safeY = Math.max(2, Math.min(Math.max(2, innerHeight - 2), y));
        const glyph = cursor.querySelector('svg');
        if (glyph) {
          const flipX = safeX > innerWidth - 24 ? -1 : 1;
          const flipY = safeY > innerHeight - 24 ? -1 : 1;
          glyph.style.transformOrigin = '2px 2px';
          glyph.style.transform = 'scale('+flipX+','+flipY+')';
        }
        cursor.style.display='block'; cursor.style.left=safeX+'px'; cursor.style.top=safeY+'px';
      } else cursor.style.display='none';
      return true;
    })()`);
    return { ok: res === true };
  } catch (_e) {
    return { ok: false, error: 'visual_dom_set_failed' };
  }
}

function classifyWindowVisualClear(win, key, conv, runId = '') {
  const vis = win?._agentControlVisual;
  if (!vis) return 'skip';
  const visConv = String(vis.convKey || '');
  if (visConv && visConv !== key) return 'skip';
  if (!runId) return 'clear';
  const visRun = String(vis.runId || '');
  if (visRun) return visRun === runId ? 'clear' : 'skip';
  // Empty-runId legacy state: clear ONLY when we can prove this exact runId owns
  // the conversation, has not been retired/superseded, and no command is in flight.
  if (!conv) return 'skip';
  if (conv._agentVisualRetiredRuns?.has(runId)) return 'skip';
  const convVisualRun = String(conv._agentVisualRunId || '');
  const convActivityRun = String(conv._agentActivityRunId || '');
  if (convVisualRun !== runId) return 'skip';
  if (convActivityRun && convActivityRun !== runId) return 'skip';
  if ((conv._agentCmdInFlight || 0) > 0) return 'defer_in_flight';
  return 'clear';
}

async function clearAgentControlVisuals(gkey, runId = '', clearActivity = true, opts = {}) {
  const key = groupKeyOf(gkey);
  const conv = convs.get(key);
  const excludeWin = opts?.excludeWin || null;
  const preserveRunState = opts?.preserveRunState === true;
  const candidates = new Set();
  for (const id of (conv?.windowIds || [])) {
    const w = getWindow(id);
    if (w) candidates.add(w);
  }
  // Include any live window still tagged with this conversation (e.g. recently unshared/detached).
  for (const w of windows.values()) {
    if (w?._agentControlVisual?.convKey === key) candidates.add(w);
  }
  const toClear = [];
  const failedWindowIds = [];
  let skippedCount = 0;
  let deferredInFlight = false;
  for (const win of candidates) {
    if (excludeWin && win === excludeWin) continue;
    const action = classifyWindowVisualClear(win, key, conv, runId);
    if (action === 'clear') toClear.push(win);
    else if (action === 'defer_in_flight') {
      deferredInFlight = true;
      failedWindowIds.push(win.id);
    } else if (win._agentControlVisual) {
      skippedCount += 1;
    }
  }
  const results = await Promise.all(toClear.map((win) => setAgentControlVisual(win, false)));
  let clearedCount = 0;
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    if (r && r.ok) clearedCount += 1;
    else failedWindowIds.push(toClear[i].id);
  }
  if (failedWindowIds.length > 0) {
    return {
      ok: false,
      clearedCount,
      skippedCount,
      failedWindowIds,
      error: deferredInFlight ? 'visual_clear_deferred_in_flight' : 'visual_dom_clear_failed',
    };
  }
  if (conv && !preserveRunState) {
    if (runId) {
      if (!conv._agentVisualRunId || conv._agentVisualRunId === runId) {
        recordRetiredVisualRun(conv, runId);
        if (conv._agentVisualRunId === runId) conv._agentVisualRunId = '';
        conv._agentVisualEpoch = (conv._agentVisualEpoch || 0) + 1;
      }
    } else if (clearActivity && conv._agentVisualRunId) {
      recordRetiredVisualRun(conv, conv._agentVisualRunId);
      conv._agentVisualRunId = '';
      conv._agentVisualEpoch = (conv._agentVisualEpoch || 0) + 1;
    }
  }
  if (clearActivity) clearAgentActivity(gkey, runId);
  return { ok: true, clearedCount, skippedCount, failedWindowIds: [] };
}

/**
 * Snapshot currently-drawn agent visuals for a manual tab switch and remove
 * them asynchronously AFTER `conv.activeWindowId` + `applyBounds()` complete.
 *
 * Why: awaiting `jsInWinBounded(..., 3000)` before switching stalls tab changes
 * for up to 3s whenever the old tab's renderer is busy. Tagging each snapshot
 * with `(expectedGen, expectedRunId)` guarantees a slow background cleanup can
 * never clear a newer agent run or new visual overlay.
 */
function snapshotAgentVisualsForManualSwitch(gkey) {
  const key = groupKeyOf(gkey);
  const conv = convs.get(key);
  const candidates = new Set();
  for (const id of (conv?.windowIds || [])) {
    const w = getWindow(id);
    if (w) candidates.add(w);
  }
  for (const w of windows.values()) {
    if (w?._agentControlVisual?.convKey === key) candidates.add(w);
  }
  const snapshots = [];
  for (const win of candidates) {
    if (!win?._agentControlVisual) continue;
    if (classifyWindowVisualClear(win, key, conv, '') !== 'clear') continue;
    snapshots.push({
      win,
      expectedGen: Number(win._agentVisualGen || 0),
      expectedRunId: String(win._agentControlVisual.runId || ''),
    });
  }
  return snapshots;
}

function clearAgentVisualSnapshotsAsync(snapshots) {
  if (!Array.isArray(snapshots) || !snapshots.length) return;
  void Promise.all(
    snapshots.map(({ win, expectedGen, expectedRunId }) =>
      setAgentControlVisual(win, false, null, undefined, undefined, { expectedGen, expectedRunId }).catch(() => ({ ok: false }))),
  );
}

function acceptUserSwitchSeq(conv, args) {
  const seq = Number(args?.switchSeq);
  const epoch = String(args?.switchEpoch || '').trim();
  if (!epoch || !Number.isFinite(seq) || seq <= 0) return { accepted: true, epoch: '', seq: 0 };
  if (conv._lastUserSwitchEpoch === epoch && seq < Number(conv._lastUserSwitchSeq || 0)) {
    return { accepted: false, epoch, seq };
  }
  conv._lastUserSwitchEpoch = epoch;
  conv._lastUserSwitchSeq = seq;
  return { accepted: true, epoch, seq };
}

function isUserSwitchStillCurrent(conv, ticket) {
  if (!ticket?.epoch) return true;
  return conv._lastUserSwitchEpoch === ticket.epoch && Number(conv._lastUserSwitchSeq || 0) === ticket.seq;
}

const AGENT_MOVE_TIMING = Object.freeze({ mean: 250, sigma: 25, min: 200, max: 300 });
const AGENT_GESTURE_TIMING = Object.freeze({ mean: 500, sigma: 50, min: 400, max: 600 });
const AGENT_INPUT_FRAME_MS = 16;

// Browser-owned entropy: callers never provide a seed or duration. Rejection sampling
// keeps the normal shape inside the user's explicit safety band instead of piling the
// discarded tails onto the two limits.
function randomUnitOpen() {
  return (crypto.randomBytes(6).readUIntBE(0, 6) + 1) / (0x1000000000000 + 1);
}

function randomTruncatedNormalMs(spec) {
  for (;;) {
    const z = Math.sqrt(-2 * Math.log(randomUnitOpen())) * Math.cos(2 * Math.PI * randomUnitOpen());
    const value = Math.round(spec.mean + spec.sigma * z);
    if (value >= spec.min && value <= spec.max) return value;
  }
}

// Velocity ramps linearly over the first/last 10% and is constant in between.
// The integrated area is normalized to one, so velocity is continuous and the
// final progress is exact even when wall-clock scheduling skips overdue frames.
function easedTimelineProgress(t) {
  const x = Math.max(0, Math.min(1, t));
  if (x < .1) return x * x / .18;
  if (x <= .9) return (x - .05) / .9;
  const tail = 1 - x;
  return 1 - tail * tail / .18;
}

function routeMetrics(points) {
  const lengths = [];
  let total = 0;
  for (let i = 1; i < points.length; i += 1) {
    const length = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
    lengths.push(length);
    total += length;
  }
  return { lengths, total };
}

function routePoint(points, metrics, progress) {
  if (!metrics.total) return points[points.length - 1];
  let remaining = metrics.total * Math.max(0, Math.min(1, progress));
  for (let i = 0; i < metrics.lengths.length; i += 1) {
    const length = metrics.lengths[i];
    if (remaining <= length || i === metrics.lengths.length - 1) {
      const ratio = length ? remaining / length : 1;
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * ratio,
        y: points[i].y + (points[i + 1].y - points[i].y) * ratio,
      };
    }
    remaining -= length;
  }
  return points[points.length - 1];
}

async function visualPixelPoint(win) {
  const viewport = await jsInWinBounded(win, `({ width: innerWidth, height: innerHeight, vvs: Number(visualViewport?.scale) || 1 })`);
  if (Number(viewport?.vvs) > 0) win._lastVisualViewportScale = Number(viewport.vvs);
  const width = Number(viewport?.width);
  const height = Number(viewport?.height);
  const clampPoint = (x, y) => {
    if (width > 0 && height > 0) {
      return {
        x: Math.max(0, Math.min(Math.max(0, width - 1), x)),
        y: Math.max(0, Math.min(Math.max(0, height - 1), y)),
      };
    }
    return { x, y };
  };
  const point = win._agentControlVisual?.point;
  if (point && Number.isFinite(point.x) && Number.isFinite(point.y)) return clampPoint(point.x, point.y);
  if (point && Number.isFinite(point.relativeX) && Number.isFinite(point.relativeY) && viewport) {
    return clampPoint(width * point.relativeX, height * point.relativeY);
  }
  return clampPoint(Number(viewport?.width || 1) * .6, Number(viewport?.height || 1) * .6);
}

function agentMouseCoordinateScales(win) {
  const emulationScale = win?._deviceEmulation && Number(win._deviceAppliedScale) > 0
    ? Number(win._deviceAppliedScale) : 1;
  let zoomFactor = 1;
  try {
    const zf = Number(win?.view?.webContents?.getZoomFactor?.());
    if (Number.isFinite(zf) && zf > 0) zoomFactor = zf;
  } catch (_e) {}
  const visualViewportScale = Number(win?._lastVisualViewportScale) > 0
    ? Number(win._lastVisualViewportScale) : 1;
  return { emulationScale, zoomFactor, visualViewportScale, dipScale: zoomFactor * visualViewportScale };
}

function matchesExpectedAgentMouse(expected, type, input) {
  if (!expected || !Number.isFinite(input?.x) || !Number.isFinite(input?.y)) return false;
  const dx = Math.abs(Number(input.x) - expected.x);
  const dy = Math.abs(Number(input.y) - expected.y);
  if (dx > 1.5 || dy > 1.5) return false;
  if (type === expected.type && !expected.matched) {
    expected.matched = true;
    return true;
  }
  // Chromium may synthesize companion mouseEnter/mouseLeave at the exact widget
  // point beside an agent mouseMoved without any human input.
  if (expected.type === 'mouseMove' && (type === 'mouseEnter' || type === 'mouseLeave')) {
    return true;
  }
  return false;
}

async function agentMouseEvent(win, params, timeoutMs = 1500) {
  const eventTypes = { mouseMoved: 'mouseMove', mousePressed: 'mouseDown', mouseReleased: 'mouseUp', mouseWheel: 'mouseWheel' };
  const { emulationScale, dipScale } = agentMouseCoordinateScales(win);
  const cdpParams = emulationScale !== 1 && Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y))
    ? { ...params, x: Number(params.x) * emulationScale, y: Number(params.y) * emulationScale }
    : params;
  const expected = {
    type: eventTypes[cdpParams.type] || cdpParams.type,
    x: Number(cdpParams.x) * dipScale,
    y: Number(cdpParams.y) * dipScale,
    matched: false,
  };
  win._agentExpectedMouse = expected;
  try {
    return await cdpBounded(win, 'Input.dispatchMouseEvent', cdpParams, timeoutMs);
  } finally {
    if (win._agentExpectedMouse === expected) win._agentExpectedMouse = null;
  }
}

async function smoothMouseRoute(win, route, options = {}) {
  const sequence = win.navigation?.snapshot().sequence;
  const humanInputEpoch = Number(win._humanInputEpoch || 0);
  const start = options.start || await visualPixelPoint(win);
  const points = [start, ...route.map((point) => ({ x: Number(point.x), y: Number(point.y) }))];
  const metrics = routeMetrics(points);
  if (!metrics.total) {
    const end = points[points.length - 1];
    return { ok: true, x: end.x, y: end.y, dispatched: 0, duration_ms: 0, target_duration_ms: 0 };
  }
  const duration = randomTruncatedNormalMs(options.gesture ? AGENT_GESTURE_TIMING : AGENT_MOVE_TIMING);
  const startedAt = Date.now();
  let dispatched = 0;
  let last = start;
  let completed = false;
  while (!completed) {
    if (windows.get(win.id) !== win || Number(win._humanInputEpoch || 0) !== humanInputEpoch ||
        navigationFailure(win.navigation?.snapshot()) ||
        sequence !== win.navigation?.snapshot().sequence) {
      return { ok: false, error: 'page changed or user took control during mouse movement', dispatched, interrupted: true, x: last.x, y: last.y };
    }
    const elapsed = Date.now() - startedAt;
    const frame = Math.floor(elapsed / AGENT_INPUT_FRAME_MS) + 1;
    const due = Math.min(startedAt + duration, startedAt + frame * AGENT_INPUT_FRAME_MS);
    if (due > Date.now()) await waitMs(due - Date.now());
    const timeline = Math.min(1, (Date.now() - startedAt) / duration);
    completed = timeline >= 1;
    const point = routePoint(points, metrics, easedTimelineProgress(timeline));
    const sent = await agentMouseEvent(win, {
      type: 'mouseMoved', x: point.x, y: point.y,
      button: options.button, buttons: options.buttons || 0, modifiers: options.modifiers || 0,
    });
    if (sent?.__error) return { ok: false, error: sent.__error, dispatched, x: last.x, y: last.y };
    if (sent?.__timeout) return { ok: false, error: 'mouse movement acknowledgement timed out', dispatched, unknown: true, x: point.x, y: point.y };
    dispatched += 1;
    last = point;
    await setAgentControlVisual(win, true, point);
  }
  const end = points[points.length - 1];
  return { ok: true, x: end.x, y: end.y, dispatched, duration_ms: Date.now() - startedAt,
    target_duration_ms: duration };
}

async function smoothMouseMove(win, point) {
  return smoothMouseRoute(win, [point]);
}

async function clickRef(win, ref) {
  // The user-input shield is above the page; trusted hit-testing must see through
  // it for the whole measure/move/press transaction.
  await shieldPassThrough(win);
  const rect = await rectForRef(win, ref);
  if (!rect) throw new Error(`element not found for ref=${ref}（先调用 read 获取最新 ref）`);
  if (!(rect.w > 0 && rect.h > 0) || !rect.visible) {
    return { ok: false, error: '目标元素无有效尺寸/不可见，可能点到的是隐藏副本，请重新 query 或加 visible_only' };
  }
  if (!rect.hit) return { ok: false, error: '目标被覆盖或没有可命中的可见区域，未派发点击', ref };
  // 回显：把「实际点中的元素」带回给 agent 事后核对（配合 ref 代数校验，双保险防错点）。
  const echo = {};
  if (rect.tag) echo.clicked_tag = rect.tag;
  if (rect.label) echo.clicked_label = rect.label;
  if (rect.href) echo.clicked_href = rect.href;
  if (ensureDebugger(win)) {
    try {
      const moved = await smoothMouseMove(win, { x: rect.x, y: rect.y });
      if (!moved.ok) return { ok: false, error: `${moved.error}，未派发点击`, ref };
      let verified = await rectForRef(win, ref, { scroll: false });
      if (!verified || !verified.visible || !verified.hit) {
        return { ok: false, error: '鼠标移动后目标位置变化或被覆盖，未派发点击', ref };
      }
      if (Math.abs(verified.x - rect.x) > .5 || Math.abs(verified.y - rect.y) > .5) {
        const relocated = await smoothMouseMove(win, { x: verified.x, y: verified.y });
        if (!relocated.ok) return { ok: false, error: '目标移动后无法重新定位，未派发点击', ref };
        verified = await rectForRef(win, ref, { scroll: false });
        if (!verified || !verified.visible || !verified.hit) {
          return { ok: false, error: '目标坐标未稳定，未派发点击', ref };
        }
      }
      await setAgentControlVisual(win, true, { x: verified.x, y: verified.y });
      const down = await agentMouseEvent(win, { type: "mousePressed", x: verified.x, y: verified.y, button: "left", clickCount: 1 });
      if (down?.__error || down?.__timeout) return { ok: false, error: '鼠标按下未获执行端确认，点击结果未知', ref };
      const up = await agentMouseEvent(win, {
        type: "mouseReleased", x: verified.x, y: verified.y, button: "left", clickCount: 1,
      });
      if (up?.__error) return { ok: false, error: `鼠标释放失败，点击结果未知：${up.__error}`, ref };
      // 超时**不是失败**：鼠标事件已经派发出去了，页面处理器也已经跑起来了（否则不会冻住）。
      // 绝不能因此回落到下面的 JS click —— 那会把同一个按钮点第二次。
      return { ok: true, ref, via: "cdp", hit_verified: true, interaction_dispatched: true,
        business_effect_confirmed: false, blocked: !!(up && up.__timeout), ...echo };
    } catch (e) {
      return { ok: false, error: `可信点击派发失败：${String(e?.message || e)}`, ref };
    }
  }
  return { ok: false, error: '无法建立可信输入通道，未使用脚本伪造点击', ref };
}

/** 等页面走完一帧再返回。
 *
 *  双 rAF：第一个回调在**本帧绘制前**触发，第二个落到下一帧——中间隔了一次完整的
 *  样式计算 + 布局 + 提交。hover 触发的 UI 往往不是同步出现的（CSS transition、
 *  React 的 onMouseEnter → setState → 重渲染都要至少一帧），不等这一下就返回，
 *  agent 紧接着的 read 会读到「悬停前」的 DOM，白跑一趟还以为元素不存在。 */
/** 等一帧真正画出来。**必须有上限**：requestAnimationFrame 在窗口不合成时（非活动标签停在
 *  HIDDEN_ORIGIN、被系统遮挡、渲染器忙成一团）根本不会回调，那句 await 就永远挂着。
 *  这是"hover 明明生效了、工具却超时"的头号嫌疑：鼠标事件早已派发出去（菜单都弹出来了），
 *  卡住的是它后面这一步。等不到帧不是错误——最多是快照拍早了一点，直接往下走即可。 */
async function waitForPaintFrame(win) {
  try {
    await jsInWinBounded(
      win,
      `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`,
      1500,
    );
  } catch (_e) {}
}

/** 把鼠标移到 ref 元素中心并停在那儿（只移动、不按下），用于触发 hover 才显形的 UI。
 *
 *  两条硬约束，缺一条这个工具就是坏的：
 *
 *  1. **必须先 shieldPassThrough**。agent 操作期间页面上盖着一层全屏护盾
 *     （__flops_agent_shield__，用来挡住用户误触）。CDP 派发的 mouseMoved 走的是真实命中测试，
 *     护盾会把它整个吃掉，hover 落在护盾上而不是目标元素上 —— 表现为「命令成功但什么都没发生」。
 *  2. **必须等一帧再返回**（见 waitForPaintFrame）。
 *
 *  刻意**不**用「改样式强行显形」那套（给目标加 :hover 类、把子菜单 display 改成 block）：
 *  那只是让元素在 DOM 里可见，站点自己的 mouseenter 处理器没跑过，后续 click 常常无效；
 *  而且改了页面样式就得负责恢复，一旦中途抛错就把用户的页面弄花了。派发真事件没有这些问题。 */
async function hoverRef(win, ref) {
  const sel = refSelectorLiteral(ref);
  const rect = await rectForRef(win, ref); // 内含 scrollIntoView，元素在视口外也能命中
  if (!rect) throw new Error(`element not found for ref=${ref}（先调用 read 获取最新 ref）`);
  if (ensureDebugger(win)) {
    try {
      await shieldPassThrough(win);
      // 只移动，不 press —— 路径会产生真实 hover，这是平滑定位的预期副作用。
      const moved = await smoothMouseMove(win, { x: rect.x, y: rect.y });
      if (!moved.ok) return { ok: false, error: moved.error, ref };
      const verified = await rectForRef(win, ref, { scroll: false });
      if (!verified || !verified.visible || !verified.hit) {
        return { ok: false, error: '鼠标移动后目标位置变化或被覆盖，未完成悬停', ref };
      }
      if (Math.abs(verified.x - rect.x) > .5 || Math.abs(verified.y - rect.y) > .5) {
        const relocated = await smoothMouseMove(win, { x: verified.x, y: verified.y });
        if (!relocated.ok) return { ok: false, error: relocated.error, ref };
        const stable = await rectForRef(win, ref, { scroll: false });
        if (!stable || !stable.visible || !stable.hit) {
          return { ok: false, error: '悬停目标坐标未稳定，未完成悬停', ref };
        }
      }
      await waitForPaintFrame(win);
      const point = win._agentControlVisual?.point || { x: verified.x, y: verified.y };
      return { ok: true, ref, x: point.x, y: point.y, via: "cdp" };
    } catch (_e) {
      // 落到 JS 派发
    }
  }
  // 降级：debugger 挂不上时在页内派发合成事件。bubbles:true 是关键——React 的
  // onMouseEnter/onMouseOver 是委托到根节点上实现的，不冒泡就收不到。
  await jsInWin(
    win,
    `(() => {
      const el = ${sel};
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const opts = {
        bubbles: true, cancelable: true, view: window,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
      };
      const PE = window.PointerEvent || window.MouseEvent;
      try { el.dispatchEvent(new PE('pointerover', opts)); } catch (e) {}
      el.dispatchEvent(new MouseEvent('mouseover', opts));
      el.dispatchEvent(new MouseEvent('mouseenter', opts));
      el.dispatchEvent(new MouseEvent('mousemove', opts));
      return true;
    })()`,
  );
  await waitForPaintFrame(win);
  return { ok: true, ref, x: rect.x, y: rect.y, via: "js" };
}

async function typeInto(win, ref, text, clear, submit, action = "type") {
  const result = await safeType({
    text, clear, submit, action,
    selector: ref != null && ref !== "" ? refSelectorLiteral(ref) : 'document.activeElement',
    js: script => jsInWinBounded(win, script, 5000),
    ready: () => ensureDebuggerReady(win),
    insert: value => cdpBounded(win, "Input.insertText", { text: value }),
  });
  if (!result.ok) return result;
  const via = result.via;
  if (submit) {
    if (via === "cdp" && win.debuggerAttached) {
      try {
        for (const type of ["rawKeyDown", "char", "keyUp"]) {
          await cdp(win, "Input.dispatchKeyEvent", {
            type,
            key: "Enter",
            code: "Enter",
            windowsVirtualKeyCode: 13,
            nativeVirtualKeyCode: 13,
            text: type === "char" ? "\r" : undefined,
          });
        }
      } catch (_e) {}
    } else {
      await jsInWin(win, `(() => {
        const el = document.activeElement;
        if (!el) return;
        const form = el.form || (el.closest && el.closest('form'));
        if (form && form.requestSubmit) { form.requestSubmit(); return; }
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      })()`);
    }
  }
  return { ...result, ref: ref ?? null };
}

async function scrollWin(win, direction, amount) {
  const dy = direction === "up" ? -(amount || 600) : direction === "down" ? (amount || 600) : 0;
  const dx = direction === "left" ? -(amount || 600) : direction === "right" ? (amount || 600) : 0;
  const special = direction === "top" ? "top" : direction === "bottom" ? "bottom" : "";
  const info = await jsInWin(win, `(() => {
    ${special === "top" ? "window.scrollTo(0,0);" : special === "bottom" ? "window.scrollTo(0, document.documentElement.scrollHeight);" : `window.scrollBy(${dx}, ${dy});`}
    return { y: Math.round(window.scrollY), maxY: Math.round(document.documentElement.scrollHeight - window.innerHeight) };
  })()`);
  return { ok: true, scroll: info };
}

const CDP_MODIFIER_BITS = Object.freeze({ alt: 1, control: 2, meta: 4, shift: 8 });
function cdpModifierBits(value) {
  if (value == null) return 0;
  if (!Array.isArray(value)) return NaN;
  let bits = 0;
  for (const raw of value) {
    const key = String(raw || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(CDP_MODIFIER_BITS, key)) return NaN;
    bits |= CDP_MODIFIER_BITS[key];
  }
  return bits;
}

async function validateViewportPoints(win, points) {
  if (!Array.isArray(points) || !points.length || points.some((p) =>
    !p || !Number.isFinite(Number(p.x)) || !Number.isFinite(Number(p.y)))) {
    return { ok: false, error: 'invalid viewport coordinates; input not dispatched', dispatch_status: 'not_dispatched' };
  }
  const viewport = await jsInWinBounded(win, `({ width: innerWidth, height: innerHeight, vvs: Number(visualViewport?.scale) || 1 })`);
  if (Number(viewport?.vvs) > 0) win._lastVisualViewportScale = Number(viewport.vvs);
  const width = Number(viewport?.width);
  const height = Number(viewport?.height);
  if (!(width > 0 && height > 0)) {
    return { ok: false, error: 'page viewport unavailable; input not dispatched', dispatch_status: 'not_dispatched' };
  }
  const normalized = points.map((p) => ({ x: Number(p.x), y: Number(p.y) }));
  const outside = normalized.find((p) => p.x < 0 || p.y < 0 || p.x >= width || p.y >= height);
  if (outside) {
    return {
      ok: false,
      error: `viewport coordinate out of bounds (${outside.x}, ${outside.y}) for ${width}x${height}; input not dispatched`,
      dispatch_status: 'not_dispatched',
      viewport: { width, height },
    };
  }
  return { ok: true, points: normalized, viewport: { width, height } };
}

function wheelEventParams({ x, y, deltaX, deltaY, modifiers = 0 }) {
  return { type: 'mouseWheel', x, y, deltaX, deltaY, modifiers };
}

async function wheelAtPoint(win, args) {
  const checked = await validateViewportPoints(win, [{ x: args.x, y: args.y }]);
  if (!checked.ok) return { ...checked, business_effect_confirmed: false };
  const deltaX = Number(args.delta_x);
  const deltaY = Number(args.delta_y);
  if ((!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) || (deltaX === 0 && deltaY === 0)) {
    return { ok: false, error: 'coordinate wheel requires a non-zero finite delta_x or delta_y; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  const modifiers = cdpModifierBits(args.modifiers);
  if (!Number.isFinite(modifiers)) {
    return { ok: false, error: 'invalid modifiers; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  const sequence = win.navigation?.snapshot().sequence;
  // Historical duration_ms is intentionally ignored. Gesture timing belongs to
  // this browser process and cannot be selected or seeded by an Agent.
  const duration = randomTruncatedNormalMs(AGENT_GESTURE_TIMING);
  if (!await ensureDebuggerReady(win) || navigationFailure(win.navigation?.snapshot()) || sequence !== win.navigation?.snapshot().sequence) {
    return { ok: false, error: 'page changed before wheel dispatch', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  await shieldPassThrough(win);
  const point = checked.points[0];
  const positioned = await smoothMouseMove(win, point);
  if (!positioned.ok) return { ok: false, error: positioned.error, dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  const rechecked = await validateViewportPoints(win, [point]);
  if (!rechecked.ok || sequence !== win.navigation?.snapshot().sequence) {
    return { ok: false, error: 'page or viewport changed after mouse positioning; wheel not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  const startedAt = Date.now();
  const humanInputEpoch = Number(win._humanInputEpoch || 0);
  let sentX = 0;
  let sentY = 0;
  let dispatchedSteps = 0;
  let completed = false;
  while (!completed) {
    if (Number(win._humanInputEpoch || 0) !== humanInputEpoch || navigationFailure(win.navigation?.snapshot()) ||
        sequence !== win.navigation?.snapshot().sequence) {
      return { ok: false, error: 'page changed or user took control during wheel gesture', dispatch_status: dispatchedSteps ? 'partial' : 'not_dispatched', dispatched_steps: dispatchedSteps, business_effect_confirmed: false };
    }
    const elapsed = Date.now() - startedAt;
    const frame = Math.floor(elapsed / AGENT_INPUT_FRAME_MS) + 1;
    const due = Math.min(startedAt + duration, startedAt + frame * AGENT_INPUT_FRAME_MS);
    if (due > Date.now()) await waitMs(due - Date.now());
    const timeline = Math.min(1, (Date.now() - startedAt) / duration);
    completed = timeline >= 1;
    const progress = easedTimelineProgress(timeline);
    const nextX = completed ? deltaX : deltaX * progress;
    const nextY = completed ? deltaY : deltaY * progress;
    const stepX = nextX - sentX;
    const stepY = nextY - sentY;
    const sent = await agentMouseEvent(win, wheelEventParams({
      x: point.x, y: point.y, deltaX: stepX, deltaY: stepY, modifiers,
    }));
    if (sent?.__error) return { ok: false, error: sent.__error, dispatch_status: dispatchedSteps ? 'partial' : 'not_dispatched', dispatched_steps: dispatchedSteps, business_effect_confirmed: false };
    dispatchedSteps += 1;
    if (sent?.__timeout) return { ok: false, error: 'wheel acknowledgement timed out; effect unknown, do not retry without reading', dispatch_status: 'unknown', dispatched_steps: dispatchedSteps, business_effect_confirmed: false };
    sentX = nextX;
    sentY = nextY;
  }
  return { ok: true, dispatch_status: 'completed', dispatched: true, dispatched_steps: dispatchedSteps,
    duration_ms: Date.now() - startedAt, x: point.x, y: point.y, delta_x: sentX, delta_y: sentY,
    target_duration_ms: duration, business_effect_confirmed: false };
}

async function dragViewportPath(win, args) {
  const rawPath = args.path;
  if (!Array.isArray(rawPath) || rawPath.length < 2 || rawPath.length > 200) {
    return { ok: false, error: 'drag path must contain 2..200 viewport points; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  const checked = await validateViewportPoints(win, rawPath);
  if (!checked.ok) return { ...checked, business_effect_confirmed: false };
  if (!routeMetrics(checked.points).total) {
    return { ok: false, error: 'drag path must move between distinct points; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  const button = ['left', 'middle', 'right'].includes(args.button) ? args.button : (args.button == null ? 'left' : '');
  if (!button) return { ok: false, error: 'invalid drag button; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  const modifiers = cdpModifierBits(args.modifiers);
  if (!Number.isFinite(modifiers)) return { ok: false, error: 'invalid modifiers; input not dispatched', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  const buttonBits = { left: 1, right: 2, middle: 4 }[button];
  const sequence = win.navigation?.snapshot().sequence;
  if (!await ensureDebuggerReady(win) || navigationFailure(win.navigation?.snapshot()) || sequence !== win.navigation?.snapshot().sequence) {
    return { ok: false, error: 'page changed before drag dispatch', dispatch_status: 'not_dispatched', business_effect_confirmed: false };
  }
  await shieldPassThrough(win);
  let pressed = false;
  let released = false;
  let dispatchedMoves = 0;
  let gestureDurationMs = 0;
  let gestureTargetDurationMs = 0;
  let uncertain = false;
  let failure = '';
  const first = checked.points[0];
  let last = first;
  try {
    const moved = await smoothMouseMove(win, first);
    if (!moved.ok) {
      failure = moved.error;
      uncertain = !!moved.unknown;
    }
    if (!failure && !uncertain) {
      const rechecked = await validateViewportPoints(win, checked.points);
      if (!rechecked.ok || sequence !== win.navigation?.snapshot().sequence) {
        failure = 'page or viewport changed after mouse positioning';
      }
    }
    if (!failure && !uncertain) {
      const down = await agentMouseEvent(win, { type: 'mousePressed', ...first, button, buttons: buttonBits, clickCount: 1, modifiers });
      if (down?.__error) failure = down.__error;
      else {
        pressed = true;
        if (down?.__timeout) uncertain = true;
      }
    }
    if (!failure && !uncertain && pressed) {
      const dragged = await smoothMouseRoute(win, checked.points.slice(1), {
        start: first, gesture: true, button, buttons: buttonBits, modifiers,
      });
      dispatchedMoves = dragged.dispatched || 0;
      gestureDurationMs = dragged.duration_ms || 0;
      gestureTargetDurationMs = dragged.target_duration_ms || 0;
      last = { x: dragged.x ?? first.x, y: dragged.y ?? first.y };
      if (!dragged.ok) {
        failure = dragged.error;
        uncertain = !!dragged.unknown;
      }
    }
    if (!failure && !uncertain) {
      const up = await agentMouseEvent(win, { type: 'mouseReleased', ...last, button, buttons: 0, clickCount: 1, modifiers });
      if (up?.__error) failure = up.__error;
      else if (up?.__timeout) uncertain = true;
      else released = true;
    }
  } finally {
    if (pressed && !released) {
      // Best effort only. Never replay the path: drag is non-idempotent.
      const cleanup = await agentMouseEvent(win, { type: 'mouseReleased', ...last, button, buttons: 0, clickCount: 1, modifiers }, 750);
      released = !cleanup?.__error && !cleanup?.__timeout;
    }
  }
  if (failure) return { ok: false, error: failure, dispatch_status: pressed || dispatchedMoves ? 'partial' : 'not_dispatched', released, dispatched_moves: dispatchedMoves, business_effect_confirmed: false };
  if (uncertain) return { ok: false, error: 'drag acknowledgement timed out; effect unknown, do not retry without reading', dispatch_status: 'unknown', released, dispatched_moves: dispatchedMoves, business_effect_confirmed: false };
  return { ok: true, dispatch_status: 'completed', released: true, dispatched_moves: dispatchedMoves,
    duration_ms: gestureDurationMs, target_duration_ms: gestureTargetDurationMs,
    business_effect_confirmed: false, x: last.x, y: last.y };
}

async function capturePng(win) {
  if (!win || windows.get(win.id) !== win) throw Error('window unavailable');
  const sequence = win.navigation?.snapshot().sequence;
  if (navigationFailure(win.navigation?.snapshot())) return '';
  if (ensureDebugger(win)) {
    try {
      const res = await cdp(win, "Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      if (res && res.data && !navigationFailure(win.navigation?.snapshot()) && sequence === win.navigation?.snapshot().sequence) return res.data;
    } catch (_e) {}
  }
  if (navigationFailure(win.navigation?.snapshot()) || sequence !== win.navigation?.snapshot().sequence) return '';
  const image = await win.view.webContents.capturePage();
  if (navigationFailure(win.navigation?.snapshot()) || sequence !== win.navigation?.snapshot().sequence) return '';
  return image.toPNG().toString("base64");
}

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Math.min(30000, ms || 0))));
}

/** 在指定的对话框策略下执行一个页面动作，结束后复位并把「页面问了什么」带出来。
 *
 *  on_dialog 的三档语义（默认 ask）：
 *    ask     —— **不预先决定**：页面阻塞等待主进程应答，我们的弹窗渲染出来等人点。agent 这次
 *               调用会因此等不到渲染器 ack 而超时返回（cdpBounded 的既有行为），返回值里带
 *               pendingDialog；它可以自己调 dialog.handle 应答，也可以让用户点。
 *    accept  —— 主进程就地答"确定"，不等人，一次到位。
 *    dismiss —— 主进程就地答"取消"。
 *
 *  **复位一定要做**，否则策略会漏给下一次「人自己操作」，把他本该看见的弹窗直接吃掉。 */
async function withDialogPolicy(win, onDialog, run) {
  const policy = onDialog === "accept" || onDialog === "dismiss" ? onDialog : "ask";
  win._dialogUsers = (win._dialogUsers || 0) + 1;
  try {
    if (!await setDialogPolicy(win, policy)) throw Error('dialog interception unavailable; action not dispatched');
    return await run();
  } finally {
    win._dialogUsers = Math.max(0, win._dialogUsers - 1);
    if (win._frameStream) void setDialogPolicy(win, "ask");
    else restoreDialogs(win);
  }
}

/** 页面动作之后，给 JS 对话框事件一个短暂的落地窗口。
 *
 *  confirm 几乎总是由 agent 自己这一次 click/type 触发的，所以**当拍就该让它看见**，
 *  而不是指望它下一步想起来去 read。但 CDP 的 javascriptDialogOpening 是异步到达的，
 *  动作命令返回得比它还快，不等一下就会漏报。
 *
 *  一旦事件到达立即返回，所以有弹窗时几乎不花时间；没弹窗时才付满这点上限。 */
async function settleDialog(win, ms = 150) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (win.pendingDialog) return win.pendingDialog;
    await waitMs(25);
  }
  return win.pendingDialog || null;
}

/** 页面动作类命令的统一返回补充：把弹窗状态挂上去。 */
/** 页内 JS 超时（executeJavaScript 拿不回来）时的**结构化答复**。
 *
 *  **要害是先看有没有挂起的对话框**。页面 alert/confirm/prompt 由主进程持有原生回调，
 *  它会把渲染器的 **JS 主线程整个阻塞**到应答到达为止。这时候：
 *    · 已经画出来的内容照常显示、动画照常（所以人看着"页面很流畅、菜单瞬间就弹出来了"）；
 *    · 但**任何 executeJavaScript 都排不进去**——不是超时那么简单，是**永远不会执行**；
 *    · 于是这一条之后的每一次 read / query / 快照全部跟着挂，直到页面被刷新。
 *  这正是"hover 瞬间生效 → 快照超时 → 后续 query 全挂 → 刷新才好"的完整链条。
 *
 *  jsInWinBounded 的超时只是**我们不等了**，底层那次调用仍排在渲染器队列里（没有取消 API），
 *  所以光加超时治不了级联，必须把真正的原因告诉调用方——而对话框这种是**一句话就能解开的**。 */
function rendererStuckResult(win, extra) {
  if (navigationFailure(win.navigation?.snapshot())) return { ...extra, ok: false, error: 'navigation_failed', navigation: win.navigation.snapshot() };
  const pending = (win && win.pendingDialog) || null;
  if (pending) {
    return {
      ok: false,
      renderer_blocked_by_dialog: true,
      pendingDialog: pending,
      ...extra,
      error:
        `这个页面弹出了一个 ${pending.type || "对话框"} 正等着应答，页面的 JS 线程被它冻住了` +
        `（所以读取/查询全都超时，但画面看起来一切正常）。` +
        `内容：${String(pending.message || "").slice(0, 200)}。` +
        `用 local_browser_handle_dialog 应答它（accept true/false），应答完页面立刻恢复，不用刷新。`,
    };
  }
  return {
    ok: false,
    renderer_unresponsive: true,
    ...extra,
    error:
      "这个标签页的 JS 线程没有响应：页面里可能有脚本在死循环，或有被接管的对话框没应答完。" +
      "注意画面可能看起来完全正常——已经画出来的内容不受影响。" +
      "先用 local_browser_get_state 看看有没有 pendingDialog（有就用 local_browser_handle_dialog 应答）；" +
      "没有的话用 local_browser_navigate(action=\"reload\") 重新加载这个页面——重载走浏览器进程，" +
      "不需要那条卡住的 JS 线程配合，是最轻的恢复手段；再不行才 local_browser_tabs(op=close) 关掉重开。",
  };
}

function withDialogState(win, res, overridden) {
  return {
    ...res,
    // overriddenDialog：「页面问了这个，主进程已按 on_dialog 就地答了」，人来不及看见，故留痕。
    // pendingDialog：via='electron'，执行端持有原生回调；本机/跨机共用。
    overriddenDialog: overridden || null,
    pendingDialog: win.pendingDialog || null,
    lastAutoDismissedDialog:
      win.lastAutoDismissedDialog && nowMs() - win.lastAutoDismissedDialog.at < AUTO_DISMISS_REPORT_MS
        ? win.lastAutoDismissedDialog
        : null,
  };
}

async function waitForIdle(win, timeoutMs) {
  const wc = win.view.webContents;
  const deadline = Date.now() + Math.min(30000, timeoutMs || 10000);
  while (Date.now() < deadline) {
    if (navigationFailure(win.navigation?.snapshot())) return true;
    if (!wc.isLoading()) return true;
    await waitMs(150);
  }
  return !wc.isLoading();
}

// ── 命令分发（渲染层 IPC + agent 反向通道共用）───────────────────────────────
async function runCommand(command, a, gkey, ctx) {
  historyIntent(ctx.targetWin);
  const isAgent = ctx.origin === "agent";
  const conv = getConv(gkey);
  touchConv(gkey);
  // agent 活动是 GC 的主判据（见 gcSweep）。旧实现只在窗口上记 lastAgentAt 却从不读，
  // GC 反而去看 hadUI —— 真正该决定寿命的信号被记下来然后扔掉了。
  if (isAgent) conv.lastAgentAt = nowMs();
  // Ordinary-only lookup, no private registry. Never operate on the stale
  // previous document underneath an error surface.
  if (['read','console','query','click','hover','type','press_key','scroll','drag','wait.change',
    'input.click','input.move','input.scroll','input.key','input.type'].includes(command)) {
    const explicit = a.window_id || a.windowId;
    const target = explicit ? (ctx.targetWin?.id === normalizeObjectId(explicit) ? ctx.targetWin : null)
      : ctx.targetWin || activeWindowOf(gkey);
    if (navigationFailure(target?.navigation?.snapshot())) return { ok: false, error: 'navigation_failed', navigation: target.navigation.snapshot() };
  }
  switch (command) {
    case "agent.visual.clear": {
      const cleared = await clearAgentControlVisuals(gkey, String(a.run_id || ''));
      return cleared.ok
        ? { ok: true, cleared: cleared.clearedCount, skipped: cleared.skippedCount }
        : { ok: false, error: cleared.error || 'visual_clear_failed', failedWindowIds: cleared.failedWindowIds || [] };
    }
    case "agent.visual.begin": {
      const conv = getConv(gkey);
      const runId = String(a.run_id || '');
      const explicit = a.window_id || a.windowId || a.tab_id || a.id;
      let win = ctx.targetWin || null;
      if (!win && explicit) {
        const r = await resolveWindow(gkey, explicit, { origin: ctx.origin });
        if (r.error) return { ok: false, error: r.error };
        win = r.win;
      }
      if (!win) win = agentWindowOf(gkey);
      if (runId) activateVisualRun(conv, runId);
      if (win) {
        await clearAgentControlVisuals(gkey, '', false, { excludeWin: win, preserveRunState: true });
        await setAgentControlVisual(win, true, null, runId, gkey);
      }
      return { ok: true, window_id: win ? globalWindowId(win.id) : null };
    }
    // Local presentation transaction: metadata still decides deletion/unsharing.
    // Retain the old page off-screen until ACK so a failed close is reversible.
    case "view.closeTransition": {
      conv._closingIds ||= new Set();
      conv._closeTransitions ||= new Map();
      const token = String(a.token || '');
      if (!token) return { ok: false };
      if (a.phase === 'prepare') {
        if (conv._closeTransitions.has(token)) return { ok: true };
        const ids = (a.ids || []).map(normalizeObjectId).filter(id => conv.windowIds.includes(id));
        const before = conv.activeWindowId;
        for (const id of ids) conv._closingIds.add(id);
        if (ids.includes(before)) {
          let next = normalizeObjectId(a.fallback?.id);
          if (conv._closingIds.has(next)) next = null;
          if (!next) next = fallbackActiveWindowId(conv, before);
          if (next) {
            const win = getWindow(next) || ensureSession(next, {
              ownerConvId: a.fallback?.ownerConversationId || gkey, url: a.fallback?.url || HOME_URL,
            });
            if (!conv.windowIds.includes(win.id)) conv.windowIds.push(win.id);
            conv.activeWindowId = win.id;
            returnFromCastHost(win); // establish fallback membership before detaching the old page
          } else conv.activeWindowId = null;
          if (ids.includes(conv.agentWindowId)) conv.agentWindowId = conv.activeWindowId;
        }
        conv._closeTransitions.set(token, { before, after: conv.activeWindowId, ids });
      } else if (a.phase === 'settle') {
        const transition = conv._closeTransitions.get(token);
        if (!transition) return { ok: true };
        const success = new Set((a.closedIds || []).map(normalizeObjectId));
        for (const id of transition.ids) {
          conv._closingIds.delete(id);
          if (success.has(id)) conv.windowIds = conv.windowIds.filter(wid => wid !== id);
        }
        // Do not steal selection from a newer close/new/switch gesture.
        if (!success.has(transition.before) && getWindow(transition.before) &&
            !conv._closingIds.has(transition.before) && conv.activeWindowId === transition.after) {
          conv.activeWindowId = transition.before;
        }
        conv._closeTransitions.delete(token);
      } else return { ok: false };
      applyBounds();
      // Closing the foreground tab is also a user activation of its fallback;
      // attachment recovery and agent presentation must not consume retries.
      if (!isAgent && a.phase === 'prepare') proxyRefresh.activate(getWindow(conv.activeWindowId));
      broadcastConvState(gkey);
      return { ok: true, ...convWindowsPayload(conv) };
    }
    // 渲染层：锚点跟随 / 显隐（每对话列各自的 bounds/visible，互不影响别列）
    case "view.setBounds": {
      conv.bounds = { x: a.x || 0, y: a.y || 0, width: a.width || 0, height: a.height || 0 };
      // 圆角由**消费者**说了算（cobrowser 分栏把网页做成一张内缩的卡片），
      // 所以它跟着锚点矩形一起来，不写死在建窗时。
      conv.radius = Math.max(0, Number(a.radius) || 0);
      // corners：底部两角的反圆角遮罩配置（半径 + 面板背景色）。渲染层从 CSS 变量读，
      // 明暗主题切换时会重发，所以颜色跟着主题走。缺省 = 不遮。
      conv.corners =
        a.corners && typeof a.corners === "object"
          ? {
              bl: Number(a.corners.bl) || 0,
              br: Number(a.corners.br) || 0,
              color: String(a.corners.color || ""),
              shadow: String(a.corners.shadow || ""),
            }
          : null;
      const visualWin = conv.activeWindowId ? getWindow(conv.activeWindowId) : null;
      if (visualWin?._agentControlVisual) {
        await setAgentControlVisual(
          visualWin,
          true,
          visualWin._agentControlVisual.point,
          visualWin._agentControlVisual.runId,
          visualWin._agentControlVisual.convKey,
        );
      }
      applyBounds();
      return { ok: true };
    }
    // 全局网页显示比例（page zoom）。全机一份、跨对话共享，故忽略 conv：直接改全局 + 应用到
    // 所有活窗口 + 落盘。归本地视图管线（和 setBounds/setVisible 同列），不走服务器中继。
    case "view.setZoom": {
      const targetAuxId = String(a.hostAuxId || "").trim();
      if (targetAuxId && targetAuxId !== "main") {
        const zoom = setAuxHostZoom(targetAuxId, a.zoom);
        return { ok: true, zoom, hostAuxId: targetAuxId };
      }
      const zoom = setCobrowserZoomAll(a.zoom);
      // 主动回一张缩放后的定格图：调缩放时菜单开着，原生视图正让位（面板显示的是 still），
      // 不重抓的话用户要等关掉菜单才看到变化。抓的是**本会话当前活动窗口**缩放后的实时帧。
      let still = null;
      const dw = activeWindowOf(gkey);
      if (dw && !isAuxHosted(dw.id)) {
        // 等渲染器把 zoom 应用 + 重排完再抓，否则抓到的还是旧帧（setZoomFactor 到渲染器生效是异步的）。
        await waitMs(140);
        still = await captureViewportStillFresh(dw);
      }
      return { ok: true, zoom, still };
    }
    case "view.getZoom": {
      const targetAuxId = String(a.hostAuxId || "").trim();
      return { ok: true, zoom: getZoomForHost(targetAuxId) };
    }
    case "view.setVisible": {
      ensureMainWindowLifecycleHooks();
      // owner 缺省归到 "default"，老调用方（不传 owner）行为不变。
      const owner = String(a.owner || "default");
      if (owner === "pane") {
        conv.waitCardYieldWindowId = !a.visible && a.reason === "yield:external-wait" &&
          externalWaits.list().some(r => r.conversationId === gkey && r.windowId === conv.activeWindowId)
          ? conv.activeWindowId : null;
      }
      if (!conv.visibleOwners) conv.visibleOwners = new Set();
      if (a.visible) conv.visibleOwners.add(owner);
      else conv.visibleOwners.delete(owner);
      conv.visible = conv.visibleOwners.size > 0;
      logView("owner-visibility", { conversationId: gkey, owner, visible: !!a.visible,
        owners: [...conv.visibleOwners], reason: String(a.reason || "unspecified") });
      applyBounds();
      if (a.visible && !isAgent) proxyRefresh.activate(getWindow(conv.activeWindowId));
      return { ok: true, visible: conv.visible, owners: Array.from(conv.visibleOwners) };
    }

    case "view.setPanePresence": {
      ensureMainWindowLifecycleHooks();
      conv.paneVisible = !!a.visible;
      if (a.bounds && hasArea(a.bounds)) conv.paneBounds = roundRect(a.bounds);
      if (!conv.paneVisible && chromeView.visible && !chromeView.hostAuxId && chromeView.gkey === gkey) {
        hideChromeView("pane-hidden");
      }
      if (conv.paneVisible) scheduleChromePrewarm();
      applyBounds();
      return { ok: true, visible: conv.paneVisible };
    }

    // chrome view 的 ⋮ 开关（本机独立叠加视图，承载缩放菜单 / 设置弹窗）。归**本地视图管线**
    // （和 setBounds/setVisible/viewportStill 同列，直连 IPC，不走服务器中继）：chrome view 只在
    // 本机画、跨机看不到，语义上没有「远端」可言。据 gkey 定位上屏视口，menu 模式 show/hide。
    case "chrome.toggle": {
      // mode: menu | proxy | bookmark（当前页编辑）| bookmarks（收藏列表）。
      // **参数在这个 switch 里叫 a，不叫 payload** —— 上一版写成 payload 直接 ReferenceError，
      // 命令整条抛掉、被渲染层的 try/catch 静默吞了，表现就是"点 ⋮ 没反应"。
      if (chromeView.hostAuxId) {
        const prevAux = chromeView.hostAuxId;
        chromeView.hostAuxId = "";
        chromeView.hostItemId = "";
        chromeView.hostBounds = null;
        try { auxHostBridge?.onChromeVisibilityChanged?.(prevAux, false); } catch (_e) {}
      }
      if (a.bounds && hasArea(a.bounds) && !embeddedPrivateBrowser?.blocksOrdinary()) {
        conv.paneBounds = roundRect(a.bounds);
        conv.paneVisible = true;
      }
      chromeView.anchorX = parseOptionalAnchorX(a.anchorX);
      chromeView.page = a.page && typeof a.page === "object" ? { url: String(a.page.url || ""), title: String(a.page.title || ""), iconCandidates: Array.isArray(a.page.iconCandidates) ? a.page.iconCandidates.slice(0, 12).map(safeIconUrl).filter(Boolean) : [] } : null;
      if (a.mode === "bookmark") {
        const target = activeWindowOf(gkey);
        if (target?.view?.webContents && (!chromeView.page || chromeView.page.url === target.view.webContents.getURL())) {
          // Use authoritative page metadata even if the toolbar snapshot is old.
          if (chromeView.page) chromeView.page.iconCandidates = target.iconCandidates || [];
          target.view.webContents.send("browser:requestIcons", { includeSiteIcon: true });
        }
      }
      return toggleChromeView(gkey, a.mode);
    }

    // 收藏夹的真源在服务端、缓存只供离线读取。写操作失败绝不改缓存，调用方会展示明确错误。
    case "bookmarks.list":
      return bookmarkManager.list();
    case "bookmarks.upsert": {
      const res = await bookmarkManager.upsert({ id: a.id, type: a.type, name: a.name, url: a.url, title: a.title, folder: a.folder, ...(Object.hasOwn(a, 'parentFolderId') ? { parentFolderId: a.parentFolderId } : {}), ...(a.iconUrl != null ? { iconUrl: safeIconUrl(a.iconUrl) } : {}) });
      if (res.ok) broadcastBookmarksChanged(res.bookmarks);
      return res;
    }
    case "bookmarks.delete": {
      const res = await bookmarkManager.remove(a.id);
      if (res.ok) broadcastBookmarksChanged(res.bookmarks);
      return res;
    }
    case "bookmarks.open": {
      const url = String(a.url || "").trim();
      if (!url) return { ok: false, error: "收藏网址为空" };
      const targetAuxId = String(a.hostAuxId || chromeView.hostAuxId || "").trim();
      // 这条命令只在接收它的 Electron 主进程创建 WebContentsView；即使当前 UI 正在看远端，
      // 收藏列表也不会把 URL 中继给远端设备。
      const win = createWindow({ ownerConvId: gkey, url, passive: false });
      attachWindowToConv(gkey, win.id, { active: !targetAuxId, origin: "user" });
      if (targetAuxId && typeof auxHostBridge?.dockCreatedTabInAux === "function") {
        auxHostBridge.dockCreatedTabInAux(targetAuxId, win.id, gkey);
        applyZoom(win);
      }
      broadcastConvState(gkey);
      if (!targetAuxId) {
        try { getMainWindow()?.webContents?.send("browser:bookmark-opened", { groupKey: gkey, windowId: win.id }); } catch (_e) {}
      }
      hideChromeView("bookmark-open");
      return { ok: true, id: win.id, ...(targetAuxId ? { hostAuxId: targetAuxId } : {}), ...convWindowsPayload(conv) };
    }

    /** 视口定格图：把「网页此刻的画面」交给面板当底图，好让原生视图先挪开。
     *
     *  归在**本地视图管线**这一类（和 setBounds / setVisible 同列），不走服务器中继：它的存在
     *  理由只有一个 —— 本机原生 WebContentsView 盖在所有 DOM 之上，要让弹窗可见就得把它挪开，
     *  挪开就得有东西顶住背景。跨机场景根本不需要：那边看到的中继画面本身就是定格的页面。
     *  走中继反而要让一张几十 KB 的 JPEG 绕一圈网络，没有任何收益。 */
    case "view.viewportStill": {
      const dw = activeWindowOf(gkey);
      if (!dw) return { ok: true, still: null };
      if (navigationOverlay(dw.navigation?.snapshot())) return { ok: true, still: null, navigation: dw.navigation.snapshot() };
      // 弹窗挂起时页面是**冻住**的，那一刻已经抓过一张（onDialogRequest 里），直接复用：
      // 重抓一次内容完全相同，纯属浪费；更要紧的是别让两条让位路径各抓各的、互相覆盖。
      if (dw._dialogStill) return { ok: true, still: dw._dialogStill };
      return { ok: true, still: await captureViewportStill(dw) };
    }

    // UI 消费者引用计数：只表示「此刻有没有人在看」，用于 GC 不回收正在用的资源。
    // 不再记录 hadUI —— 「有没有人看过」不该影响资源寿命。
    case "conversation.attachUI": {
      ensureMainWindowLifecycleHooks();
      conv.uiRefs = (conv.uiRefs || 0) + 1;
      return { ok: true, uiRefs: conv.uiRefs };
    }
    case "conversation.detachUI": {
      conv.uiRefs = Math.max(0, (conv.uiRefs || 0) - 1);
      return { ok: true, uiRefs: conv.uiRefs };
    }
    // 「为查看而激活」：UI 把视图切到这台设备时发一次，让 object 重新拥有活 session。
    //
    // 在此之前 UI 是纯被动展示：本机只 get_state、跨机只 frame.grab（后者刻意不造窗口），
    // 于是「切到 XENO-PC 看看」只能看到一句空态文案，用户还得自己去点虚线标签。而 agent 那条
    // 路早就会自动恢复（navigate/click → ensureActiveWindow → 按记录重新绑定 session）。
    // 两条路径本该一致：**表达了查看意图，就该把 object 激活成活 session。**
    //
    // createIfMissing=false 是分寸所在：有 object 记录才恢复（那是既存资源，不是凭空创建），
    // 一条记录都没有就保持空态、由用户点「＋」显式新建。恢复本身复用 ensureSession，
    // 1:1 约束与原 owner 归属都保持不变。
    case "conversation.activate": {
      const win = await ensureActiveWindow(gkey, { createIfMissing: false, includeDefaultPages: a.includeDefaultPages !== false });
      return { ok: true, activated: !!win, id: win ? win.id : null, ...convWindowsPayload(conv) };
    }
    // 「孤儿」的判据从「没有 UI 在看」改成「没有任何消费者在用，且已闲置超过兜底 TTL」。
    //
    // 资源归属**对话**，不归属某一次 run：一轮 run 结束不等于窗口该死——下一轮 agent 很可能
    // 接着用同一个页面（登录态、滚动位置都在里面）。所以这个命令不再是「run 结束就回收」，
    // 而降级为**提前触发一次 GC 判定**，判据与 gcSweep 完全一致，不会杀掉还热着的资源。
    case "conversation.reapIfOrphan": {
      const idleFor = nowMs() - Math.max(conv.lastAgentAt || 0, conv.lastActivity || 0);
      if ((conv.uiRefs || 0) <= 0 && !conv.visible && idleFor > IDLE_TTL_MS) {
        destroyConversationResources(gkey);
        return { ok: true, reaped: true };
      }
      return { ok: true, reaped: false };
    }

    // 视图跟随 agent（per-对话）。**只管视图，不拦 agent 的任何命令** —— 从前那对
    // 「接管 / 交还」按钮及其 controlHolder==='user' 拦截已整体删除（见 execCommand 注释）。
    case "control.setFollow": {
      conv.followAgent = !!a.follow;
      try {
        settings.writeCobrowserFollow(gkey, conv.followAgent);
      } catch (_e) {}
      // 刚打开跟随：立刻把视图对齐到 agent 当前工作的那个标签，别等它下一条命令 ——
      // 用户点"跟随"表达的就是"我现在要看 agent 在看什么"。
      if (conv.followAgent && conv.agentWindowId && !conv._closingIds?.has(conv.agentWindowId) && conv.windowIds.includes(conv.agentWindowId)) {
        conv.activeWindowId = conv.agentWindowId;
        conv._presentationSource = "follow";
        conv._presentationSeq = (conv._presentationSeq || 0) + 1;
        applyBounds();
      }
      broadcastConvState(gkey);
      return { ok: true, followAgent: conv.followAgent, ...convWindowsPayload(conv) };
    }
    case "control.get":
      return { ok: true, controlHolder: conv.controlHolder, followAgent: !!conv.followAgent };

    // Shared-tab v2 lifecycle. The server only sends sharedtab.open to the
    // device explicitly chosen by the user; merely rendering a shared tab on a
    // second device must never arrive here.
    case "sharedtab.open": {
      const tabId = String(a.sharedTabId || "").trim();
      const instanceId = normalizeObjectId(a.instanceId);
      const generation = Number(a.generation || 0);
      const canonicalRevision = Number(a.canonicalRevision || 0);
      // Older servers omitted this field and always intended foreground
      // materialization. New servers mark background claims and canonical
      // fanout so an asynchronous relay cannot steal presentation.
      const activate = a.activate !== false;
      const claimMutationId = String(a.claimMutationId || "").trim();
      if (!tabId || !instanceId || !generation) return { ok: false, error: "sharedtab.open requires identity" };
      let existing = [...windows.values()].find((w) => w.sharedTabId === tabId);
      // The relay and HTTP response are independent. If the relay wins, adopt
      // the native popup awaiting this exact idempotent mutation instead of
      // creating a second WebContentsView from the server instance id.
      if (!existing && claimMutationId) {
        existing = [...windows.values()].find((w) =>
          w._awaitingSharedClaim && w._sharedClaimMutationId === claimMutationId &&
          groupKeyOf(w.ownerConversationId) === gkey);
        if (existing) {
          existing.sharedTabId = tabId;
          existing.sharedGeneration = generation;
          existing.sharedCanonicalRevision = canonicalRevision;
          existing.sharedCanonicalUrl = String(a.url || "");
          existing.instanceId = String(a.instanceId || "");
        }
      }
      if (existing) {
        if (Number(existing.sharedGeneration || 0) !== generation) return { ok: false, error: "stale shared-tab generation" };
        if (canonicalRevision && canonicalRevision < Number(existing.sharedCanonicalRevision || 0)) {
          return { ok: true, ignored: true, error: "stale shared-tab canonical revision" };
        }
        const targetUrl = String(a.url || "");
        if (canonicalRevision) {
          existing.sharedCanonicalRevision = canonicalRevision;
          existing._sharedTitleNoMatch = null;
        }
        if (targetUrl) existing.sharedCanonicalUrl = targetUrl;
        // A native background-tab disposition is stronger evidence than a
        // missing/legacy relay field. In particular, when the claim response
        // labels this exact popup before an older server's sharedtab.open
        // arrives, compatibility `activate:true` must not turn it into a user
        // activation and then let follow mode present it.
        const backgroundClaim = !!existing._backgroundPopup;
        const shouldActivate = activate && !backgroundClaim;
        recordPresentation(gkey, 'shared-open', {
          wid: existing.id,
          background: backgroundClaim,
          requestedActivation: activate,
          activationSuppressed: activate && backgroundClaim,
          origin: ctx.origin,
        });
        // Canonical fanout is programmatic: it deliberately has no gesture
        // budget, so receiving a revision can never echo it back to the server.
        if (targetUrl && publicPageUrl(normalizeUrl(targetUrl)) !== HOME_URL) {
          promoteSharedDefaultWindow(existing, a.instanceId);
        }
        const currentUrl = publicPageUrl(existing.view.webContents.getURL() || "");
        const navSnap = existing.navigation?.snapshot?.();
        const inFlightUrl = publicPageUrl(navSnap?.requestedUrl || existing.requestedUrl || "");
        const inFlightSame = (existing.documentLoading || !!navSnap?.loading || existing.view.webContents.isLoadingMainFrame?.()) && inFlightUrl === publicPageUrl(targetUrl);
        const activeRedirect = getActiveRedirectAlias(existing, currentUrl);
        const alreadyLoadedSame = targetUrl && (
          currentUrl === publicPageUrl(targetUrl)
          || exactNavUrl(currentUrl) === exactNavUrl(targetUrl)
          || (activeRedirect && exactNavUrl(activeRedirect.fromUrl) === exactNavUrl(targetUrl))
        );
        if (targetUrl && !alreadyLoadedSame && !inFlightSame) {
          clearSharedGestureBudget(existing);
          void requestNavigation(existing, targetUrl);
        } else {
          // Document already loaded (or popup just adopted) under the new canonical revision:
          // ensure its current title is published to the authoritative shared-tab record.
          scheduleSharedTitlePublish(existing);
        }
        attachWindowToConv(gkey, existing.id, { active: shouldActivate, origin: ctx.origin });
        broadcastConvState(gkey);
        return { ok: true, id: existing.id, ...convWindowsPayload(conv) };
      }
      const gate = await acceptSharedOpenAfterLocalClose(tabId, generation, a.ownerConversationId || gkey, a.instanceId);
      if (!gate.accepted) {
        return { ok: false, ignored: true, error: "stale shared-tab open after local close" };
      }
      const canonicalUrl = String(gate.canonicalUrl || a.url || HOME_URL);
      const win = ensureSession(instanceId, {
        ownerConvId: String(a.ownerConversationId || gkey), url: canonicalUrl,
        sharedTabId: tabId, sharedGeneration: generation, sharedCanonicalRevision: canonicalRevision,
        sharedCanonicalUrl: canonicalUrl, instanceId: String(a.instanceId || ""),
      });
      attachWindowToConv(gkey, win.id, { active: activate, origin: ctx.origin });
      broadcastConvState(gkey);
      return { ok: true, id: win.id, ...convWindowsPayload(conv) };
    }
    case "sharedtab.default": {
      const tabId = String(a.sharedTabId || "").trim();
      const generation = Number(a.generation || 0);
      if (!tabId || !generation) return { ok: false, error: "sharedtab.default requires identity" };
      if (!isAgent) {
        const ticket = acceptUserSwitchSeq(conv, a);
        if (!ticket.accepted) return { ok: true, stale: true, ...convWindowsPayload(conv) };
      }
      if (Number(locallyClosedSharedTabs.get(tabId) || 0) === generation) return { ok: false, ignored: true, error: "shared tab is locally closed" };
      const visualSnapshots = !isAgent ? snapshotAgentVisualsForManualSwitch(gkey) : [];
      const existing = [...windows.values()].find((w) => w.sharedTabId === tabId);
      if (existing) {
        if (!isAgent && conv._sharedSelection && conv._sharedSelection.shared_tab_id !== tabId) {
          conv._sharedSelection = null;
        }
        attachWindowToConv(gkey, existing.id, { active: true, origin: ctx.origin });
        broadcastConvState(gkey);
        clearAgentVisualSnapshotsAsync(visualSnapshots);
        return { ok: true, id: existing.id, ...convWindowsPayload(conv) };
      }
      // Do not call createDefaultSession(..., true): that helper is the
      // legacy '+' path and immediately publishes /windows/open before this
      // shared identity can be tagged, which feeds the v1 migration loop.
      // A shared newtab is local-only presentation until an explicit website
      // navigation materializes the first v2 instance.
      const win = createWindow({ ownerConvId: gkey, url: HOME_URL, passive: false,
        id: `newtab-${crypto.randomBytes(8).toString('hex')}` });
      win._syncedAt = 0;
      win.sharedTabId = tabId;
      win.sharedGeneration = generation;
      if (!isAgent && conv._sharedSelection && conv._sharedSelection.shared_tab_id !== tabId) {
        conv._sharedSelection = null;
      }
      attachWindowToConv(gkey, win.id, { active: true, origin: ctx.origin });
      broadcastConvState(gkey);
      clearAgentVisualSnapshotsAsync(visualSnapshots);
      return { ok: true, id: win.id, ...convWindowsPayload(conv) };
    }
    case "sharedtab.reap": {
      const tabId = String(a.sharedTabId || "").trim();
      const generation = Number(a.generation || 0);
      const neutralOnly = !!a.neutralOnly;
      // Retiring a device-neutral newtab placeholder when another device leaves
      // flops://newtab is presentation cleanup, not an explicit local-only close
      // of a website instance.
      if (tabId && generation && !neutralOnly) locallyClosedSharedTabs.set(tabId, generation);
      let count = 0;
      for (const [wid, win] of [...windows]) {
        if (win.sharedTabId === tabId && Number(win.sharedGeneration || 0) <= generation) {
          if (neutralOnly && !isDefaultPageWindow(win)) continue;
          destroyWindow(wid, { forget: false });
          count += 1;
        }
      }
      return { ok: true, reaped: count };
    }
    case "sharedtab.reload": {
      const tabId = String(a.sharedTabId || ""); const generation = Number(a.generation || 0);
      const target = [...windows.values()].find((w) => w.sharedTabId === tabId && Number(w.sharedGeneration || 0) === generation && !isDefaultPageWindow(w));
      return { ok: !!target && reloadPage(target, !!a.hard, { publish: false }) };
    }
    case "sharedtab.reap_many": {
      const rows = Array.isArray(a.tabs) ? a.tabs : [];
      let count = 0;
      for (const row of rows) {
        const tabId = String(row?.sharedTabId || "").trim();
        const generation = Number(row?.generation || 0);
        if (!tabId || !generation) continue;
        locallyClosedSharedTabs.set(tabId, generation);
        for (const [wid, win] of [...windows]) {
          if (win.sharedTabId === tabId && Number(win.sharedGeneration || 0) <= generation) {
            destroyWindow(wid, { forget: false });
            count += 1;
          }
        }
      }
      return { ok: true, reaped: count };
    }
    case "sharedtab.adopt": {
      const tabId = String(a.sharedTabId || "").trim();
      const instanceId = normalizeObjectId(a.instanceId);
      const generation = Number(a.generation || 0);
      const legacy = getWindow(normalizeObjectId(a.legacyWindowId));
      if (!tabId || !instanceId || !generation || !legacy) return { ok: false, error: "sharedtab.adopt requires a live legacy window" };
      legacy.sharedTabId = tabId;
      legacy.sharedGeneration = generation;
      legacy.instanceId = String(a.instanceId || "");
      // Re-labelling a live entity is not a presentation gesture: migrating
      // several v1 tabs must not leave the last one in front.  Report whether
      // it is the presented tab so the server can carry its highlight over to
      // an unselected workspace (see server _cobrowser_adopt_legacy_shared_instance).
      attachWindowToConv(gkey, legacy.id, { active: false, origin: ctx.origin });
      broadcastConvState(gkey);
      return { ok: true, id: legacy.id, presented: conv.activeWindowId === legacy.id, ...convWindowsPayload(conv) };
    }
    // Agent-facing v2 lifecycle.  The selected executor is this process;
    // server metadata remains authoritative and the server still performs the
    // capability/tombstone/CAS checks.  This command never selects another
    // device, so it cannot silently change agent routing.
    case "sharedtab.manage": {
      if (!syncEnabled() || !selfExecutorId) return { ok: false, error: "shared tabs require server sync" };
      const op = String(a.op || "").trim();
      const base = serverSync.baseUrl.replace(/\/+$/, "");
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` };
      const post = async (path, body) => {
        const res = await businessFetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
        const data = await res.json().catch(() => ({}));
        return res.ok ? { ok: true, ...data } : { ok: false, error: data?.detail || "shared tab request rejected" };
      };
      if (op === "list") {
        const res = await businessFetch(`${base}/api/cobrowser/shared_tabs?conversation_id=${encodeURIComponent(gkey)}`, { headers, signal: AbortSignal.timeout(8000) });
        const data = await res.json().catch(() => ({}));
        return res.ok ? { ok: true, ...data } : { ok: false, error: data?.detail || "shared tab list failed" };
      }
      if (op === "new") return post("/api/cobrowser/shared_tabs/open", { conversation_id: gkey, device_id: selfExecutorId, url: String(a.url || HOME_URL), mutation_id: String(a.mutationId || crypto.randomUUID()) });
      const tabId = String(a.sharedTabId || "").trim();
      const generation = Number(a.generation || 0);
      if (!tabId || !generation) return { ok: false, error: "shared tab identity and generation are required" };
      if (op === "open_local") return post("/api/cobrowser/shared_tabs/instances/open", { shared_tab_id: tabId, generation, device_id: selfExecutorId });
      if (op === "close_local") return post("/api/cobrowser/shared_tabs/instances/close", { shared_tab_id: tabId, generation, device_id: selfExecutorId });
      if (op === "delete") return post("/api/cobrowser/shared_tabs/delete", { shared_tab_id: tabId, generation, device_id: selfExecutorId });
      return { ok: false, error: `unknown shared tab op: ${op}` };
    }

    // 窗口（= 标签）
    case "management.openAck": {
      const settled = settlePendingManagementOpen(a.requestId, {
        ok: a.ok !== false,
        error: a.error || a.reason || "",
        reason: a.reason || a.error || "",
        userMessage: a.userMessage || "",
      });
      return { ok: true, settled };
    }
    case "tab.list":
      return { ok: true, ...convWindowsPayload(conv) };
    case "tab.reorder": {
      // Presentation-only mirror of the renderer's authoritative/optimistic order.
      // Never create, select, navigate or persist entities through this command.
      const ids = Array.isArray(a.order) ? a.order.filter(id => isNewtabId(id) ||
        String(id).startsWith(`${selfExecutorId}:`)).map(normalizeObjectId) : [];
      conv.windowIds = alignLocalOrder(conv.windowIds, ids);
      return { ok: true };
    }
    case "tab.new": {
      if (typeof isInternalManagementUrl === "function" && isInternalManagementUrl(a.url)) {
        return { ok: false, error: "internal management pages are local-only" };
      }
      // windowId：恢复一个已存在的 tab-object（影子标签）。经 ensureSession 保证 1:1——
      // 该 object 若已有活 session（例如另一个对话刚恢复过它）就直接复用，不会重复开。
      // ownerConversationId：沿用 object 的第一归属对话。归属是 object 的固有属性，
      // 不能被「这次恰好是谁恢复了它」改写，否则服务端记录里的 owner 会随手漂移。
      const restoreOwner = String(a.ownerConversationId || "").trim();
      const ownerConvId = restoreOwner ? groupKeyOf(restoreOwner) : gkey;
      // Explicit new-tab commands append by default. Only a caller supplying a
      // real opener anchor requests adjacency; selection alone is not provenance.
      const insertAfter = !a.windowId ? (a.insertAfter || '') : '';
      const initialZoomFactor = Number.isFinite(Number(a.initialZoomFactor)) && Number(a.initialZoomFactor) > 0
        ? settings.normalizeCobrowserZoom(a.initialZoomFactor)
        : null;
      const win = !a.windowId && normalizeUrl(a.url) === homePageUrl()
        ? await createDefaultSession(ownerConvId, a.localFirst === true && ctx.origin === 'user', insertAfter, initialZoomFactor)
        : a.windowId ? await restoreSession(a.windowId, { ownerConvId, url: a.url, title: a.title, faviconUrls: a.faviconUrls }, gkey)
        : ensureSession(a.windowId, { ownerConvId, url: a.url, localOnly: a.localOnly === true && ctx.origin === 'user', initialZoomFactor });
      if (!win) return { ok: false, error: 'Window closed during restoration' };
      // origin 决定新标签抢不抢用户前台：人点「＋」/点影子标签/切设备 → 抢（不受跟随开关影响）；
      // agent 的 local_browser_tabs(op=new) → 只动 agent 指针，视图由 execCommand 末尾按跟随决定。
      attachWindowToConv(gkey, win.id, { active: true, origin: ctx.origin, insertAfter });
      broadcastConvState(gkey);
      return { ok: true, id: win.id, ...convWindowsPayload(conv) };
    }
    case "tab.close": {
      const closeId = normalizeObjectId(a.id);
      if (pendingRestores.has(closeId)) pendingRestores.get(closeId).cancelled = true;
      if (isNewtabId(closeId)) {
        const pending = pendingNewtabPublications.get(closeId);
        if (pending || (getWindow(closeId) && !getWindow(closeId)._syncedAt)) {
          if (pending) pending.cancelled = true;
          detachWindowFromConv(gkey, closeId);
          broadcastConvState(gkey);
          return { ok: true, ...convWindowsPayload(conv) };
        }
        if (!syncEnabled()) return { ok: false, error: "无法连接默认页的服务端记录" };
        const res = await businessFetch(`${serverSync.baseUrl.replace(/\/+$/, "")}/api/cobrowser/windows/close`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${serverSync.token}` },
          body: JSON.stringify({ conversation_id: gkey, window_id: closeId }),
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return { ok: false, error: "关闭默认页失败" };
        detachWindowFromConv(gkey, closeId);
      } else detachWindowFromConv(gkey, closeId);
      broadcastConvState(gkey);
      return { ok: true, ...convWindowsPayload(conv) };
    }
    case "tab.activate": {
      // 同样容忍完整 id：agent 可能拿的是 local_browser_windows 给的那一个（见 normalizeObjectId）。
      const tid = normalizeObjectId(a.id);
      const switchTicket = !isAgent ? acceptUserSwitchSeq(conv, a) : { accepted: true, epoch: '', seq: 0 };
      if (!switchTicket.accepted) {
        return { ok: true, stale: true, ...convWindowsPayload(conv) };
      }
      if (conv.windowIds.includes(tid) && !conv._closingIds?.has(tid)) {
        const current = getWindow(tid);
        const expectedSharedTabId = String(a.sharedTabId || "").trim();
        if (expectedSharedTabId && current?.sharedTabId && current.sharedTabId !== expectedSharedTabId) {
          return { ok: false, error: `window shared-tab mismatch: ${a.id}`, ...convWindowsPayload(conv) };
        }
        // A background shared popup briefly exists as an awaiting local chip.
        // The originating native Cmd-click can leak its tail click into that
        // optimistic shell chip after OpenURLFromTab rearranges native views.
        // Do not turn that same gesture into a foreground activation. Once the
        // claim completes, an explicit click on its shared chip is applied via
        // cloud selection with preserveAgent:true; explicit agent activation
        // remains valid too.
        if (current?._backgroundPopup && !a.preserveAgent && !isAgent) {
          return { ok: true, ignoredBackgroundClaimActivation: true, ...convWindowsPayload(conv) };
        }
        if (current) current._backgroundPopup = false;
        const visualSnapshots = !isAgent ? snapshotAgentVisualsForManualSwitch(gkey) : [];
        if (!current || (isBlankPage(current.view.webContents.getURL()) && (a.url || current._restoreEligible))) {
          const restored = await restoreSession(a.id, { ownerConvId: a.ownerConversationId || gkey, url: a.url, title: a.title }, gkey);
          if (!restored) return { ok: false, error: 'Window closed during restoration' };
          if (!isAgent && !isUserSwitchStillCurrent(conv, switchTicket)) {
            return { ok: true, stale: true, ...convWindowsPayload(conv) };
          }
        }
        if (isAgent) {
          // **agent 切标签只切它自己的工作指针**，不拽用户视图（跟随开着时由 execCommand 末尾切）。
          // 仍然回 ok:true —— 对 agent 而言这次切换是**成功**的：它接下来不带 window_id 的命令
          // 确实会落在这个窗口上。回 false 会让它以为切不过去，进而反复重试。
          conv.agentWindowId = tid;
        } else {
          conv.activeWindowId = tid;
          conv._presentationSource = "user";
          // Clear any memory-only popup claim selection relay once the user
          // explicitly activates a different tab so remounts/state snapshots
          // cannot replay an obsolete popup selection.
          const targetSharedId = String(a.sharedTabId || current?.sharedTabId || "").trim();
          if (conv._sharedSelection && (!targetSharedId || conv._sharedSelection.shared_tab_id !== targetSharedId)) {
            conv._sharedSelection = null;
          }
          // 人选了哪个标签，agent 的默认目标就跟着走（旧行为）—— 但 agent 正在动手时不动它，
          // 理由同 attachWindowToConv 里那段注释（别把它进行中的操作甩到另一个窗口上）。
          if (!a.preserveAgent && (!agentJustActed(conv) || !conv.agentWindowId)) conv.agentWindowId = tid;
          applyBounds();
          proxyRefresh.activate(getWindow(tid));
          clearAgentVisualSnapshotsAsync(visualSnapshots);
        }
        broadcastConvState(gkey);
        return { ok: true, ...convWindowsPayload(conv) };
      }
      return { ok: false, error: `window not in conversation: ${a.id}`, ...convWindowsPayload(conv) };
    }

    // ── 窗口资源注册表：双向查 + 多对话共享 ──
    case "windows.forConversation": {
      const items = conv.windowIds.map((wid) => {
        const w = getWindow(wid);
        return w
          ? {
              // **两种形式都给**，并且把「到处能用的那一个」放在最显眼的名字上：
              //   window_id  = 完整 id，可直接喂给任何接受 window_id 的工具（跨设备也认）
              //   local_id   = 短 id，主进程内部键，调试/对账用
              // 旧字段 windowId 保留不动：跨机中继与前端面板都在读它，改名是无谓的破坏。
              window_id: globalWindowId(w.id),
              local_id: w.id,
              windowId: w.id,
              executorId: w.executorId,
              owner: w.ownerConversationId,
              sharedWith: Array.from(w.sharedWith),
              url: w.url,
              title: w.title,
              passive: !!w.passive,
              // active = **用户正在看的**那一个（视图指针，字段语义不变，别改——工具说明按它写的）；
              // agent_active = **你自己**的工作标签。跟随关掉时两者可以不同：你在后台标签干活，
              // 人在看自己的页面。要在"你正在用的那个"上操作，不带 window_id 即可。
              active: conv.activeWindowId === w.id,
              agent_active: (conv.agentWindowId || conv.activeWindowId) === w.id,
            }
          : null;
      });
      return { ok: true, windows: items.filter(Boolean) };
    }
    case "conversations.forWindow": {
      const w = getWindow(normalizeObjectId(a.windowId));
      if (!w) return { ok: false, error: `no such window: ${a.windowId}` };
      const referencing = convsReferencingWindow(w.id);
      const interacting = referencing.filter((cid) => {
        const c = convs.get(cid);
        return c && c.activeWindowId === w.id && c.visible;
      });
      return {
        ok: true,
        window_id: globalWindowId(w.id), // 完整 id：可直接喂回任何接受 window_id 的工具
        local_id: w.id,
        windowId: w.id,
        executorId: w.executorId,
        owner: w.ownerConversationId,
        sharedWith: Array.from(w.sharedWith),
        referencing,
        interacting,
        url: w.url,
        title: w.title,
        passive: !!w.passive,
      };
    }
    case "window.share": {
      // 把已存在的窗口引用进目标对话（FlowDoc 式多对多）。target 默认 = 当前 ctx 对话。
      const w = getWindow(normalizeObjectId(a.windowId));
      if (!w) return { ok: false, error: `no such window: ${a.windowId}` };
      const target = groupKeyOf(a.conversationId != null ? a.conversationId : ctx.conversationId);
      if (w.special === "newtab" && target !== w.ownerConversationId && !w.sharedWith.has(target)) {
        return { ok: false, error: "默认页属于对话；请在目标对话新建默认页" };
      }
      attachWindowToConv(target, w.id, { active: !!a.active, origin: ctx.origin });
      broadcastConvState(target);
      return { ok: true, window_id: globalWindowId(w.id), local_id: w.id, windowId: w.id, conversationId: target };
    }
    case "window.reap": {
      // **只回收实体，绝不碰 meta。** UI 关标签走的是「先写服务端 meta，再给执行端补一条
      // best-effort 的 window.reap」——走到这里时那条记录已经删干净了，这边要做的只是把本机
      // 这个 WebContentsView 送走。因此 destroyWindow 用 forget:false：再 forget 一次是对着
      // 不存在的记录多发一条删除，更糟的是「unshare 掉最后一个引用」时会误删别人刚接手的记录。
      //
      // 这条命令是**幂等**的：窗口早就不在（比如 60s 对账刚回收过、或用户连点两下）时回
      // ok:true / reaped:false，不当错误 —— 调用方本来就是 best-effort 发的，报错没有意义。
      const rid = normalizeObjectId(a.windowId != null ? a.windowId : a.id);
      if (pendingRestores.has(rid)) pendingRestores.get(rid).cancelled = true;
      const publication = pendingNewtabPublications.get(rid);
      if (publication) publication.cancelled = true;
      if (!rid) return { ok: false, error: "window.reap: windowId is required" };
      const target = getWindow(rid);
      // UI 指定的回落目标：标签条上那个"左邻"（见 CobrowserPane 的 pickFallbackTab）。
      //
      // 为什么由 UI 指定而不是全靠这边的 fallbackActiveWindowId：**顺序的权威在标签条那边**。
      // 主进程的 windowIds 只是本机的 attach 顺序，而用户看到的一行里还混着别的执行端的标签、
      // 影子标签，并且可以拖拽重排（sort_key 存在服务端）。"左边那一个"必须按用户眼睛看到的
      // 那个顺序算，这台机器算不出来。给不出目标（比如左右都没有本机活标签）时留空，
      // 由 fallbackActiveWindowId 按本机顺序兜底。
      const desiredNext = normalizeObjectId(a.activateAfter);
      if (desiredNext && desiredNext !== rid && conv.activeWindowId === rid) {
        // **先落位再销毁**：destroyWindow 只在 activeWindowId 恰好是被销毁那个时才自己挑回落
        // 目标，先把它设成 UI 想要的，那一步就不会再改，并且**只广播一次**（不会先跳到别处
        // 再跳回来）。agent 指针不在这里动：它若指着被销毁的窗口，destroyWindow 会置 null，
        // 那是"回落到视图窗口"的既有语义；它若指着别的窗口，就更不该动。
        //
        // 目标可能是**影子标签**（tab-object 有、活 session 没有：进程重启过、被 GC 回收过，
        // 或它本来就是别处开的、本机从没建过实体）。标签存在就该能接替 —— 实体建没建出来是
        // 实现细节，不该让用户眼里的左邻被跳过去。所以这里按原 objectId + UI 带来的原 url
        // 就地恢复一个 session（ensureSession 保证 1:1，不会重复开），与点影子标签同一套。
        let nextWin = getWindow(desiredNext);
        if (!nextWin) {
          const owner = String(a.activateAfterOwner || "").trim();
          nextWin = ensureSession(desiredNext, {
            ownerConvId: owner ? groupKeyOf(owner) : gkey,
            url: String(a.activateAfterUrl || ""),
          });
        }
        // attachWindowToConv 而不是直接写 activeWindowId：恢复出来的 object 可能还不在这一列的
        // windowIds 里（影子标签本就没挂进来过），只设指针会得到一个"活动窗口不在窗口列表里"
        // 的破状态。origin:"user" —— 这是用户关标签的直接延续，与他手点那一格等价。
        if (nextWin) attachWindowToConv(gkey, nextWin.id, { active: true, origin: "user" });
      }
      if (target) {
        // **对话簿记全部交给 destroyWindow，这里一个字段都不许提前动。**
        // 它靠 `conv.windowIds.includes(wid)` 现算 affected 列表来决定广播给谁；先把 windowIds
        // 摘干净，affected 就是空的，于是**一条 broadcastConvState 都发不出去** —— 原生视图确实
        // 销毁了、活动窗口也确实回落到了邻近那个，但渲染层对此一无所知：它手里的 tabs 还留着
        // 那条已死的标签、activeId 还指着那个已经不存在的窗口。用户看到的就是
        // 「页面瞬间没了并切到隔壁，标签却不消失，而且没有任何标签显示为选中」。
        destroyWindow(rid, { forget: false });
        return { ok: true, reaped: true, window_id: globalWindowId(rid), local_id: rid, windowId: rid };
      }
      // 没有活 session：object 可能还挂在某些对话的 windowIds 里（影子引用）。这条必须自己摘 ——
      // 留着那条悬挂引用，ensureActiveWindow 下次会照着它 ensureSession(HOME_URL)，把一个已经
      // 被关掉的标签凭空复活成一个空白页。摘完自己广播（没有 destroyWindow 帮忙了）。
      const touched = [];
      for (const [cid, c] of convs) {
        // 判据与 destroyWindow 一致：windowIds 里没有、但指针还指着它的，也要修好并广播，
        // 否则那一列会留着一个指向不存在窗口的 activeWindowId（标签条显示不出选中态）。
        if (!c.windowIds.includes(rid) && c.activeWindowId !== rid && c.agentWindowId !== rid) continue;
        const wasActive = c.activeWindowId === rid;
        const nextActive = wasActive ? fallbackActiveWindowId(c, rid) : null; // 左邻优先，摘之前算
        c.windowIds = c.windowIds.filter((x) => x !== rid);
        if (wasActive) c.activeWindowId = nextActive;
        if (c.agentWindowId === rid) c.agentWindowId = null;
        touched.push(cid);
      }
      if (touched.length) applyBounds();
      for (const cid of touched) broadcastConvState(cid);
      return { ok: true, reaped: false, window_id: globalWindowId(rid), local_id: rid, windowId: rid };
    }
    case "window.unshare": {
      const target = groupKeyOf(a.conversationId != null ? a.conversationId : ctx.conversationId);
      detachWindowFromConv(target, normalizeObjectId(a.windowId));
      broadcastConvState(target);
      return { ok: true, window_id: globalWindowId(normalizeObjectId(a.windowId)), windowId: normalizeObjectId(a.windowId), conversationId: target };
    }

    // 导航 / 读取 / 操作 —— 面向 agent（也用于 UI go/reload）
    case "navigate": {
      const checked = validateNavigateArgs(a);
      if (!checked.ok) return checked;
      const rawUrl = checked.url;
      const action = checked.action;
      if (rawUrl && typeof isInternalManagementUrl === "function" && isInternalManagementUrl(rawUrl)) {
        return { ok: false, error: "internal management pages are local-only" };
      }
      let win;
      let createdDirect = false;
      if (checked.newTab) {
        win = normalizeUrl(rawUrl) === homePageUrl() ? await createDefaultSession(gkey)
          : createWindow({ ownerConvId: gkey, url: rawUrl, passive: false, localOnly: a.localOnly === true && ctx.origin === "user" });
        attachWindowToConv(gkey, win.id, { active: true, origin: ctx.origin });
        broadcastConvState(gkey);
        createdDirect = true;
      } else if (action) {
        // 动作类（back/forward/reload/stop）只能作用于已有标签，绝不在空对话上凭空制造空白页。
        const resolved = ctx.targetWin
          ? { win: ctx.targetWin }
          : await resolveWindow(gkey, a.window_id, { origin: ctx.origin, createIfMissing: false });
        if (resolved.error) return { ok: false, error: resolved.error };
        win = resolved.win;
        if (!win) {
          return {
            ok: false,
            error: a.window_id
              ? `no such window: ${a.window_id}`
              : "no active window for navigation action; pass url to open a page first",
          };
        }
      } else {
        // 纯 url 导航：若当前对话尚无窗口且未显式指定 window_id，直接建目标页窗口，
        // 避免先在服务端制造一个幽灵 flops://newtab 再立刻消费掉。
        const resolved = ctx.targetWin
          ? { win: ctx.targetWin }
          : await resolveWindow(gkey, a.window_id, {
              origin: ctx.origin,
              createIfMissing: !!a.window_id,
            });
        if (resolved.error) return { ok: false, error: resolved.error };
        win = resolved.win;
        if (!win) {
          if (a.window_id) return { ok: false, error: `no such window: ${a.window_id}` };
          win = normalizeUrl(rawUrl) === homePageUrl() ? await createDefaultSession(gkey)
            : createWindow({ ownerConvId: gkey, url: rawUrl, passive: false, localOnly: a.localOnly === true && ctx.origin === "user" });
          attachWindowToConv(gkey, win.id, { active: true, origin: ctx.origin });
          broadcastConvState(gkey);
          createdDirect = true;
        }
      }
      if (!createdDirect && isDefaultPageWindow(win) && !win.sharedTabId && rawUrl && !action && normalizeUrl(rawUrl) !== homePageUrl()) {
        win = openFromNewtab(win, rawUrl, ctx.origin, gkey);
      }
      if (isAgent) win.lastAgentAt = nowMs();
      const wc = win.view.webContents;
      // **不能绕过 bootstrap 直接动这个 wc**（见 bootstrapWindow）：窗口可能是上面 resolveWindow /
      // ensureActiveWindow 刚按记录恢复出来的，about:blank → CDP 注册 → 目标 URL 那条链还在跑。
      // 带 url 的导航交给 requestNavigation（bootstrap 代发，注册在先）；其余情况（new_tab / 直接建窗已把 url
      // 交给 createWindow；back/forward/reload/stop）等它跑完再做 —— 对着 about:blank 做这些没有
      // 意义，而且同样会打断注册。等完再 waitForIdle 才等的是目标页，而不是 about:blank 的空档。
      if (rawUrl && !action && !createdDirect) {
        // An agent's direct navigate is an explicit command, unlike page-driven
        // redirects. Publish the explicit requested URL immediately before
        // issuing loadURL (matching openFromNewtab): Electron's wc.loadURL does
        // not emit will-navigate, and waiting until did-navigate can miss the
        // 2.5s gesture budget on slower sites and leave shared_tab.canonical_url
        // stuck at flops://newtab.
        if (isAgent && win.sharedTabId) {
          win._sharedGestureBudget = true;
          win._sharedGestureAt = nowMs();
          const targetDest = normalizeUrl(rawUrl);
          if (targetDest !== homePageUrl()) {
            promoteSharedDefaultWindow(win);
            broadcastWindowConvs(win.id);
            void publishSharedCanonicalFromGesture(win, targetDest);
          }
        }
        await requestNavigation(win, rawUrl);
      } else if (!win._bootstrapDone && win._bootstrap) {
        await win._bootstrap;
        // bootstrap 刚把目标页**发出去**（还没加载完）：back/forward/reload 要作用在目标页上，
        // 此刻动手只会把进行中的那次导航截断（reload 会取消它、停在 about:blank）。stop 除外。
        if (action && action !== "stop") await waitForIdle(win, a.timeout_ms);
      }
      if (action === "back") {
        if (win.sharedTabId) { win._sharedGestureBudget = true; win._sharedGestureAt = nowMs(); }
        if (wc.navigationHistory && wc.navigationHistory.canGoBack()) {
          grantIconProductNavigation(win, { source: 'back' });
          wc.navigationHistory.goBack();
        } else if (wc.canGoBack && wc.canGoBack()) {
          grantIconProductNavigation(win, { source: 'back' });
          wc.goBack();
        }
      } else if (action === "forward") {
        if (win.sharedTabId) { win._sharedGestureBudget = true; win._sharedGestureAt = nowMs(); }
        if (wc.navigationHistory && wc.navigationHistory.canGoForward()) {
          grantIconProductNavigation(win, { source: 'forward' });
          wc.navigationHistory.goForward();
        } else if (wc.canGoForward && wc.canGoForward()) {
          grantIconProductNavigation(win, { source: 'forward' });
          wc.goForward();
        }
      } else if (action === "reload") {
        // ignore_cache：强制刷新（绕过 HTTP 缓存，等于 ⇧⌘R）。走 navigate 的既有参数通道，跨机中继
        // 白名单按命令名放行、args 原样透传，不必另加命令。
        grantIconProductNavigation(win, { source: a.ignore_cache ? 'reload-hard' : 'reload' });
        const retry = win.navigation.retry(!!a.ignore_cache);
        if (!retry.ok) {
          win._iconProductNavGrant = null;
          return retry;
        }
      } else if (action === "stop") {
        clearIconNavGrants(win);
        win._pendingNavScopeEpoch = 0;
        win._pendingNavSeq = 0;
        win.navigation.stop();
      }
      const waited = a.wait !== false;
      const complete = waited ? await waitForIdle(win, a.timeout_ms) : false;
      const result = win.navigation.outcome(waited, complete);
      return { ok: result.outcome !== 'failed' && result.outcome !== 'timeout', accepted: true,
        ...(result.outcome === 'failed' ? { error: 'navigation_failed' } : result.outcome === 'timeout' ? { error: 'navigation_wait_timeout' } : {}),
        id: win.id, url: publicPageUrl(result.navigation.requestedUrl || wc.getURL()), title: wc.getTitle(), ...result };
    }
    case "read": {
      // window_id 缺省＝**agent 自己的工作窗口**（人调用时是视图窗口）；传了就按它定位，
      // 必要时把睡着的窗口唤回来。
      // **只读命令**：不碰输入护盾（不在 MUTATING_COMMANDS 里）、不改 controlHolder、
      // 自身也不动任何指针 —— 所以在非活动窗口上读取不打扰用户正在看的那一个。
      // （跟随开着时，视图会由 execCommand 末尾统一切到这次读的那个窗口 —— 那正是"让我看到
      //   agent 在看什么"的意思；跟随关掉则一动不动。判定收在那一处，这里不重复。）
      const resolved = await resolveWindow(gkey, a.window_id, { origin: ctx.origin });
      if (resolved.error) return { ok: false, error: resolved.error };
      const win = resolved.win;
      if (navigationFailure(win.navigation?.snapshot())) return { ok: false, error: 'navigation_failed', navigation: win.navigation.snapshot() };
      if (isAgent) win.lastAgentAt = nowMs();
      // 采样即令旧 ref 过期：SNAPSHOT_JS 会重建 isolated-world 元素映射。
      // 即便这次快照超时没取回来，DOM 也可能已被重编号，旧 ref 必须失效（宁可让 agent 重读，
      // 也不能放任旧 ref 静默指向别的元素）。
      const gen = bumpSnapshotGen(win);
      // 有上限：渲染器卡死时无界版会一路拖到 bridge 的 30s 超时，agent 只拿到一句含糊的
      // timed out，既不知道发生了什么、也不知道能做什么。超时改成**结构化**的答复。
      const snap = await jsInWinBounded(win, SNAPSHOT_JS(a.max_chars || 6000, a.max_elements || 120), 15000);
      if (!snap) {
        // 走统一判定：**先看是不是被挂起的对话框冻住的**——那是最常见的原因，而且一句
        // handle_dialog 就能解开，不该笼统报成"渲染进程没响应"让 agent 去关标签页。
        return rendererStuckResult(win, { id: win.id, window_id: globalWindowId(win.id) });
      }
      encodeSnapshotRefs(gen, snap); // elements[].ref → "g<gen>:<n>"
      return { ok: true, id: win.id, window_id: globalWindowId(win.id), ...snap };
    }
    case "console": {
      // Host-side event buffer only: no executeJavaScript/CDP command is used.
      // resolveWindow enforces the same owner/shared-with conversation boundary as read.
      const resolved = await resolveWindow(gkey, a.window_id, { origin: ctx.origin });
      if (resolved.error) return { ok: false, error: resolved.error };
      const win = resolved.win;
      if (isAgent) win.lastAgentAt = nowMs();
      return {
        id: win.id,
        window_id: globalWindowId(win.id),
        url: publicPageUrl(win.view.webContents.getURL()),
        ...operateConsoleLog(win, a),
      };
    }
    // ── 网页 showDocument 请求的两条查看端命令（人的手势，本机 / 远端都经中继到达）──────────
    // 在**本机**解析一条路径：realpath + stat + 与给定根列表（同为本机路径）做 realpath 后的包含判定。
    // 纯文件系统操作，不依赖任何窗口——目标执行端可以根本没开过 cobrowser。
    case "showdoc.resolve": {
      return resolveShowDocumentPath(a.path, a.roots);
    }
    // 裁决：{ id | window_id, requestId, success, reason, expose, kind }。
    // expose = 该站点已获永久授权 → 否定原因如实回给页面；否则一律抹成 declined（见 onShowDocumentRequest）。
    case "showdoc.answer": {
      const rid = String(a.requestId || "").trim();
      let win = null;
      if (a.id != null || a.window_id != null) {
        const r = await resolveWindow(gkey, a.window_id != null ? a.window_id : a.id, { origin: "user" });
        win = r && r.win ? r.win : null;
      }
      if (!win) for (const w of windows.values()) if (w.pendingShowDocument && w.pendingShowDocument.requestId === rid) win = w;
      if (!win || !win.pendingShowDocument) return { ok: false, error: "no pending showDocument" };
      if (rid && win.pendingShowDocument.requestId !== rid) return { ok: false, error: "requestId mismatch" };
      const entry = dialogWaiters.get(win.pendingShowDocument.requestId);
      if (!entry) {
        win.pendingShowDocument = null;
        return { ok: false, error: "request already settled" };
      }
      entry.finish(a.success === true, { reason: a.reason, expose: a.expose === true, kind: a.kind });
      return { ok: true, id: win.id };
    }
    case "dialog.handle": {
      // 应答页面弹出的 alert/confirm。人在面板上点、agent 调工具，走的都是这一条 ——
      // 但各应答**各自那个窗口**上的弹窗：agent 触发的 confirm 挂在它的工作标签上，
      // 而面板上那个确认条画的是用户视图标签的 pendingDialog。跟随关掉时两者可以不是同一个。
      const win = isAgent
        ? await ensureAgentWindow(gkey, { createIfMissing: false })
        : await ensureActiveWindow(gkey, { createIfMissing: false });
      if (!win) return { ok: false, error: "no active window" };
      if (isAgent) win.lastAgentAt = nowMs();
      const res = await handleDialog(win, { accept: a.accept !== false, promptText: a.promptText, requestId: a.requestId });
      if (!res.ok) return res;
      // 应答后页面 JS 才恢复执行，给它一拍再回快照，否则 agent 看到的还是「按下确定之前」的页面。
      await new Promise((r) => setTimeout(r, 250));
      return { ok: true, id: win.id, ...convWindowsPayload(conv) };
    }
    case "query": {
      // window_id 缺省＝**agent 自己的工作窗口**（人调用时是视图窗口）；传了就按它定位，
      // 必要时把睡着的窗口唤回来。
      // **只读命令**：不碰输入护盾（不在 MUTATING_COMMANDS 里）、不改 controlHolder、
      // 自身也不动任何指针 —— 所以在非活动窗口上读取不打扰用户正在看的那一个。
      // （跟随开着时，视图会由 execCommand 末尾统一切到这次读的那个窗口 —— 那正是"让我看到
      //   agent 在看什么"的意思；跟随关掉则一动不动。判定收在那一处，这里不重复。）
      const resolved = await resolveWindow(gkey, a.window_id, { origin: ctx.origin });
      if (resolved.error) return { ok: false, error: resolved.error };
      const win = resolved.win;
      if (navigationFailure(win.navigation?.snapshot())) return { ok: false, error: 'navigation_failed', navigation: win.navigation.snapshot() };
      if (isAgent) win.lastAgentAt = nowMs();
      // 采样即令旧 ref 过期（同 read：QUERY_JS 也重建 isolated-world 元素映射）。
      const within = assertRefFresh(win, a.within); // 必须先按旧代数校验，再重建映射。
      const gen = bumpSnapshotGen(win);
      const res = await jsInWinBounded(
        win,
        QUERY_JS({ selector: a.selector, text: a.text, limit: Math.min(Number(a.limit) || 50, 200), visible_only: a.visible_only, within }),
        12000,
      );
      if (!res) {
        // 走统一判定：**先看是不是被挂起的对话框冻住的**——那是最常见的原因，而且一句
        // handle_dialog 就能解开，不该笼统报成"渲染进程没响应"让 agent 去关标签页。
        return rendererStuckResult(win, { id: win.id, window_id: globalWindowId(win.id) });
      }
      if (res && res.error) return { ok: false, error: res.error };
      encodeSnapshotRefs(gen, res); // elements[].ref → "g<gen>:<n>"
      return { ok: true, id: win.id, window_id: globalWindowId(win.id), ...res };
    }
    case "click": {
      // 用 execCommand 预解析的目标窗口（ctx.targetWin）—— 护盾就是罩在它身上的，
      // 这里必须是**同一个对象**，各解析一次就可能错位。
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      // ref 代数校验：过期（页面已被 read/query/hover 重新采样）→ 硬报错，不盲点。
      const refN = assertRefFresh(win, a.ref);
      await ensureDebuggerReady(win); // 见函数注释：抢在第一次点击之前把 Page 事件通道打开
      if (isAgent) {
        win.lastAgentAt = nowMs();
        await highlightRef(win, refN);
      }
      const res = await withDialogPolicy(win, a.on_dialog, async () => {
        const r = await clickRef(win, refN);
        if (a.wait !== false) await waitForIdle(win, a.timeout_ms || 3000);
        return r;
      });
      // Allow the native callback to publish pending state or the explicit agent answer.
      await settleDialog(win);
      return withDialogState(win, res, takeOverriddenDialog(win));
    }
    case "hover": {
      // 不 waitForIdle：hover 通常不触发导航/网络，等 idle 只会白白多花几百毫秒；
      // 真正需要的那一帧已经在 hoverRef 里等过了。
      // 补上寻址：hover 和 click 是同一类「对某个元素施加动作」，而 hover-reveal 是既定范式
      // （先 hover 再 read）。只有 click 能寻址而 hover 不能的话，agent 在非活动窗口上就走不完
      // hover → read → click 这条链。
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      // 悬停目标的 ref 要按**悬停前**的当前代数校验（下面的快照才 bump 出新代数）。
      const refN = assertRefFresh(win, a.ref);
      if (isAgent) {
        win.lastAgentAt = nowMs();
        await highlightRef(win, refN);
      }
      const res = await withDialogPolicy(win, a.on_dialog, () => hoverRef(win, refN));
      // **hover 同样要过一遍对话框关**（此前只有 click / type / press_key 做了，是个漏网）。
      // 站点的 hover 处理器一样可能弹 confirm/alert —— 对话框等待主进程应答，会把
      // 渲染器的 JS 主线程整个冻住：画面照常（菜单瞬间就弹出来了），但**此后任何
      // executeJavaScript 都排不进去**，于是下面这份快照连同后续每一次 read/query 全部超时，
      // 直到有人刷新页面。settleDialog 给它一拍时间显形，withDialogState 把 pendingDialog
      // 挂进返回值——agent 因此能直接看到"有个对话框在等你"，一句 handle_dialog 就解开了。
      await settleDialog(win);
      // 快照**必须有上限**：鼠标事件在 hoverRef 里早就派发出去了（hover 已经生效），
      // 若在这一步无界地等 SNAPSHOT，页面正忙（菜单展开动画、大 DOM、乃至渲染器卡死）时
      // 就会一路拖到 bridge 的 30s 超时，agent 得到的是一句含糊的 timed out ——
      // 而它眼里"hover 明明成功了"。宁可少给一份快照，也不能把已经成功的操作报成失败。
      // **顺带回一份刷新后的快照**。hover 的全部意义就是让原本不存在的元素冒出来，
      // 只回「悬停成功」等于把最关键的产物扣下了 —— agent 还得再调一次 read，而这中间
      // 鼠标可能已经不在那儿了（下一条命令的 mouseMoved 会把 hover 状态带走），
      // 新按钮转瞬即逝。趁鼠标还停在原处把清单取回来，ref 也才对得上。
      // 采样即令旧 ref 过期（同 read/query）：先 bump 再跑重编号快照。
      const gen = bumpSnapshotGen(win);
      const snap = await jsInWinBounded(win, SNAPSHOT_JS(a.max_chars || 6000, a.max_elements || 120), 8000);
      if (!snap) {
        // 快照没取回来时，**先问清楚是不是被对话框冻住的**（rendererStuckResult 会看 pendingDialog）：
        // 那是最常见、也是唯一"一句话就能解开"的原因。hover 本身是成功的，所以 ok 保持 true，
        // 只标注快照缺席 —— 不能把已经生效的操作报成失败。
        const stuck = rendererStuckResult(win, {});
        return withDialogState(
          win,
          {
            ...res,
            id: win.id,
            window_id: globalWindowId(win.id),
            snapshot_timed_out: true,
            note:
              "hover 已经派发成功（页面通常已经响应了），但随后的页面快照 8 秒内没取回来。" +
              stuck.error,
          },
          takeOverriddenDialog(win),
        );
      }
      encodeSnapshotRefs(gen, snap); // elements[].ref → "g<gen>:<n>"
      return withDialogState(win, { ...res, id: win.id, ...snap }, takeOverriddenDialog(win));
    }
    case "type": {
      // 用 execCommand 预解析的目标窗口（ctx.targetWin）—— 护盾就是罩在它身上的，
      // 这里必须是**同一个对象**，各解析一次就可能错位。
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      // ref 代数校验（type 的 ref 可选：省略时往当前聚焦元素输入，refN=null 保持该行为）。
      const refN = assertRefFresh(win, a.ref);
      await ensureDebuggerReady(win);
      if (isAgent) {
        win.lastAgentAt = nowMs();
        await highlightRef(win, refN);
      }
      const typed = await withDialogPolicy(win, a.on_dialog, async () => {
        if (refN != null) {
          await shieldPassThrough(win);
          const before = await rectForRef(win, refN);
          if (!before || !before.visible || !before.hit) {
            return { ok: false, error: '输入目标不可见或被覆盖，未派发输入', ref: refN };
          }
          const moved = await smoothMouseMove(win, { x: before.x, y: before.y });
          if (!moved.ok) return { ok: false, error: `${moved.error}，未派发输入`, ref: refN };
          const verified = await rectForRef(win, refN, { scroll: false });
          if (!verified || !verified.visible || !verified.hit) {
            return { ok: false, error: '鼠标移动后输入目标位置变化或被覆盖，未派发输入', ref: refN };
          }
          if (Math.abs(verified.x - before.x) > .5 || Math.abs(verified.y - before.y) > .5) {
            const relocated = await smoothMouseMove(win, { x: verified.x, y: verified.y });
            if (!relocated.ok) return { ok: false, error: '输入目标移动后无法重新定位，未派发输入', ref: refN };
            const stable = await rectForRef(win, refN, { scroll: false });
            if (!stable || !stable.visible || !stable.hit) {
              return { ok: false, error: '输入目标坐标未稳定，未派发输入', ref: refN };
            }
          }
        }
        return typeInto(win, refN, a.text, a.clear, !!a.submit, a.action);
      });
      // submit=true 会触发表单提交，同样可能弹 confirm（「确认提交？」）。
      await settleDialog(win);
      return withDialogState(win, typed, takeOverriddenDialog(win));
    }
    case "press_key": {
      // 用 execCommand 预解析的目标窗口（ctx.targetWin）—— 护盾就是罩在它身上的，
      // 这里必须是**同一个对象**，各解析一次就可能错位。
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      await ensureDebuggerReady(win);
      if (isAgent) win.lastAgentAt = nowMs();
      if (ensureDebugger(win)) {
        const key = String(a.key || "Enter");
        const map = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39 };
        const vk = map[key] || 0;
        await withDialogPolicy(win, a.on_dialog, async () => {
          for (const type of ["rawKeyDown", "keyUp"]) {
            try {
              await cdpBounded(win, "Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
            } catch (_e) {}
          }
        });
        // Enter 提交表单同样可能弹 confirm。
        await settleDialog(win);
        return withDialogState(win, { ok: true, key }, takeOverriddenDialog(win));
      }
      return { ok: false, error: "debugger unavailable for key events" };
    }
    case "scroll": {
      // 用 execCommand 预解析的目标窗口（ctx.targetWin）—— 护盾就是罩在它身上的，
      // 这里必须是**同一个对象**，各解析一次就可能错位。
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      if (isAgent) win.lastAgentAt = nowMs();
      if (a.mode === 'coordinates') {
        const result = await withDialogPolicy(win, a.on_dialog, () => wheelAtPoint(win, a));
        await settleDialog(win);
        return withDialogState(win, result, takeOverriddenDialog(win));
      }
      return scrollWin(win, String(a.direction || "down"), a.amount);
    }
    case "drag": {
      const win = ctx.targetWin || (await resolveWindow(gkey, a.window_id, { origin: ctx.origin })).win;
      if (!win) return { ok: false, error: `no such window: ${a.window_id}` };
      if (isAgent) win.lastAgentAt = nowMs();
      const result = await withDialogPolicy(win, a.on_dialog, () => dragViewportPath(win, a));
      await settleDialog(win);
      return withDialogState(win, result, takeOverriddenDialog(win));
    }
    case "screenshot": {
      // window_id 缺省＝**agent 自己的工作窗口**（人调用时是视图窗口）；传了就按它定位，
      // 必要时把睡着的窗口唤回来。
      // **只读命令**：不碰输入护盾（不在 MUTATING_COMMANDS 里）、不改 controlHolder、
      // 自身也不动任何指针 —— 所以在非活动窗口上读取不打扰用户正在看的那一个。
      // （跟随开着时，视图会由 execCommand 末尾统一切到这次读的那个窗口 —— 那正是"让我看到
      //   agent 在看什么"的意思；跟随关掉则一动不动。判定收在那一处，这里不重复。）
      const resolved = await resolveWindow(gkey, a.window_id, { origin: ctx.origin });
      if (resolved.error) return { ok: false, error: resolved.error };
      const win = resolved.win;
      if (navigationFailure(win.navigation?.snapshot())) return { ok: false, error: 'navigation_failed', navigation: win.navigation.snapshot() };
      if (isAgent) win.lastAgentAt = nowMs();
      const base64 = await capturePng(win);
      if (!base64) return { ok: false, error: 'page_unavailable', navigation: win.navigation?.snapshot() };
      return {
        ok: true,
        id: win.id,
        window_id: globalWindowId(win.id),
        base64,
        mime: "image/png",
        url: win.view.webContents.getURL(),
      };
    }
    // 等待画面变化。阻塞式直接在这里 await 到条件满足/超时；后台式立刻返回 wait_id，
    // 循环继续跑，结束时经 reportWaitEvent 回报（→ core → WS → isMeta）。
    case "wait.change": {
      const resolved = await resolveWindow(gkey, a.window_id, { origin: ctx.origin });
      if (resolved.error) return { ok: false, error: resolved.error };
      const win = resolved.win;
      if (navigationFailure(win.navigation?.snapshot())) return { ok: false, error: 'navigation_failed', navigation: win.navigation.snapshot() };
      if (isAgent) win.lastAgentAt = nowMs();
      const u = a.until && typeof a.until === "object" ? a.until : {};
      // 缺省条件：url + 文本。两者都便宜，且覆盖"跳转"与"弹层消失/内容刷新"两大类。
      const until = {
        url_changed: u.url_changed !== false,
        text_changed: u.text_changed !== false,
        selector_appears: String(u.selector_appears || "").trim(),
        selector_gone: String(u.selector_gone || "").trim(),
      };
      const timeoutMs = Math.max(1000, Math.min(1800, Number(a.timeout_seconds) || 90)) * 1000;
      const pollMs = Math.max(250, Math.min(10000, Number(a.poll_interval_ms) || 1000));
      const meta = { window_id: globalWindowId(win.id), until, timeout_seconds: Math.round(timeoutMs / 1000) };

      if (!a.background) {
        const r = await runWaitLoop(win, until, timeoutMs, pollMs, null);
        return { ok: true, ...meta, ...r };
      }
      const waitId = `bwt-${crypto.randomBytes(8).toString("hex")}`;
      // 记住等的是哪个窗口：那个窗口被销毁时要连带取消（见 cancelWaitsForWindow）。
      activeWaits.set(waitId, { cancelled: false, closed: false, windowId: win.id });
      void (async () => {
        let r;
        try {
          r = await runWaitLoop(win, until, timeoutMs, pollMs, waitId);
        } catch (e) {
          r = { changed: false, error: String((e && e.message) || e) };
        } finally {
          activeWaits.delete(waitId);
        }
        // 取消是 agent 自己发的 wait.cancel，它已经知道了，不必再推一条 isMeta 打扰对话。
        // 但 closed（窗口被关掉/被对账回收）**必须回报**：那不是 agent 发起的，静默丢弃就是
        // 让它一直等一个永远不会来的事件。
        if (r && r.cancelled && !r.closed) return;
        reportWaitEvent({ waitId, conversationId: gkey, ...meta, ...r });
      })();
      return { ok: true, background: true, wait_id: waitId, ...meta };
    }
    case "wait.cancel": {
      const wid = String(a.wait_id || "").trim();
      const rec = wid ? activeWaits.get(wid) : null;
      if (rec) rec.cancelled = true;
      return { ok: true, cancelled: !!rec, wait_id: wid };
    }
    case "wait": {
      // agent 等的是**它自己**那个页面加载完，不是用户正在看的那一个。
      const win = isAgent ? agentWindowOf(gkey) : activeWindowOf(gkey);
      if (a.until === "idle" && win) await waitForIdle(win, a.timeout_ms);
      else await waitMs(a.ms || 500);
      return { ok: true };
    }
    case "get_state": {
      // 视图态：面板拿它画地址栏/前进后退/标签选中，所以取**用户看到的**那一个（不是 agent 的）。
      const win = activeWindowOf(gkey);
      if (!win) {
        return {
          ok: true,
          tab: null,
          controlHolder: conv.controlHolder,
          followAgent: !!conv.followAgent,
          ...convWindowsPayload(conv),
        };
      }
      const wc = win.view.webContents;
      return {
        ok: true,
        controlHolder: conv.controlHolder,
        followAgent: !!conv.followAgent,
        tab: {
          id: win.id,
          navigation: win.navigation?.snapshot() || null,
          url: windowSummary(win, conv).url,
          title: wc.getTitle(),
          loading: wc.isLoading(),
          canGoBack: wc.navigationHistory ? wc.navigationHistory.canGoBack() : wc.canGoBack(),
          canGoForward: wc.navigationHistory ? wc.navigationHistory.canGoForward() : wc.canGoForward(),
        },
        ...convWindowsPayload(conv),
      };
    }

    // ── 跨机中继：帧抓取 + 远端输入（远端 UI 经 server 中继消费 executor 上的浏览器）──
    // frame.grab：抓当前活动窗口一帧 JPEG（CDP，隐藏窗口也能离屏取帧），带 css 视口尺寸供远端映射坐标。
    case "frame.grab": {
      // 被动看画面**不能凭空造窗口**。远端该对话可能一个活窗口都没有（进程重启后服务端记录还在，
      // 但 WebContentsView 早没了）。旧实现走 ensureActiveWindow，无窗口时当场新建一个 about:blank
      // 再截图 —— 于是用户「切到远端设备看看」变成「在远端凭空开了个空白页」。无窗口就如实回报。
      pruneDeadWindows();
      let win = activeWindowOf(gkey);
      if (!win && conv.windowIds.length) win = getWindow(conv.windowIds[0]);
      if (navigationOverlay(win?.navigation?.snapshot())) return { ok: true, pageUnavailable: true, base64: '',
        id: win.id, navigation: win.navigation.snapshot(), ...convWindowsPayload(conv) };
      if (!win || isDefaultPageWindow(win)) {
        return {
          ok: true,
          empty: true,
          id: null,
          base64: "",
          mime: "image/jpeg",
          cssW: 0,
          cssH: 0,
          url: "",
          title: "",
          controlHolder: conv.controlHolder,
          followAgent: !!conv.followAgent,
          ...convWindowsPayload(conv),
        };
      }
      const navigationSequence = win.navigation?.snapshot().sequence;
      let size = { w: 0, h: 0 };
      try {
        size = await jsInWin(win, "({ w: window.innerWidth, h: window.innerHeight })");
      } catch (_e) {}
      let base64 = "";
      if (ensureDebugger(win)) {
        try {
          const q = Math.max(20, Math.min(90, Number(a.quality) || 55));
          const res = await cdp(win, "Page.captureScreenshot", { format: "jpeg", quality: q, captureBeyondViewport: false });
          base64 = res && res.data ? res.data : "";
        } catch (_e) {}
      }
      if (!base64) {
        try {
          const img = await win.view.webContents.capturePage();
          base64 = img.toJPEG(60).toString("base64");
        } catch (_e) {}
      }
      const wc = win.view.webContents;
      if (navigationOverlay(win.navigation?.snapshot()) || navigationSequence !== win.navigation?.snapshot().sequence)
        return { ok: true, pageUnavailable: true, base64: '', id: win.id, ...convWindowsPayload(conv) };
      return {
        ok: true,
        id: win.id,
        base64,
        mime: "image/jpeg",
        cssW: size.w || 0,
        cssH: size.h || 0,
        url: wc.getURL(),
        title: wc.getTitle(),
        controlHolder: conv.controlHolder,
        followAgent: !!conv.followAgent,
        ...convWindowsPayload(conv),
      };
    }
    // frame.start / frame.next / frame.stop：推流式看画面（替代 frame.grab 轮询）。
    //
    //   start → 对该对话**当前活动窗口**开 screencast（顺带把不在屏的 view 寄养到投屏宿主）
    //   next  → 长轮询取最新一帧；没有新帧（页面没动）就等到 timeout_ms 再空手而归
    //   stop  → 停流、放人
    //
    // 为什么 next 是长轮询而不是服务端推：帧要穿「执行端主进程 → core → server → 查看端」四跳，
    // 每一跳都得新开推送通路；而 screencast 已经把**抓帧+编码**这个真正的大头（隐藏窗口 1075ms/帧）
    // 消掉了，剩下的只是一次往返。长轮询复用现成的中继通路（鉴权/白名单/超时语义全不动），
    // 查看端并发 2 条即可连续出帧。真正的 WS 推送是下一步（见 docs 第十九节"后续"）。
    case "frame.start":
    case "frame.next":
    case "frame.stop": {
      pruneDeadWindows();
      let win = activeWindowOf(gkey);
      if (!win && conv.windowIds.length) win = getWindow(conv.windowIds[0]);
      if (command === "frame.stop") {
        // 停流要停**该对话的所有**窗口：标签切过好几次的话，流可能挂在别的窗口上。
        for (const wid of conv.windowIds) {
          const w = getWindow(wid);
          if (w && w._frameStream) {
            const st = w._frameStream;
            if (a.viewer_id) {
              const client = st.clients.get(a.viewer_id);
              if (client) videoCodec.close(client.streamId);
              st.clients.delete(a.viewer_id);
            } else st.legacyPollAt = 0;
            if (!st.clients.size && nowMs() - st.legacyPollAt > FRAME_STREAM_IDLE_MS) stopFrameStream(w);
          }
        }
        return { ok: true, stopped: true };
      }
      if (!win || isDefaultPageWindow(win)) {
        return {
          ok: true,
          empty: true,
          id: null,
          base64: "",
          mime: "image/jpeg",
          cssW: 0,
          cssH: 0,
          url: "",
          title: "",
          controlHolder: conv.controlHolder,
          followAgent: !!conv.followAgent,
          ...convWindowsPayload(conv),
        };
      }
      if (navigationOverlay(win.navigation?.snapshot())) {
        // No compositor dependency. Keep long-poll pacing even on an error page.
        await waitMs(command === 'frame.next' ? 400 : 0);
        return { ok: true, streaming: true, pageUnavailable: true, base64: '', id: win.id,
          navigation: win.navigation.snapshot(), ...convWindowsPayload(conv) };
      }
      // 切标签 / 跟随 agent 换窗口：流要跟着当前活动窗口走，旧窗口上的流就地停掉。
      for (const wid of conv.windowIds) {
        const w = getWindow(wid);
        if (w && w !== win && w._frameStream) stopFrameStream(w);
      }
      const client = await frameClient(win, a);
      const ok = await startFrameStream(win, a);
      if (!ok) {
        await waitMs(command === 'frame.next' ? 400 : 0);
        return { ok: true, streaming: true, pageUnavailable: true, captureError: "screencast unavailable", base64: '',
          id: win.id, ...convWindowsPayload(conv) };
      }
      const wc = win.view.webContents;
      const base = () => ({
        ok: true,
        id: win.id,
        mime: client?.codec === "vp9" ? "video/vp9" : "image/jpeg",
        url: wc.getURL(),
        title: wc.getTitle(),
        controlHolder: conv.controlHolder,
        followAgent: !!conv.followAgent,
        ...convWindowsPayload(conv),
      });
      // 当前档位随每个回包带出去：查看端据此显示"正在降质"，探针据此量自适应是否生效。
      const ladder = () => {
        const st = win._frameStream;
        if (!st) return {};
        const cap = effectiveCapture(st);
        return { codec: client?.codec || "jpeg", capQuality: cap.quality, capMaxWidth: cap.maxWidth, capStep: client?.codec === "vp9" ? client.step : st.step,
          bitrate: client?.codec === "vp9" ? VP9_BITRATES[client.step] : null, fallbackReason: client?.fallbackReason || null };
      };
      if (command === "frame.start") return { ...base(), streaming: true, ...ladder() };
      const navigationSequence = win.navigation?.snapshot().sequence;
      const f = client?.codec === "vp9" ? await takeVideoFrame(win, client, a)
        : await takeFrame(win, a.timeout_ms == null ? 400 : a.timeout_ms, a.transport_ms);
      if (navigationOverlay(win.navigation?.snapshot()) || navigationSequence !== win.navigation?.snapshot().sequence)
        return { ...base(), pageUnavailable: true, base64: '' };
      if (!f) return { ...base(), streaming: true, unchanged: true, base64: "", cssW: 0, cssH: 0, ...ladder() };
      // cssW/cssH：screencast 的 metadata 给的就是 CSS 像素视口，不必再 executeJavaScript 问一次
      // （老路径每帧都要问一次，虽只 ~1ms，但那是一次额外的渲染器往返）。
      return { ...base(), streaming: true, ...ladder(), ...f, sessionId: undefined, at: undefined };
    }
    // 远端输入：坐标为窗口 CSS 像素（远端已按 css 视口尺寸映射）。origin=user → turn-taking 视作用户。
    case "input.click": {
      const win = activeWindowOf(gkey);
      if (!win || isDefaultPageWindow(win)) return { ok: false, error: "default page has no remote input" };
      if (a.windowId && normalizeObjectId(a.windowId) !== win.id) return { ok: false, error: "input window changed" };
      if (!await prepareRemoteDialogInput(win)) return { ok: false, error: "dialog interception unavailable; input not dispatched" };
      const x = Number(a.x) || 0;
      const y = Number(a.y) || 0;
      const button = a.button === "right" ? "right" : a.button === "middle" ? "middle" : "left";
      const clickCount = Number(a.clickCount) || 1;
      try {
        await cdp(win, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await cdp(win, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount });
        await cdp(win, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    case "input.move": {
      const win = activeWindowOf(gkey);
      if (!win || isDefaultPageWindow(win)) return { ok: false, error: "default page has no remote input" };
      if (a.windowId && normalizeObjectId(a.windowId) !== win.id) return { ok: false, error: "input window changed" };
      if (!await prepareRemoteDialogInput(win)) return { ok: false, error: "dialog interception unavailable; input not dispatched" };
      try {
        await cdp(win, "Input.dispatchMouseEvent", { type: "mouseMoved", x: Number(a.x) || 0, y: Number(a.y) || 0 });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    case "input.scroll": {
      const win = activeWindowOf(gkey);
      if (!win || isDefaultPageWindow(win)) return { ok: false, error: "default page has no remote input" };
      if (a.windowId && normalizeObjectId(a.windowId) !== win.id) return { ok: false, error: "input window changed" };
      if (!await prepareRemoteDialogInput(win)) return { ok: false, error: "dialog interception unavailable; input not dispatched" };
      try {
        await cdp(win, "Input.dispatchMouseEvent", wheelEventParams({
          x: Number(a.x) || 0,
          y: Number(a.y) || 0,
          deltaX: Number(a.dx) || 0,
          deltaY: Number(a.dy) || 0,
          modifiers: Number(a.modifiers) || 0,
        }));
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    case "input.key": {
      const win = activeWindowOf(gkey);
      if (!win || isDefaultPageWindow(win)) return { ok: false, error: "default page has no remote input" };
      if (a.windowId && normalizeObjectId(a.windowId) !== win.id) return { ok: false, error: "input window changed" };
      if (!await prepareRemoteDialogInput(win)) return { ok: false, error: "dialog interception unavailable; input not dispatched" };
      try {
        const type = ["keyDown", "keyUp", "rawKeyDown", "char"].includes(a.type) ? a.type : "keyDown";
        const params = { type, key: a.key, code: a.code, windowsVirtualKeyCode: Number(a.keyCode) || 0, modifiers: Number(a.modifiers) || 0 };
        if (a.text != null) params.text = String(a.text);
        await cdp(win, "Input.dispatchKeyEvent", params);
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }
    case "input.type": {
      const win = activeWindowOf(gkey);
      if (!win || isDefaultPageWindow(win)) return { ok: false, error: "default page has no remote input" };
      if (a.windowId && normalizeObjectId(a.windowId) !== win.id) return { ok: false, error: "input window changed" };
      if (!await prepareRemoteDialogInput(win)) return { ok: false, error: "dialog interception unavailable; input not dispatched" };
      try {
        await cdp(win, "Input.insertText", { text: String(a.text || "") });
        return { ok: true };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    // 客观归属：注入本机 executor id
    case "env.identify": {
      const hadCreds = syncEnabled();
      if (a.executorId != null && String(a.executorId).trim()) {
        selfExecutorId = String(a.executorId).trim();
        for (const [, w] of windows) if (!w.executorId && w.special !== "newtab") w.executorId = selfExecutorId;
        // A restore may arrive before identity/its persisted ledger. Retire those actual views too,
        // rather than merely omitting them from the next tabs payload.
        for (const [wid] of [...windows]) {
          if (consumedNewtabs(selfExecutorId).has(globalWindowId(wid))) destroyWindow(wid, { forget: false });
        }
      }
      // 服务端同步凭据随身份一起注入（主进程自身没有用户 token）。渲染层在登录/换 token 时重注入。
      const tokenCleared = a.accessToken != null && !String(a.accessToken || '').trim();
      const nextWaitUserId = tokenCleared ? '' : (a.userId == null ? waitUserId : String(a.userId || '').trim());
      if (nextWaitUserId !== waitUserId || (a.serverBaseUrl != null && String(a.serverBaseUrl || '').trim() !== serverSync.baseUrl) ||
          (a.accessToken != null && (!nextWaitUserId || !String(a.accessToken).trim()) && String(a.accessToken || '').trim() !== serverSync.token)) {
        waitSession += 1;
        for (const [id] of windows) externalWaits.abort(id);
      }
      waitUserId = nextWaitUserId;
      if (a.serverBaseUrl != null) serverSync.baseUrl = String(a.serverBaseUrl || "").trim();
      if (a.accessToken != null) serverSync.token = String(a.accessToken || "").trim();
      const iconScope = setIconAccountScope({
        serverBaseUrl: serverSync.baseUrl,
        userId: waitUserId,
        accessToken: serverSync.token,
        authenticated: !tokenCleared,
      });
      if (iconScope.changed) {
        const incomingAccountKey =
          !tokenCleared && serverSync.baseUrl && waitUserId
            ? `${String(serverSync.baseUrl || "").trim().replace(/\/+$/, "").toLowerCase()}::${String(waitUserId).trim()}`
            : "";
        // W2: Flush & freeze outgoing account's aux workspace snapshot BEFORE revoking
        // `_iconScopeRevoked` on live windows, so account switch/logout never wipes old scope!
        try {
          auxHostBridge?.onBeforeAccountScopeChanged?.({
            authenticated: !tokenCleared,
            reason: tokenCleared ? "logout" : "account-switch",
            incomingAccountKey,
          });
        } catch (_e) {}
        // Revoke icon eligibility on currently loaded documents AND clear any
        // in-flight navigation scope so neither an un-navigated old WebContents
        // nor a slow navigation started under the old account can acquire the
        // new account's epoch. A fresh top-level navigation started AND committed
        // under the new account will re-authorize cleanly in did-navigate.
        restoreInfo.clear();
        for (const [, w] of windows) {
          w._iconScopeRevoked = true;
          w._ownerIconScopeEpoch = 0;
          w._iconScopeEpoch = 0;
          w._pendingNavScopeEpoch = 0;
          w._pendingNavSeq = 0;
          clearIconNavGrants(w);
          w._pendingRedirectFromUrl = '';
          w._redirectAlias = null;
          w._faviconHasSchemeMedia = false;
          w._faviconEventUrls = [];
          w.iconCandidates = [];
          w.iconThemeCandidates = [];
          w.iconScheme = '';
          w.faviconUrls = [];
          w._faviconRequest = (w._faviconRequest || 0) + 1;
          w._iconDocGen = (w._iconDocGen || 0) + 1;
          w._sharedTitleVersion = (w._sharedTitleVersion || 0) + 1;
          w._sharedTitleDirty = false;
          w._sharedTitleNoMatch = null;
        }
        broadcastIconVariants('scope', { epoch: iconScope.epoch });
        try {
          auxHostBridge?.onAccountScopeChanged?.({
            authenticated: !tokenCleared,
            reason: tokenCleared ? "logout" : "account-switch",
            incomingAccountKey,
          });
        } catch (_e) {}
      }
      void cobrowserProxy.setAuth({
        userId: a.userId != null ? String(a.userId || "").trim() : "",
        serverBaseUrl: serverSync.baseUrl,
        accessToken: serverSync.token,
        deviceId: selfExecutorId || "",
      });
      lastPasskeyAuth = {
        userId: waitUserId || "",
        serverBaseUrl: serverSync.baseUrl || "",
        accessToken: serverSync.token || "",
        deviceId: selfExecutorId || "",
      };
      passkeyManager?.setAuth(lastPasskeyAuth);
      // 首次拿到完整凭据 → 把已存在的窗口补报一次（凭据到位前创建的窗口没能上报）。
      // 注意这里**只能补报，不能反向对账**（"我这儿只有这些，其余请删掉"）：新进程的 windows
      // 才刚开始填，那么做会把上一次会话留下的记录全删光，而那正是「重启可恢复」要读的东西。
      // 补报还有一层作用：这些窗口从此有了 _syncedAt，才够格参与 reconcileEntities 的回收判定。
      if (!hadCreds && syncEnabled()) {
        for (const [wid, w] of windows) if (syncableWindow(w)) syncDirty.add(wid);
        scheduleSync();
      }
      for (const cid of convs.keys()) broadcastConvState(cid);
      if (syncEnabled() && waitUserId) {
        try {
          auxHostBridge?.onIdentityReady?.({
            serverBaseUrl: serverSync.baseUrl,
            userId: waitUserId,
            deviceId: selfExecutorId,
            accessToken: serverSync.token,
          });
        } catch (_e) {}
      }
      return { ok: true, executorId: selfExecutorId, sync: syncEnabled() };
    }

    // 显式释放整个对话的浏览器资源。**破坏性**，只应由「用户明确要求释放」触发；
    // UI 的挂载/卸载不得调用它（那条路径已改为 conversation.detachUI）。
    case "group.destroy": {
      const ok = destroyConversationResources(gkey);
      return { ok };
    }
    // 对话被永久删除：释放该对话的窗口资源。
    //
    // **刻意不再清持久化存储**。分区改成全机共享之后，cookie/localStorage 不再属于某个对话，
    // 而是这台机器的浏览器状态；删掉一个对话就把整台机器的登录态清空，是彻头彻尾的越权。
    // 命令名保留（渲染层/协议兼容），语义收敛为「释放资源」，与 group.destroy 一致。
    // 真要清空浏览器数据，应该是设置里一个显式的「清除浏览数据」入口，不该由删对话顺手触发。
    case "conversation.clearStorage": {
      destroyConversationResources(gkey);
      return { ok: true };
    }
    default:
      throw new Error(`unknown browser command: ${command}`);
  }
}

/**
 * 命令入口。ctx = { origin: 'user'|'agent', conversationId }。
 *  - agent 变更类命令：置 controlHolder='agent' + 广播 activity(start) + 可见列套输入护盾；
 *    结束后卸护盾 + controlHolder='idle' + 广播 activity(end)。
 *
 *  **这里没有「用户接管 / 暂停 agent」那一档**，是刻意去掉的：一个常驻的大按钮把"人和 agent
 *  抢同一个浏览器"当成了主要矛盾，而实际的痛点是**视图被 agent 拽着到处跳**。所以现在这一层
 *  不再拒绝 agent 的命令，只决定「用户的视口要不要跟着 agent 走」——
 *  见下面 finally 里「视图跟随」那一段，那是 conv.followAgent 唯一的执行点。
 */
async function execCommand(command, args, ctx) {
  const end = ctx?.origin === 'agent' ? browserData.beginAgent() : () => {};
  try { return await historyContext.run({ origin: ctx?.origin === 'agent' ? 'agent' : 'user', mutating: MUTATING_COMMANDS.has(command) }, () => execCommandWithoutMaintenance(command, args, ctx)); }
  finally { end(); }
}

async function execCommandWithoutMaintenance(command, args, ctx) {
  const a = args && typeof args === "object" ? args : {};
  const c = ctx && typeof ctx === "object" ? ctx : {};
  const origin = c.origin === "agent" ? "agent" : "user";
  const gkey = groupKeyOf(c.conversationId);
  const cx = { origin, conversationId: gkey };

  const isControlOrMeta =
    command === "tab.reorder" ||
    command === "view.closeTransition" ||
    command === "view.setBounds" ||
    command === "view.setVisible" ||
    command === "view.setPanePresence" ||
    command === "view.setZoom" ||
    command === "view.getZoom" ||
    command === "chrome.toggle" ||
    command === "view.viewportStill" ||
    command === "control.setFollow" ||
    command === "control.get" ||
    command === "agent.visual.clear" ||
    command === "agent.visual.begin" ||
    command === "group.destroy" ||
    command === "conversation.clearStorage" ||
    command === "conversation.attachUI" ||
    command === "conversation.detachUI" ||
    command === "conversation.activate" ||
    command === "conversation.reapIfOrphan" ||
    command === "windows.forConversation" ||
    command === "conversations.forWindow" ||
    command === "window.share" ||
    command === "window.unshare" ||
    command === "window.reap" ||
    command === "sharedtab.open" ||
    command === "sharedtab.default" ||
    command === "sharedtab.reap" ||
    command === "sharedtab.reap_many" ||
    command === "sharedtab.adopt" ||
    command === "sharedtab.manage" ||
    command === "management.openAck" ||
    command === "env.identify";

  if (origin !== "agent" || isControlOrMeta) {
    if (origin !== "agent" && (command === "conversation.activate" || command === "navigate")) {
      // Manual tab.activate clears old page visuals asynchronously inside its
      // handler with per-window generation guards so a busy old renderer cannot
      // stall tab switching by 3s and delayed cleanup cannot touch a new run.
      await clearAgentControlVisuals(gkey, '', true);
    }
    return runCommand(command, a, gkey, cx);
  }

  // 以下为 agent 操作命令。
  const conv = getConv(gkey);
  const mutating = MUTATING_COMMANDS.has(command);
  const label = COMMAND_LABELS[command] || command;
  // **agent 视角的"当前窗口"**（不是用户视图那一个）：默认操作对象 + active_window_changed 的比较基准。
  const activeBefore = agentWindowOf(gkey);
  const activeBeforeId = activeBefore ? activeBefore.id : null;
  // 用户此刻在看哪一个 —— 护盾判据与 off_screen 回报都按它算（见下）。
  const viewBeforeId = conv.activeWindowId || null;
  // 操作前快照本对话窗口列，用于事后检测「这次操作新建了 passive 窗口」（target=_blank / window.open）。
  const windowIdsBefore = Array.isArray(conv.windowIds) ? conv.windowIds.slice() : [];
  const isVisibleGroup = conv.visible && hasArea(conv.bounds);

  // **目标窗口必须在上护盾之前解析出来**：护盾要罩的就是这条命令真正要操作的那一个。
  // 护盾原本一律罩 activeBefore，而 case 里操作的可能是 window_id 指定的另一个窗口 ——
  // 那就成了「给 A 上护盾、去 B 点击」：护盾形同虚设，解除时还解错窗口。
  // 解析出来经 cx 下传，保证护盾与 case 拿到的是**同一个对象**，而不是各解析一次。
  let targetWin = activeBefore;
  const explicitVisualTarget = a.window_id || ((command === 'screenshot' || command === 'tab.activate') ? a.id : null);
  if (AGENT_VISUAL_COMMANDS.has(command) && explicitVisualTarget) {
    const r = await resolveWindow(gkey, explicitVisualTarget, { origin });
    // 提前失败：窗口不存在 / 越界时不该先把 controlHolder 翻成 agent、广播一轮再报错。
    if (r.error) return { ok: false, error: r.error };
    targetWin = r.win;
  }
  cx.targetWin = targetWin;
  if (targetWin) {
    targetWin._memoryAgentOperations = Number(targetWin._memoryAgentOperations || 0) + 1;
    // An Agent command can mutate framework memory through script or input in
    // ways that are not observable as a form edit. Keep the resulting document.
    targetWin._memoryUserInteraction = true;
    noteMemoryUse(targetWin);
  }

  // One conversation may address several tabs, but only the currently touched
  // tab may carry its control indicator. The marker stays after this command;
  // the run lifecycle (or the next non-browser tool) clears it explicitly.
  const explicitRunId = String(a.agent_run_id || a.run_id || '');
  if (AGENT_VISUAL_COMMANDS.has(command) && explicitRunId) {
    activateVisualRun(conv, explicitRunId);
  }
  const hasPageVisualTarget = AGENT_VISUAL_COMMANDS.has(command) && !!targetWin;
  const resolvedVisualRunId = String(
    explicitRunId
    || conv._agentVisualRunId
    || (!targetWin?._agentControlVisual?.convKey || targetWin._agentControlVisual.convKey === gkey
        ? targetWin?._agentControlVisual?.runId
        : '')
    || ''
  );
  if (hasPageVisualTarget) {
    const visualPoint = targetWin?._agentControlVisual?.point || null;
    await clearAgentControlVisuals(gkey, '', false, { excludeWin: targetWin, preserveRunState: true });
    if (targetWin) await setAgentControlVisual(targetWin, true, visualPoint, resolvedVisualRunId, gkey);
  }

  // 「agent 正在动手」的时间窗（含 1.5s 余温），供 setWindowOpenHandler 给站点自发的弹窗归因。
  // 放在这里而不是只包住 mutating：window.open 也可能由一次 navigate/get_state 后的异步脚本发起。
  conv._agentCmdInFlight = (conv._agentCmdInFlight || 0) + 1;
  applyBounds();

  if (mutating) {
    conv.controlHolder = "agent";
    broadcastConvState(gkey);
  }
  const activityId = crypto.randomBytes(8).toString('hex');
  broadcastActivity(gkey, {
    id: activityId,
    command,
    label,
    ref: a.ref ?? null,
    // 用**目标**窗口而不是活动窗口：agent 操作非活动标签时，面板至少知道它在动哪一个。
    tabId: targetWin ? targetWin.id : null,
    phase: "start",
    runId: resolvedVisualRunId,
  });

  // 护盾的意义是**挡住人的手** —— 不让用户在 agent 操作期间点到页面。而 presentingConvForWindow
  // 要求 `conv.activeWindowId === wid`，所以**只有「活动 + 可见」的那个窗口在屏幕上**，非活动
  // 窗口停在 HIDDEN_ORIGIN、人物理上碰不到。于是判据收紧成一句：**目标就是屏上那个才要护盾**。
  // 这比「罩住活动窗口」既更正确（不可能罩错），也更省（不给离屏窗口做无谓的注入）。
  //
  // 判据从前写成 `targetWin === activeBefore`，那是在「视图 = agent 的活动窗口」还是同一个字段
  // 时的等价写法。两个指针拆开之后必须**按视图指针判**（下面这一句就是上面那段注释的字面意思）：
  // 否则跟随关掉时 activeBefore 是 agent 的后台标签，会给一个离屏窗口做无谓注入，
  // 而用户屏幕上那个真该罩的反倒漏掉。
  let shieldWin = null;
  if (mutating && isVisibleGroup && targetWin && targetWin.id === viewBeforeId) {
    shieldWin = targetWin;
    await setInputShield(shieldWin, true);
  }

  let result;
  let errored = null;
  try {
    result = await runCommand(command, a, gkey, cx);
  } catch (e) {
    errored = e;
  } finally {
    if (shieldWin) {
      // **有对话框挂着时不要等卸护盾**。卸护盾走 executeJavaScript，而渲染器此刻被 confirm 冻着，
      // 即便有 3s 上限也是白白多等 3 秒 —— 而这条命令要做的事（派发点击、拿到 pendingDialog）
      // 早就完成了，agent 该立刻拿到结果去应答对话框。fire-and-forget 是安全的：那句移除
      // 会排在渲染器队列里，对话框一被应答就自动执行，护盾不会残留。
      const blockedByDialog = !!shieldWin.pendingDialog;
      const teardown = async () => {
        await setInputShield(shieldWin, false);
        const nowActive = activeWindowOf(gkey);
        if (nowActive && nowActive !== shieldWin) await setInputShield(nowActive, false);
      };
      if (blockedByDialog) void teardown();
      else await teardown();
    }
    conv._agentCmdInFlight = Math.max(0, (conv._agentCmdInFlight || 0) - 1);
    if (targetWin) {
      targetWin._memoryAgentOperations = Math.max(0, Number(targetWin._memoryAgentOperations || 0) - 1);
      noteMemoryUse(targetWin);
    }
    if (!conv._agentCmdInFlight) for (const wid of conv.windowIds) {
      const w = getWindow(wid);
      if (w) restoreDialogs(w);
    }
    applyBounds();
    conv._agentCmdEndedAt = nowMs();
    // **离屏如实告知**：判据是「操作期间那个窗口在不在用户屏幕上」，所以比的是**视图指针**
    // （viewBeforeId），不是 agent 自己的工作指针 —— 跟随关掉时 agent 的工作标签本身就在离屏。
    // agent 需要知道「这次操作用户没看见」，好决定要不要主动回报结果。
    if (result && typeof result === "object" && a.window_id && targetWin && targetWin.id !== viewBeforeId) {
      result.off_screen = true;
    }
    if (mutating) {
      conv.controlHolder = "idle";
      broadcastConvState(gkey);
    }
    // 这次操作新出现的窗口（几乎总是被动新标签 target=_blank / window.open）。
    const afterIds = Array.isArray(conv.windowIds) ? conv.windowIds : [];
    const newIds = afterIds.filter((wid) => !windowIdsBefore.includes(wid));
    // A real user gesture can race an agent command. Only popups attributed to
    // that agent command may be reported or become follow-mode's destination.
    const agentNewIds = newIds.filter((wid) => {
      const win = getWindow(wid);
      return win?._popupOrigin === 'agent' && !win?._backgroundPopup;
    });
    // agent 视角的"操作后当前窗口"：setWindowOpenHandler 把新弹窗设成了 agent 指针，所以这里能看见。
    const activeAfter = agentWindowOf(gkey);
    // **活动窗口变化信号**：agent 的 click / type(submit) / press(Enter) / navigate 可能触发
    // target=_blank / window.open —— setWindowOpenHandler 同步新建 passive 窗口并把它设为 agent 的
    // 当前窗口。此前这件事只广播给面板 UI，agent 的工具结果里毫无痕迹：它只能一直读旧 window_id、
    // 看到页面没变、误判「操作没生效」（淘宝搜索即此坑）。这里把「当前窗口变没变、变成了谁、它的
    // url/title」直接塞进返回值，**只在发生变化时**详细回报。
    //
    // 注意这个信号一直是**按 agent 视角**算的（"你接下来该读哪个窗口"），与用户视图跟不跟随无关：
    // 跟随关掉时用户屏幕上什么都没变，但 agent 的工作窗口确实换了，它必须知道。
    if (result && typeof result === "object") {
      const activeAfterId = activeAfter ? activeAfter.id : null;
      if (activeAfterId && activeAfterId !== activeBeforeId) {
        result.active_window_changed = true;
        result.active_window_id = globalWindowId(activeAfterId);
        let au = "";
        let at = "";
        try {
          const wc2 = activeAfter.view.webContents;
          au = wc2.getURL() || "";
          at = wc2.getTitle() || "";
        } catch (_e) {}
        result.active_url = au || activeAfter.url || "";
        result.active_title = at || activeAfter.title || "";
      }
      if (agentNewIds.length) result.new_window_ids = agentNewIds.map((wid) => globalWindowId(wid));
    }

    // ── 视图跟随：**整个开关唯一的执行点** ────────────────────────────────────
    //
    // 收在这一处（而不是散在每个 attachWindowToConv / tab.activate 里）是刻意的：只读命令
    // （read/query/screenshot）根本不碰任何指针，散着判就必然漏掉它们那一半，而"agent 读哪页
    // 我就看哪页"恰恰是这个开关最常用的场景。
    //
    // 「这一步真正动过的窗口」的取值优先级：
    //   ① 本次新出现的窗口 —— 弹窗/新标签就是 agent 接下来要看的那个（click 的返回值里还是旧窗口）
    //   ② result.id —— read/query/screenshot/navigate/tab.new/hover/dialog.handle 都回它
    //   ③ 显式寻址时的目标窗口 —— click/type/press_key/scroll 的返回值**不带 id**（clickRef 只回
    //      {ok,ref,via}），带 window_id 在别的标签上点一下就得靠这一条才跟得过去
    //   ④ agent 指针 —— tab.activate 这类只挪指针、不回 id 的命令走这条
    //   ⑤ 预解析的目标窗口 —— 兜底（不带 window_id 时它就是 agent 指针本身）
    if (conv.followAgent) {
      const touched =
        (agentNewIds.length ? agentNewIds[agentNewIds.length - 1] : null) ||
        (result && typeof result === "object" && result.id) ||
        (a.window_id && targetWin ? targetWin.id : null) ||
        conv.agentWindowId ||
        (targetWin ? targetWin.id : null);
      if (touched && !conv._closingIds?.has(touched) && conv.windowIds.includes(touched)) {
        const viewChanged = conv.activeWindowId !== touched;
        conv.activeWindowId = touched;
        conv._presentationSource = "follow";
        conv._presentationSeq = (conv._presentationSeq || 0) + 1;
        if (viewChanged) applyBounds();
        broadcastConvState(gkey);
      }
    }
    if (AGENT_VISUAL_COMMANDS.has(command) && !errored && result && result.ok !== false) {
      const postWin =
        (result.id ? getWindow(normalizeObjectId(result.id)) : null) ||
        (command === 'tab.activate' || command === 'tab.new' ? agentWindowOf(gkey) : null);
      const runRetiredDuringCmd = !!(resolvedVisualRunId && conv._agentVisualRetiredRuns?.has(resolvedVisualRunId));
      if (postWin && postWin !== targetWin && !runRetiredDuringCmd) {
        const visualPoint = postWin._agentControlVisual?.point || null;
        await clearAgentControlVisuals(gkey, '', false, { excludeWin: postWin, preserveRunState: true });
        await setAgentControlVisual(postWin, true, visualPoint, resolvedVisualRunId, gkey);
      }
    }
    broadcastActivity(gkey, {
      id: activityId,
      command,
      label,
      ref: a.ref ?? null,
      // 目标窗口优先：navigate(new_tab) 这类会换 agent 当前窗口的仍回落 activeAfter。
      tabId: targetWin ? targetWin.id : activeAfter ? activeAfter.id : activeBefore ? activeBefore.id : null,
      phase: "end",
      ok: !errored && !!(result && result.ok !== false),
      runId: resolvedVisualRunId,
    });
  }
  if (errored) throw errored;
  // consumedNewtabIds is a device-local UI reconciliation ledger, not browser
  // tool output.  It can contain the whole history of neutral-page replicas and
  // therefore must not be copied into every Agent result.  Native user IPC and
  // browser:state broadcasts still receive it from convWindowsPayload above.
  return agentBrowserResult(result);
}

// ── 反向通道：回环 HTTP 服务（python_core → 主进程）────────────────────────────
function startBridgeServer() {
  if (bridgeInfo) return Promise.resolve(bridgeInfo);
  const token = crypto.randomBytes(24).toString("hex");
  startMaintenanceTimer();

  bridgeServer = http.createServer((req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    };
    if (req.method === "GET" && req.url === "/health") {
      return send(200, { ok: true });
    }
    if (req.method !== "POST" || req.url !== "/exec") {
      return send(404, { ok: false, error: "not found" });
    }
    if ((req.headers["x-flops-browser-token"] || "") !== token) {
      return send(403, { ok: false, error: "forbidden" });
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 8 * 1024 * 1024) req.destroy();
    });
    req.on("end", async () => {
      let payload;
      try {
        payload = JSON.parse(raw || "{}");
      } catch (_e) {
        return send(400, { ok: false, error: "invalid json" });
      }
      try {
        // 反向通道默认 agent；跨机中继的远端用户输入由 core 标 origin=user，turn-taking 视作用户。
        const result = await execCommand(String(payload.command || ""), payload.args || {}, {
          origin: payload.origin === "user" ? "user" : "agent",
          conversationId: payload.conversation_id,
        });
        send(200, { ok: true, result });
      } catch (e) {
        send(200, { ok: false, error: String((e && e.message) || e) });
      }
    });
  });

  return new Promise((resolve) => {
    let settled = false;
    const finish = (info) => {
      if (settled) return;
      settled = true;
      resolve(info);
    };
    bridgeServer.on("error", (e) => {
      console.error(`[browser-bridge] server error: ${e && e.message}`);
      finish(null);
    });
    bridgeServer.listen(0, "127.0.0.1", () => {
      const addr = bridgeServer.address();
      const url = `http://127.0.0.1:${addr.port}`;
      bridgeInfo = { url, token };
      process.env.FLOPS_BROWSER_BRIDGE_URL = url;
      process.env.FLOPS_BROWSER_BRIDGE_TOKEN = token;
      console.log(`[browser-bridge] listening on ${url}`);
      finish(bridgeInfo);
    });
  });
}

function stopBridgeServer() {
  try {
    if (bridgeServer) bridgeServer.close();
  } catch (_e) {}
  bridgeServer = null;
  stopMaintenanceTimer();
}

function destroyAll() {
  passwordTabSurface.gkey = null;
  passwordTabSurface.active = false;
  passwordTabSurface.visible = false;
  passwordTabSurface.bounds = null;
  passwordTabSurface.corners = null;
  passwordTabSurface.targetWindowId = null;
  passwordManager?.dispose(); passwordManager = null;
  passkeyManager?.dispose(); passkeyManager = null;
  lastWebAuthnWaiting = null;
  destroyCornerMasks();
  destroyChromeView();
  destroyDeviceBarView();
  destroyDeviceShellView();
  destroyScreenOverlays();
  for (const wid of Array.from(windows.keys())) destroyWindow(wid);
  convs.clear();
  uiPresentationState.clear();
  presentationSignatures.clear();
  stopBridgeServer();
  void viewLog.stop('browser-destroy');
}

// ── 渲染层 IPC ───────────────────────────────────────────────────────────────
function registerIpcHandlers(ipcMain) {
  ipcMain.handle('core:settings:getCobrowserMemorySaver', () => {
    return memorySaverPublicState();
  });
  ipcMain.handle('core:settings:setCobrowserMemorySaver', (_event, payload) => {
    const current = settings.readWindowCloseSetting();
    const mode = payload?.mode == null
      ? current.cobrowserMemorySaverMode
      : settings.normalizeCobrowserMemorySaverMode(payload.mode);
    const explicit = current.cobrowserMemorySaverExplicit === true || payload?.modeExplicit === true;
    const trustedOrigins = payload?.trustedOrigins == null
      ? [...currentMemorySaverTrustedOrigins()]
      : settings.normalizeMemorySaverTrustedOrigins(payload.trustedOrigins);
    settings.writeWindowCloseSetting({
      cobrowserMemorySaverMode: mode,
      cobrowserMemorySaverExplicit: explicit,
      cobrowserMemorySaverTrustedOrigins: trustedOrigins,
    });
    if (mode !== 'off') void memorySaverSweep();
    return memorySaverPublicState();
  });
  ipcMain.on('browser:presentation-diagnostics-available', event => {
    event.returnValue = viewLog.enabled();
  });
  ipcMain.on('browser:presentation-ui-state', (event, payload) => {
    if (!viewLog.enabled() || event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return;
    const clean = value => typeof value === 'string' && value.length <= 256 ? value : null;
    const conversationId = clean(payload?.conversationId);
    if (!conversationId) return;
    const gkey = groupKeyOf(conversationId);
    const state = {
      activeWindowId: clean(payload?.activeWindowId),
      sharedId: clean(payload?.sharedId),
    };
    const previous = uiPresentationState.get(gkey);
    if (previous?.activeWindowId === state.activeWindowId && previous?.sharedId === state.sharedId) return;
    uiPresentationState.set(gkey, state);
    recordPresentation(gkey, 'ui-state');
  });
  embeddedPrivateBrowser = require('./cobrowserPrivateEmbedded').createEmbeddedPrivateBrowser({
    electron: require('electron'), getHost: getMainWindow,
    applyProxy: (ses, tempRules) => cobrowserProxy.applyToTemporarySession(ses, tempRules),
    registerProxy: (ses, opts) => cobrowserProxy.registerTemporarySession(ses, opts),
    updateProxyRules: (ses, rules, opts) => cobrowserProxy.updateTemporarySessionRules(ses, rules, opts),
    retireProxy: ses => cobrowserProxy.retireTemporarySession(ses),
    openProxySettings: cid => emitOpenManagementTab({ conversationId: groupKeyOf(cid), kind: 'settings', subpage: 'proxy', origin: '', targetWindowId: null }),
    getProxyContext: ses => cobrowserProxy.temporaryProxyContext(ses),
    presentationChanged: () => { if (embeddedPrivateBrowser?.blocksOrdinary()) hideChromeView('private-presentation'); applyBounds(); },
  });
  // User-only entry: no browser:command / HTTP bridge / relay route. Private views
  // never enter windows/convs, so all agent consumers see the ordinary registry only.
  ipcMain.handle('cobrowserChrome:private', async event => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
    const fromAux = Boolean(chromeView.hostAuxId);
    const targetGkey = chromeView.gkey;
    try {
      await embeddedPrivateBrowser.openFor(targetGkey);
      hideChromeView('private');
      if (fromAux) {
        const mw = getMainWindow();
        if (mw && !mw.isDestroyed()) {
          try { if (mw.isMinimized()) mw.restore(); mw.show(); mw.focus(); } catch (_e) {}
        }
      }
      return { ok: true };
    }
    catch { return { ok: false, error: '无法打开临时浏览会话' }; }
  });
  ipcMain.handle('cobrowserChrome:openPortForward', event => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
    const fromAux = Boolean(chromeView.hostAuxId);
    getMainWindow()?.webContents.send('core:ports:open');
    hideChromeView('port-forward');
    const mw = getMainWindow();
    if (fromAux && mw && !mw.isDestroyed()) {
      try { if (mw.isMinimized()) mw.restore(); mw.show(); mw.focus(); } catch (_e) {}
    }
    return { ok: true };
  });
  ipcMain.handle('browser:iconAsset', (event, payload) => {
    const isMainOrChrome = [getMainWindow()?.webContents, chromeView.view?.webContents].includes(event.sender);
    const callerAuxId = !isMainOrChrome ? (auxHostBridge?.getAuxIdForWebContents?.(event.sender) || "") : "";
    if (event.senderFrame !== event.sender.mainFrame || (!isMainOrChrome && !callerAuxId)) return null;
    if (callerAuxId && payload && typeof payload === 'object' && payload.windowId) {
      const reqWid = normalizeObjectId(payload.windowId);
      // R2: check hosting aux window (covers both active AND inactive tabs in callerAuxId),
      // while strictly blocking cross-aux or main-hosted favicon queries.
      const hostAuxId = reqWid ? (auxHostBridge?.getHostAuxId?.(reqWid) || "") : "";
      if (!hostAuxId || hostAuxId !== callerAuxId) return null;
    }
    if (payload && typeof payload === 'object' && payload.windowId && payload.docSeq != null && !payload.cacheOnly && payload.action !== 'commit') {
      const targetId = normalizeObjectId(payload.windowId);
      const expectedDocSeq = Number(payload.docSeq);
      const requestedPageId = pageIdentity(payload.pageUrl);
      const requestedUrl = String(payload.url || '');
      const validateDoc = (expectedEpoch) => {
        const w = getWindow(targetId);
        if (!w || w.view?.webContents?.isDestroyed?.()) return false;
        if (w._iconScopeRevoked || w._ownerIconScopeEpoch !== expectedEpoch || w._iconScopeEpoch !== expectedEpoch) return false;
        if ((w._iconDocGen || 0) !== expectedDocSeq) return false;
        if (requestedPageId) {
          const livePageId = pageIdentity(w.view.webContents.getURL() || w._faviconPageUrl || w.url);
          if (!livePageId || livePageId.pageHash !== requestedPageId.pageHash) return false;
        }
        if (requestedUrl) {
          const allowed = new Set([...(w.faviconUrls || []), ...(w.iconCandidates || [])]);
          if (!allowed.has(requestedUrl)) return false;
        }
        return true;
      };
      const liveWin = getWindow(targetId);
      const hintThemeScoped = Boolean(liveWin?._faviconHasSchemeMedia);
      // Only while this exact committed redirect landing document is still active
      // (invalidated on any subsequent navigation or pushState route change), alias
      // the decoded icon under the redirect origin URL so restart cacheOnly lookups hit.
      const aliasPageUrls = [];
      const activeRedirect = liveWin ? getActiveRedirectAlias(liveWin, payload.pageUrl) : null;
      if (activeRedirect) {
        aliasPageUrls.push(activeRedirect.fromUrl);
        const sharedCanonical = publicPageUrl(liveWin.sharedCanonicalUrl || '');
        if (sharedCanonical && exactNavUrl(sharedCanonical) === exactNavUrl(activeRedirect.fromUrl)) {
          aliasPageUrls.push(sharedCanonical);
        }
      }
      return iconAsset({ ...payload, themeScoped: hintThemeScoped, aliasPageUrls, validateDoc });
    }
    return iconAsset(payload);
  });
  // Local trusted shell only: never expose credentials via browser:command or relay.
  ipcMain.handle("browser:passwords:open", (event, payload) => {
    if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
    const win = payload?.windowId ? getWindow(normalizeObjectId(payload.windowId)) : presentedWindow();
    ensurePasswordManager().open(win?.view.webContents || null);
    return { ok: true };
  });
  // Read-only non-sensitive WebAuthn waiting banner state (approval is NEVER exposed via renderer/AI/relay).
  ipcMain.handle("browser:webauthn:waiting", (event) => {
    if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, waiting: null };
    return { ok: true, waiting: lastWebAuthnWaiting };
  });
  ipcMain.handle("browser:insertReference", (event, raw) => {
    const win = [...windows.values()].find(w => w.view.webContents === event.sender);
    const frame = event.senderFrame;
    if (!win || !frame || frame !== event.sender.mainFrame) return { success: false, reason: "forbidden" };
    let origin;
    try { origin = new URL(frame.url).origin; } catch (_) { return { success: false, reason: "forbidden" }; }
    if (!/^https?:\/\//.test(origin)) return { success: false, reason: "forbidden" };
    return externalRequests.request(raw, { windowId: win.id, documentId: win._navSeq,
      documentUrl: frame.url, origin, conversationId: activePresentedConvKeyForWindow(win.id) });
  });
  function waitIpcDocument(event) {
    const win = [...windows.values()].find(w => w.view.webContents === event.sender);
    return waitDocument(win, event.senderFrame);
  }
  ipcMain.handle("browser:waitForTask", (event, raw) => {
    const context = waitIpcDocument(event);
    if (!context) return { success: false, reason: "forbidden" };
    const conversationId = activePresentedConvKeyForWindow(context.windowId);
    return externalWaits.request(raw, { ...context,
      conversationId: conversationId && conversationId !== GLOBAL_GROUP ? conversationId : null });
  });
  ipcMain.handle("browser:siteWaitControl", async (event, waitId) => {
    if (waitId !== undefined && (typeof waitId !== "string" || !/^xw_[a-f0-9]{32}$/.test(waitId))) {
      return { success: false, reason: "invalid_params" };
    }
    const context = waitIpcDocument(event);
    if (!context || (!isAuxHosted(context.windowId) && embeddedPrivateBrowser?.blocksOrdinary())) return { success: false, reason: "forbidden" };
    const conversationId = activePresentedConvKeyForWindow(context.windowId);
    if (!conversationId || conversationId === GLOBAL_GROUP) return { success: false, reason: "no_conversation" };
    try {
      const reply = await postWait("/site-control", {
        conversation_id: conversationId, origin: context.origin, ...(waitId === undefined ? {} : { wait_id: waitId }),
      });
      if (!isWaitDocumentCurrent(context) || activePresentedConvKeyForWindow(context.windowId) !== conversationId) {
        return { success: false, reason: "cancelled" };
      }
      if (!reply.ok || !Array.isArray(reply.body?.waits)) return { success: false, reason: "unavailable" };
      return { success: true, waits: reply.body.waits };
    } catch (_) {
      return { success: false, reason: "unavailable" };
    }
  });
  ipcMain.handle("browser:heartbeatTask", (event, raw) => externalWaits.report("heartbeat", raw, waitIpcDocument(event)));
  ipcMain.handle("browser:finishTask", (event, raw) => externalWaits.report("complete", raw, waitIpcDocument(event)));
  // Trusted desktop renderer (mainWindow for main-hosted tabs; auxWindow STRICTLY for tabs presented in THAT aux window).
  function authorizeExternalWebApiCaller(event, listFn, payload) {
    if (!event?.sender || event.senderFrame !== event.sender.mainFrame) return { allowed: false };
    const isMain = event.sender === getMainWindow()?.webContents;
    if (isMain) {
      if (payload?.action === "list") {
        return { allowed: true, filterList: (items) => items.filter((r) => !isAuxHosted(r.windowId)) };
      }
      const target = listFn().find((r) => r.id === payload?.id);
      if (target && isAuxHosted(target.windowId)) return { allowed: false };
      return { allowed: true };
    }
    if (auxHostBridge?.isTrustedHostWebContents?.(event.sender)) {
      const callerAuxId = auxHostBridge.getAuxIdForWebContents?.(event.sender) || "";
      if (!callerAuxId) return { allowed: false };
      const hostedHere = (wid) => {
        const pres = getAuxPresentation(wid);
        return Boolean(pres && pres.presented && pres.auxWindowId === callerAuxId);
      };
      if (payload?.action === "list") {
        return { allowed: true, filterList: (items) => items.filter((r) => hostedHere(r.windowId)) };
      }
      const target = listFn().find((r) => r.id === payload?.id);
      if (!target || !hostedHere(target.windowId)) return { allowed: false };
      return { allowed: true };
    }
    return { allowed: false };
  }
  ipcMain.handle("browser:externalWaitAction", (event, payload) => {
    const auth = authorizeExternalWebApiCaller(event, () => externalWaits.list(), payload);
    if (!auth.allowed) return { success: false, reason: "forbidden" };
    try {
      if (payload?.action === "list") {
        const all = externalWaits.list();
        return auth.filterList ? auth.filterList(all) : all;
      }
      return externalWaits.action(payload);
    } catch (_) { return { success: false, reason: "unavailable" }; }
  });
  // Never expose host decisions through browser:command / executor relay / webpage preload.
  ipcMain.handle("browser:externalReferenceAction", (event, payload) => {
    const auth = authorizeExternalWebApiCaller(event, () => externalRequests.list(), payload);
    if (!auth.allowed) return { success: false, reason: "forbidden" };
    try {
      if (payload?.action === "list") {
        const all = externalRequests.list();
        return auth.filterList ? auth.filterList(all) : all;
      }
      return externalRequests.action(payload);
    } catch (_) { return { success: false, reason: "unavailable" }; }
  });
  ipcMain.handle("browser:command", async (event, payload) => {
    const p = payload && typeof payload === "object" ? payload : {};
    const cmd = String(p.command || "");
    const args = p.args || {};
    ensureMainWindowLifecycleHooks();
    if (isStaleMainPresentationIpc(event, cmd, args)) {
      return { ok: true, result: { ok: true, visible: false, stale: true } };
    }
    try {
      const result = await execCommand(cmd, args, {
        origin: "user",
        conversationId: p.conversationId,
      });
      return { ok: true, result };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });

  // chrome view（浏览器自有 UI）→ 主进程。放在 browserView 自己这里（chromeView 状态就在本文件），
  // 不必跨到 ipcHandlers.js 再导出内部控制函数。setMode：菜单→设置把 view 放大到整块视口；
  // dismiss：菜单点外 / 设置点关 → 收起 view。
  ipcMain.handle("cobrowserChrome:setMode", (_e, payload) => {
    try {
      chromeSetMode(payload && payload.mode, payload && payload.page);
    } catch (_err) {}
    return { ok: true };
  });
  cobrowserProxy.registerIpcHandlers(ipcMain);
  ipcMain.handle("cobrowserChrome:ready", (event) => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
    chromeView.ready = true;
    if (chromeView.visible) {
      sendChromePresent();
      applyChromeOnly();
    }
    return { ok: true };
  });
  ipcMain.handle('cobrowserChrome:openTab', async (event, payload) => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'forbidden' };
    const rawKind = String(payload?.kind || '').trim().toLowerCase();
    const kind = LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? 'settings' : rawKind;
    if (kind !== 'passwords' && kind !== 'settings') return { ok: false, error: 'unsupported' };
    const subpage = kind === 'settings'
      ? (LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? rawKind : String(payload?.subpage || '').trim().toLowerCase())
      : '';
    if (kind === 'settings' && !INTERNAL_SETTINGS_SUBPAGES.has(subpage)) return { ok: false, error: 'unsupported' };
    const gkey = chromeView.gkey || GLOBAL_GROUP;
    const fromAux = Boolean(chromeView.hostAuxId);
    const activeWin = chromeTargetWindow();
    const origin = kind === 'settings' && subpage === 'data' ? (dataOrigin(payload?.origin || '') || '') : '';
    const targetWindowId = kind === 'passwords' ? (activeWin?.id || null) : null;
    if (!fromAux) {
      hideChromeView('open-management-tab');
      const ok = emitOpenManagementTab({ conversationId: gkey, kind, subpage, origin, targetWindowId });
      return { ok };
    }
    const res = await emitOpenManagementTabWithAck({ conversationId: gkey, kind, subpage, origin, targetWindowId });
    if (res?.ok) {
      hideChromeView('open-management-tab');
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed()) {
        try { if (mw.isMinimized()) mw.restore(); mw.show(); mw.focus(); } catch (_e) {}
      }
      return { ok: true };
    }
    return {
      ok: false,
      error: res?.error || res?.reason || 'open_failed',
      userMessage: res?.userMessage || '主窗口当前无法打开该管理页，请切回主窗口重试。',
    };
  });
  ipcMain.handle('cobrowserManagement:passwordSurface', (event, payload = {}) => {
    if (event.sender !== getMainWindow()?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false, error: 'forbidden' };
    ensureMainWindowLifecycleHooks();
    const action = String(payload?.action || '');
    if (
      action === 'layout' &&
      payload?.visible === true &&
      mainNavigationState.active &&
      mainNavigationState.wc === event.sender &&
      (!mainNavigationState.departingFrame || event.senderFrame === mainNavigationState.departingFrame)
    ) {
      return { ok: true, stale: true };
    }
    if (action === 'close') {
      passwordTabSurface.gkey = null;
      passwordTabSurface.active = false;
      passwordTabSurface.visible = false;
      passwordTabSurface.bounds = null;
      passwordTabSurface.corners = null;
      passwordTabSurface.targetWindowId = null;
      passwordManager?.closeTabSurface();
      applyBounds();
      return { ok: true };
    }
    if (action === 'refresh') {
      passwordManager?.refreshTab();
      return { ok: true };
    }
    if (action === 'layout') {
      const gkey = groupKeyOf(payload.conversationId);
      const active = payload.active === true;
      const visible = active && payload.visible === true;
      const b = payload.bounds;
      const validBounds = b && ['x', 'y', 'width', 'height'].every(k => Number.isFinite(Number(b[k]))) && Number(b.width) > 0 && Number(b.height) > 0
        ? { x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height) }
        : null;
      passwordTabSurface.gkey = active ? gkey : null;
      passwordTabSurface.active = active;
      passwordTabSurface.visible = visible && !!validBounds;
      passwordTabSurface.bounds = validBounds;
      passwordTabSurface.corners = payload.corners && typeof payload.corners === 'object' ? payload.corners : null;
      if (Object.prototype.hasOwnProperty.call(payload, 'targetWindowId')) {
        passwordTabSurface.targetWindowId = payload.targetWindowId ? String(payload.targetWindowId) : null;
      }
      applyBounds();
      return { ok: true };
    }
    return { ok: false, error: 'unsupported' };
  });
  ipcMain.handle('cobrowserChrome:data', async (event, request) => {
    if (event.senderFrame !== event.sender?.mainFrame || (event.sender !== chromeView.view?.webContents && (typeof getMainWindow !== 'function' || event.sender !== getMainWindow()?.webContents))) return { ok: false, error: 'forbidden' };
    try {
      const action = request?.operation;
      let result;
      if (action === 'list') result = await browserData.inventory();
      else if (action === 'disk') result = await browserData.disk();
      else if (action === 'prepare') result = browserData.prepare(request);
      else if (action === 'commit') result = await browserData.commit(request.token);
      else if (action === 'cancel') result = browserData.cancel(request.token);
      else return { ok: false, error: 'unsupported' };
      return { ok: true, result };
    } catch { return { ok: false, error: '操作未完成：可能仍有 agent 操作、数据正在使用或接口不可用。部分清理可能已生效；请刷新检查，不要假定已全部清空。' }; }
  });
  ipcMain.handle('cobrowserChrome:history', async (event, request) => {
    if (event.senderFrame !== event.sender?.mainFrame || (event.sender !== chromeView.view?.webContents && (typeof getMainWindow !== 'function' || event.sender !== getMainWindow()?.webContents))) return { ok: false, error: 'forbidden' };
    try {
      if (request?.operation === 'list') return { ok: true, result: await browserHistory.list(request) };
      if (request?.operation === 'pause') await browserHistory.pause(request.paused);
      else if (request?.operation === 'remove' && request.confirm === true) await browserHistory.remove(request);
      else return { ok: false, error: 'unsupported' };
      return { ok: true };
    } catch { return { ok: false, error: '历史操作未完成：请检查系统加密授权或磁盘状态，然后刷新重试。没有明文存储回退。' }; }
  });
  ipcMain.handle('cobrowserChrome:permissions', async (event, request) => {
    if (event.senderFrame !== event.sender?.mainFrame || (event.sender !== chromeView.view?.webContents && (typeof getMainWindow !== 'function' || event.sender !== getMainWindow()?.webContents))) return { ok: false };
    try {
      if (request?.operation === 'list') return { ok: true, result: browserPermissions.list() };
      if (request?.operation === 'answer') return { ok: browserPermissions.answer(request) };
      if (request?.operation === 'revoke' || request?.operation === 'reset') {
        if (request.confirm !== true) return { ok: false };
        return { ok: await browserPermissions[request.operation](request.id) };
      }
      return { ok: false };
    } catch { return { ok: false, error: '权限操作未完成。已拒绝新请求；请检查相关标签是否已停止。' }; }
  });
  ipcMain.handle('cobrowserChrome:addProxyConditions', async (event, payload) => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) return { ok: false };
    if (payload?.source === "current") {
      const w = chromeTargetWindow();
      const row = failureDomain(activeWindowUrl(w));
      if (!row || !payload.domains?.includes(row.domain)) return { ok: false };
      return cobrowserProxy.addProxyConditions({ ...payload, rows: [row] });
    }
    const tabId = chromeTargetWindow()?.id;
    // A click queued before a tab switch must never apply to the new tab.
    if (!tabId || payload?.tabId !== tabId) return { ok: false };
    const revision = chromeView.openRevision;
    const result = await cobrowserProxy.addProxyConditions({ ...payload, tabId });
    if (result.ok && chromeView.openRevision === revision && chromeView.mode === 'proxyFailures' && chromeTargetWindow()?.id === tabId) {
      hideChromeView('proxy-conditions-applied');
    }
    return result;
  });
  /** 代理下拉里切模式（direct / proxy / auto）。 */
  ipcMain.handle("cobrowserChrome:setProxyMode", async (_e, payload) => {
    try {
      const ok = await cobrowserProxy.setMode(payload && payload.mode);
      if (!ok) { sendChromePresent(); return { ok: false, state: cobrowserProxy.publicState() }; }
    } catch (_err) {
      return { ok: false };
    }
    sendChromePresent();
    return { ok: true, state: cobrowserProxy.publicState() };
  });
  ipcMain.handle("cobrowserChrome:setManualProxySource", async (_e, payload) => {
    try {
      const ok = await cobrowserProxy.setManualSource(payload && payload.sourceId);
      if (!ok) { sendChromePresent(); return { ok: false, state: cobrowserProxy.publicState() }; }
    } catch (_err) {
      return { ok: false };
    }
    sendChromePresent();
    return { ok: true, state: cobrowserProxy.publicState() };
  });

  // 设备栏（#/cobrowser-device 那个 view）→ 主进程。目标恒是**此刻上屏的那一页**（栏本来就贴着它）。
  ipcMain.handle("cobrowserDevice:set", async (_e, payload) => {
    const win = presentedWindow();
    if (!win) return { ok: false };
    try {
      await setDeviceSpec(win, payload || {});
    } catch (_err) {
      return { ok: false };
    }
    return { ok: true };
  });
  ipcMain.handle("cobrowserDevice:setZoom", (_e, payload) => {
    const win = presentedWindow();
    if (!win) return { ok: false };
    try {
      setDeviceZoom(win, payload && payload.zoom);
    } catch (_err) {
      return { ok: false };
    }
    return { ok: true };
  });
  ipcMain.handle("cobrowserDevice:setSkin", (_e, payload) => {
    try {
      setDeviceSkin(payload && payload.skin);
    } catch (_err) {
      return { ok: false };
    }
    return { ok: true };
  });
  ipcMain.handle("cobrowserDevice:rotate", async () => {
    const win = presentedWindow();
    if (!win || !win._deviceEmulation) return { ok: false };
    const d = deviceOf(win);
    try {
      // 旋转 = 宽高互换。预设一旦转过就变成自定义（"iPhone 15 Pro 横放"没必要再单列一个预设）。
      await setDeviceSpec(win, { w: d.h, h: d.w });
    } catch (_err) {
      return { ok: false };
    }
    return { ok: true };
  });
  ipcMain.handle("cobrowserDevice:close", async () => {
    const win = presentedWindow();
    if (!win) return { ok: false };
    try {
      await setDeviceEmulation(win, false);
    } catch (_err) {
      return { ok: false };
    }
    return { ok: true };
  });

  // 普通模式 DevTools 的应用侧外壳。面板连接仍走 Electron 官方
  // setDevToolsWebContents + openDevTools；这里只搬动已有 WebContentsView，不开 CDP 端口。
  ipcMain.handle("cobrowserChrome:setDevtoolsDock", (event, payload) => {
    if (event.sender !== chromeView.view?.webContents || event.senderFrame !== event.sender.mainFrame) {
      return { ok: false, error: "forbidden" };
    }
    const dock = String(payload?.dock || "").trim();
    if (!["left", "right", "bottom", "undock", "close"].includes(dock)) {
      return { ok: false, error: "invalid dock" };
    }
    const win = chromeTargetWindow();
    if (!win) return { ok: false, error: "no active browser tab" };
    try {
      if (dock === "close") {
        closeWindowDevTools(win);
      } else if (!isWindowDevToolsOpen(win)) {
        win._devtoolsDock = normalizeDock(dock);
        openWindowDevTools(win);
      } else {
        setWindowDevToolsDock(win, dock);
      }
      sendChromePresent();
      return { ok: true, open: isWindowDevToolsOpen(win), dock: normalizeDock(win._devtoolsDock) };
    } catch (_err) {
      return { ok: false, error: "devtools unavailable" };
    }
  });

  ipcMain.handle("cobrowserChrome:dismiss", () => {
    try {
      hideChromeView("renderer-dismiss");
    } catch (_err) {}
    return { ok: true };
  });

  // ── 中缝拖拽（见 splitterView / bridge/cobrowser-splitter.html）──────────────
  ipcMain.on("cobrowserSplitter:begin", (_e, p) => {
    const win = presentedWindow();
    if (!win || !win._devtoolsView) return;
    splitterView.dragging = true;
    splitterView.drag = {
      wid: win.id,
      dock: normalizeDock(win._devtoolsDock),
      startX: Number((p && p.screenX) || 0),
      startY: Number((p && p.screenY) || 0),
      startW: Number(win._devtoolsWidth) || DEVTOOLS_DEFAULT_WIDTH,
      startH: Number(win._devtoolsHeight) || DEVTOOLS_DEFAULT_HEIGHT,
    };
    applyBounds(); // 把拖拽条铺满整块视口，接住后续所有鼠标事件
  });

  ipcMain.on("cobrowserSplitter:move", (_e, p) => {
    const d = splitterView.drag;
    if (!splitterView.dragging || !d) return;
    const win = getWindow(d.wid);
    if (!win || !win._devtoolsView) return;
    // 往"网页那一侧"拖 = devtools 变大。三种形态的正负号在这里一次说清。
    if (d.dock === "bottom") {
      win._devtoolsHeight = Math.max(80, d.startH + (d.startY - Number((p && p.screenY) || 0)));
    } else if (d.dock === "left") {
      win._devtoolsWidth = Math.max(80, d.startW + (Number((p && p.screenX) || 0) - d.startX));
    } else {
      win._devtoolsWidth = Math.max(80, d.startW + (d.startX - Number((p && p.screenX) || 0)));
    }
    applyBounds(); // 实时跟手；真正的夹取在 devtoolsLayout 里按当前视口做
  });

  ipcMain.on("cobrowserSplitter:end", () => {
    const d = splitterView.drag;
    splitterView.dragging = false;
    splitterView.drag = null;
    applyBounds(); // 拖拽带缩回 SPLITTER_THICKNESS
    const win = d ? getWindow(d.wid) : null;
    if (!win) return;
    // 落盘的是**用户拖出来的意图值**，不是被这一次视口夹取后的值：视口会变宽变窄，
    // 下次视口大一点时该按原意图恢复，而不是被这次的上限永久钳死。
    try {
      settings.writeWindowCloseSetting({
        cobrowserDevtoolsWidth: Math.round(Number(win._devtoolsWidth) || DEVTOOLS_DEFAULT_WIDTH),
        cobrowserDevtoolsHeight: Math.round(Number(win._devtoolsHeight) || DEVTOOLS_DEFAULT_HEIGHT),
      });
    } catch (_err) {}
  });
}

// Keep production internals private. The isolated Electron probe opts in to
// this narrow surface so it exercises the same create/release/restore chain
// instead of a parallel test implementation.
const memorySaverTestApi = process.env.FLOPS_MEMORY_SAVER_E2E === '1' ? Object.freeze({
  createSession(id, info) {
    const win = ensureSession(id, info);
    if (info.attach !== false) attachWindowToConv(info.ownerConvId, win.id, { active: !!info.active });
    return win;
  },
  getSession(id) {
    return getWindow(normalizeObjectId(id));
  },
  sessionIds() {
    return [...windows.keys()];
  },
  release(id, options) {
    const win = getWindow(normalizeObjectId(id));
    return releaseMemoryCandidate(win ? { id: win.id, win } : null, options);
  },
  flushSync() {
    return flushSync();
  },
  sweep() {
    return memorySaverSweep();
  },
  status() {
    return memorySaverPublicState();
  },
  restore(id, info, conversationId) {
    return restoreSession(id, info, conversationId);
  },
  async protectionReasons(id) {
    const win = getWindow(normalizeObjectId(id));
    if (!win) return ['missing'];
    const candidate = snapshotMemoryCandidate(win, await inspectMemoryCandidate(win));
    return memorySaverProtectionReasons(candidate, { now: memoryLiveNow(), mode: currentMemorySaverMode() });
  },
  async diagnostics(id) {
    const win = getWindow(normalizeObjectId(id));
    if (!win) return { missing: true };
    const candidate = snapshotMemoryCandidate(win, await inspectMemoryCandidate(win));
    return {
      active: candidate.active,
      visible: candidate.visible,
      identityPersisted: candidate.identityPersisted,
      identityFailure: candidate.identityFailure,
      inspectionFailed: candidate.inspectionFailed,
      inspectionFailure: candidate.inspectionFailure,
    };
  },
  setActive(conversationId, id) {
    const conv = getConv(groupKeyOf(conversationId));
    conv.activeWindowId = id == null ? null : normalizeObjectId(id);
  },
  setPresented(conversationId, id, presented) {
    const conv = getConv(groupKeyOf(conversationId));
    conv.activeWindowId = id == null ? null : normalizeObjectId(id);
    conv.visible = presented === true;
    conv.bounds = presented === true ? { x: 0, y: 0, width: 800, height: 600 } : null;
    applyBounds();
  },
}) : undefined;

module.exports = {
  setDictationMuted: (muted) => dictationTabAudio.setActive(muted),
  configure,
  startBridgeServer,
  stopBridgeServer,
  registerIpcHandlers,
  execCommand,
  destroyAll,
  // 兼容旧导出名：释放某对话的浏览器资源。
  destroyGroup: (conversationId) => destroyConversationResources(groupKeyOf(conversationId)),
  getBridgeInfo: () => bridgeInfo,
  /** 这一下开发者工具快捷键会不会被内嵌浏览器接走？给外壳自己的 F12 处理器让路用
   *  （main.js 的 before-input-event 与我们挂在同一个 webContents 上，preventDefault 拦不住
   *  彼此 —— EventEmitter 会把所有监听器都跑一遍，于是一次 F12 开两个 devtools）。 */
  willHandleDevToolsChord: (input) => !!(isDevToolsChord(input) && presentedWindow()),
  /** 这个 BrowserWindow 是不是"投屏宿主"（寄养被远端观看的网页、常驻桌面之外）。
   *  main.js 的「隐藏所有窗口到后台」「有没有可见窗口」要排除它：hide 掉它等于掐断远端画面，
   *  把它算进"可见窗口"又会让托盘逻辑以为用户还开着界面。 */
  isCastHostWindow,
  setAuxHostBridge,
  applyBounds,
  getZoomForHost,
  setAuxHostZoom,
  syncWindowZoom,
  toggleAuxChrome,
  hideAuxChromeIfHosted,
  getPublicProxyState: (wid) => cobrowserProxy.publicState(wid),
  listBookmarks: () => bookmarkManager.list(),
  openManagementTabFromAux: async ({ conversationId, kind, subpage = "", origin = "", targetWindowId = null } = {}) => {
    const rawKind = String(kind || "").trim().toLowerCase();
    const resolvedKind = LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? "settings" : rawKind;
    if (resolvedKind !== "passwords" && resolvedKind !== "settings") {
      return { ok: false, error: "unsupported", userMessage: "不支持打开该类型的管理页。" };
    }
    const resolvedSubpage = resolvedKind === "settings"
      ? (LEGACY_SETTINGS_SUBPAGES.has(rawKind) ? rawKind : String(subpage || "").trim().toLowerCase())
      : "";
    if (resolvedKind === "settings" && !INTERNAL_SETTINGS_SUBPAGES.has(resolvedSubpage)) {
      return { ok: false, error: "unsupported", userMessage: "不支持打开该子管理页。" };
    }
    const gkey = groupKeyOf(conversationId);
    const resolvedOrigin = resolvedKind === "settings" && resolvedSubpage === "data" ? (dataOrigin(origin || "") || "") : "";
    const res = await emitOpenManagementTabWithAck({
      conversationId: gkey,
      kind: resolvedKind,
      subpage: resolvedSubpage,
      origin: resolvedOrigin,
      targetWindowId: resolvedKind === "passwords" ? (targetWindowId || null) : null,
    });
    if (res?.ok) {
      const mw = getMainWindow();
      if (mw && !mw.isDestroyed()) {
        try { if (mw.isMinimized()) mw.restore(); mw.show(); mw.focus(); } catch (_e) {}
      }
      return { ok: true };
    }
    return {
      ok: false,
      error: res?.error || res?.reason || "open_failed",
      userMessage: res?.userMessage || "主窗口当前无法打开该管理页，请切回主窗口重试。",
    };
  },
  getAuxWindowSummary,
  isWindowAuxEligible,
  getAllLiveItemKeys,
  materializeRestoredAuxTab,
  getConsumedNewtabIds: () => new Set(consumedNewtabs(selfExecutorId)),
  getLocallyClosedSharedTabs: () => new Map(locallyClosedSharedTabs),
  flushPendingSync: () => flushSync(),
  fetchBusiness: businessFetch,
  captureAuxViewportStill,
  captureAuxPreviewSnapshot,
  resolveAuxPreviewFavicon,
  operateAuxWindow,
  closeAuxTab,
  getClaimedExternalReference: (id, conversationId) => externalRequests.getClaimedRef(id, conversationId),
  getPendingExternalReference: (id) => externalRequests.getPendingById(id),
  getWebApiGrants: () => settings.readWindowCloseSetting().cobrowserWebApiGrants || [],
  isWebApiGranted: (origin, scope) => settings.webApiGranted(settings.readWindowCloseSetting().cobrowserWebApiGrants, origin, scope),
  saveWebApiGrant: (origin, scope) => {
    const existing = settings.readWindowCloseSetting().cobrowserWebApiGrants || [];
    const next = settings.normalizeWebApiGrants([
      ...existing,
      { origin, ...webApiGrantSelection(scope || "showDocument"), at: Date.now() },
    ]);
    settings.writeWindowCloseSetting({ cobrowserWebApiGrants: next });
    return next;
  },
  ...(memorySaverTestApi ? { __memorySaverTest: memorySaverTestApi } : {}),
};
