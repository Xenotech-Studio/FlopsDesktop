'use strict';
// Pure Node: Electron and every OS handoff are substitutes; never launch an App.
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), vm = require('node:vm'), acorn = require('acorn');
const { classifyExternalUrl: classify, createRequestGate, installExternalAppNavigation, handleExternalAppPermission } = require('../main/cobrowserExternalApps');
const { showExternalAppPrompt } = require('../main/cobrowserExternalAppPrompt');
const { fixture: privateFixture } = require('./private-browser-fixture.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const host = new EventEmitter(); host.isDestroyed=()=>false;
host.contentView={children:[],addChildView(v){this.children=this.children.filter(x=>x!==v);this.children.push(v);},removeChildView(v){this.children=this.children.filter(x=>x!==v);}};
host.webContents={getZoomFactor:()=>1,executeJavaScript:async()=>({tokens:{},dark:false})};
function page() { const wc = new EventEmitter(); wc.isDestroyed = () => false; wc.getURL = () => 'https://page.invalid/private?secret'; return wc; }
for (const url of ['weixin://', 'zoommtg://', 'mailto:', 'weixin://dl/chat?abc', 'zoommtg://zoom.us/join?confno=123', 'mailto:user@example.com?subject=hello%20world', 'tel:+12345', 'sms:+12345', 'facetime:user@example.com']) test(`allowed app URL: ${url}`, () => assert.equal(classify(url).kind, 'external'));
for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///tmp/run', 'electron://x', 'devtools://x', 'flops://newtab', 'ms-msdt:/id/PCWDiagnostic', 'shell:AppsFolder', 'powershell:run', 'cmd:run', 'vscode://file/tmp/x', 'unknown://x', 'weixin:', 'weixin:foo', 'weixin://?invalid', 'tel:', 'weixin://user:pass@host', 'zoommtg://host/%00', 'mailto:a%0d%0aBcc:b', 'weixin://a/%zz', 'weixin://a\\b', ' weixin://a', 'weixin://a\n', 'weixin://a\u202e', 'x'.repeat(2082), null, {}]) test(`blocked URL: ${String(url).slice(0,65)}`, () => assert.equal(classify(url).kind, 'blocked'));
for (const url of ['https://example.com/a?x=1','http://localhost:8000','blob:https://example.com/id','about:blank']) test(`browser-owned: ${url}`, () => assert.equal(classify(url).kind, 'web'));

test('global concurrency, dedupe, cooldown, no queue and navigation invalidation', async () => {
  let time = 0, shown = 0, dismissed = 0, resolve;
  const gate = createRequestGate({ now: () => time, present: () => { shown++; return { done: new Promise(r => { resolve = r; }), dismiss: () => { dismissed++; resolve(); } }; } });
  const a = page(), b = page();
  assert(gate.request(a, host, {})); assert(!gate.request(a, host, {})); assert(!gate.request(b, host, {}));
  resolve(); await tick(); time = 31000; assert(!gate.request(a, host, {}));
  assert(gate.request(b, host, {})); gate.navigated(b); assert.equal(dismissed, 1);
  assert(!gate.request(a, host, {})); time = 62000; gate.navigated(a); assert(gate.request(a, host, {}));
  gate.invalidate(a); assert.equal(dismissed, 2); assert.equal(shown, 3);
});

test('navigation / redirect / popup / native permission converge; native callback always denies', () => {
  const wc = page(), calls = [], requests = { request: (...a) => { calls.push(a); a[3]?.onSettled?.(); return true; }, navigated() {}, invalidate() {} };
  const controller = installExternalAppNavigation(wc, { getHost: () => host, requests });
  for (const name of ['will-frame-navigate','will-navigate','will-redirect']) {
    const event = { url: 'zoommtg://zoom.us/join', initiator: { url: 'https://frame.invalid/x' }, preventDefault() { this.cancelled = true; } };
    wc.emit(name, event); assert(!event.cancelled); // Chromium sandbox checks happen first.
    let reply;
    assert(handleExternalAppPermission(wc,'openExternal', v => { reply = v; }, { externalURL: event.url, requestingUrl: event.initiator.url }));
    assert.equal(reply, false); assert.equal(calls.at(-1)[2].source, 'https://frame.invalid');
    const blocked = { ...event, url: 'file:///tmp/run' }; wc.emit(name, blocked); assert(blocked.cancelled);
  }
  assert(controller.windowOpen({ url: 'mailto:a@example.com', referrer: { url: 'https://opener.invalid/path' } }));
  assert.equal(calls.at(-1)[2].source, 'https://opener.invalid');
  assert(!controller.windowOpen({ url: 'https://example.com' }));
  assert(!handleExternalAppPermission(wc,'camera', () => assert.fail()));
  let denied; handleExternalAppPermission(page(),'openExternal', v => { denied = v; }, { externalURL: 'weixin://x' }); assert.equal(denied, false);
});

function promptFixture({ fail = false, kind = 'external', details = {}, handoff, context = {} } = {}) {
  let win, layout={bounds:{x:12,y:34,width:800,height:600},view:host}; const opened = [], errors = [];
  class Window extends EventEmitter {
    constructor(options) { super(); win = this; this.options = options; this.webContents = page(); this.webContents.mainFrame = {};
      this.handlers = new Map(); this.webContents.ipc = { handle: (k,f) => this.handlers.set(k,f) };
      this.webContents.setWindowOpenHandler = f => { this.popup = f; };
      this.webContents.close=()=>this.destroy(); this.webContents.setZoomFactor=()=>{}; this.webContents.focus=()=>{};
      this.webContents.loadFile=async file=>{this.file=file;this.webContents.emit('did-finish-load');}; }
    isDestroyed() { return !!this.dead; } destroy() { this.dead = true; this.webContents.emit('destroyed'); }
    setBackgroundColor(value){this.background=value;} setVisible(value){this.visible=value;} setBounds(value){this.bounds=value;}
    async loadFile(file) { this.file = file; } show() { this.shown = true; }
  }
  const prompt = showExternalAppPrompt(host, { kind, target: kind === 'external' ? 'weixin://dl/chat' : 'file:///tmp/x', source: 'https://example.com', protocol: 'weixin:', ...details }, {
    dialog: { showMessageBox: async (...args) => { assert(win.isDestroyed()); errors.push(args.at(-1)); } },
    WebContentsView: Window, nativeTheme: { shouldUseDarkColors: false }, shell: { openExternal: async url => { opened.push(url); assert(win.isDestroyed()); if (handoff) await handoff; if (fail) throw Error('private secret'); } },
  }, {onSettled:context.onSettled,getPresentation:()=>layout,source:{capturePage:async()=>({isEmpty:()=>true})}});
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return { win, opened, errors, prompt, event, setLayout(value){layout=value;}, answer: (value, e = event) => win.handlers.get('external-app:answer')(e,value) };
}
test('cancel, close and untrusted senders never call OS; no arbitrary URL parameter', async () => {
  const f = promptFixture(); assert.equal(f.opened.length,0);
  assert.equal((await f.answer(true,{...f.event,senderFrame:{}})).status,'ignored');
  assert.equal((await f.answer('weixin://changed')).status,'ignored');
  await f.answer(false); await f.prompt.done; assert.equal(f.opened.length,0);
  assert.equal(f.win.options.webPreferences.nodeIntegration,false); assert.equal(f.win.options.webPreferences.sandbox,true);
  assert(!f.win.options.webPreferences.partition.startsWith('persist:'));
});
test('explicit confirm calls OS once, reports only handoff, refuses repeated and blocked answers', async () => {
  const f=promptFixture(); const results=await Promise.all([f.answer(true),f.answer(true)]);
  assert.equal(f.opened.length,1); assert.equal(results[0].status,'handed-off'); assert(f.win.isDestroyed()); assert.equal(results[1].status,'ignored');
  f.prompt.dismiss(); const blocked=promptFixture({kind:'blocked'}); assert.equal((await blocked.answer(true)).status,'blocked'); assert.equal(blocked.opened.length,0); blocked.prompt.dismiss();
});
test('OS rejection is honest and redacts raw error/URL', async () => {
  const f=promptFixture({fail:true}); const result=await f.answer(true); assert.equal(result.status,'failed'); assert.equal(f.errors.length,1); assert.match(f.errors[0].detail,/未安装/); assert(!JSON.stringify(f.errors).includes('private secret')); assert(!JSON.stringify(f.errors).includes('weixin:')); f.prompt.dismiss();
});

test('ordinary real popup callback intercepts app links and retains web popup path', () => {
  const source=fs.readFileSync(require.resolve('../main/browserView'),'utf8'), ast=acorn.parse(source,{ecmaVersion:'latest'});
  const create=ast.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name==='createWindow');
  let callback;
  function walk(n) { if(!n||typeof n!=='object')return; if(n.type==='CallExpression'&&n.callee?.object?.name==='wc'&&n.callee?.property?.name==='setWindowOpenHandler')callback=n.arguments[0]; for(const v of Object.values(n))if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')walk(v); }
  walk(create); assert(callback);
  const wc=page(), calls=[];
  const externalApps=installExternalAppNavigation(wc,{getHost:()=>host,requests:{request:(...a)=>{calls.push(a);a[3]?.onSettled?.();return true;},invalidate(){},navigated(){}}});
  const popup=vm.runInNewContext('('+source.slice(callback.start,callback.end)+')',{externalApps,wc,getMainWindow:()=>host,isDefaultPageWindow:()=>false,groupKeyOf:x=>x,win:{ownerConversationId:'a',navigation:{identity:()=>({})}},agentJustActed:()=>false,convs:new Map(),browserPagePreferences:()=>({}),console});
  assert.equal(popup({url:'weixin://dl/chat'}).action,'deny'); assert.equal(calls.length,1);
  assert.equal(popup({url:'https://web.invalid/redirect'}).action,'allow'); assert.equal(popup({url:'about:blank'}).action,'allow');
});
test('private real controller covers native permission, popup and redirects without history/relay changes', async () => {
  const calls=[];
  const f=privateFixture({externalAppRequests:{request:(...a)=>{calls.push(a);a[3]?.onSettled?.();return true;},invalidate(){},navigated(){}}}); await f.call('bind'); await f.call('new');await f.layout(1);
  const wc=f.pages[0].webContents;
  let denied; f.sessions[0].setPermissionRequestHandlerFn(wc,'openExternal',v=>{denied=v;},{externalURL:'zoommtg://zoom.us/join',requestingUrl:'https://private.invalid/x'});
  assert.equal(denied,false); assert.equal(calls.at(-1)[2].source,'https://private.invalid');
  const event={url:'zoommtg://zoom.us/join',preventDefault(){this.prevented=true;}}; wc.emit('will-redirect',event,event.url); assert(!event.prevented);
  assert.equal(wc.popup({url:'weixin://dl/chat',referrer:{url:'https://private.invalid'}}).action,'deny');
  assert.equal(calls.at(-1)[2].target,'weixin://dl/chat');
  const popup=wc.popup({url:'about:blank'}); assert.equal(popup.action,'allow');
  const guest=new wc.constructor();guest.url='about:blank';assert.equal(popup.createWindow({webContents:guest}),guest);
  assert.equal(guest.getURL(),'about:blank');
  f.sessions[0].setPermissionRequestHandlerFn(guest,'openExternal',v=>assert.equal(v,false),{externalURL:'mailto:a@example.com',requestingUrl:'https://private.invalid'});
  assert.equal(calls.at(-1)[2].target,'mailto:a@example.com');
  assert.equal(f.pages[1].options.webPreferences.session,f.sessions[0]);
  assert(!JSON.stringify(f.messages).includes('zoommtg://'));
  await f.call('close'); await f.call('close');
});

test('ordinary session installs the external permission path before regular permissions', () => {
  const source=fs.readFileSync(require.resolve('../main/browserView'),'utf8');
  const ast=acorn.parse(source,{ecmaVersion:'latest'}), fn=ast.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name==='ensureBrowserPermissions');
  let permission;
  const ses={setPermissionCheckHandler(){},setPermissionRequestHandler(fn){permission=fn;},setDevicePermissionHandler(){},setDisplayMediaRequestHandler(){}};
  const scope={permissionsInstalled:false,session:{fromPartition:()=>ses},BROWSER_PARTITION:'test',handleExternalAppPermission,browserPermissions:{request(){assert.fail('external request must not become stored site permission');}}};
  vm.createContext(scope);vm.runInContext(source.slice(fn.start,fn.end)+';ensureBrowserPermissions()',scope);
  const wc=page(),calls=[];installExternalAppNavigation(wc,{getHost:()=>host,requests:{request:(...a)=>{calls.push(a);a[3]?.onSettled?.();return true;},invalidate(){},navigated(){}}});
  let denied;permission(wc,'openExternal',v=>{denied=v;},{externalURL:'mailto:a@example.com',requestingUrl:'https://ordinary.invalid/path'});
  assert.equal(denied,false);assert.equal(calls[0][2].source,'https://ordinary.invalid');
});

