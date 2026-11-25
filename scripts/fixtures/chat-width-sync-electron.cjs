const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const root = process.argv.find((arg) => arg.startsWith('--probe-root='))?.slice('--probe-root='.length);

let settings = { 'layout.cowriter.xwidePaneWidth': 700 };
ipcMain.on('native-scroll:available', (event) => { event.returnValue = false; });
ipcMain.on('scroll-perf:available', (event) => { event.returnValue = false; });
ipcMain.on('localSettings:hydrate', (event) => { event.returnValue = { ...settings }; });
ipcMain.on('localSettings:set', (event, patch) => {
  settings = { ...settings, ...patch };
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed() && win.webContents.id !== event.sender.id) win.webContents.send('localSettings:changed', patch);
  }
});
ipcMain.handle('core:viewportState:get', async () => ({}));
ipcMain.handle('core:viewportState:set', async () => ({ ok: true }));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const loaded = (win) => new Promise((resolve, reject) => {
  win.webContents.once('did-finish-load', resolve);
  win.webContents.once('did-fail-load', (_e, code, message) => reject(new Error(`${code}: ${message}`)));
});
async function until(win, expression, message) {
  for (let i = 0; i < 100; i += 1) {
    if (await win.webContents.executeJavaScript(`Boolean(${expression})`)) return;
    await wait(50);
  }
  throw new Error(message);
}
async function metrics(win) {
  return win.webContents.executeJavaScript(`(()=>{const panel=document.querySelector('[data-panel]:not([style*="display: none"])');const main=panel.querySelector('.chat-body-main');const inner=panel.querySelector('.chat-area-scroll-inner');return{panel:panel.dataset.panel,main:Math.round(main.getBoundingClientRect().width),content:parseInt(main.style.getPropertyValue('--chat-content-max-width'),10),rendered:Math.round(inner.getBoundingClientRect().width),pref:window.localSettings.get('layout.cowriter.chatContentMaxWidth')}})()`);
}
async function create(width, expectHandle = true) {
  const win = new BrowserWindow({ show: false, width, height: 800, webPreferences: { preload: path.join(root, 'bridge/preload.js'), contextIsolation: true, nodeIntegration: false } });
  const done = loaded(win);
  await win.loadFile(path.join(__dirname, 'index.html'));
  await done;
  if (!expectHandle) return win;
  try {
    await until(win, `document.querySelector('.chat-cowriter-chat-column-resize-handle')`, 'real panel resize handle did not mount');
  } catch (error) {
    const debug = await win.webContents.executeJavaScript(`({text:document.body.innerText.slice(0,500),body:document.body.className,panels:[...document.querySelectorAll('[data-panel]')].map(x=>({id:x.dataset.panel,html:x.innerHTML.slice(0,300)}))})`);
    throw new Error(`${error.message}: ${JSON.stringify(debug)}`);
  }
  return win;
}
async function main() {
  const wide = await create(2200);
  const narrow = await create(1100, false);
  const handle = await wide.webContents.executeJavaScript(`document.querySelector('.chat-cowriter-chat-column-resize-handle').getBoundingClientRect().toJSON()`);
  wide.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(handle.x + 2), y: Math.round(handle.y + 20), button: 'left', clickCount: 1 });
  wide.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(handle.x + 250), y: Math.round(handle.y + 20), movementX: 248, movementY: 0 });
  wide.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(handle.x + 250), y: Math.round(handle.y + 20), button: 'left', clickCount: 1 });
  await wait(300);
  const saved = settings['layout.cowriter.chatContentMaxWidth'];
  assert(saved > 450, 'native drag must persist a wider user preference');
  await wide.webContents.executeJavaScript(`window.selectPanel('two')`);
  await until(wide, `document.querySelector('[data-panel="two"] .chat-cowriter-chat-column-resize-handle')`, 'already-mounted sibling did not activate');
  assert.equal((await metrics(wide)).pref, saved);
  const narrowMetrics = await metrics(narrow);
  assert.equal(narrowMetrics.pref, saved, 'same-device sibling window must receive preference');
  assert(narrowMetrics.content <= narrowMetrics.main - 20, `narrow window must cap rendered content to remaining space: ${JSON.stringify(narrowMetrics)}`);
  assert(narrowMetrics.rendered <= narrowMetrics.main, `rendered chat must not overflow remaining column: ${JSON.stringify(narrowMetrics)}`);
  assert(narrowMetrics.content < saved, 'temporary cap must not overwrite the preference');
  narrow.setSize(2200, 800);
  await wait(350);
  const expanded = await metrics(narrow);
  assert.equal(expanded.pref, saved);
  assert.equal(expanded.content, saved, 'wider window must restore the saved preference');
  const reloaded = loaded(narrow); narrow.reload(); await reloaded;
  await until(narrow, `document.querySelector('.chat-cowriter-chat-column-resize-handle')`, 'refreshed panel did not hydrate');
  assert.equal((await metrics(narrow)).pref, saved, 'refresh must hydrate persisted preference');
  wide.destroy(); narrow.destroy();
}
app.whenReady().then(main).then(() => app.exit(0)).catch((error) => { console.error(error); app.exit(1); });
