// Real panel + production styles; synthetic service data only. No layout mocks.
const fs=require('fs'),os=require('os'),path=require('path'),{spawnSync}=require('child_process');
const root=path.resolve(__dirname,'..'),out=fs.mkdtempSync(path.join('/tmp','flops-option-scroll-'));
fs.writeFileSync(path.join(out,'entry.jsx'),`
import React from 'react';import {createRoot} from 'react-dom/client';
import Panel from ${JSON.stringify(path.join(root,'src/components/ChatConversationPanel.jsx'))};
import {mountBrowserNavigationKeys} from ${JSON.stringify(path.join(root,'src/shortcuts/browserNavigationKeys.js'))};
mountBrowserNavigationKeys(window.probeBrowser);
${['app.css','flops-chat-ui/chat-ui.css','cowriter-desktop.css','theme-desktop.css'].map(x=>'import '+JSON.stringify(path.join(root,'src',x))+';').join('\n')}
window.flopsCore={platform:'darwin'};
const messages=Array.from({length:60},(_,i)=>({role:i%2?'assistant':'user',content:'Message '+i+'\\n'+('Long conversation text. '.repeat(25)),_msg_id:'m'+i}));
let run=0;window.publishMessage=()=>{run++;messages.push({role:'user',content:'New message '+run+' '+('updated text '.repeat(300)),_msg_id:'new'+run});window.dispatchEvent(new CustomEvent('flopsInboxConversationRun',{detail:{conversationId:'one',running:true,runId:'probe-'+run}}));};
const api={browser:window.probeBrowser,getConversation:async id=>({conversation:{id,messages,active_chat_v2_run_id:run?'probe-'+run:null}}),getComposerDraft:async()=> 'First line\\nSecond line\\nThird line',saveComposerDraft:async()=>{}};
window.fetch=async()=>({ok:true,json:async()=>({})});
function App(){const [active,setActive]=React.useState('one');window.selectPanel=setActive;return <div className="app"><button id="outside">Outside</button><input id="external-input"/><textarea id="external-textarea"/>{['one','two'].map(id=><div key={id} data-panel={id} style={{display:id===active?'flex':'none',height:'700px',width:'900px',flexDirection:'column'}}><Panel panelId={id} isActive={id===active} coreApi={api} effectiveModelOptions={[]} selectedModel="test" selectedModelLabel="Test" showTokenUsageInChat={false} onError={console.error}/></div>)}</div>}
createRoot(document.getElementById('root')).render(<App/>);`);
const focusMethod=fs.readFileSync(path.join(root,'bridge/preload.js'),'utf8').match(/^    focusChatComposer:.*$/m)[0];
fs.writeFileSync(path.join(out,'preload.cjs'),`const {contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('probeBrowser',{${focusMethod}onNavigationKey:fn=>{ipcRenderer.on('browser:navigation-key',(_e,data)=>fn(data));return ()=>{};}});`);
fs.writeFileSync(path.join(out,'index.html'),'<!doctype html><meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
fs.copyFileSync(path.join(__dirname,'fixtures/chat-option-scroll-electron.cjs'),path.join(out,'electron.cjs'));
const webpack=require('webpack'),config=require('../config/webpack.config');
webpack({...config,mode:'development',devtool:false,entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},plugins:[],optimization:{minimize:false}},(err,stats)=>{
 if(err||stats.hasErrors()){console.error(err||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
 console.log('Artifacts:',out);const r=spawnSync(path.join(root,'node_modules/.bin/electron'),[path.join(out,'electron.cjs'),'--user-data-dir='+path.join(out,'profile'),'--probe-root='+root],{stdio:'inherit'});process.exitCode=r.status??1;
});
