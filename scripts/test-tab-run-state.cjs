// Build an isolated browser fixture from production handlers and unchanged ChatTab JSX.
// No business requests: /meta responses are controlled at the transport boundary.
const fs=require('fs'),path=require('path'),os=require('os'),babel=require('@babel/core'),webpack=require('webpack');
const base=path.resolve(__dirname,'..'), out=fs.mkdtempSync(path.join(os.tmpdir(),'flops-tab-run-'));
const read=p=>fs.readFileSync(path.join(base,p),'utf8');
const parse=s=>babel.parseSync(s,{babelrc:false,configFile:false,parserOpts:{plugins:['jsx']}});
const before=process.argv.includes('--before');
const historical=p=>require('child_process').execFileSync('git',['show','66fad95326e9c5584ac1c2125202e3e2c2aee509:'+p],{cwd:base,encoding:'utf8'});
const app=before?historical('src/index.js'):read('src/index.js'),tab=read('src/components/ChatTab.jsx'),panel=read('src/components/ChatConversationPanel.jsx');
let inbox,callback,button,oldEffect;
if(before){const old=historical('src/components/ChatConversationPanel.jsx');babel.traverse(parse(old),{CallExpression(p){const text=old.slice(p.node.start,p.node.end);if(p.node.callee.name==='useEffect'&&text.includes('onStreamingChange(panelId, true)'))oldEffect=text;}});}const declarations={}; const streams=[],names=new Set(),reads=[];
babel.traverse(parse(app),{VariableDeclarator(p){if(p.node.id.name==='onInbox')inbox=app.slice(p.node.init.start,p.node.init.end);if(p.node.id.name==='onPanelStreamingChange')callback=app.slice(p.node.init.start,p.node.init.end);}});
babel.traverse(parse(tab),{JSXElement(p){if(p.node.openingElement.attributes.some(a=>a.name?.name==='data-tab-id'))button=tab.slice(p.node.start,p.node.end);},VariableDeclarator(p){if(['tabStreaming','tabHasTasks'].includes(p.node.id.name))declarations[p.node.id.name]=tab.slice(p.node.init.start,p.node.init.end);}});
babel.traverse(parse(panel),{VariableDeclarator(p){if(p.node.id.name==='activityTicket'){const begin=p.parentPath.node.start;const end=panel.indexOf('});',panel.indexOf("type: 'snapshot'",begin))+3;reads.push(panel.slice(begin,end));}},ReferencedIdentifier(p){names.add(p.node.name);},CallExpression(p){if(p.node.callee.name==='createAssistantChatStreamSession')streams.push(panel.slice(p.node.arguments[0].start,p.node.arguments[0].end));}});
if(!inbox||!callback||!button||streams.length!==4)throw Error('Production wiring not found');
const imp=p=>JSON.stringify(path.join(base,p));
const entry=`
import React,{useCallback,useState,useRef,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import {createConversationRunState} from ${imp('src/lib/conversationRunState.js')};
import {createAssistantChatStreamSession} from ${imp('src/lib/createAssistantChatStreamSession.js')};
import {reduceBackgroundTasks} from ${imp('src/flops-chat-ui/backgroundTasks.js')};
import ${imp('src/app.css')};
const noop=()=>{};
const evidence=[], server={}, requests=[];let defer=false,api;
const ids=['261fb6bd894e4e3b945d28ca5b4a74a5','94c595acf08d4b5a84e3bddda71adc49'];
const coreApi={getConversationMeta: id=>defer?new Promise(resolve=>requests.push({id,resolve})):Promise.resolve({conversation:{active_chat_v2_run_id:server[id]||null}})};
function Tab({id,panelStreamingById,panelRunningTasksById}) {
 const c={id,title:id===ids[0]?'18:10 done → 18:12 idle → 18:20 task running':'16:11:42 done → idle'};
 const tabStreaming=${declarations.tabStreaming};const tabHasTasks=${declarations.tabHasTasks};
 const tabCollapsed=false,tabAudible=false,tabUnread=false,tabStatusLabel=tabStreaming?'正在运行':tabHasTasks?'后台任务运行中':'',conversationId=ids[0],tabDragId=null,tabDropTarget=null,cmdBadgeVisible=false;
 const toggleConversationTabCollapsed=noop,selectConversation=noop,hideTabHoverCard=noop,setTabContextMenu=noop,handleTabDragStart=noop,handleTabDragEnd=noop,handleTabDragOver=noop,handleTabDrop=noop,closeConversationTab=noop,scheduleTabHoverCard=noop;
 return ${button};
}
function App(){
 const [panelStreamingById,setPanelStreamingById]=useState({});
 const [tasks,setPanelRunningTasksById]=useState({});
 const runStateRef=useRef(null);
 if(!runStateRef.current)runStateRef.current=createConversationRunState({read:coreApi.getConversationMeta,publish:setPanelStreamingById});
 const onPanelStreamingChange=${callback};
 const [loading,setLoading]=useState(false);
 const onStreamingChange=onPanelStreamingChange,panelId=ids[0];
 ${oldEffect||''}
 window.setFixtureLoading=setLoading;
 const setPanelUnreadById=noop,session={device_id:'fixture'};
 const onInbox=${inbox};
 api={onInbox,onPanelStreamingChange,runStateRef,tasks,panelStreamingById};
 return <main style={{padding:30,background:'white',height:400}}><h2>Production handler / ChatTab DOM regression fixture</h2><p>Isolated synthetic event replay — no live business session</p>{ids.map(id=><Tab key={id} id={id} panelStreamingById={panelStreamingById} panelRunningTasksById={tasks}/>)}</main>;
}
flushSync(()=>createRoot(document.getElementById('root')).render(<App/>));
const tick=()=>new Promise(r=>setTimeout(r,0));
const step=async fn=>{flushSync(fn);await tick();await tick();};
function expect(id,expected,label){const el=document.querySelector('[data-tab-id="'+id+'"]');const actual=el.querySelector('.conversation-tab-stream-spinner')?'spinner':el.querySelector('.conversation-tab-task-icon')?'clock':'none';if(actual!==expected)throw Error(label+': '+actual+' != '+expected);if(!!api.panelStreamingById[id] !== (expected==='spinner'))throw Error(label+': data source mismatch');evidence.push({label,id,actual,source:!!api.panelStreamingById[id]});}
function stream(id,index=0){
 const env=Object.fromEntries(${JSON.stringify([...names])}.map(n=>[n,noop]));
 Object.assign(env,{panelId:id,coreApi,onStreamingChange:api.onPanelStreamingChange,contextUsage:{acceptEvent:noop,history:noop,finish:noop},resumeStreamCbRef:{current:{onConversationMetaUpdate:noop,mergeUsage:noop,hydrate:noop,applyLayout:noop}},v2ResumeRunId:null});
 const options=Function('env','with(env){return ('+${JSON.stringify(streams)}[index]+');}')(env);
 return createAssistantChatStreamSession(options);
}
window.runChecks=async()=>{
 const [a,b]=ids;let s;
 if(${before}) {
  await step(()=>{window.setFixtureLoading(true);api.onInbox({type:'conversation_run',conversation_id:a,run_id:'old',running:false})});
  await step(()=>window.setFixtureLoading(false));
  expect(a,'spinner','BEFORE: terminal before loading effect leaves spinner after loading=false');
  await step(()=>api.onInbox({type:'inbox_snapshot',running:{},tasks:{[a]:['task']}}));expect(a,'clock','BEFORE: snapshot briefly corrects');
  await step(()=>api.onInbox({type:'conversation_run',conversation_id:a,run_id:'old',running:true}));expect(a,'spinner','BEFORE: queued old true revives spinner');
  window.evidence=evidence;return evidence;
 }

 for(let i=0;i<4;i++){
  await step(()=>{s=stream(a,i)});expect(a,'spinner','local begin path '+i);
  await step(()=>{server[a]='path-'+i;s.onEvent({type:'v2_run',run_id:server[a]})});expect(a,'spinner','identity path '+i);
  await step(()=>{server[a]='';s.onEvent({done:true})});expect(a,'none','stream done without inbox path '+i);
  await step(()=>{server[a]='path-'+i;s.onEvent({type:'v2_run',run_id:server[a]})});expect(a,'none','late stream true path '+i);
  await step(()=>s.cancelPendingSync());
 }
 // Precise reported time boundaries; f4599f03 suffix was not supplied, never invent it.
 await step(()=>{server[a]='f4599f03-prefix';s=stream(a);s.onEvent({type:'v2_run',run_id:server[a]})});expect(a,'spinner','261fb main run');
 await step(()=>{server[a]='';s.onEvent({done:true})});expect(a,'none','261fb 18:10:34 done');
 await step(()=>api.onInbox({type:'inbox_snapshot',running:{},tasks:{[a]:['ef57749b0c774189b59bb9ccddf0acd2']}}));expect(a,'clock','261fb 18:12:37 idle + one task');
 await step(()=>api.onInbox({type:'conversation_run',conversation_id:a,run_id:'f4599f03-prefix',running:true}));expect(a,'clock','261fb queued old true after snapshot');
 await step(()=>api.onInbox({type:'task_status',conversation_id:a,task_id:'ef57749b0c774189b59bb9ccddf0acd2',status:'running'}));expect(a,'clock','261fb 18:20 task running');
 let other;await step(()=>{server[b]='887916407eae4fe1a4128cbe8993da2d';other=stream(b);other.onEvent({type:'v2_run',run_id:server[b]})});expect(b,'spinner','94c original run');
 await step(()=>{server[b]='';api.onInbox({type:'conversation_run',conversation_id:b,run_id:'887916407eae4fe1a4128cbe8993da2d',running:false})});expect(b,'none','94c 16:11:42 inbox terminal before stream done');
 await step(()=>other.onEvent({done:true}));expect(b,'none','94c duplicate terminal');expect(a,'clock','other tab unchanged');
 // New run + late old false must still show a real spinner above background tasks.
 let next;await step(()=>{server[a]='new';next=stream(a);next.onEvent({type:'v2_run',run_id:'new'})});expect(a,'spinner','new run with task');
 await step(()=>{s.onEvent({done:true});api.onInbox({type:'conversation_run',conversation_id:a,run_id:'f4599f03-prefix',running:false})});expect(a,'spinner','old done and false cannot clear new');
 // Execute the three actual boot/hydrate/meta GET blocks with controlled IPC.
 for(const code of ${JSON.stringify(reads)}) {
  const env={cid:b,panelId:b,coreApi,onStreamingChange:api.onPanelStreamingChange,CHAT_MESSAGES_INITIAL_LIMIT:10,options:{},cancelled:false,markEotStage:noop};
  coreApi.getConversation=coreApi.getConversationMeta;
  await Function('env','with(env){return (async()=>{'+code+'})()}')(env);
 }
 // GET started before a local new-run transition cannot clear it.
 let ticket;await step(()=>{ticket=api.onPanelStreamingChange(b,false,{type:'read'});other=stream(b);server[b]='overlap';other.onEvent({type:'v2_run',run_id:'overlap'});api.onPanelStreamingChange(b,false,{type:'snapshot',ticket,conversation:{}})});expect(b,'spinner','old hydrate idle vs new run');
 await step(()=>{server[b]='';api.onInbox({type:'inbox_snapshot',running:{[b]:true},tasks:api.tasks})});expect(b,'none','missed terminal + stale snapshot reconciles meta idle');
 await step(()=>{server[a]='';api.onInbox({type:'inbox_snapshot',running:{},tasks:{[a]:['ef57749b0c774189b59bb9ccddf0acd2']}})});expect(a,'clock','worker restart snapshot clears missing done');
 // Previously unseen replay arriving after idle must also converge.
 let replay;await step(()=>{replay=stream(b);replay.onEvent({type:'v2_run',run_id:'unseen-old'})});expect(b,'none','first old replay after idle reconciles');
 // Request completion inversion on reconnect.
 defer=true;await step(()=>api.onInbox({type:'conversation_run',conversation_id:b,running:true,run_id:'stale'}));
 await step(()=>api.onInbox({type:'conversation_run',conversation_id:b,running:false,run_id:'stale'}));
 await step(()=>requests.pop().resolve({conversation:{}}));
 await step(()=>requests.pop().resolve({conversation:{active_chat_v2_run_id:'stale'}}));expect(b,'none','older request response ignored');defer=false;
 await step(()=>api.onInbox({type:'cloud_background',cloud_revision:'10',cloud_tasks:{[a]:{'cloud-child':{kind:'flops_conversation',status:'waiting_notification'}}}}));expect(a,'clock','cloud notification outstanding');
 await step(()=>api.onInbox({type:'task_status',conversation_id:a,task_id:'ef57749b0c774189b59bb9ccddf0acd2',status:'exited'}));expect(a,'clock','executor done cloud still waiting');
 await step(()=>api.onInbox({type:'cloud_background',cloud_revision:'11',cloud_tasks:{}}));expect(a,'none','notification receipt clears final clock');
 await step(()=>api.onInbox({type:'cloud_background',cloud_revision:'10',cloud_tasks:{[a]:{'cloud-child':{kind:'flops_conversation'}}}}));expect(a,'none','old cloud revision ignored');
 let rejected;await step(()=>{rejected=stream(b)});expect(b,'spinner','pending request optimism');
 await step(()=>rejected.cancelPendingSync());expect(b,'none','failed request releases optimism');
 let welcome;await step(()=>{server[b]='welcome';welcome=stream('');welcome.onEvent({type:'v2_run',conversation_id:b,run_id:'welcome'})});expect(b,'spinner','welcome assigned identity');
 await step(()=>{server[b]='';welcome.onEvent({done:true})});expect(b,'none','welcome done converges');
 // Failed/aborted local request releases only optimism, confirmed server run survives.
 let aborted;await step(()=>{server[b]='still-live';aborted=stream(b);aborted.onEvent({type:'v2_run',run_id:'still-live'});aborted.cancelPendingSync()});expect(b,'spinner','unsubscribe does not stop server');
 await step(()=>{server[b]='';api.onInbox({type:'inbox_snapshot',running:{},tasks:{[a]:['ef57749b0c774189b59bb9ccddf0acd2']}})});expect(b,'none','foreground snapshot convergence');expect(a,'clock','final incident screenshot');
 window.evidence=evidence;return evidence;
};
`;
fs.writeFileSync(path.join(out,'entry.jsx'),entry);fs.writeFileSync(path.join(out,'index.html'),'<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
const config=require('../config/webpack.config.js');
webpack({...config,mode:'development',devtool:false,entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},plugins:config.plugins.filter(p=>p.constructor.name!=='HtmlWebpackPlugin'),resolve:{...config.resolve,modules:[path.join(base,'node_modules')]},resolveLoader:{modules:[path.join(base,'node_modules')]},devServer:undefined},(err,stats)=>{
 if(err||stats.hasErrors()){console.error(err||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
 fs.writeFileSync('/tmp/flops-tab-run-fixture-dir',out);console.log(out);
});
