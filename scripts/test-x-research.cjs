const {test}=require('node:test'), assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const babel=require('@babel/core'),React=require('react'),{act}=React,{createRoot}=require('react-dom/client'),{renderToStaticMarkup}=require('react-dom/server'),{JSDOM}=require('jsdom');
const {renderSettings,elements}=require('./helpers/settings-render.cjs');
const base=path.resolve(__dirname,'..');
function loader(){const modules=new Map();function load(file){if(file.endsWith('.css'))return {};if(modules.has(file))return modules.get(file).exports;const module={exports:{}};modules.set(file,module);const code=babel.transformSync(fs.readFileSync(file,'utf8'),{filename:file,babelrc:false,configFile:false,presets:[['@babel/preset-env',{targets:{node:'current'}}],['@babel/preset-react',{runtime:'automatic'}]]}).code;vm.runInNewContext(code,{module,exports:module.exports,window:global.window,document:global.document,console,URL,require:n=>n.startsWith('.')?load(path.resolve(path.dirname(file),n)):require(n)});return module.exports;}return load;}
const config={all_models:{},allowlist_provider_catalog:[{key:'xai',label:'Grok / xAI',auth_type:'api_key',purposes:['x_research'],test_modes:['auth_only']}],specialist_configs:{x_research:{configured:false,enabled:false,state:'needs_key'}}};

test('actual Settings includes specialist with no ordinary models in all three states; picker and stale BYOK modal isolation',()=>{
 for(const [configured,enabled,label] of [[false,false,'未配置密钥'],[true,false,'已停用'],[true,true,'已启用']]){
  const {html,tree}=renderSettings({modelConfigForSettings:{...config,specialist_configs:{x_research:{configured,enabled}}}});
  assert.match(html,/仅用于X信息检索专项subagent，不作为主对话模型/);assert.ok(html.includes(label));
  assert.equal(elements(tree,n=>n.props?.['data-purpose']==='x_research').length,1);
  assert.equal(elements(tree,n=>n.props?.className?.includes('allowlist-checkbox-row')).length,0);
 }
 const {tree}=renderSettings({modelConfigForSettings:config},{step:'pick'});
 assert.ok(elements(tree,n=>n.type==='button'&&n.props.children==='Grok / xAI').length);
 const stale=renderSettings({modelConfigForSettings:config},{step:'manage',provider:'xai'});
 assert.equal(elements(stale.tree,n=>n.props?.name==='flops-provider-key').length,0);
});

