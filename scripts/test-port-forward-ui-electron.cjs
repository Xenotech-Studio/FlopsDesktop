'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { app, BrowserWindow, ipcMain, webContents } = require('electron');
const { request } = require('../main/portForwardControl');
const browser = require('../main/browserView');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert(profile?.startsWith('/tmp/flops-probe-'));
app.setPath('userData', profile); app.setPath('sessionData', profile);
const root = path.resolve(__dirname, '..');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let i = 0; i < 400; i++) { const value = await fn(); if (value) return value; await wait(25); }
  throw new Error(`timeout: ${label}`);
}
async function buildFixture() {
  fs.writeFileSync(path.join(profile, 'ui.jsx'), `import React from 'react';import{createRoot}from'react-dom/client';import Ports,{openPortForwardDialog} from ${JSON.stringify(path.join(root,'src/components/CocoderPorts.jsx'))};import Cobrowser from ${JSON.stringify(path.join(root,'src/components/CobrowserPane.jsx'))};import ${JSON.stringify(path.join(root,'src/app.css'))};const r=createRoot(document.getElementById('root'));r.render(React.createElement(Ports,{visible:true,localDeviceId:'dev_ui_B',devices:[{device_id:'dev_ui_A',name:'source',online:true},{device_id:'dev_ui_B',name:'local',online:true}]}));window.openPorts=()=>openPortForwardDialog({initialDeviceIds:['dev_ui_A']});window.showCobrowser=(base)=>r.render(React.createElement(Cobrowser,{conversationId:'port-ui',layoutMode:'cobrowser',paneActive:true,hideModeSwitcher:true,onClosePane:()=>{},session:{device_id:'dev_ui_B',server_base_url:base,access_token:'synthetic-token'}}));`);
  fs.writeFileSync(path.join(profile, 'ui.html'), '<!doctype html><meta charset="utf-8"><div id="root"></div><script src="ui.js"></script>');
  const webpack = require('webpack');
  await new Promise((resolve, reject) => webpack({mode:'development',devtool:false,entry:path.join(profile,'ui.jsx'),output:{path:profile,filename:'ui.js'},resolve:{extensions:['.js','.jsx'],modules:[path.join(root,'node_modules')]},module:{rules:[{test:/\.jsx?$/,exclude:/node_modules/,use:{loader:require.resolve('babel-loader'),options:{configFile:false,babelrc:false,presets:[require.resolve('@babel/preset-react')]} }},{test:/\.css$/,use:[require.resolve('style-loader'),require.resolve('css-loader')]}]}},(e,s)=>e||s.hasErrors()?reject(e||Error(s.toString({all:false,errors:true}))):resolve()));
}

