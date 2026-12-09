'use strict';
// Electron 45 regression probe for ordinary/enhanced CoBrowser DevTools.
// Always run with: electron this-file --user-data-dir=/tmp/flops-probe-<unique> [--enhanced]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain, webContents } = require('electron');

const profile = app.commandLine.getSwitchValue('user-data-dir');
const profileReal = (() => { try { return require('node:fs').realpathSync(profile); } catch { return profile; } })();
assert.ok(profile.startsWith('/tmp/flops-probe-') || profileReal.startsWith('/private/tmp/flops-probe-')
  || profile.startsWith(path.join(os.tmpdir(), 'flops-probe-')), 'isolated /tmp/flops-probe-* profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const enhanced = process.argv.includes('--enhanced');
if (enhanced) {
  app.commandLine.appendSwitch('remote-debugging-port', '0');
  app.commandLine.appendSwitch('remote-allow-origins', 'devtools://devtools');
}

const ROOT = path.resolve(__dirname, '..');
Object.defineProperty(app, 'isPackaged', { value: true });
const settings = require('../main/settings');
settings.markDevtoolsEnhancedApplied(enhanced);
const browser = require('../main/browserView');
const userCtx = { origin: 'user', conversationId: 'devtools-probe' };
const agentCtx = { origin: 'agent', conversationId: 'devtools-probe' };
const cmd = (command, args = {}, ctx = userCtx) => browser.execCommand(command, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, timeout = 12000, label = 'timeout') {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await wait(30);
  }
  throw new Error(label);
}
const devtoolsContents = () => webContents.getAllWebContents().filter(wc => wc.getURL().startsWith('devtools://'));

let server;
let shell;
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('devtools probe deadline'); app.exit(2); }, 90000).unref();

