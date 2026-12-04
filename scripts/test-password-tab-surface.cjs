'use strict';
// Silent headless Electron verification for embedded password management tab surface.
// Uses throwaway /tmp/flops-probe-* profile + fake OS crypto: NEVER touches real Keychain or user data.
const electron = require('electron');
const { app, BrowserWindow, session, webContents, powerMonitor } = electron;
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const assert = require('node:assert/strict');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile && profile.startsWith('/tmp/flops-probe-'), 'isolated /tmp/flops-probe-* profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);

const key = crypto.randomBytes(32);
let cryptoCalls = 0;
const fakeSafeStorage = {
  isEncryptionAvailable() { cryptoCalls++; return true; },
  encryptString(value) {
    const nonce = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const body = Buffer.concat([c.update(value), c.final()]);
    return Buffer.concat([nonce, c.getAuthTag(), body]);
  },
  decryptString(value) {
    const c = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
    c.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([c.update(value.subarray(28)), c.final()]).toString();
  },
};

const file = path.resolve(__dirname, '../main/passwords/passwordManager.js');
const probe = new Module(file, module);
probe.filename = file;
probe.paths = Module._nodeModulePaths(path.dirname(file));
probe.require = id => (id === 'electron' ? { ...electron, safeStorage: fakeSafeStorage } : Module.prototype.require.call(probe, id));
probe._compile(fs.readFileSync(file, 'utf8'), file);

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, label = 'timeout') {
  for (let i = 0; i < 160; i++) {
    if (await fn()) return;
    await wait(25);
  }
  throw new Error(label);
}

app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 45000).unref();

app.whenReady().then(async () => {
  const partition = session.fromPartition('password-tab-surface-probe');
  partition.protocol.handle('https', () => new Response(
    '<!doctype html><form><input autocomplete="username"><input type="password"><button>Login</button></form><script>document.querySelector("form").onsubmit=e=>e.preventDefault()</script>',
    { headers: { 'Content-Type': 'text/html' } },
  ));

  const host = new BrowserWindow({ show: false, width: 900, height: 700 });
  const manageTabRequests = [];
  const manager = probe.exports.createPasswordManager({
    getParent: () => host,
    partition,
    onOpenManageTab: wc => manageTabRequests.push(wc.id),
  });

  const page = new BrowserWindow({
    show: false,
    webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  manager.bind(page.webContents);
  await page.loadURL('https://probe.example/login');
  await wait(120);

  // Mount embedded management tab surface inside host without opening a popup BrowserWindow.
  const beforeWindows = BrowserWindow.getAllWindows().length;
  const shown = manager.syncTabSurface({
    host,
    visible: true,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    targetWc: page.webContents,
  });
  assert.equal(shown, true);
  assert.equal(BrowserWindow.getAllWindows().length, beforeWindows, 'tab surface must not spawn a BrowserWindow');

  let tabWc;
  await until(() => {
    tabWc = manager.getTabView()?.webContents;
    return tabWc && !tabWc.isDestroyed() && tabWc.getURL().includes('cobrowser-passwords.html?surface=tab') && !tabWc.isLoading();
  }, 'tab-load');
  await wait(120);

  const js = code => tabWc.executeJavaScript(code);
  assert.equal(await js('document.body.classList.contains("is-tab")'), true);
  assert.equal(cryptoCalls, 0, 'pre-consent must not touch OS safeStorage');
  assert.equal(await js('!document.getElementById("storage-access").hidden'), true);

  // Authorize inside tab.
  await js('document.getElementById("access-continue").click()');
  await until(() => js('document.getElementById("storage-access").hidden'), 'auth-done');
  assert.ok(cryptoCalls > 0);

  // Capture & save synthetic credential from target page inside tab.
  await page.webContents.executeJavaScript('document.querySelector("input").value="tab-user";document.querySelector("input[type=password]").value="tab-secret-only"');
  await js('document.getElementById("capture").click()');
  await until(() => js('!document.getElementById("candidate").hidden'), 'capture-shown');
  await js('document.getElementById("save").click()');
  await until(() => js('document.querySelectorAll(".entry").length === 1'), 'entry-saved');

  // Search filter works client-side.
  await js('(() => { const s = document.getElementById("search"); s.value = "nomatch"; s.dispatchEvent(new Event("input")); })()');
  assert.equal(await js('document.querySelectorAll(".entry").length'), 0);
  await js('(() => { const s = document.getElementById("search"); s.value = "probe.example"; s.dispatchEvent(new Event("input")); })()');
  assert.equal(await js('document.querySelectorAll(".entry").length'), 1);

  // Fill into target page from tab.
  await page.webContents.executeJavaScript('document.querySelector("input[type=password]").value=""');
  await js('document.querySelector(".entry button").click()');
  await until(() => page.webContents.executeJavaScript('document.querySelector("input[type=password]").value === "tab-secret-only"'), 'fill-from-tab');

  // Reveal password, then hide surface -> revealed secret must be wiped immediately.
  await js('document.querySelectorAll(".entry button")[1].click()');
  await until(() => js('document.querySelector(".secret")?.value === "tab-secret-only"'), 'secret-revealed');
  manager.syncTabSurface({ host, visible: false, bounds: null });
  await until(() => js('document.querySelectorAll(".secret").length === 0'), 'secret-wiped-on-hide');

  // Re-show surface, reveal again, then lock-screen -> secret wiped immediately.
  manager.syncTabSurface({ host, visible: true, bounds: { x: 0, y: 0, width: 800, height: 600 }, targetWc: page.webContents });
  await wait(120);
  await js('document.querySelectorAll(".entry button")[1].click()');
  await until(() => js('document.querySelector(".secret")?.value === "tab-secret-only"'), 'secret-revealed-2');
  powerMonitor.emit('lock-screen');
  await until(() => js('document.querySelectorAll(".secret").length === 0'), 'secret-wiped-on-lock');
  powerMonitor.emit('unlock-screen');

  // Untrusted window cannot invoke password manager IPC.
  const outsider = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.resolve(__dirname, '../bridge/cobrowserPasswordUiPreload.js') },
  });
  await outsider.loadURL('data:text/html,<title>Untrusted</title>');
  assert.deepEqual(await outsider.webContents.executeJavaScript('window.passwords.action("state")'), { ok: false, error: 'forbidden' });
  outsider.destroy();

  // Close tab surface cleanly destroys tabView.
  manager.closeTabSurface();
  assert.equal(manager.getTabView(), null);

  console.log(JSON.stringify({
    pass: true,
    checks: [
      'no BrowserWindow spawned for management tab',
      'is-tab surface class applied',
      'pre-consent zero OS crypto calls',
      'authorize + capture + save + client search + fill in tab',
      'secrets wiped on tab hide and lock-screen',
      'outsider IPC rejected',
      'closeTabSurface destroys view',
    ],
  }));
  manager.dispose();
  page.destroy();
  host.destroy();
  app.exit(0);
}).catch(err => {
  console.error(err);
  app.exit(1);
});