test('existing application IPC cannot bypass consent with custom protocols or a page sender', async () => {
  const source=fs.readFileSync(require.resolve('../main/ipcHandlers'),'utf8'),ast=acorn.parse(source,{ecmaVersion:'latest'});
  let handler;function walk(n){if(!n||typeof n!=='object')return;if(n.type==='CallExpression'&&n.arguments?.[0]?.value==='app:openExternal')handler=n.arguments[1];for(const v of Object.values(n))if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')walk(v);}walk(ast);
  const guardSource=fs.readFileSync(require.resolve('../main/externalUrlGuard'),'utf8'),guardAst=acorn.parse(guardSource,{ecmaVersion:'latest'}),guardScope={URL};vm.createContext(guardScope);
  for(const name of ['isHttpUrl','isAppOwnUrl']){const f=guardAst.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name===name);vm.runInContext(guardSource.slice(f.start,f.end),guardScope);}
  const opened=[],sender={mainFrame:{},getURL:()=> 'file:///Applications/FlopsDesktop.app/Contents/Resources/app.asar/dist/index.html'};
  const invoke=vm.runInNewContext('('+source.slice(handler.start,handler.end)+')',{require:()=>guardScope,BrowserWindow:{fromWebContents:w=>w===sender?{}:null},shell:{openExternal:async url=>opened.push(url)}});
  const event={sender,senderFrame:sender.mainFrame};
  assert.equal((await invoke(event,'weixin://dl/chat')).ok,false);
  assert.equal((await invoke({...event,senderFrame:{}},'https://example.com')).ok,false);
  assert.equal((await invoke(event,'https://example.com')).ok,true);assert.deepEqual(opened,['https://example.com']);
});

