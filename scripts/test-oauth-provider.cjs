const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const babel=require('@babel/core'),React=require('react'),{act}=React,{createRoot}=require('react-dom/client'),{JSDOM}=require('jsdom');
const base=path.resolve(__dirname,'..');
function loader(timers){const modules=new Map();function load(file){if(file.endsWith('.css'))return {};if(modules.has(file))return modules.get(file).exports;const module={exports:{}};modules.set(file,module);const code=babel.transformSync(fs.readFileSync(file,'utf8'),{filename:file,babelrc:false,configFile:false,presets:[['@babel/preset-env',{targets:{node:'current'}}],['@babel/preset-react',{runtime:'automatic'}]]}).code;vm.runInNewContext(code,{module,exports:module.exports,window,document,console,setTimeout:fn=>{if(file.endsWith("escClaimRegistry.js"))return null;const id=Symbol();timers.set(id,fn);return id},clearTimeout:id=>timers.delete(id),require:n=>n.startsWith('.')?load(path.resolve(path.dirname(file),n)):require(n)});return module.exports;}return load;}

test('real OAuth modal: browser callback, cancellation, connected management and disconnect confirmation',async()=>{
 const dom=new JSDOM('<main id="root"></main>',{url:'http://localhost/'});const previous={window:global.window,document:global.document,act:global.IS_REACT_ACT_ENVIRONMENT};global.window=dom.window;global.document=dom.window.document;global.IS_REACT_ACT_ENVIRONMENT=true;
 const timers=new Map(),Modal=loader(timers)(path.join(base,'src/components/OAuthProviderModal.jsx')).default;
 const root=createRoot(document.getElementById('root'));let connected=false,phase='waiting',closed=0,changed=0,startState='waiting',openSuccess=true;
 const calls=[];const core={oauth:async(action,payload)=>{calls.push([action,payload]);if(action==='manage')return {connected:payload.operation==='disconnect'?false:connected,plan:'Test'};if(action==='start')return {attempt_id:'test-attempt',state:startState,authorization_url:startState==='waiting'?'https://auth.openai.com/oauth/authorize?state=test':undefined,browser_opened:openSuccess,manual_available:startState==='error',error:startState==='error'?'oauth_callback_port_in_use':''};if(action==='status')return {state:phase,directory_ready:true};return {state:'cancelled'};},openExternal:async()=>calls.push(['open'])};
 let key=0;const render=()=>act(async()=>root.render(React.createElement(Modal,{key:++key,provider:'codex',coreApi:core,onClose:()=>closed++,onChanged:async()=>changed++})));
 const button=text=>[...document.querySelectorAll('button')].find(b=>b.textContent===text);
 const snapshot = label => {
  if (!process.env.FLOPS_OAUTH_SNAPSHOTS) return;
  const css = ['src/app.css','src/theme-desktop.css','src/components/OAuthProviderModal.css','src/components/ConfirmDialog.css'].map(f=>fs.readFileSync(path.join(base,f),'utf8')).join('\n');
  for (const theme of ['light','dark']) fs.writeFileSync(`/tmp/flops-oauth-${label}-${theme}.html`, `<!doctype html><html data-theme="${theme}"><meta charset="utf-8"><style>${css}</style><body>${document.body.innerHTML}</body></html>`);
 };
 try{
  await render();snapshot('initial');assert.ok(button('前往授权'));assert.equal(document.querySelector('input'),null);
  await act(async()=>{button('前往授权').click();button('前往授权')?.click();});
  assert.equal(calls.filter(c=>c[0]==='start').length,1);assert.equal(calls.find(c=>c[0]==='start')[1].open_browser,true);
  snapshot('waiting');assert.match(document.body.textContent,/自动接收回调/);assert.equal(document.querySelector('input'),null);
  phase='verifying';await act(async()=>{const tasks=[...timers.values()];timers.clear();for(const fn of tasks)await fn();});assert.match(document.body.textContent,/正在核验/);
  phase='ready';await act(async()=>{const tasks=[...timers.values()];timers.clear();for(const fn of tasks)await fn();});assert.equal(changed,1);assert.equal(closed,1);
  await render();await act(async()=>button('前往授权').click());
  await render();assert.ok(calls.some(c=>c[0]==='cancel'&&c[1].attempt_id==='test-attempt'));
  connected=true;await render();snapshot('connected');assert.match(document.querySelector('h3').textContent,/已连接✓/);
  for(const text of ['刷新模型列表','重新授权','断开连接'])assert.ok(button(text));
  await act(async()=>button('刷新模型列表').click());assert.equal(changed,2);
  await act(()=>button('断开连接').click());snapshot('confirm');assert.match(document.body.textContent,/不会取消订阅/);assert.equal(calls.filter(c=>c[1]?.operation==='disconnect').length,0);
  const confirm=[...document.querySelectorAll('.confirm-dialog-modal button')].find(b=>b.textContent==='确定');assert.ok(confirm);
  await act(async()=>confirm.click());assert.equal(calls.filter(c=>c[1]?.operation==='disconnect').length,1);assert.ok(button('前往授权'));
  connected=false;startState='error';await render();await act(async()=>button('前往授权').click());assert.match(document.body.textContent,/1455/);assert.ok(button('改用手动回调授权'));
  startState='waiting';openSuccess=false;await act(async()=>button('改用手动回调授权').click());assert.match(document.body.textContent,/默认浏览器未能打开/);assert.ok(document.querySelector('input[type=password]'));assert.equal(calls.filter(c=>c[0]==='open').length,0);
  await act(async()=>button('打开授权页').click());assert.equal(calls.filter(c=>c[0]==='open').length,1);
 }finally{await act(()=>root.unmount());assert.equal(timers.size,0);dom.window.close();global.window=previous.window;global.document=previous.document;global.IS_REACT_ACT_ENVIRONMENT=previous.act;}
});

test('actual Electron bridge is a thin fixed-action core proxy, including manual body forwarding',async()=>{
 const source=fs.readFileSync(path.join(base,'main/ipcHandlers.js'),'utf8');let handler;
 babel.traverse(babel.parseSync(source,{babelrc:false,configFile:false}),{CallExpression(p){if(p.node.arguments[0]?.value==='core:oauth')handler=source.slice(p.node.arguments[1].start,p.node.arguments[1].end)}});
 let args;const fn=vm.runInNewContext(`(${handler})`,{requestRuntimeWithAutoStart:async(...a)=>{args=a;return {state:'waiting',attempt_id:'safe'}}});
 assert.equal((await fn(null,'start',{provider:'codex',open_browser:true})).state,'waiting');assert.equal(args[0],'/core/oauth/start');assert.equal(JSON.parse(args[1].body).provider,'codex');
 await assert.rejects(()=>fn(null,'https://evil.invalid',{}));
});
