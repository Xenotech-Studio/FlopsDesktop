import React, { useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ChatConversationMessages from '../../src/components/ChatConversationMessages.jsx';
import MessageDetailsModal from '../../src/components/MessageDetailsModal.jsx';
import ConversationHeaderMenu from '../../src/components/ConversationHeaderMenu.jsx';
import { useAgentLoopDebug } from '../../src/hooks/useAgentLoopDebug.js';
import { rawMessagesToLocal } from '../../src/utils/messageTransform.js';
import { selectedCallDetails } from '../../src/utils/llmCallGroups.js';
import { createAssistantChatStreamSession } from '../../src/lib/createAssistantChatStreamSession.js';
import { mergeDocumentBlocks } from '../../src/utils/mergeCallDocumentBlocks.js';
import protocol from 'call-protocol-fixture';
import '../../src/flowdoc-editor-core/PaperEditor.css';
import '../../src/app.css';
import '../../src/flops-chat-ui/chat-ui.css';
import '../../src/cowriter-desktop.css';
import '../../src/theme-desktop.css';

let networkCalls=0;
window.fetch = async () => { networkCalls++; throw new Error('Fixture forbids network'); };
const tick = () => new Promise(r => setTimeout(r, 100));
const results=[];
const check=(value,label)=>{if(!value)throw new Error(label);results.push(label);};
const raw=protocol.messages, history=rawMessagesToLocal(raw);
function stream(events){
  const session=createAssistantChatStreamSession({panelId:'fixture',coreApi:{},setStreamStatus(){},setCurrentAssistantBlocks(){},setStreamingText(){}});
  events.forEach(event=>session.onEvent(event));
  const blocks=session.getLocalAssistantBlocks();session.cancelPendingSync();return blocks;
}
const live=stream(protocol.events), replay=stream(protocol.replay);
let setMode, setCid, toggleDebug, debug;
function App(){
  const [mode,changeMode]=useState('history');setMode=changeMode;
  const [cid,changeCid]=useState('fixture-a');setCid=changeCid;
  const preference=useAgentLoopDebug();debug=!!preference.enabledByConversation[cid];toggleDebug=()=>preference.toggle(cid);
  const [selected,setSelected]=useState(null);const scroll=useRef(null),files=useRef({});
  const streaming=mode==='stream';
  return <div className="chat-panel" style={{height:'100vh',padding:'16px 32px',overflow:'auto'}} ref={scroll}>
    <div style={{display:'flex',justifyContent:'space-between',marginBottom:12}}>
      <span style={{fontSize:12,opacity:.6}}>安全本地协议 fixture · 不连接账号或模型</span>
      <ConversationHeaderMenu key={cid} conversation={{id:cid,encrypted:true}} showAgentLoopDebug={debug} onToggleAgentLoopDebug={toggleDebug} onOpenInfo={()=>{}} onOpenDiag={()=>{}} onRefresh={()=>{}} />
    </div>
    <ChatConversationMessages messages={streaming?[{role:'user',content:'本地流式验收'}]:history} rawServerMessages={raw}
      panelId={cid} showAgentLoopDebug={debug} chatMessagesScrollRef={scroll} nonVirtual loading={streaming}
      streamingText={streaming?'连续纯文本':''} streamBlocksForUi={streaming?mergeDocumentBlocks(live):[]}
      currentAssistantBlocks={streaming?live:[]} liveInjections={[]} usageByAssistantIdx={{}}
      toolCardViewMode={{}} setToolCardMode={()=>{}} stickyExpandVisibleByKey={{}} fileCardScrollRefs={files}
      editingUserAfterIndex={null} setEditingUserAfterIndex={()=>{}} onShowMessageDetails={setSelected}/>
    <MessageDetailsModal open={!!selected} message={selected} onClose={()=>setSelected(null)}/>
  </div>;
}
createRoot(document.getElementById('root')).render(<App/>);
const close=async()=>{document.querySelector('.message-details-modal-close')?.click();document.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));await tick();};
const context=async node=>{node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:400,clientY:220}));await tick();};
const detail=async()=>{[...document.querySelectorAll('[role=menuitem]')].find(n=>n.textContent.includes('显示消息详情')).click();await tick();};
const more=async()=>{if(!document.querySelector('.conv-header-menu-dropdown'))document.querySelector('.conv-header-menu-trigger').click();await tick();document.querySelector('.conv-header-menu-more').click();await tick();};
const text=()=>document.querySelector('.message-details-text')?.textContent;
window.callProbe=(async()=>{
  await tick();
  check(document.querySelectorAll('.assistant-bubble').length===1,'one run remains one bubble');
  check(!document.querySelector('.llm-call-boundary'),'default has no debug lines or details shortcuts');
  for(const blocks of [live,replay]){
    for(const msg of raw.filter(m=>m.role==='assistant')){
      const id=JSON.stringify([msg.metadata.llm.run_id,msg.metadata.llm.request_id]);
      const selected=selectedCallDetails({blocks,_llmCallId:id});
      check(selected.text===(msg.content||''),'stream/replay body equals persisted call '+msg.metadata.llm.step);
      check(selected.calls[0]?.prompt_tokens===msg.metadata.llm.prompt_tokens,'stream/replay usage equals persisted call '+msg.metadata.llm.step);
    }
    check(!blocks.some(b=>b.content?.includes('discard retry partial')),'failed attempt removed');
  }
  const cancelled=stream(protocol.cancel_events);
  const cancelMeta=protocol.cancel_messages.at(-1).metadata.llm;
  const cancelId=JSON.stringify([cancelMeta.run_id,cancelMeta.request_id]);
  const cancelDetail=selectedCallDetails({blocks:cancelled,_llmCallId:cancelId});
  check(cancelDetail.text==='cancel partial'&&cancelDetail.reasoning==='cancel thought','cancelled call keeps its own partial and thinking');
  check(!cancelDetail.calls.some(c=>c.prompt_tokens),'cancelled call never borrows previous usage');
  const continued=stream([...protocol.events,{type:'llm_call_start',llm_call:{run_id:'event-continuation',request_id:'next-call',step:1,attempt:1}},
    {content:'event continuation',llm_call:{run_id:'event-continuation',request_id:'next-call',step:1,attempt:1}}]);
  check(new Set(continued.map(b=>b.llm_call.id)).size===6,'event continuation with step reset stays a separate call');
  await context(document.querySelectorAll('.assistant-text-block')[1]);await detail();
  check(text()==='第二段正文，来自第二次 LLM 调用。','markdown menu selects owning call');
  check(document.querySelector('.message-details-modal').textContent.includes('第 2 次调用的思考')&&!document.querySelector('.message-details-modal').textContent.includes('第 1 次调用的思考'),'thought belongs to selected call');
  const temperature=[...document.querySelectorAll('.message-details-modal dt')].find(n=>n.textContent==='temperature');
  check(temperature?.nextElementSibling.textContent==='0.2','parameters belong to selected call');await close();
  await context(document.querySelectorAll('.thinking-block')[1]);await detail();
  check(text()==='第二段正文，来自第二次 LLM 调用。','thinking menu selects owning call');await close();
  const tools=document.querySelectorAll('.tool-card');check(tools.length===4,'multi-tool and tool-only cards rendered');
  await context(tools[3]);
  check(document.querySelector('.tool-card-context-menu').textContent.includes('复制调用参数 JSON')&&document.querySelector('.tool-card-context-menu').textContent.includes('复制返回结果 JSON'),'original tool copy actions retained');
  await detail();check(text()==='（无文本内容）','tool-only menu never borrows another call body');await close();
  await more();const option=document.querySelector('[role=menuitemcheckbox]');check(option.textContent==='显示代理循环调试'&&option.getAttribute('aria-checked')==='false','real more submenu has unchecked exact label');
  const before=networkCalls;option.click();await tick();check(networkCalls===before,'debug toggle causes no request');
  check(document.querySelectorAll('.llm-call-boundary').length===5,'opt-in shows five actual calls');
  check(option.getAttribute('aria-checked')==='true','toggle has checked state');await close();
  setCid('fixture-b');await tick();check(!document.querySelector('.llm-call-boundary'),'other conversation defaults off');
  setCid('fixture-a');await tick();check(document.querySelectorAll('.llm-call-boundary').length===5,'original conversation keeps session-only choice');
  toggleDebug();await tick();check(!document.querySelector('.llm-call-boundary'),'turning off restores normal chat');
  toggleDebug();setMode('stream');await tick();check(document.querySelectorAll('.llm-call-boundary').length===5,'stream uses same actual calls after retry');
  document.querySelectorAll('.llm-call-boundary button')[4].click();await tick();check(text()==='连续纯文本：第二段','live selected consecutive text isolated');await close();
  setMode('history');await tick();check(document.querySelectorAll('.llm-call-boundary').length===5,'refresh uses same five groups');
  toggleDebug();await tick();return {ok:true,results};
})().catch(error=>({ok:false,results,error:error.stack}));
window.prepareCallVisual=async(theme,view)=>{
  document.documentElement.setAttribute('data-theme',theme);await close();setMode(view==='stream'?'stream':'history');
  if(debug!==(view!=='default'&&view!=='tool-menu'))toggleDebug();await tick();
  if(view==='detail'){document.querySelectorAll('.llm-call-boundary button')[1].click();await tick();}
  if(view==='tool-menu')await context(document.querySelectorAll('.tool-card')[3]);
  if(view==='submenu')await more();
};
