'use strict';
// Pure Node: Electron and every OS handoff are substitutes; never launch an App.
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), vm = require('node:vm'), acorn = require('acorn');
const { classifyExternalUrl: classify, createRequestGate, installExternalAppNavigation, handleExternalAppPermission } = require('../main/cobrowserExternalApps');
const { showExternalAppPrompt } = require('../main/cobrowserExternalAppPrompt');
const { fixture: privateFixture } = require('./private-browser-fixture.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const host = { isDestroyed: () => false };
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
  const wc = page(), calls = [], requests = { request: (...a) => calls.push(a), navigated() {}, invalidate() {} };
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

function promptFixture({ fail = false, kind = 'external', details = {} } = {}) {
  let win; const opened = [];
  class Window extends EventEmitter {
    constructor(options) { super(); win = this; this.options = options; this.webContents = page(); this.webContents.mainFrame = {};
      this.handlers = new Map(); this.webContents.ipc = { handle: (k,f) => this.handlers.set(k,f) };
      this.webContents.setWindowOpenHandler = f => { this.popup = f; }; }
    isDestroyed() { return !!this.dead; } destroy() { this.dead = true; this.emit('closed'); }
    async loadFile(file) { this.file = file; } show() { this.shown = true; }
  }
  const prompt = showExternalAppPrompt(host, { kind, target: kind === 'external' ? 'weixin://dl/chat' : 'file:///tmp/x', source: 'https://example.com', protocol: 'weixin:', ...details }, {
    BrowserWindow: Window, nativeTheme: { shouldUseDarkColors: false }, shell: { openExternal: async url => { opened.push(url); if (fail) throw Error('private secret'); } },
  });
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  return { win, opened, prompt, event, answer: (value, e = event) => win.handlers.get('external-app:answer')(e,value) };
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
  assert.equal(f.opened.length,1); assert.equal(results[0].status,'handed-off'); assert.match(results[0].message,/无法确认/);
  f.prompt.dismiss(); const blocked=promptFixture({kind:'blocked'}); assert.equal((await blocked.answer(true)).status,'blocked'); assert.equal(blocked.opened.length,0); blocked.prompt.dismiss();
});
test('OS rejection is honest and redacts raw error/URL', async () => {
  const f=promptFixture({fail:true}); const result=await f.answer(true); assert.equal(result.status,'failed'); assert(!JSON.stringify(result).includes('private secret')); f.prompt.dismiss();
});

test('ordinary real popup callback intercepts app links and retains web popup path', () => {
  const source=fs.readFileSync(require.resolve('../main/browserView'),'utf8'), ast=acorn.parse(source,{ecmaVersion:'latest'});
  const create=ast.body.find(n=>n.type==='FunctionDeclaration'&&n.id.name==='createWindow');
  let callback;
  function walk(n) { if(!n||typeof n!=='object')return; if(n.type==='CallExpression'&&n.callee?.object?.name==='wc'&&n.callee?.property?.name==='setWindowOpenHandler')callback=n.arguments[0]; for(const v of Object.values(n))if(Array.isArray(v))v.forEach(walk);else if(v&&typeof v==='object')walk(v); }
  walk(create); assert(callback);
  const wc=page(), calls=[];
  const externalApps=installExternalAppNavigation(wc,{getHost:()=>host,requests:{request:(...a)=>calls.push(a),invalidate(){},navigated(){}}});
  const popup=vm.runInNewContext('('+source.slice(callback.start,callback.end)+')',{externalApps,wc,getMainWindow:()=>host,isDefaultPageWindow:()=>false,groupKeyOf:x=>x,win:{ownerConversationId:'a'},agentJustActed:()=>false,convs:new Map(),browserPagePreferences:()=>({}),console});
  assert.equal(popup({url:'weixin://dl/chat'}).action,'deny'); assert.equal(calls.length,1);
  assert.equal(popup({url:'https://web.invalid/redirect'}).action,'allow'); assert.equal(popup({url:'about:blank'}).action,'allow');
});
test('private real controller covers native permission, popup and redirects without history/relay changes', async () => {
  const calls=[];
  const f=privateFixture({externalAppRequests:{request:(...a)=>calls.push(a),invalidate(){},navigated(){}}}); await f.call('bind'); await f.call('new');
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
  const wc=page(),calls=[];installExternalAppNavigation(wc,{getHost:()=>host,requests:{request:(...a)=>calls.push(a),invalidate(){},navigated(){}}});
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
    f=privateFixture({externalAppRequests:requests});await f.call('bind');await f.call('new');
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
  assert(presentation); const details=presentation.win.handlers.get('external-app:details')(presentation.event);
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
