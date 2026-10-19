// Real React pane/native views; isolated HTTP meta with deliberately delayed ACK.
// electron scripts/test-cobrowser-newtab-tab-continuity.js --user-data-dir=/tmp/flops-probe-<uuid>
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
Object.defineProperty(app, 'isPackaged', { value: true });
const root = path.resolve(__dirname, '..'), browser = require('../main/browserView');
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
      const rec = { window_id: 'newtab-' + (++serial).toString(16).padStart(16, '0'), special: 'newtab',
        url: 'flops://newtab', owner_conversation_id: cid };
      records.set(rec.window_id, rec); data.window = rec;
    } else if (req.url === '/api/cobrowser/windows/sync') {
      events.push({ event: 'sync-start', at: Date.now() });
      await wait(2200);
      for (const rec of body.upsert || []) records.set(rec.window_id, rec);
      for (const id of body.removed || []) records.delete(id);
      events.push({ event: 'sync-ack', at: Date.now() });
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