test('real specialist DOM: auth-only, double-click guard, save failure, enable failure preserves saved key state, retry and disable',async()=>{
 const dom=new JSDOM('<main id="root"></main>',{url:'http://localhost/'});global.window=dom.window;global.document=dom.window.document;global.IS_REACT_ACT_ENVIRONMENT=true;
 const Component=loader()(path.join(base,'src/components/XResearchSettings.jsx')).default;const root=createRoot(document.getElementById('root'));
 let key=0,closed=0,saveFail=false,enableFail=false,state={configured:false,enabled:false};const calls=[];
 const response=()=>({...config,specialist_configs:{x_research:{...state}}});
 const core={testProviderKey:async p=>{calls.push(['test',p]);return {ok:true,message:'仅鉴权通过，未进行推理',tested:'auth_only',inference_tested:false,billable_inference:false}},setProviderKey:async p=>{calls.push(['key',p]);if(saveFail)throw Error('save failed');state={...state,configured:!!p.api_key,enabled:p.api_key?state.enabled:false};return response()},setSpecialistConfig:async p=>{calls.push(['enable',p]);if(enableFail)throw Error('enable failed');state.enabled=p.enabled;return response()}};
 const render=()=>act(async()=>root.render(React.createElement(Component,{key:++key,config:{...state,limits:{max_turns:3,max_output_tokens:3000,timeout_seconds:120}},coreApi:core,onChanged:async()=>calls.push(['changed']),onClose:()=>closed++})));
 const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent===text);
 const input=async text=>act(()=>{const el=document.querySelector('input[type=password]');Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(el,text);el.dispatchEvent(new window.Event('input',{bubbles:true}));el.dispatchEvent(new window.Event('change',{bubbles:true}));});
 try{
  await render(); assert.ok(button('保存并启用X检索').disabled);
  assert.equal(document.querySelector('input[type=number]'),null);
  assert.doesNotMatch(document.body.textContent,/最大轮次|输出上限|超时秒数/);
  assert.match(document.body.textContent,/研究至正常完成，可随时停止/);
  // React's real DOM event plumbing uses the input handler through react-dom test utility.
  const change=async text=>act(()=>{const el=document.querySelector('input[type=password]');const props=el[Object.keys(el).find(k=>k.startsWith('__reactProps'))];props.onChange({target:{value:text}});});
  await change('fixture-key');await act(async()=>{button('检查密钥').click();button('检查密钥').click()});assert.equal(calls.filter(c=>c[0]==='test').length,1);assert.equal(calls[0][1].mode,'auth_only');assert.match(document.body.textContent,/仅鉴权通过，未进行推理/);assert.doesNotMatch(document.body.textContent,/测试成功，可以使用/);
  saveFail=true;await act(async()=>button('保存并启用X检索').click());assert.equal(closed,0);assert.equal(calls.filter(c=>c[0]==='enable').length,0);assert.equal(document.querySelector('input[type=password]').value,'fixture-key');
  saveFail=false;enableFail=true;await act(async()=>button('保存并启用X检索').click());assert.equal(closed,0);assert.match(document.body.textContent,/Key 已保存/);assert.equal(document.querySelector('input[type=password]').value,'');assert.equal(calls.find(c=>c[0]==='key')[1].purpose,'x_research');
  const saved=calls.filter(c=>c[0]==='key').length;enableFail=false;await act(async()=>button('保存并启用X检索').click());assert.equal(closed,1);assert.equal(calls.filter(c=>c[0]==='key').length,saved);
  await render();assert.ok(button('保存（保持启用）'));await act(async()=>button('保存（保持启用）').click());assert.equal(calls.filter(c=>c[0]==='enable').at(-1)[1].enabled,true);await act(async()=>button('停用X检索').click());assert.ok(button('仅保存'));
  await act(async()=>button('仅保存').click());
  assert.equal(calls.filter(c=>c[0]==='enable').at(-1)[1].enabled,false);
  for(const [,payload] of calls.filter(c=>c[0]==='enable')) assert.deepEqual(Object.keys(payload).sort(),['enabled','purpose']);
  assert.equal(calls.filter(c=>c[0]==='key').length,saved);
  if(process.env.FLOPS_GROK_SNAPSHOTS){const css=fs.readFileSync(path.join(base,'src/app.css'),'utf8')+fs.readFileSync(path.join(base,'src/theme-desktop.css'),'utf8');for(const theme of ['light','dark'])fs.writeFileSync(`/tmp/flops-grok-${theme}.html`,`<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${css}</style><body>${document.body.innerHTML}</body></html>`);}
 } finally {await act(()=>root.unmount());dom.window.close();delete global.window;delete global.document;delete global.IS_REACT_ACT_ENVIRONMENT;}
});

test('shared message usage and safe standard citation adapter',async()=>{
 const {CallCard,formatReportedCost}=loader()(path.join(base,'src/components/MessageDetailsModal.jsx'));
 for(const cost_status of ['unknown','partial','final']){
  const html=renderToStaticMarkup(React.createElement(CallCard,{call:{usage_scope:'最近一轮研究',cost_status,cost_usd:null}}));assert.match(html,/费用未知/);assert.doesNotMatch(html,/\$0/);
 }
 assert.match(formatReportedCost({cost_status:'final',cost_in_usd_ticks:1000000000}),/实际费用 \$0.100000/);
 assert.match(formatReportedCost({cost_status:'partial',cost_usd:0.2}),/部分费用 \$0.200000/);
 const {safeCitationMarkdown}=await import('../src/utils/providerActivity.mjs');
 const text=safeCitationMarkdown([{url:'https://x.com/test',title:'safe'},{url:'javascript:alert(1)',title:'unsafe'}]);assert.match(text,/https:\/\/x.com\/test/);assert.doesNotMatch(text,/unsafe|javascript/);
});

