// Isolated development renderer, actual FlowChart with synthetic tasks. No API,
// database, account or running user's application is used or terminated.
if (!process.argv.includes('--open-window') && !process.argv.includes('--pinch-benchmark') && !process.argv.includes('--load-benchmark')) {
  console.log('不会打开测量窗口。请在正常 dev app Console 使用 window.__FT_SCROLL_PERF；仅手动实验需显式传 --open-window。');
  process.exit(0);
}
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const webpack=require('webpack'),DevServer=require('webpack-dev-server');
const HtmlWebpackPlugin=require('html-webpack-plugin');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'flops-scroll-perf-'));
app.setPath('userData',path.join(directory,'profile'));
process.env.FLOPS_SCROLL_PERF='1';
let win,server,deliver,windowNumber,syntheticRunning=false;
const now=()=>performance.timeOrigin+performance.now();
app.whenReady().then(async()=>{
  const base=require('../../config/webpack.config.js');
  const compiler=webpack({...base,mode:'development',devtool:false,module:{rules:[...base.module.rules,{test:/EditableNode\.jsx$/,enforce:'pre',use:path.join(__dirname,'node-counter.cjs')}]},entry:path.join(__dirname,'entry.jsx'),output:{path:path.join(directory,'dist'),filename:'bundle.js'},plugins:[new HtmlWebpackPlugin({title:'FlowTask 滚动性能 · 隔离开发窗口'}),new webpack.NormalModuleReplacementPlugin(/^\.\/canvasWheel\.js$/,r=>{if(r.context.endsWith('/FlowChart'))r.request=path.join(__dirname,'wheel.js');})]});
  server=new DevServer({host:'127.0.0.1',port:0,hot:false,client:false},compiler);
  await server.start();
  const port=server.server.address().port;
  const {registerNativeScroll}=require('../../main/nativeScroll');
  const service=registerNativeScroll({app,ipcMain,getMainWindow:()=>win,load:p=>{
    const addon=require(p);return{start:cb=>{deliver=cb;return addon.start(e=>{if(!syntheticRunning)cb(e);});},stop:()=>addon.stop(),setWindow:handle=>{windowNumber=addon.setWindow(handle);return windowNumber;}};
  }});
  const loadBenchmark=process.argv.includes('--load-benchmark');
  const benchmark=process.argv.includes('--pinch-benchmark') || loadBenchmark;
  win=new BrowserWindow({show:!benchmark,width:1400,height:950,webPreferences:{offscreen:benchmark,preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  if(benchmark)win.webContents.setFrameRate(120);
  const send=win.webContents.send.bind(win.webContents);
  win.webContents.send=(channel,sample)=>send(channel,channel==='native-scroll:event'?{...sample,sentAt:now()}:sample);
  service.attach(win);
  ipcMain.handle('perf:clock',()=>now());
  ipcMain.handle('perf:run',async(_event,kind='pan')=>{
    syntheticRunning=true;
    const sources=[];
    const start=performance.now();
    for(let i=0;i<200;i++){
      await new Promise(resolve=>setTimeout(resolve,Math.max(0,start+i*10-performance.now())));
      const sample={windowNumber,kind:kind==='magnify'?'magnify':'wheel',phase:benchmark?(i===0?1:i===199?8:4):(i<150?4:0),momentumPhase:benchmark?0:(i<150?0:4),deltaX:2,deltaY:1,magnification:0.001,clientX:700,clientY:450,wheelDeltaY:0,synthetic:true,eventId:i};
      // Hidden benchmark bypasses only native observation/window visibility.
      // Main -> preload -> real FlowChart stays intact; no sensor/TSFN claim.
      sources.push(now());
      if(kind==='dom')win.webContents.sendInputEvent({type:'mouseWheel',x:700,y:450,deltaX:2,deltaY:1,canScroll:true});
      else if(benchmark)win.webContents.send('native-scroll:event',sample);else deliver(sample);
    }
    const stoppedAt=now();
    await new Promise(resolve=>setTimeout(resolve,100));
    syntheticRunning=false;
    return {stoppedAt,sources};
  });
  ipcMain.handle('perf:save',(_event,result)=>{
    const file=path.join(directory,`${String(result.label).replace(/[^a-z0-9-]/gi,'_')}-${Date.now()}.json`);
    fs.writeFileSync(file,JSON.stringify(result,null,2));
    const {records,frames,commits,applies,...summary}=result;console.log('MEASUREMENT',JSON.stringify(summary));console.log('RESULT',file);return file;
  });
  await win.loadURL(`http://127.0.0.1:${port}/${loadBenchmark?'?load=1':benchmark?'?benchmark=1':process.argv.includes('--batch')?'?batch=1':''}`);
  console.log('READY',directory);
  if(benchmark){
    await new Promise(resolve=>setTimeout(resolve,8000));
    console.log('NODES',await win.webContents.executeJavaScript('document.querySelectorAll(".react-flow__node").length'));
    if(loadBenchmark){
      for(let repeat=0;repeat<2;repeat++)for(const mode of ['ipc-idle','dom-idle','ipc-busy','dom-busy']){
        const result=await win.webContents.executeJavaScript(`window.perfHarness.loadTrial(${JSON.stringify(mode)})`);
        const assert=require('node:assert/strict');
        assert.deepEqual(result.viewport,{x:400,y:200,zoom:0.6});
        assert.equal(result.loadComparison.sourceLatency.n,200);
        assert.equal(result.uncommitted,0);
        if(mode.startsWith('dom'))assert.equal(result.loadComparison.trusted,true);
      }
      app.quit();return;
    }
    for(const kind of ['pan','magnify','magnify-batch','pan','magnify','magnify-batch']){
      const result=await win.webContents.executeJavaScript(`window.perfHarness.trial(${JSON.stringify(kind)})`);
      if(process.argv.includes('--assert-optimized')){
        const assert=require('node:assert/strict');
        assert.equal(result.events,200);assert.equal(result.uncommitted,0);assert.equal(result.nodeRenders,0);
        const expected=kind==='pan'?0.6:0.6*Math.pow(1.001,200*0.9*Math.LN2*2);
        assert.ok(Math.abs(result.viewport.zoom-expected)<1e-10,'all magnify deltas conserved');
        if(kind==='magnify')assert.ok(result.stopToDOM<16,`tail ${result.stopToDOM}ms >=16ms`);
      }
    }
    app.quit();return;
  }
  if(process.argv.includes('--auto')){
    await new Promise(resolve=>setTimeout(resolve,8000));
    console.log('NODES',await win.webContents.executeJavaScript('document.querySelectorAll(".react-flow__node").length'));
    win.webContents.debugger.attach('1.3');
    const trace=[];
    win.webContents.debugger.on('message',(_event,method,params)=>{if(method==='Tracing.dataCollected')trace.push(...params.value);});
    await win.webContents.debugger.sendCommand('Tracing.start',{categories:'devtools.timeline,blink.user_timing',transferMode:'ReportEvents'});
    await win.webContents.executeJavaScript('document.querySelector("button").click();true');
    setTimeout(async()=>{
      const done=new Promise(resolve=>{const listener=(_e,method)=>{if(method==='Tracing.tracingComplete'){win.webContents.debugger.removeListener('message',listener);resolve();}};win.webContents.debugger.on('message',listener);});
      await win.webContents.debugger.sendCommand('Tracing.end');await done;
      const file=path.join(directory,'trace.json');fs.writeFileSync(file,JSON.stringify({traceEvents:trace}));console.log('TRACE',file);app.quit();
    },5000);
  }
}).catch(e=>{console.error(e);app.exit(1);});
app.on('window-all-closed',()=>app.quit());
app.on('will-quit',()=>{server?.stop();});
