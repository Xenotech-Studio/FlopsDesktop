// Invoked by the isolated backend integration test, never by the production app.
const { app, ipcMain, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const { registerIpcHandlers } = require('../main/ipcHandlers');
process.on('uncaughtException', error => { console.error(error); app.exit(1); });
const scriptIndex = process.argv.findIndex(arg => arg.endsWith('electronQueueCancellation.cjs'));
const [coreUrl, cid, probeDir] = process.argv.slice(scriptIndex + 1);
setTimeout(() => app.exit(2), 30000).unref();
app.setPath('userData', path.join(probeDir, 'user-data'));
app.disableHardwareAcceleration();
process.env.FLOPS_RUNTIME_URL = coreUrl;
const { requestRuntime: request } = require('../bridge/runtimeClient');
app.whenReady().then(async () => {
  const noop = async () => ({});
  registerIpcHandlers({ ipcMain, app, settings: {}, getMainWindow: () => null,
    runtime: { requestRuntimeWithAutoStart: request, requestRuntimeStatusOnly: request,
      startCoreServiceFromUi: noop, restartCoreServiceFromUi: noop, stopCoreServiceFromUi: noop } });
  const win = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } });
  const html = path.join(probeDir, 'probe.html');
  fs.writeFileSync(html, '<html><body><div id="queue"></div></body></html>');
  await win.loadFile(html);
  const moduleUrl = pathToFileURL(path.resolve(__dirname, '../src/utils/queueCancellation.mjs')).href;
  const result = await win.webContents.executeJavaScript(`(async () => {
    const { ipcRenderer } = require('electron');
    const { cancelAndRefreshInput } = await import(${JSON.stringify(moduleUrl)});
    const cid = ${JSON.stringify(cid)}; const notices = []; const outcomes = [];
    const refresh = async () => {
      const data = await ipcRenderer.invoke('core:chat:getSendQueue', cid);
      document.querySelector('#queue').textContent = JSON.stringify(data.items.map(i => i.id));
    };
    for (const id of ['pending', 'delivered', 'processing', 'pending']) {
      const button = document.createElement('button'); button.textContent = '×'; document.body.append(button);
      outcomes.push(await new Promise((resolve, reject) => {
        button.onclick = () => cancelAndRefreshInput({ id,
          cancel: () => ipcRenderer.invoke('core:chat:deleteSendQueueItem', {conversationId:cid,itemId:id}),
          refresh, remove: () => button.remove(), notify: message => notices.push(message)
        }).then(resolve,reject); button.click();
      }));
    }
    return { outcomes, notices, queue: JSON.parse(document.querySelector('#queue').textContent) };
  })()`);
  assert.deepEqual(result.outcomes.map(x => x.remove), [true,true,false,true]);
  assert.deepEqual(result.queue, ['processing']);
  assert.equal(result.notices.length, 2);
  console.log('ELECTRON_QUEUE_CANCEL_PASSED ' + JSON.stringify(result));
  win.destroy(); app.quit();
}).catch(error => { console.error(error); app.exit(1); });
