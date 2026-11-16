import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import Header from '../../src/components/ConversationHeaderMenu.jsx';
import {setDesktopApiContext} from '../../src/lib/clientCompat.js';
import '../../src/flowdoc-editor-core/PaperEditor.css';
import '../../src/app.css';
import '../../src/cowriter-desktop.css';
import '../../src/theme-desktop.css';

setDesktopApiContext({base:'https://capture.fixture',headers:{Authorization:'Bearer fixture-only'}});
let complete, mode='loading', changeCid;
const calls=[];
window.fetch=async(url,init)=>{
  calls.push({url,method:init.method});
  if(mode==='loading')return new Promise(resolve=>{complete=data=>resolve({ok:true,json:async()=>data});});
  return {ok:mode!=='error',status:mode==='error'?503:200,json:async()=>mode==='error'?{detail:'fixture unavailable'}:{enabled:mode==='on'}};
};
function App(){
  const [cid,setCid]=useState('fixture');changeCid=setCid;
  const [debug,setDebug]=useState(false);
  return <div style={{padding:24,height:'100vh'}}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between'}}>
      <span style={{fontSize:13,color:'var(--text-secondary)'}}>本地安全 fixture · 当前对话</span>
      <Header key={cid} conversation={{id:cid,encrypted:false}} showAgentLoopDebug={debug} onToggleAgentLoopDebug={()=>setDebug(v=>!v)} onOpenInfo={()=>{}} onOpenDiag={()=>{}} onRefresh={()=>{}}/>
    </div>
  </div>;
}
createRoot(document.getElementById('root')).render(<App/>);
const tick=()=>new Promise(r=>setTimeout(r,100));
const item=()=>document.querySelector('[data-request-capture]');
const results=[];
const check=(v,label)=>{if(!v)throw Error(label);results.push(label);};
async function open(){document.querySelector('.conv-header-menu-trigger').click();await tick();document.querySelector('.conv-header-menu-more').dispatchEvent(new MouseEvent('mouseover',{bubbles:true}));await tick();}
window.callProbe=(async()=>{
 await tick();await open();
 check(item().textContent.trim()==='请求原文记录','fixed label while reading');
 check((item().getAttribute('aria-disabled') === 'true')&&item().querySelector('.conv-header-menu-capture-loading'),'right-side reading spinner');
 check(!item().querySelector('.startup-toggle'),'loading never shows false off switch');
 complete({enabled:false});await tick();
 check(item().getAttribute('aria-checked')==='false'&&item().querySelector('.startup-toggle:not(.is-on)'),'authoritative off switch');
 const before=calls.length;
 item().querySelector('.startup-toggle-thumb').dispatchEvent(new MouseEvent('click',{bubbles:true}));await tick();
 item().click();await tick();
 check(calls.length===before+1&&calls.at(-1).method==='POST','toggle/row has one mutation and ignores repeat click');
 check(item().textContent.trim()==='请求原文记录'&&item().querySelector('.conv-header-menu-capture-loading'),'fixed label and spinner while starting');
 complete({enabled:true});await tick();
 check(item().getAttribute('aria-checked')==='true'&&item().querySelector('.startup-toggle.is-on'),'only response turns switch on');
 mode='error';item().click();await tick();
 check(item().getAttribute('aria-checked')==='mixed'&&!item().querySelector('.startup-toggle'),'failed stop is unknown rather than off');
 check(document.querySelector('[role=status]').textContent.includes('状态未知'),'existing error feedback');
 mode='off';const beforeRetry=calls.length;item().click();await tick();
 check(calls.length===beforeRetry+1&&calls.at(-1).method==='GET','unknown click retries read only');
 check(item().textContent.trim()==='请求原文记录','fixed label after retry');
 mode='loading';item().focus();
 window.verifyKeyboard=async()=>{await tick();check((item().getAttribute('aria-disabled') === 'true')&&calls.at(-1).method==='POST','native Enter activates row without losing the submenu');complete({enabled:true});await tick();return {ok:true,results};};
 return {ok:true,results};
})().catch(error=>({ok:false,results,error:error.stack}));
window.prepareCallVisual=async(theme,view)=>{
 mode=view;document.documentElement.setAttribute('data-theme',theme);changeCid('visual-'+theme+'-'+view);await tick();await open();
 const rect=document.querySelector('[aria-label="更多对话选项"]').getBoundingClientRect();
 if(rect.left<0||rect.right>innerWidth||rect.bottom>innerHeight)throw Error('submenu offscreen');
 const track=item().querySelector('.startup-toggle'),thumb=item().querySelector('.startup-toggle-thumb');
 if(track){
   const box=track.getBoundingClientRect();
   if(box.width!==44||box.height!==24)throw Error('toggle must keep normal 44×24 CSS pixel size');
   const fill=getComputedStyle(track).backgroundColor,knob=getComputedStyle(thumb).backgroundColor;
   if(view==='on'&&(fill!==(theme==='dark'?'rgb(237, 237, 237)':'rgb(23, 23, 23)')||knob!==(theme==='dark'?'rgb(38, 38, 38)':'rgb(255, 255, 255)')))throw Error('active contrast did not reach the rendered control');
   if(getComputedStyle(thumb).transform!==(view==='on'?'matrix(1, 0, 0, 1, 20, 0)':'matrix(1, 0, 0, 1, 0, 0)'))throw Error('wrong thumb position');
   return {theme,view,fill,knob,width:box.width,height:box.height,dpr:devicePixelRatio};
 }
 return {theme,view,dpr:devicePixelRatio};
};
