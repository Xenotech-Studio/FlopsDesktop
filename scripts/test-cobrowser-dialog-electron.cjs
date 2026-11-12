'use strict';
// Real Electron / native callbacks / sandbox preloads / React card. No app main,
// production account, user profile, visible desktop, or production data writes.
// FLOPS_DIALOG_XVFB=1 xvfb-run -a ./node_modules/.bin/electron scripts/test-cobrowser-dialog-electron.cjs \
//   --user-data-dir=/tmp/flops-probe-<unique> --disable-gpu --no-sandbox
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { app, BrowserWindow, webContents, dialog, ipcMain } = require('electron');
const profile = app.commandLine.getSwitchValue('user-data-dir');
assert(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
const browser = require('../main/browserView');
const root = path.resolve(__dirname, '..');
const user = { origin: 'user', conversationId: 'dialog-probe' }, agent = { ...user, origin: 'agent' };
const cmd = (name, args = {}, ctx = user) => browser.execCommand(name, args, ctx);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label = 'condition') {
  for (let i = 0; i < 200; i++) { const result = await fn(); if (result) return result; await wait(25); }
  throw Error(`Timed out: ${label}`);
}
let allowPrivateClose = false;
let nativeCalls = 0, shell, server, privateState, answerCommand;
dialog.showMessageBox = async (_host, options) => { if (allowPrivateClose && options?.message==='关闭无痕标签？') return {response:1}; nativeCalls++; throw Error('unexpected native message box'); };
dialog.showMessageBoxSync = () => { nativeCalls++; throw Error('unexpected native message box'); };
app.on('window-all-closed', () => {});
setTimeout(() => { console.error('DEADLINE'); app.exit(2); }, 120000).unref();
const fixture = `<!doctype html><meta charset="UTF-8"><title>Dialog fixture</title><script>
window.trace=[]; window.cached={alert,confirm,prompt};
function run(type){window.trace.push(['before',type]);var result=cached[type].call(window,'standard '+type,'seed');window.trace.push(['after',type,typeof result,result===undefined?'void':result]);}
</script><button id="alert" onclick="run('alert')">alert</button><button id="confirm" onclick="run('confirm')">confirm</button><button id="prompt" onclick="run('prompt')">prompt</button>`;
const first = `<script>window.trace=['before'];setTimeout(()=>trace.push('timer'),0);const c=confirm('first-confirm');trace.push([c,typeof c]);const p=prompt('first-prompt','初始');trace.push([p,typeof p]);trace.push(typeof alert('first-alert'));trace.push('after');</script>`;
async function buildUI() {
  fs.writeFileSync(path.join(profile, 'ui.jsx'), `import React from 'react';import {createRoot} from 'react-dom/client';import Card from ${JSON.stringify(path.join(root,'src/components/CobrowserDialog.jsx'))};import ${JSON.stringify(path.join(root,'src/app.css'))};const root=createRoot(document.getElementById('root'));window.drawDialog=d=>root.render(d?React.createElement(Card,{key:d.requestId,dialog:d,onAnswer:(accept,promptText,requestId)=>window.probe.answer({accept,promptText,requestId})}):null);`);
  fs.writeFileSync(path.join(profile, 'ui.html'), '<!doctype html><meta charset="UTF-8"><div id="root"></div><script src="ui.js"></script>');
  fs.writeFileSync(path.join(profile, 'ui-preload.cjs'), `const{contextBridge,ipcRenderer}=require('electron');contextBridge.exposeInMainWorld('probe',{answer:p=>ipcRenderer.invoke('probe:answer',p),private:p=>ipcRenderer.invoke('cobrowserPrivate:embedded',p)});ipcRenderer.on('cobrowserPrivate:state',(_e,s)=>ipcRenderer.send('probe:private-state',s));`);
  const webpack = require('webpack');
  await new Promise((resolve, reject) => webpack({ mode: 'development', devtool: false, entry: path.join(profile, 'ui.jsx'),
    output: { path: profile, filename: 'ui.js' }, resolve: { extensions: ['.js','.jsx'], modules: [path.join(root,'node_modules')] },
    module: { rules: [{ test: /\.jsx?$/, exclude: /node_modules/, use: { loader: require.resolve('babel-loader'), options: { configFile: false, babelrc: false, presets: [require.resolve('@babel/preset-react')] } } },
      { test: /\.css$/, use: [require.resolve('style-loader'),require.resolve('css-loader')] }] },
  }, (error, stats) => error || stats.hasErrors() ? reject(error || Error(stats.toString({ all:false,errors:true }))) : resolve()));
}
async function cardAnswer(pending, accept, value, escape = false) {
  // JSON round trip is the relay's representation, rendered by the real shared card.
  await shell.webContents.executeJavaScript(`window.drawDialog(${JSON.stringify(pending)})`);
  await until(() => shell.webContents.executeJavaScript(`document.querySelector('[role=alertdialog]')?.dataset.dialogRequestId===${JSON.stringify(pending.requestId)}`), 'React dialog');
  if (pending.type === 'prompt' && value !== undefined) {
    await shell.webContents.executeJavaScript(`(()=>{const el=document.querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(value)});el.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await wait(30);
  }
  if (escape) await shell.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  else await shell.webContents.executeJavaScript(`document.querySelector('button[type=${accept||pending.type==='alert'?'submit':'button'}]').click()`);
  await until(() => shell.webContents.executeJavaScript("!document.querySelector('[role=status]')"));
}
const pending = async () => (await cmd('get_state')).pendingDialog;
async function standard(page, type, accept, expected, value, escape = false) {
  const before = (await page.executeJavaScript('trace')).length;
  const executing = page.executeJavaScript(`document.querySelector('#${type}').click();void 0`, true);
  const p = await until(pending, type);
  assert.equal(p.via, 'electron'); assert.equal(p.type, type);
  await cardAnswer(p, accept, value, escape); await executing;
  await until(async () => !(await pending()));
  assert.deepEqual((await page.executeJavaScript('trace')).slice(before), [['before',type],['after',type,type==='alert'?'undefined':type==='confirm'?'boolean':expected===null?'object':'string', expected]]);
  assert.equal((await cmd('dialog.handle', { accept: true, requestId: p.requestId })).ok, false, 'duplicate rejected');
  await shell.webContents.executeJavaScript('window.drawDialog(null)');
}
app.whenReady().then(async () => {
  console.log('RUNTIME', process.versions.electron, process.versions.chrome);
  await buildUI();
  ipcMain.handle('probe:answer', (_event, args) => answerCommand(args));
  ipcMain.on('probe:private-state', (_event, state) => { privateState = state; });
  server = http.createServer((req,res) => {
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.end(req.url.startsWith('/first') ? first : fixture);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  app.on('web-contents-created', (_e,wc)=>wc.on('console-message', e=>{if(e.level==='error'||e.message.includes('Uncaught')) console.error('PAGE_ERROR',e.sourceId,e.lineNumber,e.message);}));
  shell = new BrowserWindow({ show:false, width:1000, height:750, webPreferences: { sandbox:true, contextIsolation:true, preload:path.join(profile,'ui-preload.cjs') } });
  const keys=[];const send=shell.webContents.send.bind(shell.webContents);
  shell.webContents.send=(channel,...args)=>{if(channel==='browser:navigation-key')keys.push(args[0]);return send(channel,...args);};
  await shell.loadFile(path.join(profile, 'ui.html'));
  if (process.env.FLOPS_DIALOG_XVFB === '1') shell.show();
  await until(() => shell.webContents.executeJavaScript("typeof window.drawDialog==='function'"));
  browser.configure({ getMainWindow:()=>shell, app, appRoot:root });
  answerCommand = args => cmd('dialog.handle', args);
  await cmd('view.setBounds',{x:0,y:0,width:900,height:650});await cmd('view.setVisible',{visible:true});
  await cmd('navigate', { new_tab:true, url:base+'/first', wait:false });
  for (const [type,value] of [['confirm',undefined],['prompt','中文 answer'],['alert',undefined]]) {
    const p = await until(async () => { const p=await pending(); return p?.type===type && p; }, `initial ${type}`);
    await cardAnswer(p,true,value);
  }
  const page = await until(() => webContents.getAllWebContents().find(w=>w.getURL()===base+'/first' && !w.isLoading()));
  assert.deepEqual(await page.executeJavaScript('trace'), ['before',[true,'boolean'],['中文 answer','string'],'undefined','after','timer']);
  console.log('PASS first-script synchronous order + real React answer while website blocked');
  await cmd('navigate',{url:base+'/fixture'});
  assert.equal(await page.executeJavaScript("[alert,confirm].every(f=>f.toString().includes('[native code]'))"),true);
  for (const args of [['alert',true,'void'],['confirm',true,true],['confirm',false,false],['prompt',true,'seed'],['prompt',true,''],['prompt',true,'edited','edited'],['prompt',false,null],['confirm',false,false,undefined,true],['prompt',false,null,undefined,true]]) {
    if (args[0]==='prompt' && args[2]==='') args[3]='';
    await standard(page,...args);
  }
  console.log('PASS cached standard functions: accept/cancel/Escape, prompt default/empty/edited/null, duplicates');
  for (const [label,url] of [['same-origin',base+'/child'],['cross-origin',base.replace('127.0.0.1','localhost')+'/child']]) {
    await page.executeJavaScript(`(()=>{const f=document.createElement('iframe');f.src=${JSON.stringify(url)};document.body.append(f)})()`);
    const frame = await until(() => page.mainFrame.frames.find(f=>f.url===url));
    await until(() => frame.executeJavaScript('typeof run').then(v=>v==='function').catch(()=>false));
    for (const type of ['confirm','prompt','alert']) {
      const call=frame.executeJavaScript(`run('${type}');void 0`,true);
      const p=await until(pending, label+' '+type); assert.equal(p.url,url);
      await cardAnswer(p,false); await call;
    }
    assert.equal(await frame.executeJavaScript('typeof window.__flopsFrameNavigation'),'undefined');
    await cmd('view.setVisible',{visible:true});
    await frame.executeJavaScript("document.querySelector('button').focus();void 0",true);
    page.focus();keys.length=0;
    await page.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:1});await page.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:1});
    await until(()=>keys.some(k=>k.type==='keydown'&&k.key==='1'),label+' frame navigation shortcut');
    await frame.executeJavaScript("window.input=document.createElement('input');document.body.append(input);input.focus();void 0",true);
    keys.length=0;await page.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:1});await page.debugger.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key:'1',code:'Digit1',windowsVirtualKeyCode:49,modifiers:1});
    await wait(80);assert(!keys.some(k=>k.type==='keydown'&&k.key==='1'),'editable frame does not navigate');
    console.log('PASS',label,'iframe native callbacks, isolated shortcuts, editable protection');
  }
  // Initial about:blank and srcdoc documents can run before a network navigation.
  const blankCall=page.executeJavaScript("window.blankFrame=document.createElement('iframe');document.body.append(blankFrame);window.blankResult=blankFrame.contentWindow.prompt('initial blank','blank seed');void 0",true);
  const blankDialog=await until(pending,'initial empty iframe');
  await cardAnswer(blankDialog,true,'blank answer');await blankCall;
  assert.equal(await page.executeJavaScript('blankResult'),'blank answer');
  const srcdocCall=page.executeJavaScript(`(()=>{const f=document.createElement('iframe');f.sandbox='allow-scripts allow-same-origin allow-modals';f.srcdoc=${JSON.stringify(first)};document.body.append(f);window.srcdocFrame=f;})();void 0`,true);
  for(const type of ['confirm','prompt','alert']) {
    const d=await until(async()=>{const d=await pending();return d?.type===type&&d;},'srcdoc '+type);
    await cardAnswer(d,true,'srcdoc answer');
  }
  await srcdocCall;
  assert.deepEqual(await page.executeJavaScript('srcdocFrame.contentWindow.trace'),['before',[true,'boolean'],['srcdoc answer','string'],'undefined','after','timer']);
  console.log('PASS initial about:blank and sandboxed srcdoc first-script frames');
  const normalId=(await cmd('get_state')).tab.id;
  const popupCall=page.executeJavaScript(`window.child=window.open('about:blank');child.document.write(${JSON.stringify(first)});void 0`, true).catch(()=>{});
  for (const type of ['confirm','prompt','alert']) {
    const p=await until(async()=>{const p=await pending();return p?.type===type&&p;}, 'popup '+type);
    await cardAnswer(p,true,'popup text');
  }
  await popupCall;
  assert.deepEqual(await page.executeJavaScript('child.trace'), ['before',[true,'boolean'],['popup text','string'],'undefined','after','timer']);
  console.log('PASS about:blank popup immediate document.write / first-script');
  await cmd('tab.activate',{id:normalId});
  for (const type of ['confirm','prompt']) {
    const call=page.executeJavaScript(`run('${type}')`).catch(()=>{});
    const p=await until(pending);
    await cmd('navigate',{url:base+'/after-navigation',wait:false});
    await call; await until(async()=>!(await pending()));
    assert.equal((await cmd('dialog.handle',{accept:true,requestId:p.requestId})).ok,false);
    await until(()=>page.executeJavaScript('typeof run').then(v=>v==='function').catch(()=>false));
  }
  console.log('PASS pending native navigation cancellation and stale responses');
  const detachCall=page.executeJavaScript("run('confirm');void 0",true);
  const detachDialog=await until(pending);page.debugger.detach();
  assert.equal((await pending()).requestId,detachDialog.requestId);
  await cardAnswer(detachDialog,false);await detachCall;
  console.log('PASS debugger detach preserves independent dialog ownership');
  const read=await cmd('query',{selector:'#confirm'},agent); assert.equal(read.ok,true);
  const clicked=await cmd('click',{ref:read.elements[0].ref,on_dialog:'dismiss'},agent);
  assert.equal(clicked.overriddenDialog?.answer,'dismiss',JSON.stringify(clicked));
  assert.equal(await page.executeJavaScript('trace.at(-1)[3]'),false);
  const call=page.executeJavaScript("run('confirm')"); const p=await until(pending);
  assert.equal((await cmd('dialog.handle',{accept:false,requestId:p.requestId},agent)).ok,true); await call;
  console.log('PASS explicit agent policy + agent dialog.handle; asking restored');
  const bridge=await browser.startBridgeServer();
  const remote=async(command,args={})=>{
    const response=await fetch(bridge.url+'/exec',{method:'POST',headers:{'Content-Type':'application/json','x-flops-browser-token':bridge.token},body:JSON.stringify({command,args,origin:'user',conversation_id:user.conversationId})});
    const body=await response.json();assert.equal(body.ok,true);return body.result;
  };
  answerCommand=args=>remote('dialog.handle',args);
  const remoteCall=page.executeJavaScript("run('prompt')");
  const remotePending=await until(async()=>(await remote('get_state')).pendingDialog);
  await cardAnswer(remotePending,true,'relay answer'); await remoteCall;
  assert.equal(await page.executeJavaScript('trace.at(-1)[3]'),'relay answer');
  console.log('PASS real HTTP command bridge + serialized React prompt response (loopback relay)');
  // Private entry uses the actual trusted shell IPC and its existing owner lease.
  browser.registerIpcHandlers(ipcMain);
  const lease={conversationId:'private-dialog-probe',owner:'isolated-probe'};
  const priv=(action,args={})=>shell.webContents.executeJavaScript(`window.probe.private(${JSON.stringify({...lease,action,...args})})`);
  assert.equal((await priv('bind')).ok,true); assert.equal((await priv('new')).ok,true);
  assert.equal((await priv('navigate',{url:base+'/private'})).ok,true);
  const privatePage=await until(()=>webContents.getAllWebContents().find(w=>w.getURL()===base+'/private'&&!w.isLoading()));
  answerCommand=args=>priv('dialog',{id:privateState.active,...args});
  for(const type of ['alert','confirm','prompt']) {
    const call=privatePage.executeJavaScript(`run('${type}')`,true);
    const d=await until(()=>{const d=privateState?.tabs.find(t=>t.id===privateState.active)?.pendingDialog;return d?.type===type&&d;});
    assert.equal(d.via,'electron'); assert.equal(d.type,type);
    assert(!JSON.stringify(await cmd('get_state')).includes(d.requestId),'private dialog never enters ordinary relay');
    await cardAnswer(d,false); await call;
    assert.equal(await privatePage.executeJavaScript('trace.at(-1)[3]'),type==='alert'?'void':type==='confirm'?false:null);
    await until(()=>privateState.tabs.every(t=>!t.pendingDialog));
  }
  await privatePage.executeJavaScript(`window.open(${JSON.stringify(base+'/private-popup')});void 0`,true);
  const privatePopup=await until(()=>webContents.getAllWebContents().find(w=>w.getURL()===base+'/private-popup'&&!w.isLoading()));
  const privateCall=privatePopup.executeJavaScript("run('prompt')");
  const pd=await until(()=>privateState?.tabs.find(t=>t.id===privateState.active)?.pendingDialog);
  await cardAnswer(pd,true,'private popup');await privateCall;
  assert.equal(await privatePopup.executeJavaScript('trace.at(-1)[3]'),'private popup');
  await until(()=>privateState.tabs.every(t=>!t.pendingDialog));
  const privateFrameCall=privatePopup.executeJavaScript("window.f=document.createElement('iframe');f.srcdoc='<script>window.value=prompt(\"private frame\",\"seed\")<\/script>';document.body.append(f);void 0",true);
  const privateFrameDialog=await until(()=>privateState?.tabs.find(t=>t.id===privateState.active)?.pendingDialog);
  await cardAnswer(privateFrameDialog,false);await privateFrameCall;
  await until(()=>privateState.tabs.every(t=>!t.pendingDialog));
  assert.equal(await privatePopup.executeJavaScript('f.contentWindow.value'),null);
  console.log('PASS private normal/new-window/frame entrypoints, all return types, no ordinary/remote leakage');
  for (const target of [privatePage, privatePopup]) {
    const tab=privateState.tabs.find(t=>t.url===target.getURL());
    const call=target.executeJavaScript("run('prompt')").catch(()=>{});
    await until(()=>privateState?.tabs.find(t=>t.id===tab.id)?.pendingDialog);
    allowPrivateClose=true; assert.equal((await priv('close',{id:tab.id})).ok,true); allowPrivateClose=false;
    // Electron may discard executeJavaScript's promise when its frame closes.
    void call; await until(()=>target.isDestroyed());
  }
  if (process.argv.includes('--live-page')) {
    answerCommand=args=>cmd('dialog.handle',args);
    await cmd('tab.activate',{id:normalId});
    await cmd('navigate',{url:'https://flops.xenotech.studio/_dev/browser-test',timeout_ms:20000});
    for (const [type,accept,value,expected] of [['alert',true,undefined,'undefined'],['confirm',false,undefined,'false'],['prompt',true,'live test','"live test"'],['prompt',false,undefined,'null']]) {
      const call=page.executeJavaScript(`document.querySelector('#${type}-button').click();void 0`,true);
      const d=await until(pending,'live page '+type); await cardAnswer(d,accept,value); await call;
      const text=await page.executeJavaScript(`document.querySelector('#${type}-result').textContent`);
      assert(text.startsWith(expected),text);
    }
    await page.executeJavaScript("document.querySelector('#modal-button').click();void 0",true);
    assert.equal(await pending(),null);
    assert.equal(await page.executeJavaScript("document.querySelector('#html-modal').hidden"),false);
    await page.executeJavaScript("document.querySelector('#modal-cancel-button').click();void 0",true);
    console.log('PASS unchanged live /_dev/browser-test standard calls + HTML modal stays in website');
  }
  assert.equal(nativeCalls,0);
  console.log('PASS close while prompt blocked; native UI calls = 0');
  browser.destroyAll();shell.destroy();server.close();console.log('ALL REAL DIALOG TESTS PASSED');app.exit(0);
}).catch(error=>{console.error(error);app.exit(1);});
