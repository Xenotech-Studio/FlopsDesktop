const {app,BrowserWindow,ipcMain,webContents,nativeTheme}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile);app.setPath('sessionData',profile);
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),120000).unref();
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 const browser=require('../main/browserView'),assets=require('../main/siteIconAssets');
 const cmd=(c,a={})=>browser.execCommand(c,a,{origin:'user',conversationId:'cache-probe'});
 let version=1,newUrl=false;const requests=[],events=[],results=[];
 const server=http.createServer((req,res)=>{
  requests.push({url:req.url,version,cacheControl:req.headers['cache-control']||'',ifNoneMatch:req.headers['if-none-match']||''});
  if(req.url.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,windows:[],bookmarks:[]}));return;}
  if(req.url.endsWith('.svg')){res.setHeader('Content-Type','image/svg+xml');res.setHeader('Cache-Control','public,max-age=86400');res.setHeader('ETag',`"v${version}"`);res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="${version===1?'red':version===2?'blue':'green'}"/></svg>`);return;}
  if(req.url==='/favicon.ico'){res.writeHead(404);res.end();return;}
  res.setHeader('Cache-Control','no-store');res.setHeader('Content-Type','text/html');res.end(`<title>Cache fixture</title><link rel="icon" href="/${newUrl?'new':'same'}.svg">`);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 const shell=new BrowserWindow({show:false,webPreferences:{sandbox:true,preload:path.resolve(__dirname,'../bridge/preload.js')}});
 browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});browser.registerIpcHandlers(ipcMain);
 ipcMain.on('localSettings:hydrate',e=>{e.returnValue={}});
 await cmd('env.identify',{executorId:'cache-probe',serverBaseUrl:base,accessToken:'isolated'});
 await shell.loadURL('about:blank');await shell.webContents.executeJavaScript(fs.readFileSync(path.resolve(__dirname,'../bridge/siteIconPresentation.js'),'utf8')+';void 0');
 await shell.webContents.executeJavaScript("window.flopsCore.browser.onIconVariants(()=>siteIconPresentation.invalidate());void 0");
 nativeTheme.themeSource='light';const tab=await cmd('tab.new',{url:base+'/'});
 let page;for(let i=0;i<100&&!page;i++){page=webContents.getAllWebContents().find(w=>w.id!==shell.webContents.id&&w.getURL().startsWith(base));if(!page)await wait(50)}assert.ok(page);
 page.setBackgroundThrottling(false);page.on('page-favicon-updated',(_,urls)=>events.push(urls));
 async function sample(label){
  for(let i=0;i<100;i++){if((await cmd('get_state')).tabs.find(t=>t.id===tab.id)?.faviconUrls?.length&&!page.isLoading())break;await wait(50)}
  await wait(350);
  const urls=(await cmd('get_state')).tabs.find(t=>t.id===tab.id).faviconUrls;
  const data=await assets.iconAsset({url:urls[0],purpose:'tab'});
  const pixel=await shell.webContents.executeJavaScript(`(async()=>{const r=await siteIconPresentation.resolve(${JSON.stringify(urls[0])},${JSON.stringify(base)},false,window.flopsCore.browser.iconAsset,'tab');const i=new Image();i.src=r.src;await i.decode();const c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.drawImage(i,0,0,1,1);return [...x.getImageData(0,0,1,1).data]})()`);
  results.push({label,urls,pixel,bytes:Buffer.from(data.candidates[0].data.split(',')[1],'base64').toString(),requests:requests.filter(r=>r.url.endsWith('.svg')).slice()});
 }
 await sample('initial');version=2;page.reload();await wait(100);await sample('normal-reload');
 page.reloadIgnoringCache();await wait(100);await sample('hard-reload');
 newUrl=true;page.reload();await wait(100);await sample('new-url');
 console.log(JSON.stringify({profile,results,events}));fs.writeFileSync(path.join(profile,'results.json'),JSON.stringify({results,events,requests},null,2));
 assert.deepEqual(results[0].pixel,[255,0,0,255]);
 if(!process.env.PROBE_BASELINE){for(const r of results.slice(1))assert.deepEqual(r.pixel,[0,0,255,255],r.label);}
 assert.ok(results[3].urls[0].endsWith('/new.svg'));
 if(!process.env.PROBE_BASELINE){
  version=3;const clock=Date.now;
  try{
   Date.now=()=>clock()+301000;
   const fresh=await assets.iconAsset({url:base+'/new.svg',purpose:'tab'});
   assert.ok(Buffer.from(fresh.candidates[0].data.split(',')[1],'base64').toString().includes('green'),'byte cache expires');
   const pixel=await shell.webContents.executeJavaScript(`(async()=>{const clock=Date.now;try{Date.now=()=>clock()+301000;const r=await siteIconPresentation.resolve(${JSON.stringify(base+'/new.svg')},${JSON.stringify(base)},false,window.flopsCore.browser.iconAsset,'tab');const i=new Image();i.src=r.src;await i.decode();const c=document.createElement('canvas');c.width=c.height=1;const x=c.getContext('2d');x.drawImage(i,0,0,1,1);return [...x.getImageData(0,0,1,1).data]}finally{Date.now=clock}})()`);
   assert.deepEqual(pixel,[0,128,0,255],'decoded cache expires');
   Date.now=clock;assets.rememberVariants(base+'/variant',[base+'/same.svg'],[base+'/dark.svg'],'dark');
   assert.equal((await assets.iconAsset({url:base+'/same.svg',pageUrl:base+'/variant',dark:true})).candidates[0].url,base+'/dark.svg');
   Date.now=()=>clock()+86400001;
   assert.equal((await assets.iconAsset({url:base+'/same.svg',pageUrl:base+'/variant',dark:true})).candidates[0].url,base+'/same.svg','expired variant ignored');
  }finally{Date.now=clock}
  console.log('TTL checks passed: bytes / decoded pixels 5min; variants 24h');
 }
 browser.destroyAll();shell.destroy();server.close();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
