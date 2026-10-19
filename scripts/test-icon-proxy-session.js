// Controlled forward proxy: reserved .invalid host cannot accidentally work direct.
const {app,BrowserWindow,session,net,nativeTheme}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');
assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile);app.setPath('sessionData',profile);
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),60000).unref();
app.whenReady().then(async()=>{
 const requests=[];
 const proxy=http.createServer((req,res)=>{
  requests.push(req.url);
  const u=new URL(req.url);
  if(u.pathname==='/redirect'){res.writeHead(302,{location:'http://icon-assets.invalid/black.svg'});res.end();return;}
  if(u.pathname==='/broken'){res.writeHead(500);res.end('internal diagnostic must not render');return;}
  if(u.pathname.endsWith('.svg')){
   res.setHeader('Content-Type','image/svg+xml');
   res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="12" y="12" width="40" height="40" fill="${u.pathname.includes('white')?'white':'black'}"/></svg>`);return;
  }
  res.setHeader('Content-Type','text/html');res.end('<title>Proxy fixture</title><link rel="icon" href="http://icon-assets.invalid/black.svg"><h1>Proxy-only page</h1>');
 });
 await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
 const ses=require('../main/cobrowserSession').getBrowserSession();
 const config={proxyRules:`http=127.0.0.1:${proxy.address().port};https=127.0.0.1:${proxy.address().port}`};
 await ses.setProxy(config);
 const direct=session.fromPartition('direct');await direct.setProxy({mode:'direct'});
 await session.defaultSession.setProxy({mode:'direct'});
 const url='http://icon-assets.invalid/black.svg',events=[];
 const page=new BrowserWindow({show:false,webPreferences:{session:ses,sandbox:true,backgroundThrottling:false}});
 page.webContents.on('page-favicon-updated',(_,urls)=>events.push(urls));
 await page.loadURL('http://icon-page.invalid/');
 const wait=ms=>new Promise(r=>setTimeout(r,ms));await wait(500);
 assert.ok(events.flat().includes(url),'Chromium event preserved through page proxy');
 async function fetchResult(label,fetcher){const start=Date.now();try{const r=await fetcher(url,{signal:AbortSignal.timeout(3000)});return{label,status:r.status,bytes:(await r.arrayBuffer()).byteLength,ms:Date.now()-start}}catch(e){return{label,error:e.message,ms:Date.now()-start}}}
 const comparison=await Promise.all([fetchResult('page-session',ses.fetch.bind(ses)),fetchResult('forced-direct',direct.fetch.bind(direct)),fetchResult('old-default-net.fetch',net.fetch)]);
 assert.equal(comparison[0].status,200);assert.ok(comparison[1].error);assert.ok(comparison[2].error);
 const {iconAsset,rememberVariants,clearAssetCache}=require('../main/siteIconAssets');
 assert.ok((await iconAsset({url,purpose:'tab'})).candidates[0].data);
 // Electron currently rejects manual redirects; preserve bounded silent fallback.
 assert.equal((await iconAsset({url:'http://icon-assets.invalid/redirect'})).candidates[0].data,null);
 rememberVariants('http://icon-page.invalid/',[url],['http://icon-assets.invalid/white.svg'],'dark');
 const variant=await iconAsset({url,pageUrl:'http://icon-page.invalid/',dark:true});
 assert.equal(variant.candidates[0].url,'http://icon-assets.invalid/white.svg');assert.ok(variant.candidates.every(x=>x.data));
 // Real shared decoder: IPC-provided bytes, backing and no shell direct retries.
 const shell=new BrowserWindow({show:false,width:480,height:240,webPreferences:{sandbox:true,backgroundThrottling:false}});
 const decoder=fs.readFileSync(path.join(__dirname,'../bridge/siteIconPresentation.js'),'utf8');
 await shell.loadURL('about:blank');await shell.webContents.executeJavaScript(decoder);
 const screenshots=[];
 for(const theme of ['light','dark']){
  nativeTheme.themeSource=theme;const payload=await iconAsset({url,purpose:'tab'});
  const result=await shell.webContents.executeJavaScript(`(async()=>{document.body.innerHTML='';document.body.style.cssText='background:${theme==='dark'?'#202020':'#fafafa'};color:${theme==='dark'?'white':'black'};font:16px sans-serif;padding:24px';const r=await siteIconPresentation.resolve(${JSON.stringify(url)},'',${theme==='dark'},async()=>(${JSON.stringify(payload)}),'tab');const i=new Image();i.src=r.src;i.style.cssText='width:64px;height:64px;border-radius:12px;background:'+(${theme==='dark'}&&r.needsBacking?'#f2f2f2':'transparent');document.body.append(i,document.createTextNode(' Proxy-only icon / ${theme}'));await i.decode();return {backing:r.needsBacking}})()`);
  assert.equal(result.backing,true);
  await wait(150); // Let compositor present the new theme before capturePage.
  const file=path.join(profile,`${theme}-proxy-icon.png`);fs.writeFileSync(file,(await shell.webContents.capturePage()).toPNG());screenshots.push(file);
 }
 let leaked=0;session.defaultSession.webRequest.onBeforeRequest({urls:['http://icon-assets.invalid/*']},(_d,done)=>{leaked++;done({cancel:true})});
 const rejected=await shell.webContents.executeJavaScript(`siteIconPresentation.resolve('http://icon-assets.invalid/broken','',false,async()=>({candidates:[]})).then(()=>false,()=>true)`);
 assert.equal(rejected,true);assert.equal(leaked,0,'failed transport must not retry in shell session');
 assert.equal((await iconAsset({url:'http://icon-assets.invalid/broken'})).candidates[0].data,null);
 // Only our proxy server closes; user proxy and desktop remain untouched.
 await ses.closeAllConnections();await new Promise(r=>proxy.close(r));clearAssetCache();
 const start=Date.now();const disconnected=await iconAsset({url:url+'?disconnected'});
 assert.equal(disconnected.candidates[0].data,null);assert.ok(Date.now()-start<5500);
 const result={pass:true,profile,events,comparison,requests,screenshots,disconnectedMs:Date.now()-start,noShellRetry:leaked===0};
 fs.writeFileSync(path.join(profile,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));
 page.destroy();shell.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
