// Real component/DOM metadata/newtab decoding, isolated HTTP fixtures without CORS headers.
const {app,BrowserWindow,ipcMain,nativeTheme,nativeImage,webContents}=require('electron');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const profile=app.commandLine.getSwitchValue('user-data-dir');assert.ok(profile.startsWith('/tmp/flops-probe-'));
app.setPath('userData',profile);app.setPath('sessionData',profile);
const root=path.resolve(__dirname,'..'),browser=require('../main/browserView');
const cmd=(c,a={})=>browser.execCommand(c,a,{origin:'user',conversationId:'icon-probe'});
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let i=0;i<180;i++){if(await fn())return;await wait(50)}throw Error('timeout')}
app.on('window-all-closed',()=>{});setTimeout(()=>app.exit(2),120000).unref();
let shell,server,base;
app.whenReady().then(async()=>{
  let records=[];
  server=http.createServer(async(req,res)=>{
    if(req.url==='/icon-dark.png'){
      const pixels=Buffer.alloc(64*64*4);
      for(let y=12;y<54;y++)for(let x=18;x<48;x++)if(x<28||y<21||(y>=30&&y<39&&x<45))pixels.fill(255,(y*64+x)*4,(y*64+x)*4+4);
      res.setHeader('Content-Type','image/png');res.end(nativeImage.createFromBitmap(pixels,{width:64,height:64}).toPNG());return;
    }
    if(req.url==='/icon-broken.png'){res.setHeader('Content-Type','image/png');res.end('not an image');return;}
    if(req.url.startsWith('/icon-')){
      const kind=req.url.slice(6).split('.')[0];
      const bg=kind==='opaque'?'<rect width="64" height="64" fill="#161616"/>':kind==='color'?'<rect width="64" height="64" fill="#39a8d0"/>':'';
      const fg=['white','dark','opaque','color'].includes(kind)?'white':'black';
      res.setHeader('Content-Type','image/svg+xml');res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">${bg}<path d="M18 12h30v9H28v9h17v9H28v14H18z" fill="${fg}"/></svg>`);return;
    }
    if(req.url.startsWith('/api/')){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,bookmarks:records,windows:[]}));return;}
    if(req.url==='/favicon.ico'){res.writeHead(404);res.end();return;}
    res.setHeader('Content-Type','text/html');res.end('<title>Variant fixture</title><link rel="icon" href="/icon-default.svg"><link rel="icon" href="/icon-dark.svg" media="(prefers-color-scheme: dark)"><h1>Isolated fixture</h1>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));base=`http://127.0.0.1:${server.address().port}`;
  records=['black','white','opaque','color','variant'].map(kind=>({id:kind,url:base+'/'+kind,title:kind,iconUrl:base+'/icon-'+(kind==='variant'?'default':kind)+'.svg'}));
  const config=require('../config/webpack.config');
  await new Promise((resolve,reject)=>require('webpack')({...config,mode:'development',entry:path.join(__dirname,'fixtures/icon-readability.jsx'),plugins:[],output:{path:profile,filename:'icons.js'}},(err,stats)=>err||stats.hasErrors()?reject(err||Error(stats.toString())):resolve()));
  const chrome=fs.readFileSync(path.join(root,'src/components/CobrowserChromeRoot.jsx'),'utf8');
  const css=chrome.match(/const CSS = `([\s\S]*?)`;/)?.[1] || chrome.match(/const STYLES = `([\s\S]*?)`;/)?.[1];
  assert.ok(css,'reuse actual chrome styles');
  fs.writeFileSync(path.join(profile,'icons.html'),`<meta charset="utf-8"><style>${css}body{margin:0;background:#fafafa;color:#252525}@media(prefers-color-scheme:dark){body{background:#202020;color:#ddd}}</style><div id="root"></div><script>window.probeBase=${JSON.stringify(base)}</script><script src="icons.js"></script>`);
  shell=new BrowserWindow({show:false,width:700,height:650,webPreferences:{preload:path.join(root,'bridge/preload.js'),sandbox:true,contextIsolation:true}});
  browser.configure({getMainWindow:()=>shell,appRoot:root});browser.registerIpcHandlers(ipcMain);
  ipcMain.on('localSettings:hydrate',e=>{e.returnValue={}});
  await cmd('env.identify',{executorId:'icon-probe',serverBaseUrl:base,accessToken:'isolated'});
  nativeTheme.themeSource='dark';
  const tab=await cmd('tab.new',{url:base+'/variant'});
  await until(async()=> (await cmd('get_state')).tabs.find(t=>t.id===tab.id)?.iconCandidates?.some(x=>x.endsWith('icon-default.svg')));
  // DOM metadata is persisted under account-scoped variants.json as hashed scheme flags only; no plaintext URLs or legacy global file.
  const { accountScopeId, variantKeyHash } = require('../main/siteIconCache');
  const scopeId = accountScopeId({ serverBaseUrl: base, accessToken: 'isolated' });
  const variantFile = path.join(profile, 'site-icon-cache', scopeId, 'variants.json');
  const variantKey = variantKeyHash(base + '/variant');
  await until(()=>{try{return Number(JSON.parse(fs.readFileSync(variantFile,'utf8')).records?.[variantKey]?.schemes?.dark||0)>0}catch{return false}});
  const rawVariants = fs.readFileSync(variantFile,'utf8');
  assert.ok(Number(JSON.parse(rawVariants).records[variantKey].schemes.dark)>0);
  assert.equal(rawVariants.includes('/icon-dark.svg'),false,'variants.json must not persist plaintext icon URL paths');
  assert.equal(fs.existsSync(path.join(profile,'site-icon-variants.json')),false,'legacy global variants file must not be written');
  await shell.loadFile(path.join(profile,'icons.html'));shell.showInactive();
  const js=code=>shell.webContents.executeJavaScript(code),results=[];
  for(const theme of ['light','dark','light']){
    nativeTheme.themeSource=theme;
    await js(`document.documentElement.dataset.theme='${theme}'; document.body.style.setProperty('background','${theme==='dark'?'#202020':'#fafafa'}','important'); document.body.style.setProperty('color','${theme==='dark'?'#ddd':'#252525'}','important')`);
    await wait(300);
    await until(()=>js("document.querySelectorAll('section img').length===20"));
    const rows=await js(`JSON.stringify([...document.querySelectorAll('section')].map(row=>({kind:row.dataset.kind,backing:[...row.querySelectorAll('[data-icon-backing]')].map(x=>x.dataset.iconBacking),src:row.querySelector('img').src})))`);
    const data=JSON.parse(rows);results.push({theme,rows:data.map(({src,...r})=>r)});
    for(const row of data){assert.equal(row.backing.length,4);assert.ok(row.backing.every(x=>x===String(theme==='dark'&&row.kind==='black')),JSON.stringify({theme,row}));}
    assert.ok(await js(`document.querySelector('[data-kind=variant] img').dataset.iconUrl.endsWith('${theme==='dark'?'icon-dark.svg':'icon-default.svg'}')`));
    fs.writeFileSync(path.join(profile,theme+'-four-surfaces.png'),(await shell.webContents.capturePage()).toPNG());
    for(const kind of ['black','white','opaque','color','variant']){
      const rect=await js(`(()=>{const r=document.querySelector('[data-kind="${kind}"]').getBoundingClientRect();return{x:Math.floor(r.x),y:Math.floor(r.y),width:Math.ceil(r.width),height:Math.ceil(r.height)}})()`);
      fs.writeFileSync(path.join(profile,theme+'-'+kind+'.png'),(await shell.webContents.capturePage(rect)).toPNG());
    }
  }
  // SPA changes and PNG variants use the same isolated DOM observer; broken
  // variants must decode-fail silently back to the original black icon.
  const page=webContents.getAllWebContents().find(w=>w.getURL()===base+'/variant');
  nativeTheme.themeSource='dark';await js("document.documentElement.dataset.theme='dark'");
  await page.executeJavaScript("document.querySelector('link[media]').href='/icon-dark.png'");
  await until(()=>js("document.querySelector('[data-kind=variant] .cbchrome-site-icon img')?.dataset.iconUrl.endsWith('icon-dark.png')"));
  fs.writeFileSync(path.join(profile,'dark-png-variant.png'),(await shell.webContents.capturePage()).toPNG());
  await page.executeJavaScript("document.querySelector('link[media]').href='/icon-broken.png'");
  await until(()=>js("document.querySelector('[data-kind=variant] .cbchrome-site-icon')?.dataset.iconBacking==='true'"));
  assert.equal(await js("/Not Found|not an image|internal error/.test(document.body.innerText)"),false);
  await page.executeJavaScript("document.querySelector('link[media]').href='/icon-dark.svg'");
  await until(()=>js("document.querySelector('[data-kind=variant] .cbchrome-site-icon img')?.dataset.iconUrl.endsWith('icon-dark.svg')"));
  const homeWindow=new BrowserWindow({show:false,width:700,height:600,webPreferences:{preload:path.join(root,'bridge/cobrowserWebApiPreload.js'),sandbox:true,contextIsolation:true}});
  const home=()=>homeWindow.webContents;
  home().ipc.handle('browser:homeBookmarks',(_e,action,payload)=>action==='icon'?require('../main/siteIconAssets').iconAsset(payload):{bookmarks:records});
  await homeWindow.loadFile(path.join(root,'bridge/cobrowser-home.html'));homeWindow.showInactive();
  for(const theme of ['light','dark']){
    nativeTheme.themeSource=theme;await wait(350);
    await until(()=>home().executeJavaScript("document.querySelectorAll('.bookmark img').length===5"));
    const data=await home().executeJavaScript("[...document.querySelectorAll('.bookmark')].map(x=>({id:x.dataset.id,backing:x.querySelector('.icon').dataset.iconBacking}))");
    console.log('home theme',theme,await home().executeJavaScript("JSON.stringify({dark:siteIconPresentation.dark(),mq:matchMedia('(prefers-color-scheme: dark)').matches,theme:document.documentElement.dataset.theme,rows:[...document.querySelectorAll('.bookmark')].map(x=>({id:x.dataset.id,backing:x.querySelector('.icon').dataset.iconBacking,src:x.querySelector('img')?.src.slice(0,100)}))})"));
    for(const row of data)assert.equal(row.backing,String(theme==='dark'&&row.id==='black'));
    fs.writeFileSync(path.join(profile,theme+'-newtab.png'),(await home().capturePage()).toPNG());
  }
  console.log(JSON.stringify({pass:true,profile,results}));homeWindow.destroy();browser.destroyAll();shell.destroy();server.close();app.exit(0);
}).catch(e=>{console.error(e);app.exit(1)});
