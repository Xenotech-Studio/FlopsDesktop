// Real React pane/native views; isolated HTTP meta with deliberately delayed ACK.
// electron scripts/test-cobrowser-newtab-tab-continuity.js --user-data-dir=/tmp/flops-probe-<uuid>
// PROBE_ICONS=1 exercises tab favicons/spinners; PROBE_REAL_SITES=1 also visits Bilibili/GitHub.
const { app, BrowserWindow, ipcMain, webContents, nativeTheme } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
Object.defineProperty(app, 'isPackaged', { value: true });
const root = path.resolve(__dirname, '..');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const closeBaseline = process.env.PROBE_CLOSE === 'baseline';
const baselineSource = file => execFileSync('git', ['show', `bc471ae:${file}`], { cwd: root, encoding: 'utf8' });
const moduleFile = path.join(root, 'main/browserView.js');
const probeModule = new Module(moduleFile, module);
probeModule.filename = moduleFile; probeModule.paths = Module._nodeModulePaths(path.dirname(moduleFile));
const restoreDelay = process.env.PROBE_RESTORE ? '\nconst install=installNewDocumentScripts; installNewDocumentScripts=async w=>{await new Promise(r=>setTimeout(r,1000));return install(w)};' : '';
probeModule._compile((closeBaseline ? baselineSource('main/browserView.js') : fs.readFileSync(moduleFile, 'utf8')) + restoreDelay + '\nmodule.exports.probeWindows = windows;', moduleFile);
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
setTimeout(() => app.exit(2), process.env.PROBE_REAL_SITES ? 240000 : 120000).unref();
let shell, server, base, serial = 0;
let rejectNextOpen = false, legacyNextOpen = false;
let rejectNextClose = false;
const records = new Map(), events = [];
app.whenReady().then(async () => {
  server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') { res.end(); return; }
    if ((process.env.PROBE_ICONS || process.env.PROBE_RESTORE) && !req.url.startsWith('/api/')) {
      if (req.url.startsWith('/icon-')) {
        const size = req.url.includes('large') ? 128 : 16;
        res.setHeader('Content-Type', 'image/svg+xml');
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><rect width="100%" height="100%" fill="#18a6c9"/><text x="25%" y="75%" font-size="${size*.7}" fill="white">F</text></svg>`); return;
      }
      if (req.url.startsWith('/slow')) { await wait(2200); res.end('slow'); return; }
      if (req.url === '/favicon.ico') { res.writeHead(404); res.end(); return; }
      const icons = req.url.includes('with-icon');
      res.setHeader('Content-Type', 'text/html');
      res.end(`<title>${icons ? 'Favicon site' : 'No favicon'}</title>${icons ? '<link rel="icon" sizes="16x16" href="/icon-small.svg"><link rel="icon" sizes="128x128" href="/icon-large.svg">' : ''}<h1>Icon fixture</h1><img src="/slow-image">`); return;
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
  const config = require('../config/webpack.config');
  if (closeBaseline) {
    const loader = path.join(profile, 'baseline-loader.cjs');
    fs.writeFileSync(loader, `module.exports=function(){return require('node:child_process').execFileSync('git',['show','bc471ae:src/components/CobrowserPane.jsx'],{cwd:${JSON.stringify(root)},encoding:'utf8'})}`);
    config.module = { ...config.module, rules: [...config.module.rules, { enforce:'pre', test:/CobrowserPane\.jsx$/, use:loader }] };
  }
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
  const ghostId = cid + ':win-eeeeeeeeeeeeeeee';
  if (process.env.PROBE_RESTORE) records.set(ghostId, { window_id:ghostId,executor_id:cid,owner_conversation_id:cid,url:base+'/with-icon-restored',title:'Saved site title' });
  await shell.loadFile(path.join(profile, 'pane.html')); shell.showInactive();
  const js = code => shell.webContents.executeJavaScript(code);
  await until(() => js("document.querySelector('[data-cobrowser-tab].is-active') !== null"));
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
    await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls.length===2);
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
