'use strict';
// Read-only form structure probe; clicks login-mode tabs, never submits credentials.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { PasswordService } = require('../main/passwords/PasswordService');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'flops-tab-site-')));
let service, page, finished = false;
const delay = ms => new Promise(r => setTimeout(r, ms));
const watchdog = setTimeout(() => finish(1), 45000);
async function snapshot() {
  const structure = await page.webContents.executeJavaScript(`(()=>{
    const visible=e=>!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden';
    return {origin:location.origin,inputs:[...document.querySelectorAll('input')].map(e=>({type:e.type,name:e.name,autocomplete:e.autocomplete,visible:visible(e),disabled:e.disabled,readonly:e.readOnly,formClass:e.form?.className,action:e.form?.action})),buttons:[...document.querySelectorAll('button,[role=tab]')].filter(visible).map(e=>({tag:e.tagName,type:e.type,role:e.getAttribute('role'),text:e.textContent.trim()}))};
  })()`);
  let inspect; try { inspect = await service.inspect(page.webContents); } catch(e) { inspect = { error: e.message }; }
  return { ...structure, detectedForms: inspect.forms?.length, error: inspect.error };
}
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('tab-site');
  partition.registerPreloadScript({ type: 'frame', filePath: path.resolve(__dirname, '../bridge/cobrowserPasswordPreload.js') });
  service = new PasswordService(ipcMain);
  page = new BrowserWindow({ show: false, webPreferences: { session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  service.bind(page.webContents);
  await Promise.race([page.loadURL('https://passport.compshare.cn/login'), delay(20000).then(()=>{throw new Error('site_load_timeout')})]);
  for(let i=0;i<30;i++) { if(await page.webContents.executeJavaScript(`document.body.innerText.includes('账号登录')`)) break; await delay(300); }
  const sms = await snapshot();
  console.log(JSON.stringify({ stage: 'sms', ...sms }));
  assert.equal(sms.detectedForms, 0);
  const target = await page.webContents.executeJavaScript(`(()=>{const matches=[...document.querySelectorAll('*')].filter(e=>['账号登录','帐号登录','账密登录','密码登录'].includes(e.innerText?.trim())&&e.getClientRects().length);matches.sort((a,b)=>a.getBoundingClientRect().width*a.getBoundingClientRect().height-b.getBoundingClientRect().width*b.getBoundingClientRect().height);const e=matches[0];if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  if(!target)throw new Error('account_tab_not_found');
  page.webContents.debugger.attach('1.3');
  for(const type of ['mousePressed','mouseReleased']) await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...target,button:'left',clickCount:1});
  await delay(800);
  const account = await snapshot();
  console.log(JSON.stringify({ stage: 'account', ...account, submitted: false }));
  assert.equal(account.detectedForms, 1);
}
run().then(()=>finish(0),e=>{console.error(e.message);finish(1)});
function finish(code){if(finished)return;finished=true;clearTimeout(watchdog);service?.dispose();page?.destroy();app.exit(code)}