test('long/escaped web URLs and the exact internal home keep their existing browser path', () => {
  assert.equal(classify('https://example.com/signed?token='+'a'.repeat(5000)).kind,'web');
  assert.equal(classify('https://example.com/percent%path').kind,'web');
  const wc=page(), home='file:///app/bridge/cobrowser-home.html';
  const control=installExternalAppNavigation(wc,{getHost:()=>host,allowInternal:url=>url===home,requests:{request(){assert.fail('internal home must not prompt');},invalidate(){},navigated(){}}});
  assert.equal(control.windowOpen({url:home}),false);
  wc.emit('will-navigate',{url:home,preventDefault(){assert.fail('internal home must not be cancelled');}});
});

// Official AppLink format, not a transcription of the screenshot: its target
// link is below the visible scroll area and cannot be recovered from the image.
const LARK_LINK = 'lark://applink.feishu.cn/client/web_url/open?mode=window&url=https%3A%2F%2Fexample.feishu.cn%2Fdocs%2Ftest';
for (const target of [LARK_LINK, 'lark://applink.feishu.cn/client/calendar/open?', 'lark://applink.larksuite.com/client/chat/open?openId=test', 'lark://applink/client/calendar/open']) test(`reviewed Lark AppLink: ${target}`, () => {
  const result=classify(target); assert.equal(result.kind,'external'); assert.equal(result.target,target);
});
for (const target of ['lark:', 'lark://', 'lark:/applink.feishu.cn/client/calendar/open', 'lark:run', 'lark://evil.invalid/client/calendar/open', 'lark://applink.feishu.cn.evil.invalid/client/calendar/open', 'lark://user@applink.feishu.cn/client/calendar/open', 'lark://applink.feishu.cn:123/client/calendar/open', 'lark://applink.feishu.cn/internal/execute', 'lark://applink.feishu.cn/client/', 'lark://applink.feishu.cn/client/calendar/open#spoof', LARK_LINK+'%00', LARK_LINK+'%zz', 'feishu://applink.feishu.cn/client/calendar/open', 'x-feishu://applink.feishu.cn/client/calendar/open', 'larksuite://applink.larksuite.com/client/calendar/open']) test(`unreviewed/malformed Lark link stays blocked: ${target}`, () => assert.equal(classify(target).kind,'blocked'));

