const {app,BrowserWindow,session}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const out=process.argv[2], mode=process.argv[3];
app.setPath('userData',path.join(out,'profile-'+mode));
if(mode==='software') app.disableHardwareAcceleration();
else for(const flag of ['ignore-gpu-blocklist','enable-gpu-rasterization','enable-oop-rasterization']) app.commandLine.appendSwitch(flag);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 const server=require('node:http').createServer((req,res)=>{
   const file=req.url==='/bundle.js'?'bundle.js':'index.html';
   res.setHeader('Content-Type',file.endsWith('.js')?'application/javascript':'text/html');
   res.end(fs.readFileSync(path.join(out,file)));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const origin=`http://127.0.0.1:${server.address().port}`;
 session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(d,cb)=>cb({cancel:!d.url.startsWith(origin+'/')}));
 // Event Timing 在隐藏窗口不产生呈现样本，采样窗口必须可见。
 const win=new BrowserWindow({width:1707,height:1019,show:true,webPreferences:{backgroundThrottling:false}});
 const wc=win.webContents, js=s=>wc.executeJavaScript(s);
 wc.debugger.attach('1.3');
 const type=async(count=1)=>{
   for(let i=0;i<count;i++) {
     await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',text:'a',windowsVirtualKeyCode:65});
     await wc.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65});
     await wait(35);
   }
 };
 await win.loadURL(origin); await wait(700);
 const snapshot={gpuFeatureStatus:app.getGPUFeatureStatus(),gpuBasicInfo:await app.getGPUInfo('basic'),gpuCompleteInfo:await app.getGPUInfo('complete')};
 const software=await js(`usesSoftwareCompositing(${JSON.stringify(snapshot)})`);
 await js(`window.raw=[];window.po=new PerformanceObserver(l=>raw.push(...l.getEntries().map(e=>({name:e.name,duration:e.duration,start:e.processingStart,end:e.processingEnd,target:e.target?.outerHTML}))));po.observe({type:'event',durationThreshold:16});`);
 assert.equal(software,mode==='software');
 // 重现 v1 捕获微任务低估事件处理；真实浏览器输入，不用 dispatchEvent。
 await js(`window.oldDurations=[];window.addEventListener('keydown',()=>{const t=performance.now();queueMicrotask(()=>oldDurations.push(performance.now()-t))},{capture:true});window.busy=e=>{const t=performance.now();while(performance.now()-t<30){}};document.querySelector('[contenteditable]').addEventListener('keydown',busy);diag.setComposerPerfDebugEnabled(true);document.querySelector('[contenteditable]').focus()`);
 win.show();win.focus();wc.focus();
 await type(5);
 await wait(1000);
 const timing=await js(`({old:oldDurations,raw,visibility:document.visibilityState,report:diag.getComposerPerfReport().keyLatency,keys:diag.getComposerPerfReport().keydownTotalCount,supported:PerformanceObserver.supportedEntryTypes})`);
 if(timing.report.jsPortion.count) assert.ok(timing.report.jsPortion.max>=25,JSON.stringify(timing));
 else console.log('Event Timing produced no samples in this automation session; latency comparison unavailable.');
 await js(`document.querySelector('[contenteditable]').removeEventListener('keydown',busy);diag.setComposerPerfDebugEnabled(false);composer.clear();document.querySelector('[contenteditable]').blur();`);
 await js(`const style=document.createElement('style');style.textContent='* { caret-color: transparent !important; }';document.head.appendChild(style);`);
 await wait(500);
 const styles=()=>js(`({shadow:getComputedStyle(document.querySelector('.composer-pill')).boxShadow,blur:getComputedStyle(document.querySelector('.slash-skill-menu')).backdropFilter})`);
 const normal=await styles();
 const before=(await wc.capturePage()).toPNG();
 await js(`document.documentElement.dataset.softwareRendering=String(${software})`);await wait(200);
 const after=(await wc.capturePage()).toPNG();
 fs.writeFileSync(path.join(out,mode+'-before.png'),before);
 fs.writeFileSync(path.join(out,mode+'-after.png'),after);
 if(mode==='hardware') {assert.deepEqual(await styles(),normal);assert.ok(before.equals(after),'GPU pixels changed');}
 else assert.equal((await styles()).blur,'none');
 fs.writeFileSync(path.join(out,mode+'-after.png'),after);
 const reports={};
 for(const [label,enabled] of [['baseline',false],['adapted',software]]) {
   await js(`document.documentElement.dataset.softwareRendering=String(${enabled});diag.setComposerPerfDebugEnabled(true);document.querySelector('[contenteditable]').focus()`);
   await type(100);
   await wait(350);
   reports[label]=await js('diag.getComposerPerfReport()');
   fs.writeFileSync(path.join(out,mode+'-'+label+'.txt'),await js('diag.buildComposerDiagnosticsText()'));
   await js('diag.setComposerPerfDebugEnabled(false)');
 }
 fs.writeFileSync(path.join(out,mode+'.json'),JSON.stringify({snapshot,timing,reports},null,2));
 console.log(JSON.stringify({mode,software,timing:timing.old,handler:timing.report.jsPortion,baseline:reports.baseline.keyLatency,adapted:reports.adapted.keyLatency}));
 server.close();app.quit();
}).catch(e=>{console.error(e);app.exit(1)});
