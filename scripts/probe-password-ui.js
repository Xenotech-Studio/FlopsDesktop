'use strict';
// Isolated Electron end-to-end probe. Synthetic HTTPS fixture; no real login/profile.
const { app, BrowserWindow, session, webContents, safeStorage, powerMonitor } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createPasswordManager } = require('../main/passwords/passwordManager');
const { PasswordVault } = require('../main/passwords/PasswordVault');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-password-ui-'));
app.setPath('userData', profile);
let manager;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i = 0; i < 180; i++) { if (await fn()) return; await delay(30); } throw new Error('timeout'); }
async function run() {
  await app.whenReady();
  assert.equal(safeStorage.isEncryptionAvailable(), true, 'real OS safeStorage is required for this probe');
  const partition = session.fromPartition('password-e2e');
  partition.protocol.handle('https', () => new Response('<!doctype html><form><input autocomplete="username"><input type="password"><button>Login</button></form><script>document.querySelector("form").onsubmit=e=>e.preventDefault()</script>', { headers: { 'Content-Type': 'text/html' } }));
  const host = new BrowserWindow({ show: false });
  manager = createPasswordManager({ getParent: () => host, partition });
  const page = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
    preload: path.resolve(__dirname, '../bridge/cobrowserWebApiPreload.js') } });
  manager.bind(page.webContents);
  await page.loadURL('https://probe.example/login');
  await delay(150);
  manager.open(page.webContents);
  let ui;
  await until(() => { ui = webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html')); return ui && !ui.isLoading(); });
  const action = (name, id) => ui.executeJavaScript(`window.passwords.action(${JSON.stringify(name)},${JSON.stringify(id || '')})`);
  await page.webContents.executeJavaScript(`document.querySelector('input').value='probe-account';document.querySelector('input[type=password]').value='probe-only-password'`);
  await ui.executeJavaScript('document.getElementById("capture").click()');
  await until(() => ui.executeJavaScript('!document.getElementById("candidate").hidden'));
  let r = await action('state'); assert.equal(r.ok, true); assert.equal(r.candidate.username, 'probe-account');
  assert.equal(r.candidate.password, undefined); assert.equal(r.entries.length, 0);
  await ui.executeJavaScript('document.getElementById("save").click()');
  await until(() => ui.executeJavaScript('document.querySelectorAll(".entry").length === 1'));
  r = await action('state'); assert.equal(r.ok, true); assert.equal(r.entries.length, 1);
  fs.writeFileSync(path.join(os.tmpdir(), 'flops-password-ui.png'), (await ui.capturePage()).toPNG());
  const entryId = r.entries[0].entryId;
  assert.equal(r.entries[0].password, undefined);
  await page.webContents.executeJavaScript(`document.querySelector('input[type=password]').value=''`);
  r = await action('fill', entryId); assert.equal(r.ok, true);
  assert.equal(await page.webContents.executeJavaScript(`document.querySelector('input[type=password]').value === 'probe-only-password'`), true);
  assert.equal((await action('reveal', entryId)).password, 'probe-only-password');
  const file = path.join(profile, 'cobrowser-password-vault.json');
  const raw = fs.readFileSync(file, 'utf8');
  for (const value of ['probe-account', 'probe-only-password', 'https://probe.example']) assert.equal(raw.includes(value), false);
  const reopened = new PasswordVault({ file, safeStorage });
  assert.equal(reopened.get(entryId).password, 'probe-only-password'); reopened.lock();
  // The page has no password manager bridge even though the session preload is active.
  assert.equal(await page.webContents.executeJavaScript('typeof passwords'), 'undefined');
  assert.equal(await page.webContents.executeJavaScript('typeof __flopsReferenceBridge.insert'), 'function');
  const outsider = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true,
    nodeIntegration: false, preload: path.resolve(__dirname, '../bridge/cobrowserPasswordUiPreload.js') } });
  await outsider.loadURL('data:text/html,<title>Untrusted test sender</title>');
  assert.deepEqual(await outsider.webContents.executeJavaScript('window.passwords.action("state")'), { ok: false, error: 'forbidden' });
  outsider.destroy();
  await page.webContents.executeJavaScript(`document.querySelector('input[type=password]').value='probe-updated-password';document.querySelector('form').requestSubmit();document.querySelector('form').remove();document.body.insertAdjacentHTML('beforeend','<button>Log out</button>')`);
  await until(async () => (await action('state')).candidate?.updating);
  // A detected submit is only a suggestion. The stored password is unchanged until confirm.
  assert.equal((await action('reveal', entryId)).password, 'probe-only-password');
  const dismissedUi = ui; await action('dismiss'); await until(() => dismissedUi.isDestroyed());
  manager.open(page.webContents);
  await until(() => { ui = webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html')); return ui && !ui.isLoading(); });
  await page.loadURL('https://different.example/login'); await delay(100);
  assert.equal((await action('fill', entryId)).ok, false);
  const oldUi = ui; powerMonitor.emit('lock-screen');
  await until(() => oldUi.isDestroyed());
  manager.open(page.webContents);
  await until(() => { ui = webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html')); return ui && !ui.isLoading(); });
  assert.equal((await action('reveal', entryId)).password, 'probe-only-password');
  await action('delete', entryId); assert.equal((await action('state')).entries.length, 0);
  console.log(JSON.stringify({ pass: true, checks: ['real safeStorage', 'encrypted file', 'new vault instance unlock', 'private session preload',
    'capture then confirm', 'one-shot fill without private guard', 'trusted UI reveal/delete', 'submit never auto-overwrites', 'cross-origin rejection', 'lock-screen signal closes UI'], temporaryProfile: profile }));
}
run().then(() => finish(0), e => { console.error(e.stack); finish(1); });
function finish(code) { manager?.dispose(); for (const w of BrowserWindow.getAllWindows()) w.destroy(); app.exit(code); }
