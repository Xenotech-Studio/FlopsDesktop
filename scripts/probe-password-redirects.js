'use strict';
// Isolated HTTPS fixtures only. Never accesses real accounts or solves CAPTCHA.
const { app, BrowserWindow, session, webContents, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { PasswordService } = require('../main/passwords/PasswordService');
const { PasswordVault } = require('../main/passwords/PasswordVault');
const { createPasswordManager } = require('../main/passwords/passwordManager');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-redirects-'));
app.setPath('userData', profile);
let service, manager, page, finished = false, captures = 0;
const originalBind = PasswordService.prototype.bind;
PasswordService.prototype.bind = function(wc) { service = this; return originalBind.call(this, wc); };
const delay = ms => new Promise(r => setTimeout(r, ms));
const js = code => page.webContents.executeJavaScript(code);
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
const source = 'https://passport.compshare.cn';
const baseline = process.argv.includes('--baseline');
const watchdog = setTimeout(()=>finish(1),120000);
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('redirect-fixtures');
  partition.protocol.handle('https', async request => {
    const u = new URL(request.url);
    if (u.pathname === '/slow-resource') { await delay(6500); return new Response('',{headers:{'Content-Type':'image/png'}}); }
    let body = '<h1>Dashboard</h1>';
    if (u.pathname === '/login') body = `<form><input autocomplete=username><input type=password><button>Log in</button></form><script>document.querySelector('form').onsubmit=e=>{e.preventDefault();document.body.insertAdjacentHTML('beforeend','<div class="captcha">Complete verification</div>')}</script>`;
    if (u.pathname === '/redirect') body = `<script>location.replace('https://console.compshare.cn/home')</script>`;
    if (u.pathname === '/slow') body += '<img src="/slow-resource">';
    return new Response('<!doctype html>'+body,{headers:{'Content-Type':'text/html; charset=utf-8'}});
  });
  manager = createPasswordManager({getParent:()=>page,partition});
  page = new BrowserWindow({show:false,webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  manager.bind(page.webContents);
  ipcMain.on('flops-password-probe:v1',(_e,m)=>{if(m.kind==='candidate')captures++});
  let navigation = [];
  page.webContents.on('did-start-navigation',(_e,url,_inPlace,main)=>{if(main)navigation.push({url,pending:!!service.page(page.webContents).login.attempt})});
  for (const scenario of ['subdomain','path','spa','slow','unrelated','verify']) {
    await page.loadURL(source+'/login');await delay(200);navigation=[];
    const before=captures;
    await js(`document.querySelector('input').value=${JSON.stringify(scenario)};document.querySelector('input[type=password]').value='synthetic-only';document.querySelector('form').requestSubmit()`);
    await delay(700);assert.equal(captures,before+1);
    assert.ok(service.page(page.webContents).login.attempt,'automatic capture received');
    if(scenario==='spa')await js(`document.body.innerHTML='<h1>Dashboard</h1>';history.pushState({},'', '/home')`);
    else {
      const destination = scenario==='subdomain'?source+'/redirect':scenario==='path'?source+'/console/login-redirect':scenario==='slow'?source+'/slow':scenario==='verify'?source+'/user/verify':'https://unrelated.example/home';
      await js(`location.href=${JSON.stringify(destination)}`);
    }
    if(scenario==='slow') {await delay(1500);assert.equal(ui(),undefined);assert.equal((await service.request(page.webContents,'status')).loaded,false);await delay(6500);}
    await delay(3800);
    const state=ui()&&!ui().isLoading()?await ui().executeJavaScript('passwords.action("state")'):null;
    const prompt=!!state?.candidate;
    console.log(JSON.stringify({scenario,captured:true,prompt,navigation}));
    if(!baseline)assert.equal(prompt,!['unrelated','verify'].includes(scenario));
    if(prompt){
      assert.equal(state.candidate.origin,source,'always save under the submitted origin');
      await ui().executeJavaScript('passwords.action("save")');
      const vault=new PasswordVault({file:path.join(profile,'cobrowser-password-vault.json'),safeStorage});
      const entry=vault.list(source).find(e=>e.username===scenario);assert.ok(entry);
      assert.equal(vault.list('https://console.compshare.cn').length,0,'destination never gains credentials');vault.lock();
      if(scenario==='subdomain'){
        await js(`document.body.innerHTML='<form><input autocomplete=username><input type=password></form>'`);
        await assert.rejects(service.fillAccount(page.webContents,entry.entryId), /origin_mismatch|fill_rejected/);
        assert.equal(await js(`document.querySelector('input[type=password]').value`),'');
        console.log('PASS saved under source origin; destination fill rejected');
      }
    }
  }
}
run().then(()=>finish(0),e=>{console.error(e.stack);finish(1)});
function finish(code){if(finished)return;finished=true;clearTimeout(watchdog);manager?.dispose();for(const w of BrowserWindow.getAllWindows())w.destroy();app.exit(code)}
