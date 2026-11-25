const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const isolatedUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-local-settings-sync-'));
app.setPath('userData', isolatedUserData);

let settings = {};

ipcMain.on('native-scroll:available', (event) => { event.returnValue = false; });
ipcMain.on('scroll-perf:available', (event) => { event.returnValue = false; });
ipcMain.on('localSettings:hydrate', (event) => { event.returnValue = { ...settings }; });
ipcMain.on('localSettings:set', (event, patch) => {
  for (const [key, value] of Object.entries(patch || {})) {
    if (value == null) delete settings[key];
    else settings[key] = value;
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && win.webContents.id !== event.sender.id) {
      win.webContents.send('localSettings:changed', patch);
    }
  }
});

function loaded(win) {
  return new Promise((resolve, reject) => {
    win.webContents.once('did-finish-load', resolve);
    win.webContents.once('did-fail-load', (_event, code, description) => reject(new Error(`${code}: ${description}`)));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const preload = path.resolve(__dirname, '../bridge/preload.js');
  const options = {
    show: false,
    webPreferences: {
      preload,
      contextIsolation: true,
      nodeIntegration: false,
    },
  };
  const first = new BrowserWindow(options);
  const second = new BrowserWindow(options);
  const firstLoaded = loaded(first);
  const secondLoaded = loaded(second);
  await Promise.all([
    first.loadURL('data:text/html,<main>first</main>'),
    second.loadURL('data:text/html,<main>second</main>'),
    firstLoaded,
    secondLoaded,
  ]);

  for (const win of [first, second]) {
    await win.webContents.executeJavaScript(`
      window.__widthPatches = [];
      window.__stopWidthPatches = window.localSettings.onChanged((patch) => window.__widthPatches.push(patch));
      true;
    `);
  }

  await first.webContents.executeJavaScript(
    `window.localSettings.set('layout.cowriter.docPaneWidth', 640)`,
  );
  await delay(250);

  const firstResult = await first.webContents.executeJavaScript(`({
    value: window.localSettings.get('layout.cowriter.docPaneWidth'),
    patches: window.__widthPatches,
  })`);
  const secondResult = await second.webContents.executeJavaScript(`({
    value: window.localSettings.get('layout.cowriter.docPaneWidth'),
    patches: window.__widthPatches,
  })`);
  assert.deepEqual(firstResult, {
    value: 640,
    patches: [{ 'layout.cowriter.docPaneWidth': 640 }],
  });
  assert.deepEqual(secondResult, firstResult);
  assert.equal(settings['layout.cowriter.docPaneWidth'], 640);

  const secondReloaded = loaded(second);
  second.reload();
  await secondReloaded;
  assert.equal(
    await second.webContents.executeJavaScript(
      `window.localSettings.get('layout.cowriter.docPaneWidth')`,
    ),
    640,
    'a reloaded renderer must hydrate the persisted device-local width',
  );

  await second.webContents.executeJavaScript(
    `window.localSettings.set('layout.cowriter.flowbasePaneWidth', 920)`,
  );
  await delay(250);
  assert.equal(
    await first.webContents.executeJavaScript(
      `window.localSettings.get('layout.cowriter.flowbasePaneWidth')`,
    ),
    920,
    'the reloaded window must continue broadcasting independent width buckets',
  );
  assert.equal(
    await first.webContents.executeJavaScript(
      `window.localSettings.get('layout.cowriter.docPaneWidth')`,
    ),
    640,
  );

  await first.webContents.executeJavaScript(
    `window.localSettings.set('layout.cowriter.chatContentMaxWidth', 730)`,
  );
  await delay(250);
  assert.equal(
    await second.webContents.executeJavaScript(
      `window.localSettings.get('layout.cowriter.chatContentMaxWidth')`,
    ),
    730,
    'chat content preference must cross renderer windows on the same device',
  );

  const firstReloaded = loaded(first);
  first.reload();
  await firstReloaded;
  assert.equal(
    await first.webContents.executeJavaScript(
      `window.localSettings.get('layout.cowriter.chatContentMaxWidth')`,
    ),
    730,
    'chat content preference must rehydrate after refresh',
  );

  first.destroy();
  second.destroy();
}

app.whenReady()
  .then(main)
  .then(() => {
    fs.rmSync(isolatedUserData, { recursive: true, force: true });
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    try { fs.rmSync(isolatedUserData, { recursive: true, force: true }); } catch {}
    app.exit(1);
  });
