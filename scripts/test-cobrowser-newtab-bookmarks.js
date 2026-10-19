// Real WebContentsView, fake server/data, no running desktop or user data touched.
// ./node_modules/.bin/electron scripts/test-cobrowser-newtab-bookmarks.js --user-data-dir=/tmp/flops-probe-<uuid>
const { app, BrowserWindow, nativeTheme, webContents } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile.startsWith('/tmp/flops-probe-')) throw Error('isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const ctx = { origin: 'user', conversationId: 'newtab-bookmark-probe' };
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
const delay = ms => new Promise(r => setTimeout(r, ms));
async function until(fn) { for (let i = 0; i < 100; i++) { const value = await fn(); if (value) return value; await delay(60); } throw Error('timeout'); }
let server, shell, records = [], offline = false;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 90000).unref();
app.whenReady().then(async () => {
  server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    let data = body ? JSON.parse(body) : {};
    if (req.url.startsWith('/icon')) {
      const size = req.url.includes('small') ? 16 : 512;
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100"><rect width="100" height="100" fill="#42a5c9"/><path d="M20 30h60v45H20z M35 15l15 15 15-15" fill="none" stroke="white" stroke-width="8"/></svg>`); return;
    }
    if (req.url.includes('favicon') || req.url.includes('broken')) { res.writeHead(404); res.end('Not Found: internal error'); return; }
    if (req.url === '/api/cobrowser/bookmarks') {
      if (offline) { res.writeHead(500); res.end('internal error'); return; }
      if (req.method === 'POST') { data = { ...data, id: data.id || 'probe-added' }; records = [...records.filter(x => x.id !== data.id), data]; }
      data = { ok: true, bookmarks: records, bookmark: data };
    } else if (req.url.startsWith('/api/cobrowser/bookmarks/')) { const id = req.url.split('/').at(-1); records = records.filter(x => x.id !== id).map(x => x.parentFolderId === id ? { ...x, parentFolderId: null } : x); data = { ok: true, deleted: true, bookmarks: records }; }
    else if (req.url === '/api/cobrowser/windows/open') data = { ok: true, window: { window_id: 'newtab-1234567890abcdef', special: 'newtab', url: 'flops://newtab', owner_conversation_id: ctx.conversationId } };
    else if (req.url.startsWith('/api/')) data = { ok: true, windows: [], window_ids: [] };
    else { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>Local bookmark destination</title><h1>Destination</h1>'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const fixtures = [
    { id: 'large', title: '大图标 · 网站快捷方式', url: base + '/large', iconUrl: base + '/icon-large' },
    { id: 'small', title: '小 favicon · 保持原尺寸', url: base + '/small', iconUrl: base + '/icon-small' },
    { id: 'missing', title: '无图标 · 字母占位', url: base + '/missing', iconUrl: base + '/broken' },
    { id: 'old', title: '旧收藏：没有 iconUrl 字段的很长标题也不会撑开网格', url: base + '/old' },
  ];
  async function testFolders() {
  const folders = ['Nine', 'Three', 'Empty'].map(name => ({ id: name, type: 'folder', name, parentFolderId: null }));
  const children = Array.from({ length: 13 }, (_, i) => ({ ...fixtures[i % 4], id: 'child-' + i, title: 'Site ' + i, url: base + '/child-' + i, parentFolderId: i < 10 ? 'Nine' : 'Three' }));
  records = [...folders, ...children, fixtures[0]];
  await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
  for (const theme of ['light', 'dark']) {
    nativeTheme.themeSource = theme; await delay(200);
    assert.equal(await js("document.querySelectorAll('.bookmark').length"), 4);
    assert.equal(await js("document.querySelectorAll('.folder-cell').length"), 27);
    assert.equal(await js("document.querySelector('[data-id=Nine]').querySelectorAll('.folder-cell .icon').length"), 9);
    assert.equal(await js("document.querySelector('[data-id=Three]').querySelectorAll('.folder-cell .icon').length"), 3);
    assert.equal(await js("document.querySelector('[data-id=Empty]').querySelectorAll('.folder-cell .icon').length"), 0);
    await delay(200);
    fs.writeFileSync(path.join(out, `${theme}-folders.png`), (await page.capturePage()).toPNG());
    await js("document.querySelector('[data-id=Nine]').click()"); await delay(200);
    assert.equal(page.isDestroyed(), false);
    assert.equal(await js("document.querySelectorAll('.bookmark').length"), 10);
    assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), 0);
    fs.writeFileSync(path.join(out, `${theme}-folder-inside.png`), (await page.capturePage()).toPNG());
    await js("document.querySelector('.folder-back').click(); document.querySelector('[data-id=Empty]').click()");
    assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), 6);
    assert.equal(await js("document.querySelector('.empty').textContent"), '文件夹里还没有收藏');
    await delay(100);
    fs.writeFileSync(path.join(out, `${theme}-folder-empty.png`), (await page.capturePage()).toPNG());
    await js("document.querySelector('.folder-back').click()");
  }
  await cmd('view.setBounds', { x: 0, y: 0, width: 320, height: 500 }); await delay(200);
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  fs.writeFileSync(path.join(out, 'narrow-folders.png'), (await page.capturePage()).toPNG());
  await cmd('view.setBounds', { x: 0, y: 0, width: 900, height: 660 }); await delay(200);
  await cmd('bookmarks.upsert', { type: 'folder', id: 'Nine', name: 'Renamed', parentFolderId: null });
  await until(() => js("document.querySelector('[data-id=Nine] .label').textContent === 'Renamed'"));
  await cmd('bookmarks.upsert', { ...children[0], parentFolderId: 'Three' });
  await until(() => js("document.querySelector('[data-id=Three]').querySelectorAll('.folder-cell .icon').length === 4"));
  await js("document.querySelector('[data-id=Three]').click()");
  await cmd('bookmarks.delete', { id: 'Three' });
  await until(() => js("document.querySelector('.folder-nav').hidden && document.querySelectorAll('.bookmark').length === 7"));
  }
  records = fixtures;
  shell = new BrowserWindow({ show: false, width: 900, height: 700 });
  await shell.loadURL('about:blank'); shell.showInactive();
  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  await cmd('env.identify', { executorId: 'probe-local', serverBaseUrl: base, accessToken: 'probe-only' });
  await cmd('tab.new');
  const page = await until(() => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-home.html') && !w.isLoading()));
  await cmd('view.setBounds', { x: 0, y: 0, width: 900, height: 660 });
  await cmd('view.setVisible', { visible: true });
  const js = code => page.executeJavaScript(code);
  await until(() => js("document.querySelectorAll('.bookmark').length === 4 && document.querySelectorAll('[data-kind=large]').length === 1 && document.querySelectorAll('[data-kind=favicon]').length === 1"));
  const out = path.join(profile, 'screenshots'); fs.mkdirSync(out);
  for (const theme of ['light', 'dark']) {
    nativeTheme.themeSource = theme;
    await delay(150);
    for (const count of [0, 1, 6, 7]) {
      records = Array.from({ length: count }, (_, i) => ({ ...fixtures[i % fixtures.length], id: String(i), url: base + '/fixture-' + i }));
      await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
      await delay(250);
      assert.equal(await js("document.querySelectorAll('.bookmark').length"), count);
      assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), Math.max(0, 6 - count));
      assert.equal(await js("[...document.querySelectorAll('.bookmark-slot')].every(e => e.tabIndex === -1 && e.getAttribute('aria-hidden') === 'true' && getComputedStyle(e).pointerEvents === 'none')"), true);
      await js("document.querySelector('.bookmark-slot')?.click()");
      assert.equal(page.isDestroyed(), false);
      assert.equal(await js("/Not Found|internal error|未保存/.test(document.body.innerText)"), false);
      const image = await page.capturePage();
      fs.writeFileSync(path.join(out, `${theme}-${count}-bookmarks.png`), image.toPNG());
    }
  }
  await testFolders();
  records = fixtures;
  await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
  offline = true;
  const cached = await js('window.__flopsHomeBookmarks.list()');
  assert.equal(cached.stale, true); assert.equal(cached.bookmarks.length, 4);
  offline = false;
  await cmd('bookmarks.upsert', { url: base + '/added', title: 'Live update' });
  await until(() => js("document.querySelectorAll('.bookmark').length === 5"));
  assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), 1);
  await cmd('bookmarks.delete', { id: 'probe-added' });
  await until(() => js("document.querySelectorAll('.bookmark').length === 4"));
  assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), 2);
  records = fixtures.slice(0, 1);
  await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
  await cmd('view.setBounds', { x: 0, y: 0, width: 320, height: 500 });
  await until(() => js("document.querySelectorAll('.bookmark-slot').length === 1"));
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  fs.writeFileSync(path.join(out, 'narrow-1-bookmark.png'), (await page.capturePage()).toPNG());
  for (const count of [0, 2, 3]) {
    records = fixtures.slice(0, count);
    await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
    assert.equal(await js("document.querySelectorAll('.bookmark-slot').length"), Math.max(0, 2 - count));
    assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  }
  records = fixtures.slice(0, 1);
  await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
  await cmd('view.setBounds', { x: 0, y: 0, width: 900, height: 660 });
  await until(() => js("document.querySelectorAll('.bookmark-slot').length === 5"));
  records = Array.from({ length: 80 }, (_, i) => ({ id: String(i), title: 'Bookmark ' + i, url: base + '/item-' + i }));
  await js("(async()=>render(await window.__flopsHomeBookmarks.list()))()");
  await cmd('view.setBounds', { x: 0, y: 0, width: 320, height: 500 });
  await delay(200);
  assert.equal(await js('document.documentElement.scrollWidth <= innerWidth'), true);
  assert.equal(await js('document.documentElement.scrollHeight > innerHeight'), true);
  await js("document.querySelector('.bookmark').click()", true);
  await until(() => page.isDestroyed());
  const state = await cmd('get_state');
  assert.equal(state.tabs.length, 1); assert(state.tabs[0].globalId.startsWith('probe-local:'));
  const destination = await until(() => webContents.getAllWebContents().find(w => w.getURL() === base + '/item-0'));
  assert.equal(await destination.executeJavaScript("typeof window.__flopsHomeBookmarks"), 'undefined');
  console.log(JSON.stringify({ pass: true, screenshots: out, checks: ['light/dark populated/empty', 'folder 9/3/0 mosaic', 'folder enter/back', 'rename/move/delete refresh', 'large/small/missing icons', 'offline cache', 'edit/delete broadcast', '320px overflow', '80 items scroll', 'one local replacement tab', 'website has no bookmark capability'] }));
  browser.destroyAll(); shell.destroy(); server.close(); app.exit(0);
}).catch(error => { console.error(error); browser.destroyAll(); if (server) server.close(); app.exit(1); });
