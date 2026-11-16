const fs = require('fs'),
  os = require('os'),
  path = require('path'),
  {
    spawnSync
  } = require('child_process');
const root = path.resolve(__dirname, '..'),
  out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-badges-')),
  art = process.env.CI ? path.join(root, 'artifacts/workspace-badges') : path.join(out, 'artifacts');
fs.mkdirSync(art, {
  recursive: true
});
// Exercise the production capture handler, including modifier and numeric dispatch.
const panelSource = fs.readFileSync(path.join(root, 'src/components/ChatConversationPanel.jsx'), 'utf8');
const modifierGuard = panelSource.indexOf('if (!isWorkspaceNavModifier(e) &&');
const handlerStart = panelSource.lastIndexOf('    const onKey = (e) => {', modifierGuard);
const handlerEnd = panelSource.indexOf('    window.addEventListener("keydown", onKey, true);', modifierGuard);
const workspaceKeyHandler = panelSource.slice(handlerStart, handlerEnd);
const visibilityStart = panelSource.indexOf('    const CLS = "workspace-tab-cmd-badge-on";');
const visibilityEnd = panelSource.indexOf('    return () => {', visibilityStart);
const workspaceVisibility = panelSource.slice(visibilityStart, visibilityEnd);
fs.writeFileSync(path.join(out, 'entry.js'), `
import {mountBrowserNavigationKeys} from ${JSON.stringify(path.join(root,'src/shortcuts/browserNavigationKeys.js'))};
mountBrowserNavigationKeys(window.flopsCore.browser);
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import SidebarModeSwitcher from ${JSON.stringify(path.join(root, 'src/components/SidebarModeSwitcher.jsx'))};
import LeftPaneModeMenu from ${JSON.stringify(path.join(root, 'src/components/LeftPaneModeMenu.jsx'))};
import {mountWorkspaceTabBadges} from ${JSON.stringify(path.join(root, 'src/utils/workspaceTabBadges.js'))};
import {workspaceFlatTabs,planFlatTabStep,planFlatTabJump,planWorkspaceModeStep} from ${JSON.stringify(path.join(root, 'src/utils/workspaceFlatTabs.js'))};
import {isWorkspaceNavModifier,isWorkspaceDigitAliasModifier,parseNavDigit} from ${JSON.stringify(path.join(root, 'src/utils/navModifiers.js'))};
import ${JSON.stringify(path.join(root, 'src/app.css'))};
import ${JSON.stringify(path.join(root, 'src/cowriter-desktop.css'))};
import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};
const attrs={coplanner:'data-coplanner-tab',cowriter:'data-cowriter-doc-tab',cocoder:'data-cocoder-tab',cobrowser:'data-cobrowser-tab'};
const state={activeModes:Object.keys(attrs),mode:'coplanner'};
Object.keys(attrs).forEach((m,i)=>state[m]={ids:[m+'-a',m+'-b'],activeId:m+'-a'});
const modeHost=document.createElement('div');modeHost.className='cowriter-flowdoc-tree-panel-header-slot';modeHost.style.cssText='margin:40px 60px;width:360px';document.body.append(modeHost);
const modeRoot=createRoot(modeHost);window.switcherVariant='auto';
window.renderSwitcher=()=>flushSync(()=>modeRoot.render(React.createElement(window.switcherVariant==='menu'?LeftPaneModeMenu:SidebarModeSwitcher,{mode:state.mode,activeModes:state.activeModes,labels:window.switcherVariant,onSelectMode:mode=>window.renderMode(mode)})));
const bar=document.createElement('div');bar.className='cowriter-doc-tabs';bar.style.cssText='margin:100px 60px;width:250px';document.body.append(bar);
window.addInactiveSwitchers=()=>{window.inactiveRoots=[];for(const mode of ['coplanner','cowriter','cobrowser']){const layer=document.createElement('div');layer.className='chat-panel-layer';layer.inert=true;layer.setAttribute('aria-hidden','true');document.body.append(layer);const slot=document.createElement('div');slot.className='cowriter-flowdoc-tree-panel-header-slot';slot.style.cssText='margin:40px 60px;width:200px';layer.append(slot);const root=createRoot(slot);flushSync(()=>root.render(React.createElement(SidebarModeSwitcher,{mode,activeModes:state.activeModes})));window.inactiveRoots.push({root,layer})}};
window.removeInactiveSwitchers=()=>{for(const {root,layer} of window.inactiveRoots){flushSync(()=>root.unmount());layer.remove()}};
window.renderMode=(mode)=>{state.mode=mode;window.renderSwitcher();bar.innerHTML='<div class="cowriter-doc-tabs-scroll cowriter-doc-tabs-scroll--overflowing" style="width:250px"><div class="cowriter-doc-tabs-track" style="width:450px;display:flex"></div></div>';const track=bar.firstChild.firstChild;state[mode].ids.forEach((id,i)=>{const tab=document.createElement('div');tab.className='cowriter-doc-tab-segment'+(id===state[mode].activeId?' cowriter-doc-tab-segment--active':'');tab.setAttribute(attrs[mode],id);tab.style.cssText='flex:none;width:'+ (i?50:210)+'px;height:30px';tab.textContent=i?'◆':mode;track.append(tab)});};
window.focusTab=tab=>{if(!tab)return;state.mode=tab.mode;state[tab.mode].activeId=tab.id;window.renderMode(tab.mode)};
const isActiveRef={current:true};
const stepWorkspaceFlatTab=(delta,axis='tab')=>{const result=(axis==='mode'?planWorkspaceModeStep:planFlatTabStep)(state,delta);window.focusTab(result.tab);return result.handled};
const jumpWorkspaceFlatTab=n=>{const result=planFlatTabJump(state,n);window.focusTab(result.tab);return result.handled};
${workspaceKeyHandler}
window.addEventListener('keydown',onKey,true);
const root=document.body;const readWorkspaceFlatState=()=>state;
${workspaceVisibility}
window.badges=badges;window.state=state;window.flat=()=>workspaceFlatTabs(state);window.jump=n=>planFlatTabJump({...state,mode:'default'},n);window.renderMode('coplanner');window.badges.setVisible(true);
`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><body><script src="bundle.js"></script>');
const extendedChecks = `
// Native Electron input through the production renderer handler.
for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';Object.keys(window.state).forEach(m=>{if(window.state[m]?.ids)window.state[m]={ids:[m+"-a",m+"-b",m+"-c"],activeId:m+"-c"}});window.renderMode("coplanner")');
  const modes=['coplanner','cowriter','cocoder','cobrowser'];
  for (const key of ['Down','Up']) {
    for(let i=0;i<4;i++) {
      win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers:navModifiers});
      await tick();
      const index=key==='Down'?Math.min(i+1,3):Math.max(2-i,0);
      assert.equal(await run('window.state.mode'),modes[index]);
      assert.equal(await run('window.state[window.state.mode].activeId'),modes[index]+'-c');
    }
  }
  // Missing memory and empty mode; skip unopened modes.
  await run('window.state.activeModes=["coplanner","cocoder"];window.state.cocoder={ids:["first","second"],activeId:null};window.renderMode("coplanner")');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:navModifiers});await tick();
  assert.equal(await run('window.state.mode'),'cocoder');assert.equal(await run('window.state.cocoder.activeId'),'first');
  await run('window.state.cocoder={ids:[],activeId:null};window.renderMode("coplanner")');
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Down',modifiers:navModifiers});await tick();
  assert.equal(await run('window.state.mode'),'cocoder');
  await run('window.state.activeModes=["coplanner","cowriter","cocoder","cobrowser"];Object.keys(window.state).forEach(m=>{if(window.state[m]?.ids)window.state[m]={ids:[m+"-a",m+"-b"],activeId:m+"-a"}})');
}

for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.state.coplanner.ids=["one","two","three","four"];window.state.coplanner.activeId="three";window.renderMode("coplanner");document.querySelector(".cowriter-doc-tabs").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelectorAll(".cowriter-doc-tab-segment").forEach(t=>t.style.width="140px")');
  await tick();
  const metrics = await run('(() => {const badges=[...document.querySelectorAll(".workspace-tab-cmd-badge-layer > span")];const combined=badges.find(b=>b.dataset.direction);const arrow=combined.querySelector(".workspace-tab-cmd-arrow");const divider=getComputedStyle(arrow,"::before");const result={content:divider.content,width:divider.width,height:divider.height,opacity:divider.opacity,tilt:new DOMMatrixReadOnly(divider.transform).b};result.after=badges.map(b=>b.getBoundingClientRect().toJSON());const override=document.createElement("style");override.textContent=".workspace-tab-cmd-arrow::before {content:none !important}";document.head.append(override);result.baseline=badges.map(b=>b.getBoundingClientRect().toJSON());override.remove();result.numberOnly=badges.filter(b=>!b.dataset.direction).every(b=>!b.querySelector(".workspace-tab-cmd-arrow"));const lone=combined.cloneNode(true);lone.firstElementChild.remove();combined.parentElement.append(lone);result.arrowOnly=getComputedStyle(lone.firstElementChild,"::before").content;lone.remove();return result})()');
  assert.equal(metrics.content,'""'); assert.equal(metrics.width,'1px'); assert.equal(metrics.height,'7px');
  assert.equal(metrics.opacity,'0.5'); assert(Math.abs(metrics.tilt-Math.sin(18*Math.PI/180))<0.00001); assert.deepEqual(metrics.after,metrics.baseline);
  assert(metrics.numberOnly); assert.equal(metrics.arrowOnly,'none');
  fs.writeFileSync(${JSON.stringify(art)}+'/separator-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
}
for (const theme of ['light','dark']) {
  await run('document.documentElement.dataset.theme='+JSON.stringify(theme));
  for (const mode of ['coplanner','cowriter','cocoder','cobrowser']) {
    await run('Object.values(window.state).forEach(v=>{if(v&&v.ids){v.ids=v.ids.slice(0,2);v.activeId=v.ids[0]}});window.state['+JSON.stringify(mode)+'].ids=Array.from({length:12},(_,i)=>"tab-"+i);window.state['+JSON.stringify(mode)+'].activeId="tab-8";window.renderMode('+JSON.stringify(mode)+');document.querySelector(".cowriter-doc-tabs").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=310');
    await tick();
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers});await tick();
    const result = await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),b=>({number:b.dataset.number,direction:b.dataset.direction,rect:b.getBoundingClientRect().toJSON(),svg:!!b.querySelector("svg")}))');
    assert(result.every(b=>!b.number||Number(b.number)<=9), '超过 9 的格子不该有数字角标');
    assert.equal(result.filter(b=>b.direction==='left').length,1);
    assert.equal(result.filter(b=>b.direction==='right').length,1);
    assert(result.filter(b=>b.direction).every(b=>b.svg && b.rect.width<=32));
    fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-extended-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    const before = await run('window.state['+JSON.stringify(mode)+'].activeId');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Right',modifiers:navModifiers});
    await tick();
    assert.equal(await run('window.state['+JSON.stringify(mode)+'].activeId'),'tab-9');
    // 数字键仍只认物理 1-9，超过 9 没有任何快捷键能到：这里验证 1-9 直达本身不受影响。
    const first = await run('window.flat()[0]');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'1',modifiers:navModifiers});
    await tick();
    assert.equal(await run('window.state.mode'), first.mode);
    assert.equal(await run('window.state[window.state.mode].activeId'), first.id);
  }
}
`;
const adjacencyChecks = `
// Production chat panels stay mounted with visibility:hidden, not display:none.
// Their buttons have layout rectangles but must never produce body-overlay badges.
await run('window.addInactiveSwitchers()');
for (const theme of ['light', 'dark']) {
  for (const variant of ['auto', 'collapsed', 'menu']) {
    for (const [index, mode] of ['coplanner','cowriter','cocoder','cobrowser'].entries()) {
      await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.switcherVariant='+JSON.stringify(variant === 'collapsed' ? 'auto' : variant)+';document.querySelector(".cowriter-flowdoc-tree-panel-header-slot").style.width='+JSON.stringify(variant === 'auto' ? '360px' : '200px')+';window.state.activeModes=["coplanner","cowriter","cocoder","cobrowser"];window.renderMode('+JSON.stringify(mode)+')');
      if (variant === 'menu' && !(await run('!!document.querySelector(".cowriter-doc-mode-menu")'))) await run('document.querySelector(".cowriter-doc-catalog-inline-btn").click()');
      win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers});await tick();
      await run('Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})))');await tick();
      const hints=await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction])');
      const expected=[];const modes=['coplanner','cowriter','cocoder','cobrowser'];
      if(index>0)expected.push([modes[index-1],'up']);if(index<3)expected.push([modes[index+1],'down']);
      fs.writeFileSync(${JSON.stringify(art)}+'/adjacent-'+variant+'-'+mode+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
      assert.deepEqual(hints,expected,'only adjacent reachable modes, no current/other/hidden duplicates: '+variant+' '+mode);
      assert(!hints.some(([target])=>target===mode));
    }
    for (const mode of ['coplanner','cocoder']) {
      await run('window.state.activeModes=["coplanner","cocoder"];window.renderMode('+JSON.stringify(mode)+')');await tick();
      assert.deepEqual(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction])'),mode==='coplanner'?[['cocoder','down']]:[['coplanner','up']]);
      fs.writeFileSync(${JSON.stringify(art)}+'/skip-'+variant+'-'+mode+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    }
  }
}
await run('window.removeInactiveSwitchers();window.switcherVariant="auto";window.renderSwitcher()');
`;
const boundaryChecks = `
const modes=['coplanner','cowriter','cocoder','cobrowser'];
for (const theme of ['light','dark']) for (const variant of ['auto','collapsed','menu']) {
  for (const [index,mode] of modes.entries()) for (const edge of ['first','last']) {
    await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.switcherVariant='+JSON.stringify(variant==='collapsed'?'auto':variant)+';document.querySelector(".cowriter-flowdoc-tree-panel-header-slot").style.width='+JSON.stringify(variant==='auto'?'360px':'200px')+';window.state.activeModes='+JSON.stringify(modes)+';for(const m of window.state.activeModes)window.state[m]={ids:[m+"-a",m+"-b",m+"-c"],activeId:m+"-b"};window.state['+JSON.stringify(mode)+'].activeId='+JSON.stringify(mode+(edge==='first'?'-a':'-c'))+';window.renderMode('+JSON.stringify(mode)+');document.querySelector(".cowriter-doc-tabs-scroll").style.width="700px";document.querySelectorAll(".cowriter-doc-tab-segment").forEach(t=>t.style.width="140px")');
    if(variant==='menu' && !(await run('!!document.querySelector(".cowriter-doc-mode-menu")'))) await run('document.querySelector(".cowriter-doc-catalog-inline-btn").click()');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers});await tick();
    await run('Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})))');await tick();
    const delta=edge==='first'?-1:1,target=modes[index+delta];
    const hints=await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>({mode:b.dataset.workspaceMode,direction:b.dataset.direction,tabDirection:b.dataset.tabDirection,arrows:b.querySelectorAll("svg").length,divider:getComputedStyle(b.lastElementChild,"::before").content}))');
    assert.equal(hints.length,index===0||index===3?1:2);
    assert(!hints.some(h=>h.mode===mode));
    for(const hint of hints){const crossing=hint.mode===target;assert.equal(hint.tabDirection,crossing?(delta<0?'left':'right'):'');assert.equal(hint.arrows,crossing?2:1);assert.equal(hint.divider,crossing?'""':'none');}
    assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer > span:not([data-workspace-mode]) svg").length'),1,'ordinary horizontal arrow coexists');
    if(variant==='menu') assert(!(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span:not([data-workspace-mode])"),b=>Number(b.dataset.number))')).includes(index*3+1),'covered tab badges must not leak through menu');
    fs.writeFileSync(${JSON.stringify(art)}+'/boundary-'+variant+'-'+mode+'-'+edge+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    win.webContents.sendInputEvent({type:'keyDown',keyCode:delta<0?'Left':'Right',modifiers:navModifiers});await tick();
    assert.equal(await run('window.state.mode'),target||mode);
    assert.equal(await run('window.state[window.state.mode].activeId'),target?target+(delta<0?'-c':'-a'):mode+(edge==='first'?'-a':'-c'));
  }
}
// Single-tab and empty modes, including a closed mode between the destinations.
for(const ids of [['only'],[]]) {
  await run('window.switcherVariant="auto";window.state.activeModes=["coplanner","cocoder","cobrowser"];window.state.coplanner={ids:["p1","p2"],activeId:"p1"};window.state.cocoder={ids:'+JSON.stringify(ids)+',activeId:'+JSON.stringify(ids[0]||'')+'};window.state.cobrowser={ids:["b1","b2"],activeId:"b2"};window.renderMode("cocoder")');await tick();
  assert.deepEqual(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction,b.dataset.tabDirection])'),[['coplanner','up','left'],['cobrowser','down','right']]);
  for(const key of ['Left','Right']) {
    await run('window.renderMode("cocoder")');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers:navModifiers});await tick();
    assert.equal(await run('window.state[window.state.mode].activeId'),key==='Left'?'p2':'b1');
  }
}
`;
const modeChecks = `
// Real production switcher components: wide, automatic collapse, all-icons and menu.
for (const theme of ['light', 'dark']) {
  for (const variant of ['auto', 'collapsed', 'none', 'menu']) {
    await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.state.activeModes=["coplanner","cowriter","cocoder","cobrowser"];window.switcherVariant='+JSON.stringify(variant === 'collapsed' ? 'auto' : variant)+';document.querySelector(".cowriter-flowdoc-tree-panel-header-slot").style.width='+JSON.stringify(variant === 'collapsed' ? '200px' : '360px')+';window.renderMode("cowriter");window.badges.setVisible(false)');
    assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);
    if (variant === 'menu') {
      await run('document.querySelector(".cowriter-doc-catalog-inline-btn").click()'); await tick();
    }
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers}); await tick();
    const hints=await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>{const t=document.querySelector("button[data-workspace-mode="+b.dataset.workspaceMode+"]");const r=b.getBoundingClientRect(),tr=t.getBoundingClientRect();return {mode:b.dataset.workspaceMode,direction:b.dataset.direction,number:b.dataset.number,right:r.right,bottom:r.bottom,targetRight:tr.right,targetBottom:tr.bottom,divider:getComputedStyle(b.firstElementChild,"::before").content,hit:document.elementFromPoint(tr.right-5,tr.bottom-5)?.closest("button")===t}})');
    assert.deepEqual(hints.map(({mode,direction})=>({mode,direction})),[{mode:'coplanner',direction:'up'},{mode:'cocoder',direction:'down'}]);
    for(const hint of hints){assert.equal(hint.number,'');assert(near(hint.right,hint.targetRight+3),'badge right '+hint.right+' vs tab right+3 '+(hint.targetRight+3));assert(near(hint.bottom,hint.targetBottom+3),'badge bottom '+hint.bottom+' vs tab bottom+3 '+(hint.targetBottom+3));assert.equal(hint.divider,'none');assert(hint.hit,'badge must not intercept pointer hit testing');}
    assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),1);
    assert(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer > span:not([data-workspace-mode])").length')>0);
    if(variant==='collapsed') assert(await run('!!document.querySelector(".sidebar-mode-switcher--icons")'));
    await run('Promise.all(document.getAnimations().map(a=>a.finished.catch(()=>{})))');await tick();
    fs.writeFileSync(${JSON.stringify(art)}+'/mode-'+variant+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
    await run('document.querySelector("button[data-workspace-mode=cocoder]").click()'); await tick();
    assert.equal(await run('window.state.mode'),'cocoder');
    if(variant==='menu') assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]").length'),0);
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Shift',modifiers:[]}); await tick();
    assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);
  }
}
await run('window.switcherVariant="none";window.renderMode("coplanner")');
win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers});await tick();
assert.deepEqual(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction])'),[['cowriter','down']]);
await run('window.renderMode("cobrowser")');await tick();
assert.deepEqual(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction])'),[['cocoder','up']]);
await run('window.state.activeModes=["coplanner","cocoder"];window.state.cocoder.ids=[];window.renderMode("coplanner")');await tick();
assert.deepEqual(await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > [data-workspace-mode]"),b=>[b.dataset.workspaceMode,b.dataset.direction])'),[['cocoder','down']]);
await run('window.dispatchEvent(new Event("blur"))');await tick();
assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);
`;

fs.writeFileSync(path.join(out, 'preload.cjs'), require('./cobrowser-navigation-fixture.cjs').preload);
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app,BrowserWindow}=require('electron'),fs=require('fs'),assert=require('assert/strict');const near=(a,b,d=0.01)=>Math.abs(a-b)<d;const navModifiers=process.platform==='darwin'?['meta','shift']:['alt','shift'];app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,width:800,height:400,webPreferences:{preload:${JSON.stringify(path.join(out,'preload.cjs'))},backgroundThrottling:false}});await win.loadFile(${JSON.stringify(path.join(out, 'index.html'))});const run=async s=>{try{return await win.webContents.executeJavaScript(s)}catch(e){console.error('Renderer command failed:',s);throw e}};const tick=()=>run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
try{for(const theme of ['light','dark']){await run('document.documentElement.dataset.theme='+JSON.stringify(theme));for(let round=0;round<3;round++)for(const mode of ['coplanner','cowriter','cocoder','cobrowser']){await run('window.renderMode('+JSON.stringify(mode)+')');await tick();const before=await run('(()=>{const b=document.querySelector(".workspace-tab-cmd-badge-layer span"),t=document.querySelector("[data-'+(mode==='cowriter'?'cowriter-doc':mode==='cocoder'?'cocoder':mode==='cobrowser'?'cobrowser':'coplanner')+'-tab]");return {text:b.textContent,b:b.getBoundingClientRect().toJSON(),t:t.getBoundingClientRect().toJSON(),flat:window.flat(),jump:window.jump(Number(b.textContent))}})()');assert.equal(before.jump.tab.id,before.flat[Number(before.text)-1].id);assert.equal(before.text,String(['coplanner','cowriter','cocoder','cobrowser'].indexOf(mode)*2+1));assert(near(before.b.bottom,before.t.bottom+3),'badge bottom '+before.b.bottom+' vs tab bottom+3 '+(before.t.bottom+3));await run('document.querySelector(".cowriter-doc-tabs-scroll").scrollLeft=100');await tick();const after=await run('document.querySelector(".workspace-tab-cmd-badge-layer span").getBoundingClientRect().right');assert(after<before.b.right);if(round===2){fs.writeFileSync(${JSON.stringify(art)}+'/'+mode+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG())}}}await run('(()=>{for(let n=1;n<=8;n++){const jump=window.jump(n);if(jump.tab.key!==window.flat()[n-1].key)throw Error("digit mismatch")}window.state.cobrowser.ids.push("ninth","tenth");window.renderMode("cobrowser");document.querySelector(".cowriter-doc-tabs").style.width="650px";document.querySelector(".cowriter-doc-tabs-scroll").style.width="650px";})()');await tick();assert((await run('Array.from(document.querySelectorAll(".workspace-tab-cmd-badge-layer > span"),e=>Number(e.dataset.number||0))')).every(n=>n<=9));${extendedChecks}


${adjacencyChecks}
${modeChecks}
${boundaryChecks}
await run('window.state.activeModes=["coplanner"];window.state.coplanner={ids:Array.from({length:9},(_,i)=>"digit-"+(i+1)),activeId:"digit-1"};window.renderMode("coplanner")');
for(let n=1;n<=9;n++){
 win.webContents.sendInputEvent({type:'keyDown',keyCode:String(n),modifiers:navModifiers});await tick();
 assert.equal(await run('window.state.coplanner.activeId'),'digit-'+n);
}
for(const released of ['Shift',process.platform==='darwin'?'Meta':'Alt']){
 win.webContents.sendInputEvent({type:'keyDown',keyCode:'Shift',modifiers:navModifiers});await tick();
 assert.equal(await run('document.body.classList.contains("workspace-tab-cmd-badge-on")'),true);
 win.webContents.sendInputEvent({type:'keyUp',keyCode:released,modifiers:released==='Shift'?navModifiers.filter(m=>m!=='shift'):['shift']});await tick();
 assert.equal(await run('document.body.classList.contains("workspace-tab-cmd-badge-on")'),false);
 assert.equal(await run('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);
}
await require(${JSON.stringify(path.join(root,'scripts/cobrowser-navigation-fixture.cjs'))}).verify({win,workspace:true,setup:'window.state.activeModes=["coplanner","cowriter","cocoder","cobrowser"];for(const m of window.state.activeModes)window.state[m]={ids:Array.from({length:3},(_,i)=>m+i),activeId:m+1};window.renderMode("cowriter")',snapshot:'JSON.stringify(window.state)',hints:'document.querySelectorAll(".workspace-tab-cmd-badge-layer").length>0'});
await require(${JSON.stringify(path.join(root,'scripts/test-workspace-option-digits-fixture.cjs'))}).verify({win});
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
    rules: [{test: /\.jsx$/, use: {loader: 'babel-loader', options: {presets: [['@babel/preset-react', {runtime: 'automatic'}]]}}}, {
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
