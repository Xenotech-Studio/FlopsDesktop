// Real Electron + local origin/proxy; no personal settings, core, login or dev server.
const { app, BrowserWindow, session, ipcMain } = require('electron');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http'), Module = require('node:module');
const assert = require('node:assert/strict');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile); app.setPath('sessionData',profile);
app.commandLine.appendSwitch('host-resolver-rules','MAP *.example.test 127.0.0.1');
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),90000).unref();
const file=path.resolve(__dirname,'../main/browserView.js'),mod=new Module(file,module);
mod.filename=file;mod.paths=Module._nodeModulePaths(path.dirname(file));
mod._compile(fs.readFileSync(file,'utf8')+'\nmodule.exports.probe={windows,createWindow,attachWindowToConv,proxyRefresh};',file);
const browser=mod.exports, proxy=require('../main/cobrowserProxy');
const ctx={origin:'user',conversationId:'proxy-refresh'},cmd=(name,args={})=>browser.execCommand(name,args,ctx);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label){for(let i=0;i<160;i++){if(await fn())return;await wait(30);}throw Error('timeout: '+label);}
const report={profile,checks:[],requests:[],events:[]};
let held, origin, forward, shell;
function response(req,res,route){
  const url=new URL(req.url,'http://x');report.requests.push({route,path:url.pathname,method:req.method});
  if(route==='direct'&&url.pathname==='/error'){req.socket.destroy();return;}
  if(route==='direct'&&url.pathname==='/slow'){held=res;return;}
  res.setHeader('Content-Type','text/html');res.setHeader('Cache-Control','no-store');
  res.end(`<title>${route}</title><input value="untouched"><p>${route}</p>`);
}
app.whenReady().then(async()=>{
  origin=http.createServer((q,s)=>response(q,s,'direct'));forward=http.createServer((q,s)=>response(q,s,'proxy'));
  await Promise.all([new Promise(r=>origin.listen(0,'127.0.0.1',r)),new Promise(r=>forward.listen(0,'127.0.0.1',r))]);
  const base=`http://page.example.test:${origin.address().port}`;
  shell=new BrowserWindow({show:false,width:900,height:700});await shell.loadURL('about:blank');shell.showInactive();
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});browser.registerIpcHandlers(ipcMain);
  await proxy.saveConfig({mode:'direct',server:{host:'127.0.0.1',port:forward.address().port,protocol:'http'}});
  await cmd('view.setBounds',{x:0,y:0,width:850,height:600});await cmd('view.setVisible',{visible:true});
  const ses=session.fromPartition('persist:flopsbrowser'),setProxy=ses.setProxy.bind(ses);
  let delay=0,fail=false;
  ses.setProxy=async config=>{report.events.push('apply-start');if(delay)await wait(delay);if(fail){fail=false;throw Error('synthetic setProxy failure');}await setProxy(config);report.events.push('apply-done');};
  async function tab(url){const r=await cmd('navigate',{new_tab:true,url:base+url,wait:false});const w=browser.probe.windows.get(r.id);await until(()=>w._bootstrapDone&&!w.view.webContents.isLoading(),'tab '+url);return w;}
  const wc=w=>w.view.webContents,seq=w=>w._navSeq;
  const a=await tab('/a'),b=await tab('/b');await wc(a).executeJavaScript('document.querySelector("input").value="keep-form"');
  let before=seq(b),aBefore=seq(a);wc(b).on('did-start-navigation',d=>{if(d.isMainFrame)report.events.push('navigation');});
  assert.equal(await proxy.setMode('proxy'),true);await until(()=>seq(b)===before+1&&!wc(b).isLoading(),'current reload');
  assert.equal(await wc(b).executeJavaScript('document.title'),'proxy');assert.ok((await ses.resolveProxy(base)).startsWith('PROXY'));
  assert.equal(seq(a),aBefore);assert.equal(await wc(a).executeJavaScript('document.querySelector("input").value'),'keep-form');
  assert.equal(wc(a).getBackgroundThrottling(),true);
  report.current={before,after:seq(b),backgroundBefore:aBefore,backgroundAfter:seq(a),route:await ses.resolveProxy(base)};
  assert.ok(report.events.lastIndexOf('apply-done')<report.events.lastIndexOf('navigation'));
  report.checks.push('current reload +1 after setProxy / actual proxy server hit; background form preserved');
  // Five overlapping switches: an older in-flight application must not refresh.
  delay=80;before=seq(b);const first=proxy.setMode('direct');await wait(120);
  await Promise.all([first,...['proxy','direct','auto','proxy'].map(mode=>proxy.setMode(mode))]);delay=0;
  await until(()=>seq(b)===before+1&&!wc(b).isLoading(),'merged switches');await wait(150);assert.equal(seq(b),before+1);
  report.rapid={switches:5,navigations:seq(b)-before};
  report.checks.push('five rapid switches => exactly one navigation');
  // A failed apply rolls back published state and the quick-menu handler returns false.
  before=seq(b);fail=true;
  const result=await ipcMain._invokeHandlers.get('cobrowserChrome:setProxyMode')({}, {mode:'direct'});
  assert.equal(result.ok,false);assert.equal(proxy.publicState().mode,'proxy');await wait(150);assert.equal(seq(b),before);
  report.checks.push('failed setMode: no reload, false IPC result, old mode retained');
  // Do not transfer the captured target to another tab or a newer document.
  delay=100;before=seq(a);const stale=proxy.setMode('direct');await wait(10);await cmd('tab.activate',{id:a.id});await stale;
  assert.equal(seq(a),before);report.checks.push('selection changed while applying: no fallback refresh');
  const navSwitch=proxy.setMode('proxy');await wait(10);await cmd('navigate',{url:base+'/new-document',wait:false});const navSeq=seq(a);
  await navSwitch;await wait(150);assert.equal(seq(a),navSeq);report.checks.push('navigation while applying invalidates captured version');delay=0;
  // POST pages are never automatically replayed.
  await wc(a).loadURL(base+'/posted',{postData:[{type:'rawData',bytes:Buffer.from('x=1')}]});before=seq(a);
  const posts=report.requests.filter(r=>r.method==='POST').length;
  await proxy.setMode('direct');await wait(180);assert.equal(seq(a),before);assert.equal(report.requests.filter(r=>r.method==='POST').length,posts);
  report.checks.push('POST document skipped without resubmission');
  const failed=await tab('/error');const failedSeq=seq(failed);await cmd('tab.activate',{id:b.id});
  await proxy.setMode('proxy');await wait(150);assert.equal(seq(failed),failedSeq);
  await cmd('tab.activate',{id:failed.id});await until(()=>seq(failed)===failedSeq+1&&!wc(failed).isLoading(),'background retry');
  assert.equal(await wc(failed).executeJavaScript('document.title'),'proxy');
  await cmd('tab.activate',{id:b.id});await cmd('tab.activate',{id:failed.id});await wait(100);assert.equal(seq(failed),failedSeq+1);
  report.checks.push('background network error retries once on user activation');
  await proxy.setMode('direct');await tab('/healthy');
  const slowResult=await cmd('navigate',{new_tab:true,url:base+'/slow',wait:false});const slow=browser.probe.windows.get(slowResult.id);
  await until(()=>!!held,'pending first request');assert.ok(['','about:blank'].includes(wc(slow).getURL()));
  const snap=browser.probe.proxyRefresh.capture();report.pendingDebug={id:slow.id,bootstrap:slow._bootstrapDone,captured:snap&&{id:snap.record.win.id,method:snap.record.method,url:snap.url,committed:snap.record.committed}};
  await proxy.setMode('proxy');await until(()=>wc(slow).getURL()===base+'/slow'&&!wc(slow).isLoading(),'pending URL replay');
  assert.equal(await wc(slow).executeJavaScript('document.title'),'proxy');held.end('old response');
  report.checks.push('uncommitted first navigation reissues original URL, never reloads blank');
  // Close the captured view before success; never recreate it or refresh fallback.
  delay=100;const closeSwitch=proxy.setMode('direct');await wait(10);await cmd('tab.close',{id:slow.id});
  const sizes=browser.probe.windows.size, remaining=[...browser.probe.windows.values()].map(w=>[w,seq(w)]);
  await closeSwitch;delay=0;assert.equal(browser.probe.windows.size,sizes);assert.equal(browser.probe.windows.has(slow.id),false);
  for(const [w,n]of remaining)assert.equal(seq(w),n,'closed target must not transfer reload to fallback');
  report.checks.push('closed identity never resurrected');
  const home=browser.probe.createWindow({ownerConvId:ctx.conversationId,id:'newtab-0123456789abcdef',url:'flops://newtab'});
  browser.probe.attachWindowToConv(ctx.conversationId,home.id,{active:true,origin:'user'});
  await until(()=>home._bootstrapDone&&!wc(home).isLoading(),'home');before=seq(home);await proxy.setMode('proxy');await wait(150);assert.equal(seq(home),before);
  await cmd('view.setVisible',{visible:false});const versions=[...browser.probe.windows.values()].map(w=>[w,seq(w)]);
  await proxy.setMode('direct');await wait(150);for(const [w,n]of versions)assert.equal(seq(w),n);
  report.checks.push('newtab skipped; no local presentation (remote/meta-only) => no navigation or entity creation');
  report.pass=true;fs.writeFileSync(path.join(profile,'report.json'),JSON.stringify(report,null,2));console.log(JSON.stringify({pass:true,profile,checks:report.checks}));
  browser.destroyAll();shell.destroy();origin.close();forward.close();app.exit(0);
}).catch(error=>{report.error=error.stack;fs.writeFileSync(path.join(profile,'report.json'),JSON.stringify(report,null,2));console.error(error);app.exit(1);});
