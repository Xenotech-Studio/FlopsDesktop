'use strict';
// Real sandbox preload, isolated profile, synthetic forms only. No HTTP vault grant.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { originOf } = require('../main/passwords/PasswordService');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-password-contexts-'));
app.setPath('userData', profile);
app.on('window-all-closed', () => {});
const source = fs.readFileSync(path.resolve(__dirname, '../bridge/cobrowserPasswordPreload.js'), 'utf8');
const CHANNEL = 'flops-password-probe:v1';
const delay = ms => new Promise(r => setTimeout(r, ms));
const errors = [], messages = [], tokens = new Set();
const timer = setTimeout(() => { console.error('context probe timeout'); app.exit(2); }, 30000);
ipcMain.on(CHANNEL, (event, message) => messages.push({ sender: event.sender.id, ...message }));
async function until(fn) {
  for (let i = 0; i < 100; i++) { const r = await fn(); if (r) return r; await delay(30); }
  throw new Error('probe timeout');
}
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('password-context-probe');
  const html = '<!doctype html><form><input autocomplete="username"><input type="password"></form>';
  for (const scheme of ['http', 'https']) partition.protocol.handle(scheme, () => new Response(html, { headers: { 'Content-Type': 'text/html' } }));
  const cases = [
    { name: 'HTTP', url: 'http://insecure.example/login', secure: false },
    { name: 'blank', url: 'about:blank', secure: false },
    { name: 'HTTPS', url: 'https://secure.example/login', secure: true },
    { name: 'missing RNG', prefix: "Object.defineProperty(globalThis.crypto, 'getRandomValues', { value: undefined });", skip: true },
    { name: 'broken RNG', prefix: "Object.defineProperty(globalThis.crypto, 'getRandomValues', { value() { throw new Error('unavailable'); } });", skip: true },
    { name: 'missing DOM API', prefix: 'globalThis.MutationObserver = undefined;', skip: true },
    { name: 'partial initialization failure', prefix: "globalThis.MutationObserver = class { observe() { throw new Error('unavailable'); } disconnect() {} };", skip: true },
  ];
  for (const [index, test] of cases.entries()) {
    const file = path.join(profile, `preload-${index}.js`);
    fs.writeFileSync(file, (test.prefix || '') + '\n' + source);
    const win = new BrowserWindow({ show: false, webPreferences: { session: partition, preload: file, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    const wc = win.webContents;
    wc.on('preload-error', (_event, _file, error) => errors.push(error.message));
    await wc.loadURL(test.url || 'https://secure.example/login');
    wc.debugger.attach('1.3');
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    if (test.skip) {
      wc.send(CHANNEL, { operation: 'hello' });
      await wc.executeJavaScript("document.querySelector('input').focus(); document.querySelector('form').requestSubmit(); true");
      await delay(150);
      assert.equal(messages.some(m => m.sender === wc.id), false, test.name);
    } else {
      const ready = await until(() => messages.find(m => m.sender === wc.id && m.kind === 'ready'));
      assert.match(ready.token, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      assert.equal(tokens.has(ready.token), false); tokens.add(ready.token);
      const info = await wc.executeJavaScript('({ secure: isSecureContext, uuid: typeof crypto.randomUUID, origin: location.origin })');
      assert.equal(info.secure, test.secure);
      if (!test.secure) assert.equal(info.uuid, 'undefined', 'no global polyfill');
      if (test.name === 'blank') await wc.executeJavaScript(`document.body.innerHTML=${JSON.stringify(html)};true`);
      wc.send(CHANNEL, { operation: 'inspect', token: ready.token, origin: info.origin, id: 'inspect' });
      const inspected = await until(() => messages.find(m => m.sender === wc.id && m.id === 'inspect'));
      assert.equal(inspected.ok, true); assert.equal(inspected.result.forms.length, 1);
      await wc.executeJavaScript("document.querySelector('input').focus(); true");
      const focused = await until(() => messages.find(m => m.sender === wc.id && m.kind === 'focus'));
      assert.match(focused.focusId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      wc.send(CHANNEL, { operation: 'suggestions', token: ready.token, origin: info.origin, focusId: focused.focusId, entries: [{ entryId: 'synthetic', username: 'fixture' }] });
      await until(() => wc.executeJavaScript("[...document.documentElement.children].some(el => /^X-[A-F0-9-]{36}$/.test(el.tagName))"));
      console.log('CONTEXT', test.name, JSON.stringify(info));
    }
    win.destroy();
    console.log('PASS', test.name);
  }
  assert.deepEqual(errors, [], 'no preload-error on any document');
  assert.throws(() => originOf('http://insecure.example'), /insecure_origin/, 'HTTP vault policy unchanged');
  console.log('PASS no preload errors; HTTP remains unauthorized by PasswordService');
}
run().then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) { clearTimeout(timer); for (const win of BrowserWindow.getAllWindows()) win.destroy(); app.exit(code); }
