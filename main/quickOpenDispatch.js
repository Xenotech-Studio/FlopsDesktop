const { randomUUID } = require('node:crypto');

// Only this queue consumes globalShortcut callbacks. On macOS Electron's global
// accelerator already ignores auto-repeat (see test-quick-open-electron.cjs).
// Do not also bind a renderer keydown handler, or debounce legitimate presses.
function createQuickOpenDispatch({ ipcMain, getMainWindow, openLegacy }) {
  const ready = new WeakSet();
  const attached = new WeakSet();
  const pending = new Map();
  let tail = Promise.resolve();
  let generation = 0;
  function finish(id, result) {
    const item = pending.get(id);
    if (!item) return;
    pending.delete(id);
    clearTimeout(item.timer);
    item.resolve(result);
  }
  function attach(wc) {
    if (attached.has(wc)) return;
    attached.add(wc);
    const reset = () => {
      ready.delete(wc);
      generation += 1;
      for (const [id, item] of pending) if (item.wc === wc) finish(id, 'failed');
    };
    wc.on('destroyed', reset);
    wc.on('render-process-gone', reset);
    wc.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace && ready.has(wc)) reset();
    });
  }
  ipcMain.on('app:quick-open-ready', (event) => {
    if (event.sender !== getMainWindow()?.webContents) return;
    attach(event.sender);
    ready.add(event.sender);
    for (const item of pending.values()) if (item.wc === event.sender) item.send();
  });
  ipcMain.on('app:quick-open-result', (event, { id, result } = {}) => {
    if (pending.get(id)?.wc !== event.sender) return;
    if (['handled', 'open', 'failed'].includes(result)) finish(id, result);
  });
  function request(win, action, foreground = false) {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return Promise.resolve('failed');
    const wc = win.webContents;
    attach(wc);
    const id = randomUUID();
    return new Promise(resolve => {
      let sent = false;
      const item = { wc, resolve, timer: setTimeout(() => {
        console.warn('[quick-open] renderer did not acknowledge', action);
        finish(id, 'failed');
      }, 30000), send() {
        if (sent || !ready.has(wc) || wc.isDestroyed()) return;
        sent = true;
        wc.send('app:quick-open-command', { id, action, foreground });
      } };
      pending.set(id, item);
      item.send();
    });
  }
  function trigger() {
    const win = getMainWindow();
    // Capture BEFORE showing/focusing a window, including embedded browser focus.
    const foreground = Boolean(win && !win.isDestroyed() && win.isFocused() && !win.isMinimized());
    const epoch = generation;
    tail = tail.then(async () => {
      if (epoch !== generation) return;
      const current = getMainWindow();
      if (current && !current.isDestroyed()) {
        const result = await request(current, 'voice', foreground);
        if (result !== 'open') {
          if (result === 'failed') generation += 1;
          return;
        }
      }
      const result = await openLegacy();
      if (result === 'failed') generation += 1;
    }).catch(error => { generation += 1; console.error('[quick-open]', error); });
    return tail;
  }
  return { trigger, request };
}
module.exports = { createQuickOpenDispatch };
