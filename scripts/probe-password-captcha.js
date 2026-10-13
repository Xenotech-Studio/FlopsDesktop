'use strict';
// Synthetic credentials, isolated profile, real preload/IPC/confirmation UI. No CAPTCHA solving.
const { app, BrowserWindow, session, webContents, ipcMain } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { LoginAttempt } = require('../main/passwords/LoginAttempt');
const observe = LoginAttempt.prototype.observe;
let discarded = null;
LoginAttempt.prototype.observe = function(url, status, now = Date.now()) {
  const started = this.attempt?.started;
  const result = observe.call(this, url, status, now);
  if (started && !this.attempt && !result) discarded = { ageMs: now - started, password: status.password, challenge: status.challenge, error: status.error };
  return result;
};
const { createPasswordManager } = require('../main/passwords/passwordManager');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'flops-captcha-')));
const delay = ms => new Promise(r => setTimeout(r, ms));
const duration = process.argv.includes('--long') ? 32000 : 10000;
let manager, page, finished = false, captures = 0;
const watchdog = setTimeout(() => finish(1), duration * 2 + 25000);
const js = code => page.webContents.executeJavaScript(code);
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('captcha-fixture');
  partition.protocol.handle('https', request => new Response(new URL(request.url).pathname === '/home' ? '<h1>Welcome</h1>' : `<!doctype html><meta charset=utf-8>
  <form><input autocomplete=username><input type=password><button>Log in</button></form>
  <script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.insertAdjacentHTML('beforeend','<div class="captcha-modal" role="dialog"><p role="${process.argv.includes('--no-alert') ? 'status' : 'alert'}">请拖动滑块完成人机验证</p><button type="button">完成验证</button></div>')};</script>`, {headers:{'Content-Type':'text/html; charset=utf-8'}}));
  ipcMain.on('flops-password-probe:v1',(_e,m)=>{if(m.kind==='candidate')captures++});
  manager = createPasswordManager({getParent:()=>page,partition});
  page = new BrowserWindow({show:false,webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  manager.bind(page.webContents);
  const submit = async name => {
    await page.loadURL('https://captcha.example/login'); await delay(200);
    await js(`document.querySelector('input').value=${JSON.stringify(name)};document.querySelector('input[type=password]').value='synthetic-only';document.querySelector('form').requestSubmit()`);
  };
  await submit('success'); await delay(duration);
  assert.equal(ui(),undefined,'no prompt while CAPTCHA is pending');
  await js(`location.href='/home'`); await delay(4200);
  const prompt = !!ui() && !ui().isLoading() && !!(await ui().executeJavaScript('passwords.action("state")')).candidate;
  console.log(JSON.stringify({scenario:'captcha-then-navigation',duration,captures,prompt,discarded}));
  assert.equal(prompt,true,'completed challenge must preserve the candidate');
  await ui().executeJavaScript('passwords.action("dismiss")');
  await submit('wrong-password'); await delay(1000);
  // A true credential failure remains fatal even inside the challenge popup.
  await js(`document.querySelector('.captcha-modal p').setAttribute('role','alert');document.querySelector('.captcha-modal p').textContent='密码错误'`);await delay(1500);
  await js(`location.href='/home'`);await delay(3800);
  assert.equal(ui(),undefined,'real error must discard candidate even if navigation follows');
  console.log('PASS real credential error wins over challenge; no false save prompt');
}
run().then(()=>finish(0),e=>{console.error(e.stack);finish(1)});
function finish(code){if(finished)return;finished=true;clearTimeout(watchdog);manager?.dispose();for(const w of BrowserWindow.getAllWindows())w.destroy();app.exit(code)}
