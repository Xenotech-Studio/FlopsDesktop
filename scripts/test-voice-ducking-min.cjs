// Minimal standalone experiment. No playback, PCM storage, or permission prompt.
if (process.env.FLOPS_ALLOW_MIC_TEST !== '1') throw new Error('Requires FLOPS_ALLOW_MIC_TEST=1');
const {app, systemPreferences} = require('electron');
const {spawn, execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-ducking-min-'));
const binary = path.join(dir, 'probe');
let child;
app.whenReady().then(async () => {
  assert.equal(systemPreferences.getMediaAccessStatus('microphone'), 'granted');
  execFileSync('xcrun', ['swiftc', '-O', '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macosx14.0`,
    path.join(__dirname, 'fixtures/voice-ducking-min.swift'), '-o', binary], {stdio: 'inherit'});
  child = spawn(binary);
  const watchdog = setTimeout(() => child.kill('SIGTERM'), 45000);
  let stdout = '', stderr = '';
  child.stdout.on('data', data => {stdout += data;});
  child.stderr.on('data', data => {stderr += data;});
  const code = await new Promise((resolve, reject) => {
    child.on('error', reject); child.on('close', resolve);
  });
  clearTimeout(watchdog);
  const file = process.env.FLOPS_PROBE_OUTPUT || path.join(dir, 'result.jsonl');
  fs.writeFileSync(file, stdout);
  assert.equal(code, 0, stderr);
  const rows = stdout.trim().split('\n').map(JSON.parse);
  const idle = rows.filter(r => r.stage === 'idle');
  assert.equal(idle.length, 600);
  assert.ok(idle.every(r => r.level === 10 && !r.advanced && r.inputVP && r.outputVP &&
    !r.running && r.unitStatus === 0 && r.inputUnitRunning === 0));
  for (let cycle = 0; cycle < 4; cycle++) {
    const states = rows.filter(r => r.cycle === cycle && r.stage !== 'timing');
    assert.equal(states[0].level, 30);
    assert.ok(states.slice(1).every(r => r.level === 10));
  }
  console.log(JSON.stringify({file, timing: rows.filter(r => r.stage === 'timing'), idleSamples: idle.length,
    deviceRunningValues: [...new Set(idle.map(r => r.deviceRunning))], actualGainMeasured: false}, null, 2));
  app.quit();
}).catch(error => {console.error(error); child?.kill('SIGTERM'); app.exit(1);});
