// ./node_modules/.bin/electron scripts/test-cobrowser-ua-oopif.cjs --user-data-dir=/tmp/flops-probe-<unique>
// Local-only. No credentials, external pages, core, security overrides or dependencies.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const Module = require('node:module'), assert = require('node:assert/strict');
const crypto = require('node:crypto');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert(profile.startsWith('/tmp/flops-probe-'), 'isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const root = path.resolve(__dirname, '..');
const nativeUA = app.userAgentFallback;
const entry = require('./cobrowser-ua-test-bootstrap.cjs')(root);
const expected = nativeUA.replace(/\sElectron\/[^\s]+/g, '');
assert.equal(app.userAgentFallback, expected);
const source = fs.readFileSync(path.join(root, 'main/browserView.js'), 'utf8');
const hash = text => crypto.createHash('sha256').update(text).digest('hex');
const result = { versions: process.versions, hashes: { entry: hash(entry), browser: hash(source) }, samples: [], requests: [], overrides: [] };
const wait = ms => new Promise(r => setTimeout(r, ms));
const inspect = `(async()=>({ua:navigator.userAgent,secure:isSecureContext,webdriver:navigator.webdriver,
 ch:await navigator.userAgentData.getHighEntropyValues(['fullVersionList','platformVersion','architecture','bitness'])}))()`;
let server, shell, browser, port, finished = false, baseline;
function finish(error) {
  if (finished) return; finished = true;
  result.error = error ? String(error.stack || error) : null;
  fs.writeFileSync(path.join(profile, 'ua-oopif.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ pass: !error, profile, samples: result.samples.length, error: result.error }));
  browser?.destroyAll(); shell?.destroy(); server?.close(); app.exit(error ? 1 : 0);
}
setTimeout(() => finish(Error('test deadline')), 45000).unref();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  app.dock?.hide(); ipcMain.handle('app:getVersion', () => app.getVersion());
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://' + req.headers.host);
    result.requests.push({ url: u.href, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => k==='user-agent'||k.startsWith('sec-ch-ua')||k==='sec-fetch-site')) });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Accept-CH', 'Sec-CH-UA, Sec-CH-UA-Platform, Sec-CH-UA-Mobile, Sec-CH-UA-Full-Version-List');
    if (u.pathname === '/echo' || u.pathname === '/favicon.ico') return res.end('ok');
    const child = `http://${u.hostname==='localhost'?'127.0.0.1':'localhost'}:${port}/child${u.search}`;
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><title>Local UA</title>${u.pathname==='/parent'?`<iframe src="${child}"></iframe>`:''}<script>fetch('/echo${u.search}&frame=${u.pathname.slice(1)}')</script>`);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); port = server.address().port;
  for (const ses of [session.defaultSession, session.fromPartition('persist:flopsbrowser'), session.fromPartition('ua-explicit')]) {
    await ses.setProxy({ mode: 'direct' });
    ses.webRequest.onBeforeRequest((d, cb) => {
      let allowed = d.url === 'about:blank';
      try { const u = new URL(d.url); allowed = ['127.0.0.1','localhost'].includes(u.hostname) && u.port === String(port); } catch {}
      cb({ cancel: !allowed });
    });
  }
  shell = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  async function sample(wc, label) {
    await wait(500);
    const frames = [];
    for (const f of wc.mainFrame.framesInSubtree) frames.push({ processId: f.processId, value: await f.executeJavaScript(inspect) });
    assert.equal(frames.length, 2); assert.notEqual(frames[0].processId, frames[1].processId);
    for (const f of frames) {
      assert.equal(f.value.ua, expected); assert(f.value.secure); assert.equal(f.value.webdriver, false);
      assert.equal(f.value.ch.fullVersionList.find(x => x.brand==='Chromium').version, process.versions.chrome);
      baseline ||= f.value.ch; assert.deepEqual(f.value.ch, baseline);
    }
    assert.equal(wc.getUserAgent(), expected);
    result.samples.push({ label, frames }); return frames[0].processId;
  }
  await shell.loadURL(`http://127.0.0.1:${port}/parent?case=internal`);
  await sample(shell.webContents, 'internal-default-session');
  const file = path.join(root, 'main/browserView.js'), mod = new Module(file, module);
  mod.filename = file; mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(source+'\nmodule.exports.uaTest={windows};', file); browser = mod.exports;
  browser.configure({ getMainWindow: () => shell, appRoot: root, app });
  const r = await browser.execCommand('navigate', { new_tab: true, wait: false, url: `http://127.0.0.1:${port}/parent?case=browser` }, { origin: 'user', conversationId: 'ua-test' });
  const wc = browser.uaTest.windows.get(r.id).view.webContents;
  const before = await sample(wc, 'browser-initial');
  wc.reload(); await sample(wc, 'browser-reload');
  await wc.loadURL(`http://localhost:${port}/parent?case=swap`);
  assert.notEqual(await sample(wc, 'browser-site-swap'), before);
  for (const blank of [false, true]) {
    const ids = new Set(browser.uaTest.windows.keys());
    const target = `http://127.0.0.1:${port}/parent?case=popup-${blank}`;
    assert(await wc.executeJavaScript(blank ? `(function(){const p=window.open('about:blank');if(p)p.location=${JSON.stringify(target)};return !!p})()` : `!!window.open(${JSON.stringify(target)})`));
    await wait(700);
    const popup = [...browser.uaTest.windows].find(([id,w]) => !ids.has(id) && w.view.webContents.getURL()===target);
    assert(popup, 'native guest must be adopted'); await sample(popup[1].view.webContents, `popup-${blank}`);
  }
  // Explicit callers must retain precedence. Use the real native UA, not a new identity.
  const explicit = session.fromPartition('ua-explicit'); explicit.setUserAgent(nativeUA);
  const custom = new BrowserWindow({ show: false, webPreferences: { session: explicit, sandbox: true } });
  try {
    await custom.loadURL(`http://127.0.0.1:${port}/plain?case=session-override`);
    assert.equal(await custom.webContents.executeJavaScript('navigator.userAgent'), nativeUA);
    custom.webContents.setUserAgent(expected);
    await custom.loadURL(`http://127.0.0.1:${port}/plain?case=wc-override`);
    assert.equal(await custom.webContents.executeJavaScript('navigator.userAgent'), expected);
    result.overrides.push('session precedence PASS', 'WC precedence PASS');
  } finally { custom.destroy(); }
  for (const req of result.requests) {
    const u = new URL(req.url);
    if (u.pathname==='/favicon.ico') continue;
    assert.equal(req.headers['user-agent'], u.searchParams.get('case')==='session-override'?nativeUA:expected);
    if (u.pathname==='/child') assert.equal(req.headers['sec-fetch-site'], 'cross-site');
    if (u.pathname==='/echo') assert(req.headers['sec-ch-ua'].includes(`"Chromium";v="${process.versions.chrome.split('.')[0]}"`));
  }
  assert.equal(hash(fs.readFileSync(path.join(root,'main.js'),'utf8')), result.hashes.entry, 'concurrent entry edit');
  assert.equal(hash(fs.readFileSync(file,'utf8')), result.hashes.browser, 'concurrent browser edit');
  finish();
}).catch(finish);
