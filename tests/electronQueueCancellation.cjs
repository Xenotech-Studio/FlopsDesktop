// Invoked by the isolated backend integration test, never by the production app.
// Point the runtime client at the test core BEFORE any module is loaded:
// runtimeClient reads FLOPS_RUNTIME_URL once at require time, and ipcHandlers
// pulls it in transitively. Setting it later silently fell back to the real
// local core on 127.0.0.1:18300 (and through it, the real server session).
{
  const i = process.argv.findIndex(arg => arg.endsWith('electronQueueCancellation.cjs'));
  process.env.FLOPS_RUNTIME_URL = process.argv[i + 1];
}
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
const runtimeClient = require('../bridge/runtimeClient');
assert.equal(runtimeClient.RUNTIME_BASE_URL, coreUrl, 'probe must never reach a real local core');
const { requestRuntime: request } = runtimeClient;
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
  // Legacy 'processing' rows are refused for cancellation but no longer listed as
  // pending (server startup normalizes them back to 'pending' since 2026-11-11).
  assert.deepEqual(result.queue, []);
  assert.equal(result.notices.length, 2);
  console.log('ELECTRON_QUEUE_CANCEL_PASSED ' + JSON.stringify(result));
  win.destroy(); app.quit();
}).catch(error => { console.error(error); app.exit(1); });