app.whenReady().then(async () => {
  assert.equal(process.versions.electron, '45.0.0');
  assert.equal(app.commandLine.hasSwitch('remote-debugging-port'), enhanced);
  server = http.createServer((req, res) => {
    const marker = req.url === '/b' ? 'DEVTOOLS_TARGET_B' : 'DEVTOOLS_TARGET_A';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${marker}</title><input id="field"><button id="button">click</button><main>${marker}</main><script>button.onclick=()=>field.value='clicked'</script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
  ipcMain.on('scroll-perf:available', event => { event.returnValue = false; });
  ipcMain.handle('app:getVersion', () => 'devtools-probe');
  ipcMain.handle('core:settings:getCobrowserZoom', () => ({ zoom: 1 }));
  ipcMain.handle('core:settings:getCobrowserWebApiGrants', () => ({ grants: [] }));
  ipcMain.handle('core:settings:getCobrowserTrustedInsecureOrigins', () => ({ origins: [], applied: [] }));
  ipcMain.handle('core:settings:getCobrowserDevtoolsEnhanced', () => ({ enabled: enhanced, applied: enhanced }));

  shell = new BrowserWindow({ show: false, width: 1100, height: 760, webPreferences: {
    preload: path.join(ROOT, 'bridge/preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false,
  } });
  browser.configure({ getMainWindow: () => shell, app, appRoot: ROOT });
  browser.registerIpcHandlers(ipcMain);
  await shell.loadURL('about:blank');

  const bounds = { x: 20, y: 80, width: 820, height: 600 };
  const a = await cmd('tab.new', { url: `${base}/a` });
  assert.ok(a.id);
  await cmd('view.setBounds', bounds);
  await cmd('view.setVisible', { visible: true, owner: 'pane' });
  await cmd('view.setPanePresence', { visible: true, bounds });
  await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === `${base}/a`), 12000, 'target A load');
  const pageA = webContents.getAllWebContents().find(wc => wc.getURL() === `${base}/a`);
  await pageA.executeJavaScript("button.click(); field.value === 'clicked'").then(value => assert.equal(value, true));

  await cmd('chrome.toggle', { mode: 'menu', bounds, page: { url: `${base}/a`, title: 'A' } });
  const chrome = await until(() => webContents.getAllWebContents().find(wc => wc.getURL().includes('cobrowser-chrome')), 12000, 'chrome view load');
  await until(() => chrome.executeJavaScript("Boolean(window.cobrowserChrome?.setDevtoolsDock)"), 5000, 'DevTools menu bridge');

  const setDock = dock => chrome.executeJavaScript(`window.cobrowserChrome.setDevtoolsDock(${JSON.stringify(dock)})`);
  let result = await setDock('right');
  assert.deepEqual({ ok: result.ok, open: result.open, dock: result.dock }, { ok: true, open: true, dock: 'right' });
  await until(() => devtoolsContents().length === 1, 12000, 'first DevTools frontend');
  const firstDevtoolsId = devtoolsContents()[0].id;
  const firstDevtools = devtoolsContents()[0];
  const enhancedFrontendConnected = devtoolsContents()[0].getURL().includes('ws=');

  // This is a rendered-frontend acceptance check, not just a model/static assertion: both host
  // controls must occupy visible pixels in the real Electron 45 DevTools toolbar.
  const toolbarControls = await until(() => firstDevtools.executeJavaScript(`(() => {
    const visit = root => {
      if (!root) return null;
      const direct = root.querySelector?.('#__flops-devtools-host-controls');
      if (direct) return direct;
      for (const el of root.querySelectorAll?.('*') || []) {
        const hit = el.shadowRoot && visit(el.shadowRoot); if (hit) return hit;
      }
      return null;
    };
    const controls = visit(document); if (!controls) return null;
    const dock = controls.querySelector('#__flops-devtools-dock')?.getBoundingClientRect();
    const close = controls.querySelector('#__flops-close-devtools')?.getBoundingClientRect();
    return close ? { dock: dock ? {x:dock.x,y:dock.y,width:dock.width,height:dock.height} : null,
      close: {x:close.x,y:close.y,width:close.width,height:close.height} } : null;
  })()`), 8000, 'visible DevTools toolbar host controls');
  if (enhanced) assert.equal(toolbarControls.dock, null, 'enhanced frontend retains its native dock control');
  else assert.ok(toolbarControls.dock.width >= 24 && toolbarControls.dock.height >= 24);
  assert.ok(toolbarControls.close.width >= 24 && toolbarControls.close.height >= 24);
  const toolbarScreenshot = path.join(profile, 'devtools-toolbar.png');
  // Hidden WebContentsView.capturePage() has no display surface on macOS. Capture the same
  // compositor through Electron's in-process debugger instead; this opens no remote port/window.
  firstDevtools.debugger.attach('1.3');
  const shot = await firstDevtools.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
  firstDevtools.debugger.detach();
  fs.writeFileSync(toolbarScreenshot, Buffer.from(shot.data, 'base64'));

  const readA = await cmd('read', { window_id: a.id }, agentCtx);
  assert.equal(readA.ok, true);
  assert.match(JSON.stringify(readA), /DEVTOOLS_TARGET_A/);
  assert.equal(pageA.debugger.isAttached(), true, 'agent/product debugger stays attached while DevTools is open');

  const devtoolsView = shell.contentView.children.find(view => view.webContents?.id === firstDevtoolsId);
  assert.ok(devtoolsView, 'docked DevTools view is attached to the shell');
  let menuScreenshot = null;
  if (!enhanced) {
    await firstDevtools.executeJavaScript(`(() => {
      const menu = window.__flopsHostDockMenu;
      menu.parentElement.querySelector('#__flops-devtools-dock').click();
      return true;
    })()`);
    const menuState = await firstDevtools.executeJavaScript(`({ open: window.__flopsHostDockMenu.dataset.open,
      display: getComputedStyle(window.__flopsHostDockMenu).display,
      items: [...window.__flopsHostDockMenu.querySelectorAll('button[data-dock]')].map(b => b.dataset.dock) })`);
    assert.deepEqual(menuState, { open: '1', display: 'grid', items: ['left', 'bottom', 'right', 'undock'] });
    menuScreenshot = path.join(profile, 'devtools-dock-menu.png');
    firstDevtools.debugger.attach('1.3');
    const menuShot = await firstDevtools.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
    firstDevtools.debugger.detach();
    fs.writeFileSync(menuScreenshot, Buffer.from(menuShot.data, 'base64'));
    await firstDevtools.executeJavaScript(`window.__flopsHostDockMenu.querySelector('button[data-dock="left"]').click()`);
    await until(() => devtoolsView.getBounds().x === bounds.x, 3000, 'toolbar dock-left action');
  }

  for (const dock of ['bottom', 'undock', 'right']) {
    result = await setDock(dock);
    assert.equal(result.ok, true);
    assert.equal(result.dock, dock);
    assert.equal(result.open, true);
  }
  assert.equal(devtoolsContents()[0].id, firstDevtoolsId, 'dock changes reuse the same DevTools frontend');

  // The existing splitter remains the size control in ordinary mode.
  const splitter = await until(() => webContents.getAllWebContents().find(wc => wc.getURL().includes('cobrowser-splitter.html')), 5000, 'splitter frontend');
  await until(() => splitter.executeJavaScript('Boolean(window.cobrowserSplitter)'), 3000, 'splitter bridge');
  const before = devtoolsView.getBounds();
  const seamView = shell.contentView.children.find(view => view.webContents?.id === splitter.id);
  const seam = seamView.getBounds();
  await splitter.executeJavaScript(`window.cobrowserSplitter.begin({screenX:${seam.x},screenY:${seam.y}}); true;`);
  await wait(60);
  await splitter.executeJavaScript(`window.cobrowserSplitter.move({screenX:${seam.x + 70},screenY:${seam.y}}); true;`);
  await until(() => devtoolsView.getBounds().width < before.width, 3000, 'splitter resize');
  await splitter.executeJavaScript('window.cobrowserSplitter.end(); true;');

  await firstDevtools.executeJavaScript(`window.__flopsHostControls.querySelector('#__flops-close-devtools').click()`);
  await until(() => devtoolsContents().length === 0, 5000, 'close DevTools');

  // F12 reopens the same target without enhanced mode.
  let prevented = false;
  pageA.emit('before-input-event', { preventDefault: () => { prevented = true; } }, { type: 'keyDown', key: 'F12' });
  assert.equal(prevented, true);
  await until(() => devtoolsContents().length === 1, 12000, 'F12 reopen');

  // A second active tab gets its own frontend; agent reads of both targets still resolve correctly.
  const b = await cmd('tab.new', { url: `${base}/b` });
  const pageB = await until(() => webContents.getAllWebContents().find(wc => wc.getURL() === `${base}/b`), 12000, 'target B load');
  pageB.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'F12' });
  await until(() => devtoolsContents().length === 2, 12000, 'second target DevTools');
  const [readAgainA, readB] = await Promise.all([
    cmd('read', { window_id: a.id }, agentCtx),
    cmd('read', { window_id: b.id }, agentCtx),
  ]);
  assert.match(JSON.stringify(readAgainA), /DEVTOOLS_TARGET_A/);
  assert.match(JSON.stringify(readB), /DEVTOOLS_TARGET_B/);

  let exposedTargets = null;
  if (enhanced) {
    const activePortFile = path.join(profile, 'DevToolsActivePort');
    const port = await until(async () => {
      try { return Number(require('node:fs').readFileSync(activePortFile, 'utf8').split('\n')[0]) || 0; } catch { return 0; }
    }, 5000, 'DevToolsActivePort');
    exposedTargets = await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${port}/json/list`, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => { body += chunk; });
        response.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
      }).on('error', reject);
    });
    assert.ok(exposedTargets.some(target => target.url === `${base}/a`));
    assert.ok(exposedTargets.some(target => target.url === `${base}/b`));
  }

  console.log(JSON.stringify({ electron: process.versions.electron, chromium: process.versions.chrome, enhanced,
    ordinaryPageInteraction: true, f12: true, closeReopen: true, toolbarControls, toolbarScreenshot, menuScreenshot,
    docks: ['left', 'right', 'bottom', 'undock'],
    splitterResize: true, multiTarget: true, agentReadCompatible: true,
    enhancedFrontendConnected,
    exposedTargetCount: exposedTargets?.length ?? 0 }, null, 2));
  browser.destroyAll();
  await new Promise(resolve => server.close(resolve));
  shell.destroy();
  app.exit(0);
}).catch(async error => {
  console.error(error);
  try { browser.destroyAll(); } catch {}
  try { if (server) await new Promise(resolve => server.close(resolve)); } catch {}
  try { shell?.destroy(); } catch {}
  app.exit(1);
});
