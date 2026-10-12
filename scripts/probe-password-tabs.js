'use strict';
const { app, BrowserWindow, session, webContents, ipcMain, safeStorage } = require('electron');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const assert = require('node:assert/strict');
const { PasswordVault } = require('../main/passwords/PasswordVault');
const { createPasswordManager } = require('../main/passwords/passwordManager');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'flops-password-tabs-')));
let manager, page, finished = false, captures = 0;
const mode = process.argv.includes('--native') ? 'native' : 'spa';
const delay = ms => new Promise(r => setTimeout(r, ms));
const watchdog = setTimeout(() => finish(1), 25000);
const js = code => page.webContents.executeJavaScript(code);
const ui = () => webContents.getAllWebContents().find(w => w.getURL().endsWith('/cobrowser-passwords.html'));
async function click(selector) {
  const r = await js(`(()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  for(const type of ['mousePressed','mouseReleased']) await page.webContents.debugger.sendCommand('Input.dispatchMouseEvent',{type,...r,button:'left',clickCount:1});
}
async function run() {
  await app.whenReady();
  const partition = session.fromPartition('tab-fixture');
  const html = `<!doctype html><style>.off{display:none}input{display:block;margin:8px;height:30px}button{height:36px}</style>
  <button id=switch type=button>账号登录</button><form id=sms><input placeholder=手机号><input placeholder=验证码></form>
  <section id=pane class=off><form id=account><input autocomplete=username><input type=password><button id=login type=${mode === 'native' ? 'submit' : 'button'}><span>登 录</span></button></form></section>
  <script>const finish=()=>{document.body.innerHTML='<button>退出登录</button>';history.pushState({},'', '/home')};
  document.querySelector('#switch').onclick=()=>{document.querySelector('#sms').hidden=true;document.querySelector('#pane').className=''};
  document.querySelector('#account').onsubmit=e=>{e.preventDefault();finish()};
  ${mode === 'spa' ? "document.querySelector('#login').onclick=finish;" : ''}</script>`;
  partition.protocol.handle('https', () => new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8'}}));
  ipcMain.on('flops-password-probe:v1',(_e,m)=>{if(m.kind==='candidate')captures++});
  manager=createPasswordManager({getParent:()=>page,partition});
  page=new BrowserWindow({show:false,webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  manager.bind(page.webContents);await page.loadURL('https://tabs.example/login');await delay(100);
  page.webContents.debugger.attach('1.3');await page.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
  assert.equal(captures,0);assert.equal(ui(),undefined);
  await click('#switch');await delay(200);
  assert.equal(captures,0,'tab switch alone must not capture');
  await js(`document.querySelector('#account input').value='synthetic';document.querySelector('input[type=password]').value='test-only'`);
  await click('#login');await delay(3800);
  const prompt=!!ui()&&!ui().isLoading()&&!!(await ui().executeJavaScript('passwords.action("state")')).candidate;
  console.log(JSON.stringify({mode,captures,prompt}));
  assert.ok(captures>0,'visible password form must be captured');assert.equal(prompt,true);
  await ui().executeJavaScript('passwords.action("dismiss")');
  const vault = new PasswordVault({ file: path.join(app.getPath('userData'), 'cobrowser-password-vault.json'), safeStorage });
  vault.save({origin:'https://tabs.example',username:'synthetic',password:'test-only'});vault.lock();
  await page.loadURL('https://tabs.example/login');await delay(200);
  const popupCount=()=>js(`[...document.documentElement.children].filter(e=>e.tagName.startsWith('X-')).length`);
  await click('#switch');
  await js(`document.querySelector('input[type=password]').style.display='none';document.querySelector('#account input').focus()`);await delay(200);
  assert.equal(await popupCount(),0);
  const before=captures;
  await js(`document.querySelector('input[type=password]').style.display=''`);await delay(400);
  assert.equal(await popupCount(),1,'newly visible password offers accounts without refocusing username');
  await js(`document.body.classList.add('unrelated')`);await delay(200);
  for(const type of ['keyDown','keyUp'])await page.webContents.debugger.sendCommand('Input.dispatchKeyEvent',{type,key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
  await js(`document.body.classList.add('another-unrelated')`);await delay(200);
  assert.equal(await popupCount(),0,'mutations must not reopen a dismissed popup');
  await js(`document.querySelector('input[type=password]').style.display='none'`);await delay(200);
  await js(`document.querySelector('input[type=password]').style.display=''`);await delay(300);
  assert.equal(await popupCount(),1);
  await js(`document.querySelector('#pane').className='off'`);await delay(200);
  assert.equal(await popupCount(),0,'hidden pane revokes suggestions');
  assert.equal(captures,before,'visibility changes never capture secrets');
  console.log('PASS dynamic visibility, focused username, dismissal, hidden pane, metadata-only scan');
}
run().then(()=>finish(0),e=>{console.error(e.stack);finish(1)});
function finish(code){if(finished)return;finished=true;clearTimeout(watchdog);manager?.dispose();for(const w of BrowserWindow.getAllWindows())w.destroy();app.exit(code)}
