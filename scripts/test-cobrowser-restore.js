// Isolated lifecycle regression. PROBE_BASELINE=1 loads the pre-fix main module.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),Module=require('node:module');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile?.startsWith('/tmp/flops-probe-'));app.setPath('userData',profile);app.setPath('sessionData',profile);
const file=path.resolve(__dirname,'../main/browserView.js'),mod=new Module(file,module);
mod.filename=file;mod.paths=Module._nodeModulePaths(path.dirname(file));
mod._compile((process.env.PROBE_BASELINE?execFileSync('git',['show','cfd77d5:main/browserView.js'],{encoding:'utf8'}):fs.readFileSync(file,'utf8'))+`
const realInstall=installNewDocumentScripts;
installNewDocumentScripts=async win=>{await new Promise(r=>setTimeout(r,1000));return realInstall(win)};
module.exports.probe={windows,convs};`,file);
const browser=mod.exports,ctx={origin:'user',conversationId:'restore-probe'};
const cmd=(c,a={})=>browser.execCommand(c,a,ctx),wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<180;i++){if(await fn())return;await wait(30)}throw Error('timeout')}
let server,shell,base,records=[],delay=0;const hits={},writes=[];
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),60000).unref();
app.whenReady().then(async()=>{
  server=http.createServer(async(req,res)=>{
    let raw='';for await(const s of req)raw+=s;
    if(req.url.startsWith('/api/')){
      if(req.url.startsWith('/api/cobrowser/windows?')){await wait(delay);res.end(JSON.stringify({windows:records}));return}
      if(req.url.endsWith('/sync'))writes.push(...(JSON.parse(raw).upsert||[]));
      res.end(JSON.stringify({ok:true}));return;
    }
    if(req.url==='/favicon.ico'){res.writeHead(404);res.end();return}
    if(req.url==='/icon.svg'){res.setHeader('Content-Type','image/svg+xml');res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="cyan"/></svg>');return}
    hits[req.url]=(hits[req.url]||0)+1;await wait(250);
    res.setHeader('Content-Type','text/html');res.end('<title>Restored site</title><link rel="icon" href="/icon.svg"><h1>Restored</h1>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${server.address().port}`;
  shell=new BrowserWindow({show:false,width:900,height:650});await shell.loadURL('about:blank');shell.showInactive();
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});
  await cmd('env.identify',{executorId:'restore-device',serverBaseUrl:base,accessToken:'probe'});
  await cmd('view.setBounds',{x:0,y:0,width:900,height:600});await cmd('view.setVisible',{visible:true});
  const a=await cmd('tab.new',{windowId:'win-a111111111111111',url:base+'/cached',title:'Cached title'});
  const samples=[];for(let i=0;i<15;i++){samples.push((await cmd('get_state')).tabs.find(t=>t.id===a.id));await wait(40)}
  const networkSamples=[];
  while(browser.probe.windows.get(a.id).view.webContents.getURL()!==base+'/cached') {
    networkSamples.push((await cmd('get_state')).tabs.find(t=>t.id===a.id));await wait(30);
    if(networkSamples.length>200)throw Error('navigation did not commit');
  }
  await until(()=>browser.probe.windows.get(a.id).view.webContents.getURL()===base+'/cached');
  await until(async()=>!(await cmd('get_state')).tabs.find(t=>t.id===a.id).loading);
  const b=await cmd('tab.new',{windowId:'win-b222222222222222',url:'about:blank'});
  await browser.probe.windows.get(b.id)._bootstrap;await wait(100);
  await cmd('tab.new',{windowId:b.id,url:base+'/repair',title:'Original title'});await wait(1600);
  const result={blankSamples:samples.filter(t=>t.url==='about:blank').length,loadingSamples:samples.filter(t=>t.loading).length,
    blankWrites:writes.filter(t=>t.window_id.endsWith(a.id)&&t.url==='about:blank').length,
    networkBlankSamples:networkSamples.filter(t=>t.url==='about:blank').length,
    titles:samples.map(t=>t.title), repaired:browser.probe.windows.get(b.id).view.webContents.getURL(),hits};
  console.log(JSON.stringify(result));fs.writeFileSync(path.join(profile,'result.json'),JSON.stringify(result,null,2));
  if(!process.env.PROBE_BASELINE){assert.equal(result.blankSamples,0);assert.equal(result.networkBlankSamples,0);assert.equal(result.loadingSamples,samples.length);assert.ok(samples.every(t=>t.title==='Cached title'));assert.equal(result.blankWrites,0);assert.equal(result.repaired,base+'/repair');assert.equal(hits['/repair'],1);
    const c=await cmd('tab.new',{windowId:'win-c333333333333333',url:'about:blank'});await browser.probe.windows.get(c.id)._bootstrap;await wait(80);
    records=[{window_id:'restore-device:'+c.id,executor_id:'restore-device',owner_conversation_id:ctx.conversationId,url:base+'/late',title:'Late title'}];delay=600;
    await Promise.all([cmd('tab.new',{windowId:c.id}),cmd('tab.new',{windowId:c.id})]);
    await until(()=>hits['/late']===1);await wait(600);assert.equal(hits['/late'],1);
    const d=await cmd('tab.new',{windowId:'win-d444444444444444',url:'about:blank'});await browser.probe.windows.get(d.id)._bootstrap;await wait(80);
    records=[{window_id:'restore-device:'+d.id,executor_id:'restore-device',owner_conversation_id:ctx.conversationId,url:base+'/stale'}];
    const pending=cmd('tab.new',{windowId:d.id});await wait(100);await cmd('navigate',{url:base+'/user'});await pending;await wait(800);
    assert.equal(browser.probe.windows.get(d.id).view.webContents.getURL(),base+'/user');assert.equal(hits['/stale']||0,0);
    // Close while a metadata-only restoration is in flight: no resurrection.
    records=[{window_id:'restore-device:win-e555555555555555',executor_id:'restore-device',url:base+'/closed'}];
    const closing=cmd('tab.new',{windowId:'win-e555555555555555'});await wait(100);
    await cmd('window.reap',{windowId:'win-e555555555555555'});assert.equal((await closing).ok,false);assert.equal(hits['/closed']||0,0);
    await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===a.id)?.faviconUrls.length>0);
    const old=browser.probe.windows.get(a.id);shell.contentView.removeChildView(old.view);browser.probe.windows.delete(a.id);old.view.webContents.close();
    browser.probe.convs.get(ctx.conversationId).activeWindowId=a.id;
    const started=Date.now();await cmd('conversation.activate');assert.ok(Date.now()-started<100,'cached restoration does not wait for metadata');
    assert.equal(browser.probe.windows.get(a.id).requestedUrl,base+'/cached');
    await until(()=>hits['/cached']===2);
    const home=await cmd('tab.new',{windowId:'newtab-7777777777777777',url:'flops://newtab'});
    await until(()=>browser.probe.windows.get(home.id).view.webContents.getURL().includes('cobrowser-home'));
    assert.equal((await cmd('get_state')).tabs.find(t=>t.id===home.id).special,'newtab');
    await assert.rejects(()=>cmd('tab.new',{windowId:'other-device:win-8888888888888888',url:base+'/foreign'}),/owning executor/);
    console.log('PASS delayed metadata once; newer navigation/close wins; cached dead-session recovery; favicon; newtab; foreign executor rejected');
  }
  browser.destroyAll();shell.destroy();server.close();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
