'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const profile = app.commandLine.getSwitchValue('user-data-dir');
assert(profile.startsWith('/tmp/flops-probe-port-modal-'), 'isolated --user-data-dir required');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const root = path.resolve(__dirname, '..');
const outputDir = path.join(root, 'tmp');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label) {
  for (let i = 0; i < 200; i += 1) {
    const value = await fn();
    if (value) return value;
    await wait(25);
  }
  throw new Error(`timeout: ${label}`);
}

async function buildFixture() {
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'ui.jsx'), `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import Ports,{openPortForwardDialog} from ${JSON.stringify(path.join(root, 'src/components/CocoderPorts.jsx'))};
    import CocoderAddRootModal from ${JSON.stringify(path.join(root, 'src/cocoder-ui-core/components/CocoderAddRootModal.jsx'))};
    import ${JSON.stringify(path.join(root, 'src/app.css'))};
    import ${JSON.stringify(path.join(root, 'src/theme-desktop.css'))};
    import ${JSON.stringify(path.join(root, 'src/cowriter-desktop.css'))};
    const devices=[
      {device_id:'mac',name:'Steven的主MacBookPro',online:true},
      {device_id:'mac-other',name:'Steven的主MacBookPro',online:true},
      {device_id:'windows',name:'Windows-XENO-PC',online:true},
      {device_id:'server',name:'FlopsServer',online:true},
      {device_id:'other',name:'其余执行端',online:true},
    ];
    const root=createRoot(document.getElementById('root'));
    const render=(nextDevices=devices,nextRoots=[{deviceId:'mac'},{deviceId:'mac'},{deviceId:'windows'},{deviceId:'server'}])=>
      root.render(<Ports visible devices={nextDevices} roots={nextRoots} localDeviceId="mac"/>);
    render();
    window.renderPorts=()=>render();
    window.renderOverflowTabs=()=>render(Array.from({length:18},(_,index)=>({device_id:'overflow-'+index,name:'远端设备-'+String(index).padStart(2,'0')+'-LongName',online:true})),[]);
    window.renderWorkspacePicker=()=>root.render(<CocoderAddRootModal session={{device_id:'windows'}} devices={[{deviceId:'windows',name:'Windows-XENO-PC',online:true}]} preferredDeviceIds={['windows']} onClose={()=>{}}/>);
    window.openPorts=()=>openPortForwardDialog({initialDeviceIds:['mac','mac','windows','server']});
    window.renderOnlyLocal=()=>render([{device_id:'mac',name:'Steven的主MacBookPro',online:true}],[{deviceId:'mac'}]);
    window.startPortObservation=()=>{ window.portMutationCount=0; window.portObserver=new MutationObserver(records=>{window.portMutationCount+=records.length}); window.portObserver.observe(document.querySelector('.port-forward-dialog'),{subtree:true,childList:true,attributes:true,characterData:true}); };
    window.readPortGeometry=()=>{const dialog=document.querySelector('.port-forward-dialog').getBoundingClientRect(),body=document.querySelector('.port-forward-body');return {dialog:[dialog.x,dialog.y,dialog.width,dialog.height],body:[body.clientWidth,body.clientHeight,body.scrollHeight],scrollTop:body.scrollTop,mutations:window.portMutationCount};};
    window.readModalSkin=()=>{const backdrop=document.querySelector('.cocoder-add-backdrop'),modal=document.querySelector('.cocoder-add-modal'),close=document.querySelector('.cocoder-add-close');const pick=(node,names)=>Object.fromEntries(names.map(name=>[name,getComputedStyle(node)[name]]));return {backdrop:pick(backdrop,['position','inset','backgroundColor','display','alignItems','justifyContent','padding','zIndex','backdropFilter']),modal:pick(modal,['backgroundColor','borderTopColor','borderTopWidth','borderRadius','boxShadow']),close:pick(close,['width','height','borderRadius','backgroundColor'])};};
  `);
  fs.writeFileSync(path.join(profile, 'ui.html'), '<!doctype html><meta charset="utf-8"><style>html,body,#root{margin:0;width:100%;height:100%}body{background:var(--color-bg,#fff)}</style><div id="root"></div><script src="ui.js"></script>');
  const webpack = require('webpack');
  await new Promise((resolve, reject) => webpack({ mode: 'development', devtool: false,
    entry: path.join(profile, 'ui.jsx'), output: { path: profile, filename: 'ui.js' },
    resolve: { extensions: ['.js', '.jsx'], modules: [path.join(root, 'node_modules')] },
    module: { rules: [
      { test: /\.jsx?$/, exclude: /node_modules/, use: { loader: require.resolve('babel-loader'), options: { configFile: false, babelrc: false, presets: [require.resolve('@babel/preset-react')] } } },
      { test: /\.css$/, use: [require.resolve('style-loader'), require.resolve('css-loader')] },
    ] },
  }, (error, stats) => error || stats.hasErrors() ? reject(error || Error(stats.toString({ all: false, errors: true }))) : resolve()));
}

