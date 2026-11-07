// Explicit opt-in hardware validation. Never creates an output stream or plays sound.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { VolumeController } = require('../main/systemVolume');
const api = require(`../native/system-volume/bin/${process.arch}/system_volume.node`);
const delay = ms => new Promise(r => setTimeout(r, ms));
async function run() {
  if (process.argv[2] === '--crash-child') {
    new VolumeController(api, process.argv[3]).start();
    process.send('lowered'); setInterval(() => {}, 1000); return;
  }
  if (process.argv[2] !== '--hardware') throw Error('Pass --hardware to test real output scalar');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-volume-hardware-'));
  const journal = path.join(dir, 'journal.json');
  const original = api.snapshot().find(d => d.default);
  assert.ok(original && !original.muted && original.value > 0.08, 'requires an eligible output');
  const read = () => api.snapshot().find(d => d.uid === original.uid)?.value;
  const c = new VolumeController(api, journal);
  const evidence = { date: new Date().toISOString(), uid: original.uid, original: original.value, cycles: [], soundPlayed: false };
  try {
    for (let i=0; i<8; i++) {
      const before=read(), start=performance.now();c.start();const elapsedMs=performance.now()-start;
      await delay(100);const lowered=read();c.stop();await delay(100);c.tick();const restored=read();
      evidence.cycles.push({before,lowered,restored,startMs:elapsedMs});
      // Match the controller tolerance for CoreAudio scalar/dB Float32 rounding.
      assert.ok(Math.abs(lowered-Math.fround(before*0.10))<=1e-6);assert.equal(restored,before);
    }
    const child=spawn(process.execPath,[__filename,'--crash-child',journal],{stdio:['ignore','ignore','inherit','ipc']});
    await new Promise((resolve,reject)=>{child.once('message',resolve);child.once('error',reject);child.once('exit',code=>reject(Error(`early exit ${code}`)));});
    await delay(100);const lowered=read();
    await new Promise(resolve=>{child.once('exit',resolve);child.kill('SIGKILL');});
    const restart=new VolumeController(api,journal);await delay(100);restart.tick();
    evidence.sigkill={lowered,restored:read(),journal:restart.entries};assert.equal(read(),original.value);
    fs.writeFileSync(path.join(__dirname,'../docs/system-volume-validation.json'),JSON.stringify(evidence,null,2)+'\n');
    console.log(JSON.stringify(evidence,null,2));
  } finally {
    c.stop();await delay(100);c.tick();
    // Test-only emergency rollback if an assertion exposed a production recovery defect.
    if (read()!==original.value) api.set(original.id,original.value);
    if (read()===original.value) fs.rmSync(dir,{recursive:true,force:true});
    else console.error('Recovery journal retained:',journal);
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
