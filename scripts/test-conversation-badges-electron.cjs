// Render the production ChatTab tab strip and keyboard registration in isolation.
const fs = require('fs'), os = require('os'), path = require('path');
const { spawnSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-conversation-badges-'));
const art = path.join(root, 'artifacts/conversation-badges');
fs.mkdirSync(art, { recursive: true });
const source = fs.readFileSync(path.join(root, 'src/components/ChatTab.jsx'), 'utf8').replace(/\r\n/g, '\n');
const stripStart = source.indexOf('            {conversationList.map((c) => {');
const strip = source.slice(stripStart, source.indexOf('\n          </div>', stripStart));
const navStart = source.indexOf('  const remoteMicSwitch = useCallback(');
const nav = source.slice(navStart, source.indexOf('\n  useEffect(', navStart));
const keysStart = source.indexOf('  const numberedConversations = useMemo(');
const numberedEnd = source.indexOf('\n  );', keysStart) + '\n  );'.length;
const badgesStart = source.indexOf('  /** 按住对话层修饰键', navStart);
const keysEnd = source.indexOf('\n\n\n  /* 「对话信息」', keysStart);
if (stripStart < 0 || navStart < 0 || keysStart < 0 || keysEnd < 0) throw Error('Production fixture boundaries changed');
const imp = file => JSON.stringify(path.join(root, file));
fs.writeFileSync(path.join(out, 'entry.jsx'), `
import React, {useState,useEffect,useMemo,useCallback} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {Volume2} from 'lucide-react';
import ConversationTabBadge from ${imp('src/components/ConversationTabBadge.jsx')};
import {adjacentConversation,conversationTabBadges} from ${imp('src/utils/conversationTabNavigation.js')};
import {isConversationNavModifier,isWorkspaceNavModifier} from ${imp('src/utils/navModifiers.js')};
import {dispatcher,useShortcut,useShortcutScope,useKeymap,useShortcutHost} from ${imp('src/shortcuts/store.js')};
import {mountWorkspaceTabBadges} from ${imp('src/utils/workspaceTabBadges.js')};
import ${imp('src/app.css')};
import ${imp('src/theme-desktop.css')};
const api={browser:window.flopsCore.browser,getKeymap:async()=>({overrides:{}})};
const noop=()=>{};
const panelStreamingById={},panelRunningTasksById={},panelUnreadById={},audibleConversations=new Set();
const tabDragId='',tabDropTarget=null;
const toggleConversationTabCollapsed=noop,scheduleTabHoverCard=noop,hideTabHoverCard=noop,setTabContextMenu=noop;
const handleTabDragStart=noop,handleTabDragEnd=noop,handleTabDragOver=noop,handleTabDrop=noop,closeConversationTab=noop;
function App(){
 const [conversationList,setList]=useState(Array.from({length:12},(_,i)=>({id:String(i),title:'Conversation '+(i+1),collapsed:i===2})));
 const [conversationId,setId]=useState('4');
 const hidden=false,selectedProject=null,docsOpen=false,handleRefreshConversation=noop;
 const openOrSelectConversation=useCallback(id=>setId(id),[]), selectConversation=setId;
 useShortcutHost(api);
 ${source.slice(keysStart,numberedEnd)}
 ${nav}
 useShortcut('chat.tab.previous',()=>remoteMicSwitch(-1),!hidden);
 useShortcut('chat.tab.next',()=>remoteMicSwitch(1),!hidden);
 ${source.slice(badgesStart,keysEnd)}
 window.setCase=(id,collapsed=true)=>flushSync(()=>{setId(String(id));setList(list=>list.map(c=>({...c,collapsed:collapsed&&c.id==='2'})));});
 window.remoteNavigate=remoteMicSwitch;
 window.setCollapsed=ids=>flushSync(()=>setList(list=>list.map(c=>({...c,collapsed:ids.includes(c.id)}))));
 window.active=conversationId;
 return <main style={{padding:24}}><h3>Conversation navigation</h3><div className="conversation-tabs-wrap" style={{width:640,height:34}}><div className="conversation-tabs">${strip}</div></div><p>Hold Command / Alt · arrows skip collapsed tabs · numbers 1–9</p><button data-cowriter-doc-tab="doc-a">Workspace A</button><button data-cowriter-doc-tab="doc-b">Workspace B</button></main>;
}
createRoot(document.getElementById('root')).render(<App/>);
const layer=mountWorkspaceTabBadges(()=>({mode:'cowriter',cowriter:{ids:['doc-a','doc-b'],activeId:'doc-a'}}));
for(const type of ['keydown','keyup'])window.addEventListener(type,e=>layer.setVisible(isWorkspaceNavModifier(e)));
window.addEventListener('blur',()=>layer.setVisible(false));
`);
fs.writeFileSync(path.join(out, 'index.html'), '<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
fs.writeFileSync(path.join(out, 'preload.cjs'), require('./cobrowser-navigation-fixture.cjs').preload);
fs.writeFileSync(path.join(out, 'electron.cjs'), `
const {app,BrowserWindow}=require('electron');
const fs=require('fs'),assert=require('assert/strict');
app.disableHardwareAcceleration();app.setPath('userData',${JSON.stringify(out)});
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:760,height:320,webPreferences:{preload:${JSON.stringify(path.join(out,'preload.cjs'))},backgroundThrottling:false}});
 win.webContents.on('console-message',(_e,...args)=>console.log(...args));
 await win.loadFile(${JSON.stringify(path.join(out,'index.html'))});
 const js=code=>win.webContents.executeJavaScript(code);
 const wait=()=>new Promise(r=>setTimeout(r,80));await wait();
 const mac=process.platform==='darwin';
 const key=async(key,extra={},type='keydown')=>{await js('window.dispatchEvent(new KeyboardEvent('+JSON.stringify(type)+','+JSON.stringify({key,code:key,metaKey:mac,altKey:!mac,bubbles:true,...extra})+'))');await wait();};
 const hints=()=>js('Array.from(document.querySelectorAll(".conversation-tab-cmd-badge")).map(b=>({id:b.parentElement.dataset.tabId,number:b.textContent,direction:b.dataset.direction||""}))');
 for(const theme of ['light','dark']){
  await js('document.documentElement.dataset.theme='+JSON.stringify(theme));
  await js('window.setCase(4);document.querySelector(".conversation-tabs-wrap").scrollLeft=0');
  await key(mac?'Meta':'Alt');
  let h=await hints();assert.deepEqual(h.filter(b=>b.direction).map(b=>[b.id,b.direction]),[['3','left'],['5','right']]);
  assert.deepEqual(h.filter(b=>b.number).map(b=>b.number),['1','2','3','4','5','6','7','8','9']);
  const slash=await js('getComputedStyle(document.querySelector(".conversation-tab-cmd-arrow"),"::before").content');assert.equal(slash,'""');
  fs.writeFileSync(${JSON.stringify(art)}+'/'+theme+'-dual.png',(await win.webContents.capturePage()).toPNG());
  await key('ArrowLeft');assert.equal(await js('window.active'),'3');
  assert.equal((await hints()).find(b=>b.id==='1').direction,'left');
  fs.writeFileSync(${JSON.stringify(art)}+'/'+theme+'-collapsed.png',(await win.webContents.capturePage()).toPNG());
  await key('ArrowLeft');assert.equal(await js('window.active'),'1');
  for(const [arrow,expected] of [['ArrowLeft','1'],['ArrowRight','3']]){await js('window.setCase(2)');await key(arrow);assert.equal(await js('window.active'),expected);}
  await js('window.setCase(1);window.setCollapsed(["2","3","5"])');
  for(const expected of ['4','6','7','8','9','10','11','11']){await key('ArrowRight');assert.equal(await js('window.active'),expected);await key('ArrowRight',{repeat:true});assert.equal(await js('window.active'),expected);}
  await js('window.setCase(2)');await js('window.remoteNavigate(1)');await wait();assert.equal(await js('window.active'),'3');
  for(let active=0;active<12;active++)for(const [arrow,direction] of [['ArrowLeft','left'],['ArrowRight','right']]){
   await js('window.setCase('+active+')');await key(mac?'Meta':'Alt');const target=(await hints()).find(b=>b.direction===direction)?.id||String(active);
   await key(arrow);assert.equal(await js('window.active'),target);
  }
  await js('window.setCollapsed(Array.from({length:11},(_,i)=>String(i+1)))');await key('ArrowLeft');assert.equal(await js('window.active'),'11');assert.equal((await hints()).filter(b=>b.direction).length,0);
  await js('window.setCase(0)');await key('ArrowLeft');assert.equal(await js('window.active'),'0');assert.equal((await hints()).filter(b=>b.direction==='left').length,0);
  await js('window.setCase(11);document.querySelector(".conversation-tabs-wrap").scrollLeft=9999');await key('ArrowRight');assert.equal(await js('window.active'),'11');assert.equal((await hints()).filter(b=>b.direction==='right').length,0);
  const geometry=await js('(()=>{const t=document.querySelectorAll(".conversation-tab")[10],b=t.querySelector(".conversation-tab-cmd-badge").getBoundingClientRect(),r=t.getBoundingClientRect(),w=document.querySelector(".conversation-tabs-wrap").getBoundingClientRect();return {offset:b.right-r.right,bottom:b.bottom,clip:w.bottom}})()');assert.ok(Math.abs(geometry.offset-2)<1);assert.ok(geometry.bottom<=geometry.clip+1);
  fs.writeFileSync(${JSON.stringify(art)}+'/'+theme+'-scrolled.png',(await win.webContents.capturePage()).toPNG());
  await key('9');assert.equal(await js('window.active'),'9');
  await key('Shift',{shiftKey:true});assert.equal((await hints()).length,0);
  assert.ok(await js('document.querySelectorAll(".workspace-tab-cmd-badge-layer .workspace-tab-cmd-badge").length>0'));
  await key('ArrowLeft',{shiftKey:true});assert.equal(await js('window.active'),'9');
  await key(mac?'Meta':'Alt');assert.ok((await hints()).length);assert.equal(await js('document.querySelectorAll(".workspace-tab-cmd-badge-layer").length'),0);
  await key('Shift',{shiftKey:true});assert.equal((await hints()).length,0);
  await key(mac?'Meta':'Alt', {metaKey:false,altKey:false},'keyup');assert.equal((await hints()).length,0);
  await key(mac?'Meta':'Alt');await js('window.dispatchEvent(new Event("blur"))');await wait();assert.equal((await hints()).length,0);
 }
 // Chromium input verifies the unchanged conversation bindings, beyond DOM events.
 const modifiers=mac?['meta']:['alt'];
 const press=async key=>{win.webContents.sendInputEvent({type:'keyDown',keyCode:key,modifiers});win.webContents.sendInputEvent({type:'keyUp',keyCode:key,modifiers});await wait();};
 await js('window.setCase(0,false)');
 for(let n=1;n<=9;n++){await press(String(n));assert.equal(await js('window.active'),String(n-1));}
 await press('Left');assert.equal(await js('window.active'),'7');
 await press('Right');assert.equal(await js('window.active'),'8');
 await require(${JSON.stringify(path.join(root,'scripts/cobrowser-navigation-fixture.cjs'))}).verify({win,workspace:false,setup:'window.setCase(4,false)',snapshot:'window.active',hints:'document.querySelectorAll(".conversation-tab-cmd-badge").length>0'});
 console.log('PASS conversation badges: themes, adjacent dispatch, collapsed, boundaries, numbering, scroll, modifiers, blur');app.exit(0);
}).catch(e=>{console.error(e);app.exit(1);});
`);
require('webpack')({mode:'development',entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},resolve:{modules:[path.join(root,'node_modules')]},resolveLoader:{modules:[path.join(root,'node_modules')]},module:{rules:[{test:/\.jsx$/,use:{loader:'babel-loader',options:{presets:[require.resolve('@babel/preset-react')]}}},{test:/\.css$/,use:['style-loader','css-loader']}]},devtool:false},(err,stats)=>{
 if(err||stats.hasErrors()){console.error(err||stats.toString());process.exitCode=1;return;}
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
 process.exitCode=spawnSync(require('electron'),[path.join(out,'electron.cjs')],{env,stdio:'inherit'}).status??1;
});
