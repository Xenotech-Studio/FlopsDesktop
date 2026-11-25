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
      {device_id:'windows',name:'Windows-XENO-PC',online:true},
      {device_id:'server',name:'FlopsServer',online:true},
      {device_id:'other',name:'其余执行端',online:true},
    ];
    createRoot(document.getElementById('root')).render(<Ports visible devices={devices}
      roots={[{deviceId:'mac'},{deviceId:'mac'},{deviceId:'windows'},{deviceId:'server'}]} localDeviceId="mac"/>);
    window.openPorts=()=>openPortForwardDialog({initialDeviceIds:['mac','mac','windows','server']});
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
  ipcMain.handle('core:ports:control', (_event, payload) => {
    if (payload.op === 'status') return { ok: true, result: { exports: [], imports: [] } };
    if (payload.op === 'remote_ls') return { ok: true, result: [] };
    if (payload.op === 'device_status') return { ok: true, result: payload.device_id === 'windows'
      ? { exports: [{ export: 'win-vite', port: 5173, name: 'Vite' }], imports: [] }
      : { exports: [], imports: [] } };
    return { ok: true, result: {} };
  });
  const win = new BrowserWindow({ show: false, width: 1120, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(root, 'bridge/preload.js') } });
  await win.loadFile(path.join(profile, 'ui.html'));
  await win.webContents.executeJavaScript('window.openPorts()');
  await until(() => win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length===3"), 'deduplicated root tabs');
  assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.port-forward-tabs [role=tab]').length"), 3);
  assert.equal(await win.webContents.executeJavaScript("!!document.querySelector('.port-forward-more')"), true);
  await win.webContents.executeJavaScript("[...document.querySelectorAll('.port-forward-tabs [role=tab]')].find(x=>x.textContent.includes('Windows')).click()");
  await until(() => win.webContents.executeJavaScript("document.querySelector('.port-forward-row span')?.textContent.includes('Vite')"), 'remote status row');
  fs.mkdirSync(outputDir, { recursive: true });
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='light'");
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-light.png'), (await win.capturePage()).toPNG());
  await win.webContents.executeJavaScript("document.documentElement.dataset.theme='dark'");
  await wait(100);
  fs.writeFileSync(path.join(outputDir, 'portfwd-modal-dark.png'), (await win.capturePage()).toPNG());
  console.log('PASS deduplicated roots, remaining-device expander, remote status, light/dark captures');
  win.destroy();
  app.quit();
}).catch(error => { console.error(error.stack || error); app.exit(1); });
