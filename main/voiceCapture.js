const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Strict incremental decoder: neither pipe chunks nor JSON alone delimit PCM. */
class FrameDecoder {
  constructor(session, onFrame) { this.session = session; this.onFrame = onFrame; this.buffer = Buffer.alloc(0); }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const size = this.buffer.readUInt32BE(0);
      if (!size || size > 4096) throw new Error('invalid-header-size');
      if (this.buffer.length < size + 4) break;
      const header = JSON.parse(this.buffer.subarray(4, size + 4).toString('utf8'));
      if (header.session !== this.session || !Number.isInteger(header.bytes) || header.bytes < 0 || header.bytes > 16384) {
        throw new Error('invalid-frame');
      }
      const total = 4 + size + header.bytes;
      if (this.buffer.length < total) break;
      const pcm = this.buffer.subarray(size + 4, total);
      this.buffer = this.buffer.subarray(total);
      this.onFrame(header, pcm);
    }
    if (this.buffer.length > 20484) throw new Error('frame-buffer-overflow');
  }
}

class CaptureProcess {
  constructor({ executable, session, onFrame, onFailure, spawnProcess = spawn, startTimeout = 10000, killTimeout = 2500 }) {
    this.session = session;
    this.sequence = 0;
    this.ready = false;
    this.ended = false;
    this.stopping = false;
    this.failure = null;
    this.onFailure = onFailure;
    this.started = new Promise((resolve, reject) => { this.resolveStart = resolve; this.rejectStart = reject; });
    // A stop can race the start invocation before its promise is awaited.
    this.started.catch(() => {});
    this.closed = new Promise(resolve => { this.resolveClose = resolve; });
    this.killTimeout = killTimeout;
    this.child = spawnProcess(executable, [session], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.decoder = new FrameDecoder(session, (header, pcm) => {
      if (header.type === 'ready') {
        if (this.ready || header.version !== 1 || header.sampleRate !== 16000 || header.channels !== 1 ||
            header.encoding !== 's16le' || header.ducking !== true || header.advancedDucking !== false || pcm.length) {
          throw new Error('invalid-format-handshake');
        }
        this.ready = true;
        clearTimeout(this.startTimer);
        this.resolveStart(header);
      } else if (header.type === 'pcm') {
        if (!this.ready || this.ended || !pcm.length || pcm.length % 2 || header.sequence !== this.sequence + 1) {
          throw new Error('invalid-pcm-sequence');
        }
        this.sequence = header.sequence;
        onFrame({ ...header, pcm: new Uint8Array(pcm) });
      } else if (header.type === 'ended') {
        if (!this.stopping || this.ended || pcm.length || header.sequence !== this.sequence) throw new Error('invalid-end');
        this.ended = true;
      } else throw new Error('unknown-frame');
    });
    this.child.stdout.on('data', chunk => {
      try { this.decoder.push(chunk); } catch (error) { this.fail(error); }
    });
    // Keep diagnostics bounded and out of audio/renderer IPC.
    this.diagnostics = '';
    this.child.stderr.on('data', chunk => {
      const message = chunk.toString('utf8');
      this.diagnostics = (this.diagnostics + message).slice(-8192);
      console.warn('[voice-capture]', message.slice(0, 4096).trim());
    });
    this.child.stdin.on('error', error => { if (!this.stopping) this.fail(error); });
    this.child.on('error', error => this.fail(error));
    this.child.on('close', (code, signal) => {
      clearTimeout(this.startTimer); clearTimeout(this.killTimer);
      const nativeError = this.diagnostics.match(/capture-error [^\n]*protocolError\("([a-z0-9-]+)"\)/)?.[1];
      if (!this.ready) this.rejectStart(this.failure || new Error(nativeError || `helper-closed-before-ready:${code ?? signal}`));
      const ok = this.stopping && this.ended && code === 0 && !this.decoder.buffer.length && !this.failure;
      if (!ok && !this.failure) this.failure = new Error(`helper-exited:${code ?? signal}`);
      this.resolveClose({ ok, released: true, reason: this.failure?.message });
      if (!ok && !this.stopping && this.ready) this.onFailure(this.failure.message);
    });
    this.startTimer = setTimeout(() => this.fail(new Error('helper-start-timeout')), startTimeout);
    this.send('start');
  }
  send(type, fields = {}) {
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) return;
    if (this.child.stdin.writableLength > 8192) { this.fail(new Error('control-backpressure')); return; }
    this.child.stdin.write(JSON.stringify({ type, session: this.session, ...fields }) + '\n');
  }
  ack(sequence) {
    if (!Number.isInteger(sequence) || sequence < 0 || sequence > this.sequence) return;
    this.send('ack', { sequence });
  }
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    this.rejectStart(error);
    this.send('cancel');
    this.armKill();
  }
  armKill() {
    if (!this.killTimer) this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), this.killTimeout);
  }
  stop(cancel = false) {
    if (!this.stopping) {
      this.stopping = true;
      this.send(cancel ? 'cancel' : 'stop');
      this.armKill();
    }
    return this.closed;
  }
}

