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
fs.writeFileSync(path.join(out, 'entry.js'), `
import {mountWorkspaceTabBadges} from ${JSON.stringify(path.join(root, 'src/utils/workspaceTabBadges.js'))};
import {createWorkspaceNumberInput} from ${JSON.stringify(path.join(root, 'src/utils/navModifiers.js'))};
import {workspaceFlatTabs,planFlatTabStep,planFlatTabJump} from ${JSON.stringify(path.join(root, 'src/utils/workspaceFlatTabs.js'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
import ${JSON.stringify(path.join(root, 'src/cowriter-desktop.css'))};
import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};
const attrs={coplanner:'data-coplanner-tab',cowriter:'data-cowriter-doc-tab',cocoder:'data-cocoder-tab',cobrowser:'data-cobrowser-tab'};
const state={activeModes:Object.keys(attrs),mode:'coplanner'};
Object.keys(attrs).forEach((m,i)=>state[m]={ids:[m+'-a',m+'-b'],activeId:m+'-a'});
const bar=document.createElement('div');bar.className='cowriter-doc-tabs';bar.style.cssText='margin:100px 60px;width:250px';document.body.append(bar);
window.renderMode=(mode)=>{state.mode=mode;bar.innerHTML='<div class="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing" style="width:250px"><div class="cowriter-doc-tabs-track" style="width:450px;display:flex"></div></div>';const track=bar.firstChild.firstChild;state[mode].ids.forEach((id,i)=>{const tab=document.createElement('div');tab.className='cowriter-doc-tab-segment'+(i?'':' cowriter-doc-tab-segment--active');tab.setAttribute(attrs[mode],id);tab.style.cssText='flex:none;width:'+ (i?50:210)+'px;height:30px';tab.textContent=i?'◆':mode;track.append(tab)});};
window.focusTab=tab=>{if(!tab)return;state.mode=tab.mode;state[tab.mode].activeId=tab.id;window.renderMode(tab.mode)};
const input=createWorkspaceNumberInput(n=>window.focusTab(planFlatTabJump(state,n).tab));
window.addEventListener('keydown',e=>{if(!e.ctrlKey||!e.altKey){input.reset();return}if(input.handle(e))return;if(e.key==='ArrowLeft'||e.key==='ArrowRight')window.focusTab(planFlatTabStep(state,e.key==='ArrowLeft'?-1:1).tab)});
window.addEventListener('keyup',e=>{if(!e.ctrlKey||!e.altKey)input.reset()});
window.badges=mountWorkspaceTabBadges(()=>state);window.state=state;window.flat=()=>workspaceFlatTabs(state);window.jump=n=>planFlatTabJump({...state,mode:'default'},n);window.renderMode('coplanner');window.badges.setVisible(true);
`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><body><script src="bundle.js"></script>');
const extendedChecks = `
for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme));
  for (const mode of ['coplanner','cowriter','cocoder','cobrowser']) {
    await run('Object.values(window.state).forEach(v=>{if(v&&v.ids){v.ids=v.ids.slice(0,2);v.activeId=v.ids[0]}});window.state['+JSON.stringify(mode)+'].ids=Array.from({length:12},(_,i)=>"tab-"+i);window.state['+JSON.stringify(mode)+'].activeId="tab-8";window.renderMode('+JSON.stringify(mode)+');document.querySelector(".cowriter-doc-tabs").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=310');
    await tick();
    const result = await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),b=>({number:Number(b.dataset.number),direction:b.dataset.direction,rect:b.getBoundingClientRect().toJSON(),svg:!!b.querySelector("svg")}))');
    assert(result.some(b=>b.number>9));
    assert.equal(result.filter(b=>b.direction==='left').length,1);
    assert.equal(result.filter(b=>b.direction==='right').length,1);
    assert(result.filter(b=>b.direction).every(b=>b.svg && b.rect.width<=32));
    fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-extended-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    const before = await run('window.state['+JSON.stringify(mode)+'].activeId');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Right',modifiers:['control','alt']});
    await tick();
    assert.equal(await run('window.state['+JSON.stringify(mode)+'].activeId'),'tab-9');
    const target = ['coplanner','cowriter','cocoder','cobrowser'].indexOf(mode)*2+12;
    for(const key of ['0',...String(target),'Return']) win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers:['control','alt']});
    await tick();
    assert.equal(await run('window.state['+JSON.stringify(mode)+'].activeId'),'tab-11');
  }
}
`;
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app,BrowserWindow}=require('electron'),fs=require('fs'),assert=require('assert/strict');app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{const win=new BrowserWindow({show:true,width:800,height:400,webPreferences:{backgroundThrottling:false}});await win.loadFile(${JSON.stringify(path.join(out, 'index.html'))});const run=s=>win.webContents.executeJavaScript(s);const tick=()=>run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
try{for(const theme of ['light','dark']){await run('document.documentElement.dataset.theme='+JSON.stringify(theme));for(let round=0;round<3;round++)for(const mode of ['coplanner','cowriter','cocoder','cobrowser']){await run('window.renderMode('+JSON.stringify(mode)+')');await tick();const before=await run('(()=>{const b=document.querySelector(".workspace-tab-cmd-badge-layer span"),t=document.querySelector("[data-'+(mode==='cowriter'?'cowriter-doc':mode==='cocoder'?'cocoder':mode==='cobrowser'?'cobrowser':'coplanner')+'-tab]");return {text:b.textContent,b:b.getBoundingClientRect().toJSON(),t:t.getBoundingClientRect().toJSON(),flat:window.flat(),jump:window.jump(Number(b.textContent))}})()');assert.equal(before.jump.tab.id,before.flat[Number(before.text)-1].id);assert.equal(before.text,String(['coplanner','cowriter','cocoder','cobrowser'].indexOf(mode)*2+1));assert.equal(before.b.bottom,before.t.bottom+3);await run('document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=100');await tick();const after=await run('document.querySelector(".workspace-tab-cmd-badge-layer span").getBoundingClientRect().right');assert(after<before.b.right);if(round===2){fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG())}}}await run('(()=>{for(let n=1;n<=8;n++){const jump=window.jump(n);if(jump.tab.key!==window.flat()[n-1].key)throw Error("digit mismatch")}window.state.cobrowser.ids.push("ninth","tenth");window.renderMode("cobrowser");document.querySelector(".cowriter-doc-tabs").style.width="650px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="650px";})()');await tick();assert((await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),e=>Number(e.dataset.number))')).includes(10));${extendedChecks}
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
