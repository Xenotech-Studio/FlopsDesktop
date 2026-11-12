const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-git-tabs-'));
const artifacts = path.join(root, 'artifacts/git-tabs');
fs.mkdirSync(artifacts, {recursive:true});
fs.writeFileSync(path.join(out,'entry.jsx'), `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import CocoderPane from ${JSON.stringify(path.join(root,'src/cocoder-ui-core/components/CocoderPane.jsx'))};
import {mountWorkspaceTabBadges} from ${JSON.stringify(path.join(root,'src/utils/workspaceTabBadges.js'))};
import {workspaceFlatTabs,planFlatTabJump} from ${JSON.stringify(path.join(root,'src/utils/workspaceFlatTabs.js'))};
import {isWorkspaceNavModifier,parseNavDigit} from ${JSON.stringify(path.join(root,'src/utils/navModifiers.js'))};
import ${JSON.stringify(path.join(root,'src/app.css'))};
import ${JSON.stringify(path.join(root,'src/cowriter-desktop.css'))};
import ${JSON.stringify(path.join(root,'src/theme-desktop.css'))};
const state={activeModes:['coplanner','cowriter','cocoder','cobrowser'],mode:'cocoder',coplanner:{ids:['project'],activeId:'project'},cowriter:{ids:['doc'],activeId:'doc'},cocoder:{ids:[],activeId:null},cobrowser:{ids:['browser-a','browser-b'],activeId:'browser-a'}};
const host=document.createElement('div');host.style.cssText='position:relative;height:550px;width:1050px;margin:40px';document.body.append(host);
const root=createRoot(host);
const file=key=>{const kind=key.startsWith('git:')?'git':key.startsWith('lens')?'lens':'file';return {key,kind,deviceId:'device',path:key.slice(key.indexOf(':/')+1),name:kind==='file'?'README.md':kind==='git'?'Git repository':'Disk lens'}};
window.renderTabs=ids=>{state.cocoder.ids=ids;state.cocoder.activeId=ids[0];render()};
function select(id){state.cocoder.activeId=id;render()}
function render(){flushSync(()=>root.render(<CocoderPane layoutMode="cocoder" paneActive={false} hideModeSwitcher session={null} openFiles={state.cocoder.ids.map(file)} activeFileKey={state.cocoder.activeId} onSelectFile={select}/>))}
window.state=state;window.flat=()=>workspaceFlatTabs(state);window.jump=n=>{const result=planFlatTabJump(state,n);if(result.tab?.mode==='cocoder')select(result.tab.id);return result};
window.addEventListener('keydown',event=>{if(isWorkspaceNavModifier(event)){const n=parseNavDigit(event);if(n!=null){event.preventDefault();window.jump(n)}}},true);
window.badges=mountWorkspaceTabBadges(()=>state);window.badges.setVisible(true);
`);
fs.writeFileSync(path.join(out,'index.html'),'<meta charset="utf-8"><body><script src="bundle.js"></script>');
fs.writeFileSync(path.join(out,'probe.cjs'), `
const {app,BrowserWindow}=require('electron');const fs=require('node:fs'),assert=require('node:assert/strict');
app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,width:1200,height:700,webPreferences:{backgroundThrottling:false}});try{
await win.loadFile(${JSON.stringify(path.join(out,'index.html'))});const run=s=>win.webContents.executeJavaScript(s);const tick=()=>run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
const activeTab=()=>run('document.querySelector("[data-cocoder-tab]:has([aria-selected=true])").getAttribute("data-cocoder-tab")');
// Current workspace navigation is Alt+Shift (Cmd+Shift on macOS), with Ctrl excluded.
// The former Ctrl+Alt chord must not navigate; it also represents AltGr input.
const digit=(number,legacy=false)=>run('window.dispatchEvent(new KeyboardEvent("keydown",'+JSON.stringify({code:'Digit'+number,key:String(number),cancelable:true,ctrlKey:legacy,shiftKey:!legacy,altKey:process.platform!=='darwin',metaKey:process.platform==='darwin'})+'))');
const cases=[['git:device:/repo-a'],['git:device:/repo-a','git:device:/repo-b'],['device:/repo-a/README.md','git:device:/repo-a','lens:device:/repo-a','git:device:/repo-b','lensp:device:/repo-b']];
for(const theme of ['light','dark'])for(let i=0;i<cases.length;i++){
await run('document.documentElement.dataset.theme='+JSON.stringify(theme)+';window.renderTabs('+JSON.stringify(cases[i])+')');await tick();
const result=await run('({ids:Array.from(document.querySelectorAll("[data-cocoder-tab]"),e=>e.getAttribute("data-cocoder-tab")),numbers:Array.from(document.querySelectorAll(".workspace-tab-cmd-badge"),e=>Number(e.textContent)),flat:window.flat()})');
assert.deepEqual(result.ids,cases[i]);assert.equal(result.flat.filter(t=>t.mode==='cocoder').length,cases[i].length);assert.deepEqual(result.numbers,cases[i].map((_,j)=>j+3));
for(let j=0;j<cases[i].length;j++){
const previous=await activeTab();
assert.equal(await digit(j+3,true),true,'legacy chord is not consumed');
assert.equal(await activeTab(),previous,'legacy chord leaves the active tab unchanged');
assert.equal(await digit(j+3),false,'current workspace chord is consumed');
assert.equal(await activeTab(),cases[i][j]);
}
await tick();fs.writeFileSync(${JSON.stringify(artifacts)}+'/'+i+'-'+theme+'.png',(await win.webContents.capturePage()).toPNG());
}
console.log('PASS: real CocoderPane: single Git, two Git repositories, mixed file/Git/lens/pending lens; unique contiguous badges and numeric targets; light/dark');app.exit(0);
}catch(e){console.error(e);app.exit(1)}});
`);
const base = require('../config/webpack.config');
require('webpack')({...base,mode:'development',entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},plugins:[],devtool:false,resolveLoader:{modules:[path.join(root,'node_modules')]}},(error,stats)=>{
 if(error||stats.hasErrors()){console.error(error||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 process.exitCode=spawnSync(require('electron'),[path.join(out,'probe.cjs'),'--user-data-dir='+out],{env,stdio:'inherit',timeout:60000}).status??1;
});
