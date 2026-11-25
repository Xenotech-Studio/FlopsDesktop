const fs = require('node:fs');
const path = require('node:path');

function trace(event, details = {}) {
  if (!process.env?.FLOPS_VOLUME_TRACE) return;
  try { fs.appendFileSync(process.env.FLOPS_VOLUME_TRACE, JSON.stringify({ time: Date.now(), pid: process.pid, event, ...details }) + '\n'); } catch {}
}

// CoreAudio scalar ↔ dB conversion may round by a few Float32 ULPs.
// This is far below a user volume step; do not accept coarse quantization.
const sameVolume = (a, b) => Number.isFinite(a) && Math.abs(a - b) <= 1e-6;

// Windows scalar is audio-tapered: user testing found even 10% too audible.
// 5% means a 0.4 original becomes 0.02; further tuning approaches silence
// for all endpoint audio, including Flops notification sounds.
// Keep these named separately so Windows tuning never changes the accepted macOS behavior.
const WINDOWS_ATTENUATION_RATIO = 0.05;
const MACOS_ATTENUATION_RATIO = 0.10;

// Write-ahead journal: never change hardware unless its original Float32 is durable.
class VolumeController {
  constructor(api, journal, { platform = process.platform } = {}) {
    this.attenuationRatio = platform === 'win32' ? WINDOWS_ATTENUATION_RATIO : MACOS_ATTENUATION_RATIO;
    this.api = api; this.journal = journal; this.active = false; this.device = null;
    this.entries = [];
    if (fs.existsSync(journal)) {
      const data = JSON.parse(fs.readFileSync(journal, 'utf8'));
      if (!Array.isArray(data) || data.some(e => typeof e.uid !== 'string' ||
        ![e.original, e.target].every(n => Number.isFinite(n) && n >= 0 && n <= 1))) throw Error('invalid-volume-journal');
      this.entries = data; trace('journal-read', { entries: data });
    }
    this.tick();
  }
  save() {
    trace('journal-write', { entries: this.entries });
    const temp = this.journal + '.tmp';
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(this.entries)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, this.journal);
    if (process.platform === 'win32') return; // Windows cannot fsync directory handles; file is flushed before rename.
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
      if (sameVolume(d.value, entry.original)) { changed = true; return false; }
      if (entry.confirmed && !entry.restoring && !sameVolume(d.value, entry.target)) {
        trace('preserve-external-volume', { uid: entry.uid, observed: d.value, target: entry.target });
        changed = true; return false;
      } // user owns the new value
      try {
        entry.restoring = true;
        this.save();
        trace('restore-write', { entry, observed: d.value });
        this.api.set(d.id, entry.original);
        // HAL writes can be asynchronous. Keep the journal until readback confirms restoration.
        const after = this.api.snapshot().find(d => d.uid === entry.uid);
        if (sameVolume(after?.value, entry.original)) { changed = true; return false; }
      } catch (error) { trace('restore-error', { error: error.message }); /* retry on next tick/start */ }
      return true;
    });
    if (changed) this.save();
  }
  tick() {
    if (!this.active && !this.entries.length) return;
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
            // No target floor: quiet originals are skipped above; eligible outputs keep the requested ratio.
            const entry = { uid: d.uid, original: d.value, target: Math.fround(d.value * this.attenuationRatio), created: Date.now(), confirmed: false };
            this.entries.push(entry);
            this.save();
            try {
              trace('attenuate-write', { entry });
              this.api.set(d.id, entry.target);
              const actual = this.api.snapshot().find(device => device.uid === entry.uid)?.value;
              if (!sameVolume(actual, entry.target)) throw Error('volume-readback');
              entry.target = actual; // Remember the hardware's accepted scalar for ownership checks.
              entry.confirmed = true;
              trace('attenuate-confirmed', { entry });
              this.save();
            }
            catch (error) {
              this.active = false;
              trace('attenuate-error', { error: error.message });
              this.restore(this.api.snapshot());
            }
          }
        }
      }
    } catch (error) { trace('tick-error', { error: error.message }); /* must never break capture */ }
  }
  start() { trace('controller-start'); if (!this.active) { this.active = true; this.device = null; this.tick(); } return { ok: true }; }
  stop() { trace('controller-stop'); this.active = false; this.device = null; this.tick(); return { ok: true }; }
}

function registerSystemVolume({ app, ipcMain, setDictationMuted = () => {} }) {
  let controller, owner, session, closing;
  const end = () => {
    setDictationMuted(false);
    const result = controller?.stop();
    if (owner) {
      for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) owner.removeListener(name, end);
    }
    owner = null;
    session = null;
    return result;
  };
  app.whenReady().then(() => {
    if (!['darwin', 'win32'].includes(process.platform)) return;
    try {
      const journal = path.join(app.getPath('userData'), 'system-volume-recovery.json');
      if (process.platform === 'win32') {
        const executable = app.isPackaged
          ? path.join(process.resourcesPath, 'system-volume', 'system-volume.exe')
          : path.join(__dirname, '../native/system-volume/bin', process.arch, 'system-volume.exe');
        controller = require('./windowsSystemVolume').createWindowsVolumeController(executable, journal);
        return;
      }
      const api = require(path.join(__dirname, '../native/system-volume/bin', process.arch, 'system_volume.node'));
      controller = new VolumeController(api, journal);
      const timer = setInterval(() => controller.tick(), 200); timer.unref();
    } catch (error) { console.warn('[system-volume] unavailable:', error.message); }
  });
  ipcMain.handle('system-volume:start', (event, args = {}) => {
    trace('system-volume:start', { session: args.session, owner: owner?.id, sender: event.sender.id });
    if (typeof args.session !== 'string' || args.session.length > 128 || owner || closing) return { ok: false };
    owner = event.sender; session = args.session;
    for (const name of ['destroyed', 'render-process-gone', 'did-start-navigation']) owner.once(name, end);
    // Source mute works even when the optional native helper is unavailable.
    setDictationMuted(true);
    return controller?.start() || { ok: true, systemVolume: false };
  });
  ipcMain.handle('system-volume:stop', (event, args = {}) => {
    trace('system-volume:stop', { session: args.session, sender: event.sender.id });
    if (owner === event.sender && session === args.session) return end() || { ok: true };
    return { ok: true };
  });
  ipcMain.handle('system-volume:set-enabled', (_event, { enabled } = {}) => {
    if (!enabled) return end() || { ok: true };
    return { ok: true };
  });
  app.on('before-quit', end);
  app.on('will-quit', event => {
    if (!controller?.close) return end();
    event.preventDefault();
    if (closing) return;
    // Give the Windows worker time to restore volume before Electron exits.
    closing = controller.close().catch(error => {
      console.warn('[system-volume] could not close worker:', error.message);
    }).then(() => {
      controller = null;
      app.quit();
    });
  });
  process.once('exit', end);
}
module.exports = { VolumeController, registerSystemVolume };
