// Real React pane/native views; isolated HTTP meta with deliberately delayed ACK.
// electron scripts/test-cobrowser-newtab-tab-continuity.js --user-data-dir=/tmp/flops-probe-<uuid>
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
Object.defineProperty(app, 'isPackaged', { value: true });
const root = path.resolve(__dirname, '..');
const Module = require('node:module');
const moduleFile = path.join(root, 'main/browserView.js');
const probeModule = new Module(moduleFile, module);
probeModule.filename = moduleFile; probeModule.paths = Module._nodeModulePaths(path.dirname(moduleFile));
probeModule._compile(fs.readFileSync(moduleFile, 'utf8') + '\nmodule.exports.probeWindows = windows;', moduleFile);
const browser = probeModule.exports;
const cid = 'bookmark-ui-probe', ctx = { origin: 'user', conversationId: cid };
const cmd = (command, args = {}) => browser.execCommand(command, args, ctx);
const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 150; i++) { if (await fn()) return; await wait(50); } throw Error('timeout'); }
ipcMain.on('localSettings:hydrate', e => { e.returnValue = {}; });
for (const [channel, value] of Object.entries({ 'app:getVersion': 'probe', 'core:settings:getCobrowserZoom': 1,
  'core:settings:getCobrowserWebApiGrants': [], 'core:settings:getCobrowserTrustedInsecureOrigins': [],
  'core:settings:getCobrowserDevtoolsEnhanced': false })) ipcMain.handle(channel, () => value);
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 120000).unref();
let shell, server, base, serial = 0;
let rejectNextOpen = false, legacyNextOpen = false;
const records = new Map(), events = [];
app.whenReady().then(async () => {
  server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') { res.end(); return; }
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
  const config = require('../config/webpack.config');
  await new Promise((resolve, reject) => require('webpack')({ ...config, mode: 'development',
    entry: path.join(__dirname, 'fixtures/bookmark-pane.jsx'), plugins: [], output: { path: profile, filename: 'pane.js' },
  }, (err, stats) => err || stats.hasErrors() ? reject(err || Error(stats.toString())) : resolve()));
  fs.writeFileSync(path.join(profile, 'pane.html'), `<meta charset="utf-8"><div id="root"></div><script>window.__gapBase=${JSON.stringify(base)}</script><script src="pane.js"></script>`);
  shell = new BrowserWindow({ show: false, width: 1100, height: 650, webPreferences: {
    preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  browser.configure({ getMainWindow: () => shell, app, appRoot: root }); browser.registerIpcHandlers(ipcMain);
  // A/B: omit the new ACK field to exercise the original renderer predicate.
  if (process.env.PROBE_OLD_PUBLICATION === '1') {
    const send = shell.webContents.send.bind(shell.webContents);
    shell.webContents.send = (channel, payload) => {
      if (channel === 'browser:state') payload = { ...payload, tabs: payload.tabs.map(({ metaSyncedAt, ...tab }) => tab) };
      return send(channel, payload);
    };
  }
  await cmd('env.identify', { executorId: cid, serverBaseUrl: base, accessToken: 'isolated' });
  await cmd('tab.new');
  await shell.loadFile(path.join(profile, 'pane.html')); shell.showInactive();
  const js = code => shell.webContents.executeJavaScript(code);
  await until(() => js("document.querySelector('[data-cobrowser-tab].is-active') !== null"));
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
  fs.writeFileSync(path.join(profile, 'tabs.png'), (await shell.webContents.capturePage()).toPNG());
  console.log(JSON.stringify({ oldPublication: process.env.PROBE_OLD_PUBLICATION === '1', samples: samples.length,
    gaps: gaps.length, firstGap: gaps[0], lastGap: gaps.at(-1), tabs: state.tabs.length, profile, events }));
  if (process.env.PROBE_OLD_PUBLICATION === '1') assert.ok(gaps.length, 'reproduces original race');
  else assert.equal(gaps.length, 0, 'every DOM mutation and 10ms sample retains a selected tab');
  const page = webContents.getAllWebContents().find(w => w.getURL() === base + '/destination');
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
