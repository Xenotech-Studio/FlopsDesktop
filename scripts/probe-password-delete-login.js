'use strict';
// Regression: field fill -> successful login -> delete credential -> login again.
// All credentials are synthetic; diagnostics contain stages/booleans only.
const { app, BrowserWindow, session, webContents, safeStorage } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { PasswordVault } = require('../main/passwords/PasswordVault');
const { LoginAttempt } = require('../main/passwords/LoginAttempt');
let starts = 0, successes = 0, rejected = 0;
const originalStart = LoginAttempt.prototype.start, originalObserve = LoginAttempt.prototype.observe;
LoginAttempt.prototype.start = function (...args) { starts++; const r = originalStart.apply(this, args); if (!r) rejected++; return r; };
LoginAttempt.prototype.observe = function (...args) { const r = originalObserve.apply(this, args); if (r) successes++; return r; };
const { createPasswordManager } = require('../main/passwords/passwordManager');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-delete-login-'));
app.setPath('userData', profile);
let manager, page, finished = false;
const delay = ms => new Promise(r => setTimeout(r, ms));
const deadline = setTimeout(() => finish(1), 90000);
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
const js = code => page.webContents.executeJavaScript(code);
const action = (name, id = '') => ui().executeJavaScript(`passwords.action(${JSON.stringify(name)},${JSON.stringify(id)})`);
async function until(fn) { for (let i = 0; i < 70; i++) { const r = await fn(); if (r) return r; await delay(100); } throw new Error('timeout'); }
async function load() { await page.loadURL('https://regression.example/login'); await delay(150); }
async function submit() { await js(`document.querySelector('input').value='synthetic';document.querySelector('input[type=password]').value='test-only';document.querySelector('form').requestSubmit()`); }
async function fieldFill() {
  await js(`document.querySelector('input[type=password]').focus()`);
  await until(() => js(`[...document.documentElement.children].some(e=>e.tagName.startsWith('X-'))`));
  for (const [key, n] of [['ArrowDown',40], ['Enter',13]]) for (const type of ['keyDown','keyUp'])
    await page.webContents.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, windowsVirtualKeyCode: n });
  await until(() => js(`document.querySelector('input[type=password]').value === 'test-only'`));
}
async function manage() { manager.open(page.webContents); await until(() => ui() && !ui().isLoading()); }
async function candidate() { return until(async () => ui() && !ui().isLoading() && (await action('state')).candidate); }
async function close() { const old = ui(); const w = BrowserWindow.getAllWindows().find(w => w !== page); w?.close(); if (old) await until(() => old.isDestroyed()); }
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('delete-login');
  partition.protocol.handle('https', () => new Response('<!doctype html><form><input autocomplete="username"><input type="password"><button>Login</button></form><script>document.querySelector("form").onsubmit=e=>{e.preventDefault();history.pushState({},"","/home");document.body.innerHTML="<button>Log out</button>"}</script>', { headers: { 'Content-Type':'text/html' } }));
  const vault = new PasswordVault({ file: path.join(profile, 'cobrowser-password-vault.json'), safeStorage });
  const saved = vault.save({ origin: 'https://regression.example', username: 'synthetic', password: 'test-only' }); vault.lock();
  manager = createPasswordManager({ getParent: () => page, partition });
  page = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  manager.bind(page.webContents); await load();
  page.webContents.debugger.attach('1.3'); await page.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await fieldFill();
  if (process.argv.includes('--control')) {
    await manage(); await action('delete', saved.entryId); await close();
    await submit(); await candidate();
    console.log(JSON.stringify({ pass: true, control: 'fill then delete without prior submission still prompts' })); return;
  }
  await submit(); await delay(3800);
  assert.equal(ui(), undefined); assert.equal(successes, 1);
  console.log(JSON.stringify({ stage: 'saved-credential-login', captured: starts > 0, successful: successes === 1, prompt: false }));
  await manage(); assert.deepEqual((await action('state')).neverSave, []);
  assert.equal((await action('delete', saved.entryId)).ok, true); assert.equal((await action('state')).entries.length, 0); await close();
  const before = { starts, successes, rejected };
  await load(); await submit(); await delay(3800);
  const prompted = !!ui() && !!(await action('state')).candidate;
  console.log(JSON.stringify({ stage: 'delete-then-login', captured: starts > before.starts, successes: successes-before.successes, suppressedCaptures: rejected-before.rejected, prompt: prompted }));
  assert.equal(prompted, true, 'Deleting a credential must allow the next successful login to prompt immediately');
  await action('save'); await until(() => !ui());
  // The prompt itself also creates suppression. Deleting immediately after saving must clear that too.
  await manage(); const id = (await action('state')).entries[0].entryId;
  await action('delete', id); await close(); await load(); await submit(); await candidate();
  await action('dismiss'); await until(() => !ui());
  await load(); await submit(); await delay(3800); assert.equal(ui(), undefined, 'explicit dismissal still suppresses repeated prompts');
  console.log(JSON.stringify({ pass: true, checks: ['field fill and success', 'unchanged saved credential stays quiet', 'delete immediately re-enables prompt', 'save then delete re-enables prompt', 'dismissal still suppresses'] }));
}
run().then(() => finish(0), e => { console.error(e.message); finish(1); });
function finish(code) { if (finished) return; finished = true; clearTimeout(deadline); manager?.dispose(); for (const w of BrowserWindow.getAllWindows()) w.destroy(); app.exit(code); }
