// Isolated full desktop shell against a dedicated webpack dev server. Backend
// lifecycle is stubbed: never connect to/start/stop a user's Python runtime.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const openAddon=process.dlopen;
process.dlopen=function(module, filename, ...args) {
  console.log('[smoke dlopen]', filename);
  return openAddon.call(this,module,filename,...args);
};
const profile=process.argv.find(x=>x.startsWith('--user-data-dir='))?.slice(16);
const devUrl=process.env.FLOPS_SCROLL_SMOKE_DEV_URL;
if(!profile || !devUrl || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(devUrl)) throw Error('isolated profile and loopback dev URL required');
app.setPath('userData',profile);
process.env.FLOPS_RUNTIME_URL='http://127.0.0.1:1';
const runtime=require('../main/runtime');
runtime.ensureServiceProcess=async()=>({ok:true,mode:'smoke-stub'});
runtime.startRuntimeStatusMonitor=()=>{};
runtime.requestRuntimeStatusOnly=async()=>({ok:false,connected:false});
require('../main/launchAgent').refreshServiceLaunchAgentPathIfEnabledBestEffort=()=>{};
const load=BrowserWindow.prototype.loadURL;
BrowserWindow.prototype.loadURL=function(url,...args){return load.call(this,url==='http://localhost:4000'?devUrl:url,...args);};
const timer=setTimeout(()=>{console.error('Desktop shell smoke timeout');app.exit(1);},45000);
app.on('browser-window-created',(_event,win)=>{
  win.webContents.on('did-finish-load',async()=>{
    if(!win.webContents.getURL().startsWith(devUrl))return;
    try {
      await new Promise(resolve=>setTimeout(resolve,500));
      assert.equal(await win.webContents.executeJavaScript('window.flopsNativeScroll.available'),true);
      assert.ok(await win.webContents.executeJavaScript('document.body.innerText.length>0'));
      console.log('PASS actual main.js + webpack development renderer + native capability; backend lifecycle stubbed, no logged-in project/physical gesture claim.');
      clearTimeout(timer);app.exit(0);
    } catch(error){console.error(error);app.exit(1);}
  });
});
require('../main.js');
