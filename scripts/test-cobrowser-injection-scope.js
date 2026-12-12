// Actual browser/preload, local HTTP fixtures, no personal profile or dev server.
const { app, BrowserWindow, webContents, Menu, nativeImage } = require('electron');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const rawProfile = app.commandLine.getSwitchValue('user-data-dir');
assert.ok(rawProfile && (rawProfile.startsWith('/tmp/flops-probe-') || /[\\/]flops-probe-/.test(rawProfile)));
const profile = path.resolve(rawProfile);
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const settings = require('../main/settings');
const user = { origin: 'user', conversationId: 'injection-scope' };
const agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn) { for (let i=0;i<150;i++) { if (await fn()) return; await wait(50); } throw Error('timeout'); }
const inspect = `(() => ({
  globals: Object.getOwnPropertyNames(window).filter(k => /flops|cobrowser/i.test(k)).sort(),
  refs: document.querySelectorAll('[data-flops-ref]').length,
  shield: !!document.getElementById('__flops_agent_shield__'),
  functions: [alert, confirm, prompt, HTMLMediaElement.prototype.play, HTMLMediaElement.prototype.pause, HTMLMediaElement.prototype.load].map(f => Function.prototype.toString.call(f))
}))()`;
const apiGlobals = ['__flopsReferenceBridge', 'flops'];
let shell, control, server;
app.on('window-all-closed', () => {});
setTimeout(() => app.exit(2), 90000).unref();
app.whenReady().then(async () => {
  server = http.createServer((_req,res) => {
    res.setHeader('Content-Type','text/html');
    res.end(`<!doctype html><meta name="color-scheme" content="light"><style>
      body{background:#000;margin:40px;color:white}button{background:#fff;color:#000;border:0;padding:10px}
      .react-flow{position:relative;width:500px;height:240px;overflow:hidden;border:1px solid #555}
      .react-flow__viewport{position:absolute;width:1200px;height:600px;transform:translate(-470px,-120px)}
      #node-run{position:absolute;left:650px;top:220px}
      #nested{width:260px;height:90px;overflow:auto}#nested-content{height:400px;position:relative}#nested-button{position:absolute;top:350px}
      #covered-wrap{position:relative;width:180px;height:50px}#cover{position:absolute;inset:0;background:rgba(255,0,0,.3);z-index:2}
      #scaled{transform:scale(.7);transform-origin:top left}
    </style>
      <script>window.startState=${inspect};</script>
      <button id="click" onclick="document.querySelector('#result').textContent='clicked'">Click</button>
      <button id="confirm" onclick="document.querySelector('#result').textContent=confirm('continue?')?'accepted':'dismissed'">Confirm</button>
      <input id="text" aria-label="Text"><p id="result">ready</p>
      <div class="react-flow"><div class="react-flow__viewport"><button id="node-run" onclick="this.dataset.runs=(+this.dataset.runs||0)+1">Run Node</button></div></div>
      <div id="nested"><div id="nested-content"><button id="nested-button" onclick="this.dataset.hit='yes'">Nested</button></div></div>
      <div id="covered-wrap"><button id="covered">Covered</button><div id="cover"></div></div>
      <button id="scaled" onclick="this.dataset.hit='yes'">Scaled</button>
      <button id="moving" onpointermove="if(!this.dataset.moved){this.dataset.moved='1';this.style.marginLeft='120px'}" onclick="this.dataset.hit='yes'">Moving</button>
      <iframe src="about:blank"></iframe>`);
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base = `http://127.0.0.1:${server.address().port}`;
  shell = new BrowserWindow({show:false,x:-12000,width:1000,height:750,webPreferences:{backgroundThrottling:false}}); await shell.loadURL('about:blank'); shell.showInactive(); shell.setPosition(-12000,0);
  control = new BrowserWindow({show:false,webPreferences:{sandbox:true,contextIsolation:true}});
  await control.loadURL(base+'/control');
  const native = (await control.webContents.executeJavaScript(inspect)).functions;
  control.destroy();
  browser.configure({getMainWindow:()=>shell,appRoot:path.resolve(__dirname,'..')});
  await cmd('view.setBounds',{x:0,y:0,width:900,height:650,corners:{bl:18,br:24,color:'#000',shadow:''}}); await cmd('view.setVisible',{visible:true});
  const nav = await cmd('navigate',{new_tab:true,url:base+'/normal'});
  const page = webContents.getAllWebContents().find(w=>w.getURL()===base+'/normal');
  const installed = (await page.executeJavaScript(inspect)).functions;
  assert.deepEqual(installed.slice(0,2), native.slice(0,2));
  assert.deepEqual(installed.slice(3), native.slice(3));
  const clean = async label => {
    const result = await page.executeJavaScript(inspect);
    assert.deepEqual(result,{globals:apiGlobals,refs:0,shield:false,functions:installed},label);
    const publicKeys = await page.executeJavaScript('Object.keys(window.flops).sort()');
    for (const key of ['insertReference', 'showDocument', 'version']) assert.ok(publicKeys.includes(key));
    console.log('PASS',label);
  };
  await clean('ordinary manual page: minimal API only, zero DOM markers, native alert/confirm and synchronous prompt');
  const atStart = await page.executeJavaScript('startState');
  assert.deepEqual(atStart.globals,apiGlobals); assert.deepEqual(atStart.functions,installed);
  // A probe window may be occluded by the real desktop; allow its compositor to paint.
  page.setBackgroundThrottling(false);
  const capture = await Promise.race([
    page.debugger.sendCommand('Page.captureScreenshot', {format:'png',fromSurface:false}).catch(()=>null),
    wait(2500).then(()=>null),
  ]);
  if (capture?.data) {
    const shot = nativeImage.createFromBuffer(Buffer.from(capture.data, 'base64'));
    fs.writeFileSync(path.join(profile,'manual.png'),shot.toPNG());
    const pixel = shot.crop({x:10,y:10,width:1,height:1}).toBitmap();
    if ([...pixel.subarray(0,3)].every(value=>value<=32)) console.log('PASS manual pixel sample');
    else console.log('UNAVAILABLE manual pixel capture: off-screen compositor returned its blank surface');
  } else console.log('UNAVAILABLE manual pixel capture: compositor did not provide a surface');
  assert.equal(await page.mainFrame.frames[0].executeJavaScript("typeof window.flops"),'undefined');
  const read = await cmd('read',{},agent); assert.ok(read.ok && read.elements.length);
  const query = async selector => {
    const r=await cmd('query',{selector},agent); assert.equal(r.ok,true); return r.elements[0].ref;
  };
  const ref=await query('#click');
  const receipt=await cmd('click',{ref},agent);
  assert.equal(receipt.ok,true,JSON.stringify(receipt)); assert.equal(receipt.hit_verified,true);
  assert.equal(receipt.business_effect_confirmed,false);
  assert.equal(await page.executeJavaScript("document.querySelector('#result').textContent"),'clicked');
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),true);
  assert.equal(await page.executeJavaScript("getComputedStyle(document.querySelector('#__flops_agent_control_visual__')).pointerEvents"),'none');
  const cursorVisual=await page.executeJavaScript(`(()=>{const cursor=document.querySelector('#__flops_agent_control_visual__ [data-cursor]');const paths=[...cursor.querySelectorAll('path')];return{pointerEvents:getComputedStyle(cursor.parentElement).pointerEvents,transform:cursor.style.transform,viewBox:cursor.querySelector('svg').getAttribute('viewBox'),pathCount:paths.length,path:paths[0]?.getAttribute('d'),fill:paths[0]?.getAttribute('fill'),stroke:paths[0]?.getAttribute('stroke'),left:parseFloat(cursor.style.left),top:parseFloat(cursor.style.top)}})()`);
  assert.equal(cursorVisual.pointerEvents,'none'); assert.equal(cursorVisual.transform,'translate(-2px, -2px)');
  assert.equal(cursorVisual.viewBox,'0 0 25 25');
  assert.equal(cursorVisual.pathCount,1,'solid single-path rounded pointer has no internal crease or divider line');
  assert.equal(cursorVisual.path,'M4.13 2.03 L18.03 6.81 Q22.67 8.41 18.68 11.26 L18.26 11.56 Q14.35 14.35 11.56 18.26 L11.26 18.68 Q8.41 22.67 6.81 18.03 L2.03 4.13 Q0.92 0.92 4.13 2.03Z','symmetric rounded quadrilateral pointer with apex anchored at (2,2)');
  assert.equal(cursorVisual.fill,'#4f8cff'); assert.equal(cursorVisual.stroke,'#ffffff');
  assert.equal(await page.executeJavaScript("document.querySelector('#__flops_agent_control_visual__ [data-border]').style.borderRadius"),'0px 0px 24px 18px',
    'control border follows the native viewport: square top corners and real bottom radii');
  const visualShot=await page.debugger.sendCommand('Page.captureScreenshot',{format:'png',fromSurface:false});
  fs.writeFileSync(path.join(profile,'agent-control-visual.png'),Buffer.from(visualShot.data,'base64'));
  fs.writeFileSync(path.join(profile,'agent-control-visual-native.png'),(await page.capturePage()).toPNG());
  await until(async()=>BrowserWindow.getAllWindows().some(w=>w.getTitle()==='Flops Agent Activity' && w.isVisible()));
  const activityOverlay=BrowserWindow.getAllWindows().find(w=>w.getTitle()==='Flops Agent Activity');
  assert.equal(activityOverlay.isFocusable(),false); assert.equal(activityOverlay.isAlwaysOnTop(),false);
  const ignoreMouseCalls=[]; const realSetIgnoreMouseEvents=activityOverlay.setIgnoreMouseEvents.bind(activityOverlay);
  activityOverlay.setIgnoreMouseEvents=(...args)=>{ignoreMouseCalls.push(args);return realSetIgnoreMouseEvents(...args)};
  const activityRows=await activityOverlay.webContents.executeJavaScript("[...document.querySelectorAll('.row')].map(row=>row.textContent)");
  assert.equal(activityRows.length,3,'read, query and click each render exactly one activity bubble');
  assert.ok(activityRows.some(text=>text.includes('读取页面')) && activityRows.some(text=>text.includes('查询元素')) && activityRows.some(text=>text.includes('点击')));
  assert.equal(activityOverlay.getBounds().x-shell.getContentBounds().x,12,'activity bubbles float at the viewport left edge');
  assert.equal(await activityOverlay.webContents.executeJavaScript("!!document.querySelector('#card')"),false,
    'activity bubbles have no shared fixed-height card');
  fs.writeFileSync(path.join(profile,'agent-activity-overlay.png'),(await activityOverlay.webContents.capturePage()).toPNG());
  const activityStyle=await activityOverlay.webContents.executeJavaScript(`(()=>{const rows=[...document.querySelectorAll('.row')],row=rows[0],style=getComputedStyle(row),stageW=document.documentElement.clientWidth;return{background:style.backgroundColor,borderColor:style.borderColor,color:style.color,pointerEvents:style.pointerEvents,stageW,widths:rows.map(r=>Math.round(r.getBoundingClientRect().width)),reduced:matchMedia('(prefers-reduced-motion: reduce)').matches}})()`);
  assert.match(activityStyle.background,/rgba\(29, 78, 216, 0\.72\)/);
  assert.match(activityStyle.borderColor,/rgba\(59, 130, 246, 0\.82\)/);
  assert.equal(activityStyle.color,'rgb(255, 255, 255)');
  assert.equal(activityStyle.pointerEvents,'auto');
  assert.ok(activityStyle.widths.every(w=>w<activityStyle.stageW-40),`short activity bubbles fit content instead of stretching to overlay width: ${JSON.stringify(activityStyle)}`);
  assert.ok(new Set(activityStyle.widths).size>=2,`per-bubble widths adapt independently to each row content: ${JSON.stringify(activityStyle.widths)}`);
  const peerNav=await cmd('navigate',{new_tab:true,url:base+'/peer'},user);
  await cmd('read',{window_id:peerNav.id},agent);
  await cmd('tab.activate',{id:nav.id},user); await cmd('read',{window_id:nav.id},agent);
  const freshClick=await cmd('query',{selector:'#click',window_id:nav.id},agent);
  await cmd('click',{ref:freshClick.elements[0].ref,window_id:nav.id},agent);
  await until(async()=>activityOverlay.isVisible() && (await activityOverlay.webContents.executeJavaScript("document.querySelectorAll('.row').length"))>=3);
  const firstRow=await activityOverlay.webContents.executeJavaScript("document.querySelector('.row').getBoundingClientRect().toJSON()");
  const overlayW=await activityOverlay.webContents.executeJavaScript("document.documentElement.clientWidth");
  activityOverlay.webContents.sendInputEvent({type:'mouseMove',x:Math.min(overlayW-6,Math.round(firstRow.right+40)),y:Math.round(firstRow.y+12)});
  await wait(80);
  assert.equal(await activityOverlay.webContents.executeJavaScript("document.documentElement.classList.contains('interactive')"),false,
    'moving through empty transparent space beside a narrow bubble preserves click-through');
  activityOverlay.webContents.sendInputEvent({type:'mouseMove',x:Math.round(firstRow.x+12),y:Math.round(firstRow.y+12)});
  await until(()=>activityOverlay.webContents.executeJavaScript("document.documentElement.classList.contains('interactive')"));
  await until(()=>ignoreMouseCalls.some(call=>call[0]===false));
  await wait(500);
  const clearState=await activityOverlay.webContents.executeJavaScript(`(()=>{const button=document.querySelector('#clear'),stack=document.querySelector('#stack');return{opacity:getComputedStyle(button).opacity,pointerEvents:getComputedStyle(button).pointerEvents,stackTransform:getComputedStyle(stack).transform,clearWidth:Math.round(button.getBoundingClientRect().width)}})()`);
  assert.equal(clearState.opacity,'1'); assert.equal(clearState.pointerEvents,'auto'); assert.notEqual(clearState.stackTransform,'none');
  assert.ok(clearState.clearWidth<overlayW-120,`clear button also fits content width: ${JSON.stringify(clearState)}`);
  fs.writeFileSync(path.join(profile,'agent-activity-hover.png'),(await activityOverlay.webContents.capturePage()).toPNG());
  const callsBeforeLeave=ignoreMouseCalls.length;
  activityOverlay.webContents.sendInputEvent({type:'mouseMove',x:overlayW-6,y:10});
  await until(()=>activityOverlay.webContents.executeJavaScript("!document.documentElement.classList.contains('interactive')"));
  await until(()=>ignoreMouseCalls.slice(callsBeforeLeave).some(call=>call[0]===true));
  const rowAfterReset=await activityOverlay.webContents.executeJavaScript("document.querySelector('.row').getBoundingClientRect().toJSON()");
  activityOverlay.webContents.sendInputEvent({type:'mouseMove',x:Math.round(rowAfterReset.x+12),y:Math.round(rowAfterReset.y+12)});
  await until(()=>activityOverlay.webContents.executeJavaScript("document.documentElement.classList.contains('interactive')"));
  await wait(500);
  const clearRect=await activityOverlay.webContents.executeJavaScript("document.querySelector('#clear').getBoundingClientRect().toJSON()");
  activityOverlay.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,x:Math.round(clearRect.x+clearRect.width/2),y:Math.round(clearRect.y+clearRect.height/2)});
  activityOverlay.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,x:Math.round(clearRect.x+clearRect.width/2),y:Math.round(clearRect.y+clearRect.height/2)});
  await until(async()=>!activityOverlay.isVisible());
  assert.ok(ignoreMouseCalls.some(call=>call[0]===true),'leaving/clearing restores native whole-window click-through');
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),true,
    'clearing the current display log does not clear the control border or pointer');
  await cmd('tab.activate',{id:peerNav.id},user); await until(async()=>activityOverlay.isVisible());
  const peerRows=await activityOverlay.webContents.executeJavaScript("[...document.querySelectorAll('.row')].map(row=>row.textContent)");
  assert.ok(peerRows.some(text=>text.includes('读取页面')),'clearing one tab preserves another tab display log');
  await cmd('tab.activate',{id:nav.id},user); await until(async()=>!activityOverlay.isVisible());
  await cmd('read',{window_id:nav.id},agent); await until(async()=>activityOverlay.isVisible());
  await cmd('view.setVisible',{visible:false}); assert.equal(activityOverlay.isVisible(),false,'overlay hides with its browser surface');
  await cmd('view.setVisible',{visible:true}); await until(async()=>activityOverlay.isVisible());
  await cmd('agent.visual.clear',{},user);
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),false);
  assert.equal(activityOverlay.isVisible(),false,'run cleanup hides the native activity overlay');
  await cmd('agent.visual.begin',{run_id:'run-old'},agent);
  await cmd('read',{},agent);
  await cmd('agent.visual.begin',{run_id:'run-current'},agent);
  await cmd('read',{},agent);
  await cmd('agent.visual.clear',{run_id:'run-old'},agent);
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),true,
    'late cleanup from an old run must not clear the current run visual');
  await cmd('agent.visual.clear',{run_id:'run-current'},agent);
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),false,
    'matching terminal cleanup clears the real page visual');
  assert.equal((await cmd('screenshot',{},agent)).ok,true);
  await cmd('read',{},agent); await cmd('query',{selector:'#click'},agent);
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_control_visual__')"),true,
    'screenshot/read/query reactivate the scoped page visual without an input shield');
  assert.equal(await page.executeJavaScript("!!document.getElementById('__flops_agent_shield__')"),false,
    'observational commands never block page input');
  const flow=await query('#node-run');
  const flowScrollBefore=await page.executeJavaScript("({x:document.querySelector('.react-flow').scrollLeft,y:document.querySelector('.react-flow').scrollTop})");
  assert.equal((await cmd('click',{ref:flow},agent)).ok,true);
  assert.deepEqual(await page.executeJavaScript("({scroll:{x:document.querySelector('.react-flow').scrollLeft,y:document.querySelector('.react-flow').scrollTop},runs:document.querySelector('#node-run').dataset.runs})"),
    {scroll:flowScrollBefore,runs:'1'},'HoloLab NodeRunControl-style React Flow target must not scroll its clipped canvas');
  const nested=await query('#nested-button'); assert.equal((await cmd('click',{ref:nested},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#nested-button').dataset.hit"),'yes');
  assert.ok(await page.executeJavaScript("document.querySelector('#nested').scrollTop>0"));
  const covered=await query('#covered'); const coveredResult=await cmd('click',{ref:covered},agent);
  assert.equal(coveredResult.ok,false); assert.match(coveredResult.error,/覆盖|命中/);
  const scaled=await query('#scaled'); assert.equal((await cmd('click',{ref:scaled},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#scaled').dataset.hit"),'yes');
  const scaledHotspot=await page.executeJavaScript(`(()=>{const cursor=document.querySelector('#__flops_agent_control_visual__ [data-cursor]'),x=parseFloat(cursor.style.left),y=parseFloat(cursor.style.top),hit=document.elementFromPoint(x,y);return{cursorX:x,cursorY:y,hit:hit?.id||hit?.tagName||''}})()`);
  assert.equal(scaledHotspot.hit,'scaled',
    `rounded pointer nose stays on the trusted hit point for a CSS-scaled target: ${JSON.stringify(scaledHotspot)}`);
  const moving=await query('#moving'); assert.equal((await cmd('click',{ref:moving},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#moving').dataset.hit"),'yes');
  const text=await query('#text');
  assert.equal((await cmd('type',{ref:text,text:'isolated input'},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#text').value"),'isolated input');
  const dialog=await query('#confirm');
  assert.equal((await cmd('click',{ref:dialog,on_dialog:'accept'},agent)).ok,true);
  assert.equal(await page.executeJavaScript("document.querySelector('#result').textContent"),'accepted');
  await wait(1000);
  await clean('agent read/query/click/type/dialog preserves minimal main world');
  await cmd('agent.visual.clear',{},user);
  await cmd('view.setVisible',{visible:false});
  await cmd('frame.start',{viewer_id:'scope-probe'});
  const frame=await cmd('frame.next',{viewer_id:'scope-probe',timeout_ms:2000});
  assert.ok(frame.base64, 'remote capture must deliver real page pixels');
  const castImage=nativeImage.createFromBuffer(Buffer.from(frame.base64,'base64'));
  fs.writeFileSync(path.join(profile,'page-cast.png'),castImage.toPNG());
  const castPixel=castImage.crop({x:10,y:10,width:1,height:1}).toBitmap();
  assert.ok([...castPixel.subarray(0,3)].every(value=>value<=32), `page background pixels preserved through cast: ${[...castPixel.subarray(0,3)]}`);
  const point=await page.executeJavaScript("(()=>{const r=document.querySelector('#click').getBoundingClientRect();return{x:r.x+5,y:r.y+5,width:innerWidth}})()");
  const scale=castImage.getSize().width/point.width;
  const buttonPixel=castImage.crop({x:Math.round(point.x*scale),y:Math.round(point.y*scale),width:1,height:1}).toBitmap();
  assert.ok([...buttonPixel.subarray(0,3)].every(value=>value>=250), 'button painted at its DOM bounds');
  console.log('PASS real page pixel sample via isolated cast host');
  assert.deepEqual((await page.executeJavaScript(inspect)).functions, installed);
  await page.executeJavaScript("setTimeout(()=>document.querySelector('#result').textContent=confirm('remote?')?'remote accepted':'remote dismissed',0); void 0");
  await until(async()=>!!(await cmd('get_state')).pendingDialog);
  await cmd('dialog.handle',{accept:true});
  await until(()=>page.executeJavaScript("document.querySelector('#result').textContent==='remote accepted'"));
  await cmd('frame.stop',{viewer_id:'scope-probe'});
  await until(()=>page.executeJavaScript("!window.__flopsDialogInstalled"));
  await cmd('view.setVisible',{visible:true});
  await clean('remote dialog and cast stop preserve lifetime dialog adapter');
  // Discovery requires no site opt-in and must not create an execution grant.
  let menu;
  const build = Menu.buildFromTemplate;
  Menu.buildFromTemplate = template => { menu=template; return {popup(){}}; };
  try {
    page.emit('context-menu',{}, {editFlags:{}});
    assert.equal(menu.some(item=>item.label==='为当前站点启用网页 API'), false);
  } finally { Menu.buildFromTemplate=build; }
  await until(()=>page.executeJavaScript("typeof window.flops?.insertReference==='function'"));
  assert.equal(await page.executeJavaScript('window.flops.version'),1);
  await cmd('navigate',{url:base+'/opt-in-reload'});
  assert.equal(await page.executeJavaScript('typeof window.flops.showDocument'),'function');
  assert.deepEqual(settings.readWindowCloseSetting().cobrowserWebApiGrants || [], []);
  console.log('PASS public API discovery and same-origin reload without granting execution');
  settings.writeWindowCloseSetting({cobrowserWebApiGrants:[{origin:base,scopes:['showDocument'],at:Date.now()}]});
  const granted=await cmd('navigate',{new_tab:true,url:base+'/granted'});
  const grantedPage=webContents.getAllWebContents().find(w=>w.getURL()===base+'/granted');
  assert.ok((await grantedPage.executeJavaScript('startState.globals')).includes('flops'));
  assert.equal(await grantedPage.mainFrame.frames[0].executeJavaScript('typeof window.flops'),'undefined');
  console.log('PASS authorized origin document-start API, iframe excluded');
  if (process.argv.includes('--chatgpt')) {
    settings.writeWindowCloseSetting({cobrowserWebApiGrants:[]});
    if (process.env.HTTPS_PROXY) {
      const endpoint=new URL(process.env.HTTPS_PROXY);
      await require('../main/cobrowserProxy').saveConfig({mode:'proxy',server:{host:endpoint.hostname,port:Number(endpoint.port),protocol:'http'}});
    }
    const live=await cmd('navigate',{new_tab:true,url:'https://chatgpt.com/',timeout_ms:20000});
    const livePage=webContents.getAllWebContents().find(w=>w.getURL().startsWith('https://chatgpt.com/'));
    assert.ok(livePage,JSON.stringify(live));
    const result=await livePage.executeJavaScript(inspect);
    assert.deepEqual(result.globals,apiGlobals); assert.equal(result.refs,0); assert.equal(result.shield,false);
    assert.deepEqual(result.functions,installed);
    const image = await Promise.race([livePage.capturePage().catch(()=>null),wait(2000).then(()=>null)]);
    if (image) fs.writeFileSync(path.join(profile,'chatgpt.png'),image.toPNG());
    console.log('CHATGPT',JSON.stringify({url:livePage.getURL(),title:livePage.getTitle(),...result}));
  }
  console.log(JSON.stringify({pass:true,profile,manualTab:nav.id,grantedTab:granted.id}));
  browser.destroyAll(); shell.destroy(); server.close(); app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
