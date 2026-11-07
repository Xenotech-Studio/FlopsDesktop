const fs = require('node:fs');
const path = require('node:path');

// Write-ahead journal: never change hardware unless its original Float32 is durable.
class VolumeController {
  constructor(api, journal) {
    this.api = api; this.journal = journal; this.active = false; this.device = null;
    this.entries = [];
    if (fs.existsSync(journal)) {
      const data = JSON.parse(fs.readFileSync(journal, 'utf8'));
      if (!Array.isArray(data) || data.some(e => typeof e.uid !== 'string' ||
        ![e.original, e.target].every(n => Number.isFinite(n) && n >= 0 && n <= 1))) throw Error('invalid-volume-journal');
      this.entries = data;
    }
    this.tick();
  }
  save() {
    const temp = this.journal + '.tmp';
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(this.entries)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, this.journal);
    const dir = fs.openSync(path.dirname(this.journal), 'r');
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  }
  restore(devices) {
    let changed = false;
    this.entries = this.entries.filter(entry => {
      const d = devices.find(d => d.uid === entry.uid);
      if (!d) return true; // unplugged: retain until this UID returns, even across restarts
      // An interrupted, unconfirmed HAL write may still be settling after restart.
      if (!entry.confirmed && Date.now() - entry.created < 1000) return true;
      if (d.value === entry.original) { changed = true; return false; }
      if (entry.confirmed && !entry.restoring && d.value !== entry.target) { changed = true; return false; } // user owns the new value
      try {
        entry.restoring = true;
        this.save();
        this.api.set(d.id, entry.original);
        // HAL writes can be asynchronous. Keep the journal until readback confirms restoration.
        const after = this.api.snapshot().find(d => d.uid === entry.uid);
        if (after?.value === entry.original) { changed = true; return false; }
      } catch { /* retry on next tick/start */ }
      return true;
    });
    if (changed) this.save();
  }
  tick() {
    try {
      let devices = this.api.snapshot();
      const current = devices.find(d => d.default);
      if (!this.active || current?.uid !== this.device) {
        this.restore(devices);
        if (this.active && current?.uid !== this.device) {
          this.device = current?.uid || null;
          devices = this.api.snapshot();
          const d = devices.find(d => d.default);
          // Do not raise quiet outputs or touch mute. Pending recovery blocks all new attenuation.
          if (d && !d.muted && d.value > 0.08 && !this.entries.length) {
            const entry = { uid: d.uid, original: d.value, target: Math.fround(d.value * 0.25), created: Date.now(), confirmed: false };
            this.entries.push(entry);
            this.save();
            try {
              this.api.set(d.id, entry.target);
              if (this.api.snapshot().find(device => device.uid === entry.uid)?.value !== entry.target) throw Error('volume-readback');
              entry.confirmed = true;
              this.save();
            }
            catch { this.active = false; this.restore(this.api.snapshot()); }
          }
        }
      }
    } catch { /* persistence / hardware failures must never break capture */ }
  }
  start() { if (!this.active) { this.active = true; this.device = null; this.tick(); } return { ok: true }; }
  stop() { this.active = false; this.device = null; this.tick(); return { ok: true }; }
}

function registerSystemVolume({ app, ipcMain }) {
  let controller, owner, session;
  const end = () => { controller?.stop(); if (owner) {
    for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) owner.removeListener(name, end);
  } owner = null; session = null; };
  app.whenReady().then(() => {
    if (process.platform !== 'darwin') return;
    try {
      const api = require(path.join(__dirname, '../native/system-volume/bin', process.arch, 'system_volume.node'));
      controller = new VolumeController(api, path.join(app.getPath('userData'), 'system-volume-recovery.json'));
      const timer = setInterval(() => controller.tick(), 200); timer.unref();
    } catch (error) { console.warn('[system-volume] unavailable:', error.message); }
  });
  ipcMain.handle('system-volume:start', (event, args = {}) => {
    if (typeof args.session !== 'string' || args.session.length > 128 || owner) return { ok: false };
    if (!controller) return { ok: false };
    owner = event.sender; session = args.session;
    for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) owner.once(name, end);
    return controller.start();
  });
  ipcMain.handle('system-volume:stop', (event, args = {}) => {
    if (owner === event.sender && session === args.session) end();
    return { ok: true };
  });
  ipcMain.handle('system-volume:set-enabled', (_event, { enabled } = {}) => {
    if (!enabled) end(); return { ok: true };
  });
  app.on('before-quit', end);
  app.on('will-quit', end);
  process.once('exit', end);
}
module.exports = { VolumeController, registerSystemVolume };
