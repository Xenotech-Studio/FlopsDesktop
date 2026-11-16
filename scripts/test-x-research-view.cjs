const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const babel=require('@babel/core'),React=require('react'),{act}=React,{createRoot}=require('react-dom/client'),{JSDOM}=require('jsdom');
const base=path.resolve(__dirname,'..');
function loadView(){const cache=new Map();function load(file){
 if(file.endsWith('.css'))return {};
 if(file.endsWith('/flops-chat-ui'))return {ChatMessageList:load(path.join(file,'ChatMessageList.jsx')).default,ConversationIdContext:React.createContext(''),ToolCardDiagContext:React.createContext(()=>{}),ToolBlockRenderer:()=>null};
 if(file.endsWith('/flops-chat-ui/ToolBlock/index.js'))return {ToolBlockRenderer:()=>null};
 if(file.endsWith('/MarkdownContent.jsx'))return {__esModule:true,default:({text})=>React.createElement('p',null,text)};
 if(file.endsWith('/UserMessageContent.jsx'))return {__esModule:true,default:({content})=>React.createElement('p',null,content)};
 if(file.endsWith('/ThinkingBlock.jsx'))return {__esModule:true,default:()=>null};
 if(file.endsWith('/escClaimRegistry.js'))return {useEscClaim:()=>{}};
 if(cache.has(file))return cache.get(file).exports;
 const mod={exports:{}};cache.set(file,mod);const code=babel.transformSync(fs.readFileSync(file,'utf8'),{filename:file,babelrc:false,configFile:false,presets:[['@babel/preset-env',{targets:{node:'current'}}],['@babel/preset-react',{runtime:'automatic'}]]}).code;
 vm.runInNewContext(code,{module:mod,exports:mod.exports,window,document,console,URL,setTimeout,clearTimeout,require:n=>n.startsWith('.')?load(path.resolve(path.dirname(file),n)):require(n)});return mod.exports;
 }return load(path.join(base,'src/components/SubagentViewModal.jsx')).default;}

test('actual cloud view -> raw transform -> shared ChatMessageList: correct parent, citations/summary and no ordinary-open action',async()=>{
 const dom=new JSDOM('<main id="root"></main>',{url:'http://localhost/'});global.window=dom.window;global.document=dom.window.document;global.IS_REACT_ACT_ENVIRONMENT=true;
 const Modal=loadView(),root=createRoot(document.getElementById('root')),calls=[];
 const core={getSubagentView:async p=>{calls.push(p);return {success:true,research_usage:{cost_status:'unknown',cost_usd:null},execution_status:'done',search_performed:false,messages_full:[{role:'assistant',content:'research answer',reasoning_content:'safe research summary',metadata:{responses_display:[{event:'citations',citations:[{url:'https://x.com/fixture',title:'fixture source'}]}]}}]}},getExecutorSubagentView:()=>assert.fail('executor route')};
 try{
  await act(async()=>root.render(React.createElement(Modal,{isOpen:true,onClose(){},targetSessionId:'child-fixture',parentConversationId:'parent-fixture',agentType:'grok',coreApi:core,onOpenConversation:()=>assert.fail('ordinary chat')})));
  assert.equal(calls[0].parent_conversation_id,'parent-fixture');assert.equal(calls[0].conversation_id,'child-fixture');assert.equal(calls[0].agent_type,'grok');
  assert.match(document.body.textContent,/Grok · X研究/);assert.match(document.body.textContent,/费用未知/);assert.match(document.body.textContent,/未执行X检索/);assert.match(document.body.textContent,/https:\/\/x.com\/fixture/);assert.equal(document.querySelector('[aria-label="打开原对话"]'),null);
  let resolveOld;
  const racingCore={getSubagentView:p=>p.conversation_id==='old-child'?new Promise(resolve=>{resolveOld=resolve}):Promise.resolve({success:true,messages_full:[{role:'assistant',content:'fresh child result'}]})};
  const show=id=>act(async()=>root.render(React.createElement(Modal,{isOpen:true,onClose(){},targetSessionId:id,parentConversationId:'parent-fixture',agentType:'grok',coreApi:racingCore})));
  await show('old-child');await show('new-child');
  await act(async()=>resolveOld({success:true,messages_full:[{role:'assistant',content:'STALE CHILD'}]}));
  assert.match(document.body.textContent,/fresh child result/);assert.doesNotMatch(document.body.textContent,/STALE CHILD/);

 }finally{await act(()=>root.unmount());dom.window.close();delete global.window;delete global.document;delete global.IS_REACT_ACT_ENVIRONMENT;}
});
