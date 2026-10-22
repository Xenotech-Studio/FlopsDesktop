'use strict';
// Run with Electron, not node. Uses a throwaway profile and synthetic credentials only.
const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { PasswordService, originOf, CHANNEL } = require('../main/passwords/PasswordService');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'), 'isolated profile required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const results = [];
let service, server;
const windows = [];
const credential = origin => ({ origin, username: 'flops-probe@example.invalid', password: 'synthetic-not-a-secret' });
function record(name, status = 'pass', detail) {
  results.push({ name, status, ...(detail ? { detail } : {}) });
  console.log(JSON.stringify(results.at(-1)));
}
async function check(name, fn) { await fn(); record(name); }
async function until(fn) {
  for (let i = 0; i < 100; i++) { if (fn()) return; await delay(30); }
  throw new Error('ready_timeout');
}
function makeWindow(preload = path.resolve(__dirname, '../bridge/cobrowserPasswordPreload.js')) {
  const w = new BrowserWindow({ show: false, width: 1000, height: 800,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  windows.push(w);
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return w;
}
async function load(wc, url) {
  await wc.loadURL(url);
  await until(() => service.page(wc).token);
}
async function run() {
  await app.whenReady();
  service = new PasswordService(ipcMain, { allowLoopback: true });
  server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><title>Credential probe</title><body>
      <form onsubmit="event.preventDefault()"><input name="user" autocomplete="username"><input name="pass" type="password" autocomplete="current-password"></form>
      <input type="password" style="display:none"><script>
      window.events=0;document.addEventListener('input',()=>window.events++);
      window.spa=()=>{history.pushState({},'', '/spa');document.querySelector('form').innerHTML='<input type="email" autocomplete="username"><input type="password">'};
      </script></body>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const win = makeWindow(); const wc = win.webContents;
  service.bind(wc);
  await load(wc, origin);
  await check('isolated-world and no webpage IPC capability', async () => {
    await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: 'globalThis.privateMarker=42' }]);
    assert.equal(await wc.executeJavaScript('typeof privateMarker'), 'undefined');
    assert.equal(await wc.executeJavaScript('typeof require'), 'undefined');
    assert.equal(await wc.executeJavaScript('typeof ipcRenderer'), 'undefined');
    assert.equal(await wc.executeJavaScript('typeof token'), 'undefined');
  });
  await check('exact origin boundaries', async () => {
    assert.equal(originOf('https://example.com:443/x'), 'https://example.com');
    assert.notEqual(originOf('https://example.com'), originOf('https://sub.example.com'));
    assert.notEqual(originOf('https://example.com'), originOf('https://example.com:444'));
    assert.throws(() => originOf('http://example.com'));
    assert.notEqual(originOf('https://exаmple.com'), originOf('https://example.com'));
  });
  await check('guard drops in-flight results and drains before fill', async () => {
    let release; const held = new Promise(resolve => { release = resolve; });
    const task = service.runExternal(wc, async () => { await held; return wc.executeJavaScript('document.title'); });
    const rejected = assert.rejects(task, /private_login/);
    await delay(10);
    let ready = false;
    const entering = service.enterPrivate(wc, async () => {}).then(() => { ready = true; });
    await delay(10); assert.equal(ready, false);
    release(); await entering; await rejected;
  });
  await check('guard blocks Agent reads, remote frames and inputs', async () => {
    let invoked = false;
    for (const operation of [() => wc.executeJavaScript('document.body.innerText'),
      () => wc.capturePage(), () => wc.sendInputEvent({ type: 'keyDown', keyCode: 'A' })]) {
      await assert.rejects(service.runExternal(wc, () => { invoked = true; return operation(); }), /private_login/);
    }
    assert.equal(invoked, false);
  });
  await check('top-frame IPC scan, hidden field exclusion, one-shot fill', async () => {
    const scan = await service.inspect(wc); assert.equal(scan.forms.length, 1);
    const permit = service.authorize(wc, scan, scan.forms[0].id);
    assert.deepEqual(await service.fill(wc, permit, credential(origin)), { filled: true });
    assert.equal(await wc.executeJavaScript('document.querySelector("input[type=password]").value.length'), 22);
    assert.equal(await wc.executeJavaScript('window.events'), 2);
    await assert.rejects(service.fill(wc, permit, credential(origin)), /fill_rejected/);
  });
  await check('page can read filled password (documented boundary)', async () => {
    assert.equal(await wc.executeJavaScript('document.querySelector("input[type=password]").value === "synthetic-not-a-secret"'), true);
  });
  await check('SPA replacement and fresh document authorization', async () => {
    const stale = await service.inspect(wc);
    const permit = service.authorize(wc, stale, stale.forms[0].id);
    await wc.executeJavaScript('spa()'); await until(() => service.page(wc).token);
    await assert.rejects(service.fill(wc, permit, credential(origin)), /fill_rejected/);
    const scan = await service.inspect(wc);
    assert.equal(scan.forms.length, 1);
    await service.fill(wc, service.authorize(wc, scan, scan.forms[0].id), credential(origin));
  });
  await check('navigation invalidates permit and preserves private state', async () => {
    const scan = await service.inspect(wc);
    const permit = service.authorize(wc, scan, scan.forms[0].id);
    const loading = wc.loadURL(origin + '/next');
    await loading; await until(() => service.page(wc).token);
    await assert.rejects(service.fill(wc, permit, credential(origin)), /fill_rejected/);
    await assert.rejects(service.runExternal(wc, () => 'read'), /private_login/);
  });
  await check('cross-origin action and replaced hidden target rejected', async () => {
    await wc.executeJavaScript('document.querySelector("form").action="https://example.invalid"');
    assert.equal((await service.inspect(wc)).forms.length, 0);
    await wc.executeJavaScript('document.querySelector("form").action=location.href');
    const scan = await service.inspect(wc);
    const permit = service.authorize(wc, scan, scan.forms[0].id);
    await wc.executeJavaScript('document.querySelector("input[type=password]").style.display="none"');
    await assert.rejects(service.fill(wc, permit, credential(origin)), /preload_rejected/);
  });
  await check('unregistered WebContents cannot forge private IPC reply', async () => {
    const roguePreload = path.join(profile, 'rogue.js');
    fs.writeFileSync(roguePreload, `const {ipcRenderer}=require('electron');ipcRenderer.on('forge',(_e,m)=>ipcRenderer.send(${JSON.stringify(CHANNEL)},m));`);
    const rogue = makeWindow(roguePreload);
    await rogue.loadURL(origin);
    let accepted = false;
    const p = service.page(wc);
    p.pending.set('forged', { token: p.token, epoch: p.epoch, origin, resolve: () => { accepted = true; } });
    rogue.webContents.send('forge', { id: 'forged', token: p.token, ok: true, result: {} });
    await delay(100); assert.equal(accepted, false); p.pending.delete('forged'); rogue.destroy();
  });
  if (process.argv.includes('--real-sites')) {
    for (const url of ['https://github.com/login', 'https://gitlab.com/users/sign_in']) {
      const site = makeWindow(); const swc = site.webContents;
      service.bind(swc);
      try {
        await Promise.race([load(swc, url), delay(25000).then(() => { throw new Error('site_timeout'); })]);
        await service.enterPrivate(swc, async () => {});
        const scan = await service.inspect(swc);
        if (!scan.forms.length) throw new Error('no_supported_top_frame_form');
        await service.fill(swc, service.authorize(swc, scan, scan.forms[0].id), credential(scan.origin));
        const filled = await swc.executeJavaScript('Array.from(document.querySelectorAll("input[type=password]")).some(e=>e.value === "synthetic-not-a-secret")');
        assert.equal(filled, true);
        record(new URL(url).hostname, 'pass', 'synthetic values filled; never submitted');
      } catch (error) { record(new URL(url).hostname, 'blocked', error.message); }
      finally { site.destroy(); }
    }
  }
}
run().then(() => finish(0), error => { console.error(error.stack); finish(1); });
function finish(code) {
  service?.dispose();
  for (const w of windows) if (!w.isDestroyed()) w.destroy();
  server?.close();
  // All data in this profile is synthetic; remove it only after Electron has exited.
  console.log(JSON.stringify({ summary: results, temporaryProfile: profile }));
  app.exit(code);
}