for (const privateMode of [false,true]) for (const entry of ['will-navigate','will-redirect','popup']) for (const outcome of ['cancel','confirm','failure']) test(`Lark ${privateMode?'private':'ordinary'} ${entry} -> consent -> ${outcome}`, async () => {
  let presentation;
  const requests=createRequestGate({present:(_host,details)=>{
    presentation=promptFixture({details,fail:outcome==='failure'});return presentation.prompt;
  }});
  let wc, popup, permission, f;
  if(privateMode){
    f=privateFixture({externalAppRequests:requests});await f.call('bind');await f.call('new');await f.layout(1);
    wc=f.pages[0].webContents;popup=d=>wc.popup(d);permission=(cb,d)=>f.sessions[0].setPermissionRequestHandlerFn(wc,'openExternal',cb,d);
  }else{
    wc=page();const controller=installExternalAppNavigation(wc,{getHost:()=>host,requests});
    popup=d=>({action:controller.windowOpen(d)?'deny':'allow'});permission=(cb,d)=>handleExternalAppPermission(wc,'openExternal',cb,d);
  }
  const source='https://applink.feishu.cn/client/web_url/open';
  if(entry==='popup')assert.equal(popup({url:LARK_LINK,referrer:{url:source}}).action,'deny');
  else{
    const event={url:LARK_LINK,isMainFrame:true,initiator:{url:source},preventDefault(){this.cancelled=true;}};
    wc.emit(entry,event,LARK_LINK);assert(!event.cancelled);
    permission(granted=>assert.equal(granted,false),{externalURL:LARK_LINK,requestingUrl:source});
  }
  assert(presentation); const details=await presentation.win.handlers.get('external-app:details')(presentation.event);
  assert.equal(details.kind,'external');assert.equal(details.source,'https://applink.feishu.cn');assert.equal(details.target,LARK_LINK);
  assert.deepEqual(presentation.opened,[]); // Navigation alone never launches.
  const result=await presentation.answer(outcome!=='cancel');
  assert.equal(result.status,{cancel:'cancelled',confirm:'handed-off',failure:'failed'}[outcome]);
  assert.deepEqual(presentation.opened,outcome==='cancel'?[]:[LARK_LINK]);
  await presentation.answer(true);assert.equal(presentation.opened.length,outcome==='cancel'?0:1);
  presentation.prompt.dismiss();await tick();
  if(f){assert(!JSON.stringify(f.messages).includes(LARK_LINK));await f.call('close');}
});

test('a rejected old document cannot poison retry after the required main-process restart', async () => {
  let now=100, oldCount=0, newCount=0;
  const old=createRequestGate({now:()=>now,present:()=>{oldCount++;return {done:Promise.resolve(),dismiss(){}};}});
  const wc=page();assert(old.request(wc,host,{kind:'blocked',target:LARK_LINK}));await tick();
  assert(!old.request(wc,host,classify(LARK_LINK)));now+=31000;
  assert(!old.request(wc,host,classify(LARK_LINK))); // Reload alone, not elapsed time, resets seen.
  now=100; // A fresh process has neither the old document set nor its cooldown.
  const restarted=createRequestGate({now:()=>now,present:()=>{newCount++;return {done:Promise.resolve(),dismiss(){}};}});
  assert(restarted.request(wc,host,classify(LARK_LINK)));assert.equal(oldCount,1);assert.equal(newCount,1);
});

 test('confirmation closes before pending handoff; destruction cannot cancel or release gate early', async () => {
  let complete; const handoff=new Promise(resolve=>{complete=resolve;});
  const f=promptFixture({handoff});
  assert.equal(f.win.background,'#00000000');
  assert.deepEqual(f.win.bounds,{x:12,y:34,width:800,height:600});
  assert.equal(f.win.file,require('node:path').resolve(__dirname,'../bridge/cobrowser-external-app.html'));
  let done=false; f.prompt.done.then(()=>{done=true;});
  const answer=f.answer(true); assert(f.win.isDestroyed()); assert.equal(f.opened.length,1);
  assert.equal((await f.answer(false)).status,'ignored');
  assert.equal((await f.answer(true)).status,'ignored');
  await tick(); assert.equal(done,false);
  complete(); assert.equal((await answer).status,'handed-off'); await f.prompt.done;
  assert.equal(done,true); assert.equal(f.errors.length,0);
});

test('native overlay tracks the trusted viewport, stays above page views, and dismisses when hidden', async () => {
  const {syncExternalAppSurface}=require('../main/cobrowserExternalAppSurface');
  const f=promptFixture();assert.equal(host.contentView.children.at(-1),f.win);
  const pageView={};host.contentView.addChildView(pageView);
  f.setLayout({bounds:{x:170,y:95,width:280,height:460},view:host});syncExternalAppSurface(host);
  assert.deepEqual(f.win.bounds,{x:170,y:95,width:280,height:460});
  assert.equal(host.contentView.children.at(-1),f.win);
  f.setLayout(null);syncExternalAppSurface(host);await f.prompt.done;
  assert(f.win.isDestroyed());assert(!host.contentView.children.includes(f.win));
  assert(host.contentView.children.includes(pageView));assert.equal(f.opened.length,0);
});

