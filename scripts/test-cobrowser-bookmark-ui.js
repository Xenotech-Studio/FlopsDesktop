// Actual React pane + native chrome view, isolated profile and in-memory bookmarks.
// ./node_modules/.bin/electron scripts/test-cobrowser-bookmark-ui.js --user-data-dir=/tmp/flops-probe-<uuid>
const { app, BrowserWindow, ipcMain, nativeTheme, session, desktopCapturer, systemPreferences, net, webContents } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const ROOT = path.resolve(__dirname, '..');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile.startsWith('/tmp/flops-probe-')) throw Error('isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
Object.defineProperty(app, 'isPackaged', { value: true });
const browser = require('../main/browserView');
const out = process.env.BOOKMARK_UI_OUTPUT || '/tmp/flops-bookmark-ui';
const ctx = { origin: 'user', conversationId: 'bookmark-ui-probe' };
const cmd = (command, args = {}) => browser.execCommand(command, args, ctx);
const wait = ms => new Promise(r => setTimeout(r, ms));
const page = { url: 'https://example.test/a/very/long/path/for/bookmark-editor-verification?source=desktop&query=long-url', title: '这是一个非常长的收藏标题，从开头显示并在末尾省略，检查新建和编辑收藏的统一布局与完整边框' };
let shell, records = [], nextId = 1, offline = process.env.BOOKMARK_OFFLINE === '1', failure = '';
const commands = [], metrics = [];
ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
ipcMain.handle('app:getVersion', () => 'bookmark-ui-probe');
ipcMain.handle('core:settings:getCobrowserZoom', () => 1);
ipcMain.handle('core:settings:getCobrowserWebApiGrants', () => []);
ipcMain.handle('core:settings:getCobrowserTrustedInsecureOrigins', () => []);
ipcMain.handle('core:settings:getCobrowserDevtoolsEnhanced', () => false);
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('FAIL timeout'); app.exit(2); }, 240000).unref();
async function click(wc, selector) {
  const p = await wc.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('missing '+${JSON.stringify(selector)});const r=e.getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  wc.sendInputEvent({ type: 'mouseDown', ...p, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', ...p, button: 'left', clickCount: 1 });
  await wait(250);
}
async function screenshot(wc, name) {
  if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  const image = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(image.data, 'base64'));
}
app.whenReady().then(async () => {
  app.on('web-contents-created', (_event, contents) => contents.on('console-message', (_e, level, message) => { if (level >= 3 && contents.getURL().includes('cobrowser-chrome')) console.log('chrome renderer', contents.id, message); }));
  fs.mkdirSync(out, { recursive: true });
  // Bundle the real pane, not a screenshot facsimile. Output stays outside repo.
  const config = require('../config/webpack.config');
  await new Promise((resolve, reject) => require('webpack')({ ...config, mode: 'development',
    entry: path.join(__dirname, 'fixtures/bookmark-pane.jsx'), plugins: [],
    output: { path: out, filename: 'pane.js' },
  }, (err, stats) => err || stats.hasErrors() ? reject(err || Error(stats.toString({ all: false, errors: true }))) : resolve()));
  fs.writeFileSync(path.join(out, 'pane.html'), `<meta charset="utf-8"><div id="root"></div><script>window.__recoveryProbe=${process.env.BOOKMARK_RECOVERY_ONLY === '1'}</script><script src="pane.js"></script>`);
  shell = new BrowserWindow({ show: false, width: 1100, height: 650,
    webPreferences: { preload: path.join(ROOT, 'bridge/preload.js'), sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  shell.showInactive();
  browser.configure({ getMainWindow: () => shell, app, appRoot: process.env.COBROWSER_PROBE_APP_ROOT || ROOT });
  browser.registerIpcHandlers(ipcMain);
  ipcMain.removeHandler('browser:command');
  ipcMain.handle('browser:command', async (_e, p) => {
    commands.push(p);
    if (failure && p.command.startsWith('bookmarks.')) {
      if (failure === `${p.command}:404`) return { ok: true, result: { ok: false, status: 404, error: 'Not Found: internal /private/debug-path' } };
      if (failure === `${p.command}:throw`) throw Error('Not Found: internal /private/debug-path');
      if (failure === p.command) return { ok: true, result: { ok: false, error: 'Not Found: internal /private/debug-path' } };
    }
    let result;
    if (process.env.BOOKMARK_RECOVERY_ONLY === '1' && p.command === 'view.viewportStill') result = { ok: true, still: null };
    else if (p.command === 'bookmarks.list') result = { ok: true, bookmarks: records, stale: offline, warning: offline ? 'Not Found' : '' };
    else if (p.command === 'bookmarks.upsert') {
      const item = { ...p.args, id: p.args.id || String(nextId++) };
      records = [...records.filter(x => x.id !== item.id), item]; result = { ok: true, bookmark: item, bookmarks: records };
    } else if (p.command === 'bookmarks.delete') {
      records = records.filter(x => x.id !== p.args.id).map(x => x.parentFolderId === p.args.id ? { ...x, parentFolderId: null } : x); result = { ok: true, bookmarks: records };
    } else result = await browser.execCommand(p.command, p.args, { origin: 'user', conversationId: p.conversationId });
    if (['bookmarks.upsert', 'bookmarks.delete'].includes(p.command)) shell.webContents.send('browser:bookmarks-changed', { bookmarks: records });
    return { ok: true, result };
  });
  const fixture = request => {
    const url = new URL(request.url);
    if (url.hostname !== 'example.test') return net.fetch(request, { bypassCustomProtocolHandlers: true });
    if (url.pathname.startsWith('/icon-')) {
      const size = url.pathname.includes('small') ? 16 : 512;
      return new Response(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100"><rect width="100" height="100" fill="#1670e8"/><text x="50" y="70" text-anchor="middle" font-size="60" fill="white">F</text></svg>`, { headers: { 'content-type': 'image/svg+xml' } });
    }
    if (url.pathname.endsWith('/manifest.json')) return Response.json({ icons: [{ src: '../icon-manifest.svg', sizes: '512x512' }] });
    if (url.pathname.endsWith('.ico') || url.pathname.includes('broken')) return new Response('', { status: 404 });
    const kind = url.searchParams.get('icons');
    const links = kind === 'large' ? '<link rel="icon" sizes="16x16" href="/icon-small.svg"><link rel="manifest" href="/assets/manifest.json"><link rel="apple-touch-icon" sizes="180x180" href="/icon-touch.svg">' : kind === 'small' ? '<link rel="icon" sizes="16x16" href="/icon-small.svg">' : kind === 'manifest' ? '<link rel="manifest" href="/assets/manifest.json">' : kind === 'broken' ? '<link rel="apple-touch-icon" href="/broken.png"><link rel="icon" sizes="16x16" href="/icon-small.svg">' : '';
    return new Response(`<title>${page.title}</title>${links}<body style="background:#f5f5f5">Bookmark UI isolated fixture</body>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  await session.fromPartition('persist:flopsbrowser').protocol.handle('https', fixture);
  await session.defaultSession.protocol.handle('https', fixture);
  await cmd('env.identify', { executorId: 'bookmark-ui-probe' });
  await cmd('navigate', { new_tab: true, url: page.url });
  await shell.loadFile(path.join(out, 'pane.html')); await wait(2000);
  // Wait for the real pane to receive navigation state, not just mount its DOM.
  for (let attempt = 0; attempt < 100; attempt++) {
    const ready = await shell.webContents.executeJavaScript(`document.querySelector('.browser-address-input')?.value === ${JSON.stringify(page.url)} && !document.querySelector('.browser-address-star')?.disabled`);
    if (ready) break;
    if (attempt === 99) throw Error('bookmark fixture navigation did not become ready');
    await wait(100);
  }
  if (process.env.BOOKMARK_RECOVERY_ONLY === '1') {
    const pageView = () => shell.contentView.children.find(v => v.webContents?.getURL() === page.url);
    assert.ok(pageView()?.getVisible(), 'initial real pane visible');
    await cmd('view.setVisible', { owner: 'pane', visible: false });
    assert.equal(pageView().getVisible(), false);
    await click(shell.webContents, '[data-cobrowser-tab]'); await wait(350);
    assert.equal(pageView().getVisible(), true, 'same tab click renews lost pane owner');
    // Keep a real claim and DOM overlay alive: renewal must NOT paint over it.
    await shell.webContents.executeJavaScript(`(()=>{
      window.recoveryClaim();const a=document.querySelector('.cobrowser-viewport-anchor').getBoundingClientRect();
      const e=document.createElement('div');e.id='recovery-overlay';e.style.cssText='position:fixed;z-index:99999;background:white;width:80px;height:80px;left:'+a.x+'px;top:'+a.y+'px';document.body.append(e);
    })()`);await wait(550);
    assert.equal(pageView().getVisible(), false);
    assert.equal(await shell.webContents.executeJavaScript("document.querySelector('[role=status]')?.textContent.includes('关闭浮层')"), true, 'snapshot failure has visible fallback');
    await click(shell.webContents, '[data-cobrowser-tab]');
    assert.equal(pageView().getVisible(), false, 'real overlay remains protected');
    await shell.webContents.executeJavaScript("document.getElementById('recovery-overlay').remove();window.releaseRecoveryClaim()");
    await click(shell.webContents, '[data-cobrowser-tab]');await wait(350);
    assert.equal(pageView().getVisible(), true, 'overlay release and selection restore page');
    await cmd('view.setVisible', { owner: 'pane', visible: false });
    await click(shell.webContents, '[aria-label="新建标签页"]');await wait(1000);
    const state=await cmd('get_state');
    assert.ok(state.tabs.some(t=>t.special==='newtab'), 'UI created new tab');
    const home=shell.contentView.children.find(v=>v.webContents?.getURL().includes('cobrowser-home'));
    assert.ok(home?.getVisible(), 'new tab renews pane owner');
    await require('../main/cobrowserViewLog').flush();
    console.log('PASS actual React pane: lost owner/same tab, real overlay protected, null snapshot fallback, overlay release, new-tab owner recovery');
    browser.destroyAll();shell.destroy();app.exit(0);return;
  }
  if (process.env.BOOKMARK_FOLDERS_ONLY === '1') {
    const folders = ['Nine', 'Three', 'Empty'].map(name => ({ id: name, type: 'folder', name, parentFolderId: null }));
    records = [...folders, ...Array.from({ length: 13 }, (_, i) => ({ id: 'child-' + i, title: 'Site ' + i, url: `https://example.test/site-${i}`, iconUrl: `https://example.test/icon-${i % 2 ? 'small' : 'large'}.svg`, parentFolderId: i < 10 ? 'Nine' : 'Three' })), { ...page, id: 'legacy' }];
    shell.webContents.send('browser:bookmarks-changed', { bookmarks: records });
    await click(shell.webContents, '[aria-label="收藏夹"]'); await wait(400);
    const view = shell.contentView.children.find(v => v.webContents?.getURL().includes('cobrowser-chrome')), wc = view.webContents;
    const edit = async (selector, value) => { await wc.executeJavaScript(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`); await wait(100); };
    const select = async value => { await wc.executeJavaScript(`(()=>{const e=document.querySelector('select');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}))})()`); await wait(100); };
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await shell.webContents.executeJavaScript(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`); await wait(250);
      assert.equal(await wc.executeJavaScript("document.querySelectorAll('.cbchrome-folder-cell').length"), 27);
      assert.equal(await wc.executeJavaScript("document.querySelector('[data-id=Nine]').querySelectorAll('.cbchrome-folder-cell .cbchrome-site-icon').length"), 9);
      assert.equal(await wc.executeJavaScript("document.querySelector('[data-id=Three]').querySelectorAll('.cbchrome-folder-cell .cbchrome-site-icon').length"), 3);
      assert.equal(await wc.executeJavaScript("document.querySelector('[data-id=Empty]').querySelectorAll('.cbchrome-folder-cell .cbchrome-site-icon').length"), 0);
      await screenshot(wc, `${theme}-folder-list`);
      await click(wc, '[data-id=Nine] .cbchrome-bookmark-open'); await wait(150);
      assert.equal(await wc.executeJavaScript("document.querySelectorAll('.cbchrome-bookmark-row').length"), 10);
      assert.equal(await wc.executeJavaScript("document.body.innerText.includes('新建文件夹')"), false);
      await screenshot(wc, `${theme}-folder-inside`);
      await click(wc, '.cbchrome-breadcrumb button');
      await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
      await click(shell.webContents, '.browser-address-star'); await wait(250);
      assert.equal(await wc.executeJavaScript("document.querySelector('select').value"), '');
      await screenshot(wc, `${theme}-folder-select`);
      await select('__new__'); await edit('[aria-label="新文件夹名称"]', 'Draft folder');
      const m = await wc.executeJavaScript("(()=>{const e=document.querySelector('.cbchrome-bookmark');return [e.clientHeight,e.scrollHeight]})()"); assert.equal(m[0], m[1]);
      await screenshot(wc, `${theme}-folder-create`);
      await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
      await click(shell.webContents, '[aria-label="收藏夹"]'); await wait(200);
    }
    await click(wc, '[data-id=Nine] [aria-label="重命名文件夹"]');
    await edit('[aria-label="文件夹名称"]', 'Renamed'); await click(wc, '.cbchrome-folder-form .primary');
    assert.equal(records.find(x => x.id === 'Nine').name, 'Renamed');
    await click(wc, '[data-id=Three] [title="删除"]');
    assert(records.filter(x => x.id.startsWith('child-') && Number(x.id.slice(6)) >= 10).every(x => x.parentFolderId === null));
    assert.equal(records.length, 16);
    await wc.executeJavaScript('window.cobrowserChrome.dismiss()'); await click(shell.webContents, '.browser-address-star'); await wait(250);
    await select('Nine'); await click(wc, '.cbchrome-action.primary');
    assert.equal(records.find(x => x.id === 'legacy').parentFolderId, 'Nine');
    await click(shell.webContents, '.browser-address-star'); await wait(250);
    assert.equal(await wc.executeJavaScript("document.querySelector('select').value"), 'Nine');
    await select('__new__'); await edit('[aria-label="新文件夹名称"]', 'Created on save'); await click(wc, '.cbchrome-action.primary');
    const created = records.find(x => x.name === 'Created on save'); assert(created);
    assert.equal(records.find(x => x.id === 'legacy').parentFolderId, created.id);
    await click(shell.webContents, '.browser-address-star'); await wait(250);
    const viewport = commands.filter(c => c.command === 'view.setBounds').at(-1).args;
    await cmd('view.setBounds', { ...viewport, width: 320 }); await wait(250);
    assert.equal(await wc.executeJavaScript('document.documentElement.scrollWidth <= innerWidth'), true);
    await screenshot(wc, 'folder-editor-narrow');
    console.log('PASS folders: 9/3/0 mosaic, enter/back, rename/delete preserves children, move, select/create, legacy root, reopen refresh, 320px', out);
    browser.destroyAll(); shell.destroy(); app.exit(0); return;
  }
  if (process.env.BOOKMARK_BASELINE === '1') {
    await click(shell.webContents, '.browser-address-star'); await wait(500);
    const wc = shell.contentView.children.find(v => v.webContents?.getURL().includes('cobrowser-chrome')).webContents;
    const baseline = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark');return{text:m.innerText,height:m.clientHeight,scrollHeight:m.scrollHeight}})()`);
    await screenshot(wc, 'offline-baseline'); fs.writeFileSync(path.join(out, 'baseline.json'), JSON.stringify(baseline));
    console.log('BASELINE', baseline); browser.destroyAll(); shell.destroy(); app.exit(0); return;
  }
  for (const theme of ['light', 'dark']) {
    console.log('UI theme', theme);
    nativeTheme.themeSource = theme;
    await shell.webContents.executeJavaScript(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`);
    for (const saved of [false, true]) {
      records = saved ? [{ ...page, id: 'saved' }] : [];
      shell.webContents.send('browser:bookmarks-changed', { bookmarks: records }); await wait(200);
      const toolbar = await shell.webContents.executeJavaScript(`(()=>{const s=document.querySelector('.browser-address-star'),i=document.querySelector('.browser-address-input');const rect=e=>{const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};return{star:rect(s),input:rect(i),pressed:s.getAttribute('aria-pressed'),paddingRight:parseFloat(getComputedStyle(i).paddingRight)}})()`);
      assert.equal(toolbar.pressed, String(saved)); assert.ok(toolbar.star.x > toolbar.input.x && toolbar.star.right < toolbar.input.right);
      assert.ok(toolbar.paddingRight >= toolbar.input.right - toolbar.star.x);
      const starStyle = await shell.webContents.executeJavaScript(`(()=>{const s=document.querySelector('.browser-address-star'),svg=s.querySelector('svg');return{width:svg.getBoundingClientRect().width,color:getComputedStyle(s).color,stroke:getComputedStyle(svg).strokeWidth,fill:svg.getAttribute('fill')}})()`);
      assert.equal(starStyle.width, 15); assert.equal(starStyle.stroke, '2px');
      assert.equal(toolbar.star.width, 24); assert.equal(toolbar.star.height, 24);
      assert.equal(starStyle.fill, saved ? 'currentColor' : 'none');
      await shell.webContents.executeJavaScript('document.activeElement.blur()');
      await click(shell.webContents, '.browser-address-star'); await wait(500);
      assert.equal(await shell.webContents.executeJavaScript('document.activeElement.classList.contains("browser-address-input")'), false);
      const view = shell.contentView.children.find(v => v.webContents?.getURL().includes('cobrowser-chrome'));
      assert.ok(view?.getVisible());
      const wc = view.webContents;
      if (process.env.BOOKMARK_BUTTONS_ONLY === '1') {
        await screenshot(wc, `${theme}-${saved ? 'saved' : 'new'}-popup`);
        await screenshot(shell.webContents, `${theme}-${saved ? 'saved' : 'new'}-toolbar`);
        const colors = await wc.executeJavaScript(`(()=>{const style=s=>getComputedStyle(document.querySelector(s));const p=style('.cbchrome-action.primary'),d=style('.cbchrome-action:not(.primary)'),m=document.querySelector('.cbchrome-bookmark');return{primary:p.backgroundColor,text:p.color,delete:d.backgroundColor,input:style('.cbchrome-input').backgroundColor,height:m.clientHeight,scroll:m.scrollHeight,buttons:[...m.querySelectorAll('button')].map(b=>b.textContent)}})()`);
        assert.equal(colors.primary, theme === 'light' ? 'rgb(0, 0, 0)' : 'rgb(58, 58, 58)');
        assert.deepEqual(colors.buttons, [saved ? '删除' : '取消', '确认']);
        if (!saved) assert.equal(await wc.executeJavaScript("getComputedStyle(document.querySelector('.cbchrome-action.cancel')).borderTopColor"), theme === 'light' ? 'rgb(215, 215, 215)' : 'rgb(74, 74, 74)');
        assert.equal(colors.delete, saved ? colors.input : 'rgba(0, 0, 0, 0)'); assert.equal(colors.height, colors.scroll);
        for (const scenario of ['', ':404', ':throw']) {
          failure = 'bookmarks.upsert' + scenario;
          await click(wc, '.cbchrome-action.primary');
          const feedback = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark'),s=document.querySelector('[role="status"]'),a=document.querySelector('.cbchrome-actions');return{text:m.innerText,height:m.clientHeight,scroll:m.scrollHeight,statusBottom:s.getBoundingClientRect().bottom,actionsTop:a.getBoundingClientRect().top}})()`);
          assert.ok(view.getVisible()); assert.equal(feedback.height, feedback.scroll);
          assert.ok(feedback.statusBottom <= feedback.actionsTop);
          assert.match(feedback.text, scenario === ':404' ? /服务端未提供收藏接口/ : /未保存，请重试/);
          assert.doesNotMatch(feedback.text, /Not Found|internal|debug-path/);
          await screenshot(wc, `${theme}-${saved ? 'saved' : 'new'}-failure${scenario === ':404' ? '-404' : ''}`);
          failure = '';
        }
        await wc.executeJavaScript('window.__confirmCalls=0; window.confirm=()=>{window.__confirmCalls++; return false}; void 0');
        const deletesBefore = commands.filter(c => c.command === 'bookmarks.delete').length;
        const writesBefore = commands.filter(c => c.command === 'bookmarks.upsert').length;
        await wc.executeJavaScript(`(()=>{const i=document.querySelector('.cbchrome-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'discard draft');i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        await click(wc, '.cbchrome-action:not(.primary)');
        assert.equal(records.length, 0); assert.equal(view.getVisible(), false);
        assert.equal(commands.filter(c => c.command === 'bookmarks.delete').length - deletesBefore, saved ? 1 : 0);
        assert.equal(commands.filter(c => c.command === 'bookmarks.upsert').length, writesBefore);
        assert.equal(await wc.executeJavaScript('window.__confirmCalls'), 0);
        // Add, reopen and update through the real confirmation button.
        await click(shell.webContents, '.browser-address-star'); await wait(300);
        await click(wc, '.cbchrome-action.primary'); assert.equal(records.length, 1);
        const savedId = records[0].id;
        await click(shell.webContents, '.browser-address-star'); await wait(300);
        assert.deepEqual(await wc.executeJavaScript("[...document.querySelectorAll('.cbchrome-bookmark button')].map(b=>b.textContent)"), ['删除', '确认']);
        await wc.executeJavaScript(`(()=>{const i=document.querySelector('.cbchrome-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'updated title');i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        await click(wc, '.cbchrome-action.primary'); assert.equal(records.length, 1);
        assert.equal(records[0].id, savedId); assert.equal(records[0].title, 'updated title');
        records = [{ ...page, id: 'list-delete' }];
        shell.webContents.send('browser:bookmarks-changed', { bookmarks: records });
        await click(shell.webContents, '[aria-label="收藏夹"]'); await wait(300);
        await click(wc, '.cbchrome-delete'); assert.equal(records.length, 0);
        assert.equal(await wc.executeJavaScript('window.__confirmCalls'), 0);
        metrics.push({ theme, saved, toolbar, starStyle, colors });
        await wc.executeJavaScript('window.cobrowserChrome.dismiss()'); await wait(100);
        continue;
      }
      if (process.env.BOOKMARK_STAR_ONLY === '1') {
        assert.equal(await wc.executeJavaScript("document.querySelectorAll('.cbchrome-bookmark button').length"), 2);
        await screenshot(shell.webContents, `${theme}-${saved ? 'saved' : 'new'}-toolbar`);
        metrics.push({ theme, saved, toolbar, starStyle });
        await wc.executeJavaScript('window.cobrowserChrome.dismiss()'); await wait(100);
        continue;
      }
      await wc.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await wc.executeJavaScript(`document.querySelector('.cbchrome-url-input')?.value === ${JSON.stringify(page.url)}`)) break;
        if (attempt === 99) throw Error('bookmark editor did not receive fixture URL');
        await wait(100);
      }
      const ui = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark'),t=document.querySelector('.cbchrome-input'),u=document.querySelector('.cbchrome-url-input');return{buttons:[...m.querySelectorAll('button')].map(b=>b.textContent),title:t.value,titleScroll:t.scrollLeft,url:u.value,urlScroll:u.scrollLeft,padding:getComputedStyle(m).padding,scrollHeight:m.scrollHeight,clientHeight:m.clientHeight}})()`);
      assert.deepEqual(ui.buttons, [saved ? '删除' : '取消', '确认']); assert.equal(ui.titleScroll, 0); assert.equal(ui.urlScroll, 0);
      assert.ok(ui.url.startsWith('https://')); assert.equal(ui.padding, '16px'); assert.equal(ui.scrollHeight, ui.clientHeight);
      assert.equal(await wc.executeJavaScript(`/Not Found|离线缓存|internal|debug-path/.test(document.body.innerText)`), false);
      const geometry = await wc.executeJavaScript(`(()=>{const rect=s=>document.querySelector(s).getBoundingClientRect().toJSON();return{icon:rect('.cbchrome-bookmark .cbchrome-site-icon'),name:rect('.cbchrome-input'),url:rect('.cbchrome-url-input'),fields:rect('.cbchrome-bookmark-fields'),title:!!document.querySelector('.cbchrome-bookmark .cbchrome-title')}})()`);
      assert.equal(geometry.icon.width, 72); assert.equal(geometry.icon.height, 72); assert.equal(geometry.title, false);
      assert.equal(geometry.icon.top, geometry.name.top); assert.equal(geometry.icon.bottom, geometry.url.bottom);
      assert.equal(geometry.name.x, geometry.url.x); assert.equal(geometry.name.width, geometry.url.width);
      assert.equal(geometry.name.x - geometry.icon.right, 12); assert.equal(geometry.url.y - geometry.name.bottom, 8);
      assert.equal(geometry.icon.y + geometry.icon.height / 2, geometry.fields.y + geometry.fields.height / 2);
      const styles = await wc.executeJavaScript(`(()=>{const n=document.querySelector('.cbchrome-input'),u=document.querySelector('.cbchrome-url-input'),b=document.querySelector('.cbchrome-action.primary');return{editable:!u.readOnly,nameBg:getComputedStyle(n).backgroundColor,urlBg:getComputedStyle(u).backgroundColor,nameRadius:getComputedStyle(n).borderRadius,urlRadius:getComputedStyle(u).borderRadius,buttonRadius:getComputedStyle(b).borderRadius,buttonBg:getComputedStyle(b).backgroundColor,urlCursor:u.selectionStart}})()`);
      assert.ok(styles.editable); assert.equal(styles.nameBg, styles.urlBg); assert.equal(styles.nameRadius, styles.urlRadius); assert.equal(styles.buttonRadius, '8px'); assert.equal(styles.urlCursor, 0);
      const bounds = view.getBounds(); assert.equal(bounds.width, 436); assert.equal(bounds.height, 340);
      assert.ok(bounds.y + 28 >= toolbar.star.bottom);
      const viewport = commands.filter(c => c.command === 'view.setBounds').at(-1).args;
      assert.ok(Math.abs(bounds.x + 28 - Math.max(viewport.x, toolbar.star.right - 380)) <= 1);
      await screenshot(shell.webContents, `${theme}-${saved ? 'saved' : 'new'}-toolbar`);
      await screenshot(wc, `${theme}-${saved ? 'saved' : 'new'}-popup`);
      try { fs.writeFileSync(path.join(out, `${theme}-${saved ? 'saved' : 'new'}-window.png`), (await shell.capturePage()).toPNG()); } catch {}
      if (process.env.BOOKMARK_CAPTURE_NATIVE === '1' && systemPreferences.getMediaAccessStatus('screen') === 'granted') {
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1100, height: 650 } });
        const own = sources.find(s => s.id === shell.getMediaSourceId());
        if (own && !own.thumbnail.isEmpty()) fs.writeFileSync(path.join(out, `${theme}-${saved ? 'saved' : 'new'}-native.png`), own.thumbnail.toPNG());
      }
      metrics.push({ theme, saved, toolbar, starStyle, bounds, ui, geometry, styles });
      await wc.executeJavaScript('window.cobrowserChrome.dismiss()'); await wait(100);
    }
  }
  // Targeted UI checks can finish without unrelated editor caret assertions.
  if (process.env.BOOKMARK_STAR_ONLY === '1' || process.env.BOOKMARK_BUTTONS_ONLY === '1') {
    await shell.webContents.executeJavaScript(`(()=>{const i=document.querySelector('.browser-address-input');i.focus();i.select()})()`);
    shell.webContents.insertText('typed address'); await wait(100);
    assert.equal(await shell.webContents.executeJavaScript("document.querySelector('.browser-address-input').value"), 'typed address');
    fs.writeFileSync(path.join(out, 'metrics.json'), JSON.stringify(metrics, null, 2));
    console.log('PASS star four states, popup opens, address typing; button mode also checks colors and immediate editor/list/draft deletion', out);
    browser.destroyAll(); shell.destroy(); app.exit(0); return;
  }
  records = []; shell.webContents.send('browser:bookmarks-changed', { bookmarks: records });
  await click(shell.webContents, '.browser-address-star');
  const view = shell.contentView.children.find(v => v.webContents?.getURL().includes('cobrowser-chrome')), wc = view.webContents;
  const editUrl = async value => { await wc.executeJavaScript(`(()=>{const i=document.querySelector('.cbchrome-url-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,${JSON.stringify(value)});i.dispatchEvent(new Event('input',{bubbles:true}))})()`); await wait(100); };
  const beforeInvalid = commands.filter(c => c.command === 'bookmarks.upsert').length;
  for (const invalid of ['not a url', 'javascript:alert(1)', 'file:///tmp/test', 'https://']) {
    await editUrl(invalid); await click(wc, '.cbchrome-action.primary');
    assert.equal(commands.filter(c => c.command === 'bookmarks.upsert').length, beforeInvalid);
    assert.ok(view.getVisible()); assert.match(await wc.executeJavaScript('document.body.innerText'), /请输入有效的 HTTP\/HTTPS 网址/);
  }
  await editUrl(page.url);
  await click(wc, '.cbchrome-action.primary'); assert.equal(records.length, 1);
  await click(shell.webContents, '.browser-address-star');
  await wc.executeJavaScript(`(()=>{const i=document.querySelector('.cbchrome-input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'更新后的标题');i.dispatchEvent(new Event('input',{bubbles:true}))})()`);
  await click(wc, '.cbchrome-action.primary'); assert.equal(records.length, 1); assert.equal(records[0].title, '更新后的标题');
  let confirmations = 0;
  wc.debugger.on('message', (_e, method) => { if (method === 'Page.javascriptDialogOpening') { confirmations++; void wc.debugger.sendCommand('Page.handleJavaScriptDialog', { accept: false }); } });
  await wc.debugger.sendCommand('Page.enable');
  await click(shell.webContents, '.browser-address-star'); await click(wc, '.cbchrome-action.danger'); assert.equal(records.length, 0);
  await click(shell.webContents, '.browser-address-star');
  const deletes = commands.filter(c => c.command === 'bookmarks.delete').length;
  await click(wc, '.cbchrome-action.cancel'); assert.equal(commands.filter(c => c.command === 'bookmarks.delete').length, deletes);
  assert.equal(confirmations, 0); assert.equal(view.getVisible(), false);
  // Mouse-down on the inline button preserves input focus and selection; no form submit.
  await shell.webContents.executeJavaScript(`(()=>{const i=document.querySelector('.browser-address-input');i.focus();i.select()})()`);
  shell.webContents.insertText('typed address'); await wait(100);
  const navCount = commands.filter(c => c.command === 'navigate').length;
  await click(shell.webContents, '.browser-address-star');
  assert.equal(await shell.webContents.executeJavaScript('document.activeElement.className'), 'browser-address-input');
  assert.equal(await shell.webContents.executeJavaScript('document.querySelector(".browser-address-input").value'), 'typed address');
  assert.equal(commands.filter(c => c.command === 'navigate').length, navCount);
  await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
  await click(shell.webContents, '[aria-label="收藏夹"]'); assert.equal(view.getBounds().width, 476);
  await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
  await click(shell.webContents, '[aria-label="更多"]'); metrics.push({ mode: 'menu', bounds: view.getBounds() });
  assert.equal(view.getBounds().width, 296); assert.equal(view.getBounds().height, 144);
  await wc.executeJavaScript('window.cobrowserChrome.setMode("proxy")'); metrics.push({ mode: 'proxy', bounds: view.getBounds() });
  assert.equal(view.getBounds().width, 296); assert.equal(view.getBounds().height, 197);
  await wc.executeJavaScript('window.cobrowserChrome.setMode("settings")'); metrics.push({ mode: 'settings', bounds: view.getBounds() });
  const viewport = commands.filter(c => c.command === 'view.setBounds').at(-1).args;
  assert.deepEqual(view.getBounds(), Object.fromEntries(['x', 'y', 'width', 'height'].map(k => [k, Math.round(viewport[k])])));
  await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
  await cmd('view.setBounds', { ...viewport, width: 320 });
  await cmd('chrome.toggle', { mode: 'bookmark', page }); await wait(200);
  assert.equal(view.getBounds().width, 376);
  // Native setBounds is asynchronous with respect to renderer resize/layout.
  for (let i = 0; i < 20 && await wc.executeJavaScript('innerHeight') !== view.getBounds().height; i++) await wait(100);
  await screenshot(wc, 'narrow-popup');
  const narrow = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark'),u=document.querySelector('.cbchrome-url-input');const initial=u.scrollLeft;u.scrollLeft=u.scrollWidth;const scrolled=u.scrollLeft;u.dispatchEvent(new FocusEvent('focusout',{bubbles:true}));return{height:m.clientHeight,scrollHeight:m.scrollHeight,width:m.clientWidth,scrollWidth:m.scrollWidth,initial,scrolled,reset:u.scrollLeft}})()`);
  assert.equal(narrow.height, narrow.scrollHeight, JSON.stringify({ narrow, bounds: view.getBounds(), viewport })); assert.equal(narrow.width, narrow.scrollWidth);
  assert.equal(narrow.initial, 0); assert.ok(narrow.scrolled > 0); assert.equal(narrow.reset, 0);
  await screenshot(wc, 'narrow-popup');
  metrics.push({ mode: 'bookmark-narrow', bounds: view.getBounds(), narrow });
  await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
  await cmd('view.setBounds', viewport);
  // Editable URL updates the existing record, not a duplicate; a new origin
  // must not inherit the old site's icon. User typing remains ordinary input.
  await click(shell.webContents, '.browser-address-star'); await click(wc, '.cbchrome-action.primary');
  const editedId = records[0].id;
  await click(shell.webContents, '.browser-address-star');
  await wc.executeJavaScript(`(()=>{const i=document.querySelector('.cbchrome-url-input');i.focus();i.select()})()`);
  wc.insertText('https://edited.example/path?source=bookmark'); await wait(100);
  await click(wc, '.cbchrome-action.primary');
  assert.equal(records.length, 1); assert.equal(records[0].id, editedId);
  assert.equal(records[0].url, 'https://edited.example/path?source=bookmark'); assert.equal(records[0].iconUrl, '');
  // Backend failures must never become layout rows or raw text, and must not
  // falsely close a failed write as if it succeeded. Exercise rejected IPC too.
  for (const operation of ['bookmarks.upsert', 'bookmarks.delete']) {
    for (const thrown of [false, true]) {
      records = operation.endsWith('delete') ? [{ ...page, id: 'legacy-no-icon' }] : [];
      await cmd('chrome.toggle', { mode: 'bookmarks' }); await wait(100);
      await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
      await cmd('chrome.toggle', { mode: 'bookmark', page }); await wait(200);
      failure = operation + (thrown ? ':throw' : '');
      await click(wc, operation.endsWith('delete') ? '.cbchrome-action.danger' : '.cbchrome-action.primary');
      const result = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark');return{text:m.innerText,height:m.clientHeight,scrollHeight:m.scrollHeight}})()`);
      assert.ok(view.getVisible()); assert.equal(result.height, result.scrollHeight);
      assert.ok(result.text.includes(operation.endsWith('delete') ? '未删除，请重试' : '未保存，请重试'));
      assert.doesNotMatch(result.text, /Not Found|internal|debug-path|离线缓存/);
      metrics.push({ failure, result }); failure = '';
      await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
    }
  }
  // Real isolated preload extraction, including relative manifest assets and SPA links.
  for (const kind of ['large', 'manifest', 'small', 'broken', 'none', 'dynamic']) {
    console.log('icon scenario', kind);
    const url = `https://example.test/icons?icons=${kind}`;
    await cmd('navigate', { url }); await wait(900);
    const site = webContents.getAllWebContents().find(w => w.getURL() === url);
    assert.ok(site); site.setAudioMuted(true);
    if (kind === 'dynamic') {
      await site.executeJavaScript(`(()=>{const l=document.createElement('link');l.rel='apple-touch-icon';l.href='/icon-dynamic.svg';l.sizes='180x180';document.head.append(l)})()`); await wait(400);
    }
    const getCandidates = async () => {
      const state = await cmd('get_state');
      const find = obj => { if (!obj || typeof obj !== 'object') return null; if (obj.url === url && Array.isArray(obj.iconCandidates)) return obj.iconCandidates; for (const value of Object.values(obj)) { const result = find(value); if (result) return result; } return null; };
      return find(state) || [];
    };
    const candidates = await getCandidates();
    if (kind === 'large') assert.ok(candidates[0]?.includes('icon-touch'));
    if (kind === 'manifest') assert.ok(candidates[0]?.includes('/icon-manifest'));
    if (kind === 'dynamic') assert.ok(candidates[0]?.includes('icon-dynamic'));
    for (const theme of ['light', 'dark']) {
      nativeTheme.themeSource = theme;
      await cmd('chrome.toggle', { mode: 'bookmark', page: { url, title: page.title, iconCandidates: candidates } }); await wait(700);
      if (kind === 'dynamic' && theme === 'light') {
        // A late lower-priority candidate must not leave the already cached first image hidden.
        await site.executeJavaScript(`(()=>{const l=document.createElement('link');l.rel='icon';l.href='/icon-small.svg';l.sizes='16x16';document.head.append(l)})()`);
        await wait(600);
      }
      const icon = await wc.executeJavaScript(`(()=>{const e=document.querySelector('.cbchrome-site-icon'),i=e.querySelector('img');return{kind:e.dataset.iconKind,src:i?.dataset.iconUrl,rect:e.getBoundingClientRect().toJSON(),image:i?.getBoundingClientRect().toJSON()}})()`);
      assert.equal(icon.kind, ['large', 'manifest', 'dynamic'].includes(kind) ? 'large' : ['small', 'broken'].includes(kind) ? 'favicon' : 'placeholder');
      if (icon.kind === 'large') assert.equal(icon.image.width, 72);
      if (icon.kind === 'favicon') assert.equal(icon.image.width, 16);
      await screenshot(wc, `${theme}-icon-${kind}`); metrics.push({ theme, kind, candidates, icon });
      await click(wc, '.cbchrome-action.primary');
      assert.equal(records.find(r => r.url === url).iconUrl, icon.kind === 'placeholder' ? '' : icon.src);
    }
  }
  if (process.env.BOOKMARK_LIVE_SITES === '1') {
    offline = true;
    for (const url of ['https://www.bilibili.com/', 'https://www.bilibili.com/video/BV1j9pS6fEnr/?spm_id_from=333.1007.tianma.1-1-1.click', 'https://github.com/', 'https://www.zhihu.com/']) {
      // Don't let the previous site's beforeunload/navigation handling interfere
      // with an unrelated site's screenshot. Each gets its own isolated tab.
      const previousIds = new Set(webContents.getAllWebContents().map(w => w.id));
      const findSite = () => webContents.getAllWebContents().find(w => !previousIds.has(w.id) && w.getURL().startsWith(new URL(url).origin));
      const navigation = await cmd('navigate', { url, new_tab: true }); await wait(4000);
      let site = findSite();
      if (!site) { await cmd('navigate', { url }); await wait(5000); site = findSite(); }
      assert.ok(site, `live site not loaded: ${url} ${JSON.stringify(navigation)}`);
      site.setAudioMuted(true);
      const actualUrl = site.getURL();
      const state = await cmd('get_state');
      const find = obj => { if (!obj || typeof obj !== 'object') return null; if (obj.url === actualUrl && Array.isArray(obj.iconCandidates)) return obj.iconCandidates; for (const value of Object.values(obj)) { const result = find(value); if (result) return result; } return null; };
      const candidates = find(state) || [];
      const links = await site.executeJavaScript(`Array.from(document.querySelectorAll('link[rel]')).filter(x=>/icon|manifest/.test(x.rel)).map(x=>({rel:x.rel,href:x.href,sizes:x.getAttribute('sizes')}))`);
      for (const theme of ['light', 'dark']) {
        nativeTheme.themeSource = theme;
        await click(shell.webContents, '.browser-address-star'); await wait(2500);
        const icon = await wc.executeJavaScript(`(()=>{const e=document.querySelector('.cbchrome-site-icon'),i=e.querySelector('img');return{kind:e.dataset.iconKind,src:i?.dataset.iconUrl,naturalWidth:i?.naturalWidth,naturalHeight:i?.naturalHeight}})()`);
        const layout = await wc.executeJavaScript(`(()=>{const m=document.querySelector('.cbchrome-bookmark'),u=document.querySelector('.cbchrome-url-input');return{text:m.innerText,height:m.clientHeight,scrollHeight:m.scrollHeight,width:m.clientWidth,scrollWidth:m.scrollWidth,url:u.value,urlScroll:u.scrollLeft,buttons:[...m.querySelectorAll('button')].map(x=>({text:x.innerText,bottom:x.getBoundingClientRect().bottom})),bottom:m.getBoundingClientRect().bottom}})()`);
        assert.doesNotMatch(layout.text, /离线缓存|Not Found|internal|debug-path/);
        assert.equal(layout.height, layout.scrollHeight); assert.equal(layout.width, layout.scrollWidth);
        assert.equal(layout.urlScroll, 0); assert.ok(layout.url.startsWith('https://'));
        assert.ok(layout.buttons.every(b => b.bottom <= layout.bottom));
        assert.equal(icon.kind, 'large', `real site icon ${actualUrl}`);
        const label = new URL(url).hostname + (new URL(url).pathname.includes('/video/') ? '-video' : '');
        await screenshot(wc, `${theme}-${label}`);
        metrics.push({ live: url, actualUrl, title: site.getTitle(), theme, candidates, links, icon, layout });
        await wc.executeJavaScript('window.cobrowserChrome.dismiss()');
      }
    }
  }
  fs.writeFileSync(path.join(out, 'metrics.json'), JSON.stringify(metrics, null, 2));
  console.log('PASS inline star, themes, unified popup, save/update/delete/confirmation, draft discard, input focus, list/menu/proxy/settings', out);
  browser.destroyAll(); shell.destroy(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
