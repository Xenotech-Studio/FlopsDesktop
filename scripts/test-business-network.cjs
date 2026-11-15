// Run with ./node_modules/.bin/electron scripts/test-business-network.cjs
// --user-data-dir=<fresh temp directory> [--direct]. Never uses the user's Core.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http'), https = require('node:https'), net = require('node:net');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile || !(path.resolve(profile).startsWith(path.resolve(os.tmpdir()) + path.sep) || profile.startsWith('/tmp/flops-probe-'))) {
  console.error('isolated temp profile required'); app.exit(2);
}
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile); app.setPath('sessionData', profile);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP *.network.test 127.0.0.1');
app.on('window-all-closed', () => {});
const direct = process.argv.includes('--direct');
const report = { direct, profile, checks: [], requests: [] };
const servers = [], windows = [];
let finish;
const listen = async server => { servers.push(server); await new Promise(r => server.listen(0, '127.0.0.1', r)); return server.address().port; };
const timeout = setTimeout(() => finish?.(new Error('probe deadline exceeded')), 60000);
finish = error => {
  clearTimeout(timeout);
  if (error) report.error = error.stack;
  fs.writeFileSync(path.join(profile, 'report.json'), JSON.stringify(report, null, 2));
  for (const win of windows) if (!win.isDestroyed()) win.destroy();
  for (const server of servers) server.close();
  console.log(JSON.stringify(report)); app.exit(error ? 1 : 0);
};
app.whenReady().then(async () => {
  const held = [];
  const target = http.createServer((req, res) => {
    report.requests.push({ route: 'origin', path: req.url, method: req.method, device: req.headers['x-flops-device-id'] });
    if (req.url === '/redirect') { res.writeHead(302, { Location: '/signed?signature=unchanged' }); res.end(); return; }
    if (req.url === '/held') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write('data: first\n\n'); held.push(res); return; }
    if (req.url === '/download') { res.writeHead(200, { 'Content-Disposition': 'attachment; filename=fixture.txt' }); res.end('fixture'); return; }
    req.resume();
    req.on('end', () => { res.setHeader('Content-Type', 'text/html'); res.end('<title>fixture</title>ok'); });
  });
  target.on('upgrade', (req, socket) => {
    report.requests.push({ route: 'origin', path: req.url, websocket: true });
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('data', () => socket.end()); socket.on('error', () => {});
  });
  const port = await listen(target);
  const proxy = http.createServer((req, res) => {
    const url = new URL(req.url);
    report.requests.push({ route: 'proxy', path: url.pathname + url.search, method: req.method });
    const upstream = http.request({ hostname: '127.0.0.1', port: url.port, path: url.pathname + url.search,
      method: req.method, headers: req.headers, agent: false }, response => { res.writeHead(response.statusCode, response.headers); response.pipe(res); });
    upstream.on('error', error => { res.writeHead(502); res.end(error.message); }); req.pipe(upstream);
  });
  proxy.on('connect', (req, client, head) => {
    report.requests.push({ route: 'proxy-connect', path: req.url });
    const upstream = net.connect(Number(req.url.split(':').at(-1)), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy()); client.on('error', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  proxy.on('upgrade', (req, client, head) => {
    const url = new URL(req.url);
    report.requests.push({ route: 'proxy', path: url.pathname, websocket: true });
    const upstream = net.connect(Number(url.port), '127.0.0.1', () => {
      upstream.write(`GET ${url.pathname} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head); upstream.pipe(client); client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy()); client.on('error', () => upstream.destroy());
  });
  let available = false, saved = direct;
  const core = http.createServer((req, res) => {
    if (!available) { res.writeHead(404); res.end('{}'); return; }
    let body = ''; req.on('data', chunk => body += chunk); req.on('end', () => {
      if (req.method === 'POST') saved = JSON.parse(body).force_direct;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ version: 1, saved, core_effective: direct, restart_required: saved !== direct }));
    });
  });
  process.env.FLOPS_RUNTIME_URL = `http://127.0.0.1:${await listen(core)}`;
  process.env.HTTP_PROXY = process.env.http_proxy = process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  const envBefore = { ...process.env };
  const config = { proxyRules: `http=127.0.0.1:${proxyPort};https=127.0.0.1:${proxyPort}` };
  const updater = session.fromPartition('electron-updater', { cache: false });
  await session.defaultSession.setProxy(config); await updater.setProxy(config);
  const browserProxy = require('../main/cobrowserProxy');
  await browserProxy.saveConfig({ mode: 'proxy', server: { host: '127.0.0.1', port: proxyPort, protocol: 'http' } });
  const pageSession = session.fromPartition('persist:flopsbrowser');
  const privateSession = session.fromPartition('flops-private-network-probe');
  await browserProxy.applyToTemporarySession(privateSession);
  const base = `http://origin.network.test:${port}`;
  const network = require('../main/businessNetwork');
  network.installStartupGate();
  assert.equal((await network.initialize()).gui_effective, null);
  await assert.rejects(() => session.defaultSession.fetch(base + '/blocked'));
  assert.equal(report.requests.length, 0);
  report.checks.push('old Core blocks product network before first request');
  for (const channel of ['native-scroll:available', 'scroll-perf:available', 'localSettings:hydrate']) {
    ipcMain.on(channel, event => { event.returnValue = channel === 'localSettings:hydrate' ? {} : false; });
  }
  ipcMain.handle('core:network:get', () => network.initialize());
  const fault = new BrowserWindow({ show: false, webPreferences: { preload: path.resolve(__dirname, '../bridge/preload.js') } });
  windows.push(fault);
  await fault.loadFile(path.resolve(__dirname, '../bridge/network-unavailable.html'));
  assert.equal(await fault.webContents.executeJavaScript(`typeof window.flopsCore.networkGet`), 'function');
  assert.match(await fault.webContents.executeJavaScript('document.body.innerText'), /业务网络尚未启动/);
  assert.equal(report.requests.length, 0);
  report.checks.push('real local fault page and preload load while remote business is blocked');
  await network.initialize(); // Finish the fault page's in-flight status read.
  fault.destroy();
  available = true;
  const state = await network.initialize(); assert.equal(state.gui_effective, direct);
  assert.equal((await session.defaultSession.resolveProxy(base)).startsWith('DIRECT'), direct);
  const product = new BrowserWindow({ show: false }); windows.push(product);
  await product.loadURL(base + '/product');
  await product.webContents.executeJavaScript(`fetch('/redirect').then(r=>r.text())`);
  await product.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const ws=new WebSocket('ws://origin.network.test:${port}/ws');ws.onopen=()=>{ws.close();resolve(true)};ws.onerror=()=>reject(Error('WS failed'));})`);
  await product.webContents.executeJavaScript(`new Promise((resolve,reject)=>{const x=new XMLHttpRequest();x.open('POST','/upload');x.setRequestHeader('X-Flops-Device-Id','fixture-device');x.onload=resolve;x.onerror=reject;x.send('fixture');})`);
  await updater.fetch(base + '/update');
  await network.businessFetch((direct ? base : `http://127.0.0.1:${port}`) + '/main');
  const downloadPath = path.join(profile, 'business-download.txt');
  const manager = require('../main/downloadManager').createDownloadManager({
    app, dialog: { showSaveDialog: async () => ({ filePath: downloadPath }) },
    shell: {}, getMainWindow: () => null, BrowserWindow,
  });
  const downloadUrl = `http://127.0.0.1:${port}/redirect`;
  assert.equal((await manager.start({ url: downloadUrl })).ok, true);
  const downloadDeadline = Date.now() + 5000;
  while (manager.getState({ url: downloadUrl }).state === 'downloading' && Date.now() < downloadDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(manager.getState({ url: downloadUrl }).state, 'completed');
  assert.match(fs.readFileSync(downloadPath, 'utf8'), /fixture/);
  report.checks.push('real main download manager follows redirects and retains original direct routing');
  for (const p of ['/product', '/redirect', '/signed?signature=unchanged', '/upload', '/update']) {
    assert.equal(report.requests.some(x => x.route === 'proxy' && x.path === p), !direct, p);
  }
  assert.equal(report.requests.some(x => (x.route === 'proxy' && x.path === '/ws') || x.route === 'proxy-connect'), !direct, 'WS routing');
  assert.ok(report.requests.some(x => x.path === '/upload' && x.device === 'fixture-device'));
  report.checks.push('renderer HTTP/XHR, redirect signature, updater, main and device header');
  const stream = await session.defaultSession.fetch(base + '/held'); const reader = stream.body.getReader(); await reader.read();
  const count = report.requests.length;
  const changed = await network.save(!direct); assert.equal(changed.gui_effective, direct); assert.equal(changed.saved, !direct);
  assert.equal(report.requests.length, count); held.forEach(res => res.end('data: second\n\n'));
  assert.ok(!(await reader.read()).done); await reader.cancel();
  assert.equal((await network.initialize()).gui_effective, direct);
  report.checks.push('saving and refreshing do not reconnect/replay or interrupt SSE');
  for (const [ses, route] of [[pageSession, '/page'], [privateSession, '/private']]) {
    assert.match(await ses.resolveProxy(base), /^PROXY /);
    const win = new BrowserWindow({ show: false, webPreferences: { session: ses } }); windows.push(win);
    win.webContents.setWindowOpenHandler(() => ({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { session: ses } } }));
    await win.loadURL(base + route);
    await win.webContents.executeJavaScript(`fetch('/resource').then(r=>r.text())`);
    const child = new Promise(resolve => win.webContents.once('did-create-window', resolve));
    await win.webContents.executeJavaScript(`window.open('/popup'); void 0`); const popup = await child; windows.push(popup);
    assert.equal(popup.webContents.session, ses);
    if (popup.webContents.isLoading()) await new Promise(resolve => popup.webContents.once('did-finish-load', resolve));
  }
  await pageSession.fetch(base + '/icon');
  const downloaded = new Promise((resolve, reject) => pageSession.once('will-download', (_event, item) => {
    item.setSavePath(path.join(profile, 'fixture.txt')); item.once('done', (_e, result) => result === 'completed' ? resolve() : reject(Error(result)));
  }));
  pageSession.downloadURL(base + '/download'); await downloaded;
  for (const p of ['/page', '/private', '/resource', '/popup', '/icon', '/download']) assert.ok(report.requests.some(x => x.route === 'proxy' && x.path === p), p);
  report.checks.push('page/private/resources/popups/icons/download retain proxy');
  // Local, intentionally untrusted certificate: never disable verification.
  const key = path.join(profile, 'key.pem'), cert = path.join(profile, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=invalid.network.test'], { stdio: 'ignore' });
  const tls = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_q, s) => s.end('must reject'));
  const tlsPort = await listen(tls);
  await assert.rejects(() => session.defaultSession.fetch(`https://invalid.network.test:${tlsPort}/certificate`));
  assert.deepEqual({ ...process.env }, envBefore);
  report.checks.push('invalid TLS rejected; proxy environment unchanged');
  finish();
}).catch(finish);