// Connected navigation -> permission -> real confirmation -> OS substitute flow.
function lifecycleFixture({outcome='confirm', popup=false, handoff}={}) {
  const {createNavigation}=require('../main/cobrowserNavigation');
  const wc=page();let url='https://origin.invalid/form', loading=false, closed=false;
  const original={form:'unsaved',scroll:812};let document=original,index=0;
  const entries=[{url,document}];const historyCalls=[];
  wc.getURL=()=>url;wc.isDestroyed=()=>closed;wc.isLoadingMainFrame=()=>loading;
  wc.mainFrame={url};wc.loadURL=()=>assert.fail('external handoff must not loadURL');
  wc.reload=()=>assert.fail('external handoff must not reload');wc.stop=()=>assert.fail('must not stop unrelated documents');
  wc.close=()=>{closed=true;wc.emit('destroyed');};
  wc.navigationHistory={getActiveIndex:()=>index,getEntryAtIndex:i=>entries[i],goToIndex:i=>{
    historyCalls.push(i);start(entries[i].url,false);index=i;url=entries[i].url;document=entries[i].document;
    wc.mainFrame={url};wc.emit('did-navigate',{},url);loading=false;wc.emit('did-finish-load');
  }};
  let presentation;
  const gate=createRequestGate({present:(_host,details,context)=>{presentation=promptFixture({details,context,handoff,fail:outcome==='failure'});return presentation.prompt;}});
  let nav;const controller=installExternalAppNavigation(wc,{getHost:()=>host,getNavigation:()=>nav,requests:gate});
  nav=createNavigation(wc,{externalProtocol:u=>classify(u).kind!=='web'});
  nav.begin(url);wc.emit('did-navigate',{},url);wc.emit('did-finish-load');
  if(popup)nav.ownPopup({close:()=>wc.close()});
  function start(next,initiated=true){loading=true;wc.emit('did-start-navigation',{url:next,isMainFrame:true,isSameDocument:false,initiator:initiated?wc.mainFrame:null});}
  function commit(next){url=next;document={form:'intermediary',scroll:0};entries.splice(++index);entries.push({url,document});wc.mainFrame={url};wc.emit('did-navigate',{},url);loading=false;wc.emit('did-finish-load');}
  function trigger(){wc.emit('will-navigate',{url:LARK_LINK,isMainFrame:true,initiator:wc.mainFrame,preventDefault(){}});start(LARK_LINK);handleExternalAppPermission(wc,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK,requestingUrl:url});}
  return {wc,nav,controller,start,commit,trigger,original,historyCalls,presentation:()=>presentation,document:()=>document,url:()=>url,closed:()=>closed};
}
for(const mode of ['same','http-redirect','committed-intermediary'])for(const outcome of ['confirm','cancel','failure'])test(`${mode}: ${outcome} settles navigation and preserves/returns the native document`,async()=>{
  const f=lifecycleFixture({outcome});
  if(mode!=='same')f.start('https://relay.invalid/launch');
  if(mode==='committed-intermediary')f.commit('https://relay.invalid/launch');
  f.trigger();const p=f.presentation();assert(p);assert.equal(f.nav.snapshot().loading,false);assert(!f.nav.snapshot().requestedUrl.startsWith('lark:'));
  await p.answer(outcome!=='cancel');await tick();
  assert.equal(f.url(),'https://origin.invalid/form');assert.equal(f.document(),f.original);
  assert.equal(f.nav.snapshot().lastCommittedUrl,'https://origin.invalid/form');assert(!f.closed());
  assert.deepEqual(f.historyCalls,mode==='committed-intermediary'?[0]:[]);
  assert.equal(p.opened.length,outcome==='cancel'?0:1);assert.equal(p.errors.length,outcome==='failure'?1:0);
  f.wc.emit('did-fail-load',{},-302,'ERR_UNKNOWN_URL_SCHEME',LARK_LINK,true);
  f.wc.emit('did-redirect-navigation',{url:LARK_LINK,isMainFrame:true});
  assert.equal(f.nav.snapshot().status,'loaded');assert.equal(f.nav.snapshot().requestedUrl,'https://origin.invalid/form');
});
for(const outcome of ['confirm','cancel','failure'])test(`owned popup closes after ${outcome}, existing page never closes`,async()=>{
  const f=lifecycleFixture({outcome,popup:true});f.trigger();const p=f.presentation();
  assert(!f.closed());await p.answer(outcome!=='cancel');await tick();assert(f.closed());
  assert.equal(p.errors.length,outcome==='failure'?1:0);
});
test('late handoff completion cannot close a popup that navigated to a new document',async()=>{
  const f=lifecycleFixture({popup:true});f.trigger();const p=f.presentation();
  f.start('https://new.invalid/');f.commit('https://new.invalid/');await tick();
  assert(!f.closed());assert.equal((await p.answer(true)).status,'ignored');assert.equal(f.url(),'https://new.invalid/');
});
test('user interaction promotes a popup and prevents automatic history rollback',async()=>{
  const f=lifecycleFixture({popup:true});f.start('https://relay.invalid/');f.commit('https://relay.invalid/');
  f.wc.emit('before-mouse-event',{}, {type:'mouseDown'});f.trigger();await f.presentation().answer(false);await tick();
  assert(!f.closed());assert.equal(f.url(),'https://relay.invalid/');assert.deepEqual(f.historyCalls,[]);
});
for(const outcome of ['confirm','cancel','failure'])for(const bootstrap of [false,true])test(`real private popup creation/permission/cleanup returns to opener: ${outcome}, blank bootstrap ${bootstrap}`,async()=>{
  let p;const requests=createRequestGate({present:(_host,details,context)=>{p=promptFixture({details,context,fail:outcome==='failure'});return p.prompt;}});
  const f=privateFixture({externalAppRequests:requests});await f.call('bind');await f.call('new');await f.layout(1);
  const opener=f.pages[0].webContents, openerId=f.state().active;
  await f.call('navigate',{id:openerId,url:'https://origin.invalid/'});
  const allowed=opener.popup({url:bootstrap?'about:blank':'https://relay.invalid/',referrer:{url:opener.getURL()},disposition:'foreground-tab'});
  const guest=new opener.constructor();assert.equal(allowed.createWindow({webContents:guest}),guest);
  if(bootstrap)await guest.loadURL('about:blank');
  await guest.loadURL('https://relay.invalid/');assert.equal(f.state().tabs.length,2);
  guest.emit('will-navigate',{url:LARK_LINK,isMainFrame:true,initiator:guest.mainFrame,preventDefault(){}});
  guest.emit('did-start-navigation',{url:LARK_LINK,isMainFrame:true,isSameDocument:false,initiator:guest.mainFrame});
  f.sessions[0].setPermissionRequestHandlerFn(guest,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK,requestingUrl:'https://relay.invalid/'});
  assert(p);await p.answer(outcome!=='cancel');await tick();
  assert(guest.isDestroyed());assert(!opener.isDestroyed());assert.equal(f.state().active,openerId);assert.equal(f.state().tabs.length,1);
  assert.equal(p.errors.length,outcome==='failure'?1:0);await f.call('close');
});

