// Run directly with Electron and --user-data-dir=/tmp/flops-probe-<uuid>.
// Local HTTP fixture only: never reads credentials or starts/connects to core.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'), 'isolated userData required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const root = path.resolve(__dirname, '..');
require('./cobrowser-ua-test-bootstrap.cjs')(root);
const file = path.join(root, 'main/browserView.js');
const probe = new Module(file, module);
probe.filename = file;
probe.paths = Module._nodeModulePaths(path.dirname(file));
probe._compile(fs.readFileSync(file, 'utf8') + '\nmodule.exports.probe = {windows, setDeviceEmulation};', file);
const browser = probe.exports;
const requests = [];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const inspect = `(async () => ({ua: navigator.userAgent,
  metadata: await navigator.userAgentData.getHighEntropyValues(['fullVersionList', 'architecture', 'bitness', 'platformVersion']),
  publicKeyCredential: typeof PublicKeyCredential,
  uvpaa: await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(),
  conditional: await PublicKeyCredential.isConditionalMediationAvailable()}))()`;
let server, shell;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 30000).unref();
app.whenReady().then(async () => {
  app.dock?.hide();
  ipcMain.handle('app:getVersion', () => app.getVersion());
  const expected = session.fromPartition('persist:flopsbrowser').getUserAgent().replace(/\sElectron\/[^\s]+/g, '');
  server = http.createServer((req, res) => {
    requests.push({url: req.url, headers: req.headers});
    res.setHeader('Content-Type', 'text/html');
    res.end('<title>UA regression</title><script>fetch("/subresource")</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  for (const ses of [session.defaultSession, session.fromPartition('persist:flopsbrowser')]) {
    await ses.setProxy({ mode: 'direct' });
    ses.webRequest.onBeforeRequest((details, callback) => {
      let allowed = details.url === 'about:blank';
      try {
        const url = new URL(details.url);
        allowed = url.hostname === '127.0.0.1' && url.port === String(server.address().port);
      } catch {}
      callback({ cancel: !allowed });
    });
  }
  shell = new BrowserWindow({show: false});
  browser.configure({getMainWindow: () => shell, appRoot: root, app});
  const result = await browser.execCommand('navigate', {
    new_tab: true, url: `http://127.0.0.1:${server.address().port}/`,
  }, {origin: 'user', conversationId: 'ua-regression'});
  const win = browser.probe.windows.get(result.id);
  await wait(300);
  const desktop = await win.view.webContents.executeJavaScript(inspect);
  assert.equal(desktop.ua, expected);
  assert.ok(!desktop.ua.includes('Electron/'));
  const chromium = desktop.metadata.fullVersionList.find(item => item.brand === 'Chromium');
  assert.equal(chromium.version, process.versions.chrome);
  assert.ok(desktop.ua.includes(`Chrome/${chromium.version}`));
  const first = requests.find(item => item.url === '/');
  assert.equal(first.headers['user-agent'], expected);
  const subresource = requests.find(item => item.url === '/subresource');
  assert.ok(subresource.headers['sec-ch-ua'].includes(`"Chromium";v="${process.versions.chrome.split('.')[0]}"`));
  await browser.probe.setDeviceEmulation(win, true);
  await wait(500);
  const mobile = await win.view.webContents.executeJavaScript(inspect);
  assert.notEqual(mobile.ua, desktop.ua);
  await browser.probe.setDeviceEmulation(win, false);
  await wait(500);
  const restored = await win.view.webContents.executeJavaScript(inspect);
  assert.equal(restored.ua, desktop.ua);
  assert.deepEqual(restored.metadata, desktop.metadata);
  const report = {electron: process.versions.electron, chrome: process.versions.chrome,
    configureWebAuthn: typeof app.configureWebAuthn, desktop, mobile, restored, requests,
    firstNavigationHasClientHints: !!first.headers['sec-ch-ua']};
  // Deliberately report rather than claim this Electron limitation is fixed:
  // v45's BrowserContext has no ClientHintsControllerDelegate for navigation.
  fs.writeFileSync(path.join(profile, 'ua.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({pass: true, profile, firstNavigationHasClientHints: report.firstNavigationHasClientHints}));
  browser.destroyAll(); shell.destroy(); server.close(); app.exit(0);
}).catch(error => {console.error(error); app.exit(1);});
