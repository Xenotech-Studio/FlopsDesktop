'use strict';
// Actual manager/UI/preloads with fake OS crypto: never calls the real Keychain.
const electron = require('electron');
const { app, BrowserWindow, session, webContents, nativeTheme } = electron;
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), Module = require('node:module');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
const key = crypto.randomBytes(32);
let available = false, decryptAllowed = false, calls = 0, decrypts = 0, failSave = false, failGet = false;
const fake = {
  isEncryptionAvailable() { calls++; return available; },
  encryptString(value) { const nonce = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const body = Buffer.concat([c.update(value), c.final()]); return Buffer.concat([nonce, c.getAuthTag(), body]); },
  decryptString(value) { decrypts++; if (!decryptAllowed) throw Error('synthetic denial');
    const c = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0,12)); c.setAuthTag(value.subarray(12,28));
    return Buffer.concat([c.update(value.subarray(28)), c.final()]).toString(); },
};
const { PasswordVault } = require('../main/passwords/PasswordVault');
class ProbeVault extends PasswordVault {
  save(c) { if (failSave) { failSave = false; this.lock(); this.setAuthorization(false); throw Error('secure_storage_unavailable'); } return super.save(c); }
  get(id) { if (failGet) { failGet = false; this.lock(); this.setAuthorization(false); throw Error('secure_storage_unavailable'); } return super.get(id); }
}
const file = path.resolve(__dirname, '../main/passwords/passwordManager.js');
const probe = new Module(file, module); probe.filename = file; probe.paths = Module._nodeModulePaths(path.dirname(file));
probe.require = id => id === 'electron' ? { ...electron, safeStorage: fake } : id === './PasswordVault' ? { PasswordVault: ProbeVault } : Module.prototype.require.call(probe, id);
probe._compile(fs.readFileSync(file,'utf8'), file);
const wait = ms => new Promise(r => setTimeout(r,ms));
async function until(fn) { for(let i=0;i<150;i++){if(await fn())return; await wait(30);} throw Error('timeout'); }
let manager, ui, host, page;
const js = code => ui.executeJavaScript(code);
const click = id => js(`document.getElementById(${JSON.stringify(id)}).click()`);
const action = (name,id) => js(`passwords.action(${JSON.stringify(name)},${JSON.stringify(id || '')})`);
const visible = id => js(`!document.getElementById(${JSON.stringify(id)}).hidden`);
app.on('window-all-closed',()=>{});
setTimeout(()=>app.exit(2),60000).unref();
app.whenReady().then(async()=>{
  const partition = session.fromPartition('password-authorization-probe');
  partition.protocol.handle('https',()=>new Response('<!doctype html><form><input autocomplete="username"><input type="password"><button>Login</button></form>', {headers:{'Content-Type':'text/html'}}));
  host = new BrowserWindow({show:false});
  manager = probe.exports.createPasswordManager({getParent:()=>host,partition});
  page = new BrowserWindow({show:false,webPreferences:{session:partition,sandbox:true,contextIsolation:true}});
  manager.bind(page.webContents); await page.loadURL('https://probe.example/login');
  await page.webContents.executeJavaScript('document.querySelector("input").focus()'); await wait(200);
  assert.equal(calls,0,'field focus must not touch Keychain before consent');
  async function open() { manager.open(page.webContents); await until(()=>{ui=webContents.getAllWebContents().find(w=>w.getURL().endsWith('/cobrowser-passwords.html'));return ui&&!ui.isLoading();}); await wait(150); }
  await open(); assert.equal(calls,0); assert.equal(await visible('storage-access'),true);
  for(const theme of ['light','dark']){nativeTheme.themeSource=theme;await wait(150);fs.writeFileSync(path.join(profile,theme+'-notice.png'),(await ui.capturePage()).toPNG());}
  await click('access-continue'); await until(()=>visible('access-retry'));
  assert.ok(calls>0); assert.equal(fs.existsSync(path.join(profile,'cobrowser-password-vault.json')),false);
  await click('access-retry'); await until(()=>visible('access-help'));
  assert.ok((await js('document.getElementById("access-help").textContent')).includes('不能保证'));
  for(const theme of ['light','dark']){nativeTheme.themeSource=theme;await wait(150);fs.writeFileSync(path.join(profile,theme+'-retry-help.png'),(await ui.capturePage()).toPNG());}
  available=true; await click('access-retry'); await wait(150);
  assert.equal(await visible('storage-access'),true); assert.ok(decrypts>0);
  assert.equal(fs.existsSync(path.join(profile,'cobrowser-password-vault.json')),false,'decrypt denied => no vault file');
  decryptAllowed=true;await click('access-retry');await until(async()=>!(await visible('storage-access')));
  await page.webContents.executeJavaScript('document.querySelector("input").value="probe-account";document.querySelector("input[type=password]").value="probe-secret-only"');
  await click('capture');await until(()=>visible('candidate'));
  failSave=true;await click('save');await until(()=>visible('storage-access'));
  await click('access-retry');await until(async()=>(await action('state')).entries?.length===1);
  const state=await action('state'),id=state.entries[0].entryId;
  assert.equal(state.candidate,null,'retry resumed original save');
  await page.webContents.executeJavaScript('document.querySelector("input[type=password]").value=""');
  failGet=true;
  await js('document.querySelector(".entry button").click()');await until(()=>visible('storage-access'));
  await click('access-retry');await until(()=>page.webContents.executeJavaScript('document.querySelector("input[type=password]").value==="probe-secret-only"'));
  const vaultFile=path.join(profile,'cobrowser-password-vault.json'),before=fs.readFileSync(vaultFile);
  for(const secret of ['probe-account','probe-secret-only','https://probe.example']) assert.equal(before.includes(Buffer.from(secret)),false);
  manager.dispose(); await wait(100);
  manager=probe.exports.createPasswordManager({getParent:()=>host,partition});manager.bind(page.webContents);
  await open(); assert.equal(await visible('storage-access'),false,'verified restart does not repeat notice');
  assert.equal((await action('state')).entries.length,1,'existing encrypted vault read');
  manager.dispose(); await wait(100);
  fs.unlinkSync(path.join(profile,'cobrowser-password-access'));
  manager=probe.exports.createPasswordManager({getParent:()=>host,partition});manager.bind(page.webContents);
  await page.loadURL('https://probe.example/login'); await wait(150);
  const beforeAuto=calls;
  await page.webContents.executeJavaScript(`document.querySelector('form').onsubmit=e=>e.preventDefault();document.querySelector('input').value='auto-account';document.querySelector('input[type=password]').value='auto-secret-only';document.querySelector('form').requestSubmit();document.querySelector('form').remove();document.body.insertAdjacentHTML('beforeend','<button>Log out</button>')`);
  await until(()=>{ui=webContents.getAllWebContents().find(w=>w.getURL().endsWith('/cobrowser-passwords.html'));return ui&&!ui.isLoading();});
  await until(()=>visible('storage-access'));assert.equal(calls,beforeAuto,'automatic save candidate must show notice before OS access');
  await click('access-continue');await until(()=>visible('candidate'));
  assert.equal((await action('state')).candidate.username,'auto-account');
  const dismissed=ui;await action('dismiss');await until(()=>dismissed.isDestroyed());
  await open();
  await page.loadURL('data:text/html,<form><input type="password"></form>');
    assert.equal((await action('capture')).error,'https_page_required');
    console.log(JSON.stringify({pass:true,profile,calls,decrypts,checks:['pre-consent zero OS calls','light/dark notice+retry guidance','boolean true/decrypt denied no file','save and fill resume','no plaintext','restart notice suppressed','automatic save notice preserves candidate','existing vault readable','HTTPS guard']}));
    manager.dispose();page.destroy();host.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