test('late OS completion cannot close a newly navigated popup or roll it back',async()=>{
  let complete;const handoff=new Promise(resolve=>{complete=resolve;});
  const f=lifecycleFixture({popup:true,handoff});f.trigger();const p=f.presentation();
  const answer=p.answer(true);assert.equal(p.opened.length,1);assert(!f.closed());
  f.start('https://new.invalid/');f.commit('https://new.invalid/');complete();await answer;await tick();
  assert(!f.closed());assert.equal(f.url(),'https://new.invalid/');assert.deepEqual(f.historyCalls,[]);
});
test('same-document navigation invalidates a pending launch cleanup',async()=>{
  const f=lifecycleFixture({popup:true});f.trigger();
  f.wc.emit('did-navigate-in-page',{},'https://origin.invalid/form#updated',true);
  await f.presentation().answer(false);await tick();assert(!f.closed());
  assert.equal(f.nav.snapshot().lastCommittedUrl,'https://origin.invalid/form#updated');
});
test('late permission from an abandoned protocol navigation does not affect a newer page',()=>{
  const f=lifecycleFixture();f.wc.emit('will-navigate',{url:LARK_LINK,isMainFrame:true,preventDefault(){}});
  f.start('https://new.invalid/');f.commit('https://new.invalid/');
  handleExternalAppPermission(f.wc,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK});
  assert(!f.presentation());assert.equal(f.nav.snapshot().lastCommittedUrl,'https://new.invalid/');
});
test('actual redirect event sequence keeps the original document without navigation',async()=>{
  const f=lifecycleFixture();f.start('https://relay.invalid/launch');
  f.wc.emit('will-redirect',{url:LARK_LINK,isMainFrame:true,initiator:f.wc.mainFrame,preventDefault(){assert.fail('allowed protocol must reach sandbox permission');}});
  f.wc.emit('did-redirect-navigation',{url:LARK_LINK,isMainFrame:true});
  handleExternalAppPermission(f.wc,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK});
  await f.presentation().answer(true);await tick();
  assert.equal(f.document(),f.original);assert.deepEqual(f.historyCalls,[]);assert.equal(f.nav.snapshot().loading,false);
});
test('direct protocol window.open on existing tab never changes its navigation or closes it',async()=>{
  const f=lifecycleFixture();const previous=f.nav.snapshot();
  assert(f.controller.windowOpen({url:LARK_LINK,referrer:{url:f.url()}}));
  await f.presentation().answer(true);await tick();assert.deepEqual(f.nav.snapshot(),previous);assert(!f.closed());
});
test('replaced native history entry is not reconstructed or disguised as the original page',async()=>{
  const f=lifecycleFixture();f.start('https://relay.invalid/');f.commit('https://relay.invalid/');
  const get=f.wc.navigationHistory.getEntryAtIndex;
  f.wc.navigationHistory.getEntryAtIndex=i=>i===0?{url:'https://replaced.invalid/'}:get(i);
  f.trigger();await f.presentation().answer(false);await tick();
  assert.deepEqual(f.historyCalls,[]);assert.equal(f.url(),'https://relay.invalid/');assert.equal(f.nav.snapshot().lastCommittedUrl,f.url());
});

for(const outcome of ['confirm','cancel','failure'])for(const changedOpener of [false,true])test(`ordinary actual popup/ownership callbacks: ${outcome}, changed opener ${changedOpener}`,async()=>{
  const source=fs.readFileSync(require.resolve('../main/browserView'),'utf8'),ast=acorn.parse(source,{ecmaVersion:'latest'});
  const create=ast.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name==='createWindow');
  const ownership=create.body.body.find(n=>n.type==='IfStatement'&&n.test.name==='externalPopupOwner');
  let callback;function walk(n){if(!n||typeof n!=='object')return;if(n.type==='CallExpression'&&n.callee?.object?.name==='wc'&&n.callee?.property?.name==='setWindowOpenHandler')callback=n.arguments[0];for(const v of Object.values(n))if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')walk(v);}walk(create);
  const opener=lifecycleFixture(),child=lifecycleFixture({outcome});
  const parent={id:'parent',ownerConversationId:'conv',view:{webContents:opener.wc},navigation:opener.nav};
  const win={id:'child',view:{webContents:child.wc},navigation:child.nav};
  const conv={windowIds:['parent','child','other'],activeWindowId:'child',agentWindowId:'child'};
  const destroyed=[],windows=new Map([['parent',parent],['child',win]]),convs=new Map([['conv',conv]]);
  const popup=vm.runInNewContext('('+source.slice(callback.start,callback.end)+')',{
    externalApps:opener.controller,wc:opener.wc,win:parent,getMainWindow:()=>host,isDefaultPageWindow:()=>false,
    groupKeyOf:x=>x,agentJustActed:()=>false,convs,browserPagePreferences:()=>({}),popupNavigationOptions:()=>({}),
    globalWindowId:x=>x,attachWindowToConv(){},broadcastConvState(){},console,
    createWindow:options=>{
      assert.equal(options.popupOptions.webContents,child.wc);assert.equal(options.externalPopupOwner.opener,opener.wc);
      vm.runInNewContext(source.slice(ownership.start,ownership.end),{externalPopupOwner:options.externalPopupOwner,win,id:'child',windows,convs,
        destroyWindow:(id,opts)=>{destroyed.push(id);assert.equal(opts.forget,true);child.wc.close();}});
      return win;
    }
  });
  const result=popup({url:'about:blank',disposition:'foreground-tab'});
  assert.equal(result.createWindow({webContents:child.wc}),child.wc);
  // The guest may bootstrap about:blank before assigning its HTTP location.
  child.start('about:blank',false);child.commit('about:blank');
  child.start('https://relay.invalid/');child.commit('https://relay.invalid/');
  if(changedOpener){opener.start('https://new.invalid/');opener.commit('https://new.invalid/');}
  child.trigger();await child.presentation().answer(outcome!=='cancel');await tick();
  assert.deepEqual(destroyed,changedOpener?[]:['child']);assert(!opener.closed());
  assert.equal(conv.activeWindowId,changedOpener?'child':'parent');
  assert.equal(child.presentation().errors.length,outcome==='failure'?1:0);
});

test('duplicate navigation/permission requests during consent cannot replace the cleanup or call OS twice',async()=>{
  const f=lifecycleFixture({popup:true});f.trigger();const p=f.presentation();
  f.trigger();assert.equal(f.presentation(),p);
  await Promise.all([p.answer(true),p.answer(true)]);await tick();
  assert(f.closed());assert.equal(p.opened.length,1);
});
test('ordinary real loading listeners cannot resurrect the external spinner or clear newer web loading',()=>{
  const source=fs.readFileSync(require.resolve('../main/browserView'),'utf8'),ast=acorn.parse(source,{ecmaVersion:'latest'});
  const create=ast.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name==='createWindow');
  const registrations=create.body.body.filter(n=>n.type==='ExpressionStatement'&&n.expression.callee?.object?.name==='wc'&&n.expression.callee?.property?.name==='on');
  const f=lifecycleFixture(),win={_bootstrapDone:true,navigation:f.nav,documentLoading:false};
  const callbacks={};
  for(const name of ['did-start-navigation','did-start-loading','did-stop-loading','did-finish-load']){
    const registration=registrations.find(n=>n.expression.arguments[0].value===name);
    const fn=registration.expression.arguments[1];
    callbacks[name]=vm.runInNewContext('('+source.slice(fn.start,fn.end)+')',{win,wc:f.wc,classifyExternalUrl:classify,onNav(){},refreshIconBytes(){assert.fail('external navigation must not reset icons');}});
  }
  f.trigger();callbacks['did-start-navigation']({url:LARK_LINK,isMainFrame:true});callbacks['did-start-loading']();
  assert.equal(win.documentLoading,false);
  f.start('https://new.invalid/');callbacks['did-stop-loading']();callbacks['did-finish-load']();
  assert.equal(win.documentLoading,true);f.presentation().prompt.dismiss();
});