setTimeout(() => { console.error('DEADLINE'); app.exit(2); }, 120000).unref();
app.whenReady().then(async () => {
  await buildFixture();
  ipcMain.on('native-scroll:available', e => { e.returnValue = false; });
  ipcMain.on('scroll-perf:available', e => { e.returnValue = false; });
  ipcMain.handle('core:ports:control', async (_e, payload) => {
    if (payload?.op === 'device_status') {
      const listed = await request({op:'remote_ls'});
      console.log('DEVICE_STATUS', JSON.stringify(payload), JSON.stringify(listed));
      if (!listed.ok) return listed;
      return {ok:true,result:{exports:(listed.result||[]).filter(row=>row.device_id===payload.device_id),imports:[]}};
    }
    const isolated = payload?.op === 'import' && payload.local_port == null
      ? {...payload, local_port:Number(process.env.FLOPS_UI_IMPORT_PORT)} : payload;
    const result=await request(isolated);console.log('PORT_IPC',JSON.stringify(isolated),JSON.stringify(result));return result;
  });
  const sessionTrace=[];let sharedWrites=0;
  const apiServer=http.createServer(async(req,res)=>{let body='';for await(const c of req)body+=c;sessionTrace.push({method:req.method,url:req.url,body});res.setHeader('Content-Type','application/json');
    if(req.url.startsWith('/api/local_executor/devices'))return res.end(JSON.stringify({devices:[{device_id:'dev_ui_A',device_name:'source',online:true},{device_id:'dev_ui_B',device_name:'local',online:true}]}));
    if(req.url.startsWith('/api/cobrowser/windows?'))return res.end(JSON.stringify({windows:[{window_id:'dev_ui_A:remote-vite',executor_id:'dev_ui_A',owner_conversation_id:'port-ui',url:'http://127.0.0.1:5173/',title:'Remote Vite',created_at:1,sort_key:1}]}));
    if(req.url.startsWith('/api/cobrowser/shared_tabs?'))return res.end(JSON.stringify({shared_tabs:[{shared_tab_id:'shared-safe',canonical_url:'https://example.invalid/',title:'Normal shared tab',instances:[]}],shared_selection:{shared_tab_id:'',revision:1}}));
    if(req.url.startsWith('/api/cobrowser/shared_tabs')){sharedWrites++;return res.end(JSON.stringify({ok:true}));}
    if(req.url.startsWith('/api/cobrowser/exec')){const q=JSON.parse(body||'{}');const tab={id:'remote-vite',globalId:'dev_ui_A:remote-vite',executorId:'dev_ui_A',url:'http://127.0.0.1:5173/',title:'Remote Vite',navigation:{}};return res.end(JSON.stringify({ok:true,tabs:[tab],activeId:'remote-vite',followAgent:true,controlHolder:'idle'}));}
    res.statusCode=404;res.end('{}');
  });await new Promise(resolve=>apiServer.listen(0,'127.0.0.1',resolve));const apiBase=`http://127.0.0.1:${apiServer.address().port}`;
  browser.registerIpcHandlers(ipcMain);
  const shell = new BrowserWindow({show:false,width:1050,height:760,webPreferences:{sandbox:true,contextIsolation:true,preload:path.join(root,'bridge/preload.js')}});
  await shell.loadFile(path.join(profile,'ui.html'));
  const before = await request({op:'status'}); assert.equal(before.result.imports.length,0);
  console.log('PASS no import before explicit UI action');
  await wait(500); // allow React effects to attach the shared dialog-open listener
  await shell.webContents.executeJavaScript("window.openPorts()");
  await until(()=>shell.webContents.executeJavaScript("!!document.querySelector('.port-forward-dialog')"),'port dialog');
  console.log('PORT_DEVICE', await shell.webContents.executeJavaScript("document.querySelector('.port-forward-tabs [aria-selected=true]')?.textContent||''"));
  await until(()=>shell.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-row button')].some(b=>b.textContent.includes('连接到本机'))"),'remote export');
  await shell.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-row button')].find(b=>b.textContent.includes('连接到本机')).click()");
  await wait(500);
  console.log('PANEL_STATUS', await shell.webContents.executeJavaScript("document.querySelector('.port-forward-message')?.textContent||''"));
  const imported = await until(async()=>{const s=await request({op:'status'});return s.result?.imports?.[0];},'UI import');
  console.log('PASS Cocoder formal port panel imported', imported.local_port);
  browser.configure({getMainWindow:()=>shell,app,appRoot:root});
  await browser.execCommand('view.setBounds',{x:0,y:210,width:1000,height:520},{conversationId:'port-ui',origin:'user'});
  await browser.execCommand('view.setVisible',{visible:true},{conversationId:'port-ui',origin:'user'});
  const url=`http://127.0.0.1:${imported.local_port}/`;
  const opened=await browser.execCommand('tab.new',{url,localFirst:true,localOnly:true},{conversationId:'port-ui',origin:'user'});assert.equal(opened.ok,true);
  const page=await until(()=>webContents.getAllWebContents().find(w=>w.getURL().startsWith(url)&&!w.isLoading()),'forwarded Vite page');
  await until(()=>page.executeJavaScript("document.querySelector('#version')?.textContent==='v1'").catch(()=>false),'Vite v1');
  console.log('PASS forwarded real Vite page loaded');
  fs.writeFileSync(process.env.FLOPS_VITE_SOURCE, "document.querySelector('#version').textContent='v2';\nif(import.meta.hot) import.meta.hot.accept();\n");
  await until(()=>page.executeJavaScript("document.querySelector('#version')?.textContent==='v2'").catch(()=>false),'real HMR v2');
  console.log('PASS real Vite HMR applied file modification');
  const image=await page.capturePage(); fs.mkdirSync(path.join(root,'tmp'),{recursive:true}); fs.writeFileSync(path.join(root,'tmp','portfwd-ui-vite.png'),image.toPNG());
  await shell.webContents.executeJavaScript("document.querySelector('.port-forward-more')?.click()");
  await until(()=>shell.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs button')].some(b=>b.textContent.includes('local'))"),'local device tab');
  await shell.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs button')].find(b=>b.textContent.includes('local')).click()");
  await until(()=>shell.webContents.executeJavaScript("!!document.querySelector('.port-forward-row button[title=\"停止转发\"]')"),'local import row');
  await shell.webContents.executeJavaScript("document.querySelector('.port-forward-row button[title=\"停止转发\"]').click()");
  await until(async()=>{const s=await request({op:'status'});return s.result?.imports?.length===0;},'UI revoke');
  fs.writeFileSync(process.env.FLOPS_VITE_SOURCE, "document.querySelector('#version').textContent='v3';\nif(import.meta.hot) import.meta.hot.accept();\n");
  await wait(1200); assert.equal(await page.executeJavaScript("document.querySelector('#version')?.textContent"),'v2');
  let failed=false;try{await page.executeJavaScript(`fetch(${JSON.stringify(url)},{cache:'no-store'}).then(r=>r.text())`);}catch{failed=true;}assert.equal(failed,true);
  console.log('PASS UI revoke disconnected HTTP and HMR');
  const panel=await shell.webContents.capturePage();fs.writeFileSync(path.join(root,'tmp','portfwd-ui-cocoder-e2e.png'),panel.toPNG());
  fs.writeFileSync(process.env.FLOPS_VITE_SOURCE, "document.querySelector('#version').textContent='button-v1';\nif(import.meta.hot) import.meta.hot.accept();\n");
  await wait(500);
  await shell.webContents.executeJavaScript(`window.showCobrowser(${JSON.stringify(apiBase)})`);
  await until(()=>shell.webContents.executeJavaScript("[...document.querySelectorAll('button')].some(b=>b.textContent.includes('通过转发打开'))"),'CoBrowser forward button');
  const beforeButton=await request({op:'status'});assert.equal(beforeButton.result.imports.length,0);
  await Promise.race([page.session.setProxy({proxyRules:'http=127.0.0.1:9;https=127.0.0.1:9',proxyBypassRules:'localhost,127.0.0.1,[::1],<local>'}),wait(3000)]);
  await shell.webContents.executeJavaScript("[...document.querySelectorAll('button')].find(b=>b.textContent.includes('通过转发打开')).click()");
  const buttonImport=await until(async()=>{const s=await request({op:'status'});return s.result?.imports?.[0];},'CoBrowser button import');
  const buttonUrl=`http://127.0.0.1:${buttonImport.local_port}/`;
  const buttonPage=await until(()=>webContents.getAllWebContents().find(w=>w.getURL().startsWith(buttonUrl)&&!w.isLoading()),'CoBrowser forwarded page');
  buttonPage.reloadIgnoringCache();await until(()=>!buttonPage.isLoading(),'CoBrowser no-cache reload');
  console.log('COBROWSER_PAGE',buttonPage.getURL(),await buttonPage.executeJavaScript("document.querySelector('#version')?.textContent||document.body.innerText"));
  assert(await buttonPage.executeJavaScript("!!document.querySelector('#version')"),'button-opened page must be real Vite document');
  await wait(1500);
  console.log('COBROWSER_STREAMS',JSON.stringify((await request({op:'status'})).result));
  fs.writeFileSync(process.env.FLOPS_VITE_SOURCE, "document.querySelector('#version').textContent='button-v2';\nif(import.meta.hot) import.meta.hot.accept();\n");
  await until(()=>buttonPage.executeJavaScript("document.querySelector('#version')?.textContent==='button-v2'").catch(()=>false),'button HMR v2');
  assert.equal(sharedWrites,0,'ordinary shared tab must not be mutated');
  assert.equal(sessionTrace.some(x=>`${x.url}\n${x.body}`.includes(String(buttonImport.local_port))),false,'local imported address must not be broadcast');
  console.log('PASS full CoBrowser shell button: source match, click-only import, bad-proxy local HTTP+WS/HMR, no local-address broadcast, shared tab unchanged');
  const cobrowserShot=await shell.webContents.capturePage();fs.writeFileSync(path.join(root,'tmp','portfwd-ui-cobrowser-e2e.png'),cobrowserShot.toPNG());
  await request({op:'revoke',id:buttonImport.import});
  await until(async()=>{const s=await request({op:'status'});return s.result?.imports?.length===0;},'CoBrowser revoke');
  fs.writeFileSync(process.env.FLOPS_VITE_SOURCE, "document.querySelector('#version').textContent='button-v3';\nif(import.meta.hot) import.meta.hot.accept();\n");await wait(1000);assert.equal(await buttonPage.executeJavaScript("document.querySelector('#version')?.textContent"),'button-v2');
  console.log('PASS CoBrowser-created import revocation disconnects HMR');
  apiServer.close();app.exit(0);process.exit(0);
}).catch(error=>{console.error(error.stack||error);app.exit(1);});
