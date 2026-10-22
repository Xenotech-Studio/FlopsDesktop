'use strict';
// Local HTTPS fixtures plus optional public practice site. Never uses a personal profile.
const { app, BrowserWindow, session, webContents } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { createPasswordManager } = require('../main/passwords/passwordManager');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'), 'isolated profile required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const delay = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function passed(check) { results.push(check); console.log('PASS', check); }
let manager, page;
const watchdog = setTimeout(() => { console.error('probe deadline exceeded'); finish(1); }, 90000);
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
async function waitFor(fn, ms = 6500) { const end = Date.now() + ms; while (Date.now() < end) { const r = await fn(); if (r) return r; await delay(100); } throw new Error('probe timeout'); }
const action = name => ui().executeJavaScript(`passwords.action(${JSON.stringify(name)})`);
async function candidate() { return waitFor(async () => { if (!ui() || ui().isLoading()) return false; return (await action('state')).candidate; }); }
async function closeUi() { const w = BrowserWindow.getAllWindows().find(w => ['本机浏览器密码', '保存网站密码'].includes(w.getTitle())); w?.close(); await delay(150); }
const form = '<form><input autocomplete="username"><input type="password" autocomplete="current-password"><button>Log in</button></form>';
async function load(mode) { await page.loadURL('https://fixture.example/' + mode); await delay(200); }
async function submit(username = 'probe', password = 'synthetic-only') {
  await page.webContents.executeJavaScript(`document.querySelector('input[autocomplete=username]') && (document.querySelector('input[autocomplete=username]').value=${JSON.stringify(username)});document.querySelector('input[type=password]').value=${JSON.stringify(password)};document.querySelector('form').requestSubmit()`);
}
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('auto-login');
  partition.protocol.handle('https', request => {
    const mode = new URL(request.url).pathname;
    let body = form;
    if (mode === '/home') body = '<h1>Welcome</h1>';
    else if (mode === '/first') body = '<form><input autocomplete="username"><button>Next</button></form><script>document.querySelector("form").onsubmit=e=>{e.preventDefault();location.href="/password"}</script>';
    else {
      if (mode === '/password') body = '<form><input type="password"><button>Log in</button></form>';
      const effect = mode === '/nav' || mode === '/password' ? 'location.href="/home"' : mode === '/spa' ? 'document.body.innerHTML="<button>Log out</button>"' : mode === '/error' ? 'document.body.insertAdjacentHTML("beforeend","<p role=alert>Incorrect password</p>")' : 'location.href="/login-again"';
      body += `<script>document.querySelector('form').onsubmit=e=>{e.preventDefault();${effect}}</script>`;
    }
    return new Response('<!doctype html>' + body, { headers: { 'Content-Type': 'text/html' } });
  });
  manager = createPasswordManager({ getParent: () => page, partition });
  page = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  manager.bind(page.webContents);
  await load('nav'); await submit(); assert.equal((await candidate()).username, 'probe'); await action('save'); await closeUi(); passed('navigation success');
  await load('nav'); await submit(); await delay(4000); assert.equal(ui(), undefined); passed('unchanged saved password suppressed');
  await load('spa'); await submit('probe', 'changed-only'); assert.equal((await candidate()).updating, true); await action('dismiss');
  await delay(3500); assert.equal(ui(), undefined);
  await closeUi(); await load('spa'); await submit('probe', 'changed-only'); await delay(3500); assert.equal(ui(), undefined); passed('SPA success, update and dismissal suppression');
  await load('error'); await submit('wrong', 'wrong'); await delay(3500); assert.equal(ui(), undefined); passed('visible error rejected');
  await load('failure'); await submit('wrong', 'wrong'); await delay(4000); assert.equal(ui(), undefined); passed('returned login rejected');
  await load('first'); await page.webContents.executeJavaScript(`document.querySelector('input').value='multi-step';document.querySelector('form').requestSubmit()`);
  await waitFor(() => page.webContents.getURL().endsWith('/password')); await delay(200); assert.equal(ui(), undefined);
  await submit('', 'step-password'); assert.equal((await candidate()).username, 'multi-step'); await action('dismiss'); await closeUi(); passed('multi-step username survives navigation');
  if (process.argv.includes('--real-site')) {
    // Publicly documented practice credentials, no user account or user cookies.
    const realSession = session.fromPartition('public-practice');
    if (process.env.HTTPS_PROXY) await realSession.setProxy({ proxyRules: process.env.HTTPS_PROXY });
    manager.dispose();
    manager = createPasswordManager({ getParent: () => page, partition: realSession });
    const real = new BrowserWindow({ show: false, webPreferences: { session: realSession, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    manager.bind(real.webContents);
    try {
      await Promise.race([real.loadURL('https://the-internet.herokuapp.com/login'), delay(20000).then(() => { throw new Error('public site load timeout'); })]); await delay(300);
      await real.webContents.executeJavaScript(`document.querySelector('#username').value='tomsmith';document.querySelector('#password').value='SuperSecretPassword!';document.querySelector('form').requestSubmit()`);
      const c = await candidate(); assert.equal(c.origin, 'https://the-internet.herokuapp.com'); await action('dismiss');
      passed('public practice site real POST/navigation success');
    } finally { real.destroy(); }
  }
  console.log(JSON.stringify({ pass: true, checks: results }));
}
run().then(() => finish(0), e => { console.error(e.message, JSON.stringify(results)); finish(1); });
function finish(code) { clearTimeout(watchdog); manager?.dispose(); for (const w of BrowserWindow.getAllWindows()) w.destroy(); app.exit(code); }