test('real address projection releases old pending intent after an external handoff',async()=>{
  const {navigationAddress,addressValue}=require('../main/cobrowserNavigationProjection');
  const f=lifecycleFixture();f.start('https://relay.invalid/launch');
  const before=f.nav.snapshot(),pending={key:'tab',instance:before.instance,sequence:before.sequence,value:'https://relay.invalid/launch'};
  f.trigger();const after=f.nav.snapshot();
  assert.equal(navigationAddress(after,f.url()),'https://origin.invalid/form');
  assert.equal(addressValue('tab',after,navigationAddress(after,f.url()),null,pending),'https://origin.invalid/form');
  await f.presentation().answer(false);
});
test('cooldown denial settles an owned popup without opening another confirmation',()=>{
  const {createNavigation}=require('../main/cobrowserNavigation');const wc=page();let closed=false;
  const nav=createNavigation(wc,{externalProtocol:u=>classify(u).kind!=='web'});nav.ownPopup({close:()=>{closed=true;}});
  installExternalAppNavigation(wc,{getHost:()=>host,getNavigation:()=>nav,requests:{request:()=>false,invalidate(){},navigated(){}}});
  handleExternalAppPermission(wc,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK});
  assert(closed);assert.equal(nav.snapshot().loading,false);
});

// Native input only authorizes a fresh confirmation, never an OS call.
const nativeClick = wc => wc.emit('before-mouse-event', {}, {type:'mouseDown',button:'left'});
for(const outcome of ['cancel','confirm','failure'])for(const entry of ['same','popup'])test(`same existing tab repeats ${entry} ${outcome} without refresh/wait`,async()=>{
  const f=lifecycleFixture({outcome});let previous;
  for(let i=0;i<3;i++){
    nativeClick(f.wc);
    if(entry==='popup')f.controller.windowOpen({url:LARK_LINK});else f.trigger();
    const p=f.presentation();assert(p);assert.notEqual(p,previous);previous=p;
    assert.equal(p.opened.length,0);
    // One activation cannot replace a live confirmation with another one.
    f.trigger();assert.equal(f.presentation(),p);
    await p.answer(outcome!=='cancel');await tick();
    assert.equal(p.opened.length,outcome==='cancel'?0:1);assert.equal(p.errors.length,outcome==='failure'?1:0);
    assert(!f.closed());assert.equal(f.document(),f.original);
    await p.answer(true);assert.equal(p.opened.length,outcome==='cancel'?0:1);
  }
});
for(const outcome of ['cancel','confirm','failure'])test(`real private existing tab repeats ${outcome}, including repeated reload`,async()=>{
  const prompts=[];const requests=createRequestGate({present:(_host,details,context)=>{
    const p=promptFixture({details,context,fail:outcome==='failure'});prompts.push(p);return p.prompt;
  }});
  const f=privateFixture({externalAppRequests:requests});await f.call('bind');await f.call('new');await f.layout(1);
  const wc=f.pages[0].webContents,id=f.state().active;
  await f.call('navigate',{id,url:'https://origin.invalid/'});
  for(let i=0;i<3;i++){
    nativeClick(wc);
    wc.emit('did-start-navigation',{url:LARK_LINK,isMainFrame:true,isSameDocument:false,initiator:wc.mainFrame});
    wc.emit('will-navigate',{url:LARK_LINK,isMainFrame:true,preventDefault(){}});
    f.sessions[0].setPermissionRequestHandlerFn(wc,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK});
    assert.equal(prompts.length,i+1);const p=prompts.at(-1);assert.equal(p.opened.length,0);
    await p.answer(outcome!=='cancel');await tick();assert(!wc.isDestroyed());assert.equal(f.state().tabs.length,1);
    assert.equal(p.opened.length,outcome==='cancel'?0:1);
    // Exercise the actual private IPC reload path (native reload itself is a substitute).
    if(i<2)await f.call('reload',{id});
  }
  await f.call('close');
});
for(const hard of [false,true])test(`real navigation retry ${hard?'hard':'normal'} reload followed by same-URL click`,async()=>{
  const f=lifecycleFixture();nativeClick(f.wc);f.trigger();const first=f.presentation();await first.answer(false);await tick();
  let reloads=0;
  f.wc[hard?'reloadIgnoringCache':'reload']=()=>{reloads++;f.start(f.url(),false);f.commit(f.url());};
  assert(f.nav.retry(hard).ok);assert.equal(reloads,1);
  nativeClick(f.wc);f.trigger();assert.notEqual(f.presentation(),first);await f.presentation().answer(true);await tick();
  assert.equal(f.presentation().opened.length,1);assert(!f.closed());
});
test('automatic navigation/redirect storm after a click consumes no further prompts or OS calls',async()=>{
  const f=lifecycleFixture();nativeClick(f.wc);f.trigger();const first=f.presentation();await first.answer(false);await tick();
  for(let i=0;i<15;i++){
    f.start('https://relay.invalid/'+i);f.commit('https://relay.invalid/'+i);
    f.wc.emit('will-redirect',{url:LARK_LINK,isMainFrame:true,preventDefault(){}});f.trigger();await tick();
    assert.equal(f.presentation(),first);
  }
  assert.equal(first.opened.length,0);
  // A new activation works immediately, without waiting for the cooldown.
  nativeClick(f.wc);f.trigger();assert.notEqual(f.presentation(),first);await f.presentation().answer(false);
});
test('input credit expires, is single-use, and automatic requests retain document dedupe',async()=>{
  let time=0,count=0;const wc=page();
  const gate=createRequestGate({now:()=>time,present:()=>{count++;return {done:Promise.resolve(),dismiss(){}};}});
  assert(gate.request(wc,host,{}));await tick();time=31000;assert(!gate.request(wc,host,{}));
  gate.userInput(wc);time+=5001;assert(!gate.request(wc,host,{}));
  gate.userInput(wc);assert(gate.request(wc,host,{}));await tick();assert(!gate.request(wc,host,{}));assert.equal(count,2);
});
test('keyboard activation permits a repeat but key autorepeat and mouse movement do not',async()=>{
  const f=lifecycleFixture();f.trigger();const first=f.presentation();await first.answer(false);await tick();
  f.wc.emit('before-mouse-event',{}, {type:'mouseMove',button:'left'});
  f.wc.emit('before-input-event',{}, {type:'keyDown',key:'Enter',isAutoRepeat:true});
  f.trigger();assert.equal(f.presentation(),first);
  f.wc.emit('before-input-event',{}, {type:'keyDown',key:'Enter',isAutoRepeat:false});
  f.trigger();assert.notEqual(f.presentation(),first);await f.presentation().answer(false);
});
test('old destroyed-surface completion cannot release a newer request lock',async()=>{
  const wc=page(),other=page();const completions=[];let count=0;
  const gate=createRequestGate({present:()=>{count++;return {done:new Promise(r=>completions.push(r)),dismiss(){}};}});
  gate.userInput(wc);assert(gate.request(wc,host,{}));gate.invalidate(wc);
  gate.userInput(wc);assert(gate.request(wc,host,{}));
  completions[0]();await tick();gate.userInput(other);assert(!gate.request(other,host,{}));assert.equal(count,2);
  completions[1]();await tick();gate.userInput(wc);assert(gate.request(wc,host,{}));completions[2]();await tick();
});
test('pending OS handoff remains globally locked across navigation/destruction until settled',async()=>{
  let finish,p;const wc=page(),other=page(),handoff=new Promise(r=>{finish=r;});
  const gate=createRequestGate({present:(_host,details,context)=>{p=promptFixture({details,context,handoff});return p.prompt;}});
  gate.userInput(wc);assert(gate.request(wc,host,classify(LARK_LINK)));
  const answer=p.answer(true);gate.invalidate(wc);gate.navigated(wc);
  gate.userInput(other);assert(!gate.request(other,host,classify(LARK_LINK)));assert.equal(p.opened.length,1);
  finish();await answer;await tick();gate.userInput(wc);assert(gate.request(wc,host,classify(LARK_LINK)));
  await p.answer(false);await tick();
});
test('surface hidden/destroyed without an answer releases lock and supports a fresh click',async()=>{
  const f=lifecycleFixture();nativeClick(f.wc);f.trigger();const first=f.presentation();
  first.setLayout(null);require('../main/cobrowserExternalAppSurface').syncExternalAppSurface(host);await tick();
  assert(first.win.isDestroyed());assert.equal(first.opened.length,0);
  nativeClick(f.wc);f.trigger();assert.notEqual(f.presentation(),first);await f.presentation().answer(false);
});

