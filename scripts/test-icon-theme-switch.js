// Runs only isolated connections/profiles. Does not invoke the desktop launcher.
const {app,BrowserWindow,ipcMain,nativeTheme,webContents}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile);app.setPath('sessionData',profile);
const root=path.resolve(__dirname,'..'),browser=require('../main/browserView');
const cmd=(c,a={})=>browser.execCommand(c,a,{origin:'user',conversationId:'theme-probe'});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<450;i++){if(await fn())return;await wait(100)}throw Error('timeout')}
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),180000).unref();
app.whenReady().then(async()=>{
 app.on('web-contents-created',(_,w)=>{
  w.on('page-favicon-updated',(_,urls)=>{if(w.getURL().includes('github.com'))console.log('github-raw',JSON.stringify(urls));});
 });
 const server=http.createServer(async(req,res)=>{
  if(req.url.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,windows:[],bookmarks:[]}));return;}
  if(req.url.endsWith('.svg')){if(req.url==='/slow.svg')await wait(900);res.setHeader('Content-Type','image/svg+xml');res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><style>rect{fill:${req.url==='/white.svg'?'white':'black'}}${req.url==='/adaptive.svg'?'@media(prefers-color-scheme:dark){rect{fill:white}}':''}</style><rect x="12" y="12" width="40" height="40"/></svg>`);return;}
  if(req.url==='/favicon.ico'){res.writeHead(404);res.end();return;}
  res.setHeader('Content-Type','text/html');res.end(`<title>Theme probe</title>${req.url==='/media'?'<link rel="icon" media="(prefers-color-scheme:light)" href="/black.svg"><link rel="icon" media="(prefers-color-scheme:dark)" href="/white.svg">':`<link rel="icon" href="/${req.url==='/adaptive'?'adaptive':'black'}.svg">`}`);
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
 const config=require('../config/webpack.config');
 await new Promise((resolve,reject)=>require('webpack')({...config,mode:'development',entry:path.join(__dirname,'fixtures/icon-theme-switch.jsx'),plugins:[],output:{path:profile,filename:'probe.js'}},(e,s)=>e||s.hasErrors()?reject(e||Error(s.toString())):resolve()));
 const source=fs.readFileSync(path.join(root,'src/components/CobrowserChromeRoot.jsx'),'utf8');const css=source.match(/const (?:CSS|STYLES) = `([\s\S]*?)`;/)[1];
 fs.writeFileSync(path.join(profile,'probe.html'),`<meta charset="utf-8"><style>${css}body{margin:0;background:#fafafa;color:#252525}@media(prefers-color-scheme:dark){body{background:#202020;color:#ddd}}</style><div id="root"></div><script src="probe.js"></script>`);
 const shell=new BrowserWindow({show:false,width:760,height:650,webPreferences:{preload:path.join(root,'bridge/preload.js'),sandbox:true,backgroundThrottling:false}});
 browser.configure({getMainWindow:()=>shell,appRoot:root});browser.registerIpcHandlers(ipcMain);ipcMain.on('localSettings:hydrate',e=>{e.returnValue={}});
 await cmd('env.identify',{executorId:'theme-probe',serverBaseUrl:base,accessToken:'isolated'});
 await shell.loadFile(path.join(profile,'probe.html'));shell.showInactive();
 const js=c=>shell.webContents.executeJavaScript(c),tabs=[],results=[];
 nativeTheme.themeSource='light';
 for(const [id,url] of [['media',base+'/media'],['adaptive',base+'/adaptive'],['black',base+'/black'],['GitHub','https://github.com/'],['Astro','https://astro.build/']]){
  const tab=await cmd('tab.new',{url});tabs.push({id,url,tabId:tab.id});
 }
 await cmd('view.setBounds',{x:0,y:0,width:760,height:650});
 await cmd('view.setVisible',{visible:true,owner:'pane'});
 await cmd('tab.activate',{id:tabs.find(t=>t.id==='GitHub').tabId});
 for(const w of webContents.getAllWebContents()) w.setBackgroundThrottling(false);
 async function publish(){const state=await cmd('get_state');const rows=tabs.map(t=>({...t,urls:state.tabs.find(x=>x.id===t.tabId)?.faviconUrls||[]}));await js(`window.probeSet(${JSON.stringify(rows)})`);return rows;}
 await wait(25000);
 const initial=await publish();
 if(!initial.find(t=>t.id==='GitHub').urls.length){
  const github=webContents.getAllWebContents().find(w=>w.getURL().startsWith('https://github.com'));
  // Marketing subresources can keep load pending indefinitely on this network.
  // Stop only this probe's pending requests, retaining the loaded page and JS.
  console.log('stop pending GitHub probe subresources',github?.getURL());
  github?.stop();
 }
 try { await until(async()=> (await publish()).every(t=>t.urls.length)); }
 catch(e){console.log('candidate-debug',JSON.stringify(await publish()));for(const w of webContents.getAllWebContents().filter(w=>w.getURL().startsWith('https://github.com')))console.log('github-dom',await w.executeJavaScript("JSON.stringify({title:document.title,icons:[...document.querySelectorAll('link[rel~=icon]')].map(x=>x.href)})"));throw e;}
 for(const theme of ['light','dark','light']){
  nativeTheme.themeSource=theme;await js(`document.documentElement.dataset.theme='${theme}';document.body.style.setProperty('background','${theme==='dark'?'#202020':'#fafafa'}','important');document.body.style.setProperty('color','${theme==='dark'?'#ddd':'#252525'}','important')`);
  // Sample background pages like an agent operation: permit their lifecycle tick.
  for(const w of webContents.getAllWebContents()) w.setBackgroundThrottling(false);
  console.log('theme-mq',theme,nativeTheme.shouldUseDarkColors,await Promise.all(webContents.getAllWebContents().filter(w=>w.getURL().startsWith(base)||w.getURL().startsWith('https://github.com')).map(async w=>({url:w.getURL(),dark:await w.executeJavaScript("matchMedia('(prefers-color-scheme: dark)').matches")}))));
  const history=[];
  for(let i=0;i<150;i++){
   const frame=await publish();history.push(frame);
   for(const w of webContents.getAllWebContents()) w.setBackgroundThrottling(false);
   const github=frame.find(t=>t.id==='GitHub').urls;
   if(i>=30&&github.length&&github.every(u=>theme==='dark'?u.includes('favicon-dark.'):!u.includes('favicon-dark.'))&&frame.find(t=>t.id==='media').urls[0]?.endsWith(theme==='dark'?'/white.svg':'/black.svg'))break;
   await wait(100);
  }
  const rows=history.at(-1);console.log('theme-candidates',theme,JSON.stringify(rows));assert.ok(rows.find(t=>t.id==='media').urls[0].endsWith(theme==='dark'?'/white.svg':'/black.svg'));
  assert.ok(rows.find(t=>t.id==='GitHub').urls.every(u=>theme==='dark'?u.includes('favicon-dark.'):!u.includes('favicon-dark.')));
  await until(()=>js("document.querySelectorAll('section .cobrowser-tab-site-image img').length===10"));
  const pixels=await js(`Promise.all([...document.querySelectorAll('section')].map(async r=>{const i=r.querySelector('img');await i.decode();const c=document.createElement('canvas');c.width=c.height=64;const x=c.getContext('2d');x.drawImage(i,0,0,64,64);return {id:r.dataset.id,url:i.dataset.iconUrl,pixel:[...x.getImageData(24,24,1,1).data],backing:r.querySelector('[data-icon-backing]').dataset.iconBacking,src:i.src}}))`);
  assert.deepEqual(pixels.find(r=>r.id==='adaptive').pixel,theme==='dark'?[255,255,255,255]:[0,0,0,255]);
  assert.equal(pixels.find(r=>r.id==='black').backing,String(theme==='dark'));
  assert.equal(pixels.find(r=>r.id==='adaptive').backing,'false');
  assert.equal(pixels.find(r=>r.id==='media').backing,'false');
  if(theme==='light'&&results.length===0)await js(`window.iconFrames=[];new MutationObserver(()=>window.iconFrames.push([...document.querySelectorAll('.cobrowser-tab-site-icon')].map(x=>x.dataset.iconState))).observe(document.querySelector('main'),{subtree:true,childList:true,attributes:true});`);
  // Once the matching set is published, no old-theme candidates may reappear.
  for(const id of ['GitHub','media']){let matched=false;const expected=rows.find(r=>r.id===id).urls;for(const frame of history){const same=JSON.stringify(frame.find(r=>r.id===id).urls)===JSON.stringify(expected);if(same)matched=true;if(matched)assert.ok(same,`stale ${id} result`);}}
  fs.writeFileSync(path.join(profile,`${theme}-switch.png`),(await shell.webContents.capturePage()).toPNG());
  results.push({theme,rows,pixels:pixels.map(({src,...r})=>r),astroPixels:pixels.find(r=>r.id==='Astro').src});
 }
 assert.notEqual(results[0].astroPixels,results[1].astroPixels,'same-URL real Astro SVG must rerender');
 assert.equal(results[0].astroPixels,results[2].astroPixels,'Astro must return to original theme pixels');
 assert.ok(await js("window.iconFrames.every(frame=>frame.length===10&&frame.every(state=>state==='favicon'||state==='loading-icon'))"),'theme change never flashes a default/empty tab icon');
 // Product theme wins for SVG pixels even if a renderer theme changes before nativeTheme.
 await js("document.documentElement.dataset.theme='dark'");await wait(300);
 assert.deepEqual(await js(`(async()=>{const i=document.querySelector('[data-id=adaptive] img');await i.decode();const c=document.createElement('canvas');c.width=c.height=64;const x=c.getContext('2d');x.drawImage(i,0,0,64,64);return [...x.getImageData(24,24,1,1).data]})()`),[255,255,255,255]);
 const media=webContents.getAllWebContents().find(w=>w.getURL()===base+'/media');
 media.emit('page-favicon-updated',{},[base+'/slow.svg']);await wait(80);
 media.emit('page-favicon-updated',{},[base+'/white.svg']);await wait(1200);
 assert.deepEqual((await publish()).find(t=>t.id==='media').urls,[base+'/white.svg'],'late slow decode cannot overwrite latest event');
 fs.writeFileSync(path.join(profile,'results.json'),JSON.stringify(results,null,2));
 console.log(JSON.stringify({pass:true,profile,results:results.map(({astroPixels,...r})=>r)}));
 browser.destroyAll();shell.destroy();server.close();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
