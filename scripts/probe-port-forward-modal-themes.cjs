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
    window.openPorts=()=>openPortForwardDialog({initialDeviceIds:['mac','mac','windows','server']});
    window.renderOnlyLocal=()=>render([{device_id:'mac',name:'Steven的主MacBookPro',online:true}],[{deviceId:'mac'}]);
    window.startPortObservation=()=>{ window.portMutationCount=0; window.portObserver=new MutationObserver(records=>{window.portMutationCount+=records.length}); window.portObserver.observe(document.querySelector('.port-forward-dialog'),{subtree:true,childList:true,attributes:true,characterData:true}); };
    window.readPortGeometry=()=>{const dialog=document.querySelector('.port-forward-dialog').getBoundingClientRect(),body=document.querySelector('.port-forward-body');return {dialog:[dialog.x,dialog.y,dialog.width,dialog.height],body:[body.clientWidth,body.clientHeight,body.scrollHeight],scrollTop:body.scrollTop,mutations:window.portMutationCount};};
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
  const calls = { windows: 0, server: 0 };
  let finishSlowWindows;
  ipcMain.handle('core:ports:control', (_event, payload) => {
    if (payload.op === 'status') return { ok: true, result: { exports: [], imports: [{ import: 'im-win', export: 'win-vite',
      remote_device: 'windows', remote_port: 5173, local_port: 15173 }] } };
    if (payload.op === 'remote_ls') return { ok: true, result: [] };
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
  await win.webContents.executeJavaScript('window.openPorts()');
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length===2"), 'deduplicated remote root tabs');
  assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length"), 2);
  assert.equal(await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].some(x=>x.textContent.includes('主MacBookPro'))"), false);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-more')"), true);
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('Windows')).click()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('.port-forward-row')?.textContent.includes('Windows-XENO-PC:5173')"), 'remote status row');
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('127.0.0.1:15173')"), true);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-row').textContent.includes('正在监听')"), true);
  fs.mkdirSync(outputDir, { recursive: true });
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light'");
  await wait(100);
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-nonempty-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await wait(100);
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
  await win.webContents.executeJavaScript("window.portObserver.disconnect();window.renderOnlyLocal()");
  await wait(100);
  await win.webContents.executeJavaScript("window.openPorts()");
  await until(() => win.webContents.executeJavaScript("!!document.querySelector('.port-forward-dialog')"), 'only-local dialog');
  assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length"), 0);
  assert.equal(await win.webContents.executeJavaScript("document.querySelector('.port-forward-add').disabled"), true);
  assert.equal(await win.webContents.executeJavaScript("document.body.textContent.includes('此设备还没有端口转发')"), false);
  console.log('PASS dedupe/expander, nonempty-to-empty, late reply isolation, transient error recovery, stable size, light/dark captures');
  win.destroy();
  app.quit();
}).catch(error => { console.error(error.stack || error); app.exit(1); });
