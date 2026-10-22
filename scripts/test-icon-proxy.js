// Read only the proxy portion of user settings; all browsing/storage is isolated.
const {app,BrowserWindow,session,net,nativeTheme}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');assert.ok(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile);app.setPath('sessionData',profile);
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),150000).unref();
const wait=ms=>new Promise(r=>setTimeout(r,ms));
app.whenReady().then(async()=>{
 const source=process.env.PROBE_PROXY_SETTINGS||path.join(app.getPath('appData'),'FlopsDesktop','settings.json');
 const config=JSON.parse(fs.readFileSync(source,'utf8')).cobrowserProxy;
 const proxy=require('../main/cobrowserProxy').__test__.proxyConfigOf(config).config;
 const ses=session.fromPartition('persist:flopsbrowser');await ses.setProxy(proxy);
 const direct=session.fromPartition('probe-direct');await direct.setProxy({mode:'direct'});
 if(config.server.auth)app.on('login',(e,_w,_d,a,cb)=>{if(a.isProxy){e.preventDefault();cb(config.server.auth.username,config.server.auth.password)}});
 const w=new BrowserWindow({show:false,webPreferences:{session:ses,backgroundThrottling:false,sandbox:true}});
 const events=[];w.webContents.on('page-favicon-updated',(_,urls)=>{events.push(urls);console.log('favicon-event',JSON.stringify(urls));});
 const load=w.loadURL('https://chatgpt.com/').then(()=>({ok:true})).catch(e=>({error:e.message}));
 const loaded=await Promise.race([load,wait(35000).then(()=>({timeout:true}))]);
 if(loaded.timeout)w.webContents.stop();await wait(2000);
 const dom=await w.webContents.executeJavaScript("({title:document.title,links:[...document.querySelectorAll('link[rel]')].filter(l=>/icon/.test(l.rel)).map(l=>({href:l.href,media:l.media,rel:l.rel}))})");
 console.log('page',JSON.stringify({loaded,dom}));
 const urls=[...new Set([...events.flat(),...dom.links.map(l=>l.href)])].filter(u=>new URL(u).hostname==='cdn.oaistatic.com');
 if(!urls.length){
  const result={profile,loaded,dom,events,proxyRoute:await ses.resolveProxy('https://cdn.oaistatic.com/'),blocked:'No real CDN URL discovered; do not infer a CDN-specific failure.'};
  fs.writeFileSync(path.join(profile,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));w.destroy();app.exit(1);return;
 }
 const url=urls.find(u=>u.endsWith('.svg'))||urls[0];
 async function fetchResult(label,fetcher){const start=Date.now();try{const r=await fetcher(url,{credentials:'omit',signal:AbortSignal.timeout(7000)});const bytes=await r.arrayBuffer();return {label,status:r.status,type:r.headers.get('content-type'),bytes:bytes.byteLength,ms:Date.now()-start}}catch(e){return {label,error:e.message,ms:Date.now()-start}}}
 const comparison=await Promise.all([fetchResult('page-session',ses.fetch.bind(ses)),fetchResult('forced-direct',direct.fetch.bind(direct)),fetchResult('old-default-net.fetch',net.fetch)]);
 const result={url,events,dom,proxyRoute:await ses.resolveProxy(url),directRoute:await direct.resolveProxy(url),defaultRoute:await session.defaultSession.resolveProxy(url),comparison};
 fs.writeFileSync(path.join(profile,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify({profile,...result}));
 w.destroy();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
