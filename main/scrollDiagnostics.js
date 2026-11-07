'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

// Dev-only, authorized main frame, fixed output path. No renderer-supplied paths
// or arbitrary filesystem/Node capabilities. Never creates a BrowserWindow.
function registerScrollDiagnostics({ app, ipcMain, authorized, setTiming }) {
  const enabled = app.isPackaged === false;
  ipcMain.on('scroll-perf:available', event => { event.returnValue = enabled && authorized(event); });
  const guard = event => { if (!enabled || !authorized(event)) throw Error('Scroll diagnostics unavailable'); };
  ipcMain.handle('scroll-perf:start', event => { guard(event); setTiming(true); return true; });
  ipcMain.handle('scroll-perf:clock', event => { guard(event); return performance.timeOrigin + performance.now(); });
  ipcMain.handle('scroll-perf:finish', async (event, report) => {
    guard(event); setTiming(false);
    if (!report || !Array.isArray(report.events) || !Array.isArray(report.frames) || report.events.length > 20000 || report.frames.length > 50000) throw Error('Invalid scroll report');
    const json = JSON.stringify(report, null, 2);
    if (Buffer.byteLength(json) > 8 * 1024 * 1024) throw Error('Scroll report too large');
    const file = path.join(app.getPath('userData'), 'diagnostics', 'scroll-perf', 'latest.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, json, { mode: 0o600 });
    return file;
  });
}
module.exports = { registerScrollDiagnostics };
