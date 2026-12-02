// Real React pane/native views; isolated HTTP meta with deliberately delayed ACK.
// electron scripts/test-cobrowser-newtab-tab-continuity.js --user-data-dir=<system-temp>/flops-probe-<uuid>
// PROBE_ICONS=1 exercises tab favicons/spinners; PROBE_REAL_SITES=1 also visits Bilibili/GitHub.
const { app, BrowserWindow, ipcMain, webContents, nativeTheme } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile && path.resolve(profile).startsWith(path.join(os.tmpdir(), 'flops-probe-')),
  'isolated --user-data-dir under the system temporary directory is required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
Object.defineProperty(app, 'isPackaged', { value: true });
const root = path.resolve(__dirname, '..');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const closeBaseline = process.env.PROBE_CLOSE === 'baseline';
const v2Baseline = process.env.PROBE_V2_BASELINE === '1';
const baselineSource = (file, ref = 'bc471ae') => execFileSync('git', ['show', `${ref}:${file}`], { cwd: root, encoding: 'utf8' });
// Isolated probes run without a Core daemon; route businessFetch directly to
// the probe's local HTTP server instead of failing Core network initialization.
const businessNetPath = require.resolve(path.join(root, 'main/businessNetwork.js'));
require.cache[businessNetPath] = {
  id: businessNetPath,
  filename: businessNetPath,
  loaded: true,
  exports: {
    installStartupGate() {},
    initialize: async () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
    status: () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
    save: async () => ({ version: 1, core_effective: false, saved: false, gui_effective: false }),
    requireReady() {},
    businessFetch: (url, options) => fetch(url, options),
    requestOptions: () => ({}),
  },
};
const moduleFile = path.join(root, 'main/browserView.js');
const probeModule = new Module(moduleFile, module);
probeModule.filename = moduleFile; probeModule.paths = Module._nodeModulePaths(path.dirname(moduleFile));
const restoreDelay = process.env.PROBE_RESTORE ? '\nconst install=installNewDocumentScripts; installNewDocumentScripts=async w=>{await new Promise(r=>setTimeout(r,1000));return install(w)};' : '';
const browserSource = closeBaseline ? baselineSource('main/browserView.js', 'bc471ae')
  : v2Baseline ? baselineSource('main/browserView.js', 'HEAD')
  : fs.readFileSync(moduleFile, 'utf8');
