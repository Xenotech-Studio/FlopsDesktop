// Run directly with Electron and an isolated --user-data-dir. No product runtime,
// account, database, server or global shortcuts. Uses the REAL module + preload.
const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const path=require('node:path');
const root=process.env.FLOPS_SCROLL_SMOKE_APP_ROOT || path.resolve(__dirname,'..');
const profile=process.argv.find(x=>x.startsWith('--user-data-dir='))?.slice(16);
if(!profile)throw Error('isolated --user-data-dir required');
app.setPath('userData',profile);
let win;
app.whenReady().then(async()=>{
  // Isolated in-memory settings only; the real preload hydrates synchronously.
  ipcMain.on('localSettings:hydrate',event=>{event.returnValue={};});
  const {registerNativeScroll}=require(path.join(root,'main/nativeScroll.js'));
  const service=registerNativeScroll({app,ipcMain,getMainWindow:()=>win});
  assert.equal(service.available,true,'real .node must load/start');
  win=new BrowserWindow({width:900,height:600,webPreferences:{preload:path.join(root,'bridge/preload.js'),contextIsolation:true,nodeIntegration:false}});
  service.attach(win);
  await win.loadFile(path.join(__dirname,'smoke-native-scroll.html'));
  assert.equal(await win.webContents.executeJavaScript('window.flopsNativeScroll.available'),true);
  await win.webContents.executeJavaScript('window.received=[];window.off=window.flopsNativeScroll.onEvent(e=>window.received.push(e));true');
  win.webContents.send('native-scroll:event',{kind:'wheel',phase:4,momentumPhase:0,deltaX:4,deltaY:8});
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(await win.webContents.executeJavaScript('window.received.length'),1);
  await win.webContents.executeJavaScript('window.off()');
  win.webContents.send('native-scroll:event',{kind:'wheel',phase:0,momentumPhase:4});
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal(await win.webContents.executeJavaScript('window.received.length'),1);
  const emit = async sample => {
    win.webContents.send('native-scroll:event',{kind:'wheel',phase:0,momentumPhase:0,deltaX:0,deltaY:0,wheelDeltaY:0,clientX:300,clientY:300,...sample});
    await new Promise(resolve=>setTimeout(resolve,50));
  };
  await win.webContents.executeJavaScript('window.canvasSmoke.reset()');
  await emit({phase:4,deltaX:10,deltaY:20});
  await emit({momentumPhase:4,deltaX:2,deltaY:100});
  assert.deepEqual(await win.webContents.executeJavaScript('window.canvasSmoke.read()'),{x:12,y:120,zoom:1});
  assert.equal(await win.webContents.executeJavaScript('!document.getElementById("canvas").dispatchEvent(new WheelEvent("wheel",{bubbles:true,cancelable:true,clientX:300,clientY:300,deltaY:100}))'),true);
  assert.deepEqual(await win.webContents.executeJavaScript('window.canvasSmoke.read()'),{x:12,y:120,zoom:1});
  await emit({wheelDeltaY:-100});
  assert.ok((await win.webContents.executeJavaScript('window.canvasSmoke.read()')).zoom>1);
  const before=await win.webContents.executeJavaScript('window.canvasSmoke.read()');
  await emit({phase:4,clientX:450,clientY:50,deltaX:999});
  assert.deepEqual(await win.webContents.executeJavaScript('window.canvasSmoke.read()'),before);
  await emit({kind:'magnify',magnification:0.1});
  assert.ok((await win.webContents.executeJavaScript('window.canvasSmoke.read()')).zoom>before.zoom);
  console.log('PASS real addon start/attach + actual contextBridge capability/subscription/unsubscribe; IPC test payloads synthetic. Root:',root);
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
app.on('window-all-closed',()=>app.quit());
