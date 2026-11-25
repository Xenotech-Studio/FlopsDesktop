const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const root = process.argv.find((arg) => arg.startsWith('--probe-root='))?.slice('--probe-root='.length);

let settings = {
  'layout.cowriter.docPaneWidth': 800,
  'layout.cowriter.flowbasePaneWidth': 1200,
  'layout.cowriter.xwidePaneWidth': 1000,
};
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
ipcMain.handle('app:window:ensureCowriterLayoutSize', async () => ({ ok: true }));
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
  return win.webContents.executeJavaScript(`(()=>{const panel=document.querySelector('[data-panel]:not([style*="display: none"])');const main=panel.querySelector('.chat-body-main');const inner=panel.querySelector('.chat-area-scroll-inner');const pane=panel.querySelector('.cowriter-doc-pane-shell');return{panel:panel.dataset.panel,pane:Math.round(pane.getBoundingClientRect().width),main:Math.round(main.getBoundingClientRect().width),content:parseInt(main.style.getPropertyValue('--chat-content-max-width'),10),rendered:Math.round(inner.getBoundingClientRect().width),prefs:{normal:window.localSettings.get('layout.cowriter.docPaneWidth'),flow:window.localSettings.get('layout.cowriter.flowbasePaneWidth'),xwide:window.localSettings.get('layout.cowriter.xwidePaneWidth'),chat:window.localSettings.get('layout.cowriter.chatContentMaxWidth')}}})()`);
}
async function create(width, expectHandle = true) {
  const win = new BrowserWindow({ show: false, width, height: 800, webPreferences: { preload: path.join(root, 'bridge/preload.js'), contextIsolation: true, nodeIntegration: false } });
  const done = loaded(win);
  await win.loadFile(path.join(__dirname, 'index.html'));
  await done;
  if (!expectHandle) return win;
  try {
    await until(win, `document.querySelector('.cowriter-doc-pane-resize-handle')`, 'real panel resize handle did not mount');
  } catch (error) {
    const debug = await win.webContents.executeJavaScript(`({text:document.body.innerText.slice(0,500),body:document.body.className,panels:[...document.querySelectorAll('[data-panel]')].map(x=>({id:x.dataset.panel,html:x.innerHTML.slice(0,300)}))})`);
    throw new Error(`${error.message}: ${JSON.stringify(debug)}`);
  }
  return win;
}
async function select(win, id) {
  await win.webContents.executeJavaScript(`window.selectPanel(${JSON.stringify(id)})`);
  await until(win, `document.querySelector('[data-panel=${JSON.stringify(id)}]:not([style*="display: none"]) .cowriter-doc-pane-shell')`, `panel ${id} did not activate`);
  await wait(250);
  return metrics(win);
}
async function main() {
  const wide = await create(2200);
  const narrow = await create(1100, false);

  const expected = { normal: 800, flow: 1200, xwide: 1000 };
  for (const id of Object.keys(expected)) {
    const before = await select(wide, id);
    assert.equal(before.pane, expected[id], `${id} must start at its saved preference`);
  }
  wide.setSize(1100, 800);
  await wait(350);
  for (const id of Object.keys(expected)) {
    const shrunk = await select(wide, id);
    assert(shrunk.pane < expected[id], `${id} must temporarily shrink in a narrow window`);
    assert.equal(shrunk.prefs[id], expected[id], `${id} shrink must not overwrite persisted preference`);
    assert(shrunk.rendered <= shrunk.main, `${id} chat must not overflow the remaining column`);
  }
  wide.setSize(2200, 800);
  await wait(350);
  for (const id of Object.keys(expected)) {
    const restored = await select(wide, id);
    assert.equal(restored.pane, expected[id], `${id} must restore its preference after expansion`);
  }

  const normal = await select(wide, 'normal');
  const paneHandle = await wide.webContents.executeJavaScript(`document.querySelector('[data-panel="normal"] .cowriter-doc-pane-resize-handle').getBoundingClientRect().toJSON()`);
  wide.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(paneHandle.x + 2), y: Math.round(paneHandle.y + 20), button: 'left', clickCount: 1 });
  wide.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(paneHandle.x + 82), y: Math.round(paneHandle.y + 20), movementX: 80, movementY: 0 });
  wide.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(paneHandle.x + 82), y: Math.round(paneHandle.y + 20), button: 'left', clickCount: 1 });
  await wait(300);
  const savedPane = settings['layout.cowriter.docPaneWidth'];
  assert(savedPane > normal.pane, 'native ordinary-pane drag must persist the new preference');
  const sibling = await select(wide, 'sibling');
  assert.equal(sibling.pane, savedPane, 'already-mounted ordinary sibling must adopt the dragged preference');
  assert.equal((await metrics(narrow)).prefs.normal, savedPane, 'ordinary preference must cross windows');

  await select(wide, 'xwide');
  const handle = await wide.webContents.executeJavaScript(`document.querySelector('[data-panel="xwide"] .chat-cowriter-chat-column-resize-handle').getBoundingClientRect().toJSON()`);
  wide.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(handle.x + 2), y: Math.round(handle.y + 20), button: 'left', clickCount: 1 });
  wide.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(handle.x + 250), y: Math.round(handle.y + 20), movementX: 248, movementY: 0 });
  wide.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(handle.x + 250), y: Math.round(handle.y + 20), button: 'left', clickCount: 1 });
  await wait(300);
  const saved = settings['layout.cowriter.chatContentMaxWidth'];
  assert(saved > 450, 'native drag must persist a wider user preference');
  await select(wide, 'normal');
  assert.equal((await metrics(wide)).prefs.chat, saved);
  const narrowMetrics = await metrics(narrow);
  assert.equal(narrowMetrics.prefs.chat, saved, 'same-device sibling window must receive preference');
  assert(narrowMetrics.content <= narrowMetrics.main - 20, `narrow window must cap rendered content to remaining space: ${JSON.stringify(narrowMetrics)}`);
  assert(narrowMetrics.rendered <= narrowMetrics.main, `rendered chat must not overflow remaining column: ${JSON.stringify(narrowMetrics)}`);
  assert(narrowMetrics.content < saved, 'temporary chat cap must not overwrite the preference');
  narrow.setSize(2200, 800);
  await wait(350);
  const expanded = await metrics(narrow);
  assert.equal(expanded.prefs.chat, saved);
  assert.equal(expanded.content, saved, 'wider window must restore the saved preference');
  const reloaded = loaded(narrow); narrow.reload(); await reloaded;
  await until(narrow, `document.querySelector('.cowriter-doc-pane-resize-handle')`, 'refreshed panel did not hydrate');
  const refreshed = await metrics(narrow);
  assert.equal(refreshed.prefs.chat, saved, 'refresh must hydrate persisted chat preference');
  assert.equal(refreshed.prefs.normal, savedPane, 'refresh must hydrate persisted ordinary-pane preference');
  wide.destroy(); narrow.destroy();
}
app.whenReady().then(main).then(() => app.exit(0)).catch((error) => { console.error(error); app.exit(1); });
