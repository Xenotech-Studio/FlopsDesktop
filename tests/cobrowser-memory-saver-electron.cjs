'use strict';

const assert = require('node:assert/strict');
const { app, BrowserWindow, WebContentsView } = require('electron');

const timeout = (promise, label, ms = 5000) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
]);

async function main() {
  await app.whenReady();
  assert.equal(process.versions.electron, '45.0.0');
  assert.equal(process.versions.chrome, '156.0.8078.48');
  assert.equal(BrowserWindow.getAllWindows().length, 0, 'probe must stay windowless');

  const view = new WebContentsView({
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  const wc = view.webContents;
  assert.equal(typeof wc.isCurrentlyAudible, 'function');
  assert.equal(typeof wc.isBeingCaptured, 'function');
  assert.equal(typeof wc.close, 'function');

  await wc.loadURL(`data:text/html,${encodeURIComponent(`<!doctype html>
    <input value="isolated probe">
    <script>
      window.unloadGuard = event => { event.preventDefault(); event.returnValue = ''; };
      window.addEventListener('beforeunload', window.unloadGuard);
    </script>`)}`);

  const prevented = timeout(new Promise(resolve => wc.once('will-prevent-unload', resolve)), 'will-prevent-unload');
  wc.close({ waitForBeforeUnload: true });
  await prevented;
  assert.equal(wc.isDestroyed(), false, 'beforeunload must conservatively retain the page');

  await wc.executeJavaScript("window.removeEventListener('beforeunload', window.unloadGuard)");
  const destroyed = timeout(new Promise(resolve => wc.once('destroyed', resolve)), 'destroyed');
  wc.close({ waitForBeforeUnload: true });
  await destroyed;
  assert.equal(wc.isDestroyed(), true);
  assert.equal(BrowserWindow.getAllWindows().length, 0, 'probe must not create an OS window');
}

main()
  .then(() => { console.log('windowless Electron memory-saver capability probe passed'); app.quit(); })
  .catch(error => { console.error(error); process.exitCode = 1; app.quit(); });
