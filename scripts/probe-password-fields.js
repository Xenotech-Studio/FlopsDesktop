'use strict';
const { app, BrowserWindow, session, webContents, safeStorage } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const { PasswordVault } = require('../main/passwords/PasswordVault');
const { createPasswordManager } = require('../main/passwords/passwordManager');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-password-fields-'));
app.setPath('userData', profile);
let manager, page, finished = false;
const delay = ms => new Promise(r => setTimeout(r, ms));
const deadline = setTimeout(() => finish(1), 60000);
async function until(fn) { for (let i = 0; i < 70; i++) { const r = await fn(); if (r) return r; await delay(100); } throw new Error('timeout'); }
const runJS = code => page.webContents.executeJavaScript(code);
const count = () => runJS(`[...document.documentElement.children].filter(e=>e.tagName.startsWith('X-')).length`);
async function key(keyCode) {
  const [key, code, n] = { Down: ['ArrowDown','ArrowDown',40], Return: ['Enter','Enter',13], ESCAPE: ['Escape','Escape',27] }[keyCode];
  for (const type of ['keyDown','keyUp']) await page.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: n });
  await delay(120);
}
async function focus(selector) { await runJS(`document.querySelector(${JSON.stringify(selector)}).blur();document.querySelector(${JSON.stringify(selector)}).focus()`); await delay(250); }
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
const action = (name, id = '') => ui().executeJavaScript(`passwords.action(${JSON.stringify(name)},${JSON.stringify(id)})`);
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('fields-test');
  const html = '<!doctype html><style>body{padding:50px}input{display:block;margin:8px;width:250px;height:30px}button{margin:10px}</style><form><input autocomplete="username"><input type="password"><button>Log in</button></form><script>window.events=[];document.addEventListener("input",e=>events.push(e.target.type));document.querySelector("form").onsubmit=e=>{e.preventDefault();document.body.innerHTML="<button>Log out</button>"}</script>';
  partition.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html' } }));
  manager = createPasswordManager({ getParent: () => page, partition });
  page = new BrowserWindow({ show: false, width: 700, height: 650, webPreferences: { backgroundThrottling: false, session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  manager.bind(page.webContents);
  await page.loadURL('https://fields.example/login'); await delay(150);
  page.webContents.debugger.attach('1.3');
  await page.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
 
  await focus('input'); assert.equal(await count(), 0, 'empty vault has no popup');
  const vault = new PasswordVault({ file: path.join(profile, 'cobrowser-password-vault.json'), safeStorage });
  vault.save({ origin: 'https://fields.example', username: 'alpha', password: 'test-alpha' });
  vault.save({ origin: 'https://fields.example', username: 'beta', password: 'test-beta' }); vault.lock();
  await focus('input[type=password]'); await until(async () => await count() === 1);
  assert.equal(await runJS(`[...document.documentElement.children].find(e=>e.tagName.startsWith('X-')).shadowRoot`), null);
  fs.writeFileSync(path.join(os.tmpdir(), 'flops-password-fields.png'), (await page.webContents.capturePage()).toPNG());
  await key('ESCAPE'); assert.equal(await count(), 0);
  await focus('input'); await until(async () => await count() === 1);
  await key('Down'); await key('Down'); await key('Return');
  await until(() => runJS(`document.querySelector('input[type=password]').value === 'test-beta'`));
  assert.equal(await runJS(`document.querySelector('input').value`), 'beta');
  assert.deepEqual(await runJS('events'), ['text','password']); assert.equal(await count(), 0);
  await focus('input[type=password]'); await until(async () => await count() === 1);
  await runJS(`document.querySelector('input[type=password]').blur()`); assert.equal(await count(), 0);
  await focus('input'); await until(async () => await count() === 1);
  await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 600, y: 450, button: 'left', clickCount: 1 });
  await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 600, y: 450, button: 'left', clickCount: 1 });
  assert.equal(await count(), 0);
  await focus('input[type=password]'); await until(async () => await count() === 1);
  await runJS(`[...document.documentElement.children].find(e=>e.tagName.startsWith('X-')).remove()`); await delay(150); assert.equal(await count(), 0);
  await focus('input'); await until(async () => await count() === 1);
  await runJS(`document.body.replaceChildren()`); await delay(150); assert.equal(await count(), 0);
  await page.loadURL('https://fields.example/login'); await delay(150); await focus('input[type=password]'); await until(async () => await count() === 1);
  await runJS(`document.querySelector('input[type=password]').remove()`); await delay(200); assert.equal(await count(), 0);
  await page.loadURL('https://fields.example/login'); await delay(200); await focus('input');
  await until(async () => await count() === 1);
  // Native click into the first row (page-created .click() must not work).
  const rect = await runJS(`(()=>{const h=[...document.documentElement.children].find(e=>e.tagName.startsWith('X-'));h.click();const r=h.getBoundingClientRect();return {x:Math.round(r.left+30),y:Math.round(r.top+48)}})()`);
  assert.equal(await runJS(`document.querySelector('input[type=password]').value`), '');
  await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', ...rect, button: 'left', clickCount: 1 });
  await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rect, button: 'left', clickCount: 1 });
  await until(() => runJS(`document.querySelector('input[type=password]').value === 'test-alpha'`));
  await focus('input[type=password]'); await until(async () => await count() === 1);
  await key('Down'); await key('Down'); await key('Down'); await key('Return');
  await until(() => ui() && !ui().isLoading()); assert.equal((await action('state')).entries.length, 2);
  await ui().executeJavaScript(`document.getElementById('capture').click()`);
  await until(() => ui().executeJavaScript(`document.getElementById('management').hidden`));
  assert.equal(await ui().executeJavaScript(`document.getElementById('candidate-password').value`), '••••••••••••');
  assert.equal((await action('reveal-candidate')).password, 'test-alpha');
  ui().debugger.attach('1.3'); await ui().debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await ui().executeJavaScript(`document.getElementById('show-candidate').click()`);
  await until(() => ui().executeJavaScript(`document.getElementById('candidate-password').value === 'test-alpha'`));
  await ui().executeJavaScript(`window.dispatchEvent(new Event('blur'))`);
  assert.equal(await ui().executeJavaScript(`document.getElementById('candidate-password').value`), '••••••••••••');
  fs.writeFileSync(path.join(os.tmpdir(), 'flops-password-save.png'), (await ui().capturePage()).toPNG());
  await action('never'); assert.deepEqual((await action('state')).neverSave, ['https://fields.example']);
  vault.lock(); assert.deepEqual(vault.preferences(), ['https://fields.example']); vault.lock();
  assert.equal(fs.readFileSync(path.join(profile, 'cobrowser-password-vault.json'), 'utf8').includes('fields.example'), false);
  await page.loadURL('https://fields.example/login'); await delay(200);
  await runJS(`document.querySelector('input').value='new-attempt';document.querySelector('input[type=password]').value='different-test';document.querySelector('form').requestSubmit()`);
  await delay(4000); assert.equal((await action('state')).candidate, null, 'never-save suppresses automatic prompt');
  await action('allow-save', 'https://fields.example'); assert.deepEqual((await action('state')).neverSave, []);
  await page.loadURL('https://other.example/login'); await delay(150); await focus('input'); assert.equal(await count(), 0);
  console.log(JSON.stringify({ pass: true, checks: ['empty/exact-origin filtering', 'closed shadow', 'Escape/blur/outside click', 'multiple accounts', 'trusted keyboard and mouse selection', 'synthetic click rejected', 'input events', 'removed field/host and replaced body cleanup', 'manage entry', 'dedicated masked confirmation', 'never-save encryption/restart/reversal'], screenshots: ['flops-password-fields.png','flops-password-save.png'] }));
}
run().then(() => finish(0), e => { console.error(e.stack); finish(1); });
function finish(code) { if (finished) return; finished = true; clearTimeout(deadline); manager?.dispose(); for (const w of BrowserWindow.getAllWindows()) w.destroy(); app.exit(code); }
