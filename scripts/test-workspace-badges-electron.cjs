const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  {
    spawnSync
  } = require('child_process');
const root = path.resolve(__dirname, '..'),
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-badges-')),
  art = path.join(root, 'artifacts/workspace-badges');
fs.mkdirSync(art, {
  recursive: true
});
// Exercise the production capture handler, including modifier and numeric dispatch.
const panelSource = fs.readFileSync(path.join(root, 'src/components/ChatConversationPanel.jsx'), 'utf8');
const modifierGuard = panelSource.indexOf('if (!isWorkspaceNavModifier(e)) return;');
const handlerStart = panelSource.lastIndexOf('    const onKey = (e) => {', modifierGuard);
const handlerEnd = panelSource.indexOf('    window.addEventListener("keydown", onKey, true);', modifierGuard);
const workspaceKeyHandler = panelSource.slice(handlerStart, handlerEnd);
fs.writeFileSync(path.join(out, 'entry.js'), `
import {mountWorkspaceTabBadges} from ${JSON.stringify(path.join(root, 'src/utils/workspaceTabBadges.js'))};
import {workspaceFlatTabs,planFlatTabStep,planFlatTabJump,planWorkspaceModeStep} from ${JSON.stringify(path.join(root, 'src/utils/workspaceFlatTabs.js'))};
import {isWorkspaceNavModifier,parseNavDigit} from ${JSON.stringify(path.join(root, 'src/utils/navModifiers.js'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
import ${JSON.stringify(path.join(root, 'src/cowriter-desktop.css'))};
import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};
const attrs={coplanner:'data-coplanner-tab',cowriter:'data-cowriter-doc-tab',cocoder:'data-cocoder-tab',cobrowser:'data-cobrowser-tab'};
const state={activeModes:Object.keys(attrs),mode:'coplanner'};
Object.keys(attrs).forEach((m,i)=>state[m]={ids:[m+'-a',m+'-b'],activeId:m+'-a'});
const bar=document.createElement('div');bar.className='cowriter-doc-tabs';bar.style.cssText='margin:100px 60px;width:250px';document.body.append(bar);
window.renderMode=(mode)=>{state.mode=mode;bar.innerHTML='<div class="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing" style="width:250px"><div class="cowriter-doc-tabs-track" style="width:450px;display:flex"></div></div>';const track=bar.firstChild.firstChild;state[mode].ids.forEach((id,i)=>{const tab=document.createElement('div');tab.className='cowriter-doc-tab-segment'+(i?'':' cowriter-doc-tab-segment--active');tab.setAttribute(attrs[mode],id);tab.style.cssText='flex:none;width:'+ (i?50:210)+'px;height:30px';tab.textContent=i?'◆':mode;track.append(tab)});};
window.focusTab=tab=>{if(!tab)return;state.mode=tab.mode;state[tab.mode].activeId=tab.id;window.renderMode(tab.mode)};
const isActiveRef={current:true};
const stepWorkspaceFlatTab=(delta,axis='tab')=>{const result=(axis==='mode'?planWorkspaceModeStep:planFlatTabStep)(state,delta);window.focusTab(result.tab);return result.handled};
const jumpWorkspaceFlatTab=n=>{const result=planFlatTabJump(state,n);window.focusTab(result.tab);return result.handled};
${workspaceKeyHandler}
window.addEventListener('keydown',onKey,true);
window.badges=mountWorkspaceTabBadges(()=>state);window.state=state;window.flat=()=>workspaceFlatTabs(state);window.jump=n=>planFlatTabJump({...state,mode:'default'},n);window.renderMode('coplanner');window.badges.setVisible(true);
`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><body><script src="bundle.js"></script>');
const extendedChecks = `
// Native Electron input through the production renderer handler.
for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';Object.keys(window.state).forEach(m=>{if(window.state[m]?.ids)window.state[m]={ids:[m+"-a",m+"-b",m+"-c"],activeId:m+"-c"}});window.renderMode("coplanner")');
  const modes=['coplanner','cowriter','cocoder','cobrowser'];
  for (const key of ['Down','Up']) {
    for(let i=0;i<4;i++) {
      win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers:['control','alt']});
      await tick();
      const index=key==='Down'?Math.min(i+1,3):Math.max(2-i,0);
      assert.equal(await run('window.state.mode'),modes[index]);
      assert.equal(await run('window.state[window.state.mode].activeId'),modes[index]+'-c');
    }
  }
  // Missing memory and empty mode; skip unopened modes.
  await run('window.state.activeModes=["coplanner","cocoder"];window.state.cocoder={ids:["first","second"],activeId:null};window.renderMode("coplanner")');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['control','alt']});await tick();
  assert.equal(await run('window.state.mode'),'cocoder');assert.equal(await run('window.state.cocoder.activeId'),'first');
  await run('window.state.cocoder={ids:[],activeId:null};window.renderMode("coplanner")');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:['control','alt']});await tick();
  assert.equal(await run('window.state.mode'),'cocoder');
  await run('window.state.activeModes=["coplanner","cowriter","cocoder","cobrowser"];Object.keys(window.state).forEach(m=>{if(window.state[m]?.ids)window.state[m]={ids:[m+"-a",m+"-b"],activeId:m+"-a"}})');
}

for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.state.coplanner.ids=["one","two","three","four"];window.state.coplanner.activeId="three";window.renderMode("coplanner");document.querySelector(".cowriter-doc-tabs").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelectorAll(".cowriter-doc-tab-segment").forEach(t=>t.style.width="140px")');
  await tick();
  const metrics = await run('(() => {const badges=[...document.querySelectorAll(".workspace-tab-cmd-badge-layer > span")];const combined=badges.find(b=>b.dataset.direction);const arrow=combined.querySelector(".workspace-tab-cmd-arrow");const divider=getComputedStyle(arrow,"::before");const result={content:divider.content,width:divider.width,height:divider.height,opacity:divider.opacity};result.after=badges.map(b=>b.getBoundingClientRect().toJSON());const override=document.createElement("style");override.textContent=".workspace-tab-cmd-arrow::before {content:none !important}";document.head.append(override);result.baseline=badges.map(b=>b.getBoundingClientRect().toJSON());override.remove();result.numberOnly=badges.filter(b=>!b.dataset.direction).every(b=>!b.querySelector(".workspace-tab-cmd-arrow"));const lone=combined.cloneNode(true);lone.firstElementChild.remove();combined.parentElement.append(lone);result.arrowOnly=getComputedStyle(lone.firstElementChild,"::before").content;lone.remove();return result})()');
  assert.equal(metrics.content,'""'); assert.equal(metrics.width,'1px'); assert.equal(metrics.height,'7px');
  assert.equal(metrics.opacity,'0.5'); assert.deepEqual(metrics.after,metrics.baseline);
  assert(metrics.numberOnly); assert.equal(metrics.arrowOnly,'none');
  fs.writeFileSync(${JSON.stringify(art)}+'/separator-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
}
for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme));
  for (const mode of ['coplanner','cowriter','cocoder','cobrowser']) {
    await run('Object.values(window.state).forEach(v=>{if(v&&v.ids){v.ids=v.ids.slice(0,2);v.activeId=v.ids[0]}});window.state['+JSON.stringify(mode)+'].ids=Array.from({length:12},(_,i)=>"tab-"+i);window.state['+JSON.stringify(mode)+'].activeId="tab-8";window.renderMode('+JSON.stringify(mode)+');document.querySelector(".cowriter-doc-tabs").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=310');
    await tick();
    const result = await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),b=>({number:b.dataset.number,direction:b.dataset.direction,rect:b.getBoundingClientRect().toJSON(),svg:!!b.querySelector("svg")}))');
    assert(result.every(b=>!b.number||Number(b.number)<=9), '超过 9 的格子不该有数字角标');
    assert.equal(result.filter(b=>b.direction==='left').length,1);
    assert.equal(result.filter(b=>b.direction==='right').length,1);
    assert(result.filter(b=>b.direction).every(b=>b.svg && b.rect.width<=32));
    fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-extended-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    const before = await run('window.state['+JSON.stringify(mode)+'].activeId');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Right',modifiers:['control','alt']});
    await tick();
    assert.equal(await run('window.state['+JSON.stringify(mode)+'].activeId'),'tab-9');
    // 数字键仍只认物理 1-9，超过 9 没有任何快捷键能到：这里验证 1-9 直达本身不受影响。
    const first = await run('window.flat()[0]');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'1',modifiers:['control','alt']});
    await tick();
    assert.equal(await run('window.state.mode'), first.mode);
    assert.equal(await run('window.state[window.state.mode].activeId'), first.id);
  }
}
`;
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app,BrowserWindow}=require('electron'),fs=require('fs'),assert=require('assert/strict');app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{const win=new BrowserWindow({show:true,width:800,height:400,webPreferences:{backgroundThrottling:false}});await win.loadFile(${JSON.stringify(path.join(out, 'index.html'))});const run=s=>win.webContents.executeJavaScript(s);const tick=()=>run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
try{for(const theme of ['light','dark']){await run('document.documentElement.dataset.theme='+JSON.stringify(theme));for(let round=0;round<3;round++)for(const mode of ['coplanner','cowriter','cocoder','cobrowser']){await run('window.renderMode('+JSON.stringify(mode)+')');await tick();const before=await run('(()=>{const b=document.querySelector(".workspace-tab-cmd-badge-layer span"),t=document.querySelector("[data-'+(mode==='cowriter'?'cowriter-doc':mode==='cocoder'?'cocoder':mode==='cobrowser'?'cobrowser':'coplanner')+'-tab]");return {text:b.textContent,b:b.getBoundingClientRect().toJSON(),t:t.getBoundingClientRect().toJSON(),flat:window.flat(),jump:window.jump(Number(b.textContent))}})()');assert.equal(before.jump.tab.id,before.flat[Number(before.text)-1].id);assert.equal(before.text,String(['coplanner','cowriter','cocoder','cobrowser'].indexOf(mode)*2+1));assert.equal(before.b.bottom,before.t.bottom+3);await run('document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=100');await tick();const after=await run('document.querySelector(".workspace-tab-cmd-badge-layer span").getBoundingClientRect().right');assert(after<before.b.right);if(round===2){fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG())}}}await run('(()=>{for(let n=1;n<=8;n++){const jump=window.jump(n);if(jump.tab.key!==window.flat()[n-1].key)throw Error("digit mismatch")}window.state.cobrowser.ids.push("ninth","tenth");window.renderMode("cobrowser");document.querySelector(".cowriter-doc-tabs").style.width="650px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="650px";})()');await tick();assert((await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),e=>Number(e.dataset.number||0))')).every(n=>n<=9));${extendedChecks}
await run('window.badges.setVisible(false)');assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);console.log('PASS: four modes, two themes, repeated switching, scrolling, protrusion and cleanup');app.exit(0)}catch(e){console.error(e);app.exit(1)}});
`);
require('webpack')({
  mode: 'development',
  entry: path.join(out, 'entry.js'),
  output: {
    path: out,
    filename: 'bundle.js'
  },
  resolve: {
    modules: [path.join(root, 'node_modules')]
  },
  resolveLoader: {
    modules: [path.join(root, 'node_modules')]
  },
  module: {
    rules: [{
      test: /\.css$/,
      use: ['style-loader', 'css-loader']
    }]
  },
  devtool: false
}, (e, s) => {
  if (e || s.hasErrors()) {
    console.error(e || s.toString());
    process.exitCode = 1;
    return;
  }
  const env = {
    ...process.env
  };
  delete env.ELECTRON_RUN_AS_NODE;
  process.exitCode = spawnSync(require('electron'), [path.join(out, 'electron.cjs'), '--user-data-dir=' + out], {
    env,
    stdio: 'inherit'
  }).status ?? 1;
});