setTimeout(() => { console.error('DEADLINE'); app.exit(2); }, 60000).unref();
app.whenReady().then(async () => {
  await buildFixture();
  ipcMain.on('native-scroll:available', event => { event.returnValue = false; });
  ipcMain.on('scroll-perf:available', event => { event.returnValue = false; });
  ipcMain.on('localSettings:hydrate', event => { event.returnValue = {}; });
  const calls = { windows: 0, server: 0 };
  const forwardCalls = [];
  let finishSlowWindows;
  ipcMain.handle('core:ports:control', (_event, payload) => {
    if (payload.op === 'suggest_local_port') {
      forwardCalls.push({...payload});
      return { ok: true, result: { local_port: payload.source_port === 8080 ? 8081 : payload.source_port } };
    }
    if (payload.op === 'device_export') {
      forwardCalls.push({...payload});
      return { ok: true, result: { export: 'created-' + payload.port, port: payload.port } };
    }
    if (payload.op === 'import') {
      forwardCalls.push({...payload});
      return payload.local_port === 6200 ? { ok: false, error: 'local_port_in_use' }
        : { ok: true, result: { import: 'imported-' + payload.local_port, local_port: payload.local_port } };
    }
    if (payload.op === 'device_revoke') { forwardCalls.push({...payload}); return { ok: true, result: { revoked: 'export' } }; }
    if (payload.op === 'status') return { ok: true, result: { exports: [], imports: [{ import: 'im-win', export: 'win-vite',
      remote_device: 'windows', remote_port: 5173, local_port: 15173 }] } };
    if (payload.op === 'remote_ls') return { ok: true, result: [
      { device_id: 'windows', export: 'win-vite', port: 5173 },
      { device_id: 'server', export: 'server-one', port: 8080 },
      { device_id: 'server', export: 'server-two', port: 8081 },
    ] };
    if (payload.op === 'device_status') {
      calls[payload.device_id] += 1;
      if (payload.device_id === 'windows' && calls.windows === 1) {
        return { ok: true, result: { exports: [{ export: 'win-vite', port: 5173, name: 'Vite', source_listener: 'listening' }], imports: [] } };
      }
      if (payload.device_id === 'windows' && calls.windows === 2) {
        return new Promise(resolve => { finishSlowWindows = () => resolve({ ok: true, result: {
          exports: [{ export: 'stale-windows', port: 8828, name: 'STALE' }], imports: [] } }); });
      }
      if (payload.device_id === 'server' && calls.server === 2) return { ok: false, error: 'control_timeout', message: null };
      if (payload.device_id === 'other') return { ok: true, result: { exports: Array.from({ length: 18 }, (_, index) => ({
        export: 'other-' + index, port: 7000 + index, source_listener: index % 2 ? 'not_listening' : 'unknown' })), imports: [] } };
      return { ok: true, result: { exports: [], imports: [] } };
    }
    return { ok: true, result: {} };
  });
  const win = new BrowserWindow({ show: false, width: 1120, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'bridge/preload.js') } });
  await win.loadFile(path.join(profile, 'ui.html'));
  fs.mkdirSync(outputDir, { recursive: true });
  await win.webContents.executeJavaScript("window.renderWorkspacePicker();document.documentElement.dataset.theme='light'");
  await until(() => win.webContents.executeJavaScript("!!document.querySelector('.cocoder-add-modal')"), 'workspace picker reference');
  const workspaceLightSkin = await win.webContents.executeJavaScript('window.readModalSkin()');
  fs.writeFileSync(path.join(outputDir, 'workspace-picker-reference-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await wait(100);
  const workspaceDarkSkin = await win.webContents.executeJavaScript('window.readModalSkin()');
  fs.writeFileSync(path.join(outputDir, 'workspace-picker-reference-dark.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript('window.renderPorts()');
  await wait(50);
  await win.webContents.executeJavaScript('window.openPorts()');
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length===2"), 'deduplicated remote root tabs');
  assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length"), 2);
  assert.equal(await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].some(x=>x.textContent.includes('主MacBookPro'))"), false);
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tab-count').length===2"), 'cached per-device badges');
  assert.deepEqual(await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tab-count b')].map(x=>x.textContent)"), ['1', '2']);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-tabs i.is-online')"), false);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-more')"), true);
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('Windows')).click()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('.port-forward-row')?.textContent.includes('Windows-XENO-PC:5173')"), 'remote status row');
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('127.0.0.1:15173')"), true);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('正在监听')"), true);
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light'");
  await wait(100);
  const portLightSkin = await win.webContents.executeJavaScript('window.readModalSkin()');
  assert.deepEqual(portLightSkin, workspaceLightSkin, 'light modal skin matches actual workspace picker');
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-nonempty-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await wait(100);
  const portDarkSkin = await win.webContents.executeJavaScript('window.readModalSkin()');
  assert.deepEqual(portDarkSkin, workspaceDarkSkin, 'dark modal skin matches actual workspace picker');
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-nonempty-dark.png'), (await win.capturePage()).toPNG());

  await win.webContents.executeJavaScript("[...document.querySelectorAll('footer button')].find(x=>x.textContent.includes('刷新')).click()");
  await until(() => Boolean(finishSlowWindows), 'slow Windows request');
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('Server')).click()");
  await until(() => win.webContents.executeJavaScript("!document.querySelector('.port-forward-row') && !document.querySelector('.port-forward-loading') && !document.querySelector('.port-forward-message')"), 'server empty state');
  const stableHeight = await win.webContents.executeJavaScript("document.querySelector('.port-forward-dialog').getBoundingClientRect().height");
  finishSlowWindows();
  await wait(100);
  assert.equal(await win.webContents.executeJavaScript("document.body.textContent.includes('STALE')"), false, 'late old-device reply ignored');

  await win.webContents.executeJavaScript("[...document.querySelectorAll('footer button')].find(x=>x.textContent.includes('刷新')).click()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('.port-forward-message')?.textContent.includes('响应超时')"), 'readable transient error');
  assert.equal(await win.webContents.executeJavaScript("document.body.textContent.includes('None')"), false);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-empty')"), false, 'error is not presented as empty');
  assert.ok(Math.abs((await win.webContents.executeJavaScript("document.querySelector('.port-forward-dialog').getBoundingClientRect().height")) - stableHeight) <= 2);
  await win.webContents.executeJavaScript("[...document.querySelectorAll('footer button')].find(x=>x.textContent.includes('刷新')).click()");
  await until(() => win.webContents.executeJavaScript("!document.querySelector('.port-forward-row') && !document.querySelector('.port-forward-loading') && !document.querySelector('.port-forward-message')"), 'error recovery');
  await win.webContents.executeJavaScript("document.querySelector('.port-forward-add').click()");
  await until(() => win.webContents.executeJavaScript("!!document.querySelector('[aria-label=源机端口]')"), 'new forwarding form');
  await win.webContents.executeJavaScript("(()=>{const input=document.querySelector('[aria-label=源机端口]');input.focus();document.execCommand('insertText',false,'8080')})()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('[aria-label=本机端口]').placeholder==='8081'"), 'occupied port increment suggestion');
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light'"); await wait(80);
  fs.writeFileSync(path.join(outputDir, 'portfwd-create-two-ports-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'"); await wait(80);
  fs.writeFileSync(path.join(outputDir, 'portfwd-create-two-ports-dark.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("(()=>{const input=document.querySelector('[aria-label=本机端口]');input.focus();document.execCommand('insertText',false,'9090')})()");
  await win.webContents.executeJavaScript("(()=>{const input=document.querySelector('[aria-label=源机端口]');input.focus();input.select();document.execCommand('insertText',false,'8082')})()");
  await wait(250);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('[aria-label=本机端口]').value"), '9090', 'manual target survives source suggestion changes');
  await win.webContents.executeJavaScript("document.querySelector('.port-forward-form').requestSubmit()");
  await until(() => forwardCalls.some(call => call.op === 'import' && call.local_port === 9090), 'remote export and explicit local import');
  assert.ok(forwardCalls.some(call => call.op === 'device_export' && call.device_id === 'server' && call.port === 8082));
  assert.ok(forwardCalls.some(call => call.op === 'import' && call.export === 'created-8082' && call.local_port === 9090));
  await win.webContents.executeJavaScript("document.querySelector('.port-forward-add').click()");
  await until(() => win.webContents.executeJavaScript("!!document.querySelector('[aria-label=源机端口]')"), 'second forwarding form');
  await win.webContents.executeJavaScript("(()=>{const source=document.querySelector('[aria-label=源机端口]');source.focus();document.execCommand('insertText',false,'6100')})()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('[aria-label=本机端口]').placeholder==='6100'"), 'same-port suggestion');
  await win.webContents.executeJavaScript("(()=>{const input=document.querySelector('[aria-label=本机端口]');input.focus();document.execCommand('insertText',false,'6200');document.querySelector('.port-forward-form').requestSubmit()})()");
  await until(() => forwardCalls.some(call => call.op === 'device_revoke' && call.id === 'created-6100'), 'failed import compensation');
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-message[role=alert]')?.textContent.includes('占用')"), true);
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('Windows')).click()");
  await until(() => win.webContents.executeJavaScript("!document.querySelector('.port-forward-form') && !document.querySelector('.port-forward-message[role=alert]')"), 'device switch clears create state');
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light'");
  await wait(100);
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-empty-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await wait(100);
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-empty-dark.png'), (await win.capturePage()).toPNG());
  assert.ok(Math.abs((await win.webContents.executeJavaScript("document.querySelector('.port-forward-dialog').getBoundingClientRect().height")) - stableHeight) <= 2);
  await win.webContents.executeJavaScript("document.querySelector('.port-forward-more').click()");
  assert.equal(await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].filter(x=>x.textContent.includes('主MacBookPro')).length"), 1, 'same-name remote remains');
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('其余')).click()");
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-row').length===18"), 'long list');
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('未连接')"), true);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('无法确认')"), true);
  await win.setSize(520, 360);
  await wait(100);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-body').scrollHeight > document.querySelector('.port-forward-body').clientHeight"), true);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-dialog').getBoundingClientRect().bottom <= innerHeight - 15"), true);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-header') && !!document.querySelector('.port-forward-dialog footer')"), true);
  await win.webContents.executeJavaScript("document.querySelector('.port-forward-body').scrollTop=40;window.startPortObservation()");
  const beforeRefresh = await win.webContents.executeJavaScript("window.readPortGeometry()");
  for (let i = 0; i < 3; i += 1) {
    await win.webContents.executeJavaScript("[...document.querySelectorAll('footer button')].find(x=>x.textContent.includes('刷新')).click()");
    await wait(80);
  }
  await wait(5100);
  const afterRefresh = await win.webContents.executeJavaScript("window.readPortGeometry()");
  assert.deepEqual(afterRefresh.dialog, beforeRefresh.dialog, 'dialog geometry stable across manual/automatic refresh');
  assert.deepEqual(afterRefresh.body, beforeRefresh.body, 'list geometry stable across manual/automatic refresh');
  assert.equal(afterRefresh.scrollTop, beforeRefresh.scrollTop, 'scroll position stable across manual/automatic refresh');
  assert.equal(afterRefresh.mutations, 0, 'identical refresh does not mutate dialog DOM');
  await win.setSize(1120, 760);
  await win.webContents.executeJavaScript("window.portObserver.disconnect();window.renderOverflowTabs()");
  await wait(100);
  await win.webContents.executeJavaScript("openPorts=()=>{};window.dispatchEvent(new CustomEvent('flops:port-forward:open',{detail:{showAllDevices:true}}))");
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length===18"), 'overflow tabs');
  const wheelResult = await win.webContents.executeJavaScript(`(() => { const tabs=document.querySelector('.port-forward-tabs'); const before=tabs.scrollLeft; const accepted=tabs.dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true})); return {before,after:tabs.scrollLeft,accepted,max:tabs.scrollWidth-tabs.clientWidth}; })()`);
  assert.ok(wheelResult.max > 0 && wheelResult.after > wheelResult.before && wheelResult.accepted === false, 'useful vertical wheel scrolls tabs horizontally');
  await win.webContents.executeJavaScript("window.renderOnlyLocal()");
  await wait(100);
  await win.webContents.executeJavaScript("window.openPorts()");
  await until(() => win.webContents.executeJavaScript("!!document.querySelector('.port-forward-dialog')"), 'only-local dialog');
  assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length"), 0);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-add').disabled"), true);
  assert.equal(await win.webContents.executeJavaScript("document.body.textContent.includes('此设备还没有端口转发')"), false);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-tabs').dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true}))"), true, 'wheel is not consumed without horizontal overflow');
  console.log('PASS workspace shell parity, dedupe/expander, late reply isolation, stable size, light/dark captures');
  win.destroy();
  app.quit();
}).catch(error => { console.error(error.stack || error); app.exit(1); });
