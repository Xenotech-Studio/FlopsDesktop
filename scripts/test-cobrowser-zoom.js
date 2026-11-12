// Real Electron regression: isolated profile, local HTTP page, production IPC/preload.
// Run: electron scripts/test-cobrowser-zoom.js --user-data-dir=<temporary flops-probe-* path>
const assert = require('node:assert/strict');
const os = require('node:os'), path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, webContents, ipcMain } = require('electron');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith(path.join(os.tmpdir(), 'flops-probe-')), 'isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const ctx = { origin: 'user', conversationId: 'zoom-probe' };
const cmd = (name, args = {}) => browser.execCommand(name, args, ctx);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (await fn()) return; await delay(50); }
  throw Error('zoom probe timeout');
}
let server;
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('zoom probe deadline'); app.exit(2); }, 60000).unref();
app.whenReady().then(async () => {
  console.log('Electron', process.versions.electron);
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Zoom probe</title><body tabindex="0">local page</body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const shell = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../bridge/preload.js'), contextIsolation: true,
  } });
  browser.configure({ getMainWindow: () => shell, app, appRoot: path.resolve(__dirname, '..') });
  ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
  ipcMain.on('scroll-perf:available', event => { event.returnValue = false; });
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank');
  const { ZOOM_LADDER, nearestZoomIndex, nextZoom } = await import('../src/lib/cobrowserZoom.mjs');
  // Same ladder and absolute-value IPC as CobrowserPane's shortcut consumer.
  await shell.webContents.executeJavaScript(`
    const ZOOM_LADDER = ${JSON.stringify(ZOOM_LADDER)};
    ${nearestZoomIndex.toString()}; ${nextZoom.toString()};
    window.zoomProbe = 1;
    window.flopsCore.browser.onZoomShortcut(d => {
      window.zoomProbe = d.direction === 'reset' ? 1 : nextZoom(window.zoomProbe, d.direction);
      window.flopsCore.browser.setZoom(window.zoomProbe, 'zoom-probe');
    });
    true;
  `);
  const tab = await cmd('tab.new', { url: 'about:blank' });
  assert.ok(tab.id, 'new tab initialized');
  const nav = await cmd('navigate', { window_id: tab.id, url });
  assert.equal(nav.ok, true, JSON.stringify(nav));
  const wc = webContents.getAllWebContents().find(page => page.getURL() === url);
  assert.ok(wc, 'new tab navigated to local page');
  await cmd('view.setBounds', { x: 0, y: 0, width: 700, height: 400 });
  await cmd('view.setVisible', { visible: true, owner: 'pane' });
  await cmd('view.setZoom', { zoom: 1 });
  async function checkZoom(expected) {
    await until(() => Math.abs(wc.getZoomFactor() - expected) < 1e-6);
    assert.equal((await cmd('view.getZoom')).zoom, expected);
  }
  for (const modifier of ['control', 'meta']) {
    for (const [key, expected] of [['+', 1.1], ['-', 1], ['-', 0.9], ['0', 1]]) {
      let prevented = false;
      wc.emit('before-input-event', { preventDefault: () => { prevented = true; } },
        { type: 'keyDown', key, [modifier]: true });
      assert.equal(prevented, true);
      await checkZoom(expected);
    }
  }
  wc.emit('zoom-changed', {}, 'out'); await checkZoom(0.9);
  shell.show(); shell.focus(); wc.focus();
  const modifiers = [process.platform === 'darwin' ? 'meta' : 'control'];
  for (const [keyCode, expected] of [['=', 1], ['-', 0.9], ['0', 1]]) {
    wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
    await checkZoom(expected);
  }
  wc.emit('zoom-changed', {}, 'out'); await checkZoom(0.9);
  // A different origin must retain the selected global zoom after navigation.
  const next = await cmd('navigate', { window_id: tab.id, url: url.replace('127.0.0.1', 'localhost') });
  assert.equal(next.ok, true, JSON.stringify(next));
  await checkZoom(0.9);
  console.log('PASS new tab -> navigate; Ctrl/Cmd +/-/0 -> shell preload -> IPC -> setZoomFactor; native keys; wheel intent; cross-origin zoom');
  browser.destroyAll(); await new Promise(resolve => server.close(resolve)); app.exit(0);
}).catch(error => {
  console.error(error); browser.destroyAll(); if (server) server.close(); app.exit(1);
});