function registerVoiceCapture({ app, ipcMain, systemPreferences }) {
  const sessions = new Map();
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, 'voice-capture', 'flops-voice-capture')
    : path.join(__dirname, '..', 'build', 'voice-capture', 'flops-voice-capture');
  const owned = (event, session) => {
    const entry = sessions.get(event.sender.id);
    return entry?.session === session ? entry : null;
  };
  ipcMain.handle('voice-capture:start', async (event, { session } = {}) => {
    if (process.platform !== 'darwin' || !UUID.test(session || '')) throw new Error('unsupported-capture');
    if (sessions.size) throw new Error('microphone-busy');
    if (!fs.existsSync(executable)) throw new Error('helper-not-built');
    const owner = event.sender;
    const entry = { session, capture: null, cancelled: false };
    sessions.set(owner.id, entry);
    const cancel = () => { entry.cancelled = true; return entry.capture?.stop(true); };
    owner.once('destroyed', cancel);
    owner.once('render-process-gone', cancel);
    owner.on('did-start-navigation', cancel);
    const cleanup = () => {
      owner.removeListener('destroyed', cancel);
      owner.removeListener('render-process-gone', cancel);
      owner.removeListener('did-start-navigation', cancel);
      if (sessions.get(owner.id) === entry) sessions.delete(owner.id);
    };
    entry.cleanup = cleanup;
    try {
      const allowed = await systemPreferences.askForMediaAccess('microphone');
      if (entry.cancelled || owner.isDestroyed()) throw new Error('capture-cancelled');
      if (!allowed) throw new Error('microphone-permission-denied');
      entry.capture = new CaptureProcess({ executable, session,
        onFrame: frame => { if (!owner.isDestroyed()) owner.send('voice-capture:frame', frame); },
        onFailure: reason => { if (!owner.isDestroyed()) owner.send('voice-capture:failure', { session, reason }); },
      });
      entry.capture.closed.then(cleanup);
      return await entry.capture.started;
    } catch (error) {
      if (entry.capture) await entry.capture.stop(true);
      cleanup();
      throw error;
    }
  });
  ipcMain.handle('voice-capture:stop', async (event, { session, cancel } = {}) => {
    const entry = owned(event, session);
    if (!entry) return { ok: true };
    entry.cancelled = true;
    if (!entry.capture) { entry.cleanup(); return { ok: true }; }
    return entry.capture.stop(Boolean(cancel));
  });
  ipcMain.on('voice-capture:ack', (event, { session, sequence } = {}) => owned(event, session)?.capture?.ack(sequence));
  let quitting = false;
  app.on('before-quit', event => {
    if (quitting || !sessions.size) return;
    event.preventDefault();
    quitting = true;
    const pending = [...sessions.values()].map(entry => {
      entry.cancelled = true;
      return entry.capture?.stop(true);
    });
    Promise.allSettled(pending).then(() => app.quit());
  });
}

module.exports = { FrameDecoder, CaptureProcess, registerVoiceCapture };
