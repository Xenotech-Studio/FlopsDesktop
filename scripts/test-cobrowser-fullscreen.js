// Real Electron + production view layout; no user profile/network/account.
const { app, BrowserWindow, screen, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), Module = require('node:module');
const profile = app.commandLine.getSwitchValue('user-data-dir');
if (!profile.startsWith('/tmp/flops-probe-')) throw Error('isolated userData required');
app.setPath('userData', profile); app.setPath('sessionData', profile);
const file = path.resolve(__dirname, '../main/browserView.js');
const mod = new Module(file, module); mod.filename = file; mod.paths = Module._nodeModulePaths(path.dirname(file));
mod._compile(fs.readFileSync(file, 'utf8') + '\nmodule.exports.probe={windows,convs,applyBounds,htmlFullscreen,moveToCastHost,chromeView};', file);
const browser = mod.exports, p = browser.probe;
const ctx = { origin: 'user', conversationId: 'fullscreen-probe' };
const cmd = (name, args={}) => browser.execCommand(name, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for(let n=0;n<100;n++){if(await fn())return; await wait(30)} throw Error('condition timeout'); }
const original = {x:20,y:60,width:800,height:500};
const results=[];
let shell;
function restored(w) { assert.ok(shell.contentView.children.includes(w.view)); assert.deepEqual(w.view.getBounds(),original); assert.equal(w._radius,14); assert.equal(p.htmlFullscreen.hostFor(w),null); }
async function enter(w, mainFullscreen = false) {
  await Promise.race([w.view.webContents.executeJavaScript('document.body.requestFullscreen()',true),wait(5000).then(()=>{throw Error('HTML fullscreen request timed out: '+JSON.stringify({main:shell.isFullScreen(),focused:shell.isFocused(),host:p.htmlFullscreen.hostFor(w)?.id,mainId:shell.id,bounds:w.view.getBounds()}))})]);
  await until(()=>p.htmlFullscreen.hostFor(w)); await wait(300);
  const host=p.htmlFullscreen.hostFor(w), display=screen.getDisplayMatching(shell.getBounds()).bounds;
  assert.equal(shell.isFullScreen(),mainFullscreen); assert.equal(shell.isFullScreenable(),true);
  const expected=mainFullscreen?shell.getContentBounds():display;
  if(!mainFullscreen) assert.deepEqual(host.getBounds(),display);
  assert.deepEqual(w.view.getBounds(),{x:0,y:0,width:expected.width,height:expected.height});
  assert.ok(host.contentView.children.includes(w.view));
  assert.equal(shell.contentView.children.includes(w.view),mainFullscreen);
  assert.equal(await w.view.webContents.executeJavaScript('!!document.fullscreenElement'),true);
  assert.equal(w.view.webContents.getBackgroundThrottling(),false);
  assert.equal(w._radius,0);
  return host;
}
app.on('window-all-closed',()=>{});
setTimeout(()=>{console.error('probe timeout');app.exit(2)},90000).unref();
app.whenReady().then(async()=>{
  ipcMain.handle('app:getVersion',()=>app.getVersion());
  ipcMain.on('localSettings:hydrate',event=>{event.returnValue={};});
  shell=new BrowserWindow({width:900,height:650,show:true});
  await shell.loadURL('data:text/html,<body style="background:magenta">Flops shell</body>');
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});
  browser.registerIpcHandlers(ipcMain);
  await cmd('view.setBounds',{...original,radius:14});await cmd('view.setVisible',{visible:true,owner:'pane'});
  const a=await cmd('tab.new',{url:'about:blank'}),w=p.windows.get(a.id);await w._bootstrap;await wait(100);
  await w.view.webContents.loadURL('data:text/html,<body>Fullscreen fixture</body>');
  await w.view.webContents.executeJavaScript('document.body.style.cssText="background:green;color:white";document.body.innerHTML="Fullscreen test";window.persisted=123');
  const initialShell=shell.getBounds();
  if(process.argv.includes('--native-only')) {
    shell.focus();
    await Promise.race([new Promise(resolve=>{shell.once('enter-full-screen',resolve);shell.setFullScreen(true)}),wait(6000).then(()=>{throw Error('native transition timeout')})]);
    await wait(500);w.view.webContents.focus();
    await enter(w,true);await w.view.webContents.executeJavaScript('document.exitFullscreen()');
    await until(()=>!p.htmlFullscreen.hostFor(w));assert.equal(shell.isFullScreen(),true);
    const report={pass:true,case:'existing manual native fullscreen preserved',profile};
    fs.writeFileSync(path.join(profile,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));app.exit(0);return;
  }
  let host=await enter(w);results.push({case:'enter',mainFullscreen:shell.isFullScreen(),host:host.getBounds(),page:w.view.getBounds()});
  await cmd('chrome.toggle',{mode:'proxy'});assert.equal(p.chromeView.visible,false);
  results.push({case:'chrome overlays suppressed',pass:true});
  fs.writeFileSync(path.join(profile,'fullscreen-page.png'),(await w.view.webContents.capturePage()).toPNG());
  host.contentView.removeChildView(w.view);p.applyBounds();assert.ok(host.contentView.children.includes(w.view));
  assert.equal(await w.view.webContents.executeJavaScript('window.persisted'),123);results.push({case:'fullscreen attachment recovery',pass:true});
  w.view.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});w.view.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await until(()=>!p.htmlFullscreen.hostFor(w));await wait(150);restored(w);assert.deepEqual(shell.getBounds(),initialShell);assert.ok(host.isDestroyed());results.push({case:'Escape restores layout and shell',pass:true});
  await cmd('chrome.toggle',{mode:'proxy'});assert.equal(p.chromeView.visible,true);await cmd('chrome.toggle',{mode:'proxy'});
  host=await enter(w);shell.hide();await until(()=>!p.htmlFullscreen.hostFor(w));assert.ok(host.isDestroyed());
  shell.show();await wait(150);restored(w);results.push({case:'hiding shell removes fullscreen cover',pass:true});
  host=await enter(w);await w.view.webContents.executeJavaScript('document.exitFullscreen()');await until(()=>!p.htmlFullscreen.hostFor(w));restored(w);results.push({case:'page exits',pass:true});
  host=await enter(w);
  const b=await cmd('tab.new',{url:'about:blank'}),other=p.windows.get(b.id);await other._bootstrap;await wait(150);
  assert.ok(host.isDestroyed());restored(other);assert.equal(await w.view.webContents.executeJavaScript('!!document.fullscreenElement'),false);results.push({case:'switch/new tab exits',pass:true});
  await cmd('tab.activate',{id:w.id});host=await enter(w);
  await cmd('view.closeTransition',{phase:'prepare',token:'fullscreen-close',ids:[w.id],fallback:{id:other.id}});
  assert.ok(host.isDestroyed());restored(other);await cmd('tab.close',{id:w.id});results.push({case:'close transaction removes host before destruction',pass:true});
  await cmd('view.setVisible',{visible:false,owner:'pane'});
  other._frameStream={clients:new Map(),pending:[],waiters:[],lastPollAt:Date.now()};p.applyBounds();
  assert.ok(other._castHosted);
  await other.view.webContents.executeJavaScript('document.body.requestFullscreen()',true);await wait(300);p.applyBounds();
  assert.equal(await other.view.webContents.executeJavaScript('!!document.fullscreenElement'),true);
  assert.equal(p.htmlFullscreen.hostFor(other),null);assert.equal(shell.isFullScreen(),false);assert.ok(other._castHosted);
  assert.equal(other.view.webContents.getBackgroundThrottling(),false);results.push({case:'cast fullscreen stays off-screen with same viewport',bounds:other.view.getBounds()});
  await other.view.webContents.executeJavaScript('document.exitFullscreen()');other._frameStream=null;
  await cmd('view.setVisible',{visible:true,owner:'pane'});restored(other);
  shell.maximize();await wait(300);assert.ok(shell.isMaximized());
  console.log('checking maximized shell');
  await enter(other);await other.view.webContents.executeJavaScript('document.exitFullscreen()');
  await until(()=>!p.htmlFullscreen.hostFor(other));assert.ok(shell.isMaximized());shell.unmaximize();await wait(300);
  results.push({case:'manual maximize preserved across HTML fullscreen',pass:true});
  if(process.argv.includes('--live-bilibili')) {
    console.log('checking live Bilibili');
    try {
      await Promise.race([other.view.webContents.loadURL('https://www.bilibili.com/video/BV1GJ411x7h7/'),wait(15000).then(()=>{throw Error('Bilibili navigation timeout')})]);
      await until(async()=>other.view.webContents.executeJavaScript('!!document.querySelector("video")'));
      await other.view.webContents.executeJavaScript('document.querySelector("video").requestFullscreen()',true);
      await until(()=>p.htmlFullscreen.hostFor(other));await wait(300);
      assert.equal(shell.isFullScreen(),false);
      assert.equal(await other.view.webContents.executeJavaScript('document.fullscreenElement.tagName'),'VIDEO');
      fs.writeFileSync(path.join(profile,'bilibili-fullscreen.png'),(await other.view.webContents.capturePage()).toPNG());
      await other.view.webContents.executeJavaScript('document.exitFullscreen()');await until(()=>!p.htmlFullscreen.hostFor(other));restored(other);
      results.push({case:'real Bilibili video fullscreen',pass:true});
    }catch(error){other.view.webContents.stop();results.push({case:'real Bilibili',verified:false,error:error.message});}
  }
  fs.writeFileSync(path.join(profile,'report.json'),JSON.stringify({pass:true,results},null,2));console.log(JSON.stringify({pass:true,profile,results}));
  app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
