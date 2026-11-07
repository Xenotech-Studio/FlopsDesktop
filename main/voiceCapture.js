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
  constructor({ executable, session, onFrame, onFailure, spawnProcess = spawn, child = null, onIdle = null, startTimeout = 10000, killTimeout = 2500 }) {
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
    this.child = child || spawnProcess(executable, [session], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.onIdle = onIdle;
    this.listeners = [];
    const listen = (target, event, callback) => {
      target.on(event, callback); this.listeners.push([target, event, callback]);
    };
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
        if (header.voiceProcessingEnabled !== false || header.outputVoiceProcessingEnabled !== false ||
            header.engineStopped !== true) throw new Error('unconfirmed-voice-processing-release');
        if (!this.ready) this.rejectStart(new Error('helper-stopped-before-ready'));
        this.engineStopped = true;
        this.ended = true;
      } else throw new Error('unknown-frame');
    });
    listen(this.child.stdout, 'data', chunk => {
      try {
        this.decoder.push(chunk);
        if (this.ended && this.onIdle && !this.failure) {
          if (this.decoder.buffer.length) throw new Error('unexpected-end-tail');
          clearTimeout(this.startTimer); clearTimeout(this.killTimer);
          this.detach();
          this.onIdle(this.child);
          this.resolveClose({ ok: true, released: true });
        }
      } catch (error) { this.fail(error); }
    });
    // Keep diagnostics bounded and out of audio/renderer IPC.
    this.diagnostics = '';
    listen(this.child.stderr, 'data', chunk => {
      const message = chunk.toString('utf8');
      this.diagnostics = (this.diagnostics + message).slice(-8192);
      console.warn('[voice-capture]', message.slice(0, 4096).trim());
    });
    listen(this.child.stdin, 'error', error => { if (!this.stopping) this.fail(error); });
    listen(this.child, 'error', error => this.fail(error));
    listen(this.child, 'close', (code, signal) => {
      clearTimeout(this.startTimer); clearTimeout(this.killTimer);
      this.detach();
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
  detach() {
    this.finished = true;
    for (const [target, event, callback] of this.listeners) target.removeListener(event, callback);
    this.listeners = [];
  }
  send(type, fields = {}) {
    if (this.finished || this.child.stdin.destroyed || this.child.stdin.writableEnded) return;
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
    this.child.evictionReason = error.message;
    console.debug('[voice-capture] failure', { pid: this.child.pid, reason: error.message });
    this.rejectStart(error);
    this.send('cancel');
    this.armKill();
  }
  armKill() {
    if (!this.killTimer) this.killTimer = setTimeout(() => {
      this.child.evictionReason ||= 'stop-timeout';
      console.debug('[voice-capture] kill-timeout', { pid: this.child.pid, reason: this.child.evictionReason });
      this.child.kill('SIGKILL');
    }, this.killTimeout);
  }
  stop(cancel = false) {
    if (!this.stopping) {
      this.stopping = true;
      if (cancel) this.child.evictionReason ||= 'cancelled';
      this.send(cancel ? 'cancel' : 'stop');
      this.armKill();
    }
    return this.closed;
  }
}

// Only a normally drained session can lend its process to another session.
// Idle helpers retain no engine, audio nodes, converter or PCM; no prewarming.
class CapturePool {
  constructor(executable, { spawnProcess = spawn, idleTimeout = 60000, killTimeout = 2500 } = {}) {
    this.executable = executable;
    this.spawnProcess = spawnProcess;
    this.idleTimeout = idleTimeout;
    this.killTimeout = killTimeout;
    this.children = new Set();
    this.idle = null;
    this.closing = false;
    this.enabled = true;
  }
  take(session) {
    if (this.closing) throw new Error('capture-pool-closed');
    clearTimeout(this.idleTimer);
    const idle = this.idle;
    this.idle = null;
    if (idle && idle.exitCode == null && idle.signalCode == null && !idle.killed && !idle.stdin.destroyed) return idle;
    if (idle) this.terminate(idle, 'invalid-idle');
    const child = this.spawnProcess(this.executable, [session, '--persistent'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.children.add(child);
    // Idle exits/errors must be handled even when no CaptureProcess is attached.
    child.voiceDiagnostics = '';
    child.stderr?.on('data', chunk => {
      child.voiceDiagnostics = (child.voiceDiagnostics + chunk.toString('utf8')).slice(-8192);
    });
    child.on('error', error => console.debug('[voice-capture] process-error', child.pid, error.message));
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => {
      console.debug('[voice-capture] exit', { pid: child.pid, reason: child.evictionReason || 'native-exit', code, signal,
        diagnostics: child.voiceDiagnostics });
      this.children.delete(child);
      if (this.idle === child) { this.idle = null; clearTimeout(this.idleTimer); }
    });
    return child;
  }
  put(child) {
    if (this.closing || !this.enabled || child.killed || child.stdin.destroyed || child.exitCode != null || child.signalCode != null) {
      this.terminate(child, this.closing ? 'app-quit' : !this.enabled ? 'ducking-disabled' : 'invalid-return'); return;
    }
    this.idle = child;
    this.idleTimer = setTimeout(() => {
      if (this.idle === child) this.idle = null;
      // Both nodes have already revoked voice processing.
      this.terminate(child, 'idle-timeout');
    }, this.idleTimeout);
    this.idleTimer.unref?.();
  }
  async setEnabled(enabled) {
    this.enabled = enabled;
    if (!enabled) {
      clearTimeout(this.idleTimer);
      const child = this.idle;
      this.idle = null;
      if (child) await this.terminate(child, 'ducking-disabled');
    }
    return { ok: true };
  }
  terminate(child, reason) {
    if (child.termination) return child.termination;
    child.evictionReason = reason;
    console.debug('[voice-capture] evict', { pid: child.pid, reason });
    if (!this.children.has(child)) return Promise.resolve();
    child.termination = new Promise(resolve => {
      const timer = setTimeout(() => {
        console.debug('[voice-capture] kill-timeout', { pid: child.pid, reason });
        child.kill('SIGKILL');
      }, this.killTimeout);
      child.once('close', () => { clearTimeout(timer); resolve(); });
      child.kill('SIGTERM');
    });
    return child.termination;
  }
  async close() {
    this.closing = true;
    clearTimeout(this.idleTimer);
    this.idle = null;
    await Promise.all([...this.children].map(child => this.terminate(child, 'app-quit')));
  }
}

function registerVoiceCapture({ app, ipcMain, systemPreferences }) {
  const sessions = new Map();
  const executable = app.isPackaged
    ? path.join(process.resourcesPath, 'voice-capture', 'flops-voice-capture')
    : path.join(__dirname, '..', 'build', 'voice-capture', 'flops-voice-capture');
  const pool = new CapturePool(executable);
  const owned = (event, session) => {
    const entry = sessions.get(event.sender.id);
    return entry?.session === session ? entry : null;
  };
  ipcMain.handle('voice-capture:start', async (event, { session } = {}) => {
    if (process.platform !== 'darwin' || !UUID.test(session || '')) throw new Error('unsupported-capture');
    if (sessions.size) throw new Error('microphone-busy');
    if (!fs.existsSync(executable)) throw new Error('helper-not-built');
    pool.enabled = true;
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
        child: pool.take(session), onIdle: child => pool.put(child),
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
  ipcMain.handle('voice-capture:set-enabled', (_event, { enabled } = {}) => pool.setEnabled(enabled === true));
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
    if (quitting || (!sessions.size && !pool.children.size)) return;
    event.preventDefault();
    quitting = true;
    const pending = [...sessions.values()].map(entry => {
      entry.cancelled = true;
      return entry.capture?.stop(true);
    });
    Promise.allSettled(pending).then(() => pool.close()).then(() => app.quit());
  });
}

module.exports = { FrameDecoder, CaptureProcess, CapturePool, registerVoiceCapture };
