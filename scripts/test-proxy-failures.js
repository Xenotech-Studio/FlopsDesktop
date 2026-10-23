const { app, BrowserWindow, ipcMain, webContents, nativeTheme, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
let appRoot = path.resolve(__dirname, '..');
if (process.env.PROBE_DIST) {
  appRoot = path.join(profile, 'app'); fs.mkdirSync(appRoot, { recursive: true });
  fs.symlinkSync(path.resolve(__dirname, '../bridge'), path.join(appRoot, 'bridge'), 'dir');
  fs.symlinkSync(path.resolve(process.env.PROBE_DIST), path.join(appRoot, 'dist'), 'dir');
}
app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.example.test 127.0.0.1, MAP *.failure-one.test 127.0.0.1, MAP *.failure-two.test 127.0.0.1, MAP *.failure-three.test 127.0.0.1');
Object.defineProperty(app, 'isPackaged', { value: true });
app.on('window-all-closed', () => {}); setTimeout(() => app.exit(2), 90000).unref();
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 200; i += 1) { if (await fn()) return; await wait(50); } throw new Error('timeout'); }

app.whenReady().then(async () => {
  const proxy = require('../main/cobrowserProxy');
  const origin = http.createServer((req, res) => {
    if (req.url.startsWith('/api/')) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, windows: [], bookmarks: [] })); return; }
    if (req.url === '/bad') { req.socket.destroy(); return; }
    res.setHeader('Content-Type', 'text/html'); res.end('<title>Proxy menu probe</title>OK');
  });
  const forward = http.createServer((_req, res) => res.end('via proxy'));
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
  await new Promise(resolve => forward.listen(0, '127.0.0.1', resolve));
  const port = origin.address().port, proxyPort = forward.address().port;
  const browser = require('../main/browserView');
  const command = (name, args = {}) => browser.execCommand(name, args, { origin: 'user', conversationId: 'proxy-menu-probe' });
  const shell = new BrowserWindow({ show: false, width: 1000, height: 750, webPreferences: { sandbox: true, preload: path.resolve(__dirname, '../bridge/preload.js') } });
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; }); ipcMain.handle('app:getVersion', () => 'probe');
  for (const [name, value] of [['getCobrowserZoom', 1], ['getCobrowserWebApiGrants', []], ['getCobrowserTrustedInsecureOrigins', []], ['getCobrowserDevtoolsEnhanced', false]]) ipcMain.handle(`core:settings:${name}`, () => value);
  browser.configure({ getMainWindow: () => shell, appRoot }); browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank'); shell.showInactive();
  await command('env.identify', { executorId: 'proxy-probe', serverBaseUrl: `http://127.0.0.1:${port}`, accessToken: 'isolated' });
  await proxy.saveConfig({ mode: 'auto', server: { host: '127.0.0.1', port: proxyPort, protocol: 'http' }, rules: [], fallback: 'direct' });
  const tabA = await command('tab.new', { url: `http://www.example.test:${port}/` });
  await command('view.setBounds', { x: 0, y: 60, width: 1000, height: 650 }); await command('view.setVisible', { visible: true, owner: 'pane' });
  let page; await until(() => { page = webContents.getAllWebContents().find(item => item.getURL() === `http://www.example.test:${port}/`); return page && !page.isLoading(); });
  await command('chrome.toggle', { mode: 'proxy', anchorX: 800, page: { url: page.getURL(), title: page.getTitle() } });
  let chrome; await until(() => { chrome = webContents.getAllWebContents().find(item => item.getURL().includes('cobrowser-chrome')); return chrome && !chrome.isLoading(); });
  const js = code => chrome.executeJavaScript(code);
  const clickText = text => js(`(() => { const button = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(text)}); if (!button) throw new Error('missing button'); button.click(); })()`);
  await until(() => js("document.body.innerText.includes('example.test')"));
  const chooseCurrent = action => js(`(() => { const select = document.querySelector('[aria-label^="当前域名"]'); select.value = ${JSON.stringify(action)}; select.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await chooseCurrent('proxy'); await until(() => proxy.publicState().rules.some(rule => rule.pattern === '*.example.test' && rule.action === 'proxy'));
  await until(async () => (await session.fromPartition('persist:flopsbrowser').resolveProxy('http://www.example.test/')).startsWith('PROXY '));
  assert.equal(proxy.publicState().rules.filter(rule => rule.pattern === '*.example.test').length, 1);
  await chooseCurrent('direct'); await until(() => proxy.publicState().rules.some(rule => rule.pattern === '*.example.test' && rule.action === 'direct'));
  await until(async () => (await session.fromPartition('persist:flopsbrowser').resolveProxy('http://www.example.test/')) === 'DIRECT');
  assert.equal(proxy.publicState().rules.filter(rule => rule.pattern === '*.example.test').length, 1, 'current-domain choice updates instead of appending');

  const fail = host => page.executeJavaScript(`fetch('http://${host}:${port}/bad').catch(() => null); void 0`);
  await fail('cdn.failure-one.test'); await fail('img.failure-two.test'); await until(() => proxy.publicState(tabA.id).failures.length === 2);
  await until(() => js("document.body.innerText.includes('2 个资源加载失败')"));
  assert.ok(await js("document.body.innerText.includes('当前域名: example.test')"));
  for (const theme of ['light', 'dark']) { nativeTheme.themeSource = theme; await wait(250); fs.writeFileSync(path.join(profile, `proxy-menu-${theme}.png`), (await chrome.capturePage()).toPNG()); }
  await proxy.setMode('direct');
  await until(() => js("!document.body.innerText.includes('当前域名: example.test')"));
  assert.ok(await js("document.body.innerText.includes('2 个资源加载失败')"), 'failure entry remains outside auto mode');
  await clickText('2 个资源加载失败'); await until(() => js("document.querySelectorAll('[type=checkbox]').length === 2"));
  assert.equal(await js("[...document.querySelectorAll('[type=checkbox]')].every(x => x.checked)"), true);
  for (const theme of ['light', 'dark']) { nativeTheme.themeSource = theme; await wait(250); fs.writeFileSync(path.join(profile, `proxy-failures-${theme}.png`), (await chrome.capturePage()).toPNG()); }
  const tabB = await command('tab.new', { url: `http://www.example.test:${port}/b` });
  let pageB; await until(() => { pageB = webContents.getAllWebContents().find(w => w.getURL() === `http://www.example.test:${port}/b`); return pageB && !pageB.isLoading(); });
  await pageB.executeJavaScript(`fetch('http://b1.failure-three.test:${port}/bad').catch(() => null); void 0`);
  await until(() => proxy.publicState(tabB.id).failures.length === 1);
  // Use a distinct base domain for B, then verify the live secondary menu switches tabs.
  assert.equal(proxy.publicState(tabA.id).failures.length, 2);
  await js("window.cobrowserChrome.setMode('proxyFailures')");
  await until(() => js("document.querySelectorAll('[type=checkbox]').length === 1"));
  assert.ok(await js("document.body.innerText.includes('*.failure-three.test') && !document.body.innerText.includes('*.failure-one.test') && !document.body.innerText.includes('*.failure-two.test')"));
  const stale = await js(`window.cobrowserChrome.addProxyConditions({source:'failures', tabId:${JSON.stringify(tabA.id)}, domains:['failure-one.test'], action:'proxy'})`);
  assert.equal(stale.ok, false, 'stale tab action rejected');
  await js("window.cobrowserChrome.setMode('proxy')");
  await until(() => js("document.body.innerText.includes('1 个资源加载失败')"));
  await command('tab.activate', { id: tabA.id });
  await until(() => js("document.body.innerText.includes('2 个资源加载失败')"));
  await clickText('2 个资源加载失败');
  await until(() => js("document.querySelectorAll('[type=checkbox]').length === 2"));
  assert.ok(await js("document.body.innerText.includes('*.failure-one.test') && document.body.innerText.includes('*.failure-two.test') && !document.body.innerText.includes('*.failure-three.test')"));
  await clickText('应用'); await until(() => proxy.publicState(tabA.id).failures.length === 0);
  assert.equal(proxy.publicState(tabB.id).failures.length, 1, 'applying A preserves B');
  assert.equal(proxy.publicState().mode, 'direct', 'failure rules do not change the active mode');
  for (const pattern of ['*.failure-one.test', '*.failure-two.test']) assert.ok(proxy.publicState().rules.some(rule => rule.pattern === pattern && rule.action === 'proxy'));
  await command('chrome.toggle', { mode: 'proxy', anchorX: 800 }); await wait(200);
  assert.equal(await js("document.body.innerText.includes('资源加载失败')"), false);
  assert.equal(await js("document.body.innerText.includes('example.test')"), false, 'current-domain choice is hidden outside auto mode');
  await fail('cdn.failure-one.test'); await fail('img.failure-two.test');
  await until(() => proxy.publicState(tabA.id).failures.length === 2);
  await command('tab.close', { id: tabA.id });
  await until(() => proxy.publicState(tabA.id).failures.length === 0);
  assert.equal(proxy.publicState(tabB.id).failures.length, 1, 'closing A preserves B failures');
  await command('tab.activate', { id: tabB.id });
  await js("window.cobrowserChrome.setMode('proxy')");
  await until(() => js("document.body.innerText.includes('1 个资源加载失败')"));
  await clickText('1 个资源加载失败');
  await until(() => js("document.querySelectorAll('[type=checkbox]').length === 1"));
  await clickText('应用');
  await until(() => proxy.publicState(tabB.id).failures.length === 0);
  await command('chrome.toggle', { mode: 'proxy', anchorX: 800 });
  await until(() => js("!document.body.innerText.includes('资源加载失败')"));
  await clickText('设置…');
  await until(() => js("!!document.querySelector('.cbproxy') || document.body.innerText.includes('代理服务器')"));
  const stored = JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8')).cobrowserProxy;
  assert.equal(stored.mode, 'direct'); assert.equal(stored.rules.filter(rule => rule.pattern === '*.example.test').length, 1);
  console.log(JSON.stringify({ pass: true, profile, screenshots: ['proxy-menu-light.png', 'proxy-menu-dark.png', 'proxy-failures-light.png', 'proxy-failures-dark.png'], stored }));
  browser.destroyAll(); shell.destroy(); origin.close(); forward.close(); app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
