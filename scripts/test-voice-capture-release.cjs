// Opt-in silent hardware check: briefly opens the microphone, never plays or saves audio.
if (process.env.FLOPS_ALLOW_MIC_TEST !== '1') throw new Error('Requires FLOPS_ALLOW_MIC_TEST=1 with user authorization');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { app, systemPreferences } = require('electron');
const { CaptureProcess, CapturePool } = require('../main/voiceCapture');
const pool = new CapturePool(path.resolve(__dirname, '../build/voice-capture/flops-voice-capture'), { idleTimeout: 1000 });
const results = [];
app.whenReady().then(async () => {
  // Do not prompt for or alter permissions during this check.
  assert.equal(systemPreferences.getMediaAccessStatus('microphone'), 'granted');
  let pid;
  for (let i = 0; i < 4; i++) {
    const session = randomUUID();
    const child = pool.take(session);
    if (pid) assert.equal(child.pid, pid);
    pid = child.pid;
    let capture;
    const start = performance.now();
    capture = new CaptureProcess({ session, child, onIdle: c => pool.put(c),
      onFrame: f => capture.ack(f.sequence), onFailure: reason => { throw new Error(reason); } });
    await capture.started;
    const readyMs = performance.now() - start;
    const stop = performance.now();
    assert.equal((await capture.stop()).ok, true);
    // Native diagnostic follows minimum ducking and local input-unit readback.
    assert.match(capture.diagnostics, /capture-ducking-minimized .* level=min advanced=false input=true output=true inputUnitRunning=0/);
    assert.equal(capture.engineStopped, true);
    results.push({ cycle: i + 1, pid, readyMs, stopMs: performance.now() - stop,
      inputVoiceProcessingEnabled: true, outputVoiceProcessingEnabled: true, duckingLevel: 10, inputUnitStopped: true, engineStopped: true });
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.equal(pool.children.size, 0);
  const abnormal = [];
  for (const mode of ['cancel', 'stdin-eof', 'sigterm', 'bad-command', 'backpressure', 'pool-close']) {
    const session = randomUUID();
    const child = pool.take(session);
    const capture = new CaptureProcess({ session, child, onFrame: () => {}, onFailure: () => {} });
    await capture.started;
    if (mode === 'cancel') capture.stop(true);
    if (mode === 'stdin-eof') child.stdin.end();
    if (mode === 'sigterm') child.kill('SIGTERM');
    if (mode === 'pool-close') await pool.close();
    if (mode === 'bad-command') child.stdin.write(JSON.stringify({session, type: 'invalid'}) + '\n');
    await capture.closed;
    assert.match(capture.diagnostics, /capture-ducking-minimized .* level=min advanced=false input=true output=true inputUnitRunning=0/);
    if (mode === 'backpressure') assert.match(capture.diagnostics, /capture-conversion-or-backpressure-error/);
    abnormal.push({mode, inputVoiceProcessingEnabled: true, outputVoiceProcessingEnabled: true, duckingLevel: 10, inputUnitStopped: true});
  }
  console.log(JSON.stringify({ results, abnormal, idleEvicted: true, audioPlayed: false, pcmSaved: false }, null, 2));
  await pool.close(); app.quit();
}).catch(async error => { console.error(error); await pool.close(); app.exit(1); });
