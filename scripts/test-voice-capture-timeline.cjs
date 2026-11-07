// Opt-in hardware probe: captures briefly, discards PCM, never renders or saves audio.
if (process.env.FLOPS_ALLOW_MIC_TEST !== '1') throw new Error('Requires FLOPS_ALLOW_MIC_TEST=1');
const { app, systemPreferences } = require('electron');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { FrameDecoder } = require('../main/voiceCapture');
const delay = ms => new Promise(r => setTimeout(r, ms));
const executable = process.env.FLOPS_PROBE_BINARY || path.resolve(__dirname, '../build/voice-capture/flops-voice-capture');
const results = [];
let child;
async function run(mode, cycles) {
  let session = randomUUID(), resolveReady, resolveEnded, resolvePCM, rejectPending;
  let samples = [], stderr = '';
  child = spawn(executable, [session, '--persistent'], {env: {...process.env, FLOPS_VOICE_PROBE: '1'}});
  child.stdin.on('error', () => {});
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    if (code !== 0) fs.writeFileSync((process.env.FLOPS_PROBE_OUTPUT || '/tmp/flops-voice-timeline.json') + '.failure.log', stderr);
    rejectPending?.(new Error(`Unexpected exit: ${code ?? signal}\n${stderr}`));
    resolve({code, signal});
  }));
  const send = (type, fields = {}) => child.stdin.write(JSON.stringify({type, session, ...fields}) + '\n');
  let decoder;
  child.stdout.on('data', data => decoder.push(data));
  child.stderr.on('data', data => { stderr += data; });
  for (let cycle = 0; cycle < cycles; cycle++) {
    session = randomUUID();
    const ready = new Promise((r, reject) => {resolveReady = r; rejectPending = reject;});
    const ended = new Promise(r => {resolveEnded = r;});
    const firstPCM = new Promise(r => {resolvePCM = r;});
    decoder = new FrameDecoder(session, header => {
      if (header.type === 'ready') resolveReady(header);
      if (header.type === 'ended') resolveEnded(header);
      if (header.type === 'pcm') resolvePCM();
      if (header.type === 'pcm' && mode !== 'backpressure' && mode !== 'drain-timeout') send('ack', {sequence: header.sequence});
    });
    const start = performance.now(); send('start'); await ready;
    const readyMs = performance.now() - start;
    // Ensure the device actually ran, instead of stopping before its first callback.
    if (mode === 'drain-timeout') await Promise.race([firstPCM, closed.then(() => { throw new Error('Closed before PCM\n' + stderr); }),
      delay(6000).then(() => { throw new Error('No PCM for drain-timeout test'); })]);
    else await delay(mode === 'normal' ? 1000 : 150);
    const stop = performance.now();
    if (mode === 'normal' || mode === 'idle-timeout') {
      send('stop'); const evidence = await Promise.race([ended, closed.then(() => { throw new Error('Closed before ended\n' + stderr); })]);
      const stopMs = performance.now() - stop;
      await delay(3200);
      samples.push({cycle, session, readyMs, stopMs, evidence});
    } else {
      if (mode === 'cancel') send('cancel');
      if (mode === 'stdin-eof') child.stdin.end();
      if (mode === 'sigterm' || mode === 'shutdown-signal') child.kill('SIGTERM');
      if (mode === 'sigint') child.kill('SIGINT');
      if (mode === 'stdout-broken') child.stdout.destroy();
      if (mode === 'drain-timeout') send('stop');
      if (mode === 'bad-command') send('invalid');
      samples.push({cycle, session, readyMs});
    }
  }
  if (mode === 'normal') child.kill('SIGTERM');
  const exit = await closed;
  const timeline = stderr.split('\n').filter(l => l.startsWith('capture-probe ')).map(l => JSON.parse(l.slice(14)));
  results.push({mode, samples, timeline, exit, diagnostics: stderr.split('\n').filter(l => !l.startsWith('capture-probe '))});
  fs.writeFileSync(process.env.FLOPS_PROBE_OUTPUT || '/tmp/flops-voice-timeline.json', JSON.stringify({audioPlayed: false, pcmSaved: false, results}, null, 2) + '\n');
  if (mode === 'normal') {
    assert.equal(exit.code, 0);
    for (const sample of samples) {
      const points = timeline.filter(p => p.session === sample.session);
      const readyPoint = points.find(p => p.stage === 'ready');
      const firstPCM = points.find(p => p.stage === 'first-pcm');
      assert.ok(firstPCM && readyPoint.ms > firstPCM.ms);
      assert.ok(readyPoint.callbackCount >= 3);
      assert.ok(readyPoint.lastCallbackMs - readyPoint.stableSinceMs >= 200);
      const capturing = points.filter(p => ['engine-started', 'first-pcm', 'ready', 'capture-sample'].includes(p.stage));
      assert.ok(capturing.every(p => p.inputVP && p.outputVP && p.duckingLevel === 20 && p.advancedDucking === false));
      assert.equal(new Set(capturing.map(p => `${p.channels}/${p.sampleRate}`)).size, 1);
      assert.ok(points.some(p => p.stage === 'engine-disposed' && !p.enginePresent));
      const begin = points.findIndex(p => p.stage === 'release-begin');
      const tail = points.slice(begin);
      const idle = tail.filter(p => p.stage === 'idle-sample');
      assert.ok(idle.length >= 50);
      assert.ok(idle.at(-1).ms - idle[0].ms >= 2800);
      assert.ok(idle.every(p => !p.enginePresent && !p.inputVP && !p.outputVP && !p.running));
      if ('processInputRunning' in idle[0]) assert.ok(idle.every(p => p.processInputRunning === 0));
      assert.ok(tail[0].inputVP && tail[0].outputVP);
      let transitions = 0;
      for (let i = 1; i < tail.length; i++) {
        if (tail[i].inputVP !== tail[i - 1].inputVP) transitions++;
      }
      assert.equal(transitions, 1);
      assert.equal(tail[0].duckingLevel, 20);
      sample.stateTransitions = transitions;
      sample.idleSampleCount = idle.length;
    }
  } else {
    assert.doesNotMatch(stderr, /input-device-or-format-changed/);
    if (['cancel', 'stdin-eof', 'sigterm', 'sigint', 'shutdown-signal'].includes(mode)) assert.equal(exit.code, 0);
    if (mode === 'backpressure') assert.match(stderr, /capture-conversion-or-backpressure-error/);
    if (mode === 'bad-command') assert.match(stderr, /unknown-command/);
    if (mode === 'idle-timeout') assert.match(stderr, /parent-ack-timeout/);
    if (mode === 'drain-timeout') { assert.equal(exit.code, 1); assert.match(stderr, /capture-stop-drain-timeout/); }
    assert.match(stderr, /capture-ducking-revoked .* input=false output=false/);
    const final = timeline.filter(p => p.stage === 'release-end').at(-1);
    assert.ok(final && !final.inputVP && !final.outputVP && !final.running, JSON.stringify(final));
  }
  child = null;
}
const watchdog = setTimeout(() => { child?.kill('SIGKILL'); app.exit(1); }, 180000);
app.whenReady().then(async () => {
  if (systemPreferences.getMediaAccessStatus('microphone') !== 'granted') throw new Error('Microphone permission is not already granted');
  if (process.env.FLOPS_PROBE_MODE) await run(process.env.FLOPS_PROBE_MODE, 1);
  else if (process.env.FLOPS_PROBE_ABNORMAL_ONLY !== '1') await run('normal', 4);
  if (process.env.FLOPS_PROBE_ABNORMAL === '1' || process.env.FLOPS_PROBE_ABNORMAL_ONLY === '1') {
    for (const mode of ['cancel', 'stdin-eof', 'sigterm', 'sigint', 'stdout-broken', 'drain-timeout', 'bad-command', 'backpressure', 'shutdown-signal']) await run(mode, 1);
  }
  fs.writeFileSync(process.env.FLOPS_PROBE_OUTPUT || '/tmp/flops-voice-timeline.json', JSON.stringify({audioPlayed: false, pcmSaved: false, results}, null, 2) + '\n');
  clearTimeout(watchdog); app.quit();
}).catch(error => {console.error(error); child?.kill('SIGKILL'); app.exit(1);});
