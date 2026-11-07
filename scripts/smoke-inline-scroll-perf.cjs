// Hidden, explicitly invoked integration test. Never opens a visible window.
const {app,BrowserWindow,ipcMain}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=path.resolve(__dirname,'..');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'flops-inline-scroll-'));
app.setPath('userData',profile);
let win;
app.whenReady().then(async()=>{
  ipcMain.on('localSettings:hydrate',event=>{event.returnValue={};});
  const service=require('../main/nativeScroll').registerNativeScroll({app,ipcMain,getMainWindow:()=>win});
  assert.equal(service.available,true);
  win=new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false,preload:path.join(root,'bridge/preload.js'),contextIsolation:true,nodeIntegration:false}});
  service.attach(win);
  await win.loadFile(path.join(__dirname,'smoke-native-scroll.html'));
  await win.webContents.executeJavaScript('window.__FT_SCROLL_PERF=true;window.__FT_PAN_SCALE=1;window.canvasSmoke.reset();true');
  await new Promise(r=>setTimeout(r,100));
  // Synthetic IPC verifies plumbing only, not physical device latency.
  win.webContents.send('native-scroll:event',{kind:'wheel',phase:4,momentumPhase:0,deltaX:10,deltaY:20,clientX:300,clientY:300,perfSentAt:performance.timeOrigin+performance.now()});
  await new Promise(r=>setTimeout(r,100));
  assert.deepEqual(await win.webContents.executeJavaScript('window.canvasSmoke.read()'),{x:10,y:20,zoom:1});
  await win.webContents.executeJavaScript('window.__FT_PAN_SCALE=1.5;true');
  win.webContents.send('native-scroll:event',{kind:'wheel',phase:0,momentumPhase:4,deltaX:10,deltaY:20,clientX:300,clientY:300,perfSentAt:performance.timeOrigin+performance.now()});
  await new Promise(r=>setTimeout(r,100));
  assert.deepEqual(await win.webContents.executeJavaScript('window.canvasSmoke.read()'),{x:25,y:50,zoom:1});
  await win.webContents.executeJavaScript('window.__FT_SCROLL_PERF=false;true');
  for(let i=0;i<50;i++){
    if(await win.webContents.executeJavaScript('!!window.__FT_SCROLL_PERF_RESULT'))break;
    await new Promise(r=>setTimeout(r,20));
  }
  const result=await win.webContents.executeJavaScript('window.__FT_SCROLL_PERF_RESULT');
  assert.equal(result.path,path.join(profile,'diagnostics/scroll-perf/latest.json'));
  const report=JSON.parse(fs.readFileSync(result.path));assert.equal(report.events.length,2);
  assert.equal(report.panScale,1.5);assert.equal(report.summary.native.n,0);
  assert.equal(report.summary.dom.n,2);
  assert.equal(win.isVisible(),false);
  console.log('PASS hidden native/preload/core switches, live scale, fixed-path export; synthetic event, not device latency.',result.path);
  app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
app.on('window-all-closed',()=>app.quit());