for(const outcome of ['cancel','confirm','failure'])test(`repeat real private temporary popup ${outcome} inherits one opener click and closes`,async()=>{
  const prompts=[];const requests=createRequestGate({present:(_host,details,context)=>{
    const p=promptFixture({details,context,fail:outcome==='failure'});prompts.push(p);return p.prompt;
  }});
  const f=privateFixture({externalAppRequests:requests});await f.call('bind');await f.call('new');await f.layout(1);
  const opener=f.pages[0].webContents,id=f.state().active;await f.call('navigate',{id,url:'https://origin.invalid/'});
  for(let i=0;i<2;i++){
    nativeClick(opener);const allowed=opener.popup({url:'about:blank',disposition:'foreground-tab'});
    const guest=new opener.constructor();assert.equal(allowed.createWindow({webContents:guest}),guest);
    await guest.loadURL('about:blank');await guest.loadURL('https://relay.invalid/');
    guest.emit('did-start-navigation',{url:LARK_LINK,isMainFrame:true,isSameDocument:false,initiator:guest.mainFrame});
    guest.emit('will-redirect',{url:LARK_LINK,isMainFrame:true,preventDefault(){}});
    f.sessions[0].setPermissionRequestHandlerFn(guest,'openExternal',v=>assert.equal(v,false),{externalURL:LARK_LINK});
    assert.equal(prompts.length,i+1);await prompts.at(-1).answer(outcome!=='cancel');await tick();
    assert(guest.isDestroyed());assert(!opener.isDestroyed());assert.equal(f.state().active,id);assert.equal(f.state().tabs.length,1);
    assert.equal(prompts.at(-1).opened.length,outcome==='cancel'?0:1);
  }
  await f.call('close');
});
test('popup input credit is moved, cannot be reused for a second child or by its opener',async()=>{
  const gate=createRequestGate({present:()=>({done:Promise.resolve(),dismiss(){}})}),a=page(),b=page(),c=page();
  assert(gate.request(a,host,{}));await tick();gate.userInput(a);const inherit=gate.popupInput(a);
  inherit(b);inherit(c);assert(!gate.request(a,host,{}));assert(!gate.request(c,host,{}));
  assert(gate.request(b,host,{}));await tick();assert(!gate.request(b,host,{}));
});
test('native detach exception still destroys the surface and releases its request',async()=>{
  const f=lifecycleFixture();nativeClick(f.wc);f.trigger();const first=f.presentation();
  const remove=host.contentView.removeChildView;
  try {host.contentView.removeChildView=()=>{throw Error('native view already detached');};await first.answer(false);await tick();}
  finally{host.contentView.removeChildView=remove;}
  assert(first.win.isDestroyed());assert.equal(first.opened.length,0);
  nativeClick(f.wc);f.trigger();assert.notEqual(f.presentation(),first);await f.presentation().answer(false);
});
