// Isolated production-component integration preview; no app/executor launch or network.
const fs = require('fs'), path = require('path'), os = require('os');
const webpack = require('webpack'), babel = require('@babel/core');
const base = path.resolve(__dirname, '..');
const web = process.argv.includes('--web');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-cloud-ui-'));
const tab = fs.readFileSync(path.join(base, 'src/components/ChatTab.jsx'), 'utf8');
let button, hasTasks;
babel.traverse(babel.parseSync(tab, {babelrc:false, configFile:false, parserOpts:{plugins:['jsx']}}), {
  JSXElement(p) { if (p.node.openingElement.attributes.some(a => a.name?.name === 'data-tab-id')) button=tab.slice(p.node.start,p.node.end); },
  VariableDeclarator(p) { if(p.node.id.name==='tabHasTasks') hasTasks=tab.slice(p.node.init.start,p.node.init.end); },
});
if(!button || !hasTasks) throw Error('Production tab markup missing');
const abs = p => JSON.stringify(path.join(base,p));
const entry = `
import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import Pill from ${web ? JSON.stringify(path.resolve(base,'../FlopsWeb/src/components/ComposerExecutorPill.jsx')) : abs('src/components/ComposerExecutorPill.jsx')};
import Hover from ${abs('src/components/ConversationTabHoverCard.jsx')};
import {reduceBackgroundTasks} from ${abs('src/flops-chat-ui/backgroundTasks.js')};
import ${abs('src/app.css')};
const noop=()=>{};
function Tab({tasks,onHover}) {
 const c={id:'parent',title:'后台任务验收'}, panelRunningTasksById={parent:tasks}, tabStreaming=false;
 const tabHasTasks=${hasTasks};
 const tabCollapsed=false, tabAudible=false, tabUnread=false, tabStatusLabel=tabHasTasks?'后台任务运行中':'', conversationId='parent', tabDragId=null, tabDropTarget=null, cmdBadgeVisible=false;
 const toggleConversationTabCollapsed=noop,selectConversation=noop,hideTabHoverCard=noop,setTabContextMenu=noop,handleTabDragStart=noop,handleTabDragEnd=noop,handleTabDragOver=noop,handleTabDrop=noop,closeConversationTab=noop;
 const scheduleTabHoverCard=onHover;
 return ${button};
}
const devices=[{device_id:'mac',device_name:'主 Mac',online:true},{device_id:'linux',device_name:'Linux',online:true}];
window.calls=[];
const coreApi={
 localExecutorDevices:async()=>({devices}),
 localExecutorBgTasks:async({deviceId})=>{window.calls.push(deviceId); if(!['mac','linux'].includes(deviceId))throw Error('Cloud sent to executor');return {online:true,device_name:devices.find(d=>d.device_id===deviceId).device_name,tasks:[{task_id:deviceId+'-task',conversation_id:'parent',description:deviceId+' 后台任务',status:'running'}]};},
 localExecutorBgTaskDetail:async(args)=>{window.detailCalls=(window.detailCalls||0)+1;return {ok:true,task:{...args,status:'running'}};},
};
window.fetch=async url=>{
 const parts=url.split('/');let data;
 if(url==='/api/local_executor/devices') data=await coreApi.localExecutorDevices();
 else if(parts.length===5) data=await coreApi.localExecutorBgTasks({deviceId:parts[3]});
 else data=await coreApi.localExecutorBgTaskDetail({deviceId:parts[3],taskId:parts[5]});
 return {ok:true,json:async()=>data};
};
window.product=${JSON.stringify(web ? 'web' : 'desktop')};
function App(){
 const [state,setState]=useState({}), [hover,setHover]=useState(false);
 window.dispatchInbox=event=>setState(prev=>reduceBackgroundTasks(prev,event));
 window.state=state;
 const tasks=state.parent||{};
 return <main style={{padding:40,height:650,background:'#fff',color:'#223'}}>
 <h2>Flops 后台等待通知 · 本地集成预览</h2>
 <div style={{display:'flex'}}><Tab tasks={tasks} onHover={()=>setHover(true)}/></div>
 {hover&&<Hover conversation={{id:'parent',title:'后台任务验收'}} tasks={Object.entries(tasks).map(([id,t])=>({id,...t}))} unread={false} streaming={false} now={Date.now()} style={{left:40,top:145}}/>}
 <div style={{position:'absolute',right:60,bottom:55}}><Pill deviceIds={window.cloudOnly ? [] : ['mac','linux']} conversationId="parent" runningTasks={tasks} coreApi={coreApi} getAuthHeaders={noop} active/></div>
 </main>;
}
createRoot(document.getElementById('root')).render(<App/>);
window.fixture={type:'inbox_snapshot', tasks:{parent:['mac-task','linux-task']},cloud_revision:'1',cloud_tasks:{parent:{
 'flops:child-a':{kind:'flops_conversation',conversationId:'child-a',description:'核查共享状态链路',status:'waiting_notification',startedAt:new Date().toISOString()},
 'flops:child-b':{kind:'flops_conversation',conversationId:'child-b',description:'Flops 对话（标题不可用）',status:'waiting_notification'}
}}};
`;
fs.writeFileSync(path.join(out,'entry.jsx'),entry);
// The isolated task preview has no signed-in settings tree; use a fixed test zone.
fs.writeFileSync(path.join(out,'display-settings.js'),"export const useDisplaySettings=()=>({timeZone:'Asia/Shanghai'});");
fs.writeFileSync(path.join(out,'index.html'),'<meta charset="utf-8"><div id="root"></div><script src="bundle.js"></script>');
webpack({mode:'development',devtool:false,plugins:[new webpack.NormalModuleReplacementPlugin(/DisplaySettingsContext\.jsx$/,path.join(out,'display-settings.js'))],context:base,entry:path.join(out,'entry.jsx'),output:{path:out,filename:'bundle.js'},
 resolve:{modules:[path.join(base,'node_modules'),path.resolve(base,'../FlopsWeb/node_modules')],extensions:['.js','.jsx','.json']},resolveLoader:{modules:[path.join(base,'node_modules')]},
 module:{rules:[{test:/\.jsx?$/,exclude:/node_modules/,resolve:{fullySpecified:false},use:{loader:'babel-loader',options:{babelrc:false,configFile:false,presets:[require.resolve('@babel/preset-env'),require.resolve('@babel/preset-react')]}}},{test:/\.css$/,use:['style-loader','css-loader']},{test:/\.(svg|png|woff2?|ttf)$/,type:'asset/resource'}]},
},(err,stats)=>{
 if(err||stats.hasErrors()){console.error(err||stats.toString({all:false,errors:true}));process.exitCode=1;return;}
 fs.writeFileSync('/tmp/flops-cloud-ui-dir',out);console.log(out);
});