test('authorized Grok adapter deduplicates projection, ignores opaque history and preserves provenance',()=>{
 const {adaptSubagentView}=loader()(path.join(base,'src/utils/subagentViewAdapter.js'));
 const rawMessages=[{role:'assistant',content:'answer',reasoning_content:'summary',metadata:{responses_history:[{encrypted_content:'NEVER'}],responses_display_ciphertext:'NEVER',responses_display:[{event:'hosted_tool',id:'a',name:'x_keyword_search',status:'in_progress'},{event:'hosted_tool',id:'a',name:'x_keyword_search',status:'completed'},{event:'citations',citations:[{url:'https://x.com/test'}]}]}}];
 const out=adaptSubagentView({data:{success:true},rawMessages,agentType:'grok'});const blocks=out[0].blocks;
 assert.equal(blocks.filter(b=>b.type==='tool').length,1);assert.equal(blocks[0].status,'completed');assert.equal(blocks[0].arguments,undefined);assert.equal(blocks[0].result,undefined);
 assert.equal(blocks.find(b=>b.type==='thinking').display_label,'研究过程摘要');assert.equal(blocks.at(-1).display_kind,'citations');assert.doesNotMatch(JSON.stringify(out),/NEVER|responses_history/);
 assert.equal(adaptSubagentView({data:{success:true,status:'needs_authorization'},rawMessages,agentType:'grok'}),null);
 rawMessages[0].metadata.responses_display_decryption_error=true;
 assert.equal(adaptSubagentView({data:{success:true},rawMessages,agentType:'grok'})[0].blocks.filter(b=>b.type==='tool').length,0);
});

test('real message transform retains safe citations and research summary, ignores native encrypted reasoning',()=>{
 const {rawMessagesToLocal}=loader()(path.join(base,'src/utils/messageTransform.js'));
 const out=rawMessagesToLocal([{role:'assistant',content:'answer',reasoning_content:'safe research summary',reasoning:{encrypted_content:'NEVER'},metadata:{responses_display:[{event:'citations',citations:[{url:'https://x.com/test'}]}]}}]);
 assert.equal(out[0].blocks.filter(b=>b.type==='provider_activity').length,1);
 assert.equal(out[0].blocks.find(b=>b.type==='thinking').content,'safe research summary');
 assert.ok(!JSON.stringify(out).includes('NEVER'));
});

test('actual app config callback retains specialist metadata and filters xai from main selector', async()=>{
 const source=fs.readFileSync(path.join(base,'src/index.js'),'utf8'); const declarations={};const names=['handleOAuthModelsChanged','refreshModelSwitcherFromAllowlistResponse','providerKeysFromConfigResponse'];
 babel.traverse(babel.parseSync(source,{babelrc:false,configFile:false,parserOpts:{plugins:['jsx']}}),{FunctionDeclaration(p){if(names.includes(p.node.id.name))declarations[p.node.id.name]=source.slice(p.node.start,p.node.end)}});
 const session={},saved={};const ctx={session,modelCatalogueSessionRef:{current:session},coreApi:{getModelConfig:()=>assert.fail('full response must be retained')},setModelConfigForSettings:r=>saved.config=r,setAllowlistSelectedIds(){},setAllowlistProviderKeys(){},setAvailableModels:r=>saved.models=r,setModelPriceReference(){},setModelThinkingStrengths(){},setModelCapabilities(){},setModelContextConfig(){},setSelectedModel:()=>assert.fail('must preserve default'),setSelectedModelContextWindow(){}};
 const api=vm.runInNewContext(names.map(n=>declarations[n]).join('\n')+'\n({handleOAuthModelsChanged})',ctx);
 await api.handleOAuthModelsChanged({...config,available_models:{Research:'owner:xai/grok-4.7',Chat:'owner:openai/gpt'}});
 assert.equal(saved.config.specialist_configs.x_research.state,'needs_key');assert.deepEqual(Object.keys(saved.models),['Chat']);
});

