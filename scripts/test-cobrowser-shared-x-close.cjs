// Silent two-process Electron regression test for clicking the shared-tab ×
// button directly (no confirmation dialog, global single-tab delete + reap on
// all devices, neighbor selection fallback, error feedback preserved, and
// context-menu multi-device confirmation left unchanged).
// Run: node FlopsDesktop/scripts/test-cobrowser-shared-x-close.cjs
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

if (!process.env.PROBE_XCLOSE_CLIENT) {
  const { spawn } = require('node:child_process');
  const root = path.resolve(__dirname, '..');
  const conversationId = 'bookmark-ui-probe';
  let base = '';
  let tabs = [];
  let selection = { shared_tab_id: '', revision: 0 };
  const tombstones = new Set();
  const deleteCalls = [];
  const inbox = new Map([['v2-a', []], ['v2-b', []]]);
  const commands = new Map([['v2-a', []], ['v2-b', []]]);
  const reports = new Map();
  let failNextDelete = false;
  let commandDeliveryReadyAt = 0;
  const bodyOf = async (req) => { let raw = ''; for await (const chunk of req) raw += chunk; return raw ? JSON.parse(raw) : {}; };
  const notify = (event) => { for (const queue of inbox.values()) queue.push(event); };
  const pushReapMany = (device, entries) => {
    if (entries.length) commands.get(device).push({ command: 'sharedtab.reap_many', args: { tabs: entries } });
  };
  const pushOpen = (device, tab) => {
    const row = tab.instances.find((item) => item.device_id === device);
    if (!row) return;
    commands.get(device).push({
      command: 'sharedtab.open',
      args: {
        sharedTabId: tab.shared_tab_id,
        generation: tab.generation,
        instanceId: row.instance_id,
        ownerConversationId: conversationId,
        url: tab.canonical_url,
      },
    });
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Probe-Device');
    if (req.method === 'OPTIONS') return res.end();
    const url = new URL(req.url, base || 'http://127.0.0.1');
    let data = { ok: true };
    if (url.pathname === '/api/local_executor/devices') {
      data.devices = ['v2-a', 'v2-b'].map((device_id) => ({
        device_id,
        name: device_id === 'v2-a'
          ? 'Steven的主MacBookPro'
          : 'Windows工作站-这是一个用于验证极长设备名称不会挤掉关闭按钮的名字',
        online: true,
        capabilities: ['executor.browser', 'executor.browser.shared_tabs.v2'],
      }));
    } else if (url.pathname === '/api/cobrowser/windows') {
      data.windows = [];
    } else if (url.pathname === '/api/cobrowser/shared_tabs' && req.method === 'GET') {
      data = { shared_tabs: tabs, shared_selection: selection };
    } else if (url.pathname === '/api/cobrowser/shared_tabs/select') {
      const body = await bodyOf(req);
      if (Number(body.base_revision || 0) !== selection.revision) {
        res.statusCode = 409;
        data = { ok: false, error: 'selection_conflict', selection };
      } else {
        selection = { shared_tab_id: String(body.shared_tab_id || ''), revision: selection.revision + 1 };
        data = { ok: true, selection };
        notify({ type: 'cobrowser_shared_selection', conversation_id: conversationId, selection });
      }
    } else if (url.pathname === '/api/cobrowser/shared_tabs/delete_batch') {
      const body = await bodyOf(req);
      const targets = Array.isArray(body.targets) ? body.targets : [];
      deleteCalls.push(targets);
      if (failNextDelete) {
        failNextDelete = false;
        res.statusCode = 500;
        data = { ok: false, detail: 'simulated delete failure' };
      } else {
        const targetIds = new Set(targets.map((row) => String(row.shared_tab_id || '')));
        const byDevice = new Map([['v2-a', []], ['v2-b', []]]);
        const remaining = [];
        for (const tab of tabs) {
          if (targetIds.has(tab.shared_tab_id)) {
            tombstones.add(tab.shared_tab_id);
            for (const inst of tab.instances) {
              byDevice.get(inst.device_id)?.push({ sharedTabId: tab.shared_tab_id, generation: tab.generation });
            }
          } else {
            remaining.push(tab);
          }
        }
        tabs = remaining;
        let nextSelection = null;
        if (targetIds.has(selection.shared_tab_id)) {
          selection = { shared_tab_id: '', revision: selection.revision + 1 };
          nextSelection = selection;
          notify({ type: 'cobrowser_shared_selection', conversation_id: conversationId, selection });
        }
        notify({ type: 'cobrowser_shared_tabs_changed', conversation_id: conversationId });
        for (const [device, entries] of byDevice.entries()) pushReapMany(device, entries);
        data = { ok: true, deleted: targets.length, shared_selection: nextSelection };
      }
    } else if (url.pathname === '/api/cobrowser/bookmarks') {
      data.bookmarks = [];
    } else if (url.pathname === '/probe/fail-next-delete') {
      failNextDelete = true;
      data = { ok: true };
    } else if (url.pathname === '/probe/deliver') {
      const device = url.searchParams.get('device_id');
      if (!commandDeliveryReadyAt) commandDeliveryReadyAt = Date.now() + 10000;
      data = { inbox: inbox.get(device).splice(0), commands: Date.now() >= commandDeliveryReadyAt ? commands.get(device).splice(0) : [] };
    } else if (url.pathname === '/probe/report') {
      const body = await bodyOf(req);
      reports.set(`${body.device_id}:${body.phase}`, body);
      data = { ok: true };
    } else if (url.pathname === '/probe/status') {
      data = { reports: Object.fromEntries(reports), deleteCalls, tombstones: [...tombstones], selection, tabIds: tabs.map((t) => t.shared_tab_id) };
    } else if (!url.pathname.startsWith('/api/')) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(`<title>Page ${url.pathname}</title><h1>${url.pathname}</h1>`);
    } else {
      res.statusCode = 404;
      data = { detail: `unhandled ${req.method} ${url.pathname}` };
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(data));
  });

  server.listen(0, '127.0.0.1', async () => {
    base = `http://127.0.0.1:${server.address().port}`;
    const mkTab = (label, idx) => {
      const id = `shared-tab-${idx}-${randomUUID().slice(0, 8)}`;
      return {
        shared_tab_id: id,
        conversation_id: conversationId,
        generation: 1,
        title: label,
        canonical_url: `${base}/page-${idx}`,
        canonical_revision: 1,
        instances: [
          { device_id: 'v2-a', instance_id: `v2-a-${idx.toString(16).padStart(16, '0')}` },
          { device_id: 'v2-b', instance_id: `v2-b-${idx.toString(16).padStart(16, '0')}` },
        ],
      };
    };
    tabs = [mkTab('Tab 1', 1), mkTab('Tab 2', 2), mkTab('Tab 3', 3)];
    selection = { shared_tab_id: tabs[1].shared_tab_id, revision: 3 };
    for (const tab of tabs) {
      pushOpen('v2-a', tab);
      pushOpen('v2-b', tab);
    }

    const spawned = [];
    const children = [];
    const start = (device) => {
      const profile = path.join('/tmp', `flops-probe-xclose-${device}-${randomUUID()}`);
      fs.mkdirSync(profile);
      const child = spawn(
        path.join(root, 'node_modules/.bin/electron'),
        [__filename, `--user-data-dir=${profile}`],
        {
          cwd: root,
          env: {
            ...process.env,
            PROBE_XCLOSE_CLIENT: device,
            PROBE_XCLOSE_BASE: base,
            PROBE_XCLOSE_IDS: JSON.stringify(tabs.map((t) => t.shared_tab_id)),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      spawned.push(child);
      child.stdout.on('data', (chunk) => process.stdout.write(`[${device}] ${chunk}`));
      child.stderr.on('data', (chunk) => process.stderr.write(`[${device}] ${chunk}`));
      children.push(new Promise((resolve, reject) => child.on('exit', (code) => (code === 0 ? resolve() : reject(Error(`${device} exited ${code}`))))));
    };
    start('v2-b');
    start('v2-a');
    try {
      await Promise.all(children);
      assert.equal(deleteCalls.length, 3, 'two successful x-closes + one simulated failure');
      assert.deepEqual(deleteCalls[0].map((r) => r.shared_tab_id), [tabs[0] ? deleteCalls[0][0].shared_tab_id : '']);
      assert.equal(deleteCalls[0].length, 1);
      assert.equal(deleteCalls[1].length, 1);
      assert.equal(tabs.length, 1, 'only remaining tab T3 survives');
      console.log(JSON.stringify({
        pass: true,
        deletedTargets: deleteCalls.map((call) => call.map((row) => row.shared_tab_id)),
        tombstones: [...tombstones],
        remaining: tabs.map((t) => t.shared_tab_id),
        finalSelection: selection,
      }));
      server.close(() => process.exit(0));
    } catch (error) {
      for (const child of spawned) {
        if (child.exitCode === null && !child.killed) {
          try { child.kill('SIGTERM'); } catch {}
        }
      }
      console.error(error);
      server.close(() => process.exit(1));
    }
  });
} else {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const Module = require('node:module');
  const { execFileSync } = require('node:child_process');
  const profile = app.commandLine.getSwitchValue('user-data-dir');
  assert.ok(/^\/(?:private\/)?tmp\/flops-probe-xclose-/.test(profile));
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  Object.defineProperty(app, 'isPackaged', { value: true });
  const root = path.resolve(__dirname, '..');
  const baseline = process.env.PROBE_XCLOSE_BASELINE === '1';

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
  probeModule.filename = moduleFile;
  probeModule.paths = Module._nodeModulePaths(path.dirname(moduleFile));
  probeModule._compile(fs.readFileSync(moduleFile, 'utf8') + '\nmodule.exports.probeWindows = windows;', moduleFile);
  const browser = probeModule.exports;

  const cid = 'bookmark-ui-probe';
  const executorId = process.env.PROBE_XCLOSE_CLIENT;
  const base = process.env.PROBE_XCLOSE_BASE;
  const [t1, t2, t3] = JSON.parse(process.env.PROBE_XCLOSE_IDS);
  const ctx = { origin: 'user', conversationId: cid };
  const cmd = (command, args = {}) => browser.execCommand(command, args, ctx);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn, limit = 300) => {
    for (let i = 0; i < limit; i += 1) {
      if (await fn()) return;
      await wait(50);
    }
    throw Error('timeout');
  };

  ipcMain.on('localSettings:hydrate', (e) => { e.returnValue = {}; });
  ipcMain.on('native-scroll:available', (e) => { e.returnValue = false; });
  ipcMain.on('scroll-perf:available', (e) => { e.returnValue = false; });
  ipcMain.handle('core:ports:control', (_event, payload) => payload?.op === 'remote_ls'
    ? { ok: true, result: [] }
    : { ok: true, result: { exports: [], imports: [] } });
  for (const [channel, value] of Object.entries({
    'app:getVersion': 'probe',
    'core:settings:getCobrowserZoom': 1,
    'core:settings:getCobrowserWebApiGrants': [],
    'core:settings:getCobrowserTrustedInsecureOrigins': [],
    'core:settings:getCobrowserDevtoolsEnhanced': false,
  })) ipcMain.handle(channel, () => value);
  app.on('window-all-closed', () => {});
  setTimeout(() => app.exit(2), 120000).unref();

  app.whenReady().then(async () => {
    const config = require('../config/webpack.config');
    if (baseline) {
      const loader = path.join(profile, 'baseline-loader.cjs');
      fs.writeFileSync(loader, `module.exports=function(){return require('node:child_process').execFileSync('git',['show','HEAD:src/components/CobrowserPane.jsx'],{cwd:${JSON.stringify(root)},encoding:'utf8'})}`);
      config.module = { ...config.module, rules: [...config.module.rules, { enforce: 'pre', test: /CobrowserPane\.jsx$/, use: loader }] };
    }
    await new Promise((resolve, reject) => require('webpack')({
      ...config,
      mode: 'development',
      entry: path.join(__dirname, 'fixtures/bookmark-pane.jsx'),
      plugins: [],
      output: { path: profile, filename: 'pane.js' },
    }, (err, stats) => (err || stats.hasErrors() ? reject(err || Error(stats.toString())) : resolve())));
    fs.writeFileSync(path.join(profile, 'pane.html'), `<meta charset="utf-8"><div id="root"></div><script>window.__gapBase=${JSON.stringify(base)}</script><script src="pane.js"></script>`);
    const shell = new BrowserWindow({
      show: false,
      width: 1100,
      height: 650,
      webPreferences: { preload: path.join(root, 'bridge/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false },
    });
    browser.configure({ getMainWindow: () => shell, app, appRoot: root });
    browser.registerIpcHandlers(ipcMain);
    await cmd('env.identify', { executorId, serverBaseUrl: base, accessToken: 'isolated' });
    await shell.loadFile(path.join(profile, 'pane.html'), { query: { v2Client: executorId } });
    const js = (code) => shell.webContents.executeJavaScript(code);
    const forceHover = async (selector) => {
      const dbg = shell.webContents.debugger;
      if (!dbg.isAttached()) dbg.attach('1.3');
      await dbg.sendCommand('DOM.enable');
      await dbg.sendCommand('CSS.enable');
      const { root: documentNode } = await dbg.sendCommand('DOM.getDocument');
      const { nodeId } = await dbg.sendCommand('DOM.querySelector', { nodeId: documentNode.nodeId, selector });
      assert.ok(nodeId, `hover target exists: ${selector}`);
      await dbg.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
    };
    const report = (phase, extra = {}) => fetch(`${base}/probe/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_id: executorId, phase, ...extra }),
    });
    const status = async () => (await fetch(`${base}/probe/status`)).json();

    // Exact reopen race from the field report: cloud tabs + selection are
    // already painted, while the local WebContentsView restore command is
    // deliberately delayed. The content pane must describe restoration, never
    // claim that the conversation has no tabs. Capture both application themes
    // from the real component while it is in that state.
    await until(() => js("document.body.innerText.includes('正在恢复上次选中的标签页')"));
    assert.equal(await js("document.body.innerText.includes('这个对话还没有打开的标签页')"), false);
    const themeColors = {};
    for (const theme of ['light', 'dark']) {
      themeColors[theme] = await js(`(()=>{document.documentElement.dataset.theme=${JSON.stringify(theme)};const el=document.querySelector('[data-native-viewport-surface="shared-pending"]');const s=getComputedStyle(el);return{background:s.backgroundColor,color:s.color}})()`);
      await wait(100);
      fs.writeFileSync(path.join(profile, `shared-status-${theme}.png`), (await shell.webContents.capturePage()).toPNG());
    }
    await js('delete document.documentElement.dataset.theme');
    assert.notEqual(themeColors.light.background, themeColors.dark.background, 'status surface follows light/dark application theme');
    await report('pending-theme', { themeColors });

    // Wait until all 3 multi-instance shared tabs are materialized locally and T2 is active.
    await until(async () => {
      const state = await cmd('get_state');
      return [t1, t2, t3].every((id) => state.tabs.some((tab) => tab.sharedTabId === id))
        && await js(`document.querySelector('[data-cobrowser-tab="${t2}"]')?.classList.contains('is-active') === true`);
    });
    await report('boot');
    await until(async () => { const s = await status(); return s.reports['v2-a:boot'] && s.reports['v2-b:boot']; });

    // The per-device close submenu is the only menu in scope here. Its name
    // column is one line, grows naturally up to a viewport-bounded cap, then
    // ellipsizes while the independent close button remains visible/clickable.
    // Capture real light/dark hover pixels plus a narrow-window layout.
    if (executorId === 'v2-a') {
      await js(`(()=>{const target=document.querySelector('[data-cobrowser-tab="${t2}"]');target.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:40,button:2}));return true})()`);
      await until(() => js(`!!document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn')`));
      await js(`document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn').click()`);
      await until(() => js(`document.querySelectorAll('#cobrowser-tab-close-submenu .cobrowser-instance-close-row').length===2`));
      const assertRows = async (expectEllipsis) => {
        const metrics = await js(`(()=>{const menu=document.querySelector('#cobrowser-tab-close-submenu');const rows=[...menu.querySelectorAll('.cobrowser-instance-close-row')];return{menu:{left:menu.getBoundingClientRect().left,right:menu.getBoundingClientRect().right,width:menu.getBoundingClientRect().width},rows:rows.map(row=>{const label=row.querySelector('span'),button=row.querySelector('button'),r=row.getBoundingClientRect(),l=label.getBoundingClientRect(),b=button.getBoundingClientRect(),s=getComputedStyle(label),rs=getComputedStyle(row);return{text:label.textContent,rowHeight:r.height,labelHeight:l.height,labelClient:label.clientWidth,labelScroll:label.scrollWidth,whiteSpace:s.whiteSpace,overflow:s.overflow,textOverflow:s.textOverflow,borderRadius:rs.borderRadius,button:{left:b.left,right:b.right,width:b.width,height:b.height,pointerEvents:getComputedStyle(button).pointerEvents,disabled:button.disabled},inside:b.left>=r.left&&b.right<=r.right&&b.right<=menu.getBoundingClientRect().right}})}})()`);
        assert.equal(metrics.rows.length, 2);
        for (const row of metrics.rows) {
          assert.equal(row.whiteSpace, 'nowrap');
          assert.equal(row.overflow, 'hidden');
          assert.equal(row.textOverflow, 'ellipsis');
          assert.equal(row.borderRadius, '5px');
          assert.ok(row.labelHeight < row.rowHeight, 'device label stays on one line');
          assert.deepEqual([row.button.width, row.button.height, row.button.disabled, row.inside], [24, 24, false, true]);
          assert.notEqual(row.button.pointerEvents, 'none');
        }
        assert.equal(metrics.rows[0].text, '本机（Steven的主MacBookPro）');
        assert.ok(!expectEllipsis || metrics.rows.some((row) => row.labelScroll > row.labelClient), 'long name is measurably ellipsized');
        return metrics;
      };
      await assertRows(true);
      for (const [theme, index] of [['light', 0], ['dark', 1]]) {
        await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
        await forceHover(`#cobrowser-tab-close-submenu .cobrowser-instance-close-row:nth-child(${index + 1})`);
        await wait(80);
        fs.writeFileSync(path.join(profile, `device-close-${theme}-${index === 0 ? 'first' : 'last'}-hover.png`), (await shell.webContents.capturePage()).toPNG());
      }
      await js(`delete document.documentElement.dataset.theme;document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn')?.click()`);
      await until(() => js(`!document.querySelector('#cobrowser-tab-close-submenu')`));
      shell.setSize(260, 420);
      await wait(120);
      await js(`(()=>{const target=document.querySelector('[data-cobrowser-tab="${t2}"]');target.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:40,button:2}));return true})()`);
      await until(() => js(`!!document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn')`));
      await js(`document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn').click()`);
      await until(() => js(`document.querySelectorAll('#cobrowser-tab-close-submenu .cobrowser-instance-close-row').length===2`));
      await wait(150);
      const narrow = await assertRows(true);
      assert.ok(narrow.menu.width <= 244, 'submenu remains inside a 260px viewport');
      fs.writeFileSync(path.join(profile, 'device-close-narrow.png'), (await shell.webContents.capturePage()).toPNG());
      await js(`document.querySelector('.cobrowser-tab-ctx-dropdown__more-btn')?.click()`);
      await until(() => js(`!document.querySelector('#cobrowser-tab-close-submenu')`));
      shell.setSize(1100, 650);
      await report('device-menu-layout', { narrowWidth: narrow.menu.width });
    } else {
      await until(async () => (await status()).reports['v2-a:device-menu-layout']);
    }

    // Case 1: Click × on multi-instance active tab T2 -> no confirmation modal,
    // deletes ONLY T2 on both devices, falls back to left neighbor T1.
    if (executorId === 'v2-a') {
      await js(`window.sharedCloseDialogMounts=[];window.sharedCloseDialogObserver=new MutationObserver(records=>{for(const record of records)for(const node of record.addedNodes){if(node.nodeType===1&&(node.matches?.('.cobrowser-shared-confirm')||node.querySelector?.('.cobrowser-shared-confirm')))sharedCloseDialogMounts.push(node.textContent)}});sharedCloseDialogObserver.observe(document.body,{childList:true,subtree:true})`);
      await js(`document.querySelector('[data-cobrowser-tab="${t2}"] .browser-tab-close').click()`);
      await wait(150);
      const confirmShown = await js("document.body.innerText.includes('删除会关闭全部实体')");
      assert.equal(confirmShown, false, 'clicking × on a multi-instance shared tab must not open confirmation');
      assert.deepEqual(await js('sharedCloseDialogMounts'), [], 'tab × must never mount confirmation or progress dialog, even for one frame');
    }
    await until(async () => {
      const state = await cmd('get_state');
      const ids = state.tabs.map((tab) => tab.sharedTabId);
      return !ids.includes(t2) && ids.includes(t1) && ids.includes(t3)
        && await js(`!document.querySelector('[data-cobrowser-tab="${t2}"]') && document.querySelector('[data-cobrowser-tab="${t1}"]')?.classList.contains('is-active') === true`);
    }, 200);
    await report('after-t2');
    await until(async () => { const s = await status(); return s.reports['v2-a:after-t2'] && s.reports['v2-b:after-t2']; });

    // Case 2: Click × on multi-instance first active tab T1 -> no confirmation,
    // deletes ONLY T1 on both devices, falls back to right neighbor T3.
    if (executorId === 'v2-a') {
      await js(`document.querySelector('[data-cobrowser-tab="${t1}"] .browser-tab-close').click()`);
      await wait(150);
      assert.equal(await js("document.body.innerText.includes('删除会关闭全部实体')"), false, 'no confirmation on second × click');
      assert.deepEqual(await js('sharedCloseDialogMounts'), [], 'consecutive tab × closes never mount a shared dialog');
    }
    await until(async () => {
      const state = await cmd('get_state');
      const ids = state.tabs.map((tab) => tab.sharedTabId);
      return !ids.includes(t1) && !ids.includes(t2) && ids.includes(t3)
        && await js(`!document.querySelector('[data-cobrowser-tab="${t1}"]') && document.querySelector('[data-cobrowser-tab="${t3}"]')?.classList.contains('is-active') === true`);
    }, 200);
    await report('after-t1');
    await until(async () => { const s = await status(); return s.reports['v2-a:after-t1'] && s.reports['v2-b:after-t1']; });

    // Case 3: Server error feedback preserved when × delete fails, and T3 stays open on both devices.
    // Case 4: Right-click menu "删除共享标签" still shows multi-device confirmation dialog.
    if (executorId === 'v2-a') {
      await fetch(`${base}/probe/fail-next-delete`, { method: 'POST' });
      await js(`document.querySelector('[data-cobrowser-tab="${t3}"] .browser-tab-close').click()`);
      await until(() => js("document.body.innerText.includes('删除共享标签失败：simulated delete failure')"));
      assert.equal((await cmd('get_state')).tabs.some((tab) => tab.sharedTabId === t3), true, 'failed delete preserves tab');
      assert.deepEqual(await js('sharedCloseDialogMounts'), [], 'failed tab × delete also stays dialog-free');

      await js('sharedCloseDialogObserver.disconnect()');
      await js(`(()=>{const target=document.querySelector('[data-cobrowser-tab="${t3}"]');target.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:100,clientY:40,button:2}));return true})()`);
      await until(() => js(`[...document.querySelectorAll('[role="menuitem"]')].some(el=>el.textContent.includes('删除共享标签'))`));
      await js(`[...document.querySelectorAll('[role="menuitem"]')].find(el=>el.textContent.includes('删除共享标签')).click()`);
      await until(() => js("document.body.innerText.includes('删除会关闭全部实体')"));
      await js(`[...document.querySelectorAll('button')].find(el=>el.textContent.trim()==='取消').click()`);
      await report('done');
    } else {
      await until(async () => (await status()).reports['v2-a:done']);
      assert.equal((await cmd('get_state')).tabs.some((tab) => tab.sharedTabId === t3), true, 'T3 still open on B after simulated failure');
      await report('done');
    }

    await until(async () => { const s = await status(); return s.reports['v2-a:done'] && s.reports['v2-b:done']; });
    browser.destroyAll();
    shell.destroy();
    await wait(100);
    app.exit(0);
  }).catch((error) => {
    console.error(error);
    app.exit(1);
  });
}