probeModule._compile(browserSource + restoreDelay + '\nmodule.exports.probeWindows = windows;', moduleFile);
const browser = probeModule.exports;
const presentationDiagnostics = require('../main/cobrowserViewLog');
const cid = 'bookmark-ui-probe', executorId = process.env.PROBE_V2_CLIENT || cid;
const ctx = { origin: 'user', conversationId: cid };
const cmd = (command, args = {}) => browser.execCommand(command, args, ctx);
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < (process.env.PROBE_V2_CLIENT ? 600 : 300); i++) { if (await fn()) return; await wait(50); } throw Error('timeout'); }
ipcMain.on('localSettings:hydrate', e => { e.returnValue = {}; });
ipcMain.on('native-scroll:available', e => { e.returnValue = false; });
ipcMain.on('scroll-perf:available', e => { e.returnValue = false; });
ipcMain.handle('core:ports:control', (_event, payload) => {
  if (payload?.op === 'remote_ls') return { ok: true, result: [] };
  return { ok: true, result: { exports: [], imports: [] } };
});
for (const [channel, value] of Object.entries({ 'app:getVersion': 'probe', 'core:settings:getCobrowserZoom': 1,
  'core:settings:getCobrowserWebApiGrants': [], 'core:settings:getCobrowserTrustedInsecureOrigins': [],
  'core:settings:getCobrowserDevtoolsEnhanced': false })) ipcMain.handle(channel, () => value);
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), process.env.PROBE_REAL_SITES || process.env.PROBE_V2_CLIENT ? 240000 : 120000).unref();
let shell, server, base, serial = 0;
let rejectNextOpen = false, legacyNextOpen = false;
let rejectNextClose = false;
const records = new Map(), events = [];
async function verifyPresentationDiagnostics(expectEnabled) {
  const file = presentationDiagnostics.filePath();
  await presentationDiagnostics.flush();
  if (!expectEnabled) {
    assert.equal(fs.existsSync(file), false, 'default-off diagnostics create no output');
    return;
  }
  assert.equal(fs.existsSync(file), true, 'explicit diagnostics switch creates output');
  const text = fs.readFileSync(file, 'utf8');
  const rows = text.trim().split('\n').map(JSON.parse);
  const topLevel = new Set([
    'at', 'seq', 'event', 'wid', 'openerId', 'childId', 'activeWindowId', 'agentWindowId',
    'uiActiveWindowId', 'host', 'conversationId', 'sharedId', 'uiSharedId', 'visible',
    'followAgent', 'background', 'physicalGesture', 'metaDown', 'controlDown',
    'pointerDown', 'requestedActivation', 'activationSuppressed',
    'disposition', 'inputType', 'key', 'origin',
    'bounds', 'before', 'childViews',
  ]);
  const childLevel = new Set(['order', 'kind', 'id', 'sharedId', 'visible', 'bounds']);
  for (const row of rows) {
    assert.ok(Object.keys(row).every(key => topLevel.has(key)), `diagnostic field whitelist: ${Object.keys(row)}`);
    assert.match(row.at, /^\d{4}-\d\d-\d\dT/);
    assert.equal(typeof row.seq, 'number');
    for (const child of row.childViews || []) {
      assert.ok(Object.keys(child).every(key => childLevel.has(key)), `child field whitelist: ${Object.keys(child)}`);
      assert.equal(typeof child.order, 'number');
    }
  }
  for (const forbidden of [
    'https://', 'http://', 'browser-test', 'target.html', 'Destination', 'SECRET_OAUTH_CODE',
    'title', 'url', 'content', 'credential', 'cookie', 'error',
  ]) assert.equal(text.includes(forbidden), false, `diagnostic excludes ${forbidden}`);
  const backgroundRequests = rows.filter(row => row.event === 'popup-request' && row.background === true);
  assert.ok(backgroundRequests.length >= 2, 'both follow-mode background gestures are recorded');
  assert.ok(backgroundRequests.every(row => row.disposition === 'background-tab' && row.controlDown === true),
    'Windows background disposition and Control timing are recorded');
  assert.ok(rows.some(row => row.event === 'popup-request' && row.background === false),
    'ordinary foreground popup is recorded');
  assert.ok(rows.some(row => row.event === 'input' && row.inputType === 'mouseDown'), 'mouse timing is recorded');
  assert.ok(rows.some(row => row.event === 'input' && row.key === 'Control'), 'Control key timing is recorded');
  assert.ok(rows.some(row => row.event === 'ui-state' && row.uiActiveWindowId), 'renderer active state is recorded');
  assert.ok(rows.some(row => row.childViews?.some(child => child.kind === 'page' && child.bounds && typeof child.visible === 'boolean')),
    'native child order, bounds and visibility are recorded');
  if (process.env.PROBE_V2_CLIENT) {
    assert.ok(rows.some(row => row.childViews?.some(child => child.kind === 'page' && child.sharedId)),
      'native page rows include a session-local shared identity mapping');
  }
}
app.whenReady().then(async () => {
  if (process.env.PROBE_V2_BASE) {
    base = process.env.PROBE_V2_BASE;
  } else {
  server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') { res.end(); return; }
    if ((process.env.PROBE_ICONS || process.env.PROBE_RESTORE) && !req.url.startsWith('/api/')) {
      if (req.url.startsWith('/icon-broken')) { res.writeHead(500); res.end('broken'); return; }
      if (req.url.startsWith('/icon-')) {
        const size = req.url.includes('large') ? 128 : 16;
        res.setHeader('Content-Type', 'image/svg+xml');
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="#18a6c9"/><text x="25%" y="75%" font-size="${size*.7}" fill="white">F</text></svg>`); return;
      }
      if (req.url.startsWith('/slow')) { await wait(2200); res.end('slow'); return; }
      if (req.url === '/favicon.ico') { res.writeHead(404); res.end(); return; }
      const fallback = req.url.includes('with-fallback');
      const dataIcon = req.url.includes('with-data-icon');
      const icons = req.url.includes('with-icon');
      res.setHeader('Content-Type', 'text/html');
      res.end(`<title>${icons || fallback || dataIcon ? 'Favicon site' : 'No favicon'}</title>${icons ? '<link rel="icon" sizes="16x16" href="/icon-small.svg"><link rel="icon" sizes="128x128" href="/icon-large.svg">' : fallback ? '<link rel="icon" href="/icon-broken.svg"><link rel="apple-touch-icon" sizes="128x128" href="/icon-large.svg?touch">' : dataIcon ? '<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns=%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22 width=%2232%22 height=%2232%22%3E%3Crect width=%2232%22 height=%2232%22 fill=%22purple%22%2F%3E%3C%2Fsvg%3E">' : ''}<h1>Icon fixture</h1><img src="/slow-image">`); return;
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    let data = { ok: true };
    if (req.url === '/api/cobrowser/windows/open') {
      if (process.env.PROBE_PLUS) await wait(600);
      if (rejectNextOpen) { rejectNextOpen = false; res.writeHead(500); res.end('{}'); return; }
      const rec = { window_id: (!legacyNextOpen && body.window_id) || 'newtab-' + (++serial).toString(16).padStart(16, '0'), special: 'newtab',
        url: 'flops://newtab', owner_conversation_id: cid };
      legacyNextOpen = false;
      records.set(rec.window_id, rec); data.window = rec;
      events.push({ event: 'open-ack', at: Date.now(), id: rec.window_id });
    } else if (req.url === '/api/cobrowser/windows/sync') {
      events.push({ event: 'sync-start', at: Date.now() });
      await wait(2200);
      for (const rec of body.upsert || []) records.set(rec.window_id, rec);
      for (const id of body.removed || []) records.delete(id);
      events.push({ event: 'sync-ack', at: Date.now() });
    } else if (req.url === '/api/cobrowser/windows/close') {
      if (process.env.PROBE_CLOSE) await wait(600);
      if (rejectNextClose) { rejectNextClose = false; res.writeHead(500); res.end('{}'); return; }
      records.delete(body.window_id); data.action = 'removed';
    } else if (req.url.startsWith('/api/cobrowser/windows?')) {
      data.windows = [...records.values()]; events.push({ event: 'meta-read', at: Date.now(), count: records.size });
    } else if (req.url === '/api/cobrowser/bookmarks') {
      data.bookmarks = [{ id: 'fixture', title: 'Destination', url: base + '/destination' }];
    } else if (req.url === '/api/local_executor/devices') {
      data.devices = [{ device_id: cid, online: true, capabilities: ['executor.browser'] }];
    } else if (!req.url.startsWith('/api/')) {
      res.setHeader('Content-Type', 'text/html'); res.end('<title>Destination</title><h1>Loaded</h1>'); return;
    }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  }
  const config = require('../config/webpack.config');
  if (closeBaseline || v2Baseline) {
    const ref = closeBaseline ? 'bc471ae' : 'HEAD';
    const loader = path.join(profile, 'baseline-loader.cjs');
    fs.writeFileSync(loader, `module.exports=function(){return require('node:child_process').execFileSync('git',['show',${JSON.stringify(`${ref}:src/components/CobrowserPane.jsx`)}],{cwd:${JSON.stringify(root)},encoding:'utf8'})}`);
    config.module = { ...config.module, rules: [...config.module.rules, { enforce:'pre', test:/CobrowserPane\.jsx$/, use:loader }] };
  }
  await new Promise((resolve, reject) => require('webpack')({ ...config, mode: 'development',
    entry: path.join(__dirname, 'fixtures/bookmark-pane.jsx'), plugins: [], output: { path: profile, filename: 'pane.js' },
  }, (err, stats) => err || stats.hasErrors() ? reject(err || Error(stats.toString())) : resolve()));
  fs.writeFileSync(path.join(profile, 'pane.html'), `<meta charset="utf-8"><div id="root"></div><script>window.__gapBase=${JSON.stringify(base)}</script><script src="pane.js"></script>`);
  shell = new BrowserWindow({
    show: false,
    width: 1100,
    height: 650,
    ...(process.env.PROBE_NATIVE_CAPTURE === '1' ? { x: -10000, y: 0, title: 'Flops CoBrowser Native Capture Probe' } : {}),
    webPreferences: {
    preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  if (process.env.PROBE_V2_CLIENT) shell.webContents.on('console-message', event => console.log('[renderer]', event.message));
  browser.configure({ getMainWindow: () => shell, app, appRoot: root }); browser.registerIpcHandlers(ipcMain);
  // A/B: omit the new ACK field to exercise the original renderer predicate.
  if (process.env.PROBE_OLD_PUBLICATION === '1') {
    const send = shell.webContents.send.bind(shell.webContents);
    shell.webContents.send = (channel, payload) => {
      if (channel === 'browser:state') payload = { ...payload, tabs: payload.tabs.map(({ metaSyncedAt, ...tab }) => tab) };
      return send(channel, payload);
    };
  }
  await cmd('env.identify', { executorId, serverBaseUrl: base, accessToken: 'isolated' });
  if (!process.env.PROBE_V2_CLIENT) await cmd('tab.new');
  const ghostId = cid + ':win-eeeeeeeeeeeeeeee';
  if (process.env.PROBE_RESTORE) records.set(ghostId, { window_id:ghostId,executor_id:cid,owner_conversation_id:cid,url:base+'/with-icon-restored',title:'Saved site title' });
  await shell.loadFile(path.join(profile, 'pane.html'), process.env.PROBE_V2_CLIENT ? { query: { v2Client: executorId } } : undefined);
  if (!process.env.PROBE_V2_CLIENT && process.env.PROBE_PUBLIC_CMDCLICK !== '1') shell.showInactive();
  const js = code => shell.webContents.executeJavaScript(code);
  if (!process.env.PROBE_V2_CLIENT) await until(() => js("document.querySelector('[data-cobrowser-tab].is-active') !== null"));
  if (process.env.PROBE_V2_CLIENT) {
    const siteRequests = [];
    require('../main/cobrowserSession').getBrowserSession().webRequest.onBeforeRequest({ urls: [`${base}/*`, 'https://flops.xenotech.studio/_dev/browser-test/*'] }, (details, callback) => {
      try {
        const pathname = new URL(details.url).pathname;
        if (!pathname.startsWith('/api/') && !pathname.startsWith('/probe/') && pathname !== '/favicon.ico') {
          siteRequests.push(details.url);
        }
      } catch {}
      callback({});
    });
    const clickInPage = async (wc, selector, modifiers = []) => {
      await until(() => wc.executeJavaScript(`!!document.querySelector(${JSON.stringify(selector)})`));
      const pt = await wc.executeJavaScript(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();return{x:Math.max(1,Math.round(r.x+r.width/2)),y:Math.max(1,Math.round(r.y+r.height/2))}})()`);
      wc.sendInputEvent({ type: 'mouseDown', ...pt, button: 'left', clickCount: 1, modifiers });
      wc.sendInputEvent({ type: 'mouseUp', ...pt, button: 'left', clickCount: 1, modifiers });
    };
    const sharedWindow = async (expectedId = null) => {
      const state = await cmd('get_state');
      const row = state.tabs.find(t => expectedId ? t.sharedTabId === expectedId : !!t.sharedTabId);
      return row ? { state, tab: row, win: browser.probeWindows.get(row.id) } : null;
    };
    const addressBar = () => js("document.querySelector('.browser-address-input')?.value || ''");
    const statusJson = async () => (await fetch(base + '/probe/status')).json();
    const reports = async () => (await statusJson()).reports;
    const report = (phase, sharedTabId, extra = {}) => fetch(base + '/probe/report', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: executorId, phase, shared_tab_id: sharedTabId, ...extra }) });

    if (process.env.PROBE_SHARED_ORDER_ONLY === '1') {
      const railOrder = () => js("[...document.querySelectorAll('.browser-tab--shared')].map(el=>el.dataset.cobrowserTab)");
      const initialExpected = executorId === 'v2-b' ? ['order-c', 'order-b', 'order-a'] : ['order-a', 'order-b', 'order-c'];
      await until(async () => JSON.stringify(await railOrder()) === JSON.stringify(initialExpected));
      await report('order_initial', '', { order: await railOrder() });
      await until(async () => (await reports())['v2-a:order_initial'] && (await reports())['v2-b:order_initial']);
      await js("window.dispatchEvent(new Event('flopsInboxReconnected'))");
      const canonical = ['order-a', 'order-b', 'order-c'];
      await until(async () => JSON.stringify(await railOrder()) === JSON.stringify(canonical));
      await report('order_converged', '', { order: await railOrder() });
      await until(async () => (await reports())['v2-a:order_converged'] && (await reports())['v2-b:order_converged']);
      if (executorId === 'v2-a') {
        await js(`(()=>{const source=document.querySelector('[data-cobrowser-tab="order-c"]');const target=document.querySelector('[data-cobrowser-tab="order-a"]');const track=document.querySelector('.cobrowser-tabs-track');const dt=new DataTransfer();source.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));const x=target.getBoundingClientRect().left+1;track.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt,clientX:x}));track.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt,clientX:x}));source.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:dt}));return true})()`);
      }
      const reordered = ['order-c', 'order-a', 'order-b'];
      await until(async () => JSON.stringify(await railOrder()) === JSON.stringify(reordered));
      await report('order_reordered', '', { order: await railOrder() });
      await until(async () => (await reports())['v2-a:order_reordered'] && (await reports())['v2-b:order_reordered']);
      if (executorId === 'v2-b') {
        const rejected = await fetch(base + '/api/cobrowser/shared_tabs/reorder', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ conversation_id: 'bookmark-ui-probe', order: canonical, base_revision: 0 }) });
        assert.equal(rejected.status, 409, 'stale cross-device reorder is rejected');
      }
      await js("window.dispatchEvent(new Event('flopsInboxReconnected'))");
      await wait(250);
      assert.deepEqual(await railOrder(), reordered);
      await report('order_stale_rejected', '', { order: await railOrder() });
      await until(async () => (await reports())['v2-a:order_stale_rejected'] && (await reports())['v2-b:order_stale_rejected']);
      browser.destroyAll(); shell.destroy(); app.exit(0); return;
    }

    if (process.env.PROBE_BACKGROUND_CLAIM_ONLY === '1') {
      const source = await (async () => {
        let current;
        await until(async () => {
          current = await sharedWindow();
          return current?.win?.view.webContents.getURL() === 'https://flops.xenotech.studio/_dev/browser-test#navigation';
        });
        return current;
      })();
      await until(() => source.win.view.webContents.executeJavaScript("!!document.querySelector('#background-tab-link')"));
      await cmd('control.setFollow', { follow: true });
      const before = await cmd('get_state');
      assert.equal(before.activeId, source.tab.id);
      assert.equal(before.agentActiveId, source.tab.id);
      await js(`(()=>{
        const track = document.querySelector('.cobrowser-tabs-track');
        const nodeIds = new WeakMap(); let nextNodeId = 1;
        window.__backgroundClaimRail = [];
        const sample = () => window.__backgroundClaimRail.push({
          at: performance.now(),
          tabs: [...track.querySelectorAll('[data-cobrowser-tab]')].map((node) => ({
            id: node.dataset.cobrowserTab,
            node: nodeIds.get(node) || (nodeIds.set(node, nextNodeId), nextNodeId++),
            active: node.classList.contains('is-active'),
          })),
        });
        new MutationObserver(sample).observe(track, { childList: true, subtree: true, attributes: true,
          attributeFilter: ['data-cobrowser-tab', 'class'] });
        sample();
      })()`);
      const modifierKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
      source.win.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: modifierKey, modifiers });
      await wait(80);
      await clickInPage(source.win.view.webContents, '#background-tab-link', modifiers);
      await wait(80);
      source.win.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: modifierKey });
      await report('background_gesture_released_1', source.tab.sharedTabId);
      let background;
      await until(async () => {
        const state = await cmd('get_state');
        const row = state.tabs.find(item => item.id !== source.tab.id && item.url === 'https://flops.xenotech.studio/_dev/browser-test/target.html?visit=background');
        if (!row) return false;
        background = browser.probeWindows.get(row.id);
        return background?.view.webContents.getURL() === row.url;
      });
      let diagnosticRows = [];
      await until(async () => {
        await presentationDiagnostics.flush();
        diagnosticRows = fs.readFileSync(presentationDiagnostics.filePath(), 'utf8').trim().split('\n').map(JSON.parse);
        return diagnosticRows.some(row => row.event === 'shared-open' && row.background === true &&
          row.requestedActivation === true && row.activationSuppressed === true);
      });
      const railSnapshots = await js('window.__backgroundClaimRail');
      const firstPair = railSnapshots.findIndex((row) => row.tabs.length >= 2);
      assert.ok(firstPair >= 0, 'background entity appears in the rail before its claim settles');
      assert.equal(railSnapshots.slice(firstPair).some((row) => row.tabs.length < 2), false,
        `background claim never removes its tab while the shared list catches up: ${JSON.stringify(railSnapshots)}`);
      const claimedNode = railSnapshots[firstPair].tabs.find((tab) => !tab.active)?.node;
      assert.ok(claimedNode && railSnapshots.at(-1).tabs.some((tab) => tab.node === claimedNode),
        `background claim preserves the same tab DOM node across identity adoption: ${JSON.stringify(railSnapshots)}`);
      const firstPairNodes = railSnapshots[firstPair].tabs.map((tab) => tab.node);
      assert.deepEqual(railSnapshots.at(-1).tabs.map((tab) => tab.node), firstPairNodes,
        `background claim preserves the presented tab order: ${JSON.stringify(railSnapshots)}`);
      const after = await cmd('get_state');
      assert.equal(after.activeId, source.tab.id, 'legacy claim relay does not change the presented tab');
      assert.equal(after.agentActiveId, source.tab.id, 'legacy claim relay does not change the agent target');
      assert.equal(source.win.view.getVisible(), true);
      assert.equal(shell.contentView.children.includes(source.win.view), true);
      assert.equal(background.view.getVisible() && shell.contentView.children.includes(background.view), false);
      assert.equal(await background.view.webContents.executeJavaScript("document.querySelector('h1')?.textContent"), '\u8df3\u8f6c\u76ee\u6807\u9875');
      await report('background_claim_only', source.tab.sharedTabId, { tabs: after.tabs.length });
      browser.destroyAll(); await presentationDiagnostics.flush(); shell.destroy(); app.exit(0); return;
    }

    // Phase 1: Click '+' on A -> device-neutral flops://newtab renders locally on both A and B.
    if (executorId === 'v2-a') {
      await until(() => js("!!document.querySelector('.browser-tab-new')"));
      // The button shell renders before the asynchronous executor capability
      // snapshot.  Wait for that initial hydration so this remains a genuine
      // explicit click instead of racing the fixture's device GET.
      await wait(750);
      await js("document.querySelector('.browser-tab-new').click()");
    }
    await until(async () => {
      const cur = await sharedWindow();
      return !!cur && cur.win?.special === 'newtab' && cur.win.view.webContents.getURL().endsWith('/cobrowser-home.html');
    }).catch(async error => {
      console.error('[v2-probe] shared newtab timeout', JSON.stringify({
        device: executorId,
        state: await cmd('get_state'),
        text: await js('document.body.innerText'),
        status: await statusJson(),
      }));
      throw error;
    });
    const initial = await sharedWindow();
    const sharedTabId = initial.tab.sharedTabId;
    await report('newtab', sharedTabId);
    await until(async () => (await reports())['v2-a:newtab'] && (await reports())['v2-b:newtab']);

    // Phase 2: A clicks bookmark (/destination) -> A opens website; B updates address bar to
    // /destination, retires neutral newtab, shows preview-choice card, makes ZERO website requests
    // and creates ZERO instance record.
    if (executorId === 'v2-a') {
      const home = initial.win.view.webContents;
      await until(() => home.executeJavaScript("!!document.querySelector('.bookmark')"));
      await home.executeJavaScript("document.querySelector('.bookmark').click()");
      await until(async () => {
        const cur = await sharedWindow(sharedTabId);
        return !!cur && cur.win?.view.webContents.getURL() === base + '/destination';
      });
      const cur = await sharedWindow(sharedTabId);
      assert.equal(cur.state.tabs.filter(t => t.sharedTabId).length, 1);
      assert.equal(cur.win.special, '', 'initiating shared tab promotes out of newtab');
      await cur.win.view.webContents.executeJavaScript(
        `document.cookie='device_session=only-${executorId}; path=/'; localStorage.setItem('device_session','only-${executorId}'); true`
      );
      await report('bookmark', sharedTabId, { url: base + '/destination' });
      await until(async () => (await reports())['v2-b:bookmark_preview']);
    } else {
      await until(async () => (await reports())['v2-a:bookmark']);
      await until(async () => (await addressBar()) === base + '/destination');
      await until(() => js("[...document.querySelectorAll('.browser-tab--shared .browser-tab-label')].some(el=>el.textContent==='Destination')"));
      await until(() => js("!!document.querySelector('.cobrowser-shared-choice') && [...document.querySelectorAll('.cobrowser-shared-choice__actions button')].map(b=>b.textContent.trim()).join('|') === '本机打开|远程查看'"));
      await until(async () => !(await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId));
      await wait(400);
      assert.equal((await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId), false, 'B retired neutral newtab and created no website view');
      assert.equal(siteRequests.length, 0, 'B made zero website HTTP requests before manual open');
      const st = await statusJson();
      assert.deepEqual(st.instances, ['v2-a'], 'B has no instance record after A bookmark navigation');
      await report('bookmark_preview', sharedTabId, { address: await addressBar(), siteRequests: siteRequests.length });
    }

    // Phase 3: While B still has no local website instance, A clicks in-page link (/article/1)
    // and SPA route (/article/1/details). B also experiences selection replay, reconnect, refresh
    // click, and delayed change events -> B's address bar tracks every URL in real time with ZERO
    // website requests and ZERO auto-created instance.
    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await clickInPage(cur.win.view.webContents, '#next-link');
      await until(async () => cur.win.view.webContents.getURL() === base + '/article/1');
      await report('a_link1', sharedTabId, { url: base + '/article/1' });
      await until(async () => (await reports())['v2-b:b_link1_addr']);

      await clickInPage(cur.win.view.webContents, '#spa-link');
      await until(async () => cur.win.view.webContents.getURL() === base + '/article/1/details');
      await report('a_spa1', sharedTabId, { url: base + '/article/1/details' });
      await until(async () => (await reports())['v2-b:b_spa1_addr']);
    } else {
      await until(async () => (await reports())['v2-a:a_link1']);
      await until(async () => (await addressBar()) === base + '/article/1');
      assert.equal(siteRequests.length, 0, 'B still made zero website requests on A in-page link');
      await report('b_link1_addr', sharedTabId, { address: await addressBar() });

      await until(async () => (await reports())['v2-a:a_spa1']);
      await until(async () => (await addressBar()) === base + '/article/1/details');
      // Exercise selection replay, inbox reconnect, toolbar refresh, and delayed change events.
      await js(`window.dispatchEvent(new CustomEvent('flopsInboxCobrowserSharedSelection', { detail: { conversationId: 'bookmark-ui-probe', selection: { shared_tab_id: ${JSON.stringify(sharedTabId)}, revision: 1 } } })); window.dispatchEvent(new Event('flopsInboxReconnected')); window.dispatchEvent(new CustomEvent('flopsInboxCobrowserSharedTabsChanged', { detail: { conversationId: 'bookmark-ui-probe' } })); document.querySelector('button[aria-label="刷新"]')?.click(); true`);
      await wait(600);
      assert.equal(await addressBar(), base + '/article/1/details', 'B address bar stays on latest SPA URL');
      assert.equal(await js("!!document.querySelector('.cobrowser-shared-choice')"), true, 'B keeps preview-choice state');
      assert.equal((await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId), false, 'reconnect/refresh/selection replay never auto-creates view');
      assert.equal(siteRequests.length, 0, 'B still made zero website HTTP requests');
      assert.deepEqual((await statusJson()).instances, ['v2-a'], 'B still has zero instance records');
      await report('b_spa1_addr', sharedTabId, { address: await addressBar(), siteRequests: siteRequests.length });
    }

    // Phase 4: B manually clicks "本机打开" -> opens directly at latest URL (/article/1/details)
    // and seeds independent login state.
    if (executorId === 'v2-b') {
      await js(`[...document.querySelectorAll('.cobrowser-shared-choice__actions button')].find(el=>el.textContent.trim()==='本机打开').click()`);
      await until(async () => {
        const cur = await sharedWindow(sharedTabId);
        return !!cur && cur.win?.view.webContents.getURL() === base + '/article/1/details';
      });
      const cur = await sharedWindow(sharedTabId);
      assert.equal(cur.state.tabs.filter(t => t.sharedTabId).length, 1);
      assert.ok(!siteRequests.some(u => u.endsWith('/destination') || u.endsWith('/article/1')),
        'B opened directly at latest URL without ever loading earlier URLs');
      await cur.win.view.webContents.executeJavaScript(
        `document.cookie='device_session=only-${executorId}; path=/'; localStorage.setItem('device_session','only-${executorId}'); true`
      );
      await report('b_manual_open', sharedTabId, { url: base + '/article/1/details' });
    } else {
      await until(async () => (await reports())['v2-b:b_manual_open']);
    }

    // Phase 5: Now that B owns an active instance, A's further link & SPA navigations sync to B,
    // while sensitive OAuth callback stays local to A and independent login sessions remain isolated.
    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await clickInPage(cur.win.view.webContents, '#article2-link');
    }
    await until(async () => {
      const cur = await sharedWindow(sharedTabId);
      return !!cur && cur.win?.view.webContents.getURL() === base + '/article/2';
    });
    {
      const cur = await sharedWindow(sharedTabId);
      assert.equal(await cur.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), `only-${executorId}`);
      await report('synced_link2', sharedTabId, { url: base + '/article/2' });
    }
    await until(async () => (await reports())['v2-a:synced_link2'] && (await reports())['v2-b:synced_link2']);

    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await clickInPage(cur.win.view.webContents, '#spa2-link');
    }
    await until(async () => {
      const cur = await sharedWindow(sharedTabId);
      return !!cur && cur.win?.view.webContents.getURL() === base + '/article/2/view';
    });
    await report('synced_spa2', sharedTabId, { url: base + '/article/2/view' });
    await until(async () => (await reports())['v2-a:synced_spa2'] && (await reports())['v2-b:synced_spa2']);

    // Phase 5a: navigate to a separate document, then exercise Chromium's
    // cross-document history. Both already-open replicas must follow back and
    // forward while retaining independent WebContents/session state.
    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await clickInPage(cur.win.view.webContents, '#history-target-link');
    }
    await until(async () => {
      const cur = await sharedWindow(sharedTabId);
      return !!cur && cur.win?.view.webContents.getURL() === base + '/history-target';
    });
    {
      const cur = await sharedWindow(sharedTabId);
      assert.equal(await cur.win.view.webContents.executeJavaScript("!!document.querySelector('#history-target')"), true);
    }
    await report('history_target', sharedTabId, { url: base + '/history-target' });
    await until(async () => (await reports())['v2-a:history_target'] && (await reports())['v2-b:history_target']);

    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await cmd('navigate', { window_id: cur.win.id, action: 'back' });
    }
    await until(async () => {
      const cur = await sharedWindow(sharedTabId);
      return !!cur && cur.win?.view.webContents.getURL() === base + '/article/2/view';
    });
    {
      const cur = await sharedWindow(sharedTabId);
      assert.equal(await cur.win.view.webContents.executeJavaScript("document.querySelector('#route2')?.textContent"), 'spa2-view');
    }
    await report('history_back', sharedTabId, { url: base + '/article/2/view' });
    await until(async () => (await reports())['v2-a:history_back'] && (await reports())['v2-b:history_back']);

    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await cmd('navigate', { window_id: cur.win.id, action: 'forward' });
    }
    await until(async () => {
      const cur = await sharedWindow(sharedTabId);
      return !!cur && cur.win?.view.webContents.getURL() === base + '/history-target';
    });
    await wait(350);
    {
      const cur = await sharedWindow(sharedTabId);
      assert.equal(cur.win.view.webContents.getURL(), base + '/history-target', 'late back revision cannot roll forward state back');
      assert.equal(await cur.win.view.webContents.executeJavaScript("!!document.querySelector('#history-target')"), true);
      assert.equal(await cur.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), `only-${executorId}`);
    }
    await report('history_forward', sharedTabId, { url: base + '/history-target' });
    await until(async () => (await reports())['v2-a:history_forward'] && (await reports())['v2-b:history_forward']);
    if (process.env.PROBE_HISTORY_SYNC_ONLY) {
      console.log(JSON.stringify({ v2: true, historySyncOnly: true, device: executorId }));
      app.exit(0);
      return;
    }

    // Phase 5b: a real physical platform modifier-click remains in the background even when
    // an agent command is in flight. It creates one shared identity, but must
    // not change the local active view/address/highlight or cloud selection.
    if (executorId === 'v2-a') {
      const source = await sharedWindow(sharedTabId);
      const publicSource = 'https://flops.xenotech.studio/_dev/browser-test#navigation';
      const publicTarget = 'https://flops.xenotech.studio/_dev/browser-test/target.html?visit=background';
      const modifierKey = process.platform === 'darwin' ? 'Meta' : 'Control';
      const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
      await source.win.view.webContents.loadURL(publicSource);
      await until(() => source.win.view.webContents.executeJavaScript("!!document.querySelector('#background-tab-link')"));
      const backgroundIds = [];
      const runCmdClick = async (follow) => {
        await cmd('control.setFollow', { follow });
        const beforeIds = new Set((await cmd('get_state')).tabs.map(t => t.id));
        const frames = [];
        let sampling = true;
        const sampler = (async () => { while (sampling) {
          const state = await cmd('get_state');
          const row = state.tabs.find(t => !beforeIds.has(t.id));
          const created = row ? browser.probeWindows.get(row.id) : null;
          frames.push({ activeId: state.activeId, sourceVisible: source.win.view.getVisible(), targetVisible: created?.view.getVisible() || false,
            sourceAttached: shell.contentView.children.includes(source.win.view), targetAttached: !!created && shell.contentView.children.includes(created.view),
            address: await addressBar(), selected: await js(`document.querySelector('[data-cobrowser-tab="${sharedTabId}"]')?.classList.contains('is-active')===true`) });
          await wait(10);
        } })();
        const agentWait = browser.execCommand('wait', { ms: 700 }, { origin: 'agent', conversationId: cid });
        await wait(50);
        source.win.view.webContents.sendInputEvent({ type: 'keyDown', keyCode: modifierKey, modifiers });
        await wait(80);
        await clickInPage(source.win.view.webContents, '#background-tab-link', modifiers);
        await wait(80);
        source.win.view.webContents.sendInputEvent({ type: 'keyUp', keyCode: modifierKey });
        await report(`background_gesture_released_${backgroundIds.length + 1}`, sharedTabId);
        let background;
        await until(async () => {
          const state = await cmd('get_state');
          const row = state.tabs.find(t => !beforeIds.has(t.id) && t.url === publicTarget);
          if (!row) return false;
          background = { state, tab: row, win: browser.probeWindows.get(row.id) };
          return background.win?.view.webContents.getURL() === publicTarget;
        });
        await agentWait; await wait(100); sampling = false; await sampler;
        const badFrames = frames.filter(frame => frame.activeId !== source.tab.id || !frame.sourceVisible || !frame.sourceAttached || (frame.targetVisible && frame.targetAttached) || frame.address !== publicSource || !frame.selected);
        if (badFrames.length) console.error('PUBLIC_V2_CMDCLICK_BAD_FRAMES', JSON.stringify({ follow, count: frames.length, badFrames: badFrames.slice(0, 12) }));
        assert.ok(frames.length > 5 && badFrames.length === 0, `modifier-click remains background in every sampled frame (follow=${follow})`);
        assert.equal(await background.win.view.webContents.executeJavaScript("document.querySelector('h1')?.textContent"), '跳转目标页');
        backgroundIds.push(background.tab.sharedTabId);
      };
      await runCmdClick(true);
      await runCmdClick(false);
      await cmd('control.setFollow', { follow: true });
      await source.win.view.webContents.loadURL(base + '/article/2/view');
      await until(() => source.win.view.webContents.executeJavaScript("!!document.querySelector('#popup-link')"));
      await report('background_popup_consistent', sharedTabId, { background_shared_tab_ids: backgroundIds });
      await until(async () => (await reports())['v2-b:background_popup_peer']);
    } else {
      await until(async () => (await reports())['v2-a:background_popup_consistent']);
      await until(() => js("document.querySelectorAll('.browser-tab--shared').length === 3"));
      const backgroundIds = (await reports())['v2-a:background_popup_consistent'].background_shared_tab_ids;
      assert.equal(siteRequests.some(url => url.includes('/_dev/browser-test/target.html?visit=background')), false,
        'the peer never requests or materializes a Cmd-click background page');
      assert.equal((await cmd('get_state')).tabs.some(t => backgroundIds.includes(t.sharedTabId)), false);
      assert.equal(await js(`document.querySelector('[data-cobrowser-tab="${sharedTabId}"]').classList.contains('is-active')`), true);
      await report('background_popup_peer', sharedTabId);
    }
    await until(async () => (await reports())['v2-a:background_popup_consistent'] && (await reports())['v2-b:background_popup_peer']);

    // Phase 5c: exercise the foreground target=_blank/window.open pipeline. The new
    // shared identity, cloud selection, local active WebContentsView, address
    // bar and actual document must move as one unit. Repeated switching catches
    // the field failure where the URL/chip changed but the previous native view
    // stayed attached. The peer only receives metadata and must not request it.
    if (executorId === 'v2-a') {
      const source = await sharedWindow(sharedTabId);
      await clickInPage(source.win.view.webContents, '#popup-link');
      let popup;
      await until(async () => {
        const state = await cmd('get_state');
        const row = state.tabs.find(t => t.sharedTabId && t.url === base + '/popup-blue');
        if (!row) return false;
        popup = { state, tab: row, win: browser.probeWindows.get(row.id) };
        return popup.win?.view.webContents.getURL() === base + '/popup-blue';
      });
      const popupSharedId = popup.tab.sharedTabId;
      const assertPresented = async (expectedSharedId, marker, expectedUrl) => {
        await until(async () => {
          const current = await sharedWindow(expectedSharedId);
          const selected = await js(`!!document.querySelector('[data-cobrowser-tab="${expectedSharedId}"].is-active')`);
          return !!current && current.state.activeId === current.tab.id && selected &&
            current.win.view.getVisible() && shell.contentView.children.includes(current.win.view);
        });
        const current = await sharedWindow(expectedSharedId);
        assert.equal(current.win.view.webContents.getURL(), expectedUrl);
        assert.equal(await current.win.view.webContents.executeJavaScript(`!!document.querySelector(${JSON.stringify(marker)})`), true);
        assert.equal(await addressBar(), expectedUrl);
      };
      await assertPresented(popupSharedId, '#popup-blue', base + '/popup-blue');
      // The coordinator still withholds the selection inbox and serves the
      // previous selection from GET here. The authoritative `/open` response
      // alone must already align chip, address, active id and visible guest.
      await report('popup_response_consistent', popupSharedId, { popup_url: base + '/popup-blue' });
      for (const [id, marker, url] of [
        [sharedTabId, '#route2', base + '/article/2/view'],
        [popupSharedId, '#popup-blue', base + '/popup-blue'],
        [sharedTabId, '#route2', base + '/article/2/view'],
      ]) {
        await js(`document.querySelector('[data-cobrowser-tab="${id}"]').click()`);
        await assertPresented(id, marker, url);
      }
      await wait(500);
      assert.equal(await js("document.querySelectorAll('.browser-tab-agent-dot').length"), 0,
        'popup claim and user switching leave no permanent blue agent indicator');
      await report('popup_switching', sharedTabId, { popup_shared_tab_id: popupSharedId, popup_url: base + '/popup-blue' });
    } else {
      await until(async () => (await reports())['v2-a:popup_switching']);
      await until(() => js("document.querySelectorAll('.browser-tab--shared').length === 4"));
      assert.equal(siteRequests.some(url => url.endsWith('/popup-blue')), false,
        'metadata-only peer never requests or materializes the popup website');
      const popupId = (await reports())['v2-a:popup_switching'].popup_shared_tab_id;
      assert.equal((await cmd('get_state')).tabs.some(t => t.sharedTabId === popupId), false);
      await report('popup_peer_metadata', sharedTabId, { siteRequests: siteRequests.length });
    }
    await until(async () => (await reports())['v2-a:popup_switching'] && (await reports())['v2-b:popup_peer_metadata']);

    // Per-tab audio belongs to this executor's live WebContents, even though
    // the rail identity is shared. Cover background playback, two simultaneous
    // tabs, stop transitions, and a peer playing the same shared identity.
    if (executorId === 'v2-a') {
      const source = await sharedWindow(sharedTabId);
      const popupId = (await reports())['v2-a:popup_switching'].popup_shared_tab_id;
      const popup = await sharedWindow(popupId);
      await source.win.view.webContents.executeJavaScript('startTone()', true);
      await until(async () => (await cmd('get_state')).tabs.find(t => t.sharedTabId === sharedTabId)?.audible === true);
      await source.win.view.webContents.executeJavaScript('pauseTone()');
      await until(async () => (await cmd('get_state')).tabs.find(t => t.sharedTabId === sharedTabId)?.audible === false);
      await source.win.view.webContents.executeJavaScript('resumeTone()', true);
      await until(async () => (await cmd('get_state')).tabs.find(t => t.sharedTabId === sharedTabId)?.audible === true);
      browser.setDictationMuted(true);
      await until(() => js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible[aria-label="听写期间暂时静音"]')`));
      browser.setDictationMuted(false);
      await until(async () => (await cmd('get_state')).tabs.find(t => t.sharedTabId === sharedTabId)?.audible === true);
      await js(`document.querySelector('[data-cobrowser-tab="${popupId}"]').click()`);
      await until(() => js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible[aria-label="正在播放声音"]')`));
      await popup.win.view.webContents.executeJavaScript('startTone()', true);
      await until(() => js("document.querySelectorAll('.browser-tab--shared .browser-tab-audible[aria-label=\"正在播放声音\"]').length===2"));
      await report('audio_both_local', sharedTabId, { popup_shared_tab_id: popupId });
      await until(async () => (await reports())['v2-b:audio_local_peer']);
      await source.win.view.webContents.executeJavaScript('stopTone()');
      await popup.win.view.webContents.executeJavaScript('stopTone()');
      await until(() => js("document.querySelectorAll('.browser-tab--shared .browser-tab-audible').length===0"));
      assert.equal((await cmd('get_state')).tabs.some(t => t.audible), false);
      await js(`document.querySelector('[data-cobrowser-tab="${sharedTabId}"]').click()`);
      await until(() => js(`document.querySelector('[data-cobrowser-tab="${sharedTabId}"]')?.classList.contains('is-active')===true`));
      await report('audio_peer_not_local', sharedTabId);
    } else {
      await until(async () => (await reports())['v2-a:audio_both_local']);
      const source = await sharedWindow(sharedTabId);
      await source.win.view.webContents.executeJavaScript('startTone()', true);
      await until(() => js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible[aria-label="正在播放声音"]')`));
      await report('audio_local_peer', sharedTabId);
      await until(async () => (await reports())['v2-a:audio_peer_not_local']);
      assert.equal(await js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible')`), true,
        'peer playback remains visible only on the peer that owns the audible WebContents');
      await source.win.view.webContents.executeJavaScript('stopTone()');
      await until(() => js("document.querySelectorAll('.browser-tab--shared .browser-tab-audible').length===0"));
    }

    if (executorId === 'v2-a') {
      const cur = await sharedWindow(sharedTabId);
      await clickInPage(cur.win.view.webContents, '#sensitive-link');
      await until(async () => cur.win.view.webContents.getURL().includes('/oauth/callback?code=SECRET_OAUTH_CODE'));
      await cur.win.view.webContents.executeJavaScript("localStorage.setItem('device_session','only-v2-a-logged-in'); true");
      await wait(500);
      await report('oauth', sharedTabId, { url: cur.win.view.webContents.getURL() });
      await until(async () => (await reports())['v2-b:oauth_checked']);
    } else {
      await until(async () => (await reports())['v2-a:oauth']);
      await wait(400);
      const cur = await sharedWindow(sharedTabId);
      assert.equal(cur.win.view.webContents.getURL(), base + '/article/2/view', 'sensitive OAuth callback never synced to B');
      assert.equal(await cur.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), 'only-v2-b');
      await report('oauth_checked', sharedTabId, { url: cur.win.view.webContents.getURL() });
    }

    // Phase 6: Local-only close on A does not affect B, updates A's address bar to new peer URL,
    // and is not reopened by stale list, late pre-close sharedtab.open, or peer navigation;
    // explicit "在本机打开" reopens A at latest URL with A's login intact.
    if (executorId === 'v2-a') {
      const closingSource = await sharedWindow(sharedTabId);
      await closingSource.win.view.webContents.executeJavaScript('startTone()', true);
      await until(() => js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible[aria-label="正在播放声音"]')`));
      await js(`(()=>{const target=document.querySelector('[data-cobrowser-tab].is-active');target.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:40,button:2}));return true})()`);
      await until(() => js(`!!document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn')`));
      await js(`document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn').click()`);
      await until(() => js(`!!document.querySelector('#cobrowser-tab-close-submenu .cobrowser-instance-close-row__button[aria-label^="关闭 本机（"]')`));
      await js(`document.querySelector('#cobrowser-tab-close-submenu .cobrowser-instance-close-row__button[aria-label^="关闭 本机（"]').click()`);
      await until(async () => !(await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId));
      await until(() => js("!!document.querySelector('.cobrowser-shared-choice') && [...document.querySelectorAll('.cobrowser-shared-choice__actions button')].some(b=>b.textContent.trim()==='本机打开')"));
      assert.equal(await js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible')`), false,
        'closing an audible local entity removes its per-tab speaker immediately');
      await until(async () => (await addressBar()) === base + '/destination?after-close=1');
      await wait(1800); // stale list, selection, canonical change and queued open all settle
      assert.equal((await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId), false, 'late events and new URL do not resurrect A');
      await report('closed', sharedTabId, { tabs: (await cmd('get_state')).tabs.length, address: await addressBar() });
      await until(async () => (await reports())['v2-b:unaffected']);
      await js(`[...document.querySelectorAll('.cobrowser-shared-choice__actions button')].find(el=>el.textContent.trim()==='本机打开').click()`);
      await until(async () => {
        const cur = await sharedWindow(sharedTabId);
        return !!cur && cur.win?.view.webContents.getURL() === base + '/destination?after-close=1';
      });
      const reopened = await sharedWindow(sharedTabId);
      assert.equal(await reopened.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), 'only-v2-a-logged-in');
      assert.equal(await js(`!!document.querySelector('[data-cobrowser-tab="${sharedTabId}"] .browser-tab-audible')`), false,
        'a restored entity does not inherit audio state from the closed WebContents');
    } else {
      await until(async () => (await reports())['v2-a:closed']);
      await until(async () => {
        const cur = await sharedWindow(sharedTabId);
        return !!cur && cur.win?.view.webContents.getURL() === base + '/destination?after-close=1';
      });
      assert.equal((await cmd('get_state')).tabs.filter(t => t.sharedTabId === sharedTabId).length, 1);
      const stillB = await sharedWindow(sharedTabId);
      assert.equal(await stillB.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), 'only-v2-b');
      // Phase 7: Simulate process-local WebContentsView loss for B's durable instance (without
      // local-only close) and verify durable restore re-materializes it automatically.
      const beforeRestoreId = stillB.tab.id;
      browser.destroyAll();
      await until(async () => !(await cmd('get_state')).tabs.some(t => t.sharedTabId === sharedTabId));
      await until(async () => {
        const cur = await sharedWindow(sharedTabId);
        return !!cur && cur.win?.view.webContents.getURL() === base + '/destination?after-close=1';
      });
      const restoredB = await sharedWindow(sharedTabId);
      assert.equal(await restoredB.win.view.webContents.executeJavaScript("localStorage.getItem('device_session')"), 'only-v2-b');
      await report('unaffected', sharedTabId, { tabs: (await cmd('get_state')).tabs.length, restoredFrom: beforeRestoreId });
      await until(async () => (await reports())['v2-a:final']);
    }
    const finalState = await cmd('get_state');
    const finalTab = finalState.tabs.find(t => t.sharedTabId === sharedTabId);
    assert.ok(finalTab);
    assert.equal(browser.probeWindows.get(finalTab.id).view.webContents.getURL(), base + '/destination?after-close=1');
    await report('final', sharedTabId, { url: base + '/destination?after-close=1', tabs: finalState.tabs.length });
    console.log(JSON.stringify({ v2: true, device: executorId, sharedTabId,
      url: base + '/destination?after-close=1', tabs: finalState.tabs.length }));
    browser.destroyAll();
    await presentationDiagnostics.flush();
    await verifyPresentationDiagnostics(executorId === 'v2-a');
    const diagnosticStatus = presentationDiagnostics.status();
    assert.deepEqual({ enabled: diagnosticStatus.enabled, pending: diagnosticStatus.pending,
      timer: diagnosticStatus.timer, expiry: diagnosticStatus.expiry },
    { enabled: false, pending: 0, timer: false, expiry: false }, 'diagnostics stop without live resources');
    shell.destroy(); await wait(100); app.exit(0); return;
  }
  if (process.env.PROBE_RESTORE) {
    await until(()=>js(`!!document.querySelector('[data-cobrowser-tab="${ghostId}"]')`));
    assert.equal(browser.probeWindows.has('win-eeeeeeeeeeeeeeee'),false);
    await js(`document.querySelector('[data-cobrowser-tab="${ghostId}"]').click()`);
    await until(()=>js(`document.querySelector('[data-cobrowser-tab="${ghostId}"]').classList.contains('is-active')`));
    const snapshots=[];
    for(let i=0;i<15;i++){
      snapshots.push(await js(`(()=>{const t=document.querySelector('[data-cobrowser-tab="${ghostId}"]');return{active:t.classList.contains('is-active'),title:t.querySelector('.browser-tab-label').textContent,icon:t.querySelector('[data-icon-state]').dataset.iconState,address:document.querySelector('.browser-address-input')?.value}})()`));await wait(40);
    }
    console.log('restore snapshots',JSON.stringify(snapshots));
    assert.ok(snapshots.every(s=>s.active&&s.title==='Saved site title'&&s.icon==='loading'));
    assert.ok(snapshots.every(s=>!s.address?.includes('about:blank')));
    fs.writeFileSync(path.join(profile,'restoring.png'),(await shell.webContents.capturePage()).toPNG());
    await until(()=>js(`document.querySelector('[data-cobrowser-tab="${ghostId}"] [data-icon-state]')?.dataset.iconState==='favicon'`));
    assert.equal(browser.probeWindows.get('win-eeeeeeeeeeeeeeee').view.webContents.getURL(),base+'/with-icon-restored');
    fs.writeFileSync(path.join(profile,'restored.png'),(await shell.webContents.capturePage()).toPNG());
    console.log(JSON.stringify({restoreUI:true,profile,snapshots}));
    browser.destroyAll();shell.destroy();server.close();app.exit(0);return;
  }
  if (process.env.PROBE_ICONS) {
    const out = path.join(profile, 'screenshots'); fs.mkdirSync(out);
    await cmd('navigate', { new_tab:true, url:base+'/with-icon' });
    await until(async()=> (await cmd('get_state')).tabs.some(t=>t.faviconUrls?.length));
    const tab = (await cmd('get_state')).tabs.find(t=>t.faviconUrls?.length);
    const page = browser.probeWindows.get(tab.id).view.webContents;
    assert.ok(tab.faviconUrls[0].includes('large'), 'largest decoded favicon first');
    const iconState = () => js("document.querySelector('[data-cobrowser-tab].is-active [data-icon-state]')?.dataset.iconState");
    const shot = async name => { await wait(80); fs.writeFileSync(path.join(out,name+'.png'), (await shell.webContents.capturePage()).toPNG()); };
    await page.loadURL(base+'/with-fallback');
    await until(async()=>{
      const urls=(await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls;
      return urls.some(u=>u.includes('icon-broken'))&&urls.some(u=>u.includes('icon-large'));
    });
    await until(()=>js("document.querySelector('.is-active .cobrowser-tab-site-image img')?.dataset.iconUrl.includes('icon-large')"));
    await page.loadURL(base+'/with-data-icon');
    await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls.some(u=>u.startsWith('data:image/svg+xml,')));
    await until(async()=>await iconState()==='favicon');
    await page.loadURL(base+'/with-icon');
    await until(async()=>await iconState()==='favicon');
    for (const theme of ['light','dark']) {
      nativeTheme.themeSource=theme;
      await js(`document.documentElement.setAttribute('data-theme','${theme}')`);
      await until(async()=>await iconState()==='favicon'); await shot(theme+'-favicon');
      page.reload();
      await until(async()=>await iconState()==='loading-icon'); await shot(theme+'-loading-icon');
      const geometry = await js(`(()=>{const el=document.querySelector('.is-active .cobrowser-tab-site-icon');const img=el.querySelector('.cobrowser-tab-site-image');const ring=el.querySelector('.cobrowser-tab-loading-ring');return {box:el.getBoundingClientRect().width,ring:ring.offsetWidth,image:img.getBoundingClientRect().width,radius:getComputedStyle(img).borderRadius}})()`);
      assert.equal(geometry.box,16); assert.equal(geometry.ring,16); assert.ok(Math.abs(geometry.image-11.2)<.1); assert.equal(geometry.radius,'50%');
      await until(async()=>await iconState()==='favicon');
      // Fetch and iframe navigation must not start the top-level spinner.
      await page.executeJavaScript(`void fetch('/slow-fetch');const f=document.createElement('iframe');f.src='/slow-frame';document.body.append(f)`);
      for(let i=0;i<8;i++){ await wait(100);assert.equal((await cmd('get_state')).tabs.find(t=>t.id===tab.id).loading,false); }
      // Cross-origin navigation clears the old site's image immediately.
      void page.loadURL(base.replace('127.0.0.1','localhost')+'/no-icon').catch(()=>{});
      await until(async()=>await iconState()==='loading'); await shot(theme+'-loading');
      await until(async()=>await iconState()==='default'); await shot(theme+'-default');
      void page.loadURL(base+'/with-icon').catch(()=>{});
      await until(async()=>await iconState()==='favicon');
    }
    // The shell has a separate session: simulate a URL that decoded on the page
    // but cannot be fetched by the tab strip, and verify the next candidate wins.
    await shell.webContents.session.clearCache();
    require('../main/siteIconAssets').clearAssetCache();
    shell.webContents.send('browser:iconVariants');
    let blockedIcons=0;
    require('../main/cobrowserSession').getBrowserSession().webRequest.onBeforeRequest({urls:[base+'/icon-large.svg*']}, (_d, done)=>{blockedIcons++;done({cancel:true});});
    await page.loadURL(base.replace('127.0.0.1','localhost')+'/no-icon');
    await page.loadURL(base+'/with-icon');
    await wait(600);
    // Chromium may report only its preferred URL. Exercise the multi-candidate
    // event contract explicitly, with the smaller URL first to test ranking too.
    page.emit('page-favicon-updated', {}, [base+'/icon-small.svg?shell-failure=1',base+'/icon-large.svg?shell-failure=1']);
    await until(async()=> {
      const urls=(await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls;
      return urls.length>=2&&urls.slice(0,2).every(url=>url.includes('shell-failure'));
    });
    try { await until(()=>js("document.querySelector('.is-active .cobrowser-tab-site-image img')?.dataset.iconUrl.includes('icon-small')")); }
    catch(e){console.log('fallback-debug', {blockedIcons,tab:(await cmd('get_state')).tabs.find(t=>t.id===tab.id),ui:await js("document.querySelector('[data-cobrowser-tab].is-active').outerHTML")});throw e;}
    assert.equal(await js("/Not Found|internal error/.test(document.body.innerText)"),false);
    assert.ok(blockedIcons > 0);
    require('../main/cobrowserSession').getBrowserSession().webRequest.onBeforeRequest({urls:[base+'/icon-*']}, (_d,done)=>done({cancel:true}));
    require('../main/siteIconAssets').clearAssetCache();
    shell.webContents.send('browser:iconVariants');
    page.emit('page-favicon-updated', {}, [base+'/icon-small.svg?all-fail=1',base+'/icon-large.svg?all-fail=1']);
    await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls[0]?.includes('all-fail'));
    await until(async()=>await iconState()==='default');
    require('../main/cobrowserSession').getBrowserSession().webRequest.onBeforeRequest(null);
    void page.loadURL(base+'/no-icon?stop').catch(()=>{});
    await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===tab.id).loading);
    page.stop();
    await until(async()=> !(await cmd('get_state')).tabs.find(t=>t.id===tab.id).loading);
    assert.equal((await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls.length,0);
    if (process.env.PROBE_REAL_SITES) {
      for(const url of ['https://www.bilibili.com','https://github.com','about:blank']) {
        const states=[];const timer=setInterval(()=>{const w=browser.probeWindows.get(tab.id);states.push({loading:w.documentLoading,icons:w.faviconUrls,url:w.url})},100);
        await Promise.race([page.loadURL(url).catch(e=>console.log('site load',url,e.message)),wait(40000)]);
        await wait(2800);clearInterval(timer);
        await shot('real-'+new URL(url).hostname.replaceAll('.','-'));
        console.log(JSON.stringify({url,states}));
        if(url.includes('bilibili') && browser.probeWindows.get(tab.id).faviconUrls?.length) {
          for (const theme of ['light','dark']) {
            nativeTheme.themeSource=theme;await js(`document.documentElement.setAttribute('data-theme','${theme}')`);
            page.reload();await until(async()=>await iconState()==='loading-icon');await shot(theme+'-bilibili-loading-icon');
            await Promise.race([until(async()=>await iconState()==='favicon'),wait(10000)]);
            await shot(theme+'-bilibili-favicon');
          }
        }
        page.stop();
      }
    }
    console.log(JSON.stringify({icons:true,profile,out,checks:['16px ring / 11.2px circular inset','largest decoded candidate','XHR and iframe excluded','failed candidate fallback','all failed default','stop clears loading','cross-document icon reset']}));
    browser.destroyAll();shell.destroy();server.close();app.exit(0);return;
  }
  if (process.env.PROBE_CLOSE) {
    await wait(500);
    for (let i = 0; i < 6; i++) await cmd('navigate', { new_tab: true, url: base + '/close-' + i });
    await wait(3000);
    const runs = [];
    for (let i = 0; i < 5; i++) {
      await cmd('tab.activate', { id: (await cmd('get_state')).tabs.at(-1).id }); await wait(100);
      const state = await cmd('get_state');
      const old = browser.probeWindows.get(state.activeId);
      const order = await js("[...document.querySelectorAll('[data-cobrowser-tab]')].map(e=>e.dataset.cobrowserTab)");
      const index = order.indexOf(state.tabs.find(t=>t.id===old.id).globalId);
      const nextId = state.tabs.find(t=>t.globalId === order[index > 0 ? index-1 : index+1]).id;
      const next = browser.probeWindows.get(nextId);
      const timing = {};
      old.view.webContents.once('destroyed', () => { timing.destroyed = Date.now(); });
      const timer = setInterval(() => {
        if (!shell.contentView.children.includes(old.view)) timing.detached ||= Date.now();
        if (shell.contentView.children.includes(next.view) && next.view.getVisible()) timing.attached ||= Date.now();
      }, 1);
      const clicked = await js(`(()=>{window.closeTiming={};const sel='[data-cobrowser-tab="${state.tabs.find(t=>t.id===old.id).globalId}"]';
        window.closeObserver=new MutationObserver(()=>{const el=document.querySelector(sel);if(!el||el.classList.contains('browser-tab--closing'))closeTiming.removed ||= Date.now()});closeObserver.observe(document.body,{subtree:true,childList:true,attributes:true});const at=Date.now();document.querySelector(sel+' .browser-tab-close').click();return at})()`);
      await until(() => !!timing.destroyed);
      await wait(250); clearInterval(timer);
      const ui = await js('closeObserver.disconnect();closeTiming');
      runs.push(Object.fromEntries(Object.entries({ removed: ui.removed, ...timing }).map(([k,v])=>[k,v-clicked])));
    }
    console.log(JSON.stringify({ close: true, runs, profile }));
    fs.writeFileSync(path.join(profile, 'close-timings.json'), JSON.stringify(runs, null, 2));
    if (process.env.PROBE_CLOSE !== 'baseline') for (const r of runs) { assert.ok(r.attached<=50); assert.ok(r.detached<=50); }
    if (process.env.PROBE_CLOSE !== 'baseline') {
      // Metadata rejection restores the same WebContents, including unsaved state.
      const original = browser.probeWindows.get((await cmd('get_state')).activeId);
      await original.view.webContents.executeJavaScript('window.unsavedProbe="keep-me"');
      rejectNextClose = true;
      await js("document.querySelector('[data-cobrowser-tab].is-active .browser-tab-close').click()");
      await wait(1000);
      assert.equal(original.view.webContents.isDestroyed(), false);
      assert.ok(shell.contentView.children.includes(original.view) && original.view.getVisible());
      assert.equal(await original.view.webContents.executeJavaScript('window.unsavedProbe'), 'keep-me');
      // Five closes in one turn, while earlier close requests remain in flight.
      for (let i=0;i<5;i++) await cmd('navigate', {new_tab:true,url:base+'/burst-close-'+i});
      await wait(3000);
      const before = (await cmd('get_state')).tabs.length;
      const valid = [];
      const sampler = setInterval(()=>valid.push([...browser.probeWindows.values()].some(w=>shell.contentView.children.includes(w.view)&&w.view.getVisible())),2);
      await js("[...document.querySelectorAll('[data-cobrowser-tab]:not(.browser-tab--closing) .browser-tab-close')].slice(-5).reverse().forEach(e=>e.click())");
      await wait(1100); clearInterval(sampler);
      assert.equal((await cmd('get_state')).tabs.length, before-5);
      assert.ok(valid.length && valid.every(Boolean), 'rapid closes always retain visible content');
      // Close all but the last via UI, then check the last page detaches immediately.
      while ((await cmd('get_state')).tabs.length > 1) {
        await js("document.querySelector('[data-cobrowser-tab].is-active .browser-tab-close').click()"); await wait(850);
      }
      const last = browser.probeWindows.get((await cmd('get_state')).activeId);
      const started = Date.now();
      await js("document.querySelector('[data-cobrowser-tab].is-active .browser-tab-close').click()");
      for(let i=0;i<50 && shell.contentView.children.includes(last.view);i++) await wait(1);
      assert.ok(Date.now()-started<=50 && !shell.contentView.children.includes(last.view), 'last tab leaves background immediately');
      await wait(900);
      assert.equal((await cmd('get_state')).activeId, null);
      assert.equal((await cmd('get_state')).tabs.length, 0);
      console.log(JSON.stringify({ closeRegression: true, rapidCloseSamples: valid.length, rollbackPreservedState:true, lastTab:true }));
    }
    browser.destroyAll(); shell.destroy(); server.close(); await wait(300); app.exit(0); return;
  }
  if (process.env.PROBE_PLUS) {
    await wait(500); // device capabilities/identity hydration is not part of a '+' click
    const runs = [];
    let current;
    const send = shell.webContents.send.bind(shell.webContents);
    shell.webContents.send = (channel, payload) => {
      if (channel === 'browser:state' && current) {
        const tab = payload.tabs.find(t => !current.ids.includes(t.id));
        if (tab && !current.created) {
          const win = browser.probeWindows.get(tab.id);
          current.created = win.createdAt; current.id = tab.id;
          current.attached = shell.contentView.children.includes(win.view) && win.view.getVisible() ? Date.now() : null;
          const timing = current;
          win.view.webContents.on('did-finish-load', () => {
            if (win.view.webContents.getURL().endsWith('/cobrowser-home.html')) timing.homeReady ||= Date.now();
          });
        }
      }
      return send(channel, payload);
    };
    for (let i = 0; i < 5; i++) {
      const st = await cmd('get_state');
      current = { ids: st.tabs.map(t => t.id), contents: webContents.getAllWebContents().map(w => w.id) };
      current.clicked = await js(`(()=>{window.plusTiming={};const ids=new Set([...document.querySelectorAll('[data-cobrowser-tab]')].map(e=>e.dataset.cobrowserTab));
        window.plusObserver=new MutationObserver(()=>{const tab=[...document.querySelectorAll('[data-cobrowser-tab]')].find(e=>!ids.has(e.dataset.cobrowserTab));
          if(tab){plusTiming.shown ||= Date.now();if(tab.classList.contains('is-active'))plusTiming.active ||= Date.now()}});
        plusObserver.observe(document.body,{subtree:true,attributes:true,childList:true});const at=Date.now();document.querySelector('.browser-tab-new').click();return at})()`);
      await until(() => js('!!plusTiming.active')).catch(async e => { console.log(JSON.stringify({ current, events, state: await cmd('get_state'), ui: await js('({timing:plusTiming,text:document.body.innerText})') })); throw e; });
      await wait(750);
      const ui = await js('plusObserver.disconnect();plusTiming');
      const ack = events.find(e => e.event === 'open-ack' && e.at >= current.clicked);
      runs.push({ created: current.created-current.clicked, shown: ui.shown-current.clicked, active: ui.active-current.clicked,
        attached: current.attached == null ? null : current.attached-current.clicked, homeReady: current.homeReady-current.clicked, ack: ack?.at-current.clicked });
    }
    for (const r of runs) for (const k of ['created', 'shown', 'active', 'attached']) assert.ok(r[k] != null && r[k] <= 100, `${k}: ${r[k]}ms`);
    const count = (await cmd('get_state')).tabs.length;
    await js(`window.burstSamples=[];window.burstObserver=new MutationObserver(()=>burstSamples.push({count:document.querySelectorAll('[data-cobrowser-tab]').length,selected:document.querySelectorAll('[data-cobrowser-tab].is-active').length}));burstObserver.observe(document.body,{subtree:true,childList:true,attributes:true});for(let i=0;i<5;i++)document.querySelector('.browser-tab-new').click()`);
    await until(async () => (await cmd('get_state')).tabs.length === count + 5);
    await wait(900);
    const burst = await js('burstObserver.disconnect();burstSamples');
    assert.ok(burst.every(s => s.count >= count && s.selected === 1));
    assert.equal(await js("document.querySelectorAll('[data-cobrowser-tab]').length"), count + 5);
    const final = await cmd('get_state');
    const active = browser.probeWindows.get(final.activeId);
    assert.ok(shell.contentView.children.includes(active.view) && active.view.getVisible());
    assert.equal(active.view.webContents.getBackgroundThrottling(), false);
    shell.contentView.removeChildView(active.view);
    await cmd('tab.activate', { id: active.id });
    assert.ok(shell.contentView.children.includes(active.view) && active.view.getVisible(), 'newtab heals real detachment');
    // Close while /open is pending; publication must not resurrect the page.
    const pending = await cmd('tab.new', { localFirst: true, url: 'flops://newtab' });
    await cmd('tab.close', { id: pending.id });
    await wait(900);
    assert.ok(!records.has(pending.id));
    assert.ok(!browser.probeWindows.has(pending.id));
    rejectNextOpen = true;
    const retry = await cmd('tab.new', { localFirst: true, url: 'flops://newtab' });
    await wait(700);
    assert.equal(browser.probeWindows.get(retry.id)._syncedAt, 0);
    assert.equal(await js(`!!document.querySelector('[data-cobrowser-tab="${retry.id}"].is-active')`), true);
    await until(() => browser.probeWindows.get(retry.id)._syncedAt > 0);
    assert.ok(records.has(retry.id), 'retry retains original identity');
    const beforeLegacy = records.size;
    legacyNextOpen = true;
    const legacy = await cmd('tab.new', { localFirst: true, url: 'flops://newtab' });
    await until(() => browser.probeWindows.get(legacy.id)._metaSyncError?.includes('更新服务端'));
    assert.equal(records.size, beforeLegacy, 'old-server foreign identity cleaned');
    await cmd('tab.close', { id: legacy.id });
    fs.writeFileSync(path.join(profile, 'plus-timings.json'), JSON.stringify({ runs, burst }, null, 2));
    console.log(JSON.stringify({ plus: true, runs, median: Object.fromEntries(Object.keys(runs[0]).map(k=>[k,runs.map(r=>r[k]).sort((a,b)=>a-b)[2]])), profile }));
    browser.destroyAll(); shell.destroy(); server.close(); await wait(300); app.exit(0); return;
  }
  await until(() => webContents.getAllWebContents().some(w => w.getURL().endsWith('/cobrowser-home.html')));
  const home = webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-home.html'));
  assert.ok(home);
  await until(() => home.executeJavaScript("!!document.querySelector('.bookmark')"));
  await js(`window.samples=[]; window.sample=()=>{const tabs=[...document.querySelectorAll('[data-cobrowser-tab]')];samples.push({at:Date.now(),count:tabs.length,selected:tabs.filter(t=>t.classList.contains('is-active')).length})};
    window.observer=new MutationObserver(sample);observer.observe(document.querySelector('.browser-tabs')||document.body,{subtree:true,childList:true,attributes:true}); window.sampler=setInterval(sample,10);sample()`);
  // Five clicks queued within one event turn, before native destruction.
  await home.executeJavaScript("for(let i=0;i<5;i++) document.querySelector('.bookmark').click()").catch(() => {});
  await wait(16500); // include the 15s meta poll, not only the publication ACK
  const samples = await js('clearInterval(sampler);observer.disconnect();samples');
  const gaps = samples.filter(s => !s.count || !s.selected);
  const state = await cmd('get_state');
  assert.equal(state.tabs.length, 1, 'rapid clicks create only one replacement');
  assert.equal(state.tabs[0].url, base + '/destination');
  assert.equal(state.activeId, state.tabs[0].id);
  fs.writeFileSync(path.join(profile, 'continuity.json'), JSON.stringify({ events, samples, gaps }, null, 2));
  if (process.env.PROBE_PUBLIC_CMDCLICK !== '1') {
    fs.writeFileSync(path.join(profile, 'tabs.png'), (await shell.webContents.capturePage()).toPNG());
  }
  console.log(JSON.stringify({ oldPublication: process.env.PROBE_OLD_PUBLICATION === '1', samples: samples.length,
    gaps: gaps.length, firstGap: gaps[0], lastGap: gaps.at(-1), tabs: state.tabs.length, profile, events }));
  if (process.env.PROBE_OLD_PUBLICATION === '1') assert.ok(gaps.length, 'reproduces original race');
  else assert.equal(gaps.length, 0, 'every DOM mutation and 10ms sample retains a selected tab');
  const page = webContents.getAllWebContents().find(w => w.getURL() === base + '/destination');
  if (process.env.PROBE_PUBLIC_CMDCLICK === '1') {
    const sourceUrl = 'https://flops.xenotech.studio/_dev/browser-test#navigation';
    const backgroundUrl = 'https://flops.xenotech.studio/_dev/browser-test/target.html?visit=background';
    const foregroundUrl = 'https://flops.xenotech.studio/_dev/browser-test/target.html?visit=foreground';
    const modifierKey = process.platform === 'darwin' ? 'Meta' : 'Control';
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
    await page.loadURL(sourceUrl);
    await until(() => page.executeJavaScript("!!document.querySelector('#background-tab-link')"));
    const before = await cmd('get_state');
    const sourceId = before.activeId;
    await cmd('control.setFollow', { follow: true });
    const point = await page.executeJavaScript(`(()=>{const a=document.querySelector('#background-tab-link');a.scrollIntoView({block:'center'});const r=a.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    page.sendInputEvent({ type: 'keyDown', keyCode: modifierKey, modifiers });
    await wait(80);
    page.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1, modifiers });
    page.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1, modifiers });
    await wait(80);
    page.sendInputEvent({ type: 'keyUp', keyCode: modifierKey });
    await wait(3000);
    const after = await cmd('get_state');
    const target = after.tabs.find(t => t.id !== sourceId);
    console.log('PUBLIC_CMDCLICK_STATE', JSON.stringify({ after, windows: [...browser.probeWindows.values()].map(w => ({ id: w.id, url: w.view.webContents.getURL(), visible: w.view.getVisible() })) }));
    assert.ok(target, 'Cmd-click creates a second local entity');
    const source = browser.probeWindows.get(sourceId);
    const background = browser.probeWindows.get(target.id);
    const observed = {
      sourceId, targetId: target.id, activeId: after.activeId,
      sourceUrl: source.view.webContents.getURL(), targetUrl: background.view.webContents.getURL(),
      sourceVisible: source.view.getVisible(), targetVisible: background.view.getVisible(),
      address: await js("document.querySelector('.browser-address-input')?.value || ''"),
      selected: await js("document.querySelector('[data-cobrowser-tab].is-active')?.dataset.cobrowserTab || ''"),
      sourceMarker: await source.view.webContents.executeJavaScript("!!document.querySelector('#background-tab-link')"),
      targetMarker: await background.view.webContents.executeJavaScript("!!document.querySelector('h1') && document.querySelector('h1').textContent.includes('跳转目标页')"),
    };
    console.log('PUBLIC_CMDCLICK', JSON.stringify({ platform: process.platform, modifierKey, ...observed }));
    assert.equal(observed.activeId, sourceId);
    assert.equal(observed.sourceVisible, true);
    assert.equal(observed.targetVisible, false);
    assert.equal(observed.address, sourceUrl);
    assert.equal(observed.sourceMarker, true);
    assert.equal(observed.targetMarker, true);
    await cmd('control.setFollow', { follow: false });
    const known = new Set(after.tabs.map(tab => tab.id));
    const secondPoint = await page.executeJavaScript(`(()=>{const a=document.querySelector('#background-tab-link');a.scrollIntoView({block:'center'});const r=a.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    page.sendInputEvent({ type: 'keyDown', keyCode: modifierKey, modifiers });
    await wait(80);
    page.sendInputEvent({ type: 'mouseDown', ...secondPoint, button: 'left', clickCount: 1, modifiers });
    page.sendInputEvent({ type: 'mouseUp', ...secondPoint, button: 'left', clickCount: 1, modifiers });
    await wait(80);
    page.sendInputEvent({ type: 'keyUp', keyCode: modifierKey });
    let secondBackground;
    await until(async () => {
      const current = await cmd('get_state');
      const row = current.tabs.find(tab => !known.has(tab.id) && tab.url === backgroundUrl);
      secondBackground = row && browser.probeWindows.get(row.id);
      return !!secondBackground && secondBackground.view.webContents.getURL() === backgroundUrl;
    });
    const afterSecond = await cmd('get_state');
    assert.equal(afterSecond.activeId, sourceId, 'background click preserves active id with follow disabled');
    assert.equal(source.view.getVisible(), true);
    assert.equal(secondBackground.view.getVisible(), false);
    assert.equal(await js("document.querySelector('.browser-address-input')?.value || ''"), sourceUrl);

    await cmd('control.setFollow', { follow: true });
    const beforeForeground = new Set(afterSecond.tabs.map(tab => tab.id));
    const foregroundPoint = await page.executeJavaScript(`(()=>{const a=document.querySelector('#foreground-tab-link');a.scrollIntoView({block:'center'});const r=a.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    page.sendInputEvent({ type: 'mouseDown', ...foregroundPoint, button: 'left', clickCount: 1 });
    page.sendInputEvent({ type: 'mouseUp', ...foregroundPoint, button: 'left', clickCount: 1 });
    let foreground;
    await until(async () => {
      const current = await cmd('get_state');
      const row = current.tabs.find(tab => !beforeForeground.has(tab.id) && tab.url === foregroundUrl);
      foreground = row && browser.probeWindows.get(row.id);
      return !!foreground && current.activeId === row.id && foreground.view.webContents.getURL() === foregroundUrl;
    });
    assert.equal(source.view.webContents.getURL(), sourceUrl);
    assert.equal(source.view.getVisible(), false);
    assert.equal(foreground.view.getVisible(), true);
    assert.equal(await js("document.querySelector('.browser-address-input')?.value || ''"), foregroundUrl);
    if (process.env.PROBE_NATIVE_CAPTURE === '1') {
      const stack = shell.contentView.children.map((view, index) => {
        const row = [...browser.probeWindows.values()].find(win => win.view === view);
        return {
          index,
          kind: row ? 'page' : 'chrome-or-shell',
          id: row?.id || '',
          url: row?.view.webContents.getURL() || view.webContents?.getURL?.() || '',
          visible: view.getVisible?.(),
          bounds: view.getBounds?.(),
        };
      });
      console.log('PUBLIC_CMDCLICK_NATIVE_STACK', JSON.stringify(stack));
      console.log('PUBLIC_CMDCLICK_CAPTURE_READY', JSON.stringify({ title: shell.getTitle(), bounds: shell.getBounds() }));
      await wait(30000);
    }
    browser.destroyAll();
    await presentationDiagnostics.flush();
    await verifyPresentationDiagnostics(app.commandLine.hasSwitch('cobrowser-presentation-diagnostics'));
    const diagnosticStatus = presentationDiagnostics.status();
    assert.deepEqual({ enabled: diagnosticStatus.enabled, pending: diagnosticStatus.pending,
      timer: diagnosticStatus.timer, expiry: diagnosticStatus.expiry },
    { enabled: false, pending: 0, timer: false, expiry: false }, 'diagnostics stop without live resources');
    console.log('PASS public normal/background presentation diagnostics', JSON.stringify({ platform: process.platform, modifierKey }));
    shell.destroy(); server.close(); await wait(300); app.exit(0); return;
  }
  const point = await page.executeJavaScript(`(()=>{const a=document.createElement('a');a.href='/cmd-click';a.textContent='Open';document.body.prepend(a);const r=a.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  page.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1, modifiers: ['meta'] });
  page.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1, modifiers: ['meta'] });
  await until(async () => (await cmd('get_state')).tabs.length === 2);
  assert.equal(page.getURL(), base + '/destination', 'Cmd click leaves source unchanged');
  assert.equal(await page.executeJavaScript("window.open('/popup') !== null"), true);
  await until(async () => (await cmd('get_state')).tabs.length === 3);
  assert.equal(page.getURL(), base + '/destination');
  await until(async () => (await cmd('get_state')).tabs.every(t => !t.loading && t.url.startsWith(base)));
  console.log('PASS Cmd+click and window.open non-null, source unchanged');
  browser.destroyAll(); shell.destroy(); server.close(); await wait(300); app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