test('hosted safe argument shapes retain real inputs/counts, merge states, never expose opaque or credential fields',async()=>{
 const {upsertProviderDisplay}=await import('../src/utils/providerActivity.mjs');
 for(const args of [{query:'semantic fixture',from_date:'2026-11-01',to_date:'2026-11-02'},{usernames:['fixture1','fixture2'],username:'fixture'},{thread_url:'https://x.com/fixture/status/123',thread_id:'123'},{search_query:'one two',enable_image_understanding:true,limit:10}]){
  let blocks=upsertProviderDisplay([],{event:'hosted_tool',id:'a',name:'x_keyword_search',status:'in_progress',arguments:JSON.stringify({...args,api_key:'NEVER',encrypted_content:'NEVER'})});
  blocks=upsertProviderDisplay(blocks,{event:'hosted_tool',id:'a',name:'x_keyword_search',status:'completed',result:{result_count:0,api_key:'NEVER'},citations:[{url:'https://x.com/not-per-tool'}]});
  assert.equal(blocks.length,1);assert.deepEqual(JSON.parse(blocks[0].arguments),args);assert.deepEqual(JSON.parse(blocks[0].result),{result_count:0});assert.doesNotMatch(JSON.stringify(blocks),/NEVER|not-per-tool/);
 }
 const missing=upsertProviderDisplay([],{event:'hosted_tool',name:'x_user_search',status:'completed',arguments:'{partial'});
 assert.equal(missing[0].arguments,undefined);assert.equal(missing[0].result,undefined);
});

test('v2 aliases are response scoped; input.done and late deltas never complete/regress execution',async()=>{
 const {upsertProviderDisplay:put}=await import('../src/utils/providerActivity.mjs');
 let b=put([],{event:'hosted_tool',output_index:0,name:'x_search',status:'in_progress',arguments:{query:'fixture',token:'NEVER'}},'response1');
 b=put(b,{event:'hosted_tool',output_index:0,id:'item',call_id:'call',status:'completed',result:{summary:'safe',result_count:2,secret:'NEVER'}},'response1');
 b=put(b,{event:'hosted_tool',call_id:'call',status:'in_progress'},'response1');
 assert.equal(b.length,1);assert.equal(b[0].status,'completed');assert.equal(b[0].execution,'server');assert.equal(JSON.parse(b[0].arguments).query,'fixture');assert.equal(JSON.parse(b[0].result).summary,'safe');assert.doesNotMatch(JSON.stringify(b),/NEVER/);
 b=put(b,{event:'hosted_tool',output_index:0,status:'completed',type:'response.custom_tool_call_input.done'},'response2');assert.equal(b.length,2);assert.equal(b[1].status,'running');assert.equal(b[1].result,undefined);
});

test('late alias bridge joins previously separate records without losing final state or safe data',async()=>{
 const {upsertProviderDisplay:p}=await import('../src/utils/providerActivity.mjs');let b=p([],{event:'hosted_tool',id:'item',status:'in_progress',arguments:{query:'q'}},'r');b=p(b,{event:'hosted_tool',call_id:'call',status:'completed',result:{result_count:3}},'r');b=p(b,{event:'hosted_tool',id:'item',call_id:'call',status:'in_progress'},'r');assert.equal(b.length,1);assert.equal(b[0].status,'completed');assert.equal(JSON.parse(b[0].result).result_count,3);assert.equal(JSON.parse(b[0].arguments).query,'q');
});
