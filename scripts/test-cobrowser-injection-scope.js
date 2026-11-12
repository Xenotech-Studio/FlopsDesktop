// Actual browser/preload, local HTTP fixtures, no personal profile or dev server.
const { app, BrowserWindow, webContents, Menu, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const settings = require('../main/settings');
const user = { origin: 'user', conversationId: 'injection-scope' };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i=0;i<150;i++) { if (await fn()) return; await wait(50); } throw Error('timeout'); }
const inspect = `(() => ({
  globals: Object.getOwnPropertyNames(window).filter(k => /flops|cobrowser/i.test(k)).sort(),
  refs: document.querySelectorAll('[data-flops-ref]').length,
  shield: !!document.getElementById('__flops_agent_shield__'),
  functions: [alert, confirm, prompt, HTMLMediaElement.prototype.play, HTMLMediaElement.prototype.pause, HTMLMediaElement.prototype.load].map(f => Function.prototype.toString.call(f))
}))()`;
const apiGlobals = ['__flopsReferenceBridge', 'flops'];
let shell, control, server;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 90000).unref();
app.whenReady().then(async () => {
  server = http.createServer((_req,res) => {
    res.setHeader('Content-Type','text/html');
    res.end(`<!doctype html><meta name="color-scheme" content="light"><style>body{background:#000;margin:40px;color:white}button{background:#fff;color:#000;border:0;padding:10px}</style>
      <script>window.startState=${inspect};</script>
      <button id="click" onclick="document.querySelector('#result').textContent='clicked'">Click</button>
      <button id="confirm" onclick="document.querySelector('#result').textContent=confirm('continue?')?'accepted':'dismissed'">Confirm</button>
      <input id="text" aria-label="Text"><p id="result">ready</p><iframe src="about:blank"></iframe>`);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base = `http://127.0.0.1:${server.address().port}`;
  shell = new BrowserWindow({show:false,x:-12000,width:1000,height:750,webPreferences:{backgroundThrottling:false}}); await shell.loadURL('about:blank'); shell.showInactive(); shell.setPosition(-12000,0);
  control = new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true}});
  await control.loadURL(base+'/control');
  const native = (await control.webContents.executeJavaScript(inspect)).functions;
  control.destroy();
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});
  await cmd('view.setBounds',{x:0,y:0,width:900,height:650}); await cmd('view.setVisible',{visible:true});
  const nav = await cmd('navigate',{new_tab:true,url:base+'/normal'});
  const page = webContents.getAllWebContents().find(w=>w.getURL()===base+'/normal');
  const installed = (await page.executeJavaScript(inspect)).functions;
  assert.deepEqual(installed.slice(0,2), native.slice(0,2));
  assert.deepEqual(installed.slice(3), native.slice(3));
  const clean = async label => {
    const result = await page.executeJavaScript(inspect);
    assert.deepEqual(result,{globals:apiGlobals,refs:0,shield:false,functions:installed},label);
    assert.deepEqual(await page.executeJavaScript('Object.keys(window.flops).sort()'), ['insertReference', 'showDocument', 'version']);
    console.log('PASS',label);
  };
  await clean('ordinary manual page: minimal API only, zero DOM markers, native alert/confirm and synchronous prompt');
  const atStart = await page.executeJavaScript('startState');
  assert.deepEqual(atStart.globals,apiGlobals); assert.deepEqual(atStart.functions,installed);
  // A probe window may be occluded by the real desktop; allow its compositor to paint.
  page.setBackgroundThrottling(false);
  const capture = await Promise.race([
    page.debugger.sendCommand('Page.captureScreenshot', {format:'png',fromSurface:false}).catch(()=>null),
    wait(2500).then(()=>null),
  ]);
  if (capture?.data) {
    const shot = nativeImage.createFromBuffer(Buffer.from(capture.data, 'base64'));
    fs.writeFileSync(path.join(profile,'manual.png'),shot.toPNG());
    const pixel = shot.crop({x:10,y:10,width:1,height:1}).toBitmap();
    assert.deepEqual([...pixel.subarray(0,3)],[0,0,0], 'manual page pixels preserved');
    console.log('PASS manual pixel sample');
  } else console.log('UNAVAILABLE manual pixel capture: compositor did not provide a surface');
  assert.equal(await page.mainFrame.frames[0].executeJavaScript("typeof window.flops"),'undefined');
  const read = await cmd('read',{},agent); assert.ok(read.ok && read.elements.length);
  const query = async selector => {
    const r=await cmd('query',{selector},agent); assert.equal(r.ok,true); return r.elements[0].ref;
  };
  const ref=await query('#click');
  assert.equal((await cmd('click',{ref},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#result').textContent"),'clicked');
  const text=await query('#text');
  assert.equal((await cmd('type',{ref:text,text:'isolated input'},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#text').value"),'isolated input');
  const dialog=await query('#confirm');
  assert.equal((await cmd('click',{ref:dialog,on_dialog:'accept'},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#result').textContent"),'accepted');
  await wait(1000);
  await clean('agent read/query/click/type/dialog preserves minimal main world');
  await cmd('view.setVisible',{visible:false});
  await cmd('frame.start',{viewer_id:'scope-probe'});
  const frame=await cmd('frame.next',{viewer_id:'scope-probe',timeout_ms:2000});
  assert.ok(frame.base64, 'remote capture must deliver real page pixels');
  const castImage=nativeImage.createFromBuffer(Buffer.from(frame.base64,'base64'));
  fs.writeFileSync(path.join(profile,'page-cast.png'),castImage.toPNG());
  const castPixel=castImage.crop({x:10,y:10,width:1,height:1}).toBitmap();
  assert.ok([...castPixel.subarray(0,3)].every(value=>value<=3), 'page background pixels preserved through cast');
  const point=await page.executeJavaScript("(()=>{const r=document.querySelector('#click').getBoundingClientRect();return{x:r.x+5,y:r.y+5,width:innerWidth}})()");
  const scale=castImage.getSize().width/point.width;
  const buttonPixel=castImage.crop({x:Math.round(point.x*scale),y:Math.round(point.y*scale),width:1,height:1}).toBitmap();
  assert.ok([...buttonPixel.subarray(0,3)].every(value=>value>=250), 'button painted at its DOM bounds');
  console.log('PASS real page pixel sample via isolated cast host');
  assert.deepEqual((await page.executeJavaScript(inspect)).functions, installed);
  await page.executeJavaScript("setTimeout(()=>document.querySelector('#result').textContent=confirm('remote?')?'remote accepted':'remote dismissed',0); void 0");
  await until(async()=>!!(await cmd('get_state')).pendingDialog);
  await cmd('dialog.handle',{accept:true});
  await until(()=>page.executeJavaScript("document.querySelector('#result').textContent==='remote accepted'"));
  await cmd('frame.stop',{viewer_id:'scope-probe'});
  await until(()=>page.executeJavaScript("!window.__flopsDialogInstalled"));
  await cmd('view.setVisible',{visible:true});
  await clean('remote dialog and cast stop preserve lifetime dialog adapter');
  // Discovery requires no site opt-in and must not create an execution grant.
  let menu;
  const build = Menu.buildFromTemplate;
  Menu.buildFromTemplate = template => { menu=template; return {popup(){}}; };
  try {
    page.emit('context-menu',{}, {editFlags:{}});
    assert.equal(menu.some(item=>item.label==='为当前站点启用网页 API'), false);
  } finally { Menu.buildFromTemplate=build; }
  await until(()=>page.executeJavaScript("typeof window.flops?.insertReference==='function'"));
  assert.equal(await page.executeJavaScript('window.flops.version'),1);
  await cmd('navigate',{url:base+'/opt-in-reload'});
  assert.equal(await page.executeJavaScript('typeof window.flops.showDocument'),'function');
  assert.deepEqual(settings.readWindowCloseSetting().cobrowserWebApiGrants || [], []);
  console.log('PASS public API discovery and same-origin reload without granting execution');
  settings.writeWindowCloseSetting({cobrowserWebApiGrants:[{origin:base,scopes:['showDocument'],at:Date.now()}]});
  const granted=await cmd('navigate',{new_tab:true,url:base+'/granted'});
  const grantedPage=webContents.getAllWebContents().find(w=>w.getURL()===base+'/granted');
  assert.ok((await grantedPage.executeJavaScript('startState.globals')).includes('flops'));
  assert.equal(await grantedPage.mainFrame.frames[0].executeJavaScript('typeof window.flops'),'undefined');
  console.log('PASS authorized origin document-start API, iframe excluded');
  if (process.argv.includes('--chatgpt')) {
    settings.writeWindowCloseSetting({cobrowserWebApiGrants:[]});
    if (process.env.HTTPS_PROXY) {
      const endpoint=new URL(process.env.HTTPS_PROXY);
      await require('../main/cobrowserProxy').saveConfig({mode:'proxy',server:{host:endpoint.hostname,port:Number(endpoint.port),protocol:'http'}});
    }
    const live=await cmd('navigate',{new_tab:true,url:'https://chatgpt.com/',timeout_ms:20000});
    const livePage=webContents.getAllWebContents().find(w=>w.getURL().startsWith('https://chatgpt.com/'));
    assert.ok(livePage,JSON.stringify(live));
    const result=await livePage.executeJavaScript(inspect);
    assert.deepEqual(result.globals,apiGlobals); assert.equal(result.refs,0); assert.equal(result.shield,false);
    assert.deepEqual(result.functions,installed);
    const image = await Promise.race([livePage.capturePage().catch(()=>null),wait(2000).then(()=>null)]);
    if (image) fs.writeFileSync(path.join(profile,'chatgpt.png'),image.toPNG());
    console.log('CHATGPT',JSON.stringify({url:livePage.getURL(),title:livePage.getTitle(),...result}));
  }
  console.log(JSON.stringify({pass:true,profile,manualTab:nav.id,grantedTab:granted.id}));
  browser.destroyAll(); shell.destroy(); server.close(); app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
